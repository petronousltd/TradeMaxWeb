// Petronous SSO (Keycloak) for the TradeMax desktop app — a port of Petro AI Workforce's src-tauri/src/sso.rs.
//
// Flow (OAuth 2.0 Authorization Code + PKCE S256, public client, loopback redirect):
//   1. signIn() listens on 127.0.0.1:REDIRECT_PORT, opens the realm's login page in the user's browser.
//   2. Keycloak redirects back to the loopback listener with `code` (state checked).
//   3. The code is exchanged for tokens; the access + ID tokens are verified against the realm's JWKS (issuer,
//      audience / azp, expiry, nonce, asymmetric algorithms only) and REQUIRED_ROLE is checked.
//   4. The refresh token is stored encrypted (Electron safeStorage) in userData; it restores the session at the next
//      launch (re-verified with Keycloak), and recheck() runs every 15 min so a disabled user, ended session or
//      removed role locks the app without a restart.
// Tokens never leave the main process and are never logged.
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const ISSUER = 'https://sso.petronous.com/realms/petronous';
/** Shared with Petro AI Workforce (same Keycloak client, role and registered redirect URI). */
const CLIENT_ID = 'petro-ai-workforce';
const REQUIRED_ROLE = 'petro-ai-workforce-user';
const REDIRECT_PORT = 53682;
const REDIRECT_PATH = '/callback';
const REDIRECT_URI = `http://127.0.0.1:${REDIRECT_PORT}${REDIRECT_PATH}`;
const SCOPES = 'openid profile email';
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
const HTTP_TIMEOUT_MS = 15_000;
const RECHECK_MS = 15 * 60_000;

const endpoint = (p) => `${ISSUER}/protocol/openid-connect/${p}`;
const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const randomToken = () => b64url(crypto.randomBytes(32));

class NetworkError extends Error {}

