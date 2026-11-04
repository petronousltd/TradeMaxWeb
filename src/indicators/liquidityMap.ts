/**
 * Liquidity Map: where resting liquidity sits, and which pool price is likely to reach first.
 *
 * Pools (all causal: a bar only sees bars up to its own close)
 *  - Swing pools: fractal highs / lows confirmed `swingLen` bars later. Above a high sit buy stops (shorts' stops,
 *    breakout buys) = buy-side liquidity; below a low, sell stops = sell-side liquidity.
 *  - Equal highs / lows: a new swing within `eqTolAtr` × ATR of an untaken pool merges into it — stops stack there,
 *    so its strength grows (touches).
 *  - Prior day / week high / low (UTC day / week): the most watched stop levels.
 * A pool is taken when a bar trades through it: a wick through that closes back inside is a sweep (stop run), a close
 * beyond is a break. Taken pools leave the map.
 *
 * Next draw on liquidity: from the nearest untaken pool above (du ATR away) and below (dd ATR), the probability that
 * price reaches the upper one first. A random walk gives P(up first) = dd / (du + dd), i.e. logit = ln(dd / du): the
 * nearer pool wins more often for no reason other than distance. The model adds pool strength, trend, the side swept
 * last and recent displacement on top of that baseline; weights are fitted per asset class by
 * scripts/liquidityStudy.ts (liquidityDraw.json) and the chart shows the tested hit rate next to the distance-only
 * baseline, so the forecast is never presented as better than it tested.
 */
import type { ExpBar } from './expansion';

export type PoolSide = 'buy' | 'sell';
export type PoolKind = 'swing' | 'equal' | 'pdh' | 'pdl' | 'pwh' | 'pwl';

export interface Pool {
  id: number;
  /** 'buy' = buy-side liquidity (stops above a high), 'sell' = sell-side (below a low). */
  side: PoolSide;
  price: number;
  kind: PoolKind;
  /** 1 for a plain swing; grows with equal touches; prior-day / -week levels start higher (more widely watched). */
  strength: number;
  touches: number;
  /** Bar time the pool became known. */
  born: number;
}

export interface Sweep {
  pool: Pool;
  t: number;
  /** 'sweep' = wick through and close back inside (stop run); 'break' = close beyond. */
  how: 'sweep' | 'break';
}

export interface LiquidityParams {
  /** Bars each side of a fractal swing. */
  swingLen: number;
  /** Equal-level tolerance, × ATR. */
  eqTolAtr: number;
  /** Pools kept per side (weakest, then oldest, dropped). */
  maxPools: number;
  /** Include prior day / week high / low. */
  periodLevels: boolean;
}

export const DEFAULT_LIQ_PARAMS: LiquidityParams = { swingLen: 3, eqTolAtr: 0.15, maxPools: 40, periodLevels: true };

const DAY = 86_400_000;
const WEEK0 = 4 * DAY; // 1970-01-05 was a Monday

export class LiquidityEngine {
  readonly pools: Pool[] = [];
  readonly sweeps: Sweep[] = [];
  /** Pools taken by the most recent push() (unaffected by the trimming of `sweeps`). */
  lastSweeps: Sweep[] = [];
  readonly bars: ExpBar[] = [];
  atr = NaN;
  private ema = NaN;
  private nextId = 1;
  private day?: { key: number; h: number; l: number };
  private week?: { key: number; h: number; l: number };

  constructor(readonly params: LiquidityParams = DEFAULT_LIQ_PARAMS) {}

  /** Adds one closed bar. */
  push(b: ExpBar): void {
    this.lastSweeps = [];
    const prev = this.bars[this.bars.length - 1];
    this.bars.push(b);
    if (this.bars.length > 5000) this.bars.splice(0, 1000);
    const tr = prev ? Math.max(b.h - b.l, Math.abs(b.h - prev.c), Math.abs(b.l - prev.c)) : b.h - b.l;
    this.atr = Number.isFinite(this.atr) ? this.atr + (tr - this.atr) / 14 : tr;
    this.ema = Number.isFinite(this.ema) ? this.ema + ((b.c - this.ema) * 2) / 51 : b.c;

    // 1. Pools taken by this bar.
    for (let i = this.pools.length - 1; i >= 0; i--) {
      const p = this.pools[i];
      if (p.born >= b.t) continue;
      const hit = p.side === 'buy' ? b.h > p.price : b.l < p.price;
      if (!hit) continue;
      const how = p.side === 'buy' ? (b.c > p.price ? 'break' : 'sweep') : b.c < p.price ? 'break' : 'sweep';
      const sw: Sweep = { pool: p, t: b.t, how };
      this.sweeps.push(sw);
      this.lastSweeps.push(sw);
      this.pools.splice(i, 1);
    }
    if (this.sweeps.length > 500) this.sweeps.splice(0, 100);

    // 2. Prior day / week levels (become pools when the period rolls over).
    if (this.params.periodLevels) {
      const dk = Math.floor(b.t / DAY);
      const wk = Math.floor((b.t - WEEK0) / (7 * DAY));
      if (this.day && this.day.key !== dk) {
        this.add('buy', this.day.h, 'pdh', 2, b.t);
        this.add('sell', this.day.l, 'pdl', 2, b.t);
      }
      if (this.week && this.week.key !== wk) {
        this.add('buy', this.week.h, 'pwh', 3, b.t);
        this.add('sell', this.week.l, 'pwl', 3, b.t);
      }
      this.day = this.day && this.day.key === dk ? { key: dk, h: Math.max(this.day.h, b.h), l: Math.min(this.day.l, b.l) } : { key: dk, h: b.h, l: b.l };
      this.week = this.week && this.week.key === wk ? { key: wk, h: Math.max(this.week.h, b.h), l: Math.min(this.week.l, b.l) } : { key: wk, h: b.h, l: b.l };
    }

    // 3. Fractal swing confirmed now (the bar swingLen bars back), if price has not traded through it since.
    const k = this.params.swingLen;
    const n = this.bars.length;
    if (n >= 2 * k + 1) {
      const c = this.bars[n - 1 - k];
      let isHigh = true;
      let isLow = true;
      for (let j = n - 1 - 2 * k; j < n; j++) {
        if (j === n - 1 - k) continue;
        if (this.bars[j].h >= c.h) isHigh = false;
        if (this.bars[j].l <= c.l) isLow = false;
      }
      if (isHigh) this.add('buy', c.h, 'swing', 1, b.t);
      if (isLow) this.add('sell', c.l, 'swing', 1, b.t);
    }
  }

