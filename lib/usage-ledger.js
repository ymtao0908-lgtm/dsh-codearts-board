// 本机用量账本（2026-11-27 加）。
//
// 为什么要有：卡片上的「今天用了」是上游「本周期已用」减日基线算出来的积分，
// 它回答的是「花了多少积分」，回答不了「token 花在哪」——
//   · 哪个模型吃得多、哪个号跑得多；
//   · 缓存命中率高不高（命中的那部分便宜得多）；
//   · 一天里哪几个小时是高峰。
// 这些只有本机知道：每次请求结束时上游补的那个 usage chunk 是唯一准确的来源。
//
// 口径（与 adapter.js mapUsage 一致，别各算各的）：
//   input     = 未命中缓存的输入 token（上游 prompt_tokens - cached_tokens）
//   cached    = 命中缓存的输入 token
//   output    = 输出 token（含思考）
//   reasoning = 输出里的思考 token（上游没给就记 0，不猜）
//   缓存命中率 = cached / (input + cached)；分母为 0 时是 null，不是 0 ——
//   「没有输入」和「输入全没命中」是两件事。
//
// 文件：DSH home 下 .codearts-usage.json，与 state 文件**分开**。
// state 文件由 index.js 整份重写、还有单次请求内的批处理；账本在适配器的
// 流路径上写。两者混在一个文件里，一边的全量写会盖掉另一边刚加的字段。
//
// 不存密钥：账号用 ak 的 sha256 前 16 位指纹，公式与 index.js 的 accountKeyOf
// 完全相同（'baseline:' + ak），卡片按指纹对回账号名。
//
// 写盘纪律：只追加、只合并，任何失败都吞掉 —— 账本是观测，不能反过来
// 影响请求。坏文件挪到一边留证（.corrupt-<时间戳>），不在坏文件上继续写。
import { createHash } from 'node:crypto'
import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const LEDGER_RELATIVE = '.codearts-usage.json'
export const LEDGER_VERSION = 1
// 留 60 天：按天看趋势够用，文件也就几十 KB。
export const RETENTION_DAYS = 60
// 逐次明细只留最近 200 条，用来对账（「刚才那一轮用了多少」），不是流水账。
// 2026-12-06 第二轮：50 → 200。原来 50 条在并发高的时候只够看几分钟，
// 闸门拒绝的记录（status='gate'）很容易被挤出去，排查时等于没有证据。
export const RECENT_CAP = 200
// 攒 1.5 秒再落盘：一轮对话里工具调用连着打好几发，每发都同步写一次盘是浪费。
// 进程被杀最多丢这 1.5 秒里的几条，换来的是流路径上零同步 IO。
export const FLUSH_DELAY_MS = 1500

let overridePath = null // 测试用
let cache = null // 解析后的账本；null = 还没读过盘
let dirty = false
let timer = null

// 与 index.js accountKeyOf 同一个公式。两边各写一份是因为 adapter 不该
// 依赖 index.js（index.js 依赖 adapter，反过来就成环）；test/usage-ledger.test.mjs
// 里有一条断言盯着两边相等。
export function ledgerAccountKey(ak) {
  if (!ak) return 'default'
  return createHash('sha256').update('baseline:' + String(ak), 'utf8').digest('hex').slice(0, 16)
}

// 与 index.js dshHome() 同一套判定：DSH_HOME → %USERPROFILE%\.dsh → 兜底。
function dshHome() {
  const candidates = []
  if (process.env.DSH_HOME) candidates.push(process.env.DSH_HOME.trim())
  const profile = (process.env.USERPROFILE || process.env.HOME || '').trim()
  if (profile) candidates.push(join(profile, '.dsh'))
  const first = candidates[0] || profile
  for (const dir of candidates) {
    try {
      if (statSync(dir).isDirectory()) return dir
    } catch {
      // 这个候选目录不存在，看下一个。
    }
  }
  return first
}

export function ledgerPath() {
  if (overridePath) return overridePath
  const home = dshHome()
  if (!home) return null
  return join(home, LEDGER_RELATIVE)
}

export function setLedgerPathForTest(path) {
  flushLedger()
  overridePath = path || null
  cache = null
  dirty = false
}

