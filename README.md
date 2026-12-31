# dsh-codearts-board

[![test](https://github.com/ymtao0908-lgtm/dsh-codearts-board/actions/workflows/ci.yml/badge.svg)](https://github.com/ymtao0908-lgtm/dsh-codearts-board/actions/workflows/ci.yml)
[![release](https://img.shields.io/github/v/release/ymtao0908-lgtm/dsh-codearts-board?label=release)](https://github.com/ymtao0908-lgtm/dsh-codearts-board/releases)
[![license](https://img.shields.io/github/license/ymtao0908-lgtm/dsh-codearts-board)](https://github.com/ymtao0908-lgtm/dsh-codearts-board/blob/main/LICENSE)

华为云 CodeArts（码道）看板：**积分余额 / 每日签到 / 多账号选号 / 用量账本 / 输入预算闸门**，外加把 CodeArts 注册成 DSH 的一个 LLM provider。

**English** — a DSH plugin that turns 华为云 CodeArts (码道) into a dashboard: credit balance, the daily check-in campaign, multiple accounts side by side, a usage ledger, and an input-size gate before a request can burn credits. It also registers CodeArts as an LLM provider inside DSH. It does not copy CodeArts' UI or business logic: every request goes to the signed `snap-access` gateway with a read-only HMAC signature (`SDK-HMAC-SHA256`). Credentials are read from env vars or a file under `$DSH_HOME`, never written to logs or responses, and the UI shows at most the first four characters of an access key. Zero runtime dependencies. MIT.

只读签名直连 `snap-access` 网关（SDK-HMAC-SHA256），不复制任何 CodeArts 业务逻辑。凭据只从环境变量或 `$DSH_HOME` 下的凭据文件读，不进日志、不进响应、不进任何落盘产物；界面里永远只出现 AK 前 4 位加星号。

```bash
# 跟最新发布（推荐：可复现，不会跟着 main 漂）
dsh plugin --profile web add github:ymtao0908-lgtm/dsh-codearts-board#v0.3.8

# 跟 main（要最新改动时用；可能包含未发版的内容）
dsh plugin --profile web add github:ymtao0908-lgtm/dsh-codearts-board
```

装完重启那个 profile 即可，卡片出现在插件面板里。

发布前自检（八项：语法 / 全量测试 / 清单自洽 / 打包内容 / 敏感串 / 副本一致性 / 网络 / 守卫有效性）：

```bash
bash scripts/preflight.sh
```

---

## 它能做什么

| 能力 | 说明 |
| --- | --- |
| 积分看板 | 余额、今日消耗、签到状态；一键领每日 1000 分（幂等：不可领就不发请求）；个别号可标 `skip_checkin` 不参与签到 |
| 多账号 | 账号池 + 按余额选号；积分耗尽的号自动标 0 并换下一个，同一轮重发，用户看不到失败 |
| 用量账本 | 每次请求的入/出/缓存命中/思考 token、耗时、TTFT、排队时长，按天/号/模型汇总 |
| 模型开关 | 抓网关全量目录，勾选决定哪些进下拉；带倍率与单价，存盘即生效、不用重启 |
| 输入预算闸门 | 按「真实 token 预算 ÷ 估算放大系数」裁剪历史，估算系数随实测自动校准、并在样本不再支撑时**自动回落** |
| 超窗自救 | 上游回输入超窗时，当场反推下界、裁小、重发一次，而不是整轮失败 |

九个路由（`/plugins/dsh-codearts-board/` 下）：`status` `checkin` `probe` `accounts` `orphans` `usage` `models` `dns` `e2e`。

其中 `/e2e` 是自检探针，会**真发一次上游请求并扣积分**，所以要求 `?k=<token>`。token 每次启动随机生成，只打在插件启动日志里（`[dsh-codearts-board] e2e 自检 token: ...`），不落盘、不进任何响应。

---

## 输入预算闸门：这一版在解决什么

CodeArts 网关的输入硬墙是 `1048576` token，超了回：

```
InferHub.ModelArts.81001.400: input token limit is 1048576
```

麻烦在于**上游不给 usage**。所以「真实 token 是多少」测不到，只能估。而估算器在中文和 JSON 上系统性偏低，偏低就要么白裁历史、要么撞墙。

这个插件的处理分三层：

**1. 估算侧放大系数（不是窗口余量）**

误差是估算器的属性，不是窗口的属性。按窗口留百分比，窗口越大留的绝对值越多、小窗口又不够。所以改成对**估算值**乘一个系数：

```
估算侧预算 = (窗口 − 输出预留 − 2% 边角) ÷ 系数
```

系数下限 1.2（初版用来覆盖 2026-12-06 观测到的 1.1667），进程内采到更坏的比值就 `×1.05` 抬到它之上，上限 1.5。本机实测最坏已到 **1.2126**，此时系数自动抬到 1.2733。

**2. 按体积分段取系数**

实测比值随体积非线性（括号里是它落在哪一段）：52 万 → 1.087（400k-700k 段）、65 万 → 1.023（400k-700k 段）、75–80 万 → 1.21（gte-700k 段）。拿 75 万档的 1.2126 去卡一次 52 万的请求，等于凭空多裁约 11% 的可用预算。

注意 65 万档（1.023）比 52 万档（1.087）**更小** —— 比值不是随体积单调上升的，中间有一段明显回落。这也是分四段而不是分两段的原因：两段会把 52 万和 65 万强行并成一档，取两者最大值，反而比不分段更保守。

所以分四段（`lt-150k` / `150k-400k` / `400k-700k` / `gte-700k`），**只许放宽**：段内样本不足 2 条退回全局、取 `min(全局, 本段)`、且必须真的多留了消息（`keptGain > 0`）才计数。

**3. 超窗之后就地自救**

撞墙那一刻能确定「真实 > 上限」，于是反推下界：

```
impliedFloor = 上限 ÷ 这一发的估算体积
```

按下界 ×1.05 抬系数，同时叠一道 15% 保险步进（下界是推出来的，估算器在长 payload 上可能非线性），两者取更小的预算重裁后重发一次。HTTP 400 与 SSE 流内两条通道都接；流内那条要求「一个字都没交付」才允许重发，否则用户会看到两份内容。

三条护栏：本轮只重发一次、重裁后仍塞不下就放弃、放弃时把失败原因钉进账本（前端据此标「已自救」而不是红色故障）。

**系数会回落**（2026-12-09 加）。原来 `worstRatio` 只涨不跌，记的是历史最大值而不是「现在大概低估多少」。样本滚出 40 条环形缓冲之后两者就分叉了 —— 本机实测：`worstRatio` 1.2126，而缓冲里的最大值只有 1.1197，代价是**每次请求白裁 6.1% 的可用上下文**。现在的规矩是：缓冲满、且 `缓冲最大值 × 1.05` 明显低于当前值时回落，下限仍是 1.2。有超窗自救兜底之后，保守的边际收益已经被自救吃掉，它的代价还在全额支付 —— 所以这笔交易要反过来。

但 `worstRatio` 其实有**两个来源**，量纲不同，不能一起衰减：

- **测量值**：某次请求的 `actual/estimated`。样本滚出 40 条缓冲就失去支撑，该回落。
- **证明值**：超窗时反推的 `limit/estimated`。这是上游亲口否证过的事实 —— 「这一发就是超了」，它不随样本滚出而失效。

所以证明值单独记成 `provenFloor`，衰减的地板取 `max(缓冲最大值 × 1.05, 1.2, provenFloor)`。

这条是踩出来的：第一版衰减只看了样本，把线上一个 1.4444 的证明值削到了 1.2288。下一发同尺寸请求会再撞一次超窗 → 自救重发 → 又抬回 1.4444 → 40 条样本后又衰减，形成以样本窗口为周期的振荡，每次振荡白付一次超窗重发。

---

## 账本与观测

`/models` 的 `inputBudgetStats` 直接回答这些问题，不用翻日志：

```
calls / trimmedCalls / lastTrim            闸门动过几次、最近裁了多少
worstRatio / restoredRatio                 实测低估幅度，以及它有没有跨重启接回来
decays / lastDecay                         系数回落过几次、从多少回落到多少、凭什么（2026-12-09 加）
provenFloor                                上游反推证明过的下界 —— 衰减的地板，不许被样本削掉
estimateScale.{floor,cap,current}          系数现在多保守
overshootShrinkCalls / lastOvershootShrink 超窗自救救过几次、哪条通道、前后系数
bandRelaxCalls / lastBandRelax             分段放宽真的生效过几次、多留几条
overDeclared.{risky,benign}                发得比模型自报窗口还大的次数（分真风险/已证伪）
lastDowngrade                              撞 504 后静默换过模型的那一次
lastTurn                                   上轮思考字数、等正文多久、思考占输出比例
```

这些都进落盘指纹，热重载和重启都不丢。

---

## 测试

```bash
npm test
```

31 个文件、211 个用例（`check()` 154 + `test()` 57），657 条 assert+eq 断言，另有 38 条「FAIL + process.exit」式守卫（`render-card` 那套风格）。绝大多数不碰网络，少数几条**必须**碰真网络（见下）。

- `overshoot-shrink.test.mjs` —— 自救算式、分段语义、接线结构、账本字段
- `overshoot-e2e.test.mjs` —— 注入假传输层跑完整 `stream()`：81001 → 裁小 → 重发 → 拿到正文；连撞两次只重试一次；已吐正文不重发
- `estimate-scale.test.mjs` / `worst-ratio-restore.test.mjs` —— 系数校准与落盘恢复
- `worst-ratio-decay.test.mjs` —— 系数回落：三条规矩、证明值不被削、落盘与恢复顺序
- `e2e-token-gate.test.mjs` —— `/e2e` 的 token 门：判定顺序、token 不进响应、不落盘
- `route-admission.test.mjs` —— 路由准入：宿主拒绝就到不了 handler、老宿主退回 origin 校验不锁死看板、`webServer.register` 只允许一处（防旁路注册）、`connection` 不许进 `inject`
- `ide-login.test.mjs` —— IDE 登录态的纯函数：过期时间解析、AK 掩码边界
- `sign-request.test.mjs` —— 签名只有一份实现、query 排序、对 body/SK 敏感

两条测试真发网络请求，这是设计如此、不是遗漏：`dns-fallback.test.mjs` 要验「系统解析器坏了能不能绕开」（真问 223.5.5.5 与 httpbin.org），`fetch-decompress.test.mjs` 要验 gzip/br 解压（真打 httpbin.org，拿不到压缩体就标记跳过）。它们在断网或刚开机 DNS 未就绪时会红，判据写在文件头的「网络前提探测」那段里。

关键判据都做过变异验证（把实现改回旧写法，测试必须变红）。

---

## 路由准入

本插件在本机回环地址上注册 9 条 HTTP 路由（`/plugins/dsh-codearts-board/…`），只服务卡片自己。0.3.8 起，每条路由在进 handler 之前先过宿主的连接准入：

```js
const rejection = ctx.connection.requestRejection(req)   // 拒绝给状态码，放行给 undefined
```

这是宿主 `dsh-client-connection` 自己的判定（先跑宿主的 Host/Origin 栅栏，再要求请求带着已认证的浏览器会话或已注册的 API peer），比插件自己读请求头硬。判据来自本机宿主源码 `node_modules/@deepseek-ai/dsh-client-connection/lib/index.js:737`，用法与宿主自带插件一致（`dsh-experimental-inspector` 同样调这一句）。

为什么还要接它，原来不是有 origin 校验吗：`originTrusted()` 看的是 `Origin` 头对不上 `Host`，而浏览器发 `<img src>` 这类请求**不带 Origin**——`/e2e` 就是因为这个单独加了启动期随机 token 门（它一次要真花上游积分）。插件自己判不出「这条连接是不是宿主认证的」，宿主判得出。

三层关系，不是替换：

| 层 | 谁判 | 挡什么 |
| --- | --- | --- |
| 宿主准入 | `ctx.connection.requestRejection` | 页面之外来的请求（身份不明一律 401/403） |
| origin 校验 | 本插件 `originTrusted()` | 跨源页面发的带 Origin 的请求 |
| token 门 | 本插件，仅 `/e2e` | 不带 Origin 的标签式触发（会花钱那条） |

两个刻意的取舍，写在这里免得被当成漏洞：

- **老宿主不 fail-closed。** `ctx.connection` 不存在（DSH < 0.2.3）时退回 origin 校验，并在首次命中打一行 `console.warn` 说明退回了。裸 fail-closed 会让这类宿主上整个看板 403，而本插件的路由只服务卡片。
- **`connection` 不进 `inject`。** 声明成硬依赖会让不支持它的宿主直接装不上插件，所以走软取（`ctx.connection` 取不到再试 `ctx.get('connection')`）；`ctx.connection` 自身抛错按拒绝处理，不当成放行。

`test/route-admission.test.mjs` 钉住以上四条，并用源码级断言保证以后没人绕过漏斗（`webServer.register(` 全仓只允许出现在 `safeRegister` 内）。

---

## 配置

凭据二选一：

1. 环境变量 `CODEARTS_AK` / `CODEARTS_SK`
2. `$DSH_HOME/.codearts-aksk.json`，形状：

```json
{ "accounts": [ { "name": "主号", "ak": "…", "sk": "…" } ] }
```

某个号不想让它参与签到（比如余额已经耗尽、只想留着看历史），在它的对象里加 "skip_checkin": true，
面板的「全部领取」（POST /checkin?all=1）与单个领取都会直接跳过它、不再向上游发请求。
这个标记会被原样写回凭据文件，面板上加号/删号不会把它抹掉。

模型开关存在 `$DSH_HOME/.codearts-models.json`，界面上的勾选框写的就是它。

### 关于 `lib/ide-login.js`（静态扫描会点名它，这里先说清）

仓库里带着一份读码道 IDE 本地登录态的代码，插件市场的安全扫描器会把它报成
「Shell 命令执行 / Base64 解码后执行」这类 warning。事实是这样：

- **这条来源已经停用**（2026-11-24 起）。`lib/index.js` 的 `currentIdeCredential()` 无条件 `return null`，
  预热、加号、`/probe` 三处调用全部经过它，所以运行时不会去碰 IDE 的任何文件。
  停用的原因写在函数上方的注释里：用户的号全是长期 AK，而 IDE 那条是同一个账号的临时凭据，
  按 AK 算指纹会被当成第二个账号，面板上留下一个删不掉的「假孤儿」槽位，另外每轮多打两次上游。
- 它**只做本地读**：`%APPDATA%\codearts(-agent)\Local State` 只读；旧版布局的
  `state.vscdb` 用 `readOnly: true` 打开，只 `SELECT` 一条记录；新版读 `secretStorage\*.enc`。
  不写、不删、不改 IDE 的任何东西。
- 主密钥要用 Windows 的 DPAPI 解，node 没有原生绑定，所以借一次 `powershell -NoProfile -NonInteractive`
  调 `ProtectedData::Unprotect`——Base64 只是把密文塞进命令参数，不是「下载来一段代码执行」。
- **不自己续期**，只读 IDE 自己续出来的结果（它的 refresh_token 是单次使用+轮转的，
  两个消费者抢着刷会把 IDE 挤掉登录）。
- 解出来的东西只进进程内缓存：不进日志、不进响应体、不落盘，界面上永远只有 AK 前 4 位加星号。

要恢复这条来源，删掉那行 `return null` 即可，下面的逻辑原样保留；恢复前请先给加号流程补存
`accountId`，否则同一个假孤儿问题会立刻回来。

`$DSH_HOME` 的解析顺序：环境变量 → `%USERPROFILE%\.dsh` → `%USERPROFILE%`。

---

## 与上游的关系

这个插件在 adapter 边界上认了几种宿主分类器不认的超窗措辞（`input token limit is …`、`Tokenizer encode failed`），并把它们归成 `CONTEXT_WINDOW_EXCEEDED`，从而能走自救。

上游的分类器目前只认 `context length/window` 这类措辞。相关讨论：[#3399](https://github.com/deepseek-ai/deepseek-harness/discussions/3399)（`Input token exceed the limit`）、[#14231](https://github.com/deepseek-ai/deepseek-harness/discussions/14231)（`Input too long: model limit N`）、[#6361](https://github.com/deepseek-ai/deepseek-harness/discussions/6361)（中文密集会话）、[#10953](https://github.com/deepseek-ai/deepseek-harness/discussions/10953)（CJK 低估约 30%）。

本插件对应的实测报告：[#15237](https://github.com/deepseek-ai/deepseek-harness/discussions/15237) —— 两条 ModelArts 报文的确切形态、`Tokenizer encode failed` 这个分词阶段变体，以及反推下界就地重发的完整实现与护栏。

---

## 我还在维护的其它东西

- [dsnovel](https://github.com/ymtao0908-lgtm/dsnovel) —— 中文小说「去 AI 味」打分与定向改写，零依赖，带在线试用页
- [dsh-net-boost](https://github.com/ymtao0908-lgtm/dsh-net-boost) —— GitHub 镜像测速与自动切换，修的是「`github:` 插件装不上」
- [dsh-reasoning-guard](https://github.com/ymtao0908-lgtm/dsh-reasoning-guard) —— 挂在 `llm/stream` 上的五道闸，掐掉卡死的那一次请求

## 许可

MIT
