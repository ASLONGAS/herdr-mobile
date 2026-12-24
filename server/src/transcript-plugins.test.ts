import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  clearTranscriptCaches,
  findTranscriptAdapterForPane,
  isFreshPaneScreen,
  isPaneSessionPickerScreen,
  listTranscriptAdapterIds,
  paneNeedsVisibleText,
  readPaneTranscript,
  readRemotePaneTranscript,
  registerCacheReset,
  registerTranscriptAdapter,
  unregisterTranscriptAdapter,
  type ChatTranscript,
  type TranscriptAdapter,
} from './transcript-reader.js';

describe('modular TranscriptAdapter plugin contract', () => {
  it('registers all 6 built-in adapters with declarative capabilities', () => {
    const ids = listTranscriptAdapterIds();
    for (const id of ['claude', 'codex', 'copilot', 'gemini', 'pi', 'opencode']) {
      assert.ok(ids.includes(id), `Expected built-in adapter ${id} to be registered`);
    }

    assert.equal(paneNeedsVisibleText({ pane_id: 'p1', agent: 'claude' }), false);
    assert.equal(paneNeedsVisibleText({ pane_id: 'p2', agent: 'codex' }), true);
    assert.equal(paneNeedsVisibleText({ pane_id: 'p3', agent: 'opencode' }), true);
    assert.equal(paneNeedsVisibleText({ pane_id: 'p4', agent: 'pi' }), true);
    assert.equal(paneNeedsVisibleText({ pane_id: 'p5', agent: 'copilot' }), true);
    assert.equal(
      paneNeedsVisibleText({
        pane_id: 'p6',
        agent: 'copilot',
        agent_session: { agent: 'copilot', kind: 'id', value: 'sess-1' },
      }),
      false,
    );
    // Terminal title fallback when Herdr did not report an agent name
    assert.equal(
      findTranscriptAdapterForPane({ pane_id: 'p7', terminal_title_stripped: '◇ Ready' })?.id,
      'gemini',
    );
    assert.equal(
      findTranscriptAdapterForPane({ pane_id: 'p8', terminal_title_stripped: 'π - demo' })?.id,
      'pi',
    );
    assert.equal(
      findTranscriptAdapterForPane({ pane_id: 'p9', terminal_title_stripped: 'opencode - repo' })?.id,
      'opencode',
    );
  });

  it('dispatches custom plugin hooks (matchTitle, visibleTextMode, fresh/picker, readRemote, cacheReset) without touching core', async () => {
    const fakeTranscript: ChatTranscript = {
      source: 'custom-agent',
      sessionId: 'custom-1',
      messages: [{ id: 'm1', role: 'assistant', text: 'hello from custom plugin' }],
      lastPreview: 'hello from custom plugin',
      updatedAt: 123,
    };

    const pluginCache = new Map<string, string>([['k', 'v']]);
    registerCacheReset(() => pluginCache.clear());

    const customAdapter: TranscriptAdapter = {
      id: 'custom-plugin-test',
      match: (name) => name === 'custom-agent',
      matchTitle: (title) => title.startsWith('CUSTOM:'),
      visibleTextMode: 'without-session',
      isFreshScreen: (text) => text.includes('CUSTOM WELCOME'),
      isSessionPickerScreen: (text) => text.includes('CUSTOM PICKER'),
      read: async () => fakeTranscript,
      readRemote: async (target) => ({ ...fakeTranscript, sessionId: `remote:${target}` }),
    };

    registerTranscriptAdapter(customAdapter);
    try {
      const titledPane = { pane_id: 'p-custom', terminal_title_stripped: 'CUSTOM: work' };
      assert.equal(findTranscriptAdapterForPane(titledPane)?.id, 'custom-plugin-test');
      assert.equal(paneNeedsVisibleText(titledPane), true);
      assert.equal(
        paneNeedsVisibleText({
          ...titledPane,
          agent_session: { agent: 'custom-agent', kind: 'id', value: 's1' },
        }),
        false,
      );
      assert.equal(isFreshPaneScreen(titledPane, 'CUSTOM WELCOME'), true);
      assert.equal(isFreshPaneScreen(titledPane, 'normal output'), false);
      assert.equal(isPaneSessionPickerScreen(titledPane, 'CUSTOM PICKER'), true);

      const local = await readPaneTranscript(titledPane);
      assert.equal(local?.lastPreview, 'hello from custom plugin');

      const remote = await readRemotePaneTranscript('dev-host', titledPane);
      assert.equal(remote?.sessionId, 'remote:dev-host');

      clearTranscriptCaches();
      assert.equal(pluginCache.size, 0);
    } finally {
      unregisterTranscriptAdapter('custom-plugin-test');
    }
  });
});
