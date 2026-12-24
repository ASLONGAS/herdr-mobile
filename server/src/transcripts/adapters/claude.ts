import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveSshBinary } from '../../pty-manager.js';
import type { HerdrPane } from '../../types.js';
import type {
  CachedTranscriptEntry,
  ChatMessage,
  ChatSettings,
  ChatToolCall,
  ChatTranscript,
  IncrementalTranscriptBase,
  TranscriptAdapter,
  TranscriptReaderOptions,
} from '../types.js';
import {
  MAX_INCREMENTAL_DELTA_BYTES,
  MAX_MESSAGES,
  MAX_PREVIEW_CHARS,
  MAX_TAIL_READ_BYTES,
  MAX_THINKING_CHARS,
  MAX_TOOL_OUTPUT_CHARS,
  cloneChatMessages,
  coalesceLocalTranscriptRead,
  computeInitialIncrementalCursor,
  computeLastPreview,
  computeRetentionStart,
  extractErrorText,
  extractTextFromContent,
  fileExists,
  formatErrorDisplayText,
  getToolInputCharLimit,
  isVisibleChatMessage,
  nonEmptyString,
  pruneToolMap,
  readIncrementalAppendChunk,
  readTailUtf8,
  registerCacheReset,
  reportedSettings,
  resolveLastMessageTimestamp,
  serializeTruncated,
  shSingleQuote,
  summarizeToolCall,
  transcriptCache,
  truncateText,
} from '../shared.js';

interface ClaudeIncrementalEntry extends IncrementalTranscriptBase {
  titles: Set<string>;
  state: ClaudeParseState;
}

const claudeIncrementalCache = new Map<string, ClaudeIncrementalEntry>();

const MAX_CONTINUED_IN_HOPS = 5;


const CLAUDE_SKIP_TYPES = new Set([
  'file-history-snapshot',
  'file-history-delta',
  'attachment',
  'system',
  'cost-state',
  'mode',
  'permission-mode',
  'atis-latch',
  'last-prompt',
  'tools-used',
  'queue-operation',
  'continued-in',
]);


interface CachedFileTitles {
  mtimeMs: number;
  size: number;
  titles: Set<string>;
}


const GENERIC_CLAUDE_TITLES = new Set([
  'claude',
  'claude code',
  'terminal',
  'shell',
  'pwsh',
  'powershell',
  'cmd',
  'bash',
  'zsh',
]);


interface RemoteTranscriptCacheEntry {
  fetchedAt: number;
  transcript: ChatTranscript | null;
}


interface ClaudeParseState {
  messages: ChatMessage[];
  toolCallsById: Map<string, ChatToolCall>;
  assistantByMessageId: Map<string, ChatMessage>;
  continuedInSessionId: string | null;
  seq: number;
  settings: ChatSettings;
}


const claudePathCache = new Map<string, string>();

const fileTitleCache = new Map<string, CachedFileTitles>();

const titleLookupCache = new Map<string, { filePath: string | null; checkedAt: number }>();

const remoteTranscriptCache = new Map<string, RemoteTranscriptCacheEntry>();

const remoteTranscriptInFlight = new Map<string, Promise<ChatTranscript | null>>();


const TITLE_LOOKUP_TTL_MS = 3000;

const REMOTE_TRANSCRIPT_TTL_MS = 4000;


function normalizeClaudePaneTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/^[✳◐●○⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏\s]+/, '').trim();
  if (!cleaned) return null;
  if (GENERIC_CLAUDE_TITLES.has(cleaned.toLowerCase())) return null;
  return cleaned;
}


const TITLE_FIELD_RE = /"(?:customTitle|aiTitle|agentName)"\s*:\s*"((?:\\.|[^"\\])*)"/g;


function extractTitlesFromText(text: string): Set<string> {
  const titles = new Set<string>();
  TITLE_FIELD_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TITLE_FIELD_RE.exec(text)) !== null) {
    try {
      const decoded = JSON.parse(`"${match[1]}"`) as string;
      const trimmed = decoded.trim();
      if (trimmed) titles.add(trimmed.toLowerCase());
    } catch {
      const trimmed = match[1].trim();
      if (trimmed) titles.add(trimmed.toLowerCase());
    }
  }
  return titles;
}


