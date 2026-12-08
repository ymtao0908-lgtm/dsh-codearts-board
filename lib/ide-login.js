// 从码道 IDE（CodeArts Agent）的本地登录态里读 STS 凭据。
//
// 为什么放这里而不是调 Python：实测成本差 300 倍。
//   · 每次 spawn 一个 python 进程读一遍  ≈ 370 ms（python 启动占大头）
//   · 主密钥解一次、之后每次只读 SQLite + AES-GCM ≈ 1 ms
// 所以主密钥（DPAPI 解出来的 32 字节 AES key）在进程内缓存，之后几乎零成本。
//
// 凭据存放位置（来自 CodeArts2API 的 RECON §3.6，本机实测一致）：
//   %APPDATA%\codearts-agent\Local State
//     os_crypt.encrypted_key = base64("DPAPI" + CryptProtectData(AES-256 key))
//   %APPDATA%\codearts-agent\User\globalStorage\state.vscdb  (SQLite, ItemTable)
//     key   secret://{"extensionId":"huaweicloud.authentication","key":"HuaweiCloudSession"}
//     value {"type":"Buffer","data":[...]}  或 base64 字符串（两种写法都要认）
//   记录体 = "v10" + nonce(12) + AES-256-GCM(明文||tag)
//
// **只读**：state.vscdb 用 readOnly 打开，Local State 只读不写。
//
// **不自己续期**：refresh_token 是「单次使用 + 轮转」的（RECON §7 实测：
// IDE 与别的消费者同时持有时，一方消费掉另一方会拿到死 token STS5.1806，
// 结果是 IDE 掉登录）。续期交回给 IDE —— 它自己每约 1 小时续一次
// （safelyRenewTokenInterval=3600000），我们只读它续出来的结果。

import { execFileSync } from 'node:child_process'
import { createDecipheriv } from 'node:crypto'
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const SECRET_KEY =
  'secret://{"extensionId":"huaweicloud.authentication","key":"HuaweiCloudSession"}'

// 主密钥缓存：解一次就够，之后一直是它。
let masterKey = null
let masterKeyTried = false

// 会话缓存。TTL 与 CodeArts2API 的 LiveTTL 对齐（10 秒）：
// 太短会让每次请求都读一次 SQLite；太长会把 IDE 刚续出来的新凭据挡住。
const LIVE_TTL_MS = 10000
let liveCache = { session: null, at: 0 }

// 码道桌面端有**两代**数据布局，凭据存法完全不同，都要认：
//
//   旧版（codearts-agent，VS Code fork）：
//     %APPDATA%\codearts-agent\Local State
//     %APPDATA%\codearts-agent\User\globalStorage\state.vscdb   (SQLite ItemTable)
//     记录 = secret://{"extensionId":"huaweicloud.authentication",...}
//     值   = "v10" + nonce + AES-GCM(明文)   ← 密钥来自 Local State 的 DPAPI 条目
//
//   新版（codearts，Electron 自研壳，2026-11 起）：
//     %APPDATA%\codearts\Local State
//     %APPDATA%\codearts\secretStorage\<sha256(key)>.enc
//     文件 = base64("v10" + nonce + AES-GCM(明文))   ← 密钥同样来自 Local State
//     明文 = {"session":{accessKey,secretKey,securityToken,refreshToken,expiresAt,...}}
//
// 2026-11-18 实测：用户装的是新版（D:\华为云\CodeArts），旧版路径**一个字节都没动**，
// 而我原来只认旧版，于是「IDE 明明登录了却读不到凭据」。两代都扫一遍。
function ideLayouts() {
  const appData = process.env.APPDATA || ''
  if (!appData) return []
  return [
    {
      kind: 'legacy',
      dir: join(appData, 'codearts-agent'),
      state: join(appData, 'codearts-agent', 'User', 'globalStorage', 'state.vscdb'),
      localState: join(appData, 'codearts-agent', 'Local State'),
    },
    {
      kind: 'modern',
      dir: join(appData, 'codearts'),
      secretDir: join(appData, 'codearts', 'secretStorage'),
      localState: join(appData, 'codearts', 'Local State'),
    },
  ]
}

// 旧版路径（保留给解密与测试用）
function idePaths() {
  const appData = process.env.APPDATA || ''
  if (!appData) return null
  const dir = join(appData, 'codearts-agent')
  return {
    dir,
    state: join(dir, 'User', 'globalStorage', 'state.vscdb'),
    localState: join(dir, 'Local State'),
  }
}

