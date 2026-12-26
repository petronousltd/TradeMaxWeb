// Web build: wire format, WebSocket IPC client, workspace mirror, desktop-API adaptation, and the TradeMax server's
// pieces (sessions, Petronous SSO, IPC routing, state store, send log + retries, alert-engine supervisor, proxies).
import { afterEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { decode, encode } from '../src/web/wire';
import { AUTH_CLOSE, createWebIpc } from '../src/web/ipc';
import { planPull, syncable } from '../src/web/stateSync';
import { adaptDesktopApi, DESKTOP_ONLY } from '../src/web/bootstrap';
import { createAuth, parseCookies } from '../server/auth';
import { createIpcMain, createSafeStorage } from '../server/electronShim';
import { createSender, NOT_AVAILABLE, routeMessage } from '../server/ipcRouter';
import { StateStore } from '../server/state';
import { SendLog, wrapNotifySend } from '../server/sendLog';
import { AlertWorker, type BrowserLike, type PageLike } from '../server/worker';
import { WebSso, type SsoCore } from '../server/sso';
import { desktopLoginPage, safeNext, staticFile } from '../server/http';
import { proxiedHeaders, upstreamFor, weltradeUpstream, XREST_HOSTS } from '../server/proxy';
import { PUBLIC_REST_HOSTS } from '../src/feeds/publicRest';
import { buildDnsQuery, createDohLookup, parseDnsAnswer } from '../server/doh';
import { Outbox, type SendPayload, type Transport } from '../src/notify/outbox';

const require = createRequire(import.meta.url);
const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));

describe('wire format', () => {
  it('round-trips binary as base64 (Uint8Array, Buffer, ArrayBuffer)', () => {
    const msg = { a: new Uint8Array([1, 2, 255]), b: Buffer.from('hi'), c: new Uint8Array([7]).buffer, d: [{ x: 1 }] };
    const back = decode<Record<string, unknown>>(encode(msg));
    expect([...(back.a as Uint8Array)]).toEqual([1, 2, 255]);
    expect(Buffer.from(back.b as Uint8Array).toString()).toBe('hi');
    expect([...(back.c as Uint8Array)]).toEqual([7]);
    expect(back.d).toEqual([{ x: 1 }]);
  });
});

type FakeSock = { sent: string[]; readyState: number; open(): void; recv(m: unknown): void; drop(code?: number): void };
/** A WebSocket stand-in driven by the test. */
function fakeSockets() {
  const made: FakeSock[] = [];
  const make = () => {
    const s = {
      sent: [] as string[],
      readyState: 0,
      onopen: null as ((e: unknown) => void) | null,
      onclose: null as ((e: { code: number }) => void) | null,
      onmessage: null as ((e: { data: unknown }) => void) | null,
      onerror: null,
      send(d: string) {
        s.sent.push(d);
      },
      close() {
        s.readyState = 3;
      },
      open() {
        s.readyState = 1;
        s.onopen?.({});
      },
      recv(m: unknown) {
        s.onmessage?.({ data: encode(m) });
      },
      drop(code = 1006) {
        s.readyState = 3;
        s.onclose?.({ code });
      },
    };
    made.push(s);
    return s as never;
  };
  return { made, make };
}

