// 孤儿 tool_calls 守门（2026-11-28 的 `InferHub.ModelArts.81001.400`，
// 报错原文里点名 `hindsight_search_pages:0`）。
//
// 原始事故链是三个 bug 叠一起，缺一个都不会出事：
//   ① capMessagesByTokenBudget 按预算裁剪，把**体积巨大的 tool 结果**跳过、
//      却把体积小的 assistant（带 tool_calls）留下 → 历史自相矛盾
//   ② dropUnansweredToolCalls 已经把它摘掉了，但它「只改字段不改条数」，
//      于是末尾那句 `out.length === messages.length && skipped === 0` 成立，
//      原数组被原样还回去
//   ③ 主流程 `if (capped.trimmed > 0) body.messages = ...` —— trimmed 正好是 0，
//      发出去的还是未修复的 projected
//
// 所以这里钉三条：配对结果**必须**自洽、修过就要换新数组、trimmed=0 也要写回。
// 任何一条退化，跑一遍这个测试就红。
//
// 跑法：node test/run-all.mjs（会自动发现本文件），或 node test/toolcall-pairing.test.mjs
import { forTest } from '../lib/adapter.js'

const { dropUnansweredToolCalls, capMessagesByTokenBudget, projectMessages, ADAPTER_BUILD_STAMP } = forTest
let failed = 0

function ok(name, cond, detail) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed += 1
    console.log(`FAIL  ${name}${detail === undefined ? '' : '  ' + detail}`)
  }
}

// 任何 assistant.tool_calls 的 id 都要有 tool 消息回应；任何 tool 消息都要有声明方。
function pairingProblems(msgs) {
  const answered = new Set(msgs.filter((m) => m.role === 'tool').map((m) => m.tool_call_id))
  const declared = new Set()
  const bad = []
  for (const m of msgs) {
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const c of m.tool_calls) {
        declared.add(c.id)
        if (!answered.has(c.id)) bad.push('无人回应: ' + c.id)
      }
    }
  }
  for (const m of msgs) {
    if (m.role === 'tool' && !declared.has(m.tool_call_id)) bad.push('孤儿结果: ' + m.tool_call_id)
  }
  return bad
}

const call = (id, name = 'pwsh') => ({ type: 'tool-call', id, name, arguments: '{}' })

ok('build stamp carries orphan-toolcall-pairing', ADAPTER_BUILD_STAMP.includes('orphan-toolcall-pairing'), ADAPTER_BUILD_STAMP)

// 1) 配对完整的数组必须原样返回**同一个引用**（闸门每轮都跑，能不动就不动）
const paired = [
  { role: 'user', content: 'hi' },
  { role: 'assistant', content: null, tool_calls: [{ id: 'a1', type: 'function', function: { name: 'x', arguments: '{}' } }] },
  { role: 'tool', tool_call_id: 'a1', content: 'ok' },
]
ok('paired history returns the same array', dropUnansweredToolCalls(paired) === paired)

// 2) 结果被丢：纯工具消息整条消失
const orphan = [
  { role: 'user', content: 'hi' },
  { role: 'assistant', content: null, tool_calls: [{ id: 'lost', type: 'function', function: { name: 'hindsight_search_pages', arguments: '{}' } }] },
  { role: 'assistant', content: '算了' },
]
const fixedOrphan = dropUnansweredToolCalls(orphan)
ok('orphan tool-only assistant is dropped', fixedOrphan.length === 2, JSON.stringify(fixedOrphan))
ok('orphan fix returns a NEW array', fixedOrphan !== orphan)

// 3) 带正文的 assistant：只摘 tool_calls，正文保留，**条数不变**
const withText = [{ role: 'assistant', content: '我先查一下', tool_calls: [{ id: 'gone', type: 'function', function: { name: 'y', arguments: '{}' } }] }]
const fixedText = dropUnansweredToolCalls(withText)
ok('assistant keeps its text when tool_calls are stripped', fixedText.length === 1 && fixedText[0].content === '我先查一下', JSON.stringify(fixedText))
ok('stripped assistant has no tool_calls field', fixedText[0].tool_calls === undefined)

// 4) 多条 tool_calls 只回应了一条：只留被回应的
const partial = [
  {
    role: 'assistant',
    content: null,
    tool_calls: [
      { id: 'k1', type: 'function', function: { name: 'a', arguments: '{}' } },
      { id: 'k2', type: 'function', function: { name: 'b', arguments: '{}' } },
    ],
  },
  { role: 'tool', tool_call_id: 'k2', content: 'ok' },
]
const fixedPartial = dropUnansweredToolCalls(partial)
ok('only the answered call survives', fixedPartial[0].tool_calls.map((c) => c.id).join(',') === 'k2', JSON.stringify(fixedPartial))

