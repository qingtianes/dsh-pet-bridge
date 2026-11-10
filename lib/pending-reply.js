/**
 * 等某一轮对话的回复。
 *
 * 为什么需要：桥的 `POST /pet-bridge/chat` 原本只做"投递"（fire-and-forget），
 * 但桌宠那边要的是**这一轮的回复文字**（它把回复显示在气泡里）。
 * 所以投递之后要挂起等一会儿，等投递器看到这一会话的 `assistant/message` 再解开。
 *
 * 时序上必须先 `expectReply()` 再投递 —— 反过来可能错过很快的回复。
 *
 * 同一会话同时只允许一个等待（按 sessionId 单槽）：桌宠那边是串行队列，
 * 正常不会并发；真并发时后来的顶掉前面的，前一个立刻以 null 结束，不会挂死。
 */

/** sessionId → { resolve, timer } */
const waiters = new Map()

/**
 * 等这个会话的下一句回复。
 * @param {string} sessionId 完整或短 id 都行（按前缀匹配）
 * @param {number} timeoutMs 上限
 * @returns {Promise<string|null>} 回复正文；超时/被顶掉返回 null
 */
export function expectReply(sessionId, timeoutMs = 180_000) {
  const key = String(sessionId || '').replace(/^session-/, '').slice(0, 8)
  // 顶掉同会话的上一个等待
  const prev = waiters.get(key)
  if (prev) {
    clearTimeout(prev.timer)
    prev.resolve(null)
    waiters.delete(key)
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (waiters.get(key) && waiters.get(key).timer === timer) waiters.delete(key)
      resolve(null)
    }, timeoutMs)
    waiters.set(key, { resolve, timer })
  })
}

/**
 * 投递器看到 assistant/message 时调它。
 * @param {string} sessionId
 * @param {string} text 回复正文
 * @returns {boolean} 是否有人正在等（true = 已被消费，调用方别再重复显示）
 */
export function deliverReply(sessionId, text) {
  const key = String(sessionId || '').replace(/^session-/, '').slice(0, 8)
  const w = waiters.get(key)
  if (!w) return false
  clearTimeout(w.timer)
  waiters.delete(key)
  w.resolve(String(text || ''))
  return true
}

/** 当前有几个在等（排障用） */
export function pendingCount() {
  return waiters.size
}
