import { Side, Trade } from '../core/types';
import { combineStatus } from './aggregate';
import { FeedBase, FeedStatus, MarketFeed } from './feed';

export type SpreadMode = 'difference' | 'ratio';

export interface SpreadOptions {
  /** 'difference': A − k·B (default) · 'ratio': A / B. */
  mode?: SpreadMode;
  /** Hedge ratio for 'difference' (one spread unit = 1 A and k B). Ignored for 'ratio'. */
  k?: number;
  name?: string;
  symbol?: string;
  rowSizeHint?: number;
}

/**
 * Synthetic spread instrument from two feeds (no depth). On each leg's trade, the synthetic price uses
 * that print and the OTHER leg's last trade price (nothing is emitted until both legs have traded):
 *   difference: S = A − k·B          ratio: S = A / B
 * Side: an A print keeps its aggressor side; a B print is inverted (buying B pushes S down).
 * Volume ("min-leg" convention), in spread units (1 unit = 1 A + k B; ratio mode: k = 1):
 *   size = min(this print in units, other leg's last print in units), A units = size_A, B units = size_B / k
 * — i.e. only as much spread as both legs actually traded is counted. Timestamps = the triggering print.
 * Legs on different clocks/venues give an indicative, not executable, spread.
 */
export class SpreadFeed extends FeedBase {
  readonly name: string;
  readonly symbol: string;
  readonly rowSizeHint: number;
  readonly hasDepth = false;
  private readonly mode: SpreadMode;
  private readonly k: number;
  private lastA?: Trade;
  private lastB?: Trade;
  private readonly statuses: Record<'A' | 'B', FeedStatus> = { A: 'stopped', B: 'stopped' };

  constructor(
    private readonly a: MarketFeed,
    private readonly b: MarketFeed,
    opts: SpreadOptions = {},
  ) {
    super();
    this.mode = opts.mode ?? 'difference';
    this.k = this.mode === 'ratio' ? 1 : (opts.k ?? 1);
    if (!(this.k > 0)) throw new Error('k must be > 0');
    const op = this.mode === 'ratio' ? '/' : this.k === 1 ? '−' : `− ${this.k}×`;
    this.symbol = opts.symbol ?? `${a.symbol} ${op} ${b.symbol}`;
    this.name = opts.name ?? `Spread (${a.name} ${op} ${b.name})`;
    this.rowSizeHint = opts.rowSizeHint ?? (this.mode === 'ratio' ? 0.0001 : 1);
    a.onTrade((t) => this.onLeg('A', t));
    b.onTrade((t) => this.onLeg('B', t));
    a.onStatus((s) => this.onLegStatus('A', s));
    b.onStatus((s) => this.onLegStatus('B', s));
  }

  /** S = A − k·B or A / B. */
  price(a: number, b: number): number {
    return this.mode === 'ratio' ? a / b : a - this.k * b;
  }

  start(): void {
    this.a.start();
    this.b.start();
  }

  stop(): void {
    this.a.stop();
    this.b.stop();
  }

  /** Visible for tests / replay: inject a leg trade. */
  onLeg(leg: 'A' | 'B', t: Trade): void {
    if (leg === 'A') this.lastA = t;
    else this.lastB = t;
    const a = this.lastA;
    const b = this.lastB;
    if (!a || !b) return;
    const price = this.price(a.price, b.price);
    if (!Number.isFinite(price)) return;
    const unitsA = a.size;
    const unitsB = b.size / this.k;
    const size = Math.min(unitsA, unitsB);
    const side: Side = leg === 'A' ? t.side : t.side === 'buy' ? 'sell' : 'buy';
    if (size > 0) this.emitTrade({ ts: t.ts, price, size, side });
  }

  private onLegStatus(leg: 'A' | 'B', s: FeedStatus): void {
    this.statuses[leg] = s;
    const c = combineStatus([
      { venue: this.a.name, status: this.statuses.A },
      { venue: this.b.name, status: this.statuses.B },
    ]);
    // A spread needs BOTH legs: only 'live' when both are.
    const both = this.statuses.A === 'live' && this.statuses.B === 'live';
    this.emitStatus(both ? 'live' : c.status === 'live' ? 'connecting' : c.status, c.detail);
  }
}
