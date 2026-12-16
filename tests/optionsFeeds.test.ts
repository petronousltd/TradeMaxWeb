import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { enrichChain, finishChain, parseCboeChain, parseCboeHistory, parseKeyedChain, parseYahooChain, parseYahooHistory } from '../src/options/chain';
import { chartRoot, levelLines, matchChart, optionLevels } from '../src/options/chartLevels';

const require = createRequire(import.meta.url);
const feeds = require('../electron/optionsFeeds.cjs') as {
  optionsFeed(src: string, kind: string, sym: string, from: string, to: string, f: typeof fetch, creds?: (v: string) => unknown): Promise<{ source: string; body: string }>;
};

const NOW = Date.UTC(2026, 11, 15, 20, 0); // Tue 15 Dec 2026, 15:00 New York

describe('Cboe / Yahoo / keyed option feeds — parsing', () => {
  it('Cboe: keeps the standard roots, drops adjusted ones, and keeps SPXW over SPX on a shared date', () => {
    const body = JSON.stringify({
      data: {
        symbol: '^SPX',
        security_type: 'index',
        current_price: 6893.46,
        last_trade_time: '2026-12-15T16:14:59',
        options: [
          { option: 'SPXW261218C07000000', bid: 20.1, ask: 20.7, open_interest: 900, volume: 50, last_trade_price: 20.4 },
          { option: 'SPX261218C07000000', bid: 20.0, ask: 20.9, open_interest: 5000, volume: 5, last_trade_price: 0 },
          { option: 'SPX270115P06500000', bid: 60, ask: 61, open_interest: 1200, volume: 3 },
          { option: 'SPXO261218C07000000', bid: 1, ask: 2, open_interest: 1, volume: 0 },
          { option: 'B1SPX261218C07000000', bid: 1, ask: 2, open_interest: 1, volume: 0 },
          { option: 'SPXW261218P06000000', bid: 0, ask: 0, open_interest: 0, volume: 0 },
        ],
      },
    });
    const c = parseCboeChain('SPX', body, NOW);
    expect(c.spot).toBe(6893.46);
    expect(c.assetclass).toBe('index');
    expect(c.asOf).toBe(Date.UTC(2026, 11, 15, 21, 14, 59)); // 16:14:59 EST
    expect(c.contracts.map((x) => x.occ).sort()).toEqual(['SPX270115P06500000', 'SPXW261218C07000000']);
    const am = c.contracts.find((x) => x.occ.startsWith('SPX2701'))!;
    const pm = c.contracts.find((x) => x.occ.startsWith('SPXW'))!;
    // AM-settled monthly expires at the 09:30 open; PM weekly at the 16:00 close.
    expect(am.expiry).toBe(Date.UTC(2027, 0, 15, 14, 30));
    expect(pm.expiry).toBe(Date.UTC(2026, 11, 18, 21, 0));
    expect(pm.mark).toBeCloseTo(20.4, 6);
    expect(pm.last).toBe(20.4);
    expect(c.expiries).toEqual(['2026-12-18', '2027-01-15']);
  });

  it('Cboe: a stock chain uses its own root only (BRK.B → BRKB)', () => {
    const body = JSON.stringify({ data: { current_price: 480, options: [{ option: 'BRKB270115C00500000', bid: 5, ask: 5.2, open_interest: 10, volume: 1 }, { option: 'BRK261218C00500000', bid: 1, ask: 2, open_interest: 1, volume: 0 }] } });
    const c = parseCboeChain('BRK.B', body, NOW);
    expect(c.contracts.map((x) => x.occ)).toEqual(['BRKB270115C00500000']);
    expect(c.assetclass).toBe('stocks');
  });

  it('Yahoo: re-packed expiries → contracts with the quote time', () => {
    const body = JSON.stringify({
      quote: { regularMarketPrice: 327.68, regularMarketTime: 1797368401, quoteType: 'EQUITY' },
      chains: [
        { expirationDate: 1797638400, calls: [{ contractSymbol: 'AAPL261218C00330000', strike: 330, bid: 4.1, ask: 4.25, lastPrice: 4.2, volume: 1000, openInterest: 9000 }], puts: [{ contractSymbol: 'AAPL261218P00320000', strike: 320, bid: 2.5, ask: 2.6, lastPrice: 2.55, volume: 400, openInterest: 7000 }] },
      ],
    });
    const c = parseYahooChain('AAPL', body, NOW);
    expect(c.spot).toBe(327.68);
    expect(c.asOf).toBe(1797368401 * 1000);
    expect(c.contracts).toHaveLength(2);
    expect(c.contracts.find((x) => x.right === 'put')!.oi).toBe(7000);
  });

  it('keyed feeds: common shape, real-time flag and note', () => {
    const body = JSON.stringify({ spot: 687.1, asOf: NOW, realtime: true, note: 'Tradier (real-time with a brokerage account)', rows: [{ occ: 'SPY270115C00700000', bid: 10.1, ask: 10.2, last: 10.15, volume: 100, oi: 5000 }] });
    const c = parseKeyedChain('SPY', 'tradier', body, NOW);
    expect(c.source).toBe('tradier');
    expect(c.realtime).toBe(true);
    expect(c.contracts[0].strike).toBe(700);
    expect(c.contracts[0].mark).toBeCloseTo(10.15, 6);
  });

  it('finishChain drops expired series and solves IVs', () => {
    const body = JSON.stringify({ spot: 500, asOf: NOW, rows: [{ occ: 'SPY261211C00500000', bid: 1, ask: 1.1, oi: 1 }, { occ: 'SPY270115C00500000', bid: 14, ask: 14.4, oi: 100, volume: 10 }] });
    const c = finishChain(parseKeyedChain('SPY', 'polygon', body, NOW), 'SPY', NOW, '2027-03-01', 0.04, 0.01);
    expect(c.expiries).toEqual(['2027-01-15']);
    expect(c.contracts[0].iv).toBeGreaterThan(0.05);
    expect(c.contracts[0].iv).toBeLessThan(0.6);
    expect(() => finishChain(parseKeyedChain('SPY', 'polygon', JSON.stringify({ spot: 0, rows: [] }), NOW), 'SPY', NOW, '2027-03-01', 0.04, 0)).toThrow(/no last price/);
  });

  it('daily history from Cboe (index open 0 → close) and Yahoo', () => {
    const cb = parseCboeHistory(JSON.stringify({ data: [{ date: '2026-12-14', open: '0.000000', high: '7020', low: '6950', close: '6984.58', volume: '0.0' }, { date: '2026-12-15', open: 6990, high: 7025, low: 6893, close: 6893.46, volume: 0 }] }));
    expect(cb).toHaveLength(2);
    expect(cb[0].open).toBe(6984.58);
    expect(cb[1].close).toBe(6893.46);
    const yh = parseYahooHistory(JSON.stringify({ chart: { result: [{ timestamp: [1797345000, 1797431400], indicators: { quote: [{ open: [700, null], high: [702, 699], low: [696, 690], close: [697.43, 687.1], volume: [1e7, 2e7] }] } }] } }));
    expect(yh.map((b) => b.close)).toEqual([697.43, 687.1]);
    expect(yh[1].open).toBe(687.1);
  });
});

