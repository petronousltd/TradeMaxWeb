/**
 * Sniper Demand 50% — demand candle, Fib 50 %, "+1 pip +5" entry, SL at the key low, TP at the higher high
 * (TikTok @jconeofone, "How to get ZERO drawdown for your trades"; Pack 14).
 *  1. Mark the wave: a confirmed swing low, then a swing high whose leg broke the previous swing high by close (BOS),
 *     at least `minWaveAtr` × ATR(14) tall.
 *  2. Demand candle: the opposite-colour (bearish) candle right before the first bullish candle of the impulse; when
 *     that candle is not bearish, walk back up to `maxBack` bars. Optionally merge consecutive bearish candles.
 *  3. Fib on the demand candle wick to wick: 0 % = high, 100 % = low; the 50 % level.
 *  4. Sniper entry: round the 50 % level up one pip and add half a pip ("one number above with a five on the end"):
 *     1.83792 → 1.83805. Shorts mirror: round down one pip, minus half a pip.
 *  5. Buy limit at the sniper entry, stop at the key low (the lower of the swing low and the demand-candle low, minus a
 *     buffer), target the wave's higher high (or a fixed R multiple).
 *  6. Tracking: limit fill, max adverse excursion (MAE, the "zero drawdown" claim), TP / SL / timeout, R.
 * Non-repainting: a setup is published on the bar the swing high is confirmed (pivot bars later); if price already
 * traded through the entry before then, it is "missed". A bar touching both the entry and the stop counts as a loss; a
 * pending bar reaching the target counts as cancelled ("a new high beyond the target first"), even if it also touched
 * the entry (the order inside one bar is unknown → no trade). Supply / shorts mirror everything ([INFERRED] in the pack).
 */
import type { AlcBar } from './alchemist';
import { splitSymbol } from '../exec/tradeCalc';

export type SniperRounding = 'creator' | 'plain' | 'offset';
export type SniperSlMode = 'keyLow' | 'candle' | 'swing';
export type SniperTpMode = 'waveHigh' | 'fixedR';
/**
 * How to get in:
 *  - limit: the video — a limit at the sniper entry, wait for the pullback;
 *  - limitOrMarket: the limit, but when price already traded through it before the high was confirmed ("missed"), buy
 *    at market on the confirmation bar's close instead;
 *  - market: no pullback — buy at market on the close of the bar the higher high is confirmed;
 *  - breakout: earliest — buy at market on the close of the break-of-structure candle (the previous high broken by
 *    close), before any higher high exists, so the target is the fixed R multiple.
 * Stop at the key low in every mode.
 */
export type SniperEntryMode = 'limit' | 'limitOrMarket' | 'market' | 'breakout';

export interface SniperParams {
  /** Swing pivot strength (bars each side). */
  pivot: number;
  /** Minimum wave size in ATR(14). */
  minWaveAtr: number;
  /** The wave must close beyond the previous swing (break of structure). */
  requireBos: boolean;
  /** Bars to walk back from the first impulse candle to find the opposite-colour candle. */
  maxBack: number;
  /** Merge consecutive opposite-colour candles at the low into one zone. */
  merge: boolean;
  rounding: SniperRounding;
  /** Pips added (longs) / subtracted (shorts) to the 50 % level in 'offset' mode. */
  offsetPips: number;
  /** Pip size; 0 = from the price (5-digit FX 0.0001, JPY 0.01, gold 0.1, …). */
  pip: number;
  slMode: SniperSlMode;
  slBufPips: number;
  tpMode: SniperTpMode;
  rMult: number;
  /** Setups with a smaller reward : risk are skipped. */
  minRR: number;
  /** Bars the limit order waits for a fill. */
  expiry: number;
  /** Bars a filled trade may stay open. */
  maxHold: number;
  dir: 'both' | 'long' | 'short';
  entryMode: SniperEntryMode;
}