  private add(side: PoolSide, price: number, kind: PoolKind, strength: number, t: number): void {
    const last = this.bars[this.bars.length - 1];
    // A level price already trades beyond is not resting liquidity any more.
    if (last && (side === 'buy' ? last.c >= price : last.c <= price)) return;
    const tol = (Number.isFinite(this.atr) ? this.atr : 0) * this.params.eqTolAtr;
    const same = this.pools.find((p) => p.side === side && Math.abs(p.price - price) <= tol);
    if (same) {
      // Equal highs / lows: stops stack at one level.
      same.touches++;
      same.strength += strength;
      if (same.kind === 'swing' && kind === 'swing') same.kind = 'equal';
      else if (kind !== 'swing') same.kind = kind;
      same.price = side === 'buy' ? Math.max(same.price, price) : Math.min(same.price, price);
      return;
    }
    this.pools.push({ id: this.nextId++, side, price, kind, strength, touches: 1, born: t });
    const mine = this.pools.filter((p) => p.side === side);
    if (mine.length > this.params.maxPools) {
      const drop = mine.reduce((a, p) => (p.strength < a.strength || (p.strength === a.strength && p.born < a.born) ? p : a));
      this.pools.splice(this.pools.indexOf(drop), 1);
    }
  }

  /** Nearest untaken pool above / below `price`. */
  nearest(price: number): { above?: Pool; below?: Pool } {
    let above: Pool | undefined;
    let below: Pool | undefined;
    for (const p of this.pools) {
      if (p.side === 'buy' && p.price > price && (!above || p.price < above.price)) above = p;
      if (p.side === 'sell' && p.price < price && (!below || p.price > below.price)) below = p;
    }
    return { above, below };
  }

  /** Features of the next-draw model at the last bar's close (undefined until both sides have a pool). */
  drawFeatures(): DrawFeatures | undefined {
    const b = this.bars[this.bars.length - 1];
    if (!b || !(this.atr > 0)) return undefined;
    const { above, below } = this.nearest(b.c);
    if (!above || !below) return undefined;
    const du = (above.price - b.c) / this.atr;
    const dd = (b.c - below.price) / this.atr;
    if (!(du > 0) || !(dd > 0)) return undefined;
    const last = this.sweeps[this.sweeps.length - 1];
    const recent = last && this.bars.length >= 20 && last.t >= this.bars[this.bars.length - 20].t ? last : undefined;
    const back = this.bars[Math.max(0, this.bars.length - 11)];
    const clip = (x: number, m: number) => Math.max(-m, Math.min(m, x));
    return {
      above,
      below,
      du,
      dd,
      x: [
        Math.log(dd / du),
        Math.log(above.strength / below.strength),
        clip((b.c - this.ema) / this.atr, 5),
        recent ? (recent.pool.side === 'sell' ? 1 : -1) * (recent.how === 'sweep' ? 1 : 0.5) : 0,
        clip((b.c - back.c) / this.atr, 6),
      ],
    };
  }
}

export interface DrawFeatures {
  above: Pool;
  below: Pool;
  /** Distances in ATR. */
  du: number;
  dd: number;
  /** [ln(dd/du), ln(strength ratio), trend vs EMA50 (ATR), last sweep side (+1 = sell-side swept), 10-bar displacement (ATR)]. */
  x: number[];
}

export const DRAW_FEATURE_NAMES = ['distance ln(dd/du)', 'strength ln(sU/sD)', 'trend vs EMA50', 'last sweep side', '10-bar displacement'];

