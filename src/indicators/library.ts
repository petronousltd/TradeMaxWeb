/**
 * TradingView-style indicator library: pure functions over OHLCV arrays + metadata for the UI.
 *
 * Conventions (mirroring Pine Script built-ins so values match TradingView's standard indicators):
 *  - Every series is a plain number[] the same length as the input; "na" is NaN.
 *  - Every value at index i depends only on bars[0..i] (no look-ahead). Display offsets (Ichimoku
 *    displacement) are metadata applied when drawing, never by shifting data. ZigZag and the
 *    Linear Regression channel segment are flagged `repaints` (they redraw past points by design).
 *  - ta.ema / ta.rma seed with the SMA of the first `length` valid values (first value at index length-1).
 *  - RSI, ATR, ADX/DMI use Wilder's smoothing (RMA, alpha = 1/length).
 *  - ta.stdev is the population standard deviation (divisor N), as in Pine.
 */
import { drsiParamsFromInputs, runDoubleRsi } from './doubleRsi';
import { HAR_LAG_PRESETS, harVol } from './harVol';

export interface Ohlcv {
  time: number[];
  open: number[];
  high: number[];
  low: number[];
  close: number[];
  volume: number[];
  /** Order-flow delta (ask − bid volume) per bar; zeros when unknown. */
  delta: number[];
}

export type InputValue = number | string | boolean;
export type Inputs = Record<string, InputValue>;
export type SeriesOut = Record<string, number[]>;

export type Category = 'Trend' | 'Momentum' | 'Volatility' | 'Volume' | 'Order flow' | 'ICT / SMC' | 'TradeSaber' | 'Pro platforms' | 'Community' | 'Custom';
export const CATEGORIES: Category[] = ['Trend', 'Momentum', 'Volatility', 'Volume', 'Order flow', 'ICT / SMC', 'TradeSaber', 'Pro platforms', 'Community', 'Custom'];

export interface InputDef {
  id: string;
  label: string;
  type: 'int' | 'float' | 'select' | 'bool' | 'source';
  default: InputValue;
  min?: number;
  max?: number;
  step?: number;
  options?: string[];
}

export type OutputKind = 'line' | 'step' | 'histogram' | 'dots' | 'columns';
/** Histogram colouring: by sign, by rising/falling, MACD 4-colour, or by bar direction (close ≥ open). */
export type ColorMode = 'single' | 'sign' | 'rising' | 'macd' | 'candle';

export interface OutputDef {
  id: string;
  title: string;
  kind: OutputKind;
  color: string;
  /** Negative / falling colour for histograms. */
  color2?: string;
  width?: number;
  colorMode?: ColorMode;
  /** Bars to shift when plotting (Pine `offset`), e.g. Ichimoku leading spans. */
  offset?: (p: Inputs) => number;
  /** Plot connects across NaN gaps (ZigZag pivots). */
  connect?: boolean;
  hidden?: boolean;
}

export interface FillDef {
  a: string;
  b: string;
  color: string;
  /** Used where a < b (Ichimoku cloud). */
  colorDown?: string;
}

export interface LevelDef {
  value: number;
  color: string;
  dash?: boolean;
}

export interface IndicatorDef {
  id: string;
  name: string;
  short: string;
  category: Category;
  placement: 'overlay' | 'pane';
  /** Formula documentation (TradingView definition). */
  doc: string;
  inputs: InputDef[];
  outputs: OutputDef[];
  fills?: FillDef[];
  levels?: LevelDef[];
  /** Fixed y-range for bounded oscillators (otherwise auto-scaled). */
  range?: [number, number];
  repaints?: boolean;
  /** Special renderer. */
  draw?: 'linregChannel' | 'bsZones' | 'bayesSession' | 'liqDraw';
  /** Extra layer drawn AFTER the standard outputs (they are still drawn). */
  drawAfter?: 'reversalStatus' | 'confluence4' | 'flowCast' | 'positions';
  compute(d: Ohlcv, p: Inputs): SeriesOut;
}

// ── Primitive series functions (Pine ta.* equivalents) ──────────────────────

const NaNs = (n: number): number[] => new Array<number>(n).fill(NaN);
const ok = (x: number) => !Number.isNaN(x);
export const nz = (x: number, r = 0) => (Number.isNaN(x) ? r : x);

export interface SessionVwap {
  vwap: number[];
  upper: number[];
  lower: number[];
  /** Volume-weighted standard deviation of the price around the VWAP. */
  sd: number[];
}

/**
 * Session-anchored VWAP with ± mult·σ bands. VWAP = Σ(p·v)/Σv and σ² = Σ(p²·v)/Σv − VWAP² (volume-weighted
 * population variance), both reset whenever `keys[i]` changes. A bar whose key is undefined belongs to no
 * session (e.g. outside RTH hours): it gets NaN and the next keyed bar starts a fresh session.
 */
export function sessionVwap(price: readonly number[], volume: readonly number[], keys: ReadonlyArray<string | number | undefined>, mult = 1): SessionVwap {
  const n = price.length;
  const vwap = NaNs(n);
  const upper = NaNs(n);
  const lower = NaNs(n);
  const sd = NaNs(n);
  let pv = 0;
  let p2v = 0;
  let vol = 0;
  let cur: string | number | undefined;
  let started = false;
  for (let i = 0; i < n; i++) {
    const k = keys[i];
    if (k === undefined) {
      started = false;
      continue;
    }
    if (!started || k !== cur) pv = p2v = vol = 0;
    cur = k;
    started = true;
    const v = volume[i];
    const x = price[i];
    if (ok(x) && ok(v) && v > 0) {
      pv += x * v;
      p2v += x * x * v;
      vol += v;
    }
    if (vol <= 0) continue;
    const m = pv / vol;
    const s = Math.sqrt(Math.max(0, p2v / vol - m * m));
    vwap[i] = m;
    sd[i] = s;
    upper[i] = m + mult * s;
    lower[i] = m - mult * s;
  }
  return { vwap, upper, lower, sd };
}

/** ta.sma — NaN while the window holds any NaN. */
export function sma(src: number[], len: number): number[] {
  const out = NaNs(src.length);
  let bad = 0;
  for (let i = 0; i < src.length; i++) {
    if (!ok(src[i])) bad++;
    if (i >= len && !ok(src[i - len])) bad--;
    if (i >= len - 1 && bad === 0) {
      // Fresh window sum: a running add/subtract sum leaves float residue (~1e-10) where the window sums to 0
      // (e.g. MFI / RVGI over flat bars gave a number instead of na).
      let sum = 0;
      for (let k = i - len + 1; k <= i; k++) sum += src[k];
      out[i] = sum / len;
    }
  }
  return out;
}

function smoothed(src: number[], len: number, alpha: number): number[] {
  const out = NaNs(src.length);
  let run = 0;
  let acc = 0;
  let prev = NaN;
  for (let i = 0; i < src.length; i++) {
    const x = src[i];
    if (ok(prev)) {
      if (ok(x)) prev = alpha * x + (1 - alpha) * prev;
      out[i] = ok(x) ? prev : NaN;
      continue;
    }
    if (!ok(x)) {
      run = 0;
      acc = 0;
      continue;
    }
    run++;
    acc += x;
    if (run === len) {
      prev = acc / len;
      out[i] = prev;
    }
  }
  return out;
}

/** ta.ema — alpha = 2/(len+1), seeded with the SMA of the first len values. */
export const ema = (src: number[], len: number) => smoothed(src, len, 2 / (len + 1));
/** ta.rma — Wilder's smoothing, alpha = 1/len, SMA seed. */
export const rma = (src: number[], len: number) => smoothed(src, len, 1 / len);

/** ta.wma — linear weights 1..len (newest heaviest). */
export function wma(src: number[], len: number): number[] {
  const out = NaNs(src.length);
  const norm = (len * (len + 1)) / 2;
  for (let i = len - 1; i < src.length; i++) {
    let s = 0;
    let good = true;
    for (let k = 0; k < len; k++) {
      const x = src[i - k];
      if (!ok(x)) {
        good = false;
        break;
      }
      s += x * (len - k);
    }
    if (good) out[i] = s / norm;
  }
  return out;
}

export function sum(src: number[], len: number): number[] {
  const s = sma(src, len);
  return s.map((x) => x * len);
}

function windowed(src: number[], len: number, f: (i0: number, i1: number) => number): number[] {
  const out = NaNs(src.length);
  for (let i = len - 1; i < src.length; i++) {
    let good = true;
    for (let k = i - len + 1; k <= i; k++)
      if (!ok(src[k])) {
        good = false;
        break;
      }
    if (good) out[i] = f(i - len + 1, i);
  }
  return out;
}

export const highest = (src: number[], len: number) =>
  windowed(src, len, (a, b) => {
    let m = -Infinity;
    for (let k = a; k <= b; k++) m = Math.max(m, src[k]);
    return m;
  });
export const lowest = (src: number[], len: number) =>
  windowed(src, len, (a, b) => {
    let m = Infinity;
    for (let k = a; k <= b; k++) m = Math.min(m, src[k]);
    return m;
  });
/** ta.stdev — population standard deviation. */
export const stdev = (src: number[], len: number) =>
  windowed(src, len, (a, b) => {
    let m = 0;
    for (let k = a; k <= b; k++) m += src[k];
    m /= len;
    let v = 0;
    for (let k = a; k <= b; k++) v += (src[k] - m) ** 2;
    return Math.sqrt(v / len);
  });
/** ta.dev — mean absolute deviation. */
export const meanDev = (src: number[], len: number) =>
  windowed(src, len, (a, b) => {
    let m = 0;
    for (let k = a; k <= b; k++) m += src[k];
    m /= len;
    let v = 0;
    for (let k = a; k <= b; k++) v += Math.abs(src[k] - m);
    // A constant window has deviation 0; the mean's 1-ulp rounding left ~1e-15 (CCI then read ±66.7 instead of na).
    return v / len <= 1e-12 * Math.abs(m) ? 0 : v / len;
  });

export function change(src: number[], k = 1): number[] {
  return src.map((x, i) => (i >= k ? x - src[i - k] : NaN));
}

/** ta.tr(handleNa): bar 0 is high−low when handleNa, else NaN. */
export function trueRange(d: Ohlcv, handleNa: boolean): number[] {
  return d.close.map((_, i) =>
    i === 0
      ? handleNa
        ? d.high[0] - d.low[0]
        : NaN
      : Math.max(d.high[i] - d.low[i], Math.abs(d.high[i] - d.close[i - 1]), Math.abs(d.low[i] - d.close[i - 1])),
  );
}

export function atr(d: Ohlcv, len: number): number[] {
  return rma(trueRange(d, true), len);
}

/** ta.rsi (Wilder). */
export function rsi(src: number[], len: number): number[] {
  const ch = change(src);
  const up = rma(
    ch.map((x) => (ok(x) ? Math.max(x, 0) : NaN)),
    len,
  );
  const dn = rma(
    ch.map((x) => (ok(x) ? -Math.min(x, 0) : NaN)),
    len,
  );
  return up.map((u, i) => {
    const v = dn[i];
    if (!ok(u) || !ok(v)) return NaN;
    return v === 0 ? 100 : u === 0 ? 0 : 100 - 100 / (1 + u / v);
  });
}

/** ta.stoch(src, high, low, len). */
export function stoch(src: number[], hi: number[], lo: number[], len: number): number[] {
  const h = highest(hi, len);
  const l = lowest(lo, len);
  return src.map((x, i) => (h[i] - l[i] === 0 ? NaN : (100 * (x - l[i])) / (h[i] - l[i])));
}

export function roc(src: number[], len: number): number[] {
  return src.map((x, i) => (i >= len ? (100 * (x - src[i - len])) / src[i - len] : NaN));
}

/**
 * ROC with its trading reads: zero-line crosses (buy above 0, sell below), overbought / oversold beyond a band
 * (adaptive: mean ± k·σ of ROC over `bandLen` bars; or a fixed ±% level; or off), and divergences between price and
 * ROC at `divLen` swing pivots — marked on the bar that CONFIRMS the second pivot (`divLen` bars after it), so nothing
 * is drawn before it is known. `signal`: +1 = cross up, −1 = cross down, 0 = none.
 */
type RocOpts = { obos: 'Adaptive ±σ' | 'Fixed %' | 'Off'; bandLen: number; bandK: number; fixed: number; divLen: number };
type RocOut = { roc: number[]; upper: number[]; lower: number[]; buy: number[]; sell: number[]; bullDiv: number[]; bearDiv: number[]; signal: number[] };

/**
 * Idle (filler) candles — high = low with no volume — are what a 24/7 feed prints while the market behind it is shut
 * (e.g. a gold / index perp over the weekend). They carry no price change, so ROC over them falls to exactly 0 and the
 * ±σ band collapses onto it. They are left out: ROC, the bands, crosses and divergences run on the trading candles
 * only (`len` = trading candles back), and the idle candles get no value.
 */
