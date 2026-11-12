/**
 * 桌宠工具（LLM function calling）—— 替代「在正文里塞 `<!--&&动作&&-->` 标记」那套。
 *
 * 为什么是工具：
 *   · 标记方案要模型往聊天里写注解，QQ 里看得见；
 *   · 一轮只能执行第一个标记；移动不弹气泡；动作要等 8.3 秒；
 *   · 名字靠正则猜，写错就被丢。
 *
 * 为什么这里**很薄**：
 *   气泡 / 动画 / 位移都是桌宠的**单槽叶子**，后写的顶掉前一个。谁执行谁排队 ——
 *   排队、等动画播完、算位移时长，全在桌宠端 `server/task-queue.js` 里做。
 *   这里只负责「把要做的事丢过去，等它回来」，一次 HTTP 调用，返回即代表已做完。
 *   好处：插件不用猜动画时长（猜短了就是「跳到一半被顶掉」），也不会越来越重。
 *
 * 注册方式与 dsh-qqbot 的 qqbot_send_file 同一套：
 *   const tools = ctx.get('tools'); tools.register({ name, description, parameters, output, execute })
 */

// 桌宠的写接口要求 x-dsh-pet-token；这里必须**每次现取**，不能缓存 ——
// 桌宠每次重启都会换令牌（standalone-runtime.json 的 mtime 变，petToken 自动重读）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { petToken } from './pet-auth.js'

const ACTION_CACHE_MS = 60_000

/**
 * 桌面「所有显示器工作区并集」的外接矩形像素尺寸（本机实测 6840×1920）。
 *
 * 为什么必须有它：dsh-pet 的 /position 是**分轴归一化**——
 *   x 除以 hull 宽、y 除以 hull 高。所以"走 500px"必须分别换算成
 *   500/6840 与 500/1920；只把同一个比例加到两轴，竖向只走 58px
 *   （0.03×1920），屏幕上就成扁长方形了。
 * 这正是 2026-11-11 那次"8 方向正方形"测试的做法：
 *   $HULLW=6840; $HULLH=1920; $dx=$R/$HULLW; $dy=$R/$HULLH（R=500px）
 */
const HULL_W = 6840
const HULL_H = 1920

/**
 * 虚拟桌面外接矩形（像素）：{ x, y, w, h }。
 *
 * 为什么需要：/pose 与 /position 的归一化坐标以**虚拟桌面左上角为 0**，
 * 而这台机器的原点是 (0, -489)（副屏在主屏上方）。直接 x*6840 得到的不是屏幕像素，
 * 所以对外回报坐标时必须把原点加回去，否则显示/落点会"怪"。
 * 首次用到时用 pwsh 读一次，缓存 10 分钟；读不到就退回常量（原点 0）。
 */
let hullCache = { at: 0, x: 0, y: 0, w: HULL_W, h: HULL_H }
function hullRect() {
  const now = Date.now()
  if (now - hullCache.at < 10 * 60 * 1000 && hullCache.at !== 0) return hullCache
  try {
    const ps =
      'Add-Type -AssemblyName System.Windows.Forms;' +
      '$v=[System.Windows.Forms.SystemInformation]::VirtualScreen;' +
      'Write-Output ($v.X.ToString()+" "+$v.Y.ToString()+" "+$v.Width.ToString()+" "+$v.Height.ToString())'
    const out = spawnSync('pwsh', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 15000 })
    const m = String(out.stdout || '').trim().match(/(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)/)
    hullCache = m
      ? { at: now, x: Number(m[1]), y: Number(m[2]), w: Math.max(1, Number(m[3])), h: Math.max(1, Number(m[4])) }
      : { at: now, x: 0, y: 0, w: HULL_W, h: HULL_H }
  } catch {
    hullCache = { at: now, x: 0, y: 0, w: HULL_W, h: HULL_H }
  }
  return hullCache
}

/**
 * 走 / 跑的自动分界：**主屏宽度的一半**（主人 2026-11-11 定的口径）。
 * 主屏 2560px → 1280px：
 *   ≤1280px  → 走（开心小跑 descend，110px/s）
 *   >1280px  → 跑（侧身急躁跑 chase，240px/s）
 * 换机器改这里；显式传 gait 时以 gait 为准。
 */
const PRIMARY_W = 2560

const RUN_THRESHOLD_PX = PRIMARY_W / 2

/** 最近一次 pet_say 的时间戳（0 = 从没调过）。投递器靠它决定要不要兜底弹气泡。 */
let lastSayAt = 0

/**
 * 最近一次"绑定会话（QQ/小鱼那条）"开始一轮的时间。
 *
 * 为什么需要：DSH 的 tools 注册是**全局**的，任何新会话都能在工具列表里看到
 * pet_say / pet_action / pet_move。实测后果：随手新建一个会话，模型会自己演成
 * 「我是你的桌宠——大肥鱼」并真的去调 pet_say，拿桌宠当自己的嘴。
 * 所以我们在这里记一个"当前这一轮是不是绑定会话"，工具执行前核对；
 * 不是绑定会话就直接拒绝（并且不改动桌面）。
 */
let boundTurnAt = 0

/** 由 index.js 的 agent/pre-step 钩子每次调用：这一轮是不是绑定的桌宠会话 */
export function noteTurnBound(isBound) {
  boundTurnAt = isBound ? Date.now() : 0
}

/** 由 index.js 注入：判断"这个 agent 是不是绑定了桌宠的那个会话" */
  let isBoundAgent = null

  /**
   * 非绑定会话调用桌宠工具时抛这个错（消息会显示给用户）。
   *
   * execute 的第二个参数里带 agent（实测 ctx 形状：token,callId,rootCallId,name,signal,agent,...），
   * 所以这里能精确判断"调用方是不是绑定的那个会话"，不靠时间窗猜。
   */
  function requireBound(ctx, name) {
    let ok = false
    try {
      ok = typeof isBoundAgent === 'function' ? isBoundAgent(ctx && ctx.agent) === true : false
    } catch {
      ok = false
    }
    if (!ok) {
      throw new Error(
        `${name}: 这个工具只对"绑定了桌宠的会话"生效（比如 QQ 那条对话），` +
          '当前会话没有绑定桌宠，请不要调用它，也不要扮演桌宠。',
      )
    }
  }
export const getLastPetSayAt = () => lastSayAt

/**
 * mood → 真实动画名。
 *
 * 为什么需要：dsh-pet 0.4.7 的 /anim **会校验名字**（无效名回 unknown-animation 且不写叶子），
 * 而 mood 里的 20 个词（开心/元气/害羞…）都不是动画名 —— 之前直接拿 mood 去调 /anim，
 * 每一次都静默失败，于是 pet_say 变成"只说话、不动"。这张表把它们映射到真实存在的动作。
 * 右侧名字都经 /anim 实测通过（2026-11-11）。
 */
