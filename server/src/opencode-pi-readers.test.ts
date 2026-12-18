// OpenCode and Pi transcript readers: the right session, tool states, question cards, readable history, and the
// model/effort a session runs with. Fixtures are synthetic and live in os.tmpdir().
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  clearTranscriptCaches,
  encodePiSessionDir,
  isFreshOpenCodeScreen,
  isFreshPiScreen,
  parseOpenCodeSessionRows,
  parseOpenCodeV2SessionRows,
  parsePiJsonlContent,
  readPaneTranscript,
  type ChatTranscript,
} from './transcript-reader.js';

interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): { run(...params: unknown[]): unknown };
  close(): void;
}
type SqliteCtor = new (location: string) => SqliteDb;

const sqlite = (await import('node:sqlite').catch(() => null)) as { DatabaseSync?: SqliteCtor } | null;
const DatabaseSync = sqlite?.DatabaseSync;

const CWD = '/home/dev/demo-repo';
const OTHER_CWD = '/home/dev/other-repo';

async function makeTmp(prefix: string): Promise<string> {
  return fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(vars)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function texts(chat: ChatTranscript | null): string[] {
  return (chat?.messages ?? []).map((m) => m.text);
}

// ---------------------------------------------------------------------------------------------------------------
// Pi

const piHeader = (id: string, cwd = CWD) => ({
  type: 'session',
  version: 3,
  id,
  timestamp: '2026-12-18T01:00:00.000Z',
  cwd,
});
const piUser = (id: string, parentId: string | null, text: string) => ({
  type: 'message',
  id,
  parentId,
  timestamp: '2026-12-18T01:00:01.000Z',
  message: { role: 'user', content: [{ type: 'text', text }], timestamp: 1797555601000 },
});
const piAssistant = (id: string, parentId: string | null, content: unknown[], extra: Record<string, unknown> = {}) => ({
  type: 'message',
  id,
  parentId,
  timestamp: '2026-12-18T01:00:02.000Z',
  message: {
    role: 'assistant',
    content,
    provider: 'anthropic',
    model: 'claude-sonnet-9',
    stopReason: 'stop',
    timestamp: 1797555602000,
    ...extra,
  },
});

async function writeJsonl(filePath: string, entries: unknown[], mtime?: Date): Promise<string> {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  await fs.promises.writeFile(filePath, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  if (mtime) await fs.promises.utimes(filePath, mtime, mtime);
  return filePath;
}

const FRESH_PI_SCREEN = [
  ' pi v0.80.0',
  ' escape interrupt · ctrl+c/ctrl+d clear/exit · / commands · ! bash · ctrl+o more',
  ' Press ctrl+o to show full startup help and loaded resources.',
  '~',
].join('\n');

describe('Pi reader', () => {
  it('shows no chat for a reported session file Pi has not written yet, never the folder\'s previous chat', async () => {
    clearTranscriptCaches();
    const root = await makeTmp('herdr-pi-new-');
    try {
      await withEnv({ PI_CODING_AGENT_DIR: path.join(root, 'agent'), PI_CODING_AGENT_SESSION_DIR: undefined }, async () => {
        const sessionsDir = path.join(root, 'sessions');
        const folder = path.join(sessionsDir, encodePiSessionDir(path.resolve(CWD)));
        await writeJsonl(path.join(folder, '2026-12-18T01-00-00-000Z_old-1.jsonl'), [
          piHeader('old-1'),
          piUser('u1', null, 'Explain the old build script'),
          piAssistant('a1', 'u1', [{ type: 'text', text: 'The old build script compiles everything at once.' }]),
        ]);
        const newPath = path.join(folder, '2026-12-18T02-00-00-000Z_new-2.jsonl');
        const pane = { pane_id: 'w1:p1', agent: 'pi', cwd: CWD, agent_session: { agent: 'pi', kind: 'path', value: newPath } };

        // Even a screen that still shows the old conversation does not bring it back.
        const oldScreen = 'Explain the old build script\nThe old build script compiles everything at once.';
        assert.equal(await readPaneTranscript(pane, { piSessionsDir: sessionsDir, visibleText: oldScreen }), null);
        assert.equal(await readPaneTranscript(pane, { piSessionsDir: sessionsDir }), null);

        // Pi writes the file at the first message: from then on that session shows.
        await writeJsonl(newPath, [piHeader('new-2'), piUser('n1', null, 'Start something new')]);
        const chat = await readPaneTranscript(pane, { piSessionsDir: sessionsDir, visibleText: 'Start something new' });
        assert.equal(chat?.sessionId, 'new-2');
        assert.deepEqual(texts(chat), ['Start something new']);
      });
    } finally {
      clearTranscriptCaches();
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });

  it('shows no chat on Pi\'s startup screen even while herdr still reports the previous session file', async () => {
    clearTranscriptCaches();
    const root = await makeTmp('herdr-pi-fresh-');
    try {
      const file = await writeJsonl(path.join(root, 'old.jsonl'), [
        piHeader('old-1'),
        piUser('u1', null, 'Old question about the parser'),
      ]);
      const pane = { pane_id: 'w1:p1', agent: 'pi', cwd: CWD, agent_session: { kind: 'path', value: file } };
      assert.equal(isFreshPiScreen(FRESH_PI_SCREEN), true);
      assert.equal(await readPaneTranscript(pane, { visibleText: FRESH_PI_SCREEN }), null);
      assert.equal((await readPaneTranscript(pane, { visibleText: 'Old question about the parser' }))?.sessionId, 'old-1');
    } finally {
      clearTranscriptCaches();
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });

  it('finds a session named by id only in <timestamp>_<id>.jsonl whose header has that id', async () => {
    clearTranscriptCaches();
    const root = await makeTmp('herdr-pi-id-');
    try {
      await withEnv({ PI_CODING_AGENT_DIR: path.join(root, 'agent'), PI_CODING_AGENT_SESSION_DIR: undefined }, async () => {
        const sessionsDir = path.join(root, 'sessions');
        const folder = path.join(sessionsDir, encodePiSessionDir(path.resolve(CWD)));
        const recent = new Date();
        // The id inside a longer id, a matching name over another session's header, the bare id as the name.
        await writeJsonl(path.join(folder, '2026-12-18T01-00-00-000Z_abc123x.jsonl'), [piHeader('abc123x'), piUser('u', null, 'longer id')], recent);
        await writeJsonl(path.join(folder, '2026-12-18T02-00-00-000Z_abc123.jsonl'), [piHeader('zzz999'), piUser('u', null, 'wrong header')], recent);
        await writeJsonl(path.join(folder, 'abc123.jsonl'), [piHeader('abc123'), piUser('u', null, 'no timestamp')], recent);
        const pane = { pane_id: 'w1:p1', agent: 'pi', cwd: CWD, agent_session: { kind: 'id', value: 'abc123' } };
        assert.equal(await readPaneTranscript(pane, { piSessionsDir: sessionsDir }), null);

        await writeJsonl(path.join(folder, '2026-12-18T03-00-00-000Z_abc123.jsonl'), [piHeader('abc123'), piUser('u', null, 'the right one')]);
        const chat = await readPaneTranscript(pane, { piSessionsDir: sessionsDir });
        assert.equal(chat?.sessionId, 'abc123');
        assert.deepEqual(texts(chat), ['the right one']);
      });
    } finally {
      clearTranscriptCaches();
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });

  it('without a reported session: this cwd\'s newest (custom flat folders too), a screen match when panes share it', async () => {
    clearTranscriptCaches();
    const root = await makeTmp('herdr-pi-fallback-');
    try {
      const flatDir = path.join(root, 'flat');
      await withEnv({ PI_CODING_AGENT_DIR: path.join(root, 'agent'), PI_CODING_AGENT_SESSION_DIR: flatDir }, async () => {
        const sessionsDir = path.join(root, 'sessions');
        const folder = path.join(sessionsDir, encodePiSessionDir(path.resolve(CWD)));
        const now = Date.now();
        await writeJsonl(path.join(folder, '2026-12-18T01-00-00-000Z_f-1.jsonl'), [
          piHeader('f-1'),
          piUser('u1', null, 'Rename the config loader'),
        ], new Date(now - 60_000));
        await writeJsonl(path.join(flatDir, '2026-12-18T02-00-00-000Z_flat-2.jsonl'), [
          piHeader('flat-2'),
          piUser('u1', null, 'Session kept in the flat folder'),
        ], new Date(now - 30_000));
        await writeJsonl(path.join(flatDir, '2026-12-18T03-00-00-000Z_flat-3.jsonl'), [
          piHeader('flat-3', OTHER_CWD),
          piUser('u1', null, 'Another project entirely'),
        ], new Date(now - 10_000));

        const pane = { pane_id: 'w1:p1', agent: 'pi', cwd: CWD };
        const unrelated = 'some unrelated words shown on the screen right now';
        assert.equal((await readPaneTranscript(pane, { piSessionsDir: sessionsDir, visibleText: unrelated }))?.sessionId, 'flat-2');
        // A blank screen (Pi still starting) names no session.
        assert.equal(await readPaneTranscript(pane, { piSessionsDir: sessionsDir, visibleText: '  \n ' }), null);
        // Another Pi pane in this folder: only what the screen shows may pick a session.
        assert.equal(await readPaneTranscript(pane, { piSessionsDir: sessionsDir, visibleText: unrelated, sharedCwd: true }), null);
        const matched = await readPaneTranscript(pane, {
          piSessionsDir: sessionsDir,
          visibleText: 'Rename the config loader',
          sharedCwd: true,
        });
        assert.equal(matched?.sessionId, 'f-1');
      });
    } finally {
      clearTranscriptCaches();
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });

  it('encodes the session folder of a resolved cwd as Pi does, roots included', () => {
    assert.equal(encodePiSessionDir('/home/dev/demo-repo'), '--home-dev-demo-repo--');
    assert.equal(encodePiSessionDir('C:\\src\\demo-repo'), '--C--src-demo-repo--');
    assert.equal(encodePiSessionDir('/'), '----');
    assert.equal(encodePiSessionDir('C:\\'), '--C----');
  });

  it('renders interruptions, the user\'s shell commands, notes, markers, edit diffs, questions, model and effort', () => {
    const longQuestion = {
      questions: [
        {
          question: 'Which storage backend should the cache use?',
          header: 'Cache',
          options: Array.from({ length: 8 }, (_, i) => ({
            label: `Backend ${i + 1}`,
            description: `Option ${i + 1}: a long description of the trade-offs of this backend for the cache layer.`,
          })),
        },
      ],
    };
    const patch = '--- a/src/a.test.ts\n+++ b/src/a.test.ts\n@@ -1 +1 @@\n-old line\n+new line';
    const entries = [
      piHeader('pi-parse-1'),
      { type: 'thinking_level_change', id: 'e1', parentId: null, timestamp: '2026-12-18T01:00:00.000Z', thinkingLevel: 'high' },
      { type: 'model_change', id: 'e2', parentId: 'e1', timestamp: '2026-12-18T01:00:00.000Z', provider: 'anthropic', modelId: 'claude-sonnet-9' },
      { type: 'message', id: 'e3', parentId: 'e2', timestamp: '2026-12-18T01:00:00.000Z', message: { role: 'system', content: 'You are a coding agent.', timestamp: 1 } },
      piUser('e4', 'e3', 'Fix the flaky test'),
      piUser('alt', 'e4', 'Abandoned branch'),
      piAssistant(
        'e5',
        'e4',
        [
          { type: 'thinking', thinking: 'Look at the test first.' },
          { type: 'toolCall', id: 'tc-edit', name: 'edit', arguments: { path: 'src/a.test.ts', edits: [{ oldText: 'old line', newText: 'new line' }] } },
        ],
        { responseModel: 'claude-sonnet-9-20261201', thinkingLevel: 'high', stopReason: 'toolUse' },
      ),
      {
        type: 'message',
        id: 'e6',
        parentId: 'e5',
        timestamp: '2026-12-18T01:00:03.000Z',
        message: {
          role: 'toolResult',
          toolCallId: 'tc-edit',
          toolName: 'edit',
          content: [{ type: 'text', text: 'Successfully replaced 1 block(s) in src/a.test.ts.' }],
          details: { diff: ' 1 -old line\n 1 +new line', patch },
          isError: false,
          timestamp: 1797555603000,
        },
      },
      piAssistant('e7', 'e6', [{ type: 'text', text: 'One question first.' }, { type: 'toolCall', id: 'tc-q', name: 'question', arguments: longQuestion }], { stopReason: 'toolUse' }),
      {
        type: 'message',
        id: 'e8',
        parentId: 'e7',
        timestamp: '2026-12-18T01:00:04.000Z',
        message: { role: 'toolResult', toolCallId: 'tc-q', toolName: 'question', content: [{ type: 'text', text: 'Backend 2' }], isError: false, timestamp: 1 },
      },
      piAssistant('e9', 'e8', [{ type: 'text', text: 'Running the suite now' }, { type: 'toolCall', id: 'tc-bash', name: 'bash', arguments: { command: 'npm test' } }], {
        stopReason: 'aborted',
        errorMessage: 'Request was aborted',
      }),
      { type: 'message', id: 'e10', parentId: 'e9', timestamp: '2026-12-18T01:00:05.000Z', message: { role: 'bashExecution', command: 'npm test', output: 'FAIL src/a.test.ts', exitCode: 1, cancelled: false, truncated: false, timestamp: 1 } },
      { type: 'message', id: 'e11', parentId: 'e10', timestamp: '2026-12-18T01:00:06.000Z', message: { role: 'bashExecution', command: 'sleep 100', output: '', cancelled: true, truncated: false, timestamp: 1 } },
      { type: 'custom_message', id: 'e12', parentId: 'e11', timestamp: '2026-12-18T01:00:07.000Z', customType: 'reminders', content: 'Reminder from an extension', display: true },
      { type: 'custom_message', id: 'e13', parentId: 'e12', timestamp: '2026-12-18T01:00:07.000Z', customType: 'reminders', content: 'Hidden context', display: false },
      { type: 'custom', id: 'e14', parentId: 'e13', timestamp: '2026-12-18T01:00:07.000Z', customType: 'state', data: { count: 1 } },
      { type: 'usage', id: 'e15', parentId: 'e14', timestamp: '2026-12-18T01:00:07.000Z', kind: 'cache_warm', provider: 'anthropic', model: 'claude-sonnet-9', usage: {} },
      { type: 'context_edit', id: 'e16', parentId: 'e15', timestamp: '2026-12-18T01:00:07.000Z', targetId: 'e10', replacement: null },
      { type: 'compaction', id: 'e17', parentId: 'e16', timestamp: '2026-12-18T01:00:08.000Z', summary: 'Fixed the flaky test.', firstKeptEntryId: 'e10', tokensBefore: 50000 },
      { type: 'branch_summary', id: 'e18', parentId: 'e17', timestamp: '2026-12-18T01:00:09.000Z', fromId: 'x', summary: 'Tried another approach first.' },
      { type: 'session_info', id: 'e19', parentId: 'e18', timestamp: '2026-12-18T01:00:10.000Z', name: 'Flaky test fix' },
      { type: 'thinking_level_change', id: 'e20', parentId: 'e19', timestamp: '2026-12-18T01:00:11.000Z', thinkingLevel: 'low' },
      { type: 'model_change', id: 'e21', parentId: 'e20', timestamp: '2026-12-18T01:00:12.000Z', provider: 'openai', modelId: 'gpt-9' },
      // The last entry is a label: Pi's tip, so the branch is walked from it.
      { type: 'label', id: 'e22', parentId: 'e21', timestamp: '2026-12-18T01:00:13.000Z', targetId: 'e4', label: 'start' },
    ];
    const chat = parsePiJsonlContent(entries.map((e) => JSON.stringify(e)).join('\n'), 'fallback', 1);
    assert.ok(chat);
    assert.equal(chat.sessionId, 'pi-parse-1');
    assert.deepEqual(chat.settings, { model: 'gpt-9', effort: 'low' });
    assert.ok(!texts(chat).some((t) => /Abandoned|You are a coding agent|Hidden context/.test(t)));

    const [user, edit, question, aborted, failedShell, cancelledShell, note, compaction, branch, named] = chat.messages;
    assert.equal(chat.messages.length, 10);
    assert.equal(user.text, 'Fix the flaky test');

    assert.equal(edit.model, 'claude-sonnet-9-20261201');
    assert.equal(edit.effort, 'high');
    assert.equal(edit.thinking, 'Look at the test first.');
    assert.equal(edit.tools?.[0].status, 'done');
    assert.equal(edit.tools?.[0].input, patch);

    const questionInput = question.tools?.[0].input ?? '';
    assert.ok(questionInput.length > 800);
    assert.deepEqual(JSON.parse(questionInput), longQuestion);

    assert.equal(aborted.text, 'Running the suite now\n\nInterrupted');
    assert.equal(aborted.isError, undefined);
    assert.equal(aborted.tools?.[0].status, 'error');

    assert.equal(failedShell.tools?.[0].name, 'Shell');
    assert.equal(failedShell.tools?.[0].status, 'error');
    assert.equal(failedShell.tools?.[0].output, 'FAIL src/a.test.ts\n[exit code 1]');
    assert.equal(failedShell.isError, true);
    assert.equal(cancelledShell.tools?.[0].status, 'error');
    assert.equal(cancelledShell.tools?.[0].output, '[cancelled]');
    assert.equal(cancelledShell.isError, undefined);

    assert.deepEqual([note.tools?.[0].name, note.tools?.[0].output], ['Note', 'Reminder from an extension']);
    assert.deepEqual([compaction.tools?.[0].name, compaction.tools?.[0].summary], ['Context', 'Context compacted (50k tokens)']);
    assert.equal(compaction.tools?.[0].output, 'Fixed the flaky test.');
    assert.deepEqual([branch.tools?.[0].name, branch.tools?.[0].output], ['Branch', 'Tried another approach first.']);
    assert.equal(named.tools?.[0].summary, 'Named "Flaky test fix"');
  });

  it('shows an interrupted empty reply as "Interrupted", not an error', () => {
    const chat = parsePiJsonlContent(
      [
        piHeader('pi-abort'),
        piUser('u1', null, 'Write a long essay'),
        piAssistant('a1', 'u1', [], { stopReason: 'aborted', errorMessage: 'Request was aborted' }),
      ]
        .map((e) => JSON.stringify(e))
        .join('\n'),
      'pi-abort',
    );
    assert.equal(chat?.messages[1].text, 'Interrupted');
    assert.equal(chat?.messages[1].isError, undefined);
    assert.equal(chat?.lastPreview, 'Interrupted');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// OpenCode

const OPENCODE_HOME = [
  '█▀▀█ █▀▀█ █▀▀█ █▀▀▄ █▀▀▀ █▀▀█ █▀▀█ █▀▀█',
  '█  █ █  █ █▀▀▀ █  █ █    █  █ █  █ █▀▀▀',
  '▀▀▀▀ █▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀',
  '┃  refactor the parser',
  '┃  Build · Claude Sonnet 9 Anthropic',
  '╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀',
  '● Tip Use /share to share the current session',
  'tab agents  ctrl+p commands',
].join('\n');

const v1Row = (id: string, time: number, data: Record<string, unknown>) => ({
  id,
  time_created: time,
  time_updated: time,
  data: JSON.stringify(data),
});
const v1Part = (id: string, messageId: string, data: Record<string, unknown>) => ({
  id,
  message_id: messageId,
  time_created: 0,
  time_updated: 0,
  data: JSON.stringify(data),
});
const v1Tool = (callID: string, tool: string, state: Record<string, unknown>) => ({ type: 'tool', callID, tool, state });

const v2Row = (id: string, seq: number, type: string, data: Record<string, unknown>) => ({
  id,
  type,
  seq,
  time_created: 1000 * seq,
  time_updated: 1000 * seq,
  data: JSON.stringify({ time: { created: 1797555600000 + 1000 * seq }, ...data }),
});
const v2Part = (messageId: string, ordinal: number, data: Record<string, unknown>) => ({
  message_id: messageId,
  ordinal,
  type: String(data.type),
  data: JSON.stringify(data),
});
const v2Tool = (id: string, name: string, state: Record<string, unknown>) => ({
  type: 'tool',
  id,
  name,
  state,
  time: { created: 1 },
});

describe('OpenCode reader', () => {
  it('knows the home screen by its logo, whatever tip or draft shows under it', () => {
    assert.equal(isFreshOpenCodeScreen(OPENCODE_HOME), true);
    const session = [
      '┃  Fix the login bug',
      '',
      'I updated auth.ts so the token refreshes before it expires.',
      '┃  Build · Claude Sonnet 9 Anthropic',
      'tab agents  ctrl+p commands',
    ].join('\n');
    assert.equal(isFreshOpenCodeScreen(session), false);
  });

  it('reads 1.x rows: tool states, diffs, questions, todos, interruptions, revert, order, model and variant', () => {
    const longQuestion = {
      questions: [
        {
          question: 'Which database should we use?',
          header: 'Database',
          options: Array.from({ length: 8 }, (_, i) => ({
            label: `Option ${i + 1}`,
            description: `Choice ${i + 1}, with a long description of what it would mean for migrations and tests.`,
          })),
        },
      ],
    };
    const editDiff = 'Index: src/a.ts\n===================================================================\n--- src/a.ts\n+++ src/a.ts\n@@ -1 +1 @@\n-a\n+b';
    const patchDiff = '--- b.ts\n+++ b.ts\n@@ -1 +1 @@\n-x\n+y';
    const rows = [
      v1Row('m7', 7000, { role: 'assistant', modelID: 'gpt-x', providerID: 'openai' }),
      v1Row('m6', 6000, { role: 'user', model: { providerID: 'openai', modelID: 'gpt-x' } }),
      v1Row('msg_4b', 4000, { role: 'assistant', modelID: 'claude-b', providerID: 'anthropic', variant: 'max' }),
      v1Row('msg_4a', 4000, { role: 'user', model: { providerID: 'anthropic', modelID: 'claude-b', variant: 'max' } }),
      v1Row('c2', 4600, { role: 'assistant', modelID: 'claude-b', providerID: 'anthropic', variant: 'max', summary: true, time: { created: 4600, completed: 4700 } }),
      v1Row('c1', 4500, { role: 'user', model: { providerID: 'anthropic', modelID: 'claude-b', variant: 'max' } }),
      v1Row('m3', 3000, {
        role: 'assistant',
        modelID: 'claude-b',
        providerID: 'anthropic',
        error: { name: 'MessageAbortedError', data: { message: 'The operation was aborted.' } },
      }),
      v1Row('m2', 2000, { role: 'assistant', modelID: 'claude-a', providerID: 'anthropic', variant: 'high' }),
      v1Row('m1', 1000, { role: 'user', model: { providerID: 'anthropic', modelID: 'claude-a', variant: 'high' } }),
    ];
    const parts = [
      v1Part('p1', 'm1', { type: 'text', text: 'Run the tests and fix what fails' }),
      v1Part('p2a', 'm2', v1Tool('call_a', 'bash', { status: 'completed', input: { command: 'npm test', description: 'Run tests' }, output: 'FAIL a.test.ts', title: 'Run tests', metadata: { exit: 1 } })),
      v1Part('p2b', 'm2', v1Tool('call_b', 'edit', { status: 'completed', input: { filePath: 'src/a.ts', oldString: 'a', newString: 'b' }, output: '', title: 'src/a.ts', metadata: { diff: editDiff } })),
      v1Part('p2c', 'm2', v1Tool('call_c', 'apply_patch', { status: 'completed', input: { patchText: '*** Begin Patch' }, output: 'Done', title: 'b.ts', metadata: { diff: patchDiff, files: [{ filePath: '/w/b.ts', relativePath: 'b.ts', type: 'update', patch: patchDiff }] } })),
      v1Part('p2d', 'm2', v1Tool('call_d', 'question', { status: 'completed', input: longQuestion, output: 'User has answered your questions.', title: 'Asked 1 question', metadata: { answers: [['Option 2']] } })),
      v1Part('p2e', 'm2', v1Tool('call_e', 'todowrite', { status: 'completed', input: { todos: [{ content: 'Write the test', status: 'completed' }, { content: 'Fix the bug', status: 'in_progress' }, { content: 'Ship it', status: 'pending' }] }, output: '[]', metadata: {} })),
      v1Part('p2f', 'm2', v1Tool('call_f', 'bash', { status: 'error', input: { command: 'rm -rf dist' }, error: 'The user rejected permission to use this specific tool call. You may try again with different parameters.' })),
      v1Part('p2g', 'm2', v1Tool('call_g', 'read', { status: 'error', input: { filePath: 'src/b.ts' }, error: 'Tool execution aborted' })),
      v1Part('p2h', 'm2', v1Tool('call_h', 'bash', { status: 'running', input: { command: 'npm run watch' }, metadata: {} })),
      v1Part('p3', 'm3', { type: 'text', text: 'Partial answer' }),
      v1Part('p4a', 'msg_4a', { type: 'text', text: 'first' }),
      v1Part('p4b', 'msg_4b', { type: 'text', text: 'second' }),
      v1Part('pc1', 'c1', { type: 'compaction', auto: false }),
      v1Part('pc2', 'c2', { type: 'text', text: 'Summary of the work so far' }),
      v1Part('p6', 'm6', { type: 'text', text: 'Undo me' }),
      v1Part('p7', 'm7', { type: 'text', text: 'Undone reply' }),
    ];
    const chat = parseOpenCodeSessionRows('ses_v1', rows, parts, 1, { revertMessageId: 'm6' });
    assert.ok(chat);
    assert.deepEqual(texts(chat), ['Run the tests and fix what fails', '', 'Partial answer\n\nInterrupted', 'first', 'second', '']);
    assert.deepEqual(chat.settings, { model: 'claude-b', effort: 'max' });

    const reply = chat.messages[1];
    assert.equal(reply.model, 'claude-a');
    assert.equal(reply.effort, 'high');
    const [bashFail, edit, applyPatch, question, todos, declined, interrupted, running] = reply.tools ?? [];
    assert.deepEqual([bashFail.status, bashFail.input, bashFail.output], ['error', 'npm test', 'FAIL a.test.ts\n[exit code 1]']);
    assert.deepEqual([edit.status, edit.input], ['done', editDiff]);
    assert.equal(applyPatch.input, patchDiff);
    assert.equal(question.name, 'question');
    assert.deepEqual(JSON.parse(question.input ?? ''), longQuestion);
    assert.equal(question.output, 'Which database should we use?\n→ Option 2');
    assert.deepEqual([todos.summary, todos.output, todos.input], ['1/3 done', '[x] Write the test\n[~] Fix the bug\n[ ] Ship it', undefined]);
    assert.equal(declined.status, 'error');
    assert.match(declined.output ?? '', /^Declined: The user rejected permission/);
    assert.equal(interrupted.output, 'Interrupted: Tool execution aborted');
    assert.equal(running.status, 'running');

    const abortedReply = chat.messages[2];
    assert.equal(abortedReply.isError, undefined);
    assert.equal(abortedReply.model, 'claude-b');
    assert.equal(abortedReply.effort, undefined);

    const marker = chat.messages[5];
    assert.deepEqual([marker.tools?.[0].name, marker.tools?.[0].summary, marker.tools?.[0].output], [
      'Context',
      'Context compacted',
      'Summary of the work so far',
    ]);
  });

  it('reads 2.x rows: parts by ordinal then inline, tool states, background shells, shell rows, idle, model switches', () => {
    const shellPatch = '--- src/b.ts\n+++ src/b.ts\n@@ -1 +1 @@\n-a\n+b';
    const rows = [
      v2Row('s12', 12, 'system', { text: 'New instructions' }),
      v2Row('s11', 11, 'user', { text: 'After undo' }),
      v2Row('s10', 10, 'compaction', { status: 'completed', reason: 'auto', summary: 'Summary text' }),
      v2Row('s9', 9, 'idle', { outcome: 'failed', error: { type: 'provider.auth', message: 'Invalid API key' } }),
      v2Row('s8', 8, 'user', { text: 'Try again' }),
      v2Row('s7', 7, 'idle', { outcome: 'interrupted' }),
      v2Row('s6', 6, 'assistant', {
        model: { id: 'gpt-9', providerID: 'openai', variant: 'medium' },
        content: [{ type: 'text', text: 'Half' }],
        error: { type: 'aborted', message: 'Step interrupted' },
      }),
      v2Row('s5', 5, 'shell', {
        shellID: 'sh_2',
        command: 'git status',
        status: 'exited',
        exit: 128,
        output: { output: 'fatal: not a git repository', cursor: 0, size: 27, truncated: false },
      }),
      v2Row('s4', 4, 'synthetic', { text: 'Background command finished', metadata: { source: 'shell', shellID: 'sh_1', state: 'completed', exit: 0 } }),
      v2Row('s3', 3, 'assistant', {
        agent: 'build',
        model: { id: 'gpt-9', providerID: 'openai', variant: 'low' },
        content: [{ type: 'text', text: 'Inline after parts' }],
        time: { created: 1797555603000, completed: 1797555603500 },
      }),
      v2Row('s2', 2, 'model-switched', { model: { id: 'gpt-9', providerID: 'openai', variant: 'low' } }),
      v2Row('s1', 1, 'user', { text: 'Build the feature', files: [], agents: [] }),
    ];
    const parts = [
      v2Part('s3', 2, v2Tool('t-make', 'shell', { status: 'completed', input: { command: 'make', description: 'Build' }, content: [{ type: 'text', text: 'boom' }], metadata: { status: 'exited', exit: 2 } })),
      v2Part('s3', 0, { type: 'reasoning', text: 'Plan it' }),
      v2Part('s3', 1, { type: 'text', text: 'Starting' }),
      v2Part('s3', 3, v2Tool('t-dev', 'shell', { status: 'completed', input: { command: 'npm run dev', background: true }, content: [{ type: 'text', text: 'Command moved to the background' }], metadata: { status: 'running', shellID: 'sh_1' } })),
      v2Part('s3', 4, v2Tool('t-edit', 'edit', { status: 'completed', input: { filePath: 'src/b.ts' }, content: [{ type: 'text', text: 'Edited' }], metadata: { files: [{ file: 'src/b.ts', patch: shellPatch, additions: 1, deletions: 1, status: 'modified' }] } })),
      v2Part('s3', 5, v2Tool('t-rm', 'shell', { status: 'error', input: { command: 'rm -rf build' }, error: { type: 'aborted', message: 'The user declined this tool call' } })),
      v2Part('s3', 6, v2Tool('t-read', 'read', { status: 'streaming', input: '{"filePath": "src/c' })),
      v2Part('s3', 7, v2Tool('t-watch', 'shell', { status: 'completed', input: { command: 'npm run watch' }, content: [{ type: 'text', text: 'Command moved to the background' }], metadata: { status: 'running', shellID: 'sh_3' } })),
    ];

    const chat = parseOpenCodeV2SessionRows('ses_v2', rows, parts, 1, { revertMessageId: 's11' });
    assert.ok(chat);
    assert.deepEqual(texts(chat), [
      'Build the feature',
      'Starting\n\nInline after parts',
      '',
      'Half\n\nInterrupted',
      'Try again',
      'Error: Invalid API key',
      '',
    ]);
    assert.deepEqual(chat.settings, { model: 'gpt-9', effort: 'medium' });

    const step = chat.messages[1];
    assert.equal(step.thinking, 'Plan it');
    assert.deepEqual([step.model, step.effort], ['gpt-9', 'low']);
    const [make, dev, edit, rm, read, watch] = step.tools ?? [];
    assert.deepEqual([make.status, make.input, make.output], ['error', 'make', 'boom\n[exit code 2]']);
    assert.equal(dev.status, 'done'); // the synthetic row says its background command finished
    assert.deepEqual([edit.status, edit.input, edit.summary], ['done', shellPatch, 'b.ts']);
    assert.deepEqual([rm.status, rm.output], ['error', 'Declined: The user declined this tool call']);
    assert.equal(read.status, 'running');
    assert.equal(watch.status, 'running');

    const userShell = chat.messages[2];
    assert.deepEqual([userShell.tools?.[0].name, userShell.tools?.[0].status, userShell.isError], ['Shell', 'error', true]);
    assert.equal(userShell.tools?.[0].output, 'fatal: not a git repository\n[exit code 128]');
    assert.equal(chat.messages[3].isError, undefined);
    assert.equal(chat.messages[5].isError, true);
    assert.equal(chat.messages[6].tools?.[0].summary, 'Context compacted (auto)');

    // Once the session is idle, a call still "running" was cut off; a background command still runs.
    const idle = parseOpenCodeV2SessionRows('ses_v2', rows, parts, 1, { revertMessageId: 's11', idle: true });
    const idleTools = idle?.messages[1].tools ?? [];
    assert.deepEqual([idleTools[4].status, idleTools[4].output], ['error', 'Interrupted']);
    assert.equal(idleTools[5].status, 'running');
  });

  it('reads the session herdr names from a live WAL database, or none, and falls back only to root sessions', { skip: !DatabaseSync }, async () => {
    clearTranscriptCaches();
    const root = await makeTmp('herdr-opencode-db-');
    const dbPath = path.join(root, 'opencode.db');
    const writer = new DatabaseSync!(dbPath);
    try {
      const now = Date.now();
      writer.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, slug TEXT NOT NULL,
          directory TEXT NOT NULL, title TEXT, version TEXT NOT NULL, revert TEXT, model TEXT,
          time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, time_busy INTEGER, time_idle INTEGER,
          time_archived INTEGER);
        CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
          seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
          type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
          data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal));
        CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, slug TEXT NOT NULL,
          directory TEXT NOT NULL, title TEXT NOT NULL, version TEXT NOT NULL, revert TEXT, model TEXT,
          time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, time_archived INTEGER);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL,
          time_updated INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL,
          time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
      `);
      const addSession = writer.prepare(
        `INSERT INTO session_v2 (id, project_id, parent_id, slug, directory, version, model, time_created, time_updated, time_busy, time_idle)
         VALUES (?, 'global', ?, 'slug', ?, '2.6.1', ?, ?, ?, ?, ?)`,
      );
      const addMessage = writer.prepare(
        'INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      const addPart = writer.prepare(
        'INSERT INTO session_part (message_id, session_id, ordinal, type, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      const model = JSON.stringify({ id: 'claude-c', providerID: 'anthropic', variant: 'high' });
      // A root session (idle), its subagent child (newer), and another folder's session.
      addSession.run('ses_root', null, CWD, model, now - 9000, now - 1000, now - 5000, now - 4000);
      addSession.run('ses_child', 'ses_root', CWD, model, now - 800, now - 500, null, null);
      addSession.run('ses_other', null, OTHER_CWD, model, now - 700, now - 400, null, null);
      addMessage.run('msg_r1', 'ses_root', 'user', 1, now - 3000, now - 3000, JSON.stringify({ text: 'Root question about caching', time: { created: now - 3000 } }));
      addMessage.run('msg_r2', 'ses_root', 'assistant', 2, now - 2000, now - 2000, JSON.stringify({ agent: 'build', content: [], time: { created: now - 2000 } }));
      addPart.run('msg_r2', 'ses_root', 0, 'text', now - 2000, now - 2000, JSON.stringify({ type: 'text', text: 'Root answer about caching' }));
      addPart.run('msg_r2', 'ses_root', 1, 'tool', now - 2000, now - 2000, JSON.stringify(v2Tool('t-read', 'read', { status: 'running', input: { filePath: 'src/cache.ts' }, metadata: {} })));
      addMessage.run('msg_c1', 'ses_child', 'user', 1, now - 600, now - 600, JSON.stringify({ text: 'Child task', time: { created: now - 600 } }));

      const pane = (value?: string) => ({
        pane_id: 'w2:p1',
        agent: 'opencode',
        cwd: CWD,
        ...(value ? { agent_session: { agent: 'opencode', kind: 'id', value } } : {}),
      });
      const opts = { opencodeDbPath: dbPath };

      const rootChat = await readPaneTranscript(pane('ses_root'), opts);
      assert.equal(rootChat?.sessionId, 'ses_root');
      assert.deepEqual(texts(rootChat), ['Root question about caching', 'Root answer about caching']);
      // The session is idle, so the read still marked running was cut off.
      assert.equal(rootChat?.messages[1].tools?.[0].status, 'error');
      // No message names a model: the session's own is in effect.
      assert.deepEqual(rootChat?.settings, { model: 'claude-c', effort: 'high' });

      // The home screen (after /new) shows no chat although herdr still has the old id.
      assert.equal(await readPaneTranscript(pane('ses_root'), { ...opts, visibleText: OPENCODE_HOME }), null);
      // An id with no rows yet (no prompt sent) is a new session: never another session of the folder.
      assert.equal(await readPaneTranscript(pane('ses_brand_new'), opts), null);

      // A blank screen: the reported session still reads; without an id nothing is guessed.
      assert.equal((await readPaneTranscript(pane('ses_root'), { ...opts, visibleText: ' \n ' }))?.sessionId, 'ses_root');
      assert.equal(await readPaneTranscript(pane(), { ...opts, visibleText: ' \n ' }), null);

      // Without an id: the folder's newest root session, never the subagent child.
      assert.equal((await readPaneTranscript(pane(), opts))?.sessionId, 'ses_root');
      const unrelated = 'some unrelated words shown on the screen right now';
      assert.equal(await readPaneTranscript(pane(), { ...opts, visibleText: unrelated, sharedCwd: true }), null);
      const matched = await readPaneTranscript(pane(), {
        ...opts,
        visibleText: 'Root question about caching',
        sharedCwd: true,
      });
      assert.equal(matched?.sessionId, 'ses_root');

      // /undo: the message it went back to and everything after it are hidden.
      writer.prepare('UPDATE session_v2 SET revert = ? WHERE id = ?').run(JSON.stringify({ messageID: 'msg_r2' }), 'ses_root');
      assert.deepEqual(texts(await readPaneTranscript(pane('ses_root'), opts)), ['Root question about caching']);

      // A session in both stores: the newer one is read.
      writer.prepare(
        "INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES ('ses_both', 'global', 'slug', ?, 'Both', '1.19.6', ?, ?)",
      ).run(CWD, now - 9000, now - 9000);
      addSession.run('ses_both', null, CWD, null, now - 9000, now - 100, null, null);
      writer.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)').run(
        'msg_b1',
        'ses_both',
        now - 8000,
        now - 8000,
        JSON.stringify({ role: 'user', model: { providerID: 'anthropic', modelID: 'claude-old' } }),
      );
      writer.prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)').run(
        'prt_b1',
        'msg_b1',
        'ses_both',
        now - 8000,
        now - 8000,
        JSON.stringify({ type: 'text', text: 'Text from the 1.x store' }),
      );
      addMessage.run('msg_b2', 'ses_both', 'user', 1, now - 200, now - 200, JSON.stringify({ text: 'Text from the 2.x store', time: { created: now - 200 } }));
      assert.deepEqual(texts(await readPaneTranscript(pane('ses_both'), opts)), ['Text from the 2.x store']);
      writer.prepare('UPDATE message SET time_updated = ? WHERE id = ?').run(now + 60_000, 'msg_b1');
      const v1Chat = await readPaneTranscript(pane('ses_both'), opts);
      assert.deepEqual(texts(v1Chat), ['Text from the 1.x store']);
      assert.deepEqual(v1Chat?.settings, { model: 'claude-old' });
    } finally {
      writer.close();
      clearTranscriptCaches();
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });

  it('keeps the last chat it read while the database cannot be read', { skip: !DatabaseSync }, async () => {
    clearTranscriptCaches();
    const root = await makeTmp('herdr-opencode-unreadable-');
    const dbPath = path.join(root, 'opencode.db');
    try {
      const writer = new DatabaseSync!(dbPath);
      const now = Date.now();
      writer.exec(`
        CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, slug TEXT NOT NULL,
          directory TEXT NOT NULL, title TEXT, version TEXT NOT NULL, revert TEXT, model TEXT,
          time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, time_busy INTEGER, time_idle INTEGER,
          time_archived INTEGER);
        CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
          seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
          type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
          data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal));
      `);
      const addSession = writer.prepare(
        `INSERT INTO session_v2 (id, project_id, parent_id, slug, directory, version, time_created, time_updated)
         VALUES (?, 'global', NULL, 'slug', ?, '2.6.1', ?, ?)`,
      );
      const addMessage = writer.prepare(
        'INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      for (const [id, text] of [
        ['ses_a', 'Question asked before'],
        ['ses_gone', 'A session deleted later'],
      ]) {
        addSession.run(id, CWD, now - 2000, now - 1000);
        addMessage.run(`msg_${id}`, id, 'user', 1, now - 1500, now - 1500, JSON.stringify({ text, time: { created: now - 1500 } }));
      }

      const pane = (value: string) => ({
        pane_id: 'w3:p1',
        agent: 'opencode',
        cwd: CWD,
        agent_session: { agent: 'opencode', kind: 'id', value },
      });
      const opts = { opencodeDbPath: dbPath };
      assert.deepEqual(texts(await readPaneTranscript(pane('ses_a'), opts)), ['Question asked before']);
      assert.deepEqual(texts(await readPaneTranscript(pane('ses_gone'), opts)), ['A session deleted later']);

      // A session read fine but gone from the database is not kept on screen.
      writer.prepare('DELETE FROM session_v2 WHERE id = ?').run('ses_gone');
      writer.close();
      assert.equal(await readPaneTranscript(pane('ses_gone'), opts), null);

      // The file changes and can't be read (locked, mid-recovery, …): the chat stays as last read.
      await fs.promises.writeFile(dbPath, 'not a database: these bytes cannot be read as one');
      assert.deepEqual(texts(await readPaneTranscript(pane('ses_a'), opts)), ['Question asked before']);
      // A session never read before is not guessed.
      assert.equal(await readPaneTranscript(pane('ses_b'), opts), null);
    } finally {
      clearTranscriptCaches();
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });

  it('finds the database under XDG_DATA_HOME, in another release channel\'s file, or at OPENCODE_DB', { skip: !DatabaseSync }, async () => {
    clearTranscriptCaches();
    const root = await makeTmp('herdr-opencode-paths-');
    try {
      const dataDir = path.join(root, 'xdg', 'opencode');
      await fs.promises.mkdir(dataDir, { recursive: true });
      const makeDb = (file: string, sessionId: string, text: string) => {
        const db = new DatabaseSync!(path.join(dataDir, file));
        db.exec(`
          CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT NOT NULL, time_updated INTEGER NOT NULL, time_archived INTEGER);
          CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
          CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
        `);
        db.prepare('INSERT INTO session VALUES (?, ?, ?, NULL)').run(sessionId, CWD, Date.now());
        db.prepare('INSERT INTO message VALUES (?, ?, 1, 1, ?)').run(`${sessionId}_m`, sessionId, JSON.stringify({ role: 'user' }));
        db.prepare('INSERT INTO part VALUES (?, ?, ?, 1, 1, ?)').run(`${sessionId}_p`, `${sessionId}_m`, sessionId, JSON.stringify({ type: 'text', text }));
        db.close();
      };
      makeDb('opencode.db', 'ses_main', 'From the main database');
      makeDb('opencode-preview.db', 'ses_chan', 'From the preview channel');
      makeDb('custom.db', 'ses_custom', 'From OPENCODE_DB');
      const pane = (value: string) => ({ pane_id: 'w2:p1', agent: 'opencode', cwd: CWD, agent_session: { kind: 'id', value } });

      await withEnv({ XDG_DATA_HOME: path.join(root, 'xdg'), OPENCODE_DB: undefined }, async () => {
        assert.deepEqual(texts(await readPaneTranscript(pane('ses_main'))), ['From the main database']);
        assert.deepEqual(texts(await readPaneTranscript(pane('ses_chan'))), ['From the preview channel']);
      });
      clearTranscriptCaches();
      await withEnv({ XDG_DATA_HOME: path.join(root, 'xdg'), OPENCODE_DB: 'custom.db' }, async () => {
        assert.deepEqual(texts(await readPaneTranscript(pane('ses_custom'))), ['From OPENCODE_DB']);
        assert.equal(await readPaneTranscript(pane('ses_main')), null);
      });
    } finally {
      clearTranscriptCaches();
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });
});
