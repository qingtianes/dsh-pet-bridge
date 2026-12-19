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
import { readdirSync, readFileSync, statSync, openSync, fstatSync, readSync, closeSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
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
 * 从会话文件头部读标题的缓存。
 *
 * 实测：40MB 主会话只读前 256KB、解 110 个 zstd 帧就能拿到标题，15ms。
 * 50 个会话首轮约 0.7 秒，命中缓存后接近零。上限 400 条防止无限增长
 * （超了整表清空重来，比 LRU 简单且够用）。
 */
const headTitleCache = new Map()
/** 读会话文件头部的字节数：标题事件通常在 seq < 100，256KB 很宽裕 */
const HEAD_BYTES = 262144
/** 缓存条数上限 */
const HEAD_CACHE_MAX = 400

/**
 * 从会话文件头部解出最后一个 `session/title` 事件的标题。
 *
 * 为什么需要（2026-11-15）：宿主投影缓存 `session_projcache.json` 里只有
 * `sessionStats`、**没有 title 行**，所以按老路子读永远得到空 titleHint。
 * 标题实际写在会话文件里：`{"type":"session/title","data":{"title":"…"}}`。
 *
 * 只读头部而非整个文件：zstd 是多帧拼接，逐帧解压到「没有下一个 magic」为止，
 * 最后一帧可能被截断就丢掉 —— 这样 40MB 会话也只花十几毫秒。
 *
 * @param {string} filePath 会话文件绝对路径
 * @param {string} cacheKey  缓存键（含 mtime/size，文件变了自动失效）
 * @returns {string} 标题；读不到返回空串（绝不抛）
 */
function titleFromSessionHead(filePath, cacheKey) {
  const cached = headTitleCache.get(cacheKey)
  if (cached !== undefined) return cached

  let title = ''
  try {
    const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
    const fd = openSync(filePath, 'r')
    let buf
    try {
      const stat = fstatSync(fd)
      const len = Math.min(HEAD_BYTES, stat.size)
      buf = Buffer.alloc(len)
      readSync(fd, buf, 0, len, 0)
    } finally {
      closeSync(fd)
    }
    let from = 0
    while (from < buf.length && title === '') {
      const next = buf.indexOf(MAGIC, from + 4)
      if (next < 0) break // 当前帧不完整：丢掉
      let text
      try {
        text = zstdDecompressSync(buf.subarray(from, next)).toString('utf8')
      } catch {
        from = next
        continue
      }
      for (const line of text.split('\n')) {
        if (line.indexOf('session/title') < 0) continue
        try {
          const ev = JSON.parse(line)
          if (ev.type === 'session/title' && ev.data && typeof ev.data.title === 'string') {
            const t = ev.data.title.trim()
            if (t !== '') title = t // 不 break：同一帧里可能有更新的标题
          }
        } catch {
          /* 单行坏了跳过 */
        }
      }
      from = next
    }
  } catch {
    title = ''
  }

  if (headTitleCache.size >= HEAD_CACHE_MAX) headTitleCache.clear()
  headTitleCache.set(cacheKey, title)
  return title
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
    if (code === 'ENOENT') {
      return { ok: true, root, limit, total: 0, skipped: 0, sessions: [] }
    }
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
      // 标题来源优先级：宿主投影缓存（快）→ 会话文件头（慢一点但总有）
      let titleHint = titles.get(entry.name) || titles.get(`${SESSION_DIR_PREFIX}${fullId}`) || ''
      if (titleHint === '' && options.withTitles !== false) {
        const filePath = join(workspacePath, entry.name, hit.fileName)
        titleHint = titleFromSessionHead(filePath, `${filePath}|${hit.mtimeMs}|${hit.sizeBytes}`)
      }
      sessions.push({
        id: shortSessionId(fullId),
        fullId,
        workspaceKey: workspaceDir.name,
        lastActive: new Date(hit.mtimeMs).toISOString(),
        titleHint,
      })
    }
  }

  sessions.sort((a, b) => (a.lastActive === b.lastActive
    ? a.fullId.localeCompare(b.fullId)
    : a.lastActive < b.lastActive ? 1 : -1))

  return { ok: true, root, limit, total: sessions.length, skipped, sessions: sessions.slice(0, limit) }
}
