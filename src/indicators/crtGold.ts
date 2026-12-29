/**
 * CRT Gold: Candle Range Theory tuned for gold, but it runs on any symbol. A clean-room build of a Candle-Range-Theory
 * strategy published for XAUUSD (a Pine "liquidation" model read from its written rules); no vendor code or name. Pure,
 * DOM-free, closed-bars-only and causal (a signal at bar i uses no bar after i; the exit may look ahead). The chart layer
 * (src/ui/crtGoldMount.ts), the scanner and the Report use it. Nothing is traded.
 *
 *  1. Reference range: the PREVIOUS candle's high (CRH) and low (CRL). By default that is the chart's own prior candle
 *     (the Pine's high[1] / low[1]); a `refTf` above the chart timeframe reads the prior candle of a higher timeframe
 *     instead. A liquidation-sweep confirms when the candle sweeps one extreme and CLOSES BACK INSIDE the range:
 *       · bullish (long): low < CRL and close > CRL — the low was swept and price closed back inside;
 *       · bearish (short): high > CRH and close < CRH.
 *     Detection and the levels reuse src/indicators/crt.ts (crtOf); a candle that swept both sides is skipped.
 *  2. Three filters, each a toggle (the clearly-intended reading of the Pine's `long_condition`: `and` binds tighter than
 *     `or`, so it is trend-bias AND crt-liquidation AND not-quiet-hours AND (volume-spike OR volatility-spike)):
 *       · Daily-EMA trend bias: EMA(close, emaLen) on a DAILY series. Longs only when the confirmation close is above the
 *         last CLOSED daily EMA, shorts only when below it.
 *       · News / volatility: a volume spike (volume > volMult × SMA(volume, 20)) OR an ATR-volatility spike
 *         (ATR(14) > atrMult × SMA(ATR, 5)), measured on the chart's confirmation candle. On a feed without volume only
 *         the ATR condition is used.
 *       · Killzones: the sweep must fall in a London / New-York session window rather than the quiet hours (the Pine's
 *         `session_zone != "quiet_hours"`); windows are on the CET clock, offset from UTC by cetOffset.
 *  3. Levels (the Pine has none — only strategy.entry — so these are added to make it measurable): entry at the
 *     confirmation close; stop beyond the sweep extreme ∓ slBufAtr × ATR (reference); the primary target is the opposite
 *     range extreme (CRH for longs / CRL for shorts) with a minimum reward : risk gate, and intermediate targets at 50 %
 *     and tp2Lvl × the range. The trade is followed on the chart's candles (so the fill and exit land on real bars).
 */
import { type Bar, followTrade } from './barTools';
import { crtOf, type CrtBar, CRT_DEFAULTS, type CrtParams } from './crt';
import { atr, ema, sma } from './library';
import { DAY } from '../core/timeframes';

export type Side = 'both' | 'long' | 'short';

export interface CrtGoldParams {
  /** Reference timeframe (ms). 0 (or ≤ the chart timeframe) = the chart's own previous candle, matching the Pine. */
  refTf: number;
  /** Stop beyond the sweep extreme, × ATR (reference). */
  slBufAtr: number;
  /** TP2 as a fraction of the range (TP1 is fixed at 0.5, the primary target is the opposite extreme). */
  tp2Lvl: number;
  // ── CRT quality ──
  useQuality: boolean;
  /** Reference range ≥ this × ATR (reference). */
  minRangeAtr: number;
  /** Sweep depth beyond the range ≤ this × the range. */
  maxSweep: number;
  /** Close back inside by ≥ this × the range. */
  minCloseBack: number;
  // ── Daily-EMA trend bias ──
  useBias: boolean;
  /** Length of the daily EMA. */
  emaLen: number;
  // ── News / volatility ──
  useNews: boolean;
  /** Volume > this × SMA(volume, 20). */
  volMult: number;
  /** ATR(14) > this × SMA(ATR, 5). */
  atrMult: number;
  // ── Killzones ──
  useKill: boolean;
  /** Minutes to add to UTC to reach the killzone clock (CET ≈ 60). */
  cetOffset: number;
  // ── Trade ──
  side: Side;
  /** Least reward : risk to the primary target (CRH / CRL). */
  minRr: number;
}

export const CRTG_DEFAULTS: CrtGoldParams = {
  refTf: 0,
  slBufAtr: 0.05,
  tp2Lvl: 0.9,
  useQuality: true,
  minRangeAtr: 0.5,
  maxSweep: 0.75,
  minCloseBack: 0.1,
  useBias: true,
  emaLen: 20,
  useNews: true,
  volMult: 1.5,
  atrMult: 2.0,
  useKill: true,
  cetOffset: 60,
  side: 'both',
  minRr: 1.5,
};

