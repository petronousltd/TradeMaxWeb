/**
 * AMD Fractal / Power of 3 (Pack 17: "Fractal: 4 × 15 min = 1H — one 1H candle contains four 15 min candles").
 * Pure and DOM-free; drawn by src/ui/amdFractalMount.ts, scanned by ./amdFractalScan.ts.
 *
 * Each higher-timeframe (HTF) candle is rebuilt from the chart's closed bars and split into its lower-timeframe (LTF)
 * segments (15m #1 … #4 of a 1H). With A = ATR(atrLen) of the PRIOR complete HTF candles and O = the HTF open, the
 * phase after every chart bar (running high / low through that bar only, so nothing repaints):
 *   Accumulation     price has not left O by manTol × A on either side (the video: 15m #1 holds a range at the open).
 *   Manipulation ↓   the low went below O − manTol × A while the high has not gone above O + manTol × A (15m #2 drops
 *                    below the open and makes the hour's low). Mirror: Manipulation ↑. If one bar breaks both sides
 *                    first, the side whose extreme came first in that bar is the manipulation.
 *   Distribution ↑   after Manipulation ↓, a bar closes above O with the high ≥ O + disTol × A (15m #3 rallies, the 1H
 *                    flips green). Mirror: Distribution ↓.
 * Final class when the HTF candle has closed: Bullish PO3 = low formed before the high, low < O − manTol × A, close > O.
 * Bearish PO3 = the mirror. Otherwise "No AMD" (a range, or a trend without a sweep of the open).
 * Accumulation in segment #1 (the video's first frame) = segment #1 stayed within O ± accTol × A.
 *
 * Entries (the pack marks them [INFERRED]; all are inputs). One per HTF candle.
 *   Long: after Manipulation ↓ whose sweep (O − low) ≥ minSweep × A, the first chart bar that CLOSES back above O
 *   within the first maxSeg segments. Entry = that close ('close' mode), or a limit at O after that close ('retest'
 *   mode, filled when a later bar trades back to O before the HTF close). Stop = the manipulation low − slBufAtr × A.
 *   Target: 'ext' O + k × (O − low); 'prev' the previous HTF candle's high (ext when that is not above the entry);
 *   'close' none, exit at the HTF close. A trade below minRR is skipped. Unless stopped / targeted first, the trade
 *   exits at the close of the HTF candle (hold = 1) or hold − 1 candles later. Short = the mirror.
 * Longs / shorts switch each side off (the side actually traded). Reverse trades the opposite side of each signal at
 * the same entry: stop at the PO3 target (no target: the PO3 stop distance mirrored), target at the PO3 stop; the
 * minimum R:R and the bias filter apply to the trade taken.
 * Simulation: targets and stops count from the bar after the fill (a limit's fill bar can still stop it); a bar
 * touching both counts the stop; costBps (round trip, % × 100 of the entry) comes off each result in R.
 */
import { tfBucketStart, tfNextStart } from '../core/timeframes';

export interface AfBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export type AfPhase = 'A' | 'MD' | 'MU' | 'DU' | 'DD';
export type AfClass = 'bull' | 'bear' | 'none';
export type AfEntryMode = 'close' | 'retest';
export type AfTpMode = 'ext' | 'prev' | 'close';

export interface AfParams {
  accTol: number;
  manTol: number;
  disTol: number;
  atrLen: number;
  entries: boolean;
  entryMode: AfEntryMode;
  /** Entries only while the bar is in segment ≤ maxSeg (1-based). */
  maxSeg: number;
  slBufAtr: number;
  tpMode: AfTpMode;
  k: number;
  minSweep: number;
  minRR: number;
  /** The manipulation extreme must also take the previous segment's low / high. */
  needSegSweep: boolean;
  /** Longs only when the previous HTF close is above its EMA(biasLen), shorts only below. */
  bias: boolean;
  biasLen: number;
  /** HTF candles a trade may live: 1 = exit at this candle's close. */
  hold: number;
  costBps: number;
  /** Take long / short trades (the side actually traded, after reverse). */
  longs: boolean;
  shorts: boolean;
  /** Trade the opposite side of each PO3 signal: same entry, stop at the PO3 target, target at the PO3 stop. */
  reverse: boolean;
}

