/**
 * Shared per-frame label layout + chart density (pure; no DOM). ChartView creates one LabelBoard per render
 * and hands it to every overlay layer on `ChartTransform.labels`; layers queue their text instead of drawing
 * it, and the board resolves and paints everything once, after the last layer:
 *
 *  - price labels (`price()`): one right-aligned column at the plot's right edge. Sorted by price, merged when
 *    several land on the same tick ("pVAL · Week open 78200"), dropped lowest-priority-first when there is
 *    no room / over the density cap, then nudged apart vertically with a leader tick to the true price;
 *  - inline labels (`text()`): resolved highest priority first and skipped when they would overlap anything
 *    already placed (column labels, reserved boxes, other inline labels);
 *  - `place()`: synchronous inline collision check for callers that need the geometry immediately;
 *  - `reserve()`: a box nothing may cover (pinned setup tags, stat strips).
 *
 * Priority (higher wins): live price > position / setup entry-SL-TP > session POC/VAH/VAL/VWAP >
 * key levels (prior day H/L, opens) > HVN/LVN > others > markers.
 *
 * Density: `DENSITY[level]` scales how much each layer may show; `makeDensity()` adds the per-frame helpers
 * (fade by distance from price, history cut-off, nearest-N selection) that layers read from `t.density`.
 */

export const LABEL_FONT = '10px system-ui, -apple-system, "Segoe UI", sans-serif';
export const LABEL_BG = 'rgba(14,10,9,0.86)';
/** Row height of a column label, px. */
export const LABEL_H = 14;
/** Height used for inline text boxes, px. */
export const INLINE_H = 12;

/** Label priorities. */
export const LP = { live: 100, position: 90, setup: 85, session: 70, key: 60, hvn: 50, other: 30, marker: 20 } as const;

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PriceLabelReq {
  price: number;
  /** Name shown before the price ("VWAP", "pVAL", "ORH"…). */
  text: string;
  color: string;
  priority: number;
  /** Pixel y of the price (default: the board's price → y mapping). */
  y?: number;
  /** Append the tick-rounded price (default true). */
  showPrice?: boolean;
}

export interface InlineReq {
  x: number;
  y: number;
  text: string;
  color: string;
  priority?: number;
  align?: 'left' | 'center' | 'right';
  baseline?: 'alphabetic' | 'middle' | 'top' | 'bottom';
  /** Dark backing box (true = theme background, or a CSS colour). */
  bg?: boolean | string;
}

export interface PlaceReq extends Rect {
  priority?: number;
  side?: 'inline';
}

export interface ColumnItem {
  /** Resolved centre y. */
  y: number;
  /** True price y. */
  desiredY: number;
  text: string;
  color: string;
  priority: number;
  price: number;
  w: number;
  /** Invisible obstacle (live price). */
  ghost?: boolean;
  /** Label names without the price (stability key). */
  name?: string;
}

export interface InlineItem extends Rect {
  text: string;
  color: string;
  bg?: string;
  /** Text anchor (left x, alphabetic baseline). */
  tx: number;
  ty: number;
}

export interface LabelBoardOptions {
  /** Text width in px at LABEL_FONT. */
  measure: (text: string) => number;
  /** Price → pixel y. */
  toY: (p: number) => number;
  top: number;
  bottom: number;
  /** Right edge of the plot (column labels are right-aligned to it). */
  right: number;
  /** Instrument tick / row size: "same price" merging (and rounding unless `fmt` is given). */
  tick: number;
  /** Price → text (default: formatPrice with `tick`). */
  fmt?: (p: number) => string;
  maxPriceLabels?: number;
  maxInlineLabels?: number;
  /** Widest column label, px. */
  maxColumnW?: number;
  /** Column label names / inline texts shown last frame: preferred when labels compete for room (no flicker). */
  prevColumn?: ReadonlySet<string>;
  prevInline?: ReadonlySet<string>;
}

// ───────────────────────────── Number formatting ─────────────────────────────

/** Decimals needed to show multiples of `tick` exactly (0.5 → 1, 0.25 → 2, 5 → 0, 1e-5 → 5). */
export function tickDecimals(tick: number): number {
  if (!(tick > 0) || !Number.isFinite(tick)) return 2;
  const s = Number(tick.toPrecision(10)).toString();
  if (s.includes('e-')) return Math.min(10, Number(s.split('e-')[1]) + (s.split('e-')[0].split('.')[1]?.length ?? 0));
  const i = s.indexOf('.');
  return i < 0 ? 0 : Math.min(10, s.length - i - 1);
}

