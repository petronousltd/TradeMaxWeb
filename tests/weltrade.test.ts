import { beforeEach, describe, expect, it } from 'vitest';
import { categoryOf } from '../src/setups/quantStudy';
import {
  normalizeWeltradeSymbol,
  onWeltradeWait,
  parseWeltradeHistory,
  parseWeltradeSymbols,
  parseWeltradeTick,
  rememberWeltradeSpecs,
  resetWeltradeQueue,
  setWeltradeFocus,
  WeltradeFeed,
  weltradeHistory,
  weltradeRowSize,
  ensureWeltradeSpecs,
  pickWeltradeSymbol,
  cachedWeltradeSpecs,
  weltradeUnlisted,
} from '../src/feeds/weltrade';

// Shapes as recorded from calc.sharewt.com / weltradecharts.com on 2026-11-24.
const SYMBOLS = {
  code: 200,
  data: {
    accountTypeList: {
      Cent: { name: 'Cent', symbols: { 'EURUSD.c': { code: 'EURUSD.c', symbolGroup: 'Forex Majors', pipSize: 0.00001 } } },
      RAW_SPREAD: {
        name: 'RAW_SPREAD',
        symbols: {
          EURUSD_r: { code: 'EURUSD_r', description: 'Euro vs US Dollar', currencyBase: 'EUR', currencyProfit: 'USD', symbolGroup: 'Forex Majors', contractSize: 100000, pipSize: 0.00001, digits: 5, bidLast: 1.16207 },
          XAUUSD_r: { code: 'XAUUSD_r', description: 'Gold vs US Dollar', currencyBase: 'XAU', currencyProfit: 'USD', symbolGroup: 'Metals', contractSize: 100, pipSize: 0.01, digits: 2 },
          US30_r: { code: 'US30_r', description: 'Dow Jones 30', currencyBase: 'USD', currencyProfit: 'USD', symbolGroup: 'Indices CFDs', contractSize: 1, pipSize: 0.1, digits: 1 },
          BTCUSD_r: { code: 'BTCUSD_r', description: 'Bitcoin vs US Dollar', symbolGroup: 'Crypto', pipSize: 0.01, digits: 2 },
        },
      },
      syntx: { name: 'syntx', symbols: { 'BreakX 1200': { code: 'BreakX-1200', description: 'BreakX 1200 Index', symbolGroup: 'Synthetics', pipSize: 0.01, digits: 2 } } },
    },
  },
};

describe('Weltrade symbols', () => {
  it('takes the chart universe (RAW_SPREAD + SyntX) with groups, pips and names', () => {
    const list = parseWeltradeSymbols(SYMBOLS);
    expect(list.map((s) => s.code)).toEqual(['EURUSD_r', 'XAUUSD_r', 'US30_r', 'BTCUSD_r', 'BreakX-1200']);
    expect(list[0]).toMatchObject({ name: 'Euro vs US Dollar', group: 'Forex Majors', pip: 0.00001, digits: 5, contractSize: 100000, base: 'EUR', quote: 'USD', last: 1.16207 });
    expect(list[4].group).toBe('SyntX');
    rememberWeltradeSpecs(list);
    expect(normalizeWeltradeSymbol('eurusd')).toBe('EURUSD_r');
    expect(normalizeWeltradeSymbol('XAU/USD')).toBe('XAUUSD_r');
    expect(normalizeWeltradeSymbol('breakx 1200')).toBe('BreakX-1200'); // the spaced list key → its stream code
    expect(weltradeRowSize('EURUSD_r')).toBe(0.0001);
    expect(weltradeRowSize('XAUUSD_r')).toBe(0.1);
    expect(categoryOf('weltrade', 'EURUSD_r')).toBe('forex');
    expect(categoryOf('weltrade', 'XAUUSD_r')).toBe('gold');
    expect(categoryOf('weltrade', 'US30_r')).toBe('indices');
    expect(categoryOf('weltrade', 'BTCUSD_r')).toBe('crypto');
    expect(categoryOf('weltrade', 'BreakX-1200')).toBe('synthetic');
  });
});

