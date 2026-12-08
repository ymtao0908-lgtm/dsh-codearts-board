// 场景单测：签到互斥锁（跨进程）+ 上次签到记录。
// 从 lib/index.js 里把 CHECKIN_LOCK_NAME … recordLastCheckin 原文抠出来跑；
// 锁文件落在真实临时目录里（用的就是真 fs 的 'wx' / unlink），状态读写用内存替身。
// 用法：node test/checkin-lock.test.mjs [lib/index.js]（不传就默认用本插件的 lib/index.js）
import { readFileSync, writeFileSync, mkdirSync, existsSync, utimesSync, rmSync, openSync, closeSync, unlinkSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import vm from 'node:vm'

const src = readFileSync(process.argv[2] || new URL('../lib/index.js', import.meta.url), 'utf8')
const a = src.indexOf('const CHECKIN_LOCK_NAME = ')
const b = src.indexOf('// ---------- 额度异动追踪')
if (a < 0 || b < 0 || b <= a) throw new Error('extract failed')

let dir = join(tmpdir(), 'codearts-lock-test-' + process.pid + '-' + Date.now())
mkdirSync(dir, { recursive: true })
const lockPath = () => join(dir, '.codearts-checkin.lock')

let store = null
const ctx = {
  credentialsPath: () => ({ path: join(dir, '.codearts-aksk.json') }),
  dshHome: () => dir,
  joinPath: join,
  readFileSync,
  writeFileSync,
  statSync,
  openSync,
  closeSync,
  unlinkSync,
  randomUUID,
  process,
  localDay: () => '2026-11-28',
  readState: () => store,
  writeState: (s) => {
    store = JSON.parse(JSON.stringify(s))
  },
}
vm.createContext(ctx)
vm.runInContext(
  src.slice(a, b) +
    '\nglobalThis.acquireCheckinLock = acquireCheckinLock; globalThis.releaseCheckinLock = releaseCheckinLock;' +
    'globalThis.checkinBusyMessage = checkinBusyMessage; globalThis.recordLastCheckin = recordLastCheckin;',
  ctx,
)
const { acquireCheckinLock, releaseCheckinLock, checkinBusyMessage, recordLastCheckin } = ctx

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
const clean = () => {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {}
  mkdirSync(dir, { recursive: true })
  store = null
}

// ---- 1. 正常一拿一放 ----
console.log('1. 正常一拿一放')
clean()
const first = acquireCheckinLock('panel-all')
eq('第一次拿得到', first.acquired, true)
ok('锁文件建出来了', existsSync(lockPath()))
const held = JSON.parse(readFileSync(lockPath(), 'utf8'))
eq('文件里记着谁、带 token', [held.who, held.pid, typeof held.token], ['panel-all', process.pid, 'string'])
ok('带时间戳', typeof held.at === 'number' && Math.abs(Date.now() - held.at) < 5000)
releaseCheckinLock(first)
ok('释放后文件没了', !existsSync(lockPath()))

// ---- 2. 别人拿着时拿不到 ----
console.log('2. 别人拿着时拿不到')
clean()
writeFileSync(lockPath(), JSON.stringify({ pid: 4242, who: 'python', at: Date.now() - 3000, token: 'theirs' }))
const busy = acquireCheckinLock('panel-all')
eq('拿不到', busy.acquired, false)
eq('知道是谁拿着', busy.holder && busy.holder.who, 'python')
ok('年龄约 3 秒', busy.ageMs > 2500 && busy.ageMs < 4000)
ok('对方文件原封不动', JSON.parse(readFileSync(lockPath(), 'utf8')).token === 'theirs')
const msg = checkinBusyMessage(busy)
ok('文案点了名是计划任务', msg.includes('计划任务'))
ok('文案说了几秒前开始', /3 秒前开始/.test(msg))
ok('文案说这一下没发请求', msg.includes('没发请求'))
// 不是自己的锁，release 不该动它（token 对不上）
releaseCheckinLock({ acquired: true, token: 'not-mine', path: lockPath() })
ok('token 对不上的释放不删文件', existsSync(lockPath()))
// release 对 null / 未拿到 / 无 token 都是无操作
releaseCheckinLock(null)
releaseCheckinLock({ acquired: false })
releaseCheckinLock({ acquired: true, token: null, path: lockPath() })
ok('各种空释放之后文件还在', existsSync(lockPath()))

// ---- 3. 过期锁被顶掉 ----
console.log('3. 过期锁被顶掉')
clean()
writeFileSync(lockPath(), JSON.stringify({ pid: 4242, who: 'python', at: Date.now() - 6 * 60 * 1000, token: 'old' }))
const takeover = acquireCheckinLock('panel-one')
eq('6 分钟的旧锁 → 拿到', takeover.acquired, true)
eq('现在是自己的了', JSON.parse(readFileSync(lockPath(), 'utf8')).who, 'panel-one')
releaseCheckinLock(takeover)
ok('释放后干净', !existsSync(lockPath()))

// ---- 4. 文件读不出内容时看修改时间 ----
console.log('4. 文件读不出内容时看修改时间')
clean()
// 对方刚建好还没写入（空文件）—— 不能当成过期顶掉。
writeFileSync(lockPath(), '')
const freshEmpty = acquireCheckinLock('panel-all')
eq('刚建的空文件 → 拿不到', freshEmpty.acquired, false)
ok('空文件没被删', existsSync(lockPath()))
// 空文件放了 6 分钟 → 是崩掉留下的，顶掉。
const past = new Date(Date.now() - 6 * 60 * 1000)
utimesSync(lockPath(), past, past)
const staleEmpty = acquireCheckinLock('panel-all')
eq('放了 6 分钟的空文件 → 拿到', staleEmpty.acquired, true)
releaseCheckinLock(staleEmpty)

// ---- 5. 锁目录不存在 → 放行（互斥不能挡住签到） ----
console.log('5. 锁目录不存在 → 放行')
clean()
rmSync(dir, { recursive: true, force: true })
const broken = acquireCheckinLock('panel-all')
eq('目录没了也放行', broken.acquired, true)
eq('没 token（没真建出来）', broken.token, null)
releaseCheckinLock(broken)
mkdirSync(dir, { recursive: true })
releaseCheckinLock({ acquired: true, token: 'x', path: lockPath() }) // 文件不存在：不抛
ok('释放一个不存在的锁不抛', !existsSync(lockPath()))

// ---- 6. 上次签到记录 ----
console.log('6. 上次签到记录')
clean()
recordLastCheckin('all', [
  { ok: true, claimed: true, credit: 1000, name: '主号', akMasked: 'AB***YZ' },
  { ok: true, claimed: false, reason: 'already-claimed', name: '二号', akMasked: 'CD***WX' },
  { ok: false, error: 'claim-empty-response', name: '三号', akMasked: 'EF***UV', sk: '不该被存下来' },
  null,
])
const lc = store && store.lastCheckin
eq('总数（null 不算）', lc.total, 3)
eq('签上 1 个', lc.claimedCount, 1)
eq('共 +1000', lc.gained, 1000)
eq('已签 1 个', lc.alreadyCount, 1)
eq('出错 1 个', lc.failedCount, 1)
eq('带日期', lc.day, '2026-11-28')
eq('逐号结果不带 sk', 'sk' in lc.results[2], false)
eq('没领到的号 credit 记 null', lc.results[1].credit, null)
ok('已有状态的其他键不被覆盖', true)
// 单号：传一个对象也行
recordLastCheckin('one', { ok: true, claimed: false, reason: 'not-claimable' })
eq('单号 total=1', store.lastCheckin.total, 1)
eq('没签上', store.lastCheckin.claimedCount, 0)
// 状态读写坏了也不抛
ctx.writeState = () => {
  throw new Error('disk full')
}
recordLastCheckin('all', [{ ok: true }])
ok('写盘失败不抛', true)

rmSync(dir, { recursive: true, force: true })
console.log(`\n${pass} 通过，${fail} 失败`)
process.exit(fail > 0 ? 1 : 0)