export const AMD_FRACTAL_DEFAULTS: AfParams = {
  accTol: 0.15,
  manTol: 0.25,
  disTol: 0.25,
  atrLen: 14,
  entries: true,
  entryMode: 'close',
  maxSeg: 3,
  slBufAtr: 0.05,
  tpMode: 'ext',
  k: 2,
  minSweep: 0.25,
  minRR: 1,
  needSegSweep: false,
  bias: false,
  biasLen: 20,
  hold: 1,
  costBps: 0,
  longs: true,
  shorts: true,
  reverse: false,
};

export const AF_PHASE_NAMES: Record<AfPhase, string> = {
  A: 'Accumulation',
  MD: 'Manipulation ↓',
  MU: 'Manipulation ↑',
  DU: 'Distribution ↑',
  DD: 'Distribution ↓',
};
export const AF_CLASS_NAMES: Record<AfClass, string> = { bull: 'Bullish PO3', bear: 'Bearish PO3', none: 'No AMD' };

/** Timeframe pairings [ltf, htf, label]. */
export const AF_PAIRS: Array<[number, number, string]> = [
  [15 * 60_000, 3_600_000, '15m → 1H'],
  [5 * 60_000, 15 * 60_000, '5m → 15m'],
  [3_600_000, 4 * 3_600_000, '1H → 4H'],
  [4 * 3_600_000, 86_400_000, '4H → 1D'],
  [86_400_000, 7 * 86_400_000, '1D → 1W'],
];

export interface AfSegment {
  /** 1-based segment number. */
  n: number;
  t: number;
  i0: number;
  i1: number;
  o: number;
  h: number;
  l: number;
  c: number;
  iH: number;
  iL: number;
}

export interface AfTrade {
  dir: 1 | -1;
  /** Bar whose close triggered it. */
  iSig: number;
  iFill?: number;
  entry: number;
  sl: number;
  tp?: number;
  rr?: number;
  /** The manipulation extreme the stop sits beyond. */
  sweep: number;
  status: 'pending' | 'open' | 'closed' | 'expired';
  iExit?: number;
  exit?: number;
  how?: 'tp' | 'sl' | 'time';
  r?: number;
}

export interface AfCandle {
  /** HTF start / end (exclusive). */
  t: number;
  tEnd: number;
  i0: number;
  i1: number;
  o: number;
  h: number;
  l: number;
  c: number;
  iH: number;
  iL: number;
  segs: AfSegment[];
  /** ATR of the prior HTF candles (NaN while warming up: no phases, class or trade). */
  atr: number;
  /** Phase after each bar i0 … i1. */
  phases: AfPhase[];
  phase: AfPhase;
  /** Bars where the manipulation / distribution was confirmed. */
  iMan?: number;
  iDis?: number;
  complete: boolean;
  cls?: AfClass;
  /** Segment (1-based) of the manipulation extreme for a PO3 candle. */
  manSeg?: number;
  /** Segment #1 stayed within O ± accTol × A. */
  acc1?: boolean;
  /** After a live distribution: the manipulation extreme held as the candle's final low / high. */
  held?: boolean;
  trade?: AfTrade;
  /** Why no trade was taken after a trigger. */
  skip?: string;
}

export interface AfStats {
  candles: number;
  bull: number;
  bear: number;
  none: number;
  bullPct: number;
  bearPct: number;
  acc1Pct: number;
  avgManSeg: number;
  heldPct: number;
  trades: number;
  wins: number;
  winRate: number;
  totalR: number;
  avgR: number;
}

export interface AfResult {
  candles: AfCandle[];
  stats: AfStats;
  ltf: number;
  htf: number;
  barMs: number;
}

const lowFirst = (bars: readonly AfBar[], iL: number, iH: number) => iL < iH || (iL === iH && bars[iL].c >= bars[iL].o);

/** Typical spacing of the bars (median of the last gaps). */
export function afBarMs(bars: readonly AfBar[]): number {
  const d: number[] = [];
  for (let i = Math.max(1, bars.length - 60); i < bars.length; i++) {
    const x = bars[i].t - bars[i - 1].t;
    if (x > 0) d.push(x);
  }
  d.sort((a, b) => a - b);
  return d.length ? d[Math.floor(d.length / 2)] : 0;
}

