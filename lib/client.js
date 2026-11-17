/**
 * dsh-pet-bridge · 浏览器半（classic script）
 *
 * ⚠️ 这个文件由 DSH 用 **普通 <script>** 加载（不是 ESM），所以：
 *    - 顶层禁止 import / export（写了就是语法错误，整行插件直接 failed）
 *    - 唯一入口是 window.__ModuleLoader__.load({ id, factory })
 * 证据：dsh-video-storyboard/lib/client.js:1-8、dsh-pet/src/client/index.ts:1-16、
 *       @deepseek-ai/dsh-client-modules/lib/index.js:494-498（script-src 经典脚本）。
 *
 * 它挂两个 keyed 槽（插件页 = dsh-client-ui-plugin-manager）：
 *    plugins.bundle.config  key='dsh-pet-bridge'                    → bundle 详情页内嵌配置区
 *    plugins.row.config     key='dsh-pet-bridge#dsh-pet-bridge'     → 行详情页「配置 …」
 * 数据全部走宿主自己注册的同源相对路径路由 /pet-bridge/*（见 HTTP-API.md）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-pet-bridge',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports

    var React = require('react')
    var h = React.createElement
    var useEffect = React.useEffect
    var useMemo = React.useMemo
    var useState = React.useState

    /** 宿主前缀路由（lib/routes.js 的 ROUTE_PREFIX）——必须是相对路径，不能带端口/域名 */
    var API = '/pet-bridge'
    /** 样式注入用的唯一标记（重复挂载只注入一次） */
    var CSS_SELECTOR = 'style[data-plugin-css="dsh-pet-bridge/config"]'
    /** 会话列表一次最多拉多少条（宿主默认 50，上限 500） */
    var SESSION_LIMIT = 200
    var DEFAULT_MATCH = 'dsh-qqbot'

    var CSS = [
      '[data-dsh-pet-bridge]{color:var(--dsw-alias-label-primary,currentColor);font-size:13px;line-height:20px}',
      '[data-dsh-pet-bridge] *{box-sizing:border-box}',
      '[data-dsh-pet-bridge] .pb-head{margin:0 0 14px}',
      '[data-dsh-pet-bridge] .pb-title{margin:0;font-size:14px;line-height:22px;font-weight:600}',
      '[data-dsh-pet-bridge] .pb-hint{margin:4px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,currentColor)}',
      '[data-dsh-pet-bridge] .pb-section{padding:14px 0;border-top:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28))}',
      '[data-dsh-pet-bridge] .pb-section:first-of-type{padding-top:0;border-top:0}',
      '[data-dsh-pet-bridge] .pb-sec-title{margin:0 0 10px;font-size:13px;line-height:20px;font-weight:600}',
      '[data-dsh-pet-bridge] .pb-radios{display:flex;flex-wrap:wrap;gap:8px 20px}',
      '[data-dsh-pet-bridge] .pb-radio{display:inline-flex;align-items:center;gap:7px;cursor:pointer}',
      '[data-dsh-pet-bridge] .pb-radio input{accent-color:var(--dsw-alias-brand-primary,currentColor);margin:0}',
    
  '[data-dsh-pet-bridge] .pb-statuscard{background:var(--dsw-alias-bg-layer-1,transparent);border-radius:8px;padding:12px 14px;margin-bottom:4px}',
  '[data-dsh-pet-bridge] .pb-statusgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px 18px;margin-top:8px}',
  '[data-dsh-pet-bridge] .pb-statusitem{display:flex;align-items:center;gap:6px;font-size:12px;line-height:18px}',
  '[data-dsh-pet-bridge] .pb-dot{font-size:9px;line-height:1}',
  '[data-dsh-pet-bridge] .pb-dot.is-ok{color:var(--dsw-alias-state-success-primary,currentColor)}',
  '[data-dsh-pet-bridge] .pb-dot.is-error{color:var(--dsw-alias-label-error,var(--dsw-alias-state-error-primary,currentColor))}',
  '[data-dsh-pet-bridge] .pb-statuslabel{color:var(--dsw-alias-label-secondary,currentColor)}',
  '[data-dsh-pet-bridge] .pb-statusvalue{color:var(--dsw-alias-label-primary,currentColor);font-weight:500}',
  '[data-dsh-pet-bridge] .pb-pairrow{display:flex;align-items:center;gap:12px;margin-top:8px;flex-wrap:wrap}',
  '[data-dsh-pet-bridge] .pb-paircode{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:22px;font-weight:600;letter-spacing:3px;color:var(--dsw-alias-label-primary,currentColor);user-select:all}',
  '[data-dsh-pet-bridge] .pb-paircode.is-expired{font-size:14px;letter-spacing:0;color:var(--dsw-alias-label-tertiary,currentColor)}',
  '[data-dsh-pet-bridge] .pb-pairleft{font-size:12px;color:var(--dsw-alias-label-secondary,currentColor)}',
  '[data-dsh-pet-bridge] .pb-mini{border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));background:transparent;border-radius:6px;padding:2px 10px;font-size:12px;cursor:pointer;color:var(--dsw-alias-label-primary,currentColor)}',
  '[data-dsh-pet-bridge] .pb-mini:hover{background:var(--dsw-alias-interactive-bg-hover,transparent)}',
  '[data-dsh-pet-bridge] .pb-addrs{margin-top:8px;display:flex;flex-direction:column;gap:3px}',
  '[data-dsh-pet-bridge] .pb-addrrow{font-size:12px;line-height:18px;display:flex;gap:6px;align-items:baseline;flex-wrap:wrap}',
  '[data-dsh-pet-bridge] .pb-addrlabel{color:var(--dsw-alias-label-secondary,currentColor);flex:none}',
  '[data-dsh-pet-bridge] .pb-addrurl{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11px;background:var(--dsw-alias-interactive-bg-hover,transparent);padding:1px 5px;border-radius:4px;user-select:all;word-break:break-all}',
  '[data-dsh-pet-bridge] .pb-field{display:flex;align-items:center;gap:8px;margin-top:10px}',
      '[data-dsh-pet-bridge] .pb-label{font-size:12px;color:var(--dsw-alias-label-secondary,currentColor)}',
      '[data-dsh-pet-bridge] .pb-input{height:30px;padding:0 9px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));border-radius:8px;background:var(--dsw-alias-bg-layer-1,transparent);color:inherit;font:inherit;font-size:13px;outline:none;min-width:0}',
      '[data-dsh-pet-bridge] .pb-input:focus{border-color:var(--dsw-alias-brand-primary,rgba(128,128,128,.45));box-shadow:0 0 0 3px rgba(79,124,255,.14)}',
      '[data-dsh-pet-bridge] .pb-toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:10px}',
      '[data-dsh-pet-bridge] .pb-search{flex:1 1 180px;min-width:140px}',
      '[data-dsh-pet-bridge] .pb-btn{display:inline-flex;align-items:center;justify-content:center;height:28px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));border-radius:8px;background:transparent;color:inherit;font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}',
      '[data-dsh-pet-bridge] .pb-btn:hover{background:var(--dsw-alias-interactive-bg-hover,transparent)}',
      '[data-dsh-pet-bridge] .pb-btn:disabled{opacity:.5;cursor:default}',
      '[data-dsh-pet-bridge] .pb-btn-primary{height:32px;padding:0 14px;border-color:transparent;background:var(--dsw-alias-button-primary-fill,transparent);color:var(--dsw-alias-label-primary-foreground,currentColor);font-size:13px}',
      '[data-dsh-pet-bridge] .pb-btn-primary:hover{background:var(--dsw-alias-button-primary-hover,transparent)}',
      '[data-dsh-pet-bridge] .pb-count{margin-left:auto;font-size:12px;color:var(--dsw-alias-label-tertiary,currentColor);white-space:nowrap}',
      '[data-dsh-pet-bridge] .pb-groups{max-height:340px;overflow-y:auto;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));border-radius:8px}',
      '[data-dsh-pet-bridge] .pb-group{display:block}',
      '[data-dsh-pet-bridge] .pb-group+.pb-group{border-top:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28))}',
      '[data-dsh-pet-bridge] .pb-group-head{display:flex;align-items:center;gap:8px;width:100%;padding:7px 10px;border:0;background:var(--dsw-alias-bg-layer-2,transparent);color:inherit;font:inherit;font-size:12px;text-align:left;cursor:pointer}',
      '[data-dsh-pet-bridge] .pb-group-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '[data-dsh-pet-bridge] .pb-group-n{margin-left:auto;color:var(--dsw-alias-label-tertiary,currentColor);white-space:nowrap}',
      '[data-dsh-pet-bridge] .pb-list{list-style:none;margin:0;padding:0}',
      '[data-dsh-pet-bridge] .pb-row{display:flex;align-items:center;gap:9px;padding:5px 10px;border-top:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28))}',
      '[data-dsh-pet-bridge] .pb-row:hover{background:var(--dsw-alias-interactive-bg-hover,transparent)}',
      '[data-dsh-pet-bridge] .pb-row input{margin:0;accent-color:var(--dsw-alias-brand-primary,currentColor)}',
      '[data-dsh-pet-bridge] .pb-id{flex:none;width:72px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}',
      '[data-dsh-pet-bridge] .pb-tt{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '[data-dsh-pet-bridge] .pb-tt.is-empty{color:var(--dsw-alias-label-tertiary,currentColor)}',
      '[data-dsh-pet-bridge] .pb-ws{flex:0 1 auto;max-width:34%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:var(--dsw-alias-label-tertiary,currentColor)}',
      '[data-dsh-pet-bridge] .pb-when{flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary,currentColor);white-space:nowrap}',
      '[data-dsh-pet-bridge] .pb-empty{padding:16px 0;font-size:12px;color:var(--dsw-alias-label-tertiary,currentColor)}',
      '[data-dsh-pet-bridge] .pb-error{padding:10px 12px;border-radius:8px;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary,currentColor);background:rgba(229,72,77,.08)}',
      '[data-dsh-pet-bridge] .pb-orphans{margin:8px 0 0;font-size:11px;line-height:17px;color:var(--dsw-alias-label-tertiary,currentColor)}',
      '[data-dsh-pet-bridge] .pb-footer{display:flex;flex-wrap:wrap;align-items:center;gap:10px;padding-top:14px;border-top:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28))}',
      '[data-dsh-pet-bridge] .pb-status{flex:1 1 200px;min-width:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,currentColor);overflow-wrap:anywhere}',
      '[data-dsh-pet-bridge] .pb-status.is-ok{color:var(--dsw-alias-state-success-primary,currentColor)}',
      '[data-dsh-pet-bridge] .pb-status.is-error{color:var(--dsw-alias-state-error-primary,currentColor)}',
      '[data-dsh-pet-bridge] .pb-link{padding:0;border:0;background:transparent;color:var(--dsw-alias-brand-primary,currentColor);font:inherit;font-size:11px;cursor:pointer}',
      '@media(max-width:720px){[data-dsh-pet-bridge] .pb-ws{display:none}[data-dsh-pet-bridge] .pb-id{width:64px}}',
    ].join('')

    /** 只注入一次样式；重复挂载（bundle 页 + 行页）也不会重复插 <style> */
    function usePluginCss() {
      useEffect(function () {
        if (typeof document === 'undefined' || !document.head) return
        if (document.querySelector(CSS_SELECTOR)) return
        var style = document.createElement('style')
        style.setAttribute('data-plugin-css', 'dsh-pet-bridge/config')
        style.textContent = CSS
        document.head.appendChild(style)
      }, [])
    }

    /**
     * 同源相对路径请求。宿主失败一律回 {ok:false,reason,message}（HTTP-API.md），
     * 这里把 reason/message 拼进 Error，界面上直接能看。
     */
    function api(path, init) {
      var options = { cache: 'no-store' }
      if (init) {
        if (init.method) options.method = init.method
        if (init.body !== undefined) {
          options.body = init.body
          options.headers = { 'content-type': 'application/json' }
        }
      }
      return fetch(API + path, options).then(function (res) {
        return res.json().catch(function () { return {} }).then(function (data) {
          if (!res.ok || (data && data.ok === false)) {
            var message = (data && (data.message || data.reason)) || ('HTTP ' + res.status)
            var err = new Error(message)
            err.reason = (data && data.reason) || ''
            err.status = res.status
            throw err
          }
          return data || {}
        })
      })
    }

    /** 服务端返回的配置 → 组件内部形状（字段错了也给安全默认值） */
    function toConfig(raw) {
      var src = raw && typeof raw === 'object' ? raw : {}
      var ids = Array.isArray(src.sessionIds) ? src.sessionIds : []
      var out = []
      var seen = {}
      for (var i = 0; i < ids.length; i += 1) {
        var id = typeof ids[i] === 'string' ? ids[i].trim() : ''
        if (id === '' || seen[id] === true) continue
        seen[id] = true
        out.push(id)
      }
      return {
        scope: src.scope === 'session' ? 'session' : 'workspace',
        workspaceMatch: typeof src.workspaceMatch === 'string' ? src.workspaceMatch : DEFAULT_MATCH,
        sessionIds: out,
      }
    }

    /** 相对时间：刚刚 / N 分钟前 / N 小时前 / N 天前 / 日期 */
    function relTime(iso, now) {
      var t = Date.parse(String(iso || ''))
      if (!isFinite(t)) return ''
      var base = typeof now === 'number' ? now : Date.now()
      var diff = base - t
      if (diff < 0) diff = 0
      var minutes = Math.floor(diff / 60000)
      if (minutes < 1) return '刚刚'
      if (minutes < 60) return minutes + ' 分钟前'
      var hours = Math.floor(minutes / 60)
      if (hours < 24) return hours + ' 小时前'
      var days = Math.floor(hours / 24)
      if (days < 30) return days + ' 天前'
      return String(iso).slice(0, 10)
    }

    /** 会话是否被当前选择覆盖（保存的是前 8 位短 id，兼容完整 id 与前缀） */
    function isPicked(session, picked) {
      var list = picked || {}
      var short = session && session.id ? String(session.id) : ''
      var full = session && session.fullId ? String(session.fullId) : ''
      if (short !== '' && list[short] === true) return true
      if (full !== '' && list[full] === true) return true
      // 已存的是前缀形式（如 8 位）而列表给的是完整 id 时也算命中
      for (var key in list) {
        if (list[key] === true && full !== '' && full.indexOf(key) === 0) return true
      }
      return false
    }

    /** 已选列表里的一项是否就是这只会话（short/full/前缀 三种存法都认） */
    function sameSession(stored, session) {
      var cur = String(stored || '')
      if (cur === '') return false
      var short = session && session.id ? String(session.id) : ''
      var full = session && session.fullId ? String(session.fullId) : ''
      if (cur === short || cur === full) return true
      return full !== '' && cur.length < full.length && full.indexOf(cur) === 0
    }

    function toSet(ids) {
      var set = {}
      for (var i = 0; i < (ids || []).length; i += 1) {
        var id = typeof ids[i] === 'string' ? ids[i].trim() : ''
        if (id !== '') set[id] = true
      }
      return set
    }

    function PetBridgeConfig(props) {
      var isPage = !!props && props.view === 'page'

      usePluginCss()

      var phaseState = useState('loading') // loading | ready | error
      var phase = phaseState[0]
      var setPhase = phaseState[1]
      var errorState = useState('')
      var loadError = errorState[0]
      var setLoadError = errorState[1]
      var configState = useState(null)
      var config = configState[0]
      var setConfig = configState[1]
      var sessionsState = useState([])
      var sessions = sessionsState[0]
      var setSessions = sessionsState[1]
      var totalState = useState(0)
      var total = totalState[0]
      var setTotal = totalState[1]
      var rootState = useState('')
      var sessionsRoot = rootState[0]
      var setSessionsRoot = rootState[1]
      var existsState = useState(false)
      var exists = existsState[0]
      var setExists = existsState[1]
      var updatedState = useState('')
      var updatedAt = updatedState[0]
      var setUpdatedAt = updatedState[1]
      var queryState = useState('')
      var query = queryState[0]
      var setQuery = queryState[1]
      var collapsedState = useState({})
      var collapsed = collapsedState[0]
      var setCollapsed = collapsedState[1]
      var busyState = useState(false)
      var busy = busyState[0]
      var setBusy = busyState[1]
      var statusState = useState({ kind: 'idle', text: '' })
      var status = statusState[0]
      var setStatus = statusState[1]
      var reloadState = useState(0)
      // 状态卡片与配对码（2026-11-15 主人要求：配置页要能直接看见状态和配对码）
      var statusDataState = useState(null)
      var pairState = useState(null)
      var pairLeftState = useState(0)
      // 配对码默认不拉取：只有点了「显示配对码」才请求，减少无谓暴露（2026-11-15 主人安全要求）
      var pairShownState = useState(false)
      var reloadKey = reloadState[0]
      var setReloadKey = reloadState[1]
      var statusData = statusDataState[0]
      var setStatusData = statusDataState[1]
      var pair = pairState[0]
      var setPair = pairState[1]
      var pairLeft = pairLeftState[0]
      var setPairLeft = pairLeftState[1]
      var pairShown = pairShownState[0]
      var setPairShown = pairShownState[1]

      // 载入：并行取绑定 + 会话列表（只在 page 视图跑）
      useEffect(function () {
        if (!isPage) return undefined
        var alive = true
        setPhase('loading')
        setLoadError('')
        Promise.all([
          api('/config'),
          api('/sessions?limit=' + SESSION_LIMIT),
          // 状态失败不影响主流程（旧宿主没有这条路由时降级隐藏）；配对码改为按需拉
          api('/status').catch(function () { return null }),
        ]).then(function (out) {
          if (!alive) return
          var cfg = toConfig(out[0] && out[0].config)
          var list = out[1] && Array.isArray(out[1].sessions) ? out[1].sessions : []
          setConfig(cfg)
          setExists(!!(out[0] && out[0].exists))
          setUpdatedAt(String((out[0] && out[0].config && out[0].config.updatedAt) || ''))
          setSessions(list)
          setTotal(typeof (out[1] && out[1].total) === 'number' ? out[1].total : list.length)
          setSessionsRoot(String((out[1] && out[1].root) || ''))
          setStatusData(out[2] && out[2].ok ? out[2] : null)
          setPhase('ready')
          var pickedCount = cfg.sessionIds.length
          setStatus(pickedCount > 0
            ? { kind: 'idle', text: '当前绑定 ' + pickedCount + ' 个会话' }
            : { kind: 'idle', text: '' })
        }).catch(function (err) {
          if (!alive) return
          setPhase('error')
          setLoadError(String((err && (err.message || err.reason)) || err))
        })
        return function () { alive = false }
      }, [isPage, reloadKey])

      // 配对码倒计时：每秒减一，到 0 就标成已过期（点刷新重取）
      useEffect(function () {
        if (!pair) return undefined
        var left = Math.round((pair.expiresInMs || 0) / 1000)
        setPairLeft(left)
        var timer = setInterval(function () {
          left -= 1
          setPairLeft(left > 0 ? left : 0)
          if (left <= 0) clearInterval(timer)
        }, 1000)
        return function () { clearInterval(timer) }
      }, [pair])

      var pickedMap = useMemo(function () {
        return toSet(config ? config.sessionIds : [])
      }, [config])

      var filtered = useMemo(function () {
        var q = String(query || '').trim().toLowerCase()
        if (q === '') return sessions
        var out = []
        for (var i = 0; i < sessions.length; i += 1) {
          var s = sessions[i] || {}
          var hay = [s.id, s.fullId, s.workspaceKey, s.titleHint].join(' ').toLowerCase()
          if (hay.indexOf(q) >= 0) out.push(s)
        }
        return out
      }, [sessions, query])

      var groups = useMemo(function () {
        var order = []
        var bucket = {}
        for (var i = 0; i < filtered.length; i += 1) {
          var s = filtered[i] || {}
          var key = s.workspaceKey ? String(s.workspaceKey) : '(未知工作目录)'
          if (bucket[key] === undefined) {
            bucket[key] = []
            order.push(key)
          }
          bucket[key].push(s)
        }
        var out = []
        for (var j = 0; j < order.length; j += 1) out.push({ key: order[j], list: bucket[order[j]] })
        return out
      }, [filtered])

      var orphans = useMemo(function () {
        if (!config) return []
        var known = {}
        for (var i = 0; i < sessions.length; i += 1) {
          var s = sessions[i] || {}
          if (s.id) known[String(s.id)] = true
          if (s.fullId) known[String(s.fullId)] = true
        }
        var out = []
        for (var j = 0; j < config.sessionIds.length; j += 1) {
          var id = config.sessionIds[j]
          var hit = known[id] === true
          if (!hit) {
            for (var k = 0; k < sessions.length; k += 1) {
              var full = sessions[k] && sessions[k].fullId ? String(sessions[k].fullId) : ''
              if (full !== '' && full.indexOf(id) === 0) { hit = true; break }
            }
          }
          if (!hit) out.push(id)
        }
        return out
      }, [config, sessions])

      function patch(next) {
        setConfig(function (prev) {
          var base = prev || toConfig(null)
          return {
            scope: next.scope === undefined ? base.scope : next.scope,
            workspaceMatch: next.workspaceMatch === undefined ? base.workspaceMatch : next.workspaceMatch,
            sessionIds: next.sessionIds === undefined ? base.sessionIds : next.sessionIds,
          }
        })
      }

      function setIds(ids) {
        // 只要动了勾选，绑定方式就切到 session —— 「勾一个」= 只绑这一个
        patch({ scope: 'session', sessionIds: ids })
        setStatus({ kind: 'idle', text: '' })
      }

      function toggle(session) {
        if (!config) return
        var current = config.sessionIds
        var shortId = String((session && session.id) || '')
        var next = []
        var removed = false
        for (var i = 0; i < current.length; i += 1) {
          if (sameSession(current[i], session)) {
            removed = true
            continue
          }
          next.push(current[i])
        }
        if (!removed && shortId !== '') next.push(shortId)
        setIds(next)
      }

      function selectVisible() {
        if (!config) return
        var next = config.sessionIds.slice()
        for (var i = 0; i < filtered.length; i += 1) {
          var s = filtered[i] || {}
          var id = s.id ? String(s.id) : ''
          if (id === '') continue
          var has = false
          for (var j = 0; j < next.length; j += 1) {
            if (sameSession(next[j], s)) { has = true; break }
          }
          if (!has) next.push(id)
        }
        setIds(next)
      }

      function invertVisible() {
        if (!config) return
        var stored = config.sessionIds.slice()
        var next = []
        // 1) 保留「不在当前筛选里」的已选项（反选只翻转看得见的那些）
        for (var i = 0; i < stored.length; i += 1) {
          var inView = false
          for (var j = 0; j < filtered.length; j += 1) {
            if (sameSession(stored[i], filtered[j])) { inView = true; break }
          }
          if (!inView) next.push(stored[i])
        }
        // 2) 当前筛选里原本没选上的补上
        for (var a = 0; a < filtered.length; a += 1) {
          var s = filtered[a] || {}
          var id = s.id ? String(s.id) : ''
          if (id === '') continue
          var picked = false
          for (var b = 0; b < stored.length; b += 1) {
            if (sameSession(stored[b], s)) { picked = true; break }
          }
          if (!picked) next.push(id)
        }
        setIds(next)
      }

      function clearAll() {
        setIds([])
      }

      function dropOrphans() {
        if (!config) return
        var orphanMap = toSet(orphans)
        var next = []
        for (var i = 0; i < config.sessionIds.length; i += 1) {
          if (orphanMap[config.sessionIds[i]] !== true) next.push(config.sessionIds[i])
        }
        setIds(next)
      }

      function toggleGroup(key) {
        setCollapsed(function (prev) {
          var out = {}
          var src = prev || {}
          for (var k in src) if (src[k] === true) out[k] = true
          if (out[key] === true) delete out[key]
          else out[key] = true
          return out
        })
      }

      function save() {
        if (busy || !config) return
        setBusy(true)
        setStatus({ kind: 'busy', text: '保存中…' })
        api('/config', {
          method: 'POST',
          body: JSON.stringify({
            scope: config.scope,
            workspaceMatch: config.workspaceMatch,
            sessionIds: config.sessionIds,
          }),
        }).then(function (out) {
          var saved = toConfig(out && out.config)
          setConfig(saved)
          setExists(true)
          setUpdatedAt((out && out.config && out.config.updatedAt) || '')
          setStatus({
            kind: 'ok',
            text: '已保存 · 绑定 ' + saved.sessionIds.length + ' 个会话' +
              ((out && out.config && out.config.updatedAt) ? '（' + String(out.config.updatedAt).slice(0, 19).replace('T', ' ') + '）' : ''),
          })
          setBusy(false)
        }).catch(function (err) {
          var reason = (err && err.reason) ? String(err.reason) : ''
          var message = String((err && err.message) || err)
          setStatus({ kind: 'error', text: '保存失败' + (reason ? ' · ' + reason : '') + '：' + message })
          setBusy(false)
        })
      }

      // view === 'summary'/'card' 时插件页只要一行摘要，不必渲染整页
      if (!isPage) return null

      var pickedCount = config ? config.sessionIds.length : 0
      var statusClass = 'pb-status' + (status.kind === 'ok' ? ' is-ok' : status.kind === 'error' ? ' is-error' : '')

      var head = h('div', { className: 'pb-head' },
        h('h3', { className: 'pb-title' }, '桌面表情注入'),
        h('p', { className: 'pb-hint' },
          '把「动作/表情」规则注入到绑定的会话（默认 QQ 通道）。保存后下一轮对话立即生效，无需重载插件。')
      )

      // ── 状态卡片：桌宠在不在线 / 令牌 / 绑定 / 会话总数（主人 2026-11-15 要求）──
      var statusCard = null
      if (statusData) {
        var pet = statusData.pet || {}
        var tok = statusData.token || {}
        var bind = statusData.binding || {}
        var sess = statusData.sessions || {}
        var opt = statusData.options || {}
        var dot = function (ok, text) {
          return h('span', { className: 'pb-dot' + (ok ? ' is-ok' : ' is-error'), title: text }, '●')
        }
        var boundN = Array.isArray(bind.sessionIds) ? bind.sessionIds.length : 0
        statusCard = h('div', { className: 'pb-section pb-statuscard', 'data-pb-statuscard': '' },
          h('h4', { className: 'pb-sec-title' }, '当前状态'),
          h('div', { className: 'pb-statusgrid' },
            h('div', { className: 'pb-statusitem' },
              dot(pet.online === true, pet.online === true ? '桌宠在线' : (pet.error || '桌宠离线')),
              h('span', { className: 'pb-statuslabel' }, '桌宠'),
              h('span', { className: 'pb-statusvalue' },
                pet.online === true ? ('在线 · ' + String(pet.latencyMs || 0) + 'ms') : '离线')
            ),
            h('div', { className: 'pb-statusitem' },
              dot(tok.status === 'ok', '令牌 ' + String(tok.status || 'unknown')),
              h('span', { className: 'pb-statuslabel' }, '令牌'),
              h('span', { className: 'pb-statusvalue' },
                tok.status === 'ok' ? '可推送' : tok.status === 'rejected' ? '被拒绝（重启一次桌宠即可重新上报）' : tok.status === 'unreachable' ? '桌宠没响应' : String(tok.status || '未知'))
            ),
            h('div', { className: 'pb-statusitem' },
              dot(opt.enabled !== false, opt.enabled === false ? '插件已关掉' : '插件已启用'),
              h('span', { className: 'pb-statuslabel' }, '绑定'),
              h('span', { className: 'pb-statusvalue' },
                (bind.scope === 'session' ? ('指定 ' + boundN + ' 个会话') : ('按目录「' + String(bind.workspaceMatch || '') + '」')) +
                (opt.dispatch === false ? ' · 投递已关' : ''))
            ),
            h('div', { className: 'pb-statusitem' },
              h('span', { className: 'pb-statuslabel' }, '会话总数'),
              h('span', { className: 'pb-statusvalue' }, String(sess.total || 0) + ' 个')
            )
          ),
          h('p', { className: 'pb-hint' },
            '桌宠地址 ' + String(pet.url || '（没配）') +
            (tok.hasFile !== false ? '　·　令牌文件已配置' : '　·　未指定令牌文件，按默认路径找'))
        )
      }

      // ── 配对码：默认收起，点「显示配对码」才向宿主请求。
      //    为什么（2026-11-15 主人安全要求）：码 + 内网地址列表不该一进页面就摊开，
      //    万一 DSH 挂在公网反代后面，少一次自动拉取就少一次泄露机会。
      var pairCard = null
      if (!pairShown) {
        pairCard = h('div', { className: 'pb-section pb-pair', 'data-pb-pair': '' },
          h('h4', { className: 'pb-sec-title' }, '配对'),
          h('p', { className: 'pb-hint' },
            '需要把桌宠连过来时再点开。配对码只对 DSH 所在的本机 / 内网可见，公网访问会被拒绝。'),
          h('button', {
            type: 'button',
            className: 'pb-mini',
            'data-pb-pairshow': '',
            disabled: busy,
            onClick: function () {
              setBusy(true)
              api('/pair?json=1').then(function (out) {
                if (out && out.ok) {
                  setPair(out)
                  setPairLeft(Math.round((out.expiresInMs || 0) / 1000))
                  setPairShown(true)
                } else {
                  setStatus({ kind: 'error', text: '拿不到配对码：' + String((out && out.message) || '公网访问会被拒绝，请在 DSH 那台机器上打开设置') })
                }
                setBusy(false)
              }).catch(function (err) {
                setStatus({ kind: 'error', text: '拿不到配对码：' + String((err && err.message) || err) })
                setBusy(false)
              })
            },
          }, '显示配对码')
        )
      } else if (pair) {
        var code = String(pair.shortCode || '')
        var expired = pairLeft <= 0
        var mm = Math.floor(pairLeft / 60)
        var ss = pairLeft % 60
        var addrList = Array.isArray(pair.addresses) ? pair.addresses : []
        pairCard = h('div', { className: 'pb-section pb-pair', 'data-pb-pair': '' },
          h('h4', { className: 'pb-sec-title' }, '配对'),
          h('div', { className: 'pb-pairrow' },
            h('span', { className: 'pb-paircode' + (expired ? ' is-expired' : ''), 'data-pb-paircode': '' },
              expired ? '已过期' : code),
            h('span', { className: 'pb-pairleft' },
              expired ? '点右边刷新' : (mm + ':' + (ss < 10 ? '0' + ss : ss) + ' 后过期')),
            h('button', {
              type: 'button',
              className: 'pb-mini',
              'data-pb-pairrefresh': '',
              onClick: function () {
                api('/pair?json=1&refresh=1').then(function (out) {
                  if (out && out.ok) {
                    setPair(out)
                    setPairLeft(Math.round((out.expiresInMs || 0) / 1000))
                  }
                }).catch(function () {})
              },
            }, '刷新'),
            h('button', {
              type: 'button',
              className: 'pb-mini',
              onClick: function () { setPairShown(false); setPair(null) },
            }, '收起')
          ),
          addrList.length > 0
            ? h('div', { className: 'pb-addrs' }, addrList.map(function (a, i) {
                return h('div', { className: 'pb-addrrow', key: String(i) },
                  h('span', { className: 'pb-addrlabel' }, String(a.label || '') + '：'),
                  h('code', { className: 'pb-addrurl' }, String(a.url || ''))
                )
              }))
            : null,
          h('p', { className: 'pb-hint' },
            String(pair.hint || '把这个 6 位配对码抄进桌宠的「连接 DSH」') +
            '。5 分钟有效；只能在本机或内网看到，公网访问会被拒绝。')
        )
      }

      if (phase === 'loading') {
        return h('div', { 'data-dsh-pet-bridge': '', 'data-pb-state': 'loading' },
          head,
          h('div', { className: 'pb-empty' }, '正在读取绑定与会话列表…')
        )
      }

      if (phase === 'error') {
        return h('div', { 'data-dsh-pet-bridge': '', 'data-pb-state': 'error' },
          head,
          h('div', { className: 'pb-error' }, '读取失败：' + loadError),
          h('p', { className: 'pb-hint' },
            '宿主路由 /pet-bridge 可能没挂上（插件未启用 webServer，或所在 profile 没有网页宿主）。'),
          h('div', { className: 'pb-footer' },
            h('button', {
              type: 'button',
              className: 'pb-btn',
              'data-pb-action': 'retry',
              onClick: function () { setReloadKey(reloadKey + 1) },
            }, '重试')
          )
        )
      }

      var bindSection = h('div', { className: 'pb-section' },
        h('h4', { className: 'pb-sec-title' }, '绑定方式'),
        h('div', { className: 'pb-radios' },
          h('label', { className: 'pb-radio' },
            h('input', {
              type: 'radio',
              name: 'pb-scope',
              'data-pb-scope': 'workspace',
              checked: config.scope === 'workspace',
              onChange: function () { patch({ scope: 'workspace' }) },
            }),
            '按工作目录匹配'
          ),
          h('label', { className: 'pb-radio' },
            h('input', {
              type: 'radio',
              name: 'pb-scope',
              'data-pb-scope': 'session',
              checked: config.scope === 'session',
              onChange: function () { patch({ scope: 'session' }) },
            }),
            '只勾选的会话'
          )
        ),
        config.scope === 'workspace'
          ? h('div', { className: 'pb-field' },
              h('span', { className: 'pb-label' }, '工作目录包含'),
              h('input', {
                className: 'pb-input',
                'data-pb-input': 'workspaceMatch',
                value: config.workspaceMatch,
                placeholder: DEFAULT_MATCH,
                spellCheck: false,
                style: { width: '220px' },
                onChange: function (e) { patch({ workspaceMatch: e.target.value }) },
              }),
              h('span', { className: 'pb-hint' }, '留空 = 全部会话都注入')
            )
          : h('p', { className: 'pb-hint' },
              pickedCount === 0
                ? '还没勾选任何会话 —— 这个模式下保存后不会注入到任何会话。勾一个就是只绑那一个（单选），勾多个就是多选。'
                : '只对下面勾选的 ' + pickedCount + ' 个会话注入' + (pickedCount === 1 ? '（单选）' : '（可多选）'))
      )

      var listBody
      if (sessions.length === 0) {
        listBody = h('div', { className: 'pb-empty' },
          '没有扫到任何会话' + (sessionsRoot ? '（扫描目录 ' + sessionsRoot + '）' : '') +
          '。宿主只扫会话目录名与文件时间，还没跑过对话就是空的。')
      } else if (groups.length === 0) {
        listBody = h('div', { className: 'pb-empty' }, '没有匹配「' + query + '」的会话。')
      } else {
        listBody = h('div', { className: 'pb-groups' }, groups.map(function (group) {
          var isCollapsed = collapsed[group.key] === true
          var groupHead = h('button', {
            type: 'button',
            className: 'pb-group-head',
            'data-pb-group': group.key,
            title: group.key,
            onClick: function () { toggleGroup(group.key) },
          },
            h('span', null, isCollapsed ? '▸' : '▾'),
            h('span', { className: 'pb-group-name' }, group.key),
            h('span', { className: 'pb-group-n' }, group.list.length + ' 个')
          )
          var rows = isCollapsed ? null : h('ul', { className: 'pb-list' }, group.list.map(function (s) {
            var picked = isPicked(s, pickedMap)
            return h('li', { className: 'pb-row', key: String(s.fullId || s.id), 'data-pb-row': String(s.fullId || s.id) },
              h('input', {
                type: 'checkbox',
                'data-pb-session': String(s.fullId || s.id),
                checked: picked,
                onChange: function () { toggle(s) },
              }),
              h('code', { className: 'pb-id' }, String(s.id || '')),
              h('span', { className: s.titleHint ? 'pb-tt' : 'pb-tt is-empty', title: s.titleHint || '' },
                s.titleHint ? String(s.titleHint) : '(无标题)'),
              h('span', { className: 'pb-ws', title: String(s.workspaceKey || '') }, String(s.workspaceKey || '')),
              h('span', { className: 'pb-when', title: String(s.lastActive || '') }, relTime(s.lastActive))
            )
          }))
          return h('div', { className: 'pb-group', key: group.key }, groupHead, rows)
        }))
      }

      var listSection = h('div', { className: 'pb-section' },
        h('h4', { className: 'pb-sec-title' }, '会话列表'),
        h('div', { className: 'pb-toolbar' },
          h('input', {
            className: 'pb-input pb-search',
            'data-pb-search': '',
            value: query,
            placeholder: '搜索 id / 标题 / 工作目录…',
            spellCheck: false,
            onChange: function (e) { setQuery(e.target.value) },
          }),
          h('button', { type: 'button', className: 'pb-btn', 'data-pb-action': 'select-all', onClick: selectVisible }, '全选'),
          h('button', { type: 'button', className: 'pb-btn', 'data-pb-action': 'invert', onClick: invertVisible }, '反选'),
          h('button', { type: 'button', className: 'pb-btn', 'data-pb-action': 'clear', onClick: clearAll }, '清空'),
          h('span', { className: 'pb-count' },
            '已选 ' + pickedCount + ' / 共 ' + sessions.length + (total > sessions.length ? '（宿主共 ' + total + '）' : ''))
        ),
        listBody,
        orphans.length > 0
          ? h('p', { className: 'pb-orphans' },
              '另有 ' + orphans.length + ' 个已绑定但不在列表里的会话：' + orphans.join(', ') + ' ',
              h('button', { type: 'button', className: 'pb-link', 'data-pb-action': 'drop-orphans', onClick: dropOrphans }, '移除它们'))
          : null
      )

      var footer = h('div', { className: 'pb-footer' },
        h('button', {
          type: 'button',
          className: 'pb-btn pb-btn-primary',
          'data-pb-action': 'save',
          disabled: busy,
          onClick: save,
        }, busy ? '保存中…' : '保存'),
        h('span', { className: statusClass, role: 'status', 'data-pb-status': status.kind }, status.text || '保存后下一轮对话立即生效'),
        h('span', { className: 'pb-hint', style: { margin: 0 } },
          (exists ? 'binding.json 已存在' : 'binding.json 还没建（首次保存会创建）') +
          (updatedAt ? ' · 上次保存 ' + String(updatedAt).slice(0, 19).replace('T', ' ') : ''))
      )

      return h('div', { 'data-dsh-pet-bridge': '', 'data-pb-state': 'ready' }, head, statusCard, pairCard, bindSection, listSection, footer)
    }

    /**
     * 设置页版本：强制按整页渲染。
     *
     * 为什么需要（2026-11-15 主人要求）：插件页那块配置区不容易被找到，
     * 别的插件都是把设置面板直接放进「更多 → 设置」。DSH 的设置壳
     * 通过 `settings.section` 声明页签，但传给页组件的 props 里没有
     * `view: 'page'` —— 而 PetBridgeConfig 正是靠它判断能不能整页渲染，
     * 不补这一下就是一张白板。
     */
    function PetBridgeSettingsPage() {
      return PetBridgeConfig({ view: 'page' })
    }

    function apply(ctx) {
      if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function') return

      // ── ① 主入口：更多 → 设置 → 「桌宠桥」整页（主人 2026-11-15 要求）──
      ctx.slots.inject('settings.section', function () {
        return ctx.slots.register(
          {
            name: 'settings.section',
            id: 'pet-bridge',
            // order 25：挨着「通用」（settings 壳自己的页多在 10~30 段），
            // 又不跟 550C 的 30 撞号 —— 同号在稳定排序里按注册顺序排，容易串位。
            order: 25,
            label: function () {
              return '桌宠桥'
            },
          },
          PetBridgeSettingsPage,
        )
      })

      // ── ② 插件页也保留一份（标准位置，从「插件」进去也能改）──
      // key 必须精确等于包名（插件页用 ledger.bundles 判定要不要渲染配置区）
      ctx.slots.inject('plugins.bundle.config', function () {
        return ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-pet-bridge',
        }, PetBridgeConfig)
      })
      // 行详情页的「配置 dsh-pet-bridge」：key = `<包名>#<patch 里的 insert id>`
      ctx.slots.inject('plugins.row.config', function () {
        return ctx.slots.register({
          name: 'plugins.row.config',
          key: 'dsh-pet-bridge#dsh-pet-bridge',
        }, PetBridgeConfig)
      })
    }

    exports.apply = apply
    exports.inject = ['slots']
    // 仅自检用（DSH 运行时不读这些字段）：test/client-smoke.mjs 拿它做纯函数断言
    exports.__internals = {
      PetBridgeConfig: PetBridgeConfig,
      PetBridgeSettingsPage: PetBridgeSettingsPage,
      toConfig: toConfig,
      relTime: relTime,
      isPicked: isPicked,
      API: API,
      SESSION_LIMIT: SESSION_LIMIT,
    }
    return module.exports
  },
})
