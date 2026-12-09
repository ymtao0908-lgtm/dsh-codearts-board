// 走 node:https 的最小 fetch 替身。
//
// 为什么不用全局 fetch：宿主里跑着 billion-context（bili），它会接管
// `globalThis.fetch` 来做上下文压缩。bili 对「请求体被签名覆盖」的请求
// （我们的 SDK-HMAC-SHA256 就是这种）只有两种处置——要么拿到 codearts
// 凭据自己重签，要么直接 403 拒发。它没有 codearts 凭据，于是对我们
// 一律拒绝转发，报 signed_request_requires_resign。
//
// bili 的拦截点是 `globalThis.fetch`（见 dist/agent/dsh-native.js 的
// install()），node:https 这条底层路径它碰不到，网关也照收我们的签名。
// 所以这里绕开全局 fetch，用一个够用的小替身：
//   - 返回 { ok, status, statusText, headers, text(), json(), body.getReader() }
//   - 只实现我们实际用到的 GET/POST + JSON body + SSE 流式读
//   - 支持 AbortSignal（超时与用户取消都靠它）
//
// 不引第三方库、不依赖 undici，避免 profile 解析不到包。

import { request, Agent } from 'node:https'
import { Resolver, lookup as systemLookup } from 'node:dns'
import { createGunzip, createInflate, createBrotliDecompress } from 'node:zlib'
import { writeFile, mkdir } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

// ── DNS 兜底 ────────────────────────────────────────────────────────
//
// 2026-11-30 09:26–09:35 实测过一次：`getaddrinfo ENOTFOUND` 连续 370 条，
// `.com` 与 `.cn` **两个域名同时**失败，45 秒后又自己好了。同一台机器上
// 现在（12-01）连续 201 次、并发 60 次解析全绿，所以那不是「DNS 不通」。
//
// 判据在这里：把 DNS 指到一个不可达地址（192.0.2.1）时，node 报的是
// **ETIMEOUT**；而现场报的是 **ENOTFOUND**。ENOTFOUND 的含义是「DNS
// 服务器可达，但它明确回了空/NXDOMAIN」。也就是说当时本地那条解析链路
// （系统 DNS = 10.179.240.65，走 ClashMi）在节点切换/订阅重载的窗口里
// 回了空记录。
//
// 这种故障换域救不了——两个域名背后是同一个本地解析器。唯一有效的解法
// 是绕开它：直连公共 DNS 重查一次，把 IP 直接交给 https 请求。
//
// 只在**系统解析失败之后**才走这条路，正常路径一次多余的查询都不发。

const FALLBACK_DNS_SERVERS = ['223.5.5.5', '119.29.29.29', '1.1.1.1']

// 系统解析器坏掉时，一轮请求里会有几十次并发，每次都去问公共 DNS 太浪费。
// 缓存命中过的结果 10 分钟：2026-12-03 22:35 那次 ENOTFOUND 是系统解析器的
// 瞬时抖动（数十秒后自愈，期间 nslookup/Node 直查全通），30 秒的窗口扛不住
// 一轮 60 秒轮询 + 一轮聊天请求分摊在窗口两侧的情况。10 分钟仍在 WAF 换 IP
// 的安全余量内（华为云 WAF VIP 很少换；真换了也就是兜底路径连旧 IP 报
// ECONNRESET，那属于连接层错误、会走 adapter 的换域逻辑，不会卡解析）。
const FALLBACK_CACHE_TTL_MS = 10 * 60 * 1000

// [2026-12-04] 过期宽限窗（stale-while-revalidate，cacheable-lookup 同款）：
// 条目过了 TTL 先照常返回旧地址，同时后台重查一次；过了宽限窗才算真 miss。
// TTL 到期的瞬间不再产生一波同步 miss，续期在后台悄悄完成。
const FALLBACK_CACHE_GRACE_MS = 3 * 60 * 1000

// [2026-12-04] 负缓存：系统 + 公共 DNS 都查空之后，10 秒内记住「这个域名现在是空的」。
// 11-30 那种故障一轮请求几十次并发，没有负缓存时每一次都要把
// 「系统失败 → 两批公共 DNS → 500ms → 再两批」完整走一遍，公网查询被放大几十倍。
// 负缓存只挡重复查询：第一发永远走完整路径，10 秒一过下一次请求自动重新真查
// （相当于自带恢复探针），错误形状不变——adapter 拿到的还是原始 ENOTFOUND。
const FALLBACK_NEG_TTL_MS = 10 * 1000

// ── DNS 缓存持久化 ────────────────────────────────────────────────
//
// 插件重启后 fallbackCache 全空，头一批请求每次都要重新查公共 DNS。
// 把缓存落到磁盘，启动时加载回来——量很小（最多 64 条），冷启动秒回。
// 写入用 500ms debounce，避免密集写盘。
//
// 路径：${__dirname}/../.data/dns-cache.json
// 由 DNS_CACHE_FILE 环境变量可覆盖（测试设空串 = 内存模式，不落盘）。

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
let dnsCacheFileOverride = null
const DEFAULT_CACHE_FILE = process.env.DNS_CACHE_FILE === ''
  ? null
  : (process.env.DNS_CACHE_FILE || join(__dirname, '..', '.data', 'dns-cache.json'))
