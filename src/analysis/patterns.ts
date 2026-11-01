import { findPivots, Pivot } from '../core/swings';

/**
 * HEURISTIC pattern tools (auto-Fib, harmonics, Elliott-wave candidates) on OHLC arrays.
 * Every output is labelled `heuristic: true`: these are geometric rules of thumb fitted to pivots,
 * not observed order flow and not predictions. Points carry bar index + price so the UI can draw them directly.
 */

export interface SwingPoint {
  index: number;
  price: number;
  kind: 'high' | 'low';
}

// ── Pivot helpers ────────────────────────────────────────────────────────────

/** Collapses runs of same-kind pivots into their extreme (highest high / lowest low) so highs and lows alternate. */
export function alternatePivots(pivots: Pivot[]): SwingPoint[] {
  const out: SwingPoint[] = [];
  for (const p of [...pivots].sort((a, b) => a.index - b.index)) {
    const last = out[out.length - 1];
    if (last && last.kind === p.kind) {
      if ((p.kind === 'high' && p.price > last.price) || (p.kind === 'low' && p.price < last.price)) out[out.length - 1] = { ...p };
    } else if (last && last.index === p.index) {
      continue; // outside bar that is both pivot high and low: keep the first to preserve alternation
    } else out.push({ ...p });
  }
  return out;
}

/**
 * ZigZag: a new swing is confirmed once price reverses by ≥ `pct` (fraction, e.g. 0.05) from the running extreme.
 * Uses highs for up-legs and lows for down-legs. The last (unconfirmed) extreme is appended when `includeLast`.
 */
export function zigzag(highs: number[], lows: number[], pct: number, includeLast = false): SwingPoint[] {
  const n = Math.min(highs.length, lows.length);
  const out: SwingPoint[] = [];
  let dir: 0 | 1 | -1 = 0; // 1 = tracking an up-leg high, −1 = tracking a down-leg low
  let hiI = 0;
  let loI = 0;
  for (let i = 1; i < n; i++) {
    if (dir === 0) {
      if (highs[i] > highs[hiI]) hiI = i;
      if (lows[i] < lows[loI]) loI = i;
      if (highs[hiI] >= lows[loI] * (1 + pct)) {
        if (loI < hiI) {
          out.push({ index: loI, price: lows[loI], kind: 'low' });
          dir = 1;
        } else {
          out.push({ index: hiI, price: highs[hiI], kind: 'high' });
          dir = -1;
        }
      }
    } else if (dir === 1) {
      if (highs[i] > highs[hiI]) hiI = i;
      else if (lows[i] <= highs[hiI] * (1 - pct)) {
        out.push({ index: hiI, price: highs[hiI], kind: 'high' });
        dir = -1;
        loI = i;
      }
    } else {
      if (lows[i] < lows[loI]) loI = i;
      else if (highs[i] >= lows[loI] * (1 + pct)) {
        out.push({ index: loI, price: lows[loI], kind: 'low' });
        dir = 1;
        hiI = i;
      }
    }
  }
  if (includeLast && dir !== 0) {
    out.push(dir === 1 ? { index: hiI, price: highs[hiI], kind: 'high' } : { index: loI, price: lows[loI], kind: 'low' });
  }
  return out;
}

// ── Auto-Fibonacci ───────────────────────────────────────────────────────────

export const FIB_RATIOS = [0, 0.236, 0.382, 0.5, 0.618, 0.705, 0.786, 0.886, 1, 1.272, 1.618];

export interface FibLevels {
  heuristic: true;
  /** Swing start and end (the leg being retraced). */
  from: SwingPoint;
  to: SwingPoint;
  direction: 'up' | 'down';
  /** ratio → price; 0 = swing end, 1 = swing start, > 1 = extension beyond the start. */
  levels: Array<{ ratio: number; price: number }>;
}

/** Retracement prices of the leg a → b: price(r) = b − (b − a) × r. */
export function fibLevels(from: SwingPoint, to: SwingPoint, ratios = FIB_RATIOS): FibLevels {
  return {
    heuristic: true,
    from,
    to,
    direction: to.price >= from.price ? 'up' : 'down',
    levels: ratios.map((r) => ({ ratio: r, price: to.price - (to.price - from.price) * r })),
  };
}

/**
 * Auto-Fib on the last confirmed swing: fractal pivots (findPivots, `strength` bars each side — confirmed only
 * `strength` bars later), alternated, and the last two pivots define the leg. Includes Creamer's 0.705/0.786/0.886.
 */
export function autoFib(highs: number[], lows: number[], strength = 5, ratios = FIB_RATIOS): FibLevels | undefined {
  const sw = alternatePivots(findPivots(highs, lows, strength));
  if (sw.length < 2) return undefined;
  return fibLevels(sw[sw.length - 2], sw[sw.length - 1], ratios);
}

// ── Harmonics ────────────────────────────────────────────────────────────────

export type HarmonicName = 'Gartley' | 'Bat' | 'Butterfly' | 'Crab';

interface HarmonicSpec {
  /** AB / XA */
  ab: [number, number];
  /** BC / AB */
  bc: [number, number];
  /** CD / BC */
  cd: [number, number];
  /** AD / XA (D retracement of XA) */
  ad: [number, number];
}

/** Standard (Carney) ratio windows. Single-value ratios are given as [x, x] and widened by the tolerance. */
export const HARMONIC_SPECS: Record<HarmonicName, HarmonicSpec> = {
  Gartley: { ab: [0.618, 0.618], bc: [0.382, 0.886], cd: [1.272, 1.618], ad: [0.786, 0.786] },
  Bat: { ab: [0.382, 0.5], bc: [0.382, 0.886], cd: [1.618, 2.618], ad: [0.886, 0.886] },
  Butterfly: { ab: [0.786, 0.786], bc: [0.382, 0.886], cd: [1.618, 2.24], ad: [1.272, 1.618] },
  Crab: { ab: [0.382, 0.618], bc: [0.382, 0.886], cd: [2.24, 3.618], ad: [1.618, 1.618] },
};

