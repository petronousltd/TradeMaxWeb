/**
 * Multi-asset scanners for Key Levels, VWAP + Session Profile and AMD Cycle, on the generic scanner window
 * (src/ui/indicatorScanMount.ts: feeds picker, All markets, Continuous / Auto refresh, per-market timeouts, the
 * Notifications panel's Strategy scanners, one alert per setup per stage with that market's chart picture). Each
 * scan row comes from a pure adapter that runs the chart's own engine (src/indicators/keyLevelsScan.ts,
 * vwapProfileScan.ts, dayCycleScan.ts) with the indicator's saved settings (right-click its ribbon button). Alerts:
 * "Key Levels scan · …", "VWAP + VP scan · …", "AMD Cycle scan · …" — counted as Key Levels / VWAP + VP / AMD Cycle
 * in Tools → Notifications (src/notify/rules.ts). Signals only; nothing is traded.
 *
 * Usage (main.ts, after the three indicators are mounted): mountKeyLevelsScan({ app }); mountVwapProfileScan({ app });
 * mountDayCycleScan({ app }); mountSzsScan({ app }); mountClcScan({ app });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { HOUR, DAY, TF_WEEK } from '../core/timeframes';
import type { CrtBar } from '../indicators/crt';
import type { ScanHit } from '../indicators/crtIrlScan';
import { dayCycleScanBars } from '../indicators/dayCycleScan';
import { keyLevelsScanBars } from '../indicators/keyLevelsScan';
import { DEFAULT_LEVELS, sessionLevels } from '../indicators/marketplaceSuite';
import { barVol } from '../indicators/scanPlanLine';
import { vpSessionSpec } from '../indicators/vwapProfile';
import { vwapProfileScanBars } from '../indicators/vwapProfileScan';
import { loadDayCycleUi } from './dayCycleMount';
import { mountIndicatorScan } from './indicatorScanMount';
import { keyRefLabel, loadKeyLevelsUi } from './keyLevelsMount';
import { loadVwapProfileUi } from './vwapProfileMount';
import { szsScanBars } from '../indicators/szsScan';
import { loadSzsModelUi } from './szsModelMount';
import { clcScanBars } from '../indicators/clcScan';
import { dolScanBars } from '../indicators/dolScan';
import { loadDolModelUi } from './dolModelMount';
import { amtGradeScanBars } from '../indicators/amtGradeScan';
import { loadAmtGradeUi } from './amtGradeMount';
import { driftVwapScanBars } from '../indicators/driftVwapScan';
import { loadDriftVwapUi } from './driftVwapMount';
import { clcSpec, loadClcModelUi } from './clcModelMount';
import { hurstRotationScanBars } from '../indicators/hurstRotationScan';
import { loadHurstRotationUi } from './hurstRotationMount';
import { pbdRangesScanBars } from '../indicators/pbdRangesScan';
import { loadPbdRangesUi } from './pbdRangesMount';
import { reopenScalpScanBars } from '../indicators/reopenScalpScan';
import { loadReopenScalpUi } from './reopenScalpMount';
import { stepNr4ScanBars } from '../indicators/stepNr4Scan';
import { loadStepNr4Ui } from './stepNr4Mount';
import { ofFibScanBars } from '../indicators/ofFibEntryScan';
import { loadOfFibUi } from './ofFibEntryMount';

const M = 60_000;
type ShowFn = (h: ScanHit) => boolean;
/** "Show" choices: [key, label, test] — live setups by stage, then by side. */
const shows = (steps: Array<[string, string, ShowFn]>) => (): Array<[string, string, ShowFn]> => [
  ...steps,
  ['long', 'Long setups (live)', (h) => h.dir === 1 && h.rank >= 4],
  ['short', 'Short setups (live)', (h) => h.dir === -1 && h.rank >= 4],
];
const isExit = (h: ScanHit) => /^(TP|SL) hit/.test(h.stage);

