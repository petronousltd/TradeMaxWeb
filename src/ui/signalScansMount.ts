/**
 * Multi-asset alert scanners for the chart strategies that draw trades from closed candles: DRT, NY 9AM FVG, 9:30 ORB,
 * 5-Step OTE, Session IFVG, 1m HA Doji, Double RSI, CDX, Alchemist SMC and Trading Alchemy. Each is the generic
 * scanner window (src/ui/indicatorScanMount.ts: feeds picker, All markets, Auto refresh / Continuous, alerts, the
 * Notifications panel's Strategy scanners entry) running the strategy's SAME engine with its saved settings (the
 * indicator's own settings window), turned into a row by src/indicators/tradeScan.ts: in trade › limit waiting ›
 * just closed at TP / SL, with entry / SL / TP / R:R and the market's record. Alerts "<Strategy> scan · …" count as
 * the strategy in Tools → Notifications (src/notify/rules.ts), once per setup per stage.
 * The strategies' older "scan" windows stay as they were (chart feed only, the settings shared with the chart).
 * Closed bars only; signals only — nothing is traded.
 *
 * Usage (main.ts, after the strategies' own mounts): mountSignalScans({ app });
 */
import type { OrderflowApp } from '../app';
import { HOUR, TIMEFRAMES } from '../core/timeframes';
import type { CrtBar } from '../indicators/crt';
import type { ScanHit } from '../indicators/crtIrlScan';
import { runAlchemist } from '../indicators/alchemist';
import { cdxBias, htfBiasAt, runCdx } from '../indicators/cdx';
import { runDoubleRsi } from '../indicators/doubleRsi';
import { runFiveStepOte } from '../indicators/fiveStepOte';
import { runHaDoji } from '../indicators/haDoji';
import { DEFAULT_ORB, runOrb } from '../indicators/nyOrbFvg';
import { runOrb930 } from '../indicators/orb930';
import { runSessionIfvg } from '../indicators/sessionIfvg';
import { runAlchemy } from '../indicators/tradingAlchemy';
import { alchemistScanTrades, alchemyScanTrades, cdxScanTrades, drsiScanTrades, drtScanTrades, hdScanTrades, orbScanTrades, oteScanTrades, ScanTrade, sliScanTrades, tradesScanHit } from '../indicators/tradeScan';
import { loadAlchemyUi } from './alchemyMount';
import { cdxParamsOf, loadCdxSettings } from './cdxMount';
import { doubleRsiParams } from './doubleRsiMount';
import { DRT_UI_DEFAULTS, drtRun, type DrtSettings } from './drtMount';
import { loadOte5 } from './fiveStepOteMount';
import { loadHd } from './haDojiMount';
import { mountIndicatorScan } from './indicatorScanMount';
import { loadOrb930 } from './orb930Mount';
import { tfShort } from './poiCisdMount';
import { loadSli } from './sessionIfvgMount';

const M = 60_000;

/** DRT: the chart's saved settings (trademax.drt.v1), as drtMount reads them. */
function loadDrt(): DrtSettings {
  try {
    return { ...DRT_UI_DEFAULTS, ...(JSON.parse(localStorage.getItem('trademax.drt.v1') ?? '{}') as Partial<DrtSettings>) };
  } catch {
    return { ...DRT_UI_DEFAULTS };
  }
}
/** NY 9AM FVG: the bounce rule from trademax.nyOrb.v1, as casperMount reads it. */
function nyOrbBounce(): boolean {
  try {
    return (JSON.parse(localStorage.getItem('trademax.nyOrb.v1') ?? '{}') as { bounce?: boolean }).bounce ?? true;
  } catch {
    return true;
  }
}

/** Row of a trade list at the last closed bar (exits within 15 minutes / 3 bars still show). */
const hitOf = (trades: ScanTrade[], bars: readonly CrtBar[], tf: number): ScanHit =>
  tradesScanHit(trades, { lastT: bars[bars.length - 1]?.t ?? 0, tfMs: tf, price: bars[bars.length - 1]?.c ?? NaN, recentBars: Math.max(3, Math.ceil((15 * M) / tf)) });

/** Show choices: live setups by stage and side. */
const SHOWS = (): Array<[string, string, (h: ScanHit) => boolean]> => [
  ['limit', 'Limit waiting or in trade', (h) => h.rank >= 5],
  ['trade', 'In trade', (h) => h.rank >= 7],
  ['long', 'Long setups (live)', (h) => h.dir === 1 && h.rank >= 4],
  ['short', 'Short setups (live)', (h) => h.dir === -1 && h.rank >= 4],
];

