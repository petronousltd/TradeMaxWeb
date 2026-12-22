/**
 * FlowCast 12 — a walk-forward, out-of-sample forecast of the next H candles (default 12) from order flow and
 * liquidity, drawn as a probability cone to the right of the live bar.
 *
 * What it reads at every bar (only that bar and earlier — nothing from the future):
 *  - Order flow: CVD slope (Σdelta / Σvolume over 20 bars), CVD–price divergence, absorption (strong delta that
 *    does not move price). Uses the feed's real bid/ask delta; when the feed has none, delta is estimated from
 *    where the bar closed inside its range (flagged "est." on the chart).
 *  - Where size wants to trade: distance from the session VWAP (institutional fair value, in σ) and the pull of the
 *    rolling volume-profile POC (the price with the most volume in the last 100 bars).
 *  - Liquidity: the nearest unswept swing highs / lows above and below (resting stops = buy-side / sell-side
 *    liquidity), weighted by how many equal highs / lows sit there and how close they are.
 *  - Stop hunts: a wick through a pool that closes back inside (sweep), decaying over the next bars.
 *  - Context: 12-bar momentum, trend efficiency, relative volume, volatility squeeze.
 *
 * The model: every `refit` bars, a logistic regression (P(close in H bars > close now)) and a ridge regression
 * (expected move in ATR) are fit on the last `window` bars whose H-bar outcome had already closed, then used
 * unchanged on the following bars. Every forecast on the chart was therefore made without its own outcome.
 * The cone is the 10/25/50/75/90 % quantiles of the model's past errors at each horizon 1..H (conformal).
 *
 * Honesty built in: the chart prints the out-of-sample hit rate, its z-score against a coin flip, the Brier score
 * against the base rate, and how often the 80 % cone really held. When z < 2 it says "no proven edge" — a forecast
 * is only as good as those numbers on this symbol and timeframe.
 */
import { atr, type IndicatorDef, type Inputs, type Ohlcv, registerIndicators, sessionVwap } from './library';
import { bool, clock, flt, int, N, NaNs, sel } from './communityCore';

export const FC_FEATURES = ['cvdSlope', 'cvdDiv', 'absorb', 'vwapZ', 'pocPull', 'liqPull', 'sweep', 'mom', 'eff', 'relVol', 'squeeze'] as const;
const F = FC_FEATURES.length;
const QS = [0.1, 0.25, 0.5, 0.75, 0.9];

export interface FlowCastOpts {
  horizon: number;
  window: number;
  refit: number;
  evalBars: number;
  lambda: number;
}
export interface FlowCastStats {
  /** Out-of-sample forecasts whose outcome is known. */
  n: number;
  hits: number;
  hitRate: number;
  /**
   * Hit rate vs a coin flip in standard errors, on the effective sample n / H: forecasts a bar apart share H − 1
   * of their H future candles, so they are not independent. ≥ 2 ≈ 95 % sure the calls beat a coin flip.
   */
  z: number;
  /** Independent samples behind z (n / H). */
  nEff: number;
  /** Forecasts with P ≥ 0.6 or ≤ 0.4, and how many were right. */
  confN: number;
  confHits: number;
  brier: number;
  baseBrier: number;
  /** Share of outcomes inside the 80 % cone at horizon H. */
  coverage80: number;
  /**
   * Institutional target test: at each scored bar, the pool the flow points at (buy-side liquidity above when
   * P(up) ≥ 0.5, sell-side below otherwise). tgtHits = it was traded through within H bars; oppHits = the opposite
   * pool was. tgtHits well above oppHits means following the flow to the pool has worked on this chart.
   */
  tgtN: number;
  tgtHits: number;
  oppHits: number;
  realDelta: boolean;
}
export interface FlowCastOut {
  p: number[];
  mu: number[];
  liqUp: number[];
  liqDn: number[];
  fair: number[];
  /** Cone for the last bar: cone[q][h] price, q over QS, h = 0..H. */
  cone: number[][];
  stats: FlowCastStats;
  /** The model that made the last bar's forecast (reused while only the forming bar changes). */
  lastFit?: Fit;
  lastA?: number;
}

const clip = (x: number, a: number) => (x > a ? a : x < -a ? -a : x);
const fin = (x: number) => Number.isFinite(x);

/** Solve A x = b (Gaussian elimination with partial pivoting; A and b are overwritten). */
function solve(A: number[][], b: number[]): number[] {
  const n = b.length;
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
    [A[c], A[piv]] = [A[piv], A[c]];
    [b[c], b[piv]] = [b[piv], b[c]];
    const d = A[c][c] || 1e-12;
    for (let r = c + 1; r < n; r++) {
      const f = A[r][c] / d;
      if (!f) continue;
      for (let k = c; k < n; k++) A[r][k] -= f * A[c][k];
      b[r] -= f * b[c];
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = b[r];
    for (let k = r + 1; k < n; k++) s -= A[r][k] * x[k];
    x[r] = s / (A[r][r] || 1e-12);
  }
  return x;
}

