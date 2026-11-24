/**
 * More Report strategies: the other Indicators-tab engines that produce closed trades from plain candles, each run with
 * the settings saved by its indicator (same loading as src/ui/erlIrl/adapters/*). Merged into REPORT_STRATEGIES by
 * src/report/strategies.ts. Engines left out on purpose (their results could not be read accurately from candles):
 * GUNNER24 (only the latest move), CDX (records the best excursion, not the realised R), 151 Strategies (no stop → no
 * R), TM Confluence / order-flow tools (need footprint data), Liquidity Map plan (verdicts use the whole history).
 */
import { ALC_DEFAULTS, AlcParams, runAlchemist } from '../indicators/alchemist';
import { runBsTrading } from '../indicators/bsTrading';
import { DRSI_DEFAULTS, drsiParamsFromInputs, DrsiParams, runDoubleRsi } from '../indicators/doubleRsi';
import type { DrtBar, DrtTrade } from '../indicators/drt';
import { DEFAULT_PRED, PredParams, runDrtPredictor } from '../indicators/drtPredictor';
import { runHarmonics } from '../indicators/harmonicBook';
import { INDICATOR_MAP } from '../indicators/library';
import { DEFAULT_ORB, runOrb } from '../indicators/nyOrbFvg';
import { DEFAULT_PF, PfParams, runPressureFlip } from '../indicators/pressureFlip';
import { runPristine } from '../indicators/pristineOptions';
import { runSevenPatterns, SpPattern } from '../indicators/sevenPatterns';
import { DEFAULT_SP, runStructurePro, SpParams } from '../indicators/tmStructurePro';
import tmStudy from '../indicators/tmStructureStudy.json';
import { AL_DEFAULTS, AlFamily, AlParams, runAlchemy } from '../indicators/tradingAlchemy';
import { DRT_UI_DEFAULTS, drtRun, DrtSettings } from '../ui/drtMount';
import { DRT_HHLL_DEFAULTS, drtHhLlRun, DrtHhLlSettings } from '../ui/drtHhLlMount';
import { DRT_PRED_DEFAULTS, DrtPredSettings } from '../ui/drtPredictorMount';
import { savedInstanceInputs } from '../ui/erlIrl/adapters/eiShared';
import type { CrtBar } from '../indicators/crt';
import type { BtTrade } from './metrics';
import type { BiasState, ReportStrategy } from './strategies';
import { analyzeTf, resampleBars } from '../indicators/mtf';
import { runKeyLevels } from '../indicators/keyLevels';
import { loadKeyLevelsUi } from '../ui/keyLevelsMount';
import { eiAtr } from '../ui/erlIrl/types';
import { amdCycleAdapter } from '../ui/erlIrl/adapters/amdCycle';
import type { EiAdapter } from '../ui/erlIrl/types';

/**
 * Key Levels reject / retest events in one engine pass (the chart adapter re-runs it per event bar for exact stops: too
 * slow for a month of 1m). Events are causal; as a secondary only time, side and price matter (stop = 1 ATR, nominal).
 */
function keyLevelSignals(bars: readonly CrtBar[], symbol: string, venue: string, tf: number): BtTrade[] {
  try {
    const kb = bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: (b as CrtBar & { v?: number }).v ?? 0 }));
    const atr = eiAtr(kb);
    return runKeyLevels(kb, loadKeyLevelsUi().p)
      .events.filter((e) => (e.kind === 'reject' || e.kind === 'retest') && bars[e.i])
      .map((e) => {
        const b = bars[e.i];
        const a = atr[e.i] > 0 ? atr[e.i] : Math.max(b.h - b.l, Math.abs(b.c) * 1e-4);
        return { symbol, venue, dir: e.dir, entry: b.c, sl: b.c - e.dir * a, r: 0, how: `signal · ${e.kind}`, tFill: b.t + tf, tExit: b.t + tf };
      })
      .sort((x, y) => x.tFill - y.tFill);
  } catch {
    return [];
  }
}

