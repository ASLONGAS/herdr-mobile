<div align="center">
  <img src="web/public/icon.svg" width="76" height="76" alt="herdr-mobile icon" />
  <h1>herdr-mobile</h1>
  <p><strong>Claude Mobile &amp; Codex Mobile for your local coding agents.</strong></p>
  <p>
    Control <strong>Claude Code</strong>, <strong>Codex CLI</strong>, <strong>Copilot CLI</strong>, <strong>Gemini CLI</strong>, <strong>Pi</strong>, <strong>OpenCode</strong>, and local/remote <strong>Shells</strong> from your iPhone, iPad, or any browser — powered by <a href="https://herdr.dev/tui/">Herdr TUI</a> and a private, persistent Microsoft DevTunnel.
  </p>

  <p>
    <a href="https://www.npmjs.com/package/herdr-mobile"><img src="https://img.shields.io/npm/v/herdr-mobile?color=10b981&label=npm" alt="npm version" /></a>
    <a href="https://www.npmjs.com/package/herdr-mobile"><img src="https://img.shields.io/npm/dm/herdr-mobile?color=8b5cf6" alt="npm downloads" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white" alt="Node 20+" />
    <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-52525b" alt="Platforms" />
  </p>

  <p>
    <a href="https://aslongas.github.io/herdr-mobile/"><strong>Website</strong></a> ·
    <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
  </p>

  <p>
    <a href="#-quick-start">Quick Start</a> ·
    <a href="#-features">Features</a> ·
    <a href="#-why-herdr-mobile">Why herdr-mobile?</a> ·
    <a href="#-iphone-pwa--push-notifications">iPhone PWA &amp; Push</a> ·
    <a href="#-security--privacy">Security</a> ·
    <a href="#%EF%B8%8F-cli-options">CLI</a>
  </p>
</div>

```bash
npx herdr-mobile@latest --tunnel
```

<p align="center">
  <img src="docs/screenshots/mobile-home.png" width="248" alt="Mobile Home Feed with Multi-Machine Switcher, Workspace Tabs, and Recent Ranking" />
  <img src="docs/screenshots/mobile-chat.png" width="248" alt="Mobile Chat with Diff Highlighting, Callouts, Collapsible Tools, and Inline Charts" />
  <img src="docs/screenshots/mobile-new-session.png" width="248" alt="Mobile 1-Tap Session Launcher" />
</p>

<p align="center">
  <img src="docs/screenshots/desktop.png" width="768" alt="Desktop Master-Detail Cockpit" />
</p>

---

## ✨ Why `herdr-mobile`?

You kick off 5 coding agents across your Windows workstation and remote Linux GPU box, step away for coffee, and one blocks waiting for `Approve` — or finishes and needs your next instruction. Reading a 120-column raw TUI over mobile SSH is painful, and official cloud apps lock you into a single vendor.

**`herdr-mobile` gives you a native mobile chat & terminal cockpit for every local agent you already run — with zero VPS, zero third-party relay, and zero cloud lock-in.**

| Capability | **herdr-mobile** | Official Cloud Mobile Apps | Raw SSH / `ttyd` |
|---|:---:|:---:|:---:|
| **Multi-Agent Unified** (Claude + Codex + Copilot + Gemini + Pi + OpenCode + Shell) | ✅ | ❌ Single vendor | ⚠️ Raw TUI only |
| **Structured Mobile Chat** (Markdown, Diffs, Collapsible Tools, Error Cards) | ✅ | ✅ | ❌ |
| **Clickable `/model`, `/help` & Approval Option Dialogs** | ✅ | ⚠️ Partial | ❌ |
| **Chat + ANSI Term + Real PTY TUI** in one app | ✅ | ❌ Chat only | ❌ Terminal only |
| **First-Class Windows** (Named Pipe + ConPTY) & macOS/Linux | ✅ | ☁️ Cloud only | ⚠️ Needs SSH/tmux |
| **Local + Remote SSH Machines** (`Local` ↔ `gpu-box`) | ✅ 1-tap | ❌ | ✅ |
| **Free iOS Lock-Screen Push** (no Apple Dev fee) | ✅ VAPID PWA | ✅ Native App | ❌ |
| **Zero-Config Private HTTPS Tunnel** | ✅ DevTunnel | ☁️ Cloud | ❌ Needs Tailscale/VPS |

---

## 🆕 Highlights in v0.4.x