function getCacheFile() { return dnsCacheFileOverride !== null ? dnsCacheFileOverride : DEFAULT_CACHE_FILE }

function loadFallbackCache() {
  const file = getCacheFile()
  if (!file || !existsSync(file)) return new Map()
  try {
    const raw = readFileSync(file, 'utf8')
    const entries = JSON.parse(raw)
    const now = Date.now()
    const TTL = 10 * 60 * 1000
    const map = new Map()
    for (const [hostname, entry] of entries) {
      if (!entry || typeof entry.at !== 'number') continue
      if (now - entry.at > TTL) continue
      if (!Array.isArray(entry.addresses)) continue
      map.set(hostname, entry)
    }
    return map
  } catch {
    return new Map()
  }
}

const fallbackCache = loadFallbackCache()

let persistTimer = null
function schedulePersist() {
  if (!getCacheFile()) return
  if (persistTimer) return
  persistTimer = setTimeout(() => {
    persistTimer = null
    const file = getCacheFile()
    if (!file) return
    const entries = [...fallbackCache.entries()]
    const dir = dirname(file)
    mkdir(dir, { recursive: true })
      .then(() => writeFile(file, JSON.stringify(entries), 'utf8'))
      .catch(() => {})
  }, 500)
  if (typeof persistTimer.unref === 'function') persistTimer.unref()
}

function flushPersist() {
  // 强制立刻落盘：清掉 debounce timer，同步触发一次写入。
  // 切换缓存路径前调用，确保旧路径的更改不丢。
  if (persistTimer) {
    clearTimeout(persistTimer)
    persistTimer = null
  }
  const file = getCacheFile()
  if (!file) return
  const entries = [...fallbackCache.entries()]
  // 同步建目录 + 写（只在 setCacheFile 这种边界操作调用，量小，不怕阻塞）
  try {
    const { mkdirSync, writeFileSync } = require('node:fs')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(entries), 'utf8')
  } catch {}
}
const negativeCache = new Map()

// [2026-12-04 晚] keep-alive 连接池：一次 TLS 握手复用多次请求。
// 这插件的流量形状是一轮 60 秒轮询 + 偶发聊天请求，同域名高频小请求，
// 之前每发一次都裸建 TCP+TLS（约多付 1-2 个 RTT），这是整个文件里最后
// 一处没做的常规优化（cacheable-lookup 管解析、agent 管连接，正好互补）。
// maxSockets 与 adapter 的并发节流不冲突——每个 socket 仍是一次串行请求。
//
// [2026-12-08] 空闲 socket 上限改用「free 事件 + 显式定时器」实现，不再用
// freeSocketTimeout —— 那是 agentkeepalive 这个第三方包的私有选项，**Node 内置的
// https.Agent 根本不读它**（本机实测：Agent({keepAlive:true, freeSocketTimeout:1000})
// 空闲 1.5s 后 freeSockets 仍是 1，socket 没被销毁；换成 timeout:1000 才会销毁）。
// 也就是说原代码那句「120s 没复用就销毁」从来没生效过，实际空闲上限是 timeout
// 300s。而网关只回 `connection: keep-alive`、**不回 `Keep-Alive: timeout=N` 头**
// （2026-12-08 实测 401 响应头里没有它），所以 Node 拿不到服务端建议超时，
// 空闲连接会一直留到 300s —— 华为 WAF（HWWAFSESID）那边早把更早空闲的连接关了，
// 复用时就是 ECONNRESET。下面用 free 事件给「空闲」计时，复用时清掉，把空闲上限
// 压到 FREE_IDLE_TIMEOUT_MS，落在网关真实的空闲回收窗之内。
const FREE_IDLE_TIMEOUT_MS = 60_000
const freeSocketIdleTimers = new WeakMap()
function disarmFreeIdle(socket) {
  const t = freeSocketIdleTimers.get(socket)
  if (t) {
    clearTimeout(t)
    freeSocketIdleTimers.delete(socket)
  }
}
// 这个 socket 此刻还在 agent 的空闲池里吗？
//
// 为什么要问这一句（2026-12-09，来自 agentkeepalive #57/#23 的真实竞态）：
// 计时器到点与你「正在复用这个 socket 发请求」可能只差一个 tick ——
// agent 把它从 freeSockets 拿走、到 req 触发 'socket' 事件之间，定时器有机会先跑。
// 那时如果无脑 destroy，就会把**正在用的连接**从底下抽掉，请求中途 ECONNRESET。
// 上游两个 issue 就是这个形态（「socket 在 flight 中被 agent 销毁」）。
// 判据用「还在不在池里」而不是加自定义 inUse 标志：池的增删由 agent 自己做，
// 我们自己维护的标志必然与它漂移。
function isSocketIdleInPool(socket) {
  try {
    // [2026-12-09] 用 Object.values 展平遍历，别用 Object.keys 拼名字：
    // Agent 的 freeSockets 在 'lifo' 调度下是按「主机:端口」命名的对象，
    // 名字形态随实现变；按值遍历不依赖键名拼法。
    for (const list of Object.values(httpsAgent.freeSockets)) {
      if (Array.isArray(list) && list.includes(socket)) return true
    }
  } catch {
    /* 池结构拿不到就当不在（宁可少关一条，也不误杀在用的连接） */
  }
  return false
}
function armFreeIdle(socket) {
  disarmFreeIdle(socket)
  const t = setTimeout(() => {
    freeSocketIdleTimers.delete(socket)
    if (!socket || socket.destroyed || socket.writable === false) return
    // 为什么这条检查就够（2026-12-09 实测依据，别删也别改顺序）：
    //   ① 「是否还在池里」是**同步**查、查完**同步** destroy，中间没有任何 await /
    //      回调 / tick —— JS 单线程，这个窗口里不可能有请求从池里把它 pop 走。
    //      所以「检查通过却销毁了在用连接」在结构上不可能发生。
    //   ② 反面也试过、**证明无效**：本机实测对可写的空闲 socket 调
    //      `socket.emit('agentRemove')` 之后，它仍在 agent.freeSockets 里 ——
    //      Node 的 removeSocket 只在 `!s.writable` 时才清理空闲池
    //      （node/lib/_http_agent.js: `if (!s.writable) sets.push(this.freeSockets)`）。
    //      所以别指望 agentRemove 帮你「先摘池再销毁」，它摘不掉可写 socket。
    //   ③ 因此这里只做一件事：确认它确实还在池里、且可写未销毁，然后立刻销毁。
    if (!isSocketIdleInPool(socket)) return
    try {
      socket.destroy()
    } catch {
      /* 已关就别管 */
    }
  }, FREE_IDLE_TIMEOUT_MS)
  if (typeof t.unref === 'function') t.unref()
  freeSocketIdleTimers.set(socket, t)
}

