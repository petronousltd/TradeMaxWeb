/**
 * "Harmonic Trading" (15-page document: Carney-style pattern sheets p1–5 + a patent-style method p6–15) — the
 * patterns exactly as the document defines them, with its ±3 % ratio variance (p7, 8, 14) and its 9-step method
 * (compute D from XA and from the BC projection, they must agree within 3 %, trade when price reaches D, p13–15):
 *   AB=CD (p2, 6–7)       C .382–.886 of AB, CD 1.13–2.618 of BC, CD = AB × 1 / 1.27 / 1.618
 *   Gartley (p1, 9)       B .618 XA · C .382–.886 · BC 1.13–1.618 · D .786 XA
 *   Bat (p1, 8)           B .382–<.618 · C .382–.886 · BC 1.618–2.618 · D .886 XA
 *   Crab (p2, 10)         B .382–.618 · C .382–.886 · BC 2.24–3.618 · D 1.618 XA   [p10 says .886: p2 + figure win]
 *   Deep Crab (p10)       as the Crab with B .886
 *   Butterfly (p3, 11)    B .786 · C .382–.886 · BC 1.618–2.618 · D 1.27 XA (1.618 secondary)
 *   5-0 (p4–5, 12)        O-X-A-B-C-D: AB 1.13–1.618 of XA (B beyond X) · BC 1.618–2.24 of AB · D = .50 of BC
 *   Three drives (p3)     each drive 1.27 / 1.618 of the prior correction [corrections .618–.786: default]
 * PRZ = the XA level (or .50 BC) with the BC projection and the AB=CD level that agree within 3 % of XA (BC for 5-0).
 * The document gives no stop / target / confirmation, so [defaults]: enter on the first reversal-bar close in the
 * PRZ (bullish: close > open and > the prior high); stop beyond X (Gartley / Bat, ± 0.5 ATR) or the PRZ's far edge
 * + 0.5 ATR (5-0: beyond .618 BC); T1 .382 and T2 .618 of AD (half off at T1, stop to breakeven); invalid on a
 * close beyond the far edge by max(½ PRZ, 3 % XA). Swings: an ATR zigzag. Heuristic geometry; nothing is traded.
 */
import { ewSwings, EwPivot } from './elliottOptions';

export interface HbBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export type HbPattern = 'abcd' | 'gartley' | 'bat' | 'crab' | 'deepcrab' | 'butterfly' | 'fiveo' | 'threedrives';
export const HB_PATTERNS: HbPattern[] = ['gartley', 'bat', 'crab', 'deepcrab', 'butterfly', 'fiveo', 'abcd', 'threedrives'];
export const HB_NAMES: Record<HbPattern, string> = {
  abcd: 'AB=CD',
  gartley: 'Gartley',
  bat: 'Bat',
  crab: 'Crab',
  deepcrab: 'Deep Crab',
  butterfly: 'Butterfly',
  fiveo: '5-0',
  threedrives: 'Three Drives',
};

type W = [number, number];
interface Def {
  b?: W;
  c: W;
  bc: W;
  /** D as a ratio of XA from A (retracement < 1, extension > 1). */
  xd?: number;
  xd2?: number;
  /** Ideal values for the score. */
  ideal: { b?: number; c: number; bc: number };
  /** Stop beyond X (D inside XA) or beyond the PRZ. */
  stopX: boolean;
}
export const HB_DEFS: Record<'gartley' | 'bat' | 'crab' | 'deepcrab' | 'butterfly' | 'abcd', Def> = {
  gartley: { b: [0.618, 0.618], c: [0.382, 0.886], bc: [1.13, 1.618], xd: 0.786, ideal: { b: 0.618, c: 0.618, bc: 1.618 }, stopX: true },
  bat: { b: [0.382, 0.6179], c: [0.382, 0.886], bc: [1.618, 2.618], xd: 0.886, ideal: { b: 0.5, c: 0.5, bc: 2.0 }, stopX: true },
  crab: { b: [0.382, 0.618], c: [0.382, 0.886], bc: [2.24, 3.618], xd: 1.618, ideal: { b: 0.618, c: 0.5, bc: 3.14 }, stopX: false },
  deepcrab: { b: [0.886, 0.886], c: [0.382, 0.886], bc: [2.24, 3.618], xd: 1.618, ideal: { b: 0.886, c: 0.5, bc: 2.618 }, stopX: false },
  butterfly: { b: [0.786, 0.786], c: [0.382, 0.886], bc: [1.618, 2.618], xd: 1.27, xd2: 1.618, ideal: { b: 0.786, c: 0.618, bc: 2.0 }, stopX: false },
  abcd: { c: [0.382, 0.886], bc: [1.13, 2.618], ideal: { c: 0.618, bc: 1.618 }, stopX: false },
};

