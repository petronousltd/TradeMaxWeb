/**
 * Strategies the Report tab can backtest: each runs one TradeMax indicator engine on a market's closed candles with the
 * settings saved in that indicator's window, and returns its closed trades (R, fill / exit times). Used by
 * src/ui/reportMount.ts. Open, pending, expired and skipped trades are left out.
 */
import { tfDivides } from '../core/timeframes';
import type { CrtBar } from '../indicators/crt';
import { type AfCandle, runAmdFractal } from '../indicators/amdFractal';
import { type CiSetup, runCrtIrl } from '../indicators/crtIrl';
import { ENGULF_DEFAULTS, EngulfParams, type EngulfSetup, runEngulf } from '../indicators/engulfingBar';
import { ICC_DEFAULTS, IccParams, type IccResult, type IccSetup, runIcc } from '../indicators/icc';
import { type PcLeg, poiName, runPoiCisd } from '../indicators/poiCisd';
import { runSniper, SNIPER_DEFAULTS, SniperParams, type SniperSetup } from '../indicators/sniperDemand';
import type { IfvgSignal } from '../indicators/sweepsIfvg';
import { afPairLabel, afPairOf, afPairProblem, loadAmdFractalUi } from '../ui/amdFractalMount';
import { loadCrtIrlUi } from '../ui/crtIrlMount';
import { loadPoiCisdUi } from '../ui/poiCisdMount';
import { loadSweepsIfvgUi, sweepsIfvgParamsFor } from '../ui/sweepsIfvgMount';
import { blackoutWindows, filterEvents, type CalendarEvent } from '../analysis/calendar';
import { runSweepsIfvgMsnr } from '../indicators/sweepsIfvgMsnr';
import { sniperPipFor } from '../indicators/sniperDemand';
import type { BtTrade, DrawTone, SetupDraw } from './metrics';
import { MORE_STRATEGIES } from './strategiesMore';
import { TRADMAX_STRATEGIES } from './strategiesTradmax';
import { STAT_STRATEGIES } from './strategiesStat';
import { CDXMSNR_STRATEGIES } from './strategiesCdxMsnr';
import { APA_STRATEGIES } from './strategiesApa';
import { MODELS_STRATEGIES } from './strategiesModels';
import { EBP_STRATEGIES } from './strategiesEbp';

const M = 60_000;
const H = 60 * M;

export interface BiasState {
  t: number[];
  d: number[];
  c: number[];
}

export interface ReportStrategy {
  id: string;
  name: string;
  /** Picker group. */
  group?: string;
  /** Signals only (no trades of their own): usable as a secondary, never as the primary or in the statistics. */
  secondaryOnly?: boolean;
  /** Extra history before the period (days) the strategy needs, e.g. daily structure. */
  warmDays?: number;
  /**
   * Bias-only strategies (no trades of their own, used as a secondary): the direction state per bar, from closed bars
   * only — t (bar open, ms), d (+1 / −1 / 0), c (close, the exit price when the state flips).
   */
  state?: (bars: CrtBar[], tf: number) => BiasState;
  /** One line on what is traded and which saved settings apply. */
  about: () => string;
  defaultTf: number;
  /**
   * Why this chart timeframe cannot run the strategy ('' = it can). With `symbol`: also why that market cannot (e.g.
   * a synthetic-only strategy on forex); the Report skips the market for this strategy then.
   */
  tfProblem: (tf: number, symbol?: string) => string;
  /**
   * What the strategy's chart tool also uses, so the Report runs it the same way: real higher-timeframe history (the
   * chart loads it from the venue: timeframe → candles before the period) and the economic calendar.
   */
  needs?: (tf: number, symbol: string, venue?: string) => { htf?: Array<{ tf: number; count: number }>; news?: boolean; pair?: string[] };
  /**
   * A known, documented bias of the engine that the bias audit should not fail on (it still must not make money on
   * noise, and no entry may depend on later bars): e.g. CRT Pro counts the stop when its fill candle also reaches TP1.
   */
  knownBias?: 'conservative';
  /** Closed trades on these bars (oldest first). `ctx`: what `needs` asked for, and the symbol's tick size. */
  run: (bars: CrtBar[], symbol: string, venue: string, tf: number, ctx?: RunCtx) => BtTrade[];
}

