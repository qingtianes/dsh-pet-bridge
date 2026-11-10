> ⚠️ **2026-11-07 22:45 注**：本文引用的 `E:\dsh-home\profiles\web\node_modules\dsh-pet\` 下的上游源码（`src/`、`lib/`、`package.json`）**已随旧插件删除**，这些行号证据无法再现场核对。
> 桌宠现已改为独立应用 `E:\DHS\dafeiyu-pet-app\`；本文作为**当时的调研记录**保留（结论仍适用于 dsh-pet@0.3.8 这一版）。
> 需要重新查证时，从备份 `E:\dsh-home\_backup\dsh-pet-REMOVED-20261107-2242\` 里看。
# dsh-pet-bridge · host 侧接口速查（给浏览器半 / watcher 用）

版本：0.1.0 起（host 半 = `lib/index.js` + `lib/routes.js` + `lib/binding.js` + `lib/sessions.js`）

## 1. 路由注册用的 API（证据）

| 事项 | 证据 |
| --- | --- |
| 服务本体与类型 | `E:\dsh-home\profiles\node_modules\@deepseek-ai\dsh-host-webserver\lib\types\index.d.ts:32-40`（`WebRoute{kind:'exact'\|'prefix', path, handler}`）、`:174` `register(route): () => void` |
| 服务在组合里就位 | `E:\dsh-home\profiles\node_modules\@deepseek-ai\dsh-web-app\cordis.patch.yml:179-184`（`- id: webserver / name: '@deepseek-ai/dsh-host-webserver' / port: !!js ctx.webStartup.port ?? 3080`） |
| 已装插件真实写法（前缀路由） | `E:\dsh-home\profiles\web\node_modules\dsh-pet\lib\index.js:5675-5694`：`ctx.effect(() => ctx.webServer.register({ kind: "prefix", path: ROUTE_PREFIX, handler: async (req,res) => {...} }), 'dsh-pet: ...')` |
| 已装插件真实写法（可选注入 + 具名路由 + 释放） | `E:\dsh-home\profiles\desktop\node_modules\@tencent-connect\dsh-qqbot\lib\setup\index.js:51-67`（`ctx.inject(['webServer'], (scoped) => { const webServer = scoped.webServer; ... scoped.effect(() => disposeRoutes, 'im-qqbot.bind-routes') })`）与 `:77-89`（`registerBoundCredentialRoutes`，同一形状）；具体 register 调用在 `lib\setup\bind-routes.js:65-90` |
| `ctx.inject(deps, cb)` 签名 | `E:\dsh-home\profiles\node_modules\@deepseek-ai\cordis\lib\types\registry.d.ts:111`（另见 `:185`） |

本插件用的就是这套：`lib/index.js` 里 `ctx.inject(['webServer'], (scoped) => { ... registerPetBridgeRoutes ... scoped.effect(...) })`，
`lib/routes.js` 里 `webServer.register({ kind: 'prefix', path: '/pet-bridge', handler })`。

要点：
- **不要**把 `webServer` 写进模块级 `export const inject = [...]`：那会让 CLI/headless profile 因缺服务而整插件加载失败。
  用 `ctx.inject([...])` 做可选注入，服务没就绪时回调不跑，插件照常加载。
- 路由是「前缀」：`/pet-bridge` 匹配自身和 `/pet-bridge/...`；内部按 pathname 分发。
- `register` 返回注销函数，必须挂到 `scoped.effect` 上，否则插件重载/HMR 后路由残留（重复注册会抛 duplicate）。

## 2. 接口

所有响应都是 JSON，`content-type: application/json; charset=utf-8`，`cache-control: no-store`。
失败统一形状：`{ ok: false, reason: string, message: string }`。

### GET /pet-bridge/sessions

查询参数（都可选）：`limit`（默认 50，上限 500）、`workspace`（对 workspaceKey 做子串过滤）。

```json
{
  "ok": true,
  "sessions": [
    {
      "id": "63279cec",
      "fullId": "63279cec-876d-4f09-9915-49bfc3ef9ece",
      "workspaceKey": "--C-Users-38947-.dsh-qqbot-workspace--",
      "lastActive": "2026-11-06T21:29:19.180Z",
      "titleHint": ""
    }
  ],
  "total": 285,
  "limit": 50,
  "root": "E:\\dsh-home\\sessions"
}
```

- 按 `lastActive` 倒序；`total` 是扫描到的总数，`sessions` 是截断后的前 `limit` 条。
- `id` = 完整 id 前 8 位（可直接当 `sessionIds` 里的短 id 用）。
- `titleHint` 取自宿主投影缓存 `E:\dsh-home\storages\session_projcache.json`（纯 JSON 旁路，不解压会话）；
  缓存里没有的会话就是空字符串 —— 想拿标题只能解压 `session.v4.jsonl.zstd`，本插件刻意不做。
- 会话目录名两种形态都支持：`session-<uuid>` 与 `<uuid>`。
- sessions 根不可读时返回 500 + `{ ok:false, reason:'sessions-root-unreadable' }`。

### GET /pet-bridge/config

```json
{
  "ok": true,
  "exists": false,
  "path": "E:\\DHS\\dsh-pet-emotion\\binding.json",
  "reason": "missing",
  "config": { "scope": "workspace", "workspaceMatch": "dsh-qqbot", "sessionIds": [], "updatedAt": "" }
}
```

文件不存在时 `exists=false`、`config` 给默认值；坏 JSON 时 `reason="bad-json"` 并同样回退默认值（不崩）。

### POST /pet-bridge/config

请求体是补丁（只改给了的字段），只接受 `scope` / `workspaceMatch` / `sessionIds`：

```json
{ "scope": "session", "sessionIds": ["63279cec", "07281970"] }
```

校验规则：
- `scope` ∈ `workspace` \| `session`
- `workspaceMatch` 字符串，trim 后 ≤ 200 字符（空串=匹配一切）
- `sessionIds` 字符串数组：strip、丢空串、去重（保序）、单个 ≤ 128 字符、最多 500 条
- 其它字段一律拒绝（`reason="unknown-field"`）

成功 → 200 `{ ok:true, exists:true, path, reason:"saved", config:{...写入后的完整对象} }`（`updatedAt` 由服务端盖 ISO 时间）。
校验失败 → 400 `{ ok:false, reason:"invalid-scope"|"invalid-session-ids"|"invalid-workspace-match"|"unknown-field"|"invalid-body", message }`。
写盘失败 → 500 `{ ok:false, reason:"write-failed", message }`。

写盘是原子的：先写 `<path>.tmp-<pid>-<ts>`，成功后 `rename` 覆盖；临时文件不会残留成半截 JSON。

### GET /pet-bridge/health

`{ ok:true, name:"dsh-pet-bridge", routes:[...], bindingPath }`，用来确认路由是否真的挂上了。

## 3. 安全默认值

- 无 `Origin` 头直接放行（同源 fetch / curl / 桌面 IPC 桥）。
- 有 `Origin` 时必须与 `Host` 同源，或两端都是本机地址；否则 403。
- 反代（Origin 与 Host 天然不同）场景可设环境变量 `PET_BRIDGE_ALLOW_CROSS_ORIGIN=1` 关闭该校验。
- 请求体上限 64KB（超了 413 `reason="body-too-large"`）。

## 4. 环境变量（都用于测试/迁移，正常不需要设）

| 变量 | 作用 |
| --- | --- |
| `PET_BRIDGE_BINDING_PATH` | 覆盖 binding.json 路径 |
| `PET_BRIDGE_SESSIONS_ROOT` | 覆盖 sessions 根（默认 `$DSH_HOME/sessions`，再退 `E:\dsh-home\sessions`） |
| `PET_BRIDGE_PROJCACHE` | 覆盖标题旁路缓存路径 |
| `PET_BRIDGE_ALLOW_CROSS_ORIGIN` | `1` = 关掉 Origin 校验 |

## 5. 注入逻辑与绑定优先级

`agent/pre-step`（`step === 1`、`decision.kind === 'enter'`）时，每轮读一次 binding.json：

1. binding.json 可读 → 用它的 `scope` / `workspaceMatch` / `sessionIds`（日志里 `binding=binding.json`）。
2. 否则（缺失 / 坏 JSON / 读失败）→ 回退 Config schema 的同名三项（日志里 `binding=config(missing)` 等）。

`enabled` / `injectRule` / `extraRule` / `logPath` 仍只来自 Config（插件设置页那 7 个字段没变）。
调试日志在 `E:\DHS\dsh-pet-emotion\bridge.log`，每轮注入一行，带 `binding=<来源>`。

## 6. 自检

```powershell
cd E:\DHS\dsh-pet-bridge
E:\nodejs\node.exe --check lib\index.js           # 其余 host 半 js 同
E:\nodejs\node.exe --check lib\client.js          # 浏览器半（classic script）
E:\nodejs\node.exe -e "import('./lib/index.js').then(m=>console.log(Object.keys(m)))"
E:\nodejs\node.exe test\smoke.mjs                 # 不依赖 DSH：会话发现 + 绑定读写 + 路由（进程内 HTTP）
E:\nodejs\node.exe test\client-smoke.mjs          # 不依赖 DSH/浏览器：stub __ModuleLoader__ + 迷你 hooks 真跑组件
```

smoke 只在临时目录里写 binding，**不会**动 `E:\DHS\dsh-pet-emotion\binding.json`。

## 7. 浏览器半（`lib/client.js`）

声明：`package.json` 的 `exports["./client"] = "./lib/client.js"` + `dsh.client.platform = "web"`；
文件是 **classic script**（顶层禁止 `import`/`export`），形态 `window.__ModuleLoader__.load({ id: 'dsh-pet-bridge', factory(require) })`。
`require` 只用了 `react`（DSH 页面的静态模块表里有）。

挂载的槽（插件页 = `dsh-client-ui-plugin-manager`）：

| 槽 | key | 出现位置 |
| --- | --- | --- |
| `plugins.bundle.config` | `dsh-pet-bridge` | 侧栏「插件」→「已安装插件」→ dsh-pet-bridge 详情页，描述下方（`<section data-plugin-config>`）内嵌 |
| `plugins.row.config` | `dsh-pet-bridge#dsh-pet-bridge` | 同页组件行右侧「配置 dsh-pet-bridge」→ 独立一页（同一个组件实例逻辑，未共享状态） |

