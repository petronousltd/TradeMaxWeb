/**
 * Confirmation Entry (Pack 12, @vantegemtradinghub): market structure → auto Fibonacci premium / discount → a VALID
 * order block inside the zone → enter when price returns to the OB. Pure, closed candles only (no look-ahead: every
 * decision at bar i uses bars ≤ i).
 *
 *  1. Structure: swing pivots (length p, confirmed p bars later). Bearish after a close below the last swing low while
 *     the last swing high is lower than the one before (LH); bullish the mirror. Every such close is a BOS.
 *  2. Fib: bearish = 1.0 at the latest confirmed swing high, 0.0 at the lowest low since (updates as new lows form);
 *     premium = 0.5 → 1.0 (sell zone). Bullish = 0.0 at the latest swing low, 1.0 at the highest high since; discount =
 *     0.0 → 0.5 (buy zone). Level f = lo + f × (hi − lo) in both.
 *  3. Order block (bearish; bullish mirrors): the last up-close candle right before a down candle. VALID only when
 *     (a) FVG: a 3-candle gap high[j] < low[j−2] (≥ minFvgAtr × ATR) within the first fvgLook candles of the move;
 *     (b) BOS: the move closes below the most recent swing low (confirmed by the OB) within bosWindow candles, before
 *         trading back above the OB; (c) engulf: the next candle's range is bigger and its body closes below the OB's
 *     low (strict) or open (loose); (d) zone: at validation the OB sits in the premium (OB low ≥ the 0.5 level, or its
 *     50 % ≥ 0.5) of a bearish leg. Candidates passing two of (a)–(c) are kept with the failed rule (learning view).
 *  4. Entry: the first touch of the OB edge (or its 50 %) after validation; stop beyond the OB + bufAtr × ATR; TP2 = Fib
 *     0 of the leg (or a fixed R) — it follows the leg while the OB waits (a new lower low moves Fib 0), TP1 = the
 *     nearest swing low between (50 % off at TP1, stop to break-even); skipped when RR < minRR. Invalid when a close
 *     goes through the far side before the touch; expired after `expiry` candles.
 */

export interface CeBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface CeParams {
  pivot: number;
  /** BOS by a close (true) or a wick through the swing. */
  bosByClose: boolean;
  fvgLook: number;
  minFvgAtr: number;
  bosWindow: number;
  engulf: 'strict' | 'loose';
  /** Zone rule: the whole OB in premium / discount ('edge') or only its 50 % ('mid'). */
  inZone: 'edge' | 'mid';
  /** OB box from the candle's wick range, or its body only. */
  obBody: boolean;
  entry: 'edge' | 'mid';
  bufAtr: number;
  tpMode: 'fib0' | 'r';
  fixedR: number;
  minRR: number;
  /** Candles a valid OB waits for its touch. */
  expiry: number;
  /** Time exit after this many candles in the trade. */
  maxHold: number;
}

export const CE_DEFAULTS: CeParams = {
  pivot: 5,
  bosByClose: true,
  fvgLook: 3,
  minFvgAtr: 0.1,
  bosWindow: 20,
  engulf: 'strict',
  inZone: 'edge',
  obBody: false,
  entry: 'edge',
  bufAtr: 0.1,
  tpMode: 'fib0',
  fixedR: 3,
  minRR: 2,
  expiry: 100,
  maxHold: 100,
};

export interface CeSwing {
  kind: 'H' | 'L';
  i: number;
  /** Bar it is confirmed on (i + pivot). */
  conf: number;
  price: number;
}

export interface CeLeg {
  dir: 1 | -1;
  hi: number;
  lo: number;
  hiI: number;
  loI: number;
  /** Drawn by the user (it stays where it was drawn: no auto extension). */
  manual?: boolean;
}

export interface CeRunOpts {
  /** A Fib the user drew (bar indexes of its two points): used instead of the auto leg from its later point on. */
  drawn?: { dir: 1 | -1; hi: number; lo: number; hiI: number; loI: number };
}

export interface CeOutcome {
  r: number;
  how: 'tp2' | 'be' | 'sl' | 'time';
  exitI: number;
}

