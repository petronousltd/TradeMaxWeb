import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  DrawingsFile,
  Drawing,
  fibPrices,
  hitHandle,
  hitTest,
  hitTestAll,
  loadDrawings,
  moveDrawing,
  parseDrawings,
  saveDrawings,
  serializeDrawings,
} from '../src/analysis/drawings';
import {
  blackScholes,
  buildChain,
  computeGex,
  legFromQuote,
  maxPain,
  OptionQuote,
  parseChain,
  parseInstrumentName,
  payoff,
  putCallOiRatio,
  quoteGex,
  quoteGreeks,
  RawDeribitInstrument,
  RawDeribitSummary,
  totalGexAt,
} from '../src/analysis/options';
import { alternatePivots, autoFib, detectHarmonics, labelWaves, matchHarmonic, SwingPoint, zigzag } from '../src/analysis/patterns';
import { baseRows, createLimiter, enrichRow, filterRows, RawKline, RawOiHist, scanMarkets, sortRows } from '../src/analysis/scanner';

const fx = <T>(name: string): T => JSON.parse(readFileSync(new URL(`./fixtures/phase5/${name}`, import.meta.url), 'utf8')) as T;

// ── Black-Scholes ────────────────────────────────────────────────────────────

describe('Black-Scholes', () => {
  it('matches textbook values (S=K=100, T=1, σ=20%, r=0)', () => {
    const c = blackScholes({ type: 'call', S: 100, K: 100, T: 1, sigma: 0.2 });
    expect(c.price).toBeCloseTo(7.9656, 4);
    expect(c.delta).toBeCloseTo(0.5398, 4);
    expect(c.gamma).toBeCloseTo(0.019848, 5);
    expect(c.vega).toBeCloseTo(0.396953, 5); // per vol point
    expect(c.theta).toBeCloseTo(-3.969525 / 365, 6); // per day
    const p = blackScholes({ type: 'put', S: 100, K: 100, T: 1, sigma: 0.2 });
    expect(p.price).toBeCloseTo(7.9656, 4);
    expect(p.delta).toBeCloseTo(0.5398 - 1, 4);
    expect(p.gamma).toBeCloseTo(c.gamma, 10);
  });

  it('matches Hull (S=42, K=40, r=10%, σ=20%, T=0.5): call 4.76, put 0.81, and put-call parity', () => {
    const c = blackScholes({ type: 'call', S: 42, K: 40, T: 0.5, sigma: 0.2, r: 0.1 });
    const p = blackScholes({ type: 'put', S: 42, K: 40, T: 0.5, sigma: 0.2, r: 0.1 });
    expect(c.price).toBeCloseTo(4.7594, 3);
    expect(p.price).toBeCloseTo(0.8086, 3);
    expect(c.price - p.price).toBeCloseTo(42 - 40 * Math.exp(-0.05), 8);
  });

  it('returns intrinsic at expiry', () => {
    expect(blackScholes({ type: 'call', S: 110, K: 100, T: 0, sigma: 0.2 })).toMatchObject({ price: 10, delta: 1, gamma: 0 });
    expect(blackScholes({ type: 'put', S: 110, K: 100, T: 0, sigma: 0.2 }).price).toBe(0);
  });
});

// ── Deribit chain + GEX ──────────────────────────────────────────────────────

const EXP = Date.UTC(2026, 10, 27, 8);
const NOW = EXP - 30 * 86_400_000;
const q = (type: 'call' | 'put', strike: number, oi: number, iv = 0.5, expiry = EXP): OptionQuote => ({
  instrument: `T-${strike}-${type}`,
  type,
  strike,
  expiry,
  oi,
  multiplier: 1,
  iv,
  underlying: 100,
  markBtc: 0,
  markUsd: 0,
  volume: 0,
});

