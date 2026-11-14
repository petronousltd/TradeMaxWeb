/**
 * MSNR Levels — Malaysian Support & Resistance, all 8 level types, from the user's "Pack 11" spec (an educational
 * explainer series; frames + written spec). Pure: the chart layer (src/ui/msnrMount.ts), the scanner, the tests and
 * the study use it. Nothing is traded.
 *
 * The core MSNR rule: EXACT LEVELS FROM CANDLE OPENS AND CLOSES — "close / open · not the wick". Every level is a
 * single price line (never a zone).
 *
 *  Swings: confirmed pivots (`pivot` bars each side, known `pivot` bars late). A swing high's BODY LEVEL is the junction
 *  of the last bullish candle and the first bearish candle at the peak, max(bull close, bear open) (or the bull close
 *  only); without such a pair, the peak candle's body top. Swing lows mirror it.
 *  1. Classic A (resistance): a later swing high tops within eqTol × ATR of an earlier swing high's body level, with a
 *     swing low between and no close above the level in between → line at the first peak's body level.
 *  2. Classic V (support): the mirror on swing lows.
 *  3. QML: high H1, low L1, higher high H2, then a close below L1 (the MSS) before H2 is exceeded → QML = H1's body
 *     level (sell), MSS = L1; the QM box spans H2 down to the QML. Buy = the mirror (lower low, close above the high).
 *  4. RBS: a swing high's body level, then a candle CLOSES above it (+ breakTol) → the old resistance is support.
 *  5. SBR: a swing low's body level, then a close below it → the old support is resistance.
 *  6. OCL: open = the previous close (within oclTol × ATR) where a move starts — the next body ≥ oclImpulse × ATR
 *     ('impulse', default), or the candle colour changes ('turn'), or every junction ('none').
 *  7. Trendline: through the last two body-based swing highs (falling) or swing lows (rising), extended; touches,
 *     the 3rd touch = signal, a close through it = BREAK.
 *  8. CE W 50%: a candle sweeps the last swing low (high) with its wick and closes back above (below) it, wick ≥
 *     ceMinWick × body → line at the wick's 50 % ((body bottom + low) ÷ 2), with the swept level. Any timeframe:
 *     the chart layer runs it on 1H / 4H candles and projects it.
 *  Lifecycle (all): fresh → tested (first wick touch within touchTol × ATR) → broken (a BODY close through it by more than
 *  breakTol × ATR). Rejection = a touch + a close back on the level's side with a body ≥ 40 % of the candle → ▲ BUY /
 *  ▼ SELL. Confluence: active levels of two or more types within eqTol × ATR of each other.
 */

export interface MsnrBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export type MsnrType = 'A' | 'V' | 'QML' | 'RBS' | 'SBR' | 'OCL' | 'TL' | 'CE';
export const MSNR_TYPES: MsnrType[] = ['A', 'V', 'QML', 'RBS', 'SBR', 'OCL', 'TL', 'CE'];
export const MSNR_NAMES: Record<MsnrType, string> = { A: 'A-Level', V: 'V-Level', QML: 'QML', RBS: 'RBS', SBR: 'SBR', OCL: 'OCL', TL: 'Trendline', CE: 'Wick 50%' };
export const MSNR_COLORS: Record<MsnrType, string> = { A: '#ff5c8a', V: '#a78bfa', QML: '#5eead4', RBS: '#4ade80', SBR: '#fde047', OCL: '#c084fc', TL: '#38bdf8', CE: '#f43f5e' };

export interface MsnrParams {
  pivot: number;
  /** Body level of a swing high: max(bull close, bear open) ('junction') or the bull close only ('close'). */
  bodyMode: 'junction' | 'close';
  /** Tolerances, × ATR 14. */
  eqTol: number;
  touchTol: number;
  breakTol: number;
  /** A / V: how many earlier swings to look back at for the matching peak. */
  avLookback: number;
  qmlMssClose: boolean;
  oclTol: number;
  oclMode: 'impulse' | 'turn' | 'none';
  oclImpulse: number;
  ceMinWick: number;
  /** Rejection: the candle body ≥ this share of its range. */
  rejectBody: number;
  /** Levels older than this many bars are dropped. */
  lookback: number;
  types: Record<MsnrType, boolean>;
}

