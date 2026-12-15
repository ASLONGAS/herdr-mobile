import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import path from 'node:path';
import { HerdrClient } from './herdr-client.js';
import { resolveHerdrBinary, resolveSshBinary } from './pty-manager.js';
import type {
  FolderEntry,
  HerdrEvent,
  HerdrSnapshot,
  IHerdrClient,
  MachineSummary,
} from './types.js';

export interface MachineConfig {
  id: string;
  label: string;
  target?: string;
  session?: string;
  client?: IHerdrClient;
}

export interface MachineEntry {
  id: string;
  label: string;
  target?: string;
  session?: string;
  isLocal: boolean;
  connected: boolean;
  connecting: boolean;
  error: string | null;
  client: IHerdrClient | null;
  isCustomClient: boolean;
  sshProcess: ChildProcess | null;
  localPort: number | null;
  connectPromise: Promise<IHerdrClient> | null;
  boundOnEvent?: (ev: HerdrEvent) => void;
  boundOnConnected?: () => void;
  boundOnDisconnected?: (err?: Error) => void;
}

export interface MachineManagerOptions {
  localClient: IHerdrClient;
  discoverMachines?: boolean;
  machines?: MachineConfig[];
  herdrBin?: string;
}

interface RawHerdrMachineRecord {
  id?: unknown;
  label?: unknown;
  target?: unknown;
  session?: unknown;
  enabled?: unknown;
  selected?: unknown;
}