describe('Deribit options', () => {
  it('parses instrument names and the recorded chain; BS on mark IV reproduces Deribit mark price', () => {
    expect(parseInstrumentName('BTC-27NOV26-73000-P')).toEqual({ expiry: EXP, strike: 73000, type: 'put' });
    expect(parseInstrumentName('BTC-PERPETUAL')).toBeUndefined();
    const sums = fx<{ result: RawDeribitSummary[] }>('deribit_book_summary.json').result;
    const inst = fx<{ result: RawDeribitInstrument[] }>('deribit_instruments.json').result;
    const chain = parseChain('BTC', sums, inst, 1793295861822);
    expect(chain.options).toHaveLength(6);
    expect(chain.spot).toBeCloseTo(80832.79);
    const atm = chain.options.find((o) => o.instrument === 'BTC-27NOV26-80000-C')!;
    expect(atm).toMatchObject({ strike: 80000, type: 'call', expiry: EXP, multiplier: 1, iv: 0.355 });
    const usd = quoteGreeks(atm, chain.at).price;
    expect(usd / atm.underlying).toBeCloseTo(atm.markBtc, 3);
    const groups = buildChain(chain.options);
    expect(groups).toHaveLength(1);
    expect(groups[0].label).toBe('27NOV26');
    expect(groups[0].strikes.map((s) => s.strike)).toEqual([70000, 80000, 90000]);
    expect(groups[0].strikes[1].call && groups[0].strikes[1].put).toBeTruthy();
  });

  it('naive GEX: calls positive, puts negative, walls and a flip between them', () => {
    const opts = [q('call', 110, 100), q('put', 90, 100), q('call', 105, 20), q('put', 95, 30)];
    const one = quoteGex(opts[0], 100, 100, NOW);
    const g = quoteGreeks(opts[0], NOW).gamma;
    expect(one).toBeCloseTo(100 * g * 100 * 100 * 0.01, 8);
    const r = computeGex(opts, 100, { now: NOW });
    for (const s of r.byStrike) {
      expect(s.callGex).toBeGreaterThanOrEqual(0);
      expect(s.putGex).toBeLessThanOrEqual(0);
    }
    expect(r.callWall).toBe(110);
    expect(r.putWall).toBe(90);
    expect(r.total).toBeCloseTo(r.byStrike.reduce((a, s) => a + s.net, 0), 8);
    expect(r.gammaFlip).toBeDefined();
    expect(r.gammaFlip!).toBeGreaterThan(90);
    expect(r.gammaFlip!).toBeLessThan(110);
    // Below the flip net GEX is negative, above it positive.
    expect(totalGexAt(opts, r.gammaFlip! - 3, 100, NOW)).toBeLessThan(0);
    expect(totalGexAt(opts, r.gammaFlip! + 3, 100, NOW)).toBeGreaterThan(0);
    expect(Math.abs(totalGexAt(opts, r.gammaFlip!, 100, NOW))).toBeLessThan(Math.abs(r.total) * 0.05 + 1);
  });

  it('max pain and put/call OI ratio', () => {
    const opts = [q('call', 90, 10), q('call', 100, 10), q('call', 110, 50), q('put', 90, 50), q('put', 100, 10), q('put', 110, 10)];
    expect(maxPain(opts, EXP)).toEqual({ strike: 100, payout: 200 });
    expect(putCallOiRatio(opts)).toBe(1);
    expect(putCallOiRatio([q('call', 100, 40), q('put', 100, 10)])).toBe(0.25);
  });

  it('payoff at expiry and T+n', () => {
    const call = { kind: 'call' as const, qty: 1, strike: 100, entry: 5, expiry: EXP, iv: 0.5 };
    const pts = payoff([call], [90, 100, 120], { now: NOW, days: 10 });
    expect(pts.map((p) => p.atExpiry)).toEqual([-5, -5, 15]);
    expect(pts[1].tPlusN).toBeGreaterThan(-5); // time value left at T+10d
    // Long straddle from chain quotes: V-shape at expiry, symmetric around K.
    const legs = [legFromQuote({ ...q('call', 100, 1), markUsd: 6 }, 1), legFromQuote({ ...q('put', 100, 1), markUsd: 6 }, 1)];
    const s = payoff(legs, [80, 100, 120], { now: NOW });
    expect(s.map((p) => p.atExpiry)).toEqual([8, -12, 8]);
    // Short underlying hedge is linear.
    expect(payoff([{ kind: 'underlying', qty: -2, entry: 100 }], [110], { now: NOW })[0].atExpiry).toBe(-20);
  });
});

// ── Scanner ──────────────────────────────────────────────────────────────────

const kl = fx<RawKline[]>('klines5m.json');
const oih = fx<RawOiHist[]>('openInterestHist.json');

