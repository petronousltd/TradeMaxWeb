/**
 * HVN Profile renderer (Canvas 2D). Draws, per period:
 *  - a translucent volume histogram anchored at the period's left edge (HVN rows in the HVN colour);
 *  - each HVN zone as a translucent band from the period end to the touching bar (or the right edge);
 *  - an optional thin POC line along the zone.
 * The still-forming period's histogram uses its own opacity. Approximate (candle-derived) periods are
 * drawn with a dashed outline and a "≈" mark.
 */
import type { HvnPeriod, HvnZone } from '../indicators/hvnProfile';
import type { PriceGrid } from '../core/types';
import type { ChartTransform } from './chart';
import { formatVolume, LP } from './labelBoard';

export interface HvnStyle {
  showProfile: boolean;
  widthMode: 'px' | 'fraction';
  widthPx: number;
  /** Fraction of the period's on-screen width. */
  widthFrac: number;
  showZones: boolean;
  showPoc: boolean;
  profileColor: string;
  hvnColor: string;
  /** Stronger zones (volume ≥ the median of the zones on screen). */
  zoneColor: string;
  /** The other zones. */
  zoneAltColor?: string;
  /** Small volume tag at the start of each zone. */
  zoneLabels?: boolean;
  pocColor: string;
  profileOpacity: number;
  liveOpacity: number;
  zoneOpacity: number;
  touchedOpacity: number;
  pocOpacity: number;
}

export const DEFAULT_HVN_STYLE: HvnStyle = {
  showProfile: true,
  widthMode: 'fraction',
  widthPx: 80,
  widthFrac: 0.7,
  showZones: true,
  showPoc: true,
  profileColor: '#7f93b2',
  hvnColor: '#ffb74d',
  zoneColor: '#b8862b',
  zoneAltColor: '#4a5f86',
  zoneLabels: true,
  pocColor: '#ff9e40',
  profileOpacity: 0.3,
  liveOpacity: 0.18,
  zoneOpacity: 0.42,
  touchedOpacity: 0.12,
  pocOpacity: 0.85,
};

export interface HvnDrawInput {
  periods: readonly HvnPeriod[];
  live?: HvnPeriod;
  grid: PriceGrid;
  barMs: number;
  style: HvnStyle;
}

export function rgba(hex: string, a: number): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const alpha = Math.max(0, Math.min(1, a));
  if (!m) return hex;
  const v = parseInt(m[1], 16);
  return `rgba(${(v >> 16) & 255},${(v >> 8) & 255},${v & 255},${alpha})`;
}

export function drawHvnProfile(g: CanvasRenderingContext2D, tr: ChartTransform, d: HvnDrawInput): void {
  const top = tr.priceTop ?? 0;
  const bottom = tr.priceBottom;
  const right = tr.plotRight;
  const rs = d.grid.rowSize;
  const s = d.style;
  g.save();
  g.beginPath();
  g.rect(0, top, right, bottom - top);
  g.clip();

  const rowEdges = (lo: number, hi: number): [number, number] => {
    const y1 = tr.pToY(d.grid.price(hi) + rs / 2);
    const y2 = tr.pToY(d.grid.price(lo) - rs / 2);
    return [Math.min(y1, y2), Math.max(y1, y2)];
  };

  // Zones + POC lines first, histograms on top.
  if (s.showZones || s.showPoc) {
    // Strong vs regular zones: split at the median volume of the zones that are visible now.
    const vols = d.periods.flatMap((p) => p.zones.filter((z) => tr.tsToX(z.endTs) <= right).map((z) => z.volume)).sort((a, b) => a - b);
    const median = vols.length ? vols[Math.floor(vols.length / 2)] : 0;
    // Density: history older than N sessions is hidden, then at most maxZones untouched zones (nearest to the
    // live price); touched zones only at Detailed density.
    const D = tr.density;
    const cut = D?.cutoffTs ?? -Infinity;
    const all = d.periods.flatMap((p) => p.zones).filter((z) => z.endTs >= cut);
    const price = (z: HvnZone) => d.grid.price(z.pocRow);
    const open = all.filter((z) => z.touchTs === undefined);
    const keep = new Set<HvnZone>([...(D ? D.nearest(open, price) : open), ...(D && D.level !== 'detailed' ? [] : all.filter((z) => z.touchTs !== undefined))]);
    for (const z of all) if (keep.has(z)) drawZone(g, tr, z, rowEdges, d, right, z.volume >= median);
  }
  if (s.showProfile) {
    for (const p of d.periods) drawHistogram(g, tr, p, d, s.profileOpacity, top, bottom, right);
    if (d.live) drawHistogram(g, tr, d.live, d, s.liveOpacity, top, bottom, right);
  }
  g.restore();
}

