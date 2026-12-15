/**
 * Coin → Chart: pure helpers behind the Coin chart window (src/ui/coinChartMount.ts). No DOM, no I/O.
 *  - Timeframes 1m / 5m / 15m / 1h / 4h / 1d → GeckoTerminal OHLCV (minute | hour | day + aggregate).
 *  - Candle merge (poll refresh) and live candle update from swaps.
 *  - Indicator series: EMA 20 / 50, VWAP (anchored at each UTC day on intraday charts), Wilder RSI 14.
 *  - Markers: live swap bubbles (sized by USD) and labelled horizontal levels — your paper / real average entry
 *    and the exit plan (stop, take-profit ladder) from src/coin/pumpModel.ts.
 *  - Layout: nice price ticks, time ticks spaced by label width, a tiny-price formatter, label de-overlap and
 *    a greedy "place text only where it does not collide" pass used by the renderer so no two labels overlap.
 */
import type { RoundTrip } from './coinJournal';
import type { Candle } from './parsers';
import type { ExitPlan } from './pumpModel';
import { ema } from './scoring';

// ── Timeframes ─────────────────────────────────────────────────────────────────

export type TfId = '1m' | '5m' | '15m' | '1h' | '4h' | '1d';
export interface TfSpec {
  id: TfId;
  /** GeckoTerminal OHLCV timeframe. */
  gt: 'minute' | 'hour' | 'day';
  aggregate: number;
  ms: number;
}
const MIN = 60_000;
export const TIMEFRAMES: readonly TfSpec[] = [
  { id: '1m', gt: 'minute', aggregate: 1, ms: MIN },
  { id: '5m', gt: 'minute', aggregate: 5, ms: 5 * MIN },
  { id: '15m', gt: 'minute', aggregate: 15, ms: 15 * MIN },
  { id: '1h', gt: 'hour', aggregate: 1, ms: 60 * MIN },
  { id: '4h', gt: 'hour', aggregate: 4, ms: 240 * MIN },
  { id: '1d', gt: 'day', aggregate: 1, ms: 1440 * MIN },
];
export const tfSpec = (id: string): TfSpec => TIMEFRAMES.find((t) => t.id === id) ?? TIMEFRAMES[1];
export const bucketStart = (ts: number, ms: number) => Math.floor(ts / ms) * ms;

// ── Candles ──────────────────────────────────────────────────────────────────

/** Merge a fresh OHLCV page into the series: same open time → the fresh candle wins; sorted, capped (newest kept). */
export function mergeCandles(old: readonly Candle[], fresh: readonly Candle[], cap = 1000): Candle[] {
  const by = new Map<number, Candle>();
  for (const c of old) by.set(c.t, c);
  for (const c of fresh) {
    const prev = by.get(c.t);
    // A live-built candle may have seen a higher high / lower low than the (lagging) OHLCV row: keep the extremes.
    by.set(c.t, prev ? { ...c, h: Math.max(c.h, prev.h), l: Math.min(c.l, prev.l) } : c);
  }
  const out = [...by.values()].sort((a, b) => a.t - b.t);
  return out.length > cap ? out.slice(-cap) : out;
}

export interface SwapLike {
  ts: number;
  priceUsd: number;
  usd: number;
  kind: 'buy' | 'sell';
}

/**
 * Applies a live swap to the series: updates the forming candle or opens the next one (gaps are not filled).
 * Swaps older than the last candle are ignored (the OHLCV poll already holds them). Volume is in USD like GeckoTerminal's.
 */
export function applySwap(candles: readonly Candle[], s: SwapLike, ms: number): Candle[] {
  if (!(s.priceUsd > 0) || !(s.ts > 0)) return candles as Candle[];
  const t = bucketStart(s.ts, ms);
  const last = candles[candles.length - 1];
  if (last && t < last.t) return candles as Candle[];
  const out = candles.slice();
  if (last && t === last.t) out[out.length - 1] = { ...last, h: Math.max(last.h, s.priceUsd), l: Math.min(last.l, s.priceUsd), c: s.priceUsd, v: last.v + Math.max(0, s.usd) };
  else out.push({ t, o: last ? last.c : s.priceUsd, h: Math.max(s.priceUsd, last ? last.c : 0), l: Math.min(s.priceUsd, last ? last.c : s.priceUsd), c: s.priceUsd, v: Math.max(0, s.usd) });
  return out;
}

// ── Indicators ───────────────────────────────────────────────────────────────

/** EMA per bar; NaN until `n` bars exist (no half-warmed values on screen). */
export function emaSeries(closes: readonly number[], n: number): number[] {
  const e = ema(closes, n);
  return e.map((v, i) => (i < n - 1 ? NaN : v));
}

