/**
 * Indicator math used by the indicator/named-system setup detectors that is not already in
 * src/indicators/library.ts. Every function is causal: out[i] depends only on inputs[0..i].
 * Conventions follow the library: NaN = not available, Wilder smoothing (rma) for RSI/ATR/ADX.
 */
import { ema, Ohlcv, rma, rsi, sma, stoch, wma } from '../../../indicators/library';

export const isNum = (x: number): boolean => x === x && Number.isFinite(x);

const nans = (n: number): number[] => new Array<number>(n).fill(NaN);

/** Rolling maximum over `len` bars (monotonic deque, O(n)). NaN inside the window → NaN. */
export function rollMax(src: number[], len: number): number[] {
  return rollExt(src, len, true);
}

/** Rolling minimum over `len` bars (monotonic deque, O(n)). */
export function rollMin(src: number[], len: number): number[] {
  return rollExt(src, len, false);
}

function rollExt(src: number[], len: number, max: boolean): number[] {
  const n = src.length;
  const out = nans(n);
  const dq = new Int32Array(Math.max(1, n));
  let head = 0;
  let tail = 0;
  let lastBad = -1;
  for (let i = 0; i < n; i++) {
    const x = src[i];
    if (!isNum(x)) {
      lastBad = i;
      head = tail = 0;
      continue;
    }
    while (tail > head && (max ? src[dq[tail - 1]] <= x : src[dq[tail - 1]] >= x)) tail--;
    dq[tail++] = i;
    while (dq[head] <= i - len) head++;
    if (i >= len - 1 && lastBad <= i - len) out[i] = src[dq[head]];
  }
  return out;
}

/** Heikin Ashi candles. */
export function heikinAshi(d: Ohlcv): { o: number[]; h: number[]; l: number[]; c: number[] } {
  const n = d.close.length;
  const o = nans(n);
  const h = nans(n);
  const l = nans(n);
  const c = nans(n);
  for (let i = 0; i < n; i++) {
    c[i] = (d.open[i] + d.high[i] + d.low[i] + d.close[i]) / 4;
    o[i] = i === 0 ? (d.open[0] + d.close[0]) / 2 : (o[i - 1] + c[i - 1]) / 2;
    h[i] = Math.max(d.high[i], o[i], c[i]);
    l[i] = Math.min(d.low[i], o[i], c[i]);
  }
  return { o, h, l, c };
}

/** Stochastic %K (smoothed) and %D. */
export function stochKD(d: Ohlcv, kLen: number, smoothK: number, dLen: number): { k: number[]; d: number[] } {
  const k = sma(stoch(d.close, d.high, d.low, kLen), smoothK);
  return { k, d: sma(k, dLen) };
}

/** Williams %R in [−100, 0]. */
export function williamsR(d: Ohlcv, len: number): number[] {
  const hh = rollMax(d.high, len);
  const ll = rollMin(d.low, len);
  return d.close.map((c, i) => (hh[i] - ll[i] > 0 ? (-100 * (hh[i] - c)) / (hh[i] - ll[i]) : NaN));
}

/** Efficiency ratio |Δ(len)| / Σ|Δ| (Kaufman). 1 = straight line, 0 = noise. */
export function efficiencyRatio(src: number[], len: number): number[] {
  const n = src.length;
  const out = nans(n);
  let noise = 0;
  for (let i = 1; i < n; i++) {
    noise += Math.abs(src[i] - src[i - 1]);
    if (i > len) noise -= Math.abs(src[i - len] - src[i - len - 1]);
    if (i >= len) out[i] = noise > 0 ? Math.abs(src[i] - src[i - len]) / noise : 0;
  }
  return out;
}

/** Choppiness index: 100·log10(ΣTR(len) / (HH − LL)) / log10(len). >61.8 choppy, <38.2 trending. */
export function choppiness(d: Ohlcv, tr: number[], len: number): number[] {
  const n = tr.length;
  const out = nans(n);
  const hh = rollMax(d.high, len);
  const ll = rollMin(d.low, len);
  let s = 0;
  for (let i = 0; i < n; i++) {
    s += tr[i];
    if (i >= len) s -= tr[i - len];
    if (i >= len - 1 && hh[i] - ll[i] > 0) out[i] = (100 * Math.log10(s / (hh[i] - ll[i]))) / Math.log10(len);
  }
  return out;
}

