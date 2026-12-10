#!/usr/bin/env bash
# 发布前自检：把「发出去会出事」的那些点全部跑一遍。
#
# 为什么要有它：这个仓库有两份副本（工作副本 D:\dsh\plugins\dsh-codearts-board
# 与发布副本 _pubstage），曾经各改一部分、各自跑测试都绿，发出去缺功能。
# 所以发布前不是「跑一下 npm test」，而是下面这一整套。
#
# 用法：
#   bash scripts/preflight.sh            # 网络不通时跳过，不算失败
#   bash scripts/preflight.sh --strict   # 网络不通也算失败
#
# 退出码 0 = 可以发；非 0 = 别发，先看上面哪一步红了。

set -u
cd "$(dirname "$0")/.." || exit 1
ROOT="$(pwd)"
FAIL=0
step() { printf '\n\033[1m== %s\033[0m\n' "$1"; }
ok()   { printf '  \033[32mOK\033[0m  %s\n' "$1"; }
bad()  { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=1; }

# ── 1. 语法 ────────────────────────────────────────────────────────
step "1. 语法检查"
for f in lib/*.js scripts/*.mjs; do
  if node --check "$f" 2>/dev/null; then ok "$f"; else bad "$f 解析失败"; fi
done

# ── 2. 全量测试 ────────────────────────────────────────────────────
step "2. 全量测试"
if out=$(node test/run-all.mjs 2>&1); then
  ok "$(echo "$out" | tail -1)"
else
  echo "$out" | grep -E "^(FAIL|✗)" | head -10
  bad "测试未全绿"
fi

# ── 3. 清单自洽 ────────────────────────────────────────────────────
step "3. 清单自洽"
if node scripts/check-manifest.mjs; then :; else bad "清单不自洽"; fi
if node scripts/check-readme-numbers.mjs; then :; else bad "README 数字与代码不符"; fi
if node scripts/check-workflow-yaml.mjs; then :; else bad "workflow YAML 有语法坑"; fi

# ── 4. 打包内容 ────────────────────────────────────────────────────
step "4. 打包内容"
PACK=$(npm pack --dry-run 2>&1)
for f in lib/index.js lib/client.js cordis.patch.yml README.md LICENSE CHANGELOG.md; do
  if echo "$PACK" | grep -q "$f"; then ok "含 $f"; else bad "缺 $f"; fi
done
for pat in '\.bak' 'backups/' '\.data/' 'baseline-'; do
  if echo "$PACK" | grep -qE "$pat"; then bad "包里混进了 $pat"; else ok "不含 $pat"; fi
done
echo "$PACK" | grep -E "total files|package size" | sed 's/^/  /'

# ── 5. 敏感串 ──────────────────────────────────────────────────────
#
# ⚠️ **不要过滤注释行**（2026-12-09 踩到）。
# 上一版这里写的是 `| grep -v ':[0-9]*: *//'`，本意是「注释里提到路径不算」。
# 但凭据最常出现的位置**恰恰就是注释** —— 调试时随手贴一行、忘了删。
# 实测：往 adapter.js 末尾加 `// 假的 HST 凭据：HSTAKEXAMPLE…`，
# 带过滤器的版本 MISSED，不带过滤器的 CAUGHT。
# 所以现在的判据是：命中就算，不看它是不是注释。宁可多报，人工看一眼。
step "5. 敏感串扫描"
HITS=$(grep -rnE 'HST[A-Z0-9]{10,}|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9]{20,}|187[0-9]{8}|D:\\dsh-home|C:\\Users\\[0-9]' \
  lib/ locale/ scripts/ .github/ README.md CHANGELOG.md CONTRIBUTING.md SECURITY.md cordis.patch.yml package.json 2>/dev/null || true)
if [ -z "$HITS" ]; then ok "无凭据/手机号/本机绝对路径"; else echo "$HITS" | head -5; bad "发现可疑串"; fi

# ── 6. 与工作副本比对（可选）────────────────────────────────────────
step "6. 与工作副本比对"
WORK="${CODEARTS_WORK_COPY:-D:/dsh/plugins/dsh-codearts-board}"
if [ -d "$WORK" ]; then
  DIFF=$(node scripts/diff-copies.mjs "$ROOT" "$WORK")
  if [ -z "$DIFF" ]; then ok "与工作副本一致"; else echo "$DIFF" | sed 's/^/  DIFF /' | head -10; bad "两份副本已分叉（先合再发）"; fi
else
  ok "没有工作副本，跳过"
fi

# ── 7. 网络连通性 ──────────────────────────────────────────────────
step "7. 网络连通性"
if node -e 'require("dns").lookup("httpbin.org",(e)=>process.exit(e?1:0))' 2>/dev/null; then
  ok "httpbin.org 可解析"
else
  if [ "${1:-}" = "--strict" ]; then bad "httpbin.org 不可达（--strict）"; else ok "httpbin.org 不可达（非严格模式，跳过）"; fi
fi

# ── 8. 守卫有效性 ──────────────────────────────────────────────────
# 把测试声称守着的字符串改坏，看测试是否真的变红。
# 「写了断言」不等于「守住了」—— 本轮实测逮到两处假守卫：
#   · 失败信息写「应是『去活动页 →』」，断言只查 includes('去活动页')
#   · /命中率\s*75%/ 会匹配「缓存命中率 75%」
# 两处都是说得比做的严，比没有守卫更糟：看日志的人会以为守住了。
step "8. 守卫有效性"
if node scripts/check-guards.mjs > /tmp/guards.log 2>&1; then
  ok "$(grep -o '守卫有效性：.*' /tmp/guards.log)"
else
  sed -n '/✗/p' /tmp/guards.log | head -5
  bad "有假守卫（见上）"
fi

printf '\n'
if [ "$FAIL" = "0" ]; then
  printf '\033[32m全部通过，可以发。\033[0m\n'
  exit 0
else
  printf '\033[31m有检查未通过，先别发。\033[0m\n'
  exit 1
fi
