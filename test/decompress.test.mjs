// HTTP 响应解压单测（2026-12-06 重写）。
//
// 上一版是**假绿**：用了一个同步的 `t(name, fn)` 包装，但传进去的 fn 是 async。
// try/catch 只能同步捕获，Promise 里的 reject 直接逃掉，断言失败也照样 pass++。
// 于是 createGunzip 没 import、真抛 ReferenceError 的那一版，它照样报「7 通过 0 失败」。
// 现在改成 node:test —— 异步失败一定会让这一条变红。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { gzipSync, deflateSync, brotliCompressSync } from 'node:zlib'
import { __test } from '../lib/https-fetch.js'

const { decompressedStreamOf } = __test

function makeRes(encoding, bodyBuffer) {
  const res = new Readable({
    read() {
      if (bodyBuffer) {
        this.push(bodyBuffer)
        this.push(null)
      } else {
        this.push(null)
      }
    },
  })
  res.headers = encoding ? { 'content-encoding': encoding } : {}
  return res
}

async function readAll(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}

test('无 content-encoding → 返回原始流', () => {
  const body = Buffer.from('hello world')
  const res = makeRes(null, body)
  assert.equal(decompressedStreamOf(res), res)
})

test('空串 encoding → 返回原始流', () => {
  const body = Buffer.from('hello')
  const res = makeRes('', body)
  assert.equal(decompressedStreamOf(res), res)
})

test('gzip 解压正确', async () => {
  const text = 'hello gzip world! ' + 'x'.repeat(1000)
  const res = makeRes('gzip', gzipSync(Buffer.from(text, 'utf8')))
  assert.equal((await readAll(decompressedStreamOf(res))).toString('utf8'), text)
})

test('deflate 解压正确', async () => {
  const text = 'hello deflate! ' + 'y'.repeat(500)
  const res = makeRes('deflate', deflateSync(Buffer.from(text, 'utf8')))
  assert.equal((await readAll(decompressedStreamOf(res))).toString('utf8'), text)
})

test('br (brotli) 解压正确', async () => {
  const text = 'hello brotli! ' + 'z'.repeat(2000)
  const res = makeRes('br', brotliCompressSync(Buffer.from(text, 'utf8')))
  assert.equal((await readAll(decompressedStreamOf(res))).toString('utf8'), text)
})

test('不认识的编码 → 原样返回', () => {
  const res = makeRes('weird-encoding', Buffer.from('x'))
  assert.equal(decompressedStreamOf(res), res)
})

test('大小写不敏感：Gzip 也能识别', async () => {
  const text = 'case insensitive'
  const res = makeRes('Gzip', gzipSync(Buffer.from(text, 'utf8')))
  assert.equal((await readAll(decompressedStreamOf(res))).toString('utf8'), text)
})

test('多层编码 gzip,br 从外到内逐层解（反向编码 br 再 gzip）', async () => {
  const text = 'stacked encoding test ' + 'q'.repeat(300)
  // 服务端先 br 再 gzip → 传输的是 gzip(br(text))
  const inner = brotliCompressSync(Buffer.from(text, 'utf8'))
  const outer = gzipSync(inner)
  const res = makeRes('gzip, br', outer)
  assert.equal((await readAll(decompressedStreamOf(res))).toString('utf8'), text)
})

test('损坏的 gzip 数据 → 流出错而不是静默通过', async () => {
  const res = makeRes('gzip', Buffer.from('this is definitely not gzip data'))
  await assert.rejects(async () => readAll(decompressedStreamOf(res)), /incorrect header check|invalid/i)
})
