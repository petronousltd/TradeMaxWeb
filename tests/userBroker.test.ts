import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { createIpcMain, createSafeStorage } from '../server/electronShim';
import { createUserBrokerStore, LIVE_CONFIRM, registerUserBroker, slotProblem, type Fetcher } from '../server/userBroker';
import { RIGHT_CHANNELS, ALL_RIGHTS, refusedByRights } from '../server/userRegistry';
import { ticketOrder } from '../src/ui/alpacaAccountMount';
import { attachBrokerIfConfigured } from '../src/exec/brokers';
import type { BrokerTransport } from '../src/exec/brokers/types';

const req = createRequire(import.meta.url);
const alpacaCjs = req('../electron/brokers/alpaca.cjs') as { buildRequest: Parameters<typeof registerUserBroker>[0]['buildRequest'] };
const safe = createSafeStorage(Buffer.alloc(32, 7));
const PK = 'PKTESTPAPER0001';
const AK = 'AKTESTLIVE00002';
const SECRET = 'secretsecretsecret1234';

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-'));
  const ipc = createIpcMain();
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
  const fetch: Fetcher = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    return { status: 200, text: async () => '{"ok":true}' };
  };
  registerUserBroker({ ipc, safe, userData: dir, buildRequest: alpacaCjs.buildRequest, fetch, log: () => undefined });
  const call = (ch: string, ...a: unknown[]) => Promise.resolve().then(() => ipc.handlers.get(ch)!({ sender: null } as never, ...a));
  return { dir, ipc, call, calls };
}

describe('per-user Alpaca account (server/userBroker)', () => {
  it('keeps paper and real-money keys apart and never returns a secret', async () => {
    const s = setup();
    const v = (await s.call('user-broker-save', 'alpaca', { paper: { keyId: PK, secretKey: SECRET }, live: { keyId: AK, secretKey: SECRET } })) as Record<string, unknown>;
    expect(v).toMatchObject({ environment: 'paper', liveEnabled: false, hasKeyId: true, paper: { set: true, hint: 'PK…0001' }, live: { set: true, hint: 'AK…0002' } });
    const raw = fs.readFileSync(path.join(s.dir, 'broker-accounts.json'), 'utf8');
    expect(raw).not.toContain(PK);
    expect(raw).not.toContain(SECRET);
    expect(JSON.stringify(await s.call('user-broker-settings', 'alpaca'))).not.toContain(SECRET);
  });

  it('refuses a live key in the paper slot and a paper key in the live slot', async () => {
    expect(slotProblem('paper', AK, SECRET)).toMatch(/LIVE key/);
    expect(slotProblem('live', PK, SECRET)).toMatch(/PAPER key/);
    expect(slotProblem('paper', 'short', SECRET)).toMatch(/key id/);
    const s = setup();
    await expect(s.call('user-broker-save', 'alpaca', { paper: { keyId: AK, secretKey: SECRET } })).rejects.toThrow(/LIVE key/);
  });

  it('real money needs live keys, the typed opt-in and the switch; requests go to the active host with its keys', async () => {
    const s = setup();
    await s.call('user-broker-save', 'alpaca', { paper: { keyId: PK, secretKey: SECRET }, live: { keyId: AK, secretKey: SECRET } });
    await expect(s.call('user-broker-save', 'alpaca', { active: 'live' })).rejects.toThrow(/allow real-money/);
    await expect(s.call('user-broker-save', 'alpaca', { liveEnabled: true })).rejects.toThrow(new RegExp(LIVE_CONFIRM));
    // Paper first: the order goes to paper-api with the paper key.
    await s.call('user-broker-request', 'alpaca', { method: 'POST', path: '/v2/orders', body: { symbol: 'AAPL' } });
    expect(new URL(s.calls[0].url).hostname).toBe('paper-api.alpaca.markets');
    expect(s.calls[0].headers['APCA-API-KEY-ID']).toBe(PK);
    await s.call('user-broker-save', 'alpaca', { liveEnabled: true, confirm: LIVE_CONFIRM, active: 'live' });
    await s.call('user-broker-request', 'alpaca', { method: 'GET', path: '/v2/account' });
    expect(new URL(s.calls[1].url).hostname).toBe('api.alpaca.markets');
    expect(s.calls[1].headers['APCA-API-KEY-ID']).toBe(AK);
    // Turning the opt-in off falls back to paper.
    const v = (await s.call('user-broker-save', 'alpaca', { liveEnabled: false })) as { environment: string };
    expect(v.environment).toBe('paper');
  });

  it('refuses paths outside the Alpaca allow-list, other brokers, and missing keys', async () => {
    const s = setup();
    await s.call('user-broker-save', 'alpaca', { paper: { keyId: PK, secretKey: SECRET } });
    const r = (await s.call('user-broker-request', 'alpaca', { method: 'POST', path: '/v2/account/configurations' })) as { status: number; body: string };
    expect(r.status).toBe(0);
    expect(r.body).toMatch(/not allowed/);
    expect(s.calls).toHaveLength(0);
    await expect(s.call('user-broker-settings', 'deriv')).rejects.toThrow(/only Alpaca/);
    const nk = setup();
    const r2 = (await nk.call('user-broker-request', 'alpaca', { method: 'GET', path: '/v2/account' })) as { status: number; body: string };
    expect(r2.status).toBe(0);
    expect(nk.calls).toHaveLength(0);
  });

  it('the admin store writes the same user file with the same checks', async () => {
    const s = setup();
    const admin = createUserBrokerStore({ safe, userData: s.dir, log: () => undefined });
    admin.save({ paper: { keyId: PK, secretKey: SECRET } }, 'admin');
    expect(() => admin.save({ liveEnabled: true })).toThrow(/REAL MONEY/);
    expect(((await s.call('user-broker-settings', 'alpaca')) as { paper: { set: boolean } }).paper.set).toBe(true);
  });

  it('the trading right covers saving keys and sending requests', () => {
    expect(RIGHT_CHANNELS.trading).toEqual(['user-broker-save', 'user-broker-request']);
    expect(refusedByRights('user-broker-request', { ...ALL_RIGHTS, trading: false })).toBe('trading');
    expect(refusedByRights('user-broker-request', ALL_RIGHTS)).toBeUndefined();
  });
});

