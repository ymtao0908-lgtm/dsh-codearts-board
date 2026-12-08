// 场景单测：换密钥 / 删号之后的孤儿清理（2026-11-29）。
//
// 指纹是 sha256('baseline:'+ak) 算出来的，**换一把 AK 就换一个指纹**。
// 旧指纹会在三个地方留痕，清理时必须一起处理，且不能误伤别的东西：
//   · state.quotaSeen / quotaEvents  —— pruneOrphanSlots 清
//   · state.obs                      —— 同一个函数里一起清（不加就会被落下）
//   · 账本 days[*].acc / .cr / recent —— removeOrphanAccounts 清
//   · state.baselines / carry / segRemain…  —— **按设计保留**（同一个 AK 加回来
//     还要接着算「今天用了多少」，删了会从 0 重新起算）
//
// 用法：node test/orphan-prune.test.mjs [lib/index.js]
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'

const src = readFileSync(process.argv[2] || new URL('../lib/index.js', import.meta.url), 'utf8')
const a = src.indexOf('function findOrphanSlots(')
// 到「今天用了多少」记账器为止 —— 中间正好是 findOrphanSlots + pruneOrphanSlots。
const b = src.indexOf('// 「今天用了多少」的记账器。')
if (a < 0 || b < 0 || b <= a) throw new Error('extract failed')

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
const ok = (name, cond) => {
  if (cond) pass++
  else {
    fail++
    console.log(`  FAIL ${name}`)
  }
}

const dir = mkdtempSync(join(tmpdir(), 'codearts-orphan-'))
const statePath = join(dir, 'state.json')
const OLD = 'deadbeefdeadbeef'
const LIVE = '1111222233334444'

function writeStateFile(extra) {
  writeFileSync(statePath, JSON.stringify(Object.assign({
    day: '2026-11-29',
    quotaSeen: { [OLD]: { used: 1, remain: 2, amount: 3, at: 1 }, [LIVE]: { used: 4, remain: 5, amount: 6, at: 2 } },
    quotaEvents: { [OLD]: [{ kind: 'spend' }], [LIVE]: [] },
    baselines: { [OLD]: 10, [LIVE]: 20 },
    carry: { [OLD]: 7, [LIVE]: 0 },
    obs: { [OLD]: { day: '2026-11-29', used: 1 }, [LIVE]: { day: '2026-11-29', used: 4 } },
  }, extra || {}), null, 2))
}
writeStateFile()
const read = () => JSON.parse(readFileSync(statePath, 'utf8'))

const ctx = {
  readStateFile: read,
  readState: read,
  flushStateBatch: () => {},
  statePath: () => statePath,
  readFileSync,
  writeFileSync,
  renameSync: (t, p) => {
    writeFileSync(p, readFileSync(t))
    rmSync(t)
  },
  // 只有一个活跃账号，指纹 = LIVE；OLD 就是「已经不是当前账号」的那个。
  loadAccounts: () => ({ accounts: [{ ak: 'livekey', name: '活着的号' }] }),
  accountKeyOf: () => LIVE,
}
vm.createContext(ctx)
vm.runInContext(
  src.slice(a, b) + '\nglobalThis.findOrphanSlots = findOrphanSlots; globalThis.pruneOrphanSlots = pruneOrphanSlots;',
  ctx,
)
const { findOrphanSlots, pruneOrphanSlots } = ctx

console.log('1. 孤儿识别')
eq('只把 OLD 认成孤儿', findOrphanSlots().map((x) => x.key), [OLD])
eq('孤儿条目带余额/已用/时间', (() => {
  const o = findOrphanSlots()[0]
  return [o.remain, o.used, o.amount, o.at]
})(), [2, 1, 3, 1])

console.log('2. 清理：三处一起清，基线保留')
const r = pruneOrphanSlots(null)
eq('清理成功', r.ok, true)
eq('删了 OLD', r.removed, [OLD])
const after = read()
eq('quotaSeen 清掉', OLD in after.quotaSeen, false)
eq('quotaEvents 清掉', OLD in after.quotaEvents, false)
eq('obs 清掉（这是本版补的那一处）', OLD in after.obs, false)
eq('baselines 保留（按设计）', OLD in after.baselines, true)
eq('carry 保留（按设计）', OLD in after.carry, true)
eq('活跃号的 obs 没被误伤', LIVE in after.obs, true)
eq('活跃号的 quotaSeen 没被误伤', LIVE in after.quotaSeen, true)
eq('备份文件生成了', r.backup.includes('.bak-before-prune-'), true)
ok('清理后不再报孤儿', findOrphanSlots().length === 0)

console.log('3. 只清指定的那几个')
writeStateFile({ quotaSeen: { [OLD]: { at: 1 }, other: { at: 2 } }, quotaEvents: { [OLD]: [], other: [] }, obs: { [OLD]: { day: 'd' }, other: { day: 'd' } } })
const r2 = pruneOrphanSlots([OLD])
eq('只清 OLD', r2.removed, [OLD])
const after2 = read()
eq('other 留着', 'other' in after2.quotaSeen, true)
eq('other 的 obs 也留着', 'other' in after2.obs, true)
eq('剩下的孤儿数是 1', r2.remaining, 1)

console.log('4. 空 / 无孤儿时不该动文件')
writeStateFile({ quotaSeen: { [LIVE]: { at: 1 } }, quotaEvents: { [LIVE]: [] }, obs: { [LIVE]: {} } })
const r3 = pruneOrphanSlots(null)
eq('无孤儿 → ok', r3.ok, true)
eq('无孤儿 → 没删任何东西', r3.removed, [])
const r4 = pruneOrphanSlots([])
eq('空数组 = 清全部孤儿（沿用原语义）', r4.ok, true)

rmSync(dir, { recursive: true, force: true })
console.log(`\n${pass} 通过，${fail} 失败`)
process.exit(fail ? 1 : 0)
