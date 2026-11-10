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
import { ensurePairingCode, checkPairing, pairingFilePath } from './pairing.js'
import { discoverSessions } from './sessions.js'

export const ROUTE_PREFIX = '/pet-bridge'
const SESSIONS_PATH = `${ROUTE_PREFIX}/sessions`
const CONFIG_PATH = `${ROUTE_PREFIX}/config`
const HEALTH_PATH = `${ROUTE_PREFIX}/health`
const CHAT_PATH = `${ROUTE_PREFIX}/chat`
/** 戳一下：桌宠端只报「戳了几下 + 播了哪段动画」，提示词是插件内置的 */
const POKE_PATH = `${ROUTE_PREFIX}/poke`
/** 配对页：显示配对码，让用户抄进桌宠 */
const PAIR_PATH = `${ROUTE_PREFIX}/pair`
/** 请求体上限：50~500 条会话 id 远小于此值 */
const MAX_BODY_BYTES = 64 * 1024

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
async function handlePair(req, res, url, deps) {
  if (req.method !== 'GET') {
    sendJson(res, 405, { ok: false, reason: 'method-not-allowed', message: '只支持 GET' })
    return
  }
  const regenerate = url.searchParams.get('regenerate') === '1'
  const code = ensurePairingCode(deps.bindingPath, { regenerate })
  const host = String(req.headers.host || '127.0.0.1:3080')
  const base = `http://${host}${ROUTE_PREFIX}`

  if (url.searchParams.get('json') === '1') {
    sendJson(res, 200, {
      ok: true,
      pairingCode: code,
      bridgeBase: base,
      chatUrl: base + '/chat',
      pokeUrl: base + '/poke',
      codeFile: pairingFilePath(deps.bindingPath),
      hint: '把这个配对码抄进桌宠的「桥连接」里；桥地址填 bridgeBase',
    })
    return
  }

  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>桌宠桥 · 配对</title>
<style>
 body{margin:0;background:#15161a;color:#e8e8ee;font:15px/1.7 "Microsoft YaHei",system-ui,sans-serif}
 .wrap{max-width:720px;margin:40px auto;padding:0 20px}
 h1{font-size:20px;margin:0 0 6px}
 .sub{color:#8b93a4;font-size:13px;margin-bottom:24px}
 .card{background:#1d1f25;border:1px solid #2c2f38;border-radius:10px;padding:18px 20px;margin-bottom:16px}
 .label{color:#9aa3b4;font-size:13px;margin-bottom:6px}
 .val{font-family:Consolas,monospace;font-size:15px;word-break:break-all;background:#22262e;border:1px solid #3a4150;border-radius:6px;padding:10px 12px;user-select:all}
 .code{font-size:19px;letter-spacing:.5px;color:#9fd0ff}
 ol{margin:8px 0 0 18px;padding:0;color:#b9bfcc;font-size:14px}
 li{margin:4px 0}
 a{color:#7fd4ff}
 .warn{color:#ffd479;font-size:13px;margin-top:10px}
</style></head><body><div class="wrap">
<h1>桌宠桥 · 配对</h1>
<div class="sub">把下面两样抄进桌宠的「桥连接」里，两边就通了。和网络拓扑无关（本机 / 局域网 / 域名都行）。</div>

<div class="card">
  <div class="label">① 桥地址（Base URL）</div>
  <div class="val">${base}</div>
</div>

<div class="card">
  <div class="label">② 配对码</div>
  <div class="val code">${code}</div>
  <div class="warn">这串相当于密码，别发到公开地方。要换一个就 <a href="?regenerate=1">点这里重新生成</a>（换完桌宠那边要重新填）。</div>
</div>

<div class="card">
  <div class="label">怎么用</div>
  <ol>
    <li>打开桌宠 → 设置 →「桥连接」</li>
    <li>桥地址填上面 ①，配对码填上面 ②</li>
    <li>保存，桌宠会在状态栏显示「已连上桥」</li>
  </ol>
  <div class="warn">桌宠连上之后，你在桌宠气泡里说的话会进到你绑定的那个 DSH 会话，回复也从那儿回来。</div>
</div>

</div></body></html>`

  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    // 这是本机页面，但可能被远程打开：不设 CORS，谁打开谁能看见码（有意为之：码要给人抄）
  })
  res.end(html)
}

async function handlePoke(req, res, deps) {
  // 配对校验：桥可能暴露在局域网甚至公网域名上，没有这一步谁都能往你会话里塞话
  if (deps.pairingRequired === true) {
    const code = ensurePairingCode(deps.bindingPath)
    if (!checkPairing(req, code)) {
      sendJson(res, 401, {
        ok: false,
        reason: 'pairing-required',
        message: '配对码不对或没带。在浏览器打开 /pet-bridge/pair 抄配对码到桌宠里。',
      })
      return
    }
  }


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
    '（不是主人说的话）主人刚才戳了你的身体一下。',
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
    const pending = deps.injectUserText(text)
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
    sendJson(res, 200, { ok: true, sessionId: r.sessionId })
    return
  } catch (e) {
    sendJson(res, 200, { ok: false, reason: 'inject-failed', message: String((e && e.message) || e) })
  }
}

async function handleChat(req, res, deps) {
  // 配对校验：桥可能暴露在局域网甚至公网域名上，没有这一步谁都能往你会话里塞话
  if (deps.pairingRequired === true) {
    const code = ensurePairingCode(deps.bindingPath)
    if (!checkPairing(req, code)) {
      sendJson(res, 401, {
        ok: false,
        reason: 'pairing-required',
        message: '配对码不对或没带。在浏览器打开 /pet-bridge/pair 抄配对码到桌宠里。',
      })
      return
    }
  }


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
  const text = String((body && body.text) || '').trim()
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
  try {
    const r = await deps.injectUserText(text)
    if (!r || r.ok !== true) {
      sendJson(res, 200, {
        ok: false,
        reason: (r && r.reason) || 'no-agent',
        message: (r && r.message) || '投递失败',
      })
      return
    }
    deps.log(`chat injected → session=${String(r.sessionId || '?').slice(0, 12)} text=${text.slice(0, 30)}`)
    sendJson(res, 200, { ok: true, sessionId: r.sessionId })
  } catch (e) {
    deps.log(`chat inject failed: ${String((e && e.message) || e)}`)
    sendJson(res, 200, { ok: false, reason: 'generate-error', message: String((e && e.message) || e) })
  }
}

async function dispatch(req, res, deps) {
  if (!trusted(req)) {
    deps.log(`route rejected (cross-origin): ${req.method} ${req.url}`)
    sendJson(res, 403, { ok: false, reason: 'forbidden', message: '拒绝跨站请求' })
    return
  }
  const url = new URL(String(req.url || '/'), 'http://127.0.0.1')
  const path = url.pathname.replace(/\/+$/, '') || '/'

  if (path === SESSIONS_PATH) return handleSessions(req, res, url, deps)
  if (path === CONFIG_PATH) return handleConfig(req, res, deps)
  if (path === CHAT_PATH) return handleChat(req, res, deps)
  if (path === POKE_PATH) return handlePoke(req, res, deps)
  if (path === PAIR_PATH) return handlePair(req, res, url, deps)
  if (path === HEALTH_PATH || path === ROUTE_PREFIX) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { ok: false, reason: 'method-not-allowed', message: '只支持 GET' })
      return
    }
    sendJson(res, 200, {
      ok: true,
      name: 'dsh-pet-bridge',
      routes: [SESSIONS_PATH, CONFIG_PATH, CHAT_PATH, POKE_PATH, PAIR_PATH, HEALTH_PATH],
      bindingPath: deps.bindingPath,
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
    // 是否要求配对码（桥暴露在局域网/公网时必须开）
    pairingRequired: options.pairingRequired === true,
  }
  const dispose = webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: (req, res) => {
      dispatch(req, res, deps).catch((err) => {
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
