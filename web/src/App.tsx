import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bell,
  ChevronLeft,
  Columns2,
  Command,
  Copy,
  Globe,
  Minus,
  Monitor,
  MoreHorizontal,
  PanelLeft,
  Plus,
  Rows2,
  Server,
  Sparkles,
  Terminal,
  Trash2,
} from 'lucide-react';
import { api, setUnauthorizedHandler } from './api';
import {
  APP_THEMES,
  applyTheme,
  loadStoredTheme,
  nextTheme,
  saveTheme,
  type AppTheme,
} from './utils/theme';
import type {
  AgentStatus,
  ChatTranscript,
  CreateSessionAgentKind,
  DetectedImage,
  PaneInfo,
  TabInfo,
  TunnelStatus,
  ViewMode,
} from './types';
import { useHerdrSocket } from './hooks/useHerdrSocket';
import { useDetectedImages } from './hooks/useDetectedImages';
import { usePushNotifications } from './hooks/usePushNotifications';
import { useVisualViewport } from './hooks/useVisualViewport';
import {
  basenamePath,
  getAgentMeta,
  getAgentTheme,
  getPaneTitle,
  getStatusMeta,
} from './utils/format';
import {
  cachedTranscriptFits,
  clearCachedTranscripts,
  forgetCachedTranscript,
  loadCachedTranscript,
  peekCachedTranscript,
  saveCachedTranscript,
  transcriptCacheKey,
} from './utils/transcriptCache';

/** The session a pane reports running (herdr's agent_session value), if any. */
function paneSessionRef(pane: PaneInfo): string {
  const value = pane.agent_session?.value;
  return typeof value === 'string' ? value : '';
}
import { SessionList } from './components/SessionList';
import { CleanReaderView, type ActiveSlashCommand } from './components/CleanReaderView';
import type { RawTuiHandle, TuiMode } from './components/RawTuiView';
import { MobileComposer, type MobileComposerHandle } from './components/MobileComposer';
import { TunnelModal } from './components/TunnelModal';
import { NewSessionModal } from './components/NewSessionModal';
import { NotificationsModal } from './components/NotificationsModal';
import { AuthGate } from './components/AuthGate';
import { QuickSwitcherModal } from './components/QuickSwitcherModal';
import { ImageLightbox } from './components/ImageLightbox';

const PaneTerminalView = lazy(() =>
  import('./components/PaneTerminalView').then((m) => ({ default: m.PaneTerminalView }))
);
const RawTuiView = lazy(() =>
  import('./components/RawTuiView').then((m) => ({ default: m.RawTuiView }))
);

interface ToastState {
  message: string;
  actionLabel?: string;
  onAction?: () => void;
}

const VIEW_MODES: { id: ViewMode; label: string }[] = [
  { id: 'clean', label: 'Chat' },
  { id: 'terminal', label: 'Term' },
  { id: 'tui', label: 'TUI' },
];

const RECENT_PANES_STORAGE_KEY = 'herdr_recent_activity_v2';
const MAX_RECENT_PANES = 200;