/** VWAP per bar (typical price × volume), re-anchored whenever `anchorMs` buckets change (0 = never). */
export function vwapSeries(candles: readonly Candle[], anchorMs = 86_400_000): number[] {
  const out: number[] = [];
  let pv = 0;
  let vol = 0;
  let anchor = NaN;
  for (const c of candles) {
    const a = anchorMs > 0 ? Math.floor(c.t / anchorMs) : 0;
    if (a !== anchor) {
      anchor = a;
      pv = 0;
      vol = 0;
    }
    const typ = (c.h + c.l + c.c) / 3;
    pv += typ * c.v;
    vol += c.v;
    out.push(vol > 0 ? pv / vol : typ);
  }
  return out;
}

/** Wilder RSI per bar; NaN for the first `n` bars. */
export function rsiSeries(closes: readonly number[], n = 14): number[] {
  const out = closes.map(() => NaN);
  if (closes.length <= n) return out;
  let g = 0;
  let l = 0;
  for (let i = 1; i <= n; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) g += d;
    else l -= d;
  }
  g /= n;
  l /= n;
  const val = () => (l === 0 ? (g === 0 ? 50 : 100) : 100 - 100 / (1 + g / l));
  out[n] = val();
  for (let i = n + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    g = (g * (n - 1) + Math.max(0, d)) / n;
    l = (l * (n - 1) + Math.max(0, -d)) / n;
    out[i] = val();
  }
  return out;
}

// ── Markers ──────────────────────────────────────────────────────────────────

export interface Bubble {
  /** Candle open time the swap falls in. */
  t: number;
  ts: number;
  price: number;
  usd: number;
  side: 'buy' | 'sell';
  r: number;
}

/** Bubble radius (px) from the swap's USD value: log-scaled, 2.5 … 14. */
export const bubbleRadius = (usd: number) => Math.max(2.5, Math.min(14, 2.5 + 2.6 * Math.log10(1 + Math.max(0, usd) / 25)));

/** Swaps → bubbles on the candle they fall in (swaps outside the loaded candles are dropped). Optional minimum USD. */
export function swapBubbles(swaps: readonly SwapLike[], candles: readonly Candle[], ms: number, minUsd = 0, max = 400): Bubble[] {
  if (!candles.length) return [];
  const t0 = candles[0].t;
  const t1 = candles[candles.length - 1].t + ms;
  const out: Bubble[] = [];
  for (const s of swaps) {
    if (!(s.priceUsd > 0) || s.ts < t0 || s.ts >= t1 || s.usd < minUsd) continue;
    out.push({ t: bucketStart(s.ts, ms), ts: s.ts, price: s.priceUsd, usd: s.usd, side: s.kind, r: bubbleRadius(s.usd) });
    if (out.length >= max) break;
  }
  return out;
}

export type LevelKind = 'entry' | 'stop' | 'tp' | 'last';
export interface Level {
  price: number;
  label: string;
  kind: LevelKind;
  color: string;
  /** Lower = drawn first when labels compete for room. */
  prio: number;
  dash?: boolean;
}

export const LEVEL_COLORS: Record<LevelKind, string> = { entry: '#42a5f5', stop: '#ef5350', tp: '#26a69a', last: '#ffca28' };

const sameAddr = (chainId: string, a: string, b: string) => (chainId === 'solana' ? a === b : a.toLowerCase() === b.toLowerCase());

export interface PositionInput {
  chainId: string;
  address: string;
  /** Paper wallet position for this token (qty / cost), if any. */
  paper?: { qty: number; cost: number };
  /** Journal round trips (any token; filtered here). */
  trips?: readonly RoundTrip[];
}

export interface PositionLevels {
  levels: Level[];
  /** Entry the exit plan is anchored to (real first, else paper). */
  entry?: number;
  entrySource?: 'real' | 'paper';
}

/** Your average entries for this token: paper wallet position and open journal trips (real; paper only when the wallet has none). */
export function positionLevels(i: PositionInput): PositionLevels {
  const levels: Level[] = [];
  let real: number | undefined;
  let paper: number | undefined;
  if (i.paper && i.paper.qty > 0 && i.paper.cost > 0) paper = i.paper.cost / i.paper.qty;
  for (const t of i.trips ?? []) {
    if (t.status !== 'open' || t.qtyOpen <= 0 || t.chainId !== i.chainId || !sameAddr(i.chainId, t.address, i.address) || !(t.avgEntry > 0)) continue;
    if (t.mode === 'real') {
      real = t.avgEntry;
      levels.push({ price: t.avgEntry, label: 'Real avg entry', kind: 'entry', color: LEVEL_COLORS.entry, prio: 1 });
      if (t.stopPrice && t.stopPrice > 0) levels.push({ price: t.stopPrice, label: 'Real stop (journal)', kind: 'stop', color: LEVEL_COLORS.stop, prio: 2, dash: true });
    } else if (paper === undefined) paper = t.avgEntry;
  }
  if (paper !== undefined) levels.push({ price: paper, label: 'Paper avg entry', kind: 'entry', color: '#7e57c2', prio: 1 });
  const entry = real ?? paper;
  return { levels, entry, entrySource: real !== undefined ? 'real' : paper !== undefined ? 'paper' : undefined };
}

