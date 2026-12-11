import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import { AuthManager } from './auth.js';
import { HerdrClient, HerdrRpcError } from './herdr-client.js';
import {
  ImageUploadError,
  MAX_SERVE_IMAGE_BYTES,
  checkExistingImages,
  extractInlineTerminalImages,
  getImageMimeType,
  resolveImagePath,
  saveUploadedImage,
  type InlineTerminalImage,
} from './image-utils.js';
import { PtyManager } from './pty-manager.js';
import {
  readPaneTranscript,
  type ChatTranscript,
  type TranscriptReaderOptions,
} from './transcript-reader.js';
import { TunnelManager, stripAnsi } from './tunnel-manager.js';
import type {
  HerdrPane,
  HerdrSnapshot,
  IHerdrClient,
  PaneReadFormat,
  PaneReadSource,
  TunnelStatus,
} from './types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

const VALID_READ_SOURCES = new Set<PaneReadSource>([
  'visible',
  'recent',
  'recent_unwrapped',
  'detection',
]);
const VALID_READ_FORMATS = new Set<PaneReadFormat>(['text', 'ansi']);

export interface AppServerOptions {
  host?: string;
  port?: number;
  token?: string;
  socketPath?: string;
  session?: string;
  tunnelId?: string;
  herdrClient?: IHerdrClient;
  ptyManager?: PtyManager;
  tunnelManager?: TunnelManager;
  staticDir?: string;
  autoConnectHerdr?: boolean;
  pollFastMs?: number;
  pollIdleMs?: number;
  previewRefreshMs?: number;
  transcriptReaderOptions?: TranscriptReaderOptions;
  agentStartDelayMs?: number;
}

export interface AppServerInstance {
  server: http.Server;
  wssHerdr: WebSocketServer;
  wssPty: WebSocketServer;
  herdrClient: IHerdrClient;
  ptyManager: PtyManager;
  tunnelManager: TunnelManager;
  authManager: AuthManager;
  start(): Promise<{ host: string; port: number }>;
  close(): Promise<void>;
  getPort(): number;
}

interface PanePollState {
  paneId: string;
  subscribers: Set<WebSocket>;
  ansiLines: number;
  cleanLines: number;
  lastHash: string | null;
  lastAnsi: string;
  lastClean: string;
  lastInlineImages: InlineTerminalImage[];
  lastChat: ChatTranscript | null;
  revision: number;
  lastTs: number;
  unchangedCount: number;
  timer: NodeJS.Timeout | null;
  polling: boolean;
  nudgeRequested: boolean;
  disposed: boolean;
}

interface HerdrClientSocketMeta {
  subscribedPaneId: string | null;
  lines?: number;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.end(payload);
}

function sendWsJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

async function readJsonBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          resolve(parsed as Record<string, unknown>);
        } else {
          reject(new Error('Expected JSON object body'));
        }
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

const PREVIEW_CHROME_RE =
  /^(?:[▸►>]+\s*)?(?:bypass permissions|accept edits|plan mode|shift\+tab to cycle|\[OMC#|ctx:\[|branch:|esc to interrupt|[❯›>]\s*$|\|\s*$)/i;

function extractPreviewLine(text: string): string {
  const cleaned = stripAnsi(text).replace(/\r/g, '');
  const lines = cleaned.split('\n');
  let fallback = '';

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
      .replace(/[\x00-\x1f\x7f]/g, ' ')
      .replace(/[│┃║]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!line) continue;
    // Skip lines made exclusively of box-drawing/punctuation dividers
    if (/^[\s─━│┃┌┐└┘├┤┬┴┼═║╔╗╚╝╠╣╦╩╬\-_=~.*•·|]+$/.test(line)) {
      continue;
    }
    if (!fallback) fallback = line;
    // Skip Claude/Codex/OMC bottom footer chrome so card previews show real work
    if (PREVIEW_CHROME_RE.test(line) || line.includes('shift+tab to cycle') || line.includes('ctx:[')) {
      continue;
    }
    return line.length > 140 ? line.slice(0, 139) + '…' : line;
  }

  return fallback.length > 140 ? fallback.slice(0, 139) + '…' : fallback;
}

function isAgentPromptFallbackError(err: unknown): boolean {
  if (err instanceof HerdrRpcError) {
    const code = err.code.toLowerCase();
    const msg = err.message.toLowerCase();
    if (
      code.includes('agent_not_found') ||
      code.includes('no_agent') ||
      code.includes('not_an_agent') ||
      code.includes('agent_blocked') ||
      code.includes('unsupported') ||
      msg.includes('no agent') ||
      msg.includes('agent not found') ||
      msg.includes('not an agent') ||
      msg.includes('blocked')
    ) {
      return true;
    }
  } else if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    if (
      msg.includes('agent_not_found') ||
      msg.includes('no_agent') ||
      msg.includes('no agent') ||
      msg.includes('agent_blocked')
    ) {
      return true;
    }
  }
  return false;
}

function hashPaneOutput(ansi: string, clean: string, chat?: ChatTranscript | null): string {
  const hash = crypto.createHash('sha1').update(ansi).update('\0').update(clean);
  if (chat) {
    hash
      .update('\0')
      .update(chat.sessionId)
      .update(':')
      .update(String(chat.updatedAt))
      .update(':')
      .update(String(chat.messages.length));
  }
  return hash.digest('hex');
}

interface FolderEntry {
  path: string;
  name: string;
  active: boolean;
}

function normalizePathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function collectFolders(snapshot: HerdrSnapshot | null): Promise<FolderEntry[]> {
  const seen = new Set<string>();
  const activeFolders: FolderEntry[] = [];
  const parentDirs = new Map<string, string>();

  if (snapshot) {
    for (const pane of snapshot.panes) {
      const rawCwd = typeof pane.cwd === 'string' ? pane.cwd.trim() : '';
      if (!rawCwd) continue;
      const resolved = path.resolve(rawCwd);
      const key = normalizePathKey(resolved);
      if (seen.has(key)) continue;
      seen.add(key);
      activeFolders.push({
        path: resolved,
        name: path.basename(resolved) || resolved,
        active: true,
      });

      const parent = path.dirname(resolved);
      if (parent && parent !== resolved) {
        const parentKey = normalizePathKey(parent);
        if (!parentDirs.has(parentKey)) {
          parentDirs.set(parentKey, parent);
        }
      }
    }
  }

  const siblingFolders: FolderEntry[] = [];
  for (const parentDir of parentDirs.values()) {
    try {
      const entries = await fs.promises.readdir(parentDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const lowerName = entry.name.toLowerCase();
        if (
          entry.name.startsWith('.') ||
          entry.name.startsWith('$') ||
          lowerName === 'node_modules' ||
          lowerName === 'system volume information' ||
          lowerName === 'recovery' ||
          lowerName === 'perflogs' ||
          lowerName === 'config.msi'
        ) {
          continue;
        }
        const childPath = path.join(parentDir, entry.name);
        const key = normalizePathKey(childPath);
        if (seen.has(key)) continue;
        seen.add(key);
        siblingFolders.push({
          path: childPath,
          name: entry.name,
          active: false,
        });
      }
    } catch {
      // Ignore unreadable parent directory
    }
  }

  activeFolders.sort((a, b) => a.name.localeCompare(b.name));
  siblingFolders.sort((a, b) => a.name.localeCompare(b.name));

  return [...activeFolders, ...siblingFolders].slice(0, 24);
}

