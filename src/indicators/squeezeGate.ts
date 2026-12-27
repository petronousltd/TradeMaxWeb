/**
 * Squeeze Gate Breakout (SGB): own TypeScript version of the open Pine script "Squeeze Gate Breakout" by its author
 * (published as "Janus Squeeze Breakout"). Same rules, defaults and order of checks per closed candle.
 *
 * A single "gate" is tracked at a time. It is one of two kinds:
 *  · Squeeze coil — a run of low-volatility bars (ATR or Bollinger-bandwidth rank in the lowest `rankMax` %), boxed by
 *    the high and low of those bars. It arms once it has `coilMin` bars and has contracted at least `contrMin` % against
 *    the range before it.
 *  · Trend pause — in a trend (MA order, slope and efficiency all agree), a swing extreme `K` bars back that the bars
 *    since have not exceeded. It arms at once, boxed around that pause.
 * An armed gate signals when a candle breaks its frozen edge (close through it, or any trade beyond it), passes the
 * direction, cloud, higher-timeframe, volume and body filters, and scores at least `minScore` on six weighted factors.
 * A gate that does not break in time, or breaks the wrong way, is cancelled.
 *
 * Entry is the breaking close (or the edge on a wick break), the stop is the opposite edge (or the midline), and three
 * targets sit at `r1`/`r2`/`r3` times the risk. The record counts how often the first target is reached before the stop.
 *
 * Closed bars only; the signal on each bar uses no later bar. Higher-timeframe values come from the last CLOSED higher
 * candle. Pure and DOM-free.
 */
import { type Bar, followTrade, type Trade } from './barTools';
import { atr, change, ema, highest, lowest, percentRank, sma, stdev } from './library';

export type Freq = 'normal' | 'more' | 'max' | 'custom';
export interface SgbParams {
  useSqueeze: boolean;
  volMode: 'atr' | 'bb';
  atrLen: number;
  bbLen: number;
  rankLen: number;
  rankMax: number;
  coilMin: number;
  coilMax: number;
  graceMax: number;
  coilAtr: number;
  priorLen: number;
  contrMin: number;
  coilExpiry: number;
  useTrend: boolean;
  freq: Freq;
  cPause: number;
  cPivot: number;
  cEr: number;
  erLen: number;
  slopeLen: number;
  trendAtr: number;
  trendExpiry: number;
  breakMode: 'close' | 'wick';
  side: 'both' | 'long' | 'short';
  useBody: boolean;
  bodyMin: number;
  useVol: boolean;
  volLen: number;
  volMult: number;
  minScore: number;
  wTight: number;
  wContr: number;
  wLen: number;
  wVol: number;
  wBody: number;
  wCloud: number;
  maType: 'ema' | 'sma';
  ma1Len: number;
  ma2Len: number;
  useCloud: boolean;
  useOrder: boolean;
  htfMode: 'off' | 'cloud' | 'squeeze' | 'both';
  stopMode: 'edge' | 'mid';
  stopPad: number;
  r1: number;
  r2: number;
  r3: number;
}
export const SGB_DEFAULTS: SgbParams = {
  useSqueeze: true, volMode: 'atr', atrLen: 14, bbLen: 20, rankLen: 100, rankMax: 30,
  coilMin: 6, coilMax: 60, graceMax: 2, coilAtr: 3.5, priorLen: 20, contrMin: 15, coilExpiry: 30,
  useTrend: true, freq: 'more', cPause: 2, cPivot: 5, cEr: 0.25, erLen: 20, slopeLen: 5, trendAtr: 3, trendExpiry: 10,
  breakMode: 'close', side: 'both', useBody: false, bodyMin: 50, useVol: false, volLen: 20, volMult: 1.2,
  minScore: 40, wTight: 20, wContr: 20, wLen: 15, wVol: 15, wBody: 15, wCloud: 15,
  maType: 'ema', ma1Len: 50, ma2Len: 200, useCloud: false, useOrder: false,
  htfMode: 'off', stopMode: 'edge', stopPad: 0, r1: 1, r2: 2, r3: 3,
};

