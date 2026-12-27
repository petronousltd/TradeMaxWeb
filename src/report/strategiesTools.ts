/**
 * The rest of the Indicators & Strategies tab for the Report: every tool that is not in REPORT_STRATEGIES, read from the
 * same engine and the same saved settings as its chart layer and scanner. Nothing here has rules of its own.
 *
 *  - tools that take trades: a strategy like any other (primary, or secondary);
 *  - tools that only mark things (breaks, sweeps, zones) and the plain indicators (averages, oscillators): signals for
 *    the Secondary list, where they confirm or exit the primary's trades. They have no entry and stop of their own, so
 *    they cannot be a primary;
 *  - LEFT_OUT: the few that history cannot test, each with its reason (shown in the Report).
 *
 * A trade without a stop has no R. Its R is then the move divided by the ATR (14) at the entry: "1R" = one ATR.
 *
 * Kept apart from REPORT_STRATEGIES on purpose: that list is also what auto-trade may trade and what the optimizers
 * search, and these tools have not been through that.
 */
import { DAY, HOUR as H, tfNextStart, TF_WEEK } from '../core/timeframes';
import { resample } from '../feeds/history';
import { type Bar, followTrade } from '../indicators/barTools';
import { communityTrades } from '../indicators/communityCore';
import { COMMUNITY_ALL } from '../indicators/communityScan';
import type { CrtBar } from '../indicators/crt';
import { DV_DEFAULTS, runDriftVwap } from '../indicators/driftVwap';
import { HR_DEFAULTS, runHurstRotation } from '../indicators/hurstRotation';
import '../indicators/ictPack';
import { atr, INDICATORS, type IndicatorDef, type Ohlcv } from '../indicators/library';
import { DEFAULT_PT, patternTrader } from '../indicators/patternTrader';
import { PBD_DEFAULTS, runPbdRanges } from '../indicators/pbdRanges';
import '../indicators/platformPack';
import { platformSignals, type Rule, ruleOf, ruleText, toOhlcv } from '../indicators/platformScan';
import { detectRanges, RANGE_DEFAULTS } from '../indicators/rangeDetector';
import '../indicators/reversalPack';
import { RADAR_DEFAULTS, runRadar } from '../indicators/reversalRadar';
import { REVERSAL_TRADE } from '../indicators/reversalTrade';
import { runStepNr4, SN_DEFAULTS } from '../indicators/stepNr4';
import { run151, S151_DEFAULTS, S151_RULES, type S151Params, type S151Rule } from '../indicators/strategies151';
import '../indicators/tradeSaber';
import { DEFAULT_TC, DEFAULT_TC_SIG, trendCloud, trendSignals } from '../indicators/trendCloud';
import { loadDriftVwapUi } from '../ui/driftVwapMount';
import { savedInputs } from '../ui/erlIrl/adapters/eiShared';
import { loadHurstRotationUi } from '../ui/hurstRotationMount';
import { loadPbdRangesUi } from '../ui/pbdRangesMount';
import { dayKindFor } from '../ui/sourceCandles';
import { loadStepNr4Ui } from '../ui/stepNr4Mount';
import { higherOf, runTool, TOOL_SCANS, type ToolMarket, type ToolScanDef } from '../ui/toolkitScansMount';
import type { BtTrade } from './metrics';
import { REPORT_STRATEGIES, type ReportStrategy, type RunCtx } from './strategies';
import type { InputField, StrategyInputs } from './strategyInputs';

const M = 60_000;
const ok = (v: number | undefined): v is number => v !== undefined && Number.isFinite(v);
const any = () => '';

// ── Shared pieces ──

const withVolume = (bars: readonly CrtBar[]): Bar[] => bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: (b as Bar).v ?? 0 }));
/** The feed gives no real volume: the same number (or none) on every candle. */
const noVolume = (b: readonly Bar[]): boolean => b.every((x) => x.v === b[0].v);
const atr14 = (b: readonly Bar[]): number[] => atr(toOhlcv(b), 14);
const read = <T extends object>(key: string, def: T): T => {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? '{}') as Partial<T> | null;
    return { ...def, ...(v && typeof v === 'object' ? v : {}) };
  } catch {
    return { ...def };
  }
};

