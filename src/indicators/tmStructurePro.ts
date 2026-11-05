/**
 * TM Structure Pro — trend, market structure and graded signals on closed candles (Indicators & Strategies →
 * Flow & structure). An original TradeMax design built from standard, public concepts:
 *
 *  - TM Trend MA: Kaufman-style adaptive moving average — fast when price moves efficiently, slow in chop.
 *  - Trend ribbon: bullish (blue) when the close is above a rising TM Trend MA, bearish (red) when below a falling
 *    one; otherwise it keeps its last colour.
 *  - Structure: fractal swings confirmed `pivot` candles later; a CLOSE beyond the last swing is a BOS (with the
 *    current structure) or a CHoCH (against it).
 *  - Reversal bands: TM Trend MA ± inner / outer × ATR(14). A ◆ diamond marks a candle that pierced the outer band
 *    and closed back inside it with RSI(14) stretched (≥ 70 / ≤ 30): a possible stall.
 *  - Signals: BUY / SELL on a structure break (the trigger setting) that agrees with the ribbon. Entry at the
 *    signal close; SL beyond the last opposite swing (or a multiple of ATR), kept within 0.5–3 ATR; TP1–TP3 by the
 *    take-profit mode. One position at a time.
 *
 * Pure and causal: values at candle i use candles ≤ i only (swings appear `pivot` candles after the swing).
 */

export interface SpBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export type SpTrigger = 'bos' | 'choch' | 'any';
export type SpTpMode = 'traditional' | 'minimal' | 'hybrid';
export type SpSlMode = 'swing' | 'atr';

export interface SpParams {
  /** Efficiency-ratio length and the fast / slow smoothing lengths of the TM Trend MA. */
  erLen: number;
  fast: number;
  slow: number;
  /** Swing strength: candles on each side of a swing. */
  pivot: number;
  /** Reversal bands: TM Trend MA ± k × ATR(14). */
  bandInner: number;
  bandOuter: number;
  trigger: SpTrigger;
  tpMode: SpTpMode;
  slMode: SpSlMode;
  /** ATR multiple for slMode 'atr' (the buffer beyond a swing for 'swing' is 0.1 ATR). */
  slAtr: number;
  /** Candles a position is held at most. */
  maxHold: number;
}

export const DEFAULT_SP: SpParams = { erLen: 10, fast: 2, slow: 30, pivot: 3, bandInner: 1.5, bandOuter: 2.5, trigger: 'bos', tpMode: 'traditional', slMode: 'swing', slAtr: 1.5, maxHold: 96 };

/** TP levels in R and the share of the position closed at each (hybrid: TP3 = trail on the TM Trend MA). */
export const TP_PLAN: Record<SpTpMode, { r: [number, number, number]; share: [number, number, number]; trail: boolean }> = {
  traditional: { r: [1, 2, 3], share: [1 / 3, 1 / 3, 1 / 3], trail: false },
  minimal: { r: [0.75, 1.25, 2], share: [0.5, 0.3, 0.2], trail: false },
  hybrid: { r: [1, 2, 4], share: [1 / 3, 1 / 3, 1 / 3], trail: true },
};

export interface SpBreak {
  i: number;
  kind: 'BOS' | 'CHoCH';
  dir: 1 | -1;
  level: number;
  /** Candle of the swing that was broken. */
  from: number;
}

export interface SpDiamond {
  i: number;
  dir: 1 | -1;
  price: number;
}

export interface SpSignal {
  i: number;
  dir: 1 | -1;
  entry: number;
  sl: number;
  tp: [number, number, number];
  why: string;
  /** Outcome when the candles show one: R after the scale-out plan (gross, no costs). */
  result?: { r: number; exitI: number; hits: number; stopped: boolean; open: boolean };
}

export interface SpResult {
  ma: number[];
  /** +1 bullish, −1 bearish, 0 not set yet. */
  ribbon: Array<1 | -1 | 0>;
  atr: number[];
  breaks: SpBreak[];
  swings: Array<{ i: number; price: number; kind: 'high' | 'low'; label: 'HH' | 'LH' | 'HL' | 'LL' | '' }>;
  diamonds: SpDiamond[];
  signals: SpSignal[];
  /** Structure trend now (+1 / −1 / 0). */
  structure: 1 | -1 | 0;
}

function atrSeries(b: readonly SpBar[], n = 14): number[] {
  const out: number[] = [];
  let a = NaN;
  for (let i = 0; i < b.length; i++) {
    const tr = i ? Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c)) : b[i].h - b[i].l;
    a = Number.isFinite(a) ? a + (tr - a) / n : tr;
    out.push(a);
  }
  return out;
}