describe('web IPC client', () => {
  it('queues calls until open, resolves invokes, delivers events, rejects on errors', async () => {
    const { made, make } = fakeSockets();
    const ipc = createWebIpc({ url: 'ws://x/api/ipc', makeSocket: make });
    const p = ipc.invoke('ai-status');
    ipc.send('rec-append', ['a']);
    expect(made[0].sent).toHaveLength(0);
    made[0].open();
    expect(made[0].sent.map((s) => decode<{ ch: string }>(s).ch)).toEqual(['ai-status', 'rec-append']);
    const id = decode<{ id: number }>(made[0].sent[0]).id;
    made[0].recv({ t: 'result', id, ok: true, value: { hasKey: false } });
    await expect(p).resolves.toEqual({ hasKey: false });
    const got: unknown[] = [];
    ipc.on('ccxt-data', (_e, d) => got.push(d));
    made[0].recv({ t: 'event', ch: 'ccxt-data', args: [{ sid: 's1' }] });
    expect(got).toEqual([{ sid: 's1' }]);
    const q = ipc.invoke('nope');
    made[0].recv({ t: 'result', id: decode<{ id: number }>(made[0].sent[2]).id, ok: false, error: NOT_AVAILABLE });
    await expect(q).rejects.toThrow(NOT_AVAILABLE);
  });

  it('a dropped socket fails pending calls and reconnects; the sign-out code stops it', async () => {
    const { made, make } = fakeSockets();
    const timers: Array<() => void> = [];
    const onReconnect = vi.fn();
    const onAuthLost = vi.fn();
    const ipc = createWebIpc({ url: 'ws://x', makeSocket: make, setTimer: (fn) => (timers.push(fn), 0), clearTimer: () => undefined, onReconnect, onAuthLost });
    made[0].open();
    const p = ipc.invoke('calendar');
    made[0].drop();
    await expect(p).rejects.toThrow(/lost/);
    timers.pop()!(); // back-off elapsed
    made[1].open();
    expect(onReconnect).toHaveBeenCalledOnce();
    made[1].drop(AUTH_CLOSE);
    expect(onAuthLost).toHaveBeenCalledOnce();
    await expect(ipc.invoke('x')).rejects.toThrow(/signed out/);
  });
});

describe('workspace mirror', () => {
  it('first sync uploads this browser; later syncs follow the server; live-trading keys never sync', () => {
    const local = { 'trademax.layout': 'A', 'trademax.live.limits.v1': '{}', 'trademax.autotrade.v1': '{}' };
    expect(planPull({ rev: 0, items: {} }, local)).toEqual({ set: {}, del: [], upload: { 'trademax.layout': 'A' } });
    const p = planPull({ rev: 4, items: { 'trademax.layout': 'B', 'trademax.alerts': '[1]' } }, { ...local, 'trademax.old': 'x' });
    expect(p.set).toEqual({ 'trademax.layout': 'B', 'trademax.alerts': '[1]' });
    expect(p.del).toEqual(['trademax.old']);
    expect(syncable('trademax.live.audit.v1')).toBe(false);
  });

  it('server store: applies patches, refuses excluded keys, persists atomically, reports changes', () => {
    const file = path.join(tmp('tmstate-'), 'state.json');
    const s = new StateStore(file, 10);
    const seen: string[][] = [];
    s.onChange((k) => seen.push(k));
    const r = s.apply({ set: { 'trademax.a': '1', 'trademax.live.lock.v1': 'x' }, del: [] });
    expect(r.rejected).toEqual(['trademax.live.lock.v1']);
    s.apply({ set: { 'trademax.a': '1' } }); // unchanged: no event
    s.apply({ del: ['trademax.a'], set: { 'trademax.b': '2' } });
    expect(seen).toEqual([['trademax.a'], ['trademax.a', 'trademax.b']]);
    s.flush();
    expect(new StateStore(file).snapshot()).toEqual({ rev: s.rev, items: { 'trademax.b': '2' } });
  });

  it('server store: "__proto__" / "constructor" keys are refused and cannot disable the size cap', () => {
    const s = new StateStore(path.join(tmp('tmstate-'), 'state.json'), 10);
    const r = s.apply(JSON.parse('{"set":{"__proto__":"x","constructor":"y","prototype":"z","trademax.a":"1"},"del":["constructor","__proto__","toString"]}'));
    expect(r.rejected.sort()).toEqual(['__proto__', 'constructor', 'prototype']);
    expect(Object.keys(s.items)).toEqual(['trademax.a']);
    expect(Object.getPrototypeOf(s.items)).toBeNull();
    // The total stays a number: a value past the cap is still refused.
    const big = 'x'.repeat(8 * 1024 * 1024 - 16);
    const set: Record<string, string> = {};
    for (let i = 0; i < 9; i++) set[`trademax.big${i}`] = big;
    expect(s.apply({ set }).rejected.length).toBeGreaterThan(0);
  });
});

