import { BookSnapshot, Trade } from '../../core/types';
import { correlation } from './stats';

/**
 * Microstructure signals (pure).
 *   weighted imbalance  I = Σ wᵢ(bidᵢ − askᵢ) / Σ wᵢ(bidᵢ + askᵢ), wᵢ = decay^i over the top N levels (−1..1)
 *   microprice          P* = (P_bid × Q_ask + P_ask × Q_bid) / (Q_bid + Q_ask)   (top of book)
 * The microprice leans toward the side with less resting size: a heavy bid pulls the fair price up toward the ask.
 */

export function weightedImbalance(b: Pick<BookSnapshot, 'bids' | 'asks'>, levels = 5, decay = 0.7): number {
  let num = 0;
  let den = 0;
  for (let i = 0; i < levels; i++) {
    const w = decay ** i;
    const bs = b.bids[i]?.[1] ?? 0;
    const as = b.asks[i]?.[1] ?? 0;
    num += w * (bs - as);
    den += w * (bs + as);
  }
  return den > 0 ? num / den : 0;
}

export function microprice(b: Pick<BookSnapshot, 'bids' | 'asks'>): number {
  const bid = b.bids[0];
  const ask = b.asks[0];
  if (!bid || !ask) return NaN;
  const q = bid[1] + ask[1];
  return q > 0 ? (bid[0] * ask[1] + ask[0] * bid[1]) / q : (bid[0] + ask[0]) / 2;
}

export function midPrice(b: Pick<BookSnapshot, 'bids' | 'asks'>): number {
  return b.bids[0] && b.asks[0] ? (b.bids[0][0] + b.asks[0][0]) / 2 : NaN;
}

export interface ImbSample {
  ts: number;
  imb: number;
  mid: number;
}

/**
 * Predictive check: correlation of imbalance at t with the mid change from t to t + horizon
 * (mid at the first sample at/after t + horizon). Also returns the hit rate of sign(imb) == sign(Δmid)
 * over samples with a non-zero move.
 */
export function imbalanceForwardCorr(samples: readonly ImbSample[], horizonMs: number): { n: number; corr: number; hitRate: number } {
  const xs: number[] = [];
  const ys: number[] = [];
  let hits = 0;
  let moves = 0;
  let j = 0;
  for (let i = 0; i < samples.length; i++) {
    const target = samples[i].ts + horizonMs;
    if (j < i) j = i;
    while (j < samples.length && samples[j].ts < target) j++;
    if (j >= samples.length) break;
    const d = samples[j].mid - samples[i].mid;
    xs.push(samples[i].imb);
    ys.push(d);
    if (d !== 0 && samples[i].imb !== 0) {
      moves++;
      if (Math.sign(d) === Math.sign(samples[i].imb)) hits++;
    }
  }
  return { n: xs.length, corr: correlation(xs, ys), hitRate: moves ? hits / moves : NaN };
}

/**
 * Queue-position estimate for a resting limit order. On placement the queue ahead is the displayed size at the
 * price. Trades at the price consume the queue from the front; size cancelled at the level is assumed to come
 * pro-rata from ahead/behind (so only the "ahead" share of cancels moves us up).
 */
export class QueueEstimator {
  ahead: number;
  private levelSize: number;
  filled = 0;

  constructor(
    readonly side: 'bid' | 'ask',
    readonly price: number,
    readonly size: number,
    book: Pick<BookSnapshot, 'bids' | 'asks'>,
  ) {
    this.levelSize = QueueEstimator.sizeAt(book, side, price);
    this.ahead = this.levelSize;
  }

  static sizeAt(b: Pick<BookSnapshot, 'bids' | 'asks'>, side: 'bid' | 'ask', price: number): number {
    const lv = (side === 'bid' ? b.bids : b.asks).find((l) => Math.abs(l[0] - price) < 1e-9 * Math.max(1, price));
    return lv ? lv[1] : 0;
  }