/** Rounds to the tick and prints exactly the tick's decimals (no 77514.0000001 noise). */
export function formatPrice(p: number, tick: number): string {
  if (!Number.isFinite(p)) return '—';
  if (!(tick > 0)) return p.toFixed(2);
  const d = tickDecimals(tick);
  const r = Math.round(p / tick) * tick;
  return (Object.is(r, -0) ? 0 : r).toFixed(d);
}

/**
 * Price step used for display. A row size ≤ 1 is the instrument tick (0.5, 0.25, 0.0001…); a larger footprint row
 * (Deribit BTC rows of 5 on a 0.5 tick) is an aggregation, so labels keep its decimals and round to 10^-d instead
 * of snapping a VWAP of 78096.4 to 78095.
 */
export function displayTick(rowSize: number): number {
  if (!(rowSize > 0)) return 0;
  return rowSize <= 1 ? rowSize : Math.pow(10, -tickDecimals(rowSize));
}

/**
 * Price step for text, checked against real prices. A row can be coarser than the instrument's tick (gold on Vest: rows of
 * 0.2, tick 0.1), and rounding to it would show 3641.9 as 3642.0. When the prices don't sit on the row, the coarsest
 * power of ten they do sit on is used, at most two decimals finer than the row.
 */
export function textTick(rowSize: number, prices: Iterable<number>): number {
  const row = displayTick(rowSize);
  if (!(row > 0) || rowSize > 1) return row;
  const ps = [...prices].filter((p) => Number.isFinite(p) && p !== 0);
  // The allowance covers float noise (3654.7999999999997), not a real half tick.
  const fits = (step: number) => ps.every((p) => Math.abs(p / step - Math.round(p / step)) < Math.max(1e-4, (Math.abs(p) / step) * 1e-11));
  if (fits(row)) return row;
  const d = tickDecimals(row);
  for (let k = d; k <= d + 2; k++) {
    const step = Number(`1e-${k}`);
    if (fits(step)) return step;
  }
  return Number(`1e-${d}`);
}

/** Compact volume used by every chart label: 845 · 12.4k · 125k · 3.1M · 1.20B (sub-1 values keep 2 significant digits). */
export function formatVolume(v: number): string {
  if (!Number.isFinite(v)) return '—';
  const a = Math.abs(v);
  const sign = v < 0 ? '−' : '';
  if (a >= 1e9) return `${sign}${(a / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${sign}${(a / 1e6).toFixed(1)}M`;
  if (a >= 1e5) return `${sign}${Math.round(a / 1e3)}k`;
  if (a >= 1e3) return `${sign}${(a / 1e3).toFixed(1)}k`;
  if (a >= 10) return `${sign}${Math.round(a)}`;
  if (a >= 1) return `${sign}${a.toFixed(1)}`;
  return a === 0 ? '0' : `${sign}${Number(a.toPrecision(2))}`;
}

// ───────────────────────────── Density ─────────────────────────────

export type DensityLevel = 'clean' | 'normal' | 'detailed';
export const DENSITY_LEVELS: readonly DensityLevel[] = ['clean', 'normal', 'detailed'];

export interface DensitySpec {
  level: DensityLevel;
  /** Right-column price labels. */
  maxPriceLabels: number;
  /** Inline labels (marker text, zone tags…). */
  maxInlineLabels: number;
  /** Big-print overlap thinning factor (×; higher = fewer bubbles). */
  printThin: number;
  /** Most big-print bubbles drawn at once. */
  maxPrints: number;
  /** Zones / levels per layer (nearest to price first). */
  maxZones: number;
  /** History objects older than this many sessions are hidden (Infinity = keep all). */
  historySessions: number;
  /** Objects farther than this fraction of the visible price span from the last price fade (Infinity = off). */
  fadeBeyond: number;
  /** Δ / CVD divergence lines kept (most recent). */
  maxDivergences: number;
}

export const DENSITY: Readonly<Record<DensityLevel, DensitySpec>> = {
  clean: { level: 'clean', maxPriceLabels: 6, maxInlineLabels: 12, printThin: 1.6, maxPrints: 12, maxZones: 3, historySessions: 1, fadeBeyond: 0.35, maxDivergences: 2 },
  normal: { level: 'normal', maxPriceLabels: 14, maxInlineLabels: 40, printThin: 1, maxPrints: 30, maxZones: 8, historySessions: 3, fadeBeyond: 0.6, maxDivergences: 4 },
  detailed: { level: 'detailed', maxPriceLabels: 40, maxInlineLabels: 150, printThin: 0.6, maxPrints: 120, maxZones: 40, historySessions: Infinity, fadeBeyond: Infinity, maxDivergences: 12 },
};

