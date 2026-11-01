/**
 * Canvas renderer for the Levels & sessions / Flow & structure suite (see indicators/marketplaceSuite.ts).
 * Pure drawing: takes the computed state + the chart's ChartTransform and paints inside the price pane.
 */
import type { FootprintBar } from '../core/types';
import type {
  AuctionMark,
  BarMark,
  CvdVwapPoint,
  EqualLevel,
  InitialBalanceResult,
  LadderZone,
  LevelsResult,
  OciBar,
  OpeningRangeResult,
  ReactionZone,
  SessionGap,
  SizingResult,
  StructureBreak,
  StructureLabel,
  VolumeExtreme,
  VwapLine,
} from '../indicators/marketplaceSuite';
import type { ChartTransform } from './chart';
import { LP } from './labelBoard';

export interface MpDrawState {
  bars: readonly FootprintBar[];
  or?: OpeningRangeResult;
  orColor?: string;
  ib?: InitialBalanceResult;
  ibColor?: string;
  levels?: LevelsResult;
  levelsColor?: string;
  showAdr?: boolean;
  vwaps?: VwapLine[];
  oci?: OciBar[];
  zones?: ReactionZone[];
  zonesColor?: string;
  sizing?: SizingResult;
  wick?: BarMark[];
  ladders?: LadderZone[];
  auctions?: AuctionMark[];
  gaps?: SessionGap[];
  eq?: EqualLevel[];
  structure?: { labels: StructureLabel[]; breaks: StructureBreak[] };
  volx?: VolumeExtreme[];
  cvdv?: CvdVwapPoint[];
  drev?: BarMark[];
  bull: string;
  bear: string;
}

const FONT = '10px system-ui, sans-serif';

function alpha(hex: string, a: number): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

/** Indexes of the first/last footprint bar visible in the plot (time based, so it works for every chart type). */
function visibleRange(P: Painter, bars: readonly FootprintBar[]): [number, number] {
  const t0 = P.t.xToTs(0);
  const t1 = P.t.xToTs(P.right);
  const find = (ts: number) => {
    let lo = 0;
    let hi = bars.length - 1;
    while (lo < hi) {
      const m = (lo + hi + 1) >> 1;
      if (bars[m].start <= ts) lo = m;
      else hi = m - 1;
    }
    return lo;
  };
  return [find(t0), find(t1)];
}

