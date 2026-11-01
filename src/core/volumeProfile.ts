import { FootprintBar, LevelVolume } from './types';

/** Volume-at-price histogram keyed by price row. */
export class VolumeProfile {
  readonly rows = new Map<number, LevelVolume>();
  total = 0;

  addBar(bar: FootprintBar): void {
    for (const [row, l] of bar.levels) this.addLevel(row, l.bid, l.ask);
  }

  addLevel(row: number, bid: number, ask: number): void {
    let lvl = this.rows.get(row);
    if (!lvl) {
      lvl = { bid: 0, ask: 0 };
      this.rows.set(row, lvl);
    }
    lvl.bid += bid;
    lvl.ask += ask;
    this.total += bid + ask;
  }

  static fromBars(bars: Iterable<FootprintBar>): VolumeProfile {
    const p = new VolumeProfile();
    for (const b of bars) p.addBar(b);
    return p;
  }

  /** Dense arrays from min to max row (gaps filled with 0) — the input most algorithms want. */
  dense(): { minRow: number; volumes: number[]; deltas: number[] } {
    if (this.rows.size === 0) return { minRow: 0, volumes: [], deltas: [] };
    let min = Infinity;
    let max = -Infinity;
    for (const r of this.rows.keys()) {
      if (r < min) min = r;
      if (r > max) max = r;
    }
    const n = max - min + 1;
    const volumes = new Array<number>(n).fill(0);
    const deltas = new Array<number>(n).fill(0);
    for (const [r, l] of this.rows) {
      volumes[r - min] = l.bid + l.ask;
      deltas[r - min] = l.ask - l.bid;
    }
    return { minRow: min, volumes, deltas };
  }

  /**
   * Dense arrays with at most `maxRows` bins: `k` consecutive rows per bin (k = 1 when the profile is small enough,
   * which makes this identical to `dense()`). Only rows that traded are visited, so a feed whose row size is tiny
   * against its price range (e.g. an MT5 index with a 0.001 tick over thousands of points) stays cheap.
   */
  binned(maxRows = MAX_DENSE_ROWS): { minRow: number; k: number; volumes: number[]; deltas: number[] } {
    if (this.rows.size === 0) return { minRow: 0, k: 1, volumes: [], deltas: [] };
    let min = Infinity;
    let max = -Infinity;
    for (const r of this.rows.keys()) {
      if (r < min) min = r;
      if (r > max) max = r;
    }
    const k = Math.max(1, Math.ceil((max - min + 1) / maxRows));
    const n = Math.floor((max - min) / k) + 1;
    const volumes = new Array<number>(n).fill(0);
    const deltas = new Array<number>(n).fill(0);
    for (const [r, l] of this.rows) {
      const i = Math.floor((r - min) / k);
      volumes[i] += l.bid + l.ask;
      deltas[i] += l.ask - l.bid;
    }
    return { minRow: min, k, volumes, deltas };
  }
}

/** Above this many rows, profile algorithms work on bins of several rows (see VolumeProfile.binned). */
export const MAX_DENSE_ROWS = 4000;

export interface ValueArea {
  poc: number;
  vah: number;
  val: number;
  /** Fraction of total volume actually enclosed (≥ requested pct unless the profile is tiny). */
  enclosed: number;
}

/**
 * CBOT value-area method: start at the POC, then repeatedly add the side (above or below)
 * whose next row has more volume, until `pct` of total volume is enclosed.
 */
export function valueArea(profile: VolumeProfile, pct = 0.7): ValueArea | undefined {
  const { minRow, k, volumes } = profile.binned();
  if (volumes.length === 0 || profile.total <= 0) return undefined;

  let poc = 0;
  for (let i = 1; i < volumes.length; i++) if (volumes[i] > volumes[poc]) poc = i;

  const target = profile.total * pct;
  let lo = poc;
  let hi = poc;
  let acc = volumes[poc];
  while (acc < target && (lo > 0 || hi < volumes.length - 1)) {
    const up = hi < volumes.length - 1 ? volumes[hi + 1] : -1;
    const down = lo > 0 ? volumes[lo - 1] : -1;
    if (up >= down) acc += volumes[++hi];
    else acc += volumes[--lo];
  }
  // Bins back to rows: POC = middle row of its bin, VAH = top row, VAL = bottom row (k = 1 → the row itself).
  const mid = Math.floor((k - 1) / 2);
  return { poc: minRow + poc * k + mid, vah: minRow + hi * k + k - 1, val: minRow + lo * k, enclosed: acc / profile.total };
}

export type NodeKind = 'HVN' | 'LVN';

export interface VolumeNode {
  kind: NodeKind;
  /** Peak (HVN) or trough (LVN) row. */
  row: number;
  /** Zone bounds in rows (inclusive). */
  from: number;
  to: number;
  /** Smoothed volume at the extreme. */
  volume: number;
  /** HVN: peak height relative to the profile max (0..1). LVN: depth relative to surrounding HVNs (0..1). */
  strength: number;
}

