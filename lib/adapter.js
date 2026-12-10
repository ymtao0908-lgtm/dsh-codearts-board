// LLM adapter half of dsh-codearts-board.
//
// 这一半把 CodeArts 的「码道」模型网关接成 DSH 的一个 provider 路由。
//
// 网关事实（全部是本机实测，不是猜的）：
//   - base        https://snap-access.cn-north-4.myhuaweicloud.com
//   - 端点        POST /api/v2/chat/completions   （OpenAI 兼容形态）
//   - 鉴权        SDK-HMAC-SHA256，用同一对 AK/SK
//   - **关键**    content-type 必须参与签名；签完再追加 Agent-Type / X-Language
//                 这两个头一旦进 SignedHeaders 就回 401 APIG.0301
//   - 流式        SSE，`data:{...}` 行，末行 `data:[DONE]`
//                 usage 在倒数第二个 chunk（choices 为空数组的那个）
//   - 并发上限    同一账号 3 个会话（超了回 TM.00001041）
//
// 适配器只用 DSH 的公开契约（LlmAdapter 的方法形状），不 import 宿主包：
// 插件目录解析不到 @deepseek-ai/dsh-llm，而 registerAdapter 也不做 instanceof
// 校验，所以这里给一个同形状的普通对象就够了。

import { createHash, createHmac } from 'node:crypto'
import { readFileSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'

// 不用全局 fetch：宿主的 billion-context 会接管 globalThis.fetch，把
// 「请求体被签名覆盖」的调用一律拒发（signed_request_requires_resign）。
// node:https 它碰不到，见 https-fetch.js 头注释。
import { httpsFetch, prewarmDns, startDnsRefill, dnsCounters } from './https-fetch.js'
// 本机用量账本（2026-11-27）：每次流结束记一行 token 用量，卡片上按天/按号/按模型看。
import { getLedger, recordUsage } from './usage-ledger.js'

export const CODEARTS_PROVIDER = 'codearts'
export const CODEARTS_PROVIDER_NAME = 'CodeArts 码道'

const SNAP_BASE = 'https://snap-access.cn-north-4.myhuaweicloud.com'
const PATH_CHAT = '/api/v2/chat/completions'

// —— 备用域（2026-11-17 追加）——
//
// 2026-11-17 实测：.com 这条主域的 DNS 会整段解析不出来（checkin.log 里 11 次
// 失败有 9 次是 `getaddrinfo failed`），而 .cn 是同一套网关的等价 A 记录
// （域名主体 `snap-access.cn-north-4.myhuaweicloud` 完全一致，只换 TLD），
// 独立解析、签名请求回 200。
//
// 只换**连接阶段**：响应头一到，流已经在跑、上游可能已按生成量计费，
// 这时重打就是双倍消耗，宁可把错交回去。判据见 isConnectPhaseFailure。
const SNAP_BASE_FALLBACKS = ['https://snap-access.cn-north-4.myhuaweicloud.cn']

// [2026-12-04 第 15 轮] DNS 预解析：插件加载时就把主域和备用域的解析结果塞进缓存，
// 第一个真实请求直接命中，省一次 DNS 往返（实测约 30ms）。异步发，不阻塞加载。
;(() => {
  for (const base of [SNAP_BASE, ...SNAP_BASE_FALLBACKS]) {
    try {
      const { hostname } = new URL(base)
      prewarmDns(hostname)
    } catch {
      // URL 解析失败就算了，不影响主流程
    }
  }
})()

// 启动 DNS 缓存定期续期（每 8 分钟刷新一次快过期的条目）。
// 和连接保活配合：DNS 永远热 + 连接每 2 小时热一次。
startDnsRefill()

// 连接保活：每 2 小时发一次轻量请求，把 DNS + TCP + TLS 维持热状态。
//
// 为什么要做：Node 的 HTTP agent 默认 keepAlive 30 秒（我们设的也是 30s），
// 超过这个时间空闲连接就被关掉。如果用户长时间没发请求（比如过了一夜），
// 下一轮首字就会多花 DNS (~30ms) + TCP 握手 + TLS 握手 (~100ms) 的时间。
// 每 2 小时保活一次 = 最坏情况下首字只多 ~30ms DNS（DNS 缓存 TTL 10min，
// 2 小时后 DNS 缓存过期，但连接还可能活着——两边 TTL 不一样，各管各的）。
//
// 用 callStats 而不是发空请求：需要签名网关才认，否则可能被 WAF 拦。
// callStats 本身就是查额度的轻量 GET，8s 超时，失败静默吞掉。
const CONNECTION_KEEPALIVE_INTERVAL_MS = 2 * 60 * 60 * 1000
let keepaliveTimer = null
function scheduleConnectionKeepalive() {
  if (keepaliveTimer) return
  keepaliveTimer = setInterval(() => {
    try {
      const all = typeof deps.loadAccounts === 'function' ? deps.loadAccounts() : null
      if (!all || all.error || !Array.isArray(all.accounts) || all.accounts.length === 0) return
      const a = all.accounts[0]
      const credential = { ak: a.ak, sk: a.sk, securityToken: a.securityToken, source: all.source, index: 0, total: all.accounts.length }
      if (credential.error) return
      // 故意不 await：保活是后台任务，不阻塞任何东西
      callStats(credential, AbortSignal.timeout(8000)).catch(() => {})
    } catch {
      // 保活失败不算事，下次再说
    }
  }, CONNECTION_KEEPALIVE_INTERVAL_MS)
  if (typeof keepaliveTimer.unref === 'function') keepaliveTimer.unref()
}
// 启动后 5 分钟开始第一次保活（插件刚加载时连接本来就是热的，不需要立刻打）。
setTimeout(() => {
  scheduleConnectionKeepalive()
}, 5 * 60 * 1000).unref?.()

// 超时（2026-10-21 重写，原来这一处会让新默认模型几乎每轮都被掐死）。
//
// 旧实现是 `const signals = [AbortSignal.timeout(STREAM_TIMEOUT_MS)]` 直接丢给
// httpsFetch，而 httpsFetch 把这个 signal 同时绑在 request 和 readerOf(stream, signal)
// 上（https-fetch.js:38-41 的 onAbort 会 stream.destroy）。也就是说它是
// 「从发出请求那一刻起 90 秒后无条件掐断整条流」，根本不是注释宣称的「最长静默」。
//
// 后果（burn.json 实测数据）：glm-5.3 一轮真实回答 ms=165694，首字就要 71.9s
// （glm53retry），GLM-5.2 那轮 ms=240006。任何超过 90 秒的流都会在第 90 秒被
// destroy，用户看到空回答 —— 而上游照样按已生成的 token 扣积分（GLM-5.2 那次
// 流中断 0 字仍扣 9.47 积分）。把 glm-5.3 设成默认后这会成为常态，不是偶发。
//
// 现在拆成两段，都是「静默」语义：连接阶段 90 秒拿不到响应头就放弃；
// 拿到流之后每收到一个 chunk 重置 120 秒计时器，只有真卡住才断。
// 总时长不设上限，交给 options.signal（DSH 的取消）管。
// [2026-11-28 22:0x 修] 连接阶段 90s → 240s。
//
// 现象（用户截图）：`本轮运行失败 CodeArts 网关 90 秒内没有返回响应头`，
// 而且是「已重试模型请求 (1/5)」之后仍然失败。
//
// 根因不是网络，是**上游排队**：
//   · 华为码道上游按**会话**限 3 个并发，撞上就回 400 TM.00001041；
//   · 本适配器已经把同一账号的请求绑到同一个 x-ot-session-id，正常情况下
//     不再撞额度；但当天开了多个 DSH 会话同时跑（17:41 那段 stderr 里
//     HeadersTimeoutError 连成一片），上游在会话复用之后仍会串行排队。
//   · 实测通过（routing/2026-11-28.jsonl）：autoclaw-cn 同一时段有两条
//     ttft 61.5s / 65s 的 200 —— 一分钟以上才吐响应头是常态量级，
//     90s 的闸门正好卡在「刚排到、还没开始写」的位置上。
//   · 更关键：90s 一旦触发，isConnectPhaseFailure() 会把它判成连接故障，
//     于是**换域重打一遍**（SNAP_BASE → .cn），第二个域又从 0 开始排队，
//     等于把一次 90s 的等待翻倍成 180s，然后才把错误交回去。
//
// 改成 240s 的理由：
//   · 覆盖「排到 3 个会话后面」的最坏情况（本机多会话并行是常态）；
//   · 240s 仍未拿到响应头，基本可以确定是上游真挂了 / 凭据失效，而不是排队；
//   · 流阶段的静默超时仍是 120s（拿到响应头后每 chunk 重置），
//     所以「上游连上了但吐字极慢」不会被这条影响；
//   · 总时长依旧不设上限，交给 DSH 的取消信号管 —— 用户随时能停。
const STREAM_CONNECT_TIMEOUT_MS = 240000
const STREAM_IDLE_TIMEOUT_MS = 120000

// ===== 自适应 TTFT 超时 =====
// 维护最近 N 次成功请求的首字节时间，动态调整连接阶段的超时阈值。
// 正常网络下（TTFT ~300ms），超时自动压到 10s 左右，上游真挂了能更快判死并重试。
// 历史样本不足或波动大时自动退回 240s 保守值。
const ADAPTIVE_TTFT_WINDOW = 20        // 保留最近多少次的 TTFT
const ADAPTIVE_TTFT_MIN_SAMPLES = 5    // 至少多少样本才启用自适应
const ADAPTIVE_TTFT_MULTIPLIER = 5     // 超时 = P95 × 倍数
const ADAPTIVE_TTFT_FLOOR_MS = 10_000  // 最低 10s（防止极端快的样本把超时压太低）
const ADAPTIVE_TTFT_CEIL_MS = STREAM_CONNECT_TIMEOUT_MS  // 最高不超过固定值 240s
const ttftHistoryByAccount = new Map() // ak → [ms, ms, ...]（按账号记录，用于智能选号）
const ttftHistoryAll = []                  // 全局合并（用于自适应超时，网络环境对所有账号一致）
function recordTtft(ms, ak) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return
  // 全局窗口
  ttftHistoryAll.push(ms)
  if (ttftHistoryAll.length > ADAPTIVE_TTFT_WINDOW) ttftHistoryAll.shift()
  // 按账号窗口
  if (ak) {
    let arr = ttftHistoryByAccount.get(ak)
    if (!arr) {
      arr = []
      ttftHistoryByAccount.set(ak, arr)
    }
    arr.push(ms)
    if (arr.length > ADAPTIVE_TTFT_WINDOW) arr.shift()
  }
}
function adaptiveConnectTimeoutMs() {
  if (ttftHistoryAll.length < ADAPTIVE_TTFT_MIN_SAMPLES) return STREAM_CONNECT_TIMEOUT_MS
  const sorted = [...ttftHistoryAll].sort((a, b) => a - b)
  // P95：95% 的请求都在这个时间内拿到首字
  const p95Idx = Math.ceil(sorted.length * 0.95) - 1
  const p95 = sorted[p95Idx]
  const timeout = Math.min(ADAPTIVE_TTFT_CEIL_MS, Math.max(ADAPTIVE_TTFT_FLOOR_MS, p95 * ADAPTIVE_TTFT_MULTIPLIER))
  return Math.round(timeout)
}
// 某个账号的平均 TTFT；样本不足 3 条返回 null（表示未知，不参与比较）。
function accountTtftAvg(ak) {
  const arr = ttftHistoryByAccount.get(ak)
  if (!arr || arr.length < 3) return null
  return arr.reduce((a, b) => a + b, 0) / arr.length
}
// 测试用：清空所有历史
function _resetTtftHistory() {
  ttftHistoryByAccount.clear()
  ttftHistoryAll.length = 0
}

// —— 宿主可识别的失败（2026-10-21 追加）——
//
// 宿主 llmRuntime 只认错误对象**自有属性** `failure`（且 `error.code` 与之同值），
// 见 asar 的 normalizeLlmFailure / ownFailureSnapshot / harnessErrorCode。
// 普通 Error 一律被打成 `code:"UNKNOWN"`，而 UNKNOWN 不在任何 retryableCodes 里，
// 于是 81114 那种「上游明说限流、重试同一请求往往就过」的错一次就把整轮打死。
//
// 实测：2026-10-21 14:43 那轮就是 81114 抛普通 Error，
// 卡片右侧标签是 UNKNOWN、宿主重试 0 次。
const RETRYABLE_CODES = ['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE']

// 从响应头里取请求号。headers 可能是 Headers 实例，也可能是普通对象
// （键大小写不定），两种都认；取不到返回 null，绝不抛。
function pickRequestId(headers) {
  if (!headers) return null
  const names = ['x-request-id', 'x-trace-id', 'x-snap-trace-id']
  try {
    if (typeof headers.get === 'function') {
      for (const name of names) {
        const value = headers.get(name)
        if (value) return value
      }
      return null
    }
    const flat = {}
    for (const key of Object.keys(headers)) flat[String(key).toLowerCase()] = headers[key]
    for (const name of names) {
      const value = flat[name]
      if (value) return Array.isArray(value) ? String(value[0]) : String(value)
    }
  } catch {
    /* 取个请求号而已，失败就当没有 */
  }
  return null
}

function llmError(message, code, extra) {
  const error = new Error(message)
  const failure = { message, code }
  if (extra && typeof extra === 'object') {
    // 每个可选字段都必须先自己验一遍再放进来：宿主 failureSnapshot 是**整份校验**，
    // 任何一个字段不合规（status 不是 100–599 整数、providerRetryAfterMs <= 0 …）
    // 都会让整份快照作废，于是 code 反而退回 UNKNOWN —— 比不写这个字段还糟。
    // 2026-10-21 单测抓到：status:999 曾把 SERVER 打成 UNKNOWN。
    if (Number.isInteger(extra.status) && extra.status >= 100 && extra.status <= 599) {
      failure.status = extra.status
    }
    if (typeof extra.providerRetryAfterMs === 'number' && Number.isFinite(extra.providerRetryAfterMs) && extra.providerRetryAfterMs > 0) {
      failure.providerRetryAfterMs = extra.providerRetryAfterMs
    }
    if (typeof extra.requestId === 'string' && extra.requestId.length > 0) failure.requestId = extra.requestId
  }
  // 必须同时是自有属性：ownErrorCode 读的是 own property descriptor。
  error.code = code
  error.failure = Object.freeze(failure)
  return error
}

// 上游的内容审查拒绝（81011）。
//
// 2026-11-25 20:29 现场：会话连续三轮全红，界面横幅写的是「本轮运行失败 API 密钥无效」，
// 而真正的报文是
//   `InferHub.ModelArts.81011.403: 抱歉，我无法提供关于您提问内容的建议。作为 AI 编程助手，…
//    请告诉我您的项目中遇到了什么具体难题，我们继续讨论技术方案吧。`
// 华为云官方错误码表（support.huaweicloud.com/model-call-maas/model-call-035.html）原文：
//   403 | ModelArts.81011 | May contain sensitive information, please try again.
//        | 输入或输出内容可能包含敏感信息。 | 请更改请求后重试。
// 也就是说这是**内容审查**，跟凭据一个字节的关系都没有。
//
// 但下面的 `if (/401|403|apig|auth|denied|forbidden/i.test(text)) return 'AUTH'`
// 先命中了报文里的 `.403`，把它归成 AUTH；宿主 failureMessage() 再把 AUTH
// 翻成「API 密钥无效」。后果是：**换 key 永远好不了**，人只能一遍遍重试同一句
// 被拒的内容。所以 81011 必须在所有按状态码/关键词判的分支之前拦下来。
//
// 码和文案两路都认：流内块给的是 `InferHub.ModelArts.81011.403`，
// 而 HTTP 非 2xx 的 body 有可能只剩中文那句（网关会把 error_code 吞掉）。
// 只认码会在第二种投递下漏掉，所以补上中文特征串 —— 那两句是上游固定文案，
// 不是模型自由发挥，可以当判据。
//
// 归 CONTENT_REFUSED（DSH 原生码，不在 RETRY_CODE_CHOICES 里）：
// 这条跟着**这段历史**走 —— 历史不变，重发同一份只会被再拒一次（本机 20:29/20:35/20:52
// 三轮连续被拒就是这个形态），所以不重试；反过来它也**不该冷却账号**，因为换一段历史
// 或换个模型就好了，凭据本身没问题。CONTENT_REFUSED 不进 RETRYABLE_CODES 正好两头都对。
//
// 触发的真实条件（上游 magpie #7472 的实测，与本机 20:29 那次吻合）：
// 上游那边几乎只出现在**长上下文**上（160k–440k prompt tokens，短请求从不触发）；
// 本机这次被拒的请求粗估约 7.5 万 token —— 所以别把「长上下文」当硬阈值，
// 它只能说明「历史越长越容易撞」。而且同一会话里可能上一轮 200、下一轮 400（上游实测间隔 23 秒），
// 不是纯确定性的。因此有效动作是「压缩历史」/「换模型」，「改敏感词」不是主要矛盾。
function isContentRefusedError(text) {
  const s = String(text || '')
  if (/ModelArts\.81011\b/.test(s)) return true
  if (/无法提供关于您提问内容的建议/.test(s)) return true
  if (/may contain sensitive information/i.test(s)) return true
  return false
}

// 流内 error_code → 宿主 code。81114 是福利通道自己的 TPM 限流
// 上游的「输入超窗」判据。两种投递方式都要认：
//   · 流内错误块（chunk.error_code + error_msg）—— 2026-11-19 现场就是这条；
//   · HTTP 非 2xx 的 JSON 正文（`{"error_code":"...","error_msg":"..."}`）。
// 报错原文（本机实测）：InferHub.ModelArts.81001.400: input token limit is 1048576
// 注意 81001 同时也是「未正常接收到prompt参数」的码，所以**不能只看码**，
// 必须同时出现 token/input/limit/超限这类词才算超窗。
function isInputTokenLimitError(text) {
  const s = String(text || '')
  if (/input\s+token\s+limit/i.test(s)) return true
  if (/input[_\s-]?tokens?[^.]{0,40}(exceed|too\s+(?:long|large)|over)/i.test(s)) return true
  if (/maximum\s+(?:allowed\s+)?(?:input\s+)?tokens?/i.test(s) && /exceed|超过|超出/i.test(s)) return true
  if (/超出[^。]{0,20}(?:输入|上下文)[^。]{0,10}(?:上限|最大)/.test(s)) return true
  // 2026-11-19 实测（ctxlimit_measure.mjs）：openpangu-2.0-flash 在 585k 字符体积上
  // 回的不是 input token limit，而是
  //   `InferHub.ModelArts.81001.400: Unknown error: Tokenizer encode failed: ...`
  // 耗时仅 3.1 秒（没进模型），是**分词阶段就超了它自己的窗口**。
  // 这是同一种病（输入超窗）的另一种报文，必须一起认，否则会被当成
  // 普通参数错，既不提示「上下文太长」，也不能触发压缩恢复。
  if (/tokeni[sz]er\s+(?:encode|encoding)\s+failed/i.test(s)) return true
  return false
}

// （`InferHub.ModelArts.81114.429: Too many requests, the rate limit is 15000000 tokens per minute`），
// 按限流重试即可；其余 5xx 类归 SERVER。
function codeOfStreamError(code, msg) {
  const text = `${code} ${msg || ''}`
  // 内容审查必须先于一切（尤其先于下面那条 `.403 → AUTH`），
  // 否则界面会喊「API 密钥无效」，把真正该改的东西藏起来。见 isContentRefusedError 注释。
  if (isContentRefusedError(text)) return 'CONTENT_REFUSED'
  // 输入超窗必须报成宿主认的码，不能一路落到 INVALID_REQUEST ——
  // 后者会被界面念成「请求本身不合法」，让人去改参数；真相是上下文太长。
  // 2026-11-19 实测报文：`InferHub.ModelArts.81001.400: input token limit is 1048576`。
  if (isInputTokenLimitError(text)) return 'CONTEXT_WINDOW_EXCEEDED'
  // 积分耗尽也可能以**流内错误块**回来（HTTP 已是 200，模型段才拒）。
  // 认出来才不会被归成 UNKNOWN/INVALID_REQUEST —— 那种码界面只会说
  // 「请求本身不合法」，把「欠费」藏起来。2026-11-29 现场是 HTTP 400，
  // 但同一条业务码走哪条通道取决于网关版本，两条都认。
  if (isCreditExhaustedError(text)) return 'CREDIT_EXHAUSTED'
  if (/81114|429|rate limit|too many requests|throttl/i.test(text)) return 'RATE_LIMIT'
  // 504 / APIG.0203 必须与 codeOfHttpError 判成同一个码。
  // 以前这里 `/500|502|503|504|.../` 一律归 SERVER，等于给 504 留了条后门：
  // 只要 504 是以 SSE 错误 chunk 回来（而不是 HTTP 状态行），就绕过了
  // codeOfHttpError 里的拦截，照样按 SERVER 重试 5 次、照样白扣 5 份积分。
  // 网关的 60 秒是硬超时，重发同一份必然再撞，所以一次都不该重试。
  if (/\b504\b|APIG\.0203|Backend timeout/i.test(text)) return 'INVALID_REQUEST'
  if (/500|502|503|internal|unavailable|timeout/i.test(text)) return 'SERVER'
  if (/401|403|apig|auth|denied|forbidden/i.test(text)) return 'AUTH'
  if (/\b400\b|invalid|illegal|parameter/i.test(text)) return 'INVALID_REQUEST'
  return 'UNKNOWN'
}

function codeOfHttpStatus(status) {
  if (status === 429) return 'RATE_LIMIT'
  if (status === 408) return 'TIMEOUT'
  if (status >= 500) return 'SERVER'
  if (status === 401 || status === 403) return 'AUTH'
  if (status >= 400) return 'INVALID_REQUEST'
  return 'UNKNOWN'
}

// 400 不等于「参数写错」。2026-10-21 16:46 实测：同一个 400 里塞的是
// `{"error_code":"TM.00001041","error_msg":"并发会话数已达上限(3个)，请关闭部分会话后重试。"}`
// —— 这是**并发会话配额**，跟请求体一个字节的关系都没有。
// 按状态码一刀切成 INVALID_REQUEST 的后果：界面说「请求本身不合法」，
// 真正该做的那件事（关掉几个会话）被埋在原始 JSON 里，人只会去改参数。
//
// 所以先看 body 里的业务码，认不出来才退回按状态码判。
function codeOfHttpError(status, text) {
  const body = text || ''
  // 内容审查 403 与「密钥/权限 403」是两件事，body 里先认它。见 isContentRefusedError 注释。
  if (isContentRefusedError(body)) return 'CONTENT_REFUSED'
  if (/TM\.00001041|并发会话数(?:已)?达上限/.test(body)) return 'CONCURRENCY_LIMIT'
  // 积分耗尽（TM.00001050）：400，但跟请求体没关系 —— 是欠费。
  // 单独一个码，宿主 DEFAULT_RETRYABLE_CODES 里没有它，所以一次都不重试
  // （重发同一份必然再撞，纯白等）；同时下面的分支会给出该干什么的文案。
  if (isCreditExhaustedError(body)) return 'CREDIT_EXHAUSTED'
  if (isInputTokenLimitError(body)) return 'CONTEXT_WINDOW_EXCEEDED'
  if (/TM\.00001001|参数model不合法/.test(body)) return 'INVALID_REQUEST'
  // 504 + APIG.0203 = APIG 网关的 60 秒后端硬超时，不是模型/参数写错，
  // 而且**重试一定无效**：每次请求各自有 60 秒上限，宿主那套 1.5/3/6/12/20 秒
  // 退避合计才 42 秒，5 次全落在同一个超时判定里，必然次次撞回 504。
  // 2026-11-19 实测：一次 504 触发满 5 次重试，整轮失败还白扣 5 份积分。
  // 归到 INVALID_REQUEST（不在宿主 DEFAULT_RETRYABLE_CODES 里）→ 一次都不重试。
  // 裸 504（报文没读出来、或被中间层换成空 body）同样按这个处理。
  if (status === 504) return 'INVALID_REQUEST'
  if (/APIG\.0203|Backend timeout/i.test(body)) return 'INVALID_REQUEST'
  return codeOfHttpStatus(status)
}

// 强制思考模型（thinking === 'always'，目前只有 glm-5.3）的 max_tokens 下限。
//
// 依据：cmp5 里 glm-5.3 两轮都是 BAD —— rt（reasoning tokens）恰好等于 2500、
// 正文 0 字，因为思考把 max_tokens 吃光了，finish_reason=length；
// glm53retry.mjs 把 max_tokens 提到 16000 后同题正常出正文 1351 字
// （rt=4568，tot=5260）。burn 那轮 rt=9368。
//
// DSH 宿主会传自己的 maxTokens，若小于这个下限，思考型模型必然交出空回答。
// 16000 是实测过能被上游接受的值（202752 上下文，远没到顶）。
const THINKING_MIN_MAX_TOKENS = 16000

// 可选思考模型（thinking === 'optional'）在小预算下自动关思考的门槛。
//
// 依据（2026-10-27 22:4x 实测，同一道 6 人 Ramsey 证明题，kimi-k3）：
//   mt=1024 思考开 → 14826ms textLen=0 思考4593 finish=length 【空正文，照扣积分】
//   mt=1536 思考开 → 14826ms textLen=0 思考4593 finish=length 【空正文】
//   mt=1024 思考关 →  9680ms textLen=713 finish=stop 正常
//   mt=1536 思考关 →  1660ms textLen=697 finish=stop 正常
//   mt=2048 思考开 →  6777ms textLen=1262 finish=length 正常（唯一实测「开着也正常」的最小档）
// 结论：思考算在 max_tokens 里，预算小于 2048 时思考会把它吃光，正文 0 字但积分照扣
// （kimi-k3 output 价 100 积分/千 token，一次烧光 65536 就是 6553 积分，余额约 42%）。
// 所以在预算不足时主动关掉思考——用户要的是正文，不是「思考了但什么都没说」。
// 这条与 glm-5.3 的 THINKING_MIN_MAX_TOKENS 是两套口径：那条**抬预算**（它是 always，
// 关不掉），这条**关思考**（optional，关得起）。
const THINKING_BUDGET_MIN_FOR_OPTIONAL = 2048

// 网关对 max_tokens 的硬上限。2026-10-30 重新二分实测（probe400bisect.mjs）：
//   131072 收、131073 回 InferHub.001001005.400 The request param is invalid
// 边界是精确的 131072（128k），四个模型同一行为（glm-5.3 / openpangu-2.0-flash /
// deepseek-v4.1-flash / -1017），**与模型自己的上下文窗口无关** ——
// openpangu 窗口 524288，mt=202752 照样被拒。
// 只校验 max_tokens **单值**，不校验 max_tokens + prompt_tokens 之和
// （probe400sum.mjs：mt=131072 + prompt_tokens=10681，合计 141753 仍 200）。
const GATEWAY_MAX_TOKENS = 131072
//
// 2026-10-22 那版注释写的是「65536 收、65537 拒」，现已过时：现在 65537、
// 100000、131072 全部 200（param400c/param400d 与 t33h.mjs 的记录都只代表当天）。
// 与 max_tokens 无关但同样回 001001005.400 的还有（2026-10-30 实测）：
//   · temperature > 2（2.5 拒）或极端大数（1e308 拒）
//   · max_tokens 带小数（65536.5 拒）
//   · top_p > 1、n > 1（本适配器不转发这两个字段，此处只做记录）
// 也就是说 001001005.400 是**通用参数校验失败**码，不是 max_tokens 专属。
//
// 适配器对外仍然钳在 65536、而不是贴着网关的 131072：
//   · defaultMaxTokens 会被宿主当成**输出预留**从 contextWindow 里扣
//     （app.asar 的 resolveCompactSpec：messageBudgetTokens = contextWindow -
//     reservedCompletionTokens）。本表模型 context 都是 202752，钳 65536 留
//     137216 给消息；贴 131072 只剩 71680，长会话会更早触发压缩。
//   · 实测 glm-5.3 一轮完整思考+长答也就几千 token，65536 从来不是瓶颈。
//   · 低钳永远安全，高钳只为多要一点输出空间 —— 收益不值这个压缩代价。
// 为什么必须自己钳：适配器若不向宿主声明 defaultMaxTokens，宿主会按自己的
// 兜底往上填 maxTokens；一旦超过网关上限，整轮请求当场 400 —— 从 step 开始到
// 报错只有 3 秒，没有 llm/retry，用户看到的就是「本轮运行失败」。
const MAX_MAX_TOKENS = 65536

// 采样参数的合法区间，实测依据见上。越界值一律在本地钳住 ——
// 原样转发的结果是整轮 001001005.400，既没有重试也没有任何提示指向参数，
// 用户只能看到「本轮运行失败」。钳值虽然改了语义，但比整轮失败可接受。
const TEMPERATURE_MIN = 0
const TEMPERATURE_MAX = 2

// 网关对 `messages` **条数**的硬上限：5000 收、5001 拒。
//
// 2026-10-31 实测（`_codearts_probe/msglimit400d.mjs`，glm-5.3 与
// deepseek-v4.1-flash 两条通道行为一致）：
//
//   4999 条  → ok
//   5000 条  → ok
//   5001 条  → InferHub.ModelArts.81113.413
//              `Invalid request body, exceeds the maximum size, messages max size is: 5000`
//
// 这个上限与**体积**无关：7400 条 × 20 字（0.58 MiB）一样被拒，而
// 200 条 × 70 KB（13.3 MiB）走的是另一条路（代理层 502），不是这条。
// 也与 tools 个数无关（4000 条 + 121 个工具 ok）、与消息结构无关
// （4000 条孤儿 tool_calls ok）。
//
// 用户现场遇到的是另一个码（001001005.400，见 stream() 里的注释），
// 但无论网关先报哪个码，只要条数过 5000 这轮就成不了 —— 按实测到的这条
// 边界在本地先裁，比让整轮 4xx 打死好。
const GATEWAY_MAX_MESSAGES = 5000

// —— 输入 token 预算（2026-11-19 新增） ——
//
// 为什么非得在这儿补一道闸：这条链路上**没有任何东西**会按 token 压上下文。
//   · DSH 自带的 compaction-basic 在本 profile 里是 auto: false
//     （#2474 全量快照覆盖 preset-standard，bili 的 bundle patch 也压了同一条）；
//   · billion-context 本来该接管压缩，但它只拦 globalThis.fetch，而本适配器
//     为了不被它拒发（签名体它没有 codearts 凭据、只能 403）走的是 node:https
//     （见 https-fetch.js 头注释）——于是 codearts 的流量 bili 根本看不见；
//   · 两件事叠起来：会话一路涨到上游自己的上限，然后整轮硬失败。
//
// 实测（2026-11-19，session-bc121b80 第 42 轮）：一条
// totalTokens=1048574（cacheRead=1047552 + input=948）的请求正常回了正文，
// 紧接着下一条就回
//   InferHub.ModelArts.81001.400: input token limit is 1048576
// 也就是说上游边界是精确的 1 Mi token，而且 **1M 这条确实能打**。
//
// 所以这里补一道本地闸门，做法与上面「条数闸门」完全一致：
// 算一份保守的 token 估算，超预算就从**最老的一段**开始丢（system 与最新消息全留），
// 让会话「早期的被挤掉」，而不是「整轮再也发不出去」。
//
// —— 估算口径（2026-11-19 两次修正，下面是定稿依据）——
//
// 第一版用「JSON 字符数 ÷ 3」当统一除数，实测低估 6%（裁到估 899122、
// 上游实际读 952075），闸门形同没设。根因是中文与 ASCII 的 token 密度差 3 倍：
//   · 直接拿纯中文/纯 ASCII 打上游（/e2e，各 1200 字符）：
//     1200 个汉字 → prompt 1204 token（约 1.0 token/字）
//     1200 个「a」 → prompt  154 token（约 7.8 字符/token）
//   · 再从真实会话做差分标定（1419 个「相邻两次请求的 token 增量 vs 字符增量」点，
//     排除压缩回退）：中文 ≈0.68、ASCII ≈0.19 token/字符。
//   两组口径的差别来自「汉字虽贵但标点/空白变便宜」，取**逐字保守**的那一版：
const CJK_TOKENS_PER_CHAR = 1.0
const ASCII_TOKENS_PER_CHAR = 0.25
// 覆盖中文标点、全角符号、日文假名与常见 CJK 扩展。
// 全局标志 + match() 一次性统计汉字数。
//
// 2026-11-19 实测：旧写法是**逐字符** `CJK_RE.test(text[i])`（每字符一次正则调用），
// 一份 4M 字符的负载估算要 **199.8ms**，而整个闸门跑完一轮（400 条消息）是 **194ms** ——
// 也就是说耗时几乎全在这一行上。这是**每轮请求都会跑**的同步开销，
// 会阻塞事件循环、和流式响应抢同一个线程。
// 换成 `text.match(CJK_G_RE)` 交给引擎一次扫描，实测同样负载只要 ~20ms（快约 10 倍）。
// 注意必须用带 `g` 的独立正则：不能用 CJK_RE 加 g（有 g 时 test() 会带 lastIndex 状态，
// 同一个正则被复用会跳字符，那是个更隐蔽的 bug）。
const CJK_G_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u3000-\u303F]/g
const CJK_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u3000-\u303F]/
// 用最干净的早期样本（turn1，未压缩）验证这套系数：
// 中文 136850 字 + ASCII 298533 字符 → 估 211483，上游实测 190646，
// 即**保守高估约 11%**。方向对：宁可多丢一条，也不要漏发一条必被 400 的请求。
function estimateTokensOfText(text) {
  if (typeof text !== 'string' || text.length === 0) return 0
  // match() 返回所有命中，长度就是汉字数；没命中是 null。
  const hit = text.match(CJK_G_RE)
  const cjk = hit === null ? 0 : hit.length
  const ascii = text.length - cjk
  return cjk * CJK_TOKENS_PER_CHAR + ascii * ASCII_TOKENS_PER_CHAR
}
function estimateTokensOfJson(value) {
  if (value === undefined || value === null) return 0
  try {
    const text = JSON.stringify(value)
    return typeof text === 'string' ? estimateTokensOfText(text) : 0
  } catch {
    return 0
  }
}
// 估算误差 + 分词差异的余量，按窗口比例算。
//
// 2026-11-19 从 0.08 → 0.04 → **0.06** 的调整依据（都是实测，不是感觉）：
//   · 端到端测试（e2e_budget_guard.mjs）：估算 937670 / 真实 896584 = 高估 4.6%
//   · 线上 13 条自校准样本：比值 0.75 ~ 1.0127，**最坏低估 1.27%**
//   · 也就是估算在两个方向上都有 ~5% 的抖动。
// 4% 余量对「最坏 1.27% 低估」刚好够（剩 2.7% 缓冲），但样本只有 13 条，
// 极值还没收敛；而漏发一次的代价是整轮失败，多留 2% 只是少 1.9 万 token 可用窗口。
// 所以取 6%：缓冲更厚，代价很小。
//
// ⚠️⚠️ **2026-12-06 推翻「最坏低估 1.27%」这个前提** —— 真实低估到 16.7%：
// 本机上线后的自校准样本（/models 的 inputBudgetStats.samples，同一进程内）：
//   估 95491 → 真 100069（1.048）    估 249139 → 真 290606（**1.166**）
//   估 96218 → 真 101048（1.050）    估 249587 → 真 291204（**1.167**）
// 也就是说 6% 的余量**不够覆盖估算器自己的低估**，闸门放行的请求仍会超窗。
// 算式（1M 窗口、reserve=65536）：budget=920126，×1.1667 = 1073550 > 1048576 ⇒
// 差 24974 token —— 正好落在上游那条硬墙上，症状就是一整轮
//   InferHub.ModelArts.81001.400: input token limit is 1048576
// 而这条链上**没有任何压缩兜底**（compaction 在 profile 里 auto:false，
// billion-context 只拦 globalThis.fetch、看不见走 node:https 的 codearts 流量），
// 所以超窗一次就是整轮死掉、并把这段历史一起焊死（下一轮还是同一份）。
//
// 因此余量改成「两段」：窗口按比例留一点（下面的 INPUT_HEADROOM_RATIO），
// 误差本身交给 {@link inputEstimateScale} 对**估算值**做放大 —— 见那里的注释。
// 这条 2% 只负责吸收 JSON 结构开销这类边角，不再冒充误差余量。
const INPUT_HEADROOM_RATIO = 0.02

/**
 * 估算值的安全放大系数：把「估的」放大成「大概率不小于真实值」。
 *
 * ## 为什么要在估算侧放大，而不是继续加大窗口余量
 *
 * 误差是**估算器**的属性（中文/ASCII 密度、JSON 结构开销），不是窗口的属性。
 * 按窗口留百分比，窗口越大留的绝对值越多、小窗口又不够；而且它和
 * `reserve`（输出预留）耦合在一起，改一个数会顺带改变另一个的语义。
 * 直接在估算值上乘一个系数，语义就是「这条 payload 真实大概多大」，
 * 预算、降级预算、诊断文案全都自动跟着对。
 *
 * ## 取值依据（本机实测，不是感觉）
 *
 * - 下限 1.20：覆盖 2026-12-06 观测到的最坏低估 1.1667，留 2.8% 缓冲。
 *   压到 1.17 刚好卡在观测极值上，样本只有 5 条、极值没收敛，不留缓冲等于赌。
 * - 自适应：进程内一旦采到更坏的比值（`worstRatio`），按 `×1.05` 立刻抬到它之上。
 *   这一步是为「中文占比高的历史」准备的 —— 那类 payload 的密度比样本更高。
 * - 上限 1.50：再保守下去 1M 窗口只剩 65 万可用，长会话会被裁得莫名其妙，
 *   反而比失败更难解释。真撞到这个上限，说明估算系数本身该重做了。
 *
 * ⚠️ 如实登记：这些样本最大只到 29 万 token，**没有 1M 量级的比值实测**。
 * 「系数在长 payload 上同样成立」目前是**假设**，不是结论。所以下面的
 * `inputEstimateScale` 在每轮成功后都会用真实 usage 重算，下一轮自动跟上；
 * 一旦假设不成立，它会自己把系数抬起来（到 1.5 封顶）。
 */
const INPUT_ESTIMATE_FLOOR = 1.2
const INPUT_ESTIMATE_CAP = 1.5

/**
 * 当前该用多大的估算放大系数。`worstRatio` 是本进程见过的「真实/估算」最大值
 * （0 表示还没采到样本）。传 0 时只用下限。
 */
function inputEstimateScale(worstRatio) {
  const observed = Number.isFinite(worstRatio) && worstRatio > 0 ? worstRatio * 1.05 : 0
  return Math.min(INPUT_ESTIMATE_CAP, Math.max(INPUT_ESTIMATE_FLOOR, observed))
}

// 估算比值按**体积分段**取（2026-12-07 加）。
//
// 为什么不能只用全局最坏值：实测比值随体积非线性 —— 52 万档是 1.0872 / 1.0877、
// 65 万档 1.0226，而 75–80 万档是 1.2097 / 1.2116 / 1.2121 / 1.2126。
// 拿 75 万档的 1.2126 去卡一次 52 万的真实请求，等于凭空多裁掉约 11% 的可用预算
// （真实预算 962069：除以 1.2733 得估算侧 755586，除以 1.2 得 801724，差 4.6 万
// 估算单位 ≈ 同样多的历史消息）—— 白丢上下文，而风险并没有那么大。
//
// ⚠️ 分段只许**放宽**，绝不比全局更保守：
//   · 段内样本少于 INPUT_BAND_MIN_SAMPLES 条就退回全局最坏值（样本不足不许自作聪明）；
//   · 取 min(全局系数, 本段系数)，所以它永远不可能让闸门更难放行。
// 之所以敢放宽，是因为「超窗后收缩重发」（planOvershootShrink）已经在兜底：
// 就算某个体积段的真实比值比样本里更坏，那一轮会被自动裁小重发一次，不再整轮失败。
// 换句话说，P1 的分段是**建立在 P0 存在之上**的优化，两者不能拆开单独回滚。
const INPUT_RATIO_BANDS = [
  { label: 'lt-150k', max: 150000 },
  { label: '150k-400k', max: 400000 },
  { label: '400k-700k', max: 700000 },
  { label: 'gte-700k', max: Infinity },
]
// 段内至少要攒到这么多条样本，才敢按本段的比值放宽。1 条太容易是偶然。
const INPUT_BAND_MIN_SAMPLES = 2