/** A chart indicator's ERL/IRL signals (known at the close of bar i) as secondary entries: confirmations / exits only. */
function signalsOf(ad: EiAdapter, bars: readonly CrtBar[], symbol: string, venue: string, tf: number): BtTrade[] {
  try {
    const eb = bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: (b as CrtBar & { v?: number }).v ?? 0 }));
    const sig = ad.signals({ bars: eb, fp: [], symbol, barMs: tf, app: undefined as never } as Parameters<EiAdapter['signals']>[0]) as Array<{ dir: 1 | -1; i: number; entry: number; stop: number }>;
    return sig
      .filter((s) => bars[s.i] && Number.isFinite(s.entry))
      .map((s) => ({ symbol, venue, dir: s.dir, entry: s.entry, sl: s.stop, r: 0, how: 'signal', tFill: bars[s.i].t + tf, tExit: bars[s.i].t + tf }))
      .sort((a, b) => a.tFill - b.tFill);
  } catch {
    return [];
  }
}

const M = 60_000;
const H = 60 * M;
const tfName = (ms: number) => (ms >= H ? `${ms / H}h` : `${ms / M}m`);
const store = <T>(key: string): Partial<T> => {
  try {
    return JSON.parse(localStorage.getItem(key) ?? '{}') as Partial<T>;
  } catch {
    return {};
  }
};

/** One closed trade (bar indices) → BtTrade; undefined when it is not usable. */
function trade(bars: readonly CrtBar[], symbol: string, venue: string, x: { dir: 1 | -1; entry?: number; stop?: number; target?: number; iFill?: number; iExit?: number; r?: number; how?: string }): BtTrade | undefined {
  if (x.iFill === undefined || x.iExit === undefined || !Number.isFinite(x.r) || x.entry === undefined || x.stop === undefined) return undefined;
  if (!((x.entry - x.stop) * x.dir > 0)) return undefined;
  const f = bars[x.iFill];
  const e = bars[Math.min(x.iExit, bars.length - 1)];
  if (!f || !e || e.t < f.t) return undefined;
  return { symbol, venue, dir: x.dir, entry: x.entry, sl: x.stop, tp: x.target !== undefined && Number.isFinite(x.target) ? x.target : undefined, r: x.r!, how: x.how ?? '', tFill: f.t, tExit: e.t };
}
const collect = (out: Array<BtTrade | undefined>) => out.filter((t): t is BtTrade => !!t).sort((a, b) => a.tFill - b.tFill);
const ohlc = (bars: readonly CrtBar[]) => bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c }));
const any = (): string => '';

const SP_ON: Record<SpPattern, boolean> = { pin: true, inside: true, twobar: true, failure: true, pivot: false, naked: true, cpr: true };
const TM_STUDY = tmStudy as unknown as { timeframes: Record<string, { params: SpParams }> };
const TM_TF: Record<number, string> = { 300_000: '5m', 900_000: '15m', 3_600_000: '1h', 14_400_000: '4h' };

/** Top-down bias (1D + 4H, as the Top-down MTF panel) at every 4H close, from closed candles only. */
export function topDownBias(bars: readonly CrtBar[], tf: number): BiasState {
  const H4 = 4 * H;
  const D = 24 * H;
  const ex = bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: 0 }));
  const d1 = resampleBars(ex, D);
  const h4 = resampleBars(ex, H4);
  const out: BiasState = { t: [], d: [], c: [] };
  let di = 0;
  let cur = 0;
  for (let k = 0; k < h4.length; k++) {
    const close = h4[k].t + H4; // the bias is known when this 4H candle closes
    while (di < d1.length && d1[di].t + D <= close) di++;
    const rd = analyzeTf('1D', d1.slice(Math.max(0, di - 300), di));
    const r4 = analyzeTf('4H', h4.slice(Math.max(0, k - 300), k + 1));
    let d = 0;
    if (rd && r4) {
      const s = rd.score + r4.score;
      d = s >= 3 && rd.score > 0 && r4.score > 0 ? 1 : s <= -3 && rd.score < 0 && r4.score < 0 ? -1 : 0;
    }
    if (d !== cur || !out.t.length) {
      // The chart bar that closes with this 4H candle: the state applies from its close, at its close price.
      const j = bars.findIndex((b) => b.t + tf >= close);
      if (j < 0) break;
      out.t.push(bars[j].t + tf);
      out.d.push(d);
      out.c.push(bars[j].c);
      cur = d;
    }
  }
  return out;
}

