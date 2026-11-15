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
  /** RBS / SBR flip: a close beyond the swing body level by more than this (× ATR; the guide: any close = 0). */
  flipTol: number;
  oclTol: number;
  /** OCL filter: colour change AND impulse ('both', the guide's default), either one, impulse only, colour change only, none. */
  oclMode: 'both' | 'either' | 'impulse' | 'turn' | 'none';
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
  touchTol: 0.05,
  breakTol: 0.1,
  avLookback: 8,
  qmlMssClose: true,
  flipTol: 0,
  oclTol: 0.02,
  oclMode: 'both',
  oclImpulse: 1.0,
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
  /** On the level's first touch (the level was still fresh). */
  fresh?: boolean;
  /** Other level TYPES active at the same price on that bar (confluence). */
  conf?: MsnrType[];
  /** Trendline 3rd touch landing on another MSNR level: ★ "strong setup". */
  strong?: boolean;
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
  /** RBS / SBR: bar of the first retest ("now support" / "now resistance" appears there). */
  retestI?: number;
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
    if (back && bodyOk) {
      const first = (L.type === 'RBS' || L.type === 'SBR') && L.signals.length === 0;
      if (first) L.retestI = i;
      L.signals.push({ i, dir: L.side, kind: first ? 'retest' : 'reject', price: lv, fresh: events === 1 });
    }
  }
}

/** Is level L in force at bar i (active and not yet broken)? */
const liveAt = (L: MsnrLevel, i: number) => L.iAct < i && (L.iBroken === undefined || L.iBroken > i);

/**
 * Confluence at each signal: the other level TYPES active at the signal's price on its bar (within eqTol × ATR). A
 * trendline 3rd touch that lands on another level is a ★ "strong setup".
 */