export const HB_TOL = 0.03;
const inW = (v: number, [lo, hi]: W, tol = HB_TOL) => v >= lo * (1 - tol) && v <= hi * (1 + tol);

export interface HbParams {
  /** Swing size in ATRs. */
  swingK: number;
  enabled: Record<HbPattern, boolean>;
  /** Bars after the first PRZ touch to wait for the reversal bar. */
  confirmBars: number;
  maxHold: number;
}
export const HB_DEFAULTS: HbParams = {
  swingK: 2,
  enabled: { abcd: true, gartley: true, bat: true, crab: true, deepcrab: true, butterfly: true, fiveo: true, threedrives: true },
  confirmBars: 10,
  maxHold: 60,
};

export interface HbPoint {
  i: number;
  p: number;
  label: string;
}

export interface HbSignal {
  pat: HbPattern;
  /** 1 = bullish (buy at D), −1 = bearish. */
  dir: 1 | -1;
  points: HbPoint[];
  /** Potential reversal zone [lo, hi]. */
  prz: [number, number];
  /** "B .62 · C .71 · BC 1.62 · D .79" */
  ratios: string;
  score: number;
  perfect: boolean;
  /** 'forming' = D not reached yet (the PRZ is a projection); 'done' = D in the PRZ. */
  state: 'forming' | 'done';
  entryI?: number;
  entry?: number;
  stop?: number;
  t1?: number;
  t2?: number;
  invalidated?: boolean;
  outcome?: { exitI: number; how: 't2' | 'stop' | 'be' | 'time'; r: number };
}

export interface HbResult {
  pivots: EwPivot[];
  signals: HbSignal[];
}

const r2 = (x: number) => x.toFixed(2).replace(/^0\./, '.');

function atrAt(bars: readonly HbBar[], n = 14): number[] {
  const out = new Array<number>(bars.length).fill(NaN);
  let a = NaN, sum = 0;
  for (let i = 1; i < bars.length; i++) {
    const tr = Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - bars[i - 1].c), Math.abs(bars[i].l - bars[i - 1].c));
    if (i <= n) {
      sum += tr;
      if (i === n) a = sum / n;
    } else a = (a * (n - 1) + tr) / n;
    if (i >= n) out[i] = a;
  }
  return out;
}

/**
 * The PRZ of an XABCD pattern (D not needed): the XA level with the BC band and the AB=CD level that sit within
 * 3 % of XA from it. Undefined when the BC band does not come within 3 % of the XA level (step 8, p15).
 */
export function hbPrz(pat: keyof typeof HB_DEFS, X: number, A: number, B: number, C: number): [number, number] | undefined {
  const d = HB_DEFS[pat];
  const s = A > X ? 1 : -1; // bullish: D below C
  const xa = Math.abs(A - X), ab = Math.abs(B - A), bc = Math.abs(C - B);
  const bcLo = C - s * d.bc[0] * (1 - HB_TOL) * bc, bcHi = C - s * d.bc[1] * (1 + HB_TOL) * bc;
  const bcMin = Math.min(bcLo, bcHi), bcMax = Math.max(bcLo, bcHi);
  const clamp = (p: number) => Math.max(bcMin, Math.min(bcMax, p));
  const abcd = [1, 1.27, 1.618].map((k) => C - s * k * ab);
  if (d.xd === undefined) {
    // AB=CD alone: the AB=CD levels inside the BC band.
    const ins = abcd.filter((p) => p >= bcMin * (1 - 1e-9) && p <= bcMax * (1 + 1e-9));
    if (!ins.length) return undefined;
    const p = ins[0];
    const w = HB_TOL * ab;
    return [p - w, p + w];
  }
  const xd = A - s * d.xd * xa;
  const near = clamp(xd);
  if (Math.abs(near - xd) > HB_TOL * xa) return undefined;
  const lv = [xd, near];
  const ab0 = abcd.reduce((m, p) => (Math.abs(p - xd) < Math.abs(m - xd) ? p : m), abcd[0]);
  if (Math.abs(ab0 - xd) <= HB_TOL * xa) lv.push(ab0);
  if (d.xd2 !== undefined) {
    const x2 = A - s * d.xd2 * xa;
    if (x2 >= bcMin && x2 <= bcMax) lv.push(x2);
  }
  const pad = 0.5 * HB_TOL * xa;
  return [Math.min(...lv) - pad, Math.max(...lv) + pad];
}

