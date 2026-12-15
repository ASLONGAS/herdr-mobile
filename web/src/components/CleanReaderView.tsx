import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronRight,
  Copy,
  CornerDownLeft,
  Download,
  ExternalLink,
  Folder,
  Image as ImageIcon,
  Loader2,
  Sparkles,
  Terminal,
  TerminalSquare,
  X,
  XCircle,
} from 'lucide-react';
import type { ChatMessage, ChatToolCall, ChatTranscript, DetectedImage, PaneInfo } from '../types';
import {
  basenamePath,
  formatRelativeTime,
  getAgentMeta,
  getAgentTheme,
  inferAgentBrandFromText,
  type AgentBrand,
} from '../utils/format';
import { formatBytes } from '../utils/images';
import { MarkdownContent } from './MarkdownContent';

export interface ActiveSlashCommand {
  command: string;
  sentAt: number;
  baselineClean: string;
}

interface CleanReaderViewProps {
  clean: string;
  chat?: ChatTranscript | null;
  pane: PaneInfo;
  expectedBrand?: AgentBrand;
  tabLabel?: string;
  fontSize: number;
  updatedAt?: number;
  detectedImages: DetectedImage[];
  activeSlashCommand?: ActiveSlashCommand | null;
  onDismissSlashCommand?: () => void;
  onSendKeys?: (keys: string[]) => Promise<void> | void;
  onOpenImage: (img: DetectedImage) => void;
  onQuickPrompt?: (text: string) => void;
  onSwitchToTerm?: () => void;
}

type Block =
  | { type: 'prompt'; text: string }
  | { type: 'diff'; lines: string[] }
  | { type: 'code'; lang?: string; content: string }
  | { type: 'tool'; marker: string; text: string; tone: 'success' | 'error' | 'accent' | 'neutral' }
  | { type: 'error'; text: string }
  | { type: 'text'; lines: string[] };

// eslint-disable-next-line no-control-regex
const STRAY_ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const PURE_BORDER_RE =
  /^[\s─━═┄┅┈┉╭╮╰╯┌┐└┘├┤┬┴┼╔╗╚╝╠╣╦╩╬│┃║╹╻╸╺╵╷|▀▄█▌▐░▒▓▘▝▙▚▛▜▞▟▔▁\-_=~·•*]+$/;
const BLOCK_ART_CHAR_RE = /[▀▄█▌▐░▒▓▘▝▙▚▛▜▞▟]/;
const COPILOT_TAB_BAR_RE =
  /^Current\s{2,}Sessions(?:\s{2,}Issues|\s{2,}Pull requests|\s{2,}Gists|\b)/i;
const LONG_RULE_RE = /[─━═]{6,}/g;
const PROMPT_RE = /^(?:[❯›>]|PS\s+[^>]+>|\$)\s+(.+)$/;
const TUI_PLACEHOLDER_PROMPT_RE =
  /^[❯›>$]?\s*(?:Type your message|Ask anything[….]+|Ask a question|Send a message|Enter (?:a |your )?(?:message|prompt)|Try\s+"|@path\/to\/file)/i;
const BARE_PROMPT_RE = /^[❯›>$]\s*$/;
const TIPS_HEADER_RE = /^Tips for getting started:?$/i;
const PI_RESOURCE_SECTION_HEADER_RE = /^\[(?:Context|Skills|Skill conflicts|Extensions|Prompts|Themes)\]$/i;
const AI_TUI_CHROME_RE =
  /\bGemini CLI\s+v?\d|OpenAI Codex\s*\(v|\bCopilot\s+v\d|\bClaude Code\s+v\d|^pi\s+v?\d+\.\d+|\bAuthenticated with\s+|\bupdate available\b|\bupdate successful\b|^new version\s+\S+\s+is available\b|^changelog:\s*https?:\/\/|new version will be used|Attempting to automatically update|Installed with npm|See full release notes|Create GEMINI\.md|\/help for more information|Ask coding questions,\s*edit code,?\s*or run commands|Be specific for the best results|\bWelcome back\b|^Getting started\b|\?\s+for shortcuts\b|\bShift\+Tab\b|\bCtrl\+[A-Za-z0-9]|\btab\s+agents\b.*\bctrl\+p\b|\bescape\s+interrupt\b.*\/ commands|Press ctrl\+o to show full startup help|Pi can explain its own features and look up its docs|^Build\s*·\s*.*\bOpenCode\b|^[●•]\s*Tip\s+Run\s+\/connect\b|^(?:fd|ripgrep)\s+not found\.\s*Downloading\.\.\.|^Failed to download (?:fd|ripgrep):|^(?:\$[\d.]+\s*\([^)]*\)\s*)?\d+(?:\.\d+)?%\/\d+[kKmM]?\s*\([^)]*\)|^~\s+\d+\.\d+\.\d+$|\bworkspace\s*\(\/directory\)|\bno sandbox\b|\bauto mode on\b|\bbypass permissions\b|\bcontext left\b|(?:^|\s)\/model(?:\s|$)|^\d+\s+skills?$/i;
const LIVE_ERROR_LINE_RE =
  /^(?:[✖✗✘■●!⚠]\s*)?(?:API\s+)?(?:Error|Fatal|Request failed|Authentication failed|Rate limit exceeded|Permission denied|Unauthorized|Invalid API key)\s*[:\-]\s*\S+/i;
const WIDE_STATUS_FOOTER_RE =
  /\bno sandbox\b|\bworkspace\s*\(\/directory\)|\bbranch\b.*\bsandbox\b|\bsandbox\b.*\bbranch\b/i;
const GEMINI_READY_TITLE_RE = /^[◇✦]\s*Ready\b/i;
const DIFF_HEADER_RE = /^(?:diff --git |@@\s+[-+0-9,\s]+\s+@@|\+\+\+\s|---\s)/;
const TOOL_LINE_RE = /^([●⏺✓✔✗✘▪▸▹◆◇•*⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏])\s+(.+)$/;
const JSONL_ADAPTER_BRANDS = new Set(['claude', 'codex', 'copilot']);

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

function buildAgentLaunchPattern(brand: string): string {
  const escaped = brand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return `(?:claude|codex|copilot|gemini|opencode|cursor|cursor-agent|kimi|qwen|grok|devin|cline|droid|amp|kiro|pi|kilo|hermes|qodercli|letta${
    escaped ? `|${escaped}` : ''
  })`;
}

function isShellBootstrapLine(line: string, brand = ''): boolean {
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
  const agentPat = buildAgentLaunchPattern(brand);
  if (
    new RegExp(
      `^(?:\\([^)]+\\)\\s*)?PS\\s+[^>]*>\\s*(?:(?:&\\s*)?(?:['"]?[^'"]*[/\\\\])?${agentPat}['"]?(?:\\s+.*)?)?$`,
      'i'
    ).test(line)
  ) {
    return true;
  }
  if (
    new RegExp(
      `^\\(base\\)\\s+PS(?:\\s+[^>]*>)?\\s*(?:(?:&\\s*)?(?:['"]?[^'"]*[/\\\\])?${agentPat}['"]?(?:\\s+.*)?)?$`,
      'i'
    ).test(line)
  ) {
    return true;
  }
  return new RegExp(
    `^[❯›>$]\\s*(?:&\\s*)?${agentPat}(?:\\s+(?:--?\\S+|resume|continue))*\\s*$`,
    'i'
  ).test(line);
}