/** 一个体积（估算单位）落在哪个分段。非数值/非正数归到最小段。 */
function inputRatioBandOf(estimatedTokens) {
  const value = Number.isFinite(estimatedTokens) && estimatedTokens > 0 ? estimatedTokens : 0
  for (const band of INPUT_RATIO_BANDS) {
    if (value < band.max) return band.label
  }
  return INPUT_RATIO_BANDS[INPUT_RATIO_BANDS.length - 1].label
}

/**
 * 某个体积段内的最坏比值与样本条数。样本形状见 inputBudgetStats.samples：
 * `{ at, model, estimated, actual }`，比值 = actual / estimated。
 */
function inputRatioBandStats(estimatedTokens, samples) {
  const band = inputRatioBandOf(estimatedTokens)
  let worst = 0
  let count = 0
  if (Array.isArray(samples)) {
    for (const sample of samples) {
      if (!sample || typeof sample !== 'object') continue
      const est = sample.estimated
      const actual = sample.actual
      if (!(Number.isFinite(est) && est > 0) || !(Number.isFinite(actual) && actual > 0)) continue
      if (inputRatioBandOf(est) !== band) continue
      count += 1
      const ratio = actual / est
      if (ratio > worst) worst = ratio
    }
  }
  return { band, worst, count }
}

/**
 * 按体积取系数。返回 `{ scale, band }`，`band` 里带着裁决依据，便于看板解释
 * 「这一轮为什么用这个系数」。
 */
function inputEstimateScaleForVolume(worstRatio, estimatedTokens, samples) {
  const globalScale = inputEstimateScale(worstRatio)
  const stats = inputRatioBandStats(estimatedTokens, samples)
  if (stats.count < INPUT_BAND_MIN_SAMPLES || !(stats.worst > 0)) {
    return { scale: globalScale, band: { ...stats, used: false, globalScale } }
  }
  const bandScale = inputEstimateScale(stats.worst)
  // 只许放宽：更保守的话等于白算一遍，还平白多裁消息。
  const scale = Math.min(globalScale, bandScale)
  return {
    scale,
    band: { ...stats, used: scale < globalScale - 1e-9, globalScale, bandScale },
  }
}

// 落盘的 worstRatio 该不该采纳（2026-12-07 加）。
//
// 抽成纯函数而不是写在适配器实例的闭包里，是为了让「只准往上抬」这条规矩
// 能被测试直接咬住。上一次教训（estimate-scale 那轮）：判据写进主流程内联的
// 三行里，把主流程改回旧写法，测试照样全绿 —— 测的是「函数算得对」，
// 不是「主流程用了它」。所以凡是「一旦退化成旧行为就会出事」的判断，
// 都留一个能单独断言、又能被结构判据咬住的共同入口。
//
// 返回 { accepted, reason, worstRatio }。reason 只有四种：
//   not-a-positive-number / above-cap / not-better / ok
function judgeRestoredRatio(value, currentWorst) {
  const current = Number.isFinite(currentWorst) && currentWorst > 0 ? currentWorst : 0
  // 显式排除 null / '' / [] / true 这类会被 Number() 悄悄转成 0 或 1 的输入。
  // Number(null) === 0、Number([]) === 0、Number(true) === 1 —— 后面那个尤其危险：
  // 一个布尔 true 会被读成「比值 1.0」，看着合法、实际是垃圾。
  if (value === null || value === undefined || typeof value === 'boolean' || Array.isArray(value)) {
    return { accepted: false, reason: 'not-a-positive-number', worstRatio: current }
  }
  const ratio = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(ratio) || ratio <= 0) return { accepted: false, reason: 'not-a-positive-number', worstRatio: current }
  if (ratio > INPUT_ESTIMATE_CAP) return { accepted: false, reason: 'above-cap', worstRatio: current }
  // 只准往上抬。落盘值不高于内存值就忽略 —— 否则读到一次旧文件、
  // 或别人写的 0，就能把这一进程刚采到的更坏值抹掉。
  if (ratio <= current) return { accepted: false, reason: 'not-better', worstRatio: current }
  return { accepted: true, reason: 'ok', worstRatio: ratio }
}
// 上游的**硬输入上限**（本机实测的墙，不是模型目录里写的窗口）：
// 2026-11-19 session-bc121b80 第 42 轮，totalTokens=1048574 正常回正文；
// 紧接着下一条就回 `input token limit is 1048576`。所以墙就是 1048576。
//
// 但 1M 只是**最大的那条墙**，不是每个模型都能吃到 1M。声明值（toModelInfo 的
// contextWindow，来自码道 IDE 的 provider 配置）对一部分模型是可信的，对另一部分
// 明显不可信，所以闸门分三级取（见 gateLimitFor）：
//   ① MODEL_INPUT_LIMITS 里有实测值的 → 用实测值（最硬的事实）
//   ② DECLARED_CONTEXT_TRUSTED 里的   → 用模型自己声明的 contextWindow
//   ③ 其余                            → 回落本常量（1M）
//
// 为什么不能一刀切按声明裁：deepseek-v4.1-flash 系声明 202752，实测却稳定收下
// 70.8–89.4 万 token（40 条自校准样本，actual 最大 893911，上游从未回 81001），
// 按声明裁会把现在跑得好好的大请求提前砍掉一大截 —— 那是新引入的回归。
// 所以 flash 系刻意不进 ② 级；反过来 GLM-5.3 / kimi-k3 / VISION 系声明 202752
// 却没有任何一条长输入实测记录，闸门按 1M 放行才是瞎放 —— 它们进 ② 级。
//
// 声明本身一个字节都没动：它仍然只给宿主算 UI 占比与压缩阈值，
// 变的只是「闸门按谁裁」。
const INPUT_LIMIT_TOKENS = 1048576

// 适配器构建戳。改了会影响请求形状的逻辑就把它提一下，这样
// `/plugins/dsh-codearts-board/models` 能报出「宿主当前挂的是哪一版」——
// 热加载时若拿到了 DUPLICATE_ADAPTER，新代码其实没进 llm，只有戳能揭穿。
const ADAPTER_BUILD_STAMP =
  '2026-11-19-input-budget+504-stop-manual-off+always-advice+advice-numbers+504-auto-downgrade+downgrade-maxtokens+http504-observe+overdeclared+stream504-fields+downgrade-reserve+declared-gate+observe-split+downgrade-strip-images+406-hint' +
  // 2026-11-28：81001「孤儿 tool_calls」修复（配对双向兜底 + 空 id 不发）。
  // 单列一段的原因见上：热加载拿到 DUPLICATE_ADAPTER 时新代码不会进 llm，
  // 只有戳变了才算真换上了 —— 所以每一次真改动都必须动这个字符串。
  '+orphan-toolcall-pairing' +
  // 2026-11-28 同一天第二处：81001「text content is empty」。
  // 纯图无文字的 user 消息原来补 text:''、只有 tool_calls 的 assistant 发 content:''、
  // 空工具结果直接发空串 —— 网关对这些空 content 硬 400，且阈值按模型而异
  // （flash-1017 收、kimi-k3.1-pro 拒，同一份历史实测）。
  '+empty-content-shapes' +
  // 同日第三处：发请求前的统一兜底 repairEmptyContents（投影后 + 发车前各一次）。
  // 前者修投影漏网的形状，后者兜 504 降级抹图 / 压缩注入之后新增的空 content。
  '+empty-content-guard' +
  // 同日第四处：诊断口径纠错。报「本轮实发 messages=N 条」原来数的是裁剪前的
  // projected —— 2026-10-30 那几次 001001005.400 里写的「实发 5452 条」就是裁剪前的数，
  // 而 5000 的上限早就在裁，实际发出去的远少于 5452。拿裁剪前的数字判断
  // 「是不是条数超了」会永久判错。现在统一读 body.messages（sentMessageCount）。
  '+diag-sent-count' +
  // 2026-11-29：选号策略扩成两级（余额最多优先 → 快见底的号先用掉）。
  // 这会改变「这一轮花哪个号的额度」，属于影响请求形状的改动，按上面的约定
  // 必须动这串 —— 否则热加载撞上 DUPLICATE_ADAPTER 时，戳不变就查不出新代码没进 llm。
  '+pick-nearly-empty' +
  // 2026-11-29 深夜：上面那一级被证否（它把十一号榨到 0 分、网关回 TM.00001050）。
  // 选号改回「均摊」：谁今天花得少先用谁 + 余额保护线。仍然影响花哪个号，所以再动戳。
  '+pick-even-spread' +
  // 2026-12-06：并发闸门名额 12->16、排队预算 90s->180s、拒绝时打 warn、/models 报 gate 账。
  // 影响的是「请求什么时候发出去」，属于请求形状，按约定动戳。
  '+gate-wait-180' +
  // 2026-12-06 深夜：输入预算闸门修正 —— 估算值系统性低估 16.7%（实测样本见
  // INPUT_HEADROOM_RATIO 的注释），6% 窗口余量盖不住，1M 窗口下放行的请求
  // 实际会到 107 万、撞 `input token limit is 1048576` 整轮打死。
  // 改成「窗口余量 2% + 估算侧按系数放大（下限 1.2、自适应到 1.5）」，
  // 并把超窗失败反推的比值下界并进 worstRatio。直接改变裁剪结果，必须动戳。
  '+estimate-scale-corrected' +
  // 2026-12-07：worstRatio 落盘恢复。原来它只活在内存里，重启归零 → 系数
  // 从实测 1.27 掉回下限 1.2，拿真实请求换来的公差每天白丢一次。
  // 恢复只准往上抬（见 restoreWorstRatio），所以热加载反复跑也不会出错。
  '+worst-ratio-restore' +
  // 2026-12-07（第二轮）：超窗不再直接整轮失败。
  //   · P0：上游回 81001 时按反推下界就地裁小重发一次（HTTP 400 与 SSE 流内两条通道
  //     都接），用户看不到「本轮运行失败」。为此把「取流 + 消费流 + 交 finish」整段
  //     包进 streamRetry 环，流内重发才有地方可去。
  //   · P1：估算放大系数按体积分段取（四段），段内样本不足或本段更坏就退回全局，
  //     只许放宽 —— 靠 P0 兜底才敢放宽。
  //   · P2：/models 露出 overshootShrinkCalls / lastOvershootShrink / bandRelax 账。
  '+overshoot-shrink-resend' +
  '+input-ratio-bands' +
  // 2026-12-08 修正（同一条链路上的四处，都不许单独回滚）：
  //   · 15% 保险步进真的进预算（buildGatePlan 收 budgetCap）—— 原来只传系数，
  //     那道保险被静默丢掉，第二次照样撞墙；
  //   · 主动放弃的流不再被「空回答」判定截断（streamDone = !streamShrunk）——
  //     否则自救走不到重发，用户看到的只是换了个错文案；
  //   · 分段放宽只认「真的多留了消息」（keptGain > 0）—— 原来 94 次里 88 次虚报；
  //   · bandRelax.globalScale 取放宽前的值，另记 relaxedScale —— 原来两个数混成一个。
  '+shrink-budget-cap' +
  '+band-relax-real-gain' +
  // 2026-12-08 第二轮（拿线上 304 次请求对账之后又抓到三处）：
  //   · 超自报的判据量纲错配（估算单位 vs 真实 token）→ 漏报约 21%；
  //   · 自救之后多裁掉的那一批没计入 trimmedCalls / lastTrim；
  //   · 被放弃的那一发不钉 failureCode → 账本多一条 ec=null 的无名红行。
  '+overdeclared-unit-mix' +
  '+shrink-trim-accounting' +
  // 2026-12-08：TLS alert 70 与「连接失败最终码」的修复（请求传输层形状变了，必须动戳）：
  //   · alert 70 三类码（ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION / ERR_TLS_INVALID_PROTOCOL_VERSION /
  //     EPROTO+SSL alert number 70）纳进 isConnectPhaseFailure → 连接没建起来，换新连接重打安全；
  //   · https-fetch 的 Agent 关掉 TLS 会话复用（maxCachedSessions: 0），旧 ticket 带不走新连接；
  //   · callUpstream 全域耗尽仍连接失败时包成 TRANSPORT，交给宿主 5 次退避，而不是裸码被
  //     normalize 成 UNKNOWN 一次判死。
  '+tls-alert70-retry' +
  '+connect-fail-transport' +
  // 2026-12-08：keep-alive 空闲上限修正（连接形状变了，必须动戳）。
  // 原来写的 freeSocketTimeout 是 agentkeepalive 私货、core Agent 不认，等于没生效；
  // 改用 agent 'free' 事件 + 定时器把空闲上限压到 60s，落在网关真实回收窗内。
  '+keepalive-idle-cap'+'+worst-ratio-decay'+'+samples-persist'+'+e2e-token-gate'+'+proven-floor-guard'+'+decay-min-drop'

// 撞 504 时自动降级的目标模型。选它是因为它 thinking='optional'（不会被强制思考拖满 60 秒）、
// context 524288、每千 output 仅 0.145 积分，是本机实测里唯一「又便宜又能吃长输入」的。
// 只降级一次：降完还撞 504 就说明不是模型慢，是真的太大，再换模型也是白扣积分。
const AUTO_DOWNGRADE_MODEL = 'deepseek-v4.1-flash-1017' // 2026-11-27 改：实测收 70.8万~89.4万，0.18x；原为 openpangu-2.0-flash

// 各模型的**实测**输入上限（不是目录声明的 contextWindow）。
// 为什么必须有这张表：闸门按 1M 统一裁，但降级目标 openpangu-2.0-flash 的真实
// 窗口只有它声明的一半左右 —— 2026-11-19 实测（ctxlimit_measure.mjs）：
//   actualPrompt=504020 → OK
//   585k 字符体积      → 3.1s 就回 `Tokenizer encode failed`（分词阶段就超了）
// 也就是说一份 90 万 token 的请求降到它头上**必然失败**，还会白扣一次积分。
// 没有实测过的模型不写在这里 —— 缺省按 INPUT_LIMIT_TOKENS（实测 1M 那条）算。
const MODEL_INPUT_LIMITS = {
  'openpangu-2.0-flash': 524288, // 声明值 524288，实测 504020 通过 / 585k 失败，取声明值偏保守
}
function inputLimitFor(modelId) {
  const measured = MODEL_INPUT_LIMITS[modelId]
  return typeof measured === 'number' && measured > 0 ? measured : INPUT_LIMIT_TOKENS
}

// 声明 context 可信的模型：这些模型自己报 202752，但**没有任何一条长输入实测**
// 证明它们能吃更多。闸门若按 1M 放行，等于把一个可能只有 20 万的窗口当 100 万用，
// 撞上去就是 504（APIG.0203 后端超时）或 81001 —— 用户 2026-11-19 那次整轮失败
// 就是这么来的（GLM-5.3，actualPrompt 约 64 万）。
// 反过来 flash 系有反证（声明 202752、实测收下 89 万），所以不在这里，走 1M。
// 想放开某个模型：先拿一条长输入真打一次验出边界，把结果写进 MODEL_INPUT_LIMITS。
const DECLARED_CONTEXT_TRUSTED = new Set([
  'glm-5.3',
  'kimi-k3',
  'Qwen3-VL-235B',
  'kimi-k2.6-vl',
])

// 声明 context 已被实测**推翻**的模型：它们自己报的窗口明显偏小，
// 但真打过包、收得下远大于声明的体积，所以不能按声明裁。
//   deepseek-v4.1-flash-1017：声明 202752，2026-11-19 起 40/40 条样本实收
//   70.8 万 ~ 89.4 万 token，一次 81001 都没回（见 INPUT_LIMIT_TOKENS 上方注释）。
// 放在这里的意义只有一个：让「体积超过自报窗口」的观测能分清**真风险**与**误报**。
// 闸门行为不受它影响 —— 这些模型本来就按 1M 兜底放行。
// 要往里加模型，先拿长输入真打一次，别凭印象。
const DECLARED_CONTEXT_REFUTED = new Set([
  'deepseek-v4.1-flash-1017',
  'deepseek-v4.1-flash',
])

// 闸门实际按谁裁：实测 > 可信声明 > 1M 兜底。三级顺序不能换 ——
// 实测值是打过真包的，比任何声明都硬。
// 返回来源而不是只看数值：以前调用方用 `limit !== INPUT_LIMIT_TOKENS` 反推
// 「是不是走了收紧」，那是在拿**值**猜**来源** —— 将来某个模型登记或声明正好
// 等于 1M，收紧明明走了却不计数。
function gateLimitInfoFor(model) {
  const measured = MODEL_INPUT_LIMITS[model.id]
  if (typeof measured === 'number' && measured > 0) return { limit: measured, source: 'measured' }
  if (DECLARED_CONTEXT_TRUSTED.has(model.id)) {
    const declared = contextWindowOf(model)
    if (typeof declared === 'number' && declared > 0) return { limit: declared, source: 'declared' }
  }
  return { limit: INPUT_LIMIT_TOKENS, source: 'fallback' }
}

// 只要数字的老口子。保留是因为断言脚本与 /models 的 modelInputLimits 都按数字用，
// 为一次观测升级去改 21 条断言不值当。
function gateLimitFor(model) {
  return gateLimitInfoFor(model).limit
}

// 闸门在线计数。为什么非要它：闸门是「不做声地少发几条」，效果看不出来 ——
// 请求照样成功、usage 照样有数，谁也不知道刚才到底裁没裁。
// 有了这三个数，`/models` 能直接回答「这道闸今天到底动过几次、最近一次裁了多少」。
// 进程内累计，重启归零（够用：热加载不重启，正是最需要观察的时段）。
const inputBudgetStats = {
  calls: 0,        // 经过闸门的请求数
  trimmedCalls: 0, // 真的裁过消息的请求数
  lastTrim: null,  // 最近一次裁剪的明细
  // 自校准采样：同一请求上「我估的」vs「上游回的」。见 usage 那段的注释。
  samples: [],     // 保留最近 INPUT_SAMPLE_CAP 条
  lastRatio: 0,    // 最近一次 真实/估算 的比值
  worstRatio: 0,   // 见过的最大比值（>1 表示我低估了，这是要盯的方向）
  // 从落盘接回来的那一个（2026-12-07 加）。单独存一格而不并进 worstRatio，
  // 是为了区分「这一进程实测到的」和「上一进程留下的」：worstRatio 只涨不跌，
  // 两者混在一起之后就永远分不出「今天没采到样本」还是「今天采到了但更差」。
  // 0 表示这一进程还没从落盘恢复过任何值。
  restoredRatio: 0,
  // 504 体积观测（2026-11-19 实测补的）：
  // GLM-5.3 在 actualPrompt=640036 时撞了 APIG.0203（网关 60 秒后端超时），
  // 而 flash-1017 同一体积只要 8.6 秒、到 832k 才 13 秒。
  // 说明「大请求被 504 掐断」不是 token 硬墙，而是**慢模型 + 大输入**共同踩到的时限，
  // 阈值因模型而异、且可能受当时网关负载影响。单次观测不足以定阈值，
  // 所以这里只记录「504 发生时的估算体积」，攒够样本再决定要不要加软上限。
  last504Estimate: null, // { at, phase, model, estimatedTokens, messages, tools, declaredContextTokens, overDeclaredContext }
  // 「这次要发的体积 > 模型自己声明的上下文窗口」的次数与最近一次明细。
  // 为什么单独记：闸门按**实测上限**放行（多数 1M），而模型表里的 context 是模型**自报**的窗口
  // （glm-5.3 只有 202752）—— 两者差 5 倍，所以「大请求被 504 掐断」的头号嫌疑是
  // 「发得比模型自报窗口还大」。但这条**只观测不裁**：flash-1017 实测声明 202752
  // 却收下了 totalTokens=1048574（见 INPUT_LIMIT_TOKENS 上方注释），
  // 按声明硬裁会把正常的大请求误伤。等样本够了再决定要不要加软上限、加在哪个模型上。
  overDeclaredCalls: 0,
  // 上面那个总数混了两件性质完全不同的事，看板据此吓人就会误报（2026-11-20 修）：
  //   - 真风险：声明窗口没被实测验证过，闸门却按 1M 放行 → 撞上就是 504 / 81001
  //   - 误报：模型声明得偏小，但已被实测推翻（DECLARED_CONTEXT_REFUTED）→ 发得比声明大是正常的
  // 生产上这两个数加起来才等于 overDeclaredCalls。
  overDeclaredRiskyCalls: 0,
  overDeclaredBenignCalls: 0,
  // 有多少次请求的闸门没走 1M 兜底，而是按实测值 / 可信声明裁的。
  // 用来回答「这条收紧到底有没有生效」，不用去翻日志。
  declaredGateCalls: 0,
  lastOverDeclared: null, // { at, model, estimatedTokens, declaredContextTokens, budgetTokens }
  // 收紧真的动手了的那一次：闸门按声明值裁，且确实裁掉了消息。
  // 为什么要单独记：收紧一旦生效，overDeclaredContext 就恒为 false（已经裁到声明值以内），
  // 「救了多少」恰恰在它有效的时候从看板上消失 —— 只剩这一个数能证明它没白装。
  // { at, model, source, limit, budgetTokens, declaredContextTokens, kept, trimmed, estimatedTokens }
  lastDeclaredTrim: null,
  // 自动降级记录（2026-11-21 加）。为什么要记：
  // 降级是**静默**的 —— 用户选的是 glm-5.3，撞 504 后适配器换到 openpangu-2.0-flash
  // 重发一次，响应里看不出换过模型（`model` 变量故意不改，被 20 处引用），
  // 用户只会觉得「这轮答案质量变差了」，却不知道是被换过模型的。
  // 这里记下 from→to、耗时与当时估算体积，让看板能回答「上一轮是不是被降级过」。
  downgradeCalls: 0,
  // { at, from, to, elapsedSecs, estimatedTokens }
  lastDowngrade: null,
  // 上一轮的思考/正文成本快照（2026-11-23 加）。给看板画
  // 「上轮：思考 N 字 · 等正文 X.Xs · 正文 M 字 · 思考占输出 R%」那一行。
  //
  // 为什么记这个：用户只会说「感觉出字变慢了」，但慢有三类来源 ——
  //   ① 模型在思考（思考 token 算进 max_tokens、照扣积分，屏幕上什么都看不到）
  //   ② 网关拥堵
  //   ③ 上下文太大，预处理慢
  // 不摊开数字就只能靠猜，而猜错会往错的方向改配置。
  // 实测（同题 mt=4000 flash-1017）：开思考等正文 9084ms、关思考 2407ms。
  //
  // 形状：{ at, model, reasoningChars, textChars, reasoningLoopDetected,
  //         reasoningLoopChars, ttfcMs, totalMs, reasoningTokens,
  //         completionTokens, reasoningShare }
  // 字段缺一律 null，**不填 0** —— 0 会被读成「确认没思考」。
  lastTurn: null,
  // 历史里 id 为空的工具调用被丢掉的次数（2026-11-28 加）。
  // 为什么记：这类调用一旦发出去，网关会自己编一个 `${函数名}:${序号}` 当 id，
  // 而工具结果带的是宿主原 id，两边对不上 → 81001.400 且会话永久中毒。
  // 丢了是对的，但必须能看见「丢过几次」，不然历史突然少一条调用会像灵异事件。
  droppedAnonymousToolCalls: 0,
  // 按体积分段放宽生效的次数与最近一次明细（2026-12-07 加，P1）。
  // 为什么必须记账：分段是**在不放宽就会被全局最坏系数白裁掉**时才会触发，
  // 它救回来的消息量看不见（请求照样成功），只有这个计数能证明它没白装。
  bandRelaxCalls: 0,
  // { at, model, band, bandWorst, bandSamples, globalScale, relaxedScale, keptGain, budgetTokens, estimateBudgetTokens }
  lastBandRelax: null,
  // 超窗后「就地裁小再重发」生效的次数与最近一次明细（2026-12-07 加，P0）。
  // 这是本条链路上的最后一道防线：一旦生效，用户看到的是「正常回答」而不是
  // 「本轮运行失败」。同样必须记账 —— 否则「为什么这轮没报错但历史变短了」
  // 会变成无法解释的现象。
  overshootShrinkCalls: 0,
  // { at, model, phase, fromScale, toScale, beforeTokens, afterTokens, trimmed, impliedFloor, round }
  lastOvershootShrink: null,
  // worstRatio 衰减账（2026-12-09 加）。为什么要记：衰减是**放宽**行为，
  // 放宽而不留痕，下次撞墙就无从判断「是不是衰减过头了」。见 decayWorstRatio。
  decays: 0,
  // { at, model, from, to, bufferMax, samples }
  lastDecay: null,
  // 上游**证明过**的下界（2026-12-09 加）。
  //
  // 为什么必须单独记：worstRatio 有两个来源，量纲完全不同 ——
  //   ① 自校准样本（actual/estimated）：这是**测量值**，样本滚出窗口就失去支撑；
  //   ② 超窗反推下界（limit/estimated）：这是**上游亲口否证过的事实**，
  //      「这一发就是超了」，它不随样本滚出而失效。
  //
  // 衰减只能对 ① 生效。不分开记的话，衰减会把 ② 一起削掉，于是
  // 「抬回 1.44 → 40 条样本后衰减到 1.23 → 再撞一次超窗 → 又抬回 1.44」
  // 形成一个以样本窗口为周期的振荡，每次振荡都要白付一次超窗重发。
  // 2026-12-09 线上就是这么撞出来的：restoredRatio 1.4444 被衰减 2 次到 1.2288。
  provenFloor: 0,
}
const INPUT_SAMPLE_CAP = 40

// 衰减的相对阈值：降幅不到这个比例就当没降。
//
// 为什么需要：floor 由缓冲最大值算出，缓冲每来一条新样本就微动，
// 不加阈值会无限追着它走 —— 实测线上 decays 从 3 涨到 4 而 worstRatio
// 只掉了万分之四，代价是每轮请求都重写一次状态文件。
// 0.5% 的位置：真实的样本换代会让 floor 移动百分之一以上，缓冲抖动只有万分之几。
const DECAY_MIN_DROP_RATIO = 0.005

// worstRatio 的衰减（2026-12-09 加）。
//
// ## 为什么需要
//
// `worstRatio` 原来是纯单调的：新样本更坏就抬，永不下降。它的本意是
// 「这台机器上估算器最坏低估了多少」，可它记的是**历史最大值**，不是
// 「现在大概低估多少」。两者在样本滚出环形缓冲之后就分叉了。
//
// 本机实测（2026-12-09）：worstRatio = 1.2126（落盘恢复的），而当时
// 40 条环形缓冲里的最大比值只有 1.1197 —— 那个 1.2126 的样本早就滚出去了，
// 值却永久留下。代价是可算的：
//
//   估算侧预算  僵值 755586  vs  新鲜 801724
//   每次请求白裁 6.1% 的可用上下文
//
// 为一条已经不在窗口里的历史观测，持续付出 6.1% 的上下文，这笔交易方向是反的。
// 而且现在有超窗自救兜底（`applyOvershootShrink`）：真的再撞一次墙，
// 它会当场反推下界并重发，不会整轮失败 —— 也就是说「保守」的边际收益
// 已经被自救吃掉了，而它的代价（白裁）还在全额支付。
//
// ## 规矩
//
// 三条，缺一不可，否则会退化成「噪声抖动」：
//   ① **缓冲必须满**。没满说明还在攒，此时的最大值不代表分布，衰减等于赌博。
//   ② 必须**连续**低于阈值 —— 用「缓冲满 + 最大值低」同时成立来近似，
//      因为缓冲本身就是最近 40 条的滑动窗口；窗口满且最大值低，就是
//      连续 40 条都没再见到那个高度。
//   ③ 衰减有下限，且衰减后仍留 5% 缓冲（`×1.05`），与抬升用的是同一个系数。
//
// 返回 `{ next, decayed, bufferMax, reason }`，纯函数，便于单独断言。
function decayWorstRatio(worstRatio, samples, cap, provenFloor) {
  const current = Number.isFinite(worstRatio) && worstRatio > 0 ? worstRatio : 0
  const list = Array.isArray(samples) ? samples : []
  const limit = Number.isFinite(cap) && cap > 0 ? cap : INPUT_SAMPLE_CAP
  // 上游证明过的下界：衰减的**硬地板**。
  //
  // 见 inputBudgetStats.provenFloor 的注释：超窗反推出来的那个数不是测量值，
  // 是「这一发确实超了」的直接证据。样本滚出窗口不代表它失效 ——
  // 同样的历史再发一次还是会撞同一堵墙。所以衰减不许把它削掉，
  // 否则会形成一个以样本窗口为周期的振荡，每次都要白付一次超窗重发。
  const floorByProof = Number.isFinite(provenFloor) && provenFloor > 0 ? provenFloor : 0
  if (list.length < limit) {
    return { next: current, decayed: false, bufferMax: 0, reason: 'buffer-not-full' }
  }
  let bufferMax = 0
  for (const sample of list) {
    if (!sample || typeof sample !== 'object') continue
    const est = sample.estimated
    const actual = sample.actual
    if (!(Number.isFinite(est) && est > 0) || !(Number.isFinite(actual) && actual > 0)) continue
    const ratio = actual / est
    if (ratio > bufferMax) bufferMax = ratio
  }
  if (!(bufferMax > 0)) {
    return { next: current, decayed: false, bufferMax: 0, reason: 'no-usable-samples' }
  }
  // 缓冲最大值 ×1.05 之后仍**明显**低于当前值，才说明当前值确实没样本支撑了。
  // 但目标不许低于「上游证明过的下界」—— 那一条不是样本能推翻的。
  const byBuffer = Math.max(bufferMax * 1.05, INPUT_ESTIMATE_FLOOR)
  const floor = Math.max(byBuffer, floorByProof)
  //
  // ⚠️ 「明显」这两个字是必须的（2026-12-10 线上撞到）。
  //
  // 原来判据是 `floor < current - 1e-9` —— 只要差一点点就衰减。而 floor 是
  // 缓冲最大值算出来的，缓冲每来一条新样本、滚掉一条旧样本，最大值就会微动，
  // 于是「衰减到 floor → 下一条样本让 floor 再降一点 → 又衰减」无限追下去。
  //
  // 实测后果：线上 `decays` 从 3 涨到 4、worstRatio 从 1.2266 掉到 1.2264 ——
  // 每次都只差万分之几，但每一次都会：① 把 decays 计数 +1（这个数就没意义了，
  // 它本该回答「真正放宽过几次」）；② 改写 lastDecay → 落盘指纹变化 →
  // **每轮请求都重写一次状态文件**。
  //
  // 所以加一道相对阈值：降幅不到 0.5% 就当没降。0.5% 是「比噪声大、比真实变化小」
  // 的位置 —— 真实的样本换代会让 floor 移动百分之一以上，缓冲抖动只有万分之几。
  if (!(floor < current * (1 - DECAY_MIN_DROP_RATIO) - 1e-9)) {
    return { next: current, decayed: false, bufferMax, reason: 'still-supported' }
  }
  return { next: floor, decayed: true, bufferMax, reason: 'decayed', heldByProof: floorByProof > byBuffer }
}

function contextWindowOf(model) {
  // 仅供 toModelInfo / 目录展示，语义与改动前一致（202752 兜底）。
  if (model && typeof model.context === 'number' && model.context > 0) return model.context
  return 202752
}

// 一条 OpenAI 形状消息的 token 估算。算不准没关系，方向必须是「宁可高估」。
// 固定的结构开销按 8 token 计（role、JSON 键名、分隔符；实测每条 10–20 token
// 量级，这里取小值 —— 消息条数由另一道「条数闸门」兜，本闸门专注内容体积）。
function messageCostTokens(message) {
  if (message === null || typeof message !== 'object') return 0
  let tokens = 8
  if (typeof message.content === 'string') tokens += estimateTokensOfText(message.content)
  else if (message.content !== undefined) tokens += estimateTokensOfJson(message.content)
  if (Array.isArray(message.tool_calls)) {
    const calls = estimateTokensOfJson(message.tool_calls)
    // 序列化不了就按「很大」算，宁可多丢。
    tokens += calls > 0 ? calls : 4096
  }
  if (typeof message.tool_call_id === 'string') tokens += estimateTokensOfText(message.tool_call_id)
  // 图片块按保守配额计入（见 imageCostTokens 的注释）：不解码也要算上它。
  tokens += imageCostTokens(message)
  return tokens
}

// 消息里的图片块，在**不解码**的前提下给一个保守的 token 代价。
//
// 为什么需要：`textOf` 只认 type==='text'，图片块会被算成 0 —— 闸门因此会低估
// 一份含图请求的体积，裁得不够，最后仍然撞上游的墙。
// 而如果为了算准就先解码所有历史图片，又会在「这张图本来就要被裁掉」时白做
// 一次读盘 + 缩放 + base64（历史越长、图越多，浪费越大，实测这步是异步串行的）。
//
// 折中：按**每张图的最大配额**估（尺寸上限 2048×2048、字节上限 2 MiB）。
// 视觉模型的图片计费本来就按「图块」算，一张图约 1k–1.5k token 量级；
// 这里取每张 1600 token（比 1.5k 略高，方向是宁可高估）。
// 上限按 IMAGE_MAX_PER_MESSAGE 封顶：单条消息超过这个数的图本来就会被换成占位文字。
const IMAGE_TOKENS_EACH = 1600
function imageCostTokens(message) {
  if (!message || !Array.isArray(message.content)) return 0
  let n = 0
  for (const block of message.content) {
    if (block && block.type === 'image') n += 1
  }
  if (n === 0) return 0
  return Math.min(n, IMAGE_MAX_PER_MESSAGE) * IMAGE_TOKENS_EACH
}

// 预算 = 窗口 − 输出预留 − 余量。输出预留必须扣：defaultMaxTokens 是宿主从
// 窗口里留给模型的，输入把这块吃掉，上游会判「输入超限」或直接截断回答。
function inputBudgetTokens(contextWindow, reservedCompletionTokens) {
  const window = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 202752
  const reserve = Number.isFinite(reservedCompletionTokens) && reservedCompletionTokens > 0 ? reservedCompletionTokens : 0
  const headroom = Math.floor(window * INPUT_HEADROOM_RATIO)
  return Math.max(1024, window - reserve - headroom)
}

/**
 * 把「按窗口算出的预算」换算成「按**估算单位**算的预算」。
 *
 * 估算器（{@link estimateTokensOfText}）输出的数比上游真实 prompt token 小，
 * 所以同一个数字在两边含义不同：预算是真实 token 的上限，而裁剪函数比较的是
 * 估算值。直接把两者相等，等于把误差当成免费额度送出去了 —— 2026-12-06
 * 那次 `input token limit is 1048576` 就是这么来的（算式见 INPUT_HEADROOM_RATIO）。
 *
 * 这里把真实-token 预算除以估算放大系数，得到估算侧该遵守的上限：
 * 估 1.0 token 就当它占 1.2 个真实 token，于是估算值到 76.7 万就停手，
 * 换算回真实约 91.9 万，落在 1M 墙以下。
 *
 * ⚠️ **不改 `estimatedSentTokens` 本身**：那个数要和上游回来的真实 usage 对拍
 * （见 usage 段的 samples），一旦被放大就再也测不出系数准不准了。
 * 只在这里把预算缩掉，观测口径保持原始。
 */
function estimateSideBudget(realBudgetTokens, scale) {
  const s = Number.isFinite(scale) && scale > 0 ? scale : 1
  return Math.max(1024, Math.floor(realBudgetTokens / s))
}

/**
 * 把「模型输入上限 + 本轮输出预留 + 已观测到的最坏低估」一次算成三个数：
 *
 * - `budgetTokens`：**真实 token** 口径的预算（窗口 − 输出预留 − 余量）。
 *   写文案、算账、判断降级装不装得下，都用它。
 * - `estimateScale`：这一轮该用的估算放大系数（见 {@link inputEstimateScale}）。
 * - `estimateBudgetTokens`：**估算单位**口径的预算，直接喂给 `capMessagesByTokenBudget`。
 *
 * ## 为什么抽成一个函数而不是就地写三行
 *
 * 2026-12-06 深夜那版修正第一稿就是就地写三行，随后写变异验证时发现：
 * 把主流程那一行的 `estimateSideBudget(...)` 改回 `budgetTokens`，
 * 测试**全绿** —— 因为测试只验了算术，没有任何东西盯着「主流程真的用了它」。
 * 那是本仓库登记过的假守卫形态（测的是「函数算得对」而不是「闸门用了它」）。
 * 抽成一个被主流程与测试**共同调用**的入口后，那个变异体才会变红。
 *
 * ⚠️ 不要把这几个数各自在别处再算一遍 —— 同语义两套判据必然漂移。
 */
function resolveGateBudget(modelInputLimit, reservedCompletionTokens, worstRatio, scaleOverride) {
  const budgetTokens = inputBudgetTokens(modelInputLimit, reservedCompletionTokens)
  const estimateScale = Number.isFinite(scaleOverride) && scaleOverride > 0
    ? Math.min(INPUT_ESTIMATE_CAP, Math.max(INPUT_ESTIMATE_FLOOR, scaleOverride))
    : inputEstimateScale(worstRatio)
  const estimateBudgetTokens = estimateSideBudget(budgetTokens, estimateScale)
  return { budgetTokens, estimateScale, estimateBudgetTokens }
}

/**
 * 带体积分段放宽的闸门（2026-12-07 加，P1）。
 *
 * 为什么需要「裁两遍」：分段要用**这一发真实的估算体积**来选段，而体积要裁完才知道。
 * 所以先用全局最坏系数裁一遍拿到体积，若该段的样本足够、且本段系数更低（= 更宽松），
 * 就用本段系数重算预算再裁一遍。
 *
 * 只在**放宽**时重裁，所以第二遍永远只会留下更多消息，不会有第三遍的需求；
 * 段内样本不足或本段更坏时，第二遍根本不会发生。
 *
 * 返回 `{ capped, gate, band, relaxPass }`：
 *   · `gate` 是最终生效的那组 `{ budgetTokens, estimateScale, estimateBudgetTokens }`
 *   · `band` 说明裁决依据（见 inputEstimateScaleForVolume）
 *   · `relaxPass` 是 boolean，标出「这一轮确实因为分段放宽重裁过」，给账本用
 */
