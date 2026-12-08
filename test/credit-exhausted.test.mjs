// 积分耗尽（TM.00001050）的识别、标记与选号排除。
//
// 现场（2026-11-29 21:4x）：DSH 里「本轮运行失败 CodeArts 网关返回 400:
// {"text":"[DONE]","error_code":"TM.00001050","error_msg":"您的积分已耗尽…"}」，
// 标签却是 INVALID_REQUEST —— 界面说「请求本身不合法」，而真相是欠费。
//
// 三件事各测一条：
//   1. 报文认得出（三种写法）
//   2. 认出来之后归类成 CREDIT_EXHAUSTED，而不是 INVALID_REQUEST
//   3. 标记之后选号会绕开它；且 remain=0 的号本来就选不上（nearlyEmpty 的坑）
//
// 用法：node test/credit-exhausted.test.mjs

import assert from 'node:assert/strict'

const mod = await import('../lib/adapter.js')
const { pickAccountIndex, forTest } = mod
const { creditCache, akKeyOf, codeOfHttpError, isCreditExhaustedError, markCreditExhausted } = forTest

let pass = 0
const ok = (name, fn) => {
  try {
    fn()
    pass += 1
    console.log('PASS ', name)
  } catch (error) {
    console.log('FAIL ', name)
    console.log('       ' + (error && error.message ? error.message : error))
    process.exitCode = 1
  }
}

// 上游原样报文（现场那一份，缩到关键字段）
const SAMPLE = '{"text":"[DONE]","error_code":"TM.00001050","error_msg":"您的积分已耗尽，请关注活动积分领取活动或者升级套餐"}'

ok('认得出 TM.00001050 的业务码', () => {
  assert.equal(isCreditExhaustedError(SAMPLE), true)
})

ok('认得出中文原文（业务码被中间层抹掉时）', () => {
  assert.equal(isCreditExhaustedError('{"error_msg":"您的积分已耗尽"}'), true)
})

ok('认得出 credit 大写英文写法', () => {
  assert.equal(isCreditExhaustedError('{"message":"CREDIT_EXHAUSTED"}'), true)
})

ok('普通 400 不被误判成欠费', () => {
  assert.equal(isCreditExhaustedError('{"error_code":"TM.00001001","error_msg":"参数model不合法"}'), false)
  assert.equal(isCreditExhaustedError(''), false)
})

ok('先认出欠费再看并发上限（两个业务码都在时按欠费）', () => {
  const both = '{"error_code":"TM.00001050","error_msg":"您的积分已耗尽"}'
  assert.equal(codeOfHttpError(400, both), 'CREDIT_EXHAUSTED')
})

ok('HTTP 400 + 欠费报文 → CREDIT_EXHAUSTED（不是 INVALID_REQUEST）', () => {
  assert.equal(codeOfHttpError(400, SAMPLE), 'CREDIT_EXHAUSTED')
})

ok('标记之后快照是 remain=0、failed=false（选号能看见「0」而不是「查不到」）', () => {
  const account = { ak: 'AK_never_real', sk: 'SK' }
  creditCache.set(akKeyOf(account.ak), { remain: 4321, amount: 11600, expiring: 0, at: Date.now(), failed: false })
  markCreditExhausted(account)
  const snap = creditCache.get(akKeyOf(account.ak))
  assert.equal(snap.remain, 0)
  assert.equal(snap.failed, false)
  assert.equal(snap.amount, 11600, '总额要留着，前端还要算百分比')
})

ok('remain=0 的号不参与选号（不会被 nearlyEmpty 那条 1 天判定吃掉）', () => {
  const accounts = [
    { ak: 'A_zero', sk: 's' },
    { ak: 'A_rich', sk: 's' },
  ]
  const now = Date.now()
  creditCache.set(akKeyOf('A_zero'), { remain: 0, amount: 11600, expiring: 0, at: now, failed: false })
  creditCache.set(akKeyOf('A_rich'), { remain: 5746, amount: 27600, expiring: 0, at: now, failed: false })
  // preferred 不传 = 走自动选号
  assert.equal(pickAccountIndex(accounts, undefined), 1, '应挑有余额的那个')
})

ok('唯一的号额度为 0 时退回第 0 个（不崩、不越界）', () => {
  const accounts = [{ ak: 'A_only', sk: 's' }]
  creditCache.set(akKeyOf('A_only'), { remain: 0, amount: 100, expiring: 0, at: Date.now(), failed: false })
  assert.equal(pickAccountIndex(accounts, undefined), 0)
})

ok('显式指定的号仍然照用（preferred 优先于自动选号）', () => {
  const accounts = [
    { ak: 'A_one', sk: 's' },
    { ak: 'A_two', sk: 's' },
  ]
  const now = Date.now()
  creditCache.set(akKeyOf('A_one'), { remain: 0, amount: 100, expiring: 0, at: now, failed: false })
  creditCache.set(akKeyOf('A_two'), { remain: 9000, amount: 20000, expiring: 0, at: now, failed: false })
  assert.equal(pickAccountIndex(accounts, 0), 0)
})

console.log(`\n${pass} passed`)
