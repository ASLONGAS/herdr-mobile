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
  MAX_DIFF_INPUT_CHARS,
  MAX_MESSAGES,
  MAX_THINKING_CHARS,
  MAX_TOOL_INPUT_CHARS,
  MAX_TOOL_OUTPUT_CHARS,
  MAX_VISIBLE_MATCH_CANDIDATES,
  asRecord,
  asString,
  basenameOfPath,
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
  parseMaybeJsonObject,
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

const OPENCODE_TITLE_RE = /^opencode(?:\s|$|-)/i;


const OPENCODE_DIVIDER_RE =
  /^[\s─━═┄┅┈┉╭╮╰╯┌┐└┘├┤┬┴┼╔╗╚╝╠╣╦╩╬│┃║╹╻╸╺╵╷|▀▄█▌▐░▒▓▘▝▙▚▛▜▞▟▔▁\-_=~·•*]+$/;

const OPENCODE_SHELL_BOOTSTRAP_RE =
  /^(?:(?:\([^)]+\)\s*)?PS\s+[^>]*>(?:\s*(?:&\s*)?.*)?$|Windows PowerShell\b|PowerShell\s+7\b|Copyright\s*\(C\)\s*Microsoft\b|Loading personal and system profiles\b|[❯›>$]\s*(?:&\s*)?opencode(?:\s+.*)?$)/i;

const OPENCODE_STARTUP_CHROME_RE =
  /^Ask anything[….]+|^Build\s*·\s*.*\bOpenCode\b|\btab\s+agents\b.*\bctrl\+p\b|^[●•]\s*Tip\b|^~\s+\d+\.\d+\.\d+$/i;

/** The top row of the logo OpenCode draws only on its home screen, where the next message starts a new session. */
const OPENCODE_LOGO_TOP_RE = /^█▀▀█\s*█▀▀█\s*█▀▀█\s*█▀▀▄/;


/**
 * OpenCode's home screen: its logo (whatever tip or typed draft shows under it), or nothing but startup chrome.
 * A conversation never shows the logo.
 */
export function isFreshOpenCodeScreen(visibleText?: string): boolean {
  if (!visibleText) return false;
  const lines = visibleText.split(/\r?\n/);
  let onlyChrome = true;

  for (const rawLine of lines) {
    const line = rawLine
      .replace(/^\s*[│┃║|]\s?/, '')
      .replace(/\s?[│┃║|]\s*$/, '')
      .trim();
    if (!line) continue;
    if (OPENCODE_LOGO_TOP_RE.test(line)) return true;
    if (OPENCODE_DIVIDER_RE.test(line)) continue;
    if (/^[❯›>$]\s*$/.test(line)) continue;
    if (OPENCODE_SHELL_BOOTSTRAP_RE.test(line)) continue;
    if (OPENCODE_STARTUP_CHROME_RE.test(line)) continue;

    onlyChrome = false;
  }

  return onlyChrome;
}


export interface OpenCodeMessageRow {
  id: string;
  time_created: number;
  time_updated: number;
  data: string;
}


export interface OpenCodePartRow {
  id: string;
  message_id: string;
  time_created: number;
  time_updated: number;
  data: string;
}


/** OpenCode's data folder: $XDG_DATA_HOME/opencode, else ~/.local/share/opencode, on every OS (Windows too). */
function getOpenCodeDataDir(): string {
  const xdgData = process.env.XDG_DATA_HOME?.trim();
  return path.join(xdgData || path.join(os.homedir(), '.local', 'share'), 'opencode');
}


/** OpenCode's database: OPENCODE_DB (a path, or a file name in the data folder), else opencode.db. */
function getDefaultOpenCodeDbPath(): string | null {
  const override = process.env.OPENCODE_DB?.trim();
  if (override) return override === ':memory:' ? null : path.resolve(getOpenCodeDataDir(), override);
  return path.join(getOpenCodeDataDir(), 'opencode.db');
}


/** The database of a release channel other than latest/beta/dev: `opencode-<channel>.db`. */
const OPENCODE_CHANNEL_DB_RE = /^opencode-[A-Za-z0-9._-]+\.db$/;


/** The databases a session can be in: OpenCode's own, then other release channels' beside it. */
async function listOpenCodeDbPaths(opts?: TranscriptReaderOptions): Promise<string[]> {
  if (opts?.opencodeDbPath) return [opts.opencodeDbPath];
  const primary = getDefaultOpenCodeDbPath();
  if (!primary) return [];
  if (process.env.OPENCODE_DB?.trim()) return [primary];
  const dataDir = getOpenCodeDataDir();
  let names: string[];
  try {
    names = await fs.promises.readdir(dataDir);
  } catch {
    return [primary];
  }
  return [primary, ...names.filter((n) => OPENCODE_CHANNEL_DB_RE.test(n)).sort().map((n) => path.join(dataDir, n))];
}


/** A row of OpenCode 2.x's `session_message`: `type` is the row's kind, `seq` its order in the session. */
export interface OpenCodeV2MessageRow {
  id: string;
  type: string;
  seq: number;
  time_created: number;
  time_updated: number;
  data: string;
}


/** A row of OpenCode 2.2+'s `session_part`: one item of an assistant row's content, in `ordinal` order. */
export interface OpenCodeV2PartRow {
  message_id: string;
  ordinal: number;
  type?: string;
  data: string;
}


/** What a session's own row says about its messages. */
export interface OpenCodeSessionContext {
  /** `revert.messageID`: `/undo` hides this message and everything after it. */
  revertMessageId?: string;
  /** The session's model (`{id, providerID, variant?}`), for settings when no message names one. */
  sessionModel?: unknown;
  /** The session is not running (`time_busy <= coalesce(time_idle, -1)`): a call still "running" was cut off. */
  idle?: boolean;
}


