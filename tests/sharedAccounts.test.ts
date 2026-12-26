// @vitest-environment node
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { FinnhubRelay, finnhubCandleUrl } from '../server/finnhub';
import { createIpcMain } from '../server/electronShim';
import { createSender } from '../server/ipcRouter';
import { withVerifiedEmail } from '../server/sso';
import { StateStore } from '../server/state';
import { UserRegistry } from '../server/userRegistry';
import { createWorkspace, isAdmin, isPrimaryAdmin, LayeredState, noteWorkspaceEmail, readWorkspaceInfo, workspaceAccess, workspaceKeyFor } from '../server/workspaces';

const require = createRequire(import.meta.url);
const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tmshared-'));
  dirs.push(d);
  return d;
};
const closers: Array<() => void> = [];
afterEach(() => {
  for (const c of closers.splice(0)) c();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  vi.unstubAllGlobals();
});
const user = (username: string, email?: string, verified = true) => withVerifiedEmail({ username, email, roles: [] }, verified);
const none = () => undefined;

describe('access by e-mail needs a verified e-mail', () => {
  const cfg = { allowed: ['bob@x.com', 'carl'], admins: ['boss@x.com'], disabled: ['blocked@x.com'] };
  const why = (u: ReturnType<typeof user>) => workspaceAccess(u, true, cfg, none, () => undefined);

  it('a typed-in address opens nothing; a verified one, or a listed username, does', () => {
    expect(why(user('eve', 'boss@x.com', false))).toMatch(/not verified/);
    expect(why(user('eve', 'bob@x.com', false))).toMatch(/not verified/);
    expect(isAdmin(user('eve', 'boss@x.com', false), cfg, none)).toBe(false);
    expect(isPrimaryAdmin(user('eve', 'boss@x.com', false), cfg, none)).toBe(false);
    expect(why(user('bob', 'Bob@x.com'))).toBeUndefined();
    expect(isPrimaryAdmin(user('boss', 'boss@x.com'), cfg, none)).toBe(true);
    expect(why(user('carl', 'whatever@y.com', false))).toBeUndefined();
    expect(why(user('eve', 'eve@y.com'))).toMatch(/not on its list/);
  });

  it('a username that is someone’s address counts only with that address verified', () => {
    expect(why(user('bob@x.com', 'eve@y.com'))).toMatch(/not verified/);
    expect(why(user('bob@x.com'))).toMatch(/not verified/);
    expect(why(user('bob@x.com', 'bob@x.com'))).toBeUndefined();
  });

  it('a blocked address stays blocked, verified or not; the owner keeps their server', () => {
    expect(why(user('carl', 'blocked@x.com', false))).toMatch(/blocked/);
    const mine = { allowed: [], admins: [] };
    expect(workspaceAccess(user('me@x.com', 'me@x.com', false), false, mine, () => 'me@x.com', () => undefined)).toBeUndefined();
    expect(isPrimaryAdmin(user('me@x.com', 'me@x.com', false), mine, () => 'me@x.com')).toBe(true);
    expect(isAdmin(user('eve', 'me@x.com', false), mine, () => 'me@x.com')).toBe(false);
  });

  it('Users page entries follow the same rule', () => {
    const r = new UserRegistry(path.join(tmp(), 'users.json'));
    r.upsert({ id: 'bob@x.com', role: 'admin' }, true);
    expect(r.isListedAdmin(user('eve', 'bob@x.com', false))).toBe(false);
    expect(r.isListedAdmin(user('bob@x.com', 'eve@y.com'))).toBe(false);
    expect(r.isListedAdmin(user('bob', 'bob@x.com'))).toBe(true);
  });
});

describe('which folder belongs to a listed user', () => {
  it('finds the workspace by username, then by verified e-mail, never by an unverified one', () => {
    const d = tmp();
    createWorkspace(path.join(d, 'bob'), 'Bob desk', 'bob');
    expect(workspaceKeyFor(d, 'bob@x.com')).toBe('bob@x.com'); // not known to be theirs
    noteWorkspaceEmail(path.join(d, 'bob'), 'bob@x.com');
    expect(workspaceKeyFor(d, 'bob@x.com')).toBe('bob');
    expect(workspaceKeyFor(d, 'BOB')).toBe('bob');
    fs.mkdirSync(path.join(d, 'eve'));
    fs.writeFileSync(path.join(d, 'eve', 'workspace.json'), JSON.stringify({ name: 'E', username: 'eve', email: 'ann@x.com' })); // recorded before the check
    expect(readWorkspaceInfo(path.join(d, 'eve'))?.email).toBeUndefined();
    expect(workspaceKeyFor(d, 'ann@x.com')).toBe('ann@x.com');
  });
});

