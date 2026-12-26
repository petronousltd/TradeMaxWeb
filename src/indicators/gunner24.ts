/**
 * GUNNER24 Forecasting Technique (Eduard Altmann, GUNNER24 Trading Manual V 1.3, 2009) on closed OHLC bars.
 * Construction (p3–8):
 *  - The first impulse decides everything: from the extreme (the low for an Up setup) to the first significant
 *    opposite extreme, M candles → N = the Fibonacci count ≤ M (1, 2, 3, 5, 8, 13, 21 …; min 3, p5–7); count N
 *    candles back from the impulse end (#1) → the start candle; origin = its low (Up) / high (Down).
 *  - The square is sized so the blue arc (radius 1) passes through the impulse end in SCREEN space: with k price per
 *    bar, R = √(Δt² + (Δp / k)²) → square T = R bars × P = R·k price (p6, p8). k is frozen when the setup is made.
 *  - 5 × 5 squares from the origin (right / up for Up, right / down for Down); horizontals every P, time lines every
 *    ½ square (left, centre and right of a square = the strongest, p11, 13); angles 1×1, 1×2, 2×1 (+1×4, 1×8, p9).
 *  - Arcs around the origin (radius in squares, measured from the manual's figures): blue 1; double arcs
 *    {1.414, 1.5}, {2, √5}, {3, √10}, {4, √17}, {5, √26}. Up: 3rd and 5th (red) = strong resistance = the main targets,
 *    2nd / 4th (green) = support; Down mirrored (p3, 10). Main target areas = 3rd / 5th arc × 1×1 (p3).
 * Trade rules turned into signals (p9–14), each on a close beyond the line by the lost-motion buffer
 * [default 0.25 ATR, p13]:
 *  - 2.3 arc broken with the setup → the next arc is the target; 2.4 recapture (closed back through the broken arc
 *    before the next one) → the reversal; 5 a horizontal square line broken → the next horizontal; 4.3 the 1×1
 *    recaptured → with the setup; G9 price back at the start point = the setup is invalid.
 *  - Stops [default where the manual is silent]: beyond the broken line's other side / the extreme since the break;
 *    G1 the starting point for the setup itself. No sizing rules in the manual. Nothing is traded.
 */
import { ewSwings, EwPivot } from './elliottOptions';

export interface G24Bar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export const G24_FIB = [1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144];
/** Arc radii in squares: the blue arc, then the five double arcs. */
export const G24_ARCS: Array<{ name: string; r: number[] }> = [
  { name: 'blue arc', r: [1] },
  { name: '1st double arc', r: [Math.SQRT2, 1.5] },
  { name: '2nd double arc', r: [2, Math.sqrt(5)] },
  { name: '3rd double arc', r: [3, Math.sqrt(10)] },
  { name: '4th double arc', r: [4, Math.sqrt(17)] },
  { name: '5th double arc', r: [5, Math.sqrt(26)] },
];
export const G24_ANGLES: Array<{ label: string; slope: number; minor?: boolean }> = [
  { label: '2×1', slope: 2 },
  { label: '1×1', slope: 1 },
  { label: '1×2', slope: 0.5 },
  { label: '1×4', slope: 0.25, minor: true },
  { label: '1×8', slope: 0.125, minor: true },
];

export interface G24Setup {
  dir: 1 | -1;
  /** The impulse: its extreme (start side) and end, as found from the swings. */
  impulseFrom: number;
  impulseTo: number;
  /** Candles counted M and the Fibonacci count N used. */
  m: number;
  nFib: number;
  /** Origin: the start candle index and price. */
  oi: number;
  op: number;
  /** Square size: T bars × P price; k = price per bar. */
  T: number;
  P: number;
  k: number;
}

export type G24Kind = 'arc-break' | 'arc-recapture' | 'horizontal' | 'one-recapture';
export interface G24Signal {
  kind: G24Kind;
  i: number;
  dir: 1 | -1;
  entry: number;
  stop: number;
  target: number;
  text: string;
  outcome?: { exitI: number; how: 'target' | 'stop' | 'time'; r: number };
}

export interface G24Result {
  pivots: EwPivot[];
  setup?: G24Setup;
  signals: G24Signal[];
  /** Price at the start point = invalid (G9). */
  invalid?: { i: number };
  /** Where price is now: square (col, row), the arc zone and whether a time line is due. */
  now?: { col: number; row: number; arc: string; timeLine: boolean; above11: boolean };
}

export interface G24Params {
  swingK: number;
  /** Price per bar (0 = 1 ATR per bar). The chart passes its screen scale. */
  k: number;
  bufferAtr: number;
  maxHold: number;
}
export const G24_DEFAULTS: G24Params = { swingK: 2, k: 0, bufferAtr: 0.25, maxHold: 30 };

