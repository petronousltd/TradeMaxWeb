/**
 * Extra models for Stat Arb* and Stat Solo* (the original Stat Arb / Stat Solo are unchanged).
 *
 * Every model is causal (each bar uses only data up to that bar) and reports its own walk-forward record in basis
 * points after costs, so it can be judged before it is trusted:
 *  - rollingRegime + autoSwitch: variance-ratio regime (revert / trend / unclear) picks fade vs breakout trades.
 *  - leadLag: bar-level cross-correlation; trades the follower after a big leader move (tested out of sample).
 *  - ouBands: entry / exit z chosen in-sample (first 70 %), scored on the unseen 30 %.
 *  - metaLabel: walk-forward logistic regression that rates each signal take / skip.
 *  - corrBreak: Fisher-z drop of short vs long correlation; what the spread did after past breaks.
 *  - copulaPairs: Gaussian-copula mispricing index (cumulative, reset on exit).
 *  - ratioExtremes: log-ratio percentile extremes, exit at the median.
 *  - bandBreakout, sessionProfile: single-asset helpers (Stat Solo*).
 */

export type Regime = 'revert' | 'trend' | 'unclear';

/** A record: count, share won, average and total (bp after costs). */
export interface Rec {
  n: number;
  hit: number;
  avg: number;
  sum: number;
}
export function rec(xs: readonly number[]): Rec {
  let s = 0;
  let w = 0;
  for (const x of xs) {
    s += x;
    if (x > 0) w++;
  }
  return { n: xs.length, hit: xs.length ? w / xs.length : 0, avg: xs.length ? s / xs.length : 0, sum: s };
}
export interface Deal {
  t: number;
  side: 1 | -1;
  bp: number;
}

const bpRet = (now: number, prev: number) => (now > 0 && prev > 0 ? 1e4 * Math.log(now / prev) : 0);

/** Bar returns in bp; returns across a session gap (> 3 × the median bar spacing) are 0, never spliced. */
export function returnsBp(c: readonly number[], t: readonly number[]): number[] {
  const n = c.length;
  const r = new Array<number>(n).fill(0);
  if (n < 3) return r;
  const dts: number[] = [];
  for (let i = 1; i < n; i++) dts.push(t[i] - t[i - 1]);
  dts.sort((a, b) => a - b);
  const med = dts[dts.length >> 1] || 1;
  for (let i = 1; i < n; i++) r[i] = t[i] - t[i - 1] > 3 * med ? 0 : bpRet(c[i], c[i - 1]);
  return r;
}

/** Index of the last time ≤ t (−1 if none). */
export function idxAt(ts: readonly number[], t: number): number {
  let lo = 0;
  let hi = ts.length - 1;
  let k = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (ts[m] <= t) {
      k = m;
      lo = m + 1;
    } else hi = m - 1;
  }
  return k;
}

// ── Regime ────────────────────────────────────────────────────────────────────

/**
 * Rolling variance ratio of a level series' changes (Lo–MacKinlay z), recomputed every `step` bars, with hysteresis:
 * z ≤ −zIn → revert (changes undo each other), z ≥ zIn → trend (changes build on each other), back to unclear inside ±zOut.
 */
export function rollingRegime(level: readonly number[], win = 300, q = 8, step = 5, zIn = 1.5, zOut = 0.5): { regime: Regime[]; z: number[] } {
  const n = level.length;
  const regime = new Array<Regime>(n).fill('unclear');
  const zs = new Array<number>(n).fill(0);
  if (n < win + 2) return { regime, z: zs };
  const d = new Array<number>(n).fill(0);
  for (let i = 1; i < n; i++) d[i] = level[i] - level[i - 1];
  let state: Regime = 'unclear';
  let z = 0;
  const se = Math.sqrt((2 * (2 * q - 1) * (q - 1)) / (3 * q * win));
  for (let i = win; i < n; i++) {
    if ((i - win) % step === 0) {
      let mu = 0;
      for (let k = i - win + 1; k <= i; k++) mu += d[k];
      mu /= win;
      let v1 = 0;
      for (let k = i - win + 1; k <= i; k++) v1 += (d[k] - mu) ** 2;
      v1 /= win - 1;
      let vq = 0;
      let m = 0;
      let run = 0;
      for (let k = i - win + 1; k <= i; k++) {
        run += d[k];
        if (k - q >= i - win + 1) run -= d[k - q];
        if (k >= i - win + q) {
          vq += (run - q * mu) ** 2;
          m++;
        }
      }
      vq = m > 1 ? vq / (m - 1) : 0;
      const vr = v1 > 0 ? vq / (q * v1) : 1;
      z = (vr - 1) / se;
      if (z <= -zIn) state = 'revert';
      else if (z >= zIn) state = 'trend';
      else if (Math.abs(z) < zOut) state = 'unclear';
    }
    regime[i] = state;
    zs[i] = z;
  }
  return { regime, z: zs };
}

