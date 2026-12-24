/**
 * Structure OS on the chart — Indicators & Strategies → Structure & Levels. Draws src/indicators/structureOs.ts (the
 * user's Pine script): swing and internal structure, the current range, session boxes and the bias / structure table.
 *
 * Usage (main.ts): mountStructureOs({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { Bar } from '../indicators/barTools';
import { type Point, runStructureOs, sosBias, type SosBreak, type SosEdge, type SosResult, type SosSession, sosSessions, sosStage } from '../indicators/structureOs';
import type { ChartTransform, ChartView } from './chart';
import { alpha, chartTool, closedBars, drawTable, inPlot, liveBarGate, paintBar, type ToolGroups } from './chartTool';
import { higherCandles, marketKey } from './sourceCandles';

const ID = 'structure-os';
type Size = 9 | 10 | 12 | 15;
export type SosUi = { enabled: boolean; cBull: string; cBear: string; size: Size; inSize: Size; style: 'Solid' | 'Dashed' | 'Dotted'; asia: string; london: string; ny: string; cAsia: string; cLondon: string; cNy: string } & Record<'swing' | 'labels' | 'bos' | 'choch' | 'inner' | 'iBos' | 'iChoch' | 'range' | 'dash' | 'sAsia' | 'sLondon' | 'sNy' | 'week' | 'candles' | 'alerts', boolean>;
export const SOS_UI: SosUi = { enabled: false, cBull: '#089981', cBear: '#f23645', size: 10, inSize: 9, style: 'Dashed', asia: '2000-0500', london: '0300-1200', ny: '0800-1700', cAsia: '#2962ff', cLondon: '#ff9800', cNy: '#9c27b0', swing: true, labels: true, bos: true, choch: true, inner: true, iBos: true, iChoch: true, range: true, dash: true, sAsia: true, sLondon: true, sNy: true, week: true, candles: false, alerts: true };
const SIZES = [[9, 'Tiny'], [10, 'Small'], [12, 'Normal'], [15, 'Large']] as const;
export const SOS_GROUPS: ToolGroups<SosUi> = [
  ['Swing structure', [{ k: 'swing', label: 'Show', type: 'check' }, { k: 'labels', label: 'HH / HL / LH / LL', type: 'check' }, { k: 'bos', label: 'BOS', type: 'check' }, { k: 'choch', label: 'CHoCH', type: 'check' }, { k: 'size', label: 'Text', options: SIZES }, { k: 'cBull', label: 'Bullish', type: 'color' }, { k: 'cBear', label: 'Bearish', type: 'color' }]],
  ['Internal structure', [{ k: 'inner', label: 'Show', type: 'check' }, { k: 'iBos', label: 'iBOS', type: 'check' }, { k: 'iChoch', label: 'iCHoCH', type: 'check' }, { k: 'inSize', label: 'Text', options: SIZES }]],
  ['Range and table', [{ k: 'range', label: 'Range lines', type: 'check' }, { k: 'style', label: 'Style', options: [['Solid', 'Solid'], ['Dashed', 'Dashed'], ['Dotted', 'Dotted']] }, { k: 'dash', label: 'Table', type: 'check' }, { k: 'candles', label: 'Colour bars by swing trend', type: 'check' }, { k: 'alerts', label: 'Alert on BOS / CHoCH', type: 'check' }]],
  ['Sessions (New York time)', [{ k: 'sAsia', label: 'Asia', type: 'check' }, { k: 'asia', label: 'hours', type: 'session' }, { k: 'cAsia', label: '', type: 'color' }, { k: 'sLondon', label: 'London', type: 'check' }, { k: 'london', label: 'hours', type: 'session' }, { k: 'cLondon', label: '', type: 'color' }, { k: 'sNy', label: 'New York', type: 'check' }, { k: 'ny', label: 'hours', type: 'session' }, { k: 'cNy', label: '', type: 'color' }, { k: 'week', label: 'Current week only', type: 'check' }]],
];
export const sosAlertText = (e: SosBreak, sym: string, f: (v: number) => string): string => `Structure OS · ${e.dir === 1 ? 'Bullish' : 'Bearish'} ${e.choch ? 'CHoCH' : 'BOS'} · ${sym}: close beyond ${f(e.p)}`;

export function mountStructureOs(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<SosUi>({
    app, id: ID, name: 'Structure OS', icon: '🧬', defaults: SOS_UI, groups: SOS_GROUPS,
    tip: 'swing and internal BOS / CHoCH, sessions, and weekly, daily and multi-timeframe bias.',
    note: 'A swing is confirmed after three closes in a row beyond the previous bar, so its label appears a few bars after the high or low itself. BOS = a close beyond the swing with the trend, CHoCH = against it. The table uses closed candles only. It marks structure and gives no entries.',
  });
  const higher = higherCandles(app, 400);
  const newBar = liveBarGate(app);
  let fmtP = String as (v: number) => string;
  let cache: { key: string; bars: Bar[]; res: SosResult; sess?: Array<[string, SosSession[]]>; sKey?: string } | undefined;
  let table: { key: string; rows: Array<[string, string, string]> } | undefined;
  const state = () => {
    const cb = closedBars(app);
    if (!cb) return undefined;
    if (cache?.key !== cb.key) {
      const bars = cb.bars();
      cache = { key: cb.key, bars, res: runStructureOs(bars) };
      const e = cache.res.swing[cache.res.swing.length - 1];
      if (newBar(marketKey(app), bars[bars.length - 1].t) && S.alerts && e?.i === bars.length - 1) app.pushEvent({ ts: Date.now(), level: 'info', text: sosAlertText(e, app.feed?.symbol ?? '', fmtP) });
    }
    const sKey = [S.sAsia, S.asia, S.sLondon, S.london, S.sNy, S.ny, S.week].join();
    if (cache.sKey !== sKey) {
      const { bars } = cache;
      const on = (app.cfg.timeframeMs || 60_000) < 86_400_000;
      const list: Array<[boolean, string, 'cAsia' | 'cLondon' | 'cNy']> = [[S.sAsia, S.asia, 'cAsia'], [S.sLondon, S.london, 'cLondon'], [S.sNy, S.ny, 'cNy']];
      cache.sess = on ? list.filter(([x]) => x).map(([, hours, col]) => [col, sosSessions(bars, hours, S.week)]) : [];
      cache.sKey = sKey;
    }
    return cache;
  };
  const rows = (res: SosResult): Array<[string, string, string]> => {
    const all = app.fp!.bars;
    const now = all[all.length - 1].start;
    const tf0 = app.cfg.timeframeMs || 60_000;
    const day = higher(86_400_000, now);
    const tfs = ([['H4', 14_400_000], ['1H', 3_600_000], ['15M', 900_000]] as const).map(([n, tf]) => [n, tf >= tf0 ? higher(tf, now) : 'n/a'] as const);
    const last = res.trend[res.trend.length - 1];
    const id = (x: Bar[] | string) => (typeof x === 'string' ? x : `${x.length}@${x[x.length - 1]?.t}`);
    const key = [marketKey(app), now, id(day), ...tfs.map((x) => id(x[1])), last, S.cBull, S.cBear].join('|');
    if (table?.key !== key) {
      const col = (d: number) => (d > 0 ? S.cBull : d < 0 ? S.cBear : '#9e9e9e');
      const word = (d: number) => (d > 0 ? 'Bullish' : d < 0 ? 'Bearish' : 'Neutral');
      const bias = (week: boolean): [string, string] => {
        const v = typeof day === 'string' ? day : (sosBias(day, week, now) ?? 'n/a');
        return [v, col(v.startsWith('Bull') ? 1 : v.startsWith('Bear') ? -1 : 0)];
      };
      table = {
        key,
        rows: [
          ['Weekly bias', ...bias(true)],
          ['Daily bias', ...bias(false)],
          ...tfs.map(([n, x]): [string, string, string] => {
            if (typeof x === 'string') return [`${n} structure`, x, '#9e9e9e'];
            const s = sosStage(x);
            return [`${n} structure`, `${s.stage} (${word(s.trend)})`, col(s.trend)];
          }),
          ['Chart structure', word(last), col(last)],
        ],
      };
    }
    return table.rows;
  };
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const cs = state();
    if (!cs) return;
    inPlot(g, tr, () => draw(g, tr, cs.bars, cs.res, cs.sess ?? []));
    if (S.dash) drawTable(g, tr, ID, 'STRUCTURE OS', rows(cs.res));
  };
  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, bars: Bar[], res: SosResult, sess: Array<[string, SosSession[]]>) => {
    const bw = tr.barW ?? 8;
    const i0 = Math.max(0, Math.floor(tr.first) - 1), i1 = Math.min(bars.length - 1, Math.ceil(tr.last) + 1);
    const X = (i: number) => tr.tsToX(bars[i].t) + bw / 2;
    for (const [col, list] of sess)
      for (const q of list) {
        if (q.to < i0 || q.from > i1) continue;
        const x = X(q.from) - bw / 2, y = tr.pToY(q.hi);
        g.fillStyle = alpha(S[col as 'cAsia'], 0.15);
        g.fillRect(x, y, X(q.to) + bw / 2 - x, tr.pToY(q.lo) - y);
      }
    if (S.candles) for (let i = i0; i <= i1; i++) if (res.trend[i]) paintBar(g, tr, bars[i], res.trend[i] === 1 ? S.cBull : S.cBear);
    const text = (at: Point, up: boolean, txt: string, col: string, size: number) => {
      if (at.i < i0 || at.i > i1) return;
      g.font = `600 ${size}px system-ui, sans-serif`;
      g.textAlign = 'center';
      g.textBaseline = up ? 'bottom' : 'top';
      g.fillStyle = col;
      g.fillText(txt, X(at.i), tr.pToY(at.p) + (up ? -4 : 4));
    };
    const col = (d: number, inner = false) => alpha(d === 1 ? S.cBull : S.cBear, inner ? 0.6 : 1);
    const edge = (e: SosEdge, c: string, style: string) => {
      if (!Number.isFinite(e.p)) return;
      const y = Math.round(tr.pToY(e.p)) + 0.5;
      g.strokeStyle = e.sure ? c : alpha(c.slice(0, 7), 0.4);
      g.lineWidth = 1;
      g.setLineDash(!e.sure || style === 'Dotted' ? [2, 3] : style === 'Dashed' ? [6, 4] : []);
      g.beginPath();
      g.moveTo(X(e.i), y);
      g.lineTo(X(bars.length - 1) + bw, y);
      g.stroke();
      g.setLineDash([]);
    };
    if (S.inner) {
      for (const e of res.inner) if (e.choch ? S.iChoch : S.iBos) text(e, e.dir === 1, e.choch ? 'iCHoCH' : 'iBOS', col(e.dir, true), S.inSize);
      if (res.innerRange) {
        edge(res.innerRange.hi, col(1, true), 'Dashed');
        edge(res.innerRange.lo, col(-1, true), 'Dashed');
      }
    }
    if (!S.swing) return;
    if (S.labels) for (const q of res.pivots) text(q, q.kind[1] === 'H', q.kind, col(q.kind[0] === 'H' ? 1 : -1), S.size);
    for (const e of res.swing) if (e.choch ? S.choch : S.bos) text(e, e.dir === 1, e.choch ? 'CHoCH' : 'BOS', col(e.dir), S.size);
    if (S.range) {
      edge(res.range.hi, col(1), S.style);
      edge(res.range.lo, col(-1), S.style);
    }
  };
}
