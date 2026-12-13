/**
 * Resting Liquidity (age-weighted) — a liquidity heatmap that only shows price bins where relatively large size has
 * been resting for a long time (in the spirit of the "long-resting large orders" view some depth tools sell).
 *
 * How it works, per book sample:
 *  1. Group the book into price bins of `binSize` (e.g. 1 point on ES = 4 ticks). An order that shifts a tick or two
 *     stays in the same bin, so its timer does not reset.
 *  2. Relative size of a bin = its resting size / the average size of all non-empty bins in this sample.
 *     Bins at or below `relMult` × average (default: average or below) are excluded.
 *  3. A bin that stays above the threshold keeps its start time (`since`). Brief dips shorter than `graceMs` do not
 *     reset it (a wall refreshed or re-quoted); a longer dip does.
 *  4. Only bins resting ≥ `minAgeMs` (default 6 h) are shown. Their score = (relative size − relMult) × age / minAge,
 *     so an order that keeps sitting gains intensity even if its size does not grow.
 *  5. `heat(score)` maps the score to 0…1 for the colour scale (log, full at `scoreFull`).
 *
 * The engine only knows what it has seen: timers start when TradeMax starts watching the book (no vendor keeps a
 * history of resting-order age for free), so the 6-hour levels appear after 6 hours of watching.
 */
export interface RestingParams {
  /** Price bin height (price units). */
  binSize: number;
  /** Bins must be above this multiple of the average bin size. */
  relMult: number;
  /** Minimum resting time before a bin is shown (ms). */
  minAgeMs: number;
  /** A dip below the threshold shorter than this does not reset the timer (ms). */
  graceMs: number;
  /** Score at which the colour is fully hot. */
  scoreFull: number;
  /** Minimum time between processed samples (ms). */
  sampleMs: number;
  /** Time between stored history columns (ms). */
  histMs: number;
  /** History columns kept. */
  maxCols: number;
  /** Also show bins still building (younger than minAge) in cold colours, so the map is not empty for 6 h. */
  showBuilding: boolean;
}

export const DEFAULT_RESTING: Omit<RestingParams, 'binSize'> = {
  relMult: 1,
  minAgeMs: 6 * 3_600_000,
  graceMs: 5 * 60_000,
  scoreFull: 6,
  sampleMs: 2_000,
  histMs: 30_000,
  maxCols: 2_880,
  showBuilding: false,
};

interface BinState {
  /** When the bin went (and stayed) above the threshold. */
  since: number;
  /** When it last dropped below (undefined while above). */
  belowSince?: number;
  /** Latest relative size. */
  rel: number;
  size: number;
}

export interface RestingLevel {
  /** Bin index (price = bin × binSize is the bin's low). */
  bin: number;
  lo: number;
  hi: number;
  size: number;
  rel: number;
  ageMs: number;
  score: number;
  /** 0…1 colour intensity. */
  heat: number;
  /** Younger than minAge (shown cold only when showBuilding is on). */
  building?: boolean;
}

export interface RestingColumn {
  ts: number;
  /** bin → heat 0…1 (only shown bins). */
  heat: Map<number, number>;
}

export type RestingSnapshot = { at: number; first: number; bins: Array<[number, number, number | null, number, number]> };

export class RestingLiquidity {
  readonly p: RestingParams;
  readonly bins = new Map<number, BinState>();
  readonly columns: RestingColumn[] = [];
  private lastSample = -Infinity;
  private lastHist = -Infinity;
  lastTs = 0;
  /** First sample seen (how long the engine has been watching). */
  firstTs = 0;

  constructor(p: Partial<RestingParams> & { binSize: number }) {
    if (!(p.binSize > 0)) throw new Error('binSize must be > 0');
    this.p = { ...DEFAULT_RESTING, ...p };
  }

  binOf(price: number): number {
    return Math.floor(price / this.p.binSize + 1e-9);
  }

  heat(score: number): number {
    if (!(score > 0)) return 0;
    return Math.min(1, Math.log1p(score) / Math.log1p(this.p.scoreFull));
  }

