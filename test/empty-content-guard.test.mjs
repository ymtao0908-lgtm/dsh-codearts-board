// 空 content 守卫的**补充**断言（与 empty-content.test.mjs 互补，不重叠）。
//
// 这个文件专门钉两类「自己写出来的坑」，都是 2026-11-28 真实发生过的：
//
//   ① **常量用了却没声明** —— 当天我分两步编辑 adapter.js：先写了
//      `text: IMAGE_NO_CAPTION_TEXT`，后一步才补 `const IMAGE_NO_CAPTION_TEXT = ...`。
//      中间热加载把那份吃进去，正好命中「纯图无文字」那条分支，抛
//      `ReferenceError: IMAGE_NO_CAPTION_TEXT is not defined`，界面显示「本轮运行失败」。
//      静态扫一遍「引用到的占位常量是否都有声明」，这类事故不用等运行才发现。
//
//   ② **数组形状的 content 被当成空抹掉** —— repairEmptyContents 初版判据是
//      「content 不是非空字符串就当空」，会把压缩注入塞进来的数组正文抹成 null，
//      等于删正文。现在只认字符串空串。
//
// 跑法：node test/run-all.mjs，或 node test/empty-content-guard.test.mjs
import fs from 'node:fs'
import { forTest } from '../lib/adapter.js'

const { projectMessages, repairEmptyContents } = forTest
let failed = 0

function ok(name, cond, detail) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed += 1
    console.log(`FAIL  ${name}${detail === undefined ? '' : '  ' + detail}`)
  }
}

// ---------- ① 占位常量必须都有声明 ----------

const SOURCE = new URL('../lib/adapter.js', import.meta.url)
const src = fs.readFileSync(SOURCE, 'utf8')

// 名字里带 PLACEHOLDER 语义的常量：凡是被当成 `xxx_TEXT` 用到的，都必须有 const 声明。
const usedNames = new Set()
for (const m of src.matchAll(/\b([A-Z][A-Z0-9_]*_TEXT)\b/g)) usedNames.add(m[1])

ok('found the placeholder constants in source', usedNames.size > 0, [...usedNames].join(', '))

const undeclared = [...usedNames].filter((name) => !new RegExp(`const\\s+${name}\\s*=`).test(src))
ok(
  'every *_TEXT placeholder used in adapter.js is declared',
  undeclared.length === 0,
  undeclared.length ? '未声明: ' + undeclared.join(', ') : 'ok',
)

// 光有声明还不够：声明必须出现在**第一个使用点之前**（否则模块加载时是 TDZ，
// 运行时才炸，而且只在命中那条分支时炸 —— 正是当天那个 ReferenceError 的形状）。
const orderProblems = []
for (const name of usedNames) {
  const declAt = src.search(new RegExp(`const\\s+${name}\\s*=`))
  const useAt = src.search(new RegExp(`\\b${name}\\b(?!\\s*=)`))
  if (declAt >= 0 && useAt >= 0 && useAt < declAt) {
    // 第一个出现位置是非声明处 —— 说明声明在它后面
    orderProblems.push(name)
  }
}
ok(
  'each placeholder constant is declared before its first use',
  orderProblems.length === 0,
  orderProblems.length ? '声明在使用之后: ' + orderProblems.join(', ') : 'ok',
)

// ---------- ② 数组形状的 content 不能被当成空 ----------

const arrayShape = {
  messages: [
    // 压缩注入那条路径会塞数组
    { role: 'assistant', content: [{ type: 'text', text: '这是一段数组正文' }] },
    { role: 'tool', tool_call_id: 'x', content: [{ type: 'text', text: '数组结果' }] },
  ],
}
const arrayFixed = repairEmptyContents(arrayShape, null)
ok(
  'array-shaped assistant content is left untouched',
  arrayFixed === 0 && Array.isArray(arrayShape.messages[0].content) && arrayShape.messages[0].content[0].text === '这是一段数组正文',
  'fixed=' + arrayFixed + ' content=' + JSON.stringify(arrayShape.messages[0].content),
)
ok(
  'array-shaped tool content is left untouched',
  Array.isArray(arrayShape.messages[1].content) && arrayShape.messages[1].content[0].text === '数组结果',
  JSON.stringify(arrayShape.messages[1].content),
)

// ---------- ③ 兜底器必须幂等且不误伤 ----------

const clean = {
  messages: [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'k1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'k1', content: 'ok' },
    { role: 'assistant', content: '好的' },
  ],
}
const snapshot = JSON.stringify(clean.messages)
ok('clean body is not touched', repairEmptyContents(clean, null) === 0 && JSON.stringify(clean.messages) === snapshot)

const dirty = {
  messages: [
    { role: 'assistant', content: '', tool_calls: [{ id: 'z', type: 'function', function: { name: 'f', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'z', content: '' },
  ],
}
const first = repairEmptyContents(dirty, null)
const afterFirst = JSON.stringify(dirty.messages)
const second = repairEmptyContents(dirty, null)
ok('repair is idempotent', first > 0 && second === 0 && JSON.stringify(dirty.messages) === afterFirst, `first=${first} second=${second}`)

// ---------- ④ 空 content 的四种形状都能被投影或兜底处理掉 ----------

function hasNonEmptyText(content) {
  if (typeof content === 'string') return content.length > 0
  if (!Array.isArray(content)) return false
  return content.some((p) => p && p.type === 'text' && typeof p.text === 'string' && p.text.length > 0)
}

const dirtyBody = {
  messages: [
    { role: 'system', content: '' },
    { role: 'user', content: '' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'q', type: 'function', function: { name: 'f', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'q', content: '' },
    { role: 'assistant', content: '' },
    { role: 'user', content: '正常' },
  ],
}
repairEmptyContents(dirtyBody, null)
const stillEmpty = dirtyBody.messages.filter((m) => {
  if (m.role === 'assistant') {
    return Array.isArray(m.tool_calls) && m.tool_calls.length > 0 ? m.content !== null : !hasNonEmptyText(m.content)
  }
  return !hasNonEmptyText(m.content)
})
ok('all empty-content shapes are repaired', stillEmpty.length === 0, JSON.stringify(dirtyBody.messages))

// 只有图、连 imageContents 都没给的 user 消息，投影后也必须非空
const imageOnly = { messages: [{ role: 'user', content: [{ type: 'image', image: 'x' }] }] }
const projectedBare = projectMessages(imageOnly, null)
ok('bare image-only user projects to non-empty content', projectedBare.length === 1 && hasNonEmptyText(projectedBare[0].content), JSON.stringify(projectedBare))

if (failed > 0) {
  console.log(`\n${failed} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')