- **Interactive Option Dialogs & `/model` Cards**: tap to pick models, toggle effort (`←`/`→`), scroll long model lists, or answer Claude Code `AskUserQuestion` and tool-approval prompts (`Bash command`, `Do you want to proceed?`) natively — with automatic dismiss when menus exit and strict guards against false triggers on normal chat prose.
- **`/` Command & `$` Skill Autocomplete**: full-width 2-row mobile composer with instant `/` slash-command and `$` skill discovery across `~/.claude`, `~/.codex`, `~/.agents`, and project folders, sized cleanly under the iOS keyboard.
- **6 Built-In Agent Adapters + Unified Error Surfacing**: structured transcripts and live `ErrorAlertCard` banners for API, deprecated-model, session, and turn failures across **Claude Code**, **Codex CLI**, **Copilot CLI**, **Gemini CLI**, **Pi**, and **OpenCode**.
- **Zero-Prerequisite Setup & Fast Persistent Tunnels**: automatic official Microsoft `devtunnel` CLI download + sign-in guidance, 1-tap `[Y/n]` **Herdr TUI** onboarding, zero-preflight persisted-port DevTunnel restarts, and slow-network timeout resilience.
- **v0.4.x Polish & Hardening**: persistent `--token` cookie sessions across page reloads, immediate remote SSH disconnect error banners, pinned `Recent`/`Grouped` toggle on mobile & desktop sidebar, sticky `New Session` Launch CTA, actionable startup guidance when Herdr TUI isn't running yet, and **53 unit tests + 12 Playwright E2E suites**.

---

## 🚀 Features

