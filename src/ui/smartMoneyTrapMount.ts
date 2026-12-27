/**
 * Smart Money Trap on the chart — Indicators & Strategies → ICT / SMC → FVG · OTE · zones. Draws
 * src/indicators/smartMoneyTrap.ts: the swing levels, the trap zones, and entry, stop and three targets of each signal.
 *
 * Usage (main.ts): mountSmartMoneyTrap({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { runSmartMoneyTrap, TRAP_DEFAULTS, type TrapLevel, type TrapMiss, type TrapParams, type TrapResult, type TrapTrade } from '../indicators/smartMoneyTrap';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartTransform, ChartView } from './chart';
import { chartTool, cross, drawNotice, drawTable, hLine, inPlot, note, pick, tag, toBar, toolCache, type ToolGroups, tradeOutText, tradePanel, tradeText, viewOf, zone } from './chartTool';
import { dirFlipped, dirOf } from './perfPanel';
import { chartVolume, VOLUME_SOURCES, type VolumeSource } from './sourceCandles';

const ID = 'smart-money-trap', NAME = 'Smart Money Trap';
export type TrapUi = TrapParams & { enabled: boolean; src: VolumeSource; custom: string; past: number; extend: number } & Record<'swings' | 'zones' | 'signals' | 'plan' | 'table' | 'aIn' | 'aOut', boolean> & Record<'cBull' | 'cBear' | 'cEntry' | 'cEma', string>;
export const TRAP_UI: TrapUi = {
  ...TRAP_DEFAULTS, enabled: false, src: 'auto', custom: 'binance:XAUUSDT', past: 5, extend: 40, swings: true, zones: true, signals: true, plan: true, table: true, aIn: true, aOut: true,
  cBull: '#22c55e', cBear: '#f23645', cEntry: '#2962ff', cEma: '#ff9800',
};
export const TRAP_GROUPS: ToolGroups<TrapUi> = [
  ['Liquidity', [{ k: 'left', label: 'Swing: bars on the left', num: [2, 200, 1] }, { k: 'right', label: 'Swing: bars on the right', num: [2, 200, 1] }]],
  ['Confirmation', [{ k: 'useVol', label: 'Needs heavy volume', type: 'check' }, { k: 'volLen', label: 'Volume average (bars)', num: [1, 200, 1] }, { k: 'volMult', label: 'Volume (× average)', num: [0.1, 20, 'any'] }, { k: 'useEma', label: 'EMA trend filter', type: 'check' }, { k: 'emaLen', label: 'EMA length', num: [1, 1000, 1] }]],
  ['Risk', [{ k: 'atrLen', label: 'ATR length', num: [1, 200, 1] }, { k: 'buffer', label: 'Stop beyond the candle by (ATR)', num: [0, 10, 'any'] }, { k: 'rr1', label: 'Target 1 (R)', num: [0.1, 50, 'any'] }, { k: 'rr2', label: 'Target 2 (R)', num: [0.1, 50, 'any'] }, { k: 'rr3', label: 'Target 3 (R)', num: [0.1, 50, 'any'] }, { k: 'final', label: 'The record leaves at', options: [[1, 'target 1'], [2, 'target 2'], [3, 'target 3']] }]],
  ['Volume', [{ k: 'src', label: 'Source', options: VOLUME_SOURCES }, { k: 'custom', label: 'Custom market', type: 'market' }]],
  ['Alerts', [{ k: 'aIn', label: 'Trap (entry)', type: 'check' }, { k: 'aOut', label: 'Trade closed', type: 'check' }]],
  ['Show', [{ k: 'swings', label: 'Swing levels', type: 'check' }, { k: 'zones', label: 'Trap zones', type: 'check' }, { k: 'signals', label: 'Signals', type: 'check' }, { k: 'plan', label: 'Entry, stop, targets', type: 'check' }, { k: 'table', label: 'Table', type: 'check' }, { k: 'past', label: 'Signals shown', num: [1, 100, 1] }, { k: 'extend', label: 'Lines reach (bars)', num: [5, 200, 1] }, { k: 'cBull', label: 'Buy', type: 'color' }, { k: 'cBear', label: 'Sell', type: 'color' }, { k: 'cEntry', label: 'Entry', type: 'color' }, { k: 'cEma', label: 'EMA', type: 'color' }]],
];

export const trapTail = (t: Pick<TrapTrade, 'dir' | 'vol'>): string => `${t.dir === 1 ? 'sell-side' : 'buy-side'} trap${t.vol === undefined ? '' : `, volume ${t.vol.toFixed(1)}×`}`;
export const trapEntryText = (t: TrapTrade, sym: string, f: (v: number) => string): string => tradeText(NAME, t, sym, f, `${trapTail(t)} · targets ${t.targets.map(f).join(' / ')}`);
export const TRAP_MISS: Record<TrapMiss, string> = { volume: 'too little volume', trend: 'against the EMA' };
/** The level that can still give a signal on one side. */
export const openLevel = (r: TrapResult, side: 1 | -1): TrapLevel | undefined => {
  const q = r.levels.filter((x) => x.side === side).pop();
  return q && q.usedI === undefined ? q : undefined;
};

