import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// eslint-disable-next-line no-control-regex
const ANSI_REGEX = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

export type DevtunnelBinarySource = 'env' | 'path' | 'managed';

export interface DevtunnelDownloadSpec {
  url: string;
  fallbackUrl: string;
  archive: 'none' | 'zip';
  binaryName: string;
  platformLabel: string;
}

export interface DevtunnelResolution {
  binPath: string;
  source: DevtunnelBinarySource;
  installed: boolean;
}

export interface DevtunnelInstallProgress {
  phase: 'downloading' | 'extracting' | 'verifying' | 'ready';
  downloadedBytes?: number;
  totalBytes?: number | null;
  percent?: number | null;
  message: string;
  binPath?: string;
}

export interface DevtunnelAuthStatus {
  /** true = signed in, false = explicitly not signed in, null = unable to determine */
  loggedIn: boolean | null;
  provider?: string;
  username?: string;
  rawStatus?: string;
}

export interface ResolveDevtunnelOptions {
  explicitBin?: string;
  binDir?: string;
  pathEnv?: string;
  platform?: NodeJS.Platform;
  arch?: string;
}

export interface EnsureDevtunnelOptions extends ResolveDevtunnelOptions {
  onProgress?: (event: DevtunnelInstallProgress) => void;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  minBytes?: number;
}

const DEFAULT_MIN_BINARY_BYTES = 1024 * 1024; // 1 MB — rejects accidental HTML 404 pages
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 120_000;

const inFlightInstalls = new Map<string, Promise<DevtunnelResolution>>();

export function getDefaultDevtunnelBinDir(): string {
  return path.join(os.homedir(), '.herdr-web', 'bin');
}

export function getDevtunnelBinaryName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'devtunnel.exe' : 'devtunnel';
}

/**
 * Returns the official Microsoft Dev Tunnels CLI download URLs for the given platform/arch.
 * On Windows ARM64, Microsoft does not publish a native arm64 blob; win-x64 runs via Windows x64 emulation.
 */
export function getDevtunnelDownloadSpec(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): DevtunnelDownloadSpec | null {
  if (platform === 'win32') {
    if (arch === 'x64' || arch === 'arm64') {
      return {
        url: 'https://aka.ms/TunnelsCliDownload/win-x64',
        fallbackUrl: 'https://tunnelsassetsprod.blob.core.windows.net/cli/devtunnel.exe',
        archive: 'none',
        binaryName: 'devtunnel.exe',
        platformLabel: arch === 'arm64' ? 'Windows (x64 emulation)' : 'Windows x64',
      };
    }
    return null;
  }

  if (platform === 'darwin') {
    if (arch === 'arm64') {
      return {
        url: 'https://aka.ms/TunnelsCliDownload/osx-arm64-zip',
        fallbackUrl: 'https://tunnelsassetsprod.blob.core.windows.net/cli/osx-arm64-devtunnel-zip',
        archive: 'zip',
        binaryName: 'devtunnel',
        platformLabel: 'macOS Apple Silicon',
      };
    }
    if (arch === 'x64') {
      return {
        url: 'https://aka.ms/TunnelsCliDownload/osx-x64-zip',
        fallbackUrl: 'https://tunnelsassetsprod.blob.core.windows.net/cli/osx-x64-devtunnel-zip',
        archive: 'zip',
        binaryName: 'devtunnel',
        platformLabel: 'macOS Intel',
      };
    }
    return null;
  }

  if (platform === 'linux') {
    if (arch === 'x64') {
      return {
        url: 'https://aka.ms/TunnelsCliDownload/linux-x64',
        fallbackUrl: 'https://tunnelsassetsprod.blob.core.windows.net/cli/linux-x64-devtunnel',
        archive: 'none',
        binaryName: 'devtunnel',
        platformLabel: 'Linux x64',
      };
    }
    if (arch === 'arm64') {
      return {
        url: 'https://aka.ms/TunnelsCliDownload/linux-arm64',
        fallbackUrl: 'https://tunnelsassetsprod.blob.core.windows.net/cli/linux-arm64-devtunnel',
        archive: 'none',
        binaryName: 'devtunnel',
        platformLabel: 'Linux arm64',
      };
    }
    return null;
  }

  return null;
}

function isUsableBinaryFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return false;
    if (platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function findInPath(
  pathEnv: string,
  platform: NodeJS.Platform,
): string | null {
  if (!pathEnv) return null;
  const sep = platform === 'win32' ? ';' : ':';
  const candidates =
    platform === 'win32'
      ? ['devtunnel.exe', 'devtunnel.cmd', 'devtunnel.bat', 'devtunnel']
      : ['devtunnel'];

  for (const rawDir of pathEnv.split(sep)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    for (const name of candidates) {
      const fullPath = path.join(dir, name);
      if (isUsableBinaryFile(fullPath, platform)) {
        return fullPath;
      }
    }
  }
  return null;
}

/**
 * Checks for an already-available devtunnel binary in priority order:
 *   1. explicitBin / HERDR_DEVTUNNEL_BIN
 *   2. system PATH
 *   3. managed ~/.herdr-web/bin/devtunnel[.exe]
 */
export function resolveExistingDevtunnel(
  options: ResolveDevtunnelOptions = {},
): DevtunnelResolution | null {
  const platform = options.platform ?? process.platform;
  const explicit = (options.explicitBin ?? process.env.HERDR_DEVTUNNEL_BIN ?? '').trim();
  if (explicit && isUsableBinaryFile(explicit, platform)) {
    return { binPath: explicit, source: 'env', installed: false };
  }

  const pathEnv = options.pathEnv !== undefined ? options.pathEnv : (process.env.PATH ?? '');
  const systemBin = findInPath(pathEnv, platform);
  if (systemBin) {
    return { binPath: systemBin, source: 'path', installed: false };
  }

  const binDir = options.binDir ?? getDefaultDevtunnelBinDir();
  const managedPath = path.join(binDir, getDevtunnelBinaryName(platform));
  if (isUsableBinaryFile(managedPath, platform)) {
    return { binPath: managedPath, source: 'managed', installed: false };
  }

  return null;
}

function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function downloadToFile(
  url: string,
  destPath: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  onProgress?: (downloadedBytes: number, totalBytes: number | null) => void,
): Promise<number> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const response = await fetchFn(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': 'herdr-mobile',
      },
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
    }
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.includes('text/html')) {
      throw new Error(`Unexpected HTML response from ${url}`);
    }

    const totalRaw = response.headers.get('content-length');
    const totalBytes = totalRaw && /^\d+$/.test(totalRaw) ? Number.parseInt(totalRaw, 10) : null;

    if (!response.body) {
      const buf = Buffer.from(await response.arrayBuffer());
      fs.writeFileSync(destPath, buf);
      onProgress?.(buf.length, totalBytes ?? buf.length);
      return buf.length;
    }

    const out = fs.createWriteStream(destPath);
    const reader = response.body.getReader();
    let downloadedBytes = 0;
    let lastReportAt = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        downloadedBytes += value.byteLength;
        if (!out.write(value)) {
          await new Promise<void>((resolve, reject) => {
            out.once('drain', resolve);
            out.once('error', reject);
          });
        }

        const now = Date.now();
        if (onProgress && (now - lastReportAt >= 200 || (totalBytes !== null && downloadedBytes >= totalBytes))) {
          lastReportAt = now;
          onProgress(downloadedBytes, totalBytes);
        }
      }

      await new Promise<void>((resolve, reject) => {
        out.end(() => resolve());
        out.once('error', reject);
      });
    } catch (err) {
      out.destroy();
      throw err;
    }

    onProgress?.(downloadedBytes, totalBytes);
    return downloadedBytes;
  } finally {
    clearTimeout(timer);
  }
}

