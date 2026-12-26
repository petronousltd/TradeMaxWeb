/**
 * Stat Solo — Stat Arb's statistics on ONE market, no second leg: where its fair price is, how far price has
 * stretched from it, whether this market is currently mean-reverting or trending, where the stop liquidity sits,
 * where big passive orders absorbed flow, and which sweeps turned into traps. Every signal is backtested
 * walk-forward on the same bars (entry at the next bar's open, costs deducted), so each one carries its own record.
 *
 * Fair price (causal, bar i uses bars ≤ i):
 *   · Kalman local-level filter on the close (process noise = q × the variance of 1-bar changes), its residual
 *     `close − fair` and the rolling z-score of that residual over `N` bars;
 *   · session VWAP (UTC day) with ±1σ / ±2σ bands;
 *   · volume profile of the last `profileBars` bars (POC, 70 % value area).
 * Regime (trailing `regimeBars`): variance ratio VR(q) of log returns (VR < 1 = reverting, > 1 = trending) and the
 * half-life of the residual (AR(1)). Fading stretches is only allowed while the market is not trending.
 * Liquidity: confirmed swing highs / lows clustered within `poolTolAtr` ATR. Two or more touches = a stop pool
 * (buy-side above highs, sell-side below lows); its record says how often pools like it were swept within
 * `sweepBars` bars. Book walls (optional, live order book only) are resting sizes ≥ `wallMult` × the median.
 * Absorption: volume in the top `absVolPct` with a range in the bottom `absRangePct` of the trailing window —
 * heavy flow that did not move price. Its side comes from delta (sellers absorbed = buyers defending).
 * Trap: a bar that runs through an unswept pool and closes back inside it (delta against the run = confirmed).
 *
 * Signals only — research and paper tracking. Nothing here sends an order.
 */
import { findPivots } from '../core/swings';
import { atr, sessionVwap } from './library';
import { halfLife, varianceRatio } from './statArb';

export interface SoloBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  /** Volume (0 when the venue has none). */
  v: number;
  /** Buy − sell volume (exact or estimated, 0 when unknown). */
  delta: number;
}

export interface SoloParams {
  /** Kalman process-noise ratio: small = smoother fair price. */
  q: number;
  /** Z-score window (bars). */
  N: number;
  entryZ: number;
  /** Exit when |z| falls back to this (toward fair). */
  exitZ: number;
  /** Stop when |z| stretches to this. */
  stopZ: number;
  maxHold: number;
  /** Trap target: reward ÷ risk from the sweep wick (traps exit here, not at fair). */
  trapRR: number;
  /** Round-trip cost, basis points of price. */
  costBps: number;
  regimeBars: number;
  /** Variance-ratio horizon. */
  vrQ: number;
  /** VR above this = trending: no fades. */
  trendVr: number;
  pivot: number;
  poolTolAtr: number;
  sweepBars: number;
  profileBars: number;
  absWindow: number;
  absVolPct: number;
  absRangePct: number;
  wallMult: number;
}

export const SOLO_DEFAULTS: SoloParams = {
  q: 0.05,
  N: 100,
  entryZ: 2,
  exitZ: 0.25,
  stopZ: 3.5,
  maxHold: 60,
  trapRR: 2,
  costBps: 2,
  regimeBars: 300,
  vrQ: 8,
  trendVr: 1.15,
  pivot: 3,
  poolTolAtr: 0.15,
  sweepBars: 50,
  profileBars: 300,
  absWindow: 100,
  absVolPct: 0.85,
  absRangePct: 0.3,
  wallMult: 3,
};

export type SoloRegime = 'reverting' | 'trending' | 'random' | 'unknown';
export type SoloKind = 'fade' | 'trap';

export interface SoloPool {
  price: number;
  side: 'buy-side' | 'sell-side';
  touches: number;
  /** Bar index of the first and last touch. */
  first: number;
  last: number;
  /** Bar index where it was swept, if it was. */
  sweptAt?: number;
}

export interface SoloAbsorption {
  i: number;
  t: number;
  price: number;
  /** 'buyers' = sellers were absorbed (support); 'sellers' = buyers absorbed (resistance). */
  defender: 'buyers' | 'sellers';
  volume: number;
}

export interface SoloWall {
  price: number;
  size: number;
  side: 'bid' | 'ask';
  /** Size ÷ median resting size. */
  mult: number;
}

export interface SoloTrade {
  kind: SoloKind;
  side: 1 | -1;
  /** Signal bar index (entry at the next bar's open). */
  i: number;
  t: number;
  entry: number;
  exitI: number;
  exitT: number;
  exit: number;
  /** Net return after costs, basis points. */
  netBps: number;
  bars: number;
  why: 'fair' | 'target' | 'stop' | 'time' | 'end';
  /** Trap level (for trap trades). */
  level?: number;
}

