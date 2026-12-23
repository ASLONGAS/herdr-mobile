import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ArrowUp,
  Check,
  ChevronDown,
  CornerDownLeft,
  Cpu,
  Keyboard,
  LayoutTemplate,
  Loader2,
  Mic,
  Plus,
  Slash,
  Sparkles,
  Square,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import { api } from '../api';
import type { ChatSettings, CommandHintItem, PaneInfo, TabInfo, ViewMode } from '../types';
import { getAgentMeta, KEY_TO_ANSI, type AgentBrand } from '../utils/format';
import { formatModelEffort, modelPickerCommand } from '../utils/agentSettings';

export interface MobileComposerHandle {
  focusInput: () => void;
  /** Forget a pane's draft, e.g. after it was explicitly closed (its ID may be reused). */
  discardDraft: (machineId: string, paneId: string, terminalId?: string) => void;
}

interface UploadedAttachment {
  id: string;
  name: string;
  path: string;
  url: string;
  previewUrl: string;
  size: number;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Failed to read image file'));
      }
    };
    reader.onerror = () => reject(new Error('Failed to read image file'));
    reader.readAsDataURL(file);
  });
}

function getUploadFileName(file: File): string {
  const trimmed = file.name?.trim();
  if (trimmed) return trimmed;
  const subtype = file.type.split('/')[1]?.split('+')[0] || 'png';
  const ext = subtype === 'jpeg' ? 'jpg' : subtype;
  return `screenshot-${Date.now()}.${ext}`;
}

interface Draft {
  text: string;
  attachments: UploadedAttachment[];
  uploadingCount: number;
  uploadError: string | null;
  sending: symbol | null;
}

type DraftUpdate = (fn: (d: Draft) => Draft, onlyIfPresent?: boolean) => void;

const EMPTY_DRAFT: Draft = {
  text: '',
  attachments: [],
  uploadingCount: 0,
  uploadError: null,
  sending: null,
};

/** Raw TUI drafts use `paneId === null` (one per machine). */
function draftKeyOf(machine: string, paneId: string | null, terminalId?: string | null): string {
  return JSON.stringify([machine, paneId, paneId === null ? null : (terminalId ?? null)]);
}

const DRAFT_STORAGE = 'herdr:composer-drafts:v1';
const TEMPLATE_STORAGE = 'herdr:prompt-templates:v1';

function restoreDrafts(): Map<string, Draft> {
  const drafts = new Map<string, Draft>();
  try {
    const saved = JSON.parse(sessionStorage.getItem(DRAFT_STORAGE) ?? '{}');
    for (const [key, text] of Object.entries(saved)) {
      if (typeof text !== 'string' || !text) continue;
      try {
        const scope = JSON.parse(key);
        if (
          Array.isArray(scope) &&
          scope.length === 3 &&
          typeof scope[0] === 'string' &&
          scope.slice(1).every((id) => id === null || typeof id === 'string')
        ) {
          drafts.set(key, { ...EMPTY_DRAFT, text });
        }
      } catch {
        // Ignore a corrupt key without losing other panes.
      }
    }
  } catch {
    // Storage may be disabled.
  }
  return drafts;
}

function readTemplates(): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem(TEMPLATE_STORAGE) ?? '[]');
    if (Array.isArray(saved)) {
      return [...new Set(saved.filter((s): s is string => typeof s === 'string' && !!s.trim()))];
    }
  } catch {
    // Invalid or unavailable storage.
  }
  return [];
}

function isEmptyDraft(d: Draft): boolean {
  return (
    !d.text && d.attachments.length === 0 && d.uploadingCount === 0 && !d.uploadError && !d.sending
  );
}

