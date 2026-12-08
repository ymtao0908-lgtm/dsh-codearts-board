// 「输入超窗 → 就地裁小 → 重发」与「系数按体积分段」的回归测试（2026-12-07）。
// 跑法：node test/overshoot-shrink.test.mjs（run-all.mjs 会自动带上）。
// 不发任何真实请求、不读凭据。
//
// 这份测试存在的理由：2026-12-06 21:26 起连续两轮
//   InferHub.ModelArts.81001.400: input token limit is 1048576
// 当时的写法是「把实测下界并进 worstRatio、打个 warn、然后 throw」——
// 也就是说**这一轮必然失败**，修正在下一轮才生效。用户看到的是「本轮运行失败」。
// P0 把它改成当场自救，所以这里要咬三件事：
//   ① 算式本身（反推下界、15% 保险步进、系数只能往上抬）；
//   ② 分段只许放宽，样本不足退回全局；
//   ③ **接线**：两条超窗通道都真的调了自救，且自救真的改了下一发要用的 body。
// ③ 必须读源码结构，否则把调用删掉、只留函数，测试照样全绿 —— 那是本仓库
// 登记过的假守卫形态（测「函数说了什么」，不测「世界变了没有」）。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { forTest as T, createCodeArtsAdapter } from '../lib/adapter.js'

const results = []
function check(name, fn) {
  try {
    fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error: (error && error.stack) || String(error) })
  }
}

const WALL = T.INPUT_LIMIT_TOKENS // 1048576
const OUT = T.MAX_MAX_TOKENS // 65536

// ---- 1. planOvershootShrink：反推下界 --------------------------------------
check('真实场景：估 755612（估算侧预算用满）撞墙，下界 1.389 高于当前 1.273', () => {
  // 这是 P0 真正要救的那一形态：闸门按系数 1.2732 放出 755612 估算单位
  // （折真实 962069 < 1048576，理论上安全），但这一批历史的中文密度比样本更高，
  // 真实比值到了 1.39+ —— 于是照样撞墙。此时 sent 仍远低于 limit，
  // 下界 = limit/sent = 1.3886，正好高于当前系数。
  const sent = 755612
  const current = T.inputEstimateScale(1.2126) // 1.2732
  const plan = T.planOvershootShrink(WALL, OUT, sent, current)
  assert.equal(plan.reason, 'ok')
  assert.ok(Math.abs(plan.impliedFloor - WALL / sent) < 1e-9, `impliedFloor=${plan.impliedFloor}`)
  assert.ok(plan.scale > current, `scale=${plan.scale} 没有高于 current=${current}`)
  assert.ok(plan.scale >= (WALL / sent) * T.OVERSHOOT_SAFETY - 1e-9)
})

check('估已接近墙时下界反而小于下限 → 不白试（超窗不是估算误差造成的）', () => {
  // 估 90 万 → 下界 1.165 < 下限 1.2。这种超窗多半是工具定义/上游改口径，
  // 抬系数救不了，老实报错比再撞一次好。
  const plan = T.planOvershootShrink(WALL, OUT, 900000, 1.2)
  assert.equal(plan.scale, null)
  assert.equal(plan.reason, 'floor-not-worse')
})

check('收缩后的预算真的能压到墙下（按新系数折算）', () => {
  const sent = 755612
  const current = T.inputEstimateScale(1.2126)
  const plan = T.planOvershootShrink(WALL, OUT, sent, current)
  assert.equal(plan.reason, 'ok')
  // 新预算用的是「估算单位」：下一发同样的历史仍会被估成 sent 这么多，
  // 只是这次从 sent 里裁掉更多，裁到 ≤ plan.estimateBudgetTokens。
  // 把最终预算折回真实 token（× 新系数），必须落在墙内。
  const worstActual = Math.ceil(plan.estimateBudgetTokens * plan.scale)
  assert.ok(worstActual <= WALL, `换算回真实仍越墙：${worstActual} > ${WALL}`)
  // 而且它必须真的比「这一发实际发出去的」更小，否则收缩毫无意义。
  assert.ok(plan.estimateBudgetTokens < sent, `新预算 ${plan.estimateBudgetTokens} 不小于这一发的 ${sent}`)
})

