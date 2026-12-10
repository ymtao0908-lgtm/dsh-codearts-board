# 贡献

## 这个仓库接受什么

- **Issue / Discussion**：报错、需求、实测数据 —— 都欢迎。
- **Pull Request**：小修可以直接提；改动超过 ~50 行、或动到 `lib/adapter.js` 的闸门/超窗/
  自校准那几段，请先开 issue 说清「测了什么、为什么这么改」，避免白做。

## 提交前必须跑

```bash
bash scripts/preflight.sh
```

八项检查：语法、全量测试、清单自洽、打包内容、敏感串、与工作副本比对、网络连通性、守卫有效性。

最后一项 `check-guards.mjs` 会把代码里被测试守着的字符串改成相近但错误的写法，
跑一遍测试；测试没红就是假守卫。**加了新断言就顺手往它的 `MUTATIONS` 里加一行** ——
不加的话，那条断言到底守不守得住，没人知道。
任何一项红都别提 PR。

> 关于第 6 项「与工作副本比对」：如果你只有一个副本（直接 clone 下来开发），
> 它会因为找不到 `D:/dsh/plugins/dsh-codearts-board` 而跳过，不影响。

## 测试的写法

这个仓库的测试**不引第三方框架**，每个文件自己跑、自己报数：

```js
const results = []
function check(name, fn) { ... }
check('说清这条断言守的是什么', () => {
  assert.equal(actual, expected, '失败时要说人话，不是 expected 1 got 2')
})
console.log(`${results.length - failed}/${results.length} passed`)
if (failed > 0) process.exit(1)
```

几条约定：

- **一条断言只守一件事**，名字写成人话（「缓冲没满 → 不衰减」比「test decay 1」有用）。
- **判据要能咬住变异**：写完把实现改回旧写法跑一遍，必须变红。红了才算这条测试真的在守。
- **别把「环境问题」和「代码问题」混成一条**。需要真网络的用例要自己判前提，
  不通时 `t.diagnostic(...)` 后返回，而不是硬失败 —— 见 `test/dns-fallback.test.mjs`
  文件头的「网络前提探测」。
- **模块级状态要小心**。`inputBudgetStats` 不在 adapter 实例里，是模块级的；
  同文件里后一条测试会看到前一条改过的值。

## 改闸门/超窗那几段时

`lib/adapter.js` 里输入预算那一段有历史包袱，改之前请读这几处注释：

- `INPUT_HEADROOM_RATIO` —— 为什么余量分「窗口按比例」和「估算侧放大」两段
- `inputEstimateScale` —— 为什么放大系数作用在估算值上而不是窗口上
- `decayWorstRatio` —— `worstRatio` 的两个来源，以及为什么证明值不许被衰减
- `applyOvershootShrink` —— 超窗自救的五条护栏

改完请跑一遍 `node test/run-all.mjs`，**至少** `overshoot-shrink` / `overshoot-e2e` /
`estimate-scale` / `worst-ratio-decay` / `gate` 五个文件要全绿。

## 发版

1. 改 `package.json` 的 `version`
2. 在 `CHANGELOG.md` 顶部加一节（`check-manifest` 会校验两处版本号一致）
3. `bash scripts/preflight.sh`
4. `git tag vX.Y.Z && git push --tags`