const httpsAgent = new Agent({
  keepAlive: true,
  // TCP keepalive 探测间隔：30s 发一次探测包确认连接还活着。
  // 注意这是探测间隔，不是空闲超时。空闲超时见下方 free 事件里的显式定时器。
  keepAliveMsecs: 30_000,
  // [2026-12-08] 注：这里**不要**再写 freeSocketTimeout —— core Agent 不认，写了等于没写。
  // 空闲上限由 FREE_IDLE_TIMEOUT_MS + agent 'free' 事件实现（见本段开头的说明）。
  // 2026-12-06 改：闸门从 6 抬到 12（实测同 session 并发 14 全通），这里跟着抬到 24，
  // 否则 12 条流 + 少量非流请求会把 socket 池占满、后来的请求在池里排队，看起来像闸门又满了。
  maxSockets: 24,
  // socket 级超时兜底：默认 0 = 永不超时，挂死了靠上层 AbortController 杀。
  // 这里设个 300s 兜底，防止上层超时逻辑漏网时连接无限挂着占坑。
  // 注意这是**活跃** socket 的兜底，不是空闲上限；空闲上限是 FREE_IDLE_TIMEOUT_MS。
  timeout: 300_000,
  // 2026-12-06 第二轮：空闲池 10 → 24，与上面的 maxSockets: 24 对齐。
  // 原来留 10 条是因为闸门只有 6 个名额；闸门抬到 12（长流还可能超过）之后，
  // 空闲池比活跃池小一半，突发请求会反复建连 + TLS 握手，白白多付 1-2 个 RTT。
  // 多账号并发时都打到同一个 origin，空闲连接多一点，突发请求复用率更高。
  // 每条空闲 HTTPS 连接约占 10-20KB 内存，24 条最多约 0.5MB，可以忽略。
  maxFreeSockets: 24,
  // [2026-12-04 第 15 轮] Happy Eyeballs（RFC 6555）：IPv4/IPv6 同时尝试，
  // 先用连得上的那个。双栈环境下某一协议栈抽风时能省几百 ms 到几秒。
  // Node 18+ 原生支持，默认 250ms 首跳延迟。
  autoSelectFamily: true,
  autoSelectFamilyAttemptTimeout: 250,
  // noDelay: true（Node https.Agent 默认值）——TCP_NODELAY，禁用 Nagle 算法。
  // 小请求场景下省一个 RTT 的延迟，对聊天首字节时间很重要。
  // 这里不写出来，用默认值就行；改了会在 agent.options.noDelay 里看到。
  //
  // [2026-12-07] 关掉 TLS 会话复用（maxCachedSessions: 0）。
  // 现场：20:44 那次一轮里连吃三次失败，最后一次是
  //   ~~~~:error:1000042e:SSL routines:OPENSSL_internal:TLSV1_ALERT_PROTOCOL_VERSION:
  //   ...boring ssl...tls_record.cc:491:SSL alert number 70
  // alert 70 是**对端**说「这个协议版本我不认」。同一台机器、同一分钟里另外两个
  // 域握手都正常（TLSv1.3），所以不是我们这边协议太老 —— 剩下的高概率成因是
  // 连接池里复用了旧的 TLS session ticket（服务端换了那台机器/那套配置，票据失效
  // 又不肯降级重协商，就回 alert 70）。
  // maxCachedSessions: 0 = 每条新连接都走完整握手，不再发 ticket。代价是每次
  // 建连多几百字节和多一个 RTT 的 CPU 开销（不是网络往返：握手本来就要一次），
  // 换来的是「旧票据把新连接一起带走」这条故障尾巴彻底消失。
  maxCachedSessions: 0,
})
// 空闲 socket 计时：进空闲池就开始计时，被复用/新请求占用时清掉（见 FREE_IDLE_TIMEOUT_MS 段）。
httpsAgent.on('free', armFreeIdle)
// [2026-12-04] single-flight：同域名的并发解析共享同一次公共 DNS 查询
//（cacheable-lookup 同款），settle 后删掉。key 是 hostname。
const pendingResolve = new Map()
// [2026-12-04] 后台续期去重：同一域名的在途续期只发一次。
const pendingRefresh = new Map()
// [2026-12-04] 地址轮转游标：WAF VIP 常不止一个，老死磕第一个会把
// 「第一个 IP 短暂失联」放大成全线失败。每发一次单地址请求推进一格。
const rotationCursor = new Map()