export interface HarmonicMatch {
  heuristic: true;
  name: HarmonicName;
  /** bullish = D is a low (expect up), bearish = D is a high. */
  direction: 'bullish' | 'bearish';
  points: { X: SwingPoint; A: SwingPoint; B: SwingPoint; C: SwingPoint; D: SwingPoint };
  ratios: { ab: number; bc: number; cd: number; ad: number };
  /** Mean relative distance of the ratios from their windows (0 = all inside). Lower is better. */
  error: number;
}

const windowError = (v: number, [lo, hi]: [number, number]) => (v < lo ? (lo - v) / lo : v > hi ? (v - hi) / hi : 0);

/**
 * Tests one 5-pivot XABCD (alternating) against each spec. A ratio passes if it lies inside its window widened by
 * `tol` (relative, default 5%): [lo × (1 − tol), hi × (1 + tol)]. Pivots must alternate high/low.
 */
export function matchHarmonic(pts: SwingPoint[], tol = 0.05): HarmonicMatch[] {
  if (pts.length !== 5) return [];
  const [X, A, B, C, D] = pts;
  for (let i = 1; i < 5; i++) if (pts[i].kind === pts[i - 1].kind) return [];
  const xa = Math.abs(A.price - X.price);
  const ab = Math.abs(B.price - A.price);
  const bc = Math.abs(C.price - B.price);
  const cd = Math.abs(D.price - C.price);
  if (!(xa > 0 && ab > 0 && bc > 0)) return [];
  const r = { ab: ab / xa, bc: bc / ab, cd: cd / bc, ad: Math.abs(A.price - D.price) / xa };
  const direction = D.kind === 'low' ? 'bullish' : 'bearish';
  const out: HarmonicMatch[] = [];
  for (const name of Object.keys(HARMONIC_SPECS) as HarmonicName[]) {
    const s = HARMONIC_SPECS[name];
    const errs = (['ab', 'bc', 'cd', 'ad'] as const).map((k) => windowError(r[k], s[k]));
    if (errs.every((e) => e <= tol)) out.push({ heuristic: true, name, direction, points: { X, A, B, C, D }, ratios: r, error: errs.reduce((a, b) => a + b, 0) / 4 });
  }
  return out.sort((a, b) => a.error - b.error);
}

/** Slides a 5-pivot window over alternating swings and returns every harmonic match (best fit first per window). */
export function findHarmonics(swings: SwingPoint[], tol = 0.05): HarmonicMatch[] {
  const out: HarmonicMatch[] = [];
  for (let i = 0; i + 5 <= swings.length; i++) out.push(...matchHarmonic(swings.slice(i, i + 5), tol));
  return out;
}

/** Convenience: fractal pivots → alternation → harmonic scan on OHLC highs/lows. */
export function detectHarmonics(highs: number[], lows: number[], strength = 3, tol = 0.05): HarmonicMatch[] {
  return findHarmonics(alternatePivots(findPivots(highs, lows, strength)), tol);
}

// ── Elliott-wave candidates ──────────────────────────────────────────────────

export interface WaveCandidate {
  heuristic: true;
  direction: 'up' | 'down';
  /** Pivots labelled 0..5 (0 = start of wave 1). */
  points: Array<SwingPoint & { label: '0' | '1' | '2' | '3' | '4' | '5' }>;
  /** Wave lengths |end − start| for waves 1..5. */
  lengths: [number, number, number, number, number];
  rules: { wave2NotBeyondStart: boolean; wave3NotShortest: boolean; wave4NoOverlap: boolean };
  /** Wave 5 failed to exceed wave 3's end. */
  truncated: boolean;
}

/**
 * Impulse 1-5 candidates on alternating ZigZag swings, keeping only windows that pass the three hard rules:
 * wave 2 never retraces beyond the start of wave 1; wave 3 is not the shortest of 1, 3, 5;
 * wave 4 does not enter wave 1's price territory. Wave 3 must also end beyond wave 1.
 */
export function labelWaves(swings: SwingPoint[]): WaveCandidate[] {
  const out: WaveCandidate[] = [];
  for (let i = 0; i + 6 <= swings.length; i++) {
    const p = swings.slice(i, i + 6);
    const up = p[0].kind === 'low';
    const s = up ? 1 : -1;
    const v = p.map((x) => x.price * s); // mirror bearish so the rules read the same
    const L = [1, 2, 3, 4, 5].map((k) => Math.abs(p[k].price - p[k - 1].price)) as WaveCandidate['lengths'];
    const rules = {
      wave2NotBeyondStart: v[2] > v[0],
      wave3NotShortest: !(L[2] < L[0] && L[2] < L[4]),
      wave4NoOverlap: v[4] > v[1],
    };
    if (!(rules.wave2NotBeyondStart && rules.wave3NotShortest && rules.wave4NoOverlap && v[3] > v[1] && v[1] > v[0])) continue;
    out.push({
      heuristic: true,
      direction: up ? 'up' : 'down',
      points: p.map((x, k) => ({ ...x, label: String(k) as '0' })),
      lengths: L,
      rules,
      truncated: v[5] <= v[3],
    });
  }
  return out;
}

/** Convenience: ZigZag(pct) on highs/lows → impulse candidates (unconfirmed last leg included). */
export function detectWaves(highs: number[], lows: number[], pct = 0.03): WaveCandidate[] {
  return labelWaves(zigzag(highs, lows, pct, true));
}