function markConfluence(levels: readonly MsnrLevel[], atr: readonly number[], p: MsnrParams): void {
  for (const L of levels)
    for (const s of L.signals) {
      if (s.kind === 'break') continue;
      const tol = p.eqTol * nz(atr[s.i], 0);
      const types = new Set<MsnrType>();
      for (const M of levels) {
        if (M === L || M.type === L.type || !liveAt(M, s.i)) continue;
        if (Math.abs(msnrPriceAt(M, s.i) - s.price) <= tol) types.add(M.type);
      }
      s.conf = [...types];
      if (s.kind === 'touch3') s.strong = s.conf.length > 0;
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
      const brk = p.flipTol * nz(atr[s.i], 0);
      for (let i = s.conf; i < n; i++)
        if (b[i].c > s.body + brk) {
          levels.push(mk('RBS', 1, s.body, s.i, i));
          break;
        }
    }
  if (p.types.SBR)
    for (const s of Lw) {
      const brk = p.flipTol * nz(atr[s.i], 0);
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
      const impulse = body >= p.oclImpulse * a;
      const ok =
        p.oclMode === 'none' ? body > 0 : p.oclMode === 'both' ? turn && impulse : p.oclMode === 'either' ? (turn && body > 0) || impulse : p.oclMode === 'turn' ? turn && body >= 0.75 * a : impulse;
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
  markConfluence(kept, atr, p);
  return { swings: sw, levels: kept, atr };
}

// ───────────────────────────── The guide's A+ checklist, trade plan and exits ─────────────────────────────

/** A QM box in its early stage (for the scan): forming (MSS not yet) or new (confirmed, price not back at the QML yet). */
export interface MsnrQmEarly {
  stage: 'forming' | 'new';
  /** −1 = sell QML (box above price), 1 = buy QML (box below). */
  side: 1 | -1;
  /** The QML level (H1's body level: the entry edge of the box), the head (H2's wick) and the MSS line (L1's wick). */
  qml: number;
  head: number;
  mss: number;
  h1: number;
  l1: number;
  h2: number;
  mssI?: number;
  /** forming: last close → MSS line in ATR (how close the confirmation is); new: last close → QML level in ATR. */
  distAtr: number;
  /** Bars since the head was confirmed (forming) or since the MSS (new). */
  ago: number;
}

/**
 * Early-stage QM boxes on the newest bars. Forming: swing high H1, low L1, higher high H2 (sell; the mirror for buy),
 * H2 confirmed within `formingBars`, the head not exceeded since and no MSS yet. New: a QML whose MSS came within
 * `recent` bars and that price has not returned to (no touch, not broken). Newest / closest first.
 */
export function msnrQmEarly(b: readonly MsnrBar[], res: MsnrResult, p: MsnrParams = MSNR_DEFAULTS, recent = 10, formingBars = 30): MsnrQmEarly[] {
  const n = b.length;
  if (n < 10) return [];
  const li = n - 1;
  const a = nz(res.atr[li], 0) || 1e-12;
  const last = b[li].c;
  const out: MsnrQmEarly[] = [];
  const seq = msnrSwings(b, p.pivot, p.bodyMode).sort((x, y) => x.i - y.i);
  const seen = new Set<string>();
  for (let k = seq.length - 1; k >= 2; k--) {
    const s2 = seq[k], s1 = seq[k - 1], s0 = seq[k - 2];
    if (li - s2.conf > formingBars) break;
    const sell = s2.kind === 'H' && s1.kind === 'L' && s0.kind === 'H' && s2.wick > s0.wick;
    const buy = s2.kind === 'L' && s1.kind === 'H' && s0.kind === 'L' && s2.wick < s0.wick;
    if (!sell && !buy) continue;
    const side: 1 | -1 = sell ? -1 : 1;
    if (seen.has(String(side))) continue; // the newest pattern per side
    let alive = true;
    for (let i = s2.conf; i <= li && alive; i++) {
      const x = b[i];
      if (sell ? x.h > s2.wick : x.l < s2.wick) alive = false; // head exceeded: no QML
      else if (sell ? (p.qmlMssClose ? x.c < s1.wick : x.l < s1.wick) : p.qmlMssClose ? x.c > s1.wick : x.h > s1.wick) alive = false; // MSS: confirmed
    }
    if (!alive) continue;
    seen.add(String(side));
    out.push({ stage: 'forming', side, qml: s0.body, head: s2.wick, mss: s1.wick, h1: s0.i, l1: s1.i, h2: s2.i, distAtr: Math.abs(last - s1.wick) / a, ago: li - s2.conf });
  }
  for (const L of res.levels) {
    if (L.type !== 'QML' || !L.qm || L.iAct < li - recent || L.state === 'broken' || L.touches.length) continue;
    out.push({ stage: 'new', side: L.side, qml: L.price, head: L.qm.head, mss: L.qm.mssPrice, h1: L.qm.h1, l1: L.qm.l1, h2: L.qm.h2, mssI: L.iAct, distAtr: Math.abs(last - L.price) / a, ago: li - L.iAct });
  }
  return out.sort((x, y) => (x.stage === y.stage ? x.distAtr - y.distAtr : x.stage === 'new' ? -1 : 1));
}

/** How a confirmed QM box is entered: retest + rejection at the QML (tight stop, misses runaways), market at the MSS
 *  candle close (always in, wider stop), or both (half at the MSS close, half if price comes back to the QML). */
export type MsnrQmEntryMode = 'retest' | 'mss' | 'both';

export interface MsnrQmEntry {
  mode: MsnrQmEntryMode;
  /** −1 sell, 1 buy. */
  dir: 1 | -1;
  mssClose: number;
  qml: number;
  /** Beyond the QM head + buffer (all modes). */
  stop: number;
  /** TP1 / TP2: 2R / 3.5R of the MSS-close entry, the same prices for every mode so the modes compare. */
  tp1: number;
  tp2: number;
  /** The planned legs (weight = share of the position) and when / where they filled. */
  legs: Array<{ kind: 'mss' | 'qml'; w: number; entry: number; fillI?: number }>;
  /** Average entry of the filled legs (the planned average while nothing is filled). */
  avg: number;
  /** Reward ÷ risk to TP2 from the average entry. */
  rr: number;
  /** waiting (nothing filled) · open · tp2 · sl · missed (retest never came and price reached TP2) · invalid (head
   *  taken out before any fill). */
  state: 'waiting' | 'open' | 'tp2' | 'sl' | 'missed' | 'invalid';
  tp1Hit: boolean;
  exitI?: number;
  /** Result in R of the mode's planned risk (open: marked at the last close). */
  r?: number;
}

/**
 * Plays a confirmed QM box forward with an entry mode. MSS leg: filled at the MSS candle's close. QML leg: in 'retest'
 * the close of the first candle that touches the QML and closes back with a body ≥ rejK × its range; in 'both' a limit
 * at the QML. Stop beyond the head + bufAtr × ATR; exits: stop (checked first in a bar), TP2. Closed candles only.
 */
export function msnrQmEntry(
  b: readonly MsnrBar[],
  q: { side: 1 | -1; qml: number; head: number; mssI: number },
  atr: number,
  mode: MsnrQmEntryMode,
  bufAtr = 0.15,
  rejK = 0.5,
): MsnrQmEntry | undefined {
  const d = q.side;
  const x = b[q.mssI];
  if (!x) return undefined;
  const stop = d === -1 ? q.head + bufAtr * atr : q.head - bufAtr * atr;
  const mssClose = x.c;
  const riskM = Math.abs(mssClose - stop);
  if (!(riskM > 0) || (q.qml - stop) * d <= 0) return undefined;
  const tp1 = mssClose + d * 2 * riskM, tp2 = mssClose + d * 3.5 * riskM;
  const legs: MsnrQmEntry['legs'] =
    mode === 'mss' ? [{ kind: 'mss', w: 1, entry: mssClose, fillI: q.mssI }] : mode === 'retest' ? [{ kind: 'qml', w: 1, entry: q.qml }] : [{ kind: 'mss', w: 0.5, entry: mssClose, fillI: q.mssI }, { kind: 'qml', w: 0.5, entry: q.qml }];
  // The mode's full planned risk (a retest leg's actual entry once it filled).
  const planRisk = () => legs.reduce((s, l) => s + l.w * Math.abs(l.entry - stop), 0);
  const out: MsnrQmEntry = { mode, dir: d, mssClose, qml: q.qml, stop, tp1, tp2, legs, avg: 0, rr: 0, state: 'waiting', tp1Hit: false };
  const filled = () => legs.filter((l) => l.fillI !== undefined);
  const avgOf = (ls: typeof legs) => ls.reduce((s, l) => s + l.w * l.entry, 0) / Math.max(1e-12, ls.reduce((s, l) => s + l.w, 0));
  const pnl = (px: number) => filled().reduce((s, l) => s + l.w * (px - l.entry) * d, 0);
  const qLeg = legs.find((l) => l.kind === 'qml');
  let done = false;
  for (let i = q.mssI + 1; i < b.length && !done; i++) {
    const c = b[i];
    if (qLeg && qLeg.fillI === undefined) {
      const touched = d === -1 ? c.h >= q.qml : c.l <= q.qml;
      if (touched) {
        if (mode === 'both') qLeg.fillI = i;
        else {
          const rng = c.h - c.l, body = Math.abs(c.c - c.o);
          const back = d === -1 ? c.c < q.qml && c.c < c.o : c.c > q.qml && c.c > c.o;
          if (back && rng > 0 && body >= rejK * rng) {
            qLeg.fillI = i;
            qLeg.entry = c.c;
          }
        }
      }
    }
    const any = filled().length > 0;
    if (d === -1 ? c.h >= stop : c.l <= stop) {
      out.exitI = i;
      if (any) {
        out.state = 'sl';
        out.r = pnl(stop) / planRisk();
      } else out.state = 'invalid';
      done = true;
      break;
    }
    if (any && (d === -1 ? c.l <= tp1 : c.h >= tp1)) out.tp1Hit = true;
    if (d === -1 ? c.l <= tp2 : c.h >= tp2) {
      out.exitI = i;
      if (any) {
        out.state = 'tp2';
        out.r = pnl(tp2) / planRisk();
      } else out.state = 'missed';
      done = true;
    }
  }
  const f = filled();
  out.avg = f.length ? avgOf(f) : avgOf(legs);
  out.rr = Math.abs(tp2 - out.avg) / Math.max(1e-12, Math.abs(out.avg - stop));
  if (!done && f.length) {
    out.state = 'open';
    out.r = pnl(b[b.length - 1].c) / planRisk();
  }
  return out;
}

/**
 * Higher-timeframe direction at bar i (the guide's step 1): the most recent structure event — a QML (its side), an
 * RBS (up) or an SBR (down) — confirmed at or before bar i. 0 = none yet.
 */
export function msnrDirection(res: MsnrResult, i: number): -1 | 0 | 1 {
  let best: MsnrLevel | undefined;
  for (const L of res.levels) if ((L.type === 'QML' || L.type === 'RBS' || L.type === 'SBR') && L.iAct <= i && (!best || L.iAct > best.iAct)) best = L;
  return best ? best.side : 0;
}

/** The same direction read at time `t` from higher-timeframe bars (only HTF candles closed by `t`). */
export function msnrDirectionAt(res: MsnrResult, htfBars: readonly MsnrBar[], htfMs: number, t: number): -1 | 0 | 1 {
  let lo = 0, hi = htfBars.length - 1, k = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (htfBars[m].t + htfMs <= t) {
      k = m;
      lo = m + 1;
    } else hi = m - 1;
  }
  return k < 0 ? 0 : msnrDirection(res, k);
}