export interface AutoSwitch {
  /** Fades taken only in revert regimes + breakouts only in trend regimes. */
  auto: Rec;
  fade: Rec;
  brk: Rec;
  /** Signals the switch stood aside from (wrong or unclear regime). */
  skipped: number;
}
export function autoSwitch(regimeAt: (t: number) => Regime, fades: readonly Deal[], breaks: readonly Deal[]): AutoSwitch {
  const kept: number[] = [];
  let skipped = 0;
  for (const f of fades) regimeAt(f.t) === 'revert' ? kept.push(f.bp) : skipped++;
  for (const b of breaks) regimeAt(b.t) === 'trend' ? kept.push(b.bp) : skipped++;
  return { auto: rec(kept), fade: rec(fades.map((x) => x.bp)), brk: rec(breaks.map((x) => x.bp)), skipped };
}

// ── Lead-lag ──────────────────────────────────────────────────────────────────

export interface LeadLag {
  /** Bars the leader is ahead (0 = no reliable lead). */
  lag: number;
  leader: 'a' | 'b' | 'none';
  corr: number;
  /** Same-bar correlation, for comparison. */
  corr0: number;
  /** Share of 4 training chunks where the lead has the same sign. */
  stability: number;
  /** Out-of-sample trades of the follower after a big leader move (bp after costs). */
  test: Rec;
  list: Deal[];
  /** Leader's move over the last `lag` bars vs the big-move threshold; side for the follower when big. */
  live?: { move: number; thr: number; side: 1 | -1 | 0 };
}
function corrLag(x: readonly number[], y: readonly number[], k: number, from: number, to: number): number {
  // corr(x[i], y[i − k]) over i in [from, to)
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  let n = 0;
  for (let i = Math.max(from, k); i < to; i++) {
    const a = x[i];
    const b = y[i - k];
    sx += a;
    sy += b;
    sxx += a * a;
    syy += b * b;
    sxy += a * b;
    n++;
  }
  if (n < 10) return 0;
  const cv = sxy / n - (sx / n) * (sy / n);
  const vx = sxx / n - (sx / n) ** 2;
  const vy = syy / n - (sy / n) ** 2;
  return vx > 0 && vy > 0 ? cv / Math.sqrt(vx * vy) : 0;
}
export function leadLag(a: readonly number[], b: readonly number[], t: readonly number[], maxLag = 8, costBp = 0, split = 0.6): LeadLag {
  const ra = returnsBp(a, t);
  const rb = returnsBp(b, t);
  const n = ra.length;
  const cut = Math.floor(n * split);
  const none: LeadLag = { lag: 0, leader: 'none', corr: 0, corr0: corrLag(ra, rb, 0, 1, n), stability: 0, test: rec([]), list: [] };
  if (cut < 100 || n - cut < 50) return none;
  let best = 0;
  let bestC = 0;
  for (let k = 1; k <= maxLag; k++) {
    const cb = corrLag(ra, rb, k, 1, cut); // b leads a by k
    const ca = corrLag(rb, ra, k, 1, cut); // a leads b by k
    if (Math.abs(cb) > Math.abs(bestC)) (bestC = cb), (best = k);
    if (Math.abs(ca) > Math.abs(bestC)) (bestC = ca), (best = -k);
  }
  if (!best || Math.abs(bestC) < 2 / Math.sqrt(cut)) return none;
  const k = Math.abs(best);
  const L = best > 0 ? rb : ra;
  const F = best > 0 ? ra : rb;
  let same = 0;
  for (let c = 0; c < 4; c++) {
    const f = 1 + Math.floor(((cut - 1) * c) / 4);
    const tt = 1 + Math.floor(((cut - 1) * (c + 1)) / 4);
    if (Math.sign(corrLag(F, L, k, f, tt)) === Math.sign(bestC)) same++;
  }
  const mv = (i: number) => {
    let s = 0;
    for (let j = i - k + 1; j <= i; j++) s += L[j];
    return s;
  };
  const trainMoves: number[] = [];
  for (let i = k; i < cut; i++) trainMoves.push(Math.abs(mv(i)));
  trainMoves.sort((x, y) => x - y);
  const thr = trainMoves[Math.floor(trainMoves.length * 0.8)] ?? Infinity;
  const sgn = Math.sign(bestC) as 1 | -1;
  const list: Deal[] = [];
  for (let i = Math.max(cut, k); i + k < n; i++) {
    const m = mv(i);
    if (Math.abs(m) < thr || thr <= 0) continue;
    const side = (sgn * Math.sign(m)) as 1 | -1;
    let fwd = 0;
    for (let j = i + 1; j <= i + k; j++) fwd += F[j];
    list.push({ t: t[i], side, bp: side * fwd - costBp });
    i += k; // one trade at a time
  }
  const m = mv(n - 1);
  return {
    lag: k,
    leader: best > 0 ? 'b' : 'a',
    corr: bestC,
    corr0: none.corr0,
    stability: same / 4,
    test: rec(list.map((x) => x.bp)),
    list,
    live: { move: m, thr, side: Math.abs(m) >= thr && thr > 0 ? ((sgn * Math.sign(m)) as 1 | -1) : 0 },
  };
}

