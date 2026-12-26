/**
 * ADX ORB, Intraday ORB, VWAP ORB, EMA ORB and ORB 2R on the chart — Indicators & Strategies → Opening range & session. All draw
 * src/indicators/orbBreak.ts (the user's scripts): each session's range, entries, stop / target lines and a
 * status table.
 *
 * Usage (main.ts): mountOrbBreaks({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { Trade } from '../indicators/barTools';
import { ADX_ORB_DEFAULTS, type AdxOrbParams, EMA_ORB_DEFAULTS, type EmaOrbParams, INTRADAY_ORB_DEFAULTS, type IntradayOrbParams, ORB_2R_DEFAULTS, type Orb2rParams, type OrbBreakParams, orbBreakProblem, type OrbBreakResult, orbBreakState, runOrbBreak, VWAP_ORB_DEFAULTS, type VwapOrbParams } from '../indicators/orbBreak';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartView } from './chart';
import { chartTool, closedBars, curve, drawNotice, drawTable, hLine, inPlot, pick, toBar, toolCache, type ToolField, type ToolGroups, tradeMarks, tradeOutText, tradePanel, tradeText, viewOf } from './chartTool';
import { dirOf } from './perfPanel';
import { chartVolume, VOLUME_SOURCES, type VolumeSource } from './sourceCandles';

interface View {
  enabled: boolean;
  table: boolean;
  aIn: boolean;
  aOut: boolean;
  cBull: string;
  cBear: string;
  cRange: string;
}
export type AdxOrbUi = AdxOrbParams & View;
export type IntradayOrbUi = IntradayOrbParams & View;
export type VwapOrbUi = VwapOrbParams & View & { src: VolumeSource; custom: string; cVwap: string };
const VIEW: View = { enabled: false, table: true, aIn: true, aOut: true, cBull: '#26a69a', cBear: '#ef5350', cRange: '#42a5f5' };
export const ADX_ORB_UI: AdxOrbUi = { ...ADX_ORB_DEFAULTS, ...VIEW };
export const INTRADAY_ORB_UI: IntradayOrbUi = { ...INTRADAY_ORB_DEFAULTS, ...VIEW, cRange: '#ab47bc' };

export const VWAP_ORB_UI: VwapOrbUi = { ...VWAP_ORB_DEFAULTS, ...VIEW, src: 'auto', custom: 'binance:XAUUSDT', cRange: '#ffa726', cVwap: '#2962ff' };
export type EmaOrbUi = EmaOrbParams & View & { cEma: string };
export const EMA_ORB_UI: EmaOrbUi = { ...EMA_ORB_DEFAULTS, ...VIEW, cRange: '#26c6da', cEma: '#ffb300' };
export type Orb2rUi = Orb2rParams & View;
export const ORB_2R_UI: Orb2rUi = { ...ORB_2R_DEFAULTS, ...VIEW, cRange: '#2962ff' };

type Shared = View & Pick<OrbBreakParams, 'from' | 'minutes' | 'rr' | 'perDay'>;
const RANGE: ToolField<Shared>[] = [{ k: 'from', label: 'From', type: 'time' }, { k: 'minutes', label: 'Minutes', num: [1, 390, 1] }];
const RULES: ToolField<Shared>[] = [{ k: 'rr', label: 'Target × risk', num: [0.1, 100, 'any'] }, { k: 'perDay', label: 'Entries a day (0 = no limit)', num: [0, 100, 1] }];
const LOOK: ToolField<Shared>[] = [{ k: 'aIn', label: 'Alert on entries', type: 'check' }, { k: 'aOut', label: 'on exits', type: 'check' }, { k: 'table', label: 'Status table', type: 'check' }, { k: 'cBull', label: 'Bull', type: 'color' }, { k: 'cBear', label: 'Bear', type: 'color' }, { k: 'cRange', label: 'Range', type: 'color' }];
const HOURS: ToolField<Shared & IntradayOrbParams>[] = [{ k: 'hours', label: 'Only between these times', type: 'check' }, { k: 'first', label: 'First', type: 'time' }, { k: 'last', label: 'Last before', type: 'time' }, { k: 'flat', label: 'Close everything at', type: 'time' }];
export const ADX_ORB_GROUPS: ToolGroups<AdxOrbUi> = [
  ['Opening range (New York time)', RANGE],
  ['Rules', [{ k: 'adxLen', label: 'ADX length', num: [2, 200, 1] }, { k: 'adxMin', label: 'ADX above', num: [0, 100, 'any'] }, ...RULES]],
  ['Alerts and view', LOOK],
];
export const INTRADAY_ORB_GROUPS: ToolGroups<IntradayOrbUi> = [
  ['Opening range (New York time)', RANGE],
  ['Entry hours (New York time)', HOURS],
  ['Rules', RULES],
  ['Alerts and view', LOOK],
];
export const VWAP_ORB_GROUPS: ToolGroups<VwapOrbUi> = [
  ['Opening range (New York time)', RANGE],
  ['Entry hours (New York time)', HOURS],
  ['Rules', [{ k: 'vwapFrom', label: 'VWAP starts at', type: 'time' }, ...RULES]],
  ['Volume data', [{ k: 'src', label: 'Source', options: VOLUME_SOURCES }, { k: 'custom', label: 'Custom source', type: 'market' }]],
  ['Alerts and view', [...LOOK, { k: 'cVwap', label: 'VWAP', type: 'color' }]],
];
export const EMA_ORB_GROUPS: ToolGroups<EmaOrbUi> = [
  ['Opening range (New York time)', RANGE],
  ['Entry hours (New York time)', HOURS],
  ['Rules', [{ k: 'emaLen', label: 'EMA length', num: [2, 400, 1] }, ...RULES]],
  ['Alerts and view', [...LOOK, { k: 'cEma', label: 'EMA', type: 'color' }]],
];
export const ORB_2R_GROUPS: ToolGroups<Orb2rUi> = [
  ['Opening range (New York time)', RANGE],
  ['Entry hours (New York time, at the candle\'s close)', HOURS.map((f) => (f.k === 'last' ? { ...f, label: 'Last' } : f))],
  ['Rules', RULES],
  ['Alerts and view', LOOK],
];
export const orbBreakAlertText = (name: string, t: Trade, sym: string, f: (v: number) => string, adx?: number): string =>
  tradeText(name, t, sym, f, `opening range breakout${adx === undefined ? '' : ` · ADX ${adx.toFixed(0)}`}`);
/** Win rate at which a target of `rr` × risk earns nothing, in %. */
export const evenRate = (rr: number): number => 100 / (1 + rr);

