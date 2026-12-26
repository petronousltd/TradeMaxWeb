/**
 * Petronous SSO (Keycloak) sign-in for the web build — the desktop app's flow (electron/sso.cjs) with a web redirect:
 * Authorization Code + PKCE S256, state + nonce, the same realm / client / required role, and the desktop module's own
 * token verification (verify / hasRequiredRole / userFrom: JWKS signature, issuer, audience / azp, expiry, asymmetric
 * algorithms only). The callback is `<public URL>/auth/callback` instead of the desktop's 127.0.0.1 loopback, so that
 * URL must be a valid redirect URI of the Keycloak client.
 *
 * Each browser sign-in is a server session: its refresh token is kept encrypted in `<data>/sso-sessions.json`, and is
 * re-verified with Keycloak every 15 min (as the desktop does): a disabled user, ended session or removed role signs
 * that browser out. Tokens never reach the browser (it only gets the server's own session cookie).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { SafeStorageShim } from './electronShim';

export interface SsoUser {
  username: string;
  name?: string;
  /** Only an address Keycloak marks as verified: access lists and workspaces are matched by it. */
  email?: string;
  /** An address the account typed but never confirmed: shown in messages, never matched to grant anything. */
  unverifiedEmail?: string;
  /** The username looks like an e-mail address that this account has not proved to own (see server/workspaces.ts). */
  unprovenName?: boolean;
  roles: string[];
}

/**
 * Anyone can type somebody else's address into their account, so an e-mail counts only when Keycloak's
 * `email_verified` claim says so (or the server is told to trust them all: TRADEMAX_TRUST_UNVERIFIED_EMAIL=on).
 */
export function withVerifiedEmail(u: SsoUser, verified: boolean): SsoUser {
  const { email, unverifiedEmail: _u, unprovenName: _n, ...rest } = u;
  const out: SsoUser = { ...rest };
  if (email && verified) out.email = email;
  else if (email) out.unverifiedEmail = email;
  if (u.username.includes('@') && out.email?.toLowerCase() !== u.username.toLowerCase()) out.unprovenName = true;
  return out;
}

/** What electron/sso.cjs exports (the desktop module, loaded unchanged). */
export interface SsoCore {
  ISSUER: string;
  CLIENT_ID: string;
  REQUIRED_ROLE: string;
  verify(token: string, jwks: unknown[], audience: string | undefined, now?: number): Record<string, unknown>;
  hasRequiredRole(access: unknown): boolean;
  userFrom(identity: unknown, access: unknown): SsoUser;
}

interface Session {
  user: SsoUser;
  /** Saved by a version that checks `email_verified` (older entries: their e-mail is unproven until the next check). */
  emailChecked?: boolean;
  refresh?: string;
  createdAt: number;
  checkedAt: number;
}

export type SsoResult = { ok: true; sid: string; user: SsoUser; next: string } | { ok: false; reason: 'notSignedIn' | 'accessDenied' | 'sessionExpired' | 'unreachable'; detail: string };

export interface WebSsoOpts {
  core: SsoCore;
  safe: SafeStorageShim;
  file: string;
  redirectUri: string;
  clientId?: string;
  clientSecret?: string;
  fetchFn?: typeof fetch;
  now?: () => number;
  recheckMs?: number;
  /** All browser sessions (default 500); the oldest is signed out past it. */
  maxSessions?: number;
  /** Trust e-mails Keycloak has not verified (only for a realm where nobody can choose their own address). */
  trustUnverifiedEmail?: boolean;
  /** Sessions of one user (default 10): their own oldest is signed out, never someone else's. */
  maxSessionsPerUser?: number;
  /** Sign-in starts per client address: burst (default 10), then one per `loginRefillMs` (default 6 s). */
  loginBurst?: number;
  loginRefillMs?: number;
  /**
   * Who may use this workspace beyond the Keycloak role (returns why not, or undefined = allowed). `claim` is true for a
   * fresh interactive sign-in (it may claim an unowned workspace), false for the periodic re-check of a session.
   */
  allowUser?: (user: SsoUser, claim: boolean) => string | undefined;
}