/** Extra inputs the Report passes to a strategy (the same ones its chart tool uses). */
export interface RunCtx {
  /** Other markets of the same venue and timeframe, by symbol (`needs.pair`: e.g. Stat Arb's hedge legs). */
  legs?: Record<string, CrtBar[]>;
  /** Real higher-timeframe candles by timeframe (closed candles; the engines use only those closed at each bar). */
  ext?: Record<number, CrtBar[]>;
  /** High-impact economic events (the app's calendar: it holds the current week only). */
  news?: CalendarEvent[];
  /** The symbol's price increment (the chart's row size), when the venue lists it. */
  tick?: number;
  /** The feed the candles come from. */
  kind?: string;
}

interface Raw {
  dir: 1 | -1;
  entry?: number;
  sl?: number;
  tp?: number;
  r?: number;
  iFill?: number;
  iExit?: number;
  how?: string;
  status?: string;
  /** The setup's drawing (see SetupDraw). */
  draw?: SetupDraw[];
}
const OPEN = new Set(['open', 'pending', 'indication', 'correction']);
function toTrades(bars: readonly CrtBar[], symbol: string, venue: string, raws: Raw[]): BtTrade[] {
  const out: BtTrade[] = [];
  for (const x of raws) {
    // Open / waiting setups: kept as opportunities (chart only, never in the statistics).
    if (x.status && OPEN.has(x.status)) {
      const last = bars[bars.length - 1];
      if (!last || x.entry === undefined || x.sl === undefined || !((x.entry - x.sl) * x.dir > 0)) continue;
      const f = x.iFill !== undefined ? bars[x.iFill] : undefined;
      const risk = Math.abs(x.entry - x.sl);
      out.push({ symbol, venue, dir: x.dir, entry: x.entry, sl: x.sl, tp: x.tp, r: f ? ((last.c - x.entry) * x.dir) / risk : 0, how: f ? 'open' : 'waiting', tFill: f ? f.t : last.t, tExit: last.t, open: true, pending: !f, ...(x.draw?.length ? { draw: x.draw } : {}) });
      continue;
    }
    if (!Number.isFinite(x.r) || x.iFill === undefined || x.iExit === undefined) continue;
    const f = bars[x.iFill];
    const e = bars[x.iExit];
    if (!f || !e || x.entry === undefined || x.sl === undefined) continue;
    out.push({ symbol, venue, dir: x.dir, entry: x.entry, sl: x.sl, tp: x.tp, r: x.r!, how: x.how ?? x.status ?? '', tFill: f.t, tExit: e.t, ...(x.draw?.length ? { draw: x.draw } : {}) });
  }
  return out.sort((a, b) => a.tFill - b.tFill);
}
const tfName = (ms: number) => (ms >= 86_400_000 ? `${ms / 86_400_000}D` : ms >= H ? `${ms / H}H` : `${ms / M}m`);
const saved = <P>(key: string, def: P): P => {
  try {
    return { ...def, ...((JSON.parse(localStorage.getItem(key) ?? '{}') as { p?: Partial<P> }).p ?? {}) };
  } catch {
    return { ...def };
  }
};

// ── Setup drawings (display only: what each strategy's chart overlay draws for that setup, from the same result) ──
type Bars = readonly CrtBar[];
/** Bar open time of index i (clamped; undefined = the last bar). */
const tAt = (bars: Bars, i: number | undefined): number => bars[Math.max(0, Math.min(bars.length - 1, i ?? bars.length - 1))].t;
const toneOf = (dir: number): DrawTone => (dir === 1 ? 'bull' : 'bear');

/** POI·CISD (poiCisdMount): the POIs, BOS, DOL, mitigation high / low, sweep, CISD level and the CISD FVG. */
function poiCisdDraw(bars: Bars, L: PcLeg): SetupDraw[] {
  const T = L.trade!;
  const tone = toneOf(L.dir);
  const tEnd = tAt(bars, T.iExit);
  const d: SetupDraw[] = [];
  for (const z of L.pois) d.push({ k: 'zone', t0: z.t, t1: z.failT ?? tEnd, p0: z.top, p1: z.bot, tone, label: z.kind === 'reclaim' ? 'Reclaim' : poiName(z.kind) });
  d.push({ k: 'line', t0: L.origin.t, t1: L.tBosCandle, p0: L.bosLevel, tone, dash: true, label: 'BOS' });
  d.push({ k: 'line', t0: L.dolT, t1: tEnd, p0: L.dol, tone: 'key', dash: true, label: 'DOL' });
  if (L.mh) d.push({ k: 'line', t0: L.mh.t, t1: L.sweep ? tAt(bars, L.sweep.i) : L.mh.t, p0: L.mh.price, tone: 'info', dash: true, label: L.dir === -1 ? 'M high' : 'M low' });
  if (L.sweep) d.push({ k: 'mark', t: tAt(bars, L.sweep.i), p: L.sweep.price, label: 'Sweep', tone: 'info', below: L.dir === 1 });
  if (L.cisd) d.push({ k: 'line', t0: tAt(bars, L.cisd.iRun), t1: tAt(bars, L.cisd.i), p0: L.cisd.level, tone, label: 'CISD' });
  if (T.fvg) d.push({ k: 'zone', t0: tAt(bars, L.cisd?.i ?? T.iArm), t1: T.iFill !== undefined ? tAt(bars, T.iFill) : tEnd, p0: T.fvg.top, p1: T.fvg.bot, tone, label: 'FVG' });
  return d;
}