check('15% 保险步进：预算不高于「这一发估算 × 0.85」', () => {
  const sent = 755612
  const plan = T.planOvershootShrink(WALL, OUT, sent, T.inputEstimateScale(1.2126))
  const byStep = Math.max(1024, Math.floor(sent * T.OVERSHOOT_SHRINK_STEP))
  assert.ok(plan.estimateBudgetTokens <= byStep, `预算 ${plan.estimateBudgetTokens} 超过步进上限 ${byStep}`)
})

check('这一发本来就没超（下界不高于当前系数）→ 拒绝重发', () => {
  // 估 70 万、墙 1M：下界 1.498，拿 1.5 当当前系数时它不更高 → 不该重发。
  const plan = T.planOvershootShrink(WALL, OUT, 700000, 1.5)
  assert.equal(plan.scale, null)
  assert.equal(plan.reason, 'floor-not-worse')
})

check('没有可用的估算体积 → 拒绝重发（不许盲猜）', () => {
  for (const bad of [0, -1, NaN, undefined, null, 'x']) {
    const plan = T.planOvershootShrink(WALL, OUT, bad, 1.2)
    assert.equal(plan.scale, null, `est=${bad} 竟然算出了系数`)
    assert.equal(plan.reason, 'no-measurement')
  }
})

check('系数上限 1.5 不会被突破', () => {
  // 估 100 万、墙 1048576 → 下界只有 1.048，比 1.2 小，会走 floor-not-worse；
  // 取一个下界极大的场合（估算器严重低估），确认封顶。
  const plan = T.planOvershootShrink(WALL, OUT, 200000, 1.2)
  assert.equal(plan.scale, T.INPUT_ESTIMATE_CAP)
})

// ---- 2. 体积分段：只许放宽 ------------------------------------------------
check('分段边界与最少样本数', () => {
  assert.deepEqual(
    T.INPUT_RATIO_BANDS.map((b) => b.label),
    ['lt-150k', '150k-400k', '400k-700k', 'gte-700k'],
  )
  assert.equal(T.INPUT_BAND_MIN_SAMPLES, 2)
  assert.equal(T.inputRatioBandOf(149999), 'lt-150k')
  assert.equal(T.inputRatioBandOf(150000), '150k-400k')
  assert.equal(T.inputRatioBandOf(700000), 'gte-700k')
  assert.equal(T.inputRatioBandOf(NaN), 'lt-150k')
})

check('段内样本不足 2 条时退回全局系数（不自作聪明）', () => {
  const samples = [{ estimated: 500000, actual: 505000 }] // 52 万档只有 1 条
  const pick = T.inputEstimateScaleForVolume(1.2126, 500000, samples)
  assert.equal(pick.band.used, false)
  assert.ok(pick.scale > 1.2126, '样本不足时必须退回全局（更保守）')
})

check('段内样本够、且本段比值明显更好 → 放宽，但不低于全局下限', () => {
  const samples = [
    { estimated: 500000, actual: 505000 },
    { estimated: 520000, actual: 526000 },
  ]
  const pick = T.inputEstimateScaleForVolume(1.2126, 500000, samples)
  assert.equal(pick.band.used, true)
  assert.equal(pick.band.band, '400k-700k')
  assert.ok(pick.scale < T.inputEstimateScale(1.2126), `没放宽：${pick.scale}`)
  // 永远不低于下限（下限本身就是保守值，再低就是冒险）。
  assert.ok(pick.scale >= T.INPUT_ESTIMATE_FLOOR)
})

check('本段更坏时绝不比全局宽（min 的语义）', () => {
  const samples = [
    { estimated: 500000, actual: 640000 },
    { estimated: 520000, actual: 660000 },
  ]
  const pick = T.inputEstimateScaleForVolume(1.1, 500000, samples)
  const global = T.inputEstimateScale(1.1)
  assert.ok(pick.scale <= global + 1e-9, `分段比全局更宽：${pick.scale} > ${global}`)
})

// ---- 3. gateProjectedByVolume：裁两遍 -------------------------------------
function makeMessages(count, charsEach) {
  const out = [{ role: 'system', content: 's'.repeat(100) }]
  for (let i = 0; i < count; i += 1) out.push({ role: 'user', content: 'a'.repeat(charsEach) })
  return out
}

check('没有样本时分段不放宽，relaxPass=false', () => {
  const msgs = makeMessages(50, 4000)
  const plan = T.gateProjectedByVolume(msgs, null, WALL, OUT, 1.2126, [])
  assert.equal(plan.relaxPass, false)
  assert.equal(plan.band.used, false)
  assert.ok(plan.gate.estimateBudgetTokens > 0)
})