async function readClaudeFileTitles(filePath: string, stat: fs.Stats): Promise<Set<string>> {
  const cached = fileTitleCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.titles;
  }

  const tailBytes = 256 * 1024;
  const headBytes = 64 * 1024;
  let combined = '';
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(filePath, 'r');
    if (stat.size <= tailBytes + headBytes) {
      const buf = Buffer.alloc(stat.size);
      await handle.read(buf, 0, stat.size, 0);
      combined = buf.toString('utf8');
    } else {
      const headBuf = Buffer.alloc(headBytes);
      const tailBuf = Buffer.alloc(tailBytes);
      await handle.read(headBuf, 0, headBytes, 0);
      await handle.read(tailBuf, 0, tailBytes, stat.size - tailBytes);
      combined = headBuf.toString('utf8') + '\n' + tailBuf.toString('utf8');
    }
  } catch {
    return new Set();
  } finally {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
  }

  const titles = extractTitlesFromText(combined);
  fileTitleCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, titles });
  return titles;
}


async function findClaudeSessionFileByTitle(
  title: string,
  cwd: string | undefined,
  claudeProjectsDir: string,
): Promise<string | null> {
  const needle = title.trim().toLowerCase();
  if (!needle) return null;

  const lookupKey = `${claudeProjectsDir}\0${cwd ?? ''}\0${needle}`;
  const cachedLookup = titleLookupCache.get(lookupKey);
  if (cachedLookup && Date.now() - cachedLookup.checkedAt < TITLE_LOOKUP_TTL_MS) {
    if (!cachedLookup.filePath || (await fileExists(cachedLookup.filePath))) {
      return cachedLookup.filePath;
    }
  }

  const dirsToScan: string[] = [];
  const seenDirs = new Set<string>();
  const addDir = (dirPath: string) => {
    const key = process.platform === 'win32' ? dirPath.toLowerCase() : dirPath;
    if (!seenDirs.has(key)) {
      seenDirs.add(key);
      dirsToScan.push(dirPath);
    }
  };

  if (cwd) {
    addDir(path.join(claudeProjectsDir, encodeClaudeProjectDir(cwd)));
  }

  try {
    const entries = await fs.promises.readdir(claudeProjectsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        addDir(path.join(claudeProjectsDir, entry.name));
      }
    }
  } catch {
    // Directory missing or unreadable
  }

  const maxAgeMs = 30 * 86_400_000;
  const now = Date.now();
  let bestPath: string | null = null;
  let bestMtime = -1;

  for (const dirPath of dirsToScan) {
    let files: fs.Dirent[];
    try {
      files = await fs.promises.readdir(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }

    const candidates: { fullPath: string; stat: fs.Stats }[] = [];
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
      const fullPath = path.join(dirPath, f.name);
      try {
        const st = await fs.promises.stat(fullPath);
        if (st.size === 0 || now - st.mtimeMs > maxAgeMs) continue;
        candidates.push({ fullPath, stat: st });
      } catch {
        // Ignore unreadable file
      }
    }

    // Check most recently modified files first
    candidates.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
    for (const cand of candidates) {
      if (cand.stat.mtimeMs <= bestMtime) break;
      const titles = await readClaudeFileTitles(cand.fullPath, cand.stat);
      if (titles.has(needle)) {
        bestPath = cand.fullPath;
        bestMtime = cand.stat.mtimeMs;
        break;
      }
    }
  }

  titleLookupCache.set(lookupKey, { filePath: bestPath, checkedAt: Date.now() });
  return bestPath;
}


export function encodeClaudeProjectDir(cwd: string): string {
  return cwd.replace(/[:\\/_]/g, '-');
}


function stripClaudeUserNoise(raw: string): string {
  let text = raw;
  // Remove <system-reminder>...</system-reminder> blocks
  text = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '');
  // Remove background task / subagent completion notifications
  text = text.replace(/<task-notification>[\s\S]*?<\/task-notification>/gi, '');
  // Remove [SYSTEM NOTIFICATION - NOT USER INPUT]... blocks
  text = text.replace(/\[SYSTEM NOTIFICATION - NOT USER INPUT\][\s\S]*?(?=\n{2,}|$)/gi, '');
  return text.trim();
}


/**
 * Detects Claude Code subagent, teammate, peer, and background-task user entries injected
 * into the main session's JSONL (so only the main human ↔ assistant thread is rendered).
 */
