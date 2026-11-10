> ⚠️ **2026-11-07 22:45 注**：本文引用的 `E:\dsh-home\profiles\web\node_modules\dsh-pet\` 下的上游源码（`src/`、`lib/`、`package.json`）**已随旧插件删除**，这些行号证据无法再现场核对。
> 桌宠现已改为独立应用 `E:\DHS\dafeiyu-pet-app\`；本文作为**当时的调研记录**保留（结论仍适用于 dsh-pet@0.3.8 这一版）。
> 需要重新查证时，从备份 `E:\dsh-home\_backup\dsh-pet-REMOVED-20261107-2242\` 里看。
# dsh-pet-bridge 浏览器半（client half）速查 — DSH 客户端插件 API 摸底

> 只读研究产物。所有结论后面都跟「证据」，格式 `文件:行号`（少数单行压缩文件给字符偏移 / 函数名）。
> 研究时间：2026-11-07。**实测宿主版本：DSH `0.2.1-rc.5`**（不是任务里写的 0.2.0-rc.2，见 §8 第 0 条）。
> 桌面 GUI：`http://127.0.0.1:13651`，监听进程 PID 23760 `E:\Programs\DeepSeekHarness\DeepSeek Harness.exe`。

---

## 0. TL;DR（先看这 6 行）

1. 浏览器半 = 包里多一个 `exports["./client"]` 文件 + `package.json` 里 `dsh.client.platform:"web"`，由 `@deepseek-ai/dsh-client-modules` 从 **host Loader 行**扫出来，按 `/plugins/<包名>/client.js` 提供，页面自己加载并当成 cordis 插件跑。
2. 那个文件必须是**普通副作用脚本**（顶层禁止 `import`/`export`），内容只有一个 `window.__ModuleLoader__.load({ id, factory })`。
3. 「插件页的自定义配置界面」= 往 `plugins.bundle.config`（key=包名）或 `plugins.row.config`（key=`包名#rowId`）两个 **keyed 槽**里注册一个 React 组件；插件页由 `dsh-client-ui-plugin-manager` 拥有。
4. 组件 props 是 `{ view, ... }`，只有 `view === 'page'` 时返回你的表单；`summary` 时返回一行文字或 `null`。
5. client 半**可以**直接 `fetch('/pet-bridge/config')`（同源相对路径）打到宿主插件自己注册的 HTTP 路由；本机实测该路径**不受浏览器 cookie 鉴权保护**，所以 CSRF/Origin 校验必须自己做（`lib/routes.js` 已有）。
6. **推荐**：`plugins.bundle.config` 为主（本机已有 4 个真实第三方插件在用，最短路径），需要独立「配置」入口时再加一条 `plugins.row.config`。不要走 `settings.section`（那是设置页，不是插件页）。

---

## 1. 浏览器半的声明方式

### 1.1 package.json 需要什么

三个字段，缺一不可：

```jsonc
{
  "type": "module",
  "main": "lib/index.js",          // host 半入口（Cordis 插件：name/inject/apply/Config）
  "exports": {
    ".":      "./lib/index.js",
    "./client": "./lib/client.js"  // ← 浏览器半入口，必须是这个子路径名
  },
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": { "platform": "web" }  // ← 只认 "web"
  }
}
```

**真实最小样板（本机第三方插件，手写无构建）**：`E:\dsh-home\profiles\desktop\node_modules\dsh-video-storyboard\package.json:28-33`（`type:module` / `main` / `exports` + `"./client": "./lib/client.js"`）、`:93-99`（`dsh.bundle.patch` + `dsh.client.platform: "web"`）。

**另一个样板（官方风格、带 `inject`）**：`E:\dsh-home\profiles\web\node_modules\dsh-pet\package.json:48-60`（exports，含 `./client` 的 `types`/`default` 条件形式）、`:104-122`（`dsh.client = { inject: ["@deepseek-ai/dsh-client-connection"], platform: "web" }`）。

> `exports["./client"]` 允许两种形态：字符串，或 `{ default: string }` 对象。
> 证据：`E:\nodejs\npm-global\node_modules\@deepseek-ai\dsh\node_modules\@deepseek-ai\dsh-client-modules\lib\index.js:171-182`（`clientExportOf`）。

### 1.2 `dsh.client` 的合法字段

`parseDshClient()` 只接受 4 个键，且 `platform` 必填：

| 字段 | 类型 | 作用 |
|---|---|---|
| `platform` | `string`（**必填**） | 只有 `"web"` 才会被当作浏览器半。不是 `"web"` 直接当「不是客户端包」丢掉 |
| `inject` | `string[]` | **模块图**依赖：这些包的 client bundle 必须先注册（不是 cordis 服务！） |
| `external` | `string[]` | 非基线模块请求（静态表里没有、要由别的插件行提供的模块） |
| `immediately` | `boolean` | 启动时立刻预取 |

证据：`…\dsh-client-modules\lib\index.js:62-76`（`parseDshClient`：`platform` 必须是 string；`inject`/`external` 必须是 string 数组；`immediately` 必须是 boolean）。

> ⚠️ 两个同名 `inject` 别混：
> - `package.json` 的 `dsh.client.inject` = **模块图**顺序（`…\dsh-client-modules\lib\client.js:789-792`：`for (const packageName of row.inject) … arriveDependency`）。
> - 模块 `exports.inject = ['slots']` = **cordis 服务**依赖（`dsh-video-storyboard\lib\client.js:472`、`dsh-pet\src\client\app.ts:66`）。我们只用后者。

### 1.3 host 半 / client 半各自怎么加载

**host 半**：普通的 cordis 插件行 —— `cordis.patch.yml` 里 `insert` 一行，`name` 是包名，Loader 解析到 `main`。
本包的现状：`E:\DHS\dsh-pet-bridge\cordis.patch.yml:4-6`（`id: dsh-pet-bridge` / `name: 'dsh-pet-bridge'`）。

**client 半**，完整链路（每一步都有源码）：

