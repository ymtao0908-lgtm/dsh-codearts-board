// Browser half of dsh-codearts-board: the Plugins-page card.
//
// 三块内容：积分余额、今天用了多少、今日签到按钮。
// 数据全走 host 侧的 /plugins/dsh-codearts-board/*，浏览器一次都不碰华为云。
//
// 手写在 lazy-CJS bundle 协议里（window.__ModuleLoader__.load + factory
// 返回 cordis 插件导出），所以没有构建步骤。只 require('react')。
//
// 降级原则：凭据没配、网关超时、字段缺失 —— 每一种都渲染出东西，0 报错。
// 卡片宁可说「不知道」，也不能白屏。
window.__ModuleLoader__.load({
  id: 'dsh-codearts-board',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    var PACKAGE_NAME = 'dsh-codearts-board';
    var ROUTE_BASE = '/plugins/dsh-codearts-board';
    var STATUS_URL = ROUTE_BASE + '/status';
    var CHECKIN_URL = ROUTE_BASE + '/checkin';
    var ACCOUNTS_URL = ROUTE_BASE + '/accounts';
    // 2026-10-27：模型开关也走这张卡。GET 读清单、POST 写开关。
    var MODELS_URL = ROUTE_BASE + '/models';
    // 2026-11-21 A4：state 文件里留着、但凭据里已经没有的额度槽位。
    // GET 读清单、POST 清掉（清之前后端会先备份 state 文件）。
    var ORPHANS_URL = ROUTE_BASE + '/orphans';
    // 2026-11-27：本机用量账本。GET 读摘要（今天 / 7 天 / 24 小时 / 按号 / 按模型 / 最近 200 次）。
    // 纯本地读、不打上游；默认收起，展开才请求。
    var USAGE_URL = ROUTE_BASE + '/usage';

    var C_OK = 'var(--dsw-alias-state-success-primary, #22c55e)';
    var C_WARN = 'var(--dsw-alias-state-warn-label, #c2410c)';
    var C_BRAND = 'var(--dsw-alias-state-business-primary, #4176e6)';
    var C_TEXT = 'var(--dsw-alias-label-primary, #0f1115)';
    var C_TEXT2 = 'var(--dsw-alias-label-secondary, #61666b)';
    var C_MUTED = 'var(--dsw-alias-label-tertiary, #81858c)';
    var C_BORDER_SOFT = 'var(--dsw-alias-border-l1, rgba(127,127,127,0.12))';
    var C_LAYER3 = 'var(--dsw-alias-bg-layer-3, rgba(127,127,127,0.07))';
    var C_RADIUS = '10px';
    // 进度条第三档（余额吃紧）用的红。宿主主题里没有现成的「错误」别名被
    // 这段代码用过，所以单独给一个带 fallback 的色值，主题没提供也不会变成透明。
    var C_DANGER = 'var(--dsw-alias-state-error-primary, #dc2626)';

    var TEXT = {
      title: 'CodeArts 签到',
      credits: '积分余额',
      usedToday: '今天用了',
      checkin: '每日签到',
      refresh: '刷新',
      claiming: '领取中…',
      noCredential: '没找到凭据文件',
      unreachable: '连不上华为云网关',
      signRejected: '签名被拒（密钥可能已轮换）',
      student: '学生专属福利（每月一笔，需学生认证，脚本不代领）',
      studentShort: '学生福利',
      accounts: '账号',
    };

    // 加号提交时的忙碌文案。按钮和 flash 都要比对它，写成一个常量，
    // 免得两处字符串打错一个字符就出现「按钮已禁用但文案没变」。
    var ADD_PROBING = '检测中…';

    function num(v, fallback) {
      if (v === null || v === undefined) return fallback;
      var n = typeof v === 'number' ? v : Number(v);
      return isFinite(n) ? n : fallback;
    }

    // 两位小数，但整数不拖 .00。积分本身带小数（华为云返回 5403.32）。
    function r2(n) {
      return Math.round(n * 100) / 100;
    }

    function fmt(v) {
      var n = num(v, null);
      if (n === null) return '--';
      if (Math.abs(n - Math.round(n)) < 0.005) return String(Math.round(n));
      return n.toFixed(2);
    }

    // token 数：1 万以上用 k / M，否则原样。账本专用（2026-11-27）。
    function tk(n) {
      var x = num(n, 0);
      if (x >= 1e6) return (x / 1e6).toFixed(2) + 'M';
      if (x >= 1e4) return (x / 1e3).toFixed(1) + 'k';
      return String(Math.round(x));
    }
    // 缓存命中率。null = 这一格没有输入 token（「没有输入」≠「全没命中」），画成 —。
    function hit(r) {
      return typeof r === 'number' && isFinite(r) ? Math.round(r * 100) + '%' : '—';
    }

    // 一排按时间分段的柱子（按天 / 按小时共用，2026-11-27）。每根柱子三段堆叠：
    // 未命中输入（主色）、缓存命中（绿）、输出（橙）。高度按「总 token」归一化，
    // 悬停看明细。没有记录的格子画一根 2px 的灰点，占位用 —— 让人看得出「这天是空的」
    // 而不是「图没画出来」。
    function usageBars(react, rows, opts) {
      var o = opts || {};
      var max = 0;
      for (var i = 0; i < rows.length; i += 1) {
        max = Math.max(max, rows[i].input + rows[i].cached + rows[i].output);
      }
      var cols = rows.map(function (r, idx) {
        var total = r.input + r.cached + r.output;
        var h = max > 0 ? (total / max) * 100 : 0;
        var tip =
          r.label +
          (total > 0
            ? '：' + total + ' token（未命中输入 ' + r.input + ' · 缓存命中 ' + r.cached + ' · 输出 ' + r.output + '），' + r.requests + ' 次请求'
            : '：无记录');
        var seg = function (v, color, key) {
          return react.createElement('div', {
            key: key,
            style: {
              height: total > 0 ? ((v / total) * 100).toFixed(2) + '%' : '0%',
              background: color,
              width: '100%',
            },
          });
        };
        return react.createElement(
          'div',
          {
            key: String(idx),
            title: tip,
            style: {
              flex: o.flex ? '1 1 0' : '0 0 22px',
              height: '56px',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'flex-end',
            },
          },
          total > 0
            ? react.createElement(
                'div',
                { style: { height: h.toFixed(2) + '%', display: 'flex', flexDirection: 'column' } },
                seg(r.input, C_BRAND, 'i'),
                seg(r.cached, C_OK, 'c'),
                seg(r.output, C_WARN, 'o'),
              )
            : react.createElement('div', { style: { height: '2px', background: C_BORDER_SOFT } }),
          react.createElement('div', {
            style: { fontSize: '9px', color: C_MUTED, textAlign: 'center', marginTop: '2px', lineHeight: '11px' },
          }, r.label),
        );
      });
      return react.createElement(
        'div',
        { style: { display: 'flex', alignItems: 'flex-end', gap: '2px', marginTop: '6px' } },
        cols,
      );
    }

    // 「按号 / 按模型」小表：名字 · 次数 · 输入/输出 · 命中率。按总 token 降序（后端已排好）。
    function usageList(react, title, rows, names) {
      if (!rows || rows.length === 0) return null;
      var kids = rows.map(function (r, i) {
        var name = (names && names[r.key]) || r.key || '（未知）';
        return react.createElement(
          'div',
          { key: String(i), style: { display: 'flex', justifyContent: 'space-between', gap: '8px', lineHeight: '17px' } },
          react.createElement(
            'span',
            { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: name },
            name,
          ),
          react.createElement(
            'span',
            { style: { flex: '0 0 auto', fontVariantNumeric: 'tabular-nums' } },
            r.requests + ' 次 · 入 ' + tk(r.input + r.cached) + ' / 出 ' + tk(r.output) + ' · 命中 ' + hit(r.cacheRate) +
              (r.credits === undefined ? '' : ' · 积分 ' + (r.credits === null ? '—' : fmt(r.credits))),
          ),
        );
      });
      return react.createElement(
        'div',
        { style: { marginTop: '8px' } },
        react.createElement('div', { style: { color: C_MUTED, marginBottom: '2px' } }, title),
        kids,
      );
    }

    // 最近 N 次逐条：时间 · 模型 · 入/命中/出 · 耗时 · 结局。等宽字体，最多滚 160px。
    function usageRecent(react, rows, names) {
      if (!rows || rows.length === 0) return null;
      var kids = rows.map(function (r, i) {
        var t = new Date(r.at);
        var hh = String(t.getHours()).padStart(2, '0');
        var mm = String(t.getMinutes()).padStart(2, '0');
        var ss = String(t.getSeconds()).padStart(2, '0');
        var who = (names && names[r.account]) || r.account || '?';
        var tone = r.status === 'ok' ? C_MUTED : r.status === 'nousage' ? C_WARN : C_DANGER;
        // 2026-12-08：唯一该变色的那种「失败」——被超窗自救牺牲掉的那一发。
        // 它 status 仍是 error（上游确实拒了、也确实没拿到 usage），但那一轮对用户是成功的：
        // 后面紧接着就重发并交付了。用 errorCode 认它，别让看板上出现一条看起来像故障的红行。
        var rescued =
          r.status === 'error' && r.errorCode === 'CONTEXT_WINDOW_EXCEEDED'
            ? '（已自救）'
            : '';
        if (rescued) tone = C_WARN;
        var line =
          hh + ':' + mm + ':' + ss + '  ' + (r.model || '?') + '  ' + who + '  入 ' + tk(r.input) +
          (r.cached > 0 ? '（命中 ' + tk(r.cached) + '）' : '') +
          '  出 ' + tk(r.output) +
          (r.reasoning > 0 ? '（思考 ' + tk(r.reasoning) + '）' : '') +
          '  ' + (r.ms >= 1000 ? (r.ms / 1000).toFixed(1) + 's' : r.ms + 'ms') +
          // 2026-12-06：排队超过 1 秒才标出来。ms 里已经含排队，
          // 不标的话看到「20 秒」分不清是上游慢还是本地没抢到名额。
          (r.queueMs >= 1000 ? '（本地排队 ' + (r.queueMs / 1000).toFixed(1) + 's）' : '');
        return react.createElement(
          'div',
          { key: String(i), style: { display: 'flex', justifyContent: 'space-between', gap: '8px', lineHeight: '16px' } },
          react.createElement('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: line }, line),
          react.createElement('span', { style: { flex: '0 0 auto', color: tone } }, r.status + rescued),
        );
      });
      return react.createElement(
        'div',
        { style: { marginTop: '8px' } },
        react.createElement('div', { style: { color: C_MUTED, marginBottom: '2px' } }, '最近 ' + rows.length + ' 次'),
        react.createElement(
          'div',
          { style: { maxHeight: '160px', overflowY: 'auto', fontFamily: 'ui-monospace, Consolas, monospace', fontSize: '11px' } },
          kids,
        ),
      );
    }

    // 账本整块（2026-11-27）。收起时只有一行按钮；展开时画：今天一行摘要 →
    // 7 天柱 → 今天 24 小时柱 → 按号 → 按模型 → 最近 200 次。
    //
    // 所有比率都由后端算好（cacheRate），这里只画不算 —— 口径只有一份，写在
    // lib/usage-ledger.js 文件头。
    function usageBlock(react, u, setU) {
      var d = u.data;
      var small = { fontSize: '11px', color: C_MUTED, lineHeight: '17px' };
      var head = react.createElement(
        'div',
        {
          role: 'button',
          tabIndex: 0,
          onClick: function () {
            setU(function (prev) { return { ...prev, open: !prev.open } });
          },
          style: { cursor: 'pointer', userSelect: 'none', ...small },
        },
        (u.open ? '▾ ' : '▸ ') + '本机用量账本',
        d && d.today
          ? '　今天 ' + d.today.requests + ' 次 · ' + tk(d.today.input + d.today.cached + d.today.output) + ' token · 缓存命中 ' + hit(d.today.cacheRate) +
              (d.creditsToday === undefined || d.creditsToday === null ? '' : ' · 积分 ' + fmt(d.creditsToday))
          : '',
        u.loading ? '　（读取中…）' : '',
      );
      if (!u.open) return react.createElement('div', { style: { marginTop: '8px' } }, head);
      var body = [];
      if (u.error) {
        body.push(
          react.createElement(
            'div',
            { style: { ...small, color: u.error === 'route-not-live' ? C_WARN : C_DANGER } },
            u.error === 'route-not-live'
              ? '账本路由还没生效：页面已经是新的，但插件服务端要重启 DSH 才会加载新代码。重启后再展开这里。'
              : '读取失败：' + u.error,
          ),
        );
      } else if (!d) {
        body.push(react.createElement('div', { style: small }, '读取中…'));
      } else {
        var t = d.today;
        body.push(
          react.createElement(
            'div',
            { style: small },
            t.requests > 0
              ? '今天 ' + t.requests + ' 次请求 · 未命中输入 ' + tk(t.input) + ' · 缓存命中 ' + tk(t.cached) +
                  ' · 输出 ' + tk(t.output) + (t.reasoning > 0 ? '（含思考 ' + tk(t.reasoning) + '）' : '') +
                  ' · 命中率 ' + hit(t.cacheRate)
              : '今天还没有记录。对话走一轮之后这里就有了。',
          ),
        );
        if (t.noUsage > 0) {
          body.push(
            react.createElement(
              'div',
              { style: { ...small, color: C_WARN } },
              '其中 ' + t.noUsage + ' 次没拿到用量（中止 / 出错 / 上游没回 usage）—— 这些多半照扣积分，token 数记的是 0 = 不知道，不是没花。',
            ),
          );
        }
        var WD = ['日', '一', '二', '三', '四', '五', '六'];
        var dayRows = d.series.map(function (x) {
          var dt = new Date(x.day + 'T00:00:00');
          var label = x.day === t.day ? '今天' : '周' + WD[dt.getDay()];
          return { label: label, input: x.input, cached: x.cached, output: x.output, requests: x.requests };
        });
        body.push(
          react.createElement('div', { style: { ...small, marginTop: '8px' } }, '最近 ' + d.series.length + ' 天'),
          usageBars(react, dayRows, {}),
          // 每天花了多少积分（2026-11-27 加）。柱子是 token，这一行是积分 ——
          // 「—」= 那天还没开始记积分（账本比积分记录早）；带 ≈ 的是跨天没观测到的
          // 那段消耗按 token 比例估出来、补到那一天的，不是逐笔加出来的。
          d.series.some(function (x) { return x.credits !== null && x.credits !== undefined; })
            ? react.createElement(
                'div',
                { style: { ...small, marginTop: '4px' } },
                '积分：' +
                  d.series
                    .map(function (x, i) {
                      var c = x.credits;
                      return dayRows[i].label + ' ' + (c === null || c === undefined ? '—' : fmt(c));
                    })
                    .join(' · '),
              )
            : null,
          react.createElement('div', { style: { ...small, marginTop: '8px' } }, '今天 24 小时'),
          usageBars(
            react,
            t.hours.map(function (h) {
              return { label: h.hour % 6 === 0 ? String(h.hour) : '', input: h.input, cached: h.cached, output: h.output, requests: h.requests };
            }),
            { flex: true },
          ),
          // 积分花在哪一块（2026-11-29 加）。
          //
          // 账本原来只报「今天花了多少积分」，看不出贵在哪。实测拆开才发现
          // 未命中输入占 89%、缓存命中 10%、输出 0.5% —— 也就是说省钱的着力点
          // 在「少让上下文重复未命中」，而不是少生成。这个结论只有拆开才看得见。
          //
          // 三段都是**估算**（按网关单价 × token，公式见 adapter.js 计费注释），
          // 所以文案写明「估算」，并给出与账本实际记录的偏差 —— 错峰时段实际
          // 倍率更低，估高是正常的，让人自己判断。
          (function () {
            var cs = d.creditSplit;
            if (!cs || !cs.estTotal) return null;
            var pct = function (v) {
              var tot = num(cs.estTotal, 0);
              return tot > 0 ? Math.round((num(v, 0) / tot) * 100) : 0;
            };
            var bits = [
              '未命中输入 ' + fmt(cs.estInput) + '（' + pct(cs.estInput) + '%）',
              '缓存命中 ' + fmt(cs.estCached) + '（' + pct(cs.estCached) + '%）',
              '输出 ' + fmt(cs.estOutput) + '（' + pct(cs.estOutput) + '%）',
            ];
            var tail = '合计约 ' + fmt(cs.estTotal);
            if (typeof cs.actualToday === 'number' && cs.actualToday > 0) {
              var diff = Math.round(((num(cs.estTotal, 0) - cs.actualToday) / cs.actualToday) * 100);
              tail += '，账本实记 ' + fmt(cs.actualToday) + '（估算' + (diff >= 0 ? '高' : '低') + ' ' + Math.abs(diff) + '%）';
            }
            // 一条堆叠横条：三段宽度就是三个百分比。文字那行仍留着（读屏与精确数），
            // 这条只负责「一眼看出贵在哪」—— 实测未命中输入占九成，横条上它一压到底，
            // 比读三组百分比快得多。
            var seg = function (v, color, key) {
              var w = pct(v);
              if (w <= 0) return null;
              return react.createElement('div', {
                key: key,
                style: { width: w + '%', background: color, height: '100%' },
              });
            };
            var bar = react.createElement(
              'div',
              {
                style: {
                  display: 'flex',
                  height: '6px',
                  borderRadius: '3px',
                  overflow: 'hidden',
                  marginTop: '3px',
                  background: C_LAYER3,
                },
                role: 'img',
                'aria-label':
                  '积分构成：未命中输入 ' + pct(cs.estInput) + '%，缓存命中 ' + pct(cs.estCached) +
                  '%，输出 ' + pct(cs.estOutput) + '%',
              },
              seg(cs.estInput, C_BRAND, 'i'),
              seg(cs.estCached, C_OK, 'c'),
              seg(cs.estOutput, C_WARN, 'o'),
            );
            return react.createElement(
              'div',
              { style: { ...small, marginTop: '8px' } },
              react.createElement('div', { style: { color: C_TEXT2, marginBottom: '2px' } }, '今天的积分花在哪（估算）'),
              bar,
              react.createElement('div', { style: { marginTop: '3px' } }, bits.join('　')),
              react.createElement('div', { style: { marginTop: '2px' } }, tail),
              cs.note ? react.createElement('div', { style: { marginTop: '2px', opacity: 0.85 } }, cs.note) : null,
            );
          })(),
          react.createElement(
            'div',
            { style: { ...small, marginTop: '4px' } },
            react.createElement('span', { style: { color: C_BRAND } }, '■'),
            ' 未命中输入　',
            react.createElement('span', { style: { color: C_OK } }, '■'),
            ' 缓存命中　',
            react.createElement('span', { style: { color: C_WARN } }, '■'),
            ' 输出',
          ),
          usageList(react, '今天按账号', t.byAccount, d.names),
          usageList(react, '今天按模型', t.byModel, null),
          usageRecent(react, d.recent, d.names),
          react.createElement(
            'div',
            { style: { ...small, marginTop: '6px' } },
            d.firstDay
              ? '账本从 ' + d.firstDay + ' 起记，保留 ' + d.retainedDays + ' 天；只记本机、不存密钥。'
              : // 一条都没有时 firstDay 是空的，不特别处理会写出「账本从 — 起记」。
                '账本还是空的；从第一次有记录的日子起算，滚动保留 ' + d.retainedDays + ' 天；只记本机、不存密钥。',
          ),
        );
      }
      return react.createElement(
        'div',
        { style: { marginTop: '8px', paddingTop: '8px', borderTop: '1px solid ' + C_BORDER_SOFT } },
        head,
        body,
      );
    }

    function card(react, key, title, body, opts) {
      var o = opts || {};
      var kids = [];
      if (title) {
        kids.push(
          react.createElement(
            'div',
            {
              key: 'h',
              style: {
                fontSize: '12px',
                lineHeight: '18px',
                fontWeight: 600,
                color: o.accent ? o.accent : C_TEXT2,
                letterSpacing: '0.02em',
              },
            },
            title,
          ),
        );
      }
      var list = Array.isArray(body) ? body.filter(Boolean) : body ? [body] : [];
      return react.createElement(
        'section',
        {
          key: key,
          style: {
            border: '1px solid ' + (o.accent ? o.accent : C_BORDER_SOFT),
            borderRadius: C_RADIUS,
            padding: '12px 14px',
            marginTop: '10px',
            background: o.accent ? 'color-mix(in srgb, ' + o.accent + ' 8%, transparent)' : C_LAYER3,
          },
        },
        kids.concat(list),
      );
    }

    // 分时段价：算「此刻这个模型该显示什么倍率」。
    //
    // 为什么前端也要算一遍（后端已经算了）：后端算的那份会被 statusCache
    // 笼住，而且一份目录能活 5 分钟以上；跨过 21:00 或 08:00 那一刻，
    // 缓存的价就过期了。渲染这一下是最贴近真相的时刻，所以按当前时钟再算。
    //
    // 规则形状：网关给 6 段 cron（`0 0 21 * * *`）+ duration 小时数。
    // 实测只有这一种（21:00 起 11 小时 = 21:00–次日 07:59），只读前三位。
    // 判断失败一律退回 default 段 —— 宁可显示平常价，也不凭猜给一个更便宜的假数字。
    function pickSlot(slotRules, now) {
      if (!slotRules || typeof slotRules !== 'object') return null;
      var d = now instanceof Date ? now : new Date();
      if (isNaN(d.getTime())) return null;
      var nowSec = d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
      for (var slot in slotRules) {
        if (!Object.prototype.hasOwnProperty.call(slotRules, slot)) continue;
        if (slot === 'default') continue;
        var rule = slotRules[slot];
        if (!rule || !rule.schedule) continue;
        var parts = String(rule.schedule).trim().split(/\s+/);
        if (parts.length !== 6) continue;
        var startH = Number(parts[2]);
        var startM = Number(parts[1]);
        var startS = Number(parts[0]);
        if (!isFinite(startH) || !isFinite(startM)) continue;
        var span = typeof rule.duration === 'number' && rule.duration > 0 ? rule.duration : 0;
        if (!span) continue;
        var startSec = startH * 3600 + startM * 60 + (isFinite(startS) ? startS : 0);
        var endSec = startSec + span * 3600;
        var hit =
          endSec <= 86400
            ? nowSec >= startSec && nowSec < endSec
            : nowSec >= startSec || nowSec < endSec - 86400;
        if (hit) return slot;
      }
      return null;
    }

    // 返回 { display, unitPrice, slot, offPeak, notice }。字段缺一律安全退化。
    function priceNow(it, now) {
      var p = it || {};
      var slots = Array.isArray(p.priceSlots) ? p.priceSlots : [];
      var rules = p.slotRules || {};
      var active = pickSlot(rules, now);
      var hit = null;
      for (var i = 0; i < slots.length; i += 1) {
        if (slots[i] && slots[i].slot === active) { hit = slots[i]; break; }
      }
      var notice = active && rules[active] ? rules[active].notice : null;

      var base = null;
      for (var j = 0; j < slots.length; j += 1) {
        if (slots[j] && slots[j].slot === 'default') { base = slots[j]; break; }
      }
      var offPeak = null;
      if (base && base.display) {
        var cheaper = null;
        for (var k = 0; k < slots.length; k += 1) {
          var s = slots[k];
          if (!s || s.slot === 'default' || !s.display) continue;
          if (!cheaper || parseFloat(s.display) < parseFloat(cheaper.display)) cheaper = s;
        }
        if (cheaper && cheaper.display !== base.display) {
          offPeak = {
            slot: cheaper.slot,
            display: cheaper.display,
            baseDisplay: base.display,
            notice: (rules[cheaper.slot] && rules[cheaper.slot].notice) || null,
          };
        }
      }

      var display = (hit && hit.display) || p.ratioDisplay || null;
      var unitPrice =
        hit && (hit.input || hit.output)
          ? (hit.input || '?') + '/' + (hit.output || '?')
          : p.unitPrice || null;

      return { display: display, unitPrice: unitPrice, slot: active || 'default', offPeak: offPeak, notice: notice };
    }

    // 一行小字。live=true 时挂 aria-live，让屏幕阅读器把「刚发生什么」念出来。
    //
    // 为什么要有这个开关（2026-11-22 加，借鉴 GitHub 系组件）：这两行
    // （flash 操作结果 / 读取失败）本来只是视觉上的变化 —— 视觉用户看到
    // 卡片底下冒出一行「已删除，还剩 7 个号」，用读屏的人什么都听不到，
    // 只能自己去翻。但它们也**不能全都挂 live**：卡片每 5 分钟自动刷新一次，
    // 全挂上的话读屏会被「凭据 xx 取得」这类常驻文字反复打断。
    // 所以只给「因用户动作而变化的临时结果」这一两类用 polite —— 不抢焦点，
    // 读完手头这句才念。
    function note(react, key, text, color, live) {
      var props = { key: key, style: { fontSize: '11px', lineHeight: '17px', color: color || C_MUTED, marginTop: '6px' } };
      if (live) {
        props.role = 'status';
        props['aria-live'] = 'polite';
        props['aria-atomic'] = 'true';
      }
      return react.createElement('div', props, text);
    }

    // 上一轮的思考成本（2026-11-23 加）。
    //
    // 起因：用户说「感觉输出的 token 变慢了」，但他分不出慢在哪 ——
    //   ① 模型在思考（思考 token 算进 max_tokens、照扣积分，屏幕上什么都看不到）
    //   ② 网关拥堵
    //   ③ 上下文太大，预处理慢
    // 实测（同题、mt=4000、deepseek-v4.1-flash-1017）：
    //   开思考 等正文 9084ms，关思考 2407ms —— 6.7 秒全花在思考上。
    // 所以把数字摊开，让人一眼判定属于哪一种，而不是猜。
    //
    // 借鉴 NousResearch/hermes-agent#20412 的思路：他们的 Input 比 Output 大一个数量级，
    // 画一张图时输出线看不见 → 拆成独立面板 + 加一条比值。
    // 这里同样不报总数，只报「思考多少 / 正文多少 / 比例」。
    //
    // 只在拿到数据时画。拿不到就什么都不画 —— 绝不用 0 或「--」冒充
    // 「确认没有思考」，那会被读成「这轮思考是零」。
    function turnNote(react, turn, isPastAbnormal) {
      if (!turn || typeof turn !== 'object') return null;
      if (typeof turn.at !== 'number') return null;
      var rc = typeof turn.reasoningChars === 'number' ? turn.reasoningChars : null;
      var tc = typeof turn.textChars === 'number' ? turn.textChars : null;
      if (rc === null && tc === null) return null;
      var rcText = rc === null ? '未采到' : String(rc);
      var tcText = tc === null ? '未采到' : String(tc);
      var bits = [];
      // 思考那一段只在真有思考时才写 —— 0 字思考写出来是噪音，
      // 而且会让人以为「这轮也没思考」是件需要关注的事。
      if (rc !== null && rc > 0) bits.push('思考 ' + rcText + ' 字');
      else if (rc === 0) bits.push('未思考');
      // 等正文的时间：这是「你等多久才看到东西」的真实值，与总耗时分开口径。
      if (typeof turn.ttfcMs === 'number' && turn.ttfcMs >= 0) {
        bits.push('等正文 ' + (turn.ttfcMs / 1000).toFixed(1) + 's');
      }
      bits.push('正文 ' + tcText + ' 字');
      // 比例：>1 就是「想得比说得多」。这是最该被看见的数，
      // 因为 3.7:1 意味着一半以上的积分花在你看不见的思考上。
      if (typeof turn.reasoningShare === 'number' && turn.reasoningShare > 0) {
        bits.push('思考占输出 ' + Math.round(turn.reasoningShare * 100) + '%');
      }
      if (turn.reasoningLoopDetected) bits.push('⚠ 思考被判死循环已止损');
      // 慢了但没在思考 —— 这一条必须单独说，否则用户只看到「思考 0 字 · 等正文 17.4s」，
      // 会以为是思考导致的（其实是排队/预处理/网关），然后去关一个本来就没开的东西。
      // 实测撞到过这个形态：思考 0 字、正文 46 字、等正文 17.4s。
      if (turn.slowWithoutThinking === true) bits.push('⚠ 没思考却等了很久（排队或预处理，不是思考）');
      if (!bits.length) return null;

      var warn = (rc !== null && rc >= 800) || (tc === 0 && rc !== null && rc > 0)
        || turn.reasoningLoopDetected === true || turn.slowWithoutThinking === true;
      var stamp = typeof quotaStamp === 'function' ? quotaStamp(turn.at) : '';
      // 这一行是「最后一次异常轮」而不是「刚过去那轮」时，开头必须说清。
      // 不说的话，用户会把它当成刚才那次，然后去查一个已经过去的问题。
      var lead = isPastAbnormal ? '最近一次异常轮' : '上轮';
      var text = lead + (turn.model ? '（' + turn.model + '）' : '') + '：' + bits.join(' · ')
        + (stamp ? '（' + stamp + '）' : '');

      var props = {
        key: 'turn',
        style: { fontSize: '10px', lineHeight: '15px', color: warn ? C_WARN : C_MUTED, marginTop: '4px' },
        title:
          '上一轮的思考与正文成本。只有部分模型会回报 reasoning_tokens，' +
          '所以比例多数是按字数粗估（思考字 ÷（思考字+正文字）），不是精确 token 比。' +
          (turn.reasoningTokens !== null && turn.reasoningTokens !== undefined
            ? '本轮上游上报了 reasoning_tokens=' + turn.reasoningTokens + '。'
            : '本轮上游没有上报 reasoning_tokens。') +
          (typeof turn.totalMs === 'number' ? '整轮总耗时 ' + (turn.totalMs / 1000).toFixed(1) + 's。' : '') +
          '思考 token 也算进 max_tokens、也照扣积分，但你在屏幕上看不到它。',
      };
      // 读屏：只在「异常思考」时播报，正常轮不打扰（同一个道理见 note 的 live）。
      if (warn) {
        props.role = 'status';
        props['aria-live'] = 'polite';
      }
      return react.createElement('div', props, text);
    }

    // 套餐到期提醒。
    //
    // 为什么单独做：额度包一到期，整条链路会变成一串「连不上 / 签名被拒」，
    // 看不到真正原因。上游把到期日写在 credits.endDate 与 package.specCode 里，
    // 摆出来就够了，不用猜。
    //
    // 只在「还剩 ≤14 天」或「已过期」时出现，平时不占位置。
    // 额度异动提示。
    //
    // 起因是一件真事（2026-11-18）：那天晚上「默认」号的总额从 28600 掉到
    // 23600，少了 5000 —— 而这件事没有任何地方告诉我，是事后翻日志逐条比
    // 才发现的。
    //
    // 判据由后端算好（trackQuotaChanges），这里只负责画出来。
    // 只有「额度被收回」（cut，余额真的跟着跌了）才用告警色 —— 那是
    // 上游行为、用户无法控制，必须能被看见；「上限调整」（cap）用中性色，
    // 因为它改的是周期总额这个分母，余额并没有被动过；其余（新额度到账、
    // 大额消耗、周期重置）也用中性色。
    //
    // 2026-11-21 改：原来只画一条（还优先挑 kind==='cut' 的第一条），
    // 于是「撤回 -5000」和「到账 +1000」同时发生时只看得见撤回那条，
    // 另一条永远藏着；而且挑的是 ev[0]，不是最近那条 —— 一条老事件
    // 能一直挂在面板上。现在按时间倒序取最近 3 条，撤回的排前面，
    // 每条自带时间。
    //
    // 2026-11-22 改两处：
    // ① cut 拆成 cut / cap（详见后端 trackQuotaChanges 里的分类说明）。
    //    实测那天 3 条「撤回」全是「总额变小 + 已用量同额回退 + remain
    //    一分没动」，那是上游把周期总额的上限调小了，不是在扣积分。
    //    继续叫「额度被撤回」会把用户吓一跳，也不准确。
    // ② 末尾自曝「本地推算，非上游通知」。这些事件没有一条来自上游 ——
    //    全是「这次看到的数字 − 上次看到的数字」。参照 franksde/quota-monitor：
    //    能拿到精确值时直说「Quota resets at 15:30」，只能估算时必须在后面
    //    缀「(estimated from local conversation logs)」。同一个道理，估算值
    //    不标出来就等于假精确。
    function quotaStamp(t) {
      if (!t) return '';
      var d = new Date(t);
      if (isNaN(d.getTime())) return '';
      return (
        ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2) +
        ' ' + ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2)
      );
    }

    function quotaNote(react, account) {
      // 数据源优先用「攒下来的历史」（quotaHistory，后端从状态文件里读，
      // 每个号最多 20 条、这里取最近几条），没有历史时才退回「本次请求的差集」
      // （quotaEvents）。
      //
      // 为什么必须换：quotaEvents 是这次 GET statistics 与上次观测的差值，
      // 同一次刷新里算完就往状态文件里写（trackQuotaChanges 先写、recentQuotaEvents
      // 后读，所以历史里已经包含本次这几条）。原来只画 quotaEvents，等于每次
      // 刷新后画的都是「刚发生的那一条」，下一次刷新差值为空就又消失了 ——
      // 表现是「变化一闪就没，攒了几天的历史一条也看不到」，正好反了。
      var hist = (account && account.quotaHistory) || [];
      var ev = hist.length > 0 ? hist : (account && account.quotaEvents) || [];
      if (ev.length === 0) return null;
      var ordered = ev.slice().sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
      var recent = ordered.slice(0, 3);
      // 告警级的排前面：一条「余额真的被收回 -5000」比一条「上限调整」
      // 或「到账 +1000」重要得多，不该被时间顺序埋掉。
      // cap 也提到 rest 之前 —— 它同样是「分母变了」这种需要知道的事。
      var cuts = recent.filter(function (e) { return e.kind === 'cut'; });
      var caps = recent.filter(function (e) { return e.kind === 'cap'; });
      var rest = recent.filter(function (e) { return e.kind !== 'cut' && e.kind !== 'cap'; });
      var list = cuts.concat(caps).concat(rest);
      var hasCut = cuts.length > 0;
      // 2026-12-11：已存盘的历史里有一批旧文案是错的 —— reset 那条曾经用
      // fmtSigned 拼，而它的入口条件就是 dUsed < 0，于是写成了
      // 「已用量回退 -100」，方向词和负号互相抵消。后端已改成 fmtAbs（新记录是对的），
      // 但状态文件里那几十条旧 text 不会自己变。
      //
      // 这里只修**格式错误**，不改事实：句子里「回退」后面那个负号本来就是多余的，
      // 去掉它说的还是同一件事（回退了 100）。别的字段、别的 kind 一个字都不动。
      function tidyQuotaText(t) {
        return String(t || '').replace(/(回退|降了|减少|少了)\s*-(\d)/g, '$1 $2');
      }
      var parts = list.map(function (e) {
        var w = quotaStamp(e.at);
        return tidyQuotaText(e.text) + (w ? '（' + w + '）' : '');
      });
      var lead =
        '额度变化' +
        (ordered.length > recent.length ? '（最近 ' + recent.length + ' 条，共 ' + ordered.length + ' 条）' : '') +
        '：';
      // 本地推算自曝：只要这几条里带 source:'local-diff'（后端 cap/cut 都带），
      // 就在结尾标明它是算出来的。上游 GET statistics 只给当前快照，没有
      // 「刚刚发生了什么」，所以这句话必须写，不能让人以为是华为云发的通知。
      var local = list.some(function (e) { return e && e.source === 'local-diff'; });
      var tail = local ? '（本地推算，非上游通知）' : '';
      var text = (hasCut ? '⚠ ' : '') + lead + parts.join('；') + tail;
      return note(react, 'quota-evn', text, hasCut ? C_WARN : C_MUTED);
    }

    function expiryNote(react, credits) {
      if (!credits || !credits.endDate) return null;
      // endDate 是本地日期字符串（YYYY-MM-DD）。两边都归到「当天 0 点」再相减，
      // 得到的是**自然日差**：11-17 看 11-20 就是 3 天。
      // 早先按 23:59:59 + Math.ceil 算，会多报一天（11-20 报成「4 天后」），
      // 这种事差一天就足以让人误判最后期限。
      var parts = String(credits.endDate).split('-');
      var end = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
      if (isNaN(end.getTime())) return null;
      var now = new Date();
      var today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      var days = Math.round((end - today) / 86400000);
      if (days > 14) return null;
      var tail = [];
      if (credits.packageName) tail.push(credits.packageName);
      if (credits.specCode) tail.push(credits.specCode);
      var label =
        days > 0
          ? '套餐 ' + days + ' 天后到期（' + credits.endDate + '）'
          : days === 0
            ? '套餐今天到期（' + credits.endDate + '）'
            : '套餐已过期 ' + -days + ' 天（' + credits.endDate + '）';
      var text = label + (tail.length ? '｜' + tail.join(' · ') : '');
      return note(react, 'expiry', text, C_WARN);
    }

    function BoardCard(react) {
      // 只建一次：若在 CodeArtsCard 里每次渲染都 modelsBlock(react)，
      // 会得到新的函数标识 → React 当成新组件卸载重建 → 状态丢失 + 反复 fetch。
      var ModelsPanel = modelsBlock(react);
      return function CodeArtsCard() {
        var state = react.useState({ phase: 'loading', data: null, error: null, flash: '' });
        var s = state[0];
        var setState = state[1];
        var busy = react.useRef(false);
        // 全部活动清单默认收起（2026-11-21 加 A1）。
        //
        // 为什么用 state 而不是 <details>：5 分钟自动刷新一次，
        // 用 DOM 折叠时每次重渲染都会回到收起状态，用户刚点开的那一段
        // 会自己缩回去。状态放在 React 里就跨刷新保留。
        var actState = react.useState(false);
        var actOpen = actState[0];
        var setActOpen = actState[1];
        // 加号表单的开关（2026-11-22 加）。
        //
        // 必须是独立 state 而不是复用 actOpen：活动区收起/展开和加号表单
        // 是两件互不相干的事，共用一个布尔会让「点开活动区顺带弹出加号表单」。
        // 位置也只能在这儿 —— 下面任何一个早退分支之后再加 hook 都会抛
        // 「Rendered more hooks than during the previous render」。
        var addState = react.useState(false);
        var addOpen = addState[0];
        var setAddOpen = addState[1];
        // 本机用量账本（2026-11-27 加）：开关 + 数据。同样是顶层 hook，理由同上。
        var ledgerState = react.useState({ open: false, data: null, error: null, loading: false });
        var ledger = ledgerState[0];
        var setLedger = ledgerState[1];
        // 三个输入框的值。分开存、不做受控表单对象，是为了让 onChange 里
        // 只改自己那一格、不触碰另外两格（打字时整体替换 object 会丢光标）。
        var addNameState = react.useState('');
        var addName = addNameState[0];
        var setAddName = addNameState[1];
        var addAkState = react.useState('');
        var addAk = addAkState[0];
        var setAddAk = addAkState[1];
        var addSkState = react.useState('');
        var addSk = addSkState[0];
        var setAddSk = addSkState[1];
        // 额度详情区的展开开关（2026-11-22 加）。
        //
        // 跟活动区一样，必须是 state 而不是 <details> —— 这张卡每 5 分钟
        // 自动刷新一次会整体重渲染，<details> 的 open 状态是 DOM 自己的，
        // 重渲染后会被打回收起，正看着详情的人会莫名其妙被关掉。
        // 位置也只能在这儿：早退分支之后加 hook 会抛
        // 「Rendered more hooks than during the previous render」。
        var pkgState = react.useState(false);
        var pkgOpen = pkgState[0];
        var setPkgOpen = pkgState[1];
        // 刷新按钮的忙碌态（2026-11-22 加，借鉴 GitHub 系组件的 pending 反馈）。
        //
        // 为什么必须有：busy.current 只是个不可见的锁，只挡住了重复请求，
        // 按钮本身一点变化都没有。点一下要等上游 1~3 秒，屏幕上什么都不动，
        // 用户会以为没点上、再点几次 —— 这和签到按钮当初的毛病是同一个。
        // 用 state 而不是 ref，是因为只有 state 会触发重渲染把按钮画灰。
        var refreshState = react.useState(false);
        var refreshing = refreshState[0];
        var setRefreshing = refreshState[1];
        // 空号组的展开开关（2026-12-08 加）。与 actOpen / addOpen 一样必须是
        // 顶层 hook：早退分支之后再加 hook 会抛 hook 数量不一致。
        var emptyState = react.useState(false);
        var emptyOpen = emptyState[0];
        var setEmptyOpen = emptyState[1];

        // fresh=true 时后端跳过 45 秒缓存、强制打上游。
        //
        // 什么时候要 true：刷新按钮，以及所有「刚改完状态立刻重拉」的地方
        // （删号 / 清孤儿 / 加号 / 签到 / 领奖）。那些动作刚让上游数字变了，
        // 吃缓存就会看到 45 秒前的旧值，比不加缓存更让人困惑。
        // 首屏和 5 分钟自动刷新保持 false —— 它们本来就是「顺手看一眼」。
        var load = react.useCallback(function (fresh) {
          if (busy.current) return;
          busy.current = true;
          // 这里只管刷新按钮那一个字的忙碌态。自动刷新也会走 load，
          // 但那时用户没在点按钮，按钮闪一下「刷新中」反而像故障，
          // 所以只在 fresh=true（人手动点的）时点亮。
          if (fresh) setRefreshing(true);
          fetch(fresh ? STATUS_URL + '?fresh=1' : STATUS_URL, { headers: { accept: 'application/json' } })
            .then(function (r) {
              return r.json();
            })
            .then(function (json) {
              setState({ phase: 'ready', data: json, error: null, flash: '', staleAt: null });
            })
            .catch(function (e) {
              // 刷新失败**不清掉已经拿到的数据**。
              //
              // 原实现是 setState({data: null, error}), 于是网关抖一下、
              // 或者宿主正忙着，卡片就整块变空：余额、签到状态、学生活动全没了，
              // 用户看到一片空白，比看到「上次的数字 + 一句多久前」糟得多。
              // 借鉴 WorkBuddy 面板的做法（它一直保留旧值并标 liveAge）：
              // 失败时保留 prev.data，只加一个 error 与 staleAt，由下面的
              // 提示行说明「这是几点的数据」。
              setState(function (prev) {
                var next = Object.assign({}, prev);
                next.phase = 'ready';
                next.error = String(e && e.message ? e.message : e);
                // 只有原本就有数据才标成 stale；从来没拿到过就没得保留。
                next.staleAt = prev.data ? Date.now() : null;
                next.flash = '';
                return next;
              });
            })
            .then(function () {
              busy.current = false;
              setRefreshing(false);
            });
        }, []);

        react.useEffect(function () {
          load();
        }, [load]);

        // 账本：只在展开时拉 /usage；展开期间跟着 s 重拉（s 每 5 分钟自动刷新换一次引用，
        // 手点刷新也算）。收起时零请求。alive 标志防卸载后 setState。
        react.useEffect(
          function () {
            if (!ledger.open) return undefined;
            var alive = true;
            setLedger(function (prev) {
              return { ...prev, loading: true, error: null };
            });
            fetch(USAGE_URL, { headers: { accept: 'application/json' } })
              .then(function (r) {
                // 404 = 页面刷新了、但插件服务端还是旧的（改完没重启），/usage 这条路由
                // 还没注册。不特别处理的话这里会拿一坨非 JSON 的 404 页面去 .json()，
                // 报出来的是「Unexpected token」—— 看的人根本不知道该去重启。
                // 路由自己的错误（405 / 403）是带 JSON 的 200 语义，不走这支。
                if (r.status === 404 || r.status === 501) throw new Error('route-not-live');
                return r.json();
              })
              .then(function (j) {
                if (!alive) return;
                if (!j || j.ok !== true) {
                  setLedger(function (prev) {
                    return { ...prev, loading: false, error: (j && j.error) || 'bad-response' };
                  });
                  return;
                }
                setLedger({ open: true, data: j, error: null, loading: false });
              })
              .catch(function (e) {
                if (!alive) return;
                setLedger(function (prev) {
                  return { ...prev, loading: false, error: String((e && e.message) || e) };
                });
              });
            return function () {
              alive = false;
            };
          },
          [ledger.open, s],
        );

        // 自动刷新（2026-11-21 加）：可见时每 5 分钟拉一次，页面被切走就停。
        //
        // 为什么必须自己定时：额度是上游随时会动的，尤其「被撤回」那种事
        // 发生时不刷新就永远看不见；而每次开面板都手点「刷新」不现实。
        //
        // 为什么 5 分钟：上游是按分钟级的，但一个号要打 2 次接口，多号时
        // 一轮就是 8 次请求，频率再高纯属浪费，对风控也不友好。
        //
        // 为什么隐藏要停：卡片挂在侧栏，用户一整天不看的时候不该有后台
        // 流量；`document.hidden` 为真时直接跳过这一次，回来时先补一次。
        //
        // 注意：这个 useEffect 必须放在组件顶层、和上面那个 useEffect 同级。
        // 放到下面任何一个早退分支（loading/报错/未就绪）之后会抛
        // 「Rendered more hooks than during the previous render」——
        // 2026-10-27 真来过一次，别重演。
        react.useEffect(function () {
          var AUTO_REFRESH_MS = 5 * 60 * 1000;
          var timer = null;

          function tick() {
            var hidden = false;
            try {
              hidden = document.hidden === true || document.visibilityState === 'hidden';
            } catch (e) {
              hidden = false;
            }
            if (hidden) return;
            load();
          }

          function onVisible() {
            if (document.hidden === true) return;
            // 切回来立刻补一次，不然要等满 5 分钟才更新。
            load();
          }

          timer = setInterval(tick, AUTO_REFRESH_MS);
          try {
            document.addEventListener('visibilitychange', onVisible);
          } catch (e) {
            /* 没有 document 的环境（测试）就算了 */
          }

          return function () {
            if (timer) clearInterval(timer);
            try {
              document.removeEventListener('visibilitychange', onVisible);
            } catch (e) {
              /* 同上 */
            }
          };
        }, [load]);

        // 领全部账号（多号时给顶部那个按钮用）。
        //
        // 与 doCheckin 分开写而不是加参数：doCheckin 的逻辑全是按「单个号的结果」
        // 拼提示文案的（json.claimed / json.credit），而批量返回的是
        // {total, claimedCount, gained, results[]}，形状完全不同，混在一个函数里
        // 只会让两边都变难读。
        // 删掉一个号（只有凭据文件里的号能删）。
        //
        // 两道保护都在后端：删到剩 0 个会被拒（last-account），写之前一定有备份。
        // 前端这里只加一次二次确认 —— 删号是不可逆操作（虽然留了 .bak，
        // 但用户不该自己去找备份文件）。
        function doRemoveAccount(index, name) {
          var label = name || ('号 ' + (index + 1));
          var sure = true;
          try {
            sure = window.confirm('从凭据文件里删掉「' + label + '」？\n\n会先备份一份 .bak 再删。');
          } catch (e) {
            sure = false; // confirm 被禁用（某些嵌入环境）时不执行删除
          }
          if (!sure) return;
          if (busy.current) return;
          busy.current = true;
          setState(function (prev) {
            var next = Object.assign({}, prev);
            next.flash = '删除中…';
            return next;
          });
          fetch(ACCOUNTS_URL, {
            method: 'POST',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({ index: index }),
          })
            .then(function (r) {
              return r.json();
            })
            .then(function (json) {
              var msg;
              if (json && json.ok) {
                msg = '已删除「' + ((json.removed && json.removed.name) || label) + '」，还剩 ' + json.remaining + ' 个号';
              } else {
                msg = '没删成：' + ((json && (json.message || json.error)) || '未知原因');
              }
              setState(function (prev) {
                var next = Object.assign({}, prev);
                next.flash = msg;
                return next;
              });
              busy.current = false;
              setTimeout(function () { load(true) }, 400);
            })
            .catch(function (e) {
              setState(function (prev) {
                var next = Object.assign({}, prev);
                next.flash = '没删成：' + String(e && e.message ? e.message : e);
                return next;
              });
              busy.current = false;
            });
        }

        // 清掉没有对应凭据的额度槽位（2026-11-21 加 A4）。
        //
        // 与 doRemoveAccount 不是一回事：删号动的是凭据文件（删错了号就没了），
        // 这里只动 state 里的历史记录（删错了顶多少个计数，凭据加回来时
        // baselines 还在，今天的用量能接着算）。所以确认文案必须说清
        // 「只清记录、不动凭据」，否则用户会以为清掉的是额度本身。
        function doPruneOrphans() {
          if (busy.current) return;
          var current = s.data && s.data.orphanSlots ? s.data.orphanSlots : [];
          if (current.length === 0) return;
          var sure = true;
          try {
            sure = window.confirm(
              '清掉 ' + current.length + ' 条没有对应凭据的历史槽位？\n\n' +
                '只删 state 文件里的余额与异动记录，不动凭据文件、也不影响任何在用的号。\n' +
                '清之前会先备份一份 .bak。',
            );
          } catch (e) {
            sure = false; // confirm 被禁用时不执行
          }
          if (!sure) return;
          busy.current = true;
          setState(function (prev) {
            var next = Object.assign({}, prev);
            next.flash = '清理中…';
            return next;
          });
          fetch(ORPHANS_URL, {
            method: 'POST',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({
              keys: current.map(function (o) {
                return o && o.key ? o.key : '';
              }),
            }),
          })
            .then(function (r) {
              return r.json();
            })
            .then(function (json) {
              var msg;
              if (json && json.ok) {
                msg = '已清掉 ' + json.removedCount + ' 条' + (json.remaining > 0 ? '，还剩 ' + json.remaining + ' 条' : '');
              } else {
                msg = '没清成：' + ((json && (json.message || json.error)) || '未知原因');
              }
              setState(function (prev) {
                var next = Object.assign({}, prev);
                next.flash = msg;
                return next;
              });
              busy.current = false;
              setTimeout(function () { load(true) }, 400);
            })
            .catch(function (e) {
              setState(function (prev) {
                var next = Object.assign({}, prev);
                next.flash = '没清成：' + String(e && e.message ? e.message : e);
                return next;
              });
              busy.current = false;
            });
        }

        // 加一个号（2026-11-22 加）。
        //
        // 前端只做「三个都填了」这一道粗检 —— 长度、重复、凭据对不对全在后端
        // handleAddAccount 里判（那边会先探活一次华为云，通过了才写文件）。
        // 前端要是也判一遍，规则就会有两份，改一处忘一处。
        // 失败文案直接照抄后端 message：它已经是给用户看的中文，不该再翻译一遍。
        function doAddAccount(ev) {
          if (ev && ev.preventDefault) ev.preventDefault();
          if (busy.current) return;
          var name = String(addName || '').trim();
          var ak = String(addAk || '').trim();
          var sk = String(addSk || '').trim();
          if (!ak || !sk) {
            setState(function (prev) {
              var next = Object.assign({}, prev);
              next.flash = 'AK 和 SK 都要填';
              return next;
            });
            return;
          }
          busy.current = true;
          setState(function (prev) {
            var next = Object.assign({}, prev);
            next.flash = ADD_PROBING;
            return next;
          });
          fetch(ACCOUNTS_URL, {
            method: 'POST',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'add', name: name, ak: ak, sk: sk }),
          })
            .then(function (r) {
              return r.json();
            })
            .then(function (json) {
              var msg;
              if (json && json.ok) {
                var added = json.added || {};
                msg =
                  '已加「' +
                  (added.name || name || '新号') +
                  '」（' +
                  (added.akMasked || '') +
                  '），现在共 ' +
                  json.remaining +
                  ' 个号';
                // 加成功了就把表单收起来、三个输入框清空 —— 否则下次点开还是这组
                // 已经加过的 AK，一提交就被 duplicate-ak 拒，看着像功能坏了。
                setAddOpen(false);
                setAddName('');
                setAddAk('');
                setAddSk('');
              } else {
                msg = '没加成：' + ((json && (json.message || json.error)) || '未知原因');
              }
              setState(function (prev) {
                var next = Object.assign({}, prev);
                next.flash = msg;
                return next;
              });
              busy.current = false;
              if (json && json.ok) setTimeout(function () { load(true) }, 400);
            })
            .catch(function (e) {
              setState(function (prev) {
                var next = Object.assign({}, prev);
                next.flash = '没加成：' + String(e && e.message ? e.message : e);
                return next;
              });
              busy.current = false;
            });
        }

        function doCheckinAll(ev) {
          if (ev && ev.preventDefault) ev.preventDefault();
          if (busy.current) return;
          busy.current = true;
          setState(function (prev) {
            var next = Object.assign({}, prev);
            next.flash = TEXT.claiming;
            return next;
          });
          fetch(CHECKIN_URL + '?all=1', {
            method: 'POST',
            headers: { accept: 'application/json' },
            body: '{}',
          })
            .then(function (r) {
              return r.json();
            })
            .then(function (json) {
              var msg = '';
              if (json && json.ok) {
                var n = num(json.claimedCount, 0);
                var g = num(json.gained, 0);
                var total = num(json.total, 0);
                // 2026-12-12：标了 skip_checkin 的号一个上游请求都没发，不该算进分母。
                // 服务端 total 仍是全部号数（它还要用来对账），所以分母要自己减掉。
                // 不减的话四个死号会把「3/15 个号签上」说成「3/19」，数字对不上账。
                var skipped = num(json.skippedCount, 0);
                var tried = Math.max(0, total - skipped);
                msg =
                  n > 0
                    ? '全部领取：' + n + '/' + tried + ' 个号签上，共 +' + fmt(g) + ' 积分'
                    : '全部领取：' + tried + ' 个号都不是可领状态（今天已签或暂无活动）';
                // 跳过要说出来：否则用户会以为「点了按钮所有号都跑过了」。
                if (skipped > 0) msg += '；另有 ' + skipped + ' 个号已标记不签到，没发请求';
                // 有号失败时把失败原因带上，不然「没签上」看不出是为什么。
                var bad = (json.results || []).filter(function (x) {
                  return x && !x.ok;
                });
                if (bad.length > 0) {
                  msg += '；' + bad.length + ' 个号出错：' + String(bad[0].message || bad[0].error || '未知原因');
                }
              } else {
                msg = '全部领取失败：' + ((json && (json.message || json.error)) || '未知原因');
                if (json && json.error === 'checkin-in-progress') msg = String(json.message || '另一路签到正在进行，这一下没发请求');
                if (json && json.hint) msg += '；' + json.hint;
              }
              setState(function (prev) {
                var next = Object.assign({}, prev);
                next.flash = msg;
                return next;
              });
              busy.current = false;
              setTimeout(function () { load(true) }, 400);
            })
            .catch(function (e) {
              setState(function (prev) {
                var next = Object.assign({}, prev);
                next.flash = '全部领取失败：' + String(e && e.message ? e.message : e);
                return next;
              });
              busy.current = false;
            });
        }

        function doCheckin(ev) {
          if (ev && ev.preventDefault) ev.preventDefault();
          if (busy.current) return;
          busy.current = true;
          setState(function (prev) {
            var next = Object.assign({}, prev);
            next.flash = TEXT.claiming;
            return next;
          });
          fetch(CHECKIN_URL, {
            method: 'POST',
            headers: { accept: 'application/json' },
            body: '{}',
          })
            .then(function (r) {
              return r.json();
            })
            .then(function (json) {
              var msg = '';
              if (json && json.ok && json.claimed) {
                msg = '已领取 +' + fmt(json.credit) + ' 积分' + (json.confirmed ? '' : '（待确认）');
                // 补领到的东西也要说出来 —— 否则「主活动 +100」后面悄悄多了
                // 一笔补领，用户只看到 +100，会以为少领了。
                var extra = json.extra || [];
                if (extra.length > 0) msg += '；' + extra.join('；');
              } else if (json && json.ok && !json.claimed) {
                msg =
                  json.reason === 'already-claimed' ? '今天已经签过了' : '现在不可领取（' + (json.status || '未知状态') + '）';
                // 补确认的结果也要说出来（「补确认 学生认证领积分(2) 成功」）。
                var extra2 = json.extra || [];
                if (extra2.length > 0) msg += '；' + extra2.join('；');
              } else {
                msg = '领取失败：' + ((json && (json.message || json.error)) || '未知原因');
                if (json && json.error === 'checkin-in-progress') msg = String(json.message || '另一路签到正在进行，这一下没发请求');
                // 「需要本人操作」的码（42305 抽奖类、40001 需先做动作）不是故障，
                // 把能照做的解释补在后面 —— 只说「领取失败」会让人以为自己漏了积分。
                if (json && json.hint) msg += '；' + json.hint;
              }
              var nextData = s.data;
              if (json && json.credits && s.data) {
                nextData = Object.assign({}, s.data, { credits: json.credits });
              }
              setState({ phase: 'ready', data: nextData, error: null, flash: msg, staleAt: null });
              busy.current = false;
              // 领完再刷一次状态，把「今天已领」的徽标带上。
              setTimeout(function () { load(true) }, 400);
            })
            .catch(function (e) {
              setState(function (prev) {
                var next = Object.assign({}, prev);
                next.flash = '领取失败：' + String(e && e.message ? e.message : e);
                return next;
              });
              busy.current = false;
            });
        }

        var data = s.data || {};
        var credits = data.credits || null;
        var checkin = data.checkin || null;
        // 账号列表与「是否多号」在好几处都要用（指标区、账号区），
        // 统一在顶部算一次 —— 分散算容易在某一处用到位移前的值。
        var accs = data.accounts || null;
        var multi = !!(accs && accs.length > 1);
        // 账号行的六列宽度。行与列标题共用，见 accountsBlock。
        // 积分列定宽 96px：数字右对齐后小数点才连成一列。
        var ACC_GRID_COLS = '14px minmax(80px,1.2fr) 96px minmax(56px,0.7fr) minmax(70px,1fr) auto';

        // 同一个账号的两个登录方式要能认出来（2026-11-24 加）。
        //
        // 起因：面板上出现了一行 `hid_yo95t-_rq_12nw7`，余额 3755.61 / 已用 20844.39，
        // 跟「默认」那一行**逐字段相同**。看着像第十个号，其实是同一个华为云账号 ——
        // 一个用长期 AK（HPUA…），一个用码道 IDE 登录态的 STS 临时凭据（HSTA…）。
        //
        // 为什么不能只看 AK：两者 AK 本来就不一样（HPUA vs HSTA），比不出来。
        // 为什么能看余额：同一个账号的 remain/amount/used 是同一份账，三个数全等
        // 才算「同一个」。只对比一个数会误判 —— 撞巧两个号余额相同是可能的。
        //
        // 判据保守：三个字段全部相等 + 金额不全为 0（全零的新号之间会互相撞）。
        var dupOf = {};
        (function () {
          if (!accs || accs.length < 2) return;
          var sig = function (a) {
            var c = a && a.credits;
            if (!c) return null;
            var r = num(c.remain, null), m = num(c.amount, null), u = num(c.used, null);
            if (r === null || m === null || u === null) return null;
            // 全零不算 —— 两个都没开通的号看起来会一模一样。
            if (r === 0 && m === 0 && u === 0) return null;
            return r.toFixed(2) + '|' + m.toFixed(2) + '|' + u.toFixed(2);
          };
          var firstBySig = {};
          for (var i = 0; i < accs.length; i += 1) {
            var a = accs[i];
            var s = sig(a);
            if (!s) continue;
            if (firstBySig[s] === undefined) {
              firstBySig[s] = i;
            } else {
              // 后出现的那个标成重复；指向先出现的那个（文件号优先，
              // 因为 IDE 号会过期，文件号不会）。
              var prev = firstBySig[s];
              var prevIsFile = accs[prev] && accs[prev].temporary !== true;
              var curIsFile = a && a.temporary !== true;
              if (!prevIsFile && curIsFile) {
                dupOf[prev] = i;
                firstBySig[s] = i;
              } else {
                dupOf[i] = prev;
              }
            }
          }
        })();

        // 顶部汇总条（2026-11-21 加）。
        //
        // 起因：多号时 metrics 的主数字被 `multi ? null` 整块藏掉，
        // 于是「四个号加起来还剩多少 / 一共多少额度」在面板上一个字都看不到，
        // 得自己把头几个号的数字心算加一遍。这条就是把那份总账显式画出来。
        //
        // 口径说明（别和别处混）：
        //   - 「合计余额 / 合计总额」= 各号 credits.remain / credits.amount 求和，
        //     只对拿得到 credits 的号求和；拿不到的号计入「N 个号查不到」，
        //     不按 0 计入 —— 按 0 会把总额算小，看着像额度丢了。
        //   - 「今日可领」= 各号 checkin.claimable 为真的笔数与金额之和。
        var summaryBar = null;
        (function () {
          var list = (accs && accs.length > 0) ? accs : null;
          if (!list) return;
          var totalRemain = 0;
          var totalAmount = 0;
          var withCredits = 0;
          var amountUnknown = 0;
          var missing = 0;
          var errCount = 0;
          var claimableCount = 0;
          var claimableSum = 0;
          // 今天已用合计（2026-11-27 加）。只对拿得到 usage.usedToday 的号求和；
          // 对不上账的号（usedToday 为 null）计入 todayUnknown，不按 0 算。
          var todaySum = 0;
          var todayCount = 0;
          var todayUnknown = 0;
          var signedCount = 0;
          list.forEach(function (a) {
            if (!a) return;
            if (a.error) errCount += 1;
            var rem = a.credits ? num(a.credits.remain, null) : null;
            var amt = a.credits ? num(a.credits.amount, null) : null;
            // 2026-11-27：余额拿得到就计入合计；总额缺失只记一笔，不再把整个号算成
            // 「查不到额度」。原来的写法在账号行只带 remain 时把每个号都判成缺失，
            // withCredits 归零、整条汇总不画 —— 余额、今天已用、签到全跟着消失。
            if (rem === null) {
              missing += 1;
            } else {
              totalRemain += rem;
              withCredits += 1;
              if (amt === null) amountUnknown += 1;
              else totalAmount += amt;
            }
            var ci = a.checkin || null;
            if (ci && ci.claimable) {
              claimableCount += 1;
              claimableSum += num(ci.amount, 0);
            }
            if (ci && ci.alreadyClaimed) signedCount += 1;
            var ut = a.usage ? num(a.usage.usedToday, null) : null;
            if (ut === null) todayUnknown += 1;
            else {
              todaySum += ut;
              todayCount += 1;
            }
          });
          if (withCredits === 0) return;

          var bits = [];
          // 总额只在每个号都拿得到时才显示成「余额 / 总额」；有缺的写成括号说明，
          // 不拿一部分号的总额当全部（会把百分比算高）。
          bits.push(
            amountUnknown === 0
              ? '合计 ' + fmt(totalRemain) + ' / ' + fmt(totalAmount)
              : '合计 ' + fmt(totalRemain) + '（' + amountUnknown + ' 个号总额未知）',
          );
          var pct = amountUnknown === 0 && totalAmount > 0 ? Math.round((totalRemain / totalAmount) * 100) : null;
          if (pct !== null) bits.push('剩 ' + pct + '%');
          // 2026-12-10 改一处误导性的措辞。
          //
          // 原来只要没有可领的号就写「今日无可领」。实测 15 个号全部已签时这一句
          // 紧挨着「今日已签 15/15 个号」，两句话说的是同一件事的第二遍 —— 而且
          // 「无可领」读起来像出了什么状况，实际是今天干完了。
          //
          // 拆成两种情况：
          //   · 有可领            → 「今日可领 N 笔 +X」（照旧）
          //   · 没有可领、但还有号没签 → 「N 个号今日未签」（这才是要人动手的）
          //   · 没有可领、全部已签   → 整句不写（后面那行已经说全了）
          if (claimableCount > 0) {
            bits.push('今日可领 ' + claimableCount + ' 笔 +' + fmt(claimableSum));
          } else if (signedCount < list.length) {
            bits.push((list.length - signedCount) + ' 个号今日未签');
          }
          if (missing > 0) bits.push(missing + ' 个号查不到额度');
          if (errCount > 0) bits.push(errCount + ' 个号出错');
          bits.push('今天已用 ' + fmt(r2(todaySum)));
          if (todayUnknown > 0) bits.push(todayUnknown + ' 个号今天用量对不上账');
          bits.push('今日已签 ' + signedCount + '/' + list.length + ' 个号');

          var low = pct !== null && totalRemain / totalAmount <= 0.2;
          summaryBar = react.createElement(
            'div',
            {
              key: 'sum',
              // 读屏支持（2026-11-22 加）：这些 bits 是几个并列的 span，
              // 不标 group 的话会被逐段念成孤立片段（「3 个号」「合计…」「剩 19%」），
              // 拼不成一句能听懂的账。aria-label 直接用同一批 bits 拼好，
              // 视觉上不变，听的人一次拿到完整汇总。
              role: 'group',
              'aria-label':
                (accs ? accs.length : 1) + ' 个号额度汇总：' + bits.join('，') + '。',
              style: {
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'baseline',
                gap: '4px 12px',
                marginTop: '6px',
                padding: '6px 10px',
                borderRadius: C_RADIUS,
                background: C_LAYER3,
                fontSize: '11px',
                lineHeight: '17px',
                color: C_MUTED,
                fontVariantNumeric: 'tabular-nums',
              },
            },
            react.createElement(
              'span',
              { key: 'n', style: { color: C_TEXT2, fontWeight: 600 } },
              (accs ? accs.length : 1) + ' 个号',
            ),
            react.createElement(
              'span',
              {
                key: 'r',
                style: {
                  color: low ? C_WARN : C_TEXT2,
                  fontWeight: 600,
                  fontSize: '12px',
                },
              },
              bits[0],
            ),
            bits.slice(1).map(function (t, i) {
              return react.createElement(
                'span',
                {
                  key: 'b' + i,
                  style: {
                    color:
                      t.indexOf('可领') >= 0 && claimableCount > 0
                        ? C_BRAND
                        : t.indexOf('今天已用') === 0
                          ? todaySum > 0
                            ? C_BRAND
                            : C_MUTED
                          : t.indexOf('出错') >= 0 || t.indexOf('查不到') >= 0 || t.indexOf('对不上账') >= 0
                            ? C_WARN
                            : C_MUTED,
                  },
                },
                t,
              );
            }),
          );
        })();

        var head = react.createElement(
          'div',
          {
            key: 'head',
            style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' },
          },
          react.createElement(
            'div',
            { style: { fontSize: '12px', fontWeight: 600, color: C_TEXT2 } },
            TEXT.title,
          ),
          // 右侧两个按钮必须包一层：head 是 space-between 的两栏布局，
          // 再塞第三个子节点会被摊到正中间去。
          react.createElement(
            'div',
            { key: 'head-btns', style: { display: 'flex', alignItems: 'center', gap: '2px' } },
            // 加号入口放这儿、不放账号区：单号时账号区整块不渲染（见 accountsBlock），
            // 而「再加一个号」恰恰是单号用户最需要看到的入口。
            react.createElement(
              'button',
              {
                key: 'add',
                type: 'button',
                title: '往凭据文件里再加一个华为云账号',
                onClick: function (ev) {
                  if (ev && ev.preventDefault) ev.preventDefault();
                  setAddOpen(!addOpen);
                },
                style: {
                  fontSize: '11px',
                  fontWeight: 600,
                  color: addOpen ? C_BRAND : C_MUTED,
                  background: 'transparent',
                  border: '1px solid ' + C_BORDER_SOFT,
                  borderRadius: '6px',
                  cursor: 'pointer',
                  padding: '2px 7px',
                  lineHeight: '15px',
                },
              },
              addOpen ? '取消' : '+ 加号',
            ),
            react.createElement(
              'button',
              {
                key: 'refresh',
                type: 'button',
                title: refreshing ? '正在向上游取数…' : '立刻刷新（跳过 45 秒缓存）',
                onClick: function () { load(true) },
                disabled: refreshing,
                style: {
                  fontSize: '11px',
                  color: refreshing ? C_MUTED : C_TEXT2,
                  background: 'transparent',
                  border: 'none',
                  cursor: refreshing ? 'default' : 'pointer',
                  padding: '2px 4px',
                },
              },
              refreshing ? '刷新中…' : TEXT.refresh,
            ),
          ),
        );

        if (s.phase === 'loading') {
          return card(react, 'codearts', null, [head, note(react, 'load', '读取中…')], {});
        }

        // 刷新失败时：有旧数据就继续显示旧数据，只加一条「多久前」的提示；
        // 从没拿到过数据（首屏就失败）才整块报错。见 load() 里 catch 的注释。
        var hasData = !!(s.data && s.data.ok);
        if (s.error && !hasData) {
          return card(react, 'codearts', null, [head, note(react, 'err', '读取失败：' + s.error, C_WARN, true)], {
            accent: C_WARN,
          });
        }

        // 陈旧提示：把「上次成功是几点」翻译成「几分钟前」。
        // 后端每条响应都带 at（ISO 时间），但那只说明「这条响应什么时候生成的」；
        // 失败重试时要说明的是「你现在看到的数字有多旧」，所以优先用 staleAt
        // （本次失败的时刻），没有才退回 data.at。
        var staleNote = null;
        if (s.error && hasData) {
          var sinceMs = typeof s.staleAt === 'number' ? Date.now() - s.staleAt : null;
          var sinceText = '';
          if (sinceMs !== null && sinceMs >= 0) {
            var mins = Math.round(sinceMs / 60000);
            sinceText = mins < 1 ? '刚刚' : mins < 60 ? mins + ' 分钟前' : Math.round(mins / 60) + ' 小时前';
          }
          var atText = '';
          if (typeof data.at === 'string') {
            var dt = new Date(data.at);
            if (!isNaN(dt.getTime())) {
              atText = ('0' + dt.getHours()).slice(-2) + ':' + ('0' + dt.getMinutes()).slice(-2);
            }
          }
          var bits = ['这一次没刷新成功：' + s.error];
          if (sinceText) bits.push('数据停留在 ' + sinceText);
          if (atText) bits.push('(' + atText + ' 取得)');
          staleNote = note(react, 'stale', bits.join('，'), C_WARN);
        }

        if (!data.ok) {
          var reason = data.error || '';
          var hint =
            reason === 'credential-file-missing' || reason === 'credential-file-broken'
              ? TEXT.noCredential + (data.path ? '：' + data.path : '')
              : reason === 'signature-rejected'
                ? TEXT.signRejected
                : reason === 'upstream-unreachable'
                  ? TEXT.unreachable
                  : '状态未知：' + (reason || '空响应');
          return card(react, 'codearts', null, [head, note(react, 'hint', hint, C_WARN)], { accent: C_WARN });
        }

        // 三块数字各说各的，不要混：
        //   余额 = 剩余积分
        //   今天用了 = 日基线差值（host 侧算好，跨天自动重置）
        //   本周期已用 = 上游给的 package_credit_used，是这个计费周期累计
        var usage = data.usage || null;
        var usedToday = usage ? num(usage.usedToday, null) : null;
        var usedCycle = credits ? num(credits.used, null) : null;
        var remain = credits ? num(credits.remain, null) : null;
        var amount = credits ? num(credits.amount, null) : null;
        // 进度条只表达一件事：**还剩多少百分比**。
        //
        // 分母固定用 credits.amount（上游给的周期总额），不用「已用 + 余额」自己
        // 拼 —— 那两个数在上游是分开统计的，加起来未必等于总额（有赠送、有结转），
        // 自己拼出来的分母会让进度条和「周期总额」那一行对不上。
        // 分母为 0 或缺失时不画进度条，宁可少一个控件，也不给一个除以 0 的假条。
        var leftPct =
          remain !== null && amount !== null && amount > 0
            ? Math.max(0, Math.min(100, (remain / amount) * 100))
            : null;
        // 三档配色：宽裕绿、吃紧橙、见底红。分界放在 50% / 20% 是因为
        // 这几个号的周期额度按天匀速花，剩一半约等于「还有一半时间」，
        // 剩两成基本就是几天内要见底，值得提前变成警告色。
        var leftColor =
          leftPct === null ? C_MUTED : leftPct <= 20 ? C_DANGER : leftPct <= 50 ? C_WARN : C_OK;

        // 套餐明细块（2026-11-22 加）。默认收起，点「明细」展开。
        //
        // 这些字段后端一直算好了（parseCredits 的 specCode / packageStatus /
        // expiring / breakdown / features），前端此前只取 remain / amount / used
        // 三个，其余全扔——加这一块不产生任何新请求，纯展示。
        //
        // features 只原样列 name 与 enable，**不解释**。2026-11-17 就因为把
        // PromptCenter 的 enable=false 写成「体验版未开通」被记过一次：那个字段
        // 的语义没验证过，照抄可以，下结论不行。
        var pkgBlock = null;
        if (credits) {
          var bd = credits.breakdown && credits.breakdown.length ? credits.breakdown : [];
          var feat = credits.features && credits.features.length ? credits.features : [];
          var pkgRows = [];
          if (credits.specCode) pkgRows.push(['套餐编码', String(credits.specCode)]);
          if (credits.packageStatus) pkgRows.push(['套餐状态', String(credits.packageStatus)]);
          if (credits.isTokenPackage) pkgRows.push(['计量方式', 'Token 包']);
          else if (credits.isCreditPackage) pkgRows.push(['计量方式', '积分包']);
          // expiring 是「本期即将过期」的积分，缺字段时按「未公示」写，不写 0 ——
          // 0 会被读成「确认没有要过期的」，而缺字段只代表上游没给。
          pkgRows.push([
            '即将过期',
            typeof credits.expiring === 'number' ? fmt(credits.expiring) : '未公示',
          ]);
          var pkgDetail = [];
          if (bd.length > 0) {
            pkgDetail.push(
              react.createElement(
                'div',
                { key: 'bd', style: { fontSize: '11px', lineHeight: '17px', color: C_MUTED } },
                [
                  react.createElement('div', { key: 'bd-l', style: { color: C_TEXT2 } }, '积分构成'),
                ].concat(
                  bd.map(function (x, i) {
                    return react.createElement(
                      'div',
                      { key: 'bd-' + i, style: { paddingLeft: '8px' } },
                      '· ' + String(x.name) + ' ' + fmt(num(x.remain, 0)),
                    );
                  }),
                ),
              ),
            );
          }
          if (feat.length > 0) {
            pkgDetail.push(
              react.createElement(
                'div',
                { key: 'ft', style: { fontSize: '11px', lineHeight: '17px', color: C_MUTED } },
                [
                  react.createElement('div', { key: 'ft-l', style: { color: C_TEXT2 } }, '套餐特性（原样照抄）'),
                ].concat(
                  feat.map(function (x, i) {
                    return react.createElement(
                      'div',
                      { key: 'ft-' + i, style: { paddingLeft: '8px' } },
                      '· ' + String(x.name) + '：' + (x.enable === true ? 'enable=true' : 'enable=false'),
                    );
                  }),
                ),
              ),
            );
          }
          if (credits.packageUrl) {
            pkgDetail.push(
              react.createElement(
                'a',
                {
                  key: 'url',
                  href: String(credits.packageUrl),
                  target: '_blank',
                  rel: 'noreferrer',
                  style: { fontSize: '11px', color: C_BRAND, textDecoration: 'none' },
                },
                '去华为云看这个套餐 →',
              ),
            );
          }
          pkgBlock = react.createElement(
            'div',
            { key: 'pkg', style: { marginTop: '6px' } },
            [
              react.createElement(
                'button',
                {
                  key: 'pkg-btn',
                  type: 'button',
                  // aria-expanded 让读屏知道这块是开着还是收着。三角符号对
                  // 视觉用户一眼就懂，对读屏只是一串没有语义的字符。
                  'aria-expanded': pkgOpen,
                  'aria-label': '套餐明细' + (credits.packageName ? '（' + credits.packageName + '）' : ''),
                  onClick: function (ev) {
                    if (ev && ev.preventDefault) ev.preventDefault();
                    setPkgOpen(!pkgOpen);
                  },
                  style: {
                    fontSize: '11px',
                    color: pkgOpen ? C_BRAND : C_MUTED,
                    background: 'transparent',
                    border: 'none',
                    cursor: 'pointer',
                    padding: '0',
                    fontFamily: 'inherit',
                  },
                },
                (pkgOpen ? '▾ ' : '▸ ') + '套餐明细' + (credits.packageName ? '（' + credits.packageName + '）' : ''),
              ),
              !pkgOpen
                ? null
                : react.createElement(
                    'div',
                    {
                      key: 'pkg-body',
                      style: {
                        marginTop: '4px',
                        paddingLeft: '8px',
                        borderLeft: '2px solid ' + C_BORDER_SOFT,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '4px',
                      },
                    },
                    [
                      react.createElement(
                        'div',
                        {
                          key: 'kv',
                          style: {
                            display: 'flex',
                            flexWrap: 'wrap',
                            gap: '2px 14px',
                            fontSize: '11px',
                            lineHeight: '17px',
                            color: C_MUTED,
                            fontVariantNumeric: 'tabular-nums',
                          },
                        },
                        pkgRows.map(function (r, i) {
                          return react.createElement(
                            'span',
                            { key: 'kv-' + i },
                            r[0] + ' ' + r[1],
                          );
                        }),
                      ),
                    ].concat(pkgDetail),
                  ),
            ],
          );
        }

        var metrics = react.createElement(
          'div',
          {
            key: 'm',
            style: { marginTop: '2px' },
          },
          [
            // 主数字：余额。放大、独立一行 —— 这是打开卡片第一眼要看的东西。
            //
            // 原来四个数字等宽平铺（余额 / 今天用了 / 本周期已用 / 本周期总额），
            // 谁也不比谁显眼。但用户每天关心的是「还剩多少」，其次是「今天花了多少」，
            // 「本周期总额」基本是个背景数。同权重排列等于让读者自己分主次。
            multi
              ? null
              : react.createElement(
                  'div',
                  {
                    key: 'big',
                    // 读屏支持（2026-11-22 加）：26px 的数字和「积分余额」是两个 span，
                    // 不标的话会被念成「10579.44」「积分余额」两截，听不出谁是谁。
                    role: 'group',
                    'aria-label':
                      '积分余额 ' + fmt(remain) + (amount !== null ? '，周期总额 ' + fmt(amount) : ''),
                    style: { display: 'flex', alignItems: 'baseline', gap: '6px' },
                  },
                  [
                    react.createElement(
                      'span',
                      {
                        key: 'v',
                        style: {
                          fontSize: '26px',
                          lineHeight: '32px',
                          fontWeight: 600,
                          color: remain !== null && remain <= 0 ? C_WARN : C_OK,
                          fontVariantNumeric: 'tabular-nums',
                        },
                      },
                      fmt(remain),
                    ),
                    react.createElement(
                      'span',
                      { key: 'u', style: { fontSize: '11px', color: C_MUTED } },
                      '积分余额',
                    ),
                    remain !== null && remain <= 0
                      ? react.createElement(
                          'span',
                          { key: 'w', style: { fontSize: '11px', color: C_WARN, fontWeight: 600 } },
                          '⚠ 额度已耗尽',
                        )
                      : null,
                  ],
                ),
            // 额度进度条（2026-11-22 加）。分母固定是周期总额，条上写明，
            // 省得有人把它当成「今天用了多少」的进度。
            leftPct === null
              ? null
              : react.createElement(
                  'div',
                  { key: 'bar', style: { marginTop: '6px' } },
                  [
                    react.createElement(
                      'div',
                      {
                        key: 'bar-track',
                        style: {
                          height: '6px',
                          borderRadius: '3px',
                          background: C_LAYER3,
                          overflow: 'hidden',
                        },
                      },
                      react.createElement('div', {
                        key: 'bar-fill',
                        // 读屏支持（2026-11-22 加）：这条填充块本身没有文字，
                        // 只有一个宽度百分比。不标 progressbar 的话读屏直接跳过它，
                        // 听的人只能等下面那行 bar-cap —— 那行是文字，能被念到，
                        // 但语义上「进度」不在它身上。补上 role 与 valuenow。
                        role: 'progressbar',
                        'aria-valuenow': Math.round(leftPct),
                        'aria-valuemin': 0,
                        'aria-valuemax': 100,
                        'aria-label': '额度剩余百分比',
                        'aria-valuetext':
                          '剩余 ' + leftPct.toFixed(leftPct < 1 ? 2 : 1) + '%',
                        style: {
                          width: leftPct.toFixed(1) + '%',
                          height: '100%',
                          borderRadius: '3px',
                          background: leftColor,
                          transition: 'width 240ms ease',
                        },
                      }),
                    ),
                    react.createElement(
                      'div',
                      {
                        key: 'bar-cap',
                        style: { fontSize: '11px', color: C_MUTED, marginTop: '3px' },
                      },
                      '剩余 ' +
                        leftPct.toFixed(leftPct < 1 ? 2 : 1) +
                        '%（' +
                        fmt(remain) +
                        ' / ' +
                        fmt(amount) +
                        '，按周期总额算）',
                    ),
                  ],
                ),
            // 套餐明细（2026-11-22 加）。默认收起，点一下展开。
            //
            // 后端一直都把这些字段算出来了（parseCredits 里 expiring/breakdown/
            // specCode/packageStatus/packageUrl/features），前端一直只用了
            // remain/amount/used 三个，剩下的全扔了。加这一块不产生任何新请求。
            //
            // features 只原样列 name 和 enable，**不解释成「未开通」**：
            // 2026-11-17 就因为把 PromptCenter 的 enable=false 写成
            // 「体验版未开通」被记过一次 —— 那个字段的语义没验证过，
            // 只许照抄，不许下结论。
            pkgBlock,
            // 本机用量账本（2026-11-27）：默认收起一行，展开看 token 花在哪。
            usageBlock(react, ledger, setLedger),
            // 副信息：今天用了 / 本周期已用 / 总额，一行小字，用 · 分隔。
            react.createElement(
              'div',
              {
                key: 'sub',
                style: {
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: '4px 14px',
                  marginTop: '2px',
                  fontSize: '11px',
                  color: C_MUTED,
                  fontVariantNumeric: 'tabular-nums',
                },
              },
              [
                react.createElement(
                  'span',
                  { key: 't', style: { color: usedToday !== null && usedToday > 0 ? C_BRAND : C_MUTED } },
                  '今天用了 ' + fmt(usedToday),
                ),
                usedCycle !== null
                  ? react.createElement('span', { key: 'c' }, '本周期已用 ' + fmt(usedCycle))
                  : null,
                amount !== null ? react.createElement('span', { key: 'a' }, '周期总额 ' + fmt(amount)) : null,
                // 多号时点明这三个数属于哪个号 —— 账号区列了几个号各自的余额，
                // 但「今天用了/本周期已用」只算当前选中的那个。不写归属，
                // 读的人会以为是合计。
                multi && data.accountName
                  ? react.createElement(
                      'span',
                      { key: 'who', style: { color: C_MUTED, opacity: 0.85 } },
                      '（这三项只是「' + data.accountName + '」一个号；全部号的余额合计、今天已用合计在上面那条汇总里）',
                    )
                  : null,
              ].filter(Boolean),
            ),
          ],
        );

        // 积分即将过期（2026-11-24 加）。
      //
      // 为什么单独提：`credits.expiring` 一直有值（实测默认号 32.35），
      // 但它现在只躺在「套餐明细」折叠区里 —— 不点开永远看不到，
      // 而那部分积分到点就是**直接消失**，不是折算。
      //
      // 借鉴 thevibeworks/claude-code-statusline 的「Quiet until it bites」：
      // 常态不报，只在这笔积分大到值得处理时才说一句。
      // 阈值取「占比 ≥ 1%」：32.35 / 24600 = 0.13%，属噪音，不报；
      // 如果哪天真掉了 300 分，占比 1.2%，就会露出来。
      // 绝对值也设个下限 50，避免小额号被百分比放大成噪音。
      var expiringNote = null;
      (function () {
        var ex = credits && typeof credits.expiring === 'number' ? credits.expiring : null;
        if (ex === null || ex <= 0) return;
        var amt = typeof credits.amount === 'number' ? credits.amount : null;
        var share = amt && amt > 0 ? ex / amt : null;
        var worthTelling = ex >= 50 && (share === null || share >= 0.01);
        if (!worthTelling) return;
        var pctText = share !== null ? '（占总额 ' + (share * 100).toFixed(1) + '%）' : '';
        expiringNote = note(
          react,
          'expiring',
          '⚠ 有 ' + fmt(ex) + ' 积分即将过期' + pctText + '，到期即失效、不折算。'
            + '这笔钱现在在「套餐明细」里才看得到，所以提前提一句。',
          C_WARN,
        );
      })();

      var period =
          credits && credits.startDate && credits.endDate
            ? note(
                react,
                'period',
                '计费周期 ' +
                  credits.startDate +
                  ' 至 ' +
                  credits.endDate +
                  (credits.packageName ? ' · ' + credits.packageName : ''),
              )
            : null;

        // 签到行：三种态 —— 可领 / 已领 / 状态未知。
        var claimBtn = null;
        var claimNote = null;
        if (checkin) {
          if (checkin.claimable) {
            // 领取中要把按钮画成「正在领」并禁掉。
            //
            // 原来只有 busy.current 这个不可见的锁挡重复点击，按钮看起来照旧能点：
            // 用户点一下没反应（请求要几秒），会以为坏了再点几次。flash 文案
            // 虽然会写「领取中…」，但那行在卡片底部，按钮自己没有任何变化。
            var claiming = s.flash === TEXT.claiming;
            claimBtn = react.createElement(
              'button',
              {
                key: 'btn',
                type: 'button',
                onClick: doCheckin,
                disabled: claiming,
                style: {
                  fontSize: '12px',
                  fontWeight: 600,
                  color: '#fff',
                  background: claiming ? C_MUTED : C_BRAND,
                  border: 'none',
                  borderRadius: '6px',
                  padding: '5px 12px',
                  cursor: claiming ? 'default' : 'pointer',
                },
              },
              claiming ? TEXT.claiming : '领 ' + fmt(checkin.amount) + ' 积分',
            );
          } else if (checkin.alreadyClaimed) {
            // 多号时账号区每行已经写了「今天已签」，这里不再重复一遍。
            // 但金额是新信息：签完当天加了多少分只有这一行能回答
            // （服务端 checkin.amount 已签后照常返回，此前前端一直没画）。
            var got = checkin.amount ? '+' + fmt(checkin.amount) : '';
            claimNote = multi
              ? null
              : note(react, 'cn-claimed', got ? '今天已领 ' + got + '，明天再来' : '今天已领，明天再来', C_OK);
          } else {
            claimNote = note(react, 'cn-unknown', TEXT.checkin + '状态：' + (checkin.status || '未知'), C_MUTED);
          }
        } else if (data.checkinError) {
          claimNote = note(react, 'cn-err', '活动列表读取失败：' + data.checkinError, C_MUTED);
        }

        var accountsBlock = null;
        var orphanBlock = null;
        // 只有多个号时才画这一区。单号用户看到的界面与改造前完全一样 ——
        // 单号还画一个「账号列表」纯属噪音。
        if (accs && accs.length > 1) {
          // 学生福利的「连续行合并」预扫描（2026-11-25）。
          //
          // 为什么要预扫描而不是在 map 里判断：map 是一次一行、顺序执行，
          // 走到第 2 行时**看不到后面还有几行是同一款**。要在首行就写出
          // 「小号4700、新号7600…等 9 个号各 9000 未领」，必须先把整列扫一遍。
          //
          // 做法：给每行算一个指纹（几笔 + 金额 + 明细），然后找出**连续相同**的区间。
          // 只合并连续行，不合并散落的 —— 散落的行合在一起会让人以为它们有共同点，
          // 而相邻本来就是最容易「一眼扫过去」的位置。
          //
          // 输出：stuGroups[i] = { key, members, count, lead: true|false }
          //   只有**显示顺序上的第一个**标 lead:true（它负责写汇总），其余行写「同款」。
          //
          // 2026-12-11 修一处错位：原来分组按 `accs` 原始顺序算，而渲染按显示顺序
          // （选中的号置顶）排。两者一错位，首行写了「同款」、被参照的汇总行却排在
          // 它下面两行 —— 实测四号4600 被选中置顶后，第一行就是「同款 4000」，
          // 而「小号4700、新号7600…等 14 个号 未领 4000」在它后面。
          // 「同款」指的是「跟上一行一样」，上一行不存在时它没有指代对象。
          // 现在按**显示顺序**分组：传进来的 orderIdx 已经是排好序的 accs 索引。
          function buildStuGroups(orderIdx) {
            function keyOf(a) {
              var sc = a && a.studentCampaigns ? a.studentCampaigns : null;
              if (!sc || sc.length === 0) return null;
              var un = sc.filter(function (x) {
                return x && !x.alreadyClaimed;
              });
              if (un.length === 0) return 'c|' + sc.length;
              var unpaid = un.reduce(function (n, x) {
                return n + (typeof x.amount === 'number' ? x.amount : 0);
              }, 0);
              var titles = un
                .map(function (x) {
                  return x.title + ' ' + fmt(typeof x.amount === 'number' ? x.amount : 0);
                })
                .join('、');
              // 2026-12-10：指纹要带上「有几笔真能领」。
              // 起因：15 个号里 14 个的学生认证没做（status=null + claimable=false），
              // 它们的「未领」和「可领」金额可能一模一样。只按金额分组的话，
              // 一个真能领的号会被并进「都没资格领」的那一组，汇总行就把
              // 「现在去点就能拿到」这件事说没了。
              var can = un.filter(function (x) {
                return x && x.claimable === true;
              }).length;
              return 'u|' + un.length + '|' + can + '|' + unpaid + '|' + titles;
            }
            // orderIdx 是**显示顺序**上的 accs 索引（选中号已置顶、空号已剔除）。
            var list = orderIdx || [];
            var out = {};
            var i = 0;
            while (i < list.length) {
              var k = keyOf(accs[list[i]]);
              if (k === null) { i += 1; continue; }
              var j = i + 1;
              while (j < list.length && keyOf(accs[list[j]]) === k) j += 1;
              var count = j - i;
              var members = [];
              for (var m = i; m < j; m += 1) members.push(list[m]);
              for (var n = i; n < j; n += 1) {
                out[list[n]] = { key: k, members: members, count: count, lead: n === i };
              }
              i = j;
            }
            return out;
          }
          // 2026-12-08 重排：参照账号池类面板的通行排法（已登录在前、失效/空号在后成组），
          // 这里把 15 个号分成两组 ——
          //   · 主列表：有余额、或今天有消耗、或签到可领/出错的号（要人看的号）
          //   · 空号组：余额为 0、今天没消耗、签到也只剩「已签」的号，折叠成一行
          // 折叠行同样带「展开 / 收起」，签到照常（空号每天都签，+50 也是分）。
          var ordered = accs.map(function (a, i) { return { a: a, i: i } })
          var isEmptyAcc = function (a) {
            if (!a) return false
            var rem = a.credits ? num(a.credits.remain, null) : null
            if (rem !== 0) return false
            var ut = a.usage && typeof a.usage.usedToday === 'number' ? a.usage.usedToday : null
            // 2026-12-10 修一处误判：usedToday === null 是「今天用了多少推不出来」
            // （host 校验不过、标了 untrusted），不是「今天没花」。原来只挡 ut > 0，
            // null 直接放行 —— 于是一个今天可能花了几千分的号会被折进「空号组」，
            // 而折叠行还把「今天 0」写死，等于替它编了一个数字。
            // 判据反过来：拿不到今日用量就不算空号，留在主列表里显示「今天 —」。
            if (ut === null) return false
            if (ut > 0) return false
            var ci = a.checkin || null
            // 签到可领 / 状态未知的号不算空号 —— 它还有要人处理的动作。
            if (ci && (ci.claimable || !ci.alreadyClaimed)) return false
            // 2026-12-11：学生福利真能领的号也不算空号 —— 同一条道理。
            //
            // 这条判据原来只认签到，注释里写着「它还有要人处理的动作」，却没把
            // 学生福利算进去。实测 4 个空号各挂 4000 未领（合计 16000）被折进
            // 折叠行 —— 当时它们的 claimable 都是 false（学生认证没做），所以
            // 数值上没造成损失；但只要哪天做了认证变成 claimable:true，
            // 一个「现在去点就能拿 4000」的号就会躲进折叠行，得先展开才看得见。
            //
            // 只挡 claimable===true，不挡「未领」：claimable 为 false 的未领
            // 本来就去不了（要本人过认证），把 14 个这样的号全留在主列表，
            // 等于把折叠这个功能废掉。
            var sc = a.studentCampaigns || null
            if (sc && sc.some(function (x) { return x && x.claimable === true && !x.alreadyClaimed })) return false
            return true
          }
          var mainRows = []
          var emptyAccs = []
          ordered.forEach(function (o) {
            if (isEmptyAcc(o.a)) emptyAccs.push(o.a)
            else mainRows.push(o)
          })
          // 选中的号永远置顶：它是对话正在用的那一个。
          mainRows.sort(function (x, y) {
            if (!!x.a.selected !== !!y.a.selected) return x.a.selected ? -1 : 1
            return x.i - y.i
          })
          // 分组的「首行」必须按**最终显示顺序**定，所以放在排序之后算。
          var stuGroups = buildStuGroups(mainRows.map(function (o) { return o.i }))
          // 空号组里还没领的学生福利合计（2026-12-11）。
          //
          // 起因：「4 个空号（尾号5859、尾号3506 等）」这句话让人以为这些号没东西可拿，
          // 实测它们每个都挂着 4000 学生福利未领（合计 16000）。折叠是为了省行，
          // 不是为了把「还有钱没领」藏起来 —— 数字必须进按钮文案。
          var foldedStuUnclaimed = emptyAccs.reduce(function (sum, a) {
            var sc = a && a.studentCampaigns ? a.studentCampaigns : null
            if (!sc) return sum
            return sum + sc.reduce(function (n, x) {
              return x && !x.alreadyClaimed && typeof x.amount === 'number' ? n + x.amount : n
            }, 0)
          }, 0)
          var accRows = mainRows.map(function (o) {
            var a = o.a
            var i = o.i
            var rem = a && a.credits ? num(a.credits.remain, null) : null;
            var ci = a && a.checkin ? a.checkin : null;
            // 这个号自己的「今天用了」（2026-11-24 加）。
            //
            // 为什么每个号都要显示：多号时，卡片底部那行「今天用了 X」只讲
            // **选定号**一个。其余 8 个号今天花了多少，之前根本看不到 ——
            // 而后端刚刚（同一天）才补上 accounts[i].usage 的计算。
            //
            // 判据口径与顶层那行一致：usedToday 是「今天到现在总共花了多少」。
            // 2026-11-27 改：reset=true 只表示「基线刚重设」（新的一天 / 周期重置 /
            // 额度被砍），host 侧已经把重置前的今日消耗带过去了，**数字仍然有效**；
            // 真正「推不出来」的是 usedToday===null（host 校验不过，标了 untrusted）。
            var uToday = null;
            var uReset = false;
            if (a && a.usage && typeof a.usage.usedToday === 'number') {
              uToday = a.usage.usedToday;
              uReset = a.usage.reset === true;
            }
            // 「推不出来」= host 判定算错、拒答（usedToday 不是数字）。与 uReset 是两回事。
            var uUnknown = uToday === null;
            var stateText;
            // 状态标签的色档（2026-11-22 加）。
            // 文案一个字都不改，只加底色和圆角 —— 账号行有 5 列，纯文字时
            // 一眼扫下去分不出「可领」和「查不到」，得逐行读。
            // 色档只取后端真实存在的状态，没有的分支不自造：
            //   brand = 有可领 / ok = 已签完 / warn = 出错（401 或别的原因）/ muted = 无活动
            var stateTone = 'muted';
            if (ci) {
              // 已签也要带金额（「已签 +1000」），不然签完当天加了几分就看不到了。
              if (ci.alreadyClaimed) {
                stateText = ci.amount ? '已签 +' + fmt(ci.amount) : '今天已签';
                stateTone = 'ok';
              } else if (ci.claimable) {
                stateText = '可领 ' + fmt(ci.amount);
                stateTone = 'brand';
              } else {
                stateText = '状态 ' + (ci.status || '未知');
                stateTone = 'muted';
              }
            } else {
              // 「查不到」有好几种原因，混成一句「查询失败」用户只会以为坏了。
              // 实测最常见的两种：
              //   · status-401 —— STS 临时凭据过期（IDE 那个号关掉 IDE 后就是这样）
              //   · 网络问题 —— 这次没探到
              var err = (a && a.error) || '';
              if (err === 'status-401') {
                stateText = a && a.temporary ? '凭据已过期（重开 IDE 或重新登录）' : '签名被拒（AK/SK 可能不对）';
                stateTone = 'warn';
              } else if (err) {
                stateText = '查不到（' + err + '）';
                stateTone = 'warn';
              } else {
                stateText = '无活动';
                stateTone = 'muted';
              }
            }
            // 色档 → 具体颜色。放在这儿而不是内联在 JSX 里，是因为同一行还要拿它做边框色。
            var toneColor =
              stateTone === 'brand'
                ? C_BRAND
                : stateTone === 'ok'
                  ? C_OK
                  : stateTone === 'warn'
                    ? C_WARN
                    : C_MUTED;
            // 删除按钮：只有「文件里的号」才画。
            //
            // IDE 登录来的号（temporary）不来自凭据文件，删文件里的条目录删不到它 ——
            // 画一个点了没用的删除键比不画更糟。它要消失得去 IDE 里退出登录，
            // 所以给一行灰字说明，而不是按钮。
            var delBusy = s.flash === '删除中…';
            var delBtn = a && a.removable
              ? react.createElement(
                  'button',
                  {
                    key: 'del',
                    type: 'button',
                    title: delBusy ? '正在删…' : '从凭据文件里删掉这个号（会先备份）',
                    onClick: function (ev) {
                      if (ev && ev.preventDefault) ev.preventDefault();
                      if (delBusy) return;
                      doRemoveAccount(a.index, a.name);
                    },
                    disabled: delBusy,
                    style: {
                      fontSize: '11px',
                      color: delBusy ? C_MUTED : C_MUTED,
                      background: 'transparent',
                      border: 'none',
                      cursor: delBusy ? 'default' : 'pointer',
                      padding: '0 2px',
                      flex: '0 0 auto',
                    },
                  },
                  delBusy ? '删除中…' : '删除',
                )
              : null;
            var tmpTag = a && a.temporary
              ? (function () {
                  // IDE 登录号要额外说两件事（2026-11-24 加）：
                  //   ① 它跟哪个文件号是同一个账号 —— 否则会被当成第十个号
                  //   ② 它多久后失效 —— STS 临时凭据是会过期的，不说用户只会在
                  //      某天突然看到「凭据已过期」然后不知道为什么
                  //
                  // 借鉴 cc-aws-keepalive #39 的教训：那条 commit 修的是
                  // 「把警告写到 stderr 并 exit 0 → 宿主从不显示 → 警告等于不存在」。
                  // 同一个道理：这些信息放 title 里（要悬停）在这张卡上等于没有，
                  // 所以「同一账号」与「还剩多久」直接写进可见文案，只有长说明留 title。
                  var dupIdx = dupOf[i];
                  var dupName = (dupIdx !== undefined && accs[dupIdx]) ? (accs[dupIdx].name || ('号 ' + (dupIdx + 1))) : null;
                  var parts = [];
                  if (dupName) parts.push('同「' + dupName + '」');
                  // 过期倒计时：只在 < 2 小时时说出来。
                  // 借鉴 claude-code-statusline 的「Quiet until it bites」：
                  // 常态就报「还剩 6 小时」属于噪音，人会麻木，真到点反而忽略。
                  var expMs = typeof a.expiresAt === 'number' ? a.expiresAt - Date.now() : null;
                  if (expMs !== null && expMs <= 0) {
                    parts.push('已过期');
                  } else if (expMs !== null && expMs < 2 * 60 * 60 * 1000) {
                    var mins = Math.max(1, Math.round(expMs / 60000));
                    var left = mins >= 60
                      ? Math.floor(mins / 60) + ' 小时' + (mins % 60 ? ' ' + (mins % 60) + ' 分' : '')
                      : mins + ' 分';
                    parts.push(left + '后失效');
                  }
                  if (parts.length === 0) parts.push('IDE 登录');
                  var shortText = parts.join(' · ');
                  var soon = expMs !== null && expMs < 2 * 60 * 60 * 1000;
                  return react.createElement(
                    'span',
                    {
                      key: 'tmp',
                      title:
                        '这个号来自码道 IDE 的登录态（STS 临时凭据），不写在凭据文件里；要它消失得在 IDE 退出登录。'
                        + (dupName
                          ? '它的余额与「' + dupName + '」完全相同，说明是同一个华为云账号的两种登录方式，不是新号。'
                          : '')
                        + (typeof a.expiresAt === 'number'
                          ? '凭据到期时间：' + new Date(a.expiresAt).toLocaleString()
                            + '（上游给的绝对值，不是估算）。'
                          : ''),
                      style: {
                        color: soon ? C_WARN : C_MUTED,
                        opacity: soon ? 1 : 0.8,
                        whiteSpace: 'nowrap',
                      },
                    },
                    shortText,
                  );
                })()
              : null;
            // 这个号名下的学生福利，单独占一整行（gridColumn 1 / -1），
            // 不往那 5 列里塞第 6 列 —— 列已经排满，再加一列会把
            // 「积分」「今天已签」挤成两行，几行的对齐也就没了。
            //
            // 为什么每个号都要显示：campaign 39（5000）与 2（4000）
            // 在默认号上是 CONSUMED/CLAIMED，在小号上 `status` 是 null ——
            // 一笔没领。只看顶层那一份，会以为「两个号都领过了」。
            // 学生福利那行（2026-11-25 重排版）。
            //
            // 起因：9 个号里 8 个的文案**一字不差**（实测：只有 2 种文案，8:1）。
            // 「学生福利 2 笔未领共 9000：2026年学生专属福利 5000、学生认证领积分 4000」
            // 重复 8 遍，每行占一整行，把 9 行的列表撑成 18 行。
            //
            // 新规则：**同款只详细写一次**（第一个出现的号），其余号只留短标记
            // 「同款 9000 未领」。完整文案在 title 里仍然能看。
            //
            // 为什么还留着短标记而不是完全藏掉：这条信息有用 ——
            // 它告诉你「这 8 个号各自还有 9000 没领」。全藏掉就得分不清
            // 「这个号领过了」和「这个号也有 9000 没拿」。
            var stuNote = null;
            var sc = a && a.studentCampaigns ? a.studentCampaigns : null;
            if (sc && sc.length > 0) {
              var unclaimed = sc.filter(function (x) {
                return x && !x.alreadyClaimed;
              });
              // 2026-12-10：把「未领」拆成「可领」与「未领」两堆（口径与顶层一致）。
              //
              // 起因：15 个号里 14 个的学生认证没做，上游回 status=null + claimable=false。
              // 账号行原来只有一个 alreadyClaimed，于是这 14 个号全被写成
              // 「各 4000 未领」—— 用户会以为去点一下就能领，实际去点只有 40001
              // （该活动类型要先过 student.certified 触发接口，直接 claim 会被拒）。
              //
              // 措辞只搬事实：**「可领」/「未领」两个字都不解释为什么不能领**。
              // 接口没有结构化的「不可领原因」字段，写「需先完成学生认证」就是把
              // description 文案推出来的原因编进状态行（顶层那段注释 2026-11 定过
              // 同一条规矩，这里必须跟着走）。
              var canClaim = unclaimed.filter(function (x) {
                return x && x.claimable === true;
              });
              var notYet = unclaimed.filter(function (x) {
                return x && x.claimable !== true;
              });
              var sumOf = function (arr) {
                return arr.reduce(function (n, x) {
                  return n + (typeof x.amount === 'number' ? x.amount : 0);
                }, 0);
              };
              var titlesOf = function (arr) {
                return arr
                  .map(function (x) {
                    return x.title + ' ' + fmt(typeof x.amount === 'number' ? x.amount : 0);
                  })
                  .join('、');
              };
              var canSum = sumOf(canClaim);
              var notSum = sumOf(notYet);
              var stuText;
              if (unclaimed.length === 0) {
                stuText = '学生福利已领齐（' + sc.length + ' 笔）';
              } else if (canClaim.length > 0 && notYet.length > 0) {
                stuText =
                  '学生福利可领 ' + fmt(canSum) + '（' + titlesOf(canClaim) + '）、未领 ' +
                  fmt(notSum) + '（' + titlesOf(notYet) + '）';
              } else if (canClaim.length > 0) {
                stuText = '学生福利 ' + canClaim.length + ' 笔可领共 ' + fmt(canSum) + '：' + titlesOf(canClaim);
              } else {
                stuText = '学生福利 ' + notYet.length + ' 笔未领共 ' + fmt(notSum) + '：' + titlesOf(notYet);
              }
              // 指纹（几笔 + 金额 + 明细）在最上面的预扫描里算，那里用的是
              // stuGroups 的 keyOf()，这里不再重复算一遍。
              // 分组信息来自预扫描（stuGroups），不再用「见过就标同款」那套累积 ——
              // 那套只知道「出现过」，不知道「连续几行」，写不出「等 N 个号」。
              var grp = stuGroups[i] || null;
              var dup = !(grp && grp.lead);

              // 连续组里的首行负责写汇总（2026-11-25 改）。
              //
              // 原来是「第一行写全、后面全写同款 N 未领」，8 行里 7 行都是
              // 「同款 9000 未领」—— 信息量太低，用户看不出是哪些号。
              // 现在首行写成「小号4700、新号7600…等 9 个号各 9000 未领」：
              //   ① 点名 2 个具体的号（让人知道从哪开始）
              //   ② 「等 N 个号」说明规模
              //   ③ 「各 9000」说清每个号都一样
              // 名数超过 2 个才用「等」的形式，2 个及以下直接全列出来。
              //
              // 2026-12-10：汇总行把「可领」单独拎出来写在前面 —— 组里只要有一笔
              // 真能领，它就是这一组里唯一需要人动手的事，藏在「未领」后面会被漏掉。
              var displayText;
              if (unclaimed.length > 0) {
                var sumBits = [];
                if (canClaim.length > 0) sumBits.push('各可领 ' + fmt(canSum));
                if (notYet.length > 0) sumBits.push('未领 ' + fmt(notSum));
                var sumTail = sumBits.join('、');
                if (grp && grp.lead && grp.count > 1) {
                  var names = [];
                  // 点名两个具体的号：用**显示顺序**上的成员，不是 accs 下标区间。
                  for (var gi = 0; gi < grp.members.length && names.length < 2; gi += 1) {
                    var gm = accs[grp.members[gi]];
                    names.push((gm && gm.name) || '号 ' + (grp.members[gi] + 1));
                  }
                  displayText =
                    names.join('、') + (grp.count > 2 ? '…等 ' + grp.count + ' 个号' : '')
                    + ' ' + sumTail;
                } else if (dup && grp && grp.count > 1) {
                  // 组内非首行：只留一个极短标记，别把整行撑满。
                  displayText = '同款 ' + (canClaim.length > 0 ? '可领 ' + fmt(canSum) : fmt(notSum));
                } else {
                  displayText = stuText;
                }
              } else {
                if (grp && grp.lead && grp.count > 1) {
                  displayText = grp.count + ' 个号学生福利都已领齐';
                } else if (dup && grp && grp.count > 1) {
                  displayText = '同款已领齐';
                } else {
                  displayText = stuText;
                }
              }

              stuNote = react.createElement(
                'div',
                {
                  key: 'acc-stu',
                  // 2026-11-25：不再 gridColumn:'1/-1' 占整行。
                  // 占整行时它把 9 行列表撑成 18 行，且每行只有一句重复的话。
                  // 现在作为「名字」那一列的补充信息，跟在号名下面同格显示 ——
                  // 视觉上连成一块，不会多占一行高度。
                  style: {
                    fontSize: '10px',
                    lineHeight: '14px',
                    // 2026-12-08：只有「首行」才加重。组内其余行写的是「同款 9000」，
                    // 整列一起加粗时 14 行全是黑体，反而看不出哪一行是汇总。
                    color: unclaimed.length > 0 && (!grp || grp.lead) ? C_TEXT2 : C_MUTED,
                    fontWeight: unclaimed.length > 0 && (!grp || grp.lead) ? 600 : 400,
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  },
                  title: stuText,
                },
                displayText,
              );
            }
            return react.createElement(
              'div',
              {
                key: 'acc-' + i,
                style: {
                  // grid 而不是 flex：flex 下每行宽度各自算，几行的「积分」「今天已签」
                  // 会左右错开。grid 给固定列宽，几行天然对齐。
                  display: 'grid',
                  gridTemplateColumns: ACC_GRID_COLS,
                  alignItems: 'baseline',
                  columnGap: '8px',
                  fontSize: '11px',
                  lineHeight: '19px',
                  color: C_MUTED,
                  // 出错的号整体压暗，但保持对齐 —— 不压暗的话它和正常号一样醒目，
                  // 反而把注意力吸到一个已经废掉的号上。
                  opacity: a && a.error ? 0.65 : 1,
                },
              },
              // 选中标记：对话现在用的是这个号。
              react.createElement(
                'span',
                { style: { color: C_BRAND, fontWeight: 600 } },
                a && a.selected ? '●' : '○',
              ),
              // 列宽由父级 gridTemplateColumns 给，这里不再写 flex 宽度 ——
              // flex 宽度和 grid 列宽同时存在时，两者会打架。
              // 「名字」这一格同时装号名与学生福利（2026-11-25 重排版）。
              //
              // 原来学生福利是独立一行、占满整个 grid 宽（gridColumn:'1/-1'），
              // 结果 9 个号被撑成 18 行，而其中 8 行说的是同一句话。
              // 现在把它塞进名字格的下方：一个 flex column，
              // 名字在上、学生福利在下（字号 10px），整行高度不变。
              react.createElement(
                'span',
                {
                  style: {
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '1px',
                    overflow: 'hidden',
                  },
                },
                [
                  react.createElement(
                    'span',
                    {
                      key: 'nm',
                      style: { color: C_TEXT2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                    },
                    (a && a.name) || '号 ' + (i + 1),
                  ),
                  stuNote,
                ].filter(Boolean),
              ),
              // 2026-12-08：数字列右对齐。左对齐时「10402.79 / 5025.78 / 3425.29」
              // 各自从同一个左边起笔，小数点参差不齐，扫一遍要逐个定位；
              // 右对齐 + tabular-nums 后小数点连成一列，余额大小一眼可比。
              react.createElement(
                'span',
                {
                  style: {
                    justifySelf: 'end',
                    whiteSpace: 'nowrap',
                    fontVariantNumeric: 'tabular-nums',
                    color: rem === 0 ? C_WARN : C_MUTED,
                  },
                },
                rem !== null ? fmt(rem) + ' 积分' : '— 积分',
              ),
              // 这个号今天用了多少（2026-11-24 加）。
              //
              // 2026-11-27 再改：只有 usedToday===null（后端判为算错、不可信）才显示「—」。
              // reset=true 不再触发「—」：后端重写后，重置只换起点、把重置前的
              // 今日消耗带过去，数字是连续可信的。
              //
              // 为什么会「推不出来」（面板 title 里要说清）：
              //   used 是「本周期累计已用」，额度被砍/恢复时上游会把它重置/抬回。
              //   那一刻如果对不上账，算出来的差值会大到离谱
              //   （实测九号：余额 8548，却算出「今天用了 25635」）。
              //   宁可说「不知道」，不给一个假数字。
              //
              // 无数据时渲染**带文字**的占位（不是空串）：空串会让这一格看着像
              // 塌陷了，且用户不知道为什么不显示。
              // （uUnknown 在上面 accRows.map 开头与 uToday 一起算，这里是数组字面量，不能放语句。）
              // 2026-12-08：「今天」列也右对齐，和余额列同一规则（小数点对齐成列）。
              react.createElement(
                'span',
                uUnknown
                  ? {
                      key: 'today',
                      style: { color: C_MUTED, whiteSpace: 'nowrap', justifySelf: 'end' },
                      title: '这个号今天用了多少暂时推不出来。',
                    }
                  : {
                      key: 'today',
                      style: {
                        color: uToday > 0 ? C_BRAND : C_MUTED,
                        whiteSpace: 'nowrap',
                        justifySelf: 'end',
                        fontVariantNumeric: 'tabular-nums',
                      },
                      title: uReset
                        ? '这个号今天用掉的积分（基线刚因周期/额度变化重设，今日总量已连续保留）。'
                        : '这个号今天用掉的积分（日基线差值，跨天自动重置）。',
                    },
                uUnknown ? '今天 —' : '今天 ' + fmt(uToday),
              ),
              // 状态标签：文案照旧，外加一档颜色 + 描边。
              // justifySelf:'start' 是必须的 —— 父级是 grid，这一列宽
              // minmax(70px,1fr)，不加的话标签会被拉满整列、看着像个按钮。
              // lineHeight/padding 压到 15px+左右 4px：父级 alignItems 是 baseline，
              // 标签一旦比行高 19px 高，整行会被顶出一截。
              react.createElement(
                'span',
                {
                  style: {
                    color: toneColor,
                    border: '1px solid ' + toneColor,
                    borderRadius: '4px',
                    padding: '0 4px',
                    lineHeight: '15px',
                    justifySelf: 'start',
                    whiteSpace: 'nowrap',
                    opacity: stateTone === 'muted' ? 0.85 : 1,
                  },
                },
                stateText,
              ),
              react.createElement(
                'span',
                {
                  style: {
                    display: 'flex',
                    gap: '6px',
                    justifyContent: 'flex-end',
                    // 2026-12-08：删除按钮原来只有 11px 高的文字热区，一行里最难点的
                    // 就是它；加内边距把可点区域撑到整行高度，视觉上字还是那么大。
                    alignItems: 'center',
                    height: '100%',
                  },
                },
                [tmpTag, delBtn].filter(Boolean),
              ),
              // 学生福利已经并进「名字」那一格里（见上面），
              // 这里不能再放一次 —— 放了会多出一格，把 grid 撑成 7 列错位。
            );
          });
          // 「领全部」按钮：只在至少有一个号是「可领」时出现，
          // 全都不用时给一行说明，不摆一个点了没用的按钮。
          var anyClaimable = accs.some(function (a) {
            return a && a.checkin && a.checkin.claimable;
          });
          var allBtn = anyClaimable
            ? react.createElement(
                'button',
                {
                  key: 'all-btn',
                  type: 'button',
                  onClick: doCheckinAll,
                  disabled: s.flash === TEXT.claiming,
                  style: {
                    fontSize: '11px',
                    fontWeight: 600,
                    color: '#fff',
                    background: s.flash === TEXT.claiming ? C_MUTED : C_BRAND,
                    border: 'none',
                    borderRadius: '6px',
                    padding: '3px 9px',
                    cursor: s.flash === TEXT.claiming ? 'default' : 'pointer',
                  },
                },
                s.flash === TEXT.claiming ? TEXT.claiming : '全部领取',
              )
            : null;
          accountsBlock = react.createElement(
            'div',
            { key: 'accs', style: { marginTop: '8px', paddingTop: '8px', borderTop: '1px solid ' + C_BORDER_SOFT } },
            [
              react.createElement(
                'div',
                {
                  key: 'acc-head',
                  style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '3px' },
                },
                [
                  react.createElement(
                    'div',
                    { key: 'acc-lbl', style: { fontSize: '11px', color: C_MUTED, flex: '1 1 auto' } },
                    TEXT.accounts + '（' + accs.length + ' 个，对话按额度自动选）',
                  ),
                  allBtn,
                ],
              ),
            ].concat(
              // 列标题（2026-12-08 加）。列宽和账号行用同一个常量，改一处两处一起动。
              react.createElement(
                'div',
                {
                  key: 'acc-cols',
                  role: 'row',
                  style: {
                    display: 'grid',
                    gridTemplateColumns: ACC_GRID_COLS,
                    columnGap: '8px',
                    fontSize: '10px',
                    lineHeight: '15px',
                    color: C_MUTED,
                    paddingBottom: '2px',
                  },
                },
                [
                  react.createElement('span', { key: 'c0', style: { justifySelf: 'center' } }, ''),
                  react.createElement('span', { key: 'c1' }, '账号'),
                  react.createElement('span', { key: 'c2', style: { justifySelf: 'end' } }, '积分余额'),
                  react.createElement('span', { key: 'c3', style: { justifySelf: 'end' } }, '今天已用'),
                  react.createElement('span', { key: 'c4' }, '今日签到'),
                  react.createElement('span', { key: 'c5' }, ''),
                ],
              ),
              accRows,
            ).concat(
              // 空号折叠行（2026-12-08）：余额 0、今天没花、签到已完成的号收进来。
              // 2026-12-11：按钮文案补上「学生福利还有 N 未领」（见上面 foldedStuUnclaimed）。
              emptyAccs.length === 0
                ? []
                : [
                    react.createElement(
                      'button',
                      {
                        key: 'empty-toggle',
                        type: 'button',
                        'aria-expanded': emptyOpen,
                        onClick: function (ev) {
                          if (ev && ev.preventDefault) ev.preventDefault();
                          setEmptyOpen(!emptyOpen);
                        },
                        style: {
                          display: 'block',
                          width: '100%',
                          textAlign: 'left',
                          marginTop: '4px',
                          padding: '2px 0',
                          fontSize: '11px',
                          color: C_MUTED,
                          background: 'transparent',
                          border: 'none',
                          cursor: 'pointer',
                          fontFamily: 'inherit',
                        },
                      },
                      (emptyOpen ? '▾ ' : '▸ ') + emptyAccs.length + ' 个空号（' +
                        emptyAccs.slice(0, 2).map(function (a) { return a.name || '号'; }).join('、') +
                        (emptyAccs.length > 2 ? ' 等' : '') + '）' +
                        (foldedStuUnclaimed > 0 ? '，学生福利还有 ' + fmt(foldedStuUnclaimed) + ' 未领' : '') +
                        '，' + (emptyOpen ? '点击收起' : '点击展开'),
                    ),
                  ].concat(
                    emptyOpen
                      ? emptyAccs.map(function (a, k) {
                          // 2026-12-10 修一处写死的数字：这一行原来固定画
                          // 「0 积分 / 今天 0 / 已签 +50」。前两个是空号的定义（余额 0、
                          // 今天没花），本来就不会错；第三个是编的 —— 签到档位上游按号
                          // 分层返回，2026-12-10 实测 15 个号里 9 个是 +100、6 个是 +50
                          // （小号4700 与五个尾号），写死 +50 会把那 9 个号今天真实到手的
                          // 分说少一半。改成读 a.checkin.amount。
                          var eCi = a && a.checkin ? a.checkin : null;
                          var eAmt = eCi && typeof eCi.amount === 'number' ? eCi.amount : null;
                          var eRem = a && a.credits ? num(a.credits.remain, null) : null;
                          var eUt = a && a.usage && typeof a.usage.usedToday === 'number' ? a.usage.usedToday : null;
                          return react.createElement(
                            'div',
                            {
                              key: 'empty-acc-' + k,
                              style: { display: 'grid', gridTemplateColumns: ACC_GRID_COLS, columnGap: '8px', alignItems: 'baseline', fontSize: '11px', lineHeight: '19px', color: C_MUTED, opacity: 0.75 },
                            },
                            [
                              react.createElement('span', { style: { color: C_MUTED } }, a.selected ? '●' : '○'),
                              react.createElement(
                                'span',
                                { style: { color: C_TEXT2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                                a.name || '号',
                              ),
                              react.createElement(
                                'span',
                                { style: { justifySelf: 'end', color: C_WARN, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' } },
                                (eRem !== null ? fmt(eRem) : '—') + ' 积分',
                              ),
                              react.createElement(
                                'span',
                                { style: { justifySelf: 'end', color: C_MUTED, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' } },
                                eUt === null ? '今天 —' : '今天 ' + fmt(eUt),
                              ),
                              react.createElement(
                                'span',
                                { style: { color: C_OK, border: '1px solid ' + C_OK, borderRadius: '4px', padding: '0 4px', lineHeight: '15px', justifySelf: 'start', whiteSpace: 'nowrap' } },
                                // 三分支与主列表那一列同口径（见上面 stateText）：
                                // 已签 → 带真实金额；拿不到 checkin → 「无活动」；
                                // 有 checkin 但状态不是已签 → 「状态 X」。
                                // 空号的定义保证了正常只会走前两支，后两支是兜底。
                                !eCi
                                  ? '无活动'
                                  : eCi.alreadyClaimed
                                    ? (eAmt ? '已签 +' + fmt(eAmt) : '今天已签')
                                    : '状态 ' + (eCi.status || '未知'),
                              ),
                              react.createElement('span', null),
                            ],
                          );
                        })
                      : [],
                  ),
            ),
          );
        }

        // 历史残留槽位（2026-11-21 A4）。
        //
        // state 文件按 AK 指纹记余额，号被删掉后槽位还留着 —— 面板上看不见、
        // 「合计」里也不占位，但换个号加回来时指纹变了，老槽位就永远躺在那儿。
        // 正常情况这里是 null，一个字都不画；只有真出现残留才多出这一块。
        var orphans = data.orphanSlots;
        if (orphans && orphans.length > 0) {
          var orphanRows = orphans.map(function (o, i) {
            var key = (o && o.key) || '?';
            var amt = o ? num(o.amount, null) : null;
            var rem = o ? num(o.remain, null) : null;
            var when = o && o.at ? quotaStamp(o.at) : '';
            var tail = '· ' + (rem !== null ? '剩 ' + fmt(rem) : '剩 --') + (amt !== null ? ' / ' + fmt(amt) : '') + (when ? ' · 最后见 ' + when : '');
            return react.createElement(
              'div',
              {
                key: 'orph-' + i,
                style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11px', color: C_MUTED },
              },
              [
                react.createElement(
                  'span',
                  {
                    key: 'k',
                    style: {
                      fontFamily: 'ui-monospace, monospace',
                      color: C_TEXT2,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    },
                  },
                  key.slice(0, 12),
                ),
                react.createElement(
                  'span',
                  { key: 't', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                  tail,
                ),
              ],
            );
          });
          orphanBlock = react.createElement(
            'div',
            { key: 'orph', style: { marginTop: '8px', paddingTop: '8px', borderTop: '1px solid ' + C_BORDER_SOFT } },
            [
              react.createElement(
                'div',
                { key: 'orph-head', style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '3px' } },
                [
                  react.createElement(
                    'div',
                    { key: 'orph-lbl', style: { fontSize: '11px', color: C_MUTED, flex: '1 1 auto' } },
                    '历史残留 ' + orphans.length + ' 个槽位（凭据里已经没有这个号）',
                  ),
                  react.createElement(
                    'button',
                    {
                      key: 'orph-btn',
                      type: 'button',
                      onClick: doPruneOrphans,
                      disabled: s.flash === '清理中…',
                      style: {
                        fontSize: '11px',
                        fontWeight: 600,
                        color: C_TEXT2,
                        background: 'transparent',
                        border: '1px solid ' + C_BORDER_SOFT,
                        borderRadius: '6px',
                        padding: '3px 9px',
                        cursor: s.flash === '清理中…' ? 'default' : 'pointer',
                      },
                    },
                    s.flash === '清理中…' ? '清理中…' : '清掉',
                  ),
                ],
              ),
            ].concat(orphanRows),
          );
        }

        // 加号表单（2026-11-22）。点了 head 上的「+ 加号」才出现。
        //
        // 为什么入口在 head 而不在账号区：账号区（accountsBlock）只在
        // accs.length > 1 时才渲染，可「再加一个号」恰恰是单号用户最需要
        // 的入口 —— 放账号区里，只有一个号的人永远找不到它。
        //
        // 前端只管把三个格子读出来交给后端，格式校验（长度、重复 AK、
        // 有没有真的能连上华为云）全在后端 handleAddAccount 里做一遍，
        // 免得规则在两处各写一份、以后改一边忘一边。
        var inputStyle = {
          width: '100%',
          boxSizing: 'border-box',
          fontSize: '11px',
          lineHeight: '18px',
          padding: '4px 7px',
          color: C_TEXT,
          background: 'transparent',
          border: '1px solid ' + C_BORDER_SOFT,
          borderRadius: '6px',
          outline: 'none',
          fontFamily: 'ui-monospace, monospace',
        };
        var addField = function (key, label, value, onChange, placeholder) {
          return react.createElement('div', { key: key, style: { marginTop: '5px' } }, [
            react.createElement(
              'div',
              { key: 'l', style: { fontSize: '11px', color: C_MUTED, marginBottom: '2px' } },
              label,
            ),
            react.createElement('input', {
              key: 'i',
              type: 'text',
              value: value,
              placeholder: placeholder || '',
              spellCheck: false,
              autoComplete: 'off',
              onChange: onChange,
              style: inputStyle,
            }),
          ]);
        };
        var addBlock = !addOpen
          ? null
          : react.createElement(
              'div',
              {
                key: 'add',
                style: { marginTop: '8px', paddingTop: '8px', borderTop: '1px solid ' + C_BORDER_SOFT },
              },
              [
                react.createElement(
                  'div',
                  { key: 'add-lbl', style: { fontSize: '11px', color: C_MUTED } },
                  '新增一个华为云账号（AK / SK 在华为云「我的凭证」里建）',
                ),
                addField('add-name', '名称（选填，只是个标记）', addName, function (ev) {
                  setAddName(ev.target.value);
                }, '比如 六号'),
                addField('add-ak', 'AK', addAk, function (ev) {
                  setAddAk(ev.target.value);
                }, '20 位左右'),
                addField('add-sk', 'SK', addSk, function (ev) {
                  setAddSk(ev.target.value);
                }, '40 位左右'),
                react.createElement(
                  'div',
                  { key: 'add-foot', style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '7px' } },
                  [
                    react.createElement(
                      'button',
                      {
                        key: 'add-go',
                        type: 'button',
                        onClick: doAddAccount,
                        disabled: s.flash === ADD_PROBING,
                        style: {
                          fontSize: '11px',
                          fontWeight: 600,
                          color: '#fff',
                          background: s.flash === ADD_PROBING ? C_MUTED : C_BRAND,
                          border: 'none',
                          borderRadius: '6px',
                          padding: '3px 11px',
                          cursor: s.flash === ADD_PROBING ? 'default' : 'pointer',
                        },
                      },
                      s.flash === ADD_PROBING ? ADD_PROBING : '加进去',
                    ),
                    react.createElement(
                      'div',
                      { key: 'add-hint', style: { fontSize: '11px', color: C_MUTED } },
                      '会先真连一次华为云确认密钥有效，连不上就不写进凭据文件。',
                    ),
                  ],
                ),
              ],
            );

        // 多号且今天都已签、没有任何可点的按钮时，整行不画。
        // 否则会剩一个孤零零的「每日签到」标签 + 「没有每日签到活动」
        // 的兜底文案 —— 那是把「已签」错说成「没有活动」。
        var hideCheckinRow = multi && !claimBtn && !claimNote && !data.checkinError;
        var checkinRow = hideCheckinRow ? null : react.createElement(
          'div',
          {
            key: 'cr',
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              marginTop: '10px',
              paddingTop: '8px',
              borderTop: '1px solid ' + C_BORDER_SOFT,
            },
          },
          [
            react.createElement(
              'div',
              { key: 'lbl', style: { fontSize: '11px', color: C_MUTED, flex: '0 0 auto' } },
              TEXT.checkin,
            ),
            claimBtn || claimNote || note(react, 'cn-none', '没有每日签到活动', C_MUTED),
          ],
        );

        // 「上次签到」一行（2026-11-28）。
        //
        // 按钮领完只闪一下提示，下一次刷新就没了；之后「我今天点过没有、
        // 哪个号错了、错在哪」就查不到了（计划任务那一路有 checkin.log，
        // 按钮这一路什么都没留）。服务端每次真领都把逐号结果写进
        // state.lastCheckin，随 /status 带回来，这里画成一行灰字。
        //
        // 只画**今天**那一条：昨天的记录对今天没有参考价值。
        // 这一行独立于 hideCheckinRow —— 多号且今天都已签时签到行本来不画，
        // 但「上次签到」恰恰是那时候最该看到的。
        var lastCi = data.lastCheckin || null;
        var lastCiRow = null;
        (function () {
          if (!lastCi || !lastCi.at) return;
          var d = new Date(lastCi.at);
          if (isNaN(d.getTime())) return;
          var day = lastCi.day || '';
          var today = new Date();
          var pad = function (n) { return (n < 10 ? '0' : '') + n; };
          var todayStr = today.getFullYear() + '-' + pad(today.getMonth() + 1) + '-' + pad(today.getDate());
          if (day && day !== todayStr) return;
          var hh = pad(d.getHours()) + ':' + pad(d.getMinutes());
          var bits = [];
          bits.push(hh);
          // 谁签的要说清楚（2026-11-29）：计划任务一天四趟自动签是常态，
          // 面板按钮反而少见。不标来源的话，人会以为自己今天点过按钮。
          var kindLabel = lastCi.kind === 'python' ? '计划任务' : lastCi.kind === 'all' ? '面板全部领取' : '面板单号';
          bits.push(kindLabel);
          var total = num(lastCi.total, 0);
          var ok = num(lastCi.claimedCount, 0);
          // 计划任务那一路正好赶上今天已签时，claimedCount 是 0，
          // 全写成「0/10 个号签上」看着像失败。已签的数单独说。
          var already = num(lastCi.alreadyCount, 0);
          // 2026-12-12：标了 skip_checkin 的号没发请求，不进分母（服务端 total 是全部号数）。
          var lcSkipped = num(lastCi.skippedCount, 0);
          var lcTried = Math.max(0, total - lcSkipped);
          if (ok > 0) {
            bits.push(ok + '/' + lcTried + ' 个号签上');
          } else if (already > 0) {
            bits.push(lcTried + ' 个号都签过了');
          } else if (lcTried > 0) {
            bits.push('0/' + lcTried + ' 个号签上');
          }
          if (lcSkipped > 0) bits.push(lcSkipped + ' 个已标记不签到');
          if (typeof lastCi.gained === 'number' && lastCi.gained > 0) bits.push('+' + fmt(lastCi.gained));
          if (num(lastCi.failedCount, 0) > 0) bits.push(num(lastCi.failedCount, 0) + ' 个出错');
          // 有错时把第一个错的号与原因点出来 —— 否则「1 个出错」等于没说。
          var bad = (lastCi.results || []).filter(function (r) { return r && !r.ok; });
          if (bad.length > 0) {
            var b0 = bad[0];
            bits.push((b0.name || '某个号') + '：' + String(b0.error || b0.reason || '未知原因').slice(0, 40));
          }
          lastCiRow = react.createElement(
            'div',
            {
              key: 'lc',
              style: {
                marginTop: '6px',
                fontSize: '11px',
                color: num(lastCi.failedCount, 0) > 0 ? C_WARN : C_MUTED,
              },
            },
            '上次签到 ' + bits.join(' · '),
          );
        })();

        // 全部活动清单（2026-11-21 加 A1）。
        //
        // 起因：这张卡原来只用了一笔活动 —— findDailyCheckin 挑出的那笔
        // 「每日签到」，/status 返回的其余十几笔全被扔掉。于是「这号还有
        // 哪些活动没领」「哪笔挂了多久还没资格」「今天多了哪些没见过的新
        // 活动」在面板上完全看不见，只能去后台翻 /v1/ops/delivery 原始返回。
        //
        // 默认收起：常态是「今天能领的已经领了」，十几条明细会把余额和
        // 签到挤下去；但条数与可领笔数摆在收起态上，「多了 3 笔没见过的
        // 活动」这种变化一眼能看出来 —— 这就是 B6 要的钩子。
        //
        // 展开状态放在 React state 里而不是 <details>：5 分钟自动刷新一次，
        // DOM 折叠每次重渲染都会缩回去。
        var activitiesBlock = null;
        var actList = (data && data.activities) || null;
        if (actList && actList.length > 0) {
          var sNow = new Date();
          // 上游的已领状态是这三种（CLAIMED_STATUSES，与后端 index.js 一致）；
          // 客户端没有那个 Set，就地比字符串。
          var ACT_DONE = { CLAIMED: 1, CONFIRMED: 1, CONSUMED: 1 };
          function actDone(a) {
            return Boolean(a && ACT_DONE[String(a.status || '')]);
          }
          var actClaim = actList.filter(function (a) {
            return a && a.claimable === true;
          });
          // 把「自动能领的」和「得本人去做的」分开数（2026-11-29）。
          //
          // 实测 campaignId=58（CUSTOM）在号上是 claimable=true，但接口去领会回
          // 42305 —— 它要本人提交作品/抽奖。收起态上笼统写「可领 1 笔 +400」
          // 会让人以为点一下就到账，点完却失败，比不写还糟。
          var actAuto = actClaim.filter(function (a) {
            return a && String(a.type || '') === 'USER_LOGIN';
          });
          var actSelf = actClaim.filter(function (a) {
            return a && String(a.type || '') !== 'USER_LOGIN';
          });
          var actClaimSum = 0;
          actAuto.forEach(function (a) {
            actClaimSum += num(a.amount, 0);
          });
          var actSelfSum = 0;
          actSelf.forEach(function (a) {
            actSelfSum += num(a.amount, 0);
          });

          // 排序：可领在前（金额降序）→ 未领也没资格（金额降序）→ 已领（金额降序）。
          // 与学生福利同一套口径：能动手的排最前，已经结束的沉底。
          var actRank = function (a) {
            if (a && a.claimable === true) return 0;
            return actDone(a) ? 2 : 1;
          };
          var actRows = actList
            .slice()
            .sort(function (x, y) {
              var rx = actRank(x);
              var ry = actRank(y);
              if (rx !== ry) return rx - ry;
              return num(y && y.amount, 0) - num(x && x.amount, 0);
            })
            .map(function (a, i) {
              if (!a) return null;
              var amt = num(a.amount, 0);
              // 三分支与学生福利一致：claimable===false 只写「未领」，
              // 不猜原因 —— 接口没有结构化的「不可领原因」字段，
              // 按文案推原因就是编数据。
              var st = a.claimable === true
                ? '可领 ' + fmt(amt)
                : actDone(a)
                  ? '已领' + (amt ? ' ' + fmt(amt) : '')
                  : '未领 ' + fmt(amt);
              // 2026-11-29：可领但要本人操作的活动单独标出来。
              //
              // 实测 campaignId=58（CUSTOM「提交作品抽取咖啡券」）在号上显示
              // claimable=true，看着像白送的 400 分，实际去领会回 42305
              //「同身份证账号已参与抽奖」—— 这类抽奖/提交类活动接口永远领不到，
              // 只能本人到活动页做动作。不标的话，卡片上就是一个「可领 400」
              // 而按钮点不动（自动领取只领 USER_LOGIN），人会以为插件坏了。
              var needSelf = a.claimable === true && a.type && String(a.type) !== 'USER_LOGIN';
              if (needSelf) st = '需本人操作 ' + fmt(amt);
              var meta = [];
              // 类型是原始枚举（USER_LOGIN / STUDENT_CERTIFIED / INVITE_USER…），
              // 原样摆出来，不做中文翻译：翻译表一漏就变成「未知类型」，
              // 而这里恰恰是要看清上游到底发了什么。
              if (a.type) meta.push(String(a.type));
              // 需本人操作的活动把跳转地址也摆出来 —— 说了「去活动页」就得给门。
              // 需本人操作的活动把跳转地址也摆出来 —— 说了「去活动页」就得给门。
              // displayConfig 没给 jumpUrl 时用描述正文里捡到的那个（2026-11-29）。
              var selfLink = a.jumpUrl || a.descUrl || null;
              if (needSelf && selfLink) meta.push('去参与');
              var selfHref = needSelf && selfLink ? selfLink : null;
              if (a.endTime) {
                var e2 = new Date(a.endTime);
                if (!isNaN(e2.getTime())) {
                  var dleft = Math.ceil((e2 - sNow) / 86400000);
                  meta.push(dleft >= 0 ? dleft + ' 天后截止' : '已截止');
                }
              }
              if (a.pendingCount) meta.push('待审 ' + a.pendingCount);
              var line = [
                react.createElement(
                  'span',
                  {
                    key: 't',
                    style: {
                      color: a.claimable === true ? C_TEXT2 : C_MUTED,
                      fontWeight: a.claimable === true ? 600 : 400,
                    },
                  },
                  String(a.title || '(无标题)'),
                ),
                react.createElement(
                  'span',
                  {
                    key: 's',
                    style: { marginLeft: '6px', color: a.claimable === true ? C_BRAND : C_MUTED },
                  },
                  st,
                ),
              ];
              if (meta.length > 0) {
                line.push(
                  react.createElement(
                    'span',
                    { key: 'm', style: { marginLeft: '6px', color: C_MUTED, opacity: 0.85 } },
                    meta.join('，'),
                  ),
                );
              }
              // 「去参与」做成真链接（2026-11-29）：原先只把「去参与」写进 meta 文字，
              // 说去活动页却不给可点的门 —— 而 description 里明明有两个 https 链接。
              if (selfHref) {
                line.push(
                  react.createElement(
                    'a',
                    {
                      key: 'go',
                      href: selfHref,
                      target: '_blank',
                      rel: 'noreferrer noopener',
                      style: { marginLeft: '6px', color: C_BRAND, fontSize: '11px', textDecoration: 'none' },
                    },
                    '去活动页 →',
                  ),
                );
              }
              if (typeof a.jumpUrl === 'string' && a.jumpUrl.indexOf('https://') === 0) {
                line.push(
                  react.createElement(
                    'a',
                    {
                      key: 'j',
                      href: a.jumpUrl,
                      target: '_blank',
                      rel: 'noreferrer',
                      style: { marginLeft: '6px', color: C_BRAND, textDecoration: 'none' },
                    },
                    '去领取 →',
                  ),
                );
              }
              return react.createElement(
                'div',
                { key: 'act-' + i, style: { fontSize: '11px', lineHeight: '1.7', color: C_MUTED } },
                line,
              );
            })
            .filter(Boolean);

          // 多号时这张清单只属于「当前选中的那个号」（/status 的 activities
          // 就是选定号的）。名字写进标题，免得对着小号的清单以为是大号的。
          var actOwner = multi && accs
            ? accs.filter(function (x) {
                return x && x.selected;
              })[0]
            : null;
          // 新活动（2026-11-22）：后端按 campaignId 做差集，第一次观测不报。
          // 顶层 data.activityEvents 是选定号的；多号时再从选中那一行兜一次。
          var actNew = (data && data.activityEvents) || (actOwner && actOwner.activityEvents) || [];
          if (!Array.isArray(actNew)) actNew = [];
          var actHeadText =
            '全部活动 ' + actList.length + ' 笔（' +
            (actAuto.length > 0
              ? '可领 ' + actAuto.length + ' 笔 +' + fmt(actClaimSum)
              : actSelf.length > 0
                ? '可领的都需本人操作'
                : '无可领') +
            (actSelf.length > 0 && actAuto.length > 0
              ? '；' + actSelf.length + ' 笔需本人操作 +' + fmt(actSelfSum)
              : '') +
            '）' + (actOwner && actOwner.name ? '：' + actOwner.name : '');

          activitiesBlock = react.createElement(
            'div',
            {
              key: 'acts',
              style: { marginTop: '8px', paddingTop: '8px', borderTop: '1px solid ' + C_BORDER_SOFT },
            },
            [
              react.createElement(
                'button',
                {
                  key: 'act-hd',
                  type: 'button',
                  // 同 pkg-btn：三角对读屏无意义，得把展开态和这块是什么说清楚。
                  'aria-expanded': actOpen,
                  'aria-label': '活动清单，' + actHeadText,
                  onClick: function () {
                    setActOpen(!actOpen);
                  },
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    gap: '4px',
                    width: '100%',
                    textAlign: 'left',
                    background: 'transparent',
                    border: 'none',
                    padding: 0,
                    cursor: 'pointer',
                    fontSize: '11px',
                    color: actClaim.length > 0 ? C_TEXT2 : C_MUTED,
                    fontWeight: actClaim.length > 0 ? 600 : 400,
                  },
                },
                [
                  react.createElement(
                    'span',
                    { key: 'c', style: { display: 'inline-block', width: '10px', color: C_MUTED } },
                    actOpen ? '▾' : '▸',
                  ),
                  react.createElement('span', { key: 'x' }, actHeadText),
                  // 「新增 N 笔」单独一段、单独上色：它是「有东西可能漏了」的
                  // 最强信号，混在标题同一段灰字里会被整行忽略。
                  actNew.length > 0
                    ? react.createElement(
                        'span',
                        { key: 'n', style: { color: C_BRAND, fontWeight: 600, whiteSpace: 'nowrap' } },
                        '新增 ' + actNew.length + ' 笔',
                      )
                    : null,
                ].filter(Boolean),
              ),
            ].concat(actOpen ? actRows : []),
          );
        }

        // 学生专属福利：只读展示，不给按钮。
        // 这类活动由 student.certified 真实事件触发，服务端拒绝直接领取
        // （40001「该活动类型需要先通过触发接口激活」），所以脚本不碰；
        // 状态和到期日摆出来，领不领由人自己点。
        var studentBlock = null;
        var students = data.studentCampaigns || null;
        if (students && students.length > 0) {
          var sToday = new Date();
          // 一律逐条列出，不再「全部已领就压成一行」。
          //
          // 早先的做法是：两条都已领时只渲染一行「学生福利：2 项已领共 9000」，
          // 理由是已领信息不具可操作性、别把签到和余额挤下去。
          //
          // 这个折衷是错的，代价当天就出现了：campaign 39（5000）与 2（4000）
          // 在默认号上已领，但在小号上 `status` 是 null，**一笔都没领**。
          // 压缩行按「条数 + 金额合计」表达，两个号都显示成「2 项已领共 9000」，
          // 于是「这个号有 9000 分挂着没领」这件事被自己的摘要掩盖掉了。
          //
          // 汇总信息能省的是行数，藏起来的是「哪一笔、哪个号、领没领」。
          // 逐条列出的代价只是多一两行 11px 小字，换来的是每一笔都可核对。
          // 每天/每月的重复感由「下月可再领」处理，不需要为此折叠。
          var rows = students.map(function (s, i) {
            var daysLeft = null;
            if (s.endTime) {
              var end = new Date(s.endTime);
              if (!isNaN(end.getTime())) daysLeft = Math.ceil((end - sToday) / 86400000);
            }
            // 三分支：claimable === false 时只说「未领」，不说「可领」。
            // 小号两笔（campaignId 39/2）status 为 null、claimable 为 false
            // （学生认证没完成），旧二分把它们说成「可领 5000/4000」，措辞是错的。
            // 为什么不写「需完成认证」：接口没有结构化的「不可领原因」字段，
            // 原因是从 description 文案推的，编进状态行就是编数据 —— 具体要求
            // 会照抄在后面的 description 里。「未领」只是事实，谁都能核对。
            // claimable 缺失（旧缓存数据）退回「可领」，保持向后兼容。
            var stateText = s.alreadyClaimed
              ? '已领' + (s.amount ? ' ' + fmt(s.amount) : '')
              : s.claimable === false
                ? '未领 ' + fmt(s.amount || 0)
                : '可领 ' + fmt(s.amount || 0);
            var tail = [];
            if (s.description) tail.push(s.description);
            // 已领的每月活动补一句「下月还有」。
            //
            // 只说「下月可再领」，**不编具体日期**：接口里没有「下次可领时间」
            // 这个字段（只有 extra.startTime / endTime 与 description 文本），
            // 凭 description 里的「每月」去推算「12 月 1 日可领」是编数据。
            //
            // 但若 description 自己已经写了「每月」，就不再重复一遍 —— 那句
            // 原文会照抄在下面，再加一句「每月一笔」是同义反复。
            var descSaysMonthly = Boolean(s.description && s.description.indexOf('每月') >= 0);
            if (s.alreadyClaimed && descSaysMonthly) tail.push('下月可再领');
            if (daysLeft !== null) tail.push(daysLeft >= 0 ? daysLeft + ' 天后截止' : '已截止');
            return react.createElement(
              'div',
              { key: 'stu-' + i, style: { fontSize: '11px', color: C_MUTED, lineHeight: '1.6' } },
              s.title + '：' + stateText + (tail.length ? '；' + tail.join('，') : ''),
            );
          });
          var jump = students.filter(function (s) {
            return typeof s.jumpUrl === 'string' && s.jumpUrl.indexOf('https://') === 0;
          })[0];
          if (jump) {
            rows.push(
              react.createElement(
                'a',
                {
                  key: 'stu-link',
                  href: jump.jumpUrl,
                  target: '_blank',
                  rel: 'noreferrer',
                  style: { fontSize: '11px', color: C_BRAND, textDecoration: 'none' },
                },
                '去华为云学生认证页 →',
              ),
            );
          }
          studentBlock = react.createElement(
            'div',
            {
              key: 'stu',
              style: { marginTop: '8px', paddingTop: '8px', borderTop: '1px solid ' + C_BORDER_SOFT },
            },
            [
              react.createElement(
                'div',
                { key: 'stu-lbl', style: { fontSize: '11px', color: C_MUTED, marginBottom: '2px' } },
                TEXT.student,
              ),
            ].concat(rows),
          );
        }

        // live=true：这行只说「你刚点的那个动作结果如何」，说完就完了，
        // 挂 polite 不会打断读屏，也不受下次自动刷新的干扰（flash 会被清空）。
        var flash = s.flash ? note(react, 'flash', s.flash, C_TEXT2, true) : null;
        var akText = data.akMasked ? '凭据 ' + data.akMasked + '（' + (data.credentialSource || '') + '）' : '';
        // 正常态显示「这条数据什么时候取的」；失败态由 staleNote 统一交代
        // （那里已经写了「数据停留在 N 分钟前（HH:MM 取得）」），
        // 这里不再重复一遍时间 —— 同一屏上同一件事说两遍是噪音。
        var gotText = '';
        if (!s.error && typeof data.at === 'string') {
          // 2026-11-22：改用现成的 quotaStamp()，从 HH:mm 升级成 MM-DD HH:mm。
          // 只写时分的时候，隔夜再打开这张卡会看到一个「08:12 取得」——
          // 看不出是今天早上还是三天前，等于没说。日期是现成的，没有理由省掉。
          gotText = quotaStamp(data.at);
        }
        var akLine =
          akText || gotText
            ? note(react, 'ak', [akText, gotText ? gotText + ' 取得' : ''].filter(Boolean).join('｜'))
            : null;

        return card(
          react,
          'codearts',
          null,
          [head,
           // 加号表单紧跟 head：按钮就在 head 右上角，点开就在它正下方长出来，
           // 不用先把视线挪到页面别处去找。（addOpen 为假时这里是 null）
           addBlock,
           // 多号合计条（2026-11-21 加 A2）。单号时 summaryBar 是 null，
           // 因为一个号的余额 metrics 里已经画了，再来一行「合计 7600/7600」
           // 是同一句话写两遍。
           summaryBar,
           staleNote, accountsBlock, orphanBlock, metrics, period,
           // 额度异动：单号看顶层，多号看选中号（那个才是主流程实时观测的）。
           quotaNote(react, multi && accs ? accs.filter(function (x) { return x && x.selected; })[0] : data),
           // 全部活动清单（A1）摆在学生福利之前：签到那笔是「今天的活」，
           // 活动清单是「还有什么没干」，学生福利是里面的一个特例。
           expiryNote(react, credits), expiringNote, checkinRow, lastCiRow, activitiesBlock, studentBlock, flash, akLine, react.createElement(ModelsPanel, { key: 'models' })].filter(Boolean),
          {},
        );
      };

      // 2026-10-27：模型开关区。独立 fetch（不跟签到状态绑一起），
      // 读失败就只显示一行提示，不影响主卡。
      //
      // 2026-10-27 21:4x 修：这里必须做成**独立组件**，不能是 BoardCard 内部
      // 直接调用的普通函数。下面用了 useState/useCallback/useEffect 三个 hook，
      // 而 BoardCard 有 loading / error / !data.ok 三个早退分支，
      // 那些时刻这段函数根本没被调用 —— 于是同一个组件前后两次渲染的 hook
      // 数量不同，React 抛 "Rendered more hooks than during the previous render"，
      // 被宿主错误边界吞掉，插件页上这块就成了空白。
      // 现场：截图里「包含的组件 共 1 个 · 1 运行中」下面empty。
      function modelsBlock(react) {
        return function ModelsPanel() {
        var st = react.useState({ phase: 'loading', list: [], error: null, saving: false, discovered: 0, gate: null });
        var m = st[0];
        var setM = st[1];
        // 每个模型的探活结果：id → { state: 'probing'|'ok'|'no'|'unknown'|'transient', msg }
        //
        // 为什么单独一个 state 而不是塞进 m.list：探活是逐个进行的，
        // 往 list 里改会让整个列表重渲染、丢掉用户正在拖的滚动位置。
        var pst = react.useState({});
        var probes = pst[0];
        var setProbes = pst[1];

        function probeModel(modelId) {
          setProbes(function (prev) {
            var next = Object.assign({}, prev);
            next[modelId] = { state: 'probing', msg: '测试中…' };
            return next;
          });
          fetch(MODELS_URL + '?probe=' + encodeURIComponent(modelId), { headers: { accept: 'application/json' } })
            .then(function (r) { return r.json(); })
            .then(function (json) {
              setProbes(function (prev) {
                var next = Object.assign({}, prev);
                if (!json || !json.ok) {
                  next[modelId] = { state: 'unknown', msg: (json && json.error) || '测试失败' };
                } else if (json.available) {
                  next[modelId] = { state: 'ok', msg: json.message || '可用' };
                } else if (json.transient) {
                  // 并发/限流：不是模型坏了，别染红
                  next[modelId] = { state: 'transient', msg: json.message || '限流，没测出来' };
                } else {
                  next[modelId] = { state: 'no', msg: json.message || '不可用' };
                }
                return next;
              });
            })
            .catch(function (e) {
              setProbes(function (prev) {
                var next = Object.assign({}, prev);
                next[modelId] = { state: 'unknown', msg: String(e && e.message ? e.message : e) };
                return next;
              });
            });
        }

        var loadModels = react.useCallback(function () {
          fetch(MODELS_URL, { headers: { accept: 'application/json' } })
            .then(function (r) { return r.json(); })
            .then(function (json) {
              if (json && json.ok) {
                var list = json.models || [];
                // 各模型实测输入上限（只有被实测过的才在里面，其余按 1M 算）
                var forLimits = json.modelInputLimits || {};
                setM({
                  phase: 'ready',
                  list: list,
                  // 两个错误分开报：开关文件坏了 vs 抓目录失败，别混成一句。
                  error: json.toggleError ? '开关文件：' + json.toggleError : json.catalogError ? '抓目录失败：' + json.catalogError : null,
                  saving: false,
                  discovered: json.discoveredCount || 0,
                  // 输入预算闸门的在线状态（2026-11-19 加）。以前这些数只有 /models
                  // 接口能看见，用户不会去敲 curl —— 卡片上给一行摘要就够。
                  limits: forLimits,
                  gate: {
                    limit: json.inputLimitTokens,
                    budget: json.inputBudgetTokens,
                    calls: (json.inputBudgetStats && json.inputBudgetStats.calls) || 0,
                    trimmed: (json.inputBudgetStats && json.inputBudgetStats.trimmedCalls) || 0,
                    worst: (json.inputBudgetStats && json.inputBudgetStats.worstRatio) || 0,
                    // 2026-11-20 补：下面三样来自 index.js 每 60 秒「有变化才写」的落盘观测
                    // （state 文件 budgetObservation）。没有它们的话，「裁过 N」的 N 一重启
                    // 或一热重载就归零，用户会以为闸门压根没工作；504 更是只在内存里一闪就没。
                    // 超自报拆两类（2026-11-20）：真风险才算风险，被实测推翻的只是声明偏小。
                    // 两个数都优先取落盘值 —— 内存计数一热重载就归零，看板会假装没发生过。
                    overDeclared: (json.budgetObservation && json.budgetObservation.overDeclaredRiskyCalls) ||
                      (json.inputBudgetStats && json.inputBudgetStats.overDeclaredRiskyCalls) || 0,
                    overBenign: (json.budgetObservation && json.budgetObservation.overDeclaredBenignCalls) ||
                      (json.inputBudgetStats && json.inputBudgetStats.overDeclaredBenignCalls) || 0,
                    // 按声明/实测窗口收紧过几次（没走 1M 兜底），以及最近一次真裁掉的记录。
                    declaredGate: (json.budgetObservation && json.budgetObservation.declaredGateCalls) ||
                      (json.inputBudgetStats && json.inputBudgetStats.declaredGateCalls) || 0,
                    declaredTrim: (json.budgetObservation && json.budgetObservation.lastDeclaredTrim) ||
                      (json.inputBudgetStats && json.inputBudgetStats.lastDeclaredTrim) || null,
                    saved: (json.budgetObservation && json.budgetObservation.savedAt) || null,
                    last504: (json.budgetObservation && json.budgetObservation.last504Estimate) || null,
                    // 自动降级（静默换模型）：用户选 A、实际跑的是 B，必须让他看见。
                    downgrades: (json.budgetObservation && json.budgetObservation.downgradeCalls) ||
                      (json.inputBudgetStats && json.inputBudgetStats.downgradeCalls) || 0,
                    lastDowngrade: (json.budgetObservation && json.budgetObservation.lastDowngrade) ||
                      (json.inputBudgetStats && json.inputBudgetStats.lastDowngrade) || null,
                    // 上一轮的思考/正文成本（2026-11-23 加）。优先取落盘值 ——
                    // 内存里那份一重启就没了，而「上一轮为什么慢」正是重启后最想回看的。
                    // 再优先一层是「最后一次异常轮」：定时器 60 秒才落盘一次，
                    // 中间正常轮会把异常值盖掉，而那才是真正该被看见的一轮。
                    // 顺序：最后一次异常 > 上一轮 > 内存里的上一轮。
                    abnormalTurn: (json.budgetObservation && json.budgetObservation.lastAbnormalTurn) || null,
                    turn: (json.budgetObservation && json.budgetObservation.lastTurn) ||
                      (json.inputBudgetStats && json.inputBudgetStats.lastTurn) || null,
                  },
                });
              } else {
                setM({ phase: 'ready', list: [], error: (json && json.error) || '读取失败', saving: false, discovered: 0, gate: null });
              }
            })
            .catch(function (e) {
              setM({ phase: 'ready', list: [], error: String(e && e.message ? e.message : e), saving: false, discovered: 0, gate: null });
            });
        }, []);

        react.useEffect(function () { loadModels(); }, [loadModels]);

        function toggle(id, enabled) {
          if (m.saving) return;
          setM(function (prev) {
            var next = Object.assign({}, prev);
            next.saving = true;
            // 先改本地，让用户立刻看到勾上了；写失败再回滚。
            next.list = prev.list.map(function (it) {
              return it.id === id ? Object.assign({}, it, { enabled: enabled }) : it;
            });
            return next;
          });
          var body = {};
          m.list.forEach(function (it) { body[it.id] = it.id === id ? enabled : it.enabled; });
          fetch(MODELS_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify(body),
          })
            .then(function (r) { return r.json(); })
            .then(function (json) {
              if (json && json.ok) {
                // 写成功，host 已读回验证过。再把 host 的权威清单拉回来对齐。
                setM(function (prev) { return Object.assign({}, prev, { saving: false }); });
                loadModels();
              } else {
                // 写失败：回滚到 host 上的真实状态。
                setM(function (prev) { return Object.assign({}, prev, { saving: false, error: (json && json.error) || '保存失败' }); });
                loadModels();
              }
            })
            .catch(function (e) {
              setM(function (prev) { return Object.assign({}, prev, { saving: false, error: String(e && e.message ? e.message : e) }); });
              loadModels();
            });
        }

        // 折叠状态：默认只显示「已勾选的 + 刚测过的」，其余收起。
        //
        // 为什么（2026-11-18 改排版）：19 个模型全平铺时，这一块占了卡片
        // 三分之二的高度，把上面的余额/账号/签到挤成顶部一条 —— 而那些才是
        // 每天要看的东西。模型开关是「配置一次、很少动」的，默认不该占主视野。
        var fst = react.useState(false)
        var expanded = fst[0]
        var setExpanded = fst[1]

        var shownList = expanded
          ? m.list
          : m.list.filter(function (it) {
              // 已勾选的照常显示（用户要看着自己开了哪些）；
              // 刚测过的也留着（不该因为没勾就消失）。
              return it.enabled || (probes[it.id] && probes[it.id].state !== 'probing')
            })
        var hiddenCount = m.list.length - shownList.length

        var rows = shownList.map(function (it) {
          // 倍率来自网关 /v1/model/builtin 的 ratio_display（实测值，如 2.38x）；
          // 单价是 输入价/输出价（每千 token 积分），没有就显示 ——。
          //
          // 2026-11-22 修：网关的价是**按时段分段**的（default / off_peak），
          // 后端现在把每段都带下来了（priceSlots + slotRules）。原来只显示
          // default 那段，于是晚上 22 点实际按 0.09x 扣，面板却写着 0.18x ——
          // 显示的价比真实贵一倍，正好把人从便宜模型上吓走。
          // 这里在最靠近渲染的时刻按时钟算一次，算出「此刻价」。
          var ep = priceNow(it);
          var ratio = ep.display || null;
          var price = ep.unitPrice || null;
          var isFree = ratio === '0x';
          // 错峰生效时给徽标换个色，并缀一句「夜间」——只改颜色不够，
          // 数字突然从 0.18x 变 0.09x 却不解释，看着像显示错了。
          var offNow = ep.offPeak && ep.slot && ep.slot !== 'default';
          var tags = [];
          if (ratio) {
            tags.push(
              react.createElement(
                'span',
                {
                  key: 'r',
                  style: {
                    fontSize: '10px', lineHeight: '14px', padding: '1px 5px',
                    borderRadius: '4px', fontVariantNumeric: 'tabular-nums',
                    background: isFree ? 'var(--dsw-alias-state-success-primary, #22c55e)' : (offNow ? C_OK : C_LAYER3),
                    color: isFree || offNow ? '#fff' : C_TEXT2,
                    border: isFree || offNow ? 'none' : '1px solid ' + C_BORDER_SOFT,
                  },
                  title: it.freeRatio
                    ? '实测零积分：不扣套餐积分（网关目录里没有这一项，是本地实测的）'
                    : offNow
                      ? '错峰时段价（此刻生效）：' + ratio + '，平常 ' + ep.offPeak.baseDisplay + '。' + (ep.notice || '')
                      : ep.offPeak
                        ? '倍率（越高越贵）：现在 ' + ratio + '；' + (ep.notice || ('错峰时 ' + ep.offPeak.display))
                        : '倍率（网关实时下发）：越高越贵',
                },
                ratio,
              ),
            );
          }
          // 错峰时另起一个小标，别只靠颜色说话。
          if (offNow) {
            tags.push(
              react.createElement(
                'span',
                {
                  key: 'off',
                  style: { fontSize: '10px', lineHeight: '14px', color: C_OK, fontVariantNumeric: 'tabular-nums' },
                  title: ep.notice || '错峰时段',
                },
                '夜间',
              ),
            );
          }
          if (price) {
            tags.push(
              react.createElement(
                'span',
                {
                  key: 'p',
                  style: { fontSize: '10px', lineHeight: '14px', color: C_MUTED, fontVariantNumeric: 'tabular-nums' },
                  title: '输入价/输出价（每千 token 积分）' + (offNow ? '，已按此刻时段取' : ''),
                },
                price,
              ),
            );
          }
          if (it.discovered) {
            tags.push(
              react.createElement(
                'span',
                {
                  key: 'n',
                  style: {
                    fontSize: '10px', lineHeight: '14px', padding: '1px 5px', borderRadius: '4px',
                    background: C_BRAND, color: '#fff',
                  },
                  title: '网关新发现、本地没实测过。点右边的「测」可以真验一次能不能用',
                },
                'NEW',
              ),
            );
          }
          if (it.thinking === 'always') {
            tags.push(
              react.createElement('span', { key: 't', style: { fontSize: '10px', color: C_WARN } }, '强制思考'),
            );
          }
          if (it.imageCapable) {
            tags.push(react.createElement('span', { key: 'i', style: { fontSize: '10px', color: C_MUTED } }, '读图'));
          }
          // 实测输入上限比 1M 小的模型，直接标出来。为什么要标：
          // 长会话在这类模型上会更早被裁，用户看不到这行就只能猜「为什么它忘了前面」。
          if (m.limits && m.limits[it.id]) {
            tags.push(
              react.createElement(
                'span',
                {
                  key: 'w',
                  style: { fontSize: '10px', color: C_WARN },
                  title: '该模型实测输入上限 ' + m.limits[it.id] + ' token（其它模型按 ' +
                    '1048576 算）。长会话在这个模型上会更早触发裁剪。',
                },
                '窗口 ' + Math.round(m.limits[it.id] / 1000) + 'k',
              ),
            );
          }
          return react.createElement(
            'label',
            {
              key: it.id,
              style: {
                display: 'flex', alignItems: 'center', gap: '6px',
                fontSize: '11px', color: it.enabled ? C_TEXT : C_MUTED,
                cursor: m.saving ? 'wait' : 'pointer',
                padding: '3px 0', borderBottom: '1px solid ' + C_BORDER_SOFT,
              },
            },
            [
              react.createElement('input', {
                key: 'cb',
                type: 'checkbox',
                checked: it.enabled,
                disabled: m.saving,
                onChange: function (ev) { toggle(it.id, ev.target.checked); },
                style: { margin: 0, cursor: 'inherit', flex: '0 0 auto' },
              }),
              react.createElement(
                'span',
                { key: 't', style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                it.name,
              ),
              react.createElement('span', { key: 'tags', style: { display: 'flex', alignItems: 'center', gap: '5px', flex: '0 0 auto' } }, tags),
              // 探活按钮 + 结果。
              //
              // 存在的理由：卡片上这些模型里有「网关新发现、未实测」的，
              // 原来只打一个 NEW 标签、title 写「勾选后可试」。实测发现
              // 里面混着真能用的（openpangu-2.0-flash）和根本无权的
              // （Auto，TM.000010051）。点一下让它真发一个 max_tokens=4 的请求，
              // 把「能试」变成「能验」。
              react.createElement(
                'span',
                { key: 'probe', style: { flex: '0 0 auto', display: 'flex', alignItems: 'center', gap: '4px' } },
                (function () {
                  var p = probes[it.id];
                  // 结果徽标：可用绿、不可用红、限流灰（灰=没测出来，不是坏）、测试中转圈
                  var cfg = null;
                  if (p && p.state === 'ok') cfg = { text: '可用', color: C_OK };
                  else if (p && p.state === 'no') cfg = { text: '不可用', color: C_WARN };
                  else if (p && p.state === 'transient') cfg = { text: '限流', color: C_MUTED };
                  else if (p && p.state === 'unknown') cfg = { text: '?', color: C_MUTED };
                  return cfg
                    ? react.createElement(
                        'span',
                        { title: p.msg || '', style: { fontSize: '10px', color: cfg.color, whiteSpace: 'nowrap' } },
                        cfg.text,
                      )
                    : null;
                })(),
                react.createElement(
                  'button',
                  {
                    key: 'pb',
                    type: 'button',
                    title: '真发一个极短请求，测这个模型现在能不能用（约 2 秒，消耗极少）',
                    disabled: probes[it.id] && probes[it.id].state === 'probing',
                    onClick: function (ev) {
                      // 别让点「测」把那一行的 checkbox 也切了
                      if (ev && ev.preventDefault) ev.preventDefault();
                      if (ev && ev.stopPropagation) ev.stopPropagation();
                      probeModel(it.id);
                    },
                    style: {
                      fontSize: '10px',
                      color: probes[it.id] && probes[it.id].state === 'probing' ? C_MUTED : C_BRAND,
                      background: 'transparent',
                      border: 'none',
                      cursor: 'pointer',
                      padding: '0 2px',
                    },
                  },
                  probes[it.id] && probes[it.id].state === 'probing' ? '…' : '测',
                ),
              ),
            ],
          );
        });

        return react.createElement(
          'div',
          { key: 'models', style: { marginTop: '10px', paddingTop: '8px', borderTop: '1px solid ' + C_BORDER_SOFT } },
          [
            react.createElement(
              'div',
              {
                key: 'lbl',
                style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginBottom: '4px' },
              },
              [
                react.createElement('span', { key: 'a', style: { fontSize: '11px', color: C_TEXT2, fontWeight: 600 } }, '可选模型'),
                react.createElement(
                  'span',
                  { key: 'b', style: { fontSize: '10px', color: C_MUTED, display: 'flex', alignItems: 'center', gap: '8px' } },
                  [
                    react.createElement(
                      'span',
                      { key: 'hint' },
                      '勾选即进下拉 · 倍率越大越贵' + (m.discovered > 0 ? ' · 新发现 ' + m.discovered + ' 个' : ''),
                    ),
                    // 输入预算闸门摘要（2026-11-19）。为什么要显示：
                    // 这道闸会在你不知情时裁掉最老的一段对话。不给凭据的话，
                    // 「模型好像忘了我前面说的」就永远查不到原因。
                    m.gate && m.gate.limit
                      ? react.createElement(
                          'span',
                          {
                            key: 'gate',
                            title:
                              '上游输入硬上限 ' + m.gate.limit + ' token；本适配器按输出预留与余量裁到 ' + m.gate.budget + ' 以内' +
                              (m.gate.overDeclared > 0
                                ? '；其中 ' + m.gate.overDeclared + ' 次请求体积超过模型自己声明的 context，而该声明尚未被长输入实测验证过（闸门按 1M 放行，是 504 的成因之一）'
                                : '') +
                              (m.gate.overBenign > 0
                                ? '；另有 ' + m.gate.overBenign + ' 次超过声明，但那些模型的声明已被实测推翻（真收得下），不算风险'
                                : '') +
                              (m.gate.declaredGate > 0
                                ? '；其中 ' + m.gate.declaredGate + ' 次没走 1M 兜底，而是按实测值/模型声明收紧后放行的'
                                : '；还没有一次走到收紧分支（当前模型都不在可信声明或实测名单里）') +
                              (m.gate.declaredTrim
                                ? '；最近一次收紧：' + m.gate.declaredTrim.model + '（按' + (m.gate.declaredTrim.source === 'measured' ? '实测' : '声明') + ' ' + m.gate.declaredTrim.limit + '）裁到 ' + m.gate.declaredTrim.budgetTokens + ' 预算，裁掉 ' + m.gate.declaredTrim.trimmed + ' 条'
                                : '') +
                              (m.gate.last504
                                ? '；上次 504：' + m.gate.last504.model + '（' + (m.gate.last504.phase === 'stream' ? '流内' : 'HTTP 层') + '），发出约 ' + m.gate.last504.estimatedTokens + ' token'
                                : '；尚未观测到 504') +
                              (m.gate.lastDowngrade
                                ? '；自动降级过 ' + m.gate.downgrades + ' 次，最近一次：' + m.gate.lastDowngrade.from +
                                  ' → ' + m.gate.lastDowngrade.to + '（撞 504 后换模型重发，回答是换过模型给出的）'
                                : (m.gate.downgrades > 0 ? '；自动降级过 ' + m.gate.downgrades + ' 次' : '；尚未发生自动降级')) +
                              (m.gate.saved ? '；观测落盘于 ' + String(m.gate.saved).replace('T', ' ').slice(0, 19) : '；观测尚未落盘'),
                          },
                          '输入闸 ' + Math.round(m.gate.budget / 1000) + 'k/' + Math.round(m.gate.limit / 1000) + 'k' +
                            ' · 经手 ' + m.gate.calls + ' · 裁过 ' + m.gate.trimmed +
                            (m.gate.declaredGate > 0 ? ' · 收紧 ' + m.gate.declaredGate : '') +
                            (m.gate.overDeclared > 0 ? ' · 超自报 ' + m.gate.overDeclared : '') +
                            (m.gate.overBenign > 0 ? ' · 已证伪 ' + m.gate.overBenign : '') +
                            (m.gate.last504 ? ' · 上次504 ' + m.gate.last504.estimatedTokens + 'tok' : '') +
                            (m.gate.lastDowngrade ? ' · 降级 ' + m.gate.lastDowngrade.from + '→' + m.gate.lastDowngrade.to : '') +
                            (m.gate.worst > 0 ? ' · 估算偏差 ' + ((m.gate.worst - 1) * 100).toFixed(1) + '%' : ''),
                        )
                      : null,
                    // 折叠/展开：默认收起，只留已勾选的几个。
                    hiddenCount > 0 || expanded
                      ? react.createElement(
                          'button',
                          {
                            key: 'exp',
                            type: 'button',
                            onClick: function (ev) {
                              if (ev && ev.preventDefault) ev.preventDefault();
                              setExpanded(!expanded);
                            },
                            style: {
                              fontSize: '10px',
                              color: C_BRAND,
                              background: 'transparent',
                              border: 'none',
                              cursor: 'pointer',
                              padding: '0 2px',
                            },
                          },
                          expanded ? '收起' : '展开全部（还有 ' + hiddenCount + ' 个）',
                        )
                      : null,
                  ],
                ),
              ],
            ),
            // 上一轮思考/正文成本（2026-11-23 加）。
            //
            // 为什么单独画一行、而不是塞进标题里：用户只会说「感觉出字变慢了」，
            // 但慢有三种来源 —— 模型在思考（你不看见、仍在扣积分）、网关拥堵、
            // 上下文太大预处理慢。把「思考多少字 / 等了多久 / 正文多少字」摊开，
            // 一眼就能判断是哪一种；否则只能靠猜，而猜错就会往错误的方向改配置。
            //
            // 借鉴 NousResearch/hermes-agent#20412：他们的问题是 Input 比 Output
            // 大一个数量级、画在同一张图上输出线看不见，解法是**拆开**并加一条比值。
            // 这里同理：思考 1151 字 vs 正文 312 字，混成一个 token 总数就看不出毛病。
            // 所以我们直接给比例，不给总数。
            // 优先显示「最后一次异常轮」——它不会被后续正常轮覆盖；
            // 没有异常记录时退回「上一轮」。两个都拿不到就什么都不画。
            turnNote(react, m.gate && (m.gate.abnormalTurn || m.gate.turn), Boolean(m.gate && m.gate.abnormalTurn)),
            m.error ? note(react, 'm-err', '模型清单：' + m.error, C_WARN) : null,
            m.phase === 'loading' ? note(react, 'm-load', '读取中…') : null,
            m.phase === 'ready' && m.list.length === 0 && !m.error ? note(react, 'm-empty', '没有可选模型') : null,
          ].concat(rows),
        );
        };
      }
    }

    function registerCard(ctx) {
      if (!ctx || typeof ctx.inject !== 'function') return;
      ctx.inject(['slots'], function (scope) {
        try {
          fetch(STATUS_URL, { headers: { accept: 'application/json' } })
            .then(function (response) {
              if (response.status === 404) return;
              try {
                mountCard(scope);
              } catch (error) {
                console.error('[dsh-codearts-board] card skipped: ' + error);
              }
            })
            .catch(function () {});
        } catch (error) {
          console.error('[dsh-codearts-board] probe failed: ' + error);
        }
      });
    }

    function mountCard(ctx) {
      var react;
      try {
        react = require('react');
      } catch (error) {
        console.error('[dsh-codearts-board] react unavailable: ' + error);
        return;
      }
      var Card = BoardCard(react);
      ctx.slots.inject('plugins.bundle.config', function* () {
        yield ctx.slots.register({ name: 'plugins.bundle.config', key: PACKAGE_NAME }, Card);
      });
    }

    function apply(ctx) {
      try {
        registerCard(ctx);
      } catch (error) {
        console.error('[dsh-codearts-board] apply failed: ' + error);
      }
    }

    exports.apply = apply;
    // 2026-11-25 回滚：这里必须保持空数组 `[]`。
    //
    // 昨天（11-24）这里被改成 `['slots']`，理由是「Cordis 的 inject 填服务名，
    // 等 slots 就绪再执行 apply」。**这个判断是错的**，而且后果比原问题严重得多：
    // 插件永久 PENDING，apply 一次都没跑。运行时日志原文：
    //   dsh-codearts-board: pending (waiting for services: @deepseek-ai/dsh-client-ui-renderer, @deepseek-ai/dsh-client-ui-settings)
    //   （注：报的是那两个插件 id，因为 `['slots']` 之后又被改成过 renderer/settings）
    // 结果：服务端连 client.js 都不再下发（浏览器取到 404），卡片整个消失。
    //
    // 已用 CDP 实测的证据链：
    //   · 110 个插件的 entry.inject 里**没有一个**写 'slots'，填的都是插件 id；
    //   · 7 个用 `ctx.inject(['slots'])` 动态等的插件中，只有 dsh-auto-collapse
    //     （inject 非空、依赖 renderer+settings）真的发出了探活请求；
    //   · 也就是说，这个环境里动态等 slots 是能工作的，前提是**别把 inject 写成
    //     一个没人提供的名字** —— 空数组反而是安全的那一档（apply 立即执行，
    //     此时 slots 未就绪的话 ctx.inject 的回调会被丢弃，但不至于 PENDING）。
    //
    // 那「卡片不显示」真正的病根是什么：**没切到插件页**。
    // 卡片只在 plugins.bundle.config 这个 slot 渲染，页面停在会话列表时当然没有。
    // 切过去之后卡片是好的 —— 已用 CDP 逐秒采样（12 秒全 true）验证过。
    //
    // 所以恢复空数组，保持改造前的行为。**不要再动这一行**：
    // 这里每改一次，插件就可能整个不加载，比「卡片不显示」严重得多。
    exports.inject = [];
    return module.exports;
  },
});