/** Per-frame density helpers read by the overlay layers (`t.density`). */
export interface ChartDensity extends DensitySpec {
  /** Objects that start before this time are history to hide (-Infinity = none). */
  cutoffTs: number;
  /** Alpha multiplier 0.3…1 for an object at `price` (1 near the last price). */
  fade(price: number): number;
  /** The `n` items nearest to the last price (order kept). */
  nearest<T>(items: readonly T[], priceOf: (x: T) => number, n?: number): T[];
}

const DAY = 86_400_000;

export function makeDensity(spec: DensitySpec, ctx: { refPrice: number; span: number; lastTs: number }): ChartDensity {
  const { refPrice, span, lastTs } = ctx;
  const cutoffTs = Number.isFinite(spec.historySessions) && Number.isFinite(lastTs) ? Math.floor(lastTs / DAY) * DAY - (Math.max(1, spec.historySessions) - 1) * DAY : -Infinity;
  return {
    ...spec,
    cutoffTs,
    fade(price: number): number {
      if (!Number.isFinite(spec.fadeBeyond) || !(span > 0) || !Number.isFinite(price)) return 1;
      const d = Math.abs(price - refPrice) / span;
      return d <= spec.fadeBeyond ? 1 : Math.max(0.3, 1 - (d - spec.fadeBeyond) * 2.5);
    },
    nearest<T>(items: readonly T[], priceOf: (x: T) => number, n = spec.maxZones): T[] {
      if (items.length <= n) return items.slice();
      const keep = new Set(
        items
          .map((x, i) => ({ i, d: Math.abs(priceOf(x) - refPrice) }))
          .sort((a, b) => a.d - b.d)
          .slice(0, Math.max(0, n))
          .map((e) => e.i),
      );
      return items.filter((_, i) => keep.has(i));
    },
  };
}

/** Caps the combined alpha of stacked translucent fills: the k-th overlapping layer gets what is left of `cap`. */
export function capAlpha(requested: number, alreadyCovered: number, cap = 0.45): number {
  const left = Math.max(0, cap - alreadyCovered);
  return Math.max(0, Math.min(requested, left));
}

// ───────────────────────────── Geometry helpers ─────────────────────────────

export function overlaps(a: Rect, b: Rect, pad = 1): boolean {
  return a.x < b.x + b.w + pad && b.x < a.x + a.w + pad && a.y < b.y + b.h + pad && b.y < a.y + a.h + pad;
}

/**
 * Spreads labels so none overlap: each label wants to be centred on its desired y; overlapping neighbours
 * merge into clusters centred on their mean desired y, clamped inside [top, bottom]. Input sorted by desiredY.
 */
export function spreadVertically(desired: readonly number[], h: number, top: number, bottom: number): number[] {
  type Cluster = { start: number; n: number; sum: number; top: number };
  const clusters: Cluster[] = [];
  const clamp = (c: Cluster) => {
    const tot = c.n * h;
    c.top = Math.max(top, Math.min(bottom - tot, c.sum / c.n - tot / 2));
  };
  desired.forEach((d, i) => {
    const c: Cluster = { start: i, n: 1, sum: d, top: 0 };
    clamp(c);
    clusters.push(c);
    while (clusters.length > 1) {
      const b = clusters[clusters.length - 1];
      const a = clusters[clusters.length - 2];
      if (a.top + a.n * h <= b.top) break;
      a.n += b.n;
      a.sum += b.sum;
      clamp(a);
      clusters.pop();
    }
  });
  const out: number[] = [];
  for (const c of clusters) for (let k = 0; k < c.n; k++) out.push(c.top + k * h + h / 2);
  return out;
}

// ───────────────────────────── The board ─────────────────────────────

export class LabelBoard {
  private readonly prices: PriceLabelReq[] = [];
  private readonly inline: Array<InlineReq & { seq: number }> = [];
  private readonly placed: Rect[] = [];
  private readonly reserved: Rect[] = [];
  private liveY?: number;
  private livePrice?: number;
  private seq = 0;
  /** Width of the widest column label of the last layout (0 = no column). */
  columnWidth = 0;
  /** What the last layout showed (pass to the next frame's board as prevColumn / prevInline). */
  shownColumn: Set<string> = new Set();
  shownInline: Set<string> = new Set();

  constructor(readonly o: LabelBoardOptions) {}

  get maxPriceLabels(): number {
    return this.o.maxPriceLabels ?? DENSITY.normal.maxPriceLabels;
  }
  get maxInlineLabels(): number {
    return this.o.maxInlineLabels ?? DENSITY.normal.maxInlineLabels;
  }