describe('Weltrade history', () => {
  beforeEach(() => resetWeltradeQueue());

  it('parses UTC second timestamps into ms bars, oldest first', () => {
    const bars = parseWeltradeHistory({ status: 'success', data: [{ t: 1795510980, o: 1.1, h: 1.2, l: 1.0, c: 1.15 }, { t: 1795510920, o: 1, h: 1, l: 1, c: 1 }], timeZoneOffset: 7200 });
    expect(bars.map((b) => b.t)).toEqual([1795510920000, 1795510980000]);
    expect(parseWeltradeHistory({ status: 'error' })).toEqual([]);
    expect(() => parseWeltradeHistory('<!doctype html>')).toThrow();
  });

  it('builds the request, paces calls and waits out a 429 Retry-After', async () => {
    const urls: string[] = [];
    const at: number[] = [];
    let n = 0;
    const fake = async (url: string) => {
      urls.push(url);
      at.push(Date.now());
      n++;
      if (n === 2) return new Response('<html>429</html>', { status: 429, headers: { 'retry-after': '1' } });
      return new Response(JSON.stringify({ status: 'success', data: [{ t: 1795510920, o: 1, h: 1, l: 1, c: 1 }] }), { status: 200 });
    };
    const waits: number[] = [];
    const off = onWeltradeWait((u) => waits.push(u));
    const a = weltradeHistory('EURUSD_r', 900_000, 1795511100_000, 2000, undefined, fake, 50);
    const b = weltradeHistory('BreakX 1200', 60_000, 1795511100_000, 5000, undefined, fake, 50);
    expect((await a).length).toBe(1);
    expect((await b).length).toBe(1);
    off();
    expect(urls[0]).toBe('https://weltradecharts.com/v1/charts/history?symbol=EURUSD_r&to=1795511100&resolution=15&limit=2000');
    expect(urls[1]).toContain('symbol=BreakX%201200');
    expect(urls[1]).toContain('resolution=1&limit=2000'); // limit capped at 2,000
    expect(urls).toHaveLength(3); // the 429 was retried
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(45); // paced
    expect(at[2] - at[1]).toBeGreaterThanOrEqual(950); // waited the Retry-After
    expect(waits).toHaveLength(1);
  });

  it('refuses timeframes the API does not have', async () => {
    await expect(weltradeHistory('EURUSD_r', 120_000, Date.now(), 10)).rejects.toThrow(/no 2-minute/);
  });
});

describe('Weltrade live ticks', () => {
  it('parses ticks and emits a size-1 tick only when the bid moves, side by tick rule', () => {
    expect(parseWeltradeTick({ event: 'qhb', data: { c: 1 } })).toBeUndefined();
    expect(parseWeltradeTick({ event: 't', data: { s: 'BTCUSD_r', b: 59907.81, a: 59909.81, t: 1795511175956 } })).toEqual({ symbol: 'BTCUSD_r', ts: 1795511175956, bid: 59907.81, ask: 59909.81 });
    const f = new WeltradeFeed('BTCUSD_r', 5);
    const trades: Array<{ price: number; side: string; ts: number; size: number }> = [];
    f.onTrade((t) => trades.push(t));
    const tick = (b: number, t: number, s = 'BTCUSD_r') => f.onMessage({ event: 't', data: { s, b, a: b + 2, t } });
    tick(100, 1000);
    tick(101, 1100);
    tick(101, 1200); // bid unchanged → no print
    tick(100.5, 1150); // after the last emitted tick (the 1200 one was not emitted)
    tick(100.4, 1050); // older than the last emitted → clamped to it
    tick(200, 1300, 'EURUSD_r'); // other symbol → ignored
    expect(trades.map((t) => t.price)).toEqual([100, 101, 100.5, 100.4]);
    expect(trades[3].ts).toBe(1150);
    expect(trades.map((t) => t.size)).toEqual([1, 1, 1, 1]);
    expect(trades[1].side).toBe('buy');
    expect(trades[2].side).toBe('sell');
    expect(trades[2].ts).toBe(1150); // 1150 is after the last emitted tick (1100)
    expect(f.ask).toBe(102.4); // the last tick of this symbol
  });
});

