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
  /** Model that wrote this reply, as the agent records it (e.g. "gpt-6.2-sol"). */
  model?: string;
  /** Reasoning effort / thinking level this reply used, when recorded (e.g. "high"). */
  effort?: string;
  timestamp?: string;
  isError?: boolean;
}

/**
 * What the agent is set to use now, read from its transcript: the latest model and reasoning
 * effort in effect (a model/effort switch counts even before the next reply). Absent fields are
 * unknown, never guessed.
 */
export interface ChatSettings {
  model?: string;
  effort?: string;
}

export interface ChatTranscript {
  source: string;
  sessionId: string;
  messages: ChatMessage[];
  lastPreview: string;
  updatedAt: number;
  settings?: ChatSettings;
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
  /**
   * Another pane of the same agent runs in this folder: the newest session there is as likely to
   * be the other pane's, so only a screen match may pick one.
   */
  sharedCwd?: boolean;
}

const MAX_MESSAGES = 80;
const MAX_TOOL_INPUT_CHARS = 800;
const MAX_QUESTION_TOOL_INPUT_CHARS = 4000;
const MAX_TOOL_OUTPUT_CHARS = 1500;

function getToolInputCharLimit(toolName: string): number {
  return /^(?:ask_user|AskUserQuestion|request_user_input|request_user_input_async|send_user_message)$/i.test(
    toolName.trim(),
  )
    ? MAX_QUESTION_TOOL_INPUT_CHARS
    : MAX_TOOL_INPUT_CHARS;
}
const MAX_THINKING_CHARS = 1200;
const MAX_PREVIEW_CHARS = 120;
const MAX_CONTINUED_IN_HOPS = 5;
const MAX_TAIL_READ_BYTES = 3 * 1024 * 1024;
const MAX_CODEX_EXPANDED_TAIL_READ_BYTES = 16 * 1024 * 1024;
const MAX_PI_TAIL_READ_BYTES = 6 * 1024 * 1024;
const MAX_INCREMENTAL_DELTA_BYTES = 512 * 1024;
const MAX_INCREMENTAL_RETAINED_MESSAGES = MAX_MESSAGES + 32;
const INCREMENTAL_ANCHOR_BYTES = 64;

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

interface ClaudeParseState {
  messages: ChatMessage[];
  toolCallsById: Map<string, ChatToolCall>;
  assistantByMessageId: Map<string, ChatMessage>;
  continuedInSessionId: string | null;
  seq: number;
  settings: ChatSettings;
}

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

interface CopilotParseState {
  messages: ChatMessage[];
  toolCallsById: Map<string, ChatToolCall>;
  currentAssistant: ChatMessage | null;
  seq: number;
  settings: ChatSettings;
}

interface IncrementalTranscriptBase {
  sessionId: string;
  mtimeMs: number;
  size: number;
  nextReadOffset: number;
  anchorBytes: Buffer;
}

type IncrementalTranscriptEntry =
  | (IncrementalTranscriptBase & {
      kind: 'claude';
      titles: Set<string>;
      state: ClaudeParseState;
    })
  | (IncrementalTranscriptBase & {
      kind: 'codex';
      state: CodexParseState;
    })
  | (IncrementalTranscriptBase & {
      kind: 'copilot';
      state: CopilotParseState;
    });

const claudePathCache = new Map<string, string>();
const codexPathCache = new Map<string, string>();
const transcriptCache = new Map<string, CachedTranscriptEntry>();
const incrementalTranscriptCache = new Map<string, IncrementalTranscriptEntry>();
const fileTitleCache = new Map<string, CachedFileTitles>();
const titleLookupCache = new Map<string, { filePath: string | null; checkedAt: number }>();
const sessionHeadCwdCache = new Map<string, CachedHeadCwd>();
const remoteTranscriptCache = new Map<string, RemoteTranscriptCacheEntry>();
const remoteTranscriptInFlight = new Map<string, Promise<ChatTranscript | null>>();

// One local JSONL parse per file at a time: overlapping callers wait, re-stat, and then reuse the
// cache or incremental cursor instead of losing the cursor race and re-reading a 3-16 MB tail.
// Cached ChatTranscript objects are shared across polls that diff them with isDeepStrictEqual,
// so they must never be mutated after publishing.
const localTranscriptReadInFlight = new Map<string, Promise<void>>();

