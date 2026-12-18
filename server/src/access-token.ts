import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isLoopbackHostname } from './request-guard.js';

// No look-alikes (l/1, o/0); 32 symbols = 5 bits each, easy to type on a phone.
const TOKEN_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
// A saved token must still be strong: someone who could edit the file must not plant "a".
const SAVED_TOKEN_RE = /^[A-Za-z0-9._~-]{20,256}$/;

export function defaultAccessTokenPath(): string {
  return path.join(os.homedir(), '.herdr-web', 'token');
}

/** 25 random symbols (125 bits) as `xxxxx-xxxxx-xxxxx-xxxxx-xxxxx`. */
export function generateAccessToken(): string {
  const bytes = crypto.randomBytes(25);
  let token = '';
  for (const byte of bytes) token += TOKEN_ALPHABET[byte & 31];
  return token.match(/.{5}/g)!.join('-');
}

/**
 * A token is required whenever someone other than this computer's own browser could connect:
 * a non-loopback bind (LAN), an anonymous tunnel, or a reverse proxy (--allow-host). Loopback
 * plus a private tunnel (account login) is covered by the Origin/Host checks.
 */
export function needsAccessToken(opts: {
  host: string;
  publicTunnel: boolean;
  allowedHosts?: string[];
}): boolean {
  return opts.publicTunnel || !isLoopbackHostname(opts.host) || (opts.allowedHosts?.length ?? 0) > 0;
}

/** Only this user may read the file (Windows ignores the POSIX mode on write). */
export function restrictToCurrentUser(file: string): void {
  try {
    if (process.platform === 'win32') {
      const user = process.env.USERDOMAIN
        ? `${process.env.USERDOMAIN}\\${os.userInfo().username}`
        : os.userInfo().username;
      execFileSync('icacls', [file, '/inheritance:r', '/grant:r', `${user}:F`], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 10_000,
      });
    } else {
      fs.chmodSync(file, 0o600);
    }
  } catch (err) {
    // The token still works, it is just readable by more accounts than this one.
    console.warn(
      `[herdr-mobile] Couldn't limit ${file} to your account: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** Reuses the saved token, or creates one only this user can read. */
export function loadOrCreateAccessToken(file = defaultAccessTokenPath()): {
  token: string;
  created: boolean;
  path: string;
} {
  let saved: string | null = null;
  try {
    saved = fs.readFileSync(file, 'utf8').trim();
  } catch {
    // Not there yet
  }
  if (saved) {
    if (!SAVED_TOKEN_RE.test(saved)) {
      throw new Error(`${file} doesn't hold a usable access token (too short or odd characters). Delete it to get a new one.`);
    }
    restrictToCurrentUser(file);
    return { token: saved, created: false, path: file };
  }
  const token = generateAccessToken();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${token}\n`, { mode: 0o600 });
  restrictToCurrentUser(file);
  return { token, created: true, path: file };
}
