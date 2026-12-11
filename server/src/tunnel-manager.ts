import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import QRCode from 'qrcode';
import type { TunnelStatus } from './types.js';

const execFileAsync = promisify(execFile);

interface PersistedTunnelConfig {
  privateTunnelId?: string;
  anonymousTunnelId?: string;
}

function getDefaultConfigPath(): string {
  return path.join(os.homedir(), '.herdr-web', 'tunnel.json');
}

function loadPersistedConfig(configPath: string): PersistedTunnelConfig {
  try {
    if (!fs.existsSync(configPath)) return {};
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      return parsed as PersistedTunnelConfig;
    }
  } catch {
    // Ignore corrupt config
  }
  return {};
}

function savePersistedConfig(configPath: string, data: PersistedTunnelConfig): void {
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  } catch {
    // Non-fatal if config cannot be persisted
  }
}

async function runDevtunnelJson(args: string[]): Promise<Record<string, unknown> | null> {
  try {
    const { stdout } = await execFileAsync('devtunnel', args, {
      timeout: 15_000,
      windowsHide: true,
    });
    const clean = stripAnsi(stdout).trim();
    const jsonStart = clean.indexOf('{');
    if (jsonStart === -1) return null;
    return JSON.parse(clean.slice(jsonStart)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function extractTunnelIdFromJson(obj: Record<string, unknown> | null): string | null {
  if (!obj) return null;
  const tunnel = (obj.tunnel && typeof obj.tunnel === 'object'
    ? (obj.tunnel as Record<string, unknown>)
    : obj);
  const id = typeof tunnel.tunnelId === 'string' ? tunnel.tunnelId.trim() : '';
  const cluster = typeof tunnel.clusterId === 'string' ? tunnel.clusterId.trim() : '';
  if (!id) return null;
  if (cluster && !id.includes('.')) {
    return `${id}.${cluster}`;
  }
  return id;
}

function hasPortInTunnelJson(obj: Record<string, unknown> | null, port: number): boolean {
  if (!obj) return false;
  const tunnel = (obj.tunnel && typeof obj.tunnel === 'object'
    ? (obj.tunnel as Record<string, unknown>)
    : obj);
  const ports = Array.isArray(tunnel.ports) ? tunnel.ports : [];
  return ports.some(
    (p) => p && typeof p === 'object' && Number((p as Record<string, unknown>).portNumber) === port,
  );
}

// eslint-disable-next-line no-control-regex
const ANSI_REGEX = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const DEVTUNNEL_URL_REGEX = /https:\/\/[a-zA-Z0-9._-]+\.devtunnels\.ms[^\s]*/g;

export function stripAnsi(input: string): string {
  return input.replace(ANSI_REGEX, '');
}

export function cleanMatchedUrl(raw: string): string {
  return raw.replace(/[.,;:)\]}>'"]+$/g, '');
}

export function extractDevtunnelUrls(text: string): {
  browserUrl: string | null;
  anyUrl: string | null;
} {
  const clean = stripAnsi(text);
  const lines = clean.split(/\r?\n/);
  let browserUrl: string | null = null;
  let anyUrl: string | null = null;

  for (const line of lines) {
    const matches = line.match(DEVTUNNEL_URL_REGEX);
    if (!matches) continue;
    const isBrowserLine = /connect\s+via\s+browser/i.test(line);
    for (const raw of matches) {
      const cleaned = cleanMatchedUrl(raw);
      if (!cleaned) continue;
      if (isBrowserLine) {
        browserUrl = cleaned;
      }
      if (!anyUrl || (!/-inspect\./i.test(cleaned) && /-inspect\./i.test(anyUrl))) {
        anyUrl = cleaned;
      }
    }
  }

  return { browserUrl, anyUrl };
}

export async function renderTerminalQr(url: string): Promise<string> {
  return QRCode.toString(url, { type: 'terminal', small: true });
}

export interface TunnelManagerOptions {
  port: number;
  localUrl?: string;
  tunnelId?: string;
  persistent?: boolean;
  configPath?: string;
}

export class TunnelManager extends EventEmitter {
  private port: number;
  private localUrl: string;
  private configuredTunnelId?: string;
  private persistent: boolean;
  private configPath: string;
  private activeTunnelId: string | null = null;
  private child: ChildProcess | null = null;
  private running = false;
  private url: string | null = null;
  private hasBrowserUrl = false;
  private qrDataUrl: string | null = null;
  private authMode: 'private' | 'anonymous' = 'private';
  private error: string | null = null;
  private recentOutput: string[] = [];

  constructor(options: TunnelManagerOptions) {
    super();
    this.port = options.port;
    this.localUrl = options.localUrl ?? `http://127.0.0.1:${options.port}`;
    this.configuredTunnelId = options.tunnelId?.trim() || process.env.HERDR_TUNNEL_ID?.trim() || undefined;
    this.persistent = options.persistent ?? true;
    this.configPath = options.configPath ?? getDefaultConfigPath();
  }

  setPort(port: number, localUrl?: string): void {
    this.port = port;
    this.localUrl = localUrl ?? `http://127.0.0.1:${port}`;
  }

  getStatus(): TunnelStatus {
    return {
      running: this.running,
      url: this.url,
      qrDataUrl: this.qrDataUrl,
      authMode: this.authMode,
      localUrl: this.localUrl,
      error: this.error,
      tunnelId: this.activeTunnelId,
      persistent: this.persistent,
    };
  }

  private emitStatus(): void {
    this.emit('status', this.getStatus());
  }

  private async ensurePersistentTunnel(anonymous: boolean): Promise<string | null> {
    if (!this.persistent) return null;

    const saved = loadPersistedConfig(this.configPath);
    const savedKey: keyof PersistedTunnelConfig = anonymous ? 'anonymousTunnelId' : 'privateTunnelId';
    let tunnelId = this.configuredTunnelId || saved[savedKey] || null;
    let existingInfo: Record<string, unknown> | null = null;

    if (tunnelId) {
      existingInfo = await runDevtunnelJson(['show', tunnelId, '--json']);
      if (!existingInfo) {
        // Tunnel expired or was deleted; recreate unless explicitly pinned by user
        if (!this.configuredTunnelId) {
          tunnelId = null;
        }
      }
    }

    if (!tunnelId) {
      const createArgs = [
        'create',
        '-l',
        anonymous ? 'herdr-web-public' : 'herdr-web',
        '-e',
        '30d',
        '-d',
        'Herdr Mobile Web',
        '--json',
      ];
      if (anonymous) {
        createArgs.push('--allow-anonymous');
      }
      const created = await runDevtunnelJson(createArgs);
      tunnelId = extractTunnelIdFromJson(created);
      if (tunnelId) {
        saved[savedKey] = tunnelId;
        savePersistedConfig(this.configPath, saved);
        existingInfo = created;
      }
    }

    if (!tunnelId) {
      return null;
    }

    // Ensure the requested port exists on this persistent tunnel
    if (!hasPortInTunnelJson(existingInfo, this.port)) {
      await runDevtunnelJson([
        'port',
        'create',
        tunnelId,
        '-p',
        String(this.port),
        '--protocol',
        'http',
        '--json',
      ]);
    }

    return tunnelId;
  }

  async start(anonymous = false, waitTimeoutMs = 25_000): Promise<TunnelStatus> {
    const requestedMode: 'private' | 'anonymous' = anonymous ? 'anonymous' : 'private';
    if (this.child && this.running) {
      if (this.authMode === requestedMode) {
        return this.getStatus();
      }
      await this.stop();
    }

    this.authMode = requestedMode;
    this.running = true;
    this.url = null;
    this.hasBrowserUrl = false;
    this.qrDataUrl = null;
    this.error = null;
    this.recentOutput = [];
    this.emitStatus();

    let persistentId: string | null = null;
    try {
      persistentId = await this.ensurePersistentTunnel(anonymous);
    } catch {
      persistentId = null;
    }

    // Check if stop() was called while awaiting ensurePersistentTunnel
    if (!this.running) {
      return this.getStatus();
    }

    this.activeTunnelId = persistentId;
    const args = persistentId
      ? ['host', persistentId]
      : ['host', '-p', String(this.port), '--protocol', 'http', ...(anonymous ? ['--allow-anonymous'] : [])];

    let child: ChildProcess;
    try {
      child = spawn('devtunnel', args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      this.running = false;
      this.error = err instanceof Error ? err.message : String(err);
      this.emitStatus();
      return this.getStatus();
    }

    this.child = child;

    return new Promise<TunnelStatus>((resolve) => {
      let settled = false;
      let buffer = '';

      const settle = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve(this.getStatus());
      };

      const timeout = setTimeout(() => {
        if (!this.url && this.running) {
          this.error = 'Timed out waiting for devtunnel URL (tunnel process still starting)';
          this.emitStatus();
        }
        settle();
      }, waitTimeoutMs);

      const handleUrlFound = async (nextUrl: string, isBrowser: boolean) => {
        if (this.child !== child) return;
        if (this.hasBrowserUrl && !isBrowser) return;
        if (this.url === nextUrl && this.qrDataUrl) {
          if (isBrowser) this.hasBrowserUrl = true;
          settle();
          return;
        }
        this.url = nextUrl;
        if (isBrowser) this.hasBrowserUrl = true;
        this.error = null;
        try {
          this.qrDataUrl = await QRCode.toDataURL(nextUrl, { width: 280, margin: 2 });
        } catch {
          this.qrDataUrl = null;
        }
        this.emitStatus();
        // Prefer resolving immediately once we have the primary browser URL or a non-inspect URL
        if (isBrowser || !/-inspect\./i.test(nextUrl)) {
          settle();
        }
      };

      const onChunk = (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        buffer += text;

        const cleanLines = stripAnsi(text)
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        for (const l of cleanLines) {
          this.recentOutput.push(l);
          if (this.recentOutput.length > 20) {
            this.recentOutput.shift();
          }
        }

        const { browserUrl, anyUrl } = extractDevtunnelUrls(buffer);
        if (browserUrl) {
          void handleUrlFound(browserUrl, true);
        } else if (anyUrl) {
          void handleUrlFound(anyUrl, false);
        }

        // Prevent unbounded growth while preserving trailing partial line
        const lastNl = buffer.lastIndexOf('\n');
        if (lastNl !== -1 && buffer.length > 4096) {
          buffer = buffer.slice(lastNl + 1);
        }
      };

      child.stdout?.on('data', onChunk);
      child.stderr?.on('data', onChunk);

      child.on('error', (err: Error) => {
        if (this.child === child) {
          this.child = null;
          this.running = false;
          this.url = null;
          this.qrDataUrl = null;
          this.error =
            (err as NodeJS.ErrnoException).code === 'ENOENT'
              ? 'devtunnel CLI not found in PATH. Install Microsoft Dev Tunnels CLI.'
              : err.message;
          this.emitStatus();
        }
        settle();
      });

      child.on('exit', (code, signal) => {
        if (this.child === child) {
          this.child = null;
          this.running = false;
          if (!this.error && code !== 0 && code !== null) {
            const tail = this.recentOutput.slice(-3).join(' | ');
            this.error = tail
              ? `devtunnel exited (${code}): ${tail}`
              : `devtunnel exited with code ${code}`;
          } else if (!this.error && signal && !this.url) {
            this.error = `devtunnel terminated by signal ${signal}`;
          }
          this.url = null;
          this.qrDataUrl = null;
          this.emitStatus();
        }
        settle();
      });
    });
  }

  async stop(): Promise<TunnelStatus> {
    const child = this.child;
    this.child = null;
    this.running = false;
    this.url = null;
    this.hasBrowserUrl = false;
    this.qrDataUrl = null;
    this.error = null;

    if (child && child.exitCode === null && !child.killed) {
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(killTimer);
          resolve();
        };

        child.once('exit', finish);
        try {
          child.kill('SIGTERM');
        } catch {
          finish();
          return;
        }

        const killTimer = setTimeout(() => {
          try {
            if (process.platform === 'win32' && child.pid) {
              spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
                stdio: 'ignore',
                windowsHide: true,
              });
            } else {
              child.kill('SIGKILL');
            }
          } catch {
            // Ignore
          }
          finish();
        }, 2500);
      });
    }

    this.emitStatus();
    return this.getStatus();
  }
}
