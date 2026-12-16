/**
 * 投递器：把她在会话里写的 `<!--&&动作名&&-->` 变成桌面上的真动作 + 气泡。
 *
 * 设计要点（都是实测结论）：
 *  - **先气泡、后动作**：气泡会触发桌宠内置的"说话表情"，先打 /anim 会被顶掉。
 *    所以 bubble 立刻发，动作延迟 ~8.3s（= 气泡时长 8000ms 之后）。
 *  - **桌宠没开就静默失败**：绝不因为桌宠不在而影响 QQ 通信。所有请求 try/catch 吞掉，只写日志。
 *  - **只对绑定的会话生效**：用 binding.json 的 sessionIds 过滤（scope=session 时）。
 *  - **标记必须隐形**：标记写成 `<!--&&名字&&-->`，QQ 的 markdown 会吃掉 HTML 注释；
 *    同时兼容裸 `&&名字&&`（老写法/调试用）。
 *  - **冷却**：同一动作 60 秒内不重复，避免连续几轮都演同一个。
 */
import { withPetToken } from './pet-auth.js'
import { deliverReply } from './pending-reply.js'
import { appendFileSync } from 'node:fs'

const COMMENT_TAG = /<!--\s*&&\s*([^&\n]{1,40}?)\s*&&\s*-->/g
const PLAIN_TAG = /&&\s*([^&\n]{1,40}?)\s*&&/g

/**
 * 渲染端就绪状态。
 *
 * 为什么需要：桌宠刚启动那十几秒，HTTP 已经能回 200，但 Electron 窗口还在加载，
 * 渲染端根本画不出来。而气泡只停留 8 秒 —— 白发就没了，用户看到的是"没反应"。
 * 所以：桌宠渲染端真的能画了，会 POST /pet-bridge/ready 报到；桥收到才开始推。
 */
let petReadyAt = 0
/** 就绪多久算过期（窗口关了不会再报到） */
const READY_TTL_MS = 10 * 60 * 1000
/** 未就绪期间攒下的最后一条（每个 pet 一条，新的顶掉旧的） */
const pendingByPet = new Map()

/** 桌宠报到了。 */
export function notePetReady() {
  petReadyAt = Date.now()
  return petReadyAt
}

/** 现在算不算就绪。 */
export function petIsReady() {
  return petReadyAt > 0 && Date.now() - petReadyAt < READY_TTL_MS
}

/** 就绪后补发攒下的那条；返回是否有东西被补发。 */
export function redispatchPending(logPath) {
  let sent = 0
  const PENDING_TTL_MS = 30_000
  for (const [petId, args] of pendingByPet) {
    pendingByPet.delete(petId)
    const age = Date.now() - Number(args.at || 0)
    if (age > PENDING_TTL_MS) {
      // 过期：桌宠刚回来时报一条几十秒前的话，只会让人以为"她又说了一遍"
      log(logPath || args.logPath, `丢过期待发气泡（${Math.round(age / 1000)}s 前）: ${String(args.text || '').slice(0, 20)}`)
      continue
    }
    void dispatchToPet({ ...args, logPath: logPath || args.logPath })
    sent += 1
  }
  return sent
}

const BUBBLE_MS = 8000
const ACTION_DELAY_MS = 8300
const BUBBLE_MAX = 240
const COOLDOWN_MS = 60_000

/** 从一段回复里取出标记与「剥掉标记后的正文」 */
export function parseTags(text) {
  const src = String(text || '')
  const names = []
  for (const m of src.matchAll(COMMENT_TAG)) names.push(m[1].trim())
  const rest = src.replace(COMMENT_TAG, '')
  for (const m of rest.matchAll(PLAIN_TAG)) names.push(m[1].trim())
  const clean = rest.replace(PLAIN_TAG, '').replace(/\n{3,}/g, '\n\n').trim()
  return { names, clean }
}

/** 从 assistant/message 事件里取纯文本（跳过 reasoning） */
export function textOfEvent(event) {
  const msg = (event && event.data && event.data.message) || {}
  const parts = Array.isArray(msg.content) ? msg.content : []
  return parts
    .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('\n')
    .trim()
}

function log(path, line) {
  if (!path) return
  try {
    appendFileSync(path, `[${new Date().toISOString()}] ${line}\n`, 'utf8')
  } catch {
    /* 日志失败不影响主流程 */
  }
}

async function postJson(url, body, timeoutMs = 4000) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: withPetToken({ 'content-type': 'application/json' }),
      body: JSON.stringify(body),
      signal: ctrl.signal,
    })
    const text = await res.text()
    return { ok: res.ok, status: res.status, body: text.slice(0, 200) }
  } finally {
    clearTimeout(timer)
  }
}

