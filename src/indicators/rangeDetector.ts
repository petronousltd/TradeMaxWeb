/**
 * Range Detector — finds trading ranges on closed bars and marks where each one starts and ends.
 *
 * A bar votes "range" on four statistics (the same ones as the CHOP / VHF indicators and the setup scanner's
 * trend/range classifier): ADX below 20, Kaufman efficiency ratio below 0.2, Choppiness at/above 58 and the
 * Vertical Horizontal Filter below 0.35. When most of the last `minBars` bars vote range and their high–low fits
 * inside `maxWidthAtr` × ATR, a range is confirmed. Its START is then walked back to the first bar that already
 * traded inside the same box; its END is the last bar before a breakout: one close beyond the edge by
 * `breakAtr` × ATR, or `outsideCloses` closes in a row beyond the edge.
 *
 * Inside a range it also reports
 *  - range-fade signals: a rejection candle in the bottom / top `edgePct` of the box (targets the middle, then the
 *    far edge; stop just outside the box),
 *  - sweeps: a wick through the edge with a close back inside,
 *  - the breakout at the end point (measured-move target = one box height),
 * and grades the box with the Stats tab's mean-reversion tests on its closes: Hurst exponent (< 0.5 = reverts),
 * ADF p-value (< 0.1 = stationary) and the half-life of a move back to the mean.
 * `edgeFlow` adds the Icebergs & Stops confluence: stops run into an iceberg inside an edge zone.
 *
 * Causal: a range is only confirmed on the bar that completes it, and every signal uses bars up to its own index.
 * Signals only — nothing here places an order.
 */
import { atr, dmi, trueRange, type Ohlcv } from './library';
import { choppiness, efficiencyRatio } from '../setups/detectors/ind/math';
import { adfTest, halfLife, hurst } from '../quant/stats';

export interface RdBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface RangeOptions {
  adxLen: number;
  erLen: number;
  chopLen: number;
  vhfLen: number;
  atrLen: number;
  /** Range votes: ADX below, ER below, CHOP at/above, VHF below. */
  adxRange: number;
  erRange: number;
  chopRange: number;
  vhfRange: number;
  /** Votes (of 4) a bar needs to count as a range bar. */
  minVotes: number;
  /** Bars needed to confirm a range, and the share of them that must be range bars. */
  minBars: number;
  confirmShare: number;
  /** Widest box allowed, in ATRs. */
  maxWidthAtr: number;
  /** A close this many ATRs beyond an edge ends the range at once. */
  breakAtr: number;
  /** Or this many closes in a row beyond the edge. */
  outsideCloses: number;
  /** Edge zones: top / bottom share of the box height. */
  edgePct: number;
  /** How far back a start point may be walked, bars. */
  maxLookback: number;
}

export const RANGE_DEFAULTS: RangeOptions = {
  adxLen: 14,
  erLen: 20,
  chopLen: 14,
  vhfLen: 28,
  atrLen: 14,
  adxRange: 20,
  erRange: 0.2,
  chopRange: 58,
  vhfRange: 0.35,
  minVotes: 2,
  minBars: 15,
  confirmShare: 0.7,
  maxWidthAtr: 8,
  breakAtr: 0.3,
  outsideCloses: 2,
  edgePct: 0.2,
  maxLookback: 300,
};

export interface RangeSignal {
  i: number;
  t: number;
  kind: 'fadeLong' | 'fadeShort' | 'sweepHigh' | 'sweepLow' | 'breakUp' | 'breakDown';
  price: number;
  /** For fades and breakouts. */
  stop?: number;
  t1?: number;
  t2?: number;
  why: string;
}

export interface RangeStats {
  /** Statistics on the confirming bar. */
  adx: number;
  er: number;
  chop: number;
  vhf: number;
  votes: number;
  /** Mean-reversion tests on the box's closes (Stats tab): NaN when the box is too short. */
  hurst: number;
  adfP: number;
  halfLife: number;
  touchesHigh: number;
  touchesLow: number;
  midCrosses: number;
}

