import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HerdrPane } from '../../types.js';
import type {
  ChatMessage,
  ChatToolCall,
  ChatTranscript,
  IncrementalTranscriptBase,
  TranscriptAdapter,
  TranscriptReaderOptions,
} from '../types.js';
import {
  CWD_FALLBACK_MAX_AGE_MS,
  MAX_INCREMENTAL_DELTA_BYTES,
  MAX_MESSAGES,
  MAX_QUESTION_TOOL_INPUT_CHARS,
  MAX_TAIL_READ_BYTES,
  MAX_THINKING_CHARS,
  MAX_TOOL_INPUT_CHARS,
  MAX_TOOL_OUTPUT_CHARS,
  MAX_VISIBLE_MATCH_CANDIDATES,
  asRecord,
  asString,
  basenameOfPath,
  coalesceLocalTranscriptRead,
  collapseOneLine,
  computeInitialIncrementalCursor,
  computeLastPreview,
  extractErrorText,
  extractTextFromContent,
  fileExists,
  finalizeLinearTranscript,
  formatErrorDisplayText,
  getToolInputCharLimit,
  isVisibleChatMessage,
  nonEmptyString,
  normalizeFsPath,
  normalizeVisibleMatchText,
  parseMaybeJsonObject,
  pruneLinearParseState,
  readFileHead,
  readIncrementalAppendChunk,
  readTailUtf8,
  registerCacheReset,
  resolveLastMessageTimestamp,
  serializeTruncated,
  sessionHeadCwdCache,
  summarizeToolCall,
  transcriptCache,
  transcriptMatchesVisibleText,
  truncateMiddle,
  truncateText,
  type VisibleChromeFilter,
} from '../shared.js';

interface CodexIncrementalEntry extends IncrementalTranscriptBase {
  historyBaseThreadId?: string | null;
  state: CodexParseState;
}

const codexIncrementalCache = new Map<string, CodexIncrementalEntry>();

function pruneCodexParseState(state: CodexParseState): void {
  if (!pruneLinearParseState(state)) return;
  if (state.execRows.length > 0) {
    const retained = new Set<ChatToolCall>();
    for (const msg of state.messages) {
      for (const tool of msg.tools ?? []) retained.add(tool);
    }
    state.execRows = state.execRows.filter((row) => retained.has(row.tool));
  }
}

const MAX_CODEX_EXPANDED_TAIL_READ_BYTES = 16 * 1024 * 1024;


/** A Codex `exec` script call, kept so the `item_completed` rows it produced can replace it. */
interface CodexExecRow {
  tool: ChatToolCall;
  /** The script, normalized by normalizeCodexMatchText, for matching items to their script. */
  source: string;
  /** No final output yet: still running, or only a "Script running" output so far. */
  open: boolean;
  /** Already replaced by the first item it produced; later items get rows of their own. */
  upgraded: boolean;
  /** Its output was "Script failed": a late item must never turn this row into a success. */
  failed?: boolean;
  /** Its output was "Script running": its command keeps running and may finish turns later. */
  background?: boolean;
  /** The turn (count of real user messages before it) the script was called in. */
  turn: number;
  /** The last row added for a later item of this script, so the next one goes after it. */
  lastSibling?: ChatToolCall;
}


interface CodexParseState {
  messages: ChatMessage[];
  toolCallsById: Map<string, ChatToolCall>;
  currentAssistant: ChatMessage | null;
  currentModel: string | undefined;
  /** Reasoning effort in effect (turn_context / thread_settings_applied). */
  currentEffort: string | undefined;
  seq: number;
  execRows: CodexExecRow[];
  seenItemIds: Set<string>;
  /** `exec` scripts called since the last user message. */
  turnExecScripts: number;
  /** Real user messages so far: the current turn's number. */
  turnIndex: number;
}

const codexPathCache = new Map<string, string>();

const MAX_CODEX_SCAN_FILES = 2000;

const MAX_CODEX_CWD_VISIBLE_MATCH_CANDIDATES = 12;

const MAX_CODEX_GLOBAL_VISIBLE_MATCH_CANDIDATES = 25;


const CODEX_BANNER_RE = /^(?:>_\s*)?OpenAI Codex\b/i;

// Composer placeholders Codex rotates through on an empty prompt.
const CODEX_PLACEHOLDER_PROMPT_RE =
  /^(?:Ask Codex to do anything|Explain this codebase|Summarize recent commits|Implement \{feature\}|Find and fix a bug in @filename|Write tests for @filename|Improve documentation in @filename|Run \/review on my current changes|Use \/skills to list available skills)$/i;

const CODEX_STARTUP_CHROME_RE =
  /^(?:model:\s|directory:\s|update available\b|see full release notes\b|run\s+(?:powershell|npm|brew|bun|pnpm|yarn)\b|to get started\b|you are using openai codex\b|⚠|\/[a-z][\w-]*\s+[-–—]\s)/i;

/** Settings lines of the welcome banner (0.178 prints `permissions: YOLO mode` under it). */
const CODEX_BANNER_DETAIL_RE = /^(?:model|directory|permissions|approvals?|sandbox|account):\s/i;


/**
 * A line that is nothing but a filesystem path (Codex 0.17x prints the working folder bare in its
 * welcome banner, where it used to say "directory: …").
 */
function isPathOnlyLine(line: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|\\\\|~(?:[\\/]|$)|\/)[^<>"|?*\r\n]*$/.test(line.trim());
}


/** A line inside a box drawn by a TUI, without the box edges. */
function stripBoxEdges(rawLine: string): string {
  return rawLine
    .replace(/^\s*[│┃║]\s?/, '')
    .replace(/\s?[│┃║]\s*$/, '')
    .trim();
}


/**
 * For each line of a Codex screen, whether it is Codex's own chrome, the same on every screen
 * whatever the conversation: box borders and dividers, the banner, the update notice
 * (✨ Update available…, the update command), the status bar and the footer. A bare path, a
 * settings line (permissions: …) or a lone link counts only where Codex prints them: right under
 * the `>_ OpenAI Codex` banner line, or inside a drawn box. Elsewhere such a line is output
 * (tsc errors, YAML, a printed path) and a conversation.
 */
function codexChromeMask(lines: string[]): boolean[] {
  let inBox = false;
  let inBanner = false;
  return lines.map((raw) => {
    const edge = raw.trim();
    const boxed = inBox || /^[│┃║]/.test(edge);
    if (edge.startsWith('╭')) inBox = true;
    if (edge.startsWith('╰')) inBox = false;
    const line = stripBoxEdges(raw);
    if (!line) {
      inBanner = false;
      return false;
    }
    if (CODEX_DIVIDER_RE.test(line)) return true;
    if (CODEX_BANNER_RE.test(line)) {
      inBanner = true;
      return true;
    }
    if (isPathOnlyLine(line) || CODEX_BANNER_DETAIL_RE.test(line) || /^https?:\/\/\S+$/i.test(line)) {
      return inBanner || boxed;
    }
    inBanner = false;
    const unbulleted = line.replace(/^[^\p{L}\p{N}/\\~$]+/u, '');
    return (
      CODEX_STARTUP_CHROME_RE.test(line) ||
      CODEX_STARTUP_CHROME_RE.test(unbulleted) ||
      CODEX_FOOTER_RE.test(line) ||
      (line.includes('·') && Boolean(extractCodexStatusBarCwd(line)))
    );
  });
}

const CODEX_FOOTER_RE = /\d+%\s+(?:context\s+)?left\b|\?\s+for shortcuts\b|\bfor agents\b/i;

const CODEX_DIVIDER_RE = /^[\s─━═╭╮╰╯┌┐└┘│┃║]+$/;


/**
 * True only when every visible line is Codex startup chrome (banner box, update notice, tips,
 * placeholder composer, footer) AND a banner or placeholder positively identifies a new session.
 * Any other text (prose, code, diffs, tool output) means a conversation is on screen.
 */
export function isFreshCodexScreen(visibleText?: string): boolean {
  if (!visibleText) return false;
  let hasContent = false;
  let hasStartupEvidence = false;
  let inTip = false;
  const lines = visibleText.split(/\r?\n/);
  const chrome = codexChromeMask(lines);
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const line = stripBoxEdges(rawLine);
    if (!line) {
      inTip = false;
      continue;
    }
    hasContent = true;
    // Before the prompt check: the banner ">_ OpenAI Codex" starts like a prompt.
    if (CODEX_BANNER_RE.test(line)) {
      hasStartupEvidence = true;
      continue;
    }
    const prompt = /^[›❯>]\s*(.*)$/.exec(line);
    if (prompt) {
      const text = prompt[1].trim();
      if (!text) continue;
      if (CODEX_PLACEHOLDER_PROMPT_RE.test(text)) {
        hasStartupEvidence = true;
        continue;
      }
      return false;
    }
    if (/^tip:/i.test(line)) {
      inTip = true;
      continue;
    }
    if (inTip && /^\s{2,}\S/.test(rawLine)) continue;
    inTip = false;
    if (chrome[i]) continue;
    return false;
  }
  // A blank viewport (Codex still booting) has nothing to attach a chat to.
  return !hasContent || hasStartupEvidence;
}


/** Codex `/resume` or `/fork` session picker: its rows are other sessions' titles. */
export function isCodexSessionPickerScreen(visibleText?: string): boolean {
  return Boolean(
    visibleText &&
      /^\s*(?:Resume|Fork) (?:a )?(?:previous )?(?:session|conversation|thread)\b/im.test(visibleText) &&
      /\benter\s+(?:to\s+)?(?:resume|fork|select)\b/i.test(visibleText),
  );
}


const CODEX_WRAPPER_PREFIXES = [
  '# AGENTS.md instructions',
  '<environment_context>',
  '<codex_internal_context',
  '<INSTRUCTIONS>',
  '<permissions instructions>',
  '<skills_instructions>',
  '<collaboration_mode>',
  '<user_instructions>',
  '<system-reminder>',
  '<tools>',
  '<multi_agent',
  '<turn_aborted>',
];