function gateProjectedByVolume(projected, tools, modelInputLimit, reservedOutput, worstRatio, samples) {
  const gate = resolveGateBudget(modelInputLimit, reservedOutput, worstRatio)
  const capped = capMessagesByTokenBudget(projected, tools, gate.estimateBudgetTokens)
  const pick = inputEstimateScaleForVolume(worstRatio, capped.estimatedTokens, samples)
  if (!pick.band.used || !(pick.scale > 0) || !(pick.scale < gate.estimateScale)) {
    return { capped, gate, band: pick.band, relaxPass: false }
  }
  // 第一遍根本没裁过 —— 那就没有「放宽救回来」这回事。
  //
  // 2026-12-08 线上撞到的误判：94 次请求里 88 次被记成 relaxPass。
  // 原因是分段放宽的判据只看了「本段系数更低」，没看「第一遍是否真的裁过」。
  // 短会话（估算 20 万上下、落在 150k-400k 段）本来就一条都不用裁，
  // 第二遍自然也不会多留任何消息 —— 可计数器照样 +1。
  // 后果是把一个「几乎从不发生」的事件报成「几乎每轮都发生」，
  // 那条优化的真实价值（救回多少条消息）被彻底埋掉。
  if (!(capped.trimmed > 0)) {
    return { capped, gate, band: pick.band, relaxPass: false }
  }
  const relaxedGate = resolveGateBudget(modelInputLimit, reservedOutput, null, pick.scale)
  // 预算变大才需要重裁；变小说明算错了，退回第一遍。
  if (!(relaxedGate.estimateBudgetTokens > gate.estimateBudgetTokens)) {
    return { capped, gate, band: pick.band, relaxPass: false }
  }
  const relaxedCap = capMessagesByTokenBudget(projected, tools, relaxedGate.estimateBudgetTokens)
  // 只剩「真的多留了消息」才算放宽生效。裁两遍而条数一样，等于白算一遍 ——
  // 那不该进账本，否则「救过几次」这个数永远虚高。
  if (!(relaxedCap.ok !== false && relaxedCap.messages.length > capped.messages.length)) {
    return { capped, gate, band: pick.band, relaxPass: false }
  }
  return { capped: relaxedCap, gate: relaxedGate, band: pick.band, relaxPass: true, keptGain: relaxedCap.messages.length - capped.messages.length }
}

// 超窗之后该收缩到多大（2026-12-07 加，P0 的核心算式）。
//
// 场景：这一发按估算侧预算裁过、还是被上游回 81001（input token limit is 1048576）。
// 那一刻能确定一件事：**真实 prompt > 该模型的输入上限**。而上游不给 usage，
// 所以「真实/估算」这个比值本身测不到，只能推一个下界：
//
//     impliedFloor = limit / estimatedSent
//
// 于是真实的比值 ≥ impliedFloor，下一发按 impliedFloor × 1.05 折算预算，
// 理论上就能压到墙下。但下界不是等号：估算器在长 payload 上可能严重非线性，
// 一次不够就再让一步 —— 所以下面还给一个**保险步进**：把本次估算体积乘 0.85。
// 两者取更小的那个预算，宁可多裁一点，也不要同一轮连续撞两次墙。
//
// 返回 `{ scale, estimateBudgetTokens, reason }`：
//   · `impliedFloor <= 0`（没算出下界）或 `estimatedSentTokens <= 0` 时给 `scale = null`，
//     调用方据此判定「没有可用信息、别重发」；
//   · 参数齐全时 `scale` 一定 > 当前系数（否则收缩没有意义）。
const OVERSHOOT_SHRINK_STEP = 0.85
const OVERSHOOT_SAFETY = 1.05

/**
 * @param inputLimitTokens     该模型的输入上限（真实 token，与闸门同源）
 * @param reservedCompletionTokens 本轮输出预留（与闸门同源，别传 0）
 * @param estimatedSentTokens  这一发**实际发出去**的估算体积
 * @param currentScale         这一轮用的系数
 */
function planOvershootShrink(inputLimitTokens, reservedCompletionTokens, estimatedSentTokens, currentScale) {
  const limit = Number.isFinite(inputLimitTokens) && inputLimitTokens > 0 ? inputLimitTokens : 0
  const sent = Number.isFinite(estimatedSentTokens) && estimatedSentTokens > 0 ? estimatedSentTokens : 0
  const current = Number.isFinite(currentScale) && currentScale > 0 ? currentScale : INPUT_ESTIMATE_FLOOR
  if (!(limit > 0) || !(sent > 0)) {
    return { scale: null, estimateBudgetTokens: null, impliedFloor: 0, reason: 'no-measurement' }
  }
  const impliedFloor = limit / sent
  // 下界已经小到「说明这次超窗跟估算无关」（比如工具定义单独就超了）——
  // 继续抬系数只会把闸门卡死，交给调用方老实报错。
  if (!(impliedFloor > current)) {
    return { scale: null, estimateBudgetTokens: null, impliedFloor, reason: 'floor-not-worse' }
  }
  const byFloor = impliedFloor * OVERSHOOT_SAFETY
  // 预算仍走 resolveGateBudget（同一套算式，不另写一份），系数用 override 传进去。
  const gateByFloor = resolveGateBudget(limit, reservedCompletionTokens, null, byFloor)
  // 保险步进：按这一发实际估算体积再缩 15%。下界是推出来的，估算器在长 payload 上
  // 可能非线性，「刚好够」等于赌第二次；宁可多裁一点换一次成功。
  const budgetByStep = Math.max(1024, Math.floor(sent * OVERSHOOT_SHRINK_STEP))
  const estimateBudgetTokens = Math.min(gateByFloor.estimateBudgetTokens, budgetByStep)
  // 系数回到「与最终预算自洽」的值：预算 = 真实预算 / 系数。
  const scale = Math.min(
    INPUT_ESTIMATE_CAP,
    Math.max(current, byFloor, gateByFloor.budgetTokens / estimateBudgetTokens),
  )
  return { scale, estimateBudgetTokens, impliedFloor, reason: 'ok' }
}

// 裁完上下文后必须做的一次配对：丢掉「已没有 tool 结果回应」的 assistant tool_calls。
//
// 2026-11-28 实测：一条会话（session-c6110bb1）在 85.8 万输入 token 上连续三轮报
//   InferHub.ModelArts.81001.400: an assistant message with 'tool_calls' must be
//   followed by tool messages responding to each 'tool_call_id' (hindsight_search_pages:0)
// 之后每轮都 400 —— 会话永久不可用（历史里那条矛盾一直跟着走）。
//
// 那一段的根因链是三个 bug 叠在一起，缺一个都不会出事：
//   ① 本文件的 token 预算裁剪把一条**体积很大的 tool 结果**跳过，却把体积小的
//      assistant（带 tool_calls）留下了 —— 历史这时的确是矛盾的；
//   ② 这个配对函数当时已经存在，也确实把 tool_calls 摘掉了，但它**只改字段不改条数**
//      （有正文的 assistant 摘完还是那一条），于是 capMessagesByTokenBudget 末尾那句
//      `if (out.length === messages.length && skipped === 0) return { messages }`
//      把**原始未修复的数组**又还给了调用方；
//   ③ 主流程只在 `capped.trimmed > 0` 时把结果写回 body.messages，而 ② 报的 trimmed
//      正好是 0 —— 于是发出去的还是 projected，孤儿 tool_calls 原样上网关。
//
// 现在两道口都堵了：②用引用比较判定「改过」，③无条件用 capped.messages。
//
// 本函数自身的语义：收集保留下来的 tool 结果的 id；assistant 的 tool_calls 只留
// 这些 id，一条都不剩时把该 tool_calls 字段摘掉（有正文就保留正文，纯工具消息则整条丢）。
// 有改动返回**新数组**，没改动返回**入参本身** —— 调用方靠这个引用判断「修过没有」。
function dropUnansweredToolCalls(messages) {
  if (!Array.isArray(messages)) return messages
  const answered = new Set()
  for (const m of messages) {
    if (m && m.role === 'tool' && typeof m.tool_call_id === 'string') answered.add(m.tool_call_id)
  }
  const out = []
  let changed = false
  for (const m of messages) {
    if (m && m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      const calls = m.tool_calls.filter((c) => c && typeof c.id === 'string' && answered.has(c.id))
      if (calls.length === m.tool_calls.length) {
        out.push(m)
        continue
      }
      changed = true
      if (calls.length === 0) {
        if (typeof m.content === 'string' && m.content.length > 0) {
          const rest = { ...m }
          delete rest.tool_calls
          out.push(rest)
        }
        continue
      }
      out.push({ ...m, tool_calls: calls })
      continue
    }
    out.push(m)
  }
  return changed ? out : messages
}

// 按 token 预算裁投影后的消息。保开头 system + 保最新一段，切口落在中间；
// 切口处声明方已被裁掉的 tool 结果一并丢掉（网关对此宽容，但自相矛盾的历史不该发）。
// 反向的「声明方还在、结果被跳过」更致命（网关 400 且会话中毒），由 dropUnansweredToolCalls 兜住。
// ok=false 表示「连最新一条 + 工具定义都塞不进预算」——调用方必须报错，不许硬发。
function capMessagesByTokenBudget(messages, tools, budgetTokens) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { messages, trimmed: 0, skipped: 0, estimatedTokens: 0, ok: true }
  }
  const budget = Math.max(1024, Math.floor(budgetTokens))
  const toolsTokens = estimateTokensOfJson(tools)
  let head = 0
  while (head < messages.length && messages[head] && messages[head].role === 'system') head += 1
  let headTokens = 0
  for (let i = 0; i < head; i += 1) headTokens += messageCostTokens(messages[i])
  const fixedTokens = Math.ceil(toolsTokens + headTokens)
  // system + 工具定义自己就超预算：留哪条都没用，直接判不通过。
  if (toolsTokens + headTokens > budget) {
    return { messages, trimmed: 0, skipped: 0, estimatedTokens: fixedTokens, ok: false }
  }
  let totalTokens = toolsTokens + headTokens
  const kept = []
  // 从最新往回收，遇到塞不下的**单条**就跳过它（不是整段停止），继续收更旧的。
  //
  // 为什么不能直接 break：一条巨大的 tool 结果（几十万字符的日志、
  // 一次 read 的大文件）挡在中间时，break 会把「比它更新」的所有消息一起丢掉 ——
  // 而更新的那些往往正是当前这一步要用的。跳过单条能保住更多近处上下文。
  //
  // 代价：中间会留下空洞（某条 assistant 的 tool_call 被跳掉，而它的结果还留着），
  // 所以下面照旧按 keptCallIds 清掉悬空 tool 结果；
  // 另外被跳过的那条如果带 tool_calls，它的结果也会一起被清掉 —— 两边一致。
  let skipped = 0
  for (let i = messages.length - 1; i >= head; i -= 1) {
    const message = messages[i]
    // 跳过一条被跳过的 assistant 的 tool 结果没有意义（它的声明方不在），
    // 但这里先照收，最后统一按 keptCallIds 清 —— 逻辑只有一处，好核对。
    const cost = messageCostTokens(message)
    if (totalTokens + cost > budget) {
      skipped += 1
      continue
    }
    totalTokens += cost
    kept.push(message)
  }
  kept.reverse()
  // 一条新的都留不下：最新消息自己就超了，报错比硬发好。
  if (kept.length === 0) {
    return { messages, trimmed: messages.length - head, skipped, estimatedTokens: fixedTokens, ok: false }
  }
  let out = messages.slice(0, head).concat(kept)
  const keptCallIds = new Set()
  for (const m of out) {
    if (m && m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const call of m.tool_calls) {
        if (call && typeof call.id === 'string') keptCallIds.add(call.id)
      }
    }
  }
  out = out.filter((m) => !m || m.role !== 'tool' || keptCallIds.has(m.tool_call_id))
  // 关键：被跳过的大 tool 结果会让上面的 assistant tool_calls 变成「无人回应」，
  // 网关对此是硬 400（见 dropUnansweredToolCalls 注释）。必须双向配平。
  const beforeFix = out
  out = dropUnansweredToolCalls(out)
  // 什么都没裁就原样返回**同一个数组**：闸门每轮都在跑，能不动就不动，
  // 也省得调用方拿到一份看似变了、其实没变的新数组。
  //
  // 但「摘掉 tool_calls」不算「什么都没变」：带正文的 assistant 被摘掉 tool_calls 后
  // **条数不变**（只有纯工具消息才会整条消失），只看 length 会把这次修复当成没发生、
  // 把原始数组还回去 —— 历史里的孤儿 tool_calls 就会原样发出去，网关 400 到会话废掉。
  // dropUnansweredToolCalls 有改动时返回新数组，所以用引用比较判定，别用长度。
  const fixedByPairing = out !== beforeFix
  if (!fixedByPairing && out.length === messages.length && skipped === 0) {
    return { messages, trimmed: 0, skipped: 0, estimatedTokens: Math.ceil(totalTokens), ok: true }
  }
  return {
    messages: out,
    trimmed: messages.length - out.length,
    // skipped = 因单条过大而被跳过的条数（不一定是裁掉总数的全部，
    // 因为悬空 tool 结果也会被清掉）。分开报，方便判断是不是「一条巨无霸卡住」。
    skipped,
    estimatedTokens: Math.ceil(totalTokens),
    ok: true,
  }
}

// 把投影后的消息裁到条数上限以内，并保证输出里没有悬空的 tool 结果。
//
// 裁剪 = 保开头 system + 保最新一段对话，切口落在中间。切口处的 tool 结果
// 若声明方已被裁掉，就是悬空引用 —— 实测网关对此宽容（J2 悬空 id / J3 头部
// 孤立 tool / J5 顶格+幽灵结果，2026-10-31 全部 200），但自相矛盾的历史不该
// 发出去，而且头部跳过会把整段尾部 tool 结果（含最新一条）一起跳掉，牺牲
// 保最新。所以统一交给下面的清除逻辑：收集保留的 call id，把引用已裁掉
// call 的 tool 结果一并丢掉。
//
// 开头的 system 一律保留：网关对 system 的位置敏感（`projectMessages`
// 里第一条即使空也发，就是为了这个），而且它不是可裁的对话历史。
function capProjectedMessages(projected, limit) {
  if (!Array.isArray(projected) || projected.length <= limit) return projected
  let head = 0
  while (head < projected.length && projected[head].role === 'system') head += 1
  // 开头 system 自己就把配额吃满（≥limit 条，现实里不会出现，防御性处理）：
  // 只保第一条 system，其余配额全部让给最新消息 —— 否则只能裁最新留最老，
  // 方向就反了。
  if (head >= limit) head = 1
  let start = projected.length - (limit - head)
  if (start < head) start = head
  let out = projected.slice(0, head).concat(projected.slice(start))
  const kept = new Set()
  for (const m of out) {
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const c of m.tool_calls) {
        if (c && typeof c.id === 'string') kept.add(c.id)
      }
    }
  }
  out = out.filter((m) => m.role !== 'tool' || kept.has(m.tool_call_id))
  out = dropUnansweredToolCalls(out)
  // 按上面的构造 out.length ≤ limit 恒成立；若未来改动破坏了这一点，
  // 原地重裁一遍，而不是把一个必被 413 的请求发出去。
  return out.length > limit ? capProjectedMessages(out, limit) : out
}

// 模型清单的缓存时长。listModels 会被 GUI 的目录构建反复调用，
// 每次打网关太浪费，缓存 5 分钟。
const CATALOG_TTL_MS = 5 * 60 * 1000

// —— 思考死循环止损 ——
//
// 背景：码道的思考 token 算在 max_tokens 里、且照扣积分。如果模型在思考阶段
// 开始复读同一段话，它会一直想到预算耗尽，交出 0 字正文 —— 钱花了，话没说。
//
// 判据为什么这么保守：GitHub 上 dsh-account-hub 那篇 reasoning-loop-guard 用的
// 是「尾部 3000 字符内非空行数 ≥ 40 且去重行比例 < 0.35」。我拿本机真实输出
// 量过（_codearts_probe/loop_baseline.mjs，三道长推理题）：
//   kimi-k3    思考 11208 字 → 尾部去重比例 1.000
//   kimi-k3    思考  1293 字 → 1.000
//   glm-5.3    思考 27215 字 → 1.000
// 正常输出去重比例是 1.000，而那套判据要求 < 0.35 —— 差 3 倍，永远触发不了。
// 更要紧的是反过来：任何「行重复率」判据都会误杀代码、表格、列表这些
// **本来就该重复**的输出，所以这里不碰去重率。
//
// 这里只认一件事：**同一段文字原样连着复读**。
// 真的死循环是「我理解用户想要…我理解用户想要…」这种逐字重复；
// 正常人写东西不会连续原样重复同一段。
//
// 两条通道，各自防一种误判：
//   通道一（长段）：单段 ≥240 字、原样重复 3 次 → 720 字纯复读。
//            这条对结构化文本安全：代码块/表格/列表的行虽然同构，但**内容不同**，
//            整段原样重复 3 次不会出现在正常输出里（实测 4 遍重复的代码块、
//            60 行表格、80 条同构列表，全部 0 命中）。
//   通道二（短句）：单段 ≥24 字、原样重复 **12** 次 → 至少 288 字纯复读。
//            加这条是因为 2026-10-28 自测发现第一版漏了最常见的形态：
//            短句复读（「我理解用户想要…」39 字 × 20 次）在 240 字的下限上
//            直接被跳过，判据形同虚设。
//            要求重复 12 次而不是 3 次，是为了避开列表/表格：那种东西每行
//            内容都不同，凑不出「同一行原样 12 次连续」。
//
// 两条都用「原样逐字相等」，不做任何模糊匹配 —— 宁可漏一次，
// 也不要把正常输出掐掉（用户原话：别误判）。
const LOOP_LONG_SEG = 240
const LOOP_LONG_TIMES = 3
const LOOP_SHORT_SEG = 24
const LOOP_SHORT_TIMES = 12
// 短句通道的段长上限。**必须有上限**：不加的话，一段 360 字的原文重复 2 次
// 会从「12 次 × 60 字」这个角度被短句通道判成循环 —— 那是误判。
// 2026-10-28 自测就是这个 FAIL：「长段只复读 2 次（不该抓）」被抓了。
// 上限取 80 字：超过 80 字就不算「短句」，交给长段通道按 3 次判。
const LOOP_SHORT_MAX_SEG = 80
// 通道三（碎句）：8-23 字的小片段 × 20 次。
// 加这条是因为实测发现 17 字的短语复读 20 次抓不到（低于短句下限 24）——
// 而思考陷入循环时，循环单元常常就是「我理解用户想要…」这种一两句话。
// 为什么要求 20 次：列表项（「- 检查项 3：确认这一项配置正确」）也是这个长度，
// 但列表每行内容不同、凑不出「同一行原样连续 20 次」。20 × 8 字 = 160 字的
// 纯复读，正常输出里不可能出现。
// 下限取 8 字而不是更低：再低就会撞上「是的。」「好的。」这一类合理的口头重复，
// 而且 8 字 × 20 次 = 160 字，已经能确认是病态了。
const LOOP_TINY_SEG = 8
const LOOP_TINY_TIMES = 20

/**
 * 在给定文本尾部找「同一段原样连续重复」。找到就返回那段文字的长度，否则 0。
 * 只用于思考流（正文里真有人写重复的模板，不该管）。
 */
function detectTailRepeats(text) {
  if (typeof text !== 'string') return 0
  // 通道一：长段（≥240 字）× 3
  const long = findTailRepeat(text, LOOP_LONG_SEG, 1200, LOOP_LONG_TIMES)
  if (long > 0) return long
  // 通道二：短句（24–80 字）× 12
  const short = findTailRepeat(text, LOOP_SHORT_SEG, LOOP_SHORT_MAX_SEG, LOOP_SHORT_TIMES)
  if (short > 0) return short
  // 通道三：碎句（8–23 字）× 20
  return findTailRepeat(text, LOOP_TINY_SEG, LOOP_SHORT_SEG - 1, LOOP_TINY_TIMES)
}

/**
 * 尾部是否出现「同一段（minSeg..maxSeg 字）原样连续 times 次」。返回段长或 0。
 * 段长范围必须卡死，不许让一条通道去蹭别的段长 —— 那样长段会被拆成多个短段，
 * 把「重复 2 次」误判成「重复 12 次」。
 */
function findTailRepeat(text, minSeg, maxSeg, times) {
  if (text.length < minSeg * times) return 0
  const upper = Math.min(maxSeg, Math.floor(text.length / times))
  for (let seg = upper; seg >= minSeg; seg -= 1) {
    const tail = text.slice(-seg * times)
    const candidate = tail.slice(0, seg)
    let hit = true
    for (let i = 1; i < times; i += 1) {
      if (tail.slice(i * seg, (i + 1) * seg) !== candidate) {
        hit = false
        break
      }
    }
    if (hit) return seg
  }
  return 0
}

// —— 流式请求的账号级窗口闸门（2026-10-21 实测后追加）——
//
// 码道网关限的不是「同时在跑几个请求」，而是**账号级会话名额**：
// 3 个流式请求占满之后，第 4 个立刻回
//   400 {"error_code":"TM.00001041","error_msg":"并发会话数已达上限(3个)，请关闭部分会话后重试。"}
// 而且名额不随请求结束释放。
//
// 回收窗口是从**请求开始**算的（ttl3.mjs 实测：F0 起 t=0、历时 17.7s；
// F1 起 17.7s、历时 19.8s；LONG 起 ~38s。第 4 个在 t=56.9s 还是 400，
// t=62.9s 通过 → 放出来的只能是 F0 那个名额，即 60 秒从「开始」算，
// 不是从「结束」算 —— 如果从结束算，F0 要 t≈78s 才放）。
// 早期 ttl2 测出的 ~62s 与这个结论一致（那三个流都只有 1.5 秒，
// 起止时刻几乎重合，两种假设分不开）。
//
// 非流式请求完全不受这个名额限制（nsonly：连发 10 个全 200），但它有 APIG 的
// 60 秒后端超时（LONG 那次 60106ms 回 APIG.0203），装不下 DSH 常有的 1–3 分钟回答，
// 所以不能拿非流式当主路径。
//
// DSH 一轮 agent 常常十几步、每步一次流式请求，天生就撞。撞上之后本文件以前把它
// 当不可重试的硬错（codeOfHttpError → CONCURRENCY_LIMIT，不在 RETRYABLE_CODES），
// 用户看到的就是红字、整轮打死。所以这里自己排一个滑动窗口。
//
// —— 2026-11-17 重测后的修正 ——
//
// 原来这里写「最多 3 个，代价是每 65 秒只能 3 次」，那是**错的**，它把上游的
// 会话数限制误当成了请求数限制。实测（每次都先等旧会话彻底回收）：
//   · 不带 session 头，同时 4 个 → 3 通 1 拒
//   · 带同一个固定 session id，同时 4 个 → 4 通
//   · 带同一个固定 session id，同时 6 个 → 6 通（各 2~3 万字节实质输出）
// 上游限制的是**会话**数（3 个），不是请求数。请求带同一个 session id 时，
// 多个请求共享一个会话，就不再重复占名额（见 callUpstreamOn 里 sessionIdFor 的注释）。
//
// 所以本地闸门不该再按 3 卡自己。2026-11-17 那次放到 6，理由是「实测通过过的最大并发」。
//
// —— 2026-12-06 复测：6 这个数已经过期 ——
//
// 上面那三条实测里，前两条是「各自不同 session id / 不带 session 头」，撞的是上游
// 「同一账号 3 个会话」那条线；第三条（固定 session id 同时 6 个）才是本适配器的常态，
// 因为 sessionIdFor(ak) 让同一个号的所有请求共用一个会话。
// 2026-12-06 08:20 用 deepseek-v4.1-flash-1017 在**同一个 session id** 上重测
// （账号下标 12，两轮之间各冷却 75 秒，脚本 _codearts_probe/conc_probe2.mjs）：
//   · 同时 7 个长流  → 7/7 通过（各 1100~1600 chunk）
//   · 同时 10 个长流 → 10/10 通过
//   · 同时 14 个长流 → 14/14 通过，没有一条 TM.00001041
//   · 3 个超长流（93.4s / 142.6s / 151.0s）在跑时，+40s / +70s / +100s / +140s
//     各探一条短请求 → 4/4 通过
// 结论：共用一个 session id 时，上游并不按「每 60 秒几个请求」卡我们；
// 下面那个 65 秒窗口只对**会话数**有意义，对同一会话内的并发请求不生效。
//
// 6 → 12：实测到 14 全通，取 12 留一档余量。14 以上没有实测，不写进来当已知安全。
// 账本口径（2026-12-05）：平均在飞 4.7、峰值 6、到达 5.64 次/分、每次占名额约 68 秒，
// 6 个名额的容量只有 5.24 次/分 —— 需求已经压过容量，所以闸门天天满。
// 12 个名额 = 10.6 次/分，是实测需求的两倍。
//
// 保留这个本地闸门仍然有意义：它挡住的是「同一瞬间几十个请求一起打」这种
// 畸形情况（例如宿主并发跑多个会话），不是为了迁就上游的 3 个会话。
// 2026-12-06 第三轮：12 -> 16。依据：
//   - 宿主里并行的会话数实测 9 个（12-06 12:30），每个会话同一时刻只有 1 条流，
//     所以真实并发 ≈ 会话数；12 个名额留给「第 13 个」的余量太小，长流一多就顶满；
//   - 同一个 session id 上游实测扛得住 24 条并发（conc_probe3.mjs：12 长 + 12 中全过），
//     16 比实测上限留了三分之一的余量，不是照着上限顶格写。
// 这个闸门仍然只挡「同一瞬间几十个请求一起打」，不是为了迁就上游的 3 个会话。
const STREAM_SLOT_LIMIT = 16
const STREAM_SLOT_TTL_MS = 65000
// 单次排队上限。超过就报可重试的限流错，交给宿主退避，别让用户干等。
// 2026-12-06 第三轮：90 秒 -> 180 秒。依据：
//   - 名额窗口 65 秒，排到最坏要跨两个窗口（130 秒）才轮得到；
//   - 12-06 重启前 10 次真实闸门拒绝，等待都卡在 62–90 秒这一段；
//   - 90 秒只够跨一个窗口，正好卡在「再等一下就有了」之前放弃。
// 宿主的退避上限是 10 秒（policyKey cap 10000），等不了这个窗口，所以只能在本地等。
const STREAM_GATE_MAX_WAIT_MS = 180000
// 撞到真 400 之后在本地再试几次、每次等多久。
//
// 2026-11-17 **实测**（不再是照抄文档）：同时起 3 个各约 2 秒的短流，
// 结束后按时刻试第 4 个 ——
//     +5s  400 TM.00001041
//     +55s 400 TM.00001041
//     +62s 200 通过
//     +70s 200 通过
// 结论：名额从**请求开始**算、约 60 秒回收，跟请求何时结束无关。
// （另一次干净实测：同时起 4 个极短请求 → 3 个 200、1 个 400，
//   证明并发上限确实是 3，与 STREAM_SLOT_LIMIT 一致。）
//
// 于是：25 秒 × 2 = 50 秒 压在窗口内，两次都白等；现在 62 秒 × 1 次 = 62 秒，
// 一次就跨过去（实测 +62s 已通），而且比「34 × 2」少打一次上游。
// 回给宿主的 providerRetryAfterMs 也是同一个口径（62000），
// 不许再写 30000 / 45000 —— 那两个值都在窗口内，宿主照着重试必撞。
const CONCURRENCY_RETRIES = 1
const CONCURRENCY_RETRY_WAIT_MS = 62000

const streamSlots = []

// 2026-12-06 第三轮：闸门的账。原来闸门只有「放行 / 抛错」两个可见结果，
// 排队的人有多少、最长等了多久、名额是不是被长流顶满 —— 全都看不到，
// 只能事后去翻会话文件。这里记下来，由 /models 的 gate 字段报给看板。
// 数字都是进程内累计的，重启归零。
const gateStats = {
  limit: STREAM_SLOT_LIMIT,
  inUse: 0, // 此刻占着名额的请求数（含已跑完但窗口没到的）
  waiting: 0, // 此刻在闸门外排队的请求数
  peakInUse: 0,
  peakWaiting: 0,
  acquired: 0, // 拿到名额的次数（含没排队直接拿到的）
  queued: 0, // 其中排过队的次数
  rejects: 0, // 排满预算仍拿不到名额、抛 RATE_LIMIT 的次数
  aborts: 0, // 排队中途被宿主中止（用户点了停止）的次数
  maxQueuedMs: 0,
  totalQueuedMs: 0,
  lastReject: null, // { at, queuedMs, inUse, waiting, oldestSlotMs }
}

function snapshotGateStats() {
  return { ...gateStats, inUse: streamSlots.length, waiting: gateStats.waiting }
}

// 排队预算放在对象里而不是直接读常量：离线测试要把它调小才能在几秒内跑完
// 「排满预算被拒」这条路径；线上没人改它。
const gateTune = { maxWaitMs: STREAM_GATE_MAX_WAIT_MS }

// 2026-12-06 第二轮：原来的 15 分钟兜底常量 STREAM_SLOT_MAX_AGE_MS 已删除。
// 回收口径改成「只看开始时刻」之后，泄漏的名额（endedAt 永远为 0）最多 65 秒就自动失效，
// 不再需要一条单独的 15 分钟强收规则 —— 见下面 pruneStreamSlots 的注释。

function pruneStreamSlots(now) {
  for (let i = streamSlots.length - 1; i >= 0; i -= 1) {
    const slot = streamSlots[i]
    // 名额按「开始时刻 + 65 秒窗口」回收（实测口径：窗口从请求发出算起，与何时结束无关），
    // **不管这条流现在跑完没有**。
    //
    // 2026-12-06 第二轮改动。旧写法是：
    //   if (slot.endedAt > 0 && now - slot.startedAt > STREAM_SLOT_TTL_MS) 回收
    //   else if (slot.endedAt === 0 && now - slot.startedAt > STREAM_SLOT_MAX_AGE_MS) 强收
    // 也就是「还在跑的名额永远占着」—— 一条超过 65 秒的长流能把名额白占到它自己结束，
    // 12 个名额只要被几条长流占住，后面排队的请求就得等满 90 秒然后报 RATE_LIMIT。
    //
    // 安全性实测（D:\dsh-workspace\_codearts_probe\conc_probe3.mjs 12，输出 conc_probe3_out.txt）：
    //   E-对照  12 长流 + 5s 后 12 中流（窗口内 24 条并发）→ 中流 12/12、长流 12/12
    //   E-试验  12 长流 + 70s 后 12 中流            → 中流 12/12、长流 12/12，失败原因 {}
    // 上游扛得住 24 条并发，所以让长流按时让位是安全的。
    //
    // 副作用（有意接受）：真正在跑的流可能超过 12 条；但每条流自己仍受上游限流约束，
    // 且实测 24 条全成功。
    if (now - slot.startedAt > STREAM_SLOT_TTL_MS) streamSlots.splice(i, 1)
  }
}

