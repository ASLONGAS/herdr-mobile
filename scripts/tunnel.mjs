import {
  TunnelManager,
  prepareDevtunnelForCli,
  renderTerminalQr,
} from '../server/dist/tunnel-manager.js';

const args = process.argv.slice(2);
const portIdx = args.findIndex((a) => a === '--port' || a === '-p');
const port =
  (portIdx !== -1 && Number.parseInt(args[portIdx + 1] ?? '', 10)) ||
  Number.parseInt(process.env.PORT ?? '7681', 10) ||
  7681;
const anonymous = args.includes('--public');
const idIdx = args.indexOf('--tunnel-id');
const tunnelId = idIdx !== -1 ? args[idIdx + 1] : process.env.HERDR_TUNNEL_ID;

const manager = new TunnelManager({ port, tunnelId, persistent: true });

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
  await manager.stop();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
