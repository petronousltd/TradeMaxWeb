/**
 * Global FX volatility — Menkhoff, Sarno, Schmeling & Schrimpf, "Carry Trades and Global Foreign Exchange Volatility"
 * (Journal of Finance 67(2), 2012). Cross-sectional, from closes of many currency pairs:
 *  - σ^FX (Eq. 4): for each period (a month of daily bars, or N bars), the mean over its days of the cross-sectional
 *    mean |daily log return|.
 *  - VOL = Δσ: the innovation of an AR(1) on σ (Eq. 13). The paper fits it on the full sample (look-ahead); here it is
 *    fit on an expanding window of past periods only [default], or first differences (the paper: "basically the same").
 *  - Regime: the quartile of today's Δσ in its own past (Fig. 2: carry earned ≈ +12–15 % p.a. in quartiles 1–3 and
 *    ≈ −9 % p.a. in the top quartile — measured in the same month, not a forecast).
 *  - Volatility betas (Sec. III.D, Table IV): each currency's rolling 36-period regression of its excess return on Δσ;
 *    quintiles by beta. The paper's sort (long the lowest-beta quintile, short the highest, every 6 months) earned
 *    ≈ 4.1 % p.a. (t = 1.91) — statistically marginal. Spot returns stand in for excess returns [proxy: no forwards].
 *  Currencies are measured against the USD: XXXUSD → long XXX = +return; USDXXX → long XXX = −return; crosses only
 *  feed σ^FX. Nothing is traded.
 */

export interface GfvSeries {
  symbol: string;
  /** Bar open times and closes (ascending). */
  t: number[];
  c: number[];
}

export interface GfvParams {
  /** 'month' = calendar months (daily bars, as the paper); 'bars' = blocks of `win` bars. */
  group: 'month' | 'bars';
  win: number;
  /** Innovation: expanding AR(1) (min `arMin` periods, else first difference) or plain first differences. */
  mode: 'ar1' | 'diff';
  arMin: number;
  /** Beta window and the beta-sort rebalance, in periods. */
  betaWin: number;
  rebal: number;
  /** Minimum currencies with a return on a day for the day to count. */
  minAssets: number;
}
export const GFV_DEFAULTS: GfvParams = { group: 'month', win: 21, mode: 'ar1', arMin: 24, betaWin: 36, rebal: 6, minAssets: 3 };

export interface GfvPeriod {
  /** Period end time (last bar open). */
  t: number;
  sigma: number;
  dSigma: number;
  /** Quartile 1 (calm) … 4 (volatility shock) of Δσ against its own past (0 = not enough history). */
  quartile: number;
  assets: number;
}
export interface GfvBeta {
  symbol: string;
  /** The currency held (EUR for EURUSD and USDEUR alike). */
  ccy: string;
  beta: number;
  tstat: number;
  n: number;
  /** 1 = lowest beta (the paper's long side) … 5 = highest (short side). */
  quintile: number;
  /** Mean period return, % (spot, as the long-XXX side). */
  meanRet: number;
}
export interface GfvResult {
  periods: GfvPeriod[];
  betas: GfvBeta[];
  /** Beta-sort back-test: long Q1 / short Q5 per period (fractions), its mean, annualised mean and t-stat. */
  sort: { ret: number[]; t: number[]; mean: number; annual: number; tstat: number; periodsPerYear: number };
}

/** The currency held and the sign of its return vs USD (undefined for a cross / unknown symbol). */
export function gfvLeg(symbol: string): { ccy: string; sign: 1 | -1 } | undefined {
  const s = symbol.toUpperCase().replace(/^[A-Z]+:/, '').replace(/^FRX/, '').replace(/[^A-Z]/g, '');
  if (s.length !== 6) return undefined;
  if (s.endsWith('USD')) return { ccy: s.slice(0, 3), sign: 1 };
  if (s.startsWith('USD')) return { ccy: s.slice(3), sign: -1 };
  return undefined;
}

const mean = (a: number[]) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);

