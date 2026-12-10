// 领取流程的判据守门（2026-11-28 重写）。
//
// 为什么重写：原来这一份是「从 lib/index.js 抠一段源码再丢进 vm」的老式做法，
// 它要的 `isClaimSuccess` / `stuckClaimedActivities` / `confirmStuckClaims` /
// `CLAIMED_STATUSES` 那一套在 2026-11-27 的改造里已经**整体消失** —— 领取判据
// 被内联进 `checkinOne()`（index.js:2315），那批 helper 在 index.js 与任何备份里
// 都是 0 命中。锚点找不回来，抠源码这条路走不通（原来它抛的就是
// `ReferenceError: isClaimSuccess is not defined`）。
//
// 现在只测**产品里仍然存在**的那部分判据，而且走正式导出（不抠源码）：
//   · parseActivities —— 上游 delivery JSON → 内部活动形状
//   · findDailyCheckin —— 「今天该领哪一个」的排序规则（历史上错过两次）
//   · summarizeStudentCampaigns —— 学生福利只读摘要的两种形状
// 网络分支（claim/confirm 的实际请求）测不到：checkinOne 不在 forTest 里，
// 它要真凭据才能跑，那部分交给 /checkin 路由的实测，不在这里假装覆盖。
//
// 跑法：node test/run-all.mjs（会自动发现本文件），或单独 node test/claim-flow.test.mjs
import { forTest } from '../lib/index.js'

const { parseActivities, findDailyCheckin, summarizeStudentCampaigns } = forTest
let failed = 0

function ok(name, cond, detail) {
  if (cond) {
    console.log(`PASS  ${name}`)
  } else {
    failed += 1
    console.log(`FAIL  ${name}${detail === undefined ? '' : '  ' + detail}`)
  }
}

// 上游 delivery 的真实形状：benefitAmount 是金额，displayConfig 是塞在字符串里的 JSON，
// extra 里带时间窗。判据函数吃的是 parseActivities 的输出，所以测试也走这条路 ——
// 直接拿原始 item 喂 findDailyCheckin 会读到 undefined 的 amount，排序键变 NaN。
function item(over) {
  return {
    campaignId: 40,
    type: 'USER_LOGIN',
    title: '每日签到礼',
    description: '',
    benefitAmount: 1000,
    claimable: false,
    status: null,
    pendingCount: 0,
    displayConfig: null,
    ...over,
  }
}

function acts(items) {
  return parseActivities({ data: { items } })
}

// ---------- 1. parseActivities ----------
{
  const parsed = acts([
    item({
      campaignId: 40,
      displayConfig: JSON.stringify({ jumpUrl: 'https://devcloud.cn-north-4.huaweicloud.com/x' }),
      pendingCount: 3,
    }),
    item({ campaignId: 42, title: 'Skill创新赛报名礼', benefitAmount: 2000, status: 'CONFIRMED' }),
    item({ campaignId: undefined }), // 没有 campaignId：丢掉
    null, // 脏数据：丢掉
    item({ campaignId: 34, displayConfig: 'not-json{' }), // 解析失败当没有
    item({ campaignId: 35, displayConfig: JSON.stringify({ jumpUrl: 'http://insecure' }) }), // 非 https 不要
  ])
  ok('parseActivities drops items without campaignId', parsed.length === 4, 'len=' + parsed.length)
  ok('parseActivities maps campaignId/type/title', parsed[0].campaignId === 40 && parsed[0].type === 'USER_LOGIN' && parsed[0].title === '每日签到礼')
  ok('parseActivities keeps https jumpUrl', parsed[0].jumpUrl === 'https://devcloud.cn-north-4.huaweicloud.com/x', String(parsed[0].jumpUrl))
  ok('parseActivities keeps pendingCount', parsed[0].pendingCount === 3)
  ok('parseActivities nulls broken displayConfig', parsed[1].jumpUrl === null, String(parsed[1].jumpUrl))
  ok('parseActivities rejects non-https jumpUrl', parsed[2].jumpUrl === null, String(parsed[2].jumpUrl))
  ok('parseActivities keeps status string', parsed[1].status === 'CONFIRMED')
  ok('parseActivities keeps amount as number', parsed[1].amount === 2000)

  const weird = acts([item({ benefitAmount: '1000', claimable: 'true', title: null })])
  ok('parseActivities coerces non-number amount to 0', weird[0].amount === 0)
  ok('parseActivities does not trust truthy strings for claimable', weird[0].claimable === false)
  ok('parseActivities coerces null title to empty string', weird[0].title === '')
  ok('parseActivities survives empty payload', parseActivities({}).length === 0 && parseActivities(null).length === 0)
}

