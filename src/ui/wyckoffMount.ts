/**
 * Wyckoff Accumulation on the chart — Indicators & Strategies → Flow & Reversal → Order-flow & auction models. Draws
 * src/indicators/wyckoffAccumulation.ts: range, phases A to E, the events with arrows, the two possible paths and the
 * trades with their record.
 *
 * Usage (main.ts): mountWyckoff({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { longTarget, rangeHeight, runWyckoff, type Schematic, shortTarget, WY_DEFAULTS, WY_NAMES, type WyKind, type WyParams, type WyResult, type WyTrade } from '../indicators/wyckoffAccumulation';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartTransform, ChartView } from './chart';
import { chartTool, drawNotice, drawTable, hLine, inPlot, pick, toBar, toolCache, type ToolGroups, tradeMarks, tradeOutText, tradePanel, tradeText, viewOf, zone } from './chartTool';
import { dirOf } from './perfPanel';
import { chartVolume, VOLUME_SOURCES, type VolumeSource } from './sourceCandles';

const ID = 'wyckoff-accumulation', NAME = 'Wyckoff Accumulation';
export type WyUi = WyParams & { enabled: boolean; src: VolumeSource; custom: string; keep: number; gap: number; pathFrom: 'B' | 'C' } & Record<'box' | 'springZone' | 'cause' | 'paths' | 'zig' | 'labels' | 'heads' | 'marks' | 'table' | 'aFound' | 'aSpring' | 'aSos' | 'aBreak' | 'aFail' | 'aOut', boolean> & Record<'cA' | 'cB' | 'cC' | 'cUp' | 'cDown' | 'cText', string>;
export const WY_UI: WyUi = {
  ...WY_DEFAULTS, enabled: false, src: 'auto', custom: 'binance:XAUUSDT', keep: 10, gap: 2, pathFrom: 'B', box: true, springZone: true, cause: true, paths: true, zig: false, labels: true, heads: true, marks: true, table: true,
  aFound: false, aSpring: true, aSos: true, aBreak: true, aFail: false, aOut: true, cA: '#f2a93b', cB: '#2eb5c4', cC: '#e8913a', cUp: '#4caf50', cDown: '#e5484d', cText: '#1fa3b8',
};
export const WY_GROUPS: ToolGroups<WyUi> = [
  ['Swings', [{ k: 'mapLen', label: 'Swing length (bars each side)', num: [2, 50, 1] }]],
  ['Phase A · climax', [{ k: 'trendLen', label: 'Climax = lowest low of (bars)', num: [10, 300, 1] }, { k: 'reqClx', label: 'Needs heavy volume or a wide candle', type: 'check' }, { k: 'volMult', label: 'Volume (× average)', num: [0.5, 20, 'any'] }, { k: 'rngMult', label: 'Candle (× ATR)', num: [0.3, 20, 'any'] }, { k: 'arMin', label: 'Min rally (ATR)', num: [0.5, 50, 'any'] }, { k: 'stMax', label: 'Test in the lower part (0–1)', num: [0.1, 0.9, 'any'] }]],
  ['Phases B and C', [{ k: 'tol', label: 'Tolerance below the climax (ATR)', num: [0.1, 20, 'any'] }, { k: 'minSwings', label: 'Min swings before weakness / spring', num: [2, 20, 1] }, { k: 'sowRange', label: 'Weakness: candle (× ATR)', num: [0.5, 20, 'any'] }, { k: 'sowPos', label: 'Weakness: close below this part from the top (0–1)', num: [0.3, 0.95, 'any'] }, { k: 'springMax', label: 'Spring: max depth (ATR)', num: [0.25, 20, 'any'] }, { k: 'springBars', label: 'Spring: back above within (bars)', num: [1, 30, 1] }, { k: 'fail', label: 'Dropped beyond the range by (ATR)', num: [1, 20, 'any'] }, { k: 'maxAge', label: 'Max age (bars, 0 = off)', num: [0, 5000, 1] }]],
  ['Phase D', [{ k: 'sos', label: 'Strength: close above support by (ATR)', num: [0.1, 20, 'any'] }]],
  ['Trades', [{ k: 'entry', label: 'Long at', options: [['sos', 'the sign of strength (phase D)'], ['break', 'the break of the range high (phase E)'], ['off', 'Off (schematic only)']] }, { k: 'pad', label: 'Stop below the spring by (ATR)', num: [0, 10, 'any'] }, { k: 'target', label: 'Target', options: [['path', 'the long target of the path'], ['height', 'range high + height of the range'], ['rr', 'reward : risk']] }, { k: 'rr', label: 'Reward : risk', num: [0.1, 50, 'any'] }, { k: 'minRr', label: 'Min reward : risk (0 = off)', num: [0, 20, 'any'] }]],
  ['Paths', [{ k: 'paths', label: 'Show the possible paths', type: 'check' }, { k: 'pathFrom', label: 'From', options: [['B', 'phase B, after the test'], ['C', 'phase C, after the spring']] }, { k: 'shortMult', label: 'Short target (× range below the spring)', num: [0.1, 20, 'any'] }, { k: 'longMult', label: 'Long target (× range above the high)', num: [0, 20, 'any'] }]],
  ['Volume', [{ k: 'src', label: 'Source', options: VOLUME_SOURCES }, { k: 'custom', label: 'Custom market', type: 'market' }]],
  ['Alerts', [{ k: 'aFound', label: 'Climax, rally, test, weakness', type: 'check' }, { k: 'aSpring', label: 'Spring', type: 'check' }, { k: 'aSos', label: 'Sign of strength', type: 'check' }, { k: 'aBreak', label: 'Range high broken', type: 'check' }, { k: 'aFail', label: 'Attempt dropped', type: 'check' }, { k: 'aOut', label: 'Trade closed', type: 'check' }]],
  ['Show', [{ k: 'box', label: 'Range', type: 'check' }, { k: 'springZone', label: 'Spring zone', type: 'check' }, { k: 'cause', label: 'Cause line', type: 'check' }, { k: 'labels', label: 'Events', type: 'check' }, { k: 'heads', label: 'Phases', type: 'check' }, { k: 'zig', label: 'Swing zigzag', type: 'check' }, { k: 'marks', label: 'Trades', type: 'check' }, { k: 'table', label: 'Table', type: 'check' }, { k: 'keep', label: 'Finished schematics kept', num: [0, 50, 1] }, { k: 'gap', label: 'Phase names below the range (ATR)', num: [0.5, 20, 'any'] }, { k: 'cA', label: 'Phase A', type: 'color' }, { k: 'cB', label: 'Phase B', type: 'color' }, { k: 'cC', label: 'Phase C', type: 'color' }, { k: 'cUp', label: 'Phases D, E and long', type: 'color' }, { k: 'cDown', label: 'Weakness and short', type: 'color' }, { k: 'cText', label: 'Events of phase A', type: 'color' }]],
];

/** Phase and what comes next. */
export function wyStatus(s: Schematic | undefined): [phase: string, next: string] {
  return s ? ({ 1: ['A', 'waits for the rally'], 2: ['A', 'waits for the test'], 3: ['B', 'waits for the spring'], 4: ['C', 'waits for strength'], 5: ['D', 'waits for a close above the range'], 7: ['E', 'complete'] } as const)[s.stage] as unknown as [string, string] : ['–', 'looks for a climax'];
}
export const wyTail = (s: Pick<Schematic, 'stage'>): string => (s.stage === 5 ? 'phase D: strength after the spring' : 'phase E: range high broken');
export const wyEntryText = (t: WyTrade, sym: string, f: (v: number) => string, broke: boolean): string => tradeText(NAME, t, sym, f, wyTail({ stage: broke ? 7 : 5 }));
export const wyEventText = (kind: WyKind, sym: string, price: string): string => `${NAME} · ${WY_NAMES[kind]} · ${sym} · close ${price}`;