function sleepFor(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(new Error('aborted'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('aborted'))
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    // 这里**不能** unref：排队是这次请求唯一还在等的东西，
    // 计时器一被回收，进程就可能在等待中途静默退出（e2e 实测过）。
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function acquireStreamSlot(signal) {
  const startedWaitingAt = Date.now()
  const giveUpAt = startedWaitingAt + gateTune.maxWaitMs
  // 排队中标记：进函数就算在排队，拿到名额 / 被拒 / 被中止时才清掉。
  // 放在 try 外面声明，finally 里统一清 —— 原来的写法是每睡一觉加减一次，
  // 中止时靠 counted 补回，多绕一圈还容易漏。
  gateStats.waiting += 1
  gateStats.peakWaiting = Math.max(gateStats.peakWaiting, gateStats.waiting)
  try {
    for (;;) {
      const now = Date.now()
      pruneStreamSlots(now)
      if (streamSlots.length < STREAM_SLOT_LIMIT) {
        // queuedMs：这一轮在本地闸门排队等了多久（2026-12-06 第二轮加）。
        // 账本里的 ms / ttftMs 都从 requestStartedAt 算起、含排队，
        // 没有这个字段就分不清「上游慢」还是「本地没抢到名额」。
        const slot = { startedAt: now, endedAt: 0, queuedMs: now - startedWaitingAt }
        streamSlots.push(slot)
        gateStats.acquired += 1
        gateStats.inUse = streamSlots.length
        gateStats.peakInUse = Math.max(gateStats.peakInUse, streamSlots.length)
        if (slot.queuedMs > 0) {
          gateStats.queued += 1
          gateStats.maxQueuedMs = Math.max(gateStats.maxQueuedMs, slot.queuedMs)
          gateStats.totalQueuedMs += slot.queuedMs
        }
        return slot
      }
      // 窗口满。算出最早那个名额什么时候过窗口，就等到那时候。
      // 回收口径只看开始时刻（见 pruneStreamSlots 的注释），
      // 所以这里不要求 endedAt > 0 —— 还在跑的长流同样会按时让位。
      const freeAt = streamSlots.map((slot) => slot.startedAt + STREAM_SLOT_TTL_MS)
      const waitUntil = freeAt.length > 0 ? Math.min(...freeAt) : now + 1000
      const wait = Math.max(400, Math.min(waitUntil - now, giveUpAt - now))
      if (giveUpAt - now < 400) {
        // 剩下的预算连一觉都睡不完：放弃，报可重试的限流错。
        const waitedSec = Math.max(1, Math.ceil((now - startedWaitingAt) / 1000))
        const oldestSlotMs = streamSlots.length > 0 ? now - Math.min(...streamSlots.map((slot) => slot.startedAt)) : 0
        gateStats.rejects += 1
        gateStats.lastReject = {
          at: now,
          queuedMs: now - startedWaitingAt,
          inUse: streamSlots.length,
          waiting: gateStats.waiting - 1, // 不含自己
          oldestSlotMs,
        }
        // 2026-12-06 第三轮：拒绝时往 stderr 打一行带现场的话。
        // 这类错误以前在日志里一条都没有，排查只能回头扫会话文件。
        console.warn(
          `[dsh-codearts-board] 本地并发闸门已满：排队 ${waitedSec}s 后放弃，` +
            `在占 ${streamSlots.length}/${STREAM_SLOT_LIMIT}，仍在排队 ${gateStats.waiting - 1}，` +
            `最老名额 ${Math.round(oldestSlotMs / 1000)}s`,
        )
        throw llmError(
          `CodeArts 的本地并发闸门（${STREAM_SLOT_LIMIT} 个）已满，本地已排队 ${waitedSec} 秒仍没空出来。` +
            `这是**本进程自己**的 ${STREAM_SLOT_LIMIT} 个名额被占满（同一个 DSH 里并行的会话太多），` +
            `与其它窗口、码道 IDE 无关 —— 稍后会自动重试。`,
          'RATE_LIMIT',
          // 2026-11-17 实测：3 个短流（各 2 秒）跑完后，第 4 个在 +55s 仍 400、
          // +62s 才 200。窗口从**请求开始**算、约 60 秒，与请求何时结束无关。
          // 所以回给宿主的「多久后再试」必须 ≥ 这个窗口，给 30 秒只会再撞一次。
          { providerRetryAfterMs: 62000 },
        )
      }
      await sleepFor(wait, signal)
    }
  } catch (error) {
    if (signal && signal.aborted) {
      gateStats.aborts += 1
    }
    throw error
  } finally {
    gateStats.waiting -= 1
  }
}

// 模型表（2026-10-20 逐个发真实请求验过，不是照抄目录）。
//
// 唯一可信来源是「发一条真请求看回 200 还是 404」，因为：
//   1. /snap-manager/v1/statistics/plugin 的 model_metrics 里 GLM-5.3 是大写，
//      但真打过去回 InferHub.002002009.404「The model is not registered」；
//      能在的是小写 glm-5.3。
//   2. GLM-5.1 与 kimi-k2.6（不带 -vl）目录里没有，实测却回 200。
//   3. deepseek-v4.1-flash 要显式带 maas_type:'benefit' 才走福利通道，
//      不带就 429（10,000,000 TPM 那条限流是福利通道自己的配额口径）。
// 所以这张表以「实测回 200」为准，目录只用来补 description。
//
// 上下文长度取自码道 IDE 自己的 provider 配置：
//   context 202752 / input 196608 / output 131072（GLM 系）。
//
// thinking 字段含义（2026-10-20 逐模型矩阵实测）：
//   'optional'  默认会思考，enable_thinking:false 能关掉（rt 归零）
//   'always'    上游宣称始终思考，但实测 enable_thinking:false 能关
//               （2026-11-19：思考 7237 字 → 205 字、37.0s → 13.1s，省 64.6%）
//               —— 只有 glm-5.3 是这样，默认仍按「思考」跑，只是给了手动档
//   undefined   本来就不出 reasoning（rt 一直是 0），别给它声明档位
//
// ---- 双模型注册（2026-10-21 10:17 用户决定，取代当天早前的「flash 默认」方案）----
// 决定性依据不是质量，是「积分到底换到多少东西」。质量对比（cmp_out/summary.json）
// 证明这道编码题五个模型全对，GLM-5.2 对 flash 没有质量优势 —— 那质量就不该是
// 选型的第一维度，成本效率才是。于是补做了真实扣分实测
// （D:\dsh-workspace\_codearts_probe\burn.mjs → burn.json，同一条 prompt 逐个模型发一次，
//  再每 60s 轮询 package_credit_used 到连续两次读数相同，因为计数器有 1–3 分钟延迟）。
//
// 实测扣分（2026-10-21）：
//   openpangu-2.0-flash  20.4s，正文 764 字，1,398 token → 扣 0.20 积分
//   GLM-5.2              240.1s 超时，正文 0 字，流中断 → 照样扣 9.47 积分
//   glm-5.3              165.7s，正文 1,956 字 + 思考 35,720 字，10,207 token → 扣 6.41 积分
//
// 计费公式（三模型全部吻合，反推自 /v1/model/builtin 的单价与 ratio）：
//   积分 = (input_tokens × input价 + output_tokens × output价) / 1e6 ÷ ratio
// ratio 的单位是「元/积分」，即 1 积分在这个模型上能换到多少钱的算力：
//   flash 0.011 / pro 0.028 / glm-5.3 0.0443 / GLM-5.2 0.05 / harmony 0.05
// → 同样 1 积分，GLM-5.2 给你 0.05 元的算力，flash 只给 0.011 元，差 4.5 倍。
// → IDE 下拉里那个 0.32x / 0.7x / 0.79x 与真实扣分不成正比，不可作为选型依据
//   （deepseek-v4.1-flash 标 0.18x 看着最便宜，实际每千 output 0.16 积分 > flash 的 0.145）。
//
// 为什么是「榨干免费额度」而不是「省着用」：积分池 end_date 2026-11-20（体验版
// codearts.agent.individual.trial），签到 1000/天全部进同一个池、共用同一个到期日
// （10-20 到 10-21 之间池子从 6000 涨到 11000 即为证），到期清零、不退不结转。
// 11,361.45 积分全花 flash = 125 元算力；全花 glm-5.3 = 503 元；全花 GLM-5.2 = 568 元。
//
// GLM-5.2 下架的直接原因是可靠性：三次真实调用只有 1 次成功
// （cmp5 r1 流中断 150.0s、cmp5 r2 成功首字 92.0s、burn 流中断 240.1s），
// 且两次失败都是 status=200 空回答但照扣积分。样本只有 3 次不算定论，
// 但「2/3 失败 + 失败照扣分」的风险画像已经够把它踢出下拉了。
//
// 结论：glm-5.3 做默认（每积分 0.0443 元、2/2 成功、全场最严谨），
// flash 留作备用（长上下文批量任务手动切，它每千 output 只要 0.145 积分）。
// 代价是首字从 flash 的 17–24s 变成 glm-5.3 的 72s，日常交互会明显变慢 —— 已知情。
// 补记（2026-11-19，已实测）：72s 与「网关 60 秒后端超时」并存的解释找到了 ——
// 网关卡的是「流里连续 60 秒没有数据」，不是总时长。思考 token 一直在流里滚，
// 所以 idle 不触发。证据：一道重推理题 glm-5.3 思考 273.7 秒才出正文，全程没 504。
// 顺带推翻「首字 72s 是常态」：短问与 3450 汉字长文实测首字 2.9–3.7 秒
// （_codearts_probe/probe_glm53_thinking.mjs、probe_long_first_token.mjs）；
// 72s 那次是真实编码任务里的极端值。能确认的仍然只有：① 该模型 2/2 成功；
// ② 504 确实在默认模型上发生过（用户 2026-11-19 截图，APIG.0203）。
// 504 现已按 INVALID_REQUEST 处理、不再自动重试（见 codeOfHttpError / codeOfStreamError 注释）。
// 视觉模型（Qwen3-VL-235B / kimi-k2.6-vl）2026-10-22 已注册进下拉 ——
// 图片链路接通了，见下面 VISION_MODELS 与 projectUserContent()。
// 「零积分」这一点早就实测坐实了（vlfree.mjs → vlfree.json，2026-10-21 10:25）：
//   Qwen3-VL-235B  1391ms  prompt 23 / completion 15 / total 38，creditDelta 0
//   kimi-k2.6-vl   1285ms  prompt 23 / completion 14 / total 37，creditDelta 0
//   两者 package_credit_used 全程停在 138.55 不动，remain 11361.45 不动；
//   usageTokenChatMessages.usage_token_num 照涨（1131749→1131787→1131861），
//   说明用量被记录但不计费。而且比 flash 快约 15 倍（1.3s vs 20.4s）。
// → 当纯文本模型用的话，「零积分 + 1.3s」比 flash 更划算；现在图片链路也有了，
//   两个都注册（见 VISION_MODELS）。
//
// 被砍掉的模型不是消失了，只是不在这里列。要加回来：在下面数组里照形状加一行，
// 三处一起改（id / name / description / context / thinking），存盘即热重载。
// 视觉模型（2026-10-22 接上图片链路后注册）。上游实测能吃 image_url 形态的
// data URL，两张都正确地报出了测试图的颜色；也实测零积分（vlfree.json，
// 10-21 10:25：creditDelta 0，积分池 remain 不动，用量照记）。
//
// 不声明 thinking：探测时它们用默认参数 1.3s 就回来了，没有思考开销；
// 声明 'optional' 会让 GUI 多出「不思考」档，而 enable_thinking:false 在
// 这两个模型上没人验过，宁可不给。
const VISION_MODELS = [
  { id: 'Qwen3-VL-235B', name: 'Qwen3-VL-235B（可读图）', description: '多模态，实测零积分、首字约 1.3s（比 flash 快约 15 倍）', context: 202752, imageCapable: true, freeRatio: true },
  { id: 'kimi-k2.6-vl', name: 'Kimi-K2.6-VL（可读图）', description: '编程性能突出且可读图，实测零积分、首字约 1.3s', context: 202752, imageCapable: true, freeRatio: true },
]

const VERIFIED_MODELS = [
  { id: 'glm-5.3', name: 'GLM-5.3（默认）', description: '每积分换 0.0443 元算力，是 flash 的 4 倍；实测 2/2 成功、全场最严谨。首字 3–4 秒（短问实测，真实编码任务见过 72–92 秒）；重推理题会想很久（关思考也要 252 秒）。网关有 60 秒无数据即掐断的超时，撞了回 504（那就切 openpangu-2.0-flash，首字 17–24s）', context: 202752, thinking: 'always' },
  // kimi-k3 于 2026-10-27 注册（用户点名要的模型）。上游 2026-10-27 16:24 才在
  // 码道 IDE 的 /cag/global/config 里下发，属于【限时体验】新模型，随时可能撤。
  //
  // 实测（2026-10-27 16:4x–17:5x，k3_*.mjs 全部落在 _codearts_probe/）：
  //   · 正文质量：默认参数 9.6s 出正文，rt 439；「收到」这类一题 5.5s。
  //   · 工具调用：finish=tool_calls、toolCalls 名字与参数完整，多轮回灌 tool
  //     消息后能正确引用文件内容（text="hello"）—— 能当 DSH 的主模型跑 agent。
  //   · 思考可关：enable_thinking:false 把 rt 从 382 压到 43，所以是 'optional'
  //     而不是 glm-5.3 那种 'always'。
  //   · 地板：mt=64 时思考吃光预算、正文 0 字、finish=length（照扣积分）；
  //     mt=256 起同一道鸡兔同笼题就正常出正文（rt 238 / comp 136）。
  //     所以它不能套 glm-5.3 的 THINKING_MIN_MAX_TOKENS=16000 —— 那条只对
  //     thinking:'always' 生效，这里靠宿主的 maxTokens 正常给就够。
  //   · 上限：mt=65536/65537/100000/131072 都回 200，131073 才回
  //     001001005.400（2026-10-30 复测，与 glm-5.3 同边界）。
  //     仍按 MAX_MAX_TOKENS 钳，不为它单开一条。
  //   · 计费：ratio 0.0368（比 glm-5.3 的 0.0443 低），但 input 价 20 / output
  //     价 100（glm-5.3 是 8 / 28）。同一道 300 字题实测扣 1.47 积分，
  //     glm-5.3 扣 0.93 —— **kimi-k3 贵约 1.6 倍**，别当默认。
  //   · 上下文：码道 IDE 的 provider 配置写 context 1048576 / input 1044480 /
  //     output 65536，但网关 /v1/model/builtin 与 detail 端点都不下发 context，
  //     1M 这条没实测过。这里先按全表一致的口径写 202752（已知安全），
  //     要放开得先拿一条长输入真打一次验过再改。
  { id: 'kimi-k3', name: 'Kimi-K3（限时体验）', description: 'Kimi 最新旗舰，实测工具调用完整、可关思考；ratio 0.0368 但 output 价 100，比 glm-5.3 贵约 1.6 倍', context: 202752, thinking: 'optional' },
  // kimi-k3.1-pro 于 2026-11-27 注册。此前只在目录里被发现（discovered），thinking 为 null，
  // 于是「不思考」档永远不下发 enable_thinking:false —— 43 万上下文 + 强制长思考，
  // 是当天原会话撞 504（APIG.0203）的头号嫌疑。
  // 实测（ctxlimit_k31.mjs，max_tokens=16，ASCII 估算体积）：15/19/25/30/40/45 万六档
  // 全部在 9.7–16.7s 内被网关收下，无 504、无窗口报错 —— 声明的 202752 偏小，
  // 所以**不进 DECLARED_CONTEXT_TRUSTED**，闸门按 1M 兜底放行。体积为估算值，未取到 usage。
  // 价目（网关目录）：1.63x，input 13 / output 68。
  { id: 'kimi-k3.1-pro', name: 'Kimi-K3.1-Pro', description: 'Kimi 新旗舰，可读图、可关思考；1.63x（13/68）。实测 45 万体积 17s 内被收下；长上下文请用「不思考」档避开网关 60 秒超时', context: 202752, thinking: 'optional', imageCapable: true },
  { id: 'openpangu-2.0-flash', name: 'OpenPangu-2.0-Flash（长上下文备用）', description: '首字 17–24s、每千 output 仅 0.145 积分；批量任务或嫌慢时手动切到它', context: 524288, thinking: 'optional' },
  ...VISION_MODELS,
]

// 2026-10-27 追加：模型开关文件，让「下拉里放哪些模型」不用改代码。
// 读 <DSH_HOME>/.codearts-models.json，形状 { "kimi-k3": true, "GLM-5.2": false, ... }：
//   true  → 进下拉；false 或没列 → 不进。
// 文件不存在就用下面的默认表（等于改动前的 5 个 + 5 个 hidden 默认关）。
// 改完存盘，HMR 监听插件目录会自己重载，下一次 listModels 就用新表。
//
// 2026-12-08：路径不再写死某个绝对位置（原来那行让插件只能在写它的那台机器上用）。
// 解析顺序与 index.js 的 dshHome() 完全一致，理由也一致：
//   DSH_HOME（宿主注入，最权威）→ %USERPROFILE%\.dsh → %USERPROFILE% 兜底。
// 环境变量指向空目录时继续往后找，避免宿主没注入时写到用户根目录去。
// 这里复刻一份而不从 index.js 导入，是因为 adapter 是**独立模块**：
// 它被 test/ 下的测试直接 import，不能被 index.js（那个要 ctx 才能跑）拖住。
function codeartsHomeDir() {
  const candidates = []
  if (process.env.DSH_HOME) candidates.push(process.env.DSH_HOME.trim())
  const profile = (process.env.USERPROFILE || process.env.HOME || '').trim()
  if (profile) candidates.push(join(profile, '.dsh'))
  const first = candidates[0] || profile || '.'
  for (const dir of candidates) {
    try {
      if (statSync(dir).isDirectory()) return dir
    } catch {
      // 这个候选目录不存在，看下一个。
    }
  }
  return first
}
const MODELS_TOGGLE_PATH = join(codeartsHomeDir(), '.codearts-models.json')
const DEFAULT_MODELS_TOGGLE = {
  'glm-5.3': true,
  'kimi-k3': true,
  'openpangu-2.0-flash': true,
  'Qwen3-VL-235B': true,
  'kimi-k2.6-vl': true,
  // 下面几个实测能用但有坑，默认关，要用就自己改成 true：
  'GLM-5.1': false,        // 和 GLM-5.2 同价，没理由用它代替
  'GLM-5.2': false,        // 实测 1/3 成功、失败照扣积分，已下架
  'openpangu-2.0-pro': false, // 指令遵循差一档，输入超 32k 涨价
  'glm-5.2-sft-harmony': false, // 和 GLM-5.2 同价同构
  'deepseek-v4.1-flash': false, // 福利通道免积分但成功率约 1/4
}
// 读开关时顺带把「为什么没用文件里的值」带出来：不写 / 坏了 / 正常。
// 这样 /models 路由能把「文件坏了，退回默认」摆到用户面前，
// 而不是静默用默认值让人以为改没生效。
export function loadModelsToggle() {
  try {
    if (!existsSync(MODELS_TOGGLE_PATH)) {
      return { toggle: { ...DEFAULT_MODELS_TOGGLE }, error: 'missing', path: MODELS_TOGGLE_PATH }
    }
    const parsed = JSON.parse(readFileSync(MODELS_TOGGLE_PATH, 'utf8'))
    // 只认布尔值，别的当没写 —— 写错一个字段不该把整个清单搞没。
    const out = { ...DEFAULT_MODELS_TOGGLE }
    for (const [k, v] of Object.entries(parsed || {})) {
      if (typeof v === 'boolean') out[k] = v
    }
    return { toggle: out, error: null, path: MODELS_TOGGLE_PATH }
  } catch (error) {
    // 文件写坏了（JSON 语法错）就退回默认，不让下拉整个空掉。
    return {
      toggle: { ...DEFAULT_MODELS_TOGGLE },
      error: 'parse-failed: ' + (error && error.message ? error.message : String(error)),
      path: MODELS_TOGGLE_PATH,
    }
  }
}
// 兼容旧调用：只想要布尔表、不关心错误时的捷径。
function toggleOnly() {
  return loadModelsToggle().toggle
}
// 当前生效的清单：开关为 true 的模型。GLM-5.3 是目录里下发但实测 404 的坑，
// 不在这里 —— 它在 DIRECTORY_ONLY_MODELS 里单独记着。
export function activeModels() {
  const toggle = toggleOnly()
  const all = [...VERIFIED_MODELS, ...AVAILABLE_BUT_HIDDEN]
  const out = all.filter((m) => toggle[m.id] === true)
  // 网关新发现、本地表里没有的模型（discovered / gateway-only）也要算进来，
  // 否则用户在卡片里勾了 deepseek-v4.1-flash-1017 这种，开关存了、下拉却不认。
  // 2026-10-27 实测踩到：/probe 报 models=2，但 /models 报 3 个 enabled。
  // 快照由 fetchCatalogWithCredential 每次抓完覆盖，没抓过就是空数组。
  const known = new Set(all.map((m) => m.id))
  for (const m of lastCatalogSnapshot) {
    if (known.has(m.id) || toggle[m.id] !== true) continue
    out.push(m)
  }
  return out
}

// 最近一次抓到的网关全量目录（含本地没有的新发现模型）。
// 只给 activeModels() 用：开关里勾了新发现模型时，得知道它是什么模样。
// 抓目录失败就保持上一次的值，空数组表示还没抓过。
let lastCatalogSnapshot = []

// ---------- 全量目录抓取（2026-10-27 晚，模块级）----------
// 提成模块级函数，因为 /models 路由要用它，而闭包里的实例可能还没建
// （provider 注册失败时 adapterRef 是 null）。这里只依赖 credential，谁都能调。
//
// 两张网关表并行打：
//   /snap-manager/v1/statistics/plugin  → model_metrics：enable / status / model_name / desc
//   /v1/model/builtin                   → builtinModels：credit[0] 里的 ratio / ratio_display /
//                                          input_price / output_price，以及 supports_images
// 合并规则：本地实测表 VERIFIED_MODELS ∪ AVAILABLE_BUT_HIDDEN 打底，网关目录补漏
// （目录里有、本地没有的 → discovered: true，用户可以勾上试）。
// 追加「不能进签名」的那几个头（Agent-Type / X-Language / STS token）。
//
// 2026-11-17 补：STS 临时凭据（AK 形如 HSTA…）必须带 X-Security-Token，
// 不带回 401「the access key HSTA… is not found」—— 那不是密钥错，是
// 临时 AK 少了配套 token。实测 token 放进请求头（不参与签名）就能过，
// 所以这里不动 signRequest，只在这里补一个头。
// 纯 AK/SK 的 credential 没有 securityToken 字段，这里什么都不加，行为不变。
function applyExtraHeaders(headers, credential) {
  headers['Agent-Type'] = 'PromptCenter'
  headers['X-Language'] = 'zh-cn'
  const token = credential && (credential.securityToken || credential.securitytoken)
  if (typeof token === 'string' && token.length > 0) {
    headers['X-Security-Token'] = token
  }
  return headers
}

// 最近一次抓到的模型单价快照（2026-11-29 加）。
//
// 为什么要暴露：/usage 想按 token 反算「积分花在哪一块」（未命中输入 / 缓存命中 /
// 输出），公式写在 :1070 那段注释里，唯一缺的就是单价。单价来自网关目录，
// 而目录是 5 分钟一抓的，存一份快照比每次算都去抓省事，也不会因为网关抽风
// 把「按 token 拆积分」整块变成不可用（拿不到单价就不拆，原样返回总数）。
let pricingSnapshot = null

/** 当前这份单价快照；没抓过 / 抓失败时是 null。只给 /usage 的拆解用。 */
export function pricingSnapshotOf() {
  return pricingSnapshot
}

export async function fetchCatalogWithCredential(credential, signal) {
  const signGet = (url) => {
    const headers = signRequest('GET', url, Buffer.alloc(0), credential.ak, credential.sk)
    return applyExtraHeaders(headers, credential)
  }
  const timeout = signal ? AbortSignal.any([AbortSignal.timeout(15000), signal]) : AbortSignal.timeout(15000)
  // 这两张表也要能换备用域：它们和 /status 打的是同一个 snap-access 主域，
  // 主域 DNS 挂掉时卡片整套都是红的（2026-11-17 前 9 次失败全在这条路上）。
  // GET 只读、无副作用，重打一次备用域不用犹豫。
  const signedGet = async (path) => {
    const bases = [SNAP_BASE, ...SNAP_BASE_FALLBACKS]
    let lastRes = null
    for (const base of bases) {
      const url = base + path
      const res = await httpsFetch(url, { method: 'GET', headers: signGet(url), signal: timeout }).catch(() => null)
      if (res) return res
      lastRes = res
    }
    return lastRes
  }
  const [statsRes, builtinRes] = await Promise.all([
    signedGet('/snap-manager/v1/statistics/plugin'),
    signedGet('/v1/model/builtin'),
  ])
  if (!statsRes || !statsRes.ok) throw new Error(`statistics ${statsRes ? statsRes.status : 'unreachable'}`)
  const statsJson = await statsRes.json()
  const metrics = Array.isArray(statsJson && statsJson.model_metrics) ? statsJson.model_metrics : []

  // builtin 的单价按 model_id 索引；拿不到就当没有（vision 模型本来就没有 credit 段，实测零积分）。
  //
  // 2026-11-22 修：原来只取 `credit[0]`，把**错峰时段那一段整个丢了**。
  // 网关的 credit 是「按时段分段」的数组，每段带 time_slot_id：
  //   default   —— 平常价（deepseek-v4.1-flash = 0.18x）
  //   off_peak  —— 错峰价（同一模型 = 0.09x，每晚 21:00–次日 07:59）
  // 只取 [0] 的后果：面板永远显示 0.18x，而用户晚上 22 点实际在按 0.09x 扣 ——
  // 显示的价比真实贵一倍，正好会把人吓得换掉一个其实很便宜的模型。
  // 现在整段留住，前端按当前时刻选显示哪一段。
  const pricing = new Map()
  if (builtinRes && builtinRes.ok) {
    const builtinJson = await builtinRes.json().catch(() => null)
    for (const m of (builtinJson && builtinJson.builtinModels) || []) {
      const credits = Array.isArray(m.credit) ? m.credit : []
      // 主段（给不知道时段的调用方用的兜底）优先取 default，没有就取第一段。
      // 注意 main 是**网关原始 credit 段**，字段名是 ratio_display / input_price，
      // 不是上面 slots 里映射后的 display / input —— 2026-11-22 一度写错成
      // main.display，结果所有模型的 ratioDisplay / unitPrice 全变 null，
      // 面板价签整列消失。取原始字段名才是对的。
      const main = credits.find((c) => c && c.time_slot_id === 'default') || credits[0] || {}
      const slots = credits
        .filter((c) => c && c.time_slot_id)
        .map((c) => ({
          slot: c.time_slot_id,
          ratio: typeof c.ratio === 'string' ? c.ratio : null,
          display: typeof c.ratio_display === 'string' ? c.ratio_display : null,
          input: typeof c.input_price === 'string' ? c.input_price : null,
          output: typeof c.output_price === 'string' ? c.output_price : null,
          before: typeof c.before_display_ratio === 'string' ? c.before_display_ratio : null,
        }))
      // time_slots 带时段规则（schedule 是 6 段 cron，duration 是持续小时数）。
      const slotRules = {}
      for (const [k, v] of Object.entries(m.time_slots || {})) {
        if (!v || typeof v !== 'object') continue
        slotRules[k] = {
          schedule: typeof v.schedule === 'string' ? v.schedule : null,
          duration: typeof v.duration === 'number' ? v.duration : null,
          timezone: typeof v.timezone === 'string' ? v.timezone : null,
          notice: v.notice && typeof v.notice.zh_cn === 'string' ? v.notice.zh_cn : null,
        }
      }
      pricing.set(m.model_id, {
        ratio: typeof main.ratio === 'string' ? main.ratio : null,
        display: typeof main.ratio_display === 'string' ? main.ratio_display : null,
        input: typeof main.input_price === 'string' ? main.input_price : null,
        // 缓存命中价的单价（2026-11-29 补）。原来只存 input/output，算积分构成时
        // 缓存那一段只能按 input 价估 —— 而它实测只有 input 的 1/10（flash: 0.2 vs 2），
        // 差一个量级，估出来会把缓存消费算贵十倍。
        cache: typeof main.cache_price === 'string' ? main.cache_price : null,
        output: typeof main.output_price === 'string' ? main.output_price : null,
        images: m.supports_images === true,
        slots,
        slotRules,
        // 网关自己声明的上下文窗口 — 本地表常常没写或写得保守，这里是权威值。
        contextWindow: typeof m.context_window === 'number' ? m.context_window : null,
        maxTokens: typeof m.max_tokens === 'number' ? m.max_tokens : null,
      })
    }
  }

  const described = new Map()
  for (const item of metrics) {
    if (!item || typeof item.model_id !== 'string') continue
    described.set(item.model_id.toLowerCase(), {
      label: typeof item.model_name === 'string' && item.model_name.length > 0 ? item.model_name : item.model_id,
      desc: typeof item.model_desc === 'string' ? item.model_desc : '',
    })
  }

  const localAll = [...VERIFIED_MODELS, ...AVAILABLE_BUT_HIDDEN]
  const localById = new Map(localAll.map((m) => [m.id, m]))
  const out = []
  const seen = new Set()

  // 先按网关目录顺序出（前端列表顺序跟网关一致，等于「网关有什么」一目了然）
  for (const item of metrics) {
    if (!item || typeof item.model_id !== 'string') continue
    if (DIRECTORY_ONLY_MODELS.includes(item.model_id)) continue // 目录陷阱：大写 GLM-5.3 实测 404
    const id = item.model_id
    if (seen.has(id)) continue
    seen.add(id)
    const local = localById.get(id) || {}
    const p = pricing.get(id) || {}
    const desc = described.get(id.toLowerCase())
    out.push({
      id,
      name: local.name || (desc && desc.label) || id,
      description: local.description || (desc ? desc.desc.slice(0, 120) : ''),
      context: contextWindowOf({ id, context: local.context }),
      thinking: local.thinking || null,
      imageCapable: local.imageCapable === true || p.images === true,
      // 读图模型在网关 builtin 里没有 credit 段，但本地实测零积分 —— 显示 0x 而不是 -。
      ratioDisplay: p.display || (local.freeRatio === true ? '0x' : null),
      freeRatio: local.freeRatio === true,
      unitPrice: p.input || p.output ? `${p.input || '?'}/${p.output || '?'}` : null,
      // 分时段价（2026-11-22）：见下面 local 分支同一段的说明。
      priceSlots: Array.isArray(p.slots) ? p.slots : [],
      slotRules: p.slotRules || {},
      // 网关自己声明的窗口（本地表常写得保守，这里是权威值）。
      gatewayContext: p.contextWindow || null,
      gatewayMaxTokens: p.maxTokens || null,
      // 本地表里没有 = 网关新发现，未实测
      discovered: !localById.has(id),
      source: localById.has(id) ? 'local+gateway' : 'gateway-only',
    })
  }
  // 本地有、目录没返回的（网关抽风 or 目录不下发，比如 GLM-5.1）也补上
  for (const m of localAll) {
    if (seen.has(m.id)) continue
    seen.add(m.id)
    const p = pricing.get(m.id) || {}
    out.push({
      id: m.id,
      name: m.name,
      description: m.description || '',
      context: contextWindowOf(m),
      thinking: m.thinking || null,
      imageCapable: m.imageCapable === true,
      ratioDisplay: p.display || (m.freeRatio === true ? '0x' : null),
      freeRatio: m.freeRatio === true,
      unitPrice: p.input || p.output ? `${p.input || '?'}/${p.output || '?'}` : null,
      // 分时段价（2026-11-22）：把每段与时段规则原样带出去，前端自己按时钟选。
      // 这里不做「现在是哪段」的判断 —— 一份目录会被缓存 5 分钟甚至更久，
      // 在那份数据上算出来的「此刻价」很快就过期了，交给渲染那一刻算才准。
      priceSlots: Array.isArray(p.slots) ? p.slots : [],
      slotRules: p.slotRules || {},
      discovered: false,
      source: 'local',
    })
  }
  // 记一份快照给 activeModels() 用：它要在没有 network 的情况下回答
  // 「这个被勾上的新发现模型是什么」，本地表里没有就只能靠这里。
  lastCatalogSnapshot = out
  // 单价快照也存一份（2026-11-29）：/usage 要按 token 反算积分构成，
  // 而 pricing 是这个函数的局部变量。没抓到单价时就保持旧快照，别清空 ——
  // 一次抓失败不该让「积分拆分」整块消失。
  if (pricing.size > 0) pricingSnapshot = pricing
  return out
}

// 只要「开关打开的那批」（给 listModels 用）：抓全量后按开关过滤。
export async function fetchActiveCatalog(credential, signal) {
  const all = await fetchCatalogWithCredential(credential, signal)
  const toggle = toggleOnly()
  return all.filter((m) => toggle[m.id] === true)
}

// ---------- 分时段价格（2026-11-22 加） ----------
//
// 网关的 credit 是「按时段分段」的数组，每段带 time_slot_id：
//   default   平常价
//   off_peak  错峰价（规则写在 time_slots.off_peak.schedule，6 段 cron + duration 小时）
// 实测（2026-11-22 22:19 直接打 /v1/model/builtin）：
//   deepseek-v4.1-flash      default 0.18x / off_peak 0.09x（5 折）
//   deepseek-v4.1-flash-1017 default 0.18x / off_peak 0.12x（约 33%）
//   speed                    default 0.18x / off_peak 0.12x
// 两者都是「每晚 21:00 起 11 小时」，即 21:00–次日 07:59。
//
// 为什么要算「现在哪一段」：只报平常价会让夜间用户看到比真实扣费贵一倍的数字，
// 反而把便宜的模型换掉。判断失败一律退回 default —— 宁可显示平常价，
// 也不凭猜给一个更便宜的假数字。

// 网关给的是 6 段 cron（`0 0 21 * * *` = 每天 21:00:00 起）+ duration 小时。
// 不引 cron parser：实测只有这一种形状，只读「秒 分 时」三个位置。
export function pickTimeSlot(slotRules, now) {
  if (!slotRules || typeof slotRules !== 'object') return null
  const d = now instanceof Date ? now : new Date()
  if (isNaN(d.getTime())) return null
  const nowSec = d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds()
  for (const [slot, rule] of Object.entries(slotRules)) {
    if (!rule || slot === 'default') continue
    if (!rule.schedule) continue
    const parts = String(rule.schedule).trim().split(/\s+/)
    if (parts.length !== 6) continue
    const startH = Number(parts[2])
    const startM = Number(parts[1])
    const startS = Number(parts[0])
    if (!Number.isFinite(startH) || !Number.isFinite(startM)) continue
    const span = typeof rule.duration === 'number' && rule.duration > 0 ? rule.duration : 0
    if (!span) continue
    const startSec = startH * 3600 + startM * 60 + (Number.isFinite(startS) ? startS : 0)
    const endSec = startSec + span * 3600
    // 窗口跨天（21:00 + 11h = 次日 08:00）时分两段判。
    const hit =
      endSec <= 86400
        ? nowSec >= startSec && nowSec < endSec
        : nowSec >= startSec || nowSec < endSec - 86400
    if (hit) return slot
  }
  return null
}

// 算「当前该显示哪一段价」。返回 { display, unitPrice, slot, offPeak, notice }。
//
// 入参兼容两种形状：
//   · 目录行（fetchCatalogWithCredential 的输出，字段是 priceSlots / ratioDisplay）
//   · pricing 里的条目（字段是 slots / display）
// 2026-11-22 踩过：只认 slots，传目录行进来时永远取不到值，返回全 null。
export function effectivePrice(pricingEntry, now) {
  const p = pricingEntry || {}
  const slots = Array.isArray(p.slots) ? p.slots : Array.isArray(p.priceSlots) ? p.priceSlots : []
  const rules = p.slotRules || {}
  const baseDisplay = p.display || p.ratioDisplay || null
  const basePrice = p.unitPrice || (p.input || p.output ? `${p.input || '?'}/${p.output || '?'}` : null)
  const active = pickTimeSlot(rules, now)
  const hit = active ? slots.find((s) => s && s.slot === active) : null
  const notice = active && rules[active] ? rules[active].notice : null

  // 错峰信息：与 default 段有价差就报出来，让面板能说「夜里更便宜、几折」。
  const base = slots.find((s) => s && s.slot === 'default') || null
  let offPeak = null
  if (base && base.display) {
    const cheaper = slots
      .filter((s) => s && s.slot !== 'default' && s.display)
      .sort((a, b) => parseFloat(a.display) - parseFloat(b.display))[0]
    if (cheaper && cheaper.display !== base.display) {
      offPeak = {
        slot: cheaper.slot,
        display: cheaper.display,
        baseDisplay: base.display,
        notice: (rules[cheaper.slot] && rules[cheaper.slot].notice) || null,
      }
    }
  }

  const display = (hit && hit.display) || baseDisplay
  const unitPrice =
    hit && (hit.input || hit.output)
      ? `${hit.input || '?'}/${hit.output || '?'}`
      : basePrice

  return { display, unitPrice, slot: active || 'default', offPeak, notice }
}

// 清单变化的广播口：适配器实例注册一个，路由写完开关后点名清缓存。
// 不清的话 cancel 一个模型后下拉还得挂满 CATALOG_TTL_MS（5 分钟）才消失。
const cacheInvalidators = new Set()
export function onCatalogInvalidate(fn) {
  cacheInvalidators.add(fn)
  return () => cacheInvalidators.delete(fn)
}
export function invalidateCatalogCaches() {
  let n = 0
  for (const fn of cacheInvalidators) {
    try {
      fn()
      n++
    } catch {
      // 单个订阅者出错不该挡住其他人
    }
  }
  return n
}

// 以下三个表留着备查，不参与注册。它们记录了「实测能用但当前不提供」的模型，
// 下次要换模型时直接从这里抄，不用重新打一轮探测。
export const AVAILABLE_BUT_HIDDEN = [
  { id: 'GLM-5.1', name: 'GLM-5.1', description: '上一代旗舰，实测可用；ratio 0.05 与 GLM-5.2 同价，没有用它代替 GLM-5.2 的理由', context: 202752, thinking: 'optional', creditRatio: 1.32 },
  // GLM-5.2 于 2026-10-21 从注册表下架：三次真实调用只有 cmp5 r2 成功，
  // 另外两次都是 status=200 但流中断、正文 0 字，且失败照样扣积分（burn 那次扣 9.47）。
  // 它 ratio 0.05 是全表最高（每积分只换 0.05 元算力），贵且不稳，两头不占。
  // 想恢复就把它抄回 VERIFIED_MODELS，HMR 立即生效。
  { id: 'GLM-5.2', name: 'GLM-5.2', description: '最新旗舰，专为长程任务打造；实测 1/3 成功（两次流中断且照扣积分），ratio 0.05 全表最高，已下架', context: 202752, thinking: 'optional' },
  { id: 'openpangu-2.0-pro', name: 'OpenPangu-2.0-Pro', description: 'ratio 0.028（比 glm-5.3 便宜 1/3）但对比里「恰好两句」两轮都只写一句，指令遵循差一档；输入超 32k 还会跳第二档涨价', context: 524288, thinking: 'optional' },
  { id: 'glm-5.2-sft-harmony', name: 'GLM-5.2-ArkTS-SPARK', description: '基于 GLM-5.2 增训鸿蒙代码与开发知识；ratio 0.05 与 GLM-5.2 同价、代码同构，无存在必要', context: 202752, thinking: 'optional' },
  { id: 'kimi-k2.6', name: 'Kimi-K2.6', description: '不带视觉的 K2.6，实测可用', context: 202752 },
  // 福利通道（免积分、按 token 计额度，上限 1000 万/天）。请求体必须带
  // maas_type:'benefit' 才走这条道，否则一律 429；实测成功率约 1/4，
  // 429 时重试同一请求往往就过，所以下游要做好重试。
  // 注意：它照样是"真正的白送"，只是用户本次要只留一个，所以登记在这里。
  //
  // thinking 原先没写，2026-10-28 补上 'optional'（实测它会思考）：
  //   mt=1200 默认 → 思考 1889 字、正文 0 字、finish=length；关思考 → 正文 1099 字。
  // 不写这个字段时，小预算兜底那条规则会漏掉它（那条原先只认 optional）。
  // 兜底规则现在改成「不是 always 就兜」，所以这里写了也只是把能力说清楚，
  // 好让 GUI 里能出现「不思考（更快更省）」这一档。
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash（福利通道）', description: '免积分，走福利额度，快速模型；实测会思考，小预算需关思考否则正文 0 字', context: 202752, thinking: 'optional', benefit: true },
]

// 视觉模型的注册表在 VISION_MODELS（已并入 VERIFIED_MODELS）。
//
// 留个记录：非视觉模型收到图片一律回 406 InferHub.001001020.406（GLM-5.2 /
// GLM-5.1 / glm-5.3 / openpangu-2.0-pro / deepseek-v4.1-flash 逐个试过）。
// 所以 projectUserContent() 对非视觉模型把 image 块换成固定文字占位 ——
// 宁可让模型看见「这里原本有一张图」，也不能让它 406 掉整轮。

// 目录里有、实测 404 的，单独记一笔：网关下发了但不给用，
// 留着这份名单是为了下次有人问「为什么列表和后台看到的不一样」时能答上来。
export const DIRECTORY_ONLY_MODELS = ['GLM-5.3']

// ---------- 签名（与 host 那半同一套规则，单独放一份免得跨模块耦合） ----------

function sha256hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

export function signRequest(method, urlStr, body, ak, sk) {
  const url = new URL(urlStr)
  let canonicalUri = url.pathname
  if (!canonicalUri.endsWith('/')) canonicalUri += '/'
  const query = [...url.searchParams.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&')
  const dateStamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  const payloadHash = sha256hex(body || Buffer.alloc(0))
  const headers = new Map([
    ['host', url.host],
    ['x-sdk-content-sha256', payloadHash],
    ['x-sdk-date', dateStamp],
  ])
  if (method !== 'GET' && method !== 'HEAD') {
    headers.set('content-type', 'application/json')
  }
  const signedHeaders = [...headers.keys()].sort()
  const canonicalRequest = [
    method,
    canonicalUri,
    query,
    signedHeaders.map((k) => `${k}:${headers.get(k)}`).join('\n'),
    '',
    signedHeaders.join(';'),
    payloadHash,
  ].join('\n')
  const stringToSign = `SDK-HMAC-SHA256\n${dateStamp}\n${sha256hex(Buffer.from(canonicalRequest, 'utf8'))}`
  const signature = createHmac('sha256', Buffer.from(sk, 'utf8'))
    .update(Buffer.from(stringToSign, 'utf8'))
    .digest('hex')
  const out = Object.fromEntries(headers)
  delete out.host
  out.Authorization = `SDK-HMAC-SHA256 Access=${ak},SignedHeaders=${signedHeaders.join(';')},Signature=${signature}`
  return out
}

// ---------- 图片投影（2026-10-22 接视觉模型）----------
//
// 宿主的图片不是裸 base64，而是 ImageAttachmentRef：
//   { type: 'image', attachment: { attachmentId: 'sha256:<64hex>', mediaType,
//                                   bytes, width, height, name? }, offloaded?: true }
// 裸适配器（不像 Qoder 那样套 PiAiAdapter）拿不到宿主内部那套解包，
// 所以必须自己注入 attachments 服务、调 readImageRequest() 换成字节，
// 再投影成 OpenAI 的 { type:'image_url', image_url:{ url:'data:...' } }。
//
// 上游容量实测（_codearts_probe/imgbig.mjs，2026-10-22）：
//   16x16(744B) / 512x512(1.0MB) / 1024x1024(2.0MB) / 1800x1800(2.5MB PNG,
//   base64 后 3.4MB) 全部 200 且正确报出颜色 → 2.5MB 原图可过。
// 取保守值 2 MiB（base64 后约 2.7 MB），长边限 2048（宿主归一化本来也是 2048 上限）。
const IMAGE_REQUEST_MAX_BYTES = 2 * 1024 * 1024
const IMAGE_REQUEST_MAX_EDGE = 2048
// 与宿主 DEFAULT_MAX_IMAGES_PER_MESSAGE 同名同值，超出的图换成占位文字。
const IMAGE_MAX_PER_MESSAGE = 20
const IMAGE_OMITTED_TEXT = '[图片已省略：超出本次请求的图片预算]'
const IMAGE_OFFLOADED_TEXT = '[图片已省略：为节省请求体积被宿主卸载]'
const IMAGE_FAILED_TEXT = '[图片已省略：无法读取该附件]'
// 用户只发了图、没打字时补的占位（见 projectMessages 里 2026-11-28 的订正注释）。
// 绝不能是空串 —— 网关对空 text 块是硬 400 `text content is empty`。
const IMAGE_NO_CAPTION_TEXT = '[用户只发送了图片，没有文字说明]'
// 工具成功但没有任何输出时补的占位（例如命令只落文件、不打印）。
// 空 content 会被网关拒，见 projectMessages 里 assistant/tool 两个分支的注释。
const EMPTY_TOOL_RESULT_TEXT = '[工具执行完成，没有输出]'
// 空 user / system 正文的兜底占位（repairEmptyContents 用）。
const EMPTY_USER_TEXT = '[空消息]'
// 撞 504 降级到不能读图的模型时用这条（见 stripImagesFromBody）。
const IMAGE_DOWNGRADE_OMITTED_TEXT = '[图片已省略：本轮撞 504 后自动降级到不支持读图的模型]'

// 图片请求目标：长边收到 2048 以内，保持比例，字节预算 2 MiB。
// attachments.readImageRequest 会按这个目标重新编码（必要时降分辨率/降质量），
// 所以哪怕原图 4 MiB 也能拿到一个能发出去的版本。
function imageRequestTargetOf(ref) {
  const rawWidth = Number(ref && ref.width) > 0 ? Number(ref.width) : IMAGE_REQUEST_MAX_EDGE
  const rawHeight = Number(ref && ref.height) > 0 ? Number(ref.height) : IMAGE_REQUEST_MAX_EDGE
  const longest = Math.max(rawWidth, rawHeight)
  const scale = longest > IMAGE_REQUEST_MAX_EDGE ? IMAGE_REQUEST_MAX_EDGE / longest : 1
  return {
    width: Math.max(1, Math.round(rawWidth * scale)),
    height: Math.max(1, Math.round(rawHeight * scale)),
    maxBytes: IMAGE_REQUEST_MAX_BYTES,
  }
}

// 把一张图变成 data URL。任何一步失败都返回 null（调用方换成占位文字），
// 绝不让一张读不出来的图把整轮对话打死。
async function toImageDataUrl(block, deps, signal) {
  const ref = block && block.attachment ? block.attachment : null
  if (!ref || typeof ref.attachmentId !== 'string' || ref.attachmentId.length === 0) return null
  let attachments = null
  try {
    attachments = typeof deps.resolveAttachments === 'function' ? deps.resolveAttachments() : null
  } catch (error) {
    deps.logger?.warn?.(`[dsh-codearts-board] 取 attachments 服务失败: ${error && error.message ? error.message : error}`)
    return null
  }
  if (!attachments || typeof attachments.readImageRequest !== 'function') {
    deps.logger?.warn?.('[dsh-codearts-board] 宿主没有 attachments 服务，图片无法投影')
    return null
  }
  try {
    const version = await attachments.readImageRequest(ref, imageRequestTargetOf(ref), signal)
    const data = version && version.data
    if (!data || typeof data.length !== 'number' || data.length === 0) return null
    const mediaType = version.mediaType || ref.mediaType || 'image/png'
    const base64 = Buffer.isBuffer(data) ? data.toString('base64') : Buffer.from(data).toString('base64')
    return `data:${mediaType};base64,${base64}`
  } catch (error) {
    deps.logger?.warn?.(`[dsh-codearts-board] 读取图片失败 ${ref.attachmentId.slice(0, 15)}…: ${error && error.message ? error.message : error}`)
    return null
  }
}

// 逐条消息把图片解成 data URL，返回与 messages 等长的平行数组：
//   每一项是 null（该条没有图，按纯文本照旧投影）或 OpenAI 内容块数组。
// 拆成独立一步是因为 projectMessages 是同步的，而读图必须 await。
async function resolveImageContents(messages, deps, signal, acceptImages) {
  const list = Array.isArray(messages) ? messages : []
  const resolved = new Array(list.length).fill(null)
  for (let index = 0; index < list.length; index += 1) {
    const message = list[index]
    if (!message || message.role !== 'user' || !Array.isArray(message.content)) continue
    const hasImage = message.content.some((block) => block && block.type === 'image')
    if (!hasImage) continue
    const parts = []
    let imageCount = 0
    for (const block of message.content) {
      if (!block) continue
      if (block.type === 'text' && typeof block.text === 'string') {
        parts.push({ type: 'text', text: block.text })
        continue
      }
      if (block.type !== 'image') continue
      imageCount += 1
      // 非视觉模型收到 image 块一律回 406 InferHub.001001020.406，
      // 所以这里换成占位文字 —— 让它知道「原本有张图」总好过整轮报错。
      if (acceptImages !== true) {
        parts.push({ type: 'text', text: IMAGE_OMITTED_TEXT })
        continue
      }
      if (block.offloaded === true) {
        parts.push({ type: 'text', text: IMAGE_OFFLOADED_TEXT })
        continue
      }
      if (imageCount > IMAGE_MAX_PER_MESSAGE) {
        parts.push({ type: 'text', text: IMAGE_OMITTED_TEXT })
        continue
      }
      const url = await toImageDataUrl(block, deps, signal)
      if (url === null) {
        parts.push({ type: 'text', text: IMAGE_FAILED_TEXT })
        continue
      }
      parts.push({ type: 'image_url', image_url: { url } })
    }
    resolved[index] = parts.length > 0 ? parts : null
  }
  return resolved
}

// 降级到「不能读图」的模型时，把 body 里已经解析好的 image_url 换回占位文字。
//
// 为什么必须单独有这一步：resolveImageContents 是在**重试循环外面**按**原模型**
// 的能力算的（model.imageCapable），撞 504 后的降级分支只改 body.model、不动
// body.messages —— 于是 image_url 会原样发给降级目标。openpangu-2.0-flash 是纯
// 文本模型，收到图就回 `InferHub.001001020.406: The request model is not multimodal`，
// 用户看到的就是「CodeArts 流内错误 406」，而真正的原因（撞了 504、被降级）一点都看不出来。
// 2026-11-25 实测确认：deepseek-v4.1-flash-1017 带图 200 正常，openpangu-2.0-flash 带图 406。
//
// 返回被换掉的图片张数（0 表示这条 body 里本来就没图）。
function stripImagesFromBody(body) {
  if (!body || !Array.isArray(body.messages)) return 0
  let dropped = 0
  for (const message of body.messages) {
    if (!message || !Array.isArray(message.content)) continue
    let touched = false
    const parts = []
    for (const part of message.content) {
      if (part && part.type === 'image_url') {
        dropped += 1
        touched = true
        parts.push({ type: 'text', text: IMAGE_DOWNGRADE_OMITTED_TEXT })
        continue
      }
      parts.push(part)
    }
    if (touched) message.content = parts
  }
  return dropped
}

// ---------- 消息投影：DSH 的 message 形状 → OpenAI chat 形状 ----------

function textOf(content) {
  // 纯字符串也算合法内容。宿主一律发块数组，但任何人手写
  // `messages: [{role:'user', content:'hi'}]`（自测、e2e、脚本）都会走到这里；
  // 以前只认块数组，字符串被投影成空串，网关回
  // `InferHub.ModelArts.81001.400: 未正常接收到prompt参数` ——
  // 2026-10-28 排查了半天才定位到是投影把自己把 prompt 洗没了。
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('')
}

function toolCallsOf(content) {
  if (!Array.isArray(content)) return []
  const calls = []
  for (const block of content) {
    if (block && block.type === 'tool-call') {
      // 没有 id 的工具调用一律不发：网关不会拒收，它会**自己编一个**
      // `${函数名}:${序号}` 塞进历史（2026-11-28 那次的 hindsight_search_pages:0
      // 就是这个形状），而工具结果回来带的是宿主的原 id，两边对不上 →
      // 81001.400「必须被 tool 消息回应」，且之后每轮都 400。
      // 这种调用本来也没法配对，丢掉是唯一自洽的处理。
      const id = typeof block.id === 'string' ? block.id : ''
      if (id.length === 0) {
        inputBudgetStats.droppedAnonymousToolCalls += 1
        continue
      }
      calls.push({
        id,
        type: 'function',
        function: { name: String(block.name || ''), arguments: String(block.arguments || '{}') },
      })
    }
  }
  return calls
}

// 工具参数是不是一个能用的 JSON 对象。
// 为什么需要这条判据：模型被 max_tokens 截断时会交出**半个 JSON**
// （2026-10-28 实测 kimi-k3 mt=200：argsLen=493、Unterminated string in JSON at position 493），
// 而宿主 app.asar 里 parseArguments() 是 `try JSON.parse catch return raw` ——
// 非法 JSON 会被原样当字符串传下去，工具要么莫名失败，要么拿到一个字符串当参数对象用。
// 所以「参数不是合法 JSON 对象」的工具调用一律不许交出去。
function isUsableToolArgs(text) {
  if (typeof text !== 'string' || text.length === 0) return false
  try {
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
  } catch {
    return false
  }
}

// system / developer → system；user → user；assistant → assistant(+tool_calls)；
// tool → tool(tool_call_id)。空 assistant 消息（只有 reasoning）不发，网关会 400。
//
// imageContents 是 resolveImageContents() 的产物（与 messages 等长的平行数组）。
// 给了就用它替换该条 user 消息的 content；没给或为 null 就退回纯文本投影。
function projectMessages(options, imageContents) {
  const out = []
  const messages = Array.isArray(options.messages) ? options.messages : []
  if (typeof options.system === 'string' && options.system.length > 0) {
    out.push({ role: 'system', content: options.system })
  }
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (!message || typeof message.role !== 'string') continue
    const text = textOf(message.content)
    if (message.role === 'system' || message.role === 'developer') {
      // 空 system 一律不发。原来这里在 out 为空时「即使空也发」，为了占住 system 位置；
      // 但空 content 正是 81001.400 `text content is empty` 的一种形状
      // （2026-11-28 由 projectMessages 的另一处空串引出，见下面 user 分支的注释）。
      // 位置这件事由「第一条非空 system 自然落到开头」保证，不需要拿空串去占。
      if (text.length > 0) out.push({ role: 'system', content: text })
      continue
    }
    if (message.role === 'user') {
      const withImages = Array.isArray(imageContents) ? imageContents[index] : null
      // 有图时 content 必须是数组。
      //
      // 2026-11-28 订正：原来这里给「只有图没有字」的消息补了一个
      // `{ type: 'text', text: '' }`，注释写着「补一句空串最稳」—— 实测正相反：
      // 网关对**空 text 块**是硬拒绝，
      //   InferHub.ModelArts.81001.400: Invalid request: text content is empty
      // 触发条件很窄：用户只发图、一个字都不打（session-d203ed88 那条 2032×322 的
      // image.png 就是纯图，textLen=0）。全盘历史里只出现过这一次，所以一直没被发现。
      // 现在补的是**非空**占位文字：既满足「至少一个 text 块」，又不给网关空串。
      if (withImages && withImages.length > 0) {
        const hasText = withImages.some((part) => part.type === 'text' && typeof part.text === 'string' && part.text.length > 0)
        const parts = hasText ? withImages : [{ type: 'text', text: IMAGE_NO_CAPTION_TEXT }, ...withImages]
        out.push({ role: 'user', content: parts })
        continue
      }
      // 退回纯文本投影时也可能空：消息里只有图、而 imageContents 没覆盖到它
      // （别的调用方没走 resolveImageContents）。空串照样会被网关拒，补占位。
      const hadImage = Array.isArray(message.content) && message.content.some((block) => block && block.type === 'image')
      if (text.length === 0 && hadImage) {
        out.push({ role: 'user', content: IMAGE_NO_CAPTION_TEXT })
        continue
      }
      out.push({ role: 'user', content: text })
      continue
    }
    if (message.role === 'assistant') {
      const calls = toolCallsOf(message.content)
      if (calls.length === 0) {
        if (text.length > 0) out.push({ role: 'assistant', content: text })
        continue
      }
      // 正文为空时必须是 **null**，不能是空串。
      //
      // OpenAI 规范里「只有 tool_calls」的 assistant，content 允许 null；空串则不是
      // 合法形状。网关对这条的宽容度**按模型而异**：2026-11-28 实测同一个会话、
      // 同一份历史（session-d203ed88）—— turn 1/3/4 走 deepseek-v4.1-flash-1017 正常，
      // 只有 turn 2 换成 kimi-k3.1-pro 才回
      //   InferHub.ModelArts.81001.400: Invalid request: text content is empty。
      // 历史里 60 条 assistant 全都是这种「content:"" + tool_calls」，所以这不是边角：
      // 只要用挑食的模型，随时会踩。
      out.push({ role: 'assistant', content: text.length > 0 ? text : null, tool_calls: calls })
      continue
    }
    if (message.role === 'tool') {
      // 空工具结果同样发 null 前的占位文字：网关把空 content 当非法，
      // 而「工具成功但没输出」是真实存在的（例如命令只落文件不打印）。
      out.push({
        role: 'tool',
        tool_call_id: String(message.toolCallId || ''),
        content: text.length > 0 ? text : EMPTY_TOOL_RESULT_TEXT,
      })
    }
  }
  return out
}

// 「这轮到底发出去多少条消息」——诊断文案与 504 观测都用它。
//
// 为什么不能直接用 projected.length：那是**裁剪前**的条数。2026-10-30 那几次
// 001001005.400 的报错里写着「本轮实发 messages=5452 条」，而 5000 条上限 10-31 就加了
// —— 5452 是裁剪前的数，实际发出去的已经被裁到 5000 以内。拿着裁剪前的数字去判
// 「是不是条数超了」会永久判错。所以这里一律读 body.messages（真正上网关的那份）。
function sentMessageCount(body) {
  return body && Array.isArray(body.messages) ? body.messages.length : 0
}

// 发出去之前的最后一道扫：把「空 content」这种会被网关硬 400 的形状统一修掉。
//
// 为什么要有这一道，而不是只在 projectMessages 里补：空 content 的形状不止一处 ——
// 纯图无文字、只有 tool_calls 的 assistant、空工具结果、空 system，而且
// `stripImagesFromBody`（504 降级）和 `commitCompressFrame`（压缩注入）也会在
// 投影之后往 messages 里塞东西。逐个位置记住补一遍迟早漏，所以投影后的 body 统一过这一遍。
//
// 判据（2026-11-28 实测）：
//   InferHub.ModelArts.81001.400: Invalid request: text content is empty
//   · user / system：空串、或数组里没有**非空** text 块 → 非法
//   · tool：空串 / null → 非法（「工具成功但没输出」是真实存在的，补占位文字）
//   · assistant：**字符串空串**要改成 null（有 tool_calls 时）；数组形状一律原样放过，
//     那里面有东西，抹成 null 等于删正文 —— 压缩注入正是走数组那条路。
//   宽容度**按模型而异**：同一份历史 flash-1017 收、kimi-k3.1-pro 拒，所以不能赌模型。
//
// 返回修掉的处数（0 = 本来就没问题）。
function repairEmptyContents(body, logger) {
  if (!body || !Array.isArray(body.messages)) return 0
  const out = []
  let fixed = 0
  for (const message of body.messages) {
    if (!message || typeof message.role !== 'string') {
      out.push(message)
      continue
    }
    if (message.role === 'assistant') {
      const calls = Array.isArray(message.tool_calls) ? message.tool_calls : null
      // 「空」只认**字符串空串**。数组形状的 content（压缩注入等别处塞进来的）
      // 一律原样放过 —— 那里面有东西，抹成 null 等于删正文。
      const textEmpty = typeof message.content === 'string' && message.content.length === 0
      const textMissing = message.content === null || message.content === undefined
      if (calls && calls.length > 0) {
        // 有 tool_calls：content 必须是 null，不能是空串。
        if (textEmpty) {
          fixed += 1
          out.push({ ...message, content: null })
          continue
        }
        out.push(message)
        continue
      }
      if (textEmpty || textMissing) {
        // 既没工具调用又没正文 —— 这条发出去对模型毫无信息量，还会可能踩空 content。
        fixed += 1
        continue
      }
      out.push(message)
      continue
    }
    if (message.role === 'tool') {
      // 只认字符串空串；数组形状的 tool content 原样放过（同上，别把有内容的抹掉）。
      if (typeof message.content === 'string' && message.content.length === 0) {
        fixed += 1
        out.push({ ...message, content: EMPTY_TOOL_RESULT_TEXT })
        continue
      }
      if (message.content === null || message.content === undefined) {
        fixed += 1
        out.push({ ...message, content: EMPTY_TOOL_RESULT_TEXT })
        continue
      }
      out.push(message)
      continue
    }
    if (message.role === 'user' || message.role === 'system' || message.role === 'developer') {
      if (typeof message.content === 'string') {
        if (message.content.length === 0) {
          fixed += 1
          out.push({ ...message, content: EMPTY_USER_TEXT })
          continue
        }
        out.push(message)
        continue
      }
      if (Array.isArray(message.content)) {
        const hasNonEmptyText = message.content.some(
          (part) => part && part.type === 'text' && typeof part.text === 'string' && part.text.length > 0,
        )
        if (hasNonEmptyText) {
          out.push(message)
          continue
        }
        const hasImage = message.content.some((part) => part && part.type === 'image_url')
        fixed += 1
        out.push({
          ...message,
          // 图还在就必须留着图，只补一句非空说明；没图就整块换成说明文字。
          content: [{ type: 'text', text: hasImage ? IMAGE_NO_CAPTION_TEXT : EMPTY_USER_TEXT }, ...message.content.filter((p) => p && p.type === 'image_url')],
        })
        continue
      }
      out.push(message)
      continue
    }
    out.push(message)
  }
  if (fixed === 0) return 0
  body.messages = out
  try {
    logger?.warn?.(`[dsh-codearts-board] 修正了 ${fixed} 处空 content（网关会回 81001.400 text content is empty）`)
  } catch {
    /* logger 不可用时不要打断请求 */
  }
  return fixed
}

function projectTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  const out = []
  for (const tool of tools) {
    if (!tool || typeof tool.name !== 'string' || tool.name.length === 0) continue
    out.push({
      type: 'function',
      function: {
        name: tool.name,
        description: typeof tool.description === 'string' ? tool.description : '',
        parameters: tool.parameters && typeof tool.parameters === 'object' ? tool.parameters : { type: 'object', properties: {} },
      },
    })
  }
  return out.length > 0 ? out : undefined
}

function mapFinishReason(reason, sawToolCall) {
  // 预算是被吃光的（length/max_tokens）时，绝不能报 tool-calls —— 这条判据要在
  // sawToolCall 之前，原因是一条能毒死整个会话的实测链条：
  //
  //   1) 2026-10-28 实测 truncated_tool.mjs（真打网关，kimi-k3 mt=200 关思考）：
  //      finish=length 时模型**仍在吐 tool_calls**，参数 argsLen=493 且 JSON 非法
  //      （Unterminated string in JSON at position 493）。预算被截断，半个 JSON 就是产物。
  //   2) 宿主 app.asar 里 parseArguments() 是 `try { return raw ? JSON.parse(raw) : {} }
  //      catch { return raw }` —— 非法 JSON 原样当字符串交给工具执行，不抛错。
  //   3) 宿主 step 结尾（app.asar 约 17163900）的顺序是：**先** session.append('assistant/message')
  //      把消息写进历史，**再** `if (finish.kind === "max-tokens") return`。也就是说
  //      max-tokens 只跳过工具执行，那半个 tool_call 已经躺在历史里了。
  //   4) 2026-10-28 实测 poison_history.mjs（真打网关）：assistant 带 tool_calls 但后面没有
  //      对应的 tool 消息 → 400 `InferHub.ModelArts.81001.400: an assistant message with
  //      'tool_calls' must be followed by tool messages responding to each 'tool_call_id'`。
  //      而「坏参数 + 有 tool 结果」那组回 200 —— 网关**不校验参数是否合法 JSON**，
  //      只校验 tool_calls 有没有被回应。
  //
  // 串起来：一次预算截断报 tool-calls → 工具拿坏参数失败 → 或干脆没回 tool 消息 →
  // 历史里留下孤儿 tool_calls → 之后每一轮请求都 400 → 会话永久废掉。
  // 所以 finish=length 一律报 max-tokens，让宿主在写历史之后直接结束这一轮。
  if (reason === 'length' || reason === 'max_tokens') return { kind: 'max-tokens' }
  if (sawToolCall) return { kind: 'tool-calls' }
  if (reason === 'tool_calls' || reason === 'function_call') return { kind: 'tool-calls' }
  return { kind: 'stop' }
}

// usage 的 counts 是 disjoint 的：inputTokens 只算未命中缓存的输入。
function mapUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined
  const prompt = Number(usage.prompt_tokens)
  const completion = Number(usage.completion_tokens)
  if (!Number.isFinite(prompt) || !Number.isFinite(completion)) return undefined
  const cached = Number(usage.prompt_tokens_details && usage.prompt_tokens_details.cached_tokens)
  const cachedTokens = Number.isFinite(cached) && cached > 0 ? cached : 0
  const reasoning = Number(usage.completion_tokens_details && usage.completion_tokens_details.reasoning_tokens)
  return {
    inputTokens: Math.max(0, prompt - cachedTokens),
    outputTokens: completion,
    totalTokens: Number.isFinite(Number(usage.total_tokens)) ? Number(usage.total_tokens) : prompt + completion,
    ...(cachedTokens > 0 ? { cacheReadTokens: cachedTokens } : {}),
    ...(Number.isFinite(reasoning) && reasoning > 0 ? { reasoningTokens: reasoning } : {}),
  }
}

