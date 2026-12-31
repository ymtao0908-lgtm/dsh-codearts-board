// 路由准入（admissionGate）—— 2026-12-31 加。
//
// 这条测试守三件事：
//   1. 宿主说「拒绝」时，请求必须到不了 handler，且状态码按宿主的原样回；
//   2. 宿主说「放行」时，handler 正常被调用，不多写一个字节；
//   3. 老宿主没有 ctx.connection 时退回 origin 校验，而不是把看板锁死。
//
// 第 3 条是有意为之的降级，不是偷懒：本插件的路由只服务卡片自己，
// 裸 fail-closed 会让 <0.2.3 的宿主上一片 403（本机就是 0.2.2-rc.5）。
// 判据来自宿主源码 @deepseek-ai/dsh-client-connection/lib/index.js:737
// —— requestRejection(request) 拒绝时返回 HTTP 状态码，放行时返回 undefined。
//
// 不需要起真服务器：handler 与 res 都是假的，断言的是「谁被调用、回了什么」。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const { admissionGate } = (await import('../lib/index.js')).forTest

const SELF = fileURLToPath(import.meta.url)
const INDEX_SRC = readFileSync(join(dirname(SELF), '..', 'lib', 'index.js'), 'utf8')

function fakeRes() {
  const log = []
  return {
    log,
    writeHead(status, headers) {
      log.push({ at: 'writeHead', status, headers })
      return this
    },
    end(body) {
      log.push({ at: 'end', body })
      return this
    },
  }
}

function ctxWith(requestRejection) {
  return { connection: { requestRejection } }
}

test('宿主放行 → handler 被调用，res 未被提前写', async () => {
  let called = 0
  const res = fakeRes()
  const req = { headers: { origin: 'http://127.0.0.1:51229', host: '127.0.0.1:51229' } }
  const gated = admissionGate(ctxWith(() => undefined), '/x', async () => {
    called += 1
    return { handled: true }
  })
  await gated(req, res)
  assert.equal(called, 1, '宿主放行了，handler 却没被调用')
  assert.deepEqual(res.log, [], 'handler 之前 res 就被写过，说明门多嘴了')
})

test('宿主拒绝 401 → 原样回 401，handler 不被调用', async () => {
  let called = 0
  const res = fakeRes()
  const gated = admissionGate(ctxWith(() => 401), '/x', async () => {
    called += 1
  })
  await gated({ headers: {} }, res)
  assert.equal(called, 0, '宿主已拒绝，handler 还是跑了')
  assert.equal(res.log[0].status, 401, JSON.stringify(res.log))
  assert.equal(res.log[1].body, 'Unauthorized')
})

test('宿主拒绝 403 → 回 Forbidden', async () => {
  const res = fakeRes()
  const gated = admissionGate(ctxWith(() => 403), '/x', async () => {})
  await gated({ headers: {} }, res)
  assert.equal(res.log[0].status, 403, JSON.stringify(res.log))
  assert.equal(res.log[1].body, 'Forbidden')
})

test('宿主返回看不懂的拒绝值 → 按 403 处理，不放行', async () => {
  // requestRejection 的契约是「状态码或 undefined」。真出现怪值时
  // 宁可错杀：放行意味着把一个身份不明的请求送到会花钱的 handler 前面。
  for (const weird of ['nope', 7, {}, true]) {
    const res = fakeRes()
    let called = 0
    const gated = admissionGate(ctxWith(() => weird), '/x', async () => {
      called += 1
    })
    await gated({ headers: {} }, res)
    assert.equal(called, 0, `怪值 ${String(weird)} 被当成放行了`)
    assert.ok(res.log[0].status >= 400, `怪值 ${String(weird)} 没回错误状态码`)
  }
})

test('requestRejection 本身抛错 → 按拒绝处理', async () => {
  const res = fakeRes()
  let called = 0
  const gated = admissionGate(
    ctxWith(() => {
      throw new Error('宿主内部炸了')
    }),
    '/x',
    async () => {
      called += 1
    },
  )
  await gated({ headers: {} }, res)
  assert.equal(called, 0, '宿主判不出身份，却把请求放过去了')
  assert.equal(res.log[0].status, 403, JSON.stringify(res.log))
})

test('读 ctx.connection 就抛错 → 也按拒绝处理，不是崩溃', async () => {
  const res = fakeRes()
  const ctx = {
    get connection() {
      throw new Error('服务不可用')
    },
  }
  const gated = admissionGate(ctx, '/x', async () => {})
  await gated({ headers: {} }, res)
  assert.equal(res.log[0].status, 403, JSON.stringify(res.log))
})

test('老宿主（无 ctx.connection）→ 退回 origin 校验：坏 origin 仍然 403', async () => {
  const res = fakeRes()
  let called = 0
  const gated = admissionGate({}, '/x', async () => {
    called += 1
  })
  await gated({ headers: { origin: 'http://evil.example', host: '127.0.0.1:51229' } }, res)
  assert.equal(called, 0, '降级路径没挡住建源请求')
  assert.equal(res.log[0].status, 403, JSON.stringify(res.log))
})

test('老宿主 → 同源请求照常放行（不把看板锁死）', async () => {
  const res = fakeRes()
  let called = 0
  const gated = admissionGate({}, '/x', async () => {
    called += 1
  })
  await gated({ headers: { origin: 'http://127.0.0.1:51229', host: '127.0.0.1:51229' } }, res)
  assert.equal(called, 1, '同源请求被降级路径挡了，看板会整片空白')
  assert.deepEqual(res.log, [])
})

test('每条路由都从 safeRegister 走，没有旁路注册', () => {
  // 以后有人图省事直接 webServer.register(...)，就会绕过这道门。
  const direct = INDEX_SRC.match(/webServer\.register\(/g) || []
  assert.equal(direct.length, 1, `webServer.register 出现 ${direct.length} 处，应当只在 safeRegister 内`)
  const gateUse = INDEX_SRC.match(/const gated = admissionGate\(ctx, route, handler\)/g) || []
  assert.equal(gateUse.length, 1, 'safeRegister 没有把 handler 交给 admissionGate')
})

test('原来的 origin 校验没被删（纵深防御）', () => {
  const n = (INDEX_SRC.match(/error: 'origin-not-trusted'/g) || []).length
  assert.ok(n >= 7, `origin-not-trusted 只剩 ${n} 处，接入宿主准入不等于可以拆自己的墙`)
})

test('注入表没有硬依赖 connection（老宿主上插件仍要能装）', () => {
  const injectLine = INDEX_SRC.match(/export const inject = \[[^\]]*\]/)
  assert.ok(injectLine, '找不到 inject 声明')
  assert.ok(!/['"]connection['"]/.test(injectLine[0]), 'connection 进了 inject —— 不支持它的宿主会直接装不上')
  assert.ok(/ctx\.connection/.test(INDEX_SRC) && /ctx\.get\) === 'function' \? ctx\.get\('connection'\)/.test(INDEX_SRC), 'ctx.connection 应当软取（带 ctx.get 兜底）')
})
