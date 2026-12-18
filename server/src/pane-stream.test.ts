import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  createHerdrPaneStreamFactory,
  describePaneStreamEnd,
  type PaneStreamEnd,
  type PaneStreamHandle,
} from './pane-stream.js';

// Speaks herdr's `terminal session control` protocol: JSON lines out, JSON commands in.
const FAKE_HERDR = String.raw`
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const [logDir, ...args] = process.argv.slice(2);
const log = (name, text) => fs.appendFileSync(path.join(logDir, name), text + '\n');
const line = (obj, then) => process.stdout.write(JSON.stringify(obj) + '\n', then);
const frame = (text) =>
  line({ type: 'terminal.frame', seq: 1, encoding: 'ansi', width: 1, height: 1, full: true,
         bytes: Buffer.from(text, 'utf8').toString('base64') });
const closeWith = (reason) => line({ type: 'terminal.closed', reason }, () => process.exit(0));

const pane = args[3];
if (args.slice(0, 3).join(' ') !== 'terminal session control' || pane === 'old-herdr') {
  process.stderr.write("error: unrecognized subcommand 'session'\n", () => process.exit(2));
} else if (pane === 'gone') {
  closeWith('terminal session control failed: terminal target gone not found');
} else if (pane === 'busy-once' && !fs.existsSync(path.join(logDir, 'busy-once'))) {
  fs.writeFileSync(path.join(logDir, 'busy-once'), '1');
  closeWith('terminal attach failed: terminal term_1 has a read in progress; retry');
} else {
  const cols = args[args.indexOf('--cols') + 1];
  const rows = args[args.indexOf('--rows') + 1];
  const leaked = Object.keys(process.env).filter(
    (k) => k.toUpperCase().startsWith('HERDR_') && k.toUpperCase() !== 'HERDR_SOCKET_PATH',
  );
  log('opened.log', pane);
  frame('OPEN ' + pane + ' ' + cols + 'x' + rows + ' takeover=' + args.includes('--takeover') +
        ' sock=' + (process.env.HERDR_SOCKET_PATH ?? '') + ' leaked=' + leaked.join(','));
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (raw) => {
    const msg = JSON.parse(raw);
    if (msg.type === 'terminal.input') frame('IN ' + JSON.stringify(msg.text));
    else if (msg.type === 'terminal.resize') frame('SIZE ' + msg.cols + 'x' + msg.rows);
    else if (msg.type === 'terminal.scroll') frame('SCROLL ' + msg.direction + ' ' + msg.lines);
    else if (msg.type === 'terminal.release') {
      log('released.log', pane);
      closeWith('detached');
    }
  });
  rl.on('close', () => {
    log('eof.log', pane);
    process.exit(0);
  });
}
`;

interface Watched {
  stream: PaneStreamHandle;
  output: () => string;
  ended: Promise<PaneStreamEnd>;
}

function watch(stream: PaneStreamHandle): Watched {
  let output = '';
  stream.onOutput((data) => {
    output += `${data}\n`;
  });
  const ended = new Promise<PaneStreamEnd>((resolve) => stream.onEnd(resolve));
  return { stream, output: () => output, ended };
}

