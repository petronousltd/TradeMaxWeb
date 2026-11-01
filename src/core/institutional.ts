import { FootprintBar, PriceGrid, Side, Trade } from './types';

/**
 * Indicators used on institutional desks, computed from the trade stream:
 *  - Session VWAP with σ bands and anchored VWAP (execution benchmark: algos buy below / sell above it)
 *  - Large-trade ("block") and sweep detection
 *  - Open-interest regime (who is opening vs closing positions)
 */

// ── VWAP ──────────────────────────────────────────────────────────────────────

export interface VwapPoint {
  vwap: number;
  /** Volume-weighted standard deviation of price around VWAP. */
  sd: number;
  /** True on the first bar after a session/anchor reset (chart breaks the line here). */
  reset: boolean;
}

/**
 * VWAP and σ from footprint levels (row price × row volume), cumulative within each session:
 *   VWAP = Σ pᵢvᵢ / Σ vᵢ,   σ = √( Σ pᵢ²vᵢ / Σ vᵢ − VWAP² )
 * `anchorIdx` starts an anchored VWAP at that bar instead of resetting per session.
 */
export function vwapSeries(
  bars: FootprintBar[],
  grid: PriceGrid,
  isNewSession: (i: number) => boolean,
  anchorIdx?: number,
): Array<VwapPoint | undefined> {
  const out: Array<VwapPoint | undefined> = [];
  let pv = 0;
  let p2v = 0;
  let v = 0;
  for (let i = 0; i < bars.length; i++) {
    const reset = anchorIdx !== undefined ? i === anchorIdx : i === 0 || isNewSession(i);
    if (reset) pv = p2v = v = 0;
    if (anchorIdx !== undefined && i < anchorIdx) {
      out.push(undefined);
      continue;
    }
    for (const [row, l] of bars[i].levels) {
      const p = grid.price(row);
      const vol = l.bid + l.ask;
      pv += p * vol;
      p2v += p * p * vol;
      v += vol;
    }
    if (v <= 0) {
      out.push(undefined);
      continue;
    }
    const vwap = pv / v;
    out.push({ vwap, sd: Math.sqrt(Math.max(0, p2v / v - vwap * vwap)), reset });
  }
  return out;
}

// ── Large trades & sweeps ─────────────────────────────────────────────────────

export interface LargePrint {
  ts: number;
  side: Side;
  /** Total size of the aggregated print. */
  size: number;
  /** Volume-weighted average price. */
  price: number;
  /** Distinct price levels hit — > 1 means the order swept the book. */
  levels: number;
  sweep: boolean;
  /** size / typical print size. */
  multiple: number;
}

export interface LargeTradeOptions {
  /** Fills of one side within this window are one parent order. */
  windowMs?: number;
  /** A print is "large" when size ≥ multiple × EMA of print size … */
  multiple?: number;
  /** … and at least this absolute size. */
  minSize?: number;
  emaAlpha?: number;
}

/**
 * Re-assembles child fills into parent prints (same side, ≤ windowMs apart), then flags prints that are
 * large relative to the instrument's running typical print size. A print spanning several prices is a
 * sweep: an aggressive participant taking liquidity through the book (urgency, often institutional).
 */
export class LargeTradeDetector {
  private cur?: { ts: number; last: number; side: Side; size: number; pv: number; prices: Set<number> };
  private ema = 0;

  constructor(private readonly opts: LargeTradeOptions = {}) {}

  /** Feed every trade; returns a LargePrint when a qualifying parent print completes. */
  add(t: Trade): LargePrint | undefined {
    const { windowMs = 50 } = this.opts;
    const c = this.cur;
    if (c && c.side === t.side && t.ts - c.last <= windowMs) {
      c.size += t.size;
      c.pv += t.price * t.size;
      c.prices.add(t.price);
      c.last = t.ts;
      return undefined;
    }
    const done = this.close();
    this.cur = { ts: t.ts, last: t.ts, side: t.side, size: t.size, pv: t.price * t.size, prices: new Set([t.price]) };
    return done;
  }

  /** Completes the pending print (call on idle/timer). */
  flush(): LargePrint | undefined {
    const done = this.close();
    this.cur = undefined;
    return done;
  }

  private close(): LargePrint | undefined {
    const c = this.cur;
    if (!c) return undefined;
    const { multiple = 8, minSize = 0, emaAlpha = 0.02 } = this.opts;
    const typical = this.ema || c.size;
    this.ema = this.ema === 0 ? c.size : this.ema + emaAlpha * (c.size - this.ema);
    const m = c.size / typical;
    if (m >= multiple && c.size >= minSize)
      return { ts: c.ts, side: c.side, size: c.size, price: c.pv / c.size, levels: c.prices.size, sweep: c.prices.size > 1, multiple: m };
    return undefined;
  }
}

// ── Open-interest regime ──────────────────────────────────────────────────────

export type OiRegime = 'new-longs' | 'new-shorts' | 'short-covering' | 'long-liquidation' | 'neutral';

/**
 * Price change × open-interest change → who is acting:
 *   price ↑ OI ↑  new longs (conviction buying)      price ↓ OI ↑  new shorts (conviction selling)
 *   price ↑ OI ↓  short covering (weak rally)        price ↓ OI ↓  long liquidation (weak sell-off)
 * Changes below the thresholds (fractions, e.g. 0.001 = 0.1%) are neutral.
 */
export function oiRegime(dPricePct: number, dOiPct: number, priceEps = 0.0005, oiEps = 0.001): OiRegime {
  if (Math.abs(dPricePct) < priceEps || Math.abs(dOiPct) < oiEps) return 'neutral';
  if (dPricePct > 0) return dOiPct > 0 ? 'new-longs' : 'short-covering';
  return dOiPct > 0 ? 'new-shorts' : 'long-liquidation';
}
