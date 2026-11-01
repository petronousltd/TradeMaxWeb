/**
 * Fibonacci & harmonics (LIST A §5) and measured-move price action (LIST B §3): Fibonacci retracement entries
 * (38.2/50/61.8/78.6) with 1.272/1.618 extension targets, harmonic PRZ entries (Gartley, Bat, Butterfly, Crab from
 * src/analysis/patterns.ts, plus Shark and Cypher defined here), Elliott wave-3 entry and wave-5 exhaustion,
 * three drives and AB=CD.
 */
import { HARMONIC_SPECS, HarmonicName } from '../../../analysis/patterns';
import { Detector, Dir, Params, SetupSignal } from '../../types';
import { P_BUF, Prep, Swing, confluence, define, fmtP, mk, mgmt, num, rejects, rsiOf, swings, zigzagConf } from './core';

const FIB = 'Fibonacci & harmonics';

// ── Harmonic definitions (exported for tests) ───────────────────────────────────────────────────────────

export type HarmName = HarmonicName | 'Shark' | 'Cypher';
type W = [number, number];
export interface HarmDef { ab: W; bc?: W; cd?: W; ad?: W; xc?: W; dxc?: W }

/** Ratio windows. Gartley/Bat/Butterfly/Crab reuse patterns.ts. Shark (0-X-A-B-C mapped onto X-A-B-C-D): AB/XA free,
 *  BC/AB 1.13–1.618, CD/BC 1.618–2.24, D at 0.886–1.13 of XA. Cypher: B 0.382–0.618 of XA, C 1.272–1.414 of XA
 *  (beyond A), D at 0.786 of XC. */
export const HARM_DEFS: Record<HarmName, HarmDef> = {
  ...HARMONIC_SPECS,
  Shark: { ab: [0.2, 10], bc: [1.13, 1.618], cd: [1.618, 2.24], ad: [0.886, 1.13] },
  Cypher: { ab: [0.382, 0.618], xc: [1.272, 1.414], dxc: [0.786, 0.786] },
};

const inW = (v: number, [lo, hi]: W, tol: number) => v >= lo * (1 - tol) && v <= hi * (1 + tol);

export interface Pt { p: number }

/** Ratios of an XABCD (D optional). */
export function harmRatios(X: number, A: number, B: number, C: number, D?: number) {
  const xa = Math.abs(A - X), ab = Math.abs(B - A), bc = Math.abs(C - B);
  const r: Record<string, number> = { ab: ab / xa, bc: bc / ab, xc: Math.abs(C - X) / xa };
  if (D !== undefined) { r.cd = Math.abs(D - C) / bc; r.ad = Math.abs(A - D) / xa; r.dxc = Math.abs(C - D) / Math.abs(C - X); }
  return r;
}

/** True when the points satisfy every window of `name` (relative tolerance `tol`). D omitted = check X-A-B-C only. */
export function checkHarmonic(name: HarmName, X: number, A: number, B: number, C: number, D?: number, tol = 0.05): boolean {
  const d = HARM_DEFS[name];
  const bull = A > X; // bullish pattern: X low, A high, B low, C high, D low
  const s = bull ? 1 : -1;
  if (!((A - X) * s > 0 && (A - B) * s > 0 && (C - B) * s > 0)) return false;
  if (D !== undefined && !((C - D) * s > 0)) return false;
  const r = harmRatios(X, A, B, C, D);
  if (!inW(r.ab, d.ab, tol)) return false;
  if (d.bc && !inW(r.bc, d.bc, tol)) return false;
  if (d.xc && !(inW(r.xc, d.xc, tol) && (C - A) * s > 0)) return false;
  if (D === undefined) return true;
  if (d.cd && !inW(r.cd, d.cd, tol)) return false;
  if (d.ad && !inW(r.ad, d.ad, tol)) return false;
  if (d.dxc && !inW(r.dxc, d.dxc, tol)) return false;
  return true;
}