describe('Weltrade: symbols it does not quote are auto-picked', () => {
  // Real SyntX stream codes (calc.sharewt.com `code`, 2026-11-24); SFX / MAX ones must not be picked for R_ / Boom / Crash.
  const SYN = ['FX-Vol-20', 'FX-Vol-40', 'FX-Vol-60', 'FX-Vol-80', 'FX-Vol-99', 'SFX-Vol-60', 'GainX-400', 'GainX-600', 'GainX-999', 'MAX-GainX-1000', 'PainX-400', 'PainX-600', 'PainX-1200', 'MAX-PainX-1000'];
  const load = () => {
    rememberWeltradeSpecs(parseWeltradeSymbols(SYMBOLS));
    rememberWeltradeSpecs(SYN.map((code) => ({ code, name: code, group: 'SyntX' }) as never));
    rememberWeltradeSpecs([{ code: 'EURUSD_r', name: 'EURUSD_r', group: 'Forex' } as never]);
  };

  it('maps Deriv names to the closest Weltrade symbol', async () => {
    load();
    expect(await ensureWeltradeSpecs(() => Promise.reject(new Error('no network')))).toBe(true);
    expect(pickWeltradeSymbol('R_50')).toBe('FX-Vol-60'); // 40 and 60 tie: the higher one
    expect(pickWeltradeSymbol('R_75')).toBe('FX-Vol-80');
    expect(pickWeltradeSymbol('1HZ100V')).toBe('FX-Vol-99');
    expect(pickWeltradeSymbol('R_10')).toBe('FX-Vol-20');
    expect(pickWeltradeSymbol('BOOM500')).toBe('GainX-600');
    expect(pickWeltradeSymbol('CRASH1000')).toBe('PainX-1200');
    expect(pickWeltradeSymbol('frxEURUSD')).toBe('EURUSD_r');
    expect(pickWeltradeSymbol('BTCUSDT')).toBe('BTCUSD_r');
    // The normaliser (chart title, history, row size) uses the same pick once the list is loaded.
    expect(normalizeWeltradeSymbol('R_50')).toBe('FX-Vol-60');
    expect(normalizeWeltradeSymbol('FX-Vol-40')).toBe('FX-Vol-40');
  });

  it('never swaps an unlisted real market for another one', async () => {
    load();
    const metals = [...cachedWeltradeSpecs()].filter((s) => /^XA[UG]USD/.test(s.code));
    expect(metals.map((s) => s.code)).not.toContain('XAGUSD_r');
    for (const [asked, code] of [['XAGUSD_r', 'XAGUSD_r'], ['frxXAGUSD', 'XAGUSD_r'], ['xag/usd', 'XAGUSD_r'], ['NAS100', 'NAS100_r'], ['Tesla_r', 'Tesla_r'], ['GainX-700', 'GainX-700']]) {
      expect(normalizeWeltradeSymbol(asked)).toBe(code);
      expect(weltradeUnlisted(code)).toBe(true);
    }
    expect(weltradeUnlisted('EURUSD_r')).toBe(false);
    expect(weltradeRowSize('XAGUSD_r')).toBe(0.01);
    const f = new WeltradeFeed('XAGUSD_r', 0.01);
    const seen: string[] = [];
    f.onStatus((s, d) => seen.push(`${s}:${d ?? ''}`));
    f.start();
    await new Promise((r) => setTimeout(r, 0));
    f.stop();
    expect([f.symbol, f.autoPicked]).toEqual(['XAGUSD_r', undefined]);
    expect(seen.some((x) => x.includes('does not list XAGUSD_r right now'))).toBe(true);
  });

  it('a feed built before the list loaded switches to the pick when it starts', async () => {
    load();
    const f = new WeltradeFeed('R_50', 0.1);
    (f as unknown as { symbol: string }).symbol = 'R_50_r'; // as if built before the list was loaded
    const seen: string[] = [];
    f.onStatus((s, d) => seen.push(`${s}:${d ?? ''}`));
    f.start();
    await new Promise((r) => setTimeout(r, 0));
    expect(f.symbol).toBe('FX-Vol-60');
    expect(f.autoPicked).toEqual({ from: 'R_50', to: 'FX-Vol-60' });
    expect(seen.some((x) => x.includes('R_50 is not on Weltrade: using FX-Vol-60'))).toBe(true);
    f.stop();
  });
});

describe('Weltrade queue priority and retries', () => {
  beforeEach(() => resetWeltradeQueue());
  it('the live chart symbol jumps ahead of queued scanner requests; a dropped request is retried', async () => {
    const order: string[] = [];
    let drops = 1;
    const fake = async (u: string) => {
      const sym = decodeURIComponent(/symbol=([^&]+)/.exec(u)![1]);
      if (sym === 'CHART_r' && drops-- > 0) throw new TypeError('Failed to fetch');
      order.push(sym);
      return new Response(JSON.stringify({ status: 'success', data: [{ t: 1795511100, o: 1, h: 1, l: 1, c: 1 }] }), { status: 200 });
    };
    setWeltradeFocus('CHART_r');
    const scans = ['S1_r', 'S2_r', 'S3_r', 'S4_r'].map((s) => weltradeHistory(s, 300_000, Date.now(), 10, undefined, fake as never, 5));
    const chart = weltradeHistory('CHART_r', 300_000, Date.now(), 10, undefined, fake as never, 5);
    const bars = await chart;
    await Promise.all(scans);
    expect(bars).toHaveLength(1);
    // S1 was already running when the chart asked; the chart goes next, before S2–S4.
    expect(order.indexOf('CHART_r')).toBeLessThanOrEqual(1);
    expect(order).toHaveLength(5);
  }, 20_000);
});
