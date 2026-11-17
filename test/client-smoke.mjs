/**
 * 不依赖 DSH / 浏览器 / react-dom 的 client 半 smoke：node test/client-smoke.mjs
 *
 * 做四件事：
 *  1) 静态检查：lib/client.js 顶层没有 import / export（classic script 硬要求）
 *  2) 用 stub window.__ModuleLoader__ 执行整个文件，拿到 factory → exports（apply / inject / 组件）
 *  3) 假 ctx.slots 跑 apply()，断言两个槽的 name/key 正确
 *  4) 迷你 hook 运行时（只实现 useState/useEffect/useMemo/useRef + createElement）
 *     真跑组件：载入 → 勾选 → 保存，并用 stub fetch 断言请求都是 **相对路径**
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLIENT_PATH = join(HERE, '..', 'lib', 'client.js')

let failures = 0
const check = (name, cond, extra) => {
  if (cond) {
    console.log(`  PASS  ${name}`)
  } else {
    failures += 1
    console.log(`  FAIL  ${name}${extra === undefined ? '' : ' → ' + JSON.stringify(extra)}`)
  }
}
const section = (title) => console.log(`\n[${title}]`)

// ── 1) 静态检查 ─────────────────────────────────────────────────────────────
section('1 static: classic script')
const source = readFileSync(CLIENT_PATH, 'utf8')
const badLines = source.split('\n').filter((line) => /^\s*(import|export)\s/.test(line))
check('顶层没有 import/export 语句', badLines.length === 0, badLines)
check('以 window.__ModuleLoader__.load 开头', /window\.__ModuleLoader__\.load\(\{/.test(source))
check('id 是 dsh-pet-bridge', /id:\s*'dsh-pet-bridge'/.test(source))
check('只 require("react")', (source.match(/require\(/g) || []).length === 1 && /require\('react'\)/.test(source))
check('样式标记 data-plugin-css="dsh-pet-bridge/config"', source.includes('data-plugin-css'))

// ── 2) stub window/document + 执行文件拿到 factory ───────────────────────────
section('2 factory: stub window.__ModuleLoader__')
const headChildren = []
const fakeDocument = {
  head: {
    appendChild(el) {
      headChildren.push(el)
      return el
    },
  },
  createElement(tag) {
    return {
      tag,
      attrs: {},
      textContent: '',
      setAttribute(key, value) {
        this.attrs[key] = value
      },
    }
  },
  querySelector(selector) {
    const m = /^style\[data-plugin-css="(.+)"\]$/.exec(selector)
    if (!m) return null
    return headChildren.find((el) => el.tag === 'style' && el.attrs['data-plugin-css'] === m[1]) || null
  },
}

// ── 迷你 hook 运行时（够跑我们这个组件）─────────────────────────────────────
function createHarness() {
  const hooks = []
  const queued = []
  let cursor = 0
  let dirty = false

  const sameDeps = (a, b) => {
    if (a === undefined || b === undefined) return false
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) if (!Object.is(a[i], b[i])) return false
    return true
  }

  const React = {
    createElement(type, props, ...children) {
      const p = Object.assign({}, props || {})
      if (children.length > 0) p.children = children.length === 1 ? children[0] : children
      return { type, props: p }
    },
    useState(initial) {
      const i = cursor++
      if (hooks[i] === undefined) {
        hooks[i] = { value: typeof initial === 'function' ? initial() : initial }
      }
      const slot = hooks[i]
      const set = (updater) => {
        const next = typeof updater === 'function' ? updater(slot.value) : updater
        if (!Object.is(next, slot.value)) {
          slot.value = next
          dirty = true
        }
      }
      return [slot.value, set]
    },
    useMemo(factory, deps) {
      const i = cursor++
      const slot = hooks[i]
      if (slot !== undefined && sameDeps(slot.deps, deps)) return slot.value
      const value = factory()
      hooks[i] = { deps, value }
      return value
    },
    useCallback(fn, deps) {
      return React.useMemo(() => fn, deps)
    },
    useRef(initial) {
      const i = cursor++
      if (hooks[i] === undefined) hooks[i] = { value: { current: initial } }
      return hooks[i].value
    },
    useEffect(fn, deps) {
      const i = cursor++
      const slot = hooks[i]
      if (slot !== undefined && sameDeps(slot.deps, deps)) return
      hooks[i] = { deps, cleanup: slot === undefined ? undefined : slot.cleanup }
      queued.push({ index: i, fn })
    },
  }

  const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

  async function renderUntilStable(element, maxPasses = 40) {
    let tree = null
    for (let pass = 0; pass < maxPasses; pass += 1) {
      cursor = 0
      dirty = false
      queued.length = 0
      tree = element.type(element.props)
      for (const eff of queued) {
        const slot = hooks[eff.index]
        if (slot && typeof slot.cleanup === 'function') slot.cleanup()
        const cleanup = eff.fn()
        if (slot) slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined
      }
      await flush()
      await flush()
      if (!dirty) break
    }
    return tree
  }

  function unmount() {
    for (const slot of hooks) {
      if (slot && typeof slot.cleanup === 'function') slot.cleanup()
    }
  }

  return { React, renderUntilStable, unmount }
}

const bootstrap = createHarness()

// ── stub fetch：记录所有调用，按路径返回 HTTP-API.md 里的形状 ────────────────
const fetchCalls = []
const FAKE_SESSIONS = [
  {
    id: '63279cec',
    fullId: '63279cec-876d-4f09-9915-49bfc3ef9ece',
    workspaceKey: '--C-Users-38947-.dsh-qqbot-workspace--',
    lastActive: new Date(Date.now() - 3 * 60000).toISOString(),
    titleHint: '',
  },
  {
    id: '07281970',
    fullId: '07281970-2d1d-4ebc-afde-93af89b1e890',
    workspaceKey: '--C-Users-38947-.dsh-qqbot-workspace--',
    lastActive: new Date(Date.now() - 5 * 3600000).toISOString(),
    titleHint: 'QQ 通道老会话',
  },
]
let fetchBehavior = 'ok'
const json = (body, status = 200) => Promise.resolve({
  ok: status >= 200 && status < 300,
  status,
  json: () => Promise.resolve(body),
})
function fakeFetch(url, options) {
  const method = (options && options.method) || 'GET'
  fetchCalls.push({ url, method, body: options && options.body })
  if (fetchBehavior === 'boom') return Promise.reject(new Error('network down'))
  if (url === '/pet-bridge/config' && method === 'GET') {
    return json({
      ok: true,
      exists: false,
      path: 'E:\\DHS\\dsh-pet-emotion\\binding.json',
      reason: 'missing',
      config: { scope: 'workspace', workspaceMatch: 'dsh-qqbot', sessionIds: [], updatedAt: '' },
    })
  }
  if (url.indexOf('/pet-bridge/sessions') === 0) {
    return json({ ok: true, sessions: FAKE_SESSIONS, total: 285, limit: 200, root: 'E:\\dsh-home\\sessions' })
  }
  if (url === '/pet-bridge/config' && method === 'POST') {
    const sent = JSON.parse(options.body)
    return json({
      ok: true,
      exists: true,
      path: 'E:\\DHS\\dsh-pet-emotion\\binding.json',
      reason: 'saved',
      config: {
        scope: sent.scope,
        workspaceMatch: sent.workspaceMatch,
        sessionIds: sent.sessionIds,
        updatedAt: '2026-11-07T06:30:00.000Z',
      },
    })
  }
  return json({ ok: false, reason: 'not-found', message: 'no route' }, 404)
}

// 树工具
function walk(node, visit) {
  if (node === null || node === undefined) return
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit)
    return
  }
  if (typeof node !== 'object') return
  visit(node)
  if (node.props !== undefined) walk(node.props.children, visit)
}
function find(node, predicate) {
  let hit = null
  walk(node, (el) => {
    if (hit === null && el.props !== undefined && predicate(el)) hit = el
  })
  return hit
}
function findAll(node, predicate) {
  const out = []
  walk(node, (el) => {
    if (el.props !== undefined && predicate(el)) out.push(el)
  })
  return out
}
function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object' && node.props !== undefined) return textOf(node.props.children)
  return ''
}

const captured = { spec: null }
globalThis.window = {
  __ModuleLoader__: {
    load(spec) {
      captured.spec = spec
    },
  },
}

const runScript = new Function('window', 'document', 'require', 'fetch', source)
runScript(globalThis.window, fakeDocument, () => bootstrap.React, fakeFetch)

check('文件执行后 __ModuleLoader__.load 被调用', captured.spec !== null)
check('spec.id === "dsh-pet-bridge"', captured.spec && captured.spec.id === 'dsh-pet-bridge')
check('spec.factory 是函数', captured.spec && typeof captured.spec.factory === 'function')

let mod
let factoryError = null
try {
  mod = captured.spec.factory(() => bootstrap.React)
} catch (err) {
  factoryError = err
}
check('factory 不抛错', factoryError === null, factoryError && String(factoryError.message))
check('exports.apply 是函数', typeof (mod && mod.apply) === 'function')
check('exports.inject 含 "slots"', Array.isArray(mod && mod.inject) && mod.inject.indexOf('slots') >= 0, mod && mod.inject)
check('导出的组件是 function', mod && mod.__internals && typeof mod.__internals.PetBridgeConfig === 'function')

// ── 3) apply()：两个 keyed 槽 ──────────────────────────────────────────────
section('3 slots: apply(ctx)')
const registrations = []
const fakeCtx = {
  slots: {
    inject(name, callback) {
      registrations.push({ injected: name })
      const r = callback()
      return r
    },
    register(options, component) {
      // 2026-11-15：settings.section 需要 id/order/label/children，一并记下来
      registrations.push({ name: options.name, key: options.key, id: options.id, order: options.order, label: options.label, children: options.children, component })
      return () => {}
    },
  },
}
mod.apply(fakeCtx)
const regs = registrations.filter((r) => r.component !== undefined)
// 2026-11-15：加了「更多 → 设置」整页入口，槽位从 2 个变 3 个
check('注册了 3 个槽位', regs.length === 3, regs.map((r) => r.name))
const sectReg = regs.find((r) => r.name === 'settings.section')
check('settings.section 存在（设置页入口）', sectReg !== undefined && sectReg.id === 'pet-bridge', sectReg && sectReg.id)
check('settings.section 有标签', sectReg !== undefined && typeof sectReg.label === 'function' && sectReg.label() === '桌宠桥', sectReg && typeof sectReg.label === 'function' ? sectReg.label() : '?')
const bundleReg = regs.find((r) => r.name === 'plugins.bundle.config')
const rowReg = regs.find((r) => r.name === 'plugins.row.config')
check('plugins.bundle.config key = 包名', bundleReg !== undefined && bundleReg.key === 'dsh-pet-bridge', bundleReg && bundleReg.key)
check('plugins.row.config key = 包名#rowId', rowReg !== undefined && rowReg.key === 'dsh-pet-bridge#dsh-pet-bridge', rowReg && rowReg.key)
check('两个槽复用同一个组件', bundleReg && rowReg && bundleReg.component === rowReg.component)

// ── 4) 迷你渲染：载入 → 勾选 → 保存 ─────────────────────────────────────────
section('4 render: loading → ready → pick → save')
// 每次挂载都用「自己的 React 实例」重新跑一遍 factory（组件闭包绑的是那一份 hooks），
// 否则多次挂载会共用 hooks 数组，测出来的是脏状态。
function makeMount() {
  const h4 = createHarness()
  const m = captured.spec.factory(() => h4.React)
  return { harness: h4, mod: m, Component: m.__internals.PetBridgeConfig }
}

const summaryBefore = fetchCalls.length
const mSummary = makeMount()
const summaryTree = await mSummary.harness.renderUntilStable(mSummary.harness.React.createElement(mSummary.Component, { view: 'summary' }))
check('view!=="page" 时返回 null（summary）', summaryTree === null, summaryTree)
check('summary 视图不发任何请求', fetchCalls.length === summaryBefore, fetchCalls.slice(summaryBefore).map((c) => c.url))
mSummary.harness.unmount()

const main = makeMount()
const Component = main.Component
const harness = main.harness

const beforeFetch = fetchCalls.length
const element = harness.React.createElement(Component, { view: 'page' })
const tree = await harness.renderUntilStable(element)

const state = find(tree, (el) => el.props['data-pb-state'] !== undefined)
check('根节点 data-pb-state = ready', state !== null && state.props['data-pb-state'] === 'ready', state && state.props['data-pb-state'])

const urls = fetchCalls.slice(beforeFetch).map((c) => c.url)
check('载入时并发请求了 config + sessions', urls.indexOf('/pet-bridge/config') >= 0 && urls.some((u) => u.indexOf('/pet-bridge/sessions?limit=') === 0), urls)
check('全部请求都是相对路径（无 http:// / 无端口）', fetchCalls.every((c) => c.url.indexOf('/pet-bridge/') === 0 && c.url.indexOf('://') < 0), fetchCalls.map((c) => c.url))

const styleTags = headChildren.filter((el) => el.tag === 'style' && el.attrs['data-plugin-css'] === 'dsh-pet-bridge/config')
check('样式只注入一次（二次挂载也不重复）', styleTags.length === 1, styleTags.length)

const rows = findAll(tree, (el) => el.props['data-pb-row'] !== undefined)
check('会话行渲染了 2 条', rows.length === 2, rows.length)
check('无标题会话显示 (无标题)', textOf(tree).includes('(无标题)'))
check('有标题会话显示 titleHint', textOf(tree).includes('QQ 通道老会话'))
check('显示相对时间', textOf(tree).includes('分钟前') && textOf(tree).includes('小时前'))
check('显示工作目录分组', textOf(tree).includes('--C-Users-38947-.dsh-qqbot-workspace--'))
check('显示宿主扫描总数 285', textOf(tree).includes('285'))

// 勾选第一个会话 → 应自动切到 session 模式
const checkbox = find(tree, (el) => el.props['data-pb-session'] === FAKE_SESSIONS[0].fullId)
check('找到第一个会话的 checkbox', checkbox !== null)
checkbox.props.onChange()
const tree2 = await harness.renderUntilStable(element)
const scopeRadio = find(tree2, (el) => el.props['data-pb-scope'] === 'session')
check('勾选后绑定方式自动切到 session', scopeRadio !== null && scopeRadio.props.checked === true)
const checkbox2 = find(tree2, (el) => el.props['data-pb-session'] === FAKE_SESSIONS[0].fullId)
check('勾选状态已生效（checked=true）', checkbox2 !== null && checkbox2.props.checked === true)
check('计数变成 已选 1', textOf(tree2).includes('已选 1'))

// 点保存 → POST /pet-bridge/config
const saveBtn = find(tree2, (el) => el.props['data-pb-action'] === 'save')
check('找到保存按钮', saveBtn !== null)
saveBtn.props.onClick()
const tree3 = await harness.renderUntilStable(element)
const posts = fetchCalls.filter((c) => c.method === 'POST')
check('发起了 1 次 POST /pet-bridge/config', posts.length === 1 && posts[0].url === '/pet-bridge/config', posts.map((p) => p.url))
const sentBody = posts.length === 1 ? JSON.parse(posts[0].body) : {}
check('POST body 只含 scope/workspaceMatch/sessionIds', Object.keys(sentBody).sort().join(',') === 'scope,sessionIds,workspaceMatch', Object.keys(sentBody))
check('POST body: scope=session + 选中的短 id', sentBody.scope === 'session' && Array.isArray(sentBody.sessionIds) && sentBody.sessionIds.join(',') === '63279cec', sentBody)
const statusEl = find(tree3, (el) => el.props['data-pb-status'] !== undefined)
check('保存成功提示含「已保存 · 绑定 1 个会话」', statusEl !== null && textOf(statusEl).includes('已保存 · 绑定 1 个会话'), statusEl && textOf(statusEl))
check('保存成功后显示 updatedAt', textOf(tree3).includes('2026-11-07 06:30:00'), textOf(tree3).slice(-160))

// 全选 / 反选 / 清空
const selectAllBtn = find(tree3, (el) => el.props['data-pb-action'] === 'select-all')
selectAllBtn.props.onClick()
const tree4 = await harness.renderUntilStable(element)
check('全选后 已选 2', textOf(tree4).includes('已选 2'), textOf(tree4).slice(0, 0))
const invertBtn = find(tree4, (el) => el.props['data-pb-action'] === 'invert')
invertBtn.props.onClick()
const tree5 = await harness.renderUntilStable(element)
check('反选后 已选 0', textOf(tree5).includes('已选 0'))
const clearBtn = find(tree5, (el) => el.props['data-pb-action'] === 'clear')
clearBtn.props.onClick()
await harness.renderUntilStable(element)

// 搜索过滤
const searchInput = find(tree5, (el) => el.props['data-pb-search'] !== undefined)
searchInput.props.onChange({ target: { value: '0728' } })
const tree6 = await harness.renderUntilStable(element)
check('搜索过滤后只剩 1 行', findAll(tree6, (el) => el.props['data-pb-row'] !== undefined).length === 1,
  findAll(tree6, (el) => el.props['data-pb-row'] !== undefined).length)
searchInput.props.onChange({ target: { value: 'zzz-no-match' } })
const tree7 = await harness.renderUntilStable(element)
check('无匹配时显示空态文案', textOf(tree7).includes('没有匹配'))

// ── 5) 错误态 ───────────────────────────────────────────────────────────────
section('5 error state')
fetchBehavior = 'boom'
const mErr = makeMount()
const errTree = await mErr.harness.renderUntilStable(mErr.harness.React.createElement(mErr.Component, { view: 'page' }))
const errState = find(errTree, (el) => el.props['data-pb-state'] !== undefined)
check('fetch 失败时 data-pb-state = error（不白屏）', errState !== null && errState.props['data-pb-state'] === 'error', errState && errState.props['data-pb-state'])
check('错误态显示失败原因', textOf(errTree).includes('读取失败'))
check('错误态有重试按钮', find(errTree, (el) => el.props['data-pb-action'] === 'retry') !== null)
mErr.harness.unmount()
fetchBehavior = 'ok'

// ── 6) 纯函数 ───────────────────────────────────────────────────────────────
section('6 pure helpers')
const { toConfig, relTime, isPicked, API, SESSION_LIMIT } = mod.__internals
check('API 前缀 = /pet-bridge', API === '/pet-bridge', API)
check('SESSION_LIMIT = 200', SESSION_LIMIT === 200, SESSION_LIMIT)
check('toConfig 纠正脏字段', JSON.stringify(toConfig({ scope: 'x', workspaceMatch: 3, sessionIds: [' a ', 'a', '', 'b'] })) ===
  JSON.stringify({ scope: 'workspace', workspaceMatch: 'dsh-qqbot', sessionIds: ['a', 'b'] }), toConfig({ scope: 'x', workspaceMatch: 3, sessionIds: [' a ', 'a', '', 'b'] }))
check('relTime 刚刚/分钟/小时/天', relTime(new Date().toISOString()) === '刚刚' &&
  relTime(new Date(Date.now() - 5 * 60000).toISOString()) === '5 分钟前' &&
  relTime(new Date(Date.now() - 5 * 3600000).toISOString()) === '5 小时前' &&
  relTime(new Date(Date.now() - 5 * 86400000).toISOString()) === '5 天前')
check('isPicked 认短 id / 完整 id / 前缀', isPicked(FAKE_SESSIONS[0], { '63279cec': true }) === true &&
  isPicked(FAKE_SESSIONS[0], { '63279cec-876d-4f09-9915-49bfc3ef9ece': true }) === true &&
  isPicked(FAKE_SESSIONS[0], { '07281970': true }) === false)

harness.unmount()

console.log(`\n${failures === 0 ? 'ALL PASS' : failures + ' FAILED'} — client 半 smoke 完成`)
if (failures !== 0) process.exitCode = 1