export function mountKeyLevelsScan(ctx: { app: OrderflowApp }): void {
  const { app } = ctx;
  mountIndicatorScan({
    app,
    key: 'key-levels-scan',
    storeKey: 'trademax.keyLevelsScan.v1',
    title: '🔎 Key Levels scan — rejects · breaks · retests at the strongest zones',
    anchorBtnId: 'keyLevelsBtn',
    btnId: 'keyLevelsScanBtn',
    btnLabel: 'Key Levels scan',
    btnTitle: 'Key Levels on many assets: the newest reject / break / retest at a drawn support or resistance zone, with entry (that candle’s close), stop beyond the zone and the next zone as target, the zones and each asset’s record; auto refresh and alerts',
    onClass: 'kl-on',
    defaultTf: 15 * M,
    bars: 2000,
    alertName: 'Key Levels scan',
    tfOk: (tf) => tf <= DAY,
    shows: shows([
      ['open', 'Reaction at a zone · still open', (h) => h.rank >= 4 && !isExit(h)],
      ['exit', 'TP / SL hit on the last candles', (h) => h.rank >= 4 && isExit(h)],
    ]),
    note: () =>
      'Your Key Levels settings apply (right-click the Key Levels button). Setup = the newest reject / break / retest at a drawn zone: entry at that candle’s close, stop beyond the zone (+0.1 ATR), target the next drawn zone the other way (2R when none). Live = on the last 3 candles and still open, or TP / SL hit there. Closed bars only; nothing is traded.',
    run: (bars) => {
      const ui = loadKeyLevelsUi();
      let refs: Array<{ label: string; price: number }> = [];
      if (ui.confluence)
        try {
          // The chart's confluence levels (PDH/PDL, PWH/PWL, the opens) from the same candles, on the app's trading day.
          const fp = bars.map((b) => ({ start: b.t, open: b.o, high: b.h, low: b.l, close: b.c, volume: barVol(b) })) as unknown as FootprintBar[];
          const day = { tz: app.cfg.strategy.tz, sessionStart: app.cfg.strategy.sessionStart };
          refs = sessionLevels(fp, { ...DEFAULT_LEVELS, day, sessions: [], adrDays: 0 }, Date.now()).levels.map((l) => ({ label: keyRefLabel(l.label), price: l.price }));
        } catch {
          refs = [];
        }
      return keyLevelsScanBars(bars, ui.p, refs);
    },
  });
}

export function mountVwapProfileScan(ctx: { app: OrderflowApp }): void {
  const { app } = ctx;
  mountIndicatorScan({
    app,
    key: 'vwap-profile-scan',
    storeKey: 'trademax.vwapProfileScan.v1',
    title: '🔎 VWAP + VP scan — session VWAP · value area rejection setups',
    anchorBtnId: 'vwapProfileBtn',
    btnId: 'vwapProfileScanBtn',
    btnLabel: 'VWAP + VP scan',
    btnTitle: 'VWAP + Session Profile on many assets: the RR setups the indicator draws (limit orders waiting at stacked VWAP / value-area levels, trades open, TP / SL), with entry, stop, target, R:R, the session VWAP and value area, and each asset’s record; auto refresh and alerts',
    onClass: 'vpw-on',
    defaultTf: 5 * M,
    bars: 3000,
    alertName: 'VWAP + VP scan',
    tfOk: (tf) => tf <= HOUR,
    shows: shows([
      ['limit', 'All rules · limit waiting or in trade', (h) => h.rank >= 5],
      ['trade', 'In trade', (h) => h.rank >= 7],
    ]),
    note: () => {
      const ui = loadVwapProfileUi();
      return `Your VWAP + VP settings apply (session “${ui.session}”, ${ui.rr.mode} mode, 1:${ui.rr.rr}, last ${ui.rrSessions} sessions; right-click the VWAP + VP button). Candle history has no footprint, so each candle's volume is spread over its range and the row size comes from the market's ATR — levels can differ slightly from a live footprint chart. Closed bars only; nothing is traded.`;
    },
    run: (bars: CrtBar[]) => {
      const ui = loadVwapProfileUi();
      const spec = vpSessionSpec(ui.session, { tz: app.cfg.strategy.tz, sessionStart: app.cfg.strategy.sessionStart }, { tz: ui.customTz, start: ui.customStart, hours: ui.customHours });
      if (!bars.some((b) => barVol(b) > 0)) throw new Error('no volume on this feed');
      return vwapProfileScanBars(bars, spec, { p: ui.p, rr: ui.rr, sessions: ui.rrSessions });
    },
  });
}