/** CRT·IRL (crtIrlMount): the CRT range, C2's sweep, TP1 / TP2, the IRL FVG or ERL swing, the LTF shift and FVG. */
function crtIrlDraw(bars: Bars, s: CiSetup): SetupDraw[] {
  const T = s.trade!;
  const tone = toneOf(s.dir);
  const tEnd = tAt(bars, T.iExit);
  const d: SetupDraw[] = [{ k: 'zone', t0: s.t1, t1: tEnd, p0: s.crh, p1: s.crl, tone: 'key', label: 'CRT' }];
  d.push({ k: 'mark', t: s.t2, p: s.sweep, label: 'Sweep', tone: 'info', below: s.dir === 1 });
  d.push({ k: 'line', t0: s.tConf, t1: tEnd, p0: s.tp1, tone: 'key', dash: true, label: 'TP1' });
  if (s.tp2 !== undefined) d.push({ k: 'line', t0: s.tConf, t1: tEnd, p0: s.tp2, tone: 'key', dash: true, label: 'TP2' });
  const irl = s.atIrl ?? s.drawIrl;
  if (irl) d.push({ k: 'zone', t0: irl.t, t1: s.tConf, p0: irl.top, p1: irl.bot, tone: toneOf(irl.dir), label: s.atIrl ? 'IRL' : 'IRL draw' });
  if (s.tookErl) d.push({ k: 'line', t0: s.tookErl.t, t1: s.t2, p0: s.tookErl.price, tone: 'info', dash: true, label: 'ERL' });
  if (T.iMss !== undefined && T.mssLevel !== undefined) d.push({ k: 'line', t0: s.tConf, t1: tAt(bars, T.iMss), p0: T.mssLevel, tone, label: 'MSS' });
  if (T.fvgTop !== undefined && T.fvgBot !== undefined) d.push({ k: 'zone', t0: tAt(bars, T.iArm ?? T.iMss), t1: T.iFill !== undefined ? tAt(bars, T.iFill) : tEnd, p0: T.fvgTop, p1: T.fvgBot, tone, label: 'FVG' });
  return d;
}

/** AMD Fractal (amdFractalMount): the higher-timeframe candle, its open, segment #1 (accumulation), the manipulation
 *  extreme, the reclaim of the open and the distribution. */
function amdDraw(bars: Bars, k: AfCandle): SetupDraw[] {
  const T = k.trade!;
  const d: SetupDraw[] = [{ k: 'zone', t0: k.t, t1: k.tEnd, p0: k.h, p1: k.l, tone: 'info', label: 'PO3' }];
  d.push({ k: 'line', t0: k.t, t1: k.tEnd, p0: k.o, tone: 'key', dash: true, label: 'Open' });
  const s1 = k.segs[0];
  if (s1 && k.segs.length > 1) d.push({ k: 'zone', t0: s1.t, t1: k.segs[1].t, p0: s1.h, p1: s1.l, tone: 'key', label: 'Acc' });
  let iSw = -1;
  for (let i = k.i0; i <= T.iSig && iSw < 0; i++) if (bars[i].l === T.sweep || bars[i].h === T.sweep) iSw = i;
  if (iSw >= 0) d.push({ k: 'mark', t: bars[iSw].t, p: T.sweep, label: 'Manip', tone: 'info', below: T.sweep < k.o });
  d.push({ k: 'mark', t: bars[T.iSig].t, p: bars[T.iSig].c, label: 'Reclaim', tone: toneOf(T.dir), below: T.dir === 1 });
  if (k.iDis !== undefined && k.iDis <= k.i1) d.push({ k: 'mark', t: bars[k.iDis].t, p: bars[k.iDis].c, label: 'Dist', tone: 'info', below: bars[k.iDis].c < k.o });
  return d;
}

