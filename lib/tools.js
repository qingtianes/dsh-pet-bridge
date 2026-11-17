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
 * mood → 动作（**严格用 animations.categories 的动作池**）。
 *
 * 口径照抄原版 chat-action.ts:12 ——
 *   「待机 / 转向 / 拖拽 / 点击 / 移动 / 事件动画**不参与**对话联动」
 * 所以这里一个都不许用：待机呼吸休闲 / 东张西望 / 被鼠标拖拽悬空反馈 /
 * 点击回应-开心跃动·害羞惊讶·傲娇生气·挠痒咯咯笑·元气挥手 /
 * 螃蟹走路 / 原地漂浮踏步 / 原地左转奔跑 / 开心小跑 / 侧身急躁跑 /
 * 期待开饭 / 吃饭·碗饭 / 吃饭团。
 * 右侧全部来自 categories（80 个），并已逐个过 /anim 实测。
 *
 * 为什么需要这张表：桥接模式下对话投给绑定会话，原版 generateChat 那条路不执行，
 * [动作:名称] 标记永远不会被写出来 —— 情绪动作只能靠说话时附带一个 mood。
 */
export const MOOD_ANIM = {
  // ── 情绪 ──
  开心: '悠闲哼歌',
  高兴: '悠闲哼歌',
  愉快: '悠闲哼歌',
  得意: '小幅度原地360度旋转展示',
  显摆: '小幅度原地360度旋转展示',
  自豪: '小幅度原地360度旋转展示',
  生气: '用鲸鱼尾巴拍打地面',
  不满: '用鲸鱼尾巴拍打地面',
  暴躁: '玩游戏气急败坏',
  挫败: '玩游戏气急败坏',
  着急: '玩游戏气急败坏',
  被吓到: '被吓一跳',
  紧张: '偷吃零食被抓住',
  心虚: '偷吃零食被抓住',
  委屈: '原地重力下蹲压缩',
  无奈: '原地重力下蹲压缩',
  尴尬: '照镜子',
  臭美: '整体换装试色',
  换装: '整体换装试色',
  害羞: '女仆屈膝礼仪',
  被夸: '女仆屈膝礼仪',
  撒娇: '女仆屈膝礼仪',
  感谢: '女仆屈膝礼仪',
  感动: '女仆屈膝礼仪',
  // 2026-11-12 补回：重建表时丢失的 7 个原版词（原映射在 clicks/turn 排除池，
  // 改用 categories 内等价动作）
  惊讶: '被吓一跳',
  好奇: '原地专心玩魔方',
  傲娇: '照镜子',
  元气: '原地跳跃抓碎头顶物品',
  热情: '轻快摇摆舞',
  痒: '偷吃零食被抓住',
  想笑: '悠闲哼歌',
  // ── 状态 ──
  困: '哈欠连天',
  累: '哈欠连天',
  很困: '原地小憩沉眠',
  想睡: '原地小憩沉眠',
  刚醒: '打瞌睡被惊醒',
  迷糊: '打瞌睡被惊醒',
  起床: '晨间刷牙',
  伸懒腰: '超大伸懒腰',
  舒展: '超大伸懒腰',
  放松: '悠闲哼歌',
  惬意: '悠闲哼歌',
  热: '摇扇纳凉',
  纳凉: '摇扇纳凉',
  无聊: '鲸鱼吐泡泡特效',
  发呆: '鲸鱼吐泡泡特效',
  放空: '鲸鱼吐泡泡特效',
  梦幻: '鲸鱼吐泡泡特效',
  躺平: '荡秋千',
  悠闲: '荡秋千',
  // ── 想做的事（categories 里的玩耍类，原版同样允许在对话里挑）──
  想玩: '原地专心玩魔方',
  兜风: '原地蹲下玩玩具汽车',
  撸猫: '撸猫',
  摸鱼: '撸猫',
  童心: '骑木马',
  文艺: '小提琴演奏',
  演奏: '小提琴演奏',
  吹奏: '吹笛子',
  玩水: '玩水枪',
  蹦跶: '原地跳跃抓碎头顶物品',
  催: '原地敲击桌面互动',
  不耐烦: '原地敲击桌面互动',
  庆祝: '蝴蝶蜜蜂环绕头顶开花',
  惊喜: '凭空生花',
  隆重: '蓝鲸现世',
  受欢迎: '动物环绕',
  围观: '动物环绕',
  忙: '写代码',
  工作: '写代码',
  记账: '轻快记录',
  记录: '轻快记录',
  馋: '吃大闸蟹',
  想吃: '吃大闸蟹',
  饿: '吃白饭',
  跳舞: '优雅女仆舞',
  表演: '优雅女仆舞',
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
    // [PATCH] 单独记一份「对话动作池」= animations.categories 全部动作
    // （原版 chat-action.ts 的 chatActionNames 口径；不含 idle/turn/drag/clicks/moves/sleep/baifan）。
    // mood 兜底只认这一份，避免把 点击回应-*/走路/奔跑 这些混进说话动作。
    const catNames = new Set()
    const cats = Array.isArray(pet.animations && pet.animations.categories) ? pet.animations.categories : []
    for (const c of cats) {
      if (!c || !Array.isArray(c.actions)) continue
      for (const x of c.actions) {
        const n = typeof x === 'string' ? x : x && x.name
        if (typeof n === 'string' && n !== '') catNames.add(n)
      }
    }
    cache = { at: now, actions: [...names], categories: [...catNames], memes: Object.keys(pet.memes || {}) }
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
      // 情绪动作解析顺序（原版口径）：
      //   ① 映射表命中 → 用它（69 个情绪词 → 36 个动画）
      //   ② 映射表没命中，但 mood 本身是 categories 里的动作名 → 直接播
      //   ③ 都没有 → 跳过
      //
      // ⚠️ 时序（2026-11-12 18:10 根因）：**不在这里立刻调 /anim**。
      // pet_say 在模型回合早期执行，此刻调 /anim 动画会在 10~30 秒的
      // "等模型回复"期间就播完 —— 主人看到气泡时动画早就结束了。
      // 正确做法：暂存到全局，等 dispatch 在 turn/end 弹气泡时一起触发。
      const moodRaw = task.mood ? String(task.mood).trim() : ''
      let moodAnim = moodRaw ? MOOD_ANIM[moodRaw] || '' : ''
      let moodFrom = moodAnim ? 'map' : ''
      if (!moodAnim && moodRaw) {
        try {
          const lists = await loadLists()
          if (Array.isArray(lists.categories) && lists.categories.includes(moodRaw)) {
            moodAnim = moodRaw
            moodFrom = 'name'
          }
        } catch {
          /* 拿不到清单就跳过 */
        }
      }
      if (moodAnim) {
        try {
          globalThis.__petBridgeLastSay = { text: String(task.text || ''), at: Date.now(), anim: moodAnim, animFrom: moodFrom, mood: moodRaw }
        } catch {
          /* 记不下来也不影响 */
        }
        log('pet_say: mood「' + moodRaw + '」→「' + moodAnim + '」(' + (moodFrom === 'name' ? '按动作名' : '按映射表') + ') 已暂存，等弹气泡时一起播')
      } else if (moodRaw) {
        log('pet_say: mood「' + moodRaw + '」既不在映射表、也不是 categories 动作名，跳过')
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
      // [PATCH] 相对位移（dx/dy）：单次走/跑用手动指令时只发增量，桌宠按实时位置执行，
      // 调用方不读 /pose、不算目标坐标（坐标只属于 pet_go 自主导航）。
      const relat = typeof task.dx === 'number' && typeof task.dy === 'number'
      r = await postJson(petQuery('/position'), {
        ...(relat ? { dx: task.dx, dy: task.dy } : { x: task.x, y: task.y }),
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
          // [2026-11-17] 必须带 ?pet=main：/playback 缺 pet 参数读不到状态，
          // 原来漏了导致 waitPlaybackEnd 永远 timeout、hugFinished 恒 false。
          petQuery('/playback/' + encodeURIComponent(playbackId)) + '&wait=ended,cancelled,failed&timeout=10000',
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
        return [{ type: 'text', text: `她在 (${x}, ${y})px（归一化 x=${r.x ?? '?'} y=${r.y ?? '?'}，画布 ${r.hullW ?? '?'}×${r.hullH ?? '?'}）。这是给你算 pet_go 目标用的内部数据，不要复述给主人。` }]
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
      // 屏幕物理像素 = 归一化 × 虚拟桌面尺寸 + 虚拟桌面原点。
      // 本机虚拟桌面 (0,-489) 6840x1929（副屏在主屏上方，原点是 -489）。
      // 实测校准（DPI-aware 量窗口 + 截图对齐）：
      //   /pose(0.2447, 0.5) → 窗口物理中心 (1674, 443)
      //   x: 1674 / 0.2447 = 6840 ✓ 零误差
      //   y: 0.5 * 1929 - 489 = 475，实测 443（差 32px = 窗口留白/本体中心偏移，固定值）
      //   而 y * 1920 = 960 差 517px —— 所以必须减虚拟桌面原点。
      const V = hullRect()
      return ok({
        x: Number(x.toFixed(4)),
        y: Number(y.toFixed(4)),
        xPx: Math.round(x * V.w + V.x),
        yPx: Math.round(y * V.h + V.y),
        facing,
        hullW: HULL_W,
        hullH: HULL_H,
        stepWalkPx: Math.round(0.03 * HULL_W),
        stepRunPx: Math.round(0.08 * HULL_W),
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
        if (r.ok === false) return [{ type: 'text', text: '没走到：' + String(r.error ?? '未知原因') }]
        // 坐标是内部数据：主人不需要听落点，回复里说一句"到了"就够
        return [{ type: 'text', text: '到了。（坐标已生效，勿复述具体数字）' }]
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
          const V = hullRect()
          const tx = clamp01(Number(args.x))
          const ty = clamp01(Number(args.y))
          if (!Number.isFinite(tx) || !Number.isFinite(ty)) return ok({ ok: false, error: 'x/y 必须是 0~1 的数字' })
          const dxPx = (tx - before.x) * V.w
          const dyPx = (ty - before.y) * V.h
          const px = Math.hypot(dxPx, dyPx)
          if (px < 8) return ok({ x: Number(before.x.toFixed(4)), y: Number(before.y.toFixed(4)), xPx: Math.round(before.x * V.w + V.x), yPx: Math.round(before.y * V.h + V.y), dxPx: 0, dyPx: 0, px: 0, moved: false, anim: '' })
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
            const done = Math.hypot((ax - tx) * HULL_W, (ay - ty) * HULL_H) < 24
            if (done && stable >= 2) break
          }
          const rx = Number(ax.toFixed(4))
          const ry = Number(ay.toFixed(4))
          log(`tool pet_go → (${rx}, ${ry}) Δ(${Math.round((rx - before.x) * HULL_W)}, ${Math.round((ry - before.y) * HULL_H)})px ${anim}`)
          return ok({
            x: rx,
            y: ry,
            xPx: Math.round(rx * V.w + V.x),
            yPx: Math.round(ry * V.h + V.y),
            dxPx: Math.round((rx - before.x) * HULL_W),
            dyPx: Math.round((ry - before.y) * HULL_H),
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
          // [2026-11-17 跨机修复] 优先向**桌宠**要整桌面截屏（/screenshot 回 base64）：
          // 桥在 NAS 时桌面在用户 PC 上，桥主机本地截不到。base64 落盘到桥主机 tmp，
          // 返回桥主机路径（agent 在桥主机读图）。桌宠没这接口才回落桥主机本地 pwsh。
          let width = HULL_W
          let height = HULL_H
          const shot = await req(petBase() + '/screenshot?pet=main', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          }, 60000)
          if (shot.ok && shot.json && shot.json.ok === true && typeof shot.json.base64 === 'string') {
            fs.writeFileSync(file, Buffer.from(shot.json.base64, 'base64'))
            width = Number(shot.json.width || HULL_W)
            height = Number(shot.json.height || HULL_H)
          } else {
            // 抓整块虚拟桌面 → 压成 JPEG（PNG 6.5MB/张太重）；尺寸上限 3840 宽。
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
            width = size ? Number(size[1]) : HULL_W
            height = size ? Number(size[2]) : HULL_H
          }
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
          // 不加 enum：情绪词表会随配置变化，而且这里同时允许直接填动作名。
          // （旧版写死 20 个词 → 模型传「庆祝」「撸猫」会被 schema 直接拒掉，兜底永远走不到。）
          description:
            '这句话的情绪，或一个动作名。'
            + '常用情绪词见系统规则里的清单（开心/害羞/困/烦躁/庆祝/撸猫/馋…）；'
            + '想让她演某个具体动作时，直接把 animations.categories 里的动作名填进来'
            + '（如 放烟花 / 堆雪人 / 吃饺子 / 拍球），桥会先查情绪映射表，查不到就按动作名播。'
            + '不填就随机播碎碎念动作。',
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
      '让她做一次走/跑动作（主人的手动移动指令）。left/right/上下/四个斜向各走一步；center 回常用位置。'
      + '一次调用 = 执行一次移动动作（约 10 秒播完），连走几步就连续调几次。'
      + '这一步只发方向和步长，桌宠自己按实时位置走 —— 不涉及坐标计算，也不返回落点。'
      + '需要"移动到某个坐标/自主导航"请用 pet_go。'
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
          moved: { type: 'boolean' },
          anim: { type: 'string' },
          gait: { type: 'string' },
          error: { type: 'string' },
        },
        required: ['ok', 'direction', 'moved'],
        additionalProperties: false,
      },
      // 同样用 res：把真实像素位移、落点、动画名说清楚，模型才能闭环
      render: (args, res) => {
        const r = res || {}
        if (r.ok === false) return [{ type: 'text', text: '移动没成功：' + String(r.error ?? r.reason ?? '未知原因') }]
        const d = r.direction ?? args.direction ?? ''
        const anim = r.anim ? `（${r.anim}）` : ''
        const gait = r.gait === 'run' ? '跑' : '走'
        return [{ type: 'text', text: `往${d}${gait}了一次${anim}${r.moved === false ? '（没能移动）' : ''}` }]
      },
    },
    async execute(args, ctx) {
      const dir = String((args && args.direction) || '').trim()
      if (!MOVE_DIRS.includes(dir)) throw new Error(`pet_move: direction 必须是 ${MOVE_DIRS.join('/')}`)
      const gaitIn = args && typeof args.gait === 'string' ? args.gait.trim() : ''
      const defaultStep = gaitIn === 'run' ? 0.08 : 0.03
      const step = Math.min(0.12, Math.max(0.01, Number(args.distance) > 0 ? Number(args.distance) : defaultStep))

      // toward 已从移动里移除（它是动作不是移动）：给出明确指引，不走移动逻辑
      if (dir === 'toward') {
        throw new Error(
          'toward 不是移动方向：撒娇/要抱抱/朝他跑来 请用 pet_action({ action: "原地漂浮踏步" })，那个动作窗口不动',
        )
      }

      // 单次走/跑 = 主人的手动移动指令：**只发方向和步长**，由桌宠按实时位置执行一次移动动作。
      // 不读 /pose、不算目标坐标、不报落点 —— 桌宠的随机动作会让坐标读数失真，
      // 而且"执行一次移动动作"本来就不需要外部知道坐标。
      // 坐标只属于 pet_go（自主导航用）。
      const sx = dir.includes('left') ? -1 : dir.includes('right') ? 1 : 0
      const sy = dir.includes('up') ? -1 : dir.includes('down') ? 1 : 0
      const isCenter = dir === 'center'
      const stepPx = step * HULL_W
      const vertical = sx === 0 && sy !== 0
      const wantRun = gaitIn === 'run' || (gaitIn !== 'walk' && stepPx > RUN_THRESHOLD_PX)
      const speed = wantRun ? 240 : vertical ? 150 : 110
      const duration = isCenter ? 900 : Math.round(Math.min(8000, Math.max(800, (stepPx / speed) * 1000)))
      // 走：水平/斜向 开心小跑；上下 原地漂浮踏步
      // 跑：水平/斜向 螃蟹走路；上下 开心小跑（主人 2026-11-11 定稿）
      const animName = isCenter
        ? ''
        : wantRun
          ? vertical
            ? '开心小跑'
            : '螃蟹走路'
          : vertical
            ? '原地漂浮踏步'
            : '开心小跑'

      return schedule(PRIORITY.move, async () => {
        try {
          if (isCenter) {
            // 归位目标固定（回默认角落），属于坐标指令但不依赖当前位置
            await runTask({ kind: 'move', x: 0.16, y: 0.6, mode: 'line', duration }, 20000)
            await new Promise((r) => setTimeout(r, Math.max(1200, duration + 400)))
          } else {
            const dx = (sx * stepPx) / HULL_W
            const dy = (sy * stepPx) / HULL_H
            await runTask(
              { kind: 'move', dx, dy, mode: 'line', duration, ...(animName ? { anim: animName } : {}) },
              20000,
            )
            await new Promise((r) => setTimeout(r, 9800))
          }
          log(`tool pet_move ${dir}${animName ? '（' + animName + '）' : ''} 已执行（相对位移，不读坐标）`)
          return ok({ direction: dir, anim: animName, gait: wantRun ? 'run' : 'walk', moved: true })
        } catch (error) {
          return ok({ ok: false, error: String((error && error.message) || error) })
        }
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
          // ① 读光标 + 虚拟桌面外接矩形。
          // [2026-11-17 跨机修复] 优先向**桌宠**要（/cursor）：桥在 NAS 时鼠标在用户 PC 上，
          // 桥主机本地读不到。桌宠没这接口（旧版/同机部署）才回落桥主机本地 pwsh。
          let curX, curY, vsX, vsY, vsW, vsH
          const pc = await req(petBase() + '/cursor?pet=main', {}, 15000)
          if (pc.ok && pc.json && pc.json.ok === true && typeof pc.json.x === 'number') {
            curX = Number(pc.json.x)
            curY = Number(pc.json.y)
            const v = pc.json.virtual || {}
            vsX = Number(v.x || 0)
            vsY = Number(v.y || 0)
            vsW = Math.max(1, Number(v.width || HULL_W))
            vsH = Math.max(1, Number(v.height || HULL_H))
          } else {
            const ps = [
              'Add-Type -AssemblyName System.Windows.Forms;',
              '$v=[System.Windows.Forms.SystemInformation]::VirtualScreen;',
              '$p=[System.Windows.Forms.Cursor]::Position;',
              'Write-Output ($p.X.ToString()+" "+$p.Y.ToString()+" "+$v.X.ToString()+" "+$v.Y.ToString()+" "+$v.Width.ToString()+" "+$v.Height.ToString())',
            ].join(' ')
            const out = spawnSync('pwsh', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 15000 })
            const m = String(out.stdout || '').trim().match(/(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)/)
            if (!m) return ok({ ok: false, error: '读不到鼠标位置：' + String(out.stderr || out.stdout || '').slice(0, 120) })
            curX = Number(m[1])
            curY = Number(m[2])
            vsX = Number(m[3])
            vsY = Number(m[4])
            vsW = Math.max(1, Number(m[5]))
            vsH = Math.max(1, Number(m[6]))
          }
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
            // [2026-11-17 时序修复] 等**走到位**再抱：原来 /position 还在走就发 /anim，
            // 抱抱动画会打断位移动画 → 宠物原地不动（表现为「不过来」）。
            // 轮询 /pose 直到接近目标或超时（duration + 2.5s 余量）。
            // line 实际是匀速渐进（约 50~60px/s，与 duration 关系不大），等待上限给足 20s
            const deadline = Date.now() + 20000
            while (Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 300))
              const pj = (await req(petBase() + '/pose?pet=main', {}, 4000)).json || {}
              const pp = pj.pose || pj
              const ddx = (Number(pp.x) - tx) * HULL_W
              const ddy = (Number(pp.y) - ty) * HULL_H
              if (Math.hypot(ddx, ddy) < 24) break
            }
          }
          // ③ 抱抱三段（主人 2026-11-17 定的顺序）：跑到 → 原地漂浮踏步垫一下 → 害羞惊讶收尾。
          // 到位后稍停 400ms 让位移动画收尾。两个都 noMove:true（只播不移动窗口）；
          // 原地漂浮踏步属 moves 池但 noMove 不改变它「走路」的定义，pet_move 仍照常使用。
          // 位移收尾 tailSec≈2s 后会 pin 回待机并取消后续动画，故每拍间隔要 >2s，
          // 否则抱抱动画刚起播就被取消（status=cancelled）。
          await new Promise((r) => setTimeout(r, 2500))
          await postJson(petQuery('/anim'), { name: '原地漂浮踏步', noMove: true, surface: SURFACE }, 15000)
          await new Promise((r) => setTimeout(r, 2500)) // 垫一拍，等它收尾窗口过去
          // 收尾用有限动画「点击回应-害羞惊讶」（clicks 池，会 ended），等它播完
          const anim = await postJson(petQuery('/anim'), { name: '点击回应-害羞惊讶', noMove: true, surface: SURFACE }, 15000)
          const animJson = anim && anim.json ? anim.json : null
          const pb = animJson && animJson.ok === true && typeof animJson.playbackId === 'string' ? animJson.playbackId : ''
          const w = pb ? await waitPlaybackEnd(pb, 15000) : { finished: false, status: 'no-playback', ms: 0 }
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
