// 粗查 GitHub Actions workflow 的常见 YAML 语法坑（不引依赖）。
//
// 为什么需要：2026-12-10 写 CI 时用了
//     - name: 用 link: 装本仓库，确认 bundle 层生效
// 那个 `link: ` 被 YAML 当成嵌套映射，整份 workflow 解析失败。
// 线上表现很隐蔽：run 直接 failure，但 jobs 数为 0 —— 看不到任何 step 日志，
// gh run view 只说「This run likely failed because of a workflow file issue」。
//
// 判据只抓「确定是错的」那一种：**未加引号的值里含 `: `**。
// 不追求完整 YAML 校验（那要引依赖），只守最容易踩、又最难诊断的那一类。
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const dir = '.github/workflows'
if (!existsSync(dir)) {
  console.log('  OK   没有 .github/workflows，跳过')
  process.exit(0)
}

const problems = []
for (const f of readdirSync(dir).filter((x) => x.endsWith('.yml') || x.endsWith('.yaml'))) {
  const p = join(dir, f)
  const lines = readFileSync(p, 'utf8').split('\n')
  lines.forEach((line, i) => {
    // 只看 `- name: xxx` / `name: xxx` 这种标量值，跳过注释与空行
    const m = line.match(/^(\s*(?:-\s+)?name:\s+)(.+)$/)
    if (!m) return
    const value = m[2]
    // 已经加引号（单/双）就安全
    if (/^['"]/.test(value)) return
    // 值里出现 ": " 会被 YAML 当成嵌套映射
    if (value.includes(': ')) {
      problems.push(`${p}:${i + 1}  值里有 ": " 却没加引号 → ${line.trim()}`)
    }
  })
}

if (problems.length > 0) {
  for (const x of problems) console.error('::error::' + x)
  process.exit(1)
}
console.log('  OK   workflow 里没有「未加引号的值含 ": "」')