/* -------------------------------------------------------------------------- */
/* 名字分类缓存：动作走 /anim，表情包走 /broadcast 的 image 参数               */
/*                                                                            */
/* 为什么必须分清：`Ciallo` / `死掉了` 这些是**表情包（png）**，不是动画（webm）， */
/* 拿它去调 /anim 会被服务端以 unknown-animation 拒掉（实测踩过）。             */
/* 分类来源就是桌宠自己的 /config：main.animations.* 里的名字是动作，            */
/* main.memes 的键是表情包。缓存 60 秒，避免每次回复都拉一遍。                   */
/* -------------------------------------------------------------------------- */
const kindCache = new Map() // petUrl -> { at, actions:Set, memes:Set }

function collectNames(conf) {
  const actions = new Set()
  const memes = new Set()
  const main = (conf && conf.main) || {}
  for (const k of Object.keys(main.memes || {})) memes.add(String(k))

  // animations 的嵌套形状很不规则：
  //   idle/turn/drag/clicks: ["名字", ...]
  //   moves: { default:{...}, actions:[{name:"螃蟹走路",params:{...}}, ...] }
  //   categories: [{id,weight,actions:["名字", ...]}, ...]
  //   events: { balance:["余额-钱袋满溢", ...], ... }
  // 所以不能写死几层，直接深度遍历：字符串就当名字，对象里有 name 字段也取出来。
  const seen = new Set()
  const walk = (node, depth) => {
    if (node === null || node === undefined || depth > 8) return
    if (typeof node === 'string') {
      const s = node.trim()
      if (s) actions.add(s)
      return
    }
    if (Array.isArray(node)) {
      for (const x of node) walk(x, depth + 1)
      return
    }
    if (typeof node === 'object') {
      if (seen.has(node)) return
      seen.add(node)
      // {name: "螃蟹走路", params:{...}} → 取 name，不再往 params 里钻（那里是数值参数）
      if (typeof node.name === 'string' && node.name.trim()) actions.add(node.name.trim())
      for (const [k, v] of Object.entries(node)) {
        if (k === 'name' || k === 'params') continue
        walk(v, depth + 1)
      }
    }
  }
  walk(main.animations || {}, 0)
  return { actions, memes }
}

async function classify(petUrl, name, logPath) {
  const cached = kindCache.get(petUrl)
  if (cached && Date.now() - cached.at < 60_000) {
    if (cached.memes.has(name)) return 'meme'
    if (cached.actions.has(name)) return 'action'
    return 'unknown'
  }
  try {
    const res = await fetch(`${petUrl}/config`, { headers: withPetToken(), signal: AbortSignal.timeout(4000) })
    const conf = await res.json()
    const { actions, memes } = collectNames(conf)
    kindCache.set(petUrl, { at: Date.now(), actions, memes })
    log(logPath, `kind cache refreshed: actions=${actions.size} memes=${memes.size}`)
    if (memes.has(name)) return 'meme'
    if (actions.has(name)) return 'action'
    return 'unknown'
  } catch (e) {
    log(logPath, `classify failed (${e && e.message}) → assume action`)
    return 'action' // 拉不到就按动作试，失败了只是不动，不会更糟
  }
}

/**
 * 投递一条：气泡（立刻）+ 动作（延迟到气泡播完）。
 * @returns {Promise<{ok:boolean, reason?:string}>}
 */

/**
 * 这条气泡该不该念出来。
 *
 * 为什么不一律送 speak:true：桌宠的 playSayVoice **不看**配置里的开关
 * （src/shared/voice.ts:186 注释原文「念不念由宿主在写叶子时决定」），
 * 也就是说送 true 就等于绕过用户关掉的「手动播报」。所以先读桌宠配置的
 * main.voiceEnabled，开着才念。读不到（桌宠没起）就当不开。
 *
 * 5 秒缓存：气泡可能一连串来，不必每条都读一次配置。
 */
let speakCacheAt = 0
let speakCacheValue = false
async function shouldSpeak(petBase) {
  const now = Date.now()
  if (now - speakCacheAt < 5000) return speakCacheValue
  speakCacheAt = now
  try {
    const res = await fetch(petBase.replace(/\/+$/, '') + '/config', { headers: withPetToken(), signal: AbortSignal.timeout(3000) })
    if (!res.ok) return (speakCacheValue = false)
    const j = await res.json()
    speakCacheValue = j && j.main ? j.main.voiceEnabled === true : false
  } catch {
    speakCacheValue = false
  }
  return speakCacheValue
}

