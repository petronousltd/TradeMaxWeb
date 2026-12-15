/**
 * Coin → Key levels + entry timing: pure, synchronous helpers on GeckoTerminal OHLCV candles (src/coin/parsers.ts
 * Candle) plus optional recent swaps (src/coin/memeFlow.ts MemeTrade). No DOM, no I/O. Drawn by
 * src/ui/coinChartMount.ts; exported for the Coin pipeline.
 *
 * HONEST FRAMING: an AMM pool has no order book, so "buyers waiting" / "sell wall" zones are ESTIMATES from history
 * (where volume traded, who bought there, where price turned), not resting orders. Not financial advice.
 *
 * Model
 *  1. volumeProfile: volume-by-price on an adaptive log-price grid (bin ≈ half a typical bar range): POC, 70% value
 *     area (VAH / VAL), HVNs (shelves) and LVNs (thin zones price moves through fast). Each bar's volume is spread over
 *     the bins its range covers; buy share = close location in the bar ((c − l) / (h − l)), or real swap buy volume.
 *  2. Age-decayed buy volume per bin: above price = buyers trapped underwater (likely sellers at break-even → supply);
 *     below price = buyers who defended (demand).
 *  3. Swing structure: fractal pivots (n bars each side), per-zone touches, holds / rejections, last-touch age.
 *  4. Swap flow: per-bin net buy (demand) / net sell (supply) USD from recent swaps.
 *  5. keyLevels: per-bin weighted score → peaks → zones {price, lo, hi, kind, strength 0–100, components, touches}.
 *     BUYER-DEMAND zones are primary ("Buyers waiting NN"); supply zones are secondary (targets / reward:risk).
 *     Buyer zones carry an ACCUMULATION read: buying on each revisit rising (accumulating) or falling (exhausting),
 *     repeat buyers (wallets that bought in the zone more than once), and absorption (sells soaked up without a break).
 *  6. walkForward: levels at bar i use bars < i only; reaction within k bars (bounce / rejection by an ATR multiple)
 *     vs random same-width zones at similar distances. Reports hit rate, baseline and N.
 *  7. fairValue: blend of the range-anchored VWAP and POC; premium / discount from the position in the swing range.
 *  8. entrySignal: buy / wait / avoid with entry zone, stop, invalidation, nearest buyer zone / supply, R:R, reasons.
 */
import { rsiSeries } from './coinChart';
import type { Candle } from './parsers';

export interface TradeLike {
  ts: number;
  priceUsd: number;
  usd: number;
  kind: 'buy' | 'sell';
  /** Signer (tx_from_address) when known: repeat-buyer counting. */
  wallet?: string;
}

// ── Small helpers ──────────────────────────────────────────────────────────────

const clamp = (x: number, a: number, b: number) => Math.max(a, Math.min(b, x));
const fin = (x: number) => Number.isFinite(x);
const okCandle = (c: Candle) => c.h > 0 && c.l > 0 && c.h >= c.l && fin(c.v);

/** Mean true range of the last `n` bars (0 when there are no bars). */
export function atr(candles: readonly Candle[], n = 14): number {
  const m = candles.length;
  if (!m) return 0;
  let s = 0;
  let k = 0;
  for (let i = Math.max(0, m - n); i < m; i++) {
    const c = candles[i];
    const pc = i > 0 ? candles[i - 1].c : c.o;
    s += Math.max(c.h - c.l, Math.abs(c.h - pc), Math.abs(c.l - pc));
    k++;
  }
  return k ? s / k : 0;
}

/** Buy share of a bar's volume (close location value), 0.5 for a doji with no range. */
export const buyShare = (c: Candle) => (c.h > c.l ? clamp((c.c - c.l) / (c.h - c.l), 0, 1) : c.c > c.o ? 0.6 : c.c < c.o ? 0.4 : 0.5);

// ── 1. Volume profile ──────────────────────────────────────────────────────────

export interface ProfileBin {
  lo: number;
  hi: number;
  mid: number;
  vol: number;
  buy: number;
  sell: number;
}

export interface VolumeProfile {
  bins: ProfileBin[];
  poc: number;
  pocIdx: number;
  vah: number;
  val: number;
  /** Bin indices of high-volume nodes (local maxima ≥ 1.25 × mean). */
  hvn: number[];
  /** Bin indices of low-volume nodes (local minima ≤ 0.5 × mean). */
  lvn: number[];
  total: number;
  log: boolean;
}

export interface ProfileOpts {
  /** Fixed bin count (default: adaptive, ≈ half the median bar range per bin, 16…90). */
  bins?: number;
  /** Log-price bins (default true: meme coins move in multiples). */
  log?: boolean;
  /** Value-area share (default 0.7). */
  valueArea?: number;
}

interface Grid {
  f0: number;
  step: number;
  count: number;
  log: boolean;
}
const fwd = (g: Pick<Grid, 'log'>, p: number) => (g.log ? Math.log(p) : p);
const inv = (g: Pick<Grid, 'log'>, f: number) => (g.log ? Math.exp(f) : f);
const binOf = (g: Grid, p: number) => clamp(Math.floor((fwd(g, p) - g.f0) / g.step), 0, g.count - 1);

function makeGrid(candles: readonly Candle[], o: ProfileOpts): Grid {
  const log = o.log !== false;
  const g0 = { log };
  let a = Infinity;
  let b = -Infinity;
  const ranges: number[] = [];
  for (const c of candles) {
    if (!okCandle(c)) continue;
    const l = fwd(g0, c.l);
    const h = fwd(g0, c.h);
    a = Math.min(a, l);
    b = Math.max(b, h);
    ranges.push(h - l);
  }
  if (!fin(a) || !fin(b)) return { f0: 0, step: 1, count: 1, log };
  const span = b - a;
  if (!(span > 0)) return { f0: a - 0.5, step: 1, count: 1, log };
  ranges.sort((x, y) => x - y);
  const med = ranges[Math.floor(ranges.length / 2)] || span / 40;
  const count = o.bins ? Math.max(1, Math.round(o.bins)) : clamp(Math.round(span / Math.max(med * 0.5, span / 90)), 16, 90);
  return { f0: a, step: span / count, count, log };
}

