import { KeyValueStore, newId, TP } from '../analysis/drawings';
import {
  gannBox,
  gannCycles,
  gannFan,
  gannLinePriceAt,
  GannItem,
  GannTool,
  hitTestGann,
  loadGannItems,
  saveGannItems,
  squareOf9,
} from '../analysis/gann';
import type { ChartTransform } from './chart';

export type { GannItem, GannTool } from '../analysis/gann';

/**
 * Canvas overlay + click state machine for user-placed Gann items. Purple family so it never clashes with
 * the yellow user drawings / cyan auto-fib.
 *
 * Mounting (in main.ts):
 *   const gann = new GannOverlay({ barMs: () => app.cfg.timeframeMs, autoScale: () => scaleFromAtr(hi, lo, cl) });
 *   gann.load(symbol);                                    // on connect / symbol change
 *   chart.overlay = (g, t) => { prevOverlay?.(g, t); gann.draw(g, t); };
 *   canvas click (when a Gann tool is active): gann.handleClick({t: t.xToTs(x), p: t.yToP(y)}, tool) → app.dirty = true
 */

const C = {
  main: '#ba68c8',
  light: '#ce93d8',
  pale: '#e1bee7',
  dark: '#8e24aa',
  fill: 'rgba(186,104,200,0.06)',
};

export interface GannOverlayOptions {
  /** Current bar duration in ms (fan + bar cycles). */
  barMs: () => number;
  /** Fan scale (price per bar) when `fanScale` is not set — e.g. ATR of the loaded bars. */
  autoScale?: () => number | undefined;
  /** Defaults to window.localStorage when available. */
  store?: KeyValueStore;
  /** Called after any change (add/remove/load) — e.g. () => (app.dirty = true). */
  onChange?: () => void;
}

export class GannOverlay {
  items: GannItem[] = [];
  /** Manual fan scale (price per bar); undefined/≤0 → autoScale(), then 0.1% of the clicked price. */
  fanScale?: number;
  fanDir: 'up' | 'down' = 'up';
  cycleMode: 'bars' | 'days' = 'bars';
  /** First click of a two-click tool (box). */
  pending?: TP;
  selected?: string;
  private symbol = 'default';

  constructor(private readonly opts: GannOverlayOptions) {}

  private get store(): KeyValueStore | undefined {
    if (this.opts.store) return this.opts.store;
    try {
      return typeof localStorage !== 'undefined' ? localStorage : undefined;
    } catch {
      return undefined;
    }
  }

  /** Loads items for a symbol (key trademax.gann.<SYMBOL>). */
  load(symbol: string): void {
    this.symbol = symbol || 'default';
    this.pending = undefined;
    this.selected = undefined;
    const s = this.store;
    this.items = s ? loadGannItems(s, this.symbol) : [];
    this.opts.onChange?.();
  }

  save(): void {
    const s = this.store;
    try {
      if (s) saveGannItems(s, this.symbol, this.items);
    } catch {
      /* storage full/unavailable */
    }
    this.opts.onChange?.();
  }

  /** Resets the two-click state (call on tool change / Escape). */
  cancel(): void {
    this.pending = undefined;
    this.opts.onChange?.();
  }

  /**
   * Click state machine. fan / sq9 / cycles complete on one click; box needs two (first click is kept in
   * `pending`). Returns the item created by this click, if any (already added + saved).
   */
  handleClick(q: TP, tool: GannTool): GannItem | undefined {
    let item: GannItem | undefined;
    const barMs = Math.max(1, this.opts.barMs());
    switch (tool) {
      case 'fan': {
        const auto = this.opts.autoScale?.();
        const scale = this.fanScale && this.fanScale > 0 ? this.fanScale : auto && auto > 0 ? auto : Math.abs(q.p) * 0.001 || 1;
        item = { id: newId(), kind: 'fan', anchor: q, scale, barMs, dir: this.fanDir };
        break;
      }
      case 'sq9':
        item = { id: newId(), kind: 'sq9', anchor: q };
        break;
      case 'cycles':
        item = { id: newId(), kind: 'cycles', anchor: q, barMs, mode: this.cycleMode };
        break;
      case 'box':
        if (!this.pending) {
          this.pending = q;
          this.opts.onChange?.();
          return undefined;
        }
        item = { id: newId(), kind: 'box', anchor: this.pending, second: q };
        this.pending = undefined;
        break;
    }
    this.items.push(item);
    this.save();
    return item;
  }

