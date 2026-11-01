/**
 * Canvas renderer for the Profile & VWAP / Structure & sessions pack (indicators/profilePack*.ts).
 * Pure drawing: computed state + the chart's ChartTransform → price pane (clipped).
 */
import type { FootprintBar } from '../core/types';
import { HtfCandle, lineValue, pocIndex, Profile, rowPrice, SessionProfile, SwingLeg, SwingPivot, TrendState, VwapPlusResult } from '../indicators/profilePack';
import type { DarvasResult, FailedAuction, RangeFib, SessionLevel } from '../indicators/profilePackStructure';
import { ChartTransform, fmt } from './chart';
import { LP } from './labelBoard';

export interface PpDrawState {
  bars: readonly FootprintBar[];
  bull: string;
  bear: string;
  svp?: {
    sessions: SessionProfile[];
    mode: 'vp' | 'tpo';
    label: string;
    vaPct: number;
    widthPct: number;
    color: string;
    vaColor: string;
    pocColor: string;
    showVa: boolean;
    showDev: boolean;
    showNaked: boolean;
    showTouched: boolean;
    showDelta: boolean;
    showLabels: boolean;
  };
  swing?: {
    legs: SwingLeg[];
    pivots: SwingPivot[];
    widthPx: number;
    up: string;
    down: string;
    pocColor: string;
    showProfile: boolean;
    showVa: boolean;
    showNodes: boolean;
    showVwap: boolean;
    showZigzag: boolean;
    showLabels: boolean;
  };
  vwap?: { res: VwapPlusResult; bands: number[]; markers: boolean; colors: Record<TrendState, string>; bandColor: string };
  htf?: { candles: HtfCandle[]; showProfile: boolean; opacity: number; label: string };
  darvas?: { res: DarvasResult; color: string };
  fib?: { fibs: RangeFib[]; color: string; extColor: string; showLabels: boolean };
  fa?: { marks: FailedAuction[] };
  untested?: { levels: SessionLevel[]; showTested: boolean };
}

const FONT = '10px system-ui, sans-serif';

export function alpha(hex: string, a: number): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

