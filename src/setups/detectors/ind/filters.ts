/**
 * Reusable filters for the setup monitor (LIST A §1 ADX filter, LIST B §12 regime / multi-timeframe /
 * confluence scoring). All are causal: they read closed bars only and never ctx.forming.
 */
import { ema } from '../../../indicators/library';
import { SBar, SetupContext } from '../../types';
import { choppiness, efficiencyRatio, isNum } from './math';
import { Series, seriesOf } from './series';

// ── ADX trend-strength filter ────────────────────────────────────────────────

export interface AdxFilterResult {
  /** ADX ≥ threshold. */
  pass: boolean;
  adx: number;
  /** +1 when +DI > −DI, −1 when −DI > +DI, 0 when unavailable. */
  dir: 1 | -1 | 0;
  /** ADX higher than `slopeBars` bars ago. */
  rising: boolean;
}

/** ADX filter on a Series at bar i (default: last closed bar). Only trade trend setups when pass = true. */
export function adxFilterAt(s: Series, i = s.n - 1, threshold = 25, len = 14, slopeBars = 3): AdxFilterResult {
  const d = s.dmi(len);
  const adx = d.adx[i];
  if (!isNum(adx)) return { pass: false, adx: NaN, dir: 0, rising: false };
  const dir = d.plus[i] > d.minus[i] ? 1 : d.plus[i] < d.minus[i] ? -1 : 0;
  return { pass: adx >= threshold, adx, dir, rising: i >= slopeBars && adx > d.adx[i - slopeBars] };
}

/** ADX filter for a SetupContext (closed bars only). */
export function adxFilter(ctx: SetupContext, threshold = 25, len = 14): AdxFilterResult {
  if (ctx.bars.length < 2 * len + 2) return { pass: false, adx: NaN, dir: 0, rising: false };
  return adxFilterAt(seriesOf(ctx.bars), undefined, threshold, len);
}

// ── Market regime classifier ─────────────────────────────────────────────────

export type Regime = 'trend-up' | 'trend-down' | 'range' | 'transition';

export interface RegimeOptions {
  adxLen: number;
  erLen: number;
  chopLen: number;
  /** ADX at/above → trend vote; below adxRange → range vote. */
  adxTrend: number;
  adxRange: number;
  /** Efficiency ratio at/above → trend vote; below erRange → range vote. */
  erTrend: number;
  erRange: number;
  /** Choppiness at/below → trend vote; at/above chopRange → range vote. */
  chopTrend: number;
  chopRange: number;
}

export const REGIME_DEFAULTS: RegimeOptions = { adxLen: 14, erLen: 20, chopLen: 14, adxTrend: 25, adxRange: 20, erTrend: 0.3, erRange: 0.2, chopTrend: 45, chopRange: 58 };

export interface RegimeInfo {
  regime: Regime;
  adx: number;
  er: number;
  chop: number;
  trendVotes: number;
  rangeVotes: number;
}

/** Codes: 1 trend-up, −1 trend-down, 0 range, 2 transition, NaN warm-up. */
export function regimeSeries(s: Series, o: RegimeOptions = REGIME_DEFAULTS): { code: number[]; adx: number[]; er: number[]; chop: number[] } {
  const key = `regime:${o.adxLen}:${o.erLen}:${o.chopLen}:${o.adxTrend}:${o.adxRange}:${o.erTrend}:${o.erRange}:${o.chopTrend}:${o.chopRange}`;
  return s.get(key, () => {
    const dm = s.dmi(o.adxLen);
    const er = efficiencyRatio(s.c, o.erLen);
    const chop = choppiness(s.d, s.tr(), o.chopLen);
    const e50 = s.ema(50);
    const code = new Array<number>(s.n).fill(NaN);
    for (let i = 0; i < s.n; i++) {
      const a = dm.adx[i];
      if (!isNum(a) || !isNum(er[i]) || !isNum(chop[i])) continue;
      const tv = (a >= o.adxTrend ? 1 : 0) + (er[i] >= o.erTrend ? 1 : 0) + (chop[i] <= o.chopTrend ? 1 : 0);
      const rv = (a < o.adxRange ? 1 : 0) + (er[i] < o.erRange ? 1 : 0) + (chop[i] >= o.chopRange ? 1 : 0);
      if (tv >= 2) {
        const di = dm.plus[i] - dm.minus[i];
        const slope = i >= 5 && isNum(e50[i - 5]) ? e50[i] - e50[i - 5] : di;
        code[i] = di > 0 && slope >= 0 ? 1 : di < 0 && slope <= 0 ? -1 : 2;
      } else code[i] = rv >= 2 ? 0 : 2;
    }
    return { code, adx: dm.adx, er, chop };
  });
}