export interface RangeBox {
  /** First bar inside the range (the start point), the bar that confirmed it and the last bar inside (end point). */
  startI: number;
  confirmI: number;
  endI: number;
  startT: number;
  endT: number;
  hi: number;
  lo: number;
  mid: number;
  /** ATR on the confirming bar. */
  atr: number;
  /** Still running on the last bar. */
  active: boolean;
  end: 'active' | 'breakUp' | 'breakDown';
  /** 0–100: how clean the range is (votes, touches on both sides, mid crosses, Hurst, ADF, half-life). */
  quality: number;
  stats: RangeStats;
  signals: RangeSignal[];
}

export interface RangeResult {
  boxes: RangeBox[];
  /** Per bar: range votes (0–4), NaN in warm-up. */
  votes: number[];
  adx: number[];
  er: number[];
  chop: number[];
  vhf: number[];
}

const ok = (x: number) => x === x && Number.isFinite(x);

function toOhlcv(b: readonly RdBar[]): Ohlcv {
  const n = b.length;
  return { time: b.map((x) => x.t), open: b.map((x) => x.o), high: b.map((x) => x.h), low: b.map((x) => x.l), close: b.map((x) => x.c), volume: new Array<number>(n).fill(0), delta: new Array<number>(n).fill(0) };
}

/** Vertical Horizontal Filter: (highest close − lowest close) ÷ Σ|ΔC| over len. */
export function vhf(close: readonly number[], len: number): number[] {
  const n = close.length;
  const out = new Array<number>(n).fill(NaN);
  let noise = 0;
  for (let i = 1; i < n; i++) {
    noise += Math.abs(close[i] - close[i - 1]);
    if (i > len) noise -= Math.abs(close[i - len] - close[i - len - 1]);
    if (i >= len && noise > 0) {
      let hc = -Infinity;
      let lc = Infinity;
      for (let k = i - len + 1; k <= i; k++) {
        if (close[k] > hc) hc = close[k];
        if (close[k] < lc) lc = close[k];
      }
      out[i] = (hc - lc) / noise;
    }
  }
  return out;
}

/** Mean-reversion statistics of a list of closes (log prices). */
export function reversionStats(closes: readonly number[]): { hurst: number; adfP: number; halfLife: number } {
  const lp = closes.filter((c) => c > 0).map(Math.log);
  const H = lp.length >= 32 ? hurst(lp, Math.min(20, Math.floor(lp.length / 4))) : NaN;
  let p = NaN;
  let hl = NaN;
  if (lp.length >= 20) {
    try {
      p = adfTest(lp, 1).pApprox;
    } catch {
      p = NaN;
    }
    hl = halfLife(lp);
  }
  return { hurst: ok(H) ? H : NaN, adfP: ok(p) ? p : NaN, halfLife: Number.isFinite(hl) ? hl : NaN };
}

function grade(s: RangeStats, bars: number): number {
  let q = (Math.min(4, s.votes) / 4) * 25;
  q += (Math.min(2, s.touchesHigh) / 2) * 12.5 + (Math.min(2, s.touchesLow) / 2) * 12.5;
  q += (Math.min(3, s.midCrosses) / 3) * 15;
  if (ok(s.hurst)) q += s.hurst < 0.45 ? 15 : s.hurst < 0.5 ? 8 : 0;
  if (ok(s.adfP)) q += s.adfP < 0.05 ? 10 : s.adfP < 0.1 ? 6 : 0;
  if (ok(s.halfLife)) q += s.halfLife > 0 && s.halfLife < bars / 2 ? 10 : 0;
  return Math.round(Math.max(0, Math.min(100, q)));
}