/** Spreads each bar's volume over the bins its range covers; `w(i)` weights bar i (age decay); buy share per bar. */
function accumulate(candles: readonly Candle[], g: Grid, w: (i: number) => number, share: (i: number) => number): { vol: Float64Array; buy: Float64Array; sell: Float64Array } {
  const vol = new Float64Array(g.count);
  const buy = new Float64Array(g.count);
  const sell = new Float64Array(g.count);
  candles.forEach((c, i) => {
    if (!okCandle(c) || !(c.v > 0)) return;
    const v = c.v * w(i);
    const bs = share(i);
    const l = fwd(g, c.l);
    const h = fwd(g, c.h);
    const b0 = binOf(g, c.l);
    const b1 = binOf(g, c.h);
    if (b0 === b1 || !(h > l)) {
      vol[b0] += v;
      buy[b0] += v * bs;
      sell[b0] += v * (1 - bs);
      return;
    }
    for (let b = b0; b <= b1; b++) {
      const lo = g.f0 + b * g.step;
      const ov = Math.max(0, Math.min(h, lo + g.step) - Math.max(l, lo)) / (h - l);
      vol[b] += v * ov;
      buy[b] += v * ov * bs;
      sell[b] += v * ov * (1 - bs);
    }
  });
  return { vol, buy, sell };
}

const smooth3 = (a: ArrayLike<number>) => Array.from({ length: a.length }, (_, i) => (a[Math.max(0, i - 1)] + 2 * a[i] + a[Math.min(a.length - 1, i + 1)]) / 4);

function profileFrom(g: Grid, acc: { vol: Float64Array; buy: Float64Array; sell: Float64Array }, va: number): VolumeProfile {
  const bins: ProfileBin[] = [];
  let total = 0;
  for (let b = 0; b < g.count; b++) {
    const lo = inv(g, g.f0 + b * g.step);
    const hi = inv(g, g.f0 + (b + 1) * g.step);
    bins.push({ lo, hi, mid: inv(g, g.f0 + (b + 0.5) * g.step), vol: acc.vol[b], buy: acc.buy[b], sell: acc.sell[b] });
    total += acc.vol[b];
  }
  let pocIdx = 0;
  for (let b = 1; b < bins.length; b++) if (bins[b].vol > bins[pocIdx].vol) pocIdx = b;
  // Value area: grow from the POC toward the heavier neighbour until `va` of the volume is inside.
  let lo = pocIdx;
  let hi = pocIdx;
  let inside = bins[pocIdx]?.vol ?? 0;
  while (inside < va * total && (lo > 0 || hi < bins.length - 1)) {
    const dn = lo > 0 ? bins[lo - 1].vol : -1;
    const up = hi < bins.length - 1 ? bins[hi + 1].vol : -1;
    if (up >= dn) inside += bins[++hi].vol;
    else inside += bins[--lo].vol;
  }
  const sm = smooth3(acc.vol);
  const mean = total / Math.max(1, bins.length);
  const hvn: number[] = [];
  const lvn: number[] = [];
  for (let b = 1; b < sm.length - 1; b++) {
    if (sm[b] >= sm[b - 1] && sm[b] >= sm[b + 1] && sm[b] >= 1.25 * mean) hvn.push(b);
    if (sm[b] <= sm[b - 1] && sm[b] <= sm[b + 1] && sm[b] <= 0.5 * mean) lvn.push(b);
  }
  return { bins, poc: bins[pocIdx]?.mid ?? NaN, pocIdx, vah: bins[hi]?.hi ?? NaN, val: bins[lo]?.lo ?? NaN, hvn, lvn, total, log: g.log };
}

/** Volume-by-price histogram with POC, value area (VAH / VAL), HVNs and LVNs. */
export function volumeProfile(candles: readonly Candle[], opts: ProfileOpts = {}): VolumeProfile {
  const g = makeGrid(candles, opts);
  return profileFrom(
    g,
    accumulate(candles, g, () => 1, (i) => buyShare(candles[i])),
    opts.valueArea ?? 0.7,
  );
}

// ── 3. Swing structure ─────────────────────────────────────────────────────────

export interface Pivot {
  i: number;
  price: number;
  type: 'high' | 'low';
}

/** Fractal pivots: bar i's high (low) beats the n bars before it and is not exceeded by the n after (ties → first). */
export function pivots(candles: readonly Candle[], n = 3): Pivot[] {
  const out: Pivot[] = [];
  for (let i = n; i < candles.length - n; i++) {
    let isH = true;
    let isL = true;
    for (let k = i - n; k <= i + n && (isH || isL); k++) {
      if (k === i) continue;
      if (k < i ? candles[k].h >= candles[i].h : candles[k].h > candles[i].h) isH = false;
      if (k < i ? candles[k].l <= candles[i].l : candles[k].l < candles[i].l) isL = false;
    }
    if (isH) out.push({ i, price: candles[i].h, type: 'high' });
    if (isL) out.push({ i, price: candles[i].l, type: 'low' });
  }
  return out;
}

export interface SwingZone {
  lo: number;
  hi: number;
  price: number;
  pivots: Pivot[];
  touches: number;
  /** Bars that wicked in from above and closed back above (buyers held). */
  holds: number;
  /** Bars that wicked in from below and closed back below (sellers rejected). */
  rejections: number;
  lastTouchAge: number;
}

