// 场景单测：lib/usage-ledger.js（本机用量账本，2026-11-27）。
// 账本文件指到临时目录，不碰 ~/.dsh/.codearts-usage.json。
// 用法：node test/usage-ledger.test.mjs
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import vm from 'node:vm'

import {
  RECENT_CAP,
  RETENTION_DAYS,
  flushLedger,
  getLedger,
  ledgerAccountKey,
  ledgerTokensFor,
  recordCreditSpend,
  recordUsage,
  removeOrphanAccounts,
  setLedgerPathForTest,
  summarizeLedger,
} from '../lib/usage-ledger.js'

let pass = 0
let fail = 0
const eq = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  if (ok) pass++
  else {
    fail++
    console.log(`FAIL ${name}\n  got : ${JSON.stringify(got)}\n  want: ${JSON.stringify(want)}`)
  }
}
const ok = (name, cond, detail) => {
  if (cond) pass++
  else {
    fail++
    console.log(`FAIL ${name}${detail ? ' — ' + detail : ''}`)
  }
}

const dir = mkdtempSync(join(tmpdir(), 'codearts-ledger-'))
const file = join(dir, 'ledger.json')
setLedgerPathForTest(file)

// 固定「现在」：2026-11-27 15:30 本地时间，避免跨午夜 / 跨年的偶发失败。
const NOW = new Date(2026, 10, 27, 15, 30, 0)
const AK = 'AKTESTSECRETDONOTLEAK'
const KEY = ledgerAccountKey(AK)

// ---------- 1. 指纹公式与 index.js accountKeyOf 一致 ----------
{
  const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  const a = src.indexOf('function accountKeyOf(credential) {')
  const b = src.indexOf('\n}\n', a)
  ok('index.js accountKeyOf 可定位', a > 0 && b > a)
  const ctx = {
    Buffer,
    sha256hex: (buf) => createHash('sha256').update(buf).digest('hex'),
  }
  vm.createContext(ctx)
  vm.runInContext(src.slice(a, b + 3) + '\nglobalThis.f = accountKeyOf', ctx)
  eq('指纹 = index.js accountKeyOf', ledgerAccountKey(AK), ctx.f({ ak: AK }))
  eq('无 ak → default', ledgerAccountKey(''), 'default')
  eq('index.js 无 ak → default', ctx.f({}), 'default')
  eq('指纹 16 位十六进制', /^[0-9a-f]{16}$/.test(KEY), true)
}

// ---------- 2. 空账本 ----------
{
  const s = summarizeLedger(getLedger(), NOW, 7)
  eq('空账本 today.requests', s.today.requests, 0)
  eq('空账本 today.cacheRate = null（没有输入 ≠ 0%）', s.today.cacheRate, null)
  eq('空账本 series 7 行', s.series.length, 7)
  eq('空账本 series 最后一行是今天', s.series[6].day, '2026-11-27')
  eq('空账本 series 第一行是 6 天前', s.series[0].day, '2026-11-21')
  eq('空账本 hours 24 行', s.today.hours.length, 24)
  eq('空账本 firstDay = null', s.firstDay, null)
  eq('空账本 recent 空', s.recent, [])
}

// ---------- 3. 正常一轮 ----------
recordUsage(
  { account: AK, model: 'codearts-72k', hasUsage: true, input: 1000, cached: 3000, output: 200, reasoning: 50, ms: 4200, ttftMs: 800, dnsMs: null, connectMs: null, ttfbMs: null, bytesIn: null, bytesWire: null, queueMs: 1200, status: 'ok' },
  NOW,
)
{
  const s = summarizeLedger(getLedger(), NOW, 7)
  const t = s.today
  eq('today.requests', t.requests, 1)
  eq('today.noUsage', t.noUsage, 0)
  eq('today.input', t.input, 1000)
  eq('today.cached', t.cached, 3000)
  eq('today.output', t.output, 200)
  eq('today.reasoning', t.reasoning, 50)
  eq('today.cacheRate = c/(i+c)', t.cacheRate, 0.75)
  eq('15 点那一格', t.hours[15], { hour: 15, requests: 1, input: 1000, cached: 3000, output: 200 })
  eq('14 点那一格为 0', t.hours[14], { hour: 14, requests: 0, input: 0, cached: 0, output: 0 })
  eq('byAccount 一行、键是指纹', t.byAccount, [
    { key: KEY, requests: 1, input: 1000, cached: 3000, output: 200, reasoning: 50, cacheRate: 0.75, credits: null },
  ])
  eq('byModel 一行', t.byModel[0].key, 'codearts-72k')
  eq('series 只有今天有数', s.series.map((x) => x.requests), [0, 0, 0, 0, 0, 0, 1])
  eq('recent 一行', s.recent, [
    { at: NOW.getTime(), account: KEY, model: 'codearts-72k', input: 1000, cached: 3000, output: 200, reasoning: 50, ms: 4200, ttftMs: 800, dnsMs: null, connectMs: null, ttfbMs: null, bytesIn: null, bytesWire: null, reused: null, queueMs: 1200, errorCode: null, errorMessage: null, status: 'ok' },
  ])
  eq('firstDay', s.firstDay, '2026-11-27')
}

