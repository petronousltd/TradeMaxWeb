import { describe, expect, it } from 'vitest';
import type { FootprintBar } from '../src/core/types';
import {
  absorptionCandleAt,
  classifyAbsorption,
  cvdDivergences,
  DEFAULT_DELTA_STATS,
  DEFAULT_DIV,
  DEFAULT_PRESSURE,
  DEFAULT_VOL_SETUP,
  deltaStats,
  deltaSummary,
  developingDivergence,
  pressureSeries,
  PressureStore,
  rowsImbalance,
  swingDivergences,
  volumeScore,
  volumeSetups,
} from '../src/indicators/flowPack';
import {
  alignCloses,
  atrAt,
  atrHistoricalAvg,
  atrRiskTable,
  correlationRegime,
  correlationWindows,
  DEFAULT_ATR_RISK,
  DEFAULT_TM,
  logReturns,
  parseLeg,
  pearson,
  percentileRank,
  periodsPerYear,
  riskGate,
  rvCloseToClose,
  rvParkinson,
  structureLevels,
  TmConfig,
  tmManage,
  tmPlan,
} from '../src/indicators/flowPackRisk';
import { atr as mpAtr, DEFAULT_SIZING, positionSize } from '../src/indicators/marketplaceSuite';

const MIN = 60_000;

function bar(i: number, o: number, h: number, l: number, c: number, delta = 0, volume = 100, extra: Partial<FootprintBar> = {}): FootprintBar {
  return {
    start: i * MIN,
    open: o,
    high: h,
    low: l,
    close: c,
    volume,
    delta,
    maxDelta: Math.max(0, delta),
    minDelta: Math.min(0, delta),
    trades: 1,
    levels: new Map(),
    ...extra,
  };
}

/** Bars from a high/low path (close mid), with per-bar delta. */
function path(highs: number[], deltas: number[], approxAt: number[] = []): FootprintBar[] {
  return highs.map((h, i) => bar(i, h - 1, h, h - 2, h - 1, deltas[i] ?? 0, 100, approxAt.includes(i) ? { approx: true } : {}));
}

// ─────────────────────────── 1. Divergences ───────────────────────────

describe('CVD / price divergences', () => {
  // Two swing highs at 3 and 9 (9 higher); CVD rises to 3 then falls → regular bearish divergence.
  const highs = [10, 11, 12, 15, 12, 11, 10, 11, 13, 17, 13, 12, 11, 10];
  const deltas = [5, 5, 5, 20, -10, -10, -5, 2, 2, 2, -10, -5, -5, -5];
  const bars = path(highs, deltas);
  const cfg = { ...DEFAULT_DIV, left: 2, right: 2, minGap: 2 };

  it('finds a regular bearish divergence confirmed `right` bars after the second pivot', () => {
    const d = cvdDivergences(bars, cfg);
    const bear = d.filter((x) => x.dir === 'bear');
    expect(bear).toHaveLength(1);
    expect(bear[0]).toMatchObject({ type: 'regular', from: 3, to: 9, confirmedAt: 11, priceFrom: 15, priceTo: 17 });
    expect(bear[0].oscTo).toBeLessThan(bear[0].oscFrom);
  });

  it('never looks ahead: every prefix reports exactly the divergences already confirmed in it', () => {
    const full = cvdDivergences(bars, cfg);
    for (let k = 1; k <= bars.length; k++) {
      const pre = cvdDivergences(bars.slice(0, k), cfg);
      expect(pre).toEqual(full.filter((d) => d.confirmedAt <= k - 1));
    }
    // Not yet confirmed one bar before confirmation.
    expect(cvdDivergences(bars.slice(0, 11), cfg).some((d) => d.to === 9)).toBe(false);
    expect(cvdDivergences(bars.slice(0, 12), cfg).some((d) => d.to === 9)).toBe(true);
  });

  it('detects hidden bullish divergence (price higher low, oscillator lower low)', () => {
    const lows = [10, 9, 8, 5, 8, 9, 10, 9, 8, 6, 8, 9, 10];
    const osc = [0, -1, -2, -5, -2, -1, 0, -2, -4, -8, -4, -2, 0];
    const d = swingDivergences(lows.map((x) => x + 2), lows, osc, osc, { ...cfg, regular: false, hidden: true });
    expect(d).toEqual([expect.objectContaining({ type: 'hidden', dir: 'bull', from: 3, to: 9, confirmedAt: 11 })]);
  });

  it('flags divergences spanning approximate bars', () => {
    const d = cvdDivergences(path(highs, deltas, [5]), cfg).find((x) => x.dir === 'bear')!;
    expect(d.approx).toBe(true);
    expect(cvdDivergences(path(highs, deltas, [0]), cfg).find((x) => x.dir === 'bear')!.approx).toBe(false);
  });

  it('reports a developing divergence on the forming bar only while price exceeds the confirmed swing', () => {
    const h = [10, 11, 15, 11, 10, 11, 16];
    const osc = [1, 2, 9, 3, 2, 3, 5];
    const dev = developingDivergence(h, h.map((x) => x - 2), osc, osc, { ...cfg, minGap: 2 });
    expect(dev).toMatchObject({ dir: 'bear', from: 2, to: 6 });
    expect(developingDivergence([...h.slice(0, -1), 14], h.map((x) => x - 2), osc, osc, cfg)).toBeUndefined();
  });
});