export async function dispatchToPet({ petUrl, name, text, logPath, petId = 'main', actionDelayMs = ACTION_DELAY_MS, surface = 'desktop' }) {
  const base = String(petUrl || '').replace(/\/+$/, '')
  if (!base) return { ok: false, reason: 'no-pet-url' }
  const bubble = String(text || '').slice(0, BUBBLE_MAX) || name

  // 移动类标记：没有气泡动作，直接位移
  if (/^move:(left|right|up|down|center)$/.test(name)) {
    log(logPath, `dispatch move ${name}`)
    try {
      // 用相对位移：先读 pose 再算目标
      const poseRes = await fetch(`${base}/pose?pet=${encodeURIComponent(petId)}`, { headers: withPetToken(), signal: AbortSignal.timeout(3000) })
      const pose = await poseRes.json().catch(() => ({}))
      const STEP = 0.03
      let x = Number(pose && pose.x)
      let y = Number(pose && pose.y)
      if (!Number.isFinite(x)) x = 0.16
      if (!Number.isFinite(y)) y = 0.72
      const dir = name.slice(5)
      if (dir === 'left') x -= STEP
      else if (dir === 'right') x += STEP
      else if (dir === 'up') y -= STEP
      else if (dir === 'down') y += STEP
      else if (dir === 'center') { x = 0.16; y = 0.6 }
      x = Math.min(Math.max(x, 0.02), 0.30)
      y = Math.min(Math.max(y, 0.45), 0.80)
      // dsh-pet 0.4.7 起这些写接口**必须显式带 surface**，否则 400「surface 必填」
      const r = await postJson(`${base}/position?pet=${encodeURIComponent(petId)}&surface=${encodeURIComponent(surface)}`, {
        pet: petId, x: Number(x.toFixed(4)), y: Number(y.toFixed(4)), mode: 'line', duration: 5200, surface,
      })
      log(logPath, `move -> ${r.status} ${r.body}`)
      return { ok: r.ok }
    } catch (e) {
      log(logPath, `move failed: ${e && e.message}`)
      return { ok: false, reason: 'pet-unreachable' }
    }
  }

  // 渲染端还没报到 → 先**主动探一次**，探得通就当就绪。
  //
  // 为什么不能只靠报到（2026-11-12 D2 踩的坑）：
  //   报到（POST /pet-bridge/ready）是**桌宠 → 桥**方向，桌宠只会报到它自己配置的那个
  //   桥地址。跨机场景下桌宠连的是本机桥，另一台机器上的桥永远收不到报到，
  //   于是每条气泡都堆进 pendingByPet —— 表现就是"桥日志说弹了气泡，桌面什么都没出现"。
  //   桥自己探 petUrl/health 最可靠：探得通就说明桌宠在跑、HTTP 能写。
  // （HTTP 200 不代表窗口一定能画，气泡只有 8 秒 —— 所以探活失败仍然排队等报到。）
  if (!petIsReady()) {
    let alive = false
    try {
      // 探活路径必须落在 petUrl 之下：petUrl 形如 http://host:port/dsh-pet-7340，
      // /health 在**根**路径（http://host:port/health），拼在 petUrl 后面会 404。
      // 用 /pose 探：它在 petUrl 之下，携带 x-dsh-pet-token 以兼容桌宠非本机鉴权。
      const probe = await fetch(`${base}/pose?pet=${encodeURIComponent(petId)}`, { headers: withPetToken(), signal: AbortSignal.timeout(3000) })
      alive = probe.ok
    } catch {
      alive = false
    }
    if (alive) {
      notePetReady()
      log(logPath, 'pet 未报到但 health 探通了 → 视为就绪，直接推')
    } else {
      // 带时间戳：就绪后补发时据此丢弃过期气泡（旧气泡突然冒出来 = 主人看到"又说了一遍"）
      pendingByPet.set(petId, { petUrl, name, text, logPath, petId, actionDelayMs, surface, at: Date.now() })
      log(logPath, `pet not ready yet（health 也探不通）→ queued: ${String(bubble).slice(0, 20)}`)
      return { ok: false, reason: 'pet-not-ready' }
    }
  }

  // 普通动作/表情包：先气泡
  const kind = name ? await classify(base, name, logPath) : 'none'
  if (name) log(logPath, `kind(${name}) = ${kind}`)
  try {
    // surface 必填（dsh-pet 0.4.7）：不加会被 400 拒掉 —— 表现就是「QQ 收到了、桌面不出气泡」
    // speak：只在用户开着「手动播报」时念（见 shouldSpeak 的注释）
    const speak = await shouldSpeak(base)
    const r = await postJson(`${base}/broadcast?pet=${encodeURIComponent(petId)}&surface=${encodeURIComponent(surface)}`, {
      text: bubble,
      duration: BUBBLE_MS,
      surface,
      // anim:false = 只弹气泡、**不联动动画**。
      // 为什么必须传（2026-11-12 实测）：桌宠的 showWhisper 在 anim !== false 时会
      // 从 events.whisper 池随机抽一段碎碎念动画播放（events.js:197 playOnce），
      // 把正在播的动作顶掉 —— 表现为"她演着放烟花，一说就变成别的动作"，
      // playback 回执是 cancelled(superseded)。她说话不该打断自己的动作。
      anim: false,
      ...(speak ? { speak: true } : {}),
      // 表情包：让桌宠把这张 png 直接贴在气泡里（不是动画）
      ...(kind === 'meme' ? { image: name } : {}),
    })
    log(logPath, `bubble ${r.status} ${r.body}`)
    if (!r.ok) return { ok: false, reason: 'broadcast-failed' }
  } catch (e) {
    // 桌宠没开：静默（只记日志），绝不影响 QQ
    log(logPath, `pet unreachable: ${e && e.message}`)
    return { ok: false, reason: 'pet-unreachable' }
  }

  // 表情包没有"动作"可演：气泡里已经出图了，到此为止
  if (kind === 'meme') return { ok: true }
  // 没有动作名（纯聊天回复）：只出气泡，不演动作
  if (!name || kind === 'none') return { ok: true }

  // 气泡播完再演动作
  setTimeout(() => {
    void (async () => {
      try {
        const r = await postJson(`${base}/anim?pet=${encodeURIComponent(petId)}&surface=${encodeURIComponent(surface)}`, { pet: petId, name, surface })
        log(logPath, `anim(${name}) ${r.status} ${r.body}`)
      } catch (e) {
        log(logPath, `anim failed: ${e && e.message}`)
      }
    })()
  }, actionDelayMs).unref?.()

  return { ok: true }
}