function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/** Per-bar features (rows of length F; undefined before there is enough history or before `from`). */
export function flowFeatures(d: Ohlcv, from = 0): { X: Array<number[] | undefined>; a: number[]; liqUp: number[]; liqDn: number[]; fair: number[]; realDelta: boolean } {
  const n = d.close.length;
  const { high: h, low: l, close: c, volume: v } = d;
  const realDelta = d.delta.some((x) => x !== 0);
  const dl = realDelta ? d.delta : c.map((x, i) => (h[i] > l[i] ? (v[i] * (x - l[i] - (h[i] - x))) / (h[i] - l[i]) : 0));
  const a14 = atr(d, 14);
  const a5 = atr(d, 5);
  const a50 = atr(d, 50);
  const a = a14.map((x, i) => (fin(x) && x > 0 ? x : Math.max(1e-12, h[i] - l[i])));
  const ck = clock(d.time, 'New York');
  const vw = sessionVwap(
    c.map((x, i) => (h[i] + l[i] + x) / 3),
    v,
    ck.day,
    1,
  );
  const fair = vw.vwap.map((x) => (fin(x) ? x : NaN));
  const liqUp = NaNs(n);
  const liqDn = NaNs(n);
  const X: Array<number[] | undefined> = new Array(n);
  const PIV = 3;
  const LOOK = 300;
  const highs: Array<{ p: number; i: number }> = [];
  const lows: Array<{ p: number; i: number }> = [];
  let sweepVal = 0;
  let sweepAge = 99;
  const rs = (arr: readonly number[], i: number, len: number) => {
    let s = 0;
    for (let k = Math.max(0, i - len + 1); k <= i; k++) s += arr[k];
    return s;
  };
  const start = Math.max(0, from - LOOK);
  for (let i = start; i < n; i++) {
    // Confirm the pivot PIV bars back (it needs PIV later bars, all ≤ i).
    const pv = i - PIV;
    if (pv >= PIV) {
      let isH = true;
      let isL = true;
      for (let k = pv - PIV; k <= pv + PIV; k++) {
        if (k === pv) continue;
        if (h[k] >= h[pv]) isH = false;
        if (l[k] <= l[pv]) isL = false;
      }
      if (isH) highs.push({ p: h[pv], i: pv });
      if (isL) lows.push({ p: l[pv], i: pv });
    }
    // Sweeps: a wick through a pool that closes back inside; a pool traded through is gone.
    let swept = 0;
    for (let k = highs.length - 1; k >= 0; k--) {
      const q = highs[k];
      if (i - q.i > LOOK) highs.splice(k, 1);
      else if (h[i] > q.p && q.i < i - PIV) {
        if (c[i] < q.p) swept = -1;
        highs.splice(k, 1);
      }
    }
    for (let k = lows.length - 1; k >= 0; k--) {
      const q = lows[k];
      if (i - q.i > LOOK) lows.splice(k, 1);
      else if (l[i] < q.p && q.i < i - PIV) {
        if (c[i] > q.p) swept = 1;
        lows.splice(k, 1);
      }
    }
    if (swept) {
      sweepVal = swept;
      sweepAge = 0;
    } else sweepAge++;
    // Nearest pools and their size (equal highs / lows within 0.15 ATR).
    const ai = a[i];
    let up = Infinity;
    let dn = -Infinity;
    for (const q of highs) if (q.p > c[i] && q.p < up) up = q.p;
    for (const q of lows) if (q.p < c[i] && q.p > dn) dn = q.p;
    const cntNear = (arr: typeof highs, p: number) => arr.reduce((s, q) => s + (Math.abs(q.p - p) <= 0.15 * ai ? 1 : 0), 0);
    let liq = 0;
    if (fin(up)) {
      liqUp[i] = up;
      liq += (1 + 0.5 * (cntNear(highs, up) - 1)) / (1 + (up - c[i]) / ai);
    }
    if (fin(dn)) {
      liqDn[i] = dn;
      liq -= (1 + 0.5 * (cntNear(lows, dn) - 1)) / (1 + (c[i] - dn) / ai);
    }
    if (i < from || i < 60) continue;
    // Order flow.
    const sv20 = rs(v, i, 20);
    const sd20 = rs(dl, i, 20);
    const sv5 = rs(v, i, 5);
    const sd5 = rs(dl, i, 5);
    const cvdSlope = sv20 > 0 ? sd20 / sv20 : 0;
    const ret = (k: number) => (c[i] - c[i - k]) / ai;
    const cvdDiv = cvdSlope - Math.tanh(ret(20) / Math.sqrt(20));
    const absorb = (sv5 > 0 ? sd5 / sv5 : 0) * (1 - Math.min(1, Math.abs(ret(5)) / Math.sqrt(5)));
    // Fair value.
    const sdv = vw.sd[i];
    const vwapZ = fin(fair[i]) ? clip((c[i] - fair[i]) / Math.max(fin(sdv) ? sdv : 0, 0.25 * ai), 4) : 0;
    // Rolling volume-profile POC (bins of 0.25 ATR, last 100 bars).
    const bin = 0.25 * ai;
    const prof = new Map<number, number>();
    let best = 0;
    let poc = c[i];
    for (let k = Math.max(0, i - 99); k <= i; k++) {
      const key = Math.round((h[k] + l[k] + c[k]) / 3 / bin);
      const s = (prof.get(key) ?? 0) + v[k];
      prof.set(key, s);
      if (s > best) {
        best = s;
        poc = key * bin;
      }
    }
    const pocPull = best > 0 ? clip((poc - c[i]) / ai, 5) : 0;
    // Context.
    let path = 0;
    for (let k = i - 19; k <= i; k++) path += Math.abs(c[k] - c[k - 1]);
    const eff = path > 0 ? (c[i] - c[i - 20]) / path : 0;
    const va = rs(v, i, 50) / 50;
    const relVol = va > 0 ? clip(Math.log((v[i] + 1e-9) / va), 3) : 0;
    const squeeze = fin(a5[i]) && fin(a50[i]) && a50[i] > 0 ? clip(a5[i] / a50[i] - 1, 3) : 0;
    X[i] = [cvdSlope, cvdDiv, absorb, vwapZ, pocPull, clip(liq, 3), sweepVal * Math.exp(-sweepAge / 3), Math.tanh(ret(12) / Math.sqrt(12)), eff, relVol, squeeze];
  }
  return { X, a, liqUp, liqDn, fair, realDelta };
}