// ─────────────────────────── 2. Delta stats ───────────────────────────

describe('delta analysis', () => {
  it('computes delta %, close-in-range, averages, extremes, exhaustion, divergence and session CVD', () => {
    const bars: FootprintBar[] = [];
    for (let i = 0; i < 10; i++) bars.push(bar(i, 100, 101, 99, 100.5, i % 2 ? 10 : -10, 100));
    bars.push(bar(10, 100, 103, 100, 102.5, 40, 100)); // extreme buy (avg buy 10 → 40 ≥ 2×)
    bars.push(bar(11, 102, 102.5, 99, 99.5, -5, 100)); // closes below the extreme bar low → absorption
    bars.push(bar(12, 100, 101, 99, 99.5, 10, 100, { maxDelta: 40, minDelta: 0 })); // spiked 40 (≥ 2 × avg buy 16), kept 10 → exhaustion; down close with buying → divergence
    const sess = (i: number) => i === 11;
    const st = deltaStats(bars, sess, { ...DEFAULT_DELTA_STATS, lookback: 10 });
    expect(st[10].avgBuy).toBeCloseTo(10);
    expect(st[10].avgSell).toBeCloseTo(-10);
    expect(st[10].pct).toBeCloseTo(40);
    expect(st[10].extreme).toBe('bull');
    expect(st[10].closeInRange).toBe(1);
    expect(st[11].absorption).toEqual({ dir: 'bear', from: 10 });
    expect(st[12].exhaustion).toBe('bear');
    expect(st[12].divergence).toBe('bear');
    expect(st[12].closeInRange).toBeCloseTo(10 / 40);
    // Session CVD restarts at bar 11.
    expect(st[10].sessionCvd).toBe(40);
    expect(st[11].newSession).toBe(true);
    expect(st[11].sessionCvd).toBe(-5);
    expect(st[12].sessionCvd).toBe(5);
    const sum = deltaSummary(st, 11, 10);
    expect(sum.sessionExtremes).toEqual({ buy: 0, sell: 0 });
    expect(sum.sessionCvd).toBe(5);
  });

  it('values at bar i do not depend on later bars and approx share is reported', () => {
    const bars = Array.from({ length: 30 }, (_, i) => bar(i, 100, 101, 99, 100, ((i * 7) % 11) - 5, 50, i < 5 ? { approx: true } : {}));
    const full = deltaStats(bars);
    const pre = deltaStats(bars.slice(0, 20));
    expect(pre).toEqual(full.slice(0, 20));
    expect(deltaSummary(full, 0, 10).approxShare).toBe(0);
    expect(deltaSummary(full, 0, 30).approxShare).toBeCloseTo(5 / 30);
  });
});

// ─────────────────────────── 3. Absorption candle ───────────────────────────