/** Pivots clustered into zones (merge within `mergeAtr` × ATR), with touches, holds / rejections and last-touch age. */
export function swingZones(candles: readonly Candle[], o: { fractal?: number; mergeAtr?: number } = {}): SwingZone[] {
  const a = atr(candles) || 0;
  const piv = pivots(candles, o.fractal ?? 3).sort((x, y) => x.price - y.price);
  const merge = (o.mergeAtr ?? 0.6) * a;
  const groups: Pivot[][] = [];
  for (const p of piv) {
    const g = groups[groups.length - 1];
    if (g && p.price - g[g.length - 1].price <= merge) g.push(p);
    else groups.push([p]);
  }
  return groups.map((g) => {
    let lo = g[0].price;
    let hi = g[g.length - 1].price;
    if (hi - lo < 0.5 * a) {
      const m = (lo + hi) / 2;
      lo = m - 0.25 * a;
      hi = m + 0.25 * a;
    }
    const st = zoneStats(candles, lo, hi);
    return { lo, hi, price: g.reduce((s, p) => s + p.price, 0) / g.length, pivots: g, touches: st.touches, holds: st.holds, rejections: st.rejections, lastTouchAge: st.lastTouchAge };
  });
}

interface Visit {
  from: number;
  to: number;
  buy: number;
  sell: number;
}

function zoneStats(candles: readonly Candle[], lo: number, hi: number): { touches: number; holds: number; rejections: number; lastTouchAge: number; visits: Visit[] } {
  let touches = 0;
  let holds = 0;
  let rejections = 0;
  let last = -1;
  let inPrev = false;
  const visits: Visit[] = [];
  candles.forEach((c, i) => {
    const inside = c.l <= hi && c.h >= lo;
    if (inside) {
      last = i;
      const share = buyShare(c);
      if (!inPrev) {
        touches++;
        visits.push({ from: i, to: i, buy: 0, sell: 0 });
      }
      const v = visits[visits.length - 1];
      v.to = i;
      v.buy += c.v * share;
      v.sell += c.v * (1 - share);
      if (c.l <= hi && c.c > hi) holds++;
      if (c.h >= lo && c.c < lo) rejections++;
    }
    inPrev = inside;
  });
  return { touches, holds, rejections, lastTouchAge: last < 0 ? Infinity : candles.length - 1 - last, visits };
}

// ── 2/4/5. Key levels ──────────────────────────────────────────────────────────

export type LevelKind = 'supply' | 'demand';
export type ComponentName = 'volumeNode' | 'trappedBuyers' | 'defendedBuys' | 'pivots' | 'swapFlow' | 'recency' | 'accumulation';
export interface LevelComponent {
  name: ComponentName;
  /** Normalised 0…1 (accumulation: −1…1). */
  value: number;
  weight: number;
}

export type AccState = 'accumulating' | 'exhausting' | 'neutral' | 'new';
export interface Accumulation {
  state: AccState;
  /** −1 (buying fades on each revisit) … +1 (buying rises on each revisit). */
  score: number;
  revisits: number;
  /** Buy volume per revisit, oldest first. */
  visitBuys: number[];
  /** Net-buy share per revisit ((buy − sell) / total), oldest first. */
  visitNet: number[];
  /** Wallets that bought inside the zone more than once (swaps with wallets only). */
  repeatBuyers: number;
  /** Share of the zone's swap buy USD from those repeat buyers (0…1). */
  repeatShare: number;
  /** 0…1: heavy selling into the zone without a breakdown (sells absorbed by waiting bids). */
  absorption: number;
  text: string;
}

export interface KeyLevel {
  price: number;
  lo: number;
  hi: number;
  kind: LevelKind;
  strength: number;
  components: LevelComponent[];
  touches: number;
  /** Demand: wicks in that closed back above (held). Supply: wicks in that closed back below (rejected). */
  rejections: number;
  lastTouchAge: number;
  /** Buyer-demand zones only. */
  acc?: Accumulation;
  label: string;
}

export interface KeyLevelOpts {
  /** Current price (default: last close). */
  price?: number;
  /** Half-life of the age decay, in bars (default max(24, n / 4)). */
  halfLife?: number;
  fractal?: number;
  maxDemand?: number;
  maxSupply?: number;
  /** Zones below this strength are dropped (default 20). */
  minStrength?: number;
  profile?: ProfileOpts;
}

const W = { volumeNode: 0.3, flow: 0.25, pivots: 0.3, swapFlow: 0.15 };

function accumulation(candles: readonly Candle[], lo: number, hi: number, a: number, visits: Visit[], trades: readonly TradeLike[] | undefined): Accumulation {
  const visitBuys = visits.map((v) => v.buy);
  const visitNet = visits.map((v) => (v.buy + v.sell > 0 ? (v.buy - v.sell) / (v.buy + v.sell) : 0));
  // Trend of buying across revisits: average of (normalised buy change) and (net-share change), consecutive pairs.
  let trend = 0;
  let pairs = 0;
  for (let k = 1; k < visits.length; k++) {
    const b0 = visitBuys[k - 1];
    const b1 = visitBuys[k];
    const db = b0 + b1 > 0 ? (b1 - b0) / (b0 + b1) : 0;
    const dn = (visitNet[k] - visitNet[k - 1]) / 2;
    trend += 0.5 * db + 0.5 * dn;
    pairs++;
  }
  const score = pairs ? clamp((trend / pairs) * 2, -1, 1) : 0;
  // Absorption: selling into the zone heavier than its buying, while closes stayed above lo − 0.5 ATR.
  let absorption = 0;
  const sellIn = visits.reduce((s, v) => s + v.sell, 0);
  const buyIn = visits.reduce((s, v) => s + v.buy, 0);
  if (visits.length && sellIn > 0) {
    const broke = visits.some((v) => {
      for (let i = v.from; i <= Math.min(candles.length - 1, v.to + 2); i++) if (candles[i].c < lo - 0.5 * a) return true;
      return false;
    });
    if (!broke) absorption = clamp((sellIn / Math.max(1e-12, sellIn + buyIn) - 0.4) / 0.3, 0, 1);
  }
  // Repeat buyers from swaps.
  let repeatBuyers = 0;
  let repeatShare = 0;
  if (trades?.length) {
    const by = new Map<string, { n: number; usd: number }>();
    let tot = 0;
    for (const t of trades) {
      if (t.kind !== 'buy' || !t.wallet || !(t.priceUsd >= lo && t.priceUsd <= hi)) continue;
      const e = by.get(t.wallet) ?? { n: 0, usd: 0 };
      e.n++;
      e.usd += Math.max(0, t.usd);
      by.set(t.wallet, e);
      tot += Math.max(0, t.usd);
    }
    let rep = 0;
    for (const e of by.values())
      if (e.n > 1) {
        repeatBuyers++;
        rep += e.usd;
      }
    repeatShare = tot > 0 ? rep / tot : 0;
  }
  const revisits = Math.max(0, visits.length - 1);
  const state: AccState = revisits < 1 ? 'new' : score >= 0.15 ? 'accumulating' : score <= -0.15 ? 'exhausting' : 'neutral';
  const bits = [`${revisits} revisit${revisits === 1 ? '' : 's'}`];
  if (revisits >= 1) bits.push(`buying ${score >= 0.15 ? '↑' : score <= -0.15 ? '↓' : '→'}`);
  if (repeatBuyers) bits.push(`${repeatBuyers} repeat buyer${repeatBuyers === 1 ? '' : 's'}`);
  if (absorption >= 0.3) bits.push('sells absorbed');
  return { state, score, revisits, visitBuys, visitNet, repeatBuyers, repeatShare, absorption, text: `${state === 'new' ? 'untested' : state} (${bits.join(', ')})` };
}