/** `normal`/`more`/`max` pick the pause bars (K), the swing lookback and the minimum efficiency; `custom` reads its own three. */
export const freqOf = (p: Pick<SgbParams, 'freq' | 'cPause' | 'cPivot' | 'cEr'>): { K: number; piv: number; erMin: number } =>
  p.freq === 'normal' ? { K: 3, piv: 10, erMin: 0.35 }
  : p.freq === 'more' ? { K: 2, piv: 5, erMin: 0.25 }
  : p.freq === 'max' ? { K: 1, piv: 3, erMin: 0.15 }
  : { K: p.cPause, piv: p.cPivot, erMin: p.cEr };

export type GateState = 'armed' | 'signal' | 'cancelled';
export interface SgbGate {
  isTrend: boolean;
  dir: 1 | -1 | 0;
  top: number;
  bot: number;
  /** First bar of the box, the bar it armed on, and the bar it ended on (break or cancel). */
  startI: number;
  armI: number;
  endI?: number;
  state: GateState;
  /** Why it was cancelled, or empty. */
  why?: string;
}
export interface SgbTrade extends Trade {
  isTrend: boolean;
  kind: string;
  score: number;
  /** All three targets. `target` (the Trade field) is the first one, used for the record. */
  tps: [number, number, number];
  /** Highest target reached before the stop (0 = none). */
  reached: number;
}
export interface SgbResult {
  gates: SgbGate[];
  trades: SgbTrade[];
  /** The gate still open (forming or armed), for the dashboard. */
  live?: { state: 'forming' | 'armed'; isTrend: boolean; dir: 1 | -1 | 0; top: number; bot: number; bars: number; contr: number };
  /** Series for the chart and dashboard. */
  ma1: number[];
  ma2: number[];
  rank: number[];
  er: number[];
  /** First target reached before the stop, counted over closed trades. */
  wins: number;
  losses: number;
  /** Higher-timeframe order and rank at the last bar (undefined when off / no candles). */
  htfDir?: 1 | -1 | 0;
  htfRank?: number;
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, Number.isFinite(x) ? x : 0));
const maOf = (src: number[], len: number, kind: 'ema' | 'sma') => (kind === 'ema' ? ema(src, len) : sma(src, len));
const ok = (x: number) => Number.isFinite(x);
const highOf = (v: readonly number[], a: number, b: number) => {
  let m = -Infinity;
  for (let i = Math.max(0, a); i <= b; i++) m = Math.max(m, v[i]);
  return m;
};
const lowOf = (v: readonly number[], a: number, b: number) => {
  let m = Infinity;
  for (let i = Math.max(0, a); i <= b; i++) m = Math.min(m, v[i]);
  return m;
};

/** ATR or Bollinger-bandwidth percentile over `rankLen` (both normalised by price, so the measure is scale-free). */
function volRankSeries(b: readonly Bar[], p: Pick<SgbParams, 'volMode' | 'atrLen' | 'bbLen' | 'rankLen'>): number[] {
  const close = b.map((x) => x.c);
  const a = atr({ open: b.map((x) => x.o), high: b.map((x) => x.h), low: b.map((x) => x.l), close, volume: [], delta: [], time: [] }, p.atrLen).map((v, i) => v / close[i]);
  const avg = sma(close, p.bbLen);
  const bw = stdev(close, p.bbLen).map((v, i) => v / avg[i]);
  return percentRank(p.volMode === 'atr' ? a : bw, p.rankLen);
}

/** Internal mutable gate. */
interface G {
  state: 0 | 1 | 2;
  isTrend: boolean;
  dir: 1 | -1 | 0;
  top: number;
  bot: number;
  startI: number;
  armI: number;
  bars: number;
  grace: number;
  armedBars: number;
  refAtr: number;
  refRange: number;
  contr: number;
  er: number;
}

