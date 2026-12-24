/**
 * Orochi Levels on the chart — Indicators & Strategies → Flow & Reversal. Draws src/indicators/orochi.ts (the user's Pine
 * script): the previous and the current day's POC / VAH / VAL, naked POCs and the day's VWAP with its bands. Levels only.
 *
 * Usage (main.ts): mountOrochi({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { Bar } from '../indicators/barTools';
import { OROCHI_DEFAULTS, type OrochiParams, type OrochiResult, runOrochi } from '../indicators/orochi';
import type { ChartTransform, ChartView } from './chart';
import { alpha, chartTool, drawNotice, inPlot, toBar, type ToolGroups } from './chartTool';
import { chartVolume, dayKindOf, VOLUME_SOURCES, type VolumeSource } from './sourceCandles';

const ID = 'orochi';
export type OrochiUi = OrochiParams & { enabled: boolean; band: number; src: VolumeSource; custom: string; day: 'auto' | 'utc' | 'cme'; cPoc: string; cVa: string; cVwap: string; cNaked: string } & Record<'prev' | 'dev' | 'naked' | 'vwap', boolean>;
export const OROCHI_UI: OrochiUi = { ...OROCHI_DEFAULTS, enabled: false, band: 1, src: 'auto', custom: 'binance:XAUUSDT', day: 'auto', prev: true, dev: true, naked: true, vwap: true, cPoc: '#ff9800', cVa: '#00897b', cVwap: '#ffffff', cNaked: '#fdd835' };
export const OROCHI_GROUPS: ToolGroups<OrochiUi> = [
  ['Profile', [{ k: 'bin', label: 'Bin size (price points)', num: [0.000001, 1e5, 'any'] }, { k: 'va', label: 'Value area %', num: [10, 99, 1] }, { k: 'day', label: 'Day starts', options: [['auto', 'Auto'], ['cme', '18:00 New York'], ['utc', '00:00 UTC']] }, { k: 'src', label: 'Volume source', options: VOLUME_SOURCES }, { k: 'custom', label: 'Custom source', type: 'market' }]],
  ['Levels', [{ k: 'prev', label: 'Previous day', type: 'check' }, { k: 'dev', label: 'Current day', type: 'check' }, { k: 'naked', label: 'Naked POCs', type: 'check' }, { k: 'maxNaked', label: 'Most kept', num: [1, 40, 1] }]],
  ['VWAP', [{ k: 'vwap', label: 'VWAP', type: 'check' }, { k: 'band', label: 'Band (× stdev)', num: [0, 10, 0.5] }]],
  ['Colours', [{ k: 'cPoc', label: 'POC', type: 'color' }, { k: 'cVa', label: 'VAH / VAL', type: 'color' }, { k: 'cVwap', label: 'VWAP', type: 'color' }, { k: 'cNaked', label: 'Naked POC', type: 'color' }]],
];

export function mountOrochi(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<OrochiUi>({
    app, id: ID, name: 'Orochi Levels', icon: '🐉', defaults: OROCHI_UI, groups: OROCHI_GROUPS,
    tip: 'previous and current day POC / VAH / VAL, naked POCs and the day\'s VWAP.',
    note: 'Thin lines across a day = the previous day\'s POC, VAH and VAL; the thick line = today\'s POC so far, dashed = today\'s value area. A naked POC is an earlier POC that price has not traded back through; it turns dotted when it does. A bin of 1 point suits NQ and gold: use a much smaller one on forex. For intraday charts. Levels only, no signals. Spot gold and similar feeds have no volume: Auto then reads Binance\'s perpetual.',
  });
  const volume = chartVolume(app);
  let cache: { key: string; bars: Bar[]; res: OrochiResult } | undefined;
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if ((app.cfg.timeframeMs || 60_000) >= 86_400_000) return drawNotice(g, tr, ID, 'Orochi Levels: needs an intraday chart');
    const vb = volume(S.src, S.custom);
    if (!vb) return;
    const day = S.day === 'auto' ? dayKindOf(app) : S.day;
    const key = `${S.bin}|${S.va}|${S.maxNaked}|${day}|${vb.key}`;
    if (vb.bars.length && cache?.key !== key) {
      const bars = vb.bars.map(toBar);
      cache = { key, bars, res: runOrochi(bars, { bin: S.bin, va: S.va, maxNaked: S.maxNaked }, day) };
    }
    const cs = vb.bars.length ? cache : undefined;
    let note = vb.note;
    if (cs) {
      inPlot(g, tr, () => draw(g, tr, cs.bars, cs.res));
      const d = cs.res.days[cs.res.days.length - 2];
      const lv = d?.levels;
      if (!cs.res.days.length) note ||= 'needs more than one day of bars';
      else if (lv && lv.vah - lv.val <= d.bin * 3) note ||= `bin size ${S.bin} is too large for this market`;
    }
    if (note) drawNotice(g, tr, ID, `Orochi Levels: ${note}`);
  };
  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, bars: Bar[], res: OrochiResult) => {
    const xR = tr.plotRight, bw = tr.barW ?? 8;
    const X = (i: number) => tr.tsToX(bars[i].t);
    const line = (x0: number, x1: number, p: number, col: string, w = 1, dash: number[] = []) => {
      if (x1 < 0 || x0 > xR) return;
      const y = Math.round(tr.pToY(p)) + 0.5;
      g.strokeStyle = col;
      g.lineWidth = w;
      g.setLineDash(dash);
      g.beginPath();
      g.moveTo(Math.max(0, x0), y);
      g.lineTo(Math.min(xR, x1), y);
      g.stroke();
    };
    const label = (txt: string, p: number, col: string) => {
      g.font = '600 10px system-ui, sans-serif';
      g.textAlign = 'right';
      g.textBaseline = 'bottom';
      g.fillStyle = col;
      g.fillText(txt, xR - 4, tr.pToY(p) - 2);
    };
    const li = res.days.length - 1;
    res.days.forEach((d, k) => {
      const x0 = X(d.from), x1 = k === li ? xR : X(d.to) + bw;
      const p = res.days[k - 1]?.levels;
      if (S.prev && p) {
        line(x0, x1, p.poc, S.cPoc, k === li ? 1.5 : 1);
        line(x0, x1, p.vah, S.cVa);
        line(x0, x1, p.val, S.cVa);
        if (k === li) (label('pPOC', p.poc, S.cPoc), label('pVAH', p.vah, S.cVa), label('pVAL', p.val, S.cVa));
      }
      if (S.dev && k === li && d.levels) {
        line(x0, x1, d.levels.poc, S.cPoc, 3);
        line(x0, x1, d.levels.vah, S.cVa, 1.5, [6, 4]);
        line(x0, x1, d.levels.val, S.cVa, 1.5, [6, 4]);
        label('POC', d.levels.poc, S.cPoc), label('VAH', d.levels.vah, S.cVa), label('VAL', d.levels.val, S.cVa);
      }
    });
    if (S.naked)
      for (const q of res.naked) {
        // The previous day's POC is already drawn as pPOC.
        if (q.hit === undefined && !(S.prev && q.from === res.days[li]?.from)) label('nPOC', q.p, S.cNaked);
        line(X(q.from), q.hit === undefined ? xR : X(q.hit) + bw / 2, q.p, q.hit === undefined ? S.cNaked : alpha(S.cNaked, 0.5), 1, q.hit === undefined ? [6, 4] : [2, 3]);
      }
    g.setLineDash([]);
    if (!S.vwap) return;
    const i0 = Math.max(0, bars.length - 1 - Math.ceil(xR / Math.max(0.5, bw)) - Math.max(0, (app.fp?.bars.length ?? 0) - Math.ceil(tr.last)));
    const starts = new Set(res.days.map((d) => d.from));
    for (const k of S.band > 0 ? [0, S.band, -S.band] : [0]) {
      g.strokeStyle = k ? alpha(S.cVwap, 0.4) : S.cVwap;
      g.lineWidth = k ? 1 : 2;
      g.beginPath();
      let on = false;
      for (let i = i0; i < bars.length; i++) {
        const v = res.vwap[i] + k * res.dev[i];
        if (!Number.isFinite(v)) continue;
        const x = X(i) + bw / 2;
        if (x > xR + bw) break;
        if (on && !starts.has(i)) g.lineTo(x, tr.pToY(v));
        else g.moveTo(x, tr.pToY(v));
        on = true;
      }
      g.stroke();
    }
  };
}