export const MSNR_DEFAULTS: MsnrParams = {
  pivot: 5,
  bodyMode: 'junction',
  eqTol: 0.25,
  touchTol: 0.1,
  breakTol: 0.1,
  avLookback: 8,
  qmlMssClose: true,
  oclTol: 0.02,
  oclMode: 'impulse',
  oclImpulse: 1.5,
  ceMinWick: 1.5,
  rejectBody: 0.4,
  lookback: 500,
  types: { A: true, V: true, QML: true, RBS: true, SBR: true, OCL: true, TL: true, CE: true },
};

export interface MsnrSwing {
  kind: 'H' | 'L';
  /** Pivot bar and the bar it is confirmed on. */
  i: number;
  conf: number;
  wick: number;
  body: number;
}

export interface MsnrSignal {
  i: number;
  /** 1 = BUY, −1 = SELL. */
  dir: 1 | -1;
  kind: 'reject' | 'touch3' | 'break' | 'retest';
  price: number;
}

export interface MsnrLevel {
  type: MsnrType;
  /** 1 = support (look for buys), −1 = resistance (look for sells). */
  side: 1 | -1;
  price: number;
  /** Bar the line is drawn from, and the bar it becomes valid (confirmed). */
  i0: number;
  iAct: number;
  state: 'fresh' | 'tested' | 'broken';
  touches: number[];
  iBroken?: number;
  signals: MsnrSignal[];
  /** Type extras for drawing. */
  peaks?: number[];
  qm?: { h1: number; l1: number; h2: number; mss: number; mssPrice: number; head: number };
  swept?: number;
  /** Trendline: price at bar i = price + slope × (i − i0). */
  slope?: number;
  anchors?: Array<{ i: number; p: number }>;
  /** HTF source label (CE on 1H / 4H). */
  tfLabel?: string;
}

export interface MsnrResult {
  swings: MsnrSwing[];
  levels: MsnrLevel[];
  atr: number[];
}

const nz = (x: number, y: number) => (Number.isFinite(x) ? x : y);

export function msnrAtr(b: readonly MsnrBar[], n = 14): number[] {
  const out = new Array<number>(b.length).fill(NaN);
  let prev = NaN;
  let sum = 0;
  for (let i = 0; i < b.length; i++) {
    const tr = i ? Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c)) : b[i].h - b[i].l;
    if (i < n) {
      sum += tr;
      if (i === n - 1) out[i] = prev = sum / n;
    } else out[i] = prev = (prev * (n - 1) + tr) / n;
  }
  // Before the first full ATR: the running mean of the ranges.
  let run = 0;
  for (let i = 0; i < Math.min(n - 1, b.length); i++) {
    run += b[i].h - b[i].l;
    out[i] = run / (i + 1);
  }
  return out;
}

const bull = (b: MsnrBar) => b.c > b.o;
const bear = (b: MsnrBar) => b.c < b.o;

/** Body level of a swing high at bar p: the bull-close / bear-open junction at the peak (else the body top). */
export function highBodyLevel(b: readonly MsnrBar[], p: number, mode: MsnrParams['bodyMode'] = 'junction'): number {
  const pair = (k: number) => k >= 0 && k + 1 < b.length && bull(b[k]) && bear(b[k + 1]);
  const k = pair(p) ? p : pair(p - 1) ? p - 1 : -1;
  if (k >= 0) return mode === 'close' ? b[k].c : Math.max(b[k].c, b[k + 1].o);
  return Math.max(b[p].o, b[p].c);
}

/** Body level of a swing low at bar p: the bear-close / bull-open junction at the trough (else the body bottom). */
export function lowBodyLevel(b: readonly MsnrBar[], p: number, mode: MsnrParams['bodyMode'] = 'junction'): number {
  const pair = (k: number) => k >= 0 && k + 1 < b.length && bear(b[k]) && bull(b[k + 1]);
  const k = pair(p) ? p : pair(p - 1) ? p - 1 : -1;
  if (k >= 0) return mode === 'close' ? b[k].c : Math.min(b[k].c, b[k + 1].o);
  return Math.min(b[p].o, b[p].c);
}

