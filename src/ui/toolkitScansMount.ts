/**
 * Market scanners for the chart tools added with src/ui/chartTool.ts, and for CDX Mage, OF Sniper HVN and ATS Sniper.
 * Each is the generic scanner window (src/ui/indicatorScanMount.ts) running the tool's own engine with its saved
 * settings on every market of the ticked feeds:
 *  - tools with trades: in trade › limit waiting › just closed, with the plan and each market's record;
 *  - tools that only mark things: the newest event or the current target, without LONG / SHORT, since they give no entry.
 * Volume comes from another market where a feed has none (src/ui/scanSources.ts), as on the chart. Settings in price
 * points (a 10-point stop, a range of 10 to 100 points) fit one market only: the "Point values" field replaces them
 * with sizes taken from each market, or keeps them as set. Closed bars only; nothing is traded.
 *
 * Usage (main.ts, after the tools' own mounts): mountToolkitScans({ app });
 */
import type { OrderflowApp } from '../app';
import { HOUR, TF_WEEK, tfNextStart } from '../core/timeframes';
import { atsBursts, ATS_MAX_TF, runAtsSniper } from '../indicators/atsSniper';
import { type Bar, htfCandles } from '../indicators/barTools';
import { CS_DEFAULTS, runConfluenceSuite } from '../indicators/confluenceSuite';
import { CRTB_DEFAULTS, runCrtBlueprint } from '../indicators/crtBlueprint';
import { CRT_CORE_DEFAULTS, crtCoreFits, crtCoreFrames, crtCoreName, crtCoreRecord, runCrtCore } from '../indicators/crtCore';
import type { ScanHit } from '../indicators/crtIrlScan';
import { MAGE_NAME, MAGE_SESSIONS, runCdxMage } from '../indicators/cdxMage';
import { DD_DEFAULTS, runDirectionalDots } from '../indicators/directionalDots';
import { biasPerBar, dayLevels, emaBias, lastClosed, pivotBias } from '../indicators/dolShared';
import { DS_DEFAULTS, runDolScoring } from '../indicators/dolScoring';
import { FC_DEFAULTS, FP_DEFAULTS, runForcesPanel, runForcesSignals } from '../indicators/fiveForces';
import { HA_DEFAULTS, runHeavyAbsorption } from '../indicators/heavyAbsorption';
import { IB_DEFAULTS, runIbQuarter } from '../indicators/ibQuarter';
import { IFVG_DEFAULTS, runIfvgUltimate } from '../indicators/ifvgUltimate';
import { LADDER_DEFAULTS, LADDER_OLDER_TF, LADDER_REJECT_FIT, ladderName, runInflectionLadder } from '../indicators/inflectionLadder';
import { checkCount, checkWords, FLOW_PROXY_DEFAULTS, runFlowProxy } from '../indicators/flowProxy';
import { BREAK_DEFAULTS, runSmartBreakout } from '../indicators/smartBreakout';
import { LZ_DEFAULTS, runLiquidityZones } from '../indicators/liquidityZones';
import { barsLeft, H4, nearEdge, OB_DEFAULTS, runObRetest } from '../indicators/obRetest';
import { runSqueezeGate, SGB_DEFAULTS } from '../indicators/squeezeGate';
import { CRTC_DEFAULTS, runCrtConfluence } from '../indicators/crtConfluence';
import { CRTG_DEFAULTS, runCrtGold } from '../indicators/crtGold';
import { VR_DEFAULTS, bucketLabel, runVolRegime } from '../indicators/volRegime';
import { runSmartMoneyTrap, TRAP_DEFAULTS } from '../indicators/smartMoneyTrap';
import { runWyckoff, WY_DEFAULTS } from '../indicators/wyckoffAccumulation';
import { ABS_DEFAULTS, runAbsorptionZones } from '../indicators/absorptionZones';
import { IFVS_DEFAULTS, runIfvgScore } from '../indicators/ifvgScore';
import { COMPASS_DEFAULTS, runTrendCompass } from '../indicators/trendCompass';
import { POC_DEFAULTS, runAuctionPoc } from '../indicators/auctionPoc';
import { runUnicornModel, UNI_DEFAULTS, uniHtf, uniProblem } from '../indicators/unicornModel';
import { AMD_DEFAULTS, amdHtf, amdProblem, type AmdTrade, runAmdModel } from '../indicators/amdModel';
import { MAP_DEFAULTS, mainCluster, mapState, runProfileMap } from '../indicators/profileMap';
import { AUC_DEFAULTS, aucProblem, aucState, runAuctionModel } from '../indicators/auctionModel';
import { atr } from '../indicators/library';
import { OTE_STD_DEFAULTS, oteStdProblem, oteStdState, oteZone, runOteStdDev } from '../indicators/oteStdDev';
import { ORP_DEFAULTS, orpPocTouches, orpState, runOrProfile } from '../indicators/orProfile';
import { NK_DEFAULTS, runNeuralKernel } from '../indicators/neuralKernel';
import { runOfSniperHvn } from '../indicators/ofSniperHvn';
import { OROCHI_DEFAULTS, runOrochi } from '../indicators/orochi';
import { ADX_ORB_DEFAULTS, EMA_ORB_DEFAULTS, INTRADAY_ORB_DEFAULTS, ORB_2R_DEFAULTS, type OrbBreakParams, orbBreakProblem, orbBreakState, runOrbBreak, VWAP_ORB_DEFAULTS } from '../indicators/orbBreak';
import { newestGap, OTE_DEFAULTS, runOteSweep } from '../indicators/oteSweep';
import { overnightTfOk, runOvernightLong } from '../indicators/overnightLong';
import { PP_DEFAULTS, runPrecisionPulse } from '../indicators/precisionPulse';
import { PRIME_DEFAULTS, runPrime } from '../indicators/primeIndicator';
import { PS_DEFAULTS, runProScalper } from '../indicators/proScalper';
import { QF_DEFAULTS, runQfScanner } from '../indicators/qfScanner';
import { ORB_DEFAULTS, runQuantOrb } from '../indicators/quantOrb';
import { RECOIL_DEFAULTS, runRecoil } from '../indicators/recoil';
import { scanPx } from '../indicators/scanPlanLine';
import { freshGap, runSmcSniper, SNIPER_DEFAULTS } from '../indicators/smcSniper';
import { runSmcSuite, SMC_DEFAULTS } from '../indicators/smcSuite';
import { runStructureEdge, SE_DEFAULTS } from '../indicators/structureEdge';
import { runStructureOs } from '../indicators/structureOs';
import { runSupplyDemand, SD_DEFAULTS } from '../indicators/supplyDemand';
import { closeKind, eventsHit as eventsRow, fivePanelEvents, freshBars, orochiEvents, pctHit as pctRow, scanTrades, targetKey, type ToolEvent } from '../indicators/toolkitRows';
import { runTradeAxisDol, TA_DEFAULTS, taBullish } from '../indicators/tradeAxisDol';
import { type ScanTrade, tradesScanHit } from '../indicators/tradeScan';
import type { PctTrade } from '../indicators/pctTrades';
import { runVolumeDrift, VD_DEFAULTS } from '../indicators/volumeDrift';
import { runVwapDeviation, VDEV_DEFAULTS } from '../indicators/vwapDeviation';
import { COIN_FLIP_DEFAULTS, coinFlipProblem, runCoinFlip } from '../indicators/coinFlip';
import { NIGHT_LONG_DEFAULTS, nightLongProblem, runNightLong } from '../indicators/nightLong';
import { ALWAYS_LONG_DEFAULTS, EMA_SWING_DEFAULTS, runSwingStop, type SwingStopParams } from '../indicators/swingStop';
import { runWeakClose, WEAK_CLOSE_DEFAULTS } from '../indicators/weakClose';
import { loadAtsUi } from './atsSniperMount';
import { AUC_GROUPS, AUC_UI, aucTick } from './auctionModelMount';
import { MAP_GROUPS, MAP_UI, mapWords } from './profileMapMount';
import { BREAK_GROUPS, BREAK_UI, breakTail, MISS_WORDS } from './smartBreakoutMount';
import { LZ_GROUPS, LZ_UI, lzTail, lzWaitText, nearest } from './liquidityZonesMount';
import { HOW_WORDS, OB_GROUPS, OB_UI } from './obRetestMount';
import { openLevel, TRAP_GROUPS, TRAP_MISS, TRAP_UI, trapTail } from './smartMoneyTrapMount';
import { SGB_GROUPS, SGB_UI } from './squeezeGateMount';
import { CRTC_GROUPS, CRTC_UI } from './crtConfluenceMount';
import { CRTG_GROUPS, CRTG_UI } from './crtGoldMount';
import { VR_GROUPS, VR_UI, vixCached } from './volRegimeMount';
import { WY_GROUPS, WY_UI, wyStatus, wyTail } from './wyckoffMount';
import { ABS_GROUPS, ABS_UI, absTail, absZoneText, HOW_CLOSED, nearestZone } from './absorptionZonesMount';
import { IFVS_GROUPS, IFVS_UI, ifvgHigher, ifvgMiss, ifvgTag } from './ifvgScoreMount';
import { COMPASS_GROUPS, COMPASS_UI, compassTail, rangeWord, scoreWord } from './trendCompassMount';
import { POC_GROUPS, POC_UI, pocTail, roundTheClock } from './auctionPocMount';
import { UNI_GROUPS, UNI_UI, uniStatus, uniTail, uniTf, uniWaitText } from './unicornModelMount';
import { AMD_GROUPS, AMD_UI, amdTail, cisdOf, PHASES } from './amdModelMount';
import { loadMageUi } from './cdxMageMount';
import { loadTool, pick, type ToolGroups } from './chartTool';
import { CS_GROUPS, CS_UI } from './confluenceSuiteMount';
import { CRTB_GROUPS, CRTB_UI } from './crtBlueprintMount';
import { CRT_CORE_GROUPS, CRT_CORE_UI } from './crtCoreMount';
import { DD_GROUPS, DD_UI } from './directionalDotsMount';
import { DS_GROUPS, DS_UI, TFS as DS_TFS } from './dolScoringMount';
import { FP_GROUPS, FP_UI } from './forcesPanelMount';
import { FC_GROUPS, FC_UI } from './forcesSignalsMount';
import { FLOW_PROXY_GROUPS, FLOW_PROXY_UI } from './flowProxyMount';
import { HA_GROUPS, HA_UI, shortVol } from './heavyAbsorptionMount';
import { IB_GROUPS, IB_UI } from './ibQuarterMount';
import { IFVG_GROUPS, IFVG_UI } from './ifvgUltimateMount';
import { mountIndicatorScan } from './indicatorScanMount';
import { LADDER_GROUPS, LADDER_UI } from './inflectionLadderMount';
import { NK_GROUPS, NK_UI } from './neuralKernelMount';
import { hvnNotice, loadHvnUi } from './ofSniperHvnMount';
import { ADX_ORB_GROUPS, ADX_ORB_UI, EMA_ORB_GROUPS, EMA_ORB_UI, INTRADAY_ORB_GROUPS, INTRADAY_ORB_UI, ORB_2R_GROUPS, ORB_2R_UI, VWAP_ORB_GROUPS, VWAP_ORB_UI } from './orbBreakMount';
import { ORP_GROUPS, ORP_UI, orpFits } from './orProfileMount';
import { OROCHI_GROUPS, OROCHI_UI } from './orochiMount';
import { OTE_STD_GROUPS, OTE_STD_UI } from './oteStdDevMount';
import { OTE_GROUPS, OTE_UI } from './oteSweepMount';
import { NIGHT_LONG_GROUPS, NIGHT_LONG_UI, nightSells, nightWaits, OVN_SELLS, WEAK_CLOSE_GROUPS, WEAK_CLOSE_UI, weakCloseSells } from './pctTradesMount';
import { PP_GROUPS, PP_UI } from './precisionPulseMount';
import { PRIME_GROUPS, PRIME_UI } from './primeIndicatorMount';
import { PS_GROUPS, PS_UI } from './proScalperMount';
import { QF_GROUPS, QF_UI } from './qfScannerMount';
import { ORB_GROUPS, ORB_UI } from './quantOrbMount';
import { RECOIL_GROUPS, RECOIL_UI } from './recoilMount';
import { type MarketData, marketData, type MarketNeeds, NO_VOLUME } from './scanSources';
import { SMC_GROUPS, SMC_UI } from './smcSuiteMount';
import { SNIPER_GROUPS, SNIPER_UI } from './smcSniperMount';
import { SE_GROUPS, SE_UI } from './structureEdgeMount';
import { SD_GROUPS, SD_UI } from './supplyDemandMount';
import { ALWAYS_LONG_GROUPS, ALWAYS_LONG_TAIL, ALWAYS_LONG_UI, COIN_FLIP_GROUPS, COIN_FLIP_TAIL, COIN_FLIP_UI, EMA_SWING_GROUPS, EMA_SWING_TAIL, EMA_SWING_UI } from './swingStopMount';
import { NAMES as TA_NAMES, TA_GROUPS, TA_UI, TFS as TA_TFS } from './tradeAxisDolMount';
import { VD_GROUPS, VD_UI } from './volumeDriftMount';
import { VDEV_GROUPS, VDEV_UI } from './vwapDeviationMount';