  /** Top-most item under q (tolerance in t/p units, e.g. {t: 6·msPerPx, p: 6·pricePerPx}). */
  hit(q: TP, tol: { t: number; p: number }): GannItem | undefined {
    for (let i = this.items.length - 1; i >= 0; i--) if (hitTestGann(this.items[i], q, tol)) return this.items[i];
    return undefined;
  }

  /** Selects the item under q (or clears selection); returns it. */
  select(q: TP, tol: { t: number; p: number }): GannItem | undefined {
    const h = this.hit(q, tol);
    this.selected = h?.id;
    this.opts.onChange?.();
    return h;
  }

  remove(id: string | undefined = this.selected): boolean {
    if (!id) return false;
    const n = this.items.length;
    this.items = this.items.filter((i) => i.id !== id);
    if (this.selected === id) this.selected = undefined;
    if (this.items.length === n) return false;
    this.save();
    return true;
  }

  clear(): void {
    this.items = [];
    this.pending = undefined;
    this.selected = undefined;
    this.save();
  }

  draw(g: CanvasRenderingContext2D, t: ChartTransform, items: GannItem[] = this.items): void {
    g.save();
    g.beginPath();
    g.rect(0, 0, t.plotRight, t.priceBottom);
    g.clip();
    g.font = '10px system-ui, sans-serif';
    const tRight = t.xToTs(t.plotRight);
    for (const it of items) {
      if (it.hidden) continue;
      const sel = it.id === this.selected;
      g.lineWidth = sel ? 2 : 1;
      switch (it.kind) {
        case 'fan':
          this.drawFan(g, t, it, tRight, sel);
          break;
        case 'box':
          this.drawBox(g, t, it.anchor, it.second, sel);
          break;
        case 'sq9':
          this.drawSq9(g, t, it.anchor, sel);
          break;
        case 'cycles':
          this.drawCycles(g, t, it, sel);
          break;
      }
      dot(g, t, it.anchor, sel ? '#ffffff' : C.main);
    }
    if (this.pending) dot(g, t, this.pending, '#ffffff');
    g.restore();
  }

  private drawFan(g: CanvasRenderingContext2D, t: ChartTransform, it: Extract<GannItem, { kind: 'fan' }>, tRight: number, sel: boolean): void {
    const tEnd = Math.max(tRight, it.anchor.t);
    const x0 = t.tsToX(it.anchor.t);
    const y0 = t.pToY(it.anchor.p);
    for (const l of gannFan({ pivot: it.anchor, scale: it.scale, barMs: it.barMs, dir: it.dir })) {
      const is11 = l.label === '1x1';
      g.strokeStyle = g.fillStyle = sel ? '#ffffff' : is11 ? C.main : C.light;
      g.setLineDash(is11 ? [] : [4, 3]);
      const pEnd = gannLinePriceAt(l, tEnd);
      const x1 = t.tsToX(tEnd);
      const y1 = t.pToY(pEnd);
      seg(g, x0, y0, x1, y1);
      // Label where the line leaves the visible area (right edge or top/bottom).
      const yl = Math.max(10, Math.min(t.priceBottom - 4, y1));
      const xl = y1 === yl ? x1 - 30 : x0 + ((x1 - x0) * (yl - y0)) / (y1 - y0 || 1) - 14;
      g.fillText(l.label, Math.min(t.plotRight - 30, Math.max(x0 + 2, xl)), yl - 2);
    }
    g.setLineDash([]);
    g.fillStyle = C.pale;
    g.fillText(`Gann fan · 1x1 = ${fmtNum(it.scale)}/bar`, x0 + 4, y0 + (it.dir === 'up' ? 12 : -6));
  }

