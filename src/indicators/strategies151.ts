/**
 * 151 Trading Strategies — Kakushadze & Serur (SSRN 3247865). The book gives formulas, not back-tests or performance
 * figures; these are faithful single-symbol versions of its technical-analysis rules (§3.11–3.19 style) plus a
 * cross-sectional factor scan built from its stock factors (§3.1–3.10). Positions are decided on a bar's close and
 * held from the next bar; results are gross (no costs, no slippage).
 *  - ma1     price vs SMA(T): long above, short below.
 *  - ma2     SMA(T′) vs SMA(T) crossover, optional stop-loss (book: two moving averages).
 *  - ma3     SMA(T1) > SMA(T2) > SMA(T3) long, reverse order short, otherwise flat.
 *  - pivot   previous-day pivot C = (H+L+C)/3, R = 2C − L, S = 2C − H: long above C (exit at R), short below (exit at S).
 *  - channel Donchian channel of the previous T bars: fade the bands (book) or trade the breakout.
 *  - ibs     internal bar strength (C − L)/(H − L): long < low, short > high, held one bar.
 *  - knn     k-nearest neighbours on recent-return features; trade the sign of the neighbours' mean forward return.
 *  - hp      Hodrick–Prescott trend (causal: refit on a trailing window, last point kept) then a two-MA crossover on it.
 */

export interface S151Bars {
  time: number[];
  open: number[];
  high: number[];
  low: number[];
  close: number[];
  volume?: number[];
}

export type S151Rule = 'ma1' | 'ma2' | 'ma3' | 'pivot' | 'channel' | 'ibs' | 'knn' | 'hp';
export const S151_RULES: Array<{ id: S151Rule; name: string }> = [
  { id: 'ma1', name: 'Single moving average' },
  { id: 'ma2', name: 'Two moving averages' },
  { id: 'ma3', name: 'Three moving averages' },
  { id: 'pivot', name: 'Pivot support & resistance' },
  { id: 'channel', name: 'Donchian channel' },
  { id: 'ibs', name: 'Internal bar strength' },
  { id: 'knn', name: 'k-nearest neighbours' },
  { id: 'hp', name: 'Hodrick–Prescott filter' },
];

export interface S151Params {
  ma1: number;
  fast: number;
  slow: number;
  stopPct: number;
  t1: number;
  t2: number;
  t3: number;
  chanLen: number;
  chanMode: 'fade' | 'breakout';
  ibsLo: number;
  ibsHi: number;
  knnHold: number;
  knnF1: number;
  knnF2: number;
  knnF3: number;
  knnTrain: number;
  knnZ: number;
  hpLambda: number;
  hpWin: number;
}
export const S151_DEFAULTS: S151Params = {
  ma1: 50, fast: 10, slow: 30, stopPct: 2, t1: 3, t2: 10, t3: 21, chanLen: 20, chanMode: 'fade', ibsLo: 0.2, ibsHi: 0.8,
  knnHold: 5, knnF1: 10, knnF2: 10, knnF3: 50, knnTrain: 500, knnZ: 0.5, hpLambda: 1600, hpWin: 200,
};

export interface S151Line {
  id: string;
  title: string;
  color: string;
  values: number[];
}
export interface S151Trade {
  side: 1 | -1;
  entry: number;
  exit: number;
  entryPrice: number;
  exitPrice: number;
  /** % return (gross). */
  ret: number;
  open: boolean;
}
export interface S151Result {
  pos: number[];
  lines: S151Line[];
  trades: S151Trade[];
  stats: { trades: number; winRate: number; avg: number; total: number; maxDD: number; exposure: number };
}

export function sma(x: number[], len: number): number[] {
  const out = new Array<number>(x.length).fill(NaN);
  let s = 0;
  for (let i = 0; i < x.length; i++) {
    s += x[i];
    if (i >= len) s -= x[i - len];
    if (i >= len - 1) out[i] = s / len;
  }
  return out;
}