interface Found {
  dir: 1 | -1;
  /** Fill and exit candle; without an exit the trade is still open. */
  i: number;
  exitI?: number;
  entry: number;
  stop?: number;
  target?: number;
  /** Result in R; worked out from `exit` when missing. */
  r?: number;
  exit?: number;
  how: string;
  /** Filled at the candle's open: the ATR of the candle before counts. */
  atOpen?: boolean;
}
/** Trades of an engine → the Report's. No stop: one ATR at the entry is 1R. */
function toBt(b: readonly Bar[], symbol: string, venue: string, list: readonly Found[]): BtTrade[] {
  const a = list.some((t) => !ok(t.stop)) ? atr14(b) : [];
  const last = b[b.length - 1];
  return list
    .flatMap((t): BtTrade[] => {
      const unit = a[t.atOpen ? t.i - 1 : t.i];
      const sl = ok(t.stop) ? t.stop : t.entry - t.dir * unit;
      const risk = (t.entry - sl) * t.dir;
      if (!(risk > 0) || !b[t.i]) return [];
      const base = { symbol, venue, ...(ok(t.stop) ? {} : { noStop: true as const }), dir: t.dir, entry: t.entry, sl, tp: ok(t.target) ? t.target : undefined, tFill: b[t.i].t };
      if (t.exitI === undefined) return [{ ...base, r: ((last.c - t.entry) * t.dir) / risk, how: 'open', tExit: last.t, open: true }];
      const r = ok(t.r) ? t.r : (((t.exit ?? NaN) - t.entry) * t.dir) / risk;
      return Number.isFinite(r) ? [{ ...base, r, how: t.how, tExit: b[t.exitI].t }] : [];
    })
    .sort((x, y) => x.tFill - y.tFill);
}
/** Signals for the Secondary list: known at the candle's close. */
function toSignals(b: readonly Bar[], symbol: string, venue: string, tf: number, list: ReadonlyArray<{ i: number; dir: 1 | -1; text: string }>): BtTrade[] {
  const a = atr14(b);
  return list
    .filter((s) => b[s.i])
    .map((s): BtTrade => {
      const x = b[s.i], unit = a[s.i] > 0 ? a[s.i] : Math.max(x.h - x.l, Math.abs(x.c) * 1e-4);
      return { symbol, venue, dir: s.dir, entry: x.c, sl: x.c - s.dir * unit, r: 0, how: `signal · ${s.text}`, tFill: x.t + tf, tExit: x.t + tf };
    })
    .sort((x, y) => x.tFill - y.tFill);
}

// ── The chart tools (src/ui/toolkitScansMount.ts) ──

