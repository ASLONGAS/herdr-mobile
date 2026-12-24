import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HerdrPane } from '../../types.js';
import type {
  ChatMessage,
  ChatSettings,
  ChatToolCall,
  ChatTranscript,
  IncrementalTranscriptBase,
  TranscriptAdapter,
  TranscriptReaderOptions,
} from '../types.js';
import {
  CWD_FALLBACK_MAX_AGE_MS,
  MAX_INCREMENTAL_DELTA_BYTES,
  MAX_TAIL_READ_BYTES,
  MAX_THINKING_CHARS,
  MAX_TOOL_OUTPUT_CHARS,
  MAX_VISIBLE_MATCH_CANDIDATES,
  asRecord,
  coalesceLocalTranscriptRead,
  collapseOneLine,
  computeInitialIncrementalCursor,
  extractErrorText,
  fileExists,
  finalizeLinearTranscript,
  formatErrorDisplayText,
  getToolInputCharLimit,
  nonEmptyString,
  normalizeFsPath,
  pruneLinearParseState,
  readFileHead,
  readIncrementalAppendChunk,
  readTailUtf8,
  registerCacheReset,
  serializeTruncated,
  sessionHeadCwdCache,
  summarizeToolCall,
  transcriptCache,
  transcriptMatchesVisibleText,
  truncateText,
} from '../shared.js';

interface CopilotIncrementalEntry extends IncrementalTranscriptBase {
  state: CopilotParseState;
}

const copilotIncrementalCache = new Map<string, CopilotIncrementalEntry>();

function isFreshPromptOnlyScreen(visibleText?: string): boolean {
  if (!visibleText) return false;
  const lines = visibleText.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/\bWorked for \d+/i.test(line)) {
      return false;
    }
    if (
      /^\s*•\s+\S/.test(rawLine) &&
      !/update available|release notes|run powershell|openai codex/i.test(line)
    ) {
      return false;
    }
    if (/^\s*[›❯>]\s+\S/.test(rawLine)) {
      if (/>\s*_\s*OpenAI Codex/i.test(line) || /OpenAI Codex/i.test(line)) continue;
      if (/\bRun\s+powershell\b/i.test(line)) continue;
      if (/^[›❯>]\s+Ask Codex to do anything$/i.test(line)) continue;
      return false;
    }
  }
  return true;
}


interface CopilotParseState {
  messages: ChatMessage[];
  toolCallsById: Map<string, ChatToolCall>;
  currentAssistant: ChatMessage | null;
  seq: number;
  settings: ChatSettings;
}

const MAX_COPILOT_CWD_CANDIDATES = 20;


function createCopilotParseState(): CopilotParseState {
  return {
    messages: [],
    toolCallsById: new Map<string, ChatToolCall>(),
    currentAssistant: null,
    seq: 0,
    settings: {},
  };
}


/** Copilot events that set or report the model and reasoning effort in effect. */
function applyCopilotSettingsEvent(state: CopilotParseState, type: string, data: Record<string, unknown>): void {
  const set = (model: string | undefined, effort: string | undefined) => {
    if (model) state.settings.model = model;
    if (effort) state.settings.effort = effort;
  };
  // Events that state the whole setting: a null or missing effort there means the model's default.
  const setAll = (model: string | undefined, effort: string | undefined) => {
    if (!model) return;
    state.settings.model = model;
    if (effort) state.settings.effort = effort;
    else delete state.settings.effort;
  };
  switch (type) {
    case 'session.start':
    case 'session.resume':
    case 'session.model_change':
      setAll(nonEmptyString(data.newModel) ?? nonEmptyString(data.selectedModel), nonEmptyString(data.reasoningEffort));
      return;
    case 'user.message': {
      const reasoning = asRecord(data.responsesReasoning);
      setAll(nonEmptyString(reasoning?.model), nonEmptyString(reasoning?.effort));
      return;
    }
    case 'session.usage_record': {
      const usage = asRecord(data.usage);
      set(nonEmptyString(usage?.model), nonEmptyString(usage?.reasoningEffort));
      return;
    }
    case 'assistant.message':
      set(nonEmptyString(data.model), undefined);
      return;
    default:
      return;
  }
}