export function mountDayCycleScan(ctx: { app: OrderflowApp }): void {
  const unit = () => (loadDayCycleUi().mode === '4h' ? '4h' : 'day');
  mountIndicatorScan({
    app: ctx.app,
    key: 'day-cycle-scan',
    storeKey: 'trademax.dayCycleScan.v1',
    title: '🔎 AMD Cycle scan — Judas sweep · bias · displacement',
    anchorBtnId: 'dayCycleBtn',
    btnId: 'dayCycleScanBtn',
    btnLabel: 'AMD Cycle scan',
    btnTitle: 'AMD Cycle (Power of 3) on many assets: where each asset’s current day / 4H cycle is — sweep waiting for the close back inside, bias set waiting for displacement, displacement triggered, TP / SL — with entry, stop at the sweep extreme, target at the far range extreme, and each asset’s record; auto refresh and alerts',
    onClass: 'dc-on',
    defaultTf: 15 * M,
    bars: 2000,
    alertName: 'AMD Cycle scan',
    tfOk: (tf) => tf <= HOUR,
    shows: shows([
      ['bias', 'Bias set · waiting for displacement or later', (h) => h.rank >= 5],
      ['trade', 'Displacement triggered', (h) => h.rank >= 6],
    ]),
    note: () => {
      const u = unit();
      return `Your AMD Cycle settings apply (${u === 'day' ? 'day cycle: Asia → London → NY' : '4H cycle'}${loadDayCycleUi().mode === 'both' ? '; “Both” scans the day cycle' : ''}; right-click the AMD Cycle button). Setup = the Judas sweep closed back inside (bias): limit at the ${u === 'day' ? 'midnight' : '4H'} open, stop at the sweep extreme, target the far range extreme; triggered = the displacement candle's close. Closed bars only; nothing is traded.`;
    },
    run: (bars, _symbol, tf) => {
      const ui = loadDayCycleUi();
      const last = bars[bars.length - 1];
      return dayCycleScanBars(bars, ui.p, unit(), Math.max(Date.now(), (last?.t ?? 0) + tf));
    },
  });
}

