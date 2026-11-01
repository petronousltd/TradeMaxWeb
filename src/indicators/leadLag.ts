/**
 * Cross-exchange lead-lag (pure). Each venue's last trade price is sampled on a fixed clock (default 100 ms); the
 * meter gives, per venue against a reference venue: the price gap in bp, the lag (steps) at which their returns
 * correlate best over the recent window, and the catch-up signal measured on real archives
 * (scripts/leadLagStudy.ts, Binance vs Bybit BTC): when the reference moved ≥ k bp over the last second while the
 * other venue moved less than half of that, the other venue followed the reference's way 84 % of the time over the
 * next 1–2 s (≈ 4 bp — less than a taker's round trip, so a timing confirmation, not a standalone trade).
 */
export interface LeadLagRow {
  venue: string;
  price: number;
  /** (price / reference price − 1) in bp. */
  gapBp: number;
  /** Best lag in ms (> 0 = the reference moves first), and its correlation. */
  lagMs: number;
  r: number;
  /** Catch-up: the reference just moved and this venue has not followed yet. */
  catchUp?: { dir: 1 | -1; refMoveBp: number; moveBp: number };
}

export class LeadLagMeter {
  private readonly last = new Map<string, number>();
  private readonly hist = new Map<string, Float64Array>();
  private n = 0;

  constructor(
    readonly venues: string[],
    readonly reference: string,
    readonly stepMs = 100,
    /** Samples kept (default 3000 = 5 minutes at 100 ms). */
    readonly window = 3000,
  ) {
    for (const v of venues) this.hist.set(v, new Float64Array(window).fill(NaN));
  }

  add(venue: string, price: number): void {
    if (price > 0) this.last.set(venue, price);
  }

  /** Records one sample per venue (call every stepMs). */
  sample(): void {
    const k = this.n % this.window;
    for (const v of this.venues) this.hist.get(v)![k] = this.last.get(v) ?? NaN;
    this.n++;
  }

  get samples(): number {
    return Math.min(this.n, this.window);
  }

  /** Price `back` samples ago (0 = latest). */
  private at(venue: string, back: number): number {
    if (back >= this.samples) return NaN;
    return this.hist.get(venue)![(this.n - 1 - back + this.window * 2) % this.window];
  }

  /** Correlation of log returns of `a` at t with `b` at t + lag (lag in samples). */
  corr(a: string, b: string, lag: number): number {
    const m = this.samples - Math.abs(lag) - 2;
    if (m < 100) return NaN;
    let sxy = 0;
    let sxx = 0;
    let syy = 0;
    for (let i = 0; i < m; i++) {
      // Walk back from the newest pair; b is `lag` samples later than a.
      const ia = i + Math.max(0, lag);
      const ib = i + Math.max(0, -lag);
      const ra = Math.log(this.at(a, ia) / this.at(a, ia + 1));
      const rb = Math.log(this.at(b, ib) / this.at(b, ib + 1));
      if (!Number.isFinite(ra) || !Number.isFinite(rb)) continue;
      sxy += ra * rb;
      sxx += ra * ra;
      syy += rb * rb;
    }
    return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : NaN;
  }

  rows(opts: { maxLagSteps?: number; kBp?: number; lookbackSteps?: number } = {}): LeadLagRow[] {
    const maxLag = opts.maxLagSteps ?? 10;
    const kBp = opts.kBp ?? 5;
    const look = opts.lookbackSteps ?? Math.round(1000 / this.stepMs);
    const ref = this.reference;
    const refNow = this.at(ref, 0);
    const refThen = this.at(ref, look);
    const refMove = (refNow / refThen - 1) * 1e4;
    return this.venues.map((v) => {
      const price = this.at(v, 0);
      let best = { lag: 0, r: NaN };
      if (v !== ref)
        for (let L = -maxLag; L <= maxLag; L++) {
          const c = this.corr(ref, v, L);
          if (Number.isFinite(c) && !(c <= best.r)) best = { lag: L, r: c };
        }
      const move = (price / this.at(v, look) - 1) * 1e4;
      const row: LeadLagRow = { venue: v, price, gapBp: (price / refNow - 1) * 1e4, lagMs: best.lag * this.stepMs, r: best.r };
      if (v !== ref && Number.isFinite(refMove) && Number.isFinite(move) && Math.abs(refMove) >= kBp && Math.abs(move) < Math.abs(refMove) / 2)
        row.catchUp = { dir: refMove > 0 ? 1 : -1, refMoveBp: refMove, moveBp: move };
      return row;
    });
  }
}