export const MORE_STRATEGIES: ReportStrategy[] = [
  {
    id: 'key-levels',
    name: 'Key Levels (reject / retest)',
    group: 'Filters (secondary)',
    about: () => 'Secondary only: a reject or retest of a key level in the trade’s direction confirms it; one the other way exits it. Your Key Levels settings.',
    defaultTf: 15 * M,
    secondaryOnly: true,
    tfProblem: any,
    run: keyLevelSignals,
  },
  {
    id: 'amd-cycle',
    name: 'AMD Cycle',
    group: 'Filters (secondary)',
    about: () => 'Secondary only: the AMD price-cycle signals (accumulation → manipulation → distribution) confirm or exit the primary. Your AMD Cycle settings.',
    defaultTf: 15 * M,
    secondaryOnly: true,
    tfProblem: any,
    run: (bars, symbol, venue, tf) => signalsOf(amdCycleAdapter, bars, symbol, venue, tf),
  },
  {
    id: 'mtf-topdown',
    name: 'Top-down MTF (1D → 4H bias)',
    group: 'Filters (secondary)',
    about: () => 'Secondary only: the Top-down MTF bias from the 1D + 4H swing structure (bullish / bearish / neutral). Confluence = trade with the bias; exit = leave when it flips against the trade.',
    defaultTf: 15 * M,
    warmDays: 60,
    tfProblem: (tf) => (tf < 4 * H ? '' : 'needs a timeframe below 4H'),
    run: () => [],
    state: (bars, tf) => topDownBias(bars, tf),
  },
  {
    id: 'alchemist',
    name: 'Alchemist SMC',
    group: 'Liquidity & SMC',
    about: () => 'POI touch → liquidity sweep → shift entries with its stop and target. Your Alchemist settings.',
    defaultTf: 15 * M,
    tfProblem: (tf) => {
      const htf = ({ ...ALC_DEFAULTS, ...(store<{ q: AlcParams }>('trademax.alchemy.v1').q ?? {}) } as AlcParams).htfMs;
      return tf < htf ? '' : `needs a timeframe below its ${tfName(htf)} structure`;
    },
    run: (bars, symbol, venue) => {
      const q: AlcParams = { ...ALC_DEFAULTS, ...(store<{ q: AlcParams }>('trademax.alchemy.v1').q ?? {}) };
      return collect(
        runAlchemist(ohlc(bars), q)
          .setups.filter((s) => s.outcome === 'win' || s.outcome === 'loss' || s.outcome === 'timeout')
          .map((s) => trade(bars, symbol, venue, { dir: s.dir, entry: s.entry, stop: s.stop, target: s.target, iFill: s.iFill, iExit: s.iExit, r: s.r, how: s.outcome })),
      );
    },
  },
  {
    id: 'alchemy',
    name: 'Alchemy strategies',
    group: 'Trend & momentum',
    about: () => `Trading Alchemy family "${String(store<{ fam: AlFamily }>('trademax.alchemy.v1').fam ?? 'trendCatcher')}" with its scale-outs. Your Alchemy settings.`,
    defaultTf: 15 * M,
    tfProblem: any,
    run: (bars, symbol, venue) => {
      const st = store<{ fam: AlFamily; p: AlParams }>('trademax.alchemy.v1');
      const fam = (st.fam ?? 'trendCatcher') as AlFamily;
      const cols = { time: bars.map((b) => b.t), open: bars.map((b) => b.o), high: bars.map((b) => b.h), low: bars.map((b) => b.l), close: bars.map((b) => b.c) };
      return collect(
        runAlchemy(fam, cols, { ...AL_DEFAULTS, ...(st.p ?? {}) })
          .trades.filter((t) => !t.open)
          .map((t) => trade(bars, symbol, venue, { dir: t.dir, entry: t.entry, stop: t.stop0, iFill: t.i, iExit: t.exitI, r: t.r, how: t.tag })),
      );
    },
  },
  {
    id: 'seven-patterns',
    name: '7 Patterns (Floyd)',
    group: 'Patterns',
    about: () => 'Pin bar, inside bar, two-bar, failure, naked, closing-price reversal: book entry, stop and 2R. Your 7 Patterns switches.',
    defaultTf: 60 * M,
    tfProblem: any,
    run: (bars, symbol, venue) => {
      const S = store<{ sp: Partial<Record<SpPattern, boolean>>; spTrend: boolean; spMinConf: number }>('trademax.bookPatterns.v1');
      const minConf = S.spMinConf ?? 1;
      return collect(
        runSevenPatterns(ohlc(bars), { enabled: { ...SP_ON, ...(S.sp ?? {}) }, trendFilter: S.spTrend ?? false })
          .signals.filter((s) => !s.cancelled && s.outcome && s.confluence >= minConf)
          .map((s) => trade(bars, symbol, venue, { dir: s.dir, entry: s.entry, stop: s.stop, target: s.t2, iFill: s.fillI, iExit: s.outcome!.exitI, r: s.outcome!.r, how: s.outcome!.how })),
      );
    },
  },
  {
    id: 'harmonics',
    name: 'Harmonics',
    group: 'Patterns',
    about: () => 'Gartley, bat, butterfly, crab… entered at D in the reversal zone, book stop and targets. Your Harmonics swing size.',
    defaultTf: 60 * M,
    tfProblem: any,
    run: (bars, symbol, venue) => {
      const swingK = store<{ hbSwing: number }>('trademax.bookPatterns.v1').hbSwing ?? 2;
      return collect(
        runHarmonics(ohlc(bars), { swingK })
          .signals.filter((s) => s.state === 'done' && !s.invalidated && s.outcome)
          .map((s) => trade(bars, symbol, venue, { dir: s.dir, entry: s.entry, stop: s.stop, target: s.t2, iFill: s.entryI, iExit: s.outcome!.exitI, r: s.outcome!.r, how: s.outcome!.how })),
      );
    },
  },
  {
    id: 'bs-trading',
    name: 'BS Trading (supply & demand)',
    group: 'Liquidity & SMC',
    about: () => 'Supply / demand zone entries (limit or confirmation) with scale-out targets. Your BS Trading settings.',
    defaultTf: 15 * M,
    tfProblem: any,
    run: (bars, symbol, venue) =>
      collect(
        runBsTrading(ohlc(bars))
          .trades.filter((t) => t.outcome)
          .map((t) => trade(bars, symbol, venue, { dir: t.side, entry: t.entry, stop: t.stop, target: t.t2, iFill: t.i, iExit: t.outcome!.exitI, r: t.outcome!.r, how: t.outcome!.how })),
      ),
  },
  {
    id: 'pristine',
    name: 'Pristine (Velez)',
    group: 'Patterns',
    about: () => 'Velez reversal bars after a run (COG / bottoming / topping tails), stop entry, 2 targets. Your Pristine settings.',
    defaultTf: 60 * M,
    tfProblem: any,
    run: (bars, symbol, venue) => {
      const htfMult = store<{ htfMult: number }>('trademax.optionTactics.v1').htfMult ?? 5;
      return collect(
        runPristine(ohlc(bars), { htfMult })
          .signals.filter((s) => !s.cancelled && s.outcome)
          .map((s) => trade(bars, symbol, venue, { dir: s.dir, entry: s.entry, stop: s.stop, target: s.t2, iFill: s.fillI, iExit: s.outcome!.exitI, r: s.outcome!.r, how: s.outcome!.how })),
      );
    },
  },
  {
    id: 'double-rsi',
    name: 'Double RSI',
    group: 'Trend & momentum',
    about: () => 'Slow / fast RSI pullback entries, stop beyond the pullback. Your Double RSI pane inputs.',
    defaultTf: 15 * M,
    tfProblem: any,
    run: (bars, symbol, venue) => {
      const def = INDICATOR_MAP.get('doubleRsi');
      const inp = def ? savedInstanceInputs(def)[0] : undefined;
      const p: DrsiParams = inp ? drsiParamsFromInputs(inp) : { ...DRSI_DEFAULTS };
      return collect(
        runDoubleRsi(ohlc(bars), p)
          .trades.filter((t) => t.outcome)
          .map((t) => trade(bars, symbol, venue, { dir: t.dir, entry: t.entry, stop: t.stop, target: t.tp, iFill: t.i, iExit: t.outcome!.exitI, r: t.outcome!.r, how: t.outcome!.how })),
      );
    },
  },
  ...(['reversal', 'continuation'] as const).map(
    (profile): ReportStrategy => ({
      id: profile === 'reversal' ? 'drt' : 'drt-cont',
      name: profile === 'reversal' ? 'DRT reversal' : 'DRT continuation',
      group: 'DRT',
      about: () => (profile === 'reversal' ? 'Dealing range raid → close through the 25DRT, limit entries, DRL / DRH stop.' : 'Type 1 continuation: limit at the 25 / 50 / 75DRT retrace.') + ' Your DRT settings.',
      defaultTf: 60 * M,
      tfProblem: any,
      run: (bars, symbol, venue) => {
        const S: DrtSettings = { ...DRT_UI_DEFAULTS, ...store<DrtSettings>('trademax.drt.v1'), profile };
        const res = drtRun(ohlc(bars) as DrtBar[], S);
        return collect(res.trades.filter((t: DrtTrade) => t.how !== 'open').map((t: DrtTrade) => trade(bars, symbol, venue, { dir: t.dir, entry: t.entry, stop: t.stop, target: t.target, iFill: t.i, iExit: t.exitI, r: t.r, how: t.how })));
      },
    }),
  ),
  {
    id: 'drt-hhll',
    name: 'DRT HH / LL',
    group: 'DRT',
    about: () => 'Higher-high / lower-low dealing ranges with the higher-timeframe filter. Your DRT HH/LL settings.',
    defaultTf: 15 * M,
    tfProblem: any,
    run: (bars, symbol, venue, tf) => {
      const S: DrtHhLlSettings = { ...DRT_HHLL_DEFAULTS, ...store<DrtHhLlSettings>('trademax.drtHhLl.v1') };
      return collect(drtHhLlRun(ohlc(bars) as DrtBar[], S, tf).trades.filter((t) => t.how !== 'open').map((t) => trade(bars, symbol, venue, { dir: t.dir, entry: t.entry, stop: t.stop, target: t.target, iFill: t.i, iExit: t.exitI, r: t.r, how: t.how })));
    },
  },
  {
    id: 'drt-predictor',
    name: 'DRT Predictor',
    group: 'DRT',
    about: () => 'Order-block entries toward the 50 / 25 / 75 DRT. Your DRT Predictor settings.',
    defaultTf: 15 * M,
    tfProblem: any,
    run: (bars, symbol, venue) => {
      const S: DrtPredSettings = { ...DRT_PRED_DEFAULTS, ...store<DrtPredSettings>('trademax.drtPredictor.v1') };
      const p: PredParams = { ...DEFAULT_PRED, pivot: S.pivot, target: S.target, require9am: S.require9am };
      return collect(
        runDrtPredictor(ohlc(bars) as DrtBar[], p)
          .signals.filter((s) => s.how !== 'open')
          .map((s) => trade(bars, symbol, venue, { dir: s.dir, entry: s.entry, stop: s.stop, target: s.target, iFill: s.i, iExit: s.exitI, r: s.r, how: s.how })),
      );
    },
  },
  {
    id: 'ny-orb',
    name: 'NY 9 AM ORB FVG scalp',
    group: 'Sessions',
    about: () => 'New York 9:00 opening range, the FVG outside it, entry with its stop and target. Your 9:00 scalp settings.',
    defaultTf: M,
    tfProblem: (tf) => (tf <= 5 * M ? '' : 'built for 1m–5m charts'),
    run: (bars, symbol, venue) => {
      const bounce = store<{ bounce: boolean }>('trademax.nyOrb.v1').bounce ?? true;
      return collect(
        runOrb(ohlc(bars), { ...DEFAULT_ORB, bounce })
          .map((d) => d.trade)
          .filter((t): t is NonNullable<typeof t> => !!t && t.r !== undefined)
          .map((t) => trade(bars, symbol, venue, { dir: t.dir, entry: t.entry, stop: t.stop, target: t.target, iFill: t.i, iExit: t.exitI, r: t.r, how: t.how })),
      );
    },
  },
  {
    id: 'tm-structure',
    name: 'TM Structure Pro',
    group: 'Trend & momentum',
    about: () => 'Market-structure breaks with the ribbon, three targets with the scale-out plan. The tested version for the timeframe (or your settings).',
    defaultTf: 15 * M,
    tfProblem: any,
    run: (bars, symbol, venue, tf) => {
      const S = store<{ tested: boolean; trigger: SpParams['trigger']; pivot: number; tpMode: SpParams['tpMode']; slMode: SpParams['slMode'] }>('trademax.tmStructure.v1');
      const tested = S.tested !== false && TM_TF[tf] ? TM_STUDY.timeframes?.[TM_TF[tf]] : undefined;
      const p: SpParams = tested
        ? { ...DEFAULT_SP, ...tested.params }
        : { ...DEFAULT_SP, ...(S.trigger ? { trigger: S.trigger } : {}), ...(S.pivot ? { pivot: S.pivot } : {}), ...(S.tpMode ? { tpMode: S.tpMode } : {}), ...(S.slMode ? { slMode: S.slMode } : {}) };
      return collect(
        runStructurePro(ohlc(bars), p)
          .signals.filter((s) => s.result && !s.result.open)
          .map((s) => trade(bars, symbol, venue, { dir: s.dir, entry: s.entry, stop: s.sl, target: s.tp[2], iFill: s.i, iExit: s.result!.exitI, r: s.result!.r, how: s.result!.stopped ? 'sl' : `tp${s.result!.hits}` })),
      );
    },
  },
  {
    id: 'pressure-flip',
    name: 'Pressure flip (CPFE)',
    group: 'Trend & momentum',
    about: () => 'Pressure-flip reversals at the signal close, ATR / wick stop, one R target (auto best as on the chart). Your Pressure flip settings.',
    defaultTf: 5 * M,
    tfProblem: any,
    run: (bars, symbol, venue) => {
      const S = store<{ mode: PfParams['mode']; slMode: PfParams['slMode']; rr: number; atrMult: number; autoBest: boolean; useVolume: boolean; useRsi: boolean; oneTrade: boolean; cooldown: number }>('trademax.pressureFlip.v1');
      const autoBest = S.autoBest ?? true;
      const r = runPressureFlip(
        bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: (b as CrtBar & { v?: number }).v ?? 0 })),
        {
          mode: S.mode ?? 'balanced',
          slMode: S.slMode ?? 'atr',
          rr: S.rr ?? DEFAULT_PF.rr,
          atrMult: S.atrMult ?? DEFAULT_PF.atrMult,
          optimizer: autoBest,
          autoBest,
          useVolume: S.useVolume ?? true,
          useRsi: S.useRsi ?? true,
          oneTrade: S.oneTrade ?? true,
          cooldown: S.cooldown ?? DEFAULT_PF.cooldown,
          tick: DEFAULT_PF.tick,
        },
      );
      // No R field: a win pays its planned R:R, a loss −1R.
      return collect(r.trades.filter((t) => t.result !== 'open').map((t) => trade(bars, symbol, venue, { dir: t.dir, entry: t.entry, stop: t.sl, target: t.tp, iFill: t.i, iExit: t.exitI, r: t.result === 'win' ? t.rr : -1, how: t.result })));
    },
  },
];
