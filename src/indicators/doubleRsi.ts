/**
 * Double RSI — direction first, entry second (Pack 13, @rsi.trading1 "Double RSI Strategy for 5 & 15 Minute Charts —
 * not a cross setup", XAU/USD 5m / 15m).
 *
 *  - Yellow RSI 14 = DIRECTION: above 50 (+ range buffer) → bullish, buys only; below 50 (− buffer) → bearish, sells
 *    only; around 50 → range, no trade. The bias must hold for `biasBars` closed bars.
 *  - Red RSI 8 = TIMING: in a bullish bias, wait for a PULLBACK — red dips below 50 (to ≤ pbDepth) while yellow holds
 *    above 50 — then BUY when red crosses back above 50 (or, "turn" mode, when red turns up while still below 50).
 *    Sells mirror it. It is NOT red crossing yellow. One signal per pullback.
 *  - SL beyond the pullback's extreme + slAtr × ATR; TP fixed R (default 2R), the prior swing, or an RSI exit (red
 *    back through 50 against the trade, or yellow through 50).
 *  - Optional: the higher timeframe's RSI 14 bias (chart candles resampled, closed buckets only) and the London + New
 *    York session filter (07–21 UTC).
 *
 * Closed candles only; RSI = Wilder (TradingView ta.rsi). A filter on momentum, not a forecast: test it before use.
 */

export interface DrsiBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export type DrsiTrigger = 'cross' | 'turn';
export type DrsiTp = 'R' | 'swing' | 'rsi';

export interface DrsiParams {
  slowLen: number;
  fastLen: number;
  /** "≈ 50" band: |yellow − 50| ≤ rangeBuf → range, no trade. */
  rangeBuf: number;
  /** The bias must hold this many closed bars. */
  biasBars: number;
  /** The red dip below 50 must have started within this many bars of the trigger. */
  pbLookback: number;
  /** Buys: red must reach ≤ pbDepth during the dip (sells: ≥ 100 − pbDepth). 50 = any dip. */
  pbDepth: number;
  trigger: DrsiTrigger;
  /** The trigger candle must close in the trade's direction. */
  candleColor: boolean;
  slAtr: number;
  tpMode: DrsiTp;
  rr: number;
  /** Pivot length for the swing target. */
  pivot: number;
  maxHold: number;
  /** Higher-timeframe bias from the chart candles resampled to this many minutes (0 = off). */
  htfMin: number;
  /** Trade only 07:00–21:00 UTC (London + New York). */
  sessions: boolean;
}

export const DRSI_DEFAULTS: DrsiParams = {
  slowLen: 14,
  fastLen: 8,
  rangeBuf: 3,
  biasBars: 3,
  pbLookback: 10,
  pbDepth: 45,
  trigger: 'cross',
  candleColor: false,
  slAtr: 0.2,
  tpMode: 'R',
  rr: 2,
  pivot: 5,
  maxHold: 100,
  htfMin: 0,
  sessions: false,
};

export interface DrsiOutcome {
  /** Result in R (risk = entry → stop). */
  r: number;
  how: 'tp' | 'sl' | 'rsi' | 'time';
  exitI: number;
  exitPx: number;
}

export interface DrsiTrade {
  dir: 1 | -1;
  /** The signal candle (entry at its close). */
  i: number;
  entry: number;
  stop: number;
  /** NaN in the RSI-exit mode. */
  tp: number;
  /** The pullback's extreme bar (the stop's reference). */
  pbI: number;
  rsiSlow: number;
  rsiFast: number;
  outcome?: DrsiOutcome;
}

export type DrsiState = 'range' | 'waiting' | 'pullback' | 'in-trade';

export interface DrsiResult {
  slow: number[];
  fast: number[];
  /** +1 bull / −1 bear / 0 range per bar (yellow vs 50 ± buffer). */
  bias: Int8Array;
  /** Higher-timeframe bias per bar (0 when off or unknown). */
  htfBias: Int8Array;
  trades: DrsiTrade[];
  /** At the last bar. */
  state: DrsiState;
}