export function mountSmartMoneyTrap(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<TrapUi>({
    app, id: ID, name: NAME, icon: '🪤', defaults: TRAP_UI, groups: TRAP_GROUPS, perf: true,
    tip: 'false breaks of the last big swing high or low on heavy volume, with stop and three targets.',
    note: 'Red line = last swing high, green line = last swing low. A trap trades beyond that line and closes back inside on heavy volume. The entry is that close, the stop is beyond the candle, the targets are 1, 2 and 3 times the risk. Each swing gives one signal at most. A swing counts only after the bars on its right (25 by default), so a level appears that late, and signals are rare: load many bars. The original draws the levels and keeps no record. Ours leaves the whole trade at the chosen target or at the stop. Volume is this feed\'s, so signals differ between feeds. Port of an open script by Jos-ProTrader (MPL 2.0). No spread or commission in the record. Closed bars only; not advice.',
  });
  const volume = chartVolume(app), run = toolCache<TrapResult>(app);
  let fmtP = String as (v: number) => string;
  const read = (tr: ChartTransform) => {
    if (!S.enabled || tr.priceBased) return undefined;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const p = { ...pick<TrapParams>(S, TRAP_DEFAULTS), final: Number(S.final) as 1 | 2 | 3 }, sym = app.feed?.symbol ?? '', vb = volume(S.src, S.custom);
    if (!vb || vb.bars.length < 3) return { note: vb?.note };
    const got = run(`${JSON.stringify(p)}|${vb.key}`, () => vb.bars.map(toBar), (b) => runSmartMoneyTrap(b, p), (r, _b, li) => {
      const say = (level: 'info' | 'signal', text: string) => app.pushEvent({ ts: Date.now(), level, text });
      for (const t of r.trades) {
        if (S.aOut && t.exitI === li) say('info', tradeOutText(NAME, t, sym, fmtP(t.win ? t.target : t.stop)));
        if (S.aIn && t.i === li) say('signal', trapEntryText(t, sym, fmtP) + dirSuffix(dirOf(ID), t));
      }
    });
    return { note: vb.note, p, ...got };
  };

  const prevU = chart.underlay;
  chart.underlay = (g, tr) => {
    prevU?.(g, tr);
    const d = read(tr);
    if (!d || !('bars' in d) || !S.zones) return;
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, d.bars);
      for (const t of d.res.trades.slice(-S.past)) {
        const x = d.bars[t.i];
        zone(g, tr, w.X(t.i), w.X(t.i + S.extend), t.dir === 1 ? t.level.p : x.h, t.dir === 1 ? x.l : t.level.p, t.dir === 1 ? S.cBull : S.cBear, 0.15, 0.6);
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
    const { bars, res, p } = d, li = bars.length - 1, flipped = dirFlipped(ID);
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars), R = (i: number) => w.X(i) + w.bw / 2;
      if (S.swings)
        for (const q of res.levels) {
          const x0 = w.X(q.from), x1 = q.to === undefined ? R(li) : w.X(q.to), c = q.side === 1 ? S.cBear : S.cBull;
          if (x1 < 0 || x0 > tr.plotRight) continue;
          g.globalAlpha = 0.75;
          hLine(g, tr, x0, x1, q.p, c, 1, [6, 4]);
          g.globalAlpha = 1;
          if (q.to === undefined) note(g, `swing ${q.side === 1 ? 'high' : 'low'}${q.usedI === undefined ? '' : ' (used)'}`, x1 + 4, tr.pToY(q.p) + 5, c, 'left');
        }
      if (p.useEma) {
        g.strokeStyle = S.cEma;
        g.lineWidth = 1.5;
        g.beginPath();
        let on = false;
        for (let i = Math.max(0, w.i0); i <= Math.min(li, w.i1); i++) {
          if (Number.isNaN(res.ema[i])) continue;
          if (on) g.lineTo(w.X(i), tr.pToY(res.ema[i]));
          else g.moveTo(w.X(i), tr.pToY(res.ema[i]));
          on = true;
        }
        g.stroke();
      }
      for (const t of res.trades.slice(-S.past)) {
        const x0 = w.X(t.i), x1 = w.X(t.i + S.extend);
        if (x1 < 0 || x0 > tr.plotRight) continue;
        const c = t.dir === 1 ? S.cBull : S.cBear;
        if (S.plan && !flipped) {
          const line = (v: number, name: string, col: string, width: number) => {
            hLine(g, tr, x0, x1, v, col, width);
            note(g, `${name} ${fmtP(v)}`, Math.min(x1 + 4, tr.plotRight - 90), tr.pToY(v) + 5, col, 'left');
          };
          line(t.entry, 'entry', S.cEntry, 2);
          line(t.stop, 'stop', S.cBear, 2);
          t.targets.forEach((v, n) => line(v, `target ${n + 1}`, S.cBull, n + 1 === p.final ? 2 : 1));
          if (t.exitI !== undefined) {
            const y = tr.pToY(t.win ? t.target : t.stop);
            cross(g, w.X(t.exitI), y, t.win ? S.cBull : S.cBear);
            note(g, `${t.r! >= 0 ? '+' : ''}${t.r!.toFixed(1)}R`, w.X(t.exitI) + 7, y - 3, t.win ? S.cBull : S.cBear, 'left');
          }
        }
        if (S.signals) tag(g, x0, tr.pToY(t.dir === 1 ? bars[t.i].l : bars[t.i].h) + t.dir * 14, t.dir === 1 ? '▲ BUY' : '▼ SELL', c);
      }
    });
    if (S.table) {
      const up = openLevel(res, 1), down = openLevel(res, -1), t = res.trades[res.trades.length - 1], miss = res.missed[res.missed.length - 1];
      drawTable(g, tr, ID, 'SMART MONEY TRAP', [
        ['Swing high', up ? fmtP(up.p) : res.levels.some((q) => q.side === 1) ? 'used' : '–', S.cBear],
        ['Swing low', down ? fmtP(down.p) : res.levels.some((q) => q.side === -1) ? 'used' : '–', S.cBull],
        ['Last trap', t ? `${t.dir === 1 ? 'Buy' : 'Sell'} (${li - t.i}b ago)` : '–', t ? (t.dir === 1 ? S.cBull : S.cBear) : '#ffffff'],
        ...(t ? [['Targets reached', `${t.reached} of 3`]] as const : []),
        ...(miss && li - miss.i < 10 && miss.i > (t?.i ?? -1) ? [['Not taken', `${TRAP_MISS[miss.why]} (${li - miss.i}b ago)`, '#8a8f9c']] as const : []),
      ]);
    }
    tradePanel(g, tr, app, ID, 'SMART MONEY TRAP', res, bars, res.trades, () => S.enabled);
  };
}
