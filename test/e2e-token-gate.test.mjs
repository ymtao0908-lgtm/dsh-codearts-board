// /e2e 自检探针的 token 门（2026-12-09 加）。
//
// 为什么要有这条测试：这条路由会真发一次上游请求、真扣积分。原来它对
// 任何能访问本机端口的东西开放 —— originTrusted 只看 Origin 头，而浏览器
// 发 `<img src>` 时不带 Origin，于是随便哪个网页写一行标签就能让它花钱。
// 攻击者读不到响应，但「花钱」这个副作用已经发生了。
//
// 这条测试守的是「门还在、且判定顺序对」——不需要起真服务器。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SELF = fileURLToPath(import.meta.url)
const INDEX_SRC = readFileSync(join(dirname(SELF), '..', 'lib', 'index.js'), 'utf8')

const results = []
function check(name, fn) {
  try {
    fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error: (error && error.stack) || String(error) })
  }
}

// 把 /e2e 那段函数体切出来，后面的断言都在这一段里找，
// 避免「文件里某处有这个词」这种假绿。
function e2eBody() {
  const start = INDEX_SRC.indexOf("safeRegister(`${ROUTE_BASE}/e2e`")
  assert.ok(start > 0, '找不到 /e2e 路由注册')
  const end = INDEX_SRC.indexOf("safeRegister(`${ROUTE_BASE}/probe`", start)
  assert.ok(end > start, '找不到 /e2e 之后的下一个路由，无法切段')
  return INDEX_SRC.slice(start, end)
}

check('/e2e 必须有 token 门', () => {
  const body = e2eBody()
  assert.match(body, /if \(provided !== E2E_TOKEN\) \{/, '没有 token 校验 —— 任何网页都能让它花钱')
  assert.match(body, /searchParams\.get\('k'\)/, 'token 不是从 ?k= 读的')
})

check('token 在模块级生成，每次启动都换一个', () => {
  assert.match(INDEX_SRC, /const E2E_TOKEN = randomUUID\(\)/, 'E2E_TOKEN 不是启动时随机生成的')
  // 不能是写死的常量 —— 写死等于没有门
  assert.doesNotMatch(INDEX_SRC, /const E2E_TOKEN = ['"][0-9a-f-]{8,}['"]/, 'E2E_TOKEN 是硬编码字符串')
})

check('判定顺序：先方法、再来源、最后 token', () => {
  const body = e2eBody()
  const iMethod = body.indexOf("req.method !== 'GET'")
  const iOrigin = body.indexOf('originTrusted(req)')
  const iToken = body.indexOf('provided !== E2E_TOKEN')
  assert.ok(iMethod > 0, '没有方法校验')
  assert.ok(iOrigin > 0, '没有来源校验')
  assert.ok(iToken > 0, '没有 token 校验')
  assert.ok(iMethod < iOrigin, '方法校验应该在来源校验之前（便宜的判断先做）')
  assert.ok(iOrigin < iToken, '来源校验应该在 token 之前')
})

check('token 只打日志，不进任何响应体', () => {
  const body = e2eBody()
  // 判据：任何一行里同时出现 sendJson 与 E2E_TOKEN，就说明 token 被塞进响应了。
  // 逐行判而不是切块判 —— 切块的正则会被跨行的 `})` 干扰，误伤无关的 sendJson。
  for (const line of body.split('\n')) {
    if (line.includes('sendJson') && line.includes('E2E_TOKEN')) {
      assert.fail('响应体里带了 token：' + line.trim())
    }
  }
  assert.match(body, /e2e-token-required/, '拒绝时应该有明确原因码')
  // 日志那行必须在 apply 里（路由之外），不能塞在响应里
  assert.match(INDEX_SRC, /e2e 自检 token: ' \+ E2E_TOKEN/, '没有把 token 打进启动日志')
})

check('token 不落盘、不写进任何状态文件', () => {
  // 只在 console.log 里出现一次，别处不该出现
  const occurrences = (INDEX_SRC.match(/E2E_TOKEN/g) || []).length
  assert.ok(occurrences <= 4, `E2E_TOKEN 出现了 ${occurrences} 次，超出预期（定义 1 + 校验 1 + 日志 1 + 余量 1）`)
  assert.doesNotMatch(INDEX_SRC, /writeState\([\s\S]{0,200}E2E_TOKEN/, 'token 被写进了状态文件')
})

// ---- 汇报 -------------------------------------------------------------------
let failed = 0
for (const r of results) {
  if (!r.ok) failed += 1
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}`)
  if (!r.ok) console.log('      ' + String(r.error).split('\n').slice(0, 4).join('\n      '))
}
console.log(`\n${results.length - failed}/${results.length} passed`)
if (failed > 0) process.exit(1)