export function createAppServer(options: AppServerOptions = {}): AppServerInstance {
  const host = options.host ?? '127.0.0.1';
  const configuredPort = options.port ?? 7681;
  let boundPort = configuredPort;

  const authManager = new AuthManager(options.token);
  const herdrClient: IHerdrClient =
    options.herdrClient ??
    new HerdrClient({
      socketPath: options.socketPath,
      session: options.session,
    });
  const ptyManager = options.ptyManager ?? new PtyManager({ session: options.session });
  const tunnelManager =
    options.tunnelManager ??
    new TunnelManager({
      port: configuredPort,
      localUrl: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${configuredPort}`,
      tunnelId: options.tunnelId,
    });

  const staticDir = options.staticDir ?? path.resolve(__dirname, '../../web/dist');
  const autoConnectHerdr = options.autoConnectHerdr ?? true;
  const pollFastMs = options.pollFastMs ?? 180;
  const pollIdleMs = options.pollIdleMs ?? 600;
  const previewRefreshMs = options.previewRefreshMs ?? 2500;
  const transcriptReaderOptions = options.transcriptReaderOptions;
  const agentStartDelayMs = options.agentStartDelayMs ?? 600;

  let cachedSnapshot: HerdrSnapshot | null = null;
  let cachedPreviews: Record<string, string> = {};
  let lastPreviewRefreshAt = 0;
  let previewRefreshPromise: Promise<Record<string, string>> | null = null;
  let snapshotDebounceTimer: NodeJS.Timeout | null = null;
  let periodicPreviewTimer: NodeJS.Timeout | null = null;
  let fallbackSnapshotTimer: NodeJS.Timeout | null = null;
  let wsHeartbeatTimer: NodeJS.Timeout | null = null;

  const wssHerdr = new WebSocketServer({ noServer: true });
  const wssPty = new WebSocketServer({ noServer: true });
  const herdrSockets = new Map<WebSocket, HerdrClientSocketMeta>();
  const panePollers = new Map<string, PanePollState>();

  function broadcastHerdr(payload: unknown): void {
    const serialized = JSON.stringify(payload);
    for (const ws of herdrSockets.keys()) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(serialized);
      }
    }
  }

  function broadcastStatus(): void {
    const tunnelStatus = tunnelManager.getStatus();
    broadcastHerdr({
      type: 'status',
      herdrConnected: herdrClient.isConnected(),
      tunnelUrl: tunnelStatus.url,
    });
  }

  async function refreshPreviews(
    snapshot: HerdrSnapshot | null,
    force = false,
  ): Promise<Record<string, string>> {
    if (!snapshot || snapshot.panes.length === 0) {
      cachedPreviews = {};
      return cachedPreviews;
    }

    const now = Date.now();
    if (!force && now - lastPreviewRefreshAt < previewRefreshMs && Object.keys(cachedPreviews).length > 0) {
      return cachedPreviews;
    }

    if (previewRefreshPromise) {
      return previewRefreshPromise;
    }

    previewRefreshPromise = (async () => {
      const nextPreviews: Record<string, string> = {};
      const panes = snapshot.panes;
      const concurrency = 6;
      let cursor = 0;

      const worker = async () => {
        while (cursor < panes.length) {
          const idx = cursor++;
          const pane = panes[idx];
          const paneId = pane.pane_id ?? pane.id;
          if (!paneId) continue;
          try {
            const chatTranscript = await readPaneTranscript(pane, transcriptReaderOptions);
            if (chatTranscript && chatTranscript.lastPreview) {
              nextPreviews[paneId] = chatTranscript.lastPreview;
              continue;
            }
            // Use 'visible' (never 'recent' with lines) so background preview
            // refreshes never trigger Herdr's alternate-screen synthetic scrolling.
            const text = await herdrClient.readPane(paneId, {
              source: 'visible',
              format: 'text',
              strip_ansi: true,
            });
            nextPreviews[paneId] = extractPreviewLine(text);
          } catch {
            if (cachedPreviews[paneId] !== undefined) {
              nextPreviews[paneId] = cachedPreviews[paneId];
            } else {
              nextPreviews[paneId] = '';
            }
          }
        }
      };

      const workers = Array.from({ length: Math.min(concurrency, panes.length) }, () => worker());
      await Promise.all(workers);

      cachedPreviews = nextPreviews;
      lastPreviewRefreshAt = Date.now();
      return cachedPreviews;
    })().finally(() => {
      previewRefreshPromise = null;
    });

    return previewRefreshPromise;
  }

  async function fetchSnapshotAndPreviews(forcePreviews = false): Promise<{
    snapshot: HerdrSnapshot | null;
    previews: Record<string, string>;
  }> {
    try {
      const snap = await herdrClient.getSnapshot();
      cachedSnapshot = snap;
      const previews = await refreshPreviews(snap, forcePreviews);
      return { snapshot: snap, previews };
    } catch {
      return { snapshot: cachedSnapshot, previews: cachedPreviews };
    }
  }

  async function broadcastSnapshot(forcePreviews = false): Promise<void> {
    const { snapshot, previews } = await fetchSnapshotAndPreviews(forcePreviews);
    broadcastHerdr({
      type: 'snapshot',
      snapshot,
      previews,
      connected: herdrClient.isConnected(),
    });
  }

  function scheduleSnapshotBroadcast(): void {
    if (snapshotDebounceTimer) return;
    snapshotDebounceTimer = setTimeout(() => {
      snapshotDebounceTimer = null;
      void broadcastSnapshot(false);
    }, 50);
  }

  function isPaneActiveAgent(paneId: string): boolean {
    if (!cachedSnapshot) return false;
    const agent = cachedSnapshot.agents.find((a) => a.pane_id === paneId);
    const pane = cachedSnapshot.panes.find((p) => (p.pane_id ?? p.id) === paneId);
    const status = (agent?.agent_status ?? agent?.status ?? pane?.agent_status)?.toLowerCase();
    if (!status) return false;
    return status === 'working' || status === 'running' || status === 'thinking' || status === 'busy';
  }

  async function sendPanePrompt(
    paneId: string,
    text: string,
    useAgentPrompt?: boolean,
  ): Promise<{ method: 'agent.prompt' | 'pane.send_text' }> {
    const fallbackSend = async (): Promise<{ method: 'pane.send_text' }> => {
      if (typeof herdrClient.sendInput === 'function') {
        await herdrClient.sendInput(paneId, { text, keys: ['enter'] });
      } else {
        await herdrClient.sendText(paneId, text);
        await herdrClient.sendKeys(paneId, ['enter']);
      }
      return { method: 'pane.send_text' };
    };

    if (useAgentPrompt === false) {
      return fallbackSend();
    }

    if (useAgentPrompt === true) {
      await herdrClient.promptAgent(paneId, text);
      return { method: 'agent.prompt' };
    }

    // Automatic mode: check if pane has a recognized agent whose status !== 'blocked'
    if (!cachedSnapshot) {
      try {
        cachedSnapshot = await herdrClient.getSnapshot();
      } catch {
        // Proceed without cached snapshot
      }
    }

    const agent = cachedSnapshot?.agents.find((a) => a.pane_id === paneId);
    const pane = cachedSnapshot?.panes.find((p) => (p.pane_id ?? p.id) === paneId);
    const agentStatus = (agent?.agent_status ?? agent?.status ?? pane?.agent_status)?.toLowerCase();
    const hasAgent =
      Boolean(agent) ||
      Boolean(pane?.agent) ||
      (typeof pane?.agent_status === 'string' &&
        pane.agent_status.length > 0 &&
        pane.agent_status.toLowerCase() !== 'unknown');
    const canUseAgentPrompt = hasAgent && agentStatus !== 'blocked';

    if (!canUseAgentPrompt) {
      return fallbackSend();
    }

    try {
      await herdrClient.promptAgent(paneId, text);
      return { method: 'agent.prompt' };
    } catch (err) {
      if (isAgentPromptFallbackError(err)) {
        return fallbackSend();
      }
      throw err;
    }
  }

  function recomputePollerLines(state: PanePollState): void {
    let maxAnsi = 180;
    let maxClean = 240;
    for (const ws of state.subscribers) {
      const meta = herdrSockets.get(ws);
      if (meta?.lines && Number.isFinite(meta.lines) && meta.lines > 0) {
        const clamped = Math.max(20, Math.min(2000, Math.floor(meta.lines)));
        maxAnsi = Math.max(maxAnsi, clamped);
        maxClean = Math.max(maxClean, Math.min(2000, Math.max(clamped, Math.round((clamped * 4) / 3))));
      }
    }
    state.ansiLines = maxAnsi;
    state.cleanLines = maxClean;
  }

  function scheduleNextPanePoll(state: PanePollState, delayMs: number): void {
    if (state.disposed || state.subscribers.size === 0) return;
    if (state.timer) {
      clearTimeout(state.timer);
    }
    state.timer = setTimeout(() => {
      state.timer = null;
      void runPanePoll(state);
    }, delayMs);
  }

  function findPaneInSnapshot(paneId: string): HerdrPane | undefined {
    return cachedSnapshot?.panes.find((p) => (p.pane_id ?? p.id) === paneId);
  }

  async function runPanePoll(state: PanePollState, initialTarget?: WebSocket): Promise<void> {
    if (state.disposed || state.subscribers.size === 0) return;
    if (state.polling) {
      state.nudgeRequested = true;
      return;
    }

    state.polling = true;
    state.nudgeRequested = false;

    let changed = false;
    try {
      const pane = findPaneInSnapshot(state.paneId);
      // Always use source: 'visible' (without lines) during polling so Herdr reads
      // strictly from the in-memory viewport and NEVER synthetically scrolls the
      // user's live PC alternate-screen pane up and down. Full Claude/Codex chat
      // history is read directly from local JSONL transcripts via readPaneTranscript.
      const [ansi, clean, chat] = await Promise.all([
        herdrClient.readPane(state.paneId, {
          source: 'visible',
          format: 'ansi',
          strip_ansi: false,
        }),
        herdrClient.readPane(state.paneId, {
          source: 'visible',
          format: 'text',
          strip_ansi: true,
        }),
        readPaneTranscript(pane, transcriptReaderOptions),
      ]);

      if (state.disposed) return;

      const hash = hashPaneOutput(ansi, clean, chat);
      const now = Date.now();

      if (hash !== state.lastHash) {
        changed = true;
        const inlineImages = extractInlineTerminalImages(ansi);
        state.lastHash = hash;
        state.lastAnsi = ansi;
        state.lastClean = clean;
        state.lastInlineImages = inlineImages;
        state.lastChat = chat;
        state.revision += 1;
        state.lastTs = now;
        state.unchangedCount = 0;

        // Also keep 1-line preview in sync with latest transcript or clean read
        cachedPreviews[state.paneId] = chat?.lastPreview || extractPreviewLine(clean);

        const msg = JSON.stringify({
          type: 'pane_output',
          paneId: state.paneId,
          ansi,
          clean,
          inlineImages,
          chat,
          revision: state.revision,
          ts: state.lastTs,
        });
        for (const ws of state.subscribers) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(msg);
          }
        }
      } else {
        state.unchangedCount += 1;
        if (initialTarget && state.subscribers.has(initialTarget)) {
          sendWsJson(initialTarget, {
            type: 'pane_output',
            paneId: state.paneId,
            ansi: state.lastAnsi,
            clean: state.lastClean,
            inlineImages: state.lastInlineImages,
            chat: state.lastChat,
            revision: state.revision,
            ts: state.lastTs || now,
          });
        }
      }
    } catch {
      state.unchangedCount += 1;
    } finally {
      state.polling = false;
    }

    if (state.disposed || state.subscribers.size === 0) return;

    if (state.nudgeRequested) {
      scheduleNextPanePoll(state, 40);
      return;
    }

    const active = changed || isPaneActiveAgent(state.paneId);
    const delay = active
      ? pollFastMs
      : Math.min(pollIdleMs, pollFastMs + state.unchangedCount * Math.round((pollIdleMs - pollFastMs) / 4));
    scheduleNextPanePoll(state, Math.max(20, delay));
  }

  function subscribeSocketToPane(ws: WebSocket, paneId: string | null, lines?: number): void {
    const meta = herdrSockets.get(ws);
    if (!meta) return;

    const prevPaneId = meta.subscribedPaneId;
    if (prevPaneId && prevPaneId !== paneId) {
      unsubscribeSocketFromPane(ws, prevPaneId);
    }

    meta.subscribedPaneId = paneId;
    meta.lines = lines;

    if (!paneId) return;

    let state = panePollers.get(paneId);
    if (!state) {
      state = {
        paneId,
        subscribers: new Set(),
        ansiLines: 180,
        cleanLines: 240,
        lastHash: null,
        lastAnsi: '',
        lastClean: '',
        lastInlineImages: [],
        lastChat: null,
        revision: 0,
        lastTs: 0,
        unchangedCount: 0,
        timer: null,
        polling: false,
        nudgeRequested: false,
        disposed: false,
      };
      panePollers.set(paneId, state);
    }

    state.subscribers.add(ws);
    recomputePollerLines(state);

    if (state.lastHash !== null) {
      // Immediately send cached output to the newly subscribed client
      sendWsJson(ws, {
        type: 'pane_output',
        paneId: state.paneId,
        ansi: state.lastAnsi,
        clean: state.lastClean,
        inlineImages: state.lastInlineImages,
        chat: state.lastChat,
        revision: state.revision,
        ts: state.lastTs,
      });
      nudgePanePoller(paneId);
    } else {
      void runPanePoll(state, ws);
    }
  }

  function unsubscribeSocketFromPane(ws: WebSocket, paneId: string): void {
    const state = panePollers.get(paneId);
    if (!state) return;
    state.subscribers.delete(ws);
    if (state.subscribers.size === 0) {
      state.disposed = true;
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      panePollers.delete(paneId);
    } else {
      recomputePollerLines(state);
    }
  }

  function nudgePanePoller(paneId: string): void {
    const state = panePollers.get(paneId);
    if (!state || state.disposed || state.subscribers.size === 0) return;
    state.unchangedCount = 0;
    if (state.polling) {
      state.nudgeRequested = true;
      return;
    }
    scheduleNextPanePoll(state, 35);
  }

  // Subscribe to Herdr client events
  const onHerdrEvent = () => {
    scheduleSnapshotBroadcast();
  };
  const onHerdrConnected = () => {
    broadcastStatus();
    scheduleSnapshotBroadcast();
  };
  const onHerdrDisconnected = () => {
    broadcastStatus();
  };

  herdrClient.on('event', onHerdrEvent);
  herdrClient.on('connected', onHerdrConnected);
  herdrClient.on('disconnected', onHerdrDisconnected);

  // Subscribe to Tunnel status updates
  const onTunnelStatus = (_status: TunnelStatus) => {
    broadcastStatus();
  };
  tunnelManager.on('status', onTunnelStatus);

  // /ws/herdr connection handler
  wssHerdr.on('connection', (ws: WebSocket) => {
    herdrSockets.set(ws, { subscribedPaneId: null });

    void (async () => {
      const { snapshot, previews } = cachedSnapshot
        ? { snapshot: cachedSnapshot, previews: cachedPreviews }
        : await fetchSnapshotAndPreviews(false);
      sendWsJson(ws, {
        type: 'snapshot',
        snapshot,
        previews,
        connected: herdrClient.isConnected(),
      });
      sendWsJson(ws, {
        type: 'status',
        herdrConnected: herdrClient.isConnected(),
        tunnelUrl: tunnelManager.getStatus().url,
      });
    })();

    ws.on('message', (raw: RawData) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      } catch {
        sendWsJson(ws, { type: 'error', message: 'Invalid JSON message' });
        return;
      }

      const type = msg.type;
      if (type === 'subscribe_pane') {
        const paneId = typeof msg.paneId === 'string' && msg.paneId.length > 0 ? msg.paneId : null;
        const lines = typeof msg.lines === 'number' ? msg.lines : undefined;
        subscribeSocketToPane(ws, paneId, lines);
        return;
      }

      if (type === 'refresh_snapshot') {
        void (async () => {
          const { snapshot, previews } = await fetchSnapshotAndPreviews(true);
          sendWsJson(ws, {
            type: 'snapshot',
            snapshot,
            previews,
            connected: herdrClient.isConnected(),
          });
        })();
        return;
      }

      if (type === 'pane_keys') {
        const paneId = typeof msg.paneId === 'string' ? msg.paneId : '';
        const keys = Array.isArray(msg.keys)
          ? msg.keys.filter((k): k is string => typeof k === 'string')
          : [];
        if (!paneId || keys.length === 0) {
          sendWsJson(ws, { type: 'error', message: 'pane_keys requires paneId and keys[]' });
          return;
        }
        void herdrClient
          .sendKeys(paneId, keys)
          .then(() => {
            nudgePanePoller(paneId);
          })
          .catch((err) => {
            sendWsJson(ws, {
              type: 'error',
              message: err instanceof Error ? err.message : String(err),
            });
          });
        return;
      }

      if (type === 'pane_text') {
        const paneId = typeof msg.paneId === 'string' ? msg.paneId : '';
        const text = typeof msg.text === 'string' ? msg.text : '';
        if (!paneId) {
          sendWsJson(ws, { type: 'error', message: 'pane_text requires paneId' });
          return;
        }
        void herdrClient
          .sendText(paneId, text)
          .then(() => {
            nudgePanePoller(paneId);
          })
          .catch((err) => {
            sendWsJson(ws, {
              type: 'error',
              message: err instanceof Error ? err.message : String(err),
            });
          });
        return;
      }

      if (type === 'pane_prompt') {
        const paneId = typeof msg.paneId === 'string' ? msg.paneId : '';
        const text = typeof msg.text === 'string' ? msg.text : '';
        const useAgentPrompt =
          typeof msg.useAgentPrompt === 'boolean' ? msg.useAgentPrompt : undefined;
        if (!paneId) {
          sendWsJson(ws, { type: 'error', message: 'pane_prompt requires paneId' });
          return;
        }
        void sendPanePrompt(paneId, text, useAgentPrompt)
          .then(({ method }) => {
            nudgePanePoller(paneId);
            sendWsJson(ws, { type: 'prompt_ack', paneId, ok: true, method });
          })
          .catch((err) => {
            sendWsJson(ws, {
              type: 'error',
              message: err instanceof Error ? err.message : String(err),
            });
          });
        return;
      }
    });

    ws.on('close', () => {
      const meta = herdrSockets.get(ws);
      if (meta?.subscribedPaneId) {
        unsubscribeSocketFromPane(ws, meta.subscribedPaneId);
      }
      herdrSockets.delete(ws);
    });
  });

  // /ws/pty connection handler
  wssPty.on('connection', (ws: WebSocket, req: IncomingMessage) => {
    const parsedUrl = new URL(req.url ?? '/ws/pty', 'http://localhost');
    const cmdParam = parsedUrl.searchParams.get('cmd');
    const cmd: 'herdr' | 'shell' | 'attach' =
      cmdParam === 'shell' ? 'shell' : cmdParam === 'attach' ? 'attach' : 'herdr';
    const paneId = parsedUrl.searchParams.get('paneId') ?? undefined;
    const cols = Number.parseInt(parsedUrl.searchParams.get('cols') ?? '80', 10);
    const rows = Number.parseInt(parsedUrl.searchParams.get('rows') ?? '24', 10);

    if (!ptyManager.isAvailable()) {
      sendWsJson(ws, { type: 'error', message: 'PTY backend is not available on this host' });
      ws.close(1011, 'PTY unavailable');
      return;
    }

    let session;
    try {
      session = ptyManager.spawn({
        cmd,
        paneId,
        cols: Number.isFinite(cols) ? cols : 80,
        rows: Number.isFinite(rows) ? rows : 24,
      });
    } catch (err) {
      sendWsJson(ws, {
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
      ws.close(1011, 'PTY spawn failed');
      return;
    }

    sendWsJson(ws, {
      type: 'ready',
      pid: session.pid,
      command: session.command,
    });

    session.onData((data) => {
      sendWsJson(ws, { type: 'output', data });
    });

    session.onExit((exitCode) => {
      sendWsJson(ws, { type: 'exit', exitCode });
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(1000, 'PTY exited');
      }
    });

    ws.on('message', (raw: RawData) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.type === 'input' && typeof msg.data === 'string') {
        session.write(msg.data);
      } else if (
        msg.type === 'resize' &&
        typeof msg.cols === 'number' &&
        typeof msg.rows === 'number'
      ) {
        session.resize(msg.cols, msg.rows);
      }
    });

    const cleanup = () => {
      session.kill();
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });

  function serveStaticFile(req: IncomingMessage, res: ServerResponse, pathname: string): void {
    const resolvedRoot = path.resolve(staticDir);
    let relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    try {
      relPath = decodeURIComponent(relPath);
    } catch {
      res.statusCode = 400;
      res.end('Bad Request');
      return;
    }

    let targetPath = path.resolve(resolvedRoot, relPath);
    if (!targetPath.startsWith(resolvedRoot + path.sep) && targetPath !== resolvedRoot) {
      res.statusCode = 403;
      res.end('Forbidden');
      return;
    }

    const sendFile = (filePath: string) => {
      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
      res.statusCode = 200;
      res.setHeader('Content-Type', contentType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (ext === '.html') {
        res.setHeader('Cache-Control', 'no-cache');
      } else if (pathname.startsWith('/assets/')) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(filePath);
      stream.on('error', () => {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end('Internal Server Error');
        }
      });
      stream.pipe(res);
    };

    try {
      if (fs.existsSync(targetPath) && fs.statSync(targetPath).isFile()) {
        sendFile(targetPath);
        return;
      }
    } catch {
      // Fall through to SPA fallback
    }

    // SPA fallback to index.html for non-API / non-WS GET requests
    const indexPath = path.join(resolvedRoot, 'index.html');
    if (fs.existsSync(indexPath) && fs.statSync(indexPath).isFile()) {
      sendFile(indexPath);
      return;
    }

    sendJson(res, 404, { error: 'Not Found' });
  }

  async function handleApiRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const pathname = url.pathname;

    // Public endpoints: /api/health and /api/auth/login
    if (method === 'GET' && pathname === '/api/health') {
      let herdrConnected = herdrClient.isConnected();
      let { version, protocol } = herdrClient.getVersionInfo();
      if (!herdrConnected || version === null) {
        try {
          const pingRes = await herdrClient.ping();
          herdrConnected = pingRes.ok;
          if (pingRes.version !== undefined) version = pingRes.version;
          if (pingRes.protocol !== undefined) protocol = pingRes.protocol;
        } catch {
          herdrConnected = herdrClient.isConnected();
        }
      }
      sendJson(res, 200, {
        ok: true,
        herdrConnected,
        version,
        protocol,
        ptyAvailable: ptyManager.isAvailable(),
        authRequired: authManager.isAuthRequired(),
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : 'Invalid body' });
        return;
      }
      const token = typeof body.token === 'string' ? body.token : '';
      if (!authManager.verifyToken(token)) {
        sendJson(res, 401, { error: 'Invalid token' });
        return;
      }
      if (authManager.isAuthRequired()) {
        authManager.setAuthCookie(res, token);
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    // Auth check for all remaining /api/* routes
    if (!authManager.isRequestAuthorized(req)) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    try {
      if (method === 'GET' && pathname === '/api/snapshot') {
        const snapshot = await herdrClient.getSnapshot();
        cachedSnapshot = snapshot;
        const previews = await refreshPreviews(snapshot, false);
        sendJson(res, 200, { snapshot, previews });
        return;
      }

      if (method === 'GET' && pathname === '/api/image') {
        const rawPath = url.searchParams.get('path') ?? '';
        const cwd = url.searchParams.get('cwd') ?? undefined;
        if (!rawPath.trim()) {
          sendJson(res, 400, { error: 'path query parameter is required' });
          return;
        }
        const resolved = resolveImagePath(rawPath, cwd);
        if (!resolved) {
          sendJson(res, 403, { error: 'Unsupported or invalid image path' });
          return;
        }
        let stat: fs.Stats;
        try {
          stat = await fs.promises.stat(resolved);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'ENOENT' || code === 'ENOTDIR') {
            sendJson(res, 404, { error: 'Image not found' });
            return;
          }
          sendJson(res, 403, { error: 'Unable to access image path' });
          return;
        }
        if (!stat.isFile()) {
          sendJson(res, 403, { error: 'Path is not a regular file' });
          return;
        }
        if (stat.size > MAX_SERVE_IMAGE_BYTES) {
          sendJson(res, 413, { error: 'Image exceeds maximum allowed size (25MB)' });
          return;
        }
        const mimeType = getImageMimeType(resolved);
        if (!mimeType) {
          sendJson(res, 403, { error: 'Unsupported image extension' });
          return;
        }
        const data = await fs.promises.readFile(resolved);
        res.statusCode = 200;
        res.setHeader('Content-Type', mimeType);
        res.setHeader('Content-Length', String(data.length));
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'private, max-age=15');
        if (path.extname(resolved).toLowerCase() === '.svg') {
          res.setHeader(
            'Content-Security-Policy',
            "default-src 'none'; style-src 'unsafe-inline'; sandbox",
          );
        }
        res.end(data);
        return;
      }

      if (method === 'POST' && pathname === '/api/images/check') {
        const body = await readJsonBody(req);
        if (!Array.isArray(body.candidates)) {
          sendJson(res, 400, { error: 'candidates (string[]) is required' });
          return;
        }
        const candidates = body.candidates.filter((c): c is string => typeof c === 'string');
        const cwd = typeof body.cwd === 'string' ? body.cwd : undefined;
        const existing = await checkExistingImages(candidates, cwd);
        sendJson(res, 200, { existing });
        return;
      }

      if (method === 'POST' && pathname === '/api/upload') {
        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req, 20 * 1024 * 1024);
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Invalid body';
          const status = message.toLowerCase().includes('too large') ? 413 : 400;
          sendJson(res, status, { error: message });
          return;
        }
        const name = typeof body.name === 'string' ? body.name : 'image';
        const dataUrl = typeof body.dataUrl === 'string' ? body.dataUrl : '';
        if (!dataUrl) {
          sendJson(res, 400, { error: 'dataUrl (string) is required' });
          return;
        }
        const saved = await saveUploadedImage(name, dataUrl);
        sendJson(res, 200, { ok: true, ...saved });
        return;
      }

      if (method === 'GET' && pathname === '/api/tunnel') {
        sendJson(res, 200, tunnelManager.getStatus());
        return;
      }

      if (method === 'POST' && pathname === '/api/tunnel/start') {
        const body = await readJsonBody(req);
        const anonymous = body.anonymous === true;
        const status = await tunnelManager.start(anonymous);
        sendJson(res, 200, status);
        return;
      }

      if (method === 'POST' && pathname === '/api/tunnel/stop') {
        const status = await tunnelManager.stop();
        sendJson(res, 200, status);
        return;
      }

      if (method === 'GET' && pathname === '/api/folders') {
        let snap = cachedSnapshot;
        if (!snap) {
          try {
            snap = await herdrClient.getSnapshot();
            cachedSnapshot = snap;
          } catch {
            snap = null;
          }
        }
        const folders = await collectFolders(snap);
        sendJson(res, 200, { folders });
        return;
      }

      if (method === 'POST' && pathname === '/api/session/create') {
        const body = await readJsonBody(req);
        const rawMode = typeof body.mode === 'string' ? body.mode : 'tab';
        const mode: 'tab' | 'workspace' | 'split' =
          rawMode === 'workspace' || rawMode === 'split' ? rawMode : 'tab';
        const workspaceIdInput = typeof body.workspaceId === 'string' && body.workspaceId.trim()
          ? body.workspaceId.trim()
          : undefined;
        const targetPaneId = typeof body.targetPaneId === 'string' && body.targetPaneId.trim()
          ? body.targetPaneId.trim()
          : undefined;
        const direction: 'right' | 'down' = body.direction === 'down' ? 'down' : 'right';
        const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : undefined;
        const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim() : undefined;
        const rawAgentKind = typeof body.agentKind === 'string' ? body.agentKind.trim().toLowerCase() : '';
        const agentKind: 'claude' | 'codex' | 'copilot' | 'shell' | undefined =
          rawAgentKind === 'claude' ||
          rawAgentKind === 'codex' ||
          rawAgentKind === 'copilot' ||
          rawAgentKind === 'shell'
            ? rawAgentKind
            : undefined;
        const args = Array.isArray(body.args)
          ? body.args.filter((a): a is string => typeof a === 'string')
          : undefined;

        if (mode === 'split' && !targetPaneId) {
          sendJson(res, 400, { error: 'targetPaneId is required when mode is split' });
          return;
        }

        let workspaceId: string | null = workspaceIdInput ?? null;
        let tabId: string | null = null;
        let paneId: string | null = null;

        if (mode === 'workspace') {
          const result = await herdrClient.createWorkspace({
            cwd,
            label,
            focus: true,
          });
          workspaceId = result.workspaceId;
          tabId = result.tabId;
          paneId = result.paneId;
        } else if (mode === 'split') {
          const result = await herdrClient.splitPane(targetPaneId!, {
            direction,
            cwd,
            focus: true,
          });
          paneId = result.paneId;
        } else {
          const tabLabel = label || (agentKind && agentKind !== 'shell' ? agentKind : undefined);
          const result = await herdrClient.createTab({
            workspace_id: workspaceIdInput,
            cwd,
            label: tabLabel,
            focus: true,
          });
          tabId = result.tabId;
          paneId = result.paneId;
        }

        let agentStarted = false;
        if (
          paneId &&
          (agentKind === 'claude' || agentKind === 'codex' || agentKind === 'copilot')
        ) {
          const uniqueName = `${agentKind}-${Date.now().toString(36).slice(-5)}`;
          if (agentStartDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, agentStartDelayMs));
          }
          try {
            await herdrClient.startAgent({
              pane_id: paneId,
              kind: agentKind,
              name: uniqueName,
              args,
            });
            agentStarted = true;
          } catch {
            try {
              const commandLine = [agentKind, ...(args ?? [])].join(' ');
              await herdrClient.sendText(paneId, commandLine);
              await herdrClient.sendKeys(paneId, ['enter']);
              agentStarted = true;
            } catch {
              agentStarted = false;
            }
          }
          nudgePanePoller(paneId);
        }

        await broadcastSnapshot(false);
        sendJson(res, 200, {
          ok: true,
          workspaceId,
          tabId,
          paneId,
          agentStarted,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/tab/create') {
        const body = await readJsonBody(req);
        const result = await herdrClient.createTab({
          workspace_id: typeof body.workspaceId === 'string' ? body.workspaceId : undefined,
          cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
          label: typeof body.label === 'string' ? body.label : undefined,
          focus: typeof body.focus === 'boolean' ? body.focus : undefined,
        });
        scheduleSnapshotBroadcast();
        sendJson(res, 200, { ok: true, tabId: result.tabId, paneId: result.paneId });
        return;
      }

      if (method === 'POST' && pathname === '/api/workspace/create') {
        const body = await readJsonBody(req);
        const result = await herdrClient.createWorkspace({
          cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
          label: typeof body.label === 'string' ? body.label : undefined,
          focus: typeof body.focus === 'boolean' ? body.focus : undefined,
        });
        scheduleSnapshotBroadcast();
        sendJson(res, 200, {
          ok: true,
          workspaceId: result.workspaceId,
          tabId: result.tabId,
          paneId: result.paneId,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/agent/start') {
        const body = await readJsonBody(req);
        const paneId = typeof body.paneId === 'string' ? body.paneId : '';
        const kind = typeof body.kind === 'string' ? body.kind : '';
        if (!paneId || !kind) {
          sendJson(res, 400, { error: 'paneId and kind are required' });
          return;
        }
        const args = Array.isArray(body.args)
          ? body.args.filter((a): a is string => typeof a === 'string')
          : undefined;
        await herdrClient.startAgent({
          pane_id: paneId,
          kind,
          name: typeof body.name === 'string' && body.name.length > 0 ? body.name : kind,
          args,
        });
        scheduleSnapshotBroadcast();
        nudgePanePoller(paneId);
        sendJson(res, 200, { ok: true });
        return;
      }

      // /api/pane/:paneId/:action
      const paneMatch = /^\/api\/pane\/([^/]+)\/([^/]+)$/.exec(pathname);
      if (paneMatch) {
        const paneId = decodeURIComponent(paneMatch[1]);
        const action = paneMatch[2];

        if (method === 'GET' && action === 'messages') {
          let pane = findPaneInSnapshot(paneId);
          if (!pane) {
            try {
              cachedSnapshot = await herdrClient.getSnapshot();
              pane = findPaneInSnapshot(paneId);
            } catch {
              // Ignore snapshot refresh failure
            }
          }
          const chat = await readPaneTranscript(pane, transcriptReaderOptions);
          sendJson(res, 200, { chat });
          return;
        }

        if (method === 'GET' && action === 'read') {
          const sourceParam = (url.searchParams.get('source') ?? 'recent_unwrapped') as PaneReadSource;
          const formatParam = (url.searchParams.get('format') ?? 'text') as PaneReadFormat;
          const source: PaneReadSource = VALID_READ_SOURCES.has(sourceParam)
            ? sourceParam
            : 'recent_unwrapped';
          const format: PaneReadFormat = VALID_READ_FORMATS.has(formatParam) ? formatParam : 'text';
          const linesRaw = Number.parseInt(url.searchParams.get('lines') ?? '200', 10);
          const lines = Number.isFinite(linesRaw) && linesRaw > 0 ? Math.min(linesRaw, 5000) : 200;
          const stripParam = url.searchParams.get('strip_ansi');
          const strip_ansi =
            stripParam === 'true' ? true : stripParam === 'false' ? false : format !== 'ansi';

          const text = await herdrClient.readPane(paneId, {
            source,
            format,
            strip_ansi,
            lines,
          });
          sendJson(res, 200, { text, paneId, source, format });
          return;
        }

        if (method === 'POST' && action === 'prompt') {
          const body = await readJsonBody(req);
          if (typeof body.text !== 'string') {
            sendJson(res, 400, { error: 'text (string) is required' });
            return;
          }
          const useAgentPrompt =
            typeof body.useAgentPrompt === 'boolean' ? body.useAgentPrompt : undefined;
          const result = await sendPanePrompt(paneId, body.text, useAgentPrompt);
          nudgePanePoller(paneId);
          sendJson(res, 200, { ok: true, method: result.method });
          return;
        }

        if (method === 'POST' && action === 'keys') {
          const body = await readJsonBody(req);
          const keys = Array.isArray(body.keys)
            ? body.keys.filter((k): k is string => typeof k === 'string')
            : null;
          if (!keys || keys.length === 0) {
            sendJson(res, 400, { error: 'keys (non-empty string[]) is required' });
            return;
          }
          await herdrClient.sendKeys(paneId, keys);
          nudgePanePoller(paneId);
          sendJson(res, 200, { ok: true });
          return;
        }

        if (method === 'POST' && action === 'text') {
          const body = await readJsonBody(req);
          if (typeof body.text !== 'string') {
            sendJson(res, 400, { error: 'text (string) is required' });
            return;
          }
          await herdrClient.sendText(paneId, body.text);
          nudgePanePoller(paneId);
          sendJson(res, 200, { ok: true });
          return;
        }

        if (method === 'POST' && action === 'focus') {
          await herdrClient.focusPane(paneId);
          scheduleSnapshotBroadcast();
          sendJson(res, 200, { ok: true });
          return;
        }

        if (method === 'POST' && action === 'split') {
          const body = await readJsonBody(req);
          const direction = body.direction === 'down' ? 'down' : 'right';
          const result = await herdrClient.splitPane(paneId, {
            direction,
            cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
            focus: typeof body.focus === 'boolean' ? body.focus : undefined,
          });
          scheduleSnapshotBroadcast();
          sendJson(res, 200, { ok: true, paneId: result.paneId });
          return;
        }

        if (method === 'POST' && action === 'close') {
          await herdrClient.closePane(paneId);
          scheduleSnapshotBroadcast();
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      sendJson(res, 404, { error: 'API route not found' });
    } catch (err) {
      if (err instanceof ImageUploadError) {
        sendJson(res, err.statusCode, { error: err.message });
        return;
      }
      const statusCode = err instanceof HerdrRpcError ? 502 : 500;
      const code = err instanceof HerdrRpcError ? err.code : undefined;
      sendJson(res, statusCode, {
        error: err instanceof Error ? err.message : String(err),
        ...(code ? { code } : {}),
      });
    }
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const pathname = url.pathname;

    if (pathname.startsWith('/api/')) {
      void handleApiRequest(req, res, url);
      return;
    }

    if (pathname.startsWith('/ws/')) {
      sendJson(res, 426, { error: 'WebSocket upgrade required' });
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { error: 'Method Not Allowed' });
      return;
    }

    serveStaticFile(req, res, pathname);
  });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const pathname = url.pathname;

    if (!authManager.isRequestAuthorized(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (pathname === '/ws/herdr') {
      wssHerdr.handleUpgrade(req, socket, head, (ws) => {
        wssHerdr.emit('connection', ws, req);
      });
      return;
    }

    if (pathname === '/ws/pty') {
      wssPty.handleUpgrade(req, socket, head, (ws) => {
        wssPty.emit('connection', ws, req);
      });
      return;
    }

    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
  });

  async function start(): Promise<{ host: string; port: number }> {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          boundPort = addr.port;
          const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;
          tunnelManager.setPort(boundPort, `http://${displayHost}:${boundPort}`);
        }
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(configuredPort, host);
    });

    if (autoConnectHerdr) {
      herdrClient.startEventStream();
      void fetchSnapshotAndPreviews(false);
    }

    // Soft periodic preview refresh when clients are connected
    periodicPreviewTimer = setInterval(() => {
      if (herdrSockets.size === 0 || !cachedSnapshot) return;
      void refreshPreviews(cachedSnapshot, false).then((previews) => {
        broadcastHerdr({
          type: 'snapshot',
          snapshot: cachedSnapshot,
          previews,
          connected: herdrClient.isConnected(),
        });
      });
    }, Math.max(previewRefreshMs, 1000));
    periodicPreviewTimer.unref();

    // Fallback snapshot sync when Herdr event stream is down
    fallbackSnapshotTimer = setInterval(() => {
      if (herdrSockets.size === 0 || herdrClient.isConnected()) return;
      void fetchSnapshotAndPreviews(false).then(({ snapshot, previews }) => {
        if (snapshot) {
          broadcastHerdr({
            type: 'snapshot',
            snapshot,
            previews,
            connected: herdrClient.isConnected(),
          });
        }
      });
    }, 5000);
    fallbackSnapshotTimer.unref();

    // Keep WebSockets alive through DevTunnel / mobile NAT proxies
    wsHeartbeatTimer = setInterval(() => {
      for (const ws of wssHerdr.clients) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.ping();
        }
      }
      for (const ws of wssPty.clients) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.ping();
        }
      }
    }, 25_000);
    wsHeartbeatTimer.unref();

    return { host, port: boundPort };
  }

  async function close(): Promise<void> {
    if (snapshotDebounceTimer) {
      clearTimeout(snapshotDebounceTimer);
      snapshotDebounceTimer = null;
    }
    if (periodicPreviewTimer) {
      clearInterval(periodicPreviewTimer);
      periodicPreviewTimer = null;
    }
    if (fallbackSnapshotTimer) {
      clearInterval(fallbackSnapshotTimer);
      fallbackSnapshotTimer = null;
    }
    if (wsHeartbeatTimer) {
      clearInterval(wsHeartbeatTimer);
      wsHeartbeatTimer = null;
    }

    for (const state of panePollers.values()) {
      state.disposed = true;
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
    }
    panePollers.clear();

    herdrClient.off('event', onHerdrEvent);
    herdrClient.off('connected', onHerdrConnected);
    herdrClient.off('disconnected', onHerdrDisconnected);
    herdrClient.stopEventStream();

    tunnelManager.off('status', onTunnelStatus);
    await tunnelManager.stop();

    ptyManager.killAll();

    for (const ws of wssHerdr.clients) {
      ws.terminate();
    }
    for (const ws of wssPty.clients) {
      ws.terminate();
    }
    wssHerdr.close();
    wssPty.close();

    await new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
    });
  }

  return {
    server,
    wssHerdr,
    wssPty,
    herdrClient,
    ptyManager,
    tunnelManager,
    authManager,
    start,
    close,
    getPort: () => boundPort,
  };
}
