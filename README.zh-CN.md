<div align="center">
  <img src="web/public/icon.svg" width="76" height="76" alt="herdr-mobile icon" />
  <h1>herdr-mobile</h1>
  <p><strong>本地 AI 编程助手的原生手机端（Herdr 手机端 / Claude Mobile / Codex Mobile）</strong></p>
  <p>
    用 iPhone、iPad 或任意浏览器优雅控制本地与远程的 <strong>Claude Code</strong>、<strong>Codex CLI</strong>、<strong>Copilot CLI</strong>、<strong>Gemini CLI</strong>、<strong>Pi</strong>、<strong>OpenCode</strong> 以及 <strong>Shell</strong> —— 基于 <a href="https://herdr.dev/tui/">Herdr TUI</a> 与微软私有持久化 DevTunnel，全本地直连，零第三方中转。
  </p>

  <p>
    <a href="https://www.npmjs.com/package/herdr-mobile"><img src="https://img.shields.io/npm/v/herdr-mobile?color=10b981&label=npm" alt="npm version" /></a>
    <a href="https://www.npmjs.com/package/herdr-mobile"><img src="https://img.shields.io/npm/dm/herdr-mobile?color=8b5cf6" alt="npm downloads" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white" alt="Node 20+" />
    <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-52525b" alt="Platforms" />
  </p>

  <p>
    <a href="https://aslongas.github.io/herdr-mobile/zh/"><strong>项目官网</strong></a> ·
    <a href="README.md">English</a> · <strong>简体中文</strong>
  </p>

  <p>
    <a href="#-快速上手">快速上手</a> ·
    <a href="#-核心功能">核心功能</a> ·
    <a href="#-为什么选择-herdr-mobile">为什么选它</a> ·
    <a href="#-iphone-pwa-与锁屏推送">iPhone PWA 推送</a> ·
    <a href="#-安全与隐私">安全与隐私</a> ·
    <a href="#%EF%B8%8F-cli-参数">CLI 参数</a>
  </p>
</div>

```bash
npx herdr-mobile@latest --tunnel
```

<p align="center">
  <img src="docs/screenshots/mobile-home.png" width="248" alt="手机端首页：多机切换、Workspace 标签与 Recent 最近排序" />
  <img src="docs/screenshots/mobile-chat.png" width="248" alt="手机端 Chat：Diff 高亮、Callout、折叠工具调用与内嵌图表" />
  <img src="docs/screenshots/mobile-new-session.png" width="248" alt="手机端一键新建 Agent 会话" />
</p>

<p align="center">
  <img src="docs/screenshots/desktop.png" width="768" alt="桌面端主从双栏控制台" />
</p>

---

## ✨ 为什么选择 `herdr-mobile`？

你在 Windows 工作站和远程 Linux GPU 机器上同时跑了 5 个 Coding Agent，起身去倒杯咖啡或拿个外卖，回来发现其中一个 10 分钟前就卡在 `Do you want to proceed?` 等你点审批；而手机 SSH 连回去看 120 列终端又极其痛苦，官方云端 App 又只能锁死单一厂商。

**`herdr-mobile` 直接把你电脑上正在跑的所有本地 Agent 变成一个原生手感的手机聊天与终端控制台 —— 不用买 VPS、不用折腾内网穿透、无任何第三方中转与云端锁定。**