/** Sniper (sniperDemandMount): the wave, the demand / supply candle zone and its 50 % level. */
function sniperDraw(bars: Bars, s: SniperSetup): SetupDraw[] {
  const tone = toneOf(s.dir);
  const tEnd = tAt(bars, s.iExit);
  return [
    { k: 'line', t0: tAt(bars, s.waveStart.i), t1: tAt(bars, s.waveEnd.i), p0: s.waveStart.p, p1: s.waveEnd.p, tone: 'info', label: 'Wave' },
    { k: 'mark', t: tAt(bars, s.waveEnd.i), p: s.waveEnd.p, label: s.dir === 1 ? 'HH' : 'LL', tone: 'info', below: s.dir === -1 },
    { k: 'zone', t0: tAt(bars, s.zone.i0), t1: tEnd, p0: s.zone.hi, p1: s.zone.lo, tone, label: s.dir === 1 ? 'Demand' : 'Supply' },
    { k: 'line', t0: tAt(bars, s.zone.i0), t1: tEnd, p0: s.p50, tone: 'key', dash: true, label: '50%' },
  ];
}

/** Sweeps → IFVG (sweepsIfvgMount): the swept swing level, the sweep box and the inverse FVG (original gap range). */
function sweepsIfvgDraw(bars: Bars, s: IfvgSignal): SetupDraw[] {
  const tone = toneOf(s.dir);
  const tEnd = tAt(bars, s.iExit);
  const w = s.sweep;
  return [
    { k: 'line', t0: tAt(bars, w.levelI), t1: tAt(bars, w.i), p0: w.level, tone: 'key', dash: true, label: 'Swing' },
    { k: 'zone', t0: tAt(bars, w.i), t1: tAt(bars, w.iEnd), p0: w.level, p1: w.extreme, tone: 'info', label: 'Sweep' },
    { k: 'zone', t0: tAt(bars, s.ifvg.iOrigin), t1: s.ifvg.iEnd !== undefined ? tAt(bars, s.ifvg.iEnd) : tEnd, p0: s.ifvg.top, p1: s.ifvg.bottom, tone, label: 'IFVG' },
    { k: 'mark', t: tAt(bars, s.i), p: s.dir === 1 ? s.ifvg.top : s.ifvg.bottom, label: 'Inv', tone, below: s.dir === -1 },
  ];
}

/** Engulfing bar (engulfingBarMount): the engulfing bar and its 0.25 / 0.5 / 0.75 quadrant levels. */
function engulfDraw(bars: Bars, s: EngulfSetup): SetupDraw[] {
  const tEnd = tAt(bars, s.iExit ?? s.i + 1);
  const t0 = tAt(bars, s.i);
  return [
    { k: 'zone', t0, t1: tAt(bars, s.i + 1), p0: s.hi, p1: s.lo, tone: toneOf(s.dir), label: 'EB' },
    { k: 'line', t0, t1: tEnd, p0: s.levels[1], tone: 'key', dash: true, label: '0.25' },
    { k: 'line', t0, t1: tEnd, p0: s.levels[2], tone: 'key', dash: true, label: '0.5' },
    { k: 'line', t0, t1: tEnd, p0: s.levels[3], tone: 'key', dash: true, label: '0.75' },
  ];
}

/** ICC (iccMount): the swing points, the level of interest, the higher low / lower high that must hold, and the
 *  indication / correction / shift markers. */
function iccDraw(bars: Bars, r: IccResult, s: IccSetup): SetupDraw[] {
  const tone = toneOf(s.dir);
  const st = (i: number) => r.struct[i]?.t ?? bars[0].t;
  const tEnd = tAt(bars, s.iExit);
  const t2 = st(s.s2.i);
  const d: SetupDraw[] = [
    { k: 'mark', t: st(s.s1.i), p: s.s1.p, label: s.dir === 1 ? 'L' : 'H', tone: 'info', below: s.dir === 1 },
    { k: 'mark', t: t2, p: s.s2.p, label: s.dir === 1 ? 'H' : 'L', tone: 'info', below: s.dir === -1 },
    { k: 'line', t0: t2, t1: tEnd, p0: s.loi, tone: 'key', dash: true, label: 'LOI' },
    { k: 'line', t0: t2, t1: tEnd, p0: s.guard, tone: 'info', dash: true, label: s.dir === 1 ? 'HL' : 'LH' },
    { k: 'mark', t: tAt(bars, s.iInd), p: s.loi, label: 'I', tone, below: s.dir === -1 },
  ];
  if (s.iCorr !== undefined) d.push({ k: 'mark', t: tAt(bars, s.iCorr), p: s.corrExtreme ?? s.loi, label: 'C', tone, below: s.dir === 1 });
  if (s.iShift !== undefined) d.push({ k: 'mark', t: tAt(bars, s.iShift), p: bars[s.iShift].c, label: 'Shift', tone: 'info', below: s.dir === 1 });
  return d;
}