/** Build the HTF candles and their segments from chart bars (no phases yet). */
export function afCandles(bars: readonly AfBar[], ltf: number, htf: number, barMs: number): AfCandle[] {
  const out: AfCandle[] = [];
  let cur: AfCandle | undefined;
  let seg: AfSegment | undefined;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const t = tfBucketStart(b.t, htf);
    if (!cur || t !== cur.t) {
      cur = { t, tEnd: tfNextStart(b.t, htf), i0: i, i1: i, o: b.o, h: b.h, l: b.l, c: b.c, iH: i, iL: i, segs: [], atr: NaN, phases: [], phase: 'A', complete: false };
      out.push(cur);
      seg = undefined;
    }
    cur.i1 = i;
    cur.c = b.c;
    if (b.h > cur.h) (cur.h = b.h), (cur.iH = i);
    if (b.l < cur.l) (cur.l = b.l), (cur.iL = i);
    const ts = tfBucketStart(b.t, ltf);
    if (!seg || ts !== seg.t) {
      seg = { n: cur.segs.length + 1, t: ts, i0: i, i1: i, o: b.o, h: b.h, l: b.l, c: b.c, iH: i, iL: i };
      cur.segs.push(seg);
    }
    seg.i1 = i;
    seg.c = b.c;
    if (b.h > seg.h) (seg.h = b.h), (seg.iH = i);
    if (b.l < seg.l) (seg.l = b.l), (seg.iL = i);
  }
  for (let j = 0; j < out.length; j++) {
    const c = out[j];
    c.complete = j < out.length - 1 || (barMs > 0 && bars[c.i1].t + barMs >= c.tEnd);
  }
  return out;
}