| 能力 | **herdr-mobile** | 官方云端手机 App | 原始 SSH / `ttyd` |
|---|:---:|:---:|:---:|
| **统一管理 6 大主流 Agent**（Claude + Codex + Copilot + Gemini + Pi + OpenCode + Shell） | ✅ | ❌ 单一厂商 | ⚠️ 仅原始 TUI |
| **结构化移动聊天**（Markdown、Diff、折叠工具调用、报错红卡） | ✅ | ✅ | ❌ |
| **原生可点 `/model`、`/help` 与审批/多选弹窗** | ✅ | ⚠️ 部分支持 | ❌ |
| **Chat + ANSI Term + 真实 PTY TUI 三合一** | ✅ | ❌ 仅聊天 | ❌ 仅终端 |
| **Windows 原生一等支持**（Named Pipe + ConPTY）& macOS/Linux | ✅ | ☁️ 仅云端 | ⚠️ 依赖 SSH/tmux |
| **本机 + 远程 SSH 多机一键切换**（`Local` ↔ `gpu-box`） | ✅ 1 秒切换 | ❌ | ✅ |
| **免费 iOS 锁屏推送**（无需苹果开发者账号） | ✅ VAPID PWA | ✅ 原生 App | ❌ |
| **零配置私有 HTTPS 固定隧道** | ✅ DevTunnel | ☁️ 云端 | ❌ 需自建 VPS/Tailscale |

---

## 🆕 v0.4.x 核心亮点

- **原生可点选项弹窗 & `/model` 卡片**：手机上直接点选切换模型、调整推理力度（`←`/`→`）、翻页长模型列表，或直接点选 Claude Code 的 `AskUserQuestion`（含多选 `Space` 勾选与多 Tab `←`/`→` 切换）和 `Bash command` 审批框 —— 退出自动收起，并严格防普通对话正文误触发。
- **`/` 命令与 `$` Skills 自动补全**：全宽双行移动输入框，自动扫描各 Agent 内置 `/` 命令及 `~/.claude`、`~/.codex`、`~/.agents` 与项目目录下的本地 `$` Skills，完美适配 iOS 弹出键盘高度。
- **6 大内置 Agent 适配器 + 统一报错红卡**：深度解析 **Claude Code**、**Codex CLI**、**Copilot CLI**、**Gemini CLI**、**Pi**、**OpenCode** 本地聊天记录，并将 API、模型弃用、会话与终端报错统一提炼为去重红卡提示。
- **零前置依赖 + 持久隧道极速直连**：首次启动自动下载微软官方 `devtunnel` CLI 并引导登录、支持 `[Y/n]` 一键安装 **Herdr TUI**；持久隧道自动复用固定 URL、重启跳过预检极速秒连，并针对跨境慢网放宽超时与支持迟到二维码补打。
- **v0.4.4 稳定性与新手引导**：未启动 `herdr` 时给出清晰引导（不再暴露原始 Named Pipe `ENOENT` 报错）、`--token` 登录后刷新持久生效、远程 SSH 断连即时清理缓存并弹错误横幅，以及 **53 项后端单测 + 12 套 Playwright E2E 回归测试**。

---

## 🚀 核心功能

### 💬 面向 6 大 Coding Agent 的原生移动聊天
- 直接读取本地结构化对话记录：**Claude Code**（`~/.claude/projects`）、**Codex CLI**（`~/.codex/sessions`，支持按 `cwd` 自动匹配）、**Copilot CLI**（`~/.copilot/session-state/*/events.jsonl`）、**Gemini CLI**（`~/.gemini/tmp/*/chats/`）、**Pi**（`~/.pi/agent/sessions/`）、**OpenCode**（`~/.local/share/opencode/opencode.db`），**绝不干扰你桌面端终端的滚动位置**。
- **统一报错告警**：把 API 报错、模型下线、会话失败及终端实时错误渲染为醒目且去重的红色告警卡片。
- **完整 CommonMark + GFM Markdown**：**40+ 语言代码高亮**、GitHub 风格 **Diff** 卡片、`[!NOTE]` / `[!TIP]` / `[!WARNING]` 提示框（保留行内粗体/代码格式）、任务复选框、对齐表格与 `$$` **KaTeX** 数学公式。
- 可折叠的 **Thought Process（思考过程）** 与 **Tool Call（工具调用）** 胶囊（`Read`、`Bash`、`Edit`、MCP 工具），支持一键复制。
- **品牌化欢迎页**：新建 Agent 会话秒出 4 个快捷开场 Prompt，不再闪现杂乱的 PowerShell / ASCII 启动屏。

