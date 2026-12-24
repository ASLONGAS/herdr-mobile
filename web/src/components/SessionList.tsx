import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  Bell,
  Check,
  ChevronDown,
  Clock,
  Eye,
  Folder,
  Globe,
  Laptop,
  Layers,
  Loader2,
  Moon,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Search,
  Server,
  Sparkles,
  SunMedium,
  Terminal,
  X,
} from 'lucide-react';
import type {
  AgentInfo,
  HerdrSnapshot,
  MachineSummary,
  PaneInfo,
  SessionFilter,
  TabInfo,
  WorkspaceInfo,
} from '../types';
import type { SocketState } from '../hooks/useHerdrSocket';
import {
  basenamePath,
  formatRelativeTime,
  getAgentMeta,
  getPaneDisplayInfo,
  getPaneTitle,
  getStatusMeta,
  paneMatchesQuery,
} from '../utils/format';
import { SessionActionSheet } from './SessionActionSheet';
import { getThemeOption, type AppTheme } from '../utils/theme';

interface SessionListProps {
  snapshot: HerdrSnapshot | null;
  previews: Record<string, string>;
  paneActivity?: Record<string, number>;
  selectedPaneId: string | null;
  archivedPaneIds: string[];
  socketState: SocketState;
  herdrConnected: boolean;
  machines: MachineSummary[];
  activeMachineId: string;
  machineConnecting: boolean;
  machineError: string | null;
  tunnelActive: boolean;
  notificationsEnabled: boolean;
  theme: AppTheme;
  onCycleTheme: () => void;
  onSelectMachine: (machineId: string) => void;
  onSelectPane: (paneId: string) => void;
  onArchivePane: (pane: PaneInfo, archived: boolean) => Promise<void>;
  onRenamePane: (pane: PaneInfo, label: string) => Promise<void>;
  onFocusPaneDesktop: (pane: PaneInfo) => Promise<void>;
  onClosePane: (pane: PaneInfo) => Promise<void>;
  onOpenTunnel: () => void;
  onOpenNewModal: (workspaceId?: string) => void;
  onOpenNotifications: () => void;
  onOpenRawTui?: () => void;
  /** A finger has rested on a session's card: start fetching its transcript before the tap lands. */
  onPrefetchPane?: (paneId: string) => void;
}

const LONG_PRESS_MS = 480;
const LONG_PRESS_MOVE_PX = 10;
/** A scroll leaves the touch slop (or is cancelled) sooner than this, so it fetches nothing. */
const PREFETCH_PRESS_MS = 40;
const GROUP_BY_WORKSPACE_STORAGE_KEY = 'herdr_group_by_workspace';

