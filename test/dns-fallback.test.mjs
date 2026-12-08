// DNS 兜底单测。
//
// 背景：2026-11-30 09:26–09:35 出现过 370 条 getaddrinfo ENOTFOUND，两个域名
// 同时失败、45 秒后自愈。判据是「死 DNS 报 ETIMEOUT、现场报 ENOTFOUND」，
// 说明是本地解析器回了空记录，不是链路不通。修法是系统解析失败时绕开它，
// 直连公共 DNS 重查。这个测试守三件事：
//   1. 正常域名照常解析（不能因为加了兜底把正常路径弄坏）
//   2. 兜底通道本身是通的（真去问 223.5.5.5）
//   3. 系统与兜底都查不到时，交回去的必须是**原始错误**——
//      adapter 靠 error.code 判「该不该换域」，换成自己造的错会判错

import { test } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import assert from 'node:assert/strict'
import { __test } from '../lib/https-fetch.js'
import { httpsFetch } from '../lib/https-fetch.js'

const { lookupWithDnsFallback, resolveWithFallback, fallbackCache, setSystemLookup, originalSystemLookup, negativeCache, dnsCounters, pickAddress, setCacheFile, prewarmDns, httpsAgent } = __test

const GOOD = 'snap-access.cn-north-4.myhuaweicloud.cn'
const NOPE = 'zzz-not-exist-9137.cn-north-4.myhuaweicloud.cn'

// ── 网络前提探测（2026-12-05 补）─────────────────────────────────
//
// 本文件里有几条断言必须碰真网络：真系统解析、真公共 DNS。机器刚开机
// （2026-12-05 09:19:37 开机、09:20:00 计划任务就开跑）时整条 DNS 都没起来，
// 这几条会红，而代码其实是好的 —— 12-05 那天的 ALERT.md 就是这么误报的。
//
// 判据分两层，别把「整机没网」和「兜底坏了」混成一条：
//   · 整机 DNS 和公共 DNS 都不通 → 环境问题，跳过，不当失败；
//   · 整机 DNS 通、公共 DNS 不通 → 兜底通道真有问题，照常失败。
const NET = { system: false, fallback: false }

await (async () => {
  await new Promise((resolve) => {
    originalSystemLookup(GOOD, { family: 0, hints: 0 }, (error) => {
      NET.system = !error
      resolve()
    })
  })
  try {
    const a = await resolveWithFallback(GOOD)
    NET.fallback = Array.isArray(a) && a.length > 0
  } catch {
    NET.fallback = false
  }
})()

const NO_NET = !NET.system && !NET.fallback
const NO_FALLBACK_DNS = NET.system && !NET.fallback

// 手动模拟开机窗口：CODEARTS_TEST_FORCE_NO_NET=1 时，把这批断言全部当成跳过，
// 用来验证「守卫在没网的时候不会误报」这条路真的走通（见 _verify_skip_net.mjs）。
const FORCE_NO_NET = process.env.CODEARTS_TEST_FORCE_NO_NET === '1'

if (NO_NET || FORCE_NO_NET) {
  console.log(
    '  [跳过需联网的断言] 整机和公共 DNS 都不通（开机窗口？），' +
      '这几条不是代码失败，等网络起来再跑',
  )
}

// 需要「真系统解析」的断言：整机没网就跳过。
const needSystem = {
  skip: NO_NET || FORCE_NO_NET ? '整机 DNS 不通，无法验证真实解析' : false,
}
// 需要「真公共 DNS」的断言：整机没网跳过；整机通但兜底不通则照常跑（会红，那是对的）。
const needFallback = {
  skip: NO_NET || FORCE_NO_NET ? '整机 DNS 不通，无法验证公共 DNS 通道' : false,
}


// node 会两种形状地调 lookup，两个都要能过。
function callLookup(hostname, options) {
  return new Promise((resolve) => {
    lookupWithDnsFallback(hostname, options, (error, address, family) => {
      resolve({ error, address, family })
    })
  })
}

