/**
 * Top-down multi-timeframe read (1D → 4H → 1H → 15m → 5m). Per timeframe, from closed candles only:
 *  - trend score −3…+3: close vs EMA50, EMA20 vs EMA50 with the EMA50 slope, and swing structure (higher highs and
 *    higher lows = +1, lower highs and lower lows = −1); ≥ +2 = up, ≤ −2 = down, else range;
 *  - the last break of structure (close beyond the last confirmed swing high / low);
 *  - the latest swing range and where price sits in it (premium > 50 %, discount < 50 %);
 *  - RSI(14) and ATR(14).
 * topDown() combines them: the higher-timeframe bias (1D + 4H), alignment across all timeframes, and the plan for the
 * entry timeframe — trade with the bias from discount (longs) / premium (shorts) after the entry timeframe breaks
 * structure in that direction; invalidation beyond the 1H swing; targets at the 4H / 1D swing extremes.
 * scripts/mtfStudy.ts measures whether full alignment actually predicted direction on the study markets.
 */
import type { ExpBar } from './expansion';
import { tfBucketStart } from '../core/timeframes';

export type Trend = 'up' | 'down' | 'range';

export interface TfRead {
  tf: string;
  close: number;
  trend: Trend;
  score: number;
  structure: 'HH/HL' | 'LH/LL' | 'mixed';
  /** Last confirmed swings. */
  swingHigh?: number;
  swingLow?: number;
  /** Position inside [swingLow, swingHigh]: 0 = at the low, 1 = at the high. */
  position?: number;
  /** Last break of structure: direction and the level it broke. */
  bos?: { dir: 1 | -1; level: number; barsAgo: number };
  rsi: number;
  atr: number;
  ema20: number;
  ema50: number;
}

function emaSeries(c: number[], n: number): number[] {
  const k = 2 / (n + 1);
  const o: number[] = [];
  let e = c[0];
  for (let i = 0; i < c.length; i++) o.push((e = i ? c[i] * k + e * (1 - k) : c[0]));
  return o;
}

/** Reads one timeframe from its closed candles (needs ≥ 30; better ≥ 100). */
export function analyzeTf(tf: string, bars: readonly ExpBar[], piv = 3): TfRead | undefined {
  const n = bars.length;
  if (n < 30) return undefined;
  const c = bars.map((b) => b.c);
  const e20 = emaSeries(c, 20);
  const e50 = emaSeries(c, 50);
  let atr = NaN;
  let g = 0;
  let l = 0;
  for (let i = 1; i < n; i++) {
    const b = bars[i];
    const tr = Math.max(b.h - b.l, Math.abs(b.h - c[i - 1]), Math.abs(b.l - c[i - 1]));
    atr = Number.isFinite(atr) ? atr + (tr - atr) / 14 : tr;
    const ch = c[i] - c[i - 1];
    g = g + (Math.max(ch, 0) - g) / 14;
    l = l + (Math.max(-ch, 0) - l) / 14;
  }
  const rsi = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  // Confirmed swings (piv candles each side).
  const highs: Array<{ i: number; p: number }> = [];
  const lows: Array<{ i: number; p: number }> = [];
  for (let i = piv; i < n - piv; i++) {
    let hi = true;
    let lo = true;
    for (let k = 1; k <= piv; k++) {
      if (!(bars[i].h > bars[i - k].h && bars[i].h >= bars[i + k].h)) hi = false;
      if (!(bars[i].l < bars[i - k].l && bars[i].l <= bars[i + k].l)) lo = false;
    }
    if (hi) highs.push({ i, p: bars[i].h });
    if (lo) lows.push({ i, p: bars[i].l });
  }
  const [h1, h2] = [highs[highs.length - 2], highs[highs.length - 1]];
  const [l1, l2] = [lows[lows.length - 2], lows[lows.length - 1]];
  const structure: TfRead['structure'] = h1 && h2 && l1 && l2 ? (h2.p > h1.p && l2.p > l1.p ? 'HH/HL' : h2.p < h1.p && l2.p < l1.p ? 'LH/LL' : 'mixed') : 'mixed';
  // Last break of structure: the most recent close beyond the swing high / low that preceded it.
  let bos: TfRead['bos'];
  for (let i = n - 1; i > 0 && !bos; i--) {
    const ph = [...highs].reverse().find((h) => h.i + piv <= i - 1);
    const pl = [...lows].reverse().find((x) => x.i + piv <= i - 1);
    if (ph && c[i] > ph.p && c[i - 1] <= ph.p) bos = { dir: 1, level: ph.p, barsAgo: n - 1 - i };
    else if (pl && c[i] < pl.p && c[i - 1] >= pl.p) bos = { dir: -1, level: pl.p, barsAgo: n - 1 - i };
  }
  const last = c[n - 1];
  const slope = e50[n - 1] - e50[Math.max(0, n - 6)];
  let score = 0;
  score += last > e50[n - 1] ? 1 : -1;
  score += e20[n - 1] > e50[n - 1] && slope > 0 ? 1 : e20[n - 1] < e50[n - 1] && slope < 0 ? -1 : 0;
  score += structure === 'HH/HL' ? 1 : structure === 'LH/LL' ? -1 : 0;
  const swingHigh = h2?.p;
  const swingLow = l2?.p;
  const lo = swingLow !== undefined ? Math.min(swingLow, ...bars.slice(l2!.i).map((b) => b.l)) : undefined;
  const hi = swingHigh !== undefined ? Math.max(swingHigh, ...bars.slice(h2!.i).map((b) => b.h)) : undefined;
  const position = lo !== undefined && hi !== undefined && hi > lo ? Math.max(0, Math.min(1, (last - lo) / (hi - lo))) : undefined;
  return { tf, close: last, trend: score >= 2 ? 'up' : score <= -2 ? 'down' : 'range', score, structure, swingHigh: hi, swingLow: lo, position, bos, rsi, atr, ema20: e20[n - 1], ema50: e50[n - 1] };
}

