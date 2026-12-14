import fs from 'node:fs';
import path from 'node:path';
import { hasTranscriptAdapterFor } from './transcript-reader.js';
import type { AgentDescriptor, HerdrSnapshot, IHerdrClient } from './types.js';

interface CuratedAgentMetadata {
  label: string;
  description: string;
  command: string;
  probeCommands?: string[];
}

const CURATED_AGENTS: Record<string, CuratedAgentMetadata> = {
  claude: { label: 'Claude Code', description: 'Anthropic agent', command: 'claude' },
  codex: { label: 'Codex CLI', description: 'OpenAI agent', command: 'codex' },
  copilot: { label: 'Copilot CLI', description: 'GitHub agent', command: 'copilot' },
  gemini: { label: 'Gemini CLI', description: 'Google agent', command: 'gemini' },
  opencode: { label: 'OpenCode', description: 'Open-source agent', command: 'opencode' },
  cursor: {
    label: 'Cursor Agent',
    description: 'Cursor CLI',
    command: 'cursor',
    probeCommands: ['cursor-agent', 'cursor'],
  },
  kimi: { label: 'Kimi CLI', description: 'Moonshot agent', command: 'kimi' },
  qwen: { label: 'Qwen Code', description: 'Alibaba agent', command: 'qwen' },
  grok: { label: 'Grok CLI', description: 'xAI agent', command: 'grok' },
  devin: { label: 'Devin CLI', description: 'Cognition agent', command: 'devin' },
  cline: { label: 'Cline', description: 'Autonomous agent', command: 'cline' },
  droid: { label: 'Factory Droid', description: 'Factory agent', command: 'droid' },
  amp: { label: 'Amp', description: 'Sourcegraph agent', command: 'amp' },
  kiro: { label: 'Kiro CLI', description: 'AWS agent', command: 'kiro' },
  pi: { label: 'Pi', description: 'Coding agent', command: 'pi' },
  kilo: { label: 'Kilo Code', description: 'Coding agent', command: 'kilo' },
  hermes: { label: 'Hermes', description: 'Coding agent', command: 'hermes' },
  qodercli: { label: 'Qoder CLI', description: 'Coding agent', command: 'qodercli' },
  letta: { label: 'Letta Code', description: 'Memory agent', command: 'letta' },
  agy: { label: 'Agy', description: 'Coding agent', command: 'agy' },
  maki: { label: 'Maki', description: 'Coding agent', command: 'maki' },
  muse: { label: 'Muse', description: 'Coding agent', command: 'muse' },
};

const BUILTIN_FALLBACK_AGENT_IDS = ['claude', 'codex', 'copilot'] as const;

const PRIORITY_ORDER = [
  'claude',
  'codex',
  'copilot',
  'gemini',
  'opencode',
  'cursor',
  'kimi',
  'qwen',
  'grok',
  'devin',
  'cline',
] as const;

const PRIORITY_INDEX = new Map<string, number>(
  PRIORITY_ORDER.map((id, idx) => [id, idx]),
);

const SAFE_AGENT_KIND_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function isSafeAgentKind(raw: string): boolean {
  return SAFE_AGENT_KIND_RE.test(raw);
}

function formatUnknownAgentLabel(id: string): string {
  return id
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function resolveAgentMetadata(id: string): CuratedAgentMetadata {
  const curated = CURATED_AGENTS[id];
  if (curated) {
    return curated;
  }
  return {
    label: formatUnknownAgentLabel(id) || id,
    description: 'Herdr agent',
    command: id,
  };
}

const LOCAL_PROBE_TTL_MS = 30_000;
const localProbeCache = new Map<string, { installed: boolean; checkedAt: number; pathEnv: string }>();

function checkSingleLocalCommand(command: string, pathDirs: string[]): boolean {
  const isWin = process.platform === 'win32';
  const extensions = isWin ? ['.exe', '.cmd', '.bat', ''] : [''];

  for (const dir of pathDirs) {
    if (!dir) continue;
    for (const ext of extensions) {
      const candidate = path.join(dir, `${command}${ext}`);
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) continue;
        if (!isWin) {
          fs.accessSync(candidate, fs.constants.X_OK);
        }
        return true;
      } catch {
        // Continue probing
      }
    }
  }
  return false;
}

