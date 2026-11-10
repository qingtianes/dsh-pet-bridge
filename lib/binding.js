/**
 * dsh-pet-bridge · 绑定持久化
 *
 * 读写 binding.json（默认 E:\DHS\dsh-pet-emotion\binding.json）：
 *   { scope: 'workspace'|'session', workspaceMatch: string, sessionIds: string[], updatedAt: ISO }
 *
 * 约束：
 * - 只用 node:fs / node:path，零第三方依赖 ⇒ 不加载 DSH 也能直接 import 做 smoke
 * - 写入原子：先写同目录 .tmp-<pid>-<ts>，再 rename 覆盖目标（不会留下半个文件）
 * - 坏 JSON 不抛：回退默认值并回报 reason，由调用方决定是否写日志
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'

/** 默认落盘位置（与 watcher / 桌宠侧约定的共享文件） */
/**
 * 默认绑定文件路径：**跨平台**，优先落在 DSH 自己的家目录下。
 *   $PET_BRIDGE_BINDING_PATH（显式覆盖） > $DSH_HOME/pet-bridge/binding.json > ~/.dsh-pet-bridge/binding.json
 * 为什么不能写死 Windows 绝对路径：这个插件要装到 NAS（Linux）上跑，写死 E:\... 会直接写不进去。
 */
function computeDefaultBindingPath() {
  const fromEnv = String(process.env.PET_BRIDGE_BINDING_PATH || '').trim()
  if (fromEnv) return resolve(fromEnv)
  const home = String(process.env.DSH_HOME || '').trim()
  if (home) return join(home, 'pet-bridge', 'binding.json')
  return join(homedir(), '.dsh-pet-bridge', 'binding.json')
}

export const DEFAULT_BINDING_PATH = computeDefaultBindingPath()
/** scope 的合法取值 */
export const SCOPE_VALUES = Object.freeze(['workspace', 'session'])
export const MAX_SESSION_IDS = 500
export const MAX_ID_LENGTH = 128
export const MAX_WORKSPACE_MATCH = 200
/** 可经 POST /pet-bridge/config 修改的字段（白名单） */
export const EDITABLE_KEYS = Object.freeze(['scope', 'workspaceMatch', 'sessionIds'])

/** binding.json 路径：允许 PET_BRIDGE_BINDING_PATH 覆盖（测试/多环境用） */
export function defaultBindingPath() {
  const fromEnv = String(process.env.PET_BRIDGE_BINDING_PATH || '').trim()
  return fromEnv ? resolve(fromEnv) : DEFAULT_BINDING_PATH
}

/** 文件不存在 / 坏 JSON 时的默认绑定（与 Config schema 的默认值一致） */
export function defaultBinding() {
  return { scope: 'workspace', workspaceMatch: 'dsh-qqbot', sessionIds: [], updatedAt: '' }
}

export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 规整 sessionIds：去空白、丢空串、去重（保留首次出现顺序），并校验元素类型。
 * @returns {{ok: true, value: string[]} | {ok: false, reason: string, message: string}}
 */
