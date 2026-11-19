/**
 * Trading Alchemy Strategies (TradeStation strategy manual, 2026 edition): the bar-based strategy families with the
 * manual's order semantics: signals are evaluated on a bar's close; market = next bar's open; stop / limit orders
 * live for the next bar only; "this bar close" fills at the signal close. Reverse = 1 (the manual's default)
 * flips an open position when an opposite entry fills; InitEntries 1, AddOn 0 (no pyramiding).
 *
 * The manual almost never states defaults ("Specifies …"). Stated ones are used (Breakout Length 20, RSI divergence
 * Length 21, Stochastic 21/3/3 with 20/80, %Ds MinHook 0.35, PivStren 10, 3-line MAs 8 Mid-Keltner / 79 SMA / 89 EMA);
 * every other default is chosen here and labelled as such in the UI.
 *
 * Proprietary Trading Alchemy indicators that the manual names but never defines are approximated from the behaviour
 * it describes, and flagged [B]:
 *  - TrendCatcher / TrendDirection: a volatility trailing stop (factor × ATR, trailed from close, flips on a close
 *    through it).
 *  - Strong Trend / Alchemy Bands: Keltner bands (SMA ± factor × ATR).
 *  - Mid Keltner moving average: the SMA (Keltner centre).
 *  - Divergence sensitivity ("DivFact"): replaced by pivot strength and look-back.
 * Not implemented (need data or tools bars don't have): TICK divergence, dual-data strategies, hand-drawn trendlines,
 * Renko (no brick size), the Fibonacci retrace strategies (inputs only, no rules), manual / TradeManager exits.
 */

export interface AlBars {
  time: number[];
  open: number[];
  high: number[];
  low: number[];
  close: number[];
}

export type AlFamily =
  | 'trendCatcher' | 'maCross' | 'maSingle' | 'ma2Cross' | 'maPullback' | 'openBar' | 'floorPivots' | 'donchian'
  | 'ovbOvs' | 'bbands' | 'heikinAshi' | 'divergence' | 'strongTrend' | 'dsHook' | 'candleTrend' | 'reversalPat'
  | 'stochEntry' | 'dpo' | 'tsi' | 'rci';

export const AL_FAMILIES: Array<{ id: AlFamily; name: string; grade: 'A' | 'B'; note: string }> = [
  { id: 'trendCatcher', name: 'TrendCatcher / TrendDirection', grade: 'B', note: 'Proprietary trailing stop approximated as factor × ATR trailed from the close; flips on a close through it.' },
  { id: 'maCross', name: 'Moving Average Cross', grade: 'A', note: 'Price crosses the MA and stays ConfirmBars bars.' },
  { id: 'maSingle', name: 'Single Line Moving Average', grade: 'A', note: 'Long while MA − MA[1] > MinimumSlope, short while below −MinimumSlope.' },
  { id: 'ma2Cross', name: '2 Line MA Crossover', grade: 'A', note: 'Fast crosses slow by MinPen; stop-and-reverse.' },
  { id: 'maPullback', name: 'MvgAvg 2/3 Line (retrace entry)', grade: 'A', note: 'After the fast MA crosses the slow MA(s), a limit at the slow MA on the first pullback; exit on the cross back. 3-line defaults 8 Mid-Keltner / 79 SMA / 89 EMA (manual).' },
  { id: 'openBar', name: 'Opening Bar Breakout', grade: 'A', note: 'Buy stop above / sell stop below the session’s opening bar; stop at the opposite side of the opening bar.' },
  { id: 'floorPivots', name: 'Floor Traders Pivots', grade: 'A', note: 'Breakout stops at R1 / S1 (target R2 / S2, midpoint stop) and reversal limits at R2 / S2 (target R1 / S1).' },
  { id: 'donchian', name: 'Breakout (Donchian)', grade: 'A', note: 'Stop entries at the highest high / lowest low of Length bars (manual default 20); re-entries reset at the midline.' },
  { id: 'ovbOvs', name: 'OverBought-OverSold', grade: 'A', note: 'Long when the oscillator enters oversold, short when it enters overbought.' },
  { id: 'bbands', name: 'Bollinger Band', grade: 'A', note: 'Long after MinimumLongBars lows below the lower band (optional oscillator / MACD filters); short mirror.' },
  { id: 'heikinAshi', name: 'Heikin-Ashi Entry / Exit', grade: 'A', note: 'Long after MinConsecutiveBars bullish Heikin-Ashi candles (manual formula); short mirror.' },
  { id: 'divergence', name: 'Divergence (RSI / Stoch / MACD / CCI)', grade: 'B', note: 'Regular divergence between the last two confirmed price pivots and the oscillator; DivFact is undefined in the manual.' },
  { id: 'strongTrend', name: 'Strong Trend', grade: 'B', note: 'Alchemy Bands approximated as Keltner bands; enter on the trend start or on a pullback into the band zone; stop at the opposite band.' },
  { id: 'dsHook', name: '%Ds Hook (standard slow %D)', grade: 'A', note: 'Slow %D hooks up by ≥ MinHook (0.35, manual) from oversold; the manual’s standard-stochastic mode.' },
  { id: 'candleTrend', name: 'Candle Trend', grade: 'A', note: 'Long at the close of the first up-close candle, short at the first down-close candle.' },
  { id: 'reversalPat', name: 'Reversal Patterns (engulf / reversal bar / double bottom)', grade: 'B', note: 'New low over PivStren bars (manual 10) plus a standard engulfing, reversal bar or double bottom.' },
  { id: 'stochEntry', name: 'Stochastic Entry', grade: 'A', note: 'Long when the chosen line crosses over OverSold, short when it crosses under OverBought.' },
  { id: 'dpo', name: 'Detrended Price Oscillator', grade: 'A', note: 'DPO crosses its average.' },
  { id: 'tsi', name: 'TSI Entry', grade: 'A', note: 'Long while the True Strength Index slopes up, short while it slopes down.' },
  { id: 'rci', name: 'RCI Entry', grade: 'A', note: 'Spearman rank correlation above / below its average.' },
];

export type MaType = 'sma' | 'ema' | 'wma' | 'tri' | 'midk' | 'hull';
export type OscKind = 'slowD' | 'slowK' | 'fastK' | 'fastD' | 'rsi' | 'cci';

