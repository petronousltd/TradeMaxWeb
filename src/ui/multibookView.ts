import type { MultiBook, MultiBookLevel } from '../feeds/aggregate';
import { compact, fmt } from './chart';

/** Stable, distinguishable venue colours (index = position in the venues list). */
export const VENUE_COLORS = ['#f0b90b', '#2979ff', '#26c6da', '#ab47bc', '#66bb6a', '#ff7043', '#ec407a', '#8d6e63', '#bdbdbd', '#d4e157'];

export interface VenueShare {
  venue: string;
  color: string;
  /** Resting size on the displayed rows (both sides), coins. */
  size: number;
  /** size / all displayed size (0..1). */
  share: number;
}

/** Rows shown top→bottom: asks (highest first) down to the best ask, then bids from the best bid down. */
export function ladderRows(mb: MultiBook, each: number): Array<{ side: 'bid' | 'ask'; level: MultiBookLevel }> {
  const asks = mb.asks.slice(0, each).reverse().map((level) => ({ side: 'ask' as const, level }));
  const bids = mb.bids.slice(0, each).map((level) => ({ side: 'bid' as const, level }));
  return [...asks, ...bids];
}

/** Per-venue share of the displayed depth; venues missing from `venues` are appended in first-seen order. */
export function venueShares(levels: MultiBookLevel[], venues: string[]): VenueShare[] {
  const order = [...venues];
  const sizes = new Map<string, number>(venues.map((v) => [v, 0]));
  let total = 0;
  for (const l of levels)
    for (const [v, s] of Object.entries(l.venues)) {
      if (!sizes.has(v)) {
        sizes.set(v, 0);
        order.push(v);
      }
      sizes.set(v, sizes.get(v)! + s);
      total += s;
    }
  return order.map((venue, i) => {
    const size = sizes.get(venue) ?? 0;
    return { venue, color: VENUE_COLORS[i % VENUE_COLORS.length], size, share: total > 0 ? size / total : 0 };
  });
}

/**
 * Multibook price ladder for an AggregateFeed: Bid | Price | Ask, each row's resting size drawn as
 * stacked segments coloured per venue (in `venues` order), with a legend showing each venue's colour and
 * share of the displayed depth. Same canvas conventions as DomView (DPR sizing, 17 px rows, 20 px header,
 * zebra rows, best bid/ask price in yellow, bars scaled to the largest displayed row).
 */
export class MultibookView {
  private readonly ctx: CanvasRenderingContext2D;
  /** Last computed shares (e.g. for a DOM-side table). */
  shares: VenueShare[] = [];

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d', { alpha: false })!;
  }

  render(mb: MultiBook | undefined, venues: string[]): void {
    const dpr = window.devicePixelRatio || 1;
    const W = this.canvas.clientWidth;
    const H = this.canvas.clientHeight;
    if (this.canvas.width !== Math.round(W * dpr) || this.canvas.height !== Math.round(H * dpr)) {
      this.canvas.width = Math.round(W * dpr);
      this.canvas.height = Math.round(H * dpr);
    }
    const g = this.ctx;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = '#0e0a09';
    g.fillRect(0, 0, W, H);
    g.font = '11px ui-monospace, Consolas, monospace';
    g.textBaseline = 'middle';

    if (!mb || (!mb.bids.length && !mb.asks.length)) {
      this.shares = [];
      g.fillStyle = '#8b9bb4';
      g.fillText('Waiting for multibook…', 10, 20);
      return;
    }

    const rowH = 17;
    const header = 20;
    // Legend size depends on the venue count; lay it out once with a provisional share set.
    const legendLines = this.layoutLegend(g, venueShares([], venues.length ? venues : Object.keys(mb.bids[0]?.venues ?? {})), W).lines;
    const footer = 8 + legendLines * 14 + 4;
    const each = Math.max(3, Math.floor((H - header - footer) / rowH / 2));
    const rows = ladderRows(mb, each);
    const shares = venueShares(
      rows.map((r) => r.level),
      venues,
    );
    this.shares = shares;
    const colorOf = new Map(shares.map((s) => [s.venue, s.color]));

    const cols = [0.4, 0.2, 0.4].map((f) => f * W);
    const xs = [0, cols[0], cols[0] + cols[1]];
    g.fillStyle = '#8b9bb4';
    ['Bid', 'Price', 'Ask'].forEach((h, i) => g.fillText(h, xs[i] + 4, header / 2));
    const bestBid = mb.bids[0]?.price;
    const bestAsk = mb.asks[0]?.price;
    if (bestBid !== undefined && bestAsk !== undefined && bestBid >= bestAsk) {
      g.fillStyle = '#ffab40';
      g.textAlign = 'right';
      g.fillText('crossed', W - 4, header / 2);
      g.textAlign = 'left';
    }

    const maxSize = Math.max(1e-12, ...rows.map((r) => r.level.size));
    rows.forEach((r, i) => {
      const y = header + i * rowH;
      const mid = y + rowH / 2;
      if (i % 2) {
        g.fillStyle = '#120d0b';
        g.fillRect(0, y, W, rowH);
      }
      const col = r.side === 'bid' ? 0 : 2;
      const full = (r.level.size / maxSize) * cols[col];
      // Stacked per-venue segments, venue order fixed so colours line up row to row.
      let x = xs[col];
      g.globalAlpha = 0.8;
      for (const s of shares) {
        const v = r.level.venues[s.venue];
        if (!v) continue;
        const w = (v / r.level.size) * full;
        g.fillStyle = colorOf.get(s.venue)!;
        g.fillRect(x, y + 1, Math.max(0.5, w), rowH - 2);
        x += w;
      }
      g.globalAlpha = 1;
      // Thin side marker so bids/asks stay distinguishable under venue colours.
      g.fillStyle = r.side === 'bid' ? '#1e88e5' : '#ef5350';
      g.fillRect(xs[col], y + 1, 2, rowH - 2);

      g.fillStyle = r.level.price === bestBid || r.level.price === bestAsk ? '#ffd54f' : '#f1e6d6';
      g.fillText(fmt(r.level.price), xs[1] + 4, mid);
      g.fillStyle = '#ffffff';
      g.fillText(compact(r.level.size), xs[col] + 6, mid);
    });

    // Legend: swatch, venue, share of displayed depth.
    const { items } = this.layoutLegend(g, shares, W);
    const top = H - footer + 8;
    g.font = '10px system-ui, sans-serif';
    for (const it of items) {
      const yy = top + it.line * 14 + 6;
      g.fillStyle = it.share.color;
      g.fillRect(it.x, yy - 4, 9, 9);
      g.fillStyle = '#eadfce';
      g.fillText(it.label, it.x + 13, yy);
    }
  }

  private layoutLegend(g: CanvasRenderingContext2D, shares: VenueShare[], W: number): { lines: number; items: Array<{ share: VenueShare; label: string; x: number; line: number }> } {
    g.save();
    g.font = '10px system-ui, sans-serif';
    const items: Array<{ share: VenueShare; label: string; x: number; line: number }> = [];
    let x = 8;
    let line = 0;
    for (const s of shares) {
      const label = `${s.venue} ${(s.share * 100).toFixed(0)}%`;
      // Width of the widest form ("100%"), so the provisional pass and the final pass wrap identically.
      const w = 13 + g.measureText(`${s.venue} 100%`).width + 12;
      if (x + w > W - 4 && x > 8) {
        line++;
        x = 8;
      }
      items.push({ share: s, label, x, line });
      x += w;
    }
    g.restore();
    return { lines: Math.max(1, line + 1), items };
  }
}