const b64url = (b: Buffer) => b.toString('base64url');
const rand = () => b64url(crypto.randomBytes(32));
class NetworkError extends Error {}

export class WebSso {
  readonly clientId: string;
  readonly recheckMs: number;
  private sessions = new Map<string, Session>();
  private pending = new Map<string, { verifier: string; nonce: string; next: string; at: number }>();
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly revokedCbs = new Set<(sid: string) => void>();
  private checking = new Set<string>();
  private loginBuckets = new Map<string, { tokens: number; at: number }>();

  constructor(private readonly o: WebSsoOpts) {
    this.clientId = o.clientId || o.core.CLIENT_ID;
    this.fetchFn = o.fetchFn ?? fetch;
    this.now = o.now ?? (() => Date.now());
    this.recheckMs = o.recheckMs ?? 15 * 60_000;
    try {
      const raw = JSON.parse(fs.readFileSync(o.file, 'utf8')) as Record<string, Session>;
      for (const [sid, s] of Object.entries(raw)) {
        if (!s || !s.user) continue;
        // Its e-mail was never checked: not used, and the session is verified again at once.
        if (!s.emailChecked) Object.assign(s, { user: withVerifiedEmail(s.user, o.trustUnverifiedEmail === true), emailChecked: true, checkedAt: 0 });
        this.sessions.set(sid, s);
      }
    } catch {
      /* first start */
    }
  }

  private endpoint(p: string): string {
    return `${this.o.core.ISSUER}/protocol/openid-connect/${p}`;
  }

