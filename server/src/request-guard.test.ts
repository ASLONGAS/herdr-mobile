import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  generateAccessToken,
  loadOrCreateAccessToken,
  needsAccessToken,
} from './access-token.js';
import {
  createRequestGuard,
  hostnameFromHostHeader,
  hostnameFromOrigin,
  isLoopbackHostname,
  parseHostList,
  parsePortList,
} from './request-guard.js';
import { tunnelLetsOthersIn } from './tunnel-manager.js';

function req(headers: Record<string, string>, method = 'GET'): IncomingMessage {
  return { headers, method } as unknown as IncomingMessage;
}

const OWN_TUNNEL = 'https://abc123-7681.usw2.devtunnels.ms';
const guard = createRequestGuard({
  extraHosts: ['proxy.example.net'],
  getTunnelHosts: () => [new URL(OWN_TUNNEL).hostname],
  getServerPort: () => 7681,
  devOriginPorts: [5173],
  getLocalNames: () => ['MY-BOX', '192.168.1.20', 'fe80::1%12'],
});

function verdictOf(
  headers: Record<string, string>,
  method: string,
  pathname: string,
  kind: 'http' | 'upgrade' = 'http',
) {
  return guard.check(req(headers, method), kind, pathname);
}

describe('request guard: other websites cannot drive herdr-mobile', () => {
  it('reads host names the way browsers send them', () => {
    assert.equal(hostnameFromHostHeader('127.0.0.1:7681'), '127.0.0.1');
    assert.equal(hostnameFromHostHeader('[::1]:7681'), '::1');
    assert.equal(hostnameFromHostHeader('LocalHost.'), 'localhost');
    assert.equal(hostnameFromHostHeader('evil.example:80/x'), null);
    assert.equal(hostnameFromHostHeader('a b'), null);
    assert.equal(hostnameFromHostHeader('localhost%2eevil.example:7681'), null);
    assert.equal(hostnameFromOrigin('https://Box.Example:8443'), 'box.example');
    assert.equal(hostnameFromOrigin('null'), null);
    assert.equal(hostnameFromOrigin('file:///tmp/poc.html'), null);
    assert.equal(hostnameFromOrigin('ftp://localhost'), null, 'only web pages count, even for a loopback host');
    assert.ok(isLoopbackHostname('127.8.9.10'));
    assert.ok(isLoopbackHostname('::ffff:7f00:1'), 'how browsers write ::ffff:127.0.0.1');
    assert.ok(!isLoopbackHostname('0.0.0.0'));
    assert.deepEqual(parseHostList(' Proxy.Example:443, https://box.example ,,'), ['proxy.example', 'box.example']);
    assert.deepEqual(parsePortList('5173, x, 0, 70000'), [5173]);
  });

  it('refuses a WebSocket from another website (the reported attack)', () => {
    const verdict = verdictOf({ host: '127.0.0.1:7681', origin: 'https://evil.example' }, 'GET', '/ws/pty', 'upgrade');
    assert.equal(!verdict.ok && verdict.status, 403);
    assert.equal(verdictOf({ host: '127.0.0.1:7681', origin: 'null' }, 'GET', '/ws/pty', 'upgrade').ok, false);
  });

  it("refuses other people's devtunnel pages (every *.devtunnels.ms host is the same site)", () => {
    const sibling = { origin: 'https://attacker-8080.usw2.devtunnels.ms', 'sec-fetch-site': 'same-site' };
    assert.equal(verdictOf({ host: 'localhost', ...sibling }, 'GET', '/ws/pty', 'upgrade').ok, false);
    // Even if the relay rewrote the Origin, the browser's Sec-Fetch-Site still says same-site.
    assert.equal(
      verdictOf({ host: 'localhost', origin: 'https://localhost', 'sec-fetch-site': 'same-site' }, 'GET', '/ws/pty', 'upgrade').ok,
      false,
    );
    // A rewritten Origin (https://localhost, port 443) is not this app's own page either.
    assert.equal(verdictOf({ host: 'localhost', origin: 'https://localhost' }, 'GET', '/ws/pty', 'upgrade').ok, false);
  });

  it('refuses other apps on this computer (another port)', () => {
    assert.equal(verdictOf({ host: '127.0.0.1:7681', origin: 'http://localhost:8888' }, 'GET', '/ws/pty', 'upgrade').ok, false);
    assert.equal(verdictOf({ host: '127.0.0.1:7681', origin: 'http://127.0.0.1:5500' }, 'GET', '/api/archived').ok, false);
  });

  it('refuses DNS rebinding (Host is the attacker name)', () => {
    assert.equal(verdictOf({ host: 'rebind.evil.example:7681' }, 'GET', '/api/snapshot').ok, false);
    assert.equal(verdictOf({ host: '0.0.0.0:7681' }, 'GET', '/api/snapshot').ok, false);
    assert.equal(verdictOf({ host: 'localhost%2eevil.example:7681' }, 'GET', '/api/snapshot').ok, false);
  });

  it('refuses form and text/plain posts, and API calls that are not same-origin', () => {
    const textPost = verdictOf({ host: '127.0.0.1:7681', 'content-type': 'text/plain;charset=UTF-8' }, 'POST', '/api/session/create');
    assert.equal(!textPost.ok && textPost.status, 415);
    const noType = verdictOf({ host: '127.0.0.1:7681' }, 'POST', '/api/session/create');
    assert.equal(!noType.ok && noType.status, 415);
    for (const site of ['cross-site', 'same-site', 'cross-site, cross-site']) {
      assert.equal(verdictOf({ host: '127.0.0.1:7681', 'sec-fetch-site': site }, 'GET', '/api/archived').ok, false, site);
    }
    // A cross-origin fetch carries Origin even as a GET.
    assert.equal(verdictOf({ host: '127.0.0.1:7681', origin: 'https://evil.example' }, 'GET', '/api/archived').ok, false);
  });

  it('lets the app itself, its tunnel, the LAN address, proxies and scripts through', () => {
    const json = { 'content-type': 'application/json' };
    const same = { 'sec-fetch-site': 'same-origin' };
    const allowed: Array<[Record<string, string>, string, string, 'http' | 'upgrade']> = [
      // The app in a browser on this computer, by any loopback name.
      [{ host: '127.0.0.1:7681', origin: 'http://127.0.0.1:7681', ...same, ...json }, 'POST', '/api/pane/p1/text', 'http'],
      [{ host: '[::1]:7681', origin: 'http://[::1]:7681', ...same }, 'GET', '/api/snapshot', 'http'],
      [{ host: '[::ffff:7f00:1]:7681' }, 'GET', '/api/snapshot', 'http'],
      // The Vite dev page proxying the API (dev port allowed).
      [{ host: 'localhost:5173', origin: 'http://localhost:5173', ...same }, 'GET', '/ws/herdr', 'upgrade'],
      // Through this server's own tunnel: devtunnel keeps the Origin, rewrites Host to localhost.
      [{ host: 'localhost', origin: OWN_TUNNEL, ...same, ...json }, 'POST', '/api/pane/p1/text', 'http'],
      [{ host: 'localhost', origin: OWN_TUNNEL, ...same }, 'GET', '/ws/pty', 'upgrade'],
      // --host 0.0.0.0 from the phone on the LAN, by address or machine name.
      [{ host: '192.168.1.20:7681', origin: 'http://192.168.1.20:7681', ...json }, 'POST', '/api/auth/login', 'http'],
      [{ host: 'my-box:7681', origin: 'http://my-box:7681' }, 'GET', '/ws/pty', 'upgrade'],
      [{ host: '[fe80::1]:7681' }, 'GET', '/api/snapshot', 'http'],
      // --allow-host for a reverse proxy (any port).
      [{ host: 'proxy.example.net', origin: 'https://proxy.example.net', ...json }, 'POST', '/api/upload', 'http'],
      // curl and scripts: no Origin, JSON.
      [{ host: '127.0.0.1:7681', ...json }, 'POST', '/api/session/create', 'http'],
      [{ host: '127.0.0.1:7681' }, 'GET', '/ws/pty', 'upgrade'],
      // Typing an API URL into the address bar.
      [{ host: '127.0.0.1:7681', 'sec-fetch-site': 'none' }, 'GET', '/api/health', 'http'],
      // Opening the page from a link on another site is fine (navigations aren't API calls).
      [{ host: '127.0.0.1:7681', 'sec-fetch-site': 'cross-site' }, 'GET', '/', 'http'],
      [{ host: '127.0.0.1:7681', origin: 'https://evil.example' }, 'GET', '/assets/app.js', 'http'],
    ];
    for (const [headers, method, pathname, kind] of allowed) {
      const verdict = verdictOf(headers, method, pathname, kind);
      assert.equal(verdict.ok, true, `${kind} ${method} ${pathname} ${JSON.stringify(headers)} -> ${JSON.stringify(verdict)}`);
    }
  });
});

