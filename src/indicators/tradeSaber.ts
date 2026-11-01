/**
 * TradeSaber indicator pack (ideas by TradeSaber / "Dre", NinjaTrader 8; TTM Squeeze by John F. Carter; TS SuperTrend
 * after TradingStudies.com). Original TypeScript written from a plain-language description of the published logic —
 * no NinjaTrader code is used. Every value at bar i uses bars 0..i only (bar-close logic, no look-ahead).
 *
 * Deliberate fixes against the originals:
 *  - AutoQTY: the "tiny stop → qty 1" guard is in ticks (not price points) and size rounds DOWN, so the dollar risk
 *    never exceeds the budget.
 *  - TTM Squeeze: an exit code is only emitted for the side that is actually open, and all codes reset each bar.
 *  - ORB: levels appear once the range is complete (no growing levels during the window).
 *
 * Signal markers are drawn as dots just beyond the bar (buy below the low, sell above the high); a hidden "Signal"
 * output carries the numeric code (+1 / −1 …) for alerts and the strategy builder.
 */
import { atr, ema, highest, hma, IndicatorDef, Inputs, lowest, maBy, Ohlcv, registerIndicators, rsi, sma, stdev, wma } from './library';

const GREEN = '#26A69A';
const RED = '#EF5350';
const ORANGE = '#FF9800';
const BLUE = '#2962FF';
const GREY = '#787B86';
const N = (p: Inputs, k: string) => Number(p[k]);
const B = (p: Inputs, k: string) => p[k] === true || p[k] === 'true';
const NaNs = (n: number) => new Array<number>(n).fill(NaN);
const int = (id: string, label: string, def: number, min = 1, max = 1000) => ({ id, label, type: 'int' as const, default: def, min, max, step: 1 });
const flt = (id: string, label: string, def: number, min = 0, max = 1000, step = 0.1) => ({ id, label, type: 'float' as const, default: def, min, max, step });
const bool = (id: string, label: string, def: boolean) => ({ id, label, type: 'bool' as const, default: def });
const sel = (id: string, label: string, options: string[], def = options[0]) => ({ id, label, type: 'select' as const, default: def, options });
const dots = (id: string, title: string, color: string, width = 3) => ({ id, title, kind: 'dots' as const, color, width });
const line = (id: string, title: string, color: string, width = 1) => ({ id, title, kind: 'line' as const, color, width });
const step = (id: string, title: string, color: string, width = 1) => ({ id, title, kind: 'step' as const, color, width });
const hidden = (id: string, title: string) => ({ id, title, kind: 'line' as const, color: GREY, hidden: true });

/** Instrument tick: the input when > 0, else the smallest price step seen in the data (rounded to a clean value). */
export function tickOf(d: Ohlcv, input = 0): number {
  if (input > 0) return input;
  let m = Infinity;
  const n = d.close.length;
  for (let i = Math.max(1, n - 500); i < n; i++) {
    for (const s of [d.close, d.high, d.low]) {
      const diff = Math.abs(s[i] - s[i - 1]);
      if (diff > 1e-12 && diff < m) m = diff;
    }
  }
  // Two significant digits keep 0.25 / 0.05 / 0.0001 exact and drop float noise.
  return Number.isFinite(m) ? Number(m.toPrecision(2)) : 0.01;
}
const tickIn = flt('tick', 'Tick size (0 = auto)', 0, 0, 1000, 0.00001);

/** Buy / sell marker series: buy just below the low, sell just above the high. */
function markers(d: Ohlcv, sig: number[], off: number): { buy: number[]; sell: number[] } {
  const buy = NaNs(sig.length);
  const sell = NaNs(sig.length);
  for (let i = 0; i < sig.length; i++) {
    if (sig[i] > 0) buy[i] = d.low[i] - off;
    else if (sig[i] < 0) sell[i] = d.high[i] + off;
  }
  return { buy, sell };
}
const signalOutputs = (buyTitle = 'Buy', sellTitle = 'Sell') => [dots('buy', buyTitle, GREEN, 4), dots('sell', sellTitle, RED, 4), hidden('signal', 'Signal (+1 / −1)')];

const green = (d: Ohlcv, i: number) => d.close[i] > d.open[i];
const red = (d: Ohlcv, i: number) => d.close[i] < d.open[i];

/** MACD histogram (EMA fast − EMA slow, minus its EMA). */
function macdHist(c: number[], fast: number, slow: number, smooth: number): number[] {
  const f = ema(c, fast);
  const s = ema(c, slow);
  const m = c.map((_, i) => f[i] - s[i]);
  const sig = ema(m, smooth);
  return m.map((v, i) => v - sig[i]);
}

// ── 1. Advanced Trading Signal ───────────────────────────────────────────────
export function advancedSignal(d: Ohlcv, fast: number, slow: number, rsiLen: number): number[] {
  const f = sma(d.close, fast);
  const s = sma(d.close, slow);
  const h = macdHist(d.close, 12, 26, 9);
  const r = sma(rsi(d.close, rsiLen), 3);
  const out = new Array<number>(d.close.length).fill(0);
  for (let i = 2; i < out.length; i++) {
    const up = f[i - 1] <= s[i - 1] && f[i] > s[i];
    const dn = f[i - 1] >= s[i - 1] && f[i] < s[i];
    const rising = r[i] > r[i - 1] && r[i - 1] > r[i - 2] && r[i] < 70;
    const falling = r[i] < r[i - 1] && r[i - 1] < r[i - 2] && r[i] > 30;
    if (up && h[i] > 0 && rising) out[i] = 1;
    else if (dn && h[i] < 0 && falling) out[i] = -1;
  }
  return out;
}