describe('desktop API in the browser', () => {
  it('drops desktop-only parts, opens tabs for chart / journal windows, answers SSO from the server', async () => {
    const d: Record<string, unknown> = Object.fromEntries([...DESKTOP_ONLY, 'store', 'vendor', 'openChartWindow'].map((k) => [k, {}]));
    const opened: string[] = [];
    const store = new Map<string, string>();
    adaptDesktopApi(d, { open: (u?: string | URL) => (opened.push(String(u)), {} as Window) }, { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v) });
    for (const k of DESKTOP_ONLY) expect(d[k]).toBeUndefined();
    expect(d.store).toBeDefined();
    expect(await (d.openChartWindow as (o: object) => Promise<unknown>)({ kind: 'binance', symbol: 'BTCUSDT', tf: '60000' })).toEqual({ ok: true });
    expect(opened[0]).toBe('./index.html?win=2&kind=binance&symbol=BTCUSDT&tf=60000');
    await (d.openToolWindow as (t: string) => Promise<unknown>)('journal');
    expect(opened[1]).toBe('./journal.html');
    expect(await (d.openExternal as (u: string) => Promise<boolean>)('javascript:alert(1)')).toBe(false);
    expect(typeof (d.sso as { signOut: unknown }).signOut).toBe('function');
  });

  it('the desktop sign-in page is served with its sso API answered by the server', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'electron', 'login.html'), 'utf8');
    const out = desktopLoginPage(html, { signedIn: false, user: null, reason: 'accessDenied', detail: '</script><b>' }, '/?win=2');
    expect(out.indexOf('window.trademaxDesktop = { sso')).toBeGreaterThan(0);
    expect(out.indexOf('window.trademaxDesktop = { sso')).toBeLessThan(out.indexOf('const api = window.trademaxDesktop && window.trademaxDesktop.sso'));
    expect(out).not.toContain('</script><b>');
    expect(out.replace(/<script>\(\(\) => \{[\s\S]*?\}\)\(\);<\/script>\s*/, '')).toBe(html);
  });
});

describe('server sessions', () => {
  it('signed tokens: tab with SSO session id, worker, tamper / expiry refused', () => {
    let t = 1000;
    const a = createAuth({ key: crypto.randomBytes(32), now: () => t });
    const tok = a.issue('tab', 'sid1', 5000);
    expect(a.verify(tok)).toEqual({ kind: 'tab', sid: 'sid1' });
    expect(a.verify(a.issue('worker'))).toEqual({ kind: 'worker' });
    expect(a.verify(tok.slice(0, -2) + 'xx')).toBeUndefined();
    expect(createAuth({ key: crypto.randomBytes(32) }).verify(tok)).toBeUndefined();
    t += 6000;
    expect(a.verify(tok)).toBeUndefined();
    expect(parseCookies('a=1; tm_session=x%3Dy')).toEqual({ a: '1', tm_session: 'x=y' });
  });

  it('safeStorage replacement: AES-GCM, tamper detected', () => {
    const s = createSafeStorage(crypto.randomBytes(32));
    const enc = s.encryptString('bot-token');
    expect(enc.toString()).not.toContain('bot-token');
    expect(s.decryptString(enc)).toBe('bot-token');
    enc[enc.length - 1] ^= 1;
    expect(() => s.decryptString(enc)).toThrow();
  });

  it('only same-site paths after sign-in; static files cannot escape the build folder', () => {
    expect(safeNext('/?win=2')).toBe('/?win=2');
    expect(safeNext('//evil.example')).toBe('/');
    expect(safeNext('https://evil.example')).toBe('/');
    expect(safeNext('/login?x')).toBe('/');
    const root = path.resolve('dist-web');
    expect(staticFile(root, '/')).toBe(path.join(root, 'index.html'));
    expect(staticFile(root, '/../package.json')).toBe(path.join(root, 'package.json'));
    expect(staticFile(root, '/%2e%2e/%2e%2e/secret')?.startsWith(root)).toBe(true);
    expect(staticFile(root, '/a%00b')).toBeUndefined();
  });

  it('proxies only the fixed CORS-less hosts', () => {
    expect(upstreamFor('/xrest/bitfinex/v2/platform/status')).toBe('https://api-pub.bitfinex.com/v2/platform/status');
    expect(upstreamFor('/ffcal/ff_calendar_thisweek.json')).toBe('https://nfs.faireconomy.media/ff_calendar_thisweek.json');
    expect(upstreamFor('/xrest/evil/x')).toBeUndefined();
    expect(upstreamFor('/api/state')).toBeUndefined();
    expect(upstreamFor('/xrest/vest/v3/exchangeInfo')).toBe('https://api-gateway.hz.vestmarkets.com/v3/exchangeInfo');
  });

  it('proxied bodies are never rendered as a TradeMax page (HTML → text/plain, sandbox CSP, nosniff)', () => {
    const h = proxiedHeaders('text/html; charset=utf-8');
    expect(h['Content-Type']).toBe('text/plain; charset=utf-8');
    expect(h['Content-Security-Policy']).toBe("sandbox; default-src 'none'");
    expect(h['X-Content-Type-Options']).toBe('nosniff');
    expect(h['X-Frame-Options']).toBe('DENY');
    expect(proxiedHeaders('image/svg+xml')['Content-Type']).toBe('text/plain; charset=utf-8');
    expect(proxiedHeaders('application/json')['Content-Type']).toBe('application/json');
    expect(proxiedHeaders(null)['Content-Type']).toBe('application/octet-stream');
  });

  it('the Weltrade socket relay only ever connects to Weltrade', () => {
    expect(weltradeUpstream('/xws/weltrade/ws?x=1')).toBe('wss://ws.weltradecharts.com:9443/ws?x=1');
    expect(weltradeUpstream('/xws/weltrade')).toBe('wss://ws.weltradecharts.com:9443/');
    expect(weltradeUpstream('/xws/weltrade@evil.example:443/x')).toBeUndefined();
    expect(weltradeUpstream('/xws/weltrade//evil.example/x')).toBeNull();
    expect(weltradeUpstream('/api/ipc')).toBeUndefined();
  });

  it('web build: Vest REST goes through the server proxy (no CORS on Vest)', () => {
    expect(PUBLIC_REST_HOSTS['api-gateway.hz.vestmarkets.com']).toBe('vest');
    expect(XREST_HOSTS.vest).toBe('api-gateway.hz.vestmarkets.com');
  });
});

