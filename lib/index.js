// Host half of dsh-codearts-board.
//
// 这一半只做三件事，全部是**只读 + 一次领取**，不复制 CodeArts 的业务判断：
//   1. GET  /status  —— 积分余额 + 当天使用量 + 今日签到状态
//   2. POST /checkin —— 领今天那 1000 积分（幂等：不可领就不发请求）
//   3. GET  /probe   —— 凭据是否可用（只回布尔，不回密钥）
//
// 端点来自码道 IDE 自己用的 snap-access 网关（SDK-HMAC-SHA256 签名），
// 不是网页版 portal BFF —— 后者依赖浏览器 Cookie，带 AK/SK 也只会回登录页。
//
// 凭据只从两个地方读，且不进日志、不进响应、不进任何落盘产物：
//   - 环境变量 CODEARTS_AK / CODEARTS_SK
//   - 凭据文件（默认 <DSH_HOME>/.codearts-aksk.json）
// 响应里永远只出现 AK 的前 4 位 + 星号。
//
// 所有失败路径都返回 200 + {ok:false,...}：凭据没配、网关超时、签名被拒
// 都不算 DSH 的错误，不该把异常冒到宿主。
export const name = 'dsh-codearts-board'

// webServer 是硬依赖（卡片路由靠它）；llm 用 ctx.get('llm') 软取——
// 宿主任何版本没有 llm 服务时，卡片还能活，只是没有模型可选。
export const inject = ['webServer']

import { createHash, createHmac, randomUUID } from 'node:crypto'
import { readFileSync, statSync, writeFileSync, renameSync, openSync, closeSync, unlinkSync } from 'node:fs'
import {
  CODEARTS_PROVIDER,
  createCodeArtsAdapter,
  fetchCatalogWithCredential,
  pickAccountIndex,
  pricingSnapshotOf,
  signRequest,
  forTest as adapterForTest,
} from './adapter.js'
// 本机用量账本（2026-11-27）：/usage 路由读它，数据由适配器在流结束时写。
import { getLedger, ledgerTokensFor, recordCreditSpend, removeOrphanAccounts, summarizeLedger } from './usage-ledger.js'
// 不用全局 fetch：宿主的 billion-context 会接管 globalThis.fetch，把
// 「请求体被签名覆盖」的调用一律拒发（signed_request_requires_resign）。
import { httpsFetch, __test as httpsFetchTest } from './https-fetch.js'
import { ideCredential, ideAvailable, invalidate as invalidateIdeCache } from './ide-login.js'

const ROUTE_BASE = '/plugins/dsh-codearts-board'

// /e2e 自检探针的通行 token（2026-12-09 加）。
//
// 为什么需要：这条路由会真的发一次上游请求、真扣积分，而原来它对任何能
// 访问本机端口的东西开放 —— originTrusted 只看 `Origin` 头，可浏览器发
// `<img src>` 时压根不带 Origin，于是随便哪个网页写一行标签就能让它花钱。
// 探针只该本机主人用，所以要求一个每次启动都换的 token。
//
// 为什么不落盘、不给卡片用：它是一次性自检工具，不是长期 API。落在日志里
// 就够（本机主人看得到），落盘反而多一处要管的东西。
const E2E_TOKEN = randomUUID()

// snap-access 网关。区域固定 cn-north-4（CodeArts 的积分活动只在这一区）。
//
// 备用域 .cn 是官方等价的另一条 A 记录：实测独立解析到 116.205.76.251 /
// 116.205.76.164（+ IPv6），签名 GET /v1/ops/delivery?channel=IDE 直接 200。
// 2026-11-17 加，依据两条：
//   ① 本机 checkin.log 的 11 次 fail 里 9 次是 getaddrinfo failed —— 全是 .com
//      这条域名解析不出来，与账号/签名/上游无关，5xx 退避救不了 DNS；
//   ② CodeArts2API 的 RECON 报告 §7 写明 .cn 是备用域并已做故障转移。
const SNAP_BASE = 'https://snap-access.cn-north-4.myhuaweicloud.com'
const SNAP_BASE_FALLBACKS = ['https://snap-access.cn-north-4.myhuaweicloud.cn']

// 三个端点全部来自码道 IDE 的实测（不是猜的路径）：
//   账户类型 + 积分统计：GET  /snap-manager/v1/statistics/plugin
//   活动列表：           GET  /v1/ops/delivery?channel=IDE
//   领取：               POST /v1/ops/claim
//   领取确认：           POST /v1/ops/confirm
const PATH_STATISTICS = '/snap-manager/v1/statistics/plugin'
const PATH_DELIVERY = '/v1/ops/delivery'
const PATH_CLAIM = '/v1/ops/claim'
const PATH_CONFIRM = '/v1/ops/confirm'
// 聊天端点。adapter.js 里有同名常量，那边是给流式对话用的；
// 这里多留一份是为了模型探活（只发一个 max_tokens=4 的请求）。
const PATH_CHAT = '/api/v2/chat/completions'

// 领取通道。IDE 是活动页 claimButtonText 对应的真实通道。
const OPS_CHANNEL = 'IDE'

// 每次上游调用的最长等待。签到是用户主动点的，8 秒足够宽裕。
const UPSTREAM_TIMEOUT_MS = 8000

// 凭据文件默认位置（DSH home 下，与 workbuddy-vault 同级）。
const CREDENTIAL_RELATIVE = '.codearts-aksk.json'

// 「当天使用量」的日基线。CodeArts 只给「本计费周期已用」，
// 没有按自然日切分的字段，所以只能自己记：当天第一次查到的已用量当基线，
// 之后拿当前值减基线。跨天就换基线。文件只存数字和日期，不含任何密钥。
const STATE_RELATIVE = '.codearts-board-state.json'

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(text)
}

function originTrusted(req) {
  const origin = req.headers && req.headers.origin
  if (!origin) return true
  try {
    return new URL(origin).host === req.headers.host
  } catch {
    return false
  }
}

// 宿主路由准入（2026-12-31 接上，见 README「安全」一节）。
//
// 为什么原来的墙不够：originTrusted() 读的是请求头里的 Origin/Host，
// 那是「我自己判断来路」。浏览器的 `<img src>` / 某些跨源请求根本不带
// Origin，于是这道墙有洞（/e2e 就是因此单独加了 token 门 —— 它一次要
// 真花上游积分）。插件自己读 header 判不出「这条连接是不是宿主认证的」，
// 宿主判得出。
//
// 判据来自本机宿主源码 @deepseek-ai/dsh-client-connection/lib/index.js:737：
//   requestRejection(request) → 拒绝时返回 HTTP 状态码，放行时返回 undefined
// 它内部先跑 isTrusted()（宿主的 Host/Origin 栅栏），再要求请求带着
// 已认证的浏览器会话或已注册的 API peer，两者都没有返回 401。
// 也就是说：它挡的正是「页面之外的东西来打这些路由」。
//
// 老宿主（无 ctx.connection 或没有这个方法）时**不默认拒绝**。裸 fail-closed
// 会让这类宿主上整个看板 403，而本插件的路由只服务卡片自己；降级路径
// 保留 originTrusted()，并在首次命中时打一行 warn —— 让「没接上宿主准入」
// 这件事在日志里可见，不是静默放行。
let hostGateMissingWarned = false

function admissionGate(ctx, route, handler) {
  return async (req, res) => {
    let rejection
    let hasHostGate = false
    try {
      const conn = (ctx && ctx.connection) ||
        (typeof (ctx && ctx.get) === 'function' ? ctx.get('connection') : null)
      if (conn && typeof conn.requestRejection === 'function') {
        hasHostGate = true
        rejection = conn.requestRejection(req)
      }
    } catch (error) {
      // 宿主自己抛错 = 判不出身份。这种情况按拒绝处理，不放行。
      // 注意要同时把 hasHostGate 置上：否则下面会走「老宿主」那条降级支路，
      // 把一个明确判不出身份的请求当同源放行过去。
      console.warn(
        `[dsh-codearts-board] connection.requestRejection 抛错，${route} 已拒绝: ` +
          (error && error.message ? error.message : error),
      )
      hasHostGate = true
      rejection = 403
    }
    if (hasHostGate) {
      if (rejection !== undefined && rejection !== null && rejection !== false) {
        const status = Number(rejection) >= 400 ? Number(rejection) : 403
        res.writeHead(status)
        res.end(status === 401 ? 'Unauthorized' : 'Forbidden')
        return
      }
      return handler(req, res)
    }
    if (!hostGateMissingWarned) {
      hostGateMissingWarned = true
      console.warn(
        '[dsh-codearts-board] 本宿主没有 ctx.connection.requestRejection（DSH <0.2.3），' +
          '路由准入退回 origin 校验',
      )
    }
    if (!originTrusted(req)) {
      return sendJson(res, 403, { ok: false, error: 'origin-not-trusted' })
    }
    return handler(req, res)
  }
}

// 只暴露 AK 的形状，绝不回传密钥本体。
function maskAk(ak) {
  if (!ak) return ''
  const head = ak.slice(0, 4)
  return head + '*'.repeat(Math.max(0, ak.length - 4))
}

// ---------- 凭据 ----------