/**
 * Ranked key levels: buyer-demand zones first (strongest first), then supply zones. Pure: uses only `candles`
 * (and `trades`) passed in, so keyLevels(candles.slice(0, i)) never sees bar i or later.
 */
export function keyLevels(candles: readonly Candle[], trades?: readonly TradeLike[], opts: KeyLevelOpts = {}): KeyLevel[] {
  const cs = candles.filter(okCandle);
  const n = cs.length;
  if (n < 10) return [];
  const price = opts.price ?? cs[n - 1].c;
  const a = atr(cs) || price * 0.02;
  const g = makeGrid(cs, opts.profile ?? {});
  const half = opts.halfLife ?? Math.max(24, n / 4);
  const raw = accumulate(cs, g, () => 1, (i) => buyShare(cs[i]));
  const dec = accumulate(cs, g, (i) => 0.5 ** ((n - 1 - i) / half), (i) => buyShare(cs[i]));
  const B = g.count;
  const pBin = binOf(g, price);
  const below = (b: number) => b < pBin || (b === pBin && inv(g, g.f0 + (b + 0.5) * g.step) <= price);

  // Components per bin (0…1).
  const sm = smooth3(raw.vol);
  const smMax = Math.max(1e-12, ...sm);
  let maxAbove = 1e-12;
  let maxBelow = 1e-12;
  for (let b = 0; b < B; b++) if (below(b)) maxBelow = Math.max(maxBelow, dec.buy[b]);
  else maxAbove = Math.max(maxAbove, dec.buy[b]);
  const piv = new Float64Array(B);
  for (const p of pivots(cs, opts.fractal ?? 3)) {
    const w = 0.5 ** ((n - 1 - p.i) / half);
    const b = binOf(g, p.price);
    piv[b] += w;
    if (b > 0) piv[b - 1] += w / 2;
    if (b < B - 1) piv[b + 1] += w / 2;
  }
  // Wick holds / rejections at their extremes.
  for (let i = 0; i < n; i++) {
    const c = cs[i];
    const w = 0.5 * 0.5 ** ((n - 1 - i) / half);
    const lw = Math.min(c.o, c.c) - c.l;
    const uw = c.h - Math.max(c.o, c.c);
    if (lw > 0.5 * (c.h - c.l) && c.h > c.l) piv[binOf(g, c.l)] += w;
    if (uw > 0.5 * (c.h - c.l) && c.h > c.l) piv[binOf(g, c.h)] += w;
  }
  const pivMax = Math.max(1e-12, ...piv);
  const net = new Float64Array(B);
  const hasSwaps = !!trades?.length;
  if (trades)
    for (const t of trades) {
      if (!(t.priceUsd > 0) || !(t.usd > 0)) continue;
      net[binOf(g, t.priceUsd)] += t.kind === 'buy' ? t.usd : -t.usd;
    }
  const netMax = Math.max(1e-12, ...Array.from(net, Math.abs));
  const wSum = W.volumeNode + W.flow + W.pivots + (hasSwaps ? W.swapFlow : 0);

  const score = new Float64Array(B);
  const comps: LevelComponent[][] = [];
  for (let b = 0; b < B; b++) {
    const dem = below(b);
    const vn = sm[b] / smMax;
    const fl = dem ? dec.buy[b] / maxBelow : dec.buy[b] / maxAbove;
    const pv = piv[b] / pivMax;
    const sw = hasSwaps ? Math.max(0, dem ? net[b] : -net[b]) / netMax : 0;
    const rec = raw.vol[b] > 0 ? dec.vol[b] / raw.vol[b] : 0;
    const base = (W.volumeNode * vn + W.flow * fl + W.pivots * pv + (hasSwaps ? W.swapFlow * sw : 0)) / wSum;
    score[b] = base * (0.75 + 0.25 * rec);
    const c: LevelComponent[] = [
      { name: 'volumeNode', value: vn, weight: W.volumeNode },
      { name: dem ? 'defendedBuys' : 'trappedBuyers', value: fl, weight: W.flow },
      { name: 'pivots', value: pv, weight: W.pivots },
      { name: 'recency', value: rec, weight: 0.25 },
    ];
    if (hasSwaps) c.push({ name: 'swapFlow', value: sw, weight: W.swapFlow });
    comps.push(c);
  }

  // Peaks → zones (non-overlapping, strongest first, ≤ 3 bins each side, one side of the price).
  const used = new Uint8Array(B);
  const order = Array.from({ length: B }, (_, b) => b).sort((x, y) => score[y] - score[x]);
  const zones: KeyLevel[] = [];
  const minS = opts.minStrength ?? 20;
  for (const b of order) {
    if (used[b]) continue;
    const s = score[b];
    if (s * 100 < minS * 0.7) break;
    if ((b > 0 && score[b - 1] > s && !used[b - 1]) || (b < B - 1 && score[b + 1] > s && !used[b + 1])) continue;
    const dem = below(b);
    let l = b;
    let r = b;
    while (l > 0 && !used[l - 1] && b - l < 3 && score[l - 1] >= 0.65 * s && below(l - 1) === dem) l--;
    while (r < B - 1 && !used[r + 1] && r - b < 3 && score[r + 1] >= 0.65 * s && below(r + 1) === dem) r++;
    for (let k = l; k <= r; k++) used[k] = 1;
    let lo = inv(g, g.f0 + l * g.step);
    let hi = inv(g, g.f0 + (r + 1) * g.step);
    if (hi - lo < 0.3 * a) {
      const m = (lo + hi) / 2;
      lo = Math.max(1e-300, m - 0.15 * a);
      hi = m + 0.15 * a;
    }
    const st = zoneStats(cs, lo, hi);
    const kind: LevelKind = dem ? 'demand' : 'supply';
    let strength = s * 100;
    // Structure bonus: repeated holds (demand) / rejections (supply), small and capped.
    strength *= 1 + Math.min(0.2, 0.04 * (dem ? st.holds : st.rejections));
    let acc: Accumulation | undefined;
    // Components: the strongest reading across the zone's bins.
    const components = comps[b].map((c) => ({ ...c, value: Math.max(...comps.slice(l, r + 1).map((cb) => cb.find((x) => x.name === c.name)?.value ?? 0)) }));
    if (dem) {
      acc = accumulation(cs, lo, hi, a, st.visits, trades);
      strength *= 1 + 0.25 * acc.score + 0.12 * acc.absorption + 0.1 * acc.repeatShare;
      components.push({ name: 'accumulation', value: acc.score, weight: 0.25 });
    }
    strength = Math.round(clamp(strength, 0, 100));
    if (strength < minS) continue;
    let vw = 0;
    let vs = 0;
    for (let k = l; k <= r; k++) {
      vw += raw.vol[k] * inv(g, g.f0 + (k + 0.5) * g.step);
      vs += raw.vol[k];
    }
    zones.push({
      price: clamp(vs > 0 ? vw / vs : (lo + hi) / 2, lo, hi),
      lo,
      hi,
      kind,
      strength,
      components,
      touches: st.touches,
      rejections: dem ? st.holds : st.rejections,
      lastTouchAge: st.lastTouchAge,
      acc,
      label: dem ? `Buyers waiting ${strength}` : `Supply ${strength}`,
    });
  }
  const dem = zones.filter((z) => z.kind === 'demand').sort((x, y) => y.strength - x.strength).slice(0, opts.maxDemand ?? 5);
  const sup = zones.filter((z) => z.kind === 'supply').sort((x, y) => y.strength - x.strength).slice(0, opts.maxSupply ?? 4);
  return [...dem, ...sup];
}

