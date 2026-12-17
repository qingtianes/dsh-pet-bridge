# dsh-pet-bridge

[DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 桥接插件，配合桌宠加强版 **[dsh-pet-extended](https://github.com/qingtianes/dsh-pet-extended)** 使用：把你在桌面桌宠里发的文字、图片、三连戳与语音转写投递到绑定的 DSH / QQBot 会话，并把回复、情绪动作、移动与 7 个桌宠工具同步回桌面。

支持**同机安装**（DSH 与桌宠在同一台电脑）和**跨机安装**（例如 DSH 跑在 NAS / 服务器，桌宠跑在个人电脑），靠 6 位短期配对码握手并自动上报桌宠能力令牌，无需共享文件系统。

---

## 功能一览

- **会话绑定 UI**：在 DSH 插件管理 / 设置页可视化勾选要绑定的会话（支持按会话 ID 或按工作目录匹配，写入 `<DSH_HOME>/pet-bridge/binding.json`）。
- **7 个桌宠工具**：向绑定会话注册 `pet_say`、`pet_action`、`pet_move`、`pet_where`、`pet_go`、`pet_screenshot`、`pet_hug`。
- **HTTP 桥接口（`/pet-bridge/*`）**：提供 `/health`、`/status`、`/sessions`、`/config`、`/pair`、`/register`、`/ready`、`/chat`、`/poke`、`/hear`。
- **语音识别复用**：通过 `/pet-bridge/hear` 复用宿主 DSH 已启用的 `speechToText` 服务。
- **零外部运行依赖**：纯 ESM + 经典前端脚本，无需原生编译，兼容 pnpm 11 默认构建策略。

---

## 安装方式

### 方式一：DSH 图形界面一键安装（推荐）

1. 打开 DSH → **插件管理** → 点击 **「添加插件」**。
2. 在输入框填写本仓库地址：
   ```text
   https://github.com/qingtianes/dsh-pet-bridge
   ```
3. 点击 **「安装」**，等待安装完成后**重启 DSH** 使插件生效。

### 方式二：命令行安装（`dsh web` / 服务器 / NAS）

`<profile>` 按你实际使用的 DSH 形态填写（网页版填 `web`，桌面端填 `desktop`）：

```bash
# 直接从 GitHub 安装
dsh plugin --profile web add https://github.com/qingtianes/dsh-pet-bridge
```

如果目标机器访问 GitHub 较慢，可先克隆到本地再安装：

```bash
git clone https://github.com/qingtianes/dsh-pet-bridge.git ./dsh-pet-bridge
dsh plugin --profile web add ./dsh-pet-bridge
```

安装完成后重启 DSH，并验证插件已挂起：

```bash
curl http://127.0.0.1:<DSH端口>/pet-bridge/health
# 期望返回：{"ok":true,"name":"dsh-pet-bridge",...}
```

> **排障提醒**：如果手动拷贝进了 `node_modules` 却返回 404，请检查 `<DSH_HOME>/profiles/<profile>/package.json` 的 `dsh.profile.bundles` 数组是否包含 `"dsh-pet-bridge"`，改完重启 DSH。

---

## 配置与配对

### 1. 绑定要接入的会话

在 DSH 网页端的 **设置 / 插件管理 → `dsh-pet-bridge`** 中勾选你要绑定的会话（如 QQBot 会话）并保存；也可在 `cordis.patch.yml` 中配置：

```yaml
- id: dsh-pet-bridge
  name: dsh-pet-bridge
  config:
    enabled: true
    # 桌宠独立模式地址（同机填 127.0.0.1，跨机填电脑局域网 IP）
    petUrl: "http://127.0.0.1:18755/dsh-pet-7340"
    # 跨机或由桌宠配对自动写入令牌时使用，同机也可留空
    petTokenFile: ""
    scope: session
    sessionIds: ["<会话ID前8位>"]
    dispatch: true
    pairingRequired: true
    # 可选：会话不活跃时自动拉起并保持加载，让 QQ 与桌宠可同时使用
    allowResume: false
```

### 2. 与桌宠配对

1. 启动桌宠加强版 **[dsh-pet-extended](https://github.com/qingtianes/dsh-pet-extended)**。
   - 跨机场景（桌宠与 DSH 不在同一台机器）：启动桌宠时设置环境变量 `DSH_PET_HOST=0.0.0.0`，让桥能通过局域网访问桌宠（桌宠对非本机请求除 `/health` 外强制校验 `x-dsh-pet-token`）。
2. 打开桌宠设置页 → **配置** → **连接 DSH 桥插件**：
   - **同机**：选「这台电脑」→ 点 **连接**（自动发现端口并完成配对与令牌注册）。
   - **局域网 / 公网**：选「另一台电脑 / 服务器」→ 填 DSH 地址与端口 → 点 **连接**；如开启手动配对码，在浏览器打开 `http://<DSH地址>/pet-bridge/pair` 抄取 6 位短期码填入即可。
3. 配对成功后，桌宠会自动通过 `POST /pet-bridge/register` 将本次运行的 `x-dsh-pet-token` 写入 DSH 侧的 `<DSH_HOME>/pet-bridge/pet-token.json`，此后桌宠重启也会随就绪心跳自动续传，无需重启 DSH。

### 3. 配合 `dsh-qqbot` 使用的推荐设置

如果你绑定的是 QQBot 会话，建议在 `im-qqbot` 配置中加上：

```yaml
- id: im-qqbot
  config:
    sessionIdleTimeout: 0       # 不自动回收会话，避免桌宠发话时提示会话不活跃
```

---

## 主要配置项

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 插件总开关 |
| `scope` | `workspace` | `workspace`（按工作目录子串）或 `session`（指定会话 ID） |
| `workspaceMatch` | `dsh-qqbot` | `scope=workspace` 时的目录匹配子串 |
| `sessionIds` | `[]` | `scope=session` 时的会话 ID 列表（前 8 位即可） |
| `petUrl` | `http://127.0.0.1:18740/dsh-pet-7340` | 桌宠 HTTP 地址（使用 `dsh-pet-extended` 默认端口 `18755` 时改为 `18755`） |
| `petTokenFile` | `""` | 桌宠令牌 JSON 路径（配对自动注册时由插件写入 `<binding同目录>/pet-token.json`） |
| `pairingRequired` | `true` | 校验 `/pet-bridge/chat` 与 `/poke` 的配对凭证（跨网必须保持 `true`） |
| `dispatch` | `true` | 是否向桌宠推送气泡与动作 |
| `injectRule` | `true` | 是否向绑定会话注入桌宠行为规则 |
| `allowResume` | `false` | 会话休眠时是否自动 `resume` 并保持热态 |
| `autoClaimPet` | `false` | 就绪时是否覆盖本机桌宠的 `bridge.json`（多桥并存时务必保持 `false`） |

---

## 关联项目与许可

- 桌宠端加强补丁集：[qingtianes/dsh-pet-extended](https://github.com/qingtianes/dsh-pet-extended)
- 上游原版桌宠：[PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet)
- License: [MIT](LICENSE)
