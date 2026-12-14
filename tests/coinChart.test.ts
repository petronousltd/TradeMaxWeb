import { describe, expect, it } from 'vitest';
import {
  applySwap,
  boxesOverlap,
  bubbleRadius,
  emaSeries,
  fmtPrice,
  mergeCandles,
  niceTicks,
  overlaps,
  placeLabels,
  planLevels,
  positionLevels,
  rsiSeries,
  spreadLabels,
  swapBubbles,
  tfSpec,
  timeStep,
  TIMEFRAMES,
  viewWindow,
  vwapSeries,
  zoomAt,
} from '../src/coin/coinChart';
import type { RoundTrip } from '../src/coin/coinJournal';
import type { Candle } from '../src/coin/parsers';
import { exitPlan } from '../src/coin/pumpModel';

const M = 60_000;
const candle = (t: number, c: number, v = 10): Candle => ({ t, o: c, h: c * 1.01, l: c * 0.99, c, v });

describe('timeframes', () => {
  it('maps every timeframe to GeckoTerminal minute / hour / day + aggregate', () => {
    expect(TIMEFRAMES.map((t) => `${t.id}=${t.gt}/${t.aggregate}`)).toEqual(['1m=minute/1', '5m=minute/5', '15m=minute/15', '1h=hour/1', '4h=hour/4', '1d=day/1']);
    expect(tfSpec('4h').ms).toBe(4 * 60 * M);
    expect(tfSpec('nope').id).toBe('5m');
  });
});

describe('candles', () => {
  it('merges a fresh page (fresh wins, extremes kept, sorted, capped)', () => {
    const old = [candle(0, 1), { ...candle(M, 2), h: 9 }];
    const fresh = [candle(M, 2.5), candle(2 * M, 3)];
    const m = mergeCandles(old, fresh);
    expect(m.map((k) => k.t)).toEqual([0, M, 2 * M]);
    expect(m[1].c).toBe(2.5);
    expect(m[1].h).toBe(9);
    expect(mergeCandles(old, fresh, 2).map((k) => k.t)).toEqual([M, 2 * M]);
  });

  it('applies live swaps to the forming candle and opens the next bucket', () => {
    let c: Candle[] = [{ t: 0, o: 1, h: 1.2, l: 0.9, c: 1, v: 100 }];
    c = applySwap(c, { ts: 30_000, priceUsd: 1.5, usd: 50, kind: 'buy' }, M);
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ h: 1.5, c: 1.5, v: 150 });
    c = applySwap(c, { ts: M + 1, priceUsd: 0.8, usd: 10, kind: 'sell' }, M);
    expect(c).toHaveLength(2);
    expect(c[1]).toMatchObject({ t: M, o: 1.5, h: 1.5, l: 0.8, c: 0.8, v: 10 });
    // Older than the last candle: ignored.
    expect(applySwap(c, { ts: 10, priceUsd: 9, usd: 1, kind: 'buy' }, M)).toBe(c);
  });
});

describe('indicators', () => {
  const closes = Array.from({ length: 60 }, (_, i) => 100 + i);
  it('EMA is NaN until warmed up, then follows the trend', () => {
    const e = emaSeries(closes, 20);
    expect(Number.isNaN(e[18])).toBe(true);
    expect(e[19]).toBeGreaterThan(100);
    expect(e[59]).toBeLessThan(closes[59]);
  });
  it('RSI is 100 on a straight rally and NaN before n bars', () => {
    const r = rsiSeries(closes, 14);
    expect(Number.isNaN(r[13])).toBe(true);
    expect(r[14]).toBe(100);
    const flat = rsiSeries(Array(30).fill(5), 14);
    expect(flat[29]).toBe(50);
    const zig = rsiSeries(Array.from({ length: 40 }, (_, i) => (i % 2 ? 11 : 10)), 14);
    expect(zig[39]).toBeGreaterThan(40);
    expect(zig[39]).toBeLessThan(60);
  });
  it('VWAP weights typical price by volume and re-anchors each day', () => {
    const day = 86_400_000;
    const c: Candle[] = [
      { t: 0, o: 10, h: 10, l: 10, c: 10, v: 1 },
      { t: M, o: 20, h: 20, l: 20, c: 20, v: 3 },
      { t: day, o: 50, h: 50, l: 50, c: 50, v: 1 },
    ];
    const v = vwapSeries(c);
    expect(v[0]).toBe(10);
    expect(v[1]).toBeCloseTo(17.5);
    expect(v[2]).toBe(50);
    expect(vwapSeries(c, 0)[2]).toBeCloseTo((10 + 60 + 50) / 5);
  });
});