const MOMENTUM = 'Trend & momentum', SESSIONS = 'Sessions', SMC = 'Liquidity & SMC', FLOW = 'Volume & flow', CHECKS = 'Yardsticks';
const GROUP_OF: Record<string, string> = Object.fromEntries(
  (
    [
      [SESSIONS, 'quant-orb adx-orb intraday-orb vwap-orb ema-orb orb-2r ote-stddev overnight-long night-long ib-quarter recoil'],
      [SMC, 'amd-model unicorn-model liquidity-zones ob-retest smart-money-trap ifvg-score crt-blueprint ifvg-ultimate smc-sniper ote-sweep structure-edge'],
      [FLOW, 'of-sniper-hvn ats-sniper flow-proxy auction-model auction-poc absorption-zones profile-map wyckoff-accumulation volume-drift vwap-deviation'],
      [CHECKS, 'coin-flip always-long'],
    ] as const
  ).flatMap(([g, ids]) => ids.split(' ').map((id) => [id, g])),
);
/** The 1-minute candles inside each bar, for the tools that look there. */
const insideTf = (d: ToolScanDef, tf: number): number => {
  const q = d.needs?.().inside;
  return q && tf > M ? Math.max(M, q.slice) : 0;
};
const fits = (d: ToolScanDef): boolean => {
  try {
    return !!d.fit && localStorage.getItem(`trademax.${d.id}-scan.points`) !== 'set';
  } catch {
    return !!d.fit;
  }
};
function marketOf(d: ToolScanDef, bars: readonly CrtBar[], symbol: string, tf: number, ctx: RunCtx | undefined): ToolMarket {
  const b = withVolume(bars), end = b[b.length - 1].t + tf, need = d.needs?.() ?? {};
  if ((need.volume?.must || need.inside) && noVolume(b)) throw new Error('this feed has no volume for it');
  const real = higherOf(ctx?.ext as Record<number, Bar[]> | undefined, end);
  // No candles from the feed: built from these, finished ones only.
  const higher = (h: number): Bar[] => {
    const got = real(h);
    return got.length ? got : resample(b.map((x) => ({ ...x })), h, tf).filter((x) => tfNextStart(x.t, h) <= end).map(({ t, o, h: hi, l, c, v }) => ({ t, o, h: hi, l, c, v }));
  };
  const cut = insideTf(d, tf), sub = cut ? (ctx?.ext?.[cut] as Bar[] | undefined) : undefined;
  if (need.inside && cut && !sub?.length && !need.inside.whole) throw new Error('needs 1-minute candles');
  return {
    bars: b,
    // Candles do not say who traded: the candle's own direction stands in for buyers and sellers.
    delta: b.map((x) => (x.c >= x.o ? x.v : -x.v)),
    day: dayKindFor(ctx?.kind ?? '', symbol),
    symbol,
    note: noVolume(b) ? 'no volume in this feed' : '',
    tf,
    higher,
    fit: fits(d),
    // Sizes taken from the market come from the first bars, never from ones a trade could not know.
    fitAt: Math.min(100, b.length - 1),
    inside: need.inside && (sub?.length ? { sub, from: sub[0].t, to: sub[sub.length - 1].t + cut, other: false } : { sub: b, from: 0, to: Infinity, other: false }),
  };
}
function toolStrategy(d: ToolScanDef): ReportStrategy {
  const need = () => d.needs?.() ?? {};
  const notes = () =>
    [
      need().volume?.must || need().inside ? 'Needs real volume, and reads this market’s own.' : need().volume ? 'Uses this market’s own volume when it has any.' : '',
      need().inside ? 'Loads the 1-minute candles of the whole period: slow on long ones.' : '',
      fits(d) ? `Point values are fitted to each market: ${d.fit}.` : '',
      ['overnight-long', 'night-long', 'weak-close'].includes(d.id) ? 'It has no stop: 1R = one ATR at the entry.' : '',
    ]
      .filter(Boolean)
      .join(' ');
  return {
    id: d.id,
    name: d.name,
    group: d.marks ? 'Filters (secondary)' : (GROUP_OF[d.id] ?? MOMENTUM),
    ...(d.marks ? { secondaryOnly: true } : {}),
    about: () => `${d.marks ? 'Secondary only: ' : ''}${d.what}. Your ${d.name} settings. ${notes()}`.trim(),
    defaultTf: d.tf,
    tfProblem: (tf) => (d.tfOk(tf) ? '' : `its rules do not fit candles of this size (${d.name} settings)`),
    needs: (tf) => {
      const cut = insideTf(d, tf);
      const htf = [...(d.htf?.() ?? []).map((h) => (h.tf === TF_WEEK ? { tf: DAY, count: h.count } : h)).filter((h) => h.tf > tf), ...(cut ? [{ tf: cut, count: 0 }] : [])];
      return { htf };
    },
    run: (bars, symbol, venue, tf, ctx) => {
      if (bars.length < 30) return [];
      const m = marketOf(d, bars, symbol, tf, ctx), b = m.bars as Bar[];
      const got = runTool(d, m);
      if (d.marks) return toSignals(b, symbol, venue, tf, (got.events ?? []).flatMap((e) => (e.up === undefined ? [] : [{ i: e.i, dir: e.up ? (1 as const) : (-1 as const), text: e.text }])));
      if (got.pct) return toBt(b, symbol, venue, got.pct.map((t) => ({ dir: 1, i: t.i, entry: t.entry, exitI: t.exitI, exit: t.exit, how: t.why ?? 'exit' })));
      const at = new Map(b.map((x, i) => [x.t, i]));
      const last = b[b.length - 1].t;
      const out = toBt(b, symbol, venue, (got.trades ?? []).filter((t) => t.filled).map((t) => ({ dir: t.dir, i: at.get(t.fillT ?? t.t)!, exitI: t.how === undefined || t.exitT === undefined ? undefined : at.get(t.exitT), entry: t.entry, stop: t.stop, target: t.target, r: t.r, how: t.how ?? '' })));
      for (const t of got.trades ?? []) if (!t.filled) out.push({ symbol, venue, dir: t.dir, entry: t.entry, sl: t.stop, tp: t.target, r: 0, how: 'waiting', tFill: last, tExit: last, open: true, pending: true });
      return out;
    },
  };
}

// ── Tools with their own window ──

