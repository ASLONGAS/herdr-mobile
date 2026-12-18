import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import { buildCleanPtyEnv, resolveHerdrBinary } from './pty-manager.js';

/**
 * One phone screen showing one herdr pane.
 *
 * Uses `herdr terminal session control <pane>`, which works on Windows too (herdr's
 * direct `agent attach` does not). herdr prints newline-delimited JSON
 * (`terminal.frame` with base64 ANSI, then `terminal.closed`) and reads JSON commands on
 * stdin. While attached, herdr sizes the real pane to this screen; it restores the
 * layout size when the stream ends (release, stdin EOF, or the process dying).
 */
export interface PaneStreamHandle {
  readonly pid: number | undefined;
  readonly command: string;
  onOutput(listener: (data: string) => void): void;
  onEnd(listener: (end: PaneStreamEnd) => void): void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  scroll(direction: 'up' | 'down', lines: number): void;
  close(): void;
}

export interface PaneStreamEnd {
  /** herdr's `terminal.closed` reason, when it sent one. */
  reason?: string;
  /** True once herdr showed the pane at least once. */
  started: boolean;
  exitCode: number | null;
  stderr: string;
}

export interface PaneStreamOptions {
  paneId: string;
  cols: number;
  rows: number;
}

export type PaneStreamFactory = (opts: PaneStreamOptions) => PaneStreamHandle;

export interface HerdrPaneStreamConfig {
  /** herdr's API socket. The stream derives its client socket from it, so it reaches the same herdr. */
  socketPath?: string;
  herdrFile?: string;
  /** Arguments placed before `terminal session control` (tests run a fake herdr script this way). */
  herdrPrefixArgs?: string[];
  retryDelayMs?: number;
}

const MAX_BUSY_RETRIES = 4;
const RELEASE_KILL_MS = 2000;
const MAX_STDERR_CHARS = 2000;

function clampInt(val: number, fallback: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(val)));
}

class HerdrPaneStream implements PaneStreamHandle {
  readonly command: string;
  private readonly paneId: string;
  private readonly file: string;
  private readonly prefixArgs: string[];
  private readonly env: Record<string, string>;
  private readonly retryDelayMs: number;
  private cols: number;
  private rows: number;
  private child: ChildProcessWithoutNullStreams | null = null;
  private outputListeners: Array<(data: string) => void> = [];
  private endListeners: Array<(end: PaneStreamEnd) => void> = [];
  private started = false;
  private closing = false;
  private ended = false;
  private busyRetries = 0;
  private lastReason: string | undefined;
  private stderr = '';
  private retryTimer: NodeJS.Timeout | null = null;

  constructor(opts: PaneStreamOptions, config: HerdrPaneStreamConfig) {
    this.paneId = opts.paneId;
    this.cols = clampInt(opts.cols, 80, 10, 500);
    this.rows = clampInt(opts.rows, 24, 4, 200);
    this.file = config.herdrFile ?? resolveHerdrBinary();
    this.prefixArgs = config.herdrPrefixArgs ?? [];
    this.retryDelayMs = config.retryDelayMs ?? 300;
    // No HERDR_* from this server's own pane; point at the herdr the snapshot came from.
    this.env = buildCleanPtyEnv(process.env);
    if (config.socketPath) this.env.HERDR_SOCKET_PATH = config.socketPath;
    this.command = `herdr terminal session control ${this.paneId}`;
    if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(this.file)) {
      // Node can't start a .cmd/.bat without a shell, and through cmd.exe a kill would stop
      // only cmd.exe and leave herdr holding the pane at phone size.
      this.lastReason = `The session view needs herdr.exe, but this computer starts herdr through ${path.basename(this.file)}. Set HERDR_BIN to herdr.exe.`;
      setImmediate(() => this.emitEnd(null));
      return;
    }
    this.spawnChild();
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  onOutput(listener: (data: string) => void): void {
    this.outputListeners.push(listener);
  }

  onEnd(listener: (end: PaneStreamEnd) => void): void {
    this.endListeners.push(listener);
  }

  write(data: string): void {
    if (data) this.send({ type: 'terminal.input', text: data });
  }

  resize(cols: number, rows: number): void {
    const nextCols = clampInt(cols, this.cols, 10, 500);
    const nextRows = clampInt(rows, this.rows, 4, 200);
    if (nextCols === this.cols && nextRows === this.rows) return;
    this.cols = nextCols;
    this.rows = nextRows;
    this.send({ type: 'terminal.resize', cols: nextCols, rows: nextRows });
  }

  scroll(direction: 'up' | 'down', lines: number): void {
    const count = clampInt(lines, 3, 1, 200);
    this.send({ type: 'terminal.scroll', direction, lines: count });
  }