// 复刻 11-30 那天的形状：系统解析器对任何域名都回 ENOTFOUND。
function stubSystemLookup() {
  setSystemLookup((hostname, options, callback) => {
    const error = Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' })
    callback(error)
  })
}

test('正常域名：系统解析成功，交回地址', needSystem, async () => {
  fallbackCache.clear()
  const { error, address, family } = await callLookup(GOOD, { family: 0, hints: 0 })
  assert.equal(error, null)
  assert.equal(typeof address, 'string')
  assert.equal(family, 4)
  assert.match(address, /^\d+\.\d+\.\d+\.\d+$/)
})

test('正常域名：all:true 时交回数组', needSystem, async () => {
  fallbackCache.clear()
  const { error, address } = await callLookup(GOOD, { family: 0, hints: 0, all: true })
  assert.equal(error, null)
  assert.ok(Array.isArray(address))
  assert.ok(address.length >= 1)
  assert.equal(typeof address[0].address, 'string')
  assert.equal(address[0].family, 4)
})

test('兜底通道本身可用：公共 DNS 能查到该域名', needFallback, async () => {
  fallbackCache.clear()
  const addresses = await resolveWithFallback(GOOD)
  assert.ok(Array.isArray(addresses), '兜底没拿到地址')
  assert.ok(addresses.length >= 1)
  assert.match(addresses[0].address, /^\d+\.\d+\.\d+\.\d+$/)
})

test('兜底结果会缓存，第二次不再发查询', async () => {
  fallbackCache.clear()
  const first = await resolveWithFallback(GOOD)
  assert.ok(first)
  assert.ok(fallbackCache.has(GOOD))
  // 把缓存里的地址换成一个假值，第二次必须拿到这个假值 —— 证明走的是缓存。
  const probe = [{ address: '10.255.255.1', family: 4 }]
  fallbackCache.set(GOOD, { at: Date.now(), addresses: probe })
  const second = await resolveWithFallback(GOOD)
  assert.deepEqual(second, probe)
})

test('系统与兜底都查不到：交回原始的 ENOTFOUND', async () => {
  fallbackCache.clear()
  const { error } = await callLookup(NOPE, { family: 0, hints: 0 })
  assert.ok(error, '不存在的域名不该解析成功')
  assert.equal(error.code, 'ENOTFOUND')
  // 关键：message 必须是 node 原生那句，adapter 的 isConnectPhaseFailure
  // 与日志里那行原文都依赖它。
  assert.match(error.message, /ENOTFOUND/)
  assert.match(error.message, new RegExp(NOPE))
})

// ── 下面两条是这次改动的正题：系统解析器坏掉时能不能接住 ──

test('系统解析器全坏（复刻 11-30）：兜底接管，仍然解析出地址', async () => {
  fallbackCache.clear()
  stubSystemLookup()
  try {
    const { error, address, family } = await callLookup(GOOD, { family: 0, hints: 0 })
    assert.equal(error, null, '系统解析全坏时兜底没接住：' + (error && error.code))
    assert.match(address, /^\d+\.\d+\.\d+\.\d+$/)
    assert.equal(family, 4)
  } finally {
    setSystemLookup(originalSystemLookup)
    fallbackCache.clear()
  }
})

test('系统解析器全坏：all:true 形状也由兜底补齐', async () => {
  fallbackCache.clear()
  stubSystemLookup()
  try {
    const { error, address } = await callLookup(GOOD, { family: 0, hints: 0, all: true })
    assert.equal(error, null, 'all:true 这条形状没接住：' + (error && error.code))
    assert.ok(Array.isArray(address))
    assert.ok(address.length >= 1)
    assert.equal(address[0].family, 4)
  } finally {
    setSystemLookup(originalSystemLookup)
    fallbackCache.clear()
  }
})

