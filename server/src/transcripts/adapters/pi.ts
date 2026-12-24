import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HerdrPane } from '../../types.js';
import type {
  ChatMessage,
  ChatSettings,
  ChatToolCall,
  ChatTranscript,
  TranscriptAdapter,
  TranscriptReaderOptions,
} from '../types.js';
import {
  CWD_FALLBACK_MAX_AGE_MS,
  HORIZONTAL_DIVIDER_RE,
  MAX_DIFF_INPUT_CHARS,
  MAX_MESSAGES,
  MAX_THINKING_CHARS,
  MAX_TOOL_INPUT_CHARS,
  MAX_TOOL_OUTPUT_CHARS,
  MAX_VISIBLE_MATCH_CANDIDATES,
  asRecord,
  asString,
  coalesceLocalTranscriptRead,
  collapseOneLine,
  computeLastPreview,
  extractErrorText,
  fileExists,
  formatErrorDisplayText,
  getToolInputCharLimit,
  isVisibleChatMessage,
  nonEmptyString,
  normalizeFsPath,
  readFileHead,
  readTailUtf8,
  reportedSettings,
  resolveLastMessageTimestamp,
  serializeTruncated,
  sessionEventMessage,
  stoppedReplyText,
  summarizeToolCall,
  toIsoTimestamp,
  transcriptCache,
  transcriptMatchesVisibleText,
  truncateMiddle,
  truncateText,
  userShellMessage,
} from '../shared.js';

const MAX_PI_TAIL_READ_BYTES = 6 * 1024 * 1024;

const PI_TITLE_RE = /^π(?:\s|$|-)/;


const PI_SHELL_BOOTSTRAP_RE =
  /^(?:(?:\([^)]+\)\s*)?PS\s+[^>]*>(?:\s*(?:&\s*)?.*)?$|Windows PowerShell\b|PowerShell\s+7\b|Copyright\s*\(C\)\s*Microsoft\b|Loading personal and system profiles\b|[❯›>$]\s*(?:&\s*)?pi(?:\s+.*)?$)/i;

const PI_STARTUP_CHROME_RE =
  /^pi\s+v?\d+\.\d+|\bescape\s+interrupt\b.*\/ commands|Press ctrl\+o to show full startup help|Pi can explain its own features and look up its docs|^(?:fd|ripgrep)\s+not found\.\s*Downloading\.\.\.|^Failed to download (?:fd|ripgrep):|^Update Available$|^New version\s+\S+\s+is available\b|^Changelog:\s*https?:\/\/|^Warning:\s+No models available\b|^(?:\$[\d.]+\s*\([^)]*\)\s*)?\d+(?:\.\d+)?%\/\d+[kKmM]?\s*\([^)]*\)|^~$/i;

const PI_RESOURCE_SECTION_RE =
  /^\[(?:Context|Skills|Skill conflicts|Extensions|Prompts|Themes)\]$/i;


export function isFreshPiScreen(visibleText?: string): boolean {
  if (!visibleText) return false;
  const lines = visibleText.split(/\r?\n/);
  let inResourceSection = false;
  let inNoModelsWarning = false;

  for (const rawLine of lines) {
    const line = rawLine
      .replace(/^\s*[│┃║|]\s?/, '')
      .replace(/\s?[│┃║|]\s*$/, '')
      .trim();
    if (!line) {
      inResourceSection = false;
      inNoModelsWarning = false;
      continue;
    }

    if (HORIZONTAL_DIVIDER_RE.test(line)) continue;
    if (/^[❯›>$]\s*$/.test(line)) continue;
    if (PI_SHELL_BOOTSTRAP_RE.test(line)) {
      inResourceSection = false;
      continue;
    }
    if (PI_RESOURCE_SECTION_RE.test(line)) {
      inResourceSection = true;
      continue;
    }
    if (inResourceSection) continue;
    if (/^Warning:\s+No models available\b/i.test(line)) {
      inNoModelsWarning = true;
      continue;
    }
    if (inNoModelsWarning && /pi-coding-agent[/\\]docs[/\\](?:providers|models)\.md/i.test(line)) {
      continue;
    }
    inNoModelsWarning = false;
    if (PI_STARTUP_CHROME_RE.test(line)) continue;

    return false;
  }

  return true;
}


