import { randomUUID } from 'node:crypto';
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
  private archivedByMachine = new Map<string, string[]>();
  private readonly blockedByMachine = new Map<string, Set<string>>();

  constructor(options: ArchiveManagerOptions = {}) {
    this.configPath =
      options.configPath ?? path.join(os.homedir(), '.herdr-web', 'archived.json');
    this.loadFromDisk();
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
          const ids =
            blocked && typeof blocked === 'object' && !Array.isArray(blocked)
              ? (blocked as Record<string, unknown>)[rawMachineId]
              : undefined;
          if (Array.isArray(ids)) {
            const blockedSet = new Set<string>();
            for (const id of ids) {
              if (typeof id !== 'string') continue;
              const trimmed = id.trim();
              if (seen.has(trimmed)) blockedSet.add(trimmed);
            }
            if (blockedSet.size > 0) {
              this.blockedByMachine.set(machineId, blockedSet);
            }
          }
        }
      }
    } catch {
      // Ignore missing or unreadable archive config
    }
  }

  private persist(mid: string, next: string[], nextBlocked: Set<string>): void {
    const pending = new Map(this.archivedByMachine);
    if (next.length > 0) pending.set(mid, next);
    else pending.delete(mid);

    const archived: Record<string, string[]> = Object.create(null);
    const archivedWhileBlocked: Record<string, string[]> = Object.create(null);
    for (const [machineId, paneIds] of pending) {
      archived[machineId] = [...paneIds];
      const blocked = machineId === mid ? nextBlocked : this.blockedByMachine.get(machineId);
      const ids = paneIds.filter((id) => blocked?.has(id));
      if (ids.length > 0) archivedWhileBlocked[machineId] = ids;
    }

    const data: PersistedArchiveConfig = { archived, archivedWhileBlocked };
    // Publish in-memory state only after atomic replacement succeeds so failed writes can be retried.
    const temp = `${this.configPath}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
      fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });
      fs.renameSync(temp, this.configPath);
    } catch (error) {
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        // Cleanup must not mask the original write failure.
      }
      throw new Error('Could not save session archives. Check disk space and permissions.', {
        cause: error,
      });
    }
    this.archivedByMachine = pending;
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

    const current = this.archivedByMachine.get(mid) ?? [];
    const changed = current.includes(pid) !== archived;
    const blocked = new Set(this.blockedByMachine.get(mid));
    const wasBlocked = blocked.has(pid);
    const status = currentStatus?.trim().toLowerCase();
    if (status === 'blocked') blocked.add(pid);
    else if (status) blocked.delete(pid);

    if (changed) {
      const next = archived ? [...current, pid] : current.filter((id) => id !== pid);
      this.persist(mid, next, blocked);
    } else if (archived && wasBlocked !== blocked.has(pid)) {
      this.persist(mid, current, blocked);
    }
    this.blockedByMachine.set(mid, blocked);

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

    const live = new Set<string>();
    const previous = this.blockedByMachine.get(mid);
    const blocked = new Set<string>();
    for (const pane of snapshot.panes) {
      const paneId = pane.pane_id ?? pane.id;
      if (!paneId) continue;
      const agent = agentByPaneId.get(paneId);
      const status = (
        pane.agent_status ??
        agent?.agent_status ??
        agent?.status ??
        ''
      )
        .trim()
        .toLowerCase();
      live.add(paneId);
      if (status === 'blocked' || (!status && previous?.has(paneId))) {
        blocked.add(paneId);
      }
    }

    if (live.size === 0) {
      return {
        changed: false,
        autoRestoredPaneIds: [],
        archivedPaneIds: this.getArchived(mid),
      };
    }

    const current = this.archivedByMachine.get(mid) ?? [];
    const nextArchived: string[] = [];
    const autoRestoredPaneIds: string[] = [];
    let leftBlocked = false;

    for (const paneId of current) {
      if (!live.has(paneId)) continue;
      if (blocked.has(paneId) && !previous?.has(paneId)) {
        autoRestoredPaneIds.push(paneId);
      } else {
        if (!blocked.has(paneId) && previous?.has(paneId)) {
          leftBlocked = true;
        }
        nextArchived.push(paneId);
      }
    }

    const changed = nextArchived.length !== current.length;
    if (changed || leftBlocked) {
      this.persist(mid, nextArchived, blocked);
    }
    this.blockedByMachine.set(mid, blocked);

    return {
      changed,
      autoRestoredPaneIds,
      archivedPaneIds: [...nextArchived],
    };
  }
}