  close(): void {
    if (this.closing) return;
    this.closing = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const child = this.child;
    if (!child) {
      this.emitEnd(null);
      return;
    }
    // Release first so herdr gives the pane its layout size back right away.
    try {
      child.stdin.write(`${JSON.stringify({ type: 'terminal.release' })}\n`);
      child.stdin.end();
    } catch {
      // stdin already closed
    }
    const killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }, RELEASE_KILL_MS);
    killTimer.unref();
  }

  private send(command: Record<string, unknown>): void {
    const child = this.child;
    if (!child || this.closing) return;
    try {
      child.stdin.write(`${JSON.stringify(command)}\n`);
    } catch {
      // herdr already exited; the close handler reports it
    }
  }

  private spawnChild(): void {
    const args = [
      ...this.prefixArgs,
      'terminal',
      'session',
      'control',
      this.paneId,
      // The newest phone screen wins over an older one left open on the same pane.
      '--takeover',
      '--cols',
      String(this.cols),
      '--rows',
      String(this.rows),
    ];
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(this.file, args, { env: this.env, windowsHide: true, stdio: 'pipe' });
    } catch (err) {
      this.stderr = err instanceof Error ? err.message : String(err);
      // Later, so listeners added right after construction still hear about it.
      setImmediate(() => this.emitEnd(null));
      return;
    }
    this.child = child;

    let pending = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      pending += chunk;
      let newline = pending.indexOf('\n');
      while (newline >= 0) {
        this.handleLine(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        newline = pending.indexOf('\n');
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-MAX_STDERR_CHARS);
    });
    child.stdin.on('error', () => {
      // EPIPE when herdr exits before reading everything
    });
    child.on('error', (err) => {
      this.stderr = (this.stderr + err.message).slice(-MAX_STDERR_CHARS);
      this.finish(child, null);
    });
    child.on('close', (code) => this.finish(child, code));
  }

  private handleLine(line: string): void {
    if (!line.trim()) return;
    let msg: { type?: unknown; bytes?: unknown; reason?: unknown };
    try {
      msg = JSON.parse(line) as typeof msg;
    } catch {
      return;
    }
    if (msg.type === 'terminal.frame' && typeof msg.bytes === 'string') {
      this.started = true;
      const data = Buffer.from(msg.bytes, 'base64').toString('utf8');
      if (!data) return;
      for (const listener of this.outputListeners) listener(data);
    } else if (msg.type === 'terminal.closed') {
      this.lastReason = typeof msg.reason === 'string' ? msg.reason : undefined;
    }
  }

  private finish(child: ChildProcessWithoutNullStreams, exitCode: number | null): void {
    if (child !== this.child) return;
    this.child = null;
    // herdr refuses to attach while one of its own pane reads is running; that clears quickly.
    if (
      !this.closing &&
      !this.started &&
      this.busyRetries < MAX_BUSY_RETRIES &&
      /read in progress/i.test(this.lastReason ?? '')
    ) {
      this.busyRetries += 1;
      this.lastReason = undefined;
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        if (!this.closing) this.spawnChild();
      }, this.retryDelayMs);
      return;
    }
    this.emitEnd(exitCode);
  }

  private emitEnd(exitCode: number | null): void {
    if (this.ended) return;
    this.ended = true;
    const end: PaneStreamEnd = {
      reason: this.lastReason,
      started: this.started,
      exitCode,
      stderr: this.stderr.trim(),
    };
    for (const listener of this.endListeners) listener(end);
  }
}

export function createHerdrPaneStreamFactory(config: HerdrPaneStreamConfig = {}): PaneStreamFactory {
  return (opts) => new HerdrPaneStream(opts, config);
}

/** What the phone shows when a pane stream ends: `error` for failures, `note` for normal endings. */
export function describePaneStreamEnd(end: PaneStreamEnd): { error?: string; note?: string } {
  const reason = end.reason?.trim() ?? '';
  if (reason === 'detached') return {};
  if (/taken over/i.test(reason)) return { note: 'Opened on another screen' };
  if (/not found/i.test(reason)) return { error: 'This session is gone. Go back and pick another one.' };
  if (reason) return { error: reason };
  if (!end.started) {
    if (/unrecognized subcommand|unexpected argument|invalid value|usage:/i.test(end.stderr)) {
      return {
        error: 'This herdr version can’t open one session here. Update herdr, or use Herdr TUI.',
      };
    }
    if (/ENOENT|not recognized|no such file/i.test(end.stderr)) {
      return { error: 'herdr was not found on this computer.' };
    }
    return { error: end.stderr || 'Couldn’t open this session.' };
  }
  return { note: 'Session view closed' };
}
