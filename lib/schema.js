/**
 * Schemastery 的容错加载器。
 *
 * host 半的 `Config` 必须是**真正的** Schemastery schema（DSH 的插件设置页靠它渲染表单），
 * 但本仓库在 DSH 之外（例如直接在 E:\DHS\dsh-pet-bridge 里跑自检）解析不到
 * peerDependency，静态 import 会让整个模块 import 失败、连自检都做不了。
 *
 * 所以这里动态 import：
 *   - 解析得到 → 用真的 schemastery（装进 profile 后运行时永远走这条）
 *   - 解析不到 → 用等价的最小实现（只做「默认值 + 类型校验」），模块仍可加载/自检
 *
 * 两种结果对 index.js 暴露同一个 `Schema` 形状，index.js 不需要区分。
 */

const FALLBACK_MISSING = Symbol('no default')

/** 造一个可调用、可链式的最小 schema 节点：schema(value) → 校验后的值（非法/缺省回落默认值） */
function makeNode(coerce, fallback = FALLBACK_MISSING) {
  const node = (value) => {
    if (value === undefined || value === null) return fallback === FALLBACK_MISSING ? undefined : fallback
    try {
      return coerce(value)
    } catch {
      return fallback === FALLBACK_MISSING ? undefined : fallback
    }
  }
  /** 不改 coerce，只换缺省值（返回新节点，链式仍可用） */
  node.default = (value) => makeNode(coerce, value)
  /** Schemastery 的元信息标注，最小实现里只做链式占位 */
  node.description = () => node
  node.role = () => node
  node.required = () => node
  node.hidden = () => node
  node.comment = () => node
  return node
}

function expect(condition, message) {
  if (!condition) throw new TypeError(message)
}

function createFallbackSchema() {
  const schema = {
    boolean: () => makeNode((v) => {
      expect(typeof v === 'boolean', 'expect boolean')
      return v
    }),
    number: () => makeNode((v) => {
      const n = typeof v === 'number' ? v : Number(v)
      expect(Number.isFinite(n), 'expect number')
      return n
    }),
    string: () => makeNode((v) => {
      expect(typeof v === 'string', 'expect string')
      return v
    }),
    union: (list) => makeNode((v) => {
      expect(list.includes(v), `expect one of ${list.join('/')}`)
      return v
    }),
    array: (inner) => makeNode((v) => {
      expect(Array.isArray(v), 'expect array')
      return v.map((item) => inner(item)).filter((item) => item !== undefined)
    }),
    object: (shape) => {
      const node = (config) => {
        const input = config !== null && typeof config === 'object' && !Array.isArray(config) ? config : {}
        const out = {}
        for (const [key, itemSchema] of Object.entries(shape)) {
          out[key] = itemSchema(input[key])
        }
        return out
      }
      node.default = (value) => makeNode(() => value, value)
      node.description = () => node
      node.role = () => node
      return node
    },
  }
  return schema
}

let loaded

async function load() {
  try {
    const mod = await import('@deepseek-ai/schemastery')
    const real = mod.default ?? mod
    if (real && typeof real.object === 'function') {
      return { Schema: real, schemaIsReal: true, schemaError: null }
    }
    throw new Error('@deepseek-ai/schemastery 导出形状不符（没有 object()）')
  } catch (err) {
    return {
      Schema: createFallbackSchema(),
      schemaIsReal: false,
      schemaError: String((err && err.message) || err),
    }
  }
}

loaded = await load()

/** 真 schemastery，或解析失败时的最小等价实现 */
export const Schema = loaded.Schema
/** 是否真的解析到了 @deepseek-ai/schemastery（false = 用了内置最小实现，仅供 DSH 之外的自检） */
export const schemaIsReal = loaded.schemaIsReal
/** 解析失败时的错误信息（成功为 null） */
export const schemaError = loaded.schemaError