// ── 2. Candle MACD (failed new extreme + MACD side) ─────────────────────────
export function candleMacd(d: Ohlcv, fast: number, slow: number, smooth: number, emaOn: boolean, emaLen: number, inverted: boolean): number[] {
  const h = macdHist(d.close, fast, slow, smooth);
  const e = ema(d.close, emaLen);
  const out = new Array<number>(d.close.length).fill(0);
  for (let i = 1; i < out.length; i++) {
    const above = d.close[i] > e[i];
    const below = d.close[i] < e[i];
    const allowLong = !emaOn || (inverted ? below : above);
    const allowShort = !emaOn || (inverted ? above : below);
    if (red(d, i - 1) && green(d, i) && d.low[i] < d.low[i - 1] && d.high[i] <= d.high[i - 1] && h[i] > 0 && allowLong) out[i] = 1;
    else if (green(d, i - 1) && red(d, i) && d.high[i] > d.high[i - 1] && d.low[i] >= d.low[i - 1] && h[i] < 0 && allowShort) out[i] = -1;
  }
  return out;
}

// ── 3. Inside bar ────────────────────────────────────────────────────────────
function offsetOf(d: Ohlcv, i: number, price: number, pct: number, ticks: number, tick: number): number {
  return Math.max((d.high[i - 1] - d.low[i - 1]) * pct, price, ticks * tick);
}
export function insideBar(d: Ohlcv, price: number, pct: number, ticks: number, tick: number): number[] {
  const out = new Array<number>(d.close.length).fill(0);
  for (let i = 1; i < out.length; i++) {
    const off = offsetOf(d, i, price, pct, ticks, tick);
    if (d.high[i] - off <= d.high[i - 1] && d.low[i] + off >= d.low[i - 1]) out[i] = green(d, i) ? 1 : red(d, i) ? -1 : 0;
  }
  return out;
}

// ── 4. Reversal bar ──────────────────────────────────────────────────────────
export function reversalBar(d: Ohlcv, wick: boolean, price: number, pct: number, ticks: number, tick: number): number[] {
  const out = new Array<number>(d.close.length).fill(0);
  for (let i = 1; i < out.length; i++) {
    if (!wick) {
      out[i] = red(d, i - 1) && green(d, i) ? 1 : green(d, i - 1) && red(d, i) ? -1 : 0;
      continue;
    }
    const off = offsetOf(d, i, price, pct, ticks, tick);
    if (d.low[i] + off <= d.low[i - 1] && d.close[i] >= d.close[i - 1] && green(d, i) && red(d, i - 1)) out[i] = 1;
    else if (d.high[i] - off >= d.high[i - 1] && d.close[i] <= d.close[i - 1] && red(d, i) && green(d, i - 1)) out[i] = -1;
  }
  return out;
}

// ── 5. ninZa-style pullback trigger ──────────────────────────────────────────
export function pullback(d: Ohlcv, distTicks: number, tick: number): number[] {
  const out = new Array<number>(d.close.length).fill(0);
  const dist = distTicks * tick;
  for (let i = 1; i < out.length; i++) {
    if (green(d, i - 1) && d.low[i] <= d.low[i - 1] - dist) out[i] = 1;
    else if (red(d, i - 1) && d.high[i] >= d.high[i - 1] + dist) out[i] = -1;
  }
  return out;
}

// ── 6. Volume signal ─────────────────────────────────────────────────────────
export function volumeSignal(d: Ohlcv, useAbs: boolean, abs: number, usePct: boolean, len: number, pct: number): { high: boolean[]; avg: number[] } {
  const avg = sma(d.volume, len);
  const high = d.volume.map((v, i) => (!useAbs || v > abs) && (!usePct || (Number.isFinite(avg[i]) && v >= avg[i] * (1 + pct / 100))));
  return { high, avg };
}