/** Pi's folder name for a cwd's sessions. Pi encodes its resolved cwd: pass `path.resolve(cwd)`. */
export function encodePiSessionDir(cwd: string): string {
  const trimmed = cwd.trim();
  // A resolved path ends in a separator only at a root ("/", "C:\"), which Pi keeps.
  const cleaned = /^(?:[\\/]|[A-Za-z]:[\\/])$/.test(trimmed) ? trimmed : trimmed.replace(/[\\/]+$/, '');
  const safePath = cleaned.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-');
  return `--${safePath}--`;
}


/** A Pi path setting with a leading `~` expanded, as Pi reads its folder settings. */
function expandPiHomePath(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}


/** Pi's agent folder: PI_CODING_AGENT_DIR, else ~/.pi/agent. */
function getPiAgentDir(): string {
  const customAgentDir = process.env.PI_CODING_AGENT_DIR?.trim();
  return customAgentDir
    ? path.resolve(expandPiHomePath(customAgentDir))
    : path.join(os.homedir(), '.pi', 'agent');
}


function getDefaultPiSessionsDir(): string {
  return path.join(getPiAgentDir(), 'sessions');
}


function extractPiTextContent(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const rec = block as Record<string, unknown>;
    if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.trim()) {
      parts.push(rec.text.trim());
    }
  }
  return parts.join('\n\n').trim();
}


/** 950 → "950", 1234 → "1.2k", 50000 → "50k", 1250000 → "1.3M". */
function shortTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 10_000) return `${Math.round(n / 1_000)}k`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(n);
}


/** An extension's message the Pi TUI shows (`display: true`), as a note row. */
function piNoteMessage(id: string, content: unknown, timestamp: string | undefined): ChatMessage | null {
  const text = extractPiTextContent(content);
  if (!text) return null;
  return sessionEventMessage(
    id,
    { name: 'Note', summary: collapseOneLine(text), output: truncateText(text, MAX_TOOL_OUTPUT_CHARS), status: 'done' },
    timestamp,
  );
}


