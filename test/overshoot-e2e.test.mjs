// 端到端：上游回 81001（输入超窗）之后，适配器必须**自己裁小重发**，
// 而不是把「本轮运行失败」交给用户（2026-12-07 的 P0）。
//
// 跑法：node test/overshoot-e2e.test.mjs（run-all.mjs 会自动带上）。
//
// 这一条补的是前面那份测试的缺口：overshoot-shrink.test.mjs 验的是算式与接线
// （读源码判据），它能证明「调用了自救函数」，但证明不了「整条流真的会重发」。
// 第一版接线时就踩过这个坑 —— 自救被调了、body 也被改了，可 `break` 出循环后
// 先撞上「空回答」判定直接抛错，重发一步都没走到。那种缺陷只有把整条 stream()
// 跑一遍才看得见。
//
// 做法：给适配器注入一个假的传输层（deps.httpsFetch），
//   第 1 发 → HTTP 400 + 81001 报文
//   第 2 发 → 正常 SSE（一个字 + usage + [DONE]）
// 然后断言：收到了正文、没有抛错、账本里 overshootShrinkCalls 涨了 1、
// 且第 2 发实际发出去的 messages 比第 1 发少（证明它真的裁过）。
import assert from 'node:assert/strict'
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

// 一条 81001 报文。真实报文长这样：
//   InferHub.ModelArts.81001.400: input token limit is 1048576
const LIMIT_BODY = JSON.stringify({
  error_code: 'InferHub.ModelArts.81001.400',
  error_msg: 'input token limit is 1048576',
})

// 一条正常的 SSE 流：一个正文增量 + 一个 usage + [DONE]。
function okSse() {
  const lines = [
    'data: {"choices":[{"delta":{"content":"收到"}}]}',
    'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":5,"total_tokens":105}}',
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

// 一条错误响应（HTTP 400 + JSON 正文）。适配器会读 text() 判业务码。
function limitResponse() {
  return {
    ok: false,
    status: 400,
    statusText: 'Bad Request',
    headers: { 'content-type': 'application/json' },
    timing: { ttfbMs: 20 },
    bytesRead: 0,
    bytesWire: null,
    body: { getReader: () => ({ read: async () => ({ done: true }), cancel: async () => {} }) },
    text: async () => LIMIT_BODY,
    json: async () => JSON.parse(LIMIT_BODY),
  }
}

function makeAdapter(transport) {
  const warns = []
  const adapter = createCodeArtsAdapter({
    loadCredential: () => ({ ak: 'test-ak', sk: 'test-sk', source: 'test' }),
    loadAccounts: () => [],
    logger: { warn: (m) => warns.push(String(m)), error() {}, info() {} },
    resolveAttachments: () => null,
    httpsFetch: transport,
  })
  return { adapter, warns }
}

// 造一份「大而长」的历史：估算体积要明显超过估算侧预算（约 75 万），
// 这样第一发必然被裁（trimmed > 0），超窗之后也才有东西可再裁。
// 中文 1 token/字，所以 4000 条 × 3000 字 ≈ 1200 万估算单位，远超。
function bigMessages(count = 3000, chars = 3000) {
  const out = []
  for (let i = 0; i < count; i += 1) {
    out.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: '测'.repeat(chars) })
  }
  return out
}

await check('HTTP 400 超窗 → 自动裁小重发 → 用户拿到正文（不报错）', async () => {
  const seen = []
  let n = 0
  const transport = async (url, init) => {
    n += 1
    // 记下这一发实际发出去的 messages 条数，用来证明第二发真的更小。
    const body = JSON.parse(String(init.body))
    seen.push(body.messages.length)
    return n === 1 ? limitResponse() : okSse()
  }
  const { adapter, warns } = makeAdapter(transport)
  // 计数器是**模块级**共享的（inputBudgetStats 不在实例里），所以只能比增量。
  const shrinkBefore = adapter.inputBudgetStats().overshootShrinkCalls

  const events = []
  for await (const ev of adapter.stream({
    provider: 'codearts',
    model: 'deepseek-v4.1-flash-1017',
    messages: bigMessages(),
    maxTokens: 1000,
  })) {
    events.push(ev)
  }

  assert.equal(n, 2, `应该恰好发两次请求，实际 ${n} 次`)
  assert.ok(seen[1] < seen[0], `第二发没有变小：${seen[0]} → ${seen[1]}`)
  const text = events.filter((e) => e.type === 'text-delta').map((e) => e.text).join('')
  assert.equal(text, '收到', '没有把重发后的正文交给用户')
  const finish = events.find((e) => e.type === 'finish')
  assert.ok(finish, '没有交 finish')
  // 最要紧的一条：整轮不许抛错。
  assert.ok(
    warns.some((w) => w.includes('输入超窗') && w.includes('重发')),
    '没有打出「已裁小重发」的 warn：' + warns.join(' | '),
  )
  const stats = adapter.inputBudgetStats()
  assert.equal(stats.overshootShrinkCalls - shrinkBefore, 1, '账本没记下这次自救')
  assert.ok(stats.lastOvershootShrink, '没有 lastOvershootShrink 明细')
  assert.equal(stats.lastOvershootShrink.phase, 'http-400')
  assert.ok(stats.lastOvershootShrink.afterTokens < stats.lastOvershootShrink.beforeTokens)
})

