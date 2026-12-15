import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  Columns2,
  Folder,
  Loader2,
  Rows2,
  Search,
  Server,
  Sparkles,
  Terminal,
  X,
} from 'lucide-react';
import { api } from '../api';
import type {
  AgentDescriptor,
  CreateSessionAgentKind,
  FolderEntry,
  PaneInfo,
  WorkspaceInfo,
} from '../types';
import { basenamePath, getAgentTheme } from '../utils/format';

interface NewSessionModalProps {
  open: boolean;
  machineId: string;
  machineLabel: string;
  activePane: PaneInfo | null;
  workspaces: WorkspaceInfo[];
  defaultWorkspaceId?: string | null;
  onClose: () => void;
  onCreated: (paneId?: string, agentKind?: CreateSessionAgentKind) => void;
}

type PlacementMode = 'tab' | 'workspace' | 'split';

const FALLBACK_AGENTS: AgentDescriptor[] = [
  {
    id: 'claude',
    label: 'Claude Code',
    description: 'Anthropic agent',
    command: 'claude',
    installed: true,
    runningCount: 0,
    hasTranscriptAdapter: true,
    source: 'builtin',
  },
  {
    id: 'codex',
    label: 'Codex CLI',
    description: 'OpenAI agent',
    command: 'codex',
    installed: true,
    runningCount: 0,
    hasTranscriptAdapter: true,
    source: 'builtin',
  },
  {
    id: 'copilot',
    label: 'Copilot CLI',
    description: 'GitHub agent',
    command: 'copilot',
    installed: true,
    runningCount: 0,
    hasTranscriptAdapter: true,
    source: 'builtin',
  },
];

const CORE_AGENT_IDS = ['claude', 'codex', 'copilot'] as const;
const MAX_PRIMARY_AI_AGENTS = 5;
const MIN_PRIMARY_AI_AGENTS = 3;

function partitionAgents(allAgents: AgentDescriptor[]): {
  primaryAgents: AgentDescriptor[];
  extraAgents: AgentDescriptor[];
} {
  const aiAgents = allAgents.filter((a) => a.id.trim().toLowerCase() !== 'shell');
  const primary: AgentDescriptor[] = [];
  const seen = new Set<string>();

  const add = (agent: AgentDescriptor | undefined) => {
    if (!agent) return;
    const key = agent.id.toLowerCase();
    if (seen.has(key) || primary.length >= MAX_PRIMARY_AI_AGENTS) return;
    seen.add(key);
    primary.push(agent);
  };

  const corePresent = CORE_AGENT_IDS.map((id) =>
    aiAgents.find((a) => a.id.toLowerCase() === id)
  ).filter((a): a is AgentDescriptor => Boolean(a));

  const installedOrActive = aiAgents.filter((a) => a.installed || a.runningCount > 0);
  const installedCore = corePresent.filter((a) => a.installed || a.runningCount > 0);
  const otherInstalled = installedOrActive.filter(
    (a) => !CORE_AGENT_IDS.includes(a.id.toLowerCase() as (typeof CORE_AGENT_IDS)[number])
  );

  for (const agent of installedCore) add(agent);
  for (const agent of otherInstalled) {
    const remainingCoreCount = corePresent.filter((c) => !seen.has(c.id.toLowerCase())).length;
    if (primary.length + remainingCoreCount >= MAX_PRIMARY_AI_AGENTS) break;
    add(agent);
  }

  for (const agent of corePresent) add(agent);
  for (const agent of otherInstalled) add(agent);

  if (primary.length < MIN_PRIMARY_AI_AGENTS) {
    for (const agent of aiAgents) {
      if (primary.length >= MIN_PRIMARY_AI_AGENTS) break;
      add(agent);
    }
  }

  const extra = aiAgents.filter((a) => !seen.has(a.id.toLowerCase()));
  return { primaryAgents: primary, extraAgents: extra };
}

