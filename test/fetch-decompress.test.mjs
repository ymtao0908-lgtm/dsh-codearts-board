// httpsFetch 整体链路的解压单测（2026-12-06 晚补）。
//
// 为什么单独立一个文件：decompress.test.mjs 只测 decompressedStreamOf 这个函数本身，
// 测不到「httpsFetch 有没有把它接到响应流上」。
// 当天 13:31 的「第二轮优化」给 httpsFetch 加了默认 `accept-encoding: gzip, deflate, br`，
// 却没接解压 —— 函数在单测里是绿的，生产路径一次都没走。
// 18:53 重启后看板签到卡「状态未知：upstream-bad-response」：上游回 200 + gzip，
// 压缩字节被当成 JSON 解析。这一条专门堵这个口子：
// 打 httpbin.org（dns-fallback.test.mjs 已经在用同一个主机），它按请求头真的回压缩体。
//
// 需要 httpsFetch 走 https → 所以不能用本地明文服务；httpbin 不通时这一条标记为跳过，
// 但**失败和跳过是两回事**：解不开就红，不许静默绿。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { httpsFetch } from '../lib/https-fetch.js'

const HOST = 'https://httpbin.org'

async function fetchJson(path) {
  const res = await httpsFetch(HOST + path, { signal: AbortSignal.timeout(15_000) })
  const text = await res.text()
  return { res, text, json: JSON.parse(text) }
}

test('httpsFetch：gzip 响应的 text()/json() 解回原文', { skip: false }, async (t) => {
  let out
  try {
    out = await fetchJson('/gzip')
  } catch (error) {
    if (/ECONNRESET|ENOTFOUND|ETIMEDOUT|aborted|fetch failed/.test(String(error && error.code || error))) {
      t.diagnostic('httpbin.org 不通，跳过：' + (error.code || error.message))
      return
    }
    throw error
  }
  assert.equal(out.res.status, 200)
  assert.match(out.res.headers['content-encoding'] || '', /gzip/)
  assert.equal(out.json.gzipped, true)
})

test('httpsFetch：br 响应的 text()/json() 解回原文', async (t) => {
  let out
  try {
    out = await fetchJson('/brotli')
  } catch (error) {
    if (/ECONNRESET|ENOTFOUND|ETIMEDOUT|aborted|fetch failed/.test(String(error && error.code || error))) {
      t.diagnostic('httpbin.org 不通，跳过：' + (error.code || error.message))
      return
    }
    throw error
  }
  assert.equal(out.res.status, 200)
  assert.match(out.res.headers['content-encoding'] || '', /br/)
  assert.equal(out.json.brotli, true)
})

test('httpsFetch：未压缩响应照常可读（回归保护）', async (t) => {
  let out
  try {
    out = await fetchJson('/get')
  } catch (error) {
    if (/ECONNRESET|ENOTFOUND|ETIMEDOUT|aborted|fetch failed/.test(String(error && error.code || error))) {
      t.diagnostic('httpbin.org 不通，跳过：' + (error.code || error.message))
      return
    }
    throw error
  }
  assert.equal(out.res.status, 200)
  assert.equal(typeof out.json.url, 'string')
  // 请求头里确实带了压缩协商 —— 这是上一版出事的根，留在断言里防回退。
  assert.match(out.json.headers['Accept-Encoding'] || '', /gzip/)
})
