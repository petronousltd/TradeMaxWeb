/**
 * XRay — pressure zones (pure; drawn by src/ui/xrayMount.ts as glowing horizontal lines under the bars).
 *
 * Over the last `lookback` bars, the per-price footprint rows (same as Print Pro) are bucketed into bins of `binTicks`
 * ticks (0 = auto: ATR(14) / 8, the default — a fixed tick count is far too fine on BTC-like tick sizes). Per bin:
 * vol$ = Σ (bid + ask) × price, delta$ = Σ (ask − bid) × price. Bins with vol$ at or above the `filter` percentile
 * (nearest rank) are kept; runs of adjacent kept bins split at their volume peaks (one zone per peak, grown over
 * neighbours ≥ half its volume) and each zone is priced at its volume-weighted average.
 * delta$ / vol$ ≤ −0.1 → sell zone, ≥ +0.1 → buy zone, else balanced. The zone anchors at the bar where its volume peaked
 * and extends right until a close goes through it — beyond its far edge by more than `breakTicks` (0 = auto: one bin), from the side price
 * was on after leaving the zone (closes inside the zone never break it). The `maxZones` densest distinct levels are kept
 * (by peak bin; a zone within half an ATR of a stronger one is skipped).
 * Candle-history bars (`approx`) count, but each zone reports the share of its volume they supplied (`estimated`).
 */
import type { FootprintBar, PriceGrid } from '../core/types';

export interface XRayParams {
  /** Percentile (0.50–0.99) of bin vol$ a bin must reach. */
  filter: number;
  lookback: number;
  /** Bin size in ticks; 0 = auto (ATR(14) / 8), so the same setting fits every asset. */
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
  binTicks: 0,
  maxZones: 6,
  fadeBars: 40,
  breakTicks: 0,
  showBroken: true,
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
  /** vol$ of the zone's densest bin: zones are ranked by it (where volume concentrated, not how wide the zone is). */
  peak$: number;
  /** 0…1 between the filter cut and the strongest bin of the window (drives line thickness). */
  strength: number;
  /** Share of the zone's vol$ from candle-history bars (volume spread over the candle, side guessed): 0 = all real trades. */
  estimated: number;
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

/**
 * Bar index where a close first goes through the zone [lo, hi] — beyond its far edge by more than `ticks` — opposite to
 * the side price left the zone to, or undefined. Closes inside the zone (± `ticks`) neither set the side nor break it.
 */
export function breakIndex(bars: readonly FootprintBar[], from: number, end: number, lo: number, hi: number, ticks: number, rowSize: number): number | undefined {
  const tol = ticks * rowSize + 1e-9;
  let ref = 0;
  for (let i = from; i <= end; i++) {
    const b = bars[i];
    if (!b) continue;
    const s = b.close > hi + tol ? 1 : b.close < lo - tol ? -1 : 0;
    if (!s) continue;
    if (!ref) ref = s;
    else if (s !== ref) return i;
  }
  return undefined;
}

/** Zones for the window of `lookback` bars ending at `end` (active before broken, strongest first). */
export function xrayZones(bars: readonly FootprintBar[], grid: PriceGrid, end: number, p: XRayParams): XRayZone[] {
  const from = Math.max(0, end - p.lookback + 1);
  const ticks = p.binTicks > 0 ? Math.round(p.binTicks) : Math.max(1, Math.round(atr(bars, end) / 8 / grid.rowSize));
  // Break distance: the setting, or (0 = auto) one bin — scales with the asset like the bins do.
  const brk = p.breakTicks > 0 ? p.breakTicks : ticks;
  type Bin = { vol$: number; del$: number; pu: number; u: number; est$: number; perBar: Map<number, number> };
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
      if (!bin) bins.set(k, (bin = { vol$: 0, del$: 0, pu: 0, u: 0, est$: 0, perBar: new Map() }));
      bin.vol$ += u * px;
      if (b.approx) bin.est$ += u * px;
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
  // Runs of adjacent kept bins are split at their volume peaks: one zone per peak, grown over neighbours that keep
  // falling away from it and stay ≥ half its volume. A ranging market's wide high-volume band becomes several precise
  // levels instead of one blurred zone.
  const segs: Array<[number, number]> = [];
  for (let a = 0; a < keys.length; ) {
    let b = a;
    while (b + 1 < keys.length && keys[b + 1] === keys[b] + 1) b++;
    const v = keys.slice(a, b + 1).map((k) => bins.get(k)!.vol$);
    const claimed = v.map(() => false);
    for (const pk of v.map((_, i) => i).sort((x, y) => v[y] - v[x])) {
      if (claimed[pk]) continue;
      let l = pk;
      let r = pk;
      while (l > 0 && !claimed[l - 1] && v[l - 1] <= v[l] && v[l - 1] >= v[pk] / 2) l--;
      while (r < v.length - 1 && !claimed[r + 1] && v[r + 1] <= v[r] && v[r + 1] >= v[pk] / 2) r++;
      for (let q = l; q <= r; q++) claimed[q] = true;
      segs.push([a + l, a + r]);
    }
    a = b + 1;
  }
  const zones: XRayZone[] = [];
  for (const [j, e] of segs) {
    let vol$ = 0;
    let del$ = 0;
    let pu = 0;
    let u = 0;
    let peakBin = 0;
    let est$ = 0;
    const perBar = new Map<number, number>();
    for (let q = j; q <= e; q++) {
      const b = bins.get(keys[q])!;
      vol$ += b.vol$;
      del$ += b.del$;
      pu += b.pu;
      u += b.u;
      peakBin = Math.max(peakBin, b.vol$);
      est$ += b.est$;
      for (const [i, v] of b.perBar) perBar.set(i, (perBar.get(i) ?? 0) + v);
    }
    // Peak bar; ties go to the later bar so the bright end sits nearest the action.
    let anchor = from;
    let best = -1;
    for (const [i, v] of perBar) if (v > best || (v === best && i > anchor)) (best = v), (anchor = i);
    const price = pu / u;
    const ratio = vol$ > 0 ? del$ / vol$ : 0;
    const lo = grid.price(keys[j] * ticks) - grid.rowSize / 2;
    const hi = grid.price((keys[e] + 1) * ticks - 1) + grid.rowSize / 2;
    zones.push({
      price,
      lo,
      hi,
      bins: e - j + 1,
      vol$,
      delta$: del$,
      ratio,
      side: sideOf(ratio),
      peak$: peakBin,
      strength: top > cut ? Math.min(1, Math.max(0, (peakBin - cut) / (top - cut))) : 1,
      estimated: vol$ > 0 ? est$ / vol$ : 0,
      anchor,
      brokenAt: breakIndex(bars, anchor, end, lo, hi, brk, grid.rowSize),
    });
  }
  // Active zones first, then broken ones (drawn dimmed); densest first within each. A zone closer than half an ATR (and
  // at least 2 bins) to one already taken is a shoulder of the same level: skip it, so the slots go to distinct levels.
  const gap = Math.max(2 * ticks * grid.rowSize, atr(bars, end) / 2);
  const ranked = zones
    .filter((z) => p.showBroken || z.brokenAt === undefined)
    .sort((a, b) => Number(a.brokenAt !== undefined) - Number(b.brokenAt !== undefined) || b.peak$ - a.peak$ || b.vol$ - a.vol$);
  const out: XRayZone[] = [];
  const max = Math.max(1, Math.round(p.maxZones));
  for (const z of ranked) {
    if (out.length >= max) break;
    if (out.some((o) => Math.abs(o.price - z.price) < gap - 1e-9)) continue;
    out.push(z);
  }
  return out;
}
