/**
 * Hurst Rotation ("Trader Math", hybrid swing trading on the 15-minute chart):
 *   1. Regime — a Hurst proxy above 50 (scaled 0–100): the price series is behaving persistently (trending) rather than
 *      like a random walk. The proxy is the classic rescaled range on log returns: H = 100 · ln(R / S) / ln(n), with R
 *      the range of the cumulative mean-adjusted returns and S their standard deviation over the last n bars.
 *   2. Structure — the autocorrelation of returns at lag 5 over the last 20 bars at −0.1 or lower: a slight
 *      short-term rotation (pullback) inside that persistent move.
 *   3. Trigger — the bar closes above the highest high of the previous 5 bars (not counting itself): the rotation
 *      resolving back in the trend's direction. Market order at that close.
 *   Objective exits (the trader's own exits are discretionary): target 5 × ATR(20), stop 4 × ATR(20) that trails the
 *   highest high reached in the trade. Both distances use the ATR at the entry. One position at a time.
 * Shorts (option, off by default — the video shows longs): the mirror, a close below the previous 5-bar low.
 *
 * No look-ahead: everything at bar i uses bars ≤ i; a trade's exits are checked from the next bar, the stop first when
 * a bar touches both, and the trail only moves on highs of bars closed before the bar being checked.
 * Calibration: on a simulated random walk the proxy (n = 20) averages 50 and is above 50 about half the time, so the
 * 50 line is a coin-flip on its own — the autocorrelation and the breakout do the filtering. Pure.
 */

export interface HrBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}
export type HrSides = 'long' | 'short' | 'both';
export interface HrParams {
  hurstLen: number;
  hurstMin: number;
  acLag: number;
  acLen: number;
  acMax: number;
  brkLen: number;
  atrLen: number;
  tpAtr: number;
  slAtr: number;
  /** Trail the stop by the highest high (lowest low for shorts) reached in the trade. */
  trail: boolean;
  sides: HrSides;
}
export const HR_DEFAULTS: HrParams = {
  hurstLen: 20,
  hurstMin: 50,
  acLag: 5,
  acLen: 20,
  acMax: -0.1,
  brkLen: 5,
  atrLen: 20,
  tpAtr: 5,
  slAtr: 4,
  trail: true,
  sides: 'long',
};

export type HrStatus = 'open' | 'target' | 'stop';
export interface HrTrade {
  dir: 1 | -1;
  /** The breakout bar: signal and entry (market at its close). */
  iEntry: number;
  iExit?: number;
  status: HrStatus;
  entry: number;
  /** ATR at the entry (the distances' unit). */
  atr: number;
  target: number;
  /** Initial stop; the stop in force now; and the stop on each bar after the entry (trail[k] for bar iEntry + 1 + k). */
  stop0: number;
  stop: number;
  trail: number[];
  exit?: number;
  /** Result in price units (open trades: at the last close) and in R (risk = the initial stop distance). */
  pnl: number;
  r: number;
  hurst: number;
  ac: number;
  level: number;
}
export interface HrNow {
  hurst: number;
  ac: number;
  hi: number;
  lo: number;
  atr: number;
  close: number;
  /** Regime (Hurst) and structure (autocorrelation) conditions on the last bar. */
  condH: boolean;
  condAc: boolean;
}
export interface HrResult {
  trades: HrTrade[];
  hurst: Float64Array;
  ac: Float64Array;
  /** Highest high / lowest low of the previous brkLen bars (the breakout levels at each bar). */
  hi: Float64Array;
  lo: Float64Array;
  atr: Float64Array;
  now?: HrNow;
  stage: string;
}

const logRets = (closes: readonly number[]) => {
  const r = new Float64Array(closes.length);
  for (let i = 1; i < closes.length; i++) r[i] = closes[i] > 0 && closes[i - 1] > 0 ? Math.log(closes[i] / closes[i - 1]) : 0;
  return r;
};

