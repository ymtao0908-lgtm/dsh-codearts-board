// worstRatio 落盘恢复的回归测试（2026-12-07）。
// 跑法：node test/worst-ratio-restore.test.mjs（run-all.mjs 会自动带上）。
// 不发真实请求、不读写生产状态文件，只验算术、判据与接线。
//
// 这份测试存在的理由：worstRatio 原来只活在内存里。它涨起来通常**不伴随**
// 任何别的观测变化（同一轮里没有新 504、没有新的超自报、没有降级、上一轮成本
// 也没变，只有比值从 1.2116 挪到 1.2121），于是落盘指纹不变、那次永远不写盘，
// 重启恢复回来的就是个旧数 —— 而系数正是拿它算的。
// 所以这里要咬两件事：① 恢复只准往上抬；② worstRatio 必须进落盘指纹。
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

// 2026-12-07 实测落盘值（<DSH_HOME>/.codearts-board-state.json 的
// budgetObservation.worstRatio 原值），与内存值的关系就是这次要处理的真实场景。
const PERSISTED = 1.212642446467645
const IN_MEMORY_AFTER_RESTART = 0
const IN_MEMORY_LIVE = 1.2121

// ---- 1. 判据函数：只准往上抬 ------------------------------------------------
check('落盘值高于当前值时采纳', () => {
  const v = T.judgeRestoredRatio(PERSISTED, IN_MEMORY_AFTER_RESTART)
  assert.equal(v.accepted, true)
  assert.equal(v.worstRatio, PERSISTED)
  assert.equal(v.reason, 'ok')
})

check('落盘值不高于当前值时忽略（别把刚采到的更坏值抹掉）', () => {
  const v = T.judgeRestoredRatio(1.1, 1.25)
  assert.equal(v.accepted, false)
  assert.equal(v.reason, 'not-better')
  // 被拒时返回的必须是当前值，不能是候选值 —— 否则调用方照抄就污染了内存。
  assert.equal(v.worstRatio, 1.25)
})

check('相等也算「不更好」，不重复写入', () => {
  const v = T.judgeRestoredRatio(1.2121, 1.2121)
  assert.equal(v.accepted, false)
  assert.equal(v.reason, 'not-better')
})

check('超过系数上限的比值一律不收', () => {
  const v = T.judgeRestoredRatio(T.INPUT_ESTIMATE_CAP + 0.1, 0)
  assert.equal(v.accepted, false)
  assert.equal(v.reason, 'above-cap')
  // 恰好等于上限要收（那是合法边界，不是越界）。
  assert.equal(T.judgeRestoredRatio(T.INPUT_ESTIMATE_CAP, 0).accepted, true)
})

check('垃圾输入不会变成合法比值', () => {
  for (const bad of [null, undefined, NaN, -1, 0, '', 'abc', Infinity, -Infinity, [], {}]) {
    const v = T.judgeRestoredRatio(bad, 0)
    assert.equal(v.accepted, false, `input=${JSON.stringify(bad)} 被误收为 ${v.worstRatio}`)
    assert.equal(v.reason, 'not-a-positive-number')
  }
})

check('布尔 true 不许被读成比值 1.0', () => {
  // Number(true) === 1 —— 一个垃圾字段会被悄悄当成「低估一倍」，看着合法。
  const v = T.judgeRestoredRatio(true, 0)
  assert.equal(v.accepted, false)
})

check('数字字符串收（状态文件被手改过时是这种形状）', () => {
  const v = T.judgeRestoredRatio('1.4', 0)
  assert.equal(v.accepted, true)
  assert.equal(v.worstRatio, 1.4)
})

// ---- 2. 恢复之后，闸门真的更保守 --------------------------------------------
check('恢复 1.2126 后系数抬到 1.2733，估算侧预算相应缩小', () => {
  const before = T.inputEstimateScale(IN_MEMORY_AFTER_RESTART)
  const after = T.inputEstimateScale(PERSISTED)
  assert.ok(after > before, `恢复后系数应上抬：${before} -> ${after}`)
  const real = T.inputBudgetTokens(T.INPUT_LIMIT_TOKENS, T.MAX_MAX_TOKENS)
  assert.ok(
    T.estimateSideBudget(real, after) < T.estimateSideBudget(real, before),
    '系数上抬后，估算侧预算必须变小（更保守）',
  )
})