describe('Scanner', () => {
  it('builds base rows: perps only, quote filter, drops stale symbols, funding annualised per interval', () => {
    const rows = baseRows(fx('ticker24hr.json'), fx('premiumIndex.json'), fx('fundingInfo.json'));
    expect(rows.map((r) => r.symbol)).toEqual(['BTCUSDT', 'ETHUSDT', 'SOLUSDT']);
    expect(rows[0].fundingAnnualPct).toBeCloseTo(0.0001 * 3 * 365 * 100); // 8h
    expect(rows[2].fundingAnnualPct).toBeCloseTo(0.0001 * 6 * 365 * 100); // 4h
    expect(rows[0].last).toBeCloseTo(80883.7);
  });

  it('computes OI change, relative volume, VWAP distance and regime', () => {
    const r = enrichRow({ symbol: 'X', last: 110, change24hPct: 0, quoteVolume: 1 }, oih, kl);
    expect(r.oiChange1hPct).toBeCloseTo((1048 / 1036 - 1) * 100, 8);
    expect(r.oiChange4hPct).toBeCloseTo(4.8, 8);
    expect(r.relVolume).toBeCloseTo(3600 / (31200 / 24), 8);
    const vwap = (276 * 100 + 12 * 110) / 288;
    expect(r.vwapDistPct).toBeCloseTo((110 / vwap - 1) * 100, 8);
    expect(r.priceChange1hPct).toBeCloseTo(10, 8);
    expect(r.oiRegime).toBe('new-longs');
  });

  it('scanMarkets with mocked fetch: top-N enriched, respects concurrency', async () => {
    let inFlight = 0;
    let peak = 0;
    const urls: string[] = [];
    const mock = (async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight--;
      const body = url.includes('ticker/24hr')
        ? fx('ticker24hr.json')
        : url.includes('premiumIndex')
          ? fx('premiumIndex.json')
          : url.includes('fundingInfo')
            ? fx('fundingInfo.json')
            : url.includes('openInterestHist')
              ? oih
              : url.includes('klines')
                ? kl
                : null;
      return new Response(JSON.stringify(body), { status: body ? 200 : 404 });
    }) as typeof fetch;
    const res = await scanMarkets({ fetch: mock, topN: 2, concurrency: 1, delayMs: 0 });
    expect(res.errors).toEqual([]);
    expect(res.rows.map((r) => r.symbol)).toEqual(['BTCUSDT', 'ETHUSDT', 'SOLUSDT']);
    expect(res.rows[0].oiRegime).toBeDefined();
    expect(res.rows[1].relVolume).toBeCloseTo(3600 / 1300, 8);
    expect(res.rows[2].relVolume).toBeUndefined(); // outside top-N
    expect(urls.filter((u) => u.includes('klines'))).toHaveLength(2);
    expect(peak).toBeLessThanOrEqual(1 + 3); // 3 bulk calls in parallel, then ≤ 1 per-symbol
  });

  it('limiter caps parallelism at min(max, 10)', async () => {
    const limit = createLimiter(50);
    let live = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 30 }, () =>
        limit(async () => {
          peak = Math.max(peak, ++live);
          await new Promise((r) => setTimeout(r, 1));
          live--;
        }),
      ),
    );
    expect(peak).toBe(10);
  });

  it('sorts and filters rows', () => {
    const rows = [
      { symbol: 'AUSDT', last: 1, change24hPct: 5, quoteVolume: 10, relVolume: 2, oiRegime: 'new-longs' as const },
      { symbol: 'BUSDT', last: 1, change24hPct: -3, quoteVolume: 30 },
      { symbol: 'CUSDT', last: 1, change24hPct: 1, quoteVolume: 20, relVolume: 0.5 },
    ];
    expect(sortRows(rows, 'relVolume').map((r) => r.symbol)).toEqual(['AUSDT', 'CUSDT', 'BUSDT']);
    expect(sortRows(rows, 'change24hPct', 'asc').map((r) => r.symbol)).toEqual(['BUSDT', 'CUSDT', 'AUSDT']);
    expect(sortRows(rows, 'symbol', 'asc')[0].symbol).toBe('AUSDT');
    expect(filterRows(rows, { minRelVolume: 1 }).map((r) => r.symbol)).toEqual(['AUSDT']);
    expect(filterRows(rows, { search: 'b' }).map((r) => r.symbol)).toEqual(['BUSDT']);
    expect(filterRows(rows, { regimes: ['new-longs'] })).toHaveLength(1);
  });
});