export function parsePiJsonlContent(
  content: string,
  fallbackSessionId: string,
  updatedAt: number = Date.now(),
): ChatTranscript | null {
  const rawLines = content.split(/\r?\n/);
  const entries: Record<string, unknown>[] = [];
  let sessionId = fallbackSessionId;

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      const obj = asRecord(JSON.parse(trimmed));
      if (!obj) continue;
      if (obj.type === 'session') {
        if (typeof obj.id === 'string' && obj.id.trim()) {
          sessionId = obj.id.trim();
        }
        continue;
      }
      entries.push(obj);
    } catch {
      // Skip malformed line (or the half-written last one)
    }
  }

  if (entries.length === 0) return null;

  // Pi's active tip on load is the last entry of any type (a label or a model change too); the branch it shows is
  // that entry's parentId chain. Files without ids (the first, linear format) read in order.
  const byId = new Map<string, Record<string, unknown>>();
  for (const entry of entries) {
    if (typeof entry.id === 'string' && entry.id) {
      byId.set(entry.id, entry);
    }
  }

  let orderedEntries: Record<string, unknown>[] = entries;
  const lastEntry = entries[entries.length - 1];
  if (typeof lastEntry?.id === 'string' && byId.size > 0) {
    const branch: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    let cursor: Record<string, unknown> | undefined = lastEntry;
    while (cursor) {
      const cid = typeof cursor.id === 'string' ? cursor.id : '';
      if (cid) {
        if (seen.has(cid)) break;
        seen.add(cid);
      }
      branch.push(cursor);
      const pid: string = typeof cursor.parentId === 'string' ? cursor.parentId : '';
      cursor = pid ? byId.get(pid) : undefined;
    }
    if (branch.length > 0) {
      orderedEntries = branch.reverse();
    }
  }

  const messages: ChatMessage[] = [];
  const toolIndex = new Map<string, ChatToolCall>();
  let msgSeq = 0;
  // What the session is set to use: the latest model and thinking level on the branch, as Pi itself reads them.
  let currentModel: string | undefined;
  let currentEffort: string | undefined;

  for (const entry of orderedEntries) {
    const id = typeof entry.id === 'string' && entry.id ? entry.id : `pi-${++msgSeq}`;
    const entryTs = toIsoTimestamp(entry.timestamp);

    switch (entry.type) {
      case 'model_change':
        currentModel = asString(entry.modelId).trim() || currentModel;
        continue;
      case 'thinking_level_change':
        currentEffort = asString(entry.thinkingLevel).trim() || currentEffort;
        continue;
      case 'compaction': {
        const summary = asString(entry.summary).trim();
        const tokensBefore =
          typeof entry.tokensBefore === 'number' && entry.tokensBefore > 0 ? entry.tokensBefore : 0;
        messages.push(
          sessionEventMessage(
            id,
            {
              name: 'Context',
              summary: tokensBefore
                ? `Context compacted (${shortTokenCount(tokensBefore)} tokens)`
                : 'Context compacted',
              output: summary ? truncateText(summary, MAX_TOOL_OUTPUT_CHARS) : undefined,
              status: 'done',
            },
            entryTs,
          ),
        );
        continue;
      }
      case 'branch_summary': {
        const summary = asString(entry.summary).trim();
        messages.push(
          sessionEventMessage(
            id,
            {
              name: 'Branch',
              summary: 'Branch summary',
              output: summary ? truncateText(summary, MAX_TOOL_OUTPUT_CHARS) : undefined,
              status: 'done',
            },
            entryTs,
          ),
        );
        continue;
      }
      case 'custom_message': {
        if (entry.display === true) {
          const note = piNoteMessage(id, entry.content, entryTs);
          if (note) messages.push(note);
        }
        continue;
      }
      case 'session_info': {
        const name = asString(entry.name).trim();
        if (name) {
          messages.push(
            sessionEventMessage(id, { name: 'Session', summary: collapseOneLine(`Named "${name}"`), status: 'done' }, entryTs),
          );
        }
        continue;
      }
      case 'message':
        break;
      default:
        // label, context_edit (it changes only what the model sees), custom, usage: not part of the chat.
        continue;
    }

    const m = asRecord(entry.message);
    if (!m) continue;
    const role = asString(m.role).trim().toLowerCase();
    const ts = entryTs ?? toIsoTimestamp(m.timestamp);

    if (role === 'user') {
      const text = extractPiTextContent(m.content);
      if (text) {
        messages.push({ id, role: 'user', text, timestamp: ts });
      }
      continue;
    }

    if (role === 'assistant') {
      const textParts: string[] = [];
      const thinkingParts: string[] = [];
      const tools: ChatToolCall[] = [];

      if (typeof m.content === 'string') {
        if (m.content.trim()) textParts.push(m.content.trim());
      } else if (Array.isArray(m.content)) {
        for (const item of m.content) {
          const block = asRecord(item);
          if (!block) continue;
          if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            textParts.push(block.text.trim());
          } else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
            thinkingParts.push(block.thinking.trim());
          } else if (block.type === 'toolCall') {
            const name = asString(block.name).trim() || 'tool';
            const callId = asString(block.id).trim() || `${id}-tool-${tools.length + 1}`;
            const rawArgs = block.arguments;
            const toolCall: ChatToolCall = {
              id: callId,
              name,
              summary: summarizeToolCall(name, rawArgs),
              input:
                rawArgs !== undefined
                  ? truncateText(
                      typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs, null, 2),
                      getToolInputCharLimit(name),
                    )
                  : undefined,
              status: 'running',
            };
            tools.push(toolCall);
            toolIndex.set(callId, toolCall);
          }
        }
      }

      const thinkingRaw = thinkingParts.join('\n\n').trim();
      const thinking = thinkingRaw ? truncateText(thinkingRaw, MAX_THINKING_CHARS) : undefined;
      const requestedModel = asString(m.model).trim();
      const model = asString(m.responseModel).trim() || requestedModel || undefined;
      // The Pi thinking level the reply was requested with (the provider's own level is providerThinkingLevel).
      const effort = asString(m.thinkingLevel).trim() || undefined;
      if (requestedModel) currentModel = requestedModel;
      if (effort) currentEffort = effort;

      const stopReason = asString(m.stopReason).trim().toLowerCase();
      const interrupted = stopReason === 'aborted';
      const errDetail = interrupted
        ? null
        : (extractErrorText(m.errorMessage) ??
          extractErrorText(m.error) ??
          (stopReason === 'error' ? 'Request failed' : null));
      const stopped = stoppedReplyText(textParts.join('\n\n').trim(), interrupted, errDetail);
      // Pi never runs the tool calls of a reply that stopped.
      if (interrupted || errDetail) {
        for (const tool of tools) {
          if (tool.status === 'running') tool.status = 'error';
        }
      }

      if (!stopped.text && !thinking && tools.length === 0) continue;

      messages.push({
        id,
        role: 'assistant',
        text: stopped.text,
        thinking,
        tools: tools.length > 0 ? tools : undefined,
        model,
        ...(effort ? { effort } : {}),
        timestamp: ts,
        ...(stopped.isError ? { isError: true } : {}),
      });
      continue;
    }

    if (role === 'toolresult') {
      const callId = asString(m.toolCallId).trim();
      const target = callId ? toolIndex.get(callId) : undefined;
      if (target) {
        const outputText = extractPiTextContent(m.content);
        if (outputText) {
          target.output = truncateMiddle(outputText, MAX_TOOL_OUTPUT_CHARS);
        }
        target.status = m.isError === true ? 'error' : 'done';
        // The edit tool's result carries the change as a unified diff: show it instead of the raw arguments.
        const patch = asString(asRecord(m.details)?.patch).replace(/\r\n/g, '\n').trim();
        if (patch) target.input = truncateText(patch, MAX_DIFF_INPUT_CHARS);
      }
      continue;
    }

    if (role === 'bashexecution') {
      messages.push(
        userShellMessage(
          id,
          {
            command: asString(m.command).trim(),
            output: asString(m.output),
            exitCode: typeof m.exitCode === 'number' ? m.exitCode : null,
            cancelled: m.cancelled === true,
            truncated: m.truncated === true,
          },
          ts,
        ),
      );
      continue;
    }

    // An extension message stored as a message entry (sessions from before custom_message entries).
    if (role === 'custom' && m.display === true) {
      const note = piNoteMessage(id, m.content, ts);
      if (note) messages.push(note);
    }
    // system: the prompt and tool loadout, never shown.
  }

  if (messages.length === 0) return null;

  const capped = messages.length > MAX_MESSAGES ? messages.slice(-MAX_MESSAGES) : messages;
  const lastPreview = computeLastPreview(capped);
  const lastActivityAt = resolveLastMessageTimestamp(capped, updatedAt);

  return {
    source: 'pi',
    sessionId,
    messages: capped,
    lastPreview,
    updatedAt: lastActivityAt,
    ...(currentModel || currentEffort
      ? {
          settings: {
            ...(currentModel ? { model: currentModel } : {}),
            ...(currentEffort ? { effort: currentEffort } : {}),
          },
        }
      : {}),
  };
}