/** HP trend of y (symmetric pentadiagonal (I + λDᵀD) solved by banded Cholesky). */
export function hpFilter(y: number[], lambda: number): number[] {
  const n = y.length;
  if (n < 3) return [...y];
  const a0 = new Array<number>(n), a1 = new Array<number>(n - 1), a2 = new Array<number>(n - 2);
  for (let i = 0; i < n; i++) {
    const c = i === 0 || i === n - 1 ? 1 : i === 1 || i === n - 2 ? 5 : 6;
    a0[i] = 1 + lambda * c;
  }
  for (let i = 0; i < n - 1; i++) a1[i] = lambda * (i === 0 || i === n - 2 ? -2 : -4);
  for (let i = 0; i < n - 2; i++) a2[i] = lambda;
  // L: diag d, sub1 e, sub2 f.
  const d = new Array<number>(n).fill(0), e = new Array<number>(n).fill(0), f = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    f[i] = i >= 2 ? a2[i - 2] / d[i - 2] : 0;
    e[i] = i >= 1 ? (a1[i - 1] - (i >= 2 ? f[i] * e[i - 1] : 0)) / d[i - 1] : 0;
    d[i] = Math.sqrt(Math.max(1e-300, a0[i] - e[i] * e[i] - f[i] * f[i]));
  }
  const z = new Array<number>(n);
  for (let i = 0; i < n; i++) z[i] = (y[i] - (i >= 1 ? e[i] * z[i - 1] : 0) - (i >= 2 ? f[i] * z[i - 2] : 0)) / d[i];
  const x = new Array<number>(n);
  for (let i = n - 1; i >= 0; i--) x[i] = (z[i] - (i + 1 < n ? e[i + 1] * x[i + 1] : 0) - (i + 2 < n ? f[i + 2] * x[i + 2] : 0)) / d[i];
  return x;
}

const dayKey = (t: number) => Math.floor(t / 86_400_000);

function tradesOf(pos: number[], c: number[]): { trades: S151Trade[]; stats: S151Result['stats'] } {
  const trades: S151Trade[] = [];
  let cur: S151Trade | undefined;
  let eq = 1, peak = 1, maxDD = 0, inMkt = 0;
  for (let i = 0; i < pos.length; i++) {
    if (i > 0 && pos[i - 1] !== 0 && c[i - 1] > 0) {
      eq *= 1 + pos[i - 1] * (c[i] / c[i - 1] - 1);
      inMkt++;
    }
    peak = Math.max(peak, eq);
    maxDD = Math.max(maxDD, 1 - eq / peak);
    const p = pos[i];
    if (cur && p !== cur.side) {
      cur.exit = i;
      cur.exitPrice = c[i];
      cur.ret = cur.side * (c[i] / cur.entryPrice - 1) * 100;
      cur.open = false;
      trades.push(cur);
      cur = undefined;
    }
    if (!cur && (p === 1 || p === -1)) cur = { side: p, entry: i, exit: i, entryPrice: c[i], exitPrice: c[i], ret: 0, open: true };
  }
  if (cur) {
    const i = c.length - 1;
    cur.exit = i;
    cur.exitPrice = c[i];
    cur.ret = cur.side * (c[i] / cur.entryPrice - 1) * 100;
    trades.push(cur);
  }
  const closed = trades.filter((t) => !t.open);
  const wins = closed.filter((t) => t.ret > 0).length;
  return {
    trades,
    stats: {
      trades: closed.length,
      winRate: closed.length ? (100 * wins) / closed.length : NaN,
      avg: closed.length ? closed.reduce((s, t) => s + t.ret, 0) / closed.length : NaN,
      total: (eq - 1) * 100,
      maxDD: maxDD * 100,
      exposure: pos.length > 1 ? (100 * inMkt) / (pos.length - 1) : 0,
    },
  };
}