interface Model {
  mean: number[];
  sd: number[];
  wLog: number[];
  wLin: number[];
  base: number;
}
export interface Fit extends Model {
  /** q[k][h]: error quantile QS[k] at horizon h (ATR units), h = 0..H. */
  q: number[][];
}

function fitModel(rows: number[][], up: number[], y: number[], lambda: number, warm?: Model): Model {
  const m = rows.length;
  const mean = new Array<number>(F).fill(0);
  const sd = new Array<number>(F).fill(0);
  for (const r of rows) for (let k = 0; k < F; k++) mean[k] += r[k] / m;
  for (const r of rows) for (let k = 0; k < F; k++) sd[k] += (r[k] - mean[k]) ** 2 / m;
  // A feature that barely moved in training (e.g. no volume on this feed) must not blow up when it does move.
  for (let k = 0; k < F; k++) {
    const v = Math.sqrt(sd[k]);
    sd[k] = v > 1e-6 * (1 + Math.abs(mean[k])) ? v : 1;
  }
  const D = F + 1;
  const Zf = new Float64Array(m * D);
  rows.forEach((r, t) => {
    Zf[t * D] = 1;
    for (let k = 0; k < F; k++) Zf[t * D + k + 1] = clip((r[k] - mean[k]) / sd[k], 8);
  });
  // Ridge regression for the expected move.
  const A = Array.from({ length: D }, () => new Array<number>(D).fill(0));
  const bl = new Array<number>(D).fill(0);
  for (let t = 0; t < m; t++) {
    const o = t * D;
    for (let r = 0; r < D; r++) {
      const zr = Zf[o + r];
      bl[r] += zr * y[t];
      const Ar = A[r];
      for (let k = r; k < D; k++) Ar[k] += zr * Zf[o + k];
    }
  }
  for (let r = 0; r < D; r++) for (let k = 0; k < r; k++) A[r][k] = A[k][r];
  for (let r = 1; r < D; r++) A[r][r] += lambda;
  const wLin = solve(A, bl);
  // Logistic regression, L2, Newton steps.
  const base = up.reduce((s, x) => s + x, 0) / m;
  // Warm start from the previous fit (features standardised alike over overlapping windows): 3 Newton steps suffice.
  let w = warm ? warm.wLog.slice() : new Array<number>(D).fill(0);
  if (!warm) w[0] = Math.log(Math.max(1e-6, base) / Math.max(1e-6, 1 - base));
  for (let it = 0; it < (warm ? 3 : 6); it++) {
    const Hm = Array.from({ length: D }, () => new Array<number>(D).fill(0));
    const g = new Array<number>(D).fill(0);
    for (let t = 0; t < m; t++) {
      const o = t * D;
      let s = 0;
      for (let k = 0; k < D; k++) s += w[k] * Zf[o + k];
      const p = 1 / (1 + Math.exp(-clip(s, 30)));
      const ww = Math.max(1e-6, p * (1 - p));
      const res = up[t] - p;
      for (let r = 0; r < D; r++) {
        const zr = Zf[o + r];
        g[r] += zr * res;
        const wz = ww * zr;
        const Hr = Hm[r];
        for (let k = r; k < D; k++) Hr[k] += wz * Zf[o + k];
      }
    }
    for (let r = 0; r < D; r++) for (let k = 0; k < r; k++) Hm[r][k] = Hm[k][r];
    for (let r = 1; r < D; r++) {
      Hm[r][r] += lambda;
      g[r] -= lambda * w[r];
    }
    const step = solve(Hm, g);
    w = w.map((x, k) => x + step[k]);
  }
  return { mean, sd, wLog: w, wLin, base };
}

