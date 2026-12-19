/**
 * dsh-pet-bridge —— 把「桌面表情规则」注入到指定会话（默认：QQ 通道）的每一轮对话，
 * 并在 host 侧暴露 /pet-bridge/* 路由，供插件页的浏览器半读会话列表、读写绑定。
 *
 * 绑定来源（优先级从高到低）：
 *   1. E:\DHS\dsh-pet-emotion\binding.json —— 浏览器半写它，watcher / 桌宠也读它
 *      { scope: 'workspace'|'session', workspaceMatch, sessionIds, updatedAt }
 *   2. 上表任一字段读不到（文件缺失 / 坏 JSON / 读失败）→ 回退下面 Config schema 的同名三项
 *
 * scope = 'workspace' → 工作目录包含 workspaceMatch（默认 dsh-qqbot）的会话才注入
 * scope = 'session'   → 只对 sessionIds 列表里的会话注入（前缀或完整 id 都行）
 *
 * 只做注入，不做剥离：标记写成 `<!--&&名字&&-->`，QQ 的 markdown 会把 HTML 注释吃掉
 * （实测隐形），watcher 照样能从会话原文里解析到。
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { ensureSecret } from './short-code.js'
import { setPetTokenFile } from './pet-auth.js'
import { notePetReady, redispatchPending } from './dispatch.js'
import { discoverSessions } from './sessions.js'
import { hearViaDsh } from './hear.js'
import crypto from 'node:crypto'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { Schema, schemaError, schemaIsReal } from './schema.js'
import { startDispatcher } from './dispatch.js'
import { defaultBindingPath, effectiveBinding, readBinding } from './binding.js'
import { registerPetBridgeRoutes } from './routes.js'
import { registerPetTools, getLastPetSayAt, noteTurnBound } from './tools.js'

export { applyBindingPatch, defaultBinding, defaultBindingPath, effectiveBinding, readBinding, writeBinding } from './binding.js'
export { discoverSessions } from './sessions.js'
export { ROUTE_PREFIX, registerPetBridgeRoutes } from './routes.js'

export const name = 'dsh-pet-bridge'

function computeDefaultLog() {
  const home = String(process.env.DSH_HOME || '').trim()
  if (home) return join(home, 'pet-bridge', 'bridge.log')
  return join(homedir(), '.dsh-pet-bridge', 'bridge.log')
}
const DEFAULT_LOG = computeDefaultLog()

export const Config = Schema.object({
  enabled: Schema.boolean().default(true).description('总开关：关掉后不注入任何规则'),
  scope: Schema.union(['workspace', 'session']).default('workspace')
    .description('绑定方式：workspace=按工作目录匹配；session=只对指定会话'),
  workspaceMatch: Schema.string().default('dsh-qqbot')
    .description('scope=workspace 时生效：会话工作目录里包含这个片段才注入'),
  sessionIds: Schema.array(Schema.string()).default([])
    .description('scope=session 时生效：会话 id 列表（可只写前几位，如 63279cec）'),
  injectRule: Schema.boolean().default(true)
    .description('是否注入「动作/表情/移动」规则本体'),
  extraRule: Schema.string().role('textarea').default('')
    .description('追加在规则后面的自定内容（可留空）'),
  logPath: Schema.string().default(DEFAULT_LOG)
    .description('调试日志路径（留空则不写日志）'),
  petUrl: Schema.string().default('http://127.0.0.1:18740/dsh-pet-7340')
    .description('桌宠应用的地址（独立应用默认 18740 端口；托盘「连接设置」里能看到准确地址）'),
  petTokenFile: Schema.string().default('')
    .description('dsh-pet 独立模式的能力令牌文件。留空 = 读配对时上报落盘的 pet-token.json（binding.json 同目录）；只有想指定别的文件时才填绝对路径'),
  pairingRequired: Schema.boolean().default(true)
    .description('要求配对码：桥暴露在局域网/公网时必须开。/pet-bridge/chat 与 /poke 会校验。配对码在 /pet-bridge/pair 页面查看'),
  dispatch: Schema.boolean().default(true)
    .description('是否把她的标记投递到桌宠（关掉则只注入规则、不驱动桌宠）'),
  // [2026-11-22] 必须进 schema，否则被 schemastery 丢弃、配置写 true 也无效（此前 /chat 永远 no-agent 的根因）。
  // true=会话不活时 resume 拉起，且借完不 dispose（保持会话热，QQ 与桌宠共用活 agent，两边同时通）。
  allowResume: Schema.boolean().default(false)
    .description('会话不活跃时自动拉起；拉起后保持加载不拆卸，QQ 与桌宠可同时用'),
  // [2026-11-22] 默认关：多桥并存（本机 + NAS）时，谁都不该默默改桌宠的路由。
  // 打开后本机桥会在就绪时把桌宠 bridge.json 指向自己——只在「本机是唯一桥」时才该开。
  autoClaimPet: Schema.boolean().default(false)
    .description('就绪时把桌宠的桥连接指向本机（多桥并存时不要开，会把桌宠从远端桥抢走）'),
})

function log(path, line) {
  if (!path) return
  try {
    appendFileSync(path, `[${new Date().toISOString()}] ${line}\n`, 'utf8')
  } catch {
    /* 日志失败不影响主流程 */
  }
}