describe('absorption candle', () => {
  const cfg = { lookback: 10, minShare: 0.15, effortRatio: 0.35 };
  it('classifies absorption, effort without result, aligned and neutral', () => {
    expect(classifyAbsorption({ open: 100, close: 99.5, delta: 40, volume: 100 }, 0.05, cfg)).toBe('absorbBuy');
    expect(classifyAbsorption({ open: 100, close: 100, delta: -40, volume: 100 }, 0.05, cfg)).toBe('absorbSell');
    expect(classifyAbsorption({ open: 100, close: 100.2, delta: 40, volume: 100 }, 0.05, cfg)).toBe('effort'); // implied 2.0, moved 0.2
    expect(classifyAbsorption({ open: 100, close: 102, delta: 40, volume: 100 }, 0.05, cfg)).toBe('aligned');
    expect(classifyAbsorption({ open: 100, close: 98, delta: 5, volume: 100 }, 0.05, cfg)).toBe('neutral');
  });

  it('builds a delta-shaped candle calibrated on prior bars only', () => {
    // Prior bars: |move| 1 per 10 delta → k = 0.1 price per delta.
    const bars = Array.from({ length: 10 }, (_, i) => bar(i, 100, 101, 99, i % 2 ? 101 : 99, i % 2 ? 10 : -10, 100));
    bars.push(bar(10, 100, 100.5, 99.5, 100, 30, 100, { maxDelta: 35, minDelta: -5 }));
    const c = absorptionCandleAt(bars, 10, cfg);
    expect(c.close).toBeCloseTo(103);
    expect(c.high).toBeCloseTo(103.5);
    expect(c.low).toBeCloseTo(99.5);
    expect(c.cls).toBe('absorbBuy');
    // Changing this bar does not change the calibration of the previous one.
    const before = absorptionCandleAt(bars, 9, cfg);
    bars[10] = bar(10, 100, 120, 90, 80, -999, 1000);
    expect(absorptionCandleAt(bars, 9, cfg)).toEqual(before);
  });
});

// ─────────────────────────── 4. Pressure ───────────────────────────

describe('book pressure', () => {
  it('measures row imbalance of N rows each side', () => {
    const liq = new Map<number, number>([
      [100, 30],
      [99, 10],
      [98, 1000],
      [101, 10],
      [102, 10],
    ]);
    expect(rowsImbalance(liq, 100, 101, 2)).toBeCloseTo((40 - 20) / 60);
    expect(rowsImbalance(new Map(), 100, 101, 2)).toBeUndefined();
  });

  it('aggregates samples per bar and smooths with hysteresis flips', () => {
    const st = new PressureStore(MIN);
    st.add(0, 0.5);
    st.add(30_000, 0.3);
    st.add(30_000, 0.9); // duplicate ts ignored
    st.add(MIN + 1, -0.6);
    st.add(3 * MIN, 0.05);
    expect(st.bars.get(0)).toMatchObject({ n: 2, min: 0.3, max: 0.5, last: 0.3 });
    const bars = [0, 1, 2, 3].map((i) => ({ start: i * MIN }));
    const p = pressureSeries(bars, st.bars, { ...DEFAULT_PRESSURE, smooth: 1, threshold: 0.1 });
    expect(p[0].avg).toBeCloseTo(0.4);
    expect(p[0].side).toBe('bull');
    expect(p[1].flip).toBe('bear');
    expect(Number.isNaN(p[2].avg)).toBe(true);
    expect(p[2].smooth).toBeCloseTo(-0.6); // EMA carried through the gap
    expect(p[3].side).toBe('bear'); // 0.05 is inside the ±0.1 band → no flip
    expect(p[3].flip).toBeUndefined();
  });
});

// ─────────────────────────── 5. Volume-extreme setups ───────────────────────────

