# AGENTS.md — Herdr Mobile Web

## Repo Layout

- `server/` — TypeScript HTTP + WebSocket bridge (`/api/*`, `/ws/herdr`, `/ws/pty`), JSONL transcript readers (`claude`, `codex`, `copilot`), dynamic agent discovery, archive/push/tunnel/multi-machine managers, and `node:test` unit tests (`server/src/server.test.ts`).
- `web/` — React + Vite + Tailwind + xterm.js mobile-first PWA (`web/src/`). Builds into `web/dist/` and is served by `server/dist/index.js`.
- `scripts/` — Dev runner (`dev.mjs`), tunnel helper (`tunnel.mjs`), and isolated Playwright E2E regression suite (`e2e.mjs`).
- `bin/` — CLI entry point (`herdr-mobile.mjs`).

## Privacy & Portability Hygiene

- Never commit personal usernames, corporate email domains, internal repository names, tokens/secrets, or user-specific cache/home paths.
- Tests and scripts must use isolated temporary directories (`os.tmpdir()`) and mock/noop push senders — never read or mutate `~/.herdr-web/` or send real push notifications.
- Keep tooling cross-platform across Windows, macOS, and Linux (resolve Playwright and Chromium portably without hardcoded user paths).

## Mandatory Verification Gate

Before finishing any change or opening a PR, run the full gate from the repository root and confirm every step passes with zero errors:

```bash
npm run build && npm test && npm run test:e2e
```

1. `npm run build` — compiles `web/dist` and `server/dist`.
2. `npm test` — runs all server unit tests (`tsx --test`) and frontend TypeScript typecheck (`tsc --noEmit`).
3. `npm run test:e2e` — runs all 10 isolated Playwright E2E suites (`scripts/e2e.mjs`) across mobile (`390x844`) and desktop (`1280x800`) viewports, asserting zero console errors, zero page errors, and zero horizontal overflow. (Requires `playwright` installed locally, globally, or in npx cache, plus bundled Chromium or system Chrome/Edge.)