// DSH home 的判定，凭据文件和日基线共用。
//
// 顺序：DSH_HOME（宿主注入，最权威）→ %USERPROFILE%\.dsh（本机默认位置，
// 常被指到别处）→ %USERPROFILE% 兜底。
// 环境变量存在但指向空目录时继续往后找，避免宿主没注入时写到用户根目录去。
function dshHome() {
  const candidates = []
  if (process.env.DSH_HOME) candidates.push(process.env.DSH_HOME.trim())
  const profile = (process.env.USERPROFILE || process.env.HOME || '').trim()
  if (profile) candidates.push(joinPath(profile, '.dsh'))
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

// 读取顺序：环境变量 → DSH home 下的凭据文件。
// 返回 {ak, sk, source} 或 {error}；永远不含密钥本体。
// IDE 登录态拿到的凭据（若有）。由 warmIdeCredential() 预热写入。
//
// 为什么要预热：loadAccounts() / loadCredential() 被 4 个同步调用点用着，
// 而读 IDE 会话是异步的（DPAPI 首次 300ms）。把它们全改成 async 会连带
// 改掉路由与适配器的签名，风险大于收益。
// 折中：启动时异步读一次放进这里；之后同步读它。
// 过期/失效由 TTL 管（ide-login.js 里 10 秒缓存 + 3 分钟余量）。
let ideCredCache = null
let ideCredAt = 0
const IDE_CRED_TTL_MS = 60 * 1000

// /status 的响应缓存（2026-11-22）。
//
// 一次 /status 要给**每个号**打两次上游（statistics + delivery），5 个号就是
// 10 个串行/并行请求，实测往返 0.82~1.13 秒。而卡片是 5 分钟自动刷新一次，
// 用户还可能连点刷新 —— 每次都真打上游纯属浪费，也更容易撞上华为云的限流。
//
// 45 秒：比前端自动刷新（5 分钟）短得多，所以正常情况下自动刷新永远拿到新数据；
// 又足够吸收「连点」「切标签页回来」「面板重挂载」这类重复请求。
//
// **必须配 ?fresh=1**：刷新按钮、以及所有「刚改完状态立刻重拉」的地方都要带它，
// 否则点完按钮看到的是 45 秒前的旧数 —— 那比没有缓存更糟。
// 三类失败响应（signature-rejected / upstream-bad-response / upstream-unreachable）
// 一律不进缓存：它们本来就是「这一刻坏了」，缓存住只会让用户多点几次才好。
const STATUS_CACHE_TTL_MS = 45 * 1000
const statusCache = new Map()

// 预热：读一次 IDE 凭据放进 ideCredCache。失败不影响任何事。
async function warmIdeCredential() {
  try {
    const c = await ideCredential()
    if (c && c.ak && c.sk) {
      ideCredCache = c
      ideCredAt = Date.now()
    }
  } catch {
    // 读不到就保持 null
  }
}

// 同步取「当前可用的 IDE 凭据」。
//
// 过期（超过 60 秒）时**触发一次后台重读**，但本次仍返回 null —— 调用方这次
// 退回长期 AK/SK，下一次就有了。
//
// 为什么必须这样：早先只有 apply() 时预热一次，60 秒后缓存过判、
// currentIdeCredential() 恒回 null，IDE 那个号从账号列表里**凭空消失**，
// 而它的 token 其实还有 70 多分钟有效期。现象是「刚加进来又自己没了」。
let warming = false
function currentIdeCredential() {
  // 2026-11-24：IDE 登录态这条来源**已停用**，恒回 null。
  //
  // 为什么停：用户给的 9 个号全是长期 AK（HPUA…），一个临时凭据都没有。
  // 而插件此前会自己从码道 IDE 的登录态读 STS 临时凭据（HSTA…，约 1 小时到期）
  // 并当成第 10 个号追加进列表。这带来三个实际问题：
  //
  //   ① 它和用户的长期 AK 指向**同一个账号**（余额三个字段完全相同），
  //      但 accountKeyOf 按 AK 算指纹 → 同一个账号在 quotaSeen 里留下两个 key，
  //      在面板上表现为「历史残留 1 个槽位」，而那个“孤儿”其实是主号的旧快照。
  //      用户会以为可以删，删了就丢掉一段基线。
  //   ② 每轮 /status 多打两次上游请求（statistics + delivery），纯粹浪费。
  //   ③ 临时凭据过期后（实测 15:53 到期）变成一条报错行，纯噪音。
  //
  // 去重逻辑（appendIdeAccount 里那三道判断）救不了它：
  //   · 比 AK —— HSTA 与 HPUA 是两个字符串，永远不等；
  //   · 比名字 —— 「hid_yo95t-_rq_12nw7」和「默认」毫无关系；
  //   · 比 accountId —— 默认号加号时没存 accountId（上游也没有反查接口，实测 6 个端点全 404）。
  //
  // 所以从源头关掉最干净：这三处调用（appendIdeAccount / 预热 / /probe 重读）
  // 全部经过本函数，返回 null 即全部失效，不必逐个改。
  //
  // 想恢复：把这行 return null 删掉即可，下面的逻辑原样保留、未删改。
  // 恢复前请先给加号流程补存 accountId，否则同一个假孤儿问题会立刻回来。
  return null
  /* eslint-disable no-unreachable */
  const fresh = ideCredCache && Date.now() - ideCredAt <= IDE_CRED_TTL_MS
  if (!fresh && !warming) {
    warming = true
    warmIdeCredential()
      .catch(() => {})
      .finally(() => {
        warming = false
      })
  }
  if (!ideCredCache) return null
  if (!fresh) return null
  if (ideCredCache.expiresAt && ideCredCache.expiresAt - Date.now() < 3 * 60 * 1000) return null
  return ideCredCache
  /* eslint-enable no-unreachable */
}
//
// 旧格式（现在本机就是这种，必须继续能用）：
//   { "ak": "...", "sk": "..." }
//
// 新格式（多账号）：
//   { "accounts": [ { "name": "主号", "ak": "...", "sk": "..." }, ... ] }
//
// 为什么这么设计：这台机器上已经有一份旧格式的凭据在跑，改格式不能要求
// 用户先手工迁移 —— 一旦读不出来，卡片和模型同时失效。所以两种都读，
// 读旧格式时当成「只有一个号、名字叫默认」。用户想加第二个号时，
// 自己把文件改成 accounts 数组即可，不改也照旧工作。
function normalizeAccounts(parsed) {
  const out = []
  const pushOne = (name, ak, sk, extra) => {
    const a = String(ak || '').trim()
    const s = String(sk || '').trim()
    if (!a || !s) return
    const row = { name: String(name || '').trim() || '默认', ak: a, sk: s }
    // 保留显式记录的账号标识。
    //
    // 这些字段是「这个号到底是谁」的凭据，用来和 IDE 登录态去重：
    // 同一个号的 STS 凭据（HSTA…）与长期 AK（HPUA…）是两个不同字符串，
    // 只比 AK 会认成两个号。2026-11-18 实测到的就是这个重复。
    if (extra && typeof extra === 'object') {
      for (const k of ['domainId', 'accountId', 'userId', 'temporary', 'expiresAt', 'securityToken', 'skip_checkin']) {
        if (extra[k] !== undefined && extra[k] !== null && extra[k] !== '') row[k] = extra[k]
      }
    }
    out.push(row)
  }
  if (parsed && Array.isArray(parsed.accounts)) {
    for (let i = 0; i < parsed.accounts.length; i += 1) {
      const it = parsed.accounts[i]
      if (!it || typeof it !== 'object') continue
      pushOne(it.name || '号 ' + (i + 1), it.ak, it.sk, it)
    }
    return out
  }
  // 旧格式
  if (parsed && typeof parsed === 'object') pushOne(parsed.name || '默认', parsed.ak, parsed.sk, parsed)
  return out
}

function credentialsPath() {
  const envAk = process.env.CODEARTS_AK
  const envSk = process.env.CODEARTS_SK
  if (envAk && envSk) return { env: true }
  const home = dshHome()
  if (!home) return { error: 'no-home' }
  return { path: joinPath(home, CREDENTIAL_RELATIVE) }
}

// 读全部账号。返回 { accounts: [...], source } 或 { error, path }。
//
// 每一行带 index，供前端与路由指定「第几个号」。顺序固定为文件里的顺序，
// 不排序 —— 排序会让「按额度自动选」与「用户看到的第一行」对不上。
function loadAccounts() {
  const where = credentialsPath()
  if (where.error) return { error: where.error }
  if (where.env) {
    return {
      accounts: [{ index: 0, name: 'env', ak: process.env.CODEARTS_AK.trim(), sk: process.env.CODEARTS_SK.trim() }],
      source: 'env',
    }
  }
  let text
  try {
    text = readFileSync(where.path, 'utf8')
  } catch {
    return { error: 'credential-file-missing', path: where.path }
  }
  let parsed
  try {
    parsed = JSON.parse(String(text).replace(/^\uFEFF/, ''))
  } catch {
    return { error: 'credential-file-broken', path: where.path }
  }
  const accounts = normalizeAccounts(parsed)
  if (accounts.length === 0) return { error: 'credential-file-incomplete', path: where.path }
  appendIdeAccount(accounts)
  for (let i = 0; i < accounts.length; i += 1) accounts[i].index = i
  return { accounts, source: 'file', path: where.path }
}

// 把 IDE 登录态当成**一个额外的号**挂在账号列表末尾。
//
// 为什么是「额外」而不是「替换」：用户自己配的长期 AK/SK 是他明确选的，
// 优先级不能被动摇。IDE 那个号是白捡的（登录 IDE 就有 4500 积分），
// 排在后面、参与按额度选号即可。
//
// 同一个 AK 已经在列表里就不重复加（用户可能已经从 IDE 抄过一次）。
function appendIdeAccount(accounts) {
  const c = currentIdeCredential()
  if (!c || !c.ak || !c.sk) return
  const ideName = String(c.name || '').trim()
  for (const a of accounts) {
    // ① 同一个 AK：这份凭据已经在文件里了
    if (String(a.ak) === c.ak) return
    // ② 同一个号但凭据不同：STS（HSTA…）与长期 AK（HPUA…）是两个不同字符串，
    //    按 AK 比不出来。2026-11-18 实测：用户先用 IDE 临时凭据让我读到一个号，
    //    随后又把同一个号的长期 AK 加进来，卡片上同一个号出现了两遍。
    //    这种情况靠**名字**认人（凭据文件里的 name 是加号时填的）。
    const nm = String(a.name || '').trim()
    if (ideName && nm && (nm === ideName || nm.includes(ideName) || ideName.includes(nm))) return
    // ③ 记了 domainId / accountId 的（以后加号时可以写进去）
    if (a.accountId && c.accountId && String(a.accountId) === String(c.accountId)) return
    if (a.domainId && c.domainId && String(a.domainId) === String(c.domainId)) return
  }
  accounts.push({
    ak: c.ak,
    sk: c.sk,
    securityToken: c.securityToken,
    name: ideName || 'IDE 登录号',
    accountId: c.accountId || '',
    domainId: c.domainId || '',
    temporary: true,
    expiresAt: c.expiresAt,
  })
}

// 取单个账号（默认第一个）。适配器与大部分路由只需要一个凭据。
//
// index 为 undefined / null 时取第 0 个；指定了越界的 index 也退回第 0 个 ——
// 这在「用户删掉一个号之后前端还记着旧 index」时不会直接报错。
function loadCredential(index) {
  const all = loadAccounts()
  if (all.error) return { error: all.error, path: all.path }
  const list = all.accounts
  const want = typeof index === 'number' && index >= 0 && index < list.length ? index : 0
  const a = list[want]
  return {
    ak: a.ak,
    sk: a.sk,
    // STS 临时凭据的配套 token（长期 AK/SK 为 undefined）。callUpstream 会把它
    // 放进 X-Security-Token 头 —— 少了它，STS 凭据会回 401「access key 不存在」。
    securityToken: a.securityToken,
    source: all.source,
    path: all.path,
    index: want,
    name: a.name,
    total: list.length,
    temporary: a.temporary === true,
    expiresAt: a.expiresAt || null,
  }
}

// ---------- 账号管理：读列表 / 删一个 ----------
//
// 只做「看」与「删」。**新增不在这里**：新增要输 AK/SK，那个走双击脚本
// （D:\dsh-workspace\_codearts_add_account.cmd）—— 凭据不必经过浏览器页面。
//
// 三条硬约束：
//   ① 删之前必须备份。凭据文件是唯一副本，写坏了三个号一起没。
//   ② 不能删到剩 0 个（插件没有号就整块失效）。
//   ③ IDE 登录号（source=ide-live）不能从这里删 —— 它不来自文件，
//      删文件里的条目删不到它，让用户误以为删成功了。
//      要让它消失，去 IDE 里退出登录。
function readAccountsFile() {
  const where = credentialsPath()
  if (where.error) return { error: where.error }
  if (where.env) return { error: 'env-credentials', path: '' }
  let text
  try {
    text = readFileSync(where.path, 'utf8')
  } catch {
    return { error: 'credential-file-missing', path: where.path }
  }
  try {
    return { parsed: JSON.parse(String(text).replace(/^\uFEFF/, '')), path: where.path }
  } catch {
    return { error: 'credential-file-broken', path: where.path }
  }
}

// 写回凭据文件。`reason` 只影响备份文件名（remove / add / edit），方便日后翻记录。
//
// 2026-11-22 修：payload 原来只写 {name, ak, sk}，把 normalizeAccounts 认的
// domainId / accountId / userId / temporary / expiresAt / securityToken 全丢了。
// 删号时丢这些字段后果轻（反正这条没了），但**加号时会把现有号的 accountId 一起抹掉**，
// 下次和 IDE 登录态去重就认不出是同一个号，凭空多出一个重复条目（2026-11-18 那个 bug 的形状）。
// 现在按白名单原样保留。
//
// 2026-12-12：白名单加 skip_checkin。
// 四个余额 0 的死号（尾号5859 / 3506 / 3047 / 0765）在凭据文件里标了
// `"skip_checkin": true`，让 codearts_checkin.py 跳过它们。
// 白名单里原来没有这个字段 —— 用户在面板上加一个号或删一个号，写回的凭据文件
// 就会把这四个标记**静默抹掉**，死号第二天重新开始白跑。
// 钉住它的是 test/skip-checkin-preserve.test.mjs。
const ACCOUNT_EXTRA_FIELDS = ['domainId', 'accountId', 'userId', 'temporary', 'expiresAt', 'securityToken', 'skip_checkin']

function writeAccountsFile(path, accounts, reason) {
  // 备份文件名用**本地时间**，与加号脚本（_codearts_add_account.py 用
// datetime.now()）保持同一口径。早先这里用了 toISOString()（UTC），
// 结果同一台机器上两份备份相差 8 小时，按时间翻记录会对不上。
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const ts =
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  const tag = reason === 'add' ? 'add' : reason === 'edit' ? 'edit' : 'remove'
  const bak = `${path}.bak-before-${tag}-${ts}`
  try {
    writeFileSync(bak, readFileSync(path), { mode: 0o600 })
  } catch (error) {
    return { ok: false, error: 'backup-failed', message: String(error && error.message) }
  }
  const payload = {
    accounts: accounts.map((a) => {
      const row = { name: a.name, ak: a.ak, sk: a.sk }
      for (const k of ACCOUNT_EXTRA_FIELDS) {
        if (a[k] !== undefined && a[k] !== null && a[k] !== '') row[k] = a[k]
      }
      return row
    }),
  }
  const tmp = `${path}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    // 先写临时文件再改名：中途断掉不会留下半份凭据文件。
    renameSync(tmp, path)
  } catch (error) {
    return { ok: false, error: 'write-failed', message: String(error && error.message) }
  }
  return { ok: true, backup: bak }
}

// 加号：POST /accounts { name, ak, sk, accountId?, domainId? }
//
// 三条设计约束：
// 1. **先探活再落盘**。AK/SK 写错时如果直接写进文件，卡片会立刻多出一个查不到数的红条目，
//    而且用户以为加成功了。所以先用这组凭据真打一次 statistics，200 才算数。
//    探活失败不写文件、原样返回失败原因（status 0 = 网络不可达，401/403 = 凭据不对）。
// 2. **AK 重复直接拒**。同一个号加两次会因为 accountKeyOf 指纹相同而在 quotaSeen 里
//    两个槽指向同一组数据，异动计算会出现「自己和自己比」。
// 3. **写回时保留已有号的全部字段**（靠 writeAccountsFile 的白名单），只追加新行。
async function handleAddAccount(res, file, accounts, payload) {
  const ak = String((payload && payload.ak) || '').trim()
  const sk = String((payload && payload.sk) || '').trim()
  if (!ak || !sk) {
    return sendJson(res, 200, { ok: false, error: 'ak-sk-required', message: 'AK 和 SK 都要填' })
  }
  // 长度只做粗检，不按前缀卡死：华为云长期 AK 是 HPUA 开头 20 位，
  // 但 STS 临时凭据（HSTA…）长度不同，硬卡前缀会把合法的临时号挡在外面。
  if (ak.length < 16 || sk.length < 24) {
    return sendJson(res, 200, {
      ok: false,
      error: 'ak-sk-too-short',
      message: 'AK 或 SK 长度不对，检查是不是复制少了几位',
    })
  }
  const dup = accounts.filter((a) => a.ak === ak)[0]
  if (dup) {
    return sendJson(res, 200, {
      ok: false,
      error: 'duplicate-ak',
      message: '这个 AK 已经在列表里了（' + dup.name + '）',
    })
  }

  // 先探活。
  const probe = await callUpstream('GET', PATH_STATISTICS, null, { ak, sk })
  if (probe.status === 401 || probe.status === 403) {
    return sendJson(res, 200, {
      ok: false,
      error: 'auth-rejected',
      status: probe.status,
      message: '华为云拒了这组 AK/SK（' + probe.status + '），号没加进去',
    })
  }
  if (probe.status !== 200) {
    return sendJson(res, 200, {
      ok: false,
      error: probe.status === 0 ? 'upstream-unreachable' : 'probe-failed',
      status: probe.status,
      message:
        probe.status === 0
          ? '连不上华为云（不是凭据问题），号没加进去，稍后再试'
          : '探活返回 ' + probe.status + '，号没加进去',
    })
  }
  const credits = parseCredits(probe.json)

  const row = { name: String((payload && payload.name) || '').trim() || '号 ' + (accounts.length + 1), ak, sk }
  for (const k of ACCOUNT_EXTRA_FIELDS) {
    if (payload && payload[k] !== undefined && payload[k] !== null && payload[k] !== '') row[k] = payload[k]
  }
  const next = accounts.concat([row])
  const w = writeAccountsFile(file.path, next, 'add')
  if (!w.ok) {
    return sendJson(res, 200, { ok: false, error: w.error, message: w.message || '' })
  }
  // IDE 号缓存要清：新号的 AK 可能与 IDE 登录态是同一个，
  // 不清的话下一轮 loadAccounts 会把它算成两条。
  try {
    if (typeof invalidateIdeCache === 'function') invalidateIdeCache()
  } catch {
    // 清缓存失败不影响加号结果。
  }
  return sendJson(res, 200, {
    ok: true,
    added: { name: row.name, akMasked: maskAk(ak) },
    credits,
    remaining: next.length,
    backup: w.backup,
    at: new Date().toISOString(),
  })
}

// 用 PATH 拼路径而不是硬编码分隔符，Windows / POSIX 都成立。
function joinPath(a, b) {
  const sep = a.includes('\\') ? '\\' : '/'
  return a.endsWith(sep) ? a + b : a + sep + b
}

// ---------- 当天使用量的日基线 ----------
//
// 上游只有「本计费周期已用」，没有自然日的字段。硬说「今天用了 X」就是编造。
// 这里用日基线做差：当天第一次看时把当时的已用量记成基线（今天算 0），
// 之后每次拿当前已用减基线。跨天自动换基线。
//
// 基线文件只存 {day, baselineUsed} 两个值，没有密钥、没有账号。
// 所有读写都吞异常：状态丢了最多让「今天用了」显示成 0，不能让路由 500。

function statePath() {
  const home = dshHome()
  if (!home) return null
  return joinPath(home, STATE_RELATIVE)
}

// 本地日期字符串 YYYY-MM-DD。用本地时区是因为「今天」对用户是本地的今天。
function localDay(now = new Date()) {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

// 日基线按**账号**分开存。
//
// 2026-11-17 修的真 bug：原来整个文件只有一份 {day, baselineUsed}，
// 但多账号下每个号的「本周期已用」是各自独立的数字。`?all=1` 会依次
// 对每个号调研一次 dailyUsage：
//   · 号1（used=13545）→ 写入基线 13545
//   · 号2（IDE 号，used=0）→ 0 < 13545 触发「重置」，把基线覆盖成 0
//   · 回到号1 → usedToday 变成 13545，也就是把**整个周期的用量**
//     当成「今天用的」显示在卡片上
// 两个数字一模一样（13545.49 / 13545.49）就是这么来的。
//
// 现在结构：{ day, baselines: { <ak指纹>: used } }。
// 旧格式（{day, baselineUsed}）仍然认，读出来当成「当前账号的那一份」，
// 升级不会让已用的读数突然清零。
function readStateFile() {
  const path = statePath()
  if (!path) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
    // **只要 day 是合法字符串就认这份文件**，不要求必须有 baselines。
    //
    // 2026-11-18 的 bug：这里原来要求「有 baselines 或有 baselineUsed」才返回，
    // 而我后来往同一个文件里加了 quotaSeen / quotaEvents（额度异动追踪）。
    // 当文件里**只有**异动字段、还没有基线字段时，readState 返回 null ——
    // 于是 trackQuotaChanges 每次都把它当成「第一次观测」，异动永远抓不到。
    // 这种「A 模块的校验条件挡住了 B 模块新加的字段」很难从现象上看出来：
    // 函数不报错、文件也在写，只是判断永远不成立。
    if (typeof parsed.day !== 'string') return null
    return parsed
  } catch {
    // 文件不存在或坏了都当没有状态处理。
  }
  return null
}

function writeStateFile(state) {
  const path = statePath()
  if (!path) return
  try {
    writeFileSync(path, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  } catch {
    // 写不进去不影响读数，下次再试。
  }
}

// ---- 状态读写：单次请求内的批处理（2026-11-22）----
//
// 为什么要这个：writeState 是**同步全量写**（整份 JSON 序列化 + writeFileSync）。
// 六号的时候一轮 /status 会写它 15 次（每个号 trackQuotaChanges + trackActivityChanges
// 各一次 ×6，再加大流程 3 次），5 分钟自动刷新就是 180 次/小时。文件不大但也不小，
// 而且全是同步 IO，卡在请求路径上。其中最大的一笔浪费是 dailyUsage 的正常分支：
// 数字没变也照写一遍。
//
// 改法：一次请求开始 beginStateBatch()，整个请求内的 readState/writeState 都在内存里
// 走，到最后 flushStateBatch() 一次落盘。批内的语义与批外**完全一致** —— 因为调用方
// 一直是「readState() → Object.assign → writeState()」的写法，批内第一次 readState
// 落到盘上读一次，之后的 readState 返回上一笔 writeState 暂存的对象，链条自然接得上。
//
// 两条纪律：
// 1. **flush 必须放在 finally 里**，否则请求中途抛异常就把这次的所有写丢了。
// 2. **pruneOrphanSlots 必须绕过本批处理**：它自己走 .tmp + renameSync 并且先备份
//    原始字节，那是独立的落盘语义，混进批里会变成「备份了但没写」或者「写了但没备份」。
//    所以它内部直接调 readStateFile() / writeStateFile()。
let stateBatch = null

function beginStateBatch() {
  // 上一轮要是泄漏了（理论上不会，flush 在 finally 里），先把它的写落盘再开新的 —— 
  // 宁可多写一次，不能悄悄丢一次。
  if (stateBatch) flushStateBatch()
  stateBatch = { loaded: false, base: null, pending: null }
}

function flushStateBatch() {
  if (!stateBatch) return false
  const snap = stateBatch
  stateBatch = null
  if (snap.pending) writeStateFile(snap.pending)
  return true
}

// 批外：读盘。批内：第一次读盘，之后读暂存。
function readState() {
  if (!stateBatch) return readStateFile()
  if (!stateBatch.loaded) {
    stateBatch.base = readStateFile()
    stateBatch.loaded = true
  }
  return stateBatch.pending || stateBatch.base
}

// 批外：立刻写盘。批内：只记下来，等 flush。
function writeState(state) {
  if (!stateBatch) {
    writeStateFile(state)
    return
  }
  if (!stateBatch.loaded) {
    stateBatch.base = readStateFile()
    stateBatch.loaded = true
  }
  stateBatch.pending = state
}

// 账号标识：取 AK 的短指纹，用作日基线的 key。
//
// 用指纹而不是 index：index 会因增删账号而移位（后端已经踩过这个坑，
// 见 adapter.js 里 creditCache 的注释），而基线是按号存的 —— 用 index
// 会让「删掉一个号」把另一个号的基线错接到新的 index 上。
function accountKeyOf(credential) {
  const ak = credential && credential.ak
  if (!ak) return 'default'
  return sha256hex(Buffer.from('baseline:' + ak, 'utf8')).slice(0, 16)
}

// ---------- 签到互斥锁（跨进程，2026-11-28）----------
//
// 为什么需要：真发领取请求的有两路 —— 面板的 POST /checkin，和计划任务
// CodeArtsDailyCheckin 跑的 codearts_checkin.py（一天四趟 + 开机补签）。
// 前端 busy 标志只管得住同一个页面里的连点，管不到另一个进程。两路同时
// 穿过「活动还 claimable → 发 claim」这一步，同一笔活动就可能领两次：
// 第二下轻则撞「已领取」，重则落在 CLAIMED 没人 confirm。
//
// 做法：凭据文件旁边放一个锁文件，用 'wx'（O_EXCL）创建 —— Windows 与 POSIX
// 上这条语义都是原子的。两边都从**凭据文件所在目录**推锁的位置，谁也不用
// 写死路径。锁只挡真领：/status、Python 的 --status 这类只读的一概不拿锁。
//
// 园败原则：锁本身出任何问题（目录不在、建不出来、读不出来）一律放行。
// 互斥是加分项，绝不能因为它让今天签不上。
const CHECKIN_LOCK_NAME = '.codearts-checkin.lock'
// 一轮全号签到十几秒就跑完了；5 分钟还留着，只可能是进程被杀。
const CHECKIN_LOCK_STALE_MS = 5 * 60 * 1000
// 这些名字会出现在给用户看的「另一路正在签」文案里。两边共用同一个 who 词表。
const CHECKIN_WHO_LABEL = { 'panel-one': '面板单号', 'panel-all': '面板全部领取', python: '计划任务' }

// 锁文件路径：优先用凭据文件所在目录（两路靠它对齐），env 模式退到 dshHome()。
function checkinLockPath() {
  const where = credentialsPath()
  if (where && where.path) {
    const p = String(where.path)
    const cut = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
    if (cut > 0) return joinPath(p.slice(0, cut), CHECKIN_LOCK_NAME)
  }
  const home = dshHome()
  return home ? joinPath(home, CHECKIN_LOCK_NAME) : null
}

// 拿锁。返回 { acquired, token, path } 或 { acquired:false, holder, ageMs }。
function acquireCheckinLock(who) {
  const path = checkinLockPath()
  if (!path) return { acquired: true, token: null, path: '' }
  const token = randomUUID()
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let fd = null
    try {
      fd = openSync(path, 'wx')
      writeFileSync(fd, JSON.stringify({ pid: process.pid, who: String(who || ''), at: Date.now(), token }))
      closeSync(fd)
      return { acquired: true, token, path }
    } catch (error) {
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {
          // 关不上就算了，句柄随进程回收。
        }
      }
      if (!error || error.code !== 'EEXIST') return { acquired: true, token: null, path }
      // 已有锁：看它是不是上一轮崩掉留下的。内容读不出（对方刚建好还没写进去）
      // 时退回看文件修改时间，不把「空文件」直接当过期 —— 否则会顶掉刚开始的那一把。
      let holder = null
      let mtime = NaN
      try {
        holder = JSON.parse(readFileSync(path, 'utf8'))
      } catch {
        holder = null
      }
      try {
        mtime = statSync(path).mtimeMs
      } catch {
        mtime = NaN
      }
      const rawAge = holder && typeof holder.at === 'number' ? Date.now() - holder.at : Date.now() - mtime
      // 负数夹成 0：文件的 mtime 可能比 Date.now() 靠后几毫秒（时钟粒度），
      // 不夹的话「刚建的文件」会被判成过期顶掉。
      const ageMs = Number.isFinite(rawAge) ? Math.max(0, rawAge) : NaN
      if (ageMs < CHECKIN_LOCK_STALE_MS) return { acquired: false, token: null, path, holder, ageMs }
      try {
        unlinkSync(path)
      } catch {
        return { acquired: true, token: null, path }
      }
    }
  }
  return { acquired: true, token: null, path }
}

// 释放。只删自己那一把：万一这把已被判过期顶掉，文件现在是别人的。
function releaseCheckinLock(lock) {
  if (!lock || !lock.acquired || !lock.token || !lock.path) return
  try {
    const holder = JSON.parse(readFileSync(lock.path, 'utf8'))
    if (holder && holder.token === lock.token) unlinkSync(lock.path)
  } catch {
    // 已经不在了，正好。
  }
}

// 拿不到锁时给用户看的文案。
function checkinBusyMessage(lock) {
  const who = (lock && lock.holder && lock.holder.who) || ''
  const label = CHECKIN_WHO_LABEL[who] || who || '另一路'
  const secs = lock && Number.isFinite(lock.ageMs) ? Math.max(1, Math.round(lock.ageMs / 1000)) : 0
  return `另一路签到正在进行（${label}，${secs} 秒前开始），这一下没发请求；稍等几秒再点`
}

// 这个号是不是「标了不签到」。
//
// 口径必须与计划任务那一路（codearts_checkin.py 的 `bool(it.get("skip_checkin"))`）
// **完全一致** —— 两边判定不一致的后果是：面板按钮照样给死号发请求，
// 计划任务却以为它被跳过了，于是「我明明标了不签」这件事在两边说法不同。
// 所以这里用真值判断而不是 `=== true`：python 的 bool() 对 1、"false" 都算真，
// JS 的 Boolean() 也一样。
//
// 2026-12-12 加。起因：四个余额 0 的死号（尾号5859 / 3506 / 3047 / 0765）标了
// `"skip_checkin": true`，计划任务那一路已经跳过它们，但面板的「全部领取」
// （POST /checkin?all=1）对每一个号都打一次上游 —— 用户点一次按钮，四个死号
// 各白跑一趟，0 积分，还把「N 个号出错」这类提示搅乱。
function isCheckinSkipped(account) {
  if (!account || typeof account !== 'object') return false
  return Boolean(account.skip_checkin)
}

// ---------- 上次签到记录（2026-11-28）----------
//
// 面板按钮领完只闪一下提示，下一次刷新就把它盖掉了；之后「我今天点过没有、
// 哪个号错了、错在哪」无处可查（计划任务那一路有 checkin.log，按钮这一路什么都没留）。
// 每次真领之后把逐号结果写进状态文件的 lastCheckin，/status 带出去给卡片画一行。
// 只存账号名、AK 掩码和结果，不存密钥。整段吞异常：记不上不能影响领取本身。
function recordLastCheckin(kind, rows) {
  try {
    const results = (Array.isArray(rows) ? rows : [rows]).filter(Boolean).map((r) => ({
      name: r.name || '',
      akMasked: r.akMasked || '',
      ok: r.ok === true,
      claimed: r.claimed === true,
      reason: r.reason || '',
      credit: typeof r.credit === 'number' ? r.credit : null,
      error: r.ok ? '' : String(r.message || r.error || '未知原因'),
    }))
    // 状态文件还没建过时 readState() 给的是 null，不能直接往上挂键。
    const state = readState() || {}
    state.lastCheckin = {
      at: Date.now(),
      day: localDay(),
      kind,
      total: results.length,
      claimedCount: results.filter((r) => r.claimed).length,
      gained: results.reduce((sum, r) => sum + (r.claimed && typeof r.credit === 'number' ? r.credit : 0), 0),
      alreadyCount: results.filter((r) => r.ok && !r.claimed && r.reason === 'already-claimed').length,
      // 2026-12-12：标了 skip_checkin 的号一个请求都没发，单独记一个数。
      // 不记的话「11 个号都签过了」和「4 个号标了不签」在卡片上长得一样。
      skippedCount: results.filter((r) => r.reason === 'skipped-by-flag').length,
      failedCount: results.filter((r) => !r.ok).length,
      results,
    }
    writeState(state)
  } catch {
    // 记不上就算了。
  }
}

// ---------- 额度异动追踪 ----------
//
// 2026-11-18 加。起因是一件真事：那天晚上「默认」号的总额从 28600 掉到 23600，
// 少了 5000 —— 而这件事**没有任何地方告诉我**，是我事后翻 checkin.log 逐条比
// 才发现。日志里还因为两个号交错写，看起来像 28600↔4700 反复跳了十几次，
// 分账号看才只有一处真变化。
//
// 所以做两件事：
//   ① 按账号比「上一次看到的总额/余额」，只在**显著变化**时记一条事件；
//   ② 事件存进同一个 state 文件（只存数字与时间，不含任何密钥）。
//
// 判定规则（阈值是刻意放宽的，避免把日常消耗记成事件）：
//   · 总额减少 ≥1        → 上限调整 / 额度被收回（见 2026-11-22 的分类说明）
//   · 总额增加 ≥1000     → 新额度到账（签到、发券、学生福利）
//   · 单次余额降 ≥500    → 大额消耗
//   · 已用量变小         → 周期重置或被回收
//
// 2026-11-22 补一条重要前提：**这些事件全是本地差分推算出来的，不是上游
// 通知**。上游 GET statistics 只返回「当前快照」，没有「刚刚发生了什么」这种
// 字段；这里记的每一条都是「这次看到的数字 − 上次看到的数字」。
// 所以每条事件都带 source:'local-diff'，前端会据此刻意写明「本地推算」，
// 免得被当成华为云官方发的通知。参照 franksde/quota-monitor 的做法：
// 它能拿到精确值时写「Quota resets at 15:30」，只能估算时必须在后面缀
// 「(estimated from local conversation logs)」——同一个道理。
//
// 每个账号最多保留最近 20 条，防止无限增长。
const QUOTA_EVENT_MAX = 20

function trackQuotaChanges(accountKey, credits) {
  if (!credits || typeof credits.amount !== 'number') return []
  // 没有状态文件时**不要直接 return** —— 那会让「第一次观测」永远记不下来，
  // 之后每一次都还是「第一次」，异动永远抓不到。
  // 2026-11-18 实测踩到：新装/清空 state 后，这个函数一直是空转，
  // 直到 dailyUsage 先写了一次文件它才开始工作（顺序依赖，很难看出来）。
  const state = readState() || { day: localDay() }
  const key = accountKey || 'default'
  const seen = state.quotaSeen && state.quotaSeen[key] ? state.quotaSeen[key] : null
  const now = { amount: credits.amount, remain: credits.remain, used: credits.used, at: Date.now() }
  const events = []

  if (seen) {
    const dAmount = typeof seen.amount === 'number' ? credits.amount - seen.amount : 0
    const dRemain = typeof seen.remain === 'number' && typeof credits.remain === 'number'
      ? credits.remain - seen.remain
      : 0
    const dUsed = typeof seen.used === 'number' && typeof credits.used === 'number'
      ? credits.used - seen.used
      : 0
    // 2026-11-22 改文案与分类。原来一律叫「额度被撤回」，说过头了：
    // 上游接口根本没有「额度被撤回」这种事件字段，这条是本机拿两次
    // credits.amount 相减算出来的（source:'local-diff' 就是这个意思，
    // 前端据此在面板上自曝「本地推算，非上游通知」）。
    //
    // 实测 2026-11-22 状态文件里 3 条「撤回」全部是同一个形状：总额变小、
    // 同时刻「已用量」回退同额、而 remain 余额分文未动（默认号 -1000/-100，
    // 小号4700 -100 时的 remain 全程 4100）。真实发生的是**计费周期的总额
    // 上限被调小、已用量分母跟着缩**，积分并没有被拿回去。
    //
    // 所以分两类：
    //   · dUsed < 0（分母回退）或余额没跌 → 'cap' 上限调整，中性叙述
    //   · 余额真的跟着跌、而分母没退 → 'cut' 额度被收回，这才值得告警
    // 用 dUsed 而不是直接比 remain：日常消耗也会让 remain 跌，那种情况
    // 下面单独记 spend，不该被误报成「被收回」。
    if (dAmount <= -1) {
      // cap（上限调整）与 cut（额度被收回）的判别（2026-11-25 修一个判反的 bug）。
      //
      // 原逻辑：`const kept = dUsed < 0 || dRemain >= -0.011`
      //   → `dUsed < 0` 单独为真就判成 cap，**没看余额有没有真跌**。
      // 实测踩到（九号 17:25:59 那一次）：
      //   amount 10600 → 500  (-10100)
      //   remain  8883 → 500  (-8383.25)   ← 余额真的掉了 8383
      //   used    1716 → 0    (-1716.75)
      // 三个数一起缩，但因为 dUsed<0 成立，被判成
      //   「上限调整 -10100（已用量同步回退，**余额未变**）」
      // —— 余额明明掉了 8383，这句话是错的，也把这个号「额度被收回」的
      // 事实说轻了。用户看到会以为积分还在。
      //
      // 正确判据：**只有余额确实没跌**才叫上限调整。
      //   · kept = 余额基本未动（dRemain 在噪声内）→ cap，中性叙述
      //   · 余额真跌了 → cut，明确说「被收回」，并把跌了多少写出来
      // dUsed 不再是判据：它在两种情况下都可能为负（周期重置也会让 used 回退），
      // 拿它当「余额没变」的证据属于偷换概念。
      // 正确判据曾经以为是「只有余额确实没跌才叫上限调整」，即
      //   const kept = dRemain >= -0.011
      // 2026-12-05 又被样本推翻：那天 08:30 十个号同一秒全部 amount -100，
      // remain 只跌 0 ~ 93.33 不等：
      //   默认  -100 / remain -33.30 / used -66.70
      //   小号  -100 / remain   0.00 / used -100.00
      //   七号  -100 / remain -93.33 / used  -6.67
      // 这是上游把当天 00:16 签到的 +100 归并回基线（12-03 同形状：
      // 00:16 签到后 33700，08:30 回落 33600）。按「余额没跌才叫 cap」
      // 会一次报出十声「额度被收回」，用户会以为额度被批量扣了。
      //
      // 试过「余额跌幅占总额跌幅的比例」，同样错：七号那条跌了 93%，
      // 按比例会被判成被收回，可它的性质仍是 +100 归并。
      // 试过「看 dUsed 退不退」，也错：九号 11-25 那条 used 退了 -1716.75，
      // 按它会判中性，可余额真少了 8383。
      //
      // 定稿（2026-12-05 第四版，依据 checkin.log 全量 27 次 + 服务器 108 次
      // amount 下降样本）：**先把「自己用掉的」从余额跌幅里扣出来，剩下的才算被拿走。**
      //
      //   loss = (-dRemain) - max(0, dUsed)
      //   kept = loss < 500
      //
      // 为什么前三版都不行：
      //   第一版 `dUsed < 0 || dRemain >= -0.011` —— 只要 used 在退就判中性，
      //     完全不看余额。九号 11-25 那条（余额真丢 8383）被判成中性。
      //   第二版 `dRemain > dAmount * 0.5`（跌幅占比）—— 七号跌 93%，会被判成
      //     被收回，可性质是 +100 归并；比例这个量与「是否被拿走」无关。
      //   第三版 `dRemain > -500`（只看余额绝对跌幅）—— 重放服务器日志发现：
      //     11-23 六号   amount -100 但 remain -1045.54、used +945.54
      //     11-28 十一号 amount -100 但 remain -3175.64、used +3075.64
      //     余额确实跌了，可跌掉的大头是自己挂机消耗的（used 涨多少 remain
      //     就多跌多少），真被拿走的只有那 100。第三版会报两条假警报。
      //
      // 第四版全部样本落在正确一侧：
      //   九号   -8383 / used 回退    -> loss 8383，报
      //   默认   -16000 / used 不动   -> loss 16000，报
      //   小号   -10300 / used 回退   -> loss 10300，报
      //   默认   -150.5 / used -4849  -> loss 150.5，中性
      //   六号   -1045 / used +945    -> loss 100，中性
      //   十一号 -3175 / used +3075   -> loss 100，中性
      //   12-05 批量 -100 / used 回退 -> loss 0~93，中性
      //
      // 已知取舍：分母缩水而 used>0 时 remain 必须等额下降，数据上与「积分被拿走」
      // 完全同形，拆不开（只能靠 dUsed 是否为负来事后推断）。文案只陈述
      // 「余额少了多少」这个事实，不替上游断言是被撤回还是被调小；低于 500 的
      // 少量真损失会被并进中性叙述 —— 宁可漏报小钱，也不能每天早八点半弹十次假警报。
      const loss = -dRemain - Math.max(0, dUsed)
      const kept = loss < 500
      events.push({
        kind: kept ? 'cap' : 'cut',
        text: kept
          ? `上限调整 ${fmtSigned(dAmount)}（总额 ${seen.amount} → ${credits.amount}，余额只动 ${fmtSigned(dRemain)}，已用量 ${fmtSigned(dUsed)}）`
          : `可用余额减少 ${fmtAbs(loss)}（总额 ${seen.amount} → ${credits.amount}，已用量 ${fmtSigned(dUsed)}；已扣掉自己消耗的 ${fmtAbs(Math.max(0, dUsed))}）`,
        amount: credits.amount,
        remain: credits.remain,
        source: 'local-diff',
      })
    } else if (dAmount >= 1000) {
      events.push({ kind: 'grant', text: `新额度到账 ${fmtSigned(dAmount)}`, amount: credits.amount, remain: credits.remain })
    }
    // 下面两条只在「总额没跌」时才走 —— 那是纯粹的日常消耗 / 周期重置。
    // 总额跌了的情况下上面 cap/cut 已经把「余额动多少、已用量动多少」说全了，
    // 再补一条是同一件事说两遍；而且旧写法用 fmtSigned 会输出
    // 「余额一次降了 -8383.25」，句子里「降了」和负号互相抵消。
    if (dAmount > -1 && dRemain <= -500) {
      events.push({ kind: 'spend', text: `余额一次降了 ${fmtAbs(dRemain)}（大额消耗）`, amount: credits.amount, remain: credits.remain })
    }
    if (dAmount > -1 && dUsed < 0) {
      // 2026-12-11 修：这里一直用 fmtSigned，而 dUsed < 0 是这条分支的入口条件，
      // 于是永远拼出「已用量回退 -100」——「回退」和负号互相抵消，
      // 读起来像涨了 100。上面 spend 那条改 fmtAbs 时漏了这一处，
      // 真机渲染实测把它抓出来了（额度变化：已用量回退 -100）。
      events.push({ kind: 'reset', text: `已用量回退 ${fmtAbs(dUsed)}（周期重置或被回收）`, amount: credits.amount, remain: credits.remain })
    }
  }

  // 写回：seen 永远更新，events 累积（带时间）
  const all = (state.quotaEvents && state.quotaEvents[key]) || []
  const stamped = events.map((e) => Object.assign({}, e, { at: now.at }))
  const nextState = Object.assign({}, state, {
    quotaSeen: Object.assign({}, state.quotaSeen, { [key]: now }),
    quotaEvents: Object.assign({}, state.quotaEvents, {
      [key]: stamped.concat(all).slice(0, QUOTA_EVENT_MAX),
    }),
  })
  writeState(nextState)
  return stamped
}

// ---------- 新活动发现 ----------
//
// 2026-11-22 加。起因是「这次可领的一笔没领到」那个疑问：卡片上只有
// 「全部活动 7 笔（可领 0 笔）」，看不出「上游新放了 3 笔我没见过的」，
// 也没法回答「是不是又冒出一个新活动」。
//
// 做法照 trackQuotaChanges：按账号存一份「见过的 campaignId」，每次观测
// 比差集。只记 id，不存标题金额 —— 那些每次都能从同一份响应里重新解析。
//
// 一个刻意的决定：**第一次见到某个号时不报「新增」**。新装的机器、新加的
// 账号，第一次观测必然「全部都是没见过的」，那时候报「新增 7 笔」纯属噪音，
// 而且很容易被当成「真的多了 7 个活动」。所以第一次只记基线、回空数组。
const ACTIVITY_SEEN_MAX = 200

function trackActivityChanges(accountKey, activities) {
  if (!Array.isArray(activities) || activities.length === 0) return []
  const state = readState() || { day: localDay() }
  const key = accountKey || 'default'
  const seen = state.activitySeen && Array.isArray(state.activitySeen[key])
    ? state.activitySeen[key]
    : null

  const idOf = (a) => {
    if (!a) return ''
    const id = a.campaignId
    if (id === undefined || id === null || id === '') return ''
    return String(id)
  }

  const fresh = []
  if (seen) {
    const known = new Set(seen)
    activities.forEach((a) => {
      const id = idOf(a)
      if (!id || known.has(id)) return
      known.add(id)
      fresh.push({
        campaignId: id,
        type: String(a.type || ''),
        title: String(a.title || ''),
        amount: typeof a.amount === 'number' ? a.amount : null,
        claimable: a.claimable === true,
      })
    })
  }

  // 写回：本次看到的排前面，再补上以前见过但这次没返回的（活动下线了也要留着，
  // 否则下线再上线会被误报成「新增」）。只留最近 ACTIVITY_SEEN_MAX 个 id。
  const current = activities.map(idOf).filter(Boolean)
  const merged = current.concat(seen ? seen.filter((id) => current.indexOf(id) === -1) : [])
  const nextState = Object.assign({}, state, {
    activitySeen: Object.assign({}, state.activitySeen, {
      [key]: merged.slice(0, ACTIVITY_SEEN_MAX),
    }),
  })
  writeState(nextState)
  return fresh
}

function fmtSigned(n) {
  const v = Math.round(Number(n) * 100) / 100
  return (v > 0 ? '+' : '') + v
}

// 去掉小数的尾巴：8383.25 保留两位，4000 就写 4000 而不是 4000.00。
// 只给「降了 X」「少了 X」这类句子里接绝对值用，避免「降了 -X」的双重否定。
function fmtAbs(n) {
  return Math.abs(Math.round(Number(n) * 100) / 100)
}

// 读某账号最近的异动记录（给 /status 与卡片用）。
function recentQuotaEvents(accountKey, limit) {
  const state = readState()
  if (!state || !state.quotaEvents) return []
  const key = accountKey || 'default'
  const list = state.quotaEvents[key] || []
  return list.slice(0, typeof limit === 'number' ? limit : 5)
}

// ---------- 孤儿槽位（A4，2026-11-21 加） ----------
//
// 什么叫孤儿：state 文件里 quotaSeen / quotaEvents 留着某个 AK 指纹的槽，
// 但凭据文件里已经没有这个 AK 了（删过号 / 换过号 / 手填错一次）。
//
// 症状安静得过分：它不报错、不影响任何读数，只在两处露出尾巴 ——
//   · 卡片上「额度变化」会突然冒出一条很早以前某个号的撤回记录；
//   · 状态文件只增不减，翻记录时分不清哪条是现在的号。
//
// 判据只用一件事：quotaSeen 的 key 集合 减去 当前账号的 accountKeyOf 集合。
// 孤儿 = 差集。这里不猜「这个指纹大概是哪个号」—— hash 不可逆，猜就是编。
//
// 读不出账号时返回空数组而不是「全部是孤儿」：凭据文件临时坏掉的那一轮，
// 真返回全量会让面板上浮现「清理」按钮，一点就把所有号的记录都清干净了。
// 判不了就闭嘴，这是这张卡一贯的降级原则。
//
// 两个可选入参（2026-11-22 加，都只是「省一次重复读」，不改变任何判据）：
//   preloaded      —— /status 主流程已经 loadAccounts() 过一遍，再读一次是白读；
//   stateOverride  —— pruneOrphanSlots 要用它自己刚算出来的 nextState 判断剩余量，
//                     不能回头读文件（那时文件还没落盘）。
// 两个参数都为 null 时行为与改造前逐字一致。
function findOrphanSlots(preloaded, stateOverride) {
  const state = stateOverride || readState()
  if (!state || !state.quotaSeen) return []
  const all = preloaded && !preloaded.error && preloaded.accounts ? preloaded : loadAccounts()
  if (!all || all.error || !all.accounts) return []
  const live = new Set()
  for (const a of all.accounts) live.add(accountKeyOf(a))
  const out = []
  for (const key of Object.keys(state.quotaSeen)) {
    if (live.has(key)) continue
    const seen = state.quotaSeen[key] || {}
    const events = (state.quotaEvents && state.quotaEvents[key]) || []
    out.push({
      key,
      amount: typeof seen.amount === 'number' ? seen.amount : null,
      remain: typeof seen.remain === 'number' ? seen.remain : null,
      used: typeof seen.used === 'number' ? seen.used : null,
      at: typeof seen.at === 'number' ? seen.at : null,
      eventCount: events.length,
    })
  }
  // 最近见过的排前面：那个最可能是「刚删掉的号」，也最可能是想清的。
  out.sort((x, y) => (y.at || 0) - (x.at || 0))
  return out
}

// 清掉孤儿槽位。keys 传 null / 空数组 = 清全部孤儿。
//
// 写盘顺序照 writeAccountsFile 那一套：先按本地时间戳备份，再写 .tmp、rename。
// **不能直接调 writeState** —— 它没有备份，写入失败时异常还被吞掉，而这份
// state 里装着全部号的 quotaSeen / baselines / 异动记录，没有任何上游能重建。
//
// 只动 quotaSeen 与 quotaEvents，**不删 baselines**：同一个 AK 哪天被加回来，
// 基线还在，「今天用了多少」就能接着算；删掉反而会从 0 重新起算。
// 留一条死基线只占几十字节，删错一次是一天的读数不对。
function pruneOrphanSlots(keys) {
  const path = statePath()
  if (!path) return { ok: false, error: 'no-state-path' }
  // 先把本批暂存的状态落盘再动手：这个函数自己写文件、自己 rename，
  // 如果批里还压着没 flush 的 quotaSeen，覆盖上去就等于把这一轮算出来的丢了。
  flushStateBatch()
  const state = readStateFile()
  if (!state) return { ok: false, error: 'no-state' }
  const targets = findOrphanSlots(null, state)
  if (targets.length === 0) return { ok: true, removed: [], remaining: 0 }
  const wanted = Array.isArray(keys) && keys.length > 0 ? new Set(keys) : null
  const hit = targets.filter((t) => !wanted || wanted.has(t.key))
  if (hit.length === 0) return { ok: false, error: 'no-matching-slot' }

  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const ts = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    + `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  const bak = `${path}.bak-before-prune-${ts}`
  let raw
  try {
    raw = readFileSync(path)
  } catch (error) {
    return { ok: false, error: 'backup-failed', message: String(error && error.message) }
  }
  try {
    writeFileSync(bak, raw, { mode: 0o600 })
  } catch (error) {
    return { ok: false, error: 'backup-failed', message: String(error && error.message) }
  }

  const seen = Object.assign({}, state.quotaSeen)
  const events = Object.assign({}, state.quotaEvents)
  // obs 也要清（2026-11-29 补）。
  //
  // obs 是 observedUsage 用来做跨天对账的「上一次观测现场」，同样按 AK 指纹存。
  // 换密钥那一刻指纹就变了，旧指纹那条 obs 会一直留着：不报错、不显示、也没人清。
  // 它本身不会算错数（新指纹有自己的 obs），但留着就是一坨对不上任何账号的死数据，
  // 而且 findOrphanSlots 只看 quotaSeen，根本发现不了它。
  const obs = state.obs && typeof state.obs === 'object' ? Object.assign({}, state.obs) : null
  // 基线/分段/上限按设计**不删**（同一个 AK 加回来还要接着算），这里只跟着清 obs。
  const removed = []
  for (const t of hit) {
    removed.push(t.key)
    delete seen[t.key]
    delete events[t.key]
    if (obs) delete obs[t.key]
  }
  const nextState = Object.assign({}, state, { quotaSeen: seen, quotaEvents: events })
  if (obs) nextState.obs = obs
  const tmp = `${path}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(nextState, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, path)
  } catch (error) {
    return { ok: false, error: 'write-failed', message: String(error && error.message) }
  }
  return { ok: true, removed, remaining: findOrphanSlots(null, nextState).length, backup: bak }
}

// 「今天用了多少」的记账器。
//
// 2026-11-27 重写。起因是一个把数字越刷越大的 bug：旧代码每次 /status 都写
// `carry[key] = usedToday`（累计总量），而 usedToday 又是拿 carry 加上「相对基线
// 的增量」算出来的 —— 基线没动、carry 每轮被加一遍增量，于是每刷新一次就多出
// 一份「基线到现在的全部增量」。面板 5 分钟自动刷新一次，数字只会涨、永远不落。
//
// 现在的口径（三个量各管一件事，写读都只认这套定义）：
//   baselines[key]  当前这一段的起点 used（标尺）
//   carry[key]      **这一段开始之前**今天已经花掉的量（已经确定的账）
//   usedToday       = carry + （这一段里真实花掉的量）
// 「标尺」会变 —— 额度被砍/恢复、计费周期重置，上游都会直接改写 used。
// 每逢标尺变化就开一段新的：把上一段已经算出来的花费并进 carry，起点换成当前 used。
// 这样「今天用了」在任何时刻都是「今天到现在总共花了多少」，不会因为标尺变化
// 倒退、清零，也不会被重复累加。
//
// 这一段的「真实花掉」怎么定（按优先级，条件不满足就退到下一档）：
//   ① 拿不到 used/remain/amount 的旧值 → 就是 used 相对起点的增量（旧行为）。
//   ② 增量能被「总额同步变多、余额没降」解释 → 不是花费，是标尺被恢复/放大
//      （2026-11-25 九号实测：被砍到 500 后 used 从 0 又跳回 25635，余额却没降），
//      记 0，只把起点对齐到当前 used。
//   ③ 其余 → 增量就是花费。
// ② 的已知代价：同一次观测间隔里「先到账一大笔、又花掉一小笔」会被整段当成
// 标尺变化，少记那一小笔。它只少记、不多记，而且只在「到账 ≥ 花费且余额没降」
// 这个很窄的条件下才发生 —— 比把额度恢复算成 25635 的花费要好。
//
// 兜底：一段里的花费**不可能超过**这个号今天见过的最大总额（dayCap）。
// 超了就是算错了，不返回那个数（usedToday=null + untrusted=true，前端显示「—」），
// 并把起点重置为当前 used、carry 清零。旧代码拿「当前余额」当上限，那个判据
// 本身是错的：今天花掉的钱早就从余额里扣走了，花得多恰恰意味着余额小，
// 越正常的花费越容易被它误杀。
//
// 能力边界（诚实写在前面）：
//   · 基线是「当天**第一次观测**到的 used」。DSH 没开着的那段（比如凌晨到早上
//     第一次刷新之间）花掉多少，上游没有按自然日统计的字段，无从得知，不计入。
//   · state 里没有这个号的上次观测（新装 / 清过 state / 旧格式）时，carry 从 0 起。
//
// state 里每个号多存四个数（只存数字，不含密钥）：
//   lastUsed[key]        上一次观测到的 used（标尺回退时用来算「上一段花了多少」）
//   segRemain/segAmount  当前这一段起点时的余额/总额（判据 ② 用）
//   dayCap[key]          今天见过的最大总额（兜底校验的分母）
// usageVersion 用来识别旧代码写下的 carry：旧值是「被重复累加污染过的累计量」，
// 不能当新口径的 carry 继承，升级后第一次观测一律从 0 重新起算。
const USAGE_VERSION = 2

// 给定当前周期已用量，返回
//   { usedToday, baselineUsed, day, reset, first?, carried?, realigned?, untrusted?, rejected? }
//
// accountKey 用于区分账号（传 null 时退化成一个共享的 'default' 槽）。
// remain / amount 可不传（老调用点）：拿不到就退到「只用 used 的差值」。
// initialCarry（可选）：当天第一次看到这个号时，今天已经花掉的部分 —— 由 observedUsage
// 按「上次观测 → 这次观测」之间跨天的差值算出来。不传就是 0（当天从 0 起算）。
function dailyUsage(used, accountKey, remain, amount, initialCarry) {
  if (used === null || used === undefined || !Number.isFinite(used)) {
    return { usedToday: null, baselineUsed: null, day: null, reset: false }
  }
  const day = localDay()
  const key = accountKey || 'default'
  const state = readState()
  const sameDay = !!(state && state.day === day)
  const toNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  const r2 = (v) => Math.round(v * 100) / 100
  const remainNum = toNum(remain)
  const amountNum = toNum(amount)

  // 「今天」这一天的账。跨天时这些按号存的 map 整体作废（它们表达的只是今天）。
  // **但 quotaSeen / quotaEvents / activitySeen 不作废** —— 那是跨天的历史记录，
  // 每条自带时间戳。旧代码在这里写成 `{}` 整份重建，等于每天第一次刷新就把
  // 额度异动的历史全清掉，「回看什么时候被撤过额度」只能看到当天的。
  const live = sameDay ? state : {}
  const mapOf = (name) => {
    const m = live[name]
    return m && typeof m === 'object' && !Array.isArray(m) ? m : {}
  }
  const pick = (name) => {
    const v = mapOf(name)[key]
    return typeof v === 'number' ? v : null
  }

  // 取这个号自己的基线。旧格式（只有一个 baselineUsed）当成任何号的基线 ——
  // 升级那一刻不会让读数突然变成 0（下一次写入就会转成新格式）。
  let base = sameDay ? pick('baselines') : null
  if (sameDay && base === null && typeof state.baselineUsed === 'number') base = state.baselineUsed
  const legacy = sameDay && state.usageVersion !== USAGE_VERSION
  // 旧代码写的 carry 是重复累加过的累计量，不继承。
  const carry = sameDay && !legacy && pick('carry') !== null ? pick('carry') : 0
  const lastUsed = sameDay && !legacy ? pick('lastUsed') : null
  const segRemain = sameDay && !legacy ? pick('segRemain') : null
  const segAmount = sameDay && !legacy ? pick('segAmount') : null
  const capSeen = sameDay ? pick('dayCap') : null

  // 今天见过的最大总额：只认上游给的 amount。**不**拿 used+remain 凑 ——
  // 凑出来的「总额」本身是待验证的量（算错的现场恰恰是 used 虚高），
  // 拿它当分母等于没有兜底。拿不到 amount（老调用点）时 dayCap 可能为 null，
  // 那就跳过校验，不因为缺一个字段把功能砍掉。
  let dayCap = capSeen
  if (amountNum !== null) dayCap = Math.max(dayCap === null ? amountNum : dayCap, amountNum)
  if (dayCap !== null && dayCap <= 0) dayCap = null

  // 一次把这一个号的账写全。nextCarry 是「这一段开始之前已花的量」，不是总量。
  const commit = (nextBase, nextCarry) => {
    writeState(
      Object.assign({}, state || {}, {
        day,
        usageVersion: USAGE_VERSION,
        baselines: Object.assign({}, mapOf('baselines'), { [key]: nextBase }),
        carry: Object.assign({}, mapOf('carry'), { [key]: nextCarry }),
        lastUsed: Object.assign({}, mapOf('lastUsed'), { [key]: used }),
        segRemain: Object.assign({}, mapOf('segRemain'), { [key]: remainNum }),
        segAmount: Object.assign({}, mapOf('segAmount'), { [key]: amountNum }),
        dayCap: Object.assign({}, mapOf('dayCap'), { [key]: dayCap }),
      }),
    )
  }

  // ① 当天第一次看到这个号 / 跨天 → 以当前 used 为起点，今天从 0 起算。
  if (base === null) {
    const start = typeof initialCarry === 'number' && Number.isFinite(initialCarry) && initialCarry > 0 ? r2(initialCarry) : 0
    commit(used, start)
    return { usedToday: start, baselineUsed: used, day, reset: true, first: true, carried: start }
  }

  // ② 标尺回退（used < base）：额度被砍、被回收、周期重置。
  //    上一段在回退前一刻的花费 = 上次观测的 used − 起点used，把它并进 carry。
  if (used < base) {
    const seg = lastUsed !== null && lastUsed >= base ? r2(lastUsed - base) : 0
    const total = r2(carry + seg)
    commit(used, total)
    return { usedToday: total, baselineUsed: used, day, reset: true, carried: carry }
  }

  // ③ 正常：used 只增不减，算这一段的花费。
  const dUsed = r2(used - base)
  let counted = dUsed
  if (segRemain !== null && segAmount !== null && remainNum !== null && amountNum !== null) {
    const amountGrew = amountNum - segAmount
    const remainDropped = segRemain - remainNum
    // 总额涨得不少于 used 的增量、且余额基本没降 → used 的增长是总额带来的，不是花费。
    // 0.011 是分以下的浮点余量。
    if (dUsed > 0 && amountGrew >= dUsed - 0.011 && remainDropped <= 0.011) {
      // 判据一旦成立，这一段的 used 差值就整个作废（它反映的是总额变化，不是花费）。
      // 必须在这里把起点对齐到当前 used，否则之后的真实花费还会继续被这个
      // 「总额涨得比 used 多」的条件吞掉。
      commit(used, carry)
      return { usedToday: r2(carry), baselineUsed: used, day, reset: true, realigned: true }
    }
  }

  // 兜底：一段里的花费不可能超过今天见过的最大总额。
  if (dayCap !== null && counted > dayCap + 0.011) {
    commit(used, 0)
    return {
      usedToday: null,
      baselineUsed: used,
      day,
      reset: true,
      untrusted: true,
      // 把算错的那个值带出来，便于面板/日志说明「原本算出多少、为什么不可信」。
      rejected: r2(carry + counted),
    }
  }

  const total = r2(carry + counted)
  // 起点不动、carry 不动 —— 这一行就是旧 bug 的反面：总量绝不写回 carry。
  commit(base, carry)
  return { usedToday: total, baselineUsed: base, day, reset: false }
}

// ---------- 观测层：跨天补账 + 按天记积分消耗 ----------
//
// dailyUsage 只在「被调用」的时候看一眼 used。面板 5 分钟刷一次，夜里没人看就不刷 ——
// 于是「昨晚最后一次刷新 → 今早第一次刷新」之间的消耗，昨天没记（那天已经结束了）、
// 今天也没记（今天的基线就是今早第一次看到的 used）。这段消耗就凭空丢了。
//
// 这里在 dailyUsage 外面包一层：
//   · state.obs[key] = { day, used, amount, usedToday, at } —— 每个号**上一次**观测的现场，
//     跨天不作废（它就是用来跨天对账的）。
//   · 上次观测在昨天或更早、总额没变、used 涨了 gap → 这段 gap 是真实消耗，按 token 账本
//     分回去：今天这个号没跑过 token → 全算昨天的；昨天没跑过 → 全算今天的；
//     两天都跑过 → 按 token 比例分（标 estimated）。
//   · 分给今天的那部分作为 initialCarry 交给 dailyUsage（今天第一次观测时从它起算）；
//     分给昨天的那部分直接补进账本那一天的积分账。
//   · 每次观测都把「这个号今天累计花了多少」写进账本（recordCreditSpend，取较大者）。
//
// 账本（usage-ledger.js）只存指纹，不存 AK；账本写失败不影响读数。
const creditLedgerApi = {
  tokensFor: (day, key) => {
    try {
      return ledgerTokensFor(getLedger(), day, key)
    } catch {
      return 0
    }
  },
  record: (row) => {
    try {
      recordCreditSpend(row)
    } catch {
      // 账本是旁路：写不进去只影响「按天看」，不影响今天的读数。
    }
  },
}

function observedUsage(credits, accountKey, api) {
  const A = api || creditLedgerApi
  const used = credits ? credits.used : null
  if (used === null || used === undefined || !Number.isFinite(used)) {
    return dailyUsage(null, accountKey)
  }
  const key = accountKey || 'default'
  const r2 = (v) => Math.round(v * 100) / 100
  const today = localDay()
  const state = readState()
  const obsMap = state && state.obs && typeof state.obs === 'object' ? state.obs : {}
  const prev = obsMap[key]
  const amount = typeof credits.amount === 'number' && Number.isFinite(credits.amount) ? credits.amount : null

  let carry = 0
  let back = null // { day, amount, estimated }：记到之前那一天（或更早）的部分
  if (
    prev &&
    typeof prev.day === 'string' &&
    prev.day < today &&
    typeof prev.used === 'number' &&
    Number.isFinite(prev.used) &&
    prev.amount === amount
  ) {
    const gap = r2(used - prev.used)
    if (gap > 0.011) {
      const tPrev = A.tokensFor(prev.day, key)
      const tToday = A.tokensFor(today, key)
      if (tToday <= 0) {
        back = { day: prev.day, amount: gap, estimated: false }
      } else if (tPrev <= 0) {
        carry = gap
      } else {
        carry = r2((gap * tToday) / (tPrev + tToday))
        back = { day: prev.day, amount: r2(gap - carry), estimated: true }
      }
    }
  }

  const usage = dailyUsage(used, key, credits.remain, amount, carry)
  if (back && back.amount > 0.011) {
    A.record({ accountKey: key, day: back.day, add: back.amount, estimated: back.estimated })
  }
  if (typeof usage.usedToday === 'number' && Number.isFinite(usage.usedToday)) {
    A.record({ accountKey: key, day: today, usedToday: usage.usedToday })
  }

  const latest = readState() || {}
  writeState(
    Object.assign({}, latest, {
      obs: Object.assign({}, latest.obs && typeof latest.obs === 'object' ? latest.obs : {}, {
        [key]: { day: today, used, amount, usedToday: usage.usedToday, at: Date.now() },
      }),
    }),
  )
  return usage
}

// ---------- SDK-HMAC-SHA256 签名 ----------
//
// 华为云的规范要求（踩过的坑都标在后面）：
//   - canonical URI **要带尾斜杠**，且不带 query
//   - canonical query 按 key 字典序，且做 RFC3986 编码
//   - 被签名的头固定为 host / x-sdk-date / x-sdk-content-sha256
//     （非 GET 再加 content-type）；SignedHeaders 必须是它们的字典序
//   - 纯 AK/SK 不能带 x-security-token（临时凭据才带，带空的必然验签失败）
//
// **2026-11-17 补充实测**：STS 临时凭据（AK 形如 HSTA…）必须带
// `X-Security-Token`，不带会回 401「the access key HSTA… is not found」——
// 那不是「密钥错」，是「临时 AK 少了配套 token」。
// 实测两种放法都通（token 参与签名 / 只放请求头），这里选**只放请求头**：
// 签名逻辑一行不用动，少一个会出错的地方。
//   - Agent-Type / X-Language 这两个头**必须在签名之后追加**，
//     一旦进了 SignedHeaders 就会回 401 APIG.0301
function sha256hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

// 在签好的头之上追加那两个「不能进签名」的头，以及 STS token。
//
// 三个 head 函数的公共收尾：Agent-Type / X-Language 是签完之后才能加的
// （进了 SignedHeaders 就 401 APIG.0301）；X-Security-Token 同理，
// 而且只有 STS 临时凭据才带 —— 纯 AK/SK 带一个空串必失败，所以只在
// credential.securityToken 非空时才加。
function applyExtraHeaders(headers, credential) {
  headers['Agent-Type'] = 'PromptCenter'
  headers['X-Language'] = 'zh-cn'
  const token = credential && (credential.securityToken || credential.securitytoken)
  if (typeof token === 'string' && token.length > 0) {
    headers['X-Security-Token'] = token
  }
  return headers
}// signRequest 从 adapter.js 导入 —— 签名算法只留一份实现。
//
// 原来这里有一份 37 行的逐字副本（2026-12-10 核对：两处 diff 为空）。
// 两份实现的危险不在于「多写一遍」，而在于「改一处忘另一处」：
// 签名算法一旦不一致，路由与适配器发出的请求会有一个被网关拒，
// 而报错只显示「签名错误」，看不出是哪一份算错了。

// 一次签名调用。返回 {ok, status, text, json}，不抛。
//
// 换域规则：只在**传输层**失败（连不上 / DNS 解析不出 / 超时 / 连接被重置）
// 时换备用域重打一次。上游真回话了（任何 HTTP 状态码）就照它的，
// 换域名重发一个「400 已被拒绝的领取」只会在服务端多记一次请求。
async function callUpstream(method, pathWithQuery, bodyObj, credential) {
  const bases = [SNAP_BASE, ...SNAP_BASE_FALLBACKS]
  let last = null
  for (let i = 0; i < bases.length; i += 1) {
    last = await callUpstreamOn(bases[i], method, pathWithQuery, bodyObj, credential)
    if (last.status !== 0) return last
    if (i + 1 < bases.length) {
      // 只记域名，不记 path 以外的东西（path 里有 campaignId，不敏感）。
      // 这条日志是给排障用的：出现它说明主域当次不可达。
      // eslint-disable-next-line no-console
      console.warn(`[dsh-codearts-board] ${bases[i]} 不可达（${last.error}），换备用域重试`)
    }
  }
  return last
}

async function callUpstreamOn(base, method, pathWithQuery, bodyObj, credential) {
  const url = base + pathWithQuery
  const body = bodyObj ? Buffer.from(JSON.stringify(bodyObj)) : Buffer.alloc(0)
  let headers
  try {
    headers = signRequest(method, url, body, credential.ak, credential.sk)
  } catch (error) {
    return { ok: false, error: 'sign-failed', message: String(error && error.message) }
  }
  // 必须签完再加，见函数头注释。
  applyExtraHeaders(headers, credential)
  try {
    const response = await httpsFetch(url, {
      method,
      headers,
      body: bodyObj ? body : undefined,
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    })
    const text = await response.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      // 上游回的不是 JSON（APIG 的网关错误就是这种），保留文本给调用方。
    }
    return { ok: true, status: response.status, text, json }
  } catch (error) {
    // 保留具体错误码（2026-12-06 加）：原来一律是 'upstream-unreachable'，
    // 卡片上只能看到「连不上」，分不清是 DNS 挂了、超时、还是被拒。
    const errorCode = (error && typeof error.code === 'string' && error.code.length > 0)
      ? error.code
      : ((error && error.name) || 'UNREACHABLE')
    return {
      ok: false,
      status: 0,
      error: 'upstream-unreachable',
      errorCode,
      message: String(error && error.message),
    }
  }
}

// ---------- 解析 ----------

// 积分总额只认 usageTotalPackageCredit 的 remain，**不累加**三个分类
// （basic / onDemand / bonus 是它的子集，加了会翻倍）。
function parseCredits(json) {
  const metrics = (json && json.metrics) || []
  const total = metrics.find((m) => m && m.name === 'usageTotalPackageCredit')
  const pick = (m, key) => {
    const v = m && m[key]
    const n = typeof v === 'number' ? v : Number(v)
    return Number.isFinite(n) ? n : null
  }
  if (!total) return null
  const remain = pick(total, 'package_credit_remain')
  const used = pick(total, 'package_credit_used')
  const amount = pick(total, 'package_credit_amount')
  const expiring = pick(total, 'package_credit_expiring_amount')
  // 分类明细只是展示用，缺失不影响总额。
  const breakdown = []
  for (const item of metrics) {
    if (!item || typeof item.name !== 'string') continue
    if (!item.name.endsWith('PackageCredit')) continue
    if (item.name === 'usageTotalPackageCredit') continue
    const r = pick(item, 'package_credit_remain')
    if (r === null || r <= 0) continue
    breakdown.push({ name: item.name, remain: r })
  }
  return {
    remain,
    used,
    amount,
    expiring: expiring,
    breakdown,
    startDate: json.start_date || null,
    endDate: json.end_date || null,
    packageName: (json.package && (json.package.package_name_cn || json.package.package_name_en)) || null,
    isCreditPackage: Boolean(json.package && json.package.is_credit_package),
    isTokenPackage: Boolean(json.package && json.package.is_token_package),
    // 套餐标识与状态：spec_code 形如 codearts.agent.individual.trial，
    // 状态 normal / expired 之类。到期前卡片要说清「几天后到期」，
    // 否则额度包一断，人只会看到一串「连不上」。
    specCode: (json.package && json.package.spec_code) || null,
    packageStatus: (json.package && json.package.status) || null,
    packageUrl: (json.package && json.package.package_url) || null,
    // features 里每一项都是「这个套餐给不给某个通道」。实测 Trial 的
    // PromptCenter 是 enable:false —— 也就是说体验版不带 PromptCenter，
    // 用户在这条通道上的失败不是 key 的问题。原样带出来，不自己解读。
    features: Array.isArray(json.package && json.package.features)
      ? json.package.features
          .filter((f) => f && typeof f.name === 'string')
          .map((f) => ({ name: f.name, enable: f.enable === true }))
      : [],
  }
}

// delivery 是 {code,message,data:{items}} 信封；拿不到就回空列表。
function parseActivities(json) {
  const items = (json && json.data && json.data.items) || []
  const activities = []
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object') continue
    const campaignId = item.campaignId
    if (campaignId === undefined || campaignId === null) continue
    // displayConfig 是上游塞在字符串字段里的 JSON，跳转地址与按钮文案都在里面。
    // 只取我们需要的那两个键，解析失败就当没有 —— 上游改格式不能让整张卡废掉。
    let jumpUrl = null
    try {
      const dc = JSON.parse(item.displayConfig || 'null')
      if (dc && typeof dc.jumpUrl === 'string' && dc.jumpUrl.startsWith('https://')) jumpUrl = dc.jumpUrl
    } catch {
      jumpUrl = null
    }
    // displayConfig 里没有跳转地址时，从描述正文的 markdown 链接里捡一个（2026-11-29）。
    //
    // 为什么需要：实测 campaignId=58「提交作品抽取咖啡券」的 displayConfig 不带 jumpUrl，
    // 唯一的入口写在 description 里 —— `[实名认证](https://...)`、`[活动详情](https://...)`。
    // 卡片照原来的逻辑渲染，这一条就只有一行文字、点不动，而它恰恰是「需要你本人去
    // 活动页操作」的那种，没链接等于没线索。
    //
    // 只捡 https:// 的绝对地址，且只在 displayConfig 没给的时候兜底（上游明确给了
    // jumpUrl 就以它为准，别用描述里的杂链接覆盖掉正经入口）。
    // 优先级：活动详情/详情/参赛/报名 这类字样排前面 —— 那才是「去参与」的门。
    let descUrl = null
    if (!jumpUrl && typeof item.description === 'string') {
      const found = []
      const re = /\[([^\]]*)\]\((https:\/\/[^)\s]+)\)/g
      let m = re.exec(item.description)
      while (m !== null) {
        found.push({ text: String(m[1] || ''), url: String(m[2] || '') })
        m = re.exec(item.description)
      }
      const KEY = /活动详情|详情|参赛|报名|参与|去参加/
      const pick = found.find((x) => KEY.test(x.text)) || found[0]
      if (pick && pick.url) descUrl = pick.url
    }
    activities.push({
      campaignId,
      type: String(item.type || ''),
      title: String(item.title || ''),
      amount: typeof item.benefitAmount === 'number' ? item.benefitAmount : 0,
      claimable: item.claimable === true,
      status: item.status === null || item.status === undefined ? null : String(item.status),
      pendingCount: typeof item.pendingCount === 'number' ? item.pendingCount : 0,
      description: typeof item.description === 'string' ? item.description : '',
      jumpUrl,
      // 描述正文里捡到的链接：只在 jumpUrl 为空时有值，前端拿它当「去参与」的门。
      descUrl,
      startTime: (item.extra && item.extra.startTime) || null,
      endTime: (item.extra && item.extra.endTime) || null,
    })
  }
  return activities
}