interface Own {
  id: string;
  name: string;
  group: string;
  tf: number;
  about: string;
  /** Works on candles up to this size. */
  max?: number;
  volume?: boolean;
  run: (b: Bar[], tf: number, ctx: RunCtx | undefined) => Found[];
}
const TC_KEY = 'trademax.trendCloud.v1', PT_KEY = 'trademax.patternTrader.v1', RR_KEY = 'trademax.reversalRadar.v1', RD_KEY = 'trademax.rangeDetector.v1', RS_KEY = 'trademax.research.v1';
const book151 = (): { rule: S151Rule; p: S151Params } => {
  const v = read(RS_KEY, { rule: 'ma2' as S151Rule, p: {} as Partial<S151Params> });
  return { rule: S151_RULES.some((r) => r.id === v.rule) ? v.rule : 'ma2', p: { ...S151_DEFAULTS, ...v.p } };
};
const ohlc = (b: readonly Bar[]) => b.map((x) => ({ open: x.o, high: x.h, low: x.l, close: x.c, volume: x.v }));
/** A signal at a candle's close, followed to its stop or target (the stop first). */
const follow = (b: readonly Bar[], i: number, dir: 1 | -1, stop: number, target: number, until?: number): Found | undefined => {
  const entry = b[i].c;
  if (!((entry - stop) * dir > 0) || !((target - entry) * dir > 0)) return undefined;
  const x = followTrade(b, i, dir, entry, stop, target, until);
  return { dir, i, entry, stop, target, exitI: x.exitI, r: x.r, how: x.timed ? 'time' : x.win ? 'target' : 'stop' };
};
const some = <T>(v: T | undefined): v is T => v !== undefined;