const BASE_STRATEGIES: ReportStrategy[] = [
  {
    id: 'poi-cisd',
    name: 'POI·CISD',
    about: () => {
      const u = loadPoiCisdUi();
      return `${tfName(u.htf)} structure → ${tfName(u.mtf)} POI, CISD entry; minimum ${u.p.minRR}R. Your POI·CISD settings.`;
    },
    defaultTf: 15 * M,
    tfProblem: (tf) => (tf < loadPoiCisdUi().mtf ? '' : `needs a timeframe below its ${tfName(loadPoiCisdUi().mtf)} POI step`),
    run: (bars, symbol, venue) => {
      const u = loadPoiCisdUi();
      const r = runPoiCisd(bars, u.htf, u.mtf, u.p);
      return toTrades(bars, symbol, venue, r.legs.filter((L) => L.trade).map((L) => ({ dir: L.dir, ...L.trade!, draw: poiCisdDraw(bars, L) })));
    },
  },
  {
    id: 'crt-irl',
    name: 'CRT·IRL (IRL / ERL)',
    about: () => `${tfName(loadCrtIrlUi().htf)} candle range theory with the lower-timeframe shift entry. Your CRT·IRL settings.`,
    defaultTf: 15 * M,
    tfProblem: (tf) => (tf < loadCrtIrlUi().htf ? '' : `needs a timeframe below its ${tfName(loadCrtIrlUi().htf)} candle`),
    run: (bars, symbol, venue) => {
      const u = loadCrtIrlUi();
      const r = runCrtIrl(bars, u.htf, u.p);
      return toTrades(
        bars,
        symbol,
        venue,
        r.setups.filter((s) => s.trade && s.grade !== '—').map((s) => ({ dir: s.dir, ...s.trade!, tp: s.tp2 ?? s.tp1, draw: crtIrlDraw(bars, s) })),
      );
    },
  },
  {
    id: 'amd-fractal',
    name: 'AMD Fractal (PO3)',
    about: () => `Power of 3 inside each candle, ${afPairLabel(loadAmdFractalUi())}. Your AMD Fractal settings.`,
    defaultTf: 15 * M,
    tfProblem: (tf) => {
      const [ltf, htf] = afPairOf(loadAmdFractalUi());
      const bad = afPairProblem(ltf, htf);
      if (bad) return `its custom pairing cannot run: ${bad}`;
      return tf <= ltf && tfDivides(tf, ltf) ? '' : `needs ${tfName(ltf)} or a timeframe that divides it`;
    },
    run: (bars, symbol, venue, tf) => {
      const u = loadAmdFractalUi();
      const [ltf, htf] = afPairOf(u);
      const r = runAmdFractal(bars, ltf, htf, u.p, tf);
      return toTrades(bars, symbol, venue, r.candles.filter((k) => k.trade).map((k) => ({ ...k.trade!, how: k.trade!.how, draw: amdDraw(bars, k) })));
    },
  },
  {
    id: 'sniper',
    name: 'Sniper 50% (demand / supply)',
    about: () => 'The 50 % sniper limit in the demand / supply candle after a wave. Your Sniper settings.',
    defaultTf: 15 * M,
    tfProblem: () => '',
    run: (bars, symbol, venue) => {
      // The pip as the chart takes it: from the symbol (FX 0.0001 / JPY 0.01, gold 0.1, silver 0.01), else the price.
      const p = saved<SniperParams>('trademax.sniper.v1', SNIPER_DEFAULTS);
      const r = runSniper(bars, { ...p, pip: p.pip > 0 ? p.pip : sniperPipFor(symbol, bars[0]?.c ?? 1) });
      return toTrades(bars, symbol, venue, r.setups.map((s) => ({ dir: s.dir, entry: s.entry, sl: s.stop, tp: s.target, r: s.r, iFill: s.iFill, iExit: s.iExit, status: s.status, draw: sniperDraw(bars, s) })));
    },
  },
  {
    id: 'sweeps-ifvg',
    name: 'Sweeps+IFVG (sweep → inverted FVG)',
    about: () => 'A liquidity sweep followed by an inverted fair value gap. Your Sweeps·IFVG settings.',
    defaultTf: 5 * M,
    tfProblem: () => '',
    run: (bars, symbol, venue, tf) => {
      // The chart's engine: the MSNR version (identical unless "MSNR require / veto" is on).
      const r = runSweepsIfvgMsnr(bars, sweepsIfvgParamsFor(loadSweepsIfvgUi(), symbol, tf));
      return toTrades(bars, symbol, venue, r.signals.map((s) => ({ dir: s.dir, entry: s.entry, sl: s.stop, tp: s.target, r: s.r, iFill: s.iFill, iExit: s.iExit, status: s.status, draw: sweepsIfvgDraw(bars, s) })));
    },
  },
  {
    id: 'engulf',
    name: 'EB Play (engulfing bar quadrants)',
    about: () => 'Limit entries in the quadrants of an engulfing bar. Your Engulfing bar settings.',
    defaultTf: 60 * M,
    tfProblem: () => '',
    run: (bars, symbol, venue) => {
      const r = runEngulf(bars, saved<EngulfParams>('trademax.engulf.v1', ENGULF_DEFAULTS));
      return toTrades(bars, symbol, venue, r.setups.map((s) => ({ dir: s.dir, entry: s.entry, sl: s.stop, tp: s.target, r: s.r, iFill: s.iFill, iExit: s.iExit, status: s.status, draw: engulfDraw(bars, s) })));
    },
  },
  {
    id: 'icc',
    name: 'ICC (indication · correction · continuation)',
    about: () => 'Indication, correction, continuation entries. Your ICC settings, with the chart’s news blackout (high-impact USD ± your minutes; the calendar holds the current week only).',
    defaultTf: 5 * M,
    tfProblem: () => '',
    needs: () => ({ news: iccNews().on }),
    run: (bars, symbol, venue, _tf, ctx) => {
      const { blackouts: _b, ...def } = ICC_DEFAULTS;
      // The chart's news blackout: high-impact USD events ± newsMin (ui/iccMount.ts).
      const N = iccNews();
      const blk = N.on ? blackoutWindows(filterEvents(ctx?.news ?? [], 'High', 'USD'), N.min, N.min).map((w) => ({ from: w.from, to: w.to })) : [];
      const p: Partial<IccParams> = { ...saved('trademax.icc.v1', def), blackouts: blk };
      const r = runIcc(bars, p);
      return toTrades(bars, symbol, venue, r.setups.map((s) => ({ dir: s.dir, entry: s.entry, sl: s.stop, tp: s.target, r: s.r, iFill: s.iEntry, iExit: s.iExit, status: s.phase, draw: iccDraw(bars, r, s) })));
    },
  },
];

