/**
 * 桥的语音识别口：把桌宠录到的音频交给**本机 DSH 已经开好的识别能力**。
 *
 * 为什么这么做（而不是在桌宠里另装一套引擎）：
 *   本地用户必然开着 DSH —— QQBot 就跑在里面，关了连会话都没有。
 *   而 DSH 本来就带识别（SenseVoice 等），用户很可能已经启用并装好了依赖。
 *   那桌宠就没必要再装一份原生模块 + 下一份模型：**直接用他现成的**。
 *
 * 能力来自 `ctx.get('speechToText')`，调用方式与 dsh-pet 上游插件模式完全一致
 * （见 dsh-pet 的 src/host/voice/hear.ts）：
 *   const speech = ctx.get('speechToText')
 *   if (!speech || typeof speech.transcribe !== 'function') → 不支持
 *   if (speech.listProviders().length === 0) → DSH 里没启用识别
 *   const spec = speech.resolve({ audio, language })
 *   const t = await withTimeout(speech.transcribe(spec, signal))
 *   → t.text
 *
 * 失败一律给人话：让用户知道「去 DSH 开哪一项」，而不是抛个 unsupported 就完事。
 */

/** 识别超时：本地 CPU 推理一句话远低于此 */
const HEAR_TIMEOUT_MS = 30_000

/**
 * 用一段 WAV 换文字。
 *
 * @param speech DSH 的 speechToText 服务（可能为 undefined）
 * @param audio  16kHz/单声道/PCM16 的 WAV 字节
 * @param language 语言提示（'zh' 等；空串交给 DSH 默认）
 * @returns { ok:true, text } 或 { ok:false, reason, message }
 */
export async function hearViaDsh(speech, audio, language) {
  if (speech === undefined || speech === null || typeof speech.transcribe !== 'function') {
    return {
      ok: false,
      reason: 'unsupported',
      message:
        '这台 DSH 没有语音识别服务：在 DSH 里启用「语音识别」插件（experimental-speech-to-text）后重试',
    }
  }

  let providers = []
  try {
    providers = typeof speech.listProviders === 'function' ? speech.listProviders() : []
  } catch {
    providers = []
  }
  if (Array.isArray(providers) && providers.length === 0) {
    return {
      ok: false,
      reason: 'unsupported',
      message:
        'DSH 里语音识别插件开着，但没有任何可用的识别引擎：去 DSH 设置里选一个（如 SenseVoice 本地）并等它把依赖/模型装好',
    }
  }

  let spec
  try {
    spec = speech.resolve({ audio, language: String(language || '') })
  } catch (e) {
    return {
      ok: false,
      reason: 'bad-request',
      message: 'DSH 拒绝了这段音频：' + String((e && e.message) || e),
    }
  }

  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), HEAR_TIMEOUT_MS)
  try {
    const result = await speech.transcribe(spec, ctrl.signal)
    const text = result !== null && typeof result === 'object' ? String(result.text ?? '') : String(result ?? '')
    return { ok: true, text: text.trim() }
  } catch (e) {
    const msg = String((e && e.message) || e)
    const friendly = /abort|timeout/i.test(msg) ? '识别超时（DSH 那边可能还在装模型）' : msg
    return { ok: false, reason: 'generate-error', message: friendly }
  } finally {
    clearTimeout(timer)
  }
}