function applyCopilotJsonlLine(state: CopilotParseState, rawLine: string): void {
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
  const timestamp = typeof entry.timestamp === 'string' ? entry.timestamp : undefined;
  const data =
    entry.data && typeof entry.data === 'object'
      ? (entry.data as Record<string, unknown>)
      : null;
  if (data) applyCopilotSettingsEvent(state, type, data);

  if (type === 'user.message') {
    if (!data) return;
    if (data.source === 'memory') return;
    if (typeof data.content !== 'string') return;
    const text = data.content.trim();
    if (!text) return;
    const id =
      (typeof entry.id === 'string' && entry.id) ||
      (typeof data.messageId === 'string' && data.messageId) ||
      `u-${++state.seq}`;
    state.messages.push({
      id,
      role: 'user',
      text,
      ...(timestamp ? { timestamp } : {}),
    });
    state.currentAssistant = null;
    return;
  }

  if (type === 'assistant.message') {
    if (!data) return;
    const text = typeof data.content === 'string' ? data.content.trim() : '';
    const model = typeof data.model === 'string' && data.model ? data.model : undefined;
    const thinking = typeof data.reasoningText === 'string' ? data.reasoningText.trim() : '';
    const toolRequests = Array.isArray(data.toolRequests) ? data.toolRequests : [];

    if (!text && !thinking && toolRequests.length === 0) {
      return;
    }

    const effort = state.settings.effort;
    if (!state.currentAssistant) {
      const id =
        (typeof entry.id === 'string' && entry.id) ||
        (typeof data.messageId === 'string' && data.messageId) ||
        `a-${++state.seq}`;
      state.currentAssistant = {
        id,
        role: 'assistant',
        text: '',
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(timestamp ? { timestamp } : {}),
      };
      state.messages.push(state.currentAssistant);
    } else {
      if (model && !state.currentAssistant.model) state.currentAssistant.model = model;
      if (effort && !state.currentAssistant.effort) state.currentAssistant.effort = effort;
      if (timestamp) state.currentAssistant.timestamp = timestamp;
    }

    if (text) {
      if (!state.currentAssistant.text) {
        state.currentAssistant.text = text;
      } else {
        const existingParts = state.currentAssistant.text.split('\n\n');
        if (
          state.currentAssistant.text !== text &&
          existingParts[existingParts.length - 1] !== text
        ) {
          state.currentAssistant.text = `${state.currentAssistant.text}\n\n${text}`;
        }
      }
    }

    if (thinking) {
      if (!state.currentAssistant.thinking) {
        state.currentAssistant.thinking = truncateText(thinking, MAX_THINKING_CHARS);
      } else if (!state.currentAssistant.thinking.includes(thinking)) {
        state.currentAssistant.thinking = truncateText(
          `${state.currentAssistant.thinking}\n${thinking}`,
          MAX_THINKING_CHARS,
        );
      }
    }

    for (const rawReq of toolRequests) {
      if (!rawReq || typeof rawReq !== 'object') continue;
      const req = rawReq as Record<string, unknown>;
      const toolCallId =
        typeof req.toolCallId === 'string' && req.toolCallId
          ? req.toolCallId
          : `tool-${++state.seq}`;
      if (state.toolCallsById.has(toolCallId)) continue;
      const name = typeof req.name === 'string' && req.name ? req.name : 'tool';
      const toolCall: ChatToolCall = {
        id: toolCallId,
        name,
        summary: summarizeToolCall(name, req.arguments),
        input: serializeTruncated(req.arguments, getToolInputCharLimit(name)),
        status: 'running',
      };
      if (!state.currentAssistant.tools) {
        state.currentAssistant.tools = [];
      }
      state.currentAssistant.tools.push(toolCall);
      state.toolCallsById.set(toolCallId, toolCall);
    }
    return;
  }

  if (type === 'tool.execution_start') {
    if (!data) return;
    const toolCallId =
      typeof data.toolCallId === 'string' && data.toolCallId ? data.toolCallId : '';
    const toolTitle =
      typeof data.toolTitle === 'string' && data.toolTitle.trim()
        ? collapseOneLine(data.toolTitle)
        : '';
    const existing = toolCallId ? state.toolCallsById.get(toolCallId) : undefined;
    if (existing) {
      if (toolTitle) {
        existing.summary = toolTitle;
      }
      if (!existing.input && data.arguments !== undefined) {
        existing.input = serializeTruncated(data.arguments, getToolInputCharLimit(existing.name));
      }
    } else {
      if (!state.currentAssistant) {
        const id = (typeof entry.id === 'string' && entry.id) || `a-${++state.seq}`;
        state.currentAssistant = {
          id,
          role: 'assistant',
          text: '',
          tools: [],
          ...(timestamp ? { timestamp } : {}),
        };
        state.messages.push(state.currentAssistant);
      }
      const id = toolCallId || `tool-${++state.seq}`;
      const name = typeof data.toolName === 'string' && data.toolName ? data.toolName : 'tool';
      const toolCall: ChatToolCall = {
        id,
        name,
        summary: toolTitle || summarizeToolCall(name, data.arguments),
        input: serializeTruncated(data.arguments, getToolInputCharLimit(name)),
        status: 'running',
      };
      if (!state.currentAssistant.tools) {
        state.currentAssistant.tools = [];
      }
      state.currentAssistant.tools.push(toolCall);
      state.toolCallsById.set(id, toolCall);
    }
    return;
  }

  if (type === 'tool.execution_complete') {
    if (!data) return;
    const toolCallId =
      typeof data.toolCallId === 'string' && data.toolCallId ? data.toolCallId : '';
    const target = toolCallId ? state.toolCallsById.get(toolCallId) : undefined;
    if (target) {
      target.status = data.success === false ? 'error' : 'done';
      const rawResult =
        data.result &&
        typeof data.result === 'object' &&
        !Array.isArray(data.result) &&
        (data.result as Record<string, unknown>).content !== undefined
          ? (data.result as Record<string, unknown>).content
          : data.result;
      const output = serializeTruncated(rawResult, MAX_TOOL_OUTPUT_CHARS);
      if (output !== undefined) {
        target.output = output;
      }
    }
    return;
  }

  if (type === 'assistant.turn_end') {
    if (state.currentAssistant?.tools) {
      for (const tool of state.currentAssistant.tools) {
        if (tool.status === 'running') {
          tool.status = 'done';
        }
      }
    }
    return;
  }

  // Surface Copilot session / turn / API errors
  if (
    type === 'session.error' ||
    type === 'assistant.error' ||
    type === 'assistant.turn_error' ||
    type === 'error' ||
    type.endsWith('.error')
  ) {
    if (state.currentAssistant?.tools) {
      for (const tool of state.currentAssistant.tools) {
        if (tool.status === 'running') {
          tool.status = 'error';
        }
      }
    }
    const errText = extractErrorText(data ?? entry);
    if (errText) {
      const id = (typeof entry.id === 'string' && entry.id) || `err-${++state.seq}`;
      state.messages.push({
        id,
        role: 'assistant',
        text: formatErrorDisplayText(errText),
        isError: true,
        ...(timestamp ? { timestamp } : {}),
      });
      state.currentAssistant = null;
    }
  }
}