  private drawBox(g: CanvasRenderingContext2D, t: ChartTransform, a: TP, b: TP, sel: boolean): void {
    const box = gannBox(a, b);
    const xa = t.tsToX(a.t), xb = t.tsToX(b.t), ya = t.pToY(a.p), yb = t.pToY(b.p);
    g.fillStyle = C.fill;
    g.fillRect(Math.min(xa, xb), Math.min(ya, yb), Math.abs(xb - xa), Math.abs(yb - ya));
    g.strokeStyle = sel ? '#ffffff' : C.main;
    g.strokeRect(Math.min(xa, xb), Math.min(ya, yb), Math.abs(xb - xa), Math.abs(yb - ya));
    g.setLineDash([2, 3]);
    g.strokeStyle = g.fillStyle = sel ? '#ffffff' : C.light;
    for (const lv of box.prices) {
      if (lv.ratio === 0 || lv.ratio === 1) continue;
      const y = t.pToY(lv.p);
      seg(g, xa, y, xb, y);
      g.fillText(`${lv.ratio}  ${fmtNum(lv.p)}`, Math.max(xa, xb) + 3, y + 3);
    }
    for (const lv of box.times) {
      if (lv.ratio === 0 || lv.ratio === 1) continue;
      const x = t.tsToX(lv.t);
      seg(g, x, ya, x, yb);
      g.fillText(String(lv.ratio), x + 2, Math.max(ya, yb) + 11);
    }
    g.setLineDash([]);
    g.strokeStyle = sel ? '#ffffff' : C.dark;
    for (const d of box.diagonals) seg(g, t.tsToX(d.a.t), t.pToY(d.a.p), t.tsToX(d.b.t), t.pToY(d.b.p));
  }

  private drawSq9(g: CanvasRenderingContext2D, t: ChartTransform, a: TP, sel: boolean): void {
    const x0 = t.tsToX(a.t);
    g.strokeStyle = g.fillStyle = sel ? '#ffffff' : C.main;
    seg(g, x0, t.pToY(a.p), t.plotRight, t.pToY(a.p));
    g.fillText(`Sq9 ${fmtNum(a.p)}`, x0 + 4, t.pToY(a.p) - 3);
    g.setLineDash([6, 3]);
    for (const lv of squareOf9(a.p)) {
      const y = t.pToY(lv.p);
      if (y < -20 || y > t.priceBottom + 20) continue;
      g.strokeStyle = g.fillStyle = sel ? '#ffffff' : Math.abs(lv.deg) >= 180 ? C.dark : C.light;
      seg(g, x0, y, t.plotRight, y);
      g.fillText(`${lv.deg > 0 ? '+' : ''}${lv.deg}°  ${fmtNum(lv.p)}`, t.plotRight - 92, y - 2);
    }
    g.setLineDash([]);
  }

  private drawCycles(g: CanvasRenderingContext2D, t: ChartTransform, it: Extract<GannItem, { kind: 'cycles' }>, sel: boolean): void {
    g.setLineDash([3, 4]);
    for (const c of gannCycles(it.anchor.t, it.mode, it.barMs)) {
      const x = t.tsToX(c.t);
      if (x < 0 || x > t.plotRight) continue;
      g.strokeStyle = g.fillStyle = sel ? '#ffffff' : c.count === 90 || c.count === 180 || c.count === 360 ? C.main : C.light;
      seg(g, x, 0, x, t.priceBottom);
      g.fillText(c.label, x + 2, 11);
    }
    g.setLineDash([]);
  }
}

function seg(g: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number): void {
  g.beginPath();
  g.moveTo(x0, y0);
  g.lineTo(x1, y1);
  g.stroke();
}

function dot(g: CanvasRenderingContext2D, t: ChartTransform, p: TP, color: string): void {
  g.fillStyle = color;
  g.beginPath();
  g.arc(t.tsToX(p.t), t.pToY(p.p), 3, 0, Math.PI * 2);
  g.fill();
}

function fmtNum(x: number): string {
  const a = Math.abs(x);
  return x.toFixed(a >= 1000 ? 1 : a >= 1 ? 2 : 5);
}
