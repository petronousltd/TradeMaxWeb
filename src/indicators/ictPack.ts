/**
 * ICT / SMC indicators.
 *
 * OTE (Optimal Trade Entry, ICT): after a break of structure (close through the last confirmed swing), the impulse
 * from its origin (the extreme that started the move) to its extreme is retraced; the 62–79 % zone is the OTE and
 * 70.5 % the entry. Stop beyond the impulse origin (100 %); targets: the impulse extreme, then the −27 % and −62 %
 * extensions. Same rules as the "ICT OTE" strategy in the setups engine (Strategies ▾ → SMC), drawn live.
 *
 * OTE + B&R (Break & Retest): the level that was broken (old swing high / low) must hold on the pull-back — price
 * retests it (within a tolerance) and closes back on the breakout side while inside / through the OTE zone. That
 * confluence (broken structure flipping role inside the OTE) is the entry.
 *
 * Causal: a swing is confirmed `k` bars after its pivot; the zone follows the impulse extreme until price retraces
 * into the zone, then it is frozen. Every value at bar i uses bars 0..i only.
 */
import { atr, IndicatorDef, Inputs, Ohlcv, registerIndicators } from './library';

const N = (p: Inputs, k: string) => Number(p[k]);
const NaNs = (n: number) => new Array<number>(n).fill(NaN);

export interface OteOut {
  z62: number[];
  z705: number[];
  z79: number[];
  stop: number[];
  tp1: number[];
  t27: number[];
  t62: number[];
  /** The swing level that was broken (break & retest level). */
  brk: number[];
  /** OTE: +1 long entry (70.5 % tapped), −1 short entry. */
  signal: number[];
  /** OTE + B&R: +1 / −1 when the broken level is retested and held inside / through the OTE zone. */
  brSignal: number[];
  /** +1 bullish leg active, −1 bearish, 0 none. */
  dir: number[];
}

export function ote(d: Ohlcv, o: { k: number; minLegAtr: number; atrLen: number; retestAtr?: number }): OteOut {
  const n = d.close.length;
  const r: OteOut = {
    z62: NaNs(n),
    z705: NaNs(n),
    z79: NaNs(n),
    stop: NaNs(n),
    tp1: NaNs(n),
    t27: NaNs(n),
    t62: NaNs(n),
    brk: NaNs(n),
    signal: new Array<number>(n).fill(0),
    brSignal: new Array<number>(n).fill(0),
    dir: new Array<number>(n).fill(0),
  };
  const a = atr(d, o.atrLen);
  const k = Math.max(1, Math.round(o.k));
  const tolAtr = o.retestAtr ?? 0.25;
  let swH: { p: number; i: number; broken: boolean } | undefined;
  let swL: { p: number; i: number; broken: boolean } | undefined;
  // Active leg: direction, broken level, origin (100 %), extreme (0 %), frozen once price entered the zone.
  let leg: { dir: 1 | -1; level: number; origin: number; ext: number; frozen: boolean; filled: boolean; retested: boolean } | undefined;
  for (let i = 0; i < n; i++) {
    // Confirm the pivot at i−k (k bars on each side).
    const c = i - k;
    if (c >= k) {
      let isH = true;
      let isL = true;
      for (let j = c - k; j <= c + k; j++) {
        if (j === c) continue;
        if (d.high[j] >= d.high[c]) isH = false;
        if (d.low[j] <= d.low[c]) isL = false;
      }
      if (isH) swH = { p: d.high[c], i: c, broken: false };
      if (isL) swL = { p: d.low[c], i: c, broken: false };
    }
    // Break of structure starts a new leg (the origin is the extreme between the swing and the break).
    if (swH && !swH.broken && d.close[i] > swH.p) {
      swH.broken = true;
      let origin = Infinity;
      for (let j = swH.i; j <= i; j++) origin = Math.min(origin, d.low[j]);
      leg = { dir: 1, level: swH.p, origin, ext: d.high[i], frozen: false, filled: false, retested: false };
      continue; // the breakout bar itself never retests
    } else if (swL && !swL.broken && d.close[i] < swL.p) {
      swL.broken = true;
      let origin = -Infinity;
      for (let j = swL.i; j <= i; j++) origin = Math.max(origin, d.high[j]);
      leg = { dir: -1, level: swL.p, origin, ext: d.low[i], frozen: false, filled: false, retested: false };
      continue;
    }
    if (!leg) continue;
    const s = leg.dir;
    if (!leg.frozen) leg.ext = s === 1 ? Math.max(leg.ext, d.high[i]) : Math.min(leg.ext, d.low[i]);
    const size = Math.abs(leg.ext - leg.origin);
    if (!Number.isFinite(a[i]) || !(size >= o.minLegAtr * a[i])) continue;
    // Invalidation: the origin is broken → the leg is over.
    if (s === 1 ? d.low[i] < leg.origin : d.high[i] > leg.origin) {
      leg = undefined;
      continue;
    }
    const lvl = (q: number) => leg!.ext - s * size * q;
    const z62 = lvl(0.62);
    const z705 = lvl(0.705);
    const z79 = lvl(0.79);
    if (!leg.frozen && (s === 1 ? d.low[i] <= z62 : d.high[i] >= z62)) leg.frozen = true;
    r.z62[i] = z62;
    r.z705[i] = z705;
    r.z79[i] = z79;
    r.stop[i] = leg.origin;
    r.tp1[i] = leg.ext;
    r.t27[i] = leg.ext + s * 0.272 * size;
    r.t62[i] = leg.ext + s * 0.618 * size;
    r.brk[i] = leg.level;
    r.dir[i] = s;
    if (!leg.filled && (s === 1 ? d.low[i] <= z705 : d.high[i] >= z705)) {
      leg.filled = true;
      r.signal[i] = s;
    }
    // Break & retest inside the OTE: the bar reaches the broken level (± tolerance) and the OTE zone, and closes
    // back on the breakout side of the level (the old resistance / support held).
    const tol = tolAtr * a[i];
    const touchedLevel = s === 1 ? d.low[i] <= leg.level + tol : d.high[i] >= leg.level - tol;
    const inZone = s === 1 ? d.low[i] <= z62 : d.high[i] >= z62;
    const held = s === 1 ? d.close[i] > leg.level : d.close[i] < leg.level;
    const levelNearZone = s === 1 ? leg.level <= z62 + tol && leg.level >= z79 - tol : leg.level >= z62 - tol && leg.level <= z79 + tol;
    if (!leg.retested && touchedLevel && inZone && held && levelNearZone) {
      leg.retested = true;
      r.brSignal[i] = s;
    }
    // Final target reached: the idea is complete.
    if (s === 1 ? d.high[i] >= r.t62[i] : d.low[i] <= r.t62[i]) leg = undefined;
  }
  return r;
}

