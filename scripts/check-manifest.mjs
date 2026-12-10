// 清单自洽检查（CI 与本地 preflight 共用）。
//
// 为什么单独写成文件而不是塞进 `node -e "..."`：里面要拼 `name: '...'` 这种
// 带引号的字符串，内联写法在 bash 里要把双引号转义成 \"，很容易被 shell 吃掉一层，
// 变成「看起来在跑、其实判据不完整」。
import { readFileSync, existsSync } from 'node:fs'

const fail = (m) => {
  console.error('::error::' + m)
  process.exit(1)
}
const ok = (m) => console.log('  OK   ' + m)

const p = JSON.parse(readFileSync('package.json', 'utf8'))

if (p.private !== false) fail('private 不是 false，发不出去')
if (!p.dsh || !p.dsh.bundle || !p.dsh.bundle.patch) {
  fail('缺 dsh.bundle.patch —— dsh 不会把它当 bundle，装了也不生效')
}
if (!existsSync(p.dsh.bundle.patch)) fail('dsh.bundle.patch 指向的文件不存在: ' + p.dsh.bundle.patch)
if (!existsSync(p.main)) fail('main 指向的文件不存在: ' + p.main)
if (!p.exports || !existsSync(p.exports['./client'])) fail('exports["./client"] 指向的文件不存在')
if (!p.exports['./cordis.patch.yml']) fail('exports 里没有 ./cordis.patch.yml')
if (!Array.isArray(p.files) || p.files.length === 0) fail('files 字段为空 —— 打包会全收')

const patch = readFileSync(p.dsh.bundle.patch, 'utf8')
const expectName = "name: '" + p.name + "'"
if (!patch.includes(expectName)) {
  fail('cordis.patch.yml 里的 name 与包名不一致，应为 ' + expectName)
}

// version 与 CHANGELOG 的首个版本号必须一致 —— 发版忘了改 CHANGELOG 是常见疏漏
if (existsSync('CHANGELOG.md')) {
  const cl = readFileSync('CHANGELOG.md', 'utf8')
  const m = cl.match(/^## \[([0-9]+\.[0-9]+\.[0-9]+)\]/m)
  if (m && m[1] !== p.version) {
    fail(`CHANGELOG 最新版本是 ${m[1]}，package.json 是 ${p.version} —— 发版前要对齐`)
  }
}

// tag 与 version 必须一致（2026-12-10 加）
//
// `git tag v0.3.2` 打在 version 还是 0.3.1 的提交上很容易犯，
// 后果是「按 tag 装到的东西版本号不对」—— 用户会以为装错了包。
// 没有 tag 时跳过（开发期本来就该没 tag）。
try {
  const { execSync } = await import('node:child_process')
  const tags = execSync('git tag --points-at HEAD', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    .split('\n')
    .map((x) => x.trim())
    .filter(Boolean)
  for (const t of tags) {
    const m = t.match(/^v?(\d+\.\d+\.\d+)$/)
    if (!m) continue
    if (m[1] !== p.version) {
      fail(`HEAD 上的 tag ${t} 与 package.json 的 ${p.version} 不一致`)
    }
  }
  if (tags.length > 0) ok('tag 与 version 一致: ' + tags.join(', '))
} catch {
  // 不是 git 仓库（比如 npm 解包后的目录）就跳过
}

ok(p.name + '@' + p.version + ' 清单自洽')