/** Find every range in `bars` (closed bars, oldest first). */
export function detectRanges(bars: readonly RdBar[], opts: Partial<RangeOptions> = {}): RangeResult {
  const o: RangeOptions = { ...RANGE_DEFAULTS, ...opts };
  const n = bars.length;
  const d = toOhlcv(bars);
  const A = atr(d, o.atrLen);
  const adx = dmi(d, o.adxLen, o.adxLen).adx;
  const er = efficiencyRatio(d.close, o.erLen);
  const chop = choppiness(d, trueRange(d, true), o.chopLen);
  const vh = vhf(d.close, o.vhfLen);
  const votes = new Array<number>(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (!ok(adx[i]) || !ok(er[i]) || !ok(chop[i]) || !ok(vh[i])) continue;
    votes[i] = (adx[i] < o.adxRange ? 1 : 0) + (er[i] < o.erRange ? 1 : 0) + (chop[i] >= o.chopRange ? 1 : 0) + (vh[i] < o.vhfRange ? 1 : 0);
  }
  const boxes: RangeBox[] = [];
  let lastEnd = -1;
  let i = o.minBars - 1;
  while (i < n) {
    // ── Look for a confirmation on bar i ──
    const w0 = i - o.minBars + 1;
    if (w0 <= lastEnd || !ok(votes[i]) || !ok(A[i]) || A[i] <= 0) {
      i++;
      continue;
    }
    let rb = 0;
    let hi = -Infinity;
    let lo = Infinity;
    for (let k = w0; k <= i; k++) {
      if (votes[k] >= o.minVotes) rb++;
      if (bars[k].h > hi) hi = bars[k].h;
      if (bars[k].l < lo) lo = bars[k].l;
    }
    const a = A[i];
    if (rb / o.minBars < o.confirmShare || votes[i] < o.minVotes || hi - lo > o.maxWidthAtr * a || hi <= lo) {
      i++;
      continue;
    }
    // ── Start point: walk back while bars stayed inside the same box ──
    const tol = 0.1 * a;
    let start = w0;
    while (start - 1 > lastEnd && w0 - (start - 1) <= o.maxLookback && bars[start - 1].h <= hi + tol && bars[start - 1].l >= lo - tol) start--;
    const box: RangeBox = {
      startI: start,
      confirmI: i,
      endI: n - 1,
      startT: bars[start].t,
      endT: bars[n - 1].t,
      hi,
      lo,
      mid: (hi + lo) / 2,
      atr: a,
      active: true,
      end: 'active',
      quality: 0,
      stats: { adx: adx[i], er: er[i], chop: chop[i], vhf: vh[i], votes: votes[i], hurst: NaN, adfP: NaN, halfLife: NaN, touchesHigh: 0, touchesLow: 0, midCrosses: 0 },
      signals: [],
    };
    const W = hi - lo;
    const topZ = hi - o.edgePct * W;
    const botZ = lo + o.edgePct * W;
    // Touches / mid crosses from the start point up to the confirmation.
    let inTop = false;
    let inBot = false;
    let side = 0;
    const touch = (b: RdBar) => {
      const t = b.h >= topZ;
      const bt = b.l <= botZ;
      if (t && !inTop) box.stats.touchesHigh++;
      if (bt && !inBot) box.stats.touchesLow++;
      inTop = t;
      inBot = bt;
      const s = b.c > box.mid ? 1 : b.c < box.mid ? -1 : side;
      if (side && s && s !== side) box.stats.midCrosses++;
      if (s) side = s;
    };
    for (let k = start; k <= i; k++) touch(bars[k]);
    // ── Follow the range until it breaks ──
    let outside = 0;
    let outDir = 0;
    let lastFade = -Infinity;
    let k = i + 1;
    for (; k < n; k++) {
      const b = bars[k];
      const up = b.c > hi + o.breakAtr * a;
      const dn = b.c < lo - o.breakAtr * a;
      const dir = b.c > hi ? 1 : b.c < lo ? -1 : 0;
      outside = dir && dir === outDir ? outside + 1 : dir ? 1 : 0;
      outDir = dir;
      if (up || dn || outside >= o.outsideCloses) {
        const bu = up || (!dn && dir > 0);
        box.active = false;
        box.end = bu ? 'breakUp' : 'breakDown';
        box.endI = outside >= 2 && !up && !dn ? k - outside : k - 1;
        box.endT = bars[box.endI].t;
        box.signals.push({
          i: k,
          t: b.t,
          kind: bu ? 'breakUp' : 'breakDown',
          price: b.c,
          stop: box.mid,
          t1: bu ? hi + W : lo - W,
          why: `${bu ? 'Close above' : 'Close below'} the range ${bu ? 'high' : 'low'} (${up || dn ? `by > ${o.breakAtr} ATR` : `${outside} closes outside`}) · measured move = one box height`,
        });
        break;
      }
      touch(b);
      if (dir === 0) {
        if (b.h > hi) box.signals.push({ i: k, t: b.t, kind: 'sweepHigh', price: b.h, why: 'Wick above the range high, close back inside (stops taken)' });
        if (b.l < lo) box.signals.push({ i: k, t: b.t, kind: 'sweepLow', price: b.l, why: 'Wick below the range low, close back inside (stops taken)' });
      }
      // Range fade: rejection candle in an edge zone (one per 3 bars).
      if (k - lastFade >= 3 && dir === 0) {
        const body = Math.abs(b.c - b.o);
        const rngB = b.h - b.l || 1e-12;
        if (b.l <= botZ && b.c > b.o && b.c >= b.l + 0.5 * rngB && b.c < box.mid) {
          box.signals.push({ i: k, t: b.t, kind: 'fadeLong', price: b.c, stop: lo - 0.25 * a, t1: box.mid, t2: hi, why: `Bullish rejection in the bottom ${Math.round(o.edgePct * 100)}% of the range${body / rngB < 0.4 ? ' (long lower wick)' : ''}` });
          lastFade = k;
        } else if (b.h >= topZ && b.c < b.o && b.c <= b.h - 0.5 * rngB && b.c > box.mid) {
          box.signals.push({ i: k, t: b.t, kind: 'fadeShort', price: b.c, stop: hi + 0.25 * a, t1: box.mid, t2: lo, why: `Bearish rejection in the top ${Math.round(o.edgePct * 100)}% of the range${body / rngB < 0.4 ? ' (long upper wick)' : ''}` });
          lastFade = k;
        }
      }
    }
    const closes: number[] = [];
    for (let j = box.startI; j <= box.endI; j++) closes.push(bars[j].c);
    Object.assign(box.stats, reversionStats(closes));
    box.quality = grade(box.stats, box.endI - box.startI + 1);
    boxes.push(box);
    lastEnd = box.active ? n : Math.max(box.endI, k - 1);
    i = box.active ? n : k + 1;
  }
  return { boxes, votes, adx, er, chop, vhf: vh };
}