/** A Keycloak stand-in: signs RS256 tokens like the realm and answers token / certs. */
function fakeKeycloak(core: SsoCore, o: { roles?: string[]; refreshRejected?: boolean; emailVerified?: boolean } = {}) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...(publicKey.export({ format: 'jwk' }) as object), kid: 'k1', alg: 'RS256', use: 'sig' };
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const sign = (claims: object) => {
    const head = b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' });
    const body = b64(claims);
    return `${head}.${body}.${crypto.sign('sha256', Buffer.from(`${head}.${body}`), privateKey).toString('base64url')}`;
  };
  let nonce = '';
  const forms: Array<Record<string, string>> = [];
  const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
    const ok = (b: unknown) => ({ ok: true, status: 200, json: async () => b }) as Response;
    if (url.endsWith('/certs')) return ok({ keys: [jwk] });
    if (url.endsWith('/logout')) return ok({});
    const f = Object.fromEntries(new URLSearchParams(String(init?.body)));
    forms.push(f);
    if (f.grant_type === 'refresh_token' && o.refreshRejected) return { ok: false, status: 400, json: async () => ({ error: 'invalid_grant', error_description: 'Session not active' }) } as Response;
    const exp = Math.floor(Date.now() / 1000) + 300;
    return ok({
      access_token: sign({ iss: core.ISSUER, azp: core.CLIENT_ID, exp, realm_access: { roles: o.roles ?? [core.REQUIRED_ROLE] }, preferred_username: 'ada', sub: 'u1' }),
      id_token: sign({ iss: core.ISSUER, aud: core.CLIENT_ID, exp, nonce, preferred_username: 'ada', name: 'Ada L', email: 'ada@petronous.com', email_verified: o.emailVerified ?? true }),
      refresh_token: 'rt-1',
    });
  });
  return { fetchFn, forms, setNonce: (n: string) => (nonce = n) };
}

