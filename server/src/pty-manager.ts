import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { IPty, IWindowsPtyForkOptions, IPtyForkOptions } from '@lydell/node-pty';

interface NodePtyModule {
  spawn(
    file: string,
    args: string[] | string,
    options: IPtyForkOptions | IWindowsPtyForkOptions,
  ): IPty;
}

const require = createRequire(import.meta.url);

let cachedNodePty: NodePtyModule | null | undefined;

function loadNodePty(): NodePtyModule | null {
  if (cachedNodePty !== undefined) {
    return cachedNodePty;
  }
  try {
    cachedNodePty = require('@lydell/node-pty') as NodePtyModule;
  } catch {
    cachedNodePty = null;
  }
  return cachedNodePty;
}

export function isPtyAvailable(): boolean {
  return loadNodePty() !== null;
}

function findInPath(names: string[]): string | null {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // Ignore unreadable entries
      }
    }
  }
  return null;
}

export function resolveHerdrBinary(): string {
  const override = process.env.HERDR_BIN?.trim();
  if (override) return override;

  if (process.platform === 'win32') {
    const found = findInPath(['herdr.exe', 'herdr.cmd', 'herdr.bat']);
    if (found) return found;
    return 'herdr.exe';
  }

  return findInPath(['herdr']) ?? 'herdr';
}

export function resolveSshBinary(): string {
  if (process.platform === 'win32') {
    return findInPath(['ssh.exe']) ?? 'ssh.exe';
  }
  return findInPath(['ssh']) ?? 'ssh';
}

export function resolveShellBinary(): { file: string; args: string[] } {
  const override = process.env.HERDR_WEB_SHELL?.trim();
  if (override) {
    return { file: override, args: [] };
  }

  if (process.platform === 'win32') {
    const pwsh = findInPath(['pwsh.exe']);
    if (pwsh) return { file: pwsh, args: ['-NoLogo'] };
    const powershell = findInPath(['powershell.exe']);
    if (powershell) return { file: powershell, args: ['-NoLogo'] };
    return { file: process.env.COMSPEC || 'cmd.exe', args: [] };
  }

  const shell = process.env.SHELL || '/bin/bash';
  return { file: shell, args: [] };
}

export function buildCleanPtyEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const cleanEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (typeof v !== 'string') continue;
    if (k.toUpperCase().startsWith('HERDR_')) continue;
    cleanEnv[k] = v;
  }
  cleanEnv.TERM = 'xterm-256color';
  cleanEnv.COLORTERM = 'truecolor';
  return cleanEnv;
}

export interface SpawnPtyOptions {
  cmd?: 'herdr' | 'shell' | 'attach';
  paneId?: string;
  cols?: number;
  rows?: number;
  cwd?: string;
  session?: string;
  remoteTarget?: string;
}

export type PtySpawnOptions = SpawnPtyOptions;

const MAX_BUFFER_CHARS = 64 * 1024;

function clampInt(val: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(val)));
}

export class ManagedPtySession {
  readonly command: string;
  private readonly pty: IPty;
  private readonly onDisposeHook: () => void;
  private buffer = '';
  private disposed = false;
  private exited = false;
  private dataDisposables: Array<{ dispose(): void }> = [];

  constructor(pty: IPty, command: string, onDisposeHook: () => void) {
    this.pty = pty;
    this.command = command;
    this.onDisposeHook = onDisposeHook;

    const bufSub = pty.onData((chunk) => {
      this.buffer += chunk;
      if (this.buffer.length > MAX_BUFFER_CHARS) {
        this.buffer = this.buffer.slice(this.buffer.length - MAX_BUFFER_CHARS);
      }
    });
    const exitSub = pty.onExit(() => {
      this.exited = true;
    });
    this.dataDisposables.push(bufSub, exitSub);
  }

  get pid(): number {
    return this.pty.pid;
  }

  getBuffer(): string {
    return this.buffer;
  }

  onData(listener: (data: string) => void): () => void {
    const sub = this.pty.onData(listener);
    this.dataDisposables.push(sub);
    return () => sub.dispose();
  }