/** Potential reversal zone for D: from the XA (or XC) retracement window, intersected with the CD/BC window when they overlap. */
export function harmonicPRZ(name: HarmName, X: number, A: number, B: number, C: number, tol = 0.05): [number, number] | null {
  const d = HARM_DEFS[name];
  const bull = A > X, s = bull ? 1 : -1;
  let z: [number, number] | null = null;
  if (d.ad) { const a = A - s * d.ad[0] * (1 - tol) * Math.abs(A - X), b = A - s * d.ad[1] * (1 + tol) * Math.abs(A - X); z = [Math.min(a, b), Math.max(a, b)]; }
  if (d.dxc) { const xc = Math.abs(C - X); const a = C - s * d.dxc[0] * (1 - tol) * xc, b = C - s * d.dxc[1] * (1 + tol) * xc; z = [Math.min(a, b), Math.max(a, b)]; }
  if (!z) return null;
  if (d.cd) {
    const bc = Math.abs(C - B);
    const a = C - s * d.cd[0] * (1 - tol) * bc, b = C - s * d.cd[1] * (1 + tol) * bc;
    const lo = Math.max(z[0], Math.min(a, b)), hi = Math.min(z[1], Math.max(a, b));
    if (lo <= hi) z = [lo, hi];
  }
  return z;
}

// ── Shared PRZ trigger ──────────────────────────────────────────────────────────────────────────────────

/**
 * Long: after `from`, price enters the zone [lo, hi] from above; the first rejection close inside/above the zone within
 * 5 bars of entry triggers (only if it is the last bar). A close more than 0.25×ATR beyond the far edge kills it.
 */
export function przState(P: Prep, dir: Dir, lo: number, hi: number, from: number): { st: 'forming' | 'triggered' | null; d: number } {
  const s = dir === 'long' ? 1 : -1;
  const near = dir === 'long' ? hi : lo, far = dir === 'long' ? lo : hi;
  let entered = -1, d = dir === 'long' ? Infinity : -Infinity;
  for (let i = from + 1; i <= P.L; i++) {
    d = dir === 'long' ? Math.min(d, P.l[i]) : Math.max(d, P.h[i]);
    if ((P.c[i] - far) * s < -0.25 * P.A) return { st: null, d };
    if (entered < 0 && ((dir === 'long' ? P.l[i] : P.h[i]) - near) * s <= 0) entered = i;
    if (entered >= 0) {
      if (i - entered > 5) return { st: null, d };
      if (rejects(P, i, dir) && (P.c[i] - far) * s > 0) return { st: i === P.L ? 'triggered' : null, d };
    }
  }
  return { st: 'forming', d };
}

function przSignal(P: Prep, p: Params, id: string, o: { dir: Dir; lo: number; hi: number; from: number; anchor: number; label: string; reasons: string[]; A: number; C: number; score: number; check?: (d: number) => boolean }): SetupSignal | null {
  const { st, d } = przState(P, o.dir, o.lo, o.hi, o.from);
  if (!st) return null;
  if (st === 'triggered' && o.check && !o.check(d)) return null;
  const s = o.dir === 'long' ? 1 : -1;
  const buf = num(p, 'buf', 0.25) * P.A;
  const far = o.dir === 'long' ? o.lo : o.hi, near = o.dir === 'long' ? o.hi : o.lo;
  const D = st === 'triggered' ? d : near;
  const stop = (o.dir === 'long' ? Math.min(far, D) : Math.max(far, D)) - s * buf;
  const ad = Math.abs(o.A - D);
  const cf = confluence(P, o.dir);
  return mk(id, P, {
    dir: o.dir, state: st, anchor: o.anchor, score: o.score + cf.pts + (st === 'triggered' ? 10 : 0), type: st === 'triggered' ? 'market' : 'limit',
    entry: st === 'triggered' ? P.c[P.L] : near, zone: [o.lo, o.hi], stop, targets: [D + s * 0.382 * ad, D + s * 0.618 * ad, o.C],
    reasons: [o.label, `PRZ ${fmtP(P, o.lo)}–${fmtP(P, o.hi)}`, ...o.reasons, ...cf.reasons, ...(st === 'triggered' ? ['Rejection close inside the PRZ'] : [])],
    waitingFor: [`price to reach the PRZ (${fmtP(P, near)})`, 'a rejection close inside it'],
    how: 'Enter on the rejection close inside the PRZ (or scale limits through the zone).', invalidation: `A close beyond the PRZ far edge ${fmtP(P, far)}.`,
    management: mgmt(o.dir, { extra: 'TP1 = 38.2% of AD, TP2 = 61.8% of AD, TP3 = point C.' }), expires: 20,
  });
}