const OWN: Own[] = [
  {
    id: 'step-nr4', name: 'Step NR4', group: 'Sessions', tf: H,
    about: 'Stop orders a tick beyond the tightest of several shrinking candles, profit taken in pieces, ATR trail. Your Step NR4 settings; its tick size follows the market unless you changed it.',
    run: (b, _tf, ctx) => {
      const p = loadStepNr4Ui().p;
      const tick = p.tickSize !== SN_DEFAULTS.tickSize ? p.tickSize : (ctx?.tick ?? b[0].c * 1e-5);
      return runStepNr4(b, { ...p, tickSize: tick }).trades.map((t) => ({ dir: t.dir, i: t.iEntry, exitI: t.iExit, entry: t.entry, stop: t.stop0, r: t.r, how: t.status }));
    },
  },
  {
    id: 'hurst-rotation', name: 'Hurst Rotation', group: MOMENTUM, tf: 15 * M,
    about: 'Breakouts while the Hurst exponent and the autocorrelation say price rotates. Your Hurst Rotation settings.',
    run: (b) => runHurstRotation(b, loadHurstRotationUi().p).trades.map((t) => ({ dir: t.dir, i: t.iEntry, exitI: t.iExit, entry: t.entry, stop: t.stop0, target: t.target, r: t.r, how: t.status })),
  },
  {
    id: 'pbd-ranges', name: 'P·b·D Ranges', group: SESSIONS, tf: 15 * M,
    about: 'Range edges, confirmed breakouts and false breaks of P, b and D shaped ranges. Your P·b·D Ranges settings.',
    run: (b) => runPbdRanges(b, loadPbdRangesUi().p).trades.map((t) => ({ dir: t.dir, i: t.iEntry, exitI: t.iExit, entry: t.entry, stop: t.stop0, target: t.target, r: t.r, how: t.status })),
  },
  {
    id: 'drift-vwap', name: 'Drift VWAP', group: SESSIONS, tf: 5 * M, max: 15 * M, volume: true,
    about: 'Pullback candles with the drift of the session, on the right side of the VWAP. Your Drift VWAP settings. Needs real volume.',
    run: (b) => runDriftVwap(b, loadDriftVwapUi().p).trades.flatMap((t) => (t.iEntry === undefined ? [] : [{ dir: t.dir, i: t.iEntry, exitI: t.iExit, entry: t.entry, stop: t.stop, target: t.target, r: t.r, how: t.status, atOpen: true }])),
  },
  {
    id: 'pattern-trader', name: 'Pattern Trader', group: 'Patterns', tf: 15 * M,
    about: 'Chart patterns with a candle that confirms the breakout or the retest, and a fixed target in R. Your Pattern Trader settings.',
    run: (b) => patternTrader(ohlc(b), read(PT_KEY, DEFAULT_PT)).trades.map((t) => ({ dir: t.side, i: t.i, exitI: t.outcome === 'open' ? undefined : t.exitAt, entry: t.entry, stop: t.stop, target: t.target, r: t.r, how: { win: 'target', loss: 'stop', expired: 'time', open: '' }[t.outcome] })),
  },
  {
    id: 'trend-cloud', name: 'Trend Cloud', group: MOMENTUM, tf: 15 * M,
    about: 'Trend starts and pullbacks to the cloud, stop at the trailing line, target in R. Your Trend Cloud settings.',
    run: (b) => {
      const s = read(TC_KEY, { ...DEFAULT_TC, ...DEFAULT_TC_SIG }), k = ohlc(b);
      return trendSignals(k, trendCloud(k, s), s).signals.map((x) => follow(b, x.i, x.side, x.stop, x.target, x.i + s.horizon)).filter(some);
    },
  },
  {
    id: 'reversal-radar', name: 'Reversal Radar', group: MOMENTUM, tf: 15 * M,
    about: 'The close that turns after an extreme point, stop beyond the extreme, first target. Your Reversal Radar settings.',
    run: (b) => {
      const s = read(RR_KEY, { minExtreme: RADAR_DEFAULTS.minExtreme, piv: RADAR_DEFAULTS.piv, win: RADAR_DEFAULTS.win, minGrade: 0 });
      return runRadar(b, { minExtreme: s.minExtreme, piv: s.piv, win: s.win }).reversals.filter((x) => x.grade >= s.minGrade).map((x) => follow(b, x.i, x.dir, x.stop, x.t1)).filter(some);
    },
  },
  {
    id: 'range-detector', name: 'Range Detector', group: 'Patterns', tf: 15 * M,
    about: 'Rejections at the edges of a confirmed range and its breakouts, to the first target. Your Range Detector settings.',
    run: (b) => {
      const s = read(RD_KEY, RD_DEFAULTS);
      const boxes = detectRanges(b, { minBars: s.minBars, minVotes: s.minVotes, maxWidthAtr: s.maxWidthAtr, breakAtr: s.breakAtr, edgePct: s.edgePct / 100 }).boxes;
      return boxes.flatMap((x) => x.signals).map((x) => (ok(x.stop) && ok(x.t1) ? follow(b, x.i, x.kind === 'fadeLong' || x.kind === 'breakUp' || x.kind === 'sweepLow' ? 1 : -1, x.stop, x.t1) : undefined)).filter(some);
    },
  },
  {
    id: 'reversal-entry-exit', name: 'Reversal Entry + Exit', group: SMC, tf: 5 * M,
    about: 'A limit halfway back to the retested level after a Reversal Confirm signal, then a trailing stop or a fixed target. The settings of the copy on your chart, else its defaults.',
    run: (b) => {
      const o = REVERSAL_TRADE.compute(toOhlcv(b), savedInputs(REVERSAL_TRADE)), list: Found[] = [];
      let open: Found | undefined;
      for (let i = 0; i < b.length; i++) {
        const side = ok(o.buyIn[i]) ? 1 : ok(o.sellIn[i]) ? -1 : 0;
        const close = () => {
          if (open && ok(o.resultR[i])) list.push(Object.assign(open, { exitI: i, r: o.resultR[i], how: o.resultR[i] > 0 ? 'win' : 'loss' }));
          else return;
          open = undefined;
        };
        close();
        if (side) {
          open = { dir: side, i, entry: o.entry[i], stop: o.stop[i], target: o.target[i], how: '' };
          close();
        }
      }
      return open ? [...list, open] : list;
    },
  },
  {
    id: 'book-151', name: '151 Strategies', group: MOMENTUM, tf: H,
    about: `The rule picked in the 151 Strategies window (${S151_RULES.length} rules), always in or out at the close. No stop in the book: 1R = one ATR at the entry.`,
    run: (b) => {
      const { rule, p } = book151(), d = toOhlcv(b);
      return run151(rule, { time: d.time, open: d.open, high: d.high, low: d.low, close: d.close }, p).trades.map((t) => ({ dir: t.side, i: t.entry, exitI: t.open ? undefined : t.exit, entry: t.entryPrice, exit: t.exitPrice, how: 'rule' }));
    },
  },
];
const RD_DEFAULTS = { minBars: RANGE_DEFAULTS.minBars, minVotes: RANGE_DEFAULTS.minVotes, maxWidthAtr: RANGE_DEFAULTS.maxWidthAtr, breakAtr: RANGE_DEFAULTS.breakAtr, edgePct: RANGE_DEFAULTS.edgePct * 100 };