/** Ratio checks on X-A-B-C for a pattern (alternation and direction included). */
export function hbXabcOk(pat: keyof typeof HB_DEFS, X: number, A: number, B: number, C: number): boolean {
  const d = HB_DEFS[pat];
  const s = A > X ? 1 : -1;
  if (!((A - X) * s > 0 && (A - B) * s > 0 && (C - B) * s > 0 && (A - C) * s >= 0)) return false;
  const xa = Math.abs(A - X), ab = Math.abs(B - A), bc = Math.abs(C - B);
  if (d.b && !inW(ab / xa, d.b)) return false;
  if (d.b && (B - X) * s <= 0) return false; // B never beyond X for the XA patterns
  if (!inW(bc / ab, d.c)) return false;
  return true;
}

export function runHarmonics(bars: readonly HbBar[], params: Partial<HbParams> = {}): HbResult {
  const P: HbParams = { ...HB_DEFAULTS, ...params, enabled: { ...HB_DEFAULTS.enabled, ...(params.enabled ?? {}) } };
  const pivots = ewSwings(bars, 14, P.swingK);
  const atr = atrAt(bars);
  const n = bars.length;
  const sigs: HbSignal[] = [];
  const liveIdx = pivots.length - 1;

  const scoreOf = (pairs: Array<[number, number]>) => Math.max(0, Math.round(100 - pairs.reduce((s, [v, ideal]) => s + (Math.abs(v - ideal) / ideal) * 100, 0)));

  /** Entry / stop / targets / outcome for a completed pattern. */
  const trade = (sg: HbSignal, cI: number, X: number, A: number, C: number, stopLevel: number) => {
    const s = sg.dir;
    const [lo, hi] = sg.prz;
    const near = s === 1 ? hi : lo, far = s === 1 ? lo : hi;
    const width = hi - lo;
    const invalid = far - s * Math.max(0.5 * width, HB_TOL * Math.abs(A - X));
    // The first bar into the PRZ after C.
    let j0 = -1;
    for (let j = cI + 1; j < n; j++)
      if (s === 1 ? bars[j].l <= near : bars[j].h >= near) {
        j0 = j;
        break;
      }
    if (j0 < 0) return;
    for (let j = j0; j < Math.min(n, j0 + P.confirmBars); j++) {
      const b = bars[j], p = bars[j - 1];
      if (s === 1 ? b.c < invalid : b.c > invalid) {
        sg.invalidated = true;
        return;
      }
      const rev = s === 1 ? b.c > b.o && b.c > p.h : b.c < b.o && b.c < p.l;
      if (rev && (s === 1 ? b.c > invalid : b.c < invalid)) {
        sg.entryI = j;
        sg.entry = b.c;
        break;
      }
    }
    if (sg.entryI === undefined) return;
    // D = the extreme between C and the entry.
    let D = s === 1 ? Infinity : -Infinity;
    for (let j = cI + 1; j <= sg.entryI; j++) D = s === 1 ? Math.min(D, bars[j].l) : Math.max(D, bars[j].h);
    const a = atr[sg.entryI] > 0 ? atr[sg.entryI] : Math.abs(A - X) * 0.05;
    sg.stop = s === 1 ? Math.min(stopLevel, D) - 0.5 * a : Math.max(stopLevel, D) + 0.5 * a;
    const ad = Math.abs(A - D);
    sg.t1 = D + s * 0.382 * ad;
    sg.t2 = D + s * 0.618 * ad;
    if ((sg.t1 - sg.entry!) * s <= 0) sg.t1 = sg.entry! + s * Math.abs(sg.entry! - sg.stop);
    if ((sg.t2 - sg.t1) * s <= 0) sg.t2 = sg.t1 + s * Math.abs(sg.entry! - sg.stop);
    void C;
    const risk = Math.abs(sg.entry! - sg.stop) || 1e-9;
    let half = false, st = sg.stop;
    for (let j = sg.entryI + 1; j < n; j++) {
      const b = bars[j];
      if (s === 1 ? b.l <= st : b.h >= st) {
        sg.outcome = half ? { exitI: j, how: 'be', r: (0.5 * Math.abs(sg.t1 - sg.entry!)) / risk } : { exitI: j, how: 'stop', r: -1 };
        break;
      }
      if (!half && (s === 1 ? b.h >= sg.t1 : b.l <= sg.t1)) {
        half = true;
        st = sg.entry!;
      }
      if (s === 1 ? b.h >= sg.t2 : b.l <= sg.t2) {
        sg.outcome = { exitI: j, how: 't2', r: (0.5 * Math.abs(sg.t1 - sg.entry!) + 0.5 * Math.abs(sg.t2 - sg.entry!)) / risk };
        break;
      }
      if (j - sg.entryI >= P.maxHold) {
        const rest = ((b.c - sg.entry!) * s) / risk;
        sg.outcome = { exitI: j, how: 'time', r: half ? (0.5 * Math.abs(sg.t1 - sg.entry!)) / risk + 0.5 * rest : rest };
        break;
      }
    }
  };

  // Every C pivot (confirmed) with the leg after it as the D leg.
  for (let k = 3; k < pivots.length; k++) {
    const C = pivots[k];
    if (!C.confirmed) continue;
    const [X, A, B] = [pivots[k - 3], pivots[k - 2], pivots[k - 1]];
    const dPiv = pivots[k + 1]; // the D leg's extreme (live or confirmed)
    const dir = (A.p > X.p ? 1 : -1) as 1 | -1;
    const best: HbSignal[] = [];
    for (const pat of ['gartley', 'bat', 'crab', 'deepcrab', 'butterfly', 'abcd'] as const) {
      if (!P.enabled[pat]) continue;
      if (pat === 'abcd' ? !hbXabcOk('abcd', A.p - (A.p - B.p) * 2, A.p, B.p, C.p) || !((C.p - B.p) * dir > 0) : !hbXabcOk(pat, X.p, A.p, B.p, C.p)) continue;
      const prz = pat === 'abcd' ? hbPrz('abcd', X.p, A.p, B.p, C.p) : hbPrz(pat, X.p, A.p, B.p, C.p);
      if (!prz) continue;
      const d = HB_DEFS[pat];
      const xa = Math.abs(A.p - X.p), ab = Math.abs(B.p - A.p), bc = Math.abs(C.p - B.p);
      const reached = dPiv ? (dir === 1 ? dPiv.p <= prz[1] : dPiv.p >= prz[0]) : false;
      // No "ran too far past the PRZ → not this pattern" filter: the D leg's final extreme is only known afterwards,
      // so dropping those would delete exactly the losing trades (survivorship + repaint). A PRZ that was reached is
      // traded, and running through the stop is booked as the loss it was.
      const pts: HbPoint[] = pat === 'abcd' ? [{ i: A.i, p: A.p, label: 'A' }, { i: B.i, p: B.p, label: 'B' }, { i: C.i, p: C.p, label: 'C' }] : [{ i: X.i, p: X.p, label: 'X' }, { i: A.i, p: A.p, label: 'A' }, { i: B.i, p: B.p, label: 'B' }, { i: C.i, p: C.p, label: 'C' }];
      const dP = (prz[0] + prz[1]) / 2;
      const ideal: Array<[number, number]> = [[bc / ab, d.ideal.c]];
      if (d.ideal.b !== undefined) ideal.push([ab / xa, d.ideal.b]);
      const bcProj = Math.abs(dP - C.p) / bc;
      ideal.push([bcProj, d.ideal.bc]);
      const sg: HbSignal = {
        pat,
        dir: pat === 'abcd' ? ((B.p < A.p ? 1 : -1) as 1 | -1) : dir,
        points: pts,
        prz,
        ratios: `${d.b ? `B ${r2(ab / xa)} · ` : ''}C ${r2(bc / ab)} · BC ${r2(bcProj)}${d.xd ? ` · D ${r2(d.xd)} XA` : ` · CD ${r2(Math.abs(dP - C.p) / ab)} AB`}`,
        score: scoreOf(ideal),
        perfect: false,
        state: reached ? 'done' : 'forming',
      };
      sg.perfect = sg.score >= 90;
      if (reached && dPiv) sg.points.push({ i: dPiv.i, p: dPiv.p, label: 'D' });
      if (reached) trade(sg, C.i, X.p, A.p, C.p, d.stopX ? X.p : sg.dir === 1 ? prz[0] : prz[1]);
      if (!reached && dPiv && dPiv.confirmed) continue; // the leg turned before the PRZ: the pattern failed
      best.push(sg);
    }
    // 5-0 on O-X-A-B-C (needs one more pivot back).
    if (P.enabled.fiveo && k >= 4) {
      const O = pivots[k - 4];
      const s = (X.p < O.p ? 1 : -1) as 1 | -1; // bullish 5-0: O high, X low, A high, B lower low, C high, buy D
      const xa = Math.abs(A.p - X.p), ab = Math.abs(B.p - A.p), bc = Math.abs(C.p - B.p);
      const okDir = (A.p - X.p) * s > 0 && (B.p - X.p) * s < 0 && (C.p - A.p) * s > 0;
      if (okDir && inW(ab / xa, [1.13, 1.618]) && inW(bc / ab, [1.618, 2.24])) {
        const d50 = C.p - s * 0.5 * bc;
        const recip = C.p - s * ab;
        const w = HB_TOL * bc;
        const prz: [number, number] = Math.abs(recip - d50) <= w ? [Math.min(d50, recip) - w / 2, Math.max(d50, recip) + w / 2] : [d50 - w, d50 + w];
        const reached = dPiv ? (s === 1 ? dPiv.p <= prz[1] : dPiv.p >= prz[0]) : false;
        // Failed = the leg turned before the PRZ (no trade). Running past the .618 BC stop afterwards is a LOSS, booked by
        // the trade simulation — never a reason to drop the pattern (that used the future and hid the losers).
        const failed = !reached && !!dPiv?.confirmed;
        if (!failed) {
          const sg: HbSignal = {
            pat: 'fiveo',
            dir: s,
            points: [{ i: O.i, p: O.p, label: '0' }, { i: X.i, p: X.p, label: 'X' }, { i: A.i, p: A.p, label: 'A' }, { i: B.i, p: B.p, label: 'B' }, { i: C.i, p: C.p, label: 'C' }],
            prz,
            ratios: `AB ${r2(ab / xa)} XA · BC ${r2(bc / ab)} AB · D .50 BC`,
            score: scoreOf([[ab / xa, 1.27], [bc / ab, 1.618]]),
            perfect: false,
            state: reached ? 'done' : 'forming',
          };
          sg.perfect = sg.score >= 90;
          if (reached && dPiv) sg.points.push({ i: dPiv.i, p: dPiv.p, label: 'D' });
          if (reached) trade(sg, C.i, X.p, A.p, C.p, C.p - s * 0.618 * bc);
          best.push(sg);
        }
      }
    }
    // Three drives: S-D1-C1-D2-C2 with the live / next leg as drive 3.
    if (P.enabled.threedrives && k >= 4) {
      const [S0, D1, C1, D2, C2] = [pivots[k - 4], pivots[k - 3], pivots[k - 2], pivots[k - 1], pivots[k]];
      const s = (D1.p < S0.p ? 1 : -1) as 1 | -1; // drives down → bullish
      const drive1 = Math.abs(D1.p - S0.p), corr1 = Math.abs(C1.p - D1.p), drive2 = Math.abs(D2.p - C1.p), corr2 = Math.abs(C2.p - D2.p);
      const dirOk = (D2.p - D1.p) * s < 0 && (C2.p - C1.p) * s < 0;
      const ext2 = drive2 / corr1;
      const corrOk = inW(corr1 / drive1, [0.618, 0.786], 0.1) && inW(corr2 / drive2, [0.618, 0.786], 0.1);
      if (dirOk && corrOk && (inW(ext2, [1.27, 1.27]) || inW(ext2, [1.618, 1.618]))) {
        const t3 = [1.27, 1.618].map((r) => C2.p - s * r * corr2);
        const prz: [number, number] = [Math.min(...t3), Math.max(...t3)];
        const reached = dPiv ? (s === 1 ? dPiv.p <= prz[1] : dPiv.p >= prz[0]) : false;
        if (!(!reached && dPiv?.confirmed)) {
          const sg: HbSignal = {
            pat: 'threedrives',
            dir: s,
            points: [{ i: D1.i, p: D1.p, label: '1' }, { i: C1.i, p: C1.p, label: 'A' }, { i: D2.i, p: D2.p, label: '2' }, { i: C2.i, p: C2.p, label: 'B' }],
            prz,
            ratios: `drive 2 = ${r2(ext2)} × correction 1 · corrections ${r2(corr1 / drive1)} / ${r2(corr2 / drive2)}`,
            score: scoreOf([[ext2, Math.abs(ext2 - 1.27) < Math.abs(ext2 - 1.618) ? 1.27 : 1.618]]),
            perfect: false,
            state: reached ? 'done' : 'forming',
          };
          if (reached && dPiv) sg.points.push({ i: dPiv.i, p: dPiv.p, label: '3' });
          if (reached) trade(sg, C2.i, S0.p, D1.p, C2.p, s === 1 ? prz[0] : prz[1]);
          best.push(sg);
        }
      }
    }
    // One pattern per C: the best score.
    if (best.length) sigs.push(best.sort((a, b) => b.score - a.score)[0]);
  }
  void liveIdx;
  return { pivots, signals: sigs };
}