function predict(f: Model, x: number[]): { p: number; mu: number } {
  let s = f.wLog[0];
  let m = f.wLin[0];
  for (let k = 0; k < F; k++) {
    const z = clip((x[k] - f.mean[k]) / f.sd[k], 8);
    s += f.wLog[k + 1] * z;
    m += f.wLin[k + 1] * z;
  }
  return { p: 1 / (1 + Math.exp(-clip(s, 30))), mu: clip(m, 8) };
}

const sliceFrom = (d: Ohlcv, cut: number): Ohlcv => (cut ? (Object.fromEntries(Object.entries(d).map(([k, arr]) => [k, (arr as number[]).slice(cut)])) as unknown as Ohlcv) : d);
const coneOf = (f: Fit, close: number, a: number, mu: number, H: number) => QS.map((_, k) => Array.from({ length: H + 1 }, (_, hh) => close + a * ((mu * hh) / H + (hh ? f.q[k][hh] : 0))));
/** One cache per settings, so several FlowCast instances (e.g. classic + 50-bar) each keep their fast live path. */
const memos = new Map<string, { key: string; out: FlowCastOut }>();
const keep = (ok: string, v: { key: string; out: FlowCastOut }) => {
  memos.delete(ok);
  memos.set(ok, v);
  if (memos.size > 6) memos.delete(memos.keys().next().value!);
};

/** Today's bars on the last fits: arrays stretched / cut to today's length, the live bar's forecast refreshed. */
function liveFrom(base: FlowCastOut, full: Ohlcv, o: FlowCastOpts): FlowCastOut {
  const n = full.close.length;
  const L = n - 1;
  const H = Math.max(1, Math.round(o.horizon));
  const fit = (arr: number[]) => {
    const s = arr.slice(0, n);
    while (s.length < n) s.push(NaN);
    return s;
  };
  const out: FlowCastOut = { ...base, p: fit(base.p), mu: fit(base.mu), liqUp: fit(base.liqUp), liqDn: fit(base.liqDn), fair: fit(base.fair) };
  if (!base.lastFit || n < 2) return out;
  const tailN = Math.min(n, 2500);
  const ff = flowFeatures(sliceFrom(full, n - tailN), tailN - 1);
  const x = ff.X[tailN - 1];
  out.liqUp[L] = ff.liqUp[tailN - 1];
  out.liqDn[L] = ff.liqDn[tailN - 1];
  out.fair[L] = ff.fair[tailN - 1];
  if (x) {
    const r = predict(base.lastFit, x);
    out.p[L] = r.p;
    out.mu[L] = r.mu;
    out.cone = coneOf(base.lastFit, full.close[L], ff.a[tailN - 1], r.mu, H);
  }
  return out;
}

function emptyOut(n: number, H: number): FlowCastOut {
  return {
    p: NaNs(n),
    mu: NaNs(n),
    liqUp: NaNs(n),
    liqDn: NaNs(n),
    fair: NaNs(n),
    cone: QS.map(() => new Array<number>(H + 1).fill(NaN)),
    stats: { n: 0, hits: 0, hitRate: NaN, z: NaN, nEff: 0, confN: 0, confHits: 0, brier: NaN, baseBrier: NaN, coverage80: NaN, tgtN: 0, tgtHits: 0, oppHits: 0, realDelta: false },
  };
}

