/**
 * Order Block Retest on the chart — Indicators & Strategies → ICT / SMC → FVG · OTE · zones. Draws src/indicators/obRetest.ts:
 * the broken swing, the block, its retest and entry, the open position, the trail of closed trades and their result.
 *
 * Usage (main.ts): mountObRetest({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { barsLeft, type Block, H4, nearEdge, OB_DEFAULTS, type ObOut, type ObParams, type ObResult, type ObTrade, runObRetest } from '../indicators/obRetest';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartTransform, ChartView } from './chart';
import { chartTool, closedBars, drawNotice, drawTable, hLine, inPlot, note, pick, tag, toolCache, type ToolGroups, tradePanel, viewOf, zone } from './chartTool';
import { dirFlipped, dirOf } from './perfPanel';
import { higherCandles } from './sourceCandles';

const ID = 'ob-retest', NAME = 'Order Block Retest';
export type ObUi = ObParams & { enabled: boolean; past: number; lost: number } & Record<'bos' | 'steps' | 'box' | 'trail' | 'live' | 'table' | 'aBlock' | 'aTouch' | 'aIn' | 'aOut', boolean> & Record<'cLong' | 'cShort' | 'cWin' | 'cLoss', string>;
export const OB_UI: ObUi = {
  ...OB_DEFAULTS, enabled: false, past: 10, lost: 5, bos: true, steps: true, box: true, trail: true, live: true, table: true, aBlock: true, aTouch: true, aIn: true, aOut: true,
  cLong: '#3fc1ff', cShort: '#ffb020', cWin: '#26d68a', cLoss: '#ff5c6c',
};
export const OB_GROUPS: ToolGroups<ObUi> = [
  ['Order block', [{ k: 'swingLen', label: 'Swing length (bars each side)', num: [2, 20, 1] }, { k: 'minWidth', label: 'Min height (ATR)', num: [0.2, 3, 'any'] }, { k: 'disp', label: 'Displacement candle (ATR, 0 = off)', num: [0, 3, 'any'] }]],
  ['Entry', [{ k: 'retestBars', label: 'Back within (bars)', num: [6, 300, 1] }, { k: 'confirmBars', label: 'Rejection close within (bars)', num: [1, 100, 1] }, { k: 'buffer', label: 'Stop beyond the block by (ATR)', num: [0, 2, 'any'] }, { k: 'trend', label: 'Trend filter', options: [['off', 'Off'], ['ema', 'EMA 200 of the chart'], ['h4', 'EMA 200 of 4h candles']] }]],
  ['Exit', [{ k: 'exit', label: 'Exit', options: [['runner', 'Runner (trailing stop)'], ['fixed', 'Fixed target'], ['leg', 'End of the breakout leg']] }, { k: 'trailR', label: 'Trail distance (R)', num: [1, 10, 'any'] }, { k: 'fixedR', label: 'Fixed target (R)', num: [0.5, 10, 'any'] }, { k: 'maxHold', label: 'Time exit (bars)', num: [10, 1000, 1] }]],
  ['Alerts', [{ k: 'aBlock', label: 'New order block', type: 'check' }, { k: 'aTouch', label: 'Retest', type: 'check' }, { k: 'aIn', label: 'Entry', type: 'check' }, { k: 'aOut', label: 'Trade closed', type: 'check' }]],
  ['Show', [{ k: 'bos', label: 'Structure breaks', type: 'check' }, { k: 'steps', label: 'Step labels', type: 'check' }, { k: 'box', label: 'Position box', type: 'check' }, { k: 'trail', label: 'Trail of closed trades', type: 'check' }, { k: 'live', label: 'Live labels', type: 'check' }, { k: 'table', label: 'Table', type: 'check' }, { k: 'past', label: 'Closed trades shown', num: [0, 30, 1] }, { k: 'lost', label: 'Blocks without entry shown', num: [0, 30, 1] }, { k: 'cLong', label: 'Long', type: 'color' }, { k: 'cShort', label: 'Short', type: 'color' }, { k: 'cWin', label: 'Profit', type: 'color' }, { k: 'cLoss', label: 'Loss', type: 'color' }]],
];

export const OUT_WORDS: Record<ObOut, string> = { entry: 'entry', broken: 'block broken', expired: 'expired', replaced: 'replaced', risk: 'risk out of range' };
export const HOW_WORDS: Record<NonNullable<ObTrade['how']>, string> = { target: 'target', stop: 'stop', trail: 'trailing stop', time: 'time exit' };
const R = (r: number): string => `${r >= 0 ? '+' : '−'}${Math.abs(r).toFixed(1)}R`;
/** `side a to b` of a block. */
const span = (k: Block, f: (v: number) => string): string => `${f(k.lo)} to ${f(k.hi)}`;
export const obExit = (t: Pick<ObTrade, 'target'>, p: Pick<ObParams, 'trailR'>, f: (v: number) => string): string => (Number.isFinite(t.target) ? `TP ${f(t.target)}` : `stop trails ${p.trailR}R, no fixed target`);
export const obEntryText = (t: ObTrade, sym: string, f: (v: number) => string, p: Pick<ObParams, 'trailR'>): string =>
  `${NAME} · ${t.dir === 1 ? 'LONG' : 'SHORT'} ${sym} @ ${f(t.entry)} · SL ${f(t.stop)} · ${obExit(t, p, f)} · block ${span(t.block, f)}`;
