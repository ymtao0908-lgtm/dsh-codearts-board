// 回归测试：凭据文件里的 skip_checkin 标记必须在「面板加号 / 删号」后活下来。
//
// 背景（2026-12-12）：给四个余额 0 的死号（尾号5859 / 3506 / 3047 / 0765）加了
// `"skip_checkin": true`，让 `codearts_checkin.py` 跳过它们。
// 而 JS 侧的 normalizeAccounts / writeAccountsFile 用的是**字段白名单**，
// 白名单里没有 skip_checkin —— 于是用户在面板上只要加一个号或删一个号，
// 写回的凭据文件就会把这四个标记**静默抹掉**，死号第二天又开始白跑。
//
// 这个测试钉住：标记经过一次「读 → 删一个号 → 写回」之后必须还在。
//
// 用法：node test/skip-checkin-preserve.test.mjs
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 必须指到临时 DSH_HOME：凭据文件路径由 DSH_HOME 决定，绝不能碰真实那份。
const home = mkdtempSync(join(tmpdir(), 'codearts-skipcheckin-'))
process.env.DSH_HOME = home
delete process.env.CODEARTS_AK
delete process.env.CODEARTS_SK

const credFile = join(home, '.codearts-aksk.json')
const ORIGINAL = {
  accounts: [
    { name: '默认', ak: 'AK_TEST_0000000000', sk: 'SK_TEST_0000000000' },
    { name: '十一号', ak: 'AK_TEST_1111111111', sk: 'SK_TEST_1111111111', accountId: 'hw_test_11' },
    { name: '尾号5859', ak: 'AK_TEST_5859585958', sk: 'SK_TEST_5859585958', skip_checkin: true },
    { name: '尾号3506', ak: 'AK_TEST_3506350635', sk: 'SK_TEST_3506350635', skip_checkin: true },
  ],
}
writeFileSync(credFile, JSON.stringify(ORIGINAL, null, 2) + '\n', 'utf8')

const { forTest } = await import('../lib/index.js')

let pass = 0
let fail = 0
function ok(cond, label) {
  if (cond) { pass++; console.log('PASS  ' + label) }
  else { fail++; console.log('FAIL  ' + label) }
}

// ---------- ① 读得出来 ----------
{
  const all = forTest.loadAccounts()
  ok(!all.error, 'loadAccounts 不报错')
  const flagged = (all.accounts || []).filter((a) => a.skip_checkin === true)
  ok(flagged.length === 2, 'normalizeAccounts 读出 2 个带 skip_checkin 的号（实际 ' + flagged.length + '）')
}

// ---------- ② 删一个号写回后，标记还在 ----------
{
  const file = forTest.readAccountsFile()
  ok(!file.error, 'readAccountsFile 不报错')
  const accounts = forTest.normalizeAccounts(file.parsed)
  // 删掉「十一号」（index 1），模拟面板的删除按钮
  const rest = accounts.filter((_, i) => i !== 1)
  const w = forTest.writeAccountsFile(file.path, rest, 'remove')
  ok(w.ok, 'writeAccountsFile 写回成功')

  const after = JSON.parse(readFileSync(credFile, 'utf8'))
  const names = after.accounts.map((a) => a.name)
  ok(!names.includes('十一号'), '被删的号确实没了')
  const stillFlagged = after.accounts.filter((a) => a.skip_checkin === true).map((a) => a.name)
  ok(
    stillFlagged.length === 2 && stillFlagged.includes('尾号5859') && stillFlagged.includes('尾号3506'),
    '写回后 skip_checkin 仍在（实际：' + JSON.stringify(stillFlagged) + '）',
  )
  ok(after.accounts.some((a) => a.name === '十一号' || a.accountId === 'hw_test_11') === false, '连带字段没串号')
}

// ---------- ③ 加一个号写回后，标记还在 ----------
{
  const file = forTest.readAccountsFile()
  const accounts = forTest.normalizeAccounts(file.parsed)
  const next = accounts.concat([{ name: '新号', ak: 'AK_TEST_9999999999', sk: 'SK_TEST_9999999999' }])
  const w = forTest.writeAccountsFile(file.path, next, 'add')
  ok(w.ok, '加号写回成功')

  const after = JSON.parse(readFileSync(credFile, 'utf8'))
  ok(after.accounts.length === 4, '加号后是 4 个号（实际 ' + after.accounts.length + '）')
  const stillFlagged = after.accounts.filter((a) => a.skip_checkin === true).map((a) => a.name)
  ok(stillFlagged.length === 2, '加号后 skip_checkin 仍在（实际：' + JSON.stringify(stillFlagged) + '）')
  ok(!after.accounts.find((a) => a.name === '新号').skip_checkin, '新加的号默认不带标记')
}

rmSync(home, { recursive: true, force: true })
console.log('\n' + pass + '/' + (pass + fail) + ' passed')
process.exit(fail > 0 ? 1 : 0)