export interface SoloStats {
  n: number;
  hit: number;
  avgBps: number;
  pf: number;
  avgBars: number;
}

export interface SoloSignal {
  kind: SoloKind;
  side: 1 | -1;
  /** Price levels for the plan. */
  entry: number;
  stop: number;
  target1: number;
  target2?: number;
  why: string;
  stats: SoloStats;
}

export interface SoloResult {
  p: SoloParams;
  n: number;
  fair: number[];
  resid: number[];
  z: number[];
  vwap: number[];
  vwapSd: number[];
  atr: number[];
  poc?: number;
  vah?: number;
  val?: number;
  regime: SoloRegime;
  vr: number;
  halfLife: number;
  pools: SoloPool[];
  /** Share of past pools swept within `sweepBars` (undefined with < 5 matured pools). */
  poolSweepRate?: number;
  absorption: SoloAbsorption[];
  walls: SoloWall[];
  trades: SoloTrade[];
  stats: { fade: SoloStats; trap: SoloStats; all: SoloStats };
  /** A signal on the newest bar (enter at the next open), if any. */
  signal?: SoloSignal;
  last: { price: number; fair: number; z: number; vwap: number; premium: 'premium' | 'discount' | 'fair' };
}

const mean = (a: readonly number[]) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : NaN);

/** Kalman local-level filter: fair[i] uses closes ≤ i. Noise from the variance of the first `warm` 1-bar changes. */
export function kalmanFair(close: readonly number[], q: number, warm = 50): number[] {
  const n = close.length;
  const out = new Array<number>(n).fill(NaN);
  if (!n) return out;
  const d: number[] = [];
  for (let i = 1; i < Math.min(n, warm + 1); i++) d.push(close[i] - close[i - 1]);
  const m = mean(d);
  const varD = d.length > 1 ? d.reduce((s, v) => s + (v - m) ** 2, 0) / (d.length - 1) : (close[0] * 1e-4) ** 2;
  const R = Math.max(varD, 1e-18);
  const Q = Math.max(q, 1e-6) * R;
  let x = close[0];
  let P = R;
  out[0] = x;
  for (let i = 1; i < n; i++) {
    P += Q;
    const K = P / (P + R);
    x += K * (close[i] - x);
    P *= 1 - K;
    out[i] = x;
  }
  return out;
}

/** Rolling z-score of `x` over `N` bars ending at i (needs N/2 finite values). */
export function rollingZ(x: readonly number[], N: number): number[] {
  const n = x.length;
  const out = new Array<number>(n).fill(NaN);
  let s = 0;
  let s2 = 0;
  let k = 0;
  for (let i = 0; i < n; i++) {
    const v = x[i];
    if (Number.isFinite(v)) {
      s += v;
      s2 += v * v;
      k++;
    }
    const o = i - N;
    if (o >= 0 && Number.isFinite(x[o])) {
      s -= x[o];
      s2 -= x[o] * x[o];
      k--;
    }
    if (k >= Math.max(10, N / 2) && Number.isFinite(v)) {
      const m = s / k;
      const sd = Math.sqrt(Math.max(0, s2 / k - m * m));
      out[i] = sd > 0 ? (v - m) / sd : 0;
    }
  }
  return out;
}

/** Volume profile of bars [from, to]: each bar's volume spread evenly over its range, `bins` rows. */
export function profileLevels(bars: readonly SoloBar[], from: number, to: number, bins = 60, pct = 0.7): { poc: number; vah: number; val: number } | undefined {
  let lo = Infinity;
  let hi = -Infinity;
  let tot = 0;
  for (let i = Math.max(0, from); i <= to; i++) {
    lo = Math.min(lo, bars[i].l);
    hi = Math.max(hi, bars[i].h);
    tot += bars[i].v;
  }
  if (!(hi > lo) || !(tot > 0)) return undefined;
  const w = (hi - lo) / bins;
  const vol = new Array<number>(bins).fill(0);
  for (let i = Math.max(0, from); i <= to; i++) {
    const b = bars[i];
    if (!(b.v > 0)) continue;
    const a = Math.min(bins - 1, Math.floor((b.l - lo) / w));
    const z = Math.min(bins - 1, Math.floor((b.h - lo) / w));
    for (let r = a; r <= z; r++) vol[r] += b.v / (z - a + 1);
  }
  let pocR = 0;
  for (let r = 1; r < bins; r++) if (vol[r] > vol[pocR]) pocR = r;
  let up = pocR;
  let dn = pocR;
  let acc = vol[pocR];
  while (acc < pct * tot && (up < bins - 1 || dn > 0)) {
    const nu = up < bins - 1 ? vol[up + 1] : -1;
    const nd = dn > 0 ? vol[dn - 1] : -1;
    if (nu >= nd) acc += vol[++up];
    else acc += vol[--dn];
  }
  return { poc: lo + (pocR + 0.5) * w, vah: lo + (up + 1) * w, val: lo + dn * w };
}