check('恢复后仍然不越墙（这条与 estimate-scale 的墓碑断言同口径）', () => {
  const g = T.resolveGateBudget(T.INPUT_LIMIT_TOKENS, T.MAX_MAX_TOKENS, PERSISTED)
  const worstActual = Math.ceil(g.estimateBudgetTokens * g.estimateScale)
  assert.ok(worstActual <= T.INPUT_LIMIT_TOKENS, `worstActual=${worstActual} 越墙`)
})

// ---- 3. 接线：判据必须真的被恢复路径用上 ------------------------------------
//
// 结构判据，理由同 estimate-scale.test.mjs 里那一节：只验「函数算得对」的话，
// 把主流程改回直接赋值 `worstRatio = 落盘值`（撤掉只准往上抬的规矩），
// 测试照样全绿。所以这里读源码，认那行调用的形状。
//
// specifier 从自己的 import 行抠，不写死 —— 变异验证会把测试复制到沙箱、
// 只改 import 路径，写死的话结构判据仍在读现役文件，变异体永远变不红。
const SELF_PATH = fileURLToPath(import.meta.url)
const SELF_SRC = readFileSync(SELF_PATH, 'utf8')
const ADAPTER_SPECIFIER = /\bfrom\s+'([^']*adapter[^']*)'/.exec(SELF_SRC)?.[1]
assert.ok(ADAPTER_SPECIFIER, '本测试里找不到 adapter 的 import 行')
const ADAPTER_SRC = readFileSync(join(dirname(SELF_PATH), ADAPTER_SPECIFIER), 'utf8')
const ROOT = dirname(dirname(SELF_PATH))
const INDEX_SRC = readFileSync(join(ROOT, 'lib', 'index.js'), 'utf8')

check('适配器把判据函数用在 restoreWorstRatio 里，而不是就地写三条 if', () => {
  assert.match(
    ADAPTER_SRC,
    /restoreWorstRatio:\s*\(value\)\s*=>\s*\{\s*const verdict = judgeRestoredRatio\(value, inputBudgetStats\.worstRatio\)/,
    'restoreWorstRatio 没有走 judgeRestoredRatio —— 判据散回闭包里，测试就咬不住了',
  )
  assert.doesNotMatch(
    ADAPTER_SRC,
    /inputBudgetStats\.worstRatio = Number\(value\)/,
    '出现了「直接把入参赋给 worstRatio」的写法：绕过了只准往上抬的规矩',
  )
})

check('apply() 里真的调了恢复，且读的是落盘状态', () => {
  assert.match(
    INDEX_SRC,
    /adapter\.restoreWorstRatio\(restoredRatio\)/,
    'apply() 没有调用 restoreWorstRatio —— 落盘值等于没被用',
  )
  // 2026-12-09：读法从「内联一行 readState()」改成先取 persisted 对象
  // （因为样本也要从同一份里接回来，读两次没必要）。断言跟着认新形状，
  // 但要守住的原意不变：**入参必须来自状态文件，不能是常量或内存值**。
  assert.match(
    INDEX_SRC,
    /const persisted = \(readState\(\) \|\| \{\}\)\.budgetObservation \|\| \{\}/,
    '恢复的入参不是从状态文件读的 budgetObservation',
  )
  assert.match(
    INDEX_SRC,
    /const restoredRatio = persisted\.worstRatio/,
    'restoredRatio 没有取自 persisted —— 可能改成了常量或别处的值',
  )
  assert.doesNotMatch(
    INDEX_SRC,
    /const restoredRatio = \d/,
    'restoredRatio 变成了字面量常量',
  )
})

check('落盘指纹必须包含 worstRatio（否则比值涨了却不写盘）', () => {
  // 认的是「key 里拼了 stats.worstRatio」这一事实，不认具体格式化写法。
  assert.match(
    INDEX_SRC,
    /stats\.worstRatio\.toFixed\(6\)/,
    '落盘指纹没有 worstRatio：比值单独变化的那一轮不会写盘，恢复回来的永远是旧数',
  )
})

check('构建戳动过（否则热加载撞 DUPLICATE_ADAPTER 查不出来）', () => {
  // 2026-12-07 改：原来钉的是「以 worst-ratio-restore 结尾」。
  // 那条断言把「戳里含这一段」错写成了「戳以它结尾」—— 于是之后任何一次
  // 正常追加新段（overshoot-shrink-resend / input-ratio-bands）都会把这里打红，
  // 而它想守的东西（这一版改过、戳必须跟着变）根本没被破坏。
  // 现在只要求「含这一段」，并额外钉住后续两段必须在，防止有人把戳回退。
  assert.ok(T.ADAPTER_BUILD_STAMP.includes('+worst-ratio-restore'), '构建戳没加 worst-ratio-restore')
  assert.ok(T.ADAPTER_BUILD_STAMP.includes('+overshoot-shrink-resend'), '构建戳没加 overshoot-shrink-resend')
  assert.ok(T.ADAPTER_BUILD_STAMP.includes('+input-ratio-bands'), '构建戳没加 input-ratio-bands')
})

// ---- 4. 副作用：恢复必须真的改写内存里的 worstRatio -------------------------
//
// 这一节是变异 6 打出来的。前一版只验 judgeRestoredRatio 的返回值 ——
// 于是「走了判据、返回 accepted:true、但没往 inputBudgetStats 里写」的写法
// 13/13 全绿。那正是本仓库登记过的假守卫形态：测的是「函数说了什么」，
// 不是「世界变了没有」。
//
// 判据必须看**实例真身的 getter**，不看函数返回：造一个真实适配器实例
// （deps 全给桩，不发任何请求），调 restoreWorstRatio，再从
// inputBudgetStats() 读回来对。这样只要有人把赋值删掉/改成 void，这里就红。
function makeAdapter() {
  return createCodeArtsAdapter({
    loadCredential: () => ({ ak: 'x', sk: 'y', source: 'test' }),
    loadAccounts: () => [],
    logger: { warn() {}, error() {}, info() {} },
    resolveAttachments: () => null,
  })
}

// 注意顺序依赖：inputBudgetStats 是**模块级**共享状态（`lib/adapter.js` 里
// `const inputBudgetStats = {...}`，不是每个实例一份），本文件后面几条 check
// 会真的把它改掉。所以这里不假设「初始为 0」——先读当前值，再造一个严格
// 更高的候选。断言的靶子是「写进去了」，不是「起初是几」。

check('restoreWorstRatio 真的写进了实例的 worstRatio（不是只返回）', () => {
  const a = makeAdapter()
  const before = a.inputBudgetStats().worstRatio
  const target = Math.min(T.INPUT_ESTIMATE_CAP, before + 0.01)
  assert.ok(target > before, `worstRatio 已被前面的 check 顶到上限 ${before}，本条无法构造更高候选`)
  const v = a.restoreWorstRatio(target)
  assert.equal(v.accepted, true)
  // 关键：从 getter 读回来，不看返回值。
  assert.equal(
    a.inputBudgetStats().worstRatio,
    target,
    'restoreWorstRatio 返回了 accepted 却没写进 inputBudgetStats —— 落盘值等于没恢复',
  )
  assert.equal(a.inputBudgetStats().restoredRatio, target, 'restoredRatio 也没写入')
})

check('被拒的恢复不得改写实例状态', () => {
  const a = makeAdapter()
  a.restoreWorstRatio(Math.min(T.INPUT_ESTIMATE_CAP, a.inputBudgetStats().worstRatio + 0.02) || 1.2)
  const held = a.inputBudgetStats().worstRatio
  const v = a.restoreWorstRatio(Math.max(1e-6, held - 0.01)) // 更小，应被拒
  assert.equal(v.accepted, false)
  assert.equal(a.inputBudgetStats().worstRatio, held, '被拒的候选值污染了内存')
})

check('恢复之后 estimateScale.current 跟着上抬（端到端，不是局部）', () => {
  const a = makeAdapter()
  const current = a.inputBudgetStats().worstRatio
  const before = T.inputEstimateScale(current)
  // 候选值要跨过「系数离开下限」那条线：系数 = clamp(ratio*1.05, 1.2, 1.5)，
  // 比值低于 1.2/1.05 ≈ 1.1428 时一律钉在 1.2，小幅上抬看不出动静。
  // 所以取 max(本机落盘真实值 PERSISTED, 当前值 + 0.01)，再夹到上限内。
  const target = Math.min(T.INPUT_ESTIMATE_CAP, Math.max(PERSISTED, current + 0.01))
  assert.ok(target > current, `worstRatio 已顶到上限 ${current}，本条无法构造更高候选`)
  const v = a.restoreWorstRatio(target)
  assert.equal(v.accepted, true)
  const after = T.inputEstimateScale(a.inputBudgetStats().worstRatio)
  assert.ok(after > before, `getter 读出的比值没让系数上抬：${before} -> ${after}`)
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