const M = 60_000, DAY = 86_400_000;

export interface ToolMarket extends MarketData {
  tf: number;
  symbol?: string;
  /** Closed higher-timeframe candles; [] when the feed has none. */
  higher: (tf: number) => Bar[];
  /** Replace settings in price points by sizes taken from this market. */
  fit: boolean;
  /** The bar the sizes are taken from; the newest one when missing. A backtest gives an early one, so no size comes from its future. */
  fitAt?: number;
}
export interface ToolScanDef {
  /** The tool's id; the scanner's key is `<id>-scan`. */
  id: string;
  /** Name in Tools → Notifications. */
  name: string;
  what: string;
  /** Marks only: no entries, so no LONG / SHORT. */
  marks?: boolean;
  /** Its settings (`trademax.<id>.v1`), for the Report tab's Inputs. */
  set?: [ui: object, groups: ToolGroups<never>, engine: object];
  /** Ribbon button and its "on" class, for the tools with their own window. */
  btn?: [id: string, onClass: string];
  tf: number;
  bars: number;
  tfOk: (tf: number) => boolean;
  /** What "Fitted to each market" does; only for tools with settings in price points. */
  fit?: string;
  needs?: () => MarketNeeds;
  htf?: () => Array<{ tf: number; count: number }>;
  run: (m: ToolMarket) => ScanHit;
}

const read = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
/** The tool's settings as saved now. */
const tool = <S extends { enabled: boolean }>(id: string, ui: S, groups: ToolGroups<S>): S => loadTool(read(`trademax.${id}.v1`), ui, groups);
const atr14 = (b: readonly Bar[]) => atr({ open: b.map((x) => x.o), high: b.map((x) => x.h), low: b.map((x) => x.l), close: b.map((x) => x.c), volume: [], delta: [], time: [] }, 14);
const fitBar = (m: ToolMarket) => m.fitAt ?? m.bars.length - 1;
const fitAtr = (m: ToolMarket) => atr14(m.bars)[fitBar(m)] || 0;
const upTo = (max: number) => (tf: number) => tf <= max;
const intraday = (tf: number) => tf < DAY;

/** What one run of a tool found, for the Report tab (src/report/strategiesTools.ts): the row itself only shows the newest. */
export interface ToolFound {
  trades?: ScanTrade[];
  /** Long trades without a stop, results in %. */
  pct?: PctTrade[];
  events?: readonly ToolEvent[];
}
let found: ToolFound | undefined;
export function runTool(d: ToolScanDef, m: ToolMarket): ToolFound {
  const out: ToolFound = (found = {});
  try {
    d.run(m);
  } finally {
    found = undefined;
  }
  return out;
}
const eventsHit: typeof eventsRow = (b, tfMs, events, r) => {
  if (found) found.events = events;
  return eventsRow(b, tfMs, events, r);
};
const pctHit: typeof pctRow = (b, list, tfMs, words) => {
  if (found) found.pct = [...list];
  return pctRow(b, list, tfMs, words);
};

const row = (m: ToolMarket, trades: ScanTrade[]): ScanHit => {
  if (found) found.trades = trades;
  const li = m.bars.length - 1;
  const hit = tradesScanHit(trades, { lastT: m.bars[li].t, tfMs: m.tf, price: m.bars[li].c, recentBars: freshBars(m.tf) });
  if (hit.rank === 7 && hit.at !== undefined && hit.at > m.bars[Math.max(0, li - freshBars(m.tf))].t) hit.tags = ['new'];
  return hit;
};
/** A set-up that still needs a step before there is a trade: shown when nothing else is, without an alert. */
const forming = (hit: ScanHit, dir: 1 | -1 | 0, text: string): ScanHit => (hit.rank || !dir ? hit : { ...hit, dir, stage: `forming · ${text}`, rank: 2, key: '' });
/** The five opening range breakouts of src/indicators/orbBreak.ts. */
const orbRow = (m: ToolMarket, p: OrbBreakParams): ScanHit => {
  const r = runOrbBreak(m.bars, p, m.tf), s = orbBreakState(m.bars, r, p, m.tf);
  const adx = r.adx.length > 0;
  const hit = row(m, scanTrades(m.bars, r.trades, (t) => t.target, adx ? (t) => `ADX ${r.adx[t.i].toFixed(0)} at the entry` : undefined));
  if (hit.rank) return hit;
  const lines = [...(s.day ? [`range ${scanPx(s.day.lo)} to ${scanPx(s.day.hi)}`] : []), ...(Number.isFinite(s.adx) ? [`ADX ${s.adx.toFixed(0)}, needs ${p.adxMin}`] : [])];
  return forming({ ...hit, stage: s.text, lines }, s.near, s.text);
};
/** The two strategies of src/indicators/swingStop.ts. */
const swingRow = (m: ToolMarket, p: SwingStopParams, tail: string): ScanHit => {
  const r = runSwingStop(m.bars, p, m.tf), li = m.bars.length - 1;
  const hit = row(m, scanTrades(m.bars, r.trades, (t) => t.target, () => tail));
  if (hit.rank) return hit;
  const up = r.fast[li] > r.slow[li];
  return { ...hit, stage: p.fast === undefined ? 'buys at the next close' : 'waits for an EMA cross', lines: p.fast === undefined ? [] : [`EMA ${p.fast} ${up ? 'above' : 'below'} EMA ${p.slow}`] };
};
/** "4310.20 is 0.31 % above". */
const away = (p: number, c: number) => `${scanPx(p)}, ${(Math.abs(p / c - 1) * 100).toFixed(2)} % ${p > c ? 'above' : 'below'}`;
const way = (d: number) => (d === 1 ? 'bullish' : 'bearish');

