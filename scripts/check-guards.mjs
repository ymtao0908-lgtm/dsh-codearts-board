// 守卫生效性检查：把代码里**被测试声称守着**的东西改坏，看测试是否真的变红。
//
// 为什么需要这个脚本：一条断言写出来之后，「它到底守不守得住」只能靠证据回答。
// 本轮实测逮到两处假守卫 ——
//   · `if (!nodeText(link).includes('去活动页'))` 配着失败信息「应是『去活动页 →』」，
//     去掉箭头前的空格照样过；
//   · `/命中率\s*75%/` 会匹配「缓存命中率 75%」，标签被改也照样过。
// 两处都是「说得比做的严」，比没有守卫更糟：看日志的人会以为守住了。
//
// 办法：把被测代码改成相近但错误的写法，跑对应测试。rc≠0 才算守住。
// 每加一条新守卫，就往 MUTATIONS 里加一行。
//
// 用法：node scripts/check-guards.mjs [--verbose]
import { readFileSync, writeFileSync, mkdtempSync, rmSync, cpSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const verbose = process.argv.includes('--verbose')

// 格式：[文件, 测试脚本, 原文, 改成, 说明]
// 改法要「像手滑」：少一个空格、换一个同义词、关掉一道判定 ——
// 不是把整段删掉（删整段任何测试都会红，测不出守卫的精度）。
const MUTATIONS = [
  // ── 渲染层（render-card）──
  ['lib/client.js', 'test/render-card.test.mjs', "'合计 ' + fmt(totalRemain)", "'总计 ' + fmt(totalRemain)", '汇总条「合计」→「总计」'],
  ['lib/client.js', 'test/render-card.test.mjs', "'上次签到 ' + bits.join(' · ')", "'上次签到了 ' + bits.join(' · ')", '「上次签到」→「上次签到了」'],
  ['lib/client.js', 'test/render-card.test.mjs', "'去活动页 →'", "'去活动页→'", '「去活动页 →」去掉箭头前的空格'],
  ['lib/client.js', 'test/render-card.test.mjs', "'本机用量账本'", "'本机用量账目'", '账本标题「账本」→「账目」'],
  ['lib/client.js', 'test/render-card.test.mjs', "' · 命中率 ' + hit(t.cacheRate)", "' · 缓存命中率 ' + hit(t.cacheRate)", '「命中率」加「缓存」前缀'],
  // 学生福利那行：可领与未领必须分两堆写。把两堆合一（走单堆分支），
  // 「这 14 个号点一下就到账」的错觉就回来了。断言比的是完整文案，所以守得住。
  ['lib/client.js', 'test/render-card.test.mjs', 'if (canClaim.length > 0 && notYet.length > 0) {', 'if (false) {', '学生福利 可领/未领 合并成单堆'],
  // 「今天用了多少推不出来」的号不许折进空号组。把这一行反过来，
  // 一个今天可能花了几千分的号会被折叠行用「今天 0」替他编一个数字。
  ['lib/client.js', 'test/render-card.test.mjs', 'if (ut === null) return false', 'if (ut === null) return true', 'null 用量被当成「今天没花」'],
  // 空号行里「没有签到活动」与「状态未知」是两件事。把第一支摘掉，
  // null 会落到「状态 未知」——读着像出了故障。
  ['lib/client.js', 'test/render-card.test.mjs', "!eCi\n                                  ? '无活动'", "!eCi\n                                  ? '状态 未知'", '无签到活动被写成「状态 未知」'],
  // 「同款」指的是「跟上一行一样」。分组若按 accs 原始顺序算（而不是最终
  // 显示顺序），选中号置顶后第一行就会写成「同款」而上面没有可比的那一行。
  ['lib/client.js', 'test/render-card.test.mjs', 'buildStuGroups(mainRows.map(function (o) { return o.i }))', 'buildStuGroups(ordered.map(function (o) { return o.i }))', '学生福利分组按原始顺序而非显示顺序'],
  // 空号组折叠时把里面没领的学生福利一起说出来。「余额空」不等于「没东西可拿」，
  // 实测 4 个空号各挂 4000 未领 —— 只写「N 个空号」等于把这个数藏了。
  ['lib/client.js', 'test/render-card.test.mjs', "(foldedStuUnclaimed > 0 ? '，学生福利还有 ' + fmt(foldedStuUnclaimed) + ' 未领' : '')", "''", '空号组折叠时不说未领学生福利'],
  // 空号判据漏了学生福利：一个「现在去点就能领 4000」的号会躲进折叠行。
  // 把这条判定摘掉，主列表里就看不到它了。
  ['lib/client.js', 'test/render-card.test.mjs', 'if (sc && sc.some(function (x) { return x && x.claimable === true && !x.alreadyClaimed })) return false', '', '空号判据不看学生福利可领'],
  // 「回退」后面跟负号 = 双负抵消。这条在 index.js 里，跑 quota-judge。
  ['lib/index.js', 'test/quota-judge.test.mjs', '已用量回退 ${fmtAbs(dUsed)}', '已用量回退 ${fmtSigned(dUsed)}', 'reset 文案退回 fmtSigned（「回退 -100」）'],
  // 已经落盘的旧文案（「回退 -100」）靠渲染时改写兜住。把这一步摘掉，
  // 状态文件里那几十条旧 text 就会一直显示错 —— 修了后端也看不见效果。
  ['lib/client.js', 'test/render-card.test.mjs', "return String(t || '').replace(/(回退|降了|减少|少了)\\s*-(\\d)/g, '$1 $2')", "return String(t || '')", '渲染时不修旧文案里的「回退 -100」'],

  // ── 服务端安全 ──
  // 这一条特别要紧：/e2e 曾经在无 token 时真扣过积分（实测 4615ms、ok:true）。
  // 「有 token 门」这句话，必须由「把门拆了测试会红」来证明。
  ['lib/index.js', 'test/e2e-token-gate.test.mjs', 'if (provided !== E2E_TOKEN) {', 'if (true) {', '/e2e 的 token 判定被摘掉'],

  // ── 输入预算闸门 ──
  // 这条守的是「衰减别追着自己跑」：把 0.5% 的相对阈值改回 1e-9，
  // 线上就会出现「每轮请求都判一次衰减 → 改写 lastDecay → 落盘指纹变 → 重写状态文件」。
  ['lib/adapter.js', 'test/worst-ratio-decay.test.mjs', 'const DECAY_MIN_DROP_RATIO = 0.005', 'const DECAY_MIN_DROP_RATIO = 1e-9', '衰减的相对阈值退回 1e-9'],
  // provenFloor 是硬地板：证明值不随样本滚出而失效。把它恒置 0 就回到
  // 「样本一换代就衰减到测量值」→ 下一发同尺寸再撞超窗 → 振荡。
  ['lib/adapter.js', 'test/worst-ratio-decay.test.mjs', 'const floorByProof = Number.isFinite(provenFloor) && provenFloor > 0 ? provenFloor : 0', 'const floorByProof = 0', 'provenFloor 硬地板被摘掉'],
]

let guarded = 0
let leaked = 0
const stale = []

for (const [file, testFile, from, to, why] of MUTATIONS) {
  const dir = mkdtempSync(join(tmpdir(), 'guard-'))
  try {
    cpSync(join(ROOT, 'lib'), join(dir, 'lib'), { recursive: true })
    cpSync(join(ROOT, 'test'), join(dir, 'test'), { recursive: true })
    const p = join(dir, file)
    const src = readFileSync(p, 'utf8')
    if (!src.includes(from)) {
      // 原文找不到 = 变异点过期了（代码改过），不是测试的问题。
      // 但必须报出来，否则这张表会悄悄烂掉，变成「看着有 6 条其实只剩 3 条」。
      console.log(`  ⚠ 跳过：${why} —— 原文已不存在，变异点要更新`)
      stale.push(why)
      leaked++
      continue
    }
    writeFileSync(p, src.replace(from, to), 'utf8')
    let rc = 0
    let out = ''
    try {
      out = execFileSync(process.execPath, [testFile], {
        cwd: dir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      rc = 0
    } catch (e) {
      rc = e.status ?? 1
      out = String(e.stdout || '') + String(e.stderr || '')
    }
    if (rc !== 0) {
      guarded++
      if (verbose) {
        const hint = out.split('\n').find((l) => /FAIL/.test(l)) || out.split('\n').filter(Boolean).pop() || ''
        console.log(`  ✓ ${why} → rc=${rc}  ${hint.trim()}`)
      } else {
        console.log(`  ✓ ${why}`)
      }
    } else {
      leaked++
      console.log(`  ✗ ${why} → 测试仍然通过（假守卫）`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

console.log(`\n守卫有效性：${guarded} 条守住 / ${leaked} 条漏`)
if (leaked > 0) {
  console.error('::error::有假守卫或过期变异点，见上方 ✗ / ⚠ 行')
  process.exit(1)
}