/** Kaufman adaptive MA (length, fast, slow) — same definition as the library's KAMA. */
export function kama(src: number[], len: number, fast = 2, slow = 30): number[] {
  const n = src.length;
  const out = nans(n);
  const er = efficiencyRatio(src, len);
  const fsc = 2 / (fast + 1);
  const ssc = 2 / (slow + 1);
  let prev = NaN;
  for (let i = len; i < n; i++) {
    const sc = (er[i] * (fsc - ssc) + ssc) ** 2;
    const base = isNum(prev) ? prev : src[i];
    prev = base + sc * (src[i] - base);
    out[i] = prev;
  }
  return out;
}

/**
 * Schaff Trend Cycle (Doug Schaff): MACD(fast, slow) → double stochastic over `cycle` bars with
 * `factor` smoothing. Output 0–100; buy when it hooks up through 25, sell when it hooks down through 75.
 */
export function stc(src: number[], cycle = 10, fast = 23, slow = 50, factor = 0.5): number[] {
  const n = src.length;
  const ef = ema(src, fast);
  const es = ema(src, slow);
  const m = ef.map((x, i) => x - es[i]);
  const out = nans(n);
  const pf = nans(n);
  let f1 = NaN;
  let f2 = NaN;
  for (let i = 0; i < n; i++) {
    if (!isNum(m[i]) || i < cycle - 1 || !isNum(m[i - cycle + 1])) continue;
    let lo = Infinity;
    let hi = -Infinity;
    for (let k = i - cycle + 1; k <= i; k++) {
      lo = Math.min(lo, m[k]);
      hi = Math.max(hi, m[k]);
    }
    const st1 = hi - lo > 0 ? (100 * (m[i] - lo)) / (hi - lo) : isNum(f1) ? f1 : 50;
    f1 = isNum(f1) ? f1 + factor * (st1 - f1) : st1;
    pf[i] = f1;
    if (i < 2 * cycle - 2 || !isNum(pf[i - cycle + 1])) continue;
    let lo2 = Infinity;
    let hi2 = -Infinity;
    for (let k = i - cycle + 1; k <= i; k++) {
      lo2 = Math.min(lo2, pf[k]);
      hi2 = Math.max(hi2, pf[k]);
    }
    const st2 = hi2 - lo2 > 0 ? (100 * (pf[i] - lo2)) / (hi2 - lo2) : isNum(f2) ? f2 : 50;
    f2 = isNum(f2) ? f2 + factor * (st2 - f2) : st2;
    out[i] = f2;
  }
  return out;
}

/**
 * QQE (Quantitative Qualitative Estimation): RSI smoothed by EMA(sf); the "fast ATR" of the smoothed RSI
 * is double-EMA'd over 2·len−1 and scaled by `qq` to form a trailing band. trend = +1 when the smoothed RSI
 * crosses above the trailing line, −1 when it crosses below.
 */
export function qqe(src: number[], len = 14, sf = 5, qq = 4.236): { rsiMa: number[]; trail: number[]; trend: number[] } {
  const n = src.length;
  const rsiMa = ema(rsi(src, len), sf);
  const wilders = 2 * len - 1;
  const atrRsi = rsiMa.map((x, i) => (i > 0 ? Math.abs(rsiMa[i - 1] - x) : NaN));
  const dar = ema(ema(atrRsi, wilders), wilders).map((x) => x * qq);
  const trail = nans(n);
  const trend = nans(n);
  let longB = NaN;
  let shortB = NaN;
  let tr = 0;
  for (let i = 1; i < n; i++) {
    const r = rsiMa[i];
    const r1 = rsiMa[i - 1];
    if (!isNum(r) || !isNum(r1) || !isNum(dar[i])) continue;
    const nl = r - dar[i];
    const ns = r + dar[i];
    const pl = longB;
    const ps = shortB;
    longB = isNum(pl) && r1 > pl && r > pl ? Math.max(pl, nl) : nl;
    shortB = isNum(ps) && r1 < ps && r < ps ? Math.min(ps, ns) : ns;
    if (isNum(ps) && r > ps && r1 <= ps) tr = 1;
    else if (isNum(pl) && r < pl && r1 >= pl) tr = -1;
    else if (tr === 0) tr = r >= 50 ? 1 : -1;
    trend[i] = tr;
    trail[i] = tr === 1 ? longB : shortB;
  }
  return { rsiMa, trail, trend };
}

/**
 * Chandelier exit lines with ratchet (as TradingView's "Chandelier Exit" by everget):
 * longStop = HH(len) − mult·ATR, shortStop = LL(len) + mult·ATR; dir flips when close crosses the opposite line.
 */
