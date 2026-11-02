/**
 * Pulse V2 — background delta heat zones (pure; drawn by src/ui/pulseV2Mount.ts under the bars).
 *
 * Every `step` bars a new segment starts. A segment's blocks come from the last `lookback` bars up to the segment's
 * last bar: their high–low range is split into `bands` tick-snapped price bands; per band vol$ = Σ volume × price and
 * delta$ = Σ (ask − bid) × price (the same rows as Print Pro). Intensity = the band's vol$ percentile rank in the
 * window; bands under `minPct` stay quiet navy. Colour: delta ratio (−1…+1) → red · orange · yellow · yellow-green ·
 * green, interpolated in OKLCH and mixed with the dark base by intensity — or, in 'volume' mode, one heat ramp by
 * intensity only.
 */
import type { FootprintBar, PriceGrid } from '../core/types';

export interface PulseParams {
  lookback: number;
  bands: number;
  step: number;
  opacity: number;
  /** Volume percentile (0–100) below which a band is drawn as quiet navy. */
  minPct: number;
  colorMode: 'delta' | 'volume';
  extendLast: boolean;
}

export const DEFAULT_PULSE: PulseParams = { lookback: 120, bands: 40, step: 8, opacity: 0.3, minPct: 20, colorMode: 'delta', extendLast: false };

export interface PulseBlock {
  lo: number;
  hi: number;
  vol$: number;
  delta$: number;
  /** delta$ / vol$, −1…+1 (0 without volume). */
  ratio: number;
  /** vol$ percentile rank in the window, 0…1. */
  intensity: number;
  quiet: boolean;
  /** CSS rgb() colour (alpha applied by the renderer). */
  color: string;
}

export interface PulseSegment {
  /** First / last bar index the segment covers. */
  from: number;
  to: number;
  blocks: PulseBlock[];
}

export const QUIET = '#0d1530';
const BASE = '#0f2a3a';
const DELTA_STOPS: Array<[number, string]> = [
  [-0.35, '#ff3b30'],
  [-0.2, '#ff8a00'],
  [0, '#e8e337'],
  [0.2, '#9be33b'],
  [0.35, '#22c55e'],
];
const VOLUME_STOPS: Array<[number, string]> = [
  [0, '#0d1530'],
  [0.2, '#0f766e'],
  [0.4, '#22c55e'],
  [0.6, '#e8e337'],
  [0.8, '#ff8a00'],
  [1, '#ff3b30'],
];

