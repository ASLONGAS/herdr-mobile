import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseClaudeJsonlContent,
  parseCodexJsonlContent,
  parseCopilotEventsJsonl,
  parseGeminiSessionJson,
  parseOpenCodeV2SessionRows,
  parsePiJsonlContent,
} from './transcript-reader.js';
import { recordUsage, summarizeUsage } from '../../web/src/utils/usageHistory.js';

test('Claude counts each main reply once, with separate input cache buckets', () => {
  const reply = (id: string, output: number, isSidechain = false) => JSON.stringify({
    type: 'assistant', isSidechain,
    message: {
      id, content: [{ type: 'text', text: 'reply' }],
      usage: { input_tokens: 10, output_tokens: output, cache_read_input_tokens: 8, cache_creation_input_tokens: 2 },
    },
  });
  const raw = [reply('a', 1), reply('a', 5), reply('b', 3), reply('c', 8, true), reply('d', -2)].join('\n');
  assert.deepEqual(parseClaudeJsonlContent(raw, 'session', 1).transcript.usage, { totalTokens: 48 });
});

test('Codex reads the last valid cumulative count, excluding repeated events and nested subsets', () => {
  const event = (count: number) => JSON.stringify({
    type: 'event_msg',
    payload: { type: 'token_count', info: {
      total_token_usage: { total_tokens: count, cached_input_tokens: 10, reasoning_output_tokens: 3 },
      last_token_usage: { total_tokens: 5 },
    } },
  });
  const raw = [event(15), event(20), event(20), event(-1)].join('\n');
  assert.deepEqual(parseCodexJsonlContent(raw, 'session', 1).usage, { totalTokens: 20 });
});

test('Pi counts active branch totals and reported USD, not compaction or inactive branches', () => {
  const reply = (id: string, parentId: string | null, totalTokens: number) => JSON.stringify({
    type: 'message', id, parentId,
    message: { role: 'assistant', content: 'reply', usage: { totalTokens, cacheRead: 1, cost: { total: 0.25 } } },
  });
  const raw = [reply('a', null, 12), reply('b', 'a', 400), reply('c', 'a', 22),
    JSON.stringify({ type: 'compaction', id: 'd', parentId: 'c', tokensBefore: 100 })].join('\n');
  assert.deepEqual(parsePiJsonlContent(raw, 'session', 1)?.usage, { totalTokens: 34, costUsd: 0.5 });
});

test('Gemini and Copilot token reports do not imply a USD amount; OpenCode uses message totals', () => {
  const gemini = JSON.stringify({ messages: [
    { type: 'user', content: 'ask', tokens: { total: 20 } },
    { type: 'gemini', content: 'reply', tokens: { total: 16, cached: 2 } },
  ] });
  assert.deepEqual(parseGeminiSessionJson(gemini, 'session', 1)?.usage, { totalTokens: 16 });
  const event = JSON.stringify({ type: 'session.usage_record', id: 'e',
    data: { usage: { inputTokens: 8, outputTokens: 3, cost: 1 } } });
  assert.deepEqual(parseCopilotEventsJsonl(`${event}\n${event}`, 'session', 1).usage, { totalTokens: 11 });
  const openCode = parseOpenCodeV2SessionRows('session', [{
    type: 'assistant', id: 'a', time_created: 1, time_updated: 1, seq: 1,
    data: JSON.stringify({ tokens: { total: 10 }, cost: 0, content: [{ type: 'text', text: 'reply' }] }),
  }], []);
  assert.deepEqual(openCode?.usage, { totalTokens: 10, costUsd: 0 });
});

test('visited sessions replace previous snapshots across panes and remain distinct across machines and providers', () => {
  const sessionId = '01234567-1234-1234-1234-123456789abc';
  const chat = { sessionId, source: 'codex', messages: [], lastPreview: 'private', updatedAt: 1, usage: { totalTokens: 8 } };
  const initial = recordUsage([], 'local', '/project', chat);
  const next = recordUsage(initial, 'local', '/project', {
    ...chat, sessionId: `rollout-2026-01-01-${sessionId}`, updatedAt: 2, usage: { totalTokens: 12 },
  });
  assert.equal(recordUsage(next, 'local', '/project', chat), next);
  const remote = recordUsage(next, 'remote', '/project', chat);
  const all = recordUsage(remote, 'local', '/other', { ...chat, source: 'pi', usage: { costUsd: 0.5 } });
  assert.deepEqual(summarizeUsage(all), { totalTokens: 20, tokenSessions: 2, costUsd: 0.5, costSessions: 1 });
  assert.ok(!JSON.stringify(all).includes('private'));
});