async function httpJson(url, init = {}) {
  let resp;
  try {
    resp = await fetch(url, { ...init, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  } catch (e) {
    throw new NetworkError(`${new URL(url).host} unreachable (${e && e.cause ? e.cause.code || e.message : e.message})`);
  }
  let body;
  try {
    body = await resp.json();
  } catch {
    body = undefined;
  }
  return { status: resp.status, ok: resp.ok, body };
}

/** POST to the token endpoint: { ok, tokens } | { rejected: message }; throws NetworkError when unreachable. */
async function tokenRequest(form) {
  const r = await httpJson(endpoint('token'), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() });
  if (r.ok && r.body && typeof r.body.access_token === 'string') return { ok: true, tokens: r.body };
  if (r.status === 400 || r.status === 401) return { rejected: (r.body && (r.body.error_description || r.body.error)) || `HTTP ${r.status}` };
  throw new NetworkError(`token endpoint HTTP ${r.status}`);
}

async function fetchJwks() {
  const r = await httpJson(endpoint('certs'));
  if (!r.ok || !r.body || !Array.isArray(r.body.keys)) throw new NetworkError(`certs HTTP ${r.status}`);
  return r.body.keys;
}

const ALGS = {
  RS256: { hash: 'sha256' },
  RS384: { hash: 'sha384' },
  RS512: { hash: 'sha512' },
  PS256: { hash: 'sha256', pss: 32 },
  PS384: { hash: 'sha384', pss: 48 },
  PS512: { hash: 'sha512', pss: 64 },
  ES256: { hash: 'sha256', ec: true },
  ES384: { hash: 'sha384', ec: true },
};

function decodePart(p) {
  return JSON.parse(Buffer.from(p.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
}

/** Verifies a realm-signed JWT; returns its claims or throws a message. `audience` undefined skips `aud`. */
function verify(token, jwks, audience, now = Date.now()) {
  const parts = String(token).split('.');
  if (parts.length !== 3) throw new Error('malformed token');
  const header = decodePart(parts[0]);
  const alg = ALGS[header.alg];
  // Only asymmetric algorithms — never accept HS* (shared-secret) tokens.
  if (!alg) throw new Error(`unsupported token algorithm ${header.alg}`);
  if (!header.kid) throw new Error('token has no key id');
  const jwk = jwks.find((k) => k.kid === header.kid);
  if (!jwk) throw new Error('token signed with an unknown key');
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const data = Buffer.from(`${parts[0]}.${parts[1]}`);
  const sig = Buffer.from(parts[2].replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  const ok = alg.ec
    ? crypto.verify(alg.hash, data, { key, dsaEncoding: 'ieee-p1363' }, sig)
    : crypto.verify(alg.hash, data, alg.pss ? { key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: alg.pss } : key, sig);
  if (!ok) throw new Error('token signature invalid');
  const claims = decodePart(parts[1]);
  if (claims.iss !== ISSUER) throw new Error('token from another issuer');
  if (typeof claims.exp !== 'number' || claims.exp * 1000 < now - 30_000) throw new Error('token expired');
  if (audience !== undefined) {
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(audience)) throw new Error('token for another audience');
  }
  return claims;
}

function roleList(access) {
  const realm = access && access.realm_access && Array.isArray(access.realm_access.roles) ? access.realm_access.roles : [];
  const client = access && access.resource_access && access.resource_access[CLIENT_ID] && Array.isArray(access.resource_access[CLIENT_ID].roles) ? access.resource_access[CLIENT_ID].roles : [];
  return { realm, client };
}

/** The role counts on the realm or on THIS client (a role on another client does not). */
function hasRequiredRole(access) {
  const { realm, client } = roleList(access);
  return realm.includes(REQUIRED_ROLE) || client.includes(REQUIRED_ROLE);
}

function userFrom(identity, access) {
  const s = (k) => (typeof identity[k] === 'string' ? identity[k] : undefined);
  const { realm, client } = roleList(access);
  const roles = [...new Set([...realm, ...client].filter((r) => typeof r === 'string' && r.startsWith('petro-ai-workforce')))].sort();
  const clean = (v) => (v === undefined ? undefined : String(v).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 120));
  return { username: clean(s('preferred_username') || s('sub') || ''), name: clean(s('name')), email: clean(s('email')), roles };
}

const out = (reason, detail, user) => ({ signedIn: false, user: user || null, reason, detail: detail || null });

function createSso({ app, shell, safeStorage }) {
  const file = path.join(app.getPath('userData'), 'sso-session.bin');
  let user = null;
  let signingIn = false;

  const readRefresh = () => {
    try {
      const raw = fs.readFileSync(file);
      return safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(raw) : undefined;
    } catch {
      return undefined;
    }
  };
  const writeRefresh = (token) => {
    try {
      if (!safeStorage.isEncryptionAvailable()) return; // no encryption → session only, never plain text on disk
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, safeStorage.encryptString(token));
      fs.renameSync(tmp, file);
    } catch {
      /* keep the session in memory */
    }
  };
  const deleteRefresh = () => {
    try {
      fs.unlinkSync(file);
    } catch {
      /* none stored */
    }
  };

  /** Verify a token response, enforce the role, persist the refresh token. */
  async function acceptTokens(tokens, expectedNonce) {
    let jwks;
    try {
      jwks = await fetchJwks();
    } catch (e) {
      return out('unreachable', e.message);
    }
    let access;
    try {
      access = verify(tokens.access_token, jwks, undefined);
    } catch (e) {
      return out('sessionExpired', e.message);
    }
    if (access.azp !== CLIENT_ID) return out('sessionExpired', 'token issued to another client');
    let identity = access;
    if (tokens.id_token) {
      try {
        identity = verify(tokens.id_token, jwks, CLIENT_ID);
      } catch (e) {
        return out('sessionExpired', e.message);
      }
      if (expectedNonce && identity.nonce !== expectedNonce) return out('sessionExpired', 'sign-in nonce mismatch');
    } else if (expectedNonce) return out('sessionExpired', 'no ID token returned');
    const u = userFrom(identity, access);
    if (!hasRequiredRole(access)) {
      deleteRefresh();
      user = null;
      return out('accessDenied', `Needs the Keycloak role ${REQUIRED_ROLE}.`, u);
    }
    if (tokens.refresh_token) writeRefresh(tokens.refresh_token);
    user = u;
    return { signedIn: true, user: u, reason: null, detail: null };
  }

  async function restore() {
    const refresh = readRefresh();
    if (!refresh) return out('notSignedIn');
    try {
      const r = await tokenRequest({ grant_type: 'refresh_token', client_id: CLIENT_ID, refresh_token: refresh });
      if (r.ok) return acceptTokens(r.tokens);
      deleteRefresh();
      user = null;
      return out('sessionExpired', r.rejected);
    } catch (e) {
      // Keep the stored token so a retry can succeed once back online.
      return out('unreachable', e.message);
    }
  }

  async function status() {
    if (user) return { signedIn: true, user, reason: null, detail: null };
    return restore();
  }

  /** Periodic re-verification: a network failure keeps the current session. */
  async function recheck() {
    const s = await restore();
    if (s.reason === 'unreachable' && user) return { signedIn: true, user, reason: null, detail: null };
    if (!s.signedIn) user = null;
    return s;
  }

  function waitForCode(server, expectedState) {
    return new Promise((resolve, reject) => {
      const page = (res, code, msg) => {
        const body = `<!doctype html><meta charset=utf-8><title>TradeMax</title><body style="font-family:system-ui;display:grid;place-items:center;height:100vh;margin:0;background:#120d0b;color:#e9dfd6"><p style="font-size:18px">${msg}</p></body>`;
        res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', connection: 'close' });
        res.end(body);
      };
      server.on('request', (req, res) => {
        let url;
        try {
          url = new URL(req.url, `http://127.0.0.1:${REDIRECT_PORT}`);
        } catch {
          return page(res, 400, 'Bad request');
        }
        if (url.pathname !== REDIRECT_PATH) return page(res, 404, 'Not found');
        if (url.searchParams.get('state') !== expectedState) return page(res, 400, 'Sign-in request did not match. Return to TradeMax and try again.');
        const err = url.searchParams.get('error');
        if (err) {
          page(res, 200, 'Sign-in cancelled. You can close this tab.');
          return reject(new Error(`sign-in cancelled: ${url.searchParams.get('error_description') || err}`));
        }
        const code = url.searchParams.get('code');
        if (!code) return page(res, 400, 'Missing authorization code.');
        page(res, 200, 'Signed in to TradeMax. You can close this tab and return to the app.');
        resolve(code);
      });
    });
  }

  async function signIn() {
    if (signingIn) return out('notSignedIn', 'Sign-in already in progress.');
    signingIn = true;
    const server = http.createServer();
    try {
      const verifier = randomToken();
      const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
      const state = randomToken();
      const nonce = randomToken();
      await new Promise((resolve, reject) => {
        server.once('error', (e) => reject(new Error(`Could not listen on 127.0.0.1:${REDIRECT_PORT} (${e.code}). Close Petro AI Workforce's sign-in window and try again.`)));
        server.listen(REDIRECT_PORT, '127.0.0.1', resolve);
      });
      const auth = new URL(endpoint('auth'));
      for (const [k, v] of Object.entries({ response_type: 'code', client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, scope: SCOPES, state, nonce, code_challenge: challenge, code_challenge_method: 'S256' }))
        auth.searchParams.set(k, v);
      await shell.openExternal(auth.toString());
      let timer;
      const code = await Promise.race([
        waitForCode(server, state),
        new Promise((_, reject) => (timer = setTimeout(() => reject(new Error('Sign-in timed out — please try again.')), SIGN_IN_TIMEOUT_MS))),
      ]).finally(() => clearTimeout(timer));
      server.close();
      let r;
      try {
        r = await tokenRequest({ grant_type: 'authorization_code', client_id: CLIENT_ID, code, redirect_uri: REDIRECT_URI, code_verifier: verifier });
      } catch (e) {
        return out('unreachable', e.message);
      }
      return r.ok ? acceptTokens(r.tokens, nonce) : out('notSignedIn', r.rejected);
    } catch (e) {
      return out('notSignedIn', e.message);
    } finally {
      signingIn = false;
      try {
        server.close();
      } catch {
        /* already closed */
      }
    }
  }

  /** End the Keycloak session (best effort) and forget the token. */
  async function signOut() {
    const refresh = readRefresh();
    if (refresh)
      try {
        await fetch(endpoint('logout'), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: CLIENT_ID, refresh_token: refresh }).toString(), signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
      } catch {
        /* offline — the token is still forgotten locally */
      }
    deleteRefresh();
    user = null;
  }

  return { status, signIn, signOut, recheck, currentUser: () => user, RECHECK_MS };
}

module.exports = { createSso, verify, hasRequiredRole, userFrom, ISSUER, CLIENT_ID, REQUIRED_ROLE, REDIRECT_URI };
