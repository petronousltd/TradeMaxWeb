import type { KeyValueStore, Tolerance, TP } from './drawings';

/**
 * Gann tools (pure, no DOM). Everything lives in (t, p) space: t = ms since epoch, p = price, the same as
 * drawings.ts, so the overlay only needs a ChartTransform to render.
 *
 * Gann geometry is only meaningful once a price-per-bar scale is chosen ("1x1" = the market moves `scale`
 * price units per bar). There is no objectively right scale; the helpers below offer two common heuristics
 * (ATR and a pivot-to-pivot move). These are geometric reference lines, not predictions.
 */

// ── Fan ─────────────────────────────────────────────────────────────────────

export interface GannRatio {
  /** Label as Gann wrote it: "<price>x<time>" — 1x2 = 1 price unit per 2 bars, 2x1 = 2 price units per bar. */
  label: string;
  /** Price units (multiples of `scale`) per bar. */
  slope: number;
}

export const GANN_FAN_RATIOS: GannRatio[] = [
  { label: '1x8', slope: 1 / 8 },
  { label: '1x4', slope: 1 / 4 },
  { label: '1x3', slope: 1 / 3 },
  { label: '1x2', slope: 1 / 2 },
  { label: '1x1', slope: 1 },
  { label: '2x1', slope: 2 },
  { label: '3x1', slope: 3 },
  { label: '4x1', slope: 4 },
  { label: '8x1', slope: 8 },
];

export interface GannFanSpec {
  pivot: TP;
  /** Price units per bar for the 1x1 line (> 0). */
  scale: number;
  /** Bar duration in ms (> 0), converts bars → time. */
  barMs: number;
  /** 'up' fans rise from a low pivot; 'down' fans fall from a high pivot. */
  dir: 'up' | 'down';
  /** How far to project the lines, in bars (default 200). */
  horizonBars?: number;
}

export interface GannLine {
  label: string;
  /** Signed price change per ms (already includes direction). */
  slopePerMs: number;
  a: TP;
  b: TP;
}

/** Fan lines: p(t) = pivot.p ± slope·scale·(t − pivot.t)/barMs, drawn from the pivot to pivot + horizonBars. */
export function gannFan(spec: GannFanSpec): GannLine[] {
  if (!(spec.scale > 0) || !(spec.barMs > 0)) return [];
  const sign = spec.dir === 'up' ? 1 : -1;
  const horizon = spec.horizonBars ?? 200;
  const tEnd = spec.pivot.t + horizon * spec.barMs;
  return GANN_FAN_RATIOS.map((r) => {
    const slopePerMs = (sign * r.slope * spec.scale) / spec.barMs;
    return { label: r.label, slopePerMs, a: { ...spec.pivot }, b: { t: tEnd, p: spec.pivot.p + slopePerMs * (tEnd - spec.pivot.t) } };
  });
}

/** Price of a fan line at time t (extends beyond a/b). */
export function gannLinePriceAt(l: GannLine, t: number): number {
  return l.a.p + l.slopePerMs * (t - l.a.t);
}

/** Simple-average true range over the last `n` bars (TR = max(H−L, |H−prevC|, |L−prevC|)); undefined if too few bars. */
export function atr(highs: number[], lows: number[], closes: number[], n = 14): number | undefined {
  const len = Math.min(highs.length, lows.length, closes.length);
  if (len < 2 || n < 1) return undefined;
  const from = Math.max(1, len - n);
  let sum = 0;
  let cnt = 0;
  for (let i = from; i < len; i++) {
    const pc = closes[i - 1];
    sum += Math.max(highs[i] - lows[i], Math.abs(highs[i] - pc), Math.abs(lows[i] - pc));
    cnt++;
  }
  return cnt ? sum / cnt : undefined;
}

/** Auto-scale from volatility: 1x1 = one ATR per bar. */
export function scaleFromAtr(highs: number[], lows: number[], closes: number[], n = 14): number | undefined {
  const a = atr(highs, lows, closes, n);
  return a !== undefined && a > 0 ? a : undefined;
}

/** Auto-scale from a swing: the 1x1 passes through both pivots, i.e. |Δp| / bars between them. */
export function scaleFromPivots(a: TP, b: TP, barMs: number): number | undefined {
  const bars = Math.abs(b.t - a.t) / barMs;
  if (!(bars > 0) || !(barMs > 0)) return undefined;
  const s = Math.abs(b.p - a.p) / bars;
  return s > 0 ? s : undefined;
}