export const TOOL_SCANS: ToolScanDef[] = [
  {
    id: 'cdx-mage', name: 'CDX Mage', what: 'session range breaks, rotations and three drives', marks: true, btn: ['cdxMageBtn', 'mg-on'],
    tf: 5 * M, bars: 1500, tfOk: upTo(HOUR),
    run: (m) => {
      const S = loadMageUi(read('trademax.cdxMage.v1'));
      const r = runCdxMage(m.bars, S.p, m.tf);
      const events: ToolEvent[] = r.events.flatMap((e) => {
        const name = e.id ? MAGE_NAME[e.id] : '';
        const text =
          e.kind === 'up' || e.kind === 'down' ? S.aBreak && `${name} range break ${e.kind}`
          : e.kind === 'rotation' ? S.aRotation && `${name} rotation break ${e.dir === 1 ? 'up' : 'down'}`
          : e.kind === 'extreme' ? S.aExtreme && `${name} new ${e.dir === 1 ? 'high' : 'low'} since the break`
          : S.aDrive && `three drive ${e.kind === 'sellDrive' ? 'sell' : 'buy'} side`;
        return text ? [{ i: e.i, up: e.dir === 1, text }] : [];
      });
      const on = MAGE_SESSIONS.map((id) => r.sessions[id]).filter((s) => s.on && Number.isFinite(s.hi));
      return eventsHit(m.bars, m.tf, events, { lines: on.map((s) => `${MAGE_NAME[s.id]} ${scanPx(s.lo)} to ${scanPx(s.hi)}`), record: `${on.reduce((n, s) => n + s.breaks, 0)} breaks · ${on.reduce((n, s) => n + s.rotations, 0)} rotations now` });
    },
  },
  {
    id: 'of-sniper-hvn', name: 'OF Sniper HVN', what: 'absorption and weak-breakout trades at yesterday\'s high-volume nodes', btn: ['ofSniperHvnBtn', 'sh-on'],
    tf: 5 * M, bars: 1500, tfOk: upTo(15 * M), fit: 'the stop cushion becomes a tenth of the ATR',
    needs: () => ({ volume: { src: loadHvnUi(read('trademax.ofSniperHvn.v1')).src, must: true } }),
    run: (m) => {
      const S = loadHvnUi(read('trademax.ofSniperHvn.v1'));
      const p = m.fit ? { ...S.p, cushion: fitAtr(m) / 10 } : S.p;
      const b = m.bars.map((x, i) => {
        const buy = S.flow === 'bar' ? (x.c >= x.o ? x.v : 0) : (x.v + m.delta[i]) / 2;
        return { ...x, buy, sell: x.v - buy };
      });
      const r = runOfSniperHvn(b, p, S.day === 'auto' ? m.day : S.day);
      const hit = row(m, r.trades.map((t) => ({
        t: b[t.i].t, dir: t.dir, entry: t.entry, stop: t.stop, target: t.tp2, filled: true,
        how: !t.how ? undefined : t.how === 'SL' ? 'stop' : t.how === 'TP2' ? 'target' : closeKind(t.r ?? 0),
        exitT: t.exitI === undefined ? undefined : b[t.exitI].t, r: t.r,
        note: `first target ${scanPx(t.tp1)}${t.tp1I !== undefined ? ' (hit)' : ''} · ${t.type === 'ABS' ? 'absorption' : 'weak breakout'}`,
      })));
      const why = hvnNotice(r, { p }, m.tf);
      return hit.rank || !why ? hit : { ...hit, stage: why };
    },
  },
  {
    id: 'ats-sniper', name: 'ATS Sniper', what: 'who won the battle after a big print, with VWAP targets', btn: ['atsSniperBtn', 'ats-on'],
    tf: 5 * M, bars: 800, tfOk: upTo(ATS_MAX_TF),
    needs: () => ({ inside: { src: loadAtsUi(read('trademax.atsSniper.v1')).src, slice: M, max: 4000, goldFirst: true, whole: true } }),
    run: (m) => {
      const { p } = loadAtsUi(read('trademax.atsSniper.v1'));
      const q = m.inside;
      if (!q) throw new Error(NO_VOLUME);
      const b = m.bars;
      const r = runAtsSniper(b, atsBursts(b, m.tf, q.sub, q.from, q.to, q.other), p, m.tf);
      return row(m, r.trades.filter((t) => t.how !== 'No fill').map((t) => ({
        t: b[t.i].t, dir: t.dir, entry: t.entry, stop: t.stop, target: t.tp2, filled: t.type === 'ABS' || t.fillI !== undefined, fillT: t.fillI === undefined ? undefined : b[t.fillI].t,
        how: !t.how ? undefined : t.how === 'SL' ? 'stop' : t.how === 'TP2' ? 'target' : closeKind(t.r ?? 0),
        exitT: t.exitI === undefined ? undefined : b[t.exitI].t, r: t.r,
        note: `${t.type} · first target ${scanPx(t.tp1)}${t.tp1I !== undefined ? ' (hit)' : ''}`,
      })));
    },
  },
  {
    id: 'qf-scanner', name: 'Quantum Flow Scanner', what: 'EMA cross detections with a strength score',
    set: [QF_UI, QF_GROUPS, QF_DEFAULTS],
    tf: 15 * M, bars: 1500, tfOk: () => true, fit: 'a stop in points becomes 1 × ATR, with the target at the same reward to risk',
    needs: () => ({ volume: { src: 'chart', must: false } }),
    run: (m) => {
      const S = pick(tool('qf-scanner', QF_UI, QF_GROUPS), QF_DEFAULTS);
      const p = m.fit && S.unit === 'points' ? { ...S, unit: 'atr' as const, sl: 1, tp: S.tp / S.sl } : S;
      return row(m, scanTrades(m.bars, runQfScanner(m.bars, p, m.tf).trades, (t) => t.target, (t) => `strength ${t.strength.toFixed(0)} % (a score, not a chance)`));
    },
  },
  {
    id: 'heavy-absorption', name: 'Heavy Absorption', what: 'unusually large one-sided volume inside a bar', marks: true,
    set: [HA_UI, HA_GROUPS, HA_DEFAULTS],
    tf: 5 * M, bars: 500, tfOk: upTo(HOUR),
    needs: () => {
      const S = tool('heavy-absorption', HA_UI, HA_GROUPS);
      return { inside: { src: S.src, slice: S.slice, max: S.slice < M ? 6000 : 4000, goldFirst: false, whole: false } };
    },
    run: (m) => {
      const p = pick(tool('heavy-absorption', HA_UI, HA_GROUPS), HA_DEFAULTS);
      if (!m.inside) throw new Error(NO_VOLUME);
      const list = runHeavyAbsorption(m.bars, m.tf, m.inside.sub, p, m.inside.other);
      const recent = list.filter((q) => q.i >= m.bars.length - 20);
      const sum = (d: number) => shortVol(recent.filter((q) => q.dir === d).reduce((n, q) => n + q.vol, 0));
      return eventsHit(m.bars, m.tf, list.map((q) => ({ i: q.i, up: q.dir === 1, text: `heavy ${q.dir === 1 ? 'buying' : 'selling'} near ${scanPx(q.price)}`, marks: [{ price: q.price, label: 'heavy volume' }] })), { lines: [`last 20 bars: buying ${sum(1)}, selling ${sum(-1)}`], record: `${list.length} marks` });
    },
  },
  {
    id: 'orochi', name: 'Orochi Levels', what: 'price reaching the previous day\'s POC, VAH or VAL, or a naked POC', marks: true,
    set: [OROCHI_UI, OROCHI_GROUPS, OROCHI_DEFAULTS],
    tf: 5 * M, bars: 1500, tfOk: intraday, fit: 'the profile bin becomes 0.01 % of price',
    needs: () => ({ volume: { src: tool('orochi', OROCHI_UI, OROCHI_GROUPS).src, must: false } }),
    run: (m) => {
      const S = tool('orochi', OROCHI_UI, OROCHI_GROUPS);
      const c = m.bars[m.bars.length - 1].c;
      const p = pick(S, OROCHI_DEFAULTS);
      const r = runOrochi(m.bars, m.fit ? { ...p, bin: m.bars[fitBar(m)].c / 10_000 } : p, S.day === 'auto' ? m.day : S.day);
      const prev = r.days[r.days.length - 2]?.levels;
      if (!prev) throw new Error('needs a full previous day of bars');
      const naked = r.naked.filter((q) => q.hit === undefined).map((q) => q.p).sort((x, y) => Math.abs(x - c) - Math.abs(y - c))[0];
      const vwap = r.vwap[r.vwap.length - 1];
      return eventsHit(m.bars, m.tf, orochiEvents(m.bars, r), {
        lines: [`POC ${scanPx(prev.poc)} · VAH ${scanPx(prev.vah)} · VAL ${scanPx(prev.val)}`, ...(naked === undefined ? [] : [`nearest naked POC ${away(naked, c)}`])],
        record: Number.isFinite(vwap) ? `VWAP ${scanPx(vwap)}` : '',
      });
    },
  },
  {
    id: 'crt-blueprint', name: 'CRT Blueprint', what: 'sweep of the last higher-timeframe candle and a close back inside',
    set: [CRTB_UI, CRTB_GROUPS, CRTB_DEFAULTS],
    tf: 5 * M, bars: 1500, tfOk: (tf) => tf < tool('crt-blueprint', CRTB_UI, CRTB_GROUPS).htf,
    run: (m) => row(m, scanTrades(m.bars, runCrtBlueprint(m.bars, pick(tool('crt-blueprint', CRTB_UI, CRTB_GROUPS), CRTB_DEFAULTS), m.tf).trades, (t) => t.tp2, (t) => `first target ${scanPx(t.tp1)}${t.hit1 ? ' (hit)' : ''}`)),
  },
  {
    id: 'crt-core', name: 'CRT Core', what: 'a candle that takes one side of the one before and closes back inside', marks: true,
    set: [CRT_CORE_UI, CRT_CORE_GROUPS, CRT_CORE_DEFAULTS],
    tf: 15 * M, bars: 1500, tfOk: (tf) => crtCoreFrames(tool('crt-core', CRT_CORE_UI, CRT_CORE_GROUPS)).some((size) => crtCoreFits(size, tf)),
    run: (m) => {
      const S = tool('crt-core', CRT_CORE_UI, CRT_CORE_GROUPS);
      const { setups, frames } = runCrtCore(m.bars, pick(S, CRT_CORE_DEFAULTS), m.tf);
      const c = m.bars[m.bars.length - 1].c;
      const open = frames.flatMap((f) => (f.live ? [f.live] : []));
      const last = open.reduce((x, y) => (!x || y.i >= x.i ? y : x), open[0]);
      const levels = (s: (typeof setups)[number]) => [{ price: s.edge, label: 'edge' }, { price: s.fail, label: 'fail level' }];
      const rec = crtCoreRecord(setups);
      return eventsHit(m.bars, m.tf, [
        ...(S.aNew ? setups.map((s) => ({ i: s.i, up: s.dir === 1, text: crtCoreName(s), marks: levels(s), zone: { top: s.hi, bot: s.lo, label: 'first candle' } })) : []),
        ...(S.aEnd ? setups.flatMap((s) => (s.end === undefined ? [] : [{ i: s.end, up: s.dir === 1, text: `${crtCoreName(s)} ${s.result}` }])) : []),
      ], {
        lines: open.map((s) => `${crtCoreName(s)}: edge ${s.hit ? `${scanPx(s.edge)}, hit` : away(s.edge, c)}`),
        record: rec.of ? `edge before fail ${rec.hit} of ${rec.of}` : '',
        idle: last && { stage: `${crtCoreName(last)} running`, key: `${m.bars[last.i].t}|${last.tf}`, up: last.dir === 1, marks: levels(last) },
      });
    },
  },
  {
    id: 'neural-kernel', name: 'Neural Kernel Bands', what: 'closes outside the kernel bands that flip the state',
    set: [NK_UI, NK_GROUPS, NK_DEFAULTS],
    tf: 15 * M, bars: 1500, tfOk: () => true,
    run: (m) => row(m, scanTrades(m.bars, runNeuralKernel(m.bars, pick(tool('neural-kernel', NK_UI, NK_GROUPS), NK_DEFAULTS)).trades, (t) => t.target)),
  },
  {
    id: 'prime-indicator', name: 'Prime Indicator', what: 'EMA trend pullbacks filtered by RSI, volume and body',
    set: [PRIME_UI, PRIME_GROUPS, PRIME_DEFAULTS],
    tf: 15 * M, bars: 1500, tfOk: () => true,
    needs: () => {
      const S = tool('prime-indicator', PRIME_UI, PRIME_GROUPS);
      return { volume: { src: S.src, must: S.volMin > 1 } };
    },
    run: (m) => {
      const p = pick(tool('prime-indicator', PRIME_UI, PRIME_GROUPS), PRIME_DEFAULTS);
      return row(m, scanTrades(m.bars, runPrime(m.bars, p).trades, (t) => t.tps[p.exitAt - 1]));
    },
  },
  {
    id: 'pro-scalper', name: 'Pro Scalper', what: 'supertrend flips with overbought / oversold take-profits',
    set: [PS_UI, PS_GROUPS, PS_DEFAULTS],
    tf: 15 * M, bars: 1500, tfOk: () => true,
    run: (m) => {
      const r = runProScalper(m.bars, pick(tool('pro-scalper', PS_UI, PS_GROUPS), PS_DEFAULTS));
      const zone = r.dir[r.dir.length - 1] === 1 ? r.upper : r.lower;
      return row(m, scanTrades(m.bars, r.trades, () => undefined, (t) => (t.exitI === undefined ? `no fixed target; the zone it closes in starts at ${scanPx(zone[zone.length - 1])} now` : 'closed by its own exit or the opposite signal')));
    },
  },
  {
    id: 'structure-os', name: 'Structure OS', what: 'swing breaks: BOS and CHoCH', marks: true,
    tf: 15 * M, bars: 1500, tfOk: () => true,
    run: (m) => {
      const r = runStructureOs(m.bars);
      const trend = r.trend[r.trend.length - 1];
      return eventsHit(m.bars, m.tf, r.swing.map((e) => ({ i: e.i, up: e.dir === 1, text: `${way(e.dir)} ${e.choch ? 'CHoCH' : 'BOS'} at ${scanPx(e.p)}`, marks: [{ price: e.p, label: e.choch ? 'CHoCH' : 'BOS' }] })), { lines: [`range ${scanPx(r.range.lo.p)} to ${scanPx(r.range.hi.p)}`], record: `trend ${trend ? way(trend) : 'not set'}` });
    },
  },
  {
    id: 'structure-edge', name: 'Structure Edge', what: 'CHoCH signals with a set-up score',
    set: [SE_UI, SE_GROUPS, SE_DEFAULTS],
    tf: 15 * M, bars: 1500, tfOk: () => true,
    run: (m) => row(m, scanTrades(m.bars, runStructureEdge(m.bars, pick(tool('structure-edge', SE_UI, SE_GROUPS), SE_DEFAULTS), m.tf).trades, (t) => t.target, (t) => `score ${t.score} of 10`)),
  },
  {
    id: 'volume-drift', name: 'Volume Drift', what: 'crosses of the volume-pressure trailing level',
    set: [VD_UI, VD_GROUPS, VD_DEFAULTS],
    tf: 15 * M, bars: 1500, tfOk: () => true,
    needs: () => ({ volume: { src: tool('volume-drift', VD_UI, VD_GROUPS).src, must: false } }),
    run: (m) => row(m, scanTrades(m.bars, runVolumeDrift(m.bars, pick(tool('volume-drift', VD_UI, VD_GROUPS), VD_DEFAULTS)).trades, (t) => t.target)),
  },
  {
    id: 'ifvg-ultimate', name: 'iFVG Ultimate+', what: 'sweep, fair-value gap, then the close through it',
    set: [IFVG_UI, IFVG_GROUPS, IFVG_DEFAULTS],
    tf: 5 * M, bars: 1500, tfOk: () => true,
    needs: () => ({ smt: tool('ifvg-ultimate', IFVG_UI, IFVG_GROUPS).smt }),
    run: (m) => {
      const r = runIfvgUltimate(m.bars, pick(tool('ifvg-ultimate', IFVG_UI, IFVG_GROUPS), IFVG_DEFAULTS), m.smt);
      const z = r.pending[r.pending.length - 1];
      const hit = row(m, scanTrades(m.bars, r.models, (t) => t.target, (t) => `grade ${t.grade} · break-even at ${scanPx(t.be)}`));
      return z ? forming(hit, z.gap === 1 ? -1 : 1, `waits for a close ${z.gap === 1 ? `below ${scanPx(z.bot)}` : `above ${scanPx(z.top)}`}`) : hit;
    },
  },
  {
    id: 'tradeaxis-dol', name: 'TradeAxis DOL', what: 'the draw on liquidity: current target, and targets swept', marks: true,
    set: [TA_UI, TA_GROUPS, TA_DEFAULTS],
    tf: 15 * M, bars: 1500, tfOk: () => true,
    needs: () => ({ volume: { src: tool('tradeaxis-dol', TA_UI, TA_GROUPS).src, must: false } }),
    htf: () => [{ tf: TA_TFS[tool('tradeaxis-dol', TA_UI, TA_GROUPS).mode][0], count: 1000 }],
    run: (m) => {
      const S = tool('tradeaxis-dol', TA_UI, TA_GROUPS);
      const top = TA_TFS[S.mode][0], h = m.higher(top), b = m.bars;
      const r = runTradeAxisDol(b, pick(S, TA_DEFAULTS), biasPerBar(b, h, top, emaBias(h)), dayLevels(b, m.day), m.tf);
      const c = b[b.length - 1].c, d = r.active ? r.dols[r.dols.length - 1] : undefined;
      return eventsHit(b, m.tf, [
        ...(S.aSweep ? r.dols.flatMap((q) => (q.swept === undefined ? [] : [{ i: q.swept, up: q.type === 'BSL', text: `target ${scanPx(q.p)} swept`, marks: [{ price: q.p, label: 'swept' }] }])) : []),
        ...(S.aDol ? r.dols.map((q) => ({ i: q.from, up: taBullish(q.type), text: `new target ${scanPx(q.p)}`, marks: [{ price: q.p, label: 'target' }] })) : []),
        ...(S.aInv ? r.inversions.map((i) => ({ i, text: 'a gap inverted' })) : []),
      ], {
        lines: d ? [`target ${away(d.p, c)}`, `${TA_NAMES[d.type]} · score ${d.score.toFixed(0)} (ranks levels, not a chance)`] : [],
        record: `${r.dols.filter((q) => q.swept !== undefined).length} targets swept`,
        idle: d && { stage: `target ${scanPx(d.p)}`, key: targetKey(b[d.from].t, d.p), up: d.p > c, marks: [{ price: d.p, label: 'target' }] },
      });
    },
  },
  {
    id: 'dol-scoring', name: 'DOL Scoring', what: 'the best-scored untouched swing, and targets swept', marks: true,
    set: [DS_UI, DS_GROUPS, DS_DEFAULTS],
    tf: 5 * M, bars: 1500, tfOk: () => true,
    htf: () => [{ tf: DS_TFS[tool('dol-scoring', DS_UI, DS_GROUPS).mode][0], count: 1000 }],
    run: (m) => {
      const S = tool('dol-scoring', DS_UI, DS_GROUPS);
      const top = DS_TFS[S.mode][0], h = m.higher(top), b = m.bars;
      const r = runDolScoring(b, pick(S, DS_DEFAULTS), biasPerBar(b, h, top, pivotBias(h)), dayLevels(b, m.day));
      const c = b[b.length - 1].c, d = r.active ? r.dols[r.dols.length - 1] : undefined;
      const label = (p: number) => [{ price: p, label: 'target' }];
      return eventsHit(b, m.tf, [
        ...(S.aSweep ? r.dols.flatMap((q) => (q.swept === undefined ? [] : [{ i: q.swept, up: q.level.side === 1, text: `target ${scanPx(q.level.p)} swept`, marks: label(q.level.p) }])) : []),
        ...(S.aDol ? r.dols.map((q) => ({ i: q.from, up: q.level.side === 1, text: `new target ${scanPx(q.level.p)}`, marks: label(q.level.p) })) : []),
        ...(S.aInv ? r.inversions.map((i) => ({ i, text: 'a gap inverted' })) : []),
      ], {
        lines: d ? [`target ${away(d.level.p, c)}`, `score ${d.score.toFixed(0)} of 95 (a score, not a chance)`] : [],
        record: `${r.dols.filter((q) => q.swept !== undefined).length} targets swept`,
        idle: d && { stage: `target ${scanPx(d.level.p)}`, key: targetKey(b[d.from].t, d.level.p), up: d.level.side === 1, marks: label(d.level.p) },
      });
    },
  },
  {
    id: 'quant-orb', name: 'QuantORB', what: 'closes beyond the opening range',
    set: [ORB_UI, ORB_GROUPS, ORB_DEFAULTS],
    tf: 5 * M, bars: 1500, tfOk: (tf) => {
      const S = tool('quant-orb', ORB_UI, ORB_GROUPS);
      const min = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(2));
      return tf <= (min(S.to) - min(S.from)) * M;
    },
    fit: 'the range size limits, which suit NQ, are not used',
    run: (m) => {
      const S = pick(tool('quant-orb', ORB_UI, ORB_GROUPS), ORB_DEFAULTS);
      const r = runQuantOrb(m.bars, m.fit ? { ...S, min: 0, max: Infinity } : S);
      const d = r.days[r.days.length - 1];
      const hit = row(m, scanTrades(m.bars, r.trades, (t) => t.target));
      return hit.rank || !d ? hit : { ...hit, lines: [`last range ${scanPx(d.lo)} to ${scanPx(d.hi)}${d.ok ? '' : ' (outside the size limits)'}`] };
    },
  },
  {
    id: 'adx-orb', name: 'ADX ORB', what: 'closes beyond the opening range with a strong ADX',
    set: [ADX_ORB_UI, ADX_ORB_GROUPS, ADX_ORB_DEFAULTS],
    tf: 5 * M, bars: 1500, tfOk: (tf) => !orbBreakProblem(pick(tool('adx-orb', ADX_ORB_UI, ADX_ORB_GROUPS), ADX_ORB_DEFAULTS), tf),
    run: (m) => orbRow(m, pick(tool('adx-orb', ADX_ORB_UI, ADX_ORB_GROUPS), ADX_ORB_DEFAULTS)),
  },
  {
    id: 'intraday-orb', name: 'Intraday ORB', what: 'closes beyond the opening range inside the entry hours',
    set: [INTRADAY_ORB_UI, INTRADAY_ORB_GROUPS, INTRADAY_ORB_DEFAULTS],
    tf: 5 * M, bars: 1500, tfOk: (tf) => !orbBreakProblem(pick(tool('intraday-orb', INTRADAY_ORB_UI, INTRADAY_ORB_GROUPS), INTRADAY_ORB_DEFAULTS), tf),
    run: (m) => orbRow(m, pick(tool('intraday-orb', INTRADAY_ORB_UI, INTRADAY_ORB_GROUPS), INTRADAY_ORB_DEFAULTS)),
  },
  {
    id: 'vwap-orb', name: 'VWAP ORB', what: 'closes beyond the 10-minute range on the right side of the VWAP',
    set: [VWAP_ORB_UI, VWAP_ORB_GROUPS, VWAP_ORB_DEFAULTS],
    tf: 5 * M, bars: 1500, tfOk: (tf) => !orbBreakProblem(pick(tool('vwap-orb', VWAP_ORB_UI, VWAP_ORB_GROUPS), VWAP_ORB_DEFAULTS), tf),
    needs: () => ({ volume: { src: tool('vwap-orb', VWAP_ORB_UI, VWAP_ORB_GROUPS).src, must: true } }),
    run: (m) => orbRow(m, pick(tool('vwap-orb', VWAP_ORB_UI, VWAP_ORB_GROUPS), VWAP_ORB_DEFAULTS)),
  },
  {
    id: 'ema-orb', name: 'EMA ORB', what: 'closes beyond the opening range on the right side of the 50 EMA',
    set: [EMA_ORB_UI, EMA_ORB_GROUPS, EMA_ORB_DEFAULTS],
    tf: 5 * M, bars: 1500, tfOk: (tf) => !orbBreakProblem(pick(tool('ema-orb', EMA_ORB_UI, EMA_ORB_GROUPS), EMA_ORB_DEFAULTS), tf),
    run: (m) => orbRow(m, pick(tool('ema-orb', EMA_ORB_UI, EMA_ORB_GROUPS), EMA_ORB_DEFAULTS)),
  },
  {
    id: 'orb-2r', name: 'ORB 2R', what: 'every fresh close beyond the opening range',
    set: [ORB_2R_UI, ORB_2R_GROUPS, ORB_2R_DEFAULTS],
    tf: 5 * M, bars: 1500, tfOk: (tf) => !orbBreakProblem(pick(tool('orb-2r', ORB_2R_UI, ORB_2R_GROUPS), ORB_2R_DEFAULTS), tf),
    run: (m) => orbRow(m, pick(tool('orb-2r', ORB_2R_UI, ORB_2R_GROUPS), ORB_2R_DEFAULTS)),
  },
  {
    id: 'flow-proxy', name: 'Flow Proxy Map', what: 'sweeps and shelf returns backed by estimated flow',
    set: [FLOW_PROXY_UI, FLOW_PROXY_GROUPS, FLOW_PROXY_DEFAULTS],
    tf: 5 * M, bars: 800, tfOk: upTo(15 * M),
    needs: () => ({ inside: { src: tool('flow-proxy', FLOW_PROXY_UI, FLOW_PROXY_GROUPS).src, slice: M, max: 4000, goldFirst: false, whole: true } }),
    run: (m) => {
      const p = pick(tool('flow-proxy', FLOW_PROXY_UI, FLOW_PROXY_GROUPS), FLOW_PROXY_DEFAULTS), q = m.inside;
      if (!q) throw new Error(NO_VOLUME);
      const r = runFlowProxy(m.bars, q.sub, p, m.tf, m.day, q.other), li = m.bars.length - 1, c = m.bars[li].c;
      const hit = row(m, scanTrades(m.bars, r.trades, (t) => t.target, (t) => `${checkCount(t.checks)} of 5 checks`));
      if (hit.rank) return hit;
      const shelf = [...r.shelves].sort((x, y) => Math.abs(x.p - c) - Math.abs(y.p - c))[0];
      const last = (v: number[]) => v.slice(-6).reduce((x, y) => x + y, 0), all = last(r.buy) + last(r.sell);
      const lines = [...(shelf ? [`shelf ${away(shelf.p, c)}`] : []), ...(all > 0 ? [`last 6 bars: buying ${((last(r.buy) / all) * 100).toFixed(0)} %`] : [])];
      const n = r.near && checkCount(r.near.checks) === p.need - 1 ? r.near : undefined;
      return forming({ ...hit, lines }, n?.dir ?? 0, n ? `${p.need - 1} of 5 checks: ${checkWords(n.checks)}` : '');
    },
  },
  {
    id: 'liquidity-zones', name: 'Liquidity & Zone Master', what: 'sweeps of swing highs and lows with a confirming candle, and the nearest liquidity',
    set: [LZ_UI, LZ_GROUPS, LZ_DEFAULTS],
    tf: 60 * M, bars: 1500, tfOk: () => true,
    run: (m) => {
      const b = m.bars, c = b[b.length - 1].c, r = runLiquidityZones(b, pick(tool('liquidity-zones', LZ_UI, LZ_GROUPS), LZ_DEFAULTS)), hit = row(m, scanTrades(b, r.trades, (t) => t.target, lzTail));
      if (hit.rank) return hit;
      const up = nearest(r.levels, 1, c), down = nearest(r.levels, -1, c), z = r.zones.find((q) => c >= q.lo && c <= q.hi), w = r.wait;
      const lines = [...(up ? [`buy-side ${scanPx(up.p)}`] : []), ...(down ? [`sell-side ${scanPx(down.p)}`] : [])];
      return forming({ ...hit, stage: z ? `in a ${z.side === 1 ? 'supply' : 'demand'} zone` : 'between zones', lines }, w?.dir ?? 0, w ? lzWaitText(w) : '');
    },
  },
  {
    id: 'ob-retest', name: 'Order Block Retest', what: 'order blocks behind a structure break: waiting, retested and entered',
    set: [OB_UI, OB_GROUPS, OB_DEFAULTS],
    tf: 15 * M, bars: 1500, tfOk: (tf) => tool('ob-retest', OB_UI, OB_GROUPS).trend !== 'h4' || tf <= H4,
    htf: () => (tool('ob-retest', OB_UI, OB_GROUPS).trend === 'h4' ? [{ tf: H4, count: 1000 }] : []),
    run: (m) => {
      const p = pick(tool('ob-retest', OB_UI, OB_GROUPS), OB_DEFAULTS), b = m.bars, li = b.length - 1, r = runObRetest(b, p, p.trend === 'h4' ? m.higher(H4) : []);
      const hit = row(m, r.trades.map((t) => ({
        t: b[t.i].t, dir: t.dir, entry: t.entry, stop: t.stop, stopNow: t.stopNow, target: Number.isFinite(t.target) ? t.target : undefined, filled: true,
        how: t.exitI === undefined ? undefined : t.how === 'target' ? 'target' : t.how === 'stop' ? 'stop' : closeKind(t.r ?? 0), exitT: t.exitI === undefined ? undefined : b[t.exitI].t, r: t.r,
        note: t.how ? HOW_WORDS[t.how] : p.exit === 'runner' ? `stop trails ${p.trailR}R` : undefined,
      })));
      const k = r.wait;
      if (hit.rank || !k) return hit;
      const text = k.touchI === undefined ? 'waits for the retest' : 'in the block, waits for the rejection';
      return forming({ ...hit, lines: [`block ${scanPx(k.lo)} to ${scanPx(k.hi)}, stop ${scanPx(k.inval)}`, `needs a close ${k.dir === 1 ? 'above' : 'below'} ${scanPx(nearEdge(k))}, ${barsLeft(k, li, p)} bars left`] }, k.dir, text);
    },
  },
  {
    id: 'smart-money-trap', name: 'Smart Money Trap', what: 'false breaks of the last big swing on heavy volume, and the levels that can still trap',
    set: [TRAP_UI, TRAP_GROUPS, TRAP_DEFAULTS],
    tf: 60 * M, bars: 1500, tfOk: () => true,
    needs: () => {
      const S = tool('smart-money-trap', TRAP_UI, TRAP_GROUPS);
      return { volume: { src: S.src, must: S.useVol } };
    },
    run: (m) => {
      const s = pick(tool('smart-money-trap', TRAP_UI, TRAP_GROUPS), TRAP_DEFAULTS), b = m.bars, li = b.length - 1, r = runSmartMoneyTrap(b, { ...s, final: Number(s.final) as 1 | 2 | 3 });
      const hit = row(m, scanTrades(b, r.trades, (t) => t.target, trapTail));
      if (hit.rank) return hit;
      const up = openLevel(r, 1), down = openLevel(r, -1), miss = r.missed[r.missed.length - 1];
      return { ...hit, stage: up || down ? 'waits for a trap' : 'waits for a new swing', lines: [
        ...(up ? [`swing high ${scanPx(up.p)}`] : []), ...(down ? [`swing low ${scanPx(down.p)}`] : []),
        ...(miss && li - miss.i < 5 ? [`last ${miss.dir === 1 ? 'buy' : 'sell'} trap not taken: ${TRAP_MISS[miss.why]}`] : []),
      ] };
    },
  },
  {
    id: 'smart-breakout', name: 'Smart Breakout', what: 'graded breakouts out of tight ranges, and markets in a squeeze now',
    set: [BREAK_UI, BREAK_GROUPS, BREAK_DEFAULTS],
    tf: 240 * M, bars: 1500, tfOk: (tf) => {
      const S = tool('smart-breakout', BREAK_UI, BREAK_GROUPS);
      return !S.trend || S.trendTf >= tf;
    },
    needs: () => ({ volume: { src: tool('smart-breakout', BREAK_UI, BREAK_GROUPS).src, must: true } }),
    htf: () => {
      const S = tool('smart-breakout', BREAK_UI, BREAK_GROUPS);
      return S.trend ? [{ tf: S.trendTf, count: 1000 }] : [];
    },
    run: (m) => {
      const p = pick(tool('smart-breakout', BREAK_UI, BREAK_GROUPS), BREAK_DEFAULTS), b = m.bars, li = b.length - 1, r = runSmartBreakout(b, p, m.delta, p.trend ? m.higher(p.trendTf) : []);
      if (p.exit === 'off')
        return eventsHit(b, m.tf, r.breakouts.map((k) => ({ i: k.i, up: k.dir === 1, text: `breakout, grade ${k.grade}`, marks: [{ price: b[k.i].c, label: 'breakout' }] })), {
          lines: [], record: `${r.breakouts.length} breakouts`, idle: r.zone && { stage: `squeeze ${scanPx(r.zone.lo)} to ${scanPx(r.zone.hi)}`, key: targetKey(b[r.zone.from].t, r.zone.hi), marks: [{ price: r.zone.hi, label: 'range high' }, { price: r.zone.lo, label: 'range low' }] },
        });
      const hit = row(m, r.trades.map((t) => ({
        t: b[t.i].t, dir: t.dir, entry: t.entry, stop: t.stop, stopNow: t.trail[t.trail.length - 1], filled: true, how: t.exitI === undefined ? undefined : closeKind(t.r ?? 0),
        exitT: t.exitI === undefined ? undefined : b[t.exitI].t, r: t.r, note: `${breakTail(t.brk)} · trailing stop`,
      })));
      if (hit.rank) return hit;
      const z = r.zone, miss = r.missed[r.missed.length - 1], few = p.trend && r.trend === undefined;
      // Either side can still break: no direction to show.
      return { ...hit, stage: few ? 'too few candles for the trend filter' : z ? `${r.squeeze ? `squeeze, ${r.squeeze.bars} bars` : 'range still open'}` : r.squeeze ? `squeeze forming, ${r.squeeze.bars} bars` : hit.stage, rank: z && !few ? 2 : hit.rank, key: '',
        lines: [...(z ? [`breaks above ${scanPx(z.hi)} or below ${scanPx(z.lo)}`] : []), ...(miss && li - miss.i < 10 ? [`last close outside not taken: ${MISS_WORDS[miss.why]}`] : [])] };
    },
  },
  {
    id: 'wyckoff-accumulation', name: 'Wyckoff Accumulation', what: 'the phase of a trading range, and strength after its spring',
    set: [WY_UI, WY_GROUPS, WY_DEFAULTS],
    tf: 240 * M, bars: 1500, tfOk: () => true,
    needs: () => ({ volume: { src: tool('wyckoff-accumulation', WY_UI, WY_GROUPS).src, must: false } }),
    run: (m) => {
      const p = pick(tool('wyckoff-accumulation', WY_UI, WY_GROUPS), WY_DEFAULTS), b = m.bars, r = runWyckoff(b, p), s = r.now, [phase, next] = wyStatus(s);
      const hit = row(m, scanTrades(b, r.trades, (t) => t.target, () => wyTail({ stage: p.entry === 'break' ? 7 : 5 })));
      const lines = s?.ar ? [`range ${scanPx(s.lo)} to ${scanPx(s.hi)}`, ...(s.spring ? [`spring ${scanPx(s.spring.p)}`] : [])] : [];
      return forming({ ...hit, ...(hit.rank ? {} : { stage: s ? `phase ${phase}: ${next}` : next, lines }) }, s && s.stage >= 3 ? 1 : 0, `phase ${phase}: ${next}`);
    },
  },
  {
    id: 'unicorn-model', name: 'Unicorn Model', what: 'a breaker that overlaps a fair value gap after a sweep of a higher-timeframe candle',
    set: [UNI_UI, UNI_GROUPS, UNI_DEFAULTS],
    tf: 5 * M, bars: 3000, tfOk: (tf) => !uniProblem(tf, uniHtf(tool('unicorn-model', UNI_UI, UNI_GROUPS), tf)),
    run: (m) => {
      const S = tool('unicorn-model', UNI_UI, UNI_GROUPS), b = m.bars, r = runUnicornModel(b, m.tf, pick(S, UNI_DEFAULTS), m.day === 'utc');
      const hit = row(m, r.models.flatMap((x) => {
        const o = x.order, t = r.trades.find((q) => q.model === x);
        if (!o || o.cancelI !== undefined) return [];
        return [{
          t: b[x.i].t, dir: x.dir, entry: o.entry, stop: o.stop, target: o.target, filled: !!t, fillT: t && b[t.i].t,
          how: t?.exitI === undefined ? undefined : t.win ? 'target' as const : 'stop' as const, exitT: t?.exitI === undefined ? undefined : b[t.exitI].t, r: t?.r, note: uniTail(x),
        }];
      }));
      if (hit.rank) return hit;
      const q = r.forming[r.forming.length - 1], x = r.models[r.models.length - 1], text = q ? uniWaitText(q, scanPx) : x ? `last model: ${uniStatus(x)[0].toLowerCase()}` : 'no model yet';
      return forming({ ...hit, stage: text, lines: q ? [`C${q.sweep.label} swept ${scanPx(q.sweep.p)}`, `with ${uniTf(uniHtf(S, m.tf))} candles`] : [] }, q?.dir ?? 0, text);
    },
  },
  {
    id: 'amd-model', name: 'AMD Model', what: 'the phase inside the higher-timeframe candle and the CISD after its manipulation',
    set: [AMD_UI, AMD_GROUPS, AMD_DEFAULTS],
    tf: 5 * M, bars: 3000, tfOk: (tf) => !amdProblem(tf, amdHtf(tool('amd-model', AMD_UI, AMD_GROUPS))),
    run: (m) => {
      const S = tool('amd-model', AMD_UI, AMD_GROUPS), r = runAmdModel(m.bars, m.tf, pick(S, AMD_DEFAULTS), m.day === 'utc');
      const hit = row(m, scanTrades(m.bars, r.trades, (t) => t.target, (t) => amdTail((t as AmdTrade).sig)));
      const now = r.models[r.models.length - 1];
      if (hit.rank || !now) return hit;
      const q = cisdOf(now), wait = q && q.at === undefined && (now.swept || !S.sweep) && (S.bias === 'both' || (S.bias === 'bull') === (now.dir === 1));
      const text = !now.dir ? 'accumulation' : wait ? `waits for a close ${now.dir === 1 ? 'above' : 'below'} ${scanPx(q.level)}` : `${now.dir === 1 ? 'bullish' : 'bearish'} ${PHASES[now.phase].toLowerCase()}`;
      return forming({ ...hit, stage: text, lines: [`${scanPx(now.candle.l)} to ${scanPx(now.candle.h)}, open ${scanPx(now.candle.o)}`, now.swept ? 'swept the candle before' : 'no sweep yet'] }, wait ? now.dir : 0, text);
    },
  },
  {
    id: 'profile-map', name: 'Profile Map', what: 'closes out of a value area into a volume gap (jaws), and where price stands on the rolling volume maps',
    set: [MAP_UI, MAP_GROUPS, MAP_DEFAULTS],
    tf: 30 * M, bars: 1500, tfOk: () => true,
    needs: () => ({ volume: { src: tool('profile-map', MAP_UI, MAP_GROUPS).src, must: true } }),
    run: (m) => {
      const p = pick(tool('profile-map', MAP_UI, MAP_GROUPS), MAP_DEFAULTS), b = m.bars, r = runProfileMap(b, p);
      const hit = row(m, r.trades.map((t) => ({
        t: b[t.i].t, dir: t.dir, entry: t.entry, stop: t.stop, stopNow: t.moved, target: t.target, filled: true,
        how: t.exitI === undefined ? undefined : t.exit === t.target ? 'target' : t.movedI === undefined ? 'stop' : closeKind(t.r ?? 0),
        exitT: t.exitI === undefined ? undefined : b[t.exitI].t, r: t.r, note: t.kind === 'jaws' ? 'jaws: into the volume gap' : 'range: turn at the value area edge',
      })));
      const s = mapState(r, b[b.length - 1].c, p);
      if (hit.rank || !s) return hit;
      const main = mainCluster(r.maps[0]), text = mapWords(s, scanPx), j = p.jaws ? s.jaws.find((q) => q.low === s.cluster || q.high === s.cluster) : undefined;
      const lines = [`POC ${scanPx(main.poc)}`, `value ${scanPx(main.val)} to ${scanPx(main.vah)}`, ...(s.trend ? [`maps forming ${s.trend === 1 ? 'higher' : 'lower'}`] : [])];
      return forming({ ...hit, stage: text, lines }, j ? (j.low === s.cluster ? 1 : -1) : 0, text);
    },
  },
  {
    id: 'trend-compass', name: 'Trend Compass', what: 'trend or reversal signals with a trend line, a trend score and a ranging score',
    set: [COMPASS_UI, COMPASS_GROUPS, COMPASS_DEFAULTS],
    tf: 240 * M, bars: 1500, tfOk: () => true,
    run: (m) => {
      const b = m.bars, li = b.length - 1, r = runTrendCompass(b, pick(tool('trend-compass', COMPASS_UI, COMPASS_GROUPS), COMPASS_DEFAULTS));
      const hit = row(m, r.trades.map((t) => ({
        t: b[t.i].t, dir: t.dir, entry: t.entry, stop: t.stop, target: Number.isFinite(t.target) ? t.target : undefined, filled: true,
        how: t.exitI === undefined ? undefined : t.timed ? closeKind(t.r ?? 0) : t.win ? 'target' : 'stop', exitT: t.exitI === undefined ? undefined : b[t.exitI].t, r: t.r, note: t.timed ? 'closed by the opposite signal' : compassTail(t.signal),
      })));
      if (hit.rank) return hit;
      return { ...hit, stage: `trend line ${r.trend[li] === 1 ? 'up' : r.trend[li] === -1 ? 'down' : 'not ready'}`, lines: [`score ${scoreWord(r.score[li])}`, `ranging ${rangeWord(r.ranging[li])}`] };
    },
  },
  {
    id: 'squeeze-gate', name: 'Squeeze Gate Breakout', what: 'low-volatility coils and trend pauses, and the break of the frozen box',
    set: [SGB_UI, SGB_GROUPS, SGB_DEFAULTS],
    tf: 15 * M, bars: 1500, tfOk: (tf) => {
      const S = tool('squeeze-gate', SGB_UI, SGB_GROUPS);
      return S.htfMode === 'off' || S.htfTf > tf;
    },
    htf: () => {
      const S = tool('squeeze-gate', SGB_UI, SGB_GROUPS);
      return S.htfMode === 'off' ? [] : [{ tf: S.htfTf, count: 1000 }];
    },
    run: (m) => {
      const S = tool('squeeze-gate', SGB_UI, SGB_GROUPS), p = pick(S, SGB_DEFAULTS), b = m.bars;
      const r = runSqueezeGate(b, p, 0, p.htfMode === 'off' ? [] : m.higher(S.htfTf));
      const hit = row(m, r.trades.map((t) => ({
        t: b[t.i].t, dir: t.dir, entry: t.entry, stop: t.stop, target: t.tps[0], filled: true,
        how: t.exitI === undefined ? undefined : t.win ? 'target' as const : 'stop' as const, exitT: t.exitI === undefined ? undefined : b[t.exitI].t, r: t.r, note: `${t.isTrend ? 'trend pullback' : 'squeeze break'}, score ${t.score.toFixed(0)}`,
      })));
      if (hit.rank) return hit;
      const live = r.live;
      const text = !live ? 'no gate' : live.state === 'forming' ? `coiling, ${live.bars} bars` : `armed ${live.isTrend ? '(trend)' : '(squeeze)'}`;
      return forming({ ...hit, stage: text, lines: live && live.state === 'armed' ? [`breaks above ${scanPx(live.top)} or below ${scanPx(live.bot)}`] : [] }, live?.state === 'armed' ? live.dir : 0, text);
    },
  },
  {
    id: 'crt-confluence', name: 'CRT Confluence', what: 'Candle Range Theory sweeps scored by Wyckoff phase, killzone and key-level confluence',
    set: [CRTC_UI, CRTC_GROUPS, CRTC_DEFAULTS],
    tf: 15 * M, bars: 1500, tfOk: (tf) => tool('crt-confluence', CRTC_UI, CRTC_GROUPS).refTf > tf,
    htf: () => [{ tf: tool('crt-confluence', CRTC_UI, CRTC_GROUPS).refTf, count: 800 }],
    run: (m) => {
      const S = tool('crt-confluence', CRTC_UI, CRTC_GROUPS), p = pick(S, CRTC_DEFAULTS), b = m.bars;
      const r = runCrtConfluence(b, p, m.tf, m.higher(p.refTf));
      const hit = row(m, r.setups.map((s) => ({
        t: b[s.i].t, dir: s.dir, entry: s.entry, stop: s.stop, target: s.tp3, filled: true,
        how: s.exitI === undefined ? undefined : s.win ? 'target' as const : 'stop' as const, exitT: s.exitI === undefined ? undefined : b[s.exitI].t, r: s.r,
        note: `score ${s.score.toFixed(0)} · ${s.biasOk ? 'bias' : 'no bias'}${s.inKill ? ', killzone' : ''}${s.atKey ? ', key level' : ''}`,
      })));
      if (hit.rank) return hit;
      const last = r.last;
      const bias = r.biasNow === 1 ? 'bullish' : r.biasNow === -1 ? 'bearish' : 'neutral';
      return { ...hit, stage: last ? `last ${last.dir === 1 ? 'long' : 'short'} filtered out` : `no setup now, ${bias} context`, lines: last ? [`CRH ${scanPx(last.crh)} / CRL ${scanPx(last.crl)}`, `score ${last.score.toFixed(0)} · bias ${last.biasOk ? '✓' : '✗'} · killzone ${last.inKill ? '✓' : '✗'} · key ${last.atKey ? '✓' : '✗'}`] : [`context ${bias}`] };
    },
  },
  {
    id: 'crt-gold', name: 'CRT Gold', what: 'Candle Range Theory liquidation sweeps tuned for gold: a daily-EMA trend, a volume or volatility spike and the session killzones',
    set: [CRTG_UI, CRTG_GROUPS, CRTG_DEFAULTS],
    tf: 15 * M, bars: 1500, tfOk: () => true,
    htf: () => {
      const S = tool('crt-gold', CRTG_UI, CRTG_GROUPS);
      const list = [{ tf: DAY, count: 400 }];
      if (S.refTf > 15 * M) list.push({ tf: S.refTf, count: 800 });
      return list;
    },
    run: (m) => {
      const S = tool('crt-gold', CRTG_UI, CRTG_GROUPS), p = pick(S, CRTG_DEFAULTS), b = m.bars;
      const ref = p.refTf > m.tf ? m.higher(p.refTf) : b;
      const r = runCrtGold(b, p, m.tf, ref, m.higher(DAY));
      const hit = row(m, r.setups.map((s) => ({
        t: b[s.i].t, dir: s.dir, entry: s.entry, stop: s.stop, target: s.tp3, filled: true,
        how: s.exitI === undefined ? undefined : s.win ? 'target' as const : 'stop' as const, exitT: s.exitI === undefined ? undefined : b[s.exitI].t, r: s.r,
        note: `${s.biasOk ? 'bias' : 'no bias'}${s.newsOk ? (s.volSpike ? ', volume' : ', volatility') : ''}${s.inKill ? ', session' : ''}`,
      })));
      if (hit.rank) return hit;
      const last = r.last;
      const bias = r.biasNow === 1 ? 'bullish' : r.biasNow === -1 ? 'bearish' : 'neutral';
      return { ...hit, stage: last ? `last ${last.dir === 1 ? 'long' : 'short'} filtered out` : `no setup now, ${bias} daily trend`, lines: last ? [`CRH ${scanPx(last.crh)} / CRL ${scanPx(last.crl)}`, `bias ${last.biasOk ? '✓' : '✗'} · news ${last.newsOk ? '✓' : '✗'} · session ${last.inKill ? '✓' : '✗'}`] : [`daily trend ${bias}`] };
    },
  },
  {
    id: 'vol-regime', name: 'Volatility Regime', what: 'a VIX-regime strategy for the S&P 500 (and any symbol): trend-following longs when volatility is low, mean-reversion longs when it is elevated, nothing new in a crisis',
    set: [VR_UI, VR_GROUPS, VR_DEFAULTS],
    tf: DAY, bars: 1500, tfOk: () => true,
    run: (m) => {
      const S = tool('vol-regime', VR_UI, VR_GROUPS), p = pick(S, VR_DEFAULTS), b = m.bars;
      const vix = p.regimeSource === 'vix' ? vixCached() : [];
      const r = runVolRegime(b, p, m.tf, vix);
      const hit = row(m, r.trades.map((t) => ({
        t: b[t.sigI].t, dir: t.dir, entry: t.entry, stop: t.stop, target: Number.isFinite(t.target) ? t.target : undefined,
        filled: true, fillT: b[t.i]?.t,
        how: t.exitI === undefined ? undefined : t.how, exitT: t.exitI === undefined ? undefined : b[t.exitI].t, r: t.r,
        note: `${t.kind === 'momentum' ? 'momentum' : 'mean-reversion'} · ${bucketLabel(t.bucket)} vol`,
      })));
      if (hit.rank) return hit;
      const bias = r.source === 'vix' ? 'real VIX' : 'price proxy';
      const mode = r.bucketNow === 'elevated' ? 'mean-reversion' : r.bucketNow === 'crisis' ? 'crisis — no new longs' : r.bucketNow === 'na' ? 'warming up' : 'momentum';
      return { ...hit, stage: `no live setup · ${mode} regime`, lines: [`regime ${bucketLabel(r.bucketNow)}${Number.isFinite(r.regimeNow) ? ` · ${r.regimeNow.toFixed(1)}` : ''} (${bias})`] };
    },
  },
  {
    id: 'ifvg-score', name: 'IFVG Score', what: 'fair value gaps that price closed through, with a score, on the scanned and two higher timeframes',
    set: [IFVS_UI, IFVS_GROUPS, IFVS_DEFAULTS],
    tf: 15 * M, bars: 1500, tfOk: (tf) => {
      const S = tool('ifvg-score', IFVS_UI, IFVS_GROUPS);
      return S.chart || Math.max(S.tf1, S.tf2) > tf;
    },
    htf: () => ifvgHigher(tool('ifvg-score', IFVS_UI, IFVS_GROUPS), 0).map((tf) => ({ tf, count: 300 })),
    run: (m) => {
      const b = m.bars, r = runIfvgScore(b, pick(tool('ifvg-score', IFVS_UI, IFVS_GROUPS), IFVS_DEFAULTS), m.tf, (tf) => m.higher(tf));
      const hit = row(m, r.setups.flatMap((s) => {
        const t = r.trades.find((q) => q.setup === s);
        if (s.end === 'expired') return [];
        return [{
          t: b[s.i].t, dir: s.dir, entry: s.entry, stop: s.stop, target: s.target, filled: !!t, fillT: t && b[t.i].t,
          how: s.end, exitT: s.endI === undefined ? undefined : b[s.endI].t, r: t?.r, note: ifvgTag(s.check),
        }];
      }));
      const c = r.checks[r.checks.length - 1];
      return hit.rank || !c ? hit : { ...hit, stage: 'no setup now', lines: [`last gap ${ifvgTag(c)}`, ifvgMiss(c)] };
    },
  },
  {
    id: 'absorption-zones', name: 'Absorption Zones', what: 'entries at graded volume zones on the right side of the PoC, and the nearest zones',
    set: [ABS_UI, ABS_GROUPS, ABS_DEFAULTS],
    tf: 60 * M, bars: 1500, tfOk: () => true,
    needs: () => ({ volume: { src: tool('absorption-zones', ABS_UI, ABS_GROUPS).src, must: false } }),
    run: (m) => {
      const b = m.bars, c = b[b.length - 1].c, p = pick(tool('absorption-zones', ABS_UI, ABS_GROUPS), ABS_DEFAULTS), r = runAbsorptionZones(b, p), q = r.map;
      const hit = row(m, r.trades.map((t) => ({
        t: b[t.i].t, dir: t.dir, entry: t.entry, stop: t.stop, target: t.target, filled: true,
        how: !t.how ? undefined : t.how === 'target' || t.how === 'stop' ? t.how : closeKind(t.r ?? 0), exitT: t.exitI === undefined ? undefined : b[t.exitI].t, r: t.r, note: t.how && t.how !== 'target' && t.how !== 'stop' ? HOW_CLOSED[t.how] : absTail(t),
      })));
      if (hit.rank || !q) return hit;
      const zones = [nearestZone(q, 1, c), nearestZone(q, -1, c)].flatMap((z) => (z ? [`${scanPx(z.lo)} to ${scanPx(z.hi)}: ${absZoneText(z)}`] : []));
      return { ...hit, stage: p.lock === 'off' ? 'no entry now' : q.side === 1 ? 'longs only, above the PoC' : 'shorts only, below the PoC', lines: [`PoC ${scanPx(q.pocP)}`, ...zones] };
    },
  },
  {
    id: 'auction-poc', name: 'Auction PoC', what: 'closes that leave the value area of the last bars with order flow behind them, and old PoCs still untouched',
    set: [POC_UI, POC_GROUPS, POC_DEFAULTS],
    tf: 60 * M, bars: 1500, tfOk: () => true,
    needs: () => ({ volume: { src: tool('auction-poc', POC_UI, POC_GROUPS).src, must: false } }),
    run: (m) => {
      const p = pick(tool('auction-poc', POC_UI, POC_GROUPS), POC_DEFAULTS), b = m.bars, li = b.length - 1, c = b[li].c, r = runAuctionPoc(b, p, m.tf, roundTheClock('', m.symbol ?? '', b)), t = r.tac;
      const hit = row(m, r.trades.map((q) => ({
        t: b[q.i].t, dir: q.dir, entry: q.entry, stop: q.stop, target: Number.isFinite(q.target) ? q.target : undefined, filled: true,
        how: q.exitI === undefined ? undefined : q.timed ? closeKind(q.r ?? 0) : q.win ? 'target' : 'stop', exitT: q.exitI === undefined ? undefined : b[q.exitI].t, r: q.r, note: q.timed ? 'closed by the opposite signal' : pocTail(q.signal),
      })));
      if (hit.rank || !t) return hit;
      const near = [...r.naked].sort((x, y) => Math.abs(x.p - c) - Math.abs(y.p - c))[0];
      return { ...hit, stage: c > t.vah ? 'above value' : c < t.val ? 'below value' : 'inside value', lines: [`value ${scanPx(t.val)} to ${scanPx(t.vah)}, PoC ${scanPx(t.poc)}`, ...(near ? [`untouched PoC ${scanPx(near.p)}`] : [])] };
    },
  },
  {
    id: 'auction-model', name: 'Auction Model', what: 'returns to the low-volume node of a move out of yesterday\'s value area',
    set: [AUC_UI, AUC_GROUPS, AUC_DEFAULTS],
    tf: M, bars: 2000, tfOk: (tf) => !aucProblem(pick(tool('auction-model', AUC_UI, AUC_GROUPS), AUC_DEFAULTS), tf), fit: 'a typed tick size is ignored',
    needs: () => ({ volume: { src: tool('auction-model', AUC_UI, AUC_GROUPS).src, must: true } }),
    htf: () => [{ tf: tool('auction-model', AUC_UI, AUC_GROUPS).ctx, count: 1500 }],
    run: (m) => {
      const S = pick(tool('auction-model', AUC_UI, AUC_GROUPS), AUC_DEFAULTS), problem = aucProblem(S, m.tf), b = m.bars;
      if (problem) throw new Error(`settings need a change: ${problem}`);
      const p = { ...S, source: 'bars' as const, tick: m.fit ? 0 : S.tick };
      const r = runAuctionModel(b, p, m.tf, { tick: aucTick(m.symbol ?? ''), delta: m.delta, older: m.tf < p.ctx ? m.higher(p.ctx) : [] }), s = aucState(r);
      const hit = row(m, r.trades.map((t) => ({
        t: b[t.i].t, dir: t.dir, entry: t.entry, stop: t.stop, target: Number.isFinite(t.target) ? t.target : undefined, filled: true,
        how: !t.how ? undefined : t.how === 'target' || t.how === 'stop' ? t.how : closeKind(t.r ?? 0),
        exitT: t.exitI === undefined ? undefined : b[t.exitI].t, r: t.r,
        note: `${t.mode === 'poc' ? 'target: an earlier POC' : 'trailing stop, no fixed target'} · heavy candle, not a real order`,
      })));
      if (hit.rank) return hit;
      const d = s.day, q = d?.loc;
      const lines = [...(d ? [`value ${scanPx(d.prior.val)} to ${scanPx(d.prior.vah)}`] : []), ...(q ? [`low-volume node ${scanPx(q.node.lo)} to ${scanPx(q.node.hi)}`] : [])];
      return forming({ ...hit, stage: s.text, lines }, s.dir, s.text);
    },
  },
  {
    id: 'ote-stddev', name: 'OTE StdDev', what: 'pullbacks into the OTE zone of the first New York hour',
    set: [OTE_STD_UI, OTE_STD_GROUPS, OTE_STD_DEFAULTS],
    tf: 5 * M, bars: 1500, tfOk: (tf) => !oteStdProblem(pick(tool('ote-stddev', OTE_STD_UI, OTE_STD_GROUPS), OTE_STD_DEFAULTS), tf),
    run: (m) => {
      const p = pick(tool('ote-stddev', OTE_STD_UI, OTE_STD_GROUPS), OTE_STD_DEFAULTS), problem = oteStdProblem(p, m.tf);
      if (problem) throw new Error(`settings need a change: ${problem}`);
      const r = runOteStdDev(m.bars, p), s = oteStdState(m.bars, r), z = s.day && s.dir ? oteZone(s.day, s.dir, p) : undefined;
      const hit = row(m, scanTrades(m.bars, r.trades, (t) => t.target, (t) => `first target ${scanPx(t.targets[0])}`));
      if (hit.rank) return hit;
      const lines = [...(z ? [`zone ${scanPx(z.lo)} to ${scanPx(z.hi)}`] : []), ...(s.day && !s.day.over ? [`range ${scanPx(s.day.lo)} to ${scanPx(s.day.hi)}`] : [])];
      return forming({ ...hit, stage: s.text, lines }, s.dir, s.text);
    },
  },
  {
    id: 'or-profile', name: 'Opening Range Profile', what: 'closes beyond the opening range and unusually high volume', marks: true,
    set: [ORP_UI, ORP_GROUPS, ORP_DEFAULTS],
    tf: 5 * M, bars: 1500, tfOk: (tf) => orpFits(tf, tool('or-profile', ORP_UI, ORP_GROUPS).range),
    needs: () => ({ volume: { src: tool('or-profile', ORP_UI, ORP_GROUPS).src, must: false } }),
    run: (m) => {
      const S = tool('or-profile', ORP_UI, ORP_GROUPS), p = pick(S, ORP_DEFAULTS);
      const r = runOrProfile(m.bars, p), s = orpState(m.bars, r), c = m.bars[m.bars.length - 1].c;
      const cur = r.sessions[r.sessions.length - 1], or = cur?.or, poc = r.now?.nodes[0].p;
      const range = or ? [{ price: or.hi, label: 'range high' }, { price: or.lo, label: 'range low' }] : [];
      return eventsHit(m.bars, m.tf, [
        ...(S.aBreak ? r.breaks.map((q) => ({ i: q.i, up: q.dir === 1, text: `close ${q.dir === 1 ? 'above' : 'below'} the opening range`, marks: [{ price: q.level, label: `range ${q.dir === 1 ? 'high' : 'low'}` }] })) : []),
        ...(S.aVol ? r.impulses.map((q) => ({ i: q.i, up: q.dir === 1, text: `${q.dir === 1 ? 'buy' : 'sell'} volume ${q.size}` })) : []),
        ...(S.aPoc ? orpPocTouches(m.bars, r, p).map((q) => ({ i: q.i, text: 'at the session POC', marks: [{ price: q.p, label: 'POC' }] })) : []),
      ], {
        lines: [...(or ? [`range ${scanPx(or.lo)} to ${scanPx(or.hi)}`] : []), ...(poc === undefined ? [] : [`POC ${away(poc, c)}`])],
        record: `${r.trend.dir === 1 ? 'bullish' : r.trend.dir === -1 ? 'bearish' : 'chop'} ${r.trend.score}/100${s.last ? ` · last session ${s.last.toLowerCase()}` : ''}`,
        idle: { stage: s.text.toLowerCase(), key: `${cur ? m.bars[cur.from].t : 0}|${s.text}`, up: s.dir ? s.dir === 1 : undefined, marks: range },
      });
    },
  },
  {
    id: 'inflection-ladder', name: 'Inflection Ladder', what: 'reversals at the daily lines and rejected new highs / lows', marks: true,
    set: [LADDER_UI, LADDER_GROUPS, LADDER_DEFAULTS],
    tf: M, bars: 3000, tfOk: upTo(HOUR), fit: 'a typed green line price is ignored, and the 2 points (made for NQ) become the same share of each price',
    htf: () => [{ tf: LADDER_OLDER_TF, count: 600 }],
    run: (m) => {
      const S = tool('inflection-ladder', LADDER_UI, LADDER_GROUPS), p = pick(S, LADDER_DEFAULTS);
      const li = m.bars.length - 1, c = m.bars[li].c;
      const r = runInflectionLadder(m.bars, m.fit ? { ...p, anchor: 0, reject: m.bars[fitBar(m)].c * LADDER_REJECT_FIT } : p, m.day, m.tf < LADDER_OLDER_TF ? m.higher(LADDER_OLDER_TF) : []);
      const levels = [...(r.days[r.days.length - 1]?.levels ?? [])].sort((x, y) => x.p - y.p);
      const over = levels.find((l) => l.p > c), under = levels.filter((l) => l.p <= c).pop();
      const count = r.reversals.length;
      return eventsHit(m.bars, m.tf, [
        ...(S.aRev ? r.reversals.map((q) => ({ i: q.i, up: q.dir === 1, text: `${way(q.dir)} reversal at the ${ladderName(q.level)}`, marks: [{ price: q.level.p, label: ladderName(q.level) }] })) : []),
        ...(S.aInfl ? r.inflections.map((q) => ({ i: q.i, up: q.dir === 1, text: `${way(q.dir)} inflection` })) : []),
      ], {
        lines: [over, under].flatMap((l) => (l ? [`${ladderName(l)} ${away(l.p, c)}`] : [])),
        record: `${count} reversal${count === 1 ? '' : 's'} in ${r.days.length} day${r.days.length === 1 ? '' : 's'}`,
      });
    },
  },
  {
    id: 'coin-flip', name: 'Coin Flip', what: 'how a long or short by a coin-like rule does in each market',
    set: [COIN_FLIP_UI, COIN_FLIP_GROUPS, COIN_FLIP_DEFAULTS],
    tf: 15 * M, bars: 1500, tfOk: () => true,
    run: (m) => {
      const p = pick(tool('coin-flip', COIN_FLIP_UI, COIN_FLIP_GROUPS), COIN_FLIP_DEFAULTS), problem = coinFlipProblem(p);
      const hit = row(m, scanTrades(m.bars, runCoinFlip(m.bars, p).trades, (t) => t.target, () => COIN_FLIP_TAIL));
      return hit.rank ? hit : { ...hit, stage: problem || 'enters at the next close', lines: [] };
    },
  },
  {
    id: 'overnight-long', name: 'Overnight Long', what: 'bought at the New York close, sold on the next session\'s first bar',
    tf: 30 * M, bars: 1500, tfOk: overnightTfOk,
    run: (m) => pctHit(m.bars, runOvernightLong(m.bars, m.tf), m.tf, { waits: 'waits for the 16:00 New York close', sells: OVN_SELLS }),
  },
  {
    id: 'night-long', name: 'Night Long', what: 'bought at 18:00 New York, sold at 09:30',
    set: [NIGHT_LONG_UI, NIGHT_LONG_GROUPS, NIGHT_LONG_DEFAULTS],
    tf: 15 * M, bars: 1500, tfOk: (tf) => !nightLongProblem(tool('night-long', NIGHT_LONG_UI, NIGHT_LONG_GROUPS), tf),
    run: (m) => {
      const p = pick(tool('night-long', NIGHT_LONG_UI, NIGHT_LONG_GROUPS), NIGHT_LONG_DEFAULTS);
      return pctHit(m.bars, runNightLong(m.bars, p, m.tf), m.tf, { waits: nightWaits(p), sells: nightSells(p) });
    },
  },
  {
    id: 'ema-cross-swing', name: 'EMA Cross Swing', what: 'EMA crosses with the stop at the latest swing',
    set: [EMA_SWING_UI, EMA_SWING_GROUPS, EMA_SWING_DEFAULTS],
    tf: 15 * M, bars: 1500, tfOk: () => true,
    run: (m) => swingRow(m, pick(tool('ema-cross-swing', EMA_SWING_UI, EMA_SWING_GROUPS), EMA_SWING_DEFAULTS), EMA_SWING_TAIL),
  },
  {
    id: 'always-long', name: 'Always Long', what: 'how a long without any signal does in each market',
    set: [ALWAYS_LONG_UI, ALWAYS_LONG_GROUPS, ALWAYS_LONG_DEFAULTS],
    tf: HOUR, bars: 1500, tfOk: () => true,
    run: (m) => swingRow(m, pick(tool('always-long', ALWAYS_LONG_UI, ALWAYS_LONG_GROUPS), ALWAYS_LONG_DEFAULTS), ALWAYS_LONG_TAIL),
  },
  {
    id: 'weak-close', name: 'Weak Close Bounce', what: 'candles that close near their low, bought for a bounce',
    set: [WEAK_CLOSE_UI, WEAK_CLOSE_GROUPS, WEAK_CLOSE_DEFAULTS],
    tf: DAY, bars: 500, tfOk: () => true,
    run: (m) => {
      const p = pick(tool('weak-close', WEAK_CLOSE_UI, WEAK_CLOSE_GROUPS), WEAK_CLOSE_DEFAULTS);
      return pctHit(m.bars, runWeakClose(m.bars, p, m.tf), m.tf, { waits: `waits for a close in the lowest ${p.limit} % of a candle`, sells: weakCloseSells(p) });
    },
  },
  {
    id: 'vwap-deviation', name: 'VWAP Deviation', what: 'price a set % away from the New York session VWAP',
    set: [VDEV_UI, VDEV_GROUPS, VDEV_DEFAULTS],
    tf: 5 * M, bars: 1500, tfOk: upTo(HOUR),
    needs: () => ({ volume: { src: tool('vwap-deviation', VDEV_UI, VDEV_GROUPS).src, must: false } }),
    run: (m) => {
      const p = pick(tool('vwap-deviation', VDEV_UI, VDEV_GROUPS), VDEV_DEFAULTS);
      const r = runVwapDeviation(m.bars, p);
      const dev = r.dev[r.dev.length - 1];
      const hit = row(m, scanTrades(m.bars, r.trades, (t) => t.target));
      return hit.rank || !Number.isFinite(dev) ? hit : { ...hit, lines: [`${Math.abs(dev).toFixed(2)} % ${dev >= 0 ? 'above' : 'below'} the VWAP, signals at ${p.dev} %`] };
    },
  },
  {
    id: 'confluence-suite', name: 'Confluence Suite', what: 'power signals: zero-lag cross with the trend line',
    set: [CS_UI, CS_GROUPS, CS_DEFAULTS],
    tf: 15 * M, bars: 1500, tfOk: () => true,
    run: (m) => row(m, scanTrades(m.bars, runConfluenceSuite(m.bars, pick(tool('confluence-suite', CS_UI, CS_GROUPS), CS_DEFAULTS)).trades, (t) => t.target)),
  },
  {
    id: 'precision-pulse', name: 'Precision Pulse', what: 'trend, momentum and volume in agreement',
    set: [PP_UI, PP_GROUPS, PP_DEFAULTS],
    tf: 15 * M, bars: 1500, tfOk: () => true,
    needs: () => {
      const S = tool('precision-pulse', PP_UI, PP_GROUPS);
      return S.useVol ? { volume: { src: S.src, must: true } } : {};
    },
    run: (m) => row(m, scanTrades(m.bars, runPrecisionPulse(m.bars, pick(tool('precision-pulse', PP_UI, PP_GROUPS), PP_DEFAULTS)).trades, (t) => t.target)),
  },
  {
    id: 'directional-dots', name: 'Directional Dots', what: 'the first dot when EMAs and momentum line up',
    set: [DD_UI, DD_GROUPS, DD_DEFAULTS],
    tf: 15 * M, bars: 1500, tfOk: () => true,
    run: (m) => {
      const r = runDirectionalDots(m.bars, pick(tool('directional-dots', DD_UI, DD_GROUPS), DD_DEFAULTS));
      return row(m, scanTrades(m.bars, r.trades, (t) => t.target, (t) => (r.caution[t.i] ? 'caution dot: stretched price or very low volatility' : '')));
    },
  },
  {
    id: 'recoil', name: 'RECOIL', what: 'sweep and strong close back during the session',
    set: [RECOIL_UI, RECOIL_GROUPS, RECOIL_DEFAULTS],
    tf: 5 * M, bars: 1500, tfOk: upTo(HOUR), fit: 'the first scale, 1 point for AMZN, becomes 4 × ATR',
    htf: () => [{ tf: DAY, count: 60 }],
    run: (m) => {
      const S = pick(tool('recoil', RECOIL_UI, RECOIL_GROUPS), RECOIL_DEFAULTS);
      const days = m.higher(DAY);
      const r = runRecoil(m.bars, m.fit ? { ...S, scale: fitAtr(m) * 4 } : S, lastClosed(m.bars, days, DAY, atr14(days), NaN));
      return row(m, scanTrades(m.bars, r.trades, (t) => t.target, (t) => `grade ${t.grade}${t.wide ? ' · wide stop' : ''}`));
    },
  },
  {
    id: 'smc-suite', name: 'SMC Suite', what: 'structure breaks, sweeps, gaps and equal highs / lows', marks: true,
    set: [SMC_UI, SMC_GROUPS, SMC_DEFAULTS],
    tf: 15 * M, bars: 1500, tfOk: () => true,
    run: (m) => {
      const S = tool('smc-suite', SMC_UI, SMC_GROUPS);
      const r = runSmcSuite(m.bars, pick(S, SMC_DEFAULTS));
      const brk = (list: typeof r.swing, kind: string): ToolEvent[] => list.map((e) => ({ i: e.i, up: e.dir === 1, text: `${way(e.dir)} ${kind}${e.choch ? 'CHoCH' : 'BOS'}`, marks: [{ price: e.p, label: e.choch ? 'CHoCH' : 'BOS' }] }));
      const trend = r.trend[r.trend.length - 1];
      const c = m.bars[m.bars.length - 1].c;
      const open = r.gaps.filter((z) => z.end === undefined).length;
      return eventsHit(m.bars, m.tf, [
        ...(S.aSwing ? brk(r.swing, '') : []),
        ...(S.aInner ? brk(r.inner, 'internal ') : []),
        ...(S.aSweep ? r.sweeps.map((q) => ({ i: q.i, up: q.dir === 1, text: `swing ${q.dir === 1 ? 'low' : 'high'} swept and reclaimed` })) : []),
        ...(S.aGap ? r.gaps.map((z) => ({ i: z.i, up: z.dir === 1, text: `${way(z.dir)} fair-value gap`, zone: { top: z.top, bot: z.bot, label: 'gap' } })) : []),
        ...(S.aEqual ? r.equal.map((e) => ({ i: e.i, text: `equal ${e.side === 1 ? 'highs' : 'lows'} near ${scanPx(e.pb)}`, marks: [{ price: e.pb, label: 'equal' }] })) : []),
      ], {
        lines: r.pd ? [`range ${scanPx(r.pd.lo)} to ${scanPx(r.pd.hi)}, price at ${(((c - r.pd.lo) / (r.pd.hi - r.pd.lo)) * 100).toFixed(0)} %`] : [],
        record: `trend ${trend ? way(trend) : 'not set'} · ${open} open gap${open === 1 ? '' : 's'}`,
      });
    },
  },
  {
    id: 'smc-sniper', name: 'SMC Sniper Pro', what: 'sweep, then the entry model picked in its settings',
    set: [SNIPER_UI, SNIPER_GROUPS, SNIPER_DEFAULTS],
    tf: 5 * M, bars: 1500, tfOk: upTo(HOUR),
    htf: () => [...new Set([HOUR, 4 * HOUR, DAY, tool('smc-sniper', SNIPER_UI, SNIPER_GROUPS).gapTf])].map((tf) => ({ tf, count: tf === DAY ? 200 : 500 })),
    run: (m) => {
      const S = tool('smc-sniper', SNIPER_UI, SNIPER_GROUPS);
      const p = pick(S, SNIPER_DEFAULTS), b = m.bars;
      const gaps = m.higher(S.gapTf);
      if (p.useGap && !gaps.length) throw new Error('no candles for the gap timeframe');
      const bias = [HOUR, 4 * HOUR, DAY].map((tf) => biasPerBar(b, m.higher(tf), tf, emaBias(m.higher(tf))));
      const r = runSmcSniper(b, p, bias, lastClosed(b, gaps, S.gapTf, freshGap(gaps), false), dayLevels(b, m.day));
      return forming(row(m, scanTrades(b, r.trades, (t) => t.target)), r.dir, r.stage === 2 ? `ready, ${r.agree} of 3 timeframes agree${r.gapOk ? '' : ', no fresh gap'}` : 'sweep done, waiting for the entry model');
    },
  },
  {
    id: 'five-forces', name: 'Five Forces', what: 'RSI reaching an extreme, volatility compressed or expanding', marks: true,
    set: [FP_UI, FP_GROUPS, FP_DEFAULTS],
    tf: 15 * M, bars: 600, tfOk: () => true,
    needs: () => ({ volume: { src: tool('five-forces', FP_UI, FP_GROUPS).src, must: false } }),
    run: (m) => {
      const p = pick(tool('five-forces', FP_UI, FP_GROUPS), FP_DEFAULTS);
      const r = runForcesPanel(m.bars, p), li = m.bars.length - 1;
      const vol = r.relVol[li];
      return eventsHit(m.bars, m.tf, fivePanelEvents(r, p), {
        lines: [`support ${scanPx(r.lo[li])} · resistance ${scanPx(r.hi[li])}`, `RSI ${r.rsi[li].toFixed(0)}${m.note.startsWith('no volume') || !Number.isFinite(vol) ? '' : ` · volume ${vol.toFixed(1)}×`} · ATR ${r.heat[li].toFixed(2)}×`],
        record: '',
      });
    },
  },
  {
    id: 'five-forces-score', name: 'Five Forces Score', what: 'signals when enough forces agree and volume confirms',
    set: [FC_UI, FC_GROUPS, FC_DEFAULTS],
    tf: 15 * M, bars: 1500, tfOk: () => true,
    needs: () => ({ volume: { src: tool('five-forces-score', FC_UI, FC_GROUPS).src, must: pick(tool('five-forces-score', FC_UI, FC_GROUPS), FC_DEFAULTS).rel > 1 } }),
    run: (m) => {
      const r = runForcesSignals(m.bars, pick(tool('five-forces-score', FC_UI, FC_GROUPS), FC_DEFAULTS));
      return row(m, scanTrades(m.bars, r.trades, (t) => t.target, (t) => `net score ${r.net[t.i] > 0 ? '+' : ''}${r.net[t.i]}`));
    },
  },
  {
    id: 'ib-quarter', name: 'IB 25/75', what: 'closes through the quarter lines of the initial balance',
    set: [IB_UI, IB_GROUPS, IB_DEFAULTS],
    tf: 5 * M, bars: 1500, tfOk: upTo(30 * M),
    htf: () => [{ tf: tool('ib-quarter', IB_UI, IB_GROUPS).tf, count: 500 }],
    run: (m) => {
      const S = tool('ib-quarter', IB_UI, IB_GROUPS);
      const h = m.higher(S.tf);
      if (!h.length) throw new Error('no candles for the trend timeframe');
      const r = runIbQuarter(m.bars, pick(S, IB_DEFAULTS), biasPerBar(m.bars, h, S.tf, emaBias(h, S.ema)), m.day);
      return row(m, scanTrades(m.bars, r.trades, (t) => t.target, (t) => (t.gap ? 'with a gap on the line' : '')));
    },
  },
  {
    id: 'supply-demand-zones', name: 'Supply Demand Zones', what: 'supply and demand zones tested or broken', marks: true,
    set: [SD_UI, SD_GROUPS, SD_DEFAULTS],
    tf: 15 * M, bars: 1500, tfOk: () => true,
    run: (m) => {
      const S = tool('supply-demand-zones', SD_UI, SD_GROUPS);
      const r = runSupplyDemand(m.bars, pick(S, SD_DEFAULTS));
      const c = m.bars[m.bars.length - 1].c;
      const name = (z: { dir: number }) => (z.dir === 1 ? 'demand' : 'supply');
      const near = (dir: 1 | -1) => r.zones.filter((z) => z.dir === dir && z.broken === undefined).sort((x, y) => Math.abs((x.top + x.bot) / 2 - c) - Math.abs((y.top + y.bot) / 2 - c))[0];
      const event = (z: (typeof r.zones)[number], i: number, what: string, up: boolean): ToolEvent => ({ i, up, text: `${name(z)} zone ${what}`, zone: { top: z.top, bot: z.bot, label: name(z) } });
      return eventsHit(m.bars, m.tf, [
        ...(S.aTest ? r.tests.map((z) => event(z, z.tested!, 'tested', z.dir === 1)) : []),
        ...(S.aBreak ? r.breaks.map((z) => event(z, z.broken!, 'broken', z.dir === -1)) : []),
      ], { lines: ([1, -1] as const).flatMap((d) => (near(d) ? [`${name(near(d))} ${scanPx(near(d).bot)} to ${scanPx(near(d).top)}`] : [])), record: `${r.zones.filter((z) => z.broken === undefined).length} open zones` });
    },
  },
  {
    id: 'ote-sweep', name: 'OTE Sweep Reversal', what: 'sweep, pullback and gap, with a limit at the retracement',
    set: [OTE_UI, OTE_GROUPS, OTE_DEFAULTS],
    tf: M, bars: 3000, tfOk: upTo(HOUR),
    htf: () => [{ tf: tool('ote-sweep', OTE_UI, OTE_GROUPS).gapTf, count: 1000 }],
    run: (m) => {
      const S = tool('ote-sweep', OTE_UI, OTE_GROUPS), b = m.bars;
      const own = m.tf >= S.gapTf, h = own ? [] : m.higher(S.gapTf);
      if (!own && !h.length) throw new Error('no candles for the gap timeframe');
      const r = runOteSweep(b, pick(S, OTE_DEFAULTS), own ? newestGap(b, m.tf) : lastClosed(b, h, S.gapTf, newestGap(h, S.gapTf), undefined));
      // A limit and its trade are one set-up: both carry the time of the bar the order was sent on.
      const done = r.orders.flatMap((o): ScanTrade[] => {
        if (o.dropped !== undefined) return [];
        const base = { t: b[o.i].t, dir: o.dir, stop: o.stop, target: o.target };
        const t = o.fill === undefined ? undefined : r.trades.find((q) => q.i === o.fill && q.dir === o.dir && q.stop === o.stop);
        if (!t) return o.fill === undefined ? [{ ...base, entry: o.entry, filled: false }] : [];
        return [{ ...scanTrades(b, [t], (q) => q.target)[0], t: base.t, fillT: b[t.i].t }];
      });
      const [dir, step] = r.steps.long >= r.steps.short ? ([1, r.steps.long] as const) : ([-1, r.steps.short] as const);
      return forming(row(m, done), step ? dir : 0, `step ${step} of 5`);
    },
  },
];