/** Fake fetch: answers by URL pattern; records every call. */
function fakeFetch(routes: Array<[RegExp, (url: string) => { status?: number; json?: unknown }]>) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const f = (async (url: string, init?: RequestInit) => {
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    const hit = routes.find(([re]) => re.test(url));
    const r = hit ? hit[1](url) : { status: 404 };
    const status = r.status ?? 200;
    const text = r.json !== undefined ? JSON.stringify(r.json) : '';
    return { ok: status >= 200 && status < 300, status, text: async () => text, headers: { get: () => null, getSetCookie: () => [] } };
  }) as unknown as typeof fetch;
  return { f, calls };
}

const creds = (store: Record<string, { fields?: Record<string, unknown>; secrets?: Record<string, string> }>) => (v: string) => {
  const e = store[v];
  if (!e) return { fields: {}, has: () => false, secret: () => '' };
  return { fields: e.fields ?? {}, has: (n: string) => !!e.secrets?.[n], secret: (n: string) => e.secrets?.[n] ?? '' };
};

describe('optionsFeeds.cjs — main-process feeds', () => {
  it('Cboe: index symbols get the "_" prefix; bad symbols and sources are refused before any request', async () => {
    const { f, calls } = fakeFetch([[/cdn\.cboe\.com/, () => ({ json: { data: { options: [] } } })]]);
    await feeds.optionsFeed('cboe', 'chain', 'spx', '', '', f);
    await feeds.optionsFeed('cboe', 'chain', 'SPY', '', '', f);
    expect(calls.map((c) => c.url)).toEqual(['https://cdn.cboe.com/api/global/delayed_quotes/options/_SPX.json', 'https://cdn.cboe.com/api/global/delayed_quotes/options/SPY.json']);
    await expect(feeds.optionsFeed('cboe', 'chain', '../x', '', '', f)).rejects.toThrow(/bad ticker/);
    await expect(feeds.optionsFeed('evil', 'chain', 'SPY', '', '', f)).rejects.toThrow(/unknown options source/);
    expect(calls).toHaveLength(2);
  });

  it('keyed feeds ask for a key instead of calling out', async () => {
    const { f, calls } = fakeFetch([]);
    for (const s of ['tradier', 'polygon', 'alpaca']) await expect(feeds.optionsFeed(s, 'chain', 'SPY', '2026-12-15', '2027-02-01', f, creds({}))).rejects.toThrow(/add your (key|secret)/);
    expect(calls).toHaveLength(0);
  });

  it('Tradier: Bearer token, live vs sandbox host, expiries in the window, rows re-packed', async () => {
    const { f, calls } = fakeFetch([
      [/\/v1\/markets\/quotes/, () => ({ json: { quotes: { quote: { last: 687.1, trade_date: NOW } } } })],
      [/\/options\/expirations/, () => ({ json: { expirations: { date: ['2026-12-11', '2027-01-15', '2028-01-21'] } } })],
      [/\/options\/chains/, () => ({ json: { options: { option: { symbol: 'SPY270115C00700000', bid: 10.1, ask: 10.2, last: 10.15, volume: 5, open_interest: 50 } } } })],
    ]);
    const r = await feeds.optionsFeed('tradier', 'chain', 'SPY', '2026-12-15', '2027-02-01', f, creds({ tradier: { fields: { environment: 'live' }, secrets: { token: 'tok_12345678' } } }));
    const j = JSON.parse(r.body);
    expect(j.realtime).toBe(true);
    expect(j.rows).toEqual([{ occ: 'SPY270115C00700000', bid: 10.1, ask: 10.2, last: 10.15, volume: 5, oi: 50 }]);
    expect(calls.every((c) => c.url.startsWith('https://api.tradier.com/') && c.headers.Authorization === 'Bearer tok_12345678')).toBe(true);
    expect(calls.filter((c) => /chains/.test(c.url))).toHaveLength(1); // only 2027-01-15 is in the window
    const sb = fakeFetch([[/./, (u) => ({ json: /quotes/.test(u) ? { quotes: { quote: { last: 1 } } } : /expirations/.test(u) ? { expirations: { date: '2027-01-15' } } : { options: { option: [] } } })]]);
    const r2 = await feeds.optionsFeed('tradier', 'chain', 'SPY', '2026-12-15', '2027-02-01', sb.f, creds({ tradier: { fields: { environment: 'sandbox' }, secrets: { token: 'tok_12345678' } } }));
    expect(JSON.parse(r2.body).realtime).toBe(false);
    expect(sb.calls.every((c) => c.url.startsWith('https://sandbox.tradier.com/'))).toBe(true);
  });

  it('Polygon: index underlying I:SPX, follows next_url only on api.polygon.io, flags delayed plans', async () => {
    const { f, calls } = fakeFetch([
      [/cursor=evil/, () => ({ json: { results: [] } })],
      [/cursor=2/, () => ({ json: { results: [{ details: { ticker: 'O:SPXW270115P06500000' }, last_quote: { bid: 60, ask: 61, timeframe: 'DELAYED' }, open_interest: 9 }], next_url: 'https://evil.example/v3?cursor=evil' } })],
      [/\/v3\/snapshot\/options\/I%3ASPX/, () => ({ json: { results: [{ details: { ticker: 'O:SPXW270115C07000000' }, last_quote: { bid: 50, ask: 51 }, day: { volume: 3 }, open_interest: 7, underlying_asset: { price: 6893.46, last_updated: NOW * 1e6 } }], next_url: 'https://api.polygon.io/v3/snapshot/options/I:SPX?cursor=2' } })],
    ]);
    const r = await feeds.optionsFeed('polygon', 'chain', 'SPX', '2026-12-15', '2027-02-01', f, creds({ polygon: { secrets: { apiKey: 'pk_12345678' } } }));
    const j = JSON.parse(r.body);
    expect(j.rows.map((x: { occ: string }) => x.occ)).toEqual(['SPXW270115C07000000', 'SPXW270115P06500000']);
    expect(j.spot).toBe(6893.46);
    expect(j.asOf).toBe(NOW);
    expect(j.realtime).toBe(false);
    expect(calls.some((c) => c.url.includes('evil'))).toBe(false);
    expect(calls.every((c) => c.headers.Authorization === 'Bearer pk_12345678' && !c.url.includes('pk_12345678'))).toBe(true);
  });

  it('Alpaca: OPRA when entitled, else the indicative feed; no index options', async () => {
    const routes = (opraStatus: number) =>
      fakeFetch([
        [/feed=opra/, () => (opraStatus === 200 ? { json: { snapshots: { SPY270115C00700000: { latestQuote: { bp: 10, ap: 10.2 }, latestTrade: { p: 10.1 }, dailyBar: { v: 9 } } } } } : { status: opraStatus })],
        [/feed=indicative/, () => ({ json: { snapshots: { SPY270115C00700000: { latestQuote: { bp: 9.9, ap: 10.3 } } } } })],
        [/\/v2\/options\/contracts/, () => ({ json: { option_contracts: [{ symbol: 'SPY270115C00700000', open_interest: '1234' }] } })],
        [/\/v2\/stocks\/SPY\/snapshot/, () => ({ json: { latestTrade: { p: 687.1, t: '2026-12-15T20:59:59Z' } } })],
      ]);
    const c = creds({ alpaca: { fields: { environment: 'paper' }, secrets: { keyId: 'AKID1234', secretKey: 'SECRET1234' } } });
    const a = routes(200);
    const j = JSON.parse((await feeds.optionsFeed('alpaca', 'chain', 'SPY', '2026-12-15', '2027-02-01', a.f, c)).body);
    expect(j.realtime).toBe(true);
    expect(j.rows[0]).toEqual({ occ: 'SPY270115C00700000', bid: 10, ask: 10.2, last: 10.1, volume: 9, oi: 1234 });
    expect(a.calls.find((x) => /contracts/.test(x.url))!.url.startsWith('https://paper-api.alpaca.markets/')).toBe(true);
    expect(a.calls.every((x) => x.headers['APCA-API-KEY-ID'] === 'AKID1234')).toBe(true);
    const b = routes(403);
    const k = JSON.parse((await feeds.optionsFeed('alpaca', 'chain', 'SPY', '2026-12-15', '2027-02-01', b.f, c)).body);
    expect(k.realtime).toBe(false);
    expect(k.note).toMatch(/indicative/);
    await expect(feeds.optionsFeed('alpaca', 'chain', 'SPX', '2026-12-15', '2027-02-01', b.f, c)).rejects.toThrow(/no index options/);
  });

  it('Schwab / tastytrade without keys ask for them and call nothing', async () => {
    const { f, calls } = fakeFetch([]);
    await expect(feeds.optionsFeed('schwab', 'chain', 'SPY', '2026-12-15', '2027-02-01', f, creds({}))).rejects.toThrow(/Schwab: add your/);
    await expect(feeds.optionsFeed('tastytrade', 'chain', 'SPY', '2026-12-15', '2027-02-01', f, creds({}))).rejects.toThrow(/tastytrade: add your/);
    const half = creds({ schwab: { secrets: { appKey: 'APPKEY12', appSecret: 'SECRET12' } } });
    await expect(feeds.optionsFeed('schwab', 'chain', 'SPY', '2026-12-15', '2027-02-01', f, half)).rejects.toThrow(/authorise TradeMax once/);
    expect(calls).toHaveLength(0);
  });

  it('Schwab: pasted redirect URL → code exchange (Basic auth), refresh token stored, $SPX chain re-packed', async () => {
    const posts: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const gets: Array<{ url: string; headers: Record<string, string> }> = [];
    const f = (async (url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      let json: unknown;
      if (init?.method === 'POST') {
        posts.push({ url, headers, body: String(init.body) });
        json = { access_token: 'acc_1', refresh_token: 'ref_1', expires_in: 1800 };
      } else {
        gets.push({ url, headers });
        json = {
          underlying: { last: 6893.46, quoteTime: NOW, delayed: false },
          isDelayed: false,
          callExpDateMap: { '2027-01-15:30': { '7000.0': [{ symbol: 'SPXW  270115C07000000', bid: 50, ask: 51, last: 50.5, totalVolume: 3, openInterest: 7 }] } },
          putExpDateMap: { '2027-01-15:30': { '6500.0': [{ symbol: 'SPXW  270115P06500000', bid: 60, ask: 61, totalVolume: 1, openInterest: 9 }] } },
        };
      }
      const text = JSON.stringify(json);
      return { ok: true, status: 200, text: async () => text } as unknown as Response;
    }) as unknown as typeof fetch;
    const stored: Record<string, unknown>[] = [];
    const secrets: Record<string, string> = { appKey: 'APPKEY12', appSecret: 'SECRET12', authUrl: 'https://127.0.0.1/?code=C0DE%40xyz&session=s1' };
    const c = () => ({
      fields: { callback: 'https://127.0.0.1' },
      has: (n: string) => !!secrets[n],
      secret: (n: string) => secrets[n] ?? '',
      update: async (p: Record<string, unknown>) => {
        stored.push(p);
        for (const [k, v] of Object.entries(p)) if (typeof v === 'string') secrets[k] = v; else if (v === null) delete secrets[k];
        return { ok: true };
      },
    });
    const j = JSON.parse((await feeds.optionsFeed('schwab', 'chain', 'SPX', '2026-12-15', '2027-02-01', f, c)).body);
    expect(posts[0].url).toBe('https://api.schwabapi.com/v1/oauth/token');
    expect(posts[0].headers.Authorization).toBe('Basic ' + Buffer.from('APPKEY12:SECRET12').toString('base64'));
    const form = new URLSearchParams(posts[0].body);
    expect(form.get('grant_type')).toBe('authorization_code');
    expect(form.get('code')).toBe('C0DE@xyz');
    expect(form.get('redirect_uri')).toBe('https://127.0.0.1');
    expect(stored[0]).toMatchObject({ refreshToken: 'ref_1', authUrl: null });
    expect(gets[0].url).toMatch(/^https:\/\/api\.schwabapi\.com\/marketdata\/v1\/chains\?symbol=%24SPX&/);
    expect(gets[0].headers.Authorization).toBe('Bearer acc_1');
    expect(j.rows.map((r: { occ: string }) => r.occ).sort()).toEqual(['SPXW270115C07000000', 'SPXW270115P06500000']);
    expect(j.spot).toBe(6893.46);
    expect(j.realtime).toBe(true);
    // A second load reuses the cached access token: no new sign-in.
    await feeds.optionsFeed('schwab', 'chain', 'SPX', '2026-12-15', '2027-02-01', f, c);
    expect(posts).toHaveLength(1);
    expect(parseKeyedChain('SPX', 'schwab', JSON.stringify(j), NOW).contracts).toHaveLength(2);
  });

  it('tastytrade: refresh-token grant, strikes near spot in the window, quotes batched 100 per call', async () => {
    const calls: Array<{ url: string; method: string; body?: string; headers: Record<string, string> }> = [];
    const strikes = Array.from({ length: 80 }, (_, i) => ({ 'strike-price': String(600 + i * 2), call: `SPY   270115C00${600 + i * 2}000`, put: `SPY   270115P00${600 + i * 2}000` }));
    const f = (async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? 'GET', body: init?.body as string | undefined, headers: (init?.headers ?? {}) as Record<string, string> });
      let json: unknown;
      if (init?.method === 'POST') json = { access_token: 'tt_acc', expires_in: 900 };
      else if (/option-chains/.test(url)) json = { data: { items: [{ expirations: [{ 'expiration-date': '2027-01-15', strikes }, { 'expiration-date': '2028-01-21', strikes }] }] } };
      else if (/equity=SPY/.test(url)) json = { data: { items: [{ symbol: 'SPY', last: '687.1', 'updated-at': '2026-12-15T20:59:59Z' }] } };
      else {
        const syms = new URL(url).searchParams.getAll('equity-option');
        json = { data: { items: syms.map((s) => ({ symbol: s, bid: '1.0', ask: '1.2', last: '1.1', volume: 2, 'open-interest': 30 })) } };
      }
      const text = JSON.stringify(json);
      return { ok: true, status: 200, text: async () => text } as unknown as Response;
    }) as unknown as typeof fetch;
    const c = creds({ tastytrade: { secrets: { clientSecret: 'CS_12345678', refreshToken: 'RT_12345678' } } });
    const j = JSON.parse((await feeds.optionsFeed('tastytrade', 'chain', 'SPY', '2026-12-15', '2027-02-01', f, c)).body);
    const post = calls.find((x) => x.method === 'POST')!;
    expect(post.url).toBe('https://api.tastyworks.com/oauth/token');
    expect(JSON.parse(post.body!)).toEqual({ grant_type: 'refresh_token', refresh_token: 'RT_12345678', client_secret: 'CS_12345678' });
    expect(calls.every((x) => x.url.startsWith('https://api.tastyworks.com/'))).toBe(true);
    expect(calls.filter((x) => x.method === 'GET').every((x) => x.headers.Authorization === 'Bearer tt_acc')).toBe(true);
    expect(j.spot).toBe(687.1);
    expect(j.rows).toHaveLength(160); // 80 strikes × call/put, 2027-01-15 only (2028 is outside the window)
    expect(j.rows[0]).toEqual({ occ: 'SPY270115C00600000', bid: 1, ask: 1.2, last: 1.1, volume: 2, oi: 30 });
    expect(calls.filter((x) => /equity-option=/.test(x.url))).toHaveLength(2);
    expect(parseKeyedChain('SPY', 'tastytrade', JSON.stringify(j), NOW).contracts.length).toBe(160);
  });

  it('schwabCode pulls the code out of a pasted redirect URL or takes a bare code', () => {
    const fx = feeds as unknown as { schwabCode(s: string): string };
    expect(fx.schwabCode('https://127.0.0.1/?code=AbC%40def&session=x')).toBe('AbC@def');
    expect(fx.schwabCode('  AbC@def ')).toBe('AbC@def');
  });
});