export type CeState = 'waiting' | 'entered' | 'invalid' | 'expired' | 'lowrr';

export interface CeOB {
  /** APA entry module: the order-block shift entry (default), an area of liquidity, or liquidity engineering. */
  module?: 'OB' | 'AOL' | 'LE';
  /** Short tag for the chart / alerts (AOL type, LE). */
  tag?: string;
  dir: 1 | -1;
  /** The OB candle and the bar the OB became valid (all rules known). */
  i: number;
  vI: number;
  top: number;
  bot: number;
  mid: number;
  checks: { fvg: boolean; bos: boolean; engulf: boolean; zone: boolean };
  valid: boolean;
  /** The first failed rule (candidates) or why it was not traded. */
  reason?: string;
  fvgI?: number;
  bosI?: number;
  bosPrice?: number;
  /** The Fib leg at validation (the zone and TP2 come from it). */
  leg?: CeLeg;
  state: CeState;
  stateI?: number;
  entry: number;
  stop: number;
  tp1?: number;
  tp2: number;
  rr: number;
  entryI?: number;
  fill?: number;
  outcome?: CeOutcome;
}

export interface CeResult {
  atr: number[];
  swings: CeSwing[];
  /** Trend per bar: 1 bullish, −1 bearish, 0 none yet. */
  trend: Int8Array;
  bos: Array<{ i: number; dir: 1 | -1; price: number; fromI: number }>;
  /** The Fib leg per bar (undefined while there is no trend). */
  legAt: (i: number) => CeLeg | undefined;
  obs: CeOB[];
}

/** Fib level f of a leg (lo + f × (hi − lo)); the 0.5 of 1.33967 → 1.33368 is 1.33667. */
export const ceFibLevel = (hi: number, lo: number, f: number) => lo + f * (hi - lo);
/** Reward ÷ risk: a 9-pip stop with a 34.9-pip target is 3.88. */
export const ceRR = (entry: number, stop: number, target: number) => Math.abs(target - entry) / Math.max(1e-12, Math.abs(entry - stop));

export function ceAtr(b: readonly CeBar[], n = 14): number[] {
  const out = new Array<number>(b.length).fill(NaN);
  let prev = NaN;
  let sum = 0;
  for (let i = 0; i < b.length; i++) {
    const tr = i ? Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c)) : b[i].h - b[i].l;
    if (i < n) {
      sum += tr;
      out[i] = prev = sum / (i + 1);
    } else out[i] = prev = (prev * (n - 1) + tr) / n;
  }
  return out;
}

export function ceSwings(b: readonly CeBar[], p: number): CeSwing[] {
  const out: CeSwing[] = [];
  for (let j = p; j + p < b.length; j++) {
    let hi = true, lo = true;
    for (let d = 1; d <= p && (hi || lo); d++) {
      if (!(b[j].h > b[j - d].h && b[j].h >= b[j + d].h)) hi = false;
      if (!(b[j].l < b[j - d].l && b[j].l <= b[j + d].l)) lo = false;
    }
    if (hi) out.push({ kind: 'H', i: j, conf: j + p, price: b[j].h });
    if (lo) out.push({ kind: 'L', i: j, conf: j + p, price: b[j].l });
  }
  return out;
}

