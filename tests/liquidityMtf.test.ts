import { describe, expect, it } from 'vitest';
import type { ExpBar } from '../src/indicators/expansion';
import { baselineProbability, bookPools, drawProbability, firstTouch, LiquidityEngine, liquidationClusters } from '../src/indicators/liquidityMap';
import { analyzeTf, resampleBars, topDown } from '../src/indicators/mtf';
import type { Ohlcv } from '../src/indicators/library';
import { REVERSAL_DEFAULTS, reversalConfirm } from '../src/indicators/reversalPack';
import { reversalTrade } from '../src/indicators/reversalTrade';

const H = 3_600_000;
const bar = (i: number, o: number, h: number, l: number, c: number): ExpBar => ({ t: i * H, o, h, l, c, v: 1 });

describe('liquidity pools', () => {
  it('finds swing highs, merges equal highs, and records a sweep', () => {
    const e = new LiquidityEngine({ swingLen: 2, eqTolAtr: 0.3, maxPools: 40, periodLevels: false });
    const path = [100, 105, 110, 105, 100, 102, 106, 109.9, 106, 103, 101, 100];
    path.forEach((p, i) => e.push(bar(i, p, p + 0.2, p - 0.2, p)));
    const bsl = e.pools.filter((p) => p.side === 'buy');
    expect(bsl).toHaveLength(1);
    expect(bsl[0]).toMatchObject({ kind: 'equal', touches: 2 });
    expect(bsl[0].price).toBeCloseTo(110.2, 6);
    // Wick through the equal highs and close back below → sweep (stop run), pool removed.
    e.push(bar(12, 100, 111, 99.8, 105));
    expect(e.sweeps.at(-1)).toMatchObject({ how: 'sweep' });
    expect(e.pools.some((p) => p.side === 'buy' && p.price > 110)).toBe(false);
  });

  it('adds prior day highs / lows as stronger pools', () => {
    const e = new LiquidityEngine({ swingLen: 3, eqTolAtr: 0.1, maxPools: 40, periodLevels: true });
    for (let i = 0; i < 24; i++) e.push(bar(i, 100, 101 + (i === 5 ? 4 : 0), 99 - (i === 9 ? 4 : 0), 100));
    e.push(bar(24, 100, 100.5, 99.5, 100)); // new UTC day
    const pdh = e.pools.find((p) => p.kind === 'pdh' || (p.price === 105 && p.side === 'buy'));
    expect(pdh?.price).toBe(105);
    expect(pdh!.strength).toBeGreaterThanOrEqual(2);
    expect(e.pools.find((p) => p.side === 'sell' && p.price === 95)).toBeDefined();
  });

  it('draw maths: no model = random walk; first touch', () => {
    const f = { above: {} as never, below: {} as never, du: 1, dd: 3, x: [Math.log(3), 0, 0, 0, 0] };
    expect(drawProbability(f)).toBeCloseTo(0.75, 10);
    expect(baselineProbability(f)).toBeCloseTo(0.75, 10);
    const bars = [bar(0, 100, 100, 100, 100), bar(1, 100, 101, 99.5, 100), bar(2, 100, 103, 100, 102)];
    expect(firstTouch(bars, 0, 102, 98, 10)).toBe(1);
    expect(firstTouch(bars, 0, 101, 99.5, 10)).toBeUndefined(); // both inside one bar
  });

  it('book walls need size AND persistence; liquidation clusters sum by price bin', () => {
    const cols = [];
    for (let t = 0; t < 20; t++) {
      const m = new Map<number, number>([
        [99, 1],
        [98, 1],
        [101, 1],
        [102, 1],
        [97, 50],
      ]);
      if (t % 10 === 0) m.set(103, 400); // flashed twice — not persistent
      cols.push({ ts: t * 1000, liquidity: m, bestBid: 0.99, bestAsk: 1.01 });
    }
    const z = bookPools(cols, 0.01, 0);
    expect(z.map((x) => x.lo)).toEqual([0.97]);
    expect(z[0].side).toBe('bid');
    const c = liquidationClusters(
      [
        { ts: 5, price: 100.1, usd: 1e6, liquidated: 'longs' },
        { ts: 6, price: 99.9, usd: 5e5, liquidated: 'longs' },
        { ts: 7, price: 110, usd: 1e5, liquidated: 'shorts' },
      ],
      0,
      1,
    );
    expect(c[0]).toMatchObject({ price: 100, usd: 1.5e6, count: 2 });
  });
});