describe('Petronous SSO on the server (desktop flow, web redirect)', () => {
  const core = require('../electron/sso.cjs') as SsoCore;
  const make = (kc: ReturnType<typeof fakeKeycloak>) =>
    new WebSso({ core, safe: createSafeStorage(crypto.randomBytes(32)), file: path.join(tmp('tmsso-'), 's.json'), redirectUri: 'https://trademax.petronous.com/auth/callback', fetchFn: kc.fetchFn as unknown as typeof fetch, recheckMs: 0 });
  const start = (sso: WebSso, kc: ReturnType<typeof fakeKeycloak>, next = '/') => {
    const b = sso.begin(next);
    kc.setNonce(new URL(b.url).searchParams.get('nonce')!);
    return b;
  };

  it('PKCE sign-in with the desktop client, role checked, refresh token kept for rechecks', async () => {
    const kc = fakeKeycloak(core);
    const sso = make(kc);
    const a = start(sso, kc, '/?win=2');
    const u = new URL(a.url);
    expect(u.origin + u.pathname).toBe('https://sso.petronous.com/realms/petronous/protocol/openid-connect/auth');
    expect(u.searchParams.get('client_id')).toBe('petro-ai-workforce');
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect((await sso.finish(new URLSearchParams({ state: a.state, code: 'c' }), 'another-browser')).ok).toBe(false);
    const b = start(sso, kc, '/?win=2');
    const r = await sso.finish(new URLSearchParams({ state: b.state, code: 'c' }), b.state);
    expect(r).toMatchObject({ ok: true, next: '/?win=2', user: { username: 'ada', name: 'Ada L' } });
    expect(kc.forms[0]).toMatchObject({ grant_type: 'authorization_code', redirect_uri: 'https://trademax.petronous.com/auth/callback' });
    expect(kc.forms[0].code_verifier).toHaveLength(43);
    const sid = (r as { sid: string }).sid;
    expect(sso.user(sid)?.email).toBe('ada@petronous.com');
    expect(await sso.recheck(sid)).toBe(true);
  });

  it('an e-mail Keycloak has not verified is never the user’s e-mail; a session saved before the check is verified again', async () => {
    const kc = fakeKeycloak(core, { emailVerified: false });
    const sso = make(kc);
    const b = start(sso, kc);
    const r = await sso.finish(new URLSearchParams({ state: b.state, code: 'c' }), b.state);
    expect(r).toMatchObject({ ok: true, user: { username: 'ada', unverifiedEmail: 'ada@petronous.com' } });
    expect((r as { user: { email?: string } }).user.email).toBeUndefined();

    const file = path.join(tmp('tmsso-'), 's.json');
    fs.writeFileSync(file, JSON.stringify({ old: { user: { username: 'eve', email: 'admin@x.com', roles: [] }, createdAt: Date.now(), checkedAt: Date.now() } }));
    const again = new WebSso({ core, safe: createSafeStorage(crypto.randomBytes(32)), file, redirectUri: 'https://x/auth/callback', fetchFn: kc.fetchFn as unknown as typeof fetch });
    expect(again.user('old')).toMatchObject({ username: 'eve', unverifiedEmail: 'admin@x.com' });
    expect(again.user('old')?.email).toBeUndefined();
    await again.recheckDue(); // due at once (it has no refresh token here, so it ends)
    expect(again.user('old')).toBeUndefined();
  });

  it('no role → access denied; Keycloak ends the session → the browser is signed out', async () => {
    const denied = fakeKeycloak(core, { roles: ['someone-else'] });
    const s1 = make(denied);
    const a = start(s1, denied);
    expect(await s1.finish(new URLSearchParams({ state: a.state, code: 'c' }), a.state)).toMatchObject({ ok: false, reason: 'accessDenied' });

    const kc = fakeKeycloak(core, { refreshRejected: true });
    const sso = make(kc);
    const b = start(sso, kc);
    const sid = ((await sso.finish(new URLSearchParams({ state: b.state, code: 'c' }), b.state)) as { sid: string }).sid;
    const revoked: string[] = [];
    sso.onRevoked((s) => revoked.push(s));
    await sso.recheckDue();
    expect(revoked).toEqual([sid]);
    expect(sso.user(sid)).toBeUndefined();
  });

  it('sign-in starts are rate-limited per address; a user past their own cap signs out only their oldest session', async () => {
    let t = 0;
    const kc = fakeKeycloak(core);
    const sso = new WebSso({ core, safe: createSafeStorage(crypto.randomBytes(32)), file: path.join(tmp('tmsso-'), 's.json'), redirectUri: 'https://x/auth/callback', fetchFn: kc.fetchFn as unknown as typeof fetch, now: () => Date.now() + t, loginBurst: 3, loginRefillMs: 1000, maxSessionsPerUser: 2 });
    expect([1, 2, 3, 4].map(() => sso.allowLogin('1.2.3.4'))).toEqual([true, true, true, false]);
    expect(sso.allowLogin('5.6.7.8')).toBe(true); // another address is not affected
    t += 1000;
    expect(sso.allowLogin('1.2.3.4')).toBe(true);
    expect(sso.allowLogin('1.2.3.4')).toBe(false);
    const revoked: string[] = [];
    sso.onRevoked((s) => revoked.push(s));
    const sids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const b = start(sso, kc);
      sids.push(((await sso.finish(new URLSearchParams({ state: b.state, code: 'c' }), b.state)) as { sid: string }).sid);
    }
    expect(revoked).toEqual([sids[0]]);
    expect(sso.user(sids[0])).toBeUndefined();
    expect(sso.user(sids[2])?.username).toBe('ada');
  });
});

