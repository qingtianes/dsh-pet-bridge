/**
 * dsh-pet-bridge · host 侧 HTTP 路由
 *
 * 注册方式与已装插件完全一致（证据见 HTTP-API.md）：
 *   ctx.webServer.register({ kind, path, handler })  —— dsh-host-webserver 的具名路由
 *   路由声明必须经 ctx.inject(['webServer'], ...) 取得服务句柄（cordis 访问守卫）
 *
 * 对外接口（前缀 /pet-bridge）：
 *   GET  /pet-bridge/sessions  → { ok, sessions: [{id, fullId, workspaceKey, lastActive, titleHint}], total, limit, root }
 *   GET  /pet-bridge/config    → { ok, exists, path, config: {scope, workspaceMatch, sessionIds, updatedAt} }
 *   POST /pet-bridge/config    → 同上（校验失败 400：{ ok:false, reason, message }）
 *   GET  /pet-bridge/health    → { ok, name, version, routes }
 */
import { applyBindingPatch, defaultBindingPath, readBinding, writeBinding } from './binding.js'
import { expectReply } from './pending-reply.js'
import { currentShortCode, newShortCode, shortCodeRemaining, exchangeShortCode, ensureSecret, checkSecret, SHORT_CODE_TTL_MS } from './short-code.js'
import { networkInterfaces } from 'node:os'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { discoverSessions } from './sessions.js'
import { petToken } from './pet-auth.js'

export const ROUTE_PREFIX = '/pet-bridge'
const SESSIONS_PATH = `${ROUTE_PREFIX}/sessions`
const CONFIG_PATH = `${ROUTE_PREFIX}/config`
const HEALTH_PATH = `${ROUTE_PREFIX}/health`
const CHAT_PATH = `${ROUTE_PREFIX}/chat`
/** 戳一下：桌宠端只报「戳了几下 + 播了哪段动画」，提示词是插件内置的 */
const POKE_PATH = `${ROUTE_PREFIX}/poke`
/** 配对页：显示配对码，让用户抄进桌宠 */
const PAIR_PATH = `${ROUTE_PREFIX}/pair`
/** 语音识别：把音频交给 DSH 自带的识别 */
const HEAR_PATH = `${ROUTE_PREFIX}/hear`
/** 桌宠渲染端报到：它真的能画了，可以开始推气泡 */
const READY_PATH = `${ROUTE_PREFIX}/ready`
/**
 * 桌宠上报自己的运行时令牌（配对即授权）。
 *
 * 为什么需要：桌宠的 token 是**每次启动随机生成**的（standalone-runtime.json），
 * 桥跑在另一台机器（NAS）上读不到那个文件 —— 跨机场景下桥手里的 token 永远过期，
 * 表现是「已连接 / 工具通道不通」，她的 pet_say 全部失败。
 *
 * 设计（2026-11-13 按主人要求）：**配对 = 授权**。
 *   · 未配对：桌宠什么都不发
 *   · 配对成功那一刻：桌宠把 token 一起交上来，两个通道同时通
 *   · 之后桌宠重启：token 变了 → 启动时若已有配对，再报一次（仍不算重新配对）
 * 鉴权用**长期配对密钥**（Bearer），所以只有真正配对过的桌宠能改这个令牌。
 */
const REGISTER_PATH = `${ROUTE_PREFIX}/register`
/**
 * 状态汇总：给插件配置页显示「桌宠在不在线 / 令牌通不通 / 绑了几个会话」。
 *
 * 为什么需要（2026-11-15 主人要求）：配置页原来只有表单，出问题只能靠猜。
 */
const STATUS_PATH = `${ROUTE_PREFIX}/status`
/**
 * 允许匿名通过 DSH 0.3.0+ 宿主路由鉴权的「桌宠客户端协议路径」。
 * 管理/隐私接口（/sessions、/config、/status 及未知子路径）一律返回 'required'，直接由 DSH 宿主登录态保护。
 * 下表路径放行后仍由各自的机制把关：
 *   - /pair: GET 限本机/内网，POST 校验一次性 6 位短码
 *   - /register: 始终校验长期配对密钥
 *   - /chat /poke /hear /ready: pairingRequired=true 时校验长期配对密钥
 *   - /health (及根 /pet-bridge): 无敏感信息的探活接口
 */
const PET_CLIENT_PATHS = new Set([
  ROUTE_PREFIX,
  HEALTH_PATH,
  PAIR_PATH,
  CHAT_PATH,
  POKE_PATH,
  HEAR_PATH,
  READY_PATH,
  REGISTER_PATH,
])

/** DSH 0.2.3+ / 0.3.0+ webServer.register 的同步鉴权策略选择器（旧版 DSH 会忽略该字段）。 */
export function bridgeAuthPolicy(request) {
  let rawPath = ''
  if (request && request.url) {
    if (typeof request.url === 'string') {
      try { rawPath = new URL(request.url, 'http://127.0.0.1').pathname } catch { return 'required' }
    } else if (typeof request.url.pathname === 'string') {
      rawPath = request.url.pathname
    }
  }
  const path = String(rawPath || '').replace(/\/+$/, '') || '/'
  return PET_CLIENT_PATHS.has(path) ? 'anonymous' : 'required'
}

/** 提取桌宠侧上报的长期配对密钥（支持 Bearer 头或 x-pet-bridge-token）。 */
function readBearerOrHeader(req) {
  const auth = String(req.headers.authorization || '')
  return auth.toLowerCase().startsWith('bearer ')
    ? auth.slice(7).trim()
    : String(req.headers['x-pet-bridge-token'] || '').trim()
}

