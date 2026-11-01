import { AuctionVista, DepthSalesTracker, LiquidityTracker, TapeAggregator, TapePrint } from '../core/tape';
import { compact, fmt } from './chart';

/** Order-flow tape panels: Time & Sales (DOM), Depth & Sales, Auction Vista, Liquidity Tracker (Canvas). */

const C = {
  bg: '#0e0a09',
  stripe: '#120d0b',
  grid: '#172030',
  text: '#8b9bb4',
  bright: '#f1e6d6',
  buy: '#2bd99f',
  sell: '#ff5d73',
  buyFill: 'rgba(43,217,159,0.5)',
  sellFill: 'rgba(255,93,115,0.5)',
  bidBook: 'rgba(30,136,229,0.45)',
  askBook: 'rgba(239,83,80,0.45)',
  added: '#4fc3f7',
  pulled: '#ffb74d',
  last: '#ffd54f',
};

const MONO = '11px ui-monospace, Consolas, monospace';
const SMALL = '10px system-ui, sans-serif';

/** DPR-aware canvas prep shared by the canvas panels. Returns undefined when hidden / zero-size. */
function prep(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D): { g: CanvasRenderingContext2D; W: number; H: number } | undefined {
  const W = canvas.clientWidth;
  const H = canvas.clientHeight;
  if (W <= 0 || H <= 0) return undefined;
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = C.bg;
  ctx.fillRect(0, 0, W, H);
  ctx.font = MONO;
  ctx.textBaseline = 'middle';
  return { g: ctx, W, H };
}

function message(g: CanvasRenderingContext2D, text: string): void {
  g.fillStyle = C.text;
  g.fillText(text, 10, 20);
}