export function regimeName(code: number): Regime {
  return code === 1 ? 'trend-up' : code === -1 ? 'trend-down' : code === 0 ? 'range' : 'transition';
}

/** Classify the market regime (trend vs range) from ADX, efficiency ratio and choppiness at bar i. */
export function classifyRegimeAt(s: Series, i = s.n - 1, o: RegimeOptions = REGIME_DEFAULTS): RegimeInfo {
  const r = regimeSeries(s, o);
  const a = r.adx[i];
  const tv = (a >= o.adxTrend ? 1 : 0) + (r.er[i] >= o.erTrend ? 1 : 0) + (r.chop[i] <= o.chopTrend ? 1 : 0);
  const rv = (a < o.adxRange ? 1 : 0) + (r.er[i] < o.erRange ? 1 : 0) + (r.chop[i] >= o.chopRange ? 1 : 0);
  return { regime: regimeName(r.code[i]), adx: a, er: r.er[i], chop: r.chop[i], trendVotes: tv, rangeVotes: rv };
}

/** Regime of a SetupContext's last closed bar. */
export function classifyRegime(ctx: SetupContext, o: RegimeOptions = REGIME_DEFAULTS): RegimeInfo {
  return classifyRegimeAt(seriesOf(ctx.bars), undefined, o);
}

// ── Multi-timeframe filter ───────────────────────────────────────────────────

export interface HtfBias {
  /** +1 bullish, −1 bearish, 0 neutral / unavailable. */
  bias: 1 | -1 | 0;
  available: boolean;
  close: number;
  ema: number;
}

const htfCache = new WeakMap<readonly SBar[], { cutoff: number; len: number; n: number; out: HtfBias }>();

/**
 * Higher-timeframe bias from ctx.htf: close vs EMA(len) and the EMA's slope over 3 HTF bars. Only HTF bars that
 * had CLOSED by the close of the last LTF bar are used (t + htf.tfMs ≤ lastLtf.t + ctx.tfMs) — no look-ahead.
 */
export function htfBias(ctx: SetupContext, len = 50): HtfBias {
  const none: HtfBias = { bias: 0, available: false, close: NaN, ema: NaN };
  const htf = ctx.htf;
  const last = ctx.bars[ctx.bars.length - 1];
  if (!htf || !last || htf.bars.length === 0) return none;
  const cutoff = last.t + ctx.tfMs;
  const hit = htfCache.get(htf.bars);
  if (hit && hit.cutoff === cutoff && hit.len === len && hit.n === htf.bars.length) return hit.out;
  let k = htf.bars.length;
  while (k > 0 && htf.bars[k - 1].t + htf.tfMs > cutoff) k--;
  let out = none;
  if (k >= len + 3) {
    const closes = new Array<number>(Math.min(k, 600));
    const start = k - closes.length;
    for (let j = 0; j < closes.length; j++) closes[j] = htf.bars[start + j].c;
    const e = ema(closes, len);
    const m = closes.length - 1;
    const c = closes[m];
    const up = c > e[m] && e[m] > e[m - 3];
    const dn = c < e[m] && e[m] < e[m - 3];
    out = { bias: up ? 1 : dn ? -1 : 0, available: true, close: c, ema: e[m] };
  }
  htfCache.set(htf.bars, { cutoff, len, n: htf.bars.length, out });
  return out;
}

/** True when the HTF bias agrees with dir (or is unavailable → null so callers can treat it as N/A). */
export function htfAligned(ctx: SetupContext, dir: 'long' | 'short', len = 50): boolean | null {
  const b = htfBias(ctx, len);
  if (!b.available) return null;
  return dir === 'long' ? b.bias === 1 : b.bias === -1;
}

// ── Confluence scoring ───────────────────────────────────────────────────────

export interface Factor {
  label: string;
  /** true = aligned, false = not aligned, null = not applicable (excluded from the total). */
  ok: boolean | null;
  weight?: number;
}

export interface ConfluenceResult {
  aligned: number;
  total: number;
  /** 0–100: weighted share of applicable factors that align. */
  score: number;
  met: string[];
  missing: string[];
}

/** Count aligned factors (enter when ≥ N align). */
export function confluenceScore(factors: readonly Factor[]): ConfluenceResult {
  let w = 0;
  let wOk = 0;
  let aligned = 0;
  let total = 0;
  const met: string[] = [];
  const missing: string[] = [];
  for (const f of factors) {
    if (f.ok === null) continue;
    const wt = f.weight ?? 1;
    total++;
    w += wt;
    if (f.ok) {
      aligned++;
      wOk += wt;
      met.push(f.label);
    } else missing.push(f.label);
  }
  return { aligned, total, score: w > 0 ? Math.round((100 * wOk) / w) : 0, met, missing };
}