// ── Fibonacci retracement ───────────────────────────────────────────────────────────────────────────────

const FIBS = [0.382, 0.5, 0.618, 0.786];

function fibRetrace(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const sw = swings(P, num(p, 'k', 5));
  if (sw.length < 2) return [];
  const a = sw[sw.length - 2], b = sw[sw.length - 1];
  const dir: Dir = b.kind === 'high' ? 'long' : 'short';
  const s = dir === 'long' ? 1 : -1;
  const leg = Math.abs(b.p - a.p);
  if (leg < 3 * P.A) return [];
  for (let i = b.i + 1; i <= P.L; i++) if ((dir === 'long' ? P.h[i] > b.p : P.l[i] < b.p) || (dir === 'long' ? P.l[i] < a.p : P.h[i] > a.p)) return [];
  const lvl = (r: number) => b.p - s * r * leg;
  const tol = 0.1 * P.A, buf = num(p, 'buf', 0.25) * P.A, L = P.L;
  const tg = [b.p, a.p + s * 1.272 * leg, a.p + s * 1.618 * leg];
  const ext = dir === 'long' ? P.l[L] : P.h[L];
  for (let k = FIBS.length - 1; k >= 0; k--) {
    const x = lvl(FIBS[k]);
    if (!((ext - x) * s <= tol && (P.c[L] - x) * s > 0)) continue;
    if (!rejects(P, L, dir)) return [];
    const stopLvl = k === FIBS.length - 1 ? a.p : lvl(FIBS[k + 1]);
    const golden = FIBS[k] === 0.618 || FIBS[k] === 0.5;
    const cf = confluence(P, dir);
    return [mk(id, P, { dir, state: 'triggered', anchor: P.t[b.i], score: 48 + (golden ? 8 : 0) + cf.pts, entry: P.c[L], stop: Math.min(ext * s, stopLvl * s) * s - s * buf, targets: tg,
      reasons: [`Leg ${fmtP(P, a.p)} → ${fmtP(P, b.p)}`, `Rejection at the ${(FIBS[k] * 100).toFixed(1)}% retracement ${fmtP(P, x)}`, ...cf.reasons],
      how: 'Enter at the close of the rejection bar at the Fibonacci level.', invalidation: `A close beyond ${fmtP(P, stopLvl)} (next level / swing origin).`,
      management: mgmt(dir, { extra: 'TP1 = swing extreme (0%), TP2 = 127.2% extension, TP3 = 161.8%.' }), meta: { fib: FIBS[k] } })];
  }
  if ((P.c[L] - lvl(0.382)) * s > 0) {
    return [mk(id, P, { dir, state: 'forming', anchor: P.t[b.i], score: 38, type: 'limit', entry: lvl(0.618), zone: [lvl(0.5), lvl(0.786)], stop: a.p - s * buf, targets: tg,
      reasons: [`Leg ${fmtP(P, a.p)} → ${fmtP(P, b.p)} retracing`], waitingFor: ['a rejection at 38.2/50/61.8/78.6%'], how: 'Wait for a rejection candle at a Fibonacci level.',
      invalidation: 'Swing origin broken.', management: mgmt(dir), expires: 30 })];
  }
  return [];
}

// ── Harmonics ───────────────────────────────────────────────────────────────────────────────────────────