1. `ClientModuleRegistry` 扫 host Loader 的每个 entry，去读该 entry 包根的 `package.json`。
   证据：`…\dsh-client-modules\lib\index.js:762-792`（`locatePkgJson`：用 Loader 的 `internal.resolveSync` 解析行 specifier，再向上找最近的 `package.json`）。
2. 读 `pkg.dsh.client`；`platform !== "web"` 就放弃；否则解析 `exports["./client"]`，算出 `clientPath`。
   证据：`…\dsh-client-modules\lib\index.js:720-750`（`resolveMeta`）。第 738 行：**声明了 `dsh.client` 却没有 `exports["./client"]` 会直接 throw**，整个组合失败。
3. 组装 `window.__DSH_BOOT__` 图（`id`/`url`/`rev`/`inject`/`external`），按 `/plugins` 前缀服务。
   证据：`…\dsh-client-modules\lib\index.js:202`（`PLUGIN_ROUTE = "/plugins"`）、`:204-219`（`comboSearch`/`comboUrl`/`comboReference`）、`:402-411`（`graphRow`）、`:449-499`（`bootInjections`：队列脚本 → 应用批次 preload → bootstrap 批次 → 图全局）。
4. HTML 用 **classic `<script>`** 加载每个批次（不是 ESM）。
   证据：`…\dsh-client-modules\lib\index.js:494-498`（`{kind:'script-src', placement:'head', src: batch.url}`）；`…\dsh-web-frontend\dist\assets\index-BXV-oxvX.js` 字符偏移 ~917000（`UZ()` 里 `case "script-src"` 创建 `<script>` 插 head）。
   → **这就是「client.js 里不能写顶层 export」的根因**：它是 classic script，顶层 `export` 是语法错误，整行直接 failed。
5. 页面 boot：`modules.entries.start(loader, manifest)`，每个插件行建成一个 cordis Loader entry，于是 `module.exports` 被当 cordis 插件读（`name`/`inject`/`apply`）。
   证据：`…\dsh-web-frontend\dist\assets\index-BXV-oxvX.js` 字符偏移 ~915047（`jZ()`：`await e.modules.entries.start(n, r)`）。

### 1.4 client.js 的强制形态

```js
// 普通副作用脚本：顶层不许 import / export，只调 __ModuleLoader__.load
window.__ModuleLoader__.load({
  id: 'dsh-pet-bridge',          // 必须等于包名
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    const React = require('react');         // react 由静态模块表提供
    /* … 组件 … */
    exports.apply = apply;
    exports.inject = ['slots'];
    return module.exports;
  },
});
```

证据（三条互相独立）：
- `E:\dsh-home\profiles\web\node_modules\dsh-pet\src\client\index.ts:1-16` —— 注释明写「必须是一个『普通副作用脚本』…不能包含顶层 ESM export / import」，正文就是 `window.__ModuleLoader__.load({id, factory: makeFactory()})`。
- `E:\dsh-home\profiles\desktop\node_modules\dsh-video-storyboard\lib\client.js:1-8`（`id` + `factory(require)` + `module/exports` 垫片）与 `:471-473`（`exports.apply` / `exports.inject`）。
- `E:\dsh-home\profiles\desktop\node_modules\@tencent-connect\dsh-qqbot\lib\client.js:1-7` 同款骨架。

### 1.5 `require()` 能拿到什么（静态模块表 / `PLATFORM_MODULES`）

页面 boot 时把一张固定表塞给 `create({staticModules})`：
`react`、`react/jsx-runtime`、`react-dom`、`react-dom/client`、`@deepseek-ai/cordis`、`zod`、`@tanstack/react-virtual`、`@deepseek-ai/dsh-client-store`、`@deepseek-ai/dsh-client-ui-slots`、`@deepseek-ai/dsh-client-ui-primitives`、`@deepseek-ai/dsh-client-ui-dockkit`。

证据：`E:\nodejs\npm-global\node_modules\@deepseek-ai\dsh\node_modules\@deepseek-ai\dsh-web-frontend\dist\assets\index-BXV-oxvX.js` 字符偏移 **~917644**，函数 `OZ()` 直接返回上述对象（`staticModules: OZ()` 在 ~920470 的 `run()` 里）。

其余模块只能来自：`dsh.client.external` 声明的名字，或别的客户端插件行（`<id>/client` 与裸包名等价）。证据：`…\dsh-client-modules\README.md:50`（"PLATFORM_MODULES … `dsh.client.external` adds only exact non-baseline requests"）、`…\dsh-client-modules\lib\index.js:90-101`（`stripClientSuffix`）。

> **已知坑**：`dsh-client-ui-slots` / `dsh-client-ui-primitives` / `dsh-client-store` 在本机磁盘上**没有独立包目录**（`E:\nodejs\npm-global\node_modules\@deepseek-ai\dsh\node_modules\@deepseek-ai\` 下只有 dsh-client-modules 本体，没有这三个），它们只存在于 `dsh-web-frontend` 的打包产物里当静态表。所以：
> - **运行期**：`require()` 完全可用（静态表里就有）。
> - **构建期**：想写 TS 类型只能靠 `peerDependencies` 从 npm 拉（dsh-pet 就是这么干的：`…\dsh-pet\package.json:127-128`），本地没装就 `--noEmit` 会报找不到模块。
> - 结论：给本插件写**手写 JS（无 TS、无构建）**最省事。

---

## 2. 插件页「配置页」的渲染机制

### 2.1 页面属于谁

侧栏「插件」面板 = `dsh-client-ui-plugin-manager`。
证据：`…\dsh-client-ui-plugin-manager\lib\client.js:4353`（`NS = "pluginManager"`）、`:4355`（`PANEL_ID = "plugins"`）、`:4411-4461`（`ctx.slots.inject("main", …)` 注册主面板并声明子槽）、`:4484-4490`（`sidebar.panellist` 里加侧栏入口）。

面板本体在 `dsh-web-app` 里默认启用：`E:\nodejs\npm-global\node_modules\@deepseek-ai\dsh\node_modules\@deepseek-ai\dsh-web-app\cordis.patch.yml:318-319`（`id: ui-plugin-manager` → `@deepseek-ai/dsh-client-ui-plugin-manager`）；桌面 profile 的 bundles 里含 `@deepseek-ai/dsh-web-app`（`E:\dsh-home\profiles\desktop\package.json:24`）。→ **:13651 上这个页面是存在的**。

### 2.2 三个槽 + 页面在哪渲染它们

主面板注册时一次性声明（`kind: 'keyed', scope: 'root'`）：

| 槽名 | 类型 | key 是什么 | 渲染位置 | 证据 |
|---|---|---|---|---|
| `plugins.item` | list | （id） | 官方插件卡片 / 官方插件详情页 | `…\client.js:4432-4435`、`:2744-2751` |
| `plugins.bundle.config` | **keyed** | **包名** | bundle 详情页，描述与「包含的组件」列表之间 | `…\client.js:4440-4443`、`:2961-2965` |
| `plugins.row.config` | **keyed** | **`<包名>#<rowId>`** | 行详情页（＝点「配置 <名字>」后那一页） | `…\client.js:4444-4447`、`:2815-2822` |
| `plugins.tab` | list | （id） | 插件页顶部 tab（「已安装」之后） | `…\client.js:4428-4431` |
| `plugins.detail.actions` / `.badge` / `.section` | list | （id） | 任意 bundle/row/item 详情页的按钮/徽章/附加段 | `…\client.js:4448-4459` |

