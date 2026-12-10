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

const checks = [
  ['文件数', Number(m[1]), files.length],
  ['用例数', Number(m[2]), c + t],
  ['check 数', Number(m[3]), c],
  ['test 数', Number(m[4]), t],
]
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
