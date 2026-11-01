import { afterEach, describe, expect, it, vi } from 'vitest';
import { alpacaBars, finnhubCandles, hasHistory } from '../src/feeds/history';
import { AlpacaIexFeed } from '../src/feeds/alpaca';
import { FinnhubFeed } from '../src/feeds/finnhub';

const NOW = Date.UTC(2026, 9, 30, 18, 0);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const signal = new AbortController().signal;

describe('US stock candle history', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('Alpaca IEX bars: keys in headers only, newest-first request returned oldest → newest', async () => {
    let url = '';
    let headers: Record<string, string> = {};
    const f = (async (u: string, init?: RequestInit) => {
      url = u;
      headers = init?.headers as Record<string, string>;
      return json({ bars: [{ t: '2026-10-30T17:59:00Z', o: 2, h: 3, l: 1, c: 2.5, v: 900, n: 12 }, { t: '2026-10-30T17:58:00Z', o: 1, h: 2, l: 1, c: 2, v: 500 }] });
    }) as unknown as typeof fetch;
    const bars = await alpacaBars('spy', 60_000, 2, 'KEY', 'SECRET', signal, f, NOW);
    expect(url).toMatch(/^https:\/\/data\.alpaca\.markets\/v2\/stocks\/SPY\/bars\?/);
    expect(url).toContain('timeframe=1Min');
    expect(url).toContain('feed=iex');
    expect(url).toContain('sort=desc');
    expect(url).not.toContain('KEY');
    expect(headers).toEqual({ 'APCA-API-KEY-ID': 'KEY', 'APCA-API-SECRET-KEY': 'SECRET' });
    expect(bars.map((b) => b.t)).toEqual([Date.parse('2026-10-30T17:58:00Z'), Date.parse('2026-10-30T17:59:00Z')]);
    expect(bars[1]).toMatchObject({ o: 2, h: 3, l: 1, c: 2.5, v: 900, trades: 12 });
    await expect(alpacaBars('SPY', 60_000, 2, '', '', signal, f, NOW)).rejects.toThrow(/key \+ secret/);
  });

  it('Finnhub candles when the plan has them; a free key explains the premium limit', async () => {
    const ok = (async () => json({ s: 'ok', t: [1_793_390_000, 1_793_390_060], o: [1, 2], h: [2, 3], l: [1, 1], c: [2, 2.5], v: [10, 20] })) as unknown as typeof fetch;
    const c = await finnhubCandles('AAPL', 60_000, 5, 'TOKEN', signal, ok, NOW);
    expect(c).toEqual([
      { t: 1_793_390_000_000, o: 1, h: 2, l: 1, c: 2, v: 10 },
      { t: 1_793_390_060_000, o: 2, h: 3, l: 1, c: 2.5, v: 20 },
    ]);
    const denied = (async () => json({ error: "You don't have access to this resource." }, 403)) as unknown as typeof fetch;
    await expect(finnhubCandles('AAPL', 60_000, 5, 'TOKEN', signal, denied, NOW)).rejects.toThrow(/paid Finnhub plan — or save free Alpaca keys/);
    await expect(finnhubCandles('OANDA:EUR_USD', 60_000, 5, 'TOKEN', signal, denied, NOW)).rejects.toThrow(/paid Finnhub plan$/);
  });

  it('Finnhub free key + saved Alpaca keys → stock history comes from Alpaca', async () => {
    vi.stubGlobal('localStorage', { getItem: (k: string) => ({ 'trademax.alpacaKey': 'K', 'trademax.alpacaSecret': 'S' })[k] ?? null });
    const calls: string[] = [];
    const f = (async (u: string) => {
      calls.push(u);
      return u.includes('finnhub') ? json({ error: 'premium' }, 403) : json({ bars: [{ t: '2026-10-30T17:59:00Z', o: 1, h: 1, l: 1, c: 1, v: 1 }] });
    }) as unknown as typeof fetch;
    const c = await finnhubCandles('AAPL', 300_000, 3, 'TOKEN', signal, f, NOW);
    expect(calls[0]).toContain('finnhub.io/api/v1/stock/candle');
    expect(calls[1]).toContain('data.alpaca.markets/v2/stocks/AAPL/bars');
    expect(c).toHaveLength(1);
  });

  it('both feeds now have a history source', () => {
    expect(hasHistory(new AlpacaIexFeed('SPY', 'k', 's'))).toBe(true);
    expect(hasHistory(new FinnhubFeed('AAPL', 't'))).toBe(true);
  });
});