const ownStrategy = (o: Own): ReportStrategy => ({
  id: o.id,
  name: o.name,
  group: o.group,
  about: () => o.about,
  defaultTf: o.tf,
  tfProblem: (tf) => (tf <= (o.max ?? Infinity) ? '' : `needs a timeframe of ${o.max! / M}m or below`),
  run: (bars, symbol, venue, tf, ctx) => {
    if (bars.length < 30) return [];
    const b = withVolume(bars);
    if (o.volume && noVolume(b)) throw new Error('this feed has no volume for it');
    return toBt(b, symbol, venue, o.run(b, tf, ctx));
  },
});

// ── Community pack ──

const DAILY = new Set(['cs_ibs', 'cs_weekly']);
const communityStrategy = (def: IndicatorDef): ReportStrategy => ({
  id: def.id,
  name: def.name,
  group: 'Community',
  about: () => `${def.doc.split('. ')[0]}. The settings of the copy on your chart, else its defaults. A trade without a stop counts one ATR as 1R.`,
  defaultTf: DAILY.has(def.id) ? H : 15 * M,
  tfProblem: any,
  run: (bars, symbol, venue) => {
    if (bars.length < 30) return [];
    const b = withVolume(bars);
    const list = communityTrades.get(def.compute(toOhlcv(b), savedInputs(def))._pos) ?? [];
    return toBt(b, symbol, venue, list.map((t) => ({ ...t, how: t.exit === t.stop ? 'stop' : t.exit === t.target ? 'target' : 'exit' })));
  },
});

// ── Plain indicators: signals for the Secondary list ──

/** Reads that differ from the scanner's general one. */
const RULE: Record<string, Rule> = {
  ichimoku: { kind: 'cross', a: 'conv', b: 'base' },
  adx: { kind: 'cross', a: 'plus', b: 'minus' },
  aroon: { kind: 'cross', a: 'up', b: 'down' },
  vortex: { kind: 'cross', a: 'plus', b: 'minus' },
  stoch: { kind: 'cross', a: 'k', b: 'd' },
  stochrsi: { kind: 'cross', a: 'k', b: 'd' },
  macd: { kind: 'cross', a: 'macd', b: 'signal' },
  fisher: { kind: 'cross', a: 'fish', b: 'trigger' },
  kst: { kind: 'cross', a: 'kst', b: 'signal' },
  tsi: { kind: 'cross', a: 'tsi', b: 'signal' },
  rvgi: { kind: 'cross', a: 'rvi', b: 'signal' },
  rocSignals: { kind: 'marker', a: 'buy', b: 'sell' },
  doubleRsi: { kind: 'marker', a: 'buy', b: 'sell' },
  ict_ote: { kind: 'marker', a: 'buy', b: 'sell' },
  ict_ote_br: { kind: 'marker', a: 'buy', b: 'sell' },
  reversal_confirm: { kind: 'marker', a: 'buy', b: 'sell' },
  confluence4: { kind: 'marker', a: 'bullSig', b: 'bearSig' },
  ...Object.fromEntries('ts_advsignal ts_candlemacd ts_insidebar ts_reversal ts_pullback ts_orb'.split(' ').map((id) => [id, { kind: 'marker', a: 'buy', b: 'sell' }])),
};
/** Say how much, not which way (volatility, volume), or need every trade: no signal to read. */
const NO_SIGNAL = new Set(
  ('atr stdev hv chop massindex harVol volume volosc obv ad pvt cumdelta deltahist deltapct zigzag liq_buyers_sellers liq_draw reversal_trade ' +
    'ts_volume ts_multihl ts_autoqty pp_vhf pp_bbw pp_er pp_hurst pp_chaikinvol pp_vixfix pp_natr pp_mfi_bw pp_relvol pp_williamsad').split(' '),
);
/** The packs of the Indicators list this file loads itself, so the list is the same wherever it is used. */
const LISTED = INDICATORS.filter((x) => !/^c[ps]_/.test(x.id) && !NO_SIGNAL.has(x.id) && !/^(flowcast|bayes|positions|custom)/i.test(x.id));
const signalRule = (def: IndicatorDef): Rule => RULE[def.id] ?? ruleOf(def);
const indicatorSignals = (def: IndicatorDef): ReportStrategy => ({
  id: `ind-${def.id}`,
  name: def.name,
  group: 'Indicators (secondary)',
  secondaryOnly: true,
  about: () => `Secondary only: ${/supertrend$/.test(def.id) ? 'the trend flips' : def.id === 'ts_ttm' ? 'a squeeze that breaks out' : ruleText(signalRule(def))}. The settings of the copy on your chart, else its defaults.`,
  defaultTf: 15 * M,
  tfProblem: any,
  run: (bars, symbol, venue, tf, ctx) => {
    if (bars.length < 30) return [];
    const b = withVolume(bars), d: Ohlcv = toOhlcv(b), p = savedInputs(def);
    // Left on automatic, the price step is guessed from the newest candles: the feed's own one is exact.
    if (p.tick === 0 && ctx?.tick) p.tick = ctx.tick;
    const out = def.compute(d, p), rule = signalRule(def);
    // Some flags are 1 / 0 on every candle instead of a mark on some.
    if (rule.kind === 'marker') for (const k of [rule.a, rule.b!]) out[k] = (out[k] ?? []).map((v) => v || NaN);
    // SuperTrend draws one line per side: a side that starts is the flip. The squeeze has its entries as ±1.
    const has = (k: string, i: number) => ok(out[k][i]);
    const side = (i: number): number => {
      if (def.id === 'ts_ttm') return Math.abs(out.signal[i]) === 1 ? out.signal[i] : 0;
      return i && has('up', i) && has('dn', i - 1) ? 1 : i && has('dn', i) && has('up', i - 1) ? -1 : 0;
    };
    const list = def.id === 'ts_ttm' || /supertrend$/.test(def.id) ? d.close.map((_, i) => ({ i, dir: side(i) as 1 | -1 })).filter((x) => x.dir) : platformSignals(out, d.close, rule);
    return toSignals(b, symbol, venue, tf, list.map((s) => ({ ...s, text: def.short })));
  },
});

