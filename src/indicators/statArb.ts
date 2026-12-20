/**
 * Statistical arbitrage, residual-reversion variant (clean-room rebuild of the @thatonequant "Stat arb terminal" video;
 * every formula and acceptance number is from its on-screen overlays, see tests/statArb.test.ts).
 *
 *  1. move r_k = 10,000 × ln(close / previous close) in bp, per bar, for the target y (e.g. NQ) and 1–2 hedge legs.
 *  2. Rolling OLS on the previous N bars (default 663, EXCLUDING the current bar): β = (XᵀX)⁻¹ Xᵀy, no intercept.
 *  3. fair = β·x, gap = r_y − fair (negative = y cheap).
 *  4. Threshold = P90 of |gap| over the same N past gaps (rank 1 + 0.9 × (N − 1), linear interpolation).
 *  5. Lead-lag area of the (fair, y) path inside the bar from 1-minute sub-bars (A < 0 with co-moving legs ⇒ the
 *     hedge leg led, as in the video; the spec's ½Σ(xᵢyᵢ₊₁ − yᵢxᵢ₊₁) gives the opposite sign for that path, so the
 *     terms are taken in the order that matches the video's reading).
 *  6. Depth Q = (w_x·H_x − w_y·H_y) ÷ 10⁵ with H = Σ s·v·q ÷ q₀ − Σ s·v. Bars carry no order book, so the engine uses a
 *     bar-delta PROXY for H (labelled as such).
 *  7. Error check: one-step fit of the gap without depth (a·gap₋₁) and with depth (a·gap₋₁ + b·Q); passes when the
 *     depth fit is closer. (The video does not show the fit's exact form: this AR(1) form is inferred.)
 *  Entry: |gap| ≥ P90, gap × Q > 0, err₁ < err₀. gap < 0 → long y, short hedge; gap > 0 → the reverse.
 *  Hedge = β₁ × (y price × y multiplier) ÷ (x price × x multiplier) x-contracts per y-contract.
 * No look-ahead: β, P90 and the error fits at bar t use bars t−N … t−1 only.
 */

export interface SBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  /** Buy − sell volume (exact from trades / footprints, estimated from OHLCV history). */
  delta?: number;
}

export const bp = (now: number, prev: number): number => 1e4 * Math.log(now / prev);

// ── linear algebra / statistics ──

/** Solves A·x = b (Gaussian elimination, partial pivoting). Undefined when singular. */
export function solve(A: readonly (readonly number[])[], b: readonly number[]): number[] | undefined {
  const n = b.length;
  const m = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(m[r][c]) > Math.abs(m[p][c])) p = r;
    if (Math.abs(m[p][c]) < 1e-12) return undefined;
    [m[c], m[p]] = [m[p], m[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = m[r][c] / m[c][c];
      for (let k = c; k <= n; k++) m[r][k] -= f * m[c][k];
    }
  }
  return m.map((row, i) => row[n] / row[i]);
}

/** β = (XᵀX)⁻¹ Xᵀy from the sums. */
export const olsFromSums = (XtX: readonly (readonly number[])[], Xty: readonly number[]) => solve(XtX, Xty);

/** Least squares on rows of X (no intercept; add a column of 1s for one). */
export function ols(X: readonly (readonly number[])[], y: readonly number[]): number[] | undefined {
  const k = X[0]?.length ?? 0;
  if (!k || X.length < k) return undefined;
  const XtX = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  const Xty = new Array<number>(k).fill(0);
  for (let i = 0; i < X.length; i++) {
    for (let a = 0; a < k; a++) {
      Xty[a] += X[i][a] * y[i];
      for (let b = 0; b < k; b++) XtX[a][b] += X[i][a] * X[i][b];
    }
  }
  return solve(XtX, Xty);
}

/** Percentile of an ascending array at 1-based rank 1 + p × (N − 1), linear interpolation (Excel PERCENTILE.INC). */
export function percentileLinear(sortedAsc: readonly number[], p: number): number {
  const n = sortedAsc.length;
  if (!n) return NaN;
  const rank = 1 + p * (n - 1);
  const lo = Math.floor(rank);
  const f = rank - lo;
  const a = sortedAsc[lo - 1];
  const b = sortedAsc[Math.min(lo, n - 1)];
  return a + f * (b - a);
}

/** Share of `abs values` strictly smaller than |v| (the video: 618 of 663 smaller → 93 %). */
export function shareSmaller(absValues: readonly number[], v: number): number {
  if (!absValues.length) return NaN;
  const a = Math.abs(v);
  let k = 0;
  for (const x of absValues) if (x < a) k++;
  return k / absValues.length;
}

// ── lead-lag, depth, error, hedge, P&L ──

/**
 * Signed lead-lag area of the path built from per-step moves of x (the hedge-leg fair value) and y (the target):
 * A = ½ Σ (y_i·x_{i+1} − x_i·y_{i+1}), path starting at the origin. With legs moving the same way, A < 0 ⇒ x led.
 */
export function leadLagArea(dx: readonly number[], dy: readonly number[]): number {
  let x = 0;
  let y = 0;
  let a = 0;
  for (let i = 0; i < Math.min(dx.length, dy.length); i++) {
    const nx = x + dx[i];
    const ny = y + dy[i];
    a += y * nx - x * ny;
    x = nx;
    y = ny;
  }
  return a / 2;
}

/** Which leg moved first, from the area and the legs' total moves. */
export function leader(area: number, moveX: number, moveY: number): 'hedge' | 'target' | 'none' {
  const same = Math.sign(moveX * moveY) || 1;
  const s = area * same;
  return Math.abs(s) < 1e-9 ? 'none' : s < 0 ? 'hedge' : 'target';
}

/** Order-book depth imbalance H = Σ s·v·q ÷ q₀ − Σ s·v (s = +1 bid / −1 ask, v = size, q = queue position hit). */
export const depthH = (sumSVQ: number, q0: number, sumSV: number): number => sumSVQ / q0 - sumSV;
export function depthHFromEvents(events: ReadonlyArray<{ s: 1 | -1; v: number; q: number }>, q0: number): number {
  let svq = 0;
  let sv = 0;
  for (const e of events) {
    svq += e.s * e.v * e.q;
    sv += e.s * e.v;
  }
  return depthH(svq, q0, sv);
}
/** Q = (w_x·H_x − w_y·H_y) ÷ 10⁵ (bp). Negative Q agrees with a negative gap (the target's book leans to buying). */
export const depthQ = (hX: number, hY: number, wX: number, wY: number): number => (wX * hX - wY * hY) / 1e5;

export const errAbs = (gap: number, fit: number): number => Math.abs(gap - fit);

/** Hedge-leg contracts per target contract. */
export const hedgeRatio = (beta1: number, pY: number, multY: number, pX: number, multX: number): number => (beta1 * pY * multY) / (pX * multX);

/** P&L of one leg: signed quantity × (exit − entry) × multiplier. */
export const legPnl = (qty: number, entry: number, exit: number, mult: number): number => qty * (exit - entry) * mult;

/** Closed % = 1 − |gap_entry + Σ residual moves since entry| ÷ |gap_entry|. */
export function closedPct(entryGap: number, moves: readonly number[]): number {
  const left = entryGap + moves.reduce((a, m) => a + m, 0);
  return 1 - Math.abs(left) / Math.abs(entryGap);
}

// ── alignment ──

/** Keeps timestamps present in EVERY series (bars with a missing leg are dropped). */
export function alignSeries(series: ReadonlyArray<readonly SBar[]>): SBar[][] {
  if (!series.length) return [];
  const maps = series.map((s) => new Map(s.map((b) => [b.t, b])));
  const ts = series[0].map((b) => b.t).filter((t) => maps.every((m) => m.has(t)));
  return maps.map((m) => ts.map((t) => m.get(t)!));
}

const NY = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
/** Minutes after midnight New York. */
export function nyMinutes(t: number): number {
  const p = NY.formatToParts(new Date(t));
  const h = Number(p.find((x) => x.type === 'hour')?.value ?? 0);
  const m = Number(p.find((x) => x.type === 'minute')?.value ?? 0);
  return h * 60 + m;
}

