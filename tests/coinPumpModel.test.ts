import { describe, expect, it } from 'vitest';
import type { Candle, TokenPair } from '../src/coin/parsers';
import { emptySecurity } from '../src/coin/parsers';
import { atr, bucketsOf, candleFeaturesAt, exitPlan, impactPct, median, pumpScore, samplesOf, setupStudy, sizeForImpact, studyCaption, wilson } from '../src/coin/pumpModel';

const H = 3_600_000;
/** Hourly candles from a close path. */
const mk = (closes: number[], vol: (i: number) => number = () => 100): Candle[] => closes.map((c, i) => ({ t: i * H, o: i ? closes[i - 1] : c, h: Math.max(c, i ? closes[i - 1] : c) * 1.01, l: Math.min(c, i ? closes[i - 1] : c) * 0.99, c, v: vol(i) }));
const flat = (n: number, v = 1) => Array.from({ length: n }, () => v);

const pair = (o: Partial<TokenPair> = {}): TokenPair => ({
  chainId: 'ethereum',
  dexId: 'uniswap',
  pairAddress: '0xpair',
  address: '0xtoken',
  name: 'T',
  symbol: 'T',
  quoteSymbol: 'WETH',
  priceUsd: 1,
  liquidityUsd: 200_000,
  fdv: 800_000,
  mcap: 800_000,
  vol: { m5: 5_000, h1: 60_000, h6: 300_000, h24: 900_000 },
  chg: { m5: 2, h1: 10, h6: 20, h24: 40 },
  buys: { m5: 30, h1: 300, h6: 1500, h24: 5000 },
  sells: { m5: 10, h1: 150, h6: 900, h24: 4000 },
  createdAt: Date.now() - 2 * 86_400_000,
  websites: [],
  socials: [],
  boosts: 0,
  source: 'dexscreener',
  ...o,
});

describe('stats helpers', () => {
  it('median and wilson', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(median([])).toBeNaN();
    const w = wilson(5, 10);
    expect(w.lo).toBeGreaterThan(0.2);
    expect(w.hi).toBeLessThan(0.8);
    expect(wilson(0, 0)).toEqual({ lo: 0, hi: 1 });
    expect(wilson(0, 50).lo).toBe(0);
  });
  it('ATR of a constant-range series', () => {
    const c: Candle[] = Array.from({ length: 40 }, (_, i) => ({ t: i, o: 10, h: 11, l: 9, c: 10, v: 1 }));
    expect(atr(c)).toBeCloseTo(2);
  });
  it('impact and size are inverse', () => {
    expect(impactPct(1000, 100_000)).toBeCloseTo(2);
    expect(sizeForImpact(2, 100_000)).toBeCloseTo(1000);
    expect(impactPct(1, 0)).toBe(Infinity);
  });
});

describe('candle features & study', () => {
  it('computes features at a bar', () => {
    const closes = [...flat(72), ...Array.from({ length: 24 }, (_, i) => 1 + (i + 1) / 24)]; // doubles over the last day
    const c = mk(closes, (i) => (i >= 72 ? 400 : 100));
    const f = candleFeaturesAt(c, c.length - 1)!;
    expect(f.ret).toBeCloseTo(100, 0);
    expect(f.surge).toBeCloseTo(4, 1);
    expect(f.dd).toBeLessThan(2);
    expect(candleFeaturesAt(c, 50)).toBeUndefined();
    expect(bucketsOf(f)).toMatchObject({ ret: 4, surge: 3 });
  });
  it('measures hits and time to peak', () => {
    // 96 flat bars, then the price triples 48 bars later, then flat.
    const closes = [...flat(96), ...Array.from({ length: 48 }, (_, i) => 1 + (2 * (i + 1)) / 48), ...flat(200, 3)];
    const c = mk(closes);
    const s = samplesOf(c, { target: 3, horizonBars: 168, barsPerDay: 24, win: 24, step: 24, minStrict: 20 });
    expect(s.length).toBeGreaterThan(0);
    expect(s[0].hit).toBe(true);
    // first sample at bar 95: 3× (with the 1% wick) is touched just before bar 95+48
    expect(s[0].barsToHit).toBeGreaterThan(40);
    expect(s[0].barsToHit).toBeLessThanOrEqual(49);
  });
  it('setupStudy matches buckets, relaxes on small N and reports base rate', () => {
    const pump = mk([...flat(96), ...Array.from({ length: 48 }, (_, i) => 1 + (2 * (i + 1)) / 48), ...flat(200, 3)]);
    const dull = mk(flat(400));
    const cur = candleFeaturesAt(mk(flat(100)), 99)!;
    const r = setupStudy([pump, dull, dull], cur, { minStrict: 1 });
    expect(r.seriesUsed).toBe(3);
    expect(r.match).toBe('strict');
    expect(r.n).toBeGreaterThan(0);
    expect(r.hits).toBeGreaterThan(0);
    expect(r.hitRate).toBeGreaterThan(0);
    expect(r.hitRate).toBeLessThan(1);
    expect(r.medianDaysToPeak).toBeGreaterThan(1);
    expect(r.base.n).toBeGreaterThanOrEqual(r.n);
    expect(studyCaption(r)).toMatch(/Based on \d+ past setups/);
    expect(studyCaption(r)).toMatch(/Small sample/);
    const relaxed = setupStudy([pump, dull, dull, dull], cur, { minStrict: 10_000 });
    expect(relaxed.n).toBeGreaterThanOrEqual(10);
    expect(relaxed.match).toBe('relaxed');
    // Few relaxed matches fall through to the 24h-return-only match.
    const loose = setupStudy([pump], cur, { minStrict: 10_000 });
    expect(loose.match).toBe('loose');
    const none = setupStudy([pump], undefined);
    expect(none.match).toBe('none');
    expect(none.n).toBe(0);
    expect(studyCaption(none)).toMatch(/Not enough candle history/);
  });
});