/** Stop pools from confirmed pivots (a pivot counts only `pivot` bars after it). */
export function findPools(bars: readonly SoloBar[], atrV: readonly number[], p: Pick<SoloParams, 'pivot' | 'poolTolAtr'>): SoloPool[] {
  const n = bars.length;
  const piv = findPivots(
    bars.map((b) => b.h),
    bars.map((b) => b.l),
    p.pivot,
  );
  // Causal, bar by bar: a pivot joins a pool only once it is confirmed (index + pivot bars), sweeps are checked on
  // each bar for pools already confirmed, and a swept pool is frozen. So a pool's touches and price at its sweep never
  // depend on later bars (the old version merged every pivot first and could count a touch from after the sweep).
  const pools: SoloPool[] = [];
  const order = [...piv].sort((x, y) => x.index - y.index);
  let k = 0;
  for (let i = 0; i < n; i++) {
    for (const q of pools) {
      if (q.sweptAt !== undefined || q.last + p.pivot >= i) continue;
      if (q.side === 'buy-side' ? bars[i].h > q.price : bars[i].l < q.price) q.sweptAt = i;
    }
    while (k < order.length && order[k].index + p.pivot <= i) {
      const pv = order[k++];
      const tol = (Number.isFinite(atrV[pv.index]) ? atrV[pv.index] : bars[pv.index].h - bars[pv.index].l) * p.poolTolAtr;
      const side = pv.kind === 'high' ? 'buy-side' : 'sell-side';
      const hit = pools.find((q) => q.side === side && q.sweptAt === undefined && Math.abs(q.price - pv.price) <= tol);
      if (hit) {
        hit.price = side === 'buy-side' ? Math.max(hit.price, pv.price) : Math.min(hit.price, pv.price);
        hit.touches++;
        hit.last = pv.index;
      } else pools.push({ price: pv.price, side, touches: 1, first: pv.index, last: pv.index });
    }
  }
  return pools.filter((q) => q.touches >= 2);
}

/** Order-book walls: resting sizes ≥ mult × the median of the book. */
export function bookWalls(levels: ReadonlyArray<{ price: number; size: number; side: 'bid' | 'ask' }>, mult: number): SoloWall[] {
  const sizes = levels.map((l) => l.size).filter((s) => s > 0).sort((a, b) => a - b);
  if (sizes.length < 5) return [];
  const med = sizes[Math.floor(sizes.length / 2)];
  return levels
    .filter((l) => l.size >= mult * med)
    .map((l) => ({ ...l, mult: l.size / med }))
    .sort((a, b) => b.size - a.size)
    .slice(0, 8);
}

function statsOf(t: readonly SoloTrade[]): SoloStats {
  const n = t.length;
  if (!n) return { n: 0, hit: NaN, avgBps: NaN, pf: NaN, avgBars: NaN };
  const win = t.filter((x) => x.netBps > 0);
  const gw = win.reduce((s, x) => s + x.netBps, 0);
  const gl = -t.filter((x) => x.netBps <= 0).reduce((s, x) => s + x.netBps, 0);
  return { n, hit: win.length / n, avgBps: mean(t.map((x) => x.netBps)), pf: gl > 0 ? gw / gl : gw > 0 ? Infinity : NaN, avgBars: mean(t.map((x) => x.bars)) };
}

const pctRank = (win: readonly number[], v: number) => {
  let k = 0;
  for (const x of win) if (x < v) k++;
  return win.length ? k / win.length : NaN;
};