const RULE = `[桌面表情·本通道专用]
你在 QQ 里回复主人时，桌面上的那只克隆体（大肥鱼/蓝毛小女仆）会跟着你的回复做动作、说话、换位置。
规则：
1) 若情绪明显（开心/被夸、生气/被冤枉、困/累、馋、心虚、卖萌），在正文最后**另起一行**写一个标记：
   <!--&&名字&&-->
2) 每轮最多一个；平淡陈述、正经技术回答、复述规则时不要写。
3) 名字必须从下面清单原样复制，写错会被丢弃。
4) 想换位置时可以单独用移动标记：<!--&&move:left&&-->、move:right、move:up、move:down、move:center。
5) 标记不要写进正文中间，也不要解释它。

情绪→优先动作：
· 兴奋/被夸/得意/开心 → 可爱宅舞、点击回应-元气挥手、小幅度原地360度旋转展示、优雅女仆舞、轻快摇摆舞
· 惬意/摸鱼/吃饱/放松 → 悠闲哼歌、吃饱饱摸肚子、撸猫、摇扇纳凉、照镜子
· 困/累/熬夜 → 哈欠连天、超大伸懒腰、原地小憩沉眠
· 被冤枉/生气/被吐槽 → 玩游戏气急败坏、用鲸鱼尾巴拍打地面、点击回应-傲娇生气
· 被吓到/宕机/做不到 → 被吓一跳、压力一只大肥鱼
· 馋/想吃 → 吃白饭、大口吃零食、涮火锅、吃大闸蟹、吃西瓜
· 心虚/闯祸 → 完蛋了把黄油删了、哦鲸鲸
· 想撒娇/卖萌 → Ciallo、厉害了我的鲸

其他可用动作：偷吃零食被抓住、打瞌睡被惊醒、整体换装试色、轻快记录、写代码、晨间刷牙、原地专心玩魔方、
原地蹲下玩玩具汽车、鲸鱼吐泡泡特效、原地跳跃抓碎头顶物品、玩水枪、小提琴演奏、蓝鲸现世、吹气球、动物环绕、
放风筝、拆礼物、变鸽子、扑克魔术、抽陀螺、吹笛子、凭空生花、骑木马、三球抛接、踢毽子、下五子棋、荡秋千、
吃Token、吃早餐、吃午餐、吃晚餐、吃冰淇淋融化、吃糖葫芦、吃长寿面、是啊，吃什么、深度思考碎碎念

可用表情包（也是写 <!--&&名字&&-->）：吃白饭的大肥鱼、吃饱饱摸肚子、压力一只大肥鱼、死掉了、深度睡眠、
大的要来啦、我不更新你们用什么、Ciallo、哦鲸鲸、厉害了我的鲸`


/**
 * 工具版的规则：**不再让她往正文里写标记**，而是直接调用 pet_* 工具。
 * 只在 tools 服务可用时注入（否则退回上面的 RULE，标记方案继续能用）。
 */