function harmonics(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const sw = swings(P, num(p, 'k', 3));
  if (sw.length < 4) return [];
  const tol = num(p, 'tol', 0.05);
  const [X, A, B, C] = sw.slice(-4);
  const dir: Dir = C.kind === 'high' ? 'long' : 'short';
  if (Math.abs(A.p - X.p) < 2 * P.A) return [];
  let best: { name: HarmName; z: [number, number] } | null = null;
  for (const name of Object.keys(HARM_DEFS) as HarmName[]) {
    if (!checkHarmonic(name, X.p, A.p, B.p, C.p, undefined, tol)) continue;
    const z = harmonicPRZ(name, X.p, A.p, B.p, C.p, tol);
    if (!z) continue;
    if (dir === 'long' ? z[1] >= C.p : z[0] <= C.p) continue;
    best = { name, z };
    break;
  }
  if (!best) return [];
  const nm = best.name;
  return [przSignal(P, p, id, {
    dir, lo: best.z[0], hi: best.z[1], from: C.i, anchor: P.t[X.i], A: A.p, C: C.p, score: 48,
    label: `${dir === 'long' ? 'Bullish' : 'Bearish'} ${nm} (X ${fmtP(P, X.p)}, A ${fmtP(P, A.p)}, B ${fmtP(P, B.p)}, C ${fmtP(P, C.p)})`,
    reasons: [`AB/XA ${harmRatios(X.p, A.p, B.p, C.p).ab.toFixed(3)}, BC/AB ${harmRatios(X.p, A.p, B.p, C.p).bc.toFixed(3)}`],
    check: (d) => checkHarmonic(nm, X.p, A.p, B.p, C.p, d, tol * 2),
  })];
}

// ── Elliott ─────────────────────────────────────────────────────────────────────────────────────────────

function wave3(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const thr = num(p, 'zz', 2.5);
  const z = zigzagConf(P, thr);
  const buf = num(p, 'buf', 0.25) * P.A;
  const out: Array<SetupSignal | null> = [];
  if (z.length >= 3) {
    const [w0, w1, w2] = z.slice(-3);
    const dir: Dir = w2.kind === 'low' ? 'long' : 'short';
    const s = dir === 'long' ? 1 : -1;
    const W1 = Math.abs(w1.p - w0.p), r = Math.abs(w1.p - w2.p) / W1;
    if (w2.conf === P.L && (w2.p - w0.p) * s > 0 && r >= 0.382 && r <= 0.886 && W1 >= 2 * P.A) {
      out.push(mk(id, P, { dir, state: 'triggered', anchor: P.t[w0.i], score: 50 + (r >= 0.5 && r <= 0.618 ? 10 : 0) + confluence(P, dir).pts, entry: P.c[P.L], stop: w2.p - s * buf,
        targets: [w2.p + s * W1, w2.p + s * 1.618 * W1, w2.p + s * 2.618 * W1],
        reasons: [`Wave 1 ${fmtP(P, w0.p)} → ${fmtP(P, w1.p)}`, `Wave 2 retraced ${(r * 100).toFixed(1)}% and held above the wave-1 origin`, 'Reversal off the wave-2 extreme confirmed'],
        how: 'Enter at the close that confirms the wave-2 low (reversal ≥ zigzag threshold).', invalidation: `Wave 2 extreme ${fmtP(P, w2.p)} broken (count wrong).`,
        management: mgmt(dir, { extra: 'Wave 3 = 1.618× wave 1 typical; take the bulk there.' }), meta: { retrace: +r.toFixed(3) } }));
    }
  }
  if (z.length >= 2) {
    const [w0, w1] = z.slice(-2);
    const dir: Dir = w1.kind === 'high' ? 'long' : 'short';
    const s = dir === 'long' ? 1 : -1;
    const W1 = Math.abs(w1.p - w0.p);
    let ext = w1.p;
    for (let i = w1.i + 1; i <= P.L; i++) ext = dir === 'long' ? Math.min(ext, P.l[i]) : Math.max(ext, P.h[i]);
    const r = Math.abs(w1.p - ext) / W1;
    if (W1 >= 2 * P.A && r >= 0.382 && r <= 0.886 && (ext - w0.p) * s > 0) {
      out.push(mk(id, P, { dir, state: 'forming', anchor: P.t[w0.i], score: 40, type: 'stop', entry: ext + s * thr * P.A, stop: ext - s * buf, targets: [ext + s * W1, ext + s * 1.618 * W1],
        reasons: [`Possible wave 1 ${fmtP(P, w0.p)} → ${fmtP(P, w1.p)}`, `Wave 2 at ${(r * 100).toFixed(1)}%`], waitingFor: ['a confirmed wave-2 low (reversal ≥ zigzag threshold)'],
        how: 'Stop entry once price reverses off the wave-2 extreme.', invalidation: `Wave-1 origin ${fmtP(P, w0.p)} broken.`, management: mgmt(dir), expires: 20 }));
    }
  }
  return out;
}