/** Full single-asset analysis. Causal for every per-bar series and for the backtest. */
export function analyzeSolo(bars: readonly SoloBar[], params: Partial<SoloParams> = {}, book?: ReadonlyArray<{ price: number; size: number; side: 'bid' | 'ask' }>): SoloResult | undefined {
  const p = { ...SOLO_DEFAULTS, ...params };
  const n = bars.length;
  if (n < Math.max(60, p.N + 10)) return undefined;
  const close = bars.map((b) => b.c);
  const fair = kalmanFair(close, p.q);
  const resid = close.map((c, i) => c - fair[i]);
  const z = rollingZ(resid, p.N);
  const vw = sessionVwap(
    bars.map((b) => (b.h + b.l + b.c) / 3),
    bars.map((b) => b.v),
    bars.map((b) => Math.floor(b.t / 86_400_000)),
  );
  const atrV = atr({ time: bars.map((b) => b.t), open: bars.map((b) => b.o), high: bars.map((b) => b.h), low: bars.map((b) => b.l), close, volume: bars.map((b) => b.v), delta: bars.map((b) => b.delta) }, 14);
  const lr: number[] = [];
  for (let i = 1; i < n; i++) lr.push(Math.log(close[i] / close[i - 1]));

  // Regime per bar (trailing window, every 5 bars for speed) and now.
  const regimeAt = new Array<SoloRegime>(n).fill('unknown');
  let cur: SoloRegime = 'unknown';
  for (let i = p.regimeBars; i < n; i++) {
    if ((i - p.regimeBars) % 5 === 0) {
      const { vr } = varianceRatio(lr.slice(i - p.regimeBars, i), p.vrQ);
      cur = !Number.isFinite(vr) ? 'unknown' : vr > p.trendVr ? 'trending' : vr < 0.9 ? 'reverting' : 'random';
    }
    regimeAt[i] = cur;
  }
  const tail = lr.slice(-p.regimeBars);
  const vrNow = varianceRatio(tail, p.vrQ).vr;
  const hl = halfLife(resid.slice(-p.regimeBars).filter(Number.isFinite)).halfLife;
  const regime: SoloRegime = !Number.isFinite(vrNow) ? 'unknown' : vrNow > p.trendVr ? 'trending' : vrNow < 0.9 ? 'reverting' : 'random';

  const pools = findPools(bars, atrV, p);
  const matured = pools.filter((q) => q.last + p.pivot + p.sweepBars < n);
  const poolSweepRate = matured.length >= 5 ? matured.filter((q) => q.sweptAt !== undefined && q.sweptAt - q.last <= p.sweepBars + p.pivot).length / matured.length : undefined;

  // Absorption (trailing percentiles of volume and range).
  const absorption: SoloAbsorption[] = [];
  const hasVol = bars.some((b) => b.v > 0);
  if (hasVol)
    for (let i = p.absWindow; i < n; i++) {
      const b = bars[i];
      const vols: number[] = [];
      const rngs: number[] = [];
      for (let j = i - p.absWindow; j < i; j++) {
        vols.push(bars[j].v);
        rngs.push(bars[j].h - bars[j].l);
      }
      if (pctRank(vols, b.v) >= p.absVolPct && pctRank(rngs, b.h - b.l) <= p.absRangePct) {
        const defender = b.delta < 0 ? 'buyers' : b.delta > 0 ? 'sellers' : b.c >= (b.h + b.l) / 2 ? 'buyers' : 'sellers';
        absorption.push({ i, t: b.t, price: defender === 'buyers' ? b.l : b.h, defender, volume: b.v });
      }
    }

  // Walk-forward backtest: fades of |z| ≥ entryZ outside trends, and sweep-and-reclaim traps.
  const trades: SoloTrade[] = [];
  const cost = p.costBps;
  const run = (kind: SoloKind, side: 1 | -1, i: number, level?: number, stopPx?: number): number => {
    if (i + 1 >= n) return i;
    const entry = bars[i + 1].o;
    let j = i + 1;
    let why: SoloTrade['why'] = 'end';
    let exit = bars[n - 1].c;
    const target = kind === 'trap' && stopPx !== undefined ? entry + side * p.trapRR * Math.abs(entry - stopPx) : undefined;
    for (; j < n; j++) {
      const b = bars[j];
      if (stopPx !== undefined && (side > 0 ? b.l <= stopPx : b.h >= stopPx)) {
        why = 'stop';
        exit = side > 0 ? Math.min(b.o, stopPx) : Math.max(b.o, stopPx); // a gap fills at the open
        break;
      }
      if (target !== undefined) {
        if (side > 0 ? b.h >= target : b.l <= target) {
          why = 'target';
          exit = target;
          break;
        }
        if (j - i >= p.maxHold) {
          why = 'time';
          exit = b.c;
          break;
        }
        continue;
      }
      const zj = z[j];
      if (Number.isFinite(zj) && (side > 0 ? zj >= -p.exitZ : zj <= p.exitZ)) {
        why = 'fair';
        exit = b.c;
        break;
      }
      if (stopPx === undefined && Number.isFinite(zj) && Math.abs(zj) >= p.stopZ && Math.sign(zj) === -side) {
        why = 'stop';
        exit = b.c;
        break;
      }
      if (j - i >= p.maxHold) {
        why = 'time';
        exit = b.c;
        break;
      }
    }
    j = Math.min(j, n - 1);
    trades.push({ kind, side, i, t: bars[i].t, entry, exitI: j, exitT: bars[j].t, exit, netBps: side * ((exit - entry) / entry) * 1e4 - cost, bars: j - i, why, level });
    return j;
  };
  /** The setup on bar i, if any (trap first: a reclaim beats a plain stretch). */
  const setupAt = (i: number): { kind: SoloKind; side: 1 | -1; level?: number; stopPx?: number } | undefined => {
    const b = bars[i];
    const a = atrV[i] || 0;
    for (const q of pools) {
      if (q.sweptAt !== i || q.last + p.pivot >= i) continue;
      if (q.side === 'sell-side' && b.c > q.price) return { kind: 'trap', side: 1, level: q.price, stopPx: b.l - a * 0.1 };
      if (q.side === 'buy-side' && b.c < q.price) return { kind: 'trap', side: -1, level: q.price, stopPx: b.h + a * 0.1 };
    }
    const zi = z[i];
    const zp = z[i - 1];
    // Fades only once the regime is measured and not trending.
    if (!Number.isFinite(zi) || regimeAt[i] === 'trending' || regimeAt[i] === 'unknown') return undefined;
    if (zi <= -p.entryZ && !(zp <= -p.entryZ)) return { kind: 'fade', side: 1 };
    if (zi >= p.entryZ && !(zp >= p.entryZ)) return { kind: 'fade', side: -1 };
    return undefined;
  };
  let busyTill = -1;
  for (let i = Math.max(p.N, p.pivot * 2 + 2); i < n - 1; i++) {
    if (i <= busyTill) continue;
    const s = setupAt(i);
    if (s) busyTill = run(s.kind, s.side, i, s.level, s.stopPx);
  }
  const fadeT = trades.filter((t) => t.kind === 'fade');
  const trapT = trades.filter((t) => t.kind === 'trap');
  const stats = { fade: statsOf(fadeT), trap: statsOf(trapT), all: statsOf(trades) };

  const L = n - 1;
  const lastB = bars[L];
  const poc = profileLevels(bars, n - p.profileBars, L);
  const sd = vw.sd[L];
  const vNow = vw.vwap[L];
  const zL = z[L];
  const premium = Number.isFinite(zL) ? (zL >= 1 ? 'premium' : zL <= -1 ? 'discount' : 'fair') : 'fair';

  // Live signal on the newest closed bar.
  let signal: SoloSignal | undefined;
  const live = busyTill < L ? setupAt(L) : undefined;
  if (live) {
    const a = atrV[L] || lastB.h - lastB.l;
    const sdR = Math.sqrt(Math.max(0, mean(resid.slice(-p.N).map((x) => x * x))));
    const stop = live.stopPx ?? fair[L] - live.side * p.stopZ * sdR;
    const beyond = [vNow, poc?.poc].filter((x): x is number => x !== undefined && Number.isFinite(x) && (live.side > 0 ? x > fair[L] : x < fair[L]));
    signal = {
      kind: live.kind,
      side: live.side,
      entry: lastB.c,
      stop: Number.isFinite(stop) ? stop : lastB.c - live.side * a,
      target1: live.kind === 'trap' && live.stopPx !== undefined ? lastB.c + live.side * p.trapRR * Math.abs(lastB.c - live.stopPx) : fair[L],
      target2: beyond.length ? (live.side > 0 ? Math.min(...beyond) : Math.max(...beyond)) : undefined,
      why: live.kind === 'trap' ? `${live.side > 0 ? 'Sell-side' : 'Buy-side'} pool swept and reclaimed` : `Price ${Math.abs(zL).toFixed(1)}σ ${live.side > 0 ? 'below' : 'above'} fair in a ${regimeAt[L]} market`,
      stats: live.kind === 'trap' ? stats.trap : stats.fade,
    };
  }
  const walls = book ? bookWalls(book, p.wallMult) : [];
  return {
    p,
    n,
    fair,
    resid,
    z,
    vwap: vw.vwap,
    vwapSd: vw.sd,
    atr: atrV,
    poc: poc?.poc,
    vah: poc?.vah,
    val: poc?.val,
    regime,
    vr: vrNow,
    halfLife: hl,
    pools,
    poolSweepRate,
    absorption: absorption.slice(-40),
    walls,
    trades,
    stats,
    signal,
    last: { price: lastB.c, fair: fair[L], z: zL, vwap: Number.isFinite(sd) ? vNow : NaN, premium },
  };
}
