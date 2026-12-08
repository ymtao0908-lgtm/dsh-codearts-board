// 一条命令跑全部测试：node test/run-all.mjs（或 npm test）。
// 逐个用子进程跑 test/*.test.mjs，任何一个失败整体退出码就是 1。
// 在哪个目录下执行都行：路径都按本文件位置算。
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = dirname(here)
const files = readdirSync(here)
  .filter((f) => f.endsWith('.test.mjs'))
  .sort()

if (files.length === 0) {
  console.error('没找到测试文件：' + here)
  process.exit(1)
}

const results = []
for (const f of files) {
  const t0 = Date.now()
  const r = spawnSync(process.execPath, [join(here, f)], { cwd: root, stdio: 'inherit' })
  const code = r.status === null ? (r.signal ? 1 : 1) : r.status
  results.push({ f, code, ms: Date.now() - t0 })
}

console.log('\n===== 汇总 =====')
let failed = 0
for (const { f, code, ms } of results) {
  const ok = code === 0
  if (!ok) failed++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${f}  (${ms} ms${ok ? '' : '，退出码 ' + code})`)
}
console.log(`${results.length - failed}/${results.length} 通过`)
process.exit(failed > 0 ? 1 : 0)
