/**
 * IV walls + market-maker ceiling / floor (Tools → Options levels).
 *
 *  - IV walls: the session's expected range from volatility. With annualised volatility σ, the anchor price P (the
 *    session open) and a one-session horizon t = 1 / (trading days per year), the walls are the two-sided
 *    `prob` quantiles of a lognormal move: P · exp(±z · σ · √t), z = Φ⁻¹((1 + prob) / 2) (90 % → z ≈ 1.645).
 *    σ = at-the-money implied volatility of the nearest option expiry when an options chain exists (Deribit BTC /
 *    ETH); otherwise the realised (historical) volatility of the loaded bars — an estimate, labelled "HV".
 *    The "90 % chance to stay inside" only holds if the volatility is right; `containment()` measures how often
 *    the loaded sessions actually stayed inside.
 *  - Ceiling / floor: dealer gamma exposure (naive GEX convention, see options.ts computeGex): the call wall (largest
 *    call gamma) acts as a ceiling and the put wall (largest put gamma) as a floor. Positioning is assumed, not observed.
 *  - Reversal signal: a closed bar that reaches a wall and closes back inside (a rejection). It is graded higher when
 *    the ceiling (for the upper wall) or the floor (for the lower wall) lies within `alignPct` of the wall.
 */
import { computeGex, OptionQuote } from './options';