// ── Calculated bands ──────────────────────────────────────────────────────────

export interface Bands {
  entry: number;
  exit: number;
  /** In-sample (where the bands were chosen) and out-of-sample (unseen) records. */
  ins: Rec;
  oos: Rec;
  list: Deal[];
  z: number;
  /** Live: side to take now under the chosen bands (0 = none). */
  side: 1 | -1 | 0;
}
/** z of `sig` (rolling mean removed when demean, else around 0) against its rolling sd, causal. */
export function rollingZ(sig: readonly number[], win: number, demean: boolean): number[] {
  const n = sig.length;
  const z = new Array<number>(n).fill(0);
  let s = 0;
  let ss = 0;
  for (let i = 0; i < n; i++) {
    s += sig[i];
    ss += sig[i] * sig[i];
    if (i >= win) {
      s -= sig[i - win];
      ss -= sig[i - win] * sig[i - win];
    }
    if (i >= win - 1) {
      const mu = demean ? s / win : 0;
      const v = demean ? ss / win - mu * mu : ss / win;
      z[i] = v > 0 ? (sig[i] - mu) / Math.sqrt(v) : 0;
    }
  }
  return z;
}
function simBands(z: readonly number[], pnl: readonly number[], t: readonly number[], from: number, to: number, E: number, X: number, cost: number, maxHold: number): Deal[] {
  const out: Deal[] = [];
  for (let i = from; i < to - 1; i++) {
    const side: 1 | -1 | 0 = z[i] >= E ? -1 : z[i] <= -E ? 1 : 0;
    if (!side) continue;
    const e = i + 1; // fill at the next bar
    let j = e;
    while (j < to - 1 && j - e < maxHold) {
      j++;
      if (side * z[j] >= -X) break; // back to the exit band
      if (Math.abs(z[j]) >= E + 2) break; // stop
    }
    const x = Math.min(j + 1, to - 1);
    out.push({ t: t[i], side, bp: side * (pnl[x] - pnl[e]) - cost });
    i = x;
  }
  return out;
}
/**
 * Entry / exit z that score best on the first `split` of the data (avg × √n, ≥ 8 trades), then the same bands on the
 * rest. `sig` is the signal level (spread or residual), `pnl` the traded level in bp (spread or log price × 1e4).
 */
