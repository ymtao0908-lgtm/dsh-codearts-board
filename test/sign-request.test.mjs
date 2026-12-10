// 签名算法只有一份实现（2026-12-10）。
//
// 背景：index.js 原来有一份 37 行的 signRequest 逐字副本（与 adapter.js 的
// 完全相同，diff 为空）。两份实现的危险不在于「多写一遍」，而在于
// 「改一处忘另一处」—— 签名一旦不一致，路由与适配器发出的请求会有一个被网关拒，
// 而报错只显示「签名错误」，看不出是哪一份算错了。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { signRequest } from '../lib/adapter.js'

const SELF = fileURLToPath(import.meta.url)
const ROOT = join(dirname(SELF), '..')
const INDEX = readFileSync(join(ROOT, 'lib', 'index.js'), 'utf8')
const ADAPTER = readFileSync(join(ROOT, 'lib', 'adapter.js'), 'utf8')

const results = []
function check(name, fn) {
  try {
    fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error: (error && error.stack) || String(error) })
  }
}

check('签名函数只有一份实现（adapter.js），index.js 从那里导入', () => {
  const inAdapter = (ADAPTER.match(/function signRequest\s*\(/g) || []).length
  const inIndex = (INDEX.match(/function signRequest\s*\(/g) || []).length
  assert.equal(inAdapter, 1, `adapter.js 里应该有 1 份实现，实际 ${inAdapter}`)
  assert.equal(inIndex, 0, `index.js 里不该再有实现，实际 ${inIndex} 份 —— 又复制回去了？`)
  assert.match(INDEX, /^\s*signRequest,$/m, 'index.js 没有从 adapter.js 导入 signRequest')
})

check('签名输出形状正确（64 位 hex + 固定前缀）', () => {
  const h = signRequest(
    'GET',
    'https://snap-access.cn-north-4.myhuaweicloud.com/v1/ops/delivery?channel=IDE',
    Buffer.alloc(0),
    'HSTAKEXAMPLE12345678',
    'secret',
  )
  assert.match(h.Authorization, /^SDK-HMAC-SHA256 Access=HSTAKEXAMPLE12345678,/, 'Authorization 前缀或 Access 不对')
  assert.match(h.Authorization, /Signature=[0-9a-f]{64}/, '签名不是 64 位 hex')
  assert.ok(h['x-sdk-date'], '缺 x-sdk-date')
  assert.ok(h['x-sdk-content-sha256'], '缺 x-sdk-content-sha256')
})

check('签名对 query 顺序不敏感（内部会排序）', () => {
  const a = signRequest('GET', 'https://h.example.com/p?a=1&b=2', Buffer.alloc(0), 'AK1234', 'sk')
  const b = signRequest('GET', 'https://h.example.com/p?b=2&a=1', Buffer.alloc(0), 'AK1234', 'sk')
  // x-sdk-date 每次都变，所以只比 Signature 段
  const sig = (x) => (x.Authorization.match(/Signature=([0-9a-f]{64})/) || [])[1]
  assert.equal(sig(a), sig(b), 'query 顺序不同导致签名不同 —— 排序逻辑坏了')
})

check('签名对 body 敏感（同一 URL、不同 body 必须不同签名）', () => {
  const a = signRequest('POST', 'https://h.example.com/p', Buffer.from('{"x":1}'), 'AK1234', 'sk')
  const b = signRequest('POST', 'https://h.example.com/p', Buffer.from('{"x":2}'), 'AK1234', 'sk')
  const sig = (x) => (x.Authorization.match(/Signature=([0-9a-f]{64})/) || [])[1]
  assert.notEqual(sig(a), sig(b), '不同 body 得到了相同签名 —— payload hash 没进签名')
})

check('签名对 SK 敏感（换 SK 必换签名）', () => {
  const a = signRequest('GET', 'https://h.example.com/p', Buffer.alloc(0), 'AK1234', 'sk1')
  const b = signRequest('GET', 'https://h.example.com/p', Buffer.alloc(0), 'AK1234', 'sk2')
  const sig = (x) => (x.Authorization.match(/Signature=([0-9a-f]{64})/) || [])[1]
  assert.notEqual(sig(a), sig(b), '换了 SK 签名没变 —— 密钥没进 HMAC')
})

// ---- 汇报 -------------------------------------------------------------------
let failed = 0
for (const r of results) {
  if (!r.ok) failed += 1
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}`)
  if (!r.ok) console.log('      ' + String(r.error).split('\n').slice(0, 4).join('\n      '))
}
console.log(`\n${results.length - failed}/${results.length} passed`)
if (failed > 0) process.exit(1)