// ── 7. Opening range breakout ────────────────────────────────────────────────
const fmtCache = new Map<string, Intl.DateTimeFormat>();
/** Local date key and minutes-of-day of `ts` in time zone `tz`. */
export function zoned(ts: number, tz: string): { day: string; min: number; dow: number } {
  let f = fmtCache.get(tz);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hour12: false });
    } catch {
      f = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hour12: false });
    }
    fmtCache.set(tz, f);
  }
  const parts = Object.fromEntries(f.formatToParts(new Date(ts)).map((x) => [x.type, x.value]));
  const hour = Number(parts.hour) % 24;
  return { day: `${parts.year}-${parts.month}-${parts.day}`, min: hour * 60 + Number(parts.minute), dow: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(parts.weekday) };
}
const hm = (s: string) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s).trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : 0;
};
export interface OrbOut {
  hi: number[];
  lo: number[];
  mid: number[];
  qUp: number[];
  qDn: number[];
  t1: number[];
  t1m: number[];
  t2: number[];
  t2m: number[];
  signal: number[];
}
export function orb(d: Ohlcv, o: { start: string; end: string; tz: string; mid: number; q: number; t1: number; t2: number; showMid: boolean; showQ: boolean; showT1: boolean; showT2: boolean }): OrbOut {
  const n = d.close.length;
  const r: OrbOut = { hi: NaNs(n), lo: NaNs(n), mid: NaNs(n), qUp: NaNs(n), qDn: NaNs(n), t1: NaNs(n), t1m: NaNs(n), t2: NaNs(n), t2m: NaNs(n), signal: new Array<number>(n).fill(0) };
  const s = hm(o.start);
  const e = hm(o.end);
  let day = '';
  let hi = -Infinity;
  let lo = Infinity;
  for (let i = 0; i < n; i++) {
    const z = zoned(d.time[i], o.tz);
    if (z.day !== day) {
      day = z.day;
      hi = -Infinity;
      lo = Infinity;
    }
    // Bars are stamped with their start: a bar belongs to the range when it starts inside [start, end).
    if (z.min >= s && z.min < e) {
      hi = Math.max(hi, d.high[i]);
      lo = Math.min(lo, d.low[i]);
      continue;
    }
    if (z.min < e || !Number.isFinite(hi)) continue;
    const R = hi - lo;
    r.hi[i] = hi;
    r.lo[i] = lo;
    if (o.showMid) r.mid[i] = lo + R * o.mid;
    if (o.showQ) {
      r.qDn[i] = lo + R * o.q;
      r.qUp[i] = lo + R * (1 - o.q);
    }
    if (o.showT1) {
      r.t1[i] = hi + R * o.t1;
      r.t1m[i] = lo - R * o.t1;
    }
    if (o.showT2) {
      r.t2[i] = hi + R * o.t2;
      r.t2m[i] = lo - R * o.t2;
    }
    if (i === 0) continue;
    const pc = d.close[i - 1];
    const c = d.close[i];
    const up = (x: number) => Number.isFinite(x) && pc <= x && c > x;
    const dn = (x: number) => Number.isFinite(x) && pc >= x && c < x;
    // Highest code wins (targets beyond the range outrank the range edges).
    let sig = 0;
    if (up(hi)) sig = 1;
    else if (dn(lo)) sig = -1;
    if (pc <= lo && c > lo && c < hi) sig = 2;
    else if (pc >= hi && c > lo && c < hi) sig = -2;
    if (up(r.mid[i])) sig = 3;
    else if (dn(r.mid[i])) sig = -3;
    if (up(r.qUp[i])) sig = 4;
    else if (dn(r.qUp[i])) sig = -4;
    if (up(r.qDn[i])) sig = 5;
    else if (dn(r.qDn[i])) sig = -5;
    if (up(r.t1[i])) sig = 6;
    else if (dn(r.t1[i])) sig = -6;
    if (up(r.t1m[i])) sig = 7;
    else if (dn(r.t1m[i])) sig = -7;
    if (up(r.t2[i])) sig = 8;
    else if (dn(r.t2[i])) sig = -8;
    if (up(r.t2m[i])) sig = 9;
    else if (dn(r.t2m[i])) sig = -9;
    r.signal[i] = sig;
  }
  return r;
}

// ── 8. Multi-series high / low (previous completed higher-timeframe bars) ────
export interface HlLevels {
  h60: number[];
  l60: number[];
  h240: number[];
  l240: number[];
  pdh: number[];
  pdl: number[];
  cdh: number[];
  cdl: number[];
  pwh: number[];
  pwl: number[];
  cwh: number[];
  cwl: number[];
}
export function multiSeriesHL(d: Ohlcv, tz: string): HlLevels {
  const n = d.close.length;
  const out = Object.fromEntries(['h60', 'l60', 'h240', 'l240', 'pdh', 'pdl', 'cdh', 'cdl', 'pwh', 'pwl', 'cwh', 'cwl'].map((k) => [k, NaNs(n)])) as unknown as HlLevels;
  // Bucket key → running high / low; when the key changes the finished bucket becomes "previous".
  const track = (key: (i: number) => string, prevH: number[], prevL: number[], curH?: number[], curL?: number[]) => {
    let k = '';
    let h = -Infinity;
    let l = Infinity;
    let ph = NaN;
    let pl = NaN;
    for (let i = 0; i < n; i++) {
      const kk = key(i);
      if (kk !== k) {
        if (k) {
          ph = h;
          pl = l;
        }
        k = kk;
        h = -Infinity;
        l = Infinity;
      }
      h = Math.max(h, d.high[i]);
      l = Math.min(l, d.low[i]);
      prevH[i] = ph;
      prevL[i] = pl;
      if (curH) curH[i] = h;
      if (curL) curL[i] = l;
    }
  };
  const z = d.time.map((t) => zoned(t, tz));
  track((i) => String(Math.floor(d.time[i] / 3_600_000)), out.h60, out.l60);
  track((i) => String(Math.floor(d.time[i] / 14_400_000)), out.h240, out.l240);
  track((i) => z[i].day, out.pdh, out.pdl, out.cdh, out.cdl);
  // Week = the Monday of the bar's local date.
  const weekKey = (i: number) => {
    const [y, m, dd] = z[i].day.split('-').map(Number);
    return String(Date.UTC(y, m - 1, dd) - z[i].dow * 86_400_000);
  };
  track(weekKey, out.pwh, out.pwl, out.cwh, out.cwl);
  return out;
}