// Full refits run in a worker (src/workers/flowCast.worker.ts) so the chart never waits on them; without workers
// (tests, old browsers) they run inline. `pending` holds the closed-bar key being fitted per settings.
let worker: Worker | null | undefined;
const pending = new Map<string, string>();
function flowWorker(): Worker | null {
  if (worker !== undefined) return worker;
  try {
    worker = typeof Worker === 'undefined' || typeof window === 'undefined' ? null : new Worker(new URL('../workers/flowCast.worker.ts', import.meta.url), { type: 'module' });
  } catch {
    worker = null;
  }
  worker?.addEventListener('message', (e: MessageEvent<{ id: string; out?: FlowCastOut; err?: string }>) => {
    const [ok, key] = e.data.id.split('\n');
    if (pending.get(ok) === key) pending.delete(ok);
    if (e.data.out) keep(ok, { key, out: e.data.out });
    window.dispatchEvent(new Event('trademax:flowcast-ready'));
  });
  worker?.addEventListener('error', () => {
    // A worker that cannot start (e.g. blocked) falls back to inline fits.
    worker = null;
    pending.clear();
  });
  return worker;
}

/**
 * Cached entry point for the chart. While only the forming bar changes, the model fits are reused and only that
 * bar's features, forecast and cone are refreshed (≈ milliseconds). A new closed bar starts a full refit in the
 * worker; until it lands, the last fits keep forecasting on today's bars.
 */
export function flowCastLive(full: Ohlcv, o: FlowCastOpts): FlowCastOut {
  const n = full.close.length;
  const key = `${n}|${full.time[n - 2]}|${full.close[n - 2]}|${full.time[n - 1]}`;
  const ok = JSON.stringify(o);
  const m = memos.get(ok);
  if (m && m.key === key) {
    const out = liveFrom(m.out, full, o);
    keep(ok, { key, out });
    return out;
  }
  const w = flowWorker();
  if (!w) {
    const out = flowCast(full, o);
    keep(ok, { key, out });
    return out;
  }
  if (pending.get(ok) !== key) {
    pending.set(ok, key);
    w.postMessage({ id: `${ok}\n${key}`, d: full, o });
  }
  return m ? liveFrom(m.out, full, o) : emptyOut(n, Math.max(1, Math.round(o.horizon)));
}

export function flowCast(full: Ohlcv, o: FlowCastOpts): FlowCastOut {
  // Only the recent bars matter (forecast range + training window + warm-up): slice once, pad back at the end.
  const nAll = full.close.length;
  const need = Math.round(o.evalBars) + Math.max(100, Math.round(o.window)) + Math.round(o.horizon) + 2000;
  const cut = Math.max(0, nAll - need);
  const d = sliceFrom(full, cut);
  const r = flowCastCore(d, o);
  if (!cut) return r;
  const pad = (s: number[]) => NaNs(cut).concat(s);
  return { ...r, p: pad(r.p), mu: pad(r.mu), liqUp: pad(r.liqUp), liqDn: pad(r.liqDn), fair: pad(r.fair) };
}