type Tool = { id: string; name: string; icon: string; tip: string; note: string };
const ALWAYS = 'Stop at the other side of the range. One trade at a time. No spread or commission in the record. Closed bars only; nothing is traded, not advice.';

export function mountOrbBreaks(ctx: { app: OrderflowApp; chart: ChartView }): void {
  mount<AdxOrbParams, AdxOrbUi>(ctx, {
    id: 'adx-orb', name: 'ADX ORB', icon: '🌅',
    tip: 'opening range breakout, taken only while the ADX shows a strong trend.',
    note: `The first close beyond the opening range with the ADX above its limit enters, once long and once short a session (18:00 to 18:00 New York). The default target is half the risk, so it needs about 67 % winners just to break even. There is no closing time, so a trade can stay open overnight. ${ALWAYS}`,
  }, ADX_ORB_DEFAULTS, ADX_ORB_UI, ADX_ORB_GROUPS);
  mount<IntradayOrbParams, IntradayOrbUi>(ctx, {
    id: 'intraday-orb', name: 'Intraday ORB', icon: '🏙️',
    tip: 'opening range breakout inside set hours, closed the same day.',
    note: `The first close beyond the opening range inside the entry hours enters, once long and once short a session. Target 1.25 × the risk by default. What is still open at the closing time is closed at that bar's close. ${ALWAYS}`,
  }, INTRADAY_ORB_DEFAULTS, INTRADAY_ORB_UI, INTRADAY_ORB_GROUPS);
  mount<VwapOrbParams, VwapOrbUi>(ctx, {
    id: 'vwap-orb', name: 'VWAP ORB', icon: '⛵',
    tip: '10-minute opening range breakout on the right side of the session VWAP, closed the same day.',
    note: `The first close beyond the opening range that is also beyond the VWAP (above it for longs, below it for shorts) enters, once long and once short a session. Target 1 × the risk by default. What is still open at the closing time is closed at that bar's close. The VWAP needs real volume: feeds without it borrow it from another market. ${ALWAYS}`,
  }, VWAP_ORB_DEFAULTS, VWAP_ORB_UI, VWAP_ORB_GROUPS);
  mount<EmaOrbParams, EmaOrbUi>(ctx, {
    id: 'ema-orb', name: 'EMA ORB', icon: '🎯',
    tip: 'opening range breakout on the right side of the 50 EMA, with a far target.',
    note: `The first close beyond the opening range that is also beyond the EMA (above it for longs, below it for shorts) enters, once long and once short a session. The default target of 10 × the risk is rarely reached in a day: most trades end at the stop or at the closing time. ${ALWAYS}`,
  }, EMA_ORB_DEFAULTS, EMA_ORB_UI, EMA_ORB_GROUPS);
  mount<Orb2rParams, Orb2rUi>(ctx, {
    id: 'orb-2r', name: 'ORB 2R', icon: '🥈',
    tip: 'opening range breakout that can enter again on every fresh break, target 2 × the risk, closed the same day.',
    note: `A close beyond the opening range enters when the close before it was still inside. After a trade ends, the next fresh break can enter again, so a choppy day can bring several losses in a row: set a daily limit if you want fewer. Monday to Friday only. Target 2 × the risk by default. What is still open at the closing time is closed at that bar's close. ${ALWAYS}`,
  }, ORB_2R_DEFAULTS, ORB_2R_UI, ORB_2R_GROUPS);
}

