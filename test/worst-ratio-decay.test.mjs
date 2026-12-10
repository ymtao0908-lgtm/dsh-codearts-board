// worstRatio 衰减 + 样本落盘的测试（2026-12-09）。
//
// 守两件事：
//   ① decayWorstRatio 的三条规矩（缓冲必须满、必须明显低于、留 5% 缓冲）；
//   ② 样本真的会落盘、真的会接回来 —— 这是「重启后闸门莫名变保守」的根因。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCodeArtsAdapter, forTest as T } from '../lib/adapter.js'

const SELF_PATH = fileURLToPath(import.meta.url)
const INDEX_SRC = readFileSync(join(dirname(SELF_PATH), '..', 'lib', 'index.js'), 'utf8')

const results = []
function check(name, fn) {
  try {
    fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error: (error && error.stack) || String(error) })
  }
}

const CAP = 40
function fullSamples(maxRatio, n = CAP) {
  const out = []
  for (let i = 0; i < n; i += 1) {
    out.push({ at: Date.now(), model: 'm', estimated: 100000, actual: Math.round(100000 * maxRatio) })
  }
  return out
}

check('缓冲没满 → 不衰减（还在攒，此时的最大值不代表分布）', () => {
  const samples = fullSamples(1.0, 10)
  const r = T.decayWorstRatio(1.30, samples, CAP)
  assert.equal(r.decayed, false)
  assert.equal(r.reason, 'buffer-not-full')
  assert.equal(r.next, 1.30)
})

check('缓冲满且最大值明显更低 → 衰减到 max(缓冲最大值×1.05, 下限)', () => {
  const samples = fullSamples(1.10)
  const r = T.decayWorstRatio(1.30, samples, CAP)
  assert.equal(r.decayed, true)
  assert.equal(r.reason, 'decayed')
  // 1.10×1.05 = 1.155，但下限是 1.2 —— 取下限。
  // 这不是「衰减没生效」，而是「衰减的目标本来就不该低于保守下限」。
  const expected = Math.max(1.10 * 1.05, T.INPUT_ESTIMATE_FLOOR)
  assert.ok(Math.abs(r.next - expected) < 1e-9, `衰减后应约 ${expected}，实际 ${r.next}`)
})

check('缓冲最大值高于下限时，衰减落在 缓冲最大值×1.05 而不是下限', () => {
  const samples = fullSamples(1.20) // 1.20×1.05 = 1.26 > 1.2
  const r = T.decayWorstRatio(1.40, samples, CAP)
  assert.equal(r.decayed, true)
  assert.ok(Math.abs(r.next - 1.26) < 1e-9, `应约 1.26，实际 ${r.next}`)
})

check('缓冲最大值仍撑着当前值 → 不动（不能凭噪声往下调）', () => {
  const samples = fullSamples(1.30)
  const r = T.decayWorstRatio(1.30, samples, CAP)
  assert.equal(r.decayed, false)
  assert.equal(r.reason, 'still-supported')
  assert.equal(r.next, 1.30)
})

check('缓冲最大值只差一点点 → 也不动（×1.05 缓冲会盖住它）', () => {
  // bufferMax=1.25 → floor=1.3125 > 1.30，不该衰减
  const samples = fullSamples(1.25)
  const r = T.decayWorstRatio(1.30, samples, CAP, 0)
  assert.equal(r.decayed, false)
  assert.equal(r.reason, 'still-supported')
})

check('降幅不到 0.5% → 不衰减（否则会无限追着缓冲最大值走）', () => {
  // 2026-12-10 线上撞到：worstRatio 1.2266，缓冲算出 floor 1.2264，
  // 只差万分之四，却每次请求都判成「衰减」—— decays 涨、lastDecay 改写、
  // 落盘指纹变化，于是**每轮请求都重写一次状态文件**。
  const samples = fullSamples(1.2264 / 1.05) // 让 floor 正好落在 1.2264 附近
  const r = T.decayWorstRatio(1.2266, samples, CAP, 0)
  assert.equal(r.decayed, false, `降幅只有万分之几不该算衰减，实际 ${JSON.stringify(r)}`)
  assert.equal(r.reason, 'still-supported')
})

