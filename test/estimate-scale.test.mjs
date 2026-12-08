// 估算放大系数回归测试（2026-12-06 深夜）。
// 跑法：node test/estimate-scale.test.mjs（run-all.mjs 会自动带上）。
// 不发任何真实请求、不读凭据，只验算术与常量口径。
//
// 这份测试存在的理由：2026-12-06 21:26 的一次真实失败
//   InferHub.ModelArts.81001.400: input token limit is 1048576
// 根因是「预算按真实 token 算、裁剪按估算值比」，而估算器系统性低估 16.7%。
// 下面第 3 条就是那次的算式复现 —— 它必须红，否则这次修正等于没装。
import assert from 'node:assert/strict'
import { forTest as T } from '../lib/adapter.js'

const results = []
function check(name, fn) {
  try {
    fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error: (error && error.stack) || String(error) })
  }
}

// 2026-12-06 本机实测的自校准样本（/models 的 inputBudgetStats.samples 原值）。
// 真实/估算 = 1.048 / 1.050 / 1.166 / 1.051 / 1.167，最坏 1.1667。
const OBSERVED = [
  { estimated: 95491, actual: 100069 },
  { estimated: 96218, actual: 101048 },
  { estimated: 249139, actual: 290606 },
  { estimated: 96966, actual: 101902 },
  { estimated: 249587, actual: 291204 },
]
const WORST_RATIO = Math.max(...OBSERVED.map((s) => s.actual / s.estimated))

// ---- 1. 常量口径 ------------------------------------------------------------
check('下限 1.2 覆盖实测最坏低估，且不高于上限 1.5', () => {
  assert.equal(T.INPUT_ESTIMATE_FLOOR, 1.2)
  assert.equal(T.INPUT_ESTIMATE_CAP, 1.5)
  assert.ok(T.INPUT_ESTIMATE_FLOOR > WORST_RATIO, `floor 必须盖住实测最坏 ${WORST_RATIO}`)
  assert.ok(T.INPUT_ESTIMATE_CAP >= T.INPUT_ESTIMATE_FLOOR)
})

check('窗口余量从 6% 降到 2%（误差改由估算侧承担）', () => {
  assert.equal(T.INPUT_HEADROOM_RATIO, 0.02)
})

// ---- 2. 系数函数本身 --------------------------------------------------------
check('没采到样本时用下限', () => {
  assert.equal(T.inputEstimateScale(0), T.INPUT_ESTIMATE_FLOOR)
  assert.equal(T.inputEstimateScale(undefined), T.INPUT_ESTIMATE_FLOOR)
})

check('采到更坏的比值时抬到它之上（留 5% 缓冲）', () => {
  const scale = T.inputEstimateScale(WORST_RATIO)
  assert.ok(scale > WORST_RATIO, `系数 ${scale} 必须大于实测比值 ${WORST_RATIO}`)
  assert.ok(scale <= T.INPUT_ESTIMATE_CAP)
})

check('比值再大也不超过上限 1.5', () => {
  assert.equal(T.inputEstimateScale(3.0), T.INPUT_ESTIMATE_CAP)
  assert.equal(T.inputEstimateScale(99), T.INPUT_ESTIMATE_CAP)
})

check('劣化输入不会返回异常值', () => {
  for (const bad of [NaN, -1, Infinity, null, 'x']) {
    const s = T.inputEstimateScale(bad)
    assert.ok(Number.isFinite(s) && s >= T.INPUT_ESTIMATE_FLOOR && s <= T.INPUT_ESTIMATE_CAP, `input=${bad} -> ${s}`)
  }
})