/** pairingRequired=true 时强制校验长期配对密钥，失败直接写 401。 */
function requirePairing(req, res, deps) {
  if (deps.pairingRequired !== true) return true
  const secretPath = deps.secretPath || pairingFilePathOf(deps)
  if (!checkSecret(readBearerOrHeader(req), secretPath)) {
    sendJson(res, 401, {
      ok: false,
      reason: 'pairing-required',
      message: '配对码不对或没带。在浏览器打开 /pet-bridge/pair 抄配对码到桌宠里。',
    })
    return false
  }
  return true
}

/** 请求体上限：50~500 条会话 id 远小于此值 */
const MAX_BODY_BYTES = 12 * 1024 * 1024 // 图片 base64 可能几 MB（2026-11-12 支持对话框发图）

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(payload)
}

function isLoopbackHost(host) {
  const text = String(host || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/:\d+$/, '')
  return text === 'localhost' || text === '::1' || text.startsWith('127.')
}

/**
 * 调用方是不是「本机或内网」。
 *
 * 为什么限制：配对页会把 6 位配对码显示出来 —— 那是能换长期密钥的凭据。
 * 只允许本机和内网看，公网访问一律看不到，避免 DSH 暴露在公网时配对码被陌生人读走。
 * 内网用户照常打开；远程部署请在 DSH 所在的机器/内网里完成首次配对。
 */
/**
 * 取「真实客户端 IP」。
 *
 * 为什么不能只看 req.socket.remoteAddress（2026-11-15 主人指出的安全问题）：
 * 一旦 DSH 挂在反代（nginx / Caddy / 宝塔…）后面，反代与 DSH 同机，
 * remoteAddress 恒为 127.0.0.1 —— 于是任何外网访客都会被判成「本机」，
 * 配对码就直接漏出去了。必须优先看反代写进来的原始来源。
 *
 * 顺序：X-Forwarded-For 第一个 > X-Real-IP > Forwarded 的 for= > socket。
 * 这几个头客户端可以伪造，但伪造的方向只会是「更不像内网」，
 * 不会让公网访客被误判成内网（我们只认内网私段为真）。
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {string}
 */
function realClientIp(req) {
  const headers = (req && req.headers) || {}
  const xff = String(headers['x-forwarded-for'] || '').split(',')[0].trim()
  if (xff !== '') return xff
  const real = String(headers['x-real-ip'] || '').trim()
  if (real !== '') return real
  const fwd = String(headers['forwarded'] || '')
  const m = /for="?\[?([^;,"\]]+)/i.exec(fwd)
  if (m && m[1]) return m[1].trim()
  return String((req.socket && req.socket.remoteAddress) || '')
}

/**
 * 请求是不是来自「本机或内网」。
 *
 * 用于 /pair 的配对码展示：只有真正坐在 DSH 那台机器上（或同一局域网）
 * 的人才配看到码。走反代时靠 realClientIp() 还原真实来源。
 */
function isPrivateCaller(req) {
  const raw = realClientIp(req)
  // IPv4-mapped IPv6（::ffff:192.168.1.5）先拆出来
  const addr = raw.startsWith('::ffff:') ? raw.slice(7) : raw
  if (addr === '127.0.0.1' || addr === '::1') return true
  if (addr.startsWith('10.')) return true
  if (addr.startsWith('192.168.')) return true
  const m = /^172\.(\d+)\./.exec(addr)
  if (m) {
    const second = Number(m[1])
    if (second >= 16 && second <= 31) return true
  }
  return false
}

/**
 * 来源校验（最小 CSRF 防护）：无 Origin（curl / 桌面 IPC / 同源 GET）放行；
 * 有 Origin 时必须同 host，或两端都是本机地址。
 * 反代场景 host 头会被改写，可用 PET_BRIDGE_ALLOW_CROSS_ORIGIN=1 整体关闭。
 */
function trusted(req) {
  if (process.env.PET_BRIDGE_ALLOW_CROSS_ORIGIN === '1') return true
  const origin = req.headers.origin
  if (origin === undefined || origin === '') return true
  let originHost
  try {
    originHost = new URL(origin).host
  } catch {
    return false
  }
  if (originHost === req.headers.host) return true
  return isLoopbackHost(originHost) && isLoopbackHost(req.headers.host)
}

async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const buffer = chunk
    size += buffer.length
    if (size > maxBytes) {
      const err = new Error(`请求体超过 ${maxBytes} 字节`)
      err.code = 'BODY_TOO_LARGE'
      throw err
    }
    chunks.push(buffer)
  }
  if (size === 0) {
    const err = new Error('请求体为空')
    err.code = 'EMPTY_BODY'
    throw err
  }
  const text = Buffer.concat(chunks).toString('utf8')
  try {
    return JSON.parse(text)
  } catch {
    const err = new Error('请求体不是合法 JSON')
    err.code = 'BAD_JSON'
    throw err
  }
}

function handleSessions(req, res, url, deps) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { ok: false, reason: 'method-not-allowed', message: '只支持 GET' })
    return
  }
  const result = discoverSessions({
    root: deps.sessionsRoot,
    limit: url.searchParams.get('limit') ?? undefined,
    workspace: url.searchParams.get('workspace') ?? undefined,
    log: deps.log,
  })
  const status = result.ok ? 200 : 500
  const body = {
    ok: result.ok,
    sessions: result.sessions,
    total: result.total,
    limit: result.limit,
    root: result.root,
    ...(result.reason === undefined
      ? {}
      : { reason: result.reason, message: `扫描会话目录失败: ${result.root}` }),
  }
  if (req.method === 'HEAD') {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end()
    return
  }
  sendJson(res, status, body)
}