### 💬 Native Mobile Chat for 6 Coding Agents
- Reads local structured transcripts directly across **Claude Code** (`~/.claude/projects`), **Codex CLI** (`~/.codex/sessions` with `cwd` auto-matching), **Copilot CLI** (`~/.copilot/session-state/*/events.jsonl`), **Gemini CLI** (`~/.gemini/tmp/*/chats/`), **Pi** (`~/.pi/agent/sessions/`), and **OpenCode** (`~/.local/share/opencode/opencode.db`) with **zero synthetic scrolling** on your desktop terminal.
- **Unified Error Alerts**: surfaces API, deprecated-model, session, turn, and live terminal errors as distinct, deduplicated red alert cards across all 6 agents.
- Full **CommonMark + GFM Markdown**: **40+ language syntax highlighting**, GitHub-style **Diff** cards, `[!NOTE]` / `[!TIP]` / `[!WARNING]` callouts (preserving inline formatting), task checkboxes, aligned tables, `$$` **KaTeX** math, and ```` ```mermaid ```` **diagrams** (loaded only when a chat shows one, with the code a tap away and a full-screen view).
- Collapsible **Thought Process** & **Tool Call** pills (`Read`, `Bash`, `Edit`, MCP tools) with 1-tap copy.
- **Branded Welcome Canvas** for newly created agents with 4 one-tap starter prompts — no raw shell/ASCII startup clutter.

### 🎛️ `/` Commands, `$` Skills & Interactive Option Dialogs
- **Live Autocomplete Hints**: type `/` for agent-specific slash commands or `$` for installed skills (ignoring currency like `$50`), with keyboard-aware floating height on iOS.
- **Native Clickable Menus**: turns TUI pickers (`/model`, `/help`, `AskUserQuestion`, and permission approvals) into touch-friendly cards with multi-step option tapping, pagination, effort sliders, `This session`, and `Esc` close — automatically dismissing once the TUI returns to chat.

<p align="center">
  <img src="docs/screenshots/mobile-slash-hints.png" width="248" alt="Mobile Slash Commands and Skills Autocomplete Picker" />
  <img src="docs/screenshots/mobile-model-picker.png" width="248" alt="Mobile Clickable /model Interactive Command Card with Effort Slider" />
</p>

### 🗂️ Built for Managing 10+ Concurrent Sessions
- **Attention inbox** (tray icon beside Search): check all configured machines for blocked agents, including archived ones. Opening the inbox can connect to remote machines. It refreshes every 10 seconds while visible; unavailable machines are marked separately. Tap a session to open it, or enable **Show all sessions** to snooze a working agent too.
- **Snooze** on this device for 15 minutes, 1 hour or until 9 AM tomorrow. Set daily **Quiet hours** under Notifications in your device’s time zone. These settings mute automatic alerts, not test pushes. The running bridge rechecks deferred Web Push updates and only sends them if still relevant and the app isn't in front.
- **Timeline** shows the last 100 status changes observed per machine since bridge startup. **Usage** groups reported token counts and USD costs by agent and working folder for up to 200 visited sessions in this browser. Missing or truncated records can make totals incomplete; these are not billing estimates.
- **Draft recovery** restores unsent text after a reload in the same tab, not attachments. In agent chat, save a draft under **Prompt templates** and tap a template to insert it. Tap the microphone in supported browsers to dictate; the browser may send audio to its speech provider. Neither action sends the prompt automatically.
- **Bookmarks**: tap the bookmark beside a structured chat message, then open the bookmark list to jump back. Templates, bookmark IDs and usage summaries are stored in this browser, not synced between devices. Avoid saving sensitive prompts on shared devices.
- **Recent-First Ranking** (default) sorted by each session's **last real message**, with relative timestamps (`1m ago`, `2h ago`) and a 1-tap `Recent` / `Grouped` toggle.
- **Two-Tier Filtering**: prominent **Workspace tabs** (with live `blocked` / `working` status dots) + vivid status filters (`All`, `Needs Input`, `Active`, `Done`, `Archived`).
- **Long-Press Action Sheet** (mobile long-press / desktop right-click or `...`):
  - **Archive / Restore** — declutters your feed without killing the terminal, with a 4s **Undo** toast and **automatic restore** if an archived agent becomes `blocked`. If you archive an already blocked agent, it stays archived across bridge restarts until the bridge sees it leave and re-enter `blocked`.
  - **Rename** — calls Herdr's native `tab.rename` / `pane.rename` live.
  - **Focus on Desktop** & **2-Tap Confirmed Close**.

### ⌨️ 3 Seamless View Modes + Real Mobile IME Support
- **Chat** — clean mobile reading & approval experience (default on phones).
- **Term** — live single-pane ANSI output with mobile `A-/A+` and `Fit` / `Wide` horizontal scroll.
- **TUI** — opens the session you're on by itself (`herdr terminal session control`, works on Windows too; swipe to scroll). While it's open, herdr sizes that pane for your phone and gives it back when you leave, lock the screen, or go quiet. The whole `herdr` TUI and a new `Shell` are one tap away, over `/ws/pty`.
- **Mobile IME First**: tapping the terminal on touch devices focuses a native 16px composer (no iOS Safari zoom, full CJK Pinyin / predictive IME support) with **`Cmd` (line)** and **`Live` (real-time keystrokes + Backspace)** modes for interactive CLIs like `vim` or `sudo`.

### 🖼️ Bidirectional Images & Local Video Review
- Automatically detects and renders **agent-generated images, charts, and local videos** (`.mp4`, `.m4v`, `.mov`, `.webm`, `.ogv`, streamed with HTTP `Range` support for iOS Safari scrubbing) inline with a full-screen lightbox (supports local paths, HTTPS URLs, and iTerm2 OSC 1337 / Kitty inline images).
- Tap **`+`** or paste directly into the composer to **upload iPhone screenshots** into your agent's prompt.

### 🖥️ Multi-Machine SSH + Self-Healing DevTunnel
- Automatically discovers saved Herdr SSH machines (`herdr machine list --json`) and bridges them via persistent localhost SSH socket forwarding — switch between **`Local`** and remote **`gpu-box`** in 1 tap.
- Saves your persistent DevTunnel ID in `~/.herdr-web/tunnel.json` (same HTTPS URL across restarts) and runs an automatic **2-minute keepalive watchdog** that detects sleep/network disconnects (`hostConnections === 0`) and reconnects automatically.

### 🔔 Opt-In iOS 16.4+ Lock-Screen Push Notifications
- Built-in **VAPID Web Push** with user-controlled toggles for **`Agent needs input (blocked)`** and **`Task finishes (done)`**, plus a 1-tap **Send Test Notification** button.
- **Smart Foreground Suppression**: never spams your phone while the app is open on screen; notifies immediately when locked or backgrounded.
- **Tap-to-Open Deep Linking**: tapping a lock-screen alert opens the exact `machine` + `session`.

---

## ⚡ Quick Start

### Prerequisites
- **[Node.js 20+](https://nodejs.org/)**
- **[Herdr TUI](https://herdr.dev/tui/)** *(TUI / CLI edition, not the Desktop app)* — if missing, `npx herdr-mobile` offers a **1-tap `[Y/n]` install** using the official TUI script (`irm https://herdr.dev/install.ps1 | iex` on Windows, `curl -fsSL https://herdr.dev/install.sh | sh` on macOS/Linux).
- **Zero tunnel setup required**: on your first `--tunnel` run, `herdr-mobile` **automatically downloads** the official Microsoft Dev Tunnels CLI to `~/.herdr-web/bin/` (Windows, macOS, Linux) and walks you through a one-time Microsoft or GitHub sign-in if needed. *(If `devtunnel` is already in your `PATH`, it uses yours automatically.)*

### 1. Start Herdr TUI & launch `herdr-mobile`