export function mountSzsScan(ctx: { app: OrderflowApp }): void {
  mountIndicatorScan({
    app: ctx.app,
    key: 'szs-scan',
    storeKey: 'trademax.szsScan.v1',
    title: '🔎 SZS scan — Story · Zone · Strat (bias · daily / 4H zones · range breakout + dip)',
    anchorBtnId: 'szsModelBtn',
    btnId: 'szsScanBtn',
    btnLabel: 'SZS scan',
    btnTitle: 'SZS Model on many assets: each asset’s session bias (previous daily + 4H candle, mixed → weekly structure), whether a range breakout has closed in a session window and its stop order is waiting for the dip + break, trades in progress, TP / SL, and each asset’s record; auto refresh and alerts',
    onClass: 'szs-on',
    defaultTf: 15 * M,
    bars: 3000,
    alertName: 'SZS scan',
    tfOk: (tf) => tf <= 15 * M,
    htf: () => [
      { tf: DAY, count: 120 },
      { tf: 4 * HOUR, count: 300 },
      { tf: TF_WEEK, count: 60 },
    ],
    shows: shows([
      ['setup', 'Stop order waiting or in trade', (h) => h.rank >= 5],
      ['trade', 'In trade', (h) => h.rank >= 7],
    ]),
    note: () => {
      const ui = loadSzsModelUi();
      const w = ui.p.windows.filter((x) => x.on).map((x) => x.name).join(' / ') || 'no window';
      return `Your SZS Model settings apply (${w} windows, target ${ui.p.target === '1r' ? `1:${ui.p.rr}` : ui.p.target === 'level' ? 'next 15m / 1H level' : 'whichever first'}, zone filter ${ui.p.zoneFilter ? 'on' : 'off'}; right-click the SZS Model button). Each asset's real daily, 4H and weekly history is loaded for the bias and zones. Built for 5m / 15m. Closed bars only; nothing is traded.`;
    },
    run: (bars, _symbol, _tf, ext) => szsScanBars(bars, loadSzsModelUi().p, { daily: ext?.[DAY], h4: ext?.[4 * HOUR], weekly: ext?.[TF_WEEK] }),
  });
}

export function mountClcScan(ctx: { app: OrderflowApp }): void {
  const { app } = ctx;
  mountIndicatorScan({
    app,
    key: 'clc-scan',
    storeKey: 'trademax.clcScan.v1',
    title: '🔎 CLC scan — Context · Location · Confirmation (balance · value-area edge · delta row break)',
    anchorBtnId: 'clcModelBtn',
    btnId: 'clcScanBtn',
    btnLabel: 'CLC scan',
    btnTitle: 'CLC Model on many assets: each asset’s session value area and balance, the extreme delta row at each edge, markets sitting at the edge where a close through would trigger, confirmed breaks in trade, TP / SL, and each asset’s record; auto refresh and alerts',
    onClass: 'clc-on',
    defaultTf: 5 * M,
    bars: 3000,
    alertName: 'CLC scan',
    tfOk: (tf) => tf <= 15 * M,
    shows: shows([
      ['edge', 'At the value-area edge or in trade', (h) => h.rank >= 5],
      ['trade', 'In trade', (h) => h.rank >= 7],
    ]),
    note: () => {
      const ui = loadClcModelUi();
      return `Your CLC Model settings apply (session profile “${ui.session}”, target ${ui.p.target === 'poc' ? 'next earlier POC' : `1:${ui.p.rr}`}, delta row ${ui.p.needDelta ? `≥ ${ui.p.deltaMult}× average` : 'off'}; right-click the CLC Model button). Candle history has no footprint: volume is spread over each candle and the delta is estimated from the candle, so the delta checks are weaker than on a live footprint chart; the stop goes beyond the candle. Built for 1m–15m. Closed bars only; nothing is traded.`;
    },
    run: (bars: CrtBar[]) => {
      const ui = loadClcModelUi();
      return clcScanBars(bars, ui.p, clcSpec(app, ui));
    },
  });
}