export const SNIPER_DEFAULTS: SniperParams = {
  pivot: 5,
  minWaveAtr: 3,
  requireBos: true,
  maxBack: 3,
  merge: false,
  rounding: 'creator',
  offsetPips: 1,
  pip: 0,
  slMode: 'keyLow',
  slBufPips: 0,
  tpMode: 'waveHigh',
  rMult: 4,
  minRR: 2,
  expiry: 50,
  maxHold: 500,
  dir: 'both',
  entryMode: 'limit',
};

export type SniperStatus = 'pending' | 'open' | 'win' | 'loss' | 'timeout' | 'expired' | 'cancelled' | 'missed';

export interface SniperSetup {
  dir: 1 | -1;
  /** Wave: swing low → swing high (longs), swing high → swing low (shorts). Bar indices and prices. */
  waveStart: { i: number; p: number };
  waveEnd: { i: number; p: number };
  /** Demand (supply) candle zone: first and last bar index, wick high / low. */
  zone: { i0: number; i1: number; hi: number; lo: number };
  /** First candle of the impulse (the green candle that started the move). */
  iImpulse: number;
  p50: number;
  /** The sniper limit price (50 % rounded); equals `entry` for limit fills. */
  sniper: number;
  /** Limit at the sniper price, or a market entry without the pullback. */
  entryType: 'limit' | 'market';
  entry: number;
  stop: number;
  target: number;
  rr: number;
  pip: number;
  /** Bar the setup is published (the wave end is confirmed). */
  iPub: number;
  iFill?: number;
  iExit?: number;
  exit?: number;
  status: SniperStatus;
  /** Max adverse excursion after the fill, in price, pips and R. */
  mae?: number;
  maePips?: number;
  maeR?: number;
  r?: number;
}

export interface SniperStats {
  setups: number;
  filled: number;
  filledPct: number;
  trades: number;
  wins: number;
  winRate: number;
  avgR: number;
  totalR: number;
  avgMaePips: number;
  /** % of closed trades whose MAE was ≤ 1 pip ("zero drawdown"). */
  zeroDdPct: number;
  skippedRR: number;
}

export interface SniperResult {
  setups: SniperSetup[];
  stats: SniperStats;
  pip: number;
}

/** Fib levels on a candle, TradingView style: 0 % = top, 100 % = bottom (longs); mirrored for shorts. */
export const SNIPER_FIB = [-0.618, -0.272, 0, 0.236, 0.382, 0.5, 0.618, 0.786, 1, 1.272, 1.618] as const;
export function fibLevel(hi: number, lo: number, f: number, dir: 1 | -1 = 1): number {
  return dir === 1 ? hi - (hi - lo) * f : lo + (hi - lo) * f;
}

/** Decimals of a pip / 10 step (0.0001 → 5, 0.01 → 3, 0.1 → 2, 1 → 1). */
export function priceDecimals(pip: number): number {
  return Math.max(0, Math.min(10, Math.ceil(-Math.log10(pip / 10) - 1e-9)));
}
const roundStep = (x: number, pip: number) => Number(x.toFixed(priceDecimals(pip)));

/** Pip size from a price alone: 10^(floor(log10 price) − 4) → 1.84 → 0.0001, 150 → 0.01, 2650 → 0.1, 95 000 → 1. */
export function autoPip(price: number): number {
  if (!(price > 0)) return 0.0001;
  return Number(Math.pow(10, Math.floor(Math.log10(price)) - 4).toPrecision(1));
}

/** Pip size for a symbol: FX pairs 0.0001 (JPY 0.01), gold 0.1, silver 0.01, else from the price. */
export function sniperPipFor(symbol: string, price: number): number {
  const { base, quote } = splitSymbol(symbol);
  const ccy = /^(EUR|GBP|AUD|NZD|USD|CAD|CHF|JPY|SEK|NOK|DKK|SGD|HKD|ZAR|MXN|TRY|PLN|CNH)$/;
  if (base && quote && ccy.test(base) && ccy.test(quote)) return quote === 'JPY' ? 0.01 : 0.0001;
  if (base === 'XAU' || base === 'GOLD') return 0.1;
  if (base === 'XAG' || base === 'SILVER') return 0.01;
  return autoPip(price);
}

