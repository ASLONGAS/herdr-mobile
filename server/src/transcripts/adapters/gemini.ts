import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HerdrPane } from '../../types.js';
import type {
  ChatMessage,
  ChatToolCall,
  ChatTranscript,
  TranscriptAdapter,
  TranscriptReaderOptions,
} from '../types.js';
import {
  CWD_FALLBACK_MAX_AGE_MS,
  MAX_MESSAGES,
  MAX_THINKING_CHARS,
  MAX_TOOL_INPUT_CHARS,
  MAX_TOOL_OUTPUT_CHARS,
  MAX_VISIBLE_MATCH_CANDIDATES,
  coalesceLocalTranscriptRead,
  collapseOneLine,
  computeLastPreview,
  extractErrorText,
  extractTextFromContent,
  fileExists,
  formatErrorDisplayText,
  getToolInputCharLimit,
  isVisibleChatMessage,
  normalizeFsPath,
  resolveLastMessageTimestamp,
  serializeTruncated,
  summarizeToolCall,
  transcriptCache,
  transcriptMatchesVisibleText,
  truncateText,
} from '../shared.js';


const GEMINI_DIVIDER_RE =
  /^[\s─━│┃┌┐└┘├┤┬┴┼═║╔╗╚╝╠╣╦╩╬╭╮╰╯▀▄█▌▐░▒▓▖▗▘▙▚▛▜▝▞▟▔▁\-_=~.*•·|/\\+`'"^]+$/;

const GEMINI_PLACEHOLDER_PROMPT_RE =
  /^[❯›>$]\s*(?:Type your message|Ask anything|Ask a question|Send a message|Enter (?:a |your )?(?:message|prompt)|Try\s+"|@path\/to\/file)/i;

const GEMINI_SHELL_BOOTSTRAP_RE =
  /^(?:(?:\([^)]+\)\s*)?PS\s+[^>]*>(?:\s*(?:&\s*)?.*)?$|Windows PowerShell\b|PowerShell\s+7\b|Copyright\s*\(C\)\s*Microsoft\b|Loading personal and system profiles\b|[❯›>$]\s*(?:&\s*)?gemini(?:\s+.*)?$)/i;

const GEMINI_STARTUP_CHROME_RE =
  /\bGemini CLI\s+v?\d|\bAuthenticated with\b|\bupdate available\b|Attempting to automatically update|Installed with npm|See full release notes|Create GEMINI\.md|\/help for more information|Ask coding questions|Be specific for the best results|Type your message|@path\/to\/file|workspace\s*\(\/directory\)|\bno sandbox\b|\bauto mode on\b|\bShift\+Tab\b|\?\s+for shortcuts\b|\bcontext left\b|(?:^|\s)\/model(?:\s|$)|^\d+\s+skills?$|\bCtrl\+[A-Za-z0-9]/i;

const GEMINI_TITLE_STATUS_RE = /^[◇✦]\s*(?:Ready|Working|Thinking)\b/i;


export function isFreshGeminiScreen(visibleText?: string): boolean {
  if (!visibleText) return false;
  const lines = visibleText.split(/\r?\n/);
  let inTipsBlock = false;
  let blankStreak = 0;

  for (const rawLine of lines) {
    const line = rawLine
      .replace(/^\s*[│┃║|]\s?/, '')
      .replace(/\s?[│┃║|]\s*$/, '')
      .trim();
    if (!line) {
      blankStreak++;
      if (blankStreak > 1) inTipsBlock = false;
      continue;
    }
    blankStreak = 0;

    if (GEMINI_DIVIDER_RE.test(line)) continue;
    if (/^[❯›>$]\s*$/.test(line)) continue;
    if (GEMINI_PLACEHOLDER_PROMPT_RE.test(line)) {
      inTipsBlock = false;
      continue;
    }
    if (GEMINI_SHELL_BOOTSTRAP_RE.test(line)) {
      inTipsBlock = false;
      continue;
    }
    if (/^Tips for getting started:?$/i.test(line)) {
      inTipsBlock = true;
      continue;
    }
    if (inTipsBlock) {
      if (/^[1-5]\.\s+/.test(line)) continue;
      inTipsBlock = false;
    }
    if (GEMINI_STARTUP_CHROME_RE.test(line)) continue;

    return false;
  }

  return true;
}


function extractGeminiThoughts(rawThoughts: unknown): string | undefined {
  if (!rawThoughts) return undefined;
  const parts: string[] = [];
  if (typeof rawThoughts === 'string') {
    if (rawThoughts.trim()) parts.push(rawThoughts.trim());
  } else if (Array.isArray(rawThoughts)) {
    for (const item of rawThoughts) {
      if (typeof item === 'string') {
        if (item.trim()) parts.push(item.trim());
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const subject = typeof rec.subject === 'string' ? rec.subject.trim() : '';
        const description = typeof rec.description === 'string' ? rec.description.trim() : '';
        const text = typeof rec.text === 'string' ? rec.text.trim() : '';
        if (subject && description) {
          parts.push(`${subject}: ${description}`);
        } else if (description) {
          parts.push(description);
        } else if (subject) {
          parts.push(subject);
        } else if (text) {
          parts.push(text);
        }
      }
    }
  } else if (typeof rawThoughts === 'object') {
    const rec = rawThoughts as Record<string, unknown>;
    if (typeof rec.text === 'string' && rec.text.trim()) {
      parts.push(rec.text.trim());
    }
  }
  const combined = parts.join('\n').trim();
  if (!combined) return undefined;
  return truncateText(combined, MAX_THINKING_CHARS);
}


function extractGeminiToolOutput(tc: Record<string, unknown>): string | undefined {
  if (tc.resultDisplay !== undefined && tc.resultDisplay !== null) {
    if (typeof tc.resultDisplay === 'string') {
      const trimmed = tc.resultDisplay.trim();
      if (trimmed) return truncateText(trimmed, MAX_TOOL_OUTPUT_CHARS);
    } else {
      const serialized = serializeTruncated(tc.resultDisplay, MAX_TOOL_OUTPUT_CHARS);
      if (serialized) return serialized;
    }
  }

  const rawResult = tc.result !== undefined ? tc.result : tc.output;
  if (rawResult === undefined || rawResult === null) return undefined;

  if (Array.isArray(rawResult)) {
    const extracted: string[] = [];
    for (const item of rawResult) {
      if (typeof item === 'string' && item.trim()) {
        extracted.push(item.trim());
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const fnResp =
          rec.functionResponse && typeof rec.functionResponse === 'object'
            ? (rec.functionResponse as Record<string, unknown>)
            : null;
        const resp =
          fnResp?.response && typeof fnResp.response === 'object'
            ? (fnResp.response as Record<string, unknown>)
            : null;
        if (resp && typeof resp.output === 'string' && resp.output.trim()) {
          extracted.push(resp.output.trim());
        } else if (resp && typeof resp.error === 'string' && resp.error.trim()) {
          extracted.push(resp.error.trim());
        } else if (typeof rec.text === 'string' && rec.text.trim()) {
          extracted.push(rec.text.trim());
        }
      }
    }
    if (extracted.length > 0) {
      return truncateText(extracted.join('\n'), MAX_TOOL_OUTPUT_CHARS);
    }
  }

  return serializeTruncated(rawResult, MAX_TOOL_OUTPUT_CHARS);
}


export function parseGeminiSessionJson(
  rawContent: string,
  fallbackSessionId: string,
  updatedAt: number,
): ChatTranscript | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }

  const data = parsed as Record<string, unknown>;
  if (!Array.isArray(data.messages)) {
    return null;
  }

  const sessionId =
    typeof data.sessionId === 'string' && data.sessionId.trim()
      ? data.sessionId.trim()
      : fallbackSessionId;

  const messages: ChatMessage[] = [];
  let seq = 0;

  for (const rawMsg of data.messages) {
    if (!rawMsg || typeof rawMsg !== 'object' || Array.isArray(rawMsg)) continue;
    const rec = rawMsg as Record<string, unknown>;
    const rawType = (
      (typeof rec.type === 'string' && rec.type) ||
      (typeof rec.role === 'string' && rec.role) ||
      ''
    )
      .trim()
      .toLowerCase();

    let role: 'user' | 'assistant' | null = null;
    let isErrorMsg = rec.isError === true || rec.error !== undefined;
    if (rawType === 'user') {
      role = 'user';
    } else if (rawType === 'gemini' || rawType === 'assistant' || rawType === 'model') {
      role = 'assistant';
    } else if (rawType === 'error') {
      role = 'assistant';
      isErrorMsg = true;
    }
    if (!role) continue;

    const id =
      typeof rec.id === 'string' && rec.id.trim()
        ? rec.id.trim()
        : `${role === 'user' ? 'u' : 'a'}-${++seq}`;
    const timestamp =
      typeof rec.timestamp === 'string' && rec.timestamp.trim() ? rec.timestamp.trim() : undefined;
    const model = typeof rec.model === 'string' && rec.model.trim() ? rec.model.trim() : undefined;
    let text = extractTextFromContent(rec.content).trim();
    if (isErrorMsg) {
      const errDetail = extractErrorText(rec.error) ?? extractErrorText(rec.message) ?? text;
      if (errDetail) {
        text = formatErrorDisplayText(errDetail);
      }
    }

    if (role === 'user') {
      if (!text) continue;
      messages.push({
        id,
        role: 'user',
        text,
        ...(timestamp ? { timestamp } : {}),
      });
      continue;
    }

    const thinking = extractGeminiThoughts(rec.thoughts);
    const tools: ChatToolCall[] = [];
    if (Array.isArray(rec.toolCalls)) {
      for (const rawCall of rec.toolCalls) {
        if (!rawCall || typeof rawCall !== 'object' || Array.isArray(rawCall)) continue;
        const tc = rawCall as Record<string, unknown>;
        const toolId =
          typeof tc.id === 'string' && tc.id.trim() ? tc.id.trim() : `tool-${++seq}`;
        const toolName =
          (typeof tc.name === 'string' && tc.name.trim()) ||
          (typeof tc.displayName === 'string' && tc.displayName.trim()) ||
          'tool';
        const rawInput =
          tc.args !== undefined
            ? tc.args
            : tc.input !== undefined
              ? tc.input
              : tc.arguments;
        let summary = summarizeToolCall(toolName, rawInput);
        if (summary === toolName && typeof tc.description === 'string' && tc.description.trim()) {
          summary = collapseOneLine(tc.description);
        }
        const statusRaw = typeof tc.status === 'string' ? tc.status.trim().toLowerCase() : '';
        const status: ChatToolCall['status'] =
          statusRaw === 'error' ||
          statusRaw === 'failed' ||
          statusRaw === 'cancelled' ||
          tc.isError === true
            ? 'error'
            : statusRaw === 'running' ||
                statusRaw === 'executing' ||
                statusRaw === 'pending' ||
                statusRaw === 'scheduled' ||
                statusRaw === 'validating' ||
                statusRaw === 'awaiting_approval'
              ? 'running'
              : 'done';
        const input = serializeTruncated(rawInput, MAX_TOOL_INPUT_CHARS);
        const output = extractGeminiToolOutput(tc);

        tools.push({
          id: toolId,
          name: toolName,
          summary,
          ...(input !== undefined ? { input } : {}),
          ...(output !== undefined ? { output } : {}),
          status,
        });
      }
    }

    if (!text && !thinking && tools.length === 0) continue;

    messages.push({
      id,
      role: 'assistant',
      text,
      ...(thinking ? { thinking } : {}),
      ...(tools.length > 0 ? { tools } : {}),
      ...(model ? { model } : {}),
      ...(timestamp ? { timestamp } : {}),
      ...(isErrorMsg ? { isError: true } : {}),
    });
  }

  if (messages.length === 0) {
    return null;
  }

  const capped = messages.length > MAX_MESSAGES ? messages.slice(-MAX_MESSAGES) : messages;
  const lastPreview = computeLastPreview(capped);

  let fallbackMs = updatedAt;
  if (typeof data.lastUpdated === 'string' && data.lastUpdated.trim()) {
    const parsedLast = Date.parse(data.lastUpdated);
    if (Number.isFinite(parsedLast) && parsedLast > 0) {
      fallbackMs = Math.round(parsedLast);
    }
  }
  const lastActivityAt = resolveLastMessageTimestamp(capped, fallbackMs);

  return {
    source: 'gemini',
    sessionId,
    messages: capped,
    lastPreview,
    updatedAt: lastActivityAt,
  };
}


async function readOrParseGeminiFile(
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
  try {
    raw = await fs.promises.readFile(filePath, 'utf8');
  } catch {
    return null;
  }

  const transcript = parseGeminiSessionJson(raw, fallbackSessionId, Math.round(stat.mtimeMs));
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


async function resolveGeminiProjectDirs(cwd: string, geminiDir: string): Promise<string[]> {
  const targetCwd = normalizeFsPath(cwd);
  if (!targetCwd) return [];

  const tmpDir = path.join(geminiDir, 'tmp');
  const results: string[] = [];
  const seen = new Set<string>();
  const addDir = (dirPath: string) => {
    const key = normalizeFsPath(dirPath);
    if (key && !seen.has(key)) {
      seen.add(key);
      results.push(dirPath);
    }
  };

  // 1. Check ~/.gemini/projects.json mapping normalized cwd -> project slug
  const projectsJsonPath = path.join(geminiDir, 'projects.json');
  try {
    const raw = await fs.promises.readFile(projectsJsonPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rootObj = parsed as Record<string, unknown>;
      const mapObj =
        rootObj.projects &&
        typeof rootObj.projects === 'object' &&
        !Array.isArray(rootObj.projects)
          ? (rootObj.projects as Record<string, unknown>)
          : rootObj;
      for (const [projPath, slug] of Object.entries(mapObj)) {
        if (typeof slug !== 'string' || !slug.trim()) continue;
        if (normalizeFsPath(projPath) === targetCwd) {
          addDir(path.join(tmpDir, slug.trim()));
        }
      }
    }
  } catch {
    // Missing or invalid projects.json
  }

  // 2. Scan ~/.gemini/tmp/*/.project_root files
  try {
    const entries = await fs.promises.readdir(tmpDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidateDir = path.join(tmpDir, entry.name);
      const rootMarkerPath = path.join(candidateDir, '.project_root');
      try {
        const rootText = (await fs.promises.readFile(rootMarkerPath, 'utf8')).trim();
        if (rootText && normalizeFsPath(rootText) === targetCwd) {
          addDir(candidateDir);
        }
      } catch {
        // No .project_root in this subdir
      }
    }
  } catch {
    // ~/.gemini/tmp missing or unreadable
  }

  return results;
}


export async function readGeminiTranscript(
  pane: HerdrPane,
  opts?: TranscriptReaderOptions,
): Promise<ChatTranscript | null> {
  const geminiDir = opts?.geminiDir ?? path.join(os.homedir(), '.gemini');
  const agentSession = pane.agent_session;
  const sessionValue = typeof agentSession?.value === 'string' ? agentSession.value.trim() : '';

  // Direct session file path
  if (
    sessionValue &&
    (agentSession?.kind === 'path' || sessionValue.endsWith('.json')) &&
    (await fileExists(sessionValue))
  ) {
    return readOrParseGeminiFile(sessionValue, path.basename(sessionValue, '.json'));
  }

  // Fresh-screen guard: never load a stale chat on a brand-new Gemini startup screen
  if (!sessionValue && opts?.visibleText !== undefined && isFreshGeminiScreen(opts.visibleText)) {
    return null;
  }

  const projectDirs = pane.cwd ? await resolveGeminiProjectDirs(pane.cwd, geminiDir) : [];

  // Collect chats/session-*.json files across matching project dirs
  const candidates: Array<{ fullPath: string; stat: fs.Stats; name: string }> = [];
  for (const projDir of projectDirs) {
    const chatsDir = path.join(projDir, 'chats');
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(chatsDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.startsWith('session-') || !entry.name.endsWith('.json')) {
        continue;
      }
      const fullPath = path.join(chatsDir, entry.name);
      try {
        const stat = await fs.promises.stat(fullPath);
        if (stat.size > 0) {
          candidates.push({ fullPath, stat, name: entry.name });
        }
      } catch {
        // Ignore unreadable file
      }
    }
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);

  // If explicit sessionId provided, prefer exact match
  if (sessionValue) {
    for (const cand of candidates) {
      if (cand.name.includes(sessionValue)) {
        const transcript = await readOrParseGeminiFile(cand.fullPath, path.basename(cand.name, '.json'));
        if (transcript) return transcript;
      }
    }
    for (const cand of candidates.slice(0, MAX_VISIBLE_MATCH_CANDIDATES)) {
      const transcript = await readOrParseGeminiFile(cand.fullPath, path.basename(cand.name, '.json'));
      if (transcript && transcript.sessionId === sessionValue) {
        return transcript;
      }
    }
  }

  // Prefer candidate matching visible terminal text if multiple exist
  if (opts?.visibleText && opts.visibleText.trim()) {
    for (const cand of candidates.slice(0, MAX_VISIBLE_MATCH_CANDIDATES)) {
      const transcript = await readOrParseGeminiFile(cand.fullPath, path.basename(cand.name, '.json'));
      if (transcript && transcriptMatchesVisibleText(transcript, opts.visibleText)) {
        return transcript;
      }
    }
  }

  const newest = candidates[0];
  if (sessionValue || Date.now() - newest.stat.mtimeMs < CWD_FALLBACK_MAX_AGE_MS) {
    return readOrParseGeminiFile(newest.fullPath, path.basename(newest.name, '.json'));
  }

  return null;
}


export const geminiAdapter: TranscriptAdapter = {
  id: 'gemini',
  match: (agentName: string) => agentName === 'gemini' || agentName.includes('gemini'),
  matchTitle: (title: string) => GEMINI_TITLE_STATUS_RE.test(title),
  visibleTextMode: 'without-session',
  isFreshScreen: isFreshGeminiScreen,
  read: async (pane: HerdrPane, opts?: TranscriptReaderOptions): Promise<ChatTranscript | null> => {
    return readGeminiTranscript(pane, opts);
  },
};