/** TradingView ta.rsi (Wilder's RMA seeded with the SMA of the first `len` changes). NaN until `len` changes. */
export function drsiRsi(src: readonly number[], len: number): number[] {
  const n = src.length;
  const out = new Array<number>(n).fill(NaN);
  if (n <= len) return out;
  let up = 0, dn = 0;
  for (let i = 1; i <= len; i++) {
    const ch = src[i] - src[i - 1];
    up += Math.max(ch, 0);
    dn += Math.max(-ch, 0);
  }
  up /= len;
  dn /= len;
  const val = () => (dn === 0 ? 100 : up === 0 ? 0 : 100 - 100 / (1 + up / dn));
  out[len] = val();
  for (let i = len + 1; i < n; i++) {
    const ch = src[i] - src[i - 1];
    up = (up * (len - 1) + Math.max(ch, 0)) / len;
    dn = (dn * (len - 1) + Math.max(-ch, 0)) / len;
    out[i] = val();
  }
  return out;
}

function atrOf(b: readonly DrsiBar[], len = 14): number[] {
  const out = new Array<number>(b.length).fill(NaN);
  let prev = NaN, sum = 0;
  for (let i = 0; i < b.length; i++) {
    const tr = i ? Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c)) : b[i].h - b[i].l;
    if (i < len) {
      sum += tr;
      out[i] = prev = sum / (i + 1);
    } else out[i] = prev = (prev * (len - 1) + tr) / len;
  }
  return out;
}

const biasOf = (v: number, buf: number): -1 | 0 | 1 => (!Number.isFinite(v) ? 0 : v > 50 + buf ? 1 : v < 50 - buf ? -1 : 0);

/** Bar length: the shortest of the last gaps (the newest one alone can span a session break or a weekend). */
function barSpacing(b: readonly DrsiBar[]): number {
  let tf = Infinity;
  for (let i = Math.max(1, b.length - 50); i < b.length; i++) if (b[i].t > b[i - 1].t) tf = Math.min(tf, b[i].t - b[i - 1].t);
  return Number.isFinite(tf) ? tf : 60_000;
}

/** The higher-timeframe bias per chart bar: RSI(slowLen) on the chart candles resampled to `htfMin`, from buckets
 *  that had closed by each bar's close. */
export function drsiHtfBias(b: readonly DrsiBar[], p: DrsiParams): Int8Array {
  const n = b.length;
  const out = new Int8Array(n);
  if (!p.htfMin || n < 3) return out;
  const tf = barSpacing(b);
  const H = p.htfMin * 60_000;
  if (H <= tf) return out;
  const closes: number[] = [];
  const ends: number[] = [];
  let cur = Math.floor(b[0].t / H) * H;
  let last = b[0].c;
  for (let i = 0; i < n; i++) {
    const k = Math.floor(b[i].t / H) * H;
    if (k !== cur) {
      closes.push(last);
      ends.push(cur + H);
      cur = k;
    }
    last = b[i].c;
  }
  const r = drsiRsi(closes, p.slowLen);
  let j = -1;
  for (let i = 0; i < n; i++) {
    const closeT = b[i].t + tf;
    while (j + 1 < ends.length && ends[j + 1] <= closeT) j++;
    out[i] = j >= 0 ? biasOf(r[j], p.rangeBuf) : 0;
  }
  return out;
}

/** The engine parameters from the "Double RSI" pane indicator's inputs (library.ts, id doubleRsi). */
export function drsiParamsFromInputs(p: Record<string, number | string | boolean | undefined>): DrsiParams {
  const n = (k: keyof DrsiParams) => (typeof p[k] === 'number' && Number.isFinite(p[k] as number) ? (p[k] as number) : (DRSI_DEFAULTS[k] as number));
  const tp = String(p.tp ?? '');
  return {
    ...DRSI_DEFAULTS,
    slowLen: n('slowLen'),
    fastLen: n('fastLen'),
    rangeBuf: n('rangeBuf'),
    biasBars: n('biasBars'),
    pbLookback: n('pbLookback'),
    pbDepth: n('pbDepth'),
    trigger: String(p.trigger ?? '').startsWith('Turn') ? 'turn' : 'cross',
    candleColor: p.candleColor === true,
    slAtr: n('slAtr'),
    tpMode: tp.startsWith('Prior') ? 'swing' : tp.startsWith('RSI') ? 'rsi' : 'R',
    rr: n('rr'),
    htfMin: n('htfMin'),
    sessions: p.sessions === true,
  };
}

