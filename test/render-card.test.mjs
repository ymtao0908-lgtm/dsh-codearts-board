// 离线渲染 dsh-codearts-board 的卡片：假 React + 假 fetch，把卡片文字按顺序打出来。
// 用途：改完 client.js 后，在看不到 GUI 的情况下确认新加的几行真的渲染出来了、没有抛错。
import vm from 'node:vm';
import fs from 'node:fs';

const CLIENT = new URL('../lib/client.js', import.meta.url).pathname.replace(/^\/(?:[A-Za-z]:)/, (m) => m.slice(1));
const src = fs.readFileSync(CLIENT, 'utf8');

// ---------- 假 React ----------
const instances = new Map();
let cur = null;
let dirty = false;
const effects = [];
const sameDeps = (a, b) => !!a && !!b && a.length === b.length && a.every((x, i) => x === b[i]);
const react = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) };
  },
  useState(init) {
    const i = cur.idx++;
    const h = cur.hooks;
    if (!(i in h)) h[i] = { v: typeof init === 'function' ? init() : init };
    const set = (u) => {
      const nv = typeof u === 'function' ? u(h[i].v) : u;
      if (nv !== h[i].v) { h[i].v = nv; dirty = true; }
    };
    return [h[i].v, set];
  },
  useRef(init) {
    const i = cur.idx++;
    if (!(i in cur.hooks)) cur.hooks[i] = { current: init };
    return cur.hooks[i];
  },
  useMemo(fn, deps) {
    const i = cur.idx++;
    const h = cur.hooks;
    if (h[i] && sameDeps(deps, h[i].deps)) return h[i].v;
    const v = fn();
    h[i] = { v, deps };
    return v;
  },
  useCallback(fn, deps) { return react.useMemo(() => fn, deps); },
  useEffect(fn, deps) {
    const i = cur.idx++;
    const h = cur.hooks;
    if (h[i] && sameDeps(deps, h[i].deps)) return;
    h[i] = { deps };
    effects.push(fn);
  },
  Fragment: 'fragment',
};
function render(node, path) {
  if (Array.isArray(node)) return node.map((n, i) => render(n, path + '/' + i));
  if (node === null || node === undefined || node === false) return null;
  if (typeof node !== 'object') return String(node);
  if (typeof node.type === 'function') {
    let inst = instances.get(path);
    if (!inst) { inst = { hooks: [], idx: 0 }; instances.set(path, inst); }
    inst.idx = 0;
    const prev = cur;
    cur = inst;
    const out = node.type(node.props);
    cur = prev;
    return render(out, path + '/');
  }
  return { node, kids: node.children.map((c, i) => render(c, path + '/' + i)) };
}
function textOf(tree) {
  if (tree === null) return '';
  if (typeof tree === 'string') return tree;
  if (Array.isArray(tree)) return tree.map(textOf).filter(Boolean).join(' | ');
  const own = tree.node && tree.node.type === 'fragment' ? '' : '';
  return [own, ...tree.kids.map(textOf)].filter(Boolean).join(' | ');
}
function find(tree, pred) {
  if (tree === null || typeof tree === 'string') return null;
  if (Array.isArray(tree)) { for (const t of tree) { const r = find(t, pred); if (r) return r; } return null; }
  if (tree.node && pred(tree.node)) return tree.node;
  for (const k of tree.kids) { const r = find(k, pred); if (r) return r; }
  return null;
}