  /** Trades that hit our side at our price (sells for a bid, buys for an ask) eat the queue, then fill us. */
  onTrade(t: Trade): void {
    const hits = this.side === 'bid' ? t.side === 'sell' && t.price <= this.price : t.side === 'buy' && t.price >= this.price;
    if (!hits) return;
    let q = t.size;
    const eat = Math.min(this.ahead, q);
    this.ahead -= eat;
    this.levelSize = Math.max(0, this.levelSize - eat);
    q -= eat;
    if (q > 0) this.filled = Math.min(this.size, this.filled + q);
  }

  onBook(b: Pick<BookSnapshot, 'bids' | 'asks'>): void {
    const now = QueueEstimator.sizeAt(b, this.side, this.price);
    if (now < this.levelSize && this.levelSize > 0) {
      // Pro-rata cancels: the share of the level ahead of us shrinks proportionally.
      const cancelled = this.levelSize - now;
      this.ahead = Math.max(0, this.ahead - cancelled * (this.ahead / this.levelSize));
    }
    this.levelSize = now;
    this.ahead = Math.min(this.ahead, now);
  }

  /** Fraction of the queue (at placement) already cleared. */
  progress(initialAhead: number): number {
    return initialAhead > 0 ? 1 - this.ahead / initialAhead : 1;
  }
}

/** Last-value resampling of a (ts, value) series to a fixed grid [t0, t1) with step `bucketMs`. */
export function resampleLast(series: ReadonlyArray<readonly [number, number]>, t0: number, t1: number, bucketMs: number): number[] {
  const out: number[] = [];
  let j = 0;
  let last = NaN;
  for (let t = t0; t < t1; t += bucketMs) {
    while (j < series.length && series[j][0] <= t) last = series[j++][1];
    out.push(last);
  }
  return out;
}

export interface LeadLag {
  /** Lag in buckets → correlation of A's return at t with B's return at t + lag. */
  curve: Array<{ lag: number; lagMs: number; corr: number }>;
  bestLag: number;
  bestLagMs: number;
  bestCorr: number;
  /** "A leads" when the peak is at a positive lag, "B leads" negative, "simultaneous" at 0. */
  verdict: string;
}

/**
 * Lead-lag by cross-correlation of bucketed log returns. Positive best lag ⇒ A's moves are followed by B's
 * (A leads). Both series are price prints (ts, price), resampled on a common grid.
 */
export function leadLag(a: ReadonlyArray<readonly [number, number]>, b: ReadonlyArray<readonly [number, number]>, bucketMs: number, maxLag: number, names: [string, string] = ['A', 'B']): LeadLag {
  const t0 = Math.max(a[0]?.[0] ?? Infinity, b[0]?.[0] ?? Infinity);
  const t1 = Math.min(a[a.length - 1]?.[0] ?? -Infinity, b[b.length - 1]?.[0] ?? -Infinity);
  const empty: LeadLag = { curve: [], bestLag: 0, bestLagMs: 0, bestCorr: NaN, verdict: 'not enough data' };
  if (!(t1 > t0)) return empty;
  const pa = resampleLast(a, t0, t1, bucketMs);
  const pb = resampleLast(b, t0, t1, bucketMs);
  const ret = (p: number[]) => p.slice(1).map((x, i) => (x > 0 && p[i] > 0 ? Math.log(x / p[i]) : 0));
  const ra = ret(pa);
  const rb = ret(pb);
  if (ra.length < maxLag * 2 + 10) return empty;
  const curve: LeadLag['curve'] = [];
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    const xs: number[] = [];
    const ys: number[] = [];
    for (let i = 0; i < ra.length; i++) {
      const j = i + lag;
      if (j < 0 || j >= rb.length) continue;
      xs.push(ra[i]);
      ys.push(rb[j]);
    }
    curve.push({ lag, lagMs: lag * bucketMs, corr: correlation(xs, ys) });
  }
  let best = curve[0];
  for (const c of curve) if (Number.isFinite(c.corr) && (!Number.isFinite(best.corr) || c.corr > best.corr)) best = c;
  const verdict = !Number.isFinite(best.corr) ? 'no price movement' : best.lag > 0 ? `${names[0]} leads by ${best.lagMs} ms` : best.lag < 0 ? `${names[1]} leads by ${-best.lagMs} ms` : 'simultaneous at this resolution';
  return { curve, bestLag: best.lag, bestLagMs: best.lagMs, bestCorr: best.corr, verdict };
}