/** Drift VWAP Pullback on many markets (New York session: US index / metal futures and US stocks). */
export function mountDriftVwapScan(ctx: { app: OrderflowApp }): void {
  const { app } = ctx;
  mountIndicatorScan({
    app,
    key: 'drift-vwap-scan',
    storeKey: 'trademax.driftVwapScan.v1',
    title: '🔎 Drift VWAP scan — 15m VWAP drift · first pullback candle · market at the next open',
    anchorBtnId: 'driftVwapBtn',
    btnId: 'driftVwapScanBtn',
    btnLabel: 'Drift VWAP scan',
    btnTitle: 'Drift VWAP Pullback on many assets: markets in an up / down drift waiting for the first pullback candle, fresh signals (market order at the next open), trades in progress, TP / SL and each asset’s record; auto refresh and alerts',
    onClass: 'dv-on',
    defaultTf: 5 * M,
    bars: 3000,
    alertName: 'Drift VWAP scan',
    tfOk: (tf) => tf <= 15 * M,
    shows: shows([
      ['drift', 'In a drift, a signal or in trade', (h) => h.rank >= 5],
      ['signal', 'Signal or in trade', (h) => h.rank >= 6],
    ]),
    note: () => {
      const p = loadDriftVwapUi().p;
      const u = p.unit === 'pct' ? '%' : p.unit === 'points' ? ' points' : '× ATR';
      return `Your Drift VWAP settings apply (drift ≥ ${p.minMovePct}% over ${p.lookbackMin} min, stop ${p.stop}${u}, targets ${p.tpLong} / ${p.tpShort}${u}, ${p.maxTrades} trades / ${p.maxLosses} losses a day; right-click the Drift VWAP button). New York session times (09:30 VWAP anchor): meant for US index / metal futures and US stocks — 24 h crypto is scanned in the same NY hours. Built for 1m–15m. Closed bars only; nothing is traded.`;
    },
    run: (bars: CrtBar[]) => driftVwapScanBars(bars, loadDriftVwapUi().p),
  });
}

/** DOL Model (NY AM draw on liquidity) on many markets. */
export function mountDolScan(ctx: { app: OrderflowApp }): void {
  const { app } = ctx;
  mountIndicatorScan({
    app,
    key: 'dol-scan',
    storeKey: 'trademax.dolScan.v1',
    title: '🔎 DOL scan — NY AM draw on liquidity · manipulation · IFVG · first FVG in discount',
    anchorBtnId: 'dolModelBtn',
    btnId: 'dolScanBtn',
    btnLabel: 'DOL scan',
    btnTitle: 'DOL Model on many assets: each asset’s draw on liquidity, manipulation legs, IFVGs, armed first-FVG entries, trades in progress, TP / SL and each asset’s record; auto refresh and alerts',
    onClass: 'dol-on',
    defaultTf: 5 * M,
    bars: 3000,
    alertName: 'DOL scan',
    tfOk: (tf) => tf <= 15 * M,
    shows: shows([
      ['setup', 'Setup building, armed or in trade', (h) => h.rank >= 5],
      ['armed', 'Armed or in trade', (h) => h.rank >= 6],
    ]),
    note: () => {
      const p = loadDolModelUi().p;
      return `Your DOL Model settings apply (right-click the DOL Model button). A scan sees one market at a time, so there is no SMT peer: SMT ${p.smt === 'off' ? 'is off' : 'counts as a bonus only'} here. New York AM session: meant for US index / metal futures and FX. Built for 1m–15m. Closed bars only; nothing is traded.`;
    },
    run: (bars: CrtBar[]) => dolScanBars(bars, loadDolModelUi().p),
  });
}

/** AMT Grade (value-area reversals graded A+ / A / B / C) on many markets. */
export function mountAmtGradeScan(ctx: { app: OrderflowApp }): void {
  const { app } = ctx;
  mountIndicatorScan({
    app,
    key: 'amt-grade-scan',
    storeKey: 'trademax.amtGradeScan.v1',
    title: '🔎 AMT Grade scan — failed auctions at the previous value area · initiative trigger · A+ / A / B / C',
    anchorBtnId: 'amtGradeBtn',
    btnId: 'amtGradeScanBtn',
    btnLabel: 'AMT Grade scan',
    btnTitle: 'AMT Grade on many assets: markets holding at or failing beyond the previous session’s value area, graded trades in progress, TP / SL and each asset’s record; auto refresh and alerts',
    onClass: 'ag-on',
    defaultTf: 5 * M,
    bars: 3000,
    alertName: 'AMT Grade scan',
    tfOk: (tf) => tf <= 15 * M,
    shows: shows([
      ['edge', 'At the edge, failed auction or in trade', (h) => h.rank >= 5],
      ['fa', 'Failed auction or in trade', (h) => h.rank >= 6],
    ]),
    note: () => {
      const p = loadAmtGradeUi().p;
      return `Your AMT Grade settings apply (lowest grade ${p.minGrade}, 1:${p.rr}, ${p.session === 'ny' ? 'New York cash session' : 'UTC day'}; right-click the AMT Grade button). Candle history has no footprint: the delta is estimated from each candle (exact where the feed gives taker volume), so the trigger grades are weaker than on a live footprint chart. Built for 1m–5m. Closed bars only; nothing is traded.`;
    },
    run: (bars: CrtBar[]) => amtGradeScanBars(bars, loadAmtGradeUi().p),
  });
}

