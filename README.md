# dsh-codearts-board

华为云 CodeArts（码道）看板：**积分余额 / 每日签到 / 多账号选号 / 用量账本 / 输入预算闸门**，外加把 CodeArts 注册成 DSH 的一个 LLM provider。

只读签名直连 `snap-access` 网关（SDK-HMAC-SHA256），不复制任何 CodeArts 业务逻辑。凭据只从环境变量或 `$DSH_HOME` 下的凭据文件读，不进日志、不进响应、不进任何落盘产物；界面里永远只出现 AK 前 4 位加星号。

```
dsh plugin --profile web add github:ymtao0908-lgtm/dsh-codearts-board
```

装完重启那个 profile 即可，卡片出现在插件面板里。

发布前自检（七项：语法 / 全量测试 / 清单自洽 / 打包内容 / 敏感串 / 副本一致性 / 网络）：

```bash
bash scripts/preflight.sh
```

26 个文件、182 个用例（`check()` 136 + `test()` 46），约 600 条断言语句。绝大多数不碰网络，少数几条**必须**碰真网络（见下）。

- `overshoot-shrink.test.mjs` —— 自救算式、分段语义、接线结构、账本字段
- `overshoot-e2e.test.mjs` —— 注入假传输层跑完整 `stream()`：81001 → 裁小 → 重发 → 拿到正文；连撞两次只重试一次；已吐正文不重发
- `estimate-scale.test.mjs` / `worst-ratio-restore.test.mjs` —— 系数校准与落盘恢复
- `worst-ratio-decay.test.mjs` —— 系数回落：三条规矩、证明值不被削、落盘与恢复顺序
- `e2e-token-gate.test.mjs` —— `/e2e` 的 token 门：判定顺序、token 不进响应、不落盘

两条测试真发网络请求，这是设计如此、不是遗漏：`dns-fallback.test.mjs` 要验「系统解析器坏了能不能绕开」（真问 223.5.5.5 与 httpbin.org），`fetch-decompress.test.mjs` 要验 gzip/br 解压（真打 httpbin.org，拿不到压缩体就标记跳过）。它们在断网或刚开机 DNS 未就绪时会红，判据写在文件头的「网络前提探测」那段里。

关键判据都做过变异验证（把实现改回旧写法，测试必须变红）。

---

## 配置

凭据二选一：

1. 环境变量 `CODEARTS_AK` / `CODEARTS_SK`
2. `$DSH_HOME/.codearts-aksk.json`，形状：

```json
{ "accounts": [ { "name": "主号", "ak": "…", "sk": "…" } ] }
```

模型开关存在 `$DSH_HOME/.codearts-models.json`，界面上的勾选框写的就是它。

`$DSH_HOME` 的解析顺序：环境变量 → `%USERPROFILE%\.dsh` → `%USERPROFILE%`。

---

## 与上游的关系

这个插件在 adapter 边界上认了几种宿主分类器不认的超窗措辞（`input token limit is …`、`Tokenizer encode failed`），并把它们归成 `CONTEXT_WINDOW_EXCEEDED`，从而能走自救。

上游的分类器目前只认 `context length/window` 这类措辞。相关讨论：[#3399](https://github.com/deepseek-ai/deepseek-harness/discussions/3399)（`Input token exceed the limit`）、[#14231](https://github.com/deepseek-ai/deepseek-harness/discussions/14231)（`Input too long: model limit N`）、[#6361](https://github.com/deepseek-ai/deepseek-harness/discussions/6361)（中文密集会话）、[#10953](https://github.com/deepseek-ai/deepseek-harness/discussions/10953)（CJK 低估约 30%）。

本插件对应的实测报告：[#15237](https://github.com/deepseek-ai/deepseek-harness/discussions/15237) —— 两条 ModelArts 报文的确切形态、`Tokenizer encode failed` 这个分词阶段变体，以及反推下界就地重发的完整实现与护栏。

---

## 许可

MIT
