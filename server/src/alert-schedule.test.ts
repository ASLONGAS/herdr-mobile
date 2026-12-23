import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { alertsPaused, parseSchedule } from './alert-schedule.js';
import { PushManager } from './push-manager.js';

test('quiet hours follow the device zone across midnight, including the start but not the end', () => {
  const quietHours = { start: '22:00', end: '08:00', timeZone: 'America/New_York' };
  const schedule = parseSchedule({ quietHours });
  const paused = (utc: string) => alertsPaused(schedule, 'local', 'pane', Date.parse(utc));
  assert.equal(paused('2026-01-02T02:59Z'), false);
  assert.equal(paused('2026-01-02T03:00Z'), true);
  assert.equal(paused('2026-01-02T12:59Z'), true);
  assert.equal(paused('2026-01-02T13:00Z'), false);
  assert.equal(paused('2026-07-02T02:00Z'), true);
  assert.deepEqual(parseSchedule({ quietHours: { ...quietHours, timeZone: 'invalid' } }), {});
  assert.deepEqual(parseSchedule({ quietHours: { ...quietHours, end: '22:00' } }), {});
});

test('snoozed updates are scoped by device and machine, then delivered only once', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-schedule-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sent: string[] = [];
  const options = {
    configPath: path.join(dir, 'push.json'),
    sender: async ({ endpoint }: { endpoint: string }) => { sent.push(endpoint); },
  };
  const manager = new PushManager(options);
  const first = 'https://example.invalid/first';
  const second = 'https://example.invalid/second';
  const event = { machineId: 'local', machineLabel: 'Local', paneId: 'p', title: 'Session', status: 'blocked' } as const;
  const until = Date.now() + 900000;
  const prefs = { snoozes: [{ machineId: 'local', paneId: 'p', until }] };
  assert.equal(alertsPaused(prefs, 'local', 'p', until), false);
  assert.equal(alertsPaused(prefs, 'remote', 'p'), false);
  for (const endpoint of [first, second]) {
    manager.upsertSubscription({ endpoint, keys: { p256dh: 'test', auth: 'test' } });
  }
  manager.updatePreferences(first, prefs);
  const reloaded = new PushManager(options);
  await reloaded.notifyAgentTransition(event);
  assert.deepEqual(sent, [second]);
  assert.equal(reloaded.hasDeferred('local', 'p'), true);
  reloaded.updatePreferences(first, { snoozes: [] });
  await reloaded.notifyAgentTransition(event, { deferredOnly: true });
  await reloaded.notifyAgentTransition(event, { deferredOnly: true });
  assert.deepEqual(sent, [second, first]);
  assert.equal(reloaded.hasDeferred('local', 'p'), false);
  reloaded.updatePreferences(first, prefs);
  reloaded.rememberSnoozedBlock('local', 'p');
  assert.equal(reloaded.hasDeferred('local', 'p'), true);
  reloaded.clearDeferred('local', 'p');
  reloaded.updatePreferences(first, { snoozes: [] });
  await reloaded.notifyAgentTransition(event, { deferredOnly: true });
  assert.deepEqual(sent, [second, first], 'resolved blocks must not be replayed');
});