// 5) 第三道口：预算宽松、但历史里本来就有孤儿 → 也必须修（trimmed 会是 0）
const looseHistory = {
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    { role: 'assistant', content: [{ type: 'text', text: '我先查一下' }, call('hindsight_search_pages:0', 'hindsight_search_pages')] },
    { role: 'assistant', content: [{ type: 'text', text: '算了，直接答' }] },
  ],
}
const projectedLoose = projectMessages(looseHistory, null)
const cappedLoose = capMessagesByTokenBudget(projectedLoose, [], 1_000_000)
ok('no-trim case still repairs the pairing', pairingProblems(cappedLoose.messages).length === 0, JSON.stringify(cappedLoose.messages))
ok('no-trim repair reported trimmed === 0', cappedLoose.trimmed === 0, 'trimmed=' + cappedLoose.trimmed)
ok('no-trim repair returns a NEW array (so the caller writes it back)', cappedLoose.messages !== projectedLoose)

// 6) 端到端：一条巨无霸 tool 结果被预算跳过，其后的小 assistant（带 tool_calls）不能变成孤儿
const giant = 'z'.repeat(1_200_000)
const bigHistory = {
  messages: [
    { role: 'user', content: [{ type: 'text', text: '开始' }] },
    { role: 'assistant', content: [{ type: 'text', text: '读日志' }, call('giant-1')] },
    { role: 'tool', toolCallId: 'giant-1', content: [{ type: 'text', text: giant }] },
    { role: 'assistant', content: [{ type: 'text', text: '再查' }, call('after-giant')] },
    { role: 'assistant', content: [{ type: 'text', text: '收尾' }] },
  ],
}
const projectedBig = projectMessages(bigHistory, null)
for (const budget of [200_000, 400_000, 900_000]) {
  const capped = capMessagesByTokenBudget(projectedBig, [], budget)
  if (!capped.ok) {
    console.log(`SKIP  budget ${budget}: ok=false（连最新一条都塞不进，按设计拒发）`)
    continue
  }
  ok(`budget ${budget}: history stays consistent`, pairingProblems(capped.messages).length === 0, JSON.stringify(pairingProblems(capped.messages)))
}

// 7) 投影阶段就丢掉「没有 id」的工具调用 —— 网关会自己编 `${函数名}:${序号}`，
//    而工具结果带的是宿主原 id，两边对不上就是「无人回应」。
const anonymous = {
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: '我查一下' },
        { type: 'tool-call', name: 'hindsight_search_pages', arguments: '{}' },
        { type: 'tool-call', id: 'good-1', name: 'pwsh', arguments: '{}' },
      ],
    },
    { role: 'tool', toolCallId: 'good-1', content: [{ type: 'text', text: 'ok' }] },
  ],
}
const projectedAnon = projectMessages(anonymous, null)
const anonCalls = projectedAnon.filter((m) => m.role === 'assistant' && m.tool_calls).flatMap((m) => m.tool_calls)
ok('anonymous tool-call (no id) is dropped', anonCalls.map((c) => c.id).join(',') === 'good-1', JSON.stringify(anonCalls))
ok('history stays consistent after dropping it', pairingProblems(projectedAnon).length === 0, JSON.stringify(pairingProblems(projectedAnon)))

// 8) 诊断口径：报「本轮实发 messages=N 条」时必须数**真正发出去**的那份（body.messages），
//    不能数裁剪前的 projected —— 2026-10-30 那几次 001001005.400 的报错里写着
//    「实发 messages=5452 条」，而 5000 的上限早就在裁，5452 只是裁剪前的数。
//    拿裁剪前的数字判断「是不是条数超了」，会永久判错。
const { sentMessageCount } = forTest
const fakeBody = { messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }] }
ok('sentMessageCount reads body.messages, not the pre-trim array', sentMessageCount(fakeBody) === 2, 'got=' + sentMessageCount(fakeBody))
ok('sentMessageCount tolerates a missing body', sentMessageCount(undefined) === 0 && sentMessageCount({}) === 0)

// 源码里不许再出现「把 projected.length 当实发条数」的写法
const srcPath = new URL('../lib/adapter.js', import.meta.url)
const adapterSrc = (await import('node:fs')).readFileSync(srcPath, 'utf8')
ok(
  'adapter does not report projected.length as the sent count',
  !/messages=\$\{projected\.length\}/.test(adapterSrc) && !/messages:\s*projected\.length,/.test(adapterSrc),
  '仍有一处把 projected.length 当实发条数',
)

if (failed > 0) {
  console.log(`\n${failed} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')