// ── Box ─────────────────────────────────────────────────────────────────────

export const GANN_BOX_DIVISIONS = [0, 0.25, 0.382, 0.5, 0.618, 0.75, 1];

export interface GannBox {
  /** Horizontal levels: price(r) = a.p + (b.p − a.p)·r. */
  prices: Array<{ ratio: number; p: number }>;
  /** Vertical levels: time(r) = a.t + (b.t − a.t)·r. */
  times: Array<{ ratio: number; t: number }>;
  /** Main diagonals: a→b and (a.t, b.p)→(b.t, a.p). */
  diagonals: Array<{ a: TP; b: TP }>;
}

export function gannBox(a: TP, b: TP, divisions: number[] = GANN_BOX_DIVISIONS): GannBox {
  return {
    prices: divisions.map((r) => ({ ratio: r, p: a.p + (b.p - a.p) * r })),
    times: divisions.map((r) => ({ ratio: r, t: a.t + (b.t - a.t) * r })),
    diagonals: [
      { a: { ...a }, b: { ...b } },
      { a: { t: a.t, p: b.p }, b: { t: b.t, p: a.p } },
    ],
  };
}

// ── Square of 9 ─────────────────────────────────────────────────────────────

export const SQ9_ANGLES = [45, 90, 180, 360];

export interface Sq9Level {
  /** Signed rotation in degrees (+ = resistance above, − = support below). */
  deg: number;
  p: number;
}

/**
 * Square of 9 levels around `price`. One full 360° turn of the Square of 9 spiral adds 2 to √price, so a
 * rotation of `deg` degrees moves √price by deg/180:
 *
 *     level(deg) = (√price + deg/180)²        e.g. price 100: +45° → 10.25² = 105.0625, +90° → 10.5² = 110.25,
 *                                                  +180° → 11² = 121, +360° → 12² = 144, −90° → 9.5² = 90.25
 *
 * (Equivalently (√p ± k/8·2)² for k eighth-turns.) Negative roots (√p − deg/180 < 0) are dropped. Prices are
 * used as-is — for instruments quoted with tiny or huge numbers, scale `price` first (e.g. ×100) and divide back.
 * Returned sorted by price ascending.
 */
export function squareOf9(price: number, angles: number[] = SQ9_ANGLES): Sq9Level[] {
  if (!(price > 0)) return [];
  const r = Math.sqrt(price);
  const out: Sq9Level[] = [];
  for (const deg of angles) {
    const k = deg / 180;
    out.push({ deg, p: (r + k) ** 2 });
    if (r - k > 0) out.push({ deg: -deg, p: (r - k) ** 2 });
  }
  return out.sort((x, y) => x.p - y.p);
}

// ── Time cycles ─────────────────────────────────────────────────────────────

export const GANN_CYCLE_COUNTS = [30, 45, 60, 90, 120, 144, 180, 360];
export const DAY_MS = 86_400_000;

export interface GannCycle {
  count: number;
  unit: 'bars' | 'days';
  t: number;
  label: string;
}

/** Vertical time marks pivot.t + count·unit, where unit = barMs ('bars') or 1 calendar day ('days'). */
export function gannCycles(pivotT: number, mode: 'bars' | 'days', barMs: number, counts: number[] = GANN_CYCLE_COUNTS): GannCycle[] {
  const unitMs = mode === 'days' ? DAY_MS : barMs;
  if (!(unitMs > 0)) return [];
  return counts.map((c) => ({ count: c, unit: mode, t: pivotT + c * unitMs, label: `${c}${mode === 'days' ? 'd' : 'b'}` }));
}

// ── User-placed items (model + persistence) ─────────────────────────────────

interface ItemBase {
  id: string;
  hidden?: boolean;
}
export interface GannFanItem extends ItemBase {
  kind: 'fan';
  anchor: TP;
  scale: number;
  barMs: number;
  dir: 'up' | 'down';
}
export interface GannBoxItem extends ItemBase {
  kind: 'box';
  anchor: TP;
  second: TP;
}
export interface GannSq9Item extends ItemBase {
  kind: 'sq9';
  anchor: TP;
}
export interface GannCyclesItem extends ItemBase {
  kind: 'cycles';
  anchor: TP;
  barMs: number;
  mode: 'bars' | 'days';
}
export type GannItem = GannFanItem | GannBoxItem | GannSq9Item | GannCyclesItem;
export type GannTool = GannItem['kind'];