export function parseCopilotEventsJsonl(
  rawContent: string,
  sessionId: string,
  updatedAt: number,
): ChatTranscript {
  const state = createCopilotParseState();
  for (const rawLine of rawContent.split(/\r?\n/)) {
    applyCopilotJsonlLine(state, rawLine);
  }
  return finalizeLinearTranscript('copilot', state.messages, state.settings, sessionId, updatedAt, false);
}


async function readCopilotSessionCwd(filePath: string, stat: fs.Stats): Promise<string | null> {
  const cached = sessionHeadCwdCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.cwd;
  }

  const head = await readFileHead(filePath, stat.size, 4096);
  let cwd: string | null = null;
  for (const rawLine of head.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const entry = JSON.parse(line) as Record<string, unknown>;
      if (entry.type === 'session.start' && entry.data && typeof entry.data === 'object') {
        const data = entry.data as Record<string, unknown>;
        const ctx =
          data.context && typeof data.context === 'object'
            ? (data.context as Record<string, unknown>)
            : null;
        const rawCwd = ctx?.cwd ?? data.cwd;
        if (typeof rawCwd === 'string' && rawCwd.trim()) {
          cwd = rawCwd.trim();
        }
        break;
      }
    } catch {
      if (line.includes('"session.start"')) {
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

  sessionHeadCwdCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, cwd });
  return cwd;
}