// 学生类活动的只读摘要。
//
// 为什么不自动领：STUDENT_CERTIFIED 由 `student.certified` 事件触发，服务端对
// 直接 claim 回 40001「该活动类型需要先通过触发接口激活，无法直接领取」
// （RECON §3.9 实测，CodeArts2API 也据此在代码里硬排除 INVITE_USER /
// STUDENT_CERTIFIED 并用单测锁死）。所以这里只报状态，领不领由人自己点。
//
// 我们只挑 STUDENT_CERTIFIED，不碰 INVITE_USER —— 邀请类显示出来只有坏处。
function summarizeStudentCampaigns(activities, slim) {
  // slim=true 给「账号区每一行」用（2026-11-24 加）。
  //
  // 起因：10 个号时 /status 有 20.7KB，其中 studentCampaigns 每个号占 567B，
  // 合计约 3.4KB（16%）。而账号行只用到 alreadyClaimed / amount / title 三个字段 ——
  // description（长文案）、jumpUrl、endTime、campaignId、status 全都白传。
  //
  // 不能整体删：顶层的 data.studentCampaigns（选定号那份）要用完整字段画
  // 学生福利那一段（description 原文 + 到期日 + 跳转链接）。所以分两种形状。
  //
  // 这不是「省流量」的洁癖 —— 这份 payload 每 5 分钟自动刷新一次，
  // 10 个号时白传的 3.4KB 会重复传，而且它进了 React state，每次 setState 都要
  // 遍历一遍做 diff。
  const list = activities
    .filter((a) => a.type === 'STUDENT_CERTIFIED')
    .map((a) => {
      const claimed = CLAIMED_STATUSES.has(String(a.status || ''))
      if (slim) {
        // 2026-12-10：slim 从三个字段加到四个 —— 多带一个 claimable。
        //
        // 起因（实测 2026-12-10）：15 个号里 14 个的学生认证没做，上游回
        // status=null + claimable=false。顶层那份是三分支措辞（已领 / 未领 / 可领），
        // 账号行只有 alreadyClaimed 一个布尔，于是把「未领但还没资格领」一律写成
        // 「各 4000 未领」—— 读起来像「去点一下就能领」，实际去点只有 40001。
        //
        // 只多这一个布尔（账号行要的就是「能不能领」），其余字段照旧不传。
        return { title: a.title, amount: a.amount, alreadyClaimed: claimed, claimable: a.claimable === true }
      }
      return {
        campaignId: a.campaignId,
        title: a.title,
        amount: a.amount,
        // claimable 必须带出去：前端靠它区分「可领」与「未领但还不能领」。
        // 小号两笔 status 是 null、claimable 是 false（学生认证没完成），
        // 只看 alreadyClaimed 会把这两笔说成「可领 5000/4000」，措辞是错的。
        claimable: a.claimable === true,
        status: a.status,
        alreadyClaimed: claimed,
        description: a.description,
        jumpUrl: a.jumpUrl,
        endTime: a.endTime,
      }
    })
  if (list.length === 0) return null
  // 未领的排前面（更需要人注意），同级按金额降序。
  list.sort((x, y) => (x.alreadyClaimed === y.alreadyClaimed ? y.amount - x.amount : x.alreadyClaimed ? 1 : -1))
  return list
}