/** `htf` = closed higher-timeframe candles for the HTF filter (ignored when `htfMode` is off). */
export function runSqueezeGate(b: readonly Bar[], p: SgbParams, tick = 0, htf: readonly Bar[] = []): SgbResult {
  const n = b.length, res: SgbResult = { gates: [], trades: [], ma1: [], ma2: [], rank: [], er: [], wins: 0, losses: 0 };
  const close = b.map((x) => x.c), high = b.map((x) => x.h), low = b.map((x) => x.l);
  const A = atr({ open: b.map((x) => x.o), high, low, close, volume: [], delta: [], time: [] }, p.atrLen);
  const rank = volRankSeries(b, p);
  const ma1 = maOf(close, p.ma1Len, p.maType), ma2 = maOf(close, p.ma2Len, p.maType);
  res.ma1 = ma1;
  res.ma2 = ma2;
  res.rank = rank;

  // Efficiency ratio: net move over the summed move of the last erLen bars.
  const absChg = change(close, 1).map((x) => Math.abs(x));
  const er = close.map((_, i) => {
    if (i < p.erLen) return 0;
    let path = 0;
    for (let k = i - p.erLen + 1; k <= i; k++) path += absChg[k];
    return path > 0 ? Math.abs(close[i] - close[i - p.erLen]) / path : 0;
  });
  res.er = er;

  const volAvg = sma(b.map((x) => x.v), p.volLen);
  const hasVol = b.some((x) => x.v > 0);

  const { K, piv, erMin } = freqOf(p);
  const pivHi = highest(high, piv), pivLo = lowest(low, piv);
  const hiPrior = highest(high, p.priorLen), loPrior = lowest(low, p.priorLen);

  // Higher-timeframe order and rank at each bar, from the last closed higher candle (ends at or before the bar's time).
  const hM1 = maOf(htf.map((x) => x.c), p.ma1Len, p.maType), hM2 = maOf(htf.map((x) => x.c), p.ma2Len, p.maType);
  const hDirSeq = htf.map((_, i) => (ok(hM1[i]) && ok(hM2[i]) ? (hM1[i] > hM2[i] ? 1 : hM1[i] < hM2[i] ? -1 : 0) : 0) as 1 | -1 | 0);
  const hRankSeq = htf.length ? volRankSeries(htf, p) : [];
  const hAlignDir: (1 | -1 | 0)[] = [], hAlignRank: number[] = [];
  for (let i = 0, k = -1; i < n; i++) {
    while (k + 1 < htf.length && htf[k + 1].t <= b[i].t) k++;
    hAlignDir.push(k < 0 ? 0 : hDirSeq[k]);
    hAlignRank.push(k < 0 ? 100 : hRankSeq[k] ?? 100);
  }

  const g: G = { state: 0, isTrend: false, dir: 0, top: NaN, bot: NaN, startI: 0, armI: 0, bars: 0, grace: 0, armedBars: 0, refAtr: NaN, refRange: NaN, contr: 0, er: 0 };
  let liveGate: SgbGate | undefined;

  const startCoil = (i: number) => {
    g.state = 1;
    g.isTrend = false;
    g.dir = 0;
    g.top = high[i];
    g.bot = low[i];
    g.startI = i;
    g.bars = 1;
    g.grace = 0;
    g.refAtr = A[i];
    g.refRange = hiPrior[i - 1] - loPrior[i - 1];
    g.contr = 0;
  };
  const arm = (i: number) => {
    g.state = 2;
    g.armedBars = 0;
    g.armI = i;
    const gate: SgbGate = { isTrend: g.isTrend, dir: g.dir, top: g.top, bot: g.bot, startI: g.startI, armI: i, state: 'armed' };
    res.gates.push(gate);
    liveGate = gate;
  };
  const endGate = (i: number, state: GateState, why = '') => {
    if (liveGate) {
      liveGate.endI = i;
      liveGate.state = state;
      liveGate.why = why;
      liveGate.dir = g.dir;
    }
    liveGate = undefined;
    g.state = 0;
  };

  for (let i = 0; i < n; i++) {
    if (Number.isNaN(A[i])) continue;
    const x = b[i], a = A[i], inSq = ok(rank[i]) && rank[i] <= p.rankMax;
    const cloudHi = Math.max(ma1[i], ma2[i]), cloudLo = Math.min(ma1[i], ma2[i]);

    // ── 1 · armed gate: does this candle break it? ──
    if (g.state === 2) {
      g.armedBars += 1;
      if (liveGate) liveGate.endI = i;
      const up = (p.breakMode === 'close' ? x.c : x.h) > g.top;
      const dn = (p.breakMode === 'close' ? x.c : x.l) < g.bot;
      const d: 1 | -1 | 0 = up ? 1 : dn ? -1 : 0;
      let why = '';
      if (up && dn) why = 'swept both edges';
      else if (d !== 0) {
        const rng = x.h - x.l, body = rng > 0 ? (d * (x.c - x.o)) / rng : 0;
        const sideOk = p.side === 'both' || (p.side === 'long' && d === 1) || (p.side === 'short' && d === -1);
        const onSide = d === 1 ? x.c > cloudHi : x.c < cloudLo;
        const ordered = d === 1 ? ma1[i] > ma2[i] : ma1[i] < ma2[i];
        const rvol = hasVol && volAvg[i] > 0 ? x.v / volAvg[i] : NaN;
        const htfDir = hAlignDir[i], htfRank = hAlignRank[i];
        const htfSqOk = p.htfMode === 'off' || p.htfMode === 'cloud' || htfRank <= p.rankMax;
        const htfNeedDir = p.htfMode === 'cloud' || p.htfMode === 'both';
        const htfOk = htfSqOk && (!htfNeedDir || htfDir === d);

        const height = g.top - g.bot;
        const fTight = clamp01(1 - height / ((g.isTrend ? p.trendAtr : p.coilAtr) * g.refAtr));
        const fContr = clamp01(g.contr / 0.7);
        const fLen = g.isTrend ? clamp01(g.er / 0.6) : clamp01(g.bars / (p.coilMin * 3));
        const fVol = clamp01((hasVol ? rvol : 0) / 2);
        const fBody = clamp01(body);
        const fCloud = (onSide ? 0.5 : 0) + (ordered ? 0.5 : 0);
        const wv = hasVol ? p.wVol : 0;
        const wSum = p.wTight + p.wContr + p.wLen + wv + p.wBody + p.wCloud;
        const score = wSum > 0 ? (100 * (p.wTight * fTight + p.wContr * fContr + p.wLen * fLen + wv * fVol + p.wBody * fBody + p.wCloud * fCloud)) / wSum : 100;

        if (g.isTrend && d !== g.dir) why = 'broke against the trend';
        else if (!sideOk) why = 'direction not allowed';
        else if (p.useCloud && !onSide) why = 'wrong side of the cloud';
        else if (p.useOrder && !ordered) why = 'MA order disagrees';
        else if (!htfOk) why = 'higher timeframe disagrees';
        else if (p.useVol && hasVol && rvol < p.volMult) why = 'volume too low';
        else if (p.useBody && body * 100 < p.bodyMin) why = 'weak candle body';
        else if (score < p.minScore) why = `score ${score.toFixed(0)} below minimum`;
        else {
          const edge = d === 1 ? g.top : g.bot;
          const entry = p.breakMode === 'close' ? x.c : d === 1 ? Math.max(x.o, edge) : Math.min(x.o, edge);
          const stopBase = p.stopMode === 'mid' ? (g.top + g.bot) / 2 : d === 1 ? g.bot : g.top;
          const stop = stopBase - d * p.stopPad * tick;
          const risk = Math.max(Math.abs(entry - stop), tick || Math.abs(entry) * 1e-9 || 1e-9);
          const tps: [number, number, number] = [entry + d * p.r1 * risk, entry + d * p.r2 * risk, entry + d * p.r3 * risk];
          const trade: SgbTrade = { i, dir: d, entry, stop, target: tps[0], isTrend: g.isTrend, kind: g.isTrend ? 'trend pullback' : 'squeeze break', score, tps, reached: 0 };
          res.trades.push(trade);
          endGate(i, 'signal');
          continue;
        }
      } else if (g.armedBars >= (g.isTrend ? p.trendExpiry : p.coilExpiry)) why = 'expired without breaking';

      if (why) endGate(i, 'cancelled', why);
      continue;
    }

    // ── 2 · trend pause arms at once ──
    if (p.useTrend && i >= K + piv && i >= p.slopeLen) {
      const j = i - K;
      const strong = er[j] >= erMin;
      const upTrend = strong && ma1[i] > ma2[i] && ma1[i] > ma1[i - p.slopeLen] && close[i] > ma2[i];
      const dnTrend = strong && ma1[i] < ma2[i] && ma1[i] < ma1[i - p.slopeLen] && close[i] < ma2[i];
      const sinceHi = highOf(high, i - K + 1, i), sinceLo = lowOf(low, i - K + 1, i);
      const pauseLo = lowOf(low, i - K, i), pauseHi = highOf(high, i - K, i);
      const upPause = upTrend && high[j] >= pivHi[j] && sinceHi <= high[j] && high[j] - pauseLo <= p.trendAtr * a;
      const dnPause = dnTrend && low[j] <= pivLo[j] && sinceLo >= low[j] && pauseHi - low[j] <= p.trendAtr * a;
      if (upPause || dnPause) {
        if (liveGate) endGate(i, 'cancelled', 'replaced by a trend pause');
        g.isTrend = true;
        g.dir = upPause ? 1 : -1;
        g.top = upPause ? high[j] : pauseHi;
        g.bot = upPause ? pauseLo : low[j];
        g.startI = j;
        g.bars = K + 1;
        g.refAtr = a;
        const base = hiPrior[j] - loPrior[j];
        g.contr = base > 0 ? clamp01(1 - (g.top - g.bot) / base) : 0;
        g.er = er[j];
        arm(i);
        continue;
      }
    }

    // ── 3 · start a squeeze coil ──
    if (p.useSqueeze && g.state === 0) {
      if (inSq && i >= p.priorLen && ok(hiPrior[i - 1])) startCoil(i);
      continue;
    }

    // ── 4 · a forming coil grows, drops or arms ──
    if (g.state === 1) {
      const nt = Math.max(g.top, x.h), nb = Math.min(g.bot, x.l);
      g.grace = inSq ? 0 : g.grace + 1;
      if (g.grace > p.graceMax || g.bars >= p.coilMax) g.state = 0;
      else if (nt - nb > p.coilAtr * g.refAtr) {
        g.state = 0;
        if (inSq && i >= p.priorLen && ok(hiPrior[i - 1])) startCoil(i);
      } else {
        g.top = nt;
        g.bot = nb;
        g.bars += 1;
        g.contr = g.refRange > 0 ? clamp01(1 - (nt - nb) / g.refRange) : 0;
        if (g.bars >= p.coilMin && g.contr * 100 >= p.contrMin) arm(i);
      }
    }
  }

  // Resolve each trade: first target before the stop (same-bar both = loss, as followTrade counts the stop first).
  for (const t of res.trades) {
    const ex = followTrade(b, t.i, t.dir, t.entry, t.stop, t.target);
    Object.assign(t, ex);
    if (ex.exitI !== undefined) {
      ex.win ? res.wins++ : res.losses++;
      let reached = 0;
      for (let k = t.i + 1; k <= ex.exitI; k++) {
        if (t.dir === 1 ? b[k].l <= t.stop : b[k].h >= t.stop) break;
        for (let m = 0; m < 3; m++) if (t.dir === 1 ? b[k].h >= t.tps[m] : b[k].l <= t.tps[m]) reached = Math.max(reached, m + 1);
      }
      t.reached = reached;
    }
  }

  // The gate still open, for the dashboard.
  if (g.state === 1) res.live = { state: 'forming', isTrend: false, dir: 0, top: g.top, bot: g.bot, bars: g.bars, contr: g.contr };
  else if (g.state === 2) res.live = { state: 'armed', isTrend: g.isTrend, dir: g.dir, top: g.top, bot: g.bot, bars: g.bars, contr: g.contr };
  if (p.htfMode !== 'off' && htf.length) {
    res.htfDir = hAlignDir[n - 1];
    res.htfRank = hAlignRank[n - 1];
  }
  return res;
}