// ---------- 2. findDailyCheckin ----------
{
  // 2026-11-18 的现场：全部不可领，42（报名礼 2000，已 CONFIRMED）金额最大，
  // 老代码按金额选中它 → 卡片永远显示「今天已签」，而 40（今天真能领的 1000）被跳过。
  const allUnclaimable = acts([
    item({ campaignId: 42, title: 'Skill创新赛报名礼', benefitAmount: 2000, status: 'CONFIRMED' }),
    item({ campaignId: 40, title: '每日签到礼', benefitAmount: 1000, status: null }),
  ])
  const picked = findDailyCheckin(allUnclaimable)
  ok('unclaimed beats claimed even with smaller amount', picked && picked.campaignId === 40, picked && picked.campaignId)

  // 2026-11-14 的现场：42 排在最前且 claimable —— 老代码「第一个 USER_LOGIN 就 return」。
  const bothClaimable = acts([
    item({ campaignId: 42, title: 'Skill创新赛报名礼', benefitAmount: 2000, claimable: true, status: null }),
    item({ campaignId: 40, title: '每日签到礼', benefitAmount: 1000, claimable: true, status: null }),
  ])
  ok('claimable daily beats claimable one-off', findDailyCheckin(bothClaimable).campaignId === 40)

  // claimable 本身永远第一，哪怕金额小、且文案看不出是每日。
  const claimableSmall = acts([
    item({ campaignId: 40, benefitAmount: 1000, claimable: false, status: null }),
    item({ campaignId: 34, title: '每日签到', benefitAmount: 100, claimable: true, status: null }),
  ])
  ok('claimable wins over bigger non-claimable', findDailyCheckin(claimableSmall).campaignId === 34)

  // 都不含「每日」且都未领不可领 → 退回按金额挑（与改造前一致）。
  const noHint = acts([
    item({ campaignId: 1, title: 'A 礼', benefitAmount: 100, status: null }),
    item({ campaignId: 2, title: 'B 礼', benefitAmount: 900, status: null }),
  ])
  ok('falls back to larger amount when no daily hint', findDailyCheckin(noHint).campaignId === 2, findDailyCheckin(noHint).campaignId)

  // 「每日」可以从 description 里看出来（不只标题）。
  const descHint = acts([
    item({ campaignId: 40, title: '签到', description: '每天签到领积分', benefitAmount: 1000, status: null }),
    item({ campaignId: 42, title: '报名礼', benefitAmount: 2000, status: null }),
  ])
  ok('daily hint is read from description too', findDailyCheckin(descHint).campaignId === 40)

  // 全领过了也要返回一条：卡片要靠它说「今天签过」。
  const allClaimed = acts([
    item({ campaignId: 42, title: '报名礼', benefitAmount: 2000, status: 'CONFIRMED' }),
    item({ campaignId: 40, title: '每日签到礼', benefitAmount: 1000, status: 'CLAIMED' }),
  ])
  ok('returns the daily one when everything is claimed', findDailyCheckin(allClaimed).campaignId === 40)
  ok('non-USER_LOGIN types are ignored', findDailyCheckin(acts([item({ campaignId: 9, type: 'INVITE_USER' })])) === null)
  ok('empty list yields null', findDailyCheckin([]) === null)

  // 三种终态都算「已领」：CLAIMED / CONFIRMED / CONSUMED。
  for (const st of ['CLAIMED', 'CONFIRMED', 'CONSUMED']) {
    const ranked = acts([
      item({ campaignId: 42, title: '报名礼', benefitAmount: 2000, status: st }),
      item({ campaignId: 40, title: '每日', benefitAmount: 10, status: null }),
    ])
    ok(`status ${st} counts as claimed`, findDailyCheckin(ranked).campaignId === 40)
  }
}

// ---------- 3. summarizeStudentCampaigns ----------
{
  const list = acts([
    item({ campaignId: 50, type: 'STUDENT_CERTIFIED', title: '学生认证礼', benefitAmount: 5000, status: null, claimable: false, description: '完成认证后领取' }),
    item({ campaignId: 51, type: 'STUDENT_CERTIFIED', title: '学生续期礼', benefitAmount: 4000, status: 'CLAIMED', claimable: false }),
    item({ campaignId: 40, type: 'USER_LOGIN', title: '每日签到', benefitAmount: 1000 }),
  ])
  const slim = summarizeStudentCampaigns(list, true)
  // 2026-12-10：slim 从三个字段加到四个 —— 多带一个 claimable。
  // 起因：账号行原来只有 alreadyClaimed，把「未领但没资格领」（status=null +
  // claimable=false，学生认证没做）一律写成「未领」，读起来像点一下就能领。
  ok('slim shape has exactly the four fields', slim.length === 2 && Object.keys(slim[0]).sort().join(',') === 'alreadyClaimed,amount,claimable,title', JSON.stringify(slim[0]))
  ok('slim puts unclaimed first', slim[0].title === '学生认证礼' && slim[0].alreadyClaimed === false)
  ok('slim keeps alreadyClaimed boolean', slim[1].alreadyClaimed === true)
  ok('slim carries claimable so the row can tell 未领 from 可领', slim[0].claimable === false && slim[1].claimable === false)

  const full = summarizeStudentCampaigns(list, false)
  ok('full shape keeps claimable/status/description/endTime', full[0].claimable === false && full[0].status === null && full[0].description === '完成认证后领取' && 'endTime' in full[0])
  ok('full shape sorts unclaimed first too', full[0].title === '学生认证礼')
  ok('only STUDENT_CERTIFIED is summarized', summarizeStudentCampaigns(acts([item({ campaignId: 40 })]), true) === null)
}

console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)