const TOOL_RULE = `[桌面克隆体·本通道专用]
你在 QQ 里回复主人时，桌面上的那只克隆体（大肥鱼/蓝毛小女仆）可以配合你动起来。
**用工具控制她，不要往正文里写 <!--&&...&&--> 这类标记**（那样聊天里会露出乱码）。

可用工具：
· pet_say(text, mood) —— 让她说一句话（气泡 + 语音）。只影响桌面，不改变你在 QQ 的回复。
    **每次调用都要带 mood 参数**，从下面挑一个最贴这句话的（每个词对应 categories 里一段不同的动作）：
    情绪：开心 高兴 愉快 得意 显摆 自豪 生气 不满
           暴躁 挫败 着急 被吓到 紧张 心虚 委屈 无奈
           尴尬 臭美 换装 害羞 被夸 撒娇 感谢 感动
           惊讶 好奇 傲娇 元气 热情 痒 想笑
    状态：困 累 很困 想睡 刚醒 迷糊 起床 伸懒腰
           舒展 放松 惬意 热 纳凉 无聊 发呆 放空
           梦幻 躺平 悠闲
    想做事：想玩 兜风 撸猫 摸鱼 童心 文艺 演奏 吹奏
           玩水 蹦跶 催 不耐烦 庆祝 惊喜 隆重 受欢迎
           围观 忙 工作 记账 记录 馋 想吃 饿
           跳舞 表演
           庆祝 惊喜 隆重 受欢迎 围观 忙
           工作 记账 记录 馋 想吃 饿
           跳舞 表演
    桌面会按 mood 演对应的那段动作（不填就只随机播碎碎念，动作和你的话对不上）。
    ★ 上面没合适的词时，**直接把 pet_action 清单里的动作名填进 mood**（例如 mood="放烟花"、
      mood="堆雪人"、mood="吃饺子"）—— 桥先查情绪表，查不到就按动作名播，一样会演。
      需要"说一句 + 同时演某个动作"时，这样比分开调两个工具更自然。
· pet_hug()  —— **完整的「过来抱抱」**：跑到鼠标指针所在位置 → 原地做抱抱动作（窗口不动）→ 等动作播完才返回。
    主人说"过来抱抱 / 抱一下 / 朝我跑来 / 来抱我"时**只调它**，不要拆成 pet_go + pet_action。
· pet_move(direction, gait?)  —— **固定步长的走/跑动作**（主人的手动移动指令）。
    方向：left / right（左右）、up / down（上下）、up-left / up-right / down-left / down-right（斜着走）、
          center（回常用位置）。
    gait：说"走"传 walk、说"跑"传 run；不传按步长自动。
    ⚠️ 这是**纯动作指令**：不需要任何坐标，不需要先读位置，不需要算位移，也不会返回落点。
       调一次 = 她在桌面上做一次走/跑动作（约 10 秒）。连走几步就连着调几次。
       **不要去问"她在哪 / 走了多少"** —— 那对这个工具毫无意义，主人会觉得很吵。
· pet_go(x, y, gait?)  —— **移动到指定位置**（自主导航用，只有它需要坐标）。
    x/y 是归一化比例 0~1（左上角起）。流程：先 pet_where 读当前位置 → 算目标 → pet_go。
    ⚠️ 坐标是给你自己算目标用的**内部数据**，不要写进回复、不要念落点。
       调用完只需一句话确认"到了"即可。
· pet_where()  —— 读她当前在哪（归一化 + 像素 + 画布尺寸）。
    只在要用 pet_go 导航前读一次。**读到的数字不要念给主人。**

怎么用：
1) 一轮里可以**连续调用多个**，例如先 pet_say 说一句、再 pet_move 往右走。
   走一步就是一步（约 200px），想走远就连着调几次 pet_move。
2) 情绪明显（开心/被吓到/困/馋/被冤枉）就 pet_action 演一个；平淡聊天、技术回答不用调。
3) **你在 QQ 的回复不会出现在桌面上** —— 想让桌面出气泡，必须调 pet_say。
   让她动作或走动时，除非你不想她说话，否则顺手也调一次 pet_say，否则桌面只有动作、没有文字。
4) 桌面没开时工具会报错，忽略即可，不影响你在 QQ 正常回答。

pet_action 可选名字（原样用，别自己编；记不全脚本会模糊匹配）
—— 动作池与「对话动作联动」同源：animations.categories 全部 80 个，不做任何增减
【小动作】悠闲哼歌、超大伸懒腰、原地敲击桌面互动、原地重力下蹲压缩、哈欠连天、原地小憩沉眠、女仆屈膝礼仪、被吓一跳、小幅度原地360度旋转展示
  偷吃零食被抓住、用鲸鱼尾巴拍打地面、打瞌睡被惊醒、照镜子、整体换装试色、轻快记录、写代码、摇扇纳凉、晨间刷牙
【玩耍】原地专心玩魔方、原地蹲下玩玩具汽车、鲸鱼吐泡泡特效、原地跳跃抓碎头顶物品、玩游戏气急败坏、玩水枪、小提琴演奏、蓝鲸现世、优雅女仆舞
  轻快摇摆舞、可爱宅舞、吹气球、动物环绕、放风筝、拆礼物、变鸽子、扑克魔术、抽陀螺
  吹笛子、蝴蝶蜜蜂环绕头顶开花、撸猫、凭空生花、骑木马、三球抛接、踢毽子、下五子棋、荡秋千
【吃什么】吃白饭、大口吃零食、吃Token、吃早餐、吃午餐、吃晚餐、吃冰淇淋融化、吃大闸蟹、吃糖葫芦
  吃长寿面、吃西瓜、涮火锅
【时节】被落叶淹没、中秋赏月吃月饼、堆雪人、放烟花、吃粽子、吃年糕、吃青团、吃腊八粥、吃重阳糕
  收红包、写福字、穿针乞巧、舞狮头、讨糖南瓜灯、插茱萸赏菊、放河灯、萌化小幽灵、装点圣诞树
  放孔明灯、吃汤圆、吃饺子
【文字】是啊，吃什么、深度思考碎碎念
表情包（贴图，不是动画；也是 pet_action 的名字）：
  吃白饭的大肥鱼、吃饱饱摸肚子、压力一只大肥鱼、死掉了、深度睡眠、大的要来啦、Ciallo、哦鲸鲸、厉害了我的鲸
`

function pickCwd(agent) {
  const s = agent && agent.session
  const h = s && (s.header || s.meta)
  return String(
    (h && (h.cwd || h.workdir || h.workspace)) || (s && (s.cwd || s.workdir)) || '',
  )
}

function pickSessionId(agent) {
  return String((agent && (agent.sessionId || agent.id)) || '')
}

/**
 * 注入判定：只看「生效绑定」（binding.json 优先，读不到已回退 Config 值）。
 * @param {unknown} agent 当前 agent（payload.agent）
 * @param {{scope: string, workspaceMatch: string, sessionIds: string[]}} binding
 */