describe('IPC routing and the send log', () => {
  it('runs handlers per page, refuses desktop-only channels, stops page feeds when its socket closes', async () => {
    const ipc = createIpcMain();
    const pushed: unknown[] = [];
    const page = createSender(1, 'tab', (m) => pushed.push(m));
    ipc.handle('echo', (e, x) => ({ x, page: (e as { sender: { id: number } }).sender.id }));
    ipc.handle('boom', () => {
      throw new Error('bad');
    });
    const writes: unknown[] = [];
    ipc.on('w', (_e, d) => void writes.push(d));
    expect(await routeMessage(ipc, page, { t: 'invoke', id: 1, ch: 'echo', args: [5] })).toEqual({ t: 'result', id: 1, ok: true, value: { x: 5, page: 1 } });
    expect(await routeMessage(ipc, page, { t: 'invoke', id: 2, ch: 'boom', args: [] })).toMatchObject({ ok: false, error: 'bad' });
    expect(await routeMessage(ipc, page, { t: 'invoke', id: 3, ch: 'mt5-send', args: ['{}'] })).toMatchObject({ ok: false });
    expect(await routeMessage(ipc, page, { t: 'invoke', id: 4, ch: 'bridge-mt5-install', args: [] })).toMatchObject({ ok: false, error: NOT_AVAILABLE });
    await routeMessage(ipc, page, { t: 'send', ch: 'w', args: ['x'] });
    expect(writes).toEqual(['x']);
    const stopped = vi.fn();
    page.on('destroyed', stopped);
    page.send('ccxt-data', { a: 1 });
    page.destroy();
    page.send('ccxt-data', { a: 2 });
    expect(stopped).toHaveBeenCalledOnce();
    expect(pushed).toEqual([{ t: 'event', ch: 'ccxt-data', args: [{ a: 1 }] }]);
  });

  it('desktop notifyOut through the server: every send logged, nothing resent by the server, no token in the log', async () => {
    const main = require('../electron/notifyOut.cjs') as { registerNotifyOut(d: unknown): void };
    const ipc = createIpcMain();
    let calls = 0;
    let t = 0;
    main.registerNotifyOut({
      ipcMain: ipc,
      net: {
        fetch: async () => {
          calls++;
          if (calls === 1) throw new Error('ECONNRESET');
          return { status: 200, ok: true, text: async () => '{"ok":true}' };
        },
      },
      safeStorage: createSafeStorage(crypto.randomBytes(32)),
      userData: tmp('tmnotify-'),
      now: () => (t += 5000),
    });
    const file = path.join(tmp('tmlog-'), 'send-log.jsonl');
    const log = new SendLog(file);
    wrapNotifySend(ipc, log);
    const engine = createSender(9, 'worker', () => undefined);
    const token = '123456789:AAEhBP0av18KZ9v2b1example_token_abcdEF';
    await routeMessage(ipc, engine, { t: 'invoke', id: 1, ch: 'notify-set', args: ['telegram', { token, chatId: '42' }] });
    const send = { channel: 'telegram', text: '<b>BTC</b> long', caption: '<b>BTC</b> long' };
    const first = await routeMessage(ipc, engine, { t: 'invoke', id: 2, ch: 'notify-send', args: [send] });
    expect(first).toMatchObject({ ok: true, value: { ok: false, retryable: true } }); // the outbox decides about a retry
    expect(calls).toBe(1);
    const again = await routeMessage(ipc, engine, { t: 'invoke', id: 3, ch: 'notify-send', args: [send] });
    expect(again).toMatchObject({ ok: true, value: { ok: true } });
    expect(log.list().map((x) => [x.ok, x.attempts, x.from, x.preview])).toEqual([
      [true, 1, 'alert engine', 'BTC long'],
      [false, 1, 'alert engine', 'BTC long'],
    ]);
    expect(fs.readFileSync(file, 'utf8')).not.toContain('AAEhBP0');
  });
});