class Painter {
  readonly top: number;
  readonly bottom: number;
  readonly right: number;
  readonly half: number;
  constructor(
    readonly g: CanvasRenderingContext2D,
    readonly t: ChartTransform,
  ) {
    this.top = t.priceTop ?? 0;
    this.bottom = t.priceBottom;
    this.right = t.plotRight;
    this.half = (t.barW ?? 8) / 2;
  }
  x(ts: number): number {
    return this.t.tsToX(ts);
  }
  /** Centre x of the bar starting at ts. */
  cx(ts: number): number {
    return this.t.tsToX(ts) + this.half;
  }
  y(p: number): number {
    return this.t.pToY(p);
  }
  visibleY(y: number): boolean {
    return y >= this.top - 2 && y <= this.bottom + 2;
  }
  /** Density fade (1 near the live price, down to 0.3 far away). */
  fade(price: number): number {
    return this.t.density?.fade(price) ?? 1;
  }
  /** History cut-off of the current density (objects starting before it are hidden). */
  get cutoff(): number {
    return this.t.density?.cutoffTs ?? -Infinity;
  }
  /** Crisp 1-px horizontal line; the label goes to the right price column when the line reaches the right edge. */
  hline(price: number, x0: number, x1: number, color: string, dash: number[] = [], width = 1, label?: string, priority: number = LP.other): void {
    const y = Math.round(this.y(price)) + (Math.round(width) % 2 ? 0.5 : 0);
    const a = Math.max(0, x0);
    const b = Math.min(this.right, x1);
    if (b <= a || !this.visibleY(y)) return;
    const g = this.g;
    g.strokeStyle = color;
    g.lineWidth = width;
    g.setLineDash(dash);
    g.globalAlpha = this.fade(price);
    g.beginPath();
    g.moveTo(Math.round(a), y);
    g.lineTo(Math.round(b), y);
    g.stroke();
    g.globalAlpha = 1;
    g.setLineDash([]);
    if (label) this.tag(label, b, y, color, price, priority);
  }
  /** Label of a level: right column when it ends at the right edge (with `price`), else inline just above y. */
  tag(text: string, xRight: number, y: number, color: string, price?: number, priority: number = LP.other): void {
    const L = this.t.labels;
    if (L) {
      if (price !== undefined && xRight >= this.right - 1) L.price({ price, text, color, priority });
      else L.text({ x: xRight - 4, y: y - 3, text, color, priority, align: 'right', bg: true });
      return;
    }
    const g = this.g;
    g.font = FONT;
    const w = g.measureText(text).width;
    g.fillStyle = 'rgba(11,16,24,0.7)';
    g.fillRect(xRight - w - 6, y - 12, w + 4, 11);
    g.fillStyle = color;
    g.fillText(text, xRight - w - 4, y - 3);
  }
  rect(x0: number, x1: number, p0: number, p1: number, fill: string, stroke?: string): void {
    const a = Math.round(Math.max(-10, x0));
    const b = Math.round(Math.min(this.right, x1));
    if (b <= a) return;
    const y0 = Math.round(this.y(Math.max(p0, p1)));
    const y1 = Math.round(this.y(Math.min(p0, p1)));
    if (y1 < this.top || y0 > this.bottom) return;
    this.g.globalAlpha = this.fade((p0 + p1) / 2);
    this.g.fillStyle = fill;
    this.g.fillRect(a, y0, b - a, Math.max(1, y1 - y0));
    if (stroke) {
      this.g.strokeStyle = stroke;
      this.g.lineWidth = 1;
      this.g.strokeRect(a + 0.5, y0 + 0.5, b - a - 1, Math.max(1, y1 - y0) - 1);
    }
    this.g.globalAlpha = 1;
  }
  text(s: string, x: number, y: number, color: string, align: CanvasTextAlign = 'center', priority: number = LP.marker): void {
    const L = this.t.labels;
    if (L) {
      L.text({ x, y, text: s, color, priority, align: align === 'center' ? 'center' : align === 'right' || align === 'end' ? 'right' : 'left' });
      return;
    }
    const g = this.g;
    g.font = FONT;
    g.textAlign = align;
    g.fillStyle = color;
    g.fillText(s, x, y);
    g.textAlign = 'left';
  }
  triangle(x: number, y: number, up: boolean, color: string, s = 4): void {
    const g = this.g;
    g.fillStyle = color;
    g.beginPath();
    if (up) {
      g.moveTo(x, y - s);
      g.lineTo(x - s, y + s);
      g.lineTo(x + s, y + s);
    } else {
      g.moveTo(x, y + s);
      g.lineTo(x - s, y - s);
      g.lineTo(x + s, y - s);
    }
    g.closePath();
    g.fill();
  }
}

