/**
 * 桥的 HTTP 层自测：不起 DSH、不依赖 electron，直接用桩 deps 把 routes 挂到一个临时端口。
 *
 * 覆盖：
 *   1. /pet-bridge/pair 页面能打开、含配对码
 *   2. /pet-bridge/pair?json=1 返回结构化数据
 *   3. 配对开启时，/chat 不带码 → 401；带对码 → 通过
 *   4. /poke 同上
 *   5. /health 不需要码
 *   6. 配对码持久（同一 bindingPath 两次读到同一个）
 *   7. 重新生成后旧码失效
 *
 * 跑法：node test/routes.test.mjs
 */
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerPetBridgeRoutes, ROUTE_PREFIX } from '../lib/routes.js'
import { ensurePairingCode, pairingFilePath } from '../lib/pairing.js'

let pass = 0
let fail = 0
const ok = (cond, label, extra = '') => {
  if (cond) {
    pass += 1
    console.log(`  ✓ ${label}`)
  } else {
    fail += 1
    console.log(`  ✗ ${label} ${extra}`)
  }
}

/** 起一个只挂桥路由的临时服务 */
async function startBridge(deps) {
  const routes = []
  const webServer = {
    register(spec) {
      routes.push(spec)
      return () => {}
    },
  }
  registerPetBridgeRoutes(webServer, deps)
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    // 模拟宿主：按前缀匹配
    for (const r of routes) {
      const match = r.kind === 'exact' ? url.pathname === r.path : url.pathname.startsWith(r.path)
      if (match) {
        res.setHeader('access-control-allow-origin', '*')
        return r.handler(req, res)
      }
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, reason: 'not-found' }))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  return { server, port, base: `http://127.0.0.1:${port}${ROUTE_PREFIX}` }
}

const dir = mkdtempSync(join(tmpdir(), 'bridge-test-'))
const bindingPath = join(dir, 'binding.json')
const logs = []

const deps = {
  log: (l) => logs.push(l),
  bindingPath,
  injectUserText: async (text) => {
    // 桩：模拟注入成功
    return { ok: true, sessionId: 'session-test-0001', text }
  },
  pairingRequired: true,
}

const { server, base } = await startBridge(deps)
console.log(`\n临时桥地址：${base}\n`)

const get = async (path, headers) => {
  const res = await fetch(base + path, { headers })
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    /* html */
  }
  return { status: res.status, text, json }
}

const post = async (path, body, headers) => {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(headers || {}) },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    /* */
  }
  return { status: res.status, text, json }
}

console.log('=== 1. 配对页 ===')
const page = await get('/pair')
ok(page.status === 200, '页面返回 200')
ok(page.text.includes('配对码'), '页面里有「配对码」')
ok(page.text.includes(base), '页面里有桥地址')

console.log('\n=== 2. 配对 JSON ===')
const pj = await get('/pair?json=1')
ok(pj.status === 200 && pj.json.ok === true, 'JSON 返回 ok')
const code = pj.json.pairingCode
ok(typeof code === 'string' && code.length >= 16, `配对码长度 ${code?.length}`)
ok(pj.json.codeFile === pairingFilePath(bindingPath), 'codeFile 路径正确')

console.log('\n=== 3. 配对码持久 ===')
const again = await get('/pair?json=1')
ok(again.json.pairingCode === code, '两次读到同一个码')
ok(JSON.parse(readFileSync(pairingFilePath(bindingPath), 'utf8')).code === code, '落盘内容一致')

console.log('\n=== 4. /chat 鉴权 ===')
const noAuth = await post('/chat', { text: '你好' })
ok(noAuth.status === 401, `不带码 → 401（实际 ${noAuth.status}）`, JSON.stringify(noAuth.json))
ok(noAuth.json?.reason === 'pairing-required', '原因 pairing-required')
const badAuth = await post('/chat', { text: '你好' }, { authorization: 'Bearer wrong-code-1234567890' })
ok(badAuth.status === 401, '错码 → 401')
const goodAuth = await post('/chat', { text: '你好' }, { authorization: 'Bearer ' + code })
ok(goodAuth.status === 200 && goodAuth.json?.ok === true, `对码 → 200（实际 ${goodAuth.status}）`, JSON.stringify(goodAuth.json))
const headerAuth = await post('/chat', { text: '再来' }, { 'x-pet-bridge-token': code })
ok(headerAuth.status === 200 && headerAuth.json?.ok === true, '另一种头写法也能过')

console.log('\n=== 5. /poke 鉴权 ===')
const pokeNoAuth = await post('/poke', { count: 1 })
ok(pokeNoAuth.status === 401, '不带码 → 401')
const pokeOk = await post('/poke', { count: 1 }, { authorization: 'Bearer ' + code })
ok(pokeOk.status === 200 && pokeOk.json?.ok === true, '对码 → 200')

console.log('\n=== 6. /health 不需要码 ===')
const health = await get('/health')
ok(health.status === 200, `health 200（实际 ${health.status}）`)
ok(health.json?.name === 'dsh-pet-bridge', 'health name 正确')

console.log('\n=== 7. 重新生成 ===')
const regen = await get('/pair?json=1&regenerate=1')
ok(regen.json.pairingCode !== code, '换了新码')
const oldCodeTry = await post('/chat', { text: 'x' }, { authorization: 'Bearer ' + code })
ok(oldCodeTry.status === 401, '旧码已失效')
const newCodeTry = await post('/chat', { text: 'x' }, { authorization: 'Bearer ' + regen.json.pairingCode })
ok(newCodeTry.status === 200, '新码可用')

console.log('\n=== 8. 关掉配对则不校验 ===')
server.close()
const { server: s2, base: base2 } = await startBridge({ ...deps, pairingRequired: false })
const noGuard = await fetch(base2 + '/chat', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ text: 'hi' }),
})
ok(noGuard.status === 200, `pairingRequired=false 时 200（实际 ${noGuard.status}）`)
s2.close()

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exitCode = fail === 0 ? 0 : 1