check('降幅超过 0.5% → 正常衰减（阈值不能把真实变化也挡掉）', () => {
  // 1.30 → floor 1.26（bufferMax 1.20 × 1.05），降幅 3%
  const samples = fullSamples(1.20)
  const r = T.decayWorstRatio(1.30, samples, CAP, 0)
  assert.equal(r.decayed, true)
  assert.ok(Math.abs(r.next - 1.26) < 1e-9, `应约 1.26，实际 ${r.next}`)
})

check('阈值边界：恰好 0.5% 不衰减，略超 0.5% 衰减', () => {
  // floor 由 bufferMax×1.05 决定，直接构造两个只差一点点的场景
  const justUnder = fullSamples(1.30 * 0.9955 / 1.05) // floor ≈ current×0.9955
  const r1 = T.decayWorstRatio(1.30, justUnder, CAP, 0)
  assert.equal(r1.decayed, false, '降幅 0.45% 不该衰减')

  const justOver = fullSamples(1.30 * 0.994 / 1.05) // floor ≈ current×0.994
  const r2 = T.decayWorstRatio(1.30, justOver, CAP, 0)
  assert.equal(r2.decayed, true, '降幅 0.6% 应该衰减')
})

check('衰减有下限：不会掉到 INPUT_ESTIMATE_FLOOR 以下', () => {
  const samples = fullSamples(0.5) // 极端低估
  const r = T.decayWorstRatio(1.30, samples, CAP)
  assert.equal(r.decayed, true)
  assert.ok(r.next >= T.INPUT_ESTIMATE_FLOOR, `衰减后 ${r.next} 低于下限 ${T.INPUT_ESTIMATE_FLOOR}`)
})

check('全是坏样本 → 不衰减（没有可用证据时保持不动）', () => {
  // 构造「条数够 CAP、但一条都不合法」：全部 est/actual 非正。
  const samples = []
  for (let i = 0; i < CAP; i += 1) samples.push({ estimated: 0, actual: 0 })
  const r = T.decayWorstRatio(1.30, samples, CAP)
  assert.equal(r.decayed, false)
  assert.equal(r.reason, 'no-usable-samples')
})

check('空样本 / 非数组 → 不崩、不动', () => {
  for (const bad of [[], null, undefined, 'x', 42]) {
    const r = T.decayWorstRatio(1.30, bad, CAP)
    assert.equal(r.decayed, false)
    assert.equal(r.next, 1.30)
  }
})

check('真实场景：线上那组数应该触发衰减', () => {
  // 线上：worstRatio 1.2126，缓冲里 40 条最大值 1.1197
  const samples = []
  for (let i = 0; i < CAP; i += 1) {
    const ratio = i === 0 ? 1.1197 : 0.98 + (i / CAP) * 0.1
    samples.push({ at: Date.now(), model: 'deepseek-v4.1-flash-1017', estimated: 200000, actual: Math.round(200000 * ratio) })
  }
  const r = T.decayWorstRatio(1.212642446467645, samples, CAP, 0)
  assert.equal(r.decayed, true, '线上那组数应该被判为「已无样本支撑」')
  assert.ok(r.next < 1.212642446467645, '衰减后必须比原值小')
  assert.ok(r.next >= 1.2, '不能低于下限 1.2')
})

// ---- 上游证明过的下界是衰减的硬地板（2026-12-09 线上撞出来的洞）----------
//
// 线上的链条：state 里 worstRatio = 1.4444（超窗反推的下界，不是测量值），
// 衰减 2 次把它削到 1.2288，系数从 1.5 掉到 1.2903。下一发同尺寸请求会再撞
// 一次超窗 → 自救重发 → 又抬回 1.4444 → 40 条样本后又衰减……
// 形成以样本窗口为周期的振荡，每次振荡白付一次超窗重发。

check('上游证明过的下界不许被衰减削掉', () => {
  const samples = fullSamples(1.10) // 缓冲最大值只支持 1.155
  const r = T.decayWorstRatio(1.4444, samples, CAP, 1.4444)
  assert.equal(r.decayed, false, 'provenFloor=1.4444 时不该衰减 —— 那是上游亲口否证过的事实')
  assert.equal(r.next, 1.4444)
})