  fmt(p: number): string {
    return this.o.fmt ? this.o.fmt(p) : formatPrice(p, this.o.tick);
  }

  /** The live (last) price: an invisible top-priority slot in the column that other labels move around. */
  live(price: number, y = this.o.toY(price)): void {
    this.livePrice = price;
    this.liveY = y;
  }

  /** Queues a right-column price label. */
  price(req: PriceLabelReq): void {
    if (!Number.isFinite(req.price) || !req.text) return;
    this.prices.push(req);
  }

  /** Queues an inline label (resolved by priority; skipped on collision). */
  text(req: InlineReq): void {
    if (!req.text || !Number.isFinite(req.x) || !Number.isFinite(req.y)) return;
    this.inline.push({ ...req, seq: this.seq++ });
  }

  /** Immediate inline placement: the rect if free (and records it), null when it collides. */
  place(req: PlaceReq): { x: number; y: number } | null {
    const r: Rect = { x: req.x, y: req.y, w: req.w, h: req.h };
    if (this.placed.length >= this.maxInlineLabels) return null;
    if (this.placed.some((p) => overlaps(p, r)) || this.reserved.some((p) => overlaps(p, r))) return null;
    this.placed.push(r);
    return { x: r.x, y: r.y };
  }

  /** A box nothing may draw over. */
  reserve(r: Rect): void {
    this.reserved.push(r);
  }

  /** Bottom stat strips start at `y`: no label may go below it (column labels there are dropped or nudged up). */
  reserveBottom(y: number): void {
    if (Number.isFinite(y)) this.stripTop = Math.min(this.stripTop, y);
  }
  private stripTop = Infinity;

  /** Resolves the right column (pure; also used by tests). */
  layoutColumn(): ColumnItem[] {
    const { top, right, tick, measure } = this.o;
    const bottom = Math.min(this.o.bottom, this.stripTop);
    const maxW = this.o.maxColumnW ?? 150;
    const key = (p: number) => (tick > 0 ? Math.round(p / tick) : p);
    // 1) Visible requests, merged per tick.
    const groups = new Map<number, PriceLabelReq[]>();
    for (const r of this.prices) {
      const y = r.y ?? this.o.toY(r.price);
      if (!Number.isFinite(y) || y < top - 1 || y > bottom + 1) continue;
      const k = key(r.price);
      const g = groups.get(k);
      if (g) g.push({ ...r, y });
      else groups.set(k, [{ ...r, y }]);
    }
    let items: ColumnItem[] = [];
    for (const g of groups.values()) {
      g.sort((a, b) => b.priority - a.priority);
      const lead = g[0];
      const names: string[] = [];
      for (const r of g) if (!names.includes(r.text)) names.push(r.text);
      const showPrice = g.some((r) => r.showPrice !== false);
      const priceTxt = showPrice ? ` ${this.fmt(lead.price)}` : '';
      let text = names.join(' · ') + priceTxt;
      if (measure(text) + 8 > maxW && names.length > 1) text = `${names[0]} +${names.length - 1}${priceTxt}`;
      if (measure(text) + 8 > maxW) {
        let n = names[0];
        while (n.length > 3 && measure(`${n}…${priceTxt}`) + 8 > maxW) n = n.slice(0, -1);
        text = `${n}…${priceTxt}`;
      }
      items.push({ y: lead.y!, desiredY: lead.y!, text, color: lead.color, priority: lead.priority, price: lead.price, w: Math.min(maxW, Math.ceil(measure(text)) + 8), name: names.join(' · ') });
    }
    const hasLive = this.liveY !== undefined && Number.isFinite(this.liveY) && this.liveY >= top && this.liveY <= bottom;
    if (hasLive) items.push({ y: this.liveY!, desiredY: this.liveY!, text: '', color: '', priority: LP.live, price: this.livePrice ?? NaN, w: 0, ghost: true });
    // 2) Capacity: density cap and the rows that physically fit; drop the lowest priority (then farthest from the live price).
    const fit = Math.max(0, Math.floor((bottom - top) / LABEL_H));
    const cap = Math.min(fit, this.maxPriceLabels + (hasLive ? 1 : 0));
    if (items.length > cap) {
      const ref = hasLive ? this.liveY! : (top + bottom) / 2;
      const prev = this.o.prevColumn;
      const was = (i: ColumnItem) => (prev && i.name !== undefined && prev.has(i.name) ? 1 : 0);
      // Highest priority first; among equals the labels already on screen stay (no flicker), then the nearest.
      items.sort((a, b) => b.priority - a.priority || was(b) - was(a) || Math.abs(a.desiredY - ref) - Math.abs(b.desiredY - ref));
      items = items.slice(0, cap);
    }
    // 3) Nudge apart.
    items.sort((a, b) => a.desiredY - b.desiredY);
    const ys = spreadVertically(
      items.map((i) => i.desiredY),
      LABEL_H,
      top,
      bottom,
    );
    items.forEach((it, i) => (it.y = ys[i]));
    this.columnWidth = items.reduce((m, i) => Math.max(m, i.w), 0);
    this.shownColumn = new Set(items.filter((i) => !i.ghost && i.name !== undefined).map((i) => i.name!));
    void right;
    return items;
  }

