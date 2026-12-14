import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  Columns2,
  Folder,
  Loader2,
  Rows2,
  Server,
  Sparkles,
  Terminal,
  X,
} from 'lucide-react';
import { api } from '../api';
import type {
  CreateSessionAgentKind,
  FolderEntry,
  PaneInfo,
  WorkspaceInfo,
} from '../types';
import { basenamePath } from '../utils/format';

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

const AGENT_CARDS: {
  kind: CreateSessionAgentKind;
  label: string;
  desc: string;
  activeClass: string;
  dotClass: string;
}[] = [
  {
    kind: 'claude',
    label: 'Claude Code',
    desc: 'Anthropic agent',
    activeClass: 'border-violet-500/45 bg-violet-500/14 text-violet-100 shadow-[0_0_0_1px_rgba(139,92,246,0.2)]',
    dotClass: 'bg-violet-400',
  },
  {
    kind: 'codex',
    label: 'Codex CLI',
    desc: 'OpenAI agent',
    activeClass: 'border-emerald-500/45 bg-emerald-500/14 text-emerald-100 shadow-[0_0_0_1px_rgba(16,185,129,0.2)]',
    dotClass: 'bg-emerald-400',
  },
  {
    kind: 'copilot',
    label: 'Copilot CLI',
    desc: 'GitHub agent',
    activeClass: 'border-sky-500/45 bg-sky-500/14 text-sky-100 shadow-[0_0_0_1px_rgba(14,165,233,0.2)]',
    dotClass: 'bg-sky-400',
  },
  {
    kind: 'shell',
    label: 'Shell',
    desc: 'Plain terminal',
    activeClass: 'border-zinc-400/40 bg-zinc-500/15 text-zinc-100 shadow-[0_0_0_1px_rgba(161,161,170,0.2)]',
    dotClass: 'bg-zinc-400',
  },
];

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
  const [mode, setMode] = useState<PlacementMode>('tab');
  const [splitDirection, setSplitDirection] = useState<'right' | 'down'>('right');
  const [workspaceId, setWorkspaceId] = useState<string>('');
  const [cwd, setCwd] = useState('');
  const [label, setLabel] = useState('');
  const [agentArgs, setAgentArgs] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);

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
    setWorkspaceId(
      initialWorkspaceId || currentPane?.workspace_id || currentWorkspaces[0]?.workspace_id || ''
    );

    let cancelled = false;
    setLoadingFolders(true);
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

  const selectedCard = AGENT_CARDS.find((c) => c.kind === agentKind) ?? AGENT_CARDS[0];

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(null);

    try {
      const parsedArgs =
        agentKind !== 'shell'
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
        agentKind,
        args: parsedArgs.length > 0 ? parsedArgs : undefined,
      });

      onCreated(res.paneId, agentKind);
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

        {/* Scrollable Sheet Body */}
        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="flex-1 space-y-5 overflow-y-auto px-5 py-4 pb-[max(1.25rem,env(safe-area-inset-bottom))]"
        >
          {/* Step 1: Choose Agent (2x2 tactile grid) */}
          <div className="space-y-2">
            <label className="block text-[11.5px] font-semibold tracking-wide text-zinc-400 uppercase">
              Agent
            </label>
            <div className="grid grid-cols-2 gap-2">
              {AGENT_CARDS.map((card) => {
                const selected = agentKind === card.kind;
                return (
                  <button
                    key={card.kind}
                    type="button"
                    onClick={() => setAgentKind(card.kind)}
                    className={`flex flex-col items-start gap-1 rounded-2xl border px-3.5 py-3 text-left transition-all active:scale-[0.98] ${
                      selected
                        ? card.activeClass
                        : 'border-white/[0.08] bg-[#0c0c10] text-zinc-300 hover:border-white/15 hover:bg-[#131319]'
                    }`}
                  >
                    <div className="flex w-full items-center justify-between gap-2">
                      <span className="text-[13.5px] font-semibold">{card.label}</span>
                      <span
                        className={`h-2 w-2 rounded-full ${
                          selected ? card.dotClass : 'bg-zinc-700'
                        }`}
                      />
                    </div>
                    <span className="text-[11.5px] opacity-70">{card.desc}</span>
                  </button>
                );
              })}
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

              {agentKind !== 'shell' && (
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

          {/* Primary Launch CTA */}
          <button
            type="submit"
            disabled={submitting}
            className="flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-zinc-100 text-[15px] font-semibold text-zinc-950 shadow-sm transition-all hover:bg-white active:scale-[0.99] disabled:opacity-50"
          >
            {submitting ? (
              <Loader2 className="h-4.5 w-4.5 animate-spin" />
            ) : agentKind === 'shell' ? (
              <Terminal className="h-4 w-4" />
            ) : (
              <Sparkles className="h-4 w-4" />
            )}
            <span>
              {submitting ? 'Launching…' : `Launch ${selectedCard.label}`}
            </span>
          </button>
        </form>
      </div>
    </div>
  );
}
