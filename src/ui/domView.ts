import { OrderflowApp } from '../app';
import { compact, fmt } from './chart';

/** A price tag drawn on the ladder (working order, position entry / stop / target). */
export interface DomMark {
  price: number;
  label: string;
  color: string;
}

/**
 * Price ladder: recent sells | bid size | price | ask size | recent buys | Δ resting liquidity.
 * Click-to-trade: a left click on a row emits "trademax:dom-click" {price, side, button: 'left'} — bid side (left
 * columns / left half of the price) = buy, ask side = sell; a right click emits button 'right' (cancel).
 */
export class DomView {
  private readonly ctx: CanvasRenderingContext2D;
  /** Working orders and position levels to tag on the ladder. */
  marks?: () => DomMark[];
  /** Row layout of the last draw (CSS px), for click hit-testing. */
  private layout?: { header: number; rowH: number; prices: number[]; mid: number };

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d', { alpha: false })!;
    const at = (e: MouseEvent) => {
      const L = this.layout;
      if (!L) return undefined;
      const r = canvas.getBoundingClientRect();
      const i = Math.floor((e.clientY - r.top - L.header) / L.rowH);
      if (i < 0 || i >= L.prices.length) return undefined;
      return { price: L.prices[i], side: (e.clientX - r.left < L.mid ? 'buy' : 'sell') as 'buy' | 'sell' };
    };
    const emit = (e: MouseEvent, button: 'left' | 'right') => {
      const hit = at(e);
      if (!hit) return;
      document.dispatchEvent(new CustomEvent('trademax:dom-click', { detail: { ...hit, button } }));
    };
    canvas.addEventListener('click', (e) => emit(e, 'left'));
    canvas.addEventListener('contextmenu', (e) => {
      if (!at(e)) return;
      e.preventDefault();
      emit(e, 'right');
    });
    canvas.addEventListener('mousemove', (e) => {
      const hit = at(e);
      canvas.style.cursor = hit ? 'pointer' : '';
      canvas.title = hit ? `Click: ${hit.side === 'buy' ? 'BUY' : 'SELL'} LIMIT @ ${fmt(hit.price)} (Trade panel qty + bracket) · right-click: cancel working order` : '';
    });
  }

  render(app: OrderflowApp): void {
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

    // No ladder drawn = nothing clickable: a stale layout would send the previous symbol's prices to click-to-trade.
    this.layout = undefined;
    if (!app.feed?.hasDepth) {
      g.fillStyle = '#8b9bb4';
      g.fillText('No depth in this feed', 10, 20);
      return;
    }
    const rowH = 17;
    const header = 20;
    const footer = 26;
    const each = Math.max(3, Math.floor((H - header - footer) / rowH / 2));
    const rows = app.dom.ladder(each);
    if (!rows.length) {
      g.fillStyle = '#8b9bb4';
      g.fillText('Waiting for book…', 10, 20);
      return;
    }

    const cols = [0.16, 0.18, 0.2, 0.18, 0.16, 0.12].map((f) => f * W);
    const xs = cols.map((_, i) => cols.slice(0, i).reduce((s, v) => s + v, 0));
    g.fillStyle = '#8b9bb4';
    ['Sold', 'Bid', 'Price', 'Ask', 'Bought', 'Δliq'].forEach((h, i) => g.fillText(h, xs[i] + 4, header / 2));

    const maxSize = Math.max(1, ...rows.map((r) => Math.max(r.bidSize, r.askSize)));
    const maxRecent = Math.max(1, ...rows.map((r) => Math.max(r.recentBuy, r.recentSell)));
    const book = app.dom.book!;
    const bestBid = book.bids[0]?.[0];
    const bestAsk = book.asks[0]?.[0];
    // Enough decimals for the row size (forex 0.00001 → 5), never fewer than the usual 2.
    const dp = Math.min(8, Math.max(2, Math.ceil(-Math.log10(app.grid.rowSize) - 1e-9)));

    rows.forEach((r, i) => {
      const y = header + i * rowH;
      const mid = y + rowH / 2;
      if (i % 2) {
        g.fillStyle = '#120d0b';
        g.fillRect(0, y, W, rowH);
      }
      // bars
      if (r.bidSize) {
        g.fillStyle = 'rgba(30,136,229,0.45)';
        g.fillRect(xs[1], y + 1, (r.bidSize / maxSize) * cols[1], rowH - 2);
      }
      if (r.askSize) {
        g.fillStyle = 'rgba(239,83,80,0.45)';
        g.fillRect(xs[3], y + 1, (r.askSize / maxSize) * cols[3], rowH - 2);
      }
      if (r.recentSell) {
        g.fillStyle = 'rgba(255,93,115,0.5)';
        g.fillRect(xs[0] + cols[0] * (1 - r.recentSell / maxRecent), y + 1, (r.recentSell / maxRecent) * cols[0], rowH - 2);
      }
      if (r.recentBuy) {
        g.fillStyle = 'rgba(43,217,159,0.5)';
        g.fillRect(xs[4], y + 1, (r.recentBuy / maxRecent) * cols[4], rowH - 2);
      }
      const isBest = r.price === bestBid || r.price === bestAsk;
      g.fillStyle = isBest ? '#ffd54f' : '#f1e6d6';
      g.fillText(dp > 2 ? r.price.toFixed(dp) : fmt(r.price), xs[2] + 4, mid);
      g.fillStyle = '#f1e6d6';
      if (r.recentSell) g.fillText(compact(r.recentSell), xs[0] + 4, mid);
      if (r.bidSize) g.fillText(compact(r.bidSize), xs[1] + 4, mid);
      if (r.askSize) g.fillText(compact(r.askSize), xs[3] + 4, mid);
      if (r.recentBuy) g.fillText(compact(r.recentBuy), xs[4] + 4, mid);
      if (Math.abs(r.liquidityChange) >= 1) {
        g.fillStyle = r.liquidityChange > 0 ? '#2bd99f' : '#ff5d73';
        g.fillText((r.liquidityChange > 0 ? '+' : '') + compact(Math.round(r.liquidityChange)), xs[5] + 2, mid);
      }
    });

    this.layout = { header, rowH, prices: rows.map((r) => r.price), mid: xs[2] + cols[2] / 2 };
    // Working orders / position levels: a tag at the right edge of the price column.
    for (const m of this.marks?.() ?? []) {
      const i = rows.findIndex((r) => Math.abs(r.price - m.price) < 1e-9);
      const j = i >= 0 ? i : rows.reduce((b, r, k) => (Math.abs(r.price - m.price) < Math.abs(rows[b].price - m.price) ? k : b), 0);
      if (i < 0 && (m.price > rows[0].price + 1e-9 || m.price < rows[rows.length - 1].price - 1e-9)) continue;
      const y = header + j * rowH;
      g.font = '10px system-ui, sans-serif';
      const w = g.measureText(m.label).width + 6;
      g.fillStyle = m.color;
      g.fillRect(xs[2] + cols[2] - w - 1, y + 2, w, rowH - 4);
      g.fillStyle = '#0e0a09';
      g.fillText(m.label, xs[2] + cols[2] - w + 2, y + rowH / 2);
      g.font = '11px ui-monospace, Consolas, monospace';
    }

    // Book imbalance gauge.
    const imb = app.dom.bookImbalance(10);
    const gy = H - footer + 6;
    g.fillStyle = '#172030';
    g.fillRect(8, gy, W - 16, 10);
    g.fillStyle = imb >= 0 ? '#1e88e5' : '#ef5350';
    const half = (W - 16) / 2;
    g.fillRect(8 + half, gy, imb * half, 10);
    g.fillStyle = '#8b9bb4';
    g.font = '10px system-ui, sans-serif';
    g.fillText(`Book imbalance (10 lvls) ${(imb * 100).toFixed(0)}%`, 10, gy + 20);
  }
}
