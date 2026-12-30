/**
 * Volatility Regime — a VIX-regime momentum / mean-reversion strategy built for the S&P 500, but it runs on any symbol.
 * A clean-room build of a written "S&P 500 Momentum & Mean Reversion Strategy" (a daily, long-only plan that switches
 * behaviour with the volatility regime); no vendor code or name. Pure, DOM-free, closed-bars-only and CAUSAL — a signal
 * at bar i is decided from bars[0..i] only; the fill is modelled at bar i+1's OPEN (never using data past i to DECIDE);
 * the exit walk looks ahead, as a backtest must. The chart layer (src/ui/volRegimeMount.ts), the scanner and the Report
 * use it. Nothing is traded. This implements the per-symbol ENTRY / EXIT mechanics as a long-only indicator; the plan's
 * position-sizing, hedging and portfolio parts are out of scope.
 *
 * REGIME (VIX level, thresholds are settings): Low ≤15, Normal 15–20, Elevated 20–30, Crisis >30.
 *   · momentum regime  = VIX < 20  (Low or Normal)  → trend-following longs;
 *   · mean-reversion   = VIX 20–30 (Elevated)       → buy-the-dip longs;
 *   · crisis           = VIX > 30                   → no new longs.
 *
 * TWO regime sources, chosen by `regimeSource`:
 *   · 'proxy' (default): a VIX-LIKE number from the chart symbol's OWN price — the annualised standard deviation of log
 *     returns over `rvLen` bars × √`annDays` × 100. On a DAILY chart this lands in the same %-points ballpark as the VIX
 *     (√252 annualisation), so the 15 / 20 / 30 thresholds apply. IT IS NOT THE REAL VIX: it is realised (backward-looking)
 *     volatility of this symbol, not the VIX's 30-day option-implied volatility of the S&P 500, so the regime calls differ,
 *     especially around shocks (the VIX jumps on fear before realised vol does). On non-daily timeframes the √`annDays`
 *     factor still makes it annualised, but the number drifts from the VIX ballpark — treat it as a rough stand-in there.
 *   · 'vix': the real VIX. `vix` is a daily VIX candle series; its close is read per bar, aligned by time (the last VIX
 *     candle fully closed at or before the chart bar's close). If no VIX series is supplied, the whole run falls back to
 *     the proxy and `result.source` reports 'proxy' so the chart can show a note.
 *
 * MOMENTUM entry (momentum regime): close above a RISING SMA(`smaTrend`), RSI(`rsiLen`) > `rsiMomMin`, and a volume
 * breakout = close breaks the highest high of the last `breakoutLen` bars (52-week high on daily) OR volume > `volMult` ×
 * SMA(volume,`volLen`) on a green candle.
 * MOMENTUM exit: stop = below the rising SMA(`smaTrend`) OR −`stopPct`% from entry, whichever is NEARER; a trailing stop
 * of `trailLowAtr`×ATR(`atrLen`) when the regime is Low (VIX<15) or `trailNormAtr`×ATR when Normal (15–20); a hard exit if
 * the regime rises above 20 (regime change).
 *
 * MEAN-REVERSION entry (elevated regime): RSI(`rsiLen`) was below `rsiLow` and crosses back above it; price below the
 * (rising) SMA(`smaTrend`) but above support (SMA(`smaSupport`)); a green candle with volume > `mrVolMult` × SMA(volume).
 * MEAN-REVERSION exit: target +`mrTargetPct`% OR the regime drops below 20; stop = the prior swing low (within `mrStopR`×
 * ATR), else `mrStopR`×ATR below entry (1R = ATR); a hard exit if the regime rises above 30; a time stop — close after
 * `mrTimeStop` bars if not at least `mrTimeAtr`×ATR in the trade's favour.
 *
 * Longs only (the plan is long-only). One position at a time: a new entry is taken only while flat, so the record reads
 * like a single-instrument backtest.
 */
import { type Bar } from './barTools';
import { atr, highest, lowest, rsi, sma, stdev } from './library';
import { DAY } from '../core/timeframes';

export type RegimeSource = 'proxy' | 'vix';
export type RegimeBucket = 'low' | 'normal' | 'elevated' | 'crisis' | 'na';