/** Draws every enabled part of the suite. Bottom-strip panes (OCI, CVD-VWAP) are stacked above the time axis. */
export function drawMarketplaceSuite(g: CanvasRenderingContext2D, t: ChartTransform, s: MpDrawState): void {
  if (!s.bars.length) return;
  const P = new Painter(g, t);
  g.save();
  g.beginPath();
  g.rect(0, P.top, P.right, P.bottom - P.top);
  g.clip();
  const [iFrom, iTo] = visibleRange(P, s.bars);
  const firstTs = s.bars[iFrom].start;
  const right = P.right;

  const D = t.density;
  const cut = P.cutoff;
  /** At most density.maxZones items, nearest to the live price first. */
  const near = <T,>(xs: readonly T[], price: (x: T) => number): readonly T[] => (D ? D.nearest(xs, price) : xs);

  // ── Session boxes & key levels ──
  if (s.levels) {
    for (const b of s.levels.sessions) {
      if (b.done && b.endTs < cut) continue;
      const x0 = P.x(b.startTs);
      const x1 = b.done ? P.x(b.endTs) : right;
      P.rect(x0, x1, b.high, b.low, alpha(b.color, 0.06), alpha(b.color, 0.45));
      if (P.visibleY(P.y(b.high))) P.text(b.label, Math.max(4, x0) + 2, P.y(b.high) - 3, b.color, 'left', LP.other);
      if (b.done) {
        if (b.highTestedTs === undefined) P.hline(b.high, x1, right, alpha(b.color, 0.8), [2, 3], 1, `${b.label} H`, LP.key);
        if (b.lowTestedTs === undefined) P.hline(b.low, x1, right, alpha(b.color, 0.8), [2, 3], 1, `${b.label} L`, LP.key);
      }
    }
    const c = s.levelsColor ?? '#b0bec5';
    for (const l of s.levels.levels) P.hline(l.price, P.x(l.fromTs), right, l.tested ? alpha(c, 0.55) : c, l.id.endsWith('o') ? [6, 3] : [], 1, l.label, l.tested ? LP.other : LP.key);
    if (s.showAdr && s.levels.adr) {
      const a = s.levels.adr;
      const from = s.levels.levels.find((l) => l.id === 'do')?.fromTs ?? firstTs;
      P.hline(a.adrHigh, P.x(from), right, '#90a4ae', [1, 3], 1, 'ADR H', LP.other);
      P.hline(a.adrLow, P.x(from), right, '#90a4ae', [1, 3], 1, 'ADR L', LP.other);
    }
  }

  // ── Reaction zones ──
  if (s.zones) {
    const c = s.zonesColor ?? '#90caf9';
    for (const z of near(s.zones, (z) => (z.hi + z.lo) / 2)) {
      P.rect(P.x(z.firstTs), right, z.hi, z.lo, alpha(c, Math.min(0.28, 0.06 + z.touches * 0.03)));
      const y = P.y(z.hi);
      if (P.visibleY(y)) P.tag(`×${z.touches}`, right - 2, y + 11, c);
    }
  }

  // ── Gaps ──
  if (s.gaps)
    for (const gp of near(
      s.gaps.filter((gp) => !(gp.filledTs !== undefined && gp.filledTs < Math.max(firstTs, cut))),
      (gp) => (gp.open + gp.prevClose) / 2,
    )) {
      const x1 = gp.filledTs !== undefined ? P.x(gp.filledTs) : right;
      P.rect(P.x(gp.ts), x1, gp.prevClose, gp.open, gp.up ? alpha(s.bull, 0.1) : alpha(s.bear, 0.1), gp.up ? alpha(s.bull, 0.5) : alpha(s.bear, 0.5));
      const y = P.y(gp.open);
      if (P.visibleY(y)) P.text(`gap ${gp.sizeTicks}t${gp.filledTs === undefined ? ` ${Math.round(gp.fill * 100)}%` : ' filled'}`, Math.max(4, P.x(gp.ts)) + 2, y + (gp.up ? -3 : 11), '#cfd8dc', 'left', LP.other);
    }

  // ── Opening range ──
  if (s.or) {
    const c = s.orColor ?? '#26c6da';
    for (const d of s.or.days) {
      if (d.dayEndTs < cut) continue;
      const x0 = P.x(d.startTs);
      const xw = d.done ? P.x(d.endTs) : right;
      const xe = Math.min(right, P.x(d.dayEndTs));
      P.rect(x0, xw, d.high, d.low, alpha(c, 0.12), alpha(c, 0.8));
      if (!d.done) continue;
      P.hline(d.high, xw, xe, c, [], 1, 'ORH', LP.key);
      P.hline(d.low, xw, xe, c, [], 1, 'ORL', LP.key);
      for (const tg of d.upTargets) P.hline(tg.price, xw, xe, alpha(c, tg.hitTs ? 0.45 : 0.85), [4, 3], 1, `OR +${tg.k}×`);
      for (const tg of d.downTargets) P.hline(tg.price, xw, xe, alpha(c, tg.hitTs ? 0.45 : 0.85), [4, 3], 1, `OR −${tg.k}×`);
    }
  }

  // ── Initial balance ──
  if (s.ib) {
    const c = s.ibColor ?? '#ffca28';
    for (const d of s.ib.days) {
      if (d.dayEndTs < cut) continue;
      const x0 = P.x(d.startTs);
      const xw = d.done ? P.x(d.endTs) : right;
      const xe = Math.min(right, P.x(d.dayEndTs));
      P.rect(x0, xw, d.high, d.low, alpha(c, 0.08), alpha(c, 0.8));
      for (const [q, lab] of [
        [d.q25, 'IB 25%'],
        [d.mid, 'IB mid'],
        [d.q75, 'IB 75%'],
      ] as Array<[number, string]>)
        P.hline(q, x0, d.done ? xe : right, alpha(c, lab === 'IB mid' ? 0.8 : 0.45), [3, 3], 1, d.done ? lab : undefined);
      if (!d.done) continue;
      P.hline(d.high, xw, xe, c, [], 1, 'IBH', LP.key);
      P.hline(d.low, xw, xe, c, [], 1, 'IBL', LP.key);
      for (const tg of d.upExt) P.hline(tg.price, xw, xe, alpha(c, tg.hitTs ? 0.4 : 0.8), [6, 4], 1, `IB ${tg.k}×`);
      for (const tg of d.downExt) P.hline(tg.price, xw, xe, alpha(c, tg.hitTs ? 0.4 : 0.8), [6, 4], 1, `IB −${tg.k}×`);
    }
  }

  // ── VWAPs ──
  if (s.vwaps)
    for (const v of s.vwaps) {
      for (const f of v.frozen) {
        if (f.toTs !== undefined && f.toTs < cut) continue;
        const x0 = P.x(f.fromTs);
        const x1 = f.toTs !== undefined ? P.x(f.toTs) : right;
        if (x1 < 0) continue;
        P.hline(f.value, x0, x1, alpha(v.color, 0.75), [5, 4], 1, f.label, LP.key);
      }
      const draw = (val: (p: { v: number; sd: number }) => number, width: number, dash: number[], col: string) => {
        g.strokeStyle = col;
        g.lineWidth = width;
        g.setLineDash(dash);
        g.beginPath();
        let pen = false;
        for (let i = Math.max(0, iFrom - 1); i <= Math.min(s.bars.length - 1, iTo + 1); i++) {
          const p = v.points[i];
          if (!p) {
            pen = false;
            continue;
          }
          const x = P.cx(s.bars[i].start);
          const y = P.y(val(p));
          if (pen) g.lineTo(x, y);
          else g.moveTo(x, y);
          pen = true;
        }
        g.stroke();
        g.setLineDash([]);
      };
      for (const k of v.bands) {
        draw((p) => p.v + k * p.sd, 1, [2, 3], alpha(v.color, 0.55));
        draw((p) => p.v - k * p.sd, 1, [2, 3], alpha(v.color, 0.55));
      }
      draw((p) => p.v, 1.5, [], v.color);
      const last = v.points[iTo];
      if (last) P.tag(v.label, right, P.y(last.v), v.color, last.v, LP.session);
    }

  // ── Zones from single bars ──
  if (s.ladders)
    for (const z of near(
      s.ladders.filter((z) => !(z.testedTs !== undefined && z.testedTs < firstTs) && z.ts >= cut),
      (z) => (z.hi + z.lo) / 2,
    )) {
      const x1 = z.testedTs !== undefined ? P.x(z.testedTs) : right;
      const col = z.side === 'buy' ? s.bull : s.bear;
      P.rect(P.x(z.ts), x1, z.hi + 0, z.lo, alpha(col, 0.14), alpha(col, 0.5));
    }
  if (s.eq)
    for (const e of near(
      s.eq.filter((e) => !(e.sweptTs !== undefined && e.sweptTs < firstTs)),
      (e) => e.price,
    )) {
      const x1 = e.sweptTs !== undefined ? P.x(e.sweptTs) : right;
      P.hline(e.price, P.x(e.firstTs), x1, e.side === 'high' ? '#ef9a9a' : '#a5d6a7', e.sweptTs !== undefined ? [2, 2] : [], 1, `${e.side === 'high' ? 'EQH' : 'EQL'} ×${e.members.length}${e.sweptTs !== undefined ? ' swept' : ''}`);
    }
  if (s.auctions)
    for (const a of s.auctions) {
      if (a.ts < firstTs && (a.revisitedTs !== undefined || !a.unfinished)) continue;
      if (a.ts < cut && a.revisitedTs !== undefined) continue;
      const x = P.cx(a.ts);
      const y = P.y(a.price);
      if (a.unfinished) P.hline(a.price, x, a.revisitedTs !== undefined ? P.x(a.revisitedTs) : right, '#ffcc80', [1, 2], 1, a.revisitedTs === undefined ? 'UA' : undefined);
      if (a.exhaustion) P.text('EX', x, a.side === 'high' ? y - 6 : y + 13, '#ffcc80');
    }
  if (s.structure) {
    for (const l of s.structure.labels) {
      if (l.ts < firstTs) continue;
      const up = l.label === 'HH' || l.label === 'HL';
      P.text(l.label, P.cx(l.ts), l.label.endsWith('H') ? P.y(l.price) - 6 : P.y(l.price) + 13, up ? s.bull : s.bear);
    }
    for (const b of s.structure.breaks) {
      if (b.ts < firstTs) continue;
      const col = b.dir === 'up' ? s.bull : s.bear;
      P.hline(b.level, P.cx(b.fromTs), P.cx(b.ts), col, b.kind === 'CHoCH' ? [4, 2] : [], 1);
      P.text(b.kind, (P.cx(b.fromTs) + P.cx(b.ts)) / 2, P.y(b.level) + (b.dir === 'up' ? -3 : 11), col, 'center', LP.other);
    }
  }
  const marks = (ms: BarMark[] | undefined) => {
    if (!ms) return;
    for (const m of ms) {
      if (m.ts < firstTs) continue;
      const x = P.cx(m.ts);
      const y = P.y(m.price);
      if (m.kind === 'wickPoc') {
        g.strokeStyle = m.bull ? s.bull : s.bear;
        g.lineWidth = 1.5;
        g.beginPath();
        g.arc(x, y, 4, 0, Math.PI * 2);
        g.stroke();
        P.text(m.label, x + 7, y + 3, m.bull ? s.bull : s.bear, 'left');
      } else {
        const b = s.bars[m.i];
        P.triangle(x, m.bull ? P.y(b.low) + 10 : P.y(b.high) - 10, m.bull, m.bull ? s.bull : s.bear, 5);
      }
    }
  };
  marks(s.wick);
  marks(s.drev);
  if (s.volx)
    for (const v of s.volx) {
      if (v.ts < firstTs) continue;
      const b = s.bars[v.i];
      const x = P.cx(v.ts);
      const col = v.buy ? s.bull : s.bear;
      g.fillStyle = alpha(col, v.climax ? 0.9 : 0.55);
      g.beginPath();
      g.arc(x, P.y(v.buy ? b.high : b.low) + (v.buy ? -9 : 9), Math.min(9, 3 + v.z), 0, Math.PI * 2);
      g.fill();
    }

  // ── Position sizing lines ──
  if (s.sizing) {
    const z = s.sizing;
    const x0 = right - 140;
    P.hline(z.long.entry, x0, right, '#b0bec5', [2, 2], 1, 'Size entry', LP.position);
    P.hline(z.long.sl, x0, right, alpha(s.bear, 0.9), [4, 2], 1, `L SL ${z.long.slTicks}t`, LP.position);
    P.hline(z.long.tp, x0, right, alpha(s.bull, 0.9), [4, 2], 1, `L TP ${z.long.tpTicks}t`, LP.position);
    P.hline(z.short.sl, x0, right, alpha(s.bear, 0.6), [1, 2], 1, `S SL`, LP.position);
    P.hline(z.short.tp, x0, right, alpha(s.bull, 0.6), [1, 2], 1, `S TP`, LP.position);
  }
  g.restore();

  // ── Bottom strips ──
  const strips: Array<(top: number, h: number) => void> = [];
  if (s.oci) strips.push((top, h) => drawOci(P, s, top, h, iFrom, iTo));
  if (s.cvdv) strips.push((top, h) => drawCvdVwap(P, s, top, h, iFrom, iTo));
  if (strips.length) {
    const h = Math.max(40, Math.min(90, (P.bottom - P.top) * 0.16));
    t.labels?.reserveBottom(P.bottom - strips.length * h);
    strips.forEach((fn, k) => {
      const top = P.bottom - (strips.length - k) * h;
      g.save();
      g.beginPath();
      g.rect(0, top, P.right, h);
      g.clip();
      g.fillStyle = 'rgba(11,16,24,0.88)';
      g.fillRect(0, top, P.right, h);
      g.strokeStyle = '#223047';
      g.beginPath();
      g.moveTo(0, top + 0.5);
      g.lineTo(P.right, top + 0.5);
      g.stroke();
      fn(top, h);
      g.restore();
    });
  }
}