export function chandelier(d: Ohlcv, atrArr: number[], len: number, mult: number): { longStop: number[]; shortStop: number[]; dir: number[] } {
  const n = d.close.length;
  const hh = rollMax(d.close, len);
  const ll = rollMin(d.close, len);
  const longStop = nans(n);
  const shortStop = nans(n);
  const dir = nans(n);
  let lsPrev = NaN;
  let ssPrev = NaN;
  let dr = 1;
  for (let i = 0; i < n; i++) {
    if (!isNum(atrArr[i]) || !isNum(hh[i])) continue;
    let ls = hh[i] - mult * atrArr[i];
    let ss = ll[i] + mult * atrArr[i];
    const c1 = i > 0 ? d.close[i - 1] : NaN;
    if (isNum(lsPrev) && c1 > lsPrev) ls = Math.max(ls, lsPrev);
    if (isNum(ssPrev) && c1 < ssPrev) ss = Math.min(ss, ssPrev);
    if (isNum(ssPrev) && d.close[i] > ssPrev) dr = 1;
    else if (isNum(lsPrev) && d.close[i] < lsPrev) dr = -1;
    longStop[i] = ls;
    shortStop[i] = ss;
    dir[i] = dr;
    lsPrev = ls;
    ssPrev = ss;
  }
  return { longStop, shortStop, dir };
}

/** TTM Squeeze momentum: linreg(close − avg(avg(HH, LL), SMA(close)), len) — value at the last point. */
export function ttmMomentum(d: Ohlcv, len: number): number[] {
  const hh = rollMax(d.high, len);
  const ll = rollMin(d.low, len);
  const m = sma(d.close, len);
  const x = d.close.map((c, i) => c - ((hh[i] + ll[i]) / 2 + m[i]) / 2);
  return linregEnd(x, len);
}

/** End-point of a rolling least-squares line (Pine ta.linreg(src, len, 0)). */
export function linregEnd(src: number[], len: number): number[] {
  const n = src.length;
  const out = nans(n);
  const xm = (len - 1) / 2;
  let sxx = 0;
  for (let k = 0; k < len; k++) sxx += (k - xm) ** 2;
  for (let i = len - 1; i < n; i++) {
    let ym = 0;
    let good = true;
    for (let k = 0; k < len; k++) {
      const y = src[i - len + 1 + k];
      if (!isNum(y)) {
        good = false;
        break;
      }
      ym += y;
    }
    if (!good) continue;
    ym /= len;
    let sxy = 0;
    for (let k = 0; k < len; k++) sxy += (k - xm) * (src[i - len + 1 + k] - ym);
    const b = sxy / sxx;
    out[i] = ym + b * (len - 1 - xm);
  }
  return out;
}

/** Hull MA (wraps the library hma via wma for explicitness). */
export function hull(src: number[], len: number): number[] {
  const half = wma(src, Math.max(1, Math.floor(len / 2)));
  const full = wma(src, len);
  return wma(
    half.map((x, i) => 2 * x - full[i]),
    Math.max(1, Math.floor(Math.sqrt(len))),
  );
}

/** Wilder smoothed moving average (SMMA) — identical to rma. */
export const smma = (src: number[], len: number): number[] => rma(src, len);

/** Awesome oscillator: SMA(hl2, 5) − SMA(hl2, 34). */
export function awesome(d: Ohlcv, fast = 5, slow = 34): number[] {
  const hl2 = d.high.map((h, i) => (h + d.low[i]) / 2);
  const a = sma(hl2, fast);
  const b = sma(hl2, slow);
  return a.map((x, i) => x - b[i]);
}

/** On-balance volume. */
export function obv(d: Ohlcv): number[] {
  let s = 0;
  return d.close.map((c, i) => (i === 0 ? 0 : (s += Math.sign(c - d.close[i - 1]) * d.volume[i])));
}

/** Accumulation / distribution line. */
export function accDist(d: Ohlcv): number[] {
  let s = 0;
  return d.close.map((c, i) => {
    const r = d.high[i] - d.low[i];
    return (s += r === 0 ? 0 : ((c - d.low[i] - (d.high[i] - c)) / r) * d.volume[i]);
  });
}

/** Money flow index (Pine ta.mfi on hlc3). */
export function mfi(d: Ohlcv, len: number): number[] {
  const n = d.close.length;
  const out = nans(n);
  const tp = d.close.map((c, i) => (d.high[i] + d.low[i] + c) / 3);
  let up = 0;
  let dn = 0;
  const pos = new Float64Array(n);
  const neg = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    const f = tp[i] * d.volume[i];
    if (tp[i] > tp[i - 1]) pos[i] = f;
    else if (tp[i] < tp[i - 1]) neg[i] = f;
    up += pos[i];
    dn += neg[i];
    if (i > len) {
      up -= pos[i - len];
      dn -= neg[i - len];
    }
    if (i >= len) out[i] = dn <= 1e-12 ? (up <= 1e-12 ? 50 : 100) : 100 - 100 / (1 + up / dn);
  }
  return out;
}

