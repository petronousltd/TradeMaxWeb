/**
 * Chart-type transforms and price-scale mapping (pure, DOM-free).
 *
 * Time-based types (candles … Heikin-Ashi) keep one output bar per source bar, so bar indexes stay aligned
 * with the footprint series and every index-based overlay (VWAP, CVD, divergences) keeps working.
 * Price-based types (Renko, range, line break, Kagi, point & figure) build their own synthetic series from a
 * price path; every synthetic bar carries the real timestamp of the print that opened it.
 */

export interface OhlcBar {
  /** Open time, ms. */
  start: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/** A displayed bar. Extra fields are set only by the types that need them. */
export interface SeriesBar extends OhlcBar {
  /** Kagi: thick (yang) at the end of the segment. */
  yang?: boolean;
  /** Kagi: price where the line changed thickness inside this segment. */
  switchAt?: number;
  /** Point & figure: box size of the column. */
  box?: number;
}

export type ChartType =
  | 'candles'
  | 'hollow'
  | 'bars'
  | 'line'
  | 'lineMarkers'
  | 'step'
  | 'area'
  | 'baseline'
  | 'columns'
  | 'highLow'
  | 'heikinAshi'
  | 'renko'
  | 'range'
  | 'lineBreak'
  | 'kagi'
  | 'pnf';

export const CHART_TYPES: Array<[ChartType, string]> = [
  ['candles', 'Candles'],
  ['hollow', 'Hollow candles'],
  ['bars', 'Bars (OHLC)'],
  ['line', 'Line'],
  ['lineMarkers', 'Line with markers'],
  ['step', 'Step line'],
  ['area', 'Area'],
  ['baseline', 'Baseline'],
  ['columns', 'Columns'],
  ['highLow', 'High-low'],
  ['heikinAshi', 'Heikin-Ashi'],
  ['renko', 'Renko'],
  ['range', 'Range bars'],
  ['lineBreak', 'Line break'],
  ['kagi', 'Kagi'],
  ['pnf', 'Point & figure'],
];

const PRICE_BASED_SET = new Set<ChartType>(['renko', 'range', 'lineBreak', 'kagi', 'pnf']);
export function isPriceBased(t: ChartType): boolean {
  return PRICE_BASED_SET.has(t);
}

export interface ChartTypeParams {
  /** Renko box: fixed price or ATR(atrLength) of the source bars. */
  renkoMode: 'fixed' | 'atr';
  renkoBox: number;
  atrLength: number;
  /** Range-bar size, price units. */
  rangeSize: number;
  /** Line break: number of lines a reversal must exceed. */
  lineBreakLines: number;
  /** Kagi reversal, percent. */
  kagiReversalPct: number;
  /** Point & figure box size (price) and reversal (boxes). */
  pnfBox: number;
  pnfReversal: number;
  /** Baseline chart: base price; undefined → close of the first visible bar. */
  baseline?: number;
}

export const DEFAULT_TYPE_PARAMS: ChartTypeParams = {
  renkoMode: 'atr',
  renkoBox: 0,
  atrLength: 14,
  /** 0 = auto (ATR). */
  rangeSize: 0,
  lineBreakLines: 3,
  kagiReversalPct: 0.25,
  /** 0 = auto (ATR / 2). */
  pnfBox: 0,
  pnfReversal: 3,
};

// ── Time-based ────────────────────────────────────────────────────────────

/** Heikin-Ashi: HAc=(O+H+L+C)/4, HAo=(prev HAo+prev HAc)/2 (first: (O+C)/2), HAh=max(H,HAo,HAc), HAl=min(L,HAo,HAc). */
export function heikinAshi(bars: readonly OhlcBar[]): SeriesBar[] {
  const out: SeriesBar[] = [];
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const close = (b.open + b.high + b.low + b.close) / 4;
    const open = i === 0 ? (b.open + b.close) / 2 : (out[i - 1].open + out[i - 1].close) / 2;
    out.push({ start: b.start, open, close, high: Math.max(b.high, open, close), low: Math.min(b.low, open, close), volume: b.volume });
  }
  return out;
}

