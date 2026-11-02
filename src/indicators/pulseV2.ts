/**
 * Pulse V2 — background delta heat zones (pure; drawn by src/ui/pulseV2Mount.ts under the bars).
 *
 * Every `step` bars a new segment starts. A segment's blocks come from the last `lookback` bars up to the segment's
 * last bar: their high–low range is split into `bands` tick-snapped price bands; per band vol$ = Σ volume × price and
 * delta$ = Σ (ask − bid) × price (the same rows as Print Pro). Intensity = vol$ ÷ the window's max (or its percentile
 * rank); bands under `minPct` stay quiet navy. The POC (max-vol$ bin) feeds an EMA glide line; the top `hvnPct` % bins
 * merge into HVN clusters. Colour: delta ratio (−1…+1) → red · orange · yellow · yellow-green ·
 * green, interpolated in OKLCH and mixed with the dark base by intensity — or, in 'volume' mode, one heat ramp by
 * intensity only.
 */
import type { FootprintBar, PriceGrid } from '../core/types';

export interface PulseParams {
  lookback: number;
  bands: number;
  step: number;
  opacity: number;
  /** Volume percentile (0–100) below which a band is drawn as quiet navy (0 = off: the ramp's navy end does it). */
  minPct: number;
  colorMode: 'delta' | 'volume';
  /** Intensity: vol$ ÷ the window's max ('max', default) or the vol$ percentile rank ('pct'). */
  intensity: 'max' | 'pct';
  extendLast: boolean;
  /** EMA alpha of the POC glide line per bar (lower = smoother curve). */
  pocSmooth: number;
  /** Top X % of bins by vol$ that count as high-volume nodes (clusters). */
  hvnPct: number;
  texture: boolean;
  pocLine: boolean;
  clusters: boolean;
}

export const DEFAULT_PULSE: PulseParams = {
  lookback: 120,
  bands: 40,
  step: 8,
  opacity: 0.35,
  minPct: 0,
  colorMode: 'volume',
  intensity: 'max',
  extendLast: false,
  pocSmooth: 0.3,
  hvnPct: 20,
  texture: true,
  pocLine: true,
  clusters: true,
};

export interface PulseBlock {
  lo: number;
  hi: number;
  vol$: number;
  delta$: number;
  /** delta$ / vol$, −1…+1 (0 without volume). */
  ratio: number;
  /** vol$ ÷ window max (or percentile rank), 0…1. */
  intensity: number;
  quiet: boolean;
  /** CSS rgb() colour (alpha applied by the renderer). */
  color: string;
}

/** Adjacent high-volume bins merged into one node. */
export interface PulseCluster {
  lo: number;
  hi: number;
  vol$: number;
  bins: number;
  /** vol$ ÷ the window's total vol$. */
  share: number;
  /** Holds the window's POC. */
  poc: boolean;
  /** Time the node first appeared (carried over while consecutive segments keep an overlapping node). */
  firstSeen: number;
}

