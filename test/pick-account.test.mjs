// 场景单测：选号策略（2026-11-29 深夜改成「均摊」）。
//
// 历史（别再改回去）：
//   ① 最早 = 永远挑余额最多的号；
//   ② 2026-11-29 20:58 = 两级（「快见底」remain/daily<1 优先用掉 → 否则挑最多）；
//   ③ 现在 = 均摊 —— 谁今天花得少先用谁，余额不足「一天量」的号排到保护线外。
//
// 第 ② 版是错的：花得越多 → daily 越大 → remain/daily 越小 → 越判「快见底」
// → 越被优先选中 → 花得更多。实测把十一号 11600 分一路用到 remain=0，
// 然后网关回 TM.00001050，整轮对话直接失败。所以这套断言里
// 「余额少但今天还没花」的号必须被选中，而「余额少且已被打狠」的号必须被排除。
//
// 用法：node test/pick-account.test.mjs
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 账本要指到临时目录，否则会去读真实的 ~/.dsh/.codearts-usage.json，
// 结果取决于今天跑了多少 —— 那种测试时绿时红。
const dir = mkdtempSync(join(tmpdir(), 'codearts-pick-'))
const ledgerFile = join(dir, 'ledger.json')
const { setLedgerPathForTest } = await import('../lib/usage-ledger.js')
setLedgerPathForTest(ledgerFile)

const { pickAccountIndex, forTest } = await import('../lib/adapter.js')
const cache = forTest.creditCache

const keyOf = (ak) => createHash('sha256').update('credit:' + String(ak), 'utf8').digest('hex').slice(0, 16)
// 账本口径（'baseline:' 前缀），与 usage-ledger.ledgerAccountKey 一致。
const ledgerKeyOf = (ak) => createHash('sha256').update('baseline:' + String(ak), 'utf8').digest('hex').slice(0, 16)

// 「今天」必须用**真实当天**：spentTodayOf 内部取 new Date()，把日期写死会让
// 「今天花了多少」永远对不上，测出来的是错的那一条路径。
const pad2 = (n) => String(n).padStart(2, '0')
const dayStr = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
const TODAY = dayStr(new Date())
const YESTERDAY = dayStr(new Date(Date.now() - 86400000))

let pass = 0
let fail = 0
const eq = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  if (ok) pass++
  else {
    fail++
    console.log(`  FAIL ${name}\n    got  ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`)
  }
}

// 写一份账本：{ 日期: { ak: 当天消耗 } }。
// dailyCreditOf 只采信「至少 2 天有记录」的号（单日样本按噪声处理），
// 所以算日均的用例至少要给两天；spentTodayOf 只看今天那一天。
function writeLedgerDays(perDay) {
  const days = {}
  for (const [d, perAccount] of Object.entries(perDay)) {
    const acc = {}
    const cr = {}
    for (const [ak, used] of Object.entries(perAccount)) {
      const k = ledgerKeyOf(ak)
      acc[k] = { n: 10, u: 0, i: 1000, c: 1000, o: 100, r: 0 }
      cr[k] = { u: used, e: 0 }
    }
    days[d] = { n: 0, u: 0, i: 0, c: 0, o: 0, r: 0, acc, mod: {}, h: {}, cr }
  }
  writeFileSync(ledgerFile, JSON.stringify({ v: 1, days, recent: [] }, null, 2))
  setLedgerPathForTest(ledgerFile)
}

// 两天日均相同（写账本历史上最常用的形状）。
function writeLedger(perAccountDaily) {
  writeLedgerDays({ [YESTERDAY]: perAccountDaily, [TODAY]: perAccountDaily })
}

function setAccounts(list) {
  cache.clear()
  for (const a of list) {
    const k = keyOf(a.ak)
    cache.set(k, { remain: a.remain, amount: a.amount, expiring: a.expiring || 0, at: Date.now(), failed: false })
  }
}

const akList = (list) => list.map((x) => ({ ak: x.ak }))

console.log('1. 谁都没花过（今天第一轮）→ 挑余额最多的，并列 spent=0')
{
  const list = [
    { ak: 'AK1', remain: 5900, amount: 15600 },
    { ak: 'AK2', remain: 5943, amount: 15600 },
    { ak: 'AK3', remain: 5865, amount: 27600 },
  ]
  setAccounts(list)
  writeLedgerDays({ [YESTERDAY]: { AK1: 2400, AK2: 2400, AK3: 2400 } })
  eq('挑余额最多的 AK2', pickAccountIndex(akList(list), undefined), 1)
}

