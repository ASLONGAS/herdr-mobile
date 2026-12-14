import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  Check,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Folder,
  Image as ImageIcon,
  Loader2,
  Sparkles,
  Terminal,
  TerminalSquare,
  XCircle,
} from 'lucide-react';
import type { ChatMessage, ChatToolCall, ChatTranscript, DetectedImage, PaneInfo } from '../types';
import { basenamePath, formatRelativeTime, getAgentMeta } from '../utils/format';
import { formatBytes } from '../utils/images';
import { MarkdownContent } from './MarkdownContent';

interface CleanReaderViewProps {
  clean: string;
  chat?: ChatTranscript | null;
  pane: PaneInfo;
  fontSize: number;
  updatedAt?: number;
  detectedImages: DetectedImage[];
  onOpenImage: (img: DetectedImage) => void;
  onQuickPrompt?: (text: string) => void;
  onSwitchToTerm?: () => void;
}

type Block =
  | { type: 'prompt'; text: string }
  | { type: 'diff'; lines: string[] }
  | { type: 'code'; lang?: string; content: string }
  | { type: 'tool'; marker: string; text: string; tone: 'success' | 'error' | 'accent' | 'neutral' }
  | { type: 'text'; lines: string[] };

// eslint-disable-next-line no-control-regex
const STRAY_ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const PURE_BORDER_RE =
  /^[\s─━═┄┅┈┉╭╮╰╯┌┐└┘├┤┬┴┼╔╗╚╝╠╣╦╩╬│┃║|▀▄█▌▐░▒▓▘▝▙▚▛▜▞▟▔▁\-_=~·•*]+$/;
const BLOCK_ART_CHAR_RE = /[▀▄█▌▐░▒▓▘▝▙▚▛▜▞▟]/;
const COPILOT_TAB_BAR_RE =
  /^Current\s{2,}Sessions(?:\s{2,}Issues|\s{2,}Pull requests|\s{2,}Gists|\b)/i;
const LONG_RULE_RE = /[─━═]{6,}/g;
const PROMPT_RE = /^(?:[❯›>]|PS\s+[^>]+>|\$)\s+(.+)$/;
const DIFF_HEADER_RE = /^(?:diff --git |@@\s+[-+0-9,\s]+\s+@@|\+\+\+\s|---\s)/;
const TOOL_LINE_RE = /^([●⏺✓✔✗✘▪▸▹◆◇•*⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏])\s+(.+)$/;
const BARE_EMPTY_PROMPT_RE = /^[❯›>$]\s*$/;
const USER_PROMPT_LINE_RE = /^[❯›>]\s+\S/;
const SHELL_LAUNCH_RE =
  /^[❯›>$]\s*(?:claude|codex|copilot)(?:\s+(?:--?\S+|resume|continue))*\s*$/i;

const CODEX_BANNER_FRAGMENTS = [
  'update available',
  'run powershell',
  'see full release notes',
  'https://github.com/openai/codex',
  'openai codex',
  'model:',
  'directory:',
  'for shortcuts',
  '? for shortcuts',
  'context left',
  'hook failed',
  'hook exited',
  'tip:',
];

const COPILOT_BANNER_FRAGMENTS = [
  'current   sessions',
  'getting started',
  'copilot v',
  'uses ai',
  'check for mistakes',
  '/experimental',
  '/model',
  'use the tabs above',
  'detected azure devops',
  'detected git',
  'failed to load',
  'administrator-managed setting',
  'run /skills',
  'shift+tab',
  'ctrl+',
];

const CLAUDE_BANNER_FRAGMENTS = [
  'claude code',
  'welcome back',
  'tips for getting started',
  'recent activity',
  'no recent activity',
  'run /init',
  'try "',
  '? for shortcuts',
  'shift+tab',
  'bypass permissions',
  'plan mode',
  'opus',
  'sonnet',
  'haiku',
];

const STARTER_PROMPTS = [
  {
    title: 'Explain this codebase',
    prompt: "Give me a quick overview of this project's architecture and key files.",
  },
  {
    title: 'Review git diff',
    prompt: 'Review my current git status and uncommitted changes, and flag any issues.',
  },
  {
    title: 'Run tests',
    prompt: 'Run the project test suite and summarize any failures.',
  },
  {
    title: 'Recent changes',
    prompt: 'Summarize the most recent commits and what changed.',
  },
] as const;

function isShellBootstrapLine(line: string): boolean {
  if (
    /^Windows PowerShell\b/i.test(line) ||
    /^PowerShell\s+7\b/i.test(line) ||
    /^Copyright\s*\(C\)\s*Microsoft\b/i.test(line) ||
    /^Install the latest PowerShell\b/i.test(line) ||
    /^Try the new cross-platform PowerShell\b/i.test(line) ||
    /^Loading personal and system profiles\b/i.test(line)
  ) {
    return true;
  }
  if (/^(?:\([^)]+\)\s*)?PS\s+[^>]+>\s*(?:(?:claude|codex|copilot)(?:\s+.*)?)?$/i.test(line)) {
    return true;
  }
  if (/^\(base\)\s+PS(?:\s+[^>]*>)?\s*(?:(?:claude|codex|copilot)(?:\s+.*)?)?$/i.test(line)) {
    return true;
  }
  return SHELL_LAUNCH_RE.test(line);
}