export function shouldInject(agent, binding) {
  const effective = binding && typeof binding === 'object' ? binding : {}
  if (effective.scope === 'session') {
    const id = pickSessionId(agent)
    const list = Array.isArray(effective.sessionIds)
      ? effective.sessionIds.map((x) => String(x).trim()).filter(Boolean)
      : []
    return list.length > 0 && list.some((x) => id === x || id.includes(x))
  }
  const cwd = pickCwd(agent)
  const match = String(effective.workspaceMatch ?? '')
  return match ? cwd.includes(match) : true
}

/**
 * 检查当前会话的活跃上下文（surface）里，最新一条 pet-bridge 规则是否与 text 完全一致。
 * 一致就跳过追加，避免每轮都把 ~6KB 规则永久写进会话历史而白白消耗上下文寿命；
 * 压缩后若旧规则被移出 surface，或规则内容变了（如切换工具/修改 extraRule），会返回 false 自动补注一次。
 * 若宿主版本不提供 surface/snapshotEvents，则返回 false（回落原行为）。
 */
export function hasActiveBridgeRule(agent, text) {
  try {
    const session = agent && agent.session
    if (!session || typeof session.snapshotEvents !== 'function') return false
    const nodes = session.surface && session.surface.nodes
    if (!nodes) return false
    const surface = new Set(nodes)
    if (surface.size === 0) return false
    const events = session.snapshotEvents()
    if (!Array.isArray(events)) return false
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]
      if (!ev || ev.type !== 'user/message') continue
      const data = ev.data
      if (!data || !data.source || data.source.kind !== 'pet-bridge') continue
      if (!surface.has(ev.seq)) continue
      const content = data.content
      return Array.isArray(content)
        && content.length === 1
        && content[0]
        && content[0].type === 'text'
        && content[0].text === text
    }
    return false
  } catch {
    return false
  }
}

