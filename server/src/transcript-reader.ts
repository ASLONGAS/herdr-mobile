import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveSshBinary } from './pty-manager.js';
import type { HerdrPane } from './types.js';

export interface ChatToolCall {
  id: string;
  name: string;
  summary: string;
  input?: string;
  output?: string;
  status: 'running' | 'done' | 'error';
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  thinking?: string;
  tools?: ChatToolCall[];
  model?: string;
  timestamp?: string;
  isError?: boolean;
}

export interface ChatTranscript {
  source: string;
  sessionId: string;
  messages: ChatMessage[];
  lastPreview: string;
  updatedAt: number;
}

export interface TranscriptAdapter {
  id: string;
  match: (agentName: string) => boolean;
  read: (pane: HerdrPane, opts?: TranscriptReaderOptions) => Promise<ChatTranscript | null>;
}

export interface TranscriptReaderOptions {
  claudeProjectsDir?: string;
  codexSessionsDir?: string;
  copilotSessionStateDir?: string;
  geminiDir?: string;
  piSessionsDir?: string;
  opencodeDbPath?: string;
  visibleText?: string;
}

const MAX_MESSAGES = 80;
const MAX_TOOL_INPUT_CHARS = 800;
const MAX_TOOL_OUTPUT_CHARS = 1500;
const MAX_THINKING_CHARS = 1200;
const MAX_PREVIEW_CHARS = 120;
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

interface CachedTranscriptEntry {
  mtimeMs: number;
  size: number;
  transcript: ChatTranscript;
  continuedInSessionId: string | null;
  titles: Set<string>;
}

interface CachedFileTitles {
  mtimeMs: number;
  size: number;
  titles: Set<string>;
}