function isCodexSystemWrapper(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  for (const prefix of CODEX_WRAPPER_PREFIXES) {
    if (trimmed.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}


function formatCodexUserText(text: string): string {
  const trimmed = text.trim();
  const replyMatch =
    /^<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>$/i.exec(
      trimmed,
    );
  if (replyMatch) {
    try {
      const parsed = JSON.parse(replyMatch[1]) as unknown;
      if (Array.isArray(parsed) && parsed.length > 0) {
        const formatted = parsed
          .map((item) => {
            if (!item || typeof item !== 'object') return null;
            const rec = item as Record<string, unknown>;
            const answer = typeof rec.answer === 'string' ? rec.answer.trim() : '';
            if (!answer) return null;
            return answer;
          })
          .filter((x): x is string => Boolean(x));
        if (formatted.length > 0) {
          return formatted.join('\n');
        }
      }
    } catch {
      // Fall through to raw text if malformed
    }
  }
  return trimmed;
}


function createCodexParseState(): CodexParseState {
  return {
    messages: [],
    toolCallsById: new Map<string, ChatToolCall>(),
    currentAssistant: null,
    currentModel: undefined,
    currentEffort: undefined,
    seq: 0,
    execRows: [],
    seenItemIds: new Set<string>(),
    turnExecScripts: 0,
    turnIndex: 0,
  };
}


/** Top-level rollout lines that never become chat rows. `compacted` lines embed whole earlier conversations (up to megabytes). */
const CODEX_SKIPPED_TOP_LEVEL_TYPES = new Set(['compacted', 'token_usage_record', 'world_state', 'session_meta']);

/** The `event_msg` payload types applyCodexJsonlLine handles; every other event is skipped unparsed. */
const CODEX_HANDLED_EVENT_TYPES = new Set([
  'error',
  'stream_error',
  'turn_aborted',
  'item_completed',
  'thread_settings_applied',
]);

const CODEX_SKIPPED_RESPONSE_TYPES = new Set(['additional_tools', 'agent_message']);

/**
 * `item_completed` kinds that never become rows: messages and reasoning already come from
 * `response_item` lines, sub-agent activity and collab calls repeat spawn/wait tool calls, and
 * extension items are bookkeeping.
 */
const CODEX_IGNORED_ITEM_TYPES = new Set([
  'Reasoning',
  'AgentMessage',
  'UserMessage',
  'SubAgentActivity',
  'CollabAgentToolCall',
  'Extension',
]);

const CODEX_LINE_HEAD_CHARS = 600;

const MAX_CODEX_EXEC_ROWS = 24;

const MAX_CODEX_SEEN_ITEM_IDS = 4000;

const MAX_CODEX_EXEC_SOURCE_CHARS = 200_000;

const MAX_DIFF_INPUT_CHARS = 4000;

const MAX_ADDED_FILE_PREVIEW_LINES = 60;


/**
 * Whether a Codex rollout line can be dropped without JSON.parse. Codex writes compact JSON whose
 * first "type" key is the line's own type, so the decision reads only the line's head and never
 * text deep inside a payload (a `compacted` line quotes earlier `"type":"message"` entries).
 */
export function shouldFastSkipCodexJsonlLine(line: string): boolean {
  const head = line.length > CODEX_LINE_HEAD_CHARS ? line.slice(0, CODEX_LINE_HEAD_CHARS) : line;
  const top = /"type"\s*:\s*"([A-Za-z_]+)"/.exec(head)?.[1];
  if (!top) return false;
  if (CODEX_SKIPPED_TOP_LEVEL_TYPES.has(top)) return true;
  if (top !== 'event_msg' && top !== 'response_item') return false;
  const payloadType = /"payload"\s*:\s*\{\s*"type"\s*:\s*"([A-Za-z_]+)"/.exec(head)?.[1];
  if (!payloadType) return false;
  if (top === 'event_msg') {
    if (!CODEX_HANDLED_EVENT_TYPES.has(payloadType.toLowerCase())) return true;
    if (payloadType === 'item_completed') {
      const itemType = /"item"\s*:\s*\{\s*"type"\s*:\s*"([A-Za-z_]+)"/.exec(head)?.[1];
      return Boolean(itemType && CODEX_IGNORED_ITEM_TYPES.has(itemType));
    }
    return false;
  }
  if (CODEX_SKIPPED_RESPONSE_TYPES.has(payloadType)) return true;
  // Reasoning items carry large encrypted blobs and usually an empty summary.
  return payloadType === 'reasoning' && (line.includes('"summary":[]') || !line.includes('"summary":'));
}


/** `file:///C:/x/y.png` → `C:/x/y.png`; `file:///home/u/y.png` → `/home/u/y.png`. */
function codexFileUrlToPath(value: string): string {
  if (!value.startsWith('file://')) return value;
  let rest = value.slice('file://'.length);
  try {
    rest = decodeURIComponent(rest);
  } catch {
    // Keep the raw text when it is not valid percent-encoding
  }
  return /^\/[A-Za-z]:[\\/]/.test(rest) ? rest.slice(1) : rest;
}


/** Text for loose matching: escapes, quotes and spacing differ between a script and what it ran. */
function normalizeCodexMatchText(text: string): string {
  return text
    .replace(/\\[nrt]/g, ' ')
    .replace(/[\\'"`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}


/**
 * The line of a shell script worth showing: the command a here-string is piped into
 * (`'@ | ssh host python3 -`), otherwise the first line that is not blank, a here-string marker
 * or PowerShell preamble.
 */
function summarizeShellScript(script: string): string {
  const lines = script.split(/\r?\n/).map((l) => l.trim());
  for (const l of lines) {
    const piped = /^['"]@\s*\|\s*(.+)$/.exec(l);
    if (piped) return piped[1];
  }
  for (const l of lines) {
    if (!l) continue;
    if (/^@?['"]@?$/.test(l)) continue;
    if (/^\$ErrorActionPreference\s*=|^Set-StrictMode\b|^\$ProgressPreference\s*=/i.test(l)) continue;
    return l;
  }
  return '';
}


/** A one-line label for a Codex `exec` script before (or without) the items it produced. */
function summarizeCodexExecScript(js: string): string {
  const cmd = /["']?\bcmd["']?\s*:\s*(?:String\.raw\s*)?(`(?:[^`\\]|\\[\s\S])*`|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')/.exec(js);
  if (cmd) {
    const body = cmd[1]
      .slice(1, -1)
      .replace(/\\n/g, '\n')
      .replace(/\\(["'`\\])/g, '$1');
    const line = summarizeShellScript(body);
    if (line) return collapseOneLine(line);
  }
  const patched = Array.from(js.matchAll(/\*\*\* (?:Update|Add|Delete) File: ([^\n\r`"\\]+)/g)).map((m) =>
    basenameOfPath(m[1]),
  );
  if (patched.length > 0) return collapseOneLine(`apply_patch ${Array.from(new Set(patched)).join(', ')}`);
  const tool = /\btools\.([A-Za-z0-9_]+)\s*\(/.exec(js);
  if (tool) return tool[1];
  return collapseOneLine(summarizeShellScript(js) || js);
}


/** The script of a CommandExecution's argv (`[shell, (-NoProfile), -Command, script]`). */
function codexCommandScript(command: unknown): string {
  const argv = Array.isArray(command)
    ? command.filter((a): a is string => typeof a === 'string')
    : typeof command === 'string'
      ? [command]
      : [];
  // pwsh -Command / -c, sh/bash/zsh -c / -lc / -ic, cmd.exe /c
  const flag = argv.findIndex((a) => /^(?:-(?:Command|[a-z]*c)|\/c)$/i.test(a));
  if (flag >= 0 && flag + 1 < argv.length) return argv.slice(flag + 1).join(' ');
  return argv.join(' ');
}


function codexItemStatus(status: unknown, failed = false): ChatToolCall['status'] {
  const s = asString(status).toLowerCase();
  if (failed || s === 'failed' || s === 'declined' || s === 'error') return 'error';
  if (s === 'inprogress' || s === 'in_progress' || s === 'running' || s === 'pending') return 'running';
  return 'done';
}


function buildCodexCommandRow(id: string, item: Record<string, unknown>): ChatToolCall {
  const script = codexCommandScript(item.command).trim();
  const parsed = Array.isArray(item.parsed_cmd)
    ? item.parsed_cmd.map(asRecord).filter((p): p is Record<string, unknown> => p !== null)
    : [];
  const readNames = parsed.filter((p) => p.type === 'read' && asString(p.name)).map((p) => asString(p.name));
  const summary =
    readNames.length > 0 && readNames.length === parsed.length
      ? `Read ${readNames.join(', ')}`
      : summarizeShellScript(script) || 'command';
  const exitCode = typeof item.exit_code === 'number' ? item.exit_code : null;
  const nonZeroExit = exitCode !== null && exitCode !== 0;
  const out = asString(item.aggregated_output).replace(/\r\n/g, '\n').trim();
  const output = [out, nonZeroExit ? `[exit code ${exitCode}]` : ''].filter(Boolean).join('\n');
  return {
    id,
    name: 'Shell',
    summary: collapseOneLine(summary),
    input: script ? truncateText(script, MAX_TOOL_INPUT_CHARS) : undefined,
    output: output ? truncateMiddle(output, MAX_TOOL_OUTPUT_CHARS) : undefined,
    status: codexItemStatus(item.status, nonZeroExit),
  };
}


/** One FileChange as a unified diff: update hunks, added files as `+` lines, deletions as a header. */
function buildCodexFileChangeRow(id: string, item: Record<string, unknown>): ChatToolCall {
  const changes = asRecord(item.changes) ?? {};
  const names: string[] = [];
  const parts: string[] = [];
  for (const [filePath, rawChange] of Object.entries(changes)) {
    const change = asRecord(rawChange) ?? {};
    const kind = asString(change.type);
    const movePath = asString(change.move_path);
    names.push(movePath ? `${basenameOfPath(filePath)} → ${basenameOfPath(movePath)}` : basenameOfPath(filePath));
    if (kind === 'add') {
      const lines = asString(change.content).replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
      const shown = lines.slice(0, MAX_ADDED_FILE_PREVIEW_LINES).map((l) => `+${l}`);
      if (lines.length > MAX_ADDED_FILE_PREVIEW_LINES) {
        shown.push(`… ${lines.length - MAX_ADDED_FILE_PREVIEW_LINES} more lines`);
      }
      parts.push(`--- /dev/null\n+++ ${filePath}\n${shown.join('\n')}`);
    } else if (kind === 'delete') {
      parts.push(`--- ${filePath}\n+++ /dev/null`);
    } else {
      const diff = asString(change.unified_diff).replace(/\r\n/g, '\n').replace(/\n+$/, '');
      parts.push(`--- ${filePath}\n+++ ${movePath || filePath}${diff ? `\n${diff}` : ''}`);
    }
  }
  const status = codexItemStatus(item.status);
  const stderr = asString(item.stderr).trim();
  const output = status === 'error' ? stderr || asString(item.stdout).trim() : stderr;
  const summary = names.length <= 2 ? names.join(', ') : `${names.slice(0, 2).join(', ')} +${names.length - 2}`;
  return {
    id,
    name: 'Edit',
    summary: collapseOneLine(summary || 'files'),
    input: parts.length > 0 ? truncateText(parts.join('\n'), MAX_DIFF_INPUT_CHARS) : undefined,
    output: output ? truncateText(output, MAX_TOOL_OUTPUT_CHARS) : undefined,
    status,
  };
}


function buildCodexMcpRow(id: string, item: Record<string, unknown>): ChatToolCall {
  const server = asString(item.server);
  const tool = asString(item.tool) || 'tool';
  const result = asRecord(item.result);
  let resultText = extractTextFromContent(result?.content).trim();
  if (!resultText && result?.structuredContent !== undefined) {
    resultText = serializeTruncated(result.structuredContent, MAX_TOOL_OUTPUT_CHARS) ?? '';
  }
  const output = resultText || extractErrorText(item.error) || '';
  const summary = summarizeToolCall(tool, item.arguments);
  return {
    id,
    name: server ? `${server}.${tool}` : tool,
    summary: summary === tool ? '' : summary,
    input: serializeTruncated(item.arguments, MAX_TOOL_INPUT_CHARS),
    output: output ? truncateText(output, MAX_TOOL_OUTPUT_CHARS) : undefined,
    status: codexItemStatus(item.status, result?.isError === true),
  };
}


/** The chat row of a completed Codex item, or null when the kind is ignored. */
function buildCodexItemRow(id: string, itemType: string, item: Record<string, unknown>): ChatToolCall | null {
  switch (itemType) {
    case 'CommandExecution':
      return buildCodexCommandRow(id, item);
    case 'FileChange':
      return buildCodexFileChangeRow(id, item);
    case 'McpToolCall':
      return buildCodexMcpRow(id, item);
    case 'ImageView': {
      const imagePath = codexFileUrlToPath(asString(item.path));
      return {
        id,
        name: 'View Image',
        summary: imagePath ? basenameOfPath(imagePath) : 'image',
        input: imagePath || undefined,
        status: 'done',
      };
    }
    case 'WebSearch': {
      const query = asString(item.query) || asString(asRecord(item.action)?.query);
      return { id, name: 'WebSearch', summary: query ? collapseOneLine(query) : 'web search', status: 'done' };
    }
    case 'ContextCompaction':
      return { id, name: 'Context', summary: 'Context compacted', status: 'done' };
    case 'EnteredReviewMode': {
      const hint = asString(item.user_facing_hint) || asString(asRecord(item.target)?.instructions);
      return {
        id,
        name: 'Review',
        summary: hint ? `Review started · ${collapseOneLine(hint, 80)}` : 'Review started',
        input: hint ? truncateText(hint.trim(), MAX_TOOL_INPUT_CHARS) : undefined,
        status: 'done',
      };
    }
    case 'ExitedReviewMode': {
      const review = asRecord(item.review_output) ?? {};
      const findings = Array.isArray(review.findings) ? review.findings.map(asRecord) : [];
      const titles = findings.map((f) => asString(f?.title).trim()).filter(Boolean);
      const verdict = asString(review.overall_correctness).trim();
      const explanation = asString(review.overall_explanation).trim();
      const output = [...titles.map((t) => `• ${t}`), explanation].filter(Boolean).join('\n');
      return {
        id,
        name: 'Review',
        summary:
          findings.length > 0
            ? `Review done · ${findings.length} finding${findings.length === 1 ? '' : 's'}`
            : `Review done${verdict ? ` · ${collapseOneLine(verdict, 60)}` : ''}`,
        output: output ? truncateText(output, MAX_TOOL_OUTPUT_CHARS) : undefined,
        status: 'done',
      };
    }
    case 'Plan': {
      const text = asString(item.text).trim();
      return {
        id,
        name: 'Plan',
        summary: collapseOneLine(summarizeShellScript(text) || 'Plan updated'),
        input: text ? truncateText(text, MAX_QUESTION_TOOL_INPUT_CHARS) : undefined,
        status: 'done',
      };
    }
    default: {
      // A kind this reader does not know yet still shows as a row instead of disappearing.
      const rest: Record<string, unknown> = { ...item };
      delete rest.type;
      delete rest.id;
      const summary = summarizeToolCall(itemType, rest);
      return {
        id,
        name: itemType,
        summary: summary === itemType ? '' : summary,
        input: serializeTruncated(rest, MAX_TOOL_INPUT_CHARS),
        status: codexItemStatus(item.status),
      };
    }
  }
}


/** Distinctive text of an item, as it would appear (normalized) in the script that produced it. */
function codexItemNeedles(itemType: string, item: Record<string, unknown>): string[] {
  const needles: string[] = [];
  const add = (text: string, maxChars = 40) => {
    const n = normalizeCodexMatchText(text).slice(0, maxChars).trim();
    if (n.length >= 4) needles.push(n);
  };
  if (itemType === 'CommandExecution') {
    add(summarizeShellScript(codexCommandScript(item.command)));
  } else if (itemType === 'FileChange') {
    for (const p of Object.keys(asRecord(item.changes) ?? {})) add(basenameOfPath(p));
  } else if (itemType === 'McpToolCall') {
    add(asString(item.tool));
  } else if (itemType === 'ImageView') {
    add(basenameOfPath(codexFileUrlToPath(asString(item.path))));
  }
  return needles;
}


/** Item kinds an `exec` script produces (and a direct tool call already shows as its own row). */
const CODEX_SCRIPT_ITEM_TYPES = new Set(['CommandExecution', 'FileChange', 'McpToolCall', 'ImageView']);


/**
 * The `exec` script call an item came from. Items carry no call id and may be written before the
 * script's output, after a "Script running" output, or a call later. While a script of this turn
 * is still running, the item is one of its commands: it is matched by text among the running
 * scripts only (newest first), else given to the one running script that has not shown a command
 * yet (its command may be built by a helper stored in an earlier script, so the text is
 * elsewhere). Only when every script has ended (an item written late) is it matched by text
 * among ended scripts, and never onto one that failed. `fresh` is false when the script was
 * already replaced by an earlier item of its own: the new row then goes after it.
 */
function findCodexExecRowForItem(
  state: CodexParseState,
  itemType: string,
  item: Record<string, unknown>,
): { row: CodexExecRow; fresh: boolean } | null {
  if (!CODEX_SCRIPT_ITEM_TYPES.has(itemType)) return null;
  const requires = itemType === 'FileChange' ? 'apply_patch' : itemType === 'ImageView' ? 'view_image' : '';
  const eligible = requires ? state.execRows.filter((row) => row.source.includes(requires)) : state.execRows;
  if (eligible.length === 0) return null;
  const needles = codexItemNeedles(itemType, item);
  const newestByText = (pool: CodexExecRow[]): CodexExecRow | null => {
    if (needles.length === 0) return null;
    for (let i = pool.length - 1; i >= 0; i--) {
      if (needles.some((n) => pool[i].source.includes(n))) return pool[i];
    }
    return null;
  };
  // A failed script is never replaced (it would turn green): its items go after it.
  const attach = (row: CodexExecRow) => ({ row, fresh: !row.upgraded && !row.failed });
  // Background commands still waiting for their result (one that arrived settles the script).
  const background = eligible.filter((row) => row.background && !row.upgraded);
  const running = eligible.filter((row) => row.open);
  if (running.length > 0) {
    const hit = newestByText(running) ?? newestByText(background);
    if (hit) return attach(hit);
    const active = running.filter((row) => !row.background);
    const waiting = active.filter((row) => !row.upgraded);
    if (waiting.length === 1) return { row: waiting[0], fresh: true };
    return active.length === 1 ? attach(active[0]) : null;
  }
  // Nothing running: a background command finishing, else an item written just after its script
  // ended, which is the script that ended last in this turn (its command may come from a helper,
  // so an older script's matching text is not evidence). Older turns only by text.
  const backgroundHit = newestByText(background);
  if (backgroundHit) return attach(backgroundHit);
  const thisTurn = eligible.filter((row) => row.turn === state.turnIndex);
  if (thisTurn.length > 0) return attach(thisTurn[thisTurn.length - 1]);
  const hit = newestByText(eligible.filter((row) => !row.failed));
  return hit ? attach(hit) : null;
}


/** The model and effort a Codex reply written now is using. */
function codexReplyMeta(state: CodexParseState): { model?: string; effort?: string } {
  return {
    ...(state.currentModel ? { model: state.currentModel } : {}),
    ...(state.currentEffort ? { effort: state.currentEffort } : {}),
  };
}


function ensureCodexAssistant(state: CodexParseState, timestamp: string | undefined, preferredId?: string): ChatMessage {
  if (!state.currentAssistant) {
    state.currentAssistant = {
      id: preferredId || `a-${++state.seq}`,
      role: 'assistant',
      text: '',
      tools: [],
      ...codexReplyMeta(state),
      ...(timestamp ? { timestamp } : {}),
    };
    state.messages.push(state.currentAssistant);
  }
  if (!state.currentAssistant.tools) {
    state.currentAssistant.tools = [];
  }
  return state.currentAssistant;
}


/**
 * Turns a completed item into a chat row: it replaces the `exec` script call that produced it
 * (the model's only tool in paginated history), or is added to the current turn.
 */
function applyCodexCompletedItem(
  state: CodexParseState,
  item: Record<string, unknown>,
  timestamp: string | undefined,
): void {
  const itemType = asString(item.type);
  if (!itemType || CODEX_IGNORED_ITEM_TYPES.has(itemType)) return;
  // Without a script in this turn (and none still running in the background) the model called
  // its tools directly, and those calls already have rows of their own.
  if (
    CODEX_SCRIPT_ITEM_TYPES.has(itemType) &&
    state.turnExecScripts === 0 &&
    !state.execRows.some((row) => row.background && !row.upgraded)
  ) {
    return;
  }
  const rawId = asString(item.id);
  if (rawId) {
    if (state.seenItemIds.has(rawId)) return;
    state.seenItemIds.add(rawId);
    if (state.seenItemIds.size > MAX_CODEX_SEEN_ITEM_IDS) {
      const oldest = state.seenItemIds.values().next().value;
      if (oldest !== undefined) state.seenItemIds.delete(oldest);
    }
  }
  const row = buildCodexItemRow(`codex-item-${rawId || ++state.seq}`, itemType, item);
  if (!row) return;
  const match = findCodexExecRowForItem(state, itemType, item);
  if (match?.fresh) {
    match.row.upgraded = true;
    const target = match.row.tool;
    target.name = row.name;
    target.summary = row.summary;
    target.input = row.input;
    target.output = row.output;
    target.status = row.status;
    return;
  }
  const tools = ensureCodexAssistant(state, timestamp).tools!;
  if (match) {
    // A later command of the same script: keep it next to the script's other rows.
    const anchor = tools.lastIndexOf(match.row.lastSibling ?? match.row.tool);
    if (anchor >= 0) {
      tools.splice(anchor + 1, 0, row);
      match.row.lastSibling = row;
      return;
    }
  }
  tools.push(row);
}


function applyCodexJsonlLine(state: CodexParseState, rawLine: string): void {
  const line = rawLine.trim();
  if (!line) return;
  if (shouldFastSkipCodexJsonlLine(line)) return;

  let entry: Record<string, unknown>;
  try {
    const parsed = JSON.parse(line) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    entry = parsed as Record<string, unknown>;
  } catch {
    return;
  }

  const entryType = typeof entry.type === 'string' ? entry.type : '';
  const timestamp = typeof entry.timestamp === 'string' ? entry.timestamp : undefined;

  if (entryType === 'turn_context' && entry.payload && typeof entry.payload === 'object') {
    const ctx = entry.payload as Record<string, unknown>;
    const collab = asRecord(asRecord(ctx.collaboration_mode)?.settings);
    const model = nonEmptyString(ctx.model) ?? nonEmptyString(collab?.model);
    // The whole setting for this turn: no effort means the model's default, not the previous one.
    if (model) {
      state.currentModel = model;
      state.currentEffort = nonEmptyString(ctx.effort) ?? nonEmptyString(collab?.reasoning_effort);
    }
    return;
  }

  // Surface Codex error / stream_error / turn_aborted events
  if (entryType === 'error') {
    const errText = extractErrorText(entry.payload ?? entry);
    if (errText) {
      state.messages.push({
        id: `err-${++state.seq}`,
        role: 'assistant',
        text: formatErrorDisplayText(errText),
        isError: true,
        ...codexReplyMeta(state),
        ...(timestamp ? { timestamp } : {}),
      });
      state.currentAssistant = null;
    }
    return;
  }

  if (entryType === 'event_msg' && entry.payload && typeof entry.payload === 'object') {
    const evPayload = entry.payload as Record<string, unknown>;
    const evType = typeof evPayload.type === 'string' ? evPayload.type.trim().toLowerCase() : '';
    if (evType === 'item_completed') {
      const item = asRecord(evPayload.item);
      if (item) applyCodexCompletedItem(state, item, timestamp);
      return;
    }
    if (evType === 'thread_settings_applied') {
      // A /model switch, written at once (the next turn_context comes with the next turn).
      const settings = asRecord(evPayload.thread_settings);
      const collab = asRecord(asRecord(settings?.collaboration_mode)?.settings);
      // Codex leaves reasoning_effort out when the model's default is used.
      const model = nonEmptyString(settings?.model) ?? nonEmptyString(collab?.model);
      if (model) {
        state.currentModel = model;
        state.currentEffort =
          nonEmptyString(settings?.reasoning_effort) ?? nonEmptyString(collab?.reasoning_effort);
      }
      return;
    }
    if (evType === 'error' || evType === 'stream_error' || evType === 'turn_aborted') {
      const errText = extractErrorText(evPayload);
      // Skip empty / generic user-interrupts without an actionable error message
      const isUserInterrupt =
        evType === 'turn_aborted' &&
        typeof evPayload.reason === 'string' &&
        /^(?:interrupted|user_cancelled|cancelled_by_user)$/i.test(evPayload.reason.trim()) &&
        !evPayload.message &&
        !evPayload.error;
      if (errText && !isUserInterrupt) {
        state.messages.push({
          id: `err-${++state.seq}`,
          role: 'assistant',
          text: formatErrorDisplayText(errText),
          isError: true,
          ...codexReplyMeta(state),
          ...(timestamp ? { timestamp } : {}),
        });
        state.currentAssistant = null;
      }
    }
    return;
  }

  if (entryType !== 'response_item' || !entry.payload || typeof entry.payload !== 'object') {
    return;
  }

  const payload = entry.payload as Record<string, unknown>;
  const payloadType = typeof payload.type === 'string' ? payload.type : '';

  if (payloadType === 'message') {
    const role = typeof payload.role === 'string' ? payload.role : '';
    if (role === 'user') {
      const parts: string[] = [];
      const content = payload.content;
      if (typeof content === 'string') {
        if (!isCodexSystemWrapper(content)) {
          parts.push(formatCodexUserText(content));
        }
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          const rec = block as Record<string, unknown>;
          if (
            (rec.type === 'input_text' || rec.type === 'text') &&
            typeof rec.text === 'string' &&
            !isCodexSystemWrapper(rec.text)
          ) {
            parts.push(formatCodexUserText(rec.text));
          }
        }
      }
      const text = parts.join('\n\n').trim();
      if (text) {
        const id = typeof payload.id === 'string' && payload.id ? payload.id : `u-${++state.seq}`;
        state.messages.push({
          id,
          role: 'user',
          text,
          ...(timestamp ? { timestamp } : {}),
        });
        state.currentAssistant = null;
        // A new turn: scripts of the previous one are over, whether or not their output came
        // (a background command among them can still finish later: see `background`).
        for (const row of state.execRows) row.open = false;
        state.turnExecScripts = 0;
        state.turnIndex += 1;
      }
    } else if (role === 'assistant') {
      const parts: string[] = [];
      const content = payload.content;
      if (typeof content === 'string') {
        if (content.trim()) parts.push(content.trim());
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          const rec = block as Record<string, unknown>;
          if (
            (rec.type === 'output_text' || rec.type === 'text') &&
            typeof rec.text === 'string' &&
            rec.text.trim()
          ) {
            parts.push(rec.text.trim());
          }
        }
      }
      const text = parts.join('\n\n').trim();
      if (text) {
        if (state.currentAssistant && !state.currentAssistant.text) {
          state.currentAssistant.text = text;
          if (timestamp) state.currentAssistant.timestamp = timestamp;
          if (state.currentModel && !state.currentAssistant.model) {
            state.currentAssistant.model = state.currentModel;
          }
          if (state.currentEffort && !state.currentAssistant.effort) {
            state.currentAssistant.effort = state.currentEffort;
          }
        } else {
          const id = typeof payload.id === 'string' && payload.id ? payload.id : `a-${++state.seq}`;
          const msg: ChatMessage = {
            id,
            role: 'assistant',
            text,
            ...codexReplyMeta(state),
            ...(timestamp ? { timestamp } : {}),
          };
          state.messages.push(msg);
          state.currentAssistant = msg;
        }
      }
    }
    return;
  }

  if (payloadType === 'reasoning') {
    const summaryParts: string[] = [];
    const summary = payload.summary;
    if (typeof summary === 'string') {
      if (summary.trim()) summaryParts.push(summary.trim());
    } else if (Array.isArray(summary)) {
      for (const item of summary) {
        if (typeof item === 'string' && item.trim()) {
          summaryParts.push(item.trim());
        } else if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>;
          if (typeof rec.text === 'string' && rec.text.trim()) {
            summaryParts.push(rec.text.trim());
          }
        }
      }
    }
    const thinkingText = summaryParts.join('\n').trim();
    if (thinkingText) {
      if (!state.currentAssistant) {
        const id = typeof payload.id === 'string' && payload.id ? payload.id : `a-${++state.seq}`;
        state.currentAssistant = {
          id,
          role: 'assistant',
          text: '',
          ...codexReplyMeta(state),
          ...(timestamp ? { timestamp } : {}),
        };
        state.messages.push(state.currentAssistant);
      }
      const combined = state.currentAssistant.thinking
        ? `${state.currentAssistant.thinking}\n${thinkingText}`
        : thinkingText;
      state.currentAssistant.thinking = truncateText(combined, MAX_THINKING_CHARS);
    }
    return;
  }

  if (payloadType === 'custom_tool_call' || payloadType === 'function_call') {
    const callId =
      typeof payload.call_id === 'string' && payload.call_id
        ? payload.call_id
        : typeof payload.id === 'string' && payload.id
          ? payload.id
          : `tool-${++state.seq}`;
    const toolName = typeof payload.name === 'string' && payload.name ? payload.name : 'tool';
    const rawInput = payload.input !== undefined ? payload.input : payload.arguments;

    // `exec` (and `js`) run a JavaScript script that calls the real tools.
    const isExecScript = (toolName === 'exec' || toolName === 'js') && typeof rawInput === 'string';
    const toolCall: ChatToolCall = {
      id: callId,
      name: toolName,
      summary:
        isExecScript && !parseMaybeJsonObject(rawInput)
          ? summarizeCodexExecScript(rawInput)
          : summarizeToolCall(toolName, rawInput),
      input: serializeTruncated(rawInput, getToolInputCharLimit(toolName)),
      status: 'running',
    };

    const assistant = ensureCodexAssistant(
      state,
      timestamp,
      typeof payload.id === 'string' && payload.id ? payload.id : undefined,
    );
    assistant.tools!.push(toolCall);
    state.toolCallsById.set(callId, toolCall);
    if (isExecScript) {
      state.turnExecScripts += 1;
      state.execRows.push({
        tool: toolCall,
        source: normalizeCodexMatchText(rawInput.slice(0, MAX_CODEX_EXEC_SOURCE_CHARS)),
        open: true,
        upgraded: false,
        turn: state.turnIndex,
      });
      if (state.execRows.length > MAX_CODEX_EXEC_ROWS) {
        state.execRows.splice(0, state.execRows.length - MAX_CODEX_EXEC_ROWS);
      }
    }
    return;
  }

  if (payloadType === 'custom_tool_call_output' || payloadType === 'function_call_output') {
    const callId =
      typeof payload.call_id === 'string' && payload.call_id
        ? payload.call_id
        : typeof payload.id === 'string' && payload.id
          ? payload.id
          : '';
    const target = callId ? state.toolCallsById.get(callId) : undefined;
    if (target) {
      const outStr = extractTextFromContent(payload.output).trim();
      const execRow = state.execRows.find((row) => row.tool === target);
      const scriptFailed = execRow !== undefined && /^Script failed\b/i.test(outStr);
      if (execRow) {
        if (/^Script running\b/i.test(outStr)) execRow.background = true;
        else execRow.open = false;
        if (scriptFailed) execRow.failed = true;
        if (execRow.upgraded) {
          // The row already shows the script's first command. A script that then failed must
          // not stay green: mark it and keep the failure text after the command's output.
          if (scriptFailed) {
            target.status = 'error';
            target.output = truncateMiddle([target.output ?? '', outStr].filter(Boolean).join('\n\n'), MAX_TOOL_OUTPUT_CHARS);
          }
          return;
        }
      }
      if (outStr) {
        target.output = truncateText(outStr, MAX_TOOL_OUTPUT_CHARS);
      }
      const isErr =
        payload.is_error === true ||
        payload.status === 'error' ||
        payload.status === 'failed' ||
        scriptFailed;
      target.status = isErr ? 'error' : 'done';
    }
  }
}


export function parseCodexJsonlContent(
  rawContent: string,
  sessionId: string,
  updatedAt: number,
): ChatTranscript {
  const state = createCodexParseState();
  for (const rawLine of rawContent.split(/\r?\n/)) {
    applyCodexJsonlLine(state, rawLine);
  }
  return finalizeLinearTranscript('codex', state.messages, { model: state.currentModel, effort: state.currentEffort }, sessionId, updatedAt, false);
}


async function searchCodexFileRecursive(dir: string, sessionId: string): Promise<string | null> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }

  // Sort reverse so newest date folders (YYYY/MM/DD) are checked first
  entries.sort((a, b) => b.name.localeCompare(a.name));

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isFile()) {
      if (entry.name.endsWith('.jsonl') && entry.name.includes(sessionId)) {
        return fullPath;
      }
    } else if (entry.isDirectory()) {
      const found = await searchCodexFileRecursive(fullPath, sessionId);
      if (found) return found;
    }
  }
  return null;
}


async function findCodexSessionFile(
  sessionValue: string,
  kind: string | undefined,
  codexSessionsDir: string,
): Promise<string | null> {
  if (kind === 'path' && (await fileExists(sessionValue))) {
    return sessionValue;
  }

  // Even if kind wasn't 'path', if sessionValue is a direct existing file path, accept it
  if (sessionValue.endsWith('.jsonl') && (await fileExists(sessionValue))) {
    return sessionValue;
  }

  const cacheKey = `${codexSessionsDir}\0${sessionValue}`;
  const cached = codexPathCache.get(cacheKey);
  if (cached && (await fileExists(cached))) {
    return cached;
  }

  const dayFolders = codexDayFoldersForThreadId(sessionValue);
  if (dayFolders) {
    const inDay = await findCodexFileInDayFolders(codexSessionsDir, sessionValue, dayFolders);
    if (inDay) {
      codexPathCache.set(cacheKey, inDay);
      return inDay;
    }
    // Usually the session has no file yet (Codex writes it at the first prompt): do not walk every
    // date folder on each poll, only now and then in case the file landed outside its days.
    const lastWalk = codexWalkMissCache.get(cacheKey);
    if (lastWalk !== undefined && Date.now() - lastWalk < CODEX_V7_WALK_RETRY_MS) {
      return null;
    }
    codexWalkMissCache.set(cacheKey, Date.now());
  }

  const found = await searchCodexFileRecursive(codexSessionsDir, sessionValue);
  if (found) {
    codexPathCache.set(cacheKey, found);
    codexWalkMissCache.delete(cacheKey);
  }
  return found;
}


const CODEX_THREAD_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CODEX_V7_WALK_RETRY_MS = 5 * 60 * 1000;

const codexWalkMissCache = new Map<string, number>();


/**
 * The date folders (`YYYY/MM/DD`) that can hold the rollout of a Codex thread whose id is a
 * UUIDv7: its first 48 bits are the creation time in UTC milliseconds, while the folder uses the
 * host's local date, so the UTC day and the days on either side. Null for any other id.
 */
export function codexDayFoldersForThreadId(id: string): string[] | null {
  if (!CODEX_THREAD_UUID_RE.test(id) || id[14] !== '7') return null;
  const ms = Number.parseInt(id.replace(/-/g, '').slice(0, 12), 16);
  if (!Number.isFinite(ms)) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  return [0, 1, -1].map((shift) => {
    const d = new Date(ms + shift * 86_400_000);
    return `${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}`;
  });
}


async function findCodexFileInDayFolders(root: string, id: string, folders: string[]): Promise<string | null> {
  const lower = id.toLowerCase();
  const hyphenSuffix = `-${lower}.jsonl`;
  const underscoreSuffix = `_${lower}.jsonl`;
  for (const rel of folders) {
    const dir = path.join(root, ...rel.split('/'));
    let names: string[];
    try {
      names = await fs.promises.readdir(dir);
    } catch {
      continue;
    }
    const hit = names.find((name) => {
      const n = name.toLowerCase();
      return n.endsWith(hyphenSuffix) || n.endsWith(underscoreSuffix);
    });
    if (hit) return path.join(dir, hit);
  }
  return null;
}


async function searchCodexSegmentRecursive(dir: string, segmentId: string): Promise<string | null> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  entries.sort((a, b) => b.name.localeCompare(a.name));
  const lower = segmentId.toLowerCase();
  const hyphenSuffix = `-${lower}.jsonl`;
  const underscoreSuffix = `_${lower}.jsonl`;
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isFile()) {
      const n = entry.name.toLowerCase();
      if (n.endsWith(hyphenSuffix) || n.endsWith(underscoreSuffix)) {
        return fullPath;
      }
    } else if (entry.isDirectory()) {
      const found = await searchCodexSegmentRecursive(fullPath, segmentId);
      if (found) return found;
    }
  }
  return null;
}


/**
 * Locates a specific Codex rollout segment by its trailing segment id (`-<id>.jsonl` for root
 * rollouts, `_<id>.jsonl` for paginated segments). Never matches a newer segment whose filename
 * merely starts with the root id (`-<id>_<newer>.jsonl`).
 */
async function findCodexRolloutBySegmentId(
  segmentId: string,
  codexSessionsDir: string,
): Promise<string | null> {
  const cacheKey = `${codexSessionsDir}\0seg\0${segmentId}`;
  const cached = codexPathCache.get(cacheKey);
  if (cached && (await fileExists(cached))) {
    return cached;
  }

  const dayFolders = codexDayFoldersForThreadId(segmentId);
  if (dayFolders) {
    const inDay = await findCodexFileInDayFolders(codexSessionsDir, segmentId, dayFolders);
    if (inDay) {
      codexPathCache.set(cacheKey, inDay);
      return inDay;
    }
    const lastWalk = codexWalkMissCache.get(cacheKey);
    if (lastWalk !== undefined && Date.now() - lastWalk < CODEX_V7_WALK_RETRY_MS) {
      return null;
    }
    codexWalkMissCache.set(cacheKey, Date.now());
  }

  const found = await searchCodexSegmentRecursive(codexSessionsDir, segmentId);
  if (found) {
    codexPathCache.set(cacheKey, found);
    codexWalkMissCache.delete(cacheKey);
  }
  return found;
}


/** Codex's sub-agent markers in session_meta (`source: {subagent: …}`, `thread_source: "subagent"`). */
const CODEX_SUBAGENT_META_RE = /"source"\s*:\s*\{\s*"subagent"\s*:|"thread_source"\s*:\s*"subagent"/;

/** How much of a rollout's first line is read: its folder and sub-agent markers come early in it. */
const CODEX_HEAD_READ_BYTES = 4096;


/**
 * When a Codex rollout was last written. Codex keeps the file open while the session runs, and on Windows its
 * modified time then stays at creation (often even after it is closed), while the change time follows every append.
 * Elsewhere the modified time follows appends, and the change time also moves on chmod, renames and restores.
 */
function codexFileRecencyMs(stat: fs.Stats): number {
  return process.platform === 'win32' ? Math.max(stat.mtimeMs, stat.ctimeMs) : stat.mtimeMs;
}


interface CodexSessionHead {
  cwd: string | null;
  subagent: boolean;
  /** For a sub-agent: the thread that spawned it. */
  parentId: string | null;
}


/**
 * A Codex rollout's folder, and whether it is a sub-agent's thread. Codex's multi-agent mode writes each spawned
 * agent to its own rollout in the same folder, starting with a copy of the conversation that spawned it: such a
 * file matches the pane's screen and is newer, but the pane shows the session that spawned it.
 */
async function readCodexSessionHead(filePath: string, stat: fs.Stats): Promise<CodexSessionHead> {
  const cached = sessionHeadCwdCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return { cwd: cached.cwd, subagent: cached.subagent === true, parentId: cached.parentId ?? null };
  }

  const head = await readFileHead(filePath, stat.size, CODEX_HEAD_READ_BYTES);
  let cwd: string | null = null;
  let subagent = false;
  let parentId: string | null = null;
  for (const rawLine of head.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const entry = JSON.parse(line) as Record<string, unknown>;
      if (entry.type === 'session_meta' && entry.payload && typeof entry.payload === 'object') {
        const payload = entry.payload as Record<string, unknown>;
        const rawCwd = payload.cwd;
        if (typeof rawCwd === 'string' && rawCwd.trim()) {
          cwd = rawCwd.trim();
        }
        const source = asRecord(payload.source);
        subagent = (source !== null && 'subagent' in source) || payload.thread_source === 'subagent';
        if (subagent) {
          const spawn = asRecord(asRecord(source?.subagent)?.thread_spawn);
          parentId =
            nonEmptyString(payload.parent_thread_id) ??
            nonEmptyString(spawn?.parent_thread_id) ??
            nonEmptyString(payload.forked_from_id) ??
            null;
        }
        break;
      }
    } catch {
      if (line.includes('"session_meta"')) {
        // Longer than the head read: the markers come early in the line.
        subagent = CODEX_SUBAGENT_META_RE.test(line);
        if (subagent) {
          parentId =
            /"parent_thread_id"\s*:\s*"([^"\\]+)"/.exec(line)?.[1] ??
            /"forked_from_id"\s*:\s*"([^"\\]+)"/.exec(line)?.[1] ??
            null;
        }
        const m = /"cwd"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(line);
        if (m) {
          try {
            const decoded = JSON.parse(`"${m[1]}"`) as string;
            if (decoded.trim()) cwd = decoded.trim();
          } catch {
            if (m[1].trim()) cwd = m[1].trim();
          }
        }
        break;
      }
    }
  }

  sessionHeadCwdCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, cwd, subagent, parentId });
  return { cwd, subagent, parentId };
}


export function extractCodexStatusBarCwd(visibleText?: string): string | null {
  if (!visibleText) return null;
  const lines = visibleText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const start = Math.max(0, lines.length - 14);
  for (let i = lines.length - 1; i >= start; i--) {
    const line = lines[i];
    if (!line.includes('·')) continue;
    const segments = line.split('·').map((s) => s.trim()).filter(Boolean);
    if (segments.length < 2) continue;
    for (let s = 1; s < segments.length; s++) {
      const seg = segments[s];
      if (
        seg === '~' ||
        /^~[/\\]/.test(seg) ||
        /^[A-Za-z]:[/\\]/.test(seg) ||
        (/^\/[^/\s]/.test(seg) && !/^\/(?:model|resume|help|compact|clear|status|diff|review)\b/i.test(seg))
      ) {
        if (seg === '~') {
          return os.homedir();
        }
        if (seg.startsWith('~/') || seg.startsWith('~\\')) {
          return path.join(os.homedir(), seg.slice(2));
        }
        return seg;
      }
    }
  }
  return null;
}


async function readCodexSessionIdFromHead(filePath: string, size: number): Promise<string | null> {
  const head = await readFileHead(filePath, size, 4096);
  for (const rawLine of head.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const entry = JSON.parse(line) as Record<string, unknown>;
      if (entry.type === 'session_meta' && entry.payload && typeof entry.payload === 'object') {
        const rawId = (entry.payload as Record<string, unknown>).id;
        if (typeof rawId === 'string' && rawId.trim()) {
          return rawId.trim();
        }
        break;
      }
    } catch {
      if (line.includes('"session_meta"')) {
        const m = /"id"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(line);
        if (m) {
          try {
            const decoded = JSON.parse(`"${m[1]}"`) as string;
            if (decoded.trim()) return decoded.trim();
          } catch {
            if (m[1].trim()) return m[1].trim();
          }
        }
        break;
      }
    }
  }
  return null;
}


const CODEX_HISTORY_BASE_THREAD_RE =
  /"history_base"\s*:\s*\{[^{}]*?"thread_id"\s*:\s*"([^"]+)"/;

const CODEX_HISTORY_BASE_HEAD_BYTES = 64 * 1024;

const MAX_CODEX_HISTORY_BASE_HOPS = 4;


function extractCodexHistoryBaseId(firstLine: string): string | null {
  const line = firstLine.trim();
  if (!line || !line.includes('"session_meta"') || !line.includes('"history_base"')) {
    return null;
  }
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (parsed.type === 'session_meta') {
      const id = nonEmptyString(asRecord(asRecord(parsed.payload)?.history_base)?.thread_id);
      return id ?? null;
    }
  } catch {
    // Fall back to regex if a large line 1 was truncated
  }
  return CODEX_HISTORY_BASE_THREAD_RE.exec(line)?.[1]?.trim() || null;
}


function firstLineOf(text: string): string {
  const nl = text.indexOf('\n');
  return nl === -1 ? text : text.slice(0, nl);
}


function readOrParseCodexFile(
  filePath: string,
  sessionId: string,
): Promise<ChatTranscript | null> {
  return coalesceLocalTranscriptRead(filePath, (stat) =>
    parseCodexFileAtStat(filePath, sessionId, stat),
  );
}


async function parseCodexFileAtStat(
  filePath: string,
  sessionId: string,
  stat: fs.Stats,
): Promise<ChatTranscript | null> {
  // One rollout is asked for by herdr's session id or by its file name (a folder scan). The parse is the same
  // either way; the name is the caller's, so neither a cache hit nor an append depends on who read it first.
  const cached = transcriptCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return sessionId && cached.transcript.sessionId !== sessionId
      ? { ...cached.transcript, sessionId }
      : cached.transcript;
  }

  const resolvedSessionId =
    sessionId ||
    (await readCodexSessionIdFromHead(filePath, stat.size)) ||
    path.basename(filePath, '.jsonl');

  const inc = codexIncrementalCache.get(filePath);
  if (inc) {
    try {
      const chunk = await readIncrementalAppendChunk(filePath, stat.size, inc);
      if (chunk && inc.size === chunk.fromSize) {
        for (const line of chunk.linesToApply) {
          applyCodexJsonlLine(inc.state, line);
        }
        pruneCodexParseState(inc.state);
        inc.mtimeMs = stat.mtimeMs;
        inc.size = stat.size;
        inc.nextReadOffset = chunk.nextReadOffset;
        inc.anchorBytes = chunk.anchorBytes;

        const transcript = finalizeLinearTranscript(
          'codex',
          inc.state.messages,
          { model: inc.state.currentModel, effort: inc.state.currentEffort },
          resolvedSessionId,
          Math.round(stat.mtimeMs),
          true,
        );
        transcriptCache.set(filePath, {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          transcript,
          continuedInSessionId: null,
          historyBaseThreadId: inc.historyBaseThreadId,
          titles: new Set(),
        });
        return transcript;
      }
    } catch {
      codexIncrementalCache.delete(filePath);
    }
  }

  let raw: string;
  let truncatedHead: boolean;
  try {
    const tail = await readTailUtf8(filePath, stat.size);
    raw = tail.text;
    truncatedHead = tail.truncatedHead;
  } catch {
    return null;
  }

  let state = createCodexParseState();
  for (const line of raw.split(/\r?\n/)) {
    applyCodexJsonlLine(state, line);
  }
  // Codex rollout JSONL files can be ~60% encrypted reasoning blobs; if a 3 MB tail read
  // truncated earlier history and yielded fewer than MAX_MESSAGES visible messages, expand
  // once to 16 MB so long/resumed sessions show their full recent conversation.
  if (
    truncatedHead &&
    stat.size > MAX_TAIL_READ_BYTES &&
    state.messages.filter(isVisibleChatMessage).length < MAX_MESSAGES
  ) {
    try {
      const expanded = await readTailUtf8(
        filePath,
        stat.size,
        MAX_CODEX_EXPANDED_TAIL_READ_BYTES,
      );
      raw = expanded.text;
      truncatedHead = expanded.truncatedHead;
      state = createCodexParseState();
      for (const line of raw.split(/\r?\n/)) {
        applyCodexJsonlLine(state, line);
      }
    } catch {
      // Keep the 3 MB parse result if expanded read fails
    }
  }
  pruneCodexParseState(state);

  const historyBaseThreadId: string | null | undefined = truncatedHead
    ? undefined
    : extractCodexHistoryBaseId(firstLineOf(raw));

  const cursor = computeInitialIncrementalCursor(raw, stat.size, truncatedHead);
  if (cursor) {
    codexIncrementalCache.set(filePath, {
      sessionId: resolvedSessionId,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      nextReadOffset: cursor.nextReadOffset,
      anchorBytes: cursor.anchorBytes,
      historyBaseThreadId,
      state,
    });
  } else {
    codexIncrementalCache.delete(filePath);
  }

  const transcript = finalizeLinearTranscript(
    'codex',
    state.messages,
    { model: state.currentModel, effort: state.currentEffort },
    resolvedSessionId,
    Math.round(stat.mtimeMs),
    Boolean(cursor),
  );

  transcriptCache.set(filePath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    transcript,
    continuedInSessionId: null,
    historyBaseThreadId,
    titles: new Set(),
  });

  return transcript;
}


async function getCodexHistoryBaseIdForFile(filePath: string): Promise<string | null> {
  const cached = transcriptCache.get(filePath);
  if (cached && cached.historyBaseThreadId !== undefined) {
    return cached.historyBaseThreadId;
  }
  let size = cached?.size ?? 0;
  if (size <= 0) {
    try {
      size = (await fs.promises.stat(filePath)).size;
    } catch {
      return null;
    }
  }
  const head = await readFileHead(filePath, size, CODEX_HISTORY_BASE_HEAD_BYTES);
  const id = extractCodexHistoryBaseId(firstLineOf(head));
  if (cached) cached.historyBaseThreadId = id;
  const inc = codexIncrementalCache.get(filePath);
  if (inc) inc.historyBaseThreadId = id;
  return id;
}


/**
 * Reads a Codex rollout and, when Codex paginated a long session into multiple segments
 * (`session_meta.history_base.thread_id`), stitches preceding segments until `MAX_MESSAGES`
 * recent messages are assembled.
 */
async function readCodexWithHistoryBase(
  filePath: string,
  sessionId: string,
  codexSessionsDir: string,
): Promise<ChatTranscript | null> {
  const latest = await readOrParseCodexFile(filePath, sessionId);
  if (!latest || latest.messages.length >= MAX_MESSAGES) {
    return latest;
  }

  const visited = new Set<string>([
    process.platform === 'win32' ? filePath.toLowerCase() : filePath,
  ]);
  const olderSegments: ChatTranscript[] = [];
  let totalMessages = latest.messages.length;
  let currentPath = filePath;

  for (let hop = 1; hop <= MAX_CODEX_HISTORY_BASE_HOPS && totalMessages < MAX_MESSAGES; hop++) {
    const prevId = await getCodexHistoryBaseIdForFile(currentPath);
    if (!prevId) break;
    const prevPath = await findCodexRolloutBySegmentId(prevId, codexSessionsDir);
    if (!prevPath) break;
    const key = process.platform === 'win32' ? prevPath.toLowerCase() : prevPath;
    if (visited.has(key)) break;
    visited.add(key);

    const prevTranscript = await readOrParseCodexFile(
      prevPath,
      path.basename(prevPath, '.jsonl'),
    );
    if (!prevTranscript) break;
    if (prevTranscript.messages.length > 0) {
      olderSegments.push(prevTranscript);
      totalMessages += prevTranscript.messages.length;
    }
    currentPath = prevPath;
  }

  if (olderSegments.length === 0) {
    return latest;
  }

  // Prepend older segments oldest-first, prefixing their message IDs so React keys never collide
  // with the newest segment's sequential IDs (`codex-u-1`, `codex-a-1`, ...).
  const merged: ChatMessage[] = [];
  for (let i = olderSegments.length - 1; i >= 0; i--) {
    const hop = i + 1;
    for (const msg of olderSegments[i].messages) {
      merged.push({ ...msg, id: `hb${hop}:${msg.id}` });
    }
  }
  merged.push(...latest.messages);

  const capped = merged.length > MAX_MESSAGES ? merged.slice(-MAX_MESSAGES) : merged;
  const settings =
    latest.settings ?? olderSegments.find((seg) => seg.settings)?.settings;

  return {
    ...latest,
    messages: capped,
    lastPreview: latest.lastPreview || computeLastPreview(capped),
    ...(settings ? { settings } : {}),
  };
}


async function collectRecentCodexFiles(
  dir: string,
  out: Array<{ fullPath: string; stat: fs.Stats }>,
  limit: number,
): Promise<void> {
  if (out.length >= limit) return;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  // Sort reverse so newest date folders (YYYY/MM/DD) and rollout files are visited first
  entries.sort((a, b) => b.name.localeCompare(a.name));

  for (const entry of entries) {
    if (out.length >= limit) return;
    const fullPath = path.join(dir, entry.name);
    if (entry.isFile()) {
      if (!entry.name.endsWith('.jsonl')) continue;
      try {
        const stat = await fs.promises.stat(fullPath);
        if (stat.size > 0) {
          out.push({ fullPath, stat });
        }
      } catch {
        // Ignore unreadable file
      }
    } else if (entry.isDirectory()) {
      await collectRecentCodexFiles(fullPath, out, limit);
    }
  }
}


export async function findCodexSessionFileByCwd(
  cwd: string,
  codexSessionsDir: string,
  visibleText?: string,
  opts?: { requireVisibleMatch?: boolean },
): Promise<string | null> {
  return (await locateCodexSessionByCwd(cwd, codexSessionsDir, visibleText, opts))?.path ?? null;
}


/**
 * The Codex session a pane without a session id most likely shows, and whether the screen itself
 * shows it (`screen`) or it is only the folder's most recent session (a guess).
 */
async function locateCodexSessionByCwd(
  cwd: string,
  codexSessionsDir: string,
  visibleText?: string,
  opts?: { requireVisibleMatch?: boolean },
): Promise<{ path: string; screen: boolean } | null> {
  const screenMatch = (p: string | null) => (p ? { path: p, screen: true } : null);
  const targetCwd = normalizeFsPath(cwd);
  const statusBarCwdRaw = extractCodexStatusBarCwd(visibleText);
  const statusBarCwd = statusBarCwdRaw ? normalizeFsPath(statusBarCwdRaw) : '';
  if (!targetCwd && !statusBarCwd && !(visibleText && visibleText.trim())) return null;

  if (visibleText !== undefined && isFreshCodexScreen(visibleText)) {
    return null;
  }
  // Picker rows are titles from other sessions, not evidence of a completed switch.
  if (isCodexSessionPickerScreen(visibleText)) {
    return null;
  }

  // Scan across all date directories (up to MAX_CODEX_SCAN_FILES) BEFORE sorting by the last write so
  // sessions created weeks/months ago and just resumed via `/resume` rise to the top!
  const collected: Array<{ fullPath: string; stat: fs.Stats }> = [];
  await collectRecentCodexFiles(codexSessionsDir, collected, MAX_CODEX_SCAN_FILES);
  if (collected.length === 0) return null;

  collected.sort((a, b) => codexFileRecencyMs(b.stat) - codexFileRecencyMs(a.stat));

  const hasVisibleText = Boolean(visibleText && visibleText.trim());
  const triedForVisible = new Set<string>();

  const matchVisibleFromList = async (
    list: Array<{ fullPath: string; stat: fs.Stats }>,
    limit: number,
  ): Promise<string | null> => {
    if (!hasVisibleText || !visibleText) return null;
    let checked = 0;
    for (const cand of list) {
      if (checked >= limit) break;
      if (triedForVisible.has(cand.fullPath)) continue;
      triedForVisible.add(cand.fullPath);
      checked++;
      const transcript = await readOrParseCodexFile(
        cand.fullPath,
        path.basename(cand.fullPath, '.jsonl'),
      );
      if (transcript && transcriptMatchesVisibleText(transcript, visibleText, CODEX_VISIBLE_CHROME_FILTER)) {
        return cand.fullPath;
      }
    }
    return null;
  };

  // Partition candidates by preferred CWDs (status bar CWD first because `/resume` updates it
  // immediately even when the outer shell pane.cwd stayed at the launch directory).
  const statusBarMatching: Array<{ fullPath: string; stat: fs.Stats }> = [];
  const paneCwdMatching: Array<{ fullPath: string; stat: fs.Stats }> = [];
  const sessions: Array<{ fullPath: string; stat: fs.Stats }> = [];
  for (const cand of collected) {
    const head = await readCodexSessionHead(cand.fullPath, cand.stat);
    // A sub-agent's thread copies the conversation that spawned it: it matches the screen, but the pane shows
    // the session that spawned it.
    if (head.subagent) continue;
    sessions.push(cand);
    const metaCwd = head.cwd;
    if (!metaCwd) continue;
    const normMeta = normalizeFsPath(metaCwd);
    if (statusBarCwd && normMeta === statusBarCwd) {
      statusBarMatching.push(cand);
    }
    if (targetCwd && normMeta === targetCwd) {
      paneCwdMatching.push(cand);
    }
  }

  // Tier 1: Exact visibleText match within status-bar CWD, then pane.cwd
  if (hasVisibleText) {
    if (statusBarMatching.length > 0) {
      const hit = await matchVisibleFromList(
        statusBarMatching,
        MAX_CODEX_CWD_VISIBLE_MATCH_CANDIDATES,
      );
      if (hit) return screenMatch(hit);
    }
    if (paneCwdMatching.length > 0 && targetCwd !== statusBarCwd) {
      const hit = await matchVisibleFromList(
        paneCwdMatching,
        MAX_CODEX_CWD_VISIBLE_MATCH_CANDIDATES,
      );
      if (hit) return screenMatch(hit);
    }
    // Tier 2: Cross-CWD `/resume` match across the most recently updated Codex sessions globally
    const globalHit = await matchVisibleFromList(
      sessions,
      MAX_CODEX_GLOBAL_VISIBLE_MATCH_CANDIDATES,
    );
    if (globalHit) return screenMatch(globalHit);
  }

  if (opts?.requireVisibleMatch) {
    return null;
  }

  // Tier 3: Fresh mtime fallback — prefer statusBarCwd when Codex's status bar indicates a
  // cross-CWD resumed session, and never fall back to a stale pane.cwd file when statusBarCwd
  // explicitly points to a different directory.
  if (statusBarCwd && statusBarCwd !== targetCwd) {
    const newestStatusBar = statusBarMatching[0];
    if (newestStatusBar && Date.now() - codexFileRecencyMs(newestStatusBar.stat) < CWD_FALLBACK_MAX_AGE_MS) {
      const transcript = await readOrParseCodexFile(
        newestStatusBar.fullPath,
        path.basename(newestStatusBar.fullPath, '.jsonl'),
      );
      if (transcript && transcript.messages.length >= 1) {
        return { path: newestStatusBar.fullPath, screen: false };
      }
    }
    return null;
  }

  const newest = paneCwdMatching[0];
  if (newest && Date.now() - codexFileRecencyMs(newest.stat) < CWD_FALLBACK_MAX_AGE_MS) {
    const transcript = await readOrParseCodexFile(
      newest.fullPath,
      path.basename(newest.fullPath, '.jsonl'),
    );
    if (transcript && transcript.messages.length >= 1) {
      return { path: newest.fullPath, screen: false };
    }
  }

  return null;
}


export async function readCodexTranscript(
  sessionValue: string,
  kind?: string,
  opts?: TranscriptReaderOptions,
): Promise<ChatTranscript | null> {
  const codexSessionsDir =
    opts?.codexSessionsDir ?? path.join(os.homedir(), '.codex', 'sessions');

  let filePath = await findCodexSessionFile(sessionValue, kind, codexSessionsDir);
  if (!filePath) return null;

  let sessionId =
    kind === 'path' || sessionValue.endsWith('.jsonl')
      ? path.basename(filePath, '.jsonl')
      : sessionValue;

  // Spawned agents start sessions of their own, so the id reported can be a sub-agent's thread: the pane shows
  // the session that spawned it. With no parent to be found, nothing (the screen route decides instead).
  for (let hop = 0; ; hop++) {
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(filePath);
    } catch {
      return null;
    }
    const head = await readCodexSubagentHead(filePath, stat);
    if (!head.subagent) break;
    if (hop >= MAX_CODEX_SUBAGENT_HOPS || !head.parentId) return null;
    const parentPath = await findCodexSessionFile(head.parentId, 'id', codexSessionsDir);
    if (!parentPath) return null;
    filePath = parentPath;
    sessionId = head.parentId;
  }
  return readCodexWithHistoryBase(filePath, sessionId, codexSessionsDir);
}


/** Sub-agents can spawn agents too; past a few levels the chain is not followed. */
const MAX_CODEX_SUBAGENT_HOPS = 4;


/**
 * Whether a rollout is a sub-agent's thread, and its parent. The first line never changes, so it is read once per
 * file (again only if the file is created anew) and shared by overlapping reads; appends cost nothing.
 */
const codexSubagentHeads = new Map<string, { birthtimeMs: number; head: Promise<CodexSessionHead> }>();

const MAX_CODEX_SUBAGENT_HEADS = 2000;


function readCodexSubagentHead(filePath: string, stat: fs.Stats): Promise<CodexSessionHead> {
  const known = codexSubagentHeads.get(filePath);
  if (known && known.birthtimeMs === stat.birthtimeMs) return known.head;
  const head = readCodexSessionHead(filePath, stat);
  // Only a full head read is final: a file Codex is still writing its first line to is read again next time.
  if (stat.size < CODEX_HEAD_READ_BYTES) return head;
  codexSubagentHeads.set(filePath, { birthtimeMs: stat.birthtimeMs, head });
  if (codexSubagentHeads.size > MAX_CODEX_SUBAGENT_HEADS) {
    const oldest = codexSubagentHeads.keys().next().value;
    if (oldest !== undefined) codexSubagentHeads.delete(oldest);
  }
  return head;
}


/**
 * The session file a pane's screen last matched, per pane and folder: a screen that shows nothing
 * matchable for a moment (a long diff, live command output) keeps its chat instead of falling to
 * a guess or to terminal text.
 */
const codexPaneScreenMatches = new Map<string, { cwd: string; path: string }>();

const MAX_CODEX_PANE_SCREEN_MATCHES = 200;


function codexSessionsDirOf(opts?: TranscriptReaderOptions): string {
  return opts?.codexSessionsDir ?? path.join(os.homedir(), '.codex', 'sessions');
}


/** Per live pane: a new process or terminal in the same pane id starts over. */
function codexPaneMatchKey(opts: TranscriptReaderOptions | undefined, pane?: HerdrPane): string | null {
  const paneId = pane?.pane_id ?? pane?.id;
  if (!pane || !paneId) return null;
  const terminal =
    typeof pane.terminal_id === 'string' || typeof pane.terminal_id === 'number' ? String(pane.terminal_id) : '';
  return [codexSessionsDirOf(opts), paneId, String(pane.pid ?? ''), terminal].join('\0');
}


/** The pane shows a new session now: forget the session its screen matched before. */
function forgetCodexPaneScreenMatch(opts: TranscriptReaderOptions | undefined, pane?: HerdrPane): void {
  const key = codexPaneMatchKey(opts, pane);
  if (key) codexPaneScreenMatches.delete(key);
}


export async function readCodexTranscriptByCwd(
  cwd: string,
  opts?: TranscriptReaderOptions,
  pane?: HerdrPane,
): Promise<ChatTranscript | null> {
  const codexSessionsDir = codexSessionsDirOf(opts);
  const visibleText = opts?.visibleText;
  const stickyKey = codexPaneMatchKey(opts, pane);
  const folder = normalizeFsPath(cwd);

  // A new session's welcome screen: whatever this pane showed before is over.
  if (visibleText?.trim() && isFreshCodexScreen(visibleText)) {
    forgetCodexPaneScreenMatch(opts, pane);
    return null;
  }
  // A /resume or /fork picker lists other sessions: it says nothing about this pane's session
  // (the server keeps showing the pane's previous chat meanwhile), so neither answer nor forget.
  if (isCodexSessionPickerScreen(visibleText)) return null;

  const found = await locateCodexSessionByCwd(cwd, codexSessionsDir, visibleText, {
    requireVisibleMatch: opts?.sharedCwd === true,
  });
  let filePath: string | null = null;
  if (found?.screen) {
    filePath = found.path;
    if (stickyKey) {
      codexPaneScreenMatches.delete(stickyKey);
      codexPaneScreenMatches.set(stickyKey, { cwd: folder, path: found.path });
      while (codexPaneScreenMatches.size > MAX_CODEX_PANE_SCREEN_MATCHES) {
        const oldest = codexPaneScreenMatches.keys().next().value;
        if (oldest === undefined) break;
        codexPaneScreenMatches.delete(oldest);
      }
    }
  } else {
    // Nothing on screen names a session right now: this pane's own last match (in this same
    // folder) beats a guess.
    const remembered = stickyKey ? codexPaneScreenMatches.get(stickyKey) : undefined;
    if (remembered && remembered.cwd === folder && (await fileExists(remembered.path))) {
      filePath = remembered.path;
    } else {
      filePath = found?.path ?? null;
    }
  }
  if (!filePath) return null;

  return readCodexWithHistoryBase(
    filePath,
    path.basename(filePath, '.jsonl'),
    codexSessionsDir,
  );
}


registerCacheReset(() => {
  codexPathCache.clear();
  codexIncrementalCache.clear();
  codexWalkMissCache.clear();
  codexSubagentHeads.clear();
  codexPaneScreenMatches.clear();
});

const CODEX_VISIBLE_CHROME_FILTER: VisibleChromeFilter = {
  stripChrome(visibleText: string): string {
    const lines = visibleText.split(/\r?\n/);
    const chrome = codexChromeMask(lines);
    return lines
      .filter((raw, i) => {
        if (chrome[i]) return false;
        // The empty composer's rotating suggestion ("› Explain this codebase") is nobody's prompt.
        const prompt = /^\s*[›❯>]\s*(.*)$/.exec(stripBoxEdges(raw));
        return !(prompt && CODEX_PLACEHOLDER_PROMPT_RE.test(prompt[1].trim()));
      })
      .join('\n');
  },
  isPlaceholderPrompt(prompt: string): boolean {
    return CODEX_PLACEHOLDER_PROMPT_RE.test(prompt);
  },
};

export const codexAdapter: TranscriptAdapter = {
  id: 'codex',
  match: (agentName: string) => agentName === 'codex' || agentName.includes('codex'),
  visibleTextMode: 'always',
  isFreshScreen: isFreshCodexScreen,
  isSessionPickerScreen: isCodexSessionPickerScreen,
  read: async (pane: HerdrPane, opts?: TranscriptReaderOptions): Promise<ChatTranscript | null> => {
    const agentSession = pane.agent_session;
    const value = typeof agentSession?.value === 'string' ? agentSession.value.trim() : '';
    // A positively identified welcome banner means a new conversation, even when Herdr still
    // reports the previous session's metadata.
    if (opts?.visibleText?.trim() && isFreshCodexScreen(opts.visibleText)) {
      forgetCodexPaneScreenMatch(opts, pane);
      return null;
    }
    if (value) {
      const bySession = await readCodexTranscript(value, agentSession?.kind, opts);
      // If the user ran `/resume` inside Codex, Herdr's cached `agent_session` may still point
      // to the original session while the live terminal shows the resumed session. Prefer a
      // strictly visibleText-matched session when the cached session no longer matches screen.
      if (
        opts?.visibleText &&
        opts.visibleText.trim() &&
        !isFreshCodexScreen(opts.visibleText) &&
        (!bySession || !transcriptMatchesVisibleText(bySession, opts.visibleText, CODEX_VISIBLE_CHROME_FILTER))
      ) {
        const codexSessionsDir =
          opts?.codexSessionsDir ?? path.join(os.homedir(), '.codex', 'sessions');
        const resumedPath = await findCodexSessionFileByCwd(
          pane.cwd ?? '',
          codexSessionsDir,
          opts.visibleText,
          { requireVisibleMatch: true },
        );
        if (resumedPath) {
          const resumed = await readCodexWithHistoryBase(
            resumedPath,
            path.basename(resumedPath, '.jsonl'),
            codexSessionsDir,
          );
          if (resumed) return resumed;
        }
      }
      if (bySession) return bySession;
    }
    if (pane.cwd || (opts?.visibleText && opts.visibleText.trim())) {
      return readCodexTranscriptByCwd(pane.cwd ?? '', opts, pane);
    }
    return null;
  },
};