export const toolScanName = (d: Pick<ToolScanDef, 'name'>): string => `${d.name} scan`;

/** Weeks are built from the feed's days, so they start on Monday whatever the feed calls a week. */
export function higherOf(ext: Readonly<Record<number, Bar[]>> | undefined, now = Date.now()): (tf: number) => Bar[] {
  return (tf) => {
    if (tf !== TF_WEEK) return ext?.[tf] ?? [];
    const d = ext?.[DAY] ?? [];
    return htfCandles(d, DAY, TF_WEEK).candles.filter((k) => !k.cut && tfNextStart(d[k.from].t, TF_WEEK) <= now).map((k) => ({ t: d[k.from].t, o: k.o, h: k.h, l: k.l, c: k.c, v: k.v }));
  };
}

type Show = [string, string, (h: ScanHit) => boolean];
const tagged = (k: string, l: string): Show => [k, l, (h) => !!h.tags?.includes(k)];
const TRADE_SHOWS = (): Show[] => [
  tagged('new', 'New signals (last bars)'),
  ['limit', 'Limit waiting or in trade', (h) => h.rank >= 5],
  ['trade', 'In trade', (h) => h.rank >= 7],
  ['long', 'Long set-ups (live)', (h) => h.dir === 1 && h.rank >= 4],
  ['short', 'Short set-ups (live)', (h) => h.dir === -1 && h.rank >= 4],
];
const MARK_SHOWS = (): Show[] => [tagged('new', 'New events (last bars)'), tagged('up', 'Pointing up'), tagged('down', 'Pointing down')];