/** Average true range (Wilder smoothing) at every bar; NaN until `n` bars exist. */
export function atr(bars: readonly OhlcBar[], n = 14): number[] {
  const out: number[] = [];
  let a = NaN;
  let sum = 0;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const tr = i === 0 ? b.high - b.low : Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close));
    if (i < n) {
      sum += tr;
      if (i === n - 1) a = sum / n;
    } else a = (a * (n - 1) + tr) / n;
    out.push(i >= n - 1 ? a : NaN);
  }
  return out;
}

// ── Price path ────────────────────────────────────────────────────────────

export interface PricePoint {
  ts: number;
  price: number;
  /** Volume attributed to this point. */
  volume: number;
}

/**
 * Approximate intrabar path of each bar: O → L → H → C for up bars, O → H → L → C for down bars,
 * timestamps spread across the bar. Volume is attributed to the close point.
 */
export function barsToPath(bars: readonly OhlcBar[], timeframeMs: number): PricePoint[] {
  const out: PricePoint[] = [];
  for (const b of bars) {
    const up = b.close >= b.open;
    const q = timeframeMs / 4;
    out.push({ ts: b.start, price: b.open, volume: 0 });
    out.push({ ts: b.start + q, price: up ? b.low : b.high, volume: 0 });
    out.push({ ts: b.start + 2 * q, price: up ? b.high : b.low, volume: 0 });
    out.push({ ts: b.start + 3 * q, price: b.close, volume: b.volume });
  }
  return out;
}

// ── Price-based ───────────────────────────────────────────────────────────

/**
 * Classic Renko: a new brick in the trend direction needs one box beyond the last brick, a reversal needs one
 * box beyond the far side of the last brick (two boxes from its extreme).
 */
/** Hard cap on generated bricks / range bars: a too-small box can never freeze the renderer. */
const MAX_PRICE_BARS = 200_000;
/** A box size as a finite number of at least one millionth of the price (strings / tiny values from settings). */
function safeBox(points: readonly PricePoint[], box: number): number {
  const b = Number(box);
  if (!(b > 0) || !Number.isFinite(b)) return NaN;
  return Math.max(b, Math.abs(points[0]?.price ?? 0) * 1e-6);
}

export function renko(points: readonly PricePoint[], boxIn: number): SeriesBar[] {
  const out: SeriesBar[] = [];
  const box = safeBox(points, boxIn);
  if (!points.length || !(box > 0)) return out;
  let hi = points[0].price;
  let lo = hi;
  let vol = 0;
  for (const p of points) {
    vol += p.volume;
    while (p.price >= hi + box - 1e-12 && out.length < MAX_PRICE_BARS) {
      out.push({ start: p.ts, open: hi, close: hi + box, high: hi + box, low: hi, volume: vol });
      vol = 0;
      lo = hi;
      hi += box;
    }
    while (p.price <= lo - box + 1e-12 && out.length < MAX_PRICE_BARS) {
      out.push({ start: p.ts, open: lo, close: lo - box, high: lo, low: lo - box, volume: vol });
      vol = 0;
      hi = lo;
      lo -= box;
    }
  }
  return out;
}

/** Range bars: every bar spans exactly `range` (the last one may be forming). Gaps produce several bars. */
export function rangeBars(points: readonly PricePoint[], rangeIn: number): SeriesBar[] {
  const out: SeriesBar[] = [];
  const range = safeBox(points, rangeIn);
  if (!points.length || !(range > 0)) return out;
  let cur: SeriesBar = { start: points[0].ts, open: points[0].price, high: points[0].price, low: points[0].price, close: points[0].price, volume: 0 };
  for (const p of points) {
    for (;;) {
      if (out.length >= MAX_PRICE_BARS) break;
      if (p.price > cur.low + range + 1e-12) {
        const top = cur.low + range;
        cur.high = cur.close = top;
        out.push(cur);
        cur = { start: p.ts, open: top, high: top, low: top, close: top, volume: 0 };
      } else if (p.price < cur.high - range - 1e-12) {
        const bot = cur.high - range;
        cur.low = cur.close = bot;
        out.push(cur);
        cur = { start: p.ts, open: bot, high: bot, low: bot, close: bot, volume: 0 };
      } else break;
    }
    cur.high = Math.max(cur.high, p.price);
    cur.low = Math.min(cur.low, p.price);
    cur.close = p.price;
    cur.volume += p.volume;
  }
  out.push(cur);
  return out;
}