export function runAmdFractal(bars: readonly AfBar[], ltf: number, htf: number, params: Partial<AfParams> = {}, barMsIn?: number): AfResult {
  const p: AfParams = { ...AMD_FRACTAL_DEFAULTS, ...params };
  const barMs = barMsIn ?? afBarMs(bars);
  const candles = afCandles(bars, ltf, htf, barMs);
  const segOf = (c: AfCandle, i: number) => {
    for (const s of c.segs) if (i >= s.i0 && i <= s.i1) return s;
    return c.segs[c.segs.length - 1];
  };
  // EMA of HTF closes for the bias filter (read one candle back, so only closed candles count).
  const ema: number[] = [];
  {
    const a = 2 / (Math.max(1, p.biasLen) + 1);
    let e = NaN;
    candles.forEach((c, j) => {
      e = Number.isNaN(e) ? c.c : e + a * (c.c - e);
      ema[j] = j + 1 >= p.biasLen ? e : NaN;
    });
  }
  const atrN = Math.max(1, Math.round(p.atrLen));
  const trs: number[] = [];
  for (let j = 0; j < candles.length; j++) {
    const c = candles[j];
    const prev = candles[j - 1];
    const n = Math.min(trs.length, atrN);
    const A = n >= Math.min(3, atrN) && n > 0 ? trs.slice(-n).reduce((s, x) => s + x, 0) / n : NaN;
    c.atr = A;
    if (c.complete) trs.push(prev ? Math.max(c.h - c.l, Math.abs(c.h - prev.c), Math.abs(c.l - prev.c)) : c.h - c.l);
    if (!(A > 0)) {
      c.phases = new Array<AfPhase>(c.i1 - c.i0 + 1).fill('A');
      continue;
    }
    const O = c.o;
    let hi = -Infinity;
    let lo = Infinity;
    let iHi = c.i0;
    let iLo = c.i0;
    let man: 0 | 1 | -1 = 0;
    let dis: 0 | 1 | -1 = 0;
    let triggered = false;
    const biasDir: 0 | 1 | -1 | undefined = p.bias ? (prev && Number.isFinite(ema[j - 1]) ? (prev.c > ema[j - 1] ? 1 : prev.c < ema[j - 1] ? -1 : 0) : 0) : undefined;
    for (let i = c.i0; i <= c.i1; i++) {
      const b = bars[i];
      if (b.h > hi) (hi = b.h), (iHi = i);
      if (b.l < lo) (lo = b.l), (iLo = i);
      if (!man) {
        const dn = lo < O - p.manTol * A;
        const up = hi > O + p.manTol * A;
        if (dn && !up) man = -1;
        else if (up && !dn) man = 1;
        else if (up && dn) man = lowFirst(bars, iLo, iHi) ? -1 : 1;
        if (man) c.iMan = i;
      }
      if (man === -1 && !dis && hi >= O + p.disTol * A && b.c > O) dis = 1;
      else if (man === 1 && !dis && lo <= O - p.disTol * A && b.c < O) dis = -1;
      if (dis && c.iDis === undefined) c.iDis = i;
      c.phases.push(dis === 1 ? 'DU' : dis === -1 ? 'DD' : man === -1 ? 'MD' : man === 1 ? 'MU' : 'A');

      // Entry trigger: the first close back through the open after the manipulation.
      if (!p.entries || triggered || !man || i < c.iMan!) continue;
      const dir: 1 | -1 = man === -1 ? 1 : -1;
      if (!(dir === 1 ? b.c > O : b.c < O)) continue;
      triggered = true;
      const sg = segOf(c, i);
      const sweep = dir === 1 ? lo : hi;
      const iSw = dir === 1 ? iLo : iHi;
      if (sg.n > p.maxSeg) {
        c.skip = `reclaim in segment #${sg.n} (after #${p.maxSeg})`;
        continue;
      }
      if (Math.abs(O - sweep) < p.minSweep * A) {
        c.skip = 'sweep too small';
        continue;
      }
      if (p.needSegSweep) {
        const s = segOf(c, iSw);
        const before = c.segs[s.n - 2];
        if (!before || (dir === 1 ? sweep >= before.l : sweep <= before.h)) {
          c.skip = 'did not take the previous segment';
          continue;
        }
      }
      const entry = p.entryMode === 'retest' ? O : b.c;
      const sl0 = sweep - dir * p.slBufAtr * A;
      if (!((entry - sl0) * dir > 0)) {
        c.skip = 'no room for a stop';
        continue;
      }
      let tp0: number | undefined;
      if (p.tpMode === 'ext' || p.tpMode === 'prev') {
        tp0 = O + dir * p.k * Math.abs(O - sweep);
        if (p.tpMode === 'prev' && prev) {
          const pv = dir === 1 ? prev.h : prev.l;
          if ((pv - entry) * dir > 0) tp0 = pv;
        }
      }
      // Reverse: the opposite side at the same entry; the PO3 target becomes the stop (with no target: the stop distance
      // mirrored) and the PO3 stop becomes the target.
      const side: 1 | -1 = p.reverse ? (dir === 1 ? -1 : 1) : dir;
      const sl = p.reverse ? (tp0 ?? entry + (entry - sl0)) : sl0;
      const tp = p.reverse ? sl0 : tp0;
      if (side === 1 ? !p.longs : !p.shorts) {
        c.skip = `${side === 1 ? 'longs' : 'shorts'} are off`;
        continue;
      }
      if (biasDir !== undefined && biasDir !== side) {
        c.skip = 'against the HTF bias';
        continue;
      }
      const risk = (entry - sl) * side;
      if (!(risk > 0)) {
        c.skip = 'no room for a stop';
        continue;
      }
      const rr = tp !== undefined ? ((tp - entry) * side) / risk : undefined;
      if (rr !== undefined && rr < p.minRR) {
        c.skip = `${rr.toFixed(2)}R below ${p.minRR}R`;
        continue;
      }
      c.trade = { dir: side, iSig: i, entry, sl, tp, rr, sweep, status: p.entryMode === 'retest' ? 'pending' : 'open', iFill: p.entryMode === 'retest' ? undefined : i };
    }
    c.phase = c.phases[c.phases.length - 1];
    c.acc1 = c.segs[0] ? c.segs[0].h <= O + p.accTol * A && c.segs[0].l >= O - p.accTol * A : undefined;
    if (c.complete) {
      const lf = lowFirst(bars, c.iL, c.iH);
      c.cls = lf && c.l < O - p.manTol * A && c.c > O ? 'bull' : !lf && c.h > O + p.manTol * A && c.c < O ? 'bear' : 'none';
      if (c.cls !== 'none') c.manSeg = segOf(c, c.cls === 'bull' ? c.iL : c.iH).n;
      if (c.iDis !== undefined) {
        let x = dis === 1 ? Infinity : -Infinity;
        for (let i = c.i0; i <= c.iDis; i++) x = dis === 1 ? Math.min(x, bars[i].l) : Math.max(x, bars[i].h);
        c.held = dis === 1 ? x <= c.l : x >= c.h;
      }
    }
  }
  // Trade management.
  const hold = Math.max(1, Math.round(p.hold));
  for (let j = 0; j < candles.length; j++) {
    const T = candles[j].trade;
    if (!T) continue;
    const last = candles[j + hold - 1];
    const iEnd = last && last.complete ? last.i1 : undefined;
    const end = iEnd ?? bars.length - 1;
    const dir = T.dir;
    const risk = (T.entry - T.sl) * dir;
    const close = (i: number, px: number, how: AfTrade['how']) => {
      T.status = 'closed';
      T.iExit = i;
      T.exit = px;
      T.how = how;
      T.r = ((px - T.entry) * dir) / risk - ((p.costBps / 1e4) * T.entry) / risk;
    };
    // A signal on the very bar the hold window ends: it is over at that close.
    if (T.status === 'open' && iEnd !== undefined && T.iFill === iEnd) {
      close(iEnd, bars[iEnd].c, 'time');
      continue;
    }
    for (let i = T.iSig + 1; i <= end && (T.status === 'open' || T.status === 'pending'); i++) {
      const b = bars[i];
      if (T.status === 'pending') {
        if (i > candles[j].i1) {
          T.status = 'expired';
          break;
        }
        // The order rests at the open: filled when a bar trades through it (either side, so reversed orders work too).
        if (!(b.l <= T.entry && b.h >= T.entry)) continue;
        T.status = 'open';
        T.iFill = i;
        if (dir === 1 ? b.l <= T.sl : b.h >= T.sl) close(i, T.sl, 'sl');
        else if (i === iEnd) close(i, b.c, 'time');
        continue;
      }
      if (dir === 1 ? b.l <= T.sl : b.h >= T.sl) close(i, T.sl, 'sl');
      else if (T.tp !== undefined && (dir === 1 ? b.h >= T.tp : b.l <= T.tp)) close(i, T.tp, 'tp');
      else if (i === iEnd) close(i, b.c, 'time');
    }
    if (T.status === 'pending' && candles[j].complete) T.status = 'expired';
  }
  return { candles, stats: afStats(candles), ltf, htf, barMs };
}