/** Rescaled-range Hurst proxy ×100 of the last n log returns ending at each bar (NaN until n + 1 closes). */
export function hrHurst(closes: readonly number[], n: number): Float64Array {
  const out = new Float64Array(closes.length).fill(NaN);
  if (n < 4) return out;
  const r = logRets(closes);
  const ln = Math.log(n);
  for (let i = n; i < closes.length; i++) {
    let m = 0;
    for (let k = i - n + 1; k <= i; k++) m += r[k];
    m /= n;
    let y = 0;
    let mx = 0;
    let mn = 0;
    let ss = 0;
    for (let k = i - n + 1; k <= i; k++) {
      const d = r[k] - m;
      y += d;
      mx = Math.max(mx, y);
      mn = Math.min(mn, y);
      ss += d * d;
    }
    const s = Math.sqrt(ss / n);
    if (s > 1e-12 && mx - mn > 0) out[i] = (100 * Math.log((mx - mn) / s)) / ln;
  }
  return out;
}

/** Pearson correlation of r[t] with r[t − lag] over the last len bars t (log returns); NaN without variance. */
export function hrAutocorr(closes: readonly number[], lag: number, len: number): Float64Array {
  const out = new Float64Array(closes.length).fill(NaN);
  if (lag < 1 || len < 3) return out;
  const r = logRets(closes);
  for (let i = len + lag; i < closes.length; i++) {
    let sx = 0;
    let sy = 0;
    for (let t = i - len + 1; t <= i; t++) {
      sx += r[t];
      sy += r[t - lag];
    }
    const mx = sx / len;
    const my = sy / len;
    let cxy = 0;
    let cxx = 0;
    let cyy = 0;
    for (let t = i - len + 1; t <= i; t++) {
      const a = r[t] - mx;
      const b = r[t - lag] - my;
      cxy += a * b;
      cxx += a * a;
      cyy += b * b;
    }
    if (cxx > 1e-24 && cyy > 1e-24) out[i] = cxy / Math.sqrt(cxx * cyy);
  }
  return out;
}

/** Simple average of the true range over n bars (NaN until n bars). */
export function hrAtr(bars: readonly HrBar[], n: number): Float64Array {
  const out = new Float64Array(bars.length).fill(NaN);
  const tr = new Float64Array(bars.length);
  let sum = 0;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const pc = i ? bars[i - 1].c : b.c;
    tr[i] = Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc));
    sum += tr[i];
    if (i >= n) sum -= tr[i - n];
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

