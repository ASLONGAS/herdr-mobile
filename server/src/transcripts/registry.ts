import type { HerdrPane } from '../types.js';
import type { ChatTranscript, TranscriptAdapter, TranscriptReaderOptions } from './types.js';

const transcriptAdapters: TranscriptAdapter[] = [];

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

function paneTerminalTitle(pane: HerdrPane): string {
  return (
    (typeof pane.terminal_title_stripped === 'string' && pane.terminal_title_stripped) ||
    (typeof pane.terminal_title === 'string' && pane.terminal_title) ||
    ''
  ).trim();
}

/** Resolve the registered adapter for a pane (by reported agent name, or fallback terminal title). */
export function findTranscriptAdapterForPane(pane: HerdrPane | undefined): TranscriptAdapter | null {
  if (!pane) return null;
  const agentName = paneAgentName(pane);
  if (agentName) {
    return transcriptAdapters.find((a) => a.match(agentName)) ?? null;
  }
  const title = paneTerminalTitle(pane);
  if (!title) return null;
  return transcriptAdapters.find((a) => a.matchTitle?.(title)) ?? null;
}

/** Whether server polling / previews should pass visible terminal text when resolving this pane's chat. */
export function paneNeedsVisibleText(pane: HerdrPane | undefined): boolean {
  if (!pane) return false;
  const adapter = findTranscriptAdapterForPane(pane);
  if (!adapter) return false;
  const mode = adapter.visibleTextMode ?? 'never';
  if (mode === 'always') return true;
  if (mode === 'without-session') {
    const sessionValue =
      typeof pane.agent_session?.value === 'string' ? pane.agent_session.value.trim() : '';
    return !sessionValue;
  }
  return false;
}

/** Whether visible terminal output looks like a brand-new startup/welcome screen for this pane's agent. */
export function isFreshPaneScreen(pane: HerdrPane | undefined, visibleText: string): boolean {
  if (!pane) return false;
  const adapter = findTranscriptAdapterForPane(pane);
  return adapter?.isFreshScreen ? adapter.isFreshScreen(visibleText) : false;
}

/** Whether visible terminal output is an in-place session picker overlay for this pane's agent. */
export function isPaneSessionPickerScreen(pane: HerdrPane | undefined, visibleText: string): boolean {
  if (!pane) return false;
  const adapter = findTranscriptAdapterForPane(pane);
  return adapter?.isSessionPickerScreen ? adapter.isSessionPickerScreen(visibleText) : false;
}

export async function readPaneTranscript(
  pane: HerdrPane | undefined,
  opts?: TranscriptReaderOptions,
): Promise<ChatTranscript | null> {
  const adapter = findTranscriptAdapterForPane(pane);
  if (!adapter || !pane) return null;
  return adapter.read(pane, opts);
}

export async function readRemotePaneTranscript(
  target: string,
  pane: HerdrPane | undefined,
): Promise<ChatTranscript | null> {
  if (!pane || !target.trim()) return null;
  const adapter = findTranscriptAdapterForPane(pane);
  if (!adapter?.readRemote) return null;
  return adapter.readRemote(target, pane);
}