function isStartingUp(raw: string, brand: string, terminalTitle?: string): boolean {
  if (!brand || brand === 'shell') return false;
  if (terminalTitle && GEMINI_READY_TITLE_RE.test(terminalTitle.trim())) {
    return false;
  }
  if (!raw.trim()) return true;

  const sanitized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(STRAY_ANSI_RE, '');
  const lines = sanitized.split('\n');

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (BLOCK_ART_CHAR_RE.test(trimmed)) return false;

    const cleanLine = normalizeTuiLine(rawLine).trim();
    if (!cleanLine || PURE_BORDER_RE.test(cleanLine)) continue;
    if (isShellBootstrapLine(cleanLine, brand)) continue;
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

function parseCleanTranscript(raw: string, isAiAgent = false, brand = ''): Block[] {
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
  let inTipsBlock = false;
  let inPiResourceSection = false;

  while (i < lines.length) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (!trimmed) {
      blankStreak++;
      if (blankStreak > 1) {
        inTipsBlock = false;
      }
      if (inPiResourceSection) {
        inPiResourceSection = false;
      }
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
      inTipsBlock = false;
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
      inTipsBlock = false;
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

    if (BARE_PROMPT_RE.test(cleanTrimmed) || TUI_PLACEHOLDER_PROMPT_RE.test(cleanTrimmed)) {
      inTipsBlock = false;
      i++;
      continue;
    }

    if (isAiAgent) {
      if (isShellBootstrapLine(cleanTrimmed, brand)) {
        inTipsBlock = false;
        i++;
        continue;
      }
      if (TIPS_HEADER_RE.test(cleanTrimmed)) {
        inTipsBlock = true;
        i++;
        continue;
      }
      if (inTipsBlock) {
        if (/^[1-5]\.\s+/.test(cleanTrimmed)) {
          i++;
          continue;
        }
        inTipsBlock = false;
      }
      if (PI_RESOURCE_SECTION_HEADER_RE.test(cleanTrimmed)) {
        inPiResourceSection = true;
        i++;
        continue;
      }
      if (inPiResourceSection) {
        i++;
        continue;
      }
      if (AI_TUI_CHROME_RE.test(cleanTrimmed) || WIDE_STATUS_FOOTER_RE.test(cleanTrimmed)) {
        i++;
        continue;
      }
    }

    const promptMatch = cleanTrimmed.match(PROMPT_RE);
    if (promptMatch) {
      blocks.push({ type: 'prompt', text: promptMatch[1] });
      i++;
      continue;
    }

    if (isAiAgent && LIVE_ERROR_LINE_RE.test(cleanTrimmed)) {
      blocks.push({ type: 'error', text: cleanTrimmed });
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

function extractLiveTerminalErrors(raw: string): string[] {
  if (!raw) return [];
  const sanitized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(STRAY_ANSI_RE, '');
  const lines = sanitized.split('\n');
  const tailLines = lines.slice(-28);
  const found: string[] = [];
  const seen = new Set<string>();

  for (const rawLine of tailLines) {
    const cleaned = normalizeTuiLine(rawLine).trim();
    if (!cleaned || PURE_BORDER_RE.test(cleaned)) continue;
    if (AI_TUI_CHROME_RE.test(cleaned)) continue;
    if (!LIVE_ERROR_LINE_RE.test(cleaned)) continue;
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      found.push(cleaned);
    }
  }

  return found.slice(-3);
}

function ErrorAlertCard({
  text,
  model,
  label = 'Error',
}: {
  text: string;
  model?: string;
  label?: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard unavailable
    }
  };

  return (
    <div className="rounded-2xl border border-rose-500/35 bg-rose-500/[0.09] px-3.5 py-3 text-rose-100 shadow-sm">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
          <span className="text-[11.5px] font-semibold tracking-wide text-rose-300 uppercase">
            {label}
          </span>
          {model && (
            <span className="truncate rounded-md border border-rose-400/20 bg-rose-500/15 px-1.5 py-0.5 font-mono text-[10px] text-rose-200/80">
              {model}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => void handleCopy()}
          aria-label="Copy error"
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-lg border border-rose-400/20 bg-black/25 px-2 text-[10.5px] font-medium text-rose-200 transition-colors hover:bg-black/40"
        >
          {copied ? <Check className="h-3 w-3 text-emerald-300" /> : <Copy className="h-3 w-3" />}
          <span>{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>
      <p className="text-[13.5px] leading-relaxed whitespace-pre-wrap text-rose-100/95 break-words [overflow-wrap:anywhere]">
        {text}
      </p>
    </div>
  );
}

type InteractivePanelItem =
  | { kind: 'header'; text: string }
  | { kind: 'subtitle'; text: string }
  | {
      kind: 'option';
      optionIndex: number;
      label: string;
      description?: string;
      isSelected: boolean;
      isCurrent: boolean;
      raw: string;
    }
  | { kind: 'scroll'; direction: 'up' | 'down'; label?: string; extraCount?: number }
  | { kind: 'effort'; text: string }
  | { kind: 'hint'; text: string }
  | { kind: 'text'; text: string };

interface InteractivePanelData {
  title: string;
  lines: string[];
  items: InteractivePanelItem[];
  optionCount: number;
  selectedOptionIndex: number;
  isInteractive: boolean;
  supportsSessionOnlyKey: boolean;
  waiting: boolean;
  isAutoDetected: boolean;
  signature: string;
}

const INTERACTIVE_HEADER_RE =
  /^(?:Select|Choose|Pick|Switch)\s+(?:a\s+)?(?:model|models|reasoning|effort|provider|theme|session|permission|permissions|approval|approvals|agent|auth)\b|^Select\s+Model\s+and\s+Effort\b|^Model\s+Selection\b|^Help$|^Keyboard\s+shortcuts\b|^Hotkeys\b|^Session\s+(?:cost|status|usage)\b|^Context\s+Usage\b|^MCP\s+servers?\b|^Settings\b|^Permissions\b|^Connect\s+a?\s*provider\b/i;

const INTERACTIVE_HINT_RE =
  /\benter\s+(?:to\s+)?(?:select|confirm|set\s+as\s+default)\b|\besc\s+(?:to\s+)?(?:back|cancel|exit|close)\b|\besc\/enter\b|\b↑\/↓\b|\buse\s+arrow\s+keys\b|\bpress\s+esc\b|\bpress\s+ctrl\+p\s+to\s+see\s+all\s+available\s+actions\b|\bnavigate\s*·\s*enter\b|\bs\s+to\s+use\s+this\s+session\s+only\b/i;

const EFFORT_SLIDER_RE =
  /(?:^[◐◑◒◓◉○●▌▍▎▏]\s+.*effort\b|←\s*[\/·]?\s*→|\bto\s+adjust\b.*\beffort\b|\beffort\b.*←\s*[\/·]?\s*→|[▌▍▎▏]{2,})/i;

const MORE_ITEMS_SCROLL_RE = /^(?:…|\.{3})\s*\+(\d+)\s+(\w+)/i;

const INTERACTIVE_MENU_SIGNAL_RE =
  /^(?:→|❯|›|▸|►|●)\s+(?:\d+\.\s+\S+|\S+(?:.*(?:✓|✔|\(current\)|\(default\)|\(recommended\))|\s+\[[^\]]+\]))|^Model Name:\s*\S+|^(?:Select|Choose|Pick|Switch)\s+(?:a\s+)?(?:model|models|reasoning|effort|provider|theme|session|permission|approval)\b|\benter\s+(?:to\s+)?(?:select|confirm|set\s+as\s+default)\b|\besc\/enter\b|\b↑\/↓\s+to\s+(?:navigate|select|move)\b|\bpress\s+esc\s+to\s+cancel\b|\bpress\s+ctrl\+p\s+to\s+see\s+all\s+available\s+actions\b/i;

const TERMINAL_STATUS_FOOTER_RE =
  /^(?:\$[\d.]+\s*\([^)]*\)\s*)?\d+(?:\.\d+)?%\/\d+[kKmM]?\s*\([^)]*\)|^~\s+\d+\.\d+\.\d+$|^~$|\bbypass permissions on\b|\bshift\+tab to cycle\b|\|\s*Context\s+\d+[kKmM]?\s*\(\d+%\)|^\[OMC#|\bctx:\[|\bpayload est\s*~|\bconsider \/compact\b|^branch:\S|\bInteractive\s*·\s*Manual Approval\b|\bctrl\+t show reasoning\b|\bSession:\s*[\d.]+\s*AIC\b|\bnew task\?\s*\/clear\b|\btab\s+agents\b.*\bctrl\+p\b|\bno sandbox\b|\bworkspace\s*\(\/directory\)|^\d+\s+tasks?\s*\(\d+\s+done|Scroll wheel is sending arrow keys/i;

const HORIZONTAL_DIVIDER_RE = /^[\s─━═┄┅┈┉╭╮╰╯┌┐└┘╔╗╚╝▔▁]{8,}/;
const MENU_CURSOR_LINE_RE = /^(?:❯|›|→|▸|►|●)\s+(.+)$/;
const INLINE_SCROLL_NUMBERED_RE = /^([↑↓])\s+(\d+\.\s+\S.*)$/;
const NUMBERED_OPTION_RE = /^(?:[↑↓]\s+)?\d+\.\s+\S+/;
const COMMAND_ECHO_PREFIX_RE = /^(?:❯|›|>|\$)\s*\/[a-zA-Z0-9_.:-]+/;

function stripTrailingStatusChrome(rawLines: string[], brand: string): string[] {
  let end = rawLines.length - 1;
  while (end >= 0) {
    const trimmed = rawLines[end].trim();
    if (
      !trimmed ||
      PURE_BORDER_RE.test(trimmed) ||
      BARE_PROMPT_RE.test(trimmed) ||
      TERMINAL_STATUS_FOOTER_RE.test(trimmed) ||
      TUI_PLACEHOLDER_PROMPT_RE.test(trimmed) ||
      isShellBootstrapLine(trimmed, brand)
    ) {
      end--;
      continue;
    }
    break;
  }
  return rawLines.slice(0, end + 1);
}

function cleanPanelContentLines(slice: string[], brand: string): string[] {
  const out: string[] = [];
  for (const rawLine of slice) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (PURE_BORDER_RE.test(trimmed) || COPILOT_TAB_BAR_RE.test(trimmed)) continue;
    if (isShellBootstrapLine(trimmed, brand)) continue;
    if (TERMINAL_STATUS_FOOTER_RE.test(trimmed)) continue;
    if (TUI_PLACEHOLDER_PROMPT_RE.test(trimmed)) continue;
    if (BARE_PROMPT_RE.test(trimmed)) continue;
    // Preserve standalone scroll arrows ↑ / ↓ as scroll indicators
    if (trimmed === '↑' || trimmed === '↓') {
      out.push(trimmed);
      continue;
    }
    const unwrapped = rawLine
      .replace(/^\s*[│┃║]\s?/, '')
      .replace(/\s?[│┃║]\s*$/, '')
      .trim();
    if (!unwrapped || PURE_BORDER_RE.test(unwrapped) || TERMINAL_STATUS_FOOTER_RE.test(unwrapped)) {
      continue;
    }
    out.push(unwrapped);
  }
  return out;
}

function splitOptionLabelAndDesc(body: string): { label: string; description?: string } {
  // Collapse TUI column-alignment spaces right after item numbers (e.g. "1.  Default" -> "1. Default")
  const normalized = body.trim().replace(/^(\d+\.)\s+/, '$1 ');
  const wideSplit = normalized.match(/^(.+?)\s{2,}(.+)$/);
  if (wideSplit) {
    return {
      label: wideSplit[1].trim(),
      description: wideSplit[2].replace(/\s{2,}/g, ' ').trim(),
    };
  }
  return { label: normalized };
}

function parseInteractiveMenuItems(lines: string[]): {
  items: InteractivePanelItem[];
  optionCount: number;
  selectedOptionIndex: number;
  isInteractive: boolean;
  supportsSessionOnlyKey: boolean;
} {
  if (lines.length === 0) {
    return {
      items: [],
      optionCount: 0,
      selectedOptionIndex: -1,
      isInteractive: false,
      supportsSessionOnlyKey: false,
    };
  }

  const cursorLineIndices = new Set<number>();
  const numberedLineIndices = new Set<number>();
  let hasHint = false;
  let hasHeader = false;
  let hasStandaloneScrollDown = false;
  let hasInlineScrollDown = false;
  let hasMoreModelsLine = false;
  let supportsSessionOnlyKey = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (/\bs\s+to\s+use\s+this\s+session\s+only\b/i.test(line)) {
      supportsSessionOnlyKey = true;
    }
    if (line === '↓') {
      hasStandaloneScrollDown = true;
      continue;
    }
    if (MORE_ITEMS_SCROLL_RE.test(line)) {
      hasMoreModelsLine = true;
      continue;
    }
    if (EFFORT_SLIDER_RE.test(line)) {
      hasHint = true;
      continue;
    }
    if (INTERACTIVE_HINT_RE.test(line)) {
      hasHint = true;
      continue;
    }
    if (i <= 2 && INTERACTIVE_HEADER_RE.test(line)) {
      hasHeader = true;
      continue;
    }
    if (COMMAND_ECHO_PREFIX_RE.test(line)) continue;
    if (MENU_CURSOR_LINE_RE.test(line)) {
      cursorLineIndices.add(i);
    } else if (NUMBERED_OPTION_RE.test(line)) {
      numberedLineIndices.add(i);
      const scrollMatch = line.match(INLINE_SCROLL_NUMBERED_RE);
      if (scrollMatch?.[1] === '↓') {
        hasInlineScrollDown = true;
      }
    }
  }

  const isMetaOrChrome = (line: string): boolean =>
    line === '↑' ||
    line === '↓' ||
    MORE_ITEMS_SCROLL_RE.test(line) ||
    EFFORT_SLIDER_RE.test(line) ||
    INTERACTIVE_HEADER_RE.test(line) ||
    INTERACTIVE_HINT_RE.test(line) ||
    COMMAND_ECHO_PREFIX_RE.test(line) ||
    /^(?:Model Name|Provider|Context|Cost|Pricing|Switch between|Applies to|Use arrow|Press|Tip:|Note:|Search:|Filter:|Type to filter|Current model:|Showing \d+|Effort:|Thinking effort)/i.test(
      line
    ) ||
    /^[⎿└├]/.test(line);

  // Mark unnumbered option lines:
  //  - If numbered options (e.g. 1..9 or 2..11) exist, unnumbered lines AFTER the last numbered
  //    option are real selectable options until a meta/hint/effort/more-models line appears.
  //  - If no numbered options exist (e.g. Pi / OpenCode / Copilot), expand adjacent siblings around cursor rows.
  const optionLineIndices = new Set<number>([...cursorLineIndices, ...numberedLineIndices]);
  const wrappedDescLineIndices = new Set<number>();

  if (numberedLineIndices.size > 0) {
    const sortedNum = Array.from(numberedLineIndices).sort((a, b) => a - b);
    const firstNum = sortedNum[0];
    const lastNum = sortedNum[sortedNum.length - 1];

    // Lines between numbered rows (e.g. wrapped description under "2. Sonnet") attach to the previous option
    for (let i = firstNum + 1; i < lastNum; i++) {
      if (optionLineIndices.has(i)) continue;
      if (!isMetaOrChrome(lines[i].trim())) {
        wrappedDescLineIndices.add(i);
      }
    }

    // Unnumbered options after the last numbered item remain selectable until hitting footer/effort/hint chrome
    for (let i = lastNum + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (isMetaOrChrome(trimmed)) {
        break;
      }
      optionLineIndices.add(i);
    }
  } else if (cursorLineIndices.size > 0) {
    let changed = true;
    while (changed) {
      changed = false;
      for (let i = 0; i < lines.length; i++) {
        if (optionLineIndices.has(i)) continue;
        if (isMetaOrChrome(lines[i].trim())) continue;
        if (optionLineIndices.has(i - 1) || optionLineIndices.has(i + 1)) {
          optionLineIndices.add(i);
          changed = true;
        }
      }
    }
  }

  const items: InteractivePanelItem[] = [];
  let optionCount = 0;
  let selectedOptionIndex = -1;
  let emittedTopScrollUp = false;
  let firstOptionEmitted = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (wrappedDescLineIndices.has(i)) {
      const prev = items[items.length - 1];
      if (prev && prev.kind === 'option') {
        const extra = line.replace(/\s{2,}/g, ' ');
        prev.description = prev.description ? `${prev.description} ${extra}` : extra;
        continue;
      }
    }
    if (line === '↑') {
      // Peek ahead at the first numbered option to compute exact hidden items above (prevents wrap-around!)
      let hiddenAbove: number | undefined;
      for (let j = i + 1; j < Math.min(lines.length, i + 4); j++) {
        const m = lines[j].trim().match(/^(?:(?:❯|›|→|▸|►|●|↑)\s+)?(\d+)\.\s+/);
        if (m) {
          const n = Number.parseInt(m[1], 10);
          if (n > 1) hiddenAbove = n - 1;
          break;
        }
      }
      emittedTopScrollUp = true;
      items.push({
        kind: 'scroll',
        direction: 'up',
        label: hiddenAbove
          ? `Scroll up (${hiddenAbove} more above)`
          : 'More options above',
        extraCount: hiddenAbove,
      });
      continue;
    }
    if (line === '↓') {
      items.push({ kind: 'scroll', direction: 'down', label: 'More options below', extraCount: 1 });
      continue;
    }
    const moreMatch = line.match(MORE_ITEMS_SCROLL_RE);
    if (moreMatch) {
      const count = Number.parseInt(moreMatch[1], 10) || 1;
      const noun = moreMatch[2] || 'more';
      items.push({
        kind: 'scroll',
        direction: 'down',
        label: `Show +${count} more ${noun}`,
        extraCount: count,
      });
      continue;
    }
    if (i <= 2 && INTERACTIVE_HEADER_RE.test(line)) {
      items.push({ kind: 'header', text: line.replace(/\s{2,}/g, ' · ') });
      continue;
    }
    if (EFFORT_SLIDER_RE.test(line)) {
      items.push({ kind: 'effort', text: line.replace(/\s{2,}/g, ' ') });
      continue;
    }
    if (INTERACTIVE_HINT_RE.test(line) || /^Model Name:\s*/i.test(line)) {
      items.push({ kind: 'hint', text: line.replace(/\s{2,}/g, ' · ') });
      continue;
    }
    if (optionLineIndices.has(i)) {
      const isSelected = cursorLineIndices.has(i);
      const inlineScroll = !isSelected ? line.match(INLINE_SCROLL_NUMBERED_RE) : null;
      const body = isSelected
        ? line.replace(/^(?:❯|›|→|▸|►|●)\s+/, '')
        : inlineScroll
          ? inlineScroll[2]
          : line;

      // Detect exact item number (e.g. "2." or "4.") so we ALWAYS show Scroll Up whenever items 1..(N-1)
      // are hidden above — even when "❯" replaced the inline "↑" glyph on the top visible row!
      const numMatch = body.match(/^(\d+)\.\s+/);
      const itemNum = numMatch ? Number.parseInt(numMatch[1], 10) : null;
      if (!firstOptionEmitted && !emittedTopScrollUp) {
        if (itemNum !== null && itemNum > 1) {
          const hiddenAbove = itemNum - 1;
          emittedTopScrollUp = true;
          items.push({
            kind: 'scroll',
            direction: 'up',
            label: `Scroll up (${hiddenAbove} more above)`,
            extraCount: hiddenAbove,
          });
        } else if (inlineScroll?.[1] === '↑') {
          emittedTopScrollUp = true;
          items.push({
            kind: 'scroll',
            direction: 'up',
            label: 'Scroll up for earlier options',
            extraCount: 1,
          });
        }
      }
      firstOptionEmitted = true;

      const isCurrent = /(?:✓|✔|\(current\)|\(active\))/i.test(body);
      const { label, description } = splitOptionLabelAndDesc(body);
      const optIdx = optionCount++;
      if (isSelected) {
        selectedOptionIndex = optIdx;
      }
      items.push({
        kind: 'option',
        optionIndex: optIdx,
        label,
        description,
        isSelected,
        isCurrent,
        raw: line,
      });
      // If Claude prefixed the last visible row with "↓ 10. ..." without a separate "… +N models" line, add Scroll Down button
      if (inlineScroll?.[1] === '↓' && !hasMoreModelsLine && !hasStandaloneScrollDown && hasInlineScrollDown) {
        items.push({
          kind: 'scroll',
          direction: 'down',
          label: 'Scroll down for more options',
          extraCount: 1,
        });
      }
      continue;
    }
    if (
      items.length > 0 &&
      items[items.length - 1].kind === 'header' &&
      !COMMAND_ECHO_PREFIX_RE.test(line) &&
      !/^[⎿└]/.test(line)
    ) {
      items.push({ kind: 'subtitle', text: line.replace(/\s{2,}/g, ' ') });
      continue;
    }
    items.push({ kind: 'text', text: line.replace(/\s{3,}/g, '  ') });
  }

  const isInteractive = optionCount > 0 || (hasHint && (hasHeader || cursorLineIndices.size > 0));
  return { items, optionCount, selectedOptionIndex, isInteractive, supportsSessionOnlyKey };
}