export function afStats(candles: readonly AfCandle[]): AfStats {
  const done = candles.filter((c) => c.complete && c.cls);
  const bull = done.filter((c) => c.cls === 'bull').length;
  const bear = done.filter((c) => c.cls === 'bear').length;
  const po3 = done.filter((c) => c.manSeg !== undefined);
  const withHeld = done.filter((c) => c.held !== undefined);
  const acc = done.filter((c) => c.acc1 !== undefined);
  const tr = candles.map((c) => c.trade).filter((t): t is AfTrade => !!t && t.status === 'closed' && t.r !== undefined);
  const wins = tr.filter((t) => t.r! > 0).length;
  const totalR = tr.reduce((s, t) => s + t.r!, 0);
  const pct = (a: number, b: number) => (b ? (a / b) * 100 : 0);
  return {
    candles: done.length,
    bull,
    bear,
    none: done.length - bull - bear,
    bullPct: pct(bull, done.length),
    bearPct: pct(bear, done.length),
    acc1Pct: pct(acc.filter((c) => c.acc1).length, acc.length),
    avgManSeg: po3.length ? po3.reduce((s, c) => s + c.manSeg!, 0) / po3.length : 0,
    heldPct: pct(withHeld.filter((c) => c.held).length, withHeld.length),
    trades: tr.length,
    wins,
    winRate: pct(wins, tr.length),
    totalR,
    avgR: tr.length ? totalR / tr.length : 0,
  };
}

/** Name of a phase or a closed candle's class. */
export function afLabel(c: AfCandle): string {
  return c.complete && c.cls ? AF_CLASS_NAMES[c.cls] : AF_PHASE_NAMES[c.phase];
}

export type AmdFractalAlert =
  | 'HTF_OPEN'
  | 'MANIPULATION_DOWN'
  | 'MANIPULATION_UP'
  | 'DISTRIBUTION_UP'
  | 'DISTRIBUTION_DOWN'
  | 'PO3_LONG'
  | 'PO3_SHORT'
  | 'PO3_FILLED'
  | 'PO3_EXIT'
  | 'HTF_CLOSE_SUMMARY';

export function amdFractalAlertJson(ev: AmdFractalAlert, c: AfCandle, symbol: string, tf: string, htf: string, ts: number): string {
  const T = c.trade;
  return JSON.stringify({
    event: ev,
    symbol,
    tf,
    htf,
    time: new Date(ts).toISOString(),
    phase: afLabel(c),
    o: c.o,
    h: c.h,
    l: c.l,
    c: c.c,
    ...(T ? { side: T.dir === 1 ? 'buy' : 'sell', entry: T.entry, sl: T.sl, tp: T.tp ?? null, rr: T.rr ?? null, status: T.status, exit: T.exit ?? null, r: T.r ?? null } : {}),
  });
}
