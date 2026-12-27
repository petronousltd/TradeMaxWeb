/**
 * IFVG Score on the chart — Indicators & Strategies → Smart money. Draws src/indicators/ifvgScore.ts: the broken gap edge
 * with its score, the swings that were taken, the newest setup with entry, stop and target, and the results.
 *
 * Usage (main.ts): mountIfvgScore({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { tfLabel } from '../core/timeframes';
import { type IfvgCheck, IFVS_DEFAULTS, type IfvgParams, type IfvgResult, type IfvgSetup, type IfvgTrade, gradeOf, runIfvgScore } from '../indicators/ifvgScore';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartTransform, ChartView } from './chart';
import { biasWord, chartTool, closedBars, dotAt, drawNotice, drawTable, hLine, HTF_OPTIONS, inPlot, note, pick, toolCache, type ToolGroups, tradeMarks, tradeOutText, tradePanel, tradeText, viewOf, zone } from './chartTool';
import { dirFlipped, dirOf } from './perfPanel';
import { higherCandles } from './sourceCandles';

const ID = 'ifvg-score', NAME = 'IFVG Score';
export type IfvgUi = IfvgParams & { enabled: boolean; past: number; lines: 'setups' | 'passed' | 'all' } & Record<'dots' | 'marks' | 'table' | 'aSetup' | 'aFill' | 'aOut' | 'aExpired' | 'aSweep' | 'aAny', boolean> & Record<'cBull' | 'cBear' | 'cEntry', string>;
export const IFVS_UI: IfvgUi = {
  ...IFVS_DEFAULTS, enabled: false, past: 6, lines: 'setups', dots: true, marks: true, table: true, aSetup: true, aFill: true, aOut: true, aExpired: false, aSweep: false, aAny: false, cBull: '#26a69a', cBear: '#ef5350', cEntry: '#42a5f5',
};
export const IFVS_GROUPS: ToolGroups<IfvgUi> = [
  ['Gaps', [{ k: 'chart', label: 'Chart timeframe', type: 'check' }, { k: 'tf1', label: 'Higher timeframe 1', options: HTF_OPTIONS }, { k: 'tf2', label: 'Higher timeframe 2', options: HTF_OPTIONS }, { k: 'clear', label: 'Close beyond the gap (× ATR)', num: [0, 2, 'any'] }, { k: 'minQuality', label: 'Min quality (0 to 100)', num: [0, 100, 1] }]],
  ['Score needed', [{ k: 'mode', label: 'Mode', options: [['adaptive', 'Moves with the context'], ['a', '90 (best only)'], ['careful', '82 (careful)'], ['balanced', '70 (balanced)'], ['loose', '55 (loose)'], ['own', 'No score, filters only']] }, { k: 'base', label: 'Start value (moving)', num: [0, 100, 1] }, { k: 'floor', label: 'Lowest value (moving)', num: [0, 95, 1] }]],
  ['Liquidity', [{ k: 'sweep', label: 'Swing taken before', options: [['dir', 'low before a long, high before a short'], ['any', 'any side'], ['off', 'not used']] }, { k: 'reject', label: 'Close must come back', type: 'check' }, { k: 'needSweep', label: 'Required', type: 'check' }]],
  ['Trend', [{ k: 'trend', label: 'Agreement', options: [['both', 'both timeframes'], ['one', 'one, the other not against'], ['off', 'not used']] }, { k: 'trend1', label: 'Timeframe 1', options: HTF_OPTIONS }, { k: 'trend2', label: 'Timeframe 2', options: HTF_OPTIONS }, { k: 'needTrend', label: 'Required', type: 'check' }]],
  ['Volume', [{ k: 'needVol', label: 'At least 1.1 × average required', type: 'check' }]],
  ['Order', [{ k: 'entry', label: 'Entry', options: [['line', 'Limit at the gap edge'], ['close', 'Close of the confirming candle']] }, { k: 'stop', label: 'Stop (× ATR 14)', num: [0.1, 20, 'any'] }, { k: 'rr', label: 'Target (× risk)', num: [0.1, 50, 'any'] }, { k: 'wait', label: 'Limit waits (bars)', num: [1, 500, 1] }]],
  ['Alerts', [{ k: 'aSetup', label: 'New setup', type: 'check' }, { k: 'aFill', label: 'Entry filled', type: 'check' }, { k: 'aOut', label: 'Target or stop', type: 'check' }, { k: 'aExpired', label: 'Setup expired', type: 'check' }, { k: 'aSweep', label: 'Swing taken', type: 'check' }, { k: 'aAny', label: 'Every inverted gap', type: 'check' }]],
  ['Show', [{ k: 'lines', label: 'Gap lines', options: [['setups', 'Setups only'], ['passed', 'All that passed'], ['all', 'All']] }, { k: 'past', label: 'How many', num: [1, 100, 1] }, { k: 'dots', label: 'Taken swings', type: 'check' }, { k: 'marks', label: 'Trades', type: 'check' }, { k: 'table', label: 'Table', type: 'check' }, { k: 'cBull', label: 'Up', type: 'color' }, { k: 'cBear', label: 'Down', type: 'color' }, { k: 'cEntry', label: 'Entry', type: 'color' }]],
];
const MISS: Record<IfvgCheck['miss'][number], string> = { quality: 'quality too low', score: 'score too low', sweep: 'no liquidity taken', trend: 'trend not agreed', volume: 'too little volume' };
/** "15m IFVG− B+71 S79": timeframe, side, quality with its grade, score. */
export const ifvgTag = (c: Pick<IfvgCheck, 'tf' | 'dir' | 'quality' | 'score'>): string => `${tfLabel(c.tf)} IFVG${c.dir === 1 ? '+' : '−'} ${gradeOf(c.quality)}${gradeOf(c.quality).endsWith('+') ? ' ' : ''}${c.quality.toFixed(0)} S${c.score.toFixed(0)}`;
export const ifvgMiss = (c: Pick<IfvgCheck, 'miss' | 'busy'>): string => (c.miss.length ? c.miss.map((m) => MISS[m]).join(', ') : c.busy ? 'passed, another setup was running' : 'passed');
export const ifvgSetupText = (s: IfvgSetup, sym: string, f: (v: number) => string): string => tradeText(NAME, s, sym, f, `${s.fillI === s.i ? '' : 'limit order, '}${ifvgTag(s.check)}`);
export const ifvgFillText = (t: Pick<IfvgTrade, 'dir' | 'entry'>, sym: string, f: (v: number) => string): string => `${NAME} · ${t.dir === 1 ? 'long' : 'short'} filled · ${sym} · price ${f(t.entry)}`;
export const ifvgExpiredText = (s: Pick<IfvgSetup, 'dir' | 'entry'>, sym: string, f: (v: number) => string): string => `${NAME} · ${s.dir === 1 ? 'long' : 'short'} limit expired · ${sym} · price ${f(s.entry)}`;
export const ifvgSweepText = (q: IfvgResult['sweeps'][number], sym: string, f: (v: number) => string): string => `${NAME} · ${q.dir === 1 ? 'low' : 'high'} taken · ${sym} · ${f(q.p)}`;
export const ifvgAnyText = (c: IfvgCheck, sym: string, f: (v: number) => string): string => `${NAME} · gap inverted · ${sym} · ${ifvgTag(c)} at ${f(c.line)} · ${ifvgMiss(c)}`;
/** The timeframes above the chart's that the settings use. */
export const ifvgHigher = (p: Pick<IfvgParams, 'tf1' | 'tf2' | 'trend' | 'trend1' | 'trend2'>, tf: number): number[] => [...new Set([p.tf1, p.tf2, p.trend1, p.trend2])].filter((t) => t > tf);