/**
 * N-line break on closes: a new line in the trend direction when the close exceeds the last line's close;
 * a reversal line when the close breaks the extreme of the last N lines (drawn from the last line's open).
 */
export function lineBreak(bars: readonly OhlcBar[], n = 3): SeriesBar[] {
  const out: SeriesBar[] = [];
  if (!bars.length) return out;
  const ref = bars[0].open;
  let vol = 0;
  const push = (start: number, open: number, close: number) => {
    out.push({ start, open, close, high: Math.max(open, close), low: Math.min(open, close), volume: vol });
    vol = 0;
  };
  for (const b of bars) {
    vol += b.volume;
    const c = b.close;
    const last = out[out.length - 1];
    if (!last) {
      if (c !== ref) push(b.start, ref, c);
      continue;
    }
    const up = last.close > last.open;
    const recent = out.slice(-n);
    if (up) {
      if (c > last.close) push(b.start, last.close, c);
      else if (c < Math.min(...recent.map((l) => l.low))) push(b.start, last.open, c);
    } else {
      if (c < last.close) push(b.start, last.close, c);
      else if (c > Math.max(...recent.map((l) => l.high))) push(b.start, last.open, c);
    }
  }
  return out;
}

/**
 * Kagi with a percentage reversal. Each segment runs from the previous segment's end to the new extreme.
 * Yang (thick) starts when price exceeds the previous shoulder (prior up-segment top), yin (thin) when it
 * breaks the previous waist (prior down-segment bottom).
 */
export function kagi(points: readonly PricePoint[], reversalPct: number): SeriesBar[] {
  const out: SeriesBar[] = [];
  if (!points.length || !(reversalPct > 0)) return out;
  const r = reversalPct / 100;
  const p0 = points[0];
  let dir = 0;
  let cur: SeriesBar | undefined;
  let vol = 0;
  for (const p of points) {
    vol += p.volume;
    if (!cur) {
      if (Math.abs(p.price - p0.price) >= p0.price * r) {
        dir = p.price > p0.price ? 1 : -1;
        cur = { start: p0.ts, open: p0.price, close: p.price, high: Math.max(p0.price, p.price), low: Math.min(p0.price, p.price), volume: vol };
        vol = 0;
      }
      continue;
    }
    if (dir > 0) {
      if (p.price > cur.close) cur.close = cur.high = p.price;
      else if (p.price <= cur.close * (1 - r)) {
        out.push(cur);
        cur = { start: p.ts, open: cur.close, close: p.price, high: cur.close, low: p.price, volume: 0 };
        dir = -1;
      }
    } else {
      if (p.price < cur.close) cur.close = cur.low = p.price;
      else if (p.price >= cur.close * (1 + r)) {
        out.push(cur);
        cur = { start: p.ts, open: cur.close, close: p.price, high: p.price, low: cur.close, volume: 0 };
        dir = 1;
      }
    }
    cur.volume += vol;
    vol = 0;
  }
  if (cur) out.push(cur);
  // Thickness pass.
  let yang = out.length ? out[0].close > out[0].open : true;
  // The first segment's start is the first waist (up start) or shoulder (down start).
  let shoulder = out.length && !yang ? out[0].open : -Infinity;
  let waist = out.length && yang ? out[0].open : Infinity;
  for (const s of out) {
    const up = s.close > s.open;
    s.switchAt = undefined;
    if (up && !yang && s.close > shoulder) {
      yang = true;
      s.switchAt = shoulder;
    } else if (!up && yang && s.close < waist) {
      yang = false;
      s.switchAt = waist;
    }
    s.yang = yang;
    if (up) shoulder = s.close;
    else waist = s.close;
  }
  return out;
}