### 🎛️ `/` 命令、`$ Skills` 与交互式选项弹窗
- **实时联想提示**：输入 `/` 列出当前 Agent 专属斜杠命令，输入 `$` 联想本地已安装 Skills（自动忽略 `$50` 等金额），在 iOS 软键盘弹起时自动适配弹窗高度不被顶栏遮挡。
- **原生可点菜单卡片**：将终端里的 TUI 交互菜单（`/model`、`/help`、`AskUserQuestion` 单选/多选、工具权限审批）自动转换为触屏友好的卡片，支持一步跳选、分页滚动、推理力度滑块、`This session` 与 `Esc` 关闭，退出菜单后自动回到聊天视图。

<p align="center">
  <img src="docs/screenshots/mobile-slash-hints.png" width="248" alt="手机端 / 斜杠命令与 $ Skills 自动补全列表" />
  <img src="docs/screenshots/mobile-model-picker.png" width="248" alt="手机端可点选 /model 交互卡片与推理力度滑块" />
</p>

### 🗂️ 专为同时管理 10+ 并发会话设计
- **Attention inbox（收件箱）**：点击搜索旁的托盘图标，查看所有机器上等待输入的会话（含已归档会话）。打开时可能连接远程机器，前台每 10 秒刷新并标明不可用的机器。点会话直接跳转，选中 **Show all sessions** 也可为运行中的会话设置稍后提醒。
- **Snooze（稍后提醒）**：在本设备暂停提醒 15 分钟、1 小时或至明早 9 点。可在通知设置中按设备时区设置每日 **Quiet hours（免打扰时段）**。测试推送不受影响。桥接服务持续运行时会重新检查暂缓的 Web Push，仅在状态仍有效且应用不在前台时推送。
- **Timeline（时间线）**：展示桥接服务启动后每台机器最近 100 次观测到的状态变化。**Usage（用量）** 按 Agent 和工作目录汇总本浏览器访问过的最多 200 个会话所报告的 Token 和美元费用。缺失或截断的记录会影响统计，不能作为账单。
- **草稿恢复**：刷新同一标签页后可恢复未发送的文本，不含附件。Agent 聊天中可通过 **Prompt templates** 保存和插入模板。支持语音识别的浏览器可点麦克风听写，浏览器可能会将音频发送到语音服务商。插入和听写均不会自动发送。
- **书签**：点击结构化聊天消息旁的书签，再从书签列表跳回。模板、书签 ID 及用量摘要保存在本浏览器，不跨设备同步。请勿在共享设备保存敏感提示词。
- **默认按最近消息排序（Recent-First）**：依据每个会话**最后一条真实消息时间**置顶排序，附带相对时间（`1m ago`、`2h ago`），并固定提供 `Recent` / `Grouped` 一键切换。
- **双层筛选**：顶部 **Workspace 工作区标签**（带实时 `blocked` / `working` 状态红黄点）+ 鲜明状态筛选（`All`、`Needs Input`、`Active`、`Done`、`Archived`）。
- **长按 / 右键快捷操作单**：
  - **归档 / 恢复（Archive / Restore）**：只隐藏不杀终端，附带 4 秒撤销 Toast；若已归档的 Agent 变为 `blocked` 等你审批会自动恢复提醒。若归档时已处于 `blocked`，即使桥接服务重启也会保持归档，直到服务检测到它退出并再次进入 `blocked`。
  - **重命名（Rename）**：直接调用 Herdr 原生 `tab.rename` / `pane.rename` 实时同步。
  - **桌面聚焦（Focus on Desktop）** 与 **二次确认关闭**。