// ── engine ──

export interface SaParams {
  /** Regression / percentile window (bars). */
  N: number;
  /** Threshold percentile (0.9 = P90). */
  pct: number;
  intercept: boolean;
  /** Hedge-ratio model: rolling OLS (the video) or a Kalman filter (β follows a random walk; adapts faster). */
  betaModel: 'ols' | 'kalman';
  /** Kalman state noise δ (β drift per bar = δ ÷ (1 − δ) × measurement variance). */
  kalmanDelta: number;
  /** Skip bars where the regression explains less than this share of the target's variance (0 = off). */
  minR2: number;
  /** Skip news bars: hedge-leg move above this multiple of its window P90 |move| (0 = off). */
  newsMult: number;
  /** Stop trading for the UTC day after this $ loss (0 = off). */
  maxLossDay: number;
  /** Require the lead-lag area to say the hedge leg moved first (needs sub-bars; skipped without them). */
  useLead: boolean;
  /** Use the depth (bar-delta proxy) direction filter and the error check. */
  useQ: boolean;
  useErr: boolean;
  /** Proxy weights for Q (fitted values in the video: w_ES 1.59, w_NQ 3.36 on raw H). */
  wX: number;
  wY: number;
  /** Only bars 09:30–16:00 New York (index futures RTH). */
  rthOnly: boolean;
  entry: 'nextOpen' | 'close';
  exit: 'time' | 'closed';
  /** Bars to hold for the time stop (1 = 5 minutes on 5-minute bars). */
  holdBars: number;
  /** 'closed' exit: leave when this share of the entry gap has closed, or after maxHold bars. */
  closeShare: number;
  maxHold: number;
  /** Stop when the residual moved this many bp further against the trade (0 = off). */
  stopBp: number;
  yQty: number;
  /** Size the target leg by dollar notional instead (CFD / spot pairs; 0 = use yQty). */
  notionalUsd: number;
  multY: number;
  multX: number;
  /** Per hedge leg, when the legs differ (else multX / tickX for all). */
  multXs?: number[];
  tickXs?: number[];
  /** Trade every hedge leg with its own β (off = first hedge leg only, as in the video). */
  allLegs: boolean;
  /** Round the hedge to whole contracts (off for CFDs / spot that trade fractions). */
  roundHedge: boolean;
  /** Trade the hedge leg (off when it isn't tradable, e.g. a synthetic DXY: the trade is then directional). */
  hedgeTradable: boolean;
  /** Futures costs: $ per contract per side and slippage ticks per leg per round trip. */
  commission: number;
  slipTicks: number;
  tickY: number;
  tickX: number;
  /** Non-futures cost: bp of notional per side per leg (used when commission is 0). */
  costBps: number;
}

export const SA_DEFAULTS: SaParams = {
  N: 663,
  pct: 0.9,
  intercept: false,
  betaModel: 'ols',
  kalmanDelta: 1e-4,
  minR2: 0,
  newsMult: 0,
  maxLossDay: 0,
  useLead: false,
  useQ: true,
  useErr: true,
  wX: 1,
  wY: 1,
  rthOnly: false,
  entry: 'nextOpen',
  exit: 'time',
  holdBars: 1,
  closeShare: 0.8,
  maxHold: 6,
  stopBp: 0,
  yQty: 1,
  notionalUsd: 0,
  multY: 1,
  multX: 1,
  allLegs: false,
  roundHedge: true,
  hedgeTradable: true,
  commission: 0,
  slipTicks: 0,
  tickY: 0,
  tickX: 0,
  costBps: 1,
};

export interface SaPoint {
  /** Index into the aligned bars. */
  i: number;
  t: number;
  ry: number;
  rx: number[];
  beta: number[];
  fair: number;
  gap: number;
  thr: number;
  /** Window R² of the fit (share of the target's variance the hedge legs explain). */
  r2: number;
  /** z of the gap against the window's gap standard deviation. */
  z: number;
  /** Regime filters passed (R² and news bar). */
  regimeOk: boolean;
  /** Share of the window's |gap| smaller than this one. */
  share: number;
  /** Lead-lag area of the bar's sub-bar path (bp²; < 0 ⇒ hedge leg led), when sub-bars were given. */
  area?: number;
  lead?: 'hedge' | 'target' | 'none';
  q?: number;
  err0?: number;
  err1?: number;
  big: boolean;
  dir: boolean;
  err: boolean;
  leadOk: boolean;
  /** +1 long target / short hedge, −1 the reverse, 0 none. */
  signal: -1 | 0 | 1;
}

function deltaOf(b: SBar): number {
  return Number.isFinite(b.delta) ? (b.delta as number) : 0;
}

/**
 * Walk-forward analysis on aligned bars (`y` and each `xs[k]` share timestamps). Returns one point per bar that has
 * a full window behind it. Returns across a session gap (> 3 bar lengths) are dropped, never spliced.
 */
export interface SubBars {
  /** Lower-timeframe bars (e.g. 1-minute) of the target and of each hedge leg, aligned to each other. */
  y: readonly SBar[];
  xs: ReadonlyArray<readonly SBar[]>;
}

/** Sub-bar log moves of each bar [t, t + step): target moves and fair-value moves (β·hedge moves). */
function subPath(sub: SubBars, t: number, step: number, beta: readonly number[]): { dx: number[]; dy: number[] } | undefined {
  const dx: number[] = [];
  const dy: number[] = [];
  for (let k = 1; k < sub.y.length; k++) {
    const b = sub.y[k];
    if (b.t < t) continue;
    if (b.t >= t + step) break;
    const prev = sub.y[k - 1];
    if (prev.t < t - step) continue;
    dy.push(bp(b.c, prev.c));
    dx.push(sub.xs.reduce((a, s, c) => a + (beta[c] ?? 0) * bp(s[k].c, s[k - 1].c), 0));
  }
  return dy.length >= 2 ? { dx, dy } : undefined;
}

