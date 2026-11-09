/**
 * DRT HH / LL — a dealing range drawn from market structure (higher highs / lower lows), with a higher-timeframe
 * HH / LL trend filter. A separate model next to the DRT in drt.ts (which is left unchanged); pure, no look-ahead.
 *
 *  - Swings: k-fractal highs / lows (known k bars after they print), each labelled against the previous one of its kind:
 *    HH / LH for highs, HL / LL for lows.
 *  - Long range: a new HH. The dealing range runs from the swing low that started the leg (the last swing low before
 *    the HH) to the HH; while price keeps making new highs before the pullback the DRH extends.
 *    Entry = a limit in the DISCOUNT on the pullback: the 25 / 50 / 75DRT counted back from the DRH (50 = equilibrium,
 *    75 = deep discount). Stop below the DRL (+ a small ATR buffer). Target = the DRH (the HH) or half a range beyond.
 *  - Short range: a new LL — the mirror (range from the last swing high before the LL down to the LL; sell the premium).
 *  - The setup ends on a close beyond the DRL / DRH (structure failed), when the opposite structure prints, or after
 *    `expiry` bars without a fill.
 *  - Higher timeframe: the chart's bars are grouped into `htf` × larger candles (e.g. 4h, 1D); on those COMPLETED
 *    candles the same 2-fractal swings give the trend: UP = last high a HH and last low a HL, DOWN = LH + LL, else
 *    MIXED. With HTF filters set, a long needs every HTF UP, a short every HTF DOWN.
 * Exits: stop, target, or a time stop after `maxHold` bars; a bar touching both counts as a loss. One position at a time.
 */
import { DrtBar, DrtDir, DrtRange, DrtTrade, drtAtr } from './drt';

export type SwingLabel = 'HH' | 'LH' | 'HL' | 'LL';

export interface HhLlSwing {
  i: number;
  p: number;
  kind: 'high' | 'low';
  label?: SwingLabel;
  /** Bar index at which the swing became known (i + k). */
  knownI: number;
}

export interface HhLlParams {
  /** Fractal strength of swings. */
  k: number;
  /** Pullback entry: 25 / 50 / 75 % of the range back from its end. */
  level: '25' | '50' | '75';
  /** Target: the range's end (the HH / LL) or half a range beyond it. */
  target: 'end' | 'ext';
  /** Stop buffer beyond the range origin in ATRs. */
  buf: number;
  /** Bars after the HH / LL is known that the pullback entry stays valid. */
  expiry: number;
  minAtr: number;
  maxAtr: number;
  maxHold: number;
  /** Higher timeframes as multiples of the chart's bar (e.g. [16] = 4h on 15m bars); every one must agree. [] = off. */
  htf: number[];
  /**
   * Exit on opposite structure: an open long is closed at the close of the bar where a new LL is confirmed (a short on
   * a new HH); the new opposite range can then be traded (HTF filter permitting).
   */
  exitOnFlip: boolean;
}

export const DEFAULT_HHLL: HhLlParams = { k: 3, level: '50', target: 'end', buf: 0.1, expiry: 30, minAtr: 1.5, maxAtr: 25, maxHold: 120, htf: [], exitOnFlip: false };

/** A DRT HH/LL trade; `exitWhy: 'structure'` = closed by the opposite structure (exitOnFlip). */
export interface HhLlTrade extends DrtTrade {
  exitWhy?: 'structure';
}

/**
 * The chart line an entry sits on. `level` is the pullback depth from the range's end (25 = shallow, 75 = deep); the
 * chart's DRT lines count up from the DRL, so a buy's shallow 25 % pullback is on the 75DRT and a sell's on the 25DRT.
 */
export function hhllEntryLine(dir: DrtDir, level: HhLlParams['level']): '25DRT' | '50DRT' | '75DRT' {
  if (level === '50') return '50DRT';
  const shallow = level === '25';
  return dir === 1 ? (shallow ? '75DRT' : '25DRT') : shallow ? '25DRT' : '75DRT';
}

export interface HhLlRange extends DrtRange {
  /** The structure that made the range: a new HH (long) or a new LL (short). */
  hhll: 'HH' | 'LL';
  /** HTF trend per filter at the confirmation bar (+1 up, −1 down, 0 mixed). */
  htfAt?: number[];
}

export interface HhLlResult {
  ranges: HhLlRange[];
  trades: DrtTrade[];
  swings: HhLlSwing[];
  expiry: number;
  /** HTF trend at the last bar per filter (+1 / −1 / 0). */
  htfNow: number[];
}

function isPivot(b: readonly DrtBar[], j: number, k: number): { h: boolean; l: boolean } {
  let h = true;
  let l = true;
  for (let d = 1; d <= k; d++) {
    if (!(b[j].h > b[j - d].h && b[j].h >= b[j + d].h)) h = false;
    if (!(b[j].l < b[j - d].l && b[j].l <= b[j + d].l)) l = false;
  }
  return { h, l };
}

/**
 * HTF HH / LL trend per chart bar: the bars grouped `mult` at a time (by time); on the completed HTF candles, 2-fractal
 * swings labelled HH / LH / HL / LL; UP (+1) = last high HH and last low HL, DOWN (−1) = LH and LL, else 0. Bar i
 * only sees HTF candles that closed before its own HTF candle started.
 */
export function htfHhLlTrend(b: readonly DrtBar[], mult: number): Int8Array {
  const out = new Int8Array(b.length);
  if (!(mult >= 2) || b.length < 3) return out;
  const gaps = b.slice(1, 200).map((x, i) => x.t - b[i].t).filter((x) => x > 0).sort((x, y) => x - y);
  const step = (gaps[Math.floor(gaps.length / 2)] ?? 1) * mult;
  const H: DrtBar[] = [];
  let cur: DrtBar | null = null;
  let key = NaN;
  let trend = 0;
  let lastH: { p: number; label?: SwingLabel } | undefined;
  let lastL: { p: number; label?: SwingLabel } | undefined;
  const closeHtf = () => {
    if (!cur) return;
    H.push(cur);
    const j = H.length - 3; // a 2-fractal is known 2 candles later
    if (j >= 2) {
      const pv = isPivot(H, j, 2);
      if (pv.h) lastH = { p: H[j].h, label: lastH ? (H[j].h > lastH.p ? 'HH' : 'LH') : undefined };
      if (pv.l) lastL = { p: H[j].l, label: lastL ? (H[j].l < lastL.p ? 'LL' : 'HL') : undefined };
      trend = lastH?.label === 'HH' && lastL?.label === 'HL' ? 1 : lastH?.label === 'LH' && lastL?.label === 'LL' ? -1 : 0;
    }
  };
  for (let i = 0; i < b.length; i++) {
    const g = Math.floor(b[i].t / step);
    if (g !== key) {
      closeHtf();
      key = g;
      cur = { ...b[i] };
    } else if (cur) {
      cur.h = Math.max(cur.h, b[i].h);
      cur.l = Math.min(cur.l, b[i].l);
      cur.c = b[i].c;
    }
    out[i] = trend;
  }
  return out;
}

