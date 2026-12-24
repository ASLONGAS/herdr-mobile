import fs from 'node:fs';
import path from 'node:path';
import type {
  CachedHeadCwd,
  CachedTranscriptEntry,
  ChatMessage,
  ChatSettings,
  ChatToolCall,
  ChatTranscript,
  IncrementalTranscriptBase,
} from './types.js';

export const MAX_DIFF_INPUT_CHARS = 4000;

export const HORIZONTAL_DIVIDER_RE =
  /^[\s─━│┃┌┐└┘├┤┬┴┼═║╔╗╚╝╠╣╦╩╬╭╮╰╯▀▄█▌▐░▒▓▖▗▘▙▚▛▜▝▞▟▔▁\-_=~.*•·|/\\+`'"^]+$/;

/** A chat row for something that happened in a session rather than something said: a compaction, a rename. */
export function sessionEventMessage(
  id: string,
  tool: Omit<ChatToolCall, 'id'>,
  timestamp: string | undefined,
): ChatMessage {
  return { id, role: 'assistant', text: '', tools: [{ id: `${id}-event`, ...tool }], timestamp };
}

/**
 * The text of a reply that stopped early. Esc is "Interrupted", not an error; a failure keeps its error text and
 * isError.
 */
export function stoppedReplyText(
  text: string,
  interrupted: boolean,
  errorDetail: string | null,
): { text: string; isError: boolean } {
  if (errorDetail) {
    const formatted = formatErrorDisplayText(errorDetail);
    return { text: text ? `${text}\n\n${formatted}` : formatted, isError: true };
  }
  if (interrupted) return { text: text ? `${text}\n\nInterrupted` : 'Interrupted', isError: false };
  return { text, isError: false };
}

export interface UserShellRun {
  command: string;
  output: string;
  exitCode: number | null;
  cancelled?: boolean;
  timedOut?: boolean;
  truncated?: boolean;
  running?: boolean;
}

/** A command the user ran themselves (`!cmd`), as a Shell row. A non-zero exit is an error. */
export function userShellMessage(id: string, run: UserShellRun, timestamp: string | undefined): ChatMessage {
  const failedExit = run.exitCode !== null && run.exitCode !== 0;
  const output = [
    run.output.replace(/\r\n/g, '\n').trimEnd(),
    run.cancelled ? '[cancelled]' : run.timedOut ? '[timed out]' : failedExit ? `[exit code ${run.exitCode}]` : '',
    run.truncated ? '[output truncated]' : '',
  ]
    .filter(Boolean)
    .join('\n');
  const message = sessionEventMessage(
    id,
    {
      name: 'Shell',
      summary: collapseOneLine(run.command || 'command'),
      input: run.command ? truncateText(run.command, MAX_TOOL_INPUT_CHARS) : undefined,
      output: output ? truncateMiddle(output, MAX_TOOL_OUTPUT_CHARS) : undefined,
      status: run.running
        ? 'running'
        : run.cancelled || run.timedOut || failedExit
          ? 'error'
          : 'done',
    },
    timestamp,
  );
  return failedExit && !run.cancelled ? { ...message, isError: true } : message;
}

const cacheResetCallbacks: Array<() => void> = [];

/** Register a plugin-owned cache cleanup callback invoked by clearTranscriptCaches(). */
export function registerCacheReset(fn: () => void): void {
  cacheResetCallbacks.push(fn);
}

export function clearTranscriptCaches(): void {
  transcriptCache.clear();
  sessionHeadCwdCache.clear();
  localTranscriptReadInFlight.clear();
  for (const reset of cacheResetCallbacks) {
    reset();
  }
}

export interface LinearParseStateBase {
  messages: ChatMessage[];
  currentAssistant: ChatMessage | null;
  toolCallsById: Map<string, ChatToolCall>;
}

/**
 * Prunes a linear (non-branching) JSONL parse state when retained messages exceed the rolling cap.
 * Returns true if messages were trimmed so adapters can prune auxiliary indexes (e.g. Codex execRows).
 */
export function pruneLinearParseState(state: LinearParseStateBase): boolean {
  if (state.messages.length <= MAX_MESSAGES * 2) return false;
  const keepFrom = computeRetentionStart(state.messages);
  if (keepFrom <= 0) return false;
  state.messages = state.messages.slice(keepFrom);
  if (state.currentAssistant && !state.messages.includes(state.currentAssistant)) {
    state.currentAssistant = null;
  }
  pruneToolMap(state.messages, state.toolCallsById);
  return true;
}

export function finalizeLinearTranscript(
  source: ChatTranscript['source'],
  messages: ChatMessage[],
  rawSettings: ChatSettings | undefined,
  sessionId: string,
  updatedAt: number,
  cloneMessages: boolean,
): ChatTranscript {
  const filtered = messages.filter(isVisibleChatMessage);
  const capped = filtered.length > MAX_MESSAGES ? filtered.slice(-MAX_MESSAGES) : filtered;
  const outputMessages = cloneMessages ? cloneChatMessages(capped) : capped;
  const lastPreview = computeLastPreview(outputMessages);
  const lastActivityAt = resolveLastMessageTimestamp(outputMessages, updatedAt);
  const settings = rawSettings ? reportedSettings(rawSettings) : undefined;

  return {
    source,
    sessionId,
    messages: outputMessages,
    lastPreview,
    updatedAt: lastActivityAt,
    ...(settings ? { settings } : {}),
  };
}


export const MAX_MESSAGES = 80;

export const MAX_TOOL_INPUT_CHARS = 800;

export const MAX_QUESTION_TOOL_INPUT_CHARS = 4000;

export const MAX_TOOL_OUTPUT_CHARS = 1500;


export function getToolInputCharLimit(toolName: string): number {
  return /^(?:ask_user|AskUserQuestion|request_user_input|request_user_input_async|send_user_message|question)$/i.test(
    toolName.trim(),
  )
    ? MAX_QUESTION_TOOL_INPUT_CHARS
    : MAX_TOOL_INPUT_CHARS;
}

export const MAX_THINKING_CHARS = 1200;

export const MAX_PREVIEW_CHARS = 120;

export const MAX_TAIL_READ_BYTES = 3 * 1024 * 1024;

export const MAX_INCREMENTAL_DELTA_BYTES = 512 * 1024;

export const MAX_INCREMENTAL_RETAINED_MESSAGES = MAX_MESSAGES + 32;

export const INCREMENTAL_ANCHOR_BYTES = 64;

export const transcriptCache = new Map<string, CachedTranscriptEntry>();

export const sessionHeadCwdCache = new Map<string, CachedHeadCwd>();


// One local JSONL parse per file at a time: overlapping callers wait, re-stat, and then reuse the
// cache or incremental cursor instead of losing the cursor race and re-reading a 3-16 MB tail.
// Cached ChatTranscript objects are shared across polls that diff them with isDeepStrictEqual,
// so they must never be mutated after publishing.
const localTranscriptReadInFlight = new Map<string, Promise<void>>();


export async function coalesceLocalTranscriptRead<T>(
  filePath: string,
  read: (stat: fs.Stats) => Promise<T | null>,
): Promise<T | null> {
  for (;;) {
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(filePath);
      if (!stat.isFile()) return null;
    } catch {
      return null;
    }
    const flight = localTranscriptReadInFlight.get(filePath);
    if (flight) {
      await flight;
      continue;
    }
    const result = read(stat);
    const done = result.then(() => undefined, () => undefined);
    localTranscriptReadInFlight.set(filePath, done);
    try {
      return await result;
    } finally {
      if (localTranscriptReadInFlight.get(filePath) === done) {
        localTranscriptReadInFlight.delete(filePath);
      }
    }
  }
}

export const CWD_FALLBACK_MAX_AGE_MS = 12 * 3600 * 1000;

export const MAX_VISIBLE_MATCH_CANDIDATES = 5;


export function normalizeFsPath(p: string): string {
  const trimmed = p.trim();
  if (!trimmed) return '';
  let normalized = trimmed.replace(/[\\/]+/g, '/');
  if (normalized.length > 1 && !/^[a-zA-Z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, '');
  }
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}


export function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, Math.max(0, maxChars - 1)) + '…';
}


export function collapseOneLine(text: string, maxChars = 100): string {
  const cleaned = text.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  return truncateText(cleaned, maxChars);
}


export function serializeTruncated(value: unknown, maxChars: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  let str: string;
  if (typeof value === 'string') {
    str = value;
  } else {
    try {
      str = JSON.stringify(value, null, 2);
    } catch {
      str = String(value);
    }
  }
  const trimmed = str.trim();
  if (!trimmed) return undefined;
  return truncateText(trimmed, maxChars);
}


export function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === 'string') {
        parts.push(item);
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        if (typeof rec.text === 'string') {
          parts.push(rec.text);
        } else if (typeof rec.output === 'string') {
          parts.push(rec.output);
        } else if (typeof rec.content === 'string') {
          parts.push(rec.content);
        }
      }
    }
    return parts.join('\n');
  }
  if (content && typeof content === 'object') {
    const rec = content as Record<string, unknown>;
    if (typeof rec.text === 'string') return rec.text;
    try {
      return JSON.stringify(content);
    } catch {
      return String(content);
    }
  }
  return '';
}


export function parseMaybeJsonObject(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // Not valid JSON object
      }
    }
  }
  return null;
}


export function summarizeToolCall(name: string, rawInput: unknown): string {
  const input = parseMaybeJsonObject(rawInput);
  const lower = name.toLowerCase();

  if (input) {
    if (
      lower === 'bash' ||
      lower === 'exec' ||
      lower === 'exec_command' ||
      lower === 'shell_command' ||
      lower === 'powershell'
    ) {
      const desc = typeof input.description === 'string' && input.description.trim()
        ? input.description
        : typeof input.command === 'string' && input.command.trim()
          ? input.command
          : typeof input.cmd === 'string' && input.cmd.trim()
            ? input.cmd
            : '';
      if (desc) return collapseOneLine(desc);
    }

    if (
      lower === 'read' ||
      lower === 'view' ||
      lower === 'create' ||
      lower === 'edit' ||
      lower === 'write' ||
      lower === 'multiedit' ||
      lower === 'notebookedit'
    ) {
      const filePath =
        typeof input.file_path === 'string'
          ? input.file_path
          : typeof input.notebook_path === 'string'
            ? input.notebook_path
            : typeof input.path === 'string'
              ? input.path
              : '';
      if (filePath.trim()) {
        const cleaned = filePath.trim().replace(/[\\/]+$/, '');
        const base = cleaned.split(/[\\/]/).pop() || cleaned;
        return collapseOneLine(base);
      }
    }

    if (lower === 'grep' || lower === 'glob') {
      if (typeof input.pattern === 'string' && input.pattern.trim()) {
        return collapseOneLine(input.pattern);
      }
    }

    if (lower === 'webfetch' || lower === 'websearch') {
      const target =
        typeof input.url === 'string'
          ? input.url
          : typeof input.query === 'string'
            ? input.query
            : '';
      if (target.trim()) return collapseOneLine(target);
    }

    if (lower === 'agent' || lower === 'task') {
      const desc =
        typeof input.description === 'string'
          ? input.description
          : typeof input.prompt === 'string'
            ? input.prompt
            : '';
      if (desc.trim()) return collapseOneLine(desc);
    }

    // Fallback: first non-empty string value
    for (const val of Object.values(input)) {
      if (typeof val === 'string' && val.trim()) {
        return collapseOneLine(val);
      }
    }
  }

  if (typeof rawInput === 'string' && rawInput.trim()) {
    return collapseOneLine(rawInput);
  }

  return name;
}


const TRAILING_CITATION_DELIMS_RE = /\s*[”’」』】【\]]{2,}$/;


export function stripMarkdownForPreview(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, (m) => {
      const inner = m.replace(/^```[^\n]*\n?/, '').replace(/```$/, '').trim();
      return inner.split('\n')[0] ?? '';
    })
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*~]+/g, '')
    .replace(/(?<![A-Za-z0-9])_+|_+(?![A-Za-z0-9])/g, '')
    .replace(/^\s*[-*+>]\s+/gm, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(TRAILING_CITATION_DELIMS_RE, '')
    .trim();
}


export function extractErrorText(raw: unknown): string | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed || null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : '';
  const data =
    obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
      ? (obj.data as Record<string, unknown>)
      : null;

  const statusCode =
    typeof data?.statusCode === 'number'
      ? data.statusCode
      : typeof obj.statusCode === 'number'
        ? obj.statusCode
        : typeof obj.status === 'number'
          ? obj.status
          : null;

  const directMsg =
    (typeof data?.message === 'string' && data.message.trim()) ||
    (typeof obj.message === 'string' && obj.message.trim()) ||
    (typeof obj.errorMessage === 'string' && obj.errorMessage.trim()) ||
    (typeof obj.detail === 'string' && obj.detail.trim()) ||
    (typeof obj.reason === 'string' && obj.reason.trim()) ||
    '';

  if (directMsg) {
    if (statusCode && !directMsg.startsWith(String(statusCode))) {
      return `${statusCode} ${directMsg}`;
    }
    if (name && name !== 'Error' && !directMsg.toLowerCase().includes(name.toLowerCase())) {
      return `${name}: ${directMsg}`;
    }
    return directMsg;
  }

  if (obj.error !== undefined && obj.error !== raw) {
    const nested = extractErrorText(obj.error);
    if (nested) return nested;
  }

  if (name) return name;
  return null;
}


export function formatErrorDisplayText(rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return 'Error: Request failed';
  return /^error\b\s*[:\-]/i.test(trimmed) ? trimmed : `Error: ${trimmed}`;
}


export function computeLastPreview(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.text && msg.text.trim()) {
      const cleaned = stripMarkdownForPreview(msg.text);
      if (cleaned) {
        const preview = msg.isError ? formatErrorDisplayText(cleaned) : cleaned;
        const truncated = truncateText(preview, MAX_PREVIEW_CHARS);
        return truncated.endsWith('…')
          ? truncated.slice(0, -1).replace(TRAILING_CITATION_DELIMS_RE, '').trimEnd() + '…'
          : truncated;
      }
    }
    if (msg.tools && msg.tools.length > 0) {
      const lastTool = msg.tools[msg.tools.length - 1];
      const summary = `${lastTool.name}: ${lastTool.summary}`.trim();
      if (summary) {
        return truncateText(summary, MAX_PREVIEW_CHARS);
      }
    }
  }
  return '';
}


export function resolveLastMessageTimestamp(messages: ChatMessage[], fallbackMs: number): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const raw = messages[i].timestamp;
    if (!raw) continue;
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.round(parsed);
    }
  }
  return fallbackMs;
}


export function isVisibleChatMessage(m: ChatMessage): boolean {
  return (
    m.role === 'user' ||
    m.text.trim().length > 0 ||
    Boolean(m.thinking) ||
    Boolean(m.tools && m.tools.length > 0)
  );
}


export function cloneChatMessages(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((m) => ({
    ...m,
    ...(m.tools ? { tools: m.tools.map((t) => ({ ...t })) } : {}),
  }));
}


export function computeRetentionStart(messages: ChatMessage[]): number {
  let visibleCount = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isVisibleChatMessage(messages[i])) {
      visibleCount++;
      if (visibleCount >= MAX_INCREMENTAL_RETAINED_MESSAGES) {
        return i;
      }
    }
  }
  return 0;
}


export function pruneToolMap(
  messages: ChatMessage[],
  toolCallsById: Map<string, ChatToolCall>,
): void {
  const retainedTools = new Set<ChatToolCall>();
  for (const msg of messages) {
    if (msg.tools) {
      for (const tool of msg.tools) {
        retainedTools.add(tool);
      }
    }
  }
  for (const [id, tool] of toolCallsById) {
    if (!retainedTools.has(tool)) {
      toolCallsById.delete(id);
    }
  }
}


export async function readByteRange(
  filePath: string,
  offset: number,
  length: number,
): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(filePath, 'r');
    const buf = Buffer.allocUnsafe(length);
    let totalRead = 0;
    while (totalRead < length) {
      const { bytesRead } = await handle.read(
        buf,
        totalRead,
        length - totalRead,
        offset + totalRead,
      );
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    return totalRead === length ? buf : buf.subarray(0, totalRead);
  } finally {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
  }
}


export async function readTailUtf8(
  filePath: string,
  size: number,
  maxBytes = MAX_TAIL_READ_BYTES,
): Promise<{ text: string; truncatedHead: boolean }> {
  // Limit even whole-file reads to the stat snapshot; a later append belongs to the next poll.
  const start = Math.max(0, size - maxBytes);
  const buf = await readByteRange(filePath, start, size - start);
  const raw = buf.toString('utf8');
  if (start === 0) return { text: raw, truncatedHead: false };
  const nl = raw.indexOf('\n');
  const text = nl >= 0 ? raw.slice(nl + 1) : raw;
  return { text, truncatedHead: true };
}


export function isValidJsonObjectLine(trimmedLine: string): boolean {
  if (!trimmedLine) return false;
  try {
    const parsed = JSON.parse(trimmedLine) as unknown;
    return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed));
  } catch {
    return false;
  }
}


export function extractTrailingAnchorBytes(text: string): Buffer {
  if (!text) return Buffer.alloc(0);
  const sliceStart = Math.max(0, text.length - INCREMENTAL_ANCHOR_BYTES * 2);
  let tail = text.slice(sliceStart);
  if (sliceStart > 0 && tail.length > 0) {
    const firstCode = tail.charCodeAt(0);
    if (firstCode >= 0xdc00 && firstCode <= 0xdfff) {
      tail = tail.slice(1);
    }
  }
  const buf = Buffer.from(tail, 'utf8');
  return buf.length > INCREMENTAL_ANCHOR_BYTES
    ? Buffer.from(buf.subarray(buf.length - INCREMENTAL_ANCHOR_BYTES))
    : buf;
}


export function computeInitialIncrementalCursor(
  text: string,
  statSize: number,
  truncatedHead: boolean,
): { nextReadOffset: number; anchorBytes: Buffer } | null {
  if (!truncatedHead && Buffer.byteLength(text, 'utf8') !== statSize) {
    return null;
  }
  const lastNl = text.lastIndexOf('\n');
  const tail = lastNl >= 0 ? text.slice(lastNl + 1) : text;
  const trimmedTail = tail.trim();
  if (!trimmedTail || isValidJsonObjectLine(trimmedTail)) {
    return {
      nextReadOffset: statSize,
      anchorBytes: extractTrailingAnchorBytes(text),
    };
  }
  if (tail.includes('�')) {
    return null;
  }
  const tailByteLen = Buffer.byteLength(tail, 'utf8');
  const nextReadOffset = statSize - tailByteLen;
  if (nextReadOffset < 0) return null;
  const parsedPrefix = lastNl >= 0 ? text.slice(0, lastNl + 1) : '';
  return {
    nextReadOffset,
    anchorBytes: extractTrailingAnchorBytes(parsedPrefix),
  };
}


export async function readIncrementalAppendChunk(
  filePath: string,
  statSize: number,
  inc: IncrementalTranscriptBase,
): Promise<{
  fromSize: number;
  linesToApply: string[];
  appliedText: string;
  nextReadOffset: number;
  anchorBytes: Buffer;
} | null> {
  // Pane and preview reads may overlap. Capture one cursor and only apply the result
  // if no other reader has advanced the shared parser while this I/O was pending.
  const { size: fromSize, nextReadOffset: offset, anchorBytes: previousAnchor } = inc;
  if (statSize <= fromSize || offset > statSize) {
    return null;
  }
  const deltaLen = statSize - offset;
  if (deltaLen <= 0 || deltaLen > MAX_INCREMENTAL_DELTA_BYTES) {
    return null;
  }

  const anchorLen = Math.min(previousAnchor.length, offset);
  const readStart = offset - anchorLen;
  const totalLen = anchorLen + deltaLen;

  let buf: Buffer;
  try {
    buf = await readByteRange(filePath, readStart, totalLen);
  } catch {
    return null;
  }
  if (buf.length !== totalLen) {
    return null;
  }

  if (anchorLen > 0) {
    const actualAnchor = buf.subarray(0, anchorLen);
    const expectedAnchor = previousAnchor.subarray(previousAnchor.length - anchorLen);
    if (!actualAnchor.equals(expectedAnchor)) {
      return null;
    }
  }

  const deltaBuf = buf.subarray(anchorLen);
  const lastNlByte = deltaBuf.lastIndexOf(0x0a);
  const linesToApply: string[] = [];
  let appliedText = '';
  let parsedDeltaBytes = 0;

  if (lastNlByte >= 0) {
    const completeText = deltaBuf.subarray(0, lastNlByte + 1).toString('utf8');
    appliedText = completeText;
    for (const line of completeText.split(/\r?\n/)) {
      linesToApply.push(line);
    }
    parsedDeltaBytes = lastNlByte + 1;
  }

  const trailingBuf = lastNlByte >= 0 ? deltaBuf.subarray(lastNlByte + 1) : deltaBuf;
  if (trailingBuf.length === 0) {
    parsedDeltaBytes = deltaBuf.length;
  } else {
    const trailingText = trailingBuf.toString('utf8');
    const trimmed = trailingText.trim();
    if (!trimmed) {
      parsedDeltaBytes = deltaBuf.length;
    } else if (isValidJsonObjectLine(trimmed)) {
      linesToApply.push(trimmed);
      appliedText = appliedText ? `${appliedText}${trailingText}` : trailingText;
      parsedDeltaBytes = deltaBuf.length;
    }
  }

  const nextReadOffset = offset + parsedDeltaBytes;
  const anchorEndInBuf = anchorLen + parsedDeltaBytes;
  const anchorStartInBuf = Math.max(0, anchorEndInBuf - INCREMENTAL_ANCHOR_BYTES);
  const anchorBytes = Buffer.from(buf.subarray(anchorStartInBuf, anchorEndInBuf));

  return { fromSize, linesToApply, appliedText, nextReadOffset, anchorBytes };
}


/** The settings a transcript reports: only fields that are known, or none at all. */
export function reportedSettings(settings: ChatSettings): ChatSettings | undefined {
  const out: ChatSettings = {};
  if (settings.model) out.model = settings.model;
  if (settings.effort) out.effort = settings.effort;
  return out.model || out.effort ? out : undefined;
}


export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}


export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}


export function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}


export function basenameOfPath(p: string): string {
  const cleaned = p.trim().replace(/[\\/]+$/, '');
  return cleaned.split(/[\\/]/).pop() || cleaned;
}


/** Keeps the head and the tail (where errors usually are) of a long output. */
export function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const headChars = Math.floor(maxChars * 0.35);
  const tailChars = Math.max(0, maxChars - headChars - 3);
  return `${text.slice(0, headChars)}\n…\n${text.slice(text.length - tailChars)}`;
}


export async function fileExists(filePath: string): Promise<boolean> {
  try {
    const st = await fs.promises.stat(filePath);
    return st.isFile();
  } catch {
    return false;
  }
}


export async function readFileHead(filePath: string, size: number, maxBytes = 4096): Promise<string> {
  const toRead = Math.min(size, maxBytes);
  if (toRead <= 0) return '';
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(filePath, 'r');
    const buf = Buffer.alloc(toRead);
    const { bytesRead } = await handle.read(buf, 0, toRead, 0);
    return buf.toString('utf8', 0, bytesRead);
  } catch {
    return '';
  } finally {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
  }
}


export function normalizeVisibleMatchText(raw: string): string {
  return raw
    .replace(/[‐-―−]/g, '-')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}


export interface VisibleChromeFilter {
  stripChrome?: (visibleText: string) => string;
  isPlaceholderPrompt?: (prompt: string) => boolean;
}

/** Enough letters or digits to be evidence; a run of `────` or `***` matches every box and rule. */
export function hasEnoughWords(text: string, min = 8): boolean {
  return (text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= min;
}


export function transcriptMatchesVisibleText(
  transcript: ChatTranscript,
  visibleText: string,
  chromeFilter?: VisibleChromeFilter,
): boolean {
  if (!visibleText || transcript.messages.length === 0) return false;
  const cleanedVisible = chromeFilter?.stripChrome ? chromeFilter.stripChrome(visibleText) : visibleText;
  const normVisible = normalizeVisibleMatchText(cleanedVisible);
  const promptLines = visibleText
    .split(/\r?\n/)
    .map((l) => {
      const m = /^\s*[›❯>]\s+(.+)$/.exec(l);
      // An empty composer's rotating placeholder is not something anyone typed.
      return m && !chromeFilter?.isPlaceholderPrompt?.(m[1].trim())
        ? normalizeVisibleMatchText(m[1])
        : null;
    })
    .filter((x): x is string => Boolean(x));

  const recent = transcript.messages.slice(-15);
  for (let i = recent.length - 1; i >= 0; i--) {
    const msg = recent[i];
    if (msg.text) {
      if (msg.role === 'user') {
        const textLines = msg.text
          .split(/\r?\n/)
          .map((l) => normalizeVisibleMatchText(l))
          .filter(Boolean)
          .slice(0, 4);
        for (const line of textLines) {
          const snippet = line.slice(0, 60);
          if (snippet.length >= 8 && hasEnoughWords(snippet, 6) && normVisible.includes(snippet)) {
            return true;
          }
          if (
            promptLines.some(
              (pl) =>
                pl === snippet ||
                (snippet.length >= 4 && pl.startsWith(snippet)) ||
                (pl.length >= 4 && snippet.startsWith(pl)),
            )
          ) {
            return true;
          }
        }
      } else {
        const cleaned = normalizeVisibleMatchText(stripMarkdownForPreview(msg.text));
        const headSnippet = cleaned.slice(0, 60);
        if (headSnippet.length >= 8 && hasEnoughWords(headSnippet) && normVisible.includes(headSnippet)) {
          return true;
        }
        // Also check individual paragraphs/lines in case the top of a long reply scrolled off-screen
        const msgLines = msg.text
          .split(/\r?\n/)
          .map((l) => normalizeVisibleMatchText(stripMarkdownForPreview(l)))
          .filter((l) => l.length >= 10 && hasEnoughWords(l))
          .slice(0, 5);
        for (const ml of msgLines) {
          if (normVisible.includes(ml.slice(0, 50))) {
            return true;
          }
        }
      }
    }
    // Check recent tool outputs (e.g., when a tool-heavy Codex turn fills the visible viewport)
    if (msg.tools && msg.tools.length > 0) {
      const recentTools = msg.tools.slice(-3);
      for (let t = recentTools.length - 1; t >= 0; t--) {
        const output = recentTools[t].output;
        if (!output) continue;
        const outLines = output
          .split(/\r?\n/)
          .map((l) => normalizeVisibleMatchText(l))
          .filter(
            (l) =>
              l.length >= 14 &&
              hasEnoughWords(l) &&
              !/^(?:exit code|process exited|command exited|\{|\}|\[|\])$/i.test(l),
          )
          .slice(0, 3);
        for (const ol of outLines) {
          if (normVisible.includes(ol.slice(0, 55))) {
            return true;
          }
        }
      }
    }
  }
  return false;
}


export function toIsoTimestamp(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) {
    return value.trim();
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return new Date(value).toISOString();
  }
  return undefined;
}


export function shSingleQuote(str: string): string {
  return `'${str.replace(/'/g, `'\\''`)}'`;
}