const oteInputs = [
  { id: 'k', label: 'Swing strength (bars each side)', type: 'int' as const, default: 3, min: 1, max: 20, step: 1 },
  { id: 'minLeg', label: 'Min impulse (× ATR)', type: 'float' as const, default: 2, min: 0, max: 20, step: 0.25 },
  { id: 'atrLen', label: 'ATR length', type: 'int' as const, default: 14, min: 1, max: 200, step: 1 },
];
const zoneOutputs = [
  { id: 'z62', title: 'OTE 62%', kind: 'step' as const, color: '#CE93D8', width: 1 },
  { id: 'z705', title: 'OTE 70.5% (entry)', kind: 'step' as const, color: '#E040FB', width: 2 },
  { id: 'z79', title: 'OTE 79%', kind: 'step' as const, color: '#CE93D8', width: 1 },
  { id: 'stop', title: 'Stop (impulse origin)', kind: 'step' as const, color: '#EF5350', width: 1 },
  { id: 'tp1', title: 'TP1 (impulse extreme)', kind: 'step' as const, color: '#66BB6A', width: 1 },
  { id: 't27', title: 'TP2 (−27%)', kind: 'step' as const, color: '#26A69A', width: 1 },
  { id: 't62', title: 'TP3 (−62%)', kind: 'step' as const, color: '#00897B', width: 1 },
];
const opts = (p: Inputs) => ({ k: N(p, 'k'), minLegAtr: N(p, 'minLeg'), atrLen: N(p, 'atrLen'), retestAtr: p.retest === undefined ? undefined : N(p, 'retest') });
const at = (sig: number[], price: number[], want: number) => sig.map((s, i) => (s === want ? price[i] : NaN));

