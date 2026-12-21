// London Strategic Edge connector: symbol mapping, CSV / tick parsing, the feed's connect → auth → subscribe → ticks /
// history flow over a fake transport, and the main-process guard rails (key never leaves vendorNet, frame filter).
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Trade } from '../src/core/types';
import { catalogEntry } from '../src/feeds/health';
import { createFeed, normalizeSymbol } from '../src/feeds/registry';
import { VendorConnHandlers, VendorTransport } from '../src/feeds/vendors/common';
import { isVendorKind, vendorPickerSymbols, vendorRowSize } from '../src/feeds/vendors';
import { LseFeed, lseExportPath, lseGuess, lseKey, parseLseCsv, parseLsePairs, parseLseTick, pickLsePair, testLse } from '../src/feeds/vendors/lse';

const require = createRequire(import.meta.url);
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('London Strategic Edge — symbols and parsing', () => {
  it('maps typed symbols to LSE markets, lookup symbols and sockets', () => {
    expect(lseGuess('EURUSD')).toEqual({ markets: ['forex'], symbol: 'EUR_USD', socket: 'main' });
    expect(lseGuess('eur/usd').symbol).toBe('EUR_USD');
    expect(lseGuess('XAUUSD')).toEqual({ markets: ['forex', 'commodities'], symbol: 'XAU_USD', socket: 'main' });
    expect(lseGuess('GOLD').symbol).toBe('XAU_USD');
    expect(lseGuess('BTC/USD')).toEqual({ markets: ['crypto'], symbol: 'BTCUSDT', socket: 'london' });
    expect(lseGuess('BTCUSDT')).toMatchObject({ markets: ['crypto'], socket: 'london' });
    expect(lseGuess('VOD.L')).toEqual({ markets: ['uk_stocks'], symbol: 'VOD.L', socket: 'london' });
    expect(lseGuess('ASML.EU').markets).toEqual(['eu_stocks']);
    expect(lseGuess('ESZ6').markets).toEqual(['futures', 'cme']);
    expect(lseGuess('AAPL')).toEqual({ markets: ['us_stocks'], symbol: 'AAPL', socket: 'main' });
    expect(lseGuess('commodities:xau_usd')).toEqual({ markets: ['commodities'], symbol: 'XAU_USD', socket: 'main' });
    expect(lseKey('BTC/USD')).toBe(lseKey('BTCUSDT'));
    expect(lseKey('EUR/USD')).toBe(lseKey('EUR_USD'));
    expect(vendorRowSize('lse', 'EUR_USD')).toBe(0.0001);
    expect(vendorRowSize('lse', 'USDJPY')).toBe(0.01);
    expect(vendorRowSize('lse', 'XAUUSD')).toBe(0.1);
    expect(vendorRowSize('lse', 'ESZ6')).toBe(0.25);
  });

  it('is a vendor kind in the feed catalog, with presets, a default symbol and a registry feed', () => {
    expect(isVendorKind('lse')).toBe(true);
    expect(catalogEntry('lse')).toMatchObject({ group: 'data-vendor' });
    expect(catalogEntry('lse')!.notes).toMatch(/own use only/);
    expect(vendorPickerSymbols('lse').map((s) => s.symbol)).toEqual(expect.arrayContaining(['EUR_USD', 'XAU_USD', 'BTCUSDT', 'AAPL', 'VOD.L']));
    expect(normalizeSymbol('lse', '')).toBe('EUR_USD');
    expect(createFeed('lse', 'EUR_USD')).toBeInstanceOf(LseFeed);
  });

  it('parses the candle CSV (UTC "YYYY-MM-DD HH:MM:SS", open-stamped) and skips bad rows', () => {
    const csv = 'time,open,high,low,close,volume,trades\n2026-10-01 04:03:00,1.1,1.2,1.0,1.15,5,2\n2026-10-01 04:02:00,1.0,1.1,0.9,1.05,0,0\nbad,1,1,1,1,1,1\n';
    expect(parseLseCsv(csv)).toEqual([
      { t: Date.UTC(2026, 9, 1, 4, 2), o: 1.0, h: 1.1, l: 0.9, c: 1.05, v: 0 },
      { t: Date.UTC(2026, 9, 1, 4, 3), o: 1.1, h: 1.2, l: 1.0, c: 1.15, v: 5 },
    ]);
    expect(parseLseCsv('{"code":"key-unknown"}')).toEqual([]);
    const p = new URLSearchParams(lseExportPath({ market: 'forex', symbol: 'EUR_USD', fromMs: Date.UTC(2026, 9, 1), toMs: Date.UTC(2026, 9, 2, 12, 30) }).split('?')[1]);
    expect(Object.fromEntries(p)).toEqual({ market: 'forex', symbol: 'EUR_USD', timeframe: '1m', from: '2026-10-01 00:00:00', to: '2026-10-02 12:30:00', format: 'csv', adjusted: '1', data: 'candles' });
  });

  it('parses ticks (ISO ts, mid when only a quote) and /v3/pairs answers', () => {
    expect(parseLseTick({ type: 'tick', symbol: 'EUR/USD', price: 1.08, bid: 1.0799, ask: 1.0801, volume: 3, ts: '2026-06-04T16:32:00Z' })).toEqual({ symbol: 'EUR/USD', price: 1.08, bid: 1.0799, ask: 1.0801, volume: 3, ts: Date.UTC(2026, 5, 4, 16, 32) });
    expect(parseLseTick({ symbol: 'X', bid: 10, ask: 12 }, 5)).toMatchObject({ price: 11, ts: 5 });
    expect(parseLseTick({ symbol: 'X' })).toBeUndefined();
    const list = parseLsePairs('{"pairs":[{"symbol":"XAU_USD","name":"XAU/USD","pair_id":7},{"symbol":"XAG_USD","name":"XAG/USD"}]}');
    expect(pickLsePair('XAUUSD', list)).toEqual({ symbol: 'XAU_USD', name: 'XAU/USD', market: undefined });
    expect(parseLsePairs('[{"symbol":"AAPL"}]')).toEqual([{ symbol: 'AAPL', name: undefined, market: undefined }]);
  });
});