export function apply(ctx, config) {
  const cfg = { ...Config(config) }
  const bindingPath = defaultBindingPath()
  const logFn = (line) => log(cfg.logPath, line)
  // 独立模式要令牌：显式配置优先，留空时读配对上报落盘的 pet-token.json
  setPetTokenFile(cfg.petTokenFile, join(dirname(bindingPath), 'pet-token.json'))

  // ---------------------------------------------------------------------------
  // agents 服务：聊天投递要用（把用户输入塞进绑定的那个会话）。
  // 用可选注入（和 webServer 一样），服务不在时插件照常加载，只是 /chat 报 no-agent。
  // ---------------------------------------------------------------------------
  let agentsRef = null
  if (typeof ctx.inject === 'function') {
    ctx.inject(['agents'], (scoped) => {
      agentsRef = scoped.agents || null
      logFn(`agents 服务已就绪（可投递聊天）`)
      // 诊断（一次性）：把 agents 服务暴露的方法名全打出来，
      // 用来判断有没有"追加消息但不占有 agent"的安全接口。
      try {
        const own = agentsRef ? Object.keys(agentsRef) : []
        const proto = agentsRef ? Object.getOwnPropertyNames(Object.getPrototypeOf(agentsRef) || {}) : []
        logFn(`agents API 面：own=[${own.join(',')}] proto=[${proto.filter((k) => k !== 'constructor').join(',')}]`)
        for (const k of ['enter', 'detachEntered', 'get', 'resume', 'isOwnedBy']) {
          try {
            const fn = agentsRef[k]
            logFn(`  ${k}(${typeof fn === 'function' ? fn.length : '?'}) :: ${String(fn).slice(0, 260).replace(/\s+/g, ' ')}`)
          } catch (e) { logFn(`  ${k} 读取失败`) }
        }
      } catch (e) {
        logFn('agents API 面读取失败：' + String((e && e.message) || e))
      }
      if (typeof scoped.effect === 'function') {
        scoped.effect(() => () => {
          agentsRef = null
        }, 'dsh-pet-bridge: agents ref')
      }
    })
  }

  // 识别：用 DSH 自带的 speechToText。
  // 为什么这么做：本地用户必然开着 DSH（QQBot 就跑在里面），DSH 本来就带识别能力，
  // 用户很可能已经启用并装好依赖 —— 桌宠没必要再装一份原生模块 + 下一份模型。
  // 调用方式与 dsh-pet 插件模式完全一致（见 dsh-pet 的 src/host/voice/hear.ts）。
  let speechRef = null
  const bindSpeech = (scoped) => {
    speechRef = (scoped && scoped.speechToText) || null
    logFn(
      'speechToText 服务' +
        (speechRef ? '已就绪（桌宠可以直接用 DSH 自带的识别）' : '不可用（DSH 没启用识别插件）'),
    )
  }
  try {
    if (typeof ctx.get === 'function') bindSpeech(ctx)
  } catch {
    /* 取不到就走 inject */
  }
  if (speechRef === null && typeof ctx.inject === 'function') {
    ctx.inject(['speechToText'], (scoped) => {
      bindSpeech(scoped)
      if (typeof scoped.effect === 'function') {
        scoped.effect(() => () => {
          speechRef = null
        }, 'dsh-pet-bridge: speechToText ref')
      }
    })
  }

  /** 按绑定找当前在跑的那个 agent */
  const findBoundAgent = () => {
    try {
      if (!agentsRef || typeof agentsRef.list !== 'function') return null
      const list = agentsRef.list()
      const binding = effectiveBinding(cfg, { path: bindingPath, log: logFn })
      // scope=workspace 也要能认出活跃会话。
      // 原来只在 scope=session 时取 sessionIds，而本机常用 scope=workspace →
      // ids 恒为空 → 本函数永远返回 null → 每次都 resume（借写句柄）→
      // 用完 dispose 会把 QQBot 手里的 agent 拆掉 → 「桌宠聊完 QQ 就不通」。
      let ids = []
      if (binding.scope === 'session') {
        ids = (binding.sessionIds || []).map((x) => String(x))
      } else {
        const full = pickSessionForResume()
        if (full !== '') ids = [String(full)]
      }
      if (ids.length === 0) return null
      for (const a of list) {
        const sid = String((a && (a.sessionId || a.id)) || '')
        if (ids.some((x) => sid === x || sid.includes(String(x)))) return a
      }
      return null
    } catch (e) {
      logFn(`findBoundAgent error: ${e && e.message}`)
      return null
    }
  }

  /**
   * 把一句用户文本投进绑定的会话（等价于"用户在那个对话里打字"）。
   * 用 agent.followup(UserMessage)——与 dsh-qqbot 收到 QQ 消息后完全同一套做法
   * （证据：dsh-qqbot/lib/transport/inbound.js:41-46）。
   */
  let pendingChatAt = 0

  /** 把 8 位短 id 解析成完整 sessionId（resume 需要完整 id） */
  const resolveFullSessionId = (shortId) => {
    try {
      const binding = effectiveBinding(cfg, { path: bindingPath, log: logFn })
      const found = discoverSessions({})
      const list = Array.isArray(found) ? found : (found && Array.isArray(found.sessions) ? found.sessions : [])
      const wanted = String(shortId || '')
      for (const s2 of list) {
        const full = String(s2.fullId || '')
        const short = String(s2.id || '')
        if (full === wanted || short === wanted || full.startsWith(wanted)) return full
      }
      // 兜底：绑定里写的就是完整 id
      if (wanted.includes('-')) return wanted
      return ''
    } catch (e) {
      logFn('resolveFullSessionId 失败：' + String((e && e.message) || e))
      return ''
    }
  }

  /**
   * 会话没活时把它拉起来。
   *
   * 为什么需要：桌宠可能在任何时刻说话，而绑定的会话此刻未必有活的 agent
   * （例如 QQ 那边一整天没消息）。DSH 的 agents.resume 能按持久化 id 恢复。
   */
  /**
   * 从「持久化会话列表」里挑出要拉起的那个。
   *
   * scope=session → 按 id 找；
   * scope=workspace → 按 workspaceKey 包含 workspaceMatch（默认 dsh-qqbot）找，
   *   多个时取最近活跃的 —— 这就是"用户那条 QQ 会话"，不需要他填 id。
   */
  const pickSessionForResume = () => {
    const binding = effectiveBinding(cfg, { path: bindingPath, log: logFn })
    const found = discoverSessions({})
    const list = Array.isArray(found) ? found : found && Array.isArray(found.sessions) ? found.sessions : []
    if (list.length === 0) return ''
    if (binding.scope === 'session') {
      const ids = binding.sessionIds || []
      if (ids.length === 0) return ''
      return resolveFullSessionId(ids[0])
    }
    const match = String(binding.workspaceMatch || 'dsh-qqbot')
    const hits = list.filter((it) => String(it.workspaceKey || '').includes(match))
    if (hits.length === 0) return ''
    hits.sort((a, b) => String(b.lastActive || '').localeCompare(String(a.lastActive || '')))
    logFn('pickSessionForResume：按 workspace 选中 ' + String(hits[0].fullId || '').slice(0, 12) + '…')
    return String(hits[0].fullId || '')
  }

  const resumeBoundAgent = async () => {
    if (!agentsRef || typeof agentsRef.resume !== 'function') return null
    const full = pickSessionForResume()
    if (!full) {
      logFn('resumeBoundAgent：解析不到完整 sessionId，跳过')
      return null
    }
    const resumeId = String(full).startsWith('session-') ? String(full) : 'session-' + String(full)
    // 为什么要重试：QQ 那一轮刚回完时，会话的写句柄可能还没释放，
    // resume 会报 "already owned by an active write handle"（实测日志里就是这条）。
    // 等几百毫秒再试通常就好了 —— 比直接告诉用户"连不上"强。
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      try {
        logFn(`resumeBoundAgent：第 ${attempt} 次尝试拉起 ${resumeId.slice(0, 16)}…`)
        const handle = await agentsRef.resume({ resumeSessionId: resumeId })
        const agent = handle && handle.agent ? handle.agent : handle
        // handle 要留住引用：被回收后 agent 就不能再 followup
        lastHandle = handle
        logFn('resumeBoundAgent：已拉起 ' + String((agent && (agent.sessionId || agent.id)) || full).slice(0, 12))
        return agent || null
      } catch (e) {
        const msg = String((e && e.message) || e)
        logFn(`resumeBoundAgent 第 ${attempt} 次失败：${msg}`)
        // 只有「被别的写句柄占着」值得等；其它（找不到会话）等也没用
        if (!/already owned|active write handle/i.test(msg)) return null
        await new Promise((r) => setTimeout(r, 700))
      }
    }
    return null
  }

  /** 最近一次拿到的 agent 与 resume 返回的 handle（handle 被回收后 agent 就失效） */
  let cachedAgent = null
  let lastHandle = null

  /**
   * 把我们「借来」的会话**立刻还回去**。
   *
   * 为什么必须还：resume 会拿到会话的写句柄；只要我们一直握着它，
   * 别的通道（QQBot）再想写这个会话就会被拒 ——「already owned by an active write handle」。
   * 实测：QQ 那边就是这样被堵住的。桥只在"自己这一轮"期间借用，用完立刻释放。
   */
  const releaseAgent = async () => {
    const handle = lastHandle
    lastHandle = null
    cachedAgent = null
    // [2026-11-22 同时通] allowResume=true 时借完**不 dispose**，让会话保持加载：
    // QQ 与桌宠共用同一个活 agent（followup 不需要 resume，不会被写句柄堵），
    // 两边就都能通。原来 dispose 会把 QQBot 的 agent 拆掉→QQ 哑。
    if (cfg.allowResume === true) return
    if (!handle || typeof handle.dispose !== 'function') return
    try {
      await handle.dispose()
    } catch (e) {
      logFn('releaseAgent 失败：' + String((e && e.message) || e))
    }
  }

  /** 按完整 id 直接问注册表（比在 list 里做字符串匹配可靠） */
  const agentById = () => {
    if (!agentsRef || typeof agentsRef.get !== 'function') return null
    const full = pickSessionForResume()
    if (!full) return null
    const id = String(full).startsWith('session-') ? String(full) : 'session-' + String(full)
    try {
      return agentsRef.get(id) || null
    } catch {
      return null
    }
  }

  /**
 * 会话不活跃时，是否允许桥 resume 借来用。
 *
 * 默认 false：resume 拿到的是写句柄，用完必须 dispose；而 dispose 会让
 * QQBot 内存里 record.agent 指向的同一会话失效 —— 表现为「桌宠聊过之后 QQ 就不通了」。
 * 第一阶段宁可不借：找不到活跃会话就明确告诉用户"先在 QQ 里说一句"。
 */