function TemplatePicker({ text, onInsert }: { text: string; onInsert: (value: string) => void }) {
  const [templates, setTemplates] = useState<string[] | null>(null);
  const [failed, setFailed] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const open = templates !== null;

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!container.current?.contains(event.target as Node)) setTemplates(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setTemplates(null);
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  function save(next: string[]) {
    try {
      localStorage.setItem(TEMPLATE_STORAGE, JSON.stringify(next));
      setTemplates(next);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }

  return (
    <div ref={container}>
      <button
        type="button"
        aria-label="Prompt templates"
        title="Prompt templates"
        aria-expanded={open}
        onClick={() => {
          setFailed(false);
          setTemplates(open ? null : readTemplates());
        }}
        className="flex h-8 w-8 items-center justify-center rounded-full text-zinc-400 hover:bg-white/10 aria-expanded:text-emerald-300"
      >
        <LayoutTemplate className="h-4 w-4" />
      </button>
      {templates && (
        <div className="absolute inset-x-0 bottom-full z-20 mb-2 max-h-[32dvh] overflow-y-auto rounded-2xl border border-white/10 bg-[#141419] p-2 text-xs shadow-xl">
          <div className="flex items-center justify-between gap-2 px-2 text-zinc-400">
            Saved in this browser
            <button
              type="button"
              disabled={!text.trim() || templates.includes(text)}
              onClick={() => save([text, ...templates])}
              className="py-2 font-medium text-emerald-300 disabled:opacity-50"
            >
              Save draft as template
            </button>
          </div>
          {failed && <p role="alert" className="p-2 text-rose-300">Could not save templates.</p>}
          {templates.map((value) => (
            <div key={value} className="flex items-center border-t border-white/10">
              <button
                type="button"
                aria-label={`Insert template: ${value}`}
                title={value}
                className="min-w-0 flex-1 truncate rounded-lg p-2 text-left text-zinc-200 hover:bg-white/10"
                onClick={() => {
                  setTemplates(null);
                  onInsert(value);
                }}
              >
                {value}
              </button>
              <button
                type="button"
                aria-label={`Delete template: ${value}`}
                className="p-2 text-zinc-400 hover:text-rose-300"
                onClick={() => save(templates.filter((item) => item !== value))}
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

interface Dictation {
  start(): void;
  stop(): void;
  abort(): void;
  onresult: (event: { resultIndex: number; results: SpeechRecognitionResultList }) => void;
  onerror: (event: { error: string }) => void;
  onend: () => void;
}

function DictationButton({ onText, disabled }: { onText: (value: string) => void; disabled: boolean }) {
  const browser = window as Window & {
    SpeechRecognition?: new () => Dictation;
    webkitSpeechRecognition?: new () => Dictation;
  };
  const Recognition = browser.SpeechRecognition ?? browser.webkitSpeechRecognition;
  const active = useRef<Dictation | null>(null);
  const [listening, setListening] = useState(false);
  const [error, setError] = useState('');

  // Ignore late results after sending, switching panes or leaving the app.
  useLayoutEffect(() => {
    if (disabled) {
      setListening(false);
      setError('');
      return;
    }
    const cancel = () => {
      const current = active.current;
      active.current = null;
      current?.abort();
    };
    const hide = () => {
      if (!document.hidden) return;
      cancel();
      setListening(false);
    };
    document.addEventListener('visibilitychange', hide);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      cancel();
    };
  }, [disabled]);

  const label = listening ? 'Stop dictation' : 'Start dictation';
  if (typeof Recognition !== 'function') return null;
  const toggle = () => {
    setError('');
    try {
      if (active.current) {
        active.current.stop();
        return;
      }
      const recognition = new Recognition();
      active.current = recognition;
      recognition.onresult = ({ results, resultIndex }) => {
        if (active.current !== recognition) return;
        for (let i = resultIndex ?? 0; i < results.length; i++) {
          const value = results[i][0]?.transcript.trim();
          if (results[i].isFinal && value) onText(value);
        }
      };
      recognition.onend = () => {
        if (active.current !== recognition) return;
        active.current = null;
        setListening(false);
      };
      recognition.onerror = ({ error }) => {
        if (active.current !== recognition) return;
        setError(error === 'not-allowed' ? 'Microphone access denied' : 'Dictation failed');
        recognition.onend();
      };
      setListening(true);
      recognition.start();
    } catch {
      active.current = null;
      setListening(false);
      setError('Dictation unavailable');
    }
  };
  return (
    <>
      <button
        type="button"
        onClick={toggle}
        disabled={disabled}
        aria-label={label}
        title={label}
        aria-pressed={listening}
        className="flex h-8 w-8 items-center justify-center rounded-full text-zinc-400 hover:bg-white/10 disabled:opacity-50 aria-pressed:bg-rose-500/20 aria-pressed:text-rose-300"
      >
        {listening ? <Square className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
      </button>
      {error && (
        <button
          type="button"
          onClick={() => setError('')}
          className="absolute bottom-full left-0 z-10 mb-2 flex items-center gap-2 rounded-xl bg-zinc-900 p-2 text-xs text-rose-300"
        >
          <span role="alert">{error}</span> <X className="h-4 w-4" />
        </button>
      )}
    </>
  );
}

interface MobileComposerProps {
  pane: PaneInfo | null;
  panes: PaneInfo[] | undefined;
  tab?: TabInfo | null;
  machineId?: string;
  expectedBrand?: AgentBrand;
  viewMode: ViewMode;
  onSendPrompt: (text: string, opts?: { onlyWhenReady?: boolean }) => Promise<void>;
  onSendKeys: (keys: string[]) => Promise<void>;
  onSendText?: (text: string) => Promise<void>;
  onSendRawInput: (data: string) => boolean;
  /** The model and reasoning effort the agent is set to use now, from its transcript. */
  agentSettings?: ChatSettings | null;
  /** The settings come from the saved copy shown until the live transcript arrives. */
  agentSettingsCached?: boolean;
}

interface ActiveCommandMatch {
  trigger: '/' | '$';
  query: string;
  start: number;
  end: number;
}

const commandCatalogClientCache = new Map<string, CommandHintItem[]>();

function getActiveCommandToken(value: string, cursorPos: number): ActiveCommandMatch | null {
  const safeCursor = Math.max(0, Math.min(cursorPos, value.length));
  const before = value.slice(0, safeCursor);
  const after = value.slice(safeCursor);
  // Only activate when cursor is at the end of a token (whitespace or end of string after)
  if (after.length > 0 && !/^[\s\n]/.test(after)) {
    return null;
  }
  const match = before.match(/(?:^|[\s\n])([/$][a-zA-Z0-9_.:-]*)$/);
  if (!match) return null;
  const token = match[1];
  const trigger = token[0] as '/' | '$';
  const query = token.slice(1);
  if (trigger === '$' && /^[0-9]/.test(query)) return null;
  const start = safeCursor - token.length;
  return { trigger, query, start, end: safeCursor };
}

function filterAndRankCommands(
  items: CommandHintItem[],
  trigger: '/' | '$',
  query: string
): CommandHintItem[] {
  const q = query.trim().toLowerCase();
  const byTrigger = items.filter((item) => item.trigger === trigger);
  if (!q) {
    return byTrigger.slice(0, 30);
  }

  const scored: Array<{ item: CommandHintItem; score: number }> = [];
  for (const item of byTrigger) {
    const nameLower = item.name.toLowerCase();
    const descLower = item.description.toLowerCase();
    let score = 0;
    if (nameLower === q) {
      score = 1000;
    } else if (nameLower.startsWith(q)) {
      score = 700 + (item.source === 'builtin' ? 100 : 0);
    } else if (nameLower.includes(q)) {
      score = 400 + (item.source === 'builtin' ? 50 : 0);
    } else if (descLower.includes(q)) {
      score = 200;
    }
    if (score > 0) {
      scored.push({ item, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name));
  return scored.slice(0, 30).map((s) => s.item);
}

const APPROVAL_KEYS: { label: string; key: string; primary?: boolean; danger?: boolean }[] = [
  { label: 'Approve', key: 'Enter', primary: true },
  { label: 'y', key: 'y' },
  { label: 'n', key: 'n' },
  { label: '1', key: '1' },
  { label: '2', key: '2' },
  { label: '3', key: '3' },
  { label: 'Esc', key: 'Escape' },
  { label: 'Ctrl+C', key: 'Ctrl+C', danger: true },
];

const QUICK_KEYS: { label: string; key: string; tuiOnly?: boolean }[] = [
  { label: 'Esc', key: 'Escape' },
  { label: 'Tab', key: 'Tab' },
  { label: '⇧Tab', key: 'Shift+Tab' },
  { label: 'Ctrl+C', key: 'Ctrl+C' },
  { label: 'Ctrl+D', key: 'Ctrl+D' },
  { label: 'Ctrl+Z', key: 'Ctrl+Z' },
  { label: '↑', key: 'Up' },
  { label: '↓', key: 'Down' },
  { label: '←', key: 'Left' },
  { label: '→', key: 'Right' },
  { label: '⇧←', key: 'Shift+Left' },
  { label: '⇧→', key: 'Shift+Right' },
  { label: 'Enter', key: 'Enter' },
  { label: 'PgUp', key: 'PageUp', tuiOnly: true },
  { label: 'PgDn', key: 'PageDown', tuiOnly: true },
];

const LIVE_KEY_TO_ANSI: Record<'Backspace' | 'Enter' | 'Tab' | 'Escape', string> = {
  Backspace: '\x7f',
  Enter: '\r',
  Tab: '\t',
  Escape: '\x1b',
};

/**
 * Keeps in-memory drafts per machine+pane (raw TUI: per machine) and renders a
 * body keyed by that scope, so transient UI state resets when the pane changes.
 */
export const MobileComposer = forwardRef<MobileComposerHandle, MobileComposerProps>(
  function MobileComposer(props, ref) {
    const { pane, panes, machineId, viewMode } = props;
    const [drafts, setDrafts] = useState<ReadonlyMap<string, Draft>>(restoreDrafts);
    const machine = machineId ?? 'local';
    const paneId = viewMode === 'tui' ? null : (pane?.pane_id ?? null);
    const draftKey = draftKeyOf(machine, paneId, pane?.terminal_id);

    // Persist only text, including pending sends until their acknowledgement.
    useLayoutEffect(() => {
      const texts: Record<string, string> = {};
      for (const [key, draft] of drafts) {
        if (draft.text) texts[key] = draft.text;
      }
      try {
        if (Object.keys(texts).length) sessionStorage.setItem(DRAFT_STORAGE, JSON.stringify(texts));
        else sessionStorage.removeItem(DRAFT_STORAGE);
      } catch {
        // Continue with in-memory drafts when storage is unavailable or full.
      }
    }, [drafts]);

    // An empty snapshot may be transient, so only prune against a non-empty one.
    useEffect(() => {
      if (!panes || panes.length === 0) return;
      const live = new Set(panes.map((p) => draftKeyOf(machine, p.pane_id, p.terminal_id)));
      setDrafts((prev) => {
        let next: Map<string, Draft> | null = null;
        for (const key of prev.keys()) {
          const [m, id] = JSON.parse(key) as [string, string | null];
          if (m === machine && id !== null && !live.has(key)) {
            next ??= new Map(prev);
            next.delete(key);
          }
        }
        return next ?? prev;
      });
    }, [machine, panes]);

    // `onlyIfPresent` lets async completions skip drafts pruned while in flight.
    const updateDraft = useCallback<DraftUpdate>(
      (fn, onlyIfPresent = false) =>
        setDrafts((prev) => {
          const current = prev.get(draftKey);
          if (!current && onlyIfPresent) return prev;
          const before = current ?? EMPTY_DRAFT;
          const after = fn(before);
          if (after === before) return prev;
          const next = new Map(prev);
          if (isEmptyDraft(after)) next.delete(draftKey);
          else next.set(draftKey, after);
          return next;
        }),
      [draftKey]
    );

    const bodyRef = useRef<Pick<MobileComposerHandle, 'focusInput'> | null>(null);
    useImperativeHandle(
      ref,
      () => ({
        focusInput: () => bodyRef.current?.focusInput(),
        discardDraft: (targetMachineId, targetPaneId, targetTerminalId) => {
          const key = draftKeyOf(targetMachineId, targetPaneId, targetTerminalId);
          setDrafts((prev) => {
            if (!prev.has(key)) return prev;
            const next = new Map(prev);
            next.delete(key);
            return next;
          });
        },
      }),
      []
    );

    if (!pane && viewMode !== 'tui') return null;

    return (
      <ComposerBody
        key={draftKey}
        ref={bodyRef}
        {...props}
        draft={drafts.get(draftKey) ?? EMPTY_DRAFT}
        updateDraft={updateDraft}
      />
    );
  }
);

interface ComposerBodyProps extends MobileComposerProps {
  draft: Draft;
  updateDraft: DraftUpdate;
}

const ComposerBody = forwardRef<Pick<MobileComposerHandle, 'focusInput'>, ComposerBodyProps>(
  function ComposerBody(
    {
      pane,
      tab,
      machineId,
      expectedBrand,
      viewMode,
      onSendPrompt,
      onSendKeys,
      onSendText,
      onSendRawInput,
      agentSettings,
      agentSettingsCached,
      draft,
      updateDraft,
    },
    ref
  ) {
    const setText = useCallback(
      (value: string) => updateDraft((d) => (d.text === value ? d : { ...d, text: value })),
      [updateDraft]
    );
    // In raw TUI scope the draft text is the TUI command line.
    const { text, attachments, uploadingCount, uploadError, sending } = draft;
    const tuiCommand = text;
    const setTuiCommand = setText;

    const [cursorPos, setCursorPos] = useState(text.length);
    // A restored draft keeps the hint menu closed until the user edits again.
    const [hintDismissed, setHintDismissed] = useState(Boolean(text));
    const [commandHints, setCommandHints] = useState<CommandHintItem[]>([]);
    const [hintIndex, setHintIndex] = useState(0);
    const [liveMode, setLiveMode] = useState(false);
    const [liveValue, setLiveValue] = useState('');
    const [showQuickKeys, setShowQuickKeys] = useState(viewMode === 'tui');
    const [manualActionsOpen, setManualActionsOpen] = useState(false);
    const [sentFeedback, setSentFeedback] = useState<string | null>(null);
    const mountedRef = useRef(false);
    const activeOptionRef = useRef<HTMLDivElement | null>(null);
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const tuiInputRef = useRef<HTMLInputElement | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const feedbackTimerRef = useRef<number | null>(null);
    const textareaComposingRef = useRef(false);
    const tuiComposingRef = useRef(false);
    const liveComposingRef = useRef(false);
    const lastCompositionEndRef = useRef<{ text: string; ts: number } | null>(null);
    const lastBackspaceTsRef = useRef(0);
    const insertedBySlashBtnRef = useRef(false);
    const insertedLeadingSpaceRef = useRef(false);

    const isUploading = uploadingCount > 0;
    const isBlocked = pane?.agent_status === 'blocked';
    const agentMeta = pane ? getAgentMeta(pane, tab) : null;
    const effectiveBrand =
      agentMeta && agentMeta.brand !== 'shell'
        ? agentMeta.brand
        : expectedBrand && expectedBrand !== 'shell'
          ? expectedBrand
          : 'shell';
    const isShellPane = Boolean(pane && effectiveBrand === 'shell');
    const isAgentChatContext = Boolean(pane && !isShellPane && viewMode === 'clean');
    // Which model and reasoning effort this session uses now; a tap opens the agent's own picker.
    // Never while it waits for an answer (the command would be typed into the menu and Enter would
    // pick the highlighted option) or while it works (Codex refuses it, others queue it as a message).
    const modelEffortLabel = isAgentChatContext ? formatModelEffort(agentSettings) : '';
    const modelCommand =
      pane && !isBlocked && pane.agent_status !== 'working' ? modelPickerCommand(effectiveBrand) : null;
    const isTerminalContext = isShellPane || viewMode === 'terminal';
    const canUseLiveMode = viewMode === 'tui' || Boolean(pane && isTerminalContext && onSendText);
    const isLiveActive = canUseLiveMode && liveMode;
    const showApprovalBar = viewMode !== 'tui' && (isBlocked || manualActionsOpen);

    // Load agent slash commands & local skills ($ and /) for autocomplete hints
    useEffect(() => {
      if (!pane || isShellPane) {
        setCommandHints([]);
        return;
      }
      const cacheKey = `${machineId ?? 'local'}::${effectiveBrand}::${pane.cwd ?? ''}`;
      const cached = commandCatalogClientCache.get(cacheKey);
      if (cached) {
        setCommandHints(cached);
        return;
      }
      let cancelled = false;
      void api
        .getCommands(effectiveBrand, pane.cwd, machineId)
        .then((res) => {
          if (cancelled) return;
          const list = Array.isArray(res.commands) ? res.commands : [];
          commandCatalogClientCache.set(cacheKey, list);
          setCommandHints(list);
        })
        .catch(() => {
          if (!cancelled) setCommandHints([]);
        });
      return () => {
        cancelled = true;
      };
    }, [pane?.pane_id, pane?.cwd, effectiveBrand, isShellPane, machineId]);

    const activeToken = useMemo(() => {
      if (!isAgentChatContext || hintDismissed) return null;
      return getActiveCommandToken(text, cursorPos);
    }, [isAgentChatContext, hintDismissed, text, cursorPos]);

    const matchingHints = useMemo(() => {
      if (!activeToken || commandHints.length === 0) return [];
      return filterAndRankCommands(commandHints, activeToken.trigger, activeToken.query);
    }, [activeToken, commandHints]);

    const showHintMenu = Boolean(activeToken && matchingHints.length > 0);

    useEffect(() => {
      setHintIndex(0);
    }, [activeToken?.trigger, activeToken?.query]);

    useLayoutEffect(() => {
      activeOptionRef.current?.scrollIntoView({ block: 'nearest' });
    }, [showHintMenu, hintIndex, matchingHints]);

    useImperativeHandle(
      ref,
      () => ({
        focusInput: () => {
          if (viewMode === 'tui' || isLiveActive) {
            tuiInputRef.current?.focus();
          } else {
            textareaRef.current?.focus();
          }
        },
      }),
      [viewMode, isLiveActive]
    );

    useEffect(() => {
      if (viewMode === 'tui') {
        setShowQuickKeys(true);
      } else if (viewMode === 'clean') {
        setShowQuickKeys(false);
      }
      liveComposingRef.current = false;
      tuiComposingRef.current = false;
      textareaComposingRef.current = false;
      setLiveValue('');
    }, [viewMode]);

    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        if (feedbackTimerRef.current !== null) {
          window.clearTimeout(feedbackTimerRef.current);
          feedbackTimerRef.current = null;
        }
      };
    }, []);

    const flashFeedback = useCallback((label: string) => {
      if (!mountedRef.current) return;
      setSentFeedback(label);
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
      }
      feedbackTimerRef.current = window.setTimeout(() => {
        setSentFeedback(null);
      }, 1200);
    }, []);

    const sendLiveText = useCallback(
      (data: string) => {
        if (!data) return;
        if (viewMode === 'tui') {
          const sent = onSendRawInput(data);
          if (!sent) {
            flashFeedback('Not connected');
          }
          return;
        }
        if (pane && onSendText) {
          void onSendText(data).catch(() => {});
        }
      },
      [viewMode, pane, onSendRawInput, onSendText, flashFeedback]
    );

    const sendLiveKey = useCallback(
      (key: 'Backspace' | 'Enter' | 'Tab' | 'Escape') => {
        if (viewMode === 'tui') {
          const sent = onSendRawInput(LIVE_KEY_TO_ANSI[key]);
          if (!sent) {
            flashFeedback('Not connected');
          }
          return;
        }
        if (pane) {
          void onSendKeys([key]).catch(() => {});
        }
      },
      [viewMode, pane, onSendRawInput, onSendKeys, flashFeedback]
    );

    const toggleLiveMode = useCallback(() => {
      setLiveMode((prev) => {
        const next = !prev;
        liveComposingRef.current = false;
        tuiComposingRef.current = false;
        textareaComposingRef.current = false;
        setLiveValue('');
        requestAnimationFrame(() => {
          if (next || viewMode === 'tui') {
            tuiInputRef.current?.focus();
          } else {
            textareaRef.current?.focus();
          }
        });
        return next;
      });
    }, [viewMode]);

    // Auto-grow textarea up to 128px without redundant reflows while typing single-line text
    const lastTextareaHeightRef = useRef<number>(36);
    const resizeTextarea = useCallback(() => {
      const el = textareaRef.current;
      if (!el) return;
      if (!el.value) {
        if (lastTextareaHeightRef.current !== 36) {
          el.style.height = '36px';
          lastTextareaHeightRef.current = 36;
        }
        return;
      }
      const prevHeight = el.style.height;
      el.style.height = '36px';
      const nextHeight = Math.min(128, Math.max(36, el.scrollHeight));
      if (nextHeight !== lastTextareaHeightRef.current || prevHeight !== `${nextHeight}px`) {
        el.style.height = `${nextHeight}px`;
        lastTextareaHeightRef.current = nextHeight;
      } else {
        el.style.height = prevHeight;
      }
    }, []);

    useEffect(() => {
      resizeTextarea();
    }, [text, resizeTextarea, isLiveActive]);

    const handleKeyTap = useCallback(
      async (keyName: string, displayLabel: string) => {
        if (viewMode === 'tui') {
          const seq = KEY_TO_ANSI[keyName] ?? keyName;
          const sent = onSendRawInput(seq);
          flashFeedback(sent ? displayLabel : 'Not connected');
          return;
        }
        if (!pane) return;
        try {
          await onSendKeys([keyName]);
          flashFeedback(displayLabel);
        } catch {
          // Error surfaced by parent/socket
        }
      },
      [viewMode, pane, onSendKeys, onSendRawInput, flashFeedback]
    );

    const uploadFiles = useCallback(async (files: File[]) => {
      const imageFiles = files.filter(
        (f) => f.type.startsWith('image/') || /\.(?:png|jpe?g|webp|gif|bmp|avif|svg)$/i.test(f.name)
      );
      if (imageFiles.length === 0) return;

      updateDraft((d) => ({
        ...d,
        uploadError: null,
        uploadingCount: d.uploadingCount + imageFiles.length,
      }));

      for (const file of imageFiles) {
        try {
          const dataUrl = await readFileAsDataUrl(file);
          const name = getUploadFileName(file);
          const uploaded = await api.uploadImage(name, dataUrl);
          const attachment: UploadedAttachment = {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            name: uploaded.name || name,
            path: uploaded.path,
            url: uploaded.url,
            previewUrl: dataUrl,
            size: uploaded.size,
          };
          updateDraft((d) => ({ ...d, attachments: [...d.attachments, attachment] }), true);
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Failed to upload image';
          updateDraft((d) => ({ ...d, uploadError: message }), true);
        } finally {
          updateDraft(
            (d) => ({ ...d, uploadingCount: Math.max(0, d.uploadingCount - 1) }),
            true
          );
        }
      }
    }, [updateDraft]);

    const handleFileChange = useCallback(
      (e: React.ChangeEvent<HTMLInputElement>) => {
        const files = e.target.files ? Array.from(e.target.files) : [];
        e.target.value = '';
        if (files.length > 0) {
          void uploadFiles(files);
        }
      },
      [uploadFiles]
    );

    const handlePaste = useCallback(
      (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
        const items = e.clipboardData?.items;
        if (!items) return;
        const imageFiles: File[] = [];
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          if (item.type.startsWith('image/')) {
            const file = item.getAsFile();
            if (file) imageFiles.push(file);
          }
        }
        if (imageFiles.length > 0) {
          e.preventDefault();
          void uploadFiles(imageFiles);
        }
      },
      [uploadFiles]
    );

    const removeAttachment = useCallback(
      (id: string) => {
        updateDraft((d) => ({ ...d, attachments: d.attachments.filter((item) => item.id !== id) }));
      },
      [updateDraft]
    );

    // Shared by Send and Run. Clears only what was sent, so edits made while
    // sending survive. Never rejects.
    const sendDraft = useCallback(
      async (prompt: string, sentAttachments: UploadedAttachment[], label: string) => {
        const sentText = text;
        const sentError = uploadError;
        const sentIds = new Set(sentAttachments.map((a) => a.id));
        const request = Symbol();
        updateDraft((d) => ({ ...d, sending: request }));
        try {
          await onSendPrompt(prompt);
          updateDraft(
            (d) => d.sending !== request ? d : ({
              ...d,
              sending: null,
              text: d.text === sentText ? '' : d.text,
              attachments: d.attachments.filter((a) => !sentIds.has(a.id)),
              uploadError: d.uploadError === sentError ? null : d.uploadError,
            }),
            true
          );
          flashFeedback(label);
        } catch {
          updateDraft((d) => d.sending === request ? { ...d, sending: null } : d, true);
          flashFeedback('Send failed');
        }
      },
      [text, uploadError, updateDraft, onSendPrompt, flashFeedback]
    );

    const openModelPicker = useCallback(async () => {
      if (!modelCommand) return;
      try {
        // The server checks the agent again and refuses rather than type into a menu.
        await onSendPrompt(modelCommand, { onlyWhenReady: true });
      } catch {
        flashFeedback('Send failed');
      }
    }, [modelCommand, onSendPrompt, flashFeedback]);

    const handleSubmit = useCallback(async () => {
      const trimmed = text.trim();
      if ((!trimmed && attachments.length === 0) || !pane || sending || isUploading) return;

      let finalPrompt = trimmed;
      if (attachments.length > 0) {
        if (trimmed) {
          const refs = attachments.map((a) => `Attached image: ${a.path}`).join('\n');
          finalPrompt = `${trimmed}\n\n${refs}`;
        } else if (attachments.length === 1) {
          finalPrompt = `Please inspect this image: ${attachments[0].path}`;
        } else {
          const refs = attachments.map((a) => a.path).join('\n');
          finalPrompt = `Please inspect these images:\n${refs}`;
        }
      }

      if (trimmed.startsWith('/')) {
        textareaRef.current?.blur();
      }
      await sendDraft(finalPrompt, attachments, 'Sent');
    }, [text, attachments, pane, sending, isUploading, sendDraft]);

    // Caret placement for programmatic edits, applied in the commit that renders
    // `text` (or immediately if the textarea already shows it). Dropped if the
    // value no longer matches, so later typing, IME or selection is never clobbered.
    const pendingCaretRef = useRef<{ text: string; caret: number; focus: boolean } | null>(null);
    const applyPendingCaret = useCallback(() => {
      const pending = pendingCaretRef.current;
      pendingCaretRef.current = null;
      const el = textareaRef.current;
      if (!pending || !el || el.value !== pending.text) return;
      if (pending.focus) el.focus();
      else if (document.activeElement !== el) return;
      el.setSelectionRange(pending.caret, pending.caret);
    }, []);
    const placeCaret = useCallback(
      (nextText: string, caret: number, focus: boolean) => {
        pendingCaretRef.current = { text: nextText, caret, focus };
        if (textareaRef.current?.value === nextText) applyPendingCaret();
      },
      [applyPendingCaret]
    );
    useLayoutEffect(applyPendingCaret);

    const applyHintSelection = useCallback(
      (item: CommandHintItem, runImmediately = false) => {
        if (!activeToken) return;
        insertedBySlashBtnRef.current = false;
        insertedLeadingSpaceRef.current = false;
        const needsTrailingSpace =
          !runImmediately && (item.trigger === '$' || Boolean(item.argsHint) || item.source !== 'builtin');
        const inserted = `${item.command}${needsTrailingSpace ? ' ' : ''}`;
        const nextText =
          text.slice(0, activeToken.start) + inserted + text.slice(activeToken.end);
        const nextCaret = activeToken.start + inserted.length;

        if (runImmediately && pane && !sending && !isUploading) {
          const toSend = nextText.trim();
          if (toSend) {
            setHintDismissed(true);
            // Dismiss mobile software keyboard when launching an interactive TUI menu (e.g. /model)
            // so the full screen is available for tapping options and iOS viewport settles cleanly
            if (item.interactive) {
              textareaRef.current?.blur();
            }
            // Attached images stay in the draft rather than being dropped.
            void sendDraft(toSend, [], item.command);
            return;
          }
        }

        setText(nextText);
        setCursorPos(nextCaret);
        setHintDismissed(true);
        placeCaret(nextText, nextCaret, true);
      },
      [activeToken, text, pane, sending, isUploading, sendDraft, placeCaret]
    );

    const switchHintTrigger = useCallback(
      (nextTrigger: '/' | '$') => {
        if (activeToken) {
          const nextText =
            text.slice(0, activeToken.start) +
            nextTrigger +
            activeToken.query +
            text.slice(activeToken.end);
          const nextCaret = activeToken.start + 1 + activeToken.query.length;
          setText(nextText);
          setCursorPos(nextCaret);
          setHintDismissed(false);
          placeCaret(nextText, nextCaret, true);
          return;
        }
        const prefix = text.length > 0 && !/\s$/.test(text) ? `${text} ` : text;
        const nextText = `${prefix}${nextTrigger}`;
        setText(nextText);
        setCursorPos(nextText.length);
        setHintDismissed(false);
        placeCaret(nextText, nextText.length, true);
      },
      [activeToken, text, placeCaret]
    );

    const dismissHintMenu = useCallback(() => {
      if (
        insertedBySlashBtnRef.current &&
        activeToken?.trigger === '/' &&
        activeToken.query === ''
      ) {
        const removeStart =
          insertedLeadingSpaceRef.current &&
          activeToken.start > 0 &&
          text[activeToken.start - 1] === ' '
            ? activeToken.start - 1
            : activeToken.start;
        const nextText = text.slice(0, removeStart) + text.slice(activeToken.end);
        setText(nextText);
        setCursorPos(removeStart);
        placeCaret(nextText, removeStart, false);
      }
      insertedBySlashBtnRef.current = false;
      insertedLeadingSpaceRef.current = false;
      setHintDismissed(true);
    }, [activeToken, text, placeCaret]);

    const handleToggleCommandPicker = useCallback(() => {
      if (showHintMenu) {
        dismissHintMenu();
        return;
      }
      if (activeToken) {
        setHintDismissed(false);
        textareaRef.current?.focus();
        return;
      }
      insertedBySlashBtnRef.current = true;
      insertedLeadingSpaceRef.current = text.length > 0 && !/\s$/.test(text);
      switchHintTrigger('/');
    }, [showHintMenu, activeToken, switchHintTrigger, dismissHintMenu, text]);

    const handleKeyDown = useCallback(
      (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if (textareaComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
          return;
        }
        if (showHintMenu) {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setHintIndex((i) => (i + 1) % matchingHints.length);
            return;
          }
          if (e.key === 'ArrowUp') {
            e.preventDefault();
            setHintIndex((i) => (i - 1 + matchingHints.length) % matchingHints.length);
            return;
          }
          if (e.key === 'Escape') {
            e.preventDefault();
            setHintDismissed(true);
            return;
          }
          if (e.key === 'Tab') {
            e.preventDefault();
            const chosen = matchingHints[hintIndex] ?? matchingHints[0];
            if (chosen) applyHintSelection(chosen, false);
            return;
          }
          if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
            const chosen = matchingHints[hintIndex] ?? matchingHints[0];
            // If the user already typed the exact full command (e.g. "/model"), Enter submits it directly!
            if (chosen && text.trim().toLowerCase() !== chosen.command.toLowerCase()) {
              e.preventDefault();
              applyHintSelection(chosen, false);
              return;
            }
          }
        }
        if (e.key === 'Enter') {
          const isMetaEnter = e.metaKey || e.ctrlKey;
          const isCoarsePointer =
            typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches;

          if (isMetaEnter || (!e.shiftKey && (isShellPane || !isCoarsePointer))) {
            e.preventDefault();
            void handleSubmit();
          }
        }
      },
      [handleSubmit, isShellPane, showHintMenu, matchingHints, hintIndex, applyHintSelection, text]
    );

    const handleLiveCompositionStart = useCallback(() => {
      liveComposingRef.current = true;
    }, []);

    const handleLiveCompositionEnd = useCallback(
      (e: React.CompositionEvent<HTMLInputElement>) => {
        liveComposingRef.current = false;
        const committed = e.currentTarget.value || e.data || '';
        e.currentTarget.value = '';
        setLiveValue('');
        if (committed) {
          lastCompositionEndRef.current = { text: committed, ts: Date.now() };
          sendLiveText(committed);
        }
      },
      [sendLiveText]
    );

    const handleLiveChange = useCallback(
      (e: React.ChangeEvent<HTMLInputElement>) => {
        const nextVal = e.target.value;
        const nativeEvent = e.nativeEvent as InputEvent;
        if (liveComposingRef.current || nativeEvent.isComposing) {
          setLiveValue(nextVal);
          return;
        }
        const recent = lastCompositionEndRef.current;
        if (recent && recent.text === nextVal && Date.now() - recent.ts < 80) {
          lastCompositionEndRef.current = null;
          setLiveValue('');
          return;
        }
        lastCompositionEndRef.current = null;
        setLiveValue('');
        if (nextVal) {
          sendLiveText(nextVal);
        }
      },
      [sendLiveText]
    );

    const handleLiveBeforeInput = useCallback(
      (e: React.FormEvent<HTMLInputElement>) => {
        const nativeEvent = e.nativeEvent as InputEvent;
        if (
          nativeEvent.inputType === 'deleteContentBackward' &&
          !liveComposingRef.current &&
          !nativeEvent.isComposing &&
          e.currentTarget.value.length === 0
        ) {
          const now = Date.now();
          if (now - lastBackspaceTsRef.current > 50) {
            e.preventDefault();
            lastBackspaceTsRef.current = now;
            sendLiveKey('Backspace');
          }
        }
      },
      [sendLiveKey]
    );

    const handleLiveKeyDown = useCallback(
      (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (liveComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
          return;
        }
        if (e.key === 'Backspace' && e.currentTarget.value.length === 0) {
          e.preventDefault();
          lastBackspaceTsRef.current = Date.now();
          sendLiveKey('Backspace');
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          const pending = e.currentTarget.value;
          if (pending) {
            e.currentTarget.value = '';
            setLiveValue('');
            sendLiveText(pending);
          }
          sendLiveKey('Enter');
          return;
        }
        if (e.key === 'Tab') {
          e.preventDefault();
          sendLiveKey('Tab');
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          sendLiveKey('Escape');
        }
      },
      [sendLiveKey, sendLiveText]
    );

    const canSend = Boolean(
      pane && (text.trim() || attachments.length > 0) && !sending && !isUploading
    );

    const feedbackFailed = sentFeedback === 'Not connected' || sentFeedback === 'Send failed';
    const feedbackBadgeClass = feedbackFailed
      ? 'bg-rose-500/15 text-rose-300'
      : 'bg-emerald-500/15 text-emerald-300';

    const modeToggleButton = canUseLiveMode ? (
      <button
        type="button"
        onClick={toggleLiveMode}
        aria-label={isLiveActive ? 'Switch to command line mode' : 'Switch to live keys mode'}
        title={isLiveActive ? 'Live keys mode (click for Cmd mode)' : 'Cmd mode (click for Live keys)'}
        className={`flex h-7 shrink-0 items-center justify-center rounded-full border px-2 font-mono text-[10.5px] font-semibold transition-colors active:scale-95 ${
          isLiveActive
            ? 'border-emerald-400/40 bg-emerald-500/20 text-emerald-300'
            : 'border-white/10 bg-white/[0.05] text-zinc-400 hover:border-white/20 hover:text-zinc-200'
        }`}
      >
        {isLiveActive ? 'Live' : 'Cmd'}
      </button>
    ) : null;

    return (
      <div className="shrink-0 border-t border-white/[0.07] bg-[#09090b]/95 px-3 pt-2 pb-[var(--composer-safe-bottom,max(0.6rem,env(safe-area-inset-bottom)))] backdrop-blur-xl">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-2">
          {/* Auto-appearing Approval / Blocked Bar */}
          {showApprovalBar && (
            <div className="flex flex-col gap-1.5 rounded-2xl border border-amber-500/25 bg-amber-500/[0.08] px-2.5 py-2">
              {isBlocked && (
                <div className="flex items-center justify-between px-0.5 text-[11.5px] font-medium text-amber-300">
                  <span className="flex items-center gap-1.5">
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-400" />
                    Waiting for your confirmation
                  </span>
                  {sentFeedback && (
                    <span
                      className={`inline-flex items-center gap-1 ${
                        feedbackFailed ? 'text-rose-300' : 'text-emerald-300'
                      }`}
                    >
                      {!feedbackFailed && <Check className="h-3 w-3" />}
                      {sentFeedback}
                    </span>
                  )}
                </div>
              )}
              <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto">
                {APPROVAL_KEYS.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => void handleKeyTap(item.key, item.label)}
                    className={`flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-xl px-3.5 text-xs font-semibold transition-all active:scale-95 ${
                      item.primary
                        ? 'bg-emerald-500 text-zinc-950 shadow-sm shadow-emerald-500/25 hover:bg-emerald-400'
                        : item.danger
                          ? 'border border-rose-500/30 bg-rose-500/15 text-rose-200 hover:bg-rose-500/25'
                          : 'border border-white/12 bg-[#16161b] text-zinc-100 hover:border-white/25 hover:bg-[#1e1e25]'
                    }`}
                  >
                    {item.primary && <CornerDownLeft className="h-3.5 w-3.5 stroke-[2.5]" />}
                    <span>{item.label}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Horizontally Scrollable Quick Keys Bar */}
          {showQuickKeys && (
            <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto py-0.5">
              {QUICK_KEYS.filter((item) => viewMode === 'tui' || !item.tuiOnly).map((item) => (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => void handleKeyTap(item.key, item.label)}
                  className="flex h-9 min-w-[44px] shrink-0 items-center justify-center rounded-xl border border-white/[0.09] bg-[#141418] px-2.5 font-mono text-xs font-medium whitespace-nowrap text-zinc-200 transition-all hover:border-white/20 hover:bg-[#1c1c22] active:scale-95"
                >
                  {item.label}
                </button>
              ))}
            </div>
          )}

          {/* Live Keys Mode (TUI or Shell/Term interactive input with full mobile IME support) */}
          {isLiveActive ? (
            <div className="flex min-w-0 items-center gap-1.5 rounded-[26px] border border-emerald-500/30 bg-[#141419] py-1.5 pr-1.5 pl-2.5 shadow-sm transition-colors focus-within:border-emerald-400/60">
              {modeToggleButton}
              <input
                ref={tuiInputRef}
                type="text"
                value={liveValue}
                onChange={handleLiveChange}
                onBeforeInput={handleLiveBeforeInput}
                onCompositionStart={handleLiveCompositionStart}
                onCompositionEnd={handleLiveCompositionEnd}
                onKeyDown={handleLiveKeyDown}
                placeholder="Live keys (type / IME)…"
                autoCapitalize="none"
                autoCorrect="off"
                autoComplete="off"
                spellCheck={false}
                enterKeyHint="send"
                className="min-h-[36px] min-w-0 flex-1 bg-transparent font-mono text-[16px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none sm:text-[13.5px]"
              />
              {sentFeedback && (
                <span
                  className={`pointer-events-none shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${feedbackBadgeClass}`}
                >
                  {sentFeedback}
                </span>
              )}
              <button
                type="button"
                onClick={() => setShowQuickKeys((v) => !v)}
                aria-label="Toggle terminal keys"
                title="Terminal keys"
                className={`flex h-9 w-8 shrink-0 items-center justify-center rounded-full transition-colors active:scale-95 ${
                  showQuickKeys
                    ? 'bg-emerald-500/15 text-emerald-300'
                    : 'text-zinc-500 hover:bg-white/[0.06] hover:text-zinc-200'
                }`}
              >
                <Keyboard className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => sendLiveKey('Enter')}
                aria-label="Send Enter"
                title="Send Enter"
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-zinc-100 text-zinc-950 transition-all hover:bg-white active:scale-90"
              >
                <CornerDownLeft className="h-4 w-4 stroke-[2.5]" />
              </button>
            </div>
          ) : viewMode !== 'tui' ? (
            /* Native Single-Row Prompt Composer (Chat & Term modes) */
            <div className="flex flex-col gap-1.5">
              {uploadError && (
                <div className="flex items-center justify-between gap-2 rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-1.5 text-xs text-rose-200">
                  <span className="truncate">{uploadError}</span>
                  <button
                    type="button"
                    onClick={() => updateDraft((d) => ({ ...d, uploadError: null }))}
                    aria-label="Dismiss upload error"
                    className="shrink-0 rounded-md p-0.5 text-rose-300 hover:bg-rose-500/20"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              {(attachments.length > 0 || isUploading) && (
                <div className="no-scrollbar flex items-center gap-2 overflow-x-auto px-0.5 py-0.5">
                  {attachments.map((att) => (
                    <div
                      key={att.id}
                      className="inline-flex max-w-[220px] shrink-0 items-center gap-2 rounded-xl border border-white/12 bg-[#141418] py-1 pr-1.5 pl-1.5 shadow-sm"
                    >
                      <img
                        src={att.previewUrl}
                        alt={att.name}
                        className="h-8 w-8 shrink-0 rounded-lg border border-white/10 bg-black object-cover"
                      />
                      <span className="truncate font-mono text-[11px] font-medium text-zinc-200">
                        {att.name}
                      </span>
                      <button
                        type="button"
                        onClick={() => removeAttachment(att.id)}
                        aria-label={`Remove ${att.name}`}
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-zinc-400 transition-colors hover:bg-white/10 hover:text-zinc-100"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                  {isUploading && (
                    <div className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-2 text-[11px] font-medium text-emerald-300">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      <span>Uploading…</span>
                    </div>
                  )}
                </div>
              )}

              {/* Floating / & $ Command & Skill Hint Picker */}
              {showHintMenu && activeToken && (
                <div
                  role="listbox"
                  aria-label="Command suggestions"
                  className="overflow-hidden rounded-2xl border border-white/12 bg-[#121218]/98 shadow-2xl shadow-black/70 backdrop-blur-xl"
                >
                  <div className="flex items-center justify-between gap-2 border-b border-white/[0.07] px-3 py-1.5">
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => switchHintTrigger('/')}
                        className={`inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] font-semibold transition-colors ${
                          activeToken.trigger === '/'
                            ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/35'
                            : 'text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-200'
                        }`}
                      >
                        <span className="font-mono">/</span>
                        <span>Commands</span>
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => switchHintTrigger('$')}
                        className={`inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] font-semibold transition-colors ${
                          activeToken.trigger === '$'
                            ? 'bg-violet-500/20 text-violet-300 border border-violet-500/35'
                            : 'text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-200'
                        }`}
                      >
                        <span className="font-mono">$</span>
                        <span>Skills</span>
                      </button>
                      <span className="text-[10.5px] text-zinc-500">
                        {matchingHints.length}
                      </span>
                    </div>
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={dismissHintMenu}
                      aria-label="Close command suggestions"
                      className="flex h-6 w-6 items-center justify-center rounded-lg text-zinc-500 hover:bg-white/[0.07] hover:text-zinc-200"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <div className="max-h-[min(220px,max(96px,calc(var(--app-height,100dvh)-var(--safe-top-effective,0px)-220px)))] overflow-y-auto py-1">
                    {matchingHints.map((item, idx) => {
                      const isActive = idx === hintIndex;
                      return (
                        <div
                          key={`${item.trigger}${item.name}`}
                          ref={isActive ? activeOptionRef : undefined}
                          role="option"
                          aria-selected={isActive}
                          className={`flex items-center gap-2 px-2.5 py-1.5 transition-colors ${
                            isActive ? 'bg-white/[0.09]' : 'hover:bg-white/[0.05]'
                          }`}
                        >
                          <button
                            type="button"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => applyHintSelection(item, false)}
                            className="flex min-w-0 flex-1 flex-col text-left"
                          >
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span
                                className={`font-mono text-[12.5px] font-semibold ${
                                  item.trigger === '$' ? 'text-violet-300' : 'text-emerald-300'
                                }`}
                              >
                                {item.command}
                              </span>
                              {item.argsHint && (
                                <span className="truncate font-mono text-[11px] text-zinc-500">
                                  {item.argsHint}
                                </span>
                              )}
                              {item.interactive && (
                                <span className="shrink-0 rounded border border-emerald-500/25 bg-emerald-500/10 px-1 py-0.2 text-[9.5px] font-medium text-emerald-300">
                                  menu
                                </span>
                              )}
                              {item.source === 'skill' && item.trigger === '/' && (
                                <span className="inline-flex shrink-0 items-center gap-0.5 rounded border border-violet-500/25 bg-violet-500/10 px-1 py-0.2 text-[9.5px] font-medium text-violet-300">
                                  <Sparkles className="h-2.5 w-2.5" />
                                  skill
                                </span>
                              )}
                            </div>
                            <span className="truncate text-[11.5px] text-zinc-400">
                              {item.description}
                            </span>
                          </button>
                          {item.trigger === '/' && (
                            <button
                              type="button"
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => applyHintSelection(item, true)}
                              aria-label={`Run ${item.command}`}
                              title={`Run ${item.command}`}
                              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-white/10 bg-white/[0.04] text-zinc-300 transition-colors hover:border-emerald-400/40 hover:bg-emerald-500/15 hover:text-emerald-200 active:scale-95"
                            >
                              <CornerDownLeft className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Native 2-Row Full-Width Mobile Composer Card (prevents narrow cramped textarea on 390px phones) */}
              <div className="relative flex min-w-0 flex-col rounded-[22px] border border-white/[0.11] bg-[#141419] px-2.5 pt-2 pb-1.5 shadow-sm transition-colors focus-within:border-white/25">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  multiple
                  onChange={handleFileChange}
                  className="hidden"
                />

                {/* Model and reasoning effort in use: one quiet line above the input */}
                {modelEffortLabel && (
                  <button
                    type="button"
                    data-testid="composer-model-chip"
                    onClick={modelCommand ? () => void openModelPicker() : undefined}
                    disabled={!modelCommand}
                    aria-label={`Model ${modelEffortLabel}${modelCommand ? '. Change model' : ''}`}
                    title={modelCommand ? `Change model (${modelCommand})` : undefined}
                    className={`mb-0.5 inline-flex max-w-full min-w-0 items-center gap-1 self-start rounded-full px-1.5 py-0.5 text-[11px] text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-zinc-200 active:scale-[0.98] disabled:cursor-default disabled:hover:bg-transparent disabled:hover:text-zinc-400 ${
                      agentSettingsCached ? 'opacity-60' : ''
                    }`}
                  >
                    <Cpu className="h-3 w-3 shrink-0 text-zinc-500" />
                    <span className="min-w-0 truncate font-medium">{modelEffortLabel}</span>
                    {modelCommand && <ChevronDown className="h-3 w-3 shrink-0 text-zinc-500" />}
                  </button>
                )}

                {/* Row 1: Full-width auto-grow input (16px on mobile so iOS Safari NEVER auto-zooms) */}
                <textarea
                  ref={textareaRef}
                  rows={1}
                  value={text}
                  onChange={(e) => {
                    insertedBySlashBtnRef.current = false;
                    insertedLeadingSpaceRef.current = false;
                    setText(e.target.value);
                    setCursorPos(e.target.selectionStart ?? e.target.value.length);
                    setHintDismissed(false);
                  }}
                  onSelect={(e) => {
                    if (textareaComposingRef.current) return;
                    setCursorPos(e.currentTarget.selectionStart ?? text.length);
                  }}
                  onCompositionStart={() => {
                    textareaComposingRef.current = true;
                  }}
                  onCompositionEnd={(e) => {
                    textareaComposingRef.current = false;
                    setCursorPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
                  }}
                  onKeyDown={handleKeyDown}
                  onPaste={handlePaste}
                  autoCapitalize={isTerminalContext ? 'none' : undefined}
                  autoCorrect={isTerminalContext ? 'off' : undefined}
                  autoComplete={isTerminalContext ? 'off' : undefined}
                  spellCheck={isTerminalContext ? false : undefined}
                  enterKeyHint={isTerminalContext ? 'send' : undefined}
                  placeholder={
                    attachments.length > 0
                      ? 'Add a message…'
                      : !pane
                        ? 'Select a session…'
                        : isShellPane
                          ? 'Run command in shell…'
                          : 'Message, /cmd, or $skill…'
                  }
                  disabled={!pane}
                  className={`max-h-[128px] min-h-[36px] w-full resize-none bg-transparent px-1.5 py-1 text-[16px] leading-snug text-zinc-100 placeholder:text-zinc-500 focus:outline-none disabled:opacity-50 sm:text-[14px] ${
                    isTerminalContext ? 'font-mono' : ''
                  }`}
                />

                {/* Row 2: Compact toolbar (+ / Cmd-Live / ⚡ / ⌨ on left, Send ↑ on right) */}
                <div className="mt-0.5 flex items-center justify-between gap-1">
                  <div className="flex min-w-0 items-center gap-0.5">
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      disabled={!pane || isUploading}
                      aria-label="Attach photo or screenshot"
                      title="Attach photo or screenshot"
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-white/[0.05] text-zinc-300 transition-colors hover:bg-white/[0.1] hover:text-white active:scale-95 disabled:opacity-40"
                    >
                      {isUploading ? (
                        <Loader2 className="h-4 w-4 animate-spin text-emerald-400" />
                      ) : (
                        <Plus className="h-4 w-4" />
                      )}
                    </button>

                    {isAgentChatContext && (
                      <>
                        <TemplatePicker
                          text={text}
                          onInsert={(value) => {
                            const next = text && !text.endsWith('\n') ? `${text}\n${value}` : text + value;
                            setText(next);
                            setHintDismissed(true);
                            placeCaret(next, next.length, true);
                          }}
                        />
                        <DictationButton
                          disabled={Boolean(sending)}
                          onText={(value) => {
                            setHintDismissed(true);
                            updateDraft((d) => ({
                              ...d,
                              text: d.text && !/\s$/.test(d.text) ? `${d.text} ${value}` : d.text + value,
                            }));
                          }}
                        />
                      </>
                    )}

                    {isAgentChatContext && (
                      <button
                        type="button"
                        onClick={handleToggleCommandPicker}
                        aria-label="Slash commands and skills"
                        title="Slash commands (/) & skills ($)"
                        className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors active:scale-95 ${
                          showHintMenu
                            ? 'bg-emerald-500/20 text-emerald-300'
                            : 'text-zinc-400 hover:bg-white/[0.07] hover:text-zinc-100'
                        }`}
                      >
                        <Slash className="h-4 w-4" />
                      </button>
                    )}

                    {isAgentChatContext && effectiveBrand === 'codex' && (
                      <button
                        type="button"
                        onClick={() => void handleKeyTap('Shift+Left', '⇧←')}
                        disabled={!pane}
                        aria-label="Send Shift+Left"
                        title="Send Shift+← (Codex options / agents)"
                        className="flex h-7 shrink-0 items-center justify-center rounded-full border border-white/10 bg-white/[0.05] px-2 font-mono text-[11px] font-medium text-zinc-300 transition-colors hover:bg-white/[0.1] hover:text-white active:scale-95 disabled:opacity-40"
                      >
                        ⇧←
                      </button>
                    )}

                    {modeToggleButton && <div className="mx-0.5 flex shrink-0">{modeToggleButton}</div>}

                    <button
                      type="button"
                      onClick={() => setManualActionsOpen((v) => !v)}
                      aria-label="Quick approvals"
                      title="Quick approvals"
                      className={`flex h-8 w-8 items-center justify-center rounded-full transition-colors active:scale-95 ${
                        showApprovalBar
                          ? 'bg-amber-500/15 text-amber-300'
                          : 'text-zinc-500 hover:bg-white/[0.06] hover:text-zinc-200'
                      }`}
                    >
                      <Zap className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowQuickKeys((v) => !v)}
                      aria-label="Toggle terminal keys"
                      title="Terminal keys"
                      className={`flex h-8 w-8 items-center justify-center rounded-full transition-colors active:scale-95 ${
                        showQuickKeys
                          ? 'bg-emerald-500/15 text-emerald-300'
                          : 'text-zinc-500 hover:bg-white/[0.06] hover:text-zinc-200'
                      }`}
                    >
                      <Keyboard className="h-4 w-4" />
                    </button>
                  </div>

                  <div className="flex min-w-8 items-center gap-1.5">
                    {sentFeedback && !isBlocked && (
                      <span
                        className={`pointer-events-none truncate rounded-full px-2 py-0.5 text-[10px] font-semibold ${feedbackBadgeClass}`}
                      >
                        {sentFeedback}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleSubmit()}
                      disabled={!canSend}
                      aria-label="Send message"
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-zinc-100 text-zinc-950 transition-all hover:bg-white active:scale-90 disabled:bg-zinc-800 disabled:text-zinc-600"
                    >
                      <ArrowUp className="h-4 w-4 stroke-[2.5]" />
                    </button>
                  </div>
                </div>
              </div>
            </div>
          ) : (
            /* TUI Cmd Mode */
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (tuiComposingRef.current) return;
                const cmd = tuiCommand;
                const sent = onSendRawInput(`${cmd}\r`);
                if (sent) {
                  setTuiCommand('');
                  flashFeedback(cmd.trim() ? 'Sent' : 'Enter');
                } else {
                  flashFeedback('Not connected');
                }
              }}
              className="flex min-w-0 items-center gap-1.5 rounded-[26px] border border-white/[0.11] bg-[#141419] py-1.5 pr-1.5 pl-2.5 shadow-sm transition-colors focus-within:border-white/25"
            >
              {modeToggleButton}
              <input
                ref={tuiInputRef}
                type="text"
                value={tuiCommand}
                onChange={(e) => setTuiCommand(e.target.value)}
                onCompositionStart={() => {
                  tuiComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  tuiComposingRef.current = false;
                }}
                onKeyDown={(e) => {
                  if (
                    e.key === 'Enter' &&
                    (tuiComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229)
                  ) {
                    e.preventDefault();
                  }
                }}
                placeholder="Run command…"
                autoCapitalize="none"
                autoCorrect="off"
                autoComplete="off"
                spellCheck={false}
                enterKeyHint="send"
                className="min-h-[36px] min-w-0 flex-1 bg-transparent font-mono text-[16px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none sm:text-[13.5px]"
              />
              {sentFeedback && (
                <span
                  className={`pointer-events-none shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${feedbackBadgeClass}`}
                >
                  {sentFeedback}
                </span>
              )}
              <button
                type="button"
                onClick={() => setShowQuickKeys((v) => !v)}
                aria-label="Toggle terminal keys"
                title="Terminal keys"
                className={`flex h-9 w-8 shrink-0 items-center justify-center rounded-full transition-colors active:scale-95 ${
                  showQuickKeys
                    ? 'bg-emerald-500/15 text-emerald-300'
                    : 'text-zinc-500 hover:bg-white/[0.06] hover:text-zinc-200'
                }`}
              >
                <Keyboard className="h-4 w-4" />
              </button>
              <button
                type="submit"
                aria-label="Send command"
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-zinc-100 text-zinc-950 transition-all hover:bg-white active:scale-90"
              >
                <ArrowUp className="h-4.5 w-4.5 stroke-[2.5]" />
              </button>
            </form>
          )}
        </div>
      </div>
    );
  }
);