// 找出当前该用哪一代布局。
//
// **新版优先，且看「哪边的凭据更新」**。2026-11-18 实测的坑：两代目录同时
// 存在，旧版 codearts-agent 里躺着 11-17 的过期凭据、新版 codearts 里是
// 刚登录的新凭据。先试旧版就会读到过期的，表现为「IDE 明明登录了却读到
// 昨天那条」。
//
// 判据用**文件修改时间**而不是解密结果：pickLayout 是同步函数（要被
// ideAvailable 之类同步调用），而旧版读 SQLite 需要 async。
// 取「两边最新的那个凭据文件」，谁新用谁 —— 用户刚登录过的那一代一定更新。
export function pickLayout() {
  const scored = []
  for (const L of ideLayouts()) {
    try {
      let mtime = 0
      if (L.kind === 'legacy') {
        if (!existsSync(L.state) || !existsSync(L.localState)) continue
        mtime = statSync(L.state).mtimeMs
      } else {
        if (!existsSync(L.localState) || !existsSync(L.secretDir)) continue
        const files = readdirSync(L.secretDir).filter((f) => f.endsWith('.enc'))
        if (files.length === 0) continue
        for (const f of files) {
          const m = statSync(join(L.secretDir, f)).mtimeMs
          if (m > mtime) mtime = m
        }
      }
      scored.push({ layout: L, mtime })
    } catch {
      // 这个布局读不了，看下一个
    }
  }
  if (scored.length === 0) return null
  scored.sort((a, b) => b.mtime - a.mtime)
  return scored[0].layout
}

export function ideAvailable() {
  return pickLayout() !== null
}

// DPAPI 解主密钥。只能借 PowerShell —— Windows 的 CryptUnprotectData 没有
// node 原生绑定，而自己写 ffi 不值得。
//
// 两代布局的 Local State 格式**完全一样**（都是 os_crypt.encrypted_key），
// 所以这里按传入的布局取路径，解密逻辑共用。
let masterKeyFor = '' // 主密钥对应哪个布局，换布局要重解
function loadMasterKey(layout) {
  if (masterKey && masterKeyFor === layout.kind) return masterKey
  if (masterKeyTried && masterKeyFor === layout.kind) return null
  masterKeyTried = true
  masterKeyFor = layout.kind
  try {
    const ls = JSON.parse(readFileSync(layout.localState, 'utf8'))
    const ekB64 = (ls && ls.os_crypt && ls.os_crypt.encrypted_key) || ''
    if (!ekB64) return null
    const ek = Buffer.from(ekB64, 'base64')
    if (!ek.subarray(0, 5).equals(Buffer.from('DPAPI'))) return null
    const payload = ek.subarray(5).toString('base64')
    const ps =
      "$ErrorActionPreference='Stop';" +
      'Add-Type -AssemblyName System.Security;' +
      `$b=[Convert]::FromBase64String('${payload}');` +
      '$p=[System.Security.Cryptography.ProtectedData]::Unprotect(' +
      '$b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);' +
      '[Convert]::ToBase64String($p)'
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true,
    })
    const key = Buffer.from(String(out).trim(), 'base64')
    if (key.length !== 32) return null
    masterKey = key
    return masterKey
  } catch {
    return null
  }
}

// node:sqlite 在 Node 20 里没有（22.5+ 才有）。没有就退回 null，
// 让上层用长期 AK/SK —— 不因为拿不到 IDE 凭据就让整张卡片废掉。
async function openDb(path) {
  try {
    const mod = await import('node:sqlite')
    const DatabaseSync = mod.DatabaseSync || (mod.default && mod.default.DatabaseSync)
    if (!DatabaseSync) return null
    return new DatabaseSync(path, { readOnly: true })
  } catch {
    return null
  }
}

function decryptRecord(blob, key) {
  const nonce = blob.subarray(3, 15)
  const ct = blob.subarray(15)
  if (ct.length < 16) return null
  const d = createDecipheriv('aes-256-gcm', key, nonce)
  d.setAuthTag(ct.subarray(ct.length - 16))
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()])
  return JSON.parse(plain.toString('utf8'))
}

// 读 IDE 的实时会话（带 10 秒缓存）。读不到返回 null，永不抛。
export async function readIdeSession(force = false) {
  const layout = pickLayout()
  if (!layout) return null
  const now = Date.now()
  if (!force && liveCache.session && now - liveCache.at < LIVE_TTL_MS) return liveCache.session

  const key = loadMasterKey(layout)
  if (!key) return null

  const session = layout.kind === 'modern' ? readModern(layout, key) : await readLegacy(layout, key)
  if (!session || !session.accessKey || !session.secretKey) return null

  liveCache = { session, at: now }
  return session
}