describe('markers', () => {
  it('sizes bubbles by USD (log, clamped) and drops swaps outside the candles', () => {
    expect(bubbleRadius(0)).toBe(2.5);
    expect(bubbleRadius(1_000)).toBeGreaterThan(bubbleRadius(100));
    expect(bubbleRadius(1e12)).toBe(14);
    const c = [candle(0, 1), candle(M, 1)];
    const b = swapBubbles(
      [
        { ts: 61_000, priceUsd: 1, usd: 500, kind: 'buy' },
        { ts: 5 * M, priceUsd: 1, usd: 500, kind: 'sell' },
        { ts: 1_000, priceUsd: 1, usd: 5, kind: 'sell' },
      ],
      c,
      M,
      10,
    );
    expect(b).toHaveLength(1);
    expect(b[0]).toMatchObject({ t: M, side: 'buy' });
  });

  const trip = (o: Partial<RoundTrip>): RoundTrip =>
    ({ id: 'x', key: 'k', mode: 'real', chainId: 'base', address: '0xAbC', symbol: 'T', status: 'open', unmatched: false, openedAt: 0, holdMs: 0, qtyBought: 10, qtySold: 0, qtyOpen: 10, cost: 10, proceeds: 0, soldCost: 0, avgEntry: 1, pnlUsd: 0, pnlPct: 0, feesUsd: 0, taxPct: 0, reasons: [], fillIds: [], txHashes: [], ...o }) as RoundTrip;

  it('finds your paper and real average entries for this token only', () => {
    const r = positionLevels({ chainId: 'base', address: '0xabc', paper: { qty: 4, cost: 2 }, trips: [trip({ avgEntry: 1.25, stopPrice: 0.9 }), trip({ address: '0xother', avgEntry: 7 }), trip({ status: 'closed', avgEntry: 3 })] });
    expect(r.entry).toBe(1.25);
    expect(r.entrySource).toBe('real');
    expect(r.levels.map((l) => `${l.label}@${l.price}`)).toEqual(['Real avg entry@1.25', 'Real stop (journal)@0.9', 'Paper avg entry@0.5']);
    expect(positionLevels({ chainId: 'base', address: '0xabc' })).toEqual({ levels: [], entry: undefined, entrySource: undefined });
    // Solana addresses are case-sensitive.
    expect(positionLevels({ chainId: 'solana', address: 'AbC', trips: [trip({ chainId: 'solana', address: 'abc' })] }).levels).toHaveLength(0);
  });

  it('turns the exit plan into labelled stop / take-profit levels', () => {
    const hourly = Array.from({ length: 48 }, (_, i) => candle(i * 60 * M, 1 + (i % 5) * 0.02));
    const plan = exitPlan({ entry: 1, candles: hourly, liquidityUsd: 100_000 });
    const lv = planLevels(plan, true);
    expect(lv[0].kind).toBe('stop');
    expect(lv[0].price).toBeLessThan(1);
    expect(lv[0].label).toMatch(/^Plan@now stop/);
    expect(lv.slice(1).map((l) => l.label)).toEqual(['Plan@now TP1 2× (35%)', 'Plan@now TP2 3× (30%)', 'Plan@now TP3 5× (20%)']);
    expect(planLevels(plan, false)[1].label).toBe('Plan TP1 2× (35%)');
  });
});