describe('tab and alert engine do not both send', () => {
  it('automatic alerts are held in a tab while the server engine runs; manual sends still go', async () => {
    const sent: SendPayload[] = [];
    const status = { telegram: { configured: true }, whatsapp: { configured: false }, email: { configured: false } };
    const tr = { status: async () => status, send: async (p: SendPayload) => (sent.push(p), { ok: true }) } as unknown as Transport;
    const box = new Outbox(tr, undefined, () => Date.UTC(2026, 10, 2, 12));
    box.status = status as never;
    box.settings.channels.telegram = true;
    box.settings.image = 'never';
    box.autoGate = () => 'sent by the server alert engine (runs 24/7)';
    await box.emit({ kind: 'drawing', source: 'Drawing alerts', title: 'Line', ts: 1, entry: true });
    expect(sent).toHaveLength(0);
    expect(box.lastSkip?.reason).toMatch(/server alert engine/);
    // "Check a real alert" (Log tab) is the user's own test: it goes through while the engine runs.
    const chk = await box.checkRealPath('Drawing alerts', 'drawing');
    expect(chk.ok).toBe(true);
    expect(sent).toHaveLength(1);
    sent.length = 0;
    box.autoGate = undefined;
    await box.emit({ kind: 'drawing', source: 'Drawing alerts', title: 'Line 2', ts: 2, entry: true });
    expect(sent).toHaveLength(1);
  });
});

describe('alert engine supervisor', () => {
  afterEach(() => vi.useRealTimers());
  const fakeBrowser = () => {
    const pages: Array<{ handlers: Record<string, (x?: unknown) => void>; reloads: number }> = [];
    const launches = { n: 0 };
    const launch = async (): Promise<BrowserLike> => {
      launches.n++;
      return {
        on: () => undefined,
        close: async () => undefined,
        newContext: async () => ({
          addCookies: async () => undefined,
          close: async () => undefined,
          newPage: async (): Promise<PageLike> => {
            const p = { handlers: {} as Record<string, (x?: unknown) => void>, reloads: 0 };
            pages.push(p);
            return { goto: async () => undefined, reload: async () => void p.reloads++, on: (ev, cb) => (p.handlers[ev] = cb), close: async () => undefined };
          },
        }),
      };
    };
    return { pages, launch, launches };
  };

  it('runs the app, restarts after a crash, reloads after workspace changes, watchdog on a lost socket', async () => {
    vi.useFakeTimers();
    let t = 0;
    let connected = true;
    const b = fakeBrowser();
    const w = new AlertWorker({ launch: b.launch, url: 'http://127.0.0.1:8080/', cookie: () => ({ name: 'tm_session', value: 'x' }), connected: () => connected, now: () => t, log: () => undefined, quietMs: 1000, minReloadMs: 1000, maxWaitMs: 5000, watchdogMs: 5000, backoffMs: [100] });
    w.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(w.status().state).toBe('running');
    b.pages[0].handlers.crash();
    expect(w.status().state).toBe('restarting');
    await vi.advanceTimersByTimeAsync(150);
    expect(b.launches.n).toBe(2);
    expect(w.status()).toMatchObject({ state: 'running', restarts: 1 });
    t = 10_000;
    w.noteStateChange();
    t = 10_500;
    await w.tick();
    expect(b.pages[1].reloads).toBe(0); // not quiet yet
    t = 12_000;
    await w.tick();
    expect(b.pages[1].reloads).toBe(1);
    // A tab that keeps writing does not starve the reload: applied at the latest maxWaitMs after the first change.
    for (t = 20_000; t <= 26_000; t += 500) {
      w.noteStateChange();
      await w.tick();
    }
    expect(b.pages[1].reloads).toBe(2);
    connected = false;
    await w.tick();
    t += 6_000;
    await w.tick();
    expect(w.status().state).toBe('restarting');
    await w.stop();
    expect(w.status().state).toBe('stopped');
  });
});