export function mountWyckoff(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<WyUi>({
    app, id: ID, name: NAME, icon: '🏗️', defaults: WY_UI, groups: WY_GROUPS, perf: true,
    tip: 'a trading range followed through phases A to E: climax, rally, test, weakness, spring, strength.',
    note: 'A swing low on heavy volume (selling climax), a rally and a test build the range (A). Then it swings between support and range high (B), dips below support and comes back (spring, C), shows strength (D) and leaves the range upwards (E). An attempt that breaks out of the range too far, or gets too old, is dropped. Swings count only once they are confirmed, so each event appears some bars after its candle, and an attempt can still be dropped until phase E. The dashed paths show what could happen, they are drawn by a fixed pattern and are no forecast. The original marks events only; the trades are our own rules: long at the close that shows strength, stop below the spring, target = the long target of the path. Finished schematics are the ones that worked, so the chart looks better than the record: judge by the record, which also holds the trades of dropped attempts. No spread or commission in it. Closed bars only; not advice.',
  });
  const volume = chartVolume(app), run = toolCache<WyResult>(app);
  let fmtP = String as (v: number) => string;
  const read = (tr: ChartTransform) => {
    if (!S.enabled || tr.priceBased) return undefined;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const p = pick<WyParams>(S, WY_DEFAULTS), sym = app.feed?.symbol ?? '', vb = volume(S.src, S.custom);
    if (!vb || vb.bars.length < 3) return { note: vb?.note };
    const got = run(`${JSON.stringify(p)}|${vb.key}`, () => vb.bars.map(toBar), (b) => runWyckoff(b, p), (r, b, li) => {
      const say = (level: 'info' | 'signal', text: string) => app.pushEvent({ ts: Date.now(), level, text });
      const on: Record<WyKind, boolean> = { SC: S.aFound, AR: S.aFound, ST: S.aFound, SOW: S.aFound, SPRING: S.aSpring, SOS: S.aSos, E: S.aBreak, FAIL: S.aFail };
      const out = r.trades.slice(-2).find((t) => t.exitI === li), t = r.trades[r.trades.length - 1];
      if (S.aOut && out) say('info', tradeOutText(NAME, out, sym, fmtP(out.win ? out.target : out.stop)));
      for (const e of r.events) {
        if (e.i !== li || !on[e.kind]) continue;
        if (t?.i === li && (e.kind === 'SOS' || e.kind === 'E')) say('signal', wyEntryText(t, sym, fmtP, e.kind === 'E') + dirSuffix(dirOf(ID), t));
        else say('info', wyEventText(e.kind, sym, fmtP(b[li].c)));
      }
    });
    return { note: vb.note, p, ...got };
  };

  const prevU = chart.underlay;
  chart.underlay = (g, tr) => {
    prevU?.(g, tr);
    const d = read(tr);
    if (!d || !('bars' in d)) return;
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, d.bars), li = d.bars.length - 1;
      for (const s of [...(S.keep ? d.res.done.slice(-S.keep) : []), ...(d.res.now ? [d.res.now] : [])]) {
        if (!s.ar) continue;
        const end = w.X(s.eI === undefined ? li + 6 : s.eI + 14);
        if (S.box) {
          zone(g, tr, w.X(s.sc.i - 2), end, s.hi, s.lo, '#9aa0aa', 0.08);
          g.strokeStyle = '#9aa0aacc';
          g.setLineDash([1, 3]);
          g.strokeRect(w.X(s.sc.i - 2), tr.pToY(s.hi), end - w.X(s.sc.i - 2), tr.pToY(s.lo) - tr.pToY(s.hi));
          g.setLineDash([]);
        }
        if (S.springZone && s.spring) zone(g, tr, w.X(s.underI ?? s.spring.i), end, s.lo, s.spring.p, S.cC, 0.28, 0.45);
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
    const { bars, res, p } = d, li = bars.length - 1, now = res.now;
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars), Y = (v: number) => tr.pToY(v);
      g.font = '600 10px system-ui, sans-serif';
      g.textBaseline = 'middle';
      const words = (lines: string[], x: number, y: number, col: string, align: CanvasTextAlign = 'center') => {
        g.font = '600 10px system-ui, sans-serif';
        g.textBaseline = 'middle';
        g.textAlign = align;
        lines.forEach((t, k) => {
          const cy = y + (k - (lines.length - 1) / 2) * 12;
          g.strokeStyle = 'rgba(0,0,0,0.75)';
          g.lineWidth = 3;
          g.strokeText(t, x, cy);
          g.fillStyle = col;
          g.fillText(t, x, cy);
        });
      };
      const arrow = (x0: number, y0: number, x1: number, y1: number, col: string, width = 1.5) => {
        const a = Math.atan2(y1 - y0, x1 - x0);
        g.strokeStyle = col;
        g.lineWidth = width;
        g.beginPath();
        g.moveTo(x0, y0);
        g.lineTo(x1, y1);
        for (const q of [-0.5, 0.5]) {
          g.moveTo(x1, y1);
          g.lineTo(x1 - 7 * Math.cos(a + q), y1 - 7 * Math.sin(a + q));
        }
        g.stroke();
      };
      /** An event: its name above, below or left of the point, with an arrow to it. */
      const event = (lines: string[], i: number, price: number, where: 'up' | 'down' | 'left', col: string) => {
        const x = w.X(i), y = Y(price);
        if (x < -80 || x > tr.plotRight + 80) return;
        if (where === 'left') {
          const x0 = x - Math.max(24, (p.mapLen + 2) * w.bw);
          arrow(x0, y, x - 2, y, col);
          return words(lines, x0 - 4, y, col, 'right');
        }
        const k = where === 'up' ? -1 : 1;
        arrow(x, y + k * 30, x, y + k * 3, col);
        words(lines, x, y + k * (34 + lines.length * 6), col);
      };
      const border = (i: number, s: Schematic, foot: number) => {
        const x = Math.round(w.X(i)) + 0.5;
        g.strokeStyle = S.cA;
        g.lineWidth = 1;
        g.setLineDash([4, 4]);
        g.beginPath();
        g.moveTo(x, Y(s.hi) - 26);
        g.lineTo(x, foot + 30);
        g.stroke();
        g.setLineDash([]);
      };
      if (S.zig) {
        const from = now?.zzI ?? res.done[res.done.length - 1]?.zzI ?? 0, pts = res.swings.filter((q) => q.i >= from);
        g.strokeStyle = '#c5c9d3';
        g.lineWidth = 1;
        g.beginPath();
        pts.forEach((q, k) => (k ? g.lineTo(w.X(q.i), Y(q.p)) : g.moveTo(w.X(q.i), Y(q.p))));
        g.lineTo(w.X(li), Y(bars[li].c));
        g.stroke();
      }
      for (const s of [...(S.keep ? res.done.slice(-S.keep) : []), ...(now ? [now] : [])]) {
        const live = s === now, end = live ? li + 6 : s.eI! + 14;
        if (w.X(end) < 0 || w.X(s.sc.i - 2) > tr.plotRight) continue;
        const top = Number.isNaN(s.hi) ? bars[s.sc.i].h : s.hi, view = { ...s, hi: top }, foot = Math.max(Y(Math.min(s.lo, s.spring?.p ?? s.lo) - S.gap * s.atr), Y(s.lo) + 34);
        if (S.labels) {
          event(['Possible selling', 'climax / demand'], s.sc.i, s.sc.p, 'left', S.cText);
          if (s.ar) event(['Automatic', 'rally'], s.ar.i, s.ar.p, 'up', S.cText);
          if (s.st) event(['Secondary', 'test'], s.st.i, s.st.p, 'down', S.cText);
          if (s.sow) event(['Sign of weakness'], s.sow.i, s.sow.p, 'left', S.cDown);
          if (s.spring) event(['Spring'], s.spring.i, s.spring.p, 'left', S.cUp);
          if (s.sosI !== undefined) event(['Sign of strength', s.eI === undefined ? '(pending)' : '(confirmed)'], s.sosI, bars[s.sosI].h, 'up', S.cUp);
        }
        if (S.heads) {
          for (const i of [s.sc.i, s.st && s.ar!.i, s.cI, s.sosI, s.eI]) if (i !== undefined) border(i, view, foot);
          const head = (i0: number, i1: number, name: string, sub: string, col: string) => {
            const x0 = w.X(i0) + 3, x1 = Math.max(w.X(i1) - 3, x0 + 4), wide = x1 - x0;
            g.fillStyle = col;
            g.fillRect(x0, foot, wide, 3);
            g.font = '600 10px system-ui, sans-serif';
            const full = `Phase ${name}`, fits = g.measureText(full).width <= wide + 4;
            words(fits ? [full, ...(sub && g.measureText(sub).width <= wide + 4 ? [sub] : [])] : [name], (x0 + x1) / 2, foot + (fits && sub ? 18 : 12), col);
          };
          const last = live ? li : end;
          head(s.sc.i, s.st ? s.ar!.i : li, 'A', 'range forms', S.cA);
          if (s.st) head(s.ar!.i, s.cI ?? last, 'B', 'building cause', S.cB);
          if (s.cI !== undefined) head(s.cI, s.sosI ?? last, 'C', 'spring', S.cC);
          if (s.sosI !== undefined) head(s.sosI, s.eI ?? end, 'D', '', S.cUp);
          if (s.eI !== undefined) head(s.eI, end, 'E', '', S.cUp);
        }
        if (S.cause && s.st) {
          const x0 = w.X(s.ar!.i + 1), x1 = w.X(Math.max(s.cI ?? li, s.ar!.i + 3)), y = Y(s.hi + 0.35 * s.atr);
          g.fillStyle = S.cB;
          g.fillRect(x0, y - 1, x1 - x0, 2);
          if (x1 - x0 > 90) words(['Cause building'], (x0 + x1) / 2, y - 9, S.cB);
        }
        if (live && S.paths && s.stage >= (S.pathFrom === 'C' ? 4 : 3)) {
          const all = app.fp!.bars as FootprintBar[], x0 = w.X(li), y0 = Y(all[all.length - 1].close), base = s.spring?.p ?? s.lo, h = rangeHeight(s);
          // As wide as the script's, but squeezed into the room at the right when there is some.
          const want = Math.max(p.mapLen * 2, 5) * w.bw, step = Math.min(want, Math.max(16, (tr.plotRight - x0 - 60) / 5));
          const path = (levels: number[], col: string, text: string, k: 1 | -1) => {
            let [x, y] = [x0, y0];
            levels.forEach((v, n) => {
              const nx = x0 + (n + 1) * step, ny = Y(v);
              if (n === levels.length - 1) arrow(x, y, nx, ny, col, 2);
              else {
                g.strokeStyle = col;
                g.lineWidth = 2;
                g.beginPath();
                g.moveTo(x, y);
                g.lineTo(nx, ny);
                g.stroke();
              }
              [x, y] = [nx, ny];
            });
            words([text], Math.min(x, tr.plotRight - 60), y + k * 12, col);
          };
          g.globalAlpha = 0.8;
          path([...[0.2, 0.05, 0.4, 0.2].map((q) => base - q * h), shortTarget(s, p)], S.cDown, `Short target ~ ${fmtP(shortTarget(s, p))}`, 1);
          path([...[0.35, 0.2, 0.65, 0.5].map((q) => s.lo + q * h), longTarget(s, p)], S.cUp, `Long target ~ ${fmtP(longTarget(s, p))}`, -1);
          g.globalAlpha = 1;
          hLine(g, tr, x0, x0 + 6 * step, base, S.cDown, 1, [5, 4]);
          hLine(g, tr, x0, x0 + 6 * step, s.hi, S.cUp, 1, [1, 3]);
        }
      }
      if (S.marks) tradeMarks(g, tr, w, ID, res.trades, bars, S.cUp, S.cDown);
    });
    if (S.table) {
      const [phase, next] = wyStatus(now), x = (v: number | undefined) => (v === undefined ? '–' : `${v.toFixed(1)}×`);
      drawTable(g, tr, ID, 'WYCKOFF ACCUMULATION', [
        ['Phase', phase, { A: S.cA, B: S.cB, C: S.cC }[phase] ?? (now ? S.cUp : '#ffffff')],
        ['Now', next],
        ...(now ? [['Volume: climax', x(now.vol.sc)], ['Weakness', x(now.vol.sow)], ['Spring', x(now.vol.spring)]] as const : []),
      ]);
    }
    if (p.entry !== 'off') tradePanel(g, tr, app, ID, 'WYCKOFF ACCUMULATION', res, bars, res.trades, () => S.enabled, [['SCHEMATICS', `${res.done.length} done, ${res.failed} dropped`]]);
  };
}