export const ICT_INDICATORS: IndicatorDef[] = [
  {
    id: 'ict_ote',
    name: 'ICT OTE (Optimal Trade Entry)',
    short: 'OTE',
    category: 'ICT / SMC',
    placement: 'overlay',
    doc: 'After a break of structure (close through the last confirmed swing), the impulse from its origin to its extreme is retraced: the 62–79 % zone is the OTE, 70.5 % the entry. Stop beyond the origin (100 %); targets = the extreme, −27 % and −62 % extensions. A dot marks the bar that tapped 70.5 %. The "ICT OTE" strategy (Strategies ▾ → SMC) trades the same rules with alerts and LIVE routing.',
    inputs: oteInputs,
    outputs: [
      ...zoneOutputs,
      { id: 'buy', title: 'Long entry (70.5%)', kind: 'dots', color: '#26A69A', width: 4 },
      { id: 'sell', title: 'Short entry (70.5%)', kind: 'dots', color: '#EF5350', width: 4 },
      { id: 'signal', title: 'Signal (+1 / −1)', kind: 'line', color: '#787B86', hidden: true },
    ],
    fills: [{ a: 'z62', b: 'z79', color: 'rgba(206,147,216,0.18)' }],
    compute: (d, p) => {
      const r = ote(d, opts(p));
      return { z62: r.z62, z705: r.z705, z79: r.z79, stop: r.stop, tp1: r.tp1, t27: r.t27, t62: r.t62, buy: at(r.signal, r.z705, 1), sell: at(r.signal, r.z705, -1), signal: r.signal };
    },
  },
  {
    id: 'ict_ote_br',
    name: 'OTE + Break & Retest (ICT)',
    short: 'OTE+B&R',
    category: 'ICT / SMC',
    placement: 'overlay',
    doc: 'OTE with break-and-retest confluence: after a break of structure, the broken swing level (dashed amber) must sit inside the 62–79 % OTE zone (± tolerance); the entry is the bar that pulls back into the zone, tests the broken level and closes back on the breakout side (old resistance held as support, or the reverse). Stop beyond the impulse origin; targets = the extreme, −27 %, −62 %.',
    inputs: [...oteInputs, { id: 'retest', label: 'Retest tolerance (× ATR)', type: 'float', default: 0.25, min: 0, max: 3, step: 0.05 }],
    outputs: [
      ...zoneOutputs,
      { id: 'brk', title: 'Broken level (B&R)', kind: 'step', color: '#FFB300', width: 2 },
      { id: 'buy', title: 'OTE + B&R long', kind: 'dots', color: '#00E676', width: 5 },
      { id: 'sell', title: 'OTE + B&R short', kind: 'dots', color: '#FF1744', width: 5 },
      { id: 'signal', title: 'Signal (+1 / −1)', kind: 'line', color: '#787B86', hidden: true },
    ],
    fills: [{ a: 'z62', b: 'z79', color: 'rgba(206,147,216,0.18)' }],
    compute: (d, p) => {
      const r = ote(d, opts(p));
      return { z62: r.z62, z705: r.z705, z79: r.z79, stop: r.stop, tp1: r.tp1, t27: r.t27, t62: r.t62, brk: r.brk, buy: at(r.brSignal, d.low, 1), sell: at(r.brSignal, d.high, -1), signal: r.brSignal };
    },
  },
];

/**
 * Buyers vs Sellers liquidity: over the last `len` bars, the top `zone` % of the range is the sellers' zone (supply),
 * the bottom `zone` % the buyers' zone (demand). Sellers % / Buyers % = share of aggressive volume — order-flow delta
 * when the feed has it, otherwise the volume of down / up candles — so they always add up to 100 %.
 */
/**
 * Basis "Order flow": share of buy vs sell volume in the window (delta when present, else up- vs down-candle volume).
 * Basis "Volume profile": the window's volume profile split at the current close — volume traded above the price is
 * overhead supply (Sellers %), volume below it is support (Buyers %). Each bar's volume is spread evenly over its
 * high–low, which is the limit of a profile with infinitely fine rows.
 */