### ⌨️ 三视图无缝切换 + 真正好用的移动端输入法
- **Chat** — 手机端默认的清爽阅读与审批视图。
- **Term** — 实时单窗格 ANSI 终端，支持手机端 `A-/A+` 字号调节与 `Fit` / `Wide` 横向滚动。
- **TUI** — 基于 `/ws/pty` 的真实 ConPTY / PTY 终端，可直连 `herdr` 原生 TUI 或远程 `Shell`（`ttyd` 风格）。
- **移动输入法优先**：触屏点击终端自动聚焦 16px 原生输入框（禁止 iOS Safari 自动放大，完整支持中文拼音/联想输入），提供 **`Cmd`（整行发送）** 与 **`Live`（实时按键 + 退格）** 双模式，轻松操作 `vim` 或 `sudo`。

### 🖼️ 双向图片支持
- 自动识别并内嵌渲染 **Copilot CLI / Agent 生成的图片与图表**，点击全屏缩放预览（支持本地路径、HTTPS 链接以及 iTerm2 OSC 1337 / Kitty 终端内联图）。
- 点 **`+`** 或直接粘贴，把 **iPhone 截图直接发给 Agent**。

### 🖥️ 多机 SSH 切换 + 自愈持久化 DevTunnel
- 自动发现已配置的 Herdr SSH 远端机器（`herdr machine list --json`），通过本地持久化 SSH Socket 转发，一键在 **`Local`** 与远程 **`gpu-box`** 之间切换。
- 将持久 DevTunnel ID 与端口保存在 `~/.herdr-web/tunnel.json`（每次重启沿用同一个固定 HTTPS URL），内置 **2 分钟心跳看门狗**，电脑休眠或断网导致 `hostConnections === 0` 时自动重连恢复。

### 🔔 免费 iOS 16.4+ 锁屏推送通知
- 内置 **VAPID Web Push**，自由开关 **`Agent 需要审批（blocked）`** 与 **`任务完成（done）`** 触发器，支持一键发送测试通知。
- **智能前台免打扰**：App 正在屏幕上打开时不打扰，锁屏或切后台时立刻推送。
- **点击直达会话**：轻点锁屏通知直接深链打开对应的 `machine` + `session`。

---

## ⚡ 快速上手

