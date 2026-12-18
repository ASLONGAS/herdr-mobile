import {
  TunnelManager,
  forgetTunnelUrl,
  prepareDevtunnelForCli,
  rememberTunnelUrl,
  renderTerminalQr,
} from '../server/dist/tunnel-manager.js';

const args = process.argv.slice(2);
const portIdx = args.findIndex((a) => a === '--port' || a === '-p');
const port =
  (portIdx !== -1 && Number.parseInt(args[portIdx + 1] ?? '', 10)) ||
  Number.parseInt(process.env.PORT ?? '7681', 10) ||
  7681;
if (args.includes('--public')) {
  // This tunnel outlives server restarts, so it can't make sure the server keeps a token.
  console.error('npm run tunnel only hosts private tunnels. For a public one, run: herdr-mobile --tunnel --public');
  process.exit(1);
}
const anonymous = false;
const idIdx = args.indexOf('--tunnel-id');
const tunnelId = idIdx !== -1 ? args[idIdx + 1] : process.env.HERDR_TUNNEL_ID;

// Treat the server as tokenless: then only a tunnel nobody else may use gets hosted.
const manager = new TunnelManager({
  port,
  tunnelId,
  persistent: true,
  hasAccessToken: () => false,
});

console.log(`Starting persistent devtunnel for port ${port} (${anonymous ? 'public' : 'private auth'})...`);
const cliReady = await prepareDevtunnelForCli(manager);
if (!cliReady) {
  process.exit(1);
}
const status = await manager.start(anonymous);

if (!status.url) {
  console.error(`Failed to start tunnel: ${status.error ?? 'Unknown error'}`);
  process.exit(1);
}
// The server on this port accepts pages that come through this tunnel.
rememberTunnelUrl(port, status.url);

console.log('');
console.log(`  Persistent URL: ${status.url}`);
if (status.tunnelId) {
  console.log(`  Tunnel ID:      ${status.tunnelId} (saved in ~/.herdr-web/tunnel.json)`);
}
console.log('  Tip: Keep this running while you rebuild/restart `npm start` — your phone URL stays alive!');
console.log('');
try {
  console.log(await renderTerminalQr(status.url));
} catch {
  // Ignore QR render errors
}

const shutdown = async () => {
  forgetTunnelUrl(port);
  await manager.stop();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