/** OLS y = a + b x → { a, b, se(b) }. */
export function ols(x: number[], y: number[]): { a: number; b: number; se: number } {
  const n = x.length;
  const mx = mean(x), my = mean(y);
  let sxx = 0, sxy = 0;
  for (let i = 0; i < n; i++) {
    sxx += (x[i] - mx) ** 2;
    sxy += (x[i] - mx) * (y[i] - my);
  }
  const b = sxx > 0 ? sxy / sxx : 0;
  const a = my - b * mx;
  let sse = 0;
  for (let i = 0; i < n; i++) sse += (y[i] - a - b * x[i]) ** 2;
  const se = n > 2 && sxx > 0 ? Math.sqrt(sse / (n - 2) / sxx) : NaN;
  return { a, b, se };
}

export function globalFxVol(series: readonly GfvSeries[], params: Partial<GfvParams> = {}): GfvResult {
  const P: GfvParams = { ...GFV_DEFAULTS, ...params };
  // Every bar time across the universe.
  const times = [...new Set(series.flatMap((s) => s.t))].sort((a, b) => a - b);
  const idx = new Map(times.map((t, i) => [t, i]));
  // Per symbol: |log return| and close by global time index.
  const absR = series.map((s) => {
    const m = new Map<number, number>();
    for (let k = 1; k < s.t.length; k++) if (s.c[k] > 0 && s.c[k - 1] > 0) m.set(idx.get(s.t[k])!, Math.abs(Math.log(s.c[k] / s.c[k - 1])));
    return m;
  });
  const closeAt = series.map((s) => new Map(s.t.map((t, k) => [idx.get(t)!, s.c[k]])));
  // Periods.
  const key = (t: number, i: number) => (P.group === 'month' ? new Date(t).getUTCFullYear() * 12 + new Date(t).getUTCMonth() : Math.floor(i / Math.max(1, P.win)));
  const groups: Array<{ k: number; from: number; to: number }> = [];
  times.forEach((t, i) => {
    const k = key(t, i);
    const g = groups[groups.length - 1];
    if (g && g.k === k) g.to = i;
    else groups.push({ k, from: i, to: i });
  });
  // σ per period.
  const sig: number[] = [];
  const nA: number[] = [];
  for (const g of groups) {
    const days: number[] = [];
    let mx = 0;
    for (let i = g.from; i <= g.to; i++) {
      const xs = absR.map((m) => m.get(i)).filter((v): v is number => v !== undefined && Number.isFinite(v));
      if (xs.length >= P.minAssets) {
        days.push(mean(xs));
        mx = Math.max(mx, xs.length);
      }
    }
    sig.push(days.length ? mean(days) : NaN);
    nA.push(mx);
  }
  // Δσ: expanding AR(1) innovation (past periods only) or first differences.
  const d: number[] = sig.map(() => NaN);
  for (let k = 1; k < sig.length; k++) {
    if (!Number.isFinite(sig[k]) || !Number.isFinite(sig[k - 1])) continue;
    if (P.mode === 'ar1' && k >= P.arMin) {
      const xs: number[] = [], ys: number[] = [];
      for (let j = 1; j < k; j++) if (Number.isFinite(sig[j]) && Number.isFinite(sig[j - 1])) {
        xs.push(sig[j - 1]);
        ys.push(sig[j]);
      }
      const f = ols(xs, ys);
      d[k] = sig[k] - f.a - f.b * sig[k - 1];
    } else d[k] = sig[k] - sig[k - 1];
  }
  // Quartile of Δσ against its own past.
  const periods: GfvPeriod[] = groups.map((g, k) => {
    let q = 0;
    const past = d.slice(0, k).filter(Number.isFinite);
    if (Number.isFinite(d[k]) && past.length >= 8) {
      const below = past.filter((x) => x <= d[k]).length / past.length;
      q = below < 0.25 ? 1 : below < 0.5 ? 2 : below < 0.75 ? 3 : 4;
    }
    return { t: times[g.to], sigma: sig[k], dSigma: d[k], quartile: q, assets: nA[k] };
  });
  // Period returns per currency (long XXX vs USD).
  const legs = series.map((s) => gfvLeg(s.symbol));
  const rets = series.map((_, si) =>
    groups.map((g, k) => {
      const leg = legs[si];
      if (!leg || k === 0) return NaN;
      const a = closeAt[si].get(groups[k - 1].to), b = closeAt[si].get(g.to);
      return a && b ? leg.sign * (b / a - 1) : NaN;
    }),
  );
  // Rolling betas over the last betaWin periods.
  const betaAt = (si: number, end: number) => {
    const xs: number[] = [], ys: number[] = [];
    for (let k = Math.max(1, end - P.betaWin + 1); k <= end; k++) if (Number.isFinite(d[k]) && Number.isFinite(rets[si][k])) {
      xs.push(d[k]);
      ys.push(rets[si][k]);
    }
    if (xs.length < Math.max(12, Math.floor(P.betaWin / 2))) return undefined;
    const f = ols(xs, ys);
    return { beta: f.b, tstat: Number.isFinite(f.se) && f.se > 0 ? f.b / f.se : 0, n: xs.length };
  };
  const last = groups.length - 1;
  const quint = (vals: Array<{ i: number; b: number }>) => {
    const s = [...vals].sort((a, b) => a.b - b.b);
    const q = new Map<number, number>();
    s.forEach((v, r) => q.set(v.i, Math.min(5, 1 + Math.floor((r / s.length) * 5))));
    return q;
  };
  const cur = series.map((_, si) => (legs[si] ? betaAt(si, last) : undefined));
  const qNow = quint(cur.map((b, i) => (b ? { i, b: b.beta } : undefined)).filter((x): x is { i: number; b: number } => !!x));
  const betas: GfvBeta[] = [];
  cur.forEach((b, si) => {
    if (!b) return;
    const rs = rets[si].filter(Number.isFinite);
    betas.push({ symbol: series[si].symbol, ccy: legs[si]!.ccy, beta: b.beta, tstat: b.tstat, n: b.n, quintile: qNow.get(si) ?? 0, meanRet: rs.length ? mean(rs) * 100 : NaN });
  });
  betas.sort((a, b) => a.beta - b.beta);
  // Beta-sort back-test: every `rebal` periods, long Q1 / short Q5 on the trailing betas, held `rebal` periods.
  const sortRet: number[] = [], sortT: number[] = [];
  for (let k = P.betaWin; k < last; k += P.rebal) {
    const bs = series.map((_, si) => (legs[si] ? betaAt(si, k) : undefined));
    const q = quint(bs.map((b, i) => (b ? { i, b: b.beta } : undefined)).filter((x): x is { i: number; b: number } => !!x));
    if (q.size < 5) continue;
    for (let h = k + 1; h <= Math.min(last, k + P.rebal); h++) {
      const lo = [...q].filter(([, v]) => v === 1).map(([i]) => rets[i][h]).filter(Number.isFinite);
      const hi = [...q].filter(([, v]) => v === 5).map(([i]) => rets[i][h]).filter(Number.isFinite);
      if (lo.length && hi.length) {
        sortRet.push(mean(lo) - mean(hi));
        sortT.push(times[groups[h].to]);
      }
    }
  }
  const m = mean(sortRet);
  const sd = sortRet.length > 1 ? Math.sqrt(sortRet.reduce((s, x) => s + (x - m) ** 2, 0) / (sortRet.length - 1)) : NaN;
  // Periods per year from the spacing of period ends.
  const span = periods.length > 1 ? (periods[periods.length - 1].t - periods[0].t) / (periods.length - 1) : 30 * 86_400_000;
  const ppy = span > 0 ? (365.25 * 86_400_000) / span : 12;
  return {
    periods,
    betas,
    sort: { ret: sortRet, t: sortT, mean: m, annual: m * ppy, tstat: sd > 0 ? (m / sd) * Math.sqrt(sortRet.length) : 0, periodsPerYear: ppy },
  };
}