async function readOrParsePiFile(
  filePath: string,
  fallbackSessionId: string,
): Promise<ChatTranscript | null> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) return null;
  } catch {
    return null;
  }

  const cached = transcriptCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.transcript;
  }

  let raw: string;
  let truncatedHead: boolean;
  try {
    const tail = await readTailUtf8(filePath, stat.size, MAX_PI_TAIL_READ_BYTES);
    raw = tail.text;
    truncatedHead = tail.truncatedHead;
  } catch {
    return null;
  }

  let resolvedFallbackSessionId = fallbackSessionId;
  if (truncatedHead) {
    const head = await readFileHead(filePath, stat.size, 4096);
    const firstLine = head.split(/\r?\n/, 1)[0]?.trim();
    if (firstLine) {
      try {
        const parsed = JSON.parse(firstLine) as Record<string, unknown>;
        if (parsed.type === 'session' && typeof parsed.id === 'string' && parsed.id.trim()) {
          resolvedFallbackSessionId = parsed.id.trim();
        }
      } catch {
        // Ignore malformed head line; use fallbackSessionId
      }
    }
  }

  const transcript = parsePiJsonlContent(raw, resolvedFallbackSessionId, Math.round(stat.mtimeMs));
  if (!transcript) return null;

  transcriptCache.set(filePath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    transcript,
    continuedInSessionId: null,
    titles: new Set(),
  });

  return transcript;
}