test('系统解析报 ETIMEOUT 这类链路错：不浪费公共 DNS 查询，原样交回', async () => {
  fallbackCache.clear()
  setSystemLookup((hostname, options, callback) => {
    callback(Object.assign(new Error(`getaddrinfo ETIMEOUT ${hostname}`), { code: 'ETIMEOUT' }))
  })
  try {
    const { error, address } = await callLookup(GOOD, { family: 0, hints: 0 })
    assert.ok(error)
    assert.equal(error.code, 'ETIMEOUT')
    assert.equal(address, undefined)
    // 缓存表里不该留下痕迹 —— 说明根本没走兜底
    assert.equal(fallbackCache.has(GOOD), false)
  } finally {
    setSystemLookup(originalSystemLookup)
    fallbackCache.clear()
  }
})

// ── 2026-12-04 优化轮的四条新测试 ──

test('负缓存：10 秒内的重复失败不再发公共 DNS 查询', async () => {
  fallbackCache.clear(); negativeCache.clear()
  stubSystemLookup()
  const queriesBefore = dnsCounters.fallbackQueries
  try {
    // 第一发：完整走一遍（两批公共 DNS + 500ms 退避重查），最后交回原始 ENOTFOUND
    const first = await callLookup(NOPE, { family: 0, hints: 0 })
    assert.equal(first.error.code, 'ENOTFOUND')
    const queriesAfterFirst = dnsCounters.fallbackQueries - queriesBefore
    assert.ok(queriesAfterFirst >= 2, `第一发至少两批查询，实际 ${queriesAfterFirst}`)
    // 第二发：系统失败后应被负缓存挡下，不再发查询，错误形状不变
    const hitsBefore = dnsCounters.negativeHits
    const second = await callLookup(NOPE, { family: 0, hints: 0 })
    assert.equal(second.error.code, 'ENOTFOUND')
    assert.match(second.error.message, new RegExp(NOPE))
    assert.equal(dnsCounters.negativeHits - hitsBefore, 1, '第二发应记一次负缓存命中')
    assert.equal(dnsCounters.fallbackQueries - queriesBefore - queriesAfterFirst, 0, '负缓存命中不该再发查询')
  } finally {
    setSystemLookup(originalSystemLookup)
    fallbackCache.clear(); negativeCache.clear()
  }
})

test('single-flight：同域名并发解析只发一批查询', async () => {
  fallbackCache.clear(); negativeCache.clear()
  stubSystemLookup()
  const queriesBefore = dnsCounters.fallbackQueries
  try {
    // GOOD 域名在系统解析器全坏时走兜底；5 路并发应共享一次查询
    const results = await Promise.all(
      Array.from({ length: 5 }, () => callLookup(GOOD, { family: 0, hints: 0 }))
    )
    for (const r of results) {
      assert.equal(r.error, null)
      assert.match(r.address, /^\d+\.\d+\.\d+\.\d+$/)
    }
    const spent = dnsCounters.fallbackQueries - queriesBefore
    assert.ok(spent <= 2, `5 路并发最多两批查询（两台服务器各算一批），实际 ${spent}`)
    assert.equal(fallbackCache.has(GOOD), true)
  } finally {
    setSystemLookup(originalSystemLookup)
    fallbackCache.clear(); negativeCache.clear()
  }
})

test('pickAddress 轮转：多地址逐个轮，单地址恒定', async () => {
  const multi = [{ address: '1.1.1.1', family: 4 }, { address: '2.2.2.2', family: 4 }, { address: '3.3.3.3', family: 4 }]
  const picks = [pickAddress('rot-test', multi), pickAddress('rot-test', multi), pickAddress('rot-test', multi)]
  assert.deepEqual(picks.map((p) => p.address), ['1.1.1.1', '2.2.2.2', '3.3.3.3'])
  // 再取一轮应从头开始
  assert.equal(pickAddress('rot-test', multi).address, '1.1.1.1')
  const single = [{ address: '9.9.9.9', family: 4 }]
  for (let i = 0; i < 3; i++) assert.equal(pickAddress('rot-single', single).address, '9.9.9.9')
  assert.equal(pickAddress('rot-empty', []), null)
  assert.equal(pickAddress('rot-null', null), null)
})