/**
 * The sniper entry from the 50 % level. Longs: one pip above, then a five on the end:
 * floor(p50 / pip) × pip + pip + pip / 2 (1.83792 → 1.83805). Shorts: ceil(p50 / pip) × pip − pip − pip / 2.
 */
export function sniperEntry(p50: number, pip: number, dir: 1 | -1, rounding: SniperRounding = 'creator', offsetPips = 1): number {
  if (rounding === 'plain') return roundStep(p50, pip);
  if (rounding === 'offset') return roundStep(p50 + dir * offsetPips * pip, pip);
  // The rule is applied to the 50 % number as the chart shows it (price precision), like the creator reads it off the Fib.
  const n = roundStep(p50, pip) / pip;
  const e = dir === 1 ? (Math.floor(n + 1e-7) + 1.5) * pip : (Math.ceil(n - 1e-7) - 1.5) * pip;
  return roundStep(e, pip);
}

function atr14(b: readonly AlcBar[]): number[] {
  const out = new Array<number>(b.length).fill(NaN);
  let a = NaN;
  for (let i = 1; i < b.length; i++) {
    const tr = Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c));
    a = Number.isNaN(a) ? tr : (a * 13 + tr) / 14;
    if (i >= 14) out[i] = a;
  }
  return out;
}

interface Pivot {
  i: number;
  p: number;
}
function pivots(b: readonly AlcBar[], L: number): { highs: Pivot[]; lows: Pivot[] } {
  const highs: Pivot[] = [];
  const lows: Pivot[] = [];
  for (let i = L; i + L < b.length; i++) {
    let isH = true;
    let isL = true;
    for (let j = i - L; j <= i + L && (isH || isL); j++) {
      if (j === i) continue;
      if (j < i ? b[j].h >= b[i].h : b[j].h > b[i].h) isH = false;
      if (j < i ? b[j].l <= b[i].l : b[j].l < b[i].l) isL = false;
    }
    if (isH) highs.push({ i, p: b[i].h });
    if (isL) lows.push({ i, p: b[i].l });
  }
  return { highs, lows };
}

const bull = (x: AlcBar) => x.c > x.o;
const bear = (x: AlcBar) => x.c < x.o;

/** Finds the demand (dir 1) / supply (dir −1) candle zone from the wave start. */
export function demandCandle(b: readonly AlcBar[], iStart: number, iEnd: number, dir: 1 | -1, maxBack: number, merge: boolean): { i0: number; i1: number; iImpulse: number; hi: number; lo: number } | undefined {
  const withTrend = dir === 1 ? bull : bear;
  const opposite = dir === 1 ? bear : bull;
  let k = -1;
  for (let i = iStart; i <= iEnd; i++)
    if (withTrend(b[i])) {
      k = i;
      break;
    }
  if (k < 1) return undefined;
  let d = -1;
  for (let i = k - 1; i >= Math.max(0, k - 1 - maxBack); i--)
    if (opposite(b[i])) {
      d = i;
      break;
    }
  if (d < 0) return undefined;
  let i0 = d;
  if (merge) while (i0 - 1 >= 0 && opposite(b[i0 - 1])) i0--;
  let hi = -Infinity;
  let lo = Infinity;
  for (let i = i0; i <= d; i++) {
    hi = Math.max(hi, b[i].h);
    lo = Math.min(lo, b[i].l);
  }
  return { i0, i1: d, iImpulse: k, hi, lo };
}

