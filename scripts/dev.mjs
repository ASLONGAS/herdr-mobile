import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

const isTty = Boolean(process.stdout.isTTY);
const isWin = process.platform === 'win32';
const extraServerArgs = process.argv.slice(2);

const SERVICES = [
  {
    name: 'server',
    color: '\x1b[36m',
    args:
      extraServerArgs.length > 0
        ? ['--workspace', 'server', 'run', 'dev', '--', ...extraServerArgs]
        : ['--workspace', 'server', 'run', 'dev'],
  },
  {
    name: 'web',
    color: '\x1b[35m',
    args: ['--workspace', 'web', 'run', 'dev'],
  },
];

const RESET = '\x1b[0m';
const children = [];
let shuttingDown = false;

function formatPrefix(name, color) {
  return isTty ? `${color}[${name}]${RESET} ` : `[${name}] `;
}

function attachPrefixedStream(stream, dest, prefix) {
  let remainder = '';
  stream.on('data', (chunk) => {
    const text = remainder + chunk.toString('utf8');
    const lines = text.split(/\r?\n/);
    remainder = lines.pop() ?? '';
    for (const line of lines) {
      dest.write(`${prefix}${line}\n`);
    }
  });
  stream.on('end', () => {
    if (remainder.length > 0) {
      dest.write(`${prefix}${remainder}\n`);
      remainder = '';
    }
  });
}

function killChildTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    if (isWin && child.pid) {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    // Ignore errors during shutdown
  }
}

function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    killChildTree(child);
  }
  setTimeout(() => {
    process.exit(exitCode);
  }, 300).unref();
}

for (const svc of SERVICES) {
  const prefix = formatPrefix(svc.name, svc.color);
  const child = spawn('npm', svc.args, {
    cwd: repoRoot,
    shell: isWin,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      FORCE_COLOR: isTty ? '1' : '0',
      // The Vite dev page (port 5173) proxies the API: let the server accept its Origin.
      HERDR_WEB_DEV_ORIGIN_PORTS: '5173',
    },
  });

  children.push(child);

  if (child.stdout) {
    attachPrefixedStream(child.stdout, process.stdout, prefix);
  }
  if (child.stderr) {
    attachPrefixedStream(child.stderr, process.stderr, prefix);
  }

  child.on('error', (err) => {
    process.stderr.write(`${prefix}failed to start: ${err.message}\n`);
    shutdown(1);
  });

  child.on('exit', (code, signal) => {
    if (!shuttingDown) {
      const reason = signal ? `signal ${signal}` : `code ${code ?? 0}`;
      process.stdout.write(`${prefix}exited (${reason})\n`);
      shutdown(typeof code === 'number' ? code : 0);
    }
  });
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