/** Exit plan → stop + take-profit ladder levels (labelled with the multiple and the share sold). */
export function planLevels(plan: Pick<ExitPlan, 'stop' | 'stopPct' | 'targets'>, hypothetical: boolean): Level[] {
  const tag = hypothetical ? 'Plan@now' : 'Plan';
  const out: Level[] = [];
  if (plan.stop > 0) out.push({ price: plan.stop, label: `${tag} stop ${plan.stopPct.toFixed(0)}%`, kind: 'stop', color: LEVEL_COLORS.stop, prio: 3, dash: true });
  plan.targets.forEach((t, k) => {
    if (t.price > 0) out.push({ price: t.price, label: `${tag} TP${k + 1} ${t.mult}× (${t.sellPct}%)`, kind: 'tp', color: LEVEL_COLORS.tp, prio: 4 + k, dash: true });
  });
  return out;
}

// ── View window (zoom / pan) ───────────────────────────────────────────────────

export interface ViewWin {
  /** First visible bar index (may be fractional / negative while panning). */
  from: number;
  /** Bars visible. */
  count: number;
}

/** Visible window: `count` bars ending `offset` bars before the newest (offset ≥ −margin, ≤ n − 10). */
export function viewWindow(n: number, count: number, offset: number, margin = 4): ViewWin & { offset: number; count: number } {
  const c = Math.max(10, Math.min(Math.max(10, n + margin), Math.round(count)));
  const off = Math.max(-margin, Math.min(Math.max(-margin, n - 10), offset));
  return { from: n - off - c, count: c, offset: off };
}

/** Wheel zoom around an anchor bar: returns the new count and offset so the bar under the cursor stays put. */
export function zoomAt(n: number, count: number, offset: number, anchorFrac: number, factor: number): { count: number; offset: number } {
  const next = Math.max(10, Math.min(Math.max(10, n + 4), Math.round(count * factor)));
  const right = n - offset; // index just past the right edge
  const anchor = right - count * (1 - anchorFrac);
  const newRight = anchor + next * (1 - anchorFrac);
  return { count: next, offset: Math.round((n - newRight) * 100) / 100 };
}

// ── Axes / formatting ──────────────────────────────────────────────────────────

/** Price with ~5 significant digits; tiny meme prices as 0.0₅1234 (subscript zero count). */
export function fmtPrice(p: number): string {
  if (!Number.isFinite(p)) return '—';
  const a = Math.abs(p);
  if (a === 0) return '0';
  if (a >= 1000) return p.toLocaleString('en-US', { maximumFractionDigits: a >= 100_000 ? 0 : 2 });
  if (a >= 1) return String(Number(p.toFixed(a >= 100 ? 2 : 4)));
  let zeros = Math.floor(-Math.log10(a));
  if (zeros >= 4) {
    let d = Math.round(a * 10 ** (zeros + 4));
    if (d >= 10_000) {
      zeros -= 1; // 0.0000099996 rounds up to 0.00001000
      d = Math.round(d / 10);
    }
    const digits = String(d).padStart(4, '0').slice(0, 4);
    const sub = String(zeros).split('').map((d) => '₀₁₂₃₄₅₆₇₈₉'[Number(d)]).join('');
    return `${p < 0 ? '-' : ''}0.0${sub}${digits}`;
  }
  return p.toPrecision(4).replace(/0+$/, '').replace(/\.$/, '');
}

