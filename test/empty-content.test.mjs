// 空 content 投影守门：2026-11-28 的 `IMAGE_NO_CAPTION_TEXT is not defined`
// —— 原始 bug 是「纯图无文字的 user 消息」这条分支用了常量却没声明，
//    那一轮正好命中就抛 ReferenceError，界面显示「本轮运行失败」。
// 这里把那条分支和它的兄弟分支（空 tool 结果、只有 tool_calls 的 assistant、
// 空 system、字符串 content、以及最后一道 repairEmptyContents 全扫）一起钉死：
// 只要这条分支再退化（常量没了、占位补成空串、图被丢掉），跑一遍就红。
//
// 跑法：node test/run-all.mjs（会自动发现本文件），或单独 node test/empty-content.test.mjs
import { forTest } from '../lib/adapter.js'

const { projectMessages, repairEmptyContents, ADAPTER_BUILD_STAMP } = forTest
let failed = 0

function ok(name, cond, detail) {
  if (cond) {
    console.log(`PASS  ${name}`)
  } else {
    failed += 1
    console.log(`FAIL  ${name}${detail === undefined ? '' : '  ' + detail}`)
  }
}

function hasNonEmptyText(content) {
  if (typeof content === 'string') return content.length > 0
  if (!Array.isArray(content)) return false
  return content.some((p) => p && p.type === 'text' && typeof p.text === 'string' && p.text.length > 0)
}

// 版本戳必须带上这两处修复的标记：热加载拿到 DUPLICATE_ADAPTER 时新代码不进 llm，
// 只有戳变了才算真换上了；戳里少了标记，等于宿主可能还挂着旧实例。
ok('build stamp carries empty-content-shapes', ADAPTER_BUILD_STAMP.includes('empty-content-shapes'), ADAPTER_BUILD_STAMP)
ok('build stamp carries empty-content-guard', ADAPTER_BUILD_STAMP.includes('empty-content-guard'), ADAPTER_BUILD_STAMP)

// 1) 纯图无文字、imageContents 覆盖到：必须补非空 text 块，且图不能丢
const imageOnly = { messages: [{ role: 'user', content: [{ type: 'image', image: 'x' }] }] }
const imageParts = [[{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }]]
const projectedWithImage = projectMessages(imageOnly, imageParts)
ok(
  'image-only user gets a non-empty text block',
  projectedWithImage.length === 1 && Array.isArray(projectedWithImage[0].content) && hasNonEmptyText(projectedWithImage[0].content),
  JSON.stringify(projectedWithImage),
)
ok(
  'image-only user keeps its image part',
  Array.isArray(projectedWithImage[0] && projectedWithImage[0].content) &&
    projectedWithImage[0].content.some((p) => p && p.type === 'image_url'),
  JSON.stringify(projectedWithImage),
)

// 2) 纯图无文字、imageContents 没覆盖到（退回纯文本投影）：也必须是非空占位
const projectedNoImage = projectMessages(imageOnly, null)
ok(
  'image-only user without image data still gets a placeholder',
  projectedNoImage.length === 1 && hasNonEmptyText(projectedNoImage[0].content),
  JSON.stringify(projectedNoImage),
)

// 3) 只有 tool_calls 的 assistant：content 必须是 null，不能是空串
const withToolCall = {
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'go' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'f', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'c1', content: [] },
  ],
}
const projectedTool = projectMessages(withToolCall, null)
const assistantOut = projectedTool.find((m) => m.role === 'assistant')
ok('assistant with only tool_calls has content === null', Boolean(assistantOut) && assistantOut.content === null, JSON.stringify(projectedTool))
const toolOut = projectedTool.find((m) => m.role === 'tool')
ok('empty tool result gets a non-empty placeholder', Boolean(toolOut) && hasNonEmptyText(toolOut.content), JSON.stringify(projectedTool))

// 4) 空 system 一律不发
const projectedSystem = projectMessages({ system: '', messages: [{ role: 'user', content: 'hi' }] }, null)
ok('empty system is dropped', !projectedSystem.some((m) => m.role === 'system'), JSON.stringify(projectedSystem))

// 5) 纯字符串 content 不能被洗掉（2026-10-28 的老坑：投影把 prompt 抹成空串，网关回 81001「未正常接收到prompt参数」）
ok('plain string user content survives', projectedSystem.length === 1 && projectedSystem[0].content === 'hi', JSON.stringify(projectedSystem))

// 6) 最后一道全扫：坏形状能全修掉，修完不再有空 content
const broken = {
  messages: [
    { role: 'system', content: '' },
    { role: 'user', content: '' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'x', type: 'function', function: { name: 'f', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'x', content: '' },
    { role: 'assistant', content: '' },
    { role: 'user', content: '正常' },
  ],
}
const fixedCount = repairEmptyContents(broken, null)
ok('repairEmptyContents reports the fixes it made', fixedCount > 0, 'fixed=' + fixedCount)

const leftEmpty = broken.messages.filter((m) => {
  if (!m) return false
  if (m.role === 'assistant') {
    return m.tool_calls && m.tool_calls.length > 0 ? typeof m.content === 'string' && m.content === '' : !m.content
  }
  if (m.role === 'tool' || m.role === 'user' || m.role === 'system' || m.role === 'developer') {
    return !hasNonEmptyText(m.content)
  }
  return false
})
ok('no empty content left after repair', leftEmpty.length === 0, JSON.stringify(broken.messages))

if (failed > 0) {
  console.log(`\n${failed} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')