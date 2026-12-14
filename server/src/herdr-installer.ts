import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';

export type HerdrBinarySource = 'env' | 'path' | 'known-dir';

export interface HerdrResolution {
  binPath: string;
  source: HerdrBinarySource;
}

export interface HerdrTuiInstallSpec {
  scriptUrl: string;
  displayCommand: string;
  spawnCommand: string;
  spawnArgs: string[];
  platformLabel: string;
}

export interface ResolveHerdrOptions {
  explicitBin?: string;
  pathEnv?: string;
  homeDir?: string;
  localAppData?: string;
  platform?: NodeJS.Platform;
}

export interface PrepareHerdrCliOptions extends ResolveHerdrOptions {
  isTty?: boolean;
  promptFn?: (question: string) => Promise<string>;
  runInstallerFn?: (spec: HerdrTuiInstallSpec) => Promise<number | null>;
  logFn?: (line: string) => void;
}

export interface PrepareHerdrCliResult {
  installed: boolean;
  justInstalled: boolean;
  binPath: string | null;
}

/**
 * Returns the official Herdr TUI (standalone CLI) install command — NOT the Desktop GUI app.
 * Source: https://herdr.dev/tui/
 */
export function getHerdrTuiInstallSpec(
  platform: NodeJS.Platform = process.platform,
): HerdrTuiInstallSpec | null {
  if (platform === 'win32') {
    const cmd = 'irm https://herdr.dev/install.ps1 | iex';
    return {
      scriptUrl: 'https://herdr.dev/install.ps1',
      displayCommand: cmd,
      spawnCommand: 'powershell',
      spawnArgs: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', cmd],
      platformLabel: 'Windows',
    };
  }

  if (platform === 'darwin' || platform === 'linux') {
    const cmd = 'curl -fsSL https://herdr.dev/install.sh | sh';
    return {
      scriptUrl: 'https://herdr.dev/install.sh',
      displayCommand: cmd,
      spawnCommand: 'sh',
      spawnArgs: ['-c', cmd],
      platformLabel: platform === 'darwin' ? 'macOS' : 'Linux',
    };
  }

  return null;
}

function isUsableHerdrBinary(filePath: string, platform: NodeJS.Platform): boolean {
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

function findHerdrInPath(pathEnv: string, platform: NodeJS.Platform): string | null {
  if (!pathEnv) return null;
  const sep = platform === 'win32' ? ';' : ':';
  const names =
    platform === 'win32' ? ['herdr.exe', 'herdr.cmd', 'herdr.bat', 'herdr'] : ['herdr'];

  for (const rawDir of pathEnv.split(sep)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isUsableHerdrBinary(candidate, platform)) {
        return candidate;
      }
    }
  }
  return null;
}

function getKnownHerdrTuiCandidates(
  homeDir: string,
  platform: NodeJS.Platform,
  localAppData?: string,
): string[] {
  if (platform === 'win32') {
    const list = [
      path.join(homeDir, '.herdr', 'packages', 'standalone', 'current', 'herdr.exe'),
      path.join(homeDir, '.herdr', 'packages', 'standalone', 'current', 'herdr'),
      path.join(homeDir, '.local', 'bin', 'herdr.exe'),
    ];
    const appData = localAppData ?? process.env.LOCALAPPDATA;
    if (appData) {
      list.push(path.join(appData, 'herdr', 'herdr.exe'));
    }
    return list;
  }

  return [
    path.join(homeDir, '.local', 'bin', 'herdr'),
    path.join(homeDir, '.herdr', 'packages', 'standalone', 'current', 'herdr'),
    '/opt/homebrew/bin/herdr',
    '/usr/local/bin/herdr',
  ];
}

/**
 * Checks whether the Herdr TUI binary is already installed:
 *   1. explicitBin / HERDR_BIN
 *   2. system PATH
 *   3. known Herdr TUI install directories (~/.herdr/packages/standalone/current, ~/.local/bin, etc.)
 */
export function resolveExistingHerdr(options: ResolveHerdrOptions = {}): HerdrResolution | null {
  const platform = options.platform ?? process.platform;
  const explicit = (options.explicitBin ?? process.env.HERDR_BIN ?? '').trim();
  if (explicit && isUsableHerdrBinary(explicit, platform)) {
    return { binPath: explicit, source: 'env' };
  }

  const pathEnv = options.pathEnv !== undefined ? options.pathEnv : (process.env.PATH ?? '');
  const inPath = findHerdrInPath(pathEnv, platform);
  if (inPath) {
    return { binPath: inPath, source: 'path' };
  }

  const homeDir = options.homeDir ?? os.homedir();
  for (const candidate of getKnownHerdrTuiCandidates(homeDir, platform, options.localAppData)) {
    if (isUsableHerdrBinary(candidate, platform)) {
      return { binPath: candidate, source: 'known-dir' };
    }
  }

  return null;
}