export interface AlParams {
  // TrendCatcher
  tcFactor: number;
  tcLen: number;
  tcEntry: -2 | -1 | 0 | 1 | 2;
  tcMaxBars: number;
  tcEntryAddAtr: number;
  // Moving averages
  maType: MaType;
  maLen: number;
  confirmBars: number;
  minSlope: number;
  slopeChangeOnly: boolean;
  fastType: MaType;
  fastLen: number;
  slowType: MaType;
  slowLen: number;
  slow2Type: MaType;
  slow2Len: number;
  threeLine: boolean;
  pullAddAtr: number;
  // Breakouts / pivots
  sessStart: number;
  obAddAtr: number;
  obMaxTrades: number;
  obReEnterSame: boolean;
  pivCamarilla: boolean;
  pivBreakout: boolean;
  pivReversal: boolean;
  pivMidPct: number;
  pivMaxTrades: number;
  dcLen: number;
  dcMaxReEntries: number;
  // Oscillators
  osc: OscKind;
  stochLen: number;
  smooth1: number;
  smooth2: number;
  rsiLen: number;
  cciLen: number;
  overSold: number;
  overBought: number;
  bbLen: number;
  bbDevs: number;
  bbMinBars: number;
  bbOscFilter: boolean;
  bbMacdFilter: 0 | 1 | -1;
  haMinBars: number;
  haOpposite: boolean;
  divOsc: 'rsi' | 'stoch' | 'macd' | 'cci';
  divLen: number;
  divStren: number;
  divLookback: number;
  divHidden: boolean;
  stLen: number;
  stFactor: number;
  stStrict: boolean;
  stBreakout: boolean;
  stZonePct: number;
  minHook: number;
  hookOs: number;
  hookOb: number;
  pivStren: number;
  closeRange: number;
  stochLine: 'fastK' | 'slowK' | 'fastD' | 'slowD';
  dpoLen: number;
  dpoAvg: number;
  tsiLong: number;
  tsiShort: number;
  rciLen: number;
  rciAvg: number;
  // Shared exit layer (distances in ATR(14) at entry — the manual's are ticks/points with no defaults)
  reverse: boolean;
  famStop: boolean;
  stopAtr: number;
  beAtr: number;
  beAddAtr: number;
  trailAtr: number;
  trailAfterAtr: number;
  t1Atr: number;
  t1Exit: number;
  t2Atr: number;
  beAfterT1: boolean;
  dynLen: number;
  dynPct: number;
  /** UTC HHMM to flatten at (−1 = off). */
  eodTime: number;
  maxHold: number;
}

export const AL_DEFAULTS: AlParams = {
  tcFactor: 3, tcLen: 10, tcEntry: -2, tcMaxBars: 5, tcEntryAddAtr: 0.1,
  maType: 'sma', maLen: 20, confirmBars: 1, minSlope: 0, slopeChangeOnly: true,
  fastType: 'midk', fastLen: 8, slowType: 'sma', slowLen: 79, slow2Type: 'ema', slow2Len: 89, threeLine: true, pullAddAtr: 0,
  sessStart: -1, obAddAtr: 0.05, obMaxTrades: 2, obReEnterSame: false,
  pivCamarilla: false, pivBreakout: true, pivReversal: true, pivMidPct: 50, pivMaxTrades: 2,
  dcLen: 20, dcMaxReEntries: 1,
  osc: 'slowD', stochLen: 14, smooth1: 3, smooth2: 3, rsiLen: 14, cciLen: 14, overSold: 20, overBought: 80,
  bbLen: 20, bbDevs: 2, bbMinBars: 1, bbOscFilter: false, bbMacdFilter: 0,
  haMinBars: 2, haOpposite: false,
  divOsc: 'rsi', divLen: 21, divStren: 2, divLookback: 49, divHidden: false,
  stLen: 20, stFactor: 2, stStrict: false, stBreakout: true, stZonePct: 50,
  minHook: 0.35, hookOs: 30, hookOb: 70, pivStren: 10, closeRange: 0.33,
  stochLine: 'slowD', dpoLen: 20, dpoAvg: 9, tsiLong: 25, tsiShort: 13, rciLen: 9, rciAvg: 9,
  reverse: true, famStop: true, stopAtr: 2, beAtr: 0, beAddAtr: 0, trailAtr: 0, trailAfterAtr: 1,
  t1Atr: 0, t1Exit: 50, t2Atr: 0, beAfterT1: true, dynLen: 0, dynPct: 100, eodTime: -1, maxHold: 0,
};

/** Defaults the manual states (everything else in AL_DEFAULTS is chosen here). */
export const AL_BOOK_DEFAULTS: Partial<Record<keyof AlParams, string>> = {
  dcLen: 'manual: Length 20',
  fastLen: 'manual: 8 Mid-Keltner',
  slowLen: 'manual: 79 SMA',
  slow2Len: 'manual: 89 EMA',
  minHook: 'manual: MinHook 0.35',
  pivStren: 'manual: PivStren 10',
  divLookback: 'manual: RSI Len 49',
  divStren: 'manual: RSI Stren 2',
  divLen: 'manual: RSI Length 21',
  reverse: 'manual: Reverse 1',
};

// ─── Series helpers ───

const NaNs = (n: number) => new Array<number>(n).fill(NaN);
const ok = (x: number) => Number.isFinite(x);