/** "Buyers waiting 72 · accumulating (3 revisits, buying ↑, 14 repeat buyers)". */
export const levelText = (z: KeyLevel) => (z.acc ? `${z.label} · ${z.acc.text}` : `${z.label} · ${z.touches} touch${z.touches === 1 ? '' : 'es'}, ${z.rejections} rejection${z.rejections === 1 ? '' : 's'}`);

// ── 6. Walk-forward validation ─────────────────────────────────────────────────

export interface HitStat {
  n: number;
  hits: number;
  rate: number;
}
export interface Validation {
  demand: HitStat;
  supply: HitStat;
  baselineDemand: HitStat;
  baselineSupply: HitStat;
  k: number;
  windows: number;
  small: boolean;
  text: string;
}

export interface WalkOpts {
  /** Bars after the window start in which a touch and its reaction must happen (default 12). */
  k?: number;
  /** Reaction size in ATR (default 1). */
  reactAtr?: number;
  /** First window (default max(60, 40% of the bars)). */
  warm?: number;
  /** Window step (default k: non-overlapping outcome windows). */
  step?: number;
  minStrength?: number;
  /** Random zones per real zone (default 4). */
  baselinePer?: number;
  seed?: number;
  /** Test hook: called with the window start and the levels computed for it. */
  onWindow?: (i: number, levels: KeyLevel[]) => void;
  levelOpts?: KeyLevelOpts;
}

/** 1 = reacted (bounce off demand / rejection at supply by `react` before breaking by it), 0 = failed, −1 = untouched. */
function outcome(c: readonly Candle[], i: number, k: number, lo: number, hi: number, kind: LevelKind, react: number): number {
  const end = Math.min(c.length - 1, i + k - 1);
  let j = -1;
  for (let t = i; t <= end; t++)
    if (kind === 'demand' ? c[t].l <= hi : c[t].h >= lo) {
      j = t;
      break;
    }
  if (j < 0) return -1;
  for (let t = j; t <= Math.min(c.length - 1, j + k); t++) {
    if (kind === 'demand') {
      if (c[t].l < lo - react) return 0;
      if (c[t].h >= hi + react) return 1;
    } else {
      if (c[t].h > hi + react) return 0;
      if (c[t].l <= lo - react) return 1;
    }
  }
  return 0;
}

const pct = (x: number) => `${Math.round(x * 100)}%`;
const stat = (hits: number, n: number): HitStat => ({ n, hits, rate: n ? hits / n : NaN });