export function runConfEntry(b: readonly CeBar[], p: CeParams = CE_DEFAULTS, opts: CeRunOpts = {}): CeResult {
  const n = b.length;
  const atr = ceAtr(b);
  const swings = ceSwings(b, p.pivot);
  const byConf = new Map<number, CeSwing[]>();
  for (const s of swings) {
    const a = byConf.get(s.conf) ?? [];
    a.push(s);
    byConf.set(s.conf, a);
  }

  // ── 1. Structure + the Fib leg per bar ──
  const trend = new Int8Array(n);
  const bos: CeResult['bos'] = [];
  const legHi = new Float64Array(n).fill(NaN), legLo = new Float64Array(n).fill(NaN);
  const legHiI = new Int32Array(n).fill(-1), legLoI = new Int32Array(n).fill(-1);
  /** Most recent confirmed swing low / high at each bar (for the OB's BOS reference). */
  const lastSLAt: Array<CeSwing | undefined> = new Array(n);
  const lastSHAt: Array<CeSwing | undefined> = new Array(n);
  let sh1: CeSwing | undefined, sh0: CeSwing | undefined, sl1: CeSwing | undefined, sl0: CeSwing | undefined;
  let slBroken = false, shBroken = false;
  let t = 0;
  let ext = NaN, extI = -1; // running low (bearish leg) / high (bullish leg) since the anchor
  for (let i = 0; i < n; i++) {
    for (const s of byConf.get(i) ?? []) {
      if (s.kind === 'H') {
        sh0 = sh1;
        sh1 = s;
        shBroken = false;
      } else {
        sl0 = sl1;
        sl1 = s;
        slBroken = false;
      }
    }
    lastSLAt[i] = sl1;
    lastSHAt[i] = sh1;
    const x = b[i];
    if (sl1 && !slBroken && (p.bosByClose ? x.c : x.l) < sl1.price) {
      slBroken = true;
      if (t === -1 || (sh1 && sh0 && sh1.price < sh0.price)) {
        t = -1;
        bos.push({ i, dir: -1, price: sl1.price, fromI: sl1.i });
      }
    }
    if (sh1 && !shBroken && (p.bosByClose ? x.c : x.h) > sh1.price) {
      shBroken = true;
      if (t === 1 || (sl1 && sl0 && sl1.price > sl0.price)) {
        t = 1;
        bos.push({ i, dir: 1, price: sh1.price, fromI: sh1.i });
      }
    }
    trend[i] = t;
    // The leg: bearish = latest swing high → lowest low since; bullish = latest swing low → highest high since.
    const anchor = t === -1 ? sh1 : t === 1 ? sl1 : undefined;
    if (!anchor) continue;
    if (extI < anchor.i || (i > 0 && trend[i - 1] !== t) || (i > 0 && (t === -1 ? legHiI[i - 1] : legLoI[i - 1]) !== anchor.i)) {
      ext = t === -1 ? Infinity : -Infinity;
      extI = anchor.i;
      for (let k = anchor.i; k <= i; k++)
        if (t === -1 ? b[k].l < ext : b[k].h > ext) {
          ext = t === -1 ? b[k].l : b[k].h;
          extI = k;
        }
    } else if (t === -1 ? x.l < ext : x.h > ext) {
      ext = t === -1 ? x.l : x.h;
      extI = i;
    }
    if (t === -1) {
      legHi[i] = anchor.price;
      legHiI[i] = anchor.i;
      legLo[i] = ext;
      legLoI[i] = extI;
    } else {
      legLo[i] = anchor.price;
      legLoI[i] = anchor.i;
      legHi[i] = ext;
      legHiI[i] = extI;
    }
  }
  const dr = opts.drawn && opts.drawn.hi > opts.drawn.lo ? opts.drawn : undefined;
  const drawnFrom = dr ? Math.max(dr.hiI, dr.loI) : Infinity;
  const legAt = (i: number): CeLeg | undefined =>
    dr && i >= drawnFrom && i < n
      ? { ...dr, manual: true }
      : i >= 0 && i < n && trend[i] && Number.isFinite(legHi[i]) && Number.isFinite(legLo[i]) && legHi[i] > legLo[i]
        ? { dir: trend[i] as 1 | -1, hi: legHi[i], lo: legLo[i], hiI: legHiI[i], loI: legLoI[i] }
        : undefined;

  // ── 2. Order blocks ──
  const obs: CeOB[] = [];
  for (let k = 1; k + 1 < n; k++) {
    for (const dir of [-1, 1] as const) {
      const o = b[k], nx = b[k + 1];
      // Bearish OB: the last up-close candle before a down candle; bullish: the last down-close before an up candle.
      if (dir === -1 ? !(o.c > o.o && nx.c < nx.o) : !(o.c < o.o && nx.c > nx.o)) continue;
      const range = o.h - o.l;
      const engulf = nx.h - nx.l > range && (dir === -1 ? nx.c < (p.engulf === 'strict' ? o.l : o.o) : nx.c > (p.engulf === 'strict' ? o.h : o.o));
      let fvgI: number | undefined;
      for (let j = k + 2; j < n && j <= k + 1 + p.fvgLook; j++) {
        const gap = dir === -1 ? b[j - 2].l - b[j].h : b[j].l - b[j - 2].h;
        if (gap > 0 && gap >= p.minFvgAtr * (atr[j] || 0)) {
          fvgI = j;
          break;
        }
      }
      const top = p.obBody ? Math.max(o.o, o.c) : o.h;
      const bot = p.obBody ? Math.min(o.o, o.c) : o.l;
      const ref = dir === -1 ? lastSLAt[k] : lastSHAt[k];
      let bosI: number | undefined;
      if (ref)
        for (let j = k + 1; j < n && j <= k + p.bosWindow; j++) {
          const x = b[j];
          if (dir === -1 ? x.h > o.h : x.l < o.l) break; // back through the OB before the break
          if (dir === -1 ? (p.bosByClose ? x.c : x.l) < ref.price : (p.bosByClose ? x.c : x.h) > ref.price) {
            bosI = j;
            break;
          }
        }
      const passed = Number(engulf) + Number(fvgI !== undefined) + Number(bosI !== undefined);
      if (passed < 2) continue;
      const vI = Math.max(k + 1, fvgI ?? k + 1, bosI ?? k + 1);
      if (vI >= n) continue;
      const leg = legAt(vI);
      const mid = (top + bot) / 2;
      let zone = false;
      if (leg && leg.dir === dir) {
        const half = ceFibLevel(leg.hi, leg.lo, 0.5);
        const eps = 0.05 * (atr[vI] || 0);
        zone =
          dir === -1
            ? (p.inZone === 'edge' ? bot >= half : mid >= half) && top <= leg.hi + eps
            : (p.inZone === 'edge' ? top <= half : mid <= half) && bot >= leg.lo - eps;
      }
      const checks = { fvg: fvgI !== undefined, bos: bosI !== undefined, engulf, zone };
      const valid = checks.fvg && checks.bos && checks.engulf && checks.zone;
      const reason = !checks.fvg ? 'no FVG' : !checks.bos ? 'no BOS' : !checks.engulf ? 'no engulf' : !checks.zone ? (dir === -1 ? 'not in premium' : 'not in discount') : undefined;
      const a = atr[vI] || 0;
      const entry = p.entry === 'mid' ? mid : dir === -1 ? bot : top;
      const stop = dir === -1 ? top + p.bufAtr * a : bot - p.bufAtr * a;
      const risk = Math.abs(entry - stop);
      const tp2 = p.tpMode === 'r' || !leg ? entry + dir * p.fixedR * risk : dir === -1 ? leg.lo : leg.hi;
      // TP1: the nearest confirmed swing between the entry (at least 0.5R away) and TP2.
      let tp1: number | undefined;
      for (const s of swings) {
        if (s.conf > vI || s.kind !== (dir === -1 ? 'L' : 'H')) continue;
        const dist = (entry - s.price) * -dir;
        if (dist >= 0.5 * risk && (s.price - tp2) * -dir > 0 && (tp1 === undefined || (s.price - tp1) * -dir < 0)) tp1 = s.price;
      }
      const rr = ceRR(entry, stop, tp2);
      const ob: CeOB = { dir, i: k, vI, top, bot, mid, checks, valid, reason, fvgI, bosI, bosPrice: ref?.price, leg, state: 'waiting', entry, stop, tp1, tp2, rr };
      if (valid && !((tp2 - entry) * dir > 0)) {
        ob.state = 'lowrr';
        ob.reason = 'target behind the entry';
      } else if (valid && rr < p.minRR) {
        ob.state = 'lowrr';
        ob.reason = `RR ${rr.toFixed(2)} < ${p.minRR}`;
      }
      if (valid && ob.state === 'waiting') track(ob);
      obs.push(ob);
    }
  }

  function track(ob: CeOB): void {
    ceTrack(b, ob, p);
  }

  return { atr, swings, trend, bos, legAt, obs };
}