interface FakeConn {
  vendor: string;
  channel: string;
  h: VendorConnHandlers;
  writes: string[];
  closed: boolean;
}
function fake(cfg: Record<string, string | number | boolean | undefined>, rest: (path: string) => { status: number; body: string }) {
  const conns: FakeConn[] = [];
  const requests: string[] = [];
  const t: VendorTransport = {
    open(vendor, channel, h) {
      const c: FakeConn = { vendor, channel, h, writes: [], closed: false };
      conns.push(c);
      return { write: (d) => c.writes.push(String(d)), close: () => (c.closed = true) };
    },
    request: async (vendor, path) => {
      requests.push(`${vendor} ${path}`);
      return rest(path);
    },
    settings: async () => cfg,
  };
  return { t, conns, requests };
}

describe('LseFeed', () => {
  it('looks the symbol up, waits for the auth reply, subscribes by display name, streams ticks and backfills 1m candles', async () => {
    const now = Date.UTC(2026, 11, 21, 12, 0, 30);
    const { t, conns, requests } = fake({ hasApiKey: true, histDays: 1 }, (p) =>
      p.startsWith('/v3/pairs')
        ? { status: 200, body: '{"pairs":[{"symbol":"XAU_USD","name":"XAU/USD"}]}' }
        : { status: 200, body: 'time,open,high,low,close,volume,trades\n2026-12-21 11:58:00,2650,2651,2649,2650.5,10,4\n' },
    );
    const f = new LseFeed('XAUUSD', 0.1, t, { now: () => now, pingMs: 1_000_000 });
    const trades: Trade[] = [];
    const status: string[] = [];
    let hist: number | undefined;
    f.onTrade((x) => trades.push(x));
    f.onStatus((s) => status.push(s));
    f.bridge.onHistory((h) => (hist = h.candles.length));
    f.start();
    await flush();
    await flush();
    expect(requests[0]).toBe('lse /v3/pairs?market=forex&q=XAU&limit=25');
    expect(conns).toHaveLength(1);
    expect(conns[0]).toMatchObject({ vendor: 'lse', channel: 'ws' });
    conns[0].h.onState('open');
    expect(conns[0].writes).toEqual([]); // the main process sends the auth frame, not the page
    conns[0].h.onData('{"type":"welcome"}\n{"type":"authenticated","tier":"free","symbols":10}');
    expect(conns[0].writes).toEqual(['{"action":"subscribe","symbol":"XAU/USD"}']);
    expect(status).toContain('live');
    conns[0].h.onData(JSON.stringify({ type: 'tick', symbol: 'XAU/USD', price: 2651, bid: 2650.8, ask: 2651, volume: 2, ts: '2026-12-21T12:00:31Z' }));
    conns[0].h.onData(JSON.stringify({ type: 'tick', symbol: 'XAU/USD', price: 2650.8, bid: 2650.8, ask: 2651, ts: '2026-12-21T12:00:32Z' }));
    conns[0].h.onData(JSON.stringify({ type: 'tick', symbol: 'EUR/USD', price: 1.08, ts: '2026-12-21T12:00:33Z' })); // other symbol
    expect(trades.map((x) => [x.price, x.size, x.side])).toEqual([
      [2651, 2, 'buy'],
      [2650.8, 1, 'sell'],
    ]);
    await flush();
    await flush();
    const exp = new URLSearchParams(requests[1].split('?')[1]);
    expect([exp.get('market'), exp.get('symbol'), exp.get('timeframe'), exp.get('from'), exp.get('to')]).toEqual(['forex', 'XAU_USD', '1m', '2026-12-20 12:00:00', '2026-12-21 12:00:00']);
    expect(hist).toBe(1);
    f.stop();
    expect(conns[0].closed).toBe(true);
  });

  it('crypto goes to the London socket; a bad key or a fatal socket error stops without retrying', async () => {
    const a = fake({ hasApiKey: true, histDays: 0 }, () => ({ status: 404, body: '' }));
    const f = new LseFeed('BTCUSDT', 1, a.t);
    f.start();
    await flush();
    await flush();
    expect(a.conns[0].channel).toBe('stream');
    a.conns[0].h.onData('{"type":"authenticated"}');
    expect(a.conns[0].writes[0]).toBe('{"action":"subscribe","symbol":"BTC/USD"}');
    const st: string[] = [];
    f.onStatus((s, d) => st.push(`${s} ${d ?? ''}`));
    a.conns[0].h.onData('{"type":"error","code":"QUOTA_EXCEEDED","message":"daily rows used up"}');
    expect(st.at(-1)).toMatch(/^error London Strategic Edge: daily rows used up \(QUOTA_EXCEEDED\)/);
    f.stop();

    const b = fake({ hasApiKey: true }, () => ({ status: 401, body: '{"code":"key-unknown","message":"unknown key"}' }));
    const g = new LseFeed('AAPL', 0.01, b.t);
    const st2: string[] = [];
    g.onStatus((s, d) => st2.push(`${s} ${d ?? ''}`));
    g.start();
    await flush();
    await flush();
    expect(st2.at(-1)).toMatch(/^error London Strategic Edge: API key rejected — unknown key \(key-unknown\)/);
    expect(b.conns).toHaveLength(0);
    g.stop();

    const c = fake({ hasApiKey: false }, () => ({ status: 200, body: '' }));
    const h = new LseFeed('AAPL', 0.01, c.t);
    const st3: string[] = [];
    h.onStatus((s, d) => st3.push(`${s} ${d ?? ''}`));
    h.start();
    await flush();
    expect(st3.at(-1)).toMatch(/^error .*API key not set/);
    h.stop();
  });

  it('Test button reads /v3/markets', async () => {
    const ok = fake({}, () => ({ status: 200, body: '{"markets":[{"market":"forex"},{"market":"us_stocks"}]}' }));
    expect(await testLse(ok.t)).toBe('OK — London Strategic Edge accepted the key (markets: forex, us_stocks).');
    const bad = fake({}, () => ({ status: 403, body: '{"code":"plan-ended","message":"plan ended"}' }));
    expect(await testLse(bad.t)).toMatch(/plan does not include this — plan ended/);
  });
});

