/**
 * 不依赖 DSH 的 smoke 自检：node test/smoke.mjs
 *
 * 覆盖：
 *  1) 会话发现：真扫 E:\dsh-home\sessions，打印前 3 条
 *  2) 绑定读写：临时文件上一次「写入 → 读回 → patch 校验 → 坏 JSON 回退」
 *  3) 真 binding.json 缺省行为（不写它，只读）
 *  4) 路由：用假 webServer 注册，再用 http.createServer 直接打两个接口（进程内，不碰 DSH 端口）
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  applyBindingPatch,
  defaultBindingPath,
  discoverSessions,
  effectiveBinding,
  readBinding,
  registerPetBridgeRoutes,
  shouldInject,
  writeBinding,
} from '../lib/index.js'

const out = []
const print = (line) => {
  out.push(line)
  console.log(line)
}

// ---- 1) 会话发现 ------------------------------------------------------------
const scan = discoverSessions({ limit: 50 })
print(`[sessions] ok=${scan.ok} root=${scan.root} total=${scan.total} skipped=${scan.skipped} limit=${scan.limit}`)
for (const s of scan.sessions.slice(0, 3)) {
  print(`  · id=${s.id} workspace=${s.workspaceKey} lastActive=${s.lastActive} title=${JSON.stringify(s.titleHint)} fullId=${s.fullId}`)
}
print(`  · 倒序校验: ${scan.sessions.every((s, i) => i === 0 || scan.sessions[i - 1].lastActive >= s.lastActive) ? 'PASS' : 'FAIL'}`)
print(`  · 形态校验: ${scan.sessions.every((s) => typeof s.id === 'string' && s.id.length <= 8 && typeof s.titleHint === 'string') ? 'PASS' : 'FAIL'}`)

// ---- 2) 绑定读写（临时目录，不动真文件）--------------------------------------
const dir = mkdtempSync(join(tmpdir(), 'pet-bridge-smoke-'))
const tmpBinding = join(dir, 'binding.json')
print(`[binding] tmp=${tmpBinding}`)

print(`  · 缺文件 → ${JSON.stringify(readBinding({ path: tmpBinding }))}`)

const patched = applyBindingPatch({ scope: 'workspace', workspaceMatch: 'dsh-qqbot', sessionIds: [], updatedAt: '' }, {
  scope: 'session',
  sessionIds: ['63279cec', ' 63279cec ', '', '07281970'],
})
print(`  · patch → ok=${patched.ok} binding=${JSON.stringify(patched.binding)}（去空白/去重）`)
const saved = writeBinding(patched.binding, { path: tmpBinding })
print(`  · 写盘 → ok=${saved.ok} path=${saved.path}`)
const back = readBinding({ path: tmpBinding })
print(`  · 读回 → ok=${back.ok} exists=${back.exists} reason=${back.reason} config=${JSON.stringify(back.binding)}`)
print(`  · 往返一致 → ${back.ok && back.binding.scope === 'session' && back.binding.sessionIds.join(',') === '63279cec,07281970' ? 'PASS' : 'FAIL'}`)
print(`  · 磁盘原文 → ${readFileSync(tmpBinding, 'utf8').replace(/\n/g, '')}`)

const badScope = applyBindingPatch(back.binding, { scope: 'global' })
print(`  · 非法 scope → ${JSON.stringify(badScope)}`)
const badIds = applyBindingPatch(back.binding, { sessionIds: 'abc' })
print(`  · 非法 sessionIds → ${JSON.stringify(badIds)}`)
const badField = applyBindingPatch(back.binding, { nope: 1 })
print(`  · 未知字段 → ${JSON.stringify(badField)}`)

writeFileSync(tmpBinding, '{ this is not json', 'utf8')
const broken = readBinding({ path: tmpBinding })
print(`  · 坏 JSON → ok=${broken.ok} exists=${broken.exists} reason=${broken.reason} 回退默认=${JSON.stringify(broken.binding)}`)

// ---- 3) 真 binding.json 的现状（只读，不写）-----------------------------------
const realPath = defaultBindingPath()
const real = readBinding({ path: realPath })
print(`[real] path=${realPath} exists=${real.exists} ok=${real.ok} reason=${real.reason} binding=${JSON.stringify(real.binding)}`)

// ---- 4) 路由（假 webServer + 进程内 HTTP）------------------------------------
const routes = new Map()
const fakeWebServer = {
  register(route) {
    if (routes.has(`${route.kind} ${route.path}`)) throw new Error(`duplicate ${route.path}`)
    routes.set(`${route.kind} ${route.path}`, route)
    return () => routes.delete(`${route.kind} ${route.path}`)
  },
}
const dispose = registerPetBridgeRoutes(fakeWebServer, { log: () => {}, bindingPath: tmpBinding })
print(`[routes] registered=${[...routes.keys()].join(' | ')}`)

const server = createServer((req, res) => {
  for (const route of routes.values()) {
    if (route.kind === 'prefix' && (req.url === route.path || req.url.startsWith(`${route.path}/`) || req.url.startsWith(`${route.path}?`))) {
      route.handler(req, res)
      return
    }
  }
  res.writeHead(404).end('no route')
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`
const call = async (path, init) => {
  const res = await fetch(`${base}${path}`, init)
  return { status: res.status, body: await res.json() }
}

const list = await call('/pet-bridge/sessions?limit=3')
print(`[http] GET /pet-bridge/sessions?limit=3 → ${list.status} ok=${list.body.ok} n=${list.body.sessions.length} total=${list.body.total}`)
print(`  · ${JSON.stringify(list.body.sessions[0] ?? null)}`)

const cfgGet = await call('/pet-bridge/config')
print(`[http] GET /pet-bridge/config → ${cfgGet.status} ${JSON.stringify(cfgGet.body)}`)

const cfgPost = await call('/pet-bridge/config', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ scope: 'workspace', workspaceMatch: 'dsh-qqbot', sessionIds: ['63279cec', '63279cec', '  ', '07281970'] }),
})
print(`[http] POST /pet-bridge/config → ${cfgPost.status} ${JSON.stringify(cfgPost.body)}`)

const cfgBad = await call('/pet-bridge/config', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ scope: 'nope' }),
})
print(`[http] POST /pet-bridge/config (非法 scope) → ${cfgBad.status} ${JSON.stringify(cfgBad.body)}`)

const notFound = await call('/pet-bridge/whatever')
print(`[http] GET /pet-bridge/whatever → ${notFound.status} ${JSON.stringify(notFound.body)}`)

const forbidden = await call('/pet-bridge/config', { headers: { origin: 'https://evil.example.com' } })
print(`[http] GET /pet-bridge/config (跨站 Origin) → ${forbidden.status} ${JSON.stringify(forbidden.body)}`)

// ---- 5) 注入判定：binding.json 优先，读不到回退 Config ------------------------
const agentQQ = { sessionId: '63279cec-876d-4f09-9915-49bfc3ef9ece', session: { header: { cwd: 'C:\\Users\\38947\\.dsh-qqbot-workspace' } } }
const agentOther = { sessionId: '485c2a98-d877-4cec-a88b-b250d9a30dba', session: { header: { cwd: 'E:\\DHS' } } }
const cfgOnly = { scope: 'workspace', workspaceMatch: 'dsh-qqbot', sessionIds: [] }

const bySession = join(dir, 'binding-session.json')
writeBinding({ scope: 'session', workspaceMatch: 'unused', sessionIds: ['63279cec'] }, { path: bySession })
const effSession = effectiveBinding(cfgOnly, { path: bySession })
print(`[inject] source=${effSession.source} scope=${effSession.scope} ids=${JSON.stringify(effSession.sessionIds)}`)
print(`  · QQ agent → ${shouldInject(agentQQ, effSession)}（期望 true）`)
print(`  · 别的 agent → ${shouldInject(agentOther, effSession)}（期望 false）`)

const byWorkspace = join(dir, 'binding-workspace.json')
writeBinding({ scope: 'workspace', workspaceMatch: 'dsh-qqbot', sessionIds: [] }, { path: byWorkspace })
const effWorkspace = effectiveBinding({ ...cfgOnly, workspaceMatch: 'E:\\DHS' }, { path: byWorkspace })
print(`[inject] source=${effWorkspace.source} scope=${effWorkspace.scope} match=${effWorkspace.workspaceMatch}（应压过 Config 的 E:\\DHS）`)
print(`  · QQ agent → ${shouldInject(agentQQ, effWorkspace)}（期望 true）`)
print(`  · 别的 agent → ${shouldInject(agentOther, effWorkspace)}（期望 false）`)

const fallback = effectiveBinding({ scope: 'workspace', workspaceMatch: 'dsh-qqbot', sessionIds: [] }, { path: join(dir, 'nope.json') })
print(`[inject] source=${fallback.source} scope=${fallback.scope} match=${fallback.workspaceMatch}（回退 Config）`)
print(`  · QQ agent → ${shouldInject(agentQQ, fallback)}（期望 true）`)

server.close()
dispose()
print(`[routes] disposed, remaining=${routes.size}`)

// ---- 6) apply() 装配：假 cordis ctx（on / inject / effect）----------------------
const handlers = new Map()
const registered = []
const fakeCtx = {
  on(event, fn) {
    handlers.set(event, fn)
  },
  inject(_deps, callback) {
    const scoped = {
      webServer: {
        register(route) {
          registered.push(`${route.kind} ${route.path}`)
          return () => {}
        },
      },
      effect(fn) {
        fn()
      },
    }
    callback(scoped)
  },
}
const logPath = join(dir, 'bridge.log')
const plugin = await import('../lib/index.js')
plugin.apply(fakeCtx, { logPath })
print(`[apply] ctx.inject(['webServer']) → 注册了 ${registered.join(' | ')}`)
print(`[apply] 监听的事件 = ${[...handlers.keys()].join(', ')}`)
const onPreStep = handlers.get('agent/pre-step')
const injected = await onPreStep({ agent: agentQQ, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
print(`[apply] pre-step(QQ agent, step1) → messages=${injected.messages.length} textLen=${injected.messages[0]?.content?.[0]?.text?.length ?? 0}（期望 1 条注入）`)
const skipped = await onPreStep({ agent: agentOther, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
print(`[apply] pre-step(别的 agent) → messages=${skipped.messages.length}（期望 0）`)
const step2 = await onPreStep({ agent: agentQQ, turn: 1, step: 2 }, async () => ({ kind: 'enter', messages: [] }))
print(`[apply] pre-step(step=2) → messages=${step2.messages.length}（期望 0）`)
print(`[apply] 日志前 4 行:`)
for (const line of readFileSync(logPath, 'utf8').trim().split('\n').slice(0, 4)) print(`    ${line}`)

rmSync(dir, { recursive: true, force: true })
print(`[done] smoke 完成，共 ${out.length} 行输出`)
