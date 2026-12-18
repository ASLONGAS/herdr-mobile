import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadOrCreateAccessToken, needsAccessToken } from './access-token.js';
import { prepareHerdrForCli } from './herdr-installer.js';
import { isLoopbackHostname, parseHostList } from './request-guard.js';
import { createAppServer } from './server.js';
import {
  prepareDevtunnelForCli,
  renderTerminalQr,
  type TunnelReconnectingEvent,
} from './tunnel-manager.js';
import type { TunnelStatus } from './types.js';

interface CliArgs {
  port: number;
  host: string;
  socketPath?: string;
  session?: string;
  token?: string;
  allowedHosts: string[];
  tunnel: boolean;
  tunnelId?: string;
  publicTunnel: boolean;
  version: boolean;
  help: boolean;
}

function getPackageVersion(): string {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(dir, '../../package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    if (typeof pkg.version === 'string' && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch {
    // Fallback to default version
  }
  return '0.1.0';
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    port: Number.parseInt(process.env.PORT ?? '7681', 10) || 7681,
    host: process.env.HOST ?? '127.0.0.1',
    socketPath: process.env.HERDR_SOCKET_PATH,
    session: process.env.HERDR_SESSION,
    token: process.env.HERDR_WEB_TOKEN,
    allowedHosts: parseHostList(process.env.HERDR_WEB_ALLOWED_HOSTS),
    tunnel: false,
    tunnelId: process.env.HERDR_TUNNEL_ID,
    publicTunnel: false,
    version: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--help' || raw === '-h') {
      args.help = true;
      continue;
    }
    if (raw === '--version' || raw === '-v') {
      args.version = true;
      continue;
    }
    if (raw === '--tunnel') {
      args.tunnel = true;
      continue;
    }
    if (raw === '--public') {
      args.publicTunnel = true;
      continue;
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx !== -1 ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx !== -1 ? raw.slice(eqIdx + 1) : undefined;
    const nextVal = () => {
      if (inlineVal !== undefined) return inlineVal;
      const val = argv[i + 1];
      if (val !== undefined && !val.startsWith('-')) {
        i += 1;
        return val;
      }
      return '';
    };

    switch (flag) {
      case '--port':
      case '-p': {
        const parsed = Number.parseInt(nextVal(), 10);
        if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 65535) {
          args.port = parsed;
        }
        break;
      }
      case '--host': {
        const v = nextVal();
        if (v) args.host = v;
        break;
      }
      case '--socket': {
        const v = nextVal();
        if (v) args.socketPath = v;
        break;
      }
      case '--session': {
        const v = nextVal();
        if (v) args.session = v;
        break;
      }
      case '--token': {
        const v = nextVal();
        if (v) args.token = v;
        break;
      }
      case '--allow-host': {
        args.allowedHosts.push(...parseHostList(nextVal()));
        break;
      }
      case '--tunnel-id': {
        const v = nextVal();
        if (v) args.tunnelId = v;
        break;
      }
      default:
        break;
    }
  }

  return args;
}

function getLanUrls(port: number): string[] {
  const urls: string[] = [];
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal) {
        urls.push(`http://${info.address}:${port}`);
      }
    }
  }
  return urls;
}

function printHelp(): void {
  console.log(`herdr-mobile server

Usage:
  herdr-mobile [options]

Options:
  --port, -p <port>     HTTP/WS listen port (default: 7681, env: PORT)
  --host <host>         Bind host (default: 127.0.0.1, env: HOST)
  --socket <path>       Herdr socket/pipe path (env: HERDR_SOCKET_PATH)
  --session <name>      Herdr session name (env: HERDR_SESSION)
  --token <secret>      Bearer/cookie access token (env: HERDR_WEB_TOKEN). Required with
                        --public or a non-loopback --host: one is then created and saved
                        in ~/.herdr-web/token if you don't pass your own
  --allow-host <host>   Also accept browsers using this host name, e.g. behind your own
                        reverse proxy; comma-separated (env: HERDR_WEB_ALLOWED_HOSTS)
  --tunnel              Start persistent Microsoft Dev Tunnel (same URL across restarts)
  --tunnel-id <id>      Reuse a specific Dev Tunnel ID (env: HERDR_TUNNEL_ID)
  --public              Pass --allow-anonymous to devtunnel (use with --tunnel)
  --version, -v         Show version number
  --help, -h            Show this help message
`);
}

async function printTunnelReady(status: TunnelStatus): Promise<void> {
  if (!status.url) return;
  // No ?token= in the link: the app doesn't read it, so it would only end up in histories.
  const targetUrl = status.url;
  console.log(`  Tunnel:  ${status.url}`);
  if (status.tunnelId) {
    console.log(`  ID:      ${status.tunnelId} (persistent — same URL across restarts)`);
  }
  console.log(`  Mode:    ${status.authMode}`);
  console.log('');
  try {
    const asciiQr = await renderTerminalQr(targetUrl);
    console.log(asciiQr);
  } catch {
    // Ignore QR render errors
  }
}