async function coalesceLocalTranscriptRead<T>(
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

const TITLE_LOOKUP_TTL_MS = 3000;
const REMOTE_TRANSCRIPT_TTL_MS = 4000;
const CWD_FALLBACK_MAX_AGE_MS = 12 * 3600 * 1000;
const MAX_CODEX_SCAN_FILES = 2000;
const MAX_CODEX_CWD_VISIBLE_MATCH_CANDIDATES = 12;
const MAX_CODEX_GLOBAL_VISIBLE_MATCH_CANDIDATES = 25;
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
  codexWalkMissCache.clear();
  codexPaneScreenMatches.clear();
  transcriptCache.clear();
  incrementalTranscriptCache.clear();
  fileTitleCache.clear();
  titleLookupCache.clear();
  sessionHeadCwdCache.clear();
  remoteTranscriptCache.clear();
  localTranscriptReadInFlight.clear();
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

// Copilot's legacy fresh-screen heuristic (prompt-only screens); Codex uses isFreshCodexScreen.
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

function isVisibleChatMessage(m: ChatMessage): boolean {
  return (
    m.role === 'user' ||
    m.text.trim().length > 0 ||
    Boolean(m.thinking) ||
    Boolean(m.tools && m.tools.length > 0)
  );
}

function cloneChatMessages(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((m) => ({
    ...m,
    ...(m.tools ? { tools: m.tools.map((t) => ({ ...t })) } : {}),
  }));
}

function computeRetentionStart(messages: ChatMessage[]): number {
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

function pruneToolMap(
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

function pruneLinearParseState(state: CodexParseState | CopilotParseState): void {
  if (state.messages.length <= MAX_MESSAGES * 2) return;
  const keepFrom = computeRetentionStart(state.messages);
  if (keepFrom <= 0) return;
  state.messages = state.messages.slice(keepFrom);
  if (state.currentAssistant && !state.messages.includes(state.currentAssistant)) {
    state.currentAssistant = null;
  }
  pruneToolMap(state.messages, state.toolCallsById);
  if ('execRows' in state && state.execRows.length > 0) {
    const retained = new Set<ChatToolCall>();
    for (const msg of state.messages) {
      for (const tool of msg.tools ?? []) retained.add(tool);
    }
    state.execRows = state.execRows.filter((row) => retained.has(row.tool));
  }
}

async function readByteRange(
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

async function readTailUtf8(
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

function isValidJsonObjectLine(trimmedLine: string): boolean {
  if (!trimmedLine) return false;
  try {
    const parsed = JSON.parse(trimmedLine) as unknown;
    return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed));
  } catch {
    return false;
  }
}

function extractTrailingAnchorBytes(text: string): Buffer {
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

function computeInitialIncrementalCursor(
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

async function readIncrementalAppendChunk(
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

/** The settings a transcript reports: only fields that are known, or none at all. */
function reportedSettings(settings: ChatSettings): ChatSettings | undefined {
  const out: ChatSettings = {};
  if (settings.model) out.model = settings.model;
  if (settings.effort) out.effort = settings.effort;
  return out.model || out.effort ? out : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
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

  if (entry.isSidechain === true) return;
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
      if (isClaudeSkippedCommandText(content)) return;
      const cleaned = stripClaudeUserNoise(content);
      if (!cleaned) return;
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
          if (isClaudeSkippedCommandText(rec.text)) continue;
          const cleaned = stripClaudeUserNoise(rec.text);
          if (cleaned) {
            textParts.push(cleaned);
          }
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

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function basenameOfPath(p: string): string {
  const cleaned = p.trim().replace(/[\\/]+$/, '');
  return cleaned.split(/[\\/]/).pop() || cleaned;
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

/** Keeps the head and the tail (where errors usually are) of a long output. */
function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const headChars = Math.floor(maxChars * 0.35);
  const tailChars = Math.max(0, maxChars - headChars - 3);
  return `${text.slice(0, headChars)}\n…\n${text.slice(text.length - tailChars)}`;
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

function finalizeLinearTranscript(
  source: 'codex' | 'copilot',
  state: CodexParseState | CopilotParseState,
  sessionId: string,
  updatedAt: number,
  cloneMessages: boolean,
): ChatTranscript {
  const filtered = state.messages.filter(isVisibleChatMessage);
  const capped = filtered.length > MAX_MESSAGES ? filtered.slice(-MAX_MESSAGES) : filtered;
  const outputMessages = cloneMessages ? cloneChatMessages(capped) : capped;
  const lastPreview = computeLastPreview(outputMessages);
  const lastActivityAt = resolveLastMessageTimestamp(outputMessages, updatedAt);
  const settings = reportedSettings(
    'execRows' in state ? { model: state.currentModel, effort: state.currentEffort } : state.settings,
  );

  return {
    source,
    sessionId,
    messages: outputMessages,
    lastPreview,
    updatedAt: lastActivityAt,
    ...(settings ? { settings } : {}),
  };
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
  return finalizeLinearTranscript('codex', state, sessionId, updatedAt, false);
}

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
  return finalizeLinearTranscript('copilot', state, sessionId, updatedAt, false);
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

  const inc = incrementalTranscriptCache.get(filePath);
  if (inc && inc.kind === 'claude' && inc.sessionId === sessionId) {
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
      incrementalTranscriptCache.delete(filePath);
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
    incrementalTranscriptCache.set(filePath, {
      kind: 'claude',
      sessionId,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      nextReadOffset: cursor.nextReadOffset,
      anchorBytes: cursor.anchorBytes,
      titles: new Set(titles),
      state,
    });
  } else {
    incrementalTranscriptCache.delete(filePath);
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
  const suffix = `-${id.toLowerCase()}.jsonl`;
  for (const rel of folders) {
    const dir = path.join(root, ...rel.split('/'));
    let names: string[];
    try {
      names = await fs.promises.readdir(dir);
    } catch {
      continue;
    }
    const hit = names.find((name) => name.toLowerCase().endsWith(suffix));
    if (hit) return path.join(dir, hit);
  }
  return null;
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

function normalizeVisibleMatchText(raw: string): string {
  return raw
    .replace(/[‐-―−]/g, '-')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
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

/**
 * The visible screen without the agent chrome that repeats paths and settings on every screen
 * (banner, bare working-folder line, status bar, footer). A path in some command's output must
 * not "match" a screen just because the banner shows the same folder.
 */
function stripVisibleChrome(visibleText: string): string {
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
}

/** Enough letters or digits to be evidence; a run of `────` or `***` matches every box and rule. */
function hasEnoughWords(text: string, min = 8): boolean {
  return (text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= min;
}

function transcriptMatchesVisibleText(transcript: ChatTranscript, visibleText: string): boolean {
  if (!visibleText || transcript.messages.length === 0) return false;
  const normVisible = normalizeVisibleMatchText(stripVisibleChrome(visibleText));
  const promptLines = visibleText
    .split(/\r?\n/)
    .map((l) => {
      const m = /^\s*[›❯>]\s+(.+)$/.exec(l);
      // The empty composer's rotating placeholder is not something anyone typed.
      return m && !CODEX_PLACEHOLDER_PROMPT_RE.test(m[1].trim()) ? normalizeVisibleMatchText(m[1]) : null;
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
  const cached = transcriptCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.transcript;
  }

  const resolvedSessionId =
    sessionId ||
    (await readCodexSessionIdFromHead(filePath, stat.size)) ||
    path.basename(filePath, '.jsonl');

  const inc = incrementalTranscriptCache.get(filePath);
  if (inc && inc.kind === 'codex' && inc.sessionId === resolvedSessionId) {
    try {
      const chunk = await readIncrementalAppendChunk(filePath, stat.size, inc);
      if (chunk && inc.size === chunk.fromSize) {
        for (const line of chunk.linesToApply) {
          applyCodexJsonlLine(inc.state, line);
        }
        pruneLinearParseState(inc.state);
        inc.mtimeMs = stat.mtimeMs;
        inc.size = stat.size;
        inc.nextReadOffset = chunk.nextReadOffset;
        inc.anchorBytes = chunk.anchorBytes;

        const transcript = finalizeLinearTranscript(
          'codex',
          inc.state,
          resolvedSessionId,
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
      incrementalTranscriptCache.delete(filePath);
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
  pruneLinearParseState(state);

  const cursor = computeInitialIncrementalCursor(raw, stat.size, truncatedHead);
  if (cursor) {
    incrementalTranscriptCache.set(filePath, {
      kind: 'codex',
      sessionId: resolvedSessionId,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      nextReadOffset: cursor.nextReadOffset,
      anchorBytes: cursor.anchorBytes,
      state,
    });
  } else {
    incrementalTranscriptCache.delete(filePath);
  }

  const transcript = finalizeLinearTranscript(
    'codex',
    state,
    resolvedSessionId,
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

  // Scan across all date directories (up to MAX_CODEX_SCAN_FILES) BEFORE sorting by mtimeMs so
  // sessions created weeks/months ago and just resumed via `/resume` rise to the top!
  const collected: Array<{ fullPath: string; stat: fs.Stats }> = [];
  await collectRecentCodexFiles(codexSessionsDir, collected, MAX_CODEX_SCAN_FILES);
  if (collected.length === 0) return null;

  collected.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);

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
      if (transcript && transcriptMatchesVisibleText(transcript, visibleText)) {
        return cand.fullPath;
      }
    }
    return null;
  };

  // Partition candidates by preferred CWDs (status bar CWD first because `/resume` updates it
  // immediately even when the outer shell pane.cwd stayed at the launch directory).
  const statusBarMatching: Array<{ fullPath: string; stat: fs.Stats }> = [];
  const paneCwdMatching: Array<{ fullPath: string; stat: fs.Stats }> = [];
  for (const cand of collected) {
    const metaCwd = await readCodexSessionCwd(cand.fullPath, cand.stat);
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
      collected,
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
    if (newestStatusBar && Date.now() - newestStatusBar.stat.mtimeMs < CWD_FALLBACK_MAX_AGE_MS) {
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
  if (newest && Date.now() - newest.stat.mtimeMs < CWD_FALLBACK_MAX_AGE_MS) {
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

  const filePath = await findCodexSessionFile(sessionValue, kind, codexSessionsDir);
  if (!filePath) return null;

  const sessionId =
    kind === 'path' || sessionValue.endsWith('.jsonl')
      ? path.basename(filePath, '.jsonl')
      : sessionValue;
  return readOrParseCodexFile(filePath, sessionId);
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

  return readOrParseCodexFile(filePath, path.basename(filePath, '.jsonl'));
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

  const inc = incrementalTranscriptCache.get(filePath);
  if (inc && inc.kind === 'copilot' && inc.sessionId === sessionId) {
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
          inc.state,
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
      incrementalTranscriptCache.delete(filePath);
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
    incrementalTranscriptCache.set(filePath, {
      kind: 'copilot',
      sessionId,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      nextReadOffset: cursor.nextReadOffset,
      anchorBytes: cursor.anchorBytes,
      state,
    });
  } else {
    incrementalTranscriptCache.delete(filePath);
  }

  const transcript = finalizeLinearTranscript(
    'copilot',
    state,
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
          (!bySession || !transcriptMatchesVisibleText(bySession, opts.visibleText))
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
            const resumed = await readOrParseCodexFile(
              resumedPath,
              path.basename(resumedPath, '.jsonl'),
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

/** The agent a pane runs, as the transcript readers see it (lowercase; '' when unknown). */
export function paneAgentName(pane: HerdrPane): string {
  const agentSession = pane.agent_session;
  return (
    (typeof agentSession?.agent === 'string' && agentSession.agent) ||
    (typeof pane.agent === 'string' && pane.agent) ||
    (typeof pane.display_agent === 'string' && pane.display_agent) ||
    ''
  )
    .trim()
    .toLowerCase();
}

export async function readPaneTranscript(
  pane: HerdrPane | undefined,
  opts?: TranscriptReaderOptions,
): Promise<ChatTranscript | null> {
  if (!pane) return null;

  let agentName = paneAgentName(pane);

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