export function rocSignals(src: number[], high: number[], low: number[], len: number, o: RocOpts, volume?: number[]): RocOut {
  const n = src.length;
  const live: number[] = [];
  if (!volume) return rocSignalsCore(src, high, low, len, o); // no volume = the plain ROC over every candle
  for (let i = 0; i < n; i++) if (!(high[i] === low[i] && !(volume[i] > 0))) live.push(i);
  if (live.length === n || live.length < 2) return rocSignalsCore(src, high, low, len, o);
  const pick = (a: number[]) => live.map((i) => a[i]);
  const c = rocSignalsCore(pick(src), pick(high), pick(low), len, o);
  const out = { roc: NaNs(n), upper: NaNs(n), lower: NaNs(n), buy: NaNs(n), sell: NaNs(n), bullDiv: NaNs(n), bearDiv: NaNs(n), signal: new Array<number>(n).fill(0) } as RocOut;
  live.forEach((i, k) => {
    for (const key of Object.keys(out) as Array<keyof RocOut>) out[key][i] = c[key][k];
  });
  return out;
}

function rocSignalsCore(src: number[], high: number[], low: number[], len: number, o: RocOpts): RocOut {
  const n = src.length;
  const r = roc(src, len);
  const upper = NaNs(n);
  const lower = NaNs(n);
  if (o.obos === 'Fixed %') {
    upper.fill(Math.abs(o.fixed));
    lower.fill(-Math.abs(o.fixed));
  } else if (o.obos === 'Adaptive ±σ') {
    const m = sma(r, o.bandLen);
    const s = stdev(r, o.bandLen);
    for (let i = 0; i < n; i++)
      if (ok(m[i]) && ok(s[i])) {
        upper[i] = m[i] + o.bandK * s[i];
        lower[i] = m[i] - o.bandK * s[i];
      }
  }
  const buy = NaNs(n);
  const sell = NaNs(n);
  const signal = new Array<number>(n).fill(0);
  for (let i = 1; i < n; i++) {
    if (!ok(r[i]) || !ok(r[i - 1])) continue;
    if (r[i - 1] <= 0 && r[i] > 0) {
      buy[i] = r[i];
      signal[i] = 1;
    } else if (r[i - 1] >= 0 && r[i] < 0) {
      sell[i] = r[i];
      signal[i] = -1;
    }
  }
  // Divergences at confirmed price pivots (strict on the left, ≥ on the right, like the other pivot detectors).
  const bullDiv = NaNs(n);
  const bearDiv = NaNs(n);
  const k = Math.max(1, Math.round(o.divLen));
  let lastHi = -1;
  let lastLo = -1;
  for (let i = 2 * k; i < n; i++) {
    const j = i - k;
    let ph = true;
    let pl = true;
    for (let d = 1; d <= k; d++) {
      if (!(high[j] > high[j - d] && high[j] >= high[j + d])) ph = false;
      if (!(low[j] < low[j - d] && low[j] <= low[j + d])) pl = false;
    }
    if (ph && ok(r[j])) {
      if (lastHi >= 0 && high[j] > high[lastHi] && r[j] < r[lastHi]) bearDiv[i] = r[i];
      lastHi = j;
    }
    if (pl && ok(r[j])) {
      if (lastLo >= 0 && low[j] < low[lastLo] && r[j] > r[lastLo]) bullDiv[i] = r[i];
      lastLo = j;
    }
  }
  return { roc: r, upper, lower, buy, sell, bullDiv, bearDiv, signal };
}

export interface RocScanStatus {
  roc: number;
  /** ROC higher than on the bar before. */
  rising: boolean;
  zone: 'overbought' | 'oversold' | 'normal';
  /** The newest zero-line cross and divergence with their age in bars (0 = the last closed bar). */
  cross?: { dir: 1 | -1; barsAgo: number };
  div?: { dir: 1 | -1; barsAgo: number };
  /** A cross or divergence within `recent` bars, or price in an overbought / oversold zone. */
  hot: boolean;
}

/** The ROC Signals state at the last bar, for the scanner. */
export function rocScanStatus(s: ReturnType<typeof rocSignals>, recent: number): RocScanStatus {
  // The last trading candle (idle filler candles have no ROC); ages count trading candles.
  const idx: number[] = [];
  for (let i = 0; i < s.roc.length; i++) if (ok(s.roc[i]) || s.signal[i] || ok(s.bullDiv[i]) || ok(s.bearDiv[i])) idx.push(i);
  const L = idx.length ? idx[idx.length - 1] : s.roc.length - 1;
  const r = s.roc[L];
  const zone = ok(s.upper[L]) && r >= s.upper[L] ? 'overbought' : ok(s.lower[L]) && r <= s.lower[L] ? 'oversold' : 'normal';
  let cross: RocScanStatus['cross'];
  let div: RocScanStatus['div'];
  for (let k = idx.length - 1; k >= 0 && (!cross || !div); k--) {
    const i = idx[k];
    const ago = idx.length - 1 - k;
    if (!cross && s.signal[i]) cross = { dir: s.signal[i] > 0 ? 1 : -1, barsAgo: ago };
    if (!div && (ok(s.bullDiv[i]) || ok(s.bearDiv[i]))) div = { dir: ok(s.bullDiv[i]) ? 1 : -1, barsAgo: ago };
  }
  const hot = (cross !== undefined && cross.barsAgo <= recent) || (div !== undefined && div.barsAgo <= recent) || zone !== 'normal';
  const prev = idx.length > 1 ? s.roc[idx[idx.length - 2]] : NaN;
  return { roc: r, rising: ok(prev) && r > prev, zone, cross, div, hot };
}

export function cum(src: number[]): number[] {
  let s = 0;
  return src.map((x) => (s += nz(x)));
}

export function maBy(type: string, src: number[], len: number, vol?: number[]): number[] {
  switch (type) {
    case 'EMA':
      return ema(src, len);
    case 'RMA':
      return rma(src, len);
    case 'WMA':
      return wma(src, len);
    case 'VWMA':
      return vol ? vwma(src, vol, len) : sma(src, len);
    default:
      return sma(src, len);
  }
}

export function vwma(src: number[], vol: number[], len: number): number[] {
  const a = sma(
    src.map((x, i) => x * vol[i]),
    len,
  );
  const b = sma(vol, len);
  return a.map((x, i) => (b[i] === 0 ? NaN : x / b[i]));
}

/** ta.swma — symmetric weights 1/6, 2/6, 2/6, 1/6 over 4 bars. */
export function swma(src: number[]): number[] {
  return src.map((x, i) => (i >= 3 ? (src[i - 3] + 2 * src[i - 2] + 2 * src[i - 1] + x) / 6 : NaN));
}

export function sourceOf(d: Ohlcv, name: InputValue): number[] {
  const { open: o, high: h, low: l, close: c } = d;
  switch (name) {
    case 'open':
      return o;
    case 'high':
      return h;
    case 'low':
      return l;
    case 'hl2':
      return c.map((_, i) => (h[i] + l[i]) / 2);
    case 'hlc3':
      return c.map((x, i) => (h[i] + l[i] + x) / 3);
    case 'ohlc4':
      return c.map((x, i) => (o[i] + h[i] + l[i] + x) / 4);
    case 'hlcc4':
      return c.map((x, i) => (h[i] + l[i] + 2 * x) / 4);
    case 'volume':
      return d.volume;
    default:
      return c;
  }
}

// ── Metadata helpers ────────────────────────────────────────────────────────

const SOURCES = ['close', 'open', 'high', 'low', 'hl2', 'hlc3', 'ohlc4', 'hlcc4'];
const int = (id: string, label: string, def: number, min = 1, max = 500): InputDef => ({ id, label, type: 'int', default: def, min, max, step: 1 });
const flt = (id: string, label: string, def: number, min = 0, max = 100, step = 0.1): InputDef => ({ id, label, type: 'float', default: def, min, max, step });
const srcIn = (def = 'close'): InputDef => ({ id: 'source', label: 'Source', type: 'source', default: def, options: SOURCES });
const sel = (id: string, label: string, options: string[], def = options[0]): InputDef => ({ id, label, type: 'select', default: def, options });
const line = (id: string, title: string, color: string, width = 1, extra: Partial<OutputDef> = {}): OutputDef => ({ id, title, kind: 'line', color, width, ...extra });
const hist = (id: string, title: string, color: string, color2: string, colorMode: ColorMode = 'sign'): OutputDef => ({ id, title, kind: 'histogram', color, color2, colorMode });
const N = (p: Inputs, k: string) => Number(p[k]);
const lvl = (value: number, color = '#787B86', dash = true): LevelDef => ({ value, color, dash });

const BLUE = '#2962FF';
const ORANGE = '#FF6D00';
const PURPLE = '#7E57C2';
const GREEN = '#26A69A';
const RED = '#EF5350';
const GREY = '#787B86';

function maOverlay(id: string, name: string, doc: string, color: string, f: (src: number[], len: number, d: Ohlcv) => number[], defLen = 9): IndicatorDef {
  return {
    id,
    name,
    short: id.toUpperCase(),
    category: 'Trend',
    placement: 'overlay',
    doc,
    inputs: [int('length', 'Length', defLen), srcIn()],
    outputs: [line('ma', id.toUpperCase(), color, 1)],
    compute: (d, p) => ({ ma: f(sourceOf(d, p.source), N(p, 'length'), d) }),
  };
}

/** Index of day (UTC) for daily resets. */
const dayOf = (ts: number) => Math.floor(ts / 86_400_000);

// ── Indicator implementations with non-trivial state ───────────────────────

export function supertrend(d: Ohlcv, factor: number, period: number): { up: number[]; dn: number[]; dir: number[] } {
  const n = d.close.length;
  const a = atr(d, period);
  const up = NaNs(n);
  const dn = NaNs(n);
  const dir = NaNs(n);
  let upPrev = NaN;
  let dnPrev = NaN;
  // ta.supertrend starts in a down-trend (direction := 1 while atr[1] is na) and ratchets while close[1] ≥ / ≤ the band.
  let trend = -1;
  for (let i = 0; i < n; i++) {
    if (!ok(a[i])) continue;
    const src = (d.high[i] + d.low[i]) / 2;
    let u = src - factor * a[i];
    let dd = src + factor * a[i];
    const c1 = i > 0 ? d.close[i - 1] : NaN;
    if (ok(upPrev) && c1 >= upPrev) u = Math.max(u, upPrev);
    if (ok(dnPrev) && c1 <= dnPrev) dd = Math.min(dd, dnPrev);
    if (ok(upPrev)) {
      // As TradingView's ta.supertrend: the close is compared with this bar's FINAL bands (not the previous bar's).
      if (trend === -1 && d.close[i] > dd) trend = 1;
      else if (trend === 1 && d.close[i] < u) trend = -1;
    }
    dir[i] = trend;
    if (trend === 1) up[i] = u;
    else dn[i] = dd;
    upPrev = u;
    dnPrev = dd;
  }
  return { up, dn, dir };
}

/** Parabolic SAR — line-for-line port of Pine's documented ta.sar implementation. */
export function psar(d: Ohlcv, start: number, inc: number, max: number): number[] {
  const { high: h, low: l, close: c } = d;
  const out = NaNs(c.length);
  let result = NaN;
  let maxMin = NaN;
  let acc = NaN;
  let isBelow = false;
  for (let i = 1; i < c.length; i++) {
    let first = false;
    if (i === 1) {
      if (c[1] > c[0]) {
        isBelow = true;
        maxMin = h[1];
        result = l[0];
      } else {
        isBelow = false;
        maxMin = l[1];
        result = h[0];
      }
      first = true;
      acc = start;
    }
    result = result + acc * (maxMin - result);
    if (isBelow) {
      if (result > l[i]) {
        first = true;
        isBelow = false;
        result = Math.max(h[i], maxMin);
        maxMin = l[i];
        acc = start;
      }
    } else if (result < h[i]) {
      first = true;
      isBelow = true;
      result = Math.min(l[i], maxMin);
      maxMin = h[i];
      acc = start;
    }
    if (!first) {
      if (isBelow) {
        if (h[i] > maxMin) {
          maxMin = h[i];
          acc = Math.min(acc + inc, max);
        }
      } else if (l[i] < maxMin) {
        maxMin = l[i];
        acc = Math.min(acc + inc, max);
      }
    }
    if (isBelow) {
      result = Math.min(result, l[i - 1]);
      if (i > 1) result = Math.min(result, l[i - 2]);
    } else {
      result = Math.max(result, h[i - 1]);
      if (i > 1) result = Math.max(result, h[i - 2]);
    }
    out[i] = result;
  }
  return out;
}

export function dmi(d: Ohlcv, len: number, adxLen: number): { plus: number[]; minus: number[]; adx: number[] } {
  const n = d.close.length;
  const pdm = NaNs(n);
  const mdm = NaNs(n);
  for (let i = 1; i < n; i++) {
    const up = d.high[i] - d.high[i - 1];
    const down = -(d.low[i] - d.low[i - 1]);
    pdm[i] = up > down && up > 0 ? up : 0;
    mdm[i] = down > up && down > 0 ? down : 0;
  }
  const tr = rma(trueRange(d, false), len);
  const sp = rma(pdm, len);
  const sm = rma(mdm, len);
  const plus = tr.map((t, i) => (t === 0 ? NaN : (100 * sp[i]) / t));
  const minus = tr.map((t, i) => (t === 0 ? NaN : (100 * sm[i]) / t));
  const dx = plus.map((p, i) => {
    const s = p + minus[i];
    return Math.abs(p - minus[i]) / (s === 0 ? 1 : s);
  });
  const adx = rma(dx, adxLen).map((x) => 100 * x);
  return { plus, minus, adx };
}

