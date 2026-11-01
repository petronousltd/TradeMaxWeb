/**
 * Canvas renderer for the order-flow suite. Pure drawing: reads detector state, maps it through the
 * chart's ChartTransform, never mutates the suite.
 */
import type { ChartTransform } from './chart';
import { autoRoundStep, bubbleRadius, OrderflowSuite } from '../indicators/orderflowSuite';
import { formatPrice, formatVolume, LP } from './labelBoard';

/** Volumes use the chart-wide compact format (845 · 12.4k · 125k · 3.1M). */
const fmtVol = formatVolume;

/** '#rrggbb' → rgba() with alpha. */
export function withAlpha(hex: string, a: number): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${Math.max(0, Math.min(1, a)).toFixed(3)})`;
}

export function drawOrderflowSuite(g: CanvasRenderingContext2D, t: ChartTransform, suite: OrderflowSuite): void {
  const s = suite.settings;
  const barW = t.barW ?? Math.max(2, 1 / Math.max(1e-9, t.msPerPx / 60000));
  const top = t.priceTop ?? 0;
  const bottom = t.priceBottom;
  const right = t.plotRight;
  const cx = (start: number) => t.tsToX(start) + barW / 2;
  const xEnd = (ts?: number) => (ts === undefined ? right : Math.min(right, t.tsToX(ts)));
  const onX = (x: number) => x >= -40 && x <= right + 40;
  const onY = (y: number) => y >= top - 30 && y <= bottom + 30;
  const L = t.labels;
  const D = t.density;
  const fmtP = (p: number) => (t.fmtPrice ? t.fmtPrice(p) : String(p));
  /** At most density.maxZones items, nearest to the live price. */
  const near = <T,>(xs: readonly T[], price: (x: T) => number): readonly T[] => (D ? D.nearest(xs, price) : xs);
  /** Inline label through the label board (falls back to direct text without one). */
  const label = (text: string, x: number, y: number, color: string, align: 'left' | 'center' | 'right', priority: number = LP.marker) => {
    if (L) L.text({ x, y, text, color, priority, align, baseline: 'middle' });
    else {
      g.fillStyle = color;
      g.textAlign = align;
      g.fillText(text, x, y);
    }
  };

  g.save();
  g.beginPath();
  g.rect(0, top, right, bottom - top);
  g.clip();
  g.font = '10px system-ui, sans-serif';
  g.textBaseline = 'middle';

  // ── Pressure Toolkit: round numbers (behind everything) ──
  const lastPrice = t.yToP((top + bottom) / 2);
  if (s.pressure.enabled && s.pressure.roundLevels) {
    let step = s.pressure.roundStep > 0 ? s.pressure.roundStep : suite.pressure.roundStep || autoRoundStep(lastPrice);
    const pHi = Math.max(t.yToP(top), t.yToP(bottom));
    const pLo = Math.min(t.yToP(top), t.yToP(bottom));
    while ((pHi - pLo) / step > 30) step *= 2;
    g.setLineDash([2, 4]);
    g.lineWidth = 1;
    g.strokeStyle = withAlpha(s.pressure.roundColor, 0.55);
    g.fillStyle = withAlpha(s.pressure.roundColor, 0.9);
    g.textAlign = 'right';
    for (let k = Math.ceil(pLo / step); k * step <= pHi; k++) {
      const p = Number((k * step).toPrecision(12));
      const y = Math.round(t.pToY(p)) + 0.5;
      g.beginPath();
      g.moveTo(0, y);
      g.lineTo(right, y);
      g.stroke();
      label(t.tick ? formatPrice(p, t.tick) : String(p), right - 4, y - 7, withAlpha(s.pressure.roundColor, 0.9), 'right', LP.other - 5);
    }
    g.setLineDash([]);
  }

  // ── HVN Levels ──
  if (s.hvnLevels.enabled) {
    g.textAlign = 'left';
    for (const H of near(suite.hvn.levels, (H) => H.price)) {
      const w = 1 + Math.round(H.strength * 2);
      const y = Math.round(t.pToY(H.price)) + (w % 2 ? 0.5 : 0);
      if (!onY(y)) continue;
      g.strokeStyle = withAlpha(s.hvnLevels.bullColor, (0.35 + 0.5 * H.strength) * (D?.fade(H.price) ?? 1));
      g.lineWidth = w;
      g.setLineDash([6, 3]);
      g.beginPath();
      g.moveTo(0, y);
      g.lineTo(right, y);
      g.stroke();
      g.setLineDash([]);
      if (L) L.price({ price: H.price, text: 'HVN', color: withAlpha(s.hvnLevels.bullColor, 0.95), priority: LP.hvn });
      else {
        g.fillStyle = withAlpha(s.hvnLevels.bullColor, 0.9);
        g.fillText(`HVN ${fmtP(H.price)}`, 4, y - 7);
      }
    }
    for (const r of suite.hvn.reactions) {
      const x = cx(r.barStart);
      const y = t.pToY(r.price);
      if (!onX(x) || !onY(y)) continue;
      const c = r.dir === 'bull' ? s.hvnLevels.bullColor : s.hvnLevels.bearColor;
      diamond(g, x, y, 5, c);
    }
  }

  // ── Imbalance Zones ──
  if (s.imbZones.enabled) {
    for (const z of near(suite.imbZones.zones, (z) => (z.top + z.bottom) / 2)) {
      const x0 = t.tsToX(z.barStart);
      const x1 = xEnd(z.touchedTs);
      if (x1 < 0 || x0 > right) continue;
      const yTop = t.pToY(z.top);
      const yBot = t.pToY(z.bottom);
      const y0 = Math.min(yTop, yBot);
      const h = Math.max(2, Math.abs(yBot - yTop));
      if (!onY(y0) && !onY(y0 + h)) continue;
      const c = z.side === 'buy' ? s.imbZones.bullColor : s.imbZones.bearColor;
      const touched = z.touchedTs !== undefined;
      g.fillStyle = withAlpha(c, (touched ? 0.06 : 0.1) + (touched ? 0.08 : 0.32) * z.strength);
      g.fillRect(x0, y0, Math.max(1, x1 - x0), h);
      g.strokeStyle = withAlpha(c, touched ? 0.3 : 0.75);
      g.lineWidth = 1;
      g.strokeRect(Math.round(x0) + 0.5, Math.round(y0) + 0.5, Math.max(1, x1 - x0), h);
      if (!touched || x1 - x0 > 60) {
        label(`${z.ratio >= 99 ? '∞' : z.ratio.toFixed(1)}× · ${fmtVol(z.volume)}`, x0 + barW + 3, h >= 11 ? y0 + h / 2 : y0 - 6, withAlpha(c, touched ? 0.5 : 1), 'left', LP.other);
      }
    }
  }

  // ── Naked Swing Levels ──
  if (s.nakedSwings.enabled) {
    g.textAlign = 'right';
    const swings = suite.naked.levels.filter((N) => N.state === 'naked' || s.nakedSwings.onTouch !== 'remove');
    for (const N of near(swings, (N) => N.price)) {
      const naked = N.state === 'naked';
      const x0 = cx(N.barStart);
      const x1 = naked ? right : xEnd(N.touchedTs);
      if (x1 < 0 || x0 > right) continue;
      const y = Math.round(t.pToY(N.price)) + 0.5;
      if (!onY(y)) continue;
      const c = N.kind === 'low' ? s.nakedSwings.bullColor : s.nakedSwings.bearColor;
      g.strokeStyle = withAlpha(c, (naked ? 0.9 : 0.3) * (D?.fade(N.price) ?? 1));
      g.lineWidth = 1;
      g.setLineDash(naked ? [] : [3, 3]);
      g.beginPath();
      g.moveTo(x0, y);
      g.lineTo(x1, y);
      g.stroke();
      g.setLineDash([]);
      if (naked) {
        if (L) L.price({ price: N.price, text: `Swing ${N.kind === 'high' ? 'H' : 'L'}`, color: c, priority: LP.other });
        else {
          g.fillStyle = c;
          g.fillText(`naked ${N.kind} ${fmtP(N.price)}`, right - 4, y + (N.kind === 'high' ? -7 : 7));
        }
      }
    }
  }

  // ── Directional POC Pivots ──
  if (s.dirPoc.enabled) {
    const dps = suite.dirPoc.levels.filter((P) => P.revisitedTs === undefined || t.tsToX(P.revisitedTs) >= 0);
    for (const P of near(dps, (P) => P.price)) {
      const x0 = cx(P.barStart);
      const x1 = xEnd(P.revisitedTs);
      if (x1 < 0 || x0 > right) continue;
      const y = Math.round(t.pToY(P.price)) + 0.5;
      if (!onY(y)) continue;
      const c = P.dir === 'bull' ? s.dirPoc.bullColor : s.dirPoc.bearColor;
      const live = P.revisitedTs === undefined;
      g.strokeStyle = withAlpha(c, (live ? 0.85 : 0.35) * (D?.fade(P.price) ?? 1));
      g.lineWidth = 1;
      g.setLineDash(P.reason === 'pivot' ? [5, 3] : []);
      g.beginPath();
      g.moveTo(x0, y);
      g.lineTo(x1, y);
      g.stroke();
      g.setLineDash([]);
      g.fillStyle = c;
      g.fillRect(x0 - 4, y - 2, 8, 4);
      if (live) label(P.reason === 'pivot' ? 'POC pivot' : 'dPOC', x0 + 6, y - 7, c, 'left', LP.other);
    }
  }

  // ── Pressure Toolkit: bubbles + absorption dots/lines ──
  if (s.pressure.enabled) {
    if (s.pressure.bubbles) {
      const vis = suite.pressure.bubbles.filter((b) => onX(cx(b.barStart)));
      const maxV = vis.reduce((m, b) => Math.max(m, b.volume), 0);
      for (const b of vis) {
        const x = cx(b.barStart);
        const y = t.pToY(b.price);
        if (!onY(y)) continue;
        const r = bubbleRadius(b.volume, maxV, 3, Math.max(5, Math.min(14, barW * 0.45)));
        const c = b.side === 'buy' ? s.pressure.bullColor : s.pressure.bearColor;
        g.fillStyle = withAlpha(c, 0.22);
        g.strokeStyle = withAlpha(c, 0.9);
        g.lineWidth = 1;
        g.beginPath();
        g.arc(x, y, r, 0, Math.PI * 2);
        g.fill();
        g.stroke();
      }
    }
    if (s.pressure.absorption) {
      for (const a of suite.pressure.absorptions) {
        const x0 = cx(a.barStart);
        const x1 = xEnd(a.brokenTs);
        if (x1 < 0 || x0 > right) continue;
        const y = Math.round(t.pToY(a.price)) + 0.5;
        if (!onY(y)) continue;
        const c = a.dir === 'bull' ? s.pressure.bullColor : s.pressure.bearColor;
        const live = a.brokenTs === undefined;
        g.strokeStyle = withAlpha(c, live ? 0.8 : 0.3);
        g.lineWidth = 1;
        g.beginPath();
        g.moveTo(x0, y);
        g.lineTo(x1, y);
        g.stroke();
        g.fillStyle = c;
        g.beginPath();
        g.arc(x0, y, 3.5, 0, Math.PI * 2);
        g.fill();
      }
    }
  }

  // ── Big prints (Big Print Absorption, or the Pressure Toolkit's big-trade layer) ──
  if (s.bigPrints.enabled || (s.pressure.enabled && s.pressure.bigTrades)) {
    const colors = s.bigPrints.enabled ? s.bigPrints : s.pressure;
    const vis = suite.bigPrints.markers.filter((m) => onX(cx(m.barStart)) && onY(t.pToY(m.price)));
    const maxV = vis.reduce((m, b) => Math.max(m, b.volume), 0);
    const rOf = (v: number) => bubbleRadius(v, maxV, 10, Math.max(12, Math.min(26, barW * 1.1)));
    // Declutter: biggest first; a bubble that would mostly overlap one already kept is not drawn
    // (it still exists for alerts and strategies — only the picture is thinned).
    const kept: Array<{ x: number; y: number; r: number; m: (typeof vis)[number] }> = [];
    for (const m of [...vis].sort((a, b) => b.volume - a.volume)) {
      const x = cx(m.barStart);
      const y = t.pToY(m.price);
      const r = rOf(m.volume);
      if (D && kept.length >= D.maxPrints) break;
      if (kept.some((k) => Math.hypot(k.x - x, k.y - y) < (k.r + r) * 0.75 * (D?.printThin ?? 1))) continue;
      kept.push({ x, y, r, m });
    }
    kept.sort((a, b) => a.m.barStart - b.m.barStart);
    g.textAlign = 'center';
    for (const { x, y, r, m } of kept) {
      // Soft glowing bubble: brighter core fading to the rim, a crisp outline, volume always readable inside.
      const c = m.side === 'buy' ? colors.bullColor : colors.bearColor;
      const grad = g.createRadialGradient(x, y, r * 0.15, x, y, r);
      grad.addColorStop(0, withAlpha(c, 0.55));
      grad.addColorStop(1, withAlpha(c, 0.18));
      g.fillStyle = grad;
      g.strokeStyle = withAlpha(c, 0.95);
      g.lineWidth = 1.5;
      g.beginPath();
      g.arc(x, y, r, 0, Math.PI * 2);
      g.fill();
      g.stroke();
      g.font = `700 ${Math.max(9, Math.min(12, r * 0.7))}px system-ui, sans-serif`;
      g.textBaseline = 'middle';
      g.shadowColor = 'rgba(0,0,0,0.6)';
      g.shadowBlur = 2;
      g.fillStyle = '#ffffff';
      g.fillText(fmtVol(m.volume), x, y + 0.5);
      g.shadowBlur = 0;
      g.font = '10px system-ui, sans-serif';
    }
  }

  // ── Delta Surge ──
  if (s.deltaSurge.enabled) {
    for (const m of suite.deltaSurge.markers) {
      const x = cx(m.barStart);
      if (!onX(x)) continue;
      const up = m.dir === 'bull';
      const y = t.pToY(m.price) + (up ? 8 : -8);
      if (!onY(y)) continue;
      arrow(g, x, y, up, 6, up ? s.deltaSurge.bullColor : s.deltaSurge.bearColor);
    }
  }

  // ── Pulse Arrows ──
  if (s.pulse.enabled) {
    const code: Record<string, string> = { deltaFlip: 'D', stackedImb: 'S', absorption: 'A', cvdDiv: 'C' };
    g.textAlign = 'center';
    for (const a of suite.pulse.arrows) {
      const x = cx(a.barStart);
      if (!onX(x)) continue;
      const up = a.dir === 'bull';
      const y = t.pToY(a.price) + (up ? 24 : -24);
      if (!onY(y)) continue;
      const c = up ? s.pulse.bullColor : s.pulse.bearColor;
      arrow(g, x, y, up, 9, c, true);
      label(a.types.map((k) => code[k]).join(''), x, y + (up ? 22 : -22), c, 'center');
    }
  }

  g.restore();
}

function arrow(g: CanvasRenderingContext2D, x: number, y: number, up: boolean, size: number, color: string, stem = false): void {
  // Tip at (x, y) pointing toward the bar.
  const d = up ? 1 : -1;
  g.fillStyle = color;
  g.beginPath();
  g.moveTo(x, y);
  g.lineTo(x - size * 0.8, y + d * size);
  g.lineTo(x + size * 0.8, y + d * size);
  g.closePath();
  g.fill();
  if (stem) g.fillRect(x - size * 0.25, up ? y + size : y - size - size * 0.7, size * 0.5, size * 0.7);
}

function diamond(g: CanvasRenderingContext2D, x: number, y: number, r: number, color: string): void {
  g.fillStyle = color;
  g.beginPath();
  g.moveTo(x, y - r);
  g.lineTo(x + r, y);
  g.lineTo(x, y + r);
  g.lineTo(x - r, y);
  g.closePath();
  g.fill();
}