export function normalizeSessionIds(list) {
  if (!Array.isArray(list)) {
    return { ok: false, reason: 'invalid-session-ids', message: 'sessionIds 必须是字符串数组' }
  }
  const out = []
  const seen = new Set()
  for (const raw of list) {
    if (typeof raw !== 'string') {
      return { ok: false, reason: 'invalid-session-ids', message: 'sessionIds 里只能放字符串' }
    }
    const id = raw.trim()
    if (id === '') continue
    if (id.length > MAX_ID_LENGTH) {
      return { ok: false, reason: 'invalid-session-ids', message: `sessionIds 单个 id 不能超过 ${MAX_ID_LENGTH} 字符` }
    }
    if (seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  if (out.length > MAX_SESSION_IDS) {
    return { ok: false, reason: 'invalid-session-ids', message: `sessionIds 最多 ${MAX_SESSION_IDS} 条（收到 ${out.length}）` }
  }
  return { ok: true, value: out }
}

/**
 * 把磁盘上的任意形状收敛成合法 binding（逐字段纠偏，不整体丢弃）。
 * @returns {{binding: object, repaired: string[]}}
 */
export function normalizeBinding(raw) {
  const binding = defaultBinding()
  const repaired = []
  if (!isPlainObject(raw)) return { binding, repaired: ['<root>'] }

  if (raw.scope === undefined) {
    /* 缺省即默认值，不算修复 */
  } else if (typeof raw.scope === 'string' && SCOPE_VALUES.includes(raw.scope)) {
    binding.scope = raw.scope
  } else {
    repaired.push('scope')
  }

  if (raw.workspaceMatch === undefined) {
    /* 默认值 */
  } else if (typeof raw.workspaceMatch === 'string' && raw.workspaceMatch.trim().length <= MAX_WORKSPACE_MATCH) {
    binding.workspaceMatch = raw.workspaceMatch.trim()
  } else {
    repaired.push('workspaceMatch')
  }

  if (raw.sessionIds === undefined) {
    /* 默认值 */
  } else {
    const ids = normalizeSessionIds(raw.sessionIds)
    if (ids.ok) binding.sessionIds = ids.value
    else repaired.push('sessionIds')
  }

  if (raw.updatedAt === undefined) {
    /* 默认值 */
  } else if (typeof raw.updatedAt === 'string') {
    binding.updatedAt = raw.updatedAt
  } else {
    repaired.push('updatedAt')
  }

  return { binding, repaired }
}

/**
 * 读 binding.json。
 *
 * 返回值里 `binding` **永远是合法形状**：
 *   - 文件不存在        → exists=false, ok=false, reason='missing'      （调用方回退 Config）
 *   - 坏 JSON           → exists=true,  ok=false, reason='bad-json'      （调用方回退 Config）
 *   - 字段脏但能纠偏     → exists=true,  ok=true,  reason='repaired'
 *   - 一切正常          → exists=true,  ok=true,  reason='ok'
 */
export function readBinding(options = {}) {
  const path = options.path ? resolve(String(options.path)) : defaultBindingPath()
  const log = typeof options.log === 'function' ? options.log : () => {}
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (err) {
    const code = (err && err.code) || 'UNKNOWN'
    if (code === 'ENOENT') {
      return { ok: false, exists: false, reason: 'missing', path, binding: defaultBinding(), repaired: [] }
    }
    log(`binding read failed (${path}): ${code} ${(err && err.message) || ''}`.trim())
    return { ok: false, exists: false, reason: 'read-error', path, binding: defaultBinding(), repaired: [] }
  }

  let raw
  try {
    raw = JSON.parse(text)
  } catch (err) {
    // 坏 JSON：不崩，回退默认值；调用方看到 reason 后写日志
    return {
      ok: false,
      exists: true,
      reason: 'bad-json',
      path,
      binding: defaultBinding(),
      repaired: [],
      error: String((err && err.message) || err),
    }
  }

  const { binding, repaired } = normalizeBinding(raw)
  if (repaired.length > 0) {
    log(`binding repaired (${path}): ${repaired.join(',')}`)
    return { ok: true, exists: true, reason: 'repaired', path, binding, repaired }
  }
  return { ok: true, exists: true, reason: 'ok', path, binding, repaired }
}

/**
 * 原子写 binding.json：.tmp → rename。
 * @returns {{ok: true, path: string, binding: object} | {ok: false, path: string, reason: string, error: string}}
 */
export function writeBinding(binding, options = {}) {
  const path = options.path ? resolve(String(options.path)) : defaultBindingPath()
  const log = typeof options.log === 'function' ? options.log : () => {}
  const { binding: clean } = normalizeBinding(binding)
  const payload = `${JSON.stringify(clean, null, 2)}\n`
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`

  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(tmp, payload, 'utf8')
    try {
      // Windows 上 rename 走 MoveFileEx(REPLACE_EXISTING)，可覆盖已存在文件
      renameSync(tmp, path)
    } catch (err) {
      // 只有「目标已存在」这一种情况才退一步删了再改名；
      // 其它错误（被占用 EPERM/EBUSY、权限 EACCES）绝不删原文件，直接上抛。
      if (err && err.code === 'EEXIST') {
        rmSync(path, { force: true })
        renameSync(tmp, path)
      } else {
        throw err
      }
    }
    return { ok: true, path, binding: clean }
  } catch (err) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* 临时文件清不掉不影响结果 */
    }
    const detail = String((err && err.message) || err)
    log(`binding write failed (${path}): ${detail}`)
    return { ok: false, path, reason: 'write-failed', error: detail }
  }
}

/**
 * 校验 POST /pet-bridge/config 的请求体，并与当前值合并（patch 语义：只改给了的字段）。
 * @returns {{ok: true, binding: object} | {ok: false, reason: string, message: string}}
 */
export function applyBindingPatch(current, patch) {
  if (!isPlainObject(patch)) {
    return { ok: false, reason: 'invalid-body', message: '请求体必须是 JSON 对象' }
  }
  for (const key of Object.keys(patch)) {
    if (!EDITABLE_KEYS.includes(key)) {
      return { ok: false, reason: 'unknown-field', message: `不支持的字段: ${key}（只接受 ${EDITABLE_KEYS.join(' / ')}）` }
    }
  }

  const next = { ...normalizeBinding(current).binding }

  if (patch.scope !== undefined) {
    if (typeof patch.scope !== 'string' || !SCOPE_VALUES.includes(patch.scope)) {
      return { ok: false, reason: 'invalid-scope', message: `scope 只能是 ${SCOPE_VALUES.join(' 或 ')}` }
    }
    next.scope = patch.scope
  }

  if (patch.workspaceMatch !== undefined) {
    if (typeof patch.workspaceMatch !== 'string') {
      return { ok: false, reason: 'invalid-workspace-match', message: 'workspaceMatch 必须是字符串' }
    }
    const match = patch.workspaceMatch.trim()
    if (match.length > MAX_WORKSPACE_MATCH) {
      return { ok: false, reason: 'invalid-workspace-match', message: `workspaceMatch 不能超过 ${MAX_WORKSPACE_MATCH} 字符` }
    }
    next.workspaceMatch = match
  }

  if (patch.sessionIds !== undefined) {
    const ids = normalizeSessionIds(patch.sessionIds)
    if (!ids.ok) return { ok: false, reason: ids.reason, message: ids.message }
    next.sessionIds = ids.value
  }

  next.updatedAt = new Date().toISOString()
  return { ok: true, binding: next }
}

/**
 * 注入判定用的「生效绑定」：binding.json 可读且能纠偏 → 用它；
 * 否则（不存在 / 坏 JSON / 读失败）回退到 Config schema 里的同名三项。
 * @returns {{source: string, scope: string, workspaceMatch: string, sessionIds: string[], updatedAt: string}}
 */
export function effectiveBinding(config, options = {}) {
  const read = readBinding(options)
  if (read.ok) {
    return {
      source: read.reason === 'repaired' ? 'binding.json(repaired)' : 'binding.json',
      scope: read.binding.scope,
      workspaceMatch: read.binding.workspaceMatch,
      sessionIds: read.binding.sessionIds,
      updatedAt: read.binding.updatedAt,
    }
  }
  const cfg = config && typeof config === 'object' ? config : {}
  const ids = normalizeSessionIds(Array.isArray(cfg.sessionIds) ? cfg.sessionIds : [])
  return {
    source: `config(${read.reason})`,
    scope: SCOPE_VALUES.includes(cfg.scope) ? cfg.scope : 'workspace',
    workspaceMatch: typeof cfg.workspaceMatch === 'string' ? cfg.workspaceMatch : 'dsh-qqbot',
    sessionIds: ids.ok ? ids.value : [],
    updatedAt: '',
  }
}