export interface CrtGoldSetup {
  dir: 1 | -1;
  /** Reference C1 / C2 open times, and C2's close (the confirmation). */
  t1: number;
  t2: number;
  tConf: number;
  crh: number;
  crl: number;
  /** The sweep extreme (the liquidation) and C2's close. */
  sweep: number;
  c2c: number;
  entry: number;
  stop: number;
  tp1: number;
  tp2: number;
  tp3: number;
  rr: number;
  // filter read-outs
  biasOk: boolean;
  /** The daily-EMA value in force at the confirmation (NaN when unknown). */
  biasVal: number;
  newsOk: boolean;
  volSpike: boolean;
  atrSpike: boolean;
  inKill: boolean;
  killFrac: number;
  // chart mapping (indices into the chart bars)
  /** First chart bar of C1 (box start). */
  iC1: number;
  /** Entry bar: the chart bar whose close is C2's close. */
  i: number;
  // trade outcome (followed on the chart bars; undefined while open)
  exitI?: number;
  win?: boolean;
  r?: number;
  /** Highest target reached before the stop (0 none … 3 = CRH/CRL). */
  reached: number;
  slI?: number;
  tp1I?: number;
  tp2I?: number;
  tp3I?: number;
}

export interface CrtGoldResult {
  /** Confirmed setups that passed every filter (one trade each), oldest first. */
  setups: CrtGoldSetup[];
  /** Confirmed liquidations rejected by a filter (for the dashboard's "last look"); not traded. */
  rejected: CrtGoldSetup[];
  wins: number;
  losses: number;
  /** Daily-EMA bias at the last reference candle, for the dashboard. */
  biasNow: 1 | -1 | 0;
  /** The daily-EMA value in force at the last reference candle (NaN when unknown), for the chart line. */
  biasLevel: number;
  /** The newest setup (passed or rejected), for the dashboard. */
  last?: CrtGoldSetup;
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, Number.isFinite(x) ? x : 0));
const DAYMS = 86_400_000;

/** Killzone windows in killzone-clock minutes since midnight (CET): London and New York; the lunch / off-session is quiet. */
const KILLZONES: ReadonlyArray<readonly [number, number]> = [
  [8 * 60, 12 * 60], // London
  [14 * 60 + 30, 18 * 60], // New York (open through close)
];

/** ATR (14) over reference candles. */
function refAtr(b: readonly CrtBar[]): number[] {
  return atr({ open: b.map((x) => x.o), high: b.map((x) => x.h), low: b.map((x) => x.l), close: b.map((x) => x.c), volume: [], delta: [], time: [] }, 14);
}

/** Share of the candle [t, t + dur) that overlaps any killzone window, on the killzone clock. 0 = quiet hours. */
function killOverlap(t: number, dur: number, offsetMin: number): number {
  const base = (((t + offsetMin * 60_000) % DAYMS) + DAYMS) % DAYMS;
  const m0 = base / 60_000;
  const m1 = m0 + dur / 60_000;
  let best = 0;
  for (const shift of [0, 24 * 60]) {
    for (const [a, b] of KILLZONES) {
      const lo = a + shift, hi = b + shift;
      const ov = Math.min(m1, hi) - Math.max(m0, lo);
      if (ov > best) best = ov;
    }
  }
  return clamp01(best / (dur / 60_000));
}

/**
 * `bars` = the chart's candles; `p` the settings; `chartTf` their size (ms); `ref` the reference candles (the chart's
 * own bars when refTf ≤ chartTf, otherwise closed higher candles from the chart's higher-candle mechanism); `daily` the
 * closed daily candles for the trend bias. Returns the confirmed, filtered liquidations as trades followed on the
 * chart's candles.
 */