// ---------- 假环境 ----------
let mod = null;
const sandbox = {
  console,
  setTimeout,
  clearTimeout,
  setInterval: () => 0,
  clearInterval: () => {},
  Date,
  Math,
  JSON,
  Object,
  Array,
  String,
  Number,
  Promise,
  Error,
  fetch: async (url) => ({ status: 200, ok: true, json: async () => fixtureFor(String(url)) }),
  require: (id) => { if (id === 'react') return react; throw new Error('no module ' + id); },
  document: { hidden: false, addEventListener() {}, removeEventListener() {} },
  window: null,
};
sandbox.window = {
  __ModuleLoader__: { load(m) { mod = m; } },
  addEventListener() {},
  removeEventListener() {},
  confirm: () => false,
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(src, sandbox, { filename: CLIENT });
const m = mod.factory(sandbox.require);

// ---------- 假数据（照 2026-11-27 17:3x 的真实数字） ----------
const rows = [
  ['默认', 6518.51, 19081.49, 25600, 0],
  ['小号4700', 9100, 4500, 13600, 0],
  ['新号7600', 10024.01, 5575.99, 15600, 76.21],
  ['二号(13600)', 10037.93, 3562.07, 13600, 87.65],
  ['三号(13600)', 10032.5, 3567.5, 13600, 95.91],
  ['五号(15600)', 10034.98, 5565.02, 15600, 80.18],
  ['四号(15600)', 10037.35, 5562.65, 15600, 91.61],
  ['六号(15600)', 10033.07, 5566.93, 15600, 0],
  ['新号2600', 9992.39, 2607.61, 12600, 0],
  ['九号', 9600, 0, 9600, 0],
];
const accounts = rows.map(([name, remain, used, amount, today], i) => ({
  name,
  temporary: false,
  error: null,
  credits: process.env.NO_AMOUNT ? { remain } : { remain, used, amount },
  usage: { usedToday: today, day: '2026-11-27' },
  checkin: { title: '每日签到', amount: 1000, alreadyClaimed: true, claimable: false },
}));
const status = {
  ok: true,
  accountName: '默认',
  accounts,
  credits: accounts[0].credits,
  usage: accounts[0].usage,
  checkin: accounts[0].checkin,
  quotaEvents: [],
  orphanSlots: [],
  // 「上次签到」一行（2026-11-28）。日期用本机今天，与服务端 localDay() 同口径。
  lastCheckin: {
    at: Date.now(),
    day: (() => {
      const d = new Date();
      const p = (x) => (x < 10 ? '0' : '') + x;
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
    })(),
    kind: 'all',
    total: 3,
    claimedCount: 1,
    gained: 1000,
    alreadyCount: 1,
    failedCount: 1,
    results: [
      { name: '默认', akMasked: 'AB***YZ', ok: true, claimed: true, reason: '', credit: 1000, error: '' },
      { name: '二号', akMasked: 'CD***WX', ok: true, claimed: false, reason: 'already-claimed', credit: null, error: '' },
      { name: '三号', akMasked: 'EF***UV', ok: false, claimed: false, reason: '', credit: null, error: 'claim-empty-response' },
    ],
  },
};
const usage = {
  ok: true,
  firstDay: '2026-11-27',
  retainedDays: 60,
  creditsSince: '2026-11-27',
  creditsToday: 505.11,
  names: {},
  today: { requests: 60, input: 900000, cached: 3000000, output: 60000, cacheRate: 0.75, hours: [], byAccount: [{ key: 'k1', requests: 60, input: 900000, cached: 3000000, output: 60000, cacheRate: 0.75, credits: 505.11 }], byModel: [] },
  series: [
    { day: '2026-11-27', input: 900000, cached: 3000000, output: 60000, requests: 60, credits: 505.11 },
  ],
  hours: [],
  recent: [],
};
// 临时替换 /status 的假数据（下面「上次签到」的几段用）；null = 用默认那份。
let statusOverride = null;
function fixtureFor(url) {
  if (process.env.LIVE_STATUS) {
    if (url.endsWith('/status')) return JSON.parse(fs.readFileSync(process.env.LIVE_STATUS, 'utf8'));
  }
  if (url.endsWith('/status')) return statusOverride || status;
  if (url.endsWith('/usage')) return usage;
  return { ok: false, error: 'no fixture for ' + url };
}

// ---------- 跑 ----------
let Card = null;
const ctx = {
  inject(deps, cb) {
    const slots = {
      inject(slot, gen) { for (const x of gen()) Card = x; },
      register(meta, comp) { return comp; },
    };
    cb({ slots });
  },
};
m.apply(ctx);
await new Promise((r) => setTimeout(r, 30)); // registerCard 是 fetch 之后再注册，等一下
if (!Card) { console.log('FAIL: card not registered'); process.exit(1); }

// 换掉 /status 的假数据并**重新挂载**卡片。
//
// 为什么要重新挂载：这个假 React 按组件路径缓存 hook 槽位（instances），
// 卡片自己的 state 也就在里面。只改 fixture 不重挂，组件不会重新走一次
// 首屏 load()，看到的还是上一份数据 —— 断言就成了「在验旧数据」。
// 清空 instances 等于让 React 把组件当新挂载的，effect 会再跑一遍。
async function remountWith(nextStatus, label) {
  statusOverride = nextStatus;
  instances.clear();
  return settle(label);
}

async function settle(label) {
  for (let round = 0; round < 12; round++) {
    dirty = false;
    effects.length = 0;
    let tree;
    try { tree = render({ type: Card, props: {} }, 'root'); }
    catch (e) { console.log('RENDER THROW at ' + label + ': ' + (e && e.stack || e)); process.exit(1); }
    for (const fn of effects) fn();
    await new Promise((r) => setTimeout(r, 15));
    if (!dirty && effects.length === 0) return tree;
  }
  return render({ type: Card, props: {} }, 'root');
}

let tree = await settle('first');
const all = textOf(tree);
const lines = all.split(' | ').filter((x) => x.trim());
console.log('--- 汇总条 / 今天 / 签到 相关行（' + (process.env.NO_AMOUNT ? '旧服务端：账号行不带 amount' : '新服务端') + '）---');
for (const l of lines) if (/合计|今天|今日|已签|可领|对不上账|这三项|积分余额/.test(l)) console.log('  ' + l);

// 汇总条不能只打印 —— 打印出来给人看是「看一眼」，不是「守住了」。
// 下面这几条断言钉住 fixture 里已知的数；改 fixture 时它们会红，
// 那是**对的**：提醒「数字变了，确认是故意的」。
//
// LIVE_STATUS 模式喂的是真实 payload，数字不可预知 —— 那一段跳过。
if (!process.env.LIVE_STATUS) {
  const joined = lines.join(' | ');
  for (const [what, pat] of [
    ['汇总条的余额合计', /合计\s*[\d.]+\s*\/\s*\d+/],
    ['今天已用的积分数', /今天已用\s*\d+(\.\d+)?/],
    ['签到进度的 N/N 形式', /今日[已签]*\s*\d+\/\d+\s*个号|已签\s*\d+\/\d+/],
    ['「积分余额」「今天已用」「今日签到」三个表头', /积分余额[\s\S]*今天已用[\s\S]*今日签到/],
  ]) {
    if (!pat.test(joined)) {
      console.log('FAIL: 汇总条缺「' + what + '」（正则 ' + pat.source + '）');
      process.exit(1);
    }
  }
  console.log('  汇总条四项结构 → 都在  OK');
}

// 「上次签到」一行（2026-11-28 加）：有当天记录就必须画出来，且带上出错那个号的原因。
{
  // 钉住「上次签到」后面必须跟内容（时间或分隔符），而不是只要出现过这三个字。
  // 原来换成 '上次签到了 ' 也过 —— 前缀被改坏时测试不会红。
  const hit = lines.find((x) => /^上次签到\s+\S/.test(x.trim()));
  console.log('--- 上次签到行 ---');
  console.log('  ' + (hit || '(没画出来)'));
  if (!hit) {
    console.log('FAIL: 上次签到一行没渲染出来');
    process.exit(1);
  }
  // LIVE_STATUS 模式下喂的是真实 payload，fixture 那段断言不适用 ——
  // 只检查「这行画出来了、格式像样」，不去套假数据里的数字。
  if (process.env.LIVE_STATUS) {
    if (!/上次签到 \d\d:\d\d/.test(hit)) {
      console.log('FAIL: 真实数据下「上次签到」格式不对');
      process.exit(1);
    }
    console.log('  真实数据 → 格式正常  OK');
  } else for (const must of ['1/3 个号签上', '+1000', '1 个出错', '三号：claim-empty-response']) {
    if (!hit.includes(must)) {
      console.log('FAIL: 上次签到行缺「' + must + '」');
      process.exit(1);
    }
  }
}
// LIVE_STATUS 模式下喂的是真实 payload，下面这几段靠改 fixture 造出来的
// 形态验不了（fixtureFor 会优先返回那个真实文件）—— 跳过，别误报失败。
if (!process.env.LIVE_STATUS) {

// 昨天的记录不该画（对今天没有参考价值）。
{
  const fresh = Object.assign({}, status, {
    lastCheckin: Object.assign({}, status.lastCheckin, { day: '2000-01-01' }),
  });
  tree = await remountWith(fresh, 'stale-lastcheckin');
  if (textOf(tree).includes('上次签到')) {
    console.log('FAIL: 昨天的记录不该画出来');
    process.exit(1);
  }
  tree = await remountWith(null, 'restore-lastcheckin');
  console.log('  昨天的记录 → 不画  OK');
}
// 没有记录时也不画。
{
  tree = await remountWith(Object.assign({}, status, { lastCheckin: null }), 'null-lastcheckin');
  if (textOf(tree).includes('上次签到')) {
    console.log('FAIL: 没有记录时不该画');
    process.exit(1);
  }
  tree = await remountWith(null, 'restore2-lastcheckin');
  console.log('  没有记录 → 不画  OK');
}

// 需本人操作的活动不能算成「自动可领」（2026-11-29）。
//
// 实测 CUSTOM#58 在号上是 claimable=true，但接口去领会回 42305
//「同身份证账号已参与抽奖」—— 这类活动只能本人到活动页做。收起态上
// 把它算进「可领 N 笔 +X」会让人以为点一下就到账，点完却失败。
{
  const selfOnly = Object.assign({}, status, {
    activities: [
      {
        campaignId: 58, type: 'CUSTOM', title: '提交作品抽取咖啡券',
        amount: 400, claimable: true, status: 'ELIGIBLE',
        description: 'x', jumpUrl: null, endTime: '2026-12-05T16:00:00Z', pendingCount: 0,
      },
    ],
  });
  tree = await remountWith(selfOnly, 'self-only-act');
  const t1 = textOf(tree);
  if (!t1.includes('可领的都需本人操作')) {
    console.log('FAIL: 只有需本人操作的活动时，收起态应写「可领的都需本人操作」');
    process.exit(1);
  }
  if (t1.includes('可领 1 笔')) {
    console.log('FAIL: 不该把需本人操作的活动算成「可领 N 笔」');
    process.exit(1);
  }
  console.log('  只有需本人操作的活动 → 不算「可领」  OK');

  // 两者并存时：真能领的照常报，另一类单独标一句。
  const both = Object.assign({}, status, {
    activities: [
      { campaignId: 40, type: 'USER_LOGIN', title: '每日签到', amount: 1000,
        claimable: true, status: 'ELIGIBLE', description: '', jumpUrl: null, endTime: null, pendingCount: 0 },
      { campaignId: 58, type: 'CUSTOM', title: '提交作品抽取咖啡券', amount: 400,
        claimable: true, status: 'ELIGIBLE', description: 'x', jumpUrl: null, endTime: null, pendingCount: 0 },
    ],
  });
  tree = await remountWith(both, 'both-act');
  const t2 = textOf(tree);
  if (!t2.includes('可领 1 笔 +1000')) {
    console.log('FAIL: 真可领的那笔应报「可领 1 笔 +1000」');
    process.exit(1);
  }
  if (!t2.includes('1 笔需本人操作 +400')) {
    console.log('FAIL: 需本人操作的那笔应单独标出');
    process.exit(1);
  }
  console.log('  真可领 + 需本人操作 并存 → 分开报  OK');


  // displayConfig 没给 jumpUrl 时，用描述正文里捡到的链接当「去活动页」的门
  // （2026-11-29）。实测 CUSTOM#58 就是这种：入口只写在 description 的
  // markdown 链接里，不兜底的话卡片说「去参与」却没有可点的门。
  const withDescUrl = Object.assign({}, status, {
    activities: [
      {
        campaignId: 58, type: 'CUSTOM', title: '提交作品抽取咖啡券',
        amount: 400, claimable: true, status: 'ELIGIBLE',
        description: '完成[实名认证](https://account.huaweicloud.com/x)，[活动详情](https://developer.huaweicloud.com/competition/1)。',
        jumpUrl: null, descUrl: 'https://developer.huaweicloud.com/competition/1',
        endTime: null, pendingCount: 0,
      },
    ],
  });
  tree = await remountWith(withDescUrl, 'desc-url-act');
  {
    // 用文件自带的 find()：render 出来的树是 {node, kids} 包装结构，
    // 直接遍历 node.type 是匹配不到的（这里踩过一次）。
    // 谓词拿到的是裸 node，textOf 只吃 {node, kids} 包装树，所以这里自己拼文字。
    const nodeText = (n) => (n.children || []).map((c) => (typeof c === 'string' ? c : nodeText(c))).join(' ')
    const btn2 = find(tree, (n) => n.props && typeof n.props.onClick === 'function' && nodeText(n).includes('全部活动'))
    if (btn2) {
      // 不能走 settle：它会重置实例缓存（等于重新挂载），活动区又缩回收起状态、
      // 列表就看不见了。展开后直接重渲染即可。
      btn2.props.onClick({ preventDefault() {} })
      for (let k = 0; k < 4; k++) {
        dirty = false
        effects.length = 0
        tree = render({ type: Card, props: {} }, 'root')
        for (const fn of effects) fn()
        await new Promise((r) => setTimeout(r, 10))
      }
    }
    const link = find(tree, (n) => n.type === 'a' && String(n.props.href || '').startsWith('https://'))
    if (!link) {
      console.log('FAIL: descUrl 存在时应画出一个「去活动页」链接');
      process.exit(1);
    }
    if (!String(link.props.href).includes('competition')) {
      console.log('FAIL: 链接应指向描述里那条活动详情');
      process.exit(1);
    }
    // 断言要跟失败信息说的**一样严**。原来只查 includes('去活动页')，
    // 而失败信息写着「应是『去活动页 →』」—— 去掉箭头前的空格测试照样过。
    // 这种「说得比做的严」的断言比没有断言更糟：看日志的人会以为守住了。
    if (!nodeText(link).includes('去活动页 →')) {
      console.log('FAIL: 链接文案应是「去活动页 →」，实际：' + nodeText(link));
      process.exit(1);
    }
    console.log('  descUrl → 画出可点的「去活动页」  OK');
  }
  tree = await remountWith(null, 'restore-act2');
}

// 学生福利那行：把「可领」与「未领」分开写（2026-12-10）。
//
// 为什么要守这一条：15 个号里 14 个的学生认证没做，上游回 status=null +
// claimable=false。账号行原来只认 alreadyClaimed，于是这 14 个号全被写成
// 「各 4000 未领」—— 读起来像点一下就到账，实际点下去只有 40001。
// 两个分支的文案**必须不一样**，这正是这条断言要钉住的东西。
{
  const acct = (name, over) => Object.assign({
    name,
    temporary: false,
    error: null,
    credits: { remain: 8000, used: 8000, amount: 16000 },
    usage: { usedToday: 0, day: '2026-11-27' },
    checkin: { title: '每日签到', amount: 1000, alreadyClaimed: true, claimable: false },
    // 号列表只在 accs.length > 1 时才画（lib/client.js:2029）。所以每条 fixture
    // 都配一个「填充号」，把被测的那个放在第一位，避免被分组合并吃掉。
    studentCampaigns: [{ title: '填充福利', amount: 100, alreadyClaimed: true, claimable: false }],
  }, over || {});
  // 填充号的指纹固定（已领齐 1 笔），不会和被测号合并成一组。
  const filler = () => acct('填充号', {});
  // 顶层那三份（credits/usage/checkin）跟着第一个号走，免得汇总条取不到数。
  const st = (first, rest) => {
    const list = [first].concat(rest || [filler()]);
    return Object.assign({}, status, {
      accounts: list, credits: list[0].credits, usage: list[0].usage, checkin: list[0].checkin,
    });
  };
  const stuLine = (t) => t.split(' | ').map((x) => x.trim()).find((x) => x.startsWith('学生福利')) || '';

  // ① 一笔真能领 + 一笔没资格领：两个数都要出现，且「可领」在前。
  tree = await remountWith(st(acct('测试号', {
    studentCampaigns: [
      { title: '学生认证领积分', amount: 4000, alreadyClaimed: false, claimable: true },
      { title: '2026年学生专属福利', amount: 5000, alreadyClaimed: false, claimable: false },
    ],
  })), 'stu-mixed');
  {
    const got = stuLine(textOf(tree));
    const want = '学生福利可领 4000（学生认证领积分 4000）、未领 5000（2026年学生专属福利 5000）';
    if (got !== want) {
      console.log('FAIL: 可领与未领并存时应分两堆写，期望「' + want + '」，实际「' + got + '」');
      console.log('FAIL_STU_MIXED');
      process.exit(1);
    }
    console.log('  学生福利：可领 + 未领 并存 → 分开写  OK');
  }

  // ② 全都不能领：只许写「未领」，一个字都不许提「可领」。
  tree = await remountWith(st(acct('测试号', {
    studentCampaigns: [
      { title: '学生认证领积分', amount: 4000, alreadyClaimed: false, claimable: false },
    ],
  })), 'stu-unclaimed');
  {
    const got = stuLine(textOf(tree));
    if (got !== '学生福利 1 笔未领共 4000：学生认证领积分 4000') {
      console.log('FAIL: 没资格领的那笔应只写「未领」，实际「' + got + '」');
      console.log('FAIL_STU_UNCLAIMED_TEXT');
      process.exit(1);
    }
    if (got.includes('可领')) {
      console.log('FAIL: claimable=false 的活动一个字都不该提「可领」');
      console.log('FAIL_STU_UNCLAIMED_CLAIMABLE');
      process.exit(1);
    }
    console.log('  学生福利：全都领不了 → 只写「未领」  OK');
  }

  // ③ 今天用量推不出来（usedToday=null）的号**不算空号**。
  //
  // 判据反过来才有这一条：原来是「只要不是 ut>0 就折进空号组」，null 直接放行，
  // 于是一个今天可能花了几千分的号被折进折叠行，而折叠行还写死「今天 0」——
  // 等于替它编了一个数字。拿不到就当不知道，留在主列表显示「今天 —」。
  tree = await remountWith(st(acct('推不出用量的号', {
    credits: { remain: 0, used: 16000, amount: 16000 },
    usage: { usedToday: null, day: '2026-11-27' },
  })), 'null-usage');
  {
    const t = textOf(tree);
    if (t.includes('个空号')) {
      console.log('FAIL: usedToday=null 的号不该折进空号组（那是「不知道」，不是「没花」）');
      console.log('FAIL_NULL_USAGE_COLLAPSED');
      process.exit(1);
    }
    if (!t.includes('今天 —')) {
      console.log('FAIL: usedToday=null 时应显示「今天 —」，实际：' + t.slice(0, 300));
      console.log('FAIL_NULL_USAGE_DASH');
      process.exit(1);
    }
    console.log('  usedToday=null → 留在主列表、显示「今天 —」  OK');
  }

  // ④ 对照：真的 usedToday=0 才该折叠 —— 别把判据改宽到「永不折叠」。
  tree = await remountWith(st(acct('真空号', {
    credits: { remain: 0, used: 16000, amount: 16000 },
    usage: { usedToday: 0, day: '2026-11-27' },
  })), 'zero-usage');
  {
    if (!textOf(tree).includes('1 个空号')) {
      console.log('FAIL: 余额 0、今天真没花的号应该折进空号组');
      console.log('FAIL_ZERO_USAGE_NOT_COLLAPSED');
      process.exit(1);
    }
    console.log('  usedToday=0 且余额 0 → 折进空号组  OK');
  }

  // ⑤ 空号里「拿不到签到数据」的号，不许替它写「状态 未知」。
  //
  // 空号的折叠行原来只有一个 alreadyClaimed 判断，checkin 为 null 时落到
  // 「状态 未知」——「未知」读着像出了故障，实际是这个号压根没有签到活动。
  // 三分支与主列表那一列同口径：无活动 / 已签 +N / 状态 X。
  tree = await remountWith(st(acct('没有签到活动的号', {
    credits: { remain: 0, used: 16000, amount: 16000 },
    usage: { usedToday: 0, day: '2026-11-27' },
    checkin: null,
  })), 'no-checkin');
  {
    let t = textOf(tree);
    if (!t.includes('1 个空号')) {
      console.log('FAIL: 没有签到活动的号（余额 0、今天没花）应折进空号组');
      console.log('FAIL_NO_CHECKIN_NOT_COLLAPSED');
      process.exit(1);
    }
    // 空号组默认是折叠的 —— 要看到里面那一行，得先点开。
    const toggle = find(tree, (n) => n.props && typeof n.props.onClick === 'function'
      && (n.children || []).some((c) => typeof c === 'string' && c.includes('个空号')));
    if (!toggle) {
      console.log('FAIL: 找不到空号组的展开按钮');
      console.log('FAIL_NO_CHECKIN_NO_TOGGLE');
      process.exit(1);
    }
    toggle.props.onClick({ preventDefault() {} });
    for (let k = 0; k < 4; k++) {
      dirty = false;
      effects.length = 0;
      tree = render({ type: Card, props: {} }, 'root');
      for (const fn of effects) fn();
      await new Promise((r) => setTimeout(r, 10));
    }
    t = textOf(tree);
    if (!t.includes('无活动')) {
      console.log('FAIL: checkin 为 null 时应写「无活动」，实际：' + t.slice(0, 400));
      console.log('FAIL_NO_CHECKIN_TEXT');
      process.exit(1);
    }
    if (t.includes('状态 未知')) {
      console.log('FAIL: 没有签到活动不等于「状态未知」，那是两件事');
      console.log('FAIL_NO_CHECKIN_UNKNOWN');
      process.exit(1);
    }
    console.log('  空号且无签到活动 → 写「无活动」  OK');
  }

  // ⑥ 「同款」必须有指代对象 —— 它指的是「跟上一行一样」。
  //
  // 2026-12-11 实测揪出的错位：分组按 accs 原始顺序算，渲染按显示顺序排
  // （选中的号置顶），于是被选中的号占着组内首行的位置却排在最后，
  // 第一行就写成「同款 4000」—— 上面根本没有可比的那一行。
  // 修法：分组放排序之后，按最终显示顺序定首行。
  //
  // 这条断言直接钉**顺序关系**，不是钉某一句文案：
  // 三行同款福利，被选中那个号置顶后必须自己当汇总行，第一行不许是「同款」。
  // fixture 里被选中的号故意放在 accs **最后**一位 —— 只有这样才能暴露
  // 「按 accs 顺序分组」与「按显示顺序渲染」不一致；放在第一位两者恰好重合，
  // 断言会假绿（实测过一次）。
  tree = await remountWith(st(acct('甲号', {
    studentCampaigns: [{ title: '学生认证领积分', amount: 4000, alreadyClaimed: false, claimable: false }],
  }), [
    acct('乙号', { studentCampaigns: [{ title: '学生认证领积分', amount: 4000, alreadyClaimed: false, claimable: false }] }),
    acct('被选中的号', {
      selected: true,
      studentCampaigns: [{ title: '学生认证领积分', amount: 4000, alreadyClaimed: false, claimable: false }],
    }),
  ]), 'same-line-order');
  {
    const t = textOf(tree);
    const stu = t.split(' | ').map((x) => x.trim()).filter((x) => x.indexOf('学生福利') === 0 || x.indexOf('同款') === 0 || /个号.*未领/.test(x));
    if (stu.length < 2) {
      console.log('FAIL: 三行同款福利应至少出现两条学生福利文案，实际：' + JSON.stringify(stu));
      console.log('FAIL_SAME_ORDER_MISSING');
      process.exit(1);
    }
    if (stu[0].indexOf('同款') === 0) {
      console.log('FAIL: 第一行学生福利文案不该是「同款」—— 它上面没有可比的那一行。实际顺序：' + JSON.stringify(stu));
      console.log('FAIL_SAME_ORDER_LEAD');
      process.exit(1);
    }
    if (!/个号.*未领|未领共/.test(stu[0])) {
      console.log('FAIL: 第一行应是汇总行（「…等 N 个号 未领」或「N 笔未领共」），实际：' + stu[0]);
      console.log('FAIL_SAME_ORDER_FIRST_NOT_SUMMARY');
      process.exit(1);
    }
    console.log('  「同款」前面一定有汇总行（选中号置顶也不乱）  OK');
  }

  // ⑦ 空号组折叠时，里面没领的学生福利必须说出来。
  //
  // 实测：4 个空号每个挂着 4000 学生福利未领（合计 16000），折叠行只说
  // 「4 个空号（尾号5859、尾号3506 等）」——「空号」二字读着像这些号没东西可拿。
  // 余额空 ≠ 没东西领，这 16000 是能动手的。
  tree = await remountWith(st(acct('有余额的号', {
    credits: { remain: 8000, used: 8000, amount: 16000 },
    studentCampaigns: [{ title: '别的福利', amount: 100, alreadyClaimed: true, claimable: false }],
  }), [
    acct('空号甲', {
      credits: { remain: 0, used: 16000, amount: 16000 },
      usage: { usedToday: 0, day: '2026-11-27' },
      studentCampaigns: [{ title: '学生认证领积分', amount: 4000, alreadyClaimed: false, claimable: false }],
    }),
    acct('空号乙', {
      credits: { remain: 0, used: 16000, amount: 16000 },
      usage: { usedToday: 0, day: '2026-11-27' },
      studentCampaigns: [{ title: '学生认证领积分', amount: 4000, alreadyClaimed: false, claimable: false }],
    }),
  ]), 'folded-stu-sum');
  {
    const t = textOf(tree);
    const btn = t.split(' | ').map((x) => x.trim()).find((x) => x.indexOf('个空号') >= 0) || '';
    if (!btn) {
      console.log('FAIL: 应有空号折叠行，实际：' + t.slice(0, 300));
      console.log('FAIL_FOLDED_STU_NO_ROW');
      process.exit(1);
    }
    if (!btn.includes('学生福利还有 8000 未领')) {
      console.log('FAIL: 折叠行应写出里面未领的学生福利合计 8000，实际：「' + btn + '」');
      console.log('FAIL_FOLDED_STU_SUM');
      process.exit(1);
    }
    console.log('  空号组折叠 → 带出未领学生福利合计  OK');
  }

  // 对照：全员学生福利都领齐时，折叠行不许凭空冒出这句。
  tree = await remountWith(st(acct('有余额的号', {
    credits: { remain: 8000, used: 8000, amount: 16000 },
    studentCampaigns: [{ title: '别的福利', amount: 100, alreadyClaimed: true, claimable: false }],
  }), [
    acct('空号甲', {
      credits: { remain: 0, used: 16000, amount: 16000 },
      usage: { usedToday: 0, day: '2026-11-27' },
      studentCampaigns: [{ title: '学生认证领积分', amount: 4000, alreadyClaimed: true, claimable: false }],
    }),
  ]), 'folded-stu-none');
  {
    const t = textOf(tree);
    const btn = t.split(' | ').map((x) => x.trim()).find((x) => x.indexOf('个空号') >= 0) || '';
    if (btn.includes('学生福利还有')) {
      console.log('FAIL: 都领齐时不该写「学生福利还有 N 未领」，实际：「' + btn + '」');
      console.log('FAIL_FOLDED_STU_PHANTOM');
      process.exit(1);
    }
    console.log('  空号组都领齐 → 不多写一句  OK');
  }

  // ⑧ 学生福利**真能领**的号不许折进空号组。
  //
  // `isEmptyAcc` 的注释写着「它还有要人处理的动作」，原来的判据只认签到，
  // 学生福利没算进去。当时真机上那些空号的 claimable 都是 false（认证没做），
  // 所以没出事；但只要哪天做了认证变成 true，一个「现在去点就能拿 4000」的号
  // 就会躲进折叠行，得先展开才看得见。
  //
  // 同时钉住另一半：claimable=false 的「未领」**照旧折叠** —— 那些本来就去不了
  // （要本人过认证），把它们全留在主列表等于把折叠这个功能废掉。
  tree = await remountWith(st(acct('有余额的号', {
    credits: { remain: 8000, used: 8000, amount: 16000 },
    studentCampaigns: [{ title: '别的福利', amount: 100, alreadyClaimed: true, claimable: false }],
  }), [
    acct('能领的号', {
      credits: { remain: 0, used: 16000, amount: 16000 },
      usage: { usedToday: 0, day: '2026-11-27' },
      studentCampaigns: [{ title: '学生认证领积分', amount: 4000, alreadyClaimed: false, claimable: true }],
    }),
  ]), 'empty-but-claimable');
  {
    const t = textOf(tree);
    if (t.includes('个空号')) {
      console.log('FAIL: 学生福利 claimable=true 的号不该折进空号组（它还有能动手的事）');
      console.log('FAIL_EMPTY_CLAIMABLE_FOLDED');
      process.exit(1);
    }
    if (!t.includes('可领')) {
      console.log('FAIL: 能领的号留在主列表时，文案里应出现「可领」，实际：' + t.slice(0, 400));
      console.log('FAIL_EMPTY_CLAIMABLE_TEXT');
      process.exit(1);
    }
    console.log('  空号但学生福利能领 → 留在主列表  OK');
  }

  // 对照：claimable=false 的未领照旧折叠。
  tree = await remountWith(st(acct('有余额的号', {
    credits: { remain: 8000, used: 8000, amount: 16000 },
    studentCampaigns: [{ title: '别的福利', amount: 100, alreadyClaimed: true, claimable: false }],
  }), [
    acct('领不了的号', {
      credits: { remain: 0, used: 16000, amount: 16000 },
      usage: { usedToday: 0, day: '2026-11-27' },
      studentCampaigns: [{ title: '学生认证领积分', amount: 4000, alreadyClaimed: false, claimable: false }],
    }),
  ]), 'empty-unclaimable');
  {
    if (!textOf(tree).includes('1 个空号')) {
      console.log('FAIL: claimable=false 的未领号照旧该折叠（否则折叠功能等于废掉）');
      console.log('FAIL_EMPTY_UNCLAIMABLE_NOT_FOLDED');
      process.exit(1);
    }
    console.log('  空号但学生福利领不了 → 照旧折叠  OK');
  }

  // ⑨ 状态文件里那批旧文案（「回退 -100」）也要在渲染时修掉。
  //
  // 后端已改成 fmtAbs，新记录是对的；但 quotaHistory 是从状态文件读的，
  // 已经落盘的那几十条 text 不会自己变。真机上直到这次修完，卡片上还在写
  // 「已用量回退 -100」——「回退」和负号互相抵消。
  //
  // 修的是**格式错误**，不是事实：去掉「回退/降了/减少/少了」后面多余的负号，
  // 说的还是同一件事。别的 kind、别的字段一个字都不动。
  //
  // 注意：quotaNote 用的是**选中号那一条**的 quotaHistory（不是顶层），
  // 所以 fixture 必须挂在 accounts[0] 上 —— 挂顶层的话这段根本不会渲染，
  // 断言会假绿（第一次就踩了这个）。
  {
    const withQuota = Object.assign({}, status, {
      accounts: status.accounts.map((a, i) => i === 0 ? Object.assign({}, a, {
        // selected 必须给：quotaNote 取的是「选中号」那一条的 quotaHistory
        // （lib/client.js:3418），没有 selected 就退回顶层 data，那段根本不渲染。
        selected: true,
        quotaHistory: [
          { kind: 'reset', text: '已用量回退 -100（周期重置或被回收）', at: Date.now() - 60000 },
          { kind: 'spend', text: '余额一次降了 1519.54（大额消耗）', at: Date.now() - 120000 },
        ],
      }) : a),
      quotaEvents: [],
    });
    tree = await remountWith(withQuota, 'old-quota-text');
    const t = textOf(tree);
    if (t.includes('回退 -100')) {
      console.log('FAIL: 旧文案「回退 -100」应在渲染时去掉负号');
      console.log('FAIL_OLD_QUOTA_NEG');
      process.exit(1);
    }
    if (!t.includes('已用量回退 100')) {
      console.log('FAIL: 应改写成「已用量回退 100」，实际：' + t.slice(0, 400));
      console.log('FAIL_OLD_QUOTA_FIX');
      process.exit(1);
    }
    // 不许把正确的数字也改坏：1519.54 本来就没有负号。
    if (!t.includes('余额一次降了 1519.54')) {
      console.log('FAIL: 本来正确的文案被改坏了');
      console.log('FAIL_OLD_QUOTA_OVERREACH');
      process.exit(1);
    }
    console.log('  旧文案「回退 -100」→ 渲染时改写成「回退 100」  OK');
  }

  tree = await remountWith(null, 'restore-stu');
}

}  // end of !LIVE_STATUS block

// 展开「本机用量账本」
const head = find(tree, (n) => n.props && typeof n.props.onClick === 'function' && n.children.some((c) => typeof c === 'string' && c.includes('本机用量账本')));
if (!head) { console.log('FAIL: ledger head not found'); process.exit(1); }
head.props.onClick({ preventDefault() {} });
tree = await settle('ledger-open');
console.log('--- 账本展开后 ---');
const ledgerLines = textOf(tree).split(' | ').filter((x) => x.trim());
for (const l of ledgerLines) if (/账本|积分：|今天 \d+ 次/.test(l)) console.log('  ' + l);

// 账本不能只打印 —— 展开后必须真的把 fixture 里的五个数画出来。
// 这一段是全卡片最容易改坏的地方（多来源求和），只打印等于没守。
if (!process.env.LIVE_STATUS) {
  const j = ledgerLines.join(' | ');
  for (const [what, pat] of [
    ['今天请求次数（60 次）', /今天\s*60\s*次/],
    ['未命中输入（900.0k）', /未命中输入\s*900\.0k/],
    ['缓存命中（3.00M）', /缓存命中\s*3\.00M/],
    ['输出（60.0k）', /输出\s*60\.0k/],
    // 不用裸 /命中率 75%/：那会匹配「缓存命中率 75%」，标签被改也照样过。
    ['命中率（75%，且不带「缓存」前缀）', /(?<!缓存)命中率\s*75%/],
  ]) {
    if (!pat.test(j)) {
      console.log('FAIL: 账本展开后缺「' + what + '」（正则 ' + pat.source + '）');
      process.exit(1);
    }
  }
  console.log('  账本五个数 → 都在  OK');
}
console.log('OK');