describe('Secure DNS on the server (DNS-over-HTTPS)', () => {
  /** A DNS response for `name` with the given A / AAAA records (as a DoH resolver returns it). */
  const answer = (name: string, type: 1 | 28, ips: number[][]) => {
    const q = Buffer.from(buildDnsQuery(name, type));
    q[2] = 0x81; // response, recursion desired
    q[3] = 0x80; // recursion available, no error
    q.writeUInt16BE(ips.length, 6);
    const rr = ips.map((ip) => Buffer.from([0xc0, 0x0c, 0, type, 0, 1, 0, 0, 0, 120, 0, ip.length, ...ip]));
    return Buffer.concat([q, ...rr]);
  };

  it('parses A / AAAA answers', () => {
    const a = parseDnsAnswer(answer('fapi.binance.com', 1, [[13, 112, 1, 2], [13, 112, 1, 3]]));
    expect(a.addrs).toEqual([{ address: '13.112.1.2', family: 4 }, { address: '13.112.1.3', family: 4 }]);
    expect(a.ttl).toBe(120);
    const six = parseDnsAnswer(answer('x.example', 28, [[0x2a, 1, 0x4f, 9, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]]));
    expect(six.addrs[0]).toEqual({ address: '2a01:4f09:0:0:0:0:0:1', family: 6 });
  });

  it('resolves through the resolvers while on; system resolver when off, for Docker names and when DoH fails', async () => {
    let servers: string[] | undefined = ['https://cloudflare-dns.com/dns-query'];
    const asked: string[] = [];
    const fetchFn = (async (u: URL) => {
      const name = parseQName(Buffer.from(u.searchParams.get('dns')!, 'base64url'));
      asked.push(name);
      if (name === 'down.example') return { ok: false, status: 502 } as Response;
      const type = Buffer.from(u.searchParams.get('dns')!, 'base64url').readUInt16BE(Buffer.from(u.searchParams.get('dns')!, 'base64url').length - 4);
      const body = type === 1 ? answer(name, 1, [[1, 2, 3, 4]]) : answer(name, 28, []);
      return { ok: true, status: 200, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length) } as Response;
    }) as unknown as typeof fetch;
    const sys: string[] = [];
    const lookup = createDohLookup({ servers: () => servers, fetchFn, fallback: (h, _o, cb) => (sys.push(h), cb(null, '9.9.9.9', 4)) });
    const run = (h: string, o: unknown = {}) => new Promise<unknown[]>((r) => lookup(h, o, (...a) => r(a)));
    expect(await run('fapi.binance.com')).toEqual([null, '1.2.3.4', 4]);
    expect(await run('fapi.binance.com', { all: true })).toEqual([null, [{ address: '1.2.3.4', family: 4 }]]);
    expect(asked.filter((n) => n === 'fapi.binance.com')).toHaveLength(2); // A + AAAA once, then cached
    expect(await run('trademax')).toEqual([null, '9.9.9.9', 4]); // Docker service name
    expect(await run('cloudflare-dns.com')).toEqual([null, '9.9.9.9', 4]); // the resolver itself
    expect(await run('down.example')).toEqual([null, '9.9.9.9', 4]); // DoH failed → system resolver
    servers = undefined;
    expect(await run('api.bybit.com')).toEqual([null, '9.9.9.9', 4]);
    expect(sys).toEqual(['trademax', 'cloudflare-dns.com', 'down.example', 'api.bybit.com']);
  });
});

function parseQName(b: Buffer): string {
  const out: string[] = [];
  for (let i = 12; b[i]; i += b[i] + 1) out.push(b.subarray(i + 1, i + 1 + b[i]).toString());
  return out.join('.');
}