function drawOci(P: Painter, s: MpDrawState, top: number, h: number, iFrom: number, iTo: number): void {
  const g = P.g;
  const t = P.t;
  const o = s.oci!;
  const mid = top + h / 2;
  const sc = (h / 2 - 4) / 1;
  g.strokeStyle = '#2a3a52';
  g.beginPath();
  g.moveTo(0, mid + 0.5);
  g.lineTo(P.right, mid + 0.5);
  g.stroke();
  const from = iFrom;
  const to = Math.min(o.length - 1, iTo);
  const w = Math.max(1, (t.barW ?? 6) * 0.6);
  for (let i = from; i <= to; i++) {
    const x = P.cx(s.bars[i].start);
    const f = o[i].flow;
    if (f) {
      g.fillStyle = alpha(f > 0 ? s.bull : s.bear, 0.7);
      g.fillRect(x - w / 2, f > 0 ? mid - f * sc : mid, w, Math.abs(f) * sc);
    }
    if (o[i].absLevel > 0) {
      g.fillStyle = o[i].absorbedBy === 'sell' ? s.bear : s.bull;
      g.beginPath();
      g.arc(x, top + 5, 1 + o[i].absLevel, 0, Math.PI * 2);
      g.fill();
    }
  }
  g.strokeStyle = '#e0e0e0';
  g.lineWidth = 1.3;
  g.beginPath();
  for (let i = from; i <= to; i++) {
    const x = P.cx(s.bars[i].start);
    const y = mid - (o[i].control / 100) * sc;
    if (i === from) g.moveTo(x, y);
    else g.lineTo(x, y);
  }
  g.stroke();
  const last = o[to];
  P.text(`Flow control ${last ? last.control.toFixed(0) : ''}  · bars = effective initiative · dots = absorption`, 4, top + 11, '#8b9bb4', 'left', LP.key);
}

