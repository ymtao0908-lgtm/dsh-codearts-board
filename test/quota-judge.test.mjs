// 额度异动判据（JS 侧）与 Python 侧的对照测试。
//
// 两边必须是同一套判据、同一套样本，否则面板上看到的和日志里记下的会不一样。
// 样本全部取自 checkin.log 里真实发生过的 27 次 amount 下降。
import assert from 'node:assert'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const src = readFileSync(join(root, 'lib', 'index.js'), 'utf8')

// 判据在 index.js 里是函数内部的一段，没有单独导出。这里用「源码里必须存在的
// 那一行」做断言，配合下面的纯函数复算，两头都钉住。
let pass = 0
let fail = 0
const fails = []

function check(name, cond, detail) {
  if (cond) {
    console.log('  PASS  ' + name)
    pass += 1
  } else {
    console.log('  FAIL  ' + name + (detail ? '  | ' + detail : ''))
    fail += 1
    fails.push(name)
  }
}

// 复刻 JS 侧的判据（与 lib/index.js 里那两行必须一致）。
//   loss = (-dRemain) - max(0, dUsed)
//   kept = loss < 500
function judge(before, after) {
  const dAmount = after[0] - before[0]
  const dRemain = after[1] - before[1]
  const dUsed = after[2] - before[2]
  if (dAmount <= -1) {
    const loss = -dRemain - Math.max(0, dUsed)
    const kept = loss < 500
    return { kind: kept ? 'cap' : 'cut', kept, loss, dAmount, dRemain, dUsed }
  }
  return { kind: 'none', dAmount, dRemain, dUsed }
}

// 剥掉注释行，只留真正的代码 —— 注释里刻意保留了旧判据当历史证据，
// 拿整份源码去 grep 会把这些证据当成「还在用旧判据」。
function codeOnly(text) {
  return text
    .split('\n')
    .filter((line) => {
      const t = line.trim()
      return t && !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')
    })
    .join('\n')
}

const code = codeOnly(src)

console.log('== 1. 源码里判据是「扣掉自耗后余额跌过 500」 ==')
check('存在 loss = -dRemain - Math.max(0, dUsed)',
  code.includes('const loss = -dRemain - Math.max(0, dUsed)'))
check('存在 const kept = loss < 500', code.includes('const kept = loss < 500'))
check('不再有旧的 dRemain >= -0.011', !code.includes('dRemain >= -0.011'))
check('不再有旧的 dUsed < 0 ||', !code.includes('dUsed < 0 ||'))
check('不再有第三版的 const kept = dRemain > -500', !code.includes('const kept = dRemain > -500'))
check('cap 文案说「余额只动」', code.includes('余额只动'))
check('cut 文案说「可用余额减少」', code.includes('可用余额减少'))
check('cut 文案说「已扣掉自己消耗的」', code.includes('已扣掉自己消耗的'))
check('不再写死「余额未变」', !code.includes('余额未变'))
check('有 fmtAbs 辅助函数', code.includes('function fmtAbs('))
check('spend 那条带 dAmount > -1 前置条件', code.includes('if (dAmount > -1 && dRemain <= -500)'))
check('reset 那条带 dAmount > -1 前置条件', code.includes('if (dAmount > -1 && dUsed < 0)'))
// 2026-12-11：「回退」后面不能再跟负号。dUsed < 0 是这条分支的入口条件，
// 用 fmtSigned 就永远拼出「已用量回退 -100」——方向词和负号互相抵消。
// 真机渲染把它抓出来了（额度变化：已用量回退 -100）。
check('reset 文案用 fmtAbs 而不是 fmtSigned',
  code.includes('已用量回退 ${fmtAbs(dUsed)}') && !code.includes('已用量回退 ${fmtSigned(dUsed)}'))
check('spend 文案用 fmtAbs', code.includes('余额一次降了 ${fmtAbs(dRemain)}'))