export function analyze(y: readonly SBar[], xs: ReadonlyArray<readonly SBar[]>, p: SaParams = SA_DEFAULTS, sub?: SubBars): SaPoint[] {
  const n = y.length;
  if (n < 3) return [];
  let step = Infinity;
  for (let i = 1; i < n; i++) step = Math.min(step, y[i].t - y[i - 1].t);
  const k = xs.length + (p.intercept ? 1 : 0);
  // Returns per bar index (NaN when the bar is not usable).
  const R: Array<{ i: number; ry: number; rx: number[]; dy: number; dx: number } | undefined> = [];
  for (let i = 1; i < n; i++) {
    const ok = y[i].t - y[i - 1].t <= 3 * step && (!p.rthOnly || (nyMinutes(y[i].t) >= 9 * 60 + 30 && nyMinutes(y[i].t) < 16 * 60));
    if (!ok) continue;
    const rx = xs.map((s) => bp(s[i].c, s[i - 1].c));
    if (p.intercept) rx.push(1);
    const ry = bp(y[i].c, y[i - 1].c);
    if (!Number.isFinite(ry) || rx.some((v) => !Number.isFinite(v))) continue;
    R.push({ i, ry, rx, dy: deltaOf(y[i]), dx: xs.length ? deltaOf(xs[0][i]) : 0 });
  }
  const out: SaPoint[] = [];
  const N = p.N;
  const XtX = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  const Xty = new Array<number>(k).fill(0);
  const add = (r: { ry: number; rx: number[] }, s: 1 | -1) => {
    for (let a = 0; a < k; a++) {
      Xty[a] += s * r.rx[a] * r.ry;
      for (let b = 0; b < k; b++) XtX[a][b] += s * r.rx[a] * r.rx[b];
    }
  };
  // Kalman β: prior for row j uses rows < j only (no look-ahead).
  const kal = p.betaModel === 'kalman' ? kalmanBetas(R.map((r) => r!.ry), R.map((r) => r!.rx), p.kalmanDelta) : undefined;
  for (let j = 0; j < R.length; j++) {
    if (j >= N) {
      const beta = kal ? kal[j] : olsFromSums(XtX, Xty);
      const cur = R[j]!;
      if (beta) {
        const fairOf = (r: { rx: number[] }) => r.rx.reduce((a, v, c) => a + v * beta[c], 0);
        const win = R.slice(j - N, j) as Array<{ ry: number; rx: number[]; dy: number; dx: number }>;
        const gaps = win.map((r) => r.ry - fairOf(r));
        const abs = gaps.map(Math.abs).sort((a, b) => a - b);
        const fair = fairOf(cur);
        const gap = cur.ry - fair;
        const thr = percentileLinear(abs, p.pct);
        const ssr = gaps.reduce((a, g) => a + g * g, 0);
        const my0 = win.reduce((a, r) => a + r.ry, 0) / N;
        const sst = win.reduce((a, r) => a + (r.ry - my0) ** 2, 0);
        const r2 = sst > 0 ? 1 - ssr / sst : 0;
        const sdGap = Math.sqrt(ssr / Math.max(1, N - k));
        const z = sdGap > 0 ? gap / sdGap : 0;
        let news = false;
        if (p.newsMult > 0 && xs.length) {
          const ax = win.map((r) => Math.abs(r.rx[0])).sort((a, b) => a - b);
          news = Math.abs(cur.rx[0]) > p.newsMult * percentileLinear(ax, 0.9);
        }
        const regimeOk = r2 >= p.minR2 && !news;
        // Depth proxy: H ≈ bar delta, scaled by the window's mean |delta| per leg.
        const mx = win.reduce((a, r) => a + Math.abs(r.dx), 0) / N;
        const my = win.reduce((a, r) => a + Math.abs(r.dy), 0) / N;
        const hasQ = mx > 0 && my > 0;
        // H per leg = its delta in units of the window mean |delta| (×10⁵ so Q = depthQ(...) lands in the same units).
        const qOf = (r: { dx: number; dy: number }) => depthQ((r.dx / mx) * 1e5, (r.dy / my) * 1e5, p.wX, p.wY);
        let q: number | undefined;
        let err0: number | undefined;
        let err1: number | undefined;
        if (hasQ) {
          q = qOf(cur);
          // One-step fits on the window: gap_i ~ a·gap_{i−1}  vs  gap_i ~ a·gap_{i−1} + b·Q_i.
          const X0: number[][] = [];
          const X1: number[][] = [];
          const Y: number[] = [];
          for (let w = 1; w < N; w++) {
            X0.push([gaps[w - 1]]);
            X1.push([gaps[w - 1], qOf(win[w])]);
            Y.push(gaps[w]);
          }
          const a0 = ols(X0, Y);
          const a1 = ols(X1, Y);
          const prev = gaps[N - 1];
          if (a0 && a1) {
            err0 = errAbs(gap, a0[0] * prev);
            err1 = errAbs(gap, a1[0] * prev + a1[1] * q);
          }
        }
        const big = Math.abs(gap) >= thr;
        const dir = !p.useQ || q === undefined || gap * q > 0;
        const err = !p.useErr || err0 === undefined || err1 === undefined || err1 < err0;
        // Bars are stamped at their open: the sub-bars inside are [t, t + step). The path starts at the previous close.
        const path = sub ? subPath(sub, y[cur.i].t, step, beta) : undefined;
        const area = path ? leadLagArea(path.dx, path.dy) : undefined;
        const lead = path ? leader(area!, path.dx.reduce((a, v) => a + v, 0), path.dy.reduce((a, v) => a + v, 0)) : undefined;
        const leadOk = !p.useLead || lead === undefined || lead === 'hedge';
        out.push({
          i: cur.i,
          t: y[cur.i].t,
          ry: cur.ry,
          rx: cur.rx.slice(0, xs.length),
          beta: beta.slice(0, xs.length),
          fair,
          gap,
          thr,
          r2,
          z,
          regimeOk,
          share: shareSmaller(abs, gap),
          q,
          err0,
          err1,
          area,
          lead,
          big,
          dir,
          err,
          leadOk,
          signal: big && dir && err && leadOk && regimeOk ? (gap < 0 ? 1 : -1) : 0,
        });
      }
      add(R[j - N]!, -1);
    }
    add(R[j]!, 1);
  }
  return out;
}

export interface SaTrade {
  t: number;
  side: 1 | -1;
  gap: number;
  thr: number;
  beta: number[];
  hedge: number;
  qtyY: number;
  /** First hedge leg (the traded hedge in the video). */
  qtyX: number;
  /** Every hedge leg's quantity (0 for legs not traded). */
  qtyXs: number[];
  entryY: number;
  exitY: number;
  entryX: number;
  exitX: number;
  pnlY: number;
  /** All hedge legs together. */
  pnlX: number;
  cost: number;
  net: number;
  bars: number;
  closed: number;
  exitT: number;
  why: 'time' | 'closed' | 'stop' | 'max';
}

/** Event-by-event pair backtest of the points' signals. One open pair at a time. */
export function backtest(y: readonly SBar[], xs: ReadonlyArray<readonly SBar[]>, pts: readonly SaPoint[], p: SaParams = SA_DEFAULTS): SaTrade[] {
  const trades: SaTrade[] = [];
  const x = xs[0];
  let busyUntil = -1;
  const dayLoss = new Map<number, number>();
  for (const s of pts) {
    if (!s.signal || s.i <= busyUntil) continue;
    const day = Math.floor(s.t / 864e5);
    if (p.maxLossDay > 0 && (dayLoss.get(day) ?? 0) <= -p.maxLossDay) continue;
    const e = p.entry === 'nextOpen' ? s.i + 1 : s.i;
    if (e >= y.length) break;
    const entryY = p.entry === 'nextOpen' ? y[e].o : y[e].c;
    const entryXs = xs.map((l) => (p.entry === 'nextOpen' ? l[e].o : l[e].c));
    const entryX = x ? entryXs[0] : NaN;
    const side = s.signal;
    const multX = (c: number) => p.multXs?.[c] ?? p.multX;
    const tickX = (c: number) => p.tickXs?.[c] ?? p.tickX;
    const hedgeRaw = x ? hedgeRatio(s.beta[0], entryY, p.multY, entryX, multX(0)) : 0;
    const baseQty = p.notionalUsd > 0 ? p.notionalUsd / (entryY * p.multY) : p.yQty;
    const qtyY = side * baseQty;
    const qtyXs = xs.map((_, c) => {
      if (!p.hedgeTradable || (c > 0 && !p.allLegs)) return 0;
      const h = hedgeRatio(s.beta[c], entryY, p.multY, entryXs[c], multX(c)) * baseQty;
      return -side * (p.roundHedge ? Math.round(h) : h) || 0;
    });
    const qtyX = qtyXs[0] ?? 0;
    // Walk forward: residual moves (entry β) on each bar held.
    const moves: number[] = [];
    let j = p.entry === 'nextOpen' ? e : e + 1;
    let why: SaTrade['why'] = 'time';
    let last = j;
    for (; j < y.length; j++) {
      const mv = bp(y[j].c, j === e && p.entry === 'nextOpen' ? y[j].o : y[j - 1].c) - (x ? s.beta.reduce((a, b, c) => a + b * bp(xs[c][j].c, j === e && p.entry === 'nextOpen' ? xs[c][j].o : xs[c][j - 1].c), 0) : 0);
      moves.push(mv);
      last = j;
      const held = moves.length;
      const closed = closedPct(s.gap, moves);
      // Residual moving further away from fair (bp): long target (gap < 0) loses when the residual keeps falling.
      const against = -side * moves.reduce((a, m) => a + m, 0);
      if (p.stopBp > 0 && against >= p.stopBp) {
        why = 'stop';
        break;
      }
      if (p.exit === 'time' && held >= p.holdBars) break;
      if (p.exit === 'closed') {
        if (closed >= p.closeShare) {
          why = 'closed';
          break;
        }
        if (held >= p.maxHold) {
          why = 'max';
          break;
        }
      }
    }
    if (!moves.length) break;
    const exitY = y[last].c;
    const exitX = x ? x[last].c : NaN;
    const pnlY = legPnl(qtyY, entryY, exitY, p.multY);
    const pnlX = qtyXs.reduce((a, q, c) => a + (q ? legPnl(q, entryXs[c], xs[c][last].c, multX(c)) : 0), 0);
    // Futures: commission per contract per side (×2) + slippage ticks per leg per round trip (spec: 1 NQ + 2 ES ≈ $30).
    const legCost = (qty: number, px: number, mult: number, tick: number) =>
      p.commission > 0 ? Math.abs(qty) * (2 * p.commission + p.slipTicks * tick * mult) : Math.abs(qty) * px * mult * 2 * (p.costBps / 1e4);
    const cost = legCost(qtyY, entryY, p.multY, p.tickY) + qtyXs.reduce((a, q, c) => a + (q ? legCost(q, entryXs[c], multX(c), tickX(c)) : 0), 0);
    trades.push({
      t: s.t,
      side,
      gap: s.gap,
      thr: s.thr,
      beta: s.beta,
      hedge: hedgeRaw,
      qtyY,
      qtyX,
      qtyXs,
      entryY,
      exitY,
      entryX,
      exitX,
      pnlY,
      pnlX,
      cost,
      net: pnlY + pnlX - cost,
      bars: moves.length,
      closed: closedPct(s.gap, moves),
      exitT: y[last].t,
      why,
    });
    busyUntil = last;
    dayLoss.set(day, (dayLoss.get(day) ?? 0) + trades[trades.length - 1].net);
  }
  return trades;
}