/** Hurst Rotation (persistent trend · rotation · 5-bar breakout) on many markets. */
export function mountHurstRotationScan(ctx: { app: OrderflowApp }): void {
  const { app } = ctx;
  mountIndicatorScan({
    app,
    key: 'hurst-rotation-scan',
    storeKey: 'trademax.hurstRotationScan.v1',
    title: '🔎 Hurst Rotation scan — Hurst > 50 · autocorrelation ≤ −0.1 · 5-bar breakout · ATR exits',
    anchorBtnId: 'hurstRotationBtn',
    btnId: 'hurstRotationScanBtn',
    btnLabel: 'Hurst Rotation scan',
    btnTitle: 'Hurst Rotation on many assets: markets in a persistent trend with a rotation inside (waiting for the 5-bar breakout), fresh breakouts, trades in progress, TP / trailing stop hits and each asset’s record; auto refresh and alerts',
    onClass: 'hr-on',
    defaultTf: 15 * M,
    bars: 3000,
    alertName: 'Hurst Rotation scan',
    tfOk: (tf) => tf >= 5 * M && tf <= 4 * HOUR,
    shows: shows([
      ['setup', 'Persistent + rotation, or in trade', (h) => h.rank >= 5],
      ['trade', 'In trade', (h) => h.rank >= 7],
    ]),
    note: () => {
      const p = loadHurstRotationUi().p;
      return `Your Hurst Rotation settings apply (Hurst > ${p.hurstMin} over ${p.hurstLen} bars, autocorrelation lag ${p.acLag} over ${p.acLen} bars ≤ ${p.acMax}, close beyond the previous ${p.brkLen}-bar ${p.sides === 'short' ? 'low' : p.sides === 'long' ? 'high' : 'high / low'}, target ${p.tpAtr} ATR, ${p.trail ? 'trailing ' : ''}stop ${p.slAtr} ATR; right-click the Hurst Rotation button). Built for 15m (works 5m–4h), any market. Closed bars only; nothing is traded.`;
    },
    run: (bars: CrtBar[]) => hurstRotationScanBars(bars, loadHurstRotationUi().p),
  });
}

