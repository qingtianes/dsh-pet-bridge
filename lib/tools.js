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
import { petToken } from './pet-auth.js'

const ACTION_CACHE_MS = 60_000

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
  'center', 'toward',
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
      }, timeoutMs)
    } else if (kind === 'move') {
      r = await postJson(petQuery('/position'), {
        x: task.x,
        y: task.y,
        mode: task.mode || 'line',
        duration: task.duration,
        surface: SURFACE,
      }, timeoutMs)
    } else {
      throw new Error('unknown task kind: ' + kind)
    }
    if (!r.ok || !r.json || r.json.ok !== true) {
      throw new Error(String((r.json && (r.json.message || r.json.reason || r.json.error)) || r.text).slice(0, 160))
    }
    return r.json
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
        properties: { ok: { type: 'boolean' }, action: { type: 'string' }, kind: { type: 'string' } },
        required: ['ok', 'action', 'kind'],
        additionalProperties: false,
      },
      render: (args) => [{ type: 'text', text: `桌宠演：${String(args.action || '')}` }],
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
      + '还有一个特殊方向 toward：**朝他跑来**（原地踏步、位置不动），适合撒娇、要抱抱、凑近他说话。',
    parameters: {
      type: 'object',
      properties: {
        direction: {
          type: 'string',
          enum: MOVE_DIRS,
          description:
            'left/right 左右、up/down 上下、up-left/up-right/down-left/down-right 斜着走；'
            + 'center 回常用位置；toward = 原地朝他跑来（不位移，撒娇/要抱抱用）',
        },
        distance: {
          type: 'number',
          description: 'left/right/up/down 的步长（占桌面比例，0.01~0.08），默认 0.03 ≈ 205 像素',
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
        },
        required: ['ok', 'direction', 'moved'],
        additionalProperties: false,
      },
      render: (args) => [{ type: 'text', text: `桌宠往 ${String(args.direction || '')} 走了一步` }],
    },
    async execute(args, ctx) {
      requireBound(ctx, 'pet_move')
      const dir = String((args && args.direction) || '').trim()
      if (!MOVE_DIRS.includes(dir)) throw new Error(`pet_move: direction 必须是 ${MOVE_DIRS.join('/')}`)
      // 坐标是「所有屏外接矩形」的归一化比例（本机 6840 宽）：0.015 ≈ 100px，才是"一步"。
      // 之前 0.03≈205px，看着像跑出去一大截。
      // 0.03 ≈ 205px（一步一个身位多一点），配合 ~110px/s 的迈步速度约 1.9 秒走完
      const step = Math.min(0.08, Math.max(0.01, Number(args.distance) > 0 ? Number(args.distance) : 0.03))
      // toward：只播「原地漂浮踏步」（面朝屏幕跑来），窗口不动 —— 不读位置、不算距离
      if (dir === 'toward') {
        return schedule(PRIORITY.move, async () => {
          await runTask({ kind: 'action', name: '原地漂浮踏步', noMove: true }, 30000)
          log('tool pet_move toward（原地朝他跑来）')
          return ok({ direction: dir, x: 0, y: 0, moved: false })
        })
      }
      // ── 横向左右：走「真实走路」而不是坐标滑移 ─────────────────────────────
      // 为什么：/position 只是把坐标插值过去（position-follow），**不带任何走路动画**，
      // 看起来就是"漂移一段距离"。上游的走路系统是另一条路：
      //   写 anim 叶子且名字属于 animations.moves.actions → 客户端 tryMove()
      //   → 按当前 facing 决定方向（left=-1 / right=+1）
      //   → 距离由 moves.actions[].params.minDist/maxDist 决定（像素按宠物尺寸缩放）
      //   → 边走边播走路动画（client/pet/motion/walk.ts）
      // 实测：/anim{name:'螃蟹走路', facing:'left'} 之后 pose.x 从 0.2721 一路走到 0.2646。
      // 上下/斜向没有对应走路动画（walk.ts 只插值 X），所以那几种仍走 /position。
      if (dir === 'left' || dir === 'right' || dir === 'center') {
        const pose0 = await req(petBase() + '/pose?pet=main')
        const p0 = (pose0.json && (pose0.json.pose || pose0.json)) || {}
        const before = { x: Number(p0.x), y: Number(p0.y) }
        return schedule(PRIORITY.move, async () => {
          if (dir === 'center') {
            await runTask({ kind: 'move', x: 0.16, y: 0.6, mode: 'line', duration: 900 }, 20000)
            await new Promise((r) => setTimeout(r, 1300))
            const q = ((await req(petBase() + '/pose?pet=main')).json) || {}
            const pq = q.pose || q
            const ax = Number.isFinite(Number(pq.x)) ? Number(pq.x) : 0.16
            const ay = Number.isFinite(Number(pq.y)) ? Number(pq.y) : 0.6
            const moved = Math.abs(ax - before.x) > 0.002 || Math.abs(ay - before.y) > 0.002
            log(`tool pet_move center → x=${ax.toFixed(3)} y=${ay.toFixed(3)} moved=${moved}`)
            return ok({ direction: dir, x: Number(ax.toFixed(3)), y: Number(ay.toFixed(3)), moved })
          }
          // 走路：先定朝向，再点播「螃蟹走路」（走路动画由上游按 moves 参数挑距离）
          await runTask({ kind: 'action', name: '螃蟹走路', facing: dir }, 30000)
          // 等它走完：位置是边走边变的，轮询到「已经动过 + 连续几次不变」为止（上限 ~14 秒）
          // ⚠️ 不能在"还没起步"时提前收尾：走路动画有 leadSec（先迈腿再位移），
          //    一上来连读几次相同的 x 就判定没动 → 会对模型谎报 moved=false（实测踩到）。
          const startX = Number.isFinite(before.x) ? before.x : 0
          let last = startX
          let stable = 0
          let movedAny = false
          let ax = startX
          for (let i = 0; i < 35; i += 1) {
            await new Promise((r) => setTimeout(r, 400))
            const q = ((await req(petBase() + '/pose?pet=main')).json) || {}
            const pq = q.pose || q
            ax = Number.isFinite(Number(pq.x)) ? Number(pq.x) : last
            if (Math.abs(ax - startX) > 0.002) movedAny = true
            if (Math.abs(ax - last) < 0.0005) stable += 1
            else stable = 0
            last = ax
            // 只有「确实动过」之后才允许按静止收尾；没动过就一直等到超时
            if (movedAny && stable >= 3) break
          }
          const moved = Math.abs(ax - startX) > 0.002
          log(`tool pet_move ${dir}（走路动画）→ x=${ax.toFixed(3)} moved=${moved}`)
          return ok({ direction: dir, x: Number(ax.toFixed(3)), y: Number(before.y.toFixed(3)) || 0, moved })
        })
      }
      const pose = await req(petBase() + '/pose?pet=main')
      const p = (pose.json && (pose.json.pose || pose.json)) || {}
      let x = Number(p.x)
      let y = Number(p.y)
      if (!Number.isFinite(x)) x = 0.16
      if (!Number.isFinite(y)) y = 0.72
      if (dir === 'left') x -= step
      else if (dir === 'right') x += step
      else if (dir === 'up') y -= step
      else if (dir === 'down') y += step
      else if (dir === 'up-left') { x -= step; y -= step }
      else if (dir === 'up-right') { x += step; y -= step }
      else if (dir === 'down-left') { x -= step; y += step }
      else if (dir === 'down-right') { x += step; y += step }
      else if (dir === 'center') {
        x = 0.16
        y = 0.6
      }
      // ⚠️ 这里**不做**任何比例硬编码：边界由桌宠端按真实显示器工作区夹取
      // （confineToScreen=开 → 只在她现在那块屏内）。插件猜一个 0.03~0.35 只会
      // 让她在半屏就撞墙，看着像"没动"。
      x = Math.min(Math.max(x, 0), 1)
      y = Math.min(Math.max(y, 0), 1)
      return schedule(PRIORITY.move, async () => {
        const before = { x: Number(p.x), y: Number(p.y) }
        // 1600ms 走 100px ≈ 62px/s，接近正常走路；之前 2400ms/205px 显得又快又远
        await runTask(
          { kind: 'move', x: Number(x.toFixed(4)), y: Number(y.toFixed(4)), mode: 'line', duration: 1600 },
          20000,
        )
        // 读回**真实**落点：桌宠可能按屏幕边界夹过，这里如实告诉模型走没走成。
        // 必须等走完再读 —— 位置是移动结束后才更新的，立刻读会拿到旧坐标，
        // 于是明明走了却报 moved=false（她会跟主人说"走不动"，纯属误报）。
        const walkMs = Number((task && task.duration) || 1600)
        await new Promise((r) => setTimeout(r, walkMs + 350))
        let after = await req(petBase() + '/pose?pet=main')
        for (let i = 0; i < 2; i += 1) {
          const probe = (after.json && (after.json.pose || after.json)) || {}
          const dx = Math.abs(Number(probe.x) - before.x)
          const dy = Math.abs(Number(probe.y) - before.y)
          if (Number.isFinite(dx) && Number.isFinite(dy) && (dx > 0.002 || dy > 0.002)) break
          await new Promise((r) => setTimeout(r, 400))
          after = await req(petBase() + '/pose?pet=main')
        }
        const q = (after.json && (after.json.pose || after.json)) || {}
        const ax = Number.isFinite(Number(q.x)) ? Number(q.x) : x
        const ay = Number.isFinite(Number(q.y)) ? Number(q.y) : y
        const moved =
          Math.abs(ax - before.x) > 0.002 || Math.abs(ay - before.y) > 0.002
        log(`tool pet_move ${dir} → x=${ax.toFixed(3)} y=${ay.toFixed(3)} moved=${moved}`)
        return ok({ direction: dir, x: Number(ax.toFixed(3)), y: Number(ay.toFixed(3)), moved })
      })
    },
  }

  let registered = 0
  for (const def of [sayDef, actionDef, moveDef]) {
    try {
      tools.register(def)
      registered++
    } catch (e) {
      log(`注册工具 ${def.name} 失败：${String((e && e.message) || e)}`)
    }
  }
  log(`桌宠工具已注册 ${registered} 个：pet_say / pet_action / pet_move（排队在桌宠端）`)
  return registered > 0
}