export interface SaStats {
  n: number;
  win: number;
  avg: number;
  gross: number;
  costs: number;
  net: number;
  /** Per-trade Sharpe × √(trades per year). */
  sharpe: number;
  maxDD: number;
  /** Share of trades whose gap closed at least 50 %. */
  closedHalf: number;
}

export function saStats(trades: readonly SaTrade[]): SaStats {
  const n = trades.length;
  if (!n) return { n: 0, win: NaN, avg: NaN, gross: 0, costs: 0, net: 0, sharpe: NaN, maxDD: 0, closedHalf: NaN };
  const nets = trades.map((t) => t.net);
  const net = nets.reduce((a, b) => a + b, 0);
  const mean = net / n;
  const sd = Math.sqrt(nets.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1));
  const years = Math.max((trades[n - 1].exitT - trades[0].t) / (365.25 * 864e5), 1 / 365);
  let eq = 0;
  let peak = 0;
  let dd = 0;
  for (const v of nets) {
    eq += v;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, peak - eq);
  }
  return {
    n,
    win: nets.filter((v) => v > 0).length / n,
    avg: mean,
    gross: trades.reduce((a, t) => a + t.pnlY + t.pnlX, 0),
    costs: trades.reduce((a, t) => a + t.cost, 0),
    net,
    sharpe: sd > 0 ? (mean / sd) * Math.sqrt(n / years) : NaN,
    maxDD: dd,
    closedHalf: trades.filter((t) => t.closed >= 0.5).length / n,
  };
}

/** Results by New York hour of the signal. */
export function byHour(trades: readonly SaTrade[]): Array<{ hour: number; n: number; net: number; win: number }> {
  const m = new Map<number, SaTrade[]>();
  for (const t of trades) {
    const h = Math.floor(nyMinutes(t.t) / 60);
    m.set(h, [...(m.get(h) ?? []), t]);
  }
  return [...m.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([hour, ts]) => ({ hour, n: ts.length, net: ts.reduce((a, t) => a + t.net, 0), win: ts.filter((t) => t.net > 0).length / ts.length }));
}

/** The alert payload of the video's webhook format. */
export function entryAlert(s: SaPoint, names: { y: string; x: string }, qtyY: number, qtyX: number, hedge: number): string {
  return JSON.stringify({
    event: 'PAIR_ENTRY',
    side: s.signal > 0 ? `long_${names.y.toLowerCase()}_short_${names.x.toLowerCase()}` : `short_${names.y.toLowerCase()}_long_${names.x.toLowerCase()}`,
    gap_bp: Number(s.gap.toFixed(2)),
    p90: Number(s.thr.toFixed(2)),
    pct: Number(s.share.toFixed(2)),
    beta: s.beta.map((b) => Number(b.toFixed(3))),
    hedge: Number(hedge.toFixed(2)),
    [`${names.y.toLowerCase()}_qty`]: Math.abs(qtyY),
    [`${names.x.toLowerCase()}_qty`]: Math.abs(qtyX),
  });
}

// ── pair presets ──

export interface SaSource {
  label: string;
  /** Feed kind, or 'chart' = the chart's own futures feed (symbols built from the chart symbol's root). */
  kind: string;
  /** Target first, then hedge legs (a leg may be missing on a source: the pair then runs on the legs it has). */
  syms: string[];
  /** Cost of this source in bp of notional per side per leg (exchange fee + half spread). */
  costBps?: number;
  /** Futures contract specs on this source (multipliers, ticks, $ commission per side). */
  fut?: { mult: number[]; tick: number[]; commission: number };
  /** The venue's candles carry real taker-buy volume (Binance), so bar delta comes from real trades. */
  realDelta?: boolean;
  note?: string;
}

export interface SaPair {
  id: string;
  label: string;
  /** Short leg names: target first. */
  names: string[];
  sources: SaSource[];
  /** At least this many legs (target + hedges) must load. */
  minLegs: number;
  note: string;
}

const CME = { commission: 2.25 };
// Weltrade raw-spread CFDs: commission-free, the half spread on indices / metals is ≈ 0.5–1 bp.
const WT_BPS = 1;
// Hyperliquid HIP-3 (xyz:) markets charge 2× the normal taker fee: 0.09 % a side.
const HL_XYZ_BPS = 9;