async function handleConfig(req, res, deps) {
  const read = readBinding({ path: deps.bindingPath, log: deps.log })

  if (req.method === 'GET' || req.method === 'HEAD') {
    const body = { ok: true, exists: read.exists, path: read.path, reason: read.reason, config: read.binding }
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end()
      return
    }
    sendJson(res, 200, body)
    return
  }

  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, reason: 'method-not-allowed', message: '只支持 GET / POST' })
    return
  }

  let body
  try {
    body = await readJsonBody(req)
  } catch (err) {
    const code = err && err.code
    if (code === 'BODY_TOO_LARGE') {
      sendJson(res, 413, { ok: false, reason: 'body-too-large', message: err.message })
    } else if (code === 'EMPTY_BODY') {
      sendJson(res, 400, { ok: false, reason: 'invalid-body', message: '请求体为空（至少给一个字段）' })
    } else {
      sendJson(res, 400, { ok: false, reason: 'invalid-body', message: `请求体不是合法 JSON: ${(err && err.message) || err}` })
    }
    return
  }

  const patch = applyBindingPatch(read.binding, body)
  if (!patch.ok) {
    deps.log(`config rejected: ${patch.reason} ${patch.message}`)
    sendJson(res, 400, { ok: false, reason: patch.reason, message: patch.message })
    return
  }

  const written = writeBinding(patch.binding, { path: deps.bindingPath, log: deps.log })
  if (!written.ok) {
    sendJson(res, 500, { ok: false, reason: written.reason, message: `写盘失败: ${written.error}` })
    return
  }
  deps.log(`config saved: scope=${written.binding.scope} match=${written.binding.workspaceMatch} sessions=${written.binding.sessionIds.length}`)
  sendJson(res, 200, { ok: true, exists: true, path: written.path, reason: 'saved', config: written.binding })
}

/**
 * POST /pet-bridge/chat  { text }
 *
 * 把一句用户输入**投进绑定的那个 DSH 会话**（走 agent.followup），而不是另开一套对话。
 * 这样她的记忆 / 人格 / 工具全都在同一个会话里；回复会经 session/event → 投递器 → 桌宠气泡 + 语音。
 *
 * 返回 { ok:true } 表示"已投递"，不是"已回复"——回复是异步从会话里出来的。
 */

/**
 * POST /pet-bridge/poke  { action, count }
 *
 * 桌宠被戳了。桌宠端只报「播了哪段点击动画 + 戳了几下」，
 * **提示词在这里内置** —— 这样所有用户的反应口径一致，不会因为她自由发挥跑偏。
 * 走的是同一个 injectUserText（和 /chat 一样投进绑定会话），所以有上下文。
 */

/**
 * GET /pet-bridge/pair        配对页（给人看：配对码 + 桥地址 + 怎么填）
 * GET /pet-bridge/pair?json=1 JSON（给桌宠自动读）
 * GET /pet-bridge/pair?regenerate=1 换一个新码
 *
 * 为什么要这一页：桌宠可能在另一台机器、桥可能在服务器上，甚至用域名访问 ——
 * 启动令牌那种"读本机文件"的办法在这种拓扑下拿不到。配对码是抄一次就行的共享密钥。
 */
/** 列出本机可被桌宠访问的地址（本机 + 各网卡），给配对页显示用 */
function localAddresses(port, prefix) {
  const out = [{ label: '桌宠在这台机器上', url: `http://127.0.0.1:${port}${prefix}` }]
  // 这些网卡对普通用户是噪音：APIPA 自动地址、虚拟机/Hyper-V 虚拟交换机、容器网桥
  const NOISE = /vEthernet|Default Switch|MyApps|VMware|VirtualBox|Hyper-V|Loopback|Bluetooth|WSL|Docker/i
  try {
    for (const [name, list] of Object.entries(networkInterfaces())) {
      if (NOISE.test(name)) continue
      for (const info of list || []) {
        if (info.family !== 'IPv4' || info.internal) continue
        // 169.254.x.x 是「没拿到 DHCP」时的自动地址，对用户没意义
        if (String(info.address).startsWith('169.254.')) continue
        // Tailscale 值得留（远程就靠它），标签说清楚
        const label = /tailscale/i.test(name)
          ? `桌宠不在同一网络时可用（${name}）`
          : `桌宠在同一局域网（${name}）`
        out.push({ label, url: `http://${info.address}:${port}${prefix}` })
      }
    }
  } catch {
    /* 拿不到网卡就只给本机 */
  }
  return out
}

/**
 * 配对：给"人"用的 6 位短码。
 *
 *   GET  /pet-bridge/pair            大字显示短码 + 可选地址（人看）
 *   GET  /pet-bridge/pair?json=1     结构化（桌宠自动发现用）
 *   GET  /pet-bridge/pair?refresh=1  刷新短码
 *   POST /pet-bridge/pair { code }   用短码换长期密钥（一次性，换完作废）
 */
/** 长期密钥落盘位置：和 binding.json 同目录的 secret.json */
function pairingFilePathOf(deps) {
  const bp = String(deps.bindingPath || '')
  const dir = bp ? bp.replace(/[\\/][^\\/]*$/, '') : '.'
  return dir + '/secret.json'
}

/**
 * POST /pet-bridge/register  { token }
 *
 * 桌宠上报自己的写接口令牌。鉴权：Authorization: Bearer <长期配对密钥>。
 * 落盘到 <binding 同目录>/pet-token.json —— 与 pet-auth.js 的读取位置一致，
 * 它按 mtime 刷新，所以桌宠重启换令牌后桥能立刻跟上，不用重启 DSH。
 */