export function runHurstRotation(bars: readonly HrBar[], p: Partial<HrParams> = {}): HrResult {
  const P: HrParams = { ...HR_DEFAULTS, ...p };
  const n = bars.length;
  const closes = bars.map((b) => b.c);
  const hurst = hrHurst(closes, Math.max(4, Math.floor(P.hurstLen)));
  const ac = hrAutocorr(closes, Math.max(1, Math.floor(P.acLag)), Math.max(3, Math.floor(P.acLen)));
  const atr = hrAtr(bars, Math.max(1, Math.floor(P.atrLen)));
  const L = Math.max(1, Math.floor(P.brkLen));
  const hi = new Float64Array(n).fill(NaN);
  const lo = new Float64Array(n).fill(NaN);
  for (let i = L; i < n; i++) {
    let h = -Infinity;
    let l = Infinity;
    for (let k = i - L; k < i; k++) {
      h = Math.max(h, bars[k].h);
      l = Math.min(l, bars[k].l);
    }
    hi[i] = h;
    lo[i] = l;
  }
  const trades: HrTrade[] = [];
  let open: HrTrade | undefined;
  let ext = 0; // highest high (long) / lowest low (short) of the closed bars since the entry
  const exit = (tr: HrTrade, i: number, px: number, status: HrStatus) => {
    tr.iExit = i;
    tr.exit = px;
    tr.status = status;
    tr.pnl = tr.dir * (px - tr.entry);
    tr.r = tr.pnl / Math.abs(tr.entry - tr.stop0) || 0;
    open = undefined;
  };
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    if (open) {
      const t: HrTrade = open;
      const d = t.dir;
      const stop = P.trail ? (d === 1 ? Math.max(t.stop0, ext - P.slAtr * t.atr) : Math.min(t.stop0, ext + P.slAtr * t.atr)) : t.stop0;
      t.stop = stop;
      t.trail.push(stop);
      if (d === 1 ? b.l <= stop : b.h >= stop) exit(t, i, d === 1 ? Math.min(stop, b.o) : Math.max(stop, b.o), 'stop');
      else if (d === 1 ? b.h >= t.target : b.l <= t.target) exit(t, i, d === 1 ? Math.max(t.target, b.o) : Math.min(t.target, b.o), 'target');
      else {
        ext = d === 1 ? Math.max(ext, b.h) : Math.min(ext, b.l);
        continue;
      }
    }
    const H = hurst[i];
    const A = ac[i];
    const R = atr[i];
    if (!(H > P.hurstMin) || !(A <= P.acMax) || !(R > 0) || !Number.isFinite(hi[i])) continue;
    let dir: 1 | -1 | 0 = 0;
    if (P.sides !== 'short' && b.c > hi[i]) dir = 1;
    else if (P.sides !== 'long' && b.c < lo[i]) dir = -1;
    if (!dir) continue;
    const stop0 = b.c - dir * P.slAtr * R;
    const t: HrTrade = { dir, iEntry: i, status: 'open', entry: b.c, atr: R, target: b.c + dir * P.tpAtr * R, stop0, stop: stop0, trail: [], pnl: 0, r: 0, hurst: H, ac: A, level: dir === 1 ? hi[i] : lo[i] };
    trades.push(t);
    open = t;
    ext = b.c;
  }
  const li = n - 1;
  if (li < 0) return { trades, hurst, ac, hi, lo, atr, stage: 'No data' };
  const now: HrNow = { hurst: hurst[li], ac: ac[li], hi: hi[li], lo: lo[li], atr: atr[li], close: bars[li].c, condH: hurst[li] > P.hurstMin, condAc: ac[li] <= P.acMax };
  const last = trades[trades.length - 1];
  let stage: string;
  if (last?.status === 'open') {
    last.pnl = last.dir * (bars[li].c - last.entry);
    last.r = last.pnl / Math.abs(last.entry - last.stop0) || 0;
    if (last.iEntry < li) last.stop = P.trail ? (last.dir === 1 ? Math.max(last.stop0, ext - P.slAtr * last.atr) : Math.min(last.stop0, ext + P.slAtr * last.atr)) : last.stop0;
    stage = last.iEntry === li ? `${last.dir === 1 ? 'Long' : 'Short'} breakout: market at this close` : `In a ${last.dir === 1 ? 'long' : 'short'}`;
  } else if (!Number.isFinite(now.hurst) || !Number.isFinite(now.ac)) stage = 'Warming up';
  else if (now.condH && now.condAc) stage = `Persistent + rotation: waiting for a close ${P.sides === 'short' ? 'below the 5-bar low' : P.sides === 'long' ? 'above the 5-bar high' : 'beyond the 5-bar high / low'}`;
  else if (now.condH) stage = 'Persistent, no rotation inside yet';
  else stage = 'Not persistent (Hurst ≤ 50)';
  return { trades, hurst, ac, hi, lo, atr, now, stage };
}

/** Contracts so the initial stop risks at most riskUsd (0 when even one contract risks more). */
export function hrContracts(riskUsd: number, stopDist: number, pointValue: number): number {
  if (!(riskUsd > 0) || !(stopDist > 0) || !(pointValue > 0)) return 0;
  return Math.floor(riskUsd / (stopDist * pointValue) + 1e-9);
}

export interface HrStats {
  trades: number;
  winRate: number;
  pf: number;
  netUsd: number;
  maxDdUsd: number;
  avgR: number;
}
/** Closed-trade stats in $ at a fixed size, after round-turn costs per contract. */
export function hrStats(trades: readonly HrTrade[], pointValue: number, contracts: number, costPerTrade: number): HrStats {
  const c = trades.filter((t) => t.status !== 'open');
  let gw = 0;
  let gl = 0;
  let eq = 0;
  let peak = 0;
  let dd = 0;
  let wins = 0;
  let sr = 0;
  for (const t of c) {
    const x = t.pnl * pointValue * contracts - costPerTrade * contracts;
    if (x > 0) {
      gw += x;
      wins++;
    } else gl -= x;
    eq += x;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, peak - eq);
    sr += t.r;
  }
  return { trades: c.length, winRate: c.length ? wins / c.length : NaN, pf: gl > 0 ? gw / gl : gw > 0 ? Infinity : NaN, netUsd: eq, maxDdUsd: dd, avgR: c.length ? sr / c.length : NaN };
}