function findFileRecursive(dir: string, filename: string): string | null {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && entry.name === filename) {
      return full;
    }
    if (entry.isDirectory()) {
      const nested = findFileRecursive(full, filename);
      if (nested) return nested;
    }
  }
  return null;
}

async function extractZipBinary(
  zipPath: string,
  extractDir: string,
  binaryName: string,
): Promise<string> {
  fs.mkdirSync(extractDir, { recursive: true });
  let extracted = false;
  let lastError: unknown = null;

  const extractors: Array<[string, string[]]> = [
    ['unzip', ['-o', '-q', zipPath, '-d', extractDir]],
    ['ditto', ['-x', '-k', zipPath, extractDir]],
  ];

  for (const [cmd, args] of extractors) {
    try {
      await execFileAsync(cmd, args, { timeout: 60_000, windowsHide: true });
      extracted = true;
      break;
    } catch (err) {
      lastError = err;
    }
  }

  if (!extracted) {
    throw new Error(
      `Failed to extract devtunnel zip archive: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    );
  }

  const located = findFileRecursive(extractDir, binaryName);
  if (!located) {
    throw new Error(`Extracted archive did not contain "${binaryName}"`);
  }
  return located;
}

function moveFileAtomic(src: string, dest: string): void {
  try {
    fs.renameSync(src, dest);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EEXIST' || code === 'EPERM' || code === 'EACCES') {
      try {
        fs.unlinkSync(dest);
      } catch {
        // Ignore if not present
      }
      fs.renameSync(src, dest);
    } else if (code === 'EXDEV') {
      fs.copyFileSync(src, dest);
      fs.unlinkSync(src);
    } else {
      throw err;
    }
  }
}

async function performInstall(
  spec: DevtunnelDownloadSpec,
  binDir: string,
  platform: NodeJS.Platform,
  options: EnsureDevtunnelOptions,
): Promise<DevtunnelResolution> {
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
  const minBytes = options.minBytes ?? DEFAULT_MIN_BINARY_BYTES;

  fs.mkdirSync(binDir, { recursive: true });
  const targetPath = path.join(binDir, spec.binaryName);
  const stamp = `${process.pid}.${Date.now()}`;
  const tmpDownloadPath = path.join(
    binDir,
    `${spec.binaryName}.${spec.archive === 'zip' ? 'zip' : 'bin'}.tmp.${stamp}`,
  );
  const tmpExtractDir = path.join(binDir, `.extract.${stamp}`);

  const emitProgress = (event: DevtunnelInstallProgress) => {
    try {
      options.onProgress?.(event);
    } catch {
      // Never let progress listener break installation
    }
  };

  try {
    const urls = spec.url === spec.fallbackUrl ? [spec.url] : [spec.url, spec.fallbackUrl];
    let downloadedBytes = 0;
    let downloadErr: unknown = null;

    for (const url of urls) {
      try {
        emitProgress({
          phase: 'downloading',
          downloadedBytes: 0,
          totalBytes: null,
          percent: null,
          message: `Downloading Microsoft Dev Tunnels CLI (${spec.platformLabel})...`,
        });

        downloadedBytes = await downloadToFile(
          url,
          tmpDownloadPath,
          fetchFn,
          timeoutMs,
          (loaded, total) => {
            const percent = total && total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : null;
            const detail =
              total && total > 0
                ? `${formatMegabytes(loaded)} / ${formatMegabytes(total)} (${percent}%)`
                : formatMegabytes(loaded);
            emitProgress({
              phase: 'downloading',
              downloadedBytes: loaded,
              totalBytes: total,
              percent,
              message: `Downloading Microsoft Dev Tunnels CLI... ${detail}`,
            });
          },
        );
        downloadErr = null;
        break;
      } catch (err) {
        downloadErr = err;
        try {
          if (fs.existsSync(tmpDownloadPath)) fs.unlinkSync(tmpDownloadPath);
        } catch {
          // Ignore cleanup errors
        }
      }
    }

    if (downloadErr) {
      throw new Error(
        `Failed to download Microsoft Dev Tunnels CLI: ${downloadErr instanceof Error ? downloadErr.message : String(downloadErr)}`,
      );
    }

    if (downloadedBytes < minBytes) {
      throw new Error(
        `Downloaded devtunnel file is unexpectedly small (${downloadedBytes} bytes). Check your internet connection or install devtunnel manually.`,
      );
    }

    let readyBinaryTempPath = tmpDownloadPath;
    if (spec.archive === 'zip') {
      emitProgress({
        phase: 'extracting',
        message: 'Extracting Microsoft Dev Tunnels CLI...',
      });
      readyBinaryTempPath = await extractZipBinary(tmpDownloadPath, tmpExtractDir, spec.binaryName);
    }

    if (platform !== 'win32') {
      fs.chmodSync(readyBinaryTempPath, 0o755);
    }

    emitProgress({
      phase: 'verifying',
      message: 'Finalizing devtunnel installation...',
    });

    moveFileAtomic(readyBinaryTempPath, targetPath);

    if (platform !== 'win32') {
      fs.chmodSync(targetPath, 0o755);
    }

    emitProgress({
      phase: 'ready',
      binPath: targetPath,
      message: `Installed Microsoft Dev Tunnels CLI to ${targetPath}`,
    });

    return { binPath: targetPath, source: 'managed', installed: true };
  } finally {
    try {
      if (fs.existsSync(tmpDownloadPath)) fs.unlinkSync(tmpDownloadPath);
    } catch {
      // Ignore cleanup errors
    }
    try {
      if (fs.existsSync(tmpExtractDir)) {
        fs.rmSync(tmpExtractDir, { recursive: true, force: true });
      }
    } catch {
      // Ignore cleanup errors
    }
  }
}

/**
 * Ensures a usable `devtunnel` CLI binary is available, automatically downloading
 * Microsoft's official standalone binary into `~/.herdr-web/bin/` if not already installed.
 */
export async function ensureDevtunnelBinary(
  options: EnsureDevtunnelOptions = {},
): Promise<DevtunnelResolution> {
  const existing = resolveExistingDevtunnel(options);
  if (existing) {
    return existing;
  }

  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const spec = getDevtunnelDownloadSpec(platform, arch);
  if (!spec) {
    throw new Error(
      `Automatic devtunnel download is not available for ${platform}/${arch}. Install Microsoft Dev Tunnels CLI manually: https://aka.ms/devtunnels/cli`,
    );
  }

  const binDir = options.binDir ?? getDefaultDevtunnelBinDir();
  const dedupeKey = `${binDir}::${platform}::${arch}`;
  const existingPromise = inFlightInstalls.get(dedupeKey);
  if (existingPromise) {
    return existingPromise;
  }

  const installPromise = performInstall(spec, binDir, platform, options).finally(() => {
    inFlightInstalls.delete(dedupeKey);
  });
  inFlightInstalls.set(dedupeKey, installPromise);
  return installPromise;
}