  onExit(listener: (exitCode: number, signal?: number) => void): () => void {
    const sub = this.pty.onExit(({ exitCode, signal }) => {
      this.exited = true;
      listener(exitCode, signal);
    });
    this.dataDisposables.push(sub);
    return () => sub.dispose();
  }

  write(data: string): void {
    if (this.disposed || this.exited) return;
    try {
      this.pty.write(data);
    } catch {
      // Ignore write after exit
    }
  }

  resize(cols: number, rows: number): void {
    if (this.disposed || this.exited) return;
    const safeCols = clampInt(cols, 80, 10, 500);
    const safeRows = clampInt(rows, 24, 4, 200);
    try {
      this.pty.resize(safeCols, safeRows);
    } catch {
      // Ignore resize errors on closing PTY
    }
  }

  kill(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const d of this.dataDisposables) {
      try {
        d.dispose();
      } catch {
        // Ignore
      }
    }
    this.dataDisposables = [];
    if (!this.exited) {
      try {
        this.pty.kill();
      } catch {
        // Ignore kill on already-exited process
      }
    }
    this.onDisposeHook();
  }
}

export class PtyManager {
  private readonly defaultSession?: string;
  private readonly sessions = new Set<ManagedPtySession>();

  constructor(options?: { session?: string }) {
    this.defaultSession = options?.session;
  }

  isAvailable(): boolean {
    return isPtyAvailable();
  }

  spawn(opts: SpawnPtyOptions = {}): ManagedPtySession {
    const nodePty = loadNodePty();
    if (!nodePty) {
      throw new Error('@lydell/node-pty is not available on this platform');
    }

    const mode: 'herdr' | 'shell' | 'attach' =
      opts.cmd === 'shell' ? 'shell' : opts.cmd === 'attach' ? 'attach' : 'herdr';
    const cols = clampInt(opts.cols, 80, 10, 500);
    const rows = clampInt(opts.rows, 24, 4, 200);
    const cwd = opts.cwd && fs.existsSync(opts.cwd) ? opts.cwd : os.homedir();

    const remoteTarget = opts.remoteTarget?.trim() || undefined;
    let file: string;
    let args: string[];

    if (remoteTarget) {
      const remoteSession =
        opts.session && opts.session.trim() && opts.session.trim() !== 'default'
          ? opts.session.trim()
          : undefined;
      if (mode === 'shell') {
        file = resolveSshBinary();
        args = ['-t', remoteTarget];
      } else if (mode === 'attach') {
        const paneId = opts.paneId?.trim();
        if (!paneId) {
          throw new Error('paneId is required for attach mode');
        }
        file = resolveHerdrBinary();
        args = remoteSession
          ? ['--remote', remoteTarget, '--session', remoteSession, 'agent', 'attach', paneId]
          : ['--remote', remoteTarget, 'agent', 'attach', paneId];
      } else {
        file = resolveHerdrBinary();
        args = remoteSession
          ? ['--remote', remoteTarget, '--session', remoteSession]
          : ['--remote', remoteTarget];
      }
    } else if (mode === 'herdr') {
      file = resolveHerdrBinary();
      const session = opts.session ?? this.defaultSession;
      args = session ? ['--session', session] : [];
    } else if (mode === 'attach') {
      const paneId = opts.paneId?.trim();
      if (!paneId) {
        throw new Error('paneId is required for attach mode');
      }
      file = resolveHerdrBinary();
      const session = opts.session ?? this.defaultSession;
      args = session ? ['--session', session, 'agent', 'attach', paneId] : ['agent', 'attach', paneId];
    } else {
      const shellInfo = resolveShellBinary();
      file = shellInfo.file;
      args = shellInfo.args;
    }

    const cleanEnv = buildCleanPtyEnv(process.env);

    const ptyInstance = nodePty.spawn(file, args, {
      name: 'xterm-256color',
      cols,
      rows,
      cwd,
      env: cleanEnv,
    });

    const commandLabel = [path.basename(file), ...args].join(' ');
    const session = new ManagedPtySession(ptyInstance, commandLabel, () => {
      this.sessions.delete(session);
    });
    this.sessions.add(session);
    return session;
  }

  killAll(): void {
    for (const session of [...this.sessions]) {
      session.kill();
    }
    this.sessions.clear();
  }
}
