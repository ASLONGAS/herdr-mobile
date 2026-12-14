# herdr-mobile

Mobile-first PWA & web terminal for **[Herdr](https://herdr.dev/)** — brings a **Claude Mobile / Codex Mobile** experience to your local coding agents from iPhone, iPad, or any browser over a persistent Microsoft DevTunnel.

<p align="center">
  <img src="docs/screenshots/mobile-home.png" width="240" alt="Mobile Home Feed" />
  <img src="docs/screenshots/mobile-chat.png" width="240" alt="Mobile Chat with Inline Images" />
  <img src="docs/screenshots/mobile-new-session.png" width="240" alt="Mobile New Session Sheet" />
</p>

<p align="center">
  <img src="docs/screenshots/desktop.png" width="760" alt="Desktop Master-Detail View" />
</p>

## Highlights
- **Claude & Codex Mobile Chat** — reads local Claude/Codex JSONL transcripts directly (user bubbles, Markdown, code copy cards, collapsible tool calls) without scrolling your PC terminal
- **Inline Image Rendering & Upload** — renders Copilot CLI / agent-generated images inline with a tap-to-zoom lightbox, and lets you upload phone screenshots directly into prompts
- **3 View Modes** — **Chat** (mobile default), **Term** (live single-pane ANSI with `Fit`/`Wide` scroll), and **TUI** (real ConPTY `herdr` TUI & `Shell` with native mobile command bar)
- **1-Tap Session Launcher** — create tabs/workspaces and launch Claude Code, Codex CLI, Copilot CLI, or Shell in any repo folder from your phone
- **Multi-Machine SSH Support** — automatically discovers saved Herdr SSH machines (e.g. `Local` + remote GPU/Linux servers) with a 1-tap switcher powered by persistent SSH socket forwarding
- **iOS Lock-Screen Push Notifications (Opt-In)** — built-in VAPID Web Push for iOS 16.4+ Home Screen PWAs & desktop browsers with user-controlled toggles for `blocked` (needs approval) and `done` (task finished) alerts, plus tap-to-open deep linking
- **Persistent DevTunnel + iPhone PWA** — saves your tunnel ID in `~/.herdr-web/tunnel.json` so your HTTPS URL and iPhone Home Screen shortcut stay the same across restarts

## Install & Run

**Prerequisites:** [Node.js 20+](https://nodejs.org/), [Herdr](https://herdr.dev/) running locally, and [Microsoft Dev Tunnels CLI](https://learn.microsoft.com/en-us/azure/developer/dev-tunnels/get-started) (`devtunnel user login`).

```bash
# Run instantly with npx
npx herdr-mobile --tunnel

# Or install globally
npm install -g herdr-mobile
herdr-mobile --tunnel
```

Scan the printed QR code on your iPhone → Safari Share → **Add to Home Screen**.

### From Source (Development)

```bash
git clone https://github.com/ASLONGAS/herdr-mobile.git
cd herdr-mobile
npm install
npm run build
npm run start:tunnel
```

## Commands

| Command | Description |
|---|---|
| `npm run start:tunnel` | Start server (`:7681`) + persistent private HTTPS DevTunnel + QR code |
| `npm start` | Start local server only (`http://127.0.0.1:7681`) |
| `npm run tunnel` | Keep the persistent DevTunnel running in its own terminal during restarts |
| `npm run dev` | Hot-reload dev mode (`:7681` API/WS + `:5173` Vite UI) |
| `npm test` | Run server unit/integration tests + frontend typecheck |

## CLI Options

```bash
herdr-mobile --port 7681 --tunnel [--tunnel-id <id>] [--public] [--token <secret>] [--session <name>]
```
