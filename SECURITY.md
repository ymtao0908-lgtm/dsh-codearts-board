# 安全策略

## 报漏洞

请不要开公开 issue。用 GitHub 的 [Private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)
（仓库 Security 标签页 → Report a vulnerability），或者直接联系仓库维护者。

请带上：影响的路由 / 函数、复现步骤、你观察到的现象。**不要**附真实 AK/SK、真实账号、
真实积分余额截图。

## 这个插件的信任边界

理解这几条，比读一遍代码更快：

| 边界 | 事实 |
| --- | --- |
| 凭据从哪来 | 只从环境变量 `CODEARTS_AK/SK` 或 `$DSH_HOME/.codearts-aksk.json` 读 |
| 凭据去哪 | 只用于给 `snap-access` 网关签名；**不进日志、不进响应、不落盘** |
| 界面显示什么 | AK 前 4 位 + 星号，别的什么都没有 |
| 路由绑在哪 | 由宿主决定（默认回环）。插件自己不监听端口 |
| 谁会调这些路由 | 同源的看板前端；跨源请求被 `originTrusted` 挡掉 |

## 已知的攻击面与已做的处置

### `/e2e` 自检探针会花钱

这条路走真实 `llm.stream()`，会消耗积分。**原来它没有鉴权** —— `originTrusted` 只看
`Origin` 头，而浏览器发 `<img src>` 这类不需要读响应的请求时**不带** `Origin`，
于是任何网页写一行标签就能让本机花钱。

0.3.0 起要求 `?k=<token>`：token 每次启动随机生成（`randomUUID()`），只打在启动日志里，
不落盘、不进任何响应。

### 长上下文里的凭据

`lib/index.js` 的注释里出现过示例路径，但**没有**任何真实 AK/SK。CI 会扫
`HST…` / `AKIA…` / `sk-…` / 手机号 / 本机绝对路径，命中即失败。

### 网关返回的错误正文

上游的 4xx 正文会进日志（用于诊断），但 `signRequest` 之前就把 AK 排除在 URL 之外，
签名只在 header 里。日志里能看到的是错误码与提示，不是密钥。

## 不做什么

- 不绕过验证码，不把密码/短信验证码写进任何脚本或配置
- 不为了「保持在线」提高请求频率去试探风控边界
- 不收集、不上传任何用户数据；账本只落本机