export interface OhlcBar {
  /** Bar open time, ms. */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

/** Inverse standard normal cdf (Acklam's rational approximation, |relative error| < 1.2e-9). */
export function normInv(p: number): number {
  if (!(p > 0 && p < 1)) return p <= 0 ? -Infinity : Infinity;
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425;
  if (p < lo) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - lo) return -normInv(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

export interface IvWalls {
  anchor: number;
  upper: number;
  lower: number;
  /** Annualised volatility used (fraction). */
  sigma: number;
  prob: number;
  /** 'iv' = option implied volatility, 'hv' = realised volatility of the bars (estimate). */
  source: 'iv' | 'hv';
}

/** Expected one-session range around `anchor`. */
export function expectedRange(anchor: number, sigma: number, o: { prob?: number; yearDays?: number; source?: 'iv' | 'hv' } = {}): IvWalls {
  const prob = o.prob ?? 0.9;
  const z = normInv((1 + prob) / 2);
  const move = z * sigma * Math.sqrt(1 / (o.yearDays ?? 365));
  return { anchor, upper: anchor * Math.exp(move), lower: anchor * Math.exp(-move), sigma, prob, source: o.source ?? 'iv' };
}

/**
 * Annualised realised volatility from bar closes (std of log returns × √(bars per year)). Needs ≥ 30 returns.
 * `yearDays` sets the calendar: 365 for 24/7 crypto, 252 for exchange sessions (bars per day then counts only the
 * session hours, `sessionHours`, default 23 for CME Globex).
 */
export function realizedVol(bars: readonly OhlcBar[], tfMs: number, o: { yearDays?: number; sessionHours?: number; lookback?: number } = {}): number | undefined {
  const use = bars.slice(-(o.lookback ?? 2000));
  const r: number[] = [];
  for (let i = 1; i < use.length; i++) if (use[i].c > 0 && use[i - 1].c > 0) r.push(Math.log(use[i].c / use[i - 1].c));
  if (r.length < 30) return undefined;
  const mean = r.reduce((s, x) => s + x, 0) / r.length;
  const v = r.reduce((s, x) => s + (x - mean) ** 2, 0) / (r.length - 1);
  const yearDays = o.yearDays ?? 365;
  const barsPerDay = ((o.sessionHours ?? (yearDays === 365 ? 24 : 23)) * 3_600_000) / tfMs;
  return Math.sqrt(v * barsPerDay * yearDays);
}

/** At-the-money IV of the nearest expiry at least `minHours` away (mean of call / put marks at the strike nearest the forward). */
export function atmIv(options: readonly OptionQuote[], now: number, minHours = 12): { iv: number; expiry: number } | undefined {
  const expiries = [...new Set(options.map((o) => o.expiry))].filter((e) => e - now >= minHours * 3_600_000).sort((a, b) => a - b);
  for (const e of expiries) {
    const q = options.filter((o) => o.expiry === e && o.iv > 0);
    if (!q.length) continue;
    const fwd = q[0].underlying;
    const strike = q.reduce((best, o) => (Math.abs(o.strike - fwd) < Math.abs(best - fwd) ? o.strike : best), q[0].strike);
    const at = q.filter((o) => o.strike === strike);
    return { iv: at.reduce((s, o) => s + o.iv, 0) / at.length, expiry: e };
  }
  return undefined;
}

export interface MmLevels {
  /** Call wall: dealers' largest call gamma — above it they lose money (naive GEX). */
  ceiling?: number;
  /** Put wall: largest put gamma — below it they lose money (naive GEX). */
  floor?: number;
  gammaFlip?: number;
  /** Open-interest walls: the strike with the most call / put contracts open (same expiries). Observed, not assumed. */
  callOiWall?: number;
  putOiWall?: number;
}

/**
 * Open-interest walls: summed OI per strike over the given quotes; the call wall is the largest call-OI strike at or
 * above `spot`, the put wall the largest put-OI strike at or below it (deep in-the-money OI is not resistance /
 * support), both within ±`band` of spot (far-away hedges — NVDA's 75 puts at 151 — are not levels price trades
 * at). Falls back to the whole band when that side has no OI.
 */
export function oiWalls(options: readonly OptionQuote[], spot: number, band = 0.2): { callOiWall?: number; putOiWall?: number } {
  const call = new Map<number, number>();
  const put = new Map<number, number>();
  for (const o of options) {
    if (!(o.oi > 0) || Math.abs(o.strike / spot - 1) > band) continue;
    const m = o.type === 'call' ? call : put;
    m.set(o.strike, (m.get(o.strike) ?? 0) + o.oi);
  }
  const best = (m: Map<number, number>, ok: (k: number) => boolean) => {
    let top: [number, number] | undefined;
    for (const [k, v] of m) if (ok(k) && (!top || v > top[1])) top = [k, v];
    return top?.[0];
  };
  return {
    callOiWall: best(call, (k) => k >= spot) ?? best(call, () => true),
    putOiWall: best(put, (k) => k <= spot) ?? best(put, () => true),
  };
}

/** Ceiling / floor (gamma) and OI walls from the expiries within `days` (falls back to the whole chain when none). */
export function mmLevels(options: readonly OptionQuote[], spot: number, now: number, days = 7): MmLevels {
  const near = [...new Set(options.map((o) => o.expiry))].filter((e) => e > now && e - now <= days * 86_400_000);
  const g = computeGex(options as OptionQuote[], spot, { now, expiries: near.length ? near : undefined, flipSteps: 61 });
  const sel = near.length ? options.filter((o) => near.includes(o.expiry)) : options;
  return { ceiling: g.callWall, floor: g.putWall, gammaFlip: g.gammaFlip, ...oiWalls(sel, spot) };
}

/** Session start for a bar time: 00:00 UTC for 24/7 markets, 18:00 New York for CME-style sessions. */
export function sessionStart(ts: number, kind: 'utc' | 'cme', nyOffsetMs: (utc: number) => number): number {
  if (kind === 'utc') return Math.floor(ts / 86_400_000) * 86_400_000;
  const off = nyOffsetMs(ts);
  const local = ts + off;
  const dayStart = Math.floor(local / 86_400_000) * 86_400_000;
  const start = dayStart + 18 * 3_600_000 <= local ? dayStart + 18 * 3_600_000 : dayStart - 6 * 3_600_000;
  return start - off;
}

export interface WallSignal {
  dir: 'long' | 'short';
  /** The wall that was rejected. */
  wall: number;
  aligned: boolean;
  /** The ceiling / floor that lines up with the wall, when aligned. */
  level?: number;
  entry: number;
  stop: number;
  targets: number[];
  barTime: number;
  score: number;
}

export interface WallSignalOptions {
  /** A bar "reaches" the wall when it trades within this fraction of the wall (default 0.0005 = 0.05 %). */
  touchPct?: number;
  /** Ceiling / floor counts as lined up when within this fraction of the wall (default 0.004 = 0.4 %). */
  alignPct?: number;
  /** Stop beyond the bar extreme, as a fraction of price (default 0.0008). */
  stopPct?: number;
  /** Only report aligned (wall + ceiling / floor) reversals. */
  alignedOnly?: boolean;
}

/**
 * Wall rejection on the LAST closed bar (no look-ahead): the bar reaches the upper wall and closes back below it
 * in its lower part (short), or reaches the lower wall and closes back above it in its upper part (long).
 * Entry at the close, stop beyond the bar's extreme, targets: halfway back to the anchor, then the anchor.
 */
export function wallSignal(bars: readonly OhlcBar[], w: IvWalls, mm: MmLevels = {}, o: WallSignalOptions = {}): WallSignal | undefined {
  const b = bars[bars.length - 1];
  if (!b) return undefined;
  const touch = o.touchPct ?? 0.0005;
  const align = o.alignPct ?? 0.004;
  const pad = (o.stopPct ?? 0.0008) * b.c;
  const range = b.h - b.l;
  if (b.h >= w.upper * (1 - touch) && b.c < w.upper && range > 0 && (b.h - b.c) / range >= 0.4) {
    const aligned = mm.ceiling !== undefined && Math.abs(mm.ceiling - w.upper) <= w.upper * align;
    if (o.alignedOnly && !aligned) return undefined;
    const t1 = b.c - (b.c - w.anchor) / 2;
    return {
      dir: 'short',
      wall: w.upper,
      aligned,
      level: aligned ? mm.ceiling : undefined,
      entry: b.c,
      stop: Math.max(b.h, w.upper) + pad,
      targets: [t1, w.anchor].filter((t) => t < b.c),
      barTime: b.t,
      score: aligned ? 80 : 55,
    };
  }
  if (b.l <= w.lower * (1 + touch) && b.c > w.lower && range > 0 && (b.c - b.l) / range >= 0.4) {
    const aligned = mm.floor !== undefined && Math.abs(mm.floor - w.lower) <= w.lower * align;
    if (o.alignedOnly && !aligned) return undefined;
    const t1 = b.c + (w.anchor - b.c) / 2;
    return {
      dir: 'long',
      wall: w.lower,
      aligned,
      level: aligned ? mm.floor : undefined,
      entry: b.c,
      stop: Math.min(b.l, w.lower) - pad,
      targets: [t1, w.anchor].filter((t) => t > b.c),
      barTime: b.t,
      score: aligned ? 80 : 55,
    };
  }
  return undefined;
}

export interface DayWallStats {
  /** Days tested (each with a volatility known at its open). */
  days: number;
  /** Days whose high and low stayed inside the walls. */
  inside: number;
  rate: number;
  /** Days that reached a wall… */
  touched: number;
  /** …and still closed back inside both walls (the reversal the strategy trades). */
  closedInside: number;
  /** Volatility source used for the test. */
  source: 'iv' | 'hv';
}

/**
 * Wall test on DAILY bars (each daily bar = one session): walls from the day's open with σ = `sigmaFor(dayOpenTime)`
 * (a value known at the open — e.g. that day's opening DVOL, or the realised vol of the previous days). The last bar
 * (today, still running) is excluded. Undefined with fewer than 5 testable days.
 */
export function dailyWallStats(days: readonly OhlcBar[], sigmaFor: (dayStart: number, index: number) => number | undefined, o: { prob?: number; yearDays?: number; source?: 'iv' | 'hv' } = {}): DayWallStats | undefined {
  let n = 0;
  let inside = 0;
  let touched = 0;
  let closedInside = 0;
  for (let i = 0; i < days.length - 1; i++) {
    const d = days[i];
    const sigma = sigmaFor(d.t, i);
    if (!sigma || !(d.o > 0)) continue;
    const w = expectedRange(d.o, sigma, o);
    n++;
    const hit = d.h >= w.upper || d.l <= w.lower;
    if (!hit) inside++;
    else {
      touched++;
      if (d.c < w.upper && d.c > w.lower) closedInside++;
    }
  }
  return n >= 5 ? { days: n, inside, rate: inside / n, touched, closedInside, source: o.source ?? 'hv' } : undefined;
}

/** Realised vol of daily closes over the `lookback` days BEFORE index i (annualised with `yearDays`). */
export function dailyHv(days: readonly OhlcBar[], i: number, lookback = 20, yearDays = 365): number | undefined {
  if (i < lookback + 1) return undefined;
  const r: number[] = [];
  for (let k = i - lookback; k < i; k++) if (days[k].c > 0 && days[k - 1].c > 0) r.push(Math.log(days[k].c / days[k - 1].c));
  if (r.length < lookback * 0.8) return undefined;
  const mean = r.reduce((s, x) => s + x, 0) / r.length;
  return Math.sqrt((r.reduce((s, x) => s + (x - mean) ** 2, 0) / (r.length - 1)) * yearDays);
}

/** Deribit DVOL (30-day implied vol index, %) daily rows [ts, open, high, low, close] → day start → σ at the open. */
export function parseDvol(rows: unknown): Map<number, number> {
  const out = new Map<number, number>();
  if (!Array.isArray(rows)) return out;
  for (const r of rows) {
    if (!Array.isArray(r)) continue;
    const t = Number(r[0]);
    const open = Number(r[1]);
    if (Number.isFinite(t) && open > 0) out.set(Math.floor(t / 86_400_000) * 86_400_000, open / 100);
  }
  return out;
}

/** Daily DVOL history for BTC / ETH from Deribit's public API (no key). */
export async function fetchDvol(ccy: 'BTC' | 'ETH', days = 200, f: typeof fetch = fetch, now = Date.now()): Promise<Map<number, number>> {
  const url = `https://www.deribit.com/api/v2/public/get_volatility_index_data?currency=${ccy}&start_timestamp=${now - days * 86_400_000}&end_timestamp=${now}&resolution=1D`;
  const r = await f(url);
  if (!r.ok) throw new Error(`DVOL HTTP ${r.status}`);
  const body = (await r.json()) as { result?: { data?: unknown } };
  return parseDvol(body.result?.data);
}

/**
 * How often complete past sessions in `bars` stayed inside walls built from their own open with volatility
 * `sigmaFor(sessionStart)` (e.g. the realised vol of the bars before that session). Undefined with < 3 sessions.
 */
export function containment(
  bars: readonly OhlcBar[],
  startOf: (ts: number) => number,
  sigmaFor: (sessionStart: number) => number | undefined,
  o: { prob?: number; yearDays?: number } = {},
): { sessions: number; inside: number; rate: number } | undefined {
  const groups = new Map<number, OhlcBar[]>();
  for (const b of bars) {
    const s = startOf(b.t);
    let g = groups.get(s);
    if (!g) groups.set(s, (g = []));
    g.push(b);
  }
  const starts = [...groups.keys()].sort((a, b) => a - b).slice(1, -1); // the first may be partial, the last is still running
  let sessions = 0;
  let inside = 0;
  for (const s of starts) {
    const g = groups.get(s)!;
    const sigma = sigmaFor(s);
    if (!sigma) continue;
    const w = expectedRange(g[0].o, sigma, o);
    sessions++;
    if (Math.max(...g.map((b) => b.h)) <= w.upper && Math.min(...g.map((b) => b.l)) >= w.lower) inside++;
  }
  return sessions >= 3 ? { sessions, inside, rate: inside / sessions } : undefined;
}
