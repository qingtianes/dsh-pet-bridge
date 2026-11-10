/**
 * 配对码：桥与桌宠之间的共享密钥。
 *
 * 为什么不用 dsh-pet 的启动令牌：那个是**每次启动随机生成**的，
 * 只写在本机 `standalone-runtime.json` 里 —— 桌宠在本地还能读文件，
 * 一旦桌宠在另一台机器、或桥在服务器上（甚至用域名访问），就读不到了。
 *
 * 配对码是**持久、可显示、可重置**的一串，用户抄一次到桌宠的「桥连接」里，
 * 两边就自动对上了，和网络拓扑无关。
 *
 * 存取：和 binding.json 放同一目录的 `pairing.json`，不动 binding 的归一化逻辑。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'

/** 配对码长度（base64url，32 字节 → 43 字符，够长且好抄） */
const CODE_BYTES = 32

/** 缓存 */
let cached = null
let cachedFile = ''

/** 配对码文件路径：与 binding.json 同目录 */
export function pairingFilePath(bindingPath) {
  return join(dirname(String(bindingPath || DEFAULT_FALLBACK)), 'pairing.json')
}

const DEFAULT_FALLBACK = process.env.USERPROFILE
  ? join(process.env.USERPROFILE, '.dsh', 'pet-bridge', 'binding.json')
  : '/tmp/pet-bridge/binding.json'

/** 生成一个新的配对码 */
export function newPairingCode() {
  return randomBytes(CODE_BYTES).toString('base64url')
}

/**
 * 读配对码；没有就生成一个并落盘。
 * @param {string} bindingPath 用来决定放哪个目录
 * @param {{regenerate?: boolean}} [opt]
 * @returns {string}
 */
export function ensurePairingCode(bindingPath, opt = {}) {
  const file = pairingFilePath(bindingPath)
  // 路径变了要重新读
  if (cached && cachedFile === file && !opt.regenerate) return cached

  let code = ''
  if (!opt.regenerate && existsSync(file)) {
    try {
      const json = JSON.parse(readFileSync(file, 'utf8'))
      if (typeof json.code === 'string' && json.code.length >= 16) code = json.code
    } catch {
      /* 坏了就重生成 */
    }
  }
  if (!code) {
    code = newPairingCode()
    try {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(
        file,
        JSON.stringify({ code, createdAt: new Date().toISOString(), note: '桌宠配对码：抄到桌宠的「桥连接」里' }, null, 2),
        'utf8',
      )
    } catch {
      /* 写不了就只在内存里用（本进程内仍可用） */
    }
  }
  cached = code
  cachedFile = file
  return code
}

/**
 * 判断这个请求有没有带正确的配对码。
 *
 * 接受两种写法（方便不同客户端）：
 *   Authorization: Bearer <code>
 *   x-pet-bridge-token: <code>
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {string} code 期望的码；空串表示未启用配对（一律放行）
 * @returns {boolean}
 */
export function checkPairing(req, code) {
  if (!code) return true
  const auth = String(req.headers.authorization || '')
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : ''
  const header = String(req.headers['x-pet-bridge-token'] || '').trim()
  const given = bearer || header
  if (!given) return false
  // 长度不等直接 false，避免 timingSafeEqual 抛错
  if (given.length !== code.length) return false
  try {
    // 常量时间比较，避免按字符猜
    const a = Buffer.from(given)
    const b = Buffer.from(code)
    let diff = 0
    for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i]
    return diff === 0
  } catch {
    return false
  }
}