function rsiSeries(b: readonly SpBar[], n = 14): number[] {
  const out: number[] = [];
  let up = 0;
  let dn = 0;
  for (let i = 0; i < b.length; i++) {
    const d = i ? b[i].c - b[i - 1].c : 0;
    up = i <= n ? up + Math.max(0, d) / n : up + (Math.max(0, d) - up) / n;
    dn = i <= n ? dn + Math.max(0, -d) / n : dn + (Math.max(0, -d) - dn) / n;
    out.push(i < n ? 50 : dn === 0 ? 100 : 100 - 100 / (1 + up / dn));
  }
  return out;
}

/** Kaufman adaptive moving average (the TM Trend MA). */
export function adaptiveMa(b: readonly SpBar[], erLen: number, fast: number, slow: number): number[] {
  const out: number[] = [];
  const fsc = 2 / (fast + 1);
  const ssc = 2 / (slow + 1);
  let ma = NaN;
  for (let i = 0; i < b.length; i++) {
    if (i < erLen) {
      ma = Number.isFinite(ma) ? ma + (b[i].c - ma) * ssc : b[i].c;
      out.push(ma);
      continue;
    }
    const change = Math.abs(b[i].c - b[i - erLen].c);
    let vol = 0;
    for (let k = i - erLen + 1; k <= i; k++) vol += Math.abs(b[k].c - b[k - 1].c);
    const er = vol > 0 ? change / vol : 0;
    const sc = (er * (fsc - ssc) + ssc) ** 2;
    ma = ma + sc * (b[i].c - ma);
    out.push(ma);
  }
  return out;
}

/** Scale-out simulation of one signal: TP1 → stop to break-even; hybrid trails the rest on a close through the MA. */
export function simulateSignal(b: readonly SpBar[], s: SpSignal, ma: readonly number[], mode: SpTpMode, maxHold: number): NonNullable<SpSignal['result']> {
  const plan = TP_PLAN[mode];
  const risk = Math.abs(s.entry - s.sl);
  const up = s.dir > 0;
  let stop = s.sl;
  let hits = 0;
  let r = 0;
  let left = 1;
  for (let k = s.i + 1; k < b.length && k <= s.i + maxHold; k++) {
    const x = b[k];
    // Stop first when a candle touches both (conservative); a gap through the stop exits at the open.
    if (up ? x.l <= stop : x.h >= stop) {
      const px = up ? Math.min(stop, x.o) : Math.max(stop, x.o);
      r += left * ((s.dir * (px - s.entry)) / risk);
      return { r, exitI: k, hits, stopped: true, open: false };
    }
    while (hits < 3 && (up ? x.h >= s.tp[hits] : x.l <= s.tp[hits])) {
      if (hits === 2 && plan.trail) break; // hybrid: the last third trails instead of a fixed TP3
      r += plan.share[hits] * plan.r[hits];
      left -= plan.share[hits];
      hits++;
      if (hits === 1) stop = s.entry; // break-even after TP1
    }
    if (left <= 1e-9) return { r, exitI: k, hits, stopped: false, open: false };
    if (plan.trail && hits >= 2 && (up ? x.c < ma[k] : x.c > ma[k])) {
      r += left * ((s.dir * (x.c - s.entry)) / risk);
      return { r, exitI: k, hits, stopped: false, open: false };
    }
    if (k === s.i + maxHold) {
      r += left * ((s.dir * (x.c - s.entry)) / risk);
      return { r, exitI: k, hits, stopped: false, open: false };
    }
  }
  return { r: r + left * ((s.dir * (b[b.length - 1].c - s.entry)) / risk), exitI: b.length - 1, hits, stopped: false, open: true };
}