export function ichimoku(d: Ohlcv, conv: number, base: number, span2: number): { conv: number[]; base: number[]; lagging: number[]; spanA: number[]; spanB: number[] } {
  const don = (len: number) => {
    const h = highest(d.high, len);
    const l = lowest(d.low, len);
    return h.map((x, i) => (x + l[i]) / 2);
  };
  const c = don(conv);
  const b = don(base);
  return { conv: c, base: b, lagging: d.close.slice(), spanA: c.map((x, i) => (x + b[i]) / 2), spanB: don(span2) };
}

export type PivotKind = 'Traditional' | 'Fibonacci' | 'Camarilla';
const PIVOT_KEYS = ['P', 'R1', 'R2', 'R3', 'R4', 'S1', 'S2', 'S3', 'S4'] as const;

export function pivotLevels(kind: PivotKind, H: number, L: number, C: number): Record<(typeof PIVOT_KEYS)[number], number> {
  const P = (H + L + C) / 3;
  const r = H - L;
  if (kind === 'Fibonacci')
    return { P, R1: P + 0.382 * r, R2: P + 0.618 * r, R3: P + r, R4: NaN, S1: P - 0.382 * r, S2: P - 0.618 * r, S3: P - r, S4: NaN };
  if (kind === 'Camarilla')
    return {
      P,
      R1: C + (1.1 * r) / 12,
      R2: C + (1.1 * r) / 6,
      R3: C + (1.1 * r) / 4,
      R4: C + (1.1 * r) / 2,
      S1: C - (1.1 * r) / 12,
      S2: C - (1.1 * r) / 6,
      S3: C - (1.1 * r) / 4,
      S4: C - (1.1 * r) / 2,
    };
  return {
    P,
    R1: 2 * P - L,
    S1: 2 * P - H,
    R2: P + r,
    S2: P - r,
    R3: 2 * P + (H - 2 * L),
    S3: 2 * P - (2 * H - L),
    R4: 3 * P + (H - 3 * L),
    S4: 3 * P - (3 * H - L),
  };
}

/** Daily (UTC) pivots: levels during day D come from day D−1's high/low/close. */
export function pivots(d: Ohlcv, kind: PivotKind): SeriesOut {
  const n = d.close.length;
  const out: SeriesOut = {};
  for (const k of PIVOT_KEYS) out[k] = NaNs(n);
  let curDay = NaN;
  let H = -Infinity;
  let L = Infinity;
  let C = NaN;
  let lv: Record<string, number> | undefined;
  for (let i = 0; i < n; i++) {
    const day = dayOf(d.time[i]);
    if (day !== curDay) {
      if (ok(curDay)) lv = pivotLevels(kind, H, L, C);
      curDay = day;
      H = -Infinity;
      L = Infinity;
    }
    H = Math.max(H, d.high[i]);
    L = Math.min(L, d.low[i]);
    C = d.close[i];
    if (lv) for (const k of PIVOT_KEYS) out[k][i] = lv[k];
  }
  return out;
}

/** Percent-deviation ZigZag on high/low. The last leg is provisional (repaints). */
export function zigzag(d: Ohlcv, devPct: number, depth: number): number[] {
  const n = d.close.length;
  const out = NaNs(n);
  if (n === 0) return out;
  let dir = 0; // 1 = swinging up (tracking a high), -1 = tracking a low
  let extIdx = 0;
  let extVal = d.close[0];
  let lastPivot = 0;
  // Depth: a reversal must come at least ⌊depth/2⌋ bars after the extreme (simplified TV depth rule).
  const minGap = Math.max(0, Math.floor(depth / 2));
  out[0] = d.close[0];
  // Deepest opposite-side bar since the extreme (low while tracking a high, high while tracking a low); −1 = none.
  // The reversal is tested on it and it becomes the new vertex, so a leg ends at its true extreme even when the
  // depth rule delayed the reversal past that bar.
  let opp = -1;
  for (let i = 1; i < n; i++) {
    const hi = d.high[i];
    const lo = d.low[i];
    const prevExt = extIdx;
    if (dir >= 0 && hi >= extVal && (dir === 1 || hi > extVal)) {
      if (dir === 0) dir = 1;
      extIdx = i;
      extVal = hi;
    }
    if (dir <= 0 && lo <= extVal && (dir === -1 || lo < extVal)) {
      if (dir === 0) dir = -1;
      extIdx = i;
      extVal = lo;
    }
    if (extIdx !== prevExt) opp = -1;
    else if (dir === 1 ? opp < 0 || lo <= d.low[opp] : dir === -1 && (opp < 0 || hi >= d.high[opp])) opp = i;
    if (opp < 0 || i - extIdx < minGap) continue;
    if (dir === 1 && d.low[opp] <= extVal * (1 - devPct / 100)) {
      out[extIdx] = extVal;
      lastPivot = extIdx;
      dir = -1;
      extIdx = opp;
      extVal = d.low[opp];
      opp = -1;
      for (let k = extIdx + 1; k <= i; k++) if (opp < 0 || d.high[k] >= d.high[opp]) opp = k;
    } else if (dir === -1 && d.high[opp] >= extVal * (1 + devPct / 100)) {
      out[extIdx] = extVal;
      lastPivot = extIdx;
      dir = 1;
      extIdx = opp;
      extVal = d.high[opp];
      opp = -1;
      for (let k = extIdx + 1; k <= i; k++) if (opp < 0 || d.low[k] <= d.low[opp]) opp = k;
    }
  }
  // Provisional last leg to the running extreme.
  if (extIdx !== lastPivot) out[extIdx] = extVal;
  return out;
}

/** Rolling least-squares fit over the last len bars: end value, slope per bar, residual σ (divisor len−1, as TV's channel). */
export function linreg(src: number[], len: number): { mid: number[]; slope: number[]; dev: number[] } {
  const n = src.length;
  const mid = NaNs(n);
  const slope = NaNs(n);
  const dev = NaNs(n);
  const xm = (len - 1) / 2;
  let sxx = 0;
  for (let x = 0; x < len; x++) sxx += (x - xm) ** 2;
  for (let i = len - 1; i < n; i++) {
    let ym = 0;
    let good = true;
    for (let k = 0; k < len; k++) {
      const y = src[i - len + 1 + k];
      if (!ok(y)) good = false;
      ym += y;
    }
    if (!good) continue;
    ym /= len;
    let sxy = 0;
    for (let k = 0; k < len; k++) sxy += (k - xm) * (src[i - len + 1 + k] - ym);
    const b = sxx === 0 ? 0 : sxy / sxx;
    const a = ym - b * xm;
    let ss = 0;
    for (let k = 0; k < len; k++) ss += (src[i - len + 1 + k] - (a + b * k)) ** 2;
    mid[i] = a + b * (len - 1);
    slope[i] = b;
    dev[i] = Math.sqrt(ss / Math.max(1, len - 1));
  }
  return { mid, slope, dev };
}

/** ta.percentrank: % of the previous len values ≤ the current value. */
export function percentRank(src: number[], len: number): number[] {
  return src.map((x, i) => {
    if (i < len || !ok(x)) return NaN;
    let c = 0;
    for (let k = i - len; k < i; k++) {
      if (!ok(src[k])) return NaN;
      if (src[k] <= x) c++;
    }
    return (100 * c) / len;
  });
}

function streak(src: number[]): number[] {
  const out: number[] = [];
  let ud = 0;
  for (let i = 0; i < src.length; i++) {
    const eq = i > 0 && src[i] === src[i - 1];
    const grow = i > 0 && src[i] > src[i - 1];
    ud = eq ? 0 : grow ? (ud <= 0 ? 1 : ud + 1) : ud >= 0 ? -1 : ud - 1;
    out.push(ud);
  }
  return out;
}

function fisher(d: Ohlcv, len: number): { fish: number[]; trigger: number[] } {
  const hl2 = sourceOf(d, 'hl2');
  const h = highest(hl2, len);
  const l = lowest(hl2, len);
  const fish = NaNs(hl2.length);
  const trigger = NaNs(hl2.length);
  let value = NaN;
  let f = NaN;
  for (let i = 0; i < hl2.length; i++) {
    const rng = h[i] - l[i];
    let v = ok(rng) && rng !== 0 ? 0.66 * ((hl2[i] - l[i]) / rng - 0.5) + 0.67 * nz(value) : NaN;
    if (ok(v)) v = v > 0.99 ? 0.999 : v < -0.99 ? -0.999 : v;
    value = v;
    const nf = ok(v) ? 0.5 * Math.log((1 + v) / (1 - v)) + 0.5 * nz(f) : NaN;
    trigger[i] = f;
    f = nf;
    fish[i] = nf;
  }
  return { fish, trigger };
}

function sessionCum(d: Ohlcv, src: number[], reset: InputValue): number[] {
  let s = 0;
  let day = NaN;
  return src.map((x, i) => {
    const dd = dayOf(d.time[i]);
    if (reset === 'Daily' && dd !== day) s = 0;
    day = dd;
    return (s += nz(x));
  });
}

function accdist(d: Ohlcv): number[] {
  return cum(d.close.map((c, i) => (d.high[i] === d.low[i] ? 0 : ((c - d.low[i] - (d.high[i] - c)) / (d.high[i] - d.low[i])) * d.volume[i])));
}

// ── The library ─────────────────────────────────────────────────────────────

// ── Zero-Loop 4-in-1 Confluence Suite [Pineify] ──────────────────────────────────────────────────────────────────
export interface Confluence4Opts {
  emaFastLen: number;
  emaSlowLen: number;
  bbLen: number;
  bbMult: number;
  kcMult: number;
  stAtrLen: number;
  stFactor: number;
  rsiLen: number;
  rsiBullLvl: number;
  rsiBearLvl: number;
  volLen: number;
  volMult: number;
  minScore: number;
  /** Pine "Trigger Signals on Confirmed Bar Close Only": no signal on the last (still forming) bar. */
  confirmClose: boolean;
}
/**
 * Line-for-line port of the Pine script: dual EMA ribbon, Bollinger bands with a Keltner squeeze (BB inside KC,
 * KC = BB basis ± ATR(bbLen)·kcMult), ta.supertrend, RSI and relative volume, scored 0–4 each way. A signal fires on
 * the bar the score first reaches minScore (state now, not on the previous bar).
 */
export function confluence4(d: Ohlcv, o: Confluence4Opts): SeriesOut {
  const n = d.close.length;
  const c = d.close;
  const emaFast = ema(c, o.emaFastLen);
  const emaSlow = ema(c, o.emaSlowLen);
  const bbMid = sma(c, o.bbLen);
  const dev = stdev(c, o.bbLen);
  const bbUpper = bbMid.map((b, i) => b + o.bbMult * dev[i]);
  const bbLower = bbMid.map((b, i) => b - o.bbMult * dev[i]);
  const atrBb = atr(d, o.bbLen);
  const st = supertrend(d, o.stFactor, o.stAtrLen);
  const rsiVal = rsi(c, o.rsiLen);
  const volSma = sma(d.volume, o.volLen);
  const out: SeriesOut = {};
  for (const k of ['stUp', 'stDn', 'bullSig', 'bearSig', 'bullScore', 'bearScore', 'squeeze', 'sqRelease', 'stFlip', 'emaCross', 'relVol', 'hasVol', 'emaState', 'stDir']) out[k] = NaNs(n);
  let bullPrev = false;
  let bearPrev = false;
  let sqPrev = false;
  let stBullPrev = false;
  let stBearPrev = false;
  for (let i = 0; i < n; i++) {
    const emaBull = emaFast[i] > emaSlow[i] && c[i] > emaSlow[i];
    const emaBear = emaFast[i] < emaSlow[i] && c[i] < emaSlow[i];
    // ta.crossover / crossunder
    const flipBull = i > 0 && emaFast[i] > emaSlow[i] && emaFast[i - 1] <= emaSlow[i - 1];
    const flipBear = i > 0 && emaFast[i] < emaSlow[i] && emaFast[i - 1] >= emaSlow[i - 1];
    const kcU = bbMid[i] + atrBb[i] * o.kcMult;
    const kcL = bbMid[i] - atrBb[i] * o.kcMult;
    const inSqueeze = bbUpper[i] < kcU && bbLower[i] > kcL;
    // ta.supertrend direction: < 0 up (library dir 1), > 0 down (library dir −1), na while ATR warms up.
    const stBull = st.dir[i] === 1;
    const stBear = st.dir[i] === -1;
    const vol = d.volume[i];
    const hasVol = Number.isFinite(vol) && Number.isFinite(volSma[i]) && volSma[i] > 0;
    const relVol = hasVol ? vol / volSma[i] : 1;
    const volPass = !hasVol || relVol >= o.volMult;
    const momBull = rsiVal[i] >= o.rsiBullLvl;
    const momBear = rsiVal[i] <= o.rsiBearLvl;
    const bullScore = (emaBull ? 1 : 0) + (stBull ? 1 : 0) + (momBull ? 1 : 0) + (volPass && c[i] > bbMid[i] ? 1 : 0);
    const bearScore = (emaBear ? 1 : 0) + (stBear ? 1 : 0) + (momBear ? 1 : 0) + (volPass && c[i] < bbMid[i] ? 1 : 0);
    const bullState = bullScore >= o.minScore;
    const bearState = bearScore >= o.minScore;
    const barReady = o.confirmClose ? i < n - 1 : true;
    out.bullSig[i] = i > 0 && barReady && bullState && !bullPrev ? 1 : 0;
    out.bearSig[i] = i > 0 && barReady && bearState && !bearPrev ? 1 : 0;
    out.bullScore[i] = bullScore;
    out.bearScore[i] = bearScore;
    out.squeeze[i] = inSqueeze ? 1 : 0;
    out.sqRelease[i] = i > 0 && !inSqueeze && sqPrev ? 1 : 0;
    out.stFlip[i] = i > 0 && ((stBull && !stBullPrev) || (stBear && !stBearPrev)) ? (stBull ? 1 : -1) : 0;
    out.emaCross[i] = flipBull ? 1 : flipBear ? -1 : 0;
    out.relVol[i] = relVol;
    out.hasVol[i] = hasVol ? 1 : 0;
    out.emaState[i] = emaBull ? 1 : emaBear ? -1 : 0;
    out.stDir[i] = stBull ? 1 : stBear ? -1 : 0;
    out.stUp[i] = stBull ? st.up[i] : NaN;
    out.stDn[i] = stBear ? st.dn[i] : NaN;
    bullPrev = bullState;
    bearPrev = bearState;
    sqPrev = inSqueeze;
    stBullPrev = stBull;
    stBearPrev = stBear;
  }
  return { ...out, emaFast, emaSlow, bbMid, bbUpper, bbLower, rsi: rsiVal };
}