function drawZone(
  g: CanvasRenderingContext2D,
  tr: ChartTransform,
  z: HvnZone,
  rowEdges: (lo: number, hi: number) => [number, number],
  d: HvnDrawInput,
  right: number,
  strong = true,
): void {
  const s = d.style;
  const x0 = tr.tsToX(z.endTs);
  if (x0 > right) return;
  const x1 = z.touchTs !== undefined ? Math.min(right, tr.tsToX(z.touchTs + d.barMs)) : right;
  if (x1 < 0 || x1 <= x0) return;
  const [yTop, yBot] = rowEdges(z.loRow, z.hiRow);
  const h = Math.max(2, yBot - yTop);
  const touched = z.touchTs !== undefined;
  const color = strong || !s.zoneAltColor ? s.zoneColor : s.zoneAltColor;
  if (s.showZones) {
    // Solid band with crisp top/bottom edges; touched zones fade out.
    const fade = tr.density?.fade(d.grid.price(z.pocRow)) ?? 1;
    g.fillStyle = rgba(color, (touched ? s.touchedOpacity : s.zoneOpacity) * fade);
    g.fillRect(Math.round(x0), Math.round(yTop), Math.round(x1) - Math.round(x0), Math.round(h));
    g.strokeStyle = rgba(color, (touched ? 0.3 : 0.85) * fade);
    g.lineWidth = 1;
    if (z.approx) g.setLineDash([3, 3]);
    g.beginPath();
    g.moveTo(x0, Math.round(yTop) + 0.5);
    g.lineTo(x1, Math.round(yTop) + 0.5);
    g.moveTo(x0, Math.round(yTop + h) - 0.5);
    g.lineTo(x1, Math.round(yTop + h) - 0.5);
    g.stroke();
    g.setLineDash([]);
    // Volume tag where the zone starts (skipped when the band is too thin or off-screen).
    if ((s.zoneLabels ?? true) && !touched && h >= 9 && x0 >= 0 && x0 < right - 30) {
      const label = `${formatVolume(z.volume)}${z.approx ? ' ≈' : ''}`;
      if (tr.labels) {
        tr.labels.text({ x: x0 + 6, y: yTop + h / 2, text: label, color: '#ffffff', bg: rgba(color, 0.95), baseline: 'middle', priority: LP.hvn });
        return drawPoc();
      }
      g.font = '600 10px system-ui, sans-serif';
      const w = g.measureText(label).width + 8;
      const th = Math.min(h - 2, 14);
      const ty = yTop + (h - th) / 2;
      g.fillStyle = rgba(color, 0.95);
      g.fillRect(x0 + 2, ty, w, th);
      g.fillStyle = '#ffffff';
      g.textAlign = 'left';
      g.textBaseline = 'middle';
      g.fillText(label, x0 + 6, ty + th / 2 + 0.5);
    }
  }
  drawPoc();
  function drawPoc(): void {
    if (!s.showPoc) return;
    const y = Math.round(tr.pToY(d.grid.price(z.pocRow))) + 0.5;
    g.strokeStyle = rgba(s.pocColor, z.touchTs !== undefined ? s.pocOpacity * 0.5 : s.pocOpacity);
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(Math.round(x0), y);
    g.lineTo(Math.round(x1), y);
    g.stroke();
  }
}

function drawHistogram(
  g: CanvasRenderingContext2D,
  tr: ChartTransform,
  p: HvnPeriod,
  d: HvnDrawInput,
  opacity: number,
  top: number,
  bottom: number,
  right: number,
): void {
  const prof = p.profile;
  if (!prof || !(prof.maxVol > 0) || opacity <= 0) return;
  const s = d.style;
  const xs = tr.tsToX(p.startTs);
  const xe = tr.tsToX(p.endTs);
  if (xs > right || xe < 0) return;
  // A long period (Day / Week) scrolled partly off the left edge keeps its histogram pinned at x = 0.
  const x0 = Math.max(0, xs);
  const full = s.widthMode === 'px' ? s.widthPx : Math.max(1, (xe - xs) * s.widthFrac);
  const width = xs < 0 ? Math.min(full, Math.max(1, xe - x0)) : full;
  const rs = d.grid.rowSize;
  const n = prof.vols.length;
  // Rows per drawn bin so each bin is ≥ ~2 px tall.
  const rowPx = Math.abs(tr.pToY(d.grid.price(prof.minRow)) - tr.pToY(d.grid.price(prof.minRow + 1)));
  const step = rowPx > 0 && rowPx < 2 ? Math.ceil(2 / rowPx) : 1;
  const hvn = new Uint8Array(n);
  for (const z of p.zones) for (let r = z.loRow; r <= z.hiRow; r++) if (r - prof.minRow >= 0 && r - prof.minRow < n) hvn[r - prof.minRow] = 1;
  const base = rgba(s.profileColor, opacity);
  const hot = rgba(s.hvnColor, Math.min(1, opacity * 1.6));
  const scale = width / prof.maxVol;
  for (let i = 0; i < n; i += step) {
    let v = 0;
    let isHvn = 0;
    const end = Math.min(n, i + step);
    for (let k = i; k < end; k++) {
      if (prof.vols[k] > v) v = prof.vols[k];
      isHvn |= hvn[k];
    }
    if (v <= 0) continue;
    const yA = tr.pToY(d.grid.price(prof.minRow + end - 1) + rs / 2);
    const yB = tr.pToY(d.grid.price(prof.minRow + i) - rs / 2);
    const y1 = Math.min(yA, yB);
    const y2 = Math.max(yA, yB);
    if (y2 < top || y1 > bottom) continue;
    g.fillStyle = isHvn ? hot : base;
    g.fillRect(x0, y1, Math.max(1, v * scale), Math.max(1, y2 - y1 - (y2 - y1 > 3 ? 1 : 0)));
  }
  if (prof.approx) {
    const yTop = tr.pToY(d.grid.price(prof.minRow + n - 1) + rs / 2);
    g.fillStyle = rgba(s.profileColor, Math.min(1, opacity * 2.5));
    g.font = '10px sans-serif';
    g.textBaseline = 'bottom';
    g.fillText('≈', x0 + 2, Math.min(yTop, bottom) - 1);
  }
}