export interface TopDown {
  /** Higher-timeframe bias from the two highest timeframes read. */
  bias: 'bullish' | 'bearish' | 'neutral';
  /** Share of timeframes whose trend agrees with the bias (0–1). */
  alignment: number;
  /** All timeframes trending the same way. */
  fullyAligned: boolean;
  /** Plain-language plan for the lowest timeframe. */
  plan: string[];
  invalidation?: number;
  targets: number[];
}

/** Combines reads ordered highest → lowest timeframe. */
export function topDown(reads: readonly TfRead[]): TopDown {
  const htf = reads.slice(0, 2);
  const s = htf.reduce((a, r) => a + r.score, 0);
  const bias: TopDown['bias'] = s >= 3 && htf.every((r) => r.score > 0) ? 'bullish' : s <= -3 && htf.every((r) => r.score < 0) ? 'bearish' : 'neutral';
  const want: Trend = bias === 'bullish' ? 'up' : bias === 'bearish' ? 'down' : 'range';
  const agree = bias === 'neutral' ? 0 : reads.filter((r) => r.trend === want).length;
  const alignment = reads.length ? agree / reads.length : 0;
  const fullyAligned = bias !== 'neutral' && agree === reads.length;
  const plan: string[] = [];
  const entry = reads[reads.length - 1];
  const mid = reads.find((r) => r.tf === '1H') ?? reads[Math.max(0, reads.length - 3)];
  const upper = reads.slice(0, 2);
  const targets: number[] = [];
  let invalidation: number | undefined;
  if (bias === 'neutral') {
    plan.push('No higher-timeframe bias: 1D and 4H disagree or are ranging. Range tactics only (fade the edges), or wait.');
  } else {
    const long = bias === 'bullish';
    plan.push(`Bias ${bias}: ${upper.map((r) => `${r.tf} ${r.trend} (${r.score > 0 ? '+' : ''}${r.score})`).join(', ')}. ${fullyAligned ? 'Every timeframe agrees.' : `${agree} of ${reads.length} timeframes agree.`}`);
    const pull = reads.find((r) => r.tf === '15m') ?? reads[reads.length - 2];
    if (pull?.position !== undefined) {
      const ok = long ? pull.position <= 0.5 : pull.position >= 0.5;
      plan.push(`${pull.tf}: price at ${(pull.position * 100).toFixed(0)} % of its swing range (${pull.position <= 0.5 ? 'discount' : 'premium'}) — ${ok ? `good location for ${long ? 'longs' : 'shorts'}` : `stretched; wait for a pullback into ${long ? 'discount' : 'premium'}`}.`);
    }
    if (entry) {
      const fresh = entry.bos && entry.bos.dir === (long ? 1 : -1) && entry.bos.barsAgo <= 12;
      plan.push(
        fresh
          ? `${entry.tf}: broke structure ${long ? 'up' : 'down'} ${entry.bos!.barsAgo} candle(s) ago at ${entry.bos!.level} — entries on a retest of that level.`
          : `${entry.tf}: wait for a break of structure ${long ? 'up (close above the last swing high' : 'down (close below the last swing low'}${long ? (entry.swingHigh !== undefined ? ` ${entry.swingHigh}` : '') : entry.swingLow !== undefined ? ` ${entry.swingLow}` : ''}).`,
      );
    }
    invalidation = long ? mid?.swingLow : mid?.swingHigh;
    if (invalidation !== undefined) plan.push(`Invalidation: ${long ? 'below' : 'above'} the ${mid!.tf} swing ${long ? 'low' : 'high'} ${invalidation}.`);
    for (const r of upper) {
      const t = long ? r.swingHigh : r.swingLow;
      if (t !== undefined && (long ? t > (entry?.close ?? -Infinity) : t < (entry?.close ?? Infinity))) targets.push(t);
    }
    if (targets.length) plan.push(`Targets: ${upper.filter((r) => (long ? r.swingHigh : r.swingLow) !== undefined).map((r) => `${r.tf} swing ${long ? 'high' : 'low'} ${long ? r.swingHigh : r.swingLow}`).join(', ')}.`);
  }
  return { bias, alignment, fullyAligned, plan, invalidation, targets };
}

/** Candles of `tfMs` from finer candles (complete buckets only, UTC-aligned; daily = UTC days). */
export function resampleBars(bars: readonly ExpBar[], tfMs: number): ExpBar[] {
  const out: ExpBar[] = [];
  let cur: ExpBar | undefined;
  let key = NaN;
  for (const b of bars) {
    const k = tfBucketStart(b.t, tfMs);
    if (k !== key) {
      if (cur) out.push(cur);
      cur = { t: k, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v };
      key = k;
    } else if (cur) {
      cur.h = Math.max(cur.h, b.h);
      cur.l = Math.min(cur.l, b.l);
      cur.c = b.c;
      cur.v += b.v;
    }
  }
  if (cur) out.push(cur);
  return out;
}