interface CachedHeadCwd {
  mtimeMs: number;
  size: number;
  cwd: string | null;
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

const claudePathCache = new Map<string, string>();
const codexPathCache = new Map<string, string>();
const transcriptCache = new Map<string, CachedTranscriptEntry>();
const fileTitleCache = new Map<string, CachedFileTitles>();
const titleLookupCache = new Map<string, { filePath: string | null; checkedAt: number }>();
const sessionHeadCwdCache = new Map<string, CachedHeadCwd>();
const remoteTranscriptCache = new Map<string, RemoteTranscriptCacheEntry>();
const remoteTranscriptInFlight = new Map<string, Promise<ChatTranscript | null>>();

const TITLE_LOOKUP_TTL_MS = 3000;
const REMOTE_TRANSCRIPT_TTL_MS = 4000;
const CWD_FALLBACK_MAX_AGE_MS = 12 * 3600 * 1000;
const MAX_CODEX_CWD_CANDIDATES = 35;
const MAX_COPILOT_CWD_CANDIDATES = 20;
const MAX_VISIBLE_MATCH_CANDIDATES = 5;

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

export function clearTranscriptCaches(): void {
  claudePathCache.clear();
  codexPathCache.clear();
  transcriptCache.clear();
  fileTitleCache.clear();
  titleLookupCache.clear();
  sessionHeadCwdCache.clear();
  remoteTranscriptCache.clear();
}

export function normalizeFsPath(p: string): string {
  const trimmed = p.trim();
  if (!trimmed) return '';
  let normalized = trimmed.replace(/[\\/]+/g, '/');
  if (normalized.length > 1 && !/^[a-zA-Z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, '');
  }
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

const GEMINI_DIVIDER_RE =
  /^[\s─━│┃┌┐└┘├┤┬┴┼═║╔╗╚╝╠╣╦╩╬╭╮╰╯▀▄█▌▐░▒▓▖▗▘▙▚▛▜▝▞▟▔▁\-_=~.*•·|/\\+`'"^]+$/;
const GEMINI_PLACEHOLDER_PROMPT_RE =
  /^[❯›>$]\s*(?:Type your message|Ask anything|Ask a question|Send a message|Enter (?:a |your )?(?:message|prompt)|Try\s+"|@path\/to\/file)/i;
const GEMINI_SHELL_BOOTSTRAP_RE =
  /^(?:(?:\([^)]+\)\s*)?PS\s+[^>]*>(?:\s*(?:&\s*)?.*)?$|Windows PowerShell\b|PowerShell\s+7\b|Copyright\s*\(C\)\s*Microsoft\b|Loading personal and system profiles\b|[❯›>$]\s*(?:&\s*)?gemini(?:\s+.*)?$)/i;
const GEMINI_STARTUP_CHROME_RE =
  /\bGemini CLI\s+v?\d|\bAuthenticated with\b|\bupdate available\b|Attempting to automatically update|Installed with npm|See full release notes|Create GEMINI\.md|\/help for more information|Ask coding questions|Be specific for the best results|Type your message|@path\/to\/file|workspace\s*\(\/directory\)|\bno sandbox\b|\bauto mode on\b|\bShift\+Tab\b|\?\s+for shortcuts\b|\bcontext left\b|(?:^|\s)\/model(?:\s|$)|^\d+\s+skills?$|\bCtrl\+[A-Za-z0-9]/i;
const GEMINI_TITLE_STATUS_RE = /^[◇✦]\s*(?:Ready|Working|Thinking)\b/i;
const PI_TITLE_RE = /^π(?:\s|$|-)/;
const OPENCODE_TITLE_RE = /^opencode(?:\s|$|-)/i;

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

    if (GEMINI_DIVIDER_RE.test(line)) continue;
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

const OPENCODE_DIVIDER_RE =
  /^[\s─━═┄┅┈┉╭╮╰╯┌┐└┘├┤┬┴┼╔╗╚╝╠╣╦╩╬│┃║╹╻╸╺╵╷|▀▄█▌▐░▒▓▘▝▙▚▛▜▞▟▔▁\-_=~·•*]+$/;
const OPENCODE_SHELL_BOOTSTRAP_RE =
  /^(?:(?:\([^)]+\)\s*)?PS\s+[^>]*>(?:\s*(?:&\s*)?.*)?$|Windows PowerShell\b|PowerShell\s+7\b|Copyright\s*\(C\)\s*Microsoft\b|Loading personal and system profiles\b|[❯›>$]\s*(?:&\s*)?opencode(?:\s+.*)?$)/i;
const OPENCODE_STARTUP_CHROME_RE =
  /^Ask anything[….]+|^Build\s*·\s*.*\bOpenCode\b|\btab\s+agents\b.*\bctrl\+p\b|^[●•]\s*Tip\s+Run\s+\/connect\b|^~\s+\d+\.\d+\.\d+$/i;

export function isFreshOpenCodeScreen(visibleText?: string): boolean {
  if (!visibleText) return false;
  const lines = visibleText.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine
      .replace(/^\s*[│┃║|]\s?/, '')
      .replace(/\s?[│┃║|]\s*$/, '')
      .trim();
    if (!line) continue;
    if (OPENCODE_DIVIDER_RE.test(line)) continue;
    if (/^[❯›>$]\s*$/.test(line)) continue;
    if (OPENCODE_SHELL_BOOTSTRAP_RE.test(line)) continue;
    if (OPENCODE_STARTUP_CHROME_RE.test(line)) continue;

    return false;
  }

  return true;
}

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

export function isFreshCodexScreen(visibleText?: string): boolean {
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
      return false;
    }
  }
  return true;
}

export function encodeClaudeProjectDir(cwd: string): string {
  return cwd.replace(/[:\\/_]/g, '-');
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, Math.max(0, maxChars - 1)) + '…';
}

function collapseOneLine(text: string, maxChars = 100): string {
  const cleaned = text.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  return truncateText(cleaned, maxChars);
}

function serializeTruncated(value: unknown, maxChars: number): string | undefined {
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

function extractTextFromContent(content: unknown): string {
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

function parseMaybeJsonObject(raw: unknown): Record<string, unknown> | null {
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

function stripClaudeUserNoise(raw: string): string {
  let text = raw;
  // Remove <system-reminder>...</system-reminder> blocks
  text = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '');
  // Remove [SYSTEM NOTIFICATION - NOT USER INPUT]... blocks
  text = text.replace(/\[SYSTEM NOTIFICATION - NOT USER INPUT\][\s\S]*?(?=\n{2,}|$)/gi, '');
  return text.trim();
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

function isClaudeSkippedCommandText(raw: string): boolean {
  const trimmed = raw.trim();
  return (
    trimmed.startsWith('<local-command-') ||
    trimmed.startsWith('<command-name>')
  );
}

const CODEX_WRAPPER_PREFIXES = [
  '# AGENTS.md instructions',
  '<environment_context>',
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

const TRAILING_CITATION_DELIMS_RE = /\s*[”’」』】【\]]{2,}$/;

function stripMarkdownForPreview(text: string): string {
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

function extractErrorText(raw: unknown): string | null {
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

function formatErrorDisplayText(rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return 'Error: Request failed';
  return /^error\b\s*[:\-]/i.test(trimmed) ? trimmed : `Error: ${trimmed}`;
}

function computeLastPreview(messages: ChatMessage[]): string {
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

function resolveLastMessageTimestamp(messages: ChatMessage[], fallbackMs: number): number {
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

export function parseClaudeJsonlContent(
  rawContent: string,
  sessionId: string,
  updatedAt: number,
): { transcript: ChatTranscript; continuedInSessionId: string | null } {
  const lines = rawContent.split(/\r?\n/);
  const messages: ChatMessage[] = [];
  const toolCallsById = new Map<string, ChatToolCall>();
  const assistantByMessageId = new Map<string, ChatMessage>();
  let continuedInSessionId: string | null = null;
  let seq = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = typeof entry.type === 'string' ? entry.type : '';
    if (type === 'continued-in') {
      if (typeof entry.continuedInSessionId === 'string' && entry.continuedInSessionId.trim()) {
        continuedInSessionId = entry.continuedInSessionId.trim();
      }
      continue;
    }

    if (entry.isSidechain === true) continue;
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
        const id = typeof entry.uuid === 'string' && entry.uuid ? entry.uuid : `err-${++seq}`;
        messages.push({
          id,
          role: 'assistant',
          text: formatErrorDisplayText(errText),
          isError: true,
          ...(timestamp ? { timestamp } : {}),
        });
      }
      continue;
    }

    if (!type || CLAUDE_SKIP_TYPES.has(type) || type.startsWith('api-request')) {
      continue;
    }

    const messageObj =
      entry.message && typeof entry.message === 'object'
        ? (entry.message as Record<string, unknown>)
        : null;
    if (!messageObj) continue;

    if (type === 'user') {
      const content = messageObj.content;
      if (typeof content === 'string') {
        const localStdout = extractClaudeLocalCommandStdout(content);
        if (localStdout) {
          const id = typeof entry.uuid === 'string' ? entry.uuid : `cmd-${++seq}`;
          messages.push({
            id,
            role: 'assistant',
            text: localStdout,
            ...(timestamp ? { timestamp } : {}),
          });
          continue;
        }
        if (isClaudeSkippedCommandText(content)) continue;
        const cleaned = stripClaudeUserNoise(content);
        if (!cleaned) continue;
        const id = typeof entry.uuid === 'string' ? entry.uuid : `u-${++seq}`;
        messages.push({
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
            const target = toolUseId ? toolCallsById.get(toolUseId) : undefined;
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
              const id = typeof entry.uuid === 'string' ? `${entry.uuid}-cmd-${++seq}` : `cmd-${++seq}`;
              messages.push({
                id,
                role: 'assistant',
                text: localStdout,
                ...(timestamp ? { timestamp } : {}),
              });
              continue;
            }
            if (isClaudeSkippedCommandText(rec.text)) continue;
            const cleaned = stripClaudeUserNoise(rec.text);
            if (cleaned) {
              textParts.push(cleaned);
            }
          }
        }
        if (textParts.length > 0) {
          const id = typeof entry.uuid === 'string' ? entry.uuid : `u-${++seq}`;
          messages.push({
            id,
            role: 'user',
            text: textParts.join('\n\n'),
            ...(timestamp ? { timestamp } : {}),
          });
        }
      }
      continue;
    }

    if (type === 'assistant') {
      const msgId = typeof messageObj.id === 'string' && messageObj.id ? messageObj.id : '';
      const model = typeof messageObj.model === 'string' ? messageObj.model : undefined;
      const content = messageObj.content;

      let targetMsg: ChatMessage | undefined = msgId ? assistantByMessageId.get(msgId) : undefined;
      if (!targetMsg) {
        const id = msgId || (typeof entry.uuid === 'string' ? entry.uuid : `a-${++seq}`);
        targetMsg = {
          id,
          role: 'assistant',
          text: '',
          ...(model ? { model } : {}),
          ...(timestamp ? { timestamp } : {}),
        };
        messages.push(targetMsg);
        if (msgId) {
          assistantByMessageId.set(msgId, targetMsg);
        }
      } else {
        if (model && !targetMsg.model) targetMsg.model = model;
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
            const toolId = typeof rec.id === 'string' && rec.id ? rec.id : `tool-${++seq}`;
            const toolName = typeof rec.name === 'string' && rec.name ? rec.name : 'tool';
            const toolCall: ChatToolCall = {
              id: toolId,
              name: toolName,
              summary: summarizeToolCall(toolName, rec.input),
              input: serializeTruncated(rec.input, MAX_TOOL_INPUT_CHARS),
              status: 'running',
            };
            if (!targetMsg.tools) {
              targetMsg.tools = [];
            }
            targetMsg.tools.push(toolCall);
            toolCallsById.set(toolId, toolCall);
          }
        }
      }

      const apiErrText =
        extractErrorText(entry.error) ?? extractErrorText(messageObj.error);
      if (entry.isApiErrorMessage === true || apiErrText) {
        targetMsg.isError = true;
        if (apiErrText && !targetMsg.text.includes(apiErrText)) {
          const formatted = formatErrorDisplayText(apiErrText);
          targetMsg.text = targetMsg.text ? `${targetMsg.text}\n\n${formatted}` : formatted;
        }
      }
    }
  }

  const filtered = messages.filter(
    (m) =>
      m.role === 'user' ||
      m.text.trim().length > 0 ||
      Boolean(m.thinking) ||
      (m.tools && m.tools.length > 0),
  );
  const capped = filtered.length > MAX_MESSAGES ? filtered.slice(-MAX_MESSAGES) : filtered;
  const lastPreview = computeLastPreview(capped);
  const lastActivityAt = resolveLastMessageTimestamp(capped, updatedAt);

  return {
    transcript: {
      source: 'claude',
      sessionId,
      messages: capped,
      lastPreview,
      updatedAt: lastActivityAt,
    },
    continuedInSessionId,
  };
}

export function parseCodexJsonlContent(
  rawContent: string,
  sessionId: string,
  updatedAt: number,
): ChatTranscript {
  const lines = rawContent.split(/\r?\n/);
  const messages: ChatMessage[] = [];
  const toolCallsById = new Map<string, ChatToolCall>();
  let currentAssistant: ChatMessage | null = null;
  let currentModel: string | undefined;
  let seq = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const entryType = typeof entry.type === 'string' ? entry.type : '';
    const timestamp = typeof entry.timestamp === 'string' ? entry.timestamp : undefined;

    if (entryType === 'turn_context' && entry.payload && typeof entry.payload === 'object') {
      const model = (entry.payload as Record<string, unknown>).model;
      if (typeof model === 'string' && model) {
        currentModel = model;
      }
      continue;
    }

    // Surface Codex error / stream_error / turn_aborted events
    if (entryType === 'error') {
      const errText = extractErrorText(entry.payload ?? entry);
      if (errText) {
        messages.push({
          id: `err-${++seq}`,
          role: 'assistant',
          text: formatErrorDisplayText(errText),
          isError: true,
          ...(currentModel ? { model: currentModel } : {}),
          ...(timestamp ? { timestamp } : {}),
        });
        currentAssistant = null;
      }
      continue;
    }

    if (entryType === 'event_msg' && entry.payload && typeof entry.payload === 'object') {
      const evPayload = entry.payload as Record<string, unknown>;
      const evType = typeof evPayload.type === 'string' ? evPayload.type.trim().toLowerCase() : '';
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
          messages.push({
            id: `err-${++seq}`,
            role: 'assistant',
            text: formatErrorDisplayText(errText),
            isError: true,
            ...(currentModel ? { model: currentModel } : {}),
            ...(timestamp ? { timestamp } : {}),
          });
          currentAssistant = null;
        }
      }
      continue;
    }

    if (entryType !== 'response_item' || !entry.payload || typeof entry.payload !== 'object') {
      continue;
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
            parts.push(content.trim());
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
              parts.push(rec.text.trim());
            }
          }
        }
        const text = parts.join('\n\n').trim();
        if (text) {
          const id = typeof payload.id === 'string' && payload.id ? payload.id : `u-${++seq}`;
          messages.push({
            id,
            role: 'user',
            text,
            ...(timestamp ? { timestamp } : {}),
          });
          currentAssistant = null;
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
          if (currentAssistant && !currentAssistant.text) {
            currentAssistant.text = text;
            if (timestamp) currentAssistant.timestamp = timestamp;
            if (currentModel && !currentAssistant.model) currentAssistant.model = currentModel;
          } else {
            const id = typeof payload.id === 'string' && payload.id ? payload.id : `a-${++seq}`;
            const msg: ChatMessage = {
              id,
              role: 'assistant',
              text,
              ...(currentModel ? { model: currentModel } : {}),
              ...(timestamp ? { timestamp } : {}),
            };
            messages.push(msg);
            currentAssistant = msg;
          }
        }
      }
      continue;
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
        if (!currentAssistant) {
          const id = typeof payload.id === 'string' && payload.id ? payload.id : `a-${++seq}`;
          currentAssistant = {
            id,
            role: 'assistant',
            text: '',
            ...(currentModel ? { model: currentModel } : {}),
            ...(timestamp ? { timestamp } : {}),
          };
          messages.push(currentAssistant);
        }
        const combined = currentAssistant.thinking
          ? `${currentAssistant.thinking}\n${thinkingText}`
          : thinkingText;
        currentAssistant.thinking = truncateText(combined, MAX_THINKING_CHARS);
      }
      continue;
    }

    if (payloadType === 'custom_tool_call' || payloadType === 'function_call') {
      const callId =
        typeof payload.call_id === 'string' && payload.call_id
          ? payload.call_id
          : typeof payload.id === 'string' && payload.id
            ? payload.id
            : `tool-${++seq}`;
      const toolName = typeof payload.name === 'string' && payload.name ? payload.name : 'tool';
      const rawInput = payload.input !== undefined ? payload.input : payload.arguments;

      const toolCall: ChatToolCall = {
        id: callId,
        name: toolName,
        summary: summarizeToolCall(toolName, rawInput),
        input: serializeTruncated(rawInput, MAX_TOOL_INPUT_CHARS),
        status: 'running',
      };

      if (!currentAssistant) {
        const id = typeof payload.id === 'string' && payload.id ? payload.id : `a-${++seq}`;
        currentAssistant = {
          id,
          role: 'assistant',
          text: '',
          tools: [],
          ...(currentModel ? { model: currentModel } : {}),
          ...(timestamp ? { timestamp } : {}),
        };
        messages.push(currentAssistant);
      }
      if (!currentAssistant.tools) {
        currentAssistant.tools = [];
      }
      currentAssistant.tools.push(toolCall);
      toolCallsById.set(callId, toolCall);
      continue;
    }

    if (payloadType === 'custom_tool_call_output' || payloadType === 'function_call_output') {
      const callId =
        typeof payload.call_id === 'string' && payload.call_id
          ? payload.call_id
          : typeof payload.id === 'string' && payload.id
            ? payload.id
            : '';
      const target = callId ? toolCallsById.get(callId) : undefined;
      if (target) {
        const outStr = extractTextFromContent(payload.output).trim();
        if (outStr) {
          target.output = truncateText(outStr, MAX_TOOL_OUTPUT_CHARS);
        }
        const isErr =
          payload.is_error === true ||
          payload.status === 'error' ||
          payload.status === 'failed';
        target.status = isErr ? 'error' : 'done';
      }
    }
  }

  const filtered = messages.filter(
    (m) =>
      m.role === 'user' ||
      m.text.trim().length > 0 ||
      Boolean(m.thinking) ||
      (m.tools && m.tools.length > 0),
  );
  const capped = filtered.length > MAX_MESSAGES ? filtered.slice(-MAX_MESSAGES) : filtered;
  const lastPreview = computeLastPreview(capped);
  const lastActivityAt = resolveLastMessageTimestamp(capped, updatedAt);

  return {
    source: 'codex',
    sessionId,
    messages: capped,
    lastPreview,
    updatedAt: lastActivityAt,
  };
}

export function parseCopilotEventsJsonl(
  rawContent: string,
  sessionId: string,
  updatedAt: number,
): ChatTranscript {
  const lines = rawContent.split(/\r?\n/);
  const messages: ChatMessage[] = [];
  const toolCallsById = new Map<string, ChatToolCall>();
  let currentAssistant: ChatMessage | null = null;
  let seq = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = typeof entry.type === 'string' ? entry.type : '';
    const timestamp = typeof entry.timestamp === 'string' ? entry.timestamp : undefined;
    const data =
      entry.data && typeof entry.data === 'object'
        ? (entry.data as Record<string, unknown>)
        : null;

    if (type === 'user.message') {
      if (!data) continue;
      if (data.source === 'memory') continue;
      if (typeof data.content !== 'string') continue;
      const text = data.content.trim();
      if (!text) continue;
      const id =
        (typeof entry.id === 'string' && entry.id) ||
        (typeof data.messageId === 'string' && data.messageId) ||
        `u-${++seq}`;
      messages.push({
        id,
        role: 'user',
        text,
        ...(timestamp ? { timestamp } : {}),
      });
      currentAssistant = null;
      continue;
    }

    if (type === 'assistant.message') {
      if (!data) continue;
      const text = typeof data.content === 'string' ? data.content.trim() : '';
      const model = typeof data.model === 'string' && data.model ? data.model : undefined;
      const thinking = typeof data.reasoningText === 'string' ? data.reasoningText.trim() : '';
      const toolRequests = Array.isArray(data.toolRequests) ? data.toolRequests : [];

      if (!text && !thinking && toolRequests.length === 0) {
        continue;
      }

      if (!currentAssistant) {
        const id =
          (typeof entry.id === 'string' && entry.id) ||
          (typeof data.messageId === 'string' && data.messageId) ||
          `a-${++seq}`;
        currentAssistant = {
          id,
          role: 'assistant',
          text: '',
          ...(model ? { model } : {}),
          ...(timestamp ? { timestamp } : {}),
        };
        messages.push(currentAssistant);
      } else {
        if (model && !currentAssistant.model) currentAssistant.model = model;
        if (timestamp) currentAssistant.timestamp = timestamp;
      }

      if (text) {
        if (!currentAssistant.text) {
          currentAssistant.text = text;
        } else {
          const existingParts = currentAssistant.text.split('\n\n');
          if (currentAssistant.text !== text && existingParts[existingParts.length - 1] !== text) {
            currentAssistant.text = `${currentAssistant.text}\n\n${text}`;
          }
        }
      }

      if (thinking) {
        if (!currentAssistant.thinking) {
          currentAssistant.thinking = truncateText(thinking, MAX_THINKING_CHARS);
        } else if (!currentAssistant.thinking.includes(thinking)) {
          currentAssistant.thinking = truncateText(
            `${currentAssistant.thinking}\n${thinking}`,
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
            : `tool-${++seq}`;
        if (toolCallsById.has(toolCallId)) continue;
        const name = typeof req.name === 'string' && req.name ? req.name : 'tool';
        const toolCall: ChatToolCall = {
          id: toolCallId,
          name,
          summary: summarizeToolCall(name, req.arguments),
          input: serializeTruncated(req.arguments, MAX_TOOL_INPUT_CHARS),
          status: 'running',
        };
        if (!currentAssistant.tools) {
          currentAssistant.tools = [];
        }
        currentAssistant.tools.push(toolCall);
        toolCallsById.set(toolCallId, toolCall);
      }
      continue;
    }

    if (type === 'tool.execution_start') {
      if (!data) continue;
      const toolCallId =
        typeof data.toolCallId === 'string' && data.toolCallId ? data.toolCallId : '';
      const toolTitle =
        typeof data.toolTitle === 'string' && data.toolTitle.trim()
          ? collapseOneLine(data.toolTitle)
          : '';
      const existing = toolCallId ? toolCallsById.get(toolCallId) : undefined;
      if (existing) {
        if (toolTitle) {
          existing.summary = toolTitle;
        }
        if (!existing.input && data.arguments !== undefined) {
          existing.input = serializeTruncated(data.arguments, MAX_TOOL_INPUT_CHARS);
        }
      } else {
        if (!currentAssistant) {
          const id = (typeof entry.id === 'string' && entry.id) || `a-${++seq}`;
          currentAssistant = {
            id,
            role: 'assistant',
            text: '',
            tools: [],
            ...(timestamp ? { timestamp } : {}),
          };
          messages.push(currentAssistant);
        }
        const id = toolCallId || `tool-${++seq}`;
        const name = typeof data.toolName === 'string' && data.toolName ? data.toolName : 'tool';
        const toolCall: ChatToolCall = {
          id,
          name,
          summary: toolTitle || summarizeToolCall(name, data.arguments),
          input: serializeTruncated(data.arguments, MAX_TOOL_INPUT_CHARS),
          status: 'running',
        };
        if (!currentAssistant.tools) {
          currentAssistant.tools = [];
        }
        currentAssistant.tools.push(toolCall);
        toolCallsById.set(id, toolCall);
      }
      continue;
    }

    if (type === 'tool.execution_complete') {
      if (!data) continue;
      const toolCallId =
        typeof data.toolCallId === 'string' && data.toolCallId ? data.toolCallId : '';
      const target = toolCallId ? toolCallsById.get(toolCallId) : undefined;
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
      continue;
    }

    if (type === 'assistant.turn_end') {
      if (currentAssistant?.tools) {
        for (const tool of currentAssistant.tools) {
          if (tool.status === 'running') {
            tool.status = 'done';
          }
        }
      }
      continue;
    }

    // Surface Copilot session / turn / API errors
    if (
      type === 'session.error' ||
      type === 'assistant.error' ||
      type === 'assistant.turn_error' ||
      type === 'error' ||
      type.endsWith('.error')
    ) {
      if (currentAssistant?.tools) {
        for (const tool of currentAssistant.tools) {
          if (tool.status === 'running') {
            tool.status = 'error';
          }
        }
      }
      const errText = extractErrorText(data ?? entry);
      if (errText) {
        const id = (typeof entry.id === 'string' && entry.id) || `err-${++seq}`;
        messages.push({
          id,
          role: 'assistant',
          text: formatErrorDisplayText(errText),
          isError: true,
          ...(timestamp ? { timestamp } : {}),
        });
        currentAssistant = null;
      }
      continue;
    }
  }

  const filtered = messages.filter(
    (m) =>
      m.role === 'user' ||
      m.text.trim().length > 0 ||
      Boolean(m.thinking) ||
      (m.tools && m.tools.length > 0),
  );
  const capped = filtered.length > MAX_MESSAGES ? filtered.slice(-MAX_MESSAGES) : filtered;
  const lastPreview = computeLastPreview(capped);
  const lastActivityAt = resolveLastMessageTimestamp(capped, updatedAt);

  return {
    source: 'copilot',
    sessionId,
    messages: capped,
    lastPreview,
    updatedAt: lastActivityAt,
  };
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const st = await fs.promises.stat(filePath);
    return st.isFile();
  } catch {
    return false;
  }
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

async function readOrParseClaudeFile(
  filePath: string,
  sessionId: string,
): Promise<CachedTranscriptEntry | null> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) return null;
  } catch {
    return null;
  }

  const cached = transcriptCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached;
  }

  let raw: string;
  try {
    raw = await fs.promises.readFile(filePath, 'utf8');
  } catch {
    return null;
  }

  const { transcript, continuedInSessionId } = parseClaudeJsonlContent(
    raw,
    sessionId,
    Math.round(stat.mtimeMs),
  );
  const titles = extractTitlesFromText(raw);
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
  return {
    source: 'claude',
    sessionId: latest.sessionId,
    messages: mergedMessages,
    lastPreview,
    updatedAt: maxUpdatedAt,
  };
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

  const found = await searchCodexFileRecursive(codexSessionsDir, sessionValue);
  if (found) {
    codexPathCache.set(cacheKey, found);
  }
  return found;
}

async function readFileHead(filePath: string, size: number, maxBytes = 4096): Promise<string> {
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

async function readCodexSessionCwd(filePath: string, stat: fs.Stats): Promise<string | null> {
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
      if (entry.type === 'session_meta' && entry.payload && typeof entry.payload === 'object') {
        const rawCwd = (entry.payload as Record<string, unknown>).cwd;
        if (typeof rawCwd === 'string' && rawCwd.trim()) {
          cwd = rawCwd.trim();
        }
        break;
      }
    } catch {
      if (line.includes('"session_meta"')) {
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

function transcriptMatchesVisibleText(transcript: ChatTranscript, visibleText: string): boolean {
  if (!visibleText || transcript.messages.length === 0) return false;
  const normVisible = visibleText.replace(/\s+/g, ' ').toLowerCase();
  const promptLines = visibleText
    .split(/\r?\n/)
    .map((l) => {
      const m = /^\s*[›❯>]\s+(.+)$/.exec(l);
      return m ? m[1].replace(/\s+/g, ' ').trim().toLowerCase() : null;
    })
    .filter((x): x is string => Boolean(x));

  const recent = transcript.messages.slice(-10);
  for (let i = recent.length - 1; i >= 0; i--) {
    const msg = recent[i];
    if (!msg.text) continue;
    if (msg.role === 'user') {
      const firstLine = msg.text.split(/\r?\n/)[0]?.replace(/\s+/g, ' ').trim().toLowerCase() ?? '';
      if (!firstLine) continue;
      const snippet = firstLine.slice(0, 60);
      if (snippet.length >= 8 && normVisible.includes(snippet)) {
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
    } else {
      const cleaned = stripMarkdownForPreview(msg.text).toLowerCase();
      const snippet = cleaned.slice(0, 60);
      if (snippet.length >= 8 && normVisible.includes(snippet)) {
        return true;
      }
    }
  }
  return false;
}

async function readOrParseCodexFile(
  filePath: string,
  sessionId: string,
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

  const transcript = parseCodexJsonlContent(raw, sessionId, Math.round(stat.mtimeMs));

  transcriptCache.set(filePath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    transcript,
    continuedInSessionId: null,
    titles: new Set(),
  });

  return transcript;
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
): Promise<string | null> {
  const targetCwd = normalizeFsPath(cwd);
  if (!targetCwd) return null;

  if (visibleText !== undefined && isFreshCodexScreen(visibleText)) {
    return null;
  }

  const collected: Array<{ fullPath: string; stat: fs.Stats }> = [];
  await collectRecentCodexFiles(codexSessionsDir, collected, MAX_CODEX_CWD_CANDIDATES);
  if (collected.length === 0) return null;

  collected.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);

  const matching: Array<{ fullPath: string; stat: fs.Stats }> = [];
  for (const cand of collected) {
    const metaCwd = await readCodexSessionCwd(cand.fullPath, cand.stat);
    if (metaCwd && normalizeFsPath(metaCwd) === targetCwd) {
      matching.push(cand);
    }
  }

  if (matching.length === 0) return null;

  if (visibleText && visibleText.trim()) {
    const top = matching.slice(0, MAX_VISIBLE_MATCH_CANDIDATES);
    for (const cand of top) {
      const transcript = await readOrParseCodexFile(
        cand.fullPath,
        path.basename(cand.fullPath, '.jsonl'),
      );
      if (transcript && transcriptMatchesVisibleText(transcript, visibleText)) {
        return cand.fullPath;
      }
    }
  }

  const newest = matching[0];
  if (Date.now() - newest.stat.mtimeMs < CWD_FALLBACK_MAX_AGE_MS) {
    const transcript = await readOrParseCodexFile(
      newest.fullPath,
      path.basename(newest.fullPath, '.jsonl'),
    );
    if (transcript && transcript.messages.length >= 1) {
      return newest.fullPath;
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

  const filePath = await findCodexSessionFile(sessionValue, kind, codexSessionsDir);
  if (!filePath) return null;

  const sessionId =
    kind === 'path' || sessionValue.endsWith('.jsonl')
      ? path.basename(filePath, '.jsonl')
      : sessionValue;
  return readOrParseCodexFile(filePath, sessionId);
}

export async function readCodexTranscriptByCwd(
  cwd: string,
  opts?: TranscriptReaderOptions,
): Promise<ChatTranscript | null> {
  const codexSessionsDir =
    opts?.codexSessionsDir ?? path.join(os.homedir(), '.codex', 'sessions');

  const filePath = await findCodexSessionFileByCwd(cwd, codexSessionsDir, opts?.visibleText);
  if (!filePath) return null;

  return readOrParseCodexFile(filePath, path.basename(filePath, '.jsonl'));
}

async function readOrParseCopilotFile(
  filePath: string,
  sessionId: string,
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

  const transcript = parseCopilotEventsJsonl(raw, sessionId, Math.round(stat.mtimeMs));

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

  if (visibleText !== undefined && isFreshCodexScreen(visibleText)) {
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

export function encodePiSessionDir(cwd: string): string {
  const cleaned = cwd.trim().replace(/[\\/]+$/, '');
  const safePath = cleaned.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-');
  return `--${safePath}--`;
}

function getDefaultPiSessionsDir(): string {
  const customAgentDir = process.env.PI_CODING_AGENT_DIR?.trim();
  const baseDir = customAgentDir || path.join(os.homedir(), '.pi', 'agent');
  return path.join(baseDir, 'sessions');
}

function toIsoTimestamp(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) {
    return value.trim();
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return new Date(value).toISOString();
  }
  return undefined;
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
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const obj = parsed as Record<string, unknown>;
      if (obj.type === 'session') {
        if (typeof obj.id === 'string' && obj.id.trim()) {
          sessionId = obj.id.trim();
        }
        continue;
      }
      entries.push(obj);
    } catch {
      // Skip malformed line
    }
  }

  if (entries.length === 0) return null;

  // Follow active tree branch from the latest entry back via parentId if tree IDs are present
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

  for (const entry of orderedEntries) {
    if (entry.type !== 'message') continue;
    const msg = entry.message;
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) continue;
    const m = msg as Record<string, unknown>;
    const role = typeof m.role === 'string' ? m.role.trim().toLowerCase() : '';
    const ts = toIsoTimestamp(entry.timestamp) ?? toIsoTimestamp(m.timestamp);
    const id = typeof entry.id === 'string' && entry.id ? entry.id : `pi-${++msgSeq}`;

    if (role === 'user') {
      const text = extractPiTextContent(m.content);
      if (!text) continue;
      messages.push({
        id,
        role: 'user',
        text,
        timestamp: ts,
      });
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
          if (!item || typeof item !== 'object') continue;
          const block = item as Record<string, unknown>;
          if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            textParts.push(block.text.trim());
          } else if (
            block.type === 'thinking' &&
            typeof block.thinking === 'string' &&
            block.thinking.trim()
          ) {
            thinkingParts.push(block.thinking.trim());
          } else if (block.type === 'toolCall') {
            const name =
              typeof block.name === 'string' && block.name.trim() ? block.name.trim() : 'tool';
            const callId =
              typeof block.id === 'string' && block.id.trim()
                ? block.id.trim()
                : `${id}-tool-${tools.length + 1}`;
            const rawArgs = block.arguments;
            const inputStr =
              rawArgs !== undefined
                ? truncateText(
                    typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs, null, 2),
                    MAX_TOOL_INPUT_CHARS,
                  )
                : undefined;
            const toolCall: ChatToolCall = {
              id: callId,
              name,
              summary: summarizeToolCall(name, rawArgs),
              input: inputStr,
              status: 'running',
            };
            tools.push(toolCall);
            toolIndex.set(callId, toolCall);
          }
        }
      }

      const rawText = textParts.join('\n\n').trim();
      const thinkingRaw = thinkingParts.join('\n\n').trim();
      const thinking = thinkingRaw ? truncateText(thinkingRaw, MAX_THINKING_CHARS) : undefined;
      const model =
        typeof m.responseModel === 'string' && m.responseModel.trim()
          ? m.responseModel.trim()
          : typeof m.model === 'string' && m.model.trim()
            ? m.model.trim()
            : undefined;

      const stopReason = typeof m.stopReason === 'string' ? m.stopReason.trim().toLowerCase() : '';
      const errDetail = extractErrorText(m.errorMessage) ?? extractErrorText(m.error);
      const isError = stopReason === 'error' || Boolean(errDetail);
      let text = rawText;
      if (isError) {
        const formatted = formatErrorDisplayText(errDetail ?? 'Request failed');
        text = text ? `${text}\n\n${formatted}` : formatted;
      } else if (stopReason === 'aborted' && !text && !thinking && tools.length === 0) {
        text = 'Error: Request aborted';
      }

      if (!text && !thinking && tools.length === 0) continue;

      messages.push({
        id,
        role: 'assistant',
        text,
        thinking,
        tools: tools.length > 0 ? tools : undefined,
        model,
        timestamp: ts,
        ...(isError || stopReason === 'aborted' ? { isError: true } : {}),
      });
      continue;
    }

    if (role === 'toolresult') {
      const callId = typeof m.toolCallId === 'string' ? m.toolCallId.trim() : '';
      const target = callId ? toolIndex.get(callId) : undefined;
      if (target) {
        const outputText = extractPiTextContent(m.content);
        if (outputText) {
          target.output = truncateText(outputText, MAX_TOOL_OUTPUT_CHARS);
        }
        target.status = m.isError === true ? 'error' : 'done';
      }
    }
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
  try {
    raw = await fs.promises.readFile(filePath, 'utf8');
  } catch {
    return null;
  }

  const transcript = parsePiJsonlContent(raw, fallbackSessionId, Math.round(stat.mtimeMs));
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

export async function readPiTranscript(
  pane: HerdrPane,
  opts?: TranscriptReaderOptions,
): Promise<ChatTranscript | null> {
  const sessionValue =
    typeof pane.agent_session?.value === 'string' ? pane.agent_session.value.trim() : '';

  // 1. Direct JSONL file path from agent_session
  if (sessionValue && (pane.agent_session?.kind === 'path' || sessionValue.endsWith('.jsonl'))) {
    const direct = await readOrParsePiFile(sessionValue, path.basename(sessionValue, '.jsonl'));
    if (direct) return direct;
  }

  if (!sessionValue && opts?.visibleText && isFreshPiScreen(opts.visibleText)) {
    return null;
  }

  const cwd = typeof pane.cwd === 'string' ? pane.cwd.trim() : '';
  if (!cwd) return null;

  const sessionsRoot = opts?.piSessionsDir ?? getDefaultPiSessionsDir();
  const cwdSessionDir = path.join(sessionsRoot, encodePiSessionDir(cwd));

  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(cwdSessionDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const candidates: Array<{ fullPath: string; name: string; stat: fs.Stats }> = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
    const fullPath = path.join(cwdSessionDir, entry.name);
    try {
      const st = await fs.promises.stat(fullPath);
      if (st.size > 0) {
        candidates.push({ fullPath, name: entry.name, stat: st });
      }
    } catch {
      // Ignore unreadable file
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);

  if (sessionValue) {
    for (const cand of candidates) {
      if (cand.name.includes(sessionValue)) {
        const transcript = await readOrParsePiFile(cand.fullPath, path.basename(cand.name, '.jsonl'));
        if (transcript) return transcript;
      }
    }
    for (const cand of candidates.slice(0, MAX_VISIBLE_MATCH_CANDIDATES)) {
      const transcript = await readOrParsePiFile(cand.fullPath, path.basename(cand.name, '.jsonl'));
      if (transcript && transcript.sessionId === sessionValue) {
        return transcript;
      }
    }
  }

  if (opts?.visibleText && opts.visibleText.trim()) {
    for (const cand of candidates.slice(0, MAX_VISIBLE_MATCH_CANDIDATES)) {
      const transcript = await readOrParsePiFile(cand.fullPath, path.basename(cand.name, '.jsonl'));
      if (transcript && transcriptMatchesVisibleText(transcript, opts.visibleText)) {
        return transcript;
      }
    }
  }

  const newest = candidates[0];
  if (sessionValue || Date.now() - newest.stat.mtimeMs < CWD_FALLBACK_MAX_AGE_MS) {
    return readOrParsePiFile(newest.fullPath, path.basename(newest.name, '.jsonl'));
  }

  return null;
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

function getDefaultOpenCodeDbPath(): string {
  const xdgData = process.env.XDG_DATA_HOME?.trim();
  const base = xdgData || path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'opencode', 'opencode.db');
}

export function parseOpenCodeSessionRows(
  sessionId: string,
  messageRows: OpenCodeMessageRow[],
  partRows: OpenCodePartRow[],
  fallbackUpdatedAt: number = Date.now(),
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

  const messages: ChatMessage[] = [];

  for (const row of messageRows) {
    let meta: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(row.data) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        meta = parsed as Record<string, unknown>;
      }
    } catch {
      continue;
    }

    const roleRaw = typeof meta.role === 'string' ? meta.role.trim().toLowerCase() : '';
    if (roleRaw !== 'user' && roleRaw !== 'assistant') continue;

    const msgParts = partsByMessage.get(row.id) ?? [];
    const textParts: string[] = [];
    const thinkingParts: string[] = [];
    const tools: ChatToolCall[] = [];

    for (const partRow of msgParts) {
      let part: Record<string, unknown>;
      try {
        const parsed = JSON.parse(partRow.data) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        part = parsed as Record<string, unknown>;
      } catch {
        continue;
      }

      const partType = typeof part.type === 'string' ? part.type.trim().toLowerCase() : '';
      if (partType === 'text' && typeof part.text === 'string' && part.text.trim()) {
        if (part.ignored !== true && part.synthetic !== true) {
          textParts.push(part.text.trim());
        }
      } else if (
        (partType === 'reasoning' || partType === 'thinking') &&
        typeof part.text === 'string' &&
        part.text.trim()
      ) {
        thinkingParts.push(part.text.trim());
      } else if (partType === 'tool') {
        const name =
          (typeof part.tool === 'string' && part.tool.trim()) ||
          (typeof part.name === 'string' && part.name.trim()) ||
          'tool';
        const callId =
          (typeof part.callID === 'string' && part.callID.trim()) ||
          (typeof part.callId === 'string' && part.callId.trim()) ||
          partRow.id;
        const state =
          part.state && typeof part.state === 'object' && !Array.isArray(part.state)
            ? (part.state as Record<string, unknown>)
            : {};
        const stateStatus =
          typeof state.status === 'string' ? state.status.trim().toLowerCase() : '';
        const status: ChatToolCall['status'] =
          stateStatus === 'error'
            ? 'error'
            : stateStatus === 'completed' || stateStatus === 'done'
              ? 'done'
              : 'running';

        const rawInput = state.input;
        const inputStr =
          rawInput !== undefined
            ? truncateText(
                typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput, null, 2),
                MAX_TOOL_INPUT_CHARS,
              )
            : undefined;
        const rawOutput =
          stateStatus === 'error'
            ? (typeof state.error === 'string' && state.error) || state.output
            : state.output;
        const outputStr =
          rawOutput !== undefined && rawOutput !== null
            ? truncateText(
                typeof rawOutput === 'string' ? rawOutput : JSON.stringify(rawOutput, null, 2),
                MAX_TOOL_OUTPUT_CHARS,
              )
            : undefined;
        const title = typeof state.title === 'string' ? state.title.trim() : '';

        tools.push({
          id: callId,
          name,
          summary: title || summarizeToolCall(name, rawInput),
          input: inputStr,
          output: outputStr,
          status,
        });
      }
    }

    const rawText = textParts.join('\n\n').trim();
    const thinkingRaw = thinkingParts.join('\n\n').trim();
    const thinking = thinkingRaw ? truncateText(thinkingRaw, MAX_THINKING_CHARS) : undefined;
    const errDetail = roleRaw === 'assistant' ? extractErrorText(meta.error) : null;
    const isError = Boolean(errDetail);
    let text = rawText;
    if (errDetail) {
      const formatted = formatErrorDisplayText(errDetail);
      text = text ? `${text}\n\n${formatted}` : formatted;
    }
    if (!text && !thinking && tools.length === 0) continue;

    const modelObj =
      meta.model && typeof meta.model === 'object' && !Array.isArray(meta.model)
        ? (meta.model as Record<string, unknown>)
        : null;
    const model =
      (typeof meta.modelID === 'string' && meta.modelID.trim()) ||
      (typeof modelObj?.modelID === 'string' && modelObj.modelID.trim()) ||
      undefined;

    const timeObj =
      meta.time && typeof meta.time === 'object' && !Array.isArray(meta.time)
        ? (meta.time as Record<string, unknown>)
        : null;
    const tsMs =
      (typeof timeObj?.completed === 'number' && timeObj.completed) ||
      (typeof timeObj?.created === 'number' && timeObj.created) ||
      (typeof row.time_updated === 'number' && row.time_updated) ||
      (typeof row.time_created === 'number' && row.time_created) ||
      undefined;

    messages.push({
      id: row.id,
      role: roleRaw,
      text,
      thinking,
      tools: tools.length > 0 ? tools : undefined,
      model,
      timestamp: toIsoTimestamp(tsMs),
      ...(isError ? { isError: true } : {}),
    });
  }

  if (messages.length === 0) return null;

  const capped = messages.length > MAX_MESSAGES ? messages.slice(-MAX_MESSAGES) : messages;
  const lastPreview = computeLastPreview(capped);
  const lastActivityAt = resolveLastMessageTimestamp(capped, fallbackUpdatedAt);

  return {
    source: 'opencode',
    sessionId,
    messages: capped,
    lastPreview,
    updatedAt: lastActivityAt,
  };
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

export async function readOpenCodeTranscript(
  pane: HerdrPane,
  opts?: TranscriptReaderOptions,
): Promise<ChatTranscript | null> {
  const sessionValue =
    typeof pane.agent_session?.value === 'string' ? pane.agent_session.value.trim() : '';

  if (!sessionValue && opts?.visibleText && isFreshOpenCodeScreen(opts.visibleText)) {
    return null;
  }

  const dbPath = opts?.opencodeDbPath ?? getDefaultOpenCodeDbPath();
  let dbStat: fs.Stats;
  try {
    dbStat = await fs.promises.stat(dbPath);
    if (!dbStat.isFile()) return null;
  } catch {
    return null;
  }

  // Include WAL file mtime/size in cache key since SQLite WAL writes update -wal before main db
  let walMtime = 0;
  let walSize = 0;
  try {
    const walStat = await fs.promises.stat(`${dbPath}-wal`);
    walMtime = walStat.mtimeMs;
    walSize = walStat.size;
  } catch {
    // No active WAL file
  }

  const sqlite = await loadNodeSqlite();
  if (!sqlite) return null;

  const cwd = typeof pane.cwd === 'string' ? pane.cwd.trim() : '';
  const targetCwd = cwd ? normalizeFsPath(cwd) : '';
  const cacheKey = `opencode::${dbPath}::${sessionValue || targetCwd}`;
  const combinedMtime = Math.max(dbStat.mtimeMs, walMtime);
  const combinedSize = dbStat.size + walSize;

  const cached = transcriptCache.get(cacheKey);
  if (cached && cached.mtimeMs === combinedMtime && cached.size === combinedSize) {
    return cached.transcript;
  }

  let db: InstanceType<NodeSqliteModule['DatabaseSync']> | null = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });

    interface SessionRow {
      id: string;
      directory: string;
      time_updated: number;
    }

    let matchedSessions: SessionRow[] = [];
    if (sessionValue) {
      const exact = db
        .prepare('SELECT id, directory, time_updated FROM session WHERE id = ? LIMIT 1')
        .get(sessionValue) as SessionRow | undefined;
      if (exact) {
        matchedSessions = [exact];
      }
    }

    if (matchedSessions.length === 0 && targetCwd) {
      const recentRows = db
        .prepare(
          'SELECT id, directory, time_updated FROM session WHERE time_archived IS NULL ORDER BY time_updated DESC LIMIT 30',
        )
        .all() as SessionRow[];
      matchedSessions = recentRows.filter(
        (r) => typeof r.directory === 'string' && normalizeFsPath(r.directory) === targetCwd,
      );
    }

    if (matchedSessions.length === 0) return null;

    const readSession = (row: SessionRow): ChatTranscript | null => {
      const msgRows = db!
        .prepare(
          'SELECT id, time_created, time_updated, data FROM message WHERE session_id = ? ORDER BY time_created ASC',
        )
        .all(row.id) as OpenCodeMessageRow[];
      if (msgRows.length === 0) return null;
      const partRows = db!
        .prepare(
          'SELECT id, message_id, time_created, time_updated, data FROM part WHERE session_id = ? ORDER BY time_created ASC',
        )
        .all(row.id) as OpenCodePartRow[];
      return parseOpenCodeSessionRows(
        row.id,
        msgRows,
        partRows,
        typeof row.time_updated === 'number' ? row.time_updated : Math.round(combinedMtime),
      );
    };

    let chosen: ChatTranscript | null = null;
    if (opts?.visibleText && opts.visibleText.trim() && matchedSessions.length > 1) {
      for (const s of matchedSessions.slice(0, MAX_VISIBLE_MATCH_CANDIDATES)) {
        const candidate = readSession(s);
        if (candidate && transcriptMatchesVisibleText(candidate, opts.visibleText)) {
          chosen = candidate;
          break;
        }
      }
    }

    if (!chosen) {
      const newest = matchedSessions[0];
      if (sessionValue || Date.now() - newest.time_updated < CWD_FALLBACK_MAX_AGE_MS) {
        chosen = readSession(newest);
      }
    }

    if (!chosen) return null;

    transcriptCache.set(cacheKey, {
      mtimeMs: combinedMtime,
      size: combinedSize,
      transcript: chosen,
      continuedInSessionId: null,
      titles: new Set(),
    });
    return chosen;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors
    }
  }
}

const transcriptAdapters: TranscriptAdapter[] = [
  {
    id: 'claude',
    match: (agentName: string) => agentName === 'claude' || agentName.includes('claude'),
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
  },
  {
    id: 'codex',
    match: (agentName: string) => agentName === 'codex' || agentName.includes('codex'),
    read: async (pane: HerdrPane, opts?: TranscriptReaderOptions): Promise<ChatTranscript | null> => {
      const agentSession = pane.agent_session;
      const value = typeof agentSession?.value === 'string' ? agentSession.value.trim() : '';
      if (value) {
        return readCodexTranscript(value, agentSession?.kind, opts);
      }
      if (pane.cwd) {
        return readCodexTranscriptByCwd(pane.cwd, opts);
      }
      return null;
    },
  },
  {
    id: 'copilot',
    match: (agentName: string) => agentName === 'copilot' || agentName.includes('copilot'),
    read: async (pane: HerdrPane, opts?: TranscriptReaderOptions): Promise<ChatTranscript | null> => {
      const agentSession = pane.agent_session;
      const value = typeof agentSession?.value === 'string' ? agentSession.value.trim() : '';
      if (!value && !pane.cwd) return null;
      return readCopilotTranscript(value, pane.cwd, {
        ...opts,
        kind: agentSession?.kind,
      });
    },
  },
  {
    id: 'gemini',
    match: (agentName: string) => agentName === 'gemini' || agentName.includes('gemini'),
    read: async (pane: HerdrPane, opts?: TranscriptReaderOptions): Promise<ChatTranscript | null> => {
      return readGeminiTranscript(pane, opts);
    },
  },
  {
    id: 'pi',
    match: (agentName: string) => agentName === 'pi' || agentName === 'π',
    read: async (pane: HerdrPane, opts?: TranscriptReaderOptions): Promise<ChatTranscript | null> => {
      return readPiTranscript(pane, opts);
    },
  },
  {
    id: 'opencode',
    match: (agentName: string) => agentName === 'opencode' || agentName.includes('opencode'),
    read: async (pane: HerdrPane, opts?: TranscriptReaderOptions): Promise<ChatTranscript | null> => {
      return readOpenCodeTranscript(pane, opts);
    },
  },
];

export function registerTranscriptAdapter(adapter: TranscriptAdapter): void {
  const existingIdx = transcriptAdapters.findIndex((a) => a.id === adapter.id);
  if (existingIdx !== -1) {
    transcriptAdapters[existingIdx] = adapter;
  } else {
    transcriptAdapters.push(adapter);
  }
}

export function unregisterTranscriptAdapter(id: string): boolean {
  const existingIdx = transcriptAdapters.findIndex((a) => a.id === id);
  if (existingIdx === -1) return false;
  transcriptAdapters.splice(existingIdx, 1);
  return true;
}

export function listTranscriptAdapterIds(): string[] {
  return transcriptAdapters.map((a) => a.id);
}

export function hasTranscriptAdapterFor(agentName: string): boolean {
  const normalized = agentName.trim().toLowerCase();
  if (!normalized) return false;
  return transcriptAdapters.some((a) => a.match(normalized));
}

export async function readPaneTranscript(
  pane: HerdrPane | undefined,
  opts?: TranscriptReaderOptions,
): Promise<ChatTranscript | null> {
  if (!pane) return null;
  const agentSession = pane.agent_session;

  let agentName = (
    (typeof agentSession?.agent === 'string' && agentSession.agent) ||
    (typeof pane.agent === 'string' && pane.agent) ||
    (typeof pane.display_agent === 'string' && pane.display_agent) ||
    ''
  )
    .trim()
    .toLowerCase();

  if (!agentName) {
    const title = (
      (typeof pane.terminal_title_stripped === 'string' && pane.terminal_title_stripped) ||
      (typeof pane.terminal_title === 'string' && pane.terminal_title) ||
      ''
    ).trim();
    if (GEMINI_TITLE_STATUS_RE.test(title)) {
      agentName = 'gemini';
    } else if (PI_TITLE_RE.test(title)) {
      agentName = 'pi';
    } else if (OPENCODE_TITLE_RE.test(title)) {
      agentName = 'opencode';
    }
  }

  if (!agentName) return null;

  for (const adapter of transcriptAdapters) {
    if (adapter.match(agentName)) {
      return adapter.read(pane, opts);
    }
  }

  return null;
}

function shSingleQuote(str: string): string {
  return `'${str.replace(/'/g, `'\\''`)}'`;
}

export async function readRemotePaneTranscript(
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