describe('vendorNet — London Strategic Edge guard rails', () => {
  const { createVendorNet, lseClientFrame, SCHEMA } = require('../electron/vendorNet.cjs');
  it('the page may only send subscribe / unsubscribe / ping frames (never an auth frame or extra fields)', () => {
    expect(lseClientFrame('{"action":"subscribe","symbol":"EUR/USD"}')).toBe('{"action":"subscribe","symbol":"EUR/USD"}');
    expect(lseClientFrame('{"action":"ping"}')).toBe('{"action":"ping"}');
    expect(lseClientFrame('{"action":"auth","api_key":"x"}')).toBeUndefined();
    expect(lseClientFrame('{"action":"subscribe","symbol":"A","api_key":"x"}')).toBeUndefined();
    expect(lseClientFrame('{"action":"subscribe","symbol":"A\\"}"}')).toBeUndefined();
    expect(lseClientFrame('not json')).toBeUndefined();
  });

  it('stores the key sealed, shows only a flag, refuses foreign paths and a key in the URL', async () => {
    expect(SCHEMA.lse).toEqual({ fields: { histDays: 5 }, secrets: ['apiKey'] });
    const dir = mkdtempSync(join(tmpdir(), 'lse-'));
    const safeStorage = { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(`E:${s}`), decryptString: (b: Buffer) => b.toString().slice(2) };
    try {
      const vn = createVendorNet({ file: join(dir, 'v.json'), safeStorage, send: () => undefined });
      expect((await vn.request('lse', '/v3/markets')).body).toMatch(/API key not set/);
      expect(vn.save('lse', { apiKey: 'bad key with spaces' }).ok).toBe(false);
      expect(vn.save('lse', { histDays: 99 }).ok).toBe(false);
      expect(vn.save('lse', { apiKey: 'lse_live_ABCDEFGH12345678', histDays: 3 }).ok).toBe(true);
      expect(vn.view().lse).toEqual({ histDays: 3, hasApiKey: true });
      expect(readFileSync(join(dir, 'v.json'), 'utf8')).not.toContain('lse_live_ABCDEFGH12345678');
      for (const p of ['/v2/export', '/v3/../admin', '/v3/export?symbol=A&key=abc', 'https://evil.example/v3/markets', '/v3/markets#x'])
        expect(await vn.request('lse', p)).toEqual({ status: 0, body: 'invalid London Strategic Edge path' });
      expect(vn.open('c1', 'lse', 'fix')).toEqual({ ok: false, error: 'unsupported channel' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