const inSession = (t: number) => {
  const h = new Date(t).getUTCHours();
  return h >= 7 && h < 21;
};

export function runDoubleRsi(b: readonly DrsiBar[], pIn: Partial<DrsiParams> = {}): DrsiResult {
  const p: DrsiParams = { ...DRSI_DEFAULTS, ...pIn };
  const n = b.length;
  const closes = b.map((x) => x.c);
  const slow = drsiRsi(closes, p.slowLen);
  const fast = drsiRsi(closes, p.fastLen);
  const atr = atrOf(b);
  const bias = new Int8Array(n);
  for (let i = 0; i < n; i++) bias[i] = biasOf(slow[i], p.rangeBuf);
  const htfBias = drsiHtfBias(b, p);
  const tf = barSpacing(b);
  const biasHeld = (i: number, d: number) => {
    if (i - p.biasBars + 1 < 0) return false;
    for (let k = i - p.biasBars + 1; k <= i; k++) if (bias[k] !== d) return false;
    return true;
  };

  // Swing pivots for the swing target (confirmed p.pivot bars later).
  const swingH: Array<{ conf: number; price: number }> = [];
  const swingL: Array<{ conf: number; price: number }> = [];
  for (let j = p.pivot; j + p.pivot < n; j++) {
    let hi = true, lo = true;
    for (let d = 1; d <= p.pivot && (hi || lo); d++) {
      if (!(b[j].h > b[j - d].h && b[j].h >= b[j + d].h)) hi = false;
      if (!(b[j].l < b[j - d].l && b[j].l <= b[j + d].l)) lo = false;
    }
    if (hi) swingH.push({ conf: j + p.pivot, price: b[j].h });
    if (lo) swingL.push({ conf: j + p.pivot, price: b[j].l });
  }

  // Pullback trackers per side: the red dip against the bias.
  interface Pb {
    on: boolean;
    start: number;
    ext: number;
    extI: number;
    deep: number;
    held: boolean;
    fired: boolean;
  }
  const pbBuy: Pb = { on: false, start: -1, ext: 0, extI: -1, deep: 50, held: true, fired: false };
  const pbSell: Pb = { on: false, start: -1, ext: 0, extI: -1, deep: 50, held: true, fired: false };
  const trades: DrsiTrade[] = [];
  let busyUntil = -1;

  const fire = (i: number, d: 1 | -1, x: Pb) => {
    x.fired = true;
    if (i <= busyUntil) return; // one position at a time
    if (p.candleColor && (d === 1 ? b[i].c <= b[i].o : b[i].c >= b[i].o)) return;
    if (p.sessions && !inSession(b[i].t + tf)) return;
    if (p.htfMin && htfBias[i] !== d) return;
    const entry = b[i].c;
    const a = Number.isFinite(atr[i]) ? atr[i] : 0;
    // The pullback's extreme "since red dropped below 50" includes the trigger candle (its wick can make the low).
    if (d === 1 ? b[i].l < x.ext : b[i].h > x.ext) {
      x.ext = d === 1 ? b[i].l : b[i].h;
      x.extI = i;
    }
    const stop = d === 1 ? x.ext - p.slAtr * a : x.ext + p.slAtr * a;
    const risk = (entry - stop) * d;
    if (!(risk > 0)) return;
    let tp = NaN;
    if (p.tpMode === 'R') tp = entry + d * p.rr * risk;
    else if (p.tpMode === 'swing') {
      const pool = d === 1 ? swingH : swingL;
      for (let k = pool.length - 1; k >= 0; k--)
        if (pool[k].conf <= i && (pool[k].price - entry) * d >= 0.5 * risk) {
          tp = pool[k].price;
          break;
        }
      if (!Number.isFinite(tp)) tp = entry + d * p.rr * risk;
    }
    const t: DrsiTrade = { dir: d, i, entry, stop, tp, pbI: x.extI, rsiSlow: slow[i], rsiFast: fast[i] };
    // Play it forward: the stop first in a candle, then the target, the RSI exit at the close, the time exit.
    const R = (px: number) => ((px - entry) * d) / risk;
    for (let k = i + 1; k < n && k <= i + p.maxHold; k++) {
      const y = b[k];
      if (d === 1 ? y.l <= stop : y.h >= stop) {
        const px = d === 1 ? Math.min(y.o, stop) : Math.max(y.o, stop);
        t.outcome = { r: R(px), how: 'sl', exitI: k, exitPx: px };
        break;
      }
      if (Number.isFinite(tp) && (d === 1 ? y.h >= tp : y.l <= tp)) {
        const px = d === 1 ? Math.max(y.o, tp) : Math.min(y.o, tp);
        t.outcome = { r: R(px), how: 'tp', exitI: k, exitPx: px };
        break;
      }
      const rsiOut = d === 1 ? (fast[k] < 50 && fast[k - 1] >= 50) || slow[k] < 50 : (fast[k] > 50 && fast[k - 1] <= 50) || slow[k] > 50;
      if (p.tpMode === 'rsi' && rsiOut) {
        t.outcome = { r: R(y.c), how: 'rsi', exitI: k, exitPx: y.c };
        break;
      }
      if (k === i + p.maxHold) t.outcome = { r: R(y.c), how: 'time', exitI: k, exitPx: y.c };
    }
    busyUntil = t.outcome ? t.outcome.exitI : n;
    trades.push(t);
  };

  for (let i = 1; i < n; i++) {
    if (!Number.isFinite(fast[i]) || !Number.isFinite(slow[i])) continue;
    for (const d of [1, -1] as const) {
      const x = d === 1 ? pbBuy : pbSell;
      const against = d === 1 ? fast[i] < 50 : fast[i] > 50;
      if (against) {
        if (!x.on) Object.assign(x, { on: true, start: i, ext: d === 1 ? b[i].l : b[i].h, extI: i, deep: fast[i], held: true, fired: false });
        else {
          if (d === 1 ? b[i].l < x.ext : b[i].h > x.ext) {
            x.ext = d === 1 ? b[i].l : b[i].h;
            x.extI = i;
          }
          x.deep = d === 1 ? Math.min(x.deep, fast[i]) : Math.max(x.deep, fast[i]);
        }
        // Yellow must hold its side of 50 for the whole dip.
        if (d === 1 ? slow[i] < 50 : slow[i] > 50) x.held = false;
      }
      // "Turn" trigger: red made a trough (buys) / peak (sells) on the far side of 50 and turned back.
      if (p.trigger === 'turn' && x.on && !x.fired && i >= 2 && (d === 1 ? fast[i - 1] < 50 && fast[i - 1] < fast[i - 2] && fast[i] > fast[i - 1] : fast[i - 1] > 50 && fast[i - 1] > fast[i - 2] && fast[i] < fast[i - 1])) {
        const deepOk = d === 1 ? x.deep <= p.pbDepth : x.deep >= 100 - p.pbDepth;
        if (deepOk && x.held && biasHeld(i, d)) fire(i, d, x);
      }
      if (against) {
        /* the dip goes on */
      } else if (x.on) {
        // "Cross" trigger: red back through 50 in the bias direction.
        if (p.trigger === 'cross' && !x.fired) {
          const deepOk = d === 1 ? x.deep <= p.pbDepth : x.deep >= 100 - p.pbDepth;
          const recent = i - x.start <= p.pbLookback;
          if (deepOk && recent && x.held && biasHeld(i, d)) fire(i, d, x);
        }
        x.on = false;
      }
    }
  }

  const li = n - 1;
  const open = trades.length > 0 && !trades[trades.length - 1].outcome;
  const bnow = n ? bias[li] : 0;
  const state: DrsiState = open ? 'in-trade' : bnow === 0 ? 'range' : (bnow === 1 ? pbBuy : pbSell).on ? 'pullback' : 'waiting';
  return { slow, fast, bias, htfBias, trades, state };
}