export function ouBands(sig: readonly number[], pnl: readonly number[], t: readonly number[], o: { win?: number; demean?: boolean; cost?: number; split?: number; maxHold?: number } = {}): Bands {
  const win = o.win ?? 200;
  const z = rollingZ(sig, win, o.demean ?? true);
  const n = z.length;
  const cut = Math.floor(n * (o.split ?? 0.7));
  const cost = o.cost ?? 0;
  const mh = o.maxHold ?? 100;
  let best = { E: 2, X: 0, s: -Infinity };
  for (let E = 1; E <= 3.001; E += 0.25)
    for (const X of [-0.5, 0, 0.25, 0.5, 0.75, 1]) {
      if (X >= E) continue;
      const r = rec(simBands(z, pnl, t, win, cut, E, X, cost, mh).map((d) => d.bp));
      const s = r.n >= 8 ? r.avg * Math.sqrt(r.n) : -Infinity;
      if (s > best.s) best = { E, X, s };
    }
  const ins = rec(simBands(z, pnl, t, win, cut, best.E, best.X, cost, mh).map((d) => d.bp));
  const list = simBands(z, pnl, t, cut, n, best.E, best.X, cost, mh);
  const zl = z[n - 1] ?? 0;
  return { entry: best.E, exit: best.X, ins, oos: rec(list.map((d) => d.bp)), list, z: zl, side: zl >= best.E ? -1 : zl <= -best.E ? 1 : 0 };
}

// ── Meta-labelling ────────────────────────────────────────────────────────────

export interface MetaSample {
  t: number;
  x: number[];
  bp: number;
}
export interface Meta {
  /** Walk-forward: signals the model would have taken / skipped (each rated by a model trained only on earlier ones). */
  taken: Rec;
  skipped: Rec;
  all: Rec;
  /** Probability the live signal wins (model trained on every past signal). */
  p?: number;
  rated: number;
}
interface Logit {
  w: number[];
  mu: number[];
  sd: number[];
}
function fitLogit(S: readonly MetaSample[], iters = 150, lam = 1): Logit {
  const f = S[0].x.length;
  const mu = new Array<number>(f).fill(0);
  const sd = new Array<number>(f).fill(0);
  for (const s of S) s.x.forEach((v, j) => (mu[j] += v / S.length));
  for (const s of S) s.x.forEach((v, j) => (sd[j] += (v - mu[j]) ** 2 / S.length));
  for (let j = 0; j < f; j++) sd[j] = Math.sqrt(sd[j]) || 1;
  const X = S.map((s) => [1, ...s.x.map((v, j) => (v - mu[j]) / sd[j])]);
  const y = S.map((s) => (s.bp > 0 ? 1 : 0));
  const w = new Array<number>(f + 1).fill(0);
  const lr = 0.5;
  for (let it = 0; it < iters; it++) {
    const g = new Array<number>(f + 1).fill(0);
    for (let i = 0; i < X.length; i++) {
      let z = 0;
      for (let j = 0; j <= f; j++) z += w[j] * X[i][j];
      const e = 1 / (1 + Math.exp(-z)) - y[i];
      for (let j = 0; j <= f; j++) g[j] += e * X[i][j];
    }
    for (let j = 0; j <= f; j++) w[j] -= (lr * (g[j] + (j ? lam * w[j] : 0))) / X.length;
  }
  return { w, mu, sd };
}
function predict(m: Logit, x: readonly number[]): number {
  let z = m.w[0];
  x.forEach((v, j) => (z += m.w[j + 1] * ((v - m.mu[j]) / m.sd[j])));
  return 1 / (1 + Math.exp(-z));
}
/** Walk-forward meta-labelling: retrained every `every` signals on all earlier ones; take when p ≥ thr. */
export function metaLabel(samples: readonly MetaSample[], liveX?: readonly number[], o: { minTrain?: number; every?: number; thr?: number } = {}): Meta {
  const minTrain = o.minTrain ?? 30;
  const every = o.every ?? 10;
  const thr = o.thr ?? 0.5;
  const S = [...samples].sort((a, b) => a.t - b.t);
  const taken: number[] = [];
  const skipped: number[] = [];
  let m: Logit | undefined;
  for (let i = minTrain; i < S.length; i++) {
    if (!m || (i - minTrain) % every === 0) m = fitLogit(S.slice(0, i));
    (predict(m, S[i].x) >= thr ? taken : skipped).push(S[i].bp);
  }
  const all = rec(S.slice(minTrain).map((s) => s.bp));
  const p = liveX && S.length >= minTrain ? predict(fitLogit(S), liveX) : undefined;
  return { taken: rec(taken), skipped: rec(skipped), all, p, rated: taken.length + skipped.length };
}