Make sure **[Herdr TUI](https://herdr.dev/tui/)** is running in one terminal (`herdr`), then start `herdr-mobile` in another:

```bash
# Terminal 1: start Herdr TUI
herdr

# Terminal 2: launch herdr-mobile with a persistent private DevTunnel
npx herdr-mobile@latest --tunnel

# Or install globally
npm install -g herdr-mobile
herdr-mobile --tunnel
```

Prefer local-only access without a tunnel?

```bash
npx herdr-mobile
# Opens at http://127.0.0.1:7681
```

### 2. Open on your iPhone
1. Scan the terminal QR code with your iPhone camera (sign in once with your Microsoft or GitHub account).
2. In Safari, tap **Share → Add to Home Screen** to install as a full-screen iOS PWA.

---

## 📱 iPhone PWA & Push Notifications

1. Open **Herdr** from your **Home Screen icon** (required by iOS 16.4+ for Web Push).
2. Tap the **Bell icon** in the top bar (or `...` → **Notifications** inside any session).
3. Turn on **Push Notifications**, allow iOS permissions, pick your triggers (`blocked` / `done`), and hit **Send Test Notification**.

---

## 🔒 Security & Privacy

> [!NOTE]
> **Local-first by default.** Your code, transcripts, and terminal streams never pass through any third-party app server.

- **Private by default**: `--tunnel` creates a **private** Microsoft DevTunnel (`Access control: {}`) that returns `401 Unauthorized` to anyone not authenticated as your account.
- **Loopback binding**: the local server binds strictly to `127.0.0.1:7681` unless you explicitly set `--host 0.0.0.0`.
- **Other websites are refused** (since v0.4.10): a browser lets any page reach `127.0.0.1`, so the server only takes API and WebSocket calls from its own pages. It checks `Host` and `Origin` (a page on this computer must use herdr-mobile's own port), requires `Sec-Fetch-Site: same-origin`, only takes JSON posts, and can't be framed. The tunnel passes the real `Origin` through (`--origin-header unchanged`), so pages on other people's `*.devtunnels.ms` tunnels are refused too. Behind your own reverse proxy, add its host name with `--allow-host`.
- **Token when others could connect**: with `--host 0.0.0.0` (LAN), `--public` (anonymous tunnel) or `--allow-host` (proxy), a token is always required. If you don't pass `--token`, one is created in `~/.herdr-web/token`, readable only by you, and printed once. Without a token, herdr-mobile won't host an anonymous tunnel or one whose access list lets others in. You can still add `--token <secret>` (or `HERDR_WEB_TOKEN`) as a second lock anywhere.
---

## ⚙️ CLI Options

```bash
herdr-mobile [options]
```

| Flag | Default | Description |
|---|---|---|
| `--tunnel` | `false` | Start persistent private Microsoft DevTunnel + print QR code |
| `--port`, `-p <port>` | `7681` | HTTP & WebSocket port (`PORT` env var) |
| `--host <host>` | `127.0.0.1` | Bind host (`HOST` env var) |
| `--token <secret>` | *(none; auto with `--public` or a LAN `--host`)* | Bearer / `HttpOnly` cookie access token (`HERDR_WEB_TOKEN`) |
| `--allow-host <host>` | — | Also accept this host name, e.g. your reverse proxy's; comma-separated (`HERDR_WEB_ALLOWED_HOSTS`) |
| `--tunnel-id <id>` | *(auto)* | Pin a specific DevTunnel ID (`HERDR_TUNNEL_ID`) |
| `--public` | `false` | Allow anonymous DevTunnel access (a token is then required) |
| `--session <name>` | *(default)* | Target a specific named Herdr session (`HERDR_SESSION`) |
| `--socket <path>` | *(auto)* | Override Herdr socket / Windows Named Pipe path |
| `--version`, `-v` | — | Print installed version |

<details>
<summary><strong>🛠️ From Source &amp; Development</strong></summary>

```bash
git clone https://github.com/ASLONGAS/herdr-mobile.git
cd herdr-mobile
npm install
npm run build
npm run start:tunnel
```

| Script | Description |
|---|---|
| `npm run start:tunnel` | Start production server (`:7681`) + persistent private DevTunnel |
| `npm start` | Start local production server (`http://127.0.0.1:7681`) |
| `npm run tunnel` | Keep the persistent DevTunnel alive in a separate terminal during restarts |
| `npm run dev` | Hot-reload dev mode (`:7681` API/WS + `:5173` Vite UI) |
| `npm test` | Run server unit/integration test suite (53 tests) + frontend TypeScript check |
| `npm run test:e2e` | Run 12 isolated Playwright E2E regression suites across mobile (`390×844`, `320×568`) & desktop (`1280×800`) |

**Persisted local state** (stored locally in `~/.herdr-web/`):
- `tunnel.json` — persistent DevTunnel ID
- `push.json` — generated VAPID keys & per-device push preferences
- `archived.json` — per-machine archived pane IDs and which were already blocked

</details>

---

## 📄 License

[MIT](LICENSE) © [ASLONGAS](https://github.com/ASLONGAS)

If `herdr-mobile` saves you trips back to your desk, consider giving the repo a ⭐ on GitHub!