test('stale 宽限：过期 3 分钟内照常回旧地址，不阻塞请求', async () => {
  fallbackCache.clear(); negativeCache.clear()
  stubSystemLookup()
  try {
    // 先真查一次把地址装进缓存，然后把它拨到「刚过期」的位置
    const { error } = await callLookup(GOOD, { family: 0, hints: 0 })
    assert.equal(error, null)
    const staleAt = Date.now() - (10 * 60 * 1000) - 1000 // TTL 10min + 1s，宽限 3min 内
    fallbackCache.set(GOOD, { at: staleAt, addresses: [{ address: '10.255.255.9', family: 4 }] })
    const staleBefore = dnsCounters.staleServed
    const served = await callLookup(GOOD, { family: 0, hints: 0, all: true })
    assert.equal(served.error, null, '宽限内旧地址必须照常返回')
    assert.equal(served.address[0].address, '10.255.255.9', '返回的应是缓存里的旧地址')
    assert.equal(dnsCounters.staleServed - staleBefore, 1)
  } finally {
    setSystemLookup(originalSystemLookup)
    fallbackCache.clear(); negativeCache.clear()
  }
})

test('system 重查：第一次失败、第二次成功，不走公共 DNS', async () => {
  fallbackCache.clear(); negativeCache.clear()
  let calls = 0
  setSystemLookup((hostname, options, callback) => {
    calls++
    if (calls === 1) {
      const error = Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' })
      callback(error)
    } else {
      callback(null, '10.0.0.42', 4)
    }
  })
  try {
    const beforeRetry = dnsCounters.systemRetriedOk
    const beforeFallback = dnsCounters.fallbackQueries
    const { error, address, family } = await callLookup(GOOD, { family: 0, hints: 0 })
    assert.equal(error, null, 'system 第二次成功应正常返回：' + (error && error.code))
    assert.equal(address, '10.0.0.42')
    assert.equal(family, 4)
    assert.equal(calls, 2, '应该恰好调用两次 system lookup')
    assert.equal(dnsCounters.systemRetriedOk - beforeRetry, 1, 'systemRetriedOk 应 +1')
    assert.equal(dnsCounters.fallbackQueries - beforeFallback, 0, '不应该触发公共 DNS')
    assert.equal(fallbackCache.has(GOOD), false, '缓存里不应有兜底痕迹')
  } finally {
    setSystemLookup(originalSystemLookup)
    fallbackCache.clear(); negativeCache.clear()
  }
})

test('缓存持久化：写盘后重新加载，未过期的条目照常命中', async () => {
  const tmpFile = path.join(os.tmpdir(), 'dsh-codearts-dnstest-' + Date.now() + '.json')
  fallbackCache.clear(); negativeCache.clear()
  setCacheFile(tmpFile)
  stubSystemLookup()
  try {
    // 先查一次，把地址写进缓存 + 触发落盘
    const { error } = await callLookup(GOOD, { family: 0, hints: 0 })
    assert.equal(error, null)
    assert.ok(fallbackCache.has(GOOD), '内存里应有缓存')
    // 等 debounce 500ms + 一点余量
    await new Promise(r => setTimeout(r, 900))
    assert.ok(fs.existsSync(tmpFile), '缓存文件应已落盘')
    // 模拟重启：清空内存，再调用 setCacheFile 重新加载
    fallbackCache.clear()
    assert.equal(fallbackCache.size, 0, '清空后应为 0')
    setCacheFile(tmpFile) // 重新加载
    assert.ok(fallbackCache.has(GOOD), '重启加载后目标域名仍应在缓存中')
    // 验证缓存仍能命中：不再发公共 DNS 查询
    const beforeQ = dnsCounters.fallbackQueries
    await callLookup(GOOD, { family: 0, hints: 0 })
    assert.equal(dnsCounters.fallbackQueries - beforeQ, 0, '缓存命中不应再发公共 DNS 查询')
  } finally {
    setSystemLookup(originalSystemLookup)
    setCacheFile(null) // 切回内存模式
    fallbackCache.clear(); negativeCache.clear()
    try { fs.unlinkSync(tmpFile) } catch {}
  }
})