export function smaS(x: number[], len: number): number[] {
  const out = NaNs(x.length);
  let s = 0, c = 0;
  for (let i = 0; i < x.length; i++) {
    if (ok(x[i])) {
      s += x[i];
      c++;
    }
    if (i >= len && ok(x[i - len])) {
      s -= x[i - len];
      c--;
    }
    if (i >= len - 1 && c === len) out[i] = s / len;
  }
  return out;
}
export function emaS(x: number[], len: number): number[] {
  const out = NaNs(x.length);
  const a = 2 / (len + 1);
  let e = NaN;
  for (let i = 0; i < x.length; i++) {
    if (!ok(x[i])) continue;
    e = ok(e) ? e + a * (x[i] - e) : x[i];
    out[i] = e;
  }
  return out;
}
function wmaS(x: number[], len: number): number[] {
  const out = NaNs(x.length);
  const den = (len * (len + 1)) / 2;
  for (let i = len - 1; i < x.length; i++) {
    let s = 0, bad = false;
    for (let k = 0; k < len; k++) {
      const v = x[i - k];
      if (!ok(v)) {
        bad = true;
        break;
      }
      s += v * (len - k);
    }
    if (!bad) out[i] = s / den;
  }
  return out;
}
export function maOf(type: MaType, x: number[], len: number): number[] {
  const L = Math.max(1, Math.round(len));
  switch (type) {
    case 'ema':
      return emaS(x, L);
    case 'wma':
      return wmaS(x, L);
    case 'tri':
      return smaS(smaS(x, Math.ceil(L / 2)), Math.floor(L / 2) + 1);
    case 'hull': {
      const a = wmaS(x, Math.max(1, Math.floor(L / 2))), b = wmaS(x, L);
      return wmaS(a.map((v, i) => 2 * v - b[i]), Math.max(1, Math.floor(Math.sqrt(L))));
    }
    default:
      return smaS(x, L); // sma; 'midk' = Mid-Keltner (undefined in the manual) = SMA
  }
}
export function atrS(b: AlBars, len = 14): number[] {
  const n = b.close.length;
  const out = NaNs(n);
  let a = NaN;
  for (let i = 0; i < n; i++) {
    const tr = i ? Math.max(b.high[i] - b.low[i], Math.abs(b.high[i] - b.close[i - 1]), Math.abs(b.low[i] - b.close[i - 1])) : b.high[i] - b.low[i];
    a = i < len ? (i ? (a * i + tr) / (i + 1) : tr) : (a * (len - 1) + tr) / len;
    out[i] = a;
  }
  return out;
}
const hh = (x: number[], i: number, len: number) => {
  let m = -Infinity;
  for (let k = Math.max(0, i - len + 1); k <= i; k++) m = Math.max(m, x[k]);
  return m;
};
const ll = (x: number[], i: number, len: number) => {
  let m = Infinity;
  for (let k = Math.max(0, i - len + 1); k <= i; k++) m = Math.min(m, x[k]);
  return m;
};
export function stochS(b: AlBars, len: number, s1: number, s2: number) {
  const n = b.close.length;
  const fastK = NaNs(n);
  for (let i = len - 1; i < n; i++) {
    const h = hh(b.high, i, len), l = ll(b.low, i, len);
    fastK[i] = h > l ? (100 * (b.close[i] - l)) / (h - l) : 50;
  }
  const fastD = smaS(fastK, s1);
  const slowK = fastD;
  const slowD = smaS(slowK, s2);
  return { fastK, fastD, slowK, slowD };
}
export function rsiS(x: number[], len: number): number[] {
  const out = NaNs(x.length);
  let up = 0, dn = 0;
  for (let i = 1; i < x.length; i++) {
    const ch = x[i] - x[i - 1];
    const u = Math.max(ch, 0), d = Math.max(-ch, 0);
    if (i <= len) {
      up += u / len;
      dn += d / len;
      if (i === len) out[i] = dn === 0 ? 100 : 100 - 100 / (1 + up / dn);
    } else {
      up = (up * (len - 1) + u) / len;
      dn = (dn * (len - 1) + d) / len;
      out[i] = dn === 0 ? 100 : 100 - 100 / (1 + up / dn);
    }
  }
  return out;
}
export function cciS(b: AlBars, len: number): number[] {
  const tp = b.close.map((c, i) => (b.high[i] + b.low[i] + c) / 3);
  const m = smaS(tp, len);
  return tp.map((v, i) => {
    if (!ok(m[i])) return NaN;
    let md = 0;
    for (let k = i - len + 1; k <= i; k++) md += Math.abs(tp[k] - m[i]);
    md /= len;
    return md > 0 ? (v - m[i]) / (0.015 * md) : 0;
  });
}
export function heikinAshi(b: AlBars) {
  const n = b.close.length;
  const o = NaNs(n), c = NaNs(n), h = NaNs(n), l = NaNs(n);
  for (let i = 0; i < n; i++) {
    c[i] = (b.open[i] + b.high[i] + b.low[i] + b.close[i]) / 4;
    o[i] = i ? (o[i - 1] + c[i - 1]) / 2 : (b.open[i] + b.close[i]) / 2;
    h[i] = Math.max(b.high[i], o[i], c[i]);
    l[i] = Math.min(b.low[i], o[i], c[i]);
  }
  return { o, h, l, c };
}
/** Volatility trailing stop (TrendCatcher approximation): trend +1/−1 and the stop line. */
export function trendCatcherLine(b: AlBars, factor: number, len: number) {
  const n = b.close.length;
  const atr = atrS(b, len);
  const trend = new Array<number>(n).fill(0), stop = NaNs(n);
  for (let i = 0; i < n; i++) {
    const c = b.close[i];
    if (i < len) continue;
    const d = factor * atr[i];
    const pt = trend[i - 1], ps = stop[i - 1];
    if (!pt) {
      trend[i] = c >= (b.high[i] + b.low[i]) / 2 ? 1 : -1;
      stop[i] = trend[i] === 1 ? c - d : c + d;
      continue;
    }
    if (pt === 1) {
      if (c < ps) {
        trend[i] = -1;
        stop[i] = c + d;
      } else {
        trend[i] = 1;
        stop[i] = Math.max(ps, c - d);
      }
    } else if (c > ps) {
      trend[i] = 1;
      stop[i] = c - d;
    } else {
      trend[i] = -1;
      stop[i] = Math.min(ps, c + d);
    }
  }
  return { trend, stop, atr };
}
/** Confirmed pivot lows / highs (strength bars each side). Known `stren` bars after the pivot. */
function pivots(x: number[], stren: number, high: boolean): number[] {
  const out: number[] = [];
  for (let i = stren; i < x.length - stren; i++) {
    let isP = true;
    for (let k = 1; k <= stren && isP; k++) {
      if (high ? x[i - k] > x[i] || x[i + k] >= x[i] : x[i - k] < x[i] || x[i + k] <= x[i]) isP = false;
    }
    if (isP) out.push(i);
  }
  return out;
}
const dayKey = (t: number) => Math.floor(t / 86_400_000);
const hhmm = (t: number) => {
  const d = new Date(t);
  return d.getUTCHours() * 100 + d.getUTCMinutes();
};
/** Session id: UTC day, or the day that starts at sessStart (UTC HHMM). */
function sessionKey(t: number, sessStart: number): number {
  if (sessStart < 0) return dayKey(t);
  const off = (Math.floor(sessStart / 100) * 60 + (sessStart % 100)) * 60_000;
  return dayKey(t - off);
}

// ─── Orders and the simulator ───

export interface AlOrder {
  dir: 1 | -1;
  /** market = next open; close = this bar's close; stop / limit at `price` on the next bar; exit = flatten at next open. */
  type: 'market' | 'close' | 'stop' | 'limit' | 'exit';
  price?: number;
  tag: string;
  /** Family-set initial stop / target for the trade (overrides the exit layer's fixed ones when tighter / set). */
  stop?: number;
  target?: number;
}
export interface AlFill {
  i: number;
  price: number;
  frac: number;
  reason: string;
}
export interface AlTrade {
  dir: 1 | -1;
  tag: string;
  i: number;
  entry: number;
  risk: number;
  stop0: number;
  exits: AlFill[];
  exitI: number;
  exitPx: number;
  r: number;
  open: boolean;
}
export interface AlLine {
  id: string;
  title: string;
  color: string;
  values: number[];
  dash?: boolean;
}
export interface AlResult {
  family: AlFamily;
  trades: AlTrade[];
  signals: Array<{ i: number; dir: 1 | -1; type: AlOrder['type']; price: number; tag: string }>;
  lines: AlLine[];
  /** Exit-layer stop per bar while in a position (for drawing). */
  stopLine: number[];
  stats: { trades: number; winRate: number; avgR: number; totalR: number; pf: number; maxDDR: number };
  /** Pending order(s) for the next bar after the last closed bar. */
  pending: AlOrder[];
}

interface Fam {
  orders: AlOrder[][];
  lines: AlLine[];
  /** Structural trailing stop for longs / shorts per bar (used when famStop is on). */
  famStopL?: number[];
  famStopS?: number[];
}

export function runAlchemy(family: AlFamily, b: AlBars, params: Partial<AlParams> = {}): AlResult {
  const P: AlParams = { ...AL_DEFAULTS, ...params };
  const fam = buildFamily(family, b, P);
  return simulate(family, b, P, fam);
}