async function waitUntil(check: () => boolean, label: string, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) assert.fail(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

function readLog(dir: string, name: string): string[] {
  const file = path.join(dir, name);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
}

describe('pane stream: one session on the phone through herdr terminal session control', () => {
  let tmpDir = '';
  let fakeHerdr = '';
  const savedEnv = { pane: process.env.HERDR_PANE_ID, socket: process.env.HERDR_SOCKET_PATH };

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-pane-stream-'));
    fakeHerdr = path.join(tmpDir, 'fake-herdr.mjs');
    fs.writeFileSync(fakeHerdr, FAKE_HERDR);
    // As if herdr-mobile itself ran inside a herdr pane.
    process.env.HERDR_PANE_ID = 'w9:p9';
    process.env.HERDR_SOCKET_PATH = 'Z:/wrong/herdr.sock';
  });

  after(() => {
    if (savedEnv.pane === undefined) delete process.env.HERDR_PANE_ID;
    else process.env.HERDR_PANE_ID = savedEnv.pane;
    if (savedEnv.socket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = savedEnv.socket;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const factory = (logDir: string, extra: Partial<Parameters<typeof createHerdrPaneStreamFactory>[0]> = {}) =>
    createHerdrPaneStreamFactory({
      herdrFile: process.execPath,
      herdrPrefixArgs: [fakeHerdr, logDir],
      socketPath: 'X:/herdr-data/herdr.sock',
      retryDelayMs: 20,
      ...extra,
    });

  it('opens the pane at the phone size, then passes keys, size and scrolling through', async () => {
    const logDir = fs.mkdtempSync(path.join(tmpDir, 'run-'));
    const w = watch(factory(logDir)({ paneId: 'w1:p2', cols: 60, rows: 20 }));
    await waitUntil(() => w.output().includes('OPEN w1:p2 60x20'), 'the pane to open');
    assert.match(w.output(), /takeover=true/, 'the newest phone screen takes over an older one');
    assert.match(w.output(), /sock=X:\/herdr-data\/herdr\.sock /, 'reaches the herdr the snapshot came from');
    assert.match(w.output(), /leaked=$/m, "no HERDR_* from herdr-mobile's own pane");

    w.stream.write('ls\r');
    await waitUntil(() => w.output().includes('IN "ls\\r"'), 'typed keys');
    w.stream.resize(70, 22);
    w.stream.resize(70, 22);
    await waitUntil(() => w.output().includes('SIZE 70x22'), 'the new size');
    w.stream.scroll('up', 3);
    await waitUntil(() => w.output().includes('SCROLL up 3'), 'scrolling');
    assert.equal(w.output().split('SIZE 70x22').length - 1, 1, 'the same size is sent once');

    w.stream.close();
    const end = await w.ended;
    assert.equal(end.reason, 'detached');
    assert.deepEqual(readLog(logDir, 'released.log'), ['w1:p2'], 'released, so the computer gets its size back');
    assert.deepEqual(describePaneStreamEnd(end), {});
  });

  it('tries again while herdr is busy reading that pane', async () => {
    const logDir = fs.mkdtempSync(path.join(tmpDir, 'run-'));
    const w = watch(factory(logDir)({ paneId: 'busy-once', cols: 50, rows: 16 }));
    await waitUntil(() => w.output().includes('OPEN busy-once 50x16'), 'the retried pane to open');
    w.stream.close();
    await w.ended;
  });

  it('says so when the session is gone', async () => {
    const logDir = fs.mkdtempSync(path.join(tmpDir, 'run-'));
    const w = watch(factory(logDir)({ paneId: 'gone', cols: 50, rows: 16 }));
    const end = await w.ended;
    assert.equal(end.started, false);
    assert.match(describePaneStreamEnd(end).error ?? '', /session is gone/);
  });

  it('asks to update an herdr that cannot stream one pane', async () => {
    const logDir = fs.mkdtempSync(path.join(tmpDir, 'run-'));
    const w = watch(factory(logDir)({ paneId: 'old-herdr', cols: 50, rows: 16 }));
    const end = await w.ended;
    assert.equal(end.started, false);
    assert.match(end.stderr, /unrecognized subcommand/);
    assert.match(describePaneStreamEnd(end).error ?? '', /Update herdr/);
  });

  it('says so when herdr is not installed', async () => {
    const w = watch(
      createHerdrPaneStreamFactory({ herdrFile: path.join(tmpDir, 'no-such-herdr.exe') })({
        paneId: 'w1:p1',
        cols: 50,
        rows: 16,
      }),
    );
    const end = await w.ended;
    assert.equal(end.started, false);
    assert.match(describePaneStreamEnd(end).error ?? '', /herdr was not found/);
  });

  it('asks for herdr.exe instead of starting a herdr.cmd script', { skip: process.platform !== 'win32' }, async () => {
    const w = watch(
      createHerdrPaneStreamFactory({ herdrFile: path.join(tmpDir, 'herdr.cmd') })({ paneId: 'w1:p1', cols: 50, rows: 16 }),
    );
    const end = await w.ended;
    assert.equal(end.started, false);
    assert.match(describePaneStreamEnd(end).error ?? '', /needs herdr\.exe/);
  });
});

describe('describePaneStreamEnd', () => {
  const base: PaneStreamEnd = { started: true, exitCode: 0, stderr: '' };

  it('stays quiet for a normal release and explains the rest', () => {
    assert.deepEqual(describePaneStreamEnd({ ...base, reason: 'detached' }), {});
    assert.deepEqual(describePaneStreamEnd({ ...base, reason: 'terminal attach taken over' }), {
      note: 'Opened on another screen',
    });
    assert.deepEqual(describePaneStreamEnd(base), { note: 'Session view closed' });
    assert.deepEqual(
      describePaneStreamEnd({ ...base, started: false, reason: 'terminal attach failed: boom' }),
      { error: 'terminal attach failed: boom' },
    );
    assert.deepEqual(describePaneStreamEnd({ ...base, started: false, exitCode: 1, stderr: 'herdr: socket gone' }), {
      error: 'herdr: socket gone',
    });
  });
});