export interface PulseSegment {
  /** First / last bar index the segment covers. */
  from: number;
  to: number;
  blocks: PulseBlock[];
  /** Point of control (mid-price of the max-vol$ bin) and its vol$. */
  poc?: number;
  pocVol$?: number;
  clusters?: PulseCluster[];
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
  [0.17, '#0f5f6e'],
  [0.34, '#4caf50'],
  [0.5, '#9be33b'],
  [0.66, '#e8e337'],
  [0.83, '#ff8a00'],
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

/** Blocks (plus POC and HVN clusters) for the window of `lookback` bars ending at bar `end`. */
export function pulseWindow(bars: readonly FootprintBar[], grid: PriceGrid, end: number, p: PulseParams): Omit<PulseSegment, 'from' | 'to'> {
  const from = Math.max(0, end - p.lookback + 1);
  let hiRow = -Infinity;
  let loRow = Infinity;
  for (let i = from; i <= end; i++) {
    const b = bars[i];
    if (!b) continue;
    hiRow = Math.max(hiRow, grid.row(b.high));
    loRow = Math.min(loRow, grid.row(b.low));
  }
  if (!Number.isFinite(hiRow) || !Number.isFinite(loRow)) return { blocks: [] };
  const nRows = hiRow - loRow + 1;
  const nb = Math.max(1, Math.min(Math.round(p.bands), nRows));
  const vol = new Array<number>(nb).fill(0);
  const del = new Array<number>(nb).fill(0);
  const bandOf = (r: number) => Math.min(nb - 1, Math.max(0, Math.floor(((r - loRow) * nb) / nRows)));
  for (let i = from; i <= end; i++) {
    const b = bars[i];
    if (!b) continue;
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
  const maxVol = sorted[sorted.length - 1] ?? 0;
  const total = vol.reduce((a, v) => a + v, 0);
  const blocks: PulseBlock[] = [];
  let pocK = -1;
  for (let k = 0; k < nb; k++) {
    const r0 = loRow + Math.ceil((k * nRows) / nb);
    const r1 = loRow + Math.ceil(((k + 1) * nRows) / nb) - 1;
    const rank = vol[k] > 0 ? rankOf(vol[k]) : 0;
    const intensity = vol[k] <= 0 ? 0 : p.intensity === 'pct' ? rank : maxVol > 0 ? vol[k] / maxVol : 0;
    const quiet = vol[k] <= 0 || rank * 100 < p.minPct;
    const ratio = vol[k] > 0 ? del[k] / vol[k] : 0;
    if (vol[k] > 0 && (pocK < 0 || vol[k] > vol[pocK])) pocK = k;
    blocks.push({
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
  if (pocK < 0) return { blocks };
  // HVN: bins whose vol$ is in the top hvnPct % (by count, at least one); adjacent ones merge.
  const nHvn = Math.max(1, Math.round((nb * Math.max(0, Math.min(100, p.hvnPct))) / 100));
  const cut = sorted[Math.max(0, sorted.length - nHvn)];
  const clusters: PulseCluster[] = [];
  let cur: PulseCluster | null = null;
  for (let k = 0; k < nb; k++) {
    const on = vol[k] > 0 && vol[k] >= cut;
    if (!on) {
      cur = null;
      continue;
    }
    if (!cur) {
      cur = { lo: blocks[k].lo, hi: blocks[k].hi, vol$: 0, bins: 0, share: 0, poc: false, firstSeen: bars[end]?.start ?? 0 };
      clusters.push(cur);
    }
    cur.hi = blocks[k].hi;
    cur.vol$ += vol[k];
    cur.bins++;
    if (k === pocK) cur.poc = true;
  }
  for (const c of clusters) c.share = total > 0 ? c.vol$ / total : 0;
  const pb = blocks[pocK];
  return { blocks, poc: (pb.lo + pb.hi) / 2, pocVol$: vol[pocK], clusters };
}

/** Blocks for the window of `lookback` bars ending at bar `end`. */
export const pulseBlocks = (bars: readonly FootprintBar[], grid: PriceGrid, end: number, p: PulseParams): PulseBlock[] => pulseWindow(bars, grid, end, p).blocks;

/** Carries `firstSeen` over from the previous segment's clusters that overlap in price (a node that persists). */
export function linkClusters(prev: readonly PulseCluster[] | undefined, next: PulseCluster[]): void {
  if (!prev) return;
  for (const c of next) {
    for (const q of prev) if (q.lo < c.hi && c.lo < q.hi) c.firstSeen = Math.min(c.firstSeen, q.firstSeen);
  }
}

/** Segments covering bars [from, n − 1], `step` bars each, aligned to bar index 0. */
export function pulseSegments(bars: readonly FootprintBar[], grid: PriceGrid, p: PulseParams, fromBar = 0, prev?: PulseSegment): PulseSegment[] {
  const step = Math.max(1, Math.round(p.step));
  const out: PulseSegment[] = [];
  let last = prev;
  for (let s = Math.floor(fromBar / step) * step; s < bars.length; s += step) {
    const to = Math.min(bars.length - 1, s + step - 1);
    const seg: PulseSegment = { from: s, to, ...pulseWindow(bars, grid, to, p) };
    if (seg.clusters) linkClusters(last?.clusters, seg.clusters);
    out.push(seg);
    last = seg;
  }
  return out;
}

/** POC glide line: per bar, line += alpha × (POC − line), the POC being the one of the segment holding that bar. */
export function pocGlide(segments: readonly PulseSegment[], alpha: number): Array<{ bar: number; price: number; intensity: number }> {
  const a = Math.max(0.01, Math.min(1, alpha));
  const out: Array<{ bar: number; price: number; intensity: number }> = [];
  let line: number | null = null;
  let maxPocVol = 0;
  for (const s of segments) maxPocVol = Math.max(maxPocVol, s.pocVol$ ?? 0);
  for (const s of segments) {
    if (s.poc == null) continue;
    for (let i = s.from; i <= s.to; i++) {
      line = line == null ? s.poc : line + a * (s.poc - line);
      out.push({ bar: i, price: line, intensity: maxPocVol > 0 ? (s.pocVol$ ?? 0) / maxPocVol : 0 });
    }
  }
  return out;
}

/** Glide line colour by POC intensity: yellow → orange → red. */
export const pocColor = (intensity: number): string => ramp([[0, '#ffd84a'], [0.6, '#ff8a00'], [1, '#ff3b30']], Math.max(0, Math.min(1, intensity)));

/** Duration as `1h 15m`, `45m`, `2d 3h`. */
export function fmtDuration(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}

/** Stats of a pointer-highlighted area: bars [i0, i1] × prices [lo, hi]. `share` = the area's vol$ ÷ the vol$ of the
 *  same bars over all prices (its % of the profile); `rows` = tick rows inside with volume. */
export function areaStats(bars: readonly FootprintBar[], grid: PriceGrid, i0: number, i1: number, lo: number, hi: number): { vol$: number; delta$: number; share: number; rows: number } {
  const rLo = grid.row(Math.min(lo, hi));
  const rHi = grid.row(Math.max(lo, hi));
  let vol$ = 0;
  let delta$ = 0;
  let total = 0;
  const rows = new Set<number>();
  for (let i = Math.max(0, Math.min(i0, i1)); i <= Math.min(bars.length - 1, Math.max(i0, i1)); i++) {
    const b = bars[i];
    if (!b) continue;
    for (const [r, lv] of b.levels) {
      const px = grid.price(r);
      const v = (lv.ask + lv.bid) * px;
      total += v;
      if (r < rLo || r > rHi || v <= 0) continue;
      vol$ += v;
      delta$ += (lv.ask - lv.bid) * px;
      rows.add(r);
    }
  }
  return { vol$, delta$, share: total > 0 ? vol$ / total : 0, rows: rows.size };
}
