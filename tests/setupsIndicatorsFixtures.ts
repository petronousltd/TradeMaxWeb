/**
 * Deterministic synthetic bar builders for tests/setupsIndicators.test.ts. Each scenario is built so a specific
 * family of setups appears at a known bar; a mirrored copy (prices reflected around a level) must produce the
 * opposite-direction signal at the same bar.
 */
import { SBar } from '../src/setups/types';

export const H = 3_600_000;

/** Small quasi-random ripple that moves highs and lows (avoids degenerate zero directional movement). */
export const ripple = (i: number): number => 0.06 * Math.sin(i * 2.3) + 0.035 * Math.sin(i * 0.9 + 1);

/** Close path from [bars, slope] segments plus the ripple. */
export function path(start: number, segs: [number, number][], rip = 1): number[] {
  const out: number[] = [];
  let p = start;
  for (const [n, sl] of segs)
    for (let k = 0; k < n; k++) {
      p += sl;
      out.push(p + rip * ripple(out.length));
    }
  return out;
}

export interface BarOpts {
  wick?: (i: number) => number;
  vol?: (i: number) => number;
  /** Override the open of bar i (gaps). */
  open?: (i: number, prevClose: number) => number;
  t0?: number;
  step?: number;
}

/** Bars from closes: open = previous close (unless overridden), wicks beyond the body, constant volume. */
export function bars(c: number[], o: BarOpts = {}): SBar[] {
  const wick = o.wick ?? ((i: number) => 0.25 + 0.08 * Math.abs(Math.sin(i * 1.7)));
  const vol = o.vol ?? ((i: number) => 1000 + 100 * Math.sin(i * 0.37));
  const step = o.step ?? H;
  return c.map((x, i) => {
    const prev = i ? c[i - 1] : x;
    const op = o.open ? o.open(i, prev) : prev;
    const w = wick(i);
    return { t: (o.t0 ?? 0) + i * step, o: op, c: x, h: Math.max(op, x) + w, l: Math.min(op, x) - w, v: vol(i) };
  });
}

/** Reflect prices around k (long ↔ short). */
export function mirror(b: SBar[], k = 200): SBar[] {
  return b.map((x) => ({ ...x, o: k - x.o, c: k - x.c, h: k - x.l, l: k - x.h }));
}

/** Deterministic random walk with drift regimes, occasional gaps and volume spikes. */
export function walk(n: number, seed = 7, step = H): SBar[] {
  let s = seed;
  const rnd = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296;
  const out: SBar[] = [];
  let p = 100;
  let drift = 0;
  for (let i = 0; i < n; i++) {
    if (i % 120 === 0) drift = (rnd() - 0.5) * 0.4;
    const prev = p;
    p = Math.max(5, p + drift + (rnd() - 0.5) * 2);
    const o = rnd() < 0.02 ? prev * (1 + (rnd() - 0.5) * 0.12) : prev;
    out.push({ t: i * step, o, c: p, h: Math.max(o, p) + rnd(), l: Math.min(o, p) - rnd(), v: 50 + Math.floor(rnd() * 500) * (rnd() < 0.05 ? 6 : 1) });
  }
  return out;
}

// ── scenarios ────────────────────────────────────────────────────────────────

/** Flat → decline → rally (V reversal). Event: the rally starting at bar 250. */
export const vReversal = (): SBar[] => bars(path(100, [[200, 0], [50, -0.35], [70, 0.4]]));

/** Flat → decline → bounce → weaker lower low → rally (bullish divergence). */
export const divergenceLow = (): SBar[] => bars(path(100, [[200, 0], [30, -0.6], [8, 0.5], [12, -0.18], [40, 0.45]]), { vol: (i) => (i >= 238 && i < 250 ? 600 : 1000) });

/** Flat → uptrend → short pullback → resume. Pullback bars 260–265, resume from 266. */
export const trendPullback = (): SBar[] => bars(path(100, [[200, 0], [60, 0.5], [6, -0.6], [30, 0.5]]));

/** Oscillating range (bars 200–259) then a breakout leg from bar 260 on 3× volume. */
export function rangeBreakout(): SBar[] {
  const c = path(100, [[200, 0], [60, 0], [20, 0.6]]).map((x, i) => (i >= 200 && i < 260 ? x + 1.1 * Math.sin((i - 200) / 3) : i >= 260 ? x + 1.1 * Math.sin(60 / 3) : x));
  return bars(c, { vol: (i) => (i >= 260 ? 3000 : 1000) });
}

/** Volatile chop that contracts into a tight squeeze (250–289), then breaks out up at 290 on volume. */
export function squeeze(): SBar[] {
  const c = path(100, [[200, 0], [90, 0], [20, 0.5]]).map((x, i) => (i >= 200 && i < 250 ? x + 2.5 * Math.sin((i - 200) / 2.5) : x));
  return bars(c, { wick: (i) => (i >= 250 && i < 290 ? 0.08 : 0.25 + 0.08 * Math.abs(Math.sin(i * 1.7))), vol: (i) => (i >= 290 ? 3000 : 1000) });
}