/**
 * Point & figure (high/low path method). Boxes are integer multiples of `box`; an X column extends while price
 * reaches the next box up and reverses when price falls `reversal` boxes below its top (O column starts one
 * box below); symmetric for O columns. Columns are bars: X → open=low, close=high; O → open=high, close=low.
 */
export function pointFigure(points: readonly PricePoint[], box: number, reversal = 3): SeriesBar[] {
  const out: SeriesBar[] = [];
  if (!points.length || !(box > 0)) return out;
  const eps = 1e-9;
  const up = (p: number) => Math.floor(p / box + eps);
  const dn = (p: number) => Math.ceil(p / box - eps);
  const anchor = up(points[0].price);
  let dir = 0;
  let lo = anchor;
  let hi = anchor;
  let start = points[0].ts;
  let vol = 0;
  const flush = () => {
    const x = dir > 0;
    out.push({ start, open: (x ? lo : hi) * box, close: (x ? hi : lo) * box, high: hi * box, low: lo * box, volume: vol, box });
    vol = 0;
  };
  for (const p of points) {
    vol += p.volume;
    if (dir === 0) {
      if (up(p.price) >= anchor + 1) {
        dir = 1;
        hi = up(p.price);
        start = p.ts;
      } else if (dn(p.price) <= anchor - 1) {
        dir = -1;
        lo = dn(p.price);
        start = p.ts;
      }
    } else if (dir > 0) {
      if (up(p.price) > hi) hi = up(p.price);
      else if (dn(p.price) <= hi - reversal) {
        flush();
        dir = -1;
        hi = hi - 1;
        lo = dn(p.price);
        start = p.ts;
      }
    } else {
      if (dn(p.price) < lo) lo = dn(p.price);
      else if (up(p.price) >= lo + reversal) {
        flush();
        dir = 1;
        lo = lo + 1;
        hi = up(p.price);
        start = p.ts;
      }
    }
  }
  if (dir !== 0) flush();
  return out;
}

/** Rounds a raw box size to 2 significant digits (ATR boxes stay readable). */
export function roundBox(x: number): number {
  if (!(x > 0)) return 0;
  const p = Math.pow(10, Math.floor(Math.log10(x)) - 1);
  return Math.round(x / p) * p;
}

/** ATR(n) of the last bar rounded to 2 significant digits (shorter history → fewer bars; no ATR → bar range). */
export function autoBox(bars: readonly OhlcBar[], n = 14): number {
  if (!bars.length) return 1;
  const a = atr(bars, Math.max(1, Math.min(n, bars.length)));
  const v = a[a.length - 1];
  const lb = bars[bars.length - 1];
  return roundBox(Number.isFinite(v) && v > 0 ? v : lb.high - lb.low || Math.abs(lb.close) * 0.001 || 1);
}

/** Builds the displayed series for a chart type. `timeframeMs` spreads the intrabar path for price-based types. */
export function buildSeries(type: ChartType, bars: readonly OhlcBar[], timeframeMs: number, p: ChartTypeParams = DEFAULT_TYPE_PARAMS): SeriesBar[] {
  switch (type) {
    case 'heikinAshi':
      return heikinAshi(bars);
    case 'renko':
      return renko(barsToPath(bars, timeframeMs), p.renkoMode === 'atr' || !(p.renkoBox > 0) ? autoBox(bars, p.atrLength) : p.renkoBox);
    case 'range':
      return rangeBars(barsToPath(bars, timeframeMs), p.rangeSize > 0 ? p.rangeSize : autoBox(bars, p.atrLength));
    case 'lineBreak':
      return lineBreak(bars, Math.max(1, Math.round(p.lineBreakLines)));
    case 'kagi':
      return kagi(barsToPath(bars, timeframeMs), p.kagiReversalPct);
    case 'pnf':
      return pointFigure(barsToPath(bars, timeframeMs), p.pnfBox > 0 ? p.pnfBox : autoBox(bars, p.atrLength) / 2, Math.max(1, Math.round(p.pnfReversal)));
    default:
      return bars as SeriesBar[];
  }
}

