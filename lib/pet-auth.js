/**
 * dsh-pet 独立模式的能力令牌。
 *
 * 背景：独立模式（standalone）对**写操作**要求 `x-dsh-pet-token` 头。令牌由 dsh-pet
 * 每次启动随机生成，桥要用它才能让桌宠弹气泡、演动作。
 *
 * **令牌来源只有两条，都不猜路径**（2026-11-13 主人要求）：
 *   1. 桌宠配对时主动上报（POST /pet-bridge/register）→ 桥写到 <binding 同目录>/pet-token.json
 *   2. 用户在配置里显式指定 `petTokenFile`
 *
 *   别人的桌宠装在哪、DSH_HOME 指到哪，我们无从知道。任何"猜一个本地路径去读凭据"
 *   的做法换个环境就失效，还会把凭据位置暴露出去。
 *
 * 缓存：按文件 mtime 判断，桌宠重启换令牌后能自动跟上，不用重启 DSH。
 */
import { readFileSync, statSync, existsSync } from 'node:fs'

/** 显式配置的路径（空串 = 回退到配对上报落盘的 pairedFile） */
let configuredFile = ''
/** 配对上报的令牌落盘位置（binding 同目录 pet-token.json），由 index.js 传入 */
let pairedFile = ''
let resolvedFile = ''
let cachedToken = ''
let cachedMtime = 0
/** 上次解析路径的时间（节流用） */
let lastResolveAt = 0


/**
 * 配置令牌文件路径。
 * 显式配置优先；留空或文件不存在时，回退到调用方传入的配对上报文件（不猜任何目录）。
 * @param {string} file
 * @param {string} [fallbackFile]
 */
export function setPetTokenFile(file, fallbackFile) {
  configuredFile = String(file || '').trim()
  pairedFile = String(fallbackFile || '').trim()
  resolvedFile = ''
  cachedToken = ''
  cachedMtime = 0
  lastResolveAt = 0
}

/**
 * 取当前令牌；读不到返回空串（调用方就当不需要令牌）。
 * @returns {string}
 */
export function petToken() {
  // 每 5 秒最多重新解析一次路径，避免每次请求都碰磁盘
  const now = Date.now()
  if (!resolvedFile || now - lastResolveAt > 5000) {
    lastResolveAt = now
    // 显式配置优先；留空（或填错不存在）时读配对上报落盘的 pet-token.json。
    // 两条路径都由调用方明确给出，不猜任何目录。
    const nextFile = configuredFile && existsSync(configuredFile)
      ? configuredFile
      : (pairedFile && existsSync(pairedFile) ? pairedFile : '')
    if (nextFile !== resolvedFile) {
      resolvedFile = nextFile
      cachedToken = ''
      cachedMtime = 0
    }
  }
  if (!resolvedFile) return ''
  try {
    const mtime = statSync(resolvedFile).mtimeMs
    if (mtime === cachedMtime) return cachedToken
    const json = JSON.parse(readFileSync(resolvedFile, 'utf8'))
    const token = typeof json.token === 'string' ? json.token : ''
    cachedMtime = mtime
    cachedToken = token
    return token
  } catch {
    return ''
  }
}

/**
 * 给请求头补上令牌（没有就原样返回传进来的头）。
 * @param {Record<string,string>} [base]
 * @returns {Record<string,string>}
 */
export function withPetToken(base) {
  const headers = { ...(base || {}) }
  const token = petToken()
  if (token) headers['x-dsh-pet-token'] = token
  return headers
}

/** 排障用：当前解析到的令牌文件（没有则空串） */
export function petTokenFileInUse() {
  petToken()
  return resolvedFile
}
