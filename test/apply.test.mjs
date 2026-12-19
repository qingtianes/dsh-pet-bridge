/**
 * 插件加载自测：用假的 cordis ctx 跑一遍 apply()，
 * 验证它不抛错、路由注册了、工具注册了、inject 声明对了。
 *
 * 目的：在**不重启真 DSH** 的前提下，提前发现"装上去会不会挂"。
 * 跑法：node test/apply.test.mjs
 */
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

// 用临时目录做 binding/log，别碰真实配置
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'apply-test-'))

const mod = await import('../lib/index.js')

console.log('\n=== 1. 模块导出 ===')
ok(typeof mod.name === 'string' && mod.name === 'dsh-pet-bridge', `name=${mod.name}`)
ok(mod.inject === undefined || Array.isArray(mod.inject), 'inject 可选（本插件用 ctx.inject 内部声明）')
ok(typeof mod.apply === 'function', 'apply 是函数')

console.log('\n=== 2. 用假 ctx 跑 apply（不抛错即通过）===')
const routes = []
const tools = []
const effects = []
const logs = []
const handlers = {}

const fakeCtx = {
  // 假的 webServer：只收路由
  get(name) {
    if (name === 'webServer') {
      return {
        register(spec) {
          routes.push(spec)
          return () => {}
        },
      }
    }
    if (name === 'tools') {
      return {
        register(def) {
          tools.push(def)
        },
      }
    }
    return null
  },
  logger: {
    info: (m) => logs.push(m),
    warn: (m) => logs.push(m),
    error: (m) => logs.push(m),
    debug: () => {},
  },
  // 假 inject：按依赖名分发，模拟「服务已就绪」
  inject(deps, fn) {
    if (!Array.isArray(deps)) return
    const scoped = {
      effect: (f) => {
        const d = f()
        if (typeof d === 'function') effects.push(d)
      },
    }
    if (deps.includes('webServer')) {
      scoped.webServer = {
        register(spec) {
          routes.push(spec)
          return () => {}
        },
      }
    }
    if (deps.includes('agents')) {
      scoped.agents = {
        list: () => [],
        followup: async () => ({ ok: true }),
      }
    }
    fn(scoped)
  },
  effect(fn) {
    const d = fn()
    if (typeof d === 'function') effects.push(d)
  },
  on(event, handler) {
    handlers[event] = handler
  },
}

let threw = null
try {
  mod.apply(fakeCtx, {
    enabled: true,
    injectRule: true,
    scope: 'session',
    sessionIds: ['test-session'],
    dispatch: true,
    petUrl: 'http://127.0.0.1:9999/dsh-pet-7340',
    logPath: join(dir, 'bridge.log'),
    bindingPath: join(dir, 'binding.json'),
    petTokenFile: '',
    pairingRequired: true,
  })
} catch (e) {
  threw = e
}
ok(threw === null, 'apply 不抛错', threw ? String(threw.message) : '')

console.log('\n=== 3. 注册结果 ===')
ok(routes.length > 0, `注册了 ${routes.length} 条路由`)
ok(
  routes.some((r) => typeof r.path === 'string' && r.path.includes('/pet-bridge')),
  '路由前缀是 /pet-bridge',
)
ok(tools.length === 7, `注册了 ${tools.length} 个工具（应为 7）`)
const names = tools.map((t) => t.name).sort().join(',')
ok(names === 'pet_action,pet_go,pet_hug,pet_move,pet_say,pet_screenshot,pet_where', `工具名：${names}`)
for (const t of tools) {
  const o = t.output || {}
  ok(!!o.schema && typeof o.render === 'function', `${t.name} 有 output.schema + render`)
}
ok(typeof handlers['agent/pre-step'] === 'function', '挂上了 agent/pre-step（注入规则用）')

console.log('\n=== 4. 规则注入去重（省上下文寿命） ===')
const preStep = handlers['agent/pre-step']
const makeAgent = (events, nodes) => ({
  sessionId: 'test-session',
  session: {
    surface: { nodes },
    snapshotEvents: () => events,
  },
})
const runStep = async (agent) =>
  preStep({ agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))

// 第 1 轮：无历史规则 → 正常注入 1 条
const first = await runStep(makeAgent([], []))
ok(first.messages.length === 1, `第 1 轮注入 1 条（实际 ${first.messages.length}）`)
const ruleText = first.messages[0].content[0].text
const ruleMsg = (seq, text) => ({
  type: 'user/message',
  seq,
  data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'pet-bridge', form: 'snapshot' } },
})

// 第 2 轮：相同规则仍在活跃 surface → 跳过不重复追加
const second = await runStep(makeAgent([ruleMsg(1, ruleText)], [1]))
ok(second.messages.length === 0, `第 2 轮同规则仍在 surface → 跳过（实际 ${second.messages.length}）`)

// 第 3 轮：压缩后旧 seq 不再位于 surface → 自动补注 1 条
const third = await runStep(makeAgent([ruleMsg(1, ruleText)], [2]))
ok(third.messages.length === 1, `压缩移除后自动补注 1 条（实际 ${third.messages.length}）`)

// 第 4 轮：最新一条活跃规则正文不同（即使更早有同正文）→ 重新注入
const fourth = await runStep(makeAgent([ruleMsg(1, ruleText), ruleMsg(2, '旧版规则')], [1, 2]))
ok(fourth.messages.length === 1, `最新活跃规则不同 → 重新注入 1 条（实际 ${fourth.messages.length}）`)

// 第 5 轮：老版本/桩 session 没有 surface 或 snapshotEvents → 安全回落仍注入
const fifth = await runStep({ sessionId: 'test-session', session: {} })
ok(fifth.messages.length === 1, `无 surface/snapshotEvents → 回落注入 1 条（实际 ${fifth.messages.length}）`)

ok(mod.hasActiveBridgeRule(makeAgent([ruleMsg(1, ruleText)], [1]), ruleText) === true, 'hasActiveBridgeRule 命中返回 true')
ok(mod.hasActiveBridgeRule(makeAgent([ruleMsg(1, ruleText)], [1]), '其他正文') === false, 'hasActiveBridgeRule 不一致返回 false')

console.log('\n=== 5. 清理（调 disposer 不应抛错）===')
let cleanupErr = null
try {
  for (const d of effects) await d()
} catch (e) {
  cleanupErr = e
}
ok(cleanupErr === null, 'dispose 不抛错', cleanupErr ? String(cleanupErr.message) : '')

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exitCode = fail === 0 ? 0 : 1