describe('top-down MTF', () => {
  const trend = (n: number, step: number, t0 = 0, ms = H) => {
    const out: ExpBar[] = [];
    let p = 100;
    for (let i = 0; i < n; i++) {
      const o = p;
      p += step + Math.sin(i / 3) * 0.6; // waves so swings exist
      out.push({ t: t0 + i * ms, o, h: Math.max(o, p) + 0.2, l: Math.min(o, p) - 0.2, c: p, v: 1 });
    }
    return out;
  };

  it('reads an up-trend as up and a down-trend as down', () => {
    const up = analyzeTf('1H', trend(200, 0.3))!;
    expect(up.trend).toBe('up');
    expect(up.score).toBeGreaterThanOrEqual(2);
    expect(analyzeTf('1H', trend(200, -0.3))!.trend).toBe('down');
  });

  it('builds a bullish plan with invalidation when the higher timeframes agree', () => {
    const td = topDown(['1D', '4H', '1H', '15m', '5m'].map((tf) => analyzeTf(tf, trend(200, 0.3))!));
    expect(td.bias).toBe('bullish');
    expect(td.fullyAligned).toBe(true);
    expect(td.plan.join(' ')).toMatch(/Bias bullish/);
    expect(td.plan.join(' ')).toMatch(/Invalidation: below the 1H swing low/);
  });

  it('resamples finer candles into higher-timeframe buckets', () => {
    const r = resampleBars(trend(48, 0.1, 0, H), 4 * H);
    expect(r).toHaveLength(12);
    expect(r[0].t).toBe(0);
  });
});

describe('Reversal Confirm stop and the 5m entry + exit indicator', () => {
  // Same strong-swing random walk as tests/reversalPack.test.ts (produces both buy and sell reversals).
  function data(n = 3000): Ohlcv {
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const d: Ohlcv = { time: [], open: [], high: [], low: [], close: [], volume: [], delta: [] };
    let p = 1000;
    for (let i = 0; i < n; i++) {
      const o = p;
      const c = o + (rnd() - 0.5) * 3 + Math.sin(i / 30) * 3;
      d.time.push(i * 300_000);
      d.open.push(o);
      d.close.push(c);
      d.high.push(Math.max(o, c) + rnd() * 2);
      d.low.push(Math.min(o, c) - rnd() * 2);
      d.volume.push(1);
      d.delta.push(0);
      p = c;
    }
    return d;
  }

  it('puts the default stop at least as far as the original retest-candle stop', () => {
    const d = data();
    const a = reversalConfirm(d, { ...REVERSAL_DEFAULTS, stopAt: 'extreme' });
    const b = reversalConfirm(d, { ...REVERSAL_DEFAULTS, stopAt: 'candle' });
    let checked = 0;
    for (let i = 0; i < d.close.length - 1; i++) {
      if (!a.signal[i] || !Number.isFinite(a.stop[i + 1]) || !Number.isFinite(b.stop[i + 1])) continue;
      const dir = Math.sign(a.signal[i]);
      expect(dir * (d.close[i] - a.stop[i + 1])).toBeGreaterThanOrEqual(dir * (d.close[i] - b.stop[i + 1]) - 1e-9);
      checked++;
    }
    expect(checked).toBeGreaterThan(0);
  });

  it('places limits, fills, trails and exits — causally (a shorter history gives the same past)', () => {
    const d = data();
    const full = reversalTrade(d);
    const fills = full.buyIn.filter(Number.isFinite).length + full.sellIn.filter(Number.isFinite).length;
    const exits = full.exitWin.filter(Number.isFinite).length + full.exitLoss.filter(Number.isFinite).length;
    expect(fills).toBeGreaterThan(0);
    expect(exits).toBeGreaterThan(0);
    expect(exits).toBeLessThanOrEqual(fills);
    for (const r of full.resultR) if (Number.isFinite(r)) expect(r).toBeGreaterThanOrEqual(-1.000001);
    const cut = 2000;
    const sl = (a: number[]) => a.slice(0, cut);
    const part = reversalTrade({ time: sl(d.time), open: sl(d.open), high: sl(d.high), low: sl(d.low), close: sl(d.close), volume: sl(d.volume), delta: sl(d.delta) });
    const f = (a: number[]) => a.map((x) => (Number.isFinite(x) ? Number(x.toFixed(9)) : null));
    for (const k of ['buyIn', 'sellIn', 'exitWin', 'exitLoss', 'resultR']) expect(f(full[k].slice(0, cut - 120)), k).toEqual(f(part[k].slice(0, cut - 120)));
  });

  it('books a fill whose stop trades in the same candle as a −1 R loss (never silently cancelled)', () => {
    const d = data();
    const base = reversalTrade(d);
    // Find a filled trade and widen its fill candle down / up through the stop: the limit fills, the stop is hit.
    let i = -1;
    for (let k = 0; k < d.close.length; k++) if (Number.isFinite(base.buyIn[k]) || Number.isFinite(base.sellIn[k])) { i = k; break; }
    expect(i).toBeGreaterThan(0);
    const long = Number.isFinite(base.buyIn[i]);
    const stop = base.stop[i];
    const m: Ohlcv = { ...d, high: [...d.high], low: [...d.low] };
    if (long) m.low[i] = stop - 1;
    else m.high[i] = stop + 1;
    const r = reversalTrade(m);
    expect(long ? r.buyIn[i] : r.sellIn[i]).toBeCloseTo(long ? base.buyIn[i] : base.sellIn[i], 9);
    expect(r.resultR[i]).toBe(-1);
    expect(r.exitLoss[i]).toBeCloseTo(stop, 9);
    expect(r.state[i]).toBe(0);
  });
});