/** Confirmed swings: strictly above (below) the `len` bars before, not exceeded by the `len` bars after. */
export function msnrSwings(b: readonly MsnrBar[], len: number, mode: MsnrParams['bodyMode'] = 'junction'): MsnrSwing[] {
  const out: MsnrSwing[] = [];
  for (let p = len; p + len < b.length; p++) {
    let hi = true, lo = true;
    for (let d = 1; d <= len && (hi || lo); d++) {
      if (!(b[p].h > b[p - d].h && b[p].h >= b[p + d].h)) hi = false;
      if (!(b[p].l < b[p - d].l && b[p].l <= b[p + d].l)) lo = false;
    }
    if (hi) out.push({ kind: 'H', i: p, conf: p + len, wick: b[p].h, body: highBodyLevel(b, p, mode) });
    if (lo) out.push({ kind: 'L', i: p, conf: p + len, wick: b[p].l, body: lowBodyLevel(b, p, mode) });
  }
  return out;
}

/** Fresh → tested → broken, and the rejection signals, of one level from its activation bar. */
function lifecycle(L: MsnrLevel, b: readonly MsnrBar[], atr: readonly number[], p: MsnrParams): void {
  const a = nz(atr[L.iAct], nz(atr[atr.length - 1], 0));
  const touch = p.touchTol * a;
  const brk = p.breakTol * a;
  const at = (i: number) => L.price + (L.slope ?? 0) * (i - L.i0);
  // Trendline touch EVENTS: consecutive touching bars are one touch (the anchors are touches 1 and 2).
  let events = L.anchors?.length ?? 0;
  let prevTouched = false;
  let fired = false;
  for (let i = L.iAct + 1; i < b.length; i++) {
    const x = b[i];
    const lv = at(i);
    const broken = L.side === 1 ? x.c < lv - brk && Math.min(x.o, x.c) < lv - brk : x.c > lv + brk && Math.max(x.o, x.c) > lv + brk;
    const touched = L.side === 1 ? x.l <= lv + touch : x.h >= lv - touch;
    if (broken) {
      L.state = 'broken';
      L.iBroken = i;
      if (L.type === 'TL') L.signals.push({ i, dir: L.side === 1 ? -1 : 1, kind: 'break', price: x.c });
      return;
    }
    if (!touched) {
      prevTouched = false;
      continue;
    }
    if (!prevTouched) events++;
    prevTouched = true;
    L.touches.push(i);
    if (L.state === 'fresh') L.state = 'tested';
    const range = x.h - x.l;
    const bodyOk = range > 0 && Math.abs(x.c - x.o) >= p.rejectBody * range;
    const back = L.side === 1 ? x.c > lv && x.c > x.o : x.c < lv && x.c < x.o;
    if (L.type === 'TL') {
      // The 3rd touch: the first bar of that touch that reacts off the line (rejection under a falling line,
      // bounce above a rising one).
      if (!fired && events === 3 && back) {
        L.signals.push({ i, dir: L.side, kind: 'touch3', price: lv });
        fired = true;
      }
      continue;
    }
    if (back && bodyOk) L.signals.push({ i, dir: L.side, kind: (L.type === 'RBS' || L.type === 'SBR') && L.signals.length === 0 ? 'retest' : 'reject', price: lv });
  }
}