export function mountIfvgScore(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<IfvgUi>({
    app, id: ID, name: NAME, icon: '🎯', defaults: IFVS_UI, groups: IFVS_GROUPS, perf: true,
    tip: 'fair value gaps that price closed through, on three timeframes, each with a quality and a total score.',
    note: 'A fair value gap that price closes through turns into an entry the other way (IFVG). Quality (0 to 100, grade A+ to C): size of the gap, the candle that made it, its age, how far the close went beyond it, the confirming candle and how often it was touched. Score: half the quality, up to 18 points for a swing low (long) or high (short) taken in the last 20 bars, 18 when the higher timeframes agree, 14 for volume. The moving mode starts at 72: a good context lowers what is needed, a bad one raises it. Only one setup at a time. Our own build from a public description; the original is closed, and it gives no formula for the parts of the quality score, so those are ours and the numbers can differ by some points. The scores are fixed weights: no artificial intelligence, and no chance of success. In our tests at 3R without costs: 4h Bitcoin with daily trend lost 21R in 105 trades; 15m gold made 18R in 14 trades, too few to prove anything. Not advice.',
  });
  const higher = higherCandles(app, 600), run = toolCache<IfvgResult>(app);
  let fmtP = String as (v: number) => string;
  const read = (tr: ChartTransform) => {
    if (!S.enabled || tr.priceBased) return undefined;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const cb = closedBars(app), all = app.fp?.bars;
    if (!cb || !all?.length) return undefined;
    const p = pick<IfvgParams>(S, IFVS_DEFAULTS), tf = app.cfg.timeframeMs || 60_000, sym = app.feed?.symbol ?? '', first = all[0].start;
    const old = new Map(ifvgHigher(p, tf).map((t) => [t, higher(t, first)]));
    if ([...old.values()].includes('…')) return { note: 'loading higher timeframes…' };
    const older = (t: number) => {
      const h = old.get(t);
      return h && typeof h !== 'string' ? h : [];
    };
    const got = run(`${JSON.stringify(p)}|${[...old.keys()].map((t) => older(t).length).join()}|${cb.key}`, cb.bars, (b) => runIfvgScore(b, p, tf, older), (r, _b, li) => {
      const say = (level: 'info' | 'signal', text: string) => app.pushEvent({ ts: Date.now(), level, text });
      const s = r.setups[r.setups.length - 1], out = r.trades.slice(-2).find((t) => t.exitI === li);
      if (S.aOut && out) say('info', tradeOutText(NAME, out, sym, fmtP(out.win ? out.target : out.stop)));
      if (S.aExpired) for (const q of r.setups.slice(-2)) if (q.end === 'expired' && q.endI === li) say('info', ifvgExpiredText(q, sym, fmtP));
      if (S.aFill && s && s.fillI === li && s.i !== li) say('info', ifvgFillText(s, sym, fmtP));
      if (S.aSweep) for (const q of r.sweeps.slice(-6)) if (q.i === li) say('info', ifvgSweepText(q, sym, fmtP));
      if (S.aAny) for (const c of r.checks.slice(-12)) if (c.i === li && c !== s?.check) say('info', ifvgAnyText(c, sym, fmtP));
      if (S.aSetup && s?.i === li) say('signal', ifvgSetupText(s, sym, fmtP) + dirSuffix(dirOf(ID), s));
    });
    return { note: '', p, tf, sym, ...got };
  };

  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    const d = read(tr);
    if (!d) return;
    if (d.note) drawNotice(g, tr, ID, `${NAME}: ${d.note}`);
    if (!('bars' in d)) return;
    const { bars, res, p } = d, li = bars.length - 1, s = res.setups[res.setups.length - 1], on = s && s.end === undefined ? s : undefined, col = (q: number) => (q === 1 ? S.cBull : q === -1 ? S.cBear : '#ffffff');
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars), ends = new Map(res.setups.map((q) => [q.check, q.endI ?? li]));
      if (S.dots) for (const q of res.sweeps) if (w.inView(q.i)) dotAt(g, tr, w, bars, q.i, q.dir, col(q.dir), 7, 2.5);
      const list = S.lines === 'setups' ? res.setups.map((q) => q.check) : S.lines === 'passed' ? res.checks.filter((c) => !c.miss.length) : res.checks;
      for (const c of list.slice(-S.past)) {
        const x0 = w.X(Math.max(0, c.from)), x1 = w.X(Math.min(li, ends.get(c) ?? c.i + 6));
        if (x1 < 0 || x0 > tr.plotRight) continue;
        zone(g, tr, x0, w.X(c.i), Math.max(c.line, c.far), Math.min(c.line, c.far), col(c.dir), 0.12);
        hLine(g, tr, x0, x1, c.line, col(c.dir), c.miss.length ? 1 : 2, c.miss.length ? [4, 4] : []);
        note(g, ifvgTag(c), Math.max(4, x0), tr.pToY(c.line), col(c.dir), 'left', -c.dir);
      }
      if (S.marks) {
        tradeMarks(g, tr, w, ID, res.trades.slice(-S.past), bars, S.cBull, S.cBear);
        // A limit that still waits.
        if (on && on.fillI === undefined && !dirFlipped(ID)) {
          const x0 = w.X(on.i), x1 = w.X(li + 8), at = Math.min(x1 + 4, tr.plotRight - 130);
          for (const [v, c, name] of [[on.entry, S.cEntry, 'limit'], [on.stop, S.cBear, 'SL'], [on.target, S.cBull, 'TP']] as const) {
            hLine(g, tr, x0, x1, v, c, 1.5, [6, 4]);
            note(g, `${name} ${fmtP(v)}`, at, tr.pToY(v), c, 'left');
          }
        }
      }
    });
    if (S.table) {
      const c = on?.check ?? res.checks[res.checks.length - 1];
      drawTable(g, tr, ID, 'IFVG SCORE', [
        ['Now', on ? (on.fillI === undefined ? `${on.dir === 1 ? 'Long' : 'Short'} limit waits (${p.wait - (li - on.i)} bars left)` : `In a ${on.dir === 1 ? 'long' : 'short'}`) : 'waits for a setup', col(on?.dir ?? 0)],
        [on ? 'Gap' : 'Last gap', c ? `${ifvgTag(c)} (${li - c.i}b ago)` : '–', col(c?.dir ?? 0)],
        ['Score · needed', c ? `${c.score.toFixed(0)} · ${p.mode === 'own' ? 'none' : c.need}` : '–'],
        ...(c && !on ? [['Result', ifvgMiss(c)]] as const : []),
        ['Liquidity', !c ? '–' : c.swept === 'dir' ? 'taken on the right side' : c.swept === 'any' ? 'taken on the other side' : 'none taken'],
        ['Trend now', res.trends.length ? res.trends.map(biasWord).join(' · ') : 'no higher timeframe', res.trends.length && res.trends.every((t) => t === res.trends[0]) ? col(res.trends[0]) : '#ffffff'],
        ['Volume', c && Number.isFinite(c.volume) ? `${c.volume.toFixed(1)} × average` : '–'],
        ...(on ? [['Entry · risk', `${fmtP(on.entry)} · ${fmtP(Math.abs(on.entry - on.stop))}`, S.cEntry]] as const : []),
      ]);
    }
    tradePanel(g, tr, app, ID, 'IFVG SCORE', res, bars, res.trades, () => S.enabled);
  };
}