async function handleRegister(req, res, deps) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, reason: 'method-not-allowed', message: '只支持 POST' })
    return
  }
  const secretPath = deps.secretPath || pairingFilePathOf(deps)
  // 与 handleChat 同一套凭据提取：Bearer 头或 x-pet-bridge-token
  if (!checkSecret(readBearerOrHeader(req), secretPath)) {
    deps.log('register: 密钥不符，拒绝')
    sendJson(res, 401, { ok: false, reason: 'unauthorized', message: '未配对：先完成配对再来上报' })
    return
  }
  let body
  try {
    body = await readJsonBody(req)
  } catch {
    sendJson(res, 400, { ok: false, reason: 'invalid-body', message: '请求体不是合法 JSON' })
    return
  }
  const token = typeof body.token === 'string' ? body.token.trim() : ''
  if (token === '') {
    sendJson(res, 400, { ok: false, reason: 'invalid-token', message: '没带 token' })
    return
  }
  const dir = dirname(String(deps.bindingPath || '.'))
  const file = deps.petTokenPath || join(dir, 'pet-token.json')
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, JSON.stringify({ token, updatedAt: new Date().toISOString() }, null, 2), 'utf8')
  } catch (err) {
    sendJson(res, 500, { ok: false, reason: 'write-failed', message: String((err && err.message) || err) })
    return
  }
  deps.log('register: 已接收桌宠令牌（配对即授权）')
  sendJson(res, 200, { ok: true })
}