export const obOutText = (t: ObTrade, sym: string, f: (v: number) => string): string => `${NAME} · ${t.dir === 1 ? 'long' : 'short'} closed (${HOW_WORDS[t.how!]}) · ${sym} ${t.r! >= 0 ? '+' : ''}${t.r!.toFixed(2)}R · price ${f(t.exit!)}`;
export const obBlockText = (k: Block, sym: string, f: (v: number) => string, p: ObParams): string => `${NAME} · new ${k.dir === 1 ? 'long' : 'short'} block · ${sym} · ${span(k, f)} · retest within ${p.retestBars} bars`;
export const obTouchText = (k: Block, sym: string, f: (v: number) => string, p: ObParams): string =>
  `${NAME} · price is back in the ${k.dir === 1 ? 'long' : 'short'} block · ${sym} · needs a close ${k.dir === 1 ? 'above' : 'below'} ${f(nearEdge(k))} within ${p.confirmBars} bars`;

export function mountObRetest(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<ObUi>({
    app, id: ID, name: NAME, icon: '🧱', defaults: OB_UI, groups: OB_GROUPS, perf: true,
    tip: 'one set-up at a time: break of structure, order block, retest, rejection close, trailing stop.',
    note: 'A close beyond the last swing with a strong candle marks the order block where that move began. Price must come back to it in time and close back out: that close is the entry, the stop is beyond the block. The runner has no target: its stop follows the best price at 4R, so it reaches the entry only at +4R. Most trades then end at the stop and a few long runs carry the record; long losing streaks are normal. The green area of a closed trade shows how far price went, not the result: the result is the label at the exit. Built for 15m to 1h; its author picked the defaults with past data in view, so past figures flatter it. After an open "Order Block Retest Entry Engine" script by tradewsamet, same rules and defaults. No spread or commission in the record. Closed bars only; not advice.',
  });
  const higher = higherCandles(app, 3000), run = toolCache<ObResult>(app);
  let fmtP = String as (v: number) => string;
  const read = (tr: ChartTransform) => {
    if (!S.enabled || tr.priceBased) return undefined;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const cb = closedBars(app), tf = app.cfg.timeframeMs || 60_000;
    if (!cb) return undefined;
    const p = pick<ObParams>(S, OB_DEFAULTS), sym = app.feed?.symbol ?? '', c = cb.bars();
    if (p.trend === 'h4' && tf > H4) return { note: 'the 4h trend filter needs a chart of 4h or less' };
    const old = p.trend === 'h4' && c.length ? higher(H4, c[c.length - 1].t + tf) : [];
    if (old === '…') return { note: 'loading 4h candles…' };
    const h = old === 'n/a' ? [] : old;
    const got = run(`${JSON.stringify(p)}|${h.length}@${h[h.length - 1]?.t}|${cb.key}`, () => c, (b) => runObRetest(b, p, h), (r, _b, li) => {
      const say = (level: 'info' | 'signal', text: string) => app.pushEvent({ ts: Date.now(), level, text });
      const t = r.trades[r.trades.length - 1], out = r.trades.slice(-2).find((x) => x.exitI === li), w = r.wait;
      if (S.aOut && out) say('info', obOutText(out, sym, fmtP));
      if (S.aBlock && w?.armI === li) say('info', obBlockText(w, sym, fmtP, p));
      if (S.aTouch && w?.touchI === li) say('info', obTouchText(w, sym, fmtP, p));
      if (S.aIn && t?.i === li) say('signal', obEntryText(t, sym, fmtP, p) + dirSuffix(dirOf(ID), { ...t, target: Number.isFinite(t.target) ? t.target : undefined }));
    });
    return { note: p.trend === 'h4' && h.length < 200 ? `the 4h trend filter needs 200 closed candles, this feed has ${h.length}` : p.trend === 'ema' && c.length < 200 ? 'the EMA 200 needs 200 bars' : '', p, ...got };
  };
  /** What is drawn: the last closed trades, the last blocks without entry, and what is open now. */
  const shown = (res: ObResult) => {
    const done = res.trades.filter((t) => t.exitI !== undefined), open = res.trades.find((t) => t.exitI === undefined);
    return { open, trades: [...(S.past ? done.slice(-S.past) : []), ...(open ? [open] : [])], lost: S.lost ? res.blocks.filter((k) => k.out && k.out !== 'entry').slice(-S.lost) : [] };
  };

  const prevU = chart.underlay;
  chart.underlay = (g, tr) => {
    prevU?.(g, tr);
    const d = read(tr);
    if (!d || !('bars' in d)) return;
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, d.bars), li = d.bars.length - 1, { trades, lost, open } = shown(d.res), L = (i: number) => w.X(i) - w.bw / 2;
      const block = (k: Block, end: number, faint: boolean) => {
        const c = k.dir === 1 ? S.cLong : S.cShort, x0 = L(k.obI), x1 = w.X(end), far = k.dir === 1 ? k.lo : k.hi;
        if (x1 < 0 || x0 > tr.plotRight) return;
        zone(g, tr, x0, x1, k.hi, k.lo, c, faint ? 0.06 : 0.15);
        if (k.orgI > k.obI) zone(g, tr, x0, w.X(k.orgI), k.hi, k.lo, c, faint ? 0.04 : 0.1);
        g.globalAlpha = faint ? 0.4 : 1;
        hLine(g, tr, x0, x1, nearEdge(k), c, faint ? 1 : 1.5);
        hLine(g, tr, x0, x1, far, c, 1);
        hLine(g, tr, x0, x1, (k.hi + k.lo) / 2, c, 1, [1, 3]);
        g.globalAlpha = 1;
      };
      for (const k of lost) block(k, k.endI!, true);
      for (const t of trades) block(t.block, t.i, false);
      if (d.res.wait) block(d.res.wait, li + 8, false);
      if (dirFlipped(ID)) return;
      for (const t of trades) {
        const e = t.exitI ?? li, x0 = w.X(t.i), risk = Math.abs(t.entry - t.stop), bestR = Math.abs(t.best.p - t.entry) / risk;
        if (w.X(e) < 0 || x0 > tr.plotRight) continue;
        if (t === open) {
          if (!S.box) continue;
          const x1 = w.X(li + 8), lock = (t.stopNow - t.entry) * t.dir > 0, goal = Number.isFinite(t.target) ? t.target : t.best.p, from = lock ? t.stopNow : t.entry;
          zone(g, tr, x0, x1, Math.max(t.entry, t.stopNow), Math.min(t.entry, t.stopNow), lock ? S.cWin : S.cLoss, lock ? 0.28 : 0.16, 0.5);
          if ((goal - from) * t.dir > 0) zone(g, tr, x0, x1, Math.max(from, goal), Math.min(from, goal), S.cWin, 0.14, 0.45);
          continue;
        }
        if (S.box && (t.r! > 0 || bestR > 2)) zone(g, tr, x0, w.X(e), Math.max(t.entry, t.best.p), Math.min(t.entry, t.best.p), S.cWin, 0.12, 0.4);
        if (S.trail)
          // The stop bar by bar: red while it is behind the entry, green once it has passed it.
          for (let n = 0; n < t.path.length; ) {
            let m = n;
            while (m + 1 < t.path.length && t.path[m + 1] === t.path[n]) m++;
            const s = t.path[n];
            zone(g, tr, w.X(t.i + n), w.X(t.i + m + 1), Math.max(s, t.entry), Math.min(s, t.entry), (s - t.entry) * t.dir < 0 ? S.cLoss : S.cWin, 0.15);
            n = m + 1;
          }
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
    const { bars, res, p } = d, li = bars.length - 1, { trades, lost, open } = shown(res), k = res.wait, flipped = dirFlipped(ID);
    const all = app.fp!.bars as FootprintBar[], price = all[all.length - 1].close;
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars), Y = (v: number) => tr.pToY(v), colour = (q: { dir: 1 | -1 }) => (q.dir === 1 ? S.cLong : S.cShort);
      const start = (q: Block, faint = false) => {
        if (w.X(Math.max(q.endI ?? li, q.armI)) < 0 || w.X(q.swing.i) > tr.plotRight) return;
        const c = colour(q);
        g.globalAlpha = faint ? 0.5 : 1;
        if (S.bos) {
          hLine(g, tr, w.X(q.swing.i), w.X(q.armI), q.swing.p, c, 1, [5, 4]);
          note(g, 'BOS', (w.X(q.swing.i) + w.X(q.armI)) / 2, Y(q.swing.p) - q.dir * 3, c, 'center', q.dir);
        }
        // On the far side of the block, where the retest and the entry are not.
        if (S.steps) tag(g, w.X(q.obI), Y(q.dir === 1 ? q.lo : q.hi) + q.dir * 14, '① BLOCK', c);
        if (S.steps && q.touchI !== undefined && q.touchI !== q.endI) tag(g, w.X(q.touchI), Y(q.dir === 1 ? bars[q.touchI].l : bars[q.touchI].h) + q.dir * 30, '② RETEST', c);
        g.globalAlpha = 1;
      };
      for (const q of lost) {
        start(q, true);
        note(g, OUT_WORDS[q.out!], w.X(q.endI!) + 4, Y((q.hi + q.lo) / 2) + 5, '#8a8f9c', 'left');
      }
      if (k) start(k);
      for (const t of trades) {
        start(t.block);
        const c = colour(t), e = t.exitI ?? li;
        if (S.steps) tag(g, w.X(t.i), Y(t.dir === 1 ? bars[t.i].l : bars[t.i].h) + t.dir * 14, `③ ${t.dir === 1 ? '▲ LONG' : '▼ SHORT'}`, c);
        if (flipped || w.X(e) < 0 || w.X(t.i) > tr.plotRight) continue;
        hLine(g, tr, w.X(t.i), w.X(t === open ? li + 8 : e), t.entry, '#c5c9d3', 1, [5, 4]);
        if (Number.isFinite(t.target)) hLine(g, tr, w.X(t.i), w.X(t === open ? li + 8 : e), t.target, S.cWin, 1, [5, 4]);
        if (S.trail && t.path.length) {
          g.strokeStyle = ((t.path[t.path.length - 1] - t.entry) * t.dir >= 0 ? S.cWin : S.cLoss);
          g.lineWidth = 1.5;
          g.beginPath();
          t.path.forEach((s, n) => {
            if (n) g.lineTo(w.X(t.i + n), Y(s));
            else g.moveTo(w.X(t.i), Y(s));
            g.lineTo(w.X(t.i + n + 1), Y(s));
          });
          g.stroke();
        }
        if (t === open) continue;
        const text = `${HOW_WORDS[t.how!].toUpperCase()} ${R(t.r!)}`, bestR = Math.abs(t.best.p - t.entry) / Math.abs(t.entry - t.stop);
        tag(g, w.X(e) + 8 + text.length * 3.4, Y(t.exit!), text, t.r! >= 0 ? S.cWin : S.cLoss);
        if (bestR > 2) note(g, `best ${R(bestR)}`, w.X(t.best.i), Y(t.best.p) - t.dir * 4, S.cWin, 'center', t.dir);
      }
      if (S.live && !flipped) {
        const items: Array<[number, string, string]> = [];
        if (k) {
          hLine(g, tr, w.X(k.touchI ?? k.armI), w.X(li + 8), k.inval, S.cLoss, 1, [5, 4]);
          items.push([k.inval, `stop ${fmtP(k.inval)}`, S.cLoss], [nearEdge(k), `close ${k.dir === 1 ? 'above' : 'below'} ${fmtP(nearEdge(k))}`, colour(k)], [(k.hi + k.lo) / 2, `${k.touchI === undefined ? 'retest' : 'in block'} · ${barsLeft(k, li, p)} bars`, colour(k)]);
        } else if (open) {
          const risk = Math.abs(open.entry - open.stop), rOf = (v: number) => ((v - open.entry) * open.dir) / risk, lock = rOf(open.stopNow) > 0;
          items.push(Number.isFinite(open.target) ? [open.target, `target ${R(rOf(open.target))} ${fmtP(open.target)}`, S.cWin] : [open.best.p, `best ${R(rOf(open.best.p))} ${fmtP(open.best.p)}`, S.cWin],
            [open.entry, `entry ${fmtP(open.entry)}`, '#9aa3b5'], [price, `now ${R(rOf(price))}`, colour(open)], [open.stopNow, `${lock ? `trail ${R(rOf(open.stopNow))}` : 'stop'} ${fmtP(open.stopNow)}`, lock ? S.cWin : S.cLoss]);
        }
        let last = -Infinity;
        for (const [v, text, c] of items.sort((m, n) => n[0] - m[0])) {
          // Never on top of each other.
          const y = Math.max(Y(v), last + 16);
          last = y;
          tag(g, Math.min(w.X(li + 8) + 8, tr.plotRight - text.length * 6.6 - 8) + text.length * 3.3, y, text, c);
        }
      }
    });
    if (S.table) {
      const q = k ?? open?.block, c = q ? (q.dir === 1 ? S.cLong : S.cShort) : '#ffffff', ago = (i: number) => `${li - i}b ago`;
      drawTable(g, tr, ID, 'ORDER BLOCK RETEST', [
        ['Now', open ? `${open.dir === 1 ? 'Long' : 'Short'} open` : k ? (k.touchI === undefined ? 'waits for the retest' : 'waits for the rejection') : 'waits for a structure break', c],
        ['① Structure break', q ? `${fmtP(q.swing.p)} · ${ago(q.armI)}` : [res.up !== undefined ? `▲ ${fmtP(res.up)}` : '', res.down !== undefined ? `▼ ${fmtP(res.down)}` : ''].filter(Boolean).join('  ') || 'needs a new swing'],
        ...(q ? [
          ['Order block', span(q, fmtP)],
          ['② Retest', q.touchI === undefined ? `${barsLeft(q, li, p)} bars left` : ago(q.touchI)],
          ['③ Entry', open ? `${fmtP(open.entry)} · ${ago(open.i)}` : `close ${q.dir === 1 ? 'above' : 'below'} ${fmtP(nearEdge(q))}`],
          ['Stop', fmtP(open ? open.stopNow : q.inval), S.cLoss],
        ] as const : []),
        ...(open ? [['Result now', R(((price - open.entry) * open.dir) / Math.abs(open.entry - open.stop)), (price - open.entry) * open.dir >= 0 ? S.cWin : S.cLoss]] as const : []),
      ]);
    }
    tradePanel(g, tr, app, ID, 'ORDER BLOCK RETEST', res, bars, res.trades, () => S.enabled);
  };
}