// ── Patterns ─────────────────────────────────────────────────────────────────

/** Linear path through (index, price) knots → highs/lows arrays (highs = lows = path). */
function path(knots: Array<[number, number]>): number[] {
  const out: number[] = [];
  for (let k = 1; k < knots.length; k++) {
    const [i0, p0] = knots[k - 1];
    const [i1, p1] = knots[k];
    for (let i = i0; i < i1; i++) out.push(p0 + ((p1 - p0) * (i - i0)) / (i1 - i0));
  }
  out.push(knots[knots.length - 1][1]);
  return out;
}

describe('Patterns (heuristic)', () => {
  // Bullish Gartley: XA = 100, AB = 0.618 XA, BC = 0.618 AB, D at 0.786 XA retracement.
  const X = 100, A = 200, B = A - 61.8, C = B + 0.618 * 61.8, D = A - 78.6;

  it('matches a constructed Gartley (and not the other patterns)', () => {
    const pts: SwingPoint[] = [
      { index: 0, price: X, kind: 'low' },
      { index: 1, price: A, kind: 'high' },
      { index: 2, price: B, kind: 'low' },
      { index: 3, price: C, kind: 'high' },
      { index: 4, price: D, kind: 'low' },
    ];
    const m = matchHarmonic(pts);
    expect(m.map((x) => x.name)).toEqual(['Gartley']);
    expect(m[0]).toMatchObject({ direction: 'bullish', heuristic: true });
    expect(m[0].ratios.ad).toBeCloseTo(0.786, 6);
  });

  it('detects the Gartley from OHLC via fractal pivots', () => {
    const line = path([[0, 150], [6, X], [12, A], [18, B], [24, C], [30, D], [36, 160]]);
    const found = detectHarmonics(line, line, 3);
    expect(found.some((h) => h.name === 'Gartley' && h.points.D.index === 30)).toBe(true);
  });

  it('auto-Fib on the last confirmed swing', () => {
    const line = path([[0, 150], [6, 100], [12, 200], [16, 180]]);
    const f = autoFib(line, line, 3)!;
    expect(f.from.price).toBe(100);
    expect(f.to.price).toBe(200);
    expect(f.direction).toBe('up');
    expect(f.levels.find((l) => l.ratio === 0.618)!.price).toBeCloseTo(138.2, 8);
    expect(f.levels.find((l) => l.ratio === 0.705)!.price).toBeCloseTo(129.5, 8);
  });

  it('zigzag + alternation', () => {
    const line = path([[0, 100], [5, 120], [10, 110], [15, 150]]);
    expect(zigzag(line, line, 0.05, true).map((s) => [s.index, s.price])).toEqual([[0, 100], [5, 120], [10, 110], [15, 150]]);
    expect(alternatePivots([{ index: 1, price: 5, kind: 'high' }, { index: 2, price: 7, kind: 'high' }, { index: 3, price: 1, kind: 'low' }]).map((p) => p.price)).toEqual([7, 1]);
  });

  it('labels an impulse and rejects wave-4 overlap', () => {
    const mk = (ps: number[]): SwingPoint[] => ps.map((p, i) => ({ index: i * 5, price: p, kind: i % 2 ? 'high' : 'low' }));
    const ok = labelWaves(mk([100, 120, 110, 150, 130, 160]));
    expect(ok).toHaveLength(1);
    expect(ok[0]).toMatchObject({ direction: 'up', truncated: false, heuristic: true });
    expect(ok[0].points.map((p) => p.label)).toEqual(['0', '1', '2', '3', '4', '5']);
    expect(labelWaves(mk([100, 120, 110, 150, 115, 160]))).toHaveLength(0); // wave 4 into wave 1
    expect(labelWaves(mk([100, 120, 95, 150, 130, 160]))).toHaveLength(0); // wave 2 beyond start
    expect(labelWaves(mk([100, 140, 130, 145, 140, 180]))).toHaveLength(0); // wave 3 shortest
    // Bearish mirror.
    const dn = [200, 180, 190, 150, 170, 140].map((p, i): SwingPoint => ({ index: i, price: p, kind: i % 2 ? 'low' : 'high' }));
    expect(labelWaves(dn)[0].direction).toBe('down');
  });
});