/** P·b·D Ranges scan: confirmed zones (range trades at the edges), breakouts waiting for the pullback / confirmation, trades. */
export function mountPbdRangesScan(ctx: { app: OrderflowApp }): void {
  const { app } = ctx;
  mountIndicatorScan({
    app,
    key: 'pbd-ranges-scan',
    storeKey: 'trademax.pbdRangesScan.v1',
    title: '🔎 P·b·D Ranges scan — 3-touch zones · range trades · confirmed breakouts · false breaks · RR ≥ 3',
    anchorBtnId: 'pbdRangesBtn',
    btnId: 'pbdRangesScanBtn',
    btnLabel: 'P·b·D Ranges scan',
    btnTitle: 'P·b·D Ranges on many assets: confirmed zones with price inside (range trades at the edges), zones broken and pulled back (waiting for the confirmation close), trades in progress, TP / SL hits and each asset’s record; auto refresh and alerts',
    onClass: 'pbd-on',
    defaultTf: 15 * M,
    bars: 3000,
    alertName: 'PbD Ranges scan',
    tfOk: (tf) => tf >= 5 * M && tf <= 4 * HOUR,
    shows: shows([
      ['setup', 'Zone, breakout or in trade', (h) => h.rank >= 5],
      ['armed', 'Breakout pulled back, or in trade', (h) => h.rank >= 6],
      ['trade', 'In trade', (h) => h.rank >= 7],
    ]),
    note: () => {
      const p = loadPbdRangesUi().p;
      return `Your P·b·D Ranges settings apply (≥ ${p.minBars} bars within ${p.maxWidthAtr} ATR, ${p.touches} touches, RR ≥ ${p.minRr} for breakouts / false breaks and ≥ ${p.minRrRange} for range trades, entries ${String(Math.floor(p.tradeFrom / 60)).padStart(2, '0')}:00–${String(Math.floor(p.tradeTo / 60)).padStart(2, '0')}:00 ${p.tz}, a break after ${p.maxLossesDay} losses a day; right-click the P·b·D Ranges button). Built for 15m (works 5m–4h), any market. Closed bars only; nothing is traded.`;
    },
    run: (bars: CrtBar[]) => pbdRangesScanBars(bars, loadPbdRangesUi().p),
  });
}

/** Reopen Scalp scan: markets about to reopen after the daily break, inside the reopen window, in a scalp, just done. */
export function mountReopenScalpScan(ctx: { app: OrderflowApp }): void {
  const { app } = ctx;
  mountIndicatorScan({
    app,
    key: 'reopen-scalp-scan',
    storeKey: 'trademax.reopenScalpScan.v1',
    title: '🔎 Reopen Scalp scan — 18:00 New York reopen · first tick travel · add · flip · exit all',
    anchorBtnId: 'reopenScalpBtn',
    btnId: 'reopenScalpScanBtn',
    btnLabel: 'Reopen Scalp scan',
    btnTitle: 'Reopen Scalp on many assets (built for gold): the reopen coming up after the daily break, the reopen window waiting for tick travel, scalps in progress, today’s result and each asset’s record; auto refresh and alerts',
    onClass: 'rs-on',
    defaultTf: M,
    bars: 3000,
    alertName: 'Reopen Scalp scan',
    tfOk: (tf) => tf <= M,
    shows: shows([
      ['setup', 'Reopen coming, window open or in trade', (h) => h.rank >= 5],
      ['armed', 'Window open or in trade', (h) => h.rank >= 6],
      ['trade', 'In trade', (h) => h.rank >= 7],
    ]),
    note: () => {
      const p = loadReopenScalpUi().p;
      return `Your Reopen Scalp settings apply (reopen ${String(Math.floor(p.openMin / 60)).padStart(2, '0')}:${String(p.openMin % 60).padStart(2, '0')} ${p.tz}${p.needBreak ? ` after a ${p.breakMin}-min break` : ''}, ${p.triggerTicks} ticks of travel to enter, cut ${p.cutTicks}, add every ${p.addTicks}, exit on ${p.giveTicks} back or ${p.maxHoldSec} s, tick size ${p.tickSize}; right-click the Reopen Scalp button). Built for gold; the tick sizes only fit markets priced like it. 1-minute candles: the path inside the reopen minute is a guess. Closed bars only; nothing is traded.`;
    },
    run: (bars: CrtBar[]) => reopenScalpScanBars(bars, loadReopenScalpUi().p),
  });
}