describe('volume-extreme setups', () => {
  const base = () => Array.from({ length: 30 }, (_, i) => bar(i, 100, 101, 99, 100, 0, 100 + (i % 3)));
  it('scores volume with z / sma / percentile', () => {
    const v = [...Array(20).fill(10), 30];
    expect(volumeScore(v, 20, 20, 'sma')).toBeCloseTo(3);
    expect(volumeScore(v, 20, 20, 'pct')).toBe(100);
    expect(volumeScore(v, 20, 20, 'z')).toBeUndefined(); // zero σ
  });

  it('marks a setup only when all enabled conditions align', () => {
    const bars = base();
    bars.push(bar(30, 100, 104, 99, 103.8, 300, 1000)); // bull: close in the top third, buying
    bars.push(bar(31, 100, 104, 99, 103.8, -300, 1000)); // close high but selling → no delta agreement
    const s = volumeSetups(bars, 0.25, { ...DEFAULT_VOL_SETUP, lookback: 30 });
    const a = s.find((x) => x.i === 30)!;
    const b = s.find((x) => x.i === 31)!;
    expect(a).toMatchObject({ dir: 'bull', setup: true, conditions: { closeThird: true, deltaAgree: true } });
    expect(b.setup).toBe(false);
    expect(volumeSetups(bars, 0.25, { ...DEFAULT_VOL_SETUP, lookback: 30, deltaAgree: false }).find((x) => x.i === 31)!.setup).toBe(true);
  });

  it('at-level uses only levels known before the bar (confirmed swings + supplied levels)', () => {
    const bars = base();
    bars[20] = bar(20, 100, 101, 95, 100, 0, 100); // swing low 95, confirmed at bar 23
    bars.push(bar(30, 96, 100, 95.25, 99.8, 300, 1000));
    const cfg = { ...DEFAULT_VOL_SETUP, lookback: 30, atLevel: true, tolTicks: 1 };
    const s = volumeSetups(bars, 0.25, cfg).find((x) => x.i === 30)!;
    expect(s).toMatchObject({ setup: true, level: 95 });
    expect(volumeSetups(bars, 0.25, { ...cfg, tolTicks: 0.5 }).find((x) => x.i === 30)!.setup).toBe(false);
    expect(volumeSetups(bars, 0.25, { ...cfg, tolTicks: 0.5 }, (i) => (i === 30 ? [95.3] : [])).find((x) => x.i === 30)!.level).toBe(95.3);
    // `from` evaluates only the forming bar.
    expect(volumeSetups(bars, 0.25, cfg, undefined, 30).map((x) => x.i)).toEqual([30]);
  });
});

// ─────────────────────────── 6. Correlation ───────────────────────────

function refCorr(a: number[], b: number[]): number {
  const n = a.length;
  const ma = a.reduce((s, x) => s + x, 0) / n;
  const mb = b.reduce((s, x) => s + x, 0) / n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    num += (a[i] - ma) * (b[i] - mb);
    da += (a[i] - ma) ** 2;
    db += (b[i] - mb) ** 2;
  }
  return num / Math.sqrt(da * db);
}

describe('rolling correlation', () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5;
  const A: number[] = [100];
  const B: number[] = [50];
  for (let i = 1; i < 260; i++) {
    const c = rnd();
    A.push(A[i - 1] * Math.exp(0.01 * c + 0.004 * rnd()));
    B.push(B[i - 1] * Math.exp(0.01 * c + 0.006 * rnd()));
  }

  it('matches a reference Pearson implementation on log returns for every window', () => {
    const cells = correlationWindows(A, B, [20, 50, 100, 200]);
    const ra = logReturns(A);
    const rb = logReturns(B);
    for (const c of cells) {
      expect(c.n).toBe(c.window);
      expect(c.value).toBeCloseTo(refCorr(ra.slice(-c.window), rb.slice(-c.window)), 10);
      expect(c.prev).toBeCloseTo(refCorr(ra.slice(-c.window - 1, -1), rb.slice(-c.window - 1, -1)), 10);
    }
    expect(pearson([1, 2, 3, 4], [2, 4, 6, 8])).toBeCloseTo(1);
    expect(pearson([1, 2, 3, 4], [8, 6, 4, 2])).toBeCloseTo(-1);
    expect(pearson([1, 1, 1], [1, 2, 3])).toBeUndefined();
  });

  it('aligns on shared bar starts and classifies the regime', () => {
    const al = alignCloses(
      [
        { start: 3, close: 30 },
        { start: 1, close: 10 },
        { start: 2, close: 20 },
      ],
      [
        { start: 2, close: 2 },
        { start: 3, close: 3 },
        { start: 4, close: 4 },
      ],
    );
    expect(al).toEqual({ ts: [2, 3], a: [20, 30], b: [2, 3] });
    const cell = (window: number, value: number) => ({ window, value, n: window });
    expect(correlationRegime([cell(20, 0.9), cell(200, 0.85)])).toBe('aligned');
    expect(correlationRegime([cell(20, 0.1), cell(200, 0.85)])).toBe('breakdown');
    expect(correlationRegime([cell(20, -0.8), cell(200, -0.9)])).toBe('inverse');
    expect(correlationRegime([cell(20, 0.4), cell(200, 0.5)])).toBe('weak');
    expect(correlationRegime([])).toBe('n/a');
  });

  it('parses pair legs', () => {
    expect(parseLeg('chart', 'BTC')).toEqual({ chart: true });
    expect(parseLeg('auto', 'BTC')).toEqual({ kind: 'hyperliquid', symbol: 'ETH' });
    expect(parseLeg('auto', 'xyz:XYZ100')).toEqual({ kind: 'hyperliquid', symbol: 'xyz:SP500' });
    expect(parseLeg('hyperliquid xyz:SP500', '')).toEqual({ kind: 'hyperliquid', symbol: 'xyz:SP500' });
    expect(parseLeg('', 'BTC')).toBeUndefined();
  });
});