function sliceActivePanelFromRaw(
  rawText: string,
  brand: string,
  activeSlashCommand?: ActiveSlashCommand | null
): string[] {
  const sanitized = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(STRAY_ANSI_RE, '');
  const trimmedLines = stripTrailingStatusChrome(sanitized.split('\n'), brand);
  if (trimmedLines.length === 0) return [];

  const windowStart = Math.max(0, trimmedLines.length - 65);
  const windowLines = trimmedLines.slice(windowStart);

  // Rule 1: Explicit interactive dialog header (e.g. "Select Model and Effort", "Select model", "Help")
  for (let i = windowLines.length - 1; i >= 0; i--) {
    const t = windowLines[i].replace(/^\s*[│┃║]\s?/, '').replace(/\s?[│┃║]\s*$/, '').trim();
    if (INTERACTIVE_HEADER_RE.test(t)) {
      const cleaned = cleanPanelContentLines(windowLines.slice(i), brand);
      if (cleaned.length > 0) return cleaned;
    }
  }

  // Rule 2: Horizontal rule divider separating the bottom interactive dialog from scrollback
  const hasSignalInWindow = windowLines.some((l) => INTERACTIVE_MENU_SIGNAL_RE.test(l.trim()));
  if (hasSignalInWindow || activeSlashCommand) {
    for (let i = windowLines.length - 1; i >= 0; i--) {
      if (!HORIZONTAL_DIVIDER_RE.test(windowLines[i])) continue;
      const below = cleanPanelContentLines(windowLines.slice(i + 1), brand);
      if (below.length > 0 && (activeSlashCommand || below.some((l) => INTERACTIVE_MENU_SIGNAL_RE.test(l)))) {
        return below;
      }
    }
  }

  // Rule 3: Explicit echoed slash command (e.g. "❯ /model" + "⎿ Kept model as ...")
  if (activeSlashCommand) {
    const escapedCmd = activeSlashCommand.command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const echoRe = new RegExp(`^(?:❯|›|>|\\$)\\s*${escapedCmd}(?:\\s|$)`, 'i');
    for (let i = windowLines.length - 1; i >= 0; i--) {
      if (echoRe.test(windowLines[i].trim())) {
        const cleaned = cleanPanelContentLines(windowLines.slice(i), brand);
        if (cleaned.length > 0) return cleaned;
      }
    }

    // Rule 4: Scroll-aware anchor diff against baselineClean (finds exact scroll offset!)
    const currentClean = cleanPanelContentLines(trimmedLines, brand);
    const baseClean = cleanPanelContentLines(
      stripTrailingStatusChrome(
        activeSlashCommand.baselineClean
          .replace(/\r\n/g, '\n')
          .replace(/\r/g, '\n')
          .replace(STRAY_ANSI_RE, '')
          .split('\n'),
        brand
      ),
      brand
    );
    if (baseClean.length > 0 && currentClean.length > 0) {
      for (let bIdx = baseClean.length - 1; bIdx >= Math.max(0, baseClean.length - 6); bIdx--) {
        const anchor = baseClean[bIdx];
        const matchIdx = currentClean.lastIndexOf(anchor);
        if (matchIdx !== -1 && matchIdx < currentClean.length - 1) {
          return currentClean.slice(matchIdx + 1).slice(-28);
        }
      }
    }
    return currentClean.slice(-18);
  }

  // Auto-detect fallback when no header or divider existed
  const cleanedWindow = cleanPanelContentLines(windowLines, brand);
  const firstSignal = cleanedWindow.findIndex((l) => INTERACTIVE_MENU_SIGNAL_RE.test(l));
  if (firstSignal === -1) return [];
  return cleanedWindow.slice(Math.max(0, firstSignal - 2)).slice(-24);
}