function shSingleQuote(str: string): string {
  return `'${str.replace(/'/g, `'\\''`)}'`;
}

function allocateLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close((err) => {
        if (err) {
          reject(err);
        } else if (port > 0) {
          resolve(port);
        } else {
          reject(new Error('Failed to allocate ephemeral TCP port'));
        }
      });
    });
  });
}

function normalizePosixPath(raw: string): string {
  const normalized = path.posix.normalize(raw.trim());
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

function toSummary(entry: MachineEntry): MachineSummary {
  const liveConnected = entry.error
    ? false
    : entry.client
      ? entry.client.isConnected()
      : entry.connected;
  return {
    id: entry.id,
    label: entry.label,
    ...(entry.target ? { target: entry.target } : {}),
    ...(entry.session ? { session: entry.session } : {}),
    isLocal: entry.isLocal,
    connected: liveConnected,
    connecting: entry.connecting,
    error: entry.error,
  };
}

export class MachineManager extends EventEmitter {
  private readonly machines = new Map<string, MachineEntry>();
  private readonly discoverMachines: boolean;
  private readonly herdrBin?: string;
  private discoveredOnce = false;
  private refreshPromise: Promise<MachineSummary[]> | null = null;
  private closed = false;

  constructor(options: MachineManagerOptions) {
    super();
    this.discoverMachines = options.discoverMachines ?? true;
    this.herdrBin = options.herdrBin;

    const localEntry: MachineEntry = {
      id: 'local',
      label: 'Local',
      isLocal: true,
      connected: options.localClient.isConnected(),
      connecting: false,
      error: null,
      client: options.localClient,
      isCustomClient: true,
      sshProcess: null,
      localPort: null,
      connectPromise: null,
    };
    this.machines.set('local', localEntry);
    this.attachClientListeners(localEntry, options.localClient);

    if (Array.isArray(options.machines)) {
      for (const cfg of options.machines) {
        if (!cfg || typeof cfg.id !== 'string' || !cfg.id.trim()) continue;
        const id = cfg.id.trim();
        if (id.toLowerCase() === 'local') continue;
        const entry: MachineEntry = {
          id,
          label: cfg.label?.trim() || id,
          target: cfg.target?.trim() || undefined,
          session: cfg.session?.trim() || undefined,
          isLocal: false,
          connected: cfg.client ? cfg.client.isConnected() : false,
          connecting: false,
          error: null,
          client: cfg.client ?? null,
          isCustomClient: Boolean(cfg.client),
          sshProcess: null,
          localPort: null,
          connectPromise: null,
        };
        this.machines.set(id, entry);
        if (cfg.client) {
          this.attachClientListeners(entry, cfg.client);
        }
      }
    }
  }

  hasDiscovered(): boolean {
    return this.discoveredOnce || !this.discoverMachines;
  }

  listMachines(): MachineSummary[] {
    const summaries: MachineSummary[] = [];
    const local = this.machines.get('local');
    if (local) {
      summaries.push(toSummary(local));
    }
    for (const entry of this.machines.values()) {
      if (entry.isLocal) continue;
      summaries.push(toSummary(entry));
    }
    return summaries;
  }

  getMachine(machineId?: string): MachineEntry | null {
    const raw = machineId?.trim();
    if (!raw || raw.toLowerCase() === 'local') {
      return this.machines.get('local') ?? null;
    }

    const exact = this.machines.get(raw);
    if (exact) return exact;

    const lower = raw.toLowerCase();
    for (const entry of this.machines.values()) {
      if (entry.id.toLowerCase() === lower || entry.label.toLowerCase() === lower) {
        return entry;
      }
    }
    return null;
  }

  async refreshMachines(): Promise<MachineSummary[]> {
    if (!this.discoverMachines || this.closed) {
      this.discoveredOnce = true;
      return this.listMachines();
    }

    if (this.refreshPromise) {
      return this.refreshPromise;
    }

    this.refreshPromise = (async () => {
      const beforeJson = JSON.stringify(this.listMachines());
      try {
        const bin = this.herdrBin ?? resolveHerdrBinary();
        const stdout = await new Promise<string>((resolve, reject) => {
          execFile(
            bin,
            ['machine', 'list', '--json'],
            { timeout: 5000, windowsHide: true },
            (err, out) => {
              if (err) {
                reject(err);
                return;
              }
              resolve(out);
            },
          );
        });

        const parsed = JSON.parse(stdout) as unknown;
        if (Array.isArray(parsed)) {
          this.mergeDiscoveredMachines(parsed as RawHerdrMachineRecord[]);
        }
      } catch {
        // Gracefully keep existing machines (including 'local') if CLI is missing or fails
      } finally {
        this.discoveredOnce = true;
      }

      const after = this.listMachines();
      if (!this.closed && JSON.stringify(after) !== beforeJson) {
        this.emit('machines', after);
      }
      return after;
    })().finally(() => {
      this.refreshPromise = null;
    });

    return this.refreshPromise;
  }

  private mergeDiscoveredMachines(records: RawHerdrMachineRecord[]): void {
    const seenIds = new Set<string>();

    for (const rec of records) {
      if (!rec || typeof rec !== 'object') continue;
      if (rec.enabled === false) continue;

      const id =
        typeof rec.id === 'string' && rec.id.trim()
          ? rec.id.trim()
          : typeof rec.label === 'string' && rec.label.trim()
            ? rec.label.trim()
            : '';
      const label =
        typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : id;
      const target =
        typeof rec.target === 'string' && rec.target.trim() ? rec.target.trim() : '';
      const session =
        typeof rec.session === 'string' && rec.session.trim() ? rec.session.trim() : undefined;

      if (!id || !target || id.toLowerCase() === 'local') continue;
      seenIds.add(id);

      const existing = this.machines.get(id);
      if (existing) {
        if (existing.isLocal || existing.isCustomClient) continue;
        const targetChanged = existing.target !== target || existing.session !== session;
        existing.label = label;
        existing.target = target;
        existing.session = session;
        if (targetChanged && (existing.sshProcess || existing.client)) {
          this.teardownRemoteEntry(existing, null);
        }
      } else {
        this.machines.set(id, {
          id,
          label,
          target,
          session,
          isLocal: false,
          connected: false,
          connecting: false,
          error: null,
          client: null,
          isCustomClient: false,
          sshProcess: null,
          localPort: null,
          connectPromise: null,
        });
      }
    }

    // Remove discovered remote entries that are no longer enabled/present
    for (const [id, entry] of [...this.machines.entries()]) {
      if (entry.isLocal || entry.isCustomClient) continue;
      if (!seenIds.has(id)) {
        this.teardownRemoteEntry(entry, null);
        this.machines.delete(id);
      }
    }
  }

  private attachClientListeners(entry: MachineEntry, client: IHerdrClient): void {
    this.detachClientListeners(entry);

    const onEvent = (ev: HerdrEvent) => {
      if (this.closed) return;
      this.emit('machine-event', entry.id, ev);
    };
    const onConnected = () => {
      if (this.closed) return;
      entry.connected = true;
      entry.error = null;
      this.emit('machine-connected', entry.id);
      this.emit('machines', this.listMachines());
    };
    const onDisconnected = (err?: Error) => {
      if (this.closed) return;
      const wasConnected = entry.connected;
      entry.connected = false;
      const errMsg = err?.message?.trim();
      if (wasConnected || errMsg || (!entry.isLocal && !entry.error)) {
        entry.error =
          errMsg ||
          (entry.isLocal
            ? 'Disconnected from Herdr daemon'
            : 'Disconnected from remote Herdr daemon');
      }
      this.emit('machine-disconnected', entry.id, err);
      this.emit('machines', this.listMachines());
    };

    entry.boundOnEvent = onEvent;
    entry.boundOnConnected = onConnected;
    entry.boundOnDisconnected = onDisconnected;

    client.on('event', onEvent);
    client.on('connected', onConnected);
    client.on('disconnected', onDisconnected);
  }

  private detachClientListeners(entry: MachineEntry): void {
    if (!entry.client) return;
    if (entry.boundOnEvent) {
      entry.client.off('event', entry.boundOnEvent);
      entry.boundOnEvent = undefined;
    }
    if (entry.boundOnConnected) {
      entry.client.off('connected', entry.boundOnConnected);
      entry.boundOnConnected = undefined;
    }
    if (entry.boundOnDisconnected) {
      entry.client.off('disconnected', entry.boundOnDisconnected);
      entry.boundOnDisconnected = undefined;
    }
  }

  private teardownRemoteEntry(entry: MachineEntry, errorMsg: string | null): void {
    if (entry.isLocal || entry.isCustomClient) return;

    const oldClient = entry.client;
    const oldProc = entry.sshProcess;

    this.detachClientListeners(entry);
    entry.client = null;
    entry.sshProcess = null;
    entry.localPort = null;
    entry.connected = false;
    entry.connecting = false;
    entry.error = errorMsg;

    if (oldClient) {
      try {
        oldClient.stopEventStream();
      } catch {
        // Ignore cleanup errors
      }
    }
    if (oldProc && !oldProc.killed && oldProc.exitCode === null) {
      try {
        oldProc.kill();
      } catch {
        // Ignore kill errors
      }
    }
  }

  async ensureConnected(machineId?: string): Promise<IHerdrClient> {
    const entry = this.getMachine(machineId);
    if (!entry) {
      throw new Error(`Unknown machine: ${machineId}`);
    }

    if (entry.isLocal) {
      return entry.client!;
    }

    if (entry.isCustomClient && entry.client) {
      entry.connected = entry.client.isConnected();
      return entry.client;
    }

    if (
      entry.client &&
      entry.sshProcess &&
      !entry.sshProcess.killed &&
      entry.sshProcess.exitCode === null &&
      entry.connected
    ) {
      return entry.client;
    }

    if (entry.connectPromise) {
      return entry.connectPromise;
    }

    const promise = this.connectRemote(entry).finally(() => {
      if (entry.connectPromise === promise) {
        entry.connectPromise = null;
      }
    });
    entry.connectPromise = promise;
    return promise;
  }

  private async probeRemoteSocket(target: string, session?: string): Promise<string> {
    const cleanSession = session?.trim();
    if (cleanSession && (/[\0\r\n]/.test(cleanSession) || cleanSession.includes('..'))) {
      throw new Error(`Invalid remote session name: ${cleanSession}`);
    }
    const rel =
      cleanSession && cleanSession !== 'default'
        ? `sessions/${cleanSession}/herdr.sock`
        : 'herdr.sock';
    const quotedRel = shSingleQuote(rel);
    const probeScript =
      `REL=${quotedRel}; ` +
      'for p in "$HOME/.config/herdr/$REL" "$HOME/.local/state/herdr/$REL" "$HOME/Library/Application Support/herdr/$REL" "/run/user/$(id -u)/herdr/$REL"; ' +
      'do if [ -S "$p" ]; then printf "%s\\n" "$p"; exit 0; fi; done; exit 1';

    return new Promise<string>((resolve, reject) => {
      execFile(
        resolveSshBinary(),
        ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', target, probeScript],
        { timeout: 10_000, windowsHide: true },
        (err, stdout, stderr) => {
          if (err) {
            const detail = stderr?.trim();
            reject(
              new Error(
                detail
                  ? `SSH probe to ${target} failed: ${detail}`
                  : `Remote Herdr socket not found on ${target} (is herdr running?)`,
              ),
            );
            return;
          }
          const sockPath = stdout
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find((l) => l.length > 0);
          if (!sockPath) {
            reject(new Error(`Remote Herdr socket not found on ${target}`));
            return;
          }
          resolve(sockPath);
        },
      );
    });
  }

  private async connectRemote(entry: MachineEntry): Promise<IHerdrClient> {
    if (this.closed) {
      throw new Error('MachineManager is closed');
    }
    if (!entry.target) {
      throw new Error(`Machine '${entry.label}' has no SSH target configured`);
    }

    this.teardownRemoteEntry(entry, null);
    entry.connecting = true;
    entry.connected = false;
    entry.error = null;
    this.emit('machines', this.listMachines());

    let sshProc: ChildProcess | null = null;
    let client: HerdrClient | null = null;

    try {
      const remoteSock = await this.probeRemoteSocket(entry.target, entry.session);
      if (this.closed) {
        throw new Error('MachineManager is closed');
      }

      const localPort = await allocateLocalPort();
      if (this.closed) {
        throw new Error('MachineManager is closed');
      }

      sshProc = spawn(
        resolveSshBinary(),
        [
          '-N',
          '-o',
          'BatchMode=yes',
          '-o',
          'ExitOnForwardFailure=yes',
          '-o',
          'ServerAliveInterval=20',
          '-o',
          'ServerAliveCountMax=3',
          '-L',
          `127.0.0.1:${localPort}:${remoteSock}`,
          entry.target,
        ],
        {
          stdio: ['ignore', 'ignore', 'pipe'],
          windowsHide: true,
        },
      );

      let stderrBuf = '';
      let sshExited = false;
      let sshExitDetail = '';

      sshProc.stderr?.on('data', (chunk: Buffer) => {
        if (stderrBuf.length < 2048) {
          stderrBuf += chunk.toString('utf8');
        }
      });

      sshProc.on('error', (err) => {
        sshExited = true;
        sshExitDetail = err.message;
      });

      sshProc.on('exit', (code, signal) => {
        sshExited = true;
        const detail = stderrBuf.trim();
        sshExitDetail =
          detail ||
          `SSH tunnel to ${entry.target} exited (${signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`})`;
      });

      client = new HerdrClient({
        tcpHost: '127.0.0.1',
        tcpPort: localPort,
      });

      // Poll forwarded port via HerdrClient.ping() every 150ms up to 10s
      const deadline = Date.now() + 10_000;
      let pingOk = false;
      let lastPingError: Error | null = null;

      while (Date.now() < deadline) {
        if (this.closed) {
          throw new Error('MachineManager is closed');
        }
        if (sshExited) {
          throw new Error(sshExitDetail || `SSH tunnel to ${entry.target} exited unexpectedly`);
        }
        try {
          await client.ping();
          pingOk = true;
          break;
        } catch (err) {
          lastPingError = err instanceof Error ? err : new Error(String(err));
          if (sshExited) {
            throw new Error(sshExitDetail || lastPingError.message);
          }
          await new Promise((r) => setTimeout(r, 150));
        }
      }

      if (!pingOk) {
        throw new Error(
          `Timed out waiting for SSH tunnel to ${entry.target}: ${lastPingError?.message ?? 'no response'}`,
        );
      }

      if (this.closed) {
        throw new Error('MachineManager is closed');
      }

      entry.client = client;
      entry.sshProcess = sshProc;
      entry.localPort = localPort;
      entry.connected = true;
      entry.connecting = false;
      entry.error = null;

      this.attachClientListeners(entry, client);
      client.startEventStream();

      const activeProc = sshProc;
      const handleRuntimeTunnelLoss = (reason: string) => {
        if (this.closed) return;
        if (entry.sshProcess !== activeProc) return;
        this.teardownRemoteEntry(entry, reason);
        this.emit('machine-disconnected', entry.id, new Error(reason));
        this.emit('machines', this.listMachines());
      };

      activeProc.on('exit', (code, signal) => {
        const detail = stderrBuf.trim();
        const reason =
          detail ||
          `SSH tunnel to ${entry.target} closed (${signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`})`;
        handleRuntimeTunnelLoss(reason);
      });

      activeProc.on('error', (err) => {
        handleRuntimeTunnelLoss(`SSH tunnel error on ${entry.target}: ${err.message}`);
      });

      this.emit('machine-connected', entry.id);
      this.emit('machines', this.listMachines());
      return client;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (client) {
        try {
          client.stopEventStream();
        } catch {
          // Ignore
        }
      }
      if (sshProc && !sshProc.killed && sshProc.exitCode === null) {
        try {
          sshProc.kill();
        } catch {
          // Ignore
        }
      }
      entry.client = null;
      entry.sshProcess = null;
      entry.localPort = null;
      entry.connecting = false;
      entry.connected = false;
      entry.error = errMsg;
      if (!this.closed) {
        this.emit('machines', this.listMachines());
      }
      throw err;
    }
  }

  async getRemoteFolders(
    machineId: string,
    snapshot: HerdrSnapshot | null,
  ): Promise<FolderEntry[]> {
    const entry = this.getMachine(machineId);
    const seen = new Set<string>();
    const activeFolders: FolderEntry[] = [];
    const parentDirs = new Set<string>();

    if (snapshot) {
      for (const pane of snapshot.panes) {
        const rawCwd = typeof pane.cwd === 'string' ? pane.cwd.trim() : '';
        if (!rawCwd) continue;
        const normalized = normalizePosixPath(rawCwd);
        if (seen.has(normalized)) continue;
        seen.add(normalized);
        activeFolders.push({
          path: normalized,
          name: path.posix.basename(normalized) || normalized,
          active: true,
        });

        const parent = path.posix.dirname(normalized);
        if (parent && parent !== normalized && parent !== '.' && parent !== '/') {
          parentDirs.add(parent);
        }
      }
    }

    const siblingFolders: FolderEntry[] = [];
    if (entry && !entry.isLocal && !entry.isCustomClient && entry.target && parentDirs.size > 0) {
      const parents = [...parentDirs].slice(0, 6).filter((p) => !/[\0\r\n]/.test(p));
      if (parents.length > 0) {
        const script = parents
          .map(
            (parent) =>
              `for d in ${shSingleQuote(parent)}/*/; do [ -d "$d" ] && printf '%s\\n' "\${d%/}"; done`,
          )
          .join('; ');
        try {
          const stdout = await new Promise<string>((resolve, reject) => {
            execFile(
              resolveSshBinary(),
              ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=3', entry.target!, script],
              { timeout: 3000, maxBuffer: 256 * 1024, windowsHide: true },
              (err, out) => {
                if (err) {
                  reject(err);
                  return;
                }
                resolve(out);
              },
            );
          });

          for (const rawLine of stdout.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line || line.endsWith('/*')) continue;
            const normalized = normalizePosixPath(line);
            const name = path.posix.basename(normalized);
            if (!name || name.startsWith('.') || name.toLowerCase() === 'node_modules') {
              continue;
            }
            if (seen.has(normalized)) continue;
            seen.add(normalized);
            siblingFolders.push({
              path: normalized,
              name,
              active: false,
            });
          }
        } catch {
          // Non-fatal: still return active pane cwds
        }
      }
    }

    activeFolders.sort((a, b) => a.name.localeCompare(b.name));
    siblingFolders.sort((a, b) => a.name.localeCompare(b.name));
    return [...activeFolders, ...siblingFolders].slice(0, 24);
  }

  closeAll(): void {
    this.closed = true;
    for (const entry of this.machines.values()) {
      if (entry.isLocal || entry.isCustomClient) {
        this.detachClientListeners(entry);
        continue;
      }
      this.teardownRemoteEntry(entry, null);
    }
  }
}