// ── OKLab / OKLCH (Björn Ottosson's published matrices) ──
type Lab = [number, number, number];
const hex = (h: string): [number, number, number] => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255) as [number, number, number];
const lin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const gam = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
function toOklab(h: string): Lab {
  const [r, g, b] = hex(h).map(lin);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
function fromOklab([L, a, b]: Lab): string {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const rgb = [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s];
  const c = rgb.map((v) => Math.round(Math.min(1, Math.max(0, gam(v))) * 255));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}
/** Interpolates two hex colours in OKLCH (shortest hue path); t in 0…1. */
export function mixOklch(a: string, b: string, t: number): string {
  const [L1, a1, b1] = toOklab(a);
  const [L2, a2, b2] = toOklab(b);
  const C1 = Math.hypot(a1, b1);
  const C2 = Math.hypot(a2, b2);
  const h1 = Math.atan2(b1, a1);
  let h2 = Math.atan2(b2, a2);
  if (h2 - h1 > Math.PI) h2 -= 2 * Math.PI;
  else if (h1 - h2 > Math.PI) h2 += 2 * Math.PI;
  const L = L1 + (L2 - L1) * t;
  const C = C1 + (C2 - C1) * t;
  const h = h1 + (h2 - h1) * t;
  return fromOklab([L, C * Math.cos(h), C * Math.sin(h)]);
}
const rgbToHex = (rgb: string) => '#' + (rgb.match(/\d+/g) ?? ['0', '0', '0']).map((n) => Number(n).toString(16).padStart(2, '0')).join('');

function ramp(stops: Array<[number, string]>, x: number): string {
  if (x <= stops[0][0]) return mixOklch(stops[0][1], stops[0][1], 0);
  for (let i = 1; i < stops.length; i++) {
    const [x1, c1] = stops[i];
    if (x <= x1) {
      const [x0, c0] = stops[i - 1];
      return mixOklch(c0, c1, (x - x0) / (x1 - x0));
    }
  }
  const lastC = stops[stops.length - 1][1];
  return mixOklch(lastC, lastC, 0);
}

/** Hue of a delta ratio (−1…+1). */
export const deltaHue = (ratio: number): string => ramp(DELTA_STOPS, ratio);

/** Final block colour. */
export function blockColor(ratio: number, intensity: number, quiet: boolean, mode: PulseParams['colorMode']): string {
  if (quiet) return mixOklch(QUIET, QUIET, 0);
  if (mode === 'volume') return ramp(VOLUME_STOPS, intensity);
  return mixOklch(BASE, rgbToHex(deltaHue(ratio)), Math.max(0, Math.min(1, intensity)));
}

/** Blocks for the window of `lookback` bars ending at bar `end`. */
export function pulseBlocks(bars: readonly FootprintBar[], grid: PriceGrid, end: number, p: PulseParams): PulseBlock[] {
  const from = Math.max(0, end - p.lookback + 1);
  let hiRow = -Infinity;
  let loRow = Infinity;
  for (let i = from; i <= end; i++) {
    const b = bars[i];
    if (!b || b.approx) continue;
    hiRow = Math.max(hiRow, grid.row(b.high));
    loRow = Math.min(loRow, grid.row(b.low));
  }
  if (!Number.isFinite(hiRow) || !Number.isFinite(loRow)) return [];
  const nRows = hiRow - loRow + 1;
  const nb = Math.max(1, Math.min(Math.round(p.bands), nRows));
  const vol = new Array<number>(nb).fill(0);
  const del = new Array<number>(nb).fill(0);
  const bandOf = (r: number) => Math.min(nb - 1, Math.max(0, Math.floor(((r - loRow) * nb) / nRows)));
  for (let i = from; i <= end; i++) {
    const b = bars[i];
    if (!b || b.approx) continue;
    for (const [r, lv] of b.levels) {
      const k = bandOf(r);
      const px = grid.price(r);
      vol[k] += (lv.ask + lv.bid) * px;
      del[k] += (lv.ask - lv.bid) * px;
    }
  }
  // Percentile rank of each band's vol$ among all bands of the window (ties share the mean rank).
  const sorted = [...vol].sort((a, b) => a - b);
  const rankOf = (v: number) => {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (sorted[m] < v) lo = m + 1;
      else hi = m;
    }
    let upper = lo;
    while (upper < sorted.length && sorted[upper] === v) upper++;
    return nb > 1 ? (lo + upper - 1) / 2 / (nb - 1) : 1;
  };
  const out: PulseBlock[] = [];
  for (let k = 0; k < nb; k++) {
    const r0 = loRow + Math.ceil((k * nRows) / nb);
    const r1 = loRow + Math.ceil(((k + 1) * nRows) / nb) - 1;
    const intensity = vol[k] > 0 ? rankOf(vol[k]) : 0;
    const quiet = vol[k] <= 0 || intensity * 100 < p.minPct;
    const ratio = vol[k] > 0 ? del[k] / vol[k] : 0;
    out.push({
      lo: grid.price(r0) - grid.rowSize / 2,
      hi: grid.price(r1) + grid.rowSize / 2,
      vol$: vol[k],
      delta$: del[k],
      ratio,
      intensity,
      quiet,
      color: blockColor(ratio, intensity, quiet, p.colorMode),
    });
  }
  return out;
}

/** Segments covering bars [from, n − 1], `step` bars each, aligned to bar index 0. */
export function pulseSegments(bars: readonly FootprintBar[], grid: PriceGrid, p: PulseParams, fromBar = 0): PulseSegment[] {
  const step = Math.max(1, Math.round(p.step));
  const out: PulseSegment[] = [];
  for (let s = Math.floor(fromBar / step) * step; s < bars.length; s += step) {
    const to = Math.min(bars.length - 1, s + step - 1);
    out.push({ from: s, to, blocks: pulseBlocks(bars, grid, to, p) });
  }
  return out;
}