export interface NodeOptions {
  /** Half-width of the smoothing window, in rows. */
  smoothing?: number;
  /** HVN must reach this fraction of the profile's max smoothed volume. */
  minHvnRatio?: number;
  /** HVN prominence over the deepest trough on either side, as a fraction of the peak. */
  minProminence?: number;
  /** LVN trough must be ≤ this fraction of the smaller neighbouring HVN. */
  maxLvnRatio?: number;
  /** Zone edge: rows whose smoothed volume stays ≥ this fraction of the node's extreme (HVN). */
  zoneRatio?: number;
}

/**
 * HVN / LVN detection.
 *  1. Smooth the histogram with a centred moving average (removes single-row noise).
 *  2. HVN = local maximum with enough height and prominence.
 *  3. LVN = the minimum between two consecutive HVNs if it is deep enough.
 * HVNs are acceptance areas (support/resistance, magnets); LVNs are rejection/fast-move areas.
 */
export function volumeNodes(profile: VolumeProfile, opts: NodeOptions = {}): VolumeNode[] {
  const { smoothing = 2, minHvnRatio = 0.25, minProminence = 0.2, maxLvnRatio = 0.5, zoneRatio = 0.7 } = opts;
  const { minRow, k, volumes } = profile.binned();
  const n = volumes.length;
  if (n < 3) return [];

  // Smoothing is given in rows; on a binned profile it becomes bins.
  const s = smooth(volumes, smoothing > 0 ? Math.max(1, Math.round(smoothing / k)) : 0);
  let maxS = 0;
  for (const v of s) if (v > maxS) maxS = v; // no Math.max(...s): it overflows the stack on long arrays
  if (maxS <= 0) return [];
  // Bin index → rows (k = 1 → the row itself).
  const mid = Math.floor((k - 1) / 2);
  const rowAt = (i: number) => minRow + i * k + mid;
  const lowRow = (i: number) => minRow + i * k;
  const highRow = (i: number) => minRow + i * k + k - 1;

  // Candidate peaks (plateaus resolved to their first row).
  const peaks: number[] = [];
  for (let i = 0; i < n; i++) {
    const left = i > 0 ? s[i - 1] : -Infinity;
    const right = i < n - 1 ? s[i + 1] : -Infinity;
    if (s[i] > left && s[i] >= right && s[i] >= maxS * minHvnRatio) peaks.push(i);
  }

  // Prominence filter: the peak must stand out from the lowest point between it and any higher peak.
  const hvn = peaks.filter((p) => prominence(s, p) >= s[p] * minProminence);

  const nodes: VolumeNode[] = hvn.map((p) => {
    let from = p;
    let to = p;
    while (from > 0 && s[from - 1] >= s[p] * zoneRatio) from--;
    while (to < n - 1 && s[to + 1] >= s[p] * zoneRatio) to++;
    return { kind: 'HVN', row: rowAt(p), from: lowRow(from), to: highRow(to), volume: s[p], strength: s[p] / maxS };
  });

  for (let k = 0; k + 1 < hvn.length; k++) {
    const a = hvn[k];
    const b = hvn[k + 1];
    let t = a;
    for (let i = a; i <= b; i++) if (s[i] < s[t]) t = i;
    const ref = Math.min(s[a], s[b]);
    if (ref > 0 && s[t] <= ref * maxLvnRatio) {
      let from = t;
      let to = t;
      const edge = s[t] + (ref - s[t]) * 0.3;
      while (from > a && s[from - 1] <= edge) from--;
      while (to < b && s[to + 1] <= edge) to++;
      nodes.push({ kind: 'LVN', row: rowAt(t), from: lowRow(from), to: highRow(to), volume: s[t], strength: 1 - s[t] / ref });
    }
  }

  return nodes.sort((x, y) => x.row - y.row);
}

export function smooth(v: number[], half: number): number[] {
  if (half <= 0) return v.slice();
  const out = new Array<number>(v.length);
  let sum = 0;
  let count = 0;
  // Sliding window [i-half, i+half].
  for (let i = 0; i < Math.min(half, v.length); i++) {
    sum += v[i];
    count++;
  }
  for (let i = 0; i < v.length; i++) {
    const add = i + half;
    if (add < v.length) {
      sum += v[add];
      count++;
    }
    const drop = i - half - 1;
    if (drop >= 0) {
      sum -= v[drop];
      count--;
    }
    out[i] = sum / count;
  }
  return out;
}

function prominence(s: number[], p: number): number {
  let leftMin = s[p];
  for (let i = p - 1; i >= 0 && s[i] <= s[p]; i--) leftMin = Math.min(leftMin, s[i]);
  let rightMin = s[p];
  for (let i = p + 1; i < s.length && s[i] <= s[p]; i++) rightMin = Math.min(rightMin, s[i]);
  // Topographic prominence: height above the higher of the two key saddles.
  return s[p] - Math.max(leftMin, rightMin);
}

/** Nearest HVN/LVN to a row, optionally filtered by kind. */
export function nearestNode(nodes: VolumeNode[], row: number, kind?: NodeKind): VolumeNode | undefined {
  let best: VolumeNode | undefined;
  for (const n of nodes) {
    if (kind && n.kind !== kind) continue;
    if (!best || Math.abs(n.row - row) < Math.abs(best.row - row)) best = n;
  }
  return best;
}