test('缓存持久化：已过期的条目加载时被丢弃', async () => {
  const tmpFile = path.join(os.tmpdir(), 'dsh-codearts-dnstest-exp-' + Date.now() + '.json')
  const staleAt = Date.now() - 11 * 60 * 1000 // TTL 10min，写 11min 前的
  const staleEntry = [['stale.example.com', { at: staleAt, addresses: [{ address: '1.2.3.4', family: 4 }] }]]
  fs.writeFileSync(tmpFile, JSON.stringify(staleEntry), 'utf8')
  fallbackCache.clear()
  setCacheFile(tmpFile)
  try {
    assert.equal(fallbackCache.has('stale.example.com'), false, '已过期的条目不应被加载')
    assert.equal(fallbackCache.size, 0, '缓存应为空')
  } finally {
    setCacheFile(null)
    fallbackCache.clear()
    try { fs.unlinkSync(tmpFile) } catch {}
  }
})

test('prewarmDns：异步预解析，结果进 fallbackCache', async () => {
  const host = GOOD // 用真实存在的域名，确保 resolveWithFallback 能成功
  fallbackCache.delete(host)
  const beforeQ = dnsCounters.fallbackQueries
  prewarmDns(host)
  // 预解析是异步的，等它完成（resolveWithFallback 成功后会写进缓存）
  // 给最多 5 秒，超时就算失败
  const deadline = Date.now() + 5000
  while (Date.now() < deadline && !fallbackCache.has(host)) {
    await new Promise(r => setTimeout(r, 50))
  }
  assert.equal(fallbackCache.has(host), true, '预解析结果应进入 fallbackCache')
  // 已经有缓存时再调一次，不应重复查询（计数器不增）
  const afterQ = dnsCounters.fallbackQueries
  prewarmDns(host)
  await new Promise(r => setTimeout(r, 200))
  assert.equal(dnsCounters.fallbackQueries, afterQ, '已有新鲜缓存时不应重复查询')
})

test('autoSelectFamily：agent 已开启 Happy Eyeballs', () => {
  // https.Agent 的 options 在 node 20+ 里存构造参数
  assert.equal(httpsAgent.options.autoSelectFamily, true, 'autoSelectFamily 应为 true')
  assert.equal(httpsAgent.options.autoSelectFamilyAttemptTimeout, 250, '首跳延迟应为 250ms')
  // 同时验证 keepAlive 也在，确认 options 对象本身是好的
  assert.equal(httpsAgent.options.keepAlive, true, 'keepAlive 应为 true')
})

test('连接复用统计：新建请求时 connNew/connTotalRequests 递增', async () => {
  const beforeTotal = dnsCounters.connTotalRequests
  const beforeNew = dnsCounters.connNew
  const beforeReused = dnsCounters.connReused
  const res = await httpsFetch('https://httpbin.org/get', { signal: AbortSignal.timeout(10_000) })
  await res.text()
  assert.equal(dnsCounters.connTotalRequests, beforeTotal + 1, '总请求数 +1')
  // 第一次请求是新建连接
  assert.equal(dnsCounters.connNew, beforeNew + 1, '新建连接数 +1')
  // 复用请求：再发一次，应该走复用
  const res2 = await httpsFetch('https://httpbin.org/get', { signal: AbortSignal.timeout(10_000) })
  await res2.text()
  assert.equal(dnsCounters.connTotalRequests, beforeTotal + 2, '总请求数 +2')
  assert.equal(dnsCounters.connReused, beforeReused + 1, '第二个请求应复用连接')
})
