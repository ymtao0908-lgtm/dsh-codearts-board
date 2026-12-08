// TLS alert 70（protocol_version）重试回归测试（2026-12-08）。
//
// 跑法：node test/alert70-retry.test.mjs（run-all.mjs 会自动带上）。
// 不发真实请求、不读凭据，全离线。
//
// 这份测试守住 2026-12-07 那次真实故障的修复：
//   20:44 一轮里连吃三次失败，最后一次是
//     ~~~~:error:1000042e:SSL routines:OPENSSL_internal:TLSV1_ALERT_PROTOCOL_VERSION:
//     ...tls_record.cc:491:SSL alert number 70
//   alert 70 = 对端拒绝我们发起的 TLS 版本/会话票据。修法两条：
//     ① https-fetch 的 Agent 关掉 TLS 会话复用（maxCachedSessions: 0），
//        让每条新连接都走完整握手，旧票据带不走新连接；
//     ② 这组错误码以前不在「可换新连接重试」的判据里，一次机会都不给就
//        把整轮交回去了 —— 现在必须判成「可重试的连接故障」。
//
// 下面三条分别钉住：判据认得 alert 70 / 证书错绝不重试 / Agent 真的关了复用。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createCodeArtsAdapter, forTest as T } from '../lib/adapter.js'

const results = []
async function check(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error: (error && error.stack) || String(error) })
  }
}

const probe = T.isConnectPhaseFailure

await check('isConnectPhaseFailure 已导出（否则本文件断言无意义）', () => {
  assert.equal(typeof probe, 'function', 'forTest.isConnectPhaseFailure 没导出')
})

// ---- 1. 判据：alert 70 各形态都要判「可重试」---------------------------------
await check('alert 70 的三类 Node 错误码都判可重试', () => {
  // Node(OpenSSL) 原生形态
  const e1 = new Error(
    '7C7E0000:error:0A00042E:SSL routines:ssl3_read_bytes:tlsv1 alert protocol version:' +
      'openssl\\ssl\\record\\rec_layer_s3.c:918:SSL alert number 70',
  )
  e1.code = 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION'
  assert.equal(probe(e1), true, 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION 应判可重试')

  // BoringSSL / Electron 形态（现场报错就是这一串）
  const e2 = new Error(
    '~~~~:error:1000042e:SSL routines:OPENSSL_internal:TLSV1_ALERT_PROTOCOL_VERSION:' +
      '...tls_record.cc:491:SSL alert number 70',
  )
  e2.code = 'EPROTO'
  assert.equal(probe(e2), true, 'EPROTO + SSL alert number 70 应判可重试')

  // EPROTO 但报文没说是 alert 70 —— 不应因 message 命中单独放行
  const e3 = new Error('write EPROTO generic failure')
  e3.code = 'EPROTO'
  // 没有 alert 70 时靠 code 兜底仍归可重试（EPROTO 在集合里），这是有意的：
  // EPROTO 本身就是协议层失败，换新连接重打是安全的。这条断言记录该决定。
  assert.equal(probe(e3), true, 'EPROTO 本身应归可重试（协议层失败，换新连接安全）')
})

await check('证书错误绝不判可重试（重打一百次还是那张证书）', () => {
  const cert = new Error('unable to verify the first certificate')
  cert.code = 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'
  assert.equal(probe(cert), false, '证书验证失败被判可重试 = 会白烧 5 次配额')
  const selfSigned = new Error('self signed certificate')
  selfSigned.code = 'DEPTH_ZERO_SELF_SIGNED_CERT'
  assert.equal(probe(selfSigned), false, '自签证书错不应被重试')
})

await check('用户主动取消（aborted）绝不重试', () => {
  const e = new Error('aborted')
  e.code = 'EPROTO'
  assert.equal(probe(e), false, '用户点了停止还重打 = 白消耗一次上游')
})

// ---- 2. 接线：真实走一遍「第一发 alert 70 → 第二发正常流」端到端 ---------------
//
// 这是最要紧的一条：光验判据函数还不够，必须证明 stream() 整条链路真的会在
// 第一发吃 alert 70 之后自动重试、并把第二发的正文交给用户（不抛错）。
// 注入假传输层：第 1 发抛 alert 70（EPROTO），第 2 发正常 SSE。
function okSse() {
  const lines = [
    'data: {"choices":[{"delta":{"content":"收到"}}]}',
    'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}',
    'data: [DONE]',
    '',
  ]
  const chunks = lines.map((l) => Buffer.from(l + '\n', 'utf8'))
  let i = 0
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: { 'content-type': 'text/event-stream' },
    timing: { ttfbMs: 30 },
    bytesRead: 0,
    bytesWire: null,
    body: {
      getReader: () => ({
        read: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true, value: undefined }),
        cancel: async () => {},
      }),
    },
    text: async () => lines.join('\n'),
    json: async () => ({}),
  }
}