官方文档把这三条写成了公开契约，含可直接抄的例子：
`…\dsh-client-ui-plugin-manager\README.md:71-83`（"A plugin that carries its own configuration renders it on this page rather than in Settings, through three slots the page declares…"＋`ctx.slots.inject('plugins.row.config', () => ctx.slots.register({ name, key: '@acme/dsh-sidebar#sidebar', locale: 'acmeSidebar' }, ({t, view}) => …))`）。
`…\README.md:131-133`（"Custom item pages use the Host entry id as their registration id; row pages use the bundle package and row id"；`form.state`/`form.mutate` 的语义；"The page's `main` registration declares `plugins.item`, `plugins.bundle.config`, and `plugins.row.config` as its children, so the slots exist while the page does and a registrant's `ctx.slots.inject` waits for them"）。

### 2.3 `rowConfigKey` / config ledger 的具体实现（任务点名要的）

**`rowConfigKey`**（键的拼法，只有两行）：
`…\dsh-client-ui-plugin-manager\lib\client.js:27-29`
```js
function rowConfigKey(bundle, rowId) {
  return `${bundle}#${rowId}`;
}
```

**`SLOTS`**（ledger 只跟这三个槽）：
`…\client.js:30-34` —— `["plugins.item", "plugins.bundle.config", "plugins.row.config"]`。

**`configLedgerSource(ctx)`**（把三个槽的 ledger 投影成一个可观察对象）：
`…\client.js:40-75`。关键在 `keysOf()`（第 48 行）：
```js
const keysOf = (name) => new Set(
  ctx.slots.entries(name).flatMap((entry) =>
    entry.options.key === void 0 ? [] : [entry.options.key])
);
```
→ **注册时 `options.key` 就是唯一身份**。`entries` 变化由 `ctx.slots.getVersion(name)` 触发重算（第 51-53 行）。

产出的 ledger 结构：`{ items: [{id,label}], bundles: Set<包名>, rows: Set<"包名#rowId"> }`（第 56-64 行）。

**页面怎么用这个 ledger**：
- 绑成 hook：`…\client.js:3842`（`props.useConfigLedger(snapshot => snapshot)`）、`:4400-4401`（`configLedgerSource(ctx)` → `controller.inject(...)`）。
- bundle 页是否渲染配置区：`:4161`（`configured: ledger.bundles.has(openPkg.name)`）→ `:2961`（`configured ? <section data-plugin-config> renderSlot("plugins.bundle.config", {view:"page"}, {entryKey: pkg.name}) : null`）。
- 行上的「配置」控件：`:3908-3918`（`configure = { has: row => ledger.rows.has(rowConfigKey(pkg.name, row.rowId)), open: row => setView({kind:'row', name:pkg.name, rowId:row.rowId}) }`）、`:2414-2427`（`configure?.has(row) === true` 时才把行标题渲染成 `<button aria-label="配置 {name}">`）。中文文案：`:139`（`configureRow: "配置 {name}"`）。
- 行详情页本身：`:2760-2825`，其中 `:2763` 算 `key`、`:2818-2821` `renderSlot("plugins.row.config", {view:"page", form}, {entryKey: key})`。

### 2.4 `rowId` 从哪来（决定我们的 key 到底长什么样）

`dsh-plugin-manager` 的 `declaredRows()` 读 **bundle 的 patch**，把 `insert` 里的每一项摊平成行，`rowId = row.id`：
`E:\nodejs\npm-global\node_modules\@deepseek-ai\dsh\node_modules\@deepseek-ai\dsh-plugin-manager\lib\index.js:2165-2202`（`rows.push({ rowId: row.id, moduleName: row.name, … })` 在 2190-2195）。
包名 = bundle 的 `package.json.name`（`:2173` `resolveBundleDir("dsh", name, …)`）。

对我们这个包：
- 包名 `dsh-pet-bridge`（`E:\DHS\dsh-pet-bridge\package.json:2`）
- patch 里 insert 的 `id: dsh-pet-bridge`（`E:\DHS\dsh-pet-bridge\cordis.patch.yml:5-6`）
- ⇒ **`rowId = "dsh-pet-bridge"`，`key = "dsh-pet-bridge#dsh-pet-bridge"`**，`plugins.bundle.config` 的 key 则是 `"dsh-pet-bridge"`。

### 2.5 组件签名（props）

官方 README 的例子：`({ t, view }) => …`（`…\README.md:80`）。
实际渲染点传的是 `{ view: 'page', form }`（行页 `:2818-2820`）+ 注册项 `locale` 决定的 `t`：

- `view: 'page'` → 返回整页表单（自己画标题以下的内容；**页面的标题/图标/面包屑由插件页负责**，README:73）。
- `view: 'summary'` → 返回一行摘要文字（官网示例 return `t('summary')`）；不需要就 `return null`。
- `form` → 仅当该注册项对应**可编辑的 Config 命名空间**时由页面提供，形如 `{ state, mutate(ops, expectedRevision) }`（README:131）。我们不接这条，自己走 HTTP。

本机真实第三方写法（只有 2 行逻辑）：
`E:\dsh-home\profiles\desktop\node_modules\dsh-video-storyboard\lib\client.js:454-456`
```js
function BundleConfig(props) {
  return props && props.view === 'page' ? h(SettingsTab) : null;
}
```
注册：`:465-468`
```js
ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
  name: 'plugins.bundle.config',
  key: 'dsh-video-storyboard',
}, BundleConfig));
```

### 2.6 「注册什么时候消失」

注册活在**浏览器半那个 Loader 行**里：行列关掉 → 浏览器半卸载 → 注册消失 → 配置区/「配置」按钮跟着消失。
证据：`…\dsh-client-ui-plugin-manager\README.md:83`（"the registration exists while the bundle is on, so a bundle that is off shows no configure control"）、`:133`（"`dsh-client-modules` attaches a package's browser half to the Loader row whose specifier is the bare package name, so every page a bundle registers … goes away when that row is switched off"）。

### 2.7 顺带：任务里提到的那句源码注释

`dsh-client-ui-settings-plugins` 的 host 半整份只有一个空 `apply`，注释说明「浏览器半负责该分区和它的可配置 tab，通过 `exports["./client"]` 提供，由 `package.json` 的 `dsh.client` 声明发现」：
`E:\nodejs\npm-global\node_modules\@deepseek-ai\dsh\node_modules\@deepseek-ai\dsh-client-ui-settings-plugins\lib\index.js:2-11`（第 3-8 行原文：*"The empty apply exists so the plugin appears in the host cordis.yml / Loader; the browser half owns the section and its configurable tab through `exports["./client"]`, discovered from the package.json dsh.client declaration."*）。
同款注释也在 `lib\types\index.d.ts:1-8`。

> 注意这条注释描述的是 **`settings.plugins.tab`**（设置 → 内置插件 里的标签），**不是** 侧栏「插件」页。两者是不同宿主：
> - `settings.plugins.tab` 由 `dsh-client-ui-settings-plugins` 声明：`…\dsh-client-ui-settings-plugins\lib\client.js:201-212`（`children: { "settings.plugins.tab": { kind: "list", scope: "root" } }`）。
> - 公开给第三方的例子：`dsh-video-storyboard\lib\client.js:459-464`。

---

## 3. 可照抄的最小 React 组件骨架

下面这段是**基于本机真实插件组合出来的**、能直接落地为 `E:\DHS\dsh-pet-bridge\lib\client.js` 的完整骨架（手写 JS，无构建、无 TS）。

```js
// E:\DHS\dsh-pet-bridge\lib\client.js
// 普通副作用脚本：顶层禁止 import / export（classic <script> 加载）
// 证据：dsh-pet src/client/index.ts:1-16 / dsh-client-modules lib/index.js:494-498
window.__ModuleLoader__.load({
  id: 'dsh-pet-bridge',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    const React = require('react');          // 静态模块表：index-BXV-oxvX.js OZ()
    const h = React.createElement;
    const { useEffect, useState, useCallback } = React;

    const API = '/pet-bridge';               // 宿主已注册的前缀（lib/routes.js:17）

    async function api(path, init) {
      const res = await fetch(API + path, {
        cache: 'no-store',
        ...init,
        headers: init && init.body
          ? { 'content-type': 'application/json' }
          : undefined,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.ok === false) {
        throw new Error(data.message || data.reason || ('HTTP ' + res.status));
      }
      return data;
    }

    function PetBridgeConfig(props) {
      // view === 'summary' 时不渲染整页（返回 null 即可）
      const [cfg, setCfg] = useState(null);          // { scope, workspaceMatch, sessionIds }
      const [sessions, setSessions] = useState([]);  // [{ id, fullId, workspaceKey, lastActive, titleHint }]
      const [err, setErr] = useState('');
      const [busy, setBusy] = useState(false);
      const [open, setOpen] = useState(false);       // 会话列表展开

      useEffect(() => {
        if (!props || props.view !== 'page') return;
        let alive = true;
        Promise.all([api('/config'), api('/sessions?limit=50')])
          .then(([c, s]) => {
            if (!alive) return;
            setCfg(c.config);
            setSessions(s.sessions || []);
          })
          .catch((e) => alive && setErr(String(e.message || e)));
        return () => { alive = false; };
      }, [props && props.view]);

      if (!props || props.view !== 'page') return null;

      const toggle = (id) => setCfg((c) => {
        const has = c.sessionIds.indexOf(id) >= 0;
        return {
          ...c,
          sessionIds: has ? c.sessionIds.filter((x) => x !== id) : c.sessionIds.concat([id]),
        };
      });

      const save = useCallback(async () => {
        setBusy(true); setErr('');
        try {
          const out = await api('/config', {
            method: 'POST',
            body: JSON.stringify({
              scope: cfg.scope,
              workspaceMatch: cfg.workspaceMatch,
              sessionIds: cfg.sessionIds,
            }),
          });
          setCfg(out.config);
        } catch (e) {
          setErr(String(e.message || e));
        } finally {
          setBusy(false);
        }
      }, [cfg]);

      if (cfg === null) {
        return h('div', { style: { padding: '12px 0', fontSize: 13, opacity: 0.7 } },
          err || '正在读取…');
      }

      return h('div', { style: { fontSize: 13, lineHeight: '20px' } },
        // 1) 绑定方式
        h('div', { style: { display: 'flex', gap: 16, alignItems: 'center', marginBottom: 12 } },
          h('span', null, '绑定方式：'),
          h('label', null,
            h('input', {
              type: 'radio', name: 'pet-bridge-scope', checked: cfg.scope === 'workspace',
              onChange: () => setCfg({ ...cfg, scope: 'workspace' }),
            }), ' 按工作目录'),
          h('label', null,
            h('input', {
              type: 'radio', name: 'pet-bridge-scope', checked: cfg.scope === 'session',
              onChange: () => setCfg({ ...cfg, scope: 'session' }),
            }), ' 只挑会话'),
        ),
        cfg.scope === 'workspace'
          ? h('div', { style: { marginBottom: 12 } },
              h('span', null, '目录包含：'),
              h('input', {
                value: cfg.workspaceMatch || '',
                onChange: (e) => setCfg({ ...cfg, workspaceMatch: e.target.value }),
                style: { width: 240, height: 30, padding: '0 8px', marginLeft: 6 },
              }))
          : null,
        // 2) 会话列表（可展开 + 复选框）
        h('div', { style: { marginBottom: 8 } },
          h('button', {
            type: 'button',
            onClick: () => setOpen(!open),
            style: { background: 'none', border: 0, padding: 0, cursor: 'pointer', color: 'inherit' },
          }, (open ? '▾ ' : '▸ ') + '会话列表（已选 ' + cfg.sessionIds.length + ' / 共 ' +
              sessions.length + '）')),
        open
          ? h('ul', {
              style: {
                listStyle: 'none', margin: '8px 0 0', padding: 0,
                maxHeight: 320, overflowY: 'auto',
                border: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12))', borderRadius: 8,
              },
            }, sessions.map((s) =>
              h('li', {
                key: s.fullId,
                style: { padding: '6px 10px', borderTop: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.06))' },
              },
                h('label', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
                  h('input', {
                    type: 'checkbox',
                    checked: cfg.sessionIds.some((x) => x === s.id || s.fullId.indexOf(x) === 0),
                    disabled: cfg.scope !== 'session',
                    onChange: () => toggle(s.id),
                  }),
                  h('code', { style: { minWidth: 74 } }, s.id),
                  h('span', { style: { opacity: 0.65, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                    s.titleHint || s.workspaceKey || ''),
                  h('span', { style: { opacity: 0.5, fontSize: 12 } },
                    String(s.lastActive || '').slice(0, 19).replace('T', ' '))
                ))))
          : null,
        // 3) 保存
        h('div', { style: { display: 'flex', gap: 12, alignItems: 'center', marginTop: 16 } },
          h('button', {
            type: 'button', disabled: busy, onClick: save,
            style: {
              height: 32, padding: '0 14px', borderRadius: 8, cursor: busy ? 'default' : 'pointer',
              border: '1px solid transparent', color: '#fff', opacity: busy ? 0.5 : 1,
              background: 'var(--dsw-alias-button-primary-fill, #4f7cff)',
            },
          }, busy ? '保存中…' : '保存'),
          h('span', { role: 'status', style: { color: err ? 'var(--dsw-alias-state-error-primary,#e5484d)' : 'inherit', opacity: err ? 1 : 0.6 } },
            err || '保存后下一轮对话立即生效')),
      );
    }

    function apply(ctx) {
      // key 必须精确等于 `<包名>#<patch 里 insert 的 id>`
      ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
        name: 'plugins.row.config',
        key: 'dsh-pet-bridge#dsh-pet-bridge',
      }, PetBridgeConfig));

      // （可选）同时在 bundle 页内嵌一份，不必点进「配置」
      ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: 'dsh-pet-bridge',
      }, PetBridgeConfig));
    }

    exports.apply = apply;
    exports.inject = ['slots'];
    return module.exports;
  },
});
```

骨架的来源对照：

| 片段 | 抄自 |
|---|---|
| `window.__ModuleLoader__.load({id, factory})` | `dsh-video-storyboard\lib\client.js:1-8`；`dsh-qqbot\lib\client.js:1-7`；`dsh-pet\src\client\index.ts:13-16` |
| `module`/`exports` 垫片 + `return module.exports` | `dsh-video-storyboard\lib\client.js:4-5, 471-473` |
| `require("react")` + `h = React.createElement` | `dsh-video-storyboard\lib\client.js:6-8`；`dsh-pet\src\client\app.ts:23-25`（用 `react/jsx-runtime` 的 `jsx`） |
| `ctx.slots.inject(name, () => ctx.slots.register(opts, Component))` | `dsh-video-storyboard\lib\client.js:459-468`；`dsh-pet\src\client\app.ts:171-183`（generator 形式，等价） |
| `exports.inject = ['slots']` | `dsh-video-storyboard\lib\client.js:472`；`dsh-qqbot\lib\client.js:929-933` |
| `props.view === 'page'` 门 | 官方 `…\dsh-client-ui-plugin-manager\README.md:75-81`；现实版 `dsh-video-storyboard\lib\client.js:454-456` |
| `fetch` 相对路径 + JSON POST | `dsh-qqbot\lib\client.js:775-778`；`dsh-pet\src\client\settings.ts:1273-1277` |
| 主题变量 `--dsw-alias-*` | `dsh-video-storyboard\lib\client.js:10-55`（整套 CSS 都在用） |

---

## 4. 客户端能不能直接打宿主插件自己的 HTTP 路由？

### 4.1 能，而且这是本机主流做法

**做法**：同源**相对路径** `fetch('/pet-bridge/config')`。

**真实代码**：

- dsh-pet（web profile，设置页读配置）：
  `E:\dsh-home\profiles\web\node_modules\dsh-pet\src\client\settings.ts:1092`
  ```js
  fetch('/dsh-pet-7340/config', { signal: controller.signal })
  ```
  保存（PUT + JSON body）：`:1273-1277`
  ```js
  const res = await fetch('/dsh-pet-7340/config' + (force === true ? '?force=1' : ''), {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  ```
- dsh-qqbot（desktop profile，设置页 + 绑定页）：
  `E:\dsh-home\profiles\desktop\node_modules\@tencent-connect\dsh-qqbot\lib\client.js:18-26`（路径常量：`/qqbot/im-qqbot/bind`、`/qqbot/im-qqbot/config` …），
  `:740`（`fetch(BIND_CONFIG_PATH, { cache: "no-store" })`），`:775-778`（POST + `content-type: application/json`）。
- dsh-video-storyboard（desktop profile）：`lib\client.js:67-88`，从 `globalThis.__DSH_VIDEO_STORYBOARD_SETTINGS__.url` 取 pathname 拼 base，再带自定义头取 token。

**设计依据（不是巧合）**：DSH 明确把「app-owned 浏览器路由」定为**文档相对路径**。
证据：`…\dsh-client-modules\lib\index.js:211-219` —— *"Browser reference to one combo resource: app-owned browser routes are document-relative, so the route key's leading slash is stripped here, at the boundary between the two halves."*

**host 侧对应 API**：
`ctx.webServer.register({ kind: 'exact' | 'prefix', path, handler })`，返回 disposer。
证据：
- 契约文档 `E:\nodejs\npm-global\node_modules\@deepseek-ai\dsh\node_modules\@deepseek-ai\dsh-host-webserver\README.md:59-67`（"`register(route)` adds a named `exact` or `prefix` HTTP route … both return a disposer that removes the registration. A duplicate path … throws"）；`:87`（匹配顺序 exact → 最长 prefix → fallback）。
- 真实用法 `E:\dsh-home\profiles\web\node_modules\dsh-pet\src\host\index.ts:2247-2277`（`kind:'prefix', path:'/dsh-pet-7340', handler`，包在 `ctx.effect(() => …)` 里）。
- 本包已经这么写了：`E:\DHS\dsh-pet-bridge\lib\routes.js:211-213`（`kind:'prefix', path: ROUTE_PREFIX`），注入方式 `lib/index.js:127-136`（`ctx.inject(['webServer'], scoped => …)`）。

### 4.2 实测（本机 :13651，只读 GET，未改动任何东西）

| 请求 | 结果 |
|---|---|
| `GET http://127.0.0.1:13651/` | **401** |
| `GET http://127.0.0.1:13651/api/settings` | **401** |
| `GET http://127.0.0.1:13651/qqbot/im-qqbot/bind` | **200**，`application/json; charset=utf-8` |
| `GET http://127.0.0.1:13651/plugins/` | 404（combo 路由要带 `??<id>/client.js` 查询串，正常） |

**含义（重要）**：
- 插件用 `ctx.webServer.register` 注册的**业务路由**默认 **没有** DSH 浏览器会话鉴权（`/qqbot/...` 不带 cookie 也 200）。
- 只有 `/`（index）和 `/api/*` 走鉴权。`/` 的 401 来自 `dsh-client-connection` 的 `authorizeIndex()`：`…\dsh-client-connection\lib\index.js:489-528`（只对 `pathname === "/"` 生效，第 495、513 行）；`:602-604` 是那个 401 的写法。
- ⇒ **我们必须在路由里自己做防护**：本包 `lib/routes.js:39-49` 的 Origin 校验就是干这个的（注释写在 39 行）。别把敏感数据放进 `/pet-bridge/*`。

### 4.3 如果一定要「官方通道」（Remote / typert）

浏览器半也能走 DSH 的 RPC：`ctx.remote.*` / `ctx.remote.$on(...)`，但要求宿主侧有 typert 方法声明（`dsh-*-controller` / `typert.remote-client.js` 那一套）。例子：`…\dsh-client-ui-plugin-manager\lib\client.js:4357-4366`（`inject` 里带 `remote.pluginManager` / `remote.pluginInventory`）、`:4386-4393`（`ctx.remote.$on("plugin-manager/changed", …)`）；`dsh-pet\src\client\app.ts:126`（`ctx.remote?.commands?.execute(...)`）。
**结论**：为一个「读会话列表 + 存 JSON」的界面专门搭 typert 命名空间不划算，HTTP 路由更省事。

### 4.4 想给页面塞启动参数（可选）

`webserver/index-inject` 事件可以往 index.html 注入 `{kind:'global', name, value}`，浏览器半启动时直接读 `globalThis.<name>`。
证据：`E:\dsh-home\profiles\desktop\node_modules\dsh-video-storyboard\src\settings\server.js:173-175`
```js
offIndex = ctx.on('webserver/index-inject', (table) => {
  table.push({ kind: 'global', name: INDEX_GLOBAL, value: { url } });
});
```
（对应的渲染实现在 `…\dsh-host-webserver\lib\index.js:522-534`；`…\dsh-web-frontend\...\index-BXV-oxvX.js` ~917000 的 `UZ()` 里 `case "global"`。）
我们这套**不需要**：路径固定是 `/pet-bridge`。

---

## 5. 三条落点对比 + 推荐

| 方案 | 槽 | 代码量 | 出现在哪 | 本机是否有先例 |
|---|---|---|---|---|
| **A. 插件页 · bundle 内嵌配置区**（推荐） | `plugins.bundle.config`，key=包名 | **最少**：1 个 `inject`+`register`+1 个组件 | 侧栏「插件」→「已安装插件」→ dsh-pet-bridge 卡片 → 详情页，描述下面、「包含的组件」上面 | ✅ `dsh-video-storyboard`（`lib/client.js:465-468`）、`dsh-watch-together`（`lib/client.js:353-354`）、`@leon___/dsh-client-liang-intensity-skin`（`lib/client.js:2651`）、`@smalltailqwq/dsh-client-ui-skin-deep-whale-manager`（`lib/client.js:2205`） |
| **B. 插件页 · 行「配置」入口** | `plugins.row.config`，key=`dsh-pet-bridge#dsh-pet-bridge` | 同样少，只是 key 要拼对 rowId | 同上卡片详情页的组件行右侧出现「配置 dsh-pet-bridge」→ 点进去是独立一页（面包屑可返回） | ⚠️ 本机没找到第三方用 `plugins.row.config` 的实例（只有官方 4 个 companion 包用），但契约在 README:71-83 有公开示例 |
| **C. 独立设置页** | `settings.section`，`id`/`order`/`label` | 少 | 设置 → 左侧多一栏（跟「插件」无关） | ✅ `dsh-pet`（`src/client/app.ts:177-183`）、`dsh-qqbot`（`lib/client.js:1006-1011`） |
| （D. 设置→内置插件 里的一个 tab） | `settings.plugins.tab` | 少 | 设置 →「内置插件」页的 tab | ✅ `dsh-video-storyboard`（`lib/client.js:459-464`） |

`settings.section` 的槽声明与导航行为证据：`…\dsh-client-ui-settings-general\lib\client.js:1264-1267`（`"settings.section": {kind:"list", scope:"root"}`）、`:1144-1168`（导航行来自该槽的 `entries`，按 `order` 排序、`label` 解析当前语言）、`:1299-1309`（官方自己的注册示例）。

### 推荐：A 为主，B 作为「想要独立入口」时的追加

理由（按重要性）：

1. **目标就是插件页**。任务原文要求「侧栏插件 → 已安装插件 → dsh-pet-bridge 的配置」，A/B 天然在那个页面上，C 会跑到设置页（多一个和插件无关的导航行）。
2. **A 最省事、耦合最低**。A 的 key 只需要**包名**；B 的 key 必须精确匹配 patch 里的 row id，将来改 `cordis.patch.yml` 的 `id` 就要同步改 client.js，A 不受影响。
3. **A 在本机有 4 个活的第三方先例**，其中 `dsh-video-storyboard` 是**手写无构建的纯 JS**，和我们想要的形态一模一样；`plugins.row.config` 在本机没有第三方实例可对照。
4. 官方 README 明确说「A plugin that carries its own configuration renders it on this page rather than in Settings」（`…\dsh-client-ui-plugin-manager\README.md:73`），说明这就是它设计的正路。
5. 两者可以**同时注册、共用同一个组件**（我的骨架 §3 已经这么写）。若验收时觉得「配置区藏得太深」，再删掉 A 或保留两者，成本都是改 3 行。

### 落地清单（给写代码的人）

1. `package.json` 加 `exports`（`.` / `./client`）+ `dsh.client: { platform: "web" }`；`main`/`type`/`dsh.bundle.patch` 保持不变。
2. 新建 `lib/client.js`（§3 骨架，手写 JS）。
3. `lib/routes.js` 现有前缀 `/pet-bridge`（`:17`）与两条路由（`:18-19`）已经对上；确认响应是 `{ok:true,...}` 且错误是 `{ok:false, reason, message}` —— 骨架里的 `api()` 依赖这个形状。
4. 重启 / 重载后，插件页里 `dsh-pet-bridge` 卡片详情应出现配置区；**如果没出现**，按 §6 逐条排查。

### 验收时可以直接查的 DOM 钩子（省得靠肉眼猜）

| 选择器 / 属性 | 含义 | 证据 |
|---|---|---|
| `[data-plugin-package="<包名>"]` | 插件列表里那个 bundle 卡片 | `…\dsh-client-ui-plugin-manager\lib\client.js:3868` |
| `[data-plugin-row-detail="<包名>#<rowId>"]` | 行详情页根（方案 B 的目标页） | `…\client.js:2771` |
| `[data-plugin-config]` | 配置区/配置页那个 `section`；有它说明 `configured`/`configure` 判定通过 | `…\client.js:2746`（item）、`:2817`（row）、`:2963`（bundle） |
| `[data-plugin-row="<entryId 或 rowId>"]` | 组件行 `<li>`；行标题是不是按钮 = 有没有「配置」入口 | `…\client.js:2398`、`:2414-2427` |
| `[data-slot="plugins.bundle.config"]` | 槽容器（第三方插件（`dsh-plugin-wallpaper-engine-parallax`）就是靠这个选择器定位的） | `E:\dsh-home\profiles\desktop\node_modules\dsh-plugin-wallpaper-engine-parallax\lib\client.parallax.js:187` |

---

## 6. 排查清单（按「症状 → 原因 → 证据」写）

| 症状 | 最可能原因 | 证据 |
|---|---|---|
| 整页白屏 / boot 卡在 "Loading plugins…" 并报 `import failed` | `lib/client.js` 里有顶层 `import`/`export`（classic script 语法错误） | `…\dsh-client-modules\lib\index.js:494-498`（script-src classic）；`dsh-pet\src\client\index.ts:2-3` 的注释 |
| host 启动日志报 `declares dsh.client but exports no "./client" bundle` | 只加了 `dsh.client` 没加 `exports["./client"]` | `…\dsh-client-modules\lib\index.js:738` |
| 插件完全不加载、也不报错 | `dsh.client.platform` 不是 `"web"` | `…\dsh-client-modules\lib\index.js:733-736`（`decl === undefined || decl.platform !== "web"` → 当非客户端包） |
| 配置区不出现 | key 拼错（少了 `#rowId`、或 rowId 用了模块名而不是 patch 里的 id） | `…\dsh-client-ui-plugin-manager\lib\client.js:27-29, 3909, 4161, 2961` |
| 配置区不出现（bundle 被关掉） | 行列没启用 → 浏览器半没加载 → 注册不存在 | `…\README.md:83` |
| `require('@deepseek-ai/dsh-client-ui-primitives')` 在打包时报找不到 | 这些包本机磁盘上不存在，只有运行时静态表 | §1.5；`…\dsh-web-frontend\dist\assets\index-BXV-oxvX.js` ~917644 |
| 组件里 `props.t` 是 undefined | 注册项没给 `locale`（自己写死中文就不用管） | 官方例：`…\README.md:79`（`locale: 'acmeSidebar'`） |
| `fetch('/pet-bridge/config')` 404 | 宿主没注册路由（`webServer` 未注入 / `ctx.inject` 不可用，会写进 `bridge.log`） | `E:\DHS\dsh-pet-bridge\lib\index.js:127-139` |
| `fetch` 403 / 被拦 | 本包 `lib/routes.js:39-49` 的 Origin 校验：非同源且带 Origin 头会被拒 | 同文件 `:167` 的日志行 |
| 保存后不生效 | 注入侧每轮重读 `binding.json`，但要求 `cfg.enabled && cfg.injectRule` 且 `step === 1` | `E:\DHS\dsh-pet-bridge\lib\index.js:144-149` |

---

## 7. 版本与路径速查

| 项 | 值 | 证据 |
|---|---|---|
| DSH 版本 | **0.2.1-rc.5** | `E:\nodejs\npm-global\node_modules\@deepseek-ai\dsh\package.json` → `"version": "0.2.1-rc.5"`；`dsh-client-modules` / `dsh-client-ui-plugin-manager` / `dsh-plugin-manager` / `dsh-host-plugin-inventory` 同为 `0.2.1-rc.5` |
| 桌面 GUI | `http://127.0.0.1:13651`（PID 23760 `DeepSeek Harness.exe`） | `Get-NetTCPConnection -State Listen` 实测 |
| 另一实例 | `http://127.0.0.1:3080`（node.exe PID 45416，web profile） | 同上 |
| profile 根 | `E:\dsh-home\profiles\{web,desktop}` | — |
| DSH 包目录 | `E:\nodejs\npm-global\node_modules\@deepseek-ai\dsh\node_modules\@deepseek-ai\` | — |
| 官方源码用 TS，但**发布产物里没有 `src/`**（只有 `lib/`）；`dsh-pet` 例外（带 `src/`） | — | 目录实测 |

---

## 8. 还没确认 / 需要人工过一眼的点

0. **版本对不上**：任务里写 `0.2.0-rc.2`，本机实际 `0.2.1-rc.5`。我按实机版本写的；如果验收环境要 downgrade，`plugins.*.config` 槽在 0.2.0-rc.2 是否同样存在**我没有验证**（本机只有 0.2.1-rc.5 的包）。
1. `plugins.row.config` 在本机**没有第三方实例**（官方 4 个 companion 包用它，但官方那些包不在本机磁盘上，只有 README 的公开示例）。方案 B 的可行性来自 README 契约 + 代码路径，没有实测截图。
2. 没验证「在 :13651 的桌面壳里，从插件页点进去」的**视觉结果**（只读约束下不能装插件）。方向性证据是 `@deepseek-ai/dsh-web-app` 在桌面 profile 的 bundles 里，且 `ui-plugin-manager` 在其 patch 中启用。
3. `form`（`{state, mutate}`）这条官方「配置表单」通道没深挖 —— 它要求宿主把配置暴露成 DSH 的 Config 命名空间（`configForms`），我们走 HTTP + 自管 `binding.json`，绕开了它。
4. `/pet-bridge` 路由**无鉴权**是实测结论（`/qqbot/im-qqbot/bind` 200）。但这台机器的 `@deepseek-ai/dsh-client-connection` 带本地补丁（目录里有 `index.js.bak-20261102085642-origin-trust`，源码里有多处 `/* dsh-origin-trust-patch */` 标记，见 `…\dsh-client-connection\lib\index.js:241, 779-787`），**上游原版行为可能不同**；升级 DSH 后应重新做一次 401/200 探测。
5. 本包 `lib/client.js` 尚无 —— 本文档只给骨架，没有实际写入/验证运行。

---

## 9. 证据文件总表（本机绝对路径）

**DSH 官方包**（`NPM = E:\nodejs\npm-global\node_modules\@deepseek-ai\dsh\node_modules\@deepseek-ai`）

- `NPM\dsh-client-modules\lib\index.js` — host 半：`dsh.client` 解析、`exports[./client]` 解析、`/plugins` 路由、boot 图、`webserver/index-inject`
- `NPM\dsh-client-modules\lib\client.js` — 浏览器半：`__ModuleLoader__` 实现、`arriveGraphRow`（inject/external 顺序）、`materialize`
- `NPM\dsh-client-modules\README.md` — 公开契约（`dsh.client` / `external` / `PLATFORM_MODULES` / 构建要求）
- `NPM\dsh-client-ui-plugin-manager\lib\client.js` — 插件页：`rowConfigKey`、`configLedgerSource`、三个 keyed 槽、Configure 按钮
- `NPM\dsh-client-ui-plugin-manager\README.md` — `### Configuration pages`（71-83）、`### Detail page extension points`（85-97）、`### Configuration slots`（129-133）
- `NPM\dsh-client-ui-settings-plugins\lib\client.js` / `lib\index.js` — 设置→内置插件 分区与 `settings.plugins.tab`；那句 "configurable tab through exports['./client']"
- `NPM\dsh-client-ui-settings-general\lib\client.js` — `settings.section` 声明与导航
- `NPM\dsh-host-webserver\README.md` / `lib\index.js` — `register` / `registerFallback` / index 注入
- `NPM\dsh-client-connection\lib\index.js` — `/` 与 `/api` 的鉴权（`authorizeIndex`）
- `NPM\dsh-plugin-manager\lib\index.js` — `declaredRows()`：rowId 来源
- `NPM\dsh-web-app\cordis.patch.yml` — `ui-plugin-manager` 默认启用
- `NPM\dsh-web-frontend\dist\assets\index-BXV-oxvX.js` — 静态模块表 `OZ()`（~917644）、`jZ()` 挂载（~915047）

**已装插件样板**

- `E:\dsh-home\profiles\desktop\node_modules\dsh-video-storyboard\` — **最贴近目标**：手写无构建 client.js、`plugins.bundle.config` + `settings.plugins.tab`、`src/settings/server.js` 里的 `webServer.register` + `index-inject`
- `E:\dsh-home\profiles\desktop\node_modules\@tencent-connect\dsh-qqbot\` — 第三方大插件：`settings.section` + `plugins.detail.actions`、同源 fetch 协议常量
- `E:\dsh-home\profiles\web\node_modules\dsh-pet\` — 带 `src/`：`src/client/index.ts`（bundle 外壳）、`src/client/app.ts`（装配/注入/slot 注册）、`src/client/settings.ts`（配置页 fetch GET/PUT）、`src/host/index.ts`（`webServer.register` prefix 路由）

**本包**

- `E:\DHS\dsh-pet-bridge\package.json`、`cordis.patch.yml`、`lib\index.js`、`lib\routes.js`、`lib\binding.js`、`lib\sessions.js`、`lib\schema.js`
- ⚠️ 本文档里对本包 `lib\*.js` 的行号是 **2026-11-07 06:05 左右**的快照；那几个文件当时正在被并行改造（host 半由 task-2 负责），**行号可能已经漂移**，以函数名/常量为准（`ROUTE_PREFIX`、`registerPetBridgeRoutes`、`SESSIONS_PATH`、`CONFIG_PATH`、`ctx.inject(['webServer'], …)`、`agent/pre-step` 处理块）。