// ── Correlation break ─────────────────────────────────────────────────────────

export interface CorrBreak {
  short: number;
  long: number;
  /** Fisher-z of short vs long correlation (≤ zThr = breaking). */
  z: number;
  breaking: boolean;
  events: number;
  /** Average |spread move| over `horizon` bars after past breaks vs after any bar (bp). */
  after: { brk: number; normal: number };
  horizon: number;
}
export function corrBreak(a: readonly number[], b: readonly number[], t: readonly number[], level: readonly number[], o: { sw?: number; lw?: number; zThr?: number; horizon?: number } = {}): CorrBreak {
  const sw = o.sw ?? 30;
  const lw = o.lw ?? 300;
  const zThr = o.zThr ?? -2;
  const h = o.horizon ?? 12;
  const ra = returnsBp(a, t);
  const rb = returnsBp(b, t);
  const n = ra.length;
  const fisher = (c: number) => 0.5 * Math.log((1 + Math.max(-0.999, Math.min(0.999, c))) / (1 - Math.max(-0.999, Math.min(0.999, c))));
  const se = Math.sqrt(1 / (sw - 3));
  let events = 0;
  let cool = 0;
  const brk: number[] = [];
  const all: number[] = [];
  let cs = 0;
  let cl = 0;
  let z = 0;
  for (let i = lw; i < n; i++) {
    cs = corrLag(ra, rb, 0, i - sw + 1, i + 1);
    cl = corrLag(ra, rb, 0, i - lw + 1, i + 1);
    z = (fisher(cs) - fisher(cl)) / se;
    if (i + h < n) all.push(Math.abs(level[i + h] - level[i]));
    if (cool > 0) cool--;
    else if (z <= zThr) {
      events++;
      cool = sw;
      if (i + h < n) brk.push(Math.abs(level[i + h] - level[i]));
    }
  }
  const avg = (x: number[]) => (x.length ? x.reduce((s, v) => s + v, 0) / x.length : 0);
  return { short: cs, long: cl, z, breaking: z <= zThr, events, after: { brk: avg(brk), normal: avg(all) }, horizon: h };
}

// ── Copula ────────────────────────────────────────────────────────────────────

/** Standard normal CDF (Abramowitz–Stegun 7.1.26, |err| < 1.5e-7). */
export function normCdf(x: number): number {
  const s = x < 0 ? -1 : 1;
  const u = Math.abs(x) / Math.SQRT2;
  const k = 1 / (1 + 0.3275911 * u);
  const e = 1 - ((((1.061405429 * k - 1.453152027) * k + 1.421413741) * k - 0.284496736) * k + 0.254829592) * k * Math.exp(-u * u);
  return 0.5 * (1 + s * e);
}
/** Inverse normal CDF (Acklam). */
export function normInv(p: number): number {
  const q = Math.min(1 - 1e-9, Math.max(1e-9, p));
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  if (q < 0.02425) {
    const r = Math.sqrt(-2 * Math.log(q));
    return (((((c[0] * r + c[1]) * r + c[2]) * r + c[3]) * r + c[4]) * r + c[5]) / ((((d[0] * r + d[1]) * r + d[2]) * r + d[3]) * r + 1);
  }
  if (q > 1 - 0.02425) return -normInv(1 - q);
  const r = q - 0.5;
  const s = r * r;
  return ((((((a[0] * s + a[1]) * s + a[2]) * s + a[3]) * s + a[4]) * s + a[5]) * r) / (((((b[0] * s + b[1]) * s + b[2]) * s + b[3]) * s + b[4]) * s + 1);
}
export interface CopulaRes {
  rho: number;
  /** Cumulative mispricing index of a given b (> 0: a rich vs b). */
  mi: number;
  rec: Rec;
  list: Deal[];
  /** Live: +1 long a / short b, −1 the reverse, 0 none. */
  side: 1 | -1 | 0;
  open: number;
}
/**
 * Gaussian-copula pairs (Xie et al. 2016 style): u, v = empirical ranks of today's returns in the window; h = P(U ≤ u | V = v);
 * the mispricing index accumulates h − ½ and resets on exit. Enter at |MI| ≥ open (next bar), exit when it crosses 0.
 * P&L = side × Σ (r_a − β r_b), β from the window.
 */