describe('manual order ticket', () => {
  it('builds market, limit and bracket orders', () => {
    expect(ticketOrder({ symbol: 'aapl', side: 'buy', qty: 5, type: 'market', tif: 'day' }, 1)).toEqual({ body: { symbol: 'AAPL', qty: '5', side: 'buy', type: 'market', time_in_force: 'day', client_order_id: 'tm-manual-1' } });
    const b = ticketOrder({ symbol: 'SPY', side: 'buy', qty: 2, type: 'limit', limit: 500, tif: 'gtc', sl: 490, tp: 520 }, 1);
    expect(b).toMatchObject({ body: { limit_price: '500.00', order_class: 'bracket', stop_loss: { stop_price: '490.00' }, take_profit: { limit_price: '520.00' } } });
    expect(ticketOrder({ symbol: 'SPY', side: 'sell', qty: 2, type: 'stop', stop: 480, tif: 'day', sl: 490 }, 1)).toMatchObject({ body: { order_class: 'oto', stop_price: '480.00' } });
    expect(ticketOrder({ symbol: 'BTC/USD', side: 'buy', qty: 0.01, type: 'limit', limit: 60000, tif: 'day' }, 1)).toMatchObject({ body: { time_in_force: 'gtc', qty: '0.01' } });
  });
  it('refuses bad tickets', () => {
    expect(ticketOrder({ symbol: '', side: 'buy', qty: 1, type: 'market', tif: 'day' })).toHaveProperty('error');
    expect(ticketOrder({ symbol: 'AAPL', side: 'buy', qty: 0, type: 'market', tif: 'day' })).toHaveProperty('error');
    expect(ticketOrder({ symbol: 'AAPL', side: 'buy', qty: 1, type: 'limit', tif: 'day' })).toHaveProperty('error');
    expect(ticketOrder({ symbol: 'AAPL', side: 'buy', qty: 1, type: 'limit', limit: 100, sl: 101, tif: 'day' })).toMatchObject({ error: expect.stringMatching(/below/) });
    expect(ticketOrder({ symbol: 'AAPL', side: 'buy', qty: 1.5, type: 'market', sl: 90, tif: 'day' })).toMatchObject({ error: expect.stringMatching(/whole shares/) });
    expect(ticketOrder({ symbol: 'BTC/USD', side: 'buy', qty: 1, type: 'market', sl: 1, tif: 'day' })).toHaveProperty('error');
  });
});

describe('web: broker attach uses only the user’s own account', () => {
  const fakeFeed = () => ({ symbol: 'AAPL', start() {}, stop() {}, onTrade() {} });
  it('alpaca attaches on the own-account transport and marks the link', async () => {
    const own: BrokerTransport = {
      request: async () => ({ status: 0, body: '' }),
      open: () => {
        throw new Error('x');
      },
      settings: async () => ({ environment: 'paper', hasKeyId: true, hasSecretKey: true }),
    };
    const feed = fakeFeed() as { bridge?: { ownAccount: boolean } };
    const label = await attachBrokerIfConfigured(feed as never, 'alpaca', { web: true, transport: own });
    expect(label).toMatch(/your paper account/);
    expect(feed.bridge?.ownAccount).toBe(true);
  });
  it('other brokers are not attached in the web version without an explicit transport', async () => {
    expect(await attachBrokerIfConfigured(fakeFeed() as never, 'deriv', { web: true })).toBeUndefined();
  });
});