// 已领过的三种终态。CLAIMED/CONFIRMED/CONSUMED 都意味着「今天已经领到了」。
const CLAIMED_STATUSES = new Set(['CLAIMED', 'CONFIRMED', 'CONSUMED'])

// 领取响应到底算不算「领到了」。
//
// 2026-11-27 实测：网关会回 HTTP 200 + 空 body（八成是登录态/会话过期，网关不报错、
// 直接空回）。旧代码 `claim.json || {}` 一兜，业务码 undefined 被当成「没被拒」，
// data 兜成 {}，于是报「已签 +1000」—— 服务端根本没发。空响应必须判失败。
// 判据：200 + 业务码为 0（或缺省）+ data 是个对象（里面有 id / credit）。
function isClaimSuccess(status, json) {
  if (status !== 200 || !json || typeof json !== 'object' || Array.isArray(json)) return false
  if (json.code !== undefined && json.code !== 0) return false
  const d = json.data
  return Boolean(d && typeof d === 'object' && !Array.isArray(d))
}

// 卡在 CLAIMED 的活动：领到了、但没人 confirm，积分停在「待确认」不入账。
// 只认**恰好**是 CLAIMED 的；CONFIRMED / CONSUMED 已经走完，不用碰。
function stuckClaimedActivities(items) {
  const out = []
  for (const a of Array.isArray(items) ? items : []) {
    if (!a || typeof a !== 'object') continue
    if (String(a.status || '') !== 'CLAIMED') continue
    if (a.campaignId === undefined || a.campaignId === null) continue
    out.push(a)
  }
  return out
}

// 给卡住的活动补发 confirm。每个活动每个号**每天最多补一次**（state.confirmTried），
// 成败都算用过 —— confirm 是幂等的，但没必要每趟签到都打一遍网关。
// 结果只写进 extra / 返回值，任何失败都不改签到主结果。
async function confirmStuckClaims(items, credential, accountKey, extra) {
  const stuck = stuckClaimedActivities(items)
  if (stuck.length === 0) return []
  const day = localDay()
  const state = readState() || {}
  const byAcct = state.confirmTried && typeof state.confirmTried === 'object' ? state.confirmTried : {}
  const mine = byAcct[accountKey] && typeof byAcct[accountKey] === 'object' ? byAcct[accountKey] : {}
  const done = []
  for (const a of stuck) {
    const id = String(a.campaignId)
    if (mine[id] === day) continue
    mine[id] = day
    const label = `补确认 ${a.title || a.campaignId}(${a.campaignId})`
    try {
      const r = await callUpstream('POST', PATH_CONFIRM, { campaignId: a.campaignId }, credential)
      const ok = Boolean(r.ok && r.status === 200 && r.json && r.json.code === 0)
      done.push({ campaignId: a.campaignId, ok })
      if (extra && !ok) {
        const why = !r.ok ? r.error || 'request-failed' : !r.json ? '空响应' : `code=${r.json.code} HTTP ${r.status}`
        extra.push(`${label} 失败：${why}`)
      } else if (extra) {
        extra.push(`${label} 成功`)
      }
    } catch (e) {
      done.push({ campaignId: a.campaignId, ok: false })
      if (extra) extra.push(`${label} 异常：${e && e.message ? e.message : e}`)
    }
  }
  writeState(Object.assign({}, state, { confirmTried: Object.assign({}, byAcct, { [accountKey]: mine }) }))
  return done
}

// 挑「今天真正该领的那一个」USER_LOGIN 活动。
//
// 原来这里是 `activities.find(a => a.type === 'USER_LOGIN')` —— 取列表第一个。
// 上游是按 campaignId 倒序返回的，2026-11-17 实测顺序：
//   42（Skill创新赛报名礼 2000）→ 40（每日签到礼 1000）→ 34（每日签到 100）
// 于是 42 永远排第一、永远命中，40 和 34 即使 claimable 也看不见、也领不到。
// 实证：2026-11-15 那天 Python 那一路连领了两笔（09:12 +1000 是 40、09:20 +100 是 34），
// 而插件这一路只认 42。Python 侧 2026-11-14 已经按同一套优先级修过
// （codearts_checkin.py 的 find_daily_checkin），插件侧没跟 —— 这里补齐。
//
// 优先级（不再看列表顺序）：
//   1. claimable === true     真能领
//   2. 尚未领取               还没领但此刻不可领（活动未开）
//   3. 已领取                 全领过了，返回它只为把「今天签过」说清楚
// 同级里取 benefitAmount 大的（同样能领时，1000 比 100 值钱）。
// 挑「今天该领的那一个」USER_LOGIN 活动。
//
// 这段判据修过两次，两次都是同一个根因：**上游没有字段区分「一次性」与「每日」**。
//   2026-11-14：原来「第一个 USER_LOGIN 就 return」，而列表里有 42（报名礼，
//               已 CONFIRMED）排在 40（每日签到）前面 → 永远命中 42。
//   2026-11-18：改成按 claimable 优先 + 金额降序后，**全不可领时**又按金额
//               选中 42（2000 > 1000）。42 的 CONFIRMED 表示「一次性领过」，
//               跟今天签没签毫无关系 —— 于是卡片永远显示「今天已签」，
//               而 40（今天真能领的 1000）被跳过。
//
// 现在的排序键（严格按这个顺序，不再看列表顺序）：
//   ① claimable === true        —— 真能领，永远第一
//   ② 是不是「每日」类活动      —— 标题或描述里带「每日」，它才代表「今天签没签」
//   ③ 未领取（非终态）
//   ④ 金额大的优先
//
// 第 ② 条只能靠文案。这不是理想做法，但上游的 extra.triggerMode /
// triggerEvent 在「报名礼」与「每日签到礼」上**完全相同**（都是
// MANUAL_CLAIM + user.login），拿不到结构化判据。所以：
//   · 文案匹配不出来时（两条都不含「每日」），退回按金额挑 —— 与改造前一致；
//   · 真正的领取出错也不会因此丢分：claimable 的那些会被**全部**领掉
//     （见 checkinRemaining），不需要靠「选中哪一个」来保证不漏。
const DAILY_HINT = /每日|每天|daily|Daily/
function looksDaily(a) {
  const text = `${a.title || ''} ${a.description || ''}`
  return DAILY_HINT.test(text)
}

function findDailyCheckin(activities) {
  const candidates = activities.filter((a) => a.type === 'USER_LOGIN')
  if (candidates.length === 0) return null
  const rank = (a) => {
    const claimed = CLAIMED_STATUSES.has(String(a.status || ''))
    const tier = a.claimable ? 0 : claimed ? 2 : 1
    const daily = looksDaily(a) ? 0 : 1
    return [tier, daily, -(typeof a.amount === 'number' ? a.amount : 0)]
  }
  candidates.sort((x, y) => {
    const [tx, dx, ax] = rank(x)
    const [ty, dy, ay] = rank(y)
    return tx - ty || dx - dy || ax - ay
  })
  return candidates[0]
}

// ---------- 路由 ----------

// 注册 LLM provider 的结果，给 /probe 报告用（排障时一眼看出接没接上）。
let providerState = { registered: false, reason: 'not-attempted', models: 0 }
// 2026-10-27 晚：适配器实例存一份，/models 路由要用它的 fetchCatalog()
// 抓全量目录（含倍率与网关新发现的模型）。注册失败时为 null。
let adapterRef = null

// attachments 服务接没接上，同样给 /probe 用 —— 视觉模型的读图能力全靠它，
// 断了的时候用户只会看到模型说「我看不到这张图片」，不如让 /probe 直接说清。
let attachmentsState = { available: false, reason: 'not-probed' }

// inject(['llm']) 拿到的作用域。路由闭包只 inject 了 webServer，从它身上取
// ctx.llm 永远是 undefined，所以把作用域存下来给 /e2e 用。
let llmScope = null

// 注册 LLM provider。失败只记日志——模型接不上不该让卡片跟着废掉。
//
// 用 registerAdapter 而不是 registerConfigurableProviders：后者是「配置项驱动」
// 的目录注册，要配合 settings 命名空间；前者直接给出 provider 路由 + 适配器，
// 少一层依赖（profile 是 autoInstallPeers:false，插件只能 import schemastery）。
function registerCodeArtsProvider(ctx, logger) {
  let llm = null
  try {
    llm = ctx.llm ?? (typeof ctx.get === 'function' ? ctx.get('llm') : null)
  } catch (error) {
    logger.warn('[dsh-codearts-board] 读取 llm 服务失败: ' + (error && error.message ? error.message : error))
  }
  if (!llm || typeof llm.registerAdapter !== 'function') {
    providerState = { registered: false, reason: 'no-llm-service', models: 0 }
    logger.warn('[dsh-codearts-board] 宿主没有 llm 服务，CodeArts 模型不可选（卡片仍可用）')
    return null
  }
  try {
    // attachments 是**软取**：视觉模型靠它把 ImageAttachmentRef 解成字节，
    // 取不到就只是读不了图（projectMessages 会换成占位文字），不该让整个
    // provider 注册失败。所以放在 deps 里做成惰性函数，每次现取。
    const resolveAttachments = () => {
      try {
        const service = (typeof ctx.get === 'function' ? ctx.get('attachments') : null) ?? ctx.attachments ?? null
        if (service && typeof service.readImageRequest === 'function') {
          attachmentsState = { available: true, reason: 'ok' }
          return service
        }
        attachmentsState = {
          available: false,
          reason: service === null || service === void 0 ? 'no-attachments-service' : 'no-readImageRequest',
        }
        return null
      } catch (error) {
        attachmentsState = {
          available: false,
          reason: 'get-failed: ' + (error && error.message ? error.message : error),
        }
        logger.warn('[dsh-codearts-board] 读取 attachments 服务失败: ' + (error && error.message ? error.message : error))
        return null
      }
    }
    const adapter = createCodeArtsAdapter({ loadCredential, loadAccounts, logger, resolveAttachments })
    adapterRef = adapter
    // 把上一进程实测到的「最坏低估比值」接回来（2026-12-07 加）。
    //
    // 为什么放在这儿：worstRatio 是进程内累计的，DSH 一重启就归零，系数随即从
    // 实测的 1.27 掉回下限 1.2 —— 那点公差是拿真实请求换来的，不该白丢。
    //
    // 为什么热加载也走得到这儿：apply() 在每次加载/热重载时都会重跑，这条
    // 恢复路径搭在 apply 里，所以热加载之后不用等第一次真实请求就已经生效。
    // 只有比值往上抬（见 adapter 里 restoreWorstRatio 的三条规矩），
    // 所以热加载反复跑也不会把当前进程新采到的更坏值抹掉。
    try {
      const persisted = (readState() || {}).budgetObservation || {}
      const restoredRatio = persisted.worstRatio
      if (restoredRatio !== undefined && restoredRatio !== null && restoredRatio !== 0) {
        const restored = adapter.restoreWorstRatio(restoredRatio)
        if (restored.accepted) {
          logger.info(
            `[dsh-codearts-board] 已恢复落盘的最坏估算比值 ${restored.worstRatio.toFixed(4)}` +
              '（系数随之上抬，输入闸门更保守一档）',
          )
        } else if (restored.reason !== 'not-better') {
          logger.warn(
            `[dsh-codearts-board] 落盘的 worstRatio=${restoredRatio} 未采用：${restored.reason}`,
          )
        }
      }
      // 证明过的下界先接回来 —— 它是衰减的硬地板，必须比样本更早到位。
      const restoredFloor = adapter.restoreProvenFloor(persisted.provenFloor)
      if (restoredFloor.accepted) {
        logger.info(
          `[dsh-codearts-board] 已恢复上游证明过的下界 ${restoredFloor.provenFloor.toFixed(4)}` +
            "（衰减不会把它削掉）",
        )
      }
      // 样本一起接回来（2026-12-09 加）。顺序放在 worstRatio 之后：
      // 先把值接回来，再把撑起它的样本接回来，两者才是同一个状态。
      const restoredSamples = adapter.restoreSamples(persisted.samples)
      if (restoredSamples.accepted) {
        logger.info(
          `[dsh-codearts-board] 已恢复 ${restoredSamples.count} 条自校准样本` +
            '（分段放宽重启后不用重新攒样本）',
        )
      }
    } catch (error) {
      // 恢复失败不影响注册：退回下限 1.2 是安全的，只是少了一点实测公差。
      logger.warn('[dsh-codearts-board] 恢复 worstRatio 失败: ' + (error && error.message ? error.message : error))
    }
    // 装配时先探一次，让 /probe 在还没有人发图之前就能报出读图能力。
    // 服务可能比 provider 晚挂载，所以这里探失败不算问题 —— 每轮请求都会再探。
    resolveAttachments()
    const handle = llm.registerAdapter([CODEARTS_PROVIDER], adapter)
    providerState = { registered: true, reason: 'ok', models: 0 }
    // listModels 是异步的，这里不 await——注册已经成功，目录什么时候来都行。
    Promise.resolve()
      .then(() => llm.listModels(CODEARTS_PROVIDER))
      .then((models) => {
        providerState = { registered: true, reason: 'ok', models: Array.isArray(models) ? models.length : 0 }
      })
      .catch((error) => {
        providerState = {
          registered: true,
          reason: 'list-models-failed: ' + (error && error.message ? error.message : error),
          models: 0,
        }
      })
    logger.info?.(
      `[dsh-codearts-board] CodeArts provider 已注册: "${CODEARTS_PROVIDER}"（模型目录从网关实时拉取）`,
    )
    return handle
  } catch (error) {
    // DUPLICATE_ADAPTER 是正常现象（别的实例或旧 fiber 已注册），不当故障。
    const code = error && error.code ? String(error.code) : ''
    if (code === 'DUPLICATE_ADAPTER') {
      providerState = { registered: true, reason: 'already-registered', models: 0 }
      logger.info?.('[dsh-codearts-board] CodeArts provider 已被注册，跳过')
      return null
    }
    providerState = {
      registered: false,
      reason: 'register-failed: ' + (error && error.message ? error.message : error),
      models: 0,
    }
    logger.warn(
      '[dsh-codearts-board] CodeArts provider 注册失败: ' +
        (error && error.message ? error.message : error),
    )
    return null
  }
}