// ── Price scale ───────────────────────────────────────────────────────────

export type ScaleMode = 'auto' | 'log' | 'percent' | 'indexed';

export interface PriceScaleOptions {
  mode: ScaleMode;
  /** Visible price bounds (pMin < pMax). */
  pMin: number;
  pMax: number;
  /** Pixel rows of the pane. */
  top: number;
  bottom: number;
  invert?: boolean;
  /** Reference price for percent / indexed modes (first visible bar's close). */
  base?: number;
}

export interface PriceScale {
  readonly mode: ScaleMode;
  toY(p: number): number;
  fromY(y: number): number;
  /** Value shown on the axis for a price in this mode (price, %, or index). */
  display(p: number): number;
  /** Inverse of display. */
  fromDisplay(v: number): number;
  label(p: number): string;
  /** Prices of axis ticks inside [pMin, pMax]. */
  ticks(target?: number): number[];
}

/** Linear price for auto/percent/indexed (percent & indexed are affine relabelings), ln(price) for log. */
export function priceScale(o: PriceScaleOptions): PriceScale {
  const log = o.mode === 'log' && o.pMin > 0 && o.pMax > 0;
  const f = log ? Math.log : (p: number) => p;
  const fi = log ? Math.exp : (s: number) => s;
  const s0 = f(o.pMin);
  const s1 = f(o.pMax);
  const h = o.bottom - o.top;
  const k = h / (s1 - s0 || 1);
  const base = o.base && o.base !== 0 ? o.base : (o.pMin + o.pMax) / 2;
  const toY = (p: number) => (o.invert ? o.top + (f(p) - s0) * k : o.bottom - (f(p) - s0) * k);
  const fromY = (y: number) => fi(o.invert ? s0 + (y - o.top) / k : s0 + (o.bottom - y) / k);
  const display = (p: number) => (o.mode === 'percent' ? (p / base - 1) * 100 : o.mode === 'indexed' ? (100 * p) / base : p);
  const fromDisplay = (v: number) => (o.mode === 'percent' ? base * (1 + v / 100) : o.mode === 'indexed' ? (base * v) / 100 : v);
  // Enough decimals for the axis step (forex 1.0850–1.0870 → 4–5 decimals); 2 for anything coarser.
  const step = niceNumber(Math.abs(display(o.pMax) - display(o.pMin)) / 8);
  const dp = o.mode === 'percent' || !(step > 0) ? 2 : Math.min(8, Math.max(2, Math.ceil(-Math.log10(step) - 1e-9)));
  const label = (p: number) => {
    const v = display(p);
    if (o.mode === 'percent') return `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;
    return v.toFixed(dp);
  };
  const ticks = (target = 8) => {
    const out: number[] = [];
    if (log) {
      // Evenly spaced in log space, each rounded to a nice granularity.
      const g = niceNumber((o.pMax - o.pMin) / (target * 4));
      let prev = NaN;
      for (let i = 0; i <= target; i++) {
        const p = Math.round(fi(s0 + ((s1 - s0) * i) / target) / g) * g;
        if (p !== prev && p >= o.pMin && p <= o.pMax) out.push(p);
        prev = p;
      }
      return out;
    }
    const d0 = Math.min(display(o.pMin), display(o.pMax));
    const d1 = Math.max(display(o.pMin), display(o.pMax));
    const step = niceNumber((d1 - d0) / target);
    if (!(step > 0)) return out;
    for (let v = Math.ceil(d0 / step) * step; v <= d1 + step * 1e-9 && out.length < 200; v += step) out.push(fromDisplay(v));
    return out;
  };
  return { mode: o.mode, toY, fromY, display, fromDisplay, label, ticks };
}

function niceNumber(raw: number): number {
  if (!(raw > 0) || !Number.isFinite(raw)) return 0;
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  const n = raw / p;
  return (n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10) * p;
}