export function run151(rule: S151Rule, d: S151Bars, params: Partial<S151Params> = {}): S151Result {
  const P: S151Params = { ...S151_DEFAULTS, ...params };
  const { high: H, low: L, close: C } = d;
  const n = C.length;
  const pos = new Array<number>(n).fill(0);
  const lines: S151Line[] = [];
  const ok = (x: number) => Number.isFinite(x);
  if (rule === 'ma1') {
    const m = sma(C, P.ma1);
    for (let i = 0; i < n; i++) pos[i] = ok(m[i]) ? (C[i] > m[i] ? 1 : C[i] < m[i] ? -1 : i ? pos[i - 1] : 0) : 0;
    lines.push({ id: 'ma', title: `SMA ${P.ma1}`, color: '#f2a93b', values: m });
  } else if (rule === 'ma2' || rule === 'hp') {
    let src = C;
    if (rule === 'hp') {
      src = C.map(() => NaN);
      const w = Math.max(20, P.hpWin);
      for (let i = w - 1; i < n; i++) {
        const tr = hpFilter(C.slice(i - w + 1, i + 1), P.hpLambda);
        src[i] = tr[tr.length - 1];
      }
      lines.push({ id: 'hp', title: `HP trend λ ${P.hpLambda}`, color: '#b388ff', values: src });
    }
    const f = sma(src, P.fast), s = sma(src, P.slow);
    // Stop-loss: once hit, flat until the averages cross again.
    let entry = NaN, want = 0, out = false;
    for (let i = 0; i < n; i++) {
      if (!ok(f[i]) || !ok(s[i])) continue;
      const w = f[i] > s[i] ? 1 : f[i] < s[i] ? -1 : want;
      if (w !== want) out = false;
      want = w;
      const prev = i ? pos[i - 1] : 0;
      let p = out ? 0 : want;
      if (!out && P.stopPct > 0 && prev !== 0 && prev === want && ok(entry) && prev * (C[i] / entry - 1) * 100 <= -P.stopPct) {
        p = 0;
        out = true;
      }
      if (p !== 0 && p !== prev) entry = C[i];
      pos[i] = p;
    }
    lines.push({ id: 'fast', title: `SMA ${P.fast}`, color: '#4fc3f7', values: f }, { id: 'slow', title: `SMA ${P.slow}`, color: '#f2a93b', values: s });
  } else if (rule === 'ma3') {
    const a = sma(C, P.t1), b = sma(C, P.t2), c = sma(C, P.t3);
    for (let i = 0; i < n; i++) if (ok(c[i])) pos[i] = a[i] > b[i] && b[i] > c[i] ? 1 : a[i] < b[i] && b[i] < c[i] ? -1 : 0;
    lines.push({ id: 'a', title: `SMA ${P.t1}`, color: '#4fc3f7', values: a }, { id: 'b', title: `SMA ${P.t2}`, color: '#f2a93b', values: b }, { id: 'c', title: `SMA ${P.t3}`, color: '#ef5350', values: c });
  } else if (rule === 'pivot') {
    const pc = C.map(() => NaN), pr = C.map(() => NaN), psu = C.map(() => NaN);
    let dH = -Infinity, dL = Infinity, dC = NaN, curDay = NaN;
    let piv = NaN, R = NaN, S = NaN;
    for (let i = 0; i < n; i++) {
      const k = dayKey(d.time[i]);
      if (k !== curDay) {
        if (ok(dC)) {
          piv = (dH + dL + dC) / 3;
          R = 2 * piv - dL;
          S = 2 * piv - dH;
        }
        curDay = k;
        dH = -Infinity;
        dL = Infinity;
      }
      dH = Math.max(dH, H[i]);
      dL = Math.min(dL, L[i]);
      dC = C[i];
      pc[i] = piv;
      pr[i] = R;
      psu[i] = S;
      if (!ok(piv)) continue;
      const prev = i ? pos[i - 1] : 0;
      let p = prev;
      if (prev === 1 && C[i] >= R) p = 0;
      else if (prev === -1 && C[i] <= S) p = 0;
      else if (prev === 0 || (prev === 1 && C[i] < piv) || (prev === -1 && C[i] > piv)) p = C[i] > piv && C[i] < R ? 1 : C[i] < piv && C[i] > S ? -1 : 0;
      pos[i] = p;
    }
    lines.push({ id: 'pc', title: 'Pivot C', color: '#f2a93b', values: pc }, { id: 'pr', title: 'Resistance R', color: '#ef5350', values: pr }, { id: 'ps', title: 'Support S', color: '#26a69a', values: psu });
  } else if (rule === 'channel') {
    const up = C.map(() => NaN), dn = C.map(() => NaN);
    for (let i = P.chanLen; i < n; i++) {
      let hi = -Infinity, lo = Infinity;
      for (let j = i - P.chanLen; j < i; j++) {
        hi = Math.max(hi, H[j]);
        lo = Math.min(lo, L[j]);
      }
      up[i] = hi;
      dn[i] = lo;
      const prev = pos[i - 1];
      const mid = (hi + lo) / 2;
      let p = prev;
      if (P.chanMode === 'fade') {
        if (L[i] <= lo) p = 1;
        else if (H[i] >= hi) p = -1;
        else if ((prev === 1 && C[i] >= mid) || (prev === -1 && C[i] <= mid)) p = 0;
      } else {
        if (C[i] > hi) p = 1;
        else if (C[i] < lo) p = -1;
        else if ((prev === 1 && C[i] < mid) || (prev === -1 && C[i] > mid)) p = 0;
      }
      pos[i] = p;
    }
    lines.push({ id: 'up', title: `Upper ${P.chanLen}`, color: '#ef5350', values: up }, { id: 'dn', title: `Lower ${P.chanLen}`, color: '#26a69a', values: dn });
  } else if (rule === 'ibs') {
    for (let i = 0; i < n; i++) {
      const r = H[i] - L[i];
      if (!(r > 0)) continue;
      const ibs = (C[i] - L[i]) / r;
      pos[i] = ibs < P.ibsLo ? 1 : ibs > P.ibsHi ? -1 : 0;
    }
  } else if (rule === 'knn') {
    const T = Math.max(1, P.knnHold);
    const lr = (i: number, k: number) => (i - k >= 0 && C[i - k] > 0 ? Math.log(C[i] / C[i - k]) : NaN);
    const f1 = C.map((_, i) => lr(i, P.knnF1));
    const vol = C.map((_, i) => {
      if (i < P.knnF2) return NaN;
      let s = 0;
      for (let j = i - P.knnF2 + 1; j <= i; j++) s += lr(j, 1) ** 2;
      return Math.sqrt(s / P.knnF2);
    });
    const m3 = sma(C, P.knnF3);
    const f3 = C.map((c, i) => (ok(m3[i]) ? Math.log(c / m3[i]) : NaN));
    const fwd = C.map((_, i) => (i + T < n ? Math.log(C[i + T] / C[i]) : NaN));
    const k = Math.max(1, Math.round(Math.sqrt(P.knnTrain)));
    const pred = C.map(() => NaN);
    for (let i = 0; i < n; i++) {
      if (!ok(f1[i]) || !ok(vol[i]) || !ok(f3[i])) continue;
      // Training: samples whose forward window ended by i.
      const lo = Math.max(0, i - T - P.knnTrain + 1), hi = i - T;
      const idx: number[] = [];
      for (let s = lo; s <= hi; s++) if (ok(f1[s]) && ok(vol[s]) && ok(f3[s]) && ok(fwd[s])) idx.push(s);
      if (idx.length < Math.max(30, k)) continue;
      // z-score features within the training set.
      const feats = [f1, vol, f3];
      const mu = feats.map((f) => idx.reduce((a, s) => a + f[s], 0) / idx.length);
      const sd = feats.map((f, q) => Math.sqrt(idx.reduce((a, s) => a + (f[s] - mu[q]) ** 2, 0) / idx.length) || 1);
      const dist = idx.map((s) => ({ s, d: feats.reduce((a, f, q) => a + ((f[s] - f[i]) / sd[q]) ** 2, 0) }));
      dist.sort((a, b) => a.d - b.d);
      const nb = dist.slice(0, k);
      const mf = nb.reduce((a, x) => a + fwd[x.s], 0) / nb.length;
      const fsd = Math.sqrt(idx.reduce((a, s) => a + fwd[s] ** 2, 0) / idx.length);
      pred[i] = mf;
      pos[i] = mf > P.knnZ * fsd ? 1 : mf < -P.knnZ * fsd ? -1 : 0;
    }
    // Hold each decision T bars (rebalance every T bars).
    let last = -Infinity;
    for (let i = 0; i < n; i++) {
      if (i - last < T && i > 0) pos[i] = pos[i - 1];
      else if (ok(pred[i])) last = i;
    }
  }
  const { trades, stats } = tradesOf(pos, C);
  return { pos, lines, trades, stats };
}