// [2026-12-04] 防线计数器：兜底有没有在工作看数字，不看感觉。
// GET /dns 路由（index.js）把它们原样吐出去。
export const dnsCounters = {
  systemOk: 0, // 系统解析直接成功
  systemFailRetryable: 0, // 系统解析失败且属于可重查错误（ENOTFOUND/EAI_AGAIN/ENODATA）
  systemFailOther: 0, // 系统解析失败但不值得重查（ETIMEOUT 等），原样交回
  systemRetriedOk: 0, // 系统解析第一次失败、重查一次后成功（路由器 DNS 瞬时抽风）
  fallbackQueries: 0, // 真正发出的公共 DNS 批次（去重/负缓存之后）
  fallbackWins: 0, // 公共 DNS 查到地址的次数
  cacheHits: 0, // 兜底缓存命中
  staleServed: 0, // 其中过期宽限内照常返回的旧地址次数
  bgRefreshOk: 0, // 后台续期成功
  bgRefreshFail: 0, // 后台续期失败（旧地址继续服役）
  negativeHits: 0, // 负缓存命中（快速失败）
  retriedAfterBackoff: 0, // 500ms 退避重查后成功
  originalErrors: 0, // 退避重查后仍空、最终交回原始解析错误的次数
  connTotalRequests: 0, // 总请求数（每个请求过一次 socket 事件就 +1）
  connReused: 0, // 其中复用空闲连接的次数
  connNew: 0, // 其中新建连接的次数
  connReset: 0, // 连接被重置（ECONNRESET）次数
  connDnsErrors: 0, // DNS 解析失败（建连阶段）
  connTcpErrors: 0, // TCP 连接失败（ECONNREFUSED / ENETUNREACH / EHOSTUNREACH 等）
  connTlsErrors: 0, // TLS 握手失败（CERT / HANDSHAKE / DEPTH 等）
  connTimeoutErrors: 0, // 连接超时（ETIMEDOUT / ECONNABORTED 等）
  connOtherErrors: 0, // 其他连接错误
  connFailRetried: 0, // 连接失败自动重试次数（同域重试，成功失败都算）
  connRetrySuccess: 0, // 同域重试成功次数（最终拿到响应）
  connRetryFail: 0, // 同域重试仍失败次数（换域了）
}

// 哪些错值得重查。ENOTFOUND / EAI_AGAIN 是解析层明确说「没查到」，
// 重查有意义；ETIMEOUT 等是链路本身不通，换个 DNS 也一样不通，别白等。
const RESOLVE_RETRY_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ENODATA'])

// 系统解析器。正常指向 node:dns 的 lookup；测试里换成「必定 ENOTFOUND」的桩，
// 才能在没有真坏掉的 DNS 的前提下验证兜底这条路走得通。
let systemLookupRef = systemLookup

function isNegativeCached(hostname) {
  const neg = negativeCache.get(hostname)
  if (!neg) return false
  if (Date.now() - neg.at > FALLBACK_NEG_TTL_MS) {
    negativeCache.delete(hostname)
    return false
  }
  // 滑动窗口：持续故障期间保持快速失败；只要停 10 秒，下一次请求就会重新真查。
  neg.at = Date.now()
  return true
}

function cachedFallback(hostname) {
  const hit = fallbackCache.get(hostname)
  if (!hit) return null
  const age = Date.now() - hit.at
  if (age > FALLBACK_CACHE_TTL_MS) {
    // 过了宽限窗才算真 miss。
    if (age > FALLBACK_CACHE_TTL_MS + FALLBACK_CACHE_GRACE_MS) {
      fallbackCache.delete(hostname)
      return null
    }
    // 宽限内：旧地址照常服役，同时后台续期一次（在途去重）。
    dnsCounters.staleServed++
    refreshFallbackInBackground(hostname)
  }
  dnsCounters.cacheHits++
  return hit.addresses
}

