import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HerdrAgent, HerdrSnapshot } from './types.js';

export interface ArchiveManagerOptions {
  configPath?: string;
}

interface PersistedArchiveConfig {
  archived: Record<string, string[]>;
  archivedWhileBlocked: Record<string, string[]>;
}

export class ArchiveManager {
  private readonly configPath: string;
  private readonly archivedByMachine = new Map<string, string[]>();
  private readonly lastStatusByPane = new Map<string, string>();

  constructor(options: ArchiveManagerOptions = {}) {
    this.configPath =
      options.configPath ?? path.join(os.homedir(), '.herdr-web', 'archived.json');
    this.loadFromDisk();
  }

  private paneKey(machineId: string, paneId: string): string {
    return `${machineId}\0${paneId}`;
  }

  private loadFromDisk(): void {
    try {
      if (!fs.existsSync(this.configPath)) {
        return;
      }
      const raw = fs.readFileSync(this.configPath, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const archived = parsed?.archived;
      const blocked = parsed?.archivedWhileBlocked;
      if (!archived || typeof archived !== 'object' || Array.isArray(archived)) {
        return;
      }
      for (const [rawMachineId, rawPaneIds] of Object.entries(
        archived as Record<string, unknown>,
      )) {
        const machineId = rawMachineId.trim();
        if (!machineId || !Array.isArray(rawPaneIds)) continue;
        const seen = new Set<string>();
        const uniquePaneIds: string[] = [];
        for (const item of rawPaneIds) {
          if (typeof item !== 'string') continue;
          const paneId = item.trim();
          if (!paneId || seen.has(paneId)) continue;
          seen.add(paneId);
          uniquePaneIds.push(paneId);
        }
        if (uniquePaneIds.length > 0) {
          this.archivedByMachine.set(machineId, uniquePaneIds);
          const ids = blocked && typeof blocked === 'object'
            ? (blocked as Record<string, unknown>)[rawMachineId]
            : undefined;
          if (Array.isArray(ids)) {
            for (const id of ids) {
              if (seen.has(id)) this.lastStatusByPane.set(this.paneKey(machineId, id), 'blocked');
            }
          }
        }
      }
    } catch {
      // Ignore missing or unreadable archive config
    }
  }

  private persist(): void {
    const dir = path.dirname(this.configPath);
    fs.mkdirSync(dir, { recursive: true });
    const archived: Record<string, string[]> = Object.create(null);
    const archivedWhileBlocked: Record<string, string[]> = Object.create(null);
    for (const [machineId, paneIds] of this.archivedByMachine.entries()) {
      if (paneIds.length > 0) {
        archived[machineId] = [...paneIds];
        const blocked = paneIds.filter(
          (id) => this.lastStatusByPane.get(this.paneKey(machineId, id)) === 'blocked',
        );
        if (blocked.length) archivedWhileBlocked[machineId] = blocked;
      }
    }
    const data: PersistedArchiveConfig = { archived, archivedWhileBlocked };
    fs.writeFileSync(this.configPath, JSON.stringify(data, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    });
  }

  getArchived(machineId: string): string[] {
    const key = typeof machineId === 'string' ? machineId.trim() : '';
    if (!key) return [];
    const list = this.archivedByMachine.get(key);
    return list ? [...list] : [];
  }

  setArchived(
    machineId: string,
    paneId: string,
    archived: boolean,
    currentStatus?: string,
  ): { changed: boolean; archivedPaneIds: string[] } {
    const mid = typeof machineId === 'string' ? machineId.trim() : '';
    const pid = typeof paneId === 'string' ? paneId.trim() : '';
    if (!mid || !pid) {
      return { changed: false, archivedPaneIds: this.getArchived(mid) };
    }

    if (currentStatus?.trim()) {
      this.lastStatusByPane.set(this.paneKey(mid, pid), currentStatus.trim().toLowerCase());
    }

    const current = this.archivedByMachine.get(mid) ?? [];
    const idx = current.indexOf(pid);
    let changed = false;

    if (archived) {
      if (idx === -1) {
        this.archivedByMachine.set(mid, [...current, pid]);
        changed = true;
      }
    } else if (idx !== -1) {
      const next = current.filter((id) => id !== pid);
      if (next.length > 0) {
        this.archivedByMachine.set(mid, next);
      } else {
        this.archivedByMachine.delete(mid);
      }
      changed = true;
    }

    if (changed) {
      this.persist();
    }

    return { changed, archivedPaneIds: this.getArchived(mid) };
  }

  reconcileSnapshot(
    machineId: string,
    snapshot: HerdrSnapshot | null,
  ): { changed: boolean; autoRestoredPaneIds: string[]; archivedPaneIds: string[] } {
    const mid = typeof machineId === 'string' ? machineId.trim() : '';
    // Guard against transient empty snapshots (e.g. during Herdr reconnects) so we never wipe archives
    if (!snapshot || !mid || !Array.isArray(snapshot.panes) || snapshot.panes.length === 0) {
      return {
        changed: false,
        autoRestoredPaneIds: [],
        archivedPaneIds: this.getArchived(mid),
      };
    }

    const agentByPaneId = new Map<string, HerdrAgent>();
    for (const agent of snapshot.agents ?? []) {
      if (agent?.pane_id) {
        agentByPaneId.set(agent.pane_id, agent);
      }
    }

    const livePaneStatus = new Map<string, string>();
    const prevPaneStatus = new Map<string, string | undefined>();
    for (const pane of snapshot.panes) {
      const paneId = pane.pane_id ?? pane.id;
      if (!paneId) continue;
      const agent = agentByPaneId.get(paneId);
      const status = (
        pane.agent_status ??
        agent?.agent_status ??
        agent?.status ??
        ''
      ).trim().toLowerCase();
      const key = this.paneKey(mid, paneId);
      prevPaneStatus.set(paneId, this.lastStatusByPane.get(key));
      if (status) this.lastStatusByPane.set(key, status);
      livePaneStatus.set(paneId, status);
    }

    if (!livePaneStatus.size) {
      return { changed: false, autoRestoredPaneIds: [], archivedPaneIds: this.getArchived(mid) };
    }

    // Prune status cache entries for closed panes on this machine
    const keyPrefix = `${mid}\0`;
    for (const key of this.lastStatusByPane.keys()) {
      if (key.startsWith(keyPrefix) && !livePaneStatus.has(key.slice(keyPrefix.length))) {
        this.lastStatusByPane.delete(key);
      }
    }

    const current = this.archivedByMachine.get(mid);
    if (!current || current.length === 0) {
      return {
        changed: false,
        autoRestoredPaneIds: [],
        archivedPaneIds: [],
      };
    }

    const nextArchived: string[] = [];
    const autoRestoredPaneIds: string[] = [];
    let changed = false;
    let leftBlocked = false;

    for (const paneId of current) {
      if (!livePaneStatus.has(paneId)) {
        changed = true;
      } else {
        const nextStatus = livePaneStatus.get(paneId) ?? '';
        const prevStatus = prevPaneStatus.get(paneId);
        // Auto-restore only when an archived pane genuinely transitions INTO 'blocked'
        // (so deliberately archiving an already-blocked pane keeps it archived until a new block occurs).
        if (nextStatus === 'blocked' && prevStatus !== 'blocked') {
          autoRestoredPaneIds.push(paneId);
          changed = true;
        } else {
          if (nextStatus && nextStatus !== 'blocked' && prevStatus === 'blocked') {
            leftBlocked = true;
          }
          nextArchived.push(paneId);
        }
      }
    }

    if (changed) {
      if (nextArchived.length > 0) {
        this.archivedByMachine.set(mid, nextArchived);
      } else {
        this.archivedByMachine.delete(mid);
      }
    }
    if (changed || leftBlocked) this.persist();

    return {
      changed,
      autoRestoredPaneIds,
      archivedPaneIds: [...nextArchived],
    };
  }
}