describe('pumpScore', () => {
  it('scores a small active accelerating token above a large dull one, with reasons', () => {
    const hot = pumpScore(pair());
    const cold = pumpScore(pair({ mcap: 5e9, fdv: 5e9, liquidityUsd: 5e7, vol: { m5: 1, h1: 1, h6: 1, h24: 1e6 }, chg: { m5: 0, h1: -1, h6: -2, h24: -3 }, buys: { m5: 1, h1: 10, h6: 50, h24: 100 }, sells: { m5: 3, h1: 30, h6: 150, h24: 300 }, createdAt: Date.now() - 400 * 86_400_000 }));
    expect(hot.score).toBeGreaterThan(cold.score);
    expect(hot.parts.some((p) => p.label === 'Accelerating')).toBe(true);
    expect(cold.parts.some((p) => p.label === 'Large cap')).toBe(true);
    expect(hot.score).toBeGreaterThanOrEqual(0);
    expect(hot.score).toBeLessThanOrEqual(100);
  });
  it('caps blocked tokens', () => {
    const sec = { ...emptySecurity(), sources: ['GoPlus'], isHoneypot: true };
    const s = pumpScore(pair(), [], sec, ['Honeypot']);
    expect(s.score).toBeLessThanOrEqual(5);
    expect(s.blocks).toContain('Honeypot flagged');
  });
  it('penalises concentration and unlocked LP', () => {
    const base = pumpScore(pair());
    const bad = pumpScore(pair(), [], { ...emptySecurity(), sources: ['GoPlus'], top10Pct: 70, lpLockedPct: 10 });
    expect(bad.score).toBeLessThan(base.score);
  });
});

describe('exitPlan', () => {
  const c: Candle[] = Array.from({ length: 50 }, (_, i) => ({ t: i, o: 1, h: 1.05, l: 0.95, c: 1, v: 1 }));
  it('builds stop, ladder, runner, time stop and size cap', () => {
    const p = exitPlan({ entry: 1, candles: c, liquidityUsd: 100_000, medianDays: 2.5 });
    expect(p.stop).toBeLessThan(1);
    expect(p.stop).toBeGreaterThanOrEqual(0.5);
    expect(p.targets.map((t) => t.mult)).toEqual([2, 3, 5]);
    expect(p.targets[0].price).toBe(2);
    expect(p.runnerPct).toBe(15);
    expect(p.targets[0].rMultiple).toBeGreaterThan(1);
    expect(p.timeStopDays).toBe(2.5);
    expect(p.timeStopRule).toMatch(/median/);
    expect(p.maxSizeUsd).toBeCloseTo(1000);
    expect(p.sizeFor.find((s) => s.impactPct === 5)!.usd).toBeCloseTo(2500);
  });
  it('uses the structure stop when tighter and caps at −50%', () => {
    const p = exitPlan({ entry: 1, candles: c, liquidityUsd: 100_000 });
    expect(p.stopWhy).toMatch(/swing low/);
    const wild: Candle[] = Array.from({ length: 50 }, (_, i) => ({ t: i, o: 1, h: 3, l: 0.1, c: 1, v: 1 }));
    const w = exitPlan({ entry: 1, candles: wild, liquidityUsd: 10_000, fallbackDays: 4, sellTax: 5 });
    expect(w.stop).toBe(0.5);
    expect(w.timeStopDays).toBe(4);
    expect(w.notes.join(' ')).toMatch(/Sell tax/);
    expect(w.notes.join(' ')).toMatch(/under \$20k/i);
  });
  it('never sells more than 100%', () => {
    const p = exitPlan({ entry: 1, candles: c, liquidityUsd: 1e5, ladder: [{ mult: 2, sellPct: 80 }, { mult: 4, sellPct: 80 }] });
    expect(p.targets[1].sellPct).toBe(20);
    expect(p.runnerPct).toBe(0);
  });
});
