import type { HerdrPane } from '../types.js';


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
  /** Match normalized lowercase agent name reported by Herdr (e.g. 'claude', 'codex', 'pi'). */
  match(agentName: string): boolean;
  /** Optional fallback match against terminal title when Herdr did not report an agent name. */
  matchTitle?(title: string): boolean;
  /**
   * Controls when visible terminal text should be supplied to read() / preview guards:
   * - 'always': always pass visible text (e.g. Codex, OpenCode, Pi for in-place /resume or /new)
   * - 'without-session': pass visible text when Herdr has not reported agent_session (e.g. Copilot, Gemini)
   * - 'never' (default): transcript lookup does not depend on visible terminal text
   */
  visibleTextMode?: 'always' | 'without-session' | 'never';
  /** Returns true when visible terminal output is a brand-new startup/welcome screen (no chat yet). */
  isFreshScreen?(visibleText: string): boolean;
  /** Returns true when visible terminal output is an in-place session picker overlay (e.g. /resume, /fork). */
  isSessionPickerScreen?(visibleText: string): boolean;
  /** Read local structured transcript for a Herdr pane. */
  read(pane: HerdrPane, opts?: TranscriptReaderOptions): Promise<ChatTranscript | null>;
  /** Optional remote SSH transcript reader (e.g. Claude over SSH). */
  readRemote?(target: string, pane: HerdrPane): Promise<ChatTranscript | null>;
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

export interface CachedTranscriptEntry {
  mtimeMs: number;
  size: number;
  transcript: ChatTranscript;
  continuedInSessionId: string | null;
  /** Codex paginated history: previous rollout segment's thread/segment id from `session_meta.history_base.thread_id`. */
  historyBaseThreadId?: string | null;
  titles: Set<string>;
}

export interface CachedHeadCwd {
  mtimeMs: number;
  size: number;
  cwd: string | null;
  /** Codex: a sub-agent's thread (spawned inside another session); the pane shows the session that spawned it. */
  subagent?: boolean;
  /** Codex: the thread that spawned this sub-agent. */
  parentId?: string | null;
}

export interface IncrementalTranscriptBase {
  sessionId: string;
  mtimeMs: number;
  size: number;
  nextReadOffset: number;
  anchorBytes: Buffer;
}