describe('the shared Finnhub key', () => {
  it('is never in a member’s settings, also not one copied earlier', () => {
    const d = tmp();
    const admin = new StateStore(path.join(d, 'a.json'), 1);
    admin.apply({ set: { 'trademax.finnhubKey': 'SECRET', 'trademax.theme': 'dark' } });
    fs.writeFileSync(path.join(d, 'u.json'), JSON.stringify({ rev: 1, items: { 'trademax.finnhubKey': 'SECRET' } }));
    const w = new LayeredState(new StateStore(path.join(d, 'u.json'), 1), admin, path.join(d, 'removed.json'));
    expect(JSON.stringify(w.snapshot())).not.toContain('SECRET');
    expect(w.get('trademax.finnhubKey')).toBeUndefined();
    expect(w.apply({ set: { 'trademax.finnhubKey': 'x' } }).rejected).toEqual(['trademax.finnhubKey']);
    w.dispose();
    admin.dispose();
  });

  it('candles: only the two candle addresses, the key added by the server', () => {
    const u = new URL(finnhubCandleUrl('/xrest/finnhub/api/v1/stock/candle?symbol=AAPL&resolution=5&from=1&to=2&token=mine&x=1', 'K')!);
    expect(u.origin + u.pathname).toBe('https://finnhub.io/api/v1/stock/candle');
    expect(Object.fromEntries(u.searchParams)).toEqual({ symbol: 'AAPL', resolution: '5', from: '1', to: '2', token: 'K' });
    expect(finnhubCandleUrl('/xrest/finnhub/api/v1/webhook/list', 'K')).toBeNull();
    expect(finnhubCandleUrl('/xrest/finnhub/api/v1/stock/candle/../../user', 'K')).toBeNull();
    expect(finnhubCandleUrl('/xrest/htx/x', 'K')).toBeUndefined();
  });

  async function rig(accept = true) {
    const wss = new WebSocketServer({ noServer: true });
    const upstream = http.createServer();
    const seen: string[] = [];
    const ups: WebSocket[] = [];
    upstream.on('upgrade', (req, s, h) => {
      if (!accept) return void s.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
      wss.handleUpgrade(req, s, h, (ws) => {
        ups.push(ws);
        ws.on('message', (m) => seen.push(m.toString()));
      });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    const keys: string[] = [];
    const relay = new FinnhubRelay({ connect: (k) => (keys.push(k), new WebSocket(`ws://127.0.0.1:${(upstream.address() as AddressInfo).port}`)) });
    let allowed = true;
    const server = http.createServer();
    server.on('upgrade', (req, s, h) => void relay.upgrade(req, s, h, req.url === '/nokey' ? undefined : 'SECRET', String(req.headers['x-user'] ?? 'a'), () => allowed));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const open = (who = 'a', p = '/') =>
      new Promise<{ ws: WebSocket; got: Array<{ type: string; msg?: string; data?: Array<{ s: string }> }> }>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}${p}`, { headers: { 'x-user': who } });
        const got: never[] = [];
        ws.on('message', (m) => (got as unknown[]).push(JSON.parse(m.toString())));
        ws.on('open', () => resolve({ ws, got }));
        ws.on('error', reject);
        closers.push(() => ws.terminate());
      });
    closers.push(() => (relay.stop(), upstream.close(), server.close()));
    return { open, seen, ups, keys, deny: () => (allowed = false) };
  }
  const until = (f: () => boolean) => vi.waitFor(() => expect(f()).toBe(true), { timeout: 4000, interval: 10 });
  const sub = (s: string, type = 'subscribe') => JSON.stringify({ type, symbol: s });

  it('all pages share one connection; each gets only its own symbols; a symbol ends with its last page', async () => {
    const r = await rig();
    const a = await r.open('a');
    const b = await r.open('b');
    expect(r.keys).toEqual(['SECRET']);
    a.ws.send(sub('AAPL'));
    b.ws.send(sub('AAPL'));
    b.ws.send(sub('MSFT'));
    await until(() => r.seen.length === 2);
    expect(r.seen.map((x) => JSON.parse(x).symbol).sort()).toEqual(['AAPL', 'MSFT']);
    r.ups[0].send(JSON.stringify({ type: 'trade', data: [{ s: 'AAPL', p: 1 }, { s: 'MSFT', p: 2 }] }));
    await until(() => a.got.length === 1 && b.got.length === 1);
    expect(a.got[0].data!.map((x) => x.s)).toEqual(['AAPL']);
    expect(b.got[0].data!.map((x) => x.s)).toEqual(['AAPL', 'MSFT']);
    b.ws.close();
    await until(() => r.seen.length === 3);
    expect(JSON.parse(r.seen[2])).toEqual({ type: 'unsubscribe', symbol: 'MSFT' });
  });

  it('one user cannot use up the key: symbols are limited per user, over all their pages', async () => {
    const r = await rig();
    const a = await r.open('a');
    const a2 = await r.open('a');
    const b = await r.open('b');
    for (let i = 0; i < 20; i++) a.ws.send(sub(`S${i}`));
    await until(() => r.seen.length === 20);
    a2.ws.send(sub('MORE'));
    await until(() => a2.got.length === 1);
    expect(a2.got[0].type).toBe('error');
    b.ws.send(sub('OTHER'));
    await until(() => r.seen.length === 21);
    expect(JSON.parse(r.seen[20]).symbol).toBe('OTHER');
  });

  it('refused: no right, no key saved, or a key Finnhub does not accept', async () => {
    const bad = await rig(false);
    await expect(bad.open()).rejects.toThrow('502');
    const r = await rig();
    await expect(r.open('a', '/nokey')).rejects.toThrow('409');
    r.deny();
    await expect(r.open()).rejects.toThrow('403');
  });
});

describe('one user’s work on the shared server', () => {
  it('archive progress goes only to the page that asked; one load per user', async () => {
    let release: (() => void) | undefined;
    vi.stubGlobal('fetch', () => new Promise((_r, reject) => (release = () => reject(new Error('offline')))));
    const ipc = createIpcMain();
    const all = vi.fn();
    require('../electron/tradeArchive.cjs').registerTradeArchive(ipc, { cacheDir: tmp(), send: all });
    const a: unknown[] = [];
    const b: unknown[] = [];
    const pa = createSender(1, 'tab', (m) => a.push(m), 'ann');
    const pa2 = createSender(2, 'tab', () => undefined, 'ann');
    createSender(3, 'tab', (m) => b.push(m), 'bob');
    const load = ipc.handlers.get('archive-load')!;
    const req = { venue: 'binance', symbol: 'BTCUSDT', tfMs: 60_000, rowSize: 10, days: 1 };
    const job = load({ sender: pa }, req);
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(a[0]).toMatchObject({ t: 'event', ch: 'archive-progress' });
    expect(await load({ sender: pa2 }, req)).toMatchObject({ error: expect.stringMatching(/already loading/) });
    release?.();
    await job;
    expect(all).not.toHaveBeenCalled();
    expect(b).toEqual([]);
  });

  it('CCXT feeds: a user reaches their own limit, others still connect; a closed page frees its feeds', async () => {
    const ccxt = require('../electron/ccxtFeeds.cjs');
    const ipc = createIpcMain();
    ccxt.registerCcxt(ipc, { send: () => undefined, resolveHost: async () => { throw new Error('offline'); }, maxFeeds: 3, maxPerOwner: 2 });
    closers.push(() => ccxt.stopAll());
    const page = (id: number, owner: string) => createSender(id, 'tab', () => undefined, owner);
    const [a1, a2, b, c] = [page(1, 'ann'), page(2, 'ann'), page(3, 'bob'), page(4, 'cid')];
    const start = (sender: unknown, sid: string) => ipc.handlers.get('ccxt-start')!({ sender }, { exchange: ex, sid, symbol: 'BTC/USDT' });
    const ex = Object.keys(ccxt.VENUES ?? { kucoin: 1 })[0];
    expect(start(a1, 't-a1')).toEqual({ ok: true });
    expect(start(a2, 't-a2')).toEqual({ ok: true });
    expect(start(a2, 't-a3')).toMatchObject({ error: expect.stringMatching(/close some first/) });
    expect(start(b, 't-b1')).toEqual({ ok: true });
    expect(start(c, 't-c1')).toMatchObject({ error: expect.stringMatching(/no free CCXT/) });
    a1.destroy();
    expect(start(a2, 't-a3')).toEqual({ ok: true });
  });
});