function extractInteractiveCommandPanel(
  clean: string,
  brand: string,
  activeSlashCommand?: ActiveSlashCommand | null
): InteractivePanelData | null {
  if (activeSlashCommand) {
    const unchanged = clean.trim() === activeSlashCommand.baselineClean.trim();
    if (unchanged) {
      return {
        title: activeSlashCommand.command,
        lines: [],
        items: [],
        optionCount: 0,
        selectedOptionIndex: -1,
        isInteractive: true,
        supportsSessionOnlyKey: false,
        waiting: true,
        isAutoDetected: false,
        signature: `wait:${activeSlashCommand.command}:${activeSlashCommand.sentAt}`,
      };
    }

    const lines = sliceActivePanelFromRaw(clean, brand, activeSlashCommand);
    if (lines.length === 0) return null;
    const { items, optionCount, selectedOptionIndex, isInteractive, supportsSessionOnlyKey } =
      parseInteractiveMenuItems(lines);
    return {
      title: activeSlashCommand.command,
      lines,
      items,
      optionCount,
      selectedOptionIndex,
      isInteractive,
      supportsSessionOnlyKey,
      waiting: false,
      isAutoDetected: false,
      signature: lines.join('\n'),
    };
  }

  // Auto-detect active interactive TUI menus/dialogs even after reload or desktop invocation
  const lines = sliceActivePanelFromRaw(clean, brand, null);
  if (lines.length === 0) return null;
  const { items, optionCount, selectedOptionIndex, isInteractive, supportsSessionOnlyKey } =
    parseInteractiveMenuItems(lines);
  if (!isInteractive) return null;

  const inferredTitle = lines.some((l) => /\bmodel\b/i.test(l))
    ? '/model'
    : lines.some((l) => /\bhelp\b/i.test(l))
      ? '/help'
      : 'Interactive Menu';

  return {
    title: inferredTitle,
    lines,
    items,
    optionCount,
    selectedOptionIndex,
    isInteractive,
    supportsSessionOnlyKey,
    waiting: false,
    isAutoDetected: true,
    signature: lines.join('\n'),
  };
}