export function copulaPairs(a: readonly number[], b: readonly number[], t: readonly number[], o: { win?: number; open?: number; maxHold?: number; cost?: number; refit?: number } = {}): CopulaRes {
  const win = o.win ?? 300;
  const open = o.open ?? 0.6;
  const mh = o.maxHold ?? 60;
  const cost = o.cost ?? 0;
  const refit = o.refit ?? 50;
  const ra = returnsBp(a, t);
  const rb = returnsBp(b, t);
  const n = ra.length;
  let rho = 0;
  let beta = 0;
  let mi = 0;
  let pos: { side: 1 | -1; e: number; t: number; acc: number } | undefined;
  const list: Deal[] = [];
  const rank = (r: readonly number[], i: number) => {
    let c = 0;
    for (let k = i - win; k < i; k++) if (r[k] <= r[i]) c++;
    return (c + 0.5) / (win + 1);
  };
  for (let i = win + 1; i < n; i++) {
    if ((i - win - 1) % refit === 0) {
      // Kendall τ on the window's last 200 pairs → ρ = sin(πτ/2); β by OLS.
      const m = Math.min(200, win);
      let conc = 0;
      let tot = 0;
      for (let x = i - m; x < i; x++)
        for (let y = x + 1; y < i; y++) {
          const s = Math.sign(ra[x] - ra[y]) * Math.sign(rb[x] - rb[y]);
          if (s) (conc += s), tot++;
        }
      const tau = tot ? conc / tot : 0;
      rho = Math.max(-0.98, Math.min(0.98, Math.sin((Math.PI * tau) / 2)));
      let sb = 0;
      let sab = 0;
      let ma = 0;
      let mb = 0;
      for (let k = i - win; k < i; k++) (ma += ra[k] / win), (mb += rb[k] / win);
      for (let k = i - win; k < i; k++) (sab += (ra[k] - ma) * (rb[k] - mb)), (sb += (rb[k] - mb) ** 2);
      beta = sb > 0 ? sab / sb : 0;
    }
    if (pos) {
      pos.acc += ra[i] - beta * rb[i];
    }
    const u = rank(ra, i);
    const v = rank(rb, i);
    const h = normCdf((normInv(u) - rho * normInv(v)) / Math.sqrt(1 - rho * rho));
    mi += h - 0.5;
    if (pos) {
      const crossed = pos.side === -1 ? mi <= 0 : mi >= 0;
      if (crossed || i - pos.e >= mh || i === n - 1) {
        list.push({ t: pos.t, side: pos.side, bp: pos.side * pos.acc - cost });
        pos = undefined;
        mi = 0;
      }
    } else if (Math.abs(mi) >= open && i < n - 1) {
      pos = { side: mi > 0 ? -1 : 1, e: i, t: t[i], acc: 0 }; // P&L starts with the next bar's return
    }
  }
  return { rho, mi, rec: rec(list.map((d) => d.bp)), list, side: pos ? pos.side : Math.abs(mi) >= open ? (mi > 0 ? -1 : 1) : 0, open };
}

// ── Ratio extremes ────────────────────────────────────────────────────────────