组件只认 `props.view === 'page'`；其它 view 返回 `null`（`summary` 不会渲染整页、也不会发请求）。
所有请求都是同源相对路径：`GET /pet-bridge/config`、`GET /pet-bridge/sessions?limit=200`、`POST /pet-bridge/config`。

### 验收用的 DOM 钩子（浏览器里可 `document.querySelector` 直接查）

| 选择器 | 含义 |
| --- | --- |
| `[data-dsh-pet-bridge]` | 组件根；`[data-pb-state="loading\|ready\|error"]` 是当前状态 |
| `[data-pb-action="save\|retry\|select-all\|invert\|clear\|drop-orphans"]` | 底部/工具条按钮 |
| `[data-pb-scope="workspace\|session"]` | 绑定方式 radio |
| `[data-pb-input="workspaceMatch"]` | 工作目录关键字输入框 |
| `[data-pb-search]` | 搜索框 |
| `[data-pb-group="<workspaceKey>"]` | 工作目录分组头（点击折叠/展开） |
| `[data-pb-session="<fullId>"]` | 某一行的 checkbox |
| `[data-pb-row="<fullId>"]` | 某一行的 `<li>` |
| `[data-pb-status="idle\|ok\|error"]` | 保存结果/提示文字 |
| `style[data-plugin-css="dsh-pet-bridge/config"]` | 注入的样式（只注入一次，重复挂载不会重复插） |

交互约定：
- 勾任何一个 checkbox 会把绑定方式自动切到 `session`（勾一个 = 只绑这一个，天然支持单选）。
- 保存成功显示「已保存 · 绑定 N 个会话（updatedAt）」；失败显示 `reason：message`（来自宿主的 400/500 响应）。
- 已绑定但不在当前会话列表里的 id 会在列表下方单独提示，并给一个「移除它们」按钮（宿主只扫前 200 条时会出现）。