/** All 8 MSNR level types on `b` (closed candles). */
export function runMsnr(b: readonly MsnrBar[], p: MsnrParams = MSNR_DEFAULTS): MsnrResult {
  const atr = msnrAtr(b);
  const sw = msnrSwings(b, p.pivot, p.bodyMode);
  const H = sw.filter((s) => s.kind === 'H');
  const Lw = sw.filter((s) => s.kind === 'L');
  const levels: MsnrLevel[] = [];
  const n = b.length;
  const from = Math.max(0, n - p.lookback);
  const mk = (type: MsnrType, side: 1 | -1, price: number, i0: number, iAct: number, extra: Partial<MsnrLevel> = {}): MsnrLevel => ({ type, side, price, i0, iAct, state: 'fresh', touches: [], signals: [], ...extra });
  const closesAbove = (lv: number, i0: number, i1: number) => {
    for (let k = i0; k <= i1; k++) if (b[k].c > lv) return true;
    return false;
  };
  const closesBelow = (lv: number, i0: number, i1: number) => {
    for (let k = i0; k <= i1; k++) if (b[k].c < lv) return true;
    return false;
  };

  // 1–2. Classic A / V.
  if (p.types.A)
    for (let k = 1; k < H.length; k++) {
      const h2 = H[k];
      const tol = p.eqTol * nz(atr[h2.i], 0);
      for (let m = k - 1; m >= Math.max(0, k - p.avLookback); m--) {
        const h1 = H[m];
        if (Math.abs(h2.wick - h1.body) > tol && Math.abs(h2.body - h1.body) > tol) continue;
        if (!Lw.some((s) => s.i > h1.i && s.i < h2.i)) continue; // a pullback between
        if (closesAbove(h1.body + tol, h1.i + 1, h2.i - 1)) continue; // not broken in between
        levels.push(mk('A', -1, h1.body, h1.i, h2.conf, { peaks: [h1.i, h2.i] }));
        break;
      }
    }
  if (p.types.V)
    for (let k = 1; k < Lw.length; k++) {
      const l2 = Lw[k];
      const tol = p.eqTol * nz(atr[l2.i], 0);
      for (let m = k - 1; m >= Math.max(0, k - p.avLookback); m--) {
        const l1 = Lw[m];
        if (Math.abs(l2.wick - l1.body) > tol && Math.abs(l2.body - l1.body) > tol) continue;
        if (!H.some((s) => s.i > l1.i && s.i < l2.i)) continue;
        if (closesBelow(l1.body - tol, l1.i + 1, l2.i - 1)) continue;
        levels.push(mk('V', 1, l1.body, l1.i, l2.conf, { peaks: [l1.i, l2.i] }));
        break;
      }
    }

  // 3. QML. Sell: H1, L1, H2 > H1, then a close below L1 before H2 is exceeded. Buy: the mirror.
  if (p.types.QML) {
    const seq = [...sw].sort((x, y) => x.i - y.i);
    for (let k = 2; k < seq.length; k++) {
      const s2 = seq[k], s1 = seq[k - 1], s0 = seq[k - 2];
      if (s2.kind === 'H' && s1.kind === 'L' && s0.kind === 'H' && s2.wick > s0.wick) {
        for (let i = s2.conf; i < n; i++) {
          if (b[i].h > s2.wick) break;
          if (p.qmlMssClose ? b[i].c < s1.wick : b[i].l < s1.wick) {
            levels.push(mk('QML', -1, s0.body, s0.i, i, { qm: { h1: s0.i, l1: s1.i, h2: s2.i, mss: i, mssPrice: s1.wick, head: s2.wick } }));
            break;
          }
        }
      }
      if (s2.kind === 'L' && s1.kind === 'H' && s0.kind === 'L' && s2.wick < s0.wick) {
        for (let i = s2.conf; i < n; i++) {
          if (b[i].l < s2.wick) break;
          if (p.qmlMssClose ? b[i].c > s1.wick : b[i].h > s1.wick) {
            levels.push(mk('QML', 1, s0.body, s0.i, i, { qm: { h1: s0.i, l1: s1.i, h2: s2.i, mss: i, mssPrice: s1.wick, head: s2.wick } }));
            break;
          }
        }
      }
    }
  }

  // 4–5. RBS / SBR: a close through a swing body level flips it.
  if (p.types.RBS)
    for (const s of H) {
      const brk = p.breakTol * nz(atr[s.i], 0);
      for (let i = s.conf; i < n; i++)
        if (b[i].c > s.body + brk) {
          levels.push(mk('RBS', 1, s.body, s.i, i));
          break;
        }
    }
  if (p.types.SBR)
    for (const s of Lw) {
      const brk = p.breakTol * nz(atr[s.i], 0);
      for (let i = s.conf; i < n; i++)
        if (b[i].c < s.body - brk) {
          levels.push(mk('SBR', -1, s.body, s.i, i));
          break;
        }
    }

  // 6. OCL: open = the previous close where a move starts.
  if (p.types.OCL)
    for (let i = Math.max(1, from); i < n; i++) {
      const a = nz(atr[i - 1], 0);
      if (!(a > 0) || Math.abs(b[i].o - b[i - 1].c) > p.oclTol * a) continue;
      const body = Math.abs(b[i].c - b[i].o);
      const turn = (bull(b[i - 1]) && bear(b[i])) || (bear(b[i - 1]) && bull(b[i]));
      const ok = p.oclMode === 'none' ? body > 0 : p.oclMode === 'turn' ? turn && body >= 0.75 * a : body >= p.oclImpulse * a;
      if (!ok) continue;
      levels.push(mk('OCL', bull(b[i]) ? 1 : -1, b[i - 1].c, i - 1, i));
    }

  // 7. Trendlines through the last two body-based swings: falling highs → resistance, rising lows → support.
  if (p.types.TL) {
    const line = (ss: MsnrSwing[], side: 1 | -1) => {
      for (let k = 1; k < ss.length; k++) {
        const s1 = ss[k - 1], s2 = ss[k];
        if (side === -1 ? !(s2.body < s1.body) : !(s2.body > s1.body)) continue;
        const slope = (s2.body - s1.body) / (s2.i - s1.i);
        levels.push(mk('TL', side, s1.body, s1.i, s2.conf, { slope, anchors: [{ i: s1.i, p: s1.body }, { i: s2.i, p: s2.body }] }));
      }
    };
    line(H, -1);
    line(Lw, 1);
  }

  // 8. CE W 50%: a sweep of the last confirmed swing with a long wick, closing back inside.
  if (p.types.CE) {
    let hk = -1, lk = -1;
    for (let i = Math.max(1, from); i < n; i++) {
      while (hk + 1 < H.length && H[hk + 1].conf < i) hk++;
      while (lk + 1 < Lw.length && Lw[lk + 1].conf < i) lk++;
      const x = b[i];
      const body = Math.abs(x.c - x.o);
      const bot = Math.min(x.o, x.c), top = Math.max(x.o, x.c);
      const sl = lk >= 0 ? Lw[lk].wick : NaN;
      const sh = hk >= 0 ? H[hk].wick : NaN;
      if (Number.isFinite(sl) && x.l < sl && x.c > sl && bot - x.l >= p.ceMinWick * Math.max(body, 1e-12))
        levels.push(mk('CE', 1, (bot + x.l) / 2, i, i, { swept: sl }));
      if (Number.isFinite(sh) && x.h > sh && x.c < sh && x.h - top >= p.ceMinWick * Math.max(body, 1e-12))
        levels.push(mk('CE', -1, (top + x.h) / 2, i, i, { swept: sh }));
    }
  }

  const kept = levels.filter((L) => L.iAct >= from && L.iAct < n);
  for (const L of kept) lifecycle(L, b, atr, p);
  kept.sort((x, y) => x.iAct - y.iAct);
  return { swings: sw, levels: kept, atr };
}