export interface RatioRes {
  ratio: number;
  /** Percentile of the log ratio within the look-back (0–1). */
  pct: number;
  rec: Rec;
  list: Deal[];
  /** Live: −1 short a / long b (ratio high), +1 the reverse, 0 none. */
  side: 1 | -1 | 0;
  look: number;
}
export function ratioExtremes(a: readonly number[], b: readonly number[], t: readonly number[], o: { look?: number; hi?: number; lo?: number; maxHold?: number; cost?: number } = {}): RatioRes {
  const look = o.look ?? 500;
  const hi = o.hi ?? 0.95;
  const lo = o.lo ?? 0.05;
  const mh = o.maxHold ?? 200;
  const cost = o.cost ?? 0;
  const n = Math.min(a.length, b.length);
  const r = Array.from({ length: n }, (_, i) => (a[i] > 0 && b[i] > 0 ? 1e4 * Math.log(a[i] / b[i]) : 0));
  const pctAt = (i: number) => {
    let c = 0;
    for (let k = i - look; k < i; k++) if (r[k] < r[i]) c++;
    return c / look;
  };
  const list: Deal[] = [];
  let pos: { side: 1 | -1; e: number; t: number } | undefined;
  let p = 0.5;
  for (let i = look; i < n; i++) {
    p = pctAt(i);
    if (pos) {
      const back = pos.side === -1 ? p <= 0.5 : p >= 0.5;
      if (back || i - pos.e >= mh || i === n - 1) {
        const x = Math.min(i + 1, n - 1);
        list.push({ t: pos.t, side: pos.side, bp: pos.side * (r[x] - r[pos.e]) - cost });
        pos = undefined;
      }
    } else if ((p >= hi || p <= lo) && i < n - 2) pos = { side: p >= hi ? -1 : 1, e: i + 1, t: t[i] };
  }
  return { ratio: n ? a[n - 1] / b[n - 1] : NaN, pct: p, rec: rec(list.map((d) => d.bp)), list, side: p >= hi ? -1 : p <= lo ? 1 : 0, look };
}

// ── Single asset ──────────────────────────────────────────────────────────────

/** Breakout trades for the trend regime: |z| crosses `entry` → trade in its direction; exit when z is back inside `exit`. */
export function bandBreakout(close: readonly number[], z: readonly number[], t: readonly number[], o: { entry?: number; exit?: number; maxHold?: number; cost?: number; from?: number } = {}): Deal[] {
  const E = o.entry ?? 2;
  const X = o.exit ?? 0.5;
  const mh = o.maxHold ?? 60;
  const cost = o.cost ?? 0;
  const n = close.length;
  const out: Deal[] = [];
  for (let i = Math.max(1, o.from ?? 1); i < n - 1; i++) {
    const side: 1 | -1 | 0 = z[i] >= E && z[i - 1] < E ? 1 : z[i] <= -E && z[i - 1] > -E ? -1 : 0;
    if (!side) continue;
    const e = i + 1;
    let j = e;
    while (j < n - 1 && j - e < mh) {
      j++;
      if (side * z[j] <= X) break;
    }
    const x = Math.min(j + 1, n - 1);
    out.push({ t: t[i], side, bp: side * bpRet(close[x], close[e]) - cost });
    i = x;
  }
  return out;
}

/** Average bar move by UTC hour, with its t-stat. */
export function sessionProfile(t: readonly number[], r: readonly number[]): Array<{ hour: number; n: number; mean: number; tstat: number }> {
  const acc = Array.from({ length: 24 }, () => ({ n: 0, s: 0, ss: 0 }));
  for (let i = 0; i < t.length; i++) {
    if (!Number.isFinite(r[i]) || r[i] === 0) continue;
    const a = acc[new Date(t[i]).getUTCHours()];
    a.n++;
    a.s += r[i];
    a.ss += r[i] * r[i];
  }
  return acc.map((a, hour) => {
    const mean = a.n ? a.s / a.n : 0;
    const sd = a.n > 1 ? Math.sqrt(Math.max(0, a.ss / a.n - mean * mean)) : 0;
    return { hour, n: a.n, mean, tstat: sd > 0 ? mean / (sd / Math.sqrt(a.n)) : 0 };
  });
}