interface Def {
  key: string;
  name: string;
  title: string;
  anchor: string;
  onClass: string;
  defaultTf: () => number;
  bars: number;
  tfOk: (tf: number) => boolean;
  settingsHint: string;
  run: (bars: CrtBar[], symbol: string, tf: number, ext?: Record<number, CrtBar[]>) => ScanHit;
  htf?: () => Array<{ tf: number; count: number }>;
}

const DEFS: Def[] = [
  {
    key: 'drt-alert-scan',
    name: 'DRT',
    title: 'DRT dealing-range trades',
    anchor: 'drtChartBtn',
    onClass: 'drt-on',
    defaultTf: () => loadDrt().tf,
    bars: 1500,
    tfOk: (tf) => tf >= M,
    settingsHint: 'the DRT scan window (right-click DRT on chart)',
    run: (bars, _s, tf) => hitOf(drtScanTrades(drtRun(bars, loadDrt()), bars), bars, tf),
  },
  {
    key: 'ny-orb-alert-scan',
    name: 'NY 9AM FVG',
    title: 'NY 9AM range + FVG scalp',
    anchor: 'nyOrbChartBtn',
    onClass: 'no-on',
    defaultTf: () => M,
    bars: 2500,
    tfOk: (tf) => tf === M,
    settingsHint: 'the NY 9AM FVG window (right-click its chart button)',
    run: (bars, _s, tf) => hitOf(orbScanTrades(runOrb(bars, { ...DEFAULT_ORB, bounce: nyOrbBounce() }), bars), bars, tf),
  },
  {
    key: 'orb930-alert-scan',
    name: '9:30 ORB',
    title: '9:30 Opening Range (FVG break → dig → engulfing)',
    anchor: 'orb930ChartBtn',
    onClass: 'or-on',
    defaultTf: () => M,
    bars: 2500,
    tfOk: (tf) => tf <= 5 * M,
    settingsHint: 'the 9:30 ORB window (right-click its chart button)',
    run: (bars, _s, tf) => hitOf(orbScanTrades(runOrb930(bars, loadOrb930().p), bars), bars, tf),
  },
  {
    key: 'ote5-alert-scan',
    name: '5-Step OTE',
    title: '5-Step OTE (imbalance → sweep → BOS → OTE)',
    anchor: 'ote5ChartBtn',
    onClass: 'o5-on',
    defaultTf: () => loadOte5().scanTf,
    bars: 2000,
    tfOk: (tf) => tf >= M && tf <= 4 * HOUR,
    settingsHint: 'the 5-Step OTE window (right-click its chart button)',
    run: (bars, _s, tf) => hitOf(oteScanTrades(runFiveStepOte(bars, loadOte5().p), bars), bars, tf),
  },
  {
    key: 'sli-alert-scan',
    name: 'Session IFVG',
    title: 'Session Liquidity IFVG (Asia sweep → IFVG)',
    anchor: 'sliChartBtn',
    onClass: 'sl-on',
    defaultTf: () => loadSli().scanTf,
    bars: 2500,
    tfOk: (tf) => tf >= M && tf <= 15 * M,
    settingsHint: 'the Session IFVG window (right-click its chart button)',
    run: (bars, _s, tf) => hitOf(sliScanTrades(runSessionIfvg(bars, loadSli().p), bars), bars, tf),
  },
  {
    key: 'hadoji-alert-scan',
    name: 'HA Doji',
    title: '1m Heikin-Ashi Doji scalper',
    anchor: 'hdChartBtn',
    onClass: 'hd-on',
    defaultTf: () => loadHd().scanTf,
    bars: 2000,
    tfOk: (tf) => tf >= M && tf <= 5 * M,
    settingsHint: 'the HA Doji window (right-click its chart button)',
    run: (bars, _s, tf) => hitOf(hdScanTrades(runHaDoji(bars, loadHd().p), bars), bars, tf),
  },
  {
    key: 'double-rsi-alert-scan',
    name: 'Double RSI',
    title: 'Double RSI pullback trades',
    anchor: 'drsiBtn',
    onClass: 'drsi-on',
    defaultTf: () => 15 * M,
    bars: 2000,
    tfOk: (tf) => tf >= M,
    settingsHint: 'the Double RSI pane inputs and its settings window (right-click Double RSI)',
    run: (bars, _s, tf) => hitOf(drsiScanTrades(runDoubleRsi(bars, doubleRsiParams()), bars), bars, tf),
  },
  {
    key: 'cdx-alert-scan',
    name: 'CDX',
    title: 'CDX trend trades (signals, OTE limits)',
    anchor: 'cdxChartBtn',
    onClass: 'cdx-on',
    defaultTf: () => 15 * M,
    bars: 1500,
    tfOk: (tf) => tf >= M,
    settingsHint: 'the CDX settings window (right-click CDX on chart)',
    htf: () => {
      const s = loadCdxSettings();
      return s.structAlign && s.structTF ? [{ tf: s.structTF, count: 400 }] : [];
    },
    run: (bars, _s, tf, ext) => {
      const s = loadCdxSettings();
      const hb = s.structAlign && s.structTF ? ext?.[s.structTF] : undefined;
      const hbias = hb?.length ? cdxBias(hb) : undefined;
      const res = runCdx(bars, cdxParamsOf(s), { tfMs: tf, structBiasAt: hb && hbias ? (t) => htfBiasAt(hb, hbias, t) : undefined });
      return hitOf(cdxScanTrades(res, bars), bars, tf);
    },
  },
  {
    key: 'alchemist-alert-scan',
    name: 'Alchemist',
    title: 'Alchemist SMC (POI → sweep → shift → entry)',
    anchor: 'alxSmcBtn',
    onClass: 'alx-on',
    defaultTf: () => 15 * M,
    bars: 3000,
    tfOk: (tf) => tf >= M && tf < loadAlchemyUi().q.htfMs,
    settingsHint: 'the Alchemy settings (⚙️ Settings next to Alchemist SMC)',
    run: (bars, _s, tf) => hitOf(alchemistScanTrades(runAlchemist(bars, loadAlchemyUi().q), bars), bars, tf),
  },
  {
    key: 'alchemy-alert-scan',
    name: 'Alchemy',
    title: 'Trading Alchemy strategy (the family picked in its settings)',
    anchor: 'alxStratBtn',
    onClass: 'alx-on',
    defaultTf: () => HOUR,
    bars: 2000,
    tfOk: (tf) => tf >= M,
    settingsHint: 'the Alchemy strategies window (⚙️ Settings next to Alchemy strategies)',
    run: (bars, _s, tf) => {
      const ui = loadAlchemyUi();
      const res = runAlchemy(ui.fam, { time: bars.map((b) => b.t), open: bars.map((b) => b.o), high: bars.map((b) => b.h), low: bars.map((b) => b.l), close: bars.map((b) => b.c) }, ui.p);
      return hitOf(alchemyScanTrades(res, bars), bars, tf);
    },
  },
];