/** Orochi marks prices without a direction, so there is nothing to confirm with. */
const NO_DIRECTION = new Set(['orochi']);

export const REPORT_TOOLS: ReportStrategy[] = [
  ...TOOL_SCANS.filter((d) => !NO_DIRECTION.has(d.id)).map(toolStrategy),
  ...OWN.map(ownStrategy),
  ...COMMUNITY_ALL.map(communityStrategy),
  ...LISTED.map(indicatorSignals),
];
/** Everything the Report can run. */
export const REPORT_ALL: ReportStrategy[] = [...REPORT_STRATEGIES, ...REPORT_TOOLS];
/** Loads every 1-minute candle of the period (`count` 0: exactly the period). */
export const readsMinutes = (s: ReportStrategy, tf: number): boolean => !!s.needs?.(tf, '', '').htf?.some((h) => h.tf === M && h.count === 0);

/** On the tab, but not testable on candles: name and reason. */
export const LEFT_OUT: ReadonlyArray<readonly [name: string, why: string]> = [
  ['OF Models, OF Fib Entry, AMT Grade, TM Creamer', 'need every trade with its buyer or seller side, which candle history does not hold'],
  ['Delta, footprint, tape, profile and order-flow suite tools', 'need every trade with its buyer or seller side'],
  ['Heatmap, resting liquidity, icebergs, stops, book pressure', 'need the order book, which no feed here keeps for past dates'],
  ['Liquidations and cascade risk', 'come from live exchange messages, without history'],
  ['Quant microstructure (VPIN, Kyle λ, entropy, burst clock …) and forecasts', 'measure single trades or give a range, not an entry'],
  ['Reopen Scalp', 'gold only, and what happens inside its first minute needs 1-second candles'],
  ['Gold intermarket', 'needs the dollar index and yields next to gold, from other feeds'],
  ['Orochi Levels', 'marks prices without saying long or short'],
  ['GUNNER24, Elliott options', 'describe the newest move only, not past trades'],
  ['IV walls, MM levels and other options levels', 'need past options chains'],
  ['Volatility and volume indicators (ATR, Bollinger Bandwidth, OBV …)', 'say how much, not which way'],
];

// ── ⚙ Inputs ──