console.log('2. 均摊核心：余额少但今天没花的号先用，别老盯着同一个小号打')
{
  const list = [
    { ak: 'A', remain: 3000, amount: 15600 }, // 余额少，今天还没花
    { ak: 'B', remain: 9000, amount: 15600 }, // 余额多，今天已经花了 2400
  ]
  setAccounts(list)
  writeLedgerDays({
    [YESTERDAY]: { A: 2400, B: 2400 },
    [TODAY]: { A: 0, B: 2400 },
  })
  eq('挑今天还没花的 A（哪怕它余额更少）', pickAccountIndex(akList(list), undefined), 0)
}

console.log('3. 反向：余额少且今天已经被打狠 → 轮到别人（防「榨干一个号」回归）')
{
  const list = [
    { ak: 'LOW', remain: 1292, amount: 11600 },
    { ak: 'BIG', remain: 5900, amount: 15600 },
  ]
  setAccounts(list)
  writeLedgerDays({
    [YESTERDAY]: { LOW: 2400, BIG: 2400 },
    [TODAY]: { LOW: 1300, BIG: 300 },
  })
  // LOW 的日均 (2400+1300)/2=1850、BIG (2400+300)/2=1350，typical=1600。
  // 两者 remain 都 > 1600，都在主池；比较今天花掉多少 → BIG 少，选 BIG。
  eq('挑今天花得少的 BIG，不是余额少的 LOW', pickAccountIndex(akList(list), undefined), 1)
}

console.log('4. 刚加的号（账本里没有记录）今天没花过 → 最先被用掉')
{
  const list = [
    { ak: 'OLD', remain: 6000, amount: 15600 }, // 今天已经花了 2400
    { ak: 'NEW', remain: 3400, amount: 3400 }, // 刚加进来，账本里一条记录都没有
  ]
  setAccounts(list)
  // 账本里只有 OLD 两天（拿它定一天量 2400）；NEW 完全没记录。
  writeLedgerDays({
    [YESTERDAY]: { OLD: 2400 },
    [TODAY]: { OLD: 2400 },
  })
  eq('挑没花过的 NEW', pickAccountIndex(akList(list), undefined), 1)
}

console.log('4b. 单日样本不采信：只有一天记录的号不会被当成「日耗很低」')
{
  // 若把只有 1 天的 237 当日均，typical 会被拉低到 1318，保护线也跟着降，
  // LOW(1292) 就会被判「够用一天」而进主池。样本不足时记 0 → 用均值兜，
  // 保护线仍是 2400，LOW 留在保护线外。
  const list = [
    { ak: 'AK1', remain: 5900, amount: 15600 },
    { ak: 'LOW', remain: 1292, amount: 11600 },
  ]
  setAccounts(list)
  writeLedgerDays({
    [YESTERDAY]: { AK1: 2400 },
    [TODAY]: { AK1: 2400, LOW: 237 },
  })
  eq('LOW 在保护线外 → 仍挑 AK1', pickAccountIndex(akList(list), undefined), 0)
}

console.log('5. 保护线：余额不足一天量的号不进主池（止损，别再往 0 冲）')
{
  const list = [
    { ak: 'TINY', remain: 30, amount: 15600 }, // 连一次都不够
    { ak: 'LOW', remain: 1292, amount: 11600 }, // 也不到一天量
    { ak: 'BIG', remain: 5900, amount: 15600 },
  ]
  setAccounts(list)
  writeLedgerDays({
    [YESTERDAY]: { TINY: 2400, LOW: 2400, BIG: 2400 },
    [TODAY]: { TINY: 2400, LOW: 2400, BIG: 0 },
  })
  // 一天量 2400：TINY(30)、LOW(1292) 都在保护线外，只剩 BIG。
  eq('挑 BIG', pickAccountIndex(akList(list), undefined), 2)
}

console.log('6. 全都没到一天量 → 退回按余额最多挑（真没额度了）')
{
  const list = [
    { ak: 'X1', remain: 100, amount: 15600 },
    { ak: 'X2', remain: 200, amount: 15600 },
    { ak: 'X3', remain: 150, amount: 15600 },
  ]
  setAccounts(list)
  writeLedger({ X1: 2400, X2: 2400, X3: 2400 })
  eq('挑余额最多的 X2', pickAccountIndex(akList(list), undefined), 1)
}

console.log('7. preferred 指定了就用它')
{
  const list = [{ ak: 'A', remain: 100, amount: 1000 }, { ak: 'B', remain: 999, amount: 1000 }]
  setAccounts(list)
  writeLedger({ A: 500, B: 500 })
  eq('指定 0 就用 0', pickAccountIndex(akList(list), 0), 0)
}

console.log('8. 一个号都查不到额度 → 退回第一个')
{
  cache.clear()
  const list = [{ ak: 'X' }, { ak: 'Y' }]
  eq('退回 0', pickAccountIndex(list, undefined), 0)
}