await check('流内 81001（首帧）→ 同样自动重发', async () => {
  let n = 0
  const transport = async () => {
    n += 1
    if (n === 1) {
      // 首帧就是错误块（模型根本没进），符合实测形态。
      const chunk = Buffer.from(
        'data: {"error_code":"InferHub.ModelArts.81001.400","error_msg":"input token limit is 1048576"}\n\n',
        'utf8',
      )
      let sent = false
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'text/event-stream' },
        timing: { ttfbMs: 25 },
        bytesRead: 0,
        bytesWire: null,
        body: {
          getReader: () => ({
            read: async () => {
              if (!sent) {
                sent = true
                return { done: false, value: chunk }
              }
              return { done: true, value: undefined }
            },
            cancel: async () => {},
          }),
        },
        text: async () => '',
        json: async () => ({}),
      }
    }
    return okSse()
  }
  const { adapter } = makeAdapter(transport)
  const shrinkBefore = adapter.inputBudgetStats().overshootShrinkCalls
  const events = []
  for await (const ev of adapter.stream({
    provider: 'codearts',
    model: 'deepseek-v4.1-flash-1017',
    messages: bigMessages(),
    maxTokens: 1000,
  })) {
    events.push(ev)
  }
  assert.equal(n, 2, `流内超窗应该重发一次，实际发了 ${n} 次`)
  const text = events.filter((e) => e.type === 'text-delta').map((e) => e.text).join('')
  assert.equal(text, '收到')
  const stats = adapter.inputBudgetStats()
  assert.equal(stats.overshootShrinkCalls - shrinkBefore, 1, '流内自救没记账')
  assert.equal(stats.lastOvershootShrink.phase, 'stream')
})

await check('连续两次超窗 → 只重发一次，第二次老实报错（不无限重试）', async () => {
  let n = 0
  const transport = async () => {
    n += 1
    return limitResponse()
  }
  const { adapter } = makeAdapter(transport)
  const shrinkBefore = adapter.inputBudgetStats().overshootShrinkCalls
  let error = null
  try {
    for await (const _ev of adapter.stream({
      provider: 'codearts',
      model: 'deepseek-v4.1-flash-1017',
      messages: bigMessages(),
      maxTokens: 1000,
    })) {
      // 不关心事件
    }
  } catch (e) {
    error = e
  }
  assert.ok(error, '两次都超窗时必须报错，不许静默成功')
  assert.equal(error.code, 'CONTEXT_WINDOW_EXCEEDED', `错误码是 ${error.code}`)
  // 最多两发：第一发 + 一次自救重发。绝不允许第三发。
  assert.equal(n, 2, `只该发两次，实际 ${n} 次`)
  const stats = adapter.inputBudgetStats()
  assert.equal(stats.overshootShrinkCalls - shrinkBefore, 1, '只该自救一次')
})

await check('已经吐过正文再报超窗 → 不许重发（避免用户看到两份内容）', async () => {
  let n = 0
  const transport = async () => {
    n += 1
    // 先吐一个字，再报超窗 —— 这是「上游改行为」的假想形态。
    const chunks = [
      Buffer.from('data: {"choices":[{"delta":{"content":"前半"}}]}\n\n', 'utf8'),
      Buffer.from('data: {"error_code":"InferHub.ModelArts.81001.400","error_msg":"input token limit is 1048576"}\n\n', 'utf8'),
    ]
    let i = 0
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'text/event-stream' },
      timing: { ttfbMs: 25 },
      bytesRead: 0,
      bytesWire: null,
      body: {
        getReader: () => ({
          read: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true, value: undefined }),
          cancel: async () => {},
        }),
      },
      text: async () => '',
      json: async () => ({}),
    }
  }
  const { adapter } = makeAdapter(transport)
  const shrinkBefore = adapter.inputBudgetStats().overshootShrinkCalls
  let error = null
  try {
    for await (const _ev of adapter.stream({
      provider: 'codearts',
      model: 'deepseek-v4.1-flash-1017',
      messages: bigMessages(),
      maxTokens: 1000,
    })) {
      // 忽略
    }
  } catch (e) {
    error = e
  }
  assert.ok(error, '已交付内容之后不许重发，必须报错')
  assert.equal(n, 1, `不该重发，实际发了 ${n} 次`)
  assert.equal(adapter.inputBudgetStats().overshootShrinkCalls - shrinkBefore, 0, '这次不该记自救')
})

// ---- 汇报 -------------------------------------------------------------------
let failed = 0
for (const r of results) {
  if (!r.ok) failed += 1
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}`)
  if (!r.ok) console.log('      ' + String(r.error).split('\n').slice(0, 6).join('\n      '))
}
console.log(`\n${results.length - failed}/${results.length} passed`)
if (failed > 0) process.exit(1)