// ─────────────────────────── 7. Realised volatility ───────────────────────────

describe('realised volatility', () => {
  it('close-to-close on alternating ±r returns', () => {
    const r = 0.01;
    const closes = [100];
    for (let i = 1; i <= 20; i++) closes.push(closes[i - 1] * Math.exp(i % 2 ? r : -r));
    const ppy = periodsPerYear(86_400_000); // daily → 365
    expect(ppy).toBeCloseTo(365);
    // 20 returns, mean 0, sample variance = 20 r² / 19.
    expect(rvCloseToClose(closes, 20, ppy)).toBeCloseTo(Math.sqrt(((20 * r * r) / 19) * 365), 12);
    expect(rvCloseToClose([100], 20, ppy)).toBeUndefined();
  });

  it('Parkinson on a constant high/low ratio', () => {
    const x = 0.02;
    const highs = Array(30).fill(100 * Math.exp(x));
    const lows = Array(30).fill(100);
    expect(rvParkinson(highs, lows, 20, 365)).toBeCloseTo(Math.sqrt(((x * x) / (4 * Math.LN2)) * 365), 12);
    expect(percentileRank([1, 2, 3, 4], 3.5)).toBe(75);
  });
});

// ─────────────────────────── 8. ATR risk ───────────────────────────

describe('ATR risk', () => {
  const bars = Array.from({ length: 40 }, (_, i) => bar(i, 100, 100 + (i % 5) + 1, 100 - (i % 3) - 1, 100, 0));
  it('ATR at a past bar uses only bars up to it and matches Position size ATR', () => {
    expect(atrAt(bars, 30, 14)).toBeCloseTo(mpAtr(bars.slice(0, 31), 14)!);
    const changed = bars.map((b, i) => (i > 30 ? bar(i, 100, 200, 50, 100) : b));
    expect(atrAt(changed, 30, 14)).toBe(atrAt(bars, 30, 14));
    const hist = atrHistoricalAvg(bars, 39, 14, 5)!;
    const manual = [35, 36, 37, 38, 39].reduce((s, i) => s + atrAt(bars, i, 14)!, 0) / 5;
    expect(hist).toBeCloseTo(manual);
  });

  it('builds the ATR-multiple table with the Position size engine', () => {
    const r = atrRiskTable({ ...DEFAULT_ATR_RISK, account: 10_000, riskPct: 1, tickSize: 0.25, tickValue: 5, lotStep: 1, multiples: [1, 2] }, 5000, 10, 0.25);
    expect(r.budget).toBe(100);
    expect(r.atrPct).toBeCloseTo(0.2);
    // 1×ATR = 10 points = 40 ticks × $5 = $200 per contract → 0 contracts at $100 risk; 2× → 0 too.
    expect(r.rows[0]).toMatchObject({ mult: 1, ticks: 40, qty: 0, longStop: 4990, shortStop: 5010 });
    const z = atrRiskTable({ ...DEFAULT_ATR_RISK, account: 10_000, riskPct: 0, riskUsd: 1000, tickSize: 0.25, tickValue: 5, multiples: [1] }, 5000, 10, 0.25);
    expect(z.rows[0].qty).toBe(5); // $1000 / $200
    expect(z.rows[0].riskUsd).toBe(1000);
    expect(z.rows[0].riskPct).toBeCloseTo(10);
    const ps = positionSize({ ...DEFAULT_SIZING, account: 1000, riskPct: 100, tickSize: 0.25, tickValue: 5, slMode: 'atr', atrMult: 1 }, { price: 5000, rowSize: 0.25, barHigh: 5000, barLow: 5000, atr: 10 });
    expect(z.rows[0].qty).toBe(ps.long.qty);
  });
});

// ─────────────────────────── 9. Trade manager ───────────────────────────