// [2026-12-04] 后台续期：不挡当前请求，只在缓存条目变陈时悄悄把地址换新。
// 续期失败不清条目——旧地址总比没有强，把时间戳拨回「刚过期」让宽限窗重新计时，
// 否则宽限窗内每个请求都会重新触发一次注定失败的续期。
function refreshFallbackInBackground(hostname) {
  if (pendingRefresh.has(hostname)) return
  const task = (async () => {
    try {
      for (const servers of [FALLBACK_DNS_SERVERS.slice(0, 2), FALLBACK_DNS_SERVERS.slice(2)]) {
        const addresses = await resolveVia(servers, hostname)
        if (addresses) {
          rememberFallback(hostname, addresses)
          dnsCounters.bgRefreshOk++
          return
        }
      }
      dnsCounters.bgRefreshFail++
      const hit = fallbackCache.get(hostname)
      if (hit) hit.at = Date.now() - FALLBACK_CACHE_TTL_MS
    } catch {
      dnsCounters.bgRefreshFail++
    } finally {
      pendingRefresh.delete(hostname)
    }
  })()
  pendingRefresh.set(hostname, task)
}

function rememberFallback(hostname, addresses) {
  fallbackCache.set(hostname, { at: Date.now(), addresses })
  schedulePersist()
  // 别让它无限长：这个表最多几十个域名，但清一下更稳。
  if (fallbackCache.size > 64) {
    const oldest = [...fallbackCache.entries()].sort((a, b) => a[1].at - b[1].at)[0]
    if (oldest) {
      fallbackCache.delete(oldest[0])
      schedulePersist()
    }
  }
}

// [2026-12-04] 轮转：多地址时每次单地址请求取下一个（round-robin）。
// all:true 形状不轮转——node 拿到整组地址自己做连接级尝试。
function pickAddress(hostname, addresses) {
  if (!addresses || addresses.length === 0) return null
  if (addresses.length === 1) return addresses[0]
  const next = (rotationCursor.get(hostname) || 0) % addresses.length
  rotationCursor.set(hostname, next + 1)
  return addresses[next]
}

// 问一个公共 DNS。用 Resolver 而不是 lookup，才能指定 servers。
function resolveVia(servers, hostname) {
  return new Promise((resolve) => {
    const resolver = new Resolver({ timeout: 3000, tries: 2 })
    try {
      resolver.setServers(servers)
    } catch {
      resolve(null)
      return
    }
    resolver.resolve4(hostname, (error, addresses) => {
      if (error || !addresses || addresses.length === 0) {
        resolve(null)
        return
      }
      resolve(addresses.map((address) => ({ address, family: 4 })))
    })
  })
}

/**
 * DNS 预解析：插件启动时主动查一次主域名，把结果塞进缓存。
 * 第一个真实请求直接命中，省一次 DNS（实测约 30ms）。
 * 不抛错——预解析失败不影响正常流程，就当没预热。
 * @param {string} hostname
 */
export function prewarmDns(hostname) {
  if (!hostname) return
  // 已经有新鲜缓存了就别重复查
  const cached = fallbackCache.get(hostname)
  if (cached && Date.now() - cached.at < FALLBACK_CACHE_TTL_MS * 0.9) return
  // 异步发，不阻塞调用方
  resolveWithFallback(hostname).catch(() => {})
}

// DNS 缓存定期续期：每隔一段时间把缓存里快过期的条目刷新一遍。
//
// 为什么要做：缓存 TTL 10min，用户长时间不发请求后缓存就过期了，
// 下一次请求得等公共 DNS 查询（几十 ms）。定期续期能保证缓存随时是热的，
// 配合连接保活一起，把「冷启动首字」降到最低。
//
// 间隔 8 分钟，只刷新剩余寿命 < 2 分钟的条目，确保永远不会过期。
const DNS_REFILL_INTERVAL_MS = 8 * 60 * 1000
let dnsRefillTimer = null
export function startDnsRefill() {
  if (dnsRefillTimer) return
  dnsRefillTimer = setInterval(() => {
    try {
      const now = Date.now()
      const hostnames = []
      for (const [hostname, entry] of fallbackCache.entries()) {
        if (now - entry.at > FALLBACK_CACHE_TTL_MS - 2 * 60 * 1000) {
          hostnames.push(hostname)
        }
      }
      if (hostnames.length === 0) return
      for (const hostname of hostnames) {
        resolveWithFallback(hostname).catch(() => {})
      }
    } catch {
      // 续期失败不影响主流程
    }
  }, DNS_REFILL_INTERVAL_MS)
  if (typeof dnsRefillTimer.unref === 'function') dnsRefillTimer.unref()
}

async function resolveWithFallback(hostname, { skipNegativeCheck = false } = {}) {
  const cached = cachedFallback(hostname)
  if (cached) return cached
  if (!skipNegativeCheck && isNegativeCached(hostname)) return null

  // single-flight：并发请求共享同一次查询，别让几十路并发各打一轮公共 DNS。
  const inflight = pendingResolve.get(hostname)
  if (inflight) return inflight

  const task = (async () => {
    for (const servers of [FALLBACK_DNS_SERVERS.slice(0, 2), FALLBACK_DNS_SERVERS.slice(2)]) {
      dnsCounters.fallbackQueries++
      const addresses = await resolveVia(servers, hostname)
      if (addresses) {
        rememberFallback(hostname, addresses)
        dnsCounters.fallbackWins++
        return addresses
      }
    }
    return null
  })()
  pendingResolve.set(hostname, task)
  try {
    return await task
  } finally {
    pendingResolve.delete(hostname)
  }
}

