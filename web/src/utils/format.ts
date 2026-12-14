import type { AgentStatus, PaneInfo, TabInfo } from '../types';

export function basenamePath(cwd?: string): string {
  if (!cwd) return '';
  const trimmed = cwd.replace(/[\\/]+$/, '');
  if (!trimmed) return cwd;
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

export type AgentBrand = 'claude' | 'codex' | 'copilot' | 'shell';

export interface AgentMeta {
  brand: AgentBrand;
  label: string;
  badgeClass: string;
}

export function getAgentMeta(pane: Pick<PaneInfo, 'agent' | 'display_agent' | 'terminal_title_stripped'>): AgentMeta {
  const raw = (pane.display_agent || pane.agent || '').trim().toLowerCase();
  const title = (pane.terminal_title_stripped || '').toLowerCase();
  const probe = raw || title;

  if (probe.includes('claude')) {
    return {
      brand: 'claude',
      label: 'Claude',
      badgeClass: 'bg-violet-500/15 text-violet-300 border border-violet-500/25',
    };
  }
  if (probe.includes('codex')) {
    return {
      brand: 'codex',
      label: 'Codex',
      badgeClass: 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/25',
    };
  }
  if (probe.includes('copilot')) {
    return {
      brand: 'copilot',
      label: 'Copilot',
      badgeClass: 'bg-sky-500/15 text-sky-300 border border-sky-500/25',
    };
  }
  if (raw) {
    const capitalized = raw.charAt(0).toUpperCase() + raw.slice(1);
    return {
      brand: 'shell',
      label: capitalized,
      badgeClass: 'bg-zinc-500/15 text-zinc-300 border border-zinc-500/25',
    };
  }
  return {
    brand: 'shell',
    label: 'Shell',
    badgeClass: 'bg-zinc-800/90 text-zinc-400 border border-white/10',
  };
}

export interface StatusMeta {
  status: AgentStatus;
  label: string;
  shortLabel: string;
  dotClass: string;
  pillClass: string;
  pulse: boolean;
}

export function getStatusMeta(status?: AgentStatus): StatusMeta {
  switch (status) {
    case 'blocked':
      return {
        status: 'blocked',
        label: 'Needs input',
        shortLabel: 'Input',
        dotClass: 'bg-amber-400',
        pillClass: 'bg-amber-500/15 text-amber-300 border border-amber-500/30',
        pulse: true,
      };
    case 'working':
      return {
        status: 'working',
        label: 'Working',
        shortLabel: 'Working',
        dotClass: 'bg-emerald-400',
        pillClass: 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/25',
        pulse: true,
      };
    case 'done':
      return {
        status: 'done',
        label: 'Done',
        shortLabel: 'Done',
        dotClass: 'bg-emerald-400',
        pillClass: 'bg-emerald-500/10 text-emerald-300 border border-emerald-500/20',
        pulse: false,
      };
    case 'idle':
      return {
        status: 'idle',
        label: 'Idle',
        shortLabel: 'Idle',
        dotClass: 'bg-zinc-500',
        pillClass: 'bg-zinc-800/80 text-zinc-400 border border-white/10',
        pulse: false,
      };
    default:
      return {
        status: 'unknown',
        label: 'Ready',
        shortLabel: 'Ready',
        dotClass: 'bg-zinc-600',
        pillClass: 'bg-zinc-800/70 text-zinc-400 border border-white/10',
        pulse: false,
      };
  }
}

const GENERIC_TITLES = new Set([
  'claude',
  'claude code',
  'codex',
  'codex cli',
  'copilot',
  'copilot cli',
  'github copilot',
  'pwsh',
  'pwsh.exe',
  'powershell',
  'powershell.exe',
  'windows powershell',
  'cmd',
  'cmd.exe',
  'command prompt',
  'bash',
  'zsh',
  'sh',
  'fish',
  'terminal',
  'shell',
]);

function isGenericTitle(raw: string, agent?: string): boolean {
  const normalized = raw.trim().toLowerCase().replace(/^[^\p{L}\p{N}]+/u, '');
  if (!normalized) return true;
  if (GENERIC_TITLES.has(normalized)) return true;
  if (agent && normalized === agent.trim().toLowerCase()) return true;
  return false;
}

export interface PaneDisplayInfo {
  title: string;
  subtitle: string | null;
  tabLabel: string | null;
}

export function getPaneDisplayInfo(pane: PaneInfo, tab?: TabInfo): PaneDisplayInfo {
  const tabLabel = tab?.label?.trim() || null;
  const rawTermTitle = (pane.terminal_title_stripped?.trim() || pane.terminal_title?.trim() || '')
    .replace(/^[✳◐●○⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏\s]+/, '')
    .trim();
  const specificTermTitle =
    rawTermTitle && !isGenericTitle(rawTermTitle, pane.display_agent || pane.agent)
      ? rawTermTitle
      : null;
  const folder = basenamePath(pane.cwd);

  if (tabLabel) {
    const subtitle =
      specificTermTitle && specificTermTitle.toLowerCase() !== tabLabel.toLowerCase()
        ? specificTermTitle
        : null;
    return { title: tabLabel, subtitle, tabLabel };
  }

  if (specificTermTitle) {
    return { title: specificTermTitle, subtitle: null, tabLabel: null };
  }

  if (folder) {
    return { title: folder, subtitle: rawTermTitle || null, tabLabel: null };
  }

  return {
    title: rawTermTitle || `Pane ${pane.pane_id.slice(0, 6)}`,
    subtitle: null,
    tabLabel: null,
  };
}

export function getPaneTitle(pane: PaneInfo, tab?: TabInfo): string {
  return getPaneDisplayInfo(pane, tab).title;
}

export const KEY_TO_ANSI: Record<string, string> = {
  Escape: '\x1b',
  Tab: '\t',
  'Shift+Tab': '\x1b[Z',
  'Ctrl+C': '\x03',
  'Ctrl+D': '\x04',
  'Ctrl+Z': '\x1a',
  Up: '\x1b[A',
  Down: '\x1b[B',
  Right: '\x1b[C',
  Left: '\x1b[D',
  Enter: '\r',
  Backspace: '\x7f',
  PageUp: '\x1b[5~',
  PageDown: '\x1b[6~',
  y: 'y',
  n: 'n',
  '1': '1',
  '2': '2',
  '3': '3',
};

export function formatRelativeTime(ts?: number): string {
  if (!ts) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 3) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  return `${Math.floor(diffHours / 24)}d ago`;
}