export const INDICATORS: IndicatorDef[] = [
  // ─── Trend / moving averages (overlay) ───
  maOverlay('sma', 'Moving Average Simple', 'SMA = Σ src[0..len−1] / len.', BLUE, (s, n) => sma(s, n)),
  maOverlay('ema', 'Moving Average Exponential', 'EMA = α·src + (1−α)·EMA[1], α = 2/(len+1); seeded with SMA(len).', BLUE, (s, n) => ema(s, n)),
  maOverlay('wma', 'Moving Average Weighted', 'WMA = Σ (len−k)·src[k] / (len(len+1)/2).', BLUE, (s, n) => wma(s, n)),
  maOverlay('hma', 'Hull Moving Average', 'HMA = WMA(2·WMA(src, ⌊len/2⌋) − WMA(src, len), ⌊√len⌋).', '#00BCD4', (s, n) => hma(s, n)),
  maOverlay('vwma', 'Volume Weighted Moving Average', 'VWMA = SMA(src·vol, len) / SMA(vol, len).', BLUE, (s, n, d) => vwma(s, d.volume, n), 20),
  maOverlay('dema', 'Double EMA', 'DEMA = 2·EMA − EMA(EMA).', '#43A047', (s, n) => {
    const e1 = ema(s, n);
    const e2 = ema(e1, n);
    return e1.map((x, i) => 2 * x - e2[i]);
  }),
  maOverlay('tema', 'Triple EMA', 'TEMA = 3·(EMA1 − EMA2) + EMA3, EMAk = EMA of EMA(k−1).', '#2196F3', (s, n) => {
    const e1 = ema(s, n);
    const e2 = ema(e1, n);
    const e3 = ema(e2, n);
    return e1.map((x, i) => 3 * (x - e2[i]) + e3[i]);
  }),
  {
    id: 'kama',
    name: 'Kaufman Adaptive Moving Average',
    short: 'KAMA',
    category: 'Trend',
    placement: 'overlay',
    doc: 'ER = |src − src[len]| / Σ|Δsrc|(len); sc = (ER·(2/(fast+1) − 2/(slow+1)) + 2/(slow+1))²; KAMA = KAMA[1] + sc·(src − KAMA[1]).',
    inputs: [int('length', 'Length', 10), int('fast', 'Fast length', 2), int('slow', 'Slow length', 30), srcIn()],
    outputs: [line('ma', 'KAMA', '#FF9800', 1)],
    compute: (d, p) => {
      const s = sourceOf(d, p.source);
      const len = N(p, 'length');
      const fsc = 2 / (N(p, 'fast') + 1);
      const ssc = 2 / (N(p, 'slow') + 1);
      const noise = sum(
        change(s).map((x) => Math.abs(x)),
        len,
      );
      const out = NaNs(s.length);
      let prev = NaN;
      for (let i = len; i < s.length; i++) {
        if (!ok(noise[i])) continue;
        const er = noise[i] === 0 ? 0 : Math.abs(s[i] - s[i - len]) / noise[i];
        const sc = (er * (fsc - ssc) + ssc) ** 2;
        const base = ok(prev) ? prev : s[i];
        prev = base + sc * (s[i] - base);
        out[i] = prev;
      }
      return { ma: out };
    },
  },
  {
    id: 'alma',
    name: 'Arnaud Legoux Moving Average',
    short: 'ALMA',
    category: 'Trend',
    placement: 'overlay',
    doc: 'm = offset·(len−1), s = len/σ; w_k = exp(−(k−m)²/(2s²)) for k = 0 (oldest)…len−1; ALMA = Σ w_k·src / Σ w_k.',
    inputs: [int('length', 'Window size', 9), flt('offset', 'Offset', 0.85, 0, 1, 0.01), flt('sigma', 'Sigma', 6, 0.1, 50), srcIn()],
    outputs: [line('ma', 'ALMA', BLUE, 1)],
    compute: (d, p) => ({ ma: alma(sourceOf(d, p.source), N(p, 'length'), N(p, 'offset'), N(p, 'sigma')) }),
  },
  {
    id: 'vwap',
    name: 'VWAP (daily)',
    short: 'VWAP',
    category: 'Trend',
    placement: 'overlay',
    doc: 'VWAP = Σ(hlc3·vol)/Σvol, reset at each UTC day; bands = VWAP ± k·σ (volume-weighted).',
    inputs: [flt('mult', 'Band multiplier', 1, 0, 10)],
    outputs: [line('vwap', 'VWAP', '#2962FF', 1), line('upper', 'Upper', '#4CAF50', 1), line('lower', 'Lower', '#4CAF50', 1)],
    fills: [{ a: 'upper', b: 'lower', color: 'rgba(76,175,80,0.06)' }],
    compute: (d, p) => {
      const r = sessionVwap(sourceOf(d, 'hlc3'), d.volume, d.time.map(dayOf), N(p, 'mult'));
      return { vwap: r.vwap, upper: r.upper, lower: r.lower };
    },
  },
  {
    id: 'supertrend',
    name: 'SuperTrend',
    short: 'ST',
    category: 'Trend',
    placement: 'overlay',
    doc: 'hl2 ± factor·ATR(Wilder); bands ratchet while price stays on their side; trend flips when close crosses the opposite band.',
    inputs: [int('period', 'ATR length', 10), flt('factor', 'Factor', 3, 0.1, 20)],
    outputs: [line('up', 'Up trend', GREEN, 2), line('dn', 'Down trend', RED, 2), { ...line('dir', 'Direction', GREY), hidden: true }],
    compute: (d, p) => {
      const s = supertrend(d, N(p, 'factor'), N(p, 'period'));
      return { up: s.up, dn: s.dn, dir: s.dir };
    },
  },
  {
    id: 'psar',
    name: 'Parabolic SAR',
    short: 'SAR',
    category: 'Trend',
    placement: 'overlay',
    doc: "Wilder's SAR: SAR += AF·(EP − SAR); AF starts at `start`, +`increment` on each new extreme, capped at `max`; flips when price crosses SAR.",
    inputs: [flt('start', 'Start', 0.02, 0.001, 1, 0.001), flt('inc', 'Increment', 0.02, 0.001, 1, 0.001), flt('max', 'Max value', 0.2, 0.01, 1, 0.01)],
    outputs: [{ id: 'sar', title: 'SAR', kind: 'dots', color: BLUE, width: 2 }],
    compute: (d, p) => ({ sar: psar(d, N(p, 'start'), N(p, 'inc'), N(p, 'max')) }),
  },
  {
    id: 'ichimoku',
    name: 'Ichimoku Cloud',
    short: 'Ichimoku',
    category: 'Trend',
    placement: 'overlay',
    doc: 'Conversion = Donchian mid(9), Base = mid(26), Lead A = (Conv+Base)/2 and Lead B = mid(52) plotted displacement−1 bars ahead, Lagging = close plotted displacement−1 bars back.',
    inputs: [int('conv', 'Conversion line length', 9), int('base', 'Base line length', 26), int('span2', 'Leading span B length', 52), int('disp', 'Lagging span / displacement', 26)],
    outputs: [
      line('conv', 'Conversion line', BLUE),
      line('base', 'Base line', '#B71C1C'),
      line('lagging', 'Lagging span', '#43A047', 1, { offset: (p) => -N(p, 'disp') + 1 }),
      line('spanA', 'Leading span A', '#A5D6A7', 1, { offset: (p) => N(p, 'disp') - 1 }),
      line('spanB', 'Leading span B', '#EF9A9A', 1, { offset: (p) => N(p, 'disp') - 1 }),
    ],
    fills: [{ a: 'spanA', b: 'spanB', color: 'rgba(67,160,71,0.12)', colorDown: 'rgba(244,67,54,0.12)' }],
    compute: (d, p) => ichimoku(d, N(p, 'conv'), N(p, 'base'), N(p, 'span2')) as unknown as SeriesOut,
  },
  {
    id: 'pivots',
    name: 'Pivot Points Standard (daily)',
    short: 'Pivots',
    category: 'Trend',
    placement: 'overlay',
    doc: 'From the previous UTC day H/L/C. Traditional: P=(H+L+C)/3, R1=2P−L, S1=2P−H, R2=P+(H−L), S2=P−(H−L), R3=2P+(H−2L), S3=2P−(2H−L). Fibonacci: P±0.382/0.618/1·(H−L). Camarilla: C±1.1(H−L)/12,/6,/4,/2.',
    inputs: [sel('kind', 'Type', ['Traditional', 'Fibonacci', 'Camarilla'])],
    outputs: [
      { id: 'P', title: 'P', kind: 'step', color: '#FF9800', width: 1 },
      ...['R1', 'R2', 'R3', 'R4'].map((k) => ({ id: k, title: k, kind: 'step' as const, color: RED, width: 1 })),
      ...['S1', 'S2', 'S3', 'S4'].map((k) => ({ id: k, title: k, kind: 'step' as const, color: GREEN, width: 1 })),
    ],
    compute: (d, p) => pivots(d, p.kind as PivotKind),
  },
  {
    id: 'zigzag',
    name: 'ZigZag',
    short: 'ZZ',
    category: 'Trend',
    placement: 'overlay',
    repaints: true,
    doc: 'Connects swing highs/lows separated by a reversal of at least `deviation`% (high/low based). The last leg is provisional and repaints.',
    inputs: [flt('dev', 'Price deviation %', 5, 0.01, 100, 0.01), int('depth', 'Depth', 10)],
    outputs: [line('zz', 'ZigZag', '#2962FF', 2, { connect: true })],
    compute: (d, p) => ({ zz: zigzag(d, N(p, 'dev'), N(p, 'depth')) }),
  },
  {
    id: 'linreg',
    name: 'Linear Regression Channel',
    short: 'LinReg',
    category: 'Trend',
    placement: 'overlay',
    draw: 'linregChannel',
    repaints: true,
    doc: 'Least-squares line over the last `length` bars; channel = line ± k·σ(residuals, divisor len−1). Series are rolling end-point values; the drawn channel segment covers the last `length` bars (repaints like TradingView).',
    inputs: [int('length', 'Count', 100, 2, 2000), flt('dev', 'Deviation', 2, 0, 10), srcIn()],
    outputs: [line('mid', 'Linreg', '#2962FF', 1), line('upper', 'Upper', RED, 1), line('lower', 'Lower', GREEN, 1), { ...line('slope', 'Slope', GREY), hidden: true }],
    compute: (d, p) => {
      const r = linreg(sourceOf(d, p.source), N(p, 'length'));
      const k = N(p, 'dev');
      return { mid: r.mid, upper: r.mid.map((m, i) => m + k * r.dev[i]), lower: r.mid.map((m, i) => m - k * r.dev[i]), slope: r.slope };
    },
  },
  {
    id: 'adx',
    name: 'Directional Movement Index (ADX/DMI)',
    short: 'DMI',
    category: 'Trend',
    placement: 'pane',
    doc: '+DM = Δhigh if > −Δlow and > 0; −DM likewise. +DI = 100·RMA(+DM)/RMA(TR), −DI likewise; DX = |+DI − −DI|/(+DI + −DI); ADX = 100·RMA(DX, adx smoothing).',
    inputs: [int('len', 'DI length', 14), int('adxLen', 'ADX smoothing', 14)],
    outputs: [line('adx', 'ADX', '#FF5252', 2), line('plus', '+DI', BLUE), line('minus', '−DI', ORANGE)],
    levels: [lvl(25), lvl(20)],
    compute: (d, p) => dmi(d, N(p, 'len'), N(p, 'adxLen')),
  },
  {
    id: 'aroon',
    name: 'Aroon',
    short: 'Aroon',
    category: 'Trend',
    placement: 'pane',
    doc: 'Up = 100·(len − bars since highest high in len+1 bars)/len; Down likewise with the lowest low.',
    inputs: [int('length', 'Length', 14)],
    outputs: [line('up', 'Aroon Up', ORANGE), line('down', 'Aroon Down', BLUE)],
    range: [0, 100],
    levels: [lvl(70), lvl(30)],
    compute: (d, p) => {
      const len = N(p, 'length');
      const n = d.close.length;
      const up = NaNs(n);
      const down = NaNs(n);
      for (let i = len; i < n; i++) {
        let hi = i;
        let lo = i;
        for (let k = i - 1; k >= i - len; k--) {
          if (d.high[k] > d.high[hi]) hi = k;
          if (d.low[k] < d.low[lo]) lo = k;
        }
        up[i] = (100 * (len - (i - hi))) / len;
        down[i] = (100 * (len - (i - lo))) / len;
      }
      return { up, down };
    },
  },
  {
    id: 'vortex',
    name: 'Vortex Indicator',
    short: 'VI',
    category: 'Trend',
    placement: 'pane',
    doc: 'VI+ = Σ|high − low[1]| / ΣTR, VI− = Σ|low − high[1]| / ΣTR over `length` bars.',
    inputs: [int('length', 'Length', 14, 2)],
    outputs: [line('plus', 'VI +', BLUE), line('minus', 'VI −', '#E91E63')],
    levels: [lvl(1)],
    compute: (d, p) => {
      const len = N(p, 'length');
      const vmp = sum(
        d.high.map((h, i) => (i ? Math.abs(h - d.low[i - 1]) : NaN)),
        len,
      );
      const vmm = sum(
        d.low.map((l, i) => (i ? Math.abs(l - d.high[i - 1]) : NaN)),
        len,
      );
      const str = sum(trueRange(d, true), len);
      // ΣTR = 0 (flat window after a gap) leaves VI undefined: na, not ±Infinity.
      return { plus: vmp.map((x, i) => (str[i] === 0 ? NaN : x / str[i])), minus: vmm.map((x, i) => (str[i] === 0 ? NaN : x / str[i])) };
    },
  },

  // ─── Volatility ───
  {
    id: 'bb',
    name: 'Bollinger Bands',
    short: 'BB',
    category: 'Volatility',
    placement: 'overlay',
    doc: 'Basis = SMA(src, len); bands = basis ± mult·stdev(src, len) (population σ).',
    inputs: [int('length', 'Length', 20), flt('mult', 'StdDev', 2, 0.001, 50), srcIn()],
    outputs: [line('basis', 'Basis', '#2962FF'), line('upper', 'Upper', '#F23645'), line('lower', 'Lower', '#089981')],
    fills: [{ a: 'upper', b: 'lower', color: 'rgba(33,150,243,0.06)' }],
    compute: (d, p) => {
      const s = sourceOf(d, p.source);
      const len = N(p, 'length');
      const basis = sma(s, len);
      const dev = stdev(s, len);
      const m = N(p, 'mult');
      return { basis, upper: basis.map((b, i) => b + m * dev[i]), lower: basis.map((b, i) => b - m * dev[i]) };
    },
  },
  {
    id: 'keltner',
    name: 'Keltner Channels',
    short: 'KC',
    category: 'Volatility',
    placement: 'overlay',
    doc: 'Basis = EMA(src, len) (or SMA); bands = basis ± mult·ATR(atr length) (TradingView default band style "Average True Range").',
    inputs: [int('length', 'Length', 20), flt('mult', 'Multiplier', 2, 0.01, 50), int('atrLen', 'ATR length', 10), { id: 'exp', label: 'Use exponential MA', type: 'bool', default: true }, srcIn()],
    outputs: [line('basis', 'Basis', '#2962FF'), line('upper', 'Upper', '#2962FF'), line('lower', 'Lower', '#2962FF')],
    fills: [{ a: 'upper', b: 'lower', color: 'rgba(33,150,243,0.05)' }],
    compute: (d, p) => {
      const s = sourceOf(d, p.source);
      const basis = p.exp ? ema(s, N(p, 'length')) : sma(s, N(p, 'length'));
      const a = atr(d, N(p, 'atrLen'));
      const m = N(p, 'mult');
      return { basis, upper: basis.map((b, i) => b + m * a[i]), lower: basis.map((b, i) => b - m * a[i]) };
    },
  },
  {
    id: 'donchian',
    name: 'Donchian Channels',
    short: 'DC',
    category: 'Volatility',
    placement: 'overlay',
    doc: 'Upper = highest high(len), Lower = lowest low(len), Basis = average of both.',
    inputs: [int('length', 'Length', 20)],
    outputs: [line('basis', 'Basis', '#FF6D00'), line('upper', 'Upper', BLUE), line('lower', 'Lower', BLUE)],
    fills: [{ a: 'upper', b: 'lower', color: 'rgba(33,150,243,0.05)' }],
    compute: (d, p) => {
      const u = highest(d.high, N(p, 'length'));
      const l = lowest(d.low, N(p, 'length'));
      return { basis: u.map((x, i) => (x + l[i]) / 2), upper: u, lower: l };
    },
  },
  {
    id: 'envelope',
    name: 'Envelope',
    short: 'Env',
    category: 'Volatility',
    placement: 'overlay',
    doc: 'Basis = SMA (or EMA)(src, len); bands = basis·(1 ± percent/100).',
    inputs: [int('length', 'Length', 20), flt('pct', 'Percent', 10, 0, 100), { id: 'exp', label: 'Exponential', type: 'bool', default: false }, srcIn()],
    outputs: [line('basis', 'Basis', '#FF6D00'), line('upper', 'Upper', BLUE), line('lower', 'Lower', BLUE)],
    fills: [{ a: 'upper', b: 'lower', color: 'rgba(33,150,243,0.05)' }],
    compute: (d, p) => {
      const s = sourceOf(d, p.source);
      const b = p.exp ? ema(s, N(p, 'length')) : sma(s, N(p, 'length'));
      const k = N(p, 'pct') / 100;
      return { basis: b, upper: b.map((x) => x * (1 + k)), lower: b.map((x) => x * (1 - k)) };
    },
  },
  {
    id: 'atr',
    name: 'Average True Range',
    short: 'ATR',
    category: 'Volatility',
    placement: 'pane',
    doc: 'TR = max(high−low, |high−close[1]|, |low−close[1]|) (high−low on bar 0); ATR = RMA(TR, len) by default (Wilder).',
    inputs: [int('length', 'Length', 14), sel('smoothing', 'Smoothing', ['RMA', 'SMA', 'EMA', 'WMA'])],
    outputs: [line('atr', 'ATR', '#B71C1C')],
    compute: (d, p) => ({ atr: maBy(String(p.smoothing), trueRange(d, true), N(p, 'length')) }),
  },
  {
    id: 'stdev',
    name: 'Standard Deviation',
    short: 'StdDev',
    category: 'Volatility',
    placement: 'pane',
    doc: 'Population standard deviation of src over `length` bars (Pine ta.stdev).',
    inputs: [int('length', 'Length', 20), srcIn()],
    outputs: [line('sd', 'StdDev', BLUE)],
    compute: (d, p) => ({ sd: stdev(sourceOf(d, p.source), N(p, 'length')) }),
  },
  {
    id: 'hv',
    name: 'Historical Volatility',
    short: 'HV',
    category: 'Volatility',
    placement: 'pane',
    doc: 'HV = 100·stdev(ln(close/close[1]), len)·√(annual/per) — TradingView uses annual=365, per=1 on intraday/daily.',
    inputs: [int('length', 'Length', 10), int('annual', 'Periods per year', 365, 1, 100000), int('per', 'Per', 1, 1, 7)],
    outputs: [line('hv', 'HV', BLUE)],
    compute: (d, p) => {
      const r = d.close.map((c, i) => (i ? Math.log(c / d.close[i - 1]) : NaN));
      const k = Math.sqrt(N(p, 'annual') / N(p, 'per'));
      return { hv: stdev(r, N(p, 'length')).map((x) => 100 * x * k) };
    },
  },
  {
    id: 'chop',
    name: 'Choppiness Index',
    short: 'CHOP',
    category: 'Volatility',
    placement: 'pane',
    doc: 'CHOP = 100·log10(ΣATR(1)(len) / (highest(len) − lowest(len))) / log10(len).',
    inputs: [int('length', 'Length', 14, 2)],
    outputs: [line('chop', 'CHOP', BLUE)],
    range: [0, 100],
    levels: [lvl(61.8), lvl(38.2)],
    compute: (d, p) => {
      const len = N(p, 'length');
      const s = sum(trueRange(d, true), len);
      const h = highest(d.high, len);
      const l = lowest(d.low, len);
      return { chop: s.map((x, i) => (h[i] - l[i] === 0 ? NaN : (100 * Math.log10(x / (h[i] - l[i]))) / Math.log10(len))) };
    },
  },
  {
    id: 'massindex',
    name: 'Mass Index',
    short: 'MI',
    category: 'Volatility',
    placement: 'pane',
    doc: 'MI = Σ(len) EMA(high−low, 9) / EMA(EMA(high−low, 9), 9).',
    inputs: [int('length', 'Length', 10)],
    outputs: [line('mi', 'Mass Index', BLUE)],
    levels: [lvl(27), lvl(26.5)],
    compute: (d, p) => {
      const span = d.high.map((h, i) => h - d.low[i]);
      const e1 = ema(span, 9);
      const e2 = ema(e1, 9);
      return { mi: sum(
        e1.map((x, i) => x / e2[i]),
        N(p, 'length'),
      ) };
    },
  },

  {
    id: 'harVol',
    name: 'HAR Volatility Forecast',
    short: 'HAR vol',
    category: 'Volatility',
    placement: 'pane',
    doc:
      'Djanga, Cucuringu & Zhang (SSRN 5048674): Garman–Klass variance per bar; HAR ridge regression of the next-h-bar variance on mean variance over several look-backs, refit on a rolling window with no look-ahead. Lines are annualised vol %. Dots mark |forecast − current| / current between the min and max filter (green = expansion expected, red = contraction). The paper filters against option-implied vol; here it is realised vol (proxy).',
    inputs: [
      sel('lags', 'HAR lags (bars)', Object.keys(HAR_LAG_PRESETS)),
      int('horizon', 'Forecast horizon (bars)', 12, 1, 500),
      int('train', 'Training window (bars)', 1500, 100, 20000),
      int('retrain', 'Refit every (bars)', 24, 1, 2000),
      int('annDays', 'Days per year', 365, 200, 366),
      flt('dMin', 'Filter min', 0.1, 0, 5, 0.01),
      flt('dMax', 'Filter max', 5, 0.1, 50, 0.1),
    ],
    outputs: [
      line('rv', 'Realised vol %', BLUE, 1),
      line('fc', 'HAR forecast vol %', ORANGE, 2),
      { id: 'up', title: 'Expansion expected', kind: 'dots', color: GREEN, width: 3 },
      { id: 'dn', title: 'Contraction expected', kind: 'dots', color: RED, width: 3 },
    ],
    levels: [],
    fills: [],
    compute: (d, p) => {
      const r = harVol(d, {
        lags: HAR_LAG_PRESETS[String(p.lags)] ?? HAR_LAG_PRESETS[Object.keys(HAR_LAG_PRESETS)[0]],
        horizon: N(p, 'horizon'),
        train: N(p, 'train'),
        retrain: N(p, 'retrain'),
        annDays: N(p, 'annDays'),
        dMin: N(p, 'dMin'),
        dMax: N(p, 'dMax'),
      });
      return {
        rv: r.rv,
        fc: r.fc,
        up: r.signal.map((s, i) => (s > 0 && r.signal[i - 1] <= 0 ? r.fc[i] : NaN)),
        dn: r.signal.map((s, i) => (s < 0 && r.signal[i - 1] >= 0 ? r.fc[i] : NaN)),
      };
    },
  },

  // ─── Momentum ───
  {
    id: 'rsi',
    name: 'Relative Strength Index',
    short: 'RSI',
    category: 'Momentum',
    placement: 'pane',
    doc: 'RSI = 100 − 100/(1 + RMA(gain, len)/RMA(loss, len)) (Wilder smoothing); optional SMA of RSI.',
    inputs: [int('length', 'Length', 14), srcIn(), int('maLen', 'MA length', 14)],
    outputs: [line('rsi', 'RSI', PURPLE, 1), { ...line('ma', 'RSI-based MA', '#FDD835'), hidden: true }],
    range: [0, 100],
    levels: [lvl(70), lvl(50, '#787B8680'), lvl(30)],
    fills: [],
    compute: (d, p) => {
      const r = rsi(sourceOf(d, p.source), N(p, 'length'));
      return { rsi: r, ma: sma(r, N(p, 'maLen')) };
    },
  },
  {
    id: 'stoch',
    name: 'Stochastic',
    short: 'Stoch',
    category: 'Momentum',
    placement: 'pane',
    doc: '%K = SMA(100·(close − lowest low)/(highest high − lowest low), smoothK); %D = SMA(%K, smoothD).',
    inputs: [int('k', '%K length', 14), int('smoothK', '%K smoothing', 3), int('dLen', '%D smoothing', 3)],
    outputs: [line('k', '%K', BLUE), line('d', '%D', ORANGE)],
    range: [0, 100],
    levels: [lvl(80), lvl(50, '#787B8680'), lvl(20)],
    compute: (d, p) => {
      const k = sma(stoch(d.close, d.high, d.low, N(p, 'k')), N(p, 'smoothK'));
      return { k, d: sma(k, N(p, 'dLen')) };
    },
  },
  {
    id: 'stochrsi',
    name: 'Stochastic RSI',
    short: 'StochRSI',
    category: 'Momentum',
    placement: 'pane',
    doc: 'K = SMA(stoch(RSI, RSI, RSI, stoch len), smoothK); D = SMA(K, smoothD).',
    inputs: [int('smoothK', 'K', 3), int('smoothD', 'D', 3), int('rsiLen', 'RSI length', 14), int('stochLen', 'Stochastic length', 14), srcIn()],
    outputs: [line('k', 'K', BLUE), line('d', 'D', ORANGE)],
    range: [0, 100],
    levels: [lvl(80), lvl(50, '#787B8680'), lvl(20)],
    compute: (d, p) => {
      const r = rsi(sourceOf(d, p.source), N(p, 'rsiLen'));
      const k = sma(stoch(r, r, r, N(p, 'stochLen')), N(p, 'smoothK'));
      return { k, d: sma(k, N(p, 'smoothD')) };
    },
  },
  {
    id: 'macd',
    name: 'MACD',
    short: 'MACD',
    category: 'Momentum',
    placement: 'pane',
    doc: 'MACD = EMA(src, fast) − EMA(src, slow); Signal = EMA(MACD, signal); Histogram = MACD − Signal.',
    inputs: [int('fast', 'Fast length', 12), int('slow', 'Slow length', 26), int('signal', 'Signal smoothing', 9), srcIn(), sel('osc', 'Oscillator MA type', ['EMA', 'SMA']), sel('sig', 'Signal MA type', ['EMA', 'SMA'])],
    outputs: [hist('hist', 'Histogram', '#26A69A', '#FF5252', 'macd'), line('macd', 'MACD', BLUE), line('signal', 'Signal', ORANGE)],
    levels: [lvl(0, '#787B8680')],
    compute: (d, p) => {
      const s = sourceOf(d, p.source);
      const f = maBy(String(p.osc), s, N(p, 'fast'));
      const sl = maBy(String(p.osc), s, N(p, 'slow'));
      const macd = f.map((x, i) => x - sl[i]);
      const signal = maBy(String(p.sig), macd, N(p, 'signal'));
      return { macd, signal, hist: macd.map((x, i) => x - signal[i]) };
    },
  },
  {
    id: 'cci',
    name: 'Commodity Channel Index',
    short: 'CCI',
    category: 'Momentum',
    placement: 'pane',
    doc: 'CCI = (src − SMA(src, len)) / (0.015·meanDeviation(src, len)), src = hlc3.',
    inputs: [int('length', 'Length', 20), srcIn('hlc3')],
    outputs: [line('cci', 'CCI', BLUE)],
    levels: [lvl(100), lvl(0, '#787B8680'), lvl(-100)],
    compute: (d, p) => {
      const s = sourceOf(d, p.source);
      const m = sma(s, N(p, 'length'));
      const dv = meanDev(s, N(p, 'length'));
      return { cci: s.map((x, i) => (dv[i] === 0 ? NaN : (x - m[i]) / (0.015 * dv[i]))) };
    },
  },
  {
    id: 'willr',
    name: 'Williams %R',
    short: '%R',
    category: 'Momentum',
    placement: 'pane',
    doc: '%R = 100·(close − highest high)/(highest high − lowest low).',
    inputs: [int('length', 'Length', 14)],
    outputs: [line('r', '%R', PURPLE)],
    range: [-100, 0],
    levels: [lvl(-20), lvl(-50, '#787B8680'), lvl(-80)],
    compute: (d, p) => {
      const h = highest(d.high, N(p, 'length'));
      const l = lowest(d.low, N(p, 'length'));
      return { r: d.close.map((c, i) => (h[i] - l[i] === 0 ? NaN : (100 * (c - h[i])) / (h[i] - l[i]))) };
    },
  },
  {
    id: 'roc',
    name: 'Rate Of Change',
    short: 'ROC',
    category: 'Momentum',
    placement: 'pane',
    doc: 'ROC = 100·(src − src[len])/src[len].',
    inputs: [int('length', 'Length', 9), srcIn()],
    outputs: [line('roc', 'ROC', BLUE)],
    levels: [lvl(0, '#787B8680')],
    compute: (d, p) => ({ roc: roc(sourceOf(d, p.source), N(p, 'length')) }),
  },
  {
    id: 'confluence4',
    name: 'Zero-Loop 4-in-1 Confluence Suite [Pineify]',
    short: '4-in-1 Confluence',
    category: 'Trend',
    placement: 'overlay',
    doc: 'Dual EMA ribbon + Bollinger bands with Keltner squeeze + ATR trailing line (ta.supertrend) + RSI / relative volume, scored 0–4 each way. BULL / BEAR marks the bar the score first reaches the minimum (on closed bars when "confirmed bar close" is on). Squeeze = BB inside KC (BB basis ± ATR(BB length)·KC mult): amber channel fill. HUD shows the live state. Port of the Pine v6 script by Pineify (MPL-2.0).',
    inputs: [
      { id: 'showEma', label: 'Show EMA ribbon', type: 'bool', default: true },
      int('emaFastLen', 'Fast EMA length', 21, 2, 200),
      int('emaSlowLen', 'Slow EMA length', 55, 5, 500),
      { id: 'showEmaFill', label: 'Fill EMA ribbon cloud', type: 'bool', default: true },
      { id: 'showBb', label: 'Show Bollinger bands', type: 'bool', default: true },
      int('bbLen', 'BB / KC length', 20, 5, 200),
      flt('bbMult', 'BB stdDev multiplier', 2, 0.5, 5, 0.1),
      flt('kcMult', 'Squeeze Keltner multiplier', 1.5, 0.5, 5, 0.1),
      { id: 'showSt', label: 'Show ATR trailing line', type: 'bool', default: true },
      int('stAtrLen', 'ATR period', 10, 2, 100),
      flt('stFactor', 'ATR multiplier', 3, 0.5, 10, 0.1),
      { id: 'showSignals', label: 'Show confluence signal markers', type: 'bool', default: true },
      int('rsiLen', 'RSI length', 14, 2, 100),
      int('rsiBullLvl', 'RSI bull threshold', 52, 40, 75),
      int('rsiBearLvl', 'RSI bear threshold', 48, 25, 60),
      int('volLen', 'Volume SMA length', 20, 5, 200),
      flt('volMult', 'Relative volume threshold', 1, 0.2, 5, 0.1),
      int('minScore', 'Minimum confluence score (1–4)', 3, 1, 4),
      { id: 'confirmClose', label: 'Trigger signals on confirmed bar close only', type: 'bool', default: true },
      { id: 'showHud', label: 'Show compact HUD table', type: 'bool', default: true },
      { id: 'hudPos', label: 'HUD corner', type: 'select', default: 'Top Right', options: ['Top Right', 'Bottom Right', 'Top Left', 'Bottom Left'] },
    ],
    outputs: [
      line('emaFast', 'Fast EMA', 'rgba(59,130,246,0.9)', 2),
      line('emaSlow', 'Slow EMA', 'rgba(245,158,11,0.9)', 2),
      line('bbUpper', 'BB upper', 'rgba(45,212,191,0.55)', 1),
      line('bbMid', 'BB basis', 'rgba(148,163,184,0.4)', 1),
      line('bbLower', 'BB lower', 'rgba(45,212,191,0.55)', 1),
      line('stUp', 'ATR trailing support', 'rgb(16,185,129)', 2),
      line('stDn', 'ATR trailing resistance', 'rgb(244,63,94)', 2),
      // Edges of the ribbon cloud (drawn invisible): NaN when the ribbon or its fill is off, so the cloud goes too.
      line('cloudA', 'Ribbon cloud edge (fast)', 'rgba(0,0,0,0)', 1),
      line('cloudB', 'Ribbon cloud edge (slow)', 'rgba(0,0,0,0)', 1),
      ...['bullSig', 'bearSig', 'bullScore', 'bearScore', 'squeeze', 'sqRelease', 'stFlip', 'emaCross', 'rsi', 'relVol'].map((id) => ({ ...line(id, id, GREY), hidden: true })),
    ],
    fills: [{ a: 'cloudA', b: 'cloudB', color: 'rgba(16,185,129,0.14)', colorDown: 'rgba(244,63,94,0.14)' }],
    drawAfter: 'confluence4',
    compute: (d, p) => {
      const r = confluence4(d, {
        emaFastLen: N(p, 'emaFastLen'),
        emaSlowLen: N(p, 'emaSlowLen'),
        bbLen: N(p, 'bbLen'),
        bbMult: N(p, 'bbMult'),
        kcMult: N(p, 'kcMult'),
        stAtrLen: N(p, 'stAtrLen'),
        stFactor: N(p, 'stFactor'),
        rsiLen: N(p, 'rsiLen'),
        rsiBullLvl: N(p, 'rsiBullLvl'),
        rsiBearLvl: N(p, 'rsiBearLvl'),
        volLen: N(p, 'volLen'),
        volMult: N(p, 'volMult'),
        minScore: N(p, 'minScore'),
        confirmClose: p.confirmClose !== false,
      });
      const hide = (on: unknown, ids: string[]) => {
        if (on === false) for (const k of ids) r[k] = r[k].map(() => NaN);
      };
      // Pine draws the cloud only when both the ribbon and its fill are on: the fill needs the lines.
      const cloud = p.showEma !== false && p.showEmaFill !== false;
      r.cloudA = cloud ? r.emaFast : NaNs(d.close.length);
      r.cloudB = cloud ? r.emaSlow : NaNs(d.close.length);
      hide(p.showEma, ['emaFast', 'emaSlow']);
      hide(p.showBb, ['bbUpper', 'bbMid', 'bbLower']);
      hide(p.showSt, ['stUp', 'stDn']);
      return r;
    },
  },
  {
    id: 'rocSignals',
    name: 'Rate of Change — Signals',
    short: 'ROC±',
    category: 'Momentum',
    placement: 'pane',
    doc:
      'ROC = 100·(src − src[len])/src[len]: above 0 = bullish momentum, below 0 = bearish; rising / falling = the trend gaining strength. ' +
      'Green dot = ROC crosses above 0 (buy), red dot = crosses below 0 (sell). Overbought / oversold: ROC beyond the band — adaptive (mean ± k·σ of ROC over the lookback) or a fixed ±% level. ' +
      'Divergence (dot on the bar that confirms the pivot): price higher high + ROC lower high = bearish (orange); price lower low + ROC higher low = bullish (aqua). ' +
      'Length 9 = more sensitive, 25 = more stable (12 / 14 in between). Whipsaws in ranging markets — use it with trend / structure tools. ' +
      'Idle candles (high = low, no volume — a 24/7 feed while the market is shut, e.g. weekends) are skipped: no ROC is drawn on them and Length counts trading candles (turn off for the plain TradingView ROC over every candle).',
    inputs: [
      int('length', 'Length (9 · 12 · 14 · 25)', 12),
      srcIn(),
      sel('obos', 'Overbought / oversold', ['Adaptive ±σ', 'Fixed %', 'Off']),
      int('bandLen', 'Adaptive: σ lookback', 100, 10, 1000),
      flt('bandK', 'Adaptive: σ multiplier', 2, 0.5, 5, 0.1),
      flt('fixed', 'Fixed level ± %', 5, 0.01, 100, 0.05),
      int('divLen', 'Divergence pivot length', 5, 2, 50),
      { id: 'skipIdle', label: 'Skip idle candles (market shut: high = low, no volume)', type: 'bool', default: true },
    ],
    outputs: [
      line('roc', 'ROC', BLUE, 2),
      line('upper', 'Overbought', RED, 1),
      line('lower', 'Oversold', GREEN, 1),
      { id: 'buy', title: 'Cross above 0 (buy)', kind: 'dots', color: GREEN, width: 3 },
      { id: 'sell', title: 'Cross below 0 (sell)', kind: 'dots', color: RED, width: 3 },
      { id: 'bullDiv', title: 'Bullish divergence', kind: 'dots', color: '#00BCD4', width: 4 },
      { id: 'bearDiv', title: 'Bearish divergence', kind: 'dots', color: ORANGE, width: 4 },
      { id: 'signal', title: 'Signal (+1 / −1)', kind: 'line', color: GREY, hidden: true },
    ],
    levels: [lvl(0, '#787B86B0')],
    compute: (d, p) =>
      rocSignals(
        sourceOf(d, p.source),
        d.high,
        d.low,
        N(p, 'length'),
        {
          obos: (String(p.obos) as 'Adaptive ±σ' | 'Fixed %' | 'Off') ?? 'Adaptive ±σ',
          bandLen: N(p, 'bandLen'),
          bandK: N(p, 'bandK'),
          fixed: N(p, 'fixed'),
          divLen: N(p, 'divLen'),
        },
        p.skipIdle === false ? undefined : d.volume,
      ),
  },
  {
    id: 'doubleRsi',
    name: 'Double RSI — Direction + Timing',
    short: 'DRSI',
    category: 'Momentum',
    placement: 'pane',
    doc:
      'Two RSIs on one pane, "direction first, entry second" (not a cross setup). Yellow RSI 14 = direction: above 50 + the range band → bullish, buys only; below 50 − band → bearish, sells only; inside the band → range, no trade (the bias must hold N bars). ' +
      'Red RSI 8 = timing: in a bullish bias, wait for red to dip below 50 (to ≤ the depth) while yellow holds above 50, then BUY when red crosses back above 50 (Turn: when red turns up while still below 50 — earlier, more false signals). Sells mirror it. One signal per pullback. ' +
      'Green / red dots = buy / sell signals; SL beyond the pullback extreme + ATR buffer, TP fixed R / prior swing / RSI exit (drawn on the price chart with "Double RSI" in Indicators & Strategies). Optional HTF bias (chart candles resampled) and London + New York hours.',
    inputs: [
      int('slowLen', 'Yellow RSI length (direction)', 14, 2, 200),
      int('fastLen', 'Red RSI length (timing)', 8, 2, 200),
      flt('rangeBuf', 'Range band ± around 50 (no trade)', 3, 0, 20, 0.5),
      int('biasBars', 'Bias must hold … bars', 3, 1, 50),
      int('pbLookback', 'Pullback started within … bars', 10, 1, 200),
      flt('pbDepth', 'Pullback depth: red ≤ this (buys) / ≥ 100 − this (sells)', 45, 0, 50, 1),
      sel('trigger', 'Trigger', ['Cross 50', 'Turn (earlier)']),
      { id: 'candleColor', label: 'Trigger candle must close in the trade direction', type: 'bool', default: false },
      sel('tp', 'Target', ['Fixed R', 'Prior swing', 'RSI exit']),
      flt('rr', 'R multiple', 2, 0.5, 10, 0.25),
      flt('slAtr', 'SL buffer beyond the pullback (× ATR)', 0.2, 0, 5, 0.05),
      int('htfMin', 'HTF bias from … minutes (0 = off; 15 on a 5m chart)', 0, 0, 1440),
      { id: 'sessions', label: 'Only London + New York (07–21 UTC)', type: 'bool', default: false },
    ],
    outputs: [
      line('slow', 'RSI 14 — direction (yellow)', '#f5d742', 2),
      line('fast', 'RSI 8 — timing (red)', '#e8504a', 1),
      line('rbHi', 'Range band top', '#787B8655', 1),
      line('rbLo', 'Range band bottom', '#787B8655', 1),
      { id: 'buy', title: 'Buy signal', kind: 'dots', color: '#26a69a', width: 4 },
      { id: 'sell', title: 'Sell signal', kind: 'dots', color: '#ef5350', width: 4 },
      { id: 'bias', title: 'Bias (+1 / 0 / −1)', kind: 'line', color: GREY, hidden: true },
    ],
    fills: [{ a: 'rbHi', b: 'rbLo', color: '#787B8622' }],
    levels: [lvl(50, '#9E9E9E')],
    range: [0, 100],
    compute: (d, p) => {
      const n = d.close.length;
      const bars = d.close.map((c, i) => ({ t: d.time[i], o: d.open[i], h: d.high[i], l: d.low[i], c }));
      const prm = drsiParamsFromInputs(p);
      const r = runDoubleRsi(bars, prm);
      const buy = NaNs(n), sell = NaNs(n);
      for (const t of r.trades) (t.dir === 1 ? buy : sell)[t.i] = r.fast[t.i];
      return {
        slow: r.slow,
        fast: r.fast,
        rbHi: NaNs(n).map(() => 50 + prm.rangeBuf),
        rbLo: NaNs(n).map(() => 50 - prm.rangeBuf),
        buy,
        sell,
        bias: Array.from(r.bias),
      };
    },
  },
  {
    id: 'mom',
    name: 'Momentum',
    short: 'Mom',
    category: 'Momentum',
    placement: 'pane',
    doc: 'MOM = src − src[len].',
    inputs: [int('length', 'Length', 10), srcIn()],
    outputs: [line('mom', 'Momentum', BLUE)],
    levels: [lvl(0, '#787B8680')],
    compute: (d, p) => ({ mom: change(sourceOf(d, p.source), N(p, 'length')) }),
  },
  {
    id: 'uo',
    name: 'Ultimate Oscillator',
    short: 'UO',
    category: 'Momentum',
    placement: 'pane',
    doc: 'BP = close − min(low, close[1]); TR = max(high, close[1]) − min(low, close[1]); UO = 100·(4·avg7 + 2·avg14 + avg28)/7, avgN = ΣBP/ΣTR.',
    inputs: [int('fast', 'Fast length', 7), int('mid', 'Middle length', 14), int('slow', 'Slow length', 28)],
    outputs: [line('uo', 'UO', '#F44336')],
    range: [0, 100],
    levels: [lvl(70), lvl(30)],
    compute: (d, p) => {
      const n = d.close.length;
      const bp = NaNs(n);
      const tr = NaNs(n);
      for (let i = 1; i < n; i++) {
        const lo = Math.min(d.low[i], d.close[i - 1]);
        bp[i] = d.close[i] - lo;
        tr[i] = Math.max(d.high[i], d.close[i - 1]) - lo;
      }
      const avg = (len: number) => {
        const a = sum(bp, len);
        const b = sum(tr, len);
        return a.map((x, i) => x / b[i]);
      };
      const a1 = avg(N(p, 'fast'));
      const a2 = avg(N(p, 'mid'));
      const a3 = avg(N(p, 'slow'));
      return { uo: a1.map((x, i) => (100 * (4 * x + 2 * a2[i] + a3[i])) / 7) };
    },
  },
  {
    id: 'trix',
    name: 'TRIX',
    short: 'TRIX',
    category: 'Momentum',
    placement: 'pane',
    doc: 'TRIX = 10000·Δ EMA(EMA(EMA(ln close, len), len), len).',
    inputs: [int('length', 'Length', 18)],
    outputs: [line('trix', 'TRIX', '#F44336')],
    levels: [lvl(0, '#787B8680')],
    compute: (d, p) => {
      const len = N(p, 'length');
      const e = ema(ema(ema(d.close.map(Math.log), len), len), len);
      return { trix: change(e).map((x) => 10000 * x) };
    },
  },
  {
    id: 'tsi',
    name: 'True Strength Index',
    short: 'TSI',
    category: 'Momentum',
    placement: 'pane',
    doc: 'TSI = 100·EMA(EMA(Δclose, long), short) / EMA(EMA(|Δclose|, long), short); Signal = EMA(TSI, signal).',
    inputs: [int('long', 'Long length', 25), int('short', 'Short length', 13), int('signal', 'Signal length', 13)],
    outputs: [line('tsi', 'TSI', BLUE), line('signal', 'Signal', '#E91E63')],
    levels: [lvl(0, '#787B8680')],
    compute: (d, p) => {
      const pc = change(d.close);
      const ds = (s: number[]) => ema(ema(s, N(p, 'long')), N(p, 'short'));
      const a = ds(pc);
      const b = ds(pc.map((x) => Math.abs(x)));
      const tsi = a.map((x, i) => (b[i] === 0 ? NaN : (100 * x) / b[i]));
      return { tsi, signal: ema(tsi, N(p, 'signal')) };
    },
  },
  {
    id: 'ao',
    name: 'Awesome Oscillator',
    short: 'AO',
    category: 'Momentum',
    placement: 'pane',
    doc: 'AO = SMA(hl2, 5) − SMA(hl2, 34); green when rising vs the previous bar, red when falling.',
    inputs: [int('fast', 'Fast', 5), int('slow', 'Slow', 34)],
    outputs: [hist('ao', 'AO', '#089981', '#F23645', 'rising')],
    levels: [lvl(0, '#787B8680')],
    compute: (d, p) => {
      const hl2 = sourceOf(d, 'hl2');
      const a = sma(hl2, N(p, 'fast'));
      const b = sma(hl2, N(p, 'slow'));
      return { ao: a.map((x, i) => x - b[i]) };
    },
  },
  {
    id: 'elder',
    name: 'Elder Ray (Bull/Bear Power)',
    short: 'Elder',
    category: 'Momentum',
    placement: 'pane',
    doc: 'Bull Power = high − EMA(close, len); Bear Power = low − EMA(close, len).',
    inputs: [int('length', 'Length', 13)],
    outputs: [hist('bull', 'Bull power', '#26A69A', '#26A69A', 'single'), hist('bear', 'Bear power', '#EF5350', '#EF5350', 'single')],
    levels: [lvl(0, '#787B8680')],
    compute: (d, p) => {
      const e = ema(d.close, N(p, 'length'));
      return { bull: d.high.map((h, i) => h - e[i]), bear: d.low.map((l, i) => l - e[i]) };
    },
  },
  {
    id: 'fisher',
    name: 'Fisher Transform',
    short: 'Fisher',
    category: 'Momentum',
    placement: 'pane',
    doc: 'v = clamp(0.66·((hl2 − L)/(H − L) − 0.5) + 0.67·v[1], ±0.999) over highest/lowest hl2(len); Fisher = 0.5·ln((1+v)/(1−v)) + 0.5·Fisher[1]; Trigger = Fisher[1].',
    inputs: [int('length', 'Length', 9)],
    outputs: [line('fish', 'Fisher', BLUE), line('trigger', 'Trigger', ORANGE)],
    levels: [lvl(1.5), lvl(0.75), lvl(0, '#787B8680'), lvl(-0.75), lvl(-1.5)],
    compute: (d, p) => fisher(d, N(p, 'length')),
  },
  {
    id: 'coppock',
    name: 'Coppock Curve',
    short: 'Coppock',
    category: 'Momentum',
    placement: 'pane',
    doc: 'Coppock = WMA(ROC(close, long) + ROC(close, short), wma length).',
    inputs: [int('wma', 'WMA length', 10), int('long', 'Long RoC length', 14), int('short', 'Short RoC length', 11)],
    outputs: [line('cc', 'Coppock', BLUE)],
    levels: [lvl(0, '#787B8680')],
    compute: (d, p) => {
      const a = roc(d.close, N(p, 'long'));
      const b = roc(d.close, N(p, 'short'));
      return { cc: wma(
        a.map((x, i) => x + b[i]),
        N(p, 'wma'),
      ) };
    },
  },
  {
    id: 'kst',
    name: 'Know Sure Thing',
    short: 'KST',
    category: 'Momentum',
    placement: 'pane',
    doc: 'KST = SMA(ROC10,10) + 2·SMA(ROC15,10) + 3·SMA(ROC20,10) + 4·SMA(ROC30,15); Signal = SMA(KST, 9).',
    inputs: [int('r1', 'ROC length #1', 10), int('r2', 'ROC length #2', 15), int('r3', 'ROC length #3', 20), int('r4', 'ROC length #4', 30), int('s1', 'SMA length #1', 10), int('s2', 'SMA length #2', 10), int('s3', 'SMA length #3', 10), int('s4', 'SMA length #4', 15), int('sig', 'Signal length', 9)],
    outputs: [line('kst', 'KST', '#089981'), line('signal', 'Signal', '#F23645')],
    levels: [lvl(0, '#787B8680')],
    compute: (d, p) => {
      const sr = (r: string, s: string) => sma(roc(d.close, N(p, r)), N(p, s));
      const a = sr('r1', 's1');
      const b = sr('r2', 's2');
      const c = sr('r3', 's3');
      const e = sr('r4', 's4');
      const kst = a.map((x, i) => x + 2 * b[i] + 3 * c[i] + 4 * e[i]);
      return { kst, signal: sma(kst, N(p, 'sig')) };
    },
  },
  {
    id: 'crsi',
    name: 'Connors RSI',
    short: 'CRSI',
    category: 'Momentum',
    placement: 'pane',
    doc: 'CRSI = (RSI(close, 3) + RSI(up/down streak, 2) + PercentRank(ROC(close, 1), 100)) / 3.',
    inputs: [int('rsiLen', 'RSI length', 3), int('udLen', 'Up/down length', 2), int('rocLen', 'ROC length', 100)],
    outputs: [line('crsi', 'CRSI', BLUE)],
    range: [0, 100],
    levels: [lvl(70), lvl(30)],
    compute: (d, p) => {
      const a = rsi(d.close, N(p, 'rsiLen'));
      const b = rsi(streak(d.close), N(p, 'udLen'));
      const c = percentRank(roc(d.close, 1), N(p, 'rocLen'));
      return { crsi: a.map((x, i) => (x + b[i] + c[i]) / 3) };
    },
  },
  {
    id: 'rvgi',
    name: 'Relative Vigor Index',
    short: 'RVGI',
    category: 'Momentum',
    placement: 'pane',
    doc: 'RVI = Σ(len) SWMA(close − open) / Σ(len) SWMA(high − low); Signal = SWMA(RVI). SWMA weights 1,2,2,1 /6.',
    inputs: [int('length', 'Length', 10)],
    outputs: [line('rvi', 'RVGI', '#008000'), line('signal', 'Signal', '#FF0000')],
    levels: [lvl(0, '#787B8680')],
    compute: (d, p) => {
      const len = N(p, 'length');
      const a = sum(
        swma(d.close.map((c, i) => c - d.open[i])),
        len,
      );
      const b = sum(
        swma(d.high.map((h, i) => h - d.low[i])),
        len,
      );
      const rv = a.map((x, i) => (b[i] === 0 ? NaN : x / b[i]));
      return { rvi: rv, signal: swma(rv) };
    },
  },
  {
    id: 'bop',
    name: 'Balance of Power',
    short: 'BOP',
    category: 'Momentum',
    placement: 'pane',
    doc: 'BOP = (close − open)/(high − low) (0 when high = low).',
    inputs: [],
    outputs: [line('bop', 'BOP', '#F44336')],
    range: [-1, 1],
    levels: [lvl(0, '#787B8680')],
    compute: (d) => ({ bop: d.close.map((c, i) => (d.high[i] === d.low[i] ? 0 : (c - d.open[i]) / (d.high[i] - d.low[i]))) }),
  },

  // ─── Volume ───
  {
    id: 'volume',
    name: 'Volume',
    short: 'Vol',
    category: 'Volume',
    placement: 'pane',
    doc: 'Volume columns coloured by bar direction (close ≥ open) with an SMA of volume.',
    inputs: [int('maLen', 'MA length', 20)],
    outputs: [hist('vol', 'Volume', 'rgba(38,166,154,0.6)', 'rgba(239,83,80,0.6)', 'candle'), line('ma', 'Volume MA', '#2196F3')],
    compute: (d, p) => ({ vol: d.volume.slice(), ma: sma(d.volume, N(p, 'maLen')) }),
  },
  {
    id: 'volosc',
    name: 'Volume Oscillator',
    short: 'VolOsc',
    category: 'Volume',
    placement: 'pane',
    doc: 'VO = 100·(EMA(vol, short) − EMA(vol, long)) / EMA(vol, long).',
    inputs: [int('short', 'Short length', 5), int('long', 'Long length', 10)],
    outputs: [line('vo', 'Volume Osc', BLUE)],
    levels: [lvl(0, '#787B8680')],
    compute: (d, p) => {
      const s = ema(d.volume, N(p, 'short'));
      const l = ema(d.volume, N(p, 'long'));
      return { vo: s.map((x, i) => (l[i] === 0 ? NaN : (100 * (x - l[i])) / l[i])) };
    },
  },
  {
    id: 'mfi',
    name: 'Money Flow Index',
    short: 'MFI',
    category: 'Volume',
    placement: 'pane',
    doc: 'Positive/negative money flow = Σ vol·hlc3 on bars where hlc3 rose/fell (Pine ta.mfi); MFI = 100 − 100/(1 + pos/neg).',
    inputs: [int('length', 'Length', 14)],
    outputs: [line('mfi', 'MFI', PURPLE)],
    range: [0, 100],
    levels: [lvl(80), lvl(20)],
    compute: (d, p) => {
      const tp = sourceOf(d, 'hlc3');
      const ch = change(tp);
      const len = N(p, 'length');
      // Pine: na change compares false → `ch <= 0` false on bar 0, so bar 0 counts as positive flow.
      const up = sum(
        tp.map((x, i) => d.volume[i] * (ch[i] <= 0 ? 0 : x)),
        len,
      );
      const dn = sum(
        tp.map((x, i) => d.volume[i] * (ch[i] >= 0 ? 0 : x)),
        len,
      );
      return { mfi: up.map((u, i) => 100 - 100 / (1 + u / dn[i])) };
    },
  },
  {
    id: 'obv',
    name: 'On Balance Volume',
    short: 'OBV',
    category: 'Volume',
    placement: 'pane',
    doc: 'OBV = cumulative Σ sign(Δclose)·volume.',
    inputs: [],
    outputs: [line('obv', 'OBV', BLUE)],
    compute: (d) => ({ obv: cum(change(d.close).map((x, i) => Math.sign(x) * d.volume[i])) }),
  },
  {
    id: 'ad',
    name: 'Accumulation/Distribution',
    short: 'A/D',
    category: 'Volume',
    placement: 'pane',
    doc: 'A/D = cumulative Σ ((close − low) − (high − close))/(high − low)·volume.',
    inputs: [],
    outputs: [line('ad', 'A/D', '#999915')],
    compute: (d) => ({ ad: accdist(d) }),
  },
  {
    id: 'cmf',
    name: 'Chaikin Money Flow',
    short: 'CMF',
    category: 'Volume',
    placement: 'pane',
    doc: 'CMF = Σ(len) MFV / Σ(len) volume, MFV = ((2·close − low − high)/(high − low))·volume.',
    inputs: [int('length', 'Length', 20)],
    outputs: [line('cmf', 'CMF', '#43A047')],
    levels: [lvl(0, '#787B8680')],
    compute: (d, p) => {
      const len = N(p, 'length');
      const mfv = d.close.map((c, i) => (d.high[i] === d.low[i] ? 0 : ((2 * c - d.low[i] - d.high[i]) / (d.high[i] - d.low[i])) * d.volume[i]));
      const a = sum(mfv, len);
      const b = sum(d.volume, len);
      return { cmf: a.map((x, i) => (b[i] === 0 ? NaN : x / b[i])) };
    },
  },
  {
    id: 'chaikinosc',
    name: 'Chaikin Oscillator',
    short: 'ChaikinOsc',
    category: 'Volume',
    placement: 'pane',
    doc: 'Chaikin Osc = EMA(A/D, fast) − EMA(A/D, slow).',
    inputs: [int('fast', 'Fast length', 3), int('slow', 'Slow length', 10)],
    outputs: [line('osc', 'Chaikin Osc', '#EC407A')],
    levels: [lvl(0, '#787B8680')],
    compute: (d, p) => {
      const ad = accdist(d);
      const a = ema(ad, N(p, 'fast'));
      const b = ema(ad, N(p, 'slow'));
      return { osc: a.map((x, i) => x - b[i]) };
    },
  },
  {
    id: 'pvt',
    name: 'Price Volume Trend',
    short: 'PVT',
    category: 'Volume',
    placement: 'pane',
    doc: 'PVT = cumulative Σ (Δclose/close[1])·volume.',
    inputs: [],
    outputs: [line('pvt', 'PVT', BLUE)],
    compute: (d) => ({ pvt: cum(d.close.map((c, i) => (i ? ((c - d.close[i - 1]) / d.close[i - 1]) * d.volume[i] : NaN))) }),
  },
  {
    id: 'eom',
    name: 'Ease of Movement',
    short: 'EOM',
    category: 'Volume',
    placement: 'pane',
    doc: 'EOM = SMA(divisor·Δhl2·(high − low)/volume, len).',
    inputs: [int('length', 'Length', 14), int('div', 'Divisor', 10000, 1, 1e9)],
    outputs: [line('eom', 'EOM', '#43A047')],
    levels: [lvl(0, '#787B8680')],
    compute: (d, p) => {
      const ch = change(sourceOf(d, 'hl2'));
      const raw = ch.map((x, i) => (d.volume[i] === 0 ? NaN : (N(p, 'div') * x * (d.high[i] - d.low[i])) / d.volume[i]));
      return { eom: sma(raw, N(p, 'length')) };
    },
  },
  {
    id: 'force',
    name: 'Elder Force Index',
    short: 'EFI',
    category: 'Volume',
    placement: 'pane',
    doc: 'EFI = EMA(Δclose·volume, len).',
    inputs: [int('length', 'Length', 13)],
    outputs: [line('efi', 'EFI', '#F44336')],
    levels: [lvl(0, '#787B8680')],
    compute: (d, p) => ({ efi: ema(
      change(d.close).map((x, i) => x * d.volume[i]),
      N(p, 'length'),
    ) }),
  },

  // ─── Order flow ───
  {
    id: 'cumdelta',
    name: 'Cumulative Delta (line)',
    short: 'CumΔ',
    category: 'Order flow',
    placement: 'pane',
    doc: 'Running Σ bar delta (ask − bid volume); optional reset at each UTC day.',
    inputs: [sel('reset', 'Reset', ['None', 'Daily'])],
    outputs: [line('cd', 'Cum. delta', '#00BCD4', 2)],
    levels: [lvl(0, '#787B8680')],
    compute: (d, p) => ({ cd: sessionCum(d, d.delta, p.reset) }),
  },
  {
    id: 'deltahist',
    name: 'Delta Histogram',
    short: 'Δ',
    category: 'Order flow',
    placement: 'pane',
    doc: 'Per-bar delta (ask − bid volume) as a histogram coloured by sign, with an SMA of delta.',
    inputs: [int('maLen', 'MA length', 14)],
    outputs: [hist('delta', 'Delta', '#2BD99F', '#FF5D73', 'sign'), { ...line('ma', 'Delta MA', '#FFD54F'), hidden: false }],
    levels: [lvl(0, '#787B8680')],
    compute: (d, p) => ({ delta: d.delta.slice(), ma: sma(d.delta, N(p, 'maLen')) }),
  },
  {
    id: 'deltapct',
    name: 'Delta % of Volume',
    short: 'Δ%',
    category: 'Order flow',
    placement: 'pane',
    doc: 'Delta% = 100·delta/volume per bar (aggressor imbalance).',
    inputs: [],
    outputs: [hist('pct', 'Delta %', '#2BD99F', '#FF5D73', 'sign')],
    range: [-100, 100],
    levels: [lvl(0, '#787B8680')],
    compute: (d) => ({ pct: d.delta.map((x, i) => (d.volume[i] === 0 ? 0 : (100 * x) / d.volume[i])) }),
  },
];

