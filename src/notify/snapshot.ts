/**
 * PNG of the main chart for Telegram / WhatsApp: every visible canvas stacked in the chart cell (price chart with its
 * drawings and the long / short boxes, heatmap / indicator layers above it), on the chart background, with a footer
 * band (symbol · timeframe · feed · UTC time). Returns base64 without the data: prefix, or undefined when there is no
 * chart. Used by src/ui/notifyMount.ts.
 */
import type { ChartContext } from './outbox';
import { tfText } from './message';

const MAX_W = 1600;

/** Draws extra marks on the snapshot only, in the main chart's CSS pixels (w × h = the chart's size). */
export type SnapshotLayer = (g: CanvasRenderingContext2D, w: number, h: number) => void;
const snapLayers = new Set<SnapshotLayer>();
/** E.g. the Top-down MTF swing levels that sit off the visible price range (src/ui/mtfMount.ts). */
export function addSnapshotLayer(fn: SnapshotLayer): () => void {
  snapLayers.add(fn);
  return () => snapLayers.delete(fn);
}

export function chartPng(ctx: ChartContext = {}, root: ParentNode = document): string | undefined {
  const main = root.querySelector<HTMLCanvasElement>('#chart');
  if (!main || !main.width || !main.height) return undefined;
  const cell = main.closest<HTMLElement>('.cell') ?? main.parentElement ?? undefined;
  const base = main.getBoundingClientRect();
  if (!base.width || !base.height) return undefined;
  const scale = Math.min(1, MAX_W / main.width) * (main.width / base.width);
  const footer = Math.round(26 * Math.max(1, scale));
  const o = document.createElement('canvas');
  o.width = Math.round(base.width * scale);
  o.height = Math.round(base.height * scale) + footer;
  const g = o.getContext('2d');
  if (!g) return undefined;
  g.fillStyle = '#0a0c13';
  g.fillRect(0, 0, o.width, o.height);
  const layers = cell ? [...cell.querySelectorAll<HTMLCanvasElement>('canvas')] : [main];
  if (!layers.includes(main)) layers.unshift(main);
  for (const c of layers) {
    const r = c.getBoundingClientRect();
    if (!c.width || !c.height || !r.width || !r.height) continue;
    const st = getComputedStyle(c);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) continue;
    try {
      g.drawImage(c, (r.left - base.left) * scale, (r.top - base.top) * scale, r.width * scale, r.height * scale);
    } catch {
      /* a tainted / lost canvas is skipped */
    }
  }
  for (const L of snapLayers) {
    g.save();
    g.scale(scale, scale);
    try {
      L(g, base.width, base.height);
    } catch {
      /* a broken layer must not stop the image */
    }
    g.restore();
  }
  const y = o.height - footer;
  g.fillStyle = '#11151f';
  g.fillRect(0, y, o.width, footer);
  g.fillStyle = '#4dd0b5';
  g.fillRect(0, y, o.width, Math.max(1, Math.round(scale)));
  g.font = `${Math.round(13 * Math.max(1, scale))}px system-ui, Segoe UI, sans-serif`;
  g.textBaseline = 'middle';
  g.fillStyle = '#e8ecf4';
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  const when = `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`;
  const left = ['TradeMax', ctx.symbol, tfText(ctx.tfMs), ctx.feedLabel || ctx.feed].filter(Boolean).join('  ·  ');
  g.fillText(left, 10 * scale, y + footer / 2);
  g.textAlign = 'right';
  g.fillStyle = '#9aa3b5';
  g.fillText(when, o.width - 10 * scale, y + footer / 2);
  try {
    return o.toDataURL('image/png').replace(/^data:image\/png;base64,/, '');
  } catch {
    return undefined;
  }
}