const allowResume = cfg.allowResume === true

const injectUserText = async (text, image) => {
    // 顺序：活的 list 匹配 → 上次缓存的 → 按 id 直接取 → resume（带重试）
    let agent = findBoundAgent()
    if (!agent && cachedAgent && typeof cachedAgent.followup === 'function') agent = cachedAgent
    if (!agent) agent = agentById()
    if (!agent && allowResume) agent = await resumeBoundAgent()
  if (!agent && !allowResume) {
    // 不改配置、不借会话：直接告诉调用方"先在 QQ 里说一句"。
    // 这样 QQBot 的会话记录不会被动到，QQ 通道永远安全。
    return {
      ok: false,
      reason: 'no-agent',
      message: '这个会话当前不活跃（QQ 那边没动静）。先在 QQ 里说一句，把她叫醒，再回桌宠这边说话。',
    }
  }
    if (agent) cachedAgent = agent
    else cachedAgent = null
    if (!agent) {
      return { ok: false, reason: 'no-agent', message: '绑定的会话当前不在跑，且自动拉起失败' }
    }
    let createUserMessage
    try {
      ({ createUserMessage } = await import('@deepseek-ai/dsh-llm'))
    } catch (e) {
      return { ok: false, reason: 'no-agent', message: '@deepseek-ai/dsh-llm 不可用：' + String((e && e.message) || e) }
    }
    // [PATCH] 图片支持：用 DSH 附件服务存图（与 QQBot 收图同一套 API），
    // 会话里放真正的 image 块 —— 图片字节不写进 session log，只留引用。
    const content = [{ type: 'text', text }]
    if (image && image.data) {
      try {
        const attachments = ctx.get('attachments')
        if (attachments && typeof attachments.saveImage === 'function') {
          const ref = await attachments.saveImage({
            data: Buffer.from(String(image.data), 'base64'),
            mediaType: String(image.mediaType || 'image/jpeg'),
            name: 'pet-chat.jpg',
          })
          content.push({ type: 'image', attachment: ref })
          logFn('injectUserText 图片已存附件: ' + String(ref && (ref.attachmentId || ref.id || 'ok')))
        } else {
          logFn('injectUserText 图片降级：没有 attachments 服务')
          content[0] = { type: 'text', text: text + '（主人发来一张图，但当前宿主没有附件服务，看不到）' }
        }
      } catch (e) {
        logFn('injectUserText 图片保存失败: ' + String((e && e.message) || e))
      }
    }
    const message = createUserMessage({ content, source: { kind: 'user' } })
    agent.followup(message)
    pendingChatAt = Date.now()
    const sid = String(agent.sessionId || agent.id || '')
    logFn(`injectUserText → session=${sid.slice(0, 12)} text=${String(text).slice(0, 30)}`)
    return { ok: true, sessionId: sid }
  }

  // ---------------------------------------------------------------------------
  // 桌宠工具：把「说话 / 演动作 / 走路」注册成 LLM 工具（function calling）。
  // 装了本插件的会话就能直接调它们，聊天里不再出现 <!--&&...&&--> 这种标记；
  // 工具服务不可用时自动退回老的标记方案（tagsReady=false）。
  // ---------------------------------------------------------------------------
  let toolsReady = false
  // 先试直接取（dsh-qqbot 就是这么用的）；取不到再走 inject 等它就绪
  try {
    if (typeof ctx.get === 'function' && ctx.get('tools')) {
      toolsReady = registerPetTools(ctx, {
        getConfig: () => cfg,
        log: logFn,
        // 工具执行时精确判断调用方：只有绑定会话（QQ/小鱼那条）才允许动桌宠
        isBoundAgent: (agent) => shouldInject(agent, effectiveBinding(cfg, { path: bindingPath, log: logFn })),
      })
    }
  } catch (e) {
    logFn('直接注册桌宠工具失败：' + String((e && e.message) || e))
  }
  if (!toolsReady && typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (scoped) => {
      try {
        toolsReady = registerPetTools(scoped, {
          getConfig: () => cfg,
          log: logFn,
          isBoundAgent: (agent) => shouldInject(agent, effectiveBinding(cfg, { path: bindingPath, log: logFn })),
        })
      } catch (e) {
        logFn('注册桌宠工具失败：' + String((e && e.message) || e))
      }
      if (typeof scoped.effect === 'function') {
        scoped.effect(() => () => {
          toolsReady = false
        }, 'dsh-pet-bridge: pet tools')
      }
    })
  }

  const initial = readBinding({ path: bindingPath, log: logFn })
  logFn(`bridge loaded: enabled=${cfg.enabled} injectRule=${cfg.injectRule} config.scope=${cfg.scope} config.match=${cfg.workspaceMatch} config.sessions=${JSON.stringify(cfg.sessionIds)}`)
  logFn(`binding path=${bindingPath} exists=${initial.exists} reason=${initial.reason} → effective=${initial.ok ? `binding.json(scope=${initial.binding.scope}, match=${initial.binding.workspaceMatch}, sessions=${initial.binding.sessionIds.length})` : 'config'}`)
  if (!schemaIsReal) {
    logFn(`warn: @deepseek-ai/schemastery 未解析到（${schemaError}），Config 退化为内置最小实现（仅在 DSH 之外自检时发生）`)
  }

  // 路由注册：webServer 是可选注入 —— 服务未就绪（CLI/headless）时回调不跑，插件照常加载；
  // 服务就绪/替换时回调重跑，scoped.effect 连带注销旧路由。与 dsh-qqbot 的写法一致。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (scoped) => {
      const webServer = scoped.webServer
      if (webServer === undefined || typeof webServer.register !== 'function') {
        logFn('webServer 不可用，跳过 /pet-bridge 路由（仍按 binding.json + Config 注入）')
        return
      }
      const dispose = registerPetBridgeRoutes(webServer, {
      log: logFn,
      bindingPath,
      injectUserText,
      releaseAgent,
      hear: (audio, language) => hearViaDsh(speechRef, audio, language),
      pairingRequired: cfg.pairingRequired,
      // 允许在会话不活跃时 resume 借来用吗？默认 false ——
      // resume 之后必须 dispose，而 dispose 会让 QQBot 手里的 agent 失效，
      // 表现为「桌宠聊完之后 QQ 就不通了」。第一阶段宁可不借。
      allowResume: cfg.allowResume === true,
      petUrl: cfg.petUrl,
      // 状态卡片要显示「令牌用的哪个文件」「投递开关」
      petTokenFile: cfg.petTokenFile,
      enabled: cfg.enabled !== false,
      scope: cfg.scope,
      sessionIds: cfg.sessionIds,
      workspaceMatch: cfg.workspaceMatch,
      injectRule: cfg.injectRule !== false,
      dispatch: cfg.dispatch === true,
      // 桌宠渲染端报到：记就绪 + 补发未就绪期间攒下的那条气泡
      onPetReady: () => {
        notePetReady()
        return redispatchPending(cfg.logPath)
      },
    })
      scoped.effect(() => dispose, 'dsh-pet-bridge: /pet-bridge routes')

      // [2026-11-22 修正] 自动跟随默认**关**。原实现只要本机桥的 petUrl 是 loopback 就抢，
      // 结果桌宠的 bridge.json 被从 NAS 抢到本机 → NAS 那边的注册失效（petToken=rejected、
      // pet.online=false），而主人的小鱼在 NAS 上 —— 等于把「她跟谁说话」改错了。
      // 现在只有显式 autoClaimPet=true 才抢；多桥并存时谁都不许默默改路由。
      const claimLocalPet = (tries) => {
        try {
          if (cfg.autoClaimPet !== true) return
          const petHost = new URL(cfg.petUrl || 'http://127.0.0.1').hostname
          if (!['127.0.0.1', 'localhost', '::1'].includes(petHost)) return
          if (!cfg.petTokenFile) return
          const addr = webServer.server && typeof webServer.server.address === 'function' ? webServer.server.address() : null
          const port = addr && addr.port
          if (!port) { if (tries > 0) setTimeout(() => claimLocalPet(tries - 1), 1500); return }
          const bjPath = join(dirname(cfg.petTokenFile), 'bridge.json')
          const base = `http://127.0.0.1:${port}/pet-bridge`
          let cur = null
          try { cur = JSON.parse(readFileSync(bjPath, 'utf8')) } catch { /* 首次 */ }
          if (cur && cur.url === base) return
          const secret = ensureSecret(join(dirname(bindingPath), 'secret.json'))
          writeFileSync(bjPath, JSON.stringify({ url: base, pairingCode: secret, updatedAt: new Date().toISOString() }, null, 2))
          logFn(`自动跟随：桌宠桥指向本机 ${base}`)
        } catch (e) {
          logFn('自动跟随失败: ' + ((e && e.message) || e))
        }
      }
      claimLocalPet(2)
    })
  } else {
    logFn('ctx.inject 不可用，跳过 /pet-bridge 路由（仅按 binding.json + Config 注入）')
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    try {
      if (!cfg.enabled || !cfg.injectRule) {
        noteTurnBound(false)
        return decision
      }
      if (!decision || decision.kind !== 'enter') return decision
      if (payload.step !== undefined && payload.step !== 1) return decision
      // 每轮都读一次 binding.json：浏览器半保存后立刻生效，不依赖插件重载
      const binding = effectiveBinding(cfg, { path: bindingPath, log: logFn })
      // 先把"这一轮是不是绑定会话"告诉工具层：非绑定会话里 pet_* 工具一律拒绝执行
      noteTurnBound(shouldInject(payload.agent, binding))
      if (!shouldInject(payload.agent, binding)) return decision
      const sid = pickSessionId(payload.agent) || '?'
      const cwd = pickCwd(payload.agent)
      const baseRule = toolsReady ? TOOL_RULE : RULE
      const text = cfg.extraRule ? `${baseRule}\n\n${cfg.extraRule}` : baseRule
      if (hasActiveBridgeRule(payload.agent, text)) {
        return decision
      }
      logFn(`inject session=${sid} cwd=${cwd} turn=${payload.turn} step=${payload.step} binding=${binding.source} scope=${binding.scope}`)
      return {
        ...decision,
        messages: [...decision.messages, {
          role: 'user',
          // ⚠️ 必须带 id：DSH 的会话校验要求每个 user/message 都有标识，
          // 缺 id 的记录会在下次加载会话时报
          //   "session event at seq N lacks an identified message" → 整条会话被判 corrupt。
          // （2026-11-08 事故：55 条无 id 注入把小鱼会话弄成"加载失败"，就是这里少了一行）
          id: crypto.randomUUID(),
          content: [{ type: 'text', text }],
          source: { kind: 'pet-bridge', form: 'snapshot' },
        }],
      }
    } catch (e) {
      logFn(`inject error: ${e && e.message}`)
      return decision
    }
  })

  // ---------------------------------------------------------------------------
  // 投递器：她的回复里出现 `<!--&&动作名&&-->` → 驱动桌宠（气泡 + 延迟动作）
  //   · 只对绑定的会话生效（复用同一份 binding，和注入口径完全一致）
  //   · 桌宠没开 → 静默失败，绝不影响 QQ 通信
  // ---------------------------------------------------------------------------
  try {
    const stop = startDispatcher(ctx, {
      getConfig: () => cfg,
      isToolsReady: () => toolsReady,
      // 她这一轮调过 pet_say 就别再兜底弹，否则会重复（实测"说了两次话"）
      lastSayAt: () => getLastPetSayAt(),
      consumePendingChat: () => { const t = pendingChatAt; pendingChatAt = 0; return t },
      isBoundSession: (sessionId, cwd) => {
        if (!cfg.enabled || cfg.dispatch === false) return false
        const binding = effectiveBinding(cfg, { path: bindingPath, log: logFn })
        if (binding.scope === 'session') {
          const list = Array.isArray(binding.sessionIds) ? binding.sessionIds : []
          return list.length > 0 && list.some((x) => sessionId === x || sessionId.includes(String(x)))
        }
        const match = String(binding.workspaceMatch ?? '')
        return match ? cwd.includes(match) : true
      },
    })
    logFn(`dispatcher started → petUrl=${cfg.petUrl} dispatch=${cfg.dispatch}`)
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => stop, 'dsh-pet-bridge: dispatcher')
    }
  } catch (e) {
    logFn(`dispatcher 启动失败：${e && e.message}`)
  }
}