function flowCastCore(d: Ohlcv, o: FlowCastOpts): FlowCastOut {
  const n = d.close.length;
  const H = Math.max(1, Math.round(o.horizon));
  const win = Math.max(100, Math.round(o.window));
  const refit = Math.max(1, Math.round(o.refit));
  const s0 = Math.max(0, n - Math.round(o.evalBars));
  const from = Math.max(0, s0 - win - H - 1);
  const { X, a, liqUp, liqDn, fair, realDelta } = flowFeatures(d, from);
  const c = d.close;
  const p = NaNs(n);
  const mu = NaNs(n);
  const fitAt = new Array<Fit | undefined>(n);
  let fit: Fit | undefined;
  let lastFit = -Infinity;
  const moveH = (j: number, hh: number) => clip((c[j + hh] - c[j]) / a[j], 8);
  for (let i = s0; i < n; i++) {
    if (i - lastFit >= refit || !fit) {
      // Training rows: bars whose H-bar outcome had closed by bar i − 1.
      const rows: number[][] = [];
      const ups: number[] = [];
      const ys: number[] = [];
      const idx: number[] = [];
      for (let j = Math.max(from, i - 1 - H - win); j <= i - 1 - H; j++) {
        const x = X[j];
        if (!x) continue;
        const yv = moveH(j, H);
        rows.push(x);
        ys.push(yv);
        ups.push(yv > 0 ? 1 : 0);
        idx.push(j);
      }
      if (rows.length >= Math.min(200, win)) {
        const m = fitModel(rows, ups, ys, o.lambda, fit);
        const muFit = idx.map((j) => predict(m, X[j]!).mu);
        // Error quantiles per horizon (move − scaled expected move), from closed outcomes only.
        const q = QS.map(() => new Array<number>(H + 1).fill(0));
        for (let hh = 1; hh <= H; hh++) {
          const errs: number[] = [];
          idx.forEach((j, t) => {
            if (j + hh <= i - 1) errs.push(moveH(j, hh) - (muFit[t] * hh) / H);
          });
          errs.sort((x1, x2) => x1 - x2);
          QS.forEach((qq, k) => (q[k][hh] = quantile(errs, qq)));
        }
        fit = { ...m, q };
        lastFit = i;
      }
    }
    const x = X[i];
    if (!fit || !x) continue;
    const r = predict(fit, x);
    p[i] = r.p;
    mu[i] = r.mu;
    fitAt[i] = fit;
  }
  // Out-of-sample scoring.
  let nT = 0;
  let hits = 0;
  let confN = 0;
  let confHits = 0;
  let brier = 0;
  let baseBrier = 0;
  let inCone = 0;
  let tgtN = 0;
  let tgtHits = 0;
  let oppHits = 0;
  const reached = (i: number, level: number, above: boolean) => {
    for (let k = i + 1; k <= i + H; k++) if (above ? d.high[k] >= level : d.low[k] <= level) return true;
    return false;
  };
  for (let i = s0; i + H < n; i++) {
    const f = fitAt[i];
    if (!f || !fin(p[i])) continue;
    const yv = moveH(i, H);
    if (yv === 0) continue;
    const upv = yv > 0 ? 1 : 0;
    nT++;
    const call = p[i] >= 0.5 ? 1 : 0;
    if (call === upv) hits++;
    if (p[i] >= 0.6 || p[i] <= 0.4) {
      confN++;
      if (call === upv) confHits++;
    }
    brier += (p[i] - upv) ** 2;
    baseBrier += (f.base - upv) ** 2;
    const e = yv - mu[i];
    if (e >= f.q[0][H] && e <= f.q[4][H]) inCone++;
    if (fin(liqUp[i]) && fin(liqDn[i])) {
      const up = p[i] >= 0.5;
      tgtN++;
      if (reached(i, up ? liqUp[i] : liqDn[i], up)) tgtHits++;
      if (reached(i, up ? liqDn[i] : liqUp[i], !up)) oppHits++;
    }
  }
  const L = n - 1;
  const lf = L >= 0 ? fitAt[L] : undefined;
  const cone = lf && fin(mu[L]) ? coneOf(lf, c[L], a[L], mu[L], H) : QS.map(() => new Array<number>(H + 1).fill(NaN));
  return {
    p,
    mu,
    liqUp,
    liqDn,
    fair,
    cone,
    lastFit: lf,
    lastA: L >= 0 ? a[L] : undefined,
    stats: {
      n: nT,
      hits,
      hitRate: nT ? hits / nT : NaN,
      z: nT ? (hits / nT - 0.5) * 2 * Math.sqrt(nT / H) : NaN,
      nEff: Math.floor(nT / H),
      confN,
      confHits,
      brier: nT ? brier / nT : NaN,
      baseBrier: nT ? baseBrier / nT : NaN,
      coverage80: nT ? inCone / nT : NaN,
      tgtN,
      tgtHits,
      oppHits,
      realDelta,
    },
  };
}

/**
 * Where the flow says size is pushing: the buy-side pool above when P(up) ≥ 0.5, else the sell-side pool below
 * (falls back to the cone's 75 % / 25 % level when there is no pool). Returns [target, direction ±1].
 */
function instTarget(d: Ohlcv, r: FlowCastOut): [number, number] {
  const L = d.close.length - 1;
  const up = !(r.p[L] < 0.5);
  const H = r.cone[0].length - 1;
  const pool = up ? r.liqUp[L] : r.liqDn[L];
  const fb = up ? r.cone[3][H] : r.cone[1][H];
  return [Number.isFinite(pool) ? pool : fb, up ? 1 : -1];
}

/**
 * Ghost path to the institutional target: an S-curve from the last close to the pool, arriving after the bars a
 * typical move of that size takes (from the cone's own spread), then holding there. A scenario of where the flow
 * points, not a promise — the scorecard's "pool reached" line says how often that has happened.
 */
function institutionalPath(d: Ohlcv, r: FlowCastOut, H: number): number[] {
  const L = d.close.length - 1;
  const c0 = d.close[L];
  const [tgt] = instTarget(d, r);
  const spread = Math.abs(r.cone[4][H] - r.cone[0][H]) / 2.56 || 1e-9; // ≈ 1 σ at horizon H
  const dist = Math.abs(tgt - c0);
  // A random walk covers k σ in about k² × H bars: arrival bar, clamped to the window.
  const arrive = Math.max(3, Math.min(H, Math.round(H * Math.min(1, (dist / spread) ** 2))));
  return Array.from({ length: H + 1 }, (_, h) => {
    const t = Math.min(1, h / arrive);
    const ease = t * t * (3 - 2 * t);
    return c0 + (tgt - c0) * ease;
  });
}