/** A Pi header line is a few hundred bytes (type, version, id, timestamp, cwd, parentSession). */
const PI_HEADER_READ_BYTES = 8 * 1024;

/** Newest files of a flat session folder whose header is read to find this cwd's sessions. */
const MAX_PI_FLAT_DIR_HEADER_READS = 50;


interface PiSessionFile {
  fullPath: string;
  name: string;
  stat: fs.Stats;
}


/** The non-empty `.jsonl` files of one folder, newest first. Only names `nameFilter` accepts are stat'ed. */
async function listPiSessionFiles(
  dir: string,
  nameFilter?: (name: string) => boolean,
): Promise<PiSessionFile[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: PiSessionFile[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
    if (nameFilter && !nameFilter(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    try {
      const stat = await fs.promises.stat(fullPath);
      if (stat.size > 0) files.push({ fullPath, name: entry.name, stat });
    } catch {
      // Ignore unreadable file
    }
  }
  return files.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
}


/** The header line of a Pi session file: `{type: "session", id, cwd, …}`. */
async function readPiSessionHeader(filePath: string, size: number): Promise<{ id: string; cwd: string } | null> {
  const head = await readFileHead(filePath, size, PI_HEADER_READ_BYTES);
  const firstLine = head.split(/\r?\n/, 1)[0]?.trim();
  if (!firstLine) return null;
  try {
    const header = asRecord(JSON.parse(firstLine));
    if (header?.type !== 'session') return null;
    return { id: asString(header.id).trim(), cwd: asString(header.cwd).trim() };
  } catch {
    return null;
  }
}


async function readPiSessionDirSetting(settingsPath: string): Promise<string | null> {
  try {
    const value = asRecord(JSON.parse(await fs.promises.readFile(settingsPath, 'utf8')))?.sessionDir;
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}


/**
 * Folders where Pi keeps every session flat instead of in the cwd's own folder: PI_CODING_AGENT_SESSION_DIR and the
 * `sessionDir` setting (the project's .pi/settings.json over the global one). A `--session-dir` flag is not visible
 * from here.
 */
async function getPiFlatSessionDirs(cwd: string): Promise<string[]> {
  const dirs: string[] = [];
  const fromEnv = process.env.PI_CODING_AGENT_SESSION_DIR?.trim();
  if (fromEnv) dirs.push(path.resolve(cwd, expandPiHomePath(fromEnv)));
  for (const settingsPath of [path.join(cwd, '.pi', 'settings.json'), path.join(getPiAgentDir(), 'settings.json')]) {
    const setting = await readPiSessionDirSetting(settingsPath);
    if (setting) {
      dirs.push(path.resolve(cwd, expandPiHomePath(setting)));
      break;
    }
  }
  return Array.from(new Set(dirs));
}


/**
 * The file of a session herdr names by id alone: `<timestamp>_<id>.jsonl` exactly, with that id in its header. A
 * name that merely contains the id is another session's.
 */
async function findPiSessionFileById(id: string, cwd: string, sessionsRoot: string): Promise<string | null> {
  const suffix = `_${id}.jsonl`;
  const dirs = [path.join(sessionsRoot, encodePiSessionDir(cwd)), ...(await getPiFlatSessionDirs(cwd))];
  for (const dir of dirs) {
    for (const file of await listPiSessionFiles(dir, (name) => name.endsWith(suffix))) {
      const header = await readPiSessionHeader(file.fullPath, file.stat.size);
      if (header?.id === id) return file.fullPath;
    }
  }
  return null;
}


/** This cwd's sessions, newest first: its own folder, and the flat folders' files whose header names this cwd. */
async function listPiSessionsForCwd(cwd: string, sessionsRoot: string): Promise<PiSessionFile[]> {
  const files = await listPiSessionFiles(path.join(sessionsRoot, encodePiSessionDir(cwd)));
  const seen = new Set(files.map((f) => normalizeFsPath(f.fullPath)));
  const target = normalizeFsPath(cwd);
  for (const dir of await getPiFlatSessionDirs(cwd)) {
    for (const file of (await listPiSessionFiles(dir)).slice(0, MAX_PI_FLAT_DIR_HEADER_READS)) {
      const key = normalizeFsPath(file.fullPath);
      if (seen.has(key)) continue;
      const header = await readPiSessionHeader(file.fullPath, file.stat.size);
      if (!header?.cwd || normalizeFsPath(path.resolve(header.cwd)) !== target) continue;
      seen.add(key);
      files.push(file);
    }
  }
  return files.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
}


export async function readPiTranscript(
  pane: HerdrPane,
  opts?: TranscriptReaderOptions,
): Promise<ChatTranscript | null> {
  const agentSession = pane.agent_session;
  const sessionValue = typeof agentSession?.value === 'string' ? agentSession.value.trim() : '';
  const visibleText = opts?.visibleText;

  // Pi's startup screen is a new session, whatever herdr last reported.
  if (visibleText?.trim() && isFreshPiScreen(visibleText)) {
    return null;
  }

  // herdr reports the session file at session start and agent start, but Pi writes it only at the first message:
  // a reported file that does not exist yet is a new, empty session. Never fall back to another file in the
  // folder: that is the previous chat.
  if (sessionValue && (agentSession?.kind === 'path' || sessionValue.endsWith('.jsonl'))) {
    return readOrParsePiFile(sessionValue, path.basename(sessionValue, '.jsonl'));
  }

  const rawCwd = typeof pane.cwd === 'string' ? pane.cwd.trim() : '';
  if (!rawCwd) return null;
  const cwd = path.resolve(rawCwd);
  const sessionsRoot = opts?.piSessionsDir ?? getDefaultPiSessionsDir();

  // An id alone (a session Pi does not save has no file): that session's file, or nothing.
  if (sessionValue) {
    const filePath = await findPiSessionFileById(sessionValue, cwd, sessionsRoot);
    return filePath ? readOrParsePiFile(filePath, sessionValue) : null;
  }

  // Nothing reported (no herdr hook): the session on screen, else this folder's newest. A blank screen (Pi still
  // starting) shows none.
  if (visibleText && isFreshPiScreen(visibleText)) return null;
  const candidates = await listPiSessionsForCwd(cwd, sessionsRoot);
  if (candidates.length === 0) return null;

  if (visibleText?.trim()) {
    for (const cand of candidates.slice(0, MAX_VISIBLE_MATCH_CANDIDATES)) {
      const transcript = await readOrParsePiFile(cand.fullPath, path.basename(cand.name, '.jsonl'));
      if (transcript && transcriptMatchesVisibleText(transcript, visibleText)) {
        return transcript;
      }
    }
  }

  // Another Pi pane works in this folder: the newest session is as likely to be that pane's.
  if (opts?.sharedCwd) return null;

  const newest = candidates[0];
  if (Date.now() - newest.stat.mtimeMs < CWD_FALLBACK_MAX_AGE_MS) {
    return readOrParsePiFile(newest.fullPath, path.basename(newest.name, '.jsonl'));
  }

  return null;
}


/** Pi's agent name as herdr may report it (lower-cased): "pi" or its symbol "π". */
export function isPiAgentName(agentName: string): boolean {
  return agentName === 'pi' || agentName === 'π';
}


export const piAdapter: TranscriptAdapter = {
  id: 'pi',
  match: isPiAgentName,
  matchTitle: (title: string) => PI_TITLE_RE.test(title),
  visibleTextMode: 'always',
  isFreshScreen: isFreshPiScreen,
  read: async (pane: HerdrPane, opts?: TranscriptReaderOptions): Promise<ChatTranscript | null> => {
    return readPiTranscript(pane, opts);
  },
};