console.log('9. 0 分号不参与比较（欠费别再来一次）')
{
  const list = [
    { ak: 'ZERO', remain: 0, amount: 11600 },
    { ak: 'OK', remain: 5746, amount: 15600 },
  ]
  setAccounts(list)
  writeLedger({ ZERO: 2400, OK: 2400 })
  eq('跳过 0 分的 ZERO，挑 OK', pickAccountIndex(akList(list), undefined), 1)
  eq('剩 0 分不参与', pickAccountIndex([{ ak: 'ZERO' }], undefined), 0)
}

console.log('10. 没有账本（刚装）也不崩，退回余额最多')
{
  setLedgerPathForTest(join(dir, 'nonexistent.json'))
  const list = [
    { ak: 'AK1', remain: 5900, amount: 15600 },
    { ak: 'AK2', remain: 5943, amount: 15600 },
  ]
  setAccounts(list)
  eq('挑余额最多的', pickAccountIndex(akList(list), undefined), 1)
}

console.log('11. TTFT 平局打破：spent 差不多时选首字更快的号')
{
  const list = [
    { ak: 'AKSLOW01', remain: 5000, amount: 10000 },
    { ak: 'AKFAST01', remain: 5000, amount: 10000 },
  ]
  setAccounts(list)
  writeLedger({ AKSLOW01: 200, AKFAST01: 200 })
  for (let i = 0; i < 5; i += 1) {
    forTest.recordTtft(800, 'AKSLOW01')
    forTest.recordTtft(300, 'AKFAST01')
  }
  eq('选 TTFT 更快的号', pickAccountIndex(akList(list), undefined), 1)
  forTest._resetTtftHistory()
}

console.log('12. TTFT 样本不足时回退到余额比较')
{
  const list = [
    { ak: 'AKA', remain: 6000, amount: 10000 },
    { ak: 'AKB', remain: 5000, amount: 10000 },
  ]
  setAccounts(list)
  writeLedger({ AKA: 100, AKB: 100 })
  // A 只有 2 条数据（< 3），按未知处理；B 没数据
  forTest.recordTtft(400, 'AKA')
  forTest.recordTtft(420, 'AKA')
  // spent 差不多 + 都没有足够 TTFT 样本 → 按余额多的选（AKA = 索引 0）
  eq('TTFT 不足 3 条不参与比较', pickAccountIndex(akList(list), undefined), 0)
  forTest._resetTtftHistory()
}

console.log('13. 昨日衰减：今天都没花，昨天花得多的号排后面')
{
  const list = [
    { ak: 'AKHEAVY', remain: 8000, amount: 10000 },
    { ak: 'AKLIGHT', remain: 7000, amount: 10000 },
  ]
  setAccounts(list)
  // 前天+昨天都有数据（保证 daily 有 ≥2 天样本，能进 healthy 主池）
  // HEAVY 两天都是 1000，LIGHT 两天都是 100
  // 今天都没花 → 纯看衰减效果
  // sortSpent: HEAVY = 0 + 1000*0.3 = 300, LIGHT = 0 + 100*0.3 = 30
  // LIGHT 明显更少 → 选 LIGHT（索引 1）
  const DAY_BEFORE = dayStr(new Date(Date.now() - 86400000 * 2))
  writeLedgerDays({
    [DAY_BEFORE]: { AKHEAVY: 1000, AKLIGHT: 100 },
    [YESTERDAY]: { AKHEAVY: 1000, AKLIGHT: 100 },
    [TODAY]: { AKHEAVY: 0, AKLIGHT: 0 },
  })
  eq('选昨天花得少的 LIGHT', pickAccountIndex(akList(list), undefined), 1)
}

console.log('14. 昨日衰减可以翻转今日排序：今天花的少但昨天狠的会排后面')
{
  const list = [
    { ak: 'AKA', remain: 8000, amount: 10000 },
    { ak: 'AKB', remain: 7000, amount: 10000 },
  ]
  setAccounts(list)
  // 没衰减时：A 今天花 50 < B 今天花 200 → 选 A
  // 有衰减时：A 昨天花了 1000，B 昨天只花 100
  //   A sortSpent = 50 + 1000*0.3 = 350
  //   B sortSpent = 200 + 100*0.3 = 230
  // B 更少 → 选 B（索引 1）—— 衰减把排序翻转了
  const DAY_BEFORE = dayStr(new Date(Date.now() - 86400000 * 2))
  writeLedgerDays({
    [DAY_BEFORE]: { AKA: 1000, AKB: 100 },
    [YESTERDAY]: { AKA: 1000, AKB: 100 },
    [TODAY]: { AKA: 50, AKB: 200 },
  })
  eq('衰减翻转排序：今天花的少但昨天狠的 A 排到后面', pickAccountIndex(akList(list), undefined), 1)
}

rmSync(dir, { recursive: true, force: true })
console.log(`\n${pass} 通过，${fail} 失败`)
process.exit(fail ? 1 : 0)