/**
 * Real candle shapes for the ghost projection: the past bar j whose last 20 closes (in ATR) best match the last 20
 * now; the H candles that followed j are replayed relative to c[j], their own drift removed, rescaled to today's
 * ATR and laid onto `path` with their own swings kept (faded at both ends) — real bodies, wicks and red / green
 * mix, still ending on the path's target.
 * Returns open / high / low / close per step (index 0 unused) and the matched bar's time.
 */
export function analogGhost(d: Ohlcv, path: number[], evalBars: number): { o: number[]; h: number[]; l: number[]; c: number[]; from: number } | undefined {
  const n = d.close.length;
  const H = path.length - 1;
  const M = 20;
  const L = n - 1;
  if (n < M + H + 50) return undefined;
  const a = atr(d, 14);
  const aL = a[L];
  if (!(aL > 0)) return undefined;
  const cur: number[] = [];
  for (let k = 1; k <= M; k++) cur.push((d.close[L - M + k] - d.close[L - M + k - 1]) / aL);
  let best = -1;
  let bestD = Infinity;
  for (let j = Math.max(M + 15, n - Math.max(evalBars, 500) - H); j <= L - H - 1; j++) {
    const aj = a[j];
    if (!(aj > 0)) continue;
    let dist = 0;
    for (let k = 1; k <= M && dist < bestD; k++) {
      const r = (d.close[j - M + k] - d.close[j - M + k - 1]) / aj - cur[k - 1];
      dist += r * r * (0.5 + k / M); // recent bars count more
    }
    if (dist < bestD) {
      bestD = dist;
      best = j;
    }
  }
  if (best < 0) return undefined;
  const j = best;
  const sc = aL / a[j];
  const c0 = d.close[j];
  const drift = d.close[j + H] - c0;
  const o = [NaN];
  const h = [NaN];
  const l = [NaN];
  const c = [NaN];
  for (let k = 1; k <= H; k++) {
    const base = (v: number, kk: number) => (v - c0 - (drift * kk) / H) * sc;
    // Each candle keeps its shape and the analog's own swings around the path (so ghosts alternate red / green as
    // real candles do); the swings fade in over the first bars and out over the last, so the path still ends on target.
    const cc = base(d.close[j + k], k);
    const taper = Math.min(1, (4 * k) / H, (4 * (H - k)) / H);
    const shift = path[k] + cc * taper - cc;
    // The open joins the previous ghost close, as on a real chart.
    const oo = k === 1 ? path[0] : c[k - 1];
    const cl = cc + shift;
    const hi = Math.max(base(d.high[j + k], k) + shift, oo, cl);
    const lo = Math.min(base(d.low[j + k], k) + shift, oo, cl);
    o.push(oo);
    c.push(cl);
    h.push(hi);
    l.push(lo);
  }
  return { o, h, l, c, from: d.time[j] };
}

/** Median high − low of the last 100 bars: the size of a ghost candle. */
function typicalRange(d: Ohlcv): number {
  const n = d.close.length;
  const r: number[] = [];
  for (let i = Math.max(0, n - 100); i < n; i++) r.push(d.high[i] - d.low[i]);
  r.sort((a, b) => a - b);
  return r.length ? r[Math.floor(r.length / 2)] : 0;
}

const optsOf = (q: Inputs): FlowCastOpts => ({ horizon: N(q, 'horizon'), window: N(q, 'window'), refit: N(q, 'refit'), evalBars: N(q, 'evalBars'), lambda: N(q, 'lambda') });