type AnyField = { k: string; label: string; num?: readonly [number, number, number | 'any']; options?: ReadonlyArray<readonly [string | number, string]>; type?: string };
function toolInputs(d: ToolScanDef): StrategyInputs {
  if (!d.set) return { id: d.id, groups: [], note: `${d.name} has its settings in its own window; the Report uses them.` };
  const [ui, groups, engine] = d.set as unknown as [Record<string, unknown>, ReadonlyArray<readonly [string, readonly AnyField[]]>, object];
  let typed = false;
  const out = groups.flatMap(([title, list]) => {
    const fields = list.flatMap((f): InputField[] => {
      if (!(f.k in engine)) return [];
      if (f.num) return [{ k: f.k, label: f.label, type: 'num', min: f.num[0], max: f.num[1], ...(f.num[2] === 'any' ? {} : { step: f.num[2] }) }];
      if (f.options) return [{ k: f.k, label: f.label, type: 'select', opts: f.options.map(([v, l]) => [v, l]) }];
      if (f.type === 'check') return [{ k: f.k, label: f.label, type: 'bool' }];
      typed = true;
      return [];
    });
    return fields.length ? [{ title, key: `trademax.${d.id}.v1`, path: '', defaults: () => ({ ...ui }), fields }] : [];
  });
  return { id: d.id, groups: out, ...(typed ? { note: `Its hours are set in the ${d.name} window.` } : {}) };
}
const num = (k: string, label: string, min: number, max: number, step = 1): InputField => ({ k, label, type: 'num', min, max, step });
const bool = (k: string, label: string): InputField => ({ k, label, type: 'bool' });
const SIDES: InputField = { k: 'sides', label: 'Sides', type: 'select', opts: [['both', 'Longs and shorts'], ['long', 'Longs only'], ['short', 'Shorts only']] };
const own = (id: string, key: string, path: string, defaults: object, fields: InputField[]): StrategyInputs => ({ id, groups: [{ title: OWN.find((o) => o.id === id)!.name, key, path, defaults: () => ({ ...defaults }), fields }] });

export const TOOL_INPUTS: StrategyInputs[] = [
  ...TOOL_SCANS.map(toolInputs),
  own('step-nr4', 'trademax.stepNr4.v1', 'p', SN_DEFAULTS, [num('steps', 'Shrinking candles in a row', 2, 20), bool('strict', 'Each strictly smaller'), num('entryTicks', 'Ticks beyond the level', 0, 100), num('expiryBars', 'Levels expire after (bars)', 1, 1000), SIDES, bool('onePerDay', 'One trade per market per day'), num('trailAtr', 'Trailing stop (× ATR)', 0.25, 50, 0.25), num('scale1R', 'First piece at (R)', 0, 50, 0.25), num('scale1Pct', 'First piece (%)', 0, 100), num('scale2R', 'Second piece at (R)', 0, 50, 0.25), num('scale2Pct', 'Second piece (%)', 0, 100), bool('beAfterScale', 'Stop to break-even after a piece')]),
  own('hurst-rotation', 'trademax.hurstRotation.v1', 'p', HR_DEFAULTS, [num('hurstLen', 'Hurst length (bars)', 4, 500), num('hurstMin', 'Hurst above', 0, 100), num('acLag', 'Autocorrelation lag (bars)', 1, 200), num('acLen', 'Autocorrelation window (bars)', 3, 500), num('acMax', 'Autocorrelation at most', -1, 1, 0.05), num('brkLen', 'Breakout of the previous … bars', 1, 200), SIDES, num('tpAtr', 'Target (× ATR)', 0.5, 50, 0.5), num('slAtr', 'Stop (× ATR)', 0.5, 50, 0.5), bool('trail', 'Trail the stop by the best price')]),
  own('pbd-ranges', 'trademax.pbdRanges.v1', 'p', PBD_DEFAULTS, [num('minBars', 'Shortest range (bars)', 4, 500), num('maxBars', 'Longest look-back (bars)', 8, 1000), num('maxWidthAtr', 'Widest range (× ATR)', 0.5, 50, 0.5), num('touches', 'Touches of one edge', 1, 20), bool('range', 'Range trades'), bool('breakout', 'Confirmed breakouts'), bool('reclaim', 'False breaks'), SIDES, num('minRr', 'Least reward : risk (breakout, false break)', 0, 20, 0.5), num('minRrRange', 'Least reward : risk (range trade)', 0, 20, 0.5), num('stopBuf', 'Stop beyond the edge (× height)', 0, 2, 0.05), num('maxLossesDay', 'Break after … losses in a day', 1, 50)]),
  own('drift-vwap', 'trademax.driftVwap.v1', 'p', DV_DEFAULTS, [num('minMovePct', 'Min move over the lookback (%)', 0, 20, 0.01), num('lookbackMin', 'Lookback (minutes)', 15, 1440, 15), num('noTradeMin', 'No trades after the open (min)', 0, 600, 15), { k: 'unit', label: 'Stop / target in', type: 'select', opts: [['pct', '% of the entry price'], ['points', 'Points'], ['atr', '× ATR (14)']] }, num('stop', 'Stop', 0.01, 10_000, 0.01), num('tpLong', 'Target long', 0.01, 10_000, 0.01), num('tpShort', 'Target short', 0.01, 10_000, 0.01), num('maxTrades', 'Max trades a day', 1, 100), num('maxLosses', 'Max losses a day', 1, 100)]),
];