export const SA_PAIRS: readonly SaPair[] = [
  {
    id: 'nq-es-zn',
    label: 'NQ ~ ES + ZN (the video)',
    names: ['NQ', 'ES', 'ZN'],
    minLegs: 2,
    sources: [
      { label: 'Chart futures feed', kind: 'chart', syms: ['NQ', 'ES', 'ZN'], fut: { mult: [20, 50, 1000], tick: [0.25, 0.25, 0.015625], ...CME } },
      { label: 'Weltrade NDX / SPX CFDs', kind: 'weltrade', syms: ['NDXUSD_r', 'SPXUSD_r'], costBps: WT_BPS, note: 'no Treasury CFD on Weltrade: NQ ~ ES only' },
      { label: 'Hyperliquid xyz:XYZ100 / xyz:SP500', kind: 'hyperliquid', syms: ['xyz:XYZ100', 'xyz:SP500'], costBps: HL_XYZ_BPS, note: 'no Treasuries on Hyperliquid: NQ ~ ES only' },
    ],
    note: 'ZN needs a futures data feed on the chart (Databento, IB, Rithmic, CQG…). Free sources have no Treasury market, so the pair runs NQ ~ ES.',
  },
  {
    id: 'gold-dxy',
    label: 'Gold ~ DXY',
    names: ['XAU', 'DXY'],
    minLegs: 2,
    sources: [
      { label: 'Weltrade XAUUSD / US Dollar Index', kind: 'weltrade', syms: ['XAUUSD_r', 'DXYUSD_r'], costBps: WT_BPS },
      { label: 'Chart futures feed', kind: 'chart', syms: ['GC', 'DX'], fut: { mult: [100, 1000], tick: [0.1, 0.005], ...CME } },
    ],
    note: 'β is negative: a cheap gold leg is hedged by buying the dollar index.',
  },
  {
    id: 'gold-silver',
    label: 'Gold ~ Silver',
    names: ['XAU', 'XAG'],
    minLegs: 2,
    sources: [
      { label: 'Weltrade XAUUSD / XAGUSD', kind: 'weltrade', syms: ['XAUUSD_r', 'XAGUSD_r'], costBps: WT_BPS },
      { label: 'Hyperliquid xyz:GOLD / xyz:SILVER', kind: 'hyperliquid', syms: ['xyz:GOLD', 'xyz:SILVER'], costBps: HL_XYZ_BPS },
      { label: 'Chart futures feed', kind: 'chart', syms: ['GC', 'SI'], fut: { mult: [100, 5000], tick: [0.1, 0.005], ...CME } },
    ],
    note: '',
  },
  {
    id: 'gold-silver-dxy',
    label: 'Gold ~ Silver + DXY',
    names: ['XAU', 'XAG', 'DXY'],
    minLegs: 3,
    sources: [{ label: 'Weltrade XAUUSD / XAGUSD / US Dollar Index', kind: 'weltrade', syms: ['XAUUSD_r', 'XAGUSD_r', 'DXYUSD_r'], costBps: WT_BPS }],
    note: 'Two-factor fair value for gold. Hedges with silver (turn on "all legs" to hedge the DXY leg too).',
  },
  {
    id: 'es-nq',
    label: 'ES ~ NQ',
    names: ['ES', 'NQ'],
    minLegs: 2,
    sources: [
      { label: 'Chart futures feed', kind: 'chart', syms: ['ES', 'NQ'], fut: { mult: [50, 20], tick: [0.25, 0.25], ...CME } },
      { label: 'Weltrade SPX / NDX CFDs', kind: 'weltrade', syms: ['SPXUSD_r', 'NDXUSD_r'], costBps: WT_BPS },
      { label: 'Hyperliquid xyz:SP500 / xyz:XYZ100', kind: 'hyperliquid', syms: ['xyz:SP500', 'xyz:XYZ100'], costBps: HL_XYZ_BPS },
    ],
    note: '',
  },
  {
    id: 'ym-es',
    label: 'Dow ~ S&P 500',
    names: ['DJI', 'SPX'],
    minLegs: 2,
    sources: [
      { label: 'Chart futures feed', kind: 'chart', syms: ['YM', 'ES'], fut: { mult: [5, 50], tick: [1, 0.25], ...CME } },
      { label: 'Weltrade DJI / SPX CFDs', kind: 'weltrade', syms: ['DJIUSD_r', 'SPXUSD_r'], costBps: WT_BPS },
    ],
    note: '',
  },
  {
    id: 'brent-wti',
    label: 'Brent ~ WTI',
    names: ['BRENT', 'WTI'],
    minLegs: 2,
    sources: [
      { label: 'Weltrade XBRUSD / XTIUSD', kind: 'weltrade', syms: ['XBRUSD_r', 'XTIUSD_r'], costBps: 2 },
      { label: 'Hyperliquid xyz:BRENTOIL / xyz:CL', kind: 'hyperliquid', syms: ['xyz:BRENTOIL', 'xyz:CL'], costBps: HL_XYZ_BPS },
      { label: 'Chart futures feed', kind: 'chart', syms: ['BZ', 'CL'], fut: { mult: [1000, 1000], tick: [0.01, 0.01], ...CME } },
    ],
    note: '',
  },
  {
    id: 'plat-gold',
    label: 'Platinum ~ Gold',
    names: ['XPT', 'XAU'],
    minLegs: 2,
    sources: [{ label: 'Weltrade XPTUSD / XAUUSD', kind: 'weltrade', syms: ['XPTUSD_r', 'XAUUSD_r'], costBps: 3 }],
    note: '',
  },
  {
    id: 'eth-btc',
    label: 'ETH ~ BTC',
    names: ['ETH', 'BTC'],
    minLegs: 2,
    sources: [
      { label: 'Binance USDⓈ-M perps', kind: 'binance', syms: ['ETHUSDT', 'BTCUSDT'], costBps: 5, realDelta: true },
      { label: 'Hyperliquid perps', kind: 'hyperliquid', syms: ['ETH', 'BTC'], costBps: 4.5 },
    ],
    note: '24/7 market with real trade volume (the Q proxy uses it).',
  },
  {
    id: 'eur-gbp',
    label: 'EURUSD ~ GBPUSD',
    names: ['EUR', 'GBP'],
    minLegs: 2,
    sources: [{ label: 'Weltrade EURUSD / GBPUSD', kind: 'weltrade', syms: ['EURUSD_r', 'GBPUSD_r'], costBps: 0.5 }],
    note: '',
  },
];

/** A symbol for `root` written the way the chart's futures symbol is written ("NQZ6" → "ESZ6", "CME_MINI:NQ1!" → "CME_MINI:ES1!"). */
export function swapRoot(chartSym: string, chartRoot: string, root: string): string {
  const i = chartSym.toUpperCase().indexOf(chartRoot.toUpperCase());
  return i < 0 ? root : chartSym.slice(0, i) + root + chartSym.slice(i + chartRoot.length);
}

// ── Pine Script v6 ──