function atrOf(bars: readonly G24Bar[], n = 14): number[] {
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

/** The Fibonacci count ≤ M (at least 3, p7). */
export function g24Fib(m: number): number {
  let f = 3;
  for (const x of G24_FIB) if (x <= m && x >= 3) f = x;
  return f;
}

/** The setup from an impulse: from bar `from` (the extreme) to bar `to` (the opposite extreme). */
export function g24Setup(bars: readonly G24Bar[], from: number, to: number, dir: 1 | -1, k: number): G24Setup {
  const m = to - from + 1;
  const n = g24Fib(m);
  const oi = Math.max(0, to - (n - 1));
  // The start candle's low (Up) / high (Down) — but never above the impulse's own extreme side.
  const op = dir === 1 ? Math.min(bars[oi].l, bars[from].l) : Math.max(bars[oi].h, bars[from].h);
  const ep = dir === 1 ? bars[to].h : bars[to].l;
  const dt = to - oi;
  const dp = Math.abs(ep - op);
  const R = Math.sqrt(dt * dt + (dp / k) ** 2);
  return { dir, impulseFrom: from, impulseTo: to, m, nFib: n, oi, op, T: R, P: R * k, k };
}

/** Arc price at bar i for radius r (squares), undefined outside the arc's time extent. */
export function g24ArcAt(s: G24Setup, r: number, i: number): number | undefined {
  const u = (i - s.oi) / s.T;
  if (u < 0 || u > r) return undefined;
  return s.op + s.dir * Math.sqrt(r * r - u * u) * s.P;
}
/** Angle line price at bar i (slope in P per T). */
export const g24AngleAt = (s: G24Setup, slope: number, i: number) => s.op + s.dir * slope * ((i - s.oi) / s.T) * s.P;
/** Square coordinates (time in squares, price in squares) of a point. */
export const g24Coords = (s: G24Setup, i: number, p: number) => ({ u: (i - s.oi) / s.T, v: ((p - s.op) * s.dir) / s.P });

export function runGunner24(bars: readonly G24Bar[], params: Partial<G24Params> = {}): G24Result {
  const P0 = { ...G24_DEFAULTS, ...params };
  const pivots = ewSwings(bars, 14, P0.swingK);
  const atr = atrOf(bars);
  const res: G24Result = { pivots, signals: [] };
  const n = bars.length;
  const conf = pivots.filter((p) => p.confirmed);
  if (conf.length < 2 || n < 30) return res;
  // The current impulse: the last two confirmed swings (extreme → first significant opposite extreme).
  const a = conf[conf.length - 2], b = conf[conf.length - 1];
  const dir = (b.p > a.p ? 1 : -1) as 1 | -1;
  const li = n - 1;
  // Scaled at the impulse's end, so the arcs (and the signals already given on them) stay where they were drawn.
  const k = P0.k > 0 ? P0.k : atr[b.i] > 0 ? atr[b.i] : atr[li] > 0 ? atr[li] : Math.abs(b.p - a.p) / Math.max(1, b.i - a.i);
  const s = g24Setup(bars, a.i, b.i, dir, k);
  res.setup = s;

  const buf = (i: number) => P0.bufferAtr * (atr[i] > 0 ? atr[i] : k);
  const beyond = (c: number, line: number, d: number, i: number) => (c - line) * d > buf(i);
  /** Every arc line as (radius, arc index). */
  const arcLines = G24_ARCS.flatMap((arc, ai) => arc.r.map((r) => ({ r, ai })));
  const outcome = (sg: G24Signal) => {
    const risk = Math.abs(sg.entry - sg.stop) || 1e-9;
    for (let j = sg.i + 1; j < n; j++) {
      const x = bars[j];
      if (sg.dir === 1 ? x.l <= sg.stop : x.h >= sg.stop) return (sg.outcome = { exitI: j, how: 'stop', r: -1 });
      if (sg.dir === 1 ? x.h >= sg.target : x.l <= sg.target) return (sg.outcome = { exitI: j, how: 'target', r: Math.abs(sg.target - sg.entry) / risk });
      if (j - sg.i >= P0.maxHold) return (sg.outcome = { exitI: j, how: 'time', r: ((x.c - sg.entry) * sg.dir) / risk });
    }
    return undefined;
  };
  const push = (sg: G24Signal) => {
    if (sg.i < (b.at ?? b.i)) return; // the impulse's end was not confirmed yet
    if ((sg.entry - sg.stop) * sg.dir <= 0 || (sg.target - sg.entry) * sg.dir <= 0) return;
    outcome(sg);
    res.signals.push(sg);
  };

  let lastBrokenArc = -1;
  let brokenAt = -1;
  let below11 = false;
  let below11Ext = NaN;
  for (let i = s.impulseTo + 1; i < n; i++) {
    const x = bars[i], pv = bars[i - 1];
    // G9: back at the starting point → invalid.
    if ((x.c - s.op) * dir <= 0) {
      res.invalid = { i };
      break;
    }
    // Arcs: the outermost line of each double arc broken outward (with the setup), and the recapture.
    for (const { r, ai } of arcLines) {
      const isOuter = G24_ARCS[ai].r[G24_ARCS[ai].r.length - 1] === r;
      const v = g24ArcAt(s, r, i), vp = g24ArcAt(s, r, i - 1);
      if (v === undefined || vp === undefined) continue;
      if (isOuter && ai > lastBrokenArc && beyond(x.c, v, dir, i) && !beyond(pv.c, vp, dir, i - 1)) {
        const next = G24_ARCS[ai + 1];
        const tgt = next ? g24ArcAt(s, next.r[0], i) : undefined;
        const lo = Math.min(...[0, 1, 2].map((d) => (dir === 1 ? bars[i - d].l : -bars[i - d].h))) * (dir === 1 ? 1 : -1);
        push({ kind: 'arc-break', i, dir, entry: x.c, stop: lo - dir * buf(i), target: tgt ?? x.c + dir * s.P, text: `${G24_ARCS[ai].name} broken with the setup → target ${next ? next.name : '+1 square'} (2.3)` });
        lastBrokenArc = ai;
        brokenAt = i;
      }
    }
    if (lastBrokenArc >= 0 && brokenAt < i) {
      const inner = G24_ARCS[lastBrokenArc].r[0];
      const v = g24ArcAt(s, inner, i), vp = g24ArcAt(s, inner, i - 1);
      if (v !== undefined && vp !== undefined && beyond(x.c, v, -dir as 1 | -1, i) && !beyond(pv.c, vp, -dir as 1 | -1, i - 1)) {
        let ext = dir === 1 ? -Infinity : Infinity;
        for (let j = brokenAt; j <= i; j++) ext = dir === 1 ? Math.max(ext, bars[j].h) : Math.min(ext, bars[j].l);
        const prev = lastBrokenArc > 0 ? g24ArcAt(s, G24_ARCS[lastBrokenArc - 1].r[0], i) : undefined;
        push({ kind: 'arc-recapture', i, dir: -dir as 1 | -1, entry: x.c, stop: ext + dir * buf(i), target: prev ?? x.c - dir * s.P * 0.5, text: `Recapture of the ${G24_ARCS[lastBrokenArc].name} — a vehement failure: trade the reversal (2.4)` });
        lastBrokenArc = -1;
      }
    }
    // Horizontal square lines (rows 1..5) broken with the setup → the next horizontal.
    for (let row = 1; row <= 5; row++) {
      const h = s.op + dir * row * s.P;
      if (beyond(x.c, h, dir, i) && !beyond(pv.c, h, dir, i - 1))
        push({ kind: 'horizontal', i, dir, entry: x.c, stop: h - dir * 2 * buf(i), target: s.op + dir * (row + 1) * s.P, text: `Square line ${row} broken on a close → the next horizontal (5)` });
    }
    // 1×1 recapture (4.3): below the 1×1 (against the setup), then a close back over it.
    const l11 = g24AngleAt(s, 1, i), l11p = g24AngleAt(s, 1, i - 1);
    if ((x.c - l11) * dir < 0) {
      below11 = true;
      below11Ext = Number.isNaN(below11Ext) ? (dir === 1 ? x.l : x.h) : dir === 1 ? Math.min(below11Ext, x.l) : Math.max(below11Ext, x.h);
    } else if (below11 && beyond(x.c, l11, dir, i) && (pv.c - l11p) * dir <= 0) {
      const { v } = g24Coords(s, i, x.c);
      push({ kind: 'one-recapture', i, dir, entry: x.c, stop: below11Ext - dir * buf(i), target: s.op + dir * Math.max(1, Math.ceil(v + 1e-9)) * s.P, text: '1×1 recaptured → the setup resumes, usually stronger (4.3)' });
      below11 = false;
      below11Ext = NaN;
    }
  }

  // Where price is now.
  const c = bars[li].c;
  const { u, v } = g24Coords(s, li, c);
  const dist = Math.sqrt(u * u + v * v);
  let arc = 'inside the blue arc';
  for (let ai = 0; ai < G24_ARCS.length; ai++) {
    const rs = G24_ARCS[ai].r;
    if (dist >= rs[0] - 0.05 && dist <= rs[rs.length - 1] + 0.05) arc = `in the ${G24_ARCS[ai].name}`;
    else if (dist > rs[rs.length - 1]) arc = `beyond the ${G24_ARCS[ai].name}`;
  }
  const half = u * 2;
  res.now = { col: Math.floor(u) + 1, row: Math.floor(v) + 1, arc, timeLine: Math.abs(half - Math.round(half)) * (s.T / 2) <= 1, above11: v >= u };
  return res;
}
