/**
 * Higher-timeframe context for Stat Arb and Stat Solo, built on the Top-down MTF read (`mtf.ts`):
 *   · `htfReads` — 1D → 5m reads of a market now (its own candles resampled, plus any candles fetched per timeframe),
 *     the top-down bias / alignment / plan, and the 1D / 4H / 1H swing levels;
 *   · `htfBiasAt` — the bias as it was at any past time, from higher-timeframe candles closed by then (no look-ahead),
 *     so backtested signals can be split into with / against / neutral to the bias;
 *   · `splitByBias` — the record of each group, to show whether following the bias helped on this market.
 * Bias rule = `topDown`: the two highest timeframes read both score the same way and sum to ≥ 3 (or ≤ −3).
 */
import type { ExpBar } from './expansion';
import { analyzeTf, resampleBars, topDown, type TfRead, type TopDown } from './mtf';

export const HTF_TFS: ReadonlyArray<{ tf: string; ms: number }> = [
  { tf: '1D', ms: 86_400_000 },
  { tf: '4H', ms: 14_400_000 },
  { tf: '1H', ms: 3_600_000 },
  { tf: '15m', ms: 900_000 },
  { tf: '5m', ms: 300_000 },
];
export const LEVEL_TFS = ['1D', '4H', '1H'] as const;

export type Bias = TopDown['bias'];

export interface HtfLevel {
  tf: string;
  kind: 'high' | 'low';
  price: number;
}

export interface HtfContext {
  reads: TfRead[];
  td: TopDown;
  levels: HtfLevel[];
  /** Timeframes with too few candles. */
  missing: string[];
}

/** Candles of one timeframe from `bars` (base `baseMs`), closed by `now`; `extra` wins when it is longer. */
function tfCandles(bars: readonly ExpBar[], baseMs: number, tfMs: number, now: number, extra?: readonly ExpBar[]): ExpBar[] {
  let c: ExpBar[] = tfMs >= baseMs ? (tfMs === baseMs ? bars.slice() : resampleBars(bars, tfMs)) : [];
  if (extra && extra.length > c.length) c = extra.slice();
  return c.filter((b) => b.t + tfMs <= now);
}

/** 1D → 5m reads now. `extra` = candles fetched for a timeframe (e.g. '1D' from the venue's history). */
export function htfReads(bars: readonly ExpBar[], baseMs: number, extra: Partial<Record<string, readonly ExpBar[]>> = {}, now = Date.now()): HtfContext {
  const reads: TfRead[] = [];
  const missing: string[] = [];
  for (const t of HTF_TFS) {
    if (t.ms < baseMs && !extra[t.tf]) continue;
    const r = analyzeTf(t.tf, tfCandles(bars, baseMs, t.ms, now, extra[t.tf]).slice(-200));
    if (r) reads.push(r);
    else missing.push(t.tf);
  }
  const levels: HtfLevel[] = [];
  for (const r of reads) {
    if (!(LEVEL_TFS as readonly string[]).includes(r.tf)) continue;
    if (r.swingHigh !== undefined) levels.push({ tf: r.tf, kind: 'high', price: r.swingHigh });
    if (r.swingLow !== undefined) levels.push({ tf: r.tf, kind: 'low', price: r.swingLow });
  }
  return { reads, td: topDown(reads), levels, missing };
}

/**
 * Bias at time t (causal): for the two highest of 1D / 4H / 1H that have ≥ 40 candles in `bars` (+ `extra`), the
 * trend score of the candles closed by t. Returns the timeframes used, for labelling.
 */
export function htfBiasAt(bars: readonly ExpBar[], baseMs: number, extra: Partial<Record<string, readonly ExpBar[]>> = {}): { at: (t: number) => Bias; tfs: string[] } {
  const series: Array<{ tf: string; close: number[]; score: number[] }> = [];
  for (const t of HTF_TFS.slice(0, 3)) {
    if (t.ms <= baseMs) continue;
    const c = tfCandles(bars, baseMs, t.ms, Infinity, extra[t.tf]);
    if (c.length < 40) continue;
    const close: number[] = [];
    const score: number[] = [];
    for (let k = 29; k < c.length; k++) {
      const r = analyzeTf(t.tf, c.slice(Math.max(0, k - 199), k + 1));
      if (!r) continue;
      close.push(c[k].t + t.ms);
      score.push(r.score);
    }
    if (score.length) series.push({ tf: t.tf, close, score });
    if (series.length === 2) break;
  }
  const scoreAt = (s: (typeof series)[number], t: number): number | undefined => {
    let lo = 0;
    let hi = s.close.length - 1;
    if (hi < 0 || s.close[0] > t) return undefined;
    while (lo < hi) {
      const m = (lo + hi + 1) >> 1;
      if (s.close[m] <= t) lo = m;
      else hi = m - 1;
    }
    return s.score[lo];
  };
  return {
    tfs: series.map((s) => s.tf),
    at: (t) => {
      if (series.length < 2) return 'neutral';
      const a = scoreAt(series[0], t);
      const b = scoreAt(series[1], t);
      if (a === undefined || b === undefined) return 'neutral';
      return a + b >= 3 && a > 0 && b > 0 ? 'bullish' : a + b <= -3 && a < 0 && b < 0 ? 'bearish' : 'neutral';
    },
  };
}

export type Align = 'with' | 'against' | 'neutral';
export const alignOf = (bias: Bias, side: number): Align => (bias === 'neutral' ? 'neutral' : (bias === 'bullish') === side > 0 ? 'with' : 'against');

export interface AlignStats {
  n: number;
  hit: number;
  avg: number;
}

/** Record of trades with / against / neutral to the bias at their signal time. `net` in any unit (bp or $). */
export function splitByBias(trades: ReadonlyArray<{ t: number; side: number; net: number }>, at: (t: number) => Bias): Record<Align, AlignStats> {
  const out: Record<Align, number[]> = { with: [], against: [], neutral: [] };
  for (const x of trades) out[alignOf(at(x.t), x.side)].push(x.net);
  const st = (v: number[]): AlignStats => ({ n: v.length, hit: v.length ? v.filter((x) => x > 0).length / v.length : NaN, avg: v.length ? v.reduce((a, b) => a + b, 0) / v.length : NaN });
  return { with: st(out.with), against: st(out.against), neutral: st(out.neutral) };
}