function clock(ts: number): string {
  const d = new Date(ts);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

function age(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  return `${Math.floor(ms / 60_000)}m${String(Math.floor((ms % 60_000) / 1000)).padStart(2, '0')}`;
}

// ── Time & Sales ──────────────────────────────────────────────────────────────

/**
 * Virtualised time & sales list, newest on top. Only visible rows exist in the DOM. Colour by aggressor,
 * bold + tinted background for large prints, size-filter input in the header, and the list freezes while
 * hovered (so a print can be read) — new prints are applied when the pointer leaves.
 */
export class TimeAndSalesView {
  private readonly root: HTMLDivElement;
  private readonly viewport: HTMLDivElement;
  private readonly spacer: HTMLDivElement;
  private readonly status: HTMLSpanElement;
  private readonly filter: HTMLInputElement;
  private readonly pool: HTMLDivElement[] = [];
  private rows: TapePrint[] = [];
  private paused = false;
  private lastVersion = -1;
  private lastMin = -1;
  private tape?: TapeAggregator;
  readonly rowH = 18;
  /** Include the still-open parent print at the top. */
  showPending = true;

  constructor(private readonly container: HTMLElement) {
    this.root = document.createElement('div');
    Object.assign(this.root.style, {
      display: 'flex', flexDirection: 'column', height: '100%', width: '100%', background: C.bg,
      color: C.bright, font: MONO, overflow: 'hidden',
    } as CSSStyleDeclaration);

    const header = document.createElement('div');
    Object.assign(header.style, {
      display: 'flex', alignItems: 'center', gap: '6px', padding: '3px 6px', color: C.text,
      borderBottom: `1px solid ${C.grid}`, flex: '0 0 auto', font: SMALL,
    } as CSSStyleDeclaration);
    const label = document.createElement('span');
    label.textContent = 'Min size';
    this.filter = document.createElement('input');
    this.filter.type = 'number';
    this.filter.min = '0';
    this.filter.value = '0';
    Object.assign(this.filter.style, {
      width: '64px', background: '#120d0b', color: C.bright, border: `1px solid ${C.grid}`, font: SMALL, padding: '1px 3px',
    } as CSSStyleDeclaration);
    this.filter.addEventListener('input', () => {
      const v = Number(this.filter.value);
      if (this.tape) this.tape.minSize = Number.isFinite(v) && v > 0 ? v : 0;
      this.lastVersion = -1;
      if (this.tape) this.render(this.tape, true);
    });
    this.status = document.createElement('span');
    this.status.style.marginLeft = 'auto';
    header.append(label, this.filter, this.status);

    const cols = document.createElement('div');
    Object.assign(cols.style, {
      display: 'grid', gridTemplateColumns: '1.6fr 1fr 0.9fr 0.6fr', padding: '2px 6px', color: C.text,
      font: SMALL, flex: '0 0 auto',
    } as CSSStyleDeclaration);
    for (const h of ['Time', 'Price', 'Size', 'Lv']) {
      const s = document.createElement('span');
      s.textContent = h;
      cols.append(s);
    }

    this.viewport = document.createElement('div');
    Object.assign(this.viewport.style, { flex: '1 1 auto', overflowY: 'auto', position: 'relative' } as CSSStyleDeclaration);
    this.spacer = document.createElement('div');
    this.spacer.style.position = 'relative';
    this.viewport.append(this.spacer);
    this.viewport.addEventListener('scroll', () => this.paint());
    this.viewport.addEventListener('mouseenter', () => this.setPaused(true));
    this.viewport.addEventListener('mouseleave', () => this.setPaused(false));

    this.root.append(header, cols, this.viewport);
    container.append(this.root);
  }

  /** Current size-filter value. */
  get minSize(): number {
    return this.tape?.minSize ?? Number(this.filter.value) ?? 0;
  }

  render(tape: TapeAggregator, force = false): void {
    if (this.tape !== tape) {
      this.tape = tape;
      const v = Number(this.filter.value);
      tape.minSize = Number.isFinite(v) && v > 0 ? v : tape.minSize;
      this.filter.value = String(tape.minSize);
    }
    if (!this.container.isConnected || this.viewport.clientHeight <= 0) return;
    if (this.paused && !force) return;
    if (!force && tape.version === this.lastVersion && tape.minSize === this.lastMin) return;
    this.lastVersion = tape.version;
    this.lastMin = tape.minSize;
    const rows = tape.prints(tape.minSize);
    const p = this.showPending ? tape.pending() : undefined;
    if (p && p.size >= tape.minSize) rows.unshift(p);
    this.rows = rows;
    this.spacer.style.height = `${rows.length * this.rowH}px`;
    this.status.textContent = `${rows.length} prints · med ${compact(tape.median())}`;
    this.paint();
  }

  destroy(): void {
    this.root.remove();
  }

  private setPaused(p: boolean): void {
    this.paused = p;
    this.status.style.color = p ? C.last : C.text;
    if (p) this.status.textContent = 'Paused';
    else if (this.tape) this.render(this.tape, true);
  }

  private paint(): void {
    const top = this.viewport.scrollTop;
    const h = this.viewport.clientHeight;
    const first = Math.max(0, Math.floor(top / this.rowH) - 2);
    const last = Math.min(this.rows.length, Math.ceil((top + h) / this.rowH) + 2);
    const need = Math.max(0, last - first);
    while (this.pool.length < need) {
      const el = document.createElement('div');
      Object.assign(el.style, {
        position: 'absolute', left: '0', right: '0', height: `${this.rowH}px`, lineHeight: `${this.rowH}px`,
        display: 'grid', gridTemplateColumns: '1.6fr 1fr 0.9fr 0.6fr', padding: '0 6px', whiteSpace: 'nowrap',
      } as CSSStyleDeclaration);
      for (let i = 0; i < 4; i++) el.append(document.createElement('span'));
      this.spacer.append(el);
      this.pool.push(el);
    }
    for (let i = 0; i < this.pool.length; i++) {
      const el = this.pool[i];
      const idx = first + i;
      const r = i < need ? this.rows[idx] : undefined;
      if (!r) {
        el.style.display = 'none';
        continue;
      }
      el.style.display = 'grid';
      el.style.top = `${idx * this.rowH}px`;
      const col = r.side === 'buy' ? C.buy : C.sell;
      el.style.color = col;
      el.style.fontWeight = r.large ? '700' : '400';
      el.style.background = r.large ? (r.side === 'buy' ? 'rgba(43,217,159,0.16)' : 'rgba(255,93,115,0.16)') : idx % 2 ? C.stripe : 'transparent';
      el.title = `${r.fills} fills · ${fmt(r.low)}–${fmt(r.high)} · ${r.multiple.toFixed(1)}× median`;
      const [a, b, c, d] = el.children as unknown as HTMLSpanElement[];
      a.textContent = clock(r.ts);
      a.style.color = C.text;
      b.textContent = fmt(r.vwap);
      c.textContent = compact(r.size);
      d.textContent = r.levels > 1 ? String(r.levels) : '';
    }
  }
}

// ── Depth & Sales ─────────────────────────────────────────────────────────────

/** Ladder: Sold | Bid | Price | Ask | Bought | Added | Pulled (decayed totals; last event flashes). */
export class DepthSalesView {
  private readonly ctx: CanvasRenderingContext2D;
  /** Highlight the last event at a row for this long, ms. */
  flashMs = 1500;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d', { alpha: false })!;
  }

  render(model: DepthSalesTracker, now?: number): void {
    const s = prep(this.canvas, this.ctx);
    if (!s) return;
    const { g, W, H } = s;
    const rowH = 17;
    const header = 20;
    const each = Math.max(3, Math.floor((H - header) / rowH / 2));
    const rows = model.rows(each, now);
    if (!rows.length) return message(g, 'Waiting for book…');
    const t = now ?? Math.max(model.book?.ts ?? 0, rows.reduce((m, r) => Math.max(m, r.last?.ts ?? 0), 0));

    const cols = [0.13, 0.15, 0.16, 0.15, 0.13, 0.14, 0.14].map((f) => f * W);
    const xs = cols.map((_, i) => cols.slice(0, i).reduce((a, v) => a + v, 0));
    g.fillStyle = C.text;
    g.font = SMALL;
    ['Sold', 'Bid', 'Price', 'Ask', 'Bought', 'Added', 'Pulled'].forEach((h, i) => g.fillText(h, xs[i] + 4, header / 2));
    g.font = MONO;

    const maxBook = Math.max(1, ...rows.map((r) => Math.max(r.bidSize, r.askSize)));
    const maxTr = Math.max(1, ...rows.map((r) => Math.max(r.tradedBid, r.tradedAsk)));
    const maxChg = Math.max(1, ...rows.map((r) => Math.max(r.added, r.pulled)));
    const book = model.book;
    const bestBid = book?.bids[0] ? model.grid.row(book.bids[0][0]) : undefined;
    const bestAsk = book?.asks[0] ? model.grid.row(book.asks[0][0]) : undefined;

    rows.forEach((r, i) => {
      const y = header + i * rowH;
      const mid = y + rowH / 2;
      if (y > H) return;
      if (i % 2) {
        g.fillStyle = C.stripe;
        g.fillRect(0, y, W, rowH);
      }
      // Flash the cell of a fresh event.
      if (r.last && t - r.last.ts <= this.flashMs) {
        const a = 0.35 * (1 - (t - r.last.ts) / this.flashMs);
        const ci = r.last.kind === 'traded' ? (r.last.side === 'bid' ? 0 : 4) : r.last.side === 'bid' ? 1 : 3;
        g.fillStyle = r.last.kind === 'pulled' ? `rgba(255,183,77,${a})` : r.last.kind === 'added' ? `rgba(79,195,247,${a})` : `rgba(255,255,255,${a})`;
        g.fillRect(xs[ci], y, cols[ci], rowH);
      }
      const bar = (ci: number, v: number, max: number, color: string, fromRight = false) => {
        if (v <= 0) return;
        const w = Math.min(1, v / max) * cols[ci];
        g.fillStyle = color;
        g.fillRect(fromRight ? xs[ci] + cols[ci] - w : xs[ci], y + 1, w, rowH - 2);
      };
      bar(0, r.tradedBid, maxTr, C.sellFill, true);
      bar(1, r.bidSize, maxBook, C.bidBook, true);
      bar(3, r.askSize, maxBook, C.askBook);
      bar(4, r.tradedAsk, maxTr, C.buyFill);
      bar(5, r.added, maxChg, 'rgba(79,195,247,0.35)');
      bar(6, r.pulled, maxChg, 'rgba(255,183,77,0.35)');

      g.fillStyle = r.row === bestBid || r.row === bestAsk ? C.last : C.bright;
      g.fillText(fmt(r.price), xs[2] + 4, mid);
      g.fillStyle = C.bright;
      const txt = (ci: number, v: number) => {
        if (v >= 0.5) g.fillText(compact(Math.round(v)), xs[ci] + 4, mid);
      };
      txt(0, r.tradedBid);
      txt(1, r.bidSize);
      txt(3, r.askSize);
      txt(4, r.tradedAsk);
      g.fillStyle = C.added;
      txt(5, r.added);
      g.fillStyle = C.pulled;
      txt(6, r.pulled);
    });
  }
}

