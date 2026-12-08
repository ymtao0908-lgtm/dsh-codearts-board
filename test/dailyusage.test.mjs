// 场景单测：从 lib/index.js 里把 USAGE_VERSION + dailyUsage 原文抠出来跑，
// readState / writeState / localDay 用内存版替身。
// 用法：node test/dailyusage.test.mjs [lib/index.js]
//   不传参数时默认读同级的 ../lib/index.js —— run-all.mjs 就是不带参数调的，
//   2026-11-28 之前这里只认 process.argv[2]，被聚合入口调到就变成
//   readFileSync(undefined) 报 ERR_INVALID_ARG_TYPE（测试自己坏了，不是产品问题）。
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const src = readFileSync(process.argv[2] || fileURLToPath(new URL('../lib/index.js', import.meta.url)), 'utf8')
const a = src.indexOf('const USAGE_VERSION = ')
const b = src.indexOf('// ---------- SDK-HMAC-SHA256 签名 ----------')
if (a < 0 || b < 0) throw new Error('extract failed')
const code = src.slice(a, b)

let store = null
let today = '2026-11-27'
const ctx = {
  readState: () => store,
  writeState: (s) => {
    store = JSON.parse(JSON.stringify(s))
  },
  localDay: () => today,
}
vm.createContext(ctx)
vm.runInContext(code + '\nglobalThis.dailyUsage = dailyUsage; globalThis.observedUsage = observedUsage', ctx)
const du = ctx.dailyUsage
const ou = ctx.observedUsage

let pass = 0
let fail = 0
const eq = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  if (ok) pass++
  else fail++
  console.log((ok ? '  ok  ' : '  FAIL') + ' ' + name + (ok ? '' : '\n       got  ' + JSON.stringify(got) + '\n       want ' + JSON.stringify(want)))
}
// obs(used, remain, amount, key='k1') → usedToday
const obs = (used, remain, amount, key = 'k1') => du(used, key, remain, amount).usedToday
const reset = () => {
  store = null
}
let api = null

console.log('1. 重复刷新不重复累加（旧 bug 的现场）')
reset()
eq('first', obs(9100, 4500, 13600), 0)
eq('same numbers again', obs(9100, 4500, 13600), 0)
eq('same numbers 3rd time', obs(9100, 4500, 13600), 0)
eq('spent 10', obs(9110, 4490, 13600), 10)
eq('same again', obs(9110, 4490, 13600), 10)
eq('same again x2', obs(9110, 4490, 13600), 10)
eq('spent 5 more', obs(9115, 4485, 13600), 15)

console.log('2. 额度被砍（amount/used 同减、余额不动）→ carry 带过去')
reset()
obs(4000, 9600, 13600)
obs(4100, 9500, 13600)
eq('after cap cut (used 4100->0, remain same)', obs(0, 9500, 9500), 100)
eq('continue after cut', obs(20, 9480, 9500), 120)
eq('repeat', obs(20, 9480, 9500), 120)

console.log('3. 额度被收回（三个数一起缩，11-25 九号）')
reset()
obs(1716.75, 8883.25, 10600)
obs(1816.75, 8783.25, 10600)
eq('cut to 500', obs(0, 500, 500), 100)
eq('spend after cut', obs(30, 470, 500), 130)

console.log('4. 额度恢复把 used 抬回去（余额没降）→ 不算花费，且之后的花费照记')
reset()
obs(1716.75, 8883.25, 10600)
obs(1816.75, 8783.25, 10600)
obs(0, 500, 500)
eq('restored used=25635 remain=8584 amount=34419', obs(25635, 8584, 34419), 100)
eq('repeat', obs(25635, 8584, 34419), 100)
eq('spend 10 after restore', obs(25645, 8574, 34419), 110)
eq('spend 5 more', obs(25650, 8569, 34419), 115)

console.log('5. 到账 + 花费（正常签到场景，used 不变）')
reset()
obs(9100, 4500, 13600)
eq('grant +1000, no spend', obs(9100, 5500, 14600), 0)
eq('spend 25 after grant', obs(9125, 5475, 14600), 25)

console.log('6. 兜底：总额没变、used 凭空跳 → 对不上账 → 拒答')
reset()
obs(0, 500, 500)
const r = du(25635, 'k1', 500, 500)
eq('untrusted', { usedToday: r.usedToday, untrusted: r.untrusted === true, rejected: r.rejected }, { usedToday: null, untrusted: true, rejected: 25635 })
eq('after reject restarts from current used', obs(25645, 490, 500), 10)

console.log('7. 跨天')
reset()
obs(9100, 4500, 13600)
obs(9200, 4400, 13600)
today = '2026-11-28'
eq('new day first obs = 0', obs(9200, 4400, 13600), 0)
eq('new day spend', obs(9203, 4397, 13600), 3)
today = '2026-11-27'

console.log('8. 多账号互不串账')
reset()
obs(9100, 4500, 13600, 'a')
obs(4500, 9100, 13600, 'b')
eq('a spent 7', obs(9107, 4493, 13600, 'a'), 7)
eq('b spent 2', obs(4502, 9098, 13600, 'b'), 2)
eq('a unchanged', obs(9107, 4493, 13600, 'a'), 7)

console.log('9. 旧格式 state（usageVersion 缺失、carry 被污染）不继承 carry')
store = { day: today, baselines: { k1: 9100 }, carry: { k1: 999 } }
eq('legacy carry dropped', obs(9110, 4490, 13600), 10)
store = { day: today, baselineUsed: 9100 }
eq('legacy single baseline', obs(9110, 4490, 13600), 10)