export function apply(ctx) {
  const logger = {
    info: (message) => console.log(message),
    warn: (message) => console.warn(message),
    error: (message) => console.error(message),
  }

  // 预热 IDE 登录态里的凭据。
  //
  // 读 IDE 会话是异步的（首次要过一遍 DPAPI，约 300ms），而 loadAccounts /
  // loadCredential 是同步的、被 4 个地方用着。这里先异步读一次放进模块级缓存，
  // 之后同步读取都能用上，路由与适配器的签名都不用改。
  //
  // 失败不影响任何事：读不到就退回用户自己配的长期 AK/SK（= 改造前的行为）。
  if (ideAvailable()) {
    warmIdeCredential()
      .then(() => {
        const c = currentIdeCredential()
        if (c) {
          logger.info(
            `[dsh-codearts-board] 已接入 IDE 登录态：${c.name || 'IDE 登录号'}（临时凭据${
              c.expiresAt ? '，至 ' + new Date(c.expiresAt).toLocaleString() : ''
            }）`,
          )
        } else {
          logger.info('[dsh-codearts-board] 检测到 IDE 登录态，但没读到可用凭据（可能快过期或未登录）')
        }
      })
      .catch(() => {})
  }

  // 先接模型：卡片和 provider 互不依赖，哪个失败都不影响另一个。
  //
  // 必须用 ctx.inject 等 llm 服务，不能直接调：apply() 执行时插件的同级服务
  // 可能还没挂载（实测 reload-probe 报 reason=no-llm-service）。ctx.inject 会
  // 等服务出现再跑回调，服务换代时自动重跑；registerAdapter 的 disposer 挂在
  // 这个子 fiber 上，服务走了就释放，不留悬空路由。
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['llm'], (scope) => {
        llmScope = scope
        registerCodeArtsProvider(scope, logger)
      })
    } else {
      llmScope = ctx
      registerCodeArtsProvider(ctx, logger)
    }
  } catch (error) {
    providerState = {
      registered: false,
      reason: 'inject-failed: ' + (error && error.message ? error.message : error),
      models: 0,
    }
    logger.warn(
      '[dsh-codearts-board] 等待 llm 服务失败: ' + (error && error.message ? error.message : error),
    )
  }

  // —— 预算闸门 / 504 观测落盘（2026-11-20 加）——
  //
  // 为什么要有这一段：adapter.js 只 import 了 readFileSync/existsSync，**没有写盘能力**；
  // inputBudgetStats 全在内存里，DSH 一重启或插件热重载换代就清零。结果是
  // 「先攒够 504 样本、再按模型定软上限」这条路永远攒不够 —— 2026-11-19 观察了一整天，
  // last504Estimate 始终是 null，样本数恒为 0（真实撞的那次在 HTTP 层，原来的写入点
  // 只覆盖流内错误 chunk，已补上；但补完仍然只在内存里）。
  //
  // 做法：每 60 秒看一次最新观测，**只有真的变了才写盘**。不动就不碰文件，
  // 免得每分钟重写 state 把别的模块的额度异动记录搅进来。
  // 写盘必须 readState() → Object.assign → writeState()：state 文件是多模块共用的，
  // 直接写一个新对象会把 baselines / quotaEvents 整份冲掉（2026-11-18 踩过一次）。
  const BUDGET_OBSERVE_INTERVAL_MS = 60 * 1000
  let lastBudgetObserveKey = ''
  // 这一轮算不算「思考异常」（2026-11-23 加，配合 persistBudgetObservation 的钉住逻辑）。
  //
  // 判据只有两条，都是实测出来的、能说清为什么：
  //   ① 思考字数 ≥ 800 —— 实测正常轮 60–400 字，超过 800 基本就是「想得比说得多」。
  //      定 800 而不是 500：实测 400 多字是家常便饭，卡太严会天天报警、最后没人看。
  //   ② 正文 0 字且思考 > 0 —— 这是最坏的一种：积分花了、你一个字没看到。
  //      实测 mt=800 那轮就是思考 1977 字、正文 0 字、finish=length。
  // 另外死循环被止损也算异常（那是明确故障）。
  //
  // 判据写在一处，前端 turnNote 的染色用的是同一套阈值 —— 两边不一致会让人看到
  // 「面板染红了，但这行说正常」这种自相矛盾的提示。
  const TURN_ABNORMAL_REASONING_CHARS = 800
  function isAbnormalTurn(turn) {
    if (!turn || typeof turn !== 'object') return false
    if (turn.reasoningLoopDetected === true) return true
    // 「慢了但没在思考」同样是值得钉住的异常：它证明这次慢不是思考造成的，
    // 如果只钉「思考太多」，这种轮次会被下一次正常轮覆盖，而它恰恰是
    // 「换个方向排查」的唯一线索。判据由适配器算好（slowWithoutThinking），
    // 这里不重复推导 —— 阈值只写一处。
    if (turn.slowWithoutThinking === true) return true
    const rc = typeof turn.reasoningChars === 'number' ? turn.reasoningChars : 0
    const tc = typeof turn.textChars === 'number' ? turn.textChars : 0
    if (tc === 0 && rc > 0) return true
    if (rc >= TURN_ABNORMAL_REASONING_CHARS) return true
    return false
  }

  const persistBudgetObservation = () => {
    try {
      if (!adapterRef || typeof adapterRef.inputBudgetStats !== 'function') return
      const stats = adapterRef.inputBudgetStats()
      if (!stats) return
      const estimate = stats.last504Estimate || null
      const overDeclared = stats.lastOverDeclared || null
      // 收紧那一次也要进指纹：它是「按声明窗口裁过」的唯一证据，
      // 不带进来的话，只有收紧发生、没有新 504 / 新超自报时它永远不落盘。
      const declaredTrim = stats.lastDeclaredTrim || null
      // 降级记录也要进指纹：降级是静默的，不落盘就等于没发生过。
      const lastDowngrade = stats.lastDowngrade || null
      // 上一轮的思考/正文成本（2026-11-23 加）。也要进指纹 ——
      // 否则「只用了一次、把思考吃光」那轮如果恰好没别的观测变化，就永远不落盘，
      // 而那正是最该被看见的一轮。
      const lastTurn = stats.lastTurn || null
      // 2026-12-07 加：超窗自救与分段放宽。这两件事都是「静默把失败救回来」，
      // 请求照样成功，看板上什么都不会红 —— 不落盘的话重启归零，
      // 下次再出同样的超窗就会以为「这条防线根本没装过」。
      const overshoot = stats.lastOvershootShrink || null
      const bandRelax = stats.lastBandRelax || null
      // 衰减账也进指纹：衰减只改 worstRatio 一个数，别的观测可能全没动，
      // 不带它那一次就永远不落盘 —— 重启后接回来的又是个旧值。
      const decay = stats.lastDecay || null
      // 指纹用「时间戳+阶段+模型」：同一条观测不重复写，新的才落盘。
      // 2026-12-07：worstRatio 也进了指纹。为什么必须进 —— 它是恢复路径唯一的输入，
      // 而它涨起来通常**不伴随**任何别的观测变化（同一轮里 504/超自报/降级/上一轮成本
      // 全都没动，只有比值从 1.2116 挪到 1.2121）。不带它，那一次就永远不落盘，
      // 于是「落盘值」长期落后于「内存值」，重启恢复回来的就是个旧数。
      // 精度取 6 位：比值是 actual/est 相除得来的浮点，原始位数的抖动不算变化。
      const key =
        (estimate ? `${estimate.at}|${estimate.phase || ''}|${estimate.model}` : '') +
        '#' +
        (overDeclared ? `${overDeclared.at}|${overDeclared.model}` : '') +
        '#' +
        (declaredTrim ? `${declaredTrim.at}|${declaredTrim.model}` : '') +
        '#' +
        (lastDowngrade ? `${lastDowngrade.at}|${lastDowngrade.from}|${lastDowngrade.to}` : '') +
        '#' +
        (lastTurn ? `${lastTurn.at}|${lastTurn.model}` : '') +
        '#' +
        (overshoot ? `${overshoot.at}|${overshoot.phase}|${overshoot.model}` : '') +
        '#' +
        (bandRelax ? `${bandRelax.at}|${bandRelax.band}|${bandRelax.model}` : '') +
        '#' +
        (decay ? `${decay.at}|${decay.from}|${decay.to}` : '') +
        '#' +
        (typeof stats.provenFloor === 'number' ? stats.provenFloor.toFixed(6) : '')
        '#' +
        (typeof stats.worstRatio === 'number' ? stats.worstRatio.toFixed(6) : '')
      if (key === '#' || key === lastBudgetObserveKey) return
      const state = readState() || { day: localDay() }
      // 写之前先把「已有的异常轮」取出来 —— budgetObservation 在下面被整体替换，
      // 不带过来的话，每条正常轮都会把上一条钉住的异常记录冲掉。
      // 2026-11-23 实测踩到：26.3 秒 / slowWithoutThinking=true 那轮明明该钉住，
      // 却因为紧接着一条正常轮落盘而消失。异常记录必须比正常记录活得久。
      const prevAbnormal = state.budgetObservation && state.budgetObservation.lastAbnormalTurn
        ? state.budgetObservation.lastAbnormalTurn
        : null
      writeState(
        Object.assign({}, state, {
          budgetObservation: {
            savedAt: new Date().toISOString(),
            last504Estimate: estimate,
            lastOverDeclared: overDeclared,
            // 上一次自动降级（静默换模型）：降了几次、降级前后的模型名。
            downgradeCalls: stats.downgradeCalls || 0,
            lastDowngrade: lastDowngrade,
            calls: stats.calls,
            trimmedCalls: stats.trimmedCalls,
            // 超自报拆成两类落盘：真风险（声明没被实测验证）与误报（声明已被实测推翻）。
            // 只落总数的话，重启后看板分不出这次该不该紧张。
            overDeclaredCalls: stats.overDeclaredCalls,
            overDeclaredRiskyCalls: stats.overDeclaredRiskyCalls,
            overDeclaredBenignCalls: stats.overDeclaredBenignCalls,
            // 按声明/实测值收紧的次数，以及最近一次真的裁掉了东西的记录。
            declaredGateCalls: stats.declaredGateCalls,
            lastDeclaredTrim: declaredTrim,
            worstRatio: stats.worstRatio,
            // 上游证明过的下界（2026-12-09 加）：衰减的硬地板。
            // 不落盘的话，重启后衰减会把这个证据一起忘掉。
            provenFloor: stats.provenFloor || 0,
            // 自校准样本一起落盘（2026-12-09 加）。
            //
            // 为什么必须落：worstRatio 接回来了、撑起它的样本却没了，这是个
            // 自相矛盾的状态 —— 重启之后每段要重新攒够 2 条才敢按段放宽，
            // 而 40 条上限四段均分，短会话段可能好几天攒不够。表现是
            // 「重启后闸门莫名变保守，且看不出为什么」。
            //
            // 成本：40 条 × 4 个字段约 3 KB，可忽略。
            // 只存估算值/真实值/时间/模型，不存任何消息内容。
            samples: Array.isArray(stats.samples)
              ? stats.samples.map((s) => ({
                  at: s && s.at,
                  model: s && s.model,
                  estimated: s && s.estimated,
                  actual: s && s.actual,
                }))
              : [],
            // 衰减账：衰减是放宽行为，跨重启也要能回答「放宽过几次、为什么」。
            decays: stats.decays || 0,
            lastDecay: decay,
            // 上一轮的思考/正文成本快照。重启也留着 ——
            // 「上一轮慢在哪」正是重启之后最想回看的那一条。
            lastTurn: lastTurn,
            // 超窗自救（2026-12-07 加）：上游回 81001 之后我们当场裁小重发了几次、
            // 最近一次是哪条通道、系数从多少抬到多少、裁掉了多少条。
            // 这是「本轮没报错但历史变短了」的唯一解释来源，必须跨重启留着。
            overshootShrinkCalls: stats.overshootShrinkCalls || 0,
            lastOvershootShrink: overshoot,
            // 分段放宽：段内样本够、本段系数更低、真的多留了消息的那一次。
            // 记下来才能回答「这条优化到底救过几次」。
            bandRelaxCalls: stats.bandRelaxCalls || 0,
            lastBandRelax: bandRelax,
            // 异常轮：本轮若是异常就用本轮，否则沿用之前钉住的那一条。
            // 这就是「异常记录不被正常记录冲掉」的实现。
            lastAbnormalTurn: (lastTurn && isAbnormalTurn(lastTurn)) ? lastTurn : prevAbnormal,
          },
        }),
      )
      lastBudgetObserveKey = key
      } catch (error) {
      // 落盘失败不影响主流程，下一轮再试。
    }
  }
  try {
    // 挂在 effect 上：插件禁用 / 热重载时要连定时器一起摘掉，否则会留一个
    // 永远跑着、却指向旧 adapterRef 的幽灵定时器。
    ctx.effect(() => {
      const timer = setInterval(persistBudgetObservation, BUDGET_OBSERVE_INTERVAL_MS)
      // 别让这个定时器拖住宿主退出。
      if (timer && typeof timer.unref === 'function') timer.unref()
      return () => clearInterval(timer)
    })
  } catch (error) {
    console.warn(
      '[dsh-codearts-board] 预算观测定时器启动失败（不影响 DSH 启动）: ' +
        (error && error.message ? error.message : error),
    )
  }

  let webServer = null
  try {
    webServer = ctx.webServer ?? (typeof ctx.get === 'function' ? ctx.get('webServer') : null)
  } catch (error) {
    console.warn('[dsh-codearts-board] webServer 不可用: ' + (error && error.message ? error.message : error))
  }
  if (!webServer || typeof webServer.register !== 'function') {
    console.warn('[dsh-codearts-board] 无 webServer 服务，看板不可用（不注册路由，不影响 DSH 启动）')
    return
  }

  // 路由必须挂在 fiber 的 effect 上：卸载插件（禁用、热重载）时要连路由一起摘掉。
  // 否则旧 handler 会一直占着 (exact, path) 这张表，新 fiber 再注册就是
  // duplicate route，被 safeRegister 吞掉之后对外答话的仍是旧代码——表现为
  // 「改了文件却没有任何变化」。
  const safeRegister = (route, handler) => {
    // 所有路由统一过宿主准入（admissionGate 的注释里有为什么）。
    const gated = admissionGate(ctx, route, handler)
    try {
      ctx.effect(() => webServer.register({ kind: 'exact', path: route, handler: gated }))
    } catch (error) {
      console.warn(
        `[dsh-codearts-board] 路由 ${route} 注册失败（不影响 DSH 启动）: ` +
          (error && error.message ? error.message : error),
      )
    }
  }

  // 把 items 逐个喂给 fn，同时在飞的请求不超过 limit 个。
//
// 为什么手写而不是直接 Promise.all：6 个号时 summarizeAllAccounts 一次要打
// 12 个上游请求（每号 statistics + delivery），/checkin 多号同理。原来并发数
// 等于「号数 × 2」，号越多越容易撞上游限流；而限流的表现不是报错，是某个号
// 莫名查不到 —— 那种「有一号是空的」最难查。
//
// 与 Promise.all 一致的地方：结果按原顺序返回，长度与入参一致。
// 刻意不一致的地方：fn 抛异常时这一格记 null，不拖垮其它格。调用方本来就
// 各自 try/catch，这里再兜一层是防止以后有人补分支时漏写。
async function mapWithConcurrency(items, limit, fn) {
  const list = Array.isArray(items) ? items : []
  if (list.length === 0) return []
  const wanted = typeof limit === 'number' && limit >= 1 ? Math.floor(limit) : 3
  const width = Math.max(1, Math.min(wanted, list.length))
  const out = new Array(list.length)
  let cursor = 0
  const worker = async () => {
    for (;;) {
      const i = cursor
      cursor += 1
      if (i >= list.length) return
      try {
        out[i] = await fn(list[i], i)
      } catch (error) {
        out[i] = null
        console.warn(
          `[dsh-codearts-board] 并发池第 ${i} 项失败（不影响其余）: ` +
            (error && error.message ? error.message : error),
        )
      }
    }
  }
  const runners = []
  for (let k = 0; k < width; k += 1) runners.push(worker())
  await Promise.all(runners)
  return out
}

// 并发上限。3 曾是实测折中：6 个号时，串行约 4.4 秒，全并发约 0.8 秒但偶尔被限流，
// 3 路约 1.6 秒且没再见过限流。
//
// 2026-11-22：用户要求试 6 路（8 个号 = 16 个上游请求）。默认提到 6，
// 同时留一个环境变量口子 —— 想对比 3 路 / 6 路时不用改文件、不用重装：
//   set CODEARTS_FETCH_CONCURRENCY=3   （然后重启 DSH 让插件重载）
// 非法值（NaN / <1 / 空）一律回落到 6，不会把并发池搞成 0 或负数。
const FETCH_CONCURRENCY = (() => {
  const raw = Number(process.env.CODEARTS_FETCH_CONCURRENCY)
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 6
})()