/** Walk-forward: at each window start i, levels from bars < i; outcomes from bars ≥ i; random-zone baseline. */
export function walkForward(candles: readonly Candle[], trades?: readonly TradeLike[], o: WalkOpts = {}): Validation {
  const c = candles.filter(okCandle);
  const k = o.k ?? 12;
  const react = o.reactAtr ?? 1;
  const warm = Math.max(20, o.warm ?? Math.max(60, Math.floor(c.length * 0.4)));
  const step = Math.max(1, o.step ?? k);
  const per = o.baselinePer ?? 4;
  const minS = o.minStrength ?? 40;
  let seed = (o.seed ?? 12345) >>> 0;
  const rnd = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const cnt = { d: [0, 0], s: [0, 0], bd: [0, 0], bs: [0, 0] };
  let windows = 0;
  for (let i = warm; i + 2 <= c.length; i += step) {
    const past = c.slice(0, i);
    const t0 = past[past.length - 1].t;
    const lv = keyLevels(past, trades?.filter((t) => t.ts <= t0), { ...o.levelOpts });
    o.onWindow?.(i, lv);
    windows++;
    const px = past[past.length - 1].c;
    const ra = (atr(past) || px * 0.02) * react;
    for (const z of lv) {
      if (z.strength < minS) continue;
      // Only zones away from price (a level the price is sitting in is not a fresh test).
      if (z.kind === 'demand' ? z.hi >= px : z.lo <= px) continue;
      const r = outcome(c, i, k, z.lo, z.hi, z.kind, ra);
      const key = z.kind === 'demand' ? 'd' : 's';
      if (r >= 0) {
        cnt[key][0]++;
        cnt[key][1] += r;
      }
      // Baseline: same-width zones at a random distance (0.3…2 × this zone's distance) on the same side.
      const dist = Math.abs(Math.log(z.kind === 'demand' ? px / z.hi : z.lo / px));
      const wlog = Math.log(z.hi / z.lo);
      for (let q = 0; q < per; q++) {
        const d = dist * (0.3 + 1.7 * rnd());
        const lo = z.kind === 'demand' ? px * Math.exp(-d - wlog) : px * Math.exp(d);
        const hi = lo * Math.exp(wlog);
        const rb = outcome(c, i, k, lo, hi, z.kind, ra);
        const bk = z.kind === 'demand' ? 'bd' : 'bs';
        if (rb >= 0) {
          cnt[bk][0]++;
          cnt[bk][1] += rb;
        }
      }
    }
  }
  const demand = stat(cnt.d[1], cnt.d[0]);
  const supply = stat(cnt.s[1], cnt.s[0]);
  const baselineDemand = stat(cnt.bd[1], cnt.bd[0]);
  const baselineSupply = stat(cnt.bs[1], cnt.bs[0]);
  const small = demand.n < 20;
  const parts: string[] = [];
  parts.push(demand.n ? `Buyer zones held ${pct(demand.rate)} vs ${baselineDemand.n ? pct(baselineDemand.rate) : '—'} baseline, N=${demand.n}` : 'Buyer zones: no tests yet (N=0)');
  if (supply.n) parts.push(`supply rejected ${pct(supply.rate)} vs ${baselineSupply.n ? pct(baselineSupply.rate) : '—'}, N=${supply.n}`);
  if (small) parts.push('small sample: treat as anecdotal');
  return { demand, supply, baselineDemand, baselineSupply, k, windows, small, text: parts.join(' · ') };
}

// ── 7. Fair value / premium-discount ───────────────────────────────────────────

export interface FairValue {
  fair: number;
  /** VWAP anchored at the start of the current swing range. */
  vwap: number;
  poc: number;
  vah: number;
  val: number;
  /** 50% of the swing range. */
  eq: number;
  swingHi: number;
  swingLo: number;
  /** Price position in the swing range, 0 (low) … 1 (high). */
  rangePos: number;
  zone: 'discount' | 'equilibrium' | 'premium';
  /** (fair − price) / fair × 100: positive = below fair value. */
  discountPct: number;
  belowVal: boolean;
}

/** Fair value = mean of the range-anchored VWAP and the POC; premium / discount from the swing range (last `lookback` bars). */
export function fairValue(candles: readonly Candle[], o: { price?: number; lookback?: number; profile?: ProfileOpts } = {}): FairValue {
  const c = candles.filter(okCandle);
  const n = c.length;
  const price = o.price ?? c[n - 1]?.c ?? NaN;
  const nan: FairValue = { fair: NaN, vwap: NaN, poc: NaN, vah: NaN, val: NaN, eq: NaN, swingHi: NaN, swingLo: NaN, rangePos: NaN, zone: 'equilibrium', discountPct: NaN, belowVal: false };
  if (!n) return nan;
  const from = Math.max(0, n - (o.lookback ?? 120));
  let hiI = from;
  let loI = from;
  for (let i = from; i < n; i++) {
    if (c[i].h > c[hiI].h) hiI = i;
    if (c[i].l < c[loI].l) loI = i;
  }
  const swingHi = c[hiI].h;
  const swingLo = c[loI].l;
  let pv = 0;
  let vol = 0;
  for (let i = Math.min(hiI, loI); i < n; i++) {
    const typ = (c[i].h + c[i].l + c[i].c) / 3;
    pv += typ * c[i].v;
    vol += c[i].v;
  }
  const vwap = vol > 0 ? pv / vol : (swingHi + swingLo) / 2;
  const vp = volumeProfile(c.slice(from), o.profile);
  const fair = fin(vp.poc) ? (vwap + vp.poc) / 2 : vwap;
  const eq = (swingHi + swingLo) / 2;
  const rangePos = swingHi > swingLo ? clamp((price - swingLo) / (swingHi - swingLo), 0, 1) : 0.5;
  const zone = rangePos < 0.45 ? 'discount' : rangePos > 0.55 ? 'premium' : 'equilibrium';
  return { fair, vwap, poc: vp.poc, vah: vp.vah, val: vp.val, eq, swingHi, swingLo, rangePos, zone, discountPct: fair > 0 ? ((fair - price) / fair) * 100 : NaN, belowVal: price < vp.val };
}

// ── 8. Entry signal ────────────────────────────────────────────────────────────

export interface Flow {
  /** Recent (buy − sell) / total, −1 … 1. */
  recent: number;
  prior: number;
  /** Sell pressure fading: recent imbalance improving (or already net buying). */
  fading: boolean;
  source: 'swaps' | 'candles';
}

