/**
 * dsh-pet 独立模式的能力令牌。
 *
 * 背景：独立模式（standalone）对**写操作**要求 `x-dsh-pet-token` 头。令牌由 dsh-pet
 * 每次启动随机生成，落在 `<DSH_HOME>/dsh-pet/standalone-runtime.json`。
 * 桥跑在 DSH 里、桌宠跑在独立模式里，是**两个进程**，桥必须自己把这个令牌找出来。
 *
 * 为了让新用户**零配置**，这里按下列顺序自动发现（配置了 petTokenFile 就只听它的）：
 *   1. <DSH_HOME 环境变量>/dsh-pet/standalone-runtime.json
 *   2. <用户主目录>/.dsh/dsh-pet/standalone-runtime.json      ← dsh-pet 的默认位置
 *   3. <用户主目录>/AppData/Local/dsh-pet/standalone-runtime.json（个别安装器会放这）
 *
 * 桌宠跑在别的机器上时，本机找得到也读不到 —— 那种拓扑不该用令牌文件，
 * 应该用配对码（见 pairing.js），届时桌宠侧由我们的补丁校验配对码，不需要这个头。
 *
 * 缓存：按文件 mtime 判断，桌宠重启换令牌后能自动跟上，不用重启 DSH。
 */
import { readFileSync, statSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 显式配置的路径（空串 = 自动发现） */
let configuredFile = ''
let resolvedFile = ''
let cachedToken = ''
let cachedMtime = 0
/** 上次解析路径的时间（节流用） */
let lastResolveAt = 0

/** 自动发现的候选路径（按优先级） */
function candidates() {
  const list = []
  const home = process.env.DSH_HOME
  if (home) list.push(join(home, 'dsh-pet', 'standalone-runtime.json'))
  const userHome = (() => {
    try {
      return homedir()
    } catch {
      return ''
    }
  })()
  if (userHome) {
    list.push(join(userHome, '.dsh', 'dsh-pet', 'standalone-runtime.json'))
    const localAppData = process.env.LOCALAPPDATA || join(userHome, 'AppData', 'Local')
    list.push(join(localAppData, 'dsh-pet', 'standalone-runtime.json'))
  }
  return list
}

/** 找到第一个存在的候选文件 */
function discover() {
  for (const f of candidates()) {
    try {
      if (existsSync(f)) return f
    } catch {
      /* 权限问题就跳过 */
    }
  }
  return ''
}

/**
 * 配置令牌文件路径。
 * 传空串 = 回到自动发现。传了但文件不存在时，仍会退回自动发现（避免用户填错就彻底没救）。
 * @param {string} file
 */
export function setPetTokenFile(file) {
  configuredFile = String(file || '').trim()
  resolvedFile = ''
  cachedToken = ''
  cachedMtime = 0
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
    if (configuredFile && existsSync(configuredFile)) {
      resolvedFile = configuredFile
    } else {
      resolvedFile = discover()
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