/** Step NR4 scan: compressions waiting for the breakout, fresh breakouts, trades riding the volatility trail. */
export function mountStepNr4Scan(ctx: { app: OrderflowApp }): void {
  const { app } = ctx;
  mountIndicatorScan({
    app,
    key: 'step-nr4-scan',
    storeKey: 'trademax.stepNr4Scan.v1',
    title: '🔎 Step NR4 scan — 4 shrinking candles · one-and-done breakout · volatility trail · scale-outs',
    anchorBtnId: 'stepNr4Btn',
    btnId: 'stepNr4ScanBtn',
    btnLabel: 'Step NR4 scan',
    btnTitle: 'Step NR4 on many assets (built for ES / NQ, 1-hour): compressions forming, buy-stop / sell-stop levels armed, breakouts in progress, TP / SL hits and each asset’s record; auto refresh and alerts',
    onClass: 'sn-on',
    defaultTf: HOUR,
    bars: 3000,
    alertName: 'Step NR4 scan',
    tfOk: (tf) => tf >= 5 * M && tf <= 24 * HOUR,
    shows: shows([
      ['setup', 'Compression forming, armed or in trade', (h) => h.rank >= 5],
      ['armed', 'Levels armed, or in trade', (h) => h.rank >= 6],
      ['trade', 'In trade', (h) => h.rank >= 7],
    ]),
    note: () => {
      const p = loadStepNr4Ui().p;
      return `Your Step NR4 settings apply (${p.steps} candles each ${p.strict ? 'smaller than' : 'no larger than'} the one before, entry ${p.entryTicks} tick(s) of ${p.tickSize} beyond the last one, levels expire after ${p.expiryBars} bars, ${p.onePerDay ? 'one trade a day, ' : ''}trail ${p.trailAtr} × ATR(${p.atrLen}), pieces at ${p.scale1R}R / ${p.scale2R}R; right-click the Step NR4 button). Built for ES / NQ on 1h; the tick size must fit the market. Closed bars only; nothing is traded.`;
    },
    run: (bars: CrtBar[]) => stepNr4ScanBars(bars, loadStepNr4Ui().p),
  });
}

/** OF Fib Entry scan: ★ order-flow zones waiting for the tap of 1, stop orders working, trades open, TP / SL hits. */
export function mountOfFibScan(ctx: { app: OrderflowApp }): void {
  const { app } = ctx;
  mountIndicatorScan({
    app,
    key: 'of-fib-scan',
    storeKey: 'trademax.ofFibScan.v1',
    title: '🔎 OF Fib Entry scan — ★ order-flow zone · tap of 1 · stop at 1.618 · step down · target the high / low of day',
    anchorBtnId: 'ofFibBtn',
    btnId: 'ofFibScanBtn',
    btnLabel: 'OF Fib scan',
    btnTitle: 'OF Fib Entry on many assets (built for ES / NQ, 1–5 min): ★ zones waiting for the tap, stop orders working, trades open, TP / SL hits and each asset’s record; auto refresh and alerts. Scan candles have no footprint: zones come from candle volume spread over the range (the chart uses real bid / ask at price).',
    onClass: 'of-on',
    defaultTf: M,
    bars: 3000,
    alertName: 'OF Fib Entry scan',
    tfOk: (tf) => tf >= M && tf <= 15 * M,
    shows: shows([
      ['setup', '★ zone waiting, order working or in trade', (h) => h.rank >= 5],
      ['armed', 'Order working, or in trade', (h) => h.rank >= 6],
      ['trade', 'In trade', (h) => h.rank >= 7],
    ]),
    note: () => {
      const p = loadOfFibUi().p;
      return `Your OF Fib Entry settings apply (${p.source === 'manual' ? 'manual zones' : `${p.source} zones: ≥ ${p.strengthMult}× the neighbour median, ★ at ${p.minRatio}× the nearby zones`}, Fib ${p.levels.join(' / ')}, stop at 1.618 after the tap, step gap ${p.stepGap}, ${p.useSession ? `taps ${p.sessStart}–${p.sessEnd} ${p.tz}, ` : ''}target ${p.tpMode}; right-click the OF Fib Entry button). Zones here are estimated from candle volume; the tick size must fit the market (0 = automatic). Closed bars only; nothing is traded.`;
    },
    run: (bars: CrtBar[], symbol: string) => ofFibScanBars(bars, loadOfFibUi().p, symbol),
  });
}