/** The alert names the scanners write ("<Strategy> scan"), for the tests and the rules. */
export const SIGNAL_SCAN_ALERTS = DEFS.map((d) => `${d.name} scan`);

export function mountSignalScans(ctx: { app: OrderflowApp }): void {
  for (const d of DEFS) {
    // The strategy's ribbon button may be missing (a build without it): no scanner then.
    if (typeof document !== 'undefined' && !document.getElementById(d.anchor)) continue;
    const tfName = (tf: number) => TIMEFRAMES.find(([v]) => v === tf)?.[1] ?? tfShort(tf);
    mountIndicatorScan({
      app: ctx.app,
      key: d.key,
      storeKey: `trademax.${d.key.replace(/-alert-scan$/, '')}.alertScan.v1`,
      title: `🔔 ${d.name} alerts — ${d.title}`,
      anchorBtnId: d.anchor,
      btnId: `${d.key}Btn`,
      btnLabel: `${d.name} alerts`,
      btnTitle: `${d.name} on every market of the feeds you tick: open trades, limits waiting, fresh TP / SL with entry · SL · TP · R:R and each market's record; auto refresh and Telegram / WhatsApp / email alerts (Tools → Notifications → ${d.name})`,
      onClass: d.onClass,
      defaultTf: d.defaultTf(),
      bars: d.bars,
      alertName: `${d.name} scan`,
      tfOk: d.tfOk,
      shows: SHOWS,
      htf: d.htf,
      sortDist: (h) => (h.rank >= 7 ? -1 : h.distPct),
      note: () => `Your ${d.name} settings apply — change them in ${d.settingsHint}. Listed: in trade, a limit waiting for its fill (nearest first), or a trade that just closed at TP / SL. Alerts once per setup per stage. Closed bars only (${tfName(d.defaultTf())} by default); nothing is traded.`,
      run: d.run,
    });
  }
}