export interface DrawModel {
  /** Logistic weights for DrawFeatures.x. */
  w: number[];
  b: number;
}

/** P(the upper pool is reached first): the fitted model, or the distance-only baseline without one. */
export function drawProbability(f: DrawFeatures, m?: DrawModel): number {
  const z = m ? m.b + m.w.reduce((a, w, i) => a + w * (f.x[i] ?? 0), 0) : f.x[0];
  return 1 / (1 + Math.exp(-z));
}

/** Distance-only (random walk) probability: dd / (du + dd). */
export function baselineProbability(f: DrawFeatures): number {
  return f.dd / (f.du + f.dd);
}

/**
 * Which pool is hit first after bar i, within `horizon` bars: 1 = upper, 0 = lower, undefined = neither, or both
 * inside one bar (order unknown).
 */
export function firstTouch(bars: readonly ExpBar[], i: number, up: number, down: number, horizon: number): 0 | 1 | undefined {
  for (let j = i + 1; j < Math.min(bars.length, i + 1 + horizon); j++) {
    const u = bars[j].h >= up;
    const d = bars[j].l <= down;
    if (u && d) return undefined;
    if (u) return 1;
    if (d) return 0;
  }
  return undefined;
}

// ───────────────────────────── Order-book liquidity ─────────────────────────────

export interface BookColumn {
  ts: number;
  /** row → resting size. */
  liquidity: Map<number, number>;
  bestBid?: number;
  bestAsk?: number;
}

export interface BookPool {
  lo: number;
  hi: number;
  side: 'bid' | 'ask';
  /** Average resting size while shown. */
  size: number;
  /** Share of sampled time the level was in the book (flashed / pulled walls score low). */
  persistence: number;
  /** Time-weighted size relative to the median level. */
  score: number;
}

/**
 * Resting-order zones from the heatmap history: levels whose time-weighted size (average size × share of samples it
 * was shown) stands out from the median level by `minScore`×, shown at least `minPersistence` of the time, merged
 * across adjacent rows. Persistence is what separates real liquidity from walls that flash and get pulled.
 */
export function bookPools(cols: readonly BookColumn[], rowSize: number, sinceTs: number, minScore = 3, minPersistence = 0.5): BookPool[] {
  const use = cols.filter((c) => c.ts >= sinceTs);
  if (use.length < 5) return [];
  const sum = new Map<number, number>();
  const seen = new Map<number, number>();
  for (const c of use)
    for (const [r, s] of c.liquidity)
      if (s > 0) {
        sum.set(r, (sum.get(r) ?? 0) + s);
        seen.set(r, (seen.get(r) ?? 0) + 1);
      }
  const lc = use[use.length - 1];
  const mid = lc.bestBid !== undefined && lc.bestAsk !== undefined ? (lc.bestBid + lc.bestAsk) / 2 : lc.bestBid ?? lc.bestAsk;
  if (mid === undefined) return [];
  const rows = [...sum.keys()];
  const weight = (r: number) => (sum.get(r) ?? 0) / use.length;
  const sorted = rows.map(weight).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] || 1e-12;
  const hot = rows.filter((r) => weight(r) / median >= minScore && (seen.get(r) ?? 0) / use.length >= minPersistence).sort((a, b) => a - b);
  const out: BookPool[] = [];
  for (const r of hot) {
    const price = Number((r * rowSize).toFixed(10));
    const side: 'bid' | 'ask' = price < mid ? 'bid' : 'ask';
    const persistence = (seen.get(r) ?? 0) / use.length;
    const size = (sum.get(r) ?? 0) / (seen.get(r) ?? 1);
    const score = weight(r) / median;
    const last = out[out.length - 1];
    if (last && last.side === side && price - last.hi <= rowSize * 1.01) {
      last.hi = price;
      last.size = Math.max(last.size, size);
      last.persistence = Math.max(last.persistence, persistence);
      last.score = Math.max(last.score, score);
    } else out.push({ lo: price, hi: price, side, size, persistence, score });
  }
  return out;
}

// ───────────────────────────── Liquidation clusters ─────────────────────────────

export interface LiqCluster {
  price: number;
  usd: number;
  /** Which side was forced out. */
  liquidated: 'longs' | 'shorts';
  count: number;
}

/** Recent forced liquidations grouped into price bins of `bin`; biggest first. */
export function liquidationClusters(liqs: ReadonlyArray<{ ts: number; price: number; usd: number; liquidated: 'longs' | 'shorts' }>, sinceTs: number, bin: number, top = 6): LiqCluster[] {
  if (!(bin > 0)) return [];
  const m = new Map<string, LiqCluster>();
  for (const l of liqs) {
    if (l.ts < sinceTs || !(l.usd > 0)) continue;
    const key = `${l.liquidated}:${Math.round(l.price / bin)}`;
    const c = m.get(key) ?? { price: Math.round(l.price / bin) * bin, usd: 0, liquidated: l.liquidated, count: 0 };
    c.usd += l.usd;
    c.count++;
    m.set(key, c);
  }
  return [...m.values()].sort((a, b) => b.usd - a.usd).slice(0, top);
}