export function hma(src: number[], len: number): number[] {
  const half = wma(src, Math.max(1, Math.floor(len / 2)));
  const full = wma(src, len);
  return wma(
    half.map((x, i) => 2 * x - full[i]),
    Math.max(1, Math.floor(Math.sqrt(len))),
  );
}

export function alma(src: number[], len: number, offset: number, sigma: number): number[] {
  const m = offset * (len - 1);
  const s = len / sigma;
  const w: number[] = [];
  let norm = 0;
  for (let k = 0; k < len; k++) {
    w.push(Math.exp(-((k - m) ** 2) / (2 * s * s)));
    norm += w[k];
  }
  return windowed(src, len, (a) => {
    let acc = 0;
    for (let k = 0; k < len; k++) acc += src[a + k] * w[k];
    return acc / norm;
  });
}

const indicatorMap = new Map(INDICATORS.map((d) => [d.id, d]));
export const INDICATOR_MAP: ReadonlyMap<string, IndicatorDef> = indicatorMap;

/** Adds indicator packs defined in other modules (e.g. indicators/tradeSaber.ts); ids must be unique. */
export function registerIndicators(defs: IndicatorDef[]): void {
  for (const d of defs) {
    if (indicatorMap.has(d.id)) continue;
    INDICATORS.push(d);
    indicatorMap.set(d.id, d);
  }
}