// ── 9. TTM Squeeze (TradeSaber variant) ──────────────────────────────────────
export function ttmSqueeze(d: Ohlcv, bbLen: number, bbDev: number, kcLen: number, kcMult: number, momLen: number, momEma: number): { mom: number[]; on: boolean[]; brk: number[]; signal: number[] } {
  const n = d.close.length;
  const basis = sma(d.close, bbLen);
  const dev = stdev(d.close, bbLen);
  const tp = d.close.map((c, i) => (d.high[i] + d.low[i] + c) / 3);
  const kMid = sma(tp, kcLen);
  const kRange = sma(d.high.map((h, i) => h - d.low[i]), kcLen);
  const e = ema(d.close, momEma);
  const mom = e.map((v, i) => (i >= momLen ? v - e[i - momLen] : NaN));
  const on: boolean[] = new Array<boolean>(n).fill(false);
  const brk = new Array<number>(n).fill(0);
  const signal = new Array<number>(n).fill(0);
  let side: 0 | 1 | -1 = 0;
  let exited = false;
  for (let i = 1; i < n; i++) {
    const bu = basis[i] + bbDev * dev[i];
    const bl = basis[i] - bbDev * dev[i];
    const ku = kMid[i] + kcMult * kRange[i];
    const kl = kMid[i] - kcMult * kRange[i];
    if (![bu, bl, ku, kl, mom[i], mom[i - 1]].every(Number.isFinite)) continue;
    on[i] = bu < ku && bl > kl;
    if (bu > ku && mom[i] > 0 && (side === 1 || mom[i] > mom[i - 1])) {
      brk[i] = 1;
      if (side !== 1) {
        side = 1;
        exited = false;
        signal[i] = 1;
      } else if (!exited && mom[i] < mom[i - 1]) {
        signal[i] = 2;
        exited = true;
      }
    } else if (bl < kl && mom[i] < 0 && (side === -1 || mom[i] < mom[i - 1])) {
      brk[i] = -1;
      if (side !== -1) {
        side = -1;
        exited = false;
        signal[i] = -1;
      } else if (!exited && mom[i] > mom[i - 1]) {
        signal[i] = -2;
        exited = true;
      }
    } else if (on[i] && side !== 0) {
      if (!exited) signal[i] = side === 1 ? 2 : -2;
      side = 0;
      exited = false;
    }
  }
  return { mom, on, brk, signal };
}

// ── 10. TS SuperTrend (smoothed price ± ATR or DualThrust range) ─────────────
export function tsSuperTrend(d: Ohlcv, mode: string, len: number, mult: number, maType: string, smooth: number): { up: number[]; dn: number[]; dir: number[] } {
  const n = d.close.length;
  const avg = maType === 'HMA' ? hma(d.close, smooth) : maType === 'WMA' ? wma(d.close, smooth) : maBy(maType, d.close, smooth, d.volume);
  const a = atr(d, len);
  const hh = highest(d.high, len);
  const lc = lowest(d.close, len);
  const hc = highest(d.close, len);
  const ll = lowest(d.low, len);
  const up = NaNs(n);
  const dn = NaNs(n);
  const dir = NaNs(n);
  let trend = 1;
  let upPrev = NaN;
  let dnPrev = NaN;
  let th = -Infinity; // highest high since the last flip to up
  let tl = Infinity; // lowest low since the last flip to down
  for (let i = 0; i < n; i++) {
    const off = mode === 'DualThrust' ? mult * Math.max(hh[i] - lc[i], hc[i] - ll[i]) : mult * a[i];
    if (!Number.isFinite(avg[i]) || !Number.isFinite(off)) continue;
    const prev = trend;
    if (Number.isFinite(upPrev) && trend === 1) trend = d.close[i] < upPrev ? -1 : 1;
    else if (Number.isFinite(dnPrev) && trend === -1) trend = d.close[i] > dnPrev ? 1 : -1;
    if (trend === 1) {
      if (prev === -1 || !Number.isFinite(upPrev)) {
        th = d.high[i];
        upPrev = Number.isFinite(tl) ? Math.max(avg[i] - off, tl) : avg[i] - off;
      } else {
        upPrev = Math.max(avg[i] - off, upPrev);
        th = Math.max(th, d.high[i]);
      }
      up[i] = upPrev;
      dnPrev = NaN;
    } else {
      if (prev === 1 || !Number.isFinite(dnPrev)) {
        tl = d.low[i];
        dnPrev = Number.isFinite(th) ? Math.min(avg[i] + off, th) : avg[i] + off;
      } else {
        dnPrev = Math.min(avg[i] + off, dnPrev);
        tl = Math.min(tl, d.low[i]);
      }
      dn[i] = dnPrev;
      upPrev = NaN;
    }
    dir[i] = trend;
  }
  return { up, dn, dir };
}