function loadLocalPaneActivity(): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(RECENT_PANES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        result[key] = value;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function saveLocalPaneActivity(map: Record<string, number>): void {
  try {
    window.localStorage.setItem(RECENT_PANES_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota / private browsing errors
  }
}

function serializeChatForImageScan(chat: ChatTranscript | null | undefined): string {
  if (!chat || chat.messages.length === 0) return '';
  const parts: string[] = [];
  for (const m of chat.messages) {
    if (m.text) parts.push(m.text);
    if (m.tools) {
      for (const t of m.tools) {
        if (t.summary) parts.push(t.summary);
        if (t.input) parts.push(t.input);
        if (t.output) parts.push(t.output);
      }
    }
  }
  return parts.join('\n');
}

function formatTranscriptForCopy(chat: ChatTranscript | null | undefined, cleanText: string): string {
  if (chat && chat.messages.length > 0) {
    const label = getAgentTheme(chat.source).label;
    return chat.messages
      .map((m) => {
        const speaker = m.role === 'user' ? 'You' : label;
        const toolLines = (m.tools ?? []).map((t) => `[${t.name}] ${t.summary}`).join('\n');
        return [
          `### ${speaker}`,
          toolLines,
          m.text.trim(),
        ]
          .filter(Boolean)
          .join('\n');
      })
      .join('\n\n');
  }
  return cleanText;
}

export function App() {
  useVisualViewport();

  const [authRequired, setAuthRequired] = useState(false);
  const [healthChecked, setHealthChecked] = useState(false);
  const [ptyAvailable, setPtyAvailable] = useState(true);

  const initialDeepLinkPane = useMemo(() => {
    if (typeof window === 'undefined') return null;
    const p = new URLSearchParams(window.location.search).get('pane')?.trim();
    return p || null;
  }, []);

  const [selectedPaneId, setSelectedPaneId] = useState<string | null>(initialDeepLinkPane);
  const [mobileScreen, setMobileScreen] = useState<'list' | 'session'>(
    initialDeepLinkPane ? 'session' : 'list'
  );
  const [viewMode, setViewMode] = useState<ViewMode>('clean');
  // TUI on a session opens that session; the Herdr TUI and a shell are one tap away.
  const [tuiMode, setTuiMode] = useState<TuiMode>('pane');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [fontSize, setFontSize] = useState<number>(() => {
    const saved = window.localStorage.getItem('herdr-font-size');
    const parsed = saved ? Number(saved) : 13;
    return Number.isFinite(parsed) && parsed >= 10 && parsed <= 18 ? parsed : 13;
  });
  const [theme, setTheme] = useState<AppTheme>(loadStoredTheme);
  useEffect(() => {
    applyTheme(theme);
    saveTheme(theme);
  }, [theme]);

  const [tunnelModalOpen, setTunnelModalOpen] = useState(false);
  const [newModalOpen, setNewModalOpen] = useState(false);
  const [newModalWorkspaceId, setNewModalWorkspaceId] = useState<string | null>(null);
  const [notificationsModalOpen, setNotificationsModalOpen] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [tunnelStatus, setTunnelStatus] = useState<TunnelStatus | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [launchedAgents, setLaunchedAgents] = useState<Record<string, CreateSessionAgentKind>>({});
  const [activeSlashCommands, setActiveSlashCommands] = useState<
    Record<string, ActiveSlashCommand>
  >({});
  const [localPaneActivity, setLocalPaneActivity] = useState<Record<string, number>>(() =>
    loadLocalPaneActivity()
  );

  const recordPaneInteraction = useCallback((machineId: string, paneId: string) => {
    if (!machineId || !paneId) return;
    const now = Date.now();
    const key = `${machineId}:${paneId}`;
    setLocalPaneActivity((prev) => {
      const next: Record<string, number> = {
        ...prev,
        [key]: Math.max(prev[key] ?? 0, now),
      };
      const entries = Object.entries(next);
      if (entries.length > MAX_RECENT_PANES) {
        entries.sort((a, b) => b[1] - a[1]);
        const trimmed = Object.fromEntries(entries.slice(0, MAX_RECENT_PANES));
        saveLocalPaneActivity(trimmed);
        return trimmed;
      }
      saveLocalPaneActivity(next);
      return next;
    });
  }, []);

  const push = usePushNotifications(healthChecked && !authRequired);

  const rawTuiRef = useRef<RawTuiHandle | null>(null);
  const composerRef = useRef<MobileComposerHandle | null>(null);
  const prevStatusesRef = useRef<Map<string, AgentStatus>>(new Map());
  const toastTimerRef = useRef<number | null>(null);
  const pendingPaneRef = useRef<{ paneId: string; expiresAt: number } | null>(
    initialDeepLinkPane ? { paneId: initialDeepLinkPane, expiresAt: Date.now() + 15000 } : null
  );
  const deepLinkConsumedRef = useRef(false);

  const showToast = useCallback(
    (
      message: string,
      opts?: { actionLabel?: string; onAction?: () => void; durationMs?: number }
    ) => {
      setToast({
        message,
        actionLabel: opts?.actionLabel,
        onAction: opts?.onAction,
      });
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
      const duration = opts?.durationMs ?? (opts?.actionLabel ? 4000 : 2200);
      toastTimerRef.current = window.setTimeout(() => setToast(null), duration);
    },
    []
  );

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  // Auth & health check
  const checkHealth = useCallback(async () => {
    try {
      const h = await api.health();
      setPtyAvailable(Boolean(h.ptyAvailable));
      setAuthRequired(Boolean(h.authRequired));
    } catch {
      // Unauthorized handler already flips authRequired on 401
    } finally {
      setHealthChecked(true);
    }
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setAuthRequired(true);
      setHealthChecked(true);
      // Signed out: saved conversations must not outlive access to them.
      void clearCachedTranscripts();
    });
    void checkHealth();
    return () => setUnauthorizedHandler(null);
  }, [checkHealth]);

  // Persist font size
  useEffect(() => {
    window.localStorage.setItem('herdr-font-size', String(fontSize));
  }, [fontSize]);

  // Fetch initial tunnel status once authenticated
  useEffect(() => {
    if (!healthChecked || authRequired) return;
    api
      .getTunnel()
      .then((status) => setTunnelStatus(status))
      .catch(() => {});
  }, [healthChecked, authRequired]);

  // Archive state: the hook's `archivedPaneIds` is the authoritative server list. Pending
  // user intents (latest per [machineId, paneId]) are an immutable Map, overlaid for display
  // until retired by: the server broadcast echoing their opId, settling of the latest REST
  // request, auto-restore, or close. The ref holds the same Map for synchronous checks.
  type ArchiveIntent = { opId: string; machineId: string; paneId: string; archived: boolean };
  const [archiveIntents, setArchiveIntents] = useState(() => new Map<string, ArchiveIntent>());
  const archiveIntentsRef = useRef(archiveIntents);
  const updateArchiveIntents = useCallback(
    (update: (next: Map<string, ArchiveIntent>) => void) => {
      const next = new Map(archiveIntentsRef.current);
      update(next);
      archiveIntentsRef.current = next;
      setArchiveIntents(next);
    },
    []
  );
  const retireArchiveIntent = useCallback(
    (key: string, opId?: string) => {
      const intent = archiveIntentsRef.current.get(key);
      if (!intent || (opId !== undefined && intent.opId !== opId)) return;
      updateArchiveIntents((next) => next.delete(key));
    },
    [updateArchiveIntents]
  );
  const handleArchiveAck = useCallback(
    (machineId: string, paneId: string, opId: string) =>
      retireArchiveIntent(JSON.stringify([machineId, paneId]), opId),
    [retireArchiveIntent]
  );

  const {
    socketState,
    herdrConnected,
    machines,
    activeMachineId,
    machineConnecting,
    machineError,
    snapshot,
    previews,
    paneActivity,
    paneOutputs,
    archivedPaneIds,
    setArchivedPaneIds,
    lastAutoRestored,
    tunnelUrl,
    lastError,
    selectMachine,
    subscribePane,
    refreshSnapshot,
    sendKeys,
    sendText,
    sendPrompt,
  } = useHerdrSocket(healthChecked && !authRequired, push.endpoint, handleArchiveAck);

  const activeMachine = useMemo(
    () => machines.find((m) => m.id === activeMachineId) ?? null,
    [machines, activeMachineId]
  );
  const activeMachineLabel =
    activeMachine?.label ?? (activeMachineId === 'local' ? 'Local' : activeMachineId);

  const mergedPaneActivity = useMemo(() => {
    const merged: Record<string, number> = { ...paneActivity };
    const prefix = `${activeMachineId}:`;
    for (const [key, ts] of Object.entries(localPaneActivity)) {
      if (!key.startsWith(prefix)) continue;
      const paneId = key.slice(prefix.length);
      if (!paneId) continue;
      merged[paneId] = Math.max(merged[paneId] ?? 0, ts);
    }
    return merged;
  }, [paneActivity, localPaneActivity, activeMachineId]);

  const tunnelActive = Boolean(tunnelUrl || tunnelStatus?.running);

  const tabsById = useMemo(() => {
    const map = new Map<string, TabInfo>();
    for (const tab of snapshot?.tabs ?? []) map.set(tab.tab_id, tab);
    return map;
  }, [snapshot]);

  const activeMachineIdRef = useRef(activeMachineId);
  activeMachineIdRef.current = activeMachineId;
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const tabsByIdRef = useRef(tabsById);
  tabsByIdRef.current = tabsById;

  const displayedArchivedPaneIds = useMemo(() => {
    const set = new Set(archivedPaneIds);
    let changed = false;
    for (const intent of archiveIntents.values()) {
      if (intent.machineId !== activeMachineId || set.has(intent.paneId) === intent.archived) {
        continue;
      }
      changed = true;
      if (intent.archived) set.add(intent.paneId);
      else set.delete(intent.paneId);
    }
    return changed ? [...set] : archivedPaneIds;
  }, [archivedPaneIds, archiveIntents, activeMachineId]);

  // Notify user when an archived pane is auto-restored because it became blocked
  useEffect(() => {
    if (!lastAutoRestored || lastAutoRestored.paneIds.length === 0) return;
    const panes = snapshotRef.current?.panes ?? [];
    const tabs = tabsByIdRef.current;
    const ids = lastAutoRestored.paneIds;
    // Auto-restore events arrive for the machine that is active right now.
    const originMachineId = activeMachineIdRef.current;
    // A server auto-restore is newer than any pending archive intent for those panes:
    // drop the intent so it neither hides the restore nor reconciles/rolls back later.
    for (const id of ids) retireArchiveIntent(JSON.stringify([originMachineId, id]));
    if (ids.length === 1) {
      const paneId = ids[0];
      const pane = panes.find((p) => p.pane_id === paneId);
      const title = pane ? getPaneTitle(pane, tabs.get(pane.tab_id)) : 'Session';
      showToast(`"${title}" needs input — restored from Archive`, {
        actionLabel: 'Open',
        durationMs: 4500,
        onAction: () => {
          if (activeMachineIdRef.current !== originMachineId) {
            // User switched machines since the toast appeared; go back to the origin pane.
            navigateToPaneRef.current(originMachineId, paneId);
            return;
          }
          setSelectedPaneId(paneId);
          setMobileScreen('session');
          setViewMode((cur) => (cur === 'tui' ? 'clean' : cur));
        },
      });
    } else {
      showToast(`${ids.length} sessions need input — restored from Archive`, {
        durationMs: 4500,
      });
    }
  }, [lastAutoRestored, showToast, retireArchiveIntent]);

  // Auto-select focused pane on initial snapshot (desktop) or keep selection valid
  useEffect(() => {
    const panes = snapshot?.panes ?? [];
    if (panes.length === 0) {
      if (!pendingPaneRef.current || Date.now() > pendingPaneRef.current.expiresAt) {
        setSelectedPaneId(null);
      }
      return;
    }
    if (selectedPaneId && panes.some((p) => p.pane_id === selectedPaneId)) {
      if (pendingPaneRef.current?.paneId === selectedPaneId) {
        pendingPaneRef.current = null;
      }
      return;
    }
    if (
      selectedPaneId &&
      pendingPaneRef.current?.paneId === selectedPaneId &&
      Date.now() < pendingPaneRef.current.expiresAt
    ) {
      return;
    }
    const preferred =
      panes.find((p) => p.pane_id === snapshot?.focused_pane_id) ??
      panes.find((p) => p.focused) ??
      panes[0];
    setSelectedPaneId(preferred.pane_id);
  }, [snapshot, selectedPaneId]);

  const activePane = useMemo(() => {
    if (!selectedPaneId || !snapshot) return null;
    return snapshot.panes.find((p) => p.pane_id === selectedPaneId) ?? null;
  }, [selectedPaneId, snapshot]);

  const activeTab = activePane ? tabsById.get(activePane.tab_id) : undefined;
  const activeOutput = activePane ? paneOutputs[activePane.pane_id] : undefined;
  const activeChat = activeOutput?.chat ?? null;
  const activeCleanText = activePane
    ? (activeOutput?.clean ?? previews[activePane.pane_id] ?? '')
    : '';

  // Until the pane's first live output arrives, show the saved copy of its conversation, but only
  // if it came from the session the pane runs now (a pane id can be reused after a restart).
  const activeCacheKey = activePane ? transcriptCacheKey(activeMachineId, activePane.pane_id) : null;
  const activeRefAgent = activePane?.agent ?? '';
  const activeRefCwd = activePane?.cwd ?? '';
  const activeRefSession = activePane ? paneSessionRef(activePane) : '';
  const hasLiveOutput = Boolean(activeOutput);
  const [cachedTranscriptVersion, setCachedTranscriptVersion] = useState(0);
  const cachedChat = useMemo(() => {
    // Bumped once a copy has loaded from the device store, so read the memory copy again.
    void cachedTranscriptVersion;
    if (hasLiveOutput || !activeCacheKey) return null;
    const saved = peekCachedTranscript(activeCacheKey);
    const current = { agent: activeRefAgent, cwd: activeRefCwd, session: activeRefSession };
    return saved && cachedTranscriptFits(saved.ref, current) ? saved.chat : null;
  }, [hasLiveOutput, activeCacheKey, activeRefAgent, activeRefCwd, activeRefSession, cachedTranscriptVersion]);
  const displayedChat = activeChat ?? cachedChat;

  useEffect(() => {
    if (!activeCacheKey || hasLiveOutput || peekCachedTranscript(activeCacheKey)) return;
    let cancelled = false;
    void loadCachedTranscript(activeCacheKey).then((record) => {
      if (!cancelled && record) setCachedTranscriptVersion((v) => v + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [activeCacheKey, hasLiveOutput]);

  useEffect(() => {
    if (!activeCacheKey) return;
    if (activeChat) {
      saveCachedTranscript(activeCacheKey, activeChat, {
        agent: activeRefAgent,
        cwd: activeRefCwd,
        session: activeRefSession,
      });
    } else if (hasLiveOutput) {
      // The live view says this pane shows no conversation now (e.g. a brand-new session):
      // a saved copy would be an older conversation, so it must not flash up next time.
      forgetCachedTranscript(activeCacheKey);
    }
  }, [activeCacheKey, activeChat, hasLiveOutput, activeRefAgent, activeRefCwd, activeRefSession]);

  // A finger resting on a session card fetches its transcript before the tap opens it.
  const prefetchRef = useRef({ inFlight: 0, lastAt: new Map<string, number>() });
  const paneOutputsRef = useRef(paneOutputs);
  paneOutputsRef.current = paneOutputs;
  const handlePrefetchPane = useCallback((paneId: string) => {
    const machineId = activeMachineIdRef.current;
    const key = transcriptCacheKey(machineId, paneId);
    const state = prefetchRef.current;
    const now = Date.now();
    if (paneOutputsRef.current[paneId]?.chat) return;
    if (state.inFlight >= 2 || now - (state.lastAt.get(key) ?? 0) < 5000) return;
    state.lastAt.set(key, now);
    state.inFlight += 1;
    void api
      .getPaneMessages(paneId, machineId)
      .then(({ chat }) => {
        // The live transcript may have arrived meanwhile: it is newer, keep it.
        if (activeMachineIdRef.current !== machineId || paneOutputsRef.current[paneId]?.chat) return;
        if (chat && chat.messages.length > 0) {
          const pane = snapshotRef.current?.panes.find((p) => p.pane_id === paneId);
          saveCachedTranscript(key, chat, {
            agent: pane?.agent ?? '',
            cwd: pane?.cwd ?? '',
            session: pane ? paneSessionRef(pane) : '',
          });
          setCachedTranscriptVersion((v) => v + 1);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        state.inFlight -= 1;
      });
  }, []);

  const imageScanText = useMemo(() => {
    if (viewMode === 'tui') return '';
    const chatText = serializeChatForImageScan(activeChat);
    if (!chatText) return activeCleanText;
    return activeCleanText ? `${chatText}\n${activeCleanText}` : chatText;
  }, [viewMode, activeChat, activeCleanText]);

  const detectedImages = useDetectedImages(
    imageScanText,
    viewMode === 'tui' ? undefined : activePane?.cwd,
    viewMode === 'tui' ? undefined : activeOutput?.inlineImages
  );

  // Reset lightbox when switching panes; clamp if detected images shrink
  useEffect(() => {
    setLightboxIndex(null);
  }, [selectedPaneId]);

  useEffect(() => {
    setLightboxIndex((cur) => {
      if (cur === null) return null;
      if (detectedImages.length === 0) return null;
      return Math.min(cur, detectedImages.length - 1);
    });
  }, [detectedImages.length]);

  const handleOpenImage = useCallback(
    (img: DetectedImage) => {
      const idx = detectedImages.findIndex((item) => item.id === img.id);
      if (idx >= 0) {
        setLightboxIndex(idx);
      }
    },
    [detectedImages]
  );

  // Subscribe to active pane output when in Chat or Term view
  useEffect(() => {
    if (viewMode === 'tui' || !selectedPaneId) {
      subscribePane(null);
      return;
    }
    subscribePane(selectedPaneId, 500);
  }, [activeMachineId, selectedPaneId, viewMode, subscribePane]);

  // Cmd/Ctrl+K quick switcher shortcut
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSwitcherOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const menuRef = useRef<HTMLDivElement>(null);

  // Close dropdown menu on outside click / Escape
  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && menuRef.current.contains(e.target as Node)) {
        return;
      }
      setMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  // Lightweight in-tab fallback browser Notification ONLY when Web Push is NOT subscribed
  // on this device AND the user enabled fallback alerts (avoids double notifications).
  useEffect(() => {
    const panes = snapshot?.panes ?? [];
    const prevMap = prevStatusesRef.current;

    const canFallbackNotify =
      !push.subscribed &&
      push.isActive &&
      push.notificationSupported &&
      Notification.permission === 'granted';

    if (canFallbackNotify) {
      for (const pane of panes) {
        const nextStatus = pane.agent_status ?? 'unknown';
        const prevStatus = prevMap.get(pane.pane_id);
        const wantsStatus =
          (nextStatus === 'blocked' && push.prefs.notifyBlocked) ||
          (nextStatus === 'done' && push.prefs.notifyDone);

        if (prevStatus !== undefined && prevStatus !== nextStatus && wantsStatus && document.hidden) {
          const paneTab = tabsById.get(pane.tab_id);
          const title = getPaneTitle(pane, paneTab);
          const agent = getAgentMeta(pane, paneTab).label;
          const body =
            nextStatus === 'blocked'
              ? `${agent} needs your input in ${title}`
              : `${agent} finished in ${title}`;
          try {
            const notif = new Notification(`Herdr · ${nextStatus === 'blocked' ? 'Input needed' : 'Done'}`, {
              body,
              icon: '/icon.svg',
              tag: `herdr-${pane.pane_id}`,
            });
            notif.onclick = () => {
              window.focus();
              setSelectedPaneId(pane.pane_id);
              setMobileScreen('session');
              setViewMode((cur) => (cur === 'tui' ? 'clean' : cur));
              notif.close();
            };
          } catch {
            // Notification creation may fail in some standalone contexts
          }
        }
      }
    }

    const nextMap = new Map<string, AgentStatus>();
    for (const pane of panes) {
      nextMap.set(pane.pane_id, pane.agent_status ?? 'unknown');
    }
    prevStatusesRef.current = nextMap;
  }, [
    snapshot,
    push.subscribed,
    push.isActive,
    push.notificationSupported,
    push.prefs.notifyBlocked,
    push.prefs.notifyDone,
    tabsById,
  ]);

  const lastHandledNavIdRef = useRef<string | null>(null);

  const navigateToPane = useCallback(
    (machineId?: string, paneId?: string) => {
      const targetMachine = machineId?.trim();
      const targetPane = paneId?.trim();

      // Dismiss any open modal/overlay so the user lands directly on the target session
      setMenuOpen(false);
      setNewModalOpen(false);
      setNotificationsModalOpen(false);
      setSwitcherOpen(false);
      setTunnelModalOpen(false);
      setLightboxIndex(null);

      const switchingMachine = Boolean(targetMachine && targetMachine !== activeMachineId);
      if (switchingMachine && targetMachine) {
        selectMachine(targetMachine);
        prevStatusesRef.current = new Map();
      }

      if (targetPane) {
        pendingPaneRef.current = { paneId: targetPane, expiresAt: Date.now() + 15000 };
        setSelectedPaneId(targetPane);
        setMobileScreen('session');
        setViewMode('clean');
        if (!switchingMachine) {
          refreshSnapshot();
        }
      } else if (switchingMachine) {
        pendingPaneRef.current = null;
        setSelectedPaneId(null);
        setMobileScreen('list');
      }
    },
    [activeMachineId, selectMachine, refreshSnapshot]
  );

  const navigateToPaneRef = useRef(navigateToPane);
  navigateToPaneRef.current = navigateToPane;

  const consumePendingNavCache = useCallback(async () => {
    if (typeof caches === 'undefined') return;
    try {
      const cache = await caches.open('herdr-nav-v1');
      const cached = await cache.match('/__herdr_pending_nav');
      if (!cached) return;
      await cache.delete('/__herdr_pending_nav');

      const data = (await cached.json()) as {
        id?: string;
        machineId?: string;
        paneId?: string;
        ts?: number;
      };
      if (!data) return;
      if (typeof data.ts === 'number' && Date.now() - data.ts > 60_000) return;
      if (data.id && lastHandledNavIdRef.current === data.id) return;
      if (data.id) {
        lastHandledNavIdRef.current = data.id;
      }
      if (data.machineId || data.paneId) {
        navigateToPaneRef.current(data.machineId, data.paneId);
      }
    } catch {
      // Cache Storage unavailable or malformed
    }
  }, []);

  const clearPendingNavCache = useCallback(() => {
    if (typeof caches === 'undefined') return;
    void caches
      .open('herdr-nav-v1')
      .then((cache) => cache.delete('/__herdr_pending_nav'))
      .catch(() => {});
  }, []);

  // Listen for push notification click deep-links via:
  // 1) Service Worker postMessage
  // 2) BroadcastChannel ('herdr-nav')
  // 3) Cache Storage ('herdr-nav-v1') on visibilitychange / focus / pageshow (iOS PWA wake)
  useEffect(() => {
    const handleNavPayload = (data: unknown) => {
      const payload = data as
        | { type?: string; id?: string; machineId?: string; paneId?: string }
        | undefined;
      if (payload?.type !== 'OPEN_PANE') return;
      if (payload.id && lastHandledNavIdRef.current === payload.id) return;
      if (payload.id) {
        lastHandledNavIdRef.current = payload.id;
      }
      clearPendingNavCache();
      navigateToPaneRef.current(payload.machineId, payload.paneId);
    };

    const handleSwMessage = (event: MessageEvent) => {
      handleNavPayload(event.data);
    };

    const hasSw = typeof navigator !== 'undefined' && 'serviceWorker' in navigator;
    if (hasSw) {
      navigator.serviceWorker.addEventListener('message', handleSwMessage);
    }

    let bc: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        bc = new BroadcastChannel('herdr-nav');
        bc.onmessage = (event) => handleNavPayload(event.data);
      } catch {
        bc = null;
      }
    }

    const wakeTimers: number[] = [];
    const scheduleConsumePendingNav = () => {
      void consumePendingNavCache();
      // Retry shortly after wake in case iOS foregrounded the PWA before sw.js finished cache.put()
      wakeTimers.push(window.setTimeout(() => void consumePendingNavCache(), 250));
      wakeTimers.push(window.setTimeout(() => void consumePendingNavCache(), 700));
    };

    const handleWake = () => {
      if (document.visibilityState === 'visible') {
        scheduleConsumePendingNav();
      }
    };
    const handleFocus = () => {
      scheduleConsumePendingNav();
    };

    if (hasSw) {
      void navigator.serviceWorker
        .getRegistration('/sw.js')
        .then((reg) => reg?.update())
        .catch(() => {});
    }

    document.addEventListener('visibilitychange', handleWake);
    window.addEventListener('focus', handleFocus);
    window.addEventListener('pageshow', handleFocus);

    return () => {
      for (const t of wakeTimers) {
        window.clearTimeout(t);
      }
      if (hasSw) {
        navigator.serviceWorker.removeEventListener('message', handleSwMessage);
      }
      if (bc) {
        bc.close();
      }
      document.removeEventListener('visibilitychange', handleWake);
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('pageshow', handleFocus);
    };
  }, [consumePendingNavCache, clearPendingNavCache]);

  // Read initial ?machine=...&pane=... deep-link params AND any pending Cache Storage nav
  useEffect(() => {
    if (!healthChecked || authRequired || deepLinkConsumedRef.current) return;
    deepLinkConsumedRef.current = true;

    const params = new URLSearchParams(window.location.search);
    const machineParam = params.get('machine') ?? undefined;
    const paneParam = params.get('pane') ?? undefined;

    if (machineParam || paneParam) {
      clearPendingNavCache();
      navigateToPaneRef.current(machineParam, paneParam);
      params.delete('machine');
      params.delete('pane');
      const nextSearch = params.toString();
      const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`;
      window.history.replaceState({}, '', nextUrl);
    } else {
      void consumePendingNavCache();
    }
  }, [healthChecked, authRequired, consumePendingNavCache, clearPendingNavCache]);

  const handleSelectMachine = useCallback(
    (machineId: string) => {
      const switching = machineId !== activeMachineId;
      selectMachine(machineId);
      if (switching) {
        pendingPaneRef.current = null;
        prevStatusesRef.current = new Map();
        setSelectedPaneId(null);
        setLightboxIndex(null);
        setMobileScreen('list');
      }
    },
    [activeMachineId, selectMachine]
  );

  const handleSelectPane = useCallback((paneId: string) => {
    setSelectedPaneId(paneId);
    setMobileScreen('session');
    setViewMode((cur) => (cur === 'tui' ? 'clean' : cur));
  }, []);

  const handleOpenRawTui = useCallback(() => {
    setTuiMode('herdr');
    setViewMode('tui');
    setMobileScreen('session');
  }, []);

  const handleOpenNewModal = useCallback((workspaceId?: string) => {
    setNewModalWorkspaceId(workspaceId ?? null);
    setNewModalOpen(true);
  }, []);

  const handleArchivePane = useCallback(
    (pane: PaneInfo, archived: boolean) => {
      // Capture the originating machine, pane ID and title now so a later Undo
      // targets the same pane even after the user switches machines.
      const machineId = activeMachineIdRef.current;
      const paneId = pane.pane_id;
      const title = getPaneTitle(pane, tabsByIdRef.current.get(pane.tab_id));
      const targetKey = JSON.stringify([machineId, paneId]);

      const apply = async (next: boolean): Promise<void> => {
        // Ephemeral unique operation ID; the server echoes it on the matching broadcast.
        const opId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
        updateArchiveIntents((intents) =>
          intents.set(targetKey, { opId, machineId, paneId, archived: next })
        );
        // False once superseded, acknowledged by its broadcast, or cancelled.
        const isLatest = () => archiveIntentsRef.current.get(targetKey)?.opId === opId;

        showToast(next ? `Archived "${title}"` : `Restored "${title}"`, {
          actionLabel: 'Undo',
          durationMs: 4000,
          onAction: () => {
            void apply(!next);
          },
        });

        try {
          const res = await api.setPaneArchived(paneId, next, machineId, opId);
          // Latest, unacknowledged intent succeeded: its broadcast was missed (socket down or
          // older server), so reconcile only this target from the reply.
          if (
            isLatest() &&
            activeMachineIdRef.current === machineId &&
            Array.isArray(res.archivedPaneIds)
          ) {
            const serverArchived = res.archivedPaneIds.includes(paneId);
            setArchivedPaneIds((prev) =>
              prev.includes(paneId) === serverArchived
                ? prev
                : serverArchived
                  ? [...prev, paneId]
                  : prev.filter((id) => id !== paneId)
            );
          }
        } catch {
          if (isLatest()) showToast('Failed to update archive');
        } finally {
          // Settling the latest intent drops its overlay; on failure this reverts the
          // pane to the authoritative server state.
          retireArchiveIntent(targetKey, opId);
        }
      };

      return apply(archived);
    },
    [retireArchiveIntent, setArchivedPaneIds, showToast, updateArchiveIntents]
  );

  const handleRenamePane = useCallback(
    async (pane: PaneInfo, label: string) => {
      await api.renamePane(pane.pane_id, label, pane.tab_id, activeMachineId);
      refreshSnapshot();
      showToast('Renamed');
    },
    [activeMachineId, refreshSnapshot, showToast]
  );

  const handleFocusPaneDesktop = useCallback(
    async (pane: PaneInfo) => {
      await api.focusPane(pane.pane_id, activeMachineId);
      showToast(
        activeMachineId !== 'local' ? `Focused on ${activeMachineLabel}` : 'Focused on desktop'
      );
    },
    [activeMachineId, activeMachineLabel, showToast]
  );

  const selectedPaneIdRef = useRef(selectedPaneId);
  selectedPaneIdRef.current = selectedPaneId;

  // Throws on failure so callers can surface the error. After the (possibly slow)
  // response, only touch UI state if the user is still on the originating machine,
  // and only leave the session view if the closed pane is still the selected one.
  const handleCloseSpecificPane = useCallback(
    async (pane: PaneInfo) => {
      const machineId = activeMachineIdRef.current;
      const paneId = pane.pane_id;
      const terminalId = pane.terminal_id;
      await api.closePane(paneId, machineId);
      // Confirmed close: forget the original terminal's draft even if the user has since
      // switched machines (pane IDs can be reused by a replacement terminal).
      composerRef.current?.discardDraft(machineId, paneId, terminalId);
      if (activeMachineIdRef.current === machineId) {
        // A newer terminal may already occupy the same pane ID; leave its UI state alone.
        const current = snapshotRef.current?.panes.find((p) => p.pane_id === paneId);
        const replaced = Boolean(terminalId && current && current.terminal_id !== terminalId);
        if (!replaced) {
          retireArchiveIntent(JSON.stringify([machineId, paneId]));
          setArchivedPaneIds((prev) => prev.filter((id) => id !== paneId));
          if (selectedPaneIdRef.current === paneId) {
            setSelectedPaneId(null);
            setMobileScreen('list');
          }
        }
        refreshSnapshot();
      } else {
        retireArchiveIntent(JSON.stringify([machineId, paneId]));
      }
      showToast('Session closed');
    },
    [retireArchiveIntent, refreshSnapshot, setArchivedPaneIds, showToast]
  );

  const handleCopyTranscript = useCallback(async () => {
    setMenuOpen(false);
    const content = formatTranscriptForCopy(activeChat, activeCleanText).trim();
    if (!content) {
      showToast('Nothing to copy yet');
      return;
    }
    try {
      await navigator.clipboard.writeText(content);
      showToast('Copied transcript');
    } catch {
      showToast('Clipboard unavailable');
    }
  }, [activeChat, activeCleanText, showToast]);

  const handleFocusDesktop = useCallback(async () => {
    if (!activePane) return;
    setMenuOpen(false);
    try {
      await api.focusPane(activePane.pane_id, activeMachineId);
      showToast(
        activeMachineId !== 'local' ? `Focused on ${activeMachineLabel}` : 'Focused on desktop'
      );
    } catch {
      showToast('Failed to focus pane');
    }
  }, [activePane, activeMachineId, activeMachineLabel, showToast]);

  const handleSplitQuick = useCallback(
    async (direction: 'right' | 'down') => {
      if (!activePane) return;
      setMenuOpen(false);
      try {
        const res = await api.splitPane(
          activePane.pane_id,
          { direction, focus: true },
          activeMachineId
        );
        refreshSnapshot();
        if (res.paneId) {
          setSelectedPaneId(res.paneId);
        }
        showToast(`Split ${direction}`);
      } catch {
        showToast('Failed to split pane');
      }
    },
    [activePane, activeMachineId, refreshSnapshot, showToast]
  );

  // In-session menu Close Pane needs a second tap; dismissing the menu or any
  // target change (including A -> B -> A, or a replacement terminal reusing the
  // pane ID) disarms it.
  const [closeArmed, setCloseArmed] = useState(false);
  useEffect(() => {
    setCloseArmed(false);
  }, [menuOpen, activeMachineId, activePane?.pane_id, activePane?.terminal_id]);

  const handleClosePane = useCallback(async () => {
    if (!activePane) return;
    setMenuOpen(false);
    try {
      await handleCloseSpecificPane(activePane);
    } catch {
      showToast('Failed to close pane');
    }
  }, [activePane, handleCloseSpecificPane, showToast]);

  const handleSendPrompt = useCallback(
    async (text: string, opts?: { onlyWhenReady?: boolean }) => {
      if (!activePane) return;
      const paneKey = `${activeMachineId}:${activePane.pane_id}`;
      const trimmed = text.trim();
      const slashCommand = trimmed.startsWith('/')
        ? { command: trimmed.split(/\s+/)[0] || trimmed, sentAt: Date.now(), baselineClean: activeCleanText }
        : null;
      if (slashCommand) {
        setActiveSlashCommands((prev) => ({ ...prev, [paneKey]: slashCommand }));
      } else {
        setActiveSlashCommands((prev) => {
          if (!prev[paneKey]) return prev;
          const next = { ...prev };
          delete next[paneKey];
          return next;
        });
      }
      recordPaneInteraction(activeMachineId, activePane.pane_id);
      try {
        await sendPrompt(activePane.pane_id, text, undefined, opts?.onlyWhenReady);
      } catch (err) {
        // Nothing reached the agent: stop waiting for this command's output (unless a newer one came).
        if (slashCommand) {
          setActiveSlashCommands((prev) => {
            if (prev[paneKey] !== slashCommand) return prev;
            const next = { ...prev };
            delete next[paneKey];
            return next;
          });
        }
        throw err;
      }
    },
    [activePane, activeMachineId, activeCleanText, recordPaneInteraction, sendPrompt]
  );

  const handleDismissSlashCommand = useCallback(() => {
    if (!activePane) return;
    const paneKey = `${activeMachineId}:${activePane.pane_id}`;
    setActiveSlashCommands((prev) => {
      if (!prev[paneKey]) return prev;
      const next = { ...prev };
      delete next[paneKey];
      return next;
    });
  }, [activePane, activeMachineId]);

  const handleSendKeys = useCallback(
    async (keys: string[]) => {
      if (!activePane) return;
      recordPaneInteraction(activeMachineId, activePane.pane_id);
      await sendKeys(activePane.pane_id, keys);
    },
    [activePane, activeMachineId, recordPaneInteraction, sendKeys]
  );

  const handleSendText = useCallback(
    async (text: string) => {
      if (!activePane) return;
      recordPaneInteraction(activeMachineId, activePane.pane_id);
      await sendText(activePane.pane_id, text);
    },
    [activePane, activeMachineId, recordPaneInteraction, sendText]
  );

  const activePaneId = activePane?.pane_id ?? null;
  // Throws when the computer cannot be reached, so a menu answer can say so instead of guessing.
  const handleReadActivePaneText = useCallback(async (): Promise<string | null> => {
    if (!activePaneId) return null;
    const { text } = await api.readPaneVisibleText(activePaneId, activeMachineId);
    return typeof text === 'string' ? text : null;
  }, [activePaneId, activeMachineId]);

  const handleSendRawInput = useCallback((data: string): boolean => {
    return rawTuiRef.current?.sendInput(data) ?? false;
  }, []);

  const handleMobileTerminalTap = useCallback(() => {
    composerRef.current?.focusInput();
  }, []);

  if (!healthChecked) {
    return (
      <div className="app-shell flex items-center justify-center bg-[#09090b]">
        <div className="flex flex-col items-center gap-3">
          <img
            src="/icon.svg"
            alt="Herdr"
            className="h-12 w-12 animate-pulse rounded-2xl border border-white/10"
          />
          <span className="text-xs text-zinc-500">Connecting to Herdr…</span>
        </div>
      </div>
    );
  }

  if (authRequired) {
    return (
      <AuthGate
        onAuthenticated={() => {
          setAuthRequired(false);
          void checkHealth();
        }}
      />
    );
  }

  const activeTitle = activePane ? getPaneTitle(activePane, activeTab) : 'Herdr TUI';
  const activeStatus = activePane ? getStatusMeta(activePane.agent_status) : null;
  const activeFolder = activePane ? basenamePath(activePane.cwd) : '';
  // herdr can show one pane on its own only on this computer.
  const tuiPaneId = activeMachineId === 'local' ? (activePane?.pane_id ?? null) : null;
  const showSessionDetails = viewMode !== 'tui' || (tuiMode === 'pane' && Boolean(tuiPaneId));
  const pendingLaunchedKind = selectedPaneId
    ? launchedAgents[`${activeMachineId}:${selectedPaneId}`]
    : undefined;
  const pendingLaunchedTheme =
    pendingLaunchedKind && pendingLaunchedKind !== 'shell'
      ? getAgentTheme(pendingLaunchedKind)
      : null;

  return (
    <div className="app-shell flex bg-[#09090b] text-zinc-100">
      {/* Left Sidebar (Desktop) / Full-Screen Home Feed (Mobile when mobileScreen === 'list') */}
      <aside
        className={`${
          mobileScreen === 'list' ? 'flex w-full' : 'hidden'
        } h-full shrink-0 border-r border-white/[0.08] md:flex ${
          sidebarOpen ? 'md:w-[320px] lg:w-[348px]' : 'md:hidden'
        }`}
      >
        <SessionList
          snapshot={snapshot}
          previews={previews}
          paneActivity={mergedPaneActivity}
          selectedPaneId={selectedPaneId}
          archivedPaneIds={displayedArchivedPaneIds}
          socketState={socketState}
          herdrConnected={herdrConnected}
          machines={machines}
          activeMachineId={activeMachineId}
          machineConnecting={machineConnecting}
          machineError={machineError}
          tunnelActive={tunnelActive}
          notificationsEnabled={push.isActive}
          theme={theme}
          onCycleTheme={() => setTheme((cur) => nextTheme(cur))}
          onSelectMachine={handleSelectMachine}
          onSelectPane={handleSelectPane}
          onArchivePane={handleArchivePane}
          onRenamePane={handleRenamePane}
          onFocusPaneDesktop={handleFocusPaneDesktop}
          onClosePane={handleCloseSpecificPane}
          onOpenTunnel={() => setTunnelModalOpen(true)}
          onOpenNewModal={handleOpenNewModal}
          onOpenNotifications={() => setNotificationsModalOpen(true)}
          onOpenRawTui={handleOpenRawTui}
          onPrefetchPane={handlePrefetchPane}
        />
      </aside>

      {/* Main Session Workspace */}
      <main
        className={`${
          mobileScreen === 'session' ? 'flex' : 'hidden md:flex'
        } relative min-w-0 flex-1 flex-col overflow-hidden bg-[#09090b]`}
      >
        {/* Compact 44px Native iOS Frosted Header (overlays Chat so prose scrolls seamlessly beneath status bar) */}
        <header
          className={`ios-glass-header pt-safe z-30 border-b border-white/[0.06] px-2 sm:px-3.5 ${
            viewMode === 'clean' && activePane
              ? 'absolute inset-x-0 top-0'
              : 'relative shrink-0'
          }`}
        >
          <div className="flex h-11 items-center justify-between gap-2 sm:h-12">
            {/* Left: Back (mobile) / Sidebar toggle (desktop) + Truncated Title, Status Dot & Folder Subtitle */}
            <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2">
              <button
                type="button"
                onClick={() => setMobileScreen('list')}
                aria-label="Back to sessions"
                className="flex h-10 w-9 shrink-0 items-center justify-center rounded-xl text-zinc-300 transition-colors hover:bg-white/[0.07] active:scale-95 md:hidden"
              >
                <ChevronLeft className="h-5 w-5" />
              </button>

              <button
                type="button"
                onClick={() => setSidebarOpen((v) => !v)}
                aria-label="Toggle sidebar"
                title="Toggle sidebar"
                className="hidden h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-white/[0.07] bg-[#111114] text-zinc-400 transition-colors hover:border-white/15 hover:text-zinc-200 md:flex"
              >
                <PanelLeft className="h-4 w-4" />
              </button>

              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  {activeStatus && showSessionDetails && (
                    <span
                      title={activeStatus.label}
                      className={`h-2 w-2 shrink-0 rounded-full ${activeStatus.dotClass} ${
                        activeStatus.pulse ? 'animate-pulse' : ''
                      }`}
                    />
                  )}
                  <h2 className="truncate text-[14.5px] font-semibold tracking-tight text-zinc-100">
                    {showSessionDetails ? activeTitle : 'Herdr TUI'}
                  </h2>
                  {activeMachineId !== 'local' && (
                    <span className="hidden shrink-0 items-center gap-1 rounded-full border border-sky-400/30 bg-sky-500/15 px-2 py-0.5 text-[10.5px] font-semibold text-sky-300 sm:inline-flex">
                      <Server className="h-2.5 w-2.5 shrink-0" />
                      <span className="max-w-[72px] truncate">{activeMachineLabel}</span>
                    </span>
                  )}
                </div>
                {(activeMachineId !== 'local' ||
                  (showSessionDetails && (activeFolder || activeStatus))) && (
                  <p className="flex min-w-0 items-center gap-1 text-[11px] text-zinc-500">
                    {/* Small remote screens: the machine name takes the whole second line so the
                        title keeps line one; folder/status return from sm up. */}
                    {activeMachineId !== 'local' && (
                      <span className="inline-flex min-w-0 items-center gap-1 font-semibold text-sky-300 sm:hidden">
                        <Server className="h-2.5 w-2.5 shrink-0" />
                        <span className="truncate">{activeMachineLabel}</span>
                      </span>
                    )}
                    {showSessionDetails && (activeFolder || activeStatus) && (
                      <span
                        className={`truncate ${activeMachineId !== 'local' ? 'hidden sm:inline' : ''}`}
                      >
                        {activeFolder
                          ? activeStatus && activeStatus.status !== 'unknown'
                            ? `${activeFolder} · ${activeStatus.label}`
                            : activeFolder
                          : activeStatus?.label}
                      </span>
                    )}
                  </p>
                )}
              </div>
            </div>

            {/* Right: Compact Chat | Term | TUI Pill Switcher + Desktop Cmd+K + More Menu */}
            <div className="flex shrink-0 items-center gap-1.5">
              <div className="inline-flex rounded-xl border border-white/[0.08] bg-[#111115] p-0.5">
                {VIEW_MODES.map((m) => {
                  const active = viewMode === m.id;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => {
                        // Coming to TUI from a session opens that session.
                        if (m.id === 'tui' && viewMode !== 'tui') setTuiMode('pane');
                        setViewMode(m.id);
                      }}
                      className={`h-8 rounded-lg px-2.5 text-xs font-medium transition-all sm:px-3 ${
                        active
                          ? 'bg-zinc-100 text-zinc-950 shadow-sm'
                          : 'text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      {m.label}
                    </button>
                  );
                })}
              </div>

              {/* Desktop Quick Switcher Button */}
              <button
                type="button"
                onClick={() => setSwitcherOpen(true)}
                title="Quick Switcher (Ctrl/Cmd+K)"
                className="hidden h-9 items-center gap-1 rounded-xl border border-white/[0.08] bg-[#111115] px-2.5 text-xs text-zinc-400 transition-colors hover:border-white/15 hover:text-zinc-200 lg:inline-flex"
              >
                <Command className="h-3.5 w-3.5" />
                <span>K</span>
              </button>

              {/* More Menu */}
              <div ref={menuRef} className="relative">
                <button
                  type="button"
                  onClick={() => setMenuOpen((v) => !v)}
                  aria-label="Session actions"
                  aria-expanded={menuOpen}
                  className={`flex h-9 w-9 items-center justify-center rounded-xl border transition-all active:scale-95 ${
                    menuOpen
                      ? 'border-white/25 bg-white/12 text-white'
                      : 'border-white/[0.08] bg-[#111115] text-zinc-300 hover:border-white/15 hover:text-white'
                  }`}
                >
                  <MoreHorizontal className="h-4.5 w-4.5" />
                </button>

                {menuOpen && (
                  <div className="absolute right-0 z-50 mt-2 w-60 overflow-hidden rounded-2xl border border-white/15 bg-[#16161b] p-1.5 shadow-[0_16px_48px_rgba(0,0,0,0.75)]">
                    {/* Font Size Row */}
                    <div className="flex items-center justify-between rounded-xl px-2.5 py-2 text-xs text-zinc-300">
                      <span>Font size</span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setFontSize((s) => Math.max(10, s - 1))}
                          className="flex h-7 w-7 items-center justify-center rounded-lg border border-white/10 bg-[#0d0d10] hover:bg-white/10"
                        >
                          <Minus className="h-3.5 w-3.5" />
                        </button>
                        <span className="w-7 text-center font-mono text-xs">{fontSize}</span>
                        <button
                          type="button"
                          onClick={() => setFontSize((s) => Math.min(18, s + 1))}
                          className="flex h-7 w-7 items-center justify-center rounded-lg border border-white/10 bg-[#0d0d10] hover:bg-white/10"
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>

                    {/* Theme Selector Row */}
                    <div className="space-y-1.5 rounded-xl px-2.5 py-2 text-xs text-zinc-300">
                      <span>Theme</span>
                      <div className="grid grid-cols-3 gap-1 rounded-xl border border-white/[0.08] bg-[#0d0d10] p-0.5">
                        {APP_THEMES.map((option) => (
                          <button
                            key={option.id}
                            type="button"
                            aria-pressed={theme === option.id}
                            onClick={() => setTheme(option.id)}
                            className={`rounded-lg px-2 py-1 text-[11px] font-medium transition-colors ${
                              theme === option.id
                                ? 'bg-zinc-100 text-zinc-950 shadow-sm'
                                : 'text-zinc-400 hover:text-zinc-200'
                            }`}
                          >
                            {option.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="my-1 h-px bg-white/[0.07]" />

                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        handleOpenNewModal();
                      }}
                      className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2.5 text-left text-xs font-medium text-zinc-200 hover:bg-white/[0.07]"
                    >
                      <Plus className="h-3.5 w-3.5 text-zinc-400" />
                      <span>New Session</span>
                    </button>

                    {activePane && (
                      <>
                        <button
                          type="button"
                          onClick={() => void handleCopyTranscript()}
                          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2.5 text-left text-xs font-medium text-zinc-200 hover:bg-white/[0.07]"
                        >
                          <Copy className="h-3.5 w-3.5 text-zinc-400" />
                          <span>Copy Transcript</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleFocusDesktop()}
                          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2.5 text-left text-xs font-medium text-zinc-200 hover:bg-white/[0.07]"
                        >
                          <Monitor className="h-3.5 w-3.5 text-zinc-400" />
                          <span>Focus on Desktop</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleSplitQuick('right')}
                          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2.5 text-left text-xs font-medium text-zinc-200 hover:bg-white/[0.07]"
                        >
                          <Columns2 className="h-3.5 w-3.5 text-zinc-400" />
                          <span>Split Right</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleSplitQuick('down')}
                          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2.5 text-left text-xs font-medium text-zinc-200 hover:bg-white/[0.07]"
                        >
                          <Rows2 className="h-3.5 w-3.5 text-zinc-400" />
                          <span>Split Down</span>
                        </button>
                      </>
                    )}

                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        setNotificationsModalOpen(true);
                      }}
                      className="flex w-full items-center justify-between rounded-xl px-2.5 py-2.5 text-left text-xs font-medium text-zinc-200 hover:bg-white/[0.07]"
                    >
                      <span className="flex items-center gap-2.5">
                        <Bell className="h-3.5 w-3.5 text-zinc-400" />
                        <span>Notifications</span>
                      </span>
                      {push.isActive && <span className="h-2 w-2 rounded-full bg-emerald-400" />}
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        setTunnelModalOpen(true);
                      }}
                      className="flex w-full items-center justify-between rounded-xl px-2.5 py-2.5 text-left text-xs font-medium text-zinc-200 hover:bg-white/[0.07]"
                    >
                      <span className="flex items-center gap-2.5">
                        <Globe className="h-3.5 w-3.5 text-zinc-400" />
                        <span>Tunnel & QR</span>
                      </span>
                      {tunnelActive && <span className="h-2 w-2 rounded-full bg-emerald-400" />}
                    </button>

                    {activePane && viewMode !== 'tui' && (
                      <>
                        <div className="my-1 h-px bg-white/[0.07]" />
                        <button
                          type="button"
                          onClick={() => {
                            if (closeArmed) void handleClosePane();
                            else setCloseArmed(true);
                          }}
                          className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2.5 text-left text-xs font-medium hover:bg-rose-500/15 ${
                            closeArmed ? 'bg-rose-500/20 text-rose-200' : 'text-rose-300'
                          }`}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          <span>{closeArmed ? 'Tap again to terminate terminal' : 'Close Pane'}</span>
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        </header>

        {/* Subtle error banner if backend reports an error */}
        {lastError && (
          <div
            className={`z-20 shrink-0 border-b border-rose-500/20 bg-rose-500/10 px-3.5 py-1.5 text-xs text-rose-200 ${
              viewMode === 'clean' && activePane
                ? 'mt-[calc(var(--safe-top-effective,0px)+2.75rem)] sm:mt-12'
                : ''
            }`}
          >
            {lastError}
          </div>
        )}

        {/* Active View Content */}
        <div className="relative min-h-0 flex-1 overflow-hidden">
          {viewMode === 'tui' ? (
            <Suspense
              fallback={
                <div className="flex h-full w-full flex-1 items-center justify-center bg-[#09090b] text-xs text-zinc-500">
                  Loading terminal…
                </div>
              }
            >
              <RawTuiView
                ref={rawTuiRef}
                fontSize={fontSize}
                ptyAvailable={ptyAvailable}
                machineId={activeMachineId}
                machineLabel={activeMachineLabel}
                mode={tuiMode}
                onModeChange={setTuiMode}
                paneId={tuiPaneId}
                onMobileTap={handleMobileTerminalTap}
              />
            </Suspense>
          ) : activePane ? (
            viewMode === 'clean' ? (
              <CleanReaderView
                clean={activeCleanText}
                chat={displayedChat}
                chatIsCached={!activeChat && Boolean(cachedChat)}
                onReadPaneText={handleReadActivePaneText}
                pane={activePane}
                expectedBrand={launchedAgents[`${activeMachineId}:${activePane.pane_id}`]}
                tabLabel={activeTab?.label}
                fontSize={fontSize}
                updatedAt={activeOutput?.ts}
                detectedImages={detectedImages}
                activeSlashCommand={
                  activeSlashCommands[`${activeMachineId}:${activePane.pane_id}`] ?? null
                }
                onDismissSlashCommand={handleDismissSlashCommand}
                onSendKeys={handleSendKeys}
                onOpenImage={handleOpenImage}
                onQuickPrompt={(text) => void handleSendPrompt(text)}
                onSwitchToTerm={() => setViewMode('terminal')}
              />
            ) : (
              <Suspense
                fallback={
                  <div className="flex h-full w-full flex-1 items-center justify-center bg-[#09090b] text-xs text-zinc-500">
                    Loading terminal…
                  </div>
                }
              >
                <PaneTerminalView
                  paneId={activePane.pane_id}
                  ansi={activeOutput?.ansi ?? ''}
                  revision={activeOutput?.revision ?? 0}
                  fontSize={fontSize}
                  detectedImages={detectedImages}
                  onOpenImage={handleOpenImage}
                  onSendKeys={(keys) => void handleSendKeys(keys)}
                  onSendText={(text) => void handleSendText(text)}
                  onMobileTap={handleMobileTerminalTap}
                />
              </Suspense>
            )
          ) : pendingLaunchedTheme ? (
            <div className="flex h-full flex-col items-center justify-center px-6 pt-[calc(var(--safe-top-effective,0px)+3rem)] text-center">
              <div
                className={`mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border ${pendingLaunchedTheme.avatarClass} ${pendingLaunchedTheme.glowClass}`}
              >
                {pendingLaunchedTheme.iconKind === 'sparkles' ? (
                  <Sparkles className="h-6 w-6 animate-pulse" />
                ) : (
                  <Terminal className="h-6 w-6 animate-pulse" />
                )}
              </div>
              <h3 className="text-base font-semibold text-zinc-100">
                Starting {pendingLaunchedTheme.displayName}…
              </h3>
              <p className="mt-1.5 max-w-xs text-xs leading-relaxed text-zinc-500">
                Setting up your terminal workspace
              </p>
            </div>
          ) : (
            <div className="flex h-full flex-col items-center justify-center px-6 text-center">
              <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border border-white/10 bg-[#111114] text-zinc-400">
                <Sparkles className="h-6 w-6" />
              </div>
              <h3 className="text-base font-semibold text-zinc-100">No session selected</h3>
              <p className="mt-1.5 max-w-xs text-xs leading-relaxed text-zinc-500">
                Pick an active coding agent from the sidebar, launch a new session, or open the full Herdr TUI.
              </p>
              <div className="mt-5 flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => handleOpenNewModal()}
                  className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-zinc-100 px-4 text-xs font-semibold text-zinc-950 hover:bg-white"
                >
                  <Plus className="h-3.5 w-3.5 stroke-[2.5]" />
                  <span>New Session</span>
                </button>
                <button
                  type="button"
                  onClick={handleOpenRawTui}
                  className="inline-flex h-10 items-center gap-1.5 rounded-xl border border-white/10 bg-[#111114] px-4 text-xs font-medium text-zinc-300 hover:border-white/20 hover:text-white"
                >
                  <Terminal className="h-3.5 w-3.5" />
                  <span>Raw TUI</span>
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Bottom Composer & Quick Controls */}
        <MobileComposer
          ref={composerRef}
          pane={activePane}
          panes={snapshot?.panes}
          tab={activeTab}
          machineId={activeMachineId}
          expectedBrand={
            activePane ? launchedAgents[`${activeMachineId}:${activePane.pane_id}`] : undefined
          }
          viewMode={viewMode}
          onSendPrompt={handleSendPrompt}
          onSendKeys={handleSendKeys}
          onSendText={handleSendText}
          onSendRawInput={handleSendRawInput}
          agentSettings={displayedChat?.settings ?? null}
          agentSettingsCached={!activeChat && Boolean(cachedChat)}
        />
      </main>

      {/* Modals */}
      <NotificationsModal
        open={notificationsModalOpen}
        onClose={() => setNotificationsModalOpen(false)}
        push={push}
      />

      <TunnelModal
        open={tunnelModalOpen}
        onClose={() => setTunnelModalOpen(false)}
        onStatusChange={setTunnelStatus}
      />

      <NewSessionModal
        open={newModalOpen}
        machineId={activeMachineId}
        machineLabel={activeMachineLabel}
        activePane={activePane}
        workspaces={snapshot?.workspaces ?? []}
        defaultWorkspaceId={newModalWorkspaceId}
        onClose={() => {
          setNewModalOpen(false);
          setNewModalWorkspaceId(null);
        }}
        onCreated={(paneId, agentKind) => {
          if (paneId) {
            recordPaneInteraction(activeMachineId, paneId);
            if (agentKind && agentKind !== 'shell') {
              const key = `${activeMachineId}:${paneId}`;
              setLaunchedAgents((prev) => ({ ...prev, [key]: agentKind }));
            }
            pendingPaneRef.current = { paneId, expiresAt: Date.now() + 8000 };
            setSelectedPaneId(paneId);
            setMobileScreen('session');
            setViewMode('clean');
          }
          refreshSnapshot();
        }}
      />

      <QuickSwitcherModal
        open={switcherOpen}
        snapshot={snapshot}
        previews={previews}
        selectedPaneId={selectedPaneId}
        onSelect={handleSelectPane}
        onClose={() => setSwitcherOpen(false)}
      />

      <ImageLightbox
        images={detectedImages}
        activeIndex={lightboxIndex}
        onClose={() => setLightboxIndex(null)}
        onSelectIndex={setLightboxIndex}
      />

      {/* Floating Toast (global so it is visible on both Home List and Session views) */}
      {toast && (
        <div className="pointer-events-none fixed inset-x-0 top-[calc(var(--safe-top-effective,0px)+3.5rem)] z-50 flex justify-center px-4 sm:top-15">
          <div
            className={`surface-glass flex max-w-full items-center gap-2.5 rounded-full border border-white/15 py-1.5 text-xs font-medium text-zinc-100 shadow-2xl ${
              toast.actionLabel ? 'pointer-events-auto pr-2 pl-3.5' : 'px-3.5'
            }`}
          >
            <span className="truncate">{toast.message}</span>
            {toast.actionLabel && toast.onAction && (
              <button
                type="button"
                onClick={() => {
                  const fn = toast.onAction;
                  setToast(null);
                  if (toastTimerRef.current !== null) {
                    window.clearTimeout(toastTimerRef.current);
                    toastTimerRef.current = null;
                  }
                  fn?.();
                }}
                className="shrink-0 rounded-full bg-violet-500/25 px-2.5 py-0.5 text-[11.5px] font-semibold text-violet-200 transition-colors hover:bg-violet-500/35 active:scale-95"
              >
                {toast.actionLabel}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
