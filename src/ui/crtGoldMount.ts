/**
 * CRT Gold on the chart — Indicators & Strategies → ICT / SMC → CRT. Draws src/indicators/crtGold.ts: the reference
 * range box of each setup, the sweep, the entry / stop / targets, the daily-EMA bias line and a dashboard. By default the
 * reference range is the chart's own previous candle (the Pine's high[1] / low[1]); a higher reference timeframe reads
 * its prior candle through the chart's higher-candle mechanism. The daily candles (for the trend bias) come the same way.
 *
 * Usage (main.ts): mountCrtGold({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { CRTG_DEFAULTS, type CrtGoldParams, type CrtGoldResult, type CrtGoldSetup, runCrtGold } from '../indicators/crtGold';
import type { CrtBar } from '../indicators/crt';
import { DAY } from '../core/timeframes';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartTransform, ChartView } from './chart';
import { chartTool, closedBars, cross, drawNotice, drawTable, hLine, HTF_OPTIONS, inPlot, note, pick, toolCache, type ToolGroups, tradePanel, viewOf, zone } from './chartTool';
import { dirFlipped, dirOf } from './perfPanel';
import { higherCandles } from './sourceCandles';

const ID = 'crt-gold', NAME = 'CRT Gold';

export type CrtgUi = CrtGoldParams & { enabled: boolean; past: number } & Record<'box' | 'levels' | 'sweep' | 'emaLine' | 'rejects' | 'table' | 'aSignal', boolean> &
  Record<'cBull' | 'cBear' | 'cOff' | 'cEma', string>;

export const CRTG_UI: CrtgUi = {
  ...CRTG_DEFAULTS, enabled: false, past: 6, box: true, levels: true, sweep: true, emaLine: true, rejects: false, table: true, aSignal: true,
  cBull: '#f4c04d', cBear: '#ff4d7d', cOff: '#808692', cEma: '#5aa9ff',
};

const REF_OPTIONS: ReadonlyArray<readonly [number, string]> = [[0, 'Previous candle (chart)'], ...HTF_OPTIONS];

export const CRTG_GROUPS: ToolGroups<CrtgUi> = [
  ['Candle Range Theory', [
    { k: 'refTf', label: 'Reference candle', options: REF_OPTIONS },
    { k: 'useQuality', label: 'Quality filter on', type: 'check' },
    { k: 'minRangeAtr', label: 'Min range (× ATR)', num: [0, 10, 'any'] },
    { k: 'maxSweep', label: 'Max sweep depth (× range)', num: [0.05, 3, 'any'] },
    { k: 'minCloseBack', label: 'Min close back inside (× range)', num: [0, 1, 'any'] },
    { k: 'slBufAtr', label: 'Stop beyond the sweep (× ATR)', num: [0, 5, 'any'] },
    { k: 'tp2Lvl', label: 'TP2 (× range)', num: [0.5, 1, 'any'] },
  ]],
  ['Daily-EMA trend bias', [
    { k: 'useBias', label: 'Bias gate on', type: 'check' },
    { k: 'emaLen', label: 'Daily EMA length', num: [1, 400, 1] },
  ]],
  ['News / volatility', [
    { k: 'useNews', label: 'Require a volume or volatility spike', type: 'check' },
    { k: 'volMult', label: 'Volume spike (× 20-SMA)', num: [1, 10, 'any'] },
    { k: 'atrMult', label: 'ATR spike (× 5-SMA of ATR)', num: [1, 10, 'any'] },
  ]],
  ['Killzones', [
    { k: 'useKill', label: 'Only in a London / NY session', type: 'check' },
    { k: 'cetOffset', label: 'Session clock offset from UTC (min)', num: [-720, 720, 1] },
  ]],
  ['Trade', [
    { k: 'side', label: 'Direction', options: [['both', 'Both'], ['long', 'Long only'], ['short', 'Short only']] },
    { k: 'minRr', label: 'Min reward : risk (to CRH/CRL)', num: [0.5, 20, 'any'] },
  ]],
  ['Alerts', [{ k: 'aSignal', label: 'New confirmed setup', type: 'check' }]],
  ['Show', [
    { k: 'box', label: 'Range boxes', type: 'check' },
    { k: 'levels', label: 'Entry, stop and targets', type: 'check' },
    { k: 'sweep', label: 'Sweep marker', type: 'check' },
    { k: 'emaLine', label: 'Daily-EMA bias line', type: 'check' },
    { k: 'rejects', label: 'Setups filtered out', type: 'check' },
    { k: 'table', label: 'Dashboard', type: 'check' },
    { k: 'past', label: 'Setups shown', num: [1, 40, 1] },
    { k: 'cBull', label: 'Long', type: 'color' },
    { k: 'cBear', label: 'Short', type: 'color' },
    { k: 'cOff', label: 'Filtered out', type: 'color' },
    { k: 'cEma', label: 'Daily EMA', type: 'color' },
  ]],
];

const filterWords = (s: CrtGoldSetup): string => {
  const bits = [s.biasOk ? 'bias' : '', s.newsOk ? (s.volSpike ? 'volume' : 'volatility') : '', s.inKill ? 'session' : ''].filter(Boolean);
  return bits.length ? bits.join(' + ') : 'no filter';
};
export const crtgEntryText = (s: CrtGoldSetup, sym: string, f: (v: number) => string): string =>
  `${NAME} · ${s.dir === 1 ? 'LONG' : 'SHORT'} ${sym} @ ${f(s.entry)} · SL ${f(s.stop)} · TP ${f(s.tp1)} / ${f(s.tp2)} / ${f(s.tp3)} · ${filterWords(s)}`;

const biasWord = (d: 1 | -1 | 0) => (d === 1 ? '▲ Bullish' : d === -1 ? '▼ Bearish' : 'Neutral');

export function mountCrtGold(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<CrtgUi>({
    app, id: ID, name: NAME, icon: '🥇', defaults: CRTG_UI, groups: CRTG_GROUPS, perf: true,
    tip: 'Candle Range Theory tuned for gold: a previous-candle liquidation sweep, filtered by a daily-EMA trend, a volume or volatility spike and the session killzones.',
    note: 'A liquidation sweep against the previous candle: for a long, this candle\'s low takes out the prior low (CRL) and the candle closes back inside the range; a short mirrors it against the prior high (CRH). By default the reference is the chart\'s own previous candle (a higher reference candle can be chosen). The setup is taken only with the daily-EMA trend (longs above it, shorts below), when the confirmation candle shows a volume spike or an ATR-volatility spike, and when the sweep falls in a London or New-York session rather than the quiet hours. Entry is the confirmation close; the stop sits beyond the sweep and the primary target is the opposite range extreme, with targets at 50 % and 90 % of the range and a minimum reward : risk. The trade is followed on the chart\'s candles. A clean-room build of the taught method; no vendor code or name. Closed bars only; the record uses the primary target and carries no spread or commission. Not advice.',
  });
  const higher = higherCandles(app, 3000), run = toolCache<CrtGoldResult>(app);
  let fmtP = String as (v: number) => string;

  const read = (tr: ChartTransform) => {
    if (!S.enabled || tr.priceBased) return undefined;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const cb = closedBars(app), tf = app.cfg.timeframeMs || 60_000;
    if (!cb) return undefined;
    const p = pick<CrtGoldParams>(S, CRTG_DEFAULTS), sym = app.feed?.symbol ?? '', c = cb.bars();
    if (!c.length) return undefined;
    const lastClose = c[c.length - 1].t + tf;
    // Daily candles for the trend bias.
    const dayRaw = higher(DAY, lastClose);
    if (dayRaw === '…') return { note: 'loading the daily candles…' };
    const daily: CrtBar[] = dayRaw === 'n/a' ? [] : dayRaw;
    if (p.useBias && !daily.length) return { note: 'the daily candles for the trend bias are not available on this feed' };
    // Reference candles: the chart's own bars (previous-candle mode) or a higher timeframe's.
    let ref: readonly CrtBar[] = c;
    if (p.refTf > tf) {
      const refRaw = higher(p.refTf, lastClose);
      if (refRaw === '…') return { note: 'loading the reference-timeframe candles…' };
      ref = refRaw === 'n/a' ? [] : refRaw;
      if (!ref.length) return { note: 'the reference-timeframe candles are not available on this feed' };
    }
    const refKey = p.refTf > tf ? `${ref.length}@${ref[ref.length - 1]?.t}` : 'chart';
    const got = run(`${JSON.stringify(p)}|${refKey}|${daily.length}@${daily[daily.length - 1]?.t}|${cb.key}`, () => c, (b) => runCrtGold(b, p, tf, ref, daily), (r, _b, li) => {
      if (!S.aSignal) return;
      const s = r.setups[r.setups.length - 1];
      if (s && s.i === li) app.pushEvent({ ts: Date.now(), level: 'signal', text: crtgEntryText(s, sym, fmtP) + dirSuffix(dirOf(ID), { dir: s.dir, entry: s.entry, stop: s.stop, target: s.tp3 }) });
    });
    return { note: '', p, tf, ...got };
  };

  const prevU = chart.underlay;
  chart.underlay = (g, tr) => {
    prevU?.(g, tr);
    const d = read(tr);
    if (!d || !('bars' in d)) return;
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, d.bars), L = (i: number) => w.X(i) - w.bw / 2, R = (i: number) => w.X(i) + w.bw / 2;
      if (!S.box) return;
      const shown: CrtGoldSetup[] = [...d.res.setups.slice(-S.past), ...(S.rejects ? d.res.rejected.slice(-S.past) : [])];
      for (const s of shown) {
        const end = s.exitI ?? d.bars.length - 1;
        if (R(end) < 0 || L(s.iC1) > tr.plotRight) continue;
        const passed = d.res.setups.includes(s);
        const col = !passed ? S.cOff : s.dir === 1 ? S.cBull : S.cBear;
        zone(g, tr, L(s.iC1), R(s.i), s.crh, s.crl, col, passed ? 0.1 : 0.04, 0.5);
      }
    });
  };

  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    const d = read(tr);
    if (!d) return;
    if (d.note) drawNotice(g, tr, ID, `${NAME}: ${d.note}`);
    if (!('bars' in d)) return;
    const { bars, res } = d, flipped = dirFlipped(ID);
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      if (S.emaLine && Number.isFinite(res.biasLevel)) {
        hLine(g, tr, w.X(0), w.X(bars.length - 1), res.biasLevel, S.cEma, 1.2, [6, 4]);
        note(g, 'Daily EMA', w.X(bars.length - 1) + 3, tr.pToY(res.biasLevel), S.cEma, 'left');
      }
      const setups = res.setups.slice(-S.past);
      for (const s of setups) {
        if (!w.inView(s.i) && !(s.exitI !== undefined && w.inView(s.exitI))) continue;
        const c = s.dir === 1 ? S.cBull : S.cBear;
        if (S.sweep && w.inView(s.i)) {
          const sy = tr.pToY(s.sweep);
          note(g, '✕ sweep', w.X(s.i), sy, S.cOff, 'center', s.dir === 1 ? -1 : 1);
        }
        if (S.levels && !flipped && w.inView(s.i)) {
          const end = w.X(s.i) + 12 * w.bw;
          const rows: Array<[number, string, string]> = [[s.entry, 'ENTRY', '#9aa3b5'], [s.stop, 'STOP', S.cBear], [s.tp1, 'TP1', c], [s.tp2, 'TP2', c], [s.tp3, 'TP3', c]];
          for (const [price, name2, col] of rows) {
            hLine(g, tr, w.X(s.i), end, price, col, name2 === 'ENTRY' || name2 === 'STOP' ? 1.4 : 1, name2.startsWith('TP') ? [5, 4] : []);
            note(g, `${name2} ${fmtP(price)}`, end + 3, tr.pToY(price), col, 'left');
          }
          if (s.exitI !== undefined && w.inView(s.exitI)) {
            cross(g, w.X(s.exitI), tr.pToY(s.win ? s.tp3 : s.stop), s.win ? S.cBull : S.cBear);
            note(g, `${s.r! >= 0 ? '+' : ''}${s.r!.toFixed(1)}R`, w.X(s.exitI) + 7, tr.pToY(s.win ? s.tp3 : s.stop), s.win ? S.cBull : S.cBear, 'left');
          }
        }
      }
    });
    if (S.table) {
      const last = res.last, closed = res.wins + res.losses;
      const kw = (s?: CrtGoldSetup) => (!s ? '–' : `${s.biasOk ? 'bias ✓' : 'bias ✗'} · ${s.newsOk ? 'news ✓' : 'news ✗'} · ${s.inKill ? 'KZ ✓' : 'KZ ✗'}`);
      drawTable(g, tr, ID, 'CRT GOLD', [
        ['Reference', d.p.refTf > d.tf ? (d.p.refTf >= 3_600_000 ? `${d.p.refTf / 3_600_000}h candle` : `${d.p.refTf / 60_000}m candle`) : 'previous candle', '#ffffff'],
        ['Daily bias', biasWord(res.biasNow), res.biasNow === 1 ? S.cBull : res.biasNow === -1 ? S.cBear : S.cOff],
        ['Last setup', !last ? '–' : `${last.dir === 1 ? '▲ LONG' : '▼ SHORT'}${res.setups.includes(last) ? '' : ' (filtered)'}`, !last ? S.cOff : res.setups.includes(last) ? (last.dir === 1 ? S.cBull : S.cBear) : S.cOff],
        ['Filters', kw(last), last && res.setups.includes(last) ? (last.dir === 1 ? S.cBull : S.cBear) : '#ffffff'],
        ['Taken', `${res.setups.length} · ${res.rejected.length} filtered`, '#ffffff'],
        ['Target before stop', closed === 0 ? '–' : `${((100 * res.wins) / closed).toFixed(0)}% of ${closed}`, '#ffffff'],
      ]);
    }
    tradePanel(g, tr, app, ID, 'CRT GOLD', res, bars, res.setups.map((s) => ({ i: s.i, dir: s.dir, entry: s.entry, stop: s.stop, target: s.tp3, exitI: s.exitI, win: s.win, r: s.r })), () => S.enabled);
  };
}