// ── 11. Auto quantity + R:R target ───────────────────────────────────────────
export interface AutoQtyOut {
  longEntry: number[];
  shortEntry: number[];
  longStop: number[];
  shortStop: number[];
  rrLong: number[];
  rrShort: number[];
  longQty: number[];
  shortQty: number[];
}
export function autoQty(
  d: Ohlcv,
  o: { entryRange: number; stopRange: number; entryFrom: number; stopFrom: number; entryTicks: number; stopTicks: number; risk: number; maxQty: number; fromClose: boolean; rr: number; pointValue: number; tick: number; minStopTicks: number },
): AutoQtyOut {
  const n = d.close.length;
  const r: AutoQtyOut = { longEntry: NaNs(n), shortEntry: NaNs(n), longStop: NaNs(n), shortStop: NaNs(n), rrLong: NaNs(n), rrShort: NaNs(n), longQty: NaNs(n), shortQty: NaNs(n) };
  const hiE = highest(o.fromClose ? d.close : d.high, o.entryRange);
  const loE = lowest(o.fromClose ? d.close : d.low, o.entryRange);
  const loS = lowest(d.low, o.stopRange);
  const hiS = highest(d.high, o.stopRange);
  const tickValue = o.pointValue * o.tick;
  const qty = (dist: number) => {
    // Prices sit on the tick grid: whole ticks, so float noise (19.9999 / 20.0001) cannot change the size.
    const ticks = Math.round(dist / o.tick);
    if (ticks < Math.max(1, o.minStopTicks) || tickValue <= 0) return 1;
    return Math.max(1, Math.min(o.maxQty, Math.floor(o.risk / (ticks * tickValue) + 1e-9)));
  };
  for (let i = 0; i < n; i++) {
    const ie = i - o.entryFrom;
    const is = i - o.stopFrom;
    if (ie < 0 || is < 0 || !Number.isFinite(hiE[ie]) || !Number.isFinite(loS[is])) continue;
    const le = hiE[ie] + o.entryTicks * o.tick;
    const se = loE[ie] - o.entryTicks * o.tick;
    const ls = loS[is] - o.stopTicks * o.tick;
    const ss = hiS[is] + o.stopTicks * o.tick;
    r.longEntry[i] = le;
    r.shortEntry[i] = se;
    r.longStop[i] = ls;
    r.shortStop[i] = ss;
    r.rrLong[i] = le + Math.abs(le - ls) * o.rr;
    r.rrShort[i] = se - Math.abs(ss - se) * o.rr;
    r.longQty[i] = d.close[i] > ls ? qty(Math.abs(le - ls)) : 1;
    r.shortQty[i] = d.close[i] < ss ? qty(Math.abs(ss - se)) : 1;
  }
  return r;
}

// ── Definitions ──────────────────────────────────────────────────────────────
const credit = 'Idea: TradeSaber (Dre), NinjaTrader 8 — reimplemented for TradeMax.';
const offIn = flt('arrowTicks', 'Marker offset (ticks)', 2, 0, 100, 1);
const sigOut = (d: Ohlcv, p: Inputs, sig: number[]) => ({ ...markers(d, sig, N(p, 'arrowTicks') * tickOf(d, N(p, 'tick'))), signal: sig });
const TZ = ['America/New_York', 'America/Chicago', 'Europe/London', 'Europe/Berlin', 'Asia/Tokyo', 'Australia/Sydney', 'UTC'];
const TIMES = Array.from({ length: 96 }, (_, k) => `${String(Math.floor(k / 4)).padStart(2, '0')}:${String((k % 4) * 15).padStart(2, '0')}`);