/** Buy / sell imbalance of the last `bars` bars vs the `bars` before (swaps when ≥ 6 in each window, else candles). */
export function flowImbalance(candles: readonly Candle[], trades?: readonly TradeLike[], bars = 6): Flow {
  const n = candles.length;
  const imb = (b: number, s: number) => (b + s > 0 ? (b - s) / (b + s) : 0);
  if (trades?.length && n >= 2) {
    const ms = candles[n - 1].t - candles[n - 2].t || 60_000;
    const end = candles[n - 1].t + ms;
    const w = [
      [0, 0, 0],
      [0, 0, 0],
    ];
    for (const t of trades) {
      const age = end - t.ts;
      const k = age >= 0 && age < bars * ms ? 0 : age >= bars * ms && age < 2 * bars * ms ? 1 : -1;
      if (k < 0) continue;
      w[k][t.kind === 'buy' ? 0 : 1] += Math.max(0, t.usd);
      w[k][2]++;
    }
    if (w[0][2] >= 6 && w[1][2] >= 6) {
      const recent = imb(w[0][0], w[0][1]);
      const prior = imb(w[1][0], w[1][1]);
      return { recent, prior, fading: recent > prior + 0.05 || recent > 0.1, source: 'swaps' };
    }
  }
  const sum = (a: number, b: number) => {
    let bu = 0;
    let se = 0;
    for (let i = Math.max(0, a); i < b; i++) {
      bu += candles[i].v * buyShare(candles[i]);
      se += candles[i].v * (1 - buyShare(candles[i]));
    }
    return imb(bu, se);
  };
  const recent = sum(n - bars, n);
  const prior = sum(n - 2 * bars, n - bars);
  return { recent, prior, fading: recent > prior + 0.05 || recent > 0.1, source: 'candles' };
}

export interface EntryOpts {
  /** Minimum reward:risk to the nearest strong supply (default 2). */
  minRR?: number;
  /** Strength for a "strong" buyer zone (default 45). */
  minStrength?: number;
  /** Strength for supply to count as a target / wall (default 35). */
  minSupply?: number;
  /** "Near" a buyer zone: within this many ATR above its top (default 0.5). */
  nearAtr?: number;
  /** Stop below the zone, in ATR (default 0.5). */
  stopAtr?: number;
  /** RSI overbought (default 70). */
  rsiMax?: number;
  /** Recent closes below the major buyer zone with no reclaim → structure broken (default 3). */
  brokenBars?: number;
  /** Precomputed walk-forward validation (else computed here). */
  validation?: Validation;
  /** Skip walk-forward (confidence then reflects only the setup). */
  noValidation?: boolean;
  levels?: KeyLevelOpts;
}

export type EntryState = 'buy' | 'wait' | 'avoid';
export interface EntrySignal {
  state: EntryState;
  entryZone?: { lo: number; hi: number };
  fair: number;
  discountPct: number;
  stop: number;
  invalidation: number;
  nearestSupply?: KeyLevel;
  nearestDemand?: KeyLevel;
  rrToSupply: number;
  reasons: string[];
  /** 0…100: setup quality × walk-forward edge (capped low on a small sample). */
  confidence: number;
  confidenceText: string;
  rsi: number;
  flow: Flow;
  fv: FairValue;
  levels: KeyLevel[];
  validation?: Validation;
  /** Badge text: "BUY ZONE" / "WAIT — buyers waiting at a–b" / "AVOID". */
  headline: string;
}