// ─── Cross-sectional factor scan ───

export interface FactorSeries {
  symbol: string;
  bars: S151Bars;
}
export interface FactorParams {
  momLen: number;
  skip: number;
  volLen: number;
  maLen: number;
  mrLen: number;
}
export const FACTOR_DEFAULTS: FactorParams = { momLen: 252, skip: 21, volLen: 126, maLen: 200, mrLen: 5 };

export interface FactorRow {
  symbol: string;
  price: number;
  /** % values. */
  mom: number;
  riskAdjMom: number;
  vol: number;
  ibs: number;
  gap: number;
  maDist: number;
  volChg: number;
  clusterMR: number;
  /** Composite of demeaned ranks (−1 … +1, higher = more attractive long) and its decile 1 … 10. */
  score: number;
  decile: number;
}

export const FACTOR_NOTES: Record<string, string> = {
  mom: 'Momentum: return from t − momLen to t − skip (the book’s 12-1 month momentum).',
  riskAdjMom: 'Risk-adjusted momentum: momentum ÷ volatility of returns over the same window.',
  vol: 'Low volatility: σ of returns over volLen bars (lower ranks higher).',
  ibs: 'Internal bar strength (C − L)/(H − L) of the last bar (low IBS ranks higher: mean reversion).',
  gap: 'Overnight gap −ln(O/C₋₁) of the last bar (gap reversal).',
  maDist: 'Distance from SMA(maLen), % (trend).',
  volChg: 'Volume change ln(mean 5 / mean 20) (shown, not scored).',
  clusterMR: 'Mean reversion: −(mrLen-bar return − universe mean of the same).',
};