export const TRADESABER_INDICATORS: IndicatorDef[] = [
  {
    id: 'ts_advsignal',
    name: 'Advanced Trading Signal (TradeSaber)',
    short: 'ATS',
    category: 'TradeSaber',
    placement: 'overlay',
    doc: `Buy when SMA(fast) crosses above SMA(slow), the MACD(12,26,9) histogram is above 0 and RSI (3-bar smoothed) has risen 3 bars and is below 70; sell is the mirror (falling 3 bars, above 30). ${credit}`,
    inputs: [int('fast', 'Fast SMA', 9), int('slow', 'Slow SMA', 21), int('rsi', 'RSI length', 14), offIn, tickIn],
    outputs: signalOutputs(),
    compute: (d, p) => sigOut(d, p, advancedSignal(d, N(p, 'fast'), N(p, 'slow'), N(p, 'rsi'))),
  },
  {
    id: 'ts_candlemacd',
    name: 'Candle MACD (TradeSaber)',
    short: 'CMACD',
    category: 'TradeSaber',
    placement: 'overlay',
    doc: `Long: red bar then a green bar that makes a lower low without a higher high, with the MACD histogram above 0 (short: mirror, histogram below 0). Optional EMA side filter (standard = longs above / shorts below, inverted = the reverse). From TradeSaber's Claude / Grok versions. ${credit}`,
    inputs: [int('fast', 'MACD fast', 12), int('slow', 'MACD slow', 26), int('smooth', 'MACD signal', 9), bool('emaOn', 'EMA filter', false), int('ema', 'EMA length', 20), sel('emaMode', 'EMA filter mode', ['Standard', 'Inverted']), offIn, tickIn],
    outputs: signalOutputs('Long', 'Short'),
    compute: (d, p) => sigOut(d, p, candleMacd(d, N(p, 'fast'), N(p, 'slow'), N(p, 'smooth'), B(p, 'emaOn'), N(p, 'ema'), p.emaMode === 'Inverted')),
  },
  {
    id: 'ts_insidebar',
    name: 'Inside Bar (TradeSaber)',
    short: 'IB',
    category: 'TradeSaber',
    placement: 'overlay',
    doc: `Inside bar: high ≤ prior high and low ≥ prior low, with a tolerance = max(price, % of the prior range, ticks). +1 for a green inside bar, −1 for a red one. ${credit}`,
    inputs: [flt('price', 'Offset (price)', 0, 0, 1e6, 0.01), flt('pct', 'Offset (% of prior range)', 0, 0, 100, 1), int('ticks', 'Offset (ticks)', 0, 0, 1000), offIn, tickIn],
    outputs: signalOutputs('Green inside bar', 'Red inside bar'),
    compute: (d, p) => sigOut(d, p, insideBar(d, N(p, 'price'), N(p, 'pct') / 100, N(p, 'ticks'), tickOf(d, N(p, 'tick')))),
  },
  {
    id: 'ts_reversal',
    name: 'Reversal Bar (TradeSaber)',
    short: 'REV',
    category: 'TradeSaber',
    placement: 'overlay',
    doc: `Simple: red then green (+1) / green then red (−1). Wick: the new bar sweeps the prior low (high) by at least the offset and closes back up (down), beyond the prior close. ${credit}`,
    inputs: [sel('mode', 'Pattern', ['Simple', 'Wick']), flt('price', 'Offset (price)', 0, 0, 1e6, 0.01), flt('pct', 'Offset (% of prior range)', 0, 0, 100, 1), int('ticks', 'Offset (ticks)', 1, 0, 1000), offIn, tickIn],
    outputs: signalOutputs('Bullish reversal', 'Bearish reversal'),
    compute: (d, p) => sigOut(d, p, reversalBar(d, p.mode === 'Wick', N(p, 'price'), N(p, 'pct') / 100, N(p, 'ticks'), tickOf(d, N(p, 'tick')))),
  },
  {
    id: 'ts_pullback',
    name: 'Pullback Trigger (TradeSaber)',
    short: 'PB',
    category: 'TradeSaber',
    placement: 'overlay',
    doc: `After a green bar, a dip of N ticks below its low = buy-the-pullback trigger (+1); after a red bar, a pop N ticks above its high = sell trigger (−1). Evaluated on the closed bar. After TradeSaber's ninZa pullback tool. ${credit}`,
    inputs: [int('dist', 'Trigger distance (ticks)', 10, 1, 10000), offIn, tickIn],
    outputs: signalOutputs('Pullback buy', 'Pullback sell'),
    compute: (d, p) => sigOut(d, p, pullback(d, N(p, 'dist'), tickOf(d, N(p, 'tick')))),
  },
  {
    id: 'ts_volume',
    name: 'Volume Signal (TradeSaber)',
    short: 'VOLSIG',
    category: 'TradeSaber',
    placement: 'pane',
    doc: `Volume with its SMA; a bar is "high volume" (orange) when it beats the absolute threshold and/or is at least X% above the SMA (each filter optional). "First signal only" marks just the first bar of each high-volume run in the signal output. ${credit}`,
    inputs: [bool('useAbs', 'Use absolute threshold', false), int('abs', 'Volume threshold', 3000, 0, 1e9), bool('usePct', 'Use % above SMA', true), int('len', 'SMA length', 50), flt('pct', '% above SMA', 50, -100, 10000, 1), bool('first', 'First signal only', true)],
    outputs: [
      { id: 'vol', title: 'Volume', kind: 'histogram', color: '#4682B4', colorMode: 'single' },
      { id: 'hi', title: 'High volume', kind: 'histogram', color: ORANGE, colorMode: 'single' },
      line('avg', 'Volume SMA', '#E0E0E0', 1),
      hidden('signal', 'High-volume start (+1)'),
    ],
    compute: (d, p) => {
      const { high, avg } = volumeSignal(d, B(p, 'useAbs'), N(p, 'abs'), B(p, 'usePct'), N(p, 'len'), N(p, 'pct'));
      return {
        vol: d.volume.map((v, i) => (high[i] ? NaN : v)),
        hi: d.volume.map((v, i) => (high[i] ? v : NaN)),
        avg,
        signal: high.map((h, i) => (h && (!B(p, 'first') || !high[i - 1]) ? 1 : 0)),
      };
    },
  },
  {
    id: 'ts_orb',
    name: 'Opening Range Breakout (TradeSaber)',
    short: 'ORB',
    category: 'TradeSaber',
    placement: 'overlay',
    doc: `Opening range high / low between Start and End (in the chosen time zone), drawn once the range is complete, with optional mid, quarter and target extensions (range × multiplier). Signal codes (highest wins): ±1 break of the high / low, ±2 back inside, ±3 mid, ±4 upper quarter, ±5 lower quarter, ±6 / ±7 target 1 up / down, ±8 / ±9 target 2 up / down. TradeSaber's ORB (built with Grok). ${credit}`,
    inputs: [
      sel('start', 'Range start', TIMES, '09:30'),
      sel('end', 'Range end', TIMES, '09:45'),
      sel('tz', 'Time zone', TZ),
      bool('showMid', 'Mid line', false),
      flt('mid', 'Mid multiplier', 0.5, 0, 1, 0.05),
      bool('showQ', 'Quarter lines', false),
      flt('q', 'Quarter multiplier', 0.25, 0, 0.5, 0.05),
      bool('showT1', 'Target 1', false),
      flt('t1', 'Target 1 × range', 1, 0, 20, 0.25),
      bool('showT2', 'Target 2', false),
      flt('t2', 'Target 2 × range', 2, 0, 20, 0.25),
      offIn,
      tickIn,
    ],
    outputs: [
      step('hi', 'OR high', GREEN, 2),
      step('lo', 'OR low', RED, 2),
      step('mid', 'Mid', GREY),
      step('qUp', 'Upper quarter', '#B0BEC5'),
      step('qDn', 'Lower quarter', '#B0BEC5'),
      step('t1', 'Target 1 up', BLUE),
      step('t1m', 'Target 1 down', BLUE),
      step('t2', 'Target 2 up', '#AB47BC'),
      step('t2m', 'Target 2 down', '#AB47BC'),
      dots('buy', 'Breakout up', GREEN, 4),
      dots('sell', 'Breakout down', RED, 4),
      hidden('signal', 'Signal code (±1…±9)'),
    ],
    compute: (d, p) => {
      const r = orb(d, { start: String(p.start), end: String(p.end), tz: String(p.tz), mid: N(p, 'mid'), q: N(p, 'q'), t1: N(p, 't1'), t2: N(p, 't2'), showMid: B(p, 'showMid'), showQ: B(p, 'showQ'), showT1: B(p, 'showT1'), showT2: B(p, 'showT2') });
      // Markers for the outer breakouts (±1) only; every code stays in "signal".
      const outer = r.signal.map((s) => (s === 1 ? 1 : s === -1 ? -1 : 0));
      return { ...r, ...markers(d, outer, N(p, 'arrowTicks') * tickOf(d, N(p, 'tick'))) };
    },
  },
  {
    id: 'ts_multihl',
    name: 'Multi-Series High / Low (TradeSaber)',
    short: 'MSHL',
    category: 'TradeSaber',
    placement: 'overlay',
    doc: `Highs and lows of the previous completed 60-minute, 240-minute, day and week bars, plus the current day and current week (weeks start Monday, days in the chosen time zone). Use levels of timeframes above the chart's. ${credit}`,
    inputs: [sel('tz', 'Time zone', TZ), bool('s60', 'Previous 60m', true), bool('s240', 'Previous 240m', true), bool('pd', 'Previous day', true), bool('cd', 'Current day', true), bool('pw', 'Previous week', false), bool('cw', 'Current week', true)],
    outputs: [
      step('h60', 'Prev 60m high', '#AB47BC'),
      step('l60', 'Prev 60m low', '#AB47BC'),
      step('h240', 'Prev 240m high', '#66BB6A'),
      step('l240', 'Prev 240m low', '#66BB6A'),
      step('pdh', 'Prev day high', '#FFFFFF', 2),
      step('pdl', 'Prev day low', '#FFFFFF', 2),
      step('cdh', 'Day high', '#C62828'),
      step('cdl', 'Day low', '#C62828'),
      step('pwh', 'Prev week high', '#DAA520', 2),
      step('pwl', 'Prev week low', '#DAA520', 2),
      step('cwh', 'Week high', '#FF6347'),
      step('cwl', 'Week low', '#FF6347'),
    ],
    compute: (d, p) => {
      const r = multiSeriesHL(d, String(p.tz));
      const keep = (on: boolean, s: number[]) => (on ? s : NaNs(s.length));
      return {
        h60: keep(B(p, 's60'), r.h60),
        l60: keep(B(p, 's60'), r.l60),
        h240: keep(B(p, 's240'), r.h240),
        l240: keep(B(p, 's240'), r.l240),
        pdh: keep(B(p, 'pd'), r.pdh),
        pdl: keep(B(p, 'pd'), r.pdl),
        cdh: keep(B(p, 'cd'), r.cdh),
        cdl: keep(B(p, 'cd'), r.cdl),
        pwh: keep(B(p, 'pw'), r.pwh),
        pwl: keep(B(p, 'pw'), r.pwl),
        cwh: keep(B(p, 'cw'), r.cwh),
        cwl: keep(B(p, 'cw'), r.cwl),
      };
    },
  },
  {
    id: 'ts_ttm',
    name: 'TTM Squeeze (TradeSaber)',
    short: 'TTM',
    category: 'TradeSaber',
    placement: 'pane',
    doc: `Squeeze on (grey dots) when the Bollinger Bands are inside the Keltner Channel (SMA of typical price ± mult × SMA of the bar range). Breakout (orange dots) when the bands leave the channel with EMA momentum on that side. Signal: +1 / −1 entry, +2 / −2 exit of the open side. TTM Squeeze by John F. Carter. ${credit}`,
    inputs: [int('bbLen', 'Bollinger length', 21), flt('bbDev', 'Bollinger deviation', 2, 0.1, 10), int('kcLen', 'Keltner length', 21), flt('kcMult', 'Keltner multiplier', 2, 0.1, 10), int('momLen', 'Momentum length', 14), int('momEma', 'Momentum EMA', 14)],
    outputs: [
      { id: 'mom', title: 'Momentum', kind: 'histogram', color: GREEN, color2: RED, colorMode: 'macd' },
      dots('sq', 'Squeeze on', GREY, 2),
      dots('brk', 'Breakout', ORANGE, 2),
      hidden('signal', 'Signal (±1 entry, ±2 exit)'),
    ],
    compute: (d, p) => {
      const r = ttmSqueeze(d, N(p, 'bbLen'), N(p, 'bbDev'), N(p, 'kcLen'), N(p, 'kcMult'), N(p, 'momLen'), N(p, 'momEma'));
      return { mom: r.mom, sq: r.on.map((x) => (x ? 0 : NaN)), brk: r.brk.map((x) => (x ? 0 : NaN)), signal: r.signal };
    },
  },
  {
    id: 'ts_supertrend',
    name: 'TS SuperTrend (smoothed)',
    short: 'TSST',
    category: 'TradeSaber',
    placement: 'overlay',
    doc: 'SuperTrend around a smoothed price (MA type × smooth) ± ATR × multiplier (or the DualThrust range); the band ratchets and is capped by the extreme since the last flip. After TradingStudies.com; used by TradeSaber’s SuperTrend trail.',
    inputs: [sel('mode', 'Band', ['ATR', 'DualThrust']), int('len', 'Length', 14), flt('mult', 'Multiplier', 2.618, 0.1, 20, 0.001), sel('ma', 'MA type', ['HMA', 'EMA', 'SMA', 'WMA', 'VWMA']), int('smooth', 'Smooth', 14)],
    outputs: [line('up', 'Up trend', GREEN, 2), line('dn', 'Down trend', RED, 2), hidden('dir', 'Direction (+1 / −1)')],
    compute: (d, p) => tsSuperTrend(d, String(p.mode), N(p, 'len'), N(p, 'mult'), String(p.ma), N(p, 'smooth')),
  },
  {
    id: 'ts_autoqty',
    name: 'Auto Qty + R:R Target (TradeSaber)',
    short: 'AQTY',
    category: 'TradeSaber',
    placement: 'overlay',
    doc: `Entry at the recent high / low (+ offset), stop at the opposite extreme of the stop window, target at R × risk, and the size that risks at most the $ budget: floor(risk / (stop ticks × tick value)), 1…max. Long / short quantities are in the hidden outputs. ${credit}`,
    inputs: [
      int('entryRange', 'Entry window (bars)', 1),
      int('entryFrom', 'Entry starts N bars ago', 1, 0, 500),
      int('entryTicks', 'Entry offset (ticks)', 0, 0, 1000),
      int('stopRange', 'Stop window (bars)', 2),
      int('stopFrom', 'Stop starts N bars ago', 1, 0, 500),
      int('stopTicks', 'Stop offset (ticks)', 0, 0, 1000),
      flt('risk', 'Risk per trade ($)', 150, 1, 1e7, 1),
      int('maxQty', 'Max quantity', 15, 1, 100000),
      flt('rr', 'R:R target', 1, 0.1, 50, 0.1),
      flt('pointValue', 'Point value ($ per 1.0)', 1, 0.0001, 1e6, 0.01),
      int('minStop', 'Min stop (ticks) for sizing', 2, 0, 1000),
      bool('fromClose', 'Entry from closes', false),
      tickIn,
    ],
    outputs: [
      step('longEntry', 'Long entry', GREEN),
      step('shortEntry', 'Short entry', RED),
      step('longStop', 'Long stop', '#EF9A9A'),
      step('shortStop', 'Short stop', '#A5D6A7'),
      step('rrLong', 'Long target', BLUE),
      step('rrShort', 'Short target', '#AB47BC'),
      hidden('longQty', 'Long qty'),
      hidden('shortQty', 'Short qty'),
    ],
    compute: (d, p) => ({
      ...autoQty(d, {
        entryRange: N(p, 'entryRange'),
        stopRange: N(p, 'stopRange'),
        entryFrom: N(p, 'entryFrom'),
        stopFrom: N(p, 'stopFrom'),
        entryTicks: N(p, 'entryTicks'),
        stopTicks: N(p, 'stopTicks'),
        risk: N(p, 'risk'),
        maxQty: N(p, 'maxQty'),
        fromClose: B(p, 'fromClose'),
        rr: N(p, 'rr'),
        pointValue: N(p, 'pointValue'),
        tick: tickOf(d, N(p, 'tick')),
        minStopTicks: N(p, 'minStop'),
      }),
    }),
  },
];

registerIndicators(TRADESABER_INDICATORS);