/** Runs the method on closed bars (oldest first). */
export function runSniper(bars: readonly AlcBar[], params: Partial<SniperParams> = {}): SniperResult {
  const P: SniperParams = { ...SNIPER_DEFAULTS, ...params };
  const n = bars.length;
  // The first bar's price, not the last: sizing from the last bar made every setup depend on where price ends up.
  const pip = P.pip > 0 ? P.pip : autoPip(bars[0]?.c ?? NaN);
  const empty: SniperStats = { setups: 0, filled: 0, filledPct: 0, trades: 0, wins: 0, winRate: 0, avgR: 0, totalR: 0, avgMaePips: 0, zeroDdPct: 0, skippedRR: 0 };
  if (n < P.pivot * 2 + 16) return { setups: [], stats: empty, pip };
  const atr = atr14(bars);
  const { highs, lows } = pivots(bars, P.pivot);
  const setups: SniperSetup[] = [];
  let skippedRR = 0;
  const used = new Set<string>();

  /** Stop at the key low (high), the candle wick or the swing, minus the buffer. */
  const stopOf = (z: { hi: number; lo: number }, start: Pivot, dir: 1 | -1) => {
    const key = P.slMode === 'candle' ? (dir === 1 ? z.lo : z.hi) : P.slMode === 'swing' ? start.p : dir === 1 ? Math.min(start.p, z.lo) : Math.max(start.p, z.hi);
    return roundStep(key - dir * P.slBufPips * pip, pip);
  };
  /** Target and RR for an entry (`waveEnd` undefined = fixed R); undefined when the risk or the RR is not acceptable. */
  const planOf = (entry: number, stop: number, dir: 1 | -1, waveEnd: number | undefined) => {
    const risk = dir * (entry - stop);
    if (!(risk > 0)) return undefined;
    const target = roundStep(waveEnd === undefined ? entry + dir * P.rMult * risk : waveEnd, pip);
    const rr = (dir * (target - entry)) / risk;
    return rr > 0 && rr >= P.minRR ? { target, rr } : undefined;
  };
  const close = (st: SniperSetup, i: number, px: number, risk: number, worst: number, status: SniperStatus) => {
    st.status = status;
    st.iExit = i;
    st.exit = px;
    st.mae = worst;
    st.maePips = worst / st.pip;
    st.maeR = worst / risk;
    st.r = (st.dir * (px - st.entry)) / risk;
  };
  const track = (st: SniperSetup, dir: 1 | -1) => {
    const risk = dir * (st.entry - st.stop);
    let worst = 0;
    for (let i = st.iPub + 1; i < n; i++) {
      const x = bars[i];
      const adverse = Math.max(0, dir * (st.entry - (dir === 1 ? x.l : x.h)));
      const hitEntry = dir === 1 ? x.l <= st.entry : x.h >= st.entry;
      const hitTarget = dir === 1 ? x.h >= st.target : x.l <= st.target;
      const hitStop = dir === 1 ? x.l <= st.stop : x.h >= st.stop;
      if (st.status === 'pending') {
        if (hitTarget) {
          st.status = 'cancelled';
          st.iExit = i;
          return;
        }
        if (i - st.iPub > P.expiry) {
          st.status = 'expired';
          st.iExit = i;
          return;
        }
        if (!hitEntry) continue;
        st.status = 'open';
        st.iFill = i;
        worst = adverse;
        if (hitStop) return close(st, i, st.stop, risk, Math.min(worst, risk), 'loss');
        continue;
      }
      worst = Math.max(worst, adverse);
      if (hitStop) return close(st, i, st.stop, risk, Math.min(worst, risk), 'loss');
      if (hitTarget) return close(st, i, st.target, risk, worst, 'win');
      if (i - st.iFill! >= P.maxHold) return close(st, i, x.c, risk, worst, 'timeout');
    }
    if (st.status === 'open') {
      st.mae = worst;
      st.maePips = worst / st.pip;
      st.maeR = worst / risk;
    }
  };

  const build = (dir: 1 | -1) => {
    const ends = dir === 1 ? highs : lows; // the wave's far end (higher high / lower low)
    const starts = dir === 1 ? lows : highs; // the key low / key high
    for (let e = 0; e < ends.length; e++) {
      const end = ends[e];
      let s = -1;
      for (let j = starts.length - 1; j >= 0; j--)
        if (starts[j].i < end.i) {
          s = j;
          break;
        }
      if (s < 0) continue;
      const start = starts[s];
      if (dir === 1 ? end.p <= start.p : end.p >= start.p) continue;
      let prev: Pivot | undefined;
      for (let j = e - 1; j >= 0; j--)
        if (ends[j].i < start.i) {
          prev = ends[j];
          break;
        }
      if (P.requireBos) {
        if (!prev) continue;
        let broke = false;
        for (let i = start.i + 1; i <= end.i && !broke; i++) broke = dir === 1 ? bars[i].c > prev.p : bars[i].c < prev.p;
        if (!broke) continue;
      }
      const a = atr[end.i];
      if (!(a > 0) || Math.abs(end.p - start.p) < P.minWaveAtr * a) continue;
      const z = demandCandle(bars, start.i, end.i, dir, P.maxBack, P.merge);
      if (!z) continue;
      const id = `${dir}|${z.i1}`;
      if (used.has(id)) continue;
      used.add(id);
      const mid = (z.hi + z.lo) / 2;
      const sniper = sniperEntry(mid, pip, dir, P.rounding, P.offsetPips);
      const stop = stopOf(z, start, dir);
      const iPub = end.i + P.pivot;
      if (iPub >= n) continue;
      const plan = (entry: number) => planOf(entry, stop, dir, P.tpMode === 'fixedR' ? undefined : end.p);
      const base = { dir, waveStart: { ...start }, waveEnd: { ...end }, zone: { i0: z.i0, i1: z.i1, hi: z.hi, lo: z.lo }, iImpulse: z.iImpulse, p50: roundStep(mid, pip), sniper, stop, pip, iPub };
      // A market entry only while price is still on the target side of the sniper price: past it the pullback already
      // happened (the limit would have been the trade) and the stop would sit a pip away (absurd R).
      const mktOk = (px: number) => dir * (px - sniper) >= 0;
      // No pullback: buy at market on the close of the bar the higher high is confirmed.
      if (P.entryMode === 'market' && mktOk(bars[iPub].c)) {
        const entry = bars[iPub].c;
        const pl = plan(entry);
        if (!pl) {
          skippedRR++;
          continue;
        }
        const st: SniperSetup = { ...base, entryType: 'market', entry, ...pl, iFill: iPub, status: 'open' };
        track(st, dir);
        setups.push(st);
        continue;
      }
      const pl = plan(sniper);
      if (!pl) {
        skippedRR++;
        continue;
      }
      const st: SniperSetup = { ...base, entryType: 'limit', entry: sniper, ...pl, status: 'pending' };
      // Already traded through the entry before the setup could be known → missed (no look-ahead), or market instead.
      let touched = false;
      for (let i = end.i + 1; i <= iPub && !touched; i++) touched = dir === 1 ? bars[i].l <= sniper : bars[i].h >= sniper;
      if (touched) {
        const mk = (P.entryMode === 'limitOrMarket' || P.entryMode === 'market') && mktOk(bars[iPub].c) ? plan(bars[iPub].c) : undefined;
        if (mk) {
          Object.assign(st, { entryType: 'market', entry: bars[iPub].c, ...mk, iFill: iPub, status: 'open' });
          track(st, dir);
        } else {
          st.status = 'missed';
          st.iExit = iPub;
        }
      } else track(st, dir);
      setups.push(st);
    }
  };

  /** Earliest entry: market on the close that breaks the previous high (low) once the key low (high) is confirmed. */
  const buildBreakout = (dir: 1 | -1) => {
    const starts = dir === 1 ? lows : highs;
    const levels = dir === 1 ? highs : lows;
    for (const start of starts) {
      const conf = start.i + P.pivot;
      if (conf >= n) continue;
      let prev: Pivot | undefined;
      for (let j = levels.length - 1; j >= 0; j--)
        if (levels[j].i < start.i) {
          prev = levels[j];
          break;
        }
      if (!prev || (dir === 1 ? prev.p <= start.p : prev.p >= start.p)) continue;
      let iB = -1;
      for (let i = start.i + 1; i < n && i <= conf + P.expiry; i++) {
        if (dir === 1 ? bars[i].l < start.p : bars[i].h > start.p) break; // the key low broke first
        if (i >= conf && (dir === 1 ? bars[i].c > prev.p : bars[i].c < prev.p)) {
          iB = i;
          break;
        }
      }
      if (iB < 0) continue;
      const a = atr[iB];
      if (!(a > 0) || Math.abs(bars[iB].c - start.p) < P.minWaveAtr * a) continue;
      const z = demandCandle(bars, start.i, iB, dir, P.maxBack, P.merge);
      if (!z) continue;
      const id = `${dir}|${z.i1}`;
      if (used.has(id)) continue;
      used.add(id);
      const mid = (z.hi + z.lo) / 2;
      const stop = stopOf(z, start, dir);
      const entry = bars[iB].c;
      const pl = planOf(entry, stop, dir, undefined); // no higher high yet → fixed R
      if (!pl) {
        skippedRR++;
        continue;
      }
      const st: SniperSetup = { dir, waveStart: { ...start }, waveEnd: { ...prev }, zone: { i0: z.i0, i1: z.i1, hi: z.hi, lo: z.lo }, iImpulse: z.iImpulse, p50: roundStep(mid, pip), sniper: sniperEntry(mid, pip, dir, P.rounding, P.offsetPips), entryType: 'market', entry, stop, ...pl, pip, iPub: iB, iFill: iB, status: 'open' };
      track(st, dir);
      setups.push(st);
    }
  };

  const run = P.entryMode === 'breakout' ? buildBreakout : build;
  if (P.dir !== 'short') run(1);
  if (P.dir !== 'long') run(-1);
  setups.sort((a, b) => a.iPub - b.iPub || a.zone.i1 - b.zone.i1);

  const filled = setups.filter((s) => s.iFill !== undefined);
  const closed = setups.filter((s) => s.r !== undefined);
  const wins = closed.filter((s) => s.status === 'win').length;
  const totalR = closed.reduce((a, s) => a + s.r!, 0);
  const stats: SniperStats = {
    setups: setups.length,
    filled: filled.length,
    filledPct: setups.length ? (filled.length / setups.length) * 100 : 0,
    trades: closed.length,
    wins,
    winRate: closed.length ? (wins / closed.length) * 100 : 0,
    avgR: closed.length ? totalR / closed.length : 0,
    totalR,
    avgMaePips: closed.length ? closed.reduce((a, s) => a + (s.maePips ?? 0), 0) / closed.length : 0,
    zeroDdPct: closed.length ? (closed.filter((s) => (s.maePips ?? 0) <= 1 + 1e-9).length / closed.length) * 100 : 0,
    skippedRR,
  };
  return { setups, stats, pip };
}

export type SniperEvent = 'NEW_SETUP' | 'LIMIT_FILLED' | 'TP_HIT' | 'SL_HIT' | 'SETUP_CANCELLED';

/** The webhook / MT5-bridge style alert payload. */
export function sniperAlertJson(event: SniperEvent, s: SniperSetup, ticker: string, tf: string): string {
  const d = priceDecimals(s.pip);
  const r = (v: number) => Number(v.toFixed(d));
  return JSON.stringify({ event, dir: s.dir === 1 ? 'BUY' : 'SELL', entry: r(s.entry), sl: r(s.stop), tp: r(s.target), rr: Number(s.rr.toFixed(2)), ticker, tf });
}

/** The event a setup's current status stands for (undefined for missed / expired / timeout). */
export function sniperEventOf(s: SniperSetup): SniperEvent | undefined {
  return s.status === 'pending' ? 'NEW_SETUP' : s.status === 'open' ? 'LIMIT_FILLED' : s.status === 'win' ? 'TP_HIT' : s.status === 'loss' ? 'SL_HIT' : s.status === 'cancelled' ? 'SETUP_CANCELLED' : undefined;
}