check('第一遍没裁过消息 → 不算放宽（否则「生效次数」永远虚高）', () => {
  // 2026-12-08 线上：94 次请求里 88 次被记成 relaxPass，而短会话本来一条都不用裁。
  // 判据必须是「真的多留了消息」，不是「本段系数更低」。
  const msgs = makeMessages(5, 100) // 体积小到第一遍就会全留
  const samples = [
    { estimated: 200, actual: 190 },
    { estimated: 300, actual: 280 },
  ]
  const plan = T.gateProjectedByVolume(msgs, null, WALL, OUT, 1.2126, samples)
  assert.equal(plan.capped.trimmed, 0, '这份构造本该一条都不裁')
  assert.equal(plan.relaxPass, false, '第一遍没裁过却记成放宽生效')
})

check('放宽生效时必须带上「多留了几条」', () => {
  const msgs = makeMessages(400, 8000)
  const samples = [
    { estimated: 780000, actual: 800000 },
    { estimated: 800000, actual: 820000 },
  ]
  const plan = T.gateProjectedByVolume(msgs, null, WALL, OUT, 1.3, samples)
  if (plan.relaxPass) {
    assert.ok(plan.keptGain > 0, `relaxPass 为真但 keptGain=${plan.keptGain}`)
    assert.ok(plan.capped.messages.length > 0)
  }
  // 不论放宽与否，这两个数必须自洽：记的 gain 就是两遍之差。
  if (!plan.relaxPass) assert.equal(plan.keptGain, undefined)
})

check('放宽那一遍只会留下更多消息，且预算更大', () => {
  // 造一份「按全局系数会被裁」的历史，再给同段的低比值样本。
  const msgs = makeMessages(400, 8000) // 估算约 400*2000 = 80 万
  const global = T.resolveGateBudget(WALL, OUT, 1.3)
  const tight = T.capMessagesByTokenBudget(msgs, null, global.estimateBudgetTokens)
  const samples = [
    { estimated: 780000, actual: 800000 },
    { estimated: 800000, actual: 820000 },
  ]
  const plan = T.gateProjectedByVolume(msgs, null, WALL, OUT, 1.3, samples)
  if (plan.relaxPass) {
    assert.ok(
      plan.capped.messages.length >= tight.messages.length,
      '放宽之后留下的消息反而更少 —— 那不是放宽',
    )
    assert.ok(
      plan.gate.estimateBudgetTokens > global.estimateBudgetTokens,
      'relaxPass 为真但预算没变大',
    )
    assert.ok(plan.capped.estimatedTokens <= plan.gate.estimateBudgetTokens)
  } else {
    // 这份构造没触发放宽也是合法结果（说明全局系数本来就够宽）。
    assert.ok(plan.gate.estimateBudgetTokens >= global.estimateBudgetTokens)
  }
})

