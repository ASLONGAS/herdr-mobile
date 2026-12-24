/**
 * Public facade & built-in adapter bootstrap for structured agent transcripts.
 *
 * Architecture:
 * - `./transcripts/types.ts`              — shared data model & TranscriptAdapter plugin contract
 * - `./transcripts/shared.ts`             — common tail/incremental JSONL I/O, caches, previews, screen matchers
 * - `./transcripts/registry.ts`           — generic plugin registry & pane dispatch
 * - `./transcripts/adapters/<agent>.ts`   — isolated per-agent plugins (claude, codex, copilot, gemini, pi, opencode)
 */
import { claudeAdapter } from './transcripts/adapters/claude.js';
import { codexAdapter } from './transcripts/adapters/codex.js';
import { copilotAdapter } from './transcripts/adapters/copilot.js';
import { geminiAdapter } from './transcripts/adapters/gemini.js';
import { openCodeAdapter } from './transcripts/adapters/opencode.js';
import { piAdapter } from './transcripts/adapters/pi.js';
import { registerTranscriptAdapter } from './transcripts/registry.js';

for (const adapter of [
  claudeAdapter,
  codexAdapter,
  copilotAdapter,
  geminiAdapter,
  piAdapter,
  openCodeAdapter,
]) {
  registerTranscriptAdapter(adapter);
}

export type {
  ChatMessage,
  ChatSettings,
  ChatToolCall,
  ChatTranscript,
  TranscriptAdapter,
  TranscriptReaderOptions,
} from './transcripts/types.js';

export {
  clearTranscriptCaches,
  normalizeFsPath,
  registerCacheReset,
  summarizeToolCall,
} from './transcripts/shared.js';

export {
  findTranscriptAdapterForPane,
  hasTranscriptAdapterFor,
  isFreshPaneScreen,
  isPaneSessionPickerScreen,
  listTranscriptAdapterIds,
  paneAgentName,
  paneNeedsVisibleText,
  readPaneTranscript,
  readRemotePaneTranscript,
  registerTranscriptAdapter,
  unregisterTranscriptAdapter,
} from './transcripts/registry.js';

export {
  claudeAdapter,
  encodeClaudeProjectDir,
  parseClaudeJsonlContent,
  readClaudeTranscript,
  readRemoteClaudeTranscript,
} from './transcripts/adapters/claude.js';

export {
  codexAdapter,
  codexDayFoldersForThreadId,
  extractCodexStatusBarCwd,
  findCodexSessionFileByCwd,
  isCodexSessionPickerScreen,
  isFreshCodexScreen,
  parseCodexJsonlContent,
  readCodexTranscript,
  readCodexTranscriptByCwd,
  shouldFastSkipCodexJsonlLine,
} from './transcripts/adapters/codex.js';

export {
  copilotAdapter,
  parseCopilotEventsJsonl,
  readCopilotTranscript,
} from './transcripts/adapters/copilot.js';

export {
  geminiAdapter,
  isFreshGeminiScreen,
  parseGeminiSessionJson,
  readGeminiTranscript,
} from './transcripts/adapters/gemini.js';

export {
  encodePiSessionDir,
  isFreshPiScreen,
  isPiAgentName,
  parsePiJsonlContent,
  piAdapter,
  readPiTranscript,
} from './transcripts/adapters/pi.js';

export {
  isFreshOpenCodeScreen,
  openCodeAdapter,
  parseOpenCodeSessionRows,
  parseOpenCodeV2SessionRows,
  readOpenCodeTranscript,
  type OpenCodeMessageRow,
  type OpenCodePartRow,
  type OpenCodeSessionContext,
  type OpenCodeV2MessageRow,
  type OpenCodeV2PartRow,
} from './transcripts/adapters/opencode.js';