function wave5(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const z = zigzagConf(P, num(p, 'zz', 2.5));
  if (z.length < 5) return [];
  const [w0, w1, w2, w3, w4] = z.slice(-5);
  const up = w0.kind === 'low', s = up ? 1 : -1;
  const v = [w0, w1, w2, w3, w4].map((x) => x.p * s);
  if (!(v[1] > v[0] && v[2] > v[0] && v[3] > v[1] && v[4] > v[1] && v[3] > v[4])) return [];
  const W1 = v[1] - v[0], W3 = v[3] - v[2];
  let ext = w4.p, extI = w4.i;
  for (let i = w4.i + 1; i <= P.L; i++) if ((up ? P.h[i] : P.l[i]) * s > ext * s) { ext = up ? P.h[i] : P.l[i]; extI = i; }
  const W5 = (ext - w4.p) * s;
  if (!((ext - w3.p) * s > 0 && W5 >= 0.618 * W1)) return [];
  if (W3 < W1 && W3 < W5) return []; // wave 3 would be the shortest
  if (P.L - extI > 3) return [];
  const dir: Dir = up ? 'short' : 'long';
  const L = P.L;
  const reversal = up ? P.c[L] < P.l[L - 1] && P.c[L] < P.o[L] : P.c[L] > P.h[L - 1] && P.c[L] > P.o[L];
  const rsi = rsiOf(P, 14);
  const div = Number.isFinite(rsi[extI]) && Number.isFinite(rsi[w3.i]) && (rsi[extI] - rsi[w3.i]) * s < 0;
  const buf = num(p, 'buf', 0.25) * P.A;
  const common = { dir, anchor: P.t[w0.i], stop: ext + s * buf, targets: [w4.p, w2.p],
    reasons: [`Five-wave ${up ? 'advance' : 'decline'} (rules: W2 holds, W3 not shortest, W4 no overlap)`, `Wave 5 = ${(W5 / W1).toFixed(2)}× wave 1`, ...(div ? ['RSI divergence vs wave 3'] : [])],
    how: 'Fade the completed fifth wave on a reversal close.', invalidation: `New extreme beyond ${fmtP(P, ext)}.`, management: mgmt(dir, { extra: 'TP1 = wave-4 extreme, TP2 = wave-2 extreme (ABC correction).' }) };
  if (reversal) return [mk(id, P, { ...common, state: 'triggered', score: 50 + (div ? 12 : 0), entry: P.c[L] })];
  return [mk(id, P, { ...common, state: 'forming', score: 38 + (div ? 8 : 0), type: 'stop', entry: up ? P.l[L] : P.h[L], waitingFor: [`a close ${up ? 'below' : 'above'} the prior bar (reversal)`], expires: 3 })];
}

// ── Three drives & AB=CD ────────────────────────────────────────────────────────────────────────────────

function threeDrives(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const sw = swings(P, num(p, 'k', 3));
  if (sw.length < 4) return [];
  const [d1, c1, d2, c2] = sw.slice(-4);
  const up = d1.kind === 'high', s = up ? 1 : -1;
  if (!((d2.p - d1.p) * s > 0 && (c2.p - c1.p) * s > 0)) return [];
  const ext2 = Math.abs(d2.p - c1.p) / Math.abs(d1.p - c1.p);
  if (ext2 < 1.13 || ext2 > 1.9) return [];
  const corr = Math.abs(d2.p - c2.p);
  const a = c2.p + s * 1.272 * corr, b = c2.p + s * 1.618 * corr;
  const lo = Math.min(a, b), hi = Math.max(a, b);
  if (Math.abs(d1.p - c1.p) < 1.5 * P.A) return [];
  const dir: Dir = up ? 'short' : 'long';
  return [przSignal(P, p, id, { dir, lo, hi, from: c2.i, anchor: P.t[d1.i], A: d2.p, C: c2.p, score: 46,
    label: `Three drives ${up ? 'up' : 'down'}: drive 2 = ${ext2.toFixed(2)}× correction 1; drive-3 zone = 1.272–1.618 of correction 2`, reasons: [] })];
}