export const fmtUsd = (v: number) => (!Number.isFinite(v) ? '—' : v >= 1e9 ? `$${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `$${(v / 1e3).toFixed(1)}K` : `$${v.toFixed(v >= 10 ? 0 : 2)}`);

/** ~`count` round price ticks inside [lo, hi]. */
export function niceTicks(lo: number, hi: number, count = 6): number[] {
  if (!(hi > lo) || !Number.isFinite(lo) || !Number.isFinite(hi)) return [];
  const raw = (hi - lo) / Math.max(1, count);
  const p = 10 ** Math.floor(Math.log10(raw));
  const m = raw / p;
  const step = (m < 1.5 ? 1 : m < 3 ? 2 : m < 7 ? 5 : 10) * p;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(Number(v.toPrecision(12)));
  return out;
}

const TIME_STEPS = [MIN, 5 * MIN, 15 * MIN, 30 * MIN, 60 * MIN, 120 * MIN, 240 * MIN, 720 * MIN, 1440 * MIN, 2 * 1440 * MIN, 7 * 1440 * MIN, 14 * 1440 * MIN, 30 * 1440 * MIN, 90 * 1440 * MIN];

/** Time-axis step (ms) so labels `labelPx` wide (plus a gap) fit at `pxPerMs`. */
export function timeStep(pxPerMs: number, labelPx: number, minMs = MIN): number {
  for (const s of TIME_STEPS) if (s >= minMs && s * pxPerMs >= labelPx + 14) return s;
  return TIME_STEPS[TIME_STEPS.length - 1];
}

const pad2 = (n: number) => String(n).padStart(2, '0');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** Axis label in local time: HH:MM for intraday steps, "14 Dec" for day steps (and day boundaries). */
export function fmtAxisTime(ts: number, stepMs: number): string {
  const d = new Date(ts);
  if (stepMs >= 1440 * MIN || (d.getHours() === 0 && d.getMinutes() === 0)) return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
export function fmtFullTime(ts: number): string {
  const d = new Date(ts);
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * Vertical label de-overlap: each label wants centre `y` and is `h` tall; returns centres (same order) with no two
 * labels closer than h, all inside [top + h/2, bottom − h/2]. Labels that cannot fit get NaN (lowest priority first).
 */
export function spreadLabels(items: ReadonlyArray<{ y: number; prio: number }>, h: number, top: number, bottom: number): number[] {
  const room = Math.max(0, Math.floor((bottom - top) / h));
  const order = items.map((it, i) => ({ ...it, i })).sort((a, b) => a.prio - b.prio || a.i - b.i);
  const keep = order.slice(0, room);
  const ys = new Array<number>(items.length).fill(NaN);
  const byY = [...keep].sort((a, b) => a.y - b.y);
  const pos = byY.map((it) => Math.max(top + h / 2, Math.min(bottom - h / 2, it.y)));
  // Push down from the top, then up from the bottom: a stable, gap-free stack.
  for (let k = 1; k < pos.length; k++) pos[k] = Math.max(pos[k], pos[k - 1] + h);
  for (let k = pos.length - 1; k >= 0; k--) {
    const lim = k === pos.length - 1 ? bottom - h / 2 : pos[k + 1] - h;
    pos[k] = Math.min(pos[k], lim);
  }
  byY.forEach((it, k) => (ys[it.i] = pos[k]));
  return ys;
}

// ── Text placement (no overlap, clip-aware) ─────────────────────────────────────

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
export const boxesOverlap = (a: Box, b: Box, gap = 0) => a.x < b.x + b.w + gap && b.x < a.x + a.w + gap && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap;
export const boxInside = (a: Box, c: Box) => a.x >= c.x - 0.01 && a.y >= c.y - 0.01 && a.x + a.w <= c.x + c.w + 0.01 && a.y + a.h <= c.y + c.h + 0.01;

/**
 * Greedy label placement: candidates in priority order (lower first); a box is accepted only when it lies fully
 * inside its clip rectangle and overlaps no accepted box. Returns the accepted indices (input order).
 */
export function placeLabels(cands: ReadonlyArray<{ box: Box; clip: Box; prio: number }>, gap = 1): number[] {
  const order = cands.map((c, i) => ({ c, i })).sort((a, b) => a.c.prio - b.c.prio || a.i - b.i);
  const taken: Box[] = [];
  const ok: number[] = [];
  for (const { c, i } of order) {
    if (!boxInside(c.box, c.clip)) continue;
    if (taken.some((t) => boxesOverlap(t, c.box, gap))) continue;
    taken.push(c.box);
    ok.push(i);
  }
  return ok.sort((a, b) => a - b);
}

/** All pairs of boxes that overlap (the live geometry check). */
export function overlaps(boxes: readonly Box[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) if (boxesOverlap(boxes[i], boxes[j])) out.push([i, j]);
  return out;
}

// ── Key-level bands (src/coin/keyLevels.ts) ────────────────────────────────────────

/**
 * Fill colour for a key-level band: buyer-demand zones green and primary, supply zones red and dimmer; opacity scales
 * with strength (0…100).
 */
export function zoneFill(kind: 'demand' | 'supply', strength: number): string {
  const s = Math.max(0, Math.min(100, strength)) / 100;
  return kind === 'demand' ? `rgba(38,166,154,${(0.07 + 0.23 * s).toFixed(3)})` : `rgba(239,83,80,${(0.04 + 0.12 * s).toFixed(3)})`;
}