function readOrParseCopilotFile(
  filePath: string,
  sessionId: string,
): Promise<ChatTranscript | null> {
  return coalesceLocalTranscriptRead(filePath, (stat) =>
    parseCopilotFileAtStat(filePath, sessionId, stat),
  );
}


async function parseCopilotFileAtStat(
  filePath: string,
  sessionId: string,
  stat: fs.Stats,
): Promise<ChatTranscript | null> {
  const cached = transcriptCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.transcript;
  }

  const inc = copilotIncrementalCache.get(filePath);
  if (inc && inc.sessionId === sessionId) {
    try {
      const chunk = await readIncrementalAppendChunk(filePath, stat.size, inc);
      if (chunk && inc.size === chunk.fromSize) {
        for (const line of chunk.linesToApply) {
          applyCopilotJsonlLine(inc.state, line);
        }
        pruneLinearParseState(inc.state);
        inc.mtimeMs = stat.mtimeMs;
        inc.size = stat.size;
        inc.nextReadOffset = chunk.nextReadOffset;
        inc.anchorBytes = chunk.anchorBytes;

        const transcript = finalizeLinearTranscript(
          'copilot',
          inc.state.messages,
          inc.state.settings,
          sessionId,
          Math.round(stat.mtimeMs),
          true,
        );
        transcriptCache.set(filePath, {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          transcript,
          continuedInSessionId: null,
          titles: new Set(),
        });
        return transcript;
      }
    } catch {
      copilotIncrementalCache.delete(filePath);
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

  const state = createCopilotParseState();
  for (const line of raw.split(/\r?\n/)) {
    applyCopilotJsonlLine(state, line);
  }
  pruneLinearParseState(state);

  const cursor = computeInitialIncrementalCursor(raw, stat.size, truncatedHead);
  if (cursor) {
    copilotIncrementalCache.set(filePath, {
      sessionId,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      nextReadOffset: cursor.nextReadOffset,
      anchorBytes: cursor.anchorBytes,
      state,
    });
  } else {
    copilotIncrementalCache.delete(filePath);
  }

  const transcript = finalizeLinearTranscript(
    'copilot',
    state.messages,
    state.settings,
    sessionId,
    Math.round(stat.mtimeMs),
    Boolean(cursor),
  );

  transcriptCache.set(filePath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    transcript,
    continuedInSessionId: null,
    titles: new Set(),
  });

  return transcript;
}


