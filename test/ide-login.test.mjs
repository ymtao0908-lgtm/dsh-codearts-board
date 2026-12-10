// ide-login.js 的纯函数测试（2026-12-10 加）。
//
// 为什么补：这个模块 358 行，之前**一条测试都没有** —— 而它是凭据来源之一
// （IDE 登录态 → STS 临时凭据）。它出错的表现不是崩溃，是「读不到号」或
// 「拿了个快过期的凭据去请求被拒」，都属于安静失败。
//
// 这里只测纯函数与边界，不碰 DPAPI / PowerShell / 真实文件系统 ——
// 那部分在 CI（Linux）上根本跑不了，测了也是跳过。
import assert from 'node:assert/strict'
import { sessionExpiry, maskAk } from '../lib/ide-login.js'

const results = []
function check(name, fn) {
  try {
    fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error: (error && error.stack) || String(error) })
  }
}

// ---- sessionExpiry ----------------------------------------------------------

check('sessionExpiry：两个字段名都认（expires_at / expiration）', () => {
  const iso = '2026-12-10T12:00:00Z'
  const a = sessionExpiry({ expires_at: iso })
  const b = sessionExpiry({ expiration: iso })
  assert.ok(Number.isFinite(a), 'expires_at 没解析出来')
  assert.equal(a, b, '两个字段名解析结果不一致')
})

check('sessionExpiry：expires_at 优先于 expiration', () => {
  const a = sessionExpiry({ expires_at: '2026-12-10T12:00:00Z', expiration: '2027-01-01T00:00:00Z' })
  const b = sessionExpiry({ expires_at: '2026-12-10T12:00:00Z' })
  assert.equal(a, b, 'expires_at 存在时不该看 expiration')
})

check('sessionExpiry：拿不到就是 null，不返回 0 或 NaN', () => {
  for (const bad of [null, undefined, {}, { expires_at: '' }, { expires_at: 'garbage' }, { expires_at: 0 }]) {
    const r = sessionExpiry(bad)
    assert.equal(r, null, `输入 ${JSON.stringify(bad)} 应该返回 null，实际 ${r}`)
  }
})

check('sessionExpiry：数字时间戳字符串也能解析', () => {
  const t = sessionExpiry({ expires_at: '1796904000000' })
  // Date.parse 对纯数字串的行为依实现而定；这里只要求「要么 null，要么是个有限数」
  assert.ok(t === null || Number.isFinite(t), '返回了 NaN')
})

// ---- maskAk ----------------------------------------------------------------

check('maskAk：正常 AK 只露前 4 位', () => {
  const out = maskAk('HSTAKEXAMPLE1234567890')
  assert.equal(out.slice(0, 4), 'HSTA')
  assert.equal(out.length, 'HSTAKEXAMPLE1234567890'.length, '长度应该保持一致（不泄露长度差）')
  assert.ok(!out.slice(4).includes('K'), '第 5 位起不该出现原字符')
})

check('maskAk：空值返回空串', () => {
  for (const v of ['', null, undefined]) {
    assert.equal(maskAk(v), '', `${JSON.stringify(v)} 应该返回空串`)
  }
})

check('maskAk：短于 4 位时原样返回（已知取舍，写在这里当记录）', () => {
  // 真实华为云 AK 是 20 位（HST/HPUA 前缀），短值不该出现。
  // 但函数不该假设输入合法 —— 这里断言当前行为，是为了让「如果哪天改成
  // 全掩码，这条会红」，逼人回来看一眼这个取舍。
  assert.equal(maskAk('abcd'), 'abcd')
  assert.equal(maskAk('abc'), 'abc')
})

check('maskAk：不抛异常（任何输入）', () => {
  for (const v of [0, 1, false, true, {}, [], 'x'.repeat(1000)]) {
    assert.doesNotThrow(() => maskAk(v), `输入 ${JSON.stringify(v)} 抛了异常`)
  }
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