/**
 * 给 https.request 用的 lookup。
 *
 * node 会以两种形状调它：
 *   lookup(host, {family, hints}, cb)        → cb(err, address, family)
 *   lookup(host, {family, hints, all: true}, cb) → cb(err, [{address, family}])
 * 两种都要支持，否则 node 内部会抛 ERR_INVALID_IP_ADDRESS。
 */
function lookupWithDnsFallback(hostname, options, callback) {
  const wantsAll = options && options.all === true

  const done = (error, addresses) => {
    if (error || !addresses || addresses.length === 0) {
      callback(error || Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' }))
      return
    }
    if (wantsAll) callback(null, addresses)
    else {
      // [2026-12-04] 兜底来的多地址做轮转；系统成功路径不走这里。
      const picked = addresses.length > 1 ? pickAddress(hostname, addresses) : addresses[0]
      callback(null, picked.address, picked.family)
    }
  }

  systemLookupRef(hostname, options, (error, address, family) => {
    if (!error) {
      dnsCounters.systemOk++
      // 系统解析成功：原样交回去。all:true 时 node 自己已把结果拍成数组。
      if (wantsAll) callback(null, address)
      else callback(null, address, family)
      return
    }

    if (!RESOLVE_RETRY_CODES.has(error.code)) {
      dnsCounters.systemFailOther++
      callback(error)
      return
    }
    dnsCounters.systemFailRetryable++

    // [2026-12-04] 先对 system 自己重查一次。
    // 11-30 的故障是「系统 DNS 整段回空」，但更常见的形状是路由器 DNS
    // 瞬时抽风——再发一次同样的查询就回来了。这种场景直接重查 system
    // 比切公共 DNS 快得多（省一次公共 DNS RTT + 跨网延迟），也避免把
    // 没必要的流量打到公共 DNS 上。只重试一次，真故障立刻交 fallback。
    systemLookupRef(hostname, options, (retryError, retryAddress, retryFamily) => {
      if (!retryError) {
        dnsCounters.systemRetriedOk++
        if (wantsAll) callback(null, retryAddress)
        else callback(null, retryAddress, retryFamily)
        return
      }
      // 重查仍失败：走公共 DNS 兜底。
      // 系统解析说「没这条记录」——这正是 11-30 那种故障的形状。
      resolveWithFallback(hostname)
      .then((addresses) => {
        if (!addresses) {
          // 负缓存：刚真查过全空，10 秒内的重复失败直接快速失败，
          // 不再重复「两批公共 DNS + 退避」的完整流程。
          if (isNegativeCached(hostname)) {
            dnsCounters.negativeHits++
            callback(error)
            return
          }
          // [2026-12-03] 兜底也空：先别急着认输。22:35 那次 ENOTFOUND 是
          // 系统解析器和公共 DNS **同时**抖了一下（数十秒自愈，期间三路
          // 直查全通）。两路都空的形状有两种：域名真没了（重查也是空），
          // 或者整条解析链路瞬时抖动（稍等重查就回来）。用一次 500ms 退避
          // 重查区分这两种：真没了多花 500ms + 两次查询，可接受；抖动则
          // 直接救活本轮请求。只重试一次，不做指数退避——真故障时连接层
          // 的换域/超时逻辑会接管，不在这里耗。
          // 记负缓存放在重查**之后**：退避重查若捞回地址，就不留「空」记录。
          setTimeout(() => {
            resolveWithFallback(hostname, { skipNegativeCheck: true })
              .then((retryAddresses) => {
                if (!retryAddresses) {
                  negativeCache.set(hostname, { at: Date.now() })
                  if (negativeCache.size > 64) {
                    const oldest = [...negativeCache.entries()].sort((a, b) => a[1].at - b[1].at)[0]
                    if (oldest) negativeCache.delete(oldest[0])
                  }
                  // 还是空：把**原始错误**交回去。它的 code 和 message 是
                  // adapter 里 isConnectPhaseFailure() 判断的依据，换成自己的
                  // 新错会让「该不该换域」判错。
                  dnsCounters.originalErrors++
                  callback(error)
                  return
                }
                dnsCounters.retriedAfterBackoff++
                done(null, retryAddresses)
              })
              .catch(() => callback(error))
          }, 500)
          return
        }
        done(null, addresses)
      })
      .catch(() => callback(error))
    })
  })
}

// [2026-12-04] 兜底路径专用的「单地址」收尾已并进上面的 done()（pickAddress 轮转），
// 这里不再单独留函数。

// 只给测试用：这几项是内部实现，不想污染模块的公开面。
// test/dns-fallback.test.mjs 靠它验证「系统解析失败 → 公共 DNS 兜底」这条路。
export const __test = {
  lookupWithDnsFallback,
  resolveWithFallback,
  fallbackCache,
  negativeCache,
  dnsCounters,
  pickAddress,
  // [2026-12-09] 导出空闲上限的手脚，供回归测试做「计时器到点那一刻」的确定性验证。
  armFreeIdle,
  disarmFreeIdle,
  isSocketIdleInPool,
  loadFallbackCache,
  schedulePersist,
  flushPersist,
  prewarmDns,
  httpsAgent,
  // 把系统解析器换掉，跑完必须换回来（见测试里的 finally）。
  setSystemLookup(fn) {
    const previous = systemLookupRef
    systemLookupRef = fn
    return previous
  },
  // 测试用：临时替换持久化文件路径（null = 禁用落盘）
  setCacheFile(path) {
    flushPersist() // 旧路径的更改先落盘
    dnsCacheFileOverride = path
    fallbackCache.clear()
    if (path) {
      const loaded = loadFallbackCache()
      for (const [k, v] of loaded) fallbackCache.set(k, v)
    }
  },
  decompressedStreamOf,
  originalSystemLookup: systemLookup,
}

// node 的 IncomingHttpHeaders 是 string | string[]，这里拍平成 string。
function flatHeaders(raw) {
  const out = {}
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue
    out[key] = Array.isArray(value) ? value.join(', ') : String(value)
  }
  return out
}

