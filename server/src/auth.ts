import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

export const AUTH_COOKIE_NAME = 'herdr_web_token';

export function constantTimeTokenEqual(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) {
    // Perform a dummy comparison of equal lengths to avoid leaking timing on mismatch.
    crypto.timingSafeEqual(a, a);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(rawVal);
    } catch {
      result[key] = rawVal;
    }
  }
  return result;
}

export class AuthManager {
  private readonly token: string | null;

  constructor(token?: string | null) {
    const trimmed = token?.trim();
    this.token = trimmed && trimmed.length > 0 ? trimmed : null;
  }

  isAuthRequired(): boolean {
    return this.token !== null;
  }

  verifyToken(candidate: string | null | undefined): boolean {
    if (this.token === null) return true;
    if (!candidate) return false;
    return constantTimeTokenEqual(this.token, candidate);
  }

  extractTokenFromRequest(req: IncomingMessage): string | null {
    // 1. Authorization: Bearer <token>
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string') {
      const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
      if (match && match[1]) {
        return match[1].trim();
      }
    }

    // 2. Query parameter ?token=<token>
    if (req.url) {
      try {
        const parsed = new URL(req.url, 'http://localhost');
        const qToken = parsed.searchParams.get('token');
        if (qToken) {
          return qToken;
        }
      } catch {
        // Ignore malformed URL
      }
    }

    // 3. Cookie: herdr_web_token=<token>
    const cookies = parseCookies(req.headers.cookie);
    if (cookies[AUTH_COOKIE_NAME]) {
      return cookies[AUTH_COOKIE_NAME];
    }

    return null;
  }

  isRequestAuthorized(req: IncomingMessage): boolean {
    if (!this.isAuthRequired()) return true;
    const candidate = this.extractTokenFromRequest(req);
    return this.verifyToken(candidate);
  }

  setAuthCookie(res: ServerResponse, token: string): void {
    const encoded = encodeURIComponent(token);
    res.setHeader(
      'Set-Cookie',
      `${AUTH_COOKIE_NAME}=${encoded}; HttpOnly; SameSite=Lax; Path=/`,
    );
  }
}