await check('第一发 alert 70 → 自动换新连接重试 → 用户拿到正文（不报错）', async () => {
  let n = 0
  const transport = async () => {
    n += 1
    if (n === 1) {
      const err = new Error(
        '~~~~:error:1000042e:SSL routines:OPENSSL_internal:TLSV1_ALERT_PROTOCOL_VERSION:' +
          '...tls_record.cc:491:SSL alert number 70',
      )
      err.code = 'EPROTO'
      throw err
    }
    return okSse()
  }
  const warns = []
  const adapter = createCodeArtsAdapter({
    loadCredential: () => ({ ak: 'test-ak', sk: 'test-sk', source: 'test' }),
    loadAccounts: () => [],
    logger: { warn: (m) => warns.push(String(m)), error() {}, info() {} },
    resolveAttachments: () => null,
    httpsFetch: transport,
  })

  const events = []
  for await (const ev of adapter.stream({
    provider: 'codearts',
    model: 'deepseek-v4.1-flash-1017',
    messages: [{ role: 'user', content: '你好' }],
    maxTokens: 1000,
  })) {
    events.push(ev)
  }

  assert.equal(n, 2, `alert 70 后应自动重试一次（共发 2 次），实际 ${n} 次`)
  const text = events.filter((e) => e.type === 'text-delta').map((e) => e.text).join('')
  assert.equal(text, '收到', '重试后的正文没有交给用户')
  assert.ok(
    warns.some((w) => w.includes('连接失败') && (w.includes('同域重试') || w.includes('换备用域'))),
    '没有打出重试的 warn：' + warns.join(' | '),
  )
})

await check('全部域都 alert 70 → 抛 TRANSPORT（宿主认识的码，会退避重试，而非 UNKNOWN 一次判死）', async () => {
  // 主域 + 备用域各 2 次同域尝试都失败 → callUpstream 内部耗尽，应包成 TRANSPORT。
  // 这条守的是：底层裸码（EPROTO）会被宿主 normalize 成 UNKNOWN、一次不重试；
  // 包成 TRANSPORT 后才进 RETRYABLE_CODES，交给宿主的 5 次退避去跨过瞬时抖动。
  let n = 0
  const transport = async () => {
    n += 1
    const err = new Error('...tls_record.cc:491:SSL alert number 70')
    err.code = 'EPROTO'
    throw err
  }
  const adapter = createCodeArtsAdapter({
    loadCredential: () => ({ ak: 'test-ak', sk: 'test-sk', source: 'test' }),
    loadAccounts: () => [],
    logger: { warn() {}, error() {}, info() {} },
    resolveAttachments: () => null,
    httpsFetch: transport,
  })
  let thrown = null
  try {
    for await (const _ev of adapter.stream({
      provider: 'codearts',
      model: 'deepseek-v4.1-flash-1017',
      messages: [{ role: 'user', content: '你好' }],
      maxTokens: 1000,
    })) {
      void _ev
    }
  } catch (error) {
    thrown = error
  }
  assert.ok(thrown, '全部域都失败却没有抛错')
  assert.equal(thrown.code, 'TRANSPORT', `应抛 TRANSPORT，实际 ${thrown.code}（底层 message: ${thrown.message}）`)
  assert.ok(
    T.RETRYABLE_CODES.includes('TRANSPORT'),
    'TRANSPORT 不在 RETRYABLE_CODES，宿主不会重试',
  )
  // 主域 2 次 + 备用域 2 次 = 4
  assert.equal(n, 4, `应内部试满 4 次（两域各 2），实际 ${n} 次`)
})

// ---- 3. 根因侧：https-fetch 的 Agent 必须关掉 TLS 会话复用 --------------------
//
// alert 70 的高概率成因是旧 session ticket 被复用。钉住 maxCachedSessions: 0，
// 谁把它删了/改回去，这条会红。
await check('https-fetch 的 Agent 关掉了 TLS 会话复用（maxCachedSessions: 0）', () => {
  const src = readFileSync(new URL('../lib/https-fetch.js', import.meta.url), 'utf8')
  // 必须匹配**属性赋值行**（行首就是 maxCachedSessions），不能匹配注释里提到的字样。
  // 第一版写成 /maxCachedSessions:\s*0/ 就踩过：注释「关掉复用（maxCachedSessions: 0）」
  // 里也含这串，把属性删掉照样判绿 —— 那正是本仓库登记过的「测的是注释不是代码」。
  assert.match(
    src,
    /\n\s*maxCachedSessions:\s*0\s*,/,
    'Agent 没设 maxCachedSessions: 0 —— 旧 TLS session ticket 会再次把新连接带进 alert 70',
  )
})

// ---- 汇总 -------------------------------------------------------------------
let failed = 0
for (const r of results) {
  if (r.ok) {
    console.log('PASS  ' + r.name)
  } else {
    failed += 1
    console.log('FAIL  ' + r.name)
    console.log(String(r.error).split('\n').map((l) => '      ' + l).join('\n'))
  }
}
console.log(`\n${results.length - failed}/${results.length} passed`)
process.exit(failed > 0 ? 1 : 0)
