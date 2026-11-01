/**
 * Drawing-object model (pure data, no DOM): objects live in price/time space (t = ms since epoch, p = price),
 * so they survive zoom, pan and timeframe changes. Hit-testing takes a tolerance in the same units — the UI
 * converts its pixel tolerance with its current scale (tol.t = px × ms-per-px, tol.p = px × price-per-px).
 */

export interface TP {
  t: number;
  p: number;
}

export interface DrawingStyle {
  color?: string;
  width?: number;
  dash?: number[];
  fill?: string;
}

interface Base {
  id: string;
  style?: DrawingStyle;
  locked?: boolean;
  hidden?: boolean;
}

export interface TrendLine extends Base {
  kind: 'trendline';
  a: TP;
  b: TP;
  extendLeft?: boolean;
  extendRight?: boolean;
}
export interface HorizontalLine extends Base {
  kind: 'hline';
  p: number;
}
export interface Rectangle extends Base {
  kind: 'rect';
  a: TP;
  b: TP;
}
export interface FibRetracement extends Base {
  kind: 'fib';
  /** Swing start (ratio 1) and end (ratio 0). */
  a: TP;
  b: TP;
  ratios: number[];
}
export interface AnchoredVwap extends Base {
  kind: 'avwap';
  /** Anchor bar time; price is where the user clicked (display only, the VWAP is computed from bars). */
  anchor: TP;
}
export interface TextNote extends Base {
  kind: 'text';
  at: TP;
  text: string;
}

export type Drawing = TrendLine | HorizontalLine | Rectangle | FibRetracement | AnchoredVwap | TextNote;
export type DrawingKind = Drawing['kind'];

export const DEFAULT_FIB_RATIOS = [0, 0.236, 0.382, 0.5, 0.618, 0.705, 0.786, 0.886, 1];