function decompressedStreamOf(res) {
  const encoding = (res.headers && res.headers['content-encoding']) || ''
  if (!encoding) return res
  const encodings = encoding.split(',').map(e => e.trim().toLowerCase()).filter(Boolean)
  if (encodings.length === 0) return res
  let stream = res
  // Content-Encoding 顺序：最外层编码写在最左边，从左到右依次解压
  for (const enc of encodings) {
    if (enc === 'gzip' || enc === 'x-gzip') {
      stream = stream.pipe(createGunzip())
    } else if (enc === 'deflate') {
      // HTTP 规范 deflate = zlib-wrapped (RFC 1950)，createInflate 自动识别
      stream = stream.pipe(createInflate())
    } else if (enc === 'br') {
      stream = stream.pipe(createBrotliDecompress())
    } else {
      // 不认识的编码：不解压，原样返回原始响应流
      return res
    }
  }
  return stream
}

// 把 node 的 Readable 包成 Web ReadableStream 的形状（只要 getReader）。
function readerOf(stream, signal) {
  let done = false
  let failure = null
  // 两个独立队列，绝不能混在一个数组里：早先版本用单个 pending 同时装
  // 「缓冲的 chunk」和「等待中的 waiter」，data 事件里无条件 shift()，
  // 两个 chunk 连着到（没有 read() 在等）时 shift 出来的是 {chunk} 而不是
  // waiter，waiter.resolve 不存在 → TypeError 抛出在 EventEmitter 回调里，
  // 没人接 → 宿主进程 fatal uncaught exception 直接死。
  const buffered = []
  const waiters = []

  const fail = (error) => {
    done = true
    failure = failure || error
    for (const waiter of waiters.splice(0)) waiter.reject(failure)
  }

  const onAbort = () => {
    // 先自己把等待者放掉再拆流：若流已经处于 destroyed 状态，destroy() 是空操作，
    // 不会再冒 'error'，只靠事件的话等待者会永远挂着。
    fail(new Error('aborted'))
    stream.destroy(new Error('aborted'))
  }
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }

  stream.on('data', (chunk) => {
    try {
      stream.bytesRead = (stream.bytesRead || 0) + (chunk.length || 0)
      const waiter = waiters.shift()
      if (waiter) waiter.resolve({ done: false, value: new Uint8Array(chunk) })
      else buffered.push(chunk)
    } catch (error) {
      // 兜底：这个回调里再抛出去就会带走整个宿主进程。
      fail(error)
    }
  })
  stream.on('end', () => {
    done = true
    for (const waiter of waiters.splice(0)) waiter.resolve({ done: true, value: undefined })
  })
  stream.on('error', (error) => {
    fail(error)
  })

  return {
    async read() {
      if (buffered.length > 0) return { done: false, value: new Uint8Array(buffered.shift()) }
      if (failure) throw failure
      if (done) return { done: true, value: undefined }
      return new Promise((resolve, reject) => {
        waiters.push({ resolve, reject })
      })
    },
    async cancel() {
      stream.destroy()
      return undefined
    },
  }
}

/**
 * node:https 版的 fetch。只覆盖本插件用到的形状。
 * @param {string} urlStr
 * @param {{method?:string, headers?:Record<string,string>, body?:Buffer|string, signal?:AbortSignal}} init
 * @returns {Promise<{ok:boolean,status:number,statusText:string,headers:Record<string,string>,text:()=>Promise<string>,json:()=>Promise<any>,body:{getReader:()=>any}}>}
 */