export interface FlowSig {
  ts: number;
  kind: 'ice' | 'stop';
  v: number;
  price: number;
}

export interface EdgeFlowMark {
  ts: number;
  price: number;
  side: 'top' | 'bottom';
  /** Stops run into an iceberg inside the edge zone = stops absorbed (bearish at the top, bullish at the bottom). */
  absorbed: boolean;
  stopV: number;
  iceV: number;
  why: string;
}

/**
 * Icebergs & Stops confluence inside a range's edge zones: a stop run toward the edge (buy stops at the top,
 * sell stops at the bottom) with an iceberg on the other side within `windowMs` = the stops were absorbed.
 */
export function edgeFlow(box: Pick<RangeBox, 'hi' | 'lo' | 'startT' | 'endT' | 'active'>, sig: readonly FlowSig[], edgePct = RANGE_DEFAULTS.edgePct, windowMs = 120_000, tfMs = 60_000): EdgeFlowMark[] {
  const W = box.hi - box.lo;
  if (!(W > 0)) return [];
  const topZ = box.hi - edgePct * W;
  const botZ = box.lo + edgePct * W;
  const pad = 0.1 * W;
  const t1 = box.active ? Infinity : box.endT + tfMs;
  const inside = sig.filter((x) => x.ts >= box.startT && x.ts <= t1 && x.price <= box.hi + pad && x.price >= box.lo - pad);
  const out: EdgeFlowMark[] = [];
  for (const s of inside) {
    if (s.kind !== 'stop') continue;
    const side = s.price >= topZ && s.v > 0 ? 'top' : s.price <= botZ && s.v < 0 ? 'bottom' : undefined;
    if (!side) continue;
    let iceV = 0;
    for (const x of inside) {
      if (x.kind !== 'ice' || Math.abs(x.ts - s.ts) > windowMs) continue;
      if (side === 'top' && x.v < 0 && x.price >= topZ) iceV += x.v;
      if (side === 'bottom' && x.v > 0 && x.price <= botZ) iceV += x.v;
    }
    const absorbed = iceV !== 0;
    out.push({
      ts: s.ts,
      price: s.price,
      side,
      absorbed,
      stopV: s.v,
      iceV,
      why: absorbed
        ? `${side === 'top' ? 'Buy' : 'Sell'} stops run into a hidden ${side === 'top' ? 'seller' : 'buyer'} at the range ${side === 'top' ? 'high' : 'low'}: stops absorbed`
        : `${side === 'top' ? 'Buy' : 'Sell'} stops run at the range ${side === 'top' ? 'high' : 'low'} (no iceberg seen)`,
    });
  }
  return out;
}