// ---------- 4. 没拿到 usage 的一轮 ----------
recordUsage({ account: AK, model: 'codearts-72k', hasUsage: false, input: 99999, output: 99999, ms: 100, status: 'aborted' }, new Date(2026, 10, 27, 16, 0, 0))
{
  const s = summarizeLedger(getLedger(), NOW, 7)
  const t = s.today
  eq('noUsage 计 1', t.noUsage, 1)
  eq('没 usage 的 token 全记 0（不是 99999）', [t.input, t.cached, t.output], [1000, 3000, 200])
  eq('requests 仍计 2', t.requests, 2)
  eq('cacheRate 不被 0 拉低', t.cacheRate, 0.75)
  eq('recent 最新在前', s.recent.map((r) => r.status), ['aborted', 'ok'])
  eq('没 usage 那条 token 为 0', [s.recent[0].input, s.recent[0].output], [0, 0])
  eq('没 ttft → null', s.recent[0].ttftMs, null)
  // 2026-12-06 第二轮：没传 queueMs → null（不是 0）；传了就原样四舍五入。
  eq('没排队 → queueMs null', s.recent[0].queueMs, null)
  eq('排过队 → queueMs 记下来', s.recent[1].queueMs, 1200)
}

// ---------- 5. 落盘：不含 ak、能读回 ----------
{
  const r = flushLedger()
  eq('flush ok', r.ok, true)
  const text = readFileSync(file, 'utf8')
  ok('账本文件里没有 ak 明文', !text.includes(AK))
  ok('账本文件里没有 baseline: 前缀', !text.includes('baseline:'))
  const parsed = JSON.parse(text)
  eq('版本号', parsed.v, 1)
  eq('只记指纹', Object.keys(parsed.days['2026-11-27'].acc), [KEY])
  setLedgerPathForTest(file) // 清内存缓存，强制从盘读
  eq('读回一致', getLedger(), parsed)
}

// ---------- 6. 按号 / 按模型排序与多号 ----------
recordUsage({ account: 'AKSECOND', model: 'm-b', hasUsage: true, input: 50000, cached: 0, output: 1000, ms: 10 }, NOW)
recordUsage({ account: AK, model: 'm-b', hasUsage: true, input: 10, cached: 0, output: 10, ms: 10 }, NOW)
{
  const t = summarizeLedger(getLedger(), NOW, 7).today
  eq('byAccount 按总 token 降序', t.byAccount.map((r) => r.key), [ledgerAccountKey('AKSECOND'), KEY])
  eq('byModel 两行、m-b 在前', t.byModel.map((r) => [r.key, r.requests]), [
    ['m-b', 2],
    ['codearts-72k', 2],
  ])
  eq('没缓存的那号 cacheRate = 0%', t.byAccount[0].cacheRate, 0)
}

// ---------- 7. recent 上限 ----------
{
  for (let i = 0; i < RECENT_CAP + 5; i += 1) {
    recordUsage({ account: AK, model: 'cap', hasUsage: true, input: i, cached: 0, output: 0, ms: 1 }, NOW.getTime() + i)
  }
  const s = summarizeLedger(getLedger(), NOW, 7)
  eq('recent 截到上限', s.recent.length, RECENT_CAP)
  eq('recent 最新在前（input 最大）', s.recent[0].input, RECENT_CAP + 4)
  // 进循环前 recent 里已有 4 条（第 3、4、6 节），再进来 RECENT_CAP+5 条 → 总共比上限多 9 条，
  // 挤掉最旧的 9 条 = 那 4 条 + i=0..4。9 是常数，与 RECENT_CAP 取多少无关。
  eq('recent 最旧一条是 i=5', s.recent[RECENT_CAP - 1].input, 5)
}

// ---------- 8. 保留期：60 天外的天被删 ----------
{
  const old = new Date(2026, 10, 27, 12, 0, 0)
  old.setDate(old.getDate() - (RETENTION_DAYS + 1))
  recordUsage({ account: AK, model: 'old', hasUsage: true, input: 1, cached: 0, output: 0, ms: 1 }, old)
  ok('保留期外那天先记进去了', !!getLedger().days[summarizeLedger(getLedger(), old, 1).today.day])
  recordUsage({ account: AK, model: 'new', hasUsage: true, input: 1, cached: 0, output: 0, ms: 1 }, NOW)
  const days = Object.keys(getLedger().days).sort()
  eq('再记一轮后旧天被删', days, ['2026-11-27'])
}

// ---------- 9. days 参数夹到 [1, 60] ----------
eq('days=3 → 3 行', summarizeLedger(getLedger(), NOW, 3).series.length, 3)
eq('days=999 → 60 行', summarizeLedger(getLedger(), NOW, 999).series.length, RETENTION_DAYS)
eq('days=0 → 默认 7 行', summarizeLedger(getLedger(), NOW, 0).series.length, 7)