function buildFamily(family: AlFamily, b: AlBars, P: AlParams): Fam {
  const n = b.close.length;
  const C = b.close, H = b.high, L = b.low, O = b.open;
  const orders: AlOrder[][] = Array.from({ length: n }, () => []);
  const lines: AlLine[] = [];
  const at = (i: number, o: AlOrder) => orders[i].push(o);
  const atr = atrS(b, 14);
  const crossUp = (a: number[], c: number[] | number, i: number) => {
    const c0 = typeof c === 'number' ? c : c[i], c1 = typeof c === 'number' ? c : c[i - 1];
    return i > 0 && ok(a[i]) && ok(a[i - 1]) && ok(c0) && ok(c1) && a[i] > c0 && a[i - 1] <= c1;
  };
  const crossDn = (a: number[], c: number[] | number, i: number) => {
    const c0 = typeof c === 'number' ? c : c[i], c1 = typeof c === 'number' ? c : c[i - 1];
    return i > 0 && ok(a[i]) && ok(a[i - 1]) && ok(c0) && ok(c1) && a[i] < c0 && a[i - 1] >= c1;
  };
  const oscOf = (k: OscKind) => {
    if (k === 'rsi') return rsiS(C, P.rsiLen);
    if (k === 'cci') return cciS(b, P.cciLen);
    const s = stochS(b, P.stochLen, P.smooth1, P.smooth2);
    return s[k];
  };

  switch (family) {
    case 'trendCatcher': {
      const { trend, stop } = trendCatcherLine(b, P.tcFactor, P.tcLen);
      let flipAt = -1, flipLvl = NaN, entries = 0;
      for (let i = 1; i < n; i++) {
        if (!trend[i]) continue;
        const flip = trend[i] !== trend[i - 1] && trend[i - 1] !== 0;
        const d = trend[i] as 1 | -1;
        if (flip) {
          flipAt = i;
          flipLvl = stop[i - 1];
          entries = 0;
          if (P.tcEntry === -2) at(i, { dir: d, type: 'close', tag: 'TC flip' });
          else if (P.tcEntry >= 0) at(i, { dir: (-d) as 1 | -1, type: 'exit', tag: 'TC flip' });
        }
        if (P.tcEntry === -1) at(i, { dir: (-d) as 1 | -1, type: 'stop', price: stop[i], tag: 'TC stop' });
        else if (P.tcEntry === 0 && flipAt >= 0 && i - flipAt < P.tcMaxBars && entries === 0)
          at(i, { dir: d, type: 'limit', price: flipLvl, tag: 'TC limit at last stop' });
        else if ((P.tcEntry === 1 || P.tcEntry === 2) && flipAt >= 0 && entries < 1) {
          const lvl = stop[i] + d * P.tcEntryAddAtr * atr[i];
          if (P.tcEntry === 1) at(i, { dir: d, type: 'limit', price: lvl, tag: 'TC pullback limit' });
          else if (d === 1 ? L[i] <= lvl : H[i] >= lvl) {
            at(i, { dir: d, type: 'market', tag: 'TC pullback' });
            entries++;
          }
        }
      }
      const up = stop.map((s, i) => (trend[i] === 1 ? s : NaN)), dn = stop.map((s, i) => (trend[i] === -1 ? s : NaN));
      lines.push({ id: 'tcUp', title: 'TrendCatcher (up)', color: '#26a69a', values: up }, { id: 'tcDn', title: 'TrendCatcher (down)', color: '#ef5350', values: dn });
      return { orders, lines, famStopL: up, famStopS: dn };
    }
    case 'maCross': {
      const m = maOf(P.maType, C, P.maLen);
      const cb = Math.max(1, P.confirmBars);
      for (let i = cb; i < n; i++) {
        const k = i - cb + 1;
        if (crossUp(C, m, k) && C.slice(k, i + 1).every((c, j) => c > m[k + j])) at(i, { dir: 1, type: 'market', tag: 'MA cross' });
        if (crossDn(C, m, k) && C.slice(k, i + 1).every((c, j) => c < m[k + j])) at(i, { dir: -1, type: 'market', tag: 'MA cross' });
      }
      lines.push({ id: 'ma', title: `${P.maType.toUpperCase()} ${P.maLen}`, color: '#f2a93b', values: m });
      return { orders, lines };
    }
    case 'maSingle': {
      const m = maOf(P.maType, C, P.maLen);
      let st = 0;
      for (let i = 1; i < n; i++) {
        if (!ok(m[i]) || !ok(m[i - 1])) continue;
        const sl = m[i] - m[i - 1];
        const s = sl > P.minSlope ? 1 : sl < -P.minSlope ? -1 : 0;
        if (s && (s !== st || !P.slopeChangeOnly)) at(i, { dir: s as 1 | -1, type: 'market', tag: 'MA slope' });
        if (s) st = s;
      }
      lines.push({ id: 'ma', title: `${P.maType.toUpperCase()} ${P.maLen}`, color: '#f2a93b', values: m });
      return { orders, lines };
    }
    case 'ma2Cross': {
      const f = maOf(P.fastType, C, P.fastLen), s = maOf(P.slowType, C, P.slowLen);
      for (let i = 1; i < n; i++) {
        if (crossUp(f, s, i)) at(i, { dir: 1, type: 'market', tag: 'MA2 cross' });
        if (crossDn(f, s, i)) at(i, { dir: -1, type: 'market', tag: 'MA2 cross' });
      }
      lines.push({ id: 'f', title: `Fast ${P.fastLen}`, color: '#4fc3f7', values: f }, { id: 's', title: `Slow ${P.slowLen}`, color: '#f2a93b', values: s });
      return { orders, lines };
    }
    case 'maPullback': {
      const f = maOf(P.fastType, C, P.fastLen), s1 = maOf(P.slowType, C, P.slowLen);
      const s2 = P.threeLine ? maOf(P.slow2Type, C, P.slow2Len) : s1;
      let st = 0, armed = false;
      for (let i = 1; i < n; i++) {
        if (!ok(f[i]) || !ok(s1[i]) || !ok(s2[i])) continue;
        const above = f[i] > Math.max(s1[i], s2[i]), below = f[i] < Math.min(s1[i], s2[i]);
        const now = above ? 1 : below ? -1 : st;
        if (now !== st) {
          if (st !== 0) at(i, { dir: (-st) as 1 | -1, type: 'exit', tag: 'MA cross back' });
          st = now;
          armed = true;
        }
        if (armed && st) {
          // Nearest slow MA on the pullback side.
          const lvl = (st === 1 ? Math.max(s1[i], s2[i]) : Math.min(s1[i], s2[i])) + st * P.pullAddAtr * atr[i];
          if (st === 1 ? L[i] <= lvl : H[i] >= lvl) armed = false; // touched this bar → the order below fills next bar only if it comes back
          else at(i, { dir: st as 1 | -1, type: 'limit', price: lvl, tag: 'MA pullback' });
        }
      }
      lines.push({ id: 'f', title: `Fast ${P.fastLen}`, color: '#4fc3f7', values: f }, { id: 's1', title: `Slow ${P.slowLen}`, color: '#f2a93b', values: s1 });
      if (P.threeLine) lines.push({ id: 's2', title: `Slow ${P.slow2Len}`, color: '#ef5350', values: s2 });
      return { orders, lines };
    }
    case 'openBar': {
      const obH = NaNs(n), obL = NaNs(n);
      let key = NaN, hi = NaN, lo = NaN, trades = 0, lastDir = 0;
      for (let i = 0; i < n; i++) {
        const k = sessionKey(b.time[i], P.sessStart);
        if (k !== key) {
          key = k;
          hi = H[i];
          lo = L[i];
          trades = 0;
          lastDir = 0;
        }
        obH[i] = hi;
        obL[i] = lo;
        const add = P.obAddAtr * atr[i];
        const longOk = P.obReEnterSame || lastDir !== 1, shortOk = P.obReEnterSame || lastDir !== -1;
        if (trades < P.obMaxTrades && i + 1 < n && sessionKey(b.time[i + 1], P.sessStart) === key) {
          if (longOk && C[i] < hi + add) at(i, { dir: 1, type: 'stop', price: hi + add, tag: 'Opening bar high', stop: lo });
          if (shortOk && C[i] > lo - add) at(i, { dir: -1, type: 'stop', price: lo - add, tag: 'Opening bar low', stop: hi });
        }
        // Count fills from the previous bar's orders.
        if (i > 0 && sessionKey(b.time[i - 1], P.sessStart) === key)
          for (const o of orders[i - 1])
            if (o.type === 'stop' && (o.dir === 1 ? H[i] >= o.price! : L[i] <= o.price!)) {
              trades++;
              lastDir = o.dir;
            }
      }
      lines.push({ id: 'obh', title: 'Opening bar high', color: '#26a69a', values: obH, dash: true }, { id: 'obl', title: 'Opening bar low', color: '#ef5350', values: obL, dash: true });
      return { orders, lines };
    }
    case 'floorPivots': {
      const Pv = NaNs(n), R1 = NaNs(n), R2 = NaNs(n), S1 = NaNs(n), S2 = NaNs(n);
      let key = NaN, dH = -Infinity, dL = Infinity, dC = NaN;
      let p = NaN, r1 = NaN, r2 = NaN, s1 = NaN, s2 = NaN, trades = 0;
      for (let i = 0; i < n; i++) {
        const k = sessionKey(b.time[i], P.sessStart);
        if (k !== key) {
          if (ok(dC)) {
            const rg = dH - dL;
            p = (dH + dL + dC) / 3;
            if (P.pivCamarilla) {
              r1 = dC + (rg * 1.1) / 12;
              r2 = dC + (rg * 1.1) / 6;
              s1 = dC - (rg * 1.1) / 12;
              s2 = dC - (rg * 1.1) / 6;
            } else {
              r1 = 2 * p - dL;
              s1 = 2 * p - dH;
              r2 = p + rg;
              s2 = p - rg;
            }
          }
          key = k;
          dH = -Infinity;
          dL = Infinity;
          trades = 0;
        }
        dH = Math.max(dH, H[i]);
        dL = Math.min(dL, L[i]);
        dC = C[i];
        Pv[i] = p;
        R1[i] = r1;
        R2[i] = r2;
        S1[i] = s1;
        S2[i] = s2;
        if (!ok(p)) continue;
        if (i > 0) for (const o of orders[i - 1]) if (o.type !== 'exit' && (o.type === 'stop' ? (o.dir === 1 ? H[i] >= o.price! : L[i] <= o.price!) : o.dir === 1 ? L[i] <= o.price! : H[i] >= o.price!)) trades++;
        if (trades >= P.pivMaxTrades || i + 1 >= n || sessionKey(b.time[i + 1], P.sessStart) !== key) continue;
        const mid = (P.pivMidPct / 100);
        if (P.pivBreakout) {
          if (C[i] < r1) at(i, { dir: 1, type: 'stop', price: r1, tag: 'R1 breakout', stop: p + mid * (r1 - p), target: r2 });
          if (C[i] > s1) at(i, { dir: -1, type: 'stop', price: s1, tag: 'S1 breakout', stop: p - mid * (p - s1), target: s2 });
        }
        if (P.pivReversal) {
          if (C[i] < r2) at(i, { dir: -1, type: 'limit', price: r2, tag: 'R2 reversal', target: r1 });
          if (C[i] > s2) at(i, { dir: 1, type: 'limit', price: s2, tag: 'S2 reversal', target: s1 });
        }
      }
      lines.push(
        { id: 'p', title: 'Pivot', color: '#f2a93b', values: Pv },
        { id: 'r1', title: 'R1', color: '#ef5350', values: R1, dash: true },
        { id: 'r2', title: 'R2', color: '#ef5350', values: R2 },
        { id: 's1', title: 'S1', color: '#26a69a', values: S1, dash: true },
        { id: 's2', title: 'S2', color: '#26a69a', values: S2 },
      );
      return { orders, lines };
    }
    case 'donchian': {
      const up = NaNs(n), dn = NaNs(n);
      let lastDir = 0, cnt = 0;
      for (let i = P.dcLen - 1; i < n; i++) {
        up[i] = hh(H, i, P.dcLen);
        dn[i] = ll(L, i, P.dcLen);
        const mid = (up[i] + dn[i]) / 2;
        // Fills of the previous bar's stops.
        if (i > 0)
          for (const o of orders[i - 1])
            if (o.dir === 1 ? H[i] >= o.price! : L[i] <= o.price!) {
              cnt = o.dir === lastDir ? cnt + 1 : 1;
              lastDir = o.dir;
            }
        if (lastDir && (lastDir === 1 ? L[i] <= mid : H[i] >= mid)) cnt = 0; // midline reset
        const canL = lastDir !== 1 || cnt < P.dcMaxReEntries, canS = lastDir !== -1 || cnt < P.dcMaxReEntries;
        if (canL) at(i, { dir: 1, type: 'stop', price: up[i] + 1e-9, tag: `Breakout ${P.dcLen}` });
        if (canS) at(i, { dir: -1, type: 'stop', price: dn[i] - 1e-9, tag: `Breakout ${P.dcLen}` });
      }
      lines.push({ id: 'up', title: `Highest ${P.dcLen}`, color: '#26a69a', values: up }, { id: 'dn', title: `Lowest ${P.dcLen}`, color: '#ef5350', values: dn });
      return { orders, lines };
    }
    case 'ovbOvs': {
      const o = oscOf(P.osc);
      for (let i = 1; i < n; i++) {
        if (crossDn(o, P.overSold, i)) at(i, { dir: 1, type: 'market', tag: `${P.osc} oversold` });
        if (crossUp(o, P.overBought, i)) at(i, { dir: -1, type: 'market', tag: `${P.osc} overbought` });
      }
      return { orders, lines };
    }
    case 'bbands': {
      const m = smaS(C, P.bbLen);
      const sd = C.map((_, i) => {
        if (!ok(m[i])) return NaN;
        let s = 0;
        for (let k = i - P.bbLen + 1; k <= i; k++) s += (C[k] - m[i]) ** 2;
        return Math.sqrt(s / P.bbLen);
      });
      const upB = m.map((v, i) => v + P.bbDevs * sd[i]), loB = m.map((v, i) => v - P.bbDevs * sd[i]);
      const osc = P.bbOscFilter ? oscOf(P.osc) : undefined;
      const e26 = emaS(C, 26);
      const macd = emaS(C, 12).map((v, i) => v - e26[i]);
      const sig = emaS(macd, 9);
      let below = 0, above = 0;
      for (let i = 0; i < n; i++) {
        below = L[i] < loB[i] ? below + 1 : 0;
        above = H[i] > upB[i] ? above + 1 : 0;
        const mOkL = P.bbMacdFilter === 0 || (P.bbMacdFilter === 1 ? macd[i] > sig[i] : macd[i] < sig[i]);
        const mOkS = P.bbMacdFilter === 0 || (P.bbMacdFilter === 1 ? macd[i] < sig[i] : macd[i] > sig[i]);
        if (below === P.bbMinBars && (!osc || osc[i] <= P.overSold) && mOkL) at(i, { dir: 1, type: 'market', tag: 'Below lower band' });
        if (above === P.bbMinBars && (!osc || osc[i] >= P.overBought) && mOkS) at(i, { dir: -1, type: 'market', tag: 'Above upper band' });
      }
      lines.push({ id: 'm', title: `SMA ${P.bbLen}`, color: '#f2a93b', values: m }, { id: 'u', title: 'Upper band', color: '#7e8aa3', values: upB }, { id: 'l', title: 'Lower band', color: '#7e8aa3', values: loB });
      return { orders, lines };
    }
    case 'heikinAshi': {
      const ha = heikinAshi(b);
      let up = 0, dn = 0;
      for (let i = 0; i < n; i++) {
        up = ha.c[i] > ha.o[i] ? up + 1 : 0;
        dn = ha.c[i] < ha.o[i] ? dn + 1 : 0;
        const s = P.haOpposite ? -1 : 1;
        if (up === P.haMinBars) at(i, { dir: s as 1 | -1, type: 'market', tag: 'Heikin-Ashi bullish' });
        if (dn === P.haMinBars) at(i, { dir: -s as 1 | -1, type: 'market', tag: 'Heikin-Ashi bearish' });
      }
      return { orders, lines };
    }
    case 'divergence': {
      const osc =
        P.divOsc === 'rsi' ? rsiS(C, P.divLen)
        : P.divOsc === 'stoch' ? stochS(b, 21, 3, 3).slowD
        : P.divOsc === 'cci' ? cciS(b, P.cciLen)
        : (() => {
            const e26 = emaS(C, 26);
            const m = emaS(C, 12).map((v, i) => v - e26[i]);
            const s = emaS(m, 9);
            return m.map((v, i) => v - s[i]);
          })();
      const s = P.divStren;
      const lows = pivots(L, s, false), highs = pivots(H, s, true);
      const check = (piv: number[], dir: 1 | -1, px: number[]) => {
        for (let k = 1; k < piv.length; k++) {
          const a = piv[k - 1], c = piv[k];
          if (c - a > P.divLookback || c - a < 3) continue;
          if (!ok(osc[a]) || !ok(osc[c])) continue;
          const pr = dir === 1 ? px[c] < px[a] : px[c] > px[a];
          const os = dir === 1 ? osc[c] > osc[a] : osc[c] < osc[a];
          const hid = dir === 1 ? px[c] > px[a] && osc[c] < osc[a] : px[c] < px[a] && osc[c] > osc[a];
          if ((pr && os) || (P.divHidden && hid)) at(c + s, { dir, type: 'market', tag: `${P.divOsc.toUpperCase()} ${pr && os ? 'divergence' : 'hidden divergence'}`, stop: px[c] });
        }
      };
      check(lows, 1, L);
      check(highs, -1, H);
      return { orders, lines };
    }
    case 'strongTrend': {
      const mid = smaS(C, P.stLen);
      const a = atrS(b, P.stLen);
      const upB = mid.map((m, i) => m + P.stFactor * a[i]), loB = mid.map((m, i) => m - P.stFactor * a[i]);
      let tr = 0, entries = 0;
      for (let i = 1; i < n; i++) {
        if (!ok(mid[i])) continue;
        const upHit = (P.stStrict ? C[i] : H[i]) > upB[i], dnHit = (P.stStrict ? C[i] : L[i]) < loB[i];
        const prev = tr;
        if (upHit && tr !== 1) tr = 1;
        else if (dnHit && tr !== -1) tr = -1;
        if (tr !== prev) {
          entries = 0;
          if (prev !== 0) at(i, { dir: (-prev) as 1 | -1, type: 'exit', tag: 'Strong trend ended' });
          if (P.stBreakout && prev !== 0) at(i, { dir: tr as 1 | -1, type: 'market', tag: 'Strong trend start' });
        }
        if (!P.stBreakout && tr && entries === 0 && tr === prev) {
          const lvl = tr === 1 ? mid[i] - (P.stZonePct / 100) * (mid[i] - loB[i]) : mid[i] + (P.stZonePct / 100) * (upB[i] - mid[i]);
          at(i, { dir: tr as 1 | -1, type: 'limit', price: lvl, tag: 'Strong trend pullback' });
          if (tr === 1 ? L[i] <= lvl : H[i] >= lvl) entries++;
        }
      }
      lines.push({ id: 'm', title: 'Mid', color: '#f2a93b', values: mid }, { id: 'u', title: 'Upper band', color: '#26a69a', values: upB }, { id: 'l', title: 'Lower band', color: '#ef5350', values: loB });
      return { orders, lines, famStopL: loB, famStopS: upB };
    }
    case 'dsHook': {
      const d = stochS(b, P.stochLen, P.smooth1, P.smooth2).slowD;
      for (let i = 2; i < n; i++) {
        if (!ok(d[i - 2])) continue;
        const hookUp = d[i] - d[i - 1] >= P.minHook && d[i - 1] - d[i - 2] < 0;
        const hookDn = d[i - 1] - d[i] >= P.minHook && d[i - 1] - d[i - 2] > 0;
        if (hookUp && (P.hookOs < 0 || d[i - 1] <= P.hookOs)) at(i, { dir: 1, type: 'market', tag: '%D hook up' });
        if (hookDn && (P.hookOb < 0 || d[i - 1] >= P.hookOb)) at(i, { dir: -1, type: 'market', tag: '%D hook down' });
      }
      return { orders, lines };
    }
    case 'candleTrend': {
      for (let i = 1; i < n; i++) {
        if (C[i] > O[i] && !(C[i - 1] > O[i - 1])) at(i, { dir: 1, type: 'close', tag: 'First up-close candle' });
        if (C[i] < O[i] && !(C[i - 1] < O[i - 1])) at(i, { dir: -1, type: 'close', tag: 'First down-close candle' });
      }
      return { orders, lines };
    }
    case 'reversalPat': {
      const lowP = pivots(L, 3, false), highP = pivots(H, 3, true);
      for (let i = P.pivStren; i < n; i++) {
        const rg = H[i] - L[i];
        if (!(rg > 0)) continue;
        const newLow = L[i] <= ll(L, i - 1, P.pivStren), newHigh = H[i] >= hh(H, i - 1, P.pivStren);
        const topClose = (C[i] - L[i]) / rg >= 1 - P.closeRange, botClose = (H[i] - C[i]) / rg >= 1 - P.closeRange;
        const bullEng = C[i] > O[i] && C[i - 1] < O[i - 1] && C[i] >= O[i - 1] && O[i] <= C[i - 1];
        const bearEng = C[i] < O[i] && C[i - 1] > O[i - 1] && C[i] <= O[i - 1] && O[i] >= C[i - 1];
        const tol = 0.25 * atr[i];
        const dbl = lowP.some((p) => p < i - 3 && p >= i - 40 && p + 3 <= i && Math.abs(L[p] - L[i]) <= tol);
        const dtop = highP.some((p) => p < i - 3 && p >= i - 40 && p + 3 <= i && Math.abs(H[p] - H[i]) <= tol);
        // Double bottom: the earlier low need not be exceeded; the reversal bar / engulf need a new low.
        if ((newLow && (bullEng || topClose)) || (dbl && topClose && L[i] <= ll(L, i - 1, 3)))
          at(i, { dir: 1, type: 'market', tag: bullEng ? 'Bullish engulfing' : dbl ? 'Double bottom' : 'Bullish reversal bar', stop: L[i] });
        if ((newHigh && (bearEng || botClose)) || (dtop && botClose && H[i] >= hh(H, i - 1, 3)))
          at(i, { dir: -1, type: 'market', tag: bearEng ? 'Bearish engulfing' : dtop ? 'Double top' : 'Bearish reversal bar', stop: H[i] });
      }
      return { orders, lines };
    }
    case 'stochEntry': {
      const s = stochS(b, P.stochLen, P.smooth1, P.smooth2)[P.stochLine];
      for (let i = 1; i < n; i++) {
        if (crossUp(s, P.overSold, i)) at(i, { dir: 1, type: 'market', tag: `${P.stochLine} over ${P.overSold}` });
        if (crossDn(s, P.overBought, i)) at(i, { dir: -1, type: 'market', tag: `${P.stochLine} under ${P.overBought}` });
      }
      return { orders, lines };
    }
    case 'dpo': {
      const m = smaS(C, P.dpoLen);
      const sh = Math.floor(P.dpoLen / 2) + 1;
      const dpo = C.map((c, i) => (i - sh >= 0 && ok(m[i - sh]) ? c - m[i - sh] : NaN));
      const av = smaS(dpo, P.dpoAvg);
      for (let i = 1; i < n; i++) {
        if (crossUp(dpo, av, i)) at(i, { dir: 1, type: 'market', tag: 'DPO over its average' });
        if (crossDn(dpo, av, i)) at(i, { dir: -1, type: 'market', tag: 'DPO under its average' });
      }
      return { orders, lines };
    }
    case 'tsi': {
      const mom = C.map((c, i) => (i ? c - C[i - 1] : 0));
      const num = emaS(emaS(mom, P.tsiLong), P.tsiShort), den = emaS(emaS(mom.map(Math.abs), P.tsiLong), P.tsiShort);
      const t = num.map((v, i) => (den[i] > 0 ? (100 * v) / den[i] : NaN));
      let st = 0;
      for (let i = Math.max(P.tsiLong, P.tsiShort); i < n; i++) {
        const s = t[i] > t[i - 1] ? 1 : t[i] < t[i - 1] ? -1 : st;
        if (s !== st && s) at(i, { dir: s as 1 | -1, type: 'market', tag: s === 1 ? 'TSI turned up' : 'TSI turned down' });
        st = s;
      }
      return { orders, lines };
    }
    case 'rci': {
      const len = Math.max(3, P.rciLen);
      const r = NaNs(n);
      for (let i = len - 1; i < n; i++) {
        const w = C.slice(i - len + 1, i + 1);
        const order = w.map((v, k) => ({ v, k })).sort((a, z) => z.v - a.v);
        const rank = new Array<number>(len);
        order.forEach((x, j) => (rank[x.k] = j + 1));
        let d2 = 0;
        for (let k = 0; k < len; k++) d2 += (len - k - rank[k]) ** 2; // time rank: newest = 1
        r[i] = (1 - (6 * d2) / (len * (len * len - 1))) * 100;
      }
      const av = smaS(r, P.rciAvg);
      for (let i = 1; i < n; i++) {
        if (crossUp(r, av, i)) at(i, { dir: 1, type: 'market', tag: 'RCI over its average' });
        if (crossDn(r, av, i)) at(i, { dir: -1, type: 'market', tag: 'RCI under its average' });
      }
      return { orders, lines };
    }
  }
}