/** The ICC window's news setting (top level of trademax.icc.v1; default on, ±10 min). */
function iccNews(): { on: boolean; min: number } {
  try {
    const s = JSON.parse(localStorage.getItem('trademax.icc.v1') ?? '{}') as { news?: boolean; newsMin?: number };
    return { on: s.news !== false, min: Number(s.newsMin) > 0 ? Number(s.newsMin) : 10 };
  } catch {
    return { on: true, min: 10 };
  }
}

/** Every Report strategy: the seven above (group set here) and the other Indicators-tab engines. */

const BASE_GROUP: Record<string, string> = { 'poi-cisd': 'Liquidity & SMC', 'crt-irl': 'Liquidity & SMC', 'amd-fractal': 'Sessions', sniper: 'Liquidity & SMC', 'sweeps-ifvg': 'Liquidity & SMC', engulf: 'Patterns', icc: 'Trend & momentum' };
export const REPORT_STRATEGIES: ReportStrategy[] = [...BASE_STRATEGIES.map((x) => ({ ...x, group: BASE_GROUP[x.id] })), ...MORE_STRATEGIES, ...CDXMSNR_STRATEGIES, ...APA_STRATEGIES, ...MODELS_STRATEGIES, ...EBP_STRATEGIES, ...TRADMAX_STRATEGIES, ...STAT_STRATEGIES];