export function buyersSellers(d: Ohlcv, len: number, zonePct: number, basis: 'Order flow' | 'Volume profile' | 'Range position' = 'Order flow'): { hi: number[]; supplyLo: number[]; demandHi: number[]; lo: number[]; sellers: number[]; buyers: number[] } {
  const n = d.close.length;
  const out = { hi: NaNs(n), supplyLo: NaNs(n), demandHi: NaNs(n), lo: NaNs(n), sellers: NaNs(n), buyers: NaNs(n) };
  const hasDelta = d.delta.some((x) => x !== 0);
  for (let i = len - 1; i < n; i++) {
    let hi = -Infinity, lo = Infinity, buy = 0, sell = 0;
    const px = d.close[i];
    for (let j = i - len + 1; j <= i; j++) {
      hi = Math.max(hi, d.high[j]);
      lo = Math.min(lo, d.low[j]);
      if (basis === 'Volume profile') {
        const v = d.volume[j] || 1, h = d.high[j], l = d.low[j];
        const up = h > l ? Math.min(1, Math.max(0, (h - Math.max(l, px)) / (h - l))) : l > px ? 1 : l < px ? 0 : 0.5;
        sell += v * up;
        buy += v * (1 - up);
      } else if (hasDelta) {
        // delta = buy − sell, volume = buy + sell.
        buy += Math.max(0, (d.volume[j] + d.delta[j]) / 2);
        sell += Math.max(0, (d.volume[j] - d.delta[j]) / 2);
      } else if (d.close[j] > d.open[j]) buy += d.volume[j] || 1;
      else if (d.close[j] < d.open[j]) sell += d.volume[j] || 1;
    }
    const z = (hi - lo) * zonePct;
    out.hi[i] = hi;
    out.supplyLo[i] = hi - z;
    out.demandHi[i] = lo + z;
    out.lo[i] = lo;
    const tot = buy + sell;
    if (basis === 'Range position') {
      // Where the close sits in the range: the share above it is Sellers %, below it Buyers % (= the zone areas).
      const pos = hi > lo ? (Math.min(hi, Math.max(lo, px)) - lo) / (hi - lo) : 0.5;
      out.sellers[i] = (1 - pos) * 100;
      out.buyers[i] = pos * 100;
      continue;
    }
    out.sellers[i] = tot > 0 ? (sell / tot) * 100 : 50;
    out.buyers[i] = tot > 0 ? (buy / tot) * 100 : 50;
  }
  return out;
}

ICT_INDICATORS.push({
  id: 'liq_buyers_sellers',
  name: 'Buyers vs Sellers (liquidity)',
  short: 'B/S',
  category: 'ICT / SMC',
  placement: 'overlay',
  // Drawn as two boxes over the current range with Sellers % / Buyers % tags (indicatorPanes drawBsZones).
  draw: 'bsZones',
  doc: 'Sellers zone (top of the recent range, red) and buyers zone (bottom, green) with Sellers % / Buyers % — the share of aggressive selling vs buying over the lookback (Basis = Order flow: delta when available, otherwise down- vs up-candle volume; Basis = Volume profile: the share of the range volume traded above vs below the current price; Basis = Order book: resting asks above vs resting bids below the price inside the range, from the live depth — the higher side holds more liquidity; history bars and feeds without depth use the volume profile; Basis = Range position: where the price sits in the range, so the % equals the zone sizes — no volume involved). The percentages show in the indicator legend; sellers well above 70 % = supply in control (look for shorts from the red zone), buyers above 70 % = demand in control (longs from the green zone).',
  inputs: [
    { id: 'len', label: 'Lookback (bars)', type: 'int', default: 100, min: 10, max: 2000, step: 1 },
    { id: 'zone', label: 'Zone size (% of range)', type: 'float', default: 25, min: 5, max: 50, step: 1 },
    { id: 'basis', label: 'Basis', type: 'select', default: 'Order flow', options: ['Order flow', 'Volume profile', 'Order book', 'Range position'] },
  ],
  outputs: [
    { id: 'hi', title: 'Range high', kind: 'step', color: '#EF5350', width: 1 },
    { id: 'supplyLo', title: 'Sellers zone', kind: 'step', color: '#EF5350', width: 1 },
    { id: 'demandHi', title: 'Buyers zone', kind: 'step', color: '#26A69A', width: 1 },
    { id: 'lo', title: 'Range low', kind: 'step', color: '#26A69A', width: 1 },
    { id: 'sellers', title: 'Sellers %', kind: 'line', color: '#EF5350', hidden: true },
    { id: 'buyers', title: 'Buyers %', kind: 'line', color: '#26A69A', hidden: true },
  ],
  fills: [
    { a: 'hi', b: 'supplyLo', color: 'rgba(239,83,80,0.18)' },
    { a: 'demandHi', b: 'lo', color: 'rgba(38,166,154,0.18)' },
  ],
  compute: (d, p) => buyersSellers(d, Math.round(N(p, 'len')), N(p, 'zone') / 100, p.basis === 'Range position' ? 'Range position' : p.basis === 'Volume profile' || p.basis === 'Order book' ? 'Volume profile' : 'Order flow'),
});

// ───────────────────────────── Liquidity Draw (where the stop orders sit) ─────────────────────────────

/**
 * Every untouched swing high in the last `look` candles is a buy-side pool (stops above price), every untouched swing
 * low a sell-side pool (below). Swing high = high above the `side` candles on each side, counted only once those
 * right-hand candles have closed (no repaint); untouched = price has not traded through it since.
 * Buy-side % = pools above / all pools (price tends to be drawn toward the side holding more liquidity).
 */