// ── Auction Vista ─────────────────────────────────────────────────────────────

/**
 * Time × price grid: one column per slice (oldest left), each traded row drawn as a horizontal pair of
 * bars from the column centre — sells (hit bid) to the left in red, buys (lifted offer) to the right in
 * green. Slice high/low range is a thin grey line; dashed yellow line is the current price.
 */
export class AuctionVistaView {
  private readonly ctx: CanvasRenderingContext2D;
  /** Max rows to draw vertically before compressing (rows merge visually). */
  minRowPx = 3;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d', { alpha: false })!;
  }

  render(model: AuctionVista, now?: number): void {
    const s = prep(this.canvas, this.ctx);
    if (!s) return;
    const { g, W, H } = s;
    const snap = model.snapshot(now);
    if (snap.high === undefined || snap.low === undefined) return message(g, 'Waiting for trades…');

    const axisW = 62;
    const top = 16;
    const bottom = 16;
    const plotW = W - axisW;
    const plotH = H - top - bottom;
    if (plotW <= 20 || plotH <= 20) return;
    const grid = model.grid;
    let hiRow = grid.row(snap.high) + 1;
    let loRow = grid.row(snap.low) - 1;
    if (snap.lastPrice !== undefined) {
      hiRow = Math.max(hiRow, grid.row(snap.lastPrice) + 1);
      loRow = Math.min(loRow, grid.row(snap.lastPrice) - 1);
    }
    const nRows = hiRow - loRow + 1;
    const rowPx = Math.max(this.minRowPx, plotH / nRows);
    const yOf = (row: number) => top + (hiRow - row) * (plotH / nRows) + (plotH / nRows - Math.min(rowPx, plotH / nRows)) / 2;
    const cy = (row: number) => top + (hiRow - row + 0.5) * (plotH / nRows);
    const colW = plotW / snap.slices.length;
    const barH = Math.max(1, Math.min(rowPx, plotH / nRows) - 1);

    // Column separators.
    g.strokeStyle = C.grid;
    g.lineWidth = 1;
    for (let i = 1; i < snap.slices.length; i++) {
      const x = Math.round(i * colW) + 0.5;
      g.beginPath();
      g.moveTo(x, top);
      g.lineTo(x, top + plotH);
      g.stroke();
    }

    const max = Math.max(1, snap.maxLevel);
    snap.slices.forEach((sl, i) => {
      const x0 = i * colW;
      const cx = x0 + colW / 2;
      const half = colW / 2 - 2;
      if (sl.high !== undefined && sl.low !== undefined) {
        g.strokeStyle = '#3a4a63';
        g.beginPath();
        g.moveTo(Math.round(cx) + 0.5, cy(grid.row(sl.high)) - 3);
        g.lineTo(Math.round(cx) + 0.5, cy(grid.row(sl.low)) + 3);
        g.stroke();
      }
      for (const l of sl.levels) {
        const y = yOf(l.row);
        if (l.bid > 0) {
          const w = (l.bid / max) * half;
          g.fillStyle = C.sell;
          g.fillRect(cx - w, y, w, barH);
        }
        if (l.ask > 0) {
          const w = (l.ask / max) * half;
          g.fillStyle = C.buy;
          g.fillRect(cx, y, w, barH);
        }
      }
      // Slice delta label.
      if (colW >= 26 && (sl.buy || sl.sell)) {
        const d = sl.buy - sl.sell;
        g.font = SMALL;
        g.fillStyle = d >= 0 ? C.buy : C.sell;
        g.textAlign = 'center';
        g.fillText(compact(d), cx, H - bottom / 2);
        g.textAlign = 'left';
      }
    });

    // Price axis.
    g.font = SMALL;
    g.fillStyle = C.text;
    const labelEvery = Math.max(1, Math.ceil(14 / (plotH / nRows)));
    for (let row = hiRow; row >= loRow; row--) {
      if ((hiRow - row) % labelEvery) continue;
      g.fillText(fmt(grid.price(row)), plotW + 6, cy(row));
    }
    if (snap.lastPrice !== undefined) {
      const y = Math.round(cy(grid.row(snap.lastPrice))) + 0.5;
      g.strokeStyle = C.last;
      g.setLineDash([4, 3]);
      g.beginPath();
      g.moveTo(0, y);
      g.lineTo(plotW, y);
      g.stroke();
      g.setLineDash([]);
      g.fillStyle = C.last;
      g.fillRect(plotW + 2, y - 7, axisW - 4, 14);
      g.fillStyle = C.bg;
      g.fillText(fmt(snap.lastPrice), plotW + 6, y);
    }
    g.fillStyle = C.text;
    g.fillText(`Auction Vista · ${snap.slices.length} × ${age(model.sliceMs)}`, 6, top / 2);
  }
}