/**
 * A setup's life after it became valid (bar ob.vI), in place: the first touch of `entry` (filled at the entry or a
 * better open) → `entered` with its outcome; a close through the far side (top for sells, bot for buys) → invalid;
 * no touch within p.expiry candles → expired. While it waits on a Fib-0 target, a new extreme moves the target.
 * Shared by the OB, AOL and LE setups (APA).
 */
export function ceTrack(b: readonly CeBar[], ob: CeOB, p: CeParams): void {
  const n = b.length;
  const set = (st: CeState, i: number, why: string) => {
    ob.state = st;
    ob.stateI = i;
    ob.reason = why;
  };
  const outcome = (e: number, fill: number): CeOutcome | undefined => {
    const d = ob.dir;
    const risk = Math.abs(fill - ob.stop);
    const R = (px: number) => ((px - fill) * d) / risk;
    // The entry candle can also reach the stop (it was trading into the zone): count that as a loss.
    if (d === -1 ? b[e].h >= ob.stop : b[e].l <= ob.stop) return { r: -1, how: 'sl', exitI: e };
    let stop = ob.stop;
    let half = 0;
    for (let k = e + 1; k < n && k <= e + p.maxHold; k++) {
      const x = b[k];
      if (d === -1 ? x.h >= stop : x.l <= stop) {
        const px = d === -1 ? Math.max(x.o, stop) : Math.min(x.o, stop);
        return half ? { r: half + 0.5 * R(px), how: 'be', exitI: k } : { r: R(px), how: 'sl', exitI: k };
      }
      if (ob.tp1 !== undefined && !half && (d === -1 ? x.l <= ob.tp1 : x.h >= ob.tp1)) {
        half = 0.5 * R(ob.tp1);
        stop = fill;
      }
      if (d === -1 ? x.l <= ob.tp2 : x.h >= ob.tp2) return { r: half ? half + 0.5 * R(ob.tp2) : R(ob.tp2), how: 'tp2', exitI: k };
    }
    const k = e + p.maxHold;
    if (k >= n) return undefined;
    return { r: half ? half + 0.5 * R(b[k].c) : R(b[k].c), how: 'time', exitI: k };
  };
  {
    const d = ob.dir;
    for (let i = ob.vI + 1; i < n; i++) {
      const x = b[i];
      if (i - ob.vI > p.expiry) return set('expired', i, 'not touched in time');
      // A close through the far side before the touch: invalid.
      if (d === -1 ? x.c > ob.top : x.c < ob.bot) return set('invalid', i, `closed through the ${ob.module === 'AOL' ? 'AOL' : ob.module === 'LE' ? 'FMD' : 'OB'}`);
      if (d === -1 ? x.h >= ob.entry : x.l <= ob.entry) {
        const fill = d === -1 ? Math.max(x.o, ob.entry) : Math.min(x.o, ob.entry);
        if (d === -1 ? fill >= ob.stop : fill <= ob.stop) return set('invalid', i, 'gapped through the stop');
        ob.state = 'entered';
        ob.stateI = i;
        ob.entryI = i;
        ob.fill = fill;
        ob.outcome = outcome(i, fill);
        return;
      }
      // While it waits, the leg keeps extending (a new lower low / higher high): the Fib — and Fib 0 = TP2 — follow it.
      if (p.tpMode === 'fib0' && !ob.leg?.manual && (d === -1 ? x.l < ob.tp2 : x.h > ob.tp2)) {
        ob.tp2 = d === -1 ? x.l : x.h;
        if (ob.leg) {
          if (d === -1) {
            ob.leg.lo = ob.tp2;
            ob.leg.loI = i;
          } else {
            ob.leg.hi = ob.tp2;
            ob.leg.hiI = i;
          }
        }
        ob.rr = ceRR(ob.entry, ob.stop, ob.tp2);
      }
    }
  }
}

/** Where `price` sits in a leg: 0 at the low, 1 at the high; premium above 0.5, discount below. */
export const ceLegPos = (leg: CeLeg, price: number) => (leg.hi > leg.lo ? (price - leg.lo) / (leg.hi - leg.lo) : 0.5);