  /** Resolves the inline labels against the column, reserved boxes and each other (pure). */
  layoutInline(column: readonly ColumnItem[] = []): InlineItem[] {
    const { measure, right, top, bottom } = this.o;
    const blocked: Rect[] = [...this.reserved, ...this.placed];
    for (const c of column) if (!c.ghost) blocked.push({ x: right - 2 - c.w, y: c.y - LABEL_H / 2, w: c.w, h: LABEL_H });
    const out: InlineItem[] = [];
    const prevIn = this.o.prevInline;
    const wasIn = (q: { text: string }) => (prevIn?.has(q.text) ? 1 : 0);
    const reqs = [...this.inline].sort((a, b) => (b.priority ?? LP.other) - (a.priority ?? LP.other) || wasIn(b) - wasIn(a) || a.seq - b.seq);
    let budget = this.maxInlineLabels - this.placed.length;
    for (const q of reqs) {
      if (budget <= 0) break;
      const pad = q.bg ? 2 : 0;
      const w = Math.ceil(measure(q.text)) + pad * 2;
      const h = INLINE_H;
      const x = q.align === 'center' ? q.x - w / 2 : q.align === 'right' ? q.x - w : q.x - pad;
      const base = q.baseline ?? 'alphabetic';
      const y = base === 'middle' ? q.y - h / 2 : base === 'top' ? q.y : base === 'bottom' ? q.y - h : q.y - h + 3;
      const r: Rect = { x, y, w, h };
      if (r.x + r.w < 0 || r.x > right || r.y + r.h < top || r.y > bottom) continue;
      if (blocked.some((b) => overlaps(b, r)) || out.some((b) => overlaps(b, r))) continue;
      out.push({ ...r, text: q.text, color: q.color, bg: q.bg ? (typeof q.bg === 'string' ? q.bg : LABEL_BG) : undefined, tx: x + pad, ty: y + h - 3 });
      budget--;
    }
    this.shownInline = new Set(out.map((o) => o.text));
    return out;
  }

  /** Lays out and paints every queued label. Call once, after the last overlay layer. */
  flush(g: CanvasRenderingContext2D): void {
    const column = this.layoutColumn();
    const inline = this.layoutInline(column);
    const right = this.o.right;
    g.save();
    g.font = LABEL_FONT;
    g.textAlign = 'left';
    g.textBaseline = 'middle';
    g.setLineDash([]);
    g.lineWidth = 1;
    for (const c of column) {
      if (c.ghost) continue;
      const x = Math.round(right - 2 - c.w);
      const y = Math.round(c.y - LABEL_H / 2);
      g.fillStyle = LABEL_BG;
      g.fillRect(x, y, c.w, LABEL_H);
      g.fillStyle = c.color;
      g.fillRect(x, y, 2, LABEL_H);
      // Leader from the label to the true price when the label was nudged.
      if (Math.abs(c.y - c.desiredY) > 1.5) {
        g.strokeStyle = c.color;
        g.globalAlpha = 0.8;
        g.beginPath();
        g.moveTo(x - 0.5, Math.round(c.y) + 0.5);
        g.lineTo(x - 5.5, Math.round(c.desiredY) + 0.5);
        g.lineTo(x - 9, Math.round(c.desiredY) + 0.5);
        g.stroke();
        g.globalAlpha = 1;
      }
      g.fillStyle = c.color;
      g.fillText(c.text, x + 5, y + LABEL_H / 2 + 0.5);
    }
    g.textBaseline = 'alphabetic';
    for (const t of inline) {
      if (t.bg) {
        g.fillStyle = t.bg;
        g.fillRect(Math.round(t.x), Math.round(t.y), t.w, t.h);
      }
      g.fillStyle = t.color;
      g.fillText(t.text, Math.round(t.tx), Math.round(t.ty));
    }
    g.restore();
  }
}