/** Pine Script v6 indicator (or two-leg strategy) for the bar-data part of the model. Pine has no order book. */
export function statArbPine(o: { names: string[]; tvSyms: string[]; N: number; pct: number; multY: number; multX: number; strategy: boolean }): string {
  const [Y, X1, X2] = o.names;
  const two = o.tvSyms.length > 2;
  const head = o.strategy
    ? `strategy("StatArb pair ${Y}~${X1}${two ? `+${X2}` : ''} (2-leg P&L approx.)", overlay=false, default_qty_type=strategy.fixed, default_qty_value=1, commission_type=strategy.commission.cash_per_contract, commission_value=2.25, slippage=1)`
    : `indicator("StatArb Residual ${Y}~${X1}${two ? `+${X2}` : ''}", overlay=false)`;
  return `//@version=6
// Residual reversion: ${Y} vs its fair value from ${X1}${two ? ` and ${X2}` : ''} (rolling OLS on the previous N bars, no intercept).
// Chart: ${o.tvSyms[0]} on 5 minutes. No look-ahead: β and the threshold use bars before the current one; signals on closed bars.
// Q (order-book depth) is a bar-delta PROXY from 1-minute up/down volume: Pine cannot see the book.
${head}
symX1 = input.symbol("${o.tvSyms[1]}", "${X1}")
useX2 = input.bool(${two ? 'true' : 'false'}, "Use second hedge leg")
symX2 = input.symbol("${o.tvSyms[2] ?? o.tvSyms[1]}", "${X2 ?? 'Leg 2'}")
N = input.int(${o.N}, "Window (bars)", minval = 50)
pct = input.float(${o.pct * 100}, "Threshold percentile", minval = 50, maxval = 99.9)
useQ = input.bool(false, "Q proxy filter (1-minute bar delta)")
useLead = input.bool(false, "Lead-lag filter (hedge leg must move first)")
multY = input.float(${o.multY}, "${Y} $ per point")
multX = input.float(${o.multX}, "${X1} $ per point")
qtyY = input.int(1, "${Y} contracts", minval = 1)
holdBars = input.int(1, "Exit after bars", minval = 1)

cx1 = request.security(symX1, timeframe.period, close, lookahead = barmerge.lookahead_off)
cx2 = request.security(symX2, timeframe.period, close, lookahead = barmerge.lookahead_off)
ry = 1e4 * math.log(close / close[1])
r1 = 1e4 * math.log(cx1 / cx1[1])
r2 = useX2 ? 1e4 * math.log(cx2 / cx2[1]) : 0.0

// Running sums over the previous N bars ([1] = the current bar is excluded).
s11 = math.sum(r1 * r1, N)[1]
s12 = math.sum(r1 * r2, N)[1]
s22 = math.sum(r2 * r2, N)[1]
s1y = math.sum(r1 * ry, N)[1]
s2y = math.sum(r2 * ry, N)[1]
det = s11 * s22 - s12 * s12
b1 = useX2 ? (s22 * s1y - s12 * s2y) / det : s1y / s11
b2 = useX2 ? (s11 * s2y - s12 * s1y) / det : 0.0
fair = b1 * r1 + b2 * r2
gap = ry - fair
// P90 of past |gap| (each past gap with its own β: an approximation of the window refit).
thr = ta.percentile_linear_interpolation(math.abs(gap)[1], N, pct)
share = ta.percentrank(math.abs(gap), N) / 100

// Q proxy: (hedge-leg delta − target delta), each scaled by its mean |delta|.
dY = array.sum(request.security_lower_tf(syminfo.tickerid, "1", math.sign(close - open) * volume))
dX = array.sum(request.security_lower_tf(symX1, "1", math.sign(close - open) * volume))
q = dX / ta.sma(math.abs(dX), N)[1] - dY / ta.sma(math.abs(dY), N)[1]

// Lead-lag area of the 1-minute path inside the bar (A < 0 ⇒ the hedge leg moved first).
leadArea(float[] cy, float[] cx, float beta) =>
    float a = 0.0
    float x = 0.0
    float y = 0.0
    int n = math.min(array.size(cy), array.size(cx))
    if n > 1
        for i = 1 to n - 1
            float nx = x + beta * 1e4 * math.log(array.get(cx, i) / array.get(cx, i - 1))
            float ny = y + 1e4 * math.log(array.get(cy, i) / array.get(cy, i - 1))
            a += y * nx - x * ny
            x := nx
            y := ny
    a / 2
lyC = request.security_lower_tf(syminfo.tickerid, "1", close)
lxC = request.security_lower_tf(symX1, "1", close)
A = leadArea(lyC, lxC, b1)

big = math.abs(gap) >= thr
dirOk = not useQ or gap * q > 0
leadOk = not useLead or A * math.sign(fair * ry) < 0
sig = barstate.isconfirmed and big and dirOk and leadOk ? (gap < 0 ? 1 : -1) : 0
hedge = b1 * close * multY / (cx1 * multX)
qtyX = math.round(hedge * qtyY)

plot(gap, "gap (bp)", style = plot.style_columns, color = gap < 0 ? color.teal : color.red)
plot(thr, "+P", color = color.gray)
plot(-thr, "−P", color = color.gray)
plot(close[1] * math.exp(fair / 1e4), "fair value", style = plot.style_cross, color = color.blue, force_overlay = true)
plotshape(sig == 1, "long ${Y}", shape.triangleup, location.bottom, color.teal)
plotshape(sig == -1, "short ${Y}", shape.triangledown, location.top, color.red)

var table tb = table.new(position.top_right, 2, 9, border_width = 1)
if barstate.islast
    table.cell(tb, 0, 0, "β ${X1} / ${X2 ?? '-'}"), table.cell(tb, 1, 0, str.tostring(b1, "#.###") + " / " + str.tostring(b2, "#.###"))
    table.cell(tb, 0, 1, "gap bp"), table.cell(tb, 1, 1, str.tostring(gap, "#.##"))
    table.cell(tb, 0, 2, "P" + str.tostring(pct)), table.cell(tb, 1, 2, str.tostring(thr, "#.##"))
    table.cell(tb, 0, 3, "larger than"), table.cell(tb, 1, 3, str.tostring(share * 100, "#") + "%")
    table.cell(tb, 0, 4, "Q proxy"), table.cell(tb, 1, 4, str.tostring(q, "#.###"))
    table.cell(tb, 0, 5, "lead-lag A"), table.cell(tb, 1, 5, str.tostring(A, "#.##"))
    table.cell(tb, 0, 6, "hedge"), table.cell(tb, 1, 6, str.tostring(hedge, "#.##") + " ${X1} per ${Y}")
    table.cell(tb, 0, 7, "checks"), table.cell(tb, 1, 7, (big ? "✓" : "✗") + " size  " + (dirOk ? "✓" : "✗") + " Q  " + (leadOk ? "✓" : "✗") + " lead")
    table.cell(tb, 0, 8, "orders"), table.cell(tb, 1, 8, gap < 0 ? "BUY " + str.tostring(qtyY) + " ${Y} / SELL " + str.tostring(qtyX) + " ${X1}" : "SELL " + str.tostring(qtyY) + " ${Y} / BUY " + str.tostring(qtyX) + " ${X1}")

if sig != 0
    alert('{"event":"PAIR_ENTRY","side":"' + (sig == 1 ? "long_${Y.toLowerCase()}_short_${X1.toLowerCase()}" : "short_${Y.toLowerCase()}_long_${X1.toLowerCase()}") + '","gap_bp":' + str.tostring(gap, "#.##") + ',"p90":' + str.tostring(thr, "#.##") + ',"pct":' + str.tostring(share, "#.##") + ',"beta":[' + str.tostring(b1, "#.###") + ',' + str.tostring(b2, "#.###") + '],"hedge":' + str.tostring(hedge, "#.##") + ',"${Y.toLowerCase()}_qty":' + str.tostring(qtyY) + ',"${X1.toLowerCase()}_qty":' + str.tostring(qtyX) + '}', alert.freq_once_per_bar_close)
${
  o.strategy
    ? `
// Two-leg P&L, tracked by hand: strategy() trades ${Y} only, the ${X1} leg is added to a custom equity line.
var float xEntry = na
var float xQty = 0.0
var int barsIn = 0
var float xPnl = 0.0
if sig != 0 and strategy.position_size == 0
    strategy.entry("pair", sig == 1 ? strategy.long : strategy.short, qty = qtyY)
    xEntry := cx1
    xQty := -sig * qtyX
    barsIn := 0
else if strategy.position_size != 0
    barsIn += 1
    if barsIn >= holdBars
        strategy.close("pair")
        xPnl += xQty * (cx1 - xEntry) * multX - math.abs(xQty) * (2 * 2.25 + syminfo.mintick * multX)
        xQty := 0.0
plot(strategy.netprofit + xPnl, "pair net P&L (both legs, approx.)", color = color.orange)
`
    : ''
}`;
}

// ── advanced statistics ──

/**
 * Kalman filter for y_t = β_tᵀx_t + ε, β_t = β_{t−1} + w (random walk). Returns, for each row, the PRIOR β (from rows
 * before it). δ sets the state noise: W = δ ÷ (1 − δ) · I. Measurement variance is estimated online.
 */
export function kalmanBetas(y: readonly number[], X: readonly (readonly number[])[], delta = 1e-4): number[][] {
  const k = X[0]?.length ?? 0;
  let b = new Array<number>(k).fill(0);
  let P: number[][] = Array.from({ length: k }, (_, i) => Array.from({ length: k }, (_, j) => (i === j ? 1 : 0)));
  const w = delta / (1 - delta);
  let ve = 1;
  let seen = 0;
  const out: number[][] = [];
  for (let t = 0; t < y.length; t++) {
    out.push(b.slice());
    const x = X[t];
    // Predict: R = P + W.
    const Rm = P.map((row, i) => row.map((v, j) => v + (i === j ? w * ve : 0)));
    const Rx = Rm.map((row) => row.reduce((a, v, j) => a + v * x[j], 0));
    const yhat = b.reduce((a, v, j) => a + v * x[j], 0);
    const e = y[t] - yhat;
    const Q = x.reduce((a, v, i) => a + v * Rx[i], 0) + ve;
    const K = Rx.map((v) => v / Q);
    b = b.map((v, i) => v + K[i] * e);
    P = Rm.map((row, i) => row.map((v, j) => v - K[i] * Rx[j]));
    seen++;
    // Measurement variance: running mean of squared innovations (floor keeps the filter stable).
    ve = Math.max(1e-9, ve + (e * e - ve) / Math.min(seen, 500));
  }
  return out;
}

/** AR(1) coefficient and half-life (bars) of a series: x_t − μ = φ(x_{t−1} − μ). Infinite when φ ≥ 1. */
export function halfLife(x: readonly number[]): { phi: number; halfLife: number } {
  const n = x.length;
  if (n < 10) return { phi: NaN, halfLife: NaN };
  const m = x.reduce((a, v) => a + v, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 1; i < n; i++) {
    num += (x[i] - m) * (x[i - 1] - m);
    den += (x[i - 1] - m) ** 2;
  }
  const phi = den > 0 ? num / den : NaN;
  return { phi, halfLife: phi > 0 && phi < 1 ? -Math.LN2 / Math.log(phi) : phi <= 0 ? 0 : Infinity };
}