// 新版：secretStorage 目录下那个 .enc 文件。
//
// 文件名是 key 的 sha256（32 字节密钥的十六进制），我们不知道它算的是什么原串，
// 所以不按名字挑 —— 目录里通常只有一两个 .enc，全解一遍、取「能解出
// accessKey 的那一个」。解不出来的（别的用途的密钥）静默跳过。
function readModern(layout, key) {
  let files = []
  try {
    files = readdirSync(layout.secretDir).filter((f) => f.endsWith('.enc'))
  } catch {
    return null
  }
  // 按修改时间从新到旧：最新的那条才是当前登录态
  files.sort((a, b) => {
    try {
      const sa = readFileSync(join(layout.secretDir, a), 'utf8').length
      const sb = readFileSync(join(layout.secretDir, b), 'utf8').length
      return sb - sa
    } catch {
      return 0
    }
  })
  for (const f of files) {
    let blob = null
    try {
      const txt = readFileSync(join(layout.secretDir, f), 'utf8').trim()
      blob = Buffer.from(txt, 'base64')
    } catch {
      continue
    }
    if (!blob || blob.length < 20 || blob.subarray(0, 3).toString('utf8') !== 'v10') continue
    let obj = null
    try {
      obj = decryptRecord(blob, key)
    } catch {
      continue // 这条不是我们要的
    }
    // 新版明文是 { session: {...}, loginContext: {...} }
    const sess = obj && obj.session && typeof obj.session === 'object' ? obj.session : obj
    if (sess && sess.accessKey && sess.secretKey) {
      // 新版字段名与旧版不同：expiresAt 是毫秒数字、securityToken（大写 T）。
      // 统一成旧版读法能认的形状，上层不用分两套。
      if (sess.expiresAt && !sess.expires_at) {
        sess.expires_at = new Date(Number(sess.expiresAt)).toISOString()
      }
      if (!sess.securitytoken && sess.securityToken) {
        sess.securitytoken = sess.securityToken
      }
      return sess
    }
  }
  return null
}

// 旧版：SQLite 的 ItemTable 里那条 secret://...
async function readLegacy(layout, key) {
  const db = await openDb(layout.state)
  if (!db) return null
  let raw = null
  try {
    const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(SECRET_KEY)
    raw = row && row.value
  } catch {
    raw = null
  } finally {
    try {
      db.close()
    } catch {
      // 关闭失败不影响已读到的数据
    }
  }
  if (!raw) return null

  let blob = null
  if (typeof raw === 'string') {
    const t = raw.trimStart()
    if (t.startsWith('{')) {
      try {
        const obj = JSON.parse(raw)
        if (obj && obj.type === 'Buffer') {
          blob = Array.isArray(obj.data) ? Buffer.from(obj.data) : Buffer.from(String(obj.data), 'base64')
        }
      } catch {
        blob = null
      }
    } else {
      try {
        blob = Buffer.from(raw, 'base64')
      } catch {
        blob = null
      }
    }
  } else if (raw && typeof raw === 'object' && raw.length !== undefined) {
    blob = Buffer.from(raw)
  }
  if (!blob || blob.length < 20 || blob.subarray(0, 3).toString('utf8') !== 'v10') return null
  try {
    return decryptRecord(blob, key)
  } catch {
    return null
  }
}

export function invalidate() {
  liveCache = { session: null, at: 0 }
}

// 会话过期时间（epoch 毫秒）；拿不到返回 null。
export function sessionExpiry(session) {
  const v = (session && (session.expires_at || session.expiration)) || ''
  if (!v) return null
  const t = Date.parse(String(v))
  return Number.isFinite(t) ? t : null
}

// 把 IDE 会话转成插件的 credential 形状。不可用返回 null。
//
// 快过期的会话默认不返回（3 分钟余量）—— 一次签到的往返就要几秒，
// 拿一份 10 秒后过期的凭据去请求，很可能在服务端被拒。
export function ideCredential({ allowExpiring = false } = {}) {
  return readIdeSession().then((session) => {
    if (!session) return null
    const exp = sessionExpiry(session)
    if (exp !== null && !allowExpiring && exp - Date.now() < 3 * 60 * 1000) return null
    const acc = session.account || {}
    return {
      ak: String(session.accessKey).trim(),
      sk: String(session.secretKey).trim(),
      securityToken: String(session.securitytoken || '').trim(),
      source: 'ide-live',
      // 账号名：新版是顶层 userName，旧版在 account.label 里。两处都看。
      name: String(session.userName || acc.label || acc.id || '') || 'IDE 登录号',
      // 账号标识：用于「同一个号已经用长期 AK 配过」时的去重。
      //
      // 不能按 AK 去重 —— 同一个号的 STS 凭据（HSTA…）与长期 AK（HPUA…）
      // 是两个完全不同的字符串。2026-11-18 实测：用户先用 IDE 临时凭据让我
      // 读到一个号，随后又把同一个号的长期 AK 加进来，结果卡片上同一个号
      // 出现了两遍。按 userName / domainId 认人才对。
      accountId: String(session.userName || acc.label || acc.id || ''),
      userId: String(session.userId || ''),
      domainId: String(session.domainId || ''),
      expiresAt: exp,
      isTemporary: true,
    }
  })
}

export function maskAk(ak) {
  const s = String(ak || '')
  return s ? s.slice(0, 4) + '*'.repeat(Math.max(0, s.length - 4)) : ''
}

export const forTest = { idePaths, decryptRecord, SECRET_KEY, LIVE_TTL_MS }