/** Swings, ranges and trades over the bars. What is known at bar i depends only on bars[0..i]. */
export function runDrtHhLl(b: readonly DrtBar[], p: HhLlParams = DEFAULT_HHLL): HhLlResult {
  const n = b.length;
  const atr = drtAtr(b);
  const k = Math.max(1, Math.round(p.k));
  const f = p.level === '25' ? 0.25 : p.level === '75' ? 0.75 : 0.5;
  const htfs = p.htf.filter((m) => m >= 2).map((m) => htfHhLlTrend(b, m));
  const swings: HhLlSwing[] = [];
  const ranges: HhLlRange[] = [];
  const trades: DrtTrade[] = [];
  let lastHigh: HhLlSwing | undefined;
  let lastLow: HhLlSwing | undefined;
  let active: { r: HhLlRange; known: number } | null = null;
  let pos: DrtTrade | null = null;

  /** A new HH (long) / LL (short): the range from the leg's origin swing to it, extended to the extreme seen since. */
  const startRange = (dir: DrtDir, origin: HhLlSwing, i: number, endI: number): void => {
    let lo = Infinity;
    let hi = -Infinity;
    for (let x = origin.i; x <= i; x++) {
      lo = Math.min(lo, b[x].l);
      hi = Math.max(hi, b[x].h);
    }
    // The leg's origin is the range's far end.
    if (dir === 1) lo = origin.p;
    else hi = origin.p;
    const h = hi - lo;
    const A = atr[i];
    const buf = p.buf * (Number.isFinite(A) ? A : 0);
    const r: HhLlRange = {
      dir,
      profile: 'continuation',
      hhll: dir === 1 ? 'HH' : 'LL',
      sweepI: endI,
      originI: origin.i,
      defI: i,
      lo,
      hi,
      raided: NaN,
      entry: dir === 1 ? hi - f * h : lo + f * h,
      stop: dir === 1 ? lo - buf : hi + buf,
      target: p.target === 'end' ? (dir === 1 ? hi : lo) : dir === 1 ? hi + 0.5 * h : lo - 0.5 * h,
      htfAt: htfs.length ? htfs.map((x) => x[i]) : undefined,
    };
    if (active && active.r.fillI === undefined && !active.r.dead) active.r.dead = 'expired';
    // Exit on opposite structure: close the open trade at this bar's close (the swing is known now, nothing ahead).
    const open = pos as HhLlTrade | null;
    if (p.exitOnFlip && open && open.dir !== dir && i > open.i) {
      const risk = Math.abs(open.entry - open.stop);
      Object.assign(open, { exitI: i, exit: b[i].c, r: ((b[i].c - open.entry) * open.dir) / risk, how: 'time', exitWhy: 'structure' });
      pos = null;
    }
    ranges.push(r);
    // Price already closed back beyond the range's origin by the time the swing is known: the structure failed.
    if (dir === 1 ? b[i].c < lo : b[i].c > hi) {
      r.dead = 'range broken';
      active = null;
      return;
    }
    active = { r, known: i };
  };

  for (let i = 0; i < n; i++) {
    const bar = b[i];
    const A = atr[i];
    // 1. Manage the open position.
    const held = pos as DrtTrade | null;
    if (held && i > held.i) {
      const t = held;
      const hitStop = t.dir === 1 ? bar.l <= t.stop : bar.h >= t.stop;
      const hitTgt = t.dir === 1 ? bar.h >= t.target : bar.l <= t.target;
      const risk = Math.abs(t.entry - t.stop);
      if (hitStop || hitTgt) {
        const px = hitStop ? (t.dir === 1 ? Math.min(t.stop, bar.o) : Math.max(t.stop, bar.o)) : t.target;
        Object.assign(t, { exitI: i, exit: px, r: ((px - t.entry) * t.dir) / risk, how: hitStop ? 'stop' : 'target' });
        pos = null;
      } else if (i - t.i >= p.maxHold) {
        Object.assign(t, { exitI: i, exit: bar.c, r: ((bar.c - t.entry) * t.dir) / risk, how: 'time' });
        pos = null;
      }
    }

    // 2. The active range: extend, fill on the pullback, or end.
    const act = active as { r: HhLlRange; known: number } | null;
    if (act && i > act.known) {
      const r = act.r;
      const d = r.dir;
      if (d === 1 ? bar.h > r.hi : bar.l < r.lo) {
        // New extreme before the pullback: the range end moves (no fill on that bar).
        if (d === 1) r.hi = bar.h;
        else r.lo = bar.l;
      } else {
        const h = r.hi - r.lo;
        const buf = p.buf * (Number.isFinite(A) ? A : 0);
        r.entry = d === 1 ? r.hi - f * h : r.lo + f * h;
        r.stop = d === 1 ? r.lo - buf : r.hi + buf;
        r.target = p.target === 'end' ? (d === 1 ? r.hi : r.lo) : d === 1 ? r.hi + 0.5 * h : r.lo - 0.5 * h;
        if (d === 1 ? bar.c < r.lo : bar.c > r.hi) {
          r.dead = 'range broken';
          active = null;
        } else if (d === 1 ? bar.l <= r.entry : bar.h >= r.entry) {
          active = null;
          const htfOk = !r.htfAt || r.htfAt.every((v) => v === d);
          if (!Number.isFinite(A) || h < p.minAtr * A || h > p.maxAtr * A || !htfOk) r.dead = 'expired';
          else if (pos) r.dead = 'in a position';
          else {
            const fill = d === 1 ? Math.min(r.entry, bar.o) : Math.max(r.entry, bar.o);
            if ((fill - r.stop) * d <= 0) r.dead = 'range broken';
            else {
              r.fillI = i;
              r.fill = fill;
              const t: DrtTrade = { dir: d, i, entry: fill, stop: r.stop, target: r.target, exitI: i, exit: fill, r: 0, how: 'open', range: r };
              trades.push(t);
              pos = t;
              if (d === 1 ? bar.l <= r.stop : bar.h >= r.stop) {
                Object.assign(t, { exitI: i, exit: r.stop, r: -1, how: 'stop' });
                pos = null;
              }
            }
          }
        } else if (i - act.known >= p.expiry) {
          r.dead = 'expired';
          active = null;
        }
      }
    }

    // 3. Swings confirmed at this bar (bar j = i − k) and the structure they make.
    const j = i - k;
    if (j >= k) {
      const pv = isPivot(b, j, k);
      if (pv.l) {
        const s: HhLlSwing = { i: j, p: b[j].l, kind: 'low', knownI: i, label: lastLow ? (b[j].l < lastLow.p ? 'LL' : 'HL') : undefined };
        swings.push(s);
        if (s.label === 'LL' && lastHigh && lastHigh.i < j) startRange(-1, lastHigh, i, j);
        lastLow = s;
      }
      if (pv.h) {
        const s: HhLlSwing = { i: j, p: b[j].h, kind: 'high', knownI: i, label: lastHigh ? (b[j].h > lastHigh.p ? 'HH' : 'LH') : undefined };
        swings.push(s);
        if (s.label === 'HH' && lastLow && lastLow.i < j) startRange(1, lastLow, i, j);
        lastHigh = s;
      }
    }
  }
  return { ranges, trades, swings, expiry: p.expiry, htfNow: htfs.map((h) => h[n - 1] ?? 0) };
}

/** True when a range's HTF filters do not all point its way (its pullback will not trigger an entry). */
export function hhllHtfBlocked(r: Pick<HhLlRange, 'dir' | 'htfAt'>): boolean {
  return !!r.htfAt && r.htfAt.some((v) => v !== r.dir);
}

/** HTF multiples for a chart timeframe: 4h and / or 1D as multiples of `tfMs` (only those at least 2× larger). */
export function hhllHtfMults(tfMs: number, which: 'off' | '4h' | '1d' | 'both'): number[] {
  const want = which === '4h' ? [14_400_000] : which === '1d' ? [86_400_000] : which === 'both' ? [14_400_000, 86_400_000] : [];
  return want.filter((ms) => tfMs > 0 && ms >= 2 * tfMs).map((ms) => Math.round(ms / tfMs));
}