/** Engle–Granger: OLS of log y on log legs (with intercept), ADF(1) t-stat on the residual. MacKinnon 5 % critical values. */
export function engleGranger(y: readonly number[], xs: ReadonlyArray<readonly number[]>): { beta: number[]; t: number; crit: number; coint: boolean; halfLife: number; spread: number[] } {
  const n = y.length;
  const X = y.map((_, i) => [1, ...xs.map((s) => s[i])]);
  const beta = ols(X, y as number[]) ?? [];
  const e = y.map((v, i) => v - X[i].reduce((a, c, j) => a + c * (beta[j] ?? 0), 0));
  // ADF with one lag: Δe_t = γ e_{t−1} + φ Δe_{t−1} + u.
  const rows: number[][] = [];
  const dy: number[] = [];
  for (let i = 2; i < n; i++) {
    rows.push([e[i - 1], e[i - 1] - e[i - 2]]);
    dy.push(e[i] - e[i - 1]);
  }
  const g = ols(rows, dy);
  let t = NaN;
  if (g) {
    const res = dy.map((v, i) => v - rows[i][0] * g[0] - rows[i][1] * g[1]);
    const s2 = res.reduce((a, v) => a + v * v, 0) / Math.max(1, res.length - 2);
    const a11 = rows.reduce((a, r) => a + r[0] * r[0], 0);
    const a12 = rows.reduce((a, r) => a + r[0] * r[1], 0);
    const a22 = rows.reduce((a, r) => a + r[1] * r[1], 0);
    const det = a11 * a22 - a12 * a12;
    const se = det > 0 ? Math.sqrt((s2 * a22) / det) : NaN;
    t = g[0] / se;
  }
  const crit = xs.length >= 2 ? -3.74 : -3.34;
  return { beta, t, crit, coint: t < crit, halfLife: halfLife(e).halfLife, spread: e };
}

/** Lo–MacKinlay variance ratio VR(q) of a return series (< 1 ⇒ mean reversion, > 1 ⇒ momentum) with its z (homoskedastic). */
export function varianceRatio(r: readonly number[], q: number): { vr: number; z: number } {
  const n = r.length;
  if (n < q * 4) return { vr: NaN, z: NaN };
  const m = r.reduce((a, v) => a + v, 0) / n;
  const v1 = r.reduce((a, v) => a + (v - m) ** 2, 0) / (n - 1);
  let vq = 0;
  for (let i = q - 1; i < n; i++) {
    let s = 0;
    for (let j = 0; j < q; j++) s += r[i - j] - m;
    vq += s * s;
  }
  vq /= (n - q + 1) * q;
  const vr = vq / v1;
  const z = (vr - 1) / Math.sqrt((2 * (2 * q - 1) * (q - 1)) / (3 * q * n));
  return { vr, z };
}

const normCdf = (x: number) => {
  // Abramowitz–Stegun 7.1.26.
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) * Math.exp(-(x * x) / 2);
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
};

export interface SaRobust {
  /** t-stat of the mean net per trade. */
  t: number;
  /** Block-bootstrap 95 % interval of the mean net per trade. */
  ci: [number, number];
  /** Deflated Sharpe ratio (Bailey & López de Prado): probability the per-trade Sharpe beats the best of `trials` noise variants. */
  dsr: number;
  /** Net of the first and second half of the trades (walk-forward stability). */
  halves: [number, number];
  /** Share of calendar months with positive net. */
  monthsUp: number;
  months: number;
}

export function robustness(trades: readonly SaTrade[], trials = 1, seed = 1): SaRobust {
  const v = trades.map((t) => t.net);
  const n = v.length;
  if (n < 5) return { t: NaN, ci: [NaN, NaN], dsr: NaN, halves: [NaN, NaN], monthsUp: NaN, months: 0 };
  const m = v.reduce((a, x) => a + x, 0) / n;
  const sd = Math.sqrt(v.reduce((a, x) => a + (x - m) ** 2, 0) / (n - 1));
  const t = sd > 0 ? (m / sd) * Math.sqrt(n) : NaN;
  // Stationary-ish block bootstrap (block 5), 1,000 resamples, deterministic seed.
  let s = seed >>> 0;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const B = 1000;
  const L = Math.min(5, n);
  const means: number[] = [];
  for (let b = 0; b < B; b++) {
    let sum = 0;
    let c = 0;
    while (c < n) {
      const st = Math.floor(rnd() * n);
      for (let j = 0; j < L && c < n; j++, c++) sum += v[(st + j) % n];
    }
    means.push(sum / n);
  }
  means.sort((a, b) => a - b);
  // Deflated Sharpe: skew / kurtosis-adjusted PSR against the expected max Sharpe of `trials` null strategies.
  const sr = sd > 0 ? m / sd : 0;
  const sk = v.reduce((a, x) => a + ((x - m) / (sd || 1)) ** 3, 0) / n;
  const ku = v.reduce((a, x) => a + ((x - m) / (sd || 1)) ** 4, 0) / n;
  const g = 0.5772156649;
  const inv = (p: number) => {
    // Acklam-free quick inverse normal (bisection on normCdf): fine for a few calls.
    let lo = -8;
    let hi = 8;
    for (let i = 0; i < 60; i++) {
      const mid = (lo + hi) / 2;
      if (normCdf(mid) < p) lo = mid;
      else hi = mid;
    }
    return (lo + hi) / 2;
  };
  const sr0 = trials > 1 ? Math.sqrt(1 / (n - 1)) * ((1 - g) * inv(1 - 1 / trials) + g * inv(1 - 1 / (trials * Math.E))) : 0;
  const dsr = normCdf(((sr - sr0) * Math.sqrt(n - 1)) / Math.sqrt(Math.max(1e-9, 1 - sk * sr + ((ku - 1) / 4) * sr * sr)));
  const h = Math.floor(n / 2);
  const byM = new Map<string, number>();
  for (const tr of trades) {
    const d = new Date(tr.t);
    const key = `${d.getUTCFullYear()}-${d.getUTCMonth()}`;
    byM.set(key, (byM.get(key) ?? 0) + tr.net);
  }
  const mv = [...byM.values()];
  return {
    t,
    ci: [means[Math.floor(0.025 * B)], means[Math.floor(0.975 * B)]],
    dsr,
    halves: [v.slice(0, h).reduce((a, x) => a + x, 0), v.slice(h).reduce((a, x) => a + x, 0)],
    monthsUp: mv.filter((x) => x > 0).length / mv.length,
    months: mv.length,
  };
}

// ── Rally catcher: few entries, at the start of a move (the pair's leader says it is coming) ────────────────
//
// Reversion mode takes every big one-bar gap. Rally mode instead looks at the last `look` bars together:
//   move = Σ target return, lead = Σ fair return (what the hedge legs say the target should have done).
// Each side is measured against its own normal range (P(pct) of its earlier |look-bar| sums), because the leader-
// implied move is usually much smaller in bp than the target's own (gold moves more than DXY explains):
//   EARLY    the leader made a big move and the target has done under `lagShare` of a big move its own way (or went
//            the other way): enter with the leader before the target's rally starts.
//   BREAKOUT the target made a big move and the leader agrees (same way, ≥ `confirmShare` of a big leader move).
//   TRAP     the target made a big move and the leader does not back it (under ¼ of a big leader move, or the other
//            way): a rally the pair does not back. No entry; flagged so you do not chase it.
//   FAILED   an entered rally that hit its stop within `trapBars` bars, or before it ran half a big move: a trap,
//            after the fact.
// One rally at a time and a cooldown after each, so a move gives one entry, not one per bar. Walk-forward: the
// percentile uses only earlier bars; entries fill at the next bar's open.