check('衰减可以低于当前值，但不低于 provenFloor', () => {
  const samples = fullSamples(1.10) // 缓冲只支持 1.155
  const r = T.decayWorstRatio(1.40, samples, CAP, 1.30) // 证明过的下界是 1.30
  assert.equal(r.decayed, true, '1.40 明显高于证明过的 1.30，可以衰减')
  assert.ok(Math.abs(r.next - 1.30) < 1e-9, `应该停在 provenFloor 1.30，实际 ${r.next}`)
  assert.equal(r.heldByProof, true, '应该标明「是被证明的下界挡住的」，而不是被缓冲最大值挡住的')
})

check('provenFloor 低于缓冲支撑时，以缓冲为准', () => {
  const samples = fullSamples(1.30) // 缓冲支持 1.365
  const r = T.decayWorstRatio(1.50, samples, CAP, 1.20)
  assert.equal(r.decayed, true)
  assert.ok(Math.abs(r.next - 1.365) < 1e-9, `应该落在缓冲支撑的 1.365，实际 ${r.next}`)
  assert.equal(r.heldByProof, false)
})

check('provenFloor 传非法值时不崩、当作没有', () => {
  const samples = fullSamples(1.10)
  for (const bad of [null, undefined, -1, 0, NaN, 'x']) {
    const r = T.decayWorstRatio(1.40, samples, CAP, bad)
    assert.equal(r.decayed, true, `provenFloor=${String(bad)} 时应该正常衰减`)
  }
})

check('provenFloor 会落盘、会接回来', () => {
  const { INDEX_SRC: SRC } = { INDEX_SRC: readFileSync(join(dirname(SELF_PATH), '..', 'lib', 'index.js'), 'utf8') }
  assert.match(SRC, /provenFloor: stats\.provenFloor \|\| 0/, 'provenFloor 没写进落盘对象')
  assert.match(SRC, /adapter\.restoreProvenFloor\(persisted\.provenFloor\)/, '启动时没接回 provenFloor')
  // 恢复顺序：provenFloor 必须早于 samples（它是样本衰减的地板）
  const iFloor = SRC.indexOf('adapter.restoreProvenFloor(')
  const iSamples = SRC.indexOf('adapter.restoreSamples(')
  assert.ok(iFloor > 0 && iSamples > 0)
  assert.ok(iFloor < iSamples, 'provenFloor 应该比 samples 更早恢复')
})

check('restoreProvenFloor 真的能设值（副作用）', () => {
  const adapter = createCodeArtsAdapter({
    loadCredential: () => ({ ak: 'a', sk: 'b' }),
    loadAccounts: () => [],
    logger: { warn() {}, error() {}, info() {} },
  })
  const r = adapter.restoreProvenFloor(1.4444)
  assert.equal(r.accepted, true)
  assert.equal(adapter.inputBudgetStats().provenFloor, 1.4444)
  // 同时抬 worstRatio
  assert.equal(adapter.inputBudgetStats().worstRatio, 1.4444)
})

check('restoreProvenFloor 拒绝非法值与更小值', () => {
  // ⚠️ inputBudgetStats 是**模块级**的，不在 adapter 实例里 ——
  // 上一条测试已经把 provenFloor 设成 1.4444 了。所以这里必须从当前值出发，
  // 不能用「先设 1.30」这种假设（那样设不进去，因为 1.30 < 1.4444）。
  const adapter = createCodeArtsAdapter({
    loadCredential: () => ({ ak: 'a', sk: 'b' }),
    loadAccounts: () => [],
    logger: { warn() {}, error() {}, info() {} },
  })
  const before = adapter.inputBudgetStats().provenFloor
  assert.ok(before > 0, '前一条测试应该已经设过一个值')
  for (const bad of [null, undefined, -1, 0, before, before * 0.9, 99]) {
    const r = adapter.restoreProvenFloor(bad)
    assert.equal(r.accepted, false, `provenFloor=${String(bad)} 不该被接受`)
  }
  assert.equal(adapter.inputBudgetStats().provenFloor, before, '非法输入不该改变已有值')
  // 更大的值仍然能设进去
  const bigger = Math.min(T.INPUT_ESTIMATE_CAP, before + 0.01)
  const ok = adapter.restoreProvenFloor(bigger)
  assert.equal(ok.accepted, true)
  assert.equal(adapter.inputBudgetStats().provenFloor, bigger)
})