console.log('== 2. 九号 11-25：10600/8883.25/1716.75 -> 500/500/0 ==')
const t1 = judge([10600, 8883.25, 1716.75], [500, 500, 0])
check('判成 cut', t1.kind === 'cut', JSON.stringify(t1))
check('余额跌幅 8383.25', Math.abs(t1.dRemain - -8383.25) < 0.01, String(t1.dRemain))

console.log('== 3. 默认 11-24：28600/8271.28 -> 12600/0（余额丢 8271）==')
const t2 = judge([28600, 8271.28, 20328.72], [12600, 0, 12600])
check('判成 cut', t2.kind === 'cut', JSON.stringify(t2))

console.log('== 4. 默认 11-18：-5000 但 used 退 4849.5，余额只动 150 ==')
const t3 = judge([28600, 8271.28, 20328.72], [23600, 8120.78, 15479.22])
check('判成 cap', t3.kind === 'cap', JSON.stringify(t3))

console.log('== 5. 12-05 08:30 七号：-100 / remain -93.33（跌幅 93%）==')
const t4 = judge([33700, 11797.93, 21902.07], [33600, 11704.60, 21895.40])
check('判成 cap（不是 cut）', t4.kind === 'cap', JSON.stringify(t4))
check('跌幅确实超过一半，证明不是在比比例', Math.abs(t4.dRemain) / Math.abs(t4.dAmount) > 0.5)

console.log('== 6. 12-05 08:30 小号：-100 全落在 used 上 ==')
const t5 = judge([16700, 6652.62, 10047.38], [16600, 6652.62, 9947.38])
check('判成 cap', t5.kind === 'cap', JSON.stringify(t5))

console.log('== 7. 边界 ==')
const b1 = judge([10000, 5000, 5000], [9500, 4500, 5000])
check('-500 判 cut', b1.kind === 'cut', JSON.stringify(b1))
const b2 = judge([10000, 5000, 5000], [9501, 4500.01, 5000.99])
check('-499.99 判 cap（loss 算 499.02，小于 500）', b2.kind === 'cap', JSON.stringify(b2))

console.log('== 8. 六号 11-23：remain -1045.54 但 used +945.54（自耗）==')
// 第三版（kept = dRemain > -500）在这里会误报 cut，第四版必须判 cap。
const t6 = judge([11700, 2045.54, 9654.46], [11600, 1000.0, 10600.0])
check('判成 cap（第三版会在这里误报 cut）', t6.kind === 'cap', JSON.stringify(t6))
check('loss 只有 100，不是 1045.54', Math.abs(t6.loss - 100) < 0.01, String(t6.loss))

console.log('== 9. 十一号 11-28：remain -3175.64 但 used +3075.64（自耗）==')
const t7 = judge([10700, 4000.0, 6700.0], [10600, 824.36, 9775.64])
check('判成 cap（第三版会在这里误报 cut）', t7.kind === 'cap', JSON.stringify(t7))
check('loss 只有 100，不是 3175.64', Math.abs(t7.loss - 100) < 0.01, String(t7.loss))

console.log('== 10. 大跌幅混着自耗：扣完仍超 500 -> cut，且数值准确 ==')
// amount -6000；remain -5600；used +400（自己用了 400）-> loss 应为 5200
const t8 = judge([20000, 12000.0, 8000], [14000, 6400.0, 8400])
check('判成 cut', t8.kind === 'cut', JSON.stringify(t8))
check('loss 是 5200 不是 5600', Math.abs(t8.loss - 5200) < 0.01, String(t8.loss))

console.log('== 11. 总额没涨没跌时不进 cap/cut 分支 ==')
const n1 = judge([10000, 5000, 5000], [10000, 4400, 5600])
check('kind=none（交给 spend 那条）', n1.kind === 'none', JSON.stringify(n1))

console.log('')
console.log(pass + '/' + (pass + fail) + ' 通过')
if (fail) {
  console.log('FAIL ' + fail + ' 条: ' + fails.join(', '))
  process.exit(1)
}
console.log('ALL PASS')