// ── Liquidity Tracker ─────────────────────────────────────────────────────────

/**
 * Top: per rolling window, bid side (added ↑ / pulled ↓) and ask side, plus net. Bottom: ladder of
 * resting levels around the mid with a bar proportional to how long each level has persisted.
 */
export class LiquidityTrackerView {
  private readonly ctx: CanvasRenderingContext2D;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d', { alpha: false })!;
  }

  render(model: LiquidityTracker, now?: number): void {
    const s = prep(this.canvas, this.ctx);
    if (!s) return;
    const { g, W, H } = s;
    const wins = model.windows(now);
    const lineH = 16;

    // Window summary table.
    g.font = SMALL;
    g.fillStyle = C.text;
    const cx = [6, 0.16 * W, 0.4 * W, 0.64 * W, 0.86 * W];
    ['Window', 'Bid +add / −pull', 'Ask +add / −pull', 'Net (bid−ask)'].forEach((h, i) => g.fillText(h, cx[i], 10));
    const maxV = Math.max(1, ...wins.flatMap((w) => [w.bidAdded, w.bidPulled, w.askAdded, w.askPulled]));
    g.font = MONO;
    wins.forEach((w, i) => {
      const y = 20 + i * (lineH * 2);
      if (y + lineH * 2 > H) return;
      g.fillStyle = C.bright;
      g.fillText(age(w.windowMs), cx[0], y + lineH);
      const pair = (x: number, added: number, pulled: number, net: number) => {
        const bw = 0.22 * W;
        g.fillStyle = 'rgba(79,195,247,0.4)';
        g.fillRect(x, y + 2, (added / maxV) * bw, lineH - 4);
        g.fillStyle = 'rgba(255,183,77,0.4)';
        g.fillRect(x, y + lineH + 2, (pulled / maxV) * bw, lineH - 4);
        g.fillStyle = C.added;
        g.fillText('+' + compact(Math.round(added)), x + 3, y + lineH / 2);
        g.fillStyle = C.pulled;
        g.fillText('−' + compact(Math.round(pulled)), x + 3, y + lineH * 1.5);
        g.fillStyle = net >= 0 ? C.buy : C.sell;
        g.fillText((net >= 0 ? '+' : '') + compact(Math.round(net)), x + bw * 0.62, y + lineH);
      };
      pair(cx[1], w.bidAdded, w.bidPulled, w.bidNet);
      pair(cx[2], w.askAdded, w.askPulled, w.askNet);
      g.fillStyle = w.net >= 0 ? C.buy : C.sell;
      g.fillText((w.net >= 0 ? '+' : '') + compact(Math.round(w.net)), cx[4] - 0.08 * W, y + lineH);
      g.fillStyle = C.grid;
      g.fillRect(0, y + lineH * 2 - 1, W, 1);
    });

    // Persistence ladder.
    const top = 20 + wins.length * lineH * 2 + 8;
    const rowH = 15;
    const avail = H - top - 14;
    if (avail < rowH * 3) return;
    g.font = SMALL;
    g.fillStyle = C.text;
    g.fillText('Resting liquidity — age', 6, top);
    const each = Math.max(1, Math.floor(avail / rowH / 2));
    const rows = model.persistence(each, now);
    if (!rows.length) {
      g.fillText('Waiting for book…', 6, top + 16);
      return;
    }
    const maxAge = Math.max(1000, ...rows.map((r) => r.restingMs));
    const maxSize = Math.max(1, ...rows.map((r) => r.size));
    const priceW = 64;
    const sizeW = 52;
    const barX = priceW + sizeW;
    const barW = W - barX - 50;
    g.font = MONO;
    rows.slice(0, Math.floor(avail / rowH)).forEach((r, i) => {
      const y = top + 10 + i * rowH;
      if (i % 2) {
        g.fillStyle = C.stripe;
        g.fillRect(0, y, W, rowH);
      }
      const mid = y + rowH / 2;
      g.fillStyle = C.bright;
      g.fillText(fmt(r.price), 6, mid);
      g.fillStyle = r.side === 'bid' ? C.bidBook : C.askBook;
      g.fillRect(priceW, y + 2, (r.size / maxSize) * (sizeW - 4), rowH - 4);
      g.fillStyle = C.bright;
      g.fillText(compact(r.size), priceW + 2, mid);
      const a = Math.min(1, Math.sqrt(r.restingMs / maxAge));
      g.fillStyle = r.side === 'bid' ? 'rgba(30,136,229,0.7)' : 'rgba(239,83,80,0.7)';
      g.fillRect(barX, y + 3, Math.max(1, a * barW), rowH - 6);
      g.fillStyle = C.text;
      g.fillText(age(r.restingMs), barX + barW + 4, mid);
    });
  }
}
