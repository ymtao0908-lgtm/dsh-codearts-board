# 已退役的测试

这里的东西不再被 `node test/run-all.mjs` 执行 —— 聚合入口只扫 `test/` 本层目录
（`readdirSync(here)` 不递归，只认 `*.test.mjs`），放进子目录就被忽略。
文件留着是为了留档：它测过什么、为什么不再测，都写在下面。

## checkin-lock.test.mjs —— 2026-11-28 退役

它测的是「签到互斥锁」：`CHECKIN_LOCK_NAME`、`acquireCheckinLock`、
`releaseCheckinLock`、`checkinBusyMessage`、`recordLastCheckin`（锁文件用 `'wx'` 建、
6 分钟过期可被顶掉、空文件按 mtime 判、`recordLastCheckin` 的统计字段）。

**这套代码已经不在产品里了。** 2026-11-28 核对：

- 上述标识符在 `lib/index.js`（3244 行）里 0 命中；宽一点的 `[Ll]ock|busy|Busy|lastCheckin`
  也 0 命中；
- 整个插件目录（排除 node_modules，含所有 `backups/` 副本）只有这个测试文件自己提到它们
  → 连被删掉的旧版本都没留档；
- 领取逻辑现在内联在 `async function checkinOne(credential)`（`lib/index.js:2315`，
  注释写着「从原来的 /checkin 路由整段搬出来」），`POST /plugins/dsh-codearts-board/checkin`
  路由（`:2481`）**没有任何并发互斥**。

所以它不是「锚点过期、改改就能活」，是「测的东西被删了」。测试自己抛的是
`throw new Error('extract failed')`（原第 14 行），因为
`src.indexOf('const CHECKIN_LOCK_NAME = ')` 返回 -1。

如果以后把锁加回来：从 `test/_retired/` 挪回 `test/`，按新的实现重设锚点或改成
走正式导出（`forTest`），然后跑一遍 `node test/run-all.mjs` 确认。

## 顺带记一笔（不改代码，只做记录）

同一份 payload 里的「领取判据」还有一处历史包袱：`lib/index.js` 的
`findDailyCheckin` 注释里写着 11-14、11-18 两次选错活动的现场，现在靠
`[claimable → 含「每日/每天/daily」→ 非终态 → 金额大]` 四层排序兜住；
这部分现在有 `test/claim-flow.test.mjs` 盯着，别再让它退化。