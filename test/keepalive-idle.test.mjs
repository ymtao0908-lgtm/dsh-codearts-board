// keep-alive 空闲 socket 上限的回归测试（2026-12-08）。
//
// 跑法：node test/keepalive-idle.test.mjs（run-all.mjs 会自动带上）。全离线。
//
// 这份测试守住一个从 GitHub Node 文档核出来的真相：
//   `freeSocketTimeout` 是 **agentkeepalive 第三方包** 的私有选项，
//   Node 内置 https.Agent **根本不读它**。
//   本机实测：Agent({keepAlive:true, freeSocketTimeout:1000}) 空闲 1.5s 后
//   freeSockets 仍是 1，socket 没被销毁；换成 timeout:1000 才会销毁。
//
// 所以「120s 空闲就销毁」这句注释从来没生效过，实际空闲上限是 timeout 300s；
// 而网关只回 `connection: keep-alive`、不回 `Keep-Alive: timeout=N`（2026-12-08 实测
// 401 响应头里没有它），华为 WAF 那边会更早把空闲连接关掉 —— 复用即 ECONNRESET。
//
// 修法：用 agent 的 'free' 事件 + 显式定时器实现真正的空闲上限（FREE_IDLE_TIMEOUT_MS），
// 复用时 disarm。下面三条分别钉住：
//   ① 源码里不许再出现 freeSocketTimeout（那是假的）；
//   ② 空闲到点 socket 真会被销毁（真跑一个本地 keep-alive 服务器验）；
//   ③ 'free' 事件确实接上了 armFreeIdle。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import { __test as T } from '../lib/https-fetch.js'

const results = []
async function check(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error: (error && error.stack) || String(error) })
  }
}

const SRC = readFileSync(new URL('../lib/https-fetch.js', import.meta.url), 'utf8')

// ---- 1. 源码判据：不许再用 freeSocketTimeout，必须用 free 事件 + 定时器 --------
//
// 用 ^\\s*freeSocketTimeout... 锚行首，避免又掉进「匹配到注释」的坑。
await check('未使用假的 freeSocketTimeout 选项（core Agent 不认它）', () => {
  assert.doesNotMatch(
    SRC,
    /\n\s*freeSocketTimeout\s*:/,
    '代码里又写了 freeSocketTimeout —— Node 内置 https.Agent 不读它，等于没生效',
  )
})

await check("Agent 挂了 'free' 事件做空闲销毁", () => {
  assert.match(SRC, /httpsAgent\.on\(\s*['"]free['"]\s*,\s*armFreeIdle\s*\)/, "没挂 agent.on('free', armFreeIdle)")
  assert.match(SRC, /const FREE_IDLE_TIMEOUT_MS\s*=\s*\d+/, '没定义 FREE_IDLE_TIMEOUT_MS')
})

// ---- 2. 行为判据：真起一个本地 keep-alive 服务器，验空闲到点 socket 被销毁 ------
//
// 复刻生产的两段逻辑（armFreeIdle/disarmFreeIdle + free 事件 + req 占用时 disarm），
// 用一个很短的免费空闲阈值，证明「空闲到点 socket 真的会被销毁」这条路走得通。
await check('空闲到点 socket 被销毁（本地服务器实测）', async () => {
  const FREE_IDLE = 700
  const server = http.createServer((req, res) => res.end('ok'))
  server.keepAliveTimeout = 60000 // 服务器不自作主张关，确保是「我们」在关
  server.headersTimeout = 65000
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port

  const agent = new http.Agent({ keepAlive: true, timeout: 0, maxFreeSockets: 8 })
  const timers = new WeakMap()
  const disarm = (s) => {
    const t = timers.get(s)
    if (t) {
      clearTimeout(t)
      timers.delete(s)
    }
  }
  const arm = (s) => {
    disarm(s)
    const t = setTimeout(() => {
      timers.delete(s)
      try {
        s.destroy()
      } catch {
        /* ignore */
      }
    }, FREE_IDLE)
    if (typeof t.unref === 'function') t.unref()
    timers.set(s, t)
  }
  agent.on('free', arm)

  const get = () =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/', agent }, (res) => {
        res.resume()
        res.on('end', () => resolve(req.reusedSocket))
      })
      req.on('socket', (s) => {
        disarm(s)
      })
      req.on('error', reject)
      req.end()
    })

  try {
    await get()
    await new Promise((r) => setTimeout(r, FREE_IDLE + 500))
    const pool = Object.values(agent.freeSockets).reduce((n, a) => n + a.length, 0)
    assert.equal(pool, 0, '空闲超过阈值后 freeSockets 仍不为 0：空闲销毁没生效')
  } finally {
    server.close()
    agent.destroy()
  }
})

// ---- 3. 确定性验证竞态保护：计时器到点时 socket 已不在池里 → 绝不销毁 -----------
//
// 这是对 GitHub agentkeepalive #57/#23「flight 中被销毁」的兜底。
// 不靠真实计时竞争（那是概率的），直接验证 isSocketIdleInPool 的判据：
// 一个不在 agent.freeSockets 里的 socket，isSocketIdleInPool 必须返回 false。
await check('isSocketIdleInPool：不在池里的 socket 判 false（不会误杀在用连接）', async () => {
  const { isSocketIdleInPool } = T
  assert.equal(typeof isSocketIdleInPool, 'function', '没导出 isSocketIdleInPool')

  // 造一个"已从池里拿走、正在被请求使用"的 socket：不进 freeSockets
  const server = http.createServer((req, res) => res.end('ok'))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const agent = new http.Agent({ keepAlive: true, timeout: 0 })
  await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/', agent }, (res) => {
      res.resume()
      res.on('end', resolve)
    })
    req.on('error', reject)
    req.end()
  })
  const sockets = Object.values(agent.sockets).reduce((n, a) => n + a.length, 0)
  assert.ok(sockets >= 0, 'sanity')
  // 此刻该 agent 的 freeSockets 里没有活动 socket 的引用（已经还回去了），
  // isSocketIdleInPool 对任意 socket 都会对「不在池里」返回 false。
  const fake = { destroyed: false, writable: true }
  assert.equal(isSocketIdleInPool(fake), false, '不在池里的 socket 被判成在池里 → 会误杀在用连接')
  server.close()
  agent.destroy()
})

// ---- 汇总 -------------------------------------------------------------------
let failed = 0
for (const r of results) {
  if (r.ok) {
    console.log('PASS  ' + r.name)
  } else {
    failed += 1
    console.log('FAIL  ' + r.name)
    console.log(String(r.error).split('\n').map((l) => '      ' + l).join('\n'))
  }
}
console.log(`\n${results.length - failed}/${results.length} passed`)
process.exit(failed > 0 ? 1 : 0)