function isClaudeSubagentOrSystemEntry(entry: Record<string, unknown>): boolean {
  if (entry.isSidechain === true) return true;
  if (typeof entry.agentId === 'string' && entry.agentId.trim().length > 0) return true;
  if (typeof entry.parentToolUseId === 'string' && entry.parentToolUseId.trim().length > 0) return true;
  if (typeof entry.parent_tool_use_id === 'string' && entry.parent_tool_use_id.trim().length > 0) return true;
  return false;
}


function getClaudeOriginKind(entry: Record<string, unknown>): string | null {
  const origin =
    entry.origin && typeof entry.origin === 'object' && !Array.isArray(entry.origin)
      ? (entry.origin as Record<string, unknown>)
      : null;
  const kind = typeof origin?.kind === 'string' ? origin.kind.trim().toLowerCase() : '';
  return kind || null;
}


function isClaudeNonMainUserEntry(entry: Record<string, unknown>): boolean {
  if (entry.isMeta === true) return true;
  const originKind = getClaudeOriginKind(entry);
  if (originKind && originKind !== 'human') return true;
  // Real human prompts use promptSource "typed" or "queued"; injected notifications use "system".
  const promptSource =
    typeof entry.promptSource === 'string' ? entry.promptSource.trim().toLowerCase() : '';
  if (promptSource === 'system') return true;
  return false;
}


const CLAUDE_SUBAGENT_OR_PEER_TEXT_RE =
  /^(?:Another Claude session sent a message:\s*)?<(?:teammate-message|cross-session-message|task-notification)\b/i;


function isClaudeSubagentOrPeerMessageText(raw: string): boolean {
  return CLAUDE_SUBAGENT_OR_PEER_TEXT_RE.test(raw.trim());
}


function extractClaudeLocalCommandStdout(raw: string): string | null {
  const match = raw.match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/i);
  if (!match) return null;
  // Strip ANSI codes and trim per-line leading spaces (prevents 4+ space indented lines rendering as code blocks)
  // eslint-disable-next-line no-control-regex
  const cleaned = match[1]
    .replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n')
    .trim();
  if (!cleaned || cleaned === '(no content)') return null;
  return cleaned;
}


/**
 * `/model` and `/effort` print what they set before the next reply names the model, e.g.
 * "Set model to `Opus 5.5 (default)` … · `max` effort for this session only" or
 * "Set effort level to max (this session only): …". The display name stands in until then.
 */