/**
 * 注册投递器：监听 session/event，只处理绑定的会话。
 * @param {object} ctx cordis ctx
 * @param {object} opt {getConfig: () => cfg, isBoundSession: (sessionId, cwd) => boolean}
 * @returns {() => void} 取消订阅
 */
export function startDispatcher(ctx, opt) {
  const state = { lastUse: new Map() }
  /**
   * 按「轮次」聚合气泡，**一轮只弹最后一次**。
   *
   * 为什么必须这样（2026-11-12 实测）：一轮里 DSH 会发 2~3 条 assistant/message
   * （中间步骤一条、最终回复一条），旧逻辑每条都弹一次气泡 ——
   * 主人看到的就是「同一句话先说一遍短的、再说一遍长的」。
   * 事件里有 `data.turn` 与 `turn/end`，所以：assistant/message 只**记录**本轮文本
   * （后到的覆盖前到的），真正弹气泡放到 turn/end，且每轮最多一次。
   * consumed = 这一轮已被桥的 /chat 取走（桌宠自己写气泡），不能再弹。
   */
  const turnState = new Map() // sid -> { turn, text, consumed }
  const off = ctx.on('session/event', (session, event) => {
    try {
      if (!event || typeof event.type !== 'string') return
      const cfg = opt.getConfig() || {}
      if (cfg.dispatch === false) return
      const sid = String((session && (session.id || (session.header && session.header.id))) || '')
      const cwd = String((session && session.header && session.header.cwd) || '')
      if (!opt.isBoundSession(sid, cwd)) return
      const turn = Number(event.data && event.data.turn)

      // ── 轮次结束：把这一轮攒下的文本弹一次（如果没被 /chat 取走） ──
      if (event.type === 'turn/end') {
        const st = turnState.get(sid)
        if (!st || st.turn !== turn) return
        turnState.delete(sid)
        if (st.consumed) {
          // [2026-11-21 修] /chat 把文本返回给了调用方，但桌宠对话框/聊天框**不渲染**
          // 返回文本（回复靠气泡显示）。原来整轮跳过 → 回复“没动静”。
          // 这里补弹气泡；动作已在 /chat 交付时播过，不重复播。
          if (st.text) {
            const { clean } = parseTags(st.text)
            if (clean) {
              log(cfg.logPath, `turn ${turn} 已由 /chat 交付，补弹气泡: ${clean.slice(0, 30)}`)
              void dispatchToPet({ petUrl: cfg.petUrl, name: '', text: clean, logPath: cfg.logPath })
            }
          }
          return
        }
        if (!st.text) return
        const { names, clean } = parseTags(st.text)
        if (!clean) return
        const toolsReady = typeof opt.isToolsReady === 'function' ? opt.isToolsReady() : false
        if (names.length > 0 && !toolsReady) {
          // 老标记方案（工具不可用时才走）
          void dispatchToPet({ petUrl: cfg.petUrl, name: names[0], text: clean, logPath: cfg.logPath })
          return
        }
        log(cfg.logPath, `turn ${turn} 结束 → 弹气泡: ${clean.slice(0, 30)}`)
        void dispatchToPet({ petUrl: cfg.petUrl, name: '', text: clean, logPath: cfg.logPath })
        // [PATCH 2026-11-12] 弹气泡的同时触发暂存的 mood 动画：
        // pet_say 工具执行时只暂存（不立刻 /anim），因为那发生在模型回合早期，
        // 主人还没在看屏幕；此刻气泡弹出来才是主人看屏幕的时机。
        try {
          const last = globalThis.__petBridgeLastSay
          if (last && typeof last.anim === 'string' && last.anim !== '' && Date.now() - Number(last.at || 0) < 90000) {
            const anim = last.anim
            log(cfg.logPath, `气泡+动作：${anim}`)
            void (async () => {
              try {
                const base = String(cfg.petUrl || '').replace(/\/+$/, '')
                if (base) {
                  const r = await postJson(`${base}/anim?pet=main&surface=desktop`, { name: anim, surface: 'desktop', noMove: true }, 8000)
                  log(cfg.logPath, `气泡+动作 ${anim} → ${r.status} ${r.body}`)
                }
              } catch (e) {
                log(cfg.logPath, `气泡+动作失败: ${e && e.message}`)
              }
            })()
            // 用完就清掉，别让下一轮误用
            globalThis.__petBridgeLastSay = null
          }
        } catch { /* ignore */ }
        return
      }

      if (event.type !== 'assistant/message') return

      // 正文本体；如果这一轮她没有正文（只调了 pet_say），用 pet_say 的文本兜底，
      // 免得桌面上什么都不出。pet_say 自己已经不再弹气泡了（见 tools.js）。
      let text = textOfEvent(event)
      if (!text) {
        const last = globalThis.__petBridgeLastSay
        if (last && typeof last.text === 'string' && last.text !== '' && Date.now() - Number(last.at || 0) < 90000) {
          text = last.text
        }
      }
      if (!text) return
      const { names, clean } = parseTags(text)

      // 【桥的 /chat 在等这一轮】有人等就直接交出去，并标记本轮已消费：
      // 桌宠会自己把回复写进气泡，turn/end 时再弹一次就是重复显示。
      if (deliverReply(sid, clean)) {
        log(cfg.logPath, `reply delivered to bridge: ${clean.slice(0, 30)}`)
        turnState.set(sid, { turn, text: '', consumed: true })
        // [PATCH] /chat 交付路径也要触发暂存的 mood 动画（与 turn/end 弹气泡同因）：
        // 桌宠打字聊的回复在这里交给 /chat 调用方 → 桌宠弹气泡 → 主人此刻在看屏幕。
        try {
          const last = globalThis.__petBridgeLastSay
          if (last && typeof last.anim === 'string' && last.anim !== '' && Date.now() - Number(last.at || 0) < 90000) {
            const anim = last.anim
            log(cfg.logPath, `[chat交付]+动作：${anim}`)
            void (async () => {
              try {
                const base = String(cfg.petUrl || '').replace(/\/+$/, '')
                if (base) {
                  const r = await postJson(`${base}/anim?pet=main&surface=desktop`, { name: anim, surface: 'desktop', noMove: true }, 8000)
                  log(cfg.logPath, `[chat交付]+动作 ${anim} → ${r.status} ${r.body}`)
                }
              } catch (e) {
                log(cfg.logPath, `[chat交付]+动作失败: ${e && e.message}`)
              }
            })()
            globalThis.__petBridgeLastSay = null
          }
        } catch { /* ignore */ }
        return
      }

      // 普通通道（QQ 等）：只记录，等 turn/end 统一弹一次。
      // 同一轮多条消息 → 后到的覆盖前到的，最终只弹最后那条（真正的完整回复）。
      const prev = turnState.get(sid)
      const consumed = prev && prev.turn === turn ? prev.consumed === true : false
      turnState.set(sid, { turn, text, consumed })
      return

    } catch (e) {
      log(opt.getConfig()?.logPath, `dispatcher error: ${e && e.message}`)
    }
  })
  return off
}

export const DISPATCH_DEFAULTS = { BUBBLE_MS, ACTION_DELAY_MS, COOLDOWN_MS }