function drawCvdVwap(P: Painter, s: MpDrawState, top: number, h: number, iFrom: number, iTo: number): void {
  const g = P.g;
  const c = s.cvdv!;
  const from = iFrom;
  const to = Math.min(c.length - 1, iTo);
  if (to < from) return;
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = from; i <= to; i++) {
    lo = Math.min(lo, c[i].cvd, c[i].mean - 2 * c[i].sd);
    hi = Math.max(hi, c[i].cvd, c[i].mean + 2 * c[i].sd);
  }
  if (!(hi > lo)) (hi = lo + 1), (lo -= 1);
  const y = (v: number) => top + 14 + (1 - (v - lo) / (hi - lo)) * (h - 18);
  const line = (val: (p: CvdVwapPoint) => number, col: string, width: number, dash: number[]) => {
    g.strokeStyle = col;
    g.lineWidth = width;
    g.setLineDash(dash);
    g.beginPath();
    for (let i = from; i <= to; i++) {
      const x = P.cx(s.bars[i].start);
      const yy = y(val(c[i]));
      // Break the line at session resets (mean jumps back to the cvd itself with sd 0).
      if (i === from || (c[i].sd === 0 && c[i - 1] && c[i - 1].sd > 0)) g.moveTo(x, yy);
      else g.lineTo(x, yy);
    }
    g.stroke();
    g.setLineDash([]);
  };
  line((p) => p.mean + 2 * p.sd, alpha('#ce93d8', 0.4), 1, [2, 3]);
  line((p) => p.mean - 2 * p.sd, alpha('#ce93d8', 0.4), 1, [2, 3]);
  line((p) => p.mean + p.sd, alpha('#ce93d8', 0.65), 1, [4, 3]);
  line((p) => p.mean - p.sd, alpha('#ce93d8', 0.65), 1, [4, 3]);
  line((p) => p.mean, '#ce93d8', 1.3, []);
  line((p) => p.cvd, '#4fc3f7', 1.5, []);
  const last = c[to];
  P.text(`CVD vs its VWAP  z ${last.z.toFixed(2)}σ`, 4, top + 11, Math.abs(last.z) >= 2 ? '#ffcc80' : '#8b9bb4', 'left', LP.key);
}