function applyClaudeSettingsCommandOutput(settings: ChatSettings, stdout: string): void {
  const model = /^Set model to `([^`\n]+)`/m.exec(stdout)?.[1]?.replace(/\s*\(default\)\s*$/i, '').trim();
  if (model) settings.model = model;
  const effort =
    /·\s*`([a-z]+)`\s+effort\b/i.exec(stdout)?.[1] ?? /^Set effort level to ([a-z]+)\b/im.exec(stdout)?.[1];
  if (effort) settings.effort = effort.toLowerCase();
}


function isClaudeSkippedCommandText(raw: string): boolean {
  const trimmed = raw.trim();
  return (
    trimmed.startsWith('<local-command-') ||
    trimmed.startsWith('<command-name>')
  );
}


function pruneClaudeParseState(state: ClaudeParseState): void {
  if (state.messages.length <= MAX_MESSAGES * 2) return;
  const keepFrom = computeRetentionStart(state.messages);
  if (keepFrom <= 0) return;
  state.messages = state.messages.slice(keepFrom);
  const retainedMsgs = new Set(state.messages);
  for (const [msgId, msg] of state.assistantByMessageId) {
    if (!retainedMsgs.has(msg)) {
      state.assistantByMessageId.delete(msgId);
    }
  }
  pruneToolMap(state.messages, state.toolCallsById);
}


function createClaudeParseState(): ClaudeParseState {
  return {
    messages: [],
    toolCallsById: new Map<string, ChatToolCall>(),
    assistantByMessageId: new Map<string, ChatMessage>(),
    continuedInSessionId: null,
    seq: 0,
    settings: {},
  };
}


function applyClaudeJsonlLine(state: ClaudeParseState, rawLine: string): void {
  const line = rawLine.trim();
  if (!line) return;

  let entry: Record<string, unknown>;
  try {
    const parsed = JSON.parse(line) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    entry = parsed as Record<string, unknown>;
  } catch {
    return;
  }

  const type = typeof entry.type === 'string' ? entry.type : '';
  if (type === 'continued-in') {
    if (typeof entry.continuedInSessionId === 'string' && entry.continuedInSessionId.trim()) {
      state.continuedInSessionId = entry.continuedInSessionId.trim();
    }
    return;
  }

  if (isClaudeSubagentOrSystemEntry(entry)) return;
  const timestamp = typeof entry.timestamp === 'string' ? entry.timestamp : undefined;

  // Surface top-level Claude API / system errors (e.g., type: 'error' or system subtype: 'api_error')
  if (
    type === 'error' ||
    (type === 'system' &&
      (entry.subtype === 'api_error' || entry.level === 'error' || entry.error !== undefined))
  ) {
    const errText =
      extractErrorText(entry.error) ??
      extractErrorText(entry.message) ??
      (typeof entry.content === 'string' && entry.content.trim() ? entry.content.trim() : null);
    if (errText) {
      const id = typeof entry.uuid === 'string' && entry.uuid ? entry.uuid : `err-${++state.seq}`;
      state.messages.push({
        id,
        role: 'assistant',
        text: formatErrorDisplayText(errText),
        isError: true,
        ...(timestamp ? { timestamp } : {}),
      });
    }
    return;
  }

  if (!type || CLAUDE_SKIP_TYPES.has(type) || type.startsWith('api-request')) {
    return;
  }

  const messageObj =
    entry.message && typeof entry.message === 'object'
      ? (entry.message as Record<string, unknown>)
      : null;
  if (!messageObj) return;

  if (type === 'user') {
    const content = messageObj.content;
    const isNonMainUser = isClaudeNonMainUserEntry(entry);
    const isHumanOrigin = getClaudeOriginKind(entry) === 'human';
    if (typeof content === 'string') {
      const localStdout = extractClaudeLocalCommandStdout(content);
      if (localStdout) {
        applyClaudeSettingsCommandOutput(state.settings, localStdout);
        const id = typeof entry.uuid === 'string' ? entry.uuid : `cmd-${++state.seq}`;
        state.messages.push({
          id,
          role: 'assistant',
          text: localStdout,
          ...(timestamp ? { timestamp } : {}),
        });
        return;
      }
      if (isNonMainUser || isClaudeSkippedCommandText(content)) return;
      const cleaned = stripClaudeUserNoise(content);
      if (!cleaned) return;
      if (!isHumanOrigin && isClaudeSubagentOrPeerMessageText(cleaned)) return;
      const id = typeof entry.uuid === 'string' ? entry.uuid : `u-${++state.seq}`;
      state.messages.push({
        id,
        role: 'user',
        text: cleaned,
        ...(timestamp ? { timestamp } : {}),
      });
    } else if (Array.isArray(content)) {
      const textParts: string[] = [];
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        const rec = block as Record<string, unknown>;
        if (rec.type === 'tool_result') {
          const toolUseId = typeof rec.tool_use_id === 'string' ? rec.tool_use_id : '';
          const target = toolUseId ? state.toolCallsById.get(toolUseId) : undefined;
          if (target) {
            const outStr = extractTextFromContent(rec.content).trim();
            if (outStr) {
              target.output = truncateText(outStr, MAX_TOOL_OUTPUT_CHARS);
            }
            target.status = rec.is_error === true ? 'error' : 'done';
          }
        } else if (rec.type === 'text' && typeof rec.text === 'string') {
          const localStdout = extractClaudeLocalCommandStdout(rec.text);
          if (localStdout) {
            applyClaudeSettingsCommandOutput(state.settings, localStdout);
            const id =
              typeof entry.uuid === 'string'
                ? `${entry.uuid}-cmd-${++state.seq}`
                : `cmd-${++state.seq}`;
            state.messages.push({
              id,
              role: 'assistant',
              text: localStdout,
              ...(timestamp ? { timestamp } : {}),
            });
            continue;
          }
          if (isNonMainUser || isClaudeSkippedCommandText(rec.text)) continue;
          const cleaned = stripClaudeUserNoise(rec.text);
          if (!cleaned) continue;
          if (!isHumanOrigin && isClaudeSubagentOrPeerMessageText(cleaned)) continue;
          textParts.push(cleaned);
        }
      }
      if (textParts.length > 0) {
        const id = typeof entry.uuid === 'string' ? entry.uuid : `u-${++state.seq}`;
        state.messages.push({
          id,
          role: 'user',
          text: textParts.join('\n\n'),
          ...(timestamp ? { timestamp } : {}),
        });
      }
    }
    return;
  }

  if (type === 'assistant') {
    const msgId = typeof messageObj.id === 'string' && messageObj.id ? messageObj.id : '';
    const model = typeof messageObj.model === 'string' ? messageObj.model : undefined;
    // Claude Code records the effort level each reply used on the line itself.
    const effort = nonEmptyString(entry.effort);
    const content = messageObj.content;
    // `<synthetic>` marks replies Claude Code wrote itself (errors, notices), not a model.
    // A real reply states its effort; none means the model's default, so an old one must not stay.
    if (model && model !== '<synthetic>') {
      state.settings.model = model;
      if (effort) state.settings.effort = effort;
      else delete state.settings.effort;
    }

    let targetMsg: ChatMessage | undefined = msgId
      ? state.assistantByMessageId.get(msgId)
      : undefined;
    if (!targetMsg) {
      const id = msgId || (typeof entry.uuid === 'string' ? entry.uuid : `a-${++state.seq}`);
      targetMsg = {
        id,
        role: 'assistant',
        text: '',
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(timestamp ? { timestamp } : {}),
      };
      state.messages.push(targetMsg);
      if (msgId) {
        state.assistantByMessageId.set(msgId, targetMsg);
      }
    } else {
      if (model && !targetMsg.model) targetMsg.model = model;
      if (effort && !targetMsg.effort) targetMsg.effort = effort;
      if (timestamp) targetMsg.timestamp = timestamp;
    }

    if (typeof content === 'string') {
      const trimmed = content.trim();
      if (trimmed) {
        targetMsg.text = targetMsg.text ? `${targetMsg.text}\n\n${trimmed}` : trimmed;
      }
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        const rec = block as Record<string, unknown>;
        if (rec.type === 'text' && typeof rec.text === 'string') {
          const trimmed = rec.text.trim();
          if (trimmed) {
            targetMsg.text = targetMsg.text ? `${targetMsg.text}\n\n${trimmed}` : trimmed;
          }
        } else if (rec.type === 'thinking' && typeof rec.thinking === 'string') {
          const trimmed = rec.thinking.trim();
          if (trimmed) {
            const combined = targetMsg.thinking ? `${targetMsg.thinking}\n${trimmed}` : trimmed;
            targetMsg.thinking = truncateText(combined, MAX_THINKING_CHARS);
          }
        } else if (rec.type === 'tool_use') {
          const toolId = typeof rec.id === 'string' && rec.id ? rec.id : `tool-${++state.seq}`;
          const toolName = typeof rec.name === 'string' && rec.name ? rec.name : 'tool';
          const toolCall: ChatToolCall = {
            id: toolId,
            name: toolName,
            summary: summarizeToolCall(toolName, rec.input),
            input: serializeTruncated(rec.input, getToolInputCharLimit(toolName)),
            status: 'running',
          };
          if (!targetMsg.tools) {
            targetMsg.tools = [];
          }
          targetMsg.tools.push(toolCall);
          state.toolCallsById.set(toolId, toolCall);
        }
      }
    }

    const apiErrText = extractErrorText(entry.error) ?? extractErrorText(messageObj.error);
    if (entry.isApiErrorMessage === true || apiErrText) {
      targetMsg.isError = true;
      if (apiErrText && !targetMsg.text.includes(apiErrText)) {
        const formatted = formatErrorDisplayText(apiErrText);
        targetMsg.text = targetMsg.text ? `${targetMsg.text}\n\n${formatted}` : formatted;
      }
    }
  }
}


function finalizeClaudeTranscript(
  state: ClaudeParseState,
  sessionId: string,
  updatedAt: number,
  cloneMessages: boolean,
): { transcript: ChatTranscript; continuedInSessionId: string | null } {
  const filtered = state.messages.filter(isVisibleChatMessage);
  const capped = filtered.length > MAX_MESSAGES ? filtered.slice(-MAX_MESSAGES) : filtered;
  const outputMessages = cloneMessages ? cloneChatMessages(capped) : capped;
  const lastPreview = computeLastPreview(outputMessages);
  const lastActivityAt = resolveLastMessageTimestamp(outputMessages, updatedAt);
  const settings = reportedSettings(state.settings);

  return {
    transcript: {
      source: 'claude',
      sessionId,
      messages: outputMessages,
      lastPreview,
      updatedAt: lastActivityAt,
      ...(settings ? { settings } : {}),
    },
    continuedInSessionId: state.continuedInSessionId,
  };
}


export function parseClaudeJsonlContent(
  rawContent: string,
  sessionId: string,
  updatedAt: number,
): { transcript: ChatTranscript; continuedInSessionId: string | null } {
  const state = createClaudeParseState();
  for (const rawLine of rawContent.split(/\r?\n/)) {
    applyClaudeJsonlLine(state, rawLine);
  }
  return finalizeClaudeTranscript(state, sessionId, updatedAt, false);
}


async function findClaudeSessionFile(
  sessionId: string,
  cwd: string | undefined,
  claudeProjectsDir: string,
  preferredDir?: string,
): Promise<string | null> {
  const filename = `${sessionId}.jsonl`;

  if (preferredDir) {
    const sameDirCandidate = path.join(preferredDir, filename);
    if (await fileExists(sameDirCandidate)) {
      claudePathCache.set(`${claudeProjectsDir}\0${sessionId}`, sameDirCandidate);
      return sameDirCandidate;
    }
  }

  const cacheKey = `${claudeProjectsDir}\0${sessionId}`;
  const cached = claudePathCache.get(cacheKey);
  if (cached && (await fileExists(cached))) {
    return cached;
  }

  if (cwd) {
    const encoded = encodeClaudeProjectDir(cwd);
    const directCandidate = path.join(claudeProjectsDir, encoded, filename);
    if (await fileExists(directCandidate)) {
      claudePathCache.set(cacheKey, directCandidate);
      return directCandidate;
    }
  }

  // Fallback: scan immediate subdirectories of ~/.claude/projects/
  try {
    const entries = await fs.promises.readdir(claudeProjectsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(claudeProjectsDir, entry.name, filename);
      if (await fileExists(candidate)) {
        claudePathCache.set(cacheKey, candidate);
        return candidate;
      }
    }
  } catch {
    // Directory unreadable or missing
  }

  return null;
}


function readOrParseClaudeFile(
  filePath: string,
  sessionId: string,
): Promise<CachedTranscriptEntry | null> {
  return coalesceLocalTranscriptRead(filePath, (stat) =>
    parseClaudeFileAtStat(filePath, sessionId, stat),
  );
}


async function parseClaudeFileAtStat(
  filePath: string,
  sessionId: string,
  stat: fs.Stats,
): Promise<CachedTranscriptEntry | null> {
  const cached = transcriptCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached;
  }

  const inc = claudeIncrementalCache.get(filePath);
  if (inc && inc.sessionId === sessionId) {
    try {
      const chunk = await readIncrementalAppendChunk(filePath, stat.size, inc);
      if (chunk && inc.size === chunk.fromSize) {
        for (const line of chunk.linesToApply) {
          applyClaudeJsonlLine(inc.state, line);
        }
        pruneClaudeParseState(inc.state);
        if (chunk.appliedText) {
          for (const title of extractTitlesFromText(chunk.appliedText)) {
            inc.titles.add(title);
          }
        }
        inc.mtimeMs = stat.mtimeMs;
        inc.size = stat.size;
        inc.nextReadOffset = chunk.nextReadOffset;
        inc.anchorBytes = chunk.anchorBytes;

        const { transcript, continuedInSessionId } = finalizeClaudeTranscript(
          inc.state,
          sessionId,
          Math.round(stat.mtimeMs),
          true,
        );
        const entry: CachedTranscriptEntry = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          transcript,
          continuedInSessionId,
          titles: new Set(inc.titles),
        };
        transcriptCache.set(filePath, entry);
        return entry;
      }
    } catch {
      claudeIncrementalCache.delete(filePath);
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

  const state = createClaudeParseState();
  for (const line of raw.split(/\r?\n/)) {
    applyClaudeJsonlLine(state, line);
  }
  pruneClaudeParseState(state);

  const titles = extractTitlesFromText(raw);
  const cursor = computeInitialIncrementalCursor(raw, stat.size, truncatedHead);
  if (cursor) {
    claudeIncrementalCache.set(filePath, {
      sessionId,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      nextReadOffset: cursor.nextReadOffset,
      anchorBytes: cursor.anchorBytes,
      titles: new Set(titles),
      state,
    });
  } else {
    claudeIncrementalCache.delete(filePath);
  }

  const { transcript, continuedInSessionId } = finalizeClaudeTranscript(
    state,
    sessionId,
    Math.round(stat.mtimeMs),
    Boolean(cursor),
  );
  const entry: CachedTranscriptEntry = {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    transcript,
    continuedInSessionId,
    titles,
  };
  transcriptCache.set(filePath, entry);
  return entry;
}


export async function readClaudeTranscript(
  sessionValue: string,
  cwd?: string,
  opts?: TranscriptReaderOptions & { kind?: string; expectedTitle?: string | null },
): Promise<ChatTranscript | null> {
  const claudeProjectsDir =
    opts?.claudeProjectsDir ?? path.join(os.homedir(), '.claude', 'projects');

  let currentSessionId = sessionValue;
  let currentFilePath: string | null = null;

  if (opts?.kind === 'path' && (await fileExists(sessionValue))) {
    currentFilePath = sessionValue;
    currentSessionId = path.basename(sessionValue, '.jsonl');
  } else if (sessionValue) {
    currentFilePath = await findClaudeSessionFile(sessionValue, cwd, claudeProjectsDir);
  }

  // If the pane has a specific custom/AI title (e.g. after /resume or when Herdr
  // didn't capture agent_session), prefer the live JSONL whose title matches!
  const expectedTitle = opts?.expectedTitle?.trim() || null;
  if (expectedTitle) {
    let matchesCurrent = false;
    if (currentFilePath) {
      try {
        const st = await fs.promises.stat(currentFilePath);
        const currentTitles = await readClaudeFileTitles(currentFilePath, st);
        matchesCurrent = currentTitles.has(expectedTitle.toLowerCase());
      } catch {
        matchesCurrent = false;
      }
    }
    if (!matchesCurrent) {
      const byTitle = await findClaudeSessionFileByTitle(expectedTitle, cwd, claudeProjectsDir);
      if (byTitle) {
        currentFilePath = byTitle;
        currentSessionId = path.basename(byTitle, '.jsonl');
      }
    }
  }

  if (!currentFilePath) return null;

  const visited = new Set<string>([currentSessionId]);
  const chainEntries: CachedTranscriptEntry[] = [];

  for (let hop = 0; hop <= MAX_CONTINUED_IN_HOPS; hop++) {
    const parsed = await readOrParseClaudeFile(currentFilePath, currentSessionId);
    if (!parsed) break;
    chainEntries.push(parsed);

    const nextId = parsed.continuedInSessionId;
    if (!nextId || visited.has(nextId) || hop === MAX_CONTINUED_IN_HOPS) {
      break;
    }

    const nextFile = await findClaudeSessionFile(
      nextId,
      cwd,
      claudeProjectsDir,
      path.dirname(currentFilePath),
    );
    if (!nextFile) {
      break;
    }

    visited.add(nextId);
    currentSessionId = nextId;
    currentFilePath = nextFile;
  }

  if (chainEntries.length === 0) return null;
  if (chainEntries.length === 1) return chainEntries[0].transcript;

  // Prefer the latest non-empty transcript, or merge recent messages across continued-in hops
  const latest = chainEntries[chainEntries.length - 1].transcript;
  if (latest.messages.length > 0) {
    return latest;
  }
  const mergedMessages = chainEntries.flatMap((e) => e.transcript.messages).slice(-MAX_MESSAGES);
  const lastPreview = computeLastPreview(mergedMessages);
  const maxUpdatedAt = Math.max(...chainEntries.map((e) => e.transcript.updatedAt));
  // The newest model and effort known along the chain.
  const settings = [...chainEntries].reverse().find((e) => e.transcript.settings)?.transcript.settings;
  return {
    source: 'claude',
    sessionId: latest.sessionId,
    messages: mergedMessages,
    lastPreview,
    updatedAt: maxUpdatedAt,
    ...(settings ? { settings } : {}),
  };
}


export async function readRemoteClaudeTranscript(
  target: string,
  pane: HerdrPane | undefined,
): Promise<ChatTranscript | null> {
  if (!pane || !target.trim()) return null;

  const agentSession = pane.agent_session;
  const value = typeof agentSession?.value === 'string' ? agentSession.value.trim() : '';
  if (!value || /[\0\r\n]/.test(value)) return null;

  const agentName = (
    (typeof agentSession?.agent === 'string' && agentSession.agent) ||
    (typeof pane.agent === 'string' && pane.agent) ||
    (typeof pane.display_agent === 'string' && pane.display_agent) ||
    ''
  )
    .trim()
    .toLowerCase();

  if (agentName !== 'claude' && !agentName.includes('claude')) {
    return null;
  }

  const sessionId =
    agentSession?.kind === 'path' || value.endsWith('.jsonl')
      ? path.posix.basename(value, '.jsonl')
      : value;
  const cacheKey = `${target}\0${sessionId}`;
  const now = Date.now();
  const cached = remoteTranscriptCache.get(cacheKey);
  if (cached && now - cached.fetchedAt < REMOTE_TRANSCRIPT_TTL_MS) {
    return cached.transcript;
  }

  const inFlight = remoteTranscriptInFlight.get(cacheKey);
  if (inFlight) {
    return inFlight;
  }

  const promise = (async (): Promise<ChatTranscript | null> => {
    const cwd = typeof pane.cwd === 'string' && !/[\0\r\n]/.test(pane.cwd) ? pane.cwd.trim() : '';
    const encodedDir = cwd ? encodeClaudeProjectDir(cwd) : '';
    const filename = `${sessionId}.jsonl`;

    const checks: string[] = ['f=""'];
    if (agentSession?.kind === 'path' && value.startsWith('/')) {
      checks.push(`if [ -f ${shSingleQuote(value)} ]; then f=${shSingleQuote(value)}; fi`);
    }
    if (encodedDir) {
      checks.push(
        `if [ -z "$f" ] && [ -f "$HOME/.claude/projects/"${shSingleQuote(encodedDir)}"/"${shSingleQuote(filename)} ]; then f="$HOME/.claude/projects/"${shSingleQuote(encodedDir)}"/"${shSingleQuote(filename)}; fi`,
      );
    }
    checks.push(
      `if [ -z "$f" ]; then for c in "$HOME"/.claude/projects/*/${shSingleQuote(filename)}; do if [ -f "$c" ]; then f="$c"; break; fi; done; fi`,
    );
    checks.push('if [ -n "$f" ]; then tail -c 524288 "$f"; fi');
    const remoteCmd = checks.join('; ');

    try {
      const stdout = await new Promise<string>((resolve, reject) => {
        execFile(
          resolveSshBinary(),
          ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', target, remoteCmd],
          { timeout: 6000, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
          (err, out) => {
            if (err) {
              reject(err);
              return;
            }
            resolve(out);
          },
        );
      });

      const trimmed = stdout.trim();
      if (!trimmed) {
        remoteTranscriptCache.set(cacheKey, { fetchedAt: Date.now(), transcript: null });
        return null;
      }

      const { transcript } = parseClaudeJsonlContent(trimmed, sessionId, Date.now());
      remoteTranscriptCache.set(cacheKey, { fetchedAt: Date.now(), transcript });
      return transcript;
    } catch {
      remoteTranscriptCache.set(cacheKey, { fetchedAt: Date.now(), transcript: null });
      return null;
    }
  })().finally(() => {
    remoteTranscriptInFlight.delete(cacheKey);
  });

  remoteTranscriptInFlight.set(cacheKey, promise);
  return promise;
}

registerCacheReset(() => {
  claudePathCache.clear();
  claudeIncrementalCache.clear();
  fileTitleCache.clear();
  titleLookupCache.clear();
  remoteTranscriptCache.clear();
  remoteTranscriptInFlight.clear();
});

export const claudeAdapter: TranscriptAdapter = {
  id: 'claude',
  match: (agentName: string) => agentName === 'claude' || agentName.includes('claude'),
  visibleTextMode: 'never',
  read: async (pane: HerdrPane, opts?: TranscriptReaderOptions): Promise<ChatTranscript | null> => {
    const agentSession = pane.agent_session;
    const value = typeof agentSession?.value === 'string' ? agentSession.value.trim() : '';
    const paneTitle = normalizeClaudePaneTitle(
      pane.terminal_title_stripped ?? pane.terminal_title,
    );
    if (!value && !paneTitle) return null;
    return readClaudeTranscript(value, pane.cwd, {
      ...opts,
      kind: agentSession?.kind,
      expectedTitle: paneTitle,
    });
  },
  readRemote: readRemoteClaudeTranscript,
};