### 环境准备
- **[Node.js 20+](https://nodejs.org/)**
- **[Herdr TUI](https://herdr.dev/tui/)** *（注意：是 TUI 命令行版，不是 Desktop 桌面版）* —— 如果未安装，运行 `npx herdr-mobile@latest` 时会自动提供 **`[Y/n]` 一键安装**（Windows 使用 `irm https://herdr.dev/install.ps1 | iex`，macOS/Linux 使用 `curl -fsSL https://herdr.dev/install.sh | sh`）。
- **无需手动配置隧道**：首次带 `--tunnel` 启动时，`herdr-mobile` 会**自动下载**微软官方 `devtunnel` CLI 到 `~/.herdr-web/bin/` 并引导完成一次性微软或 GitHub 账号登录。*（如本机 `PATH` 已有 `devtunnel`，会直接复用。）*

### 1. 启动 Herdr TUI 并运行 `herdr-mobile`

> [!TIP]
> 请先在一个终端里运行 `herdr` 启动 Herdr TUI，再在另一个终端启动 `herdr-mobile`（若先启了 `herdr-mobile`，后启 `herdr` 也会自动连上，无需重启）。建议使用 `@latest` 避免 `npx` 命中旧版本缓存。

```bash
# 终端 1：启动 Herdr TUI
herdr

# 终端 2：一键启动 herdr-mobile + 微软私有持久 DevTunnel
npx herdr-mobile@latest --tunnel

# 或者全局安装
npm install -g herdr-mobile
herdr-mobile --tunnel
```

如果只需要本机/局域网访问（不开公网隧道）：

```bash
npx herdr-mobile@latest
# 访问 http://127.0.0.1:7681
```

### 2. 用 iPhone 打开
1. 用 iPhone 相机扫描终端里的二维码（首次用你自己的微软或 GitHub 账号登录一次即可）。
2. 在 Safari 里点 **分享 → 添加到主屏幕**，即可获得全屏原生 iOS PWA 体验。

---

## 📱 iPhone PWA 与锁屏推送

1. 从 **iPhone 主屏幕图标**打开 **Herdr**（iOS 16.4+ 要求添加到主屏幕才能开启 Web Push）。
2. 点顶栏的 **铃铛图标**（或会话内右上角 `...` → **Notifications**）。
3. 开启 **Push Notifications**、允许系统通知权限、勾选触发条件（`blocked` / `done`），点 **Send Test Notification** 即可实测锁屏推送。

---

## 🔒 安全与隐私

> [!NOTE]
> **默认完全本地优先。** 你的代码、对话记录和终端流绝不经过任何第三方应用服务器。

- **默认严格私有**：`--tunnel` 创建的是**私有**微软 DevTunnel（`Access control: {}`），除你本人登录的账号外，任何人扫码都会直接返回 `401 Unauthorized`。请勿在未配置 `--token` 时使用 `--public`。
- **默认仅监听回环地址**：本地服务默认只绑定 `127.0.0.1:7681`，除非显式指定 `--host 0.0.0.0`。
- **可选双重口令锁**：传入 `--token <secret>`（或环境变量 `HERDR_WEB_TOKEN`），在 DevTunnel 认证之上再叠加一层 Bearer / `HttpOnly` Cookie 密码门禁。

---

## ⚙️ CLI 参数

```bash
herdr-mobile [options]
```

| 参数 | 默认值 | 说明 |
|---|---|---|
| `--tunnel` | `false` | 启动持久化私有微软 DevTunnel 并打印二维码 |
| `--port`, `-p <port>` | `7681` | HTTP & WebSocket 监听端口（支持 `PORT` 环境变量） |
| `--host <host>` | `127.0.0.1` | 绑定地址（支持 `HOST` 环境变量） |
| `--token <secret>` | *（无）* | 可选 Bearer / `HttpOnly` Cookie 访问口令（`HERDR_WEB_TOKEN`） |
| `--tunnel-id <id>` | *（自动）* | 固定使用指定的 DevTunnel ID（`HERDR_TUNNEL_ID`） |
| `--public` | `false` | 允许匿名访问 DevTunnel（强烈建议搭配 `--token` 使用） |
| `--session <name>` | *（默认）* | 连接指定名称的 Herdr 会话（`HERDR_SESSION`） |
| `--socket <path>` | *（自动）* | 手动覆盖 Herdr Socket / Windows Named Pipe 路径 |
| `--version`, `-v` | — | 查看当前版本号 |

<details>
<summary><strong>🛠️ 从源码运行与二次开发</strong></summary>

```bash
git clone https://github.com/ASLONGAS/herdr-mobile.git
cd herdr-mobile
npm install
npm run build
npm run start:tunnel
```

| 命令 | 说明 |
|---|---|
| `npm run start:tunnel` | 启动生产服务（`:7681`）+ 持久化私有 DevTunnel |
| `npm start` | 仅启动本地生产服务（`http://127.0.0.1:7681`） |
| `npm run tunnel` | 在独立终端单独保活持久 DevTunnel，方便服务热重启 |
| `npm run dev` | 热重载开发模式（`:7681` API/WS + `:5173` Vite 前端） |
| `npm test` | 运行后端单测/集成测试（53 项）+ 前端 TypeScript 类型检查 |
| `npm run test:e2e` | 运行 12 套隔离 Playwright E2E 回归测试（覆盖 `390×844`、`320×568` 手机与 `1280×800` 桌面） |

**本地持久化状态目录**（全部存在本机 `~/.herdr-web/`）：
- `tunnel.json` — 持久化 DevTunnel ID 与已就绪端口
- `push.json` — 自动生成的 VAPID 密钥与各设备推送偏好
- `archived.json` — 按机器保存的已归档会话 ID 及其中已处于 `blocked` 状态的会话 ID

</details>

---

## 📄 开源协议

[MIT](LICENSE) © [ASLONGAS](https://github.com/ASLONGAS)

如果 `herdr-mobile` 帮你省下了来回跑回工位的步数，欢迎在 GitHub 点一颗 ⭐ Star！