describe('access token when herdr-mobile is reachable by others', () => {
  it('is needed for a LAN bind, an anonymous tunnel or a proxy, not for loopback with a private tunnel', () => {
    assert.equal(needsAccessToken({ host: '127.0.0.1', publicTunnel: false }), false);
    assert.equal(needsAccessToken({ host: 'localhost', publicTunnel: false, allowedHosts: [] }), false);
    assert.equal(needsAccessToken({ host: '0.0.0.0', publicTunnel: false }), true);
    assert.equal(needsAccessToken({ host: '192.168.1.20', publicTunnel: false }), true);
    assert.equal(needsAccessToken({ host: '127.0.0.1', publicTunnel: true }), true);
    assert.equal(needsAccessToken({ host: '127.0.0.1', publicTunnel: false, allowedHosts: ['proxy.example.net'] }), true);
  });

  it('is created once, typeable on a phone, reused, and refused when weak', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-token-'));
    try {
      const file = path.join(dir, 'nested', 'token');
      const first = loadOrCreateAccessToken(file);
      assert.equal(first.created, true);
      assert.match(first.token, /^[a-km-np-z2-9]{5}(?:-[a-km-np-z2-9]{5}){4}$/);
      const again = loadOrCreateAccessToken(file);
      assert.deepEqual([again.created, again.token], [false, first.token]);
      assert.notEqual(generateAccessToken(), generateAccessToken());

      const weak = path.join(dir, 'weak-token');
      fs.writeFileSync(weak, 'a\n');
      assert.throws(() => loadOrCreateAccessToken(weak), /doesn't hold a usable access token/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads a tunnel's access list: only an empty (or deny-only) list is private", () => {
    assert.equal(tunnelLetsOthersIn({ tunnel: { accessControl: [] } }), false);
    assert.equal(tunnelLetsOthersIn({ tunnel: { accessControl: [{ type: 'Anonymous', scopes: ['connect'] }] } }), true);
    assert.equal(tunnelLetsOthersIn({ accessControl: { entries: [{ type: 'Tenant', isDeny: false }] } }), true);
    assert.equal(tunnelLetsOthersIn({ tunnel: { accessControl: [{ type: 'Anonymous', isDeny: true }] } }), false);
    assert.equal(tunnelLetsOthersIn(null), false);
  });
});