/** A daily VIX candle (close is what the regime reads). */
export interface VixBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface VolRegimeParams {
  /** 'proxy' = a VIX-like number from the chart symbol's own realised volatility; 'vix' = the real VIX series. */
  regimeSource: RegimeSource;
  // ── Proxy realised volatility ──
  /** Look-back (bars) for the realised-volatility proxy. */
  rvLen: number;
  /** Trading periods a year for the annualisation (252 = daily). */
  annDays: number;
  // ── Regime thresholds (VIX points) ──
  /** Low / Normal boundary (affects the momentum trailing stop and the labels). */
  tLow: number;
  /** Momentum / mean-reversion boundary (VIX < this = momentum). */
  tHigh: number;
  /** Mean-reversion / crisis boundary (VIX > this = no new longs). */
  tCrisis: number;
  // ── Momentum entry ──
  smaTrend: number;
  rsiLen: number;
  rsiMomMin: number;
  /** 52-week high look-back (bars). */
  breakoutLen: number;
  volLen: number;
  volMult: number;
  // ── Momentum exit ──
  atrLen: number;
  /** Hard stop percent below entry (the −2 % rule). */
  stopPct: number;
  /** Trailing stop × ATR when the regime is Low (VIX < tLow). */
  trailLowAtr: number;
  /** Trailing stop × ATR when the regime is Normal (tLow ≤ VIX < tHigh). */
  trailNormAtr: number;
  // ── Mean-reversion entry ──
  /** RSI crosses back above this from below. */
  rsiLow: number;
  /** Support moving average (price must hold above it). */
  smaSupport: number;
  mrVolMult: number;
  /** Prior-swing-low look-back (bars). */
  mrSwingLook: number;
  // ── Mean-reversion exit ──
  /** Target percent above entry (+2 % … +4 %). */
  mrTargetPct: number;
  /** Stop size in ATRs (1R = ATR), and the cap for the swing-low stop. */
  mrStopR: number;
  /** Time stop: close after this many bars if the move is small. */
  mrTimeStop: number;
  /** Time stop fires when the trade is less than this × ATR in favour. */
  mrTimeAtr: number;
}

export const VR_DEFAULTS: VolRegimeParams = {
  regimeSource: 'proxy',
  rvLen: 20,
  annDays: 252,
  tLow: 15,
  tHigh: 20,
  tCrisis: 30,
  smaTrend: 50,
  rsiLen: 14,
  rsiMomMin: 50,
  breakoutLen: 252,
  volLen: 20,
  volMult: 1.5,
  atrLen: 14,
  stopPct: 2,
  trailLowAtr: 1.5,
  trailNormAtr: 2,
  rsiLow: 40,
  smaSupport: 200,
  mrVolMult: 1.2,
  mrSwingLook: 20,
  mrTargetPct: 3,
  mrStopR: 1.5,
  mrTimeStop: 14,
  mrTimeAtr: 0.5,
};

export interface VrTrade {
  dir: 1;
  kind: 'momentum' | 'meanRev';
  /** Signal bar (the decision uses no bar after it). */
  sigI: number;
  /** Entry (fill) bar: its open is the fill. */
  i: number;
  entry: number;
  /** Initial stop (the risk R counts in). */
  stop: number;
  /** Fixed target (mean-reversion); NaN for momentum, which rides the trailing stop. */
  target: number;
  /** Regime value at the signal, and its bucket. */
  regime: number;
  bucket: RegimeBucket;
  exitI?: number;
  win?: boolean;
  /** Result in R (units of the initial risk); undefined while open. */
  r?: number;
  /** How it ended: TP / SL, a trail / rule exit (win / loss), or the time stop. */
  how?: 'target' | 'stop' | 'win' | 'loss' | 'time';
}

export interface VolRegimeResult {
  /** Trades, oldest first. */
  trades: VrTrade[];
  wins: number;
  losses: number;
  /** Regime value at the last closed bar (NaN when unknown). */
  regimeNow: number;
  bucketNow: RegimeBucket;
  /** The regime series per bar (for the chart background), NaN where unknown. */
  regime: number[];
  /** The trend and support moving averages (for the chart). */
  smaTrend: number[];
  smaSupport: number[];
  /** What actually drove the regime: 'vix' (a VIX series was used) or 'proxy'. */
  source: RegimeSource;
  /** True when regimeSource is 'vix' and a non-empty VIX series was supplied. */
  vixSupplied: boolean;
  last?: VrTrade;
}

/** The regime bucket of a VIX-like value. */
export function bucketOf(v: number, p: VolRegimeParams): RegimeBucket {
  if (!Number.isFinite(v)) return 'na';
  if (v > p.tCrisis) return 'crisis';
  if (v > p.tHigh) return 'elevated';
  if (v > p.tLow) return 'normal';
  return 'low';
}

export const bucketLabel = (b: RegimeBucket): string =>
  b === 'low' ? 'Low' : b === 'normal' ? 'Normal' : b === 'elevated' ? 'Elevated' : b === 'crisis' ? 'Crisis' : '—';