export function NewSessionModal({
  open,
  machineId,
  machineLabel,
  activePane,
  workspaces,
  defaultWorkspaceId,
  onClose,
  onCreated,
}: NewSessionModalProps) {
  const [agentKind, setAgentKind] = useState<CreateSessionAgentKind>('claude');
  const [useCustomAgent, setUseCustomAgent] = useState(false);
  const [customCommand, setCustomCommand] = useState('');
  const [moreAgentsOpen, setMoreAgentsOpen] = useState(false);
  const [agentFilter, setAgentFilter] = useState('');

  const [mode, setMode] = useState<PlacementMode>('tab');
  const [splitDirection, setSplitDirection] = useState<'right' | 'down'>('right');
  const [workspaceId, setWorkspaceId] = useState<string>('');
  const [cwd, setCwd] = useState('');
  const [label, setLabel] = useState('');
  const [agentArgs, setAgentArgs] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);

  const [agents, setAgents] = useState<AgentDescriptor[]>(FALLBACK_AGENTS);
  const [loadingAgents, setLoadingAgents] = useState(false);
  const [folders, setFolders] = useState<FolderEntry[]>([]);
  const [loadingFolders, setLoadingFolders] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Keep latest activePane/workspaces in a ref so periodic live snapshot refreshes
  // never reset the user's selected folder, label, or form inputs while the modal is open.
  const latestRef = useRef({ activePane, workspaces, defaultWorkspaceId });
  latestRef.current = { activePane, workspaces, defaultWorkspaceId };

  useEffect(() => {
    if (!open) return;
    const {
      activePane: currentPane,
      workspaces: currentWorkspaces,
      defaultWorkspaceId: initialWorkspaceId,
    } = latestRef.current;
    const initialCwd = currentPane?.cwd ?? '';

    setError(null);
    setMode(currentWorkspaces.length === 0 ? 'workspace' : 'tab');
    setCwd(initialCwd);
    setLabel('');
    setAgentArgs('');
    setShowAdvanced(false);
    setMoreAgentsOpen(false);
    setAgentFilter('');
    setUseCustomAgent(false);
    setCustomCommand('');
    setWorkspaceId(
      initialWorkspaceId || currentPane?.workspace_id || currentWorkspaces[0]?.workspace_id || ''
    );

    let cancelled = false;
    setLoadingFolders(true);
    setLoadingAgents(true);

    api
      .getFolders(machineId)
      .then((res) => {
        if (cancelled) return;
        const list = Array.isArray(res?.folders) ? res.folders : [];
        setFolders(list);
        if (!initialCwd && list.length > 0) {
          const active = list.find((f) => f.active) ?? list[0];
          setCwd((cur) => cur || active.path);
        }
      })
      .catch(() => {
        if (!cancelled) setFolders([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingFolders(false);
      });

    api
      .getAgents(machineId)
      .then((res) => {
        if (cancelled) return;
        const list = Array.isArray(res?.agents) ? res.agents.filter((a) => a && a.id) : [];
        setAgents(list.length > 0 ? list : FALLBACK_AGENTS);
      })
      .catch(() => {
        if (!cancelled) setAgents(FALLBACK_AGENTS);
      })
      .finally(() => {
        if (!cancelled) setLoadingAgents(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, machineId]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const { primaryAgents, extraAgents } = useMemo(() => partitionAgents(agents), [agents]);

  const filteredExtraAgents = useMemo(() => {
    const q = agentFilter.trim().toLowerCase();
    if (!q) return extraAgents;
    return extraAgents.filter(
      (a) =>
        a.id.toLowerCase().includes(q) ||
        a.label.toLowerCase().includes(q) ||
        a.command.toLowerCase().includes(q) ||
        a.description.toLowerCase().includes(q)
    );
  }, [extraAgents, agentFilter]);

  const folderChips = useMemo(() => {
    const seen = new Set<string>();
    const list: FolderEntry[] = [];
    for (const f of folders) {
      const norm = f.path.trim();
      if (!norm || seen.has(norm.toLowerCase())) continue;
      seen.add(norm.toLowerCase());
      list.push(f);
    }
    if (activePane?.cwd && !seen.has(activePane.cwd.trim().toLowerCase())) {
      list.unshift({
        path: activePane.cwd,
        name: basenamePath(activePane.cwd) || activePane.cwd,
        active: true,
      });
    }
    return list;
  }, [folders, activePane?.cwd]);

  if (!open) return null;

  const trimmedCustom = customCommand.trim();
  const effectiveAgentKind = useCustomAgent ? trimmedCustom : agentKind;
  const isShellSelected = !useCustomAgent && effectiveAgentKind === 'shell';

  const selectedDescriptor = !useCustomAgent
    ? agents.find((a) => a.id.toLowerCase() === effectiveAgentKind.toLowerCase())
    : undefined;
  const selectedTheme = getAgentTheme(effectiveAgentKind || 'shell');
  const selectedDisplayName = isShellSelected
    ? 'Shell'
    : useCustomAgent
      ? trimmedCustom
        ? selectedTheme.displayName
        : 'Custom CLI'
      : selectedDescriptor?.label || selectedTheme.displayName;

  const selectedExtraAgent = !useCustomAgent
    ? extraAgents.find((a) => a.id.toLowerCase() === agentKind.toLowerCase())
    : undefined;
  const hasDrawerSelection = Boolean(selectedExtraAgent || (useCustomAgent && trimmedCustom));
  const shellTheme = getAgentTheme('shell');

  const handleSelectAgent = (id: string) => {
    setUseCustomAgent(false);
    setAgentKind(id);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || !effectiveAgentKind) return;
    setSubmitting(true);
    setError(null);

    try {
      const parsedArgs =
        effectiveAgentKind !== 'shell'
          ? agentArgs
              .trim()
              .split(/\s+/)
              .filter(Boolean)
          : [];

      const res = await api.createSession({
        machine: machineId,
        mode,
        workspaceId: mode === 'tab' ? workspaceId || undefined : undefined,
        targetPaneId: mode === 'split' ? activePane?.pane_id : undefined,
        direction: mode === 'split' ? splitDirection : undefined,
        cwd: cwd.trim() || undefined,
        label: label.trim() || undefined,
        agentKind: effectiveAgentKind,
        args: parsedArgs.length > 0 ? parsedArgs : undefined,
      });

      onCreated(res.paneId, effectiveAgentKind);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create session');
    } finally {
      setSubmitting(false);
    }
  };

  const scrollFieldIntoView = (el: HTMLElement) => {
    window.setTimeout(() => {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 140);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="New session"
      className="modal-viewport z-50 flex items-end justify-center bg-black/75 p-0 backdrop-blur-sm sm:items-center sm:p-4"
      onClick={onClose}
    >
      <div
        className="flex max-h-[94%] w-full max-w-md flex-col overflow-hidden rounded-t-3xl border border-white/10 bg-[#111115] shadow-2xl sm:max-h-[88dvh] sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Mobile grab handle */}
        <div className="flex shrink-0 justify-center pt-2.5 pb-1 sm:hidden">
          <div className="h-1 w-10 rounded-full bg-white/20" />
        </div>

        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-white/[0.07] px-5 py-3.5">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="text-[16px] font-semibold tracking-tight text-zinc-50">New Session</h2>
              {machineId !== 'local' && (
                <span className="inline-flex items-center gap-1 rounded-full border border-sky-400/30 bg-sky-500/15 px-2 py-0.5 text-[11px] font-medium text-sky-200">
                  <Server className="h-3 w-3 text-sky-300" />
                  <span>Launching on {machineLabel}</span>
                </span>
              )}
            </div>
            <p className="text-[12px] text-zinc-400">Pick an agent and folder to launch</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close sheet"
            className="flex h-9 w-9 items-center justify-center rounded-xl text-zinc-400 transition-colors hover:bg-white/[0.07] hover:text-zinc-100"
          >
            <X className="h-4.5 w-4.5" />
          </button>
        </div>

        {/* Scrollable Sheet Body + Fixed Sticky Footer */}
        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">
          {/* Step 1: Choose Agent (Primary 2-column grid + expandable More Agents drawer) */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <label className="block text-[11.5px] font-semibold tracking-wide text-zinc-400 uppercase">
                Agent
              </label>
              {loadingAgents && (
                <span className="inline-flex items-center gap-1 text-[11px] text-zinc-500">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  Detecting…
                </span>
              )}
            </div>

            <div className="grid grid-cols-2 gap-2">
              {primaryAgents.map((agent) => {
                const theme = getAgentTheme(agent.id);
                const selected =
                  !useCustomAgent && agentKind.toLowerCase() === agent.id.toLowerCase();
                return (
                  <button
                    key={agent.id}
                    type="button"
                    onClick={() => handleSelectAgent(agent.id)}
                    className={`flex min-w-0 flex-col items-start gap-1 rounded-2xl border px-3 py-2.5 text-left transition-all active:scale-[0.98] ${
                      selected
                        ? theme.activeCardClass
                        : 'border-white/[0.08] bg-[#0c0c10] text-zinc-300 hover:border-white/15 hover:bg-[#131319]'
                    }`}
                  >
                    <div className="flex w-full items-center justify-between gap-1.5">
                      <span className="truncate text-[13.5px] font-semibold">
                        {agent.label || theme.displayName}
                      </span>
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          selected
                            ? theme.dotClass
                            : agent.installed
                              ? 'bg-emerald-400/75'
                              : 'bg-zinc-700'
                        }`}
                      />
                    </div>
                    <div className="flex w-full items-center justify-between gap-1">
                      <span className="min-w-0 truncate text-[11px] opacity-70">
                        {agent.description || `${agent.command} CLI`}
                      </span>
                      {agent.installed && (
                        <span className="shrink-0 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[9.5px] font-semibold text-emerald-300">
                          {agent.runningCount > 0 ? `${agent.runningCount} active` : 'Installed'}
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}

              {/* Dedicated Shell Card */}
              <button
                type="button"
                onClick={() => handleSelectAgent('shell')}
                className={`flex min-w-0 flex-col items-start gap-1 rounded-2xl border px-3 py-2.5 text-left transition-all active:scale-[0.98] ${
                  isShellSelected
                    ? shellTheme.activeCardClass
                    : 'border-white/[0.08] bg-[#0c0c10] text-zinc-300 hover:border-white/15 hover:bg-[#131319]'
                }`}
              >
                <div className="flex w-full items-center justify-between gap-1.5">
                  <span className="truncate text-[13.5px] font-semibold">Shell</span>
                  <span
                    className={`h-2 w-2 shrink-0 rounded-full ${
                      isShellSelected ? shellTheme.dotClass : 'bg-zinc-700'
                    }`}
                  />
                </div>
                <span className="truncate text-[11px] opacity-70">Plain terminal</span>
              </button>
            </div>

            {/* Expandable More Agents + Custom CLI Drawer */}
            <div className="overflow-hidden rounded-2xl border border-white/[0.08] bg-[#0c0c10]">
              <button
                type="button"
                onClick={() => setMoreAgentsOpen((v) => !v)}
                aria-expanded={moreAgentsOpen}
                className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs font-medium text-zinc-300 transition-colors hover:bg-white/[0.03] hover:text-zinc-100"
              >
                <span className="inline-flex items-center gap-1.5">
                  <ChevronDown
                    className={`h-3.5 w-3.5 text-zinc-400 transition-transform ${
                      moreAgentsOpen ? 'rotate-180' : '-rotate-90'
                    }`}
                  />
                  <span>
                    {extraAgents.length > 0
                      ? `More agents (${extraAgents.length})`
                      : 'Custom CLI command'}
                  </span>
                </span>
                {hasDrawerSelection && (
                  <span
                    className={`inline-flex max-w-[160px] items-center gap-1.5 truncate rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${selectedTheme.badgeClass}`}
                  >
                    <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${selectedTheme.dotClass}`} />
                    <span className="truncate">{selectedDisplayName}</span>
                  </span>
                )}
              </button>

              {moreAgentsOpen && (
                <div className="space-y-2.5 border-t border-white/[0.06] px-3 py-3">
                  {extraAgents.length > 6 && (
                    <div className="relative">
                      <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
                      <input
                        type="text"
                        value={agentFilter}
                        onChange={(e) => setAgentFilter(e.target.value)}
                        onFocus={(e) => scrollFieldIntoView(e.currentTarget)}
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        placeholder="Filter agents…"
                        className="h-10 w-full rounded-xl border border-white/[0.08] bg-[#111116] pr-8 pl-8 text-[16px] text-zinc-100 placeholder:text-zinc-600 focus:border-white/25 focus:outline-none sm:h-9 sm:text-[12.5px]"
                      />
                      {agentFilter && (
                        <button
                          type="button"
                          onClick={() => setAgentFilter('')}
                          aria-label="Clear filter"
                          className="absolute top-1/2 right-2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-zinc-500 hover:text-zinc-200"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  )}

                  {extraAgents.length > 0 && (
                    <div className="max-h-52 overflow-y-auto pr-0.5">
                      {filteredExtraAgents.length === 0 ? (
                        <p className="py-3 text-center text-[11.5px] text-zinc-500">
                          No matching agents
                        </p>
                      ) : (
                        <div className="grid grid-cols-2 gap-1.5">
                          {filteredExtraAgents.map((agent) => {
                            const theme = getAgentTheme(agent.id);
                            const selected =
                              !useCustomAgent &&
                              agentKind.toLowerCase() === agent.id.toLowerCase();
                            return (
                              <button
                                key={agent.id}
                                type="button"
                                onClick={() => handleSelectAgent(agent.id)}
                                title={agent.description || agent.command}
                                className={`flex min-w-0 items-center justify-between gap-2 rounded-xl border px-2.5 py-2 text-left transition-all active:scale-[0.98] ${
                                  selected
                                    ? theme.activeCardClass
                                    : 'border-white/[0.07] bg-[#111116] text-zinc-300 hover:border-white/15 hover:bg-[#16161d]'
                                }`}
                              >
                                <span className="flex min-w-0 items-center gap-1.5">
                                  <span
                                    className={`h-2 w-2 shrink-0 rounded-full ${
                                      selected ? theme.dotClass : 'bg-zinc-600'
                                    }`}
                                  />
                                  <span className="truncate text-[12px] font-medium">
                                    {agent.label || theme.displayName}
                                  </span>
                                </span>
                                {agent.installed && (
                                  <span
                                    title="Installed"
                                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400"
                                  />
                                )}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Custom CLI Command */}
                  <div
                    className={`space-y-1.5 ${
                      extraAgents.length > 0 ? 'border-t border-white/[0.06] pt-2.5' : ''
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-medium text-zinc-400">
                        Custom CLI command
                      </span>
                      {useCustomAgent && trimmedCustom && (
                        <span className="text-[10.5px] font-semibold text-emerald-300">
                          Selected
                        </span>
                      )}
                    </div>
                    <input
                      type="text"
                      value={customCommand}
                      onChange={(e) => {
                        const val = e.target.value;
                        setCustomCommand(val);
                        setUseCustomAgent(val.trim().length > 0);
                      }}
                      onFocus={(e) => {
                        if (customCommand.trim().length > 0) {
                          setUseCustomAgent(true);
                        }
                        scrollFieldIntoView(e.currentTarget);
                      }}
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      placeholder="e.g. aider or goose"
                      className={`h-10 w-full rounded-xl border bg-[#111116] px-3 font-mono text-[16px] text-zinc-100 placeholder:text-zinc-600 focus:outline-none sm:h-9 sm:text-[12.5px] ${
                        useCustomAgent && trimmedCustom
                          ? 'border-emerald-500/45 ring-1 ring-emerald-500/20'
                          : 'border-white/[0.08] focus:border-white/25'
                      }`}
                    />
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Step 2: Folder */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label className="text-[11.5px] font-semibold tracking-wide text-zinc-400 uppercase">
                Folder
              </label>
              {loadingFolders && (
                <span className="inline-flex items-center gap-1 text-[11px] text-zinc-500">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  Loading…
                </span>
              )}
            </div>

            {folderChips.length > 0 && (
              <div className="no-scrollbar -mx-1 flex items-center gap-1.5 overflow-x-auto px-1 py-0.5">
                {folderChips.map((folder) => {
                  const isSelected = cwd.trim().toLowerCase() === folder.path.trim().toLowerCase();
                  return (
                    <button
                      key={folder.path}
                      type="button"
                      onClick={() => setCwd(folder.path)}
                      title={folder.path}
                      className={`inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-all active:scale-95 ${
                        isSelected
                          ? 'border-zinc-100 bg-zinc-100 text-zinc-950 shadow-sm'
                          : folder.active
                            ? 'border-emerald-500/30 bg-emerald-500/[0.08] text-emerald-200 hover:border-emerald-400/45'
                            : 'border-white/[0.09] bg-[#0c0c10] text-zinc-300 hover:border-white/20'
                      }`}
                    >
                      {folder.active && !isSelected ? (
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400" />
                      ) : (
                        <Folder className="h-3 w-3 shrink-0 opacity-70" />
                      )}
                      <span className="max-w-[160px] truncate">{folder.name}</span>
                    </button>
                  );
                })}
              </div>
            )}

            <input
              type="text"
              value={cwd}
              onChange={(e) => setCwd(e.target.value)}
              onFocus={(e) => scrollFieldIntoView(e.currentTarget)}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              placeholder={
                machineId !== 'local'
                  ? 'Custom folder path (e.g. /home/ubuntu/repo)'
                  : 'Custom folder path (e.g. Q:\\src\\my-repo)'
              }
              className="h-11 w-full rounded-xl border border-white/[0.09] bg-[#0c0c10] px-3.5 font-mono text-[16px] text-zinc-100 placeholder:text-zinc-600 focus:border-white/25 focus:outline-none sm:h-10 sm:text-[13px]"
            />
          </div>

          {/* Step 3: Placement */}
          <div className="space-y-2.5">
            <label className="block text-[11.5px] font-semibold tracking-wide text-zinc-400 uppercase">
              Placement
            </label>

            <div className="grid grid-cols-3 gap-1 rounded-xl border border-white/[0.08] bg-[#0b0b0e] p-1">
              {(
                [
                  { id: 'tab', label: 'New Tab' },
                  { id: 'workspace', label: 'New Workspace' },
                  { id: 'split', label: 'Split', disabled: !activePane },
                ] as const
              ).map((item) => {
                const active = mode === item.id;
                const isDisabled = 'disabled' in item && item.disabled;
                return (
                  <button
                    key={item.id}
                    type="button"
                    disabled={isDisabled}
                    onClick={() => setMode(item.id)}
                    className={`h-9 rounded-lg px-2 text-xs font-medium transition-colors disabled:opacity-35 ${
                      active
                        ? 'bg-zinc-100 text-zinc-950 shadow-sm'
                        : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>

            {mode === 'split' && (
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setSplitDirection('right')}
                  className={`flex h-10 items-center justify-center gap-1.5 rounded-xl border text-xs font-medium transition-all ${
                    splitDirection === 'right'
                      ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-200'
                      : 'border-white/[0.08] bg-[#0c0c10] text-zinc-400 hover:border-white/15'
                  }`}
                >
                  <Columns2 className="h-3.5 w-3.5" />
                  <span>Split Right</span>
                </button>
                <button
                  type="button"
                  onClick={() => setSplitDirection('down')}
                  className={`flex h-10 items-center justify-center gap-1.5 rounded-xl border text-xs font-medium transition-all ${
                    splitDirection === 'down'
                      ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-200'
                      : 'border-white/[0.08] bg-[#0c0c10] text-zinc-400 hover:border-white/15'
                  }`}
                >
                  <Rows2 className="h-3.5 w-3.5" />
                  <span>Split Down</span>
                </button>
              </div>
            )}

            {mode === 'tab' && workspaces.length > 1 && (
              <select
                value={workspaceId}
                onChange={(e) => setWorkspaceId(e.target.value)}
                aria-label="Target workspace"
                className="h-11 w-full rounded-xl border border-white/[0.09] bg-[#0c0c10] px-3 text-[16px] text-zinc-100 focus:border-white/25 focus:outline-none sm:h-10 sm:text-[13px]"
              >
                {workspaces.map((ws) => (
                  <option key={ws.workspace_id} value={ws.workspace_id}>
                    {ws.label || `Workspace ${ws.number}`}
                  </option>
                ))}
              </select>
            )}

            {/* Optional Name & Advanced CLI Args */}
            <div className="space-y-2 pt-0.5">
              <input
                type="text"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                onFocus={(e) => scrollFieldIntoView(e.currentTarget)}
                placeholder="Session name (optional)"
                className="h-11 w-full rounded-xl border border-white/[0.08] bg-[#0c0c10] px-3.5 text-[16px] text-zinc-100 placeholder:text-zinc-600 focus:border-white/25 focus:outline-none sm:h-10 sm:text-[13px]"
              />

              {!isShellSelected && (
                <div>
                  <button
                    type="button"
                    onClick={() => setShowAdvanced((v) => !v)}
                    className="inline-flex items-center gap-1 text-xs font-medium text-zinc-400 transition-colors hover:text-zinc-200"
                  >
                    <ChevronDown
                      className={`h-3.5 w-3.5 transition-transform ${
                        showAdvanced ? 'rotate-180' : '-rotate-90'
                      }`}
                    />
                    <span>CLI arguments</span>
                  </button>
                  {showAdvanced && (
                    <input
                      type="text"
                      value={agentArgs}
                      onChange={(e) => setAgentArgs(e.target.value)}
                      onFocus={(e) => scrollFieldIntoView(e.currentTarget)}
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      placeholder="e.g. --resume or --model sonnet"
                      className="mt-2 h-11 w-full rounded-xl border border-white/[0.08] bg-[#0c0c10] px-3.5 font-mono text-[16px] text-zinc-100 placeholder:text-zinc-600 focus:border-white/25 focus:outline-none sm:h-10 sm:text-[13px]"
                    />
                  )}
                </div>
              )}
            </div>
          </div>

          {error && (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
              {error}
            </div>
          )}
          </div>

          {/* Sticky Footer with Primary Launch CTA */}
          <div className="shrink-0 border-t border-white/[0.08] bg-[#111114] px-5 py-3 pb-[max(0.9rem,env(safe-area-inset-bottom))]">
            <button
              type="submit"
              disabled={submitting || !effectiveAgentKind}
              className="flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-zinc-100 text-[15px] font-semibold text-zinc-950 shadow-sm transition-all hover:bg-white active:scale-[0.99] disabled:opacity-50"
            >
              {submitting ? (
                <Loader2 className="h-4.5 w-4.5 animate-spin" />
              ) : isShellSelected ? (
                <Terminal className="h-4 w-4" />
              ) : (
                <Sparkles className="h-4 w-4" />
              )}
              <span className="truncate">
                {submitting ? 'Launching…' : `Launch ${selectedDisplayName}`}
              </span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