// ---- 4. 接线：两条通道都必须真的调了自救 --------------------------------
const SELF_PATH = fileURLToPath(import.meta.url)
const SELF_SRC = readFileSync(SELF_PATH, 'utf8')
const ADAPTER_SPECIFIER = /\bfrom\s+'([^']*adapter[^']*)'/.exec(SELF_SRC)?.[1]
assert.ok(ADAPTER_SPECIFIER, '本测试里找不到 adapter 的 import 行')
const ADAPTER_SRC = readFileSync(join(dirname(SELF_PATH), ADAPTER_SPECIFIER), 'utf8')

check('HTTP 400 通道：超窗后先试收缩重发，再走记账', () => {
  assert.match(
    ADAPTER_SRC,
    /code === 'CONTEXT_WINDOW_EXCEEDED' && !options\.signal\?\.aborted && applyOvershootShrink\('http-400'\)/,
    'HTTP 400 超窗分支没有调用 applyOvershootShrink —— 这一轮又会整轮失败',
  )
  // 位置要求：必须在 entry.release()/freeSlot 之后，否则重发要占两个并发名额。
  const releaseAt = ADAPTER_SRC.indexOf("applyOvershootShrink('http-400')")
  const relIdx = ADAPTER_SRC.lastIndexOf('entry.release()', releaseAt)
  assert.ok(relIdx > 0 && relIdx < releaseAt, '自救发生在释放并发名额之前：重发会把名额占满')
})

check('SSE 流内通道：必须一字未交付才允许重发', () => {
  assert.match(
    ADAPTER_SRC,
    /streamCode === 'CONTEXT_WINDOW_EXCEEDED' &&\s*blocks\.size === 0 &&\s*chars === 0/s,
    '流内超窗没有检查「一个字都没交付」—— 已吐过正文再重发会让用户看到两份内容',
  )
  assert.match(ADAPTER_SRC, /streamShrunk = true/, '没有置 streamShrunk 标记')
  assert.match(ADAPTER_SRC, /continue streamRetry/, '流内拒绝之后没有回到外层重发环')
  // 单独钉一条：光有「条件 + 标记 + continue」还不够 —— 把 applyOvershootShrink('stream')
  // 换成 false 时，上面三条全都还成立，测试却会绿。变异验证抓到过这个洞。
  assert.match(
    ADAPTER_SRC,
    /applyOvershootShrink\('stream'\)/,
    '流内超窗分支没有真的调用自救 —— 条件判了、标记置了，却没人去裁小',
  )
})

check('自救会改写下一发真正用的 body.messages', () => {
  // 只返回 true 不改 body 等于没救：下一发还是同一份超窗的 payload。
  const start = ADAPTER_SRC.indexOf('const applyOvershootShrink')
  const end = ADAPTER_SRC.indexOf('const declaredContextTokens')
  const body = ADAPTER_SRC.slice(start, end)
  assert.ok(start > 0 && end > start, '找不到 applyOvershootShrink 的函数体')
  assert.match(body, /body\.messages = next\.capped\.messages/, '自救没把裁小的消息写回 body')
  assert.match(body, /estimatedSentTokens = next\.capped\.estimatedTokens/, '自救没更新「这一发实际多大」')
  assert.match(body, /overshootShrinks >= 1/, '自救没有「本轮只做一次」的上限')
  assert.match(body, /if \(next\.capped\.ok === false\)/, '自救没有「重裁后仍塞不下就放弃」的出口')
})

check('15% 保险步进真的进了预算（只传系数会把这道保险丢掉）', () => {
  // 这一条是实测抓到的接线 bug：当初 buildGatePlan 只收 scaleOverride，
  // planOvershootShrink 算出的 estimateBudgetTokens（按 0.85 缩的那个）
  // 被静默丢弃 —— 系数生效了，预算却按系数算回原来那么大，第二次照样撞墙。
  assert.match(
    ADAPTER_SRC,
    /buildGatePlan\(plan\.scale, plan\.estimateBudgetTokens\)/,
    'applyOvershootShrink 没把 plan.estimateBudgetTokens 传进 buildGatePlan：15% 步进白算',
  )
  assert.match(
    ADAPTER_SRC,
    /const buildGatePlan = \(scaleOverride, budgetCap\)/,
    'buildGatePlan 没有预算上限参数',
  )
  assert.match(
    ADAPTER_SRC,
    /Math\.min\(forced\.estimateBudgetTokens, Math\.floor\(budgetCap\)\)/,
    'buildGatePlan 没在「按系数算出的预算」与「保险上限」之间取更小者',
  )
})

check('外层重发环存在，且成功交付后才 break', () => {
  assert.match(ADAPTER_SRC, /streamRetry: for \(;;\) \{/, '没有外层重发环：流内自救无处可去')
  const finishAt = ADAPTER_SRC.indexOf("yield { type: 'finish', reason: finish }")
  const breakAt = ADAPTER_SRC.indexOf('break streamRetry')
  assert.ok(finishAt > 0 && breakAt > finishAt, 'break streamRetry 必须在 yield finish 之后')
})

check('主动放弃的流不许被判成「空回答」（否则重发链路第一步就断）', () => {
  // 这一条是接线后实测发现的真拦截：走出 for-await 之后，主流程先跑
  // `if (!finishReason && chars === 0) throw EMPTY_RESPONSE` ——
  // 而主动放弃的流必然两者都成立，于是它在走到 `if (streamShrunk) continue` 之前
  // 就抛了。用户看到的错从 81001 变成「流在拿到任何正文前中断」，还是失败。
  assert.match(
    ADAPTER_SRC,
    /if \(!streamShrunk && !finishReason && chars === 0\) \{/,
    '空回答判定没有排除 streamShrunk：主动放弃的流会在这里抛错，重发走不到',
  )
  // streamDone 同理：不能把它记成 true，否则账本把这一发当作正常轮。
  assert.match(
    ADAPTER_SRC,
    /streamDone = !streamShrunk/,
    'streamDone 被无条件置 true：放弃掉的那一发会被账本记成正常轮',
  )
})

// ---- 5. 账本字段：必须能在 /models 看见 -----------------------------------
check('inputBudgetStats 声明了新增的五个字段', () => {
  const start = ADAPTER_SRC.indexOf('const inputBudgetStats = {')
  const end = ADAPTER_SRC.indexOf('const INPUT_SAMPLE_CAP')
  const body = ADAPTER_SRC.slice(start, end)
  for (const key of ['bandRelaxCalls', 'lastBandRelax', 'overshootShrinkCalls', 'lastOvershootShrink']) {
    assert.ok(body.includes(key + ':'), `inputBudgetStats 没声明 ${key} —— 运行时会变成隐式属性`)
  }
})

check('bandRelax 记的 globalScale 是「不放宽会用多大」，不是放宽后的值', () => {
  // 2026-12-08 线上撞到的记账错位：globalScale 记成了 1.2（放宽值），
  // 而真实全局系数是 1.2725。看板上因此写着「全局只有 1.2」，
  // 把整条修正的效果读丢了 —— 6% 的差别正好是这条优化救回来的量。
  const start = ADAPTER_SRC.indexOf('if (gatePlan.relaxPass) {')
  const end = ADAPTER_SRC.indexOf('let estimatedSentTokens', start)
  const body = ADAPTER_SRC.slice(start, end)
  assert.ok(start > 0 && end > start, '找不到 bandRelax 记账块')
  assert.match(body, /globalScale: gatePlan\.band && Number\.isFinite\(gatePlan\.band\.globalScale\)/,
    'globalScale 没从 pick.band.globalScale 取（那里才是放宽前的值）')
  assert.doesNotMatch(body, /globalScale: gatePlan\.gate\.estimateScale/,
    'globalScale 取了 gate.estimateScale —— relaxPass 时那已经是放宽后的系数')
  assert.match(body, /relaxedScale: estimateScale/, '没单独记放宽后的系数，两个数混成一个就分不清了')
})

check('导出器有拷贝新增字段（不然 /models 拿不到）', () => {
  const start = ADAPTER_SRC.indexOf('inputBudgetStats: () => ({')
  const end = ADAPTER_SRC.indexOf('samples: inputBudgetStats.samples.map', start)
  const body = ADAPTER_SRC.slice(start, end)
  assert.ok(body.includes('lastBandRelax:'), '导出器漏了 lastBandRelax')
  assert.ok(body.includes('lastOvershootShrink'), '导出器漏了 lastOvershootShrink')
})

check('实例 getter 真的能读出这两个数（副作用，不只看源码）', () => {
  const a = createCodeArtsAdapter({
    loadCredential: () => ({ ak: 'x', sk: 'y', source: 'test' }),
    loadAccounts: () => [],
    logger: { warn() {}, error() {}, info() {} },
    resolveAttachments: () => null,
  })
  const stats = a.inputBudgetStats()
  assert.equal(typeof stats.overshootShrinkCalls, 'number')
  assert.equal(typeof stats.bandRelaxCalls, 'number')
  assert.ok('lastOvershootShrink' in stats)
  assert.ok('lastBandRelax' in stats)
})

check('构建戳含本版两段（热加载撞 DUPLICATE_ADAPTER 时能查出来）', () => {
  assert.ok(T.ADAPTER_BUILD_STAMP.includes('+overshoot-shrink-resend'), '戳没加 overshoot-shrink-resend')
  assert.ok(T.ADAPTER_BUILD_STAMP.includes('+input-ratio-bands'), '戳没加 input-ratio-bands')
  assert.ok(T.ADAPTER_BUILD_STAMP.includes('+shrink-budget-cap'), '戳没加 shrink-budget-cap')
  assert.ok(T.ADAPTER_BUILD_STAMP.includes('+band-relax-real-gain'), '戳没加 band-relax-real-gain')
})

check('这两条账真的落盘（重启之后还能回答「救过几次」）', () => {
  // 落盘是 index.js 的 persistBudgetObservation。不接进去的话，内存里记得再清楚，
  // 一次热重载就全归零，下次超窗又会以为「这条防线没装过」。
  const INDEX_SRC = readFileSync(join(dirname(SELF_PATH), '..', 'lib', 'index.js'), 'utf8')
  const start = INDEX_SRC.indexOf('const persistBudgetObservation = () => {')
  const end = INDEX_SRC.indexOf('lastBudgetObserveKey = key', start)
  assert.ok(start > 0 && end > start, '找不到 persistBudgetObservation 的函数体')
  const body = INDEX_SRC.slice(start, end)
  assert.match(body, /overshootShrinkCalls: stats\.overshootShrinkCalls \|\| 0/, 'overshootShrinkCalls 没落盘')
  assert.match(body, /lastOvershootShrink: overshoot/, 'lastOvershootShrink 没落盘')
  assert.match(body, /bandRelaxCalls: stats\.bandRelaxCalls \|\| 0/, 'bandRelaxCalls 没落盘')
  assert.match(body, /lastBandRelax: bandRelax/, 'lastBandRelax 没落盘')
  // 指纹也必须含它们：只有「这两条变了、别的一动没动」的那一轮才不会写盘。
  assert.match(body, /\$\{overshoot\.at\}\|\$\{overshoot\.phase\}/, '落盘指纹没带 lastOvershootShrink')
  assert.match(body, /\$\{bandRelax\.at\}\|\$\{bandRelax\.band\}/, '落盘指纹没带 lastBandRelax')
})

check('overDeclared 判据必须同量纲（估算单位 ≠ 真实 token）', () => {
  // 2026-12-08 线上核查抓到：判据左边是估算单位、右边是模型声明的真实 token。
  // 估算比真实小 1/系数 ≈ 21%，于是「真实刚过声明线、估算还没过」的那一截全被漏掉。
  // 实测 40 条样本：按真实口径超声明 40 条，按原来的估算口径只有 29 条。
  const start = ADAPTER_SRC.indexOf('const declaredContextTokens = contextWindowOf(model)')
  const end = ADAPTER_SRC.indexOf('if (capped.trimmed > 0) {', start)
  const body = ADAPTER_SRC.slice(start, end)
  assert.ok(start > 0 && end > start, '找不到超自报观测块')
  assert.match(
    body,
    /const estimatedAsRealTokens = Math\.ceil\(\(estimatedSentTokens \|\| 0\) \* estimateScale\)/,
    '没有把估算折成真实再比 —— 两个量纲直接比会漏报约 21%',
  )
  assert.match(
    body,
    /estimatedAsRealTokens > 0 && estimatedAsRealTokens > declaredContextTokens/,
    '比较用的还是原来的估算口径',
  )
  assert.doesNotMatch(
    body,
    /estimatedSentTokens > 0 && estimatedSentTokens > declaredContextTokens/,
    '退回了旧的量纲错配写法',
  )
})

check('自救多裁掉的那一批也计入 trimmedCalls / lastTrim', () => {
  // 主流程在进重试环**之前**就写死了 trimmedCalls 与 lastTrim，自救是在环内又裁一次。
  // 不补的话账本回答不了「这一轮到底裁掉多少条」：主流程记的是第一遍（可能一条没裁），
  // 而用户真正感受到的缩短来自第二遍。
  const start = ADAPTER_SRC.indexOf('const applyOvershootShrink')
  const end = ADAPTER_SRC.indexOf('const declaredContextTokens')
  const body = ADAPTER_SRC.slice(start, end)
  assert.match(body, /const extraTrimmed = Math\.max\(0, next\.capped\.trimmed \| 0\)/, '没取自救的裁剪量')
  assert.match(body, /inputBudgetStats\.trimmedCalls \+= 1/, '自救的裁剪没计入 trimmedCalls')
  assert.match(body, /fromOvershootShrink: true/, 'lastTrim 没标出「这条来自超窗自救」，会和闸门正常裁剪混在一起')
})

check('被放弃的那一发要留下原因码（否则账本多一条无名红行）', () => {
  const start = ADAPTER_SRC.indexOf("streamShrunk = true")
  const end = ADAPTER_SRC.indexOf('throw llmError(', start)
  const body = ADAPTER_SRC.slice(start, end)
  assert.match(body, /failureCode = 'CONTEXT_WINDOW_EXCEEDED'/, '没钉 failureCode：账本会记一条 ec=null 的红行')
  assert.match(body, /failureMessage = /, '没写 failureMessage：事后分不清「真失败」和「被自救牺牲」')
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