async function findCopilotSessionFileByCwd(
  cwd: string,
  copilotSessionStateDir: string,
  visibleText?: string,
): Promise<string | null> {
  const targetCwd = normalizeFsPath(cwd);
  if (!targetCwd) return null;

  if (visibleText !== undefined && isFreshPromptOnlyScreen(visibleText)) {
    return null;
  }

  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(copilotSessionStateDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const candidates: Array<{ fullPath: string; stat: fs.Stats; sessionId: string }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const eventsPath = path.join(copilotSessionStateDir, entry.name, 'events.jsonl');
    try {
      const stat = await fs.promises.stat(eventsPath);
      if (stat.isFile() && stat.size > 0) {
        candidates.push({ fullPath: eventsPath, stat, sessionId: entry.name });
      }
    } catch {
      // Missing or unreadable events.jsonl
    }
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  const recent = candidates.slice(0, MAX_COPILOT_CWD_CANDIDATES);

  const matching: Array<{ fullPath: string; stat: fs.Stats; sessionId: string }> = [];
  for (const cand of recent) {
    const metaCwd = await readCopilotSessionCwd(cand.fullPath, cand.stat);
    if (metaCwd && normalizeFsPath(metaCwd) === targetCwd) {
      matching.push(cand);
    }
  }

  if (matching.length === 0) return null;

  if (visibleText && visibleText.trim()) {
    const top = matching.slice(0, MAX_VISIBLE_MATCH_CANDIDATES);
    for (const cand of top) {
      const transcript = await readOrParseCopilotFile(cand.fullPath, cand.sessionId);
      if (transcript && transcriptMatchesVisibleText(transcript, visibleText)) {
        return cand.fullPath;
      }
    }
  }

  const newest = matching[0];
  if (Date.now() - newest.stat.mtimeMs < CWD_FALLBACK_MAX_AGE_MS) {
    const transcript = await readOrParseCopilotFile(newest.fullPath, newest.sessionId);
    if (transcript && transcript.messages.length >= 1) {
      return newest.fullPath;
    }
  }

  return null;
}


export async function readCopilotTranscript(
  sessionValue: string,
  cwd?: string,
  opts?: TranscriptReaderOptions & { kind?: string },
): Promise<ChatTranscript | null> {
  const copilotSessionStateDir =
    opts?.copilotSessionStateDir ?? path.join(os.homedir(), '.copilot', 'session-state');

  let filePath: string | null = null;
  let sessionId = sessionValue;

  if (opts?.kind === 'path' && sessionValue && (await fileExists(sessionValue))) {
    filePath = sessionValue;
    sessionId = path.basename(path.dirname(sessionValue)) || path.basename(sessionValue, '.jsonl');
  } else if (sessionValue) {
    if (sessionValue.endsWith('.jsonl') && (await fileExists(sessionValue))) {
      filePath = sessionValue;
      sessionId =
        path.basename(path.dirname(sessionValue)) || path.basename(sessionValue, '.jsonl');
    } else {
      const candidate = path.join(copilotSessionStateDir, sessionValue, 'events.jsonl');
      if (await fileExists(candidate)) {
        filePath = candidate;
        sessionId = sessionValue;
      }
    }
  } else if (cwd) {
    filePath = await findCopilotSessionFileByCwd(cwd, copilotSessionStateDir, opts?.visibleText);
    if (filePath) {
      sessionId = path.basename(path.dirname(filePath));
    }
  }

  if (!filePath) return null;
  return readOrParseCopilotFile(filePath, sessionId);
}


registerCacheReset(() => {
  copilotIncrementalCache.clear();
});

export const copilotAdapter: TranscriptAdapter = {
  id: 'copilot',
  match: (agentName: string) => agentName === 'copilot' || agentName.includes('copilot'),
  visibleTextMode: 'without-session',
  read: async (pane: HerdrPane, opts?: TranscriptReaderOptions): Promise<ChatTranscript | null> => {
    const agentSession = pane.agent_session;
    const value = typeof agentSession?.value === 'string' ? agentSession.value.trim() : '';
    if (!value && !pane.cwd) return null;
    return readCopilotTranscript(value, pane.cwd, {
      ...opts,
      kind: agentSession?.kind,
    });
  },
};
