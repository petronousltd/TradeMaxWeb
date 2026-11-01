/**
 * Canvas drawing for the flow pack (price-pane overlay + bottom strips + CVD-pane divergence lines).
 * Pure drawing: everything is precomputed in flowPackMount; this only maps it through the ChartTransform.
 */
import type { FootprintBar } from '../core/types';
import type { AbsorptionCandle, DeltaBarStat, DeltaSummary, PressurePoint, SwingDivergence, VolumeSetup } from '../indicators/flowPack';
import type { ChartTransform } from './chart';
import { LP } from './labelBoard';

export interface FlowDrawState {
  bars: readonly FootprintBar[];
  bull: string;
  bear: string;
  div?: { list: SwingDivergence[]; dev?: SwingDivergence; labels: boolean };
  delta?: { stats: DeltaBarStat[]; summary: DeltaSummary; flags: boolean };
  absc?: { candles: AbsorptionCandle[]; mode: 'tint' | 'ghost' | 'both'; footprint: boolean };
  pressure?: { pts: PressurePoint[]; divs: SwingDivergence[]; pane: boolean; band: boolean; flips: boolean; live?: number; levels: number; hasBook: boolean };
  volx?: { list: VolumeSetup[]; showAll: boolean; forming?: VolumeSetup };
  atrPick?: { i: number; atr?: number };
  tm?: { entry: number; stop: number; target?: number; side: 'long' | 'short' };
  /** Bottom strips already used by other modules (stack above them). */
  reservedStrips: number;
}

const BG = '#0e0a09';
const TEXT = '#8b9bb4';