/**
 * Ensures the directory containing `binPath` is present in `process.env.PATH`
 * for the current Node process so PTY / machine subcommands find `herdr` immediately.
 */
export function ensureDirOnProcessPath(binPath: string): void {
  const dir = path.dirname(binPath);
  const sep = process.platform === 'win32' ? ';' : ':';
  const current = process.env.PATH ?? '';
  const normalizedTarget = process.platform === 'win32' ? dir.toLowerCase() : dir;
  const exists = current.split(sep).some((entry) => {
    const clean = entry.trim().replace(/^"(.*)"$/, '$1');
    return (process.platform === 'win32' ? clean.toLowerCase() : clean) === normalizedTarget;
  });
  if (!exists) {
    process.env.PATH = current ? `${dir}${sep}${current}` : dir;
  }
}

async function defaultPrompt(question: string): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

async function defaultRunInstaller(spec: HerdrTuiInstallSpec): Promise<number | null> {
  return new Promise<number | null>((resolve) => {
    const child = spawn(spec.spawnCommand, spec.spawnArgs, {
      stdio: 'inherit',
    });
    child.on('error', () => resolve(1));
    child.on('exit', (code) => resolve(code));
  });
}

/**
 * Checks for Herdr TUI on CLI startup. If missing:
 *  - In an interactive TTY: prompts `[Y/n]` and runs the official Herdr TUI installer.
 *  - In a non-TTY session: prints the official Herdr TUI install command without blocking.
 */
export async function prepareHerdrForCli(
  options: PrepareHerdrCliOptions = {},
): Promise<PrepareHerdrCliResult> {
  const log = options.logFn ?? ((line: string) => console.log(line));
  const platform = options.platform ?? process.platform;

  const existing = resolveExistingHerdr(options);
  if (existing) {
    if (options.pathEnv === undefined) {
      ensureDirOnProcessPath(existing.binPath);
    }
    return { installed: true, justInstalled: false, binPath: existing.binPath };
  }

  const spec = getHerdrTuiInstallSpec(platform);
  if (!spec) {
    log('Herdr TUI was not found. Visit https://herdr.dev/tui/ to install it.');
    return { installed: false, justInstalled: false, binPath: null };
  }

  const isTty = options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!isTty) {
    log('');
    log('Herdr (TUI) was not found on this machine.');
    log(`  Install Herdr TUI (${spec.platformLabel}): ${spec.displayCommand}`);
    log('  Docs: https://herdr.dev/tui/');
    return { installed: false, justInstalled: false, binPath: null };
  }

  log('');
  log('Herdr (TUI) was not found on this machine.');
  log('herdr-mobile connects to Herdr TUI (https://herdr.dev/tui/) to manage your local coding agents.');
  log(`  Official TUI installer: ${spec.displayCommand}`);
  log('');

  const promptFn = options.promptFn ?? defaultPrompt;
  let answer = '';
  try {
    answer = (await promptFn('Install Herdr TUI now? [Y/n]: ')).trim();
  } catch {
    return { installed: false, justInstalled: false, binPath: null };
  }

  if (answer !== '' && !/^y(es)?$/i.test(answer)) {
    log(`Skipped Herdr TUI install. You can install it anytime with: ${spec.displayCommand}`);
    return { installed: false, justInstalled: false, binPath: null };
  }

  log('');
  log(`Installing Herdr TUI (${spec.platformLabel})...`);
  const runInstaller = options.runInstallerFn ?? defaultRunInstaller;
  const exitCode = await runInstaller(spec);

  if (exitCode !== 0) {
    log(`Herdr TUI installer exited with code ${exitCode ?? 'unknown'}.`);
    log(`You can run it manually: ${spec.displayCommand}`);
    return { installed: false, justInstalled: false, binPath: null };
  }

  const installed = resolveExistingHerdr(options);
  if (installed && options.pathEnv === undefined) {
    ensureDirOnProcessPath(installed.binPath);
  }

  log('');
  log('Herdr TUI installed successfully!');
  log('  Tip: Run `herdr` in another terminal to start your workspace — herdr-mobile will auto-connect.');
  return {
    installed: Boolean(installed),
    justInstalled: true,
    binPath: installed?.binPath ?? null,
  };
}