function isCwdPathLine(line: string, cwd?: string): boolean {
  const normalizedCwd = cwd?.trim().toLowerCase();
  const lower = line.toLowerCase();
  if (normalizedCwd && lower === normalizedCwd) return true;
  if (/\s/.test(line) || /^https?:\/\//i.test(line)) return false;
  if (!/[\\/]/.test(line)) return false;
  if (/^[a-zA-Z]:[\\/]/.test(line) || line.startsWith('/') || line.startsWith('~/') || line.startsWith('~\\')) {
    return true;
  }
  if (normalizedCwd && normalizedCwd.endsWith(lower)) return true;
  return false;
}

function isKnownBannerLine(line: string, brand: string): boolean {
  const lower = line.toLowerCase();
  if (brand === 'codex') {
    return CODEX_BANNER_FRAGMENTS.some((frag) => lower.includes(frag));
  }
  if (brand === 'copilot') {
    return (
      COPILOT_TAB_BAR_RE.test(line) ||
      COPILOT_BANNER_FRAGMENTS.some((frag) => lower.includes(frag))
    );
  }
  if (brand === 'claude') {
    return CLAUDE_BANNER_FRAGMENTS.some((frag) => lower.includes(frag));
  }
  return false;
}

function isStartupBannerOnly(raw: string, brand: string, cwd?: string): boolean {
  if (brand !== 'claude' && brand !== 'codex' && brand !== 'copilot') return false;
  const sanitized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(STRAY_ANSI_RE, '');
  const lines = sanitized.split('\n');

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || PURE_BORDER_RE.test(trimmed)) continue;

    const cleanLine = normalizeTuiLine(rawLine).trim();
    if (!cleanLine || PURE_BORDER_RE.test(cleanLine)) continue;
    if (BARE_EMPTY_PROMPT_RE.test(cleanLine)) continue;
    if (isShellBootstrapLine(cleanLine)) continue;

    if (USER_PROMPT_LINE_RE.test(cleanLine)) {
      const lower = cleanLine.toLowerCase();
      if (brand === 'codex' && lower.includes('openai codex')) continue;
      if (brand === 'claude' && lower.includes('try "')) continue;
      return false;
    }

    if (isKnownBannerLine(cleanLine, brand)) continue;
    if (isCwdPathLine(cleanLine, cwd)) continue;

    return false;
  }

  return true;
}

function isStartingUp(raw: string, brand: string): boolean {
  if (brand !== 'claude' && brand !== 'codex' && brand !== 'copilot') return false;
  if (!raw.trim()) return true;

  const sanitized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(STRAY_ANSI_RE, '');
  const lines = sanitized.split('\n');

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (BLOCK_ART_CHAR_RE.test(trimmed)) return false;

    const cleanLine = normalizeTuiLine(rawLine).trim();
    if (!cleanLine || PURE_BORDER_RE.test(cleanLine)) continue;
    if (isShellBootstrapLine(cleanLine)) continue;
    if (/^[$>]\s*$/.test(cleanLine)) continue;

    return false;
  }

  return true;
}

function normalizeTuiLine(rawLine: string): string {
  return rawLine
    .replace(/^\s*[│┃║|]\s?/, '')
    .replace(/\s?[│┃║|]\s*$/, '')
    .replace(/\s{3,}[│┃║|]\s{2,}/g, '  ')
    .replace(LONG_RULE_RE, ' ')
    .replace(/ {4,}/g, '  ')
    .trimEnd();
}

function isDiffLine(line: string, inDiff: boolean): boolean {
  if (DIFF_HEADER_RE.test(line)) return true;
  if (inDiff && (line.startsWith('+') || line.startsWith('-') || line.startsWith(' '))) {
    return true;
  }
  if (/^[+-]\s*\S/.test(line) && !/^[+-]\s+/.test(line)) {
    return true;
  }
  return false;
}