/** buy / wait / avoid at a buyer-demand zone, fair value and reward:risk to the nearest supply. Not financial advice. */
export function entrySignal(candles: readonly Candle[], trades?: readonly TradeLike[], price?: number, o: EntryOpts = {}, fmt: (p: number) => string = (p) => p.toPrecision(4)): EntrySignal {
  const c = candles.filter(okCandle);
  const px = price ?? c[c.length - 1]?.c ?? NaN;
  const levels = keyLevels(c, trades, { ...o.levels, price: px });
  const fv = fairValue(c, { price: px });
  const flow = flowImbalance(c, trades);
  const rs = rsiSeries(
    c.map((k) => k.c),
    14,
  );
  const rsi = rs[rs.length - 1] ?? NaN;
  const a = atr(c) || px * 0.02;
  const minS = o.minStrength ?? 45;
  const near = (o.nearAtr ?? 0.5) * a;
  const validation = o.validation ?? (o.noValidation ? undefined : walkForward(c, trades));
  const reasons: string[] = [];
  const nan: EntrySignal = { state: 'wait', fair: fv.fair, discountPct: fv.discountPct, stop: NaN, invalidation: NaN, rrToSupply: NaN, reasons: ['Not enough candles yet'], confidence: 0, confidenceText: 'no data', rsi, flow, fv, levels, validation, headline: 'WAIT — loading' };
  if (!(px > 0) || c.length < 20) return nan;

  const demand = levels.filter((z) => z.kind === 'demand' && z.strength >= minS && z.lo <= px + near);
  // Prefer the nearest strong buyer zone; accumulating zones get a head start, exhausting ones fall back.
  const rank = (z: KeyLevel) => Math.max(0, px - z.hi) / a - (z.acc?.state === 'accumulating' ? 0.75 : z.acc?.state === 'exhausting' ? -0.75 : 0) - z.strength / 200;
  const nd = [...demand].sort((x, y) => rank(x) - rank(y))[0];
  const supply = levels.filter((z) => z.kind === 'supply' && z.strength >= (o.minSupply ?? 35) && z.hi > px).sort((x, y) => x.lo - y.lo);
  // Supply the price already sits in (overhead wall) vs the next one ahead (the reward:risk target).
  const wall = supply.find((z) => z.lo <= px + 0.5 * a);
  const ns = supply.find((z) => z.lo > px) ?? wall;
  const target = ns && ns.lo > px ? ns.lo : fv.swingHi > px ? fv.swingHi : NaN;
  const stop = nd ? nd.lo - (o.stopAtr ?? 0.5) * a : fv.swingLo - (o.stopAtr ?? 0.5) * a;
  const risk = px - stop;
  const rr = risk > 0 && fin(target) ? (target - px) / risk : NaN;
  const minRR = o.minRR ?? 2;

  const inDemand = !!nd && px >= nd.lo - 0.25 * a && px <= nd.hi + near;
  const discount = px <= fv.fair && fv.rangePos < 0.5;
  const rsiOk = !(rsi >= (o.rsiMax ?? 70));
  const rrOk = rr >= minRR;
  const exhausting = nd?.acc?.state === 'exhausting';
  const accumulating = nd?.acc?.state === 'accumulating';

  // Structure broken: closing below the major (strongest) buyer zone with no reclaim.
  const nb = Math.max(1, o.brokenBars ?? 3);
  const lastMajor = keyLevels(c.slice(0, -nb), trades, { ...o.levels })
    .filter((z) => z.kind === 'demand' && z.strength >= minS)
    .sort((x, y) => y.strength - x.strength)[0];
  const broken = !!lastMajor && c.slice(-nb).every((k) => k.c < lastMajor.lo - 0.25 * a) && px < lastMajor.lo;
  const pressed = !!wall && wall.strength >= 55 && !(rr >= 1);

  let state: EntryState = 'wait';
  if (broken) {
    state = 'avoid';
    reasons.push(`Structure broken: closed below the buyer zone ${fmt(lastMajor.lo)}–${fmt(lastMajor.hi)} with no reclaim`);
  } else if (pressed) {
    state = 'avoid';
    reasons.push(`Pressed into overhead supply ${fmt(wall.lo)}–${fmt(wall.hi)} (strength ${wall.strength}), reward:risk ${fin(rr) ? rr.toFixed(1) : '—'}`);
  } else if (inDemand && exhausting && fv.rangePos < 0.3 && !flow.fading) {
    state = 'avoid';
    reasons.push('Buyer zone is being exhausted (less buying on each revisit) while sells keep coming');
  } else if (inDemand && discount && flow.fading && rsiOk && rrOk && !exhausting) {
    state = 'buy';
    reasons.push(`At buyers waiting ${fmt(nd.lo)}–${fmt(nd.hi)} (strength ${nd.strength}${accumulating ? ', accumulating' : ''})`);
    reasons.push(`Discount: ${fv.discountPct.toFixed(1)}% below fair ${fmt(fv.fair)}, ${Math.round(fv.rangePos * 100)}% of the swing range`);
    reasons.push(`Sell pressure fading (${flow.source} imbalance ${flow.prior.toFixed(2)} → ${flow.recent.toFixed(2)})`);
    reasons.push(`Reward:risk ${rr.toFixed(1)} to ${ns ? `supply ${fmt(ns.lo)}` : `swing high ${fmt(target)}`}`);
  } else {
    if (!nd) reasons.push('No strong buyer zone below price yet');
    else if (!inDemand) reasons.push(`Pull back to buyers waiting ${fmt(nd.lo)}–${fmt(nd.hi)} (strength ${nd.strength}${nd.acc ? `, ${nd.acc.state}` : ''})`);
    if (exhausting) reasons.push('Buyer zone exhausting: buying fell on later revisits; wait for a fresh hold');
    if (!discount) reasons.push(fv.fair > 0 && px > fv.fair ? `Above fair value ${fmt(fv.fair)}: no discount` : 'Not in the discount half of the swing range');
    if (fin(fv.poc) && px < fv.poc && inDemand) reasons.push(`Reclaim POC ${fmt(fv.poc)} for confirmation`);
    if (!flow.fading) reasons.push(`Sell pressure not fading yet (imbalance ${flow.recent.toFixed(2)})`);
    if (!rsiOk) reasons.push(`RSI ${rsi.toFixed(0)} overbought: let it cool`);
    if (!rrOk) reasons.push(`Reward:risk ${fin(rr) ? rr.toFixed(1) : '—'} < ${minRR}`);
  }

  // Confidence: setup checklist × validated edge.
  const checks = [inDemand, discount, flow.fading, rsiOk, rrOk, !exhausting].filter(Boolean).length / 6;
  let edge = 0.5;
  let confidenceText = 'no walk-forward yet';
  if (validation) {
    const v = validation.demand;
    const b = validation.baselineDemand;
    confidenceText = validation.text;
    if (v.n && b.n) edge = clamp(0.5 + (v.rate - b.rate) * 1.5, 0, 1);
    if (validation.small) edge = 0.5 + (edge - 0.5) * (v.n / 20);
  }
  const confidence = Math.round(100 * clamp(checks * 0.6 + edge * 0.4, 0, 1) * (state === 'avoid' ? 0.5 : 1));
  // No strong zone: fall back to the best (weaker) buyer zone below price, labelled as weak.
  const weak = nd ? undefined : levels.filter((z) => z.kind === 'demand' && z.hi <= px + near).sort((x, y) => y.strength - x.strength)[0];
  const ez = nd ?? weak;
  const entryZone = ez ? { lo: ez.lo, hi: ez.hi } : undefined;
  if (!nd && weak && state === 'wait') reasons.push(`Weak buyer zone only: ${fmt(weak.lo)}–${fmt(weak.hi)} (strength ${weak.strength})`);
  const headline =
    state === 'buy' ? 'BUY ZONE' : state === 'avoid' ? 'AVOID' : entryZone ? `WAIT — buyers waiting at ${fmt(entryZone.lo)}–${fmt(entryZone.hi)}${nd ? '' : ' (weak)'}` : 'WAIT — no buyer zone yet';
  return { state, entryZone, fair: fv.fair, discountPct: fv.discountPct, stop, invalidation: stop, nearestSupply: ns, nearestDemand: nd, rrToSupply: rr, reasons, confidence, confidenceText, rsi, flow, fv, levels, validation, headline };
}
