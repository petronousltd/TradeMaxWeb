/**
 * Strategies the Report tab can backtest: each runs one TradeMax indicator engine on a market's closed candles with the
 * settings saved in that indicator's window, and returns its closed trades (R, fill / exit times). Used by
 * src/ui/reportMount.ts. Open, pending, expired and skipped trades are left out.
 */
import { tfDivides } from '../core/timeframes';
import type { CrtBar } from '../indicators/crt';
import { runAmdFractal } from '../indicators/amdFractal';
import { runCrtIrl } from '../indicators/crtIrl';
import { ENGULF_DEFAULTS, EngulfParams, runEngulf } from '../indicators/engulfingBar';
import { ICC_DEFAULTS, IccParams, runIcc } from '../indicators/icc';
import { runPoiCisd } from '../indicators/poiCisd';
import { runSniper, SNIPER_DEFAULTS, SniperParams } from '../indicators/sniperDemand';
import { runSweepsIfvg } from '../indicators/sweepsIfvg';
import { afPairLabel, afPairOf, afPairProblem, loadAmdFractalUi } from '../ui/amdFractalMount';
import { loadCrtIrlUi } from '../ui/crtIrlMount';
import { loadPoiCisdUi } from '../ui/poiCisdMount';
import { loadSweepsIfvgUi, sweepsIfvgParamsFor } from '../ui/sweepsIfvgMount';
import type { BtTrade } from './metrics';
import { MORE_STRATEGIES } from './strategiesMore';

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
  /** Why this chart timeframe cannot run the strategy ('' = it can). */
  tfProblem: (tf: number) => string;
  /** Closed trades on these bars (oldest first). */
  run: (bars: CrtBar[], symbol: string, venue: string, tf: number) => BtTrade[];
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
      out.push({ symbol, venue, dir: x.dir, entry: x.entry, sl: x.sl, tp: x.tp, r: f ? ((last.c - x.entry) * x.dir) / risk : 0, how: f ? 'open' : 'waiting', tFill: f ? f.t : last.t, tExit: last.t, open: true, pending: !f });
      continue;
    }
    if (!Number.isFinite(x.r) || x.iFill === undefined || x.iExit === undefined) continue;
    const f = bars[x.iFill];
    const e = bars[x.iExit];
    if (!f || !e || x.entry === undefined || x.sl === undefined) continue;
    out.push({ symbol, venue, dir: x.dir, entry: x.entry, sl: x.sl, tp: x.tp, r: x.r!, how: x.how ?? x.status ?? '', tFill: f.t, tExit: e.t });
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

const BASE_STRATEGIES: ReportStrategy[] = [
  {
    id: 'poi-cisd',
    name: 'POI · CISD',
    about: () => {
      const u = loadPoiCisdUi();
      return `${tfName(u.htf)} structure → ${tfName(u.mtf)} POI, CISD entry; minimum ${u.p.minRR}R. Your POI·CISD settings.`;
    },
    defaultTf: 15 * M,
    tfProblem: (tf) => (tf < loadPoiCisdUi().mtf ? '' : `needs a timeframe below its ${tfName(loadPoiCisdUi().mtf)} POI step`),
    run: (bars, symbol, venue) => {
      const u = loadPoiCisdUi();
      const r = runPoiCisd(bars, u.htf, u.mtf, u.p);
      return toTrades(bars, symbol, venue, r.legs.filter((L) => L.trade).map((L) => ({ dir: L.dir, ...L.trade! })));
    },
  },
  {
    id: 'crt-irl',
    name: 'CRT · IRL / ERL',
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
        r.setups.filter((s) => s.trade && s.grade !== '—').map((s) => ({ dir: s.dir, ...s.trade!, tp: s.tp2 ?? s.tp1 })),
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
      return toTrades(bars, symbol, venue, r.candles.filter((k) => k.trade).map((k) => ({ ...k.trade!, how: k.trade!.how })));
    },
  },
  {
    id: 'sniper',
    name: 'Sniper demand / supply',
    about: () => 'The 50 % sniper limit in the demand / supply candle after a wave. Your Sniper settings.',
    defaultTf: 15 * M,
    tfProblem: () => '',
    run: (bars, symbol, venue) => {
      const r = runSniper(bars, saved<SniperParams>('trademax.sniper.v1', SNIPER_DEFAULTS));
      return toTrades(bars, symbol, venue, r.setups.map((s) => ({ dir: s.dir, entry: s.entry, sl: s.stop, tp: s.target, r: s.r, iFill: s.iFill, iExit: s.iExit, status: s.status })));
    },
  },
  {
    id: 'sweeps-ifvg',
    name: 'Sweeps → IFVG',
    about: () => 'A liquidity sweep followed by an inverted fair value gap. Your Sweeps·IFVG settings.',
    defaultTf: 5 * M,
    tfProblem: () => '',
    run: (bars, symbol, venue, tf) => {
      const r = runSweepsIfvg(bars, sweepsIfvgParamsFor(loadSweepsIfvgUi(), symbol, tf));
      return toTrades(bars, symbol, venue, r.signals.map((s) => ({ dir: s.dir, entry: s.entry, sl: s.stop, tp: s.target, r: s.r, iFill: s.iFill, iExit: s.iExit, status: s.status })));
    },
  },
  {
    id: 'engulf',
    name: 'Engulfing bar quadrants',
    about: () => 'Limit entries in the quadrants of an engulfing bar. Your Engulfing bar settings.',
    defaultTf: 60 * M,
    tfProblem: () => '',
    run: (bars, symbol, venue) => {
      const r = runEngulf(bars, saved<EngulfParams>('trademax.engulf.v1', ENGULF_DEFAULTS));
      return toTrades(bars, symbol, venue, r.setups.map((s) => ({ dir: s.dir, entry: s.entry, sl: s.stop, tp: s.target, r: s.r, iFill: s.iFill, iExit: s.iExit, status: s.status })));
    },
  },
  {
    id: 'icc',
    name: 'ICC (indication · correction · continuation)',
    about: () => 'Indication, correction, continuation entries (news blackouts off in the report). Your ICC settings.',
    defaultTf: 5 * M,
    tfProblem: () => '',
    run: (bars, symbol, venue) => {
      const { blackouts: _b, ...def } = ICC_DEFAULTS;
      const p: Partial<IccParams> = { ...saved('trademax.icc.v1', def), blackouts: [] };
      const r = runIcc(bars, p);
      return toTrades(bars, symbol, venue, r.setups.map((s) => ({ dir: s.dir, entry: s.entry, sl: s.stop, tp: s.target, r: s.r, iFill: s.iEntry, iExit: s.iExit, status: s.phase })));
    },
  },
];

/** Every Report strategy: the seven above (group set here) and the other Indicators-tab engines. */

const BASE_GROUP: Record<string, string> = { 'poi-cisd': 'Liquidity & SMC', 'crt-irl': 'Liquidity & SMC', 'amd-fractal': 'Sessions', sniper: 'Liquidity & SMC', 'sweeps-ifvg': 'Liquidity & SMC', engulf: 'Patterns', icc: 'Trend & momentum' };
export const REPORT_STRATEGIES: ReportStrategy[] = [...BASE_STRATEGIES.map((x) => ({ ...x, group: BASE_GROUP[x.id] })), ...MORE_STRATEGIES];
