// 连接阶段超时的判据：2026-11-28 那次「CodeArts 网关 90 秒内没有返回响应头」的回归。
//
// 背景（别删）：
//   用户截图报「本轮运行失败 CodeArts 网关 90 秒内没有返回响应头」+「已重试 (1/5)」。
//   根因不是网络，是上游排队 —— 华为码道同一账号 3 个会话，多开的 DSH 会话排在一起，
//   实测 61.5s / 65s 才吐响应头是常态量级，90s 的闸门正好卡在「刚排到」的位置。
//   更糟的是当时 isConnectPhaseFailure() 把这种超时判成「可换域」，
//   于是 .com 超时后又拿 .cn 从 0 重新排一遍队，等待直接翻倍。
//
// 两条要钉死的规矩：
//   ① 排队超时**不换域**（两个域是同一套网关、同一个账号配额，换域纯亏）
//   ② 排队超时**带 code**，宿主才认得出这是限流类可重试错误，而不是 UNKNOWN 一次判死

import assert from 'node:assert/strict'
import { test } from 'node:test'

const mod = await import('../lib/adapter.js')

// adapter.js 把内部判据挂在 `forTest` 上（见 lib/adapter.js:3561），不是顶层具名导出。
const probe = mod.forTest?.isConnectPhaseFailure

test('isConnectPhaseFailure 已导出（否则本文件所有断言都无意义）', () => {
  assert.equal(
    typeof probe,
    'function',
    'forTest.isConnectPhaseFailure 没导出，连接超时判据无法被测试覆盖',
  )
})

test('排队超时被判为不换域', () => {
  // 现在抛的是 llmError(message, 'RATE_LIMIT')：没有单独的 flag 码，
  // 判据只剩 message 这一条 —— 这也正是必须被钉死的地方。
  const err = new Error('CodeArts 网关 240 秒内没有返回响应头')
  err.code = 'RATE_LIMIT'
  assert.equal(
    probe(err),
    false,
    '排队超时被判可换域 → 会拿备用域从 0 重新排队，把等待翻倍',
  )
})

test('排队超时是可重试错误（不能被打成 UNKNOWN 一次判死）', () => {
  const err = new Error('CodeArts 网关 240 秒内没有返回响应头')
  err.code = 'RATE_LIMIT'
  const retryable = mod.forTest?.RETRYABLE_CODES
  assert.ok(Array.isArray(retryable), 'RETRYABLE_CODES 没导出，这条无法验证')
  assert.ok(
    retryable.includes(err.code),
    `RATE_LIMIT 不在 RETRYABLE_CODES(${retryable}) 里 → 宿主会当 UNKNOWN，一次判死`,
  )
})

test('旧的纯 message 形态也不换域（防止回退到 90s 那版判据）', () => {
  const err = new Error('CodeArts 网关 90 秒内没有返回响应头')
  assert.equal(probe(err), false, '仅凭 message 命中就换域 = 老 bug 复活')
})

test('DNS 解析失败仍然换域（这才是备用域存在的理由）', () => {
  const err = new Error('getaddrinfo ENOTFOUND snap-access.cn-north-4.myhuaweicloud.com')
  err.code = 'ENOTFOUND'
  assert.equal(probe(err), true, 'DNS 整段解析不出来是 .cn 备用域唯一能救的场景')
})

test('ETIMEDOUT / ECONNREFUSED 仍然换域', () => {
  for (const code of ['ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN']) {
    const err = new Error(`connect ${code}`)
    err.code = code
    assert.equal(probe(err), true, `${code} 应该换域`)
  }
})

test('用户主动取消（aborted）绝不换域', () => {
  const err = new Error('aborted')
  err.code = 'ECONNRESET'
  assert.equal(probe(err), false, '用户点了停止还重打一遍 = 白白多消耗一次上游')
})

test('连接超时常量已放宽到 240s（90s 会让正常排队的请求每轮都被掐死）', async () => {
  // 常量没导出，就从源码文本读 —— 只要有人把 240000 改回去，这条会红。
  const { readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const src = readFileSync(fileURLToPath(new URL('../lib/adapter.js', import.meta.url)), 'utf8')
  const m = src.match(/const STREAM_CONNECT_TIMEOUT_MS = (\d+)/)
  assert.ok(m, '找不到 STREAM_CONNECT_TIMEOUT_MS 定义')
  const ms = Number(m[1])
  assert.ok(
    ms >= 240000,
    `STREAM_CONNECT_TIMEOUT_MS = ${ms}：低于 240s 会让「上游排队 >90s」的正常请求每轮都失败`,
  )
  // 流阶段静默超时保持 120s —— 它管的是「连上了但吐字极慢」，和排队不是一回事。
  const idle = src.match(/const STREAM_IDLE_TIMEOUT_MS = (\d+)/)
  assert.equal(Number(idle[1]), 120000, '流阶段静默超时不该跟着放宽')
})