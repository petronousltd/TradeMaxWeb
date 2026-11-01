import { BookSnapshot, Trade } from '../../core/types';
import { microprice, midPrice } from './micro';

/**
 * Market-making simulator (paper, offline or fed live events). Quotes around the microprice with an inventory skew:
 *   reservation r = microprice − skew × inventory      (skew in price units per coin = skewBps × mid / 1e4)
 *   bid = r − h,  ask = r + h                             (h = halfSpreadBps × mid / 1e4, rounded to tick, never crossing)
 * Quote sizes shrink so inventory can never leave [−maxInventory, +maxInventory].
 * Fill model: a market sell at/below our bid (or buy at/above our ask) fills us for `fillShare` × its size, capped
 * at our remaining quote — optimistic about queue position; `fillShare` < 1 approximates being behind others.
 * Adverse selection: markout = side × (mid after `markoutMs` − fill price); negative markouts are adverse.
 */

export interface MmConfig {
  halfSpreadBps: number;
  skewBps: number;
  quoteSize: number;
  maxInventory: number;
  tick: number;
  /** Fee per fill, bps of notional (negative = maker rebate). */
  feeBps: number;
  fillShare: number;
  markoutMs: number;
}

export const DEFAULT_MM: MmConfig = { halfSpreadBps: 1, skewBps: 0.5, quoteSize: 0.01, maxInventory: 0.05, tick: 0.5, feeBps: 0, fillShare: 0.5, markoutMs: 5000 };

export type MmEvent = { kind: 'book'; book: BookSnapshot } | { kind: 'trade'; trade: Trade };

export interface MmFill {
  ts: number;
  side: 1 | -1;
  price: number;
  qty: number;
  mid: number;
  markout?: number;
}

export interface MmStats {
  fills: number;
  volume: number;
  inventory: number;
  maxAbsInventory: number;
  cash: number;
  /** Mark-to-mid P&L (cash + inventory × mid). */
  pnl: number;
  fees: number;
  /** Mean markout per unit, bps of price (positive = earned spread, negative = adverse selection). */
  avgMarkoutBps: number;
  /** Share of fills with a negative markout. */
  adverseShare: number;
  /** Mean half-spread captured at fill vs mid, bps. */
  avgEdgeBps: number;
}

export class MarketMakerSim {
  inventory = 0;
  cash = 0;
  fees = 0;
  maxAbsInventory = 0;
  readonly fillsLog: MmFill[] = [];
  /** [ts, inventory, pnl] after every event that changed something. */
  readonly series: Array<[number, number, number]> = [];
  bid?: { price: number; size: number };
  ask?: { price: number; size: number };
  private mid = NaN;
  private readonly mids: Array<[number, number]> = [];

  constructor(readonly cfg: MmConfig) {}

  onEvent(e: MmEvent): void {
    if (e.kind === 'book') this.onBook(e.book);
    else this.onTrade(e.trade);
  }

  onBook(b: BookSnapshot): void {
    const mid = midPrice(b);
    const micro = microprice(b);
    if (!Number.isFinite(mid) || !Number.isFinite(micro)) return;
    this.mid = mid;
    this.mids.push([b.ts, mid]);
    if (this.mids.length > 20000) this.mids.splice(0, 5000);
    this.resolveMarkouts(b.ts);
    const c = this.cfg;
    const h = (c.halfSpreadBps * mid) / 1e4;
    const r = micro - ((c.skewBps * mid) / 1e4) * this.inventory;
    const tick = c.tick > 0 ? c.tick : 1e-8;
    let bid = Math.floor((r - h) / tick) * tick;
    let ask = Math.ceil((r + h) / tick) * tick;
    bid = Math.min(bid, b.asks[0][0] - tick);
    ask = Math.max(ask, b.bids[0][0] + tick);
    const bidSize = Math.max(0, Math.min(c.quoteSize, c.maxInventory - this.inventory));
    const askSize = Math.max(0, Math.min(c.quoteSize, c.maxInventory + this.inventory));
    this.bid = bidSize > 1e-12 ? { price: bid, size: bidSize } : undefined;
    this.ask = askSize > 1e-12 ? { price: ask, size: askSize } : undefined;
  }

  onTrade(t: Trade): void {
    const c = this.cfg;
    if (t.side === 'sell' && this.bid && t.price <= this.bid.price) this.fill(t.ts, 1, this.bid, Math.min(this.bid.size, t.size * c.fillShare, c.maxInventory - this.inventory));
    else if (t.side === 'buy' && this.ask && t.price >= this.ask.price) this.fill(t.ts, -1, this.ask, Math.min(this.ask.size, t.size * c.fillShare, c.maxInventory + this.inventory));
  }

  private fill(ts: number, side: 1 | -1, q: { price: number; size: number }, qty: number): void {
    if (!(qty > 1e-12)) return;
    q.size -= qty;
    this.inventory += side * qty;
    const fee = (Math.abs(q.price * qty) * this.cfg.feeBps) / 1e4;
    this.cash -= side * q.price * qty + fee;
    this.fees += fee;
    this.maxAbsInventory = Math.max(this.maxAbsInventory, Math.abs(this.inventory));
    this.fillsLog.push({ ts, side, price: q.price, qty, mid: this.mid });
    if (this.fillsLog.length > 5000) this.fillsLog.splice(0, 1000);
    this.series.push([ts, this.inventory, this.pnl()]);
    if (this.series.length > 5000) this.series.splice(0, 1000);
  }

  private resolveMarkouts(now: number): void {
    for (let i = this.fillsLog.length - 1; i >= 0; i--) {
      const f = this.fillsLog[i];
      if (f.markout !== undefined) break;
      if (now - f.ts >= this.cfg.markoutMs) f.markout = f.side * (this.mid - f.price);
    }
  }

  pnl(): number {
    return Number.isFinite(this.mid) ? this.cash + this.inventory * this.mid : this.cash;
  }

  stats(): MmStats {
    const done = this.fillsLog.filter((f) => f.markout !== undefined);
    const mbps = done.map((f) => (f.markout! / f.price) * 1e4);
    const edge = this.fillsLog.filter((f) => Number.isFinite(f.mid)).map((f) => ((f.side * (f.mid - f.price)) / f.price) * 1e4);
    const avg = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : NaN);
    return {
      fills: this.fillsLog.length,
      volume: this.fillsLog.reduce((s, f) => s + f.qty, 0),
      inventory: this.inventory,
      maxAbsInventory: this.maxAbsInventory,
      cash: this.cash,
      pnl: this.pnl(),
      fees: this.fees,
      avgMarkoutBps: avg(mbps),
      adverseShare: done.length ? done.filter((f) => f.markout! < 0).length / done.length : NaN,
      avgEdgeBps: avg(edge),
    };
  }
}

/** Runs the simulator over a recorded event list (sorted by time). */
export function runMarketMaker(events: readonly MmEvent[], cfg: MmConfig): MarketMakerSim {
  const sim = new MarketMakerSim(cfg);
  for (const e of events) sim.onEvent(e);
  return sim;
}
