import test from 'node:test'
import assert from 'node:assert/strict'
import { forTest as adapterTest } from '../lib/adapter.js'

const { recordTtft, adaptiveConnectTimeoutMs, _resetTtftHistory } = adapterTest

// 240s 固定上限
const CEIL = 240_000
// 10s 下限
const FLOOR = 10_000

test.beforeEach(() => {
  _resetTtftHistory()
})

test('样本不足时用默认 240s', () => {
  assert.equal(adaptiveConnectTimeoutMs(), CEIL)
  recordTtft(300)
  recordTtft(350)
  recordTtft(280)
  recordTtft(320)
  // 只有 4 次，不够 5 次样本
  assert.equal(adaptiveConnectTimeoutMs(), CEIL)
})

test('样本够了后按 P95 × 5 计算', () => {
  // 20 个 300ms 的样本
  for (let i = 0; i < 20; i++) recordTtft(300)
  const timeout = adaptiveConnectTimeoutMs()
  // P95 = 300，倍数 5 = 1500ms，但有 10s 下限
  assert.equal(timeout, FLOOR)
})

test('慢样本推高超时', () => {
  // 大部分快，一个很慢（5000ms），P95 还是快的
  for (let i = 0; i < 19; i++) recordTtft(300)
  recordTtft(5000)
  const timeout = adaptiveConnectTimeoutMs()
  // P95 ≈ 300ms（第 19 个是 300），5× = 1500，保底 10s
  assert.equal(timeout, FLOOR)
  assert.ok(timeout >= FLOOR)
})

test('整体慢时超时提高但不超过上限', () => {
  for (let i = 0; i < 20; i++) recordTtft(100_000)
  const timeout = adaptiveConnectTimeoutMs()
  // P95 = 100000，5× = 500000，但上限 240s
  assert.equal(timeout, CEIL)
})

test('滑动窗口只保留最近 N 次', () => {
  // 先塞 20 个 100000ms 的慢样本
  for (let i = 0; i < 20; i++) recordTtft(100_000)
  assert.equal(adaptiveConnectTimeoutMs(), CEIL)
  // 再塞 20 个 500ms 的快样本，慢的全被挤掉
  for (let i = 0; i < 20; i++) recordTtft(500)
  const timeout = adaptiveConnectTimeoutMs()
  assert.ok(timeout < CEIL, '快样本应推低超时')
  assert.ok(timeout >= FLOOR)
})

test('非正数值不记录', () => {
  recordTtft(0)
  recordTtft(-100)
  recordTtft(null)
  recordTtft(undefined)
  recordTtft('abc')
  recordTtft(NaN)
  recordTtft(Infinity)
  // 0 次有效记录
  assert.equal(adaptiveConnectTimeoutMs(), CEIL)
})

test('样本全在中等等级，超时在合理范围', () => {
  // 10 个 2000ms 的样本
  for (let i = 0; i < 10; i++) recordTtft(2000)
  const timeout = adaptiveConnectTimeoutMs()
  // P95 = 2000，5× = 10000 = 刚好等于下限
  assert.equal(timeout, FLOOR)
})

// 边界：刚好 5 个样本
test('刚好 5 个样本时启用自适应', () => {
  for (let i = 0; i < 5; i++) recordTtft(3000)
  const timeout = adaptiveConnectTimeoutMs()
  assert.ok(timeout < CEIL, '5 个样本应启用自适应')
  // P95 = 3000，5× = 15000ms
  assert.equal(timeout, 15000)
})