describe('Option levels on the main chart', () => {
  it('chartRoot strips venue prefixes, suffixes and futures month codes', () => {
    expect(chartRoot('NASDAQ:AAPL')).toBe('AAPL');
    expect(chartRoot('ESZ6')).toBe('ES');
    expect(chartRoot('MNQH27')).toBe('MNQ');
    expect(chartRoot('ES 03-27')).toBe('ES');
    expect(chartRoot('NQ1!')).toBe('NQ');
    expect(chartRoot('NVDA-PERP')).toBe('NVDA');
    expect(chartRoot('XAUUSD')).toBe('XAUUSD');
    expect(chartRoot('BTCUSDT')).toBe('BTCUSDT');
  });

  it('exact, proxy (scaled by the live ratio) and no match', () => {
    expect(matchChart('AAPL', { symbol: 'AAPL', spot: 250 }, 251)).toEqual({ mode: 'exact', scale: 1 });
    const p = matchChart('ESH7', { symbol: 'SPX', spot: 6900 }, 6969);
    expect(p.mode).toBe('proxy');
    expect(p.mode === 'proxy' && p.scale).toBeCloseTo(1.01, 6);
    expect(matchChart('SPY', { symbol: 'SPX', spot: 6900 }, 690).mode).toBe('proxy');
    expect(matchChart('BTCUSDT', { symbol: 'SPY', spot: 687 }, 90000)).toEqual({ mode: 'none' });
    expect(matchChart('BTCUSDT', { symbol: 'SPY', spot: 687 }, 90000, true).mode).toBe('proxy');
    expect(matchChart('ES', { symbol: 'SPX', spot: 6900 }, undefined)).toEqual({ mode: 'none' });
  });

  it('levels from a chain become labelled, scaled chart lines', () => {
    // One expiry: heavy call OI at 720, heavy put OI at 660.
    const rows: Array<{ occ: string; bid: number; ask: number; oi: number; volume: number }> = [];
    for (const k of [640, 660, 680, 690, 700, 720, 740])
      for (const [r, oi] of [
        ['C', k === 720 ? 50_000 : 1000],
        ['P', k === 660 ? 60_000 : 1000],
      ] as const)
        rows.push({ occ: `SPY270115${r}${String(k * 1000).padStart(8, '0')}`, bid: 1, ask: 1.1, oi, volume: 0 });
    const ch = parseKeyedChain('SPY', 'tradier', JSON.stringify({ spot: 690, asOf: NOW, rows }), NOW);
    enrichChain(ch, 0.04, 0.01, NOW);
    for (const c of ch.contracts) c.iv = 0.2; // a sane IV everywhere so GEX is defined
    const L = optionLevels(ch, NOW);
    expect(L.callWall).toBe(720);
    expect(L.putWall).toBe(660);
    expect(L.maxPain).toBeDefined();
    const exact = levelLines(L, { mode: 'exact', scale: 1 }, { walls: true, flip: false, maxPain: false, em: false });
    expect(exact.map((l) => [l.price, l.label])).toEqual([
      [720, 'SPY CALL WALL 720'],
      [660, 'SPY PUT WALL 660'],
    ]);
    const proxy = levelLines(L, { mode: 'proxy', scale: 10 }, { walls: true, flip: false, maxPain: true, em: false });
    expect(proxy[0].price).toBe(7200);
    expect(proxy[0].label).toMatch(/scaled/);
    expect(proxy.some((l) => /MAX PAIN/.test(l.label))).toBe(true);
    expect(levelLines(L, { mode: 'none' }, { walls: true, flip: true, maxPain: true, em: true })).toEqual([]);
  });
});