function parseCleanTranscript(raw: string): Block[] {
  const sanitized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(STRAY_ANSI_RE, '');
  const rawLines = sanitized.split('\n');

  let start = 0;
  let end = rawLines.length - 1;
  while (start <= end && (!rawLines[start].trim() || PURE_BORDER_RE.test(rawLines[start]))) start++;
  while (end >= start && (!rawLines[end].trim() || PURE_BORDER_RE.test(rawLines[end]))) end--;

  const lines = rawLines.slice(start, end + 1);
  const blocks: Block[] = [];

  let i = 0;
  let blankStreak = 0;

  while (i < lines.length) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (!trimmed) {
      blankStreak++;
      if (blankStreak <= 1) {
        const last = blocks[blocks.length - 1];
        if (last && last.type === 'text') {
          last.lines.push('');
        }
      }
      i++;
      continue;
    }
    blankStreak = 0;

    if (PURE_BORDER_RE.test(trimmed) || COPILOT_TAB_BAR_RE.test(trimmed)) {
      i++;
      continue;
    }

    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})\s*([^\s`~]*)/);
    if (fenceMatch && !(fenceMatch[1][0] === '`' && trimmed.slice(fenceMatch[1].length).includes('`'))) {
      const fenceChar = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const lang = fenceMatch[2] || undefined;
      const codeLines: string[] = [];
      i++;
      while (i < lines.length) {
        const closeTrim = lines[i].trim();
        if (
          closeTrim.length >= fenceLen &&
          [...closeTrim].every((ch) => ch === fenceChar)
        ) {
          break;
        }
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: 'code', lang, content: codeLines.join('\n') });
      continue;
    }

    if (
      DIFF_HEADER_RE.test(rawLine) ||
      ((rawLine.startsWith('+') || rawLine.startsWith('-')) &&
        i + 1 < lines.length &&
        (lines[i + 1].startsWith('+') ||
          lines[i + 1].startsWith('-') ||
          DIFF_HEADER_RE.test(lines[i + 1])))
    ) {
      const diffLines: string[] = [rawLine];
      i++;
      while (i < lines.length && lines[i].trim() && isDiffLine(lines[i], true)) {
        diffLines.push(lines[i]);
        i++;
      }
      blocks.push({ type: 'diff', lines: diffLines });
      continue;
    }

    const unwrapped = normalizeTuiLine(rawLine);
    const cleanTrimmed = unwrapped.trim();

    if (!cleanTrimmed || PURE_BORDER_RE.test(cleanTrimmed) || COPILOT_TAB_BAR_RE.test(cleanTrimmed)) {
      i++;
      continue;
    }

    const promptMatch = cleanTrimmed.match(PROMPT_RE);
    if (promptMatch) {
      blocks.push({ type: 'prompt', text: promptMatch[1] });
      i++;
      continue;
    }

    const toolMatch = cleanTrimmed.match(TOOL_LINE_RE);
    if (toolMatch) {
      const marker = toolMatch[1];
      const text = toolMatch[2];
      const tone =
        marker === '✓' || marker === '✔'
          ? 'success'
          : marker === '✗' || marker === '✘'
            ? 'error'
            : marker === '●' || marker === '⏺' || marker === '*' || /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(marker)
              ? 'accent'
              : 'neutral';
      blocks.push({ type: 'tool', marker, text, tone });
      i++;
      continue;
    }

    const prev = blocks[blocks.length - 1];
    if (prev && prev.type === 'text') {
      prev.lines.push(cleanTrimmed);
    } else {
      blocks.push({ type: 'text', lines: [cleanTrimmed] });
    }
    i++;
  }

  return blocks;
}

function extractLiveTerminalTail(raw: string): string[] {
  if (!raw) return [];
  const sanitized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(STRAY_ANSI_RE, '');
  const lines = sanitized.split('\n');
  const meaningful: string[] = [];
  for (let i = lines.length - 1; i >= 0 && meaningful.length < 2; i--) {
    const cleaned = normalizeTuiLine(lines[i]).trim();
    if (!cleaned || PURE_BORDER_RE.test(cleaned) || COPILOT_TAB_BAR_RE.test(cleaned)) continue;
    // Skip bare shell/input prompt chrome with no text
    if (/^[❯›>$]\s*$/.test(cleaned)) continue;
    meaningful.unshift(cleaned);
  }
  return meaningful;
}

function textMatchesImage(text: string, img: DetectedImage): boolean {
  if (!text) return false;
  if (img.raw && text.includes(img.raw)) return true;
  if (img.rawMatches?.some((raw) => raw && text.includes(raw))) return true;
  if (img.kind !== 'inline' && img.src && text.includes(img.src)) return true;
  if (img.name && img.name.length >= 3) {
    let searchFrom = 0;
    while (searchFrom < text.length) {
      const idx = text.indexOf(img.name, searchFrom);
      if (idx === -1) break;
      const before = idx > 0 ? text[idx - 1] : '';
      const after = idx + img.name.length < text.length ? text[idx + img.name.length] : '';
      if (!/[a-zA-Z0-9_-]/.test(before) && !/[a-zA-Z0-9_-]/.test(after)) {
        return true;
      }
      searchFrom = idx + img.name.length;
    }
  }
  return false;
}

function messageHaystack(msg: ChatMessage): string {
  const parts: string[] = [msg.text];
  if (msg.tools) {
    for (const tool of msg.tools) {
      if (tool.summary) parts.push(tool.summary);
      if (tool.input) parts.push(tool.input);
      if (tool.output) parts.push(tool.output);
    }
  }
  return parts.join('\n');
}

function parseTimestampMs(ts?: string): number | undefined {
  if (!ts) return undefined;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : undefined;
}

function InlineImageCard({
  image,
  onOpen,
}: {
  image: DetectedImage;
  onOpen: (img: DetectedImage) => void;
}) {
  const [failed, setFailed] = useState(false);
  const sizeLabel = formatBytes(image.size);

  useEffect(() => {
    setFailed(false);
  }, [image.src]);

  return (
    <div className="group overflow-hidden rounded-xl border border-white/[0.1] bg-[#121216]/90 shadow-md shadow-black/35 backdrop-blur-sm transition-colors hover:border-white/20">
      <button
        type="button"
        onClick={() => onOpen(image)}
        className="relative flex w-full items-center justify-center bg-[#070709] focus:outline-none"
        title={`View ${image.name}`}
      >
        {failed ? (
          <div className="flex h-32 w-full flex-col items-center justify-center gap-1.5 px-4 text-center text-zinc-500">
            <ImageIcon className="h-5 w-5 text-zinc-600" />
            <span className="truncate text-xs text-zinc-400">{image.name}</span>
          </div>
        ) : (
          <img
            src={image.src}
            alt={image.name}
            loading="lazy"
            onError={() => setFailed(true)}
            className="max-h-72 w-full object-contain transition-transform duration-200 group-hover:scale-[1.01]"
          />
        )}
      </button>

      <div className="flex items-center justify-between gap-2 border-t border-white/[0.06] bg-white/[0.02] px-2.5 py-1.5">
        <button
          type="button"
          onClick={() => onOpen(image)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
        >
          <ImageIcon className="h-3.5 w-3.5 shrink-0 text-emerald-400/80" />
          <span className="truncate font-mono text-[11px] font-medium text-zinc-200">
            {image.name}
          </span>
          {sizeLabel ? (
            <span className="shrink-0 rounded-md border border-white/[0.08] bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
              {sizeLabel}
            </span>
          ) : image.kind === 'remote' ? (
            <span className="shrink-0 rounded-md border border-sky-500/20 bg-sky-500/10 px-1.5 py-0.5 text-[10px] text-sky-300">
              URL
            </span>
          ) : image.kind === 'inline' ? (
            <span className="shrink-0 rounded-md border border-violet-500/20 bg-violet-500/10 px-1.5 py-0.5 text-[10px] text-violet-300">
              Inline
            </span>
          ) : null}
        </button>

        <a
          href={image.src}
          download={image.name}
          target={image.kind === 'remote' ? '_blank' : undefined}
          rel={image.kind === 'remote' ? 'noreferrer' : undefined}
          onClick={(e) => e.stopPropagation()}
          title={image.kind === 'remote' ? 'Open image' : 'Download image'}
          aria-label={image.kind === 'remote' ? `Open ${image.name}` : `Download ${image.name}`}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-zinc-400 transition-colors hover:bg-white/[0.08] hover:text-zinc-100"
        >
          {image.kind === 'remote' ? (
            <ExternalLink className="h-3.5 w-3.5" />
          ) : (
            <Download className="h-3.5 w-3.5" />
          )}
        </a>
      </div>
    </div>
  );
}

function ImageCardRow({
  images,
  onOpenImage,
}: {
  images: DetectedImage[];
  onOpenImage: (img: DetectedImage) => void;
}) {
  if (images.length === 0) return null;
  return (
    <div
      className={`mt-2.5 grid gap-2.5 ${
        images.length > 1 ? 'grid-cols-1 sm:grid-cols-2' : 'max-w-lg grid-cols-1'
      }`}
    >
      {images.map((img) => (
        <InlineImageCard key={img.id} image={img} onOpen={onOpenImage} />
      ))}
    </div>
  );
}

function ThinkingDisclosure({ thinking }: { thinking: string }) {
  const [open, setOpen] = useState(false);

  return (
    <div className="mb-2">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1.5 rounded-lg px-1.5 py-1 text-[12px] font-medium text-zinc-400 transition-colors hover:bg-white/[0.05] hover:text-zinc-200"
      >
        <ChevronRight
          className={`h-3.5 w-3.5 text-zinc-500 transition-transform duration-150 ${
            open ? 'rotate-90' : ''
          }`}
        />
        <span>Thought process</span>
      </button>
      {open && (
        <div className="mt-1.5 max-h-64 overflow-y-auto rounded-xl border border-white/[0.07] bg-[#0e0e12] px-3.5 py-2.5 text-[13px] leading-relaxed whitespace-pre-wrap text-zinc-400 break-words [overflow-wrap:anywhere]">
          {thinking}
        </div>
      )}
    </div>
  );
}

function ToolCallPill({ tool }: { tool: ChatToolCall }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const hasDetails = Boolean(tool.input?.trim() || tool.output?.trim());

  const handleCopy = useCallback(async () => {
    const payload = [
      tool.input ? `Input:\n${tool.input}` : '',
      tool.output ? `Output:\n${tool.output}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    if (!payload) return;
    try {
      await navigator.clipboard.writeText(payload);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable
    }
  }, [tool.input, tool.output]);

  const statusIcon =
    tool.status === 'done' ? (
      <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400 stroke-[2.5]" />
    ) : tool.status === 'error' ? (
      <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
    ) : (
      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-violet-400" />
    );

  const label = tool.summary && tool.summary !== tool.name
    ? `${tool.name} · ${tool.summary}`
    : tool.summary || tool.name;

  return (
    <div className="min-w-0 max-w-full">
      <button
        type="button"
        onClick={() => hasDetails && setOpen((v) => !v)}
        disabled={!hasDetails}
        className={`inline-flex max-w-full items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-left text-[12px] transition-colors ${
          tool.status === 'error'
            ? 'border-rose-500/25 bg-rose-500/[0.08] text-rose-200'
            : tool.status === 'running'
              ? 'border-violet-500/25 bg-violet-500/[0.08] text-violet-200'
              : 'border-white/[0.08] bg-[#131318] text-zinc-300'
        } ${hasDetails ? 'cursor-pointer hover:border-white/20 hover:bg-[#18181f] active:scale-[0.99]' : 'cursor-default'}`}
      >
        {statusIcon}
        <span className="min-w-0 truncate font-mono text-[11.5px]">{label}</span>
        {hasDetails && (
          <ChevronRight
            className={`h-3 w-3 shrink-0 text-zinc-500 transition-transform duration-150 ${
              open ? 'rotate-90' : ''
            }`}
          />
        )}
      </button>

      {open && hasDetails && (
        <div className="mt-1.5 overflow-hidden rounded-xl border border-white/[0.08] bg-[#0d0d12]">
          <div className="flex items-center justify-between border-b border-white/[0.06] bg-white/[0.02] px-3 py-1.5">
            <span className="truncate font-mono text-[11px] font-medium text-zinc-400">
              {tool.name}
            </span>
            <button
              type="button"
              onClick={() => void handleCopy()}
              className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-zinc-400 hover:bg-white/[0.07] hover:text-zinc-200"
            >
              {copied ? (
                <>
                  <Check className="h-3 w-3 text-emerald-400" />
                  <span className="text-emerald-300">Copied</span>
                </>
              ) : (
                <>
                  <Copy className="h-3 w-3" />
                  <span>Copy</span>
                </>
              )}
            </button>
          </div>
          <div className="max-h-64 space-y-2.5 overflow-y-auto p-3">
            {tool.input?.trim() && (
              <div>
                <div className="mb-1 text-[10px] font-semibold tracking-wider text-zinc-500 uppercase">
                  Input
                </div>
                <pre className="overflow-x-auto rounded-lg bg-black/35 p-2.5 font-mono text-[11.5px] leading-relaxed text-zinc-300 whitespace-pre">
                  {tool.input}
                </pre>
              </div>
            )}
            {tool.output?.trim() && (
              <div>
                <div className="mb-1 text-[10px] font-semibold tracking-wider text-zinc-500 uppercase">
                  Output
                </div>
                <pre className="overflow-x-auto rounded-lg bg-black/35 p-2.5 font-mono text-[11.5px] leading-relaxed text-zinc-300 whitespace-pre">
                  {tool.output}
                </pre>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function CleanReaderView({
  clean,
  chat,
  pane,
  fontSize,
  detectedImages,
  onOpenImage,
  onQuickPrompt,
  onSwitchToTerm,
}: CleanReaderViewProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(true);
  const [showJumpButton, setShowJumpButton] = useState(false);
  const [copiedBlockIndex, setCopiedBlockIndex] = useState<number | null>(null);

  const hasChat = Boolean(chat && chat.messages.length > 0);
  const blocks = useMemo(() => (hasChat ? [] : parseCleanTranscript(clean)), [hasChat, clean]);

  // Map images to chat messages when in chat mode
  const { messageImageMap, chatTrailingImages } = useMemo(() => {
    const map = new Map<string, DetectedImage[]>();
    const trailing: DetectedImage[] = [];
    if (!hasChat || !chat) {
      return { messageImageMap: map, chatTrailingImages: trailing };
    }

    const haystacks = chat.messages.map((m) => ({ id: m.id, role: m.role, text: messageHaystack(m) }));

    for (const img of detectedImages) {
      if (img.kind === 'inline') {
        trailing.push(img);
        continue;
      }
      let matchedId: string | null = null;
      let fallbackUserId: string | null = null;
      for (const h of haystacks) {
        if (textMatchesImage(h.text, img)) {
          if (h.role === 'assistant') {
            matchedId = h.id;
          } else {
            fallbackUserId = h.id;
          }
        }
      }
      const targetId = matchedId ?? fallbackUserId;
      if (!targetId) {
        trailing.push(img);
      } else {
        const arr = map.get(targetId) ?? [];
        arr.push(img);
        map.set(targetId, arr);
      }
    }

    return { messageImageMap: map, chatTrailingImages: trailing };
  }, [hasChat, chat, detectedImages]);

  // Map images to transcript blocks in fallback mode
  const { lineImageMap, blockImageMap, trailingImages } = useMemo(() => {
    const lineMap = new Map<string, DetectedImage[]>();
    const blockMap = new Map<number, DetectedImage[]>();
    const trailing: DetectedImage[] = [];
    if (hasChat) {
      return { lineImageMap: lineMap, blockImageMap: blockMap, trailingImages: trailing };
    }

    for (const img of detectedImages) {
      if (img.kind === 'inline') {
        trailing.push(img);
        continue;
      }

      let bestNonPrompt: { kind: 'line'; key: string } | { kind: 'block'; idx: number } | null = null;
      let bestPrompt: { kind: 'block'; idx: number } | null = null;

      for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
        const block = blocks[bIdx];
        if (block.type === 'text') {
          for (let lIdx = 0; lIdx < block.lines.length; lIdx++) {
            if (textMatchesImage(block.lines[lIdx], img)) {
              bestNonPrompt = { kind: 'line', key: `${bIdx}:${lIdx}` };
            }
          }
        } else if (block.type === 'prompt') {
          if (textMatchesImage(block.text, img)) {
            bestPrompt = { kind: 'block', idx: bIdx };
          }
        } else if (block.type === 'tool') {
          if (textMatchesImage(block.text, img)) {
            bestNonPrompt = { kind: 'block', idx: bIdx };
          }
        } else if (block.type === 'code') {
          if (textMatchesImage(block.content, img)) {
            bestNonPrompt = { kind: 'block', idx: bIdx };
          }
        } else if (block.type === 'diff') {
          if (block.lines.some((l) => textMatchesImage(l, img))) {
            bestNonPrompt = { kind: 'block', idx: bIdx };
          }
        }
      }

      const target = bestNonPrompt ?? bestPrompt;
      if (!target) {
        trailing.push(img);
      } else if (target.kind === 'line') {
        const arr = lineMap.get(target.key) ?? [];
        arr.push(img);
        lineMap.set(target.key, arr);
      } else {
        const arr = blockMap.get(target.idx) ?? [];
        arr.push(img);
        blockMap.set(target.idx, arr);
      }
    }

    return {
      lineImageMap: lineMap,
      blockImageMap: blockMap,
      trailingImages: trailing,
    };
  }, [hasChat, blocks, detectedImages]);

  const liveTailLines = useMemo(() => {
    if (pane.agent_status !== 'working' && pane.agent_status !== 'blocked') return [];
    return extractLiveTerminalTail(clean);
  }, [pane.agent_status, clean]);

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    pinnedRef.current = true;
    setShowJumpButton(false);
    el.scrollTo({
      top: el.scrollHeight,
      behavior: smooth ? 'smooth' : 'auto',
    });
  }, []);

  // Re-pin when switching panes
  useEffect(() => {
    pinnedRef.current = true;
    setShowJumpButton(false);
    const id = requestAnimationFrame(() => scrollToBottom(false));
    return () => cancelAnimationFrame(id);
  }, [pane.pane_id, scrollToBottom]);

  // Stick to bottom on new output while pinned
  const chatSignature = chat
    ? `${chat.sessionId}:${chat.updatedAt}:${chat.messages.length}:${chat.messages[chat.messages.length - 1]?.text.length ?? 0}`
    : '';
  useEffect(() => {
    if (pinnedRef.current) {
      const id = requestAnimationFrame(() => scrollToBottom(false));
      return () => cancelAnimationFrame(id);
    }
  }, [clean, chatSignature, detectedImages.length, pane.agent_status, scrollToBottom]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const isNearBottom = distanceFromBottom <= 80;
    pinnedRef.current = isNearBottom;
    setShowJumpButton(!isNearBottom);
  }, []);

  const copyBlock = useCallback(async (text: string, blockIdx: number) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedBlockIndex(blockIdx);
      window.setTimeout(() => setCopiedBlockIndex((cur) => (cur === blockIdx ? null : cur)), 1500);
    } catch {
      // Clipboard unavailable
    }
  }, []);

  const agentMeta = getAgentMeta(pane);
  const assistantLabel =
    chat?.source === 'claude'
      ? 'Claude'
      : chat?.source === 'codex'
        ? 'Codex'
        : chat?.source === 'copilot'
          ? 'Copilot'
          : agentMeta.label;
  const isClaude = chat?.source === 'claude' || agentMeta.brand === 'claude';
  const isCodex = chat?.source === 'codex' || agentMeta.brand === 'codex';
  const isCopilot = chat?.source === 'copilot' || agentMeta.brand === 'copilot';
  const isAiAgent =
    agentMeta.brand === 'claude' ||
    agentMeta.brand === 'codex' ||
    agentMeta.brand === 'copilot';
  const showWelcomeCanvas = useMemo(
    () =>
      !hasChat &&
      isAiAgent &&
      detectedImages.length === 0 &&
      (blocks.length === 0 || isStartupBannerOnly(clean, agentMeta.brand, pane.cwd)),
    [hasChat, isAiAgent, detectedImages.length, blocks.length, clean, agentMeta.brand, pane.cwd]
  );
  const startingUp = useMemo(
    () => (showWelcomeCanvas ? isStartingUp(clean, agentMeta.brand) : false),
    [showWelcomeCanvas, clean, agentMeta.brand]
  );
  const welcomeTitle =
    agentMeta.brand === 'claude'
      ? 'Claude Code'
      : agentMeta.brand === 'codex'
        ? 'Codex CLI'
        : 'Copilot CLI';
  const folderName = basenamePath(pane.cwd);
  const workingDotClass = isClaude
    ? 'bg-violet-400'
    : isCopilot
      ? 'bg-sky-400'
      : 'bg-emerald-400';
  const readerFontPx = Math.max(13, Math.min(19, fontSize + 2));
  const isWorking = pane.agent_status === 'working';
  const isBlocked = pane.agent_status === 'blocked';

  return (
    <div className="relative flex h-full w-full flex-col overflow-hidden bg-[#09090b]">
      {/* Slim floating images chip (only shown when images exist) */}
      {detectedImages.length > 0 && (
        <div className="pointer-events-none absolute top-[calc(var(--safe-top-effective,0px)+3.35rem)] right-3 z-20 flex justify-end sm:top-[3.6rem]">
          <button
            type="button"
            onClick={() => onOpenImage(detectedImages[detectedImages.length - 1])}
            className="surface-glass pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-white/15 px-3 py-1.5 text-[11.5px] font-medium text-zinc-100 shadow-lg shadow-black/50 transition-all hover:border-white/25 active:scale-95"
          >
            <ImageIcon className="h-3.5 w-3.5 text-emerald-400" />
            <span>
              {detectedImages.length} {detectedImages.length === 1 ? 'image' : 'images'}
            </span>
          </button>
        </div>
      )}

      {/* Main Scroll Region */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="flex-1 overflow-y-auto overflow-x-hidden"
      >
        {hasChat && chat ? (
          <div className="mx-auto max-w-3xl space-y-5 px-4 pt-[calc(var(--safe-top-effective,0px)+3.5rem)] pb-4 sm:px-5 sm:pt-16">
            {chat.messages.map((msg) => {
              const attachedImages = messageImageMap.get(msg.id);
              const tsMs = parseTimestampMs(msg.timestamp);
              const relTime = tsMs ? formatRelativeTime(tsMs) : '';

              if (msg.role === 'user') {
                return (
                  <div key={msg.id} className="flex flex-col items-end">
                    <div className="max-w-[85%] rounded-2xl rounded-br-sm border border-white/[0.08] bg-[#222228] px-4 py-2.5 text-[15px] leading-relaxed whitespace-pre-wrap text-zinc-100 break-words [overflow-wrap:anywhere]">
                      {msg.text}
                    </div>
                    {attachedImages && (
                      <div className="w-full max-w-[85%]">
                        <ImageCardRow images={attachedImages} onOpenImage={onOpenImage} />
                      </div>
                    )}
                  </div>
                );
              }

              return (
                <div key={msg.id} className="min-w-0 space-y-2">
                  {/* Subtle Agent Header */}
                  <div className="flex items-center gap-2">
                    <span
                      className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border ${
                        isClaude
                          ? 'border-violet-500/35 bg-violet-500/15 text-violet-300'
                          : isCodex
                            ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300'
                            : isCopilot
                              ? 'border-sky-500/35 bg-sky-500/15 text-sky-300'
                              : 'border-white/15 bg-zinc-800 text-zinc-300'
                      }`}
                    >
                      {isClaude || isCopilot ? (
                        <Sparkles className="h-3 w-3" />
                      ) : (
                        <Terminal className="h-3 w-3" />
                      )}
                    </span>
                    <span className="text-[12.5px] font-semibold text-zinc-200">
                      {assistantLabel}
                    </span>
                    {relTime && <span className="text-[11px] text-zinc-500">{relTime}</span>}
                  </div>

                  {/* Collapsible Thinking */}
                  {msg.thinking?.trim() && <ThinkingDisclosure thinking={msg.thinking} />}

                  {/* Collapsible Tool Call Pills */}
                  {msg.tools && msg.tools.length > 0 && (
                    <div className="flex flex-col gap-1.5 py-0.5">
                      {msg.tools.map((tool) => (
                        <ToolCallPill key={tool.id} tool={tool} />
                      ))}
                    </div>
                  )}

                  {/* Assistant Markdown Prose (no heavy box around prose) */}
                  {msg.text.trim() && (
                    <div style={{ fontSize: `${readerFontPx}px` }}>
                      <MarkdownContent content={msg.text} className="text-[1em]" />
                    </div>
                  )}

                  {/* Inline images referenced in this turn */}
                  {attachedImages && (
                    <ImageCardRow images={attachedImages} onOpenImage={onOpenImage} />
                  )}
                </div>
              );
            })}

            {/* Unmatched / inline terminal images */}
            {chatTrailingImages.length > 0 && (
              <div className="rounded-2xl border border-white/[0.08] bg-[#101014]/90 p-3">
                <div className="mb-2.5 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-200">
                    <ImageIcon className="h-3.5 w-3.5 text-emerald-400" />
                    <span>Generated Images</span>
                  </div>
                  <span className="rounded-md border border-white/[0.08] bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
                    {chatTrailingImages.length}
                  </span>
                </div>
                <div
                  className={`grid gap-2.5 ${
                    chatTrailingImages.length > 1
                      ? 'grid-cols-1 sm:grid-cols-2'
                      : 'max-w-lg grid-cols-1'
                  }`}
                >
                  {chatTrailingImages.map((img) => (
                    <InlineImageCard key={img.id} image={img} onOpen={onOpenImage} />
                  ))}
                </div>
              </div>
            )}

            {/* Live Status Activity Bar */}
            {(isWorking || isBlocked) && (
              <div
                className={`rounded-2xl border px-3.5 py-2.5 ${
                  isBlocked
                    ? 'border-amber-500/30 bg-amber-500/[0.08]'
                    : 'border-white/[0.08] bg-[#121217]'
                }`}
              >
                <div className="flex items-center gap-2">
                  {isBlocked ? (
                    <AlertCircle className="h-4 w-4 shrink-0 animate-pulse text-amber-400" />
                  ) : (
                    <span className="relative flex h-2 w-2 shrink-0">
                      <span
                        className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-75 ${workingDotClass}`}
                      />
                      <span
                        className={`relative inline-flex h-2 w-2 rounded-full ${workingDotClass}`}
                      />
                    </span>
                  )}
                  <span
                    className={`text-[13px] font-medium ${
                      isBlocked ? 'text-amber-200' : 'text-zinc-200'
                    }`}
                  >
                    {isBlocked
                      ? 'Waiting for your approval…'
                      : `${assistantLabel} is working…`}
                  </span>
                </div>

                {liveTailLines.length > 0 && (
                  <div className="mt-1.5 space-y-0.5 pl-4 font-mono text-[11.5px] leading-snug text-zinc-400">
                    {liveTailLines.map((line, idx) => (
                      <p key={idx} className="truncate">
                        {line}
                      </p>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="h-4 shrink-0" />
          </div>
        ) : showWelcomeCanvas ? (
          <div className="flex min-h-full flex-col items-center justify-center px-5 pt-[calc(var(--safe-top-effective,0px)+4.5rem)] pb-8 text-center">
            <div
              className={`mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border ${
                isClaude
                  ? 'border-violet-500/35 bg-violet-500/15 text-violet-300 shadow-[0_0_32px_rgba(139,92,246,0.22)]'
                  : isCodex
                    ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300 shadow-[0_0_32px_rgba(16,185,129,0.22)]'
                    : 'border-sky-500/35 bg-sky-500/15 text-sky-300 shadow-[0_0_32px_rgba(14,165,233,0.22)]'
              }`}
            >
              {isClaude || isCopilot ? (
                <Sparkles className="h-6 w-6" />
              ) : (
                <Terminal className="h-6 w-6" />
              )}
            </div>

            <h3 className="text-lg font-semibold tracking-tight text-zinc-100">
              {welcomeTitle}
            </h3>

            <div className="mt-2.5 flex flex-wrap items-center justify-center gap-2">
              {folderName && (
                <span className="inline-flex max-w-[220px] items-center gap-1.5 rounded-full border border-white/[0.08] bg-[#111115] px-2.5 py-1 text-[11.5px] font-medium text-zinc-300">
                  <Folder className="h-3 w-3 shrink-0 text-zinc-400" />
                  <span className="truncate">{folderName}</span>
                </span>
              )}
              {startingUp ? (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.08] bg-[#111115] px-2.5 py-1 text-[11.5px] font-medium text-zinc-400">
                  <Loader2 className="h-3 w-3 shrink-0 animate-spin text-zinc-400" />
                  <span>Starting {agentMeta.label}…</span>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1 text-[11.5px] font-medium text-emerald-300">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                  <span>Ready</span>
                </span>
              )}
            </div>

            <p className="mt-3 max-w-sm text-[13px] leading-relaxed text-zinc-500">
              Ask anything about this codebase or pick a quick start below.
            </p>

            <div className="mt-6 grid w-full max-w-md grid-cols-1 gap-2 sm:grid-cols-2">
              {STARTER_PROMPTS.map((item) => (
                <button
                  key={item.title}
                  type="button"
                  onClick={() => onQuickPrompt?.(item.prompt)}
                  className="rounded-2xl border border-white/[0.08] bg-[#111115] px-3.5 py-3 text-left transition-all hover:border-white/18 hover:bg-[#16161c] active:scale-[0.99]"
                >
                  <div className="text-[13px] font-medium text-zinc-100">{item.title}</div>
                  <div className="mt-0.5 line-clamp-2 text-[11.5px] leading-snug text-zinc-500">
                    {item.prompt}
                  </div>
                </button>
              ))}
            </div>

            {clean.trim() && onSwitchToTerm && (
              <button
                type="button"
                onClick={onSwitchToTerm}
                className="mt-6 inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium text-zinc-500 transition-colors hover:bg-white/[0.05] hover:text-zinc-300 active:scale-95"
              >
                <Terminal className="h-3.5 w-3.5" />
                <span>Inspect startup terminal</span>
              </button>
            )}
          </div>
        ) : blocks.length === 0 && detectedImages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center px-6 py-12 text-center text-zinc-500">
            <TerminalSquare className="mb-2.5 h-7 w-7 text-zinc-600" />
            <p className="text-sm font-medium text-zinc-300">Ready for your message</p>
            <p className="mt-1 max-w-xs text-xs leading-relaxed text-zinc-500">
              Send a prompt below or switch to Term for live terminal output.
            </p>
          </div>
        ) : (
          /* Clean Mobile Transcript Fallback (Shell / Copilot / Fresh Pane) */
          <div
            className="mx-auto flex w-full max-w-3xl flex-col gap-3 px-4 pt-[calc(var(--safe-top-effective,0px)+3.5rem)] pb-4 sm:px-5 sm:pt-16"
            style={{ fontSize: `${Math.max(13, Math.min(18, fontSize + 1))}px` }}
          >
            {blocks.map((block, idx) => {
              const attachedBlockImages = blockImageMap.get(idx);

              if (block.type === 'prompt') {
                return (
                  <div key={idx} className="flex flex-col items-end">
                    <div className="max-w-[88%] rounded-2xl rounded-br-sm border border-white/[0.08] bg-[#222228] px-3.5 py-2 text-[14.5px] leading-relaxed text-zinc-100 break-words [overflow-wrap:anywhere]">
                      {block.text}
                    </div>
                    {attachedBlockImages && (
                      <div className="w-full max-w-[88%]">
                        <ImageCardRow images={attachedBlockImages} onOpenImage={onOpenImage} />
                      </div>
                    )}
                  </div>
                );
              }

              if (block.type === 'tool') {
                const colorClass =
                  block.tone === 'success'
                    ? 'text-emerald-400'
                    : block.tone === 'error'
                      ? 'text-rose-400'
                      : block.tone === 'accent'
                        ? 'text-violet-400'
                        : 'text-zinc-400';
                return (
                  <div key={idx}>
                    <div className="inline-flex max-w-full items-start gap-2 rounded-xl border border-white/[0.06] bg-[#121217] px-3 py-1.5 text-[13px]">
                      <span className={`mt-0.5 shrink-0 font-mono text-xs ${colorClass}`}>
                        {block.marker}
                      </span>
                      <p className="min-w-0 flex-1 break-words [overflow-wrap:anywhere] leading-snug text-zinc-300">
                        {block.text}
                      </p>
                    </div>
                    {attachedBlockImages && (
                      <ImageCardRow images={attachedBlockImages} onOpenImage={onOpenImage} />
                    )}
                  </div>
                );
              }

              if (block.type === 'diff') {
                const diffText = block.lines.join('\n');
                const isCopied = copiedBlockIndex === idx;
                return (
                  <div key={idx}>
                    <div className="overflow-hidden rounded-xl border border-white/[0.08] bg-[#0e0e13]">
                      <div className="flex items-center justify-between border-b border-white/[0.06] bg-white/[0.02] px-3 py-1.5">
                        <span className="font-mono text-[11px] font-medium text-zinc-400">Diff</span>
                        <button
                          type="button"
                          onClick={() => void copyBlock(diffText, idx)}
                          className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-zinc-400 hover:bg-white/[0.07] hover:text-zinc-200"
                        >
                          {isCopied ? (
                            <>
                              <Check className="h-3 w-3 text-emerald-400" />
                              <span className="text-emerald-300">Copied</span>
                            </>
                          ) : (
                            <>
                              <Copy className="h-3 w-3" />
                              <span>Copy</span>
                            </>
                          )}
                        </button>
                      </div>
                      <div className="overflow-x-auto py-1.5 font-mono text-[12.5px] leading-relaxed">
                        {block.lines.map((line, lIdx) => {
                          let lineClass = 'text-zinc-300';
                          if (line.startsWith('@@') || line.startsWith('diff --git')) {
                            lineClass = 'bg-sky-500/10 text-sky-300';
                          } else if (line.startsWith('+') && !line.startsWith('+++')) {
                            lineClass = 'bg-emerald-500/12 text-emerald-300';
                          } else if (line.startsWith('-') && !line.startsWith('---')) {
                            lineClass = 'bg-rose-500/12 text-rose-300';
                          }
                          return (
                            <div key={lIdx} className={`px-3 whitespace-pre ${lineClass}`}>
                              {line || ' '}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                    {attachedBlockImages && (
                      <ImageCardRow images={attachedBlockImages} onOpenImage={onOpenImage} />
                    )}
                  </div>
                );
              }

              if (block.type === 'code') {
                const isCopied = copiedBlockIndex === idx;
                return (
                  <div key={idx}>
                    <div className="overflow-hidden rounded-xl border border-white/[0.08] bg-[#0e0e13]">
                      <div className="flex items-center justify-between border-b border-white/[0.06] bg-white/[0.02] px-3 py-1.5">
                        <span className="font-mono text-[11px] text-zinc-400">
                          {block.lang || 'code'}
                        </span>
                        <button
                          type="button"
                          onClick={() => void copyBlock(block.content, idx)}
                          className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-zinc-400 hover:bg-white/[0.07] hover:text-zinc-200"
                        >
                          {isCopied ? (
                            <>
                              <Check className="h-3 w-3 text-emerald-400" />
                              <span className="text-emerald-300">Copied</span>
                            </>
                          ) : (
                            <>
                              <Copy className="h-3 w-3" />
                              <span>Copy</span>
                            </>
                          )}
                        </button>
                      </div>
                      <pre className="overflow-x-auto px-3 py-2.5 font-mono text-[12.5px] leading-relaxed whitespace-pre text-zinc-200">
                        {block.content}
                      </pre>
                    </div>
                    {attachedBlockImages && (
                      <ImageCardRow images={attachedBlockImages} onOpenImage={onOpenImage} />
                    )}
                  </div>
                );
              }

              return (
                <div key={idx} className="space-y-1 px-0.5 leading-relaxed text-zinc-300">
                  {block.lines.map((line, lIdx) => {
                    const lineImages = lineImageMap.get(`${idx}:${lIdx}`);
                    return line === '' ? (
                      <div key={lIdx} className="h-2" />
                    ) : (
                      <div key={lIdx}>
                        <p className="break-words [overflow-wrap:anywhere] whitespace-pre-wrap">
                          {line}
                        </p>
                        {lineImages && (
                          <ImageCardRow images={lineImages} onOpenImage={onOpenImage} />
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })}

            {trailingImages.length > 0 && (
              <div className="mt-1 rounded-2xl border border-white/[0.08] bg-[#101014]/90 p-3">
                <div className="mb-2.5 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-200">
                    <ImageIcon className="h-3.5 w-3.5 text-emerald-400" />
                    <span>Generated Images</span>
                  </div>
                  <span className="rounded-md border border-white/[0.08] bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
                    {trailingImages.length}
                  </span>
                </div>
                <div
                  className={`grid gap-2.5 ${
                    trailingImages.length > 1
                      ? 'grid-cols-1 sm:grid-cols-2'
                      : 'max-w-lg grid-cols-1'
                  }`}
                >
                  {trailingImages.map((img) => (
                    <InlineImageCard key={img.id} image={img} onOpen={onOpenImage} />
                  ))}
                </div>
              </div>
            )}

            <div className="h-4 shrink-0" />
          </div>
        )}
      </div>

      {/* Floating Jump to Latest Pill */}
      {showJumpButton && (
        <div className="pointer-events-none absolute right-0 bottom-3 left-0 flex justify-center">
          <button
            type="button"
            onClick={() => scrollToBottom(true)}
            className="surface-glass pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-white/15 px-3.5 py-2 text-xs font-medium text-zinc-100 shadow-lg shadow-black/50 transition-all hover:border-white/25 active:scale-95"
          >
            <ArrowDown className="h-3.5 w-3.5 text-emerald-400" />
            <span>Jump to latest</span>
          </button>
        </div>
      )}
    </div>
  );
}