// ---------- SSE 解析 ----------
//
// 网关的流是标准 `data:{json}\n\n`，末行 `data:[DONE]`。
// 这里按行切，不依赖 chunk 边界——一个 chunk 里可能是半行。
// onChunk（可选）每收到一个网络 chunk 调一次，用来重置 callUpstream 的静默计时器。
async function* readSse(response, signal, onChunk) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      if (signal && signal.aborted) return
      const { done, value } = await reader.read()
      if (done) break
      if (typeof onChunk === 'function') onChunk()
      buffer += decoder.decode(value, { stream: true })
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '')
        buffer = buffer.slice(index + 1)
        if (line.length === 0) continue
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (payload.length === 0) continue
        if (payload === '[DONE]') return
        let parsed
        try {
          parsed = JSON.parse(payload)
        } catch {
          continue
        }
        yield parsed
      }
    }
  } finally {
    try {
      await reader.cancel()
    } catch {
      // 取消失败不影响已经吐出去的块。
    }
  }
}

// ---------- 换域判据 ----------

// 换域只应在**连接阶段**发生（理由见文件头 SNAP_BASE_FALLBACKS 的注释）：
// 响应头一到、流已经在跑，上游可能已经按生成量计费，重打就是双倍消耗。
//
// 判据只看错误本身，因为 callUpstreamOn 抛出来的错误不带 phase 信息
// （连接超时那支抛的是普通 Error，msg 是「…秒内没有返回响应头」）。
//
// https-fetch.js 走 node:https，DNS 解析失败 / 建连超时 / 连接被拒都以
// req.on('error', reject) 吐出普通 Error，code 带 ENOTFOUND / ETIMEDOUT /
// ECONNREFUSED 之类；message 形如
// `getaddrinfo ENOTFOUND snap-access.cn-north-4.myhuaweicloud.com`。
//
// 必须排除 message === 'aborted'：那是**用户自己点停止**的路径
// （https-fetch.js 的 onAbort 与 adapter.js 的 signal 处理都抛这个字符串），
// 不排除的话用户一取消就会白白重打一遍备用域。
const CONNECT_FAILURE_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ECONNABORTED',
  'UND_ERR_CONNECT_TIMEOUT',
  // [2026-12-07] 对端用 alert 70 拒绝了我们发起的 TLS 版本/会话票据：
  //   ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION（Node 自己 enamble 出来的 OpenSSL 形态）
  //   ERR_TLS_INVALID_PROTOCOL_VERSION / EPROTO + "SSL alert number 70"
  // 这三种都是「连接没建立起来」，不在计费点之后 —— 换一条新连接重打是安全的，
  // 而且正是对症的：https-fetch 已关掉 maxCachedSessions，新连接一定是完整握手。
  // 20:44 那次三轮全红，就是因为这组码不在集合里，一次机会都没给就交回去了。
  'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION',
  'ERR_TLS_INVALID_PROTOCOL_VERSION',
  'EPROTO',
])

function isConnectPhaseFailure(error) {
  if (!error || typeof error !== 'object') return false
  if (error.message === 'aborted') return false

  // [2026-11-28 修] 「连接阶段超时没拿到响应头」**不再**算可换域的故障。
  //
  // 换域的前提是两个域真的互为备份 —— 主域 .com 的 DNS 整段解析不出来时，
  // 换 .cn 确实能救回来（2026-11-17 的实测）。但连接超时不是这回事：
  // 它意味着「连接已经建立、请求已经发出、上游在排队」，两个域背后是
  // **同一套网关、同一个账号配额**。换域重打只会从 0 重新排一次队，
  // 把等待翻倍，然后才把错误交回去 —— 纯亏。
  if (error.code === 'CODEARTS_HEADERS_TIMEOUT') return false
  if (typeof error.message === 'string' && error.message.includes('秒内没有返回响应头')) return false

  // socket hang up：服务器主动关了连接但没有发 RST（优雅关闭 or 半开连接），
  // 常见于空闲连接被服务端回收、但客户端还以为活着。属于可安全重试的连接故障。
  if (typeof error.message === 'string' && error.message === 'socket hang up') return true

  // [2026-12-07] EPROTO 只在**协议错**时才归这里：证书错（CERT_*）不能重试，
  // 重打一百次也还是那张证书。所以再看一眼报文里是不是 alert 70（版本不接受）。
  if (typeof error.message === 'string' && error.message.includes('SSL alert number 70')) return true

  // DNS / 建连 / 连接被拒这一档才是真正该换域的。
  return typeof error.code === 'string' && CONNECT_FAILURE_CODES.has(error.code)
}

// ---------- 会话 id 派生 ----------

// 上游的并发名额按**会话**算，不按请求算（实测数据见 callUpstreamOn 里那段注释）：
// 不带 id 时每个请求都被当成一个新会话，同时起 3 个就顶格；
// 带上同一个 id，多个请求共享一个会话，就不再重复占名额。
//
// ---------- 多账号：按额度自动选号 ----------
//
// 目标（用户 2026-11-17 明确要的）：有多个号时，对话与签到都自动挑「额度最多」
// 的那个用；额度用完/接近用完的自动往后排。
//
// 三个必须守住的约束：
//
// ① **不能每个请求都去查额度**。实测查一次 = 0.44 秒（两个号就是 0.9 秒），
//    而 DSH 一轮 agent 十几步 —— 每步多等将近 1 秒是不可接受的。
//    所以额度表带 TTL 缓存，过期后在后台异步刷新，请求拿到的是上一版快照。
//
// ② **选不出来时必须有确定行为**。所有号都查不到额度（网络坏、凭据坏）时，
//    不能「随便挑一个」也不能报错 —— 退回第 0 个（用户填的第一个），
//    这与改造前「只用那一个号」完全一致，等于安全降级。
//
// ③ **手动指定优先**。用户如果显式指定了 index，就用那个，不参与自动挑选。
const CREDIT_TTL_MS = 60 * 1000
// 额度快照按**账号指纹**做 key，不是按数组下标。
//
// 2026-11-17 修：原来 key 是 index。删掉第一个号后，原本的「号 1」会变成
// 「号 0」，而缓存里 index 1 那条旧余额没被清 —— 于是新号 0 立刻继承了
// 上一个号的额度，选号直接选错人（而这个错不会报任何错，只是悄悄用了
// 一个额度不对的号）。用 ak 的短指纹做 key 之后，换文件、删号、调顺序
// 都不会串号。
const creditCache = new Map() // akKey → { remain, at, failed }

function akKeyOf(ak) {
  return createHash('sha256').update('credit:' + String(ak || ''), 'utf8').digest('hex').slice(0, 16)
}

// 清掉「已经不在账号列表里」的快照。
//
// 为什么需要：creditCache 是模块级 Map，进程活多久它就在多久。删掉一个号
// 之后它那条快照不会自己消失；如果隔几天又把同一个号加回来，第一次选号
// 会用到几天前的旧余额（这时它可能早已耗尽），选错号。
//
// 只保留当前列表里的 key，其余删除。在选号前调一次，代价是一个 N 元素的循环。
function pruneCreditCache(accounts) {
  if (!Array.isArray(accounts)) return
  const live = new Set(accounts.map((a) => akKeyOf(a && a.ak)))
  for (const key of [...creditCache.keys()]) {
    if (!live.has(key)) creditCache.delete(key)
  }
}

// 查一个号的积分余额。只返回 { ok, remain }，不抛。
//
// 为什么单独写而不复用 fetchCatalogWithCredential：那个函数会顺带抓
// /v1/model/builtin（单价表），是给「模型目录」用的重活。选号只关心一个数字，
// 不该为它多打一个端点 —— 两个号 × 每 60 秒一次，多打的那次纯属浪费。
async function callStats(credential, signal) {
  const bases = [SNAP_BASE, ...SNAP_BASE_FALLBACKS]
  const timeout = signal ? AbortSignal.any([AbortSignal.timeout(8000), signal]) : AbortSignal.timeout(8000)
  // 最后一个失败原因（2026-12-06 加）：两个域都连不上时把它带出去，
  // 否则上层只知道「status 0」，分不清是 DNS 挂了还是超时还是被拒。
  let lastErrorCode = null
  for (const base of bases) {
    const url = base + '/snap-manager/v1/statistics/plugin'
    const headers = signRequest('GET', url, Buffer.alloc(0), credential.ak, credential.sk)
    applyExtraHeaders(headers, credential)
    const res = await httpsFetch(url, { method: 'GET', headers, signal: timeout }).catch((error) => {
      if (error && typeof error.code === 'string') lastErrorCode = error.code
      else if (error && typeof error.message === 'string') lastErrorCode = error.message.slice(0, 40)
      return null
    })
    if (!res) continue
    if (!res.ok) return { ok: false, status: res.status, json: null, errorCode: 'HTTP_' + res.status }
    const json = await res.json().catch(() => null)
    if (!json) return { ok: false, status: res.status, json: null, errorCode: 'BAD_JSON' }
    return { ok: true, status: res.status, json }
  }
  return { ok: false, status: 0, json: null, errorCode: lastErrorCode || 'UNREACHABLE' }
}

// 从 statistics 响应里取总余额。口径与 index.js 的 parseCredits 一致：
// 只认 usageTotalPackageCredit 的 package_credit_remain，**不累加**三个分类
// （basic/bonus 是它的子集，加了会翻倍）。
function parseCreditsForAdapter(json) {
  const metrics = (json && json.metrics) || []
  const total = metrics.find((m) => m && m.name === 'usageTotalPackageCredit')
  if (!total) return null
  const v = total.package_credit_remain
  const n = typeof v === 'number' ? v : Number(v)
  return { remain: Number.isFinite(n) ? n : null }
}

// 刷新一个号的额度快照。失败记 failed，不抛 —— 选号不能因为查额度失败而崩。
// key 用 ak 指纹（理由见 creditCache 的注释）。
async function refreshOneCredit(index, credential) {
  const key = akKeyOf(credential && credential.ak)
  try {
    const res = await callStats(credential)
    if (!res || !res.ok) {
      // 失败原因存进快照（2026-12-06 加）：/status 卡片能直接说清
      // 「这个号为什么查不到余额」——DNS 挂了还是 401 还是 500。
      creditCache.set(key, {
        remain: null,
        at: Date.now(),
        failed: true,
        failReason: (res && res.errorCode) || 'UNKNOWN',
      })
      return
    }
    const credits = parseCreditsForAdapter(res.json)
    const remain = credits && typeof credits.remain === 'number' ? credits.remain : null
    // 2026-11-29：除了余额，再记两个能判断「这号该不该先花」的字段。
    //
    //   amount   周期总额 —— 有它才能算剩余百分比；
    //   expiring 即将过期的积分数 —— 上游直接给的，这部分放着不用就作废。
    //
    // 之前只存 remain，「余额最多优先」的选号策略因此看不见这两种损失：
    // 一个号剩 1292 而别的号剩 5900，它永远排不上，那 1292 到期就白扔。
    creditCache.set(key, {
      remain,
      amount: credits && typeof credits.amount === 'number' ? credits.amount : null,
      expiring: credits && typeof credits.expiring === 'number' ? credits.expiring : null,
      at: Date.now(),
      failed: remain === null,
      failReason: remain === null ? 'NO_CREDIT_FIELD' : null,
    })
  } catch (error) {
    creditCache.set(key, {
      remain: null,
      at: Date.now(),
      failed: true,
      failReason: (error && (error.code || error.message)) ? String(error.code || error.message).slice(0, 40) : 'THROW',
    })
  }
}

// 上游**自己**告诉我们这个号积分没了 —— 把快照改成 remain=0。
//
// 为什么需要它：creditCache 的 TTL 是 60 秒，而且失败时写的是
// `{remain: null, failed: true}`，不是「0」——failed 的号只会被 skip，
// 不会被判「用光了」。于是即便网关已经回 TM.00001050，下一次 pickAccountIndex
// 仍可能凭 60 秒内的旧快照（remain 还是个正数）再挑它一次，再白撞一次 400。
//
// 上游的实际报文（2026-11-29 现场，HTTP 400）：
//   {"text":"[DONE]","error_code":"TM.00001050",
//    "error_msg":"您的积分已耗尽，请关注活动积分领取活动或者升级套餐"}
// 这跟「参数写错」毫无关系，却因为 400 被一刀切成 INVALID_REQUEST，
// 界面上只说「请求本身不合法」——人只能去改参数，永远查不到是欠费。
function markCreditExhausted(credential) {
  const key = akKeyOf(credential && credential.ak)
  const prev = creditCache.get(key)
  creditCache.set(key, {
    remain: 0,
    amount: prev && typeof prev.amount === 'number' ? prev.amount : null,
    expiring: 0,
    at: Date.now(),
    failed: false,
  })
}