export const MOOD_ANIM = {
  开心: '点击回应-开心跃动',
  元气: '点击回应-元气挥手',
  热情: '点击回应-元气挥手',
  得意: '点击回应-开心跃动',
  害羞: '点击回应-害羞惊讶',
  惊讶: '点击回应-害羞惊讶',
  委屈: '点击回应-害羞惊讶',
  被吓到: '被吓一跳',
  生气: '点击回应-傲娇生气',
  傲娇: '点击回应-傲娇生气',
  痒: '点击回应-挠痒咯咯笑',
  想笑: '点击回应-挠痒咯咯笑',
  困: '哈欠连天',
  无聊: '东张西望',
  好奇: '东张西望',
  放松: '摇扇纳凉',
  撒娇: '女仆屈膝礼仪',
  感动: '女仆屈膝礼仪',
  馋: '吃大闸蟹',
  尴尬: '照镜子',
}

// 8 个方位 + center（回常用位置）+ toward（原地朝他跑来，不位移）
const MOVE_DIRS = [
  'left', 'right', 'up', 'down',
  'up-left', 'up-right', 'down-left', 'down-right',
  'center',
  // 注意：toward 已移除。它是**动作**（原地漂浮踏步，窗口不动），不是移动方向。
  // 撒娇 / 要抱抱 / 凑近说话 → 用 pet_action('原地漂浮踏步')。
]

/** 一次 fetch，带超时；失败返回 { ok:false }，绝不抛到 QQ 链路里 */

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
    const res = await fetch(petBase.replace(/\/+$/, '') + '/config', { signal: AbortSignal.timeout(3000) })
    const j = await res.json()
    speakCacheValue = j && j.main ? j.main.voiceEnabled === true : false
  } catch {
    speakCacheValue = false
  }
  return speakCacheValue
}

async function req(url, opts = {}, timeoutMs = 5000) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  // 令牌头：桌宠对写操作强制校验，缺了会回 {"error":"请从桌宠菜单重新打开设置"}
  const token = petToken()
  const headers = { ...(opts.headers || {}), ...(token ? { 'x-dsh-pet-token': token } : {}) }
  try {
    const res = await fetch(url, { ...opts, headers, signal: ctrl.signal })
    const text = await res.text()
    let json = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    return { ok: res.ok, status: res.status, json, text }
  } catch (e) {
    return { ok: false, status: 0, json: null, text: String((e && e.message) || e) }
  } finally {
    clearTimeout(timer)
  }
}

function postJson(url, body, timeoutMs) {
  return req(
    url,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    },
    timeoutMs,
  )
}

/**
 * 注册桌宠工具。
 * @param {object} ctx cordis ctx
 * @param {{getConfig: () => object, log: (line: string) => void}} opt
 * @returns {boolean} 是否注册成功
 */