const compact = (v: number) => (Math.abs(v) >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : Math.abs(v) >= 1e3 ? `${(v / 1e3).toFixed(1)}k` : v.toFixed(Math.abs(v) < 10 ? 2 : 0));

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
  cx(ts: number): number {
    return this.t.tsToX(ts) + this.half;
  }
  y(p: number): number {
    return this.t.pToY(p);
  }
  offX(x0: number, x1: number): boolean {
    return x1 < -20 || x0 > this.right + 20;
  }
  /** Density fade (1 near the live price, down to 0.3 far away). */
  fade(price: number): number {
    return this.t.density?.fade(price) ?? 1;
  }
  /** History cut-off of the current density (objects ending before it are hidden). */
  get cutoff(): number {
    return this.t.density?.cutoffTs ?? -Infinity;
  }
  /** Crisp horizontal line; the label goes to the right price column when the line reaches the right edge. */
  hline(price: number, x0: number, x1: number, color: string, dash: number[] = [], width = 1, label?: string, priority: number = LP.other): void {
    const y = Math.round(this.y(price)) + (Math.round(width) % 2 ? 0.5 : 0);
    const a = Math.max(0, x0);
    const b = Math.min(this.right, x1);
    if (b <= a || y < this.top - 2 || y > this.bottom + 2) return;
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
  rect(x0: number, x1: number, p0: number, p1: number, fill: string, stroke?: string, dash: number[] = []): void {
    const a = Math.round(Math.max(-10, x0));
    const b = Math.round(Math.min(this.right, x1));
    if (b <= a) return;
    const y0 = Math.round(this.y(Math.max(p0, p1)));
    const y1 = Math.round(this.y(Math.min(p0, p1)));
    if (y1 < this.top || y0 > this.bottom) return;
    const g = this.g;
    g.globalAlpha = this.fade((p0 + p1) / 2);
    g.fillStyle = fill;
    g.fillRect(a, y0, b - a, Math.max(1, y1 - y0));
    if (stroke) {
      g.strokeStyle = stroke;
      g.lineWidth = 1;
      g.setLineDash(dash);
      g.strokeRect(a + 0.5, y0 + 0.5, b - a - 1, Math.max(1, y1 - y0) - 1);
      g.setLineDash([]);
    }
    g.globalAlpha = 1;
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
  polyline(pts: Array<[number, number]>, color: string, width = 1, dash: number[] = []): void {
    if (pts.length < 2) return;
    const g = this.g;
    g.strokeStyle = color;
    g.lineWidth = width;
    g.setLineDash(dash);
    g.beginPath();
    pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
    g.stroke();
    g.setLineDash([]);
  }
  /** Step line (each value holds until the next point). */
  steps(pts: Array<{ ts: number; price: number }>, color: string, width = 1, dash: number[] = []): void {
    const out: Array<[number, number]> = [];
    for (let i = 0; i < pts.length; i++) {
      const x = this.cx(pts[i].ts);
      const y = this.y(pts[i].price);
      if (i) out.push([x, out[out.length - 1][1]]);
      out.push([x, y]);
    }
    this.polyline(out, color, width, dash);
  }
}

/**
 * Horizontal histogram of a profile. Rows are merged on screen so each drawn row is ≥ 2 px (adaptive scale).
 * `fillOf(i)` gives the colour of source row i (VA / POC highlighting).
 */
function histogram(P: Painter, p: Profile, arr: readonly number[], x0: number, maxW: number, fillOf: (i: number) => string, dir: 1 | -1 = 1): void {
  if (!arr.length || maxW < 2) return;
  const rowPx = Math.abs((p.group * p.rowSize) / (P.t.pricePerPx || 1));
  const m = Math.max(1, Math.ceil(2 / Math.max(rowPx, 1e-6)));
  let mx = 0;
  const merged: Array<{ i: number; v: number }> = [];
  for (let i = 0; i < arr.length; i += m) {
    let v = 0;
    let best = i;
    for (let k = i; k < Math.min(arr.length, i + m); k++) {
      v += arr[k];
      if (arr[k] > arr[best]) best = k;
    }
    merged.push({ i: best, v });
    mx = Math.max(mx, v);
  }
  if (!(mx > 0)) return;
  const h = (p.group * p.rowSize * m) / 2;
  const g = P.g;
  for (let k = 0; k < merged.length; k++) {
    const { v } = merged[k];
    if (!(v > 0)) continue;
    const i0 = k * m;
    const i1 = Math.min(arr.length - 1, i0 + m - 1);
    const pc = (rowPrice(p, i0) + rowPrice(p, i1)) / 2;
    const yTop = P.y(pc + h);
    const yBot = P.y(pc - h);
    if (yBot < P.top || yTop > P.bottom) continue;
    const w = (maxW * v) / mx;
    g.fillStyle = fillOf(merged[k].i);
    const hh = Math.max(1, yBot - yTop - (yBot - yTop > 3 ? 1 : 0));
    if (dir > 0) g.fillRect(x0, yTop, w, hh);
    else g.fillRect(x0 - w, yTop, w, hh);
  }
}

export function drawProfilePack(g: CanvasRenderingContext2D, t: ChartTransform, s: PpDrawState): void {
  if (!s.bars.length) return;
  const P = new Painter(g, t);
  const right = P.right;
  g.save();
  g.beginPath();
  g.rect(0, P.top, P.right, P.bottom - P.top);
  g.clip();
  const barPx = t.barW ?? 8;
  /** Price text rounded to the instrument tick. */
  const fmtP = (p: number) => (t.fmtPrice ? t.fmtPrice(p) : fmt(p));

  // ── Higher-timeframe candles (first, so everything else paints over them) ──
  if (s.htf)
    for (const c of s.htf.candles) {
      const x0 = P.x(c.startTs);
      const xEnd = P.x(c.endTs);
      const x1 = c.forming ? Math.min(xEnd, P.x(c.lastTs) + barPx) : xEnd;
      if (P.offX(x0, xEnd)) continue;
      const col = c.close >= c.open ? s.bull : s.bear;
      const op = s.htf.opacity;
      P.rect(x0, xEnd, c.open, c.close === c.open ? c.open + 1e-9 : c.close, alpha(col, op), alpha(col, Math.min(1, op * 4)), c.forming ? [4, 3] : []);
      const xm = Math.round((x0 + xEnd) / 2) + 0.5;
      P.polyline([[xm, P.y(c.high)], [xm, P.y(Math.max(c.open, c.close))]], alpha(col, Math.min(1, op * 5)), 1);
      P.polyline([[xm, P.y(Math.min(c.open, c.close))], [xm, P.y(c.low)]], alpha(col, Math.min(1, op * 5)), 1);
      if (s.htf.showProfile && c.profile.vol.length) {
        const pocI = pocIndex(c.profile.vol);
        histogram(P, c.profile, c.profile.vol, x0 + 1, Math.max(0, (xEnd - x0) * 0.3), (i) => (i === pocI ? alpha('#ffd54f', 0.55) : alpha('#90a4ae', 0.28)));
        if (c.poc !== undefined) P.hline(c.poc, x0, x1, alpha('#ffd54f', 0.8), [], 1);
      }
      if (xEnd - x0 > 40) {
        const lbl = `${s.htf.label}${c.forming ? ' forming' : ''}${c.approx ? ' ≈' : ''}`;
        P.text(lbl, Math.max(2, x0) + 2, P.y(c.high) - 3, alpha(col, 0.9), 'left', LP.other);
      }
    }

  // ── Session volume / TPO profiles ──
  if (s.svp) {
    const S = s.svp;
    const nakedOf = (sp: (typeof S.sessions)[number]) => (S.mode === 'tpo' ? sp.tpo : sp.vol);
    const naked = S.sessions.filter((sp) => sp.closed && S.showNaked && nakedOf(sp) && (S.mode === 'tpo' ? sp.tpocTouchTs : sp.pocTouchTs) === undefined);
    const nakedKeep = new Set(t.density ? t.density.nearest(naked, (sp) => nakedOf(sp)!.poc) : naked);
    for (const sp of S.sessions) {
      const x0 = P.x(sp.startTs);
      const xLast = P.x(sp.lastTs) + barPx;
      const x1 = sp.closed && sp.endTs !== undefined ? Math.max(xLast, Math.min(P.x(sp.endTs), xLast + barPx)) : xLast;
      const stats = S.mode === 'tpo' ? sp.tpo : sp.vol;
      const touch = S.mode === 'tpo' ? sp.tpocTouchTs : sp.pocTouchTs;
      // Naked POC extension (can be visible even when the session is off screen).
      if (stats && sp.closed && S.showNaked) {
        if (touch === undefined) {
          // Naked POCs of many sessions: only the nearest few (density) keep their line + label.
          if (nakedKeep.has(sp)) P.hline(stats.poc, x1, right, S.pocColor, [5, 3], 1, 'nPOC', LP.key);
        }
        else if (S.showTouched) P.hline(stats.poc, x1, P.x(touch) + barPx / 2, alpha(S.pocColor, 0.35), [2, 3], 1);
      }
      if (P.offX(x0, x1) || !stats) continue;
      if (sp.closed && sp.endTs !== undefined && sp.endTs < P.cutoff) continue;
      const arr = S.mode === 'tpo' ? sp.profile.tpo : sp.profile.vol;
      const w = Math.max(0, (x1 - x0) * S.widthPct);
      histogram(P, sp.profile, arr, x0, w, (i) => (i === stats.pocIdx ? alpha(S.pocColor, 0.7) : S.showVa && i >= stats.valIdx && i <= stats.vahIdx ? alpha(S.vaColor, 0.42) : alpha(S.color, 0.22)));
      P.hline(stats.poc, x0, x1, S.pocColor, [], 1.5);
      if (S.showVa) {
        P.hline(stats.vah, x0, x1, alpha(S.vaColor, 0.9), [3, 2], 1);
        P.hline(stats.val, x0, x1, alpha(S.vaColor, 0.9), [3, 2], 1);
      }
      if (S.showDelta)
        for (const z of sp.deltaZones) {
          const y = P.y(z.price);
          g.fillStyle = z.delta > 0 ? s.bull : s.bear;
          g.fillRect(Math.max(0, x0 - 5), y - 2, 4, 4);
        }
      if (S.showDev) P.steps(S.mode === 'tpo' ? sp.devTpoc : sp.devVpoc, alpha(S.pocColor, 0.8), 1, [1, 2]);
      if (S.showLabels && x1 - x0 > 50) {
        const lbl = `${S.label} ${S.mode === 'tpo' ? 'TPO' : 'VP'} · ${sp.shape} · VA ${Math.round(S.vaPct * 100)}%${sp.profile.approx ? ' ≈' : ''}${sp.closed ? '' : ' · live'}`;
        P.text(lbl, Math.max(2, x0) + 2, P.y(sp.profile.high) - 4, alpha(S.color, 0.95), 'left', LP.other);
      }
    }
  }

  // ── Swing profiles ──
  if (s.swing) {
    const W = s.swing;
    if (W.showZigzag) {
      const pts: Array<[number, number]> = W.pivots.map((p) => [P.cx(s.bars[p.i]?.start ?? 0), P.y(p.price)]);
      P.polyline(pts, 'rgba(176,190,197,0.5)', 1);
    }
    let prevBos = -Infinity;
    for (const leg of W.legs) {
      const x0 = P.cx(leg.fromTs);
      const x1 = P.cx(leg.toTs);
      const ext = leg.vwap.length ? P.cx(leg.vwap[leg.vwap.length - 1].ts) : x1;
      if (P.offX(x0, Math.max(x1, ext))) continue;
      if (!leg.forming && leg.toTs < P.cutoff) continue;
      const col = leg.dir === 'up' ? W.up : W.down;
      if (W.showProfile && leg.va) {
        const va = leg.va;
        histogram(P, leg.profile, leg.profile.vol, x0, Math.min(W.widthPx, Math.max(8, x1 - x0)), (i) => (i === va.pocIdx ? alpha(W.pocColor, 0.75) : W.showVa && i >= va.valIdx && i <= va.vahIdx ? alpha(col, 0.38) : alpha(col, 0.16)));
        P.hline(va.poc, x0, x1, alpha(W.pocColor, 0.9), [], 1);
      }
      if (W.showNodes)
        for (const n of leg.nodes) P.hline(n.price, x0, x0 + Math.min(W.widthPx, Math.max(8, x1 - x0)), n.kind === 'HVN' ? 'rgba(255,213,79,0.7)' : 'rgba(144,164,174,0.7)', n.kind === 'HVN' ? [] : [2, 2], 1);
      if (W.showVwap) P.polyline(leg.vwap.map((p) => [P.cx(p.ts), P.y(p.v)]), alpha(col, 0.95), 1.5, leg.forming ? [4, 3] : []);
      if (W.showLabels) {
        const y = leg.dir === 'up' ? P.y(leg.toPrice) - 6 : P.y(leg.toPrice) + 14;
        P.text(`${compact(leg.volume)} Δ${leg.delta >= 0 ? '+' : ''}${compact(leg.delta)}${leg.profile.approx ? ' ≈' : ''}`, x1, y, alpha(col, 0.9));
      }
      if (leg.bos && x1 > prevBos + 30) {
        prevBos = x1;
        const ok = leg.bos.accepted;
        P.hline(leg.bos.level, x1 - 40, x1 + 6, ok ? col : 'rgba(176,190,197,0.9)', ok ? [] : [2, 2], 1);
        P.text(ok ? 'BOS ✓' : 'BOS thin', x1 + 8, P.y(leg.bos.level) + 3, ok ? col : 'rgba(176,190,197,0.9)', 'left');
      }
    }
  }

  // ── VWAP Plus ──
  if (s.vwap) {
    const V = s.vwap;
    const pts = V.res.points;
    for (const ln of [0, ...V.bands.flatMap((k) => [k, -k])]) {
      let seg: Array<[number, number]> = [];
      let segState: TrendState | undefined;
      const flush = () => {
        if (seg.length > 1) P.polyline(seg, ln === 0 ? V.colors[segState ?? 'neutral'] : alpha(V.bandColor, 0.35 + 0.15 / Math.abs(ln)), ln === 0 ? 2 : 1, ln === 0 ? [] : [4, 3]);
        seg = [];
      };
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        if (!p || p.start) flush();
        if (!p) continue;
        if (ln !== 0 && !(p.sd > 0)) continue;
        const xy: [number, number] = [P.cx(s.bars[i].start), P.y(lineValue(p, ln))];
        if (ln === 0 && segState !== undefined && p.state !== segState && seg.length) {
          seg.push(xy);
          flush();
        }
        if (ln === 0) segState = p.state;
        seg.push(xy);
      }
      flush();
    }
    if (V.markers)
      for (const m of V.res.touches) {
        const x = P.cx(m.ts);
        if (x < 0 || x > right) continue;
        g.fillStyle = m.line === 0 ? '#ffffff' : m.line > 0 ? alpha(s.bear, 0.9) : alpha(s.bull, 0.9);
        g.beginPath();
        g.arc(x, P.y(m.price), m.line === 0 ? 2.5 : 2, 0, Math.PI * 2);
        g.fill();
      }
  }

  // ── Darvas boxes ──
  if (s.darvas) {
    const D = s.darvas;
    for (const b of D.res.boxes) {
      const x0 = P.x(b.startTs);
      const x1 = b.breakTs !== undefined ? P.x(b.breakTs) : right;
      if (P.offX(x0, x1)) continue;
      const col = b.breakDir === 'up' ? s.bull : b.breakDir === 'down' ? s.bear : D.color;
      if (b.bottom !== undefined) P.rect(x0, x1, b.top, b.bottom, alpha(col, 0.08), alpha(col, 0.7), b.state === 'active' ? [4, 3] : []);
      else P.hline(b.top, x0, x1, alpha(col, 0.8), [4, 3], 1, 'box top');
      if (b.state === 'active') {
        P.tag('Box ▲', right, P.y(b.top), s.bull, b.top);
        if (b.bottom !== undefined) P.tag('Box ▼', right, P.y(b.bottom), s.bear, b.bottom);
      }
      if (b.breakTs !== undefined && b.breakPrice !== undefined) {
        const up = b.breakDir === 'up';
        const x = P.cx(b.breakTs);
        const y = P.y(b.breakPrice);
        P.triangle(x, up ? y + 8 : y - 8, up, up ? s.bull : s.bear, 5);
        P.text(fmtP(b.breakPrice), x, up ? y + 22 : y - 16, up ? s.bull : s.bear);
      }
    }
  }

  // ── Time-range Fibonacci ──
  if (s.fib) {
    const F = s.fib;
    for (const f of F.fibs) {
      if (f.dayEndTs < P.cutoff) continue;
      const x0 = f.done ? P.x(f.endTs) : P.x(f.startTs);
      const x1 = Math.min(right, P.x(f.dayEndTs));
      if (P.offX(P.x(f.startTs), x1)) continue;
      P.rect(P.x(f.startTs), P.x(f.done ? f.endTs : f.dayEndTs), f.high, f.low, alpha(F.color, 0.04));
      for (const l of f.levels) {
        const strong = l.r === 0 || l.r === 1;
        const col = l.ext ? F.extColor : F.color;
        // Column labels get the price appended by the label board; inline ones carry it in the text.
        const ends = x1 >= right - 1;
        const lbl = F.showLabels ? `Fib ${(l.r * 100).toFixed(1)}%${ends ? '' : ` ${fmtP(l.price)}`}` : undefined;
        P.hline(l.price, x0, x1, alpha(col, strong ? 0.95 : 0.7), l.ext ? [2, 3] : l.r === 0.5 ? [6, 3] : f.done ? [] : [4, 3], 1, lbl);
      }
    }
  }

  // ── Failed auctions ──
  if (s.fa)
    for (const m of s.fa.marks) {
      if (m.ts < P.cutoff) continue;
      const x = P.cx(m.ts);
      if (x < -10 || x > right + 10) continue;
      const hi = m.side === 'high';
      const y = P.y(m.price);
      const col = hi ? s.bear : s.bull;
      P.triangle(x, hi ? y - 8 : y + 8, !hi, col, m.kind === 'FAE' ? 5 : 4);
      P.text(m.kind, x, hi ? y - 15 : y + 22, col);
    }

  // ── Untested session levels ──
  if (s.untested)
    for (const l of t.density ? t.density.nearest(s.untested.levels, (l) => l.price, t.density.maxZones * 2) : s.untested.levels) {
      const x0 = P.x(l.fromTs);
      if (l.testedTs === undefined) P.hline(l.price, x0, right, alpha(l.color, 0.9), [5, 3], 1, `${l.label} ${l.side === 'high' ? 'H' : 'L'}`, LP.key);
      else if (s.untested.showTested) P.hline(l.price, x0, P.x(l.testedTs) + barPx / 2, alpha(l.color, 0.35), [2, 3], 1);
    }

  g.restore();
}
