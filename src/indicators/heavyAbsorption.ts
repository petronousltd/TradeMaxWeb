/**
 * Heavy Absorption: port of the user's Pine v6 script "Heavy Absorption Remake". Inside each chart bar, the small candles
 * ("slices") whose volume is at least mean + k × stdev of the slices of the previous `lookback` bars are added up per
 * side; the marker sits where the largest one closed. It marks one-sided volume and is not a buy or sell signal.
 * Pure and DOM-free.
 */
export interface HaBar {
  t: number;
  o: number;
  c: number;
  v: number;
}
export interface HaParams {
  lookback: number;
  devs: number;
  minVol: number;
}
export const HA_DEFAULTS: HaParams = { lookback: 100, devs: 2, minVol: 0 };
export interface HaMark {
  i: number;
  dir: 1 | -1;
  vol: number;
  price: number;
  /** √(volume ÷ the biggest cluster of the last `lookback` bars), 0–1: the marker's size. */
  size: number;
}

/** `sub` = the slices, oldest first. `alignPrice`: they come from another market, so its prices move to the chart's. */
export function runHeavyAbsorption(bars: readonly HaBar[], tfMs: number, sub: readonly HaBar[], p: HaParams, alignPrice = false): HaMark[] {
  const out: HaMark[] = [];
  const n = bars.length;
  const cnt = new Float64Array(n + 1), sum = new Float64Array(n + 1), sq = new Float64Array(n + 1);
  const top = new Float64Array(n);
  let k = 0;
  let lastClose = NaN;
  for (let i = 0; i < n; i++) {
    const end = bars[i].t + tfMs;
    while (k < sub.length && sub[k].t < bars[i].t) k++;
    const from = k;
    let s = 0, s2 = 0;
    for (; k < sub.length && sub[k].t < end; k++) {
      s += sub[k].v;
      s2 += sub[k].v ** 2;
    }
    [cnt[i + 1], sum[i + 1], sq[i + 1]] = [cnt[i] + k - from, sum[i] + s, sq[i] + s2];
    const j = i - p.lookback;
    const c = j >= 0 ? cnt[i] - cnt[j] : 0;
    if (!c || k === from) continue;
    const avg = (sum[i] - sum[j]) / c;
    const limit = avg + p.devs * Math.sqrt(Math.max((sq[i] - sq[j]) / c - avg * avg, 0));
    const side = { 1: { vol: 0, top: 0, price: NaN }, [-1]: { vol: 0, top: 0, price: NaN } };
    for (let q = from; q < k; q++) {
      const x = sub[q];
      const move = x.c !== x.o ? x.c - x.o : x.c - lastClose;
      lastClose = x.c;
      // A flat first slice has nothing to compare with (NaN): no side.
      if (x.v < limit || !(Math.abs(move) > 0)) continue;
      const a = side[move > 0 ? 1 : -1];
      a.vol += x.v;
      if (x.v > a.top) [a.top, a.price] = [x.v, x.c];
    }
    top[i] = Math.max(side[1].vol, side[-1].vol);
    if (!top[i]) continue;
    let peak = 0;
    for (let q = Math.max(0, i - p.lookback + 1); q <= i; q++) peak = Math.max(peak, top[q]);
    const shift = alignPrice ? bars[i].c - sub[k - 1].c : 0;
    for (const dir of [1, -1] as const) {
      const a = side[dir];
      if (a.vol > 0 && a.vol >= p.minVol) out.push({ i, dir, vol: a.vol, price: a.price + shift, size: Math.sqrt(a.vol / peak) });
    }
  }
  return out;
}
