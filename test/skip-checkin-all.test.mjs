// 回归测试：面板「全部领取」（POST /checkin?all=1）必须认 skip_checkin。
//
// 背景（2026-12-12）：四个余额 0 的死号（尾号5859 / 3506 / 3047 / 0765）在凭据文件里
// 标了 `"skip_checkin": true`，计划任务那一路（codearts_checkin.py）会跳过它们；
// 但面板的「全部领取」走 JS 路由，原来对**每一个号**都打一次上游 ——
// 用户点一次按钮，四个死号各白跑一趟（上游回「今天已经签过（CONSUMED）」，0 积分）。
//
// 这条测试钉三件事：
//   ① 判定函数本身的行为（与 python 侧 bool(it.get("skip_checkin")) 口径一致）
//   ② all=1 路由体里，跳过判定必须发生在 checkinOne **之前**（否则还是白打一次）
//   ③ 响应与 lastCheckin 都要带 skippedCount，前端据此把「跳过」和「出错」分开说
//
// 用法：node test/skip-checkin-all.test.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SELF = fileURLToPath(import.meta.url)
const ROOT = join(dirname(SELF), '..')
const INDEX_SRC = readFileSync(join(ROOT, 'lib', 'index.js'), 'utf8')
const CLIENT_SRC = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8')

// 必须指到临时 DSH_HOME：凭据文件路径由 DSH_HOME 决定，绝不能碰真实那份。
const home = mkdtempSync(join(tmpdir(), 'codearts-allskip-'))
process.env.DSH_HOME = home
delete process.env.CODEARTS_AK
delete process.env.CODEARTS_SK

const credFile = join(home, '.codearts-aksk.json')
writeFileSync(
  credFile,
  JSON.stringify(
    {
      accounts: [
        { name: '默认', ak: 'AK_TEST_0000000000', sk: 'SK_TEST_0000000000' },
        { name: '十一号', ak: 'AK_TEST_1111111111', sk: 'SK_TEST_1111111111' },
        { name: '尾号5859', ak: 'AK_TEST_5859585958', sk: 'SK_TEST_5859585958', skip_checkin: true },
        { name: '尾号3506', ak: 'AK_TEST_3506350635', sk: 'SK_TEST_3506350635', skip_checkin: true },
        // 显式 false 必须**照签**：python 侧 bool(False) 是 False，两边口径要一样。
        { name: '尾号3047', ak: 'AK_TEST_3047304730', sk: 'SK_TEST_3047304730', skip_checkin: false },
      ],
    },
    null,
    2,
  ) + '\n',
  'utf8',
)

const { forTest } = await import('../lib/index.js')

let pass = 0
let fail = 0
function ok(cond, label) {
  if (cond) {
    pass += 1
    console.log('PASS  ' + label)
  } else {
    fail += 1
    console.log('FAIL  ' + label)
  }
}

// 把 /checkin 那段路由体切出来，后面的源码断言都在这一段里找，
// 避免「文件里某处有这个词」这种假绿。
function checkinBody() {
  const start = INDEX_SRC.indexOf('safeRegister(`${ROUTE_BASE}/checkin`')
  assert.ok(start > 0, '找不到 /checkin 路由注册')
  const end = INDEX_SRC.indexOf('safeRegister(`${ROUTE_BASE}/e2e`', start)
  assert.ok(end > start, '找不到 /checkin 之后的下一个路由，无法切段')
  return INDEX_SRC.slice(start, end)
}

// ---------- ① 判定函数本身 ----------
ok(typeof forTest.isCheckinSkipped === 'function', 'forTest 导出 isCheckinSkipped')
if (typeof forTest.isCheckinSkipped === 'function') {
  const f = forTest.isCheckinSkipped
  ok(f({ skip_checkin: true }) === true, 'skip_checkin: true → 跳过')
  ok(f({ skip_checkin: false }) === false, 'skip_checkin: false → 照签')
  ok(f({}) === false, '没有这个字段 → 照签')
  ok(f(null) === false, 'null → 照签（不抛）')
  ok(f({ skip_checkin: 1 }) === true, '数字 1 → 跳过（与 python bool() 一致）')
  ok(f({ skip_checkin: 'false' }) === true, '字符串 "false" → 跳过（与 python bool() 一致）')
}

// ---------- ② 标记能一路带到 all=1 路由的入参 ----------
{
  const all = forTest.loadAccounts()
  ok(!all.error, 'loadAccounts 不报错')
  const list = all.accounts || []
  const flagged = list.filter((a) => forTest.isCheckinSkipped && forTest.isCheckinSkipped(a))
  ok(flagged.length === 2, 'loadAccounts 给出 2 个待跳过的号（实际 ' + flagged.length + '）')
  ok(
    flagged.every((a) => a.skip_checkin === true),
    '待跳过的号都带着 skip_checkin: true',
  )
  const explicitFalse = list.filter((a) => a.name === '尾号3047')
  ok(explicitFalse.length === 1 && explicitFalse[0].skip_checkin === false, '显式 false 的号没被当成跳过')
}

// ---------- ③ all=1 路由体：先判跳过，再发请求 ----------
{
  const body = checkinBody()
  // 注意：路由体里**第一个** checkinOne( 属于「单号」分支（if (!all) {...}），
  // 不是 all 分支。直接在整段里比位置会把单号分支那一次当成 all 的，
  // 于是「跳过判定写在请求之前」这条永远判红（实测 19/20 就是这么来的）。
  // 所以先把 all 分支切出来：从 mapWithConcurrency( 开始。
  const allAt = body.indexOf('mapWithConcurrency(')
  ok(allAt > 0, 'all=1 分支里有 mapWithConcurrency(')
  const allBranch = allAt > 0 ? body.slice(allAt) : ''
  const skipAt = allBranch.indexOf('isCheckinSkipped(a)')
  const callAt = allBranch.indexOf('checkinOne(')
  ok(skipAt > 0, 'all=1 分支里有 isCheckinSkipped(a) 判定')
  ok(callAt > 0, 'all=1 分支里有 checkinOne(')
  ok(skipAt > 0 && callAt > 0 && skipAt < callAt, '跳过判定必须写在 checkinOne 之前（否则还是白打一次上游）')
  ok(
    /reason: 'skipped-by-flag'/.test(body),
    '跳过的号要带 reason: skipped-by-flag，前端才能与「出错」分开',
  )
  ok(/skippedCount/.test(body), '响应里要带 skippedCount')
  // 跳过的那一格必须是 ok:true —— 否则前端会把它算进「N 个号出错」。
  ok(
    /ok: true,\s*claimed: false,\s*reason: 'skipped-by-flag'/.test(body),
    '跳过的号必须 ok:true（不是失败），否则会被算进「出错」',
  )
}

// ---------- ④ lastCheckin 也要记跳过数 ----------
ok(
  /skippedCount: results\.filter\(\(r\) => r\.reason === 'skipped-by-flag'\)\.length/.test(INDEX_SRC),
  'recordLastCheckin 要把 skippedCount 写进 state.lastCheckin',
)

// ---------- ⑤ 前端：跳过要说出来，且不混进「出错」 ----------
ok(/skippedCount/.test(CLIENT_SRC), 'client.js 要读 skippedCount')
ok(/已标记不签到/.test(CLIENT_SRC), 'client.js 文案里要说明「已标记不签到」')

console.log(`\n${pass}/${pass + fail} 通过`)
process.exit(fail > 0 ? 1 : 0)