export function parseDevtunnelAuthOutput(output: string): DevtunnelAuthStatus {
  const clean = output.replace(ANSI_REGEX, '').trim();
  if (!clean) {
    return { loggedIn: null };
  }

  const jsonStart = clean.indexOf('{');
  if (jsonStart !== -1) {
    try {
      const parsed = JSON.parse(clean.slice(jsonStart)) as Record<string, unknown>;
      const rawStatus = typeof parsed.status === 'string' ? parsed.status.trim() : '';
      const provider = typeof parsed.provider === 'string' ? parsed.provider.trim() : undefined;
      const username = typeof parsed.username === 'string' ? parsed.username.trim() : undefined;
      if (/^logged\s*in$/i.test(rawStatus)) {
        return { loggedIn: true, provider, username, rawStatus };
      }
      if (/not\s+logged\s+in|logged\s*out/i.test(rawStatus)) {
        return { loggedIn: false, provider, username, rawStatus };
      }
    } catch {
      // Fall through to plain-text parsing
    }
  }

  if (/not\s+logged\s+in/i.test(clean)) {
    return { loggedIn: false, rawStatus: clean };
  }
  if (/logged\s+in\s+as/i.test(clean)) {
    return { loggedIn: true, rawStatus: clean };
  }
  return { loggedIn: null, rawStatus: clean };
}