/** Annualised realised volatility of log returns, in VIX-like points (× 100). */
export function realizedVolPct(close: readonly number[], len: number, annDays: number): number[] {
  const ret = close.map((c, i) => (i > 0 && c > 0 && close[i - 1] > 0 ? Math.log(c / close[i - 1]) : NaN));
  const sd = stdev(ret, Math.max(2, Math.round(len)));
  const k = Math.sqrt(Math.max(1, annDays));
  return sd.map((s) => (Number.isFinite(s) ? s * k * 100 : NaN));
}

/** The real VIX close in force at each chart bar: the last VIX candle fully closed by the bar's close (NaN before any). */
export function vixAligned(bars: readonly Bar[], vix: readonly VixBar[], tf: number): number[] {
  const out = new Array<number>(bars.length).fill(NaN);
  if (!vix.length) return out;
  const v = [...vix].sort((a, b) => a.t - b.t);
  let j = -1;
  for (let i = 0; i < bars.length; i++) {
    const closeT = bars[i].t + tf;
    while (j + 1 < v.length && v[j + 1].t + DAY <= closeT) j++;
    if (j >= 0) out[i] = v[j].c;
  }
  return out;
}

export function runVolRegime(bars: readonly Bar[], p: VolRegimeParams, tf: number, vix: readonly VixBar[] = []): VolRegimeResult {
  const n = bars.length;
  const close = bars.map((b) => b.c);
  const open = bars.map((b) => b.o);
  const high = bars.map((b) => b.h);
  const low = bars.map((b) => b.l);
  const vol = bars.map((b) => b.v);
  const proxy = realizedVolPct(close, p.rvLen, p.annDays);
  const useVix = p.regimeSource === 'vix' && vix.length > 0;
  const vAlign = useVix ? vixAligned(bars, vix, tf) : [];
  const regime = proxy.map((px, i) => (useVix && Number.isFinite(vAlign[i]) ? vAlign[i] : px));
  const source: RegimeSource = useVix ? 'vix' : 'proxy';

  const res: VolRegimeResult = {
    trades: [],
    wins: 0,
    losses: 0,
    regimeNow: n ? regime[n - 1] : NaN,
    bucketNow: n ? bucketOf(regime[n - 1], p) : 'na',
    regime,
    smaTrend: [],
    smaSupport: [],
    source,
    vixSupplied: p.regimeSource === 'vix' && vix.length > 0,
  };

  const ohlc = { open, high, low, close, volume: vol, delta: [], time: bars.map((b) => b.t) };
  const smaT = sma(close, Math.max(2, Math.round(p.smaTrend)));
  const smaS = sma(close, Math.max(2, Math.round(p.smaSupport)));
  const r = rsi(close, Math.max(2, Math.round(p.rsiLen)));
  const a = atr(ohlc, Math.max(2, Math.round(p.atrLen)));
  const hh = highest(high, Math.max(2, Math.round(p.breakoutLen)));
  const volSma = sma(vol, Math.max(2, Math.round(p.volLen)));
  const swingLow = lowest(low, Math.max(2, Math.round(p.mrSwingLook)));
  res.smaTrend = smaT;
  res.smaSupport = smaS;
  const hasVol = vol.some((x) => x > 0);

  const warm = Math.max(p.smaSupport, p.breakoutLen, p.rvLen, p.volLen, p.smaTrend, p.atrLen, p.rsiLen, p.mrSwingLook) + 2;
  if (n < warm + 2) {
    res.last = undefined;
    return res;
  }

  /** Close a trade at an exit price on bar k. */
  const done = (t: VrTrade, k: number, px: number, risk: number): VrTrade => {
    t.exitI = k;
    t.r = (px - t.entry) / risk;
    t.win = t.r > 0;
    t.how = Number.isFinite(t.target) && px >= t.target ? 'target' : px <= t.stop ? 'stop' : t.win ? 'win' : 'loss';
    return t;
  };
  /** A still-open trade marked to the last close. */
  const openTrade = (t: VrTrade, risk: number): VrTrade => {
    t.r = (close[n - 1] - t.entry) / risk;
    t.win = t.r > 0;
    return t;
  };

  /** Walk a momentum long from its entry bar to the trailing / regime exit. */
  const walkMomentum = (sigI: number, entryI: number): VrTrade | undefined => {
    const entry = open[entryI];
    const v = regime[sigI];
    const stopSma = Number.isFinite(smaT[sigI]) ? smaT[sigI] : -Infinity;
    const stopPct = entry * (1 - p.stopPct / 100);
    let stop0 = Math.max(stopSma, stopPct); // nearer (higher) of the two
    if (!(stop0 < entry)) stop0 = stopPct; // keep a real stop if the SMA sits at/above the fill
    const risk = entry - stop0;
    if (!(risk > 0)) return undefined;
    const trailMult = v < p.tLow ? p.trailLowAtr : p.trailNormAtr;
    const t: VrTrade = { dir: 1, kind: 'momentum', sigI, i: entryI, entry, stop: stop0, target: NaN, regime: v, bucket: bucketOf(v, p) };
    let hhSince = -Infinity;
    let stop = stop0;
    for (let k = entryI; k < n; k++) {
      if (low[k] <= stop) return done(t, k, stop, risk);
      if (regime[k] > p.tHigh) return done(t, k, close[k], risk); // regime change out of momentum
      hhSince = Math.max(hhSince, high[k]);
      const trail = Number.isFinite(a[k]) ? hhSince - trailMult * a[k] : -Infinity;
      stop = Math.max(stop0, trail);
    }
    return openTrade(t, risk);
  };

  /** Walk a mean-reversion long from its entry bar to its target / stop / rule / time exit. */
  const walkMeanRev = (sigI: number, entryI: number): VrTrade | undefined => {
    const entry = open[entryI];
    const v = regime[sigI];
    const unit = Number.isFinite(a[sigI]) ? a[sigI] : NaN;
    const atrStop = Number.isFinite(unit) ? entry - p.mrStopR * unit : entry * (1 - p.stopPct / 100);
    const sw = swingLow[sigI];
    // The prior swing low when it sits within mrStopR × ATR of the entry, otherwise the ATR stop.
    const stop0 = Number.isFinite(sw) && sw < entry && sw >= atrStop ? sw : atrStop;
    const risk = entry - stop0;
    if (!(risk > 0)) return undefined;
    const target = entry * (1 + p.mrTargetPct / 100);
    const t: VrTrade = { dir: 1, kind: 'meanRev', sigI, i: entryI, entry, stop: stop0, target, regime: v, bucket: bucketOf(v, p) };
    for (let k = entryI; k < n; k++) {
      if (low[k] <= stop0) return done(t, k, stop0, risk);
      if (high[k] >= target) return done(t, k, target, risk);
      if (regime[k] < p.tHigh) return done(t, k, close[k], risk); // VIX fell below 20
      if (regime[k] > p.tCrisis) return done(t, k, close[k], risk); // VIX above 30
      if (k - entryI >= p.mrTimeStop) {
        const fav = close[k] - entry;
        if (!(Number.isFinite(unit) && fav >= p.mrTimeAtr * unit)) {
          t.how = 'time';
          t.exitI = k;
          t.r = fav / risk;
          t.win = t.r > 0;
          return t;
        }
      }
    }
    return openTrade(t, risk);
  };

  for (let i = warm; i < n - 1; i++) {
    const v = regime[i];
    const bkt = bucketOf(v, p);
    const risingTrend = Number.isFinite(smaT[i]) && Number.isFinite(smaT[i - 1]) && smaT[i] > smaT[i - 1];
    let t: VrTrade | undefined;
    if (bkt === 'low' || bkt === 'normal') {
      const trendOk = risingTrend && close[i] > smaT[i];
      const rsiOk = Number.isFinite(r[i]) && r[i] > p.rsiMomMin;
      const brk = Number.isFinite(hh[i]) && close[i] >= hh[i];
      const volBrk = hasVol && Number.isFinite(volSma[i]) && volSma[i] > 0 && vol[i] > p.volMult * volSma[i] && close[i] > open[i];
      if (trendOk && rsiOk && (brk || volBrk)) t = walkMomentum(i, i + 1);
    } else if (bkt === 'elevated') {
      const crossUp = Number.isFinite(r[i]) && Number.isFinite(r[i - 1]) && r[i - 1] < p.rsiLow && r[i] >= p.rsiLow;
      const belowTrend = Number.isFinite(smaT[i]) && close[i] < smaT[i] && risingTrend;
      const aboveSupport = Number.isFinite(smaS[i]) && close[i] > smaS[i];
      const greenVol = close[i] > open[i] && hasVol && Number.isFinite(volSma[i]) && volSma[i] > 0 && vol[i] > p.mrVolMult * volSma[i];
      if (crossUp && belowTrend && aboveSupport && greenVol) t = walkMeanRev(i, i + 1);
    }
    if (!t) continue;
    res.trades.push(t);
    if (t.exitI !== undefined) {
      t.win ? res.wins++ : res.losses++;
      i = t.exitI; // flat again from the bar after the exit
    } else break; // open trade: nothing more can be entered
  }

  res.last = res.trades[res.trades.length - 1];
  return res;
}
