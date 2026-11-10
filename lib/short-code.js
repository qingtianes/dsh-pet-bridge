/**
 * 短配对码：给"人"用的那种。
 *
 * 为什么不用 43 位长串：那是给程序抄的，人看一眼就想放弃。
 * 电视/投屏器都是给 6 位数字 —— 用户照抄就行，而且**限时有效**，
 * 泄露了也只在那几分钟内能被用掉。
 *
 * 机制：
 *   1. 桥生成一个 6 位短码（TTL 默认 5 分钟，可随时刷新）
 *   2. 用户把短码抄进桌宠
 *   3. 桌宠拿短码换真正的长期密钥（一次性，换完短码即失效）
 *   4. 之后桌宠一直用那个长期密钥
 *
 * 这样：短码好抄、长期密钥够长、短码用过就作废。
 */
import { randomBytes, randomInt } from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 短码有效期 */
export const SHORT_CODE_TTL_MS = 5 * 60 * 1000

/** 当前短码状态（每次桥启动重置；故意不持久化 —— 重启就要重新看） */
let shortCode = ''
let shortCodeExpiresAt = 0

/** 生成一个新的 6 位短码（避开全 0 / 全 9 之类的不好念的） */
export function newShortCode() {
  shortCode = String(randomInt(100000, 999999))
  shortCodeExpiresAt = Date.now() + SHORT_CODE_TTL_MS
  return shortCode
}

/** 取当前短码；过期或没有就自动生成 */
export function currentShortCode() {
  if (!shortCode || Date.now() > shortCodeExpiresAt) newShortCode()
  return shortCode
}

/** 短码还剩多少毫秒 */
export function shortCodeRemaining() {
  return Math.max(0, shortCodeExpiresAt - Date.now())
}

/**
 * 用短码换长期密钥。
 * @param {string} given 用户抄回来的短码
 * @param {string} secretPath 长期密钥落盘位置（和 binding.json 同目录）
 * @returns {{ ok: true, secret: string } | { ok: false, reason: string, message: string }}
 */
export function exchangeShortCode(given, secretPath) {
  const code = String(given || '').trim()
  if (!code) return { ok: false, reason: 'bad-request', message: '没填配对码' }
  if (!shortCode) {
    return {
      ok: false,
      reason: 'no-code',
      message: '配对码不对或已过期：在 DSH 的桌宠桥配对页刷新一个，再填进来',
    }
  }
  if (Date.now() > shortCodeExpiresAt) {
    return { ok: false, reason: 'code-expired', message: '配对码过期了（只有 5 分钟）：回配对页刷新一个' }
  }
  if (code !== shortCode) {
    return { ok: false, reason: 'code-mismatch', message: '配对码不对：回去看一下那 6 位数字，或者刷新一个新的' }
  }

  // 换完立刻作废（一次性的）
  shortCode = ''
  shortCodeExpiresAt = 0

  const secret = ensureSecret(secretPath)
  return { ok: true, secret }
}

/**
 * 取长期密钥；没有就生成并落盘。
 * @param {string} secretPath
 */
export function ensureSecret(secretPath) {
  try {
    if (existsSync(secretPath)) {
      const j = JSON.parse(readFileSync(secretPath, 'utf8'))
      if (typeof j.secret === 'string' && j.secret.length >= 32) return j.secret
    }
  } catch {
    /* 坏了就重生成 */
  }
  const secret = randomBytes(32).toString('base64url')
  try {
    mkdirSync(dirname(secretPath), { recursive: true })
    writeFileSync(
      secretPath,
      JSON.stringify({ secret, createdAt: new Date().toISOString() }, null, 2),
      'utf8',
    )
  } catch {
    /* 写不了就只在内存里用 */
  }
  return secret
}

/** 校验一个长期密钥 */
export function checkSecret(given, secretPath) {
  const want = ensureSecret(secretPath)
  const got = String(given || '')
  if (got.length !== want.length) return false
  let diff = 0
  for (let i = 0; i < got.length; i += 1) diff |= got.charCodeAt(i) ^ want.charCodeAt(i)
  return diff === 0
}