export function SessionList({
  snapshot,
  previews,
  paneActivity,
  selectedPaneId,
  archivedPaneIds,
  socketState,
  herdrConnected,
  machines,
  activeMachineId,
  machineConnecting,
  machineError,
  tunnelActive,
  notificationsEnabled,
  theme,
  onCycleTheme,
  onSelectMachine,
  onSelectPane,
  onArchivePane,
  onRenamePane,
  onFocusPaneDesktop,
  onClosePane,
  onOpenTunnel,
  onOpenNewModal,
  onOpenNotifications,
  onOpenRawTui,
  onPrefetchPane,
}: SessionListProps) {
  const [filter, setFilter] = useState<SessionFilter>('all');
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string>('all');
  const [groupByWorkspace, setGroupByWorkspace] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(GROUP_BY_WORKSPACE_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [collapsedWorkspaces, setCollapsedWorkspaces] = useState<Record<string, boolean>>({});
  const [query, setQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [actionPaneId, setActionPaneId] = useState<string | null>(null);
  const [, setTimeTick] = useState(0);

  useEffect(() => {
    try {
      window.localStorage.setItem(GROUP_BY_WORKSPACE_STORAGE_KEY, groupByWorkspace ? '1' : '0');
    } catch {
      // Ignore storage errors
    }
  }, [groupByWorkspace]);

  useEffect(() => {
    const id = window.setInterval(() => setTimeTick((t) => t + 1), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressStartRef = useRef<{ x: number; y: number } | null>(null);
  const longPressTriggeredRef = useRef(false);

  const clearLongPress = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressStartRef.current = null;
  }, []);

  useEffect(() => clearLongPress, [clearLongPress]);

  const prefetchTimerRef = useRef<number | null>(null);
  const prefetchStartRef = useRef<{ x: number; y: number } | null>(null);

  const cancelPrefetch = useCallback(() => {
    if (prefetchTimerRef.current !== null) {
      window.clearTimeout(prefetchTimerRef.current);
      prefetchTimerRef.current = null;
    }
    prefetchStartRef.current = null;
  }, []);

  useEffect(() => cancelPrefetch, [cancelPrefetch]);

  const handleCardPointerDown = useCallback(
    (paneId: string, e: React.PointerEvent) => {
      if (!onPrefetchPane || e.button > 0) return;
      cancelPrefetch();
      prefetchStartRef.current = { x: e.clientX, y: e.clientY };
      prefetchTimerRef.current = window.setTimeout(() => {
        prefetchTimerRef.current = null;
        prefetchStartRef.current = null;
        onPrefetchPane(paneId);
      }, PREFETCH_PRESS_MS);
    },
    [onPrefetchPane, cancelPrefetch]
  );

  const handleCardPointerMove = useCallback(
    (e: React.PointerEvent) => {
      const start = prefetchStartRef.current;
      if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > LONG_PRESS_MOVE_PX) {
        cancelPrefetch();
      }
    },
    [cancelPrefetch]
  );

  // Auto-focus inline search input when opened
  useEffect(() => {
    if (!searchOpen) return;
    const id = window.requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(id);
  }, [searchOpen]);

  // Reset workspace/action state cleanly on machine switch
  useEffect(() => {
    setSelectedWorkspaceId('all');
    setActionPaneId(null);
    setFilter((cur) => (cur === 'archived' ? 'all' : cur));
  }, [activeMachineId]);

  const activeMachine = useMemo(
    () => machines.find((m) => m.id === activeMachineId) ?? null,
    [machines, activeMachineId]
  );
  const activeMachineLabel =
    activeMachine?.label ?? (activeMachineId === 'local' ? 'Local' : activeMachineId);
  const isRemoteMachine = activeMachine ? !activeMachine.isLocal : activeMachineId !== 'local';

  const panes = snapshot?.panes ?? [];
  const workspaces = snapshot?.workspaces ?? [];

  // Smoothly reset selectedWorkspaceId if that workspace disappears
  useEffect(() => {
    if (selectedWorkspaceId === 'all') return;
    if (!workspaces.some((ws) => ws.workspace_id === selectedWorkspaceId)) {
      setSelectedWorkspaceId('all');
    }
  }, [workspaces, selectedWorkspaceId]);

  const archivedSet = useMemo(() => new Set(archivedPaneIds), [archivedPaneIds]);

  const tabsById = useMemo(() => {
    const map = new Map<string, TabInfo>();
    for (const tab of snapshot?.tabs ?? []) {
      map.set(tab.tab_id, tab);
    }
    return map;
  }, [snapshot]);

  const workspacesById = useMemo(() => {
    const map = new Map<string, WorkspaceInfo>();
    for (const ws of workspaces) {
      map.set(ws.workspace_id, ws);
    }
    return map;
  }, [workspaces]);

  const agentByPaneId = useMemo(() => {
    const map = new Map<string, AgentInfo>();
    for (const agent of snapshot?.agents ?? []) {
      if (agent.pane_id) {
        map.set(agent.pane_id, agent);
      }
    }
    return map;
  }, [snapshot]);

  const paneOrderIndex = useMemo(() => {
    const map = new Map<string, number>();
    panes.forEach((p, idx) => {
      map.set(p.pane_id, idx);
    });
    return map;
  }, [panes]);

  const comparePanesByRecent = useCallback(
    (a: PaneInfo, b: PaneInfo): number => {
      const tsA = paneActivity?.[a.pane_id] ?? 0;
      const tsB = paneActivity?.[b.pane_id] ?? 0;
      if (tsA !== tsB) return tsB - tsA;

      const seqA = agentByPaneId.get(a.pane_id)?.state_change_seq ?? 0;
      const seqB = agentByPaneId.get(b.pane_id)?.state_change_seq ?? 0;
      if (seqA !== seqB) return seqB - seqA;

      if (a.focused !== b.focused) return a.focused ? -1 : 1;

      return (paneOrderIndex.get(a.pane_id) ?? 0) - (paneOrderIndex.get(b.pane_id) ?? 0);
    },
    [paneActivity, agentByPaneId, paneOrderIndex]
  );

  // Live non-archived counts and status dots per workspace
  const workspaceStats = useMemo(() => {
    const map = new Map<string, { count: number; hasBlocked: boolean; hasWorking: boolean }>();
    let totalNonArchived = 0;
    let anyBlocked = false;
    let anyWorking = false;

    for (const p of panes) {
      if (archivedSet.has(p.pane_id)) continue;
      totalNonArchived++;
      const isBlocked = p.agent_status === 'blocked';
      const isWorking = p.agent_status === 'working';
      if (isBlocked) anyBlocked = true;
      if (isWorking) anyWorking = true;

      const cur = map.get(p.workspace_id) ?? { count: 0, hasBlocked: false, hasWorking: false };
      cur.count += 1;
      if (isBlocked) cur.hasBlocked = true;
      if (isWorking) cur.hasWorking = true;
      map.set(p.workspace_id, cur);
    }

    return { map, totalNonArchived, anyBlocked, anyWorking };
  }, [panes, archivedSet]);

  // Urgent banner excludes archived panes
  const blockedPanes = useMemo(
    () =>
      panes
        .filter((p) => !archivedSet.has(p.pane_id) && p.agent_status === 'blocked')
        .sort(comparePanesByRecent),
    [panes, archivedSet, comparePanesByRecent]
  );

  // Scope status counts & feed to selected workspace
  const workspaceScopedPanes = useMemo(() => {
    if (selectedWorkspaceId === 'all') return panes;
    return panes.filter((p) => p.workspace_id === selectedWorkspaceId);
  }, [panes, selectedWorkspaceId]);

  const counts = useMemo(() => {
    let all = 0;
    let active = 0;
    let blocked = 0;
    let done = 0;
    let archived = 0;
    for (const p of workspaceScopedPanes) {
      if (archivedSet.has(p.pane_id)) {
        archived++;
        continue;
      }
      all++;
      if (p.agent_status === 'working' || p.agent_status === 'blocked') active++;
      if (p.agent_status === 'blocked') blocked++;
      if (p.agent_status === 'done') done++;
    }
    return { all, active, blocked, done, archived };
  }, [workspaceScopedPanes, archivedSet]);

  const filteredPanes = useMemo(() => {
    const q = query.trim().toLowerCase();
    return workspaceScopedPanes.filter((pane) => {
      const isArchived = archivedSet.has(pane.pane_id);
      if (filter === 'archived') {
        if (!isArchived) return false;
      } else {
        if (isArchived) return false;
        if (
          filter === 'active' &&
          pane.agent_status !== 'working' &&
          pane.agent_status !== 'blocked'
        ) {
          return false;
        }
        if (filter === 'blocked' && pane.agent_status !== 'blocked') {
          return false;
        }
        if (filter === 'done' && pane.agent_status !== 'done') {
          return false;
        }
      }

      return paneMatchesQuery(
        pane,
        q,
        tabsById.get(pane.tab_id),
        workspacesById.get(pane.workspace_id)?.label,
        previews[pane.pane_id]
      );
    });
  }, [workspaceScopedPanes, archivedSet, filter, query, tabsById, workspacesById, previews]);

  const sortedFilteredPanes = useMemo(
    () => [...filteredPanes].sort(comparePanesByRecent),
    [filteredPanes, comparePanesByRecent]
  );

  const groupedWorkspaces = useMemo(() => {
    const byWs = new Map<string, PaneInfo[]>();
    for (const pane of sortedFilteredPanes) {
      const list = byWs.get(pane.workspace_id) ?? [];
      list.push(pane);
      byWs.set(pane.workspace_id, list);
    }

    const buildSection = (
      id: string,
      label: string,
      wsPanes: PaneInfo[],
      order: number,
      number?: number
    ) => {
      let hasBlocked = false;
      let hasWorking = false;
      let maxTs = 0;
      let maxSeq = 0;
      for (const p of wsPanes) {
        const ts = paneActivity?.[p.pane_id] ?? 0;
        if (ts > maxTs) maxTs = ts;
        const seq = agentByPaneId.get(p.pane_id)?.state_change_seq ?? 0;
        if (seq > maxSeq) maxSeq = seq;
        if (archivedSet.has(p.pane_id)) continue;
        if (p.agent_status === 'blocked') hasBlocked = true;
        if (p.agent_status === 'working') hasWorking = true;
      }
      return { id, label, number, panes: wsPanes, hasBlocked, hasWorking, maxTs, maxSeq, order };
    };

    const sections: {
      id: string;
      label: string;
      number?: number;
      panes: PaneInfo[];
      hasBlocked: boolean;
      hasWorking: boolean;
      maxTs: number;
      maxSeq: number;
      order: number;
    }[] = [];

    let orderIdx = 0;
    for (const ws of workspaces) {
      const wsPanes = byWs.get(ws.workspace_id);
      if (wsPanes && wsPanes.length > 0) {
        sections.push(
          buildSection(
            ws.workspace_id,
            ws.label || `Workspace ${ws.number}`,
            wsPanes,
            orderIdx++,
            ws.number
          )
        );
        byWs.delete(ws.workspace_id);
      }
    }
    for (const [wsId, wsPanes] of byWs.entries()) {
      sections.push(buildSection(wsId, 'Workspace', wsPanes, orderIdx++));
    }

    sections.sort((a, b) => {
      if (a.maxTs !== b.maxTs) return b.maxTs - a.maxTs;
      if (a.maxSeq !== b.maxSeq) return b.maxSeq - a.maxSeq;
      return a.order - b.order;
    });

    return sections;
  }, [sortedFilteredPanes, workspaces, archivedSet, paneActivity, agentByPaneId]);

  const actionPane = useMemo(() => {
    if (!actionPaneId) return null;
    return panes.find((p) => p.pane_id === actionPaneId) ?? null;
  }, [actionPaneId, panes]);

  const actionTab = actionPane ? tabsById.get(actionPane.tab_id) : undefined;
  const actionWorkspace = actionPane ? workspacesById.get(actionPane.workspace_id) : undefined;
  const actionWorkspaceLabel = actionWorkspace
    ? actionWorkspace.label || `Workspace ${actionWorkspace.number}`
    : undefined;

  const toggleWorkspaceCollapsed = useCallback((wsId: string) => {
    setCollapsedWorkspaces((prev) => ({ ...prev, [wsId]: !prev[wsId] }));
  }, []);

  const handleToggleSearch = useCallback(() => {
    if (searchOpen || query) {
      setSearchOpen(false);
      setQuery('');
    } else {
      setSearchOpen(true);
    }
  }, [searchOpen, query]);

  const handleCardTouchStart = useCallback(
    (paneId: string, e: React.TouchEvent) => {
      const touch = e.touches[0];
      if (!touch) return;
      clearLongPress();
      longPressTriggeredRef.current = false;
      longPressStartRef.current = { x: touch.clientX, y: touch.clientY };
      longPressTimerRef.current = window.setTimeout(() => {
        longPressTimerRef.current = null;
        longPressStartRef.current = null;
        longPressTriggeredRef.current = true;
        try {
          navigator.vibrate?.(15);
        } catch {
          // Vibration API unsupported
        }
        setActionPaneId(paneId);
      }, LONG_PRESS_MS);
    },
    [clearLongPress]
  );

  const handleCardTouchMove = useCallback(
    (e: React.TouchEvent) => {
      const start = longPressStartRef.current;
      const touch = e.touches[0];
      if (!start || !touch) return;
      const dist = Math.hypot(touch.clientX - start.x, touch.clientY - start.y);
      if (dist > LONG_PRESS_MOVE_PX) {
        clearLongPress();
      }
    },
    [clearLongPress]
  );

  const handleCardClick = useCallback(
    (paneId: string) => {
      if (longPressTriggeredRef.current) {
        longPressTriggeredRef.current = false;
        return;
      }
      onSelectPane(paneId);
    },
    [onSelectPane]
  );

  const handleCardContextMenu = useCallback(
    (paneId: string, e: React.MouseEvent) => {
      e.preventDefault();
      clearLongPress();
      setActionPaneId(paneId);
    },
    [clearLongPress]
  );

  const connectionLabel =
    socketState === 'reconnecting'
      ? 'Reconnecting'
      : socketState === 'connecting'
        ? 'Connecting'
        : machineConnecting && isRemoteMachine
          ? `Connecting to ${activeMachineLabel}…`
          : machineError && isRemoteMachine
            ? `${activeMachineLabel} unavailable`
            : herdrConnected
              ? isRemoteMachine
                ? `${activeMachineLabel} connected`
                : 'Connected'
              : isRemoteMachine
                ? `${activeMachineLabel} offline`
                : 'Herdr offline';

  const connectionDotClass =
    socketState === 'connected' && herdrConnected && !machineConnecting
      ? 'bg-emerald-400'
      : socketState === 'reconnecting' || socketState === 'connecting' || machineConnecting
        ? 'bg-amber-400 animate-pulse'
        : 'bg-rose-400';

  const defaultNewWorkspaceId = selectedWorkspaceId !== 'all' ? selectedWorkspaceId : undefined;
  const showArchivedPill = counts.archived > 0 || filter === 'archived';
  const showGroupHeaders = selectedWorkspaceId === 'all' && groupByWorkspace;
  const showFlatWorkspacePill =
    selectedWorkspaceId === 'all' && !groupByWorkspace && workspaces.length > 1;
  const isSearchActive = searchOpen || query.length > 0;

  const renderCard = (pane: PaneInfo) => {
    const tab = tabsById.get(pane.tab_id);
    const ws = workspacesById.get(pane.workspace_id);
    const wsLabel = ws ? ws.label || `Workspace ${ws.number}` : '';
    const agent = getAgentMeta(pane, tab);
    const status = getStatusMeta(pane.agent_status);
    const display = getPaneDisplayInfo(pane, tab);
    const folder = basenamePath(pane.cwd);
    const preview = previews[pane.pane_id]?.trim();
    const lastUsedTs = paneActivity?.[pane.pane_id] ?? 0;
    const relativeTime = lastUsedTs > 0 ? formatRelativeTime(lastUsedTs) : '';
    const isSelected = pane.pane_id === selectedPaneId;
    const isArchivedView = filter === 'archived';

    return (
      <div
        key={pane.pane_id}
        role="button"
        tabIndex={0}
        onTouchStart={(e) => handleCardTouchStart(pane.pane_id, e)}
        onTouchMove={handleCardTouchMove}
        onTouchEnd={clearLongPress}
        onTouchCancel={clearLongPress}
        onPointerDown={(e) => handleCardPointerDown(pane.pane_id, e)}
        onPointerMove={handleCardPointerMove}
        onPointerCancel={cancelPrefetch}
        onClick={() => handleCardClick(pane.pane_id)}
        onContextMenu={(e) => handleCardContextMenu(pane.pane_id, e)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onSelectPane(pane.pane_id);
          }
        }}
        className={`group relative flex w-full cursor-pointer flex-col gap-2 rounded-2xl border p-3.5 text-left transition-all select-none [-webkit-touch-callout:none] focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400/50 active:scale-[0.99] ${
          isArchivedView
            ? isSelected
              ? 'border-white/20 bg-white/[0.05] opacity-95'
              : 'border-white/[0.06] bg-[#0e0e12] opacity-80 hover:border-white/15 hover:opacity-100'
            : isSelected
              ? 'border-white/20 bg-white/[0.06] shadow-[0_0_0_1px_rgba(255,255,255,0.05)]'
              : pane.agent_status === 'blocked'
                ? 'border-amber-500/25 bg-[#121110] hover:border-amber-400/40'
                : 'border-white/[0.07] bg-[#111115] hover:border-white/15 hover:bg-[#15151a]'
        }`}
      >
        {isSelected && (
          <span className="absolute top-3.5 bottom-3.5 left-0 w-0.5 rounded-r-full bg-emerald-400" />
        )}

        {/* Top Row: Clear Tab/Session Title + Status Badge + Quick Actions */}
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-[15.5px] font-semibold tracking-tight text-zinc-50">
              {display.title}
            </h3>
            {display.subtitle && (
              <p className="mt-0.5 truncate text-[12px] font-medium text-zinc-400">
                {display.subtitle}
              </p>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1 pt-0.5">
            {isArchivedView ? (
              <button
                type="button"
                onTouchStart={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  clearLongPress();
                  void onArchivePane(pane, false);
                }}
                aria-label={`Restore ${display.title}`}
                className="inline-flex h-7 items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/12 px-2.5 text-[11px] font-semibold text-emerald-200 transition-all hover:border-emerald-400/50 hover:bg-emerald-500/20 active:scale-95"
              >
                <ArchiveRestore className="h-3 w-3" />
                <span>Restore</span>
              </button>
            ) : status.status === 'blocked' ? (
              <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/15 px-2 py-0.5 text-[10.5px] font-semibold text-amber-300">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-400" />
                Input
              </span>
            ) : status.status === 'working' ? (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-[10.5px] font-medium text-emerald-300">
                <span className="relative flex h-1.5 w-1.5">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                  <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-emerald-400" />
                </span>
                Working
              </span>
            ) : status.status === 'done' ? (
              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/20 bg-emerald-500/10 px-2 py-0.5 text-[10.5px] font-medium text-emerald-300">
                <Check className="h-3 w-3 stroke-[2.5]" />
                Done
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 px-1 py-0.5 text-[10.5px] text-zinc-500">
                <span className={`h-1.5 w-1.5 rounded-full ${status.dotClass}`} />
                {status.shortLabel}
              </span>
            )}

            <button
              type="button"
              onTouchStart={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                clearLongPress();
                setActionPaneId(pane.pane_id);
              }}
              aria-label={`Actions for ${display.title}`}
              title="Session actions"
              className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-500 transition-all hover:bg-white/10 hover:text-zinc-100 active:scale-95 md:opacity-55 md:group-hover:opacity-100"
            >
              <MoreHorizontal className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Metadata Pills: Agent + Folder + Workspace Pill (Flat Recent) + Tab Number + Relative Time */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className={`inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[10.5px] font-semibold tracking-wide ${agent.badgeClass}`}
          >
            {agent.label}
          </span>
          {folder && (
            <span className="inline-flex max-w-full items-center gap-1 rounded-md border border-white/[0.06] bg-white/[0.035] px-1.5 py-0.5 font-mono text-[11px] text-zinc-400">
              <Folder className="h-3 w-3 shrink-0 text-zinc-500" />
              <span className="truncate">{folder}</span>
            </span>
          )}
          {showFlatWorkspacePill && wsLabel && (
            <span className="inline-flex max-w-[120px] items-center gap-1 rounded-md border border-violet-400/15 bg-violet-500/[0.08] px-1.5 py-0.5 text-[10.5px] font-medium text-violet-300/85">
              <Layers className="h-2.5 w-2.5 shrink-0 text-violet-400/75" />
              <span className="truncate">{wsLabel}</span>
            </span>
          )}
          {tab?.number !== undefined && (
            <span className="rounded-md bg-white/[0.03] px-1.5 py-0.5 font-mono text-[10.5px] text-zinc-500">
              #{tab.number}
            </span>
          )}
          {relativeTime && (
            <span
              title={new Date(lastUsedTs).toLocaleString()}
              className="ml-auto shrink-0 text-[10.5px] text-zinc-500"
            >
              {relativeTime}
            </span>
          )}
        </div>

        {/* 2-line Conversation Preview */}
        {preview ? (
          <p className="line-clamp-2 text-[13px] leading-[1.45] text-zinc-400">{preview}</p>
        ) : (
          <p className="text-[12.5px] text-zinc-600 italic">Ready for input</p>
        )}
      </div>
    );
  };

  return (
    <div className="relative flex h-full w-full flex-col overflow-hidden bg-[#09090b] text-zinc-100">
      {/* Unified Edge-to-Edge Scroll Container so cards glide smoothly under the frosted iOS header */}
      <div className="flex-1 overflow-x-hidden overflow-y-auto">
        {/* Compact Native iOS-style Frosted Sticky Header */}
        <header className="ios-glass-header pt-safe sticky top-0 z-20 border-b border-white/[0.06] px-3.5 pb-2.5 sm:px-4">
          {/* Top Row: Logo + Status | Search Toggle, Bell, Tunnel, + New */}
          <div className="flex h-11 items-center justify-between gap-2 sm:h-12">
            <div className="flex min-w-0 items-center gap-2">
              <img
                src="/icon.svg"
                alt="Herdr"
                className="h-7 w-7 shrink-0 rounded-lg border border-white/10 shadow-sm sm:h-8 sm:w-8"
              />
              <div className="min-w-0">
                <h1 className="truncate text-[15px] leading-tight font-semibold tracking-tight text-zinc-50 sm:text-[16px]">
                  Herdr
                </h1>
                <div className="flex items-center gap-1.5 text-[10.5px] leading-tight text-zinc-400">
                  <span className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${connectionDotClass}`} />
                  <span className="truncate">{connectionLabel}</span>
                </div>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={handleToggleSearch}
                title={isSearchActive ? 'Close search' : 'Search sessions'}
                aria-label="Search sessions"
                aria-pressed={isSearchActive}
                className={`flex h-9 w-9 items-center justify-center rounded-xl border transition-all active:scale-95 md:h-8 md:w-8 ${
                  isSearchActive
                    ? 'border-violet-400/45 bg-violet-500/18 text-violet-200 shadow-[0_0_12px_rgba(139,92,246,0.18)]'
                    : 'border-white/[0.08] bg-[#111114]/80 text-zinc-400 hover:border-white/15 hover:text-zinc-200'
                }`}
              >
                <Search className="h-4 w-4" />
              </button>

              <button
                type="button"
                onClick={onCycleTheme}
                title={`Theme: ${getThemeOption(theme).label} (tap to switch)`}
                aria-label={`Switch theme (${getThemeOption(theme).label})`}
                className={`flex h-9 w-9 items-center justify-center rounded-xl border transition-all active:scale-95 md:h-8 md:w-8 ${
                  theme !== 'dark'
                    ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300 shadow-[0_0_12px_rgba(16,185,129,0.18)]'
                    : 'border-white/[0.08] bg-[#111114]/80 text-zinc-400 hover:border-white/15 hover:text-zinc-200'
                }`}
              >
                {theme === 'eyecare' ? (
                  <Eye className="h-4 w-4" />
                ) : theme === 'warm-dark' ? (
                  <SunMedium className="h-4 w-4" />
                ) : (
                  <Moon className="h-4 w-4" />
                )}
              </button>

              <button
                type="button"
                onClick={onOpenNotifications}
                title={
                  notificationsEnabled
                    ? 'Push notifications active'
                    : 'Configure push notifications'
                }
                aria-label="Notifications"
                className={`relative flex h-9 w-9 items-center justify-center rounded-xl border transition-all active:scale-95 md:h-8 md:w-8 ${
                  notificationsEnabled
                    ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300 shadow-[0_0_12px_rgba(16,185,129,0.18)]'
                    : 'border-white/[0.08] bg-[#111114]/80 text-zinc-400 hover:border-white/15 hover:text-zinc-200'
                }`}
              >
                <Bell className="h-4 w-4" />
                {notificationsEnabled && (
                  <span className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-emerald-400 shadow-[0_0_6px_rgba(16,185,129,0.9)]" />
                )}
              </button>

              <button
                type="button"
                onClick={onOpenTunnel}
                title="Remote Access (DevTunnel)"
                aria-label="Remote Tunnel"
                className={`relative flex h-9 w-9 items-center justify-center rounded-xl border transition-all active:scale-95 md:h-8 md:w-8 ${
                  tunnelActive
                    ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300 shadow-[0_0_12px_rgba(16,185,129,0.18)]'
                    : 'border-white/[0.08] bg-[#111114]/80 text-zinc-400 hover:border-white/15 hover:text-zinc-200'
                }`}
              >
                <Globe className="h-4 w-4" />
                {tunnelActive && (
                  <span className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-emerald-400 shadow-[0_0_6px_rgba(16,185,129,0.9)]" />
                )}
              </button>

              <button
                type="button"
                onClick={() => onOpenNewModal(defaultNewWorkspaceId)}
                aria-label="New Session"
                className="flex h-9 items-center gap-1 rounded-xl bg-zinc-100 px-2.5 text-xs font-semibold text-zinc-950 shadow-sm transition-all hover:bg-white active:scale-95 md:h-8 sm:gap-1.5 sm:px-2.5"
              >
                <Plus className="h-3.5 w-3.5 stroke-[2.5]" />
                <span>New</span>
              </button>
            </div>
          </div>

          {/* Expandable Inline Search Input (16px on mobile to prevent iOS Safari zoom) */}
          {isSearchActive && (
            <div className="relative mt-2">
              <Search className="pointer-events-none absolute top-1/2 left-3.5 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
              <input
                ref={searchInputRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    setQuery('');
                    setSearchOpen(false);
                  }
                }}
                placeholder="Search sessions, repos, messages…"
                className="h-10 w-full rounded-xl border border-violet-400/30 bg-[#111115] pr-9 pl-9 text-[16px] text-zinc-100 placeholder:text-zinc-500 focus:border-violet-400/50 focus:outline-none sm:h-9 sm:text-[13px]"
              />
              <button
                type="button"
                onClick={() => {
                  if (query) {
                    setQuery('');
                    searchInputRef.current?.focus();
                  } else {
                    setSearchOpen(false);
                  }
                }}
                aria-label={query ? 'Clear search' : 'Close search'}
                className="absolute top-1/2 right-1.5 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-zinc-400 hover:bg-white/10 hover:text-zinc-200"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {/* Compact Machine Switcher (only when multiple machines are configured) */}
          {machines.length > 1 && (
            <div
              role="tablist"
              aria-label="Machines"
              className="no-scrollbar mt-2 flex items-center gap-1.5 overflow-x-auto pb-0.5"
            >
              {machines.map((machine) => {
                const isActive = machine.id === activeMachineId;
                const isConnecting = machine.connecting || (isActive && machineConnecting);
                const hasError = Boolean(machine.error || (isActive && machineError));
                const isConnected = machine.connected && !isConnecting;

                const dotClass = isConnecting
                  ? 'bg-amber-400 animate-pulse'
                  : hasError
                    ? 'bg-rose-400'
                    : isConnected
                      ? 'bg-emerald-400'
                      : 'bg-zinc-500';

                const pillClass = isActive
                  ? machine.isLocal
                    ? 'border-zinc-200/80 bg-zinc-100 text-zinc-950 shadow-sm'
                    : 'border-sky-400/50 bg-sky-500/18 text-sky-100 shadow-[0_0_0_1px_rgba(56,189,248,0.18)]'
                  : 'border-white/[0.08] bg-[#111115] text-zinc-400 hover:border-white/15 hover:text-zinc-200';

                const iconClass = isActive
                  ? machine.isLocal
                    ? 'text-zinc-700'
                    : 'text-sky-300'
                  : 'text-zinc-500';

                return (
                  <button
                    key={machine.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    onClick={() => onSelectMachine(machine.id)}
                    title={machine.target ? `${machine.label} (${machine.target})` : machine.label}
                    className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] font-medium transition-all active:scale-95 ${pillClass}`}
                  >
                    {machine.isLocal ? (
                      <Laptop className={`h-3 w-3 shrink-0 ${iconClass}`} />
                    ) : (
                      <Server className={`h-3 w-3 shrink-0 ${iconClass}`} />
                    )}
                    <span className="max-w-[110px] truncate">{machine.label}</span>
                    <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} />
                  </button>
                );
              })}
            </div>
          )}

          {/* Tier 1: Prominent Workspace Tabs Strip */}
          {workspaces.length > 0 && (
            <div
              role="tablist"
              aria-label="Workspaces"
              className="no-scrollbar mt-2 flex items-center gap-1.5 overflow-x-auto pb-0.5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={selectedWorkspaceId === 'all'}
                onClick={() => setSelectedWorkspaceId('all')}
                className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-[12px] font-semibold transition-all active:scale-95 ${
                  selectedWorkspaceId === 'all'
                    ? 'border-zinc-100 bg-zinc-100 text-zinc-950 shadow-sm'
                    : 'border-white/[0.09] bg-[#131318] text-zinc-300 hover:border-white/20 hover:text-zinc-100'
                }`}
              >
                {workspaceStats.anyBlocked ? (
                  <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-amber-400" />
                ) : workspaceStats.anyWorking ? (
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400" />
                ) : null}
                <span>All</span>
                <span
                  className={`rounded-full px-1.5 py-0.2 text-[10px] font-semibold ${
                    selectedWorkspaceId === 'all'
                      ? 'bg-zinc-950/12 text-zinc-900'
                      : 'bg-white/[0.07] text-zinc-400'
                  }`}
                >
                  {workspaceStats.totalNonArchived}
                </span>
              </button>

              {workspaces.map((ws) => {
                const isSelected = selectedWorkspaceId === ws.workspace_id;
                const stat = workspaceStats.map.get(ws.workspace_id);
                const wsCount = stat?.count ?? 0;
                const wsLabel = ws.label || `Workspace ${ws.number}`;

                return (
                  <button
                    key={ws.workspace_id}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    onClick={() => setSelectedWorkspaceId(ws.workspace_id)}
                    className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-[12px] font-medium transition-all active:scale-95 ${
                      isSelected
                        ? 'border-violet-400/45 bg-violet-500/18 text-violet-100 shadow-[0_0_0_1px_rgba(139,92,246,0.2)]'
                        : 'border-white/[0.08] bg-[#131318] text-zinc-300 hover:border-white/18 hover:text-zinc-100'
                    }`}
                  >
                    {stat?.hasBlocked ? (
                      <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-amber-400" />
                    ) : stat?.hasWorking ? (
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400" />
                    ) : null}
                    <span className="max-w-[130px] truncate">{wsLabel}</span>
                    <span
                      className={`rounded-full px-1.5 py-0.2 text-[10px] font-semibold ${
                        isSelected
                          ? 'bg-violet-300/20 text-violet-100'
                          : 'bg-white/[0.07] text-zinc-400'
                      }`}
                    >
                      {wsCount}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {/* Tier 2: Clear Status Filter Strip (visually distinct segmented bar) */}
          <div className="mt-2 flex items-center gap-1.5 rounded-xl border border-white/[0.06] bg-[#0d0d11]/95 p-1">
            <div
              role="tablist"
              aria-label="Session status filters"
              className="no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
            >
            {/* All */}
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'all'}
              onClick={() => setFilter('all')}
              className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[11.5px] font-medium transition-all active:scale-95 ${
                filter === 'all'
                  ? 'bg-white/[0.12] text-zinc-50 shadow-sm'
                  : 'text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200'
              }`}
            >
              <span>All</span>
              {counts.all > 0 && (
                <span
                  className={`rounded-full px-1.5 text-[10px] font-semibold ${
                    filter === 'all'
                      ? 'bg-white/15 text-zinc-100'
                      : 'bg-white/[0.06] text-zinc-500'
                  }`}
                >
                  {counts.all}
                </span>
              )}
            </button>

            {/* Needs Input */}
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'blocked'}
              onClick={() => setFilter('blocked')}
              className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[11.5px] font-medium transition-all active:scale-95 ${
                filter === 'blocked'
                  ? 'bg-amber-500/22 text-amber-200 shadow-[inset_0_0_0_1px_rgba(245,158,11,0.35)]'
                  : counts.blocked > 0
                    ? 'bg-amber-500/[0.08] text-amber-300/90 hover:bg-amber-500/15'
                    : 'text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200'
              }`}
            >
              {counts.blocked > 0 && (
                <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-amber-400" />
              )}
              <span>Needs Input</span>
              {counts.blocked > 0 && (
                <span
                  className={`rounded-full px-1.5 text-[10px] font-semibold ${
                    filter === 'blocked'
                      ? 'bg-amber-400/25 text-amber-100'
                      : 'bg-amber-500/20 text-amber-300'
                  }`}
                >
                  {counts.blocked}
                </span>
              )}
            </button>

            {/* Active */}
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'active'}
              onClick={() => setFilter('active')}
              className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[11.5px] font-medium transition-all active:scale-95 ${
                filter === 'active'
                  ? 'bg-emerald-500/18 text-emerald-200 shadow-[inset_0_0_0_1px_rgba(16,185,129,0.3)]'
                  : 'text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200'
              }`}
            >
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                  counts.active > 0 ? 'bg-emerald-400' : 'bg-zinc-600'
                }`}
              />
              <span>Active</span>
              {counts.active > 0 && (
                <span
                  className={`rounded-full px-1.5 text-[10px] font-semibold ${
                    filter === 'active'
                      ? 'bg-emerald-400/20 text-emerald-100'
                      : 'bg-white/[0.06] text-zinc-400'
                  }`}
                >
                  {counts.active}
                </span>
              )}
            </button>

            {/* Done */}
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'done'}
              onClick={() => setFilter('done')}
              className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[11.5px] font-medium transition-all active:scale-95 ${
                filter === 'done'
                  ? 'bg-white/[0.12] text-zinc-50 shadow-sm'
                  : 'text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200'
              }`}
            >
              <span>Done</span>
              {counts.done > 0 && (
                <span
                  className={`rounded-full px-1.5 text-[10px] font-semibold ${
                    filter === 'done'
                      ? 'bg-white/15 text-zinc-100'
                      : 'bg-white/[0.06] text-zinc-500'
                  }`}
                >
                  {counts.done}
                </span>
              )}
            </button>

            {/* Archived (shown whenever archived count > 0 or currently viewing archived) */}
            {showArchivedPill && (
              <button
                type="button"
                role="tab"
                aria-selected={filter === 'archived'}
                onClick={() => setFilter('archived')}
                className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[11.5px] font-medium transition-all active:scale-95 ${
                  filter === 'archived'
                    ? 'bg-violet-500/20 text-violet-200 shadow-[inset_0_0_0_1px_rgba(139,92,246,0.35)]'
                    : 'text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200'
                }`}
              >
                <Archive className="h-3 w-3 shrink-0" />
                <span>Archived</span>
                {counts.archived > 0 && (
                  <span
                    className={`rounded-full px-1.5 text-[10px] font-semibold ${
                      filter === 'archived'
                        ? 'bg-violet-400/25 text-violet-100'
                        : 'bg-white/[0.06] text-zinc-400'
                    }`}
                  >
                    {counts.archived}
                  </span>
                )}
              </button>
            )}
            </div>

            {/* Flat Recent vs Grouped by Workspace Toggle */}
            {selectedWorkspaceId === 'all' && workspaces.length > 1 && (
              <div className="shrink-0 border-l border-white/[0.08] pl-1.5">
                <button
                  type="button"
                  onClick={() => setGroupByWorkspace((v) => !v)}
                  aria-pressed={groupByWorkspace}
                  title={
                    groupByWorkspace
                      ? 'Grouped by workspace — tap for flat Recent ranking'
                      : 'Sorted by recent activity — tap to group by workspace'
                  }
                  className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border px-2 text-[11px] font-medium transition-all active:scale-95 ${
                    groupByWorkspace
                      ? 'border-violet-400/35 bg-violet-500/15 text-violet-200'
                      : 'border-emerald-400/30 bg-emerald-500/12 text-emerald-200 hover:border-emerald-400/45'
                  }`}
                >
                  {groupByWorkspace ? (
                    <>
                      <Layers className="h-3 w-3 shrink-0" />
                      <span>Grouped</span>
                    </>
                  ) : (
                    <>
                      <Clock className="h-3 w-3 shrink-0" />
                      <span>Recent</span>
                    </>
                  )}
                </button>
              </div>
            )}
          </div>
        </header>

        {/* Feed Content */}
        <div className="px-3.5 py-3.5 pb-[calc(5.25rem+env(safe-area-inset-bottom))] md:pb-4">
          {/* Remote Machine Error Banner */}
          {isRemoteMachine && machineError && (
            <div className="mb-3.5 flex items-center justify-between gap-2.5 rounded-2xl border border-rose-500/30 bg-rose-500/12 px-3.5 py-2.5 text-left">
              <div className="flex min-w-0 items-center gap-2.5">
                <AlertTriangle className="h-4 w-4 shrink-0 text-rose-300" />
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-rose-200">
                    {activeMachineLabel} connection error
                  </p>
                  <p className="truncate text-[11.5px] text-rose-300/85">{machineError}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => onSelectMachine(activeMachineId)}
                className="inline-flex h-8 shrink-0 items-center gap-1 rounded-xl border border-rose-400/35 bg-rose-500/20 px-2.5 text-[11.5px] font-semibold text-rose-100 transition-all hover:bg-rose-500/30 active:scale-95"
              >
                <RefreshCw className="h-3 w-3" />
                <span>Retry</span>
              </button>
            </div>
          )}

          {/* Urgent Blocked Banner (excludes archived panes) */}
          {blockedPanes.length > 0 && (
            <button
              type="button"
              onClick={() => onSelectPane(blockedPanes[0].pane_id)}
              className="mb-4 flex w-full items-center justify-between gap-3 rounded-2xl border border-amber-500/30 bg-gradient-to-r from-amber-500/15 via-amber-500/10 to-rose-500/10 px-4 py-3 text-left transition-all hover:border-amber-400/45 active:scale-[0.99]"
            >
              <div className="flex min-w-0 items-center gap-3">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-amber-500/20 text-amber-300">
                  <AlertTriangle className="h-4.5 w-4.5" />
                </div>
                <div className="min-w-0">
                  <p className="text-[13.5px] font-semibold text-amber-200">
                    {blockedPanes.length === 1
                      ? '1 agent needs your input'
                      : `${blockedPanes.length} agents need input`}
                  </p>
                  <p className="truncate text-[12px] text-amber-300/80">
                    Tap to respond to{' '}
                    {getPaneTitle(blockedPanes[0], tabsById.get(blockedPanes[0].tab_id))}
                  </p>
                </div>
              </div>
              <span className="shrink-0 rounded-full bg-amber-400/20 px-3 py-1 text-[11.5px] font-semibold text-amber-200">
                Respond
              </span>
            </button>
          )}

          {/* Workspace Groups or Flat Recent Cards */}
          {sortedFilteredPanes.length > 0 ? (
            showGroupHeaders ? (
              <div className="space-y-4">
                {groupedWorkspaces.map((section) => {
                  const isCollapsed = Boolean(collapsedWorkspaces[section.id]);
                  return (
                    <section key={section.id}>
                      <div className="mb-2 flex items-center justify-between gap-2 rounded-xl border border-white/[0.06] bg-white/[0.03] px-2.5 py-1.5">
                        <button
                          type="button"
                          onClick={() => toggleWorkspaceCollapsed(section.id)}
                          aria-expanded={!isCollapsed}
                          className="flex min-w-0 flex-1 items-center gap-2 text-left transition-colors hover:text-zinc-100"
                        >
                          <ChevronDown
                            className={`h-3.5 w-3.5 shrink-0 text-zinc-500 transition-transform duration-150 ${
                              isCollapsed ? '-rotate-90' : ''
                            }`}
                          />
                          {section.hasBlocked ? (
                            <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-amber-400" />
                          ) : section.hasWorking ? (
                            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400" />
                          ) : null}
                          <h2 className="truncate text-[11.5px] font-semibold tracking-wide text-zinc-300 uppercase">
                            {section.label}
                          </h2>
                          <span className="shrink-0 rounded-full bg-white/[0.06] px-1.5 py-0.2 text-[10px] font-semibold text-zinc-400">
                            {section.panes.length}
                          </span>
                        </button>

                        <button
                          type="button"
                          onClick={() => onOpenNewModal(section.id)}
                          aria-label={`New session in ${section.label}`}
                          title={`New session in ${section.label}`}
                          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-zinc-400 transition-colors hover:bg-white/10 hover:text-zinc-100 active:scale-95"
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                      </div>

                      {!isCollapsed && (
                        <div className="space-y-2.5">
                          {section.panes.map((pane) => renderCard(pane))}
                        </div>
                      )}
                    </section>
                  );
                })}
              </div>
            ) : (
              <div className="space-y-2.5">
                {sortedFilteredPanes.map((pane) => renderCard(pane))}
              </div>
            )
          ) : machineConnecting && !snapshot ? (
            <div className="mt-4 space-y-3">
              <div className="flex flex-col items-center justify-center rounded-2xl border border-sky-500/20 bg-sky-500/[0.06] px-5 py-8 text-center">
                <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl border border-sky-400/25 bg-sky-500/15 text-sky-300">
                  <Loader2 className="h-5 w-5 animate-spin" />
                </div>
                <p className="text-sm font-medium text-zinc-100">
                  Connecting to {activeMachineLabel} via SSH…
                </p>
                <p className="mt-1 max-w-[240px] text-xs leading-relaxed text-zinc-400">
                  Opening remote tunnel and loading active Herdr sessions.
                </p>
              </div>
              <div className="space-y-2.5 opacity-60">
                <div className="h-24 animate-pulse rounded-2xl border border-white/[0.06] bg-[#111115]" />
                <div className="h-24 animate-pulse rounded-2xl border border-white/[0.06] bg-[#111115]" />
              </div>
            </div>
          ) : (
            <div className="mt-10 flex flex-col items-center justify-center rounded-2xl border border-dashed border-white/10 bg-[#111114]/60 px-5 py-10 text-center">
              <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl border border-white/10 bg-zinc-900 text-zinc-400">
                {filter === 'archived' ? (
                  <Archive className="h-5 w-5" />
                ) : panes.length === 0 ? (
                  <Sparkles className="h-5 w-5" />
                ) : (
                  <Search className="h-5 w-5" />
                )}
              </div>
              <p className="text-sm font-medium text-zinc-200">
                {filter === 'archived'
                  ? 'No archived sessions'
                  : panes.length === 0
                    ? herdrConnected
                      ? 'No active sessions'
                      : "Herdr TUI isn't running yet"
                    : counts.all === 0 && counts.archived > 0 && !query
                      ? 'All sessions are archived'
                      : 'No matching sessions'}
              </p>
              <p className="mt-1 max-w-[280px] text-xs leading-relaxed text-zinc-500">
                {filter === 'archived' ? (
                  'Long-press or right-click any session card to archive it without closing the terminal.'
                ) : panes.length === 0 ? (
                  herdrConnected ? (
                    'Launch Claude, Codex, Copilot, or a shell in one tap.'
                  ) : (
                    <>
                      Open a terminal on your computer and run{' '}
                      <code className="rounded border border-white/10 bg-zinc-900 px-1.5 py-0.5 font-mono text-[11px] text-zinc-200">
                        herdr
                      </code>{' '}
                      — this page will connect automatically.
                    </>
                  )
                ) : counts.all === 0 && counts.archived > 0 && !query ? (
                  'Switch to Archived to view or restore hidden sessions.'
                ) : (
                  'Try clearing your search or switching workspace and status filters.'
                )}
              </p>
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                {filter === 'archived' ? (
                  <button
                    type="button"
                    onClick={() => {
                      setFilter('all');
                      setQuery('');
                    }}
                    className="rounded-xl border border-white/10 bg-white/5 px-3.5 py-2 text-xs font-medium text-zinc-200 hover:bg-white/10"
                  >
                    View active sessions
                  </button>
                ) : counts.all === 0 && counts.archived > 0 && !query ? (
                  <button
                    type="button"
                    onClick={() => setFilter('archived')}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-violet-400/35 bg-violet-500/15 px-3.5 py-2 text-xs font-medium text-violet-200 hover:bg-violet-500/25"
                  >
                    <Archive className="h-3.5 w-3.5" />
                    <span>View Archived ({counts.archived})</span>
                  </button>
                ) : panes.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => {
                      setFilter('all');
                      setSelectedWorkspaceId('all');
                      setQuery('');
                    }}
                    className="rounded-xl border border-white/10 bg-white/5 px-3.5 py-2 text-xs font-medium text-zinc-200 hover:bg-white/10"
                  >
                    Reset filters
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => onOpenNewModal(defaultNewWorkspaceId)}
                      className="rounded-xl bg-zinc-100 px-3.5 py-2 text-xs font-semibold text-zinc-950 hover:bg-white"
                    >
                      + New Session
                    </button>
                    {onOpenRawTui && (
                      <button
                        type="button"
                        onClick={onOpenRawTui}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-[#111114] px-3.5 py-2 text-xs font-medium text-zinc-300 hover:border-white/20 hover:text-white"
                      >
                        <Terminal className="h-3.5 w-3.5" />
                        Open TUI
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Floating Mobile New Session FAB */}
      <button
        type="button"
        onClick={() => onOpenNewModal(defaultNewWorkspaceId)}
        aria-label="New Session"
        className="fixed right-5 bottom-[max(1.25rem,env(safe-area-inset-bottom))] z-30 flex h-14 w-14 items-center justify-center rounded-full bg-zinc-100 text-zinc-950 shadow-xl shadow-black/60 transition-transform hover:bg-white active:scale-90 md:hidden"
      >
        <Plus className="h-6 w-6 stroke-[2.5]" />
      </button>

      {/* Long-Press / Context-Menu Session Action Sheet */}
      <SessionActionSheet
        open={Boolean(actionPane)}
        pane={actionPane}
        tab={actionTab}
        workspaceLabel={actionWorkspaceLabel}
        isArchived={actionPane ? archivedSet.has(actionPane.pane_id) : false}
        onClose={() => setActionPaneId(null)}
        onToggleArchive={onArchivePane}
        onRename={onRenamePane}
        onFocusDesktop={onFocusPaneDesktop}
        onClosePane={onClosePane}
      />
    </div>
  );
}