function abcd(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const sw = swings(P, num(p, 'k', 3));
  if (sw.length < 3) return [];
  const [A, B, C]: Swing[] = sw.slice(-3);
  const dir: Dir = C.kind === 'high' ? 'long' : 'short';
  const s = dir === 'long' ? 1 : -1;
  const ab = Math.abs(A.p - B.p);
  if (ab < 2 * P.A || !((A.p - C.p) * s > 0)) return [];
  const r = Math.abs(C.p - B.p) / ab;
  if (r < 0.382 || r > 0.886) return [];
  const d1 = C.p - s * ab, d2 = C.p - s * 1.272 * ab;
  return [przSignal(P, p, id, { dir, lo: Math.min(d1, d2), hi: Math.max(d1, d2), from: C.i, anchor: P.t[A.i], A: C.p, C: C.p, score: 46,
    label: `AB=CD: AB ${fmtP(P, ab)}, BC retrace ${(r * 100).toFixed(1)}%; D = C − (1.0–1.272)×AB`, reasons: [] })];
}

const NP = (key: string, label: string, def: number, min: number, max: number, step: number) => ({ key, label, type: 'number' as const, default: def, min, max, step });

export const FIB_DETECTORS: Detector[] = [
  define({ id: 'fib_retracement', name: 'Fibonacci retracement entry', family: FIB, summary: 'Last swing leg (k=5 fractals, ≥ 3×ATR); rejection close at 38.2/50/61.8/78.6%; stop past the next level; targets 0%, 127.2%, 161.8%.', style: ['day', 'swing'], minBars: 60,
    params: [P_BUF, NP('k', 'Swing strength', 5, 2, 10, 1)], run: fibRetrace }),
  define({ id: 'fib_harmonic', name: 'Harmonic pattern (Gartley/Bat/Butterfly/Crab/Shark/Cypher)', family: FIB, summary: 'X-A-B-C ratios inside the pattern windows (±5%); PRZ from the XA (XC for Cypher) retracement ∩ CD/BC; rejection close in the PRZ.', style: ['day', 'swing'], minBars: 60,
    params: [P_BUF, NP('k', 'Swing strength', 3, 2, 10, 1), NP('tol', 'Ratio tolerance', 0.05, 0.01, 0.2, 0.01)], run: harmonics }),
  define({ id: 'elliott_wave3', name: 'Elliott wave-3 entry', family: FIB, summary: 'ATR zigzag (2.5×): wave 2 retraces 38.2–88.6% of wave 1 without breaking its origin; enter when the wave-2 extreme is confirmed.', style: ['swing', 'day'], minBars: 80,
    params: [P_BUF, NP('zz', 'ZigZag threshold (×ATR)', 2.5, 1, 8, 0.5)], run: wave3 }),
  define({ id: 'elliott_wave5', name: 'Elliott wave-5 exhaustion', family: FIB, summary: 'Valid 0-4 impulse, wave 5 beyond wave 3 and ≥ 0.618× wave 1; fade on a reversal close (RSI divergence scores higher).', style: ['swing', 'day'], minBars: 100,
    params: [P_BUF, NP('zz', 'ZigZag threshold (×ATR)', 2.5, 1, 8, 0.5)], run: wave5 }),
  define({ id: 'pa_three_drives', name: 'Three drives', family: 'Price action', summary: 'Drive 2 = 1.13–1.9× correction 1; drive 3 zone = 1.272–1.618× correction 2; rejection close in the zone.', style: ['day', 'swing'], minBars: 60,
    params: [P_BUF, NP('k', 'Swing strength', 3, 2, 10, 1)], run: threeDrives }),
  define({ id: 'pa_abcd', name: 'AB=CD measured move', family: 'Price action', summary: 'BC retraces 38.2–88.6% of AB; D zone = C − 1.0…1.272×AB; rejection close in the zone.', style: ['day', 'swing'], minBars: 40,
    params: [P_BUF, NP('k', 'Swing strength', 3, 2, 10, 1)], run: abcd }),
];