function InteractiveCommandCard({
  panel,
  onSendKeys,
  onDismiss,
  onSwitchToTerm,
}: {
  panel: InteractivePanelData;
  onSendKeys?: (keys: string[]) => Promise<void> | void;
  onDismiss: () => void;
  onSwitchToTerm?: () => void;
}) {
  const [sending, setSending] = useState(false);

  const sendKeySequence = async (keys: string[], dismissAfter = false) => {
    if (!onSendKeys || keys.length === 0 || sending) return;
    setSending(true);
    try {
      await onSendKeys(keys);
      if (dismissAfter) {
        onDismiss();
      }
    } finally {
      window.setTimeout(() => setSending(false), 140);
    }
  };

  const handleOptionTap = (optionIndex: number, isSelected: boolean) => {
    if (!onSendKeys || sending) return;
    // Tapping the already-highlighted option confirms it with Enter!
    if (isSelected) {
      void sendKeySequence(['Enter']);
      return;
    }
    if (panel.selectedOptionIndex >= 0) {
      const delta = optionIndex - panel.selectedOptionIndex;
      if (delta !== 0) {
        const key = delta > 0 ? 'Down' : 'Up';
        const steps = Math.min(50, Math.abs(delta));
        void sendKeySequence(Array.from({ length: steps }, () => key));
        return;
      }
    }
    void sendKeySequence(['Enter']);
  };

  const handleScrollPage = (direction: 'up' | 'down', extraCount?: number) => {
    if (!onSendKeys || sending) return;
    // Jump cursor past the visible viewport edge without overshooting past item #1 or the last item
    // (Claude Code /model wraps around from last -> 1 and 1 -> last if we overshoot!)
    const overshoot = extraCount !== undefined ? Math.max(1, Math.min(3, extraCount)) : 1;
    if (direction === 'down') {
      const toBottomEdge =
        panel.selectedOptionIndex >= 0 && panel.optionCount > 0
          ? Math.max(0, panel.optionCount - 1 - panel.selectedOptionIndex)
          : 0;
      const steps = Math.min(50, Math.max(1, toBottomEdge + overshoot));
      void sendKeySequence(Array.from({ length: steps }, () => 'Down'));
    } else {
      const toTopEdge = panel.selectedOptionIndex >= 0 ? panel.selectedOptionIndex : 0;
      const steps = Math.min(50, Math.max(1, toTopEdge + overshoot));
      void sendKeySequence(Array.from({ length: steps }, () => 'Up'));
    }
  };

  const handleCloseButton = () => {
    if (panel.isInteractive && !panel.waiting && onSendKeys) {
      void sendKeySequence(['Escape'], true);
      return;
    }
    onDismiss();
  };

  return (
    <div
      data-testid="interactive-command-panel"
      className="rounded-2xl border border-emerald-500/30 bg-[#101218] shadow-lg shadow-black/40"
    >
      <div className="flex items-center justify-between gap-2 rounded-t-2xl border-b border-white/[0.08] bg-emerald-500/[0.07] px-3.5 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Terminal className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
          <span className="truncate font-mono text-[12px] font-semibold text-emerald-200">
            {panel.title}
          </span>
          {panel.isInteractive ? (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-emerald-400/25 bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
              Interactive
            </span>
          ) : (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-white/10 bg-white/[0.05] px-1.5 py-0.5 text-[10px] font-medium text-zinc-300">
              Output
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {onSwitchToTerm && (
            <button
              type="button"
              onClick={onSwitchToTerm}
              className="rounded-lg border border-white/10 bg-white/[0.05] px-2 py-1 text-[10.5px] font-medium text-zinc-300 transition-colors hover:bg-white/10 hover:text-white"
            >
              Term
            </button>
          )}
          <button
            type="button"
            onClick={handleCloseButton}
            aria-label="Dismiss command output"
            className="flex h-6 w-6 items-center justify-center rounded-lg text-zinc-400 transition-colors hover:bg-white/10 hover:text-zinc-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {panel.waiting ? (
        <div className="flex items-center gap-2 px-3.5 py-3 text-xs text-zinc-400">
          <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400" />
          <span>Waiting for {panel.title} output…</span>
        </div>
      ) : (
        <div data-testid="interactive-panel-list" className="space-y-1 px-3 py-2.5">
          {panel.items.map((item, i) => {
            if (item.kind === 'header') {
              return (
                <div
                  key={i}
                  className="px-1 pt-0.5 pb-0.5 text-[13.5px] font-semibold text-zinc-100"
                >
                  {item.text}
                </div>
              );
            }
            if (item.kind === 'subtitle') {
              return (
                <p key={i} className="px-1 pb-1 text-[11.5px] leading-snug text-zinc-400">
                  {item.text}
                </p>
              );
            }
            if (item.kind === 'scroll') {
              const isUp = item.direction === 'up';
              return (
                <button
                  key={i}
                  type="button"
                  data-testid={isUp ? 'interactive-scroll-up' : 'interactive-scroll-down'}
                  disabled={sending || !onSendKeys}
                  onClick={() => handleScrollPage(item.direction, item.extraCount)}
                  className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.07] py-1.5 text-[11.5px] font-medium text-emerald-200 transition-colors hover:border-emerald-400/40 hover:bg-emerald-500/[0.13] active:scale-[0.99] disabled:opacity-50"
                >
                  {isUp ? <ArrowUp className="h-3.5 w-3.5" /> : <ArrowDown className="h-3.5 w-3.5" />}
                  <span>
                    {item.label || (isUp ? 'More options above' : 'More options below')}
                  </span>
                </button>
              );
            }
            if (item.kind === 'effort') {
              return (
                <div
                  key={i}
                  className="mt-1 flex items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-white/[0.03] px-3 py-1.5"
                >
                  <span className="min-w-0 flex-1 truncate text-[11.5px] font-medium text-zinc-300">
                    {item.text.replace(/\s*←\s*[\/·]?\s*→.*$/i, '').trim()}
                  </span>
                  {onSendKeys && (
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        disabled={sending}
                        onClick={() => void sendKeySequence(['Left'])}
                        aria-label="Decrease effort"
                        className="flex h-7 w-8 items-center justify-center rounded-lg border border-white/12 bg-[#171820] font-mono text-xs text-zinc-200 hover:border-white/25 hover:bg-[#1f202a] active:scale-95 disabled:opacity-50"
                      >
                        ←
                      </button>
                      <button
                        type="button"
                        disabled={sending}
                        onClick={() => void sendKeySequence(['Right'])}
                        aria-label="Increase effort"
                        className="flex h-7 w-8 items-center justify-center rounded-lg border border-white/12 bg-[#171820] font-mono text-xs text-zinc-200 hover:border-white/25 hover:bg-[#1f202a] active:scale-95 disabled:opacity-50"
                      >
                        →
                      </button>
                    </div>
                  )}
                </div>
              );
            }
            if (item.kind === 'option') {
              return (
                <button
                  key={i}
                  type="button"
                  data-testid="interactive-menu-option"
                  data-selected={item.isSelected ? 'true' : 'false'}
                  disabled={sending || !onSendKeys}
                  onClick={() => handleOptionTap(item.optionIndex, item.isSelected)}
                  className={`flex w-full items-start gap-2.5 rounded-xl border px-3 py-2 text-left transition-all active:scale-[0.99] disabled:opacity-60 ${
                    item.isSelected
                      ? 'border-emerald-400/45 bg-emerald-500/[0.14] text-emerald-50 shadow-sm'
                      : 'border-white/[0.06] bg-white/[0.02] text-zinc-200 hover:border-white/15 hover:bg-white/[0.06]'
                  }`}
                >
                  <span
                    className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[11px] font-bold ${
                      item.isSelected
                        ? 'bg-emerald-400 text-zinc-950'
                        : 'border border-white/15 text-zinc-500'
                    }`}
                  >
                    {item.isSelected ? '›' : ''}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[13px] font-semibold leading-snug break-words [overflow-wrap:anywhere]">
                        {item.label}
                      </span>
                      {item.isCurrent && (
                        <span className="rounded-md border border-emerald-400/30 bg-emerald-500/15 px-1.5 py-0.5 text-[9.5px] font-semibold text-emerald-300">
                          current
                        </span>
                      )}
                      {item.isSelected && (
                        <span className="ml-auto text-[10px] font-medium text-emerald-300/90">
                          Tap to select
                        </span>
                      )}
                    </div>
                    {item.description && (
                      <p
                        className={`mt-0.5 text-[11.5px] leading-snug break-words [overflow-wrap:anywhere] ${
                          item.isSelected ? 'text-emerald-100/80' : 'text-zinc-400'
                        }`}
                      >
                        {item.description}
                      </p>
                    )}
                  </div>
                </button>
              );
            }
            if (item.kind === 'hint') {
              return (
                <div
                  key={i}
                  className="px-1 pt-1 text-[11px] leading-snug text-zinc-500 break-words [overflow-wrap:anywhere]"
                >
                  {item.text}
                </div>
              );
            }
            return (
              <div
                key={i}
                className="rounded-lg bg-white/[0.02] px-2 py-1 font-mono text-[12px] leading-relaxed text-zinc-200 whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
              >
                {item.text}
              </div>
            );
          })}
        </div>
      )}

      {onSendKeys && panel.isInteractive && (
        <div className="sticky bottom-0 z-10 flex items-center gap-1.5 overflow-x-auto rounded-b-2xl border-t border-white/[0.08] bg-[#0e1016]/95 px-3 py-2 backdrop-blur-md">
          <button
            type="button"
            disabled={sending}
            onClick={() => void sendKeySequence(['Up'])}
            aria-label="Move selection up"
            className="inline-flex h-8 min-w-[40px] shrink-0 items-center justify-center rounded-xl border border-white/12 bg-[#171820] px-2.5 text-zinc-100 transition-all hover:border-white/25 hover:bg-[#1f202a] active:scale-95 disabled:opacity-50"
          >
            <ArrowUp className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={sending}
            onClick={() => void sendKeySequence(['Down'])}
            aria-label="Move selection down"
            className="inline-flex h-8 min-w-[40px] shrink-0 items-center justify-center rounded-xl border border-white/12 bg-[#171820] px-2.5 text-zinc-100 transition-all hover:border-white/25 hover:bg-[#1f202a] active:scale-95 disabled:opacity-50"
          >
            <ArrowDown className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={sending}
            onClick={() => void sendKeySequence(['Enter'])}
            className="inline-flex h-8 shrink-0 items-center justify-center gap-1 rounded-xl bg-emerald-500 px-3 text-xs font-semibold text-zinc-950 transition-all hover:bg-emerald-400 active:scale-95 disabled:opacity-50"
          >
            <CornerDownLeft className="h-3.5 w-3.5 stroke-[2.5]" />
            <span>Select</span>
          </button>
          {panel.supportsSessionOnlyKey && (
            <button
              type="button"
              disabled={sending}
              onClick={() => void sendKeySequence(['s'])}
              title="Apply to this session only (s)"
              className="inline-flex h-8 shrink-0 items-center justify-center rounded-xl border border-emerald-400/30 bg-emerald-500/12 px-2.5 text-xs font-medium text-emerald-200 transition-all hover:bg-emerald-500/20 active:scale-95 disabled:opacity-50"
            >
              This session
            </button>
          )}
          <button
            type="button"
            disabled={sending}
            onClick={() => void sendKeySequence(['Tab'])}
            className="inline-flex h-8 shrink-0 items-center justify-center rounded-xl border border-white/12 bg-[#171820] px-2.5 font-mono text-xs font-medium text-zinc-200 transition-all hover:border-white/25 hover:bg-[#1f202a] active:scale-95 disabled:opacity-50"
          >
            Tab
          </button>
          <button
            type="button"
            disabled={sending}
            onClick={() => void sendKeySequence(['Escape'], true)}
            className="ml-auto inline-flex h-8 shrink-0 items-center justify-center rounded-xl border border-rose-500/30 bg-rose-500/12 px-2.5 font-mono text-xs font-medium text-rose-200 transition-all hover:bg-rose-500/20 active:scale-95 disabled:opacity-50"
          >
            Esc
          </button>
        </div>
      )}
    </div>
  );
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
  expectedBrand,
  tabLabel,
  fontSize,
  detectedImages,
  activeSlashCommand,
  onDismissSlashCommand,
  onSendKeys,
  onOpenImage,
  onQuickPrompt,
  onSwitchToTerm,
}: CleanReaderViewProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(true);
  const [showJumpButton, setShowJumpButton] = useState(false);
  const [copiedBlockIndex, setCopiedBlockIndex] = useState<number | null>(null);
  const [dismissedAutoSig, setDismissedAutoSig] = useState<string | null>(null);

  const agentMeta = getAgentMeta(pane, tabLabel ? { label: tabLabel } : undefined);
  const inferredTabBrand: AgentBrand | null = useMemo(
    () => inferAgentBrandFromText(tabLabel),
    [tabLabel]
  );

  const effectiveBrand: AgentBrand =
    chat?.source && chat.source !== 'shell'
      ? getAgentTheme(chat.source).brand
      : agentMeta.isAiAgent
        ? agentMeta.brand
        : expectedBrand && expectedBrand !== 'shell'
          ? getAgentTheme(expectedBrand).brand
          : inferredTabBrand ?? 'shell';

  const activeTheme = getAgentTheme(effectiveBrand);
  const isAiAgent = activeTheme.isAiAgent;
  const hasChat = Boolean(chat && chat.messages.length > 0);
  const blocks = useMemo(
    () => (hasChat ? [] : parseCleanTranscript(clean, isAiAgent, effectiveBrand)),
    [hasChat, clean, isAiAgent, effectiveBrand]
  );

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
  }, [
    clean,
    chatSignature,
    detectedImages.length,
    pane.agent_status,
    activeSlashCommand?.sentAt,
    scrollToBottom,
  ]);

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

  const hasDedicatedAdapter = JSONL_ADAPTER_BRANDS.has(effectiveBrand);
  const hasConversationBlocks = blocks.length > 0;
  const assistantLabel = activeTheme.label;
  const isWorking = pane.agent_status === 'working';
  const isBlocked = pane.agent_status === 'blocked';
  const cleanIsBooting = useMemo(
    () => isStartingUp(clean, effectiveBrand, pane.terminal_title_stripped),
    [clean, effectiveBrand, pane.terminal_title_stripped]
  );
  const liveTerminalErrors = useMemo(
    () => (isAiAgent ? extractLiveTerminalErrors(clean) : []),
    [isAiAgent, clean]
  );

  // Deduplicate live terminal errors against the most recent chat messages so we never double-render
  const unshownTerminalErrors = useMemo(() => {
    if (liveTerminalErrors.length === 0) return [];
    if (!hasChat || !chat) return liveTerminalErrors;
    const recentChatText = chat.messages
      .slice(-3)
      .map((m) => m.text.toLowerCase())
      .join('\n');
    return liveTerminalErrors.filter((errLine) => {
      const normalized = errLine.replace(/^error\s*:\s*/i, '').trim().toLowerCase();
      return !recentChatText.includes(normalized);
    });
  }, [liveTerminalErrors, hasChat, chat]);

  const rawInteractivePanel = useMemo(
    () => (isAiAgent ? extractInteractiveCommandPanel(clean, effectiveBrand, activeSlashCommand) : null),
    [isAiAgent, clean, effectiveBrand, activeSlashCommand]
  );

  const interactivePanel = useMemo(() => {
    if (!rawInteractivePanel) return null;
    if (!rawInteractivePanel.waiting && rawInteractivePanel.signature === dismissedAutoSig) {
      return null;
    }
    return rawInteractivePanel;
  }, [rawInteractivePanel, dismissedAutoSig]);

  // Reset dismissed signature whenever the user sends a fresh /command OR the terminal exits the menu
  useEffect(() => {
    if (activeSlashCommand?.sentAt) {
      setDismissedAutoSig(null);
    }
  }, [activeSlashCommand?.sentAt]);

  useEffect(() => {
    if (!rawInteractivePanel && dismissedAutoSig !== null) {
      setDismissedAutoSig(null);
    }
  }, [rawInteractivePanel, dismissedAutoSig]);

  const handleDismissInteractivePanel = useCallback(() => {
    if (rawInteractivePanel && !rawInteractivePanel.waiting) {
      setDismissedAutoSig(rawInteractivePanel.signature);
    }
    onDismissSlashCommand?.();
  }, [rawInteractivePanel, onDismissSlashCommand]);

  const showWelcomeCanvas =
    !hasChat &&
    isAiAgent &&
    !isBlocked &&
    detectedImages.length === 0 &&
    liveTerminalErrors.length === 0 &&
    !interactivePanel &&
    (hasDedicatedAdapter || !hasConversationBlocks);
  const startingUp = showWelcomeCanvas && !isWorking && cleanIsBooting;
  const welcomeTitle = activeTheme.displayName;
  const folderName = basenamePath(pane.cwd);
  const workingDotClass = activeTheme.dotClass;
  const readerFontPx = Math.max(13, Math.min(19, fontSize + 2));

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
                      className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border ${activeTheme.avatarClass}`}
                    >
                      {activeTheme.iconKind === 'sparkles' ? (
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

                  {/* Assistant Error Card or Markdown Prose */}
                  {msg.text.trim() &&
                    (msg.isError ? (
                      <ErrorAlertCard text={msg.text} model={msg.model} />
                    ) : (
                      <div style={{ fontSize: `${readerFontPx}px` }}>
                        <MarkdownContent content={msg.text} className="text-[1em]" />
                      </div>
                    ))}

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

            {/* Live /command output & interactive TUI menu card (e.g. /model, /status, /help) */}
            {interactivePanel && (
              <InteractiveCommandCard
                panel={interactivePanel}
                onSendKeys={onSendKeys}
                onDismiss={handleDismissInteractivePanel}
                onSwitchToTerm={onSwitchToTerm}
              />
            )}

            {/* Live terminal-only errors not yet written to transcript */}
            {unshownTerminalErrors.length > 0 && (
              <div className="space-y-2">
                {unshownTerminalErrors.map((errText, idx) => (
                  <ErrorAlertCard key={`live-err-${idx}`} text={errText} label="Agent Error" />
                ))}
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
              className={`mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border ${activeTheme.avatarClass} ${activeTheme.glowClass}`}
            >
              {activeTheme.iconKind === 'sparkles' ? (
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
              {isWorking ? (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.1] bg-[#14141a] px-2.5 py-1 text-[11.5px] font-medium text-zinc-200">
                  <span className="relative flex h-2 w-2 shrink-0">
                    <span
                      className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-75 ${workingDotClass}`}
                    />
                    <span className={`relative inline-flex h-2 w-2 rounded-full ${workingDotClass}`} />
                  </span>
                  <span>{assistantLabel} is working…</span>
                </span>
              ) : startingUp ? (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.08] bg-[#111115] px-2.5 py-1 text-[11.5px] font-medium text-zinc-400">
                  <Loader2 className="h-3 w-3 shrink-0 animate-spin text-zinc-400" />
                  <span>Starting {assistantLabel}…</span>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1 text-[11.5px] font-medium text-emerald-300">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                  <span>Ready</span>
                </span>
              )}
            </div>

            <p className="mt-3 max-w-sm text-[13px] leading-relaxed text-zinc-500">
              {startingUp
                ? `Launching ${welcomeTitle} in ${folderName || 'your workspace'}…`
                : 'Ask anything about this codebase or pick a quick start below.'}
            </p>

            <div className="mt-6 grid w-full max-w-md grid-cols-1 gap-2 sm:grid-cols-2">
              {STARTER_PROMPTS.map((item) => (
                <button
                  key={item.title}
                  type="button"
                  disabled={startingUp || isWorking}
                  onClick={() => onQuickPrompt?.(item.prompt)}
                  className="rounded-2xl border border-white/[0.08] bg-[#111115] px-3.5 py-3 text-left transition-all hover:border-white/18 hover:bg-[#16161c] active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-45"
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
        ) : blocks.length === 0 && detectedImages.length === 0 && !interactivePanel ? (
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
            {interactivePanel && (
              <InteractiveCommandCard
                panel={interactivePanel}
                onSendKeys={onSendKeys}
                onDismiss={handleDismissInteractivePanel}
                onSwitchToTerm={onSwitchToTerm}
              />
            )}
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

              if (block.type === 'error') {
                return (
                  <div key={idx}>
                    <ErrorAlertCard text={block.text} label="Agent Error" />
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
                const backtickRuns = block.content.match(/`+/g);
                const maxTicks = backtickRuns
                  ? Math.max(...backtickRuns.map((r) => r.length))
                  : 0;
                const fence = '`'.repeat(Math.max(3, maxTicks + 1));
                const fencedMarkdown = `${fence}${block.lang ?? ''}\n${block.content}\n${fence}`;
                return (
                  <div key={idx} className="min-w-0">
                    <MarkdownContent content={fencedMarkdown} className="text-[1em]" />
                    {attachedBlockImages && (
                      <ImageCardRow images={attachedBlockImages} onOpenImage={onOpenImage} />
                    )}
                  </div>
                );
              }

              const blockLineImages: DetectedImage[] = [];
              for (let lIdx = 0; lIdx < block.lines.length; lIdx++) {
                const imgs = lineImageMap.get(`${idx}:${lIdx}`);
                if (imgs) blockLineImages.push(...imgs);
              }
              const markdownText = block.lines.join('\n');
              if (!markdownText.trim() && blockLineImages.length === 0) {
                return null;
              }
              return (
                <div key={idx} className="min-w-0 px-0.5">
                  {markdownText.trim() && (
                    <MarkdownContent content={markdownText} className="text-[1em]" />
                  )}
                  {blockLineImages.length > 0 && (
                    <ImageCardRow images={blockLineImages} onOpenImage={onOpenImage} />
                  )}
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