function emptyLedger() {
  return { v: LEDGER_VERSION, days: {}, recent: [] }
}

function dayKey(d) {
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${m}-${day}`
}

function num(v) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function newBucket() {
  return { n: 0, u: 0, i: 0, c: 0, o: 0, r: 0 }
}

function bucketOf(obj, key) {
  let b = obj[key]
  if (!b) {
    b = newBucket()
    obj[key] = b
  }
  return b
}

function add(b, e) {
  b.n += 1
  if (!e.hasUsage) b.u += 1
  b.i += e.i
  b.c += e.c
  b.o += e.o
  b.r += e.r
}

function load() {
  if (cache) return cache
  cache = emptyLedger()
  const path = ledgerPath()
  if (!path) return cache
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return cache // 文件不存在 = 从零开始
  }
  try {
    const parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
    if (parsed && parsed.days && typeof parsed.days === 'object') {
      cache = {
        v: LEDGER_VERSION,
        days: parsed.days,
        recent: Array.isArray(parsed.recent) ? parsed.recent : [],
      }
    }
  } catch {
    try {
      renameSync(path, `${path}.corrupt-${Date.now()}`)
    } catch {
      // 挪不动也不在它上面写：内存里照常记，落盘时 rename 会盖掉它。
    }
  }
  return cache
}

// 删掉保留期之外的天。按本地日期字符串比，不按时间戳 —— 跨天以本地零点为准。
function prune(ledger, now) {
  const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate() - RETENTION_DAYS)
  const cut = dayKey(cutoff)
  for (const key of Object.keys(ledger.days)) {
    if (key < cut) delete ledger.days[key]
  }
}

/**
 * 记一次「积分消耗」观测（2026-11-27 加）。上游的 package_credit_used 是计费周期
 * 累计值，「某天花了多少」本机只能靠两次观测做差 —— 差值由 index.js 的
 * observedUsage 算好，这里只负责按天、按号**存当天的累计值**。
 *
 * entry.accountKey  index.js accountKeyOf 的指纹（直接给指纹，不再算一遍）
 * entry.day         'YYYY-MM-DD'；可以是过去的一天（跨天补账）
 * entry.usedToday   这个号这一天的累计消耗（整值，取较大者，不累加）
 * entry.add         可选：往这一天的累计值上**加**一笔（只给跨天补账用）
 * entry.estimated   这笔数是不是按 token 比例估分出来的
 *
 * 存在 days[day].cr[指纹] = { u: 累计值, e: 是否估分 }。
 * 没有观测过的天不会有 cr —— 摘要里那一行的 credits 是 null，不是 0：
 * 「那天没花」和「那天没记」是两件事。
 */
export function recordCreditSpend(entry, now) {
  const day = String(entry.day || '')
  const key = String(entry.accountKey || 'default')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null
  const usedToday = entry.usedToday
  const ledger = load()
  let bucket = ledger.days[day]
  if (!bucket) {
    bucket = { ...newBucket(), acc: {}, mod: {}, h: {}, cr: {} }
    ledger.days[day] = bucket
  }
  if (!bucket.cr || typeof bucket.cr !== 'object') bucket.cr = {}
  const prev = bucket.cr[key]
  const row = prev && typeof prev === 'object' ? prev : { u: 0, e: 0 }
  if (typeof usedToday === 'number' && Number.isFinite(usedToday) && usedToday >= 0) {
    row.u = Math.max(num(row.u), num(usedToday))
  }
  if (typeof entry.add === 'number' && Number.isFinite(entry.add) && entry.add > 0) {
    row.u = Math.round((num(row.u) + entry.add) * 100) / 100
  }
  if (entry.estimated === true) row.e = 1
  bucket.cr[key] = row
  dirty = true
  schedule()
  return { day, account: key, usedToday: row.u, estimated: row.e === 1 }
}

/** 某一天某个号花掉的 token 总量（未命中输入 + 缓存命中 + 输出），用来给跨天的消耗分账。 */
export function ledgerTokensFor(ledger, day, accountKey) {
  const b = ledger && ledger.days && ledger.days[day] && ledger.days[day].acc
  const row = b && b[accountKey]
  return row ? num(row.i) + num(row.c) + num(row.o) : 0
}

/**
 * 记一轮请求。entry：
 *   account   ak 本体（只用来算指纹，不落盘）
 *   model     实际发出去的模型名
 *   hasUsage  上游有没有给 usage chunk
 *   input / cached / output / reasoning  token 数（hasUsage=false 时全记 0）
 *   ms        这一轮从发出到结束的毫秒数
 *   ttftMs    首字毫秒数（没有首字传 null）
 *   dnsMs     DNS 解析耗时毫秒（连接复用为 0，失败为 null）
 *   connectMs TCP+TLS 建连耗时毫秒（连接复用为 0，失败为 null）
 *   ttfbMs    首字节（响应头到达）耗时毫秒（失败为 null）
 *   bytesIn   解压后实际收到的字节数（失败为 null）
 *   bytesWire 传输层字节数（content-length，无则 null）
 *   reused     是否复用了空闲连接（true/false）
 *   errorCode  失败原因码（仅 status='error' 时有值）
 *   errorMessage 失败报文（截断 200 字符）
 *   queueMs    本地并发闸门排队等了多久毫秒（没排队为 0；闸门拒绝的那一轮等于 ms）
 *   status    'ok' | 'aborted' | 'error' | 'nousage' | 'gate'（gate＝被本地闸门挡下，没发出去）
 * now 可传 Date / 时间戳，测试用；默认当前时间。
 */
export function recordUsage(entry, now) {
  const d = now instanceof Date ? new Date(now.getTime()) : new Date(now === undefined ? Date.now() : now)
  const ledger = load()
  prune(ledger, d)
  const hasUsage = entry.hasUsage === true
  const e = {
    at: d.getTime(),
    a: ledgerAccountKey(entry.account),
    m: String(entry.model || ''),
    hasUsage,
    i: hasUsage ? num(entry.input) : 0,
    c: hasUsage ? num(entry.cached) : 0,
    o: hasUsage ? num(entry.output) : 0,
    r: hasUsage ? num(entry.reasoning) : 0,
    ms: num(entry.ms),
    ttft: typeof entry.ttftMs === 'number' && Number.isFinite(entry.ttftMs) ? Math.max(0, Math.round(entry.ttftMs)) : null,
    dn: typeof entry.dnsMs === 'number' && Number.isFinite(entry.dnsMs) ? Math.max(0, Math.round(entry.dnsMs)) : null,
    cn: typeof entry.connectMs === 'number' && Number.isFinite(entry.connectMs) ? Math.max(0, Math.round(entry.connectMs)) : null,
    tb: typeof entry.ttfbMs === 'number' && Number.isFinite(entry.ttfbMs) ? Math.max(0, Math.round(entry.ttfbMs)) : null,
    bi: typeof entry.bytesIn === 'number' && Number.isFinite(entry.bytesIn) ? Math.max(0, Math.round(entry.bytesIn)) : null,
    bw: typeof entry.bytesWire === 'number' && Number.isFinite(entry.bytesWire) ? Math.max(0, Math.round(entry.bytesWire)) : null,
    ru: entry.reused === true ? true : (entry.reused === false ? false : null),
    // 本地闸门排队时长（2026-12-06 第二轮加）。ms / ttftMs 都从「开始排队」算起、含排队，
    // 要看上游真实耗时得拿 ms 减掉这个数。闸门挡下来的那一轮（status='gate'）它就等于 ms。
    q: typeof entry.queueMs === 'number' && Number.isFinite(entry.queueMs) ? Math.max(0, Math.round(entry.queueMs)) : null,
    genMs: typeof entry.genMs === 'number' && Number.isFinite(entry.genMs) ? Math.max(0, Math.round(entry.genMs)) : null,
    tps: typeof entry.tps === 'number' && Number.isFinite(entry.tps) ? Math.round(entry.tps * 10) / 10 : null,
    rid: typeof entry.reqId === 'string' && entry.reqId.length > 0 ? entry.reqId.slice(0, 64) : null,
    ec: typeof entry.errorCode === 'string' && entry.errorCode.length > 0 ? entry.errorCode.slice(0, 40) : null,
    em: typeof entry.errorMessage === 'string' && entry.errorMessage.length > 0 ? entry.errorMessage.slice(0, 200) : null,
    st: entry.status || (hasUsage ? 'ok' : 'nousage'),
  }
  const key = dayKey(d)
  let day = ledger.days[key]
  if (!day) {
    day = { ...newBucket(), acc: {}, mod: {}, h: {} }
    ledger.days[key] = day
  }
  add(day, e)
  add(bucketOf(day.acc, e.a), e)
  add(bucketOf(day.mod, e.m), e)
  add(bucketOf(day.h, String(d.getHours())), e)
  ledger.recent.push(e)
  if (ledger.recent.length > RECENT_CAP) ledger.recent.splice(0, ledger.recent.length - RECENT_CAP)
  dirty = true
  schedule()
  return e
}

function schedule() {
  if (timer) return
  timer = setTimeout(() => {
    timer = null
    flushLedger()
  }, FLUSH_DELAY_MS)
  if (typeof timer.unref === 'function') timer.unref()
}

/** 把内存里的账本落盘。没改动时什么都不做。返回 {ok, error?}。 */
export function flushLedger() {
  if (timer) {
    clearTimeout(timer)
    timer = null
  }
  if (!dirty || !cache) return { ok: true, skipped: true }
  const path = ledgerPath()
  if (!path) return { ok: false, error: 'no-ledger-path' }
  const text = JSON.stringify(cache, null, 2) + '\n'
  const tmp = `${path}.tmp`
  try {
    writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, path)
    dirty = false
    return { ok: true }
  } catch (error) {
    // rename 在 Windows 上偶发 EPERM（恰好有人在读）。退一步直接写目标文件：
    // 账本每条都很小，最坏情况是丢最后一两行 JSON，下次读到会挪走重记。
    try {
      writeFileSync(path, text, { encoding: 'utf8', mode: 0o600 })
      dirty = false
      return { ok: true, fallback: true }
    } catch (error2) {
      return { ok: false, error: String((error2 && error2.message) || error2) }
    }
  }
}

/** 当前账本的副本（改它不影响内存里的那份）。 */
export function getLedger() {
  return JSON.parse(JSON.stringify(load()))
}

function rate(b) {
  const denom = b ? b.i + b.c : 0
  return denom > 0 ? b.c / denom : null
}

function daySummary(day, b) {
  return {
    day,
    requests: b ? b.n : 0,
    noUsage: b ? b.u : 0,
    input: b ? b.i : 0,
    cached: b ? b.c : 0,
    output: b ? b.o : 0,
    reasoning: b ? b.r : 0,
    cacheRate: rate(b),
  }
}

// 某一天的积分消耗合计。这天没有 cr（没记过）→ null，前端画「—」。
function creditTotal(dayBucket) {
  const cr = dayBucket && dayBucket.cr
  if (!cr || typeof cr !== 'object') return null
  let sum = 0
  for (const key of Object.keys(cr)) sum += num(cr[key] && cr[key].u)
  return Math.round(sum * 100) / 100
}

function topList(obj) {
  const rows = Object.keys(obj || {}).map((key) => {
    const b = obj[key]
    return { key, requests: b.n, input: b.i, cached: b.c, output: b.o, reasoning: b.r, cacheRate: rate(b) }
  })
  rows.sort((x, y) => y.input + y.cached + y.output - (x.input + x.cached + x.output))
  return rows
}

function recentRow(e) {
  return {
    at: e.at,
    account: e.a,
    model: e.m,
    input: e.i,
    cached: e.c,
    output: e.o,
    reasoning: e.r,
    ms: e.ms,
    ttftMs: e.ttft,
    dnsMs: e.dn,
    connectMs: e.cn,
    ttfbMs: e.tb,
    bytesIn: e.bi,
    bytesWire: e.bw,
    reused: e.ru,
    queueMs: e.q,
    errorCode: e.ec,
    errorMessage: e.em,
    status: e.st,
  }
}

/**
 * 给 /usage 路由用的摘要：今天、最近 N 天、今天 24 小时、今天按号/按模型、逐次明细。
 * 没有记录的天也占一行（全是 0），前端不用自己补空位。
 */
export function summarizeLedger(ledger, now, days) {
  const d = now ? new Date(now) : new Date()
  const n = typeof days === 'number' && days > 0 ? Math.min(Math.round(days), RETENTION_DAYS) : 7
  const L = ledger || emptyLedger()
  const series = []
  for (let k = n - 1; k >= 0; k -= 1) {
    const x = new Date(d.getFullYear(), d.getMonth(), d.getDate() - k)
    const key = dayKey(x)
    series.push(daySummary(key, L.days[key]))
  }
  const today = series[series.length - 1]
  const td = L.days[today.day]
  const hours = []
  for (let h = 0; h < 24; h += 1) {
    const b = td && td.h ? td.h[String(h)] : null
    hours.push({ hour: h, requests: b ? b.n : 0, input: b ? b.i : 0, cached: b ? b.c : 0, output: b ? b.o : 0 })
  }
  const allDays = Object.keys(L.days).sort()
  // 积分消耗：series 每一行带 credits（这天没记过就是 null），今天按号再细分。
  const withCredits = series.map((row) => {
    const bucket = L.days[row.day]
    const cr = bucket && bucket.cr && typeof bucket.cr === 'object' ? bucket.cr : {}
    return { ...row, credits: creditTotal(bucket) }
  })
  const todayRow = withCredits[withCredits.length - 1]
  return {
    version: LEDGER_VERSION,
    retainedDays: RETENTION_DAYS,
    firstDay: allDays.length > 0 ? allDays[0] : null,
    recordedDays: allDays.length,
    // 积分消耗从哪一天开始记的（之前的天没有数，不要当成 0）。
    creditsSince: (() => {
      const days = allDays.filter((k) => L.days[k] && L.days[k].cr && Object.keys(L.days[k].cr).length > 0)
      return days.length > 0 ? days[0] : null
    })(),
    creditsToday: todayRow.credits,
    today: {
      ...todayRow,
      hours,
      byAccount: topList(td && td.acc).map((row) => {
        const c = td && td.cr && td.cr[row.key]
        return { ...row, credits: c ? num(c.u) : null }
      }),
      byModel: topList(td && td.mod),
    },
    series: withCredits,
    recent: (L.recent || []).slice().reverse().map(recentRow),
  }
}

/**
 * 清掉账本里属于「已经不是当前账号」的指纹槽位（2026-11-29 加）。
 *
 * 为什么需要：账号指纹是 sha256('baseline:'+ak) 算出来的，**换一把 AK 就换一个
 * 指纹**。11-28 给十一号换密钥之后，旧指纹 838981f605859a84 的那条记录还留在
 * 账本的 days[*].acc / .cr 和 recent 里 —— 删号时 state 文件有 pruneOrphanSlots
 * 清，账本没有对应的，于是它会一直占着位置，还会在 /usage 的「今天按账号」里
 * 显示成一个对不上任何名字的裸指纹。
 *
 * keep 传当前所有账号的指纹集合；不在里面的就从每天的分组桶和逐次明细里删掉。
 * 只删「按账号」的桶（acc / cr）和 recent 里的行，**不动按模型、按小时、按天的
 * 汇总** —— 那些是全账号合计，删掉会把历史总数改小（历史确实发生过）。
 * 返回 { removed: [指纹...], days: 影响的天数 }。
 */
export function removeOrphanAccounts(keep) {
  const ledger = load()
  const live = keep instanceof Set ? keep : new Set(Array.isArray(keep) ? keep : [])
  const seen = new Set()
  let days = 0
  for (const day of Object.values(ledger.days || {})) {
    let touched = false
    for (const bucketName of ['acc', 'cr']) {
      const bucket = day[bucketName]
      if (!bucket || typeof bucket !== 'object') continue
      for (const key of Object.keys(bucket)) {
        if (live.has(key)) continue
        seen.add(key)
        delete bucket[key]
        touched = true
      }
    }
    if (touched) days += 1
  }
  if (seen.size > 0) {
    const before = ledger.recent.length
    ledger.recent = ledger.recent.filter((e) => !seen.has(e && e.a))
    if (ledger.recent.length !== before) days += 0 // 计入上面那次 touched 统计即可
    dirty = true
    schedule()
  }
  return { removed: [...seen], days }
}