flushLedger()

console.log('10. 积分消耗：recordCreditSpend / ledgerTokensFor / 摘要里的 credits')
// 用一个全新的账本文件：前面几节往同一个文件里写了很多天，会干扰这一节的 token 数。
const file2 = join(dir, 'ledger-credits.json')
setLedgerPathForTest(file2)
recordUsage({ account: AK, model: 'codearts-72k', hasUsage: true, input: 1000, cached: 3000, output: 200, reasoning: 50, ms: 4200, ttftMs: 800, dnsMs: null, connectMs: null, ttfbMs: null, bytesIn: null, bytesWire: null, status: 'ok' }, NOW)
eq('ledgerTokensFor = i+c+o', ledgerTokensFor(getLedger(), '2026-11-27', KEY), 4200)
eq('ledgerTokensFor 别的号 = 0', ledgerTokensFor(getLedger(), '2026-11-27', 'nope'), 0)
eq('记之前 series.credits 全 null', summarizeLedger(getLedger(), NOW, 3).series.map((x) => x.credits), [null, null, null])
eq('recordCreditSpend 返回', recordCreditSpend({ accountKey: KEY, day: '2026-11-27', usedToday: 12.5 }, NOW), { day: '2026-11-27', account: KEY, usedToday: 12.5, estimated: false })
eq('累计值取较大者（重复观测不累加）', recordCreditSpend({ accountKey: KEY, day: '2026-11-27', usedToday: 12 }, NOW).usedToday, 12.5)
eq('涨了就更新', recordCreditSpend({ accountKey: KEY, day: '2026-11-27', usedToday: 20.25 }, NOW).usedToday, 20.25)
eq('跨天补账 add 累加、标估分', recordCreditSpend({ accountKey: KEY, day: '2026-11-26', add: 30, estimated: true }, NOW), { day: '2026-11-26', account: KEY, usedToday: 30, estimated: true })
recordCreditSpend({ accountKey: 'other', day: '2026-11-26', usedToday: 5 }, NOW)
eq('坏日期不记', recordCreditSpend({ accountKey: KEY, day: 'yesterday', usedToday: 1 }, NOW), null)
flushLedger()
const raw = JSON.parse(readFileSync(file2, 'utf8'))
eq('落盘结构 cr', raw.days['2026-11-26'].cr, { [KEY]: { u: 30, e: 1 }, other: { u: 5, e: 0 } })
eq('不存 AK 明文', readFileSync(file2, 'utf8').includes(AK), false)
const s2 = summarizeLedger(getLedger(), NOW, 3)
eq('series.credits：没记的天 null', s2.series.map((x) => x.credits), [null, 35, 20.25])
eq('creditsSince', s2.creditsSince, '2026-11-26')
eq('creditsToday', s2.creditsToday, 20.25)
eq('today.byAccount 带 credits', s2.today.byAccount[0].credits, 20.25)
// ---- 11. 换密钥后的孤儿指纹清理（removeOrphanAccounts）----
console.log('11. 换密钥后的孤儿指纹清理')
{
  setLedgerPathForTest(join(dir, 'ledger-orphan.json'))
  const A1 = ledgerAccountKey('OLDAK'), A2 = ledgerAccountKey('NEWAK')
  recordUsage({ account: 'OLDAK', model: 'm', hasUsage: true, input: 100, cached: 0, output: 10, ms: 1 }, NOW)
  recordUsage({ account: 'NEWAK', model: 'm', hasUsage: true, input: 200, cached: 0, output: 20, ms: 1 }, NOW)
  const s0 = summarizeLedger(getLedger(), NOW, 3)
  eq('清理前两个号都在', s0.today.byAccount.map((r) => r.key).sort(), [A1, A2].sort())
  const r = removeOrphanAccounts(new Set([A2]))
  eq('删掉的指纹只有旧的', r.removed, [A1])
  ok('影响了至少一天', r.days >= 1)
  const s1 = summarizeLedger(getLedger(), NOW, 3)
  eq('清理后只剩新号', s1.today.byAccount.map((x) => x.key), [A2])
  eq('逐次明细里的旧号行也没了', s1.recent.every((x) => x.account !== A1), true)
  eq('新号的明细还在', s1.recent.some((x) => x.account === A2), true)
  // 按天的汇总（requests）不动：历史确实发生过，删了总数会变少。
  eq('当天请求总数不变（不动汇总）', s1.today.requests, s0.today.requests)
  eq('再清一次没有可删的', removeOrphanAccounts(new Set([A2])).removed, [])
  eq('传数组也认', removeOrphanAccounts([A2]).removed, [])
}

rmSync(dir, { recursive: true, force: true })
console.log(`\n${pass - fail}/${pass} passed${fail ? `, ${fail} FAILED` : ''}`)
process.exit(fail ? 1 : 0)
