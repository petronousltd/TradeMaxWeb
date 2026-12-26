/**
 * CRT Core on the chart — Indicators & Strategies → ICT / SMC → CRT. Draws src/indicators/crtCore.ts (the user's Pine
 * script "CRT Core Remake"): a tag on every set-up, and for the newest ones the mother candle's box, its middle, the
 * edge on the other side with how the set-up ended, and the fail level while price closes beyond the swept side.
 *
 * Usage (main.ts): mountCrtCore({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { CRT_CORE_DEFAULTS, CRT_CORE_TFS, type CrtCoreParams, type CrtCoreResult, type CrtCoreSetup, crtCoreFrames, crtCoreName, crtCoreRecord, crtCoreTf, runCrtCore } from '../indicators/crtCore';
import type { ChartView } from './chart';
import { chartTool, closedBars, drawNotice, drawTable, hLine, inPlot, note, pick, tag, toolCache, type ToolGroups, viewOf, zone } from './chartTool';

const ID = 'crt-core';
export type CrtCoreUi = CrtCoreParams & Record<'table' | 'aNew' | 'aEnd', boolean> & { enabled: boolean; history: number; cLong: string; cShort: string; cFail: string };
export const CRT_CORE_UI: CrtCoreUi = { ...CRT_CORE_DEFAULTS, enabled: false, history: 4, table: true, aNew: true, aEnd: false, cLong: '#2fbf8f', cShort: '#f0616d', cFail: '#f08c4a' };
export const CRT_CORE_GROUPS: ToolGroups<CrtCoreUi> = [
  ['Timeframes', [{ k: 'tf1', label: 'First', options: CRT_CORE_TFS }, { k: 'tf2', label: 'Second', options: CRT_CORE_TFS }, { k: 'tf3', label: 'Third', options: CRT_CORE_TFS }]],
  ['Rules', [{ k: 'maxWick', label: 'Max wick, % of the first candle\'s body', num: [0, 1000, 'any'] }, { k: 'closeLimit', label: 'Close limit, % back into the range', num: [5, 50, 'any'] }, { k: 'failPct', label: 'Fail level, % beyond the range', num: [0, 500, 'any'] }, { k: 'rev', label: 'Reversal', type: 'check' }, { k: 'cont', label: 'Continuation', type: 'check' }]],
  ['Alerts', [{ k: 'aNew', label: 'New set-up', type: 'check' }, { k: 'aEnd', label: 'Set-up reached or failed', type: 'check' }]],
  ['Show', [{ k: 'history', label: 'Set-ups with levels, per timeframe', num: [1, 100, 1] }, { k: 'table', label: 'Status table', type: 'check' }, { k: 'cLong', label: 'Long', type: 'color' }, { k: 'cShort', label: 'Short', type: 'color' }, { k: 'cFail', label: 'Fail level', type: 'color' }]],
];

export const crtCoreAlertText = (s: CrtCoreSetup, sym: string, f: (v: number) => string): string =>
  s.end === undefined ? `CRT Core · ${crtCoreName(s)} · ${sym} · edge ${f(s.edge)} · fail level ${f(s.fail)}` : `CRT Core · ${crtCoreName(s)} ${s.result} · ${sym} · edge ${f(s.edge)}`;

export function mountCrtCore(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<CrtCoreUi>({
    app, id: ID, name: 'CRT Core', icon: '🕯', defaults: CRT_CORE_UI, groups: CRT_CORE_GROUPS,
    tip: 'a candle that takes one side of the candle before it and closes back inside, on three timeframes.',
    note: 'The box is the first candle. The next one traded beyond one side and closed back inside, so the other side (the thick edge line) is the level to watch. R = reversal: the first candle pointed the other way. C = continuation. The orange fail level shows only while price closes beyond the swept side. A new set-up on the same timeframe waits until the last one failed or a whole candle touched its edge. Candles are built from the chart\'s bars on the New York day (18:00 start), so the chart must be at or below each timeframe. Marks only: no entries, no stops. Closed bars only; not advice.',
  });
  const run = toolCache<CrtCoreResult>(app);
  let fmtP = String as (v: number) => string;
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const cb = closedBars(app);
    if (!cb) return;
    const p = pick<CrtCoreParams>(S, CRT_CORE_DEFAULTS);
    if (!crtCoreFrames(p).length) return drawNotice(g, tr, ID, 'CRT Core: pick a timeframe in its settings');
    const { bars, res } = run(`${JSON.stringify(p)}|${cb.key}`, cb.bars, (b) => runCrtCore(b, p, app.cfg.timeframeMs || 60_000), (r, _b, li) => {
      for (const s of r.setups) {
        if ((S.aEnd && s.end === li) || (S.aNew && s.i === li)) app.pushEvent({ ts: Date.now(), level: 'signal', text: crtCoreAlertText(s, app.feed?.symbol ?? '', fmtP) });
      }
    });
    if (!res.frames.some((f) => f.ok)) return drawNotice(g, tr, ID, 'CRT Core: use a smaller chart timeframe, or pick bigger ones');
    const li = bars.length - 1;
    const col = (s: CrtCoreSetup) => (s.dir === 1 ? S.cLong : S.cShort);
    const shown = new Set(res.frames.flatMap((f) => res.setups.filter((s) => s.tf === f.tf).slice(-S.history)));
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      const texts: Array<[x: number, y: number]> = [];
      for (const s of shown) {
        const c = col(s), x0 = w.X(s.i), x1 = w.X(s.end ?? li + 1);
        zone(g, tr, w.X(s.from) - w.bw / 2, x0 + w.bw / 2, s.hi, s.lo, c, 0.1, 0.9);
        hLine(g, tr, x0, x1, (s.hi + s.lo) / 2, '#8a8f9c', 1, [6, 4]);
        hLine(g, tr, x0, x1, s.edge, c, 2);
        for (const [a, z] of s.outside) hLine(g, tr, w.X(a) - w.bw / 2, w.X(z) + w.bw / 2, s.fail, S.cFail, 1, [6, 4]);
        if (x1 < 0 || x0 > tr.plotRight) continue;
        // Timeframes often share an edge: a text that would cover another one moves away from the line.
        const x = Math.min(x1, tr.plotRight - 4);
        let y = tr.pToY(s.edge);
        while (texts.some(([tx, ty]) => Math.abs(tx - x) < 150 && Math.abs(ty - y) < 11)) y -= s.dir * 11;
        texts.push([x, y]);
        note(g, `${crtCoreTf(s.tf)} CRT edge${s.result ? `, ${s.result}` : ''}`, x, y, c, 'right', s.dir);
      }
      // Set-ups of several timeframes on one bar: their tags stack.
      const used = new Map<string, number>();
      for (const s of res.setups) {
        if (!w.inView(s.i)) continue;
        const k = `${s.i}|${s.dir}`, n = used.get(k) ?? 0;
        used.set(k, n + 1);
        tag(g, w.X(s.i), tr.pToY(s.dir === 1 ? bars[s.i].l : bars[s.i].h) + s.dir * (14 + n * 16), `${crtCoreTf(s.tf)} ${s.dir === 1 ? 'Long' : 'Short'} ${s.reversal ? 'R' : 'C'}`, col(s));
      }
    });
    if (S.table) {
      const rec = crtCoreRecord(res.setups);
      drawTable(g, tr, ID, 'CRT CORE', [
        ...res.frames.map(({ tf, ok, live: s }): [string, string, string] => (!ok ? [crtCoreTf(tf), 'needs a smaller chart', '#9e9e9e'] : !s ? [crtCoreTf(tf), 'Waiting', '#9e9e9e'] : [crtCoreTf(tf), `${s.dir === 1 ? 'Long' : 'Short'} ${s.reversal ? 'R' : 'C'} · ${s.hit ? 'edge hit' : `edge ${fmtP(s.edge)}`}`, col(s)])),
        ['Edge before fail', rec.of ? `${rec.hit} of ${rec.of}` : '–'],
      ]);
    }
  };
}