describe('view window', () => {
  it('clamps zoom and pan', () => {
    expect(viewWindow(300, 120, 0)).toMatchObject({ from: 180, count: 120, offset: 0 });
    expect(viewWindow(300, 2, 0).count).toBe(10);
    expect(viewWindow(300, 120, -50).offset).toBe(-4);
    expect(viewWindow(300, 120, 1e6).offset).toBe(290);
    expect(viewWindow(20, 500, 0).count).toBe(24);
  });
  it('keeps the bar under the cursor in place when zooming', () => {
    const n = 300;
    const z = zoomAt(n, 100, 0, 0.5, 0.5);
    expect(z.count).toBe(50);
    const before = n - 0 - 100 + 100 * 0.5;
    const after = n - z.offset - z.count + z.count * 0.5;
    expect(after).toBeCloseTo(before);
  });
});

describe('axes and labels', () => {
  it('formats tiny meme prices with a subscript zero count', () => {
    expect(fmtPrice(0.000012345)).toBe('0.0₄1235');
    expect(fmtPrice(0.0000099996)).toBe('0.0₄1000');
    expect(fmtPrice(0.0000000012)).toBe('0.0₈1200');
    expect(fmtPrice(0.01234)).toBe('0.01234');
    expect(fmtPrice(57.0219)).toBe('57.0219');
    expect(fmtPrice(64_250.5)).toBe('64,250.5');
    expect(fmtPrice(NaN)).toBe('—');
  });
  it('builds round price ticks and a time step that fits the label width', () => {
    expect(niceTicks(0, 10, 5)).toEqual([0, 2, 4, 6, 8, 10]);
    expect(niceTicks(0.00001, 0.00002, 4).length).toBeGreaterThanOrEqual(3);
    expect(niceTicks(5, 5)).toEqual([]);
    // 8 px per 1-minute bar, 40 px labels → a 15-minute step (5 min = 40 px is too tight).
    expect(timeStep(8 / M, 40, M)).toBe(15 * M);
    expect(timeStep(1 / M, 40, 60 * M)).toBe(60 * M);
  });
  it('spreads axis tags so none overlap and all stay inside', () => {
    const ys = spreadLabels([{ y: 50, prio: 0 }, { y: 52, prio: 1 }, { y: 51, prio: 2 }, { y: 400, prio: 3 }], 16, 0, 200);
    const kept = ys.filter(Number.isFinite).sort((a, b) => a - b);
    for (let i = 1; i < kept.length; i++) expect(kept[i] - kept[i - 1]).toBeGreaterThanOrEqual(16 - 1e-9);
    expect(Math.max(...kept)).toBeLessThanOrEqual(200 - 8);
    // Not enough room: lowest priority dropped.
    const tight = spreadLabels([{ y: 10, prio: 0 }, { y: 10, prio: 5 }, { y: 10, prio: 1 }], 16, 0, 32);
    expect(Number.isNaN(tight[1])).toBe(true);
    expect(tight.filter(Number.isFinite)).toHaveLength(2);
  });
  it('places labels greedily by priority: no overlaps, nothing outside its clip', () => {
    const clip = { x: 0, y: 0, w: 100, h: 50 };
    const ok = placeLabels([
      { box: { x: 10, y: 10, w: 30, h: 12 }, clip, prio: 5 },
      { box: { x: 20, y: 15, w: 30, h: 12 }, clip, prio: 0 },
      { box: { x: 90, y: 10, w: 30, h: 12 }, clip, prio: 0 },
      { box: { x: 60, y: 30, w: 20, h: 12 }, clip, prio: 9 },
    ]);
    expect(ok).toEqual([1, 3]);
    expect(boxesOverlap({ x: 0, y: 0, w: 10, h: 10 }, { x: 10, y: 0, w: 5, h: 5 })).toBe(false);
    expect(overlaps([{ x: 0, y: 0, w: 10, h: 10 }, { x: 5, y: 5, w: 10, h: 10 }, { x: 50, y: 50, w: 1, h: 1 }])).toEqual([[0, 1]]);
  });
});