export interface MsnrChecks {
  /** 1 The level was fresh (first touch). 2 With the higher-timeframe direction. 3 Confluence (2+ types). 4 A rejection
   *  candle closed at the level. 5 A QML or the first RBS / SBR retest. 6 Room to the next opposite level ≥ 2R. */
  fresh: boolean;
  htf: boolean;
  conf: boolean;
  reject: boolean;
  structure: boolean;
  room: boolean;
}

export interface MsnrPlan {
  dir: 1 | -1;
  entry: number;
  stop: number;
  risk: number;
  /** TP1 = the next opposite level or 2R, whichever is closer; TP2 = the level after that, or 3.5R. */
  tp1: number;
  tp2: number;
  /** Room to the next opposite level, in R (Infinity when there is none). */
  roomR: number;
  checks: MsnrChecks;
  /** The guide's checklist score, 0–6: take ≥ 4, A+ = 5–6. */
  score: number;
}

/**
 * The guide's rejection-entry plan for a signal: entry at the signal candle's close, stop beyond its wick + stopBufAtr ×
 * ATR, TP1 / TP2 from the next opposite MSNR levels in force on that bar, and the A+ checklist score. `htfDir` = the
 * higher-timeframe direction at that time (0 = unknown → the HTF check fails).
 */
export function msnrPlan(res: MsnrResult, bars: readonly MsnrBar[], L: MsnrLevel, s: MsnrSignal, htfDir: number, stopBufAtr = 0.15, stopBeyond?: number): MsnrPlan {
  const x = bars[s.i];
  const a = nz(res.atr[s.i], 0);
  const d = s.dir;
  const entry = x.c;
  // Stop beyond the signal candle's wick, or beyond a given structure price (the QM head for an MSS entry), + buffer.
  const ref = stopBeyond ?? (d === 1 ? x.l : x.h);
  const stop = d === 1 ? ref - stopBufAtr * a : ref + stopBufAtr * a;
  const risk = Math.max(Math.abs(entry - stop), 1e-12);
  // Opposite levels in force on that bar, beyond the entry, nearest first.
  const ahead = res.levels
    .filter((M) => M !== L && liveAt(M, s.i))
    .map((M) => msnrPriceAt(M, s.i))
    .filter((pp) => (pp - entry) * d > 0.1 * risk)
    .sort((u, v) => (u - v) * d);
  const next = ahead[0];
  const roomR = next === undefined ? Infinity : ((next - entry) * d) / risk;
  const r2 = entry + d * 2 * risk;
  const tp1 = next === undefined ? r2 : (next - r2) * d < 0 ? next : r2;
  const after = ahead.find((pp) => (pp - tp1) * d > 0.1 * risk);
  const tp2 = after ?? entry + d * 3.5 * risk;
  const checks: MsnrChecks = {
    fresh: !!s.fresh,
    htf: htfDir === d,
    conf: (s.conf?.length ?? 0) > 0,
    reject: s.kind !== 'break',
    structure: L.type === 'QML' || s.kind === 'retest',
    room: roomR >= 2,
  };
  const score = Object.values(checks).filter(Boolean).length;
  return { dir: d, entry, stop, risk, tp1, tp2: (tp2 - tp1) * d > 0 ? tp2 : entry + d * 3.5 * risk, roomR, checks, score };
}