function simulate(family: AlFamily, b: AlBars, P: AlParams, fam: Fam): AlResult {
  const n = b.close.length;
  const { open: O, high: H, low: L, close: C } = b;
  const atr = atrS(b, 14);
  const trades: AlTrade[] = [];
  const signals: AlResult['signals'] = [];
  const stopLine = NaNs(n);
  type Pos = { t: AlTrade; qty: number; hi: number; lo: number; atrE: number; be: boolean; trail: boolean; t1Done: boolean; famStop?: number; famTarget?: number; stop: number; t1: number; t2: number };
  let pos: Pos | undefined;

  const close = (i: number, px: number, frac: number, reason: string) => {
    if (!pos) return;
    const f = Math.min(frac, pos.qty);
    pos.t.exits.push({ i, price: px, frac: f, reason });
    pos.qty -= f;
    if (pos.qty <= 1e-9) {
      const t = pos.t;
      const tot = t.exits.reduce((s, x) => s + x.frac, 0);
      t.exitPx = t.exits.reduce((s, x) => s + x.price * x.frac, 0) / tot;
      t.exitI = i;
      t.r = (t.dir * (t.exitPx - t.entry)) / t.risk;
      t.open = false;
      pos = undefined;
    }
  };
  const open = (i: number, o: AlOrder, px: number) => {
    const atrE = atr[Math.max(0, i - 1)] || atr[i] || Math.abs(px) * 0.001;
    let stop0 = P.stopAtr > 0 ? px - o.dir * P.stopAtr * atrE : NaN;
    if (P.famStop && o.stop !== undefined && ok(o.stop) && o.dir * (px - o.stop) > 0) stop0 = ok(stop0) ? (o.dir === 1 ? Math.max(stop0, o.stop) : Math.min(stop0, o.stop)) : o.stop;
    const risk = ok(stop0) && Math.abs(px - stop0) > 0 ? Math.abs(px - stop0) : atrE;
    const t: AlTrade = { dir: o.dir, tag: o.tag, i, entry: px, risk, stop0, exits: [], exitI: i, exitPx: px, r: 0, open: true };
    trades.push(t);
    pos = { t, qty: 1, hi: px, lo: px, atrE, be: false, trail: P.trailAtr > 0 && P.trailAfterAtr <= 0, t1Done: false, famTarget: o.target, stop: stop0, t1: NaN, t2: NaN };
    setTargets(i);
  };
  const setTargets = (i: number) => {
    if (!pos) return;
    const { t, atrE } = pos;
    const d = t.dir;
    let t1 = NaN;
    if (P.dynLen > 0) t1 = t.entry + d * ((hh(H, i, P.dynLen) - ll(L, i, P.dynLen)) * P.dynPct) / 100;
    else if (P.t1Atr > 0) t1 = t.entry + d * P.t1Atr * atrE;
    if (pos.famTarget !== undefined && ok(pos.famTarget) && d * (pos.famTarget - t.entry) > 0) t1 = ok(t1) ? (d === 1 ? Math.min(t1, pos.famTarget) : Math.max(t1, pos.famTarget)) : pos.famTarget;
    pos.t1 = t1;
    pos.t2 = P.t2Atr > 0 ? t.entry + d * P.t2Atr * atrE : NaN;
  };
  /** Exit-layer stop for the next bar, from state at bar i's close. */
  const updateStops = (i: number) => {
    if (!pos) return;
    const { t, atrE } = pos;
    const d = t.dir;
    pos.hi = Math.max(pos.hi, H[i]);
    pos.lo = Math.min(pos.lo, L[i]);
    const best = d === 1 ? pos.hi - t.entry : t.entry - pos.lo;
    if (P.beAtr > 0 && best >= P.beAtr * atrE) pos.be = true;
    if (P.trailAtr > 0 && best >= P.trailAfterAtr * atrE) pos.trail = true;
    const cands: number[] = [];
    if (ok(t.stop0)) cands.push(t.stop0);
    if (pos.be) cands.push(t.entry + d * P.beAddAtr * atrE);
    if (pos.trail) cands.push(d === 1 ? pos.hi - P.trailAtr * atrE : pos.lo + P.trailAtr * atrE);
    const fs = P.famStop ? (d === 1 ? fam.famStopL?.[i] : fam.famStopS?.[i]) : undefined;
    if (fs !== undefined && ok(fs)) cands.push(fs);
    pos.stop = cands.length ? (d === 1 ? Math.max(...cands) : Math.min(...cands)) : NaN;
    stopLine[i] = pos.stop;
    if (P.dynLen > 0 && !pos.t1Done) setTargets(i);
  };
  const filled = (o: AlOrder, i: number): number | undefined => {
    if (o.type === 'market' || o.type === 'exit') return O[i];
    if (o.price === undefined || !ok(o.price)) return undefined;
    if (o.type === 'stop') return o.dir === 1 ? (H[i] >= o.price ? Math.max(O[i], o.price) : undefined) : L[i] <= o.price ? Math.min(O[i], o.price) : undefined;
    if (o.type === 'limit') return o.dir === 1 ? (L[i] <= o.price ? Math.min(O[i], o.price) : undefined) : H[i] >= o.price ? Math.max(O[i], o.price) : undefined;
    return undefined;
  };

  for (let i = 1; i < n; i++) {
    const prev = fam.orders[i - 1];
    // 1) Exit orders from the previous close (market at this open).
    for (const o of prev) if (o.type === 'exit' && pos && pos.t.dir === o.dir) close(i, O[i], 1, o.tag);
    // 2) Exit layer for an open position: stop first (conservative), then targets.
    if (pos) {
      const d = pos.t.dir;
      if (ok(pos.stop) && (d === 1 ? L[i] <= pos.stop : H[i] >= pos.stop)) {
        const px = d === 1 ? Math.min(O[i], pos.stop) : Math.max(O[i], pos.stop);
        const reason = pos.trail ? 'trailing stop' : pos.be ? 'breakeven stop' : 'stop';
        close(i, px, 1, reason);
      } else {
        if (!pos.t1Done && ok(pos.t1) && (d === 1 ? H[i] >= pos.t1 : L[i] <= pos.t1)) {
          const px = d === 1 ? Math.max(O[i], pos.t1) : Math.min(O[i], pos.t1);
          const frac = ok(pos.t2) ? P.t1Exit / 100 : 1;
          pos.t1Done = true;
          close(i, px, frac, 'target 1');
          if (pos && P.beAfterT1) pos.be = true;
        }
        if (pos && ok(pos.t2) && (d === 1 ? H[i] >= pos.t2 : L[i] <= pos.t2)) close(i, d === 1 ? Math.max(O[i], pos.t2) : Math.min(O[i], pos.t2), 1, 'target 2');
      }
    }
    // 3) Entries from the previous close (market / stop / limit), with reverse.
    for (const o of prev) {
      if (o.type === 'exit' || o.type === 'close') continue;
      if (pos && pos.t.dir === o.dir) continue; // AddOn 0
      if (pos && !P.reverse) continue;
      const px = filled(o, i);
      if (px === undefined) continue;
      if (pos) close(i, px, 1, 'reverse');
      open(i, o, px);
      // Protective stop on the fill bar (conservative).
      if (pos && ok(pos.stop) && (o.dir === 1 ? L[i] <= pos.stop : H[i] >= pos.stop) && o.type !== 'stop') close(i, pos.stop, 1, 'stop');
      break;
    }
    // 4) End of day / max hold at this close.
    if (pos && P.eodTime >= 0 && hhmm(b.time[i]) >= P.eodTime) close(i, C[i], 1, 'end of day');
    if (pos && P.maxHold > 0 && i - pos.t.i >= P.maxHold) close(i, C[i], 1, 'max hold');
    // 5) This bar's close orders: "this bar close" fills now.
    for (const o of fam.orders[i]) {
      signals.push({ i, dir: o.dir, type: o.type, price: o.type === 'close' || o.type === 'market' || o.type === 'exit' ? C[i] : o.price!, tag: o.tag });
      if (o.type !== 'close') continue;
      if (pos && pos.t.dir === o.dir) continue;
      if (pos && !P.reverse) continue;
      if (pos) close(i, C[i], 1, 'reverse');
      open(i, o, C[i]);
    }
    updateStops(i);
  }
  const closed = trades.filter((t) => !t.open);
  if (pos) {
    const t = pos.t;
    t.exitI = n - 1;
    t.exitPx = C[n - 1];
    t.r = (t.dir * (C[n - 1] - t.entry)) / t.risk;
  }
  const wins = closed.filter((t) => t.r > 0);
  const gw = wins.reduce((s, t) => s + t.r, 0), gl = -closed.filter((t) => t.r <= 0).reduce((s, t) => s + t.r, 0);
  let eq = 0, peak = 0, dd = 0;
  for (const t of closed) {
    eq += t.r;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, peak - eq);
  }
  return {
    family,
    trades,
    signals,
    lines: fam.lines,
    stopLine,
    stats: {
      trades: closed.length,
      winRate: closed.length ? (100 * wins.length) / closed.length : NaN,
      avgR: closed.length ? closed.reduce((s, t) => s + t.r, 0) / closed.length : NaN,
      totalR: eq,
      pf: gl > 0 ? gw / gl : gw > 0 ? Infinity : NaN,
      maxDDR: dd,
    },
    pending: fam.orders[n - 1].filter((o) => o.type !== 'close'),
  };
}