// 上游说这个号积分耗尽的判据。
//
// 认三种写法：业务码 TM.00001050、中文原文「积分已耗尽」，以及极简的
// credit...exhaust 英文。宁可多认一点：认错成这个码的代价是把一次业务 400
// 说成欠费，认不出来的代价是让人去改参数改到天亮。
function isCreditExhaustedError(text) {
  const body = String(text || '')
  return /TM\.00001050/.test(body) || /积分已耗尽/.test(body) || /credit[^"]{0,20}exhaust/i.test(body)
}

// 账本口径的账号指纹：'baseline:' + ak 的 sha256 前 16 位。
//
// 与 usage-ledger.ledgerAccountKey 同一个公式（那边也有一份，因为 adapter 不能
// 反过来 import index.js）。**不能**用 creditCache 的 'credit:' 前缀 —— 两个前缀
// 算出来的 key 完全不同，拿 credit: 去查账本永远查不到，日耗恒 0。
function ledgerKeyOf(ak) {
  return createHash('sha256').update('baseline:' + String(ak || ''), 'utf8').digest('hex').slice(0, 16)
}

// 今天这个号已经花掉多少积分（账本 days[今天].cr[指纹].u）。
//
// 选号拿它当主判据用（均摊）：谁今天花得少就先用谁。这样余额自然往平均线上走，
// 不需要额外的「追债」机制 —— 某号今天被打猛了，明天它 spentToday 低，第一个被选中。
function spentTodayOf(accountAks, now) {
  let ledger = null
  try {
    ledger = getLedger()
  } catch {
    return {}
  }
  const d = now instanceof Date ? now : new Date()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const dayKey = `${d.getFullYear()}-${m}-${dd}`
  const bucket = (ledger && ledger.days && ledger.days[dayKey]) || {}
  const cr = (bucket && bucket.cr) || {}
  const out = {}
  for (const ak of accountAks) {
    const row = cr[ledgerKeyOf(ak)]
    out[ak] = row && typeof row.u === 'number' && Number.isFinite(row.u) ? row.u : 0
  }
  return out
}

// 昨天每个号花了多少，用来做「昨日衰减」——避免每天早上都从同一个号开始打。
//
// 为什么需要：spent 只看今天，每天零点清零。如果每天早上都是「大家都是 0」，
// 就退化回「余额多的优先」，结果每天第一个号被猛打。把昨天的消耗打个折
// 加进来，昨天打得多的号今天开头会往后排，长期更均匀。
function spentYesterdayOf(accountAks, now) {
  let ledger = null
  try {
    ledger = getLedger()
  } catch {
    return {}
  }
  const d = now instanceof Date ? new Date(now.getTime()) : new Date()
  d.setDate(d.getDate() - 1)
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const dayKey = `${d.getFullYear()}-${m}-${dd}`
  const bucket = (ledger && ledger.days && ledger.days[dayKey]) || {}
  const cr = (bucket && bucket.cr) || {}
  const out = {}
  for (const ak of accountAks) {
    const row = cr[ledgerKeyOf(ak)]
    out[ak] = row && typeof row.u === 'number' && Number.isFinite(row.u) ? row.u : 0
  }
  return out
}

// 每号最近几天的日均积分消耗（2026-11-29 加，供选号判「快见底」用）。
//
// 从用量账本读：days[*].cr[指纹].u 是「那天这个号花了多少积分」。
// 只取**有记录的最后 N 天**求平均，跳过没记录的天 —— 那天没跑不等于那天没花，
// 按 0 算会把日均压低，让「还剩多少」算得过于乐观。
//
// 账本一条都没有（刚装、或那天全没跑）就返回 0，调用方会退回相对判据。
function dailyCreditOf(accountAks, days) {
  const N = typeof days === 'number' && days > 0 ? days : 3
  let ledger = null
  try {
    ledger = getLedger()
  } catch {
    return {}
  }
  const allDays = Object.keys((ledger && ledger.days) || {}).sort()
  const recent = allDays.slice(-N)
  // **指纹口径必须用账本那一个**（'baseline:' + ak），不是 creditCache 的 'credit:'。
  // 2026-11-29 踩过：两个前缀算出来的 key 完全不同，用 credit: 去查账本永远查不到，
  // 日耗恒为 0，于是「快见底」永远不成立、低余额号还是选不上。
  const out = {}
  for (const ak of accountAks) {
    const key = ledgerKeyOf(ak)
    let sum = 0
    let n = 0
    for (const d of recent) {
      const cr = ledger.days[d] && ledger.days[d].cr
      const row = cr && cr[key]
      const u = row && typeof row.u === 'number' ? row.u : null
      if (u !== null && u > 0) {
        sum += u
        n += 1
      }
    }
    // 只跑过 1 天不算数（2026-11-29 踩过）：十一号唯一有记录的那天只花了 237
    // 分，拿它当日均会算出「还能撑 5 天」，于是它一直不被判「快见底」、一直选不上
    // —— 正是要解决的那个死循环。样本少于 2 天就记 0，让调用方用其它号的均值兜。
    out[ak] = n >= 2 ? sum / n : 0
  }
  return out
}

export function pickAccountIndex(accounts, preferred) {
  if (typeof preferred === 'number' && preferred >= 0 && preferred < accounts.length) return preferred
  // 先把已删账号的旧快照清掉，避免它们参与比较（见 pruneCreditCache 的注释）。
  pruneCreditCache(accounts)
  const rows = []
  for (let i = 0; i < accounts.length; i += 1) {
    const c = creditCache.get(akKeyOf(accounts[i] && accounts[i].ak))
    // 查不到的号不参与比较（避免把「不知道额度」当成「额度最多」）
    if (!c || c.failed || typeof c.remain !== 'number') continue
    // 额度已归零的号同样不参与比较（2026-11-29 加）。
    //
    // 现场：10 个号里「十一号」本周期 11600 分已经用光（remain=0、used=11600），
    // 其余 9 个号还各有 5657~5817 分。但十一号的 remain(0) 最小，两级策略
    // 都不会挑它 —— 看起来没事。真正的坑在 nearlyEmpty：`remain / daily < 1`
    // 这一条对 0 恒成立，所以它一旦被判「快见底」就排到第 ① 级，而第 ① 级
    // 只在**同样快见底的号之间**比 remain，它跟谁比都是输，却把整条「余额最多」
    // 的兜底路径整段吃掉了 —— low 非空就不再走第 ② 级。
    // 如果哪天其他号也全归零，或者只剩它一个有快照，它就会被选中，
    // 然后把「积分已耗尽」的 400 原样甩给用户。
    // 0 分就是「一次请求都不够」，与「剩 50 分」同理，按 deficient 直接排除。
    if (!(c.remain > 0)) continue
    rows.push({ i, remain: c.remain, amount: c.amount, expiring: c.expiring, ak: accounts[i] && accounts[i].ak })
  }
  // 一个号都没查到额度：退回第一个（= 改造前的行为）
  if (rows.length === 0) return 0
  // ---- 选号策略：**均摊**（2026-11-29 深夜改回，废弃当天的「快见底优先」）----
  //
  // 曾经扩成两级：①「快见底」（余额 ÷ 日耗 < 1 天）优先用掉，②否则挑余额最多。
  // 第 ① 级是错的，实测把它变成了「榨干一个号再换下一个」——
  // 十一号 11600 分被一路用到 remain=0 / used=11600，然后网关回
  // TM.00001050，整轮对话直接失败。
  //
  // 根因是循环：花得越多 → daily 越大 → remain/daily 越小 → 越判「快见底」
  // → 越被优先选中 → 花得更多。越用越优先，直到用光为止。任何
  // 「拿自己的消耗速率当判据」的写法都有这个形状，别再写回来。
  //
  // 现在只有一条主判据：**谁今天花得少就先用谁**。余额会被它自然拉平，
  // 不需要额外的追债机制。
  //
  // 保护线：余额不足「这个号一天的量」（target）的号排出主池 —— 再往里怼就是
  // 往 0 冲。只有主池空了（全都没到一天量）才退回按余额最多挑，那是真没额度了。
  //
  // 「快到期先用掉」**没有**单独做：expiring 只在被选中那个号的顶层 credits 里
  // 才有，creditCache 拿不到（见 refreshOneCredit 的注释）。按 remain/daily 猜
  // 过期恰恰是上面那个 bug 的形状。要做得先把每个号的 expiring 抓全。
  const daily = dailyCreditOf(rows.map((r) => r.ak))
for (const r of rows) r.daily = typeof daily[r.ak] === 'number' ? daily[r.ak] : 0
  // 一个号一天的量：取各号日均的均值（跳过 0 —— 没记录不等于没花）。
  //
  // 日耗明显低于均值一半的号也按均值算：它记的少本身就是「被闲置」的结果，
  // 拿它自己的历史当判据是自证循环（这条仍然成立，与上面废弃的那级不同 ——
  // 这里只用来定保护线，不用来决定「谁先上」）。
  const known = rows.filter((r) => r.daily > 0).map((r) => r.daily)
  const typical = known.length > 0 ? known.reduce((a, b) => a + b, 0) / known.length : 0
  for (const r of rows) {
    if (typical > 0 && (!(r.daily > 0) || r.daily < typical * 0.5)) r.daily = typical
  }
  const target = typical > 0 ? typical : 0

  const spentMap = spentTodayOf(rows.map((r) => r.ak))
  for (const r of rows) r.spent = typeof spentMap[r.ak] === 'number' ? spentMap[r.ak] : 0
  // 昨日衰减：把昨天的消耗打 3 折加进今天的 spent 里作为排序偏移。
  //
  // 为什么只加在排序里、不改账本：实际消耗就是今天花的数字，不能乱改。
  // 衰减只影响「谁先上」，不影响用量统计。
  //
  // 系数 0.3：昨天花了 1000，今天开头相当于欠了 300 的账 —— 别人先花 300
  // 才跟你站在同一起跑线。太大（比如 1.0）会把昨天的负载完全继承下来，
  // 等于一天才能消化完，失去均摊意义；太小（比如 0.1）又几乎没效果。
  // 0.3 大概相当于「上午慢慢还债，下午基本拉平」。
  const YESTERDAY_DECAY = 0.3
  const yesterdayMap = spentYesterdayOf(rows.map((r) => r.ak))
  for (const r of rows) {
    const y = typeof yesterdayMap[r.ak] === 'number' ? yesterdayMap[r.ak] : 0
    r.sortSpent = r.spent + y * YESTERDAY_DECAY
  }

  if (target > 0) {
const healthy = rows.filter((r) => r.remain >= target)
    if (healthy.length > 0) {
      // 选号优先级：
      //   ① 今天花得最少的优先（主判据：均摊）
      //   ② 花得差不多时（差值 < 均值的 15%），优先选首字更快的账号
      //   ③ 还并列（或 TTFT 样本不足）时，余额多的上
      //
      // 为什么用「差不多」而不是严格排序：spent 是主判据，不能为了快几十
      // 毫秒就让一个号多扛 30% 流量——那又回到「榨干一个换一个」的老路上了。
      // TTFT 只在两个号流量差不多时打破平局。
      const avgSpent = healthy.reduce((a, r) => a + r.sortSpent, 0) / healthy.length
      const spentTieThreshold = Math.max(avgSpent * 0.15, 1)  // 最少 1 分的阈值，防止全 0 时失效
      const ttftOf = (ak) => accountTtftAvg(ak)
      let best = healthy[0]
      for (const r of healthy) {
        const bestTtft = ttftOf(best.ak)
        const rTtft = ttftOf(r.ak)
        if (r.sortSpent < best.sortSpent - spentTieThreshold) {
          // 明显花得少：直接换
          best = r
        } else if (Math.abs(r.sortSpent - best.sortSpent) <= spentTieThreshold) {
          // 花得差不多，比 TTFT
          if (rTtft !== null && bestTtft !== null && rTtft < bestTtft - 1e-9) {
            best = r
          } else if (rTtft !== null && bestTtft === null) {
            // 对方有数据我没有：选有数据的（至少它被验证过是通的）
            best = r
          } else if (rTtft === null && bestTtft === null && r.remain > best.remain) {
            // 都没数据，回退到余额多的上
            best = r
          } else if (rTtft !== null && bestTtft !== null && Math.abs(rTtft - bestTtft) <= 1e-9 && r.remain > best.remain) {
            // TTFT 也一样，余额多的上
            best = r
          }
        }
        // 明显花得多：不换
      }
      return best.i
    }
  }

  // 兜底：挑余额最多（没账本 / 全部低于保护线 / 号池只剩小钱）。
  let best = rows[0]
  for (const r of rows) if (r.remain > best.remain) best = r
  return best.i
}

// 按凭据推导一个稳定的会话 id。
//
// 必须是**稳定**的：每次调用都换一个新 id，等于每次开新会话，效果与不带头完全相同
// （实测：随机 session 起 6 个并发 → 只 2 个通，跟不带头一样撞 3 的墙）。
//
// 派生自 AK：
//   · 不同账号自然互不串会话；
//   · 同一个账号的所有请求共用一个会话，这是「突破 3 个并发会话」的关键。
//
// 只用 sha256 取前 24 位十六进制，不带任何可回推 AK 的信息（AK 本身不出现）。
// 前缀 ses_ 与上游自己的格式一致（RECON §3.4 抓到的 user-session-id 形如 ses_xxx）。
const sessionIdCache = new Map()

function sessionIdFor(ak) {
  const key = String(ak || '')
  const cached = sessionIdCache.get(key)
  if (cached) return cached
  const digest = createHash('sha256').update('codearts-session:' + key, 'utf8').digest('hex')
  const sid = 'ses_' + digest.slice(0, 24)
  sessionIdCache.set(key, sid)
  return sid
}

export function createCodeArtsAdapter(deps) {
  // deps.loadCredential() → {ak, sk, source} | {error}
  // deps.logger        → {warn, error}
  // deps.httpsFetch    → 可选的传输层替身（默认就是本文件导入的那个）。
  //                      只为离线端到端测试而留：想验「上游回 81001 之后真的会
  //                      裁小重发」，就必须让第一发拿到错误响应、第二发拿到正常流，
  //                      而真实网关做不到这件事（它不会配合测试）。
  //                      生产调用方不传，走默认值，行为一字不改。
  const fetchImpl = typeof deps.httpsFetch === 'function' ? deps.httpsFetch : httpsFetch
  // inflight：正在进行的目录抓取（single-flight 用，见 listModels 注释）
  const cache = { at: 0, models: null, inflight: null }
  // 开关一写，路由调 invalidateCatalogCaches()，把这一份缓存清掉，
  // 否则取消勾选的模型要在下拉里挂 5 分钟才消失。
  onCatalogInvalidate(() => {
    cache.models = null
    cache.at = 0
  })


  /**
   * 发一条流式请求，返回 {response, phase, kick, release}。
   *
   * phase 是 'connect' | 'idle'，只在被我们自己掐断时有意义，用来把
   * 「90 秒连不上」和「流中途卡死 120 秒」这两种故障分开报给调用方。
   * kick() 每收到一个 SSE chunk 调一次，重置静默计时器。
   * release() 读完流后调一次，清掉计时器，别让宿主进程被挂着。
   */
  async function callUpstream(bodyObj, credential, signal) {
    // 主域连不上就换备用域 .cn（官方等价 A 记录，实测独立解析、签名请求 200）。
    // 只在**连接阶段**换：一旦响应头到了，流已经在跑、上游可能已经按生成量计费，
    // 这时重打就是双倍消耗，宁可把错交回去。依据见文件头 SNAP_BASE_FALLBACKS。
    const bases = [SNAP_BASE, ...SNAP_BASE_FALLBACKS]
    let lastError = null
    for (let i = 0; i < bases.length; i += 1) {
      const base = bases[i]
      // 同域最多重试 1 次（连接重置常见原因是空闲连接死了，重打一次用新连接通常就好）
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const entry = await callUpstreamOn(base, bodyObj, credential, signal)
          if (attempt > 0) {
            // 同域重试成功
            dnsCounters.connRetrySuccess = (dnsCounters.connRetrySuccess || 0) + 1
          }
          if (i > 0) {
            deps.logger.warn(`[dsh-codearts-board] 聊天端点已切到备用域 ${base}`)
          }
          return entry
        } catch (error) {
          lastError = error
          const abortedByUser = signal && signal.aborted
          if (abortedByUser || !isConnectPhaseFailure(error)) throw error
          // 同域重试：只在连接阶段失败且是第一次尝试时
          if (attempt === 0) {
            deps.logger.warn(`[dsh-codearts-board] ${base} 连接失败（${error && error.message}），同域重试`)
            dnsCounters.connFailRetried = (dnsCounters.connFailRetried || 0) + 1
            continue
          }
          // 同域也失败了：attempt > 0 说明重试过，记一次重试失败
          if (attempt > 0) {
            dnsCounters.connRetryFail = (dnsCounters.connRetryFail || 0) + 1
          }
          // 准备换域（如果还有下一个域）
          if (i + 1 < bases.length) {
            deps.logger.warn(`[dsh-codearts-board] ${base} 重试仍失败，换备用域 ${bases[i + 1]}`)
          }
          break
        }
      }
    }
    // [2026-12-08] 全部域、全部同域重试都耗尽仍是连接失败：包成宿主认识的 TRANSPORT。
    //
    // 原来这里直接 `throw lastError`（ENOTFOUND / EPROTO / ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION…），
    // 宿主 normalize 后是一个**没有 code 的 UNKNOWN** —— 既不在 DEFAULT_RETRYABLE_CODES，
    // 也不在我们的 providerRetryPolicy 里，于是**一次都不再重试**就整轮判死。
    // 20:44 那次 TLS alert 70 连吃三次全红，底层码就在这两类里；本函数内部只重试了
    // 「同域 1 次 + 换域 1 次」，真正能跨过瞬时抖动的宿主级退避（首 1.5s、封顶 20s、
    // 共 5 次）一次都没用上。
    //
    // 只对**连接类**失败这么做（isConnectPhaseFailure）：它在计费点之前，重打安全；
    // 非连接类（拿到响应头之后出错、用户取消）原样交回，避免双倍消耗。
    if (!(signal && signal.aborted) && isConnectPhaseFailure(lastError)) {
      const detail = lastError && (lastError.code || lastError.message) ? (lastError.code || lastError.message) : 'unknown'
      throw llmError(
        `CodeArts 网关连接失败（主域 + 备用域各试 1 次、每次同域重试 1 次后仍不通）：${detail}`,
        'TRANSPORT',
      )
    }
    throw lastError
  }

  async function callUpstreamOn(base, bodyObj, credential, signal) {
    const url = base + PATH_CHAT
    const body = Buffer.from(JSON.stringify(bodyObj))
    const headers = signRequest('POST', url, body, credential.ak, credential.sk)
    // 必须签完再加，见文件头注释。
    applyExtraHeaders(headers, credential)
    headers.accept = 'text/event-stream'
    // 复用同一个会话 id。
    //
    // 2026-11-17 实测（干净环境下、每次先等旧会话回收）：
    //   · 不带这两个头，同时起 4 个 → 3 通 1 拒（TM.00001041）
    //   · 带同一个固定 session id，同时起 4 个 → 4 通
    //   · 带同一个固定 session id，同时起 6 个 → 6 通（各 2~3 万字节实质输出）
    //   · 同一 session 串行 10 次（间隔 3 秒）→ 10/10 通，没有累积状态问题
    // 也就是说：上游的「3 个并发会话」是按**会话**数的，不是按请求数。
    // 不带 id 时每次请求被当成一个新会话，于是 3 个就顶格；
    // 带上同一个 id，多个请求共享同一个会话，就不再重复占用名额。
    //
    // 为什么是「按凭据推导的稳定值」而不是每次随机：随机会等于每次开新会话，
    // 效果与不带头完全相同（实测：随机 session 起 6 个 → 只 2 个通）。
    // 派生自 AK，不同账号互不串会话；同一账号的所有请求共用一个会话。
    const sid = sessionIdFor(credential.ak)
    headers['x-ot-session-id'] = sid
    headers['user-session-id'] = sid

    // 全程只用这一个 controller：httpsFetch 会把 init.signal 同时绑到
    // request 和 readerOf(stream, signal) 上（https-fetch.js:38-41、133-142），
    // 所以连接阶段和流阶段必须由同一个 signal 驱动，计时器由我们自己换。
    const ac = new AbortController()
    const state = { phase: 'connect' }
    if (signal) {
      if (signal.aborted) ac.abort()
      else signal.addEventListener('abort', () => ac.abort(), { once: true })
    }

    const connectTimeout = adaptiveConnectTimeoutMs()
    let timer = setTimeout(() => {
      state.phase = 'connect'
      ac.abort()
    }, connectTimeout)
    if (typeof timer.unref === 'function') timer.unref()

    let response
    try {
      response = await fetchImpl(url, { method: 'POST', headers, body, signal: ac.signal })
    } catch (error) {
      clearTimeout(timer)
      if (state.phase === 'connect' && ac.signal.aborted && !(signal && signal.aborted)) {
        // [2026-11-28 修] 用标准 llmError 构造，code 取 RATE_LIMIT：
        //   · RATE_LIMIT 在 RETRYABLE_CODES 里 → 宿主走退避重试（5 次预算），
        //     而不是打成 UNKNOWN 一次判死；
        //   · message 原文保留 —— isConnectPhaseFailure() 靠它认出「这是排队超时」，
        //     从而**不换域**（两个域背后是同一套网关、同一个账号配额，
        //     换域只是从 0 重新排一次队，等待翻倍，纯亏）。
        throw llmError(
          `CodeArts 网关 ${connectTimeout / 1000} 秒内没有返回响应头`,
          'RATE_LIMIT',
        )
      }
      throw error
    }

    // 换档：响应头已到，接下来只按「静默」计时。
    // 记录这次 TTFT，用于下一次自适应超时计算。
    if (response.timing && response.timing.ttfbMs) {
      recordTtft(response.timing.ttfbMs, credential && credential.ak)
    }
    const kick = () => {
      clearTimeout(timer)
      state.phase = 'idle'
      timer = setTimeout(() => ac.abort(), STREAM_IDLE_TIMEOUT_MS)
      if (typeof timer.unref === 'function') timer.unref()
    }
    const release = () => {
      clearTimeout(timer)
      timer = null
    }
    kick()
    return { response, state, kick, release, signal: ac.signal }
  }

  async function fetchModels(credential, signal) {
    return fetchCatalogWithCredential(credential, signal)
  }

  // 目录条目（GUI 下拉框用）。带上 inputModalities，否则宿主建出的模型卡片
  // 是「只读文字」，用户贴图时按卡片判断就被挡了。
  function toCatalogEntry(provider, model) {
    return {
      provider,
      id: model.id,
      name: model.name,
      ...(model.description ? { description: model.description } : {}),
      ...(model.imageCapable === true ? { inputModalities: ['text', 'image'] } : { inputModalities: ['text'] }),
    }
  }

  function toModelInfo(provider, model) {
    return {
      provider,
      id: model.id,
      name: model.name,
      ...(model.description ? { description: model.description } : {}),
      // 窗口口径统一走 contextWindowOf（202752 兜底，与改动前等价）。
      // 注意它**不是**输入预算闸门的口径 —— 闸门按上游实测硬上限 1048576
      // 算（见 INPUT_LIMIT_TOKENS），两者刻意分开：一个给宿主算 UI/压缩阈值，
      // 一个拦真正会被上游 400 的请求。
      context: { contextWindow: contextWindowOf(model) },
      // 显式声明输入模态。不声明的话宿主一律当成『不支持图片』，
      // 用户在会话里贴图会被 prompt 准入直接挡回 MODEL_DOES_NOT_SUPPORT_IMAGES，
      // 请求根本到不了这里。
      inputModalities: model.imageCapable === true ? ['text', 'image'] : ['text'],
      // 显式声明输出上限，别再让宿主按自己的兜底往上填 —— 那个兜底能填到
      // 65536 以上，网关直接判参数非法（见 MAX_MAX_TOKENS）。
      defaultMaxTokens: MAX_MAX_TOKENS,
      // 只声明实测能生效的档位（2026-10-20 逐模型验过）。
      // 上游其实完全不校验 reasoning_effort —— 传 'bogus' 也回 200，
      // 传 low/high 时 reasoning_tokens 的差别落在噪声里（想靠它调深度是错觉）。
      // 真开关只有 enable_thinking:false，所以这里只暴露「能不能关」这一维。
      ...(model.thinking === 'optional'
        ? {
            reasoning: {
              efforts: [
                { id: 'thinking', name: '思考' },
                { id: 'off', name: '不思考（更快更省）' },
              ],
              // 2026-10-21 改：默认从 'off' 改成 'thinking'。
              // 对比实验（cmp_out/）全部跑在上游默认（思考开）下，质量结论只对
              // 这个配置成立；flash 的思考成本约 0.20 积分/轮（burn.json 实测），
              // 省它没有意义。要省就手动切「不思考」。
              // 这一档只对 thinking === 'optional' 的模型生效，也就是现在的
              // 备用模型 flash。glm-5.3 是 'always'，档位在下面那个分支单独声明。
              defaultEffort: 'thinking',
            },
          }
        : model.thinking === 'always'
          ? {
              reasoning: {
                // 2026-11-19 订正：原先这里只给一个「始终思考（上游不允许关闭）」，
                // 那句话是错的 —— 实测 glm-5.3 传 enable_thinking:false 回 200，
                // 思考 205 字（默认 7237）、37.0s → 13.1s，省 64.6%，质量肉眼看不出差别。
                // 但它同时是默认模型、用户 2026-10-28 10:24 明确选过「保持现状」，
                // 所以默认档仍然是 thinking，只是把「不思考」作为手动档暴露出来 ——
                // 撞 504（网关 60 秒无数据即掐断）或嫌思考太慢时，用户能自己切。
                efforts: [
                  { id: 'thinking', name: '思考（默认）' },
                  { id: 'off', name: '不思考（更省；简单题快 60%，重推理题省不了多少）' },
                ],
                defaultEffort: 'thinking',
              },
            }
          : {}),
    }
  }

  function lookup(model) {
    // 2026-10-27：名单跟着开关文件走 —— activeModels() 每次调用现读，
    // HMR 重载后立刻生效，不用重启。查不到的模型照旧给兜底形状，
    // 免得一个手滑的 model id 把整轮打死。
    const hit = (cache.models || activeModels()).find((item) => item.id === model)
    return hit || { id: model, name: model, description: '', context: 202752 }
  }

  return {
    // 版本戳：热加载后宿主里挂的到底是新实例还是旧实例，光看日志分不出来
    // （DUPLICATE_ADAPTER 那条分支会让新 fiber 静默跳过注册）。
    // 2026-11-19 加：/models 把它报出来，能一眼确认闸门有没有真的生效。
    buildStamp: ADAPTER_BUILD_STAMP,
    // 把落盘的 worstRatio 接回内存（2026-12-07 加）。
    //
    // 为什么非有它：worstRatio 原来只活在内存里，进程一换就归零 ——
    // 而它是**实测**出来的低估幅度，不是配置。归零的直接后果是系数
    // 从 1.27 掉回下限 1.2：这一版 1.2 仍盖得住（它本来就是保守下限），
    // 但下次换机器 / 换模型族时，那点实测公差就白丢了。
    //
    // 三条规矩，都在这里把关，不让调用方去记：
    //   ① **只准往上抬**。落盘值低于当前内存值时一律忽略 —— 否则一次
    //      读到了旧文件（或别人写的 0）就能把刚学到的比值抹掉。
    //   ② 只收有限正数。NaN / 负数 / 字符串 / 超大值全部丢弃，
    //      上限截到 INPUT_ESTIMATE_CAP（系数早已封顶，比值比它还大没有意义）。
    //   ③ 返回结果说明到底收没收，让 /models 与日志能区分
    //      「恢复了」和「本来就没值」—— 静默吞掉会让「为什么系数没变」无从排查。
    restoreWorstRatio: (value) => {
      const verdict = judgeRestoredRatio(value, inputBudgetStats.worstRatio)
      if (!verdict.accepted) return { accepted: false, reason: verdict.reason, worstRatio: verdict.worstRatio }
      inputBudgetStats.restoredRatio = verdict.worstRatio
      inputBudgetStats.worstRatio = verdict.worstRatio
      return { accepted: true, reason: 'ok', worstRatio: verdict.worstRatio }
    },
    // 接回落盘的「上游证明过的下界」（2026-12-09 加）。
    //
    // 为什么不并进 restoreWorstRatio：那个函数只认「更大」，
    // 而 provenFloor 是另一类事实（上游亲口否证），两者量纲不同。
    // 混在一起会让衰减失去硬地板，重启一次就开始振荡 —— 见 provenFloor 的注释。
    restoreProvenFloor: (value) => {
      const ratio = typeof value === 'number' ? value : Number(value)
      if (!Number.isFinite(ratio) || ratio <= 0 || ratio > INPUT_ESTIMATE_CAP) {
        return { accepted: false, provenFloor: inputBudgetStats.provenFloor }
      }
      if (ratio <= inputBudgetStats.provenFloor) {
        return { accepted: false, provenFloor: inputBudgetStats.provenFloor }
      }
      inputBudgetStats.provenFloor = ratio
      // 证明过的下界同时抬 worstRatio —— 两者都是「不许更松」的方向。
      if (ratio > inputBudgetStats.worstRatio) inputBudgetStats.worstRatio = ratio
      return { accepted: true, provenFloor: ratio }
    },
    // 把落盘的自校准样本接回来（2026-12-09 加）。
    //
    // 为什么：worstRatio 接回来了、撑起它的样本却没了，重启后每段要重新攒
    // 够 2 条才敢按段放宽；40 条上限四段均分，短会话段可能几天攒不够。
    // 表现是「重启后闸门莫名变保守，且看不出为什么」。
    //
    // 校验只做形状过滤，不做业务判断：样本是**观测记录**，不是配置，
    // 一条坏的样本顶多让某一段的比值偏一点，不会改变闸门的结构。
    // 真正会改变结构的是 worstRatio，那一个走 judgeRestoredRatio 的三条规矩。
    restoreSamples: (list) => {
      if (!Array.isArray(list) || list.length === 0) return { accepted: false, count: 0 }
      const clean = []
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        const est = item.estimated
        const actual = item.actual
        if (!(Number.isFinite(est) && est > 0) || !(Number.isFinite(actual) && actual > 0)) continue
        clean.push({
          at: Number.isFinite(item.at) ? item.at : Date.now(),
          model: typeof item.model === 'string' ? item.model : '',
          estimated: est,
          actual,
        })
      }
      if (clean.length === 0) return { accepted: false, count: 0 }
      // 只留最后 INPUT_SAMPLE_CAP 条，与内存里的窗口语义一致。
      const tail = clean.slice(-INPUT_SAMPLE_CAP)
      inputBudgetStats.samples = tail
      return { accepted: true, count: tail.length }
    },
    // 闸门在线计数（见 inputBudgetStats 的注释）。给 /models 用。
    inputBudgetStats: () => ({
      ...inputBudgetStats,
      lastTrim: inputBudgetStats.lastTrim ? { ...inputBudgetStats.lastTrim } : null,
      lastOverDeclared: inputBudgetStats.lastOverDeclared ? { ...inputBudgetStats.lastOverDeclared } : null,
      lastDeclaredTrim: inputBudgetStats.lastDeclaredTrim ? { ...inputBudgetStats.lastDeclaredTrim } : null,
      lastDowngrade: inputBudgetStats.lastDowngrade ? { ...inputBudgetStats.lastDowngrade } : null,
      // 2026-12-07 新增的两条账（分段放宽 / 超窗收缩重发）。不深拷的话
      // 调用方 push/改字段会直接污染模块级统计 —— 与上面几条同理。
      lastBandRelax: inputBudgetStats.lastBandRelax ? { ...inputBudgetStats.lastBandRelax } : null,
      lastOvershootShrink: inputBudgetStats.lastOvershootShrink
        ? { ...inputBudgetStats.lastOvershootShrink }
        : null,
      // 上一轮的思考/正文成本快照（2026-11-23 加）。面板据此画
      // 「上轮 思考 N 字 / X.Xs · 正文 M 字 · 比例 R」那一行。
      lastTurn: inputBudgetStats.lastTurn ? { ...inputBudgetStats.lastTurn } : null,
      // samples 拷贝一份，别把内部数组的引用递出去（调用方 push 会污染统计）。
      samples: inputBudgetStats.samples.map((s) => ({ ...s })),
    }),
    providerInfo(provider) {
      return { id: provider, name: CODEARTS_PROVIDER_NAME }
    },
    providerRetryPolicy() {
      // 必须是**已解析形状**（扁平），不是配置形状（嵌套 backoff）：
      // 宿主 prepareRoutes 是 `adapter.providerRetryPolicy(provider) ?? resolveRetryPolicy(void 0, …)`，
      // 插件返回非 undefined 时原样当政策用，不再过 resolveRetryPolicy 校验。
      //
      // 为什么自己定而不是用默认：默认 maxRetries 5 / 500ms 起步、10s 封顶，
      // 5 次总共只花 0.5+1+2+4+8 = 15.5s，**全部落在同一个一分钟 TPM 窗口里**
      // ——福利通道实测成功率约 1/4，15 秒内重 5 次基本是白耗配额。
      // 这里把首等待拉到 1.5s、封顶放到 20s：1.5+3+6+12+20 ≈ 42s，
      // 后两次会跨进下一个分钟窗口，这才有「重试往往就过」的机会。
      return Object.freeze({
        mode: 'normal',
        maxRetries: 5,
        retryableCodes: Object.freeze([...RETRYABLE_CODES]),
        initialDelayMs: 1500,
        maxDelayMs: 20000,
        jitterRatio: 0.2,
      })
    },
    imageRequestPricing() {
      // 视觉模型实测零积分（vlfree.json），所以图片不计价。
      return undefined
    },
    // 宿主拿它算「这张图该以多大尺寸/多少字节发给这个模型」。
    // 我们不按模型区分，统一走同一个预算即可。
    imageRequestTarget(_provider, _model, image) {
      return imageRequestTargetOf(image)
    },

    // GUI 的模型下拉框从这份清单来。
    // 2026-10-27：清单源从「写死的 VERIFIED_MODELS」改成「开关文件过滤后的
    // activeModels()」——.codearts-models.json 里 false 的模型不进下拉，
    // 不用改代码。fetchModels 补 description 那一步照旧，只是输入换了。
    async listModels(provider) {
      const now = Date.now()
      if (cache.models && now - cache.at < CATALOG_TTL_MS) {
        return cache.models.map((model) => toCatalogEntry(provider, model))
      }
      // —— single-flight（2026-11-19 加）——
      //
      // 为什么必须有：缓存过期的那一刻，GUI 会一次发好几个 listModels
      // （下拉刷新、卡片重绘、`?probe=` 探活各来一次）。没有这道闸时
      // **每个请求都各自抓一遍目录**。实测（坏凭据让失败稳定复现）：
      //   4 并发 → 1817ms、loadCredential 被调 4 次，等于打了 4 次网关。
      // 代价不只是慢：抓目录要占用**会话配额**（同账号 3 个），
      // 4 个并发抓目录会和真正的对话请求抢名额，更容易撞 TM.00001041。
      //
      // 所以只让第一个请求真去抓，其余 await 同一个 promise；
      // 无论成功失败都清掉，下一次过期还能重来。
      if (cache.inflight) {
        const models = await cache.inflight
        return models.map((model) => toCatalogEntry(provider, model))
      }
      let settle
      cache.inflight = new Promise((resolve) => { settle = resolve })
      try {
        const credential = deps.loadCredential()
        let models = null
        if (!credential.error) {
          try {
            // 抓全量目录后必须按开关过滤 —— 只有勾选的才进下拉。
            // fetchCatalogWithCredential 返回的是全集（含未勾选的与新发现的），
            // 直接用会让下拉里冒出用户没勾的模型。
            models = await fetchActiveCatalog(credential)
            cache.models = models
            cache.at = Date.now()
          } catch (error) {
            deps.logger.warn(`[dsh-codearts-board] 模型列表刷新失败，用兜底表: ${error && error.message ? error.message : error}`)
          }
        }
        const out = models ?? activeModels()
        // 等着的请求拿同一份结果（成功是刷新后的，失败是兜底表）。
        settle(out)
        return out.map((model) => toCatalogEntry(provider, model))
      } finally {
        cache.inflight = null
      }
    },

    async resolveModel(provider, model) {
      return toModelInfo(provider, lookup(model))
    },

    async prepareCall(provider, model) {
      const info = toModelInfo(provider, lookup(model))
      return { model: info, stream: (options) => this.stream(options) }
    },

    async *stream(options) {
      const provider = options.provider
      // 多账号：按额度选一个号来跑这一轮。
      //
      // 选号**不能阻塞首字节**：额度快照过期就在后台异步刷新，本次先用上一版
      // 快照（见文件上方 CREDIT_TTL_MS 的注释）。第一次跑（没有任何快照）时
      // 才同步查一次 —— 那是一次性成本，之后每 60 秒才刷新一次。
      const all = typeof deps.loadAccounts === 'function' ? deps.loadAccounts() : null
      let credential
      let picked = 0
      if (all && !all.error && Array.isArray(all.accounts) && all.accounts.length > 0) {
        const accounts = all.accounts
        const preferred = typeof options.accountIndex === 'number' ? options.accountIndex : undefined
        if (accounts.length === 1) {
          picked = 0
          const a = accounts[0]
          // securityToken 必须一起拷：STS 临时凭据（AK 形如 HSTA…）少了它就
          // 加不上 X-Security-Token 头，网关会回 401「access key HSTA… is not found」。
          // 2026-11-19 就是这里漏拷，导致 IDE 登录号被选中时整轮报 AUTH。
          credential = { ak: a.ak, sk: a.sk, securityToken: a.securityToken, source: all.source, index: 0, total: 1 }
        } else {
          // 冷启动：没有任何快照时同步刷一轮，否则 pickAccountIndex 只能退回第 0 个，
          // 「自动选号」等于没生效。只在「一个号都没有快照」时做，不是每次都做。
          const anyKnown = accounts.some((a0) => creditCache.has(akKeyOf(a0 && a0.ak)))
          if (!anyKnown) {
            await Promise.all(accounts.map((a, i) => refreshOneCredit(i, a)))
          }
          picked = pickAccountIndex(accounts, preferred)
          const a = accounts[picked]
          credential = { ak: a.ak, sk: a.sk, securityToken: a.securityToken, source: all.source, index: picked, total: accounts.length }
          // 后台刷新（不 await）：过期了就补一份新快照，供下一次选号用。
          const stale = accounts
            .map((a2, i) => ({ a2, i, c: creditCache.get(akKeyOf(a2 && a2.ak)) }))
            .filter((x) => !x.c || Date.now() - x.c.at > CREDIT_TTL_MS)
          if (stale.length > 0) {
            Promise.all(stale.map((x) => refreshOneCredit(x.i, x.a2))).catch(() => {})
          }
        }
      } else {
        // 没有 loadAccounts（老接口）或读不出账号：退回单凭据路径。
        credential = deps.loadCredential()
      }
      if (credential.error) {
        throw llmError(`CodeArts 凭据不可用（${credential.error}），请在卡片里确认 AK/SK`, 'AUTH')
      }
      const model = lookup(options.model)
      // 图片必须先解成 data URL（异步），projectMessages 才是同步的。
      // 非视觉模型（acceptImages=false）不进这一步，图直接换占位文字，
      // 省掉一次读盘，也保证永远不会把 image_url 发给会 406 的模型。
      const imageContents = await resolveImageContents(options.messages, deps, options.signal, model.imageCapable === true)
      const rawProjected = projectMessages(options, imageContents)
      // 网关对条数有硬上限（GATEWAY_MAX_MESSAGES，实测 5000 收 / 5001 拒），
      // 超了就整轮 4xx 打死，且报的码（413 或 001001005.400）都不指向「条数」。
      // 在本地先裁到上限以内 —— 裁掉的是**最老的那一段对话**，最近的消息
      // 与 system 全留，语义上就是「上下文太长，早期的被挤掉」，和宿主自己的
      // 压缩行为方向一致，只是发生在本轮、不发出去。
      const projected = capProjectedMessages(rawProjected, GATEWAY_MAX_MESSAGES)
      if (projected.length !== rawProjected.length) {
        deps.logger?.warn?.(
          `[dsh-codearts-board] 消息条数 ${rawProjected.length} 超过网关上限 ${GATEWAY_MAX_MESSAGES}，` +
            `已裁掉最老的 ${rawProjected.length - projected.length} 条后发送（本轮上下文变短；` +
            `想彻底解决请压缩或重开会话）`,
        )
      }
      // 投影后一条消息都没有 = 后面必然被网关挡回
      // `InferHub.ModelArts.81001.400: 未正常接收到prompt参数`，那时已经
      // 占了一个流式名额、还白等一次往返。本地就拦下来，并说清是哪儿空的。
      // 2026-10-28 就是靠这条把「content 被投影成空串」揪出来的。
      if (projected.length === 0) {
        throw llmError(
          `CodeArts 请求的前置校验失败：投影后没有任何消息（宿主给了 ${Array.isArray(options.messages) ? options.messages.length : 0} 条）。` +
            `模型 ${options.model}`,
          'INVALID_REQUEST',
        )
      }
      const body = {
        model: options.model,
        messages: projected,
        stream: true,
        // 让网关在最后补一个 usage chunk。
        stream_options: { include_usage: true },
      }
      // 福利通道模型（deepseek-*）必须显式声明走哪条计费通道，
      // 不写就按默认通道算额度、被 429 挡回来。字段名是下划线，写成
      // maasType 上游不认识（实测 429），这一点与前端 body 里的驼峰不同。
      if (model.benefit) body.maas_type = 'benefit'
      const tools = projectTools(options.tools)
      // —— 输入 token 预算闸门（见 CJK_TOKENS_PER_CHAR / ASCII_TOKENS_PER_CHAR / INPUT_LIMIT_TOKENS 的注释）——
      //
      // 位置很关键：必须放在**输出预留已经确定**之后、**发请求之前**。
      // 预算 = 窗口 − 输出预留（defaultMaxTokens / 本轮 max_tokens）− 余量；
      // 生效的输入上限是 1 Mi token（实测），超过就是整轮
      //   InferHub.ModelArts.81001.400: input token limit is 1048576
      // 而且这条链上没有别人按 token 压上下文（详见上面常量处的注释）。
      const reservedOutput = (() => {
        const floor = model.thinking === 'always' ? THINKING_MIN_MAX_TOKENS : 1
        if (typeof options.maxTokens === 'number' && Number.isFinite(options.maxTokens)) {
          return Math.min(Math.max(Math.round(options.maxTokens), floor), MAX_MAX_TOKENS)
        }
        return model.thinking === 'always' ? THINKING_MIN_MAX_TOKENS : MAX_MAX_TOKENS
      })()
      // 上限按**模型**取（三级，见 gateLimitFor）：实测优先，其次可信的声明窗口，
      // 都没有才按 1M 兜底。用自己的上限算预算，才能保证「不管最终发给谁，
      // 都不超它自己的窗口」—— 对声明可信的模型，1M 兜底本身就是放得太宽。
      const gateInfo = gateLimitInfoFor(model)
      const modelInputLimit = gateInfo.limit
      // 按**来源**判，不按数值猜（见 gateLimitInfoFor 上方注释）。
      if (gateInfo.source !== 'fallback') inputBudgetStats.declaredGateCalls += 1
      // budgetTokens 是**真实 token** 口径（窗口 − 输出预留 − 余量），用来算账、写文案；
      // 裁剪函数比的是**估算值**，所以还要除以估算放大系数 —— 三者一起由
      // resolveGateBudget 算，别在这里各算一遍（见该函数的注释）。
      //
      // 2026-12-07：这段原来是一次性算完就定死。现在抽成 buildGatePlan，因为
      // **超窗之后要就地重算一遍再重发**（见 planOvershootShrink）。传 scaleOverride
      // 表示「强制用这个系数」，传 null 表示「按体积分段正常选」（见 gateProjectedByVolume）。
      //
      // 第二个参数 budgetCap（2026-12-07 补）：planOvershootShrink 会同时给出一个
      // **比按系数算出来的更小**的预算（15% 保险步进），因为下界是推出来的、
      // 估算器在长 payload 上可能非线性，「刚好够」等于赌第二次。
      // 只传系数不传这个上限，那道保险就白算了 —— 系数生效、预算却按系数算回到
      // 原来那么大，于是第二次照样撞墙。这里取两者更小的那个。
      const buildGatePlan = (scaleOverride, budgetCap) => {
        if (Number.isFinite(scaleOverride) && scaleOverride > 0) {
          const forced = resolveGateBudget(modelInputLimit, reservedOutput, null, scaleOverride)
          const cappedBudget =
            Number.isFinite(budgetCap) && budgetCap > 0
              ? Math.max(1024, Math.min(forced.estimateBudgetTokens, Math.floor(budgetCap)))
              : forced.estimateBudgetTokens
          const gate = { ...forced, estimateBudgetTokens: cappedBudget }
          return {
            capped: capMessagesByTokenBudget(projected, tools, cappedBudget),
            gate,
            band: null,
            relaxPass: false,
          }
        }
        return gateProjectedByVolume(
          projected,
          tools,
          modelInputLimit,
          reservedOutput,
          inputBudgetStats.worstRatio,
          inputBudgetStats.samples,
        )
      }
      let gatePlan = buildGatePlan(null)
      let capped = gatePlan.capped
      let budgetTokens = gatePlan.gate.budgetTokens
      let estimateScale = gatePlan.gate.estimateScale
      let estimateBudgetTokens = gatePlan.gate.estimateBudgetTokens
      // 计数要在抛错之前：拒发也是一次「闸门动过」，漏记会让面板看起来像没生效。
      // 一次逻辑请求只记一次（重裁不算新的一次），否则 calls 与真实请求数对不上。
      inputBudgetStats.calls += 1
      // 体积分段放宽生效的这一次：段内样本够、本段系数更低、真的多留了消息。
      // 记下来才能回答「这条优化到底救过几次」。
      //
      // ⚠️ globalScale 必须取 `gatePlan.band.globalScale`（由 inputEstimateScaleForVolume
      // 在选段时算好的那个全局值），**不能**取 `gatePlan.gate.estimateScale` ——
      // 后者在 relaxPass 为真时已经是**放宽之后**的系数。2026-12-08 实测撞到：
      // 线上记的是 globalScale 1.2（=放宽值），而真实全局系数是 1.2725，
      // 于是看板上写着「全局只有 1.2」，等于把整条修正的效果读丢了 6%。
      // 两个数分开记，语义才不打架：globalScale 是「如果不放宽会用多大」，
      // relaxedScale 是「实际用了多大」。
      if (gatePlan.relaxPass) {
        inputBudgetStats.bandRelaxCalls += 1
        inputBudgetStats.lastBandRelax = {
          at: Date.now(),
          model: model.id,
          band: gatePlan.band ? gatePlan.band.band : null,
          bandWorst: gatePlan.band ? gatePlan.band.worst : null,
          bandSamples: gatePlan.band ? gatePlan.band.count : 0,
          globalScale: gatePlan.band && Number.isFinite(gatePlan.band.globalScale)
            ? gatePlan.band.globalScale
            : estimateScale,
          relaxedScale: estimateScale,
          // 分段放宽到底多留了几条消息（2026-12-08 补）。这是它唯一诚实的价值度量：
          // 只记「生效过几次」而不记「多留了多少」，等于只有次数没有效果。
          keptGain: Number.isFinite(gatePlan.keptGain) ? gatePlan.keptGain : null,
          budgetTokens,
          estimateBudgetTokens,
        }
      }
      // 记下**这次真正发出去的**那份 payload 的估算值（裁剪后），
      // 供 usage 回来时与真实 prompt token 对拍（见 usage 那段的注释）。
      // 必须是**局部变量**：放在全局统计里会被并发请求互相覆盖，
      // 2026-11-19 实测过这个坑（est 与 actual 配错对，比值出现 2.08 的假象）。
      let estimatedSentTokens = capped.ok === false ? 0 : capped.estimatedTokens
      // 超窗后已收缩重发的次数（本轮最多 1 次，见 OVERSHOOT_SHRINK_STEP 那段）。
      let overshootShrinks = 0

      /**
       * 超窗之后就地裁小、准备重发（2026-12-07 加，P0）。
       *
       * 返回 true = 「已经重裁好，调用方直接 continue 重发」；false = 「救不了，照旧抛错」。
       *
       * ## 为什么必须存在
       *
       * 修正前的两条超窗分支（HTTP 400 / SSE 流内）都只做一件事：把实测下界并进
       * `worstRatio` 打个 warn，然后 throw。于是 **这一轮必然失败** —— 用户看到
       * 「本轮运行失败」，而下一轮才可能因为系数抬高而通过。2026-12-06 21:26
       * 那次连续两轮 `input token limit is 1048576` 就是这个形态。
       *
       * 现在改成：当场用反推出来的下界重算预算、重裁一遍、带着更小的历史重发。
       * 用户看不到失败，只看到「这轮上下文短了一点」（warn 里会写裁掉多少条）。
       *
       * ## 三条护栏
       *
       * 1. **只重发一次**（`overshootShrinks < 1`）。连续撞两次说明不是估算误差，
       *    是别的东西（工具定义本身超、或者上游改了口径），再试只是烧配额。
       * 2. **SSE 路径必须一字未交付**才允许重发 —— 调用方负责判 `blocks.size === 0 && chars === 0`。
       *    已经吐过正文再重发，用户会看到重复内容。
       * 3. **重裁失败就退回抛错**（`next.capped.ok === false`）。这时连最新一条 + 工具定义
       *    都塞不下，重发只会换个姿势撞同一堵墙。
       */
      const applyOvershootShrink = (phase) => {
        if (overshootShrinks >= 1) return false
        const plan = planOvershootShrink(modelInputLimit, reservedOutput, estimatedSentTokens, estimateScale)
        if (!plan.scale) {
          deps.logger?.warn?.(
            `[dsh-codearts-board] 输入超窗（${phase}）但这一轮没法靠收缩救回来：${plan.reason}` +
              `（这一发估 ${Math.ceil(estimatedSentTokens || 0)} 估算单位、模型上限 ${modelInputLimit}、` +
              `当前系数 ${estimateScale.toFixed(2)}）`,
          )
          return false
        }
        const next = buildGatePlan(plan.scale, plan.estimateBudgetTokens)
        if (next.capped.ok === false) {
          deps.logger?.warn?.(
            `[dsh-codearts-board] 输入超窗（${phase}）：按系数 ${plan.scale.toFixed(2)} 重裁后仍然塞不下` +
              `（连最新一条 + 工具定义都超预算），不再重发`,
          )
          return false
        }
        const beforeTokens = Math.ceil(estimatedSentTokens || 0)
        // 先把「改之前」的系数存下来，再覆盖 —— 否则账本里 fromScale 会等于 toScale，
        // 那一条记录就等于什么都没说。
        const fromScale = estimateScale
        // 自救多裁掉的那一批也要计入 trimmedCalls / lastTrim（2026-12-08 补）。
        //
        // 为什么必须补：主流程在进重试环**之前**就把 trimmedCalls 与 lastTrim 写死了，
        // 而自救是在重试环**之内**又裁了一次。不补的话账本回答不了
        // 「这一轮到底裁掉了多少条」—— 主流程记的是第一遍（可能一条都没裁），
        // 而用户真正感受到的上下文缩短来自第二遍。
        // 只加增量，不覆盖：第一遍那次的记录也有价值（它证明「按全局系数裁过」）。
        const extraTrimmed = Math.max(0, next.capped.trimmed | 0)
        if (extraTrimmed > 0) {
          inputBudgetStats.trimmedCalls += 1
          inputBudgetStats.lastTrim = {
            at: Date.now(),
            model: model.id,
            kept: next.capped.messages.length,
            trimmed: extraTrimmed,
            estimatedTokens: Math.ceil(next.capped.estimatedTokens),
            budgetTokens: next.gate.budgetTokens,
            estimateScale: next.gate.estimateScale,
            // 与主流程那次分开：这一条是「超窗之后为了救命而裁的」，
            // 不是「按全局系数提前裁的」。混在一起看会误判闸门太紧。
            fromOvershootShrink: true,
            phase,
          }
        }
        gatePlan = next
        capped = next.capped
        budgetTokens = next.gate.budgetTokens
        estimateScale = next.gate.estimateScale
        estimateBudgetTokens = next.gate.estimateBudgetTokens
        estimatedSentTokens = next.capped.estimatedTokens
        body.messages = next.capped.messages
        // 重裁可能把某条 assistant 的 tool_calls 摘成空、或让某条 content 变空，
        // 所以发车前那道扫要再跑一遍（与主流程同一个理由）。
        repairEmptyContents(body, deps.logger)
        overshootShrinks += 1
        inputBudgetStats.overshootShrinkCalls += 1
        inputBudgetStats.lastOvershootShrink = {
          at: Date.now(),
          model: model.id,
          phase,
          fromScale,
          toScale: next.gate.estimateScale,
          beforeTokens,
          afterTokens: Math.ceil(next.capped.estimatedTokens),
          trimmed: next.capped.trimmed,
          impliedFloor: plan.impliedFloor,
          round: overshootShrinks,
        }
        deps.logger?.warn?.(
          `[dsh-codearts-board] 输入超窗（${phase}）：上游证实这一发比估算大` +
            `（反推下界 真实/估算 > ${plan.impliedFloor.toFixed(3)}，当前系数 ${fromScale.toFixed(2)}）。` +
            `已就地把系数抬到 ${next.gate.estimateScale.toFixed(2)}、` +
            `从 ${beforeTokens} 裁到 ${Math.ceil(next.capped.estimatedTokens)} 估算单位` +
            `（再裁掉 ${next.capped.trimmed} 条）后重发一次`,
        )
        return true
      }
      // 观测（**不改变任何行为**）：这次要发的体积，有没有超过模型**自己声明的**上下文窗口。
      // 闸门放行用的是实测上限（多数 1M），模型表里的 context 是模型自报窗口（glm-5.3 只有 202752），
      // 两者差 5 倍 —— 这正是「慢模型 + 大输入被网关 60 秒掐断」的候选成因。
      // 但绝不能据此裁剪：flash-1017 声明 202752 却真的收下了 1048574（见常量注释），
      // 按声明值硬裁会把正常的大请求误伤。所以这里只记账、不打日志（生产里 35% 的请求都会超声明值，
      // 每条都 warn 就是刷屏），数值从 /models 的 inputBudgetStats 看。
      //
      // ⚠️ 比较必须**同量纲**（2026-12-08 修）。原来写的是
      //   `estimatedSentTokens > declaredContextTokens`
      // 左边是**估算单位**（估算器口径），右边是模型声明的**真实 token** —— 两个尺子。
      // 估算单位比真实小 1/系数 ≈ 21%（系数 1.27），于是真实刚过声明线、估算还没过的
      // 那一截全被漏掉。实测：40 条自校准样本里按真实口径超声明窗口的有 40 条，
      // 按原来的估算口径只有 29 条 —— 漏报 11 条（27.5%）。
      // 这个数正是用来判断「要不要给某个模型加软上限」的，漏报的方向最坏：
      // 它会让人以为风险比实际小。所以先把估算折成真实再比。
      const declaredContextTokens = contextWindowOf(model)
      const estimatedAsRealTokens = Math.ceil((estimatedSentTokens || 0) * estimateScale)
      const overDeclaredContext =
        estimatedAsRealTokens > 0 && estimatedAsRealTokens > declaredContextTokens
      if (overDeclaredContext) {
        inputBudgetStats.overDeclaredCalls += 1
        // 分清「真风险」与「已证伪的误报」：前者才该在看板上提醒。
        if (DECLARED_CONTEXT_REFUTED.has(model.id)) inputBudgetStats.overDeclaredBenignCalls += 1
        else inputBudgetStats.overDeclaredRiskyCalls += 1
        inputBudgetStats.lastOverDeclared = {
          at: Date.now(),
          model: model.id,
          // 两个口径都留着：排查时要知道「估算多少、折成真实多少」，
          // 只留一个的话下次又得重新推一遍系数才看得懂。
          estimatedTokens: estimatedSentTokens,
          estimatedAsRealTokens,
          estimateScale,
          declaredContextTokens,
          budgetTokens,
        }
      }
      if (capped.trimmed > 0) {
        inputBudgetStats.trimmedCalls += 1
        inputBudgetStats.lastTrim = {
          at: Date.now(),
          model: model.id,
          kept: capped.messages.length,
          trimmed: capped.trimmed,
          estimatedTokens: capped.estimatedTokens,
          budgetTokens,
          // 这次按多大的放大系数裁的。写进账里，才能在下次出事时直接回答
          // 「是不是系数又不够了」，而不用去猜。
          estimateScale,
        }
        // 收紧生效且真裁过 —— 这才是「按声明窗口裁」救下来的那一次。
        if (gateInfo.source !== 'fallback') {
          inputBudgetStats.lastDeclaredTrim = {
            at: Date.now(),
            model: model.id,
            source: gateInfo.source,
            limit: modelInputLimit,
            budgetTokens,
            declaredContextTokens,
            kept: capped.messages.length,
            trimmed: capped.trimmed,
            estimatedTokens: capped.estimatedTokens,
            estimateScale,
          }
        }
      }
      if (capped.ok === false) {
        throw llmError(
          `CodeArts 请求前置校验失败：连最近一条消息 + 工具定义都塞不进输入预算` +
            `（该模型的输入上限 ${modelInputLimit} − 本轮输出预留 ${reservedOutput}，预算约 ${budgetTokens} token；` +
            `按估算放大系数 ${estimateScale.toFixed(2)} 折算成估算单位 ${estimateBudgetTokens}；` +
            `工具定义本身就占约 ${Math.ceil(estimateTokensOfJson(tools))} token）。` +
            `这轮不可能成功，本适配器不会再把它发出去。` +
            `模型 ${options.model} —— 请压缩上下文（/compact）或重开会话。`,
          'CONTEXT_WINDOW_EXCEEDED',
        )
      }
      if (capped.trimmed > 0) {
        // 裁掉的是最老的一段对话，system 与最新消息全留。
        // 这条 warn 必须响亮：用户看到「模型忘了我前面说的话」时，答案在这里。
        deps.logger?.warn?.(
          `[dsh-codearts-board] 输入约 ${capped.estimatedTokens} 估算单位超过预算 ${estimateBudgetTokens}` +
            `（真实 token 口径 ${budgetTokens} = 该模型的输入上限 ${modelInputLimit} − 本轮输出预留 ${reservedOutput}，` +
            `再按估算放大系数 ${estimateScale.toFixed(2)} 折算），` +
            `已在前端裁掉最老的 ${capped.trimmed} 条消息后发送（本轮上下文变短；` +
            `想彻底解决请压缩或重开会话）`,
        )
      }
      // 无条件用 capped.messages：条数没变 ≠ 内容没变。配对修复（摘掉无人回应的
      // tool_calls）不改条数、trimmed 因此是 0，只看 trimmed>0 就会把**未修复**的
      // projected 发出去 —— 孤儿 tool_calls 到网关就是 81001.400，一路 400 到会话废掉。
      // 没改动时它和 projected 是同一个数组引用，赋值等于没赋。
      if (capped.messages !== projected) body.messages = capped.messages
      // 最后一道扫：任何残留的空 content 都在这里修掉。
      // 位置必须在**所有往 body.messages 里塞东西的步骤之后**、发请求之前 ——
      // 504 降级的 stripImagesFromBody 与压缩注入都在后面，所以真正发出的那一刻
      // （callUpstream 之前）还要再过一次，见下面那处调用。
      repairEmptyContents(body, deps.logger)
      if (tools) {
        body.tools = tools
        body.tool_choice = 'auto'
      }
      // 采样参数：网关对 temperature 有硬区间 [0, 2]，越界直接整轮回
      //   InferHub.001001005.400 The request param is invalid, Please check it
      // （2026-10-30 实测：2.5 拒、1e308 拒、Infinity 反而 200）。
      // 宿主 LlmCallControls 里 temperature 是可选项，本适配器原来原样转发、
      // 不做任何校验 —— 上游一旦派了越界值，用户看到的就是「本轮运行失败」，
      // 标签 INVALID_REQUEST，且 RETRYABLE_CODES 不含它，一次就打死整轮。
      // 非有限值（NaN / Infinity）直接不发，让上游用自己的默认值。
      if (typeof options.temperature === 'number' && Number.isFinite(options.temperature)) {
        body.temperature = Math.min(Math.max(options.temperature, TEMPERATURE_MIN), TEMPERATURE_MAX)
      }
      // 强制思考模型的 max_tokens 必须有下限：思考 token 算在 max_tokens 里，
      // 预算给小了就是「rt 恰好等于 max_tokens、正文 0 字、finish_reason=length」，
      // 用户拿到空回答但积分照扣。cmp5 里 glm-5.3 两轮全废在 max_tokens=2500 上，
      // glm53retry 提到 16000 后同题正常。详见 THINKING_MIN_MAX_TOKENS 的注释。
      // 两头都要钳：下限保思考型模型不交空回答（见 THINKING_MIN_MAX_TOKENS），
      // 上限保网关不因 max_tokens 过大整轮 400（见 MAX_MAX_TOKENS）。
      // 取整是必须的：2026-10-30 实测 max_tokens=65536.5 也会回
      //   001001005.400 —— 网关对这个字段只收整数。
      if (typeof options.maxTokens === 'number' && Number.isFinite(options.maxTokens)) {
        const floor = model.thinking === 'always' ? THINKING_MIN_MAX_TOKENS : 1
        body.max_tokens = Math.min(Math.max(Math.round(options.maxTokens), floor), MAX_MAX_TOKENS)
      } else if (model.thinking === 'always') {
        body.max_tokens = THINKING_MIN_MAX_TOKENS
      }
      // 网关对 stop 有数量上限：4 条收、5 条回
      //   InferHub.ModelArts.81001.400: stop:A maximum o...
      // （stoplim.mjs 实测：stop1/2/3/4 + 长串都 ok，stop5 ERR）。
      // 宿主目前从不发 stop，这条是纯防御 —— 万一哪天加了，别整轮 400。
      if (Array.isArray(options.stop) && options.stop.length > 0) body.stop = options.stop.slice(0, 4)
      // 只认 toModelInfo 声明的两个 id（宿主已校验过合法性）。
      // 'off' 走 enable_thinking:false；'thinking' 不传，让上游用默认。
      // 这里判的是「这个模型有没有声明过档位」而不是「能不能关」——
      // 2026-11-19 实测 glm-5.3（always）传 enable_thinking:false 也回 200，
      // 原先按 thinking === 'optional' 兜住会让它永远关不掉（就是 504 的成因之一）。
      if (options.reasoningEffort === 'off' && (model.thinking === 'optional' || model.thinking === 'always')) {
        body.enable_thinking = false
        // K31_THINKING_OFF 2026-11-27：kimi-k3.1-pro 实测不认 enable_thinking:false（2000 token 仍被思考吃光），补 Kimi 原生开关。
        if (model.id === 'kimi-k3.1-pro') body.thinking = { type: 'disabled' }
      }
      // 预算不够时替会思考的模型关思考：思考 token 算进 max_tokens，
      // 给太小就是「思考完预算、正文 0 字、finish=length」，而积分照扣。
      // 见 THINKING_BUDGET_MIN_FOR_OPTIONAL 的实测数据。
      //
      // 这里原先是 `model.thinking === 'optional'`，2026-10-28 实测发现漏网：
      // deepseek-v4.1-flash（thinking 在本地表里是 undefined，因为没人给它标）也会
      // 思考 —— mt=1200 默认 → 思考 1889 字、正文 0 字、finish=length；
      // 同一预算传 enable_thinking:false → 正文 1099 字、finish=stop。
      // -1017 那个更狠：思考 4811 字、正文 0 字。
      // 而这两个模型是**用户开着的**（开关文件里 1017 = true），所以这不是边角。
      //
      // 于是判据从「声明过 optional」改成「不是 always」：
      //   · always（glm-5.3）—— 有争议，见下面那段，先不碰；
      //   · optional —— 本来就是这条规则的对象；
      //   · undefined —— 未知。实测对 Qwen3-VL-235B / kimi-k2.6 / kimi-k2.6-vl
      //     这三个不思考的模型传 enable_thinking:false 都是 200、正文正常，
      //     说明这个参数对不思考的模型是无害的（被忽略），所以可以放心发。
      //
      // 为什么不对 always 也这么做：实测 glm-5.3 + enable_thinking:false 回 200 且
      // 思考降到 205 字（默认 7237 字）、37.0s → 13.1s（省 64.6%），质量肉眼看不出差别。
      // 也就是说「always 关不掉」这句话是错的。但 glm-5.3 是默认模型、用户明说要质量，
      // 2026-10-28 10:24 明确选了「保持现状」。所以这里不碰它 —— 想改就改这行。
      if (
        model.thinking !== 'always' &&
        body.enable_thinking !== false &&
        typeof body.max_tokens === 'number' &&
        body.max_tokens < THINKING_BUDGET_MIN_FOR_OPTIONAL
      ) {
        body.enable_thinking = false
      }

      // 先占名额再发请求，见 STREAM_SLOT_LIMIT 的注释。
      // 撞到 TM.00001041 时在本地等一个回收窗口再试 —— 名额是 60 秒级的，
      // 交给宿主那套 1.5/3/6/12/20 秒的退避根本等不到（合计 42 秒 < 60 秒），
      // 所以这段等待必须在适配器里做。
      const freeSlot = (target) => {
        if (target && target.endedAt === 0) target.endedAt = Date.now()
      }
      let entry = null
      let slot = null
      // 504 的报错里要写「这一轮跑了多久」，否则只能看到「60 秒没跑完」这种
      // 无法核对的描述。这里记发车时刻，撞 504 时算差值（含等待名额的时间，
      // 因为等名额也是这一轮真实花掉的时间）。
      const requestStartedAt = Date.now()
      // 504 自动降级只做一次（见 AUTO_DOWNGRADE_MODEL 注释）。
      let autoDowngraded = false
      // 积分耗尽后最多换几次号（2026-11-29 加）。上限 2：够跳过一两个空号，
      // 又不会在「全员欠费」时把每个号都撞一遍、各留一条 400 日志。
      const CREDIT_SWITCH_MAX = 2
      let creditSwitches = 0
      // 外层重试环（2026-12-07 加，给「流内超窗 → 裁小 → 整个重发」用）。
      //
      // 为什么非要有这一层：原来的结构是「for(attempt) 只管 HTTP 阶段，一旦
      // response.ok 就 break 出去、在循环外消费流」。于是**流内**报的 81001 只
      // 能在循环外抛错，想重发就得跳回循环 —— 而循环外的代码在循环后面，
      // 裸 continue / break 都到不了那里（这正是第一次接线时 `Illegal continue` 的来由）。
      // 现在把「取流 + 消费流 + 交 finish」整段包进这一层，流内要重发就 continue 它。
      //
      // 重来的次数由 applyOvershootShrink 内的 overshootShrinks 把关（最多 1 次），
      // 这一层本身不再计数 —— 免得两个地方各判一次、规则分裂。
      streamRetry: for (;;) {
        for (let attempt = 0; ; attempt += 1) {
        // 2026-12-06 第二轮：闸门抛错（排队满 90 秒 / 排队中途被中止）原来直接往上抛，
        // 而 recordUsage 只在流末尾的 finally 里 —— 所以这类失败在账本里**一条记录都没有**，
        // 下次排查又得回头扫会话文件。现在这里先记一笔再抛。
        //
        // status 用 'gate'，和 'ok' / 'nousage' / 'aborted' / 'error' 区分开：
        // 它表示「这一轮根本没发出去，被本地闸门挡在门外」，上游没扣积分。
        // 卡片会把非 ok 的行画成红色，正好让它醒目。
        try {
          slot = await acquireStreamSlot(options.signal)
        } catch (error) {
          try {
            recordUsage({
              account: credential && credential.ak,
              model: body.model,
              hasUsage: false,
              ms: Date.now() - requestStartedAt,
              queueMs: Date.now() - requestStartedAt,
              status: error && error.code === 'RATE_LIMIT' ? 'gate' : 'aborted',
            })
          } catch {
            /* 账本写不进去不影响这一轮的报错 */
          }
          throw error
        }
        // 真正发出去之前的最后一道扫（第二次，见上面投影后的那处调用）。
        // 为什么要在循环里做：504 自动降级那条分支会改 body.model / 抹图 / 重算 max_tokens，
        // 压缩注入也可能在重试时改写 messages —— 第一次扫过的 body 到这一刻已经不是它了。
        repairEmptyContents(body, deps.logger)
        try {
          entry = await callUpstream(body, credential, options.signal)
        } catch (error) {
          freeSlot(slot)
          throw error
        }
        if (entry.response.ok) break
        const status = entry.response.status
        const text = await entry.response.text().catch(() => '')
        const code = codeOfHttpError(status, text)
        // HTTP 通道上的输入超窗（2026-12-06 首次接；2026-12-07 改成「先自救」）。
        //
        // 顺序很重要：**先**把实测下界并进 worstRatio（那是长期记忆，下一轮也受用），
        // **再**尝试就地收缩重发（那是这一轮的补救）。反过来写的话，重发成功就
        // 提前 continue 了，下界永远记不进 worstRatio。
        //
        // 这条很容易漏：81001 多数时候走 SSE 错误块回来，但网关版本不同时也会走
        // 普通 HTTP 400 的 JSON 正文 —— 两条通道不一起接，自校准就只在一条腿上生效。
        if (code === 'CONTEXT_WINDOW_EXCEEDED') {
          const estForRatio = Math.ceil(estimatedSentTokens || 0)
          const limitForRatio = gateLimitInfoFor(lookup(body.model)).limit
          if (estForRatio > 0 && limitForRatio > 0) {
            const impliedFloor = limitForRatio / estForRatio
            // 同时记进 provenFloor：这是上游证明过的下界，衰减不许削它。
            if (impliedFloor > inputBudgetStats.provenFloor) {
              inputBudgetStats.provenFloor = impliedFloor
            }
            if (impliedFloor > inputBudgetStats.worstRatio) {
              inputBudgetStats.worstRatio = impliedFloor
              deps.logger?.warn?.(
                `[dsh-codearts-board] 估算低估被上游证实（HTTP 400）：这一发估 ${estForRatio}、` +
                  `超过了 ${limitForRatio} 的硬墙 ⇒ 真实/估算 > ${impliedFloor.toFixed(3)}。` +
                  `已把估算放大系数抬到 ${inputEstimateScale(impliedFloor).toFixed(2)}（下一轮生效）`,
              )
            }
          }
        }
        entry.release()
        freeSlot(slot)
        entry = null
        // 就地收缩重发：**在** release/freeSlot 之后（名额必须还回去，否则
        // 一次重发要占两个名额），**在**下面那串错误分派之前（超窗不是欠费、
        // 不是并发、不是 504，走不到那些分支）。
        if (code === 'CONTEXT_WINDOW_EXCEEDED' && !options.signal?.aborted && applyOvershootShrink('http-400')) {
          continue
        }
        // 积分耗尽（TM.00001050）：这个号的积分没了，不是这一轮写错了。
        //
        // 三件事一次做完：
        //   ① 把这个号的快照钉成 remain=0 —— 否则 60 秒 TTL 内的旧快照
        //      （remain 还是个正数）会让选号再挑它一次，再白撞一次 400；
        //   ② 换一个还有余额的号，同一轮直接把这一轮重发（用户看不到失败）；
        //   ③ 一个能换的都没有了，才把「确实没积分了、该去哪儿领」说清楚。
        // 换号不重试超过 CREDIT_SWITCH_MAX 次：号越多越不能一路撞穿，
        // 真全没了的场合撞 10 次也只是把 10 个号全标成 0。
        if (code === 'CREDIT_EXHAUSTED') {
          markCreditExhausted(credential)
          const switched = []
          let nextCred = null
          while (creditSwitches < CREDIT_SWITCH_MAX) {
            const pool = typeof deps.loadAccounts === 'function' ? deps.loadAccounts() : null
            if (!pool || pool.error || !Array.isArray(pool.accounts) || pool.accounts.length < 2) break
            const cur = typeof credential.index === 'number' ? credential.index : -1
            const idx = pickAccountIndex(pool.accounts, undefined)
            if (idx === cur) break
            const cNext = creditCache.get(akKeyOf(pool.accounts[idx] && pool.accounts[idx].ak))
            // 只往「确认有余额」的号上换。查不到余额的号先不同步去查（那会把首字节拖住），
            // 留给下一轮的后台刷新 —— 这一轮宁可老实报错，也不拿大概率同样为 0 的号赌一次。
            if (!cNext || cNext.failed || !(cNext.remain > 0)) break
            nextCred = {
              ak: pool.accounts[idx].ak,
              sk: pool.accounts[idx].sk,
              securityToken: pool.accounts[idx].securityToken,
              source: pool.source,
              index: idx,
              total: pool.accounts.length,
            }
            switched.push(pool.accounts[idx].name || `#${idx}`)
            break
          }
          if (nextCred) {
            creditSwitches += 1
            credential = nextCred
            deps.logger.warn(
              `[dsh-codearts-board] 上一个号积分已耗尽（TM.00001050），已换到「${switched[switched.length - 1] ?? ''}」` +
                `（第 ${credential.index} 个号）重发本轮`,
            )
            continue
          }
          throw llmError(
            `CodeArts 这个号的积分已经用光了（上游 TM.00001050「您的积分已耗尽」）。` +
              `**这不是请求写错、也不是密钥失效** —— 额度是 0，无论换什么模型、改什么参数都跑不动。` +
              `当前号：${credential.index != null ? `第 ${credential.index} 个` : '默认'}。` +
              `能领的地方（都能在卡片里一键查/领）：① 每日签到礼 1000 分/天；` +
              `② 学生认证：2026 年学生专属福利 5000 分/月（截止 2026-12-31）、学生认证领积分 4000 分（截止 2026-12-30）；` +
              `③ 活动中可领的零散积分（如提交作品 400 分）；` +
              `④ 控制台升级套餐：https://console.huaweicloud.com/devcloud/?region=cn-north-4&locale=zh-cn#/change-new/doer-credits-apply` +
              `。已把这个号标记为 0 分，选号会绕开它（其余号还有余额时下一轮会自动换号，不用手动改）。` +
              `原始报文：${text.slice(0, 200)}`,
            'CREDIT_EXHAUSTED',
            { status },
          )
        }
        if (code === 'CONCURRENCY_LIMIT') {
          // 本地闸门只管得住**这个进程内**的流式请求；码道 IDE、别的 DSH 窗口、
          // modlens 那条镜像路由都不在闸门里，所以照样会撞。
          // 等 CONCURRENCY_RETRY_WAIT_MS（62 秒）再试一次，两次不成就把可重试的限流错交回宿主。
          // 2026-12-06 订正：这段注释原来写「这里等 25 秒再试」，而常量是 62000 毫秒，
          // 注释和代码对不上；按常量走。
          if (attempt < CONCURRENCY_RETRIES) {
            deps.logger.warn(
              `[dsh-codearts-board] 并发会话已满，等 ${CONCURRENCY_RETRY_WAIT_MS / 1000}s 后重试（第 ${attempt + 1} 次）`,
            )
            await sleepFor(CONCURRENCY_RETRY_WAIT_MS, options.signal)
            continue
          }
          throw llmError(
            `CodeArts 上游报并发会话已满（TM.00001041）。` +
              `本适配器让同一账号的请求共用一个 session id，2026-12-06 实测同一 session 下并发 14 条全通，` +
              `所以撞到这条更可能是**别的东西也在用这个账号**（码道 IDE、另一个 DSH 窗口、modlens 镜像路由），` +
              `或者刚才是几十条请求同一瞬间一起打上去 —— 关掉它们会快很多。这不是模型或参数的问题。` +
              `原始报文：${text.slice(0, 200)}`,
            'RATE_LIMIT',
            // 同上实测：窗口约 60 秒，从请求开始算。原来写 45 秒，
            // 宿主照着 45 秒重试正好撞在窗口内（+55s 实测仍 400）。
            { status, providerRetryAfterMs: 62000 },
          )
        }
        // 504 / APIG.0203 单独给文案：这类失败重试是纯浪费（见 codeOfHttpError 注释），
        // 但默认那句「网关返回 504: {...}」只把原始 JSON 甩给人，看不出该做什么。
        if (status === 504 || /APIG\.0203|Backend timeout/i.test(text)) {
          // 504 体积观测：HTTP 层撞 504（状态行 504 / APIG.0203 报文）也要记一笔。
          // 2026-11-19 补：原来只有**流内**错误 chunk 才写 last504Estimate，
          // 而用户真实撞到的那次正是 HTTP 层 504 —— 于是这个字段一直是 null，
          // 「攒够样本再决定要不要按模型加软上限」这条路等于没通。
          // 记在这里一次就够：本分支的三条出口（太大不降级 / 降级重发 / 最终抛错）
          // 记的都是同一件事——「这么大的一轮，在这个模型上撞了 504」。
          // model 取的是**用户选的**那个（降级目标只在 warn 与文案里出现）。
          inputBudgetStats.last504Estimate = {
            at: Date.now(),
            phase: 'http',
            model: model.id,
            estimatedTokens: Math.ceil(estimatedSentTokens || 0),
            messages: sentMessageCount(body),
            tools: Array.isArray(body.tools) ? body.tools.length : 0,
            // 这两个字段就是「攒样本定软上限」要看的判据：
            // overDeclaredContext 为 true 说明这次发的比模型自报窗口还大，嫌疑最大。
            declaredContextTokens,
            overDeclaredContext,
          }
          // 第一次撞 504 就先自救：换成 AUTO_DOWNGRADE_MODEL 重发一次。
          //
          // 为什么换模型能救：504 卡的是「网关侧 60 秒没跑完」，而模型越慢越容易撞。
          // 降级目标 thinking='optional'（不会被强制思考拖满 60 秒）、context 524288、
          // 每千 output 仅 0.145 积分 —— 换过去这一轮大概率能跑完，代价是质量降一档。
          // 只降一次：降完还撞 504 就说明不是模型慢，是真的太大，再换也是白扣积分。
          //
          // 降级只动 body.model（和必须跟着清的 maas_type）。
          // 但预算的 reserve 必须按**降级目标实际要发的 max_tokens** 重算，不能沿用
          // 原模型的 reservedOutput —— 2026-11-20 订正：这里原先写着「按旧值发只会更
          // 保守，不会超预算」，那是错的。原模型是 glm-5.3（thinking='always'）时
          // reservedOutput=16000，而降级后 body.max_tokens 会被抬到 MAX_MAX_TOKENS(65536)，
          // 用 16000 算预算等于多放 49536 token 的输入额度：524288 窗口下预算 476831，
          // 最坏 476831+65536=542367 > 524288，降级后照样可能撞 flash 自己的窗口，
          // 在分词阶段失败（Tokenizer encode failed）还白扣一次积分。
          // 按 65536 算预算 → 427295，最坏 492831 ≤ 524288，才是真的装得下。
          // 也不动 `model` 变量（被 20 处引用），所以下面文案里 ${model.id}
          // 显示的仍是**用户选的**那个模型 —— 降级这件事单独在 warn 与文案里说。
          // 2026-11-19 补的前置判定：降级目标自己的窗口比 1M 小得多
          // （openpangu-2.0-flash 实测约 51 万，见 MODEL_INPUT_LIMITS）。
          // 如果这一轮裁完还有 60 万 token，降到它头上会**必然**在分词阶段失败
          // （Tokenizer encode failed），还白扣一次积分。
          // 这种情况不降级，直接把「太大 + 可以怎么办」说清楚。
          // 降级后实际会发的 max_tokens（与下面 :2373 的赋值同一口径）：
          //   用户显式给了 → 沿用已经钳过的 body.max_tokens（含 always 的 16000 下限）；
          //   没给 → MAX_MAX_TOKENS（flash floor 只有 1，16000 原样带过去会被截断）。
          const downgradeMaxTokens =
            typeof options.maxTokens === 'number' && typeof body.max_tokens === 'number'
              ? Math.min(Math.round(body.max_tokens), MAX_MAX_TOKENS)
              : MAX_MAX_TOKENS
          const downgradeBudget = inputBudgetTokens(inputLimitFor(AUTO_DOWNGRADE_MODEL), downgradeMaxTokens)
          // 比较必须在**同一口径**：estimatedSentTokens 是估算单位，downgradeBudget 是真实 token。
          // 直接比会低估「换成降级目标后实际要占多少」，于是放行一次必然装不下的降级、白扣一次积分。
          // 算法与主闸门同源（resolveGateBudget），不另写一份。
          const downgradeEstimateSide = resolveGateBudget(
            inputLimitFor(AUTO_DOWNGRADE_MODEL),
            downgradeMaxTokens,
            inputBudgetStats.worstRatio,
          ).estimateBudgetTokens
          const tooBigForDowngrade = estimatedSentTokens > downgradeEstimateSide
          if (!autoDowngraded && tooBigForDowngrade) {
            throw llmError(
              `CodeArts 网关 504（APIG.0203 Backend timeout）：请求在网关侧 60 秒内没跑完。` +
                `本轮约 ${estimatedSentTokens} 估算单位（按放大系数 ${estimateScale.toFixed(2)} ≈ ` +
                `${Math.ceil(estimatedSentTokens * estimateScale)} token），而自动降级目标 ${AUTO_DOWNGRADE_MODEL} ` +
                `自己的输入上限只有约 ${inputLimitFor(AUTO_DOWNGRADE_MODEL)}` +
                `（扣掉 ${downgradeMaxTokens} 的输出预留后预算 ${downgradeBudget}）—— ` +
                `换过去必然装不下，所以这次**没有降级**，省掉一次白扣积分。` +
                `这不是参数写错：要么让模型先给要点再分轮展开，` +
                `要么压缩上下文（/compact）或重开会话后再试。`,
              'INVALID_REQUEST',
            )
          }
          if (!autoDowngraded) {
            autoDowngraded = true
            const originalModelId = body.model
            body.model = AUTO_DOWNGRADE_MODEL
            // 关键：降级目标不能读图，而 body.messages 里的 image_url 是**降级之前**
            // 按原模型能力解析好的 —— 不在这里换掉，就会把图发给纯文本模型，
            // 回一个跟 504 毫无关系的 `InferHub.001001020.406: The request model is
            // not multimodal`，把真正的原因（撞 504 被降级）彻底盖掉。
            const droppedImages = stripImagesFromBody(body)
            // 福利通道（deepseek-*）才带 maas_type，降级目标不是福利模型，留着会被上游当非法组合。
            if (Object.prototype.hasOwnProperty.call(body, 'maas_type')) delete body.maas_type
            // max_tokens 要按**降级目标**重算，不能原样带走。
            // 坑：glm-5.3 是 thinking='always'，上面 :2117 因用户没给 maxTokens
            // 直接把 body.max_tokens 写成 THINKING_MIN_MAX_TOKENS(16000)；
            // 而 flash 是 thinking='optional'、floor 只有 1，16000 原样带过去
            // 会让它最多只产 16000 token —— 需要长输出的一轮会被 finish_reason:'length'
            // 截断，等于「换模型救了 504，却换来截断」。
            // 所以：用户没显式指定 maxTokens 时（16000 纯来自 always 下限），
            // 换成降级目标自己的上限；用户显式给了就尊重原值，只做上限钳位。
            body.max_tokens = downgradeMaxTokens
            // 降级是静默的，把这次换模型记下来（看板可见）。
            inputBudgetStats.downgradeCalls += 1
            inputBudgetStats.lastDowngrade = {
              at: Date.now(),
              from: originalModelId,
              to: AUTO_DOWNGRADE_MODEL,
              elapsedSecs: Number(((Date.now() - requestStartedAt) / 1000).toFixed(1)),
              estimatedTokens: Math.ceil(estimatedSentTokens || 0),
              // 这一次降级顺手抹掉了多少张图（0 = 本来就没图）。
              droppedImages,
            }
            deps.logger.warn(
              `[dsh-codearts-board] 撞 504（${originalModelId}，` +
                `${((Date.now() - requestStartedAt) / 1000).toFixed(1)}s），` +
                `已自动降级到 ${AUTO_DOWNGRADE_MODEL} 重发一次（同一轮，只降一次）` +
                (droppedImages > 0
                  ? `；降级目标不能读图，已把 ${droppedImages} 张图换成占位文字`
                  : ''),
            )
            continue
          }
          const downgradeNote =
            `已经自动降级到 ${AUTO_DOWNGRADE_MODEL} 重发过一次，仍然撞 504 —— ` +
            `说明不是「模型太慢」，而是这一轮本身太大（输入或输出规模），换模型救不了。`
          throw llmError(
            `CodeArts 网关 504（APIG.0203 Backend timeout）：请求在网关侧 60 秒内没有跑完，被强制掐断。` +
              `这不是模型报错，也不是参数写错，是**这一轮太大**——输出越长、思考越久越容易撞上。` +
              downgradeNote +
              `已按「不可重试」处理，不会再自动重发（每次请求各自 60 秒，重发同一份必然再撞，只会重复扣积分）。` +
              `本轮实测：模型 ${model.id}（思考=${model.thinking || '未声明'}），` +
              `max_tokens=${typeof body.max_tokens === 'number' ? body.max_tokens : '未设置'}，` +
              `从发出到网关回 504 共 ${((Date.now() - requestStartedAt) / 1000).toFixed(1)}s。` +
              `可以试：① 让它先给要点、再分轮展开；` +
              `② 把模型档位从「思考」切到「不思考」——glm-5.3 实测能关，但省下的时间取决于题目：` +
              `简单题 37s → 13s、思考 7237 字 → 205 字；重推理题关思考仍要 252s（思考 token 没少多少）。` +
              (toggleOnly()[AUTO_DOWNGRADE_MODEL] === true
                ? `也可以直接换成 ${AUTO_DOWNGRADE_MODEL}（首字 17–24s）或 kimi-k3；`
                : `也可以换成 kimi-k3；想手动用 ${AUTO_DOWNGRADE_MODEL} 的话，` +
                  `先在插件的「模型开关」里把它勾上（它现在不在下拉里）；`) +
              `③ 把大任务拆成几轮。` +
              `原始报文：${text.slice(0, 200)}`,
            'INVALID_REQUEST',
            { status },
          )
        }
        // 内容审查拒绝：界面默认只会把上游那句中文原样甩出来（CONTENT_REFUSED
        // 在宿主的 failureMessage() 里没有专属翻译），人看不出「这不是密钥问题、
        // 改请求内容才有用」。所以这里自己把话说全。
        if (code === 'CONTENT_REFUSED') {
          throw llmError(
            `CodeArts 内容审查拒绝了这一轮（InferHub.ModelArts.81011.403）。` +
              `**这不是 API 密钥/凭据问题** —— 华为云错误码表原文是「输入或输出内容可能包含敏感信息」。` +
              `这条常出现在**长上下文**上（上游实测 16 万–44 万 prompt token 才开始撞；本机这次粗估约 7.5 万），` +
              `而且跟着**这段历史**走：历史不变，重发还是被拒。` +
              `上游原文：${text.slice(0, 300)}。` +
              `能做的：① 压缩上下文（/compact）或重开会话——这是首选；` +
              `② 换成不做这层审查的模型（kimi-k3 / glm-5.3 / openpangu 等）；` +
              `③ 把大任务拆成几轮，别让单轮历史涨到这个量级。` +
              `本次不自动重试（重发同一份只会被再拒一次、还白扣额度）。`,
            'CONTENT_REFUSED',
            { status },
          )
        }
        throw llmError(`CodeArts 网关返回 ${status}: ${text.slice(0, 300)}`, code, { status })
      }
      const { response, state, kick, release } = entry
      if (!response.body) {
        freeSlot(slot)
        release()
        throw llmError('CodeArts 网关没有返回流', 'EMPTY_RESPONSE', { status: response.status })
      }

      // blocks: index → {type, text|args, id, name, closed}
      const blocks = new Map()
      let nextIndex = 0
      let finishReason
      let usage
      let sawToolCall = false
      // 工具调用在 OpenAI 流里按 index 分片，这里把 provider 的 tool index 映射到我们自己的 block index。
      const toolBlockByProviderIndex = new Map()

      const openText = function* () {
        if (blocks.has('text')) return
        const index = nextIndex++
        blocks.set('text', { index, text: '' })
        yield { type: 'block-start', index, blockType: 'text' }
      }
      const openReasoning = function* () {
        if (blocks.has('reasoning')) return
        const index = nextIndex++
        blocks.set('reasoning', { index, text: '' })
        yield { type: 'block-start', index, blockType: 'reasoning' }
      }

      // 产出计数：只统计正文，不含思考。用来在流被掐断时报出「白扣了多少积分、
      // 拿到了几个字」—— GLM-5.2 那次 240s 超时就是 0 字照扣 9.47 积分。
      let chars = 0
      // 首字时刻（2026-11-23 加，给「思考成本可见」用）。
      // 记的是**第一个正文字**出现的时刻，不是第一个思考字的 ——
      // 用户关心的是「等多久才看到东西」，思考字他看不见。
      let firstContentAt = 0
      let broken = false
      // 思考死循环止损的开关位（见 detectTailRepeats 的注释）
      let loopDetected = false
      let reasoningLoopChars = 0
      // 流是不是自己走完的（2026-11-27 加，给用量账本用）。for-await 正常退出 = true；
      // 抛异常进 finally = false。中止（signal）是循环里 break 出来的，也算退出，
      // 靠 signal.aborted 单独区分。
      let streamDone = false
      // 这一条流是不是因为「输入超窗、已就地裁小」而被主动放弃的（2026-12-07 加）。
      // 与 streamDone 分开记：streamDone 表达「流正常读到底」，而这条是
      // 「流没跑完，但我们不要它的结果，要拿更小的历史重发」。
      // finally 里的账本会据此记成 status='error'（上游确实拒绝了这一发），
      // 而外层 attempt 循环据此 continue 重发。
      let streamShrunk = false
      // 失败原因码（2026-12-06 加）：错误抛出去之前先记一份，finally 里写进账本。
      // 没有它的话账本只知道 status='error'，不知道错在哪一层（DNS 挂了 / 超时 /
      // 上游 500 / 内容审查），排查只能靠翻日志猜。
      let failureCode = null
      let failureMessage = null
      try {
        for await (const chunk of readSse(response, options.signal, kick)) {
          if (options.signal && options.signal.aborted) break
          if (chunk.error_code) {
            // 81114 = 福利通道 TPM 限流。adapter.js:148-151 的注释早就写明
            // 「实测成功率约 1/4，429 时重试同一请求往往就过，所以下游要做好重试」，
            // 而下游就是这里 —— 以前抛普通 Error，宿主归成 UNKNOWN、不重试。
            //
            // 001001005.400 是网关的**通用参数校验失败**码（不是某个字段专属），
            // 2026-10-30 实测能触发它的至少有：max_tokens > 131072 或带小数、
            // temperature > 2、top_p > 1、n > 1。报文里不带字段名，用户只看到
            // 「The request param is invalid」，排查时毫无抓手，所以这里补一句
            // 指向性说明，并把这轮实际发出去的参数摊开（不含凭据）。
            const streamCode = codeOfStreamError(chunk.error_code, chunk.error_msg)
            // 504 体积观测：记下「这次撞 60 秒后端超时时，我们发出去的多大」。
            // 单次不足以下结论（也可能只是当时网关忙），所以先攒证据，
            // 等同类记录重复出现再决定要不要按模型加软上限。
            if (/\b504\b|APIG\.0203|Backend timeout/i.test(String(chunk.error_code) + ' ' + String(chunk.error_msg))) {
              inputBudgetStats.last504Estimate = {
                at: Date.now(),
                phase: 'stream',
                model: model.id,
                estimatedTokens: Math.ceil(estimatedSentTokens || 0),
                messages: sentMessageCount(body),
                tools: Array.isArray(body.tools) ? body.tools.length : 0,
                declaredContextTokens,
                overDeclaredContext,
              }
            }
            const isParamReject = String(chunk.error_code).includes('001001005')
            // 001001020.406「The request model is not multimodal」：本轮请求里有图，
            // 但实际收到图的模型不能读图。最常见（也是 2026-11-25 实测确认的那条）
            // 是「撞 504 后自动降级到 openpangu-2.0-flash」—— 降级目标纯文本，
            // 而图是降级前按原模型能力解析好的。这里把可能性直接说清楚，
            // 免得用户只看到一句 406 去猜「是不是模型不支持读图」。
            const notMultimodal =
              String(chunk.error_code).includes('001001020') || /not multimodal/i.test(String(chunk.error_msg))
            const multimodalHint = notMultimodal
              ? `（本轮请求带了图片，但实际接收的模型 ${body.model} 不支持读图。` +
                (body.model !== model.id
                  ? `多半是撞 504 后自动降级到了 ${body.model} —— 换回支持读图的模型（或让这一轮小一点、别降级）再试。`
                  : `换一个能读图的模型（deepseek-v4.1-flash-1017 / kimi-k3.1-pro / Qwen3-VL / kimi-k2.6-vl）再试。`) +
                `）`
              : ''
            const detail = isParamReject
              ? `（网关的通用参数校验失败：max_tokens 需为 ≤${GATEWAY_MAX_TOKENS} 的整数、` +
                `temperature 需在 ${TEMPERATURE_MIN}–${TEMPERATURE_MAX}、不得带 top_p/n 越界值；` +
                `本适配器已把 max_tokens 钳在 ${MAX_MAX_TOKENS}、temperature 钳在 ` +
                `${TEMPERATURE_MIN}–${TEMPERATURE_MAX} 后发送。` +
                `本轮实发 max_tokens=${body.max_tokens ?? '未发'}` +
                `${body.temperature === undefined ? '、temperature=未发' : `、temperature=${body.temperature}`}、` +
                `messages=${sentMessageCount(body)} 条、tools=${body.tools ? body.tools.length : 0} 个）`
              : ''
            // 内容审查：上游只给一句「我无法提供…」，界面照抄这句，人完全不知道
            // 这跟凭据无关。补一句指向性说明。见 isContentRefusedError 注释。
            // 积分耗尽：流内这条通道没法换号（HTTP 已经 200、这一轮已在跑），
            // 但至少做两件事：把这个号的快照钉成 0（下一轮选号绕开），
            // 并把话说成「欠费」而不是「参数错」。
            const creditExhaustedHint =
              streamCode === 'CREDIT_EXHAUSTED'
                ? (() => {
                    try {
                      markCreditExhausted(credential)
                    } catch {
                      /* 标记失败不影响报错 */
                    }
                    return (
                      `（**这个号的积分已经用光**，不是请求写错、也不是密钥失效。` +
                      `已把它标记为 0 分，下一轮会自动换到还有余额的号；` +
                      `也可以现在去卡片里签到/领学生福利，或者到控制台升级套餐：` +
                      `https://console.huaweicloud.com/devcloud/?region=cn-north-4&locale=zh-cn#/change-new/doer-credits-apply ）`
                    )
                  })()
                : ''
            const contentRefusedHint =
              streamCode === 'CONTENT_REFUSED'
                ? `（这是内容审查拒绝，**不是 API 密钥/凭据问题** —— 华为云错误码表里 81011 的定义是` +
                  `「输入或输出内容可能包含敏感信息」。它常出现在长上下文上（上游实测 16 万–44 万 token）、` +
                  `且跟着这段历史走：压缩上下文（/compact）或换模型才有效，重发同一份还是被拒，所以本次不自动重试。）`
                : ''
            // 输入超窗（2026-12-06 首次接；2026-12-07 改成「先自救」）。
            //
            // 为什么要这一步：超窗失败时上游**不给** usage，所以自校准那条腿
            // （下面 samples 的 actual/estimated）永远采不到这一格 —— 也就是说
            // 估算器最离谱的那一次，恰好是唯一没有样本的一次。
            // 但这里能推出一个**下界**：既然它超了 limit，那 真实 > limit，
            // 于是 真实/估算 > limit/估算。把这个下界并进 worstRatio，
            // 下一轮 inputEstimateScale 就会自动抬高，同样的历史不会再撞第二次。
            // 只抬不降：这不是测量值，是下界，不能用来证明估算偏大。
            if (streamCode === 'CONTEXT_WINDOW_EXCEEDED') {
              const estForRatio = Math.ceil(estimatedSentTokens || 0)
              if (estForRatio > 0 && modelInputLimit > 0) {
                const impliedFloor = modelInputLimit / estForRatio
                // 同时记进 provenFloor：这是上游证明过的下界，衰减不许削它。
                if (impliedFloor > inputBudgetStats.provenFloor) {
                  inputBudgetStats.provenFloor = impliedFloor
                }
                if (impliedFloor > inputBudgetStats.worstRatio) {
                  inputBudgetStats.worstRatio = impliedFloor
                  deps.logger?.warn?.(
                    `[dsh-codearts-board] 估算低估被上游证实：这一发估 ${estForRatio}、` +
                      `超过了 ${modelInputLimit} 的硬墙 ⇒ 真实/估算 > ${impliedFloor.toFixed(3)}。` +
                      `已把估算放大系数抬到 ${inputEstimateScale(impliedFloor).toFixed(2)}（下一轮生效）`,
                  )
                }
              }
            }
            // 就地收缩重发（2026-12-07 加）。
            //
            // ⚠️ **只有在「一个字都没交付」时才允许重发**：这条分支在流循环内部，
            // 一旦已经 yield 过正文/思考/工具块，重发会让用户看到两份内容，
            // 而宿主的 BlockAssembler 也会把两份拼进同一条 assistant 消息。
            // 判据取 `blocks.size === 0 && chars === 0`：
            //   · `blocks` 有任何条目 = 已经开过块（哪怕只有 block-start），必须不重发；
            //   · `chars` 只统计正文，但思考块也会进 blocks，所以两者一起看才够。
            // 超窗错误帧按实测总是**首帧**（模型都没进），所以正常情况下这条判据恒真；
            // 它防的是「上游改行为、先吐几个字再报超窗」这种将来可能出现的情况。
            if (
              streamCode === 'CONTEXT_WINDOW_EXCEEDED' &&
              blocks.size === 0 &&
              chars === 0 &&
              !(options.signal && options.signal.aborted) &&
              applyOvershootShrink('stream')
            ) {
              // 关键：**不能**直接 `continue` —— 这里还在 `for await` 的循环体里，
              // 裸 continue 只会跳到下一个 SSE chunk，而不是外层 attempt 循环。
              // 也不能 `return`：那会跳过 finally 里的账本与块收尾。
              // 正确做法是跳出内层循环、交给 finally 收尾，再由外层 attempt 重发 ——
              // 用 `streamShrunk` 标记让下面的 finish 逻辑知道「这是主动放弃的流」。
              // 同时把原因码钉住（2026-12-08 补）：finally 里的账本按 failureCode 写 ec 字段，
              // 不钉就是 null —— 看板上会出现一条**没有原因码的红行**，
              // 而那一轮其实已经救回来了。写清楚「这一发为什么被放弃」，
              // 事后翻账本才分得清「真失败」和「被自救牺牲掉的那一发」。
              streamShrunk = true
              failureCode = 'CONTEXT_WINDOW_EXCEEDED'
              failureMessage = '输入超窗，已就地裁小重发（这一发不计为失败）'
              break
            }
            throw llmError(
              `CodeArts 流内错误 ${chunk.error_code}: ${chunk.error_msg || ''}${detail}${multimodalHint}${contentRefusedHint}${creditExhaustedHint}`,
              streamCode,
            )
          }
          if (chunk.usage) usage = chunk.usage
          const choices = Array.isArray(chunk.choices) ? chunk.choices : []
          for (const choice of choices) {
            const delta = choice && choice.delta ? choice.delta : {}
            if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
              for (const start of openReasoning()) yield start
              const block = blocks.get('reasoning')
              block.text += delta.reasoning_content
              // 死循环止损：只在思考流里看，而且只看「同一段原样连续重复」。
              // 命中后丢弃后续思考增量、不再把它们发给宿主（省得 GUI 里滚一屏废话），
              // 但要继续把流读到底 —— 中途 cancel 会把同一帧里的 usage 记账丢掉。
              // 正文照常交付；本轮结束时 finish 会报 max-tokens（见下面那段）。
              if (!loopDetected) {
                const seg = detectTailRepeats(block.text)
                if (seg > 0) {
                  loopDetected = true
                  reasoningLoopChars = block.text.length
                  const times = seg >= LOOP_LONG_SEG ? LOOP_LONG_TIMES : seg >= LOOP_SHORT_SEG ? LOOP_SHORT_TIMES : LOOP_TINY_TIMES
                  try {
                    deps.logger.warn(
                      `[dsh-codearts-board] 思考死循环止损 model=${model.id}：尾部已连续原样重复 ${seg} 字 × ${times} 次，` +
                        `累计思考 ${block.text.length} 字。已停止转发后续思考增量，正文照常交付。`,
                    )
                  } catch {
                    /* logger 不可用时不要打断流 */
                  }
                }
              }
              if (!loopDetected) {
                yield { type: 'reasoning-delta', index: block.index, text: delta.reasoning_content }
              }
            }
            if (typeof delta.content === 'string' && delta.content.length > 0) {
              for (const start of openText()) yield start
              const block = blocks.get('text')
              block.text += delta.content
              chars += delta.content.length
              if (firstContentAt === 0) firstContentAt = Date.now()
              yield { type: 'text-delta', index: block.index, text: delta.content }
            }
            const toolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : []
            for (const call of toolCalls) {
              const providerIndex = typeof call.index === 'number' ? call.index : 0
              let block = blocks.get(toolBlockByProviderIndex.get(providerIndex) ?? -1)
              if (!block) {
                const index = nextIndex++
                block = { index, type: 'tool-call', id: String(call.id || ''), name: '', args: '' }
                blocks.set(index, block)
                toolBlockByProviderIndex.set(providerIndex, index)
                sawToolCall = true
                yield { type: 'block-start', index, blockType: 'tool-call' }
              }
              if (typeof call.id === 'string' && call.id.length > 0) block.id = call.id
              const fn = call.function || {}
              let argumentsDelta = ''
              if (typeof fn.name === 'string' && fn.name.length > 0 && block.name.length === 0) {
                block.name = fn.name
              }
              if (typeof fn.arguments === 'string' && fn.arguments.length > 0) {
                block.args += fn.arguments
                argumentsDelta = fn.arguments
              }
              yield {
                type: 'tool-call-delta',
                index: block.index,
                id: block.id,
                ...(block.name ? { name: block.name } : {}),
                argumentsDelta,
              }
            }
            if (choice && typeof choice.finish_reason === 'string') finishReason = choice.finish_reason
          }
        }
        // 注意 streamShrunk：这条流是我们**主动放弃**的（输入超窗、已裁小待重发），
        // 它一个字都没生成，所以不许算「走完了」。写成三元而不是把它留给后面的
        // `if (streamShrunk) continue`，是因为账本在 finally 里按 streamDone 判
        // status —— 若这里还是 true，这一发会被记成 'nousage'（看着像正常轮）。
        streamDone = !streamShrunk
        // 流结束但没有 finish_reason = 被上游或静默计时器掐断了。
        // 分两种：拿到过正文（chars>0）就照常交付部分内容，宿主侧 finish 会是 stop；
        // 一个字都没有（chars===0）就是 GLM-5.2 那种「240s 超时、0 字、照扣积分」，
        // 必须显式抛错，否则用户看到空回答还以为是自己问题。
        //
        // `!streamShrunk` 是必需的（2026-12-07 补）：主动放弃的那条流**必然**
        // 没有 finishReason、也必然 0 字，不排除掉就会在这里抛 EMPTY_RESPONSE，
        // 把「裁小重发」整条链路截断在第一步 —— 用户看到的还是失败，只是错文案
        // 从 81001 换成了「流在拿到任何正文前中断」。
        if (!streamShrunk && !finishReason && chars === 0) {
          broken = true
          const why = state.phase === 'idle'
            ? `流静默超过 ${STREAM_IDLE_TIMEOUT_MS / 1000}s，本地主动断开`
            : '上游断流'
          throw llmError(
            `CodeArts 流在拿到任何正文前中断（${why}）；` +
              `本次可能已按已生成的思考 token 扣了积分，但正文是 0 字。` +
              `模型 ${model.id}`,
            'EMPTY_RESPONSE',
          )
        }
        // finish 有了、正文却是 0 字 = 会静默交付一个空回答，用户看到空消息还以为自己点错了。
        //   finish=length  → 思考把 max_tokens 吃光了（2026-10-27 实测
        //                    kimi-k3 mt=1024/1536 思考开就是这个，思考 4593 字、
        //                    正文 0 字、积分照扣）
        //   finish=其他    → 上游空转（GLM-5.2 那种）
        // 有 tool_calls 的 0 字正文一般是正常形态（模型直接调工具），不能误报。
        // **但 finish=length 是例外**：预算被截断时模型可能正吐到一半的工具调用，
        // 参数是半个 JSON（2026-10-28 实测 kimi-k3 mt=200：argsLen=493、JSON 非法）。
        // 宿主会按 max-tokens 把工具块丢掉（BlockAssembler.assembled 里的 kept 规则），
        // 于是这一轮既没正文也没工具 —— 什么都不交，用户只会看到一条空消息。
        // 这种情况必须报错说清楚要调大 max_tokens，不能静默成功。
        if (finishReason && chars === 0 && (!sawToolCall || finishReason === 'length')) {
          broken = true
          const detail = finishReason === 'length'
            ? sawToolCall
              ? `max_tokens=${body.max_tokens} 被吃光，还在吐的工具调用参数被截断成非法 JSON`
              : `max_tokens=${body.max_tokens} 被思考 token 吃光`
            : `上游没有产出任何正文`
          // finish=length 是**确定性**失败：同一份请求、同一个预算，再发一次
          // 结果还是 0 字，而思考 token 照样生成、照样扣积分。
          // 但 EMPTY_RESPONSE 在宿主的 retryableCodes 里（app.asar 里
          // DEFAULT_RETRYABLE_CODES = [EMPTY_RESPONSE, RATE_LIMIT, SERVER,
          // TIMEOUT, TRANSPORT]），我们自己的 providerRetryPolicy 也是
          // maxRetries:5 —— 于是这一轮会白烧 6 次思考 token。
          // 2026-10-28 实测：kimi-k3 mt=16 一次思考 57 字就已经照扣；
          // 换成 mt=1024 那种 4593 字的，6 次就是 2.7 万思考 token。
          // 所以这种情况给一个**不可重试**的码 INVALID_REQUEST，
          // 让宿主立刻把错误交给用户，而不是重试 5 次再交。
          // 保留 finish 为其他值时的 EMPTY_RESPONSE（那是真可能自愈的断流）。
          // 2026-11-19 实测：同一道重推理题（心算 1234567×891011 并判 7/11/13 整除）
          //   glm-5.3 + thinking + mt=16000 → 273.7s、正文 0 字、照扣积分
          //   glm-5.3 + thinking + mt=32000 → 347.5s、正文 0 字、照扣积分（加一倍预算救不回）
          //   glm-5.3 + off      + mt=32000 → 252.1s、正文 1190 字、答案正确
          // 所以「调大 max_tokens」只对 optional 模型成立；对 always 模型是错的建议——
          // 它的下限已经是 THINKING_MIN_MAX_TOKENS，抬预算只会让它想得更久再照样吃光。
          if (finishReason === 'length') {
            const advice = model.thinking === 'always'
              ? `把思考档切到「不思考」，或换成 openpangu-2.0-flash / kimi-k3 这类不强制思考的模型；` +
                `继续抬 max_tokens 没用（16000→32000 实测都是 0 字）。` +
                `注意这道题关思考后也要 252 秒才出首字，重推理本身就慢。`
              : `把 max_tokens 调大一些（≥${THINKING_BUDGET_MIN_FOR_OPTIONAL} 时可选思考模型不再自动关思考）。`
            throw llmError(
              `CodeArts 返回了空回答（finish=length，${detail}）；` +
                `模型 ${model.id}。本次已按生成的思考 token 扣了积分。` +
                `这次不会再自动重试（继续重试只会重复扣积分）。` +
                advice,
              'INVALID_REQUEST',
            )
          }
          const advice = model.thinking === 'always'
            ? `把思考档切到「不思考」或换模型——始终思考的模型在重推理题上会一直吃光预算。`
            : `把 max_tokens 调大一些（≥${THINKING_BUDGET_MIN_FOR_OPTIONAL} 时可选思考模型不再自动关思考）。`
          throw llmError(
            `CodeArts 返回了空回答（finish=${finishReason}，${detail}）；` +
              `模型 ${model.id}。本次已按生成的思考 token 扣了积分。` +
              advice,
            'EMPTY_RESPONSE',
          )
        }
      } catch (error) {
        // 先记下错误码再原样抛出去 —— 不能吞，上一层的换号/降级逻辑都靠它。
        if (error && typeof error === 'object') {
          failureCode = (typeof error.code === 'string' && error.code.length > 0) ? error.code : 'UNKNOWN'
          failureMessage = typeof error.message === 'string' ? error.message.slice(0, 200) : null
        } else {
          failureCode = 'UNKNOWN'
        }
        throw error
      } finally {
        release()
        // 名额从这一刻起算 65 秒才回收（实测值），所以这里记的是「结束时刻」。
        freeSlot(slot)
        // 本机用量账本（2026-11-27 加，口径见 lib/usage-ledger.js 文件头）。
        //
        // 记在 finally 里：成功、出错、被中止三种结局都经过这里。出错和中止的那一轮
        // 上游多半照扣了积分，只记成功轮会让账本的请求数比真实少。
        // 没拿到 usage chunk 时 hasUsage=false、token 全记 0 —— 0 的意思是「不知道」，
        // 不是「没花」，卡片上单独数成「没拿到用量的请求」。
        //
        // 任何失败都吞掉：账本是观测，不能反过来影响这一轮的交付。
        try {
          const mu = mapUsage(usage)
          const aborted = !!(options.signal && options.signal.aborted)
          const netTiming = entry && entry.response && entry.response.timing
          recordUsage({
            account: credential && credential.ak,
            // 记实际发出去的模型名（504 自动降级会改 body.model），不是降级前的。
            model: body.model,
            hasUsage: !!mu,
            input: mu && mu.inputTokens,
            cached: mu && mu.cacheReadTokens,
            output: mu && mu.outputTokens,
            reasoning: mu && mu.reasoningTokens,
            ms: Date.now() - requestStartedAt,
            // 本地闸门排队时长（2026-12-06 第二轮加）。ms / ttftMs 都含排队，
            // 想知道「上游到底慢不慢」要拿 ms 减掉这个数。
            queueMs: slot && typeof slot.queuedMs === 'number' ? slot.queuedMs : null,
            ttftMs: firstContentAt > 0 ? firstContentAt - requestStartedAt : null,
            genMs: streamDone && firstContentAt > 0 ? Date.now() - firstContentAt : null,
            tps: (() => {
              const out = mu && mu.outputTokens
              const gen = streamDone && firstContentAt > 0 ? Date.now() - firstContentAt : 0
              return out > 0 && gen > 0 ? out / (gen / 1000) : null
            })(),
            dnsMs: netTiming && netTiming.dnsMs,
            connectMs: netTiming && netTiming.connectMs,
            ttfbMs: netTiming && netTiming.ttfbMs,
            // 解压后实际收到的字节数（流式场景下就是完整响应体大小）
            bytesIn: entry && entry.response && typeof entry.response.bytesRead === 'number' ? entry.response.bytesRead : null,
            // 传输层字节数（content-length，分块编码/流式 SSE 通常没有，为 null）
            bytesWire: entry && entry.response && entry.response.bytesWire,
            // 是否复用了空闲连接（连接池命中）
            reused: netTiming && netTiming.reused,
            // https-fetch 返回的 headers 是普通对象（flatHeaders，键保持原样大小写），
            // 不是 Headers 实例 —— 这里原来调 .get()，每轮都在这里抛 TypeError，
            // 被外层 catch 吞掉，账本因此一行都写不进去（2026-12-06 定位）。
            reqId: pickRequestId(entry && entry.response && entry.response.headers),
            // 失败原因码 + 截断的报文（只对 status='error' 有意义）
            errorCode: failureCode,
            errorMessage: failureMessage,
            // ⚠️ streamShrunk（这一发被主动放弃、准备拿更小的历史重发）**不**改 status：
            // 上游确实拒了它、也确实没拿到 usage，记 'error' 是事实。
            // 硬塞一个新状态值 'shrunk' 会同时污染两处：ledger 的 st 字段是自由字符串
            // （不报错，但看板 tone 只认 ok/nousage/其余=danger，于是它会显示成红色），
            // 以及将来任何按 status 枚举做统计的地方。改用 lastOvershootShrink 表达
            // 「被救了」这件事 —— 那里有 phase / 前后系数 / 裁掉条数，信息更全。
            status: aborted ? 'aborted' : !streamDone ? 'error' : mu ? 'ok' : 'nousage',
          })
        } catch {
          /* 账本写不进去不影响这一轮 */
        }
        if (broken) {
          try {
            deps.logger.warn(
              `[dsh-codearts-board] 空流故障 model=${model.id} chars=0 finishReason=${finishReason || 'none'} phase=${state.phase}`,
            )
          } catch {
            /* logger 不可用时不要掩盖原始异常 */
          }
        }
        // 关闭所有还开着的块，顺序按 index。
        const ordered = [...blocks.values()].sort((a, b) => a.index - b.index)
        for (const block of ordered) {
          if (block.type === 'text') {
            if (block.text.length > 0) yield { type: 'block-end', index: block.index, block: { type: 'text', text: block.text } }
          } else if (block.type === 'reasoning') {
            if (block.text.length > 0) yield { type: 'block-end', index: block.index, block: { type: 'reasoning', text: block.text } }
          } else if (block.type === 'tool-call') {
            const args = block.args.length > 0 ? block.args : '{}'
            // 两种必须丢弃的情况：
            //   · 参数不是合法 JSON 对象（被预算截断成半个 JSON）。宿主确实会在
            //     finish=max-tokens 时把这些块丢掉（BlockAssembler.assembled 的 kept 规则），
            //     但这道兜底不能只靠宿主：适配器是独立模块，别的消费方（自测、headless、
            //     以后接的其它入口）不一定有那条规则。而半个 JSON 一旦被当真，
            //     parseArguments() 会把它原样当字符串传给工具（app.asar 里就是
            //     `try JSON.parse catch return raw`），工具拿字符串当参数对象用，
            //     报错很难看懂。
            //   · 思考已经判成死循环（loopDetected）。这时候抠出来的工具参数即便是
            //     合法 JSON 也不可信 —— 它是在复读过程中拼出来的，含义不明。
            const usable = isUsableToolArgs(args) && !loopDetected
            if (!usable) {
              try {
                deps.logger.warn(
                  `[dsh-codearts-board] 丢弃工具调用 model=${model.id} name=${block.name || '(无名)'} ` +
                    `argsLen=${args.length} 原因=${loopDetected ? '思考死循环，参数不可信' : '参数不是合法 JSON'}` +
                    ` 末尾=${JSON.stringify(args.slice(-30))}`,
                )
              } catch {
                /* logger 不可用时不要打断流 */
              }
              broken = true
            } else {
              // id 必须非空：网关收到空 id 时会**自己给一个**「函数名:序号」当标签
              // （2026-11-28 那次 81001.400 里 "hindsight_search_pages:0" 就是这种形状），
              // 而工具结果回来带的是宿主记下的 id —— 两边对不上就是「无人回应」，
              // 整轮 400 且写进历史，之后每轮都 400。网关偶尔不给 id（delta 里没有），
              // 所以在这一步补一个，宿主的工具结果会沿用同一个，天然配对。
              const id = block.id.length > 0
                ? block.id
                : `call_${Date.now().toString(36)}_${block.index}`
              yield {
                type: 'block-end',
                index: block.index,
                block: { type: 'tool-call', id, name: block.name, arguments: args },
              }
            }
          }
        }
      }

      // 这一条流是因为「输入超窗、已就地裁小」而被主动放弃的：不要往下走
      // 「算 usage / 交 finish」那套（这一发根本没生成任何东西），
      // 直接 continue 外层 attempt 循环，用刚裁小的 body 重发。
      //
      // 位置必须在 finally **之后**：finally 里做了 release() / freeSlot(slot) /
      // 账本记录 / 关闭未关闭的块 —— 那些都必须执行过，否则名额泄漏、
      // 账本缺一条、宿主收到半个块。
      // 同时必须在 `const mapped = mapUsage(usage)` **之前**：这一发的 usage 是空的，
      // 走正常路径会 yield 一个 finish 出去，宿主会以为这一轮真的结束了。
      if (streamShrunk) {
        continue streamRetry
      }

      const mapped = mapUsage(usage)
      // 本轮思考/正文成本快照（2026-11-23 加）。
      //
      // 为什么要记：用户只会说「感觉 token 出得慢了」，但慢的原因至少有三种 ——
      //   ① 模型在思考（思考 token 算进 max_tokens、也照扣积分，屏幕上什么都看不到）
      //   ② 网关拥堵
      //   ③ 上下文太大，预处理慢
      // 不把数字摊开，就只能靠猜；而人一旦归错因，就会往错误的方向改配置
      // （比如去关思考，其实那轮是账户被别人占满）。
      //
      // 记的口径（与实测对得上，见 2026-11-23 的 mt=4000 那组对照）：
      //   reasoningChars  —— 思考字数，取自 reasoning 块累积长度
      //   textChars       —— 正文字数，就是 chars（不含思考）
      //   ttfcMs          —— 从发请求到**第一个正文字**的毫秒数。
      //                      这是「你等多久才看到东西」的真实值，不含思考之外的等待。
      //   totalMs         —— 整轮总耗时（含等待名额、连接、思考、正文）
      //   reasoningTokens —— 上游 usage 里的 completion_tokens_details.reasoning_tokens，
      //                      有就记（能直接证明思考收了钱），没有就 null，不猜。
      //
      // 为什么记 reasoningChars 而不是只记 tokens：上游的 reasoning_tokens 字段
      // 不是每次都给（实测多数时候没有），而 block.text.length 我们一定有。
      // 字与 token 不是 1:1，但做「有没有异常思考」的判断够用（1151 字那种一眼就能看出来）。
      try {
        const reasoningBlock = blocks.get('reasoning')
        const reasoningChars = reasoningBlock && typeof reasoningBlock.text === 'string'
          ? reasoningBlock.text.length
          : 0
        const rt = usage && usage.completion_tokens_details && typeof usage.completion_tokens_details.reasoning_tokens === 'number'
          ? usage.completion_tokens_details.reasoning_tokens
          : null
        const ttfcMs = firstContentAt > 0 ? firstContentAt - requestStartedAt : null
        const totalMs = Date.now() - requestStartedAt
        inputBudgetStats.lastTurn = {
          at: Date.now(),
          model: model.id,
          reasoningChars,
          textChars: chars,
          // 思考被死循环止损时，后面那些增量没有计入 block.text —— 单独标出来，
          // 否则用户会看到「思考 5000 字但止损了」，以为数字不准。
          reasoningLoopDetected: loopDetected,
          reasoningLoopChars: loopDetected ? reasoningLoopChars : 0,
          ttfcMs,
          totalMs,
          reasoningTokens: rt,
          completionTokens: mapped && typeof mapped.outputTokens === 'number' ? mapped.outputTokens : null,
          // 思考占输出的比例：>1 就是「想得比说得多」，是最该被看见的那个数。
          // 用 token 算（有的话）而不是字数，两者混用会失真。
          //
          // 2026-11-23 修一处语义错误：思考 **0 字时这里必须记 0，不能记 null**。
          // null 的语义是「没采到」，0 的语义是「确认没思考」—— 这两件事对排查
          // 完全不同：实测有一轮「思考 0 字、正文 46 字、但等正文 17.4s」，
          // 如果占比记成 null，面板上就看不出「慢跟思考无关」，
          // 用户会继续往「关思考」上找答案，而那条路对这一轮无效。
          reasoningShare: 0,
        }
        const outTok = inputBudgetStats.lastTurn.completionTokens
        if (rt !== null && typeof outTok === 'number' && outTok > 0) {
          inputBudgetStats.lastTurn.reasoningShare = Math.round((rt / outTok) * 1000) / 1000
        } else if (reasoningChars > 0) {
          // 没有 reasoning_tokens 时退回字数比例：思考字 / (思考字+正文字)。
          // 分母用字而不是 token，标注清楚是粗估，不冒充精确值。
          const denom = reasoningChars + chars
          inputBudgetStats.lastTurn.reasoningShare = denom > 0 ? Math.round((reasoningChars / denom) * 1000) / 1000 : 0
        }
        // 「慢了但没在思考」单独标出来（2026-11-23 加）。
        //
        // 这是实测撞上的真实形态：思考 0 字、正文 46 字、等正文 17.4s。
        // 那 17.4 秒既不是思考、也不是生成 —— 只可能是排队/预处理/网关。
        // 判据：一个字都没思考，却等了 5 秒以上才见到正文。
        // 阈值定 5 秒：实测正常轮 1.4–2.4 秒，17.4 秒是明显异常；
        // 定太松（比如 3 秒）会把正常的慢轮也算进来，人就麻木了。
        inputBudgetStats.lastTurn.slowWithoutThinking =
          reasoningChars === 0 && typeof ttfcMs === 'number' && ttfcMs >= 5000
      } catch {
        // 采集失败不能影响这一轮的交付 —— 它只是观测。
      }
      // 自校准采样（2026-11-19）：把**本次实际发出去的那份 payload 的估算值**
      // 和**上游回传的真实 prompt token** 记在一起。这是唯一可比的配对 ——
      // 从 session 日志重放做不到这件事（日志里有未发送的消息，重构出来对不上）。
      // 目的是让「系数准不准」有证据，而不是靠推理。
      //
      // 口径：mapUsage 里 inputTokens 是**未命中缓存**的部分（disjoint），
      // 所以真实 prompt 总量 = inputTokens + cacheReadTokens。
      const actualPromptTokens = mapped ? (mapped.inputTokens || 0) + (mapped.cacheReadTokens || 0) : 0
      if (actualPromptTokens > 0) {
        const est = Math.ceil(estimatedSentTokens || 0)
        inputBudgetStats.samples.push({ at: Date.now(), model: model.id, estimated: est, actual: actualPromptTokens })
        if (inputBudgetStats.samples.length > INPUT_SAMPLE_CAP) inputBudgetStats.samples.shift()
        if (est > 0) {
          const ratio = actualPromptTokens / est
          inputBudgetStats.lastRatio = ratio
          if (ratio > inputBudgetStats.worstRatio) inputBudgetStats.worstRatio = ratio
          // 衰减（2026-12-09）：缓冲满且最大值已明显低于当前 worstRatio 时，
          // 把它拉回「缓冲最大值 ×1.05」。理由与代价见 decayWorstRatio 的注释。
          // 放在抬升之后跑：同一条样本既可能抬高也可能触发衰减，先抬后衰
          // 保证「这一条更坏」不会被自己的衰减抹掉（bufferMax 含这一条）。
          const decay = decayWorstRatio(
            inputBudgetStats.worstRatio,
            inputBudgetStats.samples,
            INPUT_SAMPLE_CAP,
            inputBudgetStats.provenFloor,
          )
          if (decay.decayed) {
            inputBudgetStats.decays = (inputBudgetStats.decays || 0) + 1
            inputBudgetStats.lastDecay = {
              at: Date.now(),
              model: model.id,
              from: inputBudgetStats.worstRatio,
              to: decay.next,
              bufferMax: decay.bufferMax,
              samples: inputBudgetStats.samples.length,
            }
            inputBudgetStats.worstRatio = decay.next
          }
        }
      }
      if (mapped) yield { type: 'usage', usage: mapped }
      // 思考死循环命中时，finish 必须报 max-tokens 而不是 stop ——
      // 否则宿主会把「思考复读到预算耗尽、正文可能不完整」当成正常说完。
      // 优先级高于 tool_calls：循环里抠出来的工具参数不可信。
      // 2026-10-28 加，判据见 detectTailRepeats 的注释。
      const finish = loopDetected
        ? { kind: 'max-tokens' }
        : mapFinishReason(finishReason, sawToolCall)
      yield { type: 'finish', reason: finish }
      void model
      void reasoningLoopChars
      // 这一轮真的交付完了，退出外层重试环（它只为「流内超窗→裁小→重发」存在）。
      // 位置在 finish 之后：宿主收到 finish 就已经把这一轮视作结束，
      // 重发只能发生在这之前。
      break streamRetry
      }
    },
    // 闸门的账（2026-12-06 第三轮）：/models 路由原样报给看板。
    gateStats: snapshotGateStats,
  }
}