// ---- 落盘 / 恢复 ------------------------------------------------------------

check('落盘包含 samples（否则重启后分段能力丢失）', () => {
  assert.match(INDEX_SRC, /samples: Array\.isArray\(stats\.samples\)/, 'index.js 没把 samples 写进落盘对象')
  assert.match(INDEX_SRC, /estimated: s && s\.estimated/, '落盘时没带 estimated')
  assert.match(INDEX_SRC, /actual: s && s\.actual/, '落盘时没带 actual')
})

check('落盘指纹包含衰减（否则衰减那一次永远不写盘）', () => {
  assert.match(INDEX_SRC, /\(decay \? `\$\{decay\.at\}\|\$\{decay\.from\}\|\$\{decay\.to\}`/, '指纹没带 lastDecay')
})

check('启动时把样本接回来，且排在 worstRatio 之后', () => {
  const iRatio = INDEX_SRC.indexOf('adapter.restoreWorstRatio(')
  const iSamples = INDEX_SRC.indexOf('adapter.restoreSamples(')
  assert.ok(iRatio > 0, '没调 restoreWorstRatio')
  assert.ok(iSamples > 0, '没调 restoreSamples')
  assert.ok(iSamples > iRatio, '样本应该排在 worstRatio 之后恢复 —— 先接值再接证据')
})

check('restoreSamples 真的能用（副作用，不只看源码）', () => {
  const adapter = createCodeArtsAdapter({
    loadCredential: () => ({ ak: 'a', sk: 'b' }),
    loadAccounts: () => [],
    logger: { warn() {}, error() {}, info() {} },
  })
  const list = [
    { at: 1, model: 'm', estimated: 100000, actual: 110000 },
    { at: 2, model: 'm', estimated: 200000, actual: 190000 },
    { bad: true },
    null,
    { estimated: -1, actual: 5 },
  ]
  const r = adapter.restoreSamples(list)
  assert.equal(r.accepted, true)
  assert.equal(r.count, 2, `应该只接回 2 条合法样本，实际 ${r.count}`)
  const stats = adapter.inputBudgetStats()
  assert.equal(stats.samples.length, 2)
  assert.equal(stats.samples[0].estimated, 100000)
})

check('restoreSamples 拒绝空/非法输入时不破坏已有样本', () => {
  const adapter = createCodeArtsAdapter({
    loadCredential: () => ({ ak: 'a', sk: 'b' }),
    loadAccounts: () => [],
    logger: { warn() {}, error() {}, info() {} },
  })
  adapter.restoreSamples([{ at: 1, model: 'm', estimated: 100, actual: 110 }])
  const before = adapter.inputBudgetStats().samples.length
  for (const bad of [[], null, undefined, 'x']) {
    const r = adapter.restoreSamples(bad)
    assert.equal(r.accepted, false)
  }
  assert.equal(adapter.inputBudgetStats().samples.length, before, '非法输入不该清掉已有样本')
})

check('restoreSamples 只留最后 CAP 条（与内存窗口语义一致）', () => {
  const adapter = createCodeArtsAdapter({
    loadCredential: () => ({ ak: 'a', sk: 'b' }),
    loadAccounts: () => [],
    logger: { warn() {}, error() {}, info() {} },
  })
  const many = []
  for (let i = 0; i < CAP + 20; i += 1) many.push({ at: i, model: 'm', estimated: 1000 + i, actual: 1100 + i })
  const r = adapter.restoreSamples(many)
  assert.equal(r.count, CAP)
  const stats = adapter.inputBudgetStats()
  assert.equal(stats.samples.length, CAP)
  // 留的应该是最后 CAP 条
  assert.equal(stats.samples[0].at, 20)
})

// ---- 汇报 -------------------------------------------------------------------
let failed = 0
for (const r of results) {
  if (!r.ok) failed += 1
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}`)
  if (!r.ok) console.log('      ' + String(r.error).split('\n').slice(0, 5).join('\n      '))
}
console.log(`\n${results.length - failed}/${results.length} passed`)
if (failed > 0) process.exit(1)