export const FLOWCAST: IndicatorDef = {
  id: 'flowcast12',
  name: 'FlowCast 12 — order-flow forecast of the next candles',
  short: 'FlowCast',
  category: 'Order flow',
  placement: 'overlay',
  doc:
    'Forecasts the next H candles (default 12) from order flow (CVD slope, delta divergence, absorption), institutional fair value (session VWAP, volume-profile POC), resting liquidity (unswept equal highs / lows) and stop-hunt sweeps. ' +
    'A logistic + ridge model is refit every few bars on past bars whose outcome had already closed, so every forecast is out-of-sample. The cone is the 10–90 % range of the model’s own past errors. ' +
    'The chart prints the hit rate, its z-score vs a coin flip and the real cone coverage: z ≥ 2 means a statistically significant edge on this symbol / timeframe; below 2 there is no proven edge. Not financial advice.',
  inputs: [
    int('horizon', 'Candles ahead (ghost projection)', 50, 2, 100),
    int('window', 'Training window (bars)', 2000, 200, 5000),
    int('refit', 'Refit every (bars)', 50, 1, 500),
    int('evalBars', 'Bars to forecast and score', 2500, 300, 20000),
    flt('lambda', 'Regularisation (higher = calmer, better-calibrated odds)', 300, 0, 2000, 10),
    flt('pThr', 'Signal when P(up) or P(down) ≥', 0.62, 0.5, 0.95, 0.01),
    bool('showLiq', 'Show liquidity pools', true),
    bool('ghost', 'Ghost candles on the forecast path', true),
    sel('path', 'Ghost path', 'Institutional target', ['Institutional target', 'Model median']),
  ],
  outputs: [
    { id: 'liqUp', title: 'Buy-side liquidity (stops above)', kind: 'step', color: '#ef5350', width: 1 },
    { id: 'liqDn', title: 'Sell-side liquidity (stops below)', kind: 'step', color: '#26a69a', width: 1 },
    { id: 'fair', title: 'Session VWAP (fair value)', kind: 'line', color: '#f5b301', width: 1 },
    { id: 'bull', title: 'Forecast up (P ≥ threshold)', kind: 'dots', color: '#26a69a', width: 3 },
    { id: 'bear', title: 'Forecast down (P ≥ threshold)', kind: 'dots', color: '#ef5350', width: 3 },
    { id: 'prob', title: 'P(up in H bars) %', kind: 'line', color: '#90caf9', width: 1, hidden: true },
  ],
  drawAfter: 'flowCast',
  compute(d, q) {
    const r = flowCastLive(d, optsOf(q));
    const n = d.close.length;
    const thr = N(q, 'pThr');
    const showLiq = q.showLiq === true || q.showLiq === 'true';
    const bull = NaNs(n);
    const bear = NaNs(n);
    for (let i = 1; i < n; i++) {
      const pi = r.p[i];
      const pp = r.p[i - 1];
      if (!Number.isFinite(pi)) continue;
      if (pi >= thr && !(pp >= thr)) bull[i] = d.low[i] - 0.3 * (d.high[i] - d.low[i]);
      if (1 - pi >= thr && !(1 - pp >= thr)) bear[i] = d.high[i] + 0.3 * (d.high[i] - d.low[i]);
    }
    const s = r.stats;
    const L = n - 1;
    const path = String(q.path) === 'Model median' ? r.cone[2] : institutionalPath(d, r, Math.round(N(q, 'horizon')));
    const ghostC = q.ghost === false || q.ghost === 'false' || !path.every(Number.isFinite) ? undefined : analogGhost(d, path, N(q, 'evalBars'));
    return {
      liqUp: showLiq ? r.liqUp : NaNs(n),
      liqDn: showLiq ? r.liqDn : NaNs(n),
      fair: r.fair,
      bull,
      bear,
      prob: r.p.map((x) => x * 100),
      // Read by the chart's FlowCast layer (not plotted as series).
      _cone10: r.cone[0],
      _cone25: r.cone[1],
      _cone50: r.cone[2],
      _cone75: r.cone[3],
      _cone90: r.cone[4],
      _path: path,
      ...(ghostC ? { _gO: ghostC.o, _gH: ghostC.h, _gL: ghostC.l, _gC: ghostC.c, _gFrom: [ghostC.from] } : {}),
      _tgt: [s.tgtN, s.tgtHits, s.oppHits, ...instTarget(d, r)],
      _meta: [L >= 0 ? r.p[L] : NaN, L >= 0 ? r.mu[L] : NaN, s.n, s.hits, s.z, s.confN, s.confHits, s.brier, s.baseBrier, s.coverage80, s.realDelta ? 1 : 0, Math.round(N(q, 'horizon')), s.nEff, q.ghost === false || q.ghost === 'false' ? 0 : typicalRange(d)],
    };
  },
};

/**
 * FlowCast 12 (classic): the first version's view kept as its own indicator — a 12-candle probability cone with
 * the dotted model-median path and the scorecard; no ghost candles, no institutional-target path. Same engine
 * (out-of-sample fits, overlap-corrected z, calibrated defaults) as FlowCast.
 */
export const FLOWCAST_CLASSIC: IndicatorDef = {
  ...FLOWCAST,
  id: 'flowcast12c',
  name: 'FlowCast 12 (classic) — order-flow forecast cone of the next 12 candles',
  short: 'FlowCast 12c',
  inputs: FLOWCAST.inputs
    .filter((x) => x.id !== 'ghost' && x.id !== 'path')
    .map((x) => (x.id === 'horizon' ? { ...x, label: 'Candles ahead', default: 12, max: 48 } : x)),
  compute(d, q) {
    const out = FLOWCAST.compute(d, { ...q, ghost: false, path: 'Model median' });
    for (const k of ['_path', '_tgt', '_gO', '_gH', '_gL', '_gC', '_gFrom']) delete out[k];
    return out;
  },
};

registerIndicators([FLOWCAST, FLOWCAST_CLASSIC]);