export function registerPetTools(ctx, opt) {
  const getConfig = opt.getConfig
  isBoundAgent = typeof opt.isBoundAgent === 'function' ? opt.isBoundAgent : null
  const log = opt.log || (() => {})

  const tools = typeof ctx.get === 'function' ? ctx.get('tools') : null
  if (!tools || typeof tools.register !== 'function') {
    log('tools 服务不可用：跳过桌宠工具注册（会退回标记方案）')
    return false
  }

  // 诊断（一次性）：tools 服务暴露了哪些能力，看能否按会话限制工具可见性
  try {
    const own = Object.keys(tools)
    const proto = Object.getOwnPropertyNames(Object.getPrototypeOf(tools) || {}).filter((k) => k !== 'constructor')
    log(`tools API 面：own=[${own.join(',')}] proto=[${proto.join(',')}] register(${typeof tools.register === 'function' ? tools.register.length : '?'})`)
    for (const k of ['register', 'restrict', 'guard', 'scoped', 'view', 'definitions', 'executable']) {
      try {
        const fn = tools[k]
        log(`  ${k} typeof=${typeof fn} arity=${typeof fn === 'function' ? fn.length : '-'}`)
      } catch { /* ignore */ }
    }
  } catch (e) {
    log('tools API 面读取失败：' + String((e && e.message) || e))
  }

  const petBase = () => {
    const cfg = getConfig() || {}
    return String(cfg.petUrl || '').replace(/\/+$/, '')
  }

  // ---------------------------------------------------------------- 动作清单缓存
  let cache = { at: 0, actions: [], memes: [] }
  const loadLists = async () => {
    const now = Date.now()
    if (now - cache.at < ACTION_CACHE_MS && cache.actions.length) return cache
    const r = await req(petBase() + '/config')
    const conf = (r.json && (r.json.config || r.json)) || null
    // /config 的形状是 { main: { animations, memes, ... } }（键就是宠物 id），也兼容 { pets: [ {...} ] }
    const pet =
      (conf && Array.isArray(conf.pets) && conf.pets[0]) ||
      (conf && conf.main) ||
      conf ||
      {}
    const names = new Set()
    const addName = (x) => {
      if (typeof x === 'string' && x) names.add(x)
      else if (x && typeof x.name === 'string' && x.name) names.add(x.name)
      else if (x && Array.isArray(x.actions)) for (const y of x.actions) addName(y)
    }
    for (const v of Object.values(pet.animations || {})) {
      if (Array.isArray(v)) for (const x of v) addName(x)
      else if (v && Array.isArray(v.actions)) for (const x of v.actions) addName(x)
    }
    cache = { at: now, actions: [...names], memes: Object.keys(pet.memes || {}) }
    return cache
  }

  const ok = (obj) => ({ ok: true, ...obj })

  // ---------------------------------------------------------------- 优先级调度
  // 同一轮里模型可能连发多个工具，到达顺序不一定合理（先 move 后 say 就成了
  // 「跑到一半停下来说句话再接着跑」）。这里先攒一小会儿，再按优先级重排：
  //   说话(0) → 动作(1) → 表情(2) → 移动(3)
  // 于是永远是「先开口，再动」，移动垫底。执行本身仍然串行（桌宠端也在排队）。
  const PRIORITY = { say: 0, action: 1, meme: 2, move: 3 }
  const GATHER_MS = 150
  let buffer = []
  let timer = null
  let running = false

  const flush = async () => {
    timer = null
    if (running) return
    running = true
    try {
      while (buffer.length) {
        const batch = buffer
          .map((t, i) => ({ t, i }))
          .sort((a, b) => a.t.priority - b.t.priority || a.i - b.i)
          .map((x) => x.t)
        buffer = []
        for (const t of batch) {
          try {
            t.resolve(await t.run())
          } catch (e) {
            t.reject(e)
          }
        }
      }
    } finally {
      running = false
      if (buffer.length && !timer) timer = setTimeout(flush, GATHER_MS)
    }
  }

  const schedule = (priority, run) =>
    new Promise((resolve, reject) => {
      buffer.push({ priority, run, resolve, reject })
      if (!running && !timer) timer = setTimeout(flush, GATHER_MS)
    })

  /**
   * 把一条"任务"翻译成 dsh-pet 0.4.7 的真实接口再发出去。
   *
   * 为什么不能再打 /task：那个聚合任务接口是**旧版（0.3.8 fork）**的，0.4.7 里不存在。
   * 打过去会落到别的路由上，返回像「expected /dsh-pet-7340/thumb/<petId>/<file>」这种
   * 完全不相干的报错 —— 表现就是"她调工具永远失败"。
   *
   * 0.4.7 的对应关系：
   *   say   → POST /broadcast  {text, duration, surface}
   *   meme  → POST /broadcast  {text, image, duration, surface}（表情包贴在气泡里）
   *   action→ POST /anim       {name, surface}（开始播；排队由桌宠端自己管）
   *   move  → POST /position   {x, y, mode, duration, surface}
   * 三个写接口都**必须显式带 surface**，否则 400。
   */
  const SURFACE = 'desktop'
  const petQuery = (path) => petBase() + path + '?pet=main&surface=' + SURFACE

  const runTask = async (task, timeoutMs) => {
    const kind = String(task && task.kind)
    let r
    if (kind === 'say') {
      // pet_say 只演动作，**不弹气泡**。
      // 原因：气泡正文一律以那一轮的【完整回复】为准；如果 pet_say 也弹一次，
      // 桌面上就会先出短句、几秒后再被完整段落覆盖 —— 主人看到的是"说了两遍"。
      // 她整轮只有 pet_say、没有正文时，dispatch.js 会用这里记下的文本兜底（不会哑）。
      try {
        globalThis.__petBridgeLastSay = { text: String(task.text || ''), at: Date.now() }
      } catch {
        /* 记不下来也不影响动作 */
      }
      r = { ok: true, json: { ok: true } }
      // 情绪动作：mood 词不是动画名，先查映射表再调 /anim（无效名会被桌宠拒掉）
      const moodAnim = task.mood ? MOOD_ANIM[task.mood] || '' : ''
      if (moodAnim) {
        try {
          await postJson(petQuery('/anim'), { name: moodAnim, surface: SURFACE }, 8000)
        } catch {
          /* 动作失败不影响其它 */
        }
      } else if (task.mood) {
        log('pet_say: mood「' + task.mood + '」没有对应动画，跳过')
      }
    } else if (kind === 'meme') {
      r = await postJson(petQuery('/broadcast'), {
        text: task.text || task.image,
        image: task.image,
        duration: 8000,
        surface: SURFACE,
      }, timeoutMs)
    } else if (kind === 'action') {
      // facing 只影响朝向（走路方向由它决定）；不给就保持当前朝向
      r = await postJson(petQuery('/anim'), {
        name: task.name,
        surface: SURFACE,
        ...(task.facing === 'left' || task.facing === 'right' ? { facing: task.facing } : {}),
        // noMove：只播动画、不改窗口位置（toward 朝屏幕踏步 / 要抱抱）。
        // 之前这里没透传 → 桌宠照常 tryMove，窗口被随机挪位（实测 -41px）。
        ...(task.noMove === true ? { noMove: true } : {}),
      }, timeoutMs)
    } else if (kind === 'move') {
      // anim 可选：边插值两轴边播这段动画（桌宠补丁 0011 加的 /position 字段）。
      // 竖向/斜向靠它才不会"只漂移不动作"。
      r = await postJson(petQuery('/position'), {
        x: task.x,
        y: task.y,
        mode: task.mode || 'line',
        duration: task.duration,
        surface: SURFACE,
        ...(task.anim ? { anim: task.anim } : {}),
        ...(task.loop === true ? { loop: true } : {}),
      }, timeoutMs)
    } else {
      throw new Error('unknown task kind: ' + kind)
    }
    if (!r.ok || !r.json || r.json.ok !== true) {
      throw new Error(String((r.json && (r.json.message || r.json.reason || r.json.error)) || r.text).slice(0, 160))
    }
    return r.json
  }

  /**
   * [任务4] 等一次播放进终态。
   *
   * 宿主 GET /playback/<id>?wait=ended,cancelled,failed&timeout=10000 是**服务端挂起**，
   * 一次最多等 10s（MAX_PLAYBACK_WAIT_MS），所以这里循环等，直到终态或超过 maxMs。
   * 好处：动作工具返回时动画真的播完了，模型说"我跳完了"才对得上桌面。
   */
  const waitPlaybackEnd = async (playbackId, maxMs) => {
    const t0 = Date.now()
    let status = ''
    while (Date.now() - t0 < maxMs) {
      try {
        const rr = await req(
          petBase() + '/playback/' + encodeURIComponent(playbackId) + '?wait=ended,cancelled,failed&timeout=10000',
        )
        const j = rr && rr.json ? rr.json : null
        if (j && typeof j.status === 'string') {
          status = j.status
          if (status === 'ended' || status === 'cancelled' || status === 'failed') {
            return { finished: status === 'ended', status, ms: Date.now() - t0 }
          }
        }
      } catch {
        /* 网络抖动：继续等 */
      }
    }
    return { finished: false, status: status || 'timeout', ms: Date.now() - t0 }
  }


  // ---------------------------------------------------------------- pet_where（回读）
  /**
   * [新增] 位置回读：让她能「先看我一眼再决定怎么走」。
   *
   * 之前只有方向指令，没有回读 —— 她自己在对话里提过这是"开环控制"：
   * 说往左，但不知道挪没挪、挪到哪、有没有被屏幕边缘挡住。
   * 这里把 /pose 的归一化坐标换算成像素，并把画布尺寸、每步像素一并给她。
   */
  const whereDef = {
    name: 'pet_where',
    description:
      '看一眼桌宠现在在哪：返回归一化坐标、像素坐标、朝向、桌面外接矩形尺寸，以及"一步"对应多少像素。'
      + '想自己规划路线（比如"先走到屏幕右边再回头"）就先用它读位置，再算目标。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          x: { type: 'number' },
          y: { type: 'number' },
          xPx: { type: 'number' },
          yPx: { type: 'number' },
          facing: { type: 'string' },
          hullW: { type: 'number' },
          hullH: { type: 'number' },
          stepWalkPx: { type: 'number' },
          stepRunPx: { type: 'number' },
        },
        required: ['ok', 'x', 'y', 'facing'],
        additionalProperties: false,
      },
      // render(args, res)：第二个参数才是工具返回值（第一个是入参）。
      // 模型只读得到 render 输出的文本，所以坐标必须拼进这里。
      render: (args, res) => {
        const r = res || {}
        const x = r.xPx ?? '?'
        const y = r.yPx ?? '?'
        return [{ type: 'text', text: `桌宠在 (${x}, ${y})px 朝${r.facing ?? '?'}（归一化 x=${r.x ?? '?'} y=${r.y ?? '?'}）` }]
      },
    },
    async execute(args, ctx) {
      requireBound(ctx, 'pet_where')
      const r = await req(petBase() + '/pose?pet=main')
      const pq = (r.json && (r.json.pose || r.json)) || {}
      const x = Number.isFinite(Number(pq.x)) ? Number(pq.x) : 0
      const y = Number.isFinite(Number(pq.y)) ? Number(pq.y) : 0
      const facing = typeof pq.facing === 'string' ? pq.facing : 'left'
      log(`tool pet_where → x=${x.toFixed(3)} y=${y.toFixed(3)} facing=${facing}`)
      const O = hullRect()
      return ok({
        x: Number(x.toFixed(4)),
        y: Number(y.toFixed(4)),
        xPx: Math.round(x * O.w + O.x),
        yPx: Math.round(y * O.h + O.y),
        facing,
        hullW: O.w,
        hullH: O.h,
        stepWalkPx: Math.round(0.03 * O.w),
        stepRunPx: Math.round(0.08 * O.w),
      })
    },
  }


  // ---------------------------------------------------------------- pet_go（绝对坐标导航）
  /**
   * [新增] 让桌宠走到屏幕上的指定位置（归一化 0~1，外接矩形坐标）。
   *
   * 为什么需要它：pet_move 只能"相对走一步"（left/right/up/down…），
   * 想让它"跑到 DSH 窗口那边"这种指令就没法表达。pet_go 收绝对坐标，
   * 距离 ≥420px 自动用奔跑动作并**循环播放**（10 秒的走路/跑步动画转圈播，
   * 跑多远都不断片），到位后收回待机。
   *
   * 用法：先 pet_where 读当前位置 → 算目标 → pet_go 过去 → 再 pet_where 复核。
   */
  const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v)
  const goDef = {
    name: 'pet_go',
    description:
      '让桌宠走到屏幕上的指定位置。x/y 是外接矩形的归一化比例（0~1，左上角起）。'
      + '【必须按这个顺序做，不要猜坐标】'
      + '① 先 pet_where 读当前位置（x/y + 像素 + 画布尺寸）；'
      + '② 用当前位置算目标（相对偏移：dx = Δpx/6840，dy = Δpx/1920）；'
      + '③ 调 pet_go 移动；'
      + '④ 再 pet_where 复核落点，确认没被屏幕边界截断。'
      + '如果目标是"跑到某个窗口/图标旁边"，坐标算不出来时请让主人发一张截图，用图判断目标位置。'
      + '距离 ≥420px 自动跑（螃蟹走路），长距离会循环播放走路/跑步动画直到到达。',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'number', description: '目标中心 x（0~1 归一化，0=左边缘）' },
        y: { type: 'number', description: '目标中心 y（0~1 归一化，0=顶部）' },
        gait: { type: 'string', enum: ['walk', 'run'], description: '强制走还是跑；不填按距离自动（≥420px 跑）' },
      },
      required: ['x', 'y'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          x: { type: 'number' },
          y: { type: 'number' },
          xPx: { type: 'number' },
          yPx: { type: 'number' },
          dxPx: { type: 'number' },
          dyPx: { type: 'number' },
          px: { type: 'number' },
          moved: { type: 'boolean' },
          anim: { type: 'string' },
          loop: { type: 'boolean' },
          error: { type: 'string' },
        },
        required: ['ok'],
        additionalProperties: false,
      },
      render: (args, res) => {
        const r = res || {}
        if (r.ok === false) return [{ type: 'text', text: '走不过去：' + String(r.error ?? '未知原因') }]
        return [{ type: 'text', text: `到位 (${r.xPx ?? '?'}, ${r.yPx ?? '?'})px，位移Δ(${r.dxPx ?? '?'}, ${r.dyPx ?? '?'})px，动画=${r.anim ?? '?'}${r.loop ? '（循环）' : ''}` }]
      },
    },
    async execute(args, ctx) {
      requireBound(ctx, 'pet_go')
      return schedule(PRIORITY.move, async () => {
        try {
          // 桥里没有 api 对象（那是旧 plugin/lib 的东西）：位置一律走 /pose
          // 起点要"稳定采样"：/pose 走节流快照，刚下过位置命令时可能还读到上一拍，
          // 那样算出来的 Δpx 是假的（实测近距那次 Δ 写 (321,0)、真值是 (-363,480)）。
          const readPose = async () => {
            const r0 = (await req(petBase() + '/pose?pet=main')).json || {}
            return r0.pose || r0
          }
          let before = await readPose()
          for (let i = 0; i < 6; i += 1) {
            await new Promise((r) => setTimeout(r, 250))
            const q = await readPose()
            if (Number(q.x) === Number(before.x) && Number(q.y) === Number(before.y)) break
            before = q
          }
          if (!Number.isFinite(Number(before.x))) return ok({ ok: false, error: '读不到当前位置' })
          const O = hullRect()
          const tx = clamp01(Number(args.x))
          const ty = clamp01(Number(args.y))
          if (!Number.isFinite(tx) || !Number.isFinite(ty)) return ok({ ok: false, error: 'x/y 必须是 0~1 的数字' })
          const dxPx = (tx - before.x) * O.w
          const dyPx = (ty - before.y) * O.h
          const px = Math.hypot(dxPx, dyPx)
          if (px < 8) return ok({ x: Number(before.x.toFixed(4)), y: Number(before.y.toFixed(4)), xPx: Math.round(before.x * O.w + O.x), yPx: Math.round(before.y * O.h + O.y), dxPx: 0, dyPx: 0, px: 0, moved: false, anim: '' })
          // 主人 2026-11-11 定：导航不分走/跑，只用【侧身急躁跑】（循环）。
          // 开心小跑不是循环动作，长距离会断片，已从导航里移除。
          const anim = '侧身急躁跑'
          const perSec = 240
          const duration = Math.round(Math.min(60000, Math.max(600, (px / perSec) * 1000)))
          // 必须走 runTask：/position 的 anim + loop 字段要一起发（api.position 只发 x/y/mode/duration）
          await runTask(
            {
              kind: 'move',
              x: Number(tx.toFixed(5)),
              y: Number(ty.toFixed(5)),
              mode: 'line',
              duration,
              anim,
              loop: true,
            },
            60000,
          )
          // 位移由渲染端按动画/距离驱动，这里轮询到稳定再回报
          let ax = before.x
          let ay = before.y
          let stable = 0
          let last = ''
          for (let i = 0; i < 120; i += 1) {
            await new Promise((r) => setTimeout(r, 300))
            const qr = (await req(petBase() + '/pose?pet=main')).json || {}
            const q = qr.pose || qr
            if (!Number.isFinite(Number(q.x))) continue
            ax = Number(q.x)
            ay = Number(q.y)
            const key = ax.toFixed(4) + '|' + ay.toFixed(4)
            if (key === last) stable += 1
            else stable = 0
            last = key
            const done = Math.hypot((ax - tx) * O.w, (ay - ty) * O.h) < 24
            if (done && stable >= 2) break
          }
          const rx = Number(ax.toFixed(4))
          const ry = Number(ay.toFixed(4))
          log(`tool pet_go → (${rx}, ${ry}) Δ(${Math.round((rx - before.x) * O.w)}, ${Math.round((ry - before.y) * O.h)})px ${anim}`)
          return ok({
            x: rx,
            y: ry,
            xPx: Math.round(rx * O.w + O.x),
            yPx: Math.round(ry * O.h + O.y),
            dxPx: Math.round((rx - before.x) * O.w),
            dyPx: Math.round((ry - before.y) * O.h),
            px: Math.round(px),
            moved: Math.abs(rx - before.x) > 0.002 || Math.abs(ry - before.y) > 0.002,
            anim,
            loop: px >= 200,
          })
        } catch (error) {
          return ok({ ok: false, error: String((error && error.message) || error) })
        }
      })
    },
  }


  // ---------------------------------------------------------------- pet_screenshot（看图能力）
  /**
   * [新增] 截整个虚拟桌面（多屏拼接）→ 存 PNG → 返回路径 + 像素↔坐标换算规则。
   *
   * 为什么需要：主人要的是"让她自己判断抖音窗口在哪、自己跑过去"，
   * 不是主人给坐标。她的会话里已经有 read_image（实测能看图），
   * 所以走「截图 → read_image 看 → 换算坐标 → pet_go」这条闭环。
   *
   * 坐标口径：截图覆盖虚拟桌面外接矩形 = pet_go 的归一化空间。
   *   normalizedX = 图像像素 x / HULL_W
   *   normalizedY = 图像像素 y / HULL_H
   * （HULL_W=6840 / HULL_H=1920，与 /position、/pose 完全一致）
   */
  const shotDef = {
    name: 'pet_screenshot',
    description:
      '截一张整个桌面（所有显示器拼接）的图，返回 PNG 路径和坐标换算规则。'
      + '想看屏幕上的窗口在哪（比如"抖音窗口右边"），就先用它截图，再用 read_image 看这张图判断位置，'
      + '然后按 normalizedX = 像素x/6840、normalizedY = 像素y/1920 换算成 pet_go 的坐标。'
      + '图尺寸就是 6840×1920 的虚拟桌面（可能按比例缩放时以返回的 width/height 为准）。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          path: { type: 'string' },
          width: { type: 'number' },
          height: { type: 'number' },
          hullW: { type: 'number' },
          hullH: { type: 'number' },
          error: { type: 'string' },
        },
        required: ['ok'],
        additionalProperties: false,
      },
      render: (args, res) => {
        const r = res || {}
        return [{ type: 'text', text: r.ok ? '已截图：' + String(r.path) + '（用 read_image 看）' : '截图失败：' + String(r.error ?? '未知') }]
      },
    },
    async execute(args, ctx) {
      requireBound(ctx, 'pet_screenshot')
      return schedule(PRIORITY.move, async () => {
        try {
          const dir = path.join(os.tmpdir(), 'dsh-pet-shots')
          fs.mkdirSync(dir, { recursive: true })
          const stamp = Date.now()
          const file = path.join(dir, 'shot-' + stamp + '.jpg')
          // 抓整块虚拟桌面 → 压成 JPEG q85（PNG 6.5MB/张太重，JPEG 约 0.5~1MB）
          // 尺寸上限 3840 宽：够看清窗口，又不至于 huge。
          const ps = [
            'Add-Type -AssemblyName System.Windows.Forms, System.Drawing;',
            '$v=[System.Windows.Forms.SystemInformation]::VirtualScreen;',
            '$bmp=New-Object System.Drawing.Bitmap($v.Width,$v.Height);',
            '$g=[System.Drawing.Graphics]::FromImage($bmp);',
            '$g.CopyFromScreen($v.X,$v.Y,0,0,$bmp.Size);',
            '$maxW=3840;',
            'if($v.Width -gt $maxW){$s=$maxW/$v.Width;$nw=[int]($v.Width*$s);$nh=[int]($v.Height*$s);',
            ' $small=New-Object System.Drawing.Bitmap($nw,$nh);',
            ' $g2=[System.Drawing.Graphics]::FromImage($small);',
            ' $g2.InterpolationMode=[System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic;',
            ' $g2.DrawImage($bmp,0,0,$nw,$nh);',
            ' $small.Save("' + file.replace(/\\/g, '\\\\') + '",[System.Drawing.Imaging.ImageFormat]::Jpeg);',
            ' $g2.Dispose();$small.Dispose(); $ow=$nw; $oh=$nh;',
            '} else {',
            ' $bmp.Save("' + file.replace(/\\/g, '\\\\') + '",[System.Drawing.Imaging.ImageFormat]::Jpeg); $ow=$v.Width; $oh=$v.Height;',
            '}',
            '$g.Dispose();$bmp.Dispose();',
            'Write-Output ($ow.ToString() + "x" + $oh.ToString())',
          ].join(' ')
          const out = spawnSync('pwsh', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 40000 })
          if (!fs.existsSync(file)) {
            return ok({ ok: false, error: '截图失败：' + String(out.stderr || out.stdout || '').slice(0, 200) })
          }
          const size = String(out.stdout || '').trim().match(/(\d+)x(\d+)/)
          const width = size ? Number(size[1]) : HULL_W
          const height = size ? Number(size[2]) : HULL_H
          // 清理：按修改时间保留最近 3 张；超过 1 小时的也删掉（截图只是临时看一眼）
          try {
            const now = Date.now()
            const files = fs
              .readdirSync(dir)
              .filter((f) => /\.(png|jpe?g)$/i.test(f))
              .map((f) => {
                const fp = path.join(dir, f)
                let mtime = now
                try { mtime = fs.statSync(fp).mtimeMs } catch { /* ignore */ }
                return { f, fp, mtime }
              })
              .sort((a, b) => b.mtime - a.mtime)
            files.forEach((item, idx) => {
              const tooOld = now - item.mtime > 60 * 60 * 1000
              if (idx >= 3 || tooOld) { try { fs.rmSync(item.fp, { force: true }) } catch { /* ignore */ } }
            })
          } catch { /* 清理失败不影响本次截图 */ }
          log('tool pet_screenshot → ' + file + ' (' + width + 'x' + height + ')')
          return ok({ path: file, width, height, hullW: HULL_W, hullH: HULL_H })
        } catch (error) {
          return ok({ ok: false, error: String((error && error.message) || error) })
        }
      })

    },
  }

  // ---------------------------------------------------------------- pet_say
  const sayDef = {
    name: 'pet_say',
    description:
      '让桌面上的桌宠（你的克隆体）说一句话：弹出气泡并（开着语音时）读出来。'
      + '只影响桌面，不改变 QQ 里的回复内容。想让她说点什么就用它——不要往正文里写尖括号标记。'
      + '调用会等到气泡出现再返回。'
      + ' 只有在系统提示里明确写了「桌宠规则」的会话才该调用它；其它会话请忽略这个工具，也不要扮演桌宠。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要说的话，一句，50 字以内' },
        duration_ms: { type: 'integer', description: '气泡停留毫秒数，默认 10000' },
        bubble_only: {
          type: 'boolean',
          description: 'true = 只弹气泡、不切换动画（被戳之后回话要用它，否则会打断正在播的点击动画）',
        },
        mood: {
          type: 'string',
          enum: ['开心', '害羞', '生气', '傲娇', '痒', '想笑', '元气', '热情', '困', '委屈', '被吓到', '得意', '撒娇', '馋', '好奇', '惊讶', '无聊', '感动', '放松', '尴尬'],
          description: '这句话的情绪（选一个）。桌面会据此演一段匹配的动作；不填就随机播碎碎念动作。',
        },
      },
      required: ['text'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, said: { type: 'string' } },
        required: ['ok', 'said'],
        additionalProperties: false,
      },
      render: (args) => [{ type: 'text', text: `桌宠说：${String(args.text || '').slice(0, 60)}` }],
    },
    async execute(args, ctx) {
      try {
        if (ctx && !globalThis.__petBridgeCtxLogged) {
          globalThis.__petBridgeCtxLogged = true
          log('execute ctx 形状：' + String(Object.keys(ctx || {}).join(',')).slice(0, 200))
        }
      } catch { /* ignore */ }
      requireBound(ctx, 'pet_say')
      const text = String((args && args.text) || '').trim()
      if (!text) throw new Error('pet_say: text 不能为空')
      const duration = Number(args.duration_ms) > 0 ? Number(args.duration_ms) : 10000
      return schedule(PRIORITY.say, async () => {
        const bubbleOnly = args && args.bubble_only === true
        const mood = args && typeof args.mood === 'string' ? args.mood.trim() : ''
        await runTask({ kind: 'say', text, duration, anim: !bubbleOnly, ...(mood ? { mood } : {}) }, 20000)
        lastSayAt = Date.now()
        log(`tool pet_say → ${text.slice(0, 30)}${mood ? '  [mood=' + mood + ']' : '  [无 mood]'}`)
        return ok({ said: text })
      })
    },
  }

  // ---------------------------------------------------------------- pet_action
  const actionDef = {
    name: 'pet_action',
    description:
      '让桌宠演一个动作或表情包（跳舞、伸懒腰、吃东西、生气……）。'
      + '名字见规则里的清单，原样用（记不全也能模糊匹配）。'
      + '调用会在桌宠接受后立刻返回，动画在桌面自己播完。'
      + ' 只有在系统提示里明确写了「桌宠规则」的会话才该调用它；其它会话请忽略这个工具，也不要扮演桌宠。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: '动作名或表情包名' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          kind: { type: 'string' },
          finished: { type: 'boolean' },
          status: { type: 'string' },
          waitedMs: { type: 'number' },
        },
        required: ['ok', 'action', 'kind'],
        additionalProperties: false,
      },
      render: (args, res) => {
        const r = res || {}
        const done = r.finished === true
        return [{ type: 'text', text: `桌宠演完：${String(r.action || args.action || '')}${done ? `（已播完，用时 ${Math.round((r.waitedMs || 0) / 100) / 10}s）` : `（未确认播完：${r.status || '未知'}`}` }]
      },
    },
    async execute(args, ctx) {
      requireBound(ctx, 'pet_action')
      const name = String((args && args.action) || '').trim()
      if (!name) throw new Error('pet_action: action 不能为空')
      const lists = await loadLists()
      const all = [...lists.actions, ...lists.memes]
      let resolved = all.includes(name) ? name : ''
      if (!resolved) {
        const fuzzy = all.filter((x) => x.includes(name) || name.includes(x))
        if (fuzzy.length === 1) resolved = fuzzy[0]
        else if (fuzzy.length > 1) {
          throw new Error(`pet_action: 「${name}」有多个候选：${fuzzy.slice(0, 8).join('、')}，请说准确一点`)
        }
      }
      if (!resolved) {
        throw new Error(`pet_action: 没有「${name}」。可用动作举例：${lists.actions.slice(0, 10).join('、')} …`)
      }
      // 表情包走 meme（贴在气泡里），动画走 action
      const isMeme = lists.memes.includes(resolved) && !lists.actions.includes(resolved)
      return schedule(isMeme ? PRIORITY.meme : PRIORITY.action, async () => {
        const r = isMeme
          ? await runTask({ kind: 'meme', image: resolved, text: resolved }, 20000)
          : await runTask({ kind: 'action', name: resolved }, 30000)
        log(`tool pet_action ${resolved} (${isMeme ? 'meme' : 'animation'}) → ${JSON.stringify(r).slice(0, 80)}`)
        // [任务4] 动画要等真播完：/anim 回 playbackId，挂 /playback/{id} 等终态
        const playbackId = r && typeof r.playbackId === 'string' ? r.playbackId : ''
        if (playbackId && !isMeme) {
          const w = await waitPlaybackEnd(playbackId, 90000)
          log(`tool pet_action 播完 ${resolved} status=${w.status} ${w.ms}ms`)
          return ok({ action: resolved, kind: 'animation', finished: w.finished, status: w.status, waitedMs: w.ms })
        }
        return ok({ action: resolved, kind: isMeme ? 'meme' : 'animation' })
      })
    },
  }

  // ---------------------------------------------------------------- pet_move
  const moveDef = {
    name: 'pet_move',
    description:
      '让桌宠走到别的位置。left/right 会带着走路（远距离用奔跑）动画，往哪走就朝哪；'
      + 'up/down 上下、四个斜向；center 回到常用位置。'
      + '调用会等这一步走完再返回，所以连走几步是"一步一步"，不会一次飞出去。'
      + '走不出当前这块屏（边界由桌宠按真实显示器决定）；返回 moved=false 表示被屏幕边缘挡住了。'
      + '注意：撒娇 / 要抱抱 / 朝他跑来 不是移动 —— 那是动作，用 pet_action 传「原地漂浮踏步」。',
    parameters: {
      type: 'object',
      properties: {
        direction: {
          type: 'string',
          enum: MOVE_DIRS,
          description:
            'left/right 左右、up/down 上下、up-left/up-right/down-left/down-right 斜着走；'
            + 'center 回常用位置。撒娇/要抱抱请用 pet_action，不是这个工具',
        },
        distance: {
          type: 'number',
          description: '步长（占桌面宽度比例，0.01~0.12）。不给则按步态取默认：走 0.03≈205px、跑 0.08≈547px；≥420px 也会自动跑',
        },
        gait: {
          type: 'string',
          enum: ['walk', 'run'],
          description: '步态：walk 走 / run 跑。不填按距离自动选（≥420 像素自动跑）。主人说「跑」时必须传 run，说「走」时传 walk——否则动作会对不上',
        },
      },
      required: ['direction'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          direction: { type: 'string' },
          x: { type: 'number' },
          y: { type: 'number' },
          moved: { type: 'boolean' },
          anim: { type: 'string' },
          xPx: { type: 'number' },
          yPx: { type: 'number' },
          dxPx: { type: 'number' },
          dyPx: { type: 'number' },
        },
        required: ['ok', 'direction', 'moved'],
        additionalProperties: false,
      },
      // 同样用 res：把真实像素位移、落点、动画名说清楚，模型才能闭环
      render: (args, res) => {
        const r = res || {}
        if (r.ok === false) return [{ type: 'text', text: '移动没成功：' + String(r.error ?? r.reason ?? '未知原因') }]
        const d = r.direction ?? args.direction ?? ''
        const px = `Δ(${r.dxPx ?? '?'}, ${r.dyPx ?? '?'})px`
        const at = r.xPx !== undefined ? `，落点(${r.xPx}, ${r.yPx})px` : ''
        const anim = r.anim ? `，动画=${r.anim}` : ''
        return [{ type: 'text', text: `往${d}移动 ${px}${at}${anim}${r.moved === false ? '（被屏幕边缘挡住）' : ''}` }]
      },
    },
    async execute(args, ctx) {
      const dir = String((args && args.direction) || '').trim()
      if (!MOVE_DIRS.includes(dir)) throw new Error(`pet_move: direction 必须是 ${MOVE_DIRS.join('/')}`)
      // 没给 distance 时按步态取默认：走 0.03(≈205px) / 跑 0.08(≈547px)。
      // 为什么：之前默认恒为 0.03，于是"跑"只是换了动画、距离和走几乎一样
      // （实测走 -180px / 跑 -205px），看起来就是"分不清跑和走"。
      const O = hullRect()
      const gaitIn = args && typeof args.gait === 'string' ? args.gait.trim() : ''
      const defaultStep = gaitIn === 'run' ? 0.08 : 0.03
      const step = Math.min(0.12, Math.max(0.01, Number(args.distance) > 0 ? Number(args.distance) : defaultStep))

      // toward 已从移动里移除（它是动作不是移动）：给出明确指引，不走移动逻辑
      if (dir === 'toward') {
        throw new Error(
          'toward 不是移动方向：撒娇/要抱抱/朝他跑来 请用 pet_action({ action: "原地漂浮踏步" })，那个动作窗口不动',
        )
      }

      // 所有方向统一走 /position + anim：**边插值两轴、边播动画**。
      //
      // 为什么不再分「横向用走路系统、其余滑移」：
      //   0.4.7 的走路系统（client/pet/motion/walk.ts）只插值 X（Y 恒取起始值），
      //   竖向/斜向根本没有对应动画，写 anim 叶子只会横向乱走、竖向完全不动。
      //   旧加强版（0.3.8 fork）的做法是 moveByAnimation(rx, ry, animName)：
      //   两轴都插值 + 同时播一段动画。我们在 /position 上补了 anim 字段复现它
      //   （补丁 0011），所以这里统一成一条路：
      //     竖直（上/下）→ 原地漂浮踏步（面朝屏幕的踏步，最像"飘过去"）
      //     水平/斜向    → 螃蟹走路（侧面走路）
      //     center      → 纯位移、不播动画（回常用位置不该有走路动作）
      //   时长按 150px/s（竖直，旧版同速）/ 110px/s（水平）换算，夹在 0.8~8 秒。
      const pose0 = await req(petBase() + '/pose?pet=main')
      const p0 = (pose0.json && (pose0.json.pose || pose0.json)) || {}
      const before = {
        x: Number.isFinite(Number(p0.x)) ? Number(p0.x) : 0.16,
        y: Number.isFinite(Number(p0.y)) ? Number(p0.y) : 0.72,
      }
      // step 是"占桌面宽度的比例"（0.03 ≈ 205px）→ 先换像素，再按两轴各自的分母换算
      const stepPx = step * O.w
      const dx = (dir.includes('left') ? -1 : dir.includes('right') ? 1 : 0) * (stepPx / O.w)
      const dy = (dir.includes('up') ? -1 : dir.includes('down') ? 1 : 0) * (stepPx / O.h)
      const isCenter = dir === 'center'
      const targetX = isCenter ? 0.16 : Math.min(Math.max(before.x + dx, 0), 1)
      const targetY = isCenter ? 0.6 : Math.min(Math.max(before.y + dy, 0), 1)
      const ratioDist = Math.hypot(targetX - before.x, targetY - before.y) // 仅 center 用
      const vertical = Math.abs(targetY - before.y) * O.h > Math.abs(targetX - before.x) * O.w * 1.5
      // 归一化比例 → 像素：本机 hull 宽 6840（约值，只用来换算时长，不用于落点）
      const px = Math.hypot((targetX - before.x) * O.w, (targetY - before.y) * O.h)
      // 步态：gait 优先，其次按像素距离自动（≥420px 跑）。必须在 speed/animName 之前声明
      const gait = args && typeof args.gait === 'string' ? args.gait.trim() : ''
      const wantRun = gait === 'run' || (gait !== 'walk' && px > RUN_THRESHOLD_PX)
      const speed = vertical ? 150 : wantRun ? 240 : 110
      const duration = isCenter ? 900 : Math.round(Math.min(8000, Math.max(800, (px / speed) * 1000)))
      // 走 / 跑：竖直只有「原地漂浮踏步」一种（面朝屏幕踏步，距离远也只是快一点），
      // 水平与斜向按距离选 —— 与旧加强版一致（events.js:487 distPx >= 420 用奔跑）。
      // 动画选择优先级（2026-11-11 修正：之前 vertical 优先，导致"往上跑"仍播踏步、看不出跑）
      //   center            → 不播动画（归位不该有走路动作）
      //   run（gait=run 或 ≥420px）→ 原地左转奔跑       ← 跑永远用奔跑动画，竖直也一样
      //   竖直（上/下）      → 原地漂浮踏步             ← 朝屏幕踏步：主人说"正上正下可以用"
      //   其余               → 螃蟹走路
      const animName = isCenter
        ? ''
        // 主人 2026-11-11 22:52 重新分配（一次性）：
        //   走：水平/斜向 开心小跑；上下 原地漂浮踏步
        //   跑：水平/斜向 螃蟹走路；上下 开心小跑
        : wantRun
          ? vertical
            ? '开心小跑'
            : '螃蟹走路'
          : vertical
            ? '原地漂浮踏步'
            : '开心小跑'

      return schedule(PRIORITY.move, async () => {
        await runTask(
          {
            kind: 'move',
            x: Number(targetX.toFixed(4)),
            y: Number(targetY.toFixed(4)),
            mode: 'line',
            duration,
            ...(animName ? { anim: animName } : {}),
          },
          20000,
        )
        // 轮询到位置稳定再读回真实落点。
        // 为什么不能按 duration 死等：带动画时位移由**动画时间轴**驱动
        // （螃蟹走路 lead 2s + 迈步 6s + 收势 2s），而我们估的 duration 往往短得多
        // —— 实测日志报 x=0.298、实际落点却已到 0.273（回读太早，日志会骗人）。
        // 动画起手期（lead ~1s）窗口还没动，这一段不能算"已到位"；
        // 先等起手过去再开始判定，否则会提前返回、动画尾段继续走 —— 看起来就是"算完又补了一点"。
        await new Promise((r) => setTimeout(r, 1500))
        const startX0 = before.x
        const startY0 = before.y
        let ax = startX0
        let ay = startY0
        let lastKey = ''
        let stable = 0
        let movedAny = false
        for (let i = 0; i < 40; i += 1) {
          await new Promise((r) => setTimeout(r, 400))
          const q = ((await req(petBase() + '/pose?pet=main')).json) || {}
          const pq = q.pose || q
          ax = Number.isFinite(Number(pq.x)) ? Number(pq.x) : ax
          ay = Number.isFinite(Number(pq.y)) ? Number(pq.y) : ay
          if (Math.abs(ax - startX0) > 0.002 || Math.abs(ay - startY0) > 0.002) movedAny = true
          const key = ax.toFixed(4) + '|' + ay.toFixed(4)
          if (key === lastKey) stable += 1
          else stable = 0
          lastKey = key
          // 动过 + 连续 3 次不变 → 认定到位（没动过就一直等到超时 16s）
          if (movedAny && stable >= 5) break
        }
        const moved = Math.abs(ax - before.x) > 0.002 || Math.abs(ay - before.y) > 0.002
        log(`tool pet_move ${dir}${animName ? '（' + animName + '）' : '（无动画）'} → x=${ax.toFixed(3)} y=${ay.toFixed(3)} moved=${moved}`)
        return ok({
          direction: dir,
          x: Number(ax.toFixed(3)),
          y: Number(ay.toFixed(3)),
          xPx: Math.round(ax * O.w + O.x),
          yPx: Math.round(ay * O.h + O.y),
          dxPx: Math.round((ax - before.x) * O.w),
          dyPx: Math.round((ay - before.y) * O.h),
          moved,
          anim: animName,
        })
      })
    },
  }


  // ---------------------------------------------------------------- pet_hug（任务5）
  /**
   * 完整「过来抱抱」小流程：
   *   读光标位置（本机 SetCursorPos 口径）→ 换算成桌宠 /position 的归一化坐标
   *   → 用侧身急躁跑移动到光标附近 → 原地播「原地漂浮踏步」（noMove，不挪窗）
   *   → 等这次播放进终态再返回。
   *
   * 为什么读光标：主人说"过来抱抱 / 朝我跑来"时，目标就是鼠标指针；
   * 让模型自己截屏算坐标既慢又不准。桥和桌宠默认同机，pwsh 读 System.Windows.Forms
   * 的光标位置即可；跨机时这里会读成桥所在机器的光标（和 pet_screenshot 同限制）。
   */
  const hugDef = {
    name: 'pet_hug',
    description:
      '完整的「过来抱抱」：跑到鼠标指针所在位置，然后原地做抱抱动作（不挪窗口），并等动作播完再返回。'
      + '主人说"过来抱抱 / 抱一下 / 朝我跑来"时用它，不要拆成 pet_go + pet_action。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          cursorX: { type: 'number' },
          cursorY: { type: 'number' },
          x: { type: 'number' },
          y: { type: 'number' },
          px: { type: 'number' },
          hugFinished: { type: 'boolean' },
          error: { type: 'string' },
        },
        required: ['ok'],
        additionalProperties: false,
      },
      render: (args, res) => {
        const r = res || {}
        if (r.ok === false) return [{ type: 'text', text: '抱不到：' + String(r.error ?? '未知原因') }]
        return [{ type: 'text', text: `跑到指针 (${r.cursorX ?? '?'}, ${r.cursorY ?? '?'})px 附近，位移 ${r.px ?? 0}px，${r.hugFinished ? '抱抱已播完' : '抱抱未确认播完'}` }]
      },
    },
    async execute(args, ctx) {
      requireBound(ctx, 'pet_hug')
      return schedule(PRIORITY.move, async () => {
        try {
          // ① 读光标 + 虚拟桌面外接矩形（一行 pwsh；不依赖任何第三方）
          const ps = [
            'Add-Type -AssemblyName System.Windows.Forms;',
            '$v=[System.Windows.Forms.SystemInformation]::VirtualScreen;',
            '$p=[System.Windows.Forms.Cursor]::Position;',
            'Write-Output ($p.X.ToString()+" "+$p.Y.ToString()+" "+$v.X.ToString()+" "+$v.Y.ToString()+" "+$v.Width.ToString()+" "+$v.Height.ToString())',
          ].join(' ')
          const out = spawnSync('pwsh', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 15000 })
          const m = String(out.stdout || '').trim().match(/(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)/)
          if (!m) return ok({ ok: false, error: '读不到鼠标位置：' + String(out.stderr || out.stdout || '').slice(0, 120) })
          const curX = Number(m[1])
          const curY = Number(m[2])
          const vsX = Number(m[3])
          const vsY = Number(m[4])
          const vsW = Math.max(1, Number(m[5]))
          const vsH = Math.max(1, Number(m[6]))
          const tx = clamp01((curX - vsX) / vsW)
          const ty = clamp01((curY - vsY) / vsH)
          // ② 站到光标附近（留一点偏移，别把宠物中心压在指针正下方）
          // /pose 返回顶层 {x,y,facing}；兼容旧实现可能包的 pose 字段
          const poseJson = (await req(petBase() + '/pose?pet=main')).json || {}
          const before = poseJson.pose || poseJson
          const dxPx = (tx - Number(before.x)) * HULL_W
          const dyPx = (ty - Number(before.y)) * HULL_H
          const dist = Math.hypot(dxPx, dyPx)
          let moved = 0
          if (Number.isFinite(dist) && dist >= 12) {
            const duration = Math.round(Math.min(60000, Math.max(600, (dist / 240) * 1000)))
            await postJson(petQuery('/position'), {
              x: tx,
              y: ty,
              mode: 'line',
              duration,
              anim: '侧身急躁跑',
              surface: SURFACE,
            }, 90000)
            moved = Math.round(dist)
          }
          // ③ 抱抱：原地漂浮踏步（noMove，窗口不动），等播完
          const anim = await postJson(petQuery('/anim'), { name: '原地漂浮踏步', noMove: true, surface: SURFACE }, 15000)
          const animJson = anim && anim.json ? anim.json : null
          const pb = animJson && animJson.ok === true && typeof animJson.playbackId === 'string' ? animJson.playbackId : ''
          const w = pb ? await waitPlaybackEnd(pb, 45000) : { finished: false, status: 'no-playback', ms: 0 }
          log(`tool pet_hug → 指针(${curX},${curY}) 位移${moved}px 抱抱 status=${w.status}`)
          return ok({
            cursorX: curX,
            cursorY: curY,
            x: Number(tx.toFixed(3)),
            y: Number(ty.toFixed(3)),
            px: moved,
            hugFinished: w.finished === true,
          })
        } catch (error) {
          return ok({ ok: false, error: String((error && error.message) || error) })
        }
      })
    },
  }

  let registered = 0
  for (const def of [sayDef, actionDef, moveDef, whereDef, goDef, shotDef, hugDef]) {
    try {
      tools.register(def)
      registered++
    } catch (e) {
      log(`注册工具 ${def.name} 失败：${String((e && e.message) || e)}`)
    }
  }
  log(`桌宠工具已注册 ${registered} 个：pet_say / pet_action / pet_move / pet_where / pet_go / pet_screenshot / pet_hug（排队在桌宠端）`)
  return registered > 0
}