/**
 * The guide's exits from bar i + 1: the stop; TP1 → close 50 % and move the stop to break-even; TP2 → close the rest;
 * time stop after `maxBars` candles at the close. Stop first when a candle reaches both. Returns R (undefined while open).
 */
export function msnrOutcome(plan: MsnrPlan, bars: readonly MsnrBar[], i: number, maxBars = 20): { r?: number; how?: 'tp2' | 'be' | 'sl' | 'time' | 'tp1-time'; exitI?: number } {
  const d = plan.dir;
  const R = (p: number) => ((p - plan.entry) * d) / plan.risk;
  let stop = plan.stop;
  let half = 0;
  for (let k = i + 1; k < bars.length && k <= i + maxBars; k++) {
    const b = bars[k];
    if (d === 1 ? b.l <= stop : b.h >= stop) {
      const px = d === 1 ? Math.min(b.o, stop) : Math.max(b.o, stop);
      return half ? { r: half + 0.5 * R(px), how: 'be', exitI: k } : { r: R(px), how: 'sl', exitI: k };
    }
    if (!half && (d === 1 ? b.h >= plan.tp1 : b.l <= plan.tp1)) {
      half = 0.5 * R(plan.tp1);
      stop = plan.entry;
    }
    if (half && (d === 1 ? b.h >= plan.tp2 : b.l <= plan.tp2)) return { r: half + 0.5 * R(plan.tp2), how: 'tp2', exitI: k };
  }
  const k = i + maxBars;
  if (k >= bars.length) return {};
  return { r: (half ? half + 0.5 * R(bars[k].c) : R(bars[k].c)), how: half ? 'tp1-time' : 'time', exitI: k };
}

/**
 * The QML's MSS-candle entry as a signal: on the MSS candle (L.iAct), in the QML's direction, at its close. Plan it
 * with msnrPlan(…, stopBeyond = L.qm.head) so the stop sits beyond the head. Undefined for a non-QML level.
 */
export function msnrMssSignal(L: MsnrLevel, bars: readonly MsnrBar[]): MsnrSignal | undefined {
  if (L.type !== 'QML' || !L.qm || !bars[L.iAct]) return undefined;
  return { i: L.iAct, dir: L.side, kind: 'reject', price: bars[L.iAct].c, fresh: true };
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