export function alpha(c: string, a: number): string {
  if (/^#[0-9a-f]{6}$/i.test(c)) {
    const n = parseInt(c.slice(1), 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  }
  return c;
}

const compact = (v: number): string => {
  const a = Math.abs(v);
  const s = a >= 1e9 ? `${(a / 1e9).toFixed(2)}B` : a >= 1e6 ? `${(a / 1e6).toFixed(2)}M` : a >= 1e4 ? `${(a / 1e3).toFixed(1)}k` : a >= 100 ? a.toFixed(0) : a >= 1 ? a.toFixed(2) : a.toPrecision(2);
  return (v < 0 ? '−' : '') + s;
};

/** Height of one bottom strip (same formula as the other suites so stacks line up). */
export function stripHeight(t: ChartTransform): number {
  const top = t.priceTop ?? 0;
  return Math.max(40, Math.min(90, (t.priceBottom - top) * 0.16));
}

export function drawFlowPack(g: CanvasRenderingContext2D, t: ChartTransform, s: FlowDrawState): void {
  const bars = s.bars;
  const n = bars.length;
  if (!n || t.priceBased) return;
  const iFrom = Math.max(0, t.first);
  const iTo = Math.min(n - 1, t.last);
  const bw = t.barW ?? Math.max(1, t.barIndexToX(t.first + 1) - t.barIndexToX(t.first));
  const cx = (i: number) => t.barIndexToX(i);
  const right = t.plotRight;
  const top = t.priceTop ?? 0;
  const strips: Array<(y0: number, h: number) => void> = [];
  const L = t.labels;
  /** Inline text through the shared label board (direct fillText without one). */
  const label = (text: string, x: number, y: number, color: string, priority: number = LP.marker) => {
    if (L) L.text({ x, y, text, color, priority });
    else {
      g.fillStyle = color;
      g.fillText(text, x, y);
    }
  };

  g.save();
  g.beginPath();
  g.rect(0, top, right, t.priceBottom - top);
  g.clip();
  g.font = '10px system-ui, sans-serif';

  // ── Absorption candles (drawn first so lines/markers sit above) ──
  if (s.absc && (t.chartType === 'candles' || t.chartType === 'heikinAshi' || t.chartType === undefined)) {
    const series = t.series;
    for (let i = iFrom; i <= iTo; i++) {
      const c = s.absc.candles[i];
      const sb = series?.[i] ?? bars[i];
      if (!c || !sb) continue;
      const x = Math.round(cx(i)) + 0.5;
      const w = Math.max(1, bw * 0.7);
      const ya = t.pToY(Math.max(sb.open, sb.close));
      const yb = t.pToY(Math.min(sb.open, sb.close));
      const h = Math.max(1, Math.abs(yb - ya));
      const ab = c.cls === 'absorbBuy' || c.cls === 'absorbSell';
      const conf = c.approx ? 0.45 : 1;
      if ((s.absc.mode === 'tint' || s.absc.mode === 'both') && !s.absc.footprint) {
        if (ab) {
          // Hollow: clear the body, outline in the absorption colour (buy absorbed → bearish colour).
          g.fillStyle = BG;
          g.fillRect(x - w / 2, Math.min(ya, yb), w, h);
          g.strokeStyle = alpha(c.cls === 'absorbBuy' ? '#ff4fd8' : '#00e5ff', conf);
          g.lineWidth = 1.6;
          g.setLineDash(c.approx ? [2, 2] : []);
          g.strokeRect(x - w / 2, Math.min(ya, yb), w, h);
          g.setLineDash([]);
          g.lineWidth = 1;
        } else if (c.cls !== 'neutral') {
          // Shade by delta share: stronger tint = larger share of the volume was one-sided.
          g.fillStyle = alpha(c.share >= 0 ? s.bull : s.bear, Math.min(0.75, 0.15 + Math.abs(c.share)) * conf);
          const hh = h * Math.min(1, Math.abs(c.share) * 1.5 + 0.2);
          g.fillRect(x - w / 2, c.share >= 0 ? Math.min(ya, yb) + h - hh : Math.min(ya, yb), w, hh);
          if (c.cls === 'effort') {
            g.strokeStyle = alpha('#ffd54f', 0.9 * conf);
            g.strokeRect(x - w / 2, Math.min(ya, yb), w, h);
          }
        }
      } else if (ab) {
        g.strokeStyle = alpha(c.cls === 'absorbBuy' ? '#ff4fd8' : '#00e5ff', conf);
        g.lineWidth = 1.6;
        g.strokeRect(x - bw * 0.45, t.pToY(bars[i].high) - 2, bw * 0.9, t.pToY(bars[i].low) - t.pToY(bars[i].high) + 4);
        g.lineWidth = 1;
      }
      if ((s.absc.mode === 'ghost' || s.absc.mode === 'both') && bw >= 4) {
        // Delta-shaped candle as a thin ghost to the right of the real one.
        const gx = x + w / 2 + Math.max(1, bw * 0.08);
        const gw = Math.max(1, bw * 0.12);
        const up = c.close >= c.open;
        g.strokeStyle = alpha(up ? s.bull : s.bear, 0.8 * conf);
        g.beginPath();
        g.moveTo(gx + gw / 2, t.pToY(c.high));
        g.lineTo(gx + gw / 2, t.pToY(c.low));
        g.stroke();
        g.fillStyle = alpha(up ? s.bull : s.bear, 0.55 * conf);
        const ga = t.pToY(Math.max(c.open, c.close));
        g.fillRect(gx, ga, gw, Math.max(1, t.pToY(Math.min(c.open, c.close)) - ga));
      }
    }
  }

  // ── Divergences on price ──
  if (s.div) {
    // Only the most recent few (density), plus the developing one.
    const done = s.div.list.filter((d) => !(d.to < iFrom || d.from > iTo)).slice(-(t.density?.maxDivergences ?? Infinity));
    const all = s.div.dev ? [...done, s.div.dev] : done;
    for (const d of all) {
      if (d.to < iFrom || d.from > iTo) continue;
      const dev = d === s.div.dev;
      const bear = d.dir === 'bear';
      const off = bear ? -5 : 5;
      const col = bear ? s.bear : s.bull;
      g.strokeStyle = alpha(col, d.approx ? 0.5 : 0.95);
      g.fillStyle = g.strokeStyle;
      g.lineWidth = 1;
      g.setLineDash(dev ? [1, 3] : d.type === 'hidden' ? [5, 3] : []);
      g.beginPath();
      g.moveTo(cx(d.from), t.pToY(d.priceFrom) + off);
      g.lineTo(cx(d.to), t.pToY(d.priceTo) + off);
      g.stroke();
      g.setLineDash([]);
      g.lineWidth = 1;
      if (s.div.labels) {
        const lab = `${dev ? '… ' : ''}${d.type === 'regular' ? 'CVD div' : 'CVD hid'} ${bear ? '▼' : '▲'}${d.approx ? ' ≈' : ''}`;
        label(lab, cx(d.to) + 4, t.pToY(d.priceTo) + off * 2.4, String(g.fillStyle));
      }
    }
  }

  // ── Volume-extreme setups ──
  if (s.volx) {
    const list = s.volx.forming ? [...s.volx.list, s.volx.forming] : s.volx.list;
    for (const v of list) {
      if (v.i < iFrom || v.i > iTo) continue;
      if (!v.setup && !s.volx.showAll) continue;
      const b = bars[v.i];
      const bull = v.dir === 'bull';
      const y = bull ? t.pToY(b.low) + 10 : t.pToY(b.high) - 10;
      const x = cx(v.i);
      const col = bull ? s.bull : s.bear;
      const forming = v === s.volx.forming;
      if (v.setup) {
        g.fillStyle = alpha(col, v.approx || forming ? 0.5 : 1);
        g.beginPath();
        g.moveTo(x, y - 5);
        g.lineTo(x + 5, y);
        g.lineTo(x, y + 5);
        g.lineTo(x - 5, y);
        g.closePath();
        g.fill();
        if (forming) {
          g.strokeStyle = '#fff';
          g.setLineDash([2, 2]);
          g.stroke();
          g.setLineDash([]);
        }
        label(`VX${v.approx ? '≈' : ''}`, x + 7, y + 3, alpha(col, 0.95));
        if (v.level !== undefined) {
          g.strokeStyle = alpha(col, 0.5);
          g.setLineDash([2, 3]);
          g.beginPath();
          g.moveTo(x - bw * 3, t.pToY(v.level) + 0.5);
          g.lineTo(x + bw * 3, t.pToY(v.level) + 0.5);
          g.stroke();
          g.setLineDash([]);
        }
      } else {
        g.strokeStyle = alpha(col, 0.7);
        g.beginPath();
        g.arc(x, y, 3, 0, Math.PI * 2);
        g.stroke();
      }
    }
  }

  // ── Pressure flips + divergences on price ──
  if (s.pressure?.flips) {
    for (let i = iFrom; i <= iTo; i++) {
      const f = s.pressure.pts[i]?.flip;
      if (!f) continue;
      const b = bars[i];
      const x = cx(i);
      const y = f === 'bull' ? t.pToY(b.low) + 16 : t.pToY(b.high) - 16;
      g.fillStyle = f === 'bull' ? s.bull : s.bear;
      g.beginPath();
      if (f === 'bull') g.moveTo(x, y - 4), g.lineTo(x + 4, y + 3), g.lineTo(x - 4, y + 3);
      else g.moveTo(x, y + 4), g.lineTo(x + 4, y - 3), g.lineTo(x - 4, y - 3);
      g.closePath();
      g.fill();
      label('P', x + 5, y + 3, f === 'bull' ? s.bull : s.bear);
    }
    for (const d of s.pressure.divs) {
      if (d.to < iFrom || d.from > iTo) continue;
      g.strokeStyle = alpha(d.dir === 'bear' ? s.bear : s.bull, 0.7);
      g.setLineDash([6, 2, 1, 2]);
      const off = d.dir === 'bear' ? -9 : 9;
      g.beginPath();
      g.moveTo(cx(d.from), t.pToY(d.priceFrom) + off);
      g.lineTo(cx(d.to), t.pToY(d.priceTo) + off);
      g.stroke();
      g.setLineDash([]);
      label(`P div ${d.dir === 'bear' ? '▼' : '▲'}`, cx(d.to) + 4, t.pToY(d.priceTo) + off * 2, String(g.strokeStyle));
    }
  }

  // ── ATR pick marker ──
  if (s.atrPick && s.atrPick.i >= iFrom && s.atrPick.i <= iTo) {
    const x = Math.round(cx(s.atrPick.i)) + 0.5;
    g.strokeStyle = '#ffb74d';
    g.setLineDash([3, 3]);
    g.beginPath();
    g.moveTo(x, top);
    g.lineTo(x, t.priceBottom);
    g.stroke();
    g.setLineDash([]);
    label(`ATR@ ${s.atrPick.atr !== undefined ? compact(s.atrPick.atr) : '—'}`, x + 4, top + 24, '#ffb74d', LP.key);
  }

  // ── Trade manager lines ──
  if (s.tm) {
    const hl = (p: number, col: string, lab: string, dash: number[]) => {
      const y = Math.round(t.pToY(p)) + 0.5;
      g.strokeStyle = col;
      g.setLineDash(dash);
      g.beginPath();
      g.moveTo(right - 220, y);
      g.lineTo(right, y);
      g.stroke();
      g.setLineDash([]);
      if (L) L.price({ price: p, text: lab, color: col, priority: LP.position });
      else {
        g.fillStyle = col;
        g.fillText(lab, right - 218, y - 3);
      }
    };
    hl(s.tm.entry, '#90caf9', `PAPER ${s.tm.side} entry`, [2, 2]);
    hl(s.tm.stop, '#ef5350', 'PAPER stop', [5, 3]);
    if (s.tm.target !== undefined) hl(s.tm.target, '#66bb6a', 'PAPER target', [5, 3]);
  }

  // ── Pressure band (thin ribbon at the bottom of the price area) ──
  if (s.pressure?.band) {
    const h = 6;
    const own = (s.delta ? 1 : 0) + (s.pressure.pane ? 1 : 0);
    const y0 = t.priceBottom - (s.reservedStrips + own) * stripHeight(t) - h;
    for (let i = iFrom; i <= iTo; i++) {
      const v = s.pressure.pts[i]?.smooth;
      if (!Number.isFinite(v)) continue;
      g.fillStyle = alpha(v! >= 0 ? s.bull : s.bear, Math.min(0.9, 0.15 + Math.abs(v!) * 1.6));
      g.fillRect(cx(i) - bw / 2, y0, bw + 0.5, h);
    }
  }
  g.restore();

  if (s.delta) strips.push((y0, h) => drawDeltaStrip(g, t, s, y0, h, iFrom, iTo, bw));
  if (s.pressure?.pane) strips.push((y0, h) => drawPressureStrip(g, t, s, y0, h, iFrom, iTo, bw));
  if (strips.length) {
    const h = stripHeight(t);
    const base = t.priceBottom - s.reservedStrips * h;
    t.labels?.reserveBottom(base - strips.length * h);
    strips.forEach((fn, k) => {
      const y0 = base - (strips.length - k) * h;
      g.save();
      g.beginPath();
      g.rect(0, y0, right, h);
      g.clip();
      g.fillStyle = 'rgba(11,16,24,0.9)';
      g.fillRect(0, y0, right, h);
      g.strokeStyle = '#223047';
      g.beginPath();
      g.moveTo(0, y0 + 0.5);
      g.lineTo(right, y0 + 0.5);
      g.stroke();
      fn(y0, h);
      g.restore();
    });
  }
}

function drawDeltaStrip(g: CanvasRenderingContext2D, t: ChartTransform, s: FlowDrawState, y0: number, h: number, iFrom: number, iTo: number, bw: number): void {
  const d = s.delta!;
  const st = d.stats;
  let m = 1;
  let cLo = Infinity;
  let cHi = -Infinity;
  for (let i = iFrom; i <= iTo; i++) {
    if (!st[i]) continue;
    m = Math.max(m, Math.abs(st[i].maxDelta), Math.abs(st[i].minDelta));
    cLo = Math.min(cLo, st[i].sessionCvd);
    cHi = Math.max(cHi, st[i].sessionCvd);
  }
  const mid = y0 + 14 + (h - 18) / 2;
  const sc = (h - 18) / 2 / m;
  g.strokeStyle = '#2a3a52';
  g.beginPath();
  g.moveTo(0, mid + 0.5);
  g.lineTo(t.plotRight, mid + 0.5);
  g.stroke();
  const w = Math.max(1, bw * 0.6);
  for (let i = iFrom; i <= iTo; i++) {
    const x = t.barIndexToX(i);
    const v = st[i];
    if (!v) continue;
    const a = v.approx ? 0.35 : 0.85;
    // Intrabar range whisker (max/min delta), then the close-delta column.
    g.strokeStyle = alpha('#8b9bb4', v.approx ? 0.25 : 0.5);
    g.beginPath();
    g.moveTo(Math.round(x) + 0.5, mid - v.maxDelta * sc);
    g.lineTo(Math.round(x) + 0.5, mid - v.minDelta * sc);
    g.stroke();
    g.fillStyle = alpha(v.delta >= 0 ? s.bull : s.bear, a);
    g.fillRect(x - w / 2, v.delta >= 0 ? mid - v.delta * sc : mid, w, Math.max(1, Math.abs(v.delta) * sc));
    if (v.extreme) {
      g.strokeStyle = '#ffd54f';
      g.strokeRect(x - w / 2 - 1, v.delta >= 0 ? mid - v.delta * sc - 1 : mid - 1, w + 2, Math.max(1, Math.abs(v.delta) * sc) + 2);
    }
    if (d.flags) {
      let fy = y0 + 18;
      const dot = (col: string, ch: string) => {
        g.fillStyle = col;
        g.fillText(ch, x - 3, fy);
        fy += 9;
      };
      if (v.exhaustion) dot(v.exhaustion === 'bull' ? s.bull : s.bear, 'x');
      if (v.divergence) dot(v.divergence === 'bull' ? s.bull : s.bear, 'd');
      if (v.absorption) dot(v.absorption.dir === 'bull' ? '#00e5ff' : '#ff4fd8', 'A');
    }
  }
  // Average buy / sell delta (benchmarks), stepped.
  const stepLine = (val: (x: DeltaBarStat) => number, col: string) => {
    g.strokeStyle = col;
    g.setLineDash([3, 2]);
    g.beginPath();
    for (let i = iFrom; i <= iTo; i++) {
      if (!st[i]) continue;
      const x = t.barIndexToX(i);
      const y = mid - val(st[i]) * sc;
      if (i === iFrom) g.moveTo(x - bw / 2, y);
      else g.lineTo(x - bw / 2, y);
      g.lineTo(x + bw / 2, y);
    }
    g.stroke();
    g.setLineDash([]);
  };
  stepLine((x) => x.avgBuy, alpha(s.bull, 0.6));
  stepLine((x) => x.avgSell, alpha(s.bear, 0.6));
  // Session CVD on its own scale.
  if (cHi > cLo) {
    const cy = (v: number) => y0 + 14 + (1 - (v - cLo) / (cHi - cLo)) * (h - 18);
    g.strokeStyle = '#e0e0e0';
    g.lineWidth = 1.2;
    g.beginPath();
    let pen = false;
    for (let i = iFrom; i <= iTo; i++) {
      if (!st[i]) continue;
      if (st[i].newSession) pen = false;
      const x = t.barIndexToX(i);
      if (pen) g.lineTo(x, cy(st[i].sessionCvd));
      else g.moveTo(x, cy(st[i].sessionCvd));
      pen = true;
    }
    g.stroke();
    g.lineWidth = 1;
  }
  const sm = d.summary;
  const L = sm.last;
  const appr = sm.approxShare > 0 ? ` · ≈ ${(sm.approxShare * 100).toFixed(0)}% est.` : '';
  const head = L
    ? `Delta ${L.approx ? '≈' : ''}${compact(L.delta)}  Δ% ${L.pct.toFixed(1)}  max ${compact(L.maxDelta)} min ${compact(L.minDelta)}  avg+ ${compact(L.avgBuy)} avg− ${compact(L.avgSell)}  sess CVD ${compact(sm.sessionCvd)}  extremes ${sm.sessionExtremes.buy}↑/${sm.sessionExtremes.sell}↓${appr}`
    : 'Delta analysis';
  g.fillStyle = TEXT;
  g.font = '10px system-ui, sans-serif';
  g.fillText(head, 4, y0 + 11);
}

function drawPressureStrip(g: CanvasRenderingContext2D, t: ChartTransform, s: FlowDrawState, y0: number, h: number, iFrom: number, iTo: number, bw: number): void {
  const p = s.pressure!;
  const mid = y0 + 14 + (h - 18) / 2;
  const sc = (h - 18) / 2;
  g.strokeStyle = '#2a3a52';
  g.beginPath();
  g.moveTo(0, mid + 0.5);
  g.lineTo(t.plotRight, mid + 0.5);
  g.stroke();
  const w = Math.max(1, bw * 0.6);
  for (let i = iFrom; i <= iTo; i++) {
    const v = p.pts[i];
    if (!v || !Number.isFinite(v.avg)) continue;
    const x = t.barIndexToX(i);
    g.fillStyle = alpha(v.avg >= 0 ? s.bull : s.bear, 0.65);
    g.fillRect(x - w / 2, v.avg >= 0 ? mid - v.avg * sc : mid, w, Math.max(1, Math.abs(v.avg) * sc));
    if (Number.isFinite(v.min) && Number.isFinite(v.max)) {
      g.strokeStyle = 'rgba(139,155,180,0.35)';
      g.beginPath();
      g.moveTo(Math.round(x) + 0.5, mid - v.max * sc);
      g.lineTo(Math.round(x) + 0.5, mid - v.min * sc);
      g.stroke();
    }
  }
  g.strokeStyle = '#ffd54f';
  g.lineWidth = 1.3;
  g.beginPath();
  let pen = false;
  for (let i = iFrom; i <= iTo; i++) {
    const v = p.pts[i]?.smooth;
    if (v === undefined || !Number.isFinite(v)) {
      pen = false;
      continue;
    }
    const x = t.barIndexToX(i);
    if (pen) g.lineTo(x, mid - v * sc);
    else g.moveTo(x, mid - v * sc);
    pen = true;
  }
  g.stroke();
  g.lineWidth = 1;
  g.fillStyle = TEXT;
  const live = p.live !== undefined ? `  now ${(p.live * 100).toFixed(0)}%` : '';
  g.fillText(
    p.hasBook ? `Book pressure (bid−ask)/(bid+ask), top ${p.levels} rows${live} · bars = bar mean · line = EMA` : 'Book pressure — this feed has no depth (no book snapshots)',
    4,
    y0 + 11,
  );
}

/**
 * Divergence lines on the chart's own CVD pane (drawn after the chart rendered, because the pane is painted
 * after the overlay hook). Geometry mirrors ChartView.drawCvd: pane = bottom 20% above the 22 px time axis.
 */
export function drawCvdPaneDivergences(
  g: CanvasRenderingContext2D,
  t: ChartTransform,
  canvasH: number,
  cvd: { hi: number[]; lo: number[] },
  divs: readonly SwingDivergence[],
  dev: SwingDivergence | undefined,
  bull: string,
  bear: string,
): void {
  const TIME_H = 22;
  const cvdH = Math.round(canvasH * 0.2);
  const top = canvasH - TIME_H - cvdH;
  const bottom = canvasH - TIME_H;
  const first = Math.max(0, t.first);
  const last = Math.min(cvd.hi.length - 1, t.last);
  if (last < first) return;
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = first; i <= last; i++) {
    lo = Math.min(lo, cvd.lo[i]);
    hi = Math.max(hi, cvd.hi[i]);
  }
  if (hi === lo) hi = lo + 1;
  const y = (v: number) => bottom - 4 - ((v - lo) / (hi - lo)) * (bottom - top - 18);
  g.save();
  g.beginPath();
  g.rect(0, top, t.plotRight, cvdH);
  g.clip();
  g.font = '10px system-ui, sans-serif';
  for (const d of dev ? [...divs, dev] : divs) {
    if (d.from < first || d.to > last) continue;
    const col = d.dir === 'bear' ? bear : bull;
    g.strokeStyle = alpha(col, d.approx ? 0.5 : 0.95);
    g.lineWidth = d.type === 'regular' ? 1.6 : 1.1;
    g.setLineDash(d === dev ? [1, 3] : d.type === 'hidden' ? [5, 3] : []);
    g.beginPath();
    g.moveTo(t.barIndexToX(d.from), y(d.oscFrom));
    g.lineTo(t.barIndexToX(d.to), y(d.oscTo));
    g.stroke();
  }
  g.setLineDash([]);
  g.lineWidth = 1;
  g.restore();
}
