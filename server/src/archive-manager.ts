import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HerdrAgent, HerdrSnapshot } from './types.js';

export interface ArchiveManagerOptions {
  configPath?: string;
}

interface PersistedArchiveConfig {
  archived: Record<string, string[]>;
}

export class ArchiveManager {
  private readonly configPath: string;
  private readonly archivedByMachine = new Map<string, string[]>();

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
        }
      }
    } catch {
      // Ignore missing or unreadable archive config
    }
  }

  private persist(): void {
    const dir = path.dirname(this.configPath);
    fs.mkdirSync(dir, { recursive: true });
    const archived: Record<string, string[]> = {};
    for (const [machineId, paneIds] of this.archivedByMachine.entries()) {
      if (paneIds.length > 0) {
        archived[machineId] = [...paneIds];
      }
    }
    const data: PersistedArchiveConfig = { archived };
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
  ): { changed: boolean; archivedPaneIds: string[] } {
    const mid = typeof machineId === 'string' ? machineId.trim() : '';
    const pid = typeof paneId === 'string' ? paneId.trim() : '';
    if (!mid || !pid) {
      return { changed: false, archivedPaneIds: this.getArchived(mid) };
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
    if (!snapshot || !mid) {
      return {
        changed: false,
        autoRestoredPaneIds: [],
        archivedPaneIds: this.getArchived(mid),
      };
    }

    const current = this.archivedByMachine.get(mid);
    if (!current || current.length === 0) {
      return {
        changed: false,
        autoRestoredPaneIds: [],
        archivedPaneIds: [],
      };
    }

    const agentByPaneId = new Map<string, HerdrAgent>();
    for (const agent of snapshot.agents ?? []) {
      if (agent?.pane_id) {
        agentByPaneId.set(agent.pane_id, agent);
      }
    }

    const livePaneStatus = new Map<string, string>();
    for (const pane of snapshot.panes ?? []) {
      const paneId = pane.pane_id ?? pane.id;
      if (!paneId) continue;
      const agent = agentByPaneId.get(paneId);
      const status = (
        pane.agent_status ??
        agent?.agent_status ??
        agent?.status ??
        ''
      ).toLowerCase();
      livePaneStatus.set(paneId, status);
    }

    const nextArchived: string[] = [];
    const autoRestoredPaneIds: string[] = [];
    let changed = false;

    for (const paneId of current) {
      if (!livePaneStatus.has(paneId)) {
        changed = true;
      } else if (livePaneStatus.get(paneId) === 'blocked') {
        autoRestoredPaneIds.push(paneId);
        changed = true;
      } else {
        nextArchived.push(paneId);
      }
    }

    if (changed) {
      if (nextArchived.length > 0) {
        this.archivedByMachine.set(mid, nextArchived);
      } else {
        this.archivedByMachine.delete(mid);
      }
      this.persist();
    }

    return {
      changed,
      autoRestoredPaneIds,
      archivedPaneIds: [...nextArchived],
    };
  }
}