let seq = 0;
/** Unique-enough id: time base-36 + counter + random suffix. */
export function newId(): string {
  return `${Date.now().toString(36)}${(seq++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** Fib level prices: price(r) = b.p − (b.p − a.p) × r. */
export function fibPrices(d: FibRetracement): Array<{ ratio: number; price: number }> {
  return d.ratios.map((r) => ({ ratio: r, price: d.b.p - (d.b.p - d.a.p) * r }));
}

/** Price of a (possibly extended) trend line at time t: linear interpolation a → b. */
export function trendPriceAt(d: TrendLine, t: number): number {
  if (d.b.t === d.a.t) return d.a.p;
  return d.a.p + ((d.b.p - d.a.p) * (t - d.a.t)) / (d.b.t - d.a.t);
}

export interface Tolerance {
  t: number;
  p: number;
}

/** Normalised distance from q to segment ab after scaling time by tol.t and price by tol.p (≤ 1 = hit). Unbounded ends extend the segment. */
function segDist(q: TP, a: TP, b: TP, tol: Tolerance, extL = false, extR = false): number {
  const ax = a.t / tol.t, ay = a.p / tol.p, bx = b.t / tol.t, by = b.p / tol.p;
  const qx = q.t / tol.t, qy = q.p / tol.p;
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let u = len2 > 0 ? ((qx - ax) * dx + (qy - ay) * dy) / len2 : 0;
  // Extension direction follows time: "right" is the later end.
  const aIsLeft = a.t <= b.t;
  const lo = (aIsLeft ? extL : extR) ? -Infinity : 0;
  const hi = (aIsLeft ? extR : extL) ? Infinity : 1;
  u = Math.max(lo, Math.min(hi, u));
  return Math.hypot(qx - (ax + u * dx), qy - (ay + u * dy));
}

/**
 * Hit-test one drawing at q. Lines/segments: normalised perpendicular distance ≤ 1. Horizontal/fib levels: |Δp| ≤ tol.p
 * (fib levels only within the a–b time span). Rectangle: inside or on the border. AVWAP anchor: |Δt| ≤ tol.t (vertical
 * anchor marker). Text: within one tolerance box of its anchor. Hidden drawings never hit.
 */
export function hitTest(d: Drawing, q: TP, tol: Tolerance): boolean {
  if (d.hidden) return false;
  switch (d.kind) {
    case 'trendline':
      return segDist(q, d.a, d.b, tol, d.extendLeft, d.extendRight) <= 1;
    case 'hline':
      return Math.abs(q.p - d.p) <= tol.p;
    case 'rect': {
      const t0 = Math.min(d.a.t, d.b.t) - tol.t, t1 = Math.max(d.a.t, d.b.t) + tol.t;
      const p0 = Math.min(d.a.p, d.b.p) - tol.p, p1 = Math.max(d.a.p, d.b.p) + tol.p;
      return q.t >= t0 && q.t <= t1 && q.p >= p0 && q.p <= p1;
    }
    case 'fib': {
      if (q.t < Math.min(d.a.t, d.b.t) - tol.t || q.t > Math.max(d.a.t, d.b.t) + tol.t) return false;
      return fibPrices(d).some((l) => Math.abs(q.p - l.price) <= tol.p);
    }
    case 'avwap':
      return Math.abs(q.t - d.anchor.t) <= tol.t;
    case 'text':
      return Math.abs(q.t - d.at.t) <= tol.t && Math.abs(q.p - d.at.p) <= tol.p;
  }
}

/** Top-most hit (last drawn wins) among `list`, or undefined. */
export function hitTestAll(list: Drawing[], q: TP, tol: Tolerance): Drawing | undefined {
  for (let i = list.length - 1; i >= 0; i--) if (hitTest(list[i], q, tol)) return list[i];
  return undefined;
}

/** Which control point (if any) of a drawing is under q — for drag handles. Points: a/b, anchor, at; hline has none. */
export function hitHandle(d: Drawing, q: TP, tol: Tolerance): 'a' | 'b' | 'anchor' | 'at' | undefined {
  const near = (x: TP) => Math.abs(q.t - x.t) <= tol.t && Math.abs(q.p - x.p) <= tol.p;
  switch (d.kind) {
    case 'trendline':
    case 'rect':
    case 'fib':
      return near(d.a) ? 'a' : near(d.b) ? 'b' : undefined;
    case 'avwap':
      return near(d.anchor) ? 'anchor' : undefined;
    case 'text':
      return near(d.at) ? 'at' : undefined;
    default:
      return undefined;
  }
}

/** Returns a copy shifted by (dt, dp); hline only moves in price. */
export function moveDrawing<D extends Drawing>(d: D, dt: number, dp: number): D {
  const m = (x: TP): TP => ({ t: x.t + dt, p: x.p + dp });
  switch (d.kind) {
    case 'hline':
      return { ...d, p: d.p + dp };
    case 'avwap':
      return { ...d, anchor: m(d.anchor) };
    case 'text':
      return { ...d, at: m(d.at) };
    default:
      return { ...d, a: m((d as TrendLine).a), b: m((d as TrendLine).b) };
  }
}

// ── Serialisation ────────────────────────────────────────────────────────────

export const DRAWINGS_VERSION = 1;

export interface DrawingsFile {
  version: number;
  symbol: string;
  savedAt: number;
  drawings: Drawing[];
}

const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const isTP = (x: unknown): x is TP => !!x && typeof x === 'object' && isNum((x as TP).t) && isNum((x as TP).p);

/** Structural validation of one untrusted object; returns undefined when it is not a valid drawing. */
export function validateDrawing(x: unknown): Drawing | undefined {
  if (!x || typeof x !== 'object') return undefined;
  const d = x as Record<string, unknown>;
  if (typeof d.id !== 'string') return undefined;
  switch (d.kind) {
    case 'trendline':
    case 'rect':
      return isTP(d.a) && isTP(d.b) ? (d as unknown as Drawing) : undefined;
    case 'fib':
      return isTP(d.a) && isTP(d.b) && Array.isArray(d.ratios) && d.ratios.every(isNum) ? (d as unknown as Drawing) : undefined;
    case 'hline':
      return isNum(d.p) ? (d as unknown as Drawing) : undefined;
    case 'avwap':
      return isTP(d.anchor) ? (d as unknown as Drawing) : undefined;
    case 'text':
      return isTP(d.at) && typeof d.text === 'string' ? (d as unknown as Drawing) : undefined;
    default:
      return undefined;
  }
}

/** JSON for one symbol's drawings: {version, symbol, savedAt, drawings}. */
export function serializeDrawings(symbol: string, drawings: Drawing[], now = Date.now()): string {
  const file: DrawingsFile = { version: DRAWINGS_VERSION, symbol, savedAt: now, drawings };
  return JSON.stringify(file);
}

/** Parses a drawings file; invalid entries are dropped, malformed JSON or a newer version throws. */
export function parseDrawings(json: string): DrawingsFile {
  const raw = JSON.parse(json) as Partial<DrawingsFile>;
  if (!raw || typeof raw !== 'object' || typeof raw.symbol !== 'string' || !Array.isArray(raw.drawings)) throw new Error('not a drawings file');
  if ((raw.version ?? 0) > DRAWINGS_VERSION) throw new Error(`drawings file version ${raw.version} is newer than supported`);
  const drawings = raw.drawings.map(validateDrawing).filter((d): d is Drawing => !!d);
  return { version: DRAWINGS_VERSION, symbol: raw.symbol, savedAt: isNum(raw.savedAt) ? raw.savedAt : 0, drawings };
}

/** Minimal key-value store (window.localStorage satisfies it; tests use a Map). */
export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

/** Storage key per symbol: "trademax.drawings.<SYMBOL>". */
export const drawingsKey = (symbol: string) => `trademax.drawings.${symbol.toUpperCase()}`;

/** Saves a symbol's drawings into the store (empty list removes the key when possible). */
export function saveDrawings(store: KeyValueStore, symbol: string, drawings: Drawing[]): void {
  if (!drawings.length && store.removeItem) store.removeItem(drawingsKey(symbol));
  else store.setItem(drawingsKey(symbol), serializeDrawings(symbol, drawings));
}

/** Loads a symbol's drawings; missing or corrupt data yields []. */
export function loadDrawings(store: KeyValueStore, symbol: string): Drawing[] {
  const s = store.getItem(drawingsKey(symbol));
  if (!s) return [];
  try {
    return parseDrawings(s).drawings;
  } catch {
    return [];
  }
}
