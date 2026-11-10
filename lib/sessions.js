/**
 * dsh-pet-bridge · 会话发现
 *
 * 只扫目录名 + 文件 mtime，**不解压任何会话正文**：
 *   E:\dsh-home\sessions\<workspaceKey>\<session 目录>\session.v4.jsonl.zstd
 *
 * 会话目录名有两种历史形态（都见过）：
 *   session-<uuid>   ← QQ 通道的老写法
 *   <uuid>           ← 现在的写法
 *
 * titleHint 来自宿主自己的投影缓存 E:\dsh-home\storages\session_projcache.json
 * （tables.sessions['session-<uuid>'].rows.title.val，纯 JSON 旁路，同样不需要解压）；
 * 取不到就留空字符串。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** 默认 sessions 根 */
export const DEFAULT_SESSIONS_ROOT = 'E:\\dsh-home\\sessions'
/** 默认投影缓存（标题来源；不存在就留空 titleHint） */
export const DEFAULT_PROJCACHE_PATH = 'E:\\dsh-home\\storages\\session_projcache.json'
/** 会话文件名，按优先级排列 */
export const SESSION_FILES = Object.freeze(['session.v4.jsonl.zstd', 'session.jsonl.zstd'])
/** 目录名前缀 */
const SESSION_DIR_PREFIX = 'session-'
/** 默认返回条数上限 */
export const DEFAULT_LIMIT = 50
export const MAX_LIMIT = 500

export function defaultSessionsRoot() {
  const fromEnv = String(process.env.PET_BRIDGE_SESSIONS_ROOT || '').trim()
  if (fromEnv) return resolve(fromEnv)
  const home = String(process.env.DSH_HOME || '').trim()
  if (home) return join(resolve(home), 'sessions')
  return DEFAULT_SESSIONS_ROOT
}

export function defaultProjcachePath() {
  const fromEnv = String(process.env.PET_BRIDGE_PROJCACHE || '').trim()
  if (fromEnv) return resolve(fromEnv)
  const home = String(process.env.DSH_HOME || '').trim()
  if (home) return join(resolve(home), 'storages', 'session_projcache.json')
  return DEFAULT_PROJCACHE_PATH
}

/** 目录名 → 完整会话 id（去掉可能的 session- 前缀） */
export function sessionFullId(dirName) {
  const name = String(dirName || '')
  return name.startsWith(SESSION_DIR_PREFIX) ? name.slice(SESSION_DIR_PREFIX.length) : name
}

/** 显示用短 id：完整 id 前 8 位 */
export function shortSessionId(fullId) {
  return String(fullId || '').slice(0, 8)
}

/** 标题缓存：按 (路径, mtime, size) 命中，避免每次请求都 parse 138KB JSON */
const titleCache = { path: '', mtimeMs: -1, size: -1, map: new Map() }

/**
 * 读「会话 id → 标题」旁路缓存。文件不存在/坏 JSON 一律返回空 Map（绝不抛）。
 * @returns {Map<string, string>}
 */
export function readTitleIndex(options = {}) {
  const path = options.path ? resolve(String(options.path)) : defaultProjcachePath()
  const log = typeof options.log === 'function' ? options.log : () => {}
  let stat
  try {
    stat = statSync(path)
  } catch (err) {
    const code = (err && err.code) || 'UNKNOWN'
    if (code !== 'ENOENT') log(`title index stat failed (${path}): ${code}`)
    return new Map()
  }
  if (titleCache.path === path && titleCache.mtimeMs === stat.mtimeMs && titleCache.size === stat.size) {
    return titleCache.map
  }

  let parsed
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (err) {
    // 宿主可能正在写这个文件；坏了就这次不用标题，下次 mtime 变了再试
    log(`title index unreadable (${path}): ${(err && err.message) || err}`)
    return new Map()
  }

  const map = new Map()
  const table = parsed && parsed.tables && parsed.tables.sessions
  if (table && typeof table === 'object') {
    for (const [key, entry] of Object.entries(table)) {
      const title = entry && entry.rows && entry.rows.title && entry.rows.title.val
      if (typeof title === 'string' && title.trim() !== '') map.set(key, title.trim())
    }
  }
  titleCache.path = path
  titleCache.mtimeMs = stat.mtimeMs
  titleCache.size = stat.size
  titleCache.map = map
  return map
}

/** 清掉标题缓存（自检用） */
export function clearTitleCache() {
  titleCache.path = ''
  titleCache.mtimeMs = -1
  titleCache.size = -1
  titleCache.map = new Map()
}

/** 在会话目录里找会话文件，返回 mtime 最新的那个（优先 v4） */
function findSessionFile(dirPath) {
  let best
  for (const fileName of SESSION_FILES) {
    const filePath = join(dirPath, fileName)
    let stat
    try {
      stat = statSync(filePath)
    } catch {
      continue
    }
    if (!stat.isFile()) continue
    if (best === undefined || stat.mtimeMs > best.mtimeMs) {
      best = { fileName, mtimeMs: stat.mtimeMs, sizeBytes: stat.size }
    }
  }
  return best
}

function clampLimit(raw) {
  const n = Number.parseInt(String(raw ?? ''), 10)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_LIMIT
  return Math.min(n, MAX_LIMIT)
}

/**
 * 扫出所有会话。
 *
 * 每条：{ id, fullId, workspaceKey, lastActive, titleHint }
 * 按 lastActive 倒序，默认最多 50 条（limit 可调，上限 500）。
 *
 * @param {{root?: string, limit?: number|string, workspace?: string, projcachePath?: string, withTitles?: boolean, log?: Function}} options
 */
export function discoverSessions(options = {}) {
  const root = resolve(String(options.root || defaultSessionsRoot()))
  const limit = clampLimit(options.limit)
  const workspaceFilter = String(options.workspace ?? '').trim()
  const log = typeof options.log === 'function' ? options.log : () => {}
  const titles = options.withTitles === false
    ? new Map()
    : readTitleIndex({ path: options.projcachePath, log })

  let workspaceDirs
  try {
    workspaceDirs = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory())
  } catch (err) {
    const code = (err && err.code) || 'UNKNOWN'
    log(`sessions root unreadable (${root}): ${code}`)
    return { ok: false, reason: 'sessions-root-unreadable', root, limit, total: 0, sessions: [] }
  }

  const sessions = []
  let skipped = 0
  for (const workspaceDir of workspaceDirs) {
    if (workspaceFilter !== '' && !workspaceDir.name.includes(workspaceFilter)) continue
    const workspacePath = join(root, workspaceDir.name)
    let entries
    try {
      entries = readdirSync(workspacePath, { withFileTypes: true })
    } catch {
      skipped += 1
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const fullId = sessionFullId(entry.name)
      if (fullId === '') {
        skipped += 1
        continue
      }
      const hit = findSessionFile(join(workspacePath, entry.name))
      if (hit === undefined) {
        // 目录里没有会话文件（备份目录、半成品等）—— 不算会话
        skipped += 1
        continue
      }
      sessions.push({
        id: shortSessionId(fullId),
        fullId,
        workspaceKey: workspaceDir.name,
        lastActive: new Date(hit.mtimeMs).toISOString(),
        titleHint: titles.get(entry.name) || titles.get(`${SESSION_DIR_PREFIX}${fullId}`) || '',
      })
    }
  }

  sessions.sort((a, b) => (a.lastActive === b.lastActive
    ? a.fullId.localeCompare(b.fullId)
    : a.lastActive < b.lastActive ? 1 : -1))

  return { ok: true, root, limit, total: sessions.length, skipped, sessions: sessions.slice(0, limit) }
}