/** Commodity channel index on hlc3. */
export function cci(d: Ohlcv, len: number): number[] {
  const n = d.close.length;
  const tp = d.close.map((c, i) => (d.high[i] + d.low[i] + c) / 3);
  const m = sma(tp, len);
  const out = nans(n);
  for (let i = len - 1; i < n; i++) {
    let md = 0;
    for (let k = i - len + 1; k <= i; k++) md += Math.abs(tp[k] - m[i]);
    md /= len;
    out[i] = md > 0 ? (tp[i] - m[i]) / (0.015 * md) : NaN;
  }
  return out;
}

/** Ehlers Fisher transform (TradingView definition) with trigger = Fisher[1]. */
export function fisherTransform(d: Ohlcv, len: number): { fish: number[]; trigger: number[] } {
  const n = d.close.length;
  const hl2 = d.high.map((h, i) => (h + d.low[i]) / 2);
  const hh = rollMax(hl2, len);
  const ll = rollMin(hl2, len);
  const fish = nans(n);
  const trigger = nans(n);
  let v = 0;
  let f = 0;
  let started = false;
  for (let i = 0; i < n; i++) {
    const r = hh[i] - ll[i];
    if (!isNum(r)) continue;
    let x = r > 0 ? 0.66 * ((hl2[i] - ll[i]) / r - 0.5) + 0.67 * v : 0.67 * v;
    x = x > 0.99 ? 0.999 : x < -0.99 ? -0.999 : x;
    v = x;
    const nf = 0.5 * Math.log((1 + x) / (1 - x)) + 0.5 * f;
    if (started) trigger[i] = f;
    f = nf;
    fish[i] = nf;
    started = true;
  }
  return { fish, trigger };
}

/** Bill Williams fractals (2 bars each side). upAt[i] = price of the latest up-fractal confirmed by bar i. */
export function fractals(d: Ohlcv, side = 2): { up: number[]; dn: number[]; upIdx: number[]; dnIdx: number[] } {
  const n = d.close.length;
  const up = nans(n);
  const dn = nans(n);
  const upIdx = nans(n);
  const dnIdx = nans(n);
  let lu = NaN;
  let ld = NaN;
  let lui = NaN;
  let ldi = NaN;
  for (let i = 0; i < n; i++) {
    const c = i - side; // candidate confirmed on bar i
    if (c >= side) {
      let isUp = true;
      let isDn = true;
      for (let k = 1; k <= side; k++) {
        if (!(d.high[c] > d.high[c - k] && d.high[c] > d.high[c + k])) isUp = false;
        if (!(d.low[c] < d.low[c - k] && d.low[c] < d.low[c + k])) isDn = false;
      }
      if (isUp) {
        lu = d.high[c];
        lui = c;
      }
      if (isDn) {
        ld = d.low[c];
        ldi = c;
      }
    }
    up[i] = lu;
    dn[i] = ld;
    upIdx[i] = lui;
    dnIdx[i] = ldi;
  }
  return { up, dn, upIdx, dnIdx };
}

/**
 * Latest two confirmed pivots (left/right strength) as of each bar: p1 = most recent pivot index, p2 = the
 * one before. A pivot at k is only visible from bar k + right (no repainting / look-ahead).
 */
export function pivotTrack(src: number[], left: number, right: number, high: boolean): { p1: Int32Array; p2: Int32Array } {
  const n = src.length;
  const p1 = new Int32Array(n).fill(-1);
  const p2 = new Int32Array(n).fill(-1);
  let a = -1;
  let b = -1;
  for (let i = 0; i < n; i++) {
    const k = i - right;
    if (k - left >= 0) {
      let ok = true;
      const x = src[k];
      for (let j = k - left; j < k && ok; j++) if (high ? src[j] >= x : src[j] <= x) ok = false;
      for (let j = k + 1; j <= i && ok; j++) if (high ? src[j] > x : src[j] < x) ok = false;
      if (ok) {
        b = a;
        a = k;
      }
    }
    p1[i] = a;
    p2[i] = b;
  }
  return { p1, p2 };
}

/** Woodie pivot levels from the previous period's H/L/C. */
export function woodieLevels(H: number, L: number, C: number): { P: number; R1: number; R2: number; S1: number; S2: number } {
  const P = (H + L + 2 * C) / 4;
  return { P, R1: 2 * P - L, S1: 2 * P - H, R2: P + (H - L), S2: P - (H - L) };
}
