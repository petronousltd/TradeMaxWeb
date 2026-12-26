/**
 * TradeAxis DOL on the chart — Indicators & Strategies → ICT / SMC. Draws src/indicators/tradeAxisDol.ts (the user's Pine
 * script): the liquidity pool, the scored draw on liquidity with its earlier targets, thin volume areas and a bias table.
 *
 * Usage (main.ts): mountTradeAxisDol({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { TF_WEEK } from '../core/timeframes';
import type { Bar } from '../indicators/barTools';
import { biasPerBar, dayLevels, emaBias } from '../indicators/dolShared';
import { runTradeAxisDol, TA_DEFAULTS, taBullish, type TaParams, type TaResult } from '../indicators/tradeAxisDol';
import type { ChartView } from './chart';
import { biasWord, chartTool, drawNotice, drawTable, hLine, HTF_OPTIONS, inPlot, note, pick, toBar, toolCache, type ToolGroups, viewOf, zone } from './chartTool';
import { chartVolume, dayKindOf, higherCandles, VOLUME_SOURCES, type VolumeSource } from './sourceCandles';

const ID = 'tradeaxis-dol';
const D = 86_400_000, H = 3_600_000;
export type TaUi = TaParams & { enabled: boolean; mode: 'Swing' | 'Day Trading' | 'Scalping'; src: VolumeSource; custom: string; ghosts: number; cBull: string; cBear: string; cGhost: string } & Record<'zones' | 'thin' | 'table' | 'aDol' | 'aInv' | 'aSweep', boolean>;
export const TA_UI: TaUi = { ...TA_DEFAULTS, enabled: false, mode: 'Day Trading', src: 'auto', custom: 'binance:XAUUSDT', ghosts: 10, zones: true, thin: true, table: true, aDol: false, aInv: false, aSweep: true, cBull: '#009688', cBear: '#ff9800', cGhost: '#9e9e9e' };
export const TA_GROUPS: ToolGroups<TaUi> = [
  ['Mode', [{ k: 'mode', label: 'Trading mode', options: [['Swing', 'Swing (1W, 1D, 4h)'], ['Day Trading', 'Day trading (1D, 1h, 15m)'], ['Scalping', 'Scalping (1h, 15m, 5m)']] }]],
  ['Liquidity pool', [{ k: 'left', label: 'Pivot bars left', num: [2, 20, 1] }, { k: 'right', label: 'right', num: [2, 20, 1] }, { k: 'pool', label: 'Pool size', num: [4, 25, 1] }, { k: 'maxDist', label: 'Max distance (× ATR)', num: [0.5, 10, 0.1] }, { k: 'half', label: 'Half-life (bars)', num: [10, 10000, 1] }]],
  ['Gaps and thin volume', [{ k: 'minFvg', label: 'Min displacement (× ATR)', num: [0, 3, 0.05] }, { k: 'mit', label: 'Closes that end an iFVG', num: [1, 10, 1] }, { k: 'lvn', label: 'Volume lookback (1h bars)', num: [20, 400, 1] }, { k: 'src', label: 'Volume source', options: VOLUME_SOURCES }, { k: 'custom', label: 'Custom source', type: 'market' }]],
  ['Alerts', [{ k: 'aSweep', label: 'Target swept', type: 'check' }, { k: 'aDol', label: 'New target', type: 'check' }, { k: 'aInv', label: 'New iFVG', type: 'check' }]],
  ['Show', [{ k: 'zones', label: 'Levels and zones', type: 'check' }, { k: 'thin', label: 'Thin volume dots', type: 'check' }, { k: 'ghosts', label: 'Earlier targets', num: [0, 100, 1] }, { k: 'table', label: 'Bias table', type: 'check' }, { k: 'cBull', label: 'Upside', type: 'color' }, { k: 'cBear', label: 'Downside', type: 'color' }, { k: 'cGhost', label: 'Earlier', type: 'color' }]],
];
export const TFS = { Swing: [TF_WEEK, D, 4 * H], 'Day Trading': [D, H, H / 4], Scalping: [H, H / 4, H / 12] };
export const NAMES = { BSL: 'buy-side liquidity', SSL: 'sell-side liquidity', FVGB: 'bullish gap', FVGR: 'bearish gap', IFVGB: 'inverted bullish gap', IFVGR: 'inverted bearish gap', OBB: 'bullish order block', OBR: 'bearish order block', BRKB: 'broken bullish block', BRKR: 'broken bearish block' };

export function mountTradeAxisDol(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<TaUi>({
    app, id: ID, name: 'TradeAxis DOL', icon: '🧭', defaults: TA_UI, groups: TA_GROUPS,
    tip: 'the draw on liquidity: the best-scored swing, gap or order block near price.',
    note: 'Swing highs and lows, gaps and order blocks near price are scored by distance, age, confluence with the previous day and bias, and density; the thick line is the best one. The score ranks levels against each other. It is not a chance of being reached, and the target can change on any bar. Marks only, no entries.',
  });
  const volume = chartVolume(app);
  const higher = higherCandles(app, 1000);
  const run = toolCache<TaResult>(app);
  const bias = new Map<Bar[], ReturnType<typeof emaBias>>();
  const biasOf = (h: Bar[]) => {
    let v = bias.get(h);
    if (!v) {
      if (bias.size > 12) bias.clear();
      bias.set(h, (v = emaBias(h)));
    }
    return v;
  };
  let fmtP = String as (v: number) => string;
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const vb = volume(S.src, S.custom);
    if (vb?.note && (S.thin || !vb.bars.length)) drawNotice(g, tr, ID, `TradeAxis DOL: ${vb.note}`);
    if (!vb?.bars.length) return;
    const end = vb.bars[vb.bars.length - 1].start + (app.cfg.timeframeMs || 60_000);
    const hs = TFS[S.mode].map((tf) => higher(tf, end));
    if (hs[0] === '…') return drawNotice(g, tr, ID, 'TradeAxis DOL: loading the higher timeframe…');
    const top = typeof hs[0] === 'string' ? [] : hs[0];
    const p = pick<TaParams>(S, TA_DEFAULTS);
    const day = dayKindOf(app);
    const { bars, res } = run(`${JSON.stringify(p)}|${S.mode}|${day}|${vb.key}|${top.length}@${top[top.length - 1]?.t}`, () => vb.bars.map(toBar), (b) => runTradeAxisDol(b, p, biasPerBar(b, top, TFS[S.mode][0], biasOf(top)), dayLevels(b, day), app.cfg.timeframeMs || 60_000), (r, _, li) => {
      const sym = app.feed?.symbol ?? '';
      const say = (text: string) => app.pushEvent({ ts: Date.now(), level: 'info', text: `TradeAxis DOL · ${text} · ${sym}` });
      const d = r.dols[r.dols.length - 1];
      for (const q of S.aSweep ? r.dols.slice(-2) : []) if (q.swept === li) say(`target ${fmtP(q.p)} swept (${NAMES[q.type]})`);
      if (S.aDol && d?.from === li) say(`new target ${fmtP(d.p)} (${NAMES[d.type]}, score ${d.score.toFixed(0)})`);
      if (S.aInv && r.inversions[r.inversions.length - 1] === li) say('a gap inverted');
    });
    const dol = res.dols[res.dols.length - 1];
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      const now = w.X(bars.length - 1);
      if (S.zones)
        for (const q of res.pool) {
          const col = taBullish(q.type) ? S.cBull : S.cBear;
          const x0 = w.X(q.born), x1 = q.end === undefined ? now : w.X(q.end);
          if (q.type === 'BSL' || q.type === 'SSL') hLine(g, tr, x0, x1, q.top, q.end === undefined ? col : `${S.cGhost}73`, 1, q.end === undefined ? [6, 4] : [2, 3]);
          else if (q.end === undefined) zone(g, tr, x0, now, q.top, q.bot, col, /^(I|BRK)/.test(q.type) ? 0.3 : 0.15);
        }
      for (const q of S.ghosts ? res.dols.slice(-S.ghosts - 1, -1) : []) hLine(g, tr, w.X(q.from), w.X(q.to), q.p, `${S.cGhost}73`, 1, [2, 3]);
      if (dol) {
        const col = !res.active ? S.cGhost : taBullish(dol.type) ? S.cBull : S.cBear;
        hLine(g, tr, w.X(dol.from), tr.plotRight, dol.p, col, 2);
        note(g, `DOL ${dol.type} ${dol.score.toFixed(0)}`, tr.plotRight - 6, tr.pToY(dol.p), col);
      }
      if (S.thin)
        for (let i = w.i0; i <= w.i1; i++)
          for (const [v, col] of [[res.lvnUp[i], S.cBear], [res.lvnDn[i], S.cBull]] as const) {
            if (!Number.isFinite(v)) continue;
            g.fillStyle = `${col}99`;
            g.fillRect(w.X(i) - 1, tr.pToY(v) - 1, 2, 2);
          }
    });
    if (S.table)
      drawTable(g, tr, ID, 'TRADEAXIS DOL', [
        ['Target', dol && res.active ? `${dol.type} ${fmtP(dol.p)}` : 'none near', dol && res.active ? (taBullish(dol.type) ? S.cBull : S.cBear) : '#9e9e9e'],
        ...TFS[S.mode].map((tf, k): [string, string, string] => {
          const h = hs[k];
          const v = typeof h === 'string' ? h : h.length < 50 ? 'n/a' : biasWord(biasOf(h)[h.length - 1]);
          return [`${HTF_OPTIONS.find(([x]) => x === tf)?.[1]} bias`, v, v === 'Bullish' ? S.cBull : v === 'Bearish' ? S.cBear : '#9e9e9e'];
        }),
      ]);
  };
}