export function probeLocalCommandInstalled(commands: string[]): boolean {
  if (commands.length === 0) return false;
  const pathEnv = process.env.PATH ?? '';
  const now = Date.now();
  const pathDirs = pathEnv
    .split(path.delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);

  for (const rawCmd of commands) {
    const cmd = rawCmd.trim();
    if (!cmd || !isSafeAgentKind(cmd)) continue;
    const cached = localProbeCache.get(cmd);
    if (cached && cached.pathEnv === pathEnv && now - cached.checkedAt < LOCAL_PROBE_TTL_MS) {
      if (cached.installed) return true;
      continue;
    }
    const installed = checkSingleLocalCommand(cmd, pathDirs);
    localProbeCache.set(cmd, { installed, checkedAt: now, pathEnv });
    if (installed) return true;
  }

  return false;
}

function collectRunningAgentCounts(snapshot: HerdrSnapshot | null): Map<string, number> {
  const counts = new Map<string, number>();
  if (!snapshot) return counts;

  const paneAgentById = new Map<string, string>();
  const increment = (id: string) => {
    counts.set(id, (counts.get(id) ?? 0) + 1);
  };

  for (const pane of snapshot.panes ?? []) {
    const rawAgent =
      (typeof pane.agent_session?.agent === 'string' && pane.agent_session.agent) ||
      (typeof pane.agent === 'string' && pane.agent) ||
      (typeof pane.display_agent === 'string' && pane.display_agent) ||
      '';
    const normalized = rawAgent.trim().toLowerCase();
    if (!normalized || normalized === 'shell' || !isSafeAgentKind(normalized)) continue;
    const paneId = pane.pane_id ?? pane.id;
    if (paneId) {
      paneAgentById.set(paneId, normalized);
    } else {
      increment(normalized);
    }
  }

  for (const agent of snapshot.agents ?? []) {
    const rawAgent =
      (typeof agent.kind === 'string' && agent.kind) ||
      (typeof agent.agent === 'string' && agent.agent) ||
      (typeof agent.name === 'string' && agent.name) ||
      '';
    const normalized = rawAgent.trim().toLowerCase();
    if (!normalized || normalized === 'shell' || !isSafeAgentKind(normalized)) continue;
    if (agent.pane_id) {
      if (!paneAgentById.has(agent.pane_id)) {
        paneAgentById.set(agent.pane_id, normalized);
      }
    } else {
      increment(normalized);
    }
  }

  for (const id of paneAgentById.values()) {
    increment(id);
  }

  return counts;
}

export async function discoverMachineAgents(opts: {
  machineId: string;
  isLocal: boolean;
  client: IHerdrClient;
  snapshot: HerdrSnapshot | null;
  probeLocalCommand?: (cmds: string[]) => boolean;
}): Promise<AgentDescriptor[]> {
  const sourceById = new Map<string, 'manifest' | 'builtin'>();

  if (typeof opts.client.listAgentManifests === 'function') {
    try {
      const manifests = await opts.client.listAgentManifests();
      for (const entry of manifests) {
        const id = typeof entry?.agent === 'string' ? entry.agent.trim().toLowerCase() : '';
        if (!id || id === 'shell' || !isSafeAgentKind(id)) continue;
        sourceById.set(id, 'manifest');
      }
    } catch {
      // Fall back to built-in defaults below
    }
  }

  if (sourceById.size === 0) {
    for (const id of BUILTIN_FALLBACK_AGENT_IDS) {
      sourceById.set(id, 'builtin');
    }
  }

  const runningCounts = collectRunningAgentCounts(opts.snapshot);
  for (const runningId of runningCounts.keys()) {
    if (!sourceById.has(runningId)) {
      sourceById.set(runningId, 'builtin');
    }
  }

  const probeFn = opts.probeLocalCommand ?? probeLocalCommandInstalled;
  const descriptors: AgentDescriptor[] = [];

  for (const [id, source] of sourceById.entries()) {
    const meta = resolveAgentMetadata(id);
    const probeCommands = meta.probeCommands ?? [meta.command];
    const runningCount = runningCounts.get(id) ?? 0;
    const installed = runningCount > 0 || (opts.isLocal && probeFn(probeCommands));

    descriptors.push({
      id,
      label: meta.label,
      description: meta.description,
      command: meta.command,
      installed,
      runningCount,
      hasTranscriptAdapter: hasTranscriptAdapterFor(id),
      source,
    });
  }

  descriptors.sort((a, b) => {
    const aTier = a.runningCount > 0 || a.installed ? 0 : 1;
    const bTier = b.runningCount > 0 || b.installed ? 0 : 1;
    if (aTier !== bTier) return aTier - bTier;

    const aPrio = PRIORITY_INDEX.get(a.id) ?? Number.MAX_SAFE_INTEGER;
    const bPrio = PRIORITY_INDEX.get(b.id) ?? Number.MAX_SAFE_INTEGER;
    if (aPrio !== bPrio) return aPrio - bPrio;

    return a.id.localeCompare(b.id);
  });

  return descriptors;
}
