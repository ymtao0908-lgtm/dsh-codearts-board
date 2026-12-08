// 并发闸门离线测试（2026-12-06 第三轮）。
// 跑法：node test/gate.test.mjs（run-all.mjs 会自动带上）。
// 只碰 forTest 暴露的闸门接口，不发任何真实请求、不读凭据。
// 排队预算用 gateTune 调小，整份测试几秒内跑完（原来的 gate_test.mjs 要 3.5 分钟）。
import assert from 'node:assert/strict'
import { forTest as T } from '../lib/adapter.js'

const results = []
async function check(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error: (error && error.stack) || String(error) })
  }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const fillSlots = () => {
  T.streamSlots.length = 0
  const now = Date.now()
  for (let i = 0; i < T.STREAM_SLOT_LIMIT; i += 1) {
    T.streamSlots.push({ startedAt: now, endedAt: 0, queuedMs: 0 })
  }
}

const savedMaxWait = T.gateTune.maxWaitMs
try {
  // ---- 1. 常量口径 ----------------------------------------------------------
  await check('limit=16 / ttl=65s / 预算=180s', () => {
    assert.equal(T.STREAM_SLOT_LIMIT, 16)
    assert.equal(T.STREAM_SLOT_TTL_MS, 65000)
    assert.equal(T.STREAM_GATE_MAX_WAIT_MS, 180000)
    assert.equal(T.gateTune.maxWaitMs, 180000)
  })

  // ---- 2. 不满时立刻拿到名额，queuedMs=0 ------------------------------------
  await check('不满时立刻拿到名额', async () => {
    T.streamSlots.length = 0
    const slot = await T.acquireStreamSlot()
    assert.ok(slot)
    assert.equal(slot.queuedMs, 0)
    assert.equal(T.streamSlots.length, 1)
    assert.equal(slot.endedAt, 0)
  })

  // ---- 3. 满了要排队：等到名额过期后拿到 --------------------------------------
  await check('满了：等到名额过期后拿到，queuedMs 记账', async () => {
    fillSlots()
    const before = T.snapshotGateStats()
    // 把 16 个名额的开始时刻拨到「窗口还剩 1.2 秒」，等这一觉睡完名额正好到期。
    // 不用后台计时器改 startedAt：等待时长是入睡那一刻算好的（最长 65 秒），
    // 之后改 startedAt 不会把这一觉缩短 —— 那样这个用例要跑 65 秒。
    for (const s of T.streamSlots) s.startedAt -= T.STREAM_SLOT_TTL_MS - 1200
    const slot = await T.acquireStreamSlot()
    assert.ok(slot, 'should get a slot')
    assert.ok(slot.queuedMs >= 1100, `queuedMs ${slot.queuedMs}`)
    // 名额过期后 pruneStreamSlots 把它们回收，streamSlots 里只剩新拿到的这一个。
    assert.equal(T.streamSlots.length, 1)
    const st = T.snapshotGateStats()
    assert.equal(st.acquired, before.acquired + 1)
    assert.equal(st.queued, before.queued + 1)
    assert.ok(st.maxQueuedMs >= 1100)
    assert.equal(st.waiting, 0)
    assert.equal(st.inUse, 1)
  })

  // ---- 4. 排满预算被拒：RATE_LIMIT + 文案 + 统计 ---------------------------------
  await check('排满预算被拒 → RATE_LIMIT', async () => {
    fillSlots()
    const rejectsBefore = T.snapshotGateStats().rejects
    T.gateTune.maxWaitMs = 1500
    const t0 = Date.now()
    let seen = null
    try {
      await T.acquireStreamSlot()
    } catch (error) {
      seen = error
    }
    const waited = Date.now() - t0
    T.gateTune.maxWaitMs = savedMaxWait
    assert.ok(seen, 'must throw')
    assert.equal(seen.code, 'RATE_LIMIT')
    assert.match(seen.message, /本地并发闸门（16 个）已满/)
    assert.match(seen.message, /已排队 \d+ 秒/)
    // providerRetryAfterMs 在 error.failure 里（llmError 的形状），不在 error 顶层。
    assert.equal(seen.failure && seen.failure.providerRetryAfterMs, 62000)
    assert.ok(waited >= 1400, `waited ${waited}ms`)
    const st = T.snapshotGateStats()
    assert.equal(st.rejects, rejectsBefore + 1)
    assert.ok(st.lastReject && st.lastReject.inUse === T.STREAM_SLOT_LIMIT)
    assert.equal(st.waiting, 0, 'waiting must be back to 0 after reject')
  })

  // ---- 5. 排队中途被中止 -------------------------------------------------------
  await check('排队中途被中止 → aborted，不消耗 rejects', async () => {
    fillSlots()
    const rejectsBefore = T.snapshotGateStats().rejects
    const ac = new AbortController()
    const p = T.acquireStreamSlot(ac.signal)
    await sleep(300)
    ac.abort()
    const err = await p.catch((e) => e)
    assert.equal(err.message, 'aborted')
    assert.equal(T.snapshotGateStats().rejects, rejectsBefore)
    assert.equal(T.snapshotGateStats().waiting, 0)
    assert.equal(T.streamSlots.length, T.STREAM_SLOT_LIMIT, 'aborted waiter must not take a slot')
  })

  // ---- 6. 名额回收只看开始时刻 --------------------------------------------------
  await check('名额回收只看开始时刻', () => {
    T.streamSlots.length = 0
    const now = Date.now()
    T.streamSlots.push({ startedAt: now - 70000, endedAt: 0, queuedMs: 0 })
    T.streamSlots.push({ endedAt: now, startedAt: now - 1000, queuedMs: 0 })
    T.streamSlots.push({ startedAt: now - 1000, endedAt: 0, queuedMs: 0 })
    T.pruneStreamSlots(now)
    assert.equal(T.streamSlots.length, 2)
  })
} finally {
  T.gateTune.maxWaitMs = savedMaxWait
  T.streamSlots.length = 0
}

let failed = 0
for (const r of results) {
  if (r.ok) console.log('PASS', r.name)
  else {
    failed += 1
    console.log('FAIL', r.name, '-', r.error)
  }
}
console.log(failed ? 'SOME FAILED' : 'ALL PASS')
process.exit(failed ? 1 : 0)
