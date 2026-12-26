/**
 * DOL Scoring on the chart — Indicators & Strategies → ICT / SMC. Draws src/indicators/dolScoring.ts (the user's Pine
 * script "Liquidity DOL Scoring Engine"): the best-scored untouched swing, gaps with inversions, thin areas, bias table.
 *
 * Usage (main.ts): mountDolScoring({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { biasPerBar, dayLevels, pivotBias } from '../indicators/dolShared';
import { DS_DEFAULTS, type DsParams, type DsResult, runDolScoring, thinAreas } from '../indicators/dolScoring';
import type { Bar } from '../indicators/barTools';
import type { ChartView } from './chart';
import { alpha, biasWord, chartTool, drawNotice, drawTable, HTF_OPTIONS, inPlot, note, pick, toBar, toolCache, type ToolGroups, viewOf, zone } from './chartTool';
import { chartVolume, dayKindOf, higherCandles, VOLUME_SOURCES, type VolumeSource } from './sourceCandles';

const ID = 'dol-scoring';
const M = 60_000;
export type DsUi = DsParams & { enabled: boolean; mode: 'Swing' | 'Day Trading' | 'Scalping'; src: VolumeSource; custom: string; gaps: number; cBull: string; cBear: string; cOld: string; cDol: string } & Record<'thin' | 'table' | 'aDol' | 'aInv' | 'aSweep', boolean>;
export const DS_UI: DsUi = { ...DS_DEFAULTS, enabled: false, mode: 'Day Trading', src: 'auto', custom: 'binance:XAUUSDT', gaps: 12, thin: false, table: true, aDol: false, aInv: false, aSweep: true, cBull: '#26a69a', cBear: '#ef5350', cOld: '#787b86', cDol: '#00e5ff' };
export const DS_GROUPS: ToolGroups<DsUi> = [
  ['Mode', [{ k: 'mode', label: 'Trading mode', options: [['Swing', 'Swing (1D, 4h, 1h)'], ['Day Trading', 'Day trading (1h, 15m, 5m)'], ['Scalping', 'Scalping (15m, 5m, 1m)']] }]],
  ['Score', [{ k: 'maxDist', label: 'Max distance (× ATR)', num: [0.5, 50, 0.1] }, { k: 'half', label: 'Half-life (bars)', num: [5, 10000, 1] }, { k: 'wProx', label: 'Weight: distance', num: [0, 1000, 1] }, { k: 'wFresh', label: 'age', num: [0, 1000, 1] }, { k: 'wConf', label: 'confluence', num: [0, 1000, 1] }, { k: 'wDens', label: 'density', num: [0, 1000, 1] }, { k: 'minScore', label: 'Lowest score shown', num: [0, 95, 1] }]],
  ['Levels and gaps', [{ k: 'pivot', label: 'Pivot bars', num: [1, 50, 1] }, { k: 'levels', label: 'Levels tracked', num: [5, 25, 1] }, { k: 'closures', label: 'Closes that end an iFVG', num: [1, 50, 1] }, { k: 'gaps', label: 'Gaps drawn', num: [0, 100, 1] }]],
  ['Thin volume areas', [{ k: 'thin', label: 'Show', type: 'check' }, { k: 'src', label: 'Volume source', options: VOLUME_SOURCES }, { k: 'custom', label: 'Custom source', type: 'market' }]],
  ['Alerts', [{ k: 'aSweep', label: 'Target swept', type: 'check' }, { k: 'aDol', label: 'New target', type: 'check' }, { k: 'aInv', label: 'New iFVG', type: 'check' }]],
  ['Show', [{ k: 'table', label: 'Bias table', type: 'check' }, { k: 'cBull', label: 'Bullish', type: 'color' }, { k: 'cBear', label: 'Bearish', type: 'color' }, { k: 'cOld', label: 'Earlier target', type: 'color' }, { k: 'cDol', label: 'Target', type: 'color' }]],
];
export const TFS = { Swing: [1440 * M, 240 * M, 60 * M], 'Day Trading': [60 * M, 15 * M, 5 * M], Scalping: [15 * M, 5 * M, M] };

export function mountDolScoring(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<DsUi>({
    app, id: ID, name: 'DOL Scoring', icon: '🏹', defaults: DS_UI, groups: DS_GROUPS,
    tip: 'scores the untouched swing highs and lows near price and marks the best as the draw on liquidity.',
    note: 'Your script calls the score "PoT" (probability of touch). It is a weighted score from 0 to 95, not a measured probability, so it is shown as a score here. Gaps change colour when price closes through them (iFVG). Marks only, no entries.',
  });
  const volume = chartVolume(app);
  const higher = higherCandles(app, 1000);
  const run = toolCache<DsResult & { thin: Array<{ lo: number; hi: number }> }>(app);
  const bias = new Map<Bar[], ReturnType<typeof pivotBias>>();
  const biasOf = (h: Bar[]) => {
    let v = bias.get(h);
    if (!v) {
      if (bias.size > 12) bias.clear();
      bias.set(h, (v = pivotBias(h)));
    }
    return v;
  };
  let fmtP = String as (v: number) => string;
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    // Only the thin areas need volume: without them the chart's own bars do.
    const vb = volume(S.thin ? S.src : 'chart', S.custom);
    if (vb?.note && S.thin) drawNotice(g, tr, ID, `DOL Scoring: ${vb.note}`);
    if (!vb?.bars.length) return;
    const tf0 = app.cfg.timeframeMs || M;
    const end = vb.bars[vb.bars.length - 1].start + tf0;
    const hs = TFS[S.mode].map((tf) => higher(tf, end));
    if (hs[0] === '…') return drawNotice(g, tr, ID, 'DOL Scoring: loading the higher timeframe…');
    const top = typeof hs[0] === 'string' ? [] : hs[0];
    const p = pick<DsParams>(S, DS_DEFAULTS);
    const day = dayKindOf(app);
    const { bars, res } = run(`${JSON.stringify(p)}|${S.mode}|${S.thin}|${day}|${vb.key}|${top.length}@${top[top.length - 1]?.t}`, () => vb.bars.map(toBar), (b) => ({ ...runDolScoring(b, p, biasPerBar(b, top, TFS[S.mode][0], biasOf(top)), dayLevels(b, day)), thin: S.thin ? thinAreas(b, tf0) : [] }), (r, _, li) => {
      const say = (text: string) => app.pushEvent({ ts: Date.now(), level: 'info', text: `DOL Scoring · ${text} · ${app.feed?.symbol ?? ''}` });
      const d = r.dols[r.dols.length - 1];
      for (const q of S.aSweep ? r.dols.slice(-2) : []) if (q.swept === li) say(`target ${fmtP(q.level.p)} swept`);
      if (S.aDol && d?.from === li) say(`new target ${fmtP(d.level.p)} (score ${d.score.toFixed(0)})`);
      if (S.aInv && r.inversions[r.inversions.length - 1] === li) say('a gap inverted');
    });
    const dol = res.dols[res.dols.length - 1];
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      const li = bars.length - 1, now = w.X(li);
      for (const q of res.thin) zone(g, tr, w.X(Math.max(0, li - 50)), w.X(li + 20), q.hi, q.lo, '#ffeb3b', 0.1, 0.3);
      for (const q of S.gaps ? res.gaps.slice(-S.gaps) : []) zone(g, tr, w.X(q.i - 2), now, q.top, q.bot, q.dir === 1 ? S.cBull : S.cBear, q.inverted === undefined ? 0.12 : 0.22, 0.5);
      for (const q of res.dols.slice(-4)) {
        const on = q === dol && res.active;
        zone(g, tr, w.X(q.level.born), on ? tr.plotRight : w.X(q.to), q.level.p + q.half, q.level.p - q.half, on ? S.cDol : S.cOld, on ? 0.15 : 0.1, on ? 1 : 0.4);
      }
      if (dol && res.active) note(g, `DOL  score ${dol.score.toFixed(0)}`, tr.plotRight - 6, tr.pToY(dol.level.p + dol.half), alpha(S.cDol, 1));
    });
    if (S.table)
      drawTable(g, tr, ID, 'DOL SCORING', [
        ['Target', dol && res.active ? `${fmtP(dol.level.p)} (${dol.score.toFixed(0)})` : 'none near', dol && res.active ? S.cDol : '#9e9e9e'],
        ...TFS[S.mode].map((tf, k): [string, string, string] => {
          const h = hs[k];
          const v = typeof h === 'string' ? h : biasWord(biasOf(h)[h.length - 1]);
          return [`${tf === M ? '1m' : HTF_OPTIONS.find(([x]) => x === tf)?.[1]} bias`, v, v === 'Bullish' ? S.cBull : v === 'Bearish' ? S.cBear : '#9e9e9e'];
        }),
      ]);
  };
}