export function httpsFetch(urlStr, init = {}) {
  const url = new URL(urlStr)
  const method = (init.method || 'GET').toUpperCase()
  const headers = { ...(init.headers || {}) }
  // 默认请求压缩（2026-12-06 补）：Node 的 https.request 不会自动加这个头，
  // 也不自动解压。加了之后 SSE 纯文本流的传输量能少 3-10 倍。
  // 用户显式传了就尊重用户的。
  if (!headers['accept-encoding']) headers['accept-encoding'] = 'gzip, deflate, br'
  const body = init.body

  if (body !== undefined && body !== null) {
    const length = Buffer.isBuffer(body) ? body.length : Buffer.byteLength(String(body))
    headers['content-length'] = String(length)
  }

  return new Promise((resolve, reject) => {
    const timing = { start: Date.now(), dnsMs: null, connectMs: null, ttfbMs: null, reused: false }
    const req = request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname + url.search,
        method,
        headers,
        agent: httpsAgent,
        // 系统解析失败时绕开它重查（见文件上半部分 DNS 兜底注释）。
        lookup: lookupWithDnsFallback,
      },
      (res) => {
        timing.ttfbMs = Date.now() - timing.start
        // 2026-12-06 晚修：上面默认发了 accept-encoding，这里就必须解压。
        // 13:31 那版只加了请求头、没接解压（decompressedStreamOf 只在单测里被调过），
        // 上游回 200 + gzip 时拿压缩字节当 JSON 解析 → 看板签到卡
        // 「状态未知：upstream-bad-response」，模型目录也抓空。
        // 解压后的流没有 statusCode/statusMessage/headers，这三样先从原始响应上取。
        const statusCode = res.statusCode
        const statusMessage = res.statusMessage || ''
        const flat = flatHeaders(res.headers)
        const stream = decompressedStreamOf(res)
        // getReader 只给一个 reader：每次调用都新建的话，同一个 stream 上会挂
        // 多个 'data' 监听，chunk 被几个 reader 分摊，谁都读不全。
        let sharedReader = null
        const drain = async () => {
          // 统一走 reader：若是 text()/json() 直接 for-await 同一个 stream，
          // 一旦 getReader() 先挂过监听，数据已经被它抽走，这里就永远等不到。
          const reader = (sharedReader ||= readerOf(stream, init.signal))
          const chunks = []
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            chunks.push(Buffer.from(value))
          }
          return Buffer.concat(chunks).toString('utf8')
        }
        const response = {
          ok: statusCode >= 200 && statusCode < 300,
          status: statusCode,
          statusText: statusMessage,
          headers: flat,
          timing,
          // 已收到的解压后字节数（readerOf 的 data 事件里累加）
          get bytesRead() { return stream.bytesRead || 0 },
          // 传输层字节数：有 content-length 就用它，分块/流式则为 null
          bytesWire: flat['content-length'] ? Number(flat['content-length']) : null,
          body: { getReader: () => (sharedReader ||= readerOf(stream, init.signal)) },
          async text() {
            return drain()
          },
          async json() {
            return JSON.parse(await drain())
          },
        }
        resolve(response)
      },
    )

    req.on('socket', (socket) => {
      dnsCounters.connTotalRequests++
      // [2026-12-08] 这个 socket 若刚从空闲池被复用，先把它身上的「空闲销毁计时器」清掉，
      // 否则空闲计时到点会把正在用的连接销毁掉（服务器端会看到连接被我们自己中断）。
      disarmFreeIdle(socket)
      if (socket.connecting === false) {
        timing.dnsMs = 0
        timing.connectMs = 0
        timing.reused = true
        dnsCounters.connReused++
        return
      }
      dnsCounters.connNew++
      socket.once('lookup', () => { timing.dnsMs = Date.now() - timing.start })
      socket.once('connect', () => { timing.connectMs = Date.now() - timing.start })
    })
    req.on('error', (error) => {
      if (error && error.code === 'ECONNRESET') {
        dnsCounters.connReset++
      } else if (error && error.code) {
        const code = error.code
        if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ENODATA') {
          dnsCounters.connDnsErrors++
        } else if (code === 'ECONNREFUSED' || code === 'ENETUNREACH' || code === 'EHOSTUNREACH' || code === 'ENETDOWN') {
          dnsCounters.connTcpErrors++
        } else if (code.startsWith('ERR_TLS') || code.startsWith('ERR_SSL') || code.startsWith('CERT_') ||
                   code === 'EPROTO' || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
                   code === 'HANDSHAKE_FAILURE' || code === 'SSL_ERROR_SYSCALL') {
          // [2026-12-08] 补 EPROTO：alert 70 在 Node 里常以 EPROTO 冒出来（BoringSSL/OpenSSL 都见过），
          // 原来不在这条链上会落进 connOtherErrors，导致看板里「TLS 握手失败」这一格永远为 0 ——
          // 恰恰是这次要观测的那类故障。
          dnsCounters.connTlsErrors++
        } else if (code === 'ETIMEDOUT' || code === 'ECONNABORTED' || code === 'EPIPE') {
          dnsCounters.connTimeoutErrors++
        } else {
          dnsCounters.connOtherErrors++
        }
      }
      reject(error)
    })

    if (init.signal) {
      const onAbort = () => {
        req.destroy(new Error('aborted'))
      }
      if (init.signal.aborted) {
        req.destroy(new Error('aborted'))
        return
      }
      init.signal.addEventListener('abort', onAbort, { once: true })
    }

    if (body !== undefined && body !== null) req.write(body)
    req.end()
  })
}