export function liquidityDraw(d: Ohlcv, look: number, side: number) {
  const n = d.close.length;
  const out = { a1: NaNs(n), a2: NaNs(n), a3: NaNs(n), b1: NaNs(n), b2: NaNs(n), b3: NaNs(n), buyside: NaNs(n), sellside: NaNs(n), above: NaNs(n), below: NaNs(n) };
  for (let i = 0; i < n; i++) {
    const ready = i + 1 > look + side + 1;
    let above = 0;
    let below = 0;
    const A: number[] = []; // nearest pools above (ascending)
    const B: number[] = []; // nearest pools below (descending)
    if (ready) {
      let maxSince = d.high[i];
      let minSince = d.low[i];
      for (let j = 1; j <= look; j++) {
        const h = d.high[i - j];
        const l = d.low[i - j];
        if (j >= side) {
          let ph = true;
          let pl = true;
          for (let k = 1; k <= side; k++) {
            if (!(h > d.high[i - j + k] && h > d.high[i - j - k])) ph = false;
            if (!(l < d.low[i - j + k] && l < d.low[i - j - k])) pl = false;
          }
          if (ph && h > maxSince) {
            above++;
            A.push(h);
          }
          if (pl && l < minSince) {
            below++;
            B.push(l);
          }
        }
        if (h > maxSince) maxSince = h;
        if (l < minSince) minSince = l;
      }
    }
    A.sort((x, y) => x - y);
    B.sort((x, y) => y - x);
    const total = above + below;
    const bs = total > 0 ? (above / total) * 100 : 50;
    out.buyside[i] = bs;
    out.sellside[i] = 100 - bs;
    out.above[i] = above;
    out.below[i] = below;
    [out.a1[i], out.a2[i], out.a3[i]] = [A[0] ?? NaN, A[1] ?? NaN, A[2] ?? NaN];
    [out.b1[i], out.b2[i], out.b3[i]] = [B[0] ?? NaN, B[1] ?? NaN, B[2] ?? NaN];
  }
  return out;
}

ICT_INDICATORS.push({
  id: 'liq_draw',
  name: 'Liquidity Draw (buy-side vs sell-side pools)',
  short: 'LIQDRAW',
  category: 'ICT / SMC',
  placement: 'overlay',
  // Pool lines across the chart with % tags (indicatorPanes drawLiqDraw).
  draw: 'liqDraw',
  doc: 'Untouched swing highs in the last `look` candles = buy-side liquidity pools (stops above price), untouched swing lows = sell-side pools. Buy-side % = pools above / all pools. The nearest three pools on each side are drawn; price tends to be drawn toward the side holding more liquidity. Swings are confirmed only after `side` closed candles (no repaint).',
  inputs: [
    { id: 'look', label: 'Lookback (candles)', type: 'int', default: 100, min: 10, max: 2000, step: 1 },
    { id: 'side', label: 'Swing strength (candles each side)', type: 'int', default: 3, min: 1, max: 20, step: 1 },
  ],
  outputs: [
    { id: 'a1', title: 'Buy-side pool 1', kind: 'step', color: '#EF5350', width: 2 },
    { id: 'a2', title: 'Buy-side pool 2', kind: 'step', color: 'rgba(239,83,80,0.6)', width: 1 },
    { id: 'a3', title: 'Buy-side pool 3', kind: 'step', color: 'rgba(239,83,80,0.4)', width: 1 },
    { id: 'b1', title: 'Sell-side pool 1', kind: 'step', color: '#26A69A', width: 2 },
    { id: 'b2', title: 'Sell-side pool 2', kind: 'step', color: 'rgba(38,166,154,0.6)', width: 1 },
    { id: 'b3', title: 'Sell-side pool 3', kind: 'step', color: 'rgba(38,166,154,0.4)', width: 1 },
    { id: 'buyside', title: 'Buy-side %', kind: 'line', color: '#EF5350', hidden: true },
    { id: 'sellside', title: 'Sell-side %', kind: 'line', color: '#26A69A', hidden: true },
    { id: 'above', title: 'Pools above', kind: 'line', color: '#EF5350', hidden: true },
    { id: 'below', title: 'Pools below', kind: 'line', color: '#26A69A', hidden: true },
  ],
  compute: (d, p) => liquidityDraw(d, Math.round(N(p, 'look')), Math.round(N(p, 'side'))),
});

registerIndicators(ICT_INDICATORS);