// ---- 3. 接线：闸门必须真的用了这套预算 ---------------------------------------
//
// 这一节是**源码结构判据**，不是算术判据。
//
// 为什么非要它：第一版测试只验 resolveGateBudget 算得对，于是把主流程那行
// 改回 `estimateBudgetTokens = budgetTokens`（等于撤掉整条修正）测试照样全绿 ——
// 测的是「函数算得对」，不是「闸门用了它」。那是本仓库登记过的假守卫形态。
//
// 判据只认「主流程那一行长什么样」，两种退化写法都必须变红：
//   ① 裁调用接了真实预算 budgetTokens（口径错、等于没放大）；
//   ② 算出来但没接到裁剪上（死变量）。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SELF_PATH = fileURLToPath(import.meta.url)
const SELF_SRC = readFileSync(SELF_PATH, 'utf8')
// 判据读的必须是**本测试实际导入的那份** adapter，所以从自己的 import 行里
// 把 specifier 抠出来。写死 '../lib/adapter.js' 的话，变异验证把整份测试复制到
// 沙箱、只改 import 路径时，结构判据仍在读现役文件 ⇒ 变异体永远变不红，
// 那正是本仓库登记过的「测的是文件在不在」这一形态。
const ADAPTER_SPECIFIER = /\bfrom\s+'([^']*adapter[^']*)'/.exec(SELF_SRC)?.[1]
assert.ok(ADAPTER_SPECIFIER, '本测试里找不到 adapter 的 import 行')
const ADAPTER_SRC = readFileSync(
  join(dirname(SELF_PATH), ADAPTER_SPECIFIER),
  'utf8',
)

check('主流程用 resolveGateBudget 一次算出三个数', () => {
  assert.match(
    ADAPTER_SRC,
    /(const \{ budgetTokens, estimateScale, estimateBudgetTokens \}\s*=\s*resolveGateBudget\(|let budgetTokens = gatePlan\.gate\.budgetTokens)/,
    '主流程没有从 resolveGateBudget 解构出这三个数 —— 有人把它改回各自就地计算了',
  )
})

check('裁剪函数吃的是 estimateBudgetTokens，不是真实预算', () => {
  assert.match(
    ADAPTER_SRC,
    /capMessagesByTokenBudget\(projected, tools, (gate|forced|relaxedGate)\.estimateBudgetTokens\)/,
    '裁剪调用没有接 estimateBudgetTokens：口径不一致，估算低估会重新把请求顶过墙',
  )
  assert.doesNotMatch(
    ADAPTER_SRC,
    /capMessagesByTokenBudget\(projected, tools, (gate|forced|relaxedGate)\.budgetTokens\)/,
    '裁剪调用接了真实预算 budgetTokens —— 这正是 2026-12-06 那次超窗的成因',
  )
})

check('降级的装不装得下，也用同一套口径判', () => {
  assert.match(
    ADAPTER_SRC,
    /const tooBigForDowngrade = estimatedSentTokens > downgradeEstimateSide/,
    '降级判定没走估算侧预算：会放行一次必然装不下的降级，白扣一次积分',
  )
  assert.match(
    ADAPTER_SRC,
    /resolveGateBudget\(\s*inputLimitFor\(AUTO_DOWNGRADE_MODEL\)/,
    '降级预算没复用 resolveGateBudget —— 同语义两套判据必然漂移',
  )
})

// ---- 4. 算式复现：这一条是本次缺陷的墓碑 --------------------------------------
check('1M 窗口：估算侧预算 × 系数 必须不越过上游硬墙', () => {
  const wall = T.INPUT_LIMIT_TOKENS
  for (const ratio of [0, WORST_RATIO, 1.25]) {
    const g = T.resolveGateBudget(wall, T.MAX_MAX_TOKENS, ratio)
    // 最坏情况：估算刚好用满，真实按系数放大。
    const worstActual = Math.ceil(g.estimateBudgetTokens * g.estimateScale)
    assert.ok(
      worstActual <= wall,
      `ratio=${ratio} scale=${g.estimateScale.toFixed(3)} estBudget=${g.estimateBudgetTokens} worstActual=${worstActual} > wall=${wall}`,
    )
  }
})

check('反向验证：旧的「只留 6% 余量、不放大估算」确实会越墙', () => {
  const wall = T.INPUT_LIMIT_TOKENS
  // 旧算法：预算 920126，裁剪按同一个数字比，然后真实按最坏比值放大。
  const oldBudget = wall - T.MAX_MAX_TOKENS - Math.floor(wall * 0.06)
  const oldWorstActual = Math.ceil(oldBudget * WORST_RATIO)
  assert.ok(
    oldWorstActual > wall,
    `旧算法应当越墙（worstActual=${oldWorstActual}），否则这次的根因判断是错的`,
  )
  // 越墙幅度要落在「几十万分之一」这个量级 —— 与实测的 25k 吻合，不是别的病。
  const overflow = oldWorstActual - wall
  assert.ok(overflow > 10000 && overflow < 60000, `越墙 ${overflow} token 与实测 24974 不在同一量级`)
})

check('估算值本身不被放大（自校准口径必须保持原始）', () => {
  // estimateSideBudget 只缩预算；估算器本身一字不改。
  const sample = '中文中文中文abcdef'
  assert.equal(T.estimateTokensOfText(sample), T.estimateTokensOfText(sample))
  const raw = T.estimateTokensOfText('一二三四五')
  assert.equal(raw, 5) // 中文 1.0 token/字，不带任何系数
})

// ---- 4. 预算函数的基本性质 ---------------------------------------------------
check('预算 = 窗口 − 输出预留 − 余量，且不为负', () => {
  assert.equal(T.inputBudgetTokens(1000000, 65536), 1000000 - 65536 - 20000)
  assert.ok(T.inputBudgetTokens(1000, 65536) >= 1024)
  assert.ok(T.inputBudgetTokens(NaN, 0) > 0)
})

check('estimateSideBudget 不小于 1024（不把预算压成 0）', () => {
  assert.ok(T.estimateSideBudget(1000, 1.5) >= 1024)
  assert.equal(T.estimateSideBudget(100000, 1), 100000)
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