/** A line's price at bar i (trendlines slope). */
export const msnrPriceAt = (L: MsnrLevel, i: number) => L.price + (L.slope ?? 0) * (i - L.i0);

/** The newest `max` levels of each type that are still active (not broken), at the last bar. */
export function msnrActive(levels: readonly MsnrLevel[], max = 5, freshOnly = false): MsnrLevel[] {
  const out: MsnrLevel[] = [];
  for (const t of MSNR_TYPES) {
    const ls = levels.filter((L) => L.type === t && L.state !== 'broken' && (!freshOnly || L.state === 'fresh'));
    if (t === 'TL') {
      // The newest falling (resistance) and newest rising (support) line.
      for (const side of [-1, 1] as const) {
        const last = ls.filter((L) => L.side === side).pop();
        if (last) out.push(last);
      }
    } else out.push(...ls.slice(-max));
  }
  return out;
}

/** Confluence: active levels of two or more TYPES within `tol` (price) of each other at bar i. */
export function msnrConfluence(active: readonly MsnrLevel[], i: number, tol: number): Array<{ price: number; types: MsnrType[]; levels: MsnrLevel[] }> {
  const pts = active.map((L) => ({ L, p: msnrPriceAt(L, i) })).sort((a, b) => a.p - b.p);
  const out: Array<{ price: number; types: MsnrType[]; levels: MsnrLevel[] }> = [];
  let k = 0;
  while (k < pts.length) {
    let j = k;
    while (j + 1 < pts.length && pts[j + 1].p - pts[k].p <= tol) j++;
    const grp = pts.slice(k, j + 1);
    const types = [...new Set(grp.map((g) => g.L.type))];
    if (types.length >= 2) out.push({ price: grp.reduce((a, g) => a + g.p, 0) / grp.length, types, levels: grp.map((g) => g.L) });
    k = j + 1;
  }
  return out;
}

/** Nearest active level above and below `price` at bar i (the dashboard). */
export function msnrNearest(active: readonly MsnrLevel[], i: number, price: number): { above?: { L: MsnrLevel; p: number }; below?: { L: MsnrLevel; p: number } } {
  let above: { L: MsnrLevel; p: number } | undefined, below: { L: MsnrLevel; p: number } | undefined;
  for (const L of active) {
    const p = msnrPriceAt(L, i);
    if (p >= price && (!above || p < above.p)) above = { L, p };
    if (p < price && (!below || p > below.p)) below = { L, p };
  }
  return { above, below };
}