export function mountToolkitScans(ctx: { app: OrderflowApp }): void {
  for (const d of TOOL_SCANS) {
    const [anchor, onClass] = d.btn ?? [`ct-${d.id}`, 'ct-on'];
    if (typeof document !== 'undefined' && !document.getElementById(anchor)) continue;
    const key = `${d.id}-scan`, storeKey = `trademax.${key}.v1`, pointKey = `trademax.${key}.points`;
    let fit = read(pointKey) !== 'set';
    mountIndicatorScan({
      app: ctx.app,
      key,
      storeKey,
      title: `🔎 ${d.name} scan: ${d.what}`,
      anchorBtnId: anchor,
      btnId: `${key}Btn`,
      btnLabel: `${d.name} scan`,
      btnTitle: `${d.name} on every market of the feeds you tick: ${d.what}. Auto refresh and alerts (Tools → Notifications → ${d.name}).`,
      onClass,
      defaultTf: d.tf,
      bars: d.bars,
      alertName: toolScanName(d),
      tfOk: d.tfOk,
      shows: d.marks ? MARK_SHOWS : TRADE_SHOWS,
      // Waiting limits: nearest first. Everything else: newest first.
      sortDist: (h) => (h.rank === 5 ? h.distPct : h.at === undefined ? undefined : -h.at),
      htf: d.htf && (() => d.htf!().map((h) => (h.tf === TF_WEEK ? { tf: DAY, count: h.count } : h))),
      option: d.fit
        ? {
            label: 'Point values',
            choices: () => [['fit', 'Fitted to each market'], ['set', 'As in my settings']],
            get: () => (fit ? 'fit' : 'set'),
            set: (v) => {
              fit = v !== 'set';
              try {
                localStorage.setItem(pointKey, v);
              } catch {
                /* storage unavailable */
              }
            },
          }
        : undefined,
      note: () =>
        `Uses your ${d.name} settings (⚙️ next to the tool). ${d.marks ? 'Marks only: it shows what happened and gives no entry.' : 'Listed: in trade, a limit waiting, or a trade that just closed. Records have no spread or commission in them.'}${d.fit ? ` Fitted: ${d.fit}.` : ''} Closed bars only; nothing is traded, not advice.`,
      prepare: (m) => marketData(m, d.needs?.() ?? {}),
      run: (_bars, symbol, tf, ext, extra) => {
        const data = extra as MarketData;
        const hit = d.run({ ...data, tf, symbol, higher: higherOf(ext as Record<number, Bar[]> | undefined), fit: !!d.fit && fit });
        return data.note ? { ...hit, recordSub: [hit.recordSub, data.note].filter(Boolean).join(' · ') } : hit;
      },
    });
  }
}