export const forTest = {
  signRequest,
  isConnectPhaseFailure,
  pickAccountIndex,
  akKeyOf,
  pruneCreditCache,
  parseCreditsForAdapter,
  creditCache,
  CREDIT_TTL_MS,
  sessionIdFor,
  projectMessages,
  projectTools,
  stripImagesFromBody,
  capProjectedMessages,
  capMessagesByTokenBudget,
  dropUnansweredToolCalls,
  repairEmptyContents,
  sentMessageCount,
  inputBudgetTokens,
  contextWindowOf,
  isInputTokenLimitError,
  INPUT_LIMIT_TOKENS,
  MODEL_INPUT_LIMITS,
  inputLimitFor,
  gateLimitFor,
  gateLimitInfoFor,
  DECLARED_CONTEXT_TRUSTED,
  DECLARED_CONTEXT_REFUTED,
  AUTO_DOWNGRADE_MODEL,
  ADAPTER_BUILD_STAMP,
  CJK_TOKENS_PER_CHAR,
  ASCII_TOKENS_PER_CHAR,
  INPUT_HEADROOM_RATIO,
  INPUT_ESTIMATE_FLOOR,
  INPUT_ESTIMATE_CAP,
  inputEstimateScale,
  // 体积分段与超窗收缩（2026-12-07 加，P1/P0）：离线自检要能单独验这两个算式，
  // 不必真发请求。口径说明见各自函数上方的注释。
  inputEstimateScaleForVolume,
  inputRatioBandOf,
  inputRatioBandStats,
  INPUT_RATIO_BANDS,
  INPUT_BAND_MIN_SAMPLES,
  gateProjectedByVolume,
  planOvershootShrink,
  OVERSHOOT_SHRINK_STEP,
  OVERSHOOT_SAFETY,
  judgeRestoredRatio,
  decayWorstRatio,
  estimateSideBudget,
  resolveGateBudget,
  messageCostTokens,
  imageCostTokens,
  IMAGE_TOKENS_EACH,
  estimateTokensOfText,
  estimateTokensOfJson,
  GATEWAY_MAX_MESSAGES,
  MAX_MAX_TOKENS,
  THINKING_MIN_MAX_TOKENS,
  mapUsage,
  mapFinishReason,
  readSse,
  VERIFIED_MODELS,
  llmError,
  codeOfStreamError,
  codeOfHttpStatus,
  codeOfHttpError,
  isCreditExhaustedError,
  markCreditExhausted,
  RETRYABLE_CODES,
  acquireStreamSlot,
  pruneStreamSlots,
  streamSlots,
  STREAM_SLOT_LIMIT,
  STREAM_SLOT_TTL_MS,
  CONCURRENCY_RETRY_WAIT_MS,
  CONCURRENCY_RETRIES,
  sleepFor,
  snapshotGateStats,
  gateTune,
  STREAM_GATE_MAX_WAIT_MS,
  // 图片投影（2026-10-22 接视觉模型）：离线自检用，见 _codearts_probe/visioncheck.mjs
  resolveImageContents,
  imageRequestTargetOf,
  VISION_MODELS,
  IMAGE_REQUEST_MAX_BYTES,
  IMAGE_REQUEST_MAX_EDGE,
  // 模型开关（2026-10-27）：给 /models 路由和离线自检用
  loadModelsToggle,
  activeModels,
  AVAILABLE_BUT_HIDDEN,
  fetchCatalogWithCredential,
  fetchActiveCatalog,
  invalidateCatalogCaches,
  // 分时段价（2026-11-22）：离线自检直接喂时间点验「现在打几折」
  pickTimeSlot,
  effectivePrice,
  // 自适应 TTFT 超时 + 按账号 TTFT 统计
  recordTtft,
  adaptiveConnectTimeoutMs,
  accountTtftAvg,
  _resetTtftHistory,
}