// 把账号列表逐个查一遍，给卡片用。
//
// 每个号一次 GET statistics + 一次 delivery（实测约 0.44 + 0.3 秒/个），
// 所以**并行**打，不串行。单个号失败不影响其他号。
//
// 关键优化：**选定号已经查过了**（/status 主流程查的），不要再查第二遍 ——
// 否则单号用户凭空多等约 0.7 秒。这里用 knownFirst 把它直接复用。
async function summarizeAllAccounts(selected, known) {
  const all = loadAccounts()
  if (all.error || !Array.isArray(all.accounts)) return []
  const selIdx = selected && typeof selected.index === 'number' ? selected.index : 0
  const rows = await mapWithConcurrency(all.accounts, FETCH_CONCURRENCY, async (a, i) => {
    const base = {
      index: i,
      name: a.name,
      akMasked: maskAk(a.ak),
      selected: i === selIdx,
      // removable / temporary 是给前端「删除」按钮用的：
      // IDE 登录来的号（temporary）不在文件里，删不掉它 —— 只能在 IDE 里退出登录。
      temporary: a.temporary === true,
      removable: a.temporary !== true,
      expiresAt: a.expiresAt || null,
    }
    // 选定号：直接用主流程查到的结果，不再打第二次。
    if (i === selIdx && known) {
      return {
        ...base,
        // 2026-11-25：这一支也要瘦身，只留 remain。
        // 上一轮我给「非选定号」那条分支瘦了身，漏了这一支 ——
        // 结果实测 10 个号里只有 1 个（恰好是被选中的那个）还带着全套 14 字段。
        // 两个形状不一致的隐患比省那 600B 更麻烦：前端只要有一处按
        // 「账号行 credits 只有 remain」写了，遇到选定号就会踩坑。
        // 2026-11-27：加回 amount（周期总额）。顶部汇总条要算「合计余额 / 合计总额」，
        // 两个分支都得带 —— 只带 remain 的话前端把每个号都算成「查不到额度」，整条汇总直接不画。
        credits: known.credits ? { remain: known.credits.remain, amount: known.credits.amount } : null,
        // usage 也必须带。上一轮同样漏了这里：选定号的「今天用了」会显示不出来，
        // 而其它号有 —— 这正是注释里说过最容易漏的那类分支。
        usage: known.usage || null,
        quotaEvents: known.quotaEvents || [],
        quotaHistory: known.quotaHistory || [],
        checkin: known.checkin || null,
        // 学生福利：主流程已经算过一份，原样带下来。
        // 忘了这一支的话，选定号在卡片里永远看不到学生活动，而别的号能看到 —— 最容易漏的就是这儿。
        studentCampaigns: known.studentCampaigns || null,
        // 2026-11-22 删掉了这里的 activities：卡片只读顶层 data.activities
        // （那是选定号的），accounts[i].activities 从头到尾没有一个消费者。
        // 五号合计白传约 10.35 KB，占整个 /status 响应的四成二。
        // 新活动发现（2026-11-22）：主流程已经算过一次差集，原样带下来。
        // 这一支忘了带的话，选定号在卡片上永远报不出「新增 N 笔」，而别的号能报。
        activityEvents: known.activityEvents || [],
        error: known.error || '',
      }
    }
    const cred = { ak: a.ak, sk: a.sk, securityToken: a.securityToken, source: all.source }
    // 2026-11-23：两个请求改成**同时发**。
    //
    // 这两次请求互不依赖 —— delivery 的参数里只有 cred，一个字节都不用 statistics
    // 的结果；statistics 只喂 credits 与 quotaEvents。原来是先 await 完 statistics
    // 再 await delivery，纯排队。
    //
    // 实测（2026-11-23，9 个号的真实数据，各 4 次取中位数）：
    //   statistics 528ms、delivery 224ms
    //   单号串行 554ms → 并行 404ms，每次省 150ms（27%）
    // 6 路并发时 9 个号分 3 批，理论省约 0.9 秒（原来一轮 /status 1.4~2.0s）。
    //
    // 并发墙验过：6 个号同时发 12 个请求，总耗时 538ms、非 200 的 0 个。
    // 上游限的是「会话」数（3 个），适配器给所有请求带同一个 session id，
    // 所以 12 个并发只算 1 个会话，不会撞 TM.00001041。
    //
    // 错误处理保持原样：两个 promise 各自 settle（用 allSettled 而非 all），
    // 一个失败不该把另一个已经拿到的数据也丢掉 —— 这点与改造前一致，
    // 原来 delivery 失败时 credits 照样能出。
    const [statsSettled, deliverySettled] = await Promise.allSettled([
      callUpstream('GET', PATH_STATISTICS, null, cred),
      callUpstream('GET', `${PATH_DELIVERY}?channel=${encodeURIComponent(OPS_CHANNEL)}`, null, cred),
    ])
    const stats = statsSettled.status === 'fulfilled'
      ? statsSettled.value
      : { ok: false, status: 0, error: String(statsSettled.reason && statsSettled.reason.message || statsSettled.reason || 'statistics-failed') }
    const delivery = deliverySettled.status === 'fulfilled'
      ? deliverySettled.value
      : { ok: false, status: 0, error: String(deliverySettled.reason && deliverySettled.reason.message || deliverySettled.reason || 'delivery-failed') }
    const credits = stats.ok && stats.status === 200 && stats.json ? parseCredits(stats.json) : null
    // 额度异动追踪：按账号比对总额/余额，只在显著变化时记事件。
    // 与 dailyUsage 用同一个 key（AK 指纹），保证「同一个号」的两次观测能对上。
    let quotaEvents = []
    if (credits) {
      try {
        quotaEvents = trackQuotaChanges(accountKeyOf(cred), credits)
      } catch {
        quotaEvents = []
      }
    }
    let activity = null
    let studentCampaigns = null
    let activities = null
    let activityEvents = []
    if (delivery.ok && delivery.status === 200 && delivery.json) {
      // 同一份响应解析一次，喂给两个消费者：每日签到 + 学生福利。
      // 学生福利这一段是只读展示，脚本不去领（见 summarizeStudentCampaigns 上面的注释）。
      const parsed = parseActivities(delivery.json)
      activity = findDailyCheckin(parsed)
      // slim=true：这一份是给「账号区每一行」的，只需要 title/amount/alreadyClaimed。
      // 顶层那份（主流程 :1898）才需要完整字段画出 description 与跳转链接。
      // 两者分工写在 summarizeStudentCampaigns 的注释里。
      studentCampaigns = summarizeStudentCampaigns(parsed, true)
      // 2026-11-21：三个消费者了 —— 卡片上还要能「展开看全部活动」。
      // 原来这里解析完只留挑选中的那一条，其余全丢掉，用户根本看不到
      // 「这个号还有哪些活动、哪几笔是可领的」。
      activities = parsed
      // 2026-11-22：第四个消费者 —— 「有没有冒出没见过的新活动」。
      // 只记 campaignId 差集，不碰 activities 本身。
      try {
        activityEvents = trackActivityChanges(accountKeyOf(cred), parsed)
      } catch {
        activityEvents = []
      }
    }
    // 每个号的「今天用了」都要算（2026-11-24 修）。
    //
    // 原来只有**选定号**会调 dailyUsage（/status 主流程那次），其余号从不更新基线。
    // 后果（今天实测到的）：
    //   默认号 used 4844.39，而基线还停在 20776.74（那是额度包被砍之前的数字）
    //   → 差值是负的 -15932.35；
    //   五号/六号/七号同样，各差 -3000 多。
    // 也就是说 8 个号里有 4 个的「今天用了」是废数，而且会一直废下去，
    // 因为只有被选中那一次才会刷新基线。
    //
    // 为什么必须在这里算而不是等它被选中：基线是「今天 0 点时的已用量」，
    // 它只能由**当天第一次观测**确定。错过了那个时刻，之后再补算就是错的
    // （用的是几个小时前的值，算出来的并不是「今天用了多少」）。
    //
    // dailyUsage 自己会处理「used < base（周期重置/额度包被砍）」：它把重置前
    // 已经算出的今日消耗带过去（carry），再以当前 used 为新起点 —— 显示的仍是
    // 「今天总共花了多少」，不会因为标尺变化清零（2026-11-27 重写，见函数头注释）。
    let usage = null
    if (credits) {
      try {
        // amount 也要传（2026-11-27）：dailyUsage 用它区分「真花费」和「额度恢复把
        // used 抬回去」，并用它做今天总额的上限兜底。
        usage = observedUsage(credits, accountKeyOf(cred))
      } catch {
        usage = null
      }
    }
    return {
      ...base,
      // 账号行只需要余额一个数（2026-11-25 瘦身）。
      //
      // 实测：accounts[i].credits 原来带全套 14 个字段、612B/号，
      // 10 个号 = 6.1KB，占整个 /status 的 37%。而账号行**只读 remain**
      // —— 用 CDP 把账号行那段源码切出来搜过，`a.credits.X` 只命中 remain。
      // 其余（packageUrl 215B、breakdown、features、specCode…）
      // 全是**顶层**（选定号）那一段套餐明细才用的，账号行一概不读。
      //
      // 为什么不能直接把 credits 换成数字：前端写的是 `a.credits.remain`，
      // 改形状要同时改前端，而前端现在因为资源 404 换不上去（见 inject 那段注释）。
      // 所以保持对象形状、只留一个键 —— 前端零改动。
      //
      // 顶层那份 credits 一个字都不动：套餐明细、续费链接、到期提醒全靠它。
      // 2026-11-27 加回 amount：顶部汇总条按它算合计总额与剩余百分比，只读这一个数。
      // 每号多约 20B；其余 12 个字段（packageUrl、breakdown、features…）照旧不带。
      credits: credits ? { remain: credits.remain, amount: credits.amount } : null,
      // 这个号自己的「今天用了」。字段名与顶层 usage 保持一致，
      // 前端因此可以直接用同一套读法（accounts[i].usage.usedToday）。
      usage,
      // 本次观测到的异动（空数组 = 没变化）；卡片把它画成一行提示。
      quotaEvents,
      // 最近若干条历史异动（含更早的），让用户能回看「什么时候被撤过额度」。
      quotaHistory: recentQuotaEvents(accountKeyOf(cred), 3),
      checkin: activity
        ? {
            campaignId: activity.campaignId,
            amount: activity.amount,
            claimable: activity.claimable,
            status: activity.status,
            alreadyClaimed: CLAIMED_STATUSES.has(String(activity.status || '')),
          }
        : null,
      // 这个号名下的学生福利（未领的排在前面）。
      // null = 这个号没有学生活动 / 请求失败；[] 不会出现（summarizeStudentCampaigns 空就回 null）。
      studentCampaigns,
      // 2026-11-22 删掉了这里的 activities（原来一行 `activities,`）。
      // 前端只读顶层 data.activities，accounts[].activities 零消费者，
      // 五号合计白传约 10.35 KB。parseActivities 本身不能动 ——
      // checkin / studentCampaigns / activityEvents 三个消费者都靠它。
      // 本次观测到的「以前没见过的新活动」（2026-11-22）。空数组 = 没有新的 / 第一次观测。
      activityEvents,
      error: credits
        ? ''
        : (stats.errorCode
            ? `${stats.error}/${stats.errorCode}`
            : (stats.error || `status-${stats.status}`)),
    }
  })
  return rows
}

// ---- 1. 状态：GET /status ----
  safeRegister(`${ROUTE_BASE}/status`, async (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      }
      if (!originTrusted(req)) {
        return sendJson(res, 403, { ok: false, error: 'origin-not-trusted' })
      }
      // 本轮 /status 的所有状态读写合并成一次落盘（见 beginStateBatch 的注释）。
      // 放在这里而不是最顶上：405 / 403 那两条早退不碰 state，没必要开批。
      beginStateBatch()
      // ?fresh=1 → 不看缓存、强制打上游（2026-11-22）。
      //
      // 谁该带它：刷新按钮、以及所有「刚改完状态立刻重拉」的地方（删号/清孤儿/
      // 加号/签到/领奖之后）。不带的：首屏、5 分钟自动刷新 —— 它们吃缓存正好。
      const forceFresh = new URL(req.url, 'http://127.0.0.1').searchParams.get('fresh') === '1'
      // /status 也要用**和适配器同一套**选号逻辑。
      //
      // 2026-11-17 修：原来这里直接 loadCredential()，永远拿第 0 个号。
      // 而适配器 stream() 是按额度挑号的（可能挑第 1 个）。两者不一致的后果：
      // 卡片上「● 表示对话正在用这个号」标错号 —— 用户会以为对话在花第一个号的
      // 额度，其实在花第二个号的。
      //
      // 这里只在「多个号」时才参与选号；单号仍是第 0 个（pickAccountIndex
      // 在没有快照时本来就退回 0，行为与改造前一致）。
      const allAcc = loadAccounts()
      let pickIdx = 0
      if (!allAcc.error && Array.isArray(allAcc.accounts) && allAcc.accounts.length > 1) {
        pickIdx = pickAccountIndex(allAcc.accounts, undefined)
      }
      const credential = loadCredential(pickIdx)
      if (credential.error) {
        return sendJson(res, 200, { ok: false, error: credential.error, path: credential.path || '' })
      }
      // 缓存命中就直接回，**跳过下面全部计算**。
      //
      // 跳过的里面有两处是写副作用：dailyUsage（改日基线）和
      // trackQuotaChanges（写 state.quotaSeen）。这是故意的 —— 同一个观测点
      // 重复记账会把「今天用了多少」算成 0 或者负的。
      // 缓存的 at 保留原始生成时刻，前端「最后取到」显示的是数据真正的新鲜度。
      const cacheKey = accountKeyOf(credential)
      if (!forceFresh) {
        const hit = statusCache.get(cacheKey)
        if (hit && Date.now() - hit.at <= STATUS_CACHE_TTL_MS) {
          // lastCheckin 是「刚才点按钮领了什么」，新鲜度本来就是秒级；
          // 跟整包一起吃 5 分钟缓存会让卡片上的「上次签到」停在旧结果上。
          // 所以缓存命中时也现读一次挂上去（读的是内存或盘上的 state，很便宜）。
          const live = readState() || {}
          return sendJson(res, 200, Object.assign({}, hit.payload, { lastCheckin: live.lastCheckin || null }))
        }
      }
      const stats = await callUpstream('GET', PATH_STATISTICS, null, credential)
      if (!stats.ok) {
        return sendJson(res, 200, { ok: false, error: stats.error, message: stats.message || '' })
      }
      if (stats.status === 401) {
        // 验签被拒最有可能是密钥错 / 已轮换，不是网络问题，单独标出来。
        return sendJson(res, 200, { ok: false, error: 'signature-rejected', status: 401 })
      }
      if (stats.status !== 200 || !stats.json) {
        return sendJson(res, 200, {
          ok: false,
          error: 'upstream-bad-response',
          status: stats.status,
          message: (stats.text || '').slice(0, 200),
        })
      }
      const credits = parseCredits(stats.json)
      // 2026-11-23：delivery 与 dailyUsage/trackQuotaChanges 并行。
      //
      // 这三步互不依赖：delivery 的入参只有 credential，一个字节都不用 credits；
      // 而 dailyUsage（写日基线）与 trackQuotaChanges（写 quotaSeen）都是纯本地
      // 计算 + 状态文件读写，不碰网络。
      //
      // 为什么不把 delivery 提到上面那三条早退之前：那些失败分支会直接 return，
      // 提前发出去等于白打一次上游（还会占一个会话名额）。所以放在校验之后。
      //
      // 实测依据同 summarizeAllAccounts 那段：statistics 中位 528ms、
      // delivery 224ms，串行 554ms → 并行 404ms。这里省的是选定号的那一份，
      // 真正大头在那个函数里（每轮 8 个非选定号）。
      const deliveryPromise = callUpstream(
        'GET',
        `${PATH_DELIVERY}?channel=${encodeURIComponent(OPS_CHANNEL)}`,
        null,
        credential,
      )
      // 「今天用了多少」上游没有这个字段，用日基线做差。跨天自动重置。
      // 基准**按账号存**：多号时每个号的「本周期已用」各不相同，
      // 共用一份基线会让后查的号把先查的号基线覆盖掉（见 readState 的注释）。
      const usage = observedUsage(credits, accountKeyOf(credential))
      // 额度异动追踪（主流程）。选定号的观测只在这里做一次 ——
      // summarizeAllAccounts 的「选定号复用」分支不会重复调用。
      let mainQuotaEvents = []
      if (credits) {
        try {
          mainQuotaEvents = trackQuotaChanges(accountKeyOf(credential), credits)
        } catch {
          mainQuotaEvents = []
        }
      }
      const delivery = await deliveryPromise
      let activity = null
      let studentCampaigns = null
      let activities = null
      let activityEvents = []
      if (delivery.ok && delivery.status === 200 && delivery.json) {
        const parsed = parseActivities(delivery.json)
        activity = findDailyCheckin(parsed)
        // 学生专属福利只读展示：在校大学生每月一笔，需真实学生认证，
        // 脚本不去领（见 summarizeStudentCampaigns 注释）。
        studentCampaigns = summarizeStudentCampaigns(parsed)
        // 全部活动原样带下去（2026-11-21）：卡片用它画「展开看全部活动」，
        // 选定号这一份不从这里传下去的话，多号卡片上只有别的号能展开。
        activities = parsed
        // 2026-11-22：新活动发现。第一次观测只记基线、不报「新增」。
        try {
          activityEvents = trackActivityChanges(accountKeyOf(credential), parsed)
        } catch {
          activityEvents = []
        }
      }
      const payload = {
        ok: true,
        credentialSource: credential.source,
        akMasked: maskAk(credential.ak),
        // 上一次真领的逐号结果（2026-11-28）。卡片画「上次签到」那一行。
        lastCheckin: (readState() || {}).lastCheckin || null,
        credits,
        usage,
        checkin: activity
          ? {
              campaignId: activity.campaignId,
              title: activity.title,
              amount: activity.amount,
              claimable: activity.claimable,
              status: activity.status,
              alreadyClaimed: CLAIMED_STATUSES.has(String(activity.status || '')),
            }
          : null,
        studentCampaigns,
        // 全部活动（2026-11-21），卡片据此画「展开看全部活动」。
        activities,
        // 本次观测到的「以前没见过的新活动」（2026-11-22）。空数组 = 没有新的 / 第一次观测。
        activityEvents,
        checkinError: delivery.ok ? (delivery.status === 200 ? '' : `status-${delivery.status}`) : delivery.error,
        // 多账号：把「除当前号之外」的其他号也逐个查一遍，给卡片用。
        //
        // 为什么放在主响应之外而不是改成数组：主字段（credits/checkin/...）
        // 的形状被卡片和大半代码依赖，直接改成数组会连锁改十几处。
        // 这里**只做附加**，主字段仍是「选定的那个号」，其他号放在
        // accounts 里并列。单账号时 accounts 长度就是 1，前端可据此不画多号区。
        accounts: await summarizeAllAccounts(credential, {
          credits,
          // 选定号的「今天用了」也要传（2026-11-25 补）。
          // 主流程已经算过一次（上面那个 const usage），但没放进 known，
          // 于是「选定号复用」分支里的 known.usage 恒为 undefined ——
          // 结果是**被选中的那个号**在账号行里「今天 —」，
          // 而其它号都有数。这正是这个函数注释里说过的「最容易漏的就是这儿」。
          usage,
          quotaEvents: mainQuotaEvents,
          quotaHistory: recentQuotaEvents(accountKeyOf(credential), 3),
          checkin: activity
            ? {
                campaignId: activity.campaignId,
                amount: activity.amount,
                claimable: activity.claimable,
                status: activity.status,
                alreadyClaimed: CLAIMED_STATUSES.has(String(activity.status || '')),
              }
            : null,
          // 选定号的这一份要显式传下去，否则 summarizeAllAccounts 的短路分支
          // 只能回 null，卡片上「本号有 9000 分没领」这种信息就只剩别的号看得到。
          studentCampaigns,
          // 同理：全部活动也要传，否则选定号展开不了。
          activities,
          // 同理：新活动差集也要传，否则选定号在卡片上报不出「新增 N 笔」。
          activityEvents,
          error: '',
        }),
        accountIndex: typeof credential.index === 'number' ? credential.index : 0,
        accountName: credential.name || '',
        // 顶层也带一份异动（单号时卡片直接读顶层，不用去 accounts 里找）。
        quotaEvents: mainQuotaEvents,
        quotaHistory: recentQuotaEvents(accountKeyOf(credential), 5),
        // A4：state 里留着、凭据里已经没有的槽位。空数组时前端不画。
        // 传 allAcc：上面 :1682 已经读过一遍凭据了，这里再读是白读一次文件。
        orphanSlots: findOrphanSlots(allAcc),
        at: new Date().toISOString(),
      }
      sendJson(res, 200, payload)
      // 发完再存一份给 45 秒内的重复请求用。只缓存**成功**响应 ——
      // 走到这里就说明 stats 200、credits 解析过；失败的三类在上面早退了，
      // 根本到不了这儿。
      //
      // 存同一个对象引用、不深拷贝：payload 之后不再被修改，
      // 引用它省一次 JSON 往返（3~13KB）。
      statusCache.set(cacheKey, { at: Date.now(), payload })
    } catch (error) {
      sendJson(res, 200, { ok: false, error: error && error.message ? error.message : String(error) })
    } finally {
      // 整个请求的状态写入在这里一次性落盘（见 beginStateBatch 的注释）。
      // 必须放 finally：中途抛异常也不能把这次已经算出来的写丢了。
      flushStateBatch()
    }
  })

// 给**一个**凭据签到，返回结果对象（不写 res）。
//
// 这段逻辑是从原来的 /checkin 路由整段搬出来的，行为逐字保持一致 ——
// 包括「不可领就不发请求」的幂等保护、「业务码被拒时回读活动状态」的判据、
// 以及 idempotentKey。搬动只为让多账号能循环调用，不改任何判断。
async function checkinOne(credential) {
  if (!credential || credential.error) {
    return { ok: false, error: (credential && credential.error) || 'credential-unavailable' }
  }
  // 已过期的临时登录态不再发请求（2026-11-28）。
  //
  // 原来要等 401 才知道过期，而 401 有两种截然不同的原因：凭据过期、签名/权限不对。
  // 前者刷新 IDE 缓存有用，后者白刷一次；更糟的是面板上只写「401」，用户分不清
  // 该重新登录还是签名真的坏了。发请求之前先看一眼到期时间，过期的直接报清楚。
  // 留 30 秒余量：请求本身要花时间。
  if (
    credential.temporary === true &&
    typeof credential.expiresAt === 'number' &&
    Number.isFinite(credential.expiresAt) &&
    credential.expiresAt <= Date.now() + 30 * 1000
  ) {
    return {
      ok: false,
      error: 'credential-expired',
      message: '这个号的登录态已过期，没发请求；码道 IDE 里重新登录后会自动恢复',
    }
  }
  const delivery = await callUpstream(
    'GET',
    `${PATH_DELIVERY}?channel=${encodeURIComponent(OPS_CHANNEL)}`,
    null,
    credential,
  )
  if (!delivery.ok) {
    return { ok: false, error: delivery.error, message: delivery.message || '' }
  }
  if (delivery.status === 401) {
    return { ok: false, error: 'signature-rejected', status: 401 }
  }
  if (delivery.status !== 200 || !delivery.json) {
    return {
      ok: false,
      error: 'upstream-bad-response',
      status: delivery.status,
      message: (delivery.text || '').slice(0, 200),
    }
  }
  const items = parseActivities(delivery.json)
  const activity = findDailyCheckin(items)
  if (!activity) {
    return { ok: false, error: 'no-daily-checkin' }
  }
  // 幂等保护：不可领就不发领取请求。否则会重复打网关、可能被判异常。
  if (!activity.claimable) {
    const already = CLAIMED_STATUSES.has(String(activity.status || ''))
    // 顺带把卡在 CLAIMED 的活动补一次 confirm（每活动每天最多一次）。
    // 不补的话它们永远停在 CLAIMED：领取那一步的 confirm 只在响应带 id 时才发，
    // 响应是空的（见 isClaimSuccess）就漏了，之后每次签到又都走这条「已领过」分支。
    const extra = []
    const reconfirmed = await confirmStuckClaims(items, credential, accountKeyOf(credential), extra)
    return {
      ok: true,
      claimed: false,
      reason: already ? 'already-claimed' : 'not-claimable',
      status: activity.status,
      campaignId: activity.campaignId,
      amount: activity.amount,
      reconfirmed,
      extra,
    }
  }
  // idempotentKey：上游 claim 是幂等的（RECON §3.9 复刻的 claimWelfare 签名
  // 就是 {campaignId, idempotentKey, channel}）。带上它，「网络断在中间、
  // 服务端其实已经发了」这种情况不会因为一次重打而变成两次请求两个结果。
  const claim = await callUpstream(
    'POST',
    PATH_CLAIM,
    { campaignId: activity.campaignId, idempotentKey: randomUUID(), channel: OPS_CHANNEL },
    credential,
  )
  if (!claim.ok) {
    return { ok: false, error: claim.error, message: claim.message || '' }
  }
  const claimJson = claim.json || {}
  const claimCode = claimJson.code
  if (claim.status !== 200 || (claimCode !== undefined && claimCode !== 0)) {
    // 业务码被拒时**不猜文案**。40001 在码道上有两种含义（今天已领过 /
    // 该活动需真实事件触发），只能靠回读活动状态分开；猜错会把
    // 「今天没签成」显示成「今天已领」，比报错更糟。
    const reread = await callUpstream(
      'GET',
      `${PATH_DELIVERY}?channel=${encodeURIComponent(OPS_CHANNEL)}`,
      null,
      credential,
    )
    const again =
      reread.ok && reread.status === 200 && reread.json
        ? findDailyCheckin(parseActivities(reread.json))
        : null
    if (again && CLAIMED_STATUSES.has(String(again.status || ''))) {
      return {
        ok: true,
        claimed: false,
        reason: 'already-claimed',
        status: again.status,
        campaignId: again.campaignId,
        code: claimCode,
        message: `服务端回 code=${claimCode}，但活动已变 ${again.status} —— 今天确实已经领过`,
      }
    }
    // 业务码归类，给用户一句能照做的话（2026-11-29 加）。
    //
    // 起因：实测 campaignId=58（CUSTOM「提交作品抽取咖啡券」）在多个号上都是
    // claimable=true，看着像白送的 400 积分 —— 插件原来完全不碰它，用户也从没
    // 看见过这笔。真去试才发现服务端回 42305「同身份证账号已参与抽奖，每个
    // 身份证号仅限一次」：这类抽奖/提交类活动要**本人做完动作**才发奖，接口层面
    // 永远领不到。所以不把它加进自动领取是对的，但报错得说清楚原因，
    // 否则面板上一句「领取失败」会让人以为自己漏了 400 分。
    //
    // 只对已实测过含义的码写解释，其它码原样透传（不猜文案）。
    const CLAIM_CODE_HINTS = {
      42305: '这类活动要你本人先完成动作（抽奖/提交作品）才发奖，接口领不到；到华为云活动页手动参与',
      40001: '需要先完成对应动作（学生认证/报名等）才能领，接口领不到；到活动页按提示操作',
    }
    const hint = claimCode !== undefined && claimCode !== null ? CLAIM_CODE_HINTS[claimCode] : ''
    return {
      ok: false,
      error: 'claim-rejected',
      code: claimCode,
      message: String(claimJson.message || (claim.text || '').slice(0, 200)),
      // hint 单独一个字段：前端画提示时用它，不用去解析 message 文案。
      hint: hint || '',
      needUserAction: Boolean(hint),
    }
  }
  // 200 + 业务码 0 还不够：空 body / data 不是对象 → 判失败，不当「领到了」。
  if (!isClaimSuccess(claim.status, claimJson)) {
    return {
      ok: false,
      error: 'claim-empty-response',
      status: claim.status,
      message: `领取接口返回空响应（HTTP ${claim.status}，body ${(claim.text || '').length} 字节）—— 多半是登录态过期，没领到`,
    }
  }
  const benefit = claimJson.data || {}
  // 领取响应 id 非 null 时补一次 confirm；漏掉积分会停在待确认不入账。
  // confirm 失败不回滚已领结论（积分已进待确认态，报失败会让用户重复点）。
  let confirmed = false
  if (benefit.id !== null && benefit.id !== undefined) {
    const confirm = await callUpstream('POST', PATH_CONFIRM, { campaignId: activity.campaignId }, credential)
    confirmed = Boolean(confirm.ok && confirm.status === 200 && confirm.json && confirm.json.code === 0)
  }
  // 领完主活动，再补领**同一天其他也可领**的 USER_LOGIN 活动。
  //
  // 为什么需要（2026-11-18 查出来的）：`findDailyCheckin` 一次只挑一个，
  // 而「挑哪一个」依赖文案里有没有「每日」—— 上游不给结构化判据，
  // 这个猜法迟早出错。出错就**漏领**：2026-11-15 那天 40（+1000）与
  // 34（+100）同时可领，只领到一个，另一个要等下一趟计划任务。
  //
  // Python 侧早就有 claim_remaining 做这件事，JS 侧一直没有 —— 两条路径
  // 规则不一致。这里补齐，判据与 Python 完全一致：
  //   · 只碰 type === USER_LOGIN 且 claimable === true 的；
  //   · 学生/邀请类一律不碰（服务端要真实事件触发，会回 40001）；
  //   · already 里的是刚领过的，跳过；
  //   · **任何失败都不改主结果**，只记进 extra。
  const extra = []
  let itemsAfter = []
  try {
    const again = await callUpstream(
      'GET',
      `${PATH_DELIVERY}?channel=${encodeURIComponent(OPS_CHANNEL)}`,
      null,
      credential,
    )
    if (again.ok && again.status === 200 && again.json) {
      const items = parseActivities(again.json)
      itemsAfter = items
      for (const a of items) {
        if (a.type !== 'USER_LOGIN') continue
        if (a.claimable !== true) continue
        if (a.campaignId === activity.campaignId) continue
        const c2 = await callUpstream(
          'POST',
          PATH_CLAIM,
          { campaignId: a.campaignId, idempotentKey: randomUUID(), channel: OPS_CHANNEL },
          credential,
        )
        if (!c2.ok) {
          extra.push(`补领 ${a.title || a.campaignId}(${a.campaignId}) 失败：${c2.error || c2.status}`)
          continue
        }
        const j2 = c2.json || {}
        if (j2.code !== undefined && j2.code !== 0) {
          extra.push(`补领 ${a.title || a.campaignId}(${a.campaignId}) 被拒：code=${j2.code}`)
          continue
        }
        // 补领同样只认带 data 对象的响应；空响应不能报成「补领 +N」。
        if (!isClaimSuccess(c2.status, j2)) {
          extra.push(`补领 ${a.title || a.campaignId}(${a.campaignId}) 失败：空响应（HTTP ${c2.status}）`)
          continue
        }
        const b2 = j2.data || {}
        if (b2.id !== null && b2.id !== undefined) {
          await callUpstream('POST', PATH_CONFIRM, { campaignId: a.campaignId }, credential).catch(() => null)
        }
        const got = typeof b2.credit === 'number' ? b2.credit : a.amount
        extra.push(`补领 ${a.title || a.campaignId}(${a.campaignId}) +${got}`)
      }
    }
  } catch (e) {
    extra.push(`补领阶段异常：${e && e.message ? e.message : e}`)
  }
  // 刚领的那笔要是 confirm 没成、停在 CLAIMED，或者以前有卡住的，
  // 用上面补领阶段回读到的列表一并补一次（不再多打一次 GET）。
  try {
    await confirmStuckClaims(itemsAfter, credential, accountKeyOf(credential), extra)
  } catch (e) {
    extra.push(`补确认阶段异常：${e && e.message ? e.message : e}`)
  }

  // 领完立刻回读一次余额，让卡片上的数字是本轮的。
  const stats = await callUpstream('GET', PATH_STATISTICS, null, credential)
  const credits = stats.ok && stats.status === 200 && stats.json ? parseCredits(stats.json) : null
  return {
    ok: true,
    claimed: true,
    campaignId: activity.campaignId,
    credit: typeof benefit.credit === 'number' ? benefit.credit : activity.amount,
    amount: activity.amount,
    confirmed,
    credits,
    usage: observedUsage(credits, accountKeyOf(credential)),
    // 补领结果单独列出来，前端与日志各取所需（不并进 credit，那个是主活动的钱）。
    extra,
    at: new Date().toISOString(),
  }
}