console.log('10. 跨天不清掉 quotaSeen / quotaEvents 历史')
reset()
obs(9100, 4500, 13600)
store.quotaSeen = { k1: { amount: 1 } }
store.quotaEvents = { k1: [{ kind: 'cut' }] }
today = '2026-11-28'
obs(9200, 4400, 13600)
eq('history kept', { seen: !!store.quotaSeen, ev: !!store.quotaEvents, base: store.baselines.k1, carry: store.carry.k1 }, { seen: true, ev: true, base: 9200, carry: 0 })
today = '2026-11-27'

console.log('11. 不传 amount/remain 的老调用点')
reset()
eq('3-arg first', du(9100, 'k1', 4500).usedToday, 0)
eq('3-arg spend', du(9110, 'k1', 4490).usedToday, 10)
eq('null used', du(null, 'k1', 1, 1), { usedToday: null, baselineUsed: null, day: null, reset: false })

console.log('12. 每次观测 carry 不被总量污染（直接看 state）')
reset()
obs(9100, 4500, 13600)
obs(9110, 4490, 13600)
eq('carry stays 0', store.carry.k1, 0)
eq('baseline stays', store.baselines.k1, 9100)

// observedUsage 的账本替身：tokens = { day: 该号这天的 token 量 }，rec = 记下来的积分行。
const mkApi = (tokens) => ({ tokens, rec: [], tokensFor(day) { return this.tokens[day] || 0 }, record(row) { this.rec.push(row) } })
const lastRec = (api, day) => api.rec.filter((x) => x.day === day).slice(-1)[0] || null
const cred = (used, remain, amount) => ({ used, remain, amount })

console.log('13. 跨天补账：今天还没跑 token → 整段落回昨天')
reset()
api = mkApi({ '2026-11-26': 500 })
today = '2026-11-26'
eq('昨天最后一次', ou(cred(9100, 4500, 13600), 'k1', api).usedToday, 0)
today = '2026-11-27'
eq('今早第一次：今天从 0 起', ou(cred(9160, 4440, 13600), 'k1', api).usedToday, 0)
eq('60 记回昨天', api.rec.find((x) => x.add), { accountKey: 'k1', day: '2026-11-26', add: 60, estimated: false })
eq('今天记 0', lastRec(api, '2026-11-27'), { accountKey: 'k1', day: '2026-11-27', usedToday: 0 })
eq('之后今天花 5', ou(cred(9165, 4435, 13600), 'k1', api).usedToday, 5)
eq('obs 现场更新', { day: store.obs.k1.day, used: store.obs.k1.used }, { day: '2026-11-27', used: 9165 })

console.log('14. 跨天补账：昨天没跑 token → 整段算今天')
reset()
api = mkApi({ '2026-11-27': 500 })
today = '2026-11-26'
ou(cred(9100, 4500, 13600), 'k1', api)
today = '2026-11-27'
eq('今早第一次 = 60', ou(cred(9160, 4440, 13600), 'k1', api).usedToday, 60)
eq('没有回记账', api.rec.filter((x) => x.add), [])
eq('之后花 5 → 65', ou(cred(9165, 4435, 13600), 'k1', api).usedToday, 65)
eq('carry 不被总量污染', store.carry.k1, 60)

console.log('15. 跨天补账：两天都跑过 → 按 token 比例分（估分）')
reset()
api = mkApi({ '2026-11-26': 300, '2026-11-27': 100 })
today = '2026-11-26'
ou(cred(9100, 4500, 13600), 'k1', api)
today = '2026-11-27'
api.rec.length = 0
eq('40 的 1/4 算今天', ou(cred(9140, 4460, 13600), 'k1', api).usedToday, 10)
eq('30 回昨天、标估分', api.rec.find((x) => x.add), { accountKey: 'k1', day: '2026-11-26', add: 30, estimated: true })
eq('没有 token 账本（两边都是 0）→ 全回昨天', (() => { reset(); const a2 = mkApi({}); today = '2026-11-26'; ou(cred(9100, 4500, 13600), 'k1', a2); today = '2026-11-27'; return [ou(cred(9160, 4440, 13600), 'k1', a2).usedToday, a2.rec.filter((x) => x.add)[0]] })(), [0, { accountKey: 'k1', day: '2026-11-26', add: 60, estimated: false }])

console.log('16. 同一天内重复观测 / 总额变了 / used 回退 → 不补账')
reset()
api = mkApi({ '2026-11-26': 1, '2026-11-27': 1 })
today = '2026-11-26'
ou(cred(9100, 4500, 13600), 'k1', api)
eq('同一天再刷：只有今天的记录', (ou(cred(9110, 4490, 13600), 'k1', api), api.rec.filter((x) => x.day !== '2026-11-26').length), 0)
today = '2026-11-27'
eq('总额变了（签到 +1000）→ 不当成跨天消耗', (ou(cred(9120, 5380, 14600), 'k1', api), api.rec.filter((x) => x.add).length), 0)
reset(); api = mkApi({})
today = '2026-11-26'
ou(cred(9100, 4500, 13600), 'k1', api)
today = '2026-11-27'
eq('used 回退（重置）→ 不补账', (ou(cred(10, 13590, 13600), 'k1', api), api.rec.filter((x) => x.add).length), 0)
eq('坏 credits → 交给 dailyUsage 的空分支', ou({ used: null }, 'k1', mkApi({})), { usedToday: null, baselineUsed: null, day: null, reset: false })

console.log('\n' + pass + ' passed, ' + fail + ' failed')
process.exit(fail ? 1 : 0)