const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const isTP = (x: unknown): x is TP => !!x && typeof x === 'object' && isNum((x as TP).t) && isNum((x as TP).p);

/** Structural validation of one untrusted object. */
export function validateGannItem(x: unknown): GannItem | undefined {
  if (!x || typeof x !== 'object') return undefined;
  const d = x as Record<string, unknown>;
  if (typeof d.id !== 'string' || !isTP(d.anchor)) return undefined;
  switch (d.kind) {
    case 'fan':
      return isNum(d.scale) && d.scale > 0 && isNum(d.barMs) && d.barMs > 0 && (d.dir === 'up' || d.dir === 'down') ? (d as unknown as GannItem) : undefined;
    case 'box':
      return isTP(d.second) ? (d as unknown as GannItem) : undefined;
    case 'sq9':
      return d as unknown as GannItem;
    case 'cycles':
      return isNum(d.barMs) && d.barMs > 0 && (d.mode === 'bars' || d.mode === 'days') ? (d as unknown as GannItem) : undefined;
    default:
      return undefined;
  }
}

/** Storage key per symbol: "trademax.gann.<SYMBOL>" (upper-cased like drawings). */
export const gannKey = (symbol: string) => `trademax.gann.${symbol.toUpperCase()}`;

export function saveGannItems(store: KeyValueStore, symbol: string, items: GannItem[]): void {
  if (!items.length && store.removeItem) store.removeItem(gannKey(symbol));
  else store.setItem(gannKey(symbol), JSON.stringify({ version: 1, symbol, items }));
}

/** Missing/corrupt data → []; invalid entries are dropped. */
export function loadGannItems(store: KeyValueStore, symbol: string): GannItem[] {
  const s = store.getItem(gannKey(symbol));
  if (!s) return [];
  try {
    const raw = JSON.parse(s) as { items?: unknown };
    return Array.isArray(raw?.items) ? raw.items.map(validateGannItem).filter((d): d is GannItem => !!d) : [];
  } catch {
    return [];
  }
}

/** Hit-test: near the anchor/second point, a fan line (right of the pivot), a Sq9 level, a cycle mark or the box border. */
export function hitTestGann(item: GannItem, q: TP, tol: Tolerance): boolean {
  if (item.hidden) return false;
  const near = (x: TP) => Math.abs(q.t - x.t) <= tol.t && Math.abs(q.p - x.p) <= tol.p;
  if (near(item.anchor)) return true;
  switch (item.kind) {
    case 'fan': {
      if (q.t < item.anchor.t) return false;
      // Compare in the normalised (t/tol.t, p/tol.p) space so steep and shallow lines behave alike.
      return gannFan({ pivot: item.anchor, scale: item.scale, barMs: item.barMs, dir: item.dir }).some((l) => {
        const k = (l.slopePerMs * tol.t) / tol.p;
        const dy = (q.p - gannLinePriceAt(l, q.t)) / tol.p;
        return Math.abs(dy) / Math.sqrt(1 + k * k) <= 1;
      });
    }
    case 'box': {
      if (near(item.second)) return true;
      const t0 = Math.min(item.anchor.t, item.second.t), t1 = Math.max(item.anchor.t, item.second.t);
      const p0 = Math.min(item.anchor.p, item.second.p), p1 = Math.max(item.anchor.p, item.second.p);
      const inT = q.t >= t0 - tol.t && q.t <= t1 + tol.t;
      const inP = q.p >= p0 - tol.p && q.p <= p1 + tol.p;
      const onEdge = Math.abs(q.t - t0) <= tol.t || Math.abs(q.t - t1) <= tol.t || Math.abs(q.p - p0) <= tol.p || Math.abs(q.p - p1) <= tol.p;
      return inT && inP && onEdge;
    }
    case 'sq9':
      return q.t >= item.anchor.t - tol.t && squareOf9(item.anchor.p).some((l) => Math.abs(q.p - l.p) <= tol.p);
    case 'cycles':
      return gannCycles(item.anchor.t, item.mode, item.barMs).some((c) => Math.abs(q.t - c.t) <= tol.t);
  }
}