// ---- 2. 一键签到：POST /checkin ----
  //
  // 多账号：`?all=1` 时把所有号都签一遍（用户 2026-11-17 选的交互：
  // 一个按钮领全部）。不传 all 时行为与改造前**完全一致** —— 只签选定的那一个。
  safeRegister(`${ROUTE_BASE}/checkin`, async (req, res) => {
    try {
      if (req.method !== 'POST') {
        return sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      }
      if (!originTrusted(req)) {
        return sendJson(res, 403, { ok: false, error: 'origin-not-trusted' })
      }
      let all = false
      try {
        all = new URL(req.url, 'http://127.0.0.1').searchParams.get('all') === '1'
      } catch {
        all = false
      }
      // 跨进程互斥（见 acquireCheckinLock 的注释）：与计划任务那一路不能同时领。
      // 拿不到就如实说「另一路正在签」，不发请求 —— 这是假失败（没出错、没该领的），
      // 所以 ok:false 但 error 单独一个码，卡片据此画中性提示而不是红字。
      const lock = acquireCheckinLock(all ? 'panel-all' : 'panel-one')
      if (!lock.acquired) {
        return sendJson(res, 200, {
          ok: false,
          error: 'checkin-in-progress',
          busy: true,
          message: checkinBusyMessage(lock),
        })
      }
      let lockReleased = false
      const releaseOnce = () => {
        if (!lockReleased) {
          lockReleased = true
          releaseCheckinLock(lock)
        }
      }
      try {
      if (!all) {
        const credential = loadCredential()
        const one = await checkinOne(credential)
        recordLastCheckin('one', [
          Object.assign({}, one, {
            name: (credential && credential.name) || '',
            akMasked: credential && credential.ak ? maskAk(credential.ak) : '',
          }),
        ])
        return sendJson(res, 200, one)
      }
      // 全部号：并行签。单个号失败不影响其他号 —— 一个号的凭据坏了
      // 不该把别的号今天该领的积分也一起耽误。
      const acc = loadAccounts()
      if (acc.error) {
        releaseOnce()
        return sendJson(res, 200, { ok: false, error: acc.error, path: acc.path || '' })
      }
      const results = await mapWithConcurrency(acc.accounts, FETCH_CONCURRENCY, async (a, i) => {
        // 标了 skip_checkin 的号**一个上游请求都不发**（2026-12-12）。
        //
        // 四个余额 0 的死号（尾号5859 / 3506 / 3047 / 0765）在凭据文件里标了
        // `"skip_checkin": true`，计划任务那一路（codearts_checkin.py）本来就跳过它们。
        // 面板这个按钮原来不认这个标记 —— 用户点一次「全部领取」，四个死号各白跑一趟，
        // 上游回「今天已经签过（CONSUMED）」，0 积分，而按钮还照旧说「N 个号签上」。
        //
        // 判定必须写在 checkinOne **之前**：写在之后等于先打一发再后悔。
        // 口径与 python 侧 bool(it.get("skip_checkin")) 一致，见 isCheckinSkipped。
        //
        // 这一格必须是 ok:true —— 它没出错，只是按标记不参与。写成 ok:false 会被前端
        // 算进「N 个号出错」，把「跳过」和「真失败」搅在一起。
        if (isCheckinSkipped(a)) {
          return {
            ok: true,
            claimed: false,
            reason: 'skipped-by-flag',
            message: '已标记不签到',
            index: i,
            name: a.name,
            akMasked: maskAk(a.ak),
          }
        }
        // 单个号抛异常必须**就地兜住**。
        //
        // 原来这里是 Promise.all，语义是「任一 reject → 整体 reject，其余结果全部丢弃」。
        // checkinOne 内部没有 try/catch（它是从原来那条单号路由整段搬来的，
        // 那条路由靠外层 catch 兜底）。多号并行时这就成了问题：2 个号里
        // 第 2 个因为网络异常抛出，第 1 个已经领到的积分会被一起丢掉，
        // 用户只看到一句「失败」，而实际上有一个号是签成了的。
        // 现在换成 mapWithConcurrency，它自己就把异常记成 null，这层 try/catch
        // 仍然保留 —— 因为它要的不是「null」，是带上 index/name 的结构化失败。
        try {
          const r = await checkinOne({
            ak: a.ak,
            sk: a.sk,
            securityToken: a.securityToken,
            source: acc.source,
            index: i,
            name: a.name,
            // 临时登录态的标记与到期时间要带下去，checkinOne 的过期预检靠它们。
            temporary: a.temporary === true,
            expiresAt: typeof a.expiresAt === 'number' ? a.expiresAt : null,
          })
          return Object.assign({}, r, { index: i, name: a.name, akMasked: maskAk(a.ak) })
        } catch (error) {
          return {
            ok: false,
            error: 'exception',
            message: error && error.message ? error.message : String(error),
            index: i,
            name: a.name,
            akMasked: maskAk(a.ak),
          }
        }
      })
      const claimedCount = results.filter((r) => r && r.claimed === true).length
      const gained = results.reduce((sum, r) => sum + (r && typeof r.credit === 'number' ? r.credit : 0), 0)
      // 2026-12-12：标了不签到的号单独报一个数。total 仍是**全部号**（前端要拿它算
      // 「签上 / 真发了请求」两个分母），所以再给一个 attemptedCount 说清真发了几次。
      const skippedCount = results.filter((r) => r && r.reason === 'skipped-by-flag').length
      recordLastCheckin('all', results)
      releaseOnce()
      sendJson(res, 200, {
        ok: true,
        all: true,
        total: results.length,
        skippedCount,
        attemptedCount: results.length - skippedCount,
        claimedCount,
        gained,
        results,
        at: new Date().toISOString(),
      })
      } finally {
        releaseOnce()
      }
    } catch (error) {
      sendJson(res, 200, { ok: false, error: error && error.message ? error.message : String(error) })
    }
  })

  // ---- 2.5 自检探针：GET /e2e?k=<token>&prompt=...&model=... ----
  // 不直连网关，走宿主自己的 ctx.llm.stream()：这条链能通，才说明 GUI 里
  // 选 codearts 的模型真能对话。返回 chunk 类型摘要与正文，不含凭据信息。
  // 留着它是为了「换完 key 或网关改版之后，不用开 GUI 也能确认链路还在」。
  //
  // ⚠️ 2026-12-09：这条路**必须带 token**，原来它谁都能调。
  //
  // 为什么光有 originTrusted 不够：那一条靠 `Origin` 头判来源，而浏览器发
  // `<img src>` / `<script src>` 这类**不需要读取响应**的请求时根本不带 Origin。
  // 于是任何网页只要写一句 `<img src="http://127.0.0.1:PORT/plugins/.../e2e?prompt=x">`，
  // 就能让这台机器真的发一次上游请求、扣一次积分 —— 攻击者读不到响应，
  // 但「花钱」这个副作用已经发生了。探针本来就该只有本机主人能用。
  //
  // token 在插件启动时生成，只打在启动日志里（不落盘、不进任何响应），
  // 因为它是一次性自检工具，不是给程序长期调用的 API。
  safeRegister(`${ROUTE_BASE}/e2e`, async (req, res) => {
    let llm = null
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      }
      if (!originTrusted(req)) {
        return sendJson(res, 403, { ok: false, error: 'origin-not-trusted' })
      }
      // 用 timingSafeEqual 之外的最简做法即可：这不是长期凭据，
      // 每次启动都换一个，且只存在于本进程内存里。
      const provided = new URL(req.url, 'http://127.0.0.1').searchParams.get('k') || ''
      if (provided !== E2E_TOKEN) {
        return sendJson(res, 403, {
          ok: false,
          error: 'e2e-token-required',
          hint: '这一路会真发一次上游请求并消耗积分，所以要求 ?k=<token>。token 在插件启动日志里（[dsh-codearts-board] e2e 自检 token: ...），每次启动都会变。',
        })
      }
      // 优先用 inject(['llm']) 的作用域；直接问 apply 的那个 ctx 拿不到（只 inject 了 webServer）。
      const scope = llmScope ?? ctx
      llm = scope.llm ?? (typeof scope.get === 'function' ? scope.get('llm') : null)
    } catch (error) {
      llm = null
    }
    if (!llm || typeof llm.stream !== 'function') {
      return sendJson(res, 200, { ok: false, error: 'no-llm-service' })
    }
    const iteratorHolder = { iterator: null }
    try {
      const url = new URL(req.url, 'http://127.0.0.1')
      const prompt = url.searchParams.get('prompt') || '用一句话回答：1+1 等于几？'
      // 默认跟着适配器的默认模型走（2026-10-21 10:17 起是 glm-5.3，此前是 GLM-5.2）。
      const model = url.searchParams.get('model') || 'glm-5.3'
      // maxTokens 传小也没事：适配器对 thinking==='always' 的模型会把它抬到
      // THINKING_MIN_MAX_TOKENS(16000)，否则 glm-5.3 会被思考吃满、返回 0 字正文。
      const maxTokens = Number(url.searchParams.get('maxTokens') || 256)
      // 采样参数自检：网关对 temperature 有硬区间 [0,2]，越界整轮回
      // 001001005.400；max_tokens 带小数同样会被拒。适配器现在会在本地
      // 钳值/取整，这两个参数就是为了在活进程里验证那道钳制真的在跑。
      const temperatureParam = url.searchParams.get('temperature')
      const temperature = temperatureParam === null ? null : Number(temperatureParam)
      const chunkTypes = []
      let text = ''
      let reasoning = ''
      let finish = null
      let usage = null
      const startedAt = Date.now()
      iteratorHolder.iterator = llm
        .stream({
          provider: CODEARTS_PROVIDER,
          model,
          messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
          maxTokens,
          ...(temperature !== null ? { temperature } : {}),
        })
        [Symbol.asyncIterator]()
      for (;;) {
        const step = await iteratorHolder.iterator.next()
        if (step.done) break
        const chunk = step.value
        if (chunkTypes.length < 30) chunkTypes.push(chunk.type)
        if (chunk.type === 'text-delta') text += chunk.text
        else if (chunk.type === 'reasoning-delta') reasoning += chunk.text
        else if (chunk.type === 'usage') usage = chunk.usage
        else if (chunk.type === 'finish') {
          finish = chunk.reason
          break
        }
      }
      sendJson(res, 200, {
        ok: true,
        model,
        ms: Date.now() - startedAt,
        // 把实发参数回显出来：自检时一眼能看出宿主/调用方传了什么、
        // 适配器有没有把它们钳到合法区间，不用猜。
        request: { maxTokens, temperature },
        chunkTypes,
        textChars: text.length,
        text,
        reasoningChars: reasoning.length,
        usage,
        finish,
      })
    } catch (error) {
      sendJson(res, 200, { ok: false, error: error && error.message ? error.message : String(error) })
    } finally {
      const it = iteratorHolder.iterator
      if (it && typeof it.return === 'function') {
        try {
          await it.return()
        } catch (error) {
          void error
        }
      }
    }
  })

  // ---- 3. 凭据探针：GET /probe ----（只回可用性，不回任何密钥片段之外的信息）
  safeRegister(`${ROUTE_BASE}/probe`, async (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      }
      if (!originTrusted(req)) {
        return sendJson(res, 403, { ok: false, error: 'origin-not-trusted' })
      }
      // /probe 是「手动探一次」的入口 —— 顺手重读 IDE 登录态。
      //
      // 语义正好对上：用户在 IDE 里刚登录/刚退出，点「探测」就该看到最新结果，
      // 而不是等 60 秒缓存过期。这也让 invalidate 有了真实的调用点。
      if (ideAvailable()) {
        invalidateIdeCache()
        await warmIdeCredential()
      }
      const credential = loadCredential()
      if (credential.error) {
        return sendJson(res, 200, { ok: false, error: credential.error })
      }
      const stats = await callUpstream('GET', PATH_STATISTICS, null, credential)
      if (!stats.ok) return sendJson(res, 200, { ok: false, error: stats.error })
      sendJson(res, 200, {
        ok: stats.status === 200,
        status: stats.status,
        source: credential.source,
        akMasked: maskAk(credential.ak),
        // provider 接没接上，排障用。
        // models 现算：providerState.models 是注册那一刻的快照，不随开关变，
        // 照抄会让人以为「关了没生效」。
        provider: { ...providerState, models: adapterForTest.activeModels().length },
        // 视觉模型能不能真的读图，全看这一项。
        vision: attachmentsState,
      })
    } catch (error) {
      sendJson(res, 200, { ok: false, error: error && error.message ? error.message : String(error) })
    }
  })

  // ---- 4/5. 模型开关：GET 读 / POST 写（2026-10-27，合并成一个 handler） ----
  // 看当前哪些模型被打开、各自什么状态；POST 写勾选。
  // 名字与路径从 adapter 的 forTest 导出里拿，两边同源，改一处全生效。
  //
  // 为什么合在一个 handler：safeRegister 对同一路径只留第一个注册，
  // GET 和 POST 分开写会导致 POST 打到 GET 的 handler 上被 405 挡回
  // （2026-10-27 实测撞上，故合并）。
// ---- 账号管理：GET /accounts 看列表、POST /accounts 删一个 ----
  //
  // 只做「看」与「删」。新增走双击脚本（要输 AK/SK，不该经过浏览器页面）。
  safeRegister(`${ROUTE_BASE}/accounts`, async (req, res) => {
    try {
      if (!originTrusted(req)) {
        return sendJson(res, 403, { ok: false, error: 'origin-not-trusted' })
      }

      if (req.method === 'GET' || req.method === 'HEAD') {
        const all = loadAccounts()
        if (all.error) {
          return sendJson(res, 200, { ok: false, error: all.error, path: all.path || '' })
        }
        const where = credentialsPath()
        return sendJson(res, 200, {
          ok: true,
          path: where.path || '',
          // removable=false 的条目删不掉：env 来的、IDE 登录来的都不在文件里。
          accounts: all.accounts.map((a) => ({
            index: a.index,
            name: a.name,
            akMasked: maskAk(a.ak),
            temporary: a.temporary === true,
            removable: a.temporary !== true && !where.env,
          })),
        })
      }

      if (req.method !== 'POST') {
        return sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      }

      // 读 body（这个插件没有现成的 body 解析工具，POST 只用在这一个地方）
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (body.length > 64 * 1024) {
          return sendJson(res, 413, { ok: false, error: 'body-too-large' })
        }
      }
      let payload = {}
      try {
        payload = body ? JSON.parse(body) : {}
      } catch {
        return sendJson(res, 200, { ok: false, error: 'body-not-json' })
      }
      // 两种动作走同一个 handler：加号（带 ak/sk）与删号（带 index）。
      const wantAdd = (payload && (payload.action === 'add' || payload.ak !== undefined || payload.sk !== undefined))
      const idx = typeof payload.index === 'number' ? payload.index : null
      if (!wantAdd && idx === null) {
        return sendJson(res, 200, { ok: false, error: 'index-required' })
      }

      const file = readAccountsFile()
      if (file.error === 'env-credentials') {
        return sendJson(res, 200, { ok: false, error: 'env-credentials', message: '凭据来自环境变量，改环境变量而不是文件' })
      }
      if (file.error) {
        return sendJson(res, 200, { ok: false, error: file.error, path: file.path || '' })
      }
      const accounts = normalizeAccounts(file.parsed)

      if (wantAdd) {
        return handleAddAccount(res, file, accounts, payload)
      }

      if (idx < 0 || idx >= accounts.length) {
        return sendJson(res, 200, { ok: false, error: 'index-out-of-range', total: accounts.length })
      }
      // 不能删到 0 个：插件没有号就整块失效（卡片全红、模型不可选）。
      if (accounts.length <= 1) {
        return sendJson(res, 200, {
          ok: false,
          error: 'last-account',
          message: '这是最后一个号，删掉插件就没号可用了',
        })
      }
      const removed = accounts[idx]
      const rest = accounts.filter((_, i) => i !== idx)
      const w = writeAccountsFile(file.path, rest)
      if (!w.ok) {
        return sendJson(res, 200, { ok: false, error: w.error, message: w.message || '' })
      }
      // 删完之后，选中号可能已经移位 —— 前端会重新拉一次 /status，别继续用旧下标。
      // 这里**不清 IDE 凭据缓存**：删的是文件里的号，跟 IDE 那个号没关系；
      // 清掉会让 IDE 号凭空消失一轮，正是前面修过的那个 bug 的形状。
      return sendJson(res, 200, {
        ok: true,
        removed: { name: removed.name, akMasked: maskAk(removed.ak) },
        remaining: rest.length,
        backup: w.backup,
        at: new Date().toISOString(),
      })
    } catch (error) {
      sendJson(res, 200, { ok: false, error: error && error.message ? error.message : String(error) })
    }
  })

// ---- 孤儿槽位：GET /orphans 看、POST /orphans 清 ----
//
// 与 /accounts 同理合并成一个 handler（safeRegister 同路径只留第一个）。
//
// 这里「清」的只是状态文件里的两条记录（quotaSeen / quotaEvents），
// 不动凭据、不动基线。清理前一定先备份成 .bak-before-prune-<本地时间戳>；
// 备份失败就整个不动手 —— 这份 state 没有上游能重建。
safeRegister(`${ROUTE_BASE}/orphans`, async (req, res) => {
  try {
    if (!originTrusted(req)) {
      return sendJson(res, 403, { ok: false, error: 'origin-not-trusted' })
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      const all = loadAccounts()
      // 凭据读不出来时明确报错，别让前端把「不知道」当成「没有孤儿」。
      if (all.error) {
        return sendJson(res, 200, { ok: false, error: all.error, path: all.path || '' })
      }
      return sendJson(res, 200, {
        ok: true,
        path: statePath() || '',
        orphans: findOrphanSlots(),
      })
    }

    if (req.method !== 'POST') {
      return sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
    }

    let body = ''
    for await (const chunk of req) {
      body += chunk
      if (body.length > 64 * 1024) {
        return sendJson(res, 413, { ok: false, error: 'body-too-large' })
      }
    }
    let payload = {}
    try {
      payload = body ? JSON.parse(body) : {}
    } catch {
      return sendJson(res, 200, { ok: false, error: 'body-not-json' })
    }
    // keys 不传 = 清全部孤儿；传了数组就只清这几条。
    const keys = Array.isArray(payload.keys) ? payload.keys.map((k) => String(k)) : null
    const r = pruneOrphanSlots(keys)
    if (!r.ok) {
      return sendJson(res, 200, { ok: false, error: r.error, message: r.message || '' })
    }
    // 账本也要清（2026-11-29 加）。state 里的孤儿清了，账本里同一个指纹
    // 还留着 —— 换密钥那一刻指纹就变了（sha256('baseline:'+ak)），旧指纹
    // 会在 /usage 的「今天按账号」里显示成一个对不上名字的裸指纹，
    // 而且按天/按小时/按模型的汇总里还含它的数。这里把按账号的桶和逐次
    // 明细一起清掉，不动汇总（历史确实发生过，删了总数就少）。
    let ledgerClean = null
    try {
      const all = loadAccounts()
      if (!all.error && Array.isArray(all.accounts)) {
        // 目录里现存的指纹 + 有凭据但今天没出现过的都保留；
        // 只有「连凭据里都没有」的才叫孤儿。
        ledgerClean = removeOrphanAccounts(new Set(all.accounts.map((a) => accountKeyOf(a))))
      }
    } catch {
      ledgerClean = null
    }
    return sendJson(res, 200, {
      ok: true,
      removed: r.removed,
      removedCount: r.removed.length,
      remaining: r.remaining,
      // 账本那边删了哪些指纹、影响几天（null = 没能核对/没动）。
      ledgerRemoved: ledgerClean ? ledgerClean.removed : null,
      ledgerDays: ledgerClean ? ledgerClean.days : null,
      backup: r.backup || '',
      at: new Date().toISOString(),
    })
  } catch (error) {
    sendJson(res, 200, { ok: false, error: error && error.message ? error.message : String(error) })
  }
})


// ---------- 模型探活：真发一个极短请求，判定这个模型能不能用 ----------
//
// 为什么需要（2026-11-18）：/models 会列出网关新发现、本地没实测过的模型，
// 卡片只给它打一个 NEW 标签，title 写「未实测，勾选后可试」。可是：
//   · 有的 discovered 模型其实能直接用（实测 Auto / speed / deepseek-v4-flash
//     / deepseek-v4-pro / openpangu-2.1-pro / glm-5.3-flash 都回 200）；
//   · 有的名字看着像策略档位（Auto / speed），用户不知道勾了会发生什么。
// 把「能试」变成「能验」：点一下，真发一个 max_tokens=4 的请求，
// 按上游回什么来判定，结果缓存下来。
//
// 成本：单个模型约 2 秒、token 极少（max_tokens=4，大约几分积分）。
// 19 个全测要 40 秒 —— 所以**不做批量**，按需点一个测一个。
//
// 结果缓存 10 分钟：上游的模型可用性不会秒变，而 2 秒一次的探测不该被连点。
const PROBE_TTL_MS = 10 * 60 * 1000
const probeCache = new Map() // modelId → { ok, status, message, at }

// 真发一次极短请求。返回 {ok, status, message}。
//
// 判定**只看上游回的 HTTP 状态与业务码**，不猜：
//   200 且流里有内容       → 可用
//   200 但 error_code 非 0 → 不可用（上游用 200 包错误是常态，见 RECON §7）
//   4xx/5xx                → 不可用，带上原文片段
//   传输层失败             → 未知（不是「不可用」，别把网络抖动说成模型坏了）
async function probeModel(credential, modelId) {
  const cached = probeCache.get(modelId)
  if (cached && Date.now() - cached.at < PROBE_TTL_MS) return cached
  // 先占一个本地并发槽位。
  //
  // 2026-11-18 实测踩到的：探活请求原来绕过了本地闸门，直接打上游。
  // 连探 19 个模型时，前几个把 3 个并发会话占满 → 后面 6 个全部回
  // TM.00001041。它们被判成「限流没测出来」（这点是对的），但**原因是我
  // 自己造成的**，等于探活把探活自己堵死。
  // 复用适配器那把闸门（3 个名额）就解决了：探活和真实对话共用名额，
  // 不会再自己撑满自己。
  let slot = null
  try {
    // 最多等 8 秒：探活是用户点一下要立刻看到结果的交互，
    // 不该像真实对话那样排 90 秒。等不到就直接发 —— 万一撞上并发，
    // 上面的 TM.00001041 判据会如实报「限流，这次没测出来」。
    const ac = new AbortController()
    const t = setTimeout(() => ac.abort(), 8000)
    if (typeof t.unref === 'function') t.unref()
    slot = await adapterForTest.acquireStreamSlot(ac.signal)
    clearTimeout(t)
  } catch {
    slot = null // 等不到名额就照旧直发
  }
  try {
    return await probeModelInner(credential, modelId, cached)
  } finally {
    if (slot && slot.endedAt === 0) slot.endedAt = Date.now()
  }
}