function mount<P extends OrbBreakParams & object, S extends P & View>({ app, chart }: { app: OrderflowApp; chart: ChartView }, o: Tool, defaults: P, ui: S, groups: ToolGroups<S>): void {
  const { id, name } = o, title = name.toUpperCase();
  const S = chartTool<S>({ app, ...o, defaults: ui, groups, perf: true });
  const run = toolCache<OrbBreakResult>(app);
  const vol = 'src' in ui ? chartVolume(app) : undefined;
  let fmtP = String as (v: number) => string;
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const p = pick<P>(S, defaults);
    const tf = app.cfg.timeframeMs || 60_000;
    const problem = orbBreakProblem(p, tf);
    if (problem) return drawNotice(g, tr, id, `${name}: ${problem}`);
    const v = S as unknown as Partial<VwapOrbUi & EmaOrbUi>;
    const vb = vol?.(v.src!, v.custom!);
    if (vb?.note) drawNotice(g, tr, id, `${name}: ${vb.note}`);
    const cb = vol ? (vb?.bars.length ? { key: vb.key, bars: () => vb.bars.map(toBar) } : undefined) : closedBars(app);
    if (!cb) return;
    const { bars, res } = run(`${JSON.stringify(p)}|${tf}|${cb.key}`, cb.bars, (b) => runOrbBreak(b, p, tf), (r, b, li) => {
      const sym = app.feed?.symbol ?? '';
      // An exit and the opposite entry can fall on the same bar.
      for (const t of r.trades.slice(-2)) {
        if (S.aOut && t.exitI === li) app.pushEvent({ ts: Date.now(), level: 'info', text: tradeOutText(name, t, sym, fmtP(b[li].c)) });
        if (S.aIn && t.i === li) app.pushEvent({ ts: Date.now(), level: 'signal', text: orbBreakAlertText(name, t, sym, fmtP, r.adx[li]) + dirSuffix(dirOf(id), t) });
      }
    });
    const li = bars.length - 1;
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      for (const d of res.days) for (const v of [d.hi, d.lo]) hLine(g, tr, w.X(d.from), w.X(d.to), v, S.cRange);
      if (v.cEma) curve(g, tr, w, res.ema, v.cEma, 1.5);
      if (v.cVwap) curve(g, tr, w, res.vwap, v.cVwap, 2);
      tradeMarks(g, tr, w, id, res.trades, bars, S.cBull, S.cBear);
    });
    if (S.table) {
      const s = orbBreakState(bars, res, p, tf), t = res.trades[res.trades.length - 1];
      const now = t && t.exitI === undefined ? t : undefined;
      drawTable(g, tr, id, title, [
        ['Range high', s.day ? fmtP(s.day.hi) : 'n/a', S.cBull],
        ['Range low', s.day ? fmtP(s.day.lo) : 'n/a', S.cBear],
        ...(p.adxMin === undefined ? [] : [[`ADX ${p.adxLen}`, Number.isFinite(s.adx) ? `${s.adx.toFixed(1)} (needs ${p.adxMin})` : 'n/a', s.adx > p.adxMin ? S.cBull : '#ffffff'] as const]),
        ...(p.vwapFrom === undefined ? [] : [['VWAP', Number.isFinite(res.vwap[li]) ? fmtP(res.vwap[li]) : 'n/a', v.cVwap!] as const]),
        ...(p.emaLen === undefined ? [] : [[`EMA ${p.emaLen}`, Number.isFinite(res.ema[li]) ? fmtP(res.ema[li]) : 'n/a', v.cEma!] as const]),
        ['Open trade', now ? (now.dir === 1 ? 'Long' : 'Short') : 'Flat', now ? (now.dir === 1 ? S.cBull : S.cBear) : undefined],
        now ? ['Stop / target', `${fmtP(now.stop)} / ${fmtP(now.target)}`] : ['Now', s.text],
      ]);
    }
    const timed = res.trades.filter((t) => t.timed).length;
    // With a closing time the results are not only full wins and losses, so no single win rate breaks even.
    tradePanel(g, tr, app, id, title, res, bars, res.trades, () => S.enabled, [p.flat === undefined ? ['NEEDS TO BREAK EVEN', `${evenRate(p.rr).toFixed(0)}% wins`] : ['CLOSED BY TIME', String(timed)]]);
  };
}