async function main(): Promise<void> {
  const cli = parseArgs(process.argv.slice(2));
  if (cli.help) {
    printHelp();
    return;
  }
  if (cli.version) {
    console.log(`herdr-mobile ${getPackageVersion()}`);
    return;
  }

  if (!cli.socketPath) {
    await prepareHerdrForCli();
  }

  // Reachable by others (LAN bind, anonymous tunnel, reverse proxy): never run without a token.
  let savedToken: { token: string; created: boolean; path: string } | null = null;
  if (
    !cli.token?.trim() &&
    needsAccessToken({ host: cli.host, publicTunnel: cli.publicTunnel, allowedHosts: cli.allowedHosts })
  ) {
    savedToken = loadOrCreateAccessToken();
    cli.token = savedToken.token;
  }

  const app = createAppServer({
    host: cli.host,
    port: cli.port,
    socketPath: cli.socketPath,
    session: cli.session,
    token: cli.token,
    allowedHosts: cli.allowedHosts,
    tunnelId: cli.tunnelId,
  });

  app.tunnelManager.on('reconnecting', (info: TunnelReconnectingEvent) => {
    const ts = new Date().toISOString();
    const idPart = info.tunnelId ? ` (${info.tunnelId})` : '';
    const detailPart =
      info.delayMs !== undefined
        ? ` — attempt ${info.attempt ?? 1} in ${(info.delayMs / 1000).toFixed(1)}s`
        : '';
    console.warn(`[${ts}] [tunnel] Reconnecting${idPart}: ${info.reason}${detailPart}`);
  });

  const { host, port } = await app.start();
  const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;
  const localUrl = `http://${displayHost}:${port}`;
  // LAN addresses only answer when bound beyond loopback.
  const lanUrls = isLoopbackHostname(host) ? [] : getLanUrls(port);

  console.log('');
  console.log('herdr-mobile server listening');
  console.log(`  Local:   ${localUrl}`);
  if (lanUrls.length > 0) {
    for (const lanUrl of lanUrls) {
      console.log(`  LAN:     ${lanUrl}`);
    }
  }
  if (savedToken?.created) {
    // Shown once; afterwards it stays in the file (logs shouldn't keep repeating it).
    console.log(`  Auth:    token required — ${savedToken.token}`);
    console.log(`           (new, saved to ${savedToken.path})`);
  } else if (savedToken) {
    console.log(`  Auth:    token required — it's in ${savedToken.path}`);
  } else {
    console.log(
      `  Auth:    ${app.authManager.isAuthRequired() ? 'token required' : 'no token (requests from other websites are refused)'}`,
    );
  }
  console.log(`  PTY:     ${app.ptyManager.isAvailable() ? 'available' : 'unavailable'}`);
  if (app.herdrClient.isConnected()) {
    console.log('  Herdr:   connected');
  } else {
    const startCmd = cli.session ? `herdr --session ${cli.session}` : 'herdr';
    console.log(
      `  Herdr:   not running yet — open another terminal and run "${startCmd}" (auto-connects)`,
    );
  }
  console.log('');

  if (cli.tunnel) {
    console.log(
      `Starting devtunnel (${cli.publicTunnel ? 'anonymous / --allow-anonymous' : 'Microsoft/GitHub auth'})...`,
    );
    const cliReady = await prepareDevtunnelForCli(app.tunnelManager);
    if (cliReady) {
      const status = await app.tunnelManager.start(cli.publicTunnel);
      if (status.url) {
        await printTunnelReady(status);
      } else if (status.running) {
        console.log(
          '  Still connecting to Microsoft Dev Tunnels — QR code will appear as soon as ready...',
        );
        let printedLateReady = false;
        const onLateStatus = (nextStatus: TunnelStatus) => {
          if (printedLateReady) return;
          if (nextStatus.url) {
            printedLateReady = true;
            app.tunnelManager.off('status', onLateStatus);
            console.log('');
            void printTunnelReady(nextStatus);
          } else if (nextStatus.authRequired) {
            printedLateReady = true;
            app.tunnelManager.off('status', onLateStatus);
            console.error(`  Tunnel failed: ${nextStatus.error ?? 'Authentication required'}`);
          }
        };
        app.tunnelManager.on('status', onLateStatus);
        const currentStatus = app.tunnelManager.getStatus();
        if (currentStatus.url) {
          onLateStatus(currentStatus);
        }
      } else {
        console.error(`  Tunnel failed: ${status.error ?? 'Unknown error'}`);
      }
    }
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nReceived ${signal}, shutting down herdr-mobile...`);
    try {
      await app.close();
    } finally {
      process.exit(0);
    }
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

main().catch((err) => {
  console.error('Failed to start herdr-mobile server:', err);
  process.exit(1);
});