  /** Feed one book sample: [price, resting size] pairs (both sides combined). Returns true when it was processed. */
  onSample(ts: number, levels: Iterable<[number, number]>): boolean {
    if (ts - this.lastSample < this.p.sampleMs) return false;
    const agg = new Map<number, number>();
    for (const [price, size] of levels) {
      if (!(size > 0) || !Number.isFinite(price)) continue;
      const b = this.binOf(price);
      agg.set(b, (agg.get(b) ?? 0) + size);
    }
    // The outermost bins sit at the edge of the visible depth and are only partly filled: leave them out.
    if (agg.size > 4) {
      const ks = [...agg.keys()];
      agg.delete(Math.min(...ks));
      agg.delete(Math.max(...ks));
    }
    if (!agg.size) return false;
    this.lastSample = ts;
    if (!this.firstTs) this.firstTs = ts;
    this.lastTs = ts;
    let tot = 0;
    for (const v of agg.values()) tot += v;
    const avg = tot / agg.size;
    const thr = avg * this.p.relMult;
    for (const [b, size] of agg) {
      if (size <= thr) continue;
      const st = this.bins.get(b);
      if (!st) this.bins.set(b, { since: ts, rel: size / avg, size });
      else {
        st.belowSince = undefined;
        st.rel = size / avg;
        st.size = size;
      }
    }
    // Bins not above the threshold this sample (gone from the book or too small): grace, then reset.
    for (const [b, st] of this.bins) {
      const size = agg.get(b) ?? 0;
      if (size > thr) continue;
      st.rel = size / avg;
      st.size = size;
      st.belowSince ??= ts;
      if (ts - st.belowSince > this.p.graceMs) this.bins.delete(b);
    }
    if (ts - this.lastHist >= this.p.histMs) {
      this.lastHist = ts;
      const heat = new Map<number, number>();
      for (const l of this.levels(ts)) heat.set(l.bin, l.heat);
      this.columns.push({ ts, heat });
      if (this.columns.length > this.p.maxCols) this.columns.splice(0, this.columns.length - this.p.maxCols);
    }
    return true;
  }

  /** Bins shown now: resting ≥ minAge and above the threshold (or inside the grace window). */
  levels(now = this.lastTs): RestingLevel[] {
    const out: RestingLevel[] = [];
    const bs = this.p.binSize;
    for (const [bin, st] of this.bins) {
      const ageMs = now - st.since;
      // During a dip keep a small floor so the row does not flicker off and on.
      const excess = Math.max(st.rel - this.p.relMult, st.belowSince !== undefined ? 0.05 : 0);
      if (ageMs < this.p.minAgeMs) {
        if (!this.p.showBuilding) continue;
        // Building: cold blue → cyan with age and size, never hot until it has rested minAge.
        const f = ageMs / this.p.minAgeMs;
        const heat = Math.min(0.32, 0.1 + 0.14 * f + 0.03 * Math.min(3, excess));
        out.push({ bin, lo: bin * bs, hi: (bin + 1) * bs, size: st.size, rel: st.rel, ageMs, score: 0, heat, building: true });
        continue;
      }
      const score = excess * (ageMs / this.p.minAgeMs);
      out.push({ bin, lo: bin * bs, hi: (bin + 1) * bs, size: st.size, rel: st.rel, ageMs, score, heat: this.heat(score) });
    }
    return out.sort((a, b) => b.score - a.score);
  }

  /** Serialisable timers (to survive a page reload). */
  snapshot(): RestingSnapshot {
    return { at: this.lastTs, first: this.firstTs, bins: [...this.bins].map(([b, s]) => [b, s.since, s.belowSince ?? null, s.rel, s.size]) };
  }

  restore(s: RestingSnapshot): void {
    this.bins.clear();
    for (const [b, since, below, rel, size] of s.bins) this.bins.set(b, { since, belowSince: below ?? undefined, rel, size });
    this.firstTs = s.first;
    this.lastTs = s.at;
  }
}

/** Heatmap palette: deep blue → cyan → yellow → orange → red. Returns an rgba() string. */
export function restingColor(h: number, opacity = 1): string {
  const stops: Array<[number, number, number, number, number]> = [
    [0, 0, 70, 150, 0.06],
    [0.1, 0, 90, 180, 0.22],
    [0.3, 0, 160, 230, 0.45],
    [0.55, 255, 230, 40, 0.8],
    [0.78, 255, 140, 0, 0.9],
    [1, 235, 35, 20, 0.97],
  ];
  const x = Math.max(0, Math.min(1, h));
  let i = 0;
  while (i < stops.length - 2 && x > stops[i + 1][0]) i++;
  const [x0, r0, g0, b0, a0] = stops[i];
  const [x1, r1, g1, b1, a1] = stops[i + 1];
  const t = x1 > x0 ? (x - x0) / (x1 - x0) : 0;
  const m = (u: number, v: number) => u + (v - u) * t;
  return `rgba(${Math.round(m(r0, r1))},${Math.round(m(g0, g1))},${Math.round(m(b0, b1))},${(m(a0, a1) * opacity).toFixed(3)})`;
}
