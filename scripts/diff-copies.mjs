// 比对两份副本（发布副本 vs 工作副本）的 lib/ 与 test/。
//
// 为什么单独写成文件：这段逻辑之前在 bash 里用 node -e 内联，
// 转义层次一多就容易被 shell 吃掉一层，变成「跑完了、什么都没比」。
//
// 用法：node scripts/diff-copies.mjs <A> <B>
// 输出：每个不同的相对路径一行；无差异时输出为空，退出码 0。
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, relative } from 'node:path'

function walk(dir, base = dir, out = {}) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, base, out)
    else if (e.isFile()) {
      out[relative(base, p).replace(/\\/g, '/')] = createHash('sha256').update(readFileSync(p)).digest('hex')
    }
  }
  return out
}

const [a, b] = process.argv.slice(2)
if (!a || !b) {
  console.error('用法: node scripts/diff-copies.mjs <A> <B>')
  process.exit(2)
}
for (const d of [a, b]) {
  try {
    if (!statSync(d).isDirectory()) throw new Error('not dir')
  } catch {
    console.error('不是目录: ' + d)
    process.exit(2)
  }
}

const diffs = []
for (const sub of ['lib', 'test']) {
  const A = walk(join(a, sub))
  const B = walk(join(b, sub))
  for (const k of new Set([...Object.keys(A), ...Object.keys(B)])) {
    if (A[k] !== B[k]) diffs.push(sub + '/' + k)
  }
}
// 根目录那几个关键文件也一起比
for (const f of ['package.json', 'README.md', 'CHANGELOG.md', 'cordis.patch.yml']) {
  let ha = ''
  let hb = ''
  try {
    ha = createHash('sha256').update(readFileSync(join(a, f))).digest('hex')
  } catch {}
  try {
    hb = createHash('sha256').update(readFileSync(join(b, f))).digest('hex')
  } catch {}
  if (ha !== hb) diffs.push(f)
}

if (diffs.length > 0) console.log(diffs.join('\n'))
process.exit(0)