export function runStructurePro(b: readonly SpBar[], p: SpParams = DEFAULT_SP): SpResult {
  const n = b.length;
  const ma = adaptiveMa(b, p.erLen, p.fast, p.slow);
  const atr = atrSeries(b);
  const rsi = rsiSeries(b);
  const ribbon: Array<1 | -1 | 0> = [];
  let rib: 1 | -1 | 0 = 0;
  for (let i = 0; i < n; i++) {
    if (i >= 3) {
      const rising = ma[i] > ma[i - 3];
      const falling = ma[i] < ma[i - 3];
      if (b[i].c > ma[i] && rising) rib = 1;
      else if (b[i].c < ma[i] && falling) rib = -1;
    }
    ribbon.push(rib);
  }
  const breaks: SpBreak[] = [];
  const swings: SpResult['swings'] = [];
  const diamonds: SpDiamond[] = [];
  const signals: SpSignal[] = [];
  const k = Math.max(1, Math.round(p.pivot));
  let lastHigh: { i: number; price: number; broken: boolean } | undefined;
  let lastLow: { i: number; price: number; broken: boolean } | undefined;
  let structure: 1 | -1 | 0 = 0;
  let busyUntil = -1;
  for (let j = 0; j < n; j++) {
    // Swing confirmed now: candle j − k is a fractal high / low over [j − 2k, j].
    const c = j - k;
    if (c - k >= 0) {
      let hi = true;
      let lo = true;
      for (let q = c - k; q <= j; q++) {
        if (q === c) continue;
        if (q < c ? b[q].h >= b[c].h : b[q].h > b[c].h) hi = false;
        if (q < c ? b[q].l <= b[c].l : b[q].l < b[c].l) lo = false;
      }
      if (hi) {
        swings.push({ i: c, price: b[c].h, kind: 'high', label: lastHigh ? (b[c].h > lastHigh.price ? 'HH' : 'LH') : '' });
        lastHigh = { i: c, price: b[c].h, broken: false };
      }
      if (lo) {
        swings.push({ i: c, price: b[c].l, kind: 'low', label: lastLow ? (b[c].l > lastLow.price ? 'HL' : 'LL') : '' });
        lastLow = { i: c, price: b[c].l, broken: false };
      }
    }
    // Breaks on the close.
    let brk: SpBreak | undefined;
    if (lastHigh && !lastHigh.broken && j > lastHigh.i && b[j].c > lastHigh.price) {
      lastHigh.broken = true;
      brk = { i: j, kind: structure === -1 ? 'CHoCH' : 'BOS', dir: 1, level: lastHigh.price, from: lastHigh.i };
      structure = 1;
    } else if (lastLow && !lastLow.broken && j > lastLow.i && b[j].c < lastLow.price) {
      lastLow.broken = true;
      brk = { i: j, kind: structure === 1 ? 'CHoCH' : 'BOS', dir: -1, level: lastLow.price, from: lastLow.i };
      structure = -1;
    }
    if (brk) breaks.push(brk);
    // Reversal diamonds.
    const a = atr[j];
    if (j > 20 && a > 0) {
      const upO = ma[j] + p.bandOuter * a;
      const dnO = ma[j] - p.bandOuter * a;
      if (b[j].h > upO && b[j].c < upO && rsi[j] >= 70) diamonds.push({ i: j, dir: -1, price: b[j].h });
      else if (b[j].l < dnO && b[j].c > dnO && rsi[j] <= 30) diamonds.push({ i: j, dir: 1, price: b[j].l });
    }
    // Signals.
    if (!brk || j <= busyUntil || j < 30 || !(a > 0)) continue;
    const kindOk = p.trigger === 'any' || (p.trigger === 'bos' ? brk.kind === 'BOS' : brk.kind === 'CHoCH');
    if (!kindOk || ribbon[j] !== brk.dir) continue;
    const dir = brk.dir;
    const entry = b[j].c;
    let sl: number;
    if (p.slMode === 'atr') sl = entry - dir * p.slAtr * a;
    else {
      const swing = dir > 0 ? lastLow?.price : lastHigh?.price;
      sl = swing !== undefined ? swing - dir * 0.1 * a : entry - dir * p.slAtr * a;
    }
    let risk = Math.abs(entry - sl);
    if (dir > 0 ? sl >= entry : sl <= entry) risk = 0;
    if (risk < 0.5 * a) {
      sl = entry - dir * 0.5 * a;
      risk = 0.5 * a;
    } else if (risk > 3 * a) {
      sl = entry - dir * 3 * a;
      risk = 3 * a;
    }
    const plan = TP_PLAN[p.tpMode];
    const tp = plan.r.map((m) => entry + dir * m * risk) as [number, number, number];
    const s: SpSignal = { i: j, dir, entry, sl, tp, why: `${brk.kind} ${dir > 0 ? 'up' : 'down'} through ${brk.level.toPrecision(6)} with the ${dir > 0 ? 'bullish' : 'bearish'} ribbon` };
    s.result = simulateSignal(b, s, ma, p.tpMode, p.maxHold);
    busyUntil = s.result.open ? n : s.result.exitI;
    signals.push(s);
  }
  return { ma, ribbon, atr, breaks, swings, diamonds, signals, structure };
}