async function probeModelInner(credential, modelId, cached) {
  if (cached && Date.now() - cached.at < PROBE_TTL_MS) return cached
  const bases = [SNAP_BASE, ...SNAP_BASE_FALLBACKS]
  const body = Buffer.from(
    JSON.stringify({
      model: modelId,
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      max_tokens: 4,
    }),
  )
  let last = { ok: null, status: 0, message: '所有域名都不可达', at: Date.now() }
  for (const base of bases) {
    const url = base + PATH_CHAT
    let headers
    try {
      headers = signRequest('POST', url, body, credential.ak, credential.sk)
    } catch (e) {
      return { ok: null, status: 0, message: '签名失败：' + (e && e.message), at: Date.now() }
    }
    applyExtraHeaders(headers, credential)
    headers.accept = 'text/event-stream'
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 25000)
    if (typeof timer.unref === 'function') timer.unref()
    let res = null
    try {
      res = await httpsFetch(url, { method: 'POST', headers, body, signal: ac.signal })
    } catch (e) {
      clearTimeout(timer)
      last = { ok: null, status: 0, message: '传输层失败（' + (e && e.message) + '）', at: Date.now() }
      continue // 换下一个域名
    }
    clearTimeout(timer)
    const text = await res.text().catch(() => '')
    if (res.status !== 200) {
      // 上游用 200 包业务错也常见，但 4xx/5xx 就是真拒
      let hint = text.slice(0, 160)
      try {
        const j = JSON.parse(text)
        hint = `${j.error_code || ''} ${j.error_msg || ''}`.trim() || hint
      } catch {
        // 不是 JSON 就用原文片段
      }
      // 429 / 并发已满同样不是「模型不可用」（理由见下面 200 分支的注释）
      const transient = res.status === 429 || /TM\.00001041|并发会话/i.test(hint)
      const out = {
        ok: transient ? null : false,
        status: res.status,
        transient,
        message: transient
          ? `并发会话已满（同一账号同时只有 3 个，约 60 秒回收），这次没测出来 —— 不是这个模型不可用。等一分钟再点一次。`
          : hint || 'HTTP ' + res.status,
        at: Date.now(),
      }
      if (!transient) probeCache.set(modelId, out)
      return out
    }
    // 200：**必须逐行看 SSE 里的 error_code**。
    const sse = text || ''
    //
    // 2026-11-18 实测踩到的坑：上游对「不存在的模型」也回 HTTP 200，
    // 错误塞在流里，形如
    //   data:{"text":"[DONE]","error_code":"TM.000010051",
    //         "error_msg":"您当前无权调用该模型，请联系企业管理员开通。"}
    // 我第一版的正则只认数字开头的 code（`[1-9]`），而这里是 `TM.` 开头，
    // 于是「虚构的模型名」被判成「可用」—— 探活完全失效，比不探还糟。
    //
    // 现在的判据：
    //   ① 扫每一行 data: 里的 JSON，只要出现 error_code 且不是 0/0000 → 不可用；
    //   ② 必须有至少一个**带 delta/content 的** data 块，才算真的出了一点内容；
    //   ③ 只有 [DONE] 而没有内容块 → 也不可用（上游常常就是这么表达失败的）。
    const errorHit = sse.match(/"error_code"\s*:\s*"([^"]*)"/)
    if (errorHit) {
      const code = String(errorHit[1]).trim()
      const msgHit = sse.match(/"error_msg"\s*:\s*"([^"]*)"/)
      const msg = (msgHit ? msgHit[1] : '').trim()
      const notOk = code !== '' && code !== '0' && code !== '0000'
      if (notOk) {
        // 并发已满**不是**「这个模型不可用」—— 它是账号级的瞬时状态，
        // 换一个模型、或者等 60 秒，同一个模型就能用。
        //
        // 2026-11-18 实测踩到：我连着探 19 个模型，前面几个把 3 个并发会话
        // 占满，后面全部回 TM.00001041。如果按「不可用」缓存，卡上会留下一片
        // 假的「不可用」标记，而且缓存 10 分钟 —— 用户会以为这些模型真坏了。
        // 所以这种状态**不缓存、判 unknown**，让用户知道「这次没测出来」。
        const transient = /TM\.00001041|并发会话|concurrent/i.test(code + ' ' + msg)
        const out = {
          ok: transient ? null : false,
          status: 200,
          transient,
          message: transient
            ? `并发会话已满（同一账号同时只有 3 个，约 60 秒回收），这次没测出来 —— 不是这个模型不可用。等一分钟再点一次。`
            : `${code} ${msg}`.trim(),
          at: Date.now(),
        }
        if (!transient) probeCache.set(modelId, out)
        return out
      }
    }
    // 有没有真内容：data 行里出现 "delta" 或 "content" 或 "choices"
    const hasContent = /"delta"|"content"|"choices"/.test(sse)
    if (!hasContent) {
      const onlyDone = /\[DONE\]/.test(sse) && sse.replace(/data:\s*\{"text":"\[DONE\]"\}\s*/g, '').trim() === ''
      const out = {
        ok: false,
        status: 200,
        message: onlyDone ? '上游只回了 [DONE]，没有任何内容块' : '200 但没有可用内容块',
        at: Date.now(),
      }
      probeCache.set(modelId, out)
      return out
    }
    const out = { ok: true, status: 200, message: '可用（返回了内容块）', at: Date.now() }
    probeCache.set(modelId, out)
    return out
  }
  return last
}

// ---------- 本机用量账本（2026-11-27 加） ----------
//
// GET → 今天 / 最近 7 天 / 今天 24 小时 / 今天按号、按模型 / 最近 200 次逐条。
//
// 为什么单独一条路由、不并进 /status：
//   · /status 每轮要打上游（一个号 2 次请求）并整包缓存 45 秒，而账本是纯本地读，
//     几 KB、零网络 —— 并进去只会让 /status 的响应再胖一圈，还得跟着它的缓存节奏走。
//   · 账本是**展开才看**的东西（默认收起），并进 /status 等于每次刷新都为它付流量。
//   · 两边的时间尺度不同：/status 是「此刻余额」，账本是「60 天趋势」。
// 所以这条路由不打上游、不走缓存、不碰 state 文件，每次都读最新的内存副本。
//
// 不返回文件路径：卡片用不上，少暴露一个本机路径是一个。
safeRegister(`${ROUTE_BASE}/usage`, async (req, res) => {
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
    }
    if (!originTrusted(req)) {
      return sendJson(res, 403, { ok: false, error: 'origin-not-trusted' })
    }
    // 账号指纹 → 名字。账本里不存名字也不存 ak，这里现对；
    // 对不上的指纹（已删的号）原样显示指纹，不猜是哪个号。
    const names = {}
    const all = loadAccounts()
    if (!all.error && Array.isArray(all.accounts)) {
      for (const a of all.accounts) {
        names[accountKeyOf(a)] = a.name || ''
      }
    }
    // 积分构成估算（2026-11-29 加）。
    //
    // 账本已经记了每号每模型的 token，但「积分花在哪一块」看不出来。按网关的
    // 计费公式（见 adapter.js:1070 那段注释，实测误差 0.7%）：
    //   积分 = (未命中输入 × input价 + 缓存命中 × cache价 + 输出 × output价) / 1e6 ÷ ratio
    // 拆出三段各占多少，让人一眼看出「贵在未命中输入还是贵在输出」。
    //
    // 这是**估算**，不是上游给的：单价来自 5 分钟一抓的目录，错峰时段还会变价
    // （夜间 ratio 减半）。所以：① 字段名带 est 前缀；② 拿不到单价就整块不给，
    // 原样返回账本总数，绝不拿猜的单价糊弄；③ 只按 today.byModel 拆，不做逐次。
    let creditSplit = null
    try {
      const snap = typeof pricingSnapshotOf === 'function' ? pricingSnapshotOf() : null
      const summary = summarizeLedger(getLedger(), new Date(), 7)
      const byModel = (summary.today && summary.today.byModel) || []
      if (snap && snap.size > 0 && byModel.length > 0) {
        let inCost = 0
        let cacheCost = 0
        let outCost = 0
        let covered = 0 // 有多少个模型的 token 参与拆解（对上单价的才算）
        const rows = []
        for (const m of byModel) {
          const p = snap.get(m.key)
          if (!p) continue
          const ratio = Number(p.ratio)
          const ip = Number(p.input)
          const cp = Number(p.cache)
          const op = Number(p.output)
          if (!(ratio > 0) || !(ip > 0) || !(op > 0)) continue
          const ci = (m.input * ip) / 1e6 / ratio
          const cc = (m.cached * (cp > 0 ? cp : ip)) / 1e6 / ratio
          const co = (m.output * op) / 1e6 / ratio
          inCost += ci
          cacheCost += cc
          outCost += co
          covered += m.requests || 0
          rows.push({
            model: m.key,
            requests: m.requests,
            est: Math.round((ci + cc + co) * 100) / 100,
          })
        }
        if (covered > 0 && inCost + cacheCost + outCost > 0) {
          creditSplit = {
            estInput: Math.round(inCost * 100) / 100,
            estCached: Math.round(cacheCost * 100) / 100,
            estOutput: Math.round(outCost * 100) / 100,
            estTotal: Math.round((inCost + cacheCost + outCost) * 100) / 100,
            byModel: rows,
            // 拆出来的合计与账本实际记录差多少（百分比）。差太多说明单价过期
            // （比如整段跑在错峰时段），前端据此决定要不要提示「仅供参考」。
            actualToday: summary.creditsToday,
            note: '按网关单价与当前 token 估算；错峰时段实际倍率更低',
          }
        }
      }
    } catch {
      creditSplit = null
    }
    return sendJson(res, 200, {
      ok: true,
      names,
      ...summarizeLedger(getLedger(), new Date(), 7),
      creditSplit,
    })
  } catch (error) {
    sendJson(res, 200, { ok: false, error: error && error.message ? error.message : String(error) })
  }
})

  safeRegister(`${ROUTE_BASE}/models`, async (req, res) => {
    try {
      if (!originTrusted(req)) {
        return sendJson(res, 403, { ok: false, error: 'origin-not-trusted' })
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        // ?probe=<模型名>：只测这一个模型能不能用，不返回目录。
        //
        // 与「返回整个目录」分开：探活一个模型要 2 秒，19 个全测要 40 秒。
        // 点名测一个，前端点哪测哪。
        var probeTarget = ''
        try {
          probeTarget = new URL(req.url, 'http://127.0.0.1').searchParams.get('probe') || ''
        } catch {
          probeTarget = ''
        }
        if (probeTarget) {
          const pc = loadCredential()
          if (pc.error) {
            return sendJson(res, 200, { ok: false, error: pc.error })
          }
          const r = await probeModel(pc, probeTarget)
          return sendJson(res, 200, {
            ok: true,
            model: probeTarget,
            available: r.ok === true,
            unknown: r.ok === null,
            // transient：并发/限流导致的「这次没测出来」，与「模型不可用」区分开。
            // 前端据此显示不同颜色，别把账号级限流画成模型坏了。
            transient: r.transient === true,
            status: r.status,
            message: r.message,
            at: new Date().toISOString(),
          })
        }
        const result = adapterForTest.loadModelsToggle()
        const toggle = result.toggle
        // 2026-10-27 晚：自动抓全量目录（本地实测表 ∪ 网关新发现），带倍率。
        // 抓失败就退回本地两张表 —— 卡片还是能勾，只是看不到新模型与实时倍率。
        let catalog = []
        let catalogError = null
        const cred = loadCredential()
        if (cred.error) {
          catalogError = cred.error
        } else {
          try {
            catalog = await fetchCatalogWithCredential(cred)
          } catch (error) {
            catalogError = error && error.message ? error.message : String(error)
          }
        }
        // 本地表里的条目（保证本地实测过的模型一定在，即使网关目录抽风）。
        // 抓目录失败时 catalog 为空，这里直接用本地表兜底；成功时 adapter 那边
        // 已经做过「本地 ∪ 网关新发现」的合并，这里不再重复合并（会把 source 弄丢）。
        const localAll = [...adapterForTest.VERIFIED_MODELS, ...adapterForTest.AVAILABLE_BUT_HIDDEN]
        const rows = catalog.length > 0 ? catalog : localAll.map((m) => ({
          id: m.id,
          name: m.name,
          description: m.description || '',
          context: adapterForTest.contextWindowOf(m),
          thinking: m.thinking || null,
          imageCapable: m.imageCapable === true,
          ratioDisplay: null,
          unitPrice: null,
          discovered: false,
          source: 'local',
        }))
        return sendJson(res, 200, {
          ok: true,
          togglePath: result.path,
          // 文件写坏了会在这里显式报出来，不会静默退回默认让人以为改没生效。
          toggleError: result.error,
          // 抓目录失败单独报 —— 跟开关文件坏了两回事，别混。
          catalogError,
          catalogCount: catalog.length,
          discoveredCount: rows.filter((m) => m.discovered === true).length,
          // 适配器的输入预算口径（2026-11-19 加）。卡片上要能看见「上游真正会拒的
          // 输入上限」与「本适配器按默认输出预留算出来的预算」，否则用户只会在
          // 整轮失败后才知道自己撞的是哪堵墙。
          inputLimitTokens: adapterForTest.INPUT_LIMIT_TOKENS,
          inputBudgetTokens: adapterForTest.inputBudgetTokens(
            adapterForTest.INPUT_LIMIT_TOKENS,
            adapterForTest.MAX_MAX_TOKENS,
          ),
          // 估算放大系数的口径（2026-12-06 深夜加）。卡片上要能回答「闸门现在有多保守」：
          // 系数 1.2 表示估算值 ×1.2 才等于它认为的真实 token，估算侧预算因此是
          // 真实预算 ÷ 1.2。这条以前没有任何出口，只能去读源码常量。
          estimateScale: (() => {
            const worst = adapterRef?.inputBudgetStats?.().worstRatio ?? 0
            const scale = adapterForTest.inputEstimateScale(worst)
            const realBudget = adapterForTest.inputBudgetTokens(
              adapterForTest.INPUT_LIMIT_TOKENS,
              adapterForTest.MAX_MAX_TOKENS,
            )
            return {
              floor: adapterForTest.INPUT_ESTIMATE_FLOOR,
              cap: adapterForTest.INPUT_ESTIMATE_CAP,
              current: scale,
              worstRatio: worst,
              // 估算侧预算：裁剪函数实际使用的那个数。
              estimateBudgetTokens: adapterForTest.estimateSideBudget(realBudget, scale),
            }
          })(),
          // 各模型的**实测**输入上限（2026-11-19 加）。默认就是 1M，但降级目标
          // openpangu-2.0-flash 实测只有约 51 万 —— 90 万 token 的请求降到它头上
          // 会在分词阶段就失败。这张表让「谁装得下谁装不下」可见，而不是靠猜。
          modelInputLimits: adapterForTest.MODEL_INPUT_LIMITS,
          autoDowngradeModel: adapterForTest.AUTO_DOWNGRADE_MODEL,
          // 宿主当前挂的是哪一版适配器。热加载拿到 DUPLICATE_ADAPTER 时新 fiber
          // 会静默跳过注册、llm 里仍是旧实例，只有这个戳能揭穿（见 ADAPTER_BUILD_STAMP）。
          adapterBuildStamp: adapterRef?.buildStamp ?? null,
          // 闸门行为计数（2026-11-19）：calls=经过闸门的请求数，trimmedCalls=真的裁过的数。
          // 只有这两个数能证明「闸门在跑」，别用「没再报错」当证据 —— 没超限时它本来就不报。
          inputBudgetStats: typeof adapterRef?.inputBudgetStats === 'function' ? adapterRef.inputBudgetStats() : null,
          // 并发闸门的账（2026-12-06 第三轮加）：此刻占着几个名额、几个在排队、
          // 被拒过几次、最长排了多久。以前闸门只有「放行 / 报错」两个可见结果，
          // 报错之前它有多挤，只能事后翻会话文件。
          gate: typeof adapterRef?.gateStats === 'function' ? adapterRef.gateStats() : null,
          // 落盘的观测（2026-11-20 加）。内存里那份重启就没了，这份留着才能
          // 跨会话攒 504 样本、定「哪个模型该按小窗口算」。
          budgetObservation: (readState() || {}).budgetObservation ?? null,
          models: rows.map((m) => ({
            ...m,
            enabled: toggle[m.id] === true,
            active: toggle[m.id] === true,
          })),
        })
      }
      if (req.method === 'POST') {
        // 卡片上的勾选框打到这里。只接受 { "模型id": true/false, ... }，
        // 别的字段一律丢弃 —— 这个文件只该有布尔值。
        // 写完读回验证，读不出合法 JSON 就当场报错，不让「写坏了以为生效了」过夜。
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        const incoming = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        // 只保留「清单里真有的模型 + 布尔值」的键，其余丢弃。
        // 已知清单含：本地实测表 + 网关新发现（后者 id 也要能存，否则勾了存不进去）。
        const known = new Set([
          ...adapterForTest.VERIFIED_MODELS.map((m) => m.id),
          ...adapterForTest.AVAILABLE_BUT_HIDDEN.map((m) => m.id),
        ])
        // 允许写任何「上一次 GET 里出现过的 id」（含 discovered），
        // 免得刚发现的模型勾不上。范围校验只挡乱写，不挡新模型。
        const anyStringBool = Object.entries(incoming).filter(
          ([k, v]) => typeof k === 'string' && k.length > 0 && k.length <= 80 && typeof v === 'boolean',
        )
        const clean = {}
        for (const [k, v] of anyStringBool) {
          // 已知 id 直接放行；未知 id 也放行（可能是 discovered），但长度受限。
          if (known.has(k) || /^[A-Za-z0-9._\-]{1,80}$/.test(k)) clean[k] = v
        }
        // 合并而不是覆盖：客户端发的是完整清单，但用 curl 或旧版本客户端
        // 可能只发一个键。覆盖式写入会让没发的键悄悄丢回默认值。
        const togglePath = adapterForTest.loadModelsToggle().path
        const current = adapterForTest.loadModelsToggle().toggle
        const next = { ...current, ...clean }
        writeFileSync(togglePath, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
        const verify = adapterForTest.loadModelsToggle()
        if (verify.error) {
          return sendJson(res, 200, { ok: false, error: 'write-back-failed: ' + verify.error })
        }
        // 清掉 listModels 的 5 分钟缓存，否则取消勾选的模型要在下拉里挂 5 分钟。
        const cleared = adapterForTest.invalidateCatalogCaches()
        logger.info?.(`[dsh-codearts-board] 模型开关已更新（${Object.keys(clean).length} 项），清掉 ${cleared} 份目录缓存`)
        return sendJson(res, 200, { ok: true, saved: Object.keys(clean).length, path: togglePath, clearedCaches: cleared })
      }
      return sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
    } catch (error) {
      sendJson(res, 200, { ok: false, error: error && error.message ? error.message : String(error) })
    }
  })

  // ---------- DNS 兜底观测（2026-12-04 加） ----------
  //
  // GET → 兜底解析的实时计数器 + 缓存表内容。
  //
  // 为什么单独一条路由、不并进 /status：
  //   · /status 每轮要打上游，这条是纯内存读，零网络零落盘；
  //   · 只有排查解析问题时才看，平时刷新看板不需要为它付字节。
  // 判据用数字不用感觉：兜底通道有没有在救场（fallbackWins）、
  // 负缓存挡了多少重复失败（negativeHits）、续期失败了多少次（bgRefreshFail），
  // 全在这张表里。不返回系统 DNS 地址、不带任何凭据。
  safeRegister(`${ROUTE_BASE}/dns`, async (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      }
      if (!originTrusted(req)) {
        return sendJson(res, 403, { ok: false, error: 'origin-not-trusted' })
      }
      const counters = { ...httpsFetchTest.dnsCounters }
      // 连接复用率：connReused / connTotalRequests（总请求数为 0 时给 null）
      const total = counters.connTotalRequests || 0
      counters.reuseRate = total > 0 ? Number((counters.connReused / total).toFixed(4)) : null
      // 连接池当前状态：空闲 / 在用 / 请求队列
      const agent = httpsFetchTest.httpsAgent
      counters.poolFreeSockets = Object.values(agent.freeSockets).reduce((n, arr) => n + (arr ? arr.length : 0), 0)
      counters.poolActiveSockets = Object.values(agent.sockets).reduce((n, arr) => n + (arr ? arr.length : 0), 0)
      counters.poolPendingRequests = Object.values(agent.requests).reduce((n, arr) => n + (arr ? arr.length : 0), 0)

      // 网络性能统计：从账本最近的请求里算各阶段耗时的分布。
      // 只取有 ttft 数据的成功请求，最多 200 条（与 RECENT_CAP 对齐，2026-12-06 第二轮）；
      // 不够就用现有数据算。
      let netStats = null
      try {
        const recent = (getLedger().recent || []).slice(-200).filter(e => typeof e.ttft === 'number')
        if (recent.length > 0) {
          const pct = (arr, p) => {
            if (arr.length === 0) return null
            const sorted = [...arr].sort((a, b) => a - b)
            const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor(sorted.length * p)))
            return sorted[idx]
          }
          const avg = (arr) => arr.length > 0 ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : null
          const pick = (key) => recent.map(e => e[key]).filter(v => typeof v === 'number')
          const ttftArr = pick('ttft')
          const dnsArr = pick('dn')
          const connArr = pick('cn')
          const ttfbArr = pick('tb')
          const reusedCount = recent.filter(e => e.ru === true).length
          // 压缩比：解压后字节 / 传输字节（只算两者都有的）
          const ratioArr = recent.filter(e => typeof e.bi === 'number' && typeof e.bw === 'number' && e.bw > 0).map(e => e.bi / e.bw)
          netStats = {
            sampleSize: recent.length,
            ttftMs: { avg: avg(ttftArr), p50: pct(ttftArr, 0.5), p95: pct(ttftArr, 0.95) },
            dnsMs: { avg: avg(dnsArr), p50: pct(dnsArr, 0.5), p95: pct(dnsArr, 0.95) },
            connectMs: { avg: avg(connArr), p50: pct(connArr, 0.5), p95: pct(connArr, 0.95) },
            ttfbMs: { avg: avg(ttfbArr), p50: pct(ttfbArr, 0.5), p95: pct(ttfbArr, 0.95) },
            reuseRate: Number((reusedCount / recent.length).toFixed(4)),
            compressionRatio: ratioArr.length > 0 ? Number((ratioArr.reduce((a, b) => a + b, 0) / ratioArr.length).toFixed(2)) : null,
          }
        }
      } catch {
        // 账本读失败就不给这块，不影响主流程
      }
      const entries = []
      const now = Date.now()
      for (const [hostname, hit] of httpsFetchTest.fallbackCache.entries()) {
        entries.push({
          hostname,
          addresses: hit.addresses.map((a) => a.address),
          ageMs: now - hit.at,
          ttlMs: 10 * 60 * 1000,
          graceMs: 3 * 60 * 1000,
        })
      }
      const negatives = []
      for (const [hostname, neg] of httpsFetchTest.negativeCache.entries()) {
        negatives.push({ hostname, ageMs: now - neg.at, ttlMs: 10 * 1000 })
      }
      return sendJson(res, 200, {
        ok: true,
        counters,
        cache: entries,
        negativeCache: negatives,
        netStats,
        at: new Date().toISOString(),
      })
    } catch (error) {
      sendJson(res, 200, { ok: false, error: error && error.message ? error.message : String(error) })
    }
  })

  console.log(
    '[dsh-codearts-board] 看板路由已就绪: ' + ROUTE_BASE + '（status / checkin / probe / models / usage / dns）→ ' + SNAP_BASE,
  )
  // e2e 自检 token 只打这一行，不落盘、不进任何响应。
  // 要自检时从日志里抄这一行，拼成 /plugins/dsh-codearts-board/e2e?k=<token>&prompt=...
  console.log(
    '[dsh-codearts-board] e2e 自检 token: ' + E2E_TOKEN +
      '（GET /plugins/dsh-codearts-board/e2e?k=<token>；每次启动都会变）',
  )
}

// 给单测用的导出（不参与运行时路由）。
export const forTest = {
  signRequest,
  admissionGate,
  parseCredits,
  parseActivities,
  findDailyCheckin,
  summarizeStudentCampaigns,
  dailyUsage,
  accountKeyOf,
  trackQuotaChanges,
  recentQuotaEvents,
  findOrphanSlots,
  pruneOrphanSlots,
  isClaimSuccess,
  stuckClaimedActivities,
  localDay,
  maskAk,
  isCheckinSkipped,
  DAY_RE,
  loadCredential,
  loadAccounts,
  normalizeAccounts,
  readAccountsFile,
  writeAccountsFile,
}