async function handlePair(req, res, url, deps) {
  const secretPath = deps.secretPath || pairingFilePathOf(deps)

  if (req.method === 'POST') {
    let body
    try {
      body = await readJsonBody(req)
    } catch {
      sendJson(res, 400, { ok: false, reason: 'invalid-body', message: '请求体不是合法 JSON' })
      return
    }
    const r = exchangeShortCode(body && body.code, secretPath)
    if (r.ok) {
      deps.log('pair: 短码交换成功，已下发长期密钥')
      sendJson(res, 200, { ok: true, secret: r.secret })
      return
    }
    sendJson(res, 200, { ok: false, reason: r.reason, message: r.message })
    return
  }

  if (req.method !== 'GET') {
    sendJson(res, 405, { ok: false, reason: 'method-not-allowed', message: '只支持 GET / POST' })
    return
  }

  // 配对码只给本机/内网看（POST 交换不受此限：那边必须知道码才能换）
  if (!isPrivateCaller(req)) {
    if (url.searchParams.get('json') === '1') {
      sendJson(res, 403, {
        ok: false,
        reason: 'private-only',
        message: '配对码只能在 DSH 所在的本机或内网查看',
      })
      return
    }
    res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><meta charset="utf-8"><p style="font:16px system-ui;padding:40px">配对码只能在 DSH 所在的本机或内网查看。</p>')
    return
  }

  if (url.searchParams.get('refresh') === '1') newShortCode()
  const code = currentShortCode()
  const remainMs = shortCodeRemaining()
  const host = String(req.headers.host || '127.0.0.1:3080')
  const port = host.includes(':') ? host.split(':').pop() : '80'
  const addrs = localAddresses(port, ROUTE_PREFIX)

  if (url.searchParams.get('json') === '1') {
    sendJson(res, 200, {
      ok: true,
      shortCode: code,
      expiresInMs: remainMs,
      addresses: addrs,
      secretPath,
      hint: '把这个 6 位配对码抄进桌宠的「连接 DSH」',
    })
    return
  }

  const addrRows = addrs
    .map(
      (a, i) =>
        `<div class="addr"><div class="label">${a.label}</div><div class="val">${a.url}</div></div>`,
    )
    .join('')

  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>桌宠配对</title>
<style>
 body{margin:0;background:#15161a;color:#e8e8ee;font:15px/1.7 "Microsoft YaHei",system-ui,sans-serif}
 .wrap{max-width:680px;margin:36px auto;padding:0 20px}
 h1{font-size:19px;margin:0 0 4px}
 .sub{color:#8b93a4;font-size:13px;margin-bottom:22px}
 .card{background:#1d1f25;border:1px solid #2c2f38;border-radius:12px;padding:20px 22px;margin-bottom:16px}
 .bigcode{font-family:Consolas,monospace;font-size:56px;letter-spacing:10px;text-align:center;
          color:#9fd0ff;padding:14px 0 6px;user-select:all}
 .ttl{text-align:center;color:#8b93a4;font-size:13px}
 .label{color:#9aa3b4;font-size:12px;margin-bottom:2px}
 .val{font-family:Consolas,monospace;font-size:14px;background:#22262e;border:1px solid #3a4150;
      border-radius:6px;padding:8px 10px;word-break:break-all;user-select:all;margin-bottom:10px}
 ol{margin:6px 0 0 18px;padding:0;color:#b9bfcc;font-size:14px}
 a{color:#7fd4ff}
 .warn{color:#ffd479;font-size:13px;margin-top:10px}
</style></head><body><div class="wrap">
<h1>桌宠配对</h1>
<div class="sub">把这个 6 位配对码填进桌宠的「连接 DSH」就行。5 分钟内有效。</div>

<div class="card">
  <div class="bigcode">${code}</div>
  <div class="ttl">剩余 ${Math.ceil(remainMs / 1000)} 秒 · <a href="?refresh=1">换一个</a></div>
</div>

<div class="card">
  <div class="label">桌宠要填的地址（按你的情况选一个）</div>
  ${addrRows}
  <div class="warn">桌宠在<strong>别的网络</strong>、或你用域名访问这台机器 → 地址填你自己配的那个域名，
  例如 <code>https://你的域名${ROUTE_PREFIX}</code>。这一项桥猜不到，只能你填。</div>
</div>

<div class="card">
  <div class="label">怎么用</div>
  <ol>
    <li>打开桌宠 → 设置 →「连接 DSH」</li>
    <li>地址：抄上面选中的那个（本机用户桌宠已经预填好）</li>
    <li>配对码：抄上面那 6 个数字</li>
    <li>点「连接」→ 看到 ✓ 就好了</li>
  </ol>
</div>
</div></body></html>`

  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(html)
}


/**
 * POST /pet-bridge/hear  { audio: base64(wav), language? }
 *
 * 把桌宠录到的音频交给 **本机 DSH 已经开好的识别能力**（speechToText），拿回文字。
 * 这样桌宠不必再装一份引擎、下一份模型；本地用户本来就一直开着 DSH。
 *
 * 失败要给人话：告诉用户「去 DSH 开哪一项、等依赖装好」，而不是只回 unsupported。
 */
async function handleHear(req, res, deps) {
  if (!requirePairing(req, res, deps)) return
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, reason: 'method-not-allowed', message: '只支持 POST' })
    return
  }
  if (typeof deps.hear !== 'function') {
    sendJson(res, 200, { ok: false, reason: 'unsupported', message: '桥没拿到 DSH 的识别能力（版本不匹配）' })
    return
  }
  let body
  try {
    body = await readJsonBody(req)
  } catch {
    sendJson(res, 400, { ok: false, reason: 'invalid-body', message: '请求体不是合法 JSON' })
    return
  }
  const b64 = String((body && body.audio) || '')
  if (b64 === '') {
    sendJson(res, 200, { ok: false, reason: 'bad-request', message: '没有音频' })
    return
  }
  let audio
  try {
    audio = Buffer.from(b64, 'base64')
  } catch {
    sendJson(res, 200, { ok: false, reason: 'bad-request', message: '音频不是合法 base64' })
    return
  }
  const language = String((body && body.language) || '')
  const r = await deps.hear(audio, language)
  if (r && r.ok === true) {
    deps.log(`hear → ${String(r.text || '').slice(0, 30)}`)
    sendJson(res, 200, { ok: true, text: r.text })
    return
  }
  deps.log(`hear 失败: ${r && r.reason} ${r && r.message}`)
  sendJson(res, 200, {
    ok: false,
    reason: (r && r.reason) || 'generate-error',
    message: (r && r.message) || '识别失败',
  })
}

/**
 * POST /pet-bridge/ready
 *
 * 桌宠渲染端真的能画了才来报到。桥收到后才开始推气泡，
 * 并把"未就绪期间攒下的最后一条"补发出去。
 */
async function handleReady(req, res, deps) {
  if (!requirePairing(req, res, deps)) return
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, reason: 'method-not-allowed', message: '只支持 POST' })
    return
  }
  if (typeof deps.onPetReady !== 'function') {
    sendJson(res, 200, { ok: true, note: '宿主未接就绪能力' })
    return
  }
  const sent = deps.onPetReady()
  deps.log('pet ready → 开始推气泡' + (sent > 0 ? `，补发 ${sent} 条` : ''))
  sendJson(res, 200, { ok: true, redispatched: sent })
}

async function handlePoke(req, res, deps) {
  // 配对校验：桥可能暴露在局域网甚至公网域名上，没有这一步谁都能往你会话里塞话
  if (!requirePairing(req, res, deps)) return


  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, reason: 'method-not-allowed', message: '只支持 POST' })
    return
  }
  let body
  try {
    body = await readJsonBody(req)
  } catch {
    sendJson(res, 400, { ok: false, reason: 'invalid-body', message: '请求体不是合法 JSON' })
    return
  }
  if (typeof deps.injectUserText !== 'function') {
    sendJson(res, 200, { ok: false, reason: 'no-agent', message: '插件没提供注入能力（版本不匹配）' })
    return
  }
  // 不告诉她播了哪段动画、也不提"戳了几下"（说了她会纠结"为什么是三下"）。
  // 情绪走**独立的 mood 参数**回报 —— 这是标记方案的替代：不靠正文抠标记（会和工具抢、还会重复弹气泡），
  // 也不靠桌宠端猜语义。桌宠端拿到 mood 直接映射一段匹配动作。
  const text = [
    '（不是主人说的话）主人刚才连着戳了你好几下。',
    '',
    '现在请这样做：',
    '1. 用 pet_say 工具回一句，参数 bubble_only=true（只弹气泡、不换动作）',
    '2. 同时填 mood 参数 —— 必须从下面这几个词里**原样**选一个，不要自己造词、不要加修饰：',
    '   ' + '开心 / 害羞 / 生气 / 傲娇 / 痒 / 想笑 / 元气 / 热情 / 困 / 委屈 / 被吓到 / 得意 / 撒娇 / 馋 / 好奇 / 惊讶 / 无聊 / 感动 / 放松 / 尴尬',
    '3. 一句话，20 字以内，随便用一种情绪回应，每次都别太一样',
    '不要解释这是什么系统事件，也不要提工具名。',
  ].join('\n')
  try {
    // ⚠️ 不能干等：injectUserText 里的 agent.followup 会挂到她那一轮跑完才 resolve，
    // NAS 上就是 20~30 秒，桌宠端早超时了。这里最多等 1.5 秒：
    // 拿到 no-agent 之类就如实报，还在跑就当"已投递"立刻返回。
    const pending = deps.injectUserText(text) // poke 没有图片
    const r = await Promise.race([
      pending,
      new Promise((resolve) => setTimeout(() => resolve({ ok: true, queued: true }), 1500)),
    ])
    if (!r || r.ok !== true) {
      sendJson(res, 200, {
        ok: false,
        reason: (r && r.reason) || 'no-agent',
        message: (r && r.message) || '投递失败',
      })
      return
    }
    deps.log('poke injected → ' + (r.queued ? '已排队(未等到 turn 结束)' : 'session=' + String(r.sessionId || '?').slice(0, 12)))
    // 不等回复的调用也要还：投递完就释放，别一直握着写句柄
    if (typeof deps.releaseAgent === 'function') setTimeout(() => void deps.releaseAgent(), 800)
    sendJson(res, 200, { ok: true, sessionId: r.sessionId })
    return
  } catch (e) {
    sendJson(res, 200, { ok: false, reason: 'inject-failed', message: String((e && e.message) || e) })
  }
}

async function handleChat(req, res, deps) {
  // 配对校验：桥可能暴露在局域网甚至公网域名上，没有这一步谁都能往你会话里塞话
  if (!requirePairing(req, res, deps)) return


  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, reason: 'method-not-allowed', message: '只支持 POST' })
    return
  }
  let body
  try {
    body = await readJsonBody(req)
  } catch (e) {
    const code = String((e && e.code) || '')
    if (code === 'BODY_TOO_LARGE') {
      sendJson(res, 413, { ok: false, reason: 'body-too-large', message: '请求体太大' })
      return
    }
    sendJson(res, 400, { ok: false, reason: 'invalid-body', message: '请求体不是合法 JSON' })
    return
  }
  const rawText = String((body && body.text) || '').trim()
  // [PATCH] 图片支持：{ image: { mediaType, data(base64) } }；允许只发图不写字
  const rawImage =
    body && body.image && typeof body.image === 'object'
      ? { mediaType: String(body.image.mediaType || 'image/jpeg'), data: String(body.image.data || '') }
      : null
  const image = rawImage && rawImage.data ? rawImage : null
  const text = rawText !== '' ? rawText : image ? '（主人发来一张图片，没写字）' : ''
  if (!text) {
    sendJson(res, 200, { ok: false, reason: 'bad-request', message: 'text 为空' })
    return
  }
  if (text.length > 4000) {
    sendJson(res, 200, { ok: false, reason: 'bad-request', message: '太长了（上限 4000 字）' })
    return
  }
  if (typeof deps.injectUserText !== 'function') {
    sendJson(res, 200, { ok: false, reason: 'no-agent', message: '插件没提供注入能力（版本不匹配）' })
    return
  }
  // 是否等这一轮的回复（桌宠要正文；QQ 通道不需要）
  // handleChat 的签名里没有 url，自己解一下查询串
  const reqUrl = new URL(String(req.url || ''), 'http://localhost')
  const wantWait = (body && body.wait === true) || reqUrl.searchParams.get('wait') === '1'
  let pending = null
  if (wantWait) {
    // ⚠️ 必须在投递**之前**挂上，否则很快的回复会被错过
    const known = (deps.lastSessionId && deps.lastSessionId()) || ''
    pending = known ? expectReply(known, 180_000) : null
  }

  try {
    const r = await deps.injectUserText(text, image)
    if (!r || r.ok !== true) {
      sendJson(res, 200, {
        ok: false,
        reason: (r && r.reason) || 'no-agent',
        message: (r && r.message) || '投递失败',
      })
      return
    }
    deps.log(`chat injected → session=${String(r.sessionId || '?').slice(0, 12)} text=${text.slice(0, 30)}`)
    if (wantWait) {
      const waiter = pending || expectReply(r.sessionId, 180_000)
      const reply = await waiter
      if (reply === null) {
        sendJson(res, 200, {
          ok: false,
          reason: 'reply-timeout',
          message: '她这一轮没在时限内回话（可能还在跑）',
          sessionId: r.sessionId,
        })
        return
      }
      // 这一轮拿到回复了，把借来的会话立刻还回去（否则 QQBot 写不进来）
      if (typeof deps.releaseAgent === 'function') void deps.releaseAgent()
      deps.log(`chat reply → ${String(reply).slice(0, 30)}`)
      sendJson(res, 200, { ok: true, sessionId: r.sessionId, text: reply })
      return
    }
    sendJson(res, 200, { ok: true, sessionId: r.sessionId })
  } catch (e) {
    deps.log(`chat inject failed: ${String((e && e.message) || e)}`)
    sendJson(res, 200, { ok: false, reason: 'generate-error', message: String((e && e.message) || e) })
  }
}

/**
 * GET /pet-bridge/status —— 配置页顶部的状态卡片数据源。
 *
 * 一次返回四块，都是配置页需要的、原来只能靠 curl 才知道的：
 *   pet     桌宠在不在线（探 ${petBase}/pose，带令牌；顺带量延迟）
 *   token   桥→桌宠写接口的令牌通不通（用空 body 的 /broadcast 探，403=被拒）
 *   binding 当前绑定的是什么（scope / workspaceMatch / sessionIds）
 *   sessions 会话总数（不读标题，快）
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {object} deps
 */
async function handleStatus(req, res, deps) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { ok: false, reason: 'method-not-allowed', message: '只支持 GET' })
    return
  }

  const petBase = String(deps.petUrl || '').replace(/\/+$/, '')
  const token = petBase === '' ? '' : petToken()

  // ── 桌宠在线 + 延迟 ──
  let petOnline = false
  let petLatencyMs = null
  let petError = ''
  if (petBase === '') {
    petError = '没配桌宠地址'
  } else {
    const started = Date.now()
    try {
      const r = await fetch(petBase + '/pose?pet=main', {
        headers: token ? { 'x-dsh-pet-token': token } : {},
        signal: AbortSignal.timeout(2500),
      })
      petLatencyMs = Date.now() - started
      petOnline = r.ok
      if (!r.ok) petError = 'HTTP ' + r.status
    } catch (err) {
      petLatencyMs = Date.now() - started
      petError = String((err && err.message) || err)
    }
  }

  // ── 写接口令牌（与根路由同一套探法：403=被拒，200/400=通）──
  let tokenState = petBase === '' ? 'unknown' : 'unreachable'
  if (petBase !== '') {
    try {
      const probe = await fetch(petBase + '/broadcast?pet=main&surface=both', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { 'x-dsh-pet-token': token } : {}) },
        body: '{}',
        signal: AbortSignal.timeout(2500),
      })
      if (probe.status === 403) tokenState = 'rejected'
      else if (probe.ok || probe.status === 400) tokenState = 'ok'
    } catch {
      tokenState = 'unreachable'
    }
  }

  // ── 绑定信息 ──
  let binding = null
  try {
    binding = readBinding({ path: deps.bindingPath })
  } catch {
    binding = null
  }

  // ── 会话总数（不读标题，几十毫秒）──
  let sessionTotal = 0
  try {
    const found = discoverSessions({
      root: deps.sessionsRoot,
      projcachePath: deps.projcachePath,
      withTitles: false,
    })
    sessionTotal = found.total || 0
  } catch {
    sessionTotal = 0
  }

  sendJson(res, 200, {
    ok: true,
    pet: { url: petsUrlOf(deps), online: petOnline, latencyMs: petLatencyMs, error: petError },
    token: { status: tokenState, hasFile: deps.petTokenFile !== undefined ? String(deps.petTokenFile) !== '' : null },
    binding: {
      path: deps.bindingPath,
      exists: binding !== null,
      // scope/workspaceMatch 以**插件配置**为准（binding.json 只存勾选的 sessionIds）
      scope: deps.scope !== '' ? deps.scope : bindField(binding, 'scope'),
      workspaceMatch: deps.workspaceMatch !== '' ? deps.workspaceMatch : bindField(binding, 'workspaceMatch'),
      // 以插件配置为准；配置里没写才回落到 binding.json
      sessionIds: deps.sessionIds.length > 0 ? deps.sessionIds : bindIds(binding),
      updatedAt: bindField(binding, 'updatedAt') || '',
    },
    sessions: { total: sessionTotal },
    options: {
      enabled: deps.enabled !== false,
      pairingRequired: deps.pairingRequired === true,
      dispatch: deps.dispatch === true,
      injectRule: deps.injectRule !== false,
    },
  })
}

/** binding 字段取值：readBinding 可能直挂、也可能包在 .config 里 */
function bindField(binding, key) {
  if (binding === null || binding === undefined) return null
  if (binding[key] !== undefined && binding[key] !== null) return binding[key]
  const cfg = binding.config
  if (cfg && typeof cfg === 'object' && cfg[key] !== undefined) return cfg[key]
  return null
}

/** binding 的 sessionIds（无论哪种结构都给数组） */
function bindIds(binding) {
  const v = bindField(binding, 'sessionIds')
  return Array.isArray(v) ? v : []
}

/** deps.petUrl 原样回给界面（只做展示，不参与探测） */
function petsUrlOf(deps) {
  return String(deps.petUrl || '')
}

async function dispatch(req, res, deps, peer) {
  if (!trusted(req)) {
    deps.log(`route rejected (cross-origin): ${req.method} ${req.url}`)
    sendJson(res, 403, { ok: false, reason: 'forbidden', message: '拒绝跨站请求' })
    return
  }
  const url = new URL(String(req.url || '/'), 'http://127.0.0.1')
  const path = url.pathname.replace(/\/+$/, '') || '/'

  // ── 只读管理接口的准入兜底 ──
  //
  // DSH 0.3.0+ 上 /sessions /config /status 已声明 auth='required'，未登录请求在宿主层即被 401 拒绝，
  // 已登录的宿主 Peer（peer 非空）即便走公网域名也允许管理自己的桥；
  // 旧版 DSH 不传 peer 时，继续由 isPrivateCaller 兜底仅放行本机与内网。
  // /pair 的 GET（6 位短期配对码）仍始终限制为本机或内网查看。
  if (
    path === SESSIONS_PATH ||
    path === CONFIG_PATH ||
    path === STATUS_PATH
  ) {
    if (!peer && !isPrivateCaller(req)) {
      deps.log('只读接口拒绝公网来源: ' + req.method + ' ' + req.url + ' from ' + realClientIp(req))
      sendJson(res, 403, {
        ok: false,
        reason: 'private-only',
        message: '这个接口只能在 DSH 所在的本机或内网访问',
      })
      return
    }
  }
  if (path === PAIR_PATH && !isPrivateCaller(req) && req.method === 'GET') {
    deps.log('配对页拒绝公网来源: ' + req.method + ' ' + req.url + ' from ' + realClientIp(req))
    sendJson(res, 403, {
      ok: false,
      reason: 'private-only',
      message: '配对码只能在 DSH 所在的本机或内网查看',
    })
    return
  }
  if (path === SESSIONS_PATH) return handleSessions(req, res, url, deps)
  if (path === CONFIG_PATH) return handleConfig(req, res, deps)
  if (path === CHAT_PATH) return handleChat(req, res, deps)
  if (path === POKE_PATH) return handlePoke(req, res, deps)
  if (path === PAIR_PATH) return handlePair(req, res, url, deps)
  if (path === HEAR_PATH) return handleHear(req, res, deps)
  if (path === READY_PATH) return handleReady(req, res, deps)
  if (path === REGISTER_PATH) return handleRegister(req, res, deps)
  if (path === STATUS_PATH) return handleStatus(req, res, deps)
  if (path === HEALTH_PATH || path === ROUTE_PREFIX) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { ok: false, reason: 'method-not-allowed', message: '只支持 GET' })
      return
    }
    // 顺带自检「桥 → 桌宠写接口」的令牌：这是和"桥探得通"完全不同的另一套凭据。
    // 探测用 body 为空的 /broadcast —— 鉴权在参数校验之前，403 = 令牌被拒，
    // 200/400(text 为空) = 令牌有效，且不会改动桌面任何东西。
    let petTokenState = 'unknown'
    const petBase = String(deps.petUrl || '').replace(/\/+$/, '')
    if (petBase !== '') {
      try {
        const token = petToken()
        const probe = await fetch(petBase + '/broadcast?pet=main&surface=both', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(token ? { 'x-dsh-pet-token': token } : {}) },
          body: '{}',
          signal: AbortSignal.timeout(2500),
        })
        if (probe.status === 403) petTokenState = 'rejected'
        else if (probe.ok || probe.status === 400) petTokenState = 'ok'
      } catch {
        petTokenState = 'unreachable'
      }
    }
    sendJson(res, 200, {
      ok: true,
      name: 'dsh-pet-bridge',
      routes: [SESSIONS_PATH, CONFIG_PATH, CHAT_PATH, POKE_PATH, PAIR_PATH, HEAR_PATH, READY_PATH, REGISTER_PATH, STATUS_PATH, HEALTH_PATH],
      bindingPath: deps.bindingPath,
      petToken: petTokenState,
    })
    return
  }
  sendJson(res, 404, { ok: false, reason: 'not-found', message: `没有这条路由: ${path}` })
}

/**
 * 注册 /pet-bridge 前缀路由。
 *
 * @param {{register: Function}} webServer - ctx.webServer（dsh-host-webserver）
 * @param {{log?: Function, bindingPath?: string, sessionsRoot?: string, projcachePath?: string}} options
 * @returns {() => void} 注销函数（交给 scoped.effect，随插件 fiber 一起释放）
 */
export function registerPetBridgeRoutes(webServer, options = {}) {
  if (!webServer || typeof webServer.register !== 'function') {
    throw new TypeError('registerPetBridgeRoutes: webServer.register 不可用')
  }
  const log = typeof options.log === 'function' ? options.log : () => {}
  const deps = {
    log,
    bindingPath: options.bindingPath ? String(options.bindingPath) : defaultBindingPath(),
    sessionsRoot: options.sessionsRoot ? String(options.sessionsRoot) : undefined,
    projcachePath: options.projcachePath ? String(options.projcachePath) : undefined,
    // 聊天投递能力由 index.js 提供（把用户输入塞进绑定的会话）；没有就降级成 no-agent
    injectUserText: typeof options.injectUserText === 'function' ? options.injectUserText : undefined,
    // 借来的会话用完要还：不还会占住写句柄，别的通道（QQBot）就写不进来
    releaseAgent: typeof options.releaseAgent === 'function' ? options.releaseAgent : undefined,
    // 识别能力由 index.js 从 DSH 的 speechToText 取；没有就降级成 unsupported
    hear: typeof options.hear === 'function' ? options.hear : undefined,
    // 桌宠渲染端报到（/pet-bridge/ready）：记就绪 + 补发未就绪期间攒下的气泡
    onPetReady: typeof options.onPetReady === 'function' ? options.onPetReady : undefined,
    // 桌宠基础地址（health 里用它做「桥→桌宠写接口」的令牌自检）
    petUrl: options.petUrl ? String(options.petUrl) : '',
    // 是否要求配对码（桥暴露在局域网/公网时必须开）
    pairingRequired: options.pairingRequired === true,
    // 令牌文件路径（状态卡片里显示「用的是哪个文件」）与投递开关（只做展示）
    petTokenFile: options.petTokenFile ? String(options.petTokenFile) : '',
    dispatch: options.dispatch === true,
    // 插件配置里的绑定方式（binding.json 只存用户勾选的 sessionIds，scope 在 Config 里）
    enabled: options.enabled !== false,
    scope: options.scope ? String(options.scope) : '',
    workspaceMatch: options.workspaceMatch !== undefined ? String(options.workspaceMatch) : '',
    injectRule: options.injectRule !== false,
    // 插件配置里勾选的会话（binding.json 只存界面写入的结果，两者可能不一致）
    sessionIds: Array.isArray(options.sessionIds) ? options.sessionIds.map(String) : [],
  }
  const dispose = webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    auth: bridgeAuthPolicy,
    handler: (req, res, peer) => {
      dispatch(req, res, deps, peer).catch((err) => {
        const detail = String((err && err.message) || err)
        deps.log(`route error ${req.method} ${req.url}: ${detail}`)
        if (!res.destroyed && !res.writableEnded) {
          sendJson(res, 500, { ok: false, reason: 'internal-error', message: detail })
        }
      })
    },
  })
  log(`routes registered: GET ${SESSIONS_PATH} / GET|POST ${CONFIG_PATH} (binding=${deps.bindingPath})`)
  return typeof dispose === 'function' ? dispose : () => {}
}
