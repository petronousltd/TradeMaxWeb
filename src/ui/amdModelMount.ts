/**
 * AMD Model on the chart — Indicators & Strategies → ICT / SMC → AMD & draw on liquidity. Draws
 * src/indicators/amdModel.ts: the accumulation, manipulation and distribution of each higher-timeframe candle, the CISD
 * with its projections, that candle beside the chart, sweeps, key opens, equal highs / lows, displacement and trades.
 *
 * Usage (main.ts): mountAmdModel({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { DAY, HOUR, MIN, TF_MONTH, TF_WEEK, tfLabel } from '../core/timeframes';
import { AMD_DEFAULTS, AMD_OPENS, type AmdCandle, amdCandles, type AmdCisd, amdEnd, amdHtf, type AmdModel, type AmdParams, amdProblem, type AmdResult, type AmdSignal, amdSlot, keyOpens, projection, runAmdModel } from '../indicators/amdModel';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartTransform, ChartView } from './chart';
import { alpha, chartTool, closedBars, drawNotice, drawTable, hLine, inPlot, note, paintBar, pick, toBar, toolCache, type ToolGroups, tradeMarks, tradeOutText, tradePanel, tradeText, viewOf } from './chartTool';
import { dirOf } from './perfPanel';
import { dayKindOf } from './sourceCandles';

const ID = 'amd-model', NAME = 'AMD Model';
const HTFS = [[15 * MIN, '15m'], [30 * MIN, '30m'], [HOUR, '1h'], [2 * HOUR, '2h'], [4 * HOUR, '4h'], [6 * HOUR, '6h'], [12 * HOUR, '12h'], [DAY, '1D'], [TF_WEEK, '1W'], [TF_MONTH, '1M']] as const;
type OpenKey = `t${(typeof AMD_OPENS)[number]}`;
export type AmdUi = AmdParams & { enabled: boolean; past: number } & Record<'boxes' | 'letters' | 'early' | 'on1' | 'on2' | 'on3' | 'trace' | 'sweeps' | 'cisd' | 'proj' | 'eq' | 'disp' | 'marks' | 'table' | 'aModel' | 'aOut' | 'aFlip' | 'aEq' | OpenKey, boolean> & Record<'cA' | 'cM' | 'cD' | 'cUp' | 'cDown' | 'cBull' | 'cBear' | 'cDisp' | 'cOpen', string>;
export const AMD_UI: AmdUi = {
  ...AMD_DEFAULTS, enabled: false, past: 3, boxes: true, letters: true, early: true, on1: false, on2: false, on3: true, trace: true, sweeps: true, cisd: true, proj: true, eq: false, disp: true, marks: true, table: true,
  aModel: true, aOut: true, aFlip: false, aEq: false, t0000: false, t0830: false, t0930: false, t1000: false, t1400: false, t1800: false,
  cA: '#2962ff', cM: '#ef5350', cD: '#26a69a', cUp: '#4caf50', cDown: '#9e9e9e', cBull: '#2f7bff', cBear: '#ff9800', cDisp: '#ff9800', cOpen: '#ba68c8',
};
export const AMD_GROUPS: ToolGroups<AmdUi> = [
  ['AMD', [{ k: 'boxes', label: 'Show boxes', type: 'check' }, { k: 'letters', label: 'Letters', type: 'check' }, { k: 'early', label: 'Early models (the open candle too)', type: 'check' }, { k: 'bias', label: 'Filter bias', options: [['both', 'Both'], ['bull', 'Bullish'], ['bear', 'Bearish']] }, { k: 'past', label: 'Finished models shown', num: [0, 50, 1] }, { k: 'cA', label: 'Accumulation', type: 'color' }, { k: 'cM', label: 'Manipulation', type: 'color' }, { k: 'cD', label: 'Distribution', type: 'color' }]],
  ['Higher timeframes', [{ k: 'on1', label: 'Show I', type: 'check' }, { k: 'htf1', label: 'HTF I', options: HTFS }, { k: 'on2', label: 'Show II', type: 'check' }, { k: 'htf2', label: 'HTF II', options: HTFS }, { k: 'on3', label: 'Show III', type: 'check' }, { k: 'htf3', label: 'HTF III', options: HTFS }, { k: 'map', label: 'AMD boxes from', options: [[1, 'HTF I'], [2, 'HTF II'], [3, 'HTF III']] }, { k: 'day', label: 'A day starts', options: [['ny0', '00:00 New York'], ['ny18', '18:00 New York'], ['utc', '00:00 UTC']] }, { k: 'trace', label: 'Open, high and low lines', type: 'check' }, { k: 'sweeps', label: 'Sweeps', type: 'check' }, { k: 'cUp', label: 'Rising', type: 'color' }, { k: 'cDown', label: 'Falling', type: 'color' }]],
  ['CISD', [{ k: 'cisd', label: 'Show', type: 'check' }, { k: 'confirm', label: 'Confirmed by', options: [['close', 'a close beyond it'], ['touch', 'a touch']] }, { k: 'between', label: 'Between HTF candles', type: 'check' }, { k: 'proj', label: 'Projections', type: 'check' }, { k: 'p1', label: '1st (0 = off)', num: [0, 20, 'any'] }, { k: 'p2', label: '2nd', num: [0, 20, 'any'] }, { k: 'p3', label: '3rd', num: [0, 20, 'any'] }, { k: 'p4', label: '4th', num: [0, 20, 'any'] }, { k: 'cBull', label: 'Bullish', type: 'color' }, { k: 'cBear', label: 'Bearish', type: 'color' }]],
  ['Trades', [{ k: 'marks', label: 'Show', type: 'check' }, { k: 'sweep', label: 'Only after a sweep of the HTF candle before', type: 'check' }, { k: 'target', label: 'Target', options: [['p1', '1st projection'], ['p2', '2nd projection'], ['p3', '3rd projection'], ['p4', '4th projection'], ['range', 'other end of the HTF candle so far'], ['rr', 'reward : risk']] }, { k: 'rr', label: 'Reward : risk', num: [0.1, 50, 'any'] }, { k: 'minRr', label: 'Min reward : risk (0 = off)', num: [0, 20, 'any'] }, { k: 'pad', label: 'Room beyond the low / high (× ATR)', num: [0, 5, 'any'] }]],
  ['Key open prices (New York)', [...AMD_OPENS.map((t) => ({ k: `t${t}` as OpenKey, label: `${t.slice(0, 2)}:${t.slice(2)}`, type: 'check' as const })), { k: 'cOpen', label: 'Colour', type: 'color' }]],
  ['Equal highs / lows', [{ k: 'eq', label: 'Show', type: 'check' }, { k: 'eqLen', label: 'Swing strength', num: [1, 50, 1] }, { k: 'eqTol', label: 'Apart at most (× ATR)', num: [0, 2, 'any'] }]],
  ['Displacement', [{ k: 'disp', label: 'Show', type: 'check' }, { k: 'dispLen', label: 'Candles', num: [5, 500, 1] }, { k: 'dispStd', label: 'Standard deviations', num: [0.5, 20, 'any'] }, { k: 'cDisp', label: 'Colour', type: 'color' }]],
  ['Alerts', [{ k: 'aModel', label: 'Model formed', type: 'check' }, { k: 'aOut', label: 'Trade closed', type: 'check' }, { k: 'aFlip', label: 'HTF candle changes direction (frequent)', type: 'check' }, { k: 'aEq', label: 'Equal highs / lows', type: 'check' }]],
  ['Dashboard', [{ k: 'table', label: 'Show', type: 'check' }]],
];

const side = (d: number) => (d === 1 ? 'bullish' : 'bearish');
export const amdTail = (s: Pick<AmdSignal, 'dir' | 'swept'>): string => `${side(s.dir)} model formed: CISD${s.swept ? ' after a sweep' : ''}`;
export const amdFormedText = (s: AmdSignal, sym: string, f: (v: number) => string): string => `${NAME} · ${amdTail(s)} · ${sym} · level ${f(s.cisd.level)}`;
export const amdFlipText = (dir: number, htf: string, sym: string, price: string): string => `${NAME} · ${htf} candle turned ${side(dir)} · ${sym} · price ${price}`;
export const amdEqualText = (dir: number, sym: string, price: string): string => `${NAME} · equal ${dir === 1 ? 'highs' : 'lows'} · ${sym} · ${price}`;
export const PHASES = { A: 'Accumulation', M: 'Manipulation', D: 'Distribution' } as const;
export const cisdOf = (m: AmdModel): AmdCisd | undefined => (m.dir === 1 ? m.cisd.up : m.dir === -1 ? m.cisd.down : undefined);
/** "3d 04:05:06". */
export function timeLeft(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000)), two = (v: number) => String(v).padStart(2, '0'), d = Math.floor(s / 86_400);
  return `${d ? `${d}d ` : ''}${two(Math.floor(s / 3600) % 24)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
}
/** The candle with the bar that is still open; a new one when that bar starts it. */
export function withLive(k: AmdCandle, x: { t: number; o: number; h: number; l: number; c: number }, same: boolean): Pick<AmdCandle, 'o' | 'h' | 'l' | 'c'> {
  return same ? { o: k.o, h: Math.max(k.h, x.h), l: Math.min(k.l, x.l), c: x.c } : x;
}

export function mountAmdModel(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<AmdUi>({
    app, id: ID, name: NAME, icon: '🅰️', defaults: AMD_UI, groups: AMD_GROUPS, perf: true,
    tip: 'accumulation, manipulation and distribution inside each higher-timeframe candle, with the CISD entry and its projections.',
    note: 'Splits each candle of a higher timeframe (the day by default). Low before high = bullish: A runs from the open to the high before the low, M from there to the low, D from the low on; the darker part of D is the wick beyond the close. High before low = bearish, mirrored. CISD = the open of the run of candles that made the low (high); a close beyond it says the manipulation is over. Projections are multiples of the distance from the low to that level. A trade opens at that close, by default only when the low (high) of the candle before was swept; stop beyond the low (high), target the 4th projection, out with the first bar of the next higher-timeframe candle. Those trade rules are our own: the published description has none. The boxes of a candle that is still open can change with a new high or low; trades and alerts come from closed bars and stay. No spread or commission in the record. Not advice.',
  });
  const run = toolCache<{ r: AmdResult; htfs: Array<{ tf: number; candles: AmdCandle[] }> }>(app);
  let fmtP = String as (v: number) => string;
  const read = (tr: ChartTransform) => {
    if (!S.enabled || tr.priceBased) return undefined;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const cb = closedBars(app);
    if (!cb) return undefined;
    const p = pick<AmdParams>(S, AMD_DEFAULTS), tf = app.cfg.timeframeMs || 60_000, weekend = dayKindOf(app) === 'utc', htf = amdHtf(p), sym = app.feed?.symbol ?? '';
    const shown = ([1, 2, 3] as const).filter((n) => S[`on${n}`] && p[`htf${n}`] > tf).map((n) => p[`htf${n}`]);
    const got = run(`${JSON.stringify(p)}|${shown}|${weekend}|${cb.key}`, cb.bars, (b) => ({ r: runAmdModel(b, tf, p, weekend), htfs: shown.map((x) => ({ tf: x, candles: amdCandles(b, tf, x, p.day, weekend) })) }), ({ r }, b, li) => {
      const say = (level: 'info' | 'signal', text: string) => app.pushEvent({ ts: Date.now(), level, text });
      const out = r.trades.slice(-2).find((t) => t.exitI === li), s = r.signals[r.signals.length - 1], t = r.trades[r.trades.length - 1], flip = r.flips[r.flips.length - 1];
      if (S.aOut && out) say('info', tradeOutText(NAME, out, sym, fmtP(out.timed ? b[li].c : out.win ? out.target : out.stop)));
      if (S.aModel && s?.i === li) say('signal', t?.i === li ? tradeText(NAME, t, sym, fmtP, amdTail(s)) + dirSuffix(dirOf(ID), t) : amdFormedText(s, sym, fmtP));
      if (S.aFlip && flip?.i === li) say('info', amdFlipText(flip.dir, tfLabel(htf), sym, fmtP(b[li].c)));
      if (S.aEq) for (const q of r.equals.filter((x) => x.at === li)) say('info', amdEqualText(q.dir, sym, fmtP(q.p)));
    });
    // Newest models last; the open one only with Early models on.
    const want = got.res.r.models.filter((m) => p.bias === 'both' || !m.dir || m.dir === (p.bias === 'bull' ? 1 : -1));
    const closed = want.filter((m) => m.candle.closed && m.dir && !m.candle.cut), open = S.early ? want.filter((m) => !m.candle.closed) : [];
    return { bars: got.bars, ...got.res, p, tf, htf, weekend, sym, models: [...(S.past ? closed.slice(-S.past) : []), ...open] };
  };

  const prevU = chart.underlay;
  chart.underlay = (g, tr) => {
    prevU?.(g, tr);
    const d = S.boxes ? read(tr) : undefined;
    if (!d) return;
    const { bars } = d;
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      const box = (x0: number, x1: number, a: number, z: number, col: string, fill: number, letter = '') => {
        const y = tr.pToY(Math.max(a, z)), h = tr.pToY(Math.min(a, z)) - y;
        if (x1 < 0 || x0 > tr.plotRight || x1 <= x0) return;
        g.fillStyle = alpha(col, fill);
        g.fillRect(x0, y, x1 - x0, h);
        const size = Math.min(h * 0.6, (x1 - x0) * 0.5, 120);
        if (!letter || !S.letters || size < 9) return;
        g.fillStyle = alpha(col, 0.4);
        g.font = `800 ${size}px system-ui, sans-serif`;
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText(letter, (x0 + x1) / 2, y + h / 2);
      };
      for (const m of d.models) {
        const k = m.candle, x0 = w.X(k.from) - w.bw / 2, xA = m.dir ? w.X(m.aEnd) : w.X(k.to) + w.bw / 2, xM = m.phase === 'D' ? w.X(m.mEnd) : w.X(k.to) + w.bw / 2, x1 = w.X(k.to) + w.bw / 2;
        if (x1 < 0 || x0 > tr.plotRight) continue;
        let hi = -Infinity, lo = Infinity;
        for (let i = k.from; i <= m.aEnd; i++) [hi, lo] = [Math.max(hi, bars[i].h), Math.min(lo, bars[i].l)];
        box(x0, xA, hi, lo, S.cA, 0.12, 'A');
        if (!m.dir) continue;
        const near = m.dir === 1 ? k.l : k.h, far = m.dir === 1 ? k.h : k.l;
        box(xA, xM, k.o, near, S.cM, 0.12, 'M');
        if (m.phase !== 'D') continue;
        box(xM, x1, near, far, S.cD, 0.1, 'D');
        box(xM, x1, k.c, far, S.cD, 0.14);
      }
    });
  };

  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    const d = read(tr);
    if (!d) return;
    const { bars, r, htf, p } = d, li = bars.length - 1, problem = amdProblem(d.tf, htf);
    if (problem) drawNotice(g, tr, ID, `${NAME}: ${problem}`);
    else if (r.models.length < 2) drawNotice(g, tr, ID, `${NAME}: the chart holds less than one whole ${tfLabel(htf)} candle; it needs one before the first sweep`);
    const all = app.fp!.bars as FootprintBar[], live = toBar(all[all.length - 1]);
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      if (S.disp) for (const i of r.disp) if (w.inView(i)) paintBar(g, tr, bars[i], S.cDisp);
      for (const m of d.models) {
        const k = m.candle, x0 = w.X(k.from), x1 = w.X(k.to) + w.bw / 2;
        if (x1 < 0 || x0 > tr.plotRight) continue;
        if (S.trace) {
          hLine(g, tr, x0, x1, k.o, '#8a8f9c');
          for (const v of [k.h, k.l]) hLine(g, tr, x0, x1, v, '#8a8f9c', 1, [1, 3]);
        }
        if (S.sweeps)
          for (const s of k.sweeps) {
            // Shown when price came back: a sweep, not a break.
            if ((k.c - s.p) * s.dir <= 0) continue;
            hLine(g, tr, w.X(s.from), w.X(s.i), s.p, '#c5c9d3');
            const e = s.dir === 1 ? k.iLo : k.iHi;
            if (w.inView(e)) note(g, '◆ sweep', w.X(e) + 24, tr.pToY(s.dir === 1 ? k.l : k.h) + s.dir * 14, '#c5c9d3', 'left');
          }
        if (!S.cisd) continue;
        // A finished candle shows the CISD of its model; the open one the other side too.
        for (const q of k.closed ? [cisdOf(m)] : [m.cisd.up, m.cisd.down]) {
          if (!q) continue;
          const c = q.dir === 1 ? S.cBull : S.cBear, xq = w.X(q.k);
          hLine(g, tr, xq, x1, q.level, c, 1.5, q.at === undefined ? [5, 4] : []);
          note(g, q.at === undefined ? 'CISD?' : 'CISD', x1 + 4, tr.pToY(q.level), c, 'left');
          if (S.proj && q.at !== undefined)
            for (const n of [p.p1, p.p2, p.p3, p.p4])
              if (n > 0) {
                hLine(g, tr, xq, x1, projection(q, n), '#8a8f9c', 1, [5, 4]);
                note(g, String(n), x1 + 4, tr.pToY(projection(q, n)), '#a9aebb', 'left');
              }
        }
      }
      const times = AMD_OPENS.filter((t) => S[`t${t}`]);
      if (times.length)
        for (const q of keyOpens(bars, d.tf, times)) {
          if (q.to < w.i0 || q.i > w.i1) continue;
          hLine(g, tr, w.X(q.i), w.X(q.to) + w.bw / 2, q.p, S.cOpen, 1, [2, 2]);
          note(g, `${q.time.slice(0, 2)}:${q.time.slice(2)}`, w.X(q.i) + 2, tr.pToY(q.p), S.cOpen, 'left');
        }
      if (S.eq)
        for (const q of r.equals) {
          if ((q.taken ?? li) < w.i0 || q.i0 > w.i1) continue;
          hLine(g, tr, w.X(q.i0), w.X(q.taken ?? li) + (q.taken === undefined ? w.bw / 2 : 0), q.p, q.dir === 1 ? S.cBear : S.cBull, 1, [2, 3]);
          note(g, q.dir === 1 ? 'EQH' : 'EQL', (w.X(q.i0) + w.X(q.i1)) / 2, tr.pToY(q.p) - q.dir * 10, q.dir === 1 ? S.cBear : S.cBull, 'center');
        }
      if (S.marks) tradeMarks(g, tr, w, ID, r.trades, bars, S.cD, S.cM);

      // The higher-timeframe candles, right of the last bar; at the edge when there is no room.
      const list = d.htfs.filter((h) => h.candles.length), step = 48, first = Math.min(w.X(li + 1) + Math.max(3 * w.bw, 60), tr.plotRight - list.length * step + 12);
      if (w.X(li) > tr.plotRight) return;
      list.forEach((h, n) => {
        const last = h.candles[h.candles.length - 1], same = amdSlot(live.t, h.tf, p.day, d.weekend) === amdSlot(bars[li].t, h.tf, p.day, d.weekend);
        const k = withLive(last, live, same), x = first + n * step, col = k.c >= k.o ? S.cUp : S.cDown, y = (v: number) => tr.pToY(v);
        if (S.trace && h.tf === htf) for (const v of [k.o, k.c]) hLine(g, tr, w.X(li) + w.bw / 2, x, v, alpha('#8a8f9c', 0.6));
        g.fillStyle = '#8a8f9c';
        g.fillRect(x - 0.5, y(k.h), 1, y(k.l) - y(k.h));
        g.fillStyle = col;
        g.fillRect(x - 8, y(Math.max(k.o, k.c)), 16, Math.max(1, y(Math.min(k.o, k.c)) - y(Math.max(k.o, k.c))));
        note(g, tfLabel(h.tf), x, y(k.h) - 10, '#ffffff', 'center');
      });
    });
    const m = r.models[r.models.length - 1];
    if (S.table && m) {
      const q = cisdOf(m), now = app.replaying ? bars[li].t + d.tf : Date.now(), dc = m.dir === 1 ? S.cD : m.dir === -1 ? S.cM : '#ffffff';
      drawTable(g, tr, ID, 'AMD MODEL', [
        ['Model', m.dir === 1 ? 'Bullish' : m.dir === -1 ? 'Bearish' : 'None yet', dc],
        ['HTF | LTF', `${tfLabel(htf)} | ${tfLabel(d.tf)}`],
        ['Time left', timeLeft(amdEnd(live.t, htf, p.day, d.weekend) - now)],
        ['Phase', PHASES[m.phase], m.phase === 'A' ? S.cA : m.phase === 'M' ? S.cM : S.cD],
        ['Sweep', m.swept ? 'Yes' : 'No'],
        ['CISD', q?.at !== undefined ? 'Yes' : q ? `waits for a close ${m.dir === 1 ? 'above' : 'below'} ${fmtP(q.level)}` : 'No'],
      ]);
    }
    if (!problem) tradePanel(g, tr, app, ID, 'AMD MODEL', r, bars, r.trades, () => S.enabled);
  };
}