export function runCrtGold(bars: readonly Bar[], p: CrtGoldParams, chartTf: number, ref: readonly CrtBar[], daily: readonly CrtBar[]): CrtGoldResult {
  const res: CrtGoldResult = { setups: [], rejected: [], wins: 0, losses: 0, biasNow: 0, biasLevel: NaN };
  if (ref.length < 2 || bars.length < 2 || !(chartTf > 0)) return res;
  const refTf = p.refTf > chartTf ? p.refTf : chartTf;

  const A = refAtr(ref);
  // Chart-bar volume and ATR, for the news / volatility filter (always present on the chart's own candles).
  const cHigh = bars.map((x) => x.h), cLow = bars.map((x) => x.l), cClose = bars.map((x) => x.c);
  const cAtr = atr({ open: bars.map((x) => x.o), high: cHigh, low: cLow, close: cClose, volume: [], delta: [], time: [] }, 14);
  const cAtrSma = sma(cAtr, 5);
  const vol = bars.map((x) => x.v);
  const hasVol = vol.some((v) => v > 0);
  const volSma = sma(vol, 20);

  // Daily EMA for the trend bias, read causally (the last daily candle fully closed by the confirmation).
  const dEma = ema(daily.map((x) => x.c), Math.max(1, Math.round(p.emaLen)));

  const crtP: CrtParams = { ...CRT_DEFAULTS, quality: p.useQuality, qMinRangeAtr: p.minRangeAtr, qMaxSweep: p.maxSweep, qMinCloseBack: p.minCloseBack, qCloseHalf: false, tp2Lvl: p.tp2Lvl, slBufAtr: p.slBufAtr };

  // Chart bar open time → index (bars are contiguous on their timeframe).
  const at = new Map<number, number>();
  for (let i = 0; i < bars.length; i++) at.set(bars[i].t, i);
  const first = bars[0].t, lastClose = bars[bars.length - 1].t + chartTf;

  let dIdx = -1; // daily pointer; tConf increases with k, so it only advances
  for (let k = 1; k < ref.length; k++) {
    const s = crtOf(ref[k - 1], ref[k], refTf, A[k - 1], crtP);
    if (!s) continue;
    const dir = s.dir, c2 = ref[k], c1 = ref[k - 1];
    const tConf = s.tConf; // c2.t + refTf
    if (tConf < first || tConf > lastClose) continue; // outside the chart's history
    const iEntry = at.get(tConf - chartTf);
    if (iEntry === undefined) continue; // no chart bar closes exactly here

    // Daily-EMA bias in force at the confirmation.
    while (dIdx + 1 < daily.length && daily[dIdx + 1].t + DAY <= tConf) dIdx++;
    const biasVal = dIdx >= 0 ? dEma[dIdx] : NaN;
    const biasOk = Number.isFinite(biasVal) && (dir === 1 ? s.c2c > biasVal : s.c2c < biasVal);

    // News / volatility on the confirmation chart bar.
    const volSpike = hasVol && volSma[iEntry] > 0 && vol[iEntry] > p.volMult * volSma[iEntry];
    const atrSpike = Number.isFinite(cAtr[iEntry]) && Number.isFinite(cAtrSma[iEntry]) && cAtrSma[iEntry] > 0 && cAtr[iEntry] > p.atrMult * cAtrSma[iEntry];
    const newsOk = volSpike || atrSpike;

    // Killzone of the sweep candle (0 = quiet hours).
    const killFrac = killOverlap(c2.t, refTf, p.cetOffset);
    const inKill = killFrac > 0;

    const entry = bars[iEntry].c;
    const stop = s.sl;
    const risk = (entry - stop) * dir;
    const rr = risk > 0 ? ((s.tp3 - entry) * dir) / risk : 0;
    const iC1 = at.get(c1.t) ?? iEntry;

    const setup: CrtGoldSetup = {
      dir, t1: c1.t, t2: c2.t, tConf, crh: s.crh, crl: s.crl, sweep: s.sweep, c2c: s.c2c,
      entry, stop, tp1: s.tp1, tp2: s.tp2, tp3: s.tp3, rr,
      biasOk, biasVal, newsOk, volSpike, atrSpike, inKill, killFrac,
      iC1, i: iEntry, reached: 0,
    };

    // Gates — the intended reading of the Pine's long_condition (and binds tighter than or).
    const sideOk = p.side === 'both' || (p.side === 'long' && dir === 1) || (p.side === 'short' && dir === -1);
    const pass = sideOk && risk > 0 && rr >= p.minRr
      && (!p.useBias || biasOk) && (!p.useKill || inKill) && (!p.useNews || newsOk);
    if (!pass) { res.rejected.push(setup); continue; }

    const ex = followTrade(bars, iEntry, dir, entry, stop, s.tp3);
    if (ex.exitI !== undefined) {
      setup.exitI = ex.exitI; setup.win = ex.win; setup.r = ex.r;
      ex.win ? res.wins++ : res.losses++;
      for (let m = iEntry + 1; m <= ex.exitI; m++) {
        const b = bars[m];
        if (setup.slI === undefined && (dir === 1 ? b.l <= stop : b.h >= stop)) setup.slI = m;
        if (setup.tp1I === undefined && (dir === 1 ? b.h >= s.tp1 : b.l <= s.tp1)) { setup.tp1I = m; setup.reached = Math.max(setup.reached, 1); }
        if (setup.tp2I === undefined && (dir === 1 ? b.h >= s.tp2 : b.l <= s.tp2)) { setup.tp2I = m; setup.reached = Math.max(setup.reached, 2); }
        if (setup.tp3I === undefined && (dir === 1 ? b.h >= s.tp3 : b.l <= s.tp3)) { setup.tp3I = m; setup.reached = Math.max(setup.reached, 3); }
        if (setup.slI === m) break; // the stop ends the trade
      }
    }
    res.setups.push(setup);
  }

  // Daily-EMA bias at the last reference candle (for the dashboard): the last ref's close vs its EMA.
  const lastRef = ref[ref.length - 1];
  let dLast = -1;
  for (let j = 0; j < daily.length; j++) { if (daily[j].t + DAY <= lastRef.t + refTf) dLast = j; else break; }
  const bv = dLast >= 0 ? dEma[dLast] : NaN;
  res.biasLevel = bv;
  res.biasNow = Number.isFinite(bv) ? (lastRef.c > bv ? 1 : lastRef.c < bv ? -1 : 0) : 0;

  const all = [...res.setups, ...res.rejected].sort((x, y) => y.tConf - x.tConf);
  res.last = all[0];
  return res;
}