export function defaultInputs(def: IndicatorDef): Inputs {
  const p: Inputs = {};
  for (const i of def.inputs) p[i.id] = i.default;
  return p;
}

/** Clamp/sanitise user inputs to their declared ranges; unknown keys fall back to defaults. */
export function sanitizeInputs(def: IndicatorDef, raw: Inputs | undefined): Inputs {
  const p = defaultInputs(def);
  if (!raw) return p;
  for (const i of def.inputs) {
    const v = raw[i.id];
    if (v === undefined) continue;
    if (i.type === 'int' || i.type === 'float') {
      let x = Number(v);
      if (!Number.isFinite(x)) continue;
      if (i.type === 'int') x = Math.round(x);
      if (i.min !== undefined) x = Math.max(i.min, x);
      if (i.max !== undefined) x = Math.min(i.max, x);
      p[i.id] = x;
    } else if (i.type === 'bool') p[i.id] = Boolean(v);
    else if (i.options?.includes(String(v))) p[i.id] = String(v);
  }
  return p;
}

/** Runs an indicator with sanitised inputs. */
export function runIndicator(def: IndicatorDef, d: Ohlcv, inputs?: Inputs): SeriesOut {
  return def.compute(d, sanitizeInputs(def, inputs));
}

/** Builds an Ohlcv from bar-like objects. */
export function toOhlcv(bars: ReadonlyArray<{ start?: number; open: number; high: number; low: number; close: number; volume: number; delta?: number }>): Ohlcv {
  return {
    time: bars.map((b, i) => b.start ?? i * 60_000),
    open: bars.map((b) => b.open),
    high: bars.map((b) => b.high),
    low: bars.map((b) => b.low),
    close: bars.map((b) => b.close),
    volume: bars.map((b) => b.volume),
    delta: bars.map((b) => b.delta ?? 0),
  };
}
