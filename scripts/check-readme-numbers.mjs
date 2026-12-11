// 核对 README 里的数字与代码实际 —— 放进 scripts/ 由 preflight 与 CI 一起跑。
//
// 为什么要有它：README 写着「26 个文件、182 个用例」，而实际已经是 185 ——
// 加测试时忘了改文档。这类漂移不会让任何测试变红，但会让读文档的人
// （包括三个月后的自己）对项目规模有错误印象。
import { readdirSync, readFileSync } from 'node:fs'

const files = readdirSync('test').filter((f) => f.endsWith('.test.mjs'))
let c = 0
let t = 0
let a = 0
let e = 0
let g = 0
for (const f of files) {
  const s = readFileSync('test/' + f, 'utf8')
  c += (s.match(/^\s*(?:await )?check\(/gm) || []).length
  t += (s.match(/^\s*test\(/gm) || []).length
  a += (s.match(/^\s*assert\./gm) || []).length
  e += (s.match(/^\s*eq\(/gm) || []).length
  // 「FAIL: … + process.exit(1)」是另一套风格（render-card 用）。
  // 只数 assert./eq( 的话，给它加断言时这里的数字纹丝不动。
  g += (s.match(/console\.log\('FAIL:/g) || []).length
}

const rd = readFileSync('README.md', 'utf8')
const m = rd.match(/(\d+) 个文件、(\d+) 个用例（`check\(\)` (\d+) \+ `test\(\)` (\d+)）/)
if (!m) {
  console.error('::error::README 里找不到那句统计（26 个文件、N 个用例…）')
  process.exit(1)
}
// 同一句里的另外两个数字：断言条数与「FAIL + exit」守卫条数。
//
// 为什么也要守：2026-12-10 实测发现 README 写着「16 条 FAIL 守卫」，
// 实际已有 22 条 —— 加断言时没人会回头改这一句。文件数与用例数有校验，
// 这两个没有，就成了「看着有校验其实半截」。
const mAsserts = rd.match(/(\d+) 条 assert\+eq 断言/)
const mGuards = rd.match(/另有 (\d+) 条「FAIL \+ process\.exit」式守卫/)

const checks = [
  ['文件数', Number(m[1]), files.length],
  ['用例数', Number(m[2]), c + t],
  ['check 数', Number(m[3]), c],
  ['test 数', Number(m[4]), t],
]
if (mAsserts) checks.push(['assert+eq 条数', Number(mAsserts[1]), a + e])
else console.error('::warning::README 里没写「N 条 assert+eq 断言」，这条统计不受校验')
if (mGuards) checks.push(['FAIL 守卫条数', Number(mGuards[1]), g])
else console.error('::warning::README 里没写「另有 N 条 FAIL + process.exit 式守卫」')

// README 装法里那个 tag 也必须跟上版本号。
//
// 2026-12-11 实测：package.json 已经 0.3.2，README 的装法还写着 `#v0.3.1`。
// 照 README 装会装到上一个版本 —— 这比数字漂移严重得多，是「照着文档做会装错」。
const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const mTag = rd.match(/add github:[\w.-]+\/[\w.-]+#v(\d+\.\d+\.\d+)/)
if (mTag) checks.push(['装法 tag', mTag[1], pkg.version])
else console.error('::warning::README 里没找到带 #vX.Y.Z 的装法示例')

let bad = 0
for (const [name, claimed, actual] of checks) {
  if (claimed !== actual) {
    console.error(`::error::README 的${name}是 ${claimed}，实际 ${actual}`)
    bad++
  }
}
if (bad === 0) {
  console.log(`  OK   README 数字与代码一致（${files.length} 文件 / ${c + t} 用例 / ${a + e} 条 assert+eq、${g} 条 FAIL 守卫）`)
}
process.exit(bad > 0 ? 1 : 0)