export async function checkDevtunnelAuth(binPath: string): Promise<DevtunnelAuthStatus> {
  try {
    const { stdout, stderr } = await execFileAsync(binPath, ['user', 'show', '--json'], {
      timeout: 15_000,
      windowsHide: true,
    });
    const parsed = parseDevtunnelAuthOutput(stdout || stderr || '');
    return parsed;
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const combined = `${e.stdout ?? ''}\n${e.stderr ?? ''}\n${e.message ?? ''}`;
    const parsed = parseDevtunnelAuthOutput(combined);
    if (parsed.loggedIn !== null) {
      return parsed;
    }
    return { loggedIn: null };
  }
}

export function isHeadlessEnvironment(): boolean {
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY || process.env.SSH_CLIENT) {
    return true;
  }
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    return true;
  }
  return false;
}

export function formatDevtunnelLoginCommand(
  binPath: string,
  source: DevtunnelBinarySource,
  provider: 'microsoft' | 'github' = 'microsoft',
): string {
  const exe =
    source === 'path'
      ? 'devtunnel'
      : /\s/.test(binPath)
        ? `"${binPath}"`
        : binPath;
  return provider === 'github' ? `${exe} user login -g` : `${exe} user login`;
}

export function isDevtunnelAuthErrorText(text: string): boolean {
  return /not\s+logged\s+in|login\s+required|devtunnel\s+user\s+login|unauthorized|authentication\s+required/i.test(
    text,
  );
}

/**
 * Interactive one-time DevTunnel sign-in wizard for CLI TTY sessions.
 * Returns true if the user is signed in afterward.
 */
export async function runInteractiveDevtunnelLogin(
  binPath: string,
  source: DevtunnelBinarySource,
): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return false;
  }

  const headless = isHeadlessEnvironment();
  console.log('');
  console.log('DevTunnel sign-in required (one-time setup):');
  console.log('  [1] Microsoft account  (personal or work)');
  console.log('  [2] GitHub account');
  if (!headless) {
    console.log('  [3] Device code login  (Microsoft — open URL on any device)');
    console.log('  [4] Device code login  (GitHub — open URL on any device)');
  }
  console.log('');

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  let choice = '1';
  try {
    const answer = await rl.question(
      headless
        ? 'Choose sign-in method [1-2, default 1] (Ctrl+C to skip): '
        : 'Choose sign-in method [1-4, default 1] (Ctrl+C to skip): ',
    );
    const trimmed = answer.trim();
    if (trimmed) {
      choice = trimmed;
    }
  } catch {
    return false;
  } finally {
    rl.close();
  }

  const loginArgs: string[] = ['user', 'login'];
  if (choice === '2') {
    loginArgs.push('-g');
    if (headless) loginArgs.push('-d');
  } else if (choice === '3') {
    loginArgs.push('-d');
  } else if (choice === '4') {
    loginArgs.push('-g', '-d');
  } else {
    if (headless) loginArgs.push('-d');
  }

  console.log('');
  console.log(`Running: ${source === 'path' ? 'devtunnel' : binPath} ${loginArgs.join(' ')}`);
  console.log('');

  const exitCode = await new Promise<number | null>((resolve) => {
    const child = spawn(binPath, loginArgs, {
      stdio: 'inherit',
    });
    child.on('error', () => resolve(1));
    child.on('exit', (code) => resolve(code));
  });

  if (exitCode !== 0) {
    return false;
  }

  const after = await checkDevtunnelAuth(binPath);
  return after.loggedIn !== false;
}