export interface RallyParams {
  /** Bars summed for a move. */
  look: number;
  /** Big-move percentile of the window's |look-bar move|. */
  pct: number;
  /** Window of earlier look-bar moves for the percentile. */
  window: number;
  /** EARLY: the target has moved under this share of a big target move (its own way). */
  lagShare: number;
  /** BREAKOUT: the leader moved at least this share of a big leader move, the same way. */
  confirmShare: number;
  /** Exit when price gives back this share of the best run (after it ran ≥ one big move). */
  giveBack: number;
  /** Exit after this many bars at most. */
  maxHold: number;
  /** A stop inside this many bars (or before running half a big move) marks the rally FAILED (a trap). */
  trapBars: number;
  /** Bars to wait after an exit or a trap before the next event. */
  cooldown: number;
  /** No delay: a signal on the last closed bar is shown at once, entered at that bar's close (≈ the forming bar's
   *  open) instead of waiting for the next bar to close. Earlier bars are unchanged (next-open fills). Off = old setup. */
  noDelay?: boolean;
}

export const RALLY_DEFAULTS: RallyParams = { look: 6, pct: 0.95, window: 400, lagShare: 0.35, confirmShare: 0.5, giveBack: 0.5, maxHold: 48, trapBars: 3, cooldown: 6 };

export interface RallyEvent {
  kind: 'early' | 'breakout' | 'trap';
  /** Bar index (aligned bars) and time of the signal bar; entries fill at the next open. */
  i: number;
  t: number;
  side: 1 | -1;
  /** bp over the look bars: the target's move, the leader-implied move, and each one's big-move threshold. */
  move: number;
  lead: number;
  thr: number;
  thrLead: number;
  entry?: number;
  stop?: number;
  exitI?: number;
  exitT?: number;
  exit?: number;
  why?: 'giveBack' | 'stop' | 'max' | 'open';
  /** Result in bp of the target (after `costBp` round trip), when entered and closed. */
  pnlBp?: number;
  failed?: boolean;
}

export function rallies(y: readonly SBar[], pts: readonly SaPoint[], rp: RallyParams = RALLY_DEFAULTS, costBp = 0): RallyEvent[] {
  const out: RallyEvent[] = [];
  const K = Math.max(1, Math.floor(rp.look));
  const hist: number[] = [];
  const histL: number[] = [];
  let busyUntil = -1;
  for (let j = K - 1; j < pts.length; j++) {
    // A look-bar block must be contiguous bars (no session gap inside).
    const first = pts[j - K + 1];
    const cur = pts[j];
    const contiguous = cur.i - first.i === K - 1;
    let move = 0;
    let lead = 0;
    for (let k = j - K + 1; k <= j; k++) {
      move += pts[k].ry;
      lead += pts[k].fair;
    }
    const ready = hist.length >= Math.min(rp.window, 60);
    const w = ready ? hist.slice(-rp.window).sort((a, b) => a - b) : undefined;
    const wl = ready ? histL.slice(-rp.window).sort((a, b) => a - b) : undefined;
    if (contiguous) {
      hist.push(Math.abs(move));
      histL.push(Math.abs(lead));
    }
    // The newest closed bar has no next bar yet: only the no-delay setup signals on it (entry at its close).
    const edge = cur.i + 1 >= y.length;
    if (!w || !wl || !contiguous || cur.i <= busyUntil || (edge && !rp.noDelay)) continue;
    const thr = percentileLinear(w, rp.pct);
    const thrLead = percentileLinear(wl, rp.pct);
    if (!(thr > 0) || !(thrLead > 0)) continue;
    // In units of a big move: 1 = as big as the P(pct) move.
    const m = move / thr;
    const l = lead / thrLead;
    let kind: RallyEvent['kind'] | undefined;
    let side: 1 | -1 = 1;
    if (Math.abs(l) >= 1 && (m * l <= 0 || Math.abs(m) < rp.lagShare)) {
      kind = 'early';
      side = l > 0 ? 1 : -1;
    } else if (Math.abs(m) >= 1) {
      if (m * l > 0 && Math.abs(l) >= rp.confirmShare) kind = 'breakout';
      else if (m * l <= 0 || Math.abs(l) < 0.25) kind = 'trap';
      side = m > 0 ? 1 : -1;
    }
    if (!kind) continue;
    const ev: RallyEvent = { kind, i: cur.i, t: cur.t, side, move, lead, thr, thrLead };
    out.push(ev);
    if (kind === 'trap') {
      // Wait until the spike has left the look-bar window, so one spike is one trap.
      busyUntil = cur.i + K + rp.cooldown;
      continue;
    }
    // Enter at the next open; stop beyond the look-bar block's extreme against the trade, kept between ¾ and 2 big
    // moves from the entry (a flat block would put it inside one bar's noise, a wild one too far away).
    if (edge) {
      const entry = y[cur.i].c;
      let ext = side > 0 ? Infinity : -Infinity;
      for (let k = first.i; k <= cur.i; k++) ext = side > 0 ? Math.min(ext, y[k].l) : Math.max(ext, y[k].h);
      const dist = Math.min(2 * thr, Math.max(0.75 * thr, side * bp(entry, ext)));
      ev.entry = entry;
      ev.stop = entry * Math.exp((-side * dist) / 1e4);
      ev.why = 'open';
      busyUntil = y.length;
      continue;
    }
    const e = cur.i + 1;
    const entry = y[e].o;
    let ext = side > 0 ? Infinity : -Infinity;
    for (let k = first.i; k <= cur.i; k++) ext = side > 0 ? Math.min(ext, y[k].l) : Math.max(ext, y[k].h);
    const dist = Math.min(2 * thr, Math.max(0.75 * thr, side * bp(entry, ext)));
    const stop = entry * Math.exp((-side * dist) / 1e4);
    ev.entry = entry;
    ev.stop = stop;
    let best = 0;
    let k = e;
    let why: RallyEvent['why'] = 'open';
    let exit = y[y.length - 1].c;
    for (; k < y.length; k++) {
      const b = y[k];
      if (side > 0 ? b.l <= stop : b.h >= stop) {
        why = 'stop';
        exit = side > 0 ? Math.min(stop, b.o) : Math.max(stop, b.o);
        break;
      }
      const run = side * bp(side > 0 ? b.h : b.l, entry);
      best = Math.max(best, run);
      const nowRun = side * bp(b.c, entry);
      if (best >= thr && nowRun <= best * (1 - rp.giveBack)) {
        why = 'giveBack';
        exit = b.c;
        break;
      }
      if (k - e + 1 >= rp.maxHold) {
        why = 'max';
        exit = b.c;
        break;
      }
    }
    if (why === 'open') {
      ev.why = 'open';
      busyUntil = y.length;
      continue;
    }
    const xi = Math.min(k, y.length - 1);
    ev.exitI = xi;
    ev.exitT = y[xi].t;
    ev.exit = exit;
    ev.why = why;
    ev.pnlBp = side * bp(exit, entry) - costBp;
    ev.failed = why === 'stop' && (xi - e < rp.trapBars || best < 0.5 * thr);
    busyUntil = xi + rp.cooldown;
  }
  return out;
}

export interface RallyStats {
  n: number;
  win: number;
  avgBp: number;
  netBp: number;
  traps: number;
  failed: number;
  early: number;
  breakout: number;
}

export function rallyStats(ev: readonly RallyEvent[]): RallyStats {
  const done = ev.filter((e) => e.pnlBp !== undefined);
  const net = done.reduce((a, e) => a + e.pnlBp!, 0);
  return {
    n: done.length,
    win: done.length ? done.filter((e) => e.pnlBp! > 0).length / done.length : NaN,
    avgBp: done.length ? net / done.length : NaN,
    netBp: net,
    traps: ev.filter((e) => e.kind === 'trap').length,
    failed: done.filter((e) => e.failed).length,
    early: ev.filter((e) => e.kind === 'early').length,
    breakout: ev.filter((e) => e.kind === 'breakout').length,
  };
}