  private save(): void {
    try {
      const tmp = `${this.o.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.sessions)), { mode: 0o600 });
      fs.renameSync(tmp, this.o.file);
    } catch (e) {
      console.error('sso sessions:', e instanceof Error ? e.message : e);
    }
  }

  /**
   * Token bucket per client address for /auth/login (unauthenticated): a flood from one address cannot push other
   * people's pending sign-ins out of the bounded `pending` map. Returns false when this address must wait.
   */
  allowLogin(addr: string): boolean {
    const burst = this.o.loginBurst ?? 10;
    const refill = this.o.loginRefillMs ?? 6_000;
    const t = this.now();
    let b = this.loginBuckets.get(addr);
    if (b) b.tokens = Math.min(burst, b.tokens + (t - b.at) / refill);
    else {
      if (this.loginBuckets.size >= 10_000) for (const [k, x] of this.loginBuckets) if (x.tokens + (t - x.at) / refill >= burst) this.loginBuckets.delete(k);
      if (this.loginBuckets.size >= 10_000) return false;
      b = { tokens: burst, at: t };
      this.loginBuckets.set(addr, b);
    }
    b.at = t;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  /** Starts a sign-in: the Keycloak URL to go to and the state to bind to this browser (cookie). */
  begin(next: string): { url: string; state: string } {
    const t = this.now();
    for (const [k, p] of this.pending) if (t - p.at > 10 * 60_000) this.pending.delete(k);
    while (this.pending.size >= 500) this.pending.delete(this.pending.keys().next().value as string);
    const verifier = rand();
    const state = rand();
    const nonce = rand();
    this.pending.set(state, { verifier, nonce, next, at: t });
    const u = new URL(this.endpoint('auth'));
    const q = { response_type: 'code', client_id: this.clientId, redirect_uri: this.o.redirectUri, scope: 'openid profile email', state, nonce, code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256' };
    for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
    return { url: u.toString(), state };
  }

  private async post(form: Record<string, string>): Promise<{ ok: true; tokens: Record<string, string> } | { rejected: string }> {
    if (this.o.clientSecret) form.client_secret = this.o.clientSecret;
    let r: Response;
    try {
      r = await this.fetchFn(this.endpoint('token'), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString(), signal: AbortSignal.timeout(15_000) });
    } catch (e) {
      throw new NetworkError(`sso unreachable (${e instanceof Error ? e.message : e})`);
    }
    const body = (await r.json().catch(() => undefined)) as Record<string, string> | undefined;
    if (r.ok && body && typeof body.access_token === 'string') return { ok: true, tokens: body };
    if (r.status === 400 || r.status === 401) return { rejected: body?.error_description || body?.error || `HTTP ${r.status}` };
    throw new NetworkError(`token endpoint HTTP ${r.status}`);
  }

  private async jwks(): Promise<unknown[]> {
    let r: Response;
    try {
      r = await this.fetchFn(this.endpoint('certs'), { signal: AbortSignal.timeout(15_000) });
    } catch (e) {
      throw new NetworkError(`sso unreachable (${e instanceof Error ? e.message : e})`);
    }
    const body = (await r.json().catch(() => undefined)) as { keys?: unknown[] } | undefined;
    if (!r.ok || !body || !Array.isArray(body.keys)) throw new NetworkError(`certs HTTP ${r.status}`);
    return body.keys;
  }

  /** Verifies tokens exactly like electron/sso.cjs acceptTokens(). */
  private async accept(tokens: Record<string, string>, nonce?: string, claim = false): Promise<{ user: SsoUser } | { reason: 'accessDenied' | 'sessionExpired'; detail: string; user?: SsoUser }> {
    const { core } = this.o;
    const keys = await this.jwks();
    let access: Record<string, unknown>;
    try {
      access = core.verify(tokens.access_token, keys, undefined, this.now());
    } catch (e) {
      return { reason: 'sessionExpired', detail: e instanceof Error ? e.message : String(e) };
    }
    if (access.azp !== this.clientId) return { reason: 'sessionExpired', detail: 'token issued to another client' };
    let identity = access;
    if (tokens.id_token) {
      try {
        identity = core.verify(tokens.id_token, keys, this.clientId, this.now());
      } catch (e) {
        return { reason: 'sessionExpired', detail: e instanceof Error ? e.message : String(e) };
      }
      if (nonce && identity.nonce !== nonce) return { reason: 'sessionExpired', detail: 'sign-in nonce mismatch' };
    } else if (nonce) return { reason: 'sessionExpired', detail: 'no ID token returned' };
    const user = withVerifiedEmail(core.userFrom(identity, access), identity.email_verified === true || this.o.trustUnverifiedEmail === true);
    if (!core.hasRequiredRole(access)) return { reason: 'accessDenied', detail: `Needs the Keycloak role ${core.REQUIRED_ROLE}.`, user };
    const deny = this.o.allowUser?.(user, claim);
    if (deny) return { reason: 'accessDenied', detail: deny, user };
    return { user };
  }

  /** Keycloak redirected back: check the state against this browser's cookie, exchange the code, verify. */
  async finish(q: URLSearchParams, cookieState: string | undefined): Promise<SsoResult> {
    const state = q.get('state') ?? '';
    const p = this.pending.get(state);
    if (!p || !cookieState || cookieState !== state) return { ok: false, reason: 'notSignedIn', detail: 'Sign-in request did not match — try again.' };
    this.pending.delete(state);
    if (this.now() - p.at > 10 * 60_000) return { ok: false, reason: 'notSignedIn', detail: 'Sign-in timed out — please try again.' };
    const err = q.get('error');
    if (err) return { ok: false, reason: 'notSignedIn', detail: `Sign-in cancelled: ${q.get('error_description') || err}` };
    const code = q.get('code');
    if (!code) return { ok: false, reason: 'notSignedIn', detail: 'Missing authorization code.' };
    try {
      const r = await this.post({ grant_type: 'authorization_code', client_id: this.clientId, code, redirect_uri: this.o.redirectUri, code_verifier: p.verifier });
      if (!('ok' in r)) return { ok: false, reason: 'notSignedIn', detail: r.rejected };
      const a = await this.accept(r.tokens, p.nonce, true);
      if (!('user' in a) || 'reason' in a) return { ok: false, reason: (a as { reason: 'accessDenied' }).reason, detail: (a as { detail: string }).detail };
      const sid = rand();
      const t = this.now();
      this.sessions.set(sid, { user: a.user, emailChecked: true, refresh: r.tokens.refresh_token ? this.o.safe.encryptString(r.tokens.refresh_token).toString('base64') : undefined, createdAt: t, checkedAt: t });
      // Per user first (their oldest browser), then globally: one user signing in again and again never signs others out.
      const perUser = this.o.maxSessionsPerUser ?? 10;
      const mine = [...this.sessions].filter(([, x]) => x.user.username === a.user.username).map(([k]) => k);
      const evicted = mine.slice(0, Math.max(0, mine.length - perUser));
      for (const k of evicted) this.sessions.delete(k);
      const max = this.o.maxSessions ?? 500;
      while (this.sessions.size > max) {
        const k = this.sessions.keys().next().value as string;
        this.sessions.delete(k);
        evicted.push(k);
      }
      this.save();
      for (const k of evicted) for (const cb of this.revokedCbs) cb(k);
      return { ok: true, sid, user: a.user, next: p.next };
    } catch (e) {
      return { ok: false, reason: 'unreachable', detail: e instanceof Error ? e.message : String(e) };
    }
  }

  user(sid: string | undefined): SsoUser | undefined {
    return sid ? this.sessions.get(sid)?.user : undefined;
  }

  /** Ends every session whose user matches (the admin removed or disabled them). */
  revokeWhere(pred: (u: SsoUser) => boolean): number {
    let n = 0;
    for (const [sid, s] of [...this.sessions]) if (pred(s.user)) (this.drop(sid), (n += 1));
    return n;
  }

  /** Every signed-in user, once each. */
  signedIn(): SsoUser[] {
    const seen = new Map<string, SsoUser>();
    for (const s of this.sessions.values()) seen.set(s.user.username.toLowerCase(), s.user);
    return [...seen.values()];
  }

  onRevoked(cb: (sid: string) => void): () => void {
    this.revokedCbs.add(cb);
    return () => this.revokedCbs.delete(cb);
  }

  private drop(sid: string): void {
    if (!this.sessions.delete(sid)) return;
    this.save();
    for (const cb of this.revokedCbs) cb(sid);
  }

  /** Re-verifies one session with Keycloak (refresh grant). A network failure keeps the session (as the desktop). */
  async recheck(sid: string): Promise<boolean> {
    const s = this.sessions.get(sid);
    if (!s) return false;
    if (this.checking.has(sid)) return true;
    this.checking.add(sid);
    try {
      if (!s.refresh) {
        this.drop(sid);
        return false;
      }
      const refresh = this.o.safe.decryptString(Buffer.from(s.refresh, 'base64'));
      const r = await this.post({ grant_type: 'refresh_token', client_id: this.clientId, refresh_token: refresh });
      if (!('ok' in r)) {
        this.drop(sid);
        return false;
      }
      const a = await this.accept(r.tokens);
      if (!('user' in a) || 'reason' in a) {
        this.drop(sid);
        return false;
      }
      s.user = a.user;
      s.emailChecked = true;
      s.checkedAt = this.now();
      if (r.tokens.refresh_token) s.refresh = this.o.safe.encryptString(r.tokens.refresh_token).toString('base64');
      this.save();
      return true;
    } catch (e) {
      if (e instanceof NetworkError) return true;
      this.drop(sid);
      return false;
    } finally {
      this.checking.delete(sid);
    }
  }

  /** Rechecks every session older than the interval (run on a timer). */
  async recheckDue(): Promise<void> {
    const t = this.now();
    for (const [sid, s] of [...this.sessions]) if (t - s.checkedAt >= this.recheckMs) await this.recheck(sid);
  }

  /** Ends the Keycloak session (best effort) and forgets this browser's session. */
  async signOut(sid: string | undefined): Promise<void> {
    const s = sid ? this.sessions.get(sid) : undefined;
    if (!s || !sid) return;
    if (s.refresh)
      try {
        const form: Record<string, string> = { client_id: this.clientId, refresh_token: this.o.safe.decryptString(Buffer.from(s.refresh, 'base64')) };
        if (this.o.clientSecret) form.client_secret = this.o.clientSecret;
        await this.fetchFn(this.endpoint('logout'), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString(), signal: AbortSignal.timeout(15_000) });
      } catch {
        /* offline: still forgotten here */
      }
    this.drop(sid);
  }
}