function parseOpenCodeJson(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string') return asRecord(raw);
  try {
    return asRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}


/**
 * A model reference: 1.x `{modelID, providerID, variant}`, 2.x `{id, providerID, variant}`. The variant is the
 * reasoning effort the user picked (e.g. "high"); without one it is the model's default, which is not recorded.
 */
function openCodeModelOf(value: unknown): ChatSettings | null {
  const rec = parseOpenCodeJson(value);
  const model = asString(rec?.modelID).trim() || asString(rec?.id).trim();
  if (!model) return null;
  const effort = asString(rec?.variant).trim();
  return effort ? { model, effort } : { model };
}


/** A reply the user stopped (Esc): 1.x MessageAbortedError, 2.x an error of type "aborted". */
function isOpenCodeAbort(error: unknown): boolean {
  const rec = asRecord(error);
  return rec !== null && (asString(rec.name) === 'MessageAbortedError' || asString(rec.type) === 'aborted');
}


const OPENCODE_SHELL_TOOL_RE = /^(?:bash|shell)$/i;

const OPENCODE_FILE_TOOL_RE = /^(?:read|edit|write|patch|apply_patch|multiedit)$/i;

/** Tool errors that are a person saying no (1.x writes prose; 2.x a message with a type). */
const OPENCODE_DECLINED_RE =
  /rejected permission|user rejected|user declined|declined this|dismissed this question|specified a rule which prevents|permission denied/i;

const OPENCODE_INTERRUPTED_RE = /execution (?:was )?(?:aborted|interrupted)|^interrupted\b/i;


/** Why a tool call ended in an error when the tool itself did not fail: "Declined" or "Interrupted" (Esc). */
function openCodeToolErrorNote(error: unknown, errText: string, metadata: Record<string, unknown>): string {
  const type = asString(asRecord(error)?.type);
  if (OPENCODE_DECLINED_RE.test(errText) || /declin|reject|dismiss|permission/i.test(type)) return 'Declined';
  if (metadata.interrupted === true || OPENCODE_INTERRUPTED_RE.test(errText) || /abort|interrupt/i.test(type)) {
    return 'Interrupted';
  }
  return '';
}


/** A tool call's result text: 1.x `state.output`, 2.x the text items of `state.content`. */
function openCodeToolResultText(state: Record<string, unknown>): string {
  if (typeof state.output === 'string') return state.output.trim();
  if (Array.isArray(state.content)) {
    return state.content
      .map((item) => {
        const rec = asRecord(item);
        if (rec?.type === 'text') return asString(rec.text);
        if (rec?.type === 'file') return asString(rec.name) ? `[file: ${asString(rec.name)}]` : '[file]';
        return '';
      })
      .filter((text) => text.trim())
      .join('\n')
      .trim();
  }
  return serializeTruncated(state.output, MAX_TOOL_OUTPUT_CHARS) ?? '';
}


/** The change a file tool made, as a unified diff: `metadata.files[].patch` (2.x, 1.x apply_patch) or `diff` (1.x). */
function openCodeToolDiff(metadata: Record<string, unknown>): string {
  const patches = Array.isArray(metadata.files)
    ? metadata.files.map((f) => asString(asRecord(f)?.patch).replace(/\r\n/g, '\n').trim()).filter(Boolean)
    : [];
  if (patches.length > 0) return patches.join('\n');
  return typeof metadata.diff === 'string' ? metadata.diff.replace(/\r\n/g, '\n').trim() : '';
}


/** A question call's answers (`metadata.answers`: the labels picked, one list per question). */
function openCodeQuestionAnswers(input: Record<string, unknown>, metadata: Record<string, unknown>): string {
  if (!Array.isArray(metadata.answers)) return '';
  const questions = Array.isArray(input.questions) ? input.questions.map(asRecord) : [];
  return metadata.answers
    .map((answer, i) => {
      const question = questions[i];
      const label =
        asString(question?.question).trim() || asString(question?.header).trim() || `Question ${i + 1}`;
      const picked = Array.isArray(answer)
        ? answer.filter((a): a is string => typeof a === 'string' && a.trim() !== '')
        : [];
      return `${label}\n→ ${picked.length > 0 ? picked.join(', ') : 'No answer'}`;
    })
    .join('\n');
}


/** A todo list (`[{content, status}]`) as checklist lines and a count. */
function openCodeTodoList(raw: unknown): { lines: string[]; summary: string } | null {
  if (!Array.isArray(raw)) return null;
  const todos = raw
    .map(asRecord)
    .filter((t): t is Record<string, unknown> => t !== null && asString(t.content).trim() !== '');
  if (todos.length === 0) return { lines: [], summary: 'Todos cleared' };
  const marks: Record<string, string> = { completed: '[x]', in_progress: '[~]', cancelled: '[-]' };
  const done = todos.filter((t) => t.status === 'completed').length;
  return {
    lines: todos.map((t) => `${marks[asString(t.status)] ?? '[ ]'} ${collapseOneLine(asString(t.content), 200)}`),
    summary: `${done}/${todos.length} done`,
  };
}


function openCodeToolFileNames(name: string, input: Record<string, unknown>, metadata: Record<string, unknown>): string[] {
  const names = new Set<string>();
  if (Array.isArray(metadata.files)) {
    for (const entry of metadata.files) {
      const file = asRecord(entry);
      const p = asString(file?.file) || asString(file?.relativePath) || asString(file?.filePath);
      if (p.trim()) names.add(basenameOfPath(p));
    }
  }
  if (names.size === 0 && OPENCODE_FILE_TOOL_RE.test(name)) {
    const p = asString(input.filePath) || asString(input.file_path) || asString(input.path);
    if (p.trim()) names.add(basenameOfPath(p));
  }
  return Array.from(names);
}


function openCodeToolSummary(
  name: string,
  rawInput: unknown,
  input: Record<string, unknown>,
  metadata: Record<string, unknown>,
  todoSummary: string | undefined,
): string {
  const lower = name.toLowerCase();
  if (OPENCODE_SHELL_TOOL_RE.test(name)) {
    const text = asString(input.description).trim() || asString(input.command).trim();
    if (text) return collapseOneLine(text);
  }
  if (lower === 'question') {
    const questions = Array.isArray(input.questions) ? input.questions.map(asRecord) : [];
    const first = asString(questions[0]?.question).trim() || asString(questions[0]?.header).trim();
    if (first) return collapseOneLine(questions.length > 1 ? `${first} (+${questions.length - 1})` : first);
  }
  if (todoSummary) return todoSummary;
  const files = openCodeToolFileNames(name, input, metadata);
  if (files.length > 0) {
    return collapseOneLine(files.length <= 2 ? files.join(', ') : `${files.slice(0, 2).join(', ')} +${files.length - 2}`);
  }
  if (lower === 'subagent' || lower === 'task') {
    const text = asString(input.description).trim() || asString(input.prompt).trim();
    if (text) return collapseOneLine(text);
  }
  return summarizeToolCall(name, rawInput);
}


function openCodeToolInputText(state: Record<string, unknown>, name: string): string | undefined {
  const limit = getToolInputCharLimit(name);
  const raw = state.input;
  // 2.x streaming: the arguments so far, as text
  if (typeof raw === 'string') return raw.trim() ? truncateText(raw.trim(), limit) : undefined;
  const rec = asRecord(raw);
  if (rec && Object.keys(rec).length > 0) return truncateText(JSON.stringify(rec, null, 2), limit);
  if (!rec && raw !== undefined && raw !== null) return serializeTruncated(raw, limit);
  // 1.x pending: the arguments streamed so far
  return typeof state.raw === 'string' && state.raw.trim() ? truncateText(state.raw.trim(), limit) : undefined;
}


interface OpenCodeToolRow {
  tool: ChatToolCall;
  /** A shell call whose command OpenCode moved to the background: it keeps running after the turn. */
  background: boolean;
  shellId?: string;
}


/**
 * One tool call, from a 1.x `tool` part or a 2.x `tool` content item. States: 1.x pending/running/completed
 * `{output, title, metadata}`/error `{error: string}`; 2.x streaming/running/completed `{content[], metadata}`/error
 * `{error: {type, message}}`. A completed call can still be an error (a shell exit ≠ 0) or still running (a shell
 * moved to the background, `metadata.status: "running"`).
 */
function buildOpenCodeToolRow(part: Record<string, unknown>, fallbackId: string): OpenCodeToolRow {
  // 1.x names the tool `tool` and the call `callID`; 2.x `name` and `id`.
  const name = asString(part.tool).trim() || asString(part.name).trim() || 'tool';
  const lower = name.toLowerCase();
  const id = asString(part.callID).trim() || asString(part.callId).trim() || asString(part.id).trim() || fallbackId;
  const state = asRecord(part.state) ?? {};
  const stateStatus = asString(state.status).trim().toLowerCase();
  const metadata = asRecord(state.metadata) ?? {};
  const input = parseMaybeJsonObject(state.input) ?? {};
  const finished = stateStatus === 'completed' || stateStatus === 'done';
  const exit = typeof metadata.exit === 'number' ? metadata.exit : null;
  const failedExit = exit !== null && exit !== 0;
  const background = finished && metadata.status === 'running';

  let status: ChatToolCall['status'] = 'running'; // pending, streaming, running
  if (stateStatus === 'error') status = 'error';
  else if (finished) status = background ? 'running' : failedExit ? 'error' : 'done';

  let output = '';
  if (stateStatus === 'error') {
    const errText = (
      typeof state.error === 'string'
        ? state.error
        : asString(asRecord(state.error)?.message) || extractErrorText(state.error) || ''
    ).trim();
    const note = openCodeToolErrorNote(state.error, errText, metadata);
    output = [note && errText ? `${note}: ${errText}` : note || errText, openCodeToolResultText(state)]
      .filter(Boolean)
      .join('\n');
  } else if (finished) {
    output = (lower === 'question' && openCodeQuestionAnswers(input, metadata)) || openCodeToolResultText(state);
    if (failedExit) output = [output, `[exit code ${exit}]`].filter(Boolean).join('\n');
  }
  const todos = lower === 'todowrite' ? openCodeTodoList(input.todos ?? metadata.todos) : null;
  if (todos) output = todos.lines.join('\n');

  const diff = openCodeToolDiff(metadata);
  const command = OPENCODE_SHELL_TOOL_RE.test(name) ? asString(input.command).trim() : '';
  const inputText = diff
    ? truncateText(diff, MAX_DIFF_INPUT_CHARS)
    : command
      ? truncateText(command, MAX_TOOL_INPUT_CHARS)
      : todos
        ? undefined
        : openCodeToolInputText(state, name);

  const shellId = asString(metadata.shellID).trim();
  return {
    tool: {
      id,
      name,
      summary: asString(state.title).trim() || openCodeToolSummary(name, state.input, input, metadata, todos?.summary),
      input: inputText,
      output: output ? truncateMiddle(output, MAX_TOOL_OUTPUT_CHARS) : undefined,
      status,
    },
    background,
    ...(shellId ? { shellId } : {}),
  };
}


function finishOpenCodeTranscript(
  sessionId: string,
  messages: ChatMessage[],
  settings: ChatSettings | null,
  context: OpenCodeSessionContext,
  fallbackUpdatedAt: number,
  keepRunning: Set<ChatToolCall>,
): ChatTranscript | null {
  if (messages.length === 0) return null;

  if (context.idle) {
    // The session is not running, so a call still "running" was cut off (OpenCode stopped mid-call).
    for (const msg of messages) {
      for (const tool of msg.tools ?? []) {
        if (tool.status !== 'running' || keepRunning.has(tool)) continue;
        tool.status = 'error';
        tool.output = tool.output ? `${tool.output}\nInterrupted` : 'Interrupted';
      }
    }
  }

  const capped = messages.length > MAX_MESSAGES ? messages.slice(-MAX_MESSAGES) : messages;
  const current = settings ?? openCodeModelOf(context.sessionModel);
  return {
    source: 'opencode',
    sessionId,
    messages: capped,
    lastPreview: computeLastPreview(capped),
    updatedAt: resolveLastMessageTimestamp(capped, fallbackUpdatedAt),
    ...(current ? { settings: current } : {}),
  };
}


/** An OpenCode 1.x session: `message` rows (data has the role) and their `part` rows. */
export function parseOpenCodeSessionRows(
  sessionId: string,
  messageRows: OpenCodeMessageRow[],
  partRows: OpenCodePartRow[],
  fallbackUpdatedAt: number = Date.now(),
  context: OpenCodeSessionContext = {},
): ChatTranscript | null {
  if (messageRows.length === 0) return null;

  const partsByMessage = new Map<string, OpenCodePartRow[]>();
  for (const part of partRows) {
    const arr = partsByMessage.get(part.message_id);
    if (arr) {
      arr.push(part);
    } else {
      partsByMessage.set(part.message_id, [part]);
    }
  }

  // 1.x orders a session's messages by creation time, then id.
  const rows = [...messageRows].sort(
    (a, b) => a.time_created - b.time_created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const messages: ChatMessage[] = [];
  const keepRunning = new Set<ChatToolCall>();
  let settings: ChatSettings | null = null;

  for (const row of rows) {
    // `/undo` hides the message it went back to and everything after it.
    if (context.revertMessageId && row.id === context.revertMessageId) break;
    const meta = parseOpenCodeJson(row.data);
    if (!meta) continue;

    const role = asString(meta.role).trim().toLowerCase();
    if (role !== 'user' && role !== 'assistant') continue;
    // A prompt records the model picked for it; a reply the model and variant that wrote it.
    const rowModel =
      role === 'assistant'
        ? (openCodeModelOf({ modelID: meta.modelID, variant: meta.variant }) ?? openCodeModelOf(meta.model))
        : openCodeModelOf(meta.model);
    if (rowModel) settings = rowModel;

    const textParts: string[] = [];
    const thinkingParts: string[] = [];
    const tools: ChatToolCall[] = [];
    let compaction = false;

    for (const partRow of partsByMessage.get(row.id) ?? []) {
      const part = parseOpenCodeJson(partRow.data);
      if (!part) continue;
      const partType = asString(part.type).trim().toLowerCase();
      if (partType === 'text') {
        const text = asString(part.text).trim();
        if (text && part.ignored !== true && part.synthetic !== true) textParts.push(text);
      } else if (partType === 'reasoning' || partType === 'thinking') {
        const text = asString(part.text).trim();
        if (text) thinkingParts.push(text);
      } else if (partType === 'tool') {
        const built = buildOpenCodeToolRow(part, partRow.id);
        if (built.background) keepRunning.add(built.tool);
        tools.push(built.tool);
      } else if (partType === 'compaction') {
        compaction = true;
      }
      // file, agent, subtask, step-start, step-finish, snapshot, patch, retry: not shown
    }

    const timeObj = asRecord(meta.time);
    const tsMs =
      (typeof timeObj?.completed === 'number' && timeObj.completed) ||
      (typeof timeObj?.created === 'number' && timeObj.created) ||
      (typeof row.time_updated === 'number' && row.time_updated) ||
      (typeof row.time_created === 'number' && row.time_created) ||
      undefined;
    const timestamp = toIsoTimestamp(tsMs);
    const rawText = textParts.join('\n\n').trim();
    const interrupted = role === 'assistant' && isOpenCodeAbort(meta.error);
    const errDetail = role === 'assistant' && !interrupted ? extractErrorText(meta.error) : null;

    // `/compact`: a prompt that only asks for it, then a reply (summary: true) whose text is the summary.
    if (role === 'user' && compaction && !rawText) continue;
    if (role === 'assistant' && meta.summary === true) {
      const detail = rawText || errDetail || '';
      messages.push(
        sessionEventMessage(
          row.id,
          {
            name: 'Context',
            summary: errDetail ? 'Compaction failed' : interrupted ? 'Compaction interrupted' : 'Context compacted',
            output: detail ? truncateText(detail, MAX_TOOL_OUTPUT_CHARS) : undefined,
            status: errDetail || interrupted ? 'error' : rawText || typeof timeObj?.completed === 'number' ? 'done' : 'running',
          },
          timestamp,
        ),
      );
      continue;
    }

    const thinkingRaw = thinkingParts.join('\n\n').trim();
    const thinking = thinkingRaw ? truncateText(thinkingRaw, MAX_THINKING_CHARS) : undefined;
    const stopped = stoppedReplyText(rawText, interrupted, errDetail);
    if (!stopped.text && !thinking && tools.length === 0) continue;

    messages.push({
      id: row.id,
      role,
      text: stopped.text,
      thinking,
      tools: tools.length > 0 ? tools : undefined,
      ...(role === 'assistant' && rowModel
        ? { model: rowModel.model, ...(rowModel.effort ? { effort: rowModel.effort } : {}) }
        : {}),
      timestamp,
      ...(stopped.isError ? { isError: true } : {}),
    });
  }

  return finishOpenCodeTranscript(sessionId, messages, settings, context, fallbackUpdatedAt, keepRunning);
}


/**
 * An OpenCode 2.x session: `session_message` rows in `seq` order. `type` is user, assistant (one row per model
 * step), compaction, shell (the user's `!cmd`), idle (ends a turn), synthetic, system, skill, agent-switched,
 * model-switched or location-switched. An assistant row's content is its `session_part` rows by ordinal, then any
 * content still inline.
 */
export function parseOpenCodeV2SessionRows(
  sessionId: string,
  messageRows: OpenCodeV2MessageRow[],
  partRows: OpenCodeV2PartRow[],
  fallbackUpdatedAt: number = Date.now(),
  context: OpenCodeSessionContext = {},
): ChatTranscript | null {
  if (messageRows.length === 0) return null;

  const partsByMessage = new Map<string, OpenCodeV2PartRow[]>();
  for (const part of partRows) {
    const arr = partsByMessage.get(part.message_id);
    if (arr) {
      arr.push(part);
    } else {
      partsByMessage.set(part.message_id, [part]);
    }
  }
  for (const parts of partsByMessage.values()) parts.sort((a, b) => a.ordinal - b.ordinal);

  const rows = [...messageRows].sort((a, b) => a.seq - b.seq);
  const messages: ChatMessage[] = [];
  const keepRunning = new Set<ChatToolCall>();
  const backgroundShells = new Map<string, ChatToolCall>();
  let settings: ChatSettings | null = null;
  // The current turn already shows how it ended, so its idle row adds nothing.
  let turnInterrupted = false;
  let turnFailed = false;

  for (const row of rows) {
    if (context.revertMessageId && row.id === context.revertMessageId) break;
    const data = parseOpenCodeJson(row.data);
    if (!data) continue;
    const timeObj = asRecord(data.time);
    const created = typeof timeObj?.created === 'number' ? timeObj.created : row.time_created;
    const timestamp = toIsoTimestamp(created);

    switch (row.type) {
      case 'user': {
        turnInterrupted = false;
        turnFailed = false;
        const text = asString(data.text).trim();
        if (text) messages.push({ id: row.id, role: 'user', text, timestamp });
        break;
      }
      case 'assistant': {
        const content: Record<string, unknown>[] = [];
        for (const partRow of partsByMessage.get(row.id) ?? []) {
          const part = parseOpenCodeJson(partRow.data);
          if (part) content.push(part.type === undefined && partRow.type ? { ...part, type: partRow.type } : part);
        }
        if (Array.isArray(data.content)) {
          for (const item of data.content) {
            const rec = asRecord(item);
            if (rec) content.push(rec);
          }
        }

        const textParts: string[] = [];
        const thinkingParts: string[] = [];
        const tools: ChatToolCall[] = [];
        for (const item of content) {
          if (item.type === 'text') {
            const text = asString(item.text).trim();
            if (text) textParts.push(text);
          } else if (item.type === 'reasoning') {
            const text = asString(item.text).trim();
            if (text) thinkingParts.push(text);
          } else if (item.type === 'tool') {
            const built = buildOpenCodeToolRow(item, `${row.id}-tool-${tools.length + 1}`);
            if (built.background) {
              keepRunning.add(built.tool);
              if (built.shellId) backgroundShells.set(built.shellId, built.tool);
            }
            tools.push(built.tool);
          }
        }

        const rowModel = openCodeModelOf(data.model);
        if (rowModel) settings = rowModel;
        const interrupted = isOpenCodeAbort(data.error);
        const errDetail = interrupted ? null : extractErrorText(data.error);
        if (interrupted) turnInterrupted = true;
        if (errDetail) turnFailed = true;

        const thinkingRaw = thinkingParts.join('\n\n').trim();
        const thinking = thinkingRaw ? truncateText(thinkingRaw, MAX_THINKING_CHARS) : undefined;
        const stopped = stoppedReplyText(textParts.join('\n\n').trim(), interrupted, errDetail);
        if (!stopped.text && !thinking && tools.length === 0) break;

        const completed = typeof timeObj?.completed === 'number' ? timeObj.completed : undefined;
        messages.push({
          id: row.id,
          role: 'assistant',
          text: stopped.text,
          thinking,
          tools: tools.length > 0 ? tools : undefined,
          ...(rowModel ? { model: rowModel.model, ...(rowModel.effort ? { effort: rowModel.effort } : {}) } : {}),
          timestamp: toIsoTimestamp(completed ?? created),
          ...(stopped.isError ? { isError: true } : {}),
        });
        break;
      }
      case 'model-switched': {
        const switched = openCodeModelOf(data.model);
        if (switched) settings = switched;
        break;
      }
      case 'compaction': {
        const compactionStatus = asString(data.status);
        const detail =
          compactionStatus === 'completed'
            ? asString(data.summary).trim()
            : compactionStatus === 'failed'
              ? (extractErrorText(data.error) ?? '')
              : '';
        messages.push(
          sessionEventMessage(
            row.id,
            {
              name: 'Context',
              summary:
                compactionStatus === 'failed'
                  ? 'Compaction failed'
                  : compactionStatus === 'completed'
                    ? asString(data.reason) === 'auto'
                      ? 'Context compacted (auto)'
                      : 'Context compacted'
                    : 'Compacting context…',
              output: detail ? truncateText(detail, MAX_TOOL_OUTPUT_CHARS) : undefined,
              status: compactionStatus === 'failed' ? 'error' : compactionStatus === 'completed' ? 'done' : 'running',
            },
            timestamp,
          ),
        );
        break;
      }
      case 'shell': {
        const shellStatus = asString(data.status);
        const output = asRecord(data.output);
        const message = userShellMessage(
          row.id,
          {
            command: asString(data.command).trim(),
            output: asString(output?.output),
            exitCode: typeof data.exit === 'number' ? data.exit : null,
            cancelled: shellStatus === 'killed',
            timedOut: shellStatus === 'timeout',
            truncated: output?.truncated === true,
            running: shellStatus === 'running',
          },
          timestamp,
        );
        // The user's own command runs outside the agent's turn.
        for (const tool of message.tools ?? []) keepRunning.add(tool);
        messages.push(message);
        break;
      }
      case 'synthetic': {
        // A background shell command finished: a synthetic row names its shell and how it ended.
        const meta = asRecord(data.metadata);
        const shellId = asString(meta?.shellID);
        const target = asString(meta?.source) === 'shell' && shellId ? backgroundShells.get(shellId) : undefined;
        if (target) {
          const outcome = asString(meta?.state);
          const exit = typeof meta?.exit === 'number' ? meta.exit : null;
          target.status = outcome === 'completed' && (exit === null || exit === 0) ? 'done' : 'error';
          const note = outcome === 'cancelled' ? '[cancelled]' : exit !== null && exit !== 0 ? `[exit code ${exit}]` : '';
          if (note) target.output = target.output ? `${target.output}\n${note}` : note;
          keepRunning.delete(target);
          backgroundShells.delete(shellId);
        }
        break;
      }
      case 'idle': {
        const outcome = asString(data.outcome);
        if (outcome === 'interrupted' && !turnInterrupted) {
          messages.push({ id: row.id, role: 'assistant', text: 'Interrupted', timestamp });
          turnInterrupted = true;
        } else if (outcome === 'failed' && !turnFailed) {
          const detail = extractErrorText(data.error);
          if (detail) {
            messages.push({ id: row.id, role: 'assistant', text: formatErrorDisplayText(detail), timestamp, isError: true });
            turnFailed = true;
          }
        }
        break;
      }
      default:
        // system, skill, agent-switched, location-switched: not part of the chat.
        break;
    }
  }

  return finishOpenCodeTranscript(sessionId, messages, settings, context, fallbackUpdatedAt, keepRunning);
}


interface NodeSqliteModule {
  DatabaseSync: new (
    location: string,
    options?: { readOnly?: boolean },
  ) => {
    prepare(sql: string): { all(...params: unknown[]): unknown[]; get(...params: unknown[]): unknown };
    close(): void;
  };
}


let cachedSqliteModule: NodeSqliteModule | null | undefined;


async function loadNodeSqlite(): Promise<NodeSqliteModule | null> {
  if (cachedSqliteModule !== undefined) {
    return cachedSqliteModule;
  }
  try {
    const mod = (await import('node:sqlite')) as unknown as NodeSqliteModule;
    cachedSqliteModule = typeof mod?.DatabaseSync === 'function' ? mod : null;
  } catch {
    cachedSqliteModule = null;
  }
  return cachedSqliteModule;
}


interface OpenCodeDb {
  exec(sql: string): void;
  prepare(sql: string): { all(...params: unknown[]): unknown[]; get(...params: unknown[]): unknown };
  close(): void;
}


/** Short: the read is synchronous, so a wait for OpenCode's lock holds up the whole server. */
const OPENCODE_BUSY_TIMEOUT_MS = 500;

/** The newest message rows read per session: plenty for MAX_MESSAGES chat rows. */
const OPENCODE_MAX_MESSAGE_ROWS = 400;

const OPENCODE_MAX_ROOT_SESSIONS = 200;

const OPENCODE_SESSION_COLUMNS = [
  'id',
  'parent_id',
  'directory',
  'time_updated',
  'time_archived',
  'revert',
  'model',
  'time_busy',
  'time_idle',
];


/**
 * Reads OpenCode's database, which is in WAL mode and written while we read: open it read-only, wait briefly
 * for a lock, and do every read in one transaction so messages and parts are one snapshot. Null if it failed.
 */
function readOpenCodeDb<T>(sqlite: NodeSqliteModule, dbPath: string, read: (db: OpenCodeDb) => T): T | null {
  let db: OpenCodeDb | null = null;
  let inTransaction = false;
  try {
    const Database = sqlite.DatabaseSync as unknown as new (
      location: string,
      options?: { readOnly?: boolean; timeout?: number },
    ) => OpenCodeDb;
    db = new Database(dbPath, { readOnly: true, timeout: OPENCODE_BUSY_TIMEOUT_MS });
    db.exec(`PRAGMA busy_timeout = ${OPENCODE_BUSY_TIMEOUT_MS}`);
    db.exec('BEGIN');
    inTransaction = true;
    return read(db);
  } catch {
    return null;
  } finally {
    if (db) {
      if (inTransaction) {
        try {
          db.exec('COMMIT');
        } catch {
          // The reads are done either way
        }
      }
      try {
        db.close();
      } catch {
        // Ignore close errors
      }
    }
  }
}


type OpenCodeSessionTable = 'session_v2' | 'session';


interface OpenCodeSchema {
  tables: Set<string>;
  /** The session tables' columns, which differ between versions (2.0 has no time_busy). */
  sessionColumns: Map<OpenCodeSessionTable, Set<string>>;
}


function readOpenCodeSchema(db: OpenCodeDb): OpenCodeSchema {
  const names = (rows: unknown[]) => new Set(rows.map((r) => asString(asRecord(r)?.name)).filter(Boolean));
  const tables = names(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all());
  const sessionColumns = new Map<OpenCodeSessionTable, Set<string>>();
  for (const table of ['session_v2', 'session'] as const) {
    if (tables.has(table)) sessionColumns.set(table, names(db.prepare('SELECT name FROM pragma_table_info(?)').all(table)));
  }
  return { tables, sessionColumns };
}


interface OpenCodeSessionRow {
  id: string;
  directory: string;
  timeUpdated: number;
  revert: unknown;
  model: unknown;
  /** Known where the session row records it (2.2+). */
  idle?: boolean;
}


function selectOpenCodeSessions(
  db: OpenCodeDb,
  schema: OpenCodeSchema,
  table: OpenCodeSessionTable,
  clause: string,
  params: unknown[],
): OpenCodeSessionRow[] {
  const columns = schema.sessionColumns.get(table);
  if (!columns?.has('id')) return [];
  const select = OPENCODE_SESSION_COLUMNS.filter((c) => columns.has(c)).join(', ');
  return db
    .prepare(`SELECT ${select} FROM ${table}${clause}`)
    .all(...params)
    .flatMap((raw): OpenCodeSessionRow[] => {
      const rec = asRecord(raw);
      const id = asString(rec?.id);
      if (!rec || !id) return [];
      const busyAt = typeof rec.time_busy === 'number' ? rec.time_busy : null;
      const idleAt = typeof rec.time_idle === 'number' ? rec.time_idle : -1;
      return [
        {
          id,
          directory: asString(rec.directory),
          timeUpdated: typeof rec.time_updated === 'number' ? rec.time_updated : 0,
          revert: rec.revert,
          model: rec.model,
          // A session is running while time_busy > coalesce(time_idle, -1).
          ...(columns.has('time_busy') ? { idle: !(busyAt !== null && busyAt > idleAt) } : {}),
        },
      ];
    });
}


/** A session by id: session_v2 first (2.x, and 1.x sessions an upgrade copied there), then 1.x's session table. */
function findOpenCodeSession(db: OpenCodeDb, schema: OpenCodeSchema, id: string): OpenCodeSessionRow | null {
  for (const table of ['session_v2', 'session'] as const) {
    const [row] = selectOpenCodeSessions(db, schema, table, ' WHERE id = ?', [id]);
    if (row) return row;
  }
  return null;
}


/** The newest top-level sessions in a folder: not a subagent's (no parent), not archived. */
function listOpenCodeRootSessions(db: OpenCodeDb, schema: OpenCodeSchema, targetCwd: string): OpenCodeSessionRow[] {
  const byId = new Map<string, OpenCodeSessionRow>();
  for (const table of ['session_v2', 'session'] as const) {
    const columns = schema.sessionColumns.get(table);
    if (!columns?.has('directory') || !columns.has('time_updated')) continue;
    const filters = [
      columns.has('parent_id') ? 'parent_id IS NULL' : '',
      columns.has('time_archived') ? 'time_archived IS NULL' : '',
    ].filter(Boolean);
    const clause = `${filters.length > 0 ? ` WHERE ${filters.join(' AND ')}` : ''} ORDER BY time_updated DESC LIMIT ?`;
    for (const row of selectOpenCodeSessions(db, schema, table, clause, [OPENCODE_MAX_ROOT_SESSIONS])) {
      // 2.x stores the folder with forward slashes on Windows; normalizeFsPath compares either.
      if (!byId.has(row.id) && normalizeFsPath(row.directory) === targetCwd) byId.set(row.id, row);
    }
  }
  return Array.from(byId.values()).sort((a, b) => b.timeUpdated - a.timeUpdated);
}


/** The newest row time of a session in one message store, or null when that store has none of its rows. */
function openCodeStoreUpdatedAt(db: OpenCodeDb, table: 'session_message' | 'message', sessionId: string): number | null {
  const rec = asRecord(
    db.prepare(`SELECT count(*) AS n, max(time_updated) AS t FROM ${table} WHERE session_id = ?`).get(sessionId),
  );
  return Number(rec?.n ?? 0) > 0 ? Number(rec?.t ?? 0) : null;
}


function readOpenCodeV1Chat(
  db: OpenCodeDb,
  schema: OpenCodeSchema,
  sessionId: string,
  context: OpenCodeSessionContext,
  fallbackUpdatedAt: number,
): ChatTranscript | null {
  // The newest rows before any /undo point, oldest first, and their parts.
  let before = '';
  const params: unknown[] = [sessionId];
  if (context.revertMessageId) {
    const at = asRecord(
      db.prepare('SELECT time_created, id FROM message WHERE session_id = ? AND id = ?').get(sessionId, context.revertMessageId),
    );
    if (at) {
      before = ' AND (time_created < ? OR (time_created = ? AND id < ?))';
      params.push(at.time_created, at.time_created, at.id);
    }
  }
  params.push(OPENCODE_MAX_MESSAGE_ROWS);
  const tail = `SELECT id FROM message WHERE session_id = ?${before} ORDER BY time_created DESC, id DESC LIMIT ?`;
  const messageRows = db
    .prepare(`SELECT id, time_created, time_updated, data FROM message WHERE id IN (${tail}) ORDER BY time_created ASC, id ASC`)
    .all(...params) as OpenCodeMessageRow[];
  if (messageRows.length === 0) return null;
  const partRows = schema.tables.has('part')
    ? (db
        .prepare(
          `SELECT id, message_id, time_created, time_updated, data FROM part WHERE message_id IN (${tail}) ORDER BY message_id ASC, id ASC`,
        )
        .all(...params) as OpenCodePartRow[])
    : [];
  return parseOpenCodeSessionRows(sessionId, messageRows, partRows, fallbackUpdatedAt, context);
}


function readOpenCodeV2Chat(
  db: OpenCodeDb,
  schema: OpenCodeSchema,
  sessionId: string,
  context: OpenCodeSessionContext,
  fallbackUpdatedAt: number,
): ChatTranscript | null {
  let before = '';
  const params: unknown[] = [sessionId];
  if (context.revertMessageId) {
    const at = asRecord(
      db.prepare('SELECT seq FROM session_message WHERE session_id = ? AND id = ?').get(sessionId, context.revertMessageId),
    );
    if (typeof at?.seq === 'number') {
      before = ' AND seq < ?';
      params.push(at.seq);
    }
  }
  params.push(OPENCODE_MAX_MESSAGE_ROWS);
  const tail = `SELECT id FROM session_message WHERE session_id = ?${before} ORDER BY seq DESC LIMIT ?`;
  const messageRows = db
    .prepare(`SELECT id, type, seq, time_created, time_updated, data FROM session_message WHERE id IN (${tail}) ORDER BY seq ASC`)
    .all(...params) as OpenCodeV2MessageRow[];
  if (messageRows.length === 0) return null;
  // 2.2+ keeps assistant content in session_part rows; 2.0 keeps it inline in the message.
  const partRows = schema.tables.has('session_part')
    ? (db
        .prepare(
          `SELECT message_id, ordinal, type, data FROM session_part WHERE message_id IN (${tail}) ORDER BY message_id ASC, ordinal ASC`,
        )
        .all(...params) as OpenCodeV2PartRow[])
    : [];
  return parseOpenCodeV2SessionRows(sessionId, messageRows, partRows, fallbackUpdatedAt, context);
}


/**
 * A session's chat. An upgrade keeps 1.x's message/part tables and copies sessions into session_message, so a
 * session can be in both stores: read the one with its rows, the newer when both have them.
 */
function readOpenCodeSessionChat(
  db: OpenCodeDb,
  schema: OpenCodeSchema,
  session: OpenCodeSessionRow,
  fallbackUpdatedAt: number,
): ChatTranscript | null {
  const v2At = schema.tables.has('session_message') ? openCodeStoreUpdatedAt(db, 'session_message', session.id) : null;
  const v1At = schema.tables.has('message') ? openCodeStoreUpdatedAt(db, 'message', session.id) : null;
  if (v2At === null && v1At === null) return null;

  const revertMessageId = asString(parseOpenCodeJson(session.revert)?.messageID).trim();
  const context: OpenCodeSessionContext = {
    ...(revertMessageId ? { revertMessageId } : {}),
    ...(session.model !== undefined && session.model !== null ? { sessionModel: session.model } : {}),
    ...(session.idle !== undefined ? { idle: session.idle } : {}),
  };
  const updatedAt = session.timeUpdated || fallbackUpdatedAt;
  return v2At !== null && (v1At === null || v2At >= v1At)
    ? readOpenCodeV2Chat(db, schema, session.id, context, updatedAt)
    : readOpenCodeV1Chat(db, schema, session.id, context, updatedAt);
}


/** A database's change stamp. WAL writes land in the -wal file first, so its time and size count too. */
async function statOpenCodeDb(dbPath: string): Promise<{ mtimeMs: number; size: number } | null> {
  let dbStat: fs.Stats;
  try {
    dbStat = await fs.promises.stat(dbPath);
    if (!dbStat.isFile()) return null;
  } catch {
    return null;
  }
  let walMtime = 0;
  let walSize = 0;
  try {
    const walStat = await fs.promises.stat(`${dbPath}-wal`);
    walMtime = walStat.mtimeMs;
    walSize = walStat.size;
  } catch {
    // No active WAL file
  }
  return { mtimeMs: Math.max(dbStat.mtimeMs, walMtime), size: dbStat.size + walSize };
}


function cacheOpenCodeChat(
  cacheKey: string,
  stamp: { mtimeMs: number; size: number },
  transcript: ChatTranscript,
): void {
  transcriptCache.set(cacheKey, {
    mtimeMs: stamp.mtimeMs,
    size: stamp.size,
    transcript,
    continuedInSessionId: null,
    titles: new Set(),
  });
}


export async function readOpenCodeTranscript(
  pane: HerdrPane,
  opts?: TranscriptReaderOptions,
): Promise<ChatTranscript | null> {
  const sessionValue =
    typeof pane.agent_session?.value === 'string' ? pane.agent_session.value.trim() : '';
  const visibleText = opts?.visibleText;

  // The home screen starts a new conversation. After /new, OpenCode reports nothing until the first prompt, so
  // herdr still has the previous session's id: the screen wins over it.
  if (visibleText?.trim() && isFreshOpenCodeScreen(visibleText)) {
    return null;
  }

  const sqlite = await loadNodeSqlite();
  if (!sqlite) return null;
  const dbPaths = await listOpenCodeDbPaths(opts);

  if (sessionValue) {
    // The root session the TUI shows, or nothing: never another session of the folder.
    for (const dbPath of dbPaths) {
      const stamp = await statOpenCodeDb(dbPath);
      if (!stamp) continue;
      const cacheKey = `opencode::${dbPath}::${sessionValue}`;
      const cached = transcriptCache.get(cacheKey);
      if (cached && cached.mtimeMs === stamp.mtimeMs && cached.size === stamp.size) {
        return cached.transcript;
      }
      const found = readOpenCodeDb(sqlite, dbPath, (db) => {
        const schema = readOpenCodeSchema(db);
        const session = findOpenCodeSession(db, schema, sessionValue);
        return session
          ? { chat: readOpenCodeSessionChat(db, schema, session, Math.round(stamp.mtimeMs)) }
          : { missing: true as const };
      });
      // The read failed (database busy or unreadable): keep the chat read last rather than none.
      if (!found) {
        if (cached) return cached.transcript;
        continue;
      }
      // Not in this database: a session has no row before its first prompt (or it was deleted).
      if ('missing' in found) continue;
      if (found.chat) cacheOpenCodeChat(cacheKey, stamp, found.chat);
      return found.chat;
    }
    return null;
  }

  // No id (no herdr hook): a top-level session of this folder, the one on screen first. A blank screen (OpenCode
  // still starting) shows none.
  if (visibleText && isFreshOpenCodeScreen(visibleText)) return null;
  const cwd = typeof pane.cwd === 'string' ? pane.cwd.trim() : '';
  if (!cwd) return null;
  const targetCwd = normalizeFsPath(cwd);

  for (const dbPath of dbPaths) {
    const stamp = await statOpenCodeDb(dbPath);
    if (!stamp) continue;
    const chat = readOpenCodeDb(sqlite, dbPath, (db) => {
      const schema = readOpenCodeSchema(db);
      const roots = listOpenCodeRootSessions(db, schema, targetCwd);
      const readSession = (session: OpenCodeSessionRow): ChatTranscript | null => {
        const cacheKey = `opencode::${dbPath}::${session.id}`;
        const cached = transcriptCache.get(cacheKey);
        if (cached && cached.mtimeMs === stamp.mtimeMs && cached.size === stamp.size) return cached.transcript;
        const read = readOpenCodeSessionChat(db, schema, session, Math.round(stamp.mtimeMs));
        if (read) cacheOpenCodeChat(cacheKey, stamp, read);
        return read;
      };

      if (visibleText?.trim()) {
        for (const session of roots.slice(0, MAX_VISIBLE_MATCH_CANDIDATES)) {
          const candidate = readSession(session);
          if (candidate && transcriptMatchesVisibleText(candidate, visibleText)) return candidate;
        }
      }
      // Another OpenCode pane works in this folder: the newest session is as likely to be that pane's.
      if (opts?.sharedCwd) return null;
      const newest = roots[0];
      return newest && Date.now() - newest.timeUpdated < CWD_FALLBACK_MAX_AGE_MS ? readSession(newest) : null;
    });
    if (chat) return chat;
  }
  return null;
}


export const openCodeAdapter: TranscriptAdapter = {
  id: 'opencode',
  match: (agentName: string) => agentName === 'opencode' || agentName.includes('opencode'),
  matchTitle: (title: string) => OPENCODE_TITLE_RE.test(title),
  visibleTextMode: 'always',
  isFreshScreen: isFreshOpenCodeScreen,
  read: async (pane: HerdrPane, opts?: TranscriptReaderOptions): Promise<ChatTranscript | null> => {
    return readOpenCodeTranscript(pane, opts);
  },
};
