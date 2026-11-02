/**
 * XRay — pressure zones (pure; drawn by src/ui/xrayMount.ts as glowing horizontal lines under the bars).
 *
 * Over the last `lookback` bars, the per-price footprint rows (same as Print Pro) are bucketed into bins of `binTicks`
 * ticks (0 = auto: ATR(14) / 8). Per bin: vol$ = Σ (bid + ask) × price, delta$ = Σ (ask − bid) × price. Bins with vol$ at
 * or above the `filter` percentile (nearest rank) are kept; adjacent kept bins merge into one zone priced at their
 * volume-weighted average. delta$ / vol$ ≤ −0.1 → sell zone, ≥ +0.1 → buy zone, else balanced. The zone anchors at the
 * bar where its volume peaked and extends right until a close goes through it by more than `breakTicks` (from the side
 * price was on after leaving the zone). Strongest `maxZones` are kept.
 */
import type { FootprintBar, PriceGrid } from '../core/types';

export interface XRayParams {
  /** Percentile (0.50–0.99) of bin vol$ a bin must reach. */
  filter: number;
  lookback: number;
  /** Bin size in ticks; 0 = auto (ATR(14) / 8). */
  binTicks: number;
  maxZones: number;
  fadeBars: number;
  breakTicks: number;
  showBroken: boolean;
  colorBySide: boolean;
  alertTouch: boolean;
}

export const DEFAULT_XRAY: XRayParams = {
  filter: 0.8,
  lookback: 200,
  binTicks: 10,
  maxZones: 6,
  fadeBars: 40,
  breakTicks: 10,
  showBroken: false,
  colorBySide: true,
  alertTouch: false,
};

export type XRaySide = 'buy' | 'sell' | 'balanced';

export interface XRayZone {
  /** Volume-weighted price of the merged bins. */
  price: number;
  lo: number;
  hi: number;
  bins: number;
  vol$: number;
  delta$: number;
  ratio: number;
  side: XRaySide;
  /** 0…1 between the filter cut and the strongest bin of the window (drives line thickness). */
  strength: number;
  /** Bar index (into the input bars) where the zone's volume peaked. */
  anchor: number;
  /** Bar index of the close that broke it. */
  brokenAt?: number;
}

/** Nearest-rank percentile of `values` (q in 0…1). */
export function percentile(values: readonly number[], q: number): number {
  if (!values.length) return NaN;
  const s = [...values].sort((a, b) => a - b);
  const k = Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1));
  return s[k];
}

export const sideOf = (ratio: number): XRaySide => (ratio <= -0.1 ? 'sell' : ratio >= 0.1 ? 'buy' : 'balanced');

/** Average true range over the last `n` bars up to `end`. */
export function atr(bars: readonly FootprintBar[], end: number, n = 14): number {
  let sum = 0;
  let cnt = 0;
  for (let i = Math.max(0, end - n + 1); i <= end; i++) {
    const b = bars[i];
    if (!b) continue;
    const pc = bars[i - 1]?.close ?? b.close;
    sum += Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc));
    cnt++;
  }
  return cnt ? sum / cnt : 0;
}

/** Bar index where a close first goes through `price` by more than `ticks` (opposite to the side price left to), or undefined. */
export function breakIndex(bars: readonly FootprintBar[], from: number, end: number, price: number, ticks: number, rowSize: number): number | undefined {
  const tol = ticks * rowSize + 1e-9;
  let ref = 0;
  for (let i = from; i <= end; i++) {
    const b = bars[i];
    if (!b) continue;
    const d = b.close - price;
    if (Math.abs(d) <= tol) continue;
    const s = Math.sign(d);
    if (!ref) ref = s;
    else if (s !== ref) return i;
  }
  return undefined;
}

/** Zones for the window of `lookback` bars ending at `end` (strongest first). */
export function xrayZones(bars: readonly FootprintBar[], grid: PriceGrid, end: number, p: XRayParams): XRayZone[] {
  const from = Math.max(0, end - p.lookback + 1);
  const ticks = p.binTicks > 0 ? Math.round(p.binTicks) : Math.max(1, Math.round(atr(bars, end) / 8 / grid.rowSize));
  type Bin = { vol$: number; del$: number; pu: number; u: number; perBar: Map<number, number> };
  const bins = new Map<number, Bin>();
  for (let i = from; i <= end; i++) {
    const b = bars[i];
    if (!b) continue;
    for (const [r, lv] of b.levels) {
      const u = lv.ask + lv.bid;
      if (u <= 0) continue;
      const k = Math.floor(r / ticks);
      const px = grid.price(r);
      let bin = bins.get(k);
      if (!bin) bins.set(k, (bin = { vol$: 0, del$: 0, pu: 0, u: 0, perBar: new Map() }));
      bin.vol$ += u * px;
      bin.del$ += (lv.ask - lv.bid) * px;
      bin.pu += px * u;
      bin.u += u;
      bin.perBar.set(i, (bin.perBar.get(i) ?? 0) + u * px);
    }
  }
  if (!bins.size) return [];
  const vols = [...bins.values()].map((b) => b.vol$);
  const cut = percentile(vols, Math.min(0.999, Math.max(0, p.filter)));
  const top = Math.max(...vols);
  const keys = [...bins.keys()].filter((k) => bins.get(k)!.vol$ >= cut).sort((a, b) => a - b);
  const zones: XRayZone[] = [];
  for (let j = 0; j < keys.length; ) {
    let e = j;
    while (e + 1 < keys.length && keys[e + 1] === keys[e] + 1) e++;
    let vol$ = 0;
    let del$ = 0;
    let pu = 0;
    let u = 0;
    let peakBin = 0;
    const perBar = new Map<number, number>();
    for (let q = j; q <= e; q++) {
      const b = bins.get(keys[q])!;
      vol$ += b.vol$;
      del$ += b.del$;
      pu += b.pu;
      u += b.u;
      peakBin = Math.max(peakBin, b.vol$);
      for (const [i, v] of b.perBar) perBar.set(i, (perBar.get(i) ?? 0) + v);
    }
    // Peak bar; ties go to the later bar so the bright end sits nearest the action.
    let anchor = from;
    let best = -1;
    for (const [i, v] of perBar) if (v > best || (v === best && i > anchor)) (best = v), (anchor = i);
    const price = pu / u;
    const ratio = vol$ > 0 ? del$ / vol$ : 0;
    zones.push({
      price,
      lo: grid.price(keys[j] * ticks) - grid.rowSize / 2,
      hi: grid.price((keys[e] + 1) * ticks - 1) + grid.rowSize / 2,
      bins: e - j + 1,
      vol$,
      delta$: del$,
      ratio,
      side: sideOf(ratio),
      strength: top > cut ? Math.min(1, Math.max(0, (peakBin - cut) / (top - cut))) : 1,
      anchor,
      brokenAt: breakIndex(bars, anchor, end, price, p.breakTicks, grid.rowSize),
    });
    j = e + 1;
  }
  return zones
    .filter((z) => p.showBroken || z.brokenAt === undefined)
    .sort((a, b) => b.vol$ - a.vol$)
    .slice(0, Math.max(1, Math.round(p.maxZones)));
}