// ── Drawings ─────────────────────────────────────────────────────────────────

describe('Drawings', () => {
  const tol = { t: 1, p: 1 };
  const line: Drawing = { id: 'l', kind: 'trendline', a: { t: 0, p: 100 }, b: { t: 10, p: 110 } };

  it('hit-tests each kind in price/time space', () => {
    expect(hitTest(line, { t: 5, p: 105.5 }, tol)).toBe(true);
    expect(hitTest(line, { t: 5, p: 108 }, tol)).toBe(false);
    expect(hitTest(line, { t: 20, p: 120 }, tol)).toBe(false);
    expect(hitTest({ ...line, extendRight: true }, { t: 20, p: 120 }, tol)).toBe(true);
    expect(hitTest({ ...line, extendRight: true }, { t: -10, p: 90 }, tol)).toBe(false);
    expect(hitTest({ id: 'h', kind: 'hline', p: 50 }, { t: 1e12, p: 50.5 }, tol)).toBe(true);
    const rect: Drawing = { id: 'r', kind: 'rect', a: { t: 0, p: 10 }, b: { t: 10, p: 0 } };
    expect(hitTest(rect, { t: 5, p: 5 }, tol)).toBe(true);
    expect(hitTest(rect, { t: 12, p: 5 }, tol)).toBe(false);
    const fib: Drawing = { id: 'f', kind: 'fib', a: { t: 0, p: 100 }, b: { t: 10, p: 200 }, ratios: [0, 0.5, 0.618] };
    expect(fibPrices(fib).map((l) => l.price)).toEqual([200, 150, 138.2]);
    expect(hitTest(fib, { t: 5, p: 138.5 }, tol)).toBe(true);
    expect(hitTest(fib, { t: 5, p: 145 }, tol)).toBe(false);
    expect(hitTest(fib, { t: 50, p: 150 }, tol)).toBe(false);
    expect(hitTest({ id: 'v', kind: 'avwap', anchor: { t: 100, p: 1 } }, { t: 100.5, p: 999 }, tol)).toBe(true);
    expect(hitTest({ id: 'x', kind: 'text', at: { t: 0, p: 0 }, text: 'hi' }, { t: 0.5, p: -0.5 }, tol)).toBe(true);
    expect(hitTest({ ...line, hidden: true }, { t: 5, p: 105 }, tol)).toBe(false);
  });

  it('top-most hit, handles and move', () => {
    const h: Drawing = { id: 'h', kind: 'hline', p: 105 };
    expect(hitTestAll([line, h], { t: 5, p: 105 }, tol)?.id).toBe('h');
    expect(hitHandle(line, { t: 10.2, p: 110.3 }, tol)).toBe('b');
    const m = moveDrawing(line, 5, -2);
    expect(m).toMatchObject({ a: { t: 5, p: 98 }, b: { t: 15, p: 108 } });
  });

  it('serialises per symbol, validates on load, survives corrupt data', () => {
    const list: Drawing[] = [line, { id: 't', kind: 'text', at: { t: 1, p: 2 }, text: 'note' }];
    const json = serializeDrawings('BTCUSDT', list, 123);
    const file: DrawingsFile = parseDrawings(json);
    expect(file).toEqual({ version: 1, symbol: 'BTCUSDT', savedAt: 123, drawings: list });
    const bad = JSON.stringify({ version: 1, symbol: 'X', drawings: [{ id: 'q', kind: 'trendline', a: { t: 0 } }, list[1]] });
    expect(parseDrawings(bad).drawings).toEqual([list[1]]);
    expect(() => parseDrawings(JSON.stringify({ version: 99, symbol: 'X', drawings: [] }))).toThrow();

    const m = new Map<string, string>();
    const store = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
    saveDrawings(store, 'btcusdt', list);
    expect(loadDrawings(store, 'BTCUSDT')).toEqual(list);
    expect(loadDrawings(store, 'ETHUSDT')).toEqual([]);
    m.set('trademax.drawings.ETHUSDT', '{not json');
    expect(loadDrawings(store, 'ETHUSDT')).toEqual([]);
    saveDrawings(store, 'BTCUSDT', []);
    expect(m.size).toBe(1);
  });
});
