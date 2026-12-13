/**
 * Server session cookies for the web build. Sign-in itself is Petronous SSO (server/sso.ts, as in the desktop app);
 * after it the browser holds only this signed cookie (HMAC-SHA256, key derived from the server's secret key, so
 * sessions survive restarts), which names the SSO session. The server's own alert-engine page gets a 'worker' token.
 */
import crypto from 'node:crypto';

export type TokenKind = 'tab' | 'worker';
export const COOKIE = 'tm_session';
export const SESSION_TTL = 30 * 24 * 3600_000;

export interface TokenInfo {
  kind: TokenKind;
  /** SSO session id (tabs); for the alert engine, the workspace it runs (`ws:<id>`, none = the admin's). */
  sid?: string;
}

export interface Auth {
  issue(kind: TokenKind, sid?: string, ttlMs?: number): string;
  verify(token: string | undefined): TokenInfo | undefined;
}

export function createAuth(o: { key: Buffer; now?: () => number }): Auth {
  const now = o.now ?? (() => Date.now());
  const sign = (body: string) => crypto.createHmac('sha256', o.key).update(body).digest('base64url');
  return {
    issue(kind, sid, ttlMs = SESSION_TTL) {
      const body = Buffer.from(JSON.stringify({ k: kind, s: sid, e: now() + ttlMs })).toString('base64url');
      return `${body}.${sign(body)}`;
    },
    verify(token) {
      if (!token || token.length > 1024) return undefined;
      const [body, sig] = token.split('.');
      if (!body || !sig) return undefined;
      const want = Buffer.from(sign(body));
      const got = Buffer.from(sig);
      if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return undefined;
      try {
        const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { k: string; s?: string; e: number };
        if (!(p.e > now())) return undefined;
        if (p.k === 'worker') return { kind: 'worker', sid: typeof p.s === 'string' ? p.s : undefined };
        if (p.k === 'tab') return { kind: 'tab', sid: typeof p.s === 'string' ? p.s : undefined };
        return undefined;
      } catch {
        return undefined;
      }
    },
  };
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    try {
      out[k] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      /* malformed */
    }
  }
  return out;
}

export function cookie(name: string, value: string, o: { secure: boolean; maxAgeSec: number; sameSite?: 'Strict' | 'Lax'; path?: string }): string {
  return `${name}=${encodeURIComponent(value)}; Path=${o.path ?? '/'}; HttpOnly; SameSite=${o.sameSite ?? 'Strict'}; Max-Age=${Math.round(o.maxAgeSec)}${o.secure ? '; Secure' : ''}`;
}