export function factors151(series: readonly FactorSeries[], params: Partial<FactorParams> = {}): FactorRow[] {
  const P: FactorParams = { ...FACTOR_DEFAULTS, ...params };
  const raw = series.map(({ symbol, bars: b }) => {
    const C = b.close, n = C.length, i = n - 1;
    const r = (k: number) => (i - k >= 0 && C[i - k] > 0 ? C[i] / C[i - k] - 1 : NaN);
    const momEnd = i - P.skip, momStart = i - P.momLen;
    const mom = momStart >= 0 && C[momStart] > 0 ? C[momEnd] / C[momStart] - 1 : NaN;
    const rets = (from: number, to: number) => {
      const out: number[] = [];
      for (let j = Math.max(1, from); j <= to; j++) if (C[j - 1] > 0) out.push(Math.log(C[j] / C[j - 1]));
      return out;
    };
    const sd = (a: number[]) => {
      if (a.length < 2) return NaN;
      const m = a.reduce((s, x) => s + x, 0) / a.length;
      return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1));
    };
    const momVol = momStart >= 0 ? sd(rets(momStart + 1, momEnd)) * Math.sqrt(Math.max(1, momEnd - momStart)) : NaN;
    const vol = i - P.volLen >= 0 ? sd(rets(i - P.volLen + 1, i)) : NaN;
    const rng = b.high[i] - b.low[i];
    const ibs = rng > 0 ? (C[i] - b.low[i]) / rng : NaN;
    const gap = i >= 1 && C[i - 1] > 0 && b.open[i] > 0 ? -Math.log(b.open[i] / C[i - 1]) : NaN;
    const ma = n >= P.maLen ? C.slice(n - P.maLen).reduce((s, x) => s + x, 0) / P.maLen : NaN;
    const V = b.volume ?? [];
    const vm = (k: number) => (V.length >= k ? V.slice(V.length - k).reduce((s, x) => s + x, 0) / k : NaN);
    const v5 = vm(5), v20 = vm(20);
    return {
      symbol,
      price: C[i],
      mom: mom * 100,
      riskAdjMom: momVol > 0 ? mom / momVol : NaN,
      vol: vol * 100,
      ibs,
      gap: gap * 100,
      maDist: ma > 0 ? (C[i] / ma - 1) * 100 : NaN,
      volChg: v5 > 0 && v20 > 0 ? Math.log(v5 / v20) : NaN,
      mr: r(P.mrLen),
    };
  });
  const mrVals = raw.map((x) => x.mr).filter(Number.isFinite);
  const mrMean = mrVals.length ? mrVals.reduce((s, x) => s + x, 0) / mrVals.length : NaN;
  const rows = raw.map((x) => ({ ...x, clusterMR: -(x.mr - mrMean) * 100 }));
  // Demeaned rank in [−1, 1] per factor; direction: higher = better long.
  const scored: Array<[keyof FactorRow, 1 | -1]> = [['mom', 1], ['riskAdjMom', 1], ['vol', -1], ['ibs', -1], ['gap', 1], ['maDist', 1], ['clusterMR', 1]];
  const total = rows.map(() => ({ s: 0, k: 0 }));
  for (const [key, dir] of scored) {
    const vals = rows.map((r, i) => ({ i, v: dir * (r[key as keyof typeof r] as number) })).filter((x) => Number.isFinite(x.v));
    if (vals.length < 2) continue;
    vals.sort((a, b) => a.v - b.v);
    vals.forEach((x, rank) => {
      total[x.i].s += (2 * rank) / (vals.length - 1) - 1;
      total[x.i].k++;
    });
  }
  const out: FactorRow[] = rows.map((r, i) => ({
    symbol: r.symbol, price: r.price, mom: r.mom, riskAdjMom: r.riskAdjMom, vol: r.vol, ibs: r.ibs, gap: r.gap, maDist: r.maDist,
    volChg: r.volChg, clusterMR: r.clusterMR, score: total[i].k ? total[i].s / total[i].k : NaN, decile: 0,
  }));
  const ok = out.filter((r) => Number.isFinite(r.score)).sort((a, b) => a.score - b.score);
  ok.forEach((r, rank) => (r.decile = Math.min(10, 1 + Math.floor((rank / ok.length) * 10))));
  return out.sort((a, b) => (b.score || -9) - (a.score || -9));
}