describe('paper trade manager', () => {
  const cfg: TmConfig = { ...DEFAULT_TM, account: 10_000, riskPct: 1, tickSize: 0.25, tickValue: 5, lotStep: 1, atrMult: 1, targetR: 2, bufferTicks: 2 };
  const m = { price: 5000, rowSize: 0.25, atr: 5, swingLow: 4996, swingHigh: 5010 };

  it('sizes from risk for ticks / ATR / structure / both', () => {
    const atrP = tmPlan(cfg, 'long', m);
    expect(atrP).toMatchObject({ ok: true, stop: 4995, stopTicks: 20, qty: 1, target: 5010, riskUsd: 100 });
    const ticks = tmPlan({ ...cfg, stopMode: 'ticks', stopTicks: 8 }, 'short', m);
    expect(ticks).toMatchObject({ ok: true, stop: 5002, stopTicks: 8, qty: 2, target: 4996 });
    const st = tmPlan({ ...cfg, stopMode: 'structure' }, 'long', m);
    expect(st).toMatchObject({ stop: 4995.5, stopTicks: 18, qty: 1 });
    const both = tmPlan({ ...cfg, stopMode: 'both' }, 'long', m); // wider of 20 (ATR) and 18 (structure)
    expect(both.stopTicks).toBe(20);
    expect(tmPlan({ ...cfg, stopMode: 'structure' }, 'long', { ...m, swingLow: undefined }).ok).toBe(false);
    expect(tmPlan({ ...cfg, riskPct: 0.1 }, 'long', m)).toMatchObject({ ok: false, qty: 0 });
    expect(tmPlan({ ...cfg, stopMode: 'ticks', stopTicks: 1, maxQty: 3 }, 'long', m).qty).toBe(3);
  });

  it('moves the stop to breakeven at +X R and trails only in the trade’s favour', () => {
    const pos = { side: 'long' as const, entry: 5000, stop: 4995, risk: 5 };
    expect(tmManage(cfg, pos, { ...m, price: 5004 })).toBeUndefined(); // 0.8R
    expect(tmManage(cfg, pos, { ...m, price: 5005 })).toEqual({ stop: 5000.25, reason: 'breakeven' });
    const trail = { ...cfg, trail: 'ticks' as const, trailStartR: 1.5, trailTicks: 8 };
    expect(tmManage(trail, pos, { ...m, price: 5010 })).toEqual({ stop: 5008, reason: 'trail' });
    // Already tighter than the trail candidate → no change.
    expect(tmManage(trail, { ...pos, stop: 5009 }, { ...m, price: 5010 })).toBeUndefined();
    const short = { side: 'short' as const, entry: 5000, stop: 5005, risk: 5 };
    expect(tmManage({ ...cfg, trail: 'atr', trailStartR: 1, trailAtrMult: 1 }, short, { ...m, price: 4990, atr: 4 })).toEqual({ stop: 4994, reason: 'trail' });
    expect(tmManage({ ...cfg, beAtR: 0, trail: 'structure', trailStartR: 1 }, pos, { ...m, price: 5010, swingLow: 5004 })).toEqual({ stop: 5003.5, reason: 'trail' });
  });

  it('locks new entries at the daily loss cap, loss streak or trade count', () => {
    const g = { maxDailyLoss: 200, maxConsecLosses: 3, maxTrades: 5 };
    expect(riskGate(g, [{ pnl: -150 }, { pnl: 40 }])).toMatchObject({ blocked: false, realised: -110, trades: 2, consecLosses: 0 });
    expect(riskGate(g, [{ pnl: -150 }, { pnl: -50 }]).blocked).toBe(true);
    expect(riskGate(g, [{ pnl: 100 }, { pnl: -10 }, { pnl: -10 }, { pnl: -10 }]).reason).toMatch(/consecutive/);
    expect(riskGate(g, Array(5).fill({ pnl: 1 })).reason).toMatch(/max 5 trades/);
    expect(riskGate({ maxDailyLoss: 0, maxConsecLosses: 0, maxTrades: 0 }, [{ pnl: -1e6 }]).blocked).toBe(false);
  });

  it('finds the last confirmed swing levels around price', () => {
    const highs = [10, 11, 14, 11, 10, 9, 8, 9, 10, 11, 12];
    const bars = highs.map((h, i) => bar(i, h - 1, h, h - 2, h - 1));
    expect(structureLevels(bars, 2, 11)).toEqual({ swingHigh: 14, swingLow: 6 });
  });
});
