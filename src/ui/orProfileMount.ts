/**
 * Opening Range Profile on the chart — Indicators & Strategies → Sessions & Scalps → Opening range & session. Draws
 * src/indicators/orProfile.ts (the user's Pine script): the opening range, session windows, the session's volume
 * profile with its nodes, volume marks, a status table and a pressure meter.
 *
 * Usage (main.ts): mountOrProfile({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { ORP_DEFAULTS, orpBoxes, type OrpBreak, type OrpImpulse, orpLength, type OrpParams, orpPocTouches, type OrpProfile, type OrpResult, orpState, type OrpZone, runOrProfile } from '../indicators/orProfile';
import type { ChartTransform, ChartView } from './chart';
import { alpha, chartTool, drawNotice, drawTable, hLine, inPlot, note, pick, tag, toBar, toolCache, type ToolGroups, viewOf, zone } from './chartTool';
import { panelPos } from './panelDrag';
import { chartVolume, VOLUME_SOURCES, type VolumeSource } from './sourceCandles';

const ID = 'or-profile', NAME = 'Opening Range Profile';
const WINDOWS = [['asia', 'Asia', '2000-0000', '#4c76ff'], ['london', 'London', '0200-0500', '#00c6e6'], ['open', 'NY Open', '0930-1100', '#00dcaf'], ['midday', 'Midday', '1200-1300', '#d2e1f0'], ['pm', 'NY PM', '1330-1600', '#78dcff']] as const;
type WindowId = (typeof WINDOWS)[number][0];
export type OrpUi = OrpParams & { enabled: boolean; src: VolumeSource; custom: string; days: number; width: number } & Record<`${WindowId}On` | 'names' | 'nowProfile' | 'prevProfile' | 'nowNodes' | 'prevNodes' | 'labels' | 'marks' | 'table' | 'meter' | 'aBreak' | 'aVol' | 'aPoc', boolean> & Record<`${WindowId}Hours` | 'cUp' | 'cDown' | 'cRange' | 'cHvn' | 'cLvn', string>;
export const ORP_UI: OrpUi = {
  ...ORP_DEFAULTS, enabled: false, src: 'auto', custom: 'binance:XAUUSDT', days: 1, width: 22, names: true, nowProfile: true, prevProfile: true, nowNodes: true, prevNodes: true, labels: true, marks: true, table: true, meter: true,
  aBreak: true, aVol: true, aPoc: false,
  asiaOn: true, asiaHours: WINDOWS[0][2], londonOn: true, londonHours: WINDOWS[1][2], openOn: true, openHours: WINDOWS[2][2], middayOn: true, middayHours: WINDOWS[3][2], pmOn: true, pmHours: WINDOWS[4][2],
  cUp: '#00e69b', cDown: '#ff4462', cRange: '#00dcff', cHvn: '#3e84ff', cLvn: '#60e8ff',
};
const ZONES: ReadonlyArray<readonly [OrpZone, string]> = [['ny', 'New York'], ['chicago', 'Chicago'], ['london', 'London'], ['utc', 'UTC']];
export const ORP_GROUPS: ToolGroups<OrpUi> = [
  ['Session', [{ k: 'main', label: 'Main session', type: 'session' }, { k: 'range', label: 'Opening range', type: 'session' }, { k: 'zone', label: 'Time zone', options: ZONES }, { k: 'inside', label: 'Breaks only until the session ends', type: 'check' }]],
  ['Volume profile', [{ k: 'rows', label: 'Rows', num: [12, 72, 1] }, { k: 'hvns', label: 'High-volume nodes', num: [1, 8, 1] }, { k: 'lvns', label: 'Low-volume nodes', num: [0, 8, 1] }, { k: 'gap', label: 'Rows between nodes', num: [2, 10, 1] }, { k: 'hvn', label: 'High node, min share of the POC', num: [0.05, 1, 'any'] }, { k: 'lvn', label: 'Low node, max share of the POC', num: [0.05, 0.8, 'any'] }]],
  ['Volume marks', [{ k: 'z', label: 'Standard deviations, at least', num: [0.5, 20, 'any'] }, { k: 'rel', label: 'or × average, at least', num: [1, 20, 'any'] }, { k: 'relLen', label: 'Average of (bars)', num: [5, 100, 1] }, { k: 'zBars', label: 'Session bars needed', num: [3, 100, 1] }, { k: 'space', label: 'Bars between marks', num: [3, 20, 1] }]],
  ['Trend', [{ k: 'ker', label: 'Efficiency length', num: [5, 100, 1] }, { k: 'fast', label: 'Fast EMA', num: [2, 100, 1] }, { k: 'slow', label: 'Slow EMA', num: [3, 200, 1] }, { k: 'struct', label: 'Structure bars', num: [3, 30, 1] }]],
  ['Volume data', [{ k: 'src', label: 'Source', options: VOLUME_SOURCES }, { k: 'custom', label: 'Custom source', type: 'market' }]],
  ['Session windows', [...WINDOWS.flatMap(([id, name]) => [{ k: `${id}On`, label: name, type: 'check' } as const, { k: `${id}Hours`, label: 'hours', type: 'session' } as const]), { k: 'days', label: 'Newest boxes of each', num: [1, 12, 1] }, { k: 'names', label: 'Names', type: 'check' }]],
  ['Alerts', [{ k: 'aBreak', label: 'Close beyond the range', type: 'check' }, { k: 'aVol', label: 'Volume mark', type: 'check' }, { k: 'aPoc', label: 'Price reaches the POC', type: 'check' }]],
  ['Show', [{ k: 'nowProfile', label: 'Profile', type: 'check' }, { k: 'prevProfile', label: 'Previous profile', type: 'check' }, { k: 'width', label: 'Profile width (bars)', num: [6, 70, 1] }, { k: 'nowNodes', label: 'Nodes', type: 'check' }, { k: 'prevNodes', label: 'Previous nodes', type: 'check' }, { k: 'labels', label: 'Level labels', type: 'check' }, { k: 'marks', label: 'Volume marks', type: 'check' }, { k: 'table', label: 'Table', type: 'check' }, { k: 'meter', label: 'Pressure meter', type: 'check' }, { k: 'cUp', label: 'Up', type: 'color' }, { k: 'cDown', label: 'Down', type: 'color' }, { k: 'cRange', label: 'Range and profile', type: 'color' }, { k: 'cHvn', label: 'High node', type: 'color' }, { k: 'cLvn', label: 'Low node', type: 'color' }]],
];
export const orpBreakText = (q: OrpBreak, sym: string, f: (v: number) => string): string => `${NAME} · close ${q.dir === 1 ? 'above' : 'below'} the opening range ${f(q.level)} · ${sym}`;
export const orpVolumeText = (q: OrpImpulse, sym: string, price: string): string => `${NAME} · ${q.dir === 1 ? 'buy' : 'sell'} volume ${q.size} · ${sym} · close ${price}`;
export const orpPocText = (sym: string, price: string): string => `${NAME} · price at the session POC ${price} · ${sym}`;
/** Whole bars must fit in the opening range. */
export const orpFits = (tf: number, range: string): boolean => tf <= orpLength(range) * 60_000;

/** Twelve cells from −3σ to +3σ with the newest bar's place marked. */
function drawMeter(g: CanvasRenderingContext2D, tr: ChartTransform, r: OrpResult, cUp: string, cDown: string): void {
  const w = 226, h = 54, v = r.pressure;
  const { x, y } = panelPos(`${ID}:meter`, tr.plotRight - w - 8, tr.priceBottom - h - 8, w, h);
  g.save();
  g.fillStyle = 'rgba(0,0,0,0.8)';
  g.fillRect(x, y, w, h);
  g.font = '600 11px system-ui, sans-serif';
  g.textBaseline = 'middle';
  g.textAlign = 'left';
  g.fillStyle = '#ffffff';
  g.fillText('VOLUME PRESSURE', x + 8, y + 11);
  g.textAlign = 'right';
  g.fillText(`${v > 0 ? '+' : ''}${v.toFixed(2)}σ`, x + w - 8, y + 11);
  const at = Math.round(((v + 3) / 6) * 11), cw = (w - 16) / 12;
  for (let k = 0; k < 12; k++) {
    const on = v > 0 ? k >= 6 && k <= at : v < 0 && k <= 5 && k >= at;
    g.fillStyle = alpha(k < 6 ? cDown : cUp, on ? 0.95 : 0.12 + Math.abs(k - 5.5) * 0.03);
    g.fillRect(x + 8 + k * cw, y + 21, cw - 2, 10);
  }
  g.fillStyle = '#ffffff';
  g.fillRect(x + 8 + ((v + 3) / 6) * (w - 18) - 1, y + 19, 2, 14);
  g.textAlign = 'center';
  g.fillStyle = v > 0.35 ? cUp : v < -0.35 ? cDown : '#b8bcc8';
  g.fillText(v > 1.5 ? 'Strong positive' : v > 0.35 ? 'Positive' : v < -1.5 ? 'Strong negative' : v < -0.35 ? 'Negative' : 'Balanced', x + w / 2, y + 43);
  g.restore();
}

export function mountOrProfile(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<OrpUi>({
    app, id: ID, name: NAME, icon: '🧭', defaults: ORP_UI, groups: ORP_GROUPS,
    tip: 'the opening range with session windows, the session\'s volume profile and unusually high volume.',
    note: 'Shows where the opening range sits against the volume of this session and the one before. POC = the price row with the most volume, HVN = busy rows, LVN = thin rows. The profile spreads each candle\'s volume evenly over its range, so it is an estimate. The POC and nodes of a running session move as it grows. Buy / sell volume marks only say that a candle had far more volume than usual and which way it closed, not who traded. Marks and context only: no entries or stops. Closed bars only; not advice.',
  });
  const volume = chartVolume(app);
  const run = toolCache<OrpResult & { boxes: Array<{ name: string; col: string; list: ReturnType<typeof orpBoxes> }> }>(app);
  let fmtP = String as (v: number) => string;
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    if (!orpFits(app.cfg.timeframeMs || 60_000, S.range)) return drawNotice(g, tr, ID, `${NAME}: use a chart of ${orpLength(S.range)}m or lower`);
    const vb = volume(S.src, S.custom);
    if (vb?.note) drawNotice(g, tr, ID, `${NAME}: ${vb.note}`);
    if (!vb || vb.bars.length < 3) return;
    const p = pick<OrpParams>(S, ORP_DEFAULTS);
    const wins = WINDOWS.filter(([id]) => S[`${id}On`]).map(([id, name, , col]) => ({ name, col, hours: S[`${id}Hours`] }));
    const { bars, res } = run(`${JSON.stringify([p, wins])}|${vb.key}`, () => vb.bars.map(toBar), (b) => ({ ...runOrProfile(b, p), boxes: wins.map((q) => ({ name: q.name, col: q.col, list: orpBoxes(b, q.hours, p.zone) })) }), (r, b, li) => {
      const sym = app.feed?.symbol ?? '';
      const say = (text: string) => app.pushEvent({ ts: Date.now(), level: 'signal', text });
      const br = r.breaks[r.breaks.length - 1], im = r.impulses[r.impulses.length - 1];
      if (S.aBreak && br?.i === li) say(orpBreakText(br, sym, fmtP));
      if (S.aVol && im?.i === li) say(orpVolumeText(im, sym, fmtP(b[li].c)));
      const poc = S.aPoc ? orpPocTouches(b, r, p).pop() : undefined;
      if (poc?.i === li) say(orpPocText(sym, fmtP(poc.p)));
    });
    const li = bars.length - 1, cur = res.sessions[res.sessions.length - 1], before = res.sessions[res.sessions.length - 2], or = cur?.or;
    const w = viewOf(app, tr, bars);
    inPlot(g, tr, () => {
      const L = (i: number) => w.X(i) - w.bw / 2, R = (i: number) => w.X(i) + w.bw / 2;
      // Big faint words in the middle of a box, no wider than the box.
      const word = (text: string, x0: number, x1: number, y: number, col: string) => {
        const size = Math.min(30, ((x1 - x0) / text.length) * 1.4);
        if (size < 8) return;
        g.font = `600 ${size}px system-ui, sans-serif`;
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillStyle = col;
        g.fillText(text, (x0 + x1) / 2, y);
      };
      for (const q of res.boxes)
        for (const s of q.list.slice(-S.days)) {
          zone(g, tr, L(s.from), R(s.to), s.hi, s.lo, q.col, 0.07, 0.3);
          if (S.names) word(q.name, L(s.from), R(s.to), tr.pToY((s.hi + s.lo) / 2), alpha(q.col, 0.45));
        }
      const col = { POC: '#ffffff', HVN: S.cHvn, LVN: S.cLvn };
      const end = tr.plotRight + 2, taken: number[] = [];
      // Labels stack at the right edge; one that would cover another is left out (its line stays).
      const label = (text: string, price: number, c: string) => {
        const y = tr.pToY(price);
        if (!S.labels || taken.some((q) => Math.abs(q - y) < 12)) return;
        taken.push(y);
        note(g, text, tr.plotRight - 6, y + 7, c);
      };
      if (S.nowNodes && res.now)
        for (const q of res.now.nodes) {
          zone(g, tr, L(cur.from), end, q.hi, q.lo, col[q.kind], q.kind === 'POC' ? 0.1 : 0.06, q.kind === 'POC' ? 0.55 : 0.3);
          label(`${q.kind} ${fmtP(q.p)}`, q.p, col[q.kind]);
        }
      if (S.prevNodes && res.prev)
        for (const q of res.prev.nodes) {
          hLine(g, tr, L(before.from), end, q.p, alpha(col[q.kind], q.kind === 'POC' ? 0.6 : 0.35), 1, [2, 4]);
          label(`previous ${q.kind} ${fmtP(q.p)}`, q.p, alpha(col[q.kind], 0.7));
        }
      // The profile starts right of the newest candle, or hugs the price axis when there is no room.
      const wide = Math.min(S.width * w.bw, tr.plotRight * 0.3), x0 = Math.min(w.X(li) + 7 * w.bw, tr.plotRight - wide);
      const bars2 = (q: OrpProfile, c: string, op: number) => {
        g.fillStyle = alpha(c, op);
        q.rows.forEach((v, k) => {
          const y = tr.pToY(q.lo + q.step * (k + 1));
          g.fillRect(x0, y, Math.max(1, (wide * v) / q.max), Math.max(1, tr.pToY(q.lo + q.step * k) - y - 1));
        });
      };
      if (w.X(li) < tr.plotRight + w.bw) {
        if (S.prevProfile && res.prev) bars2(res.prev, '#8a9ab0', 0.18);
        if (S.nowProfile && res.now) bars2(res.now, S.cRange, 0.28);
      }
      if (or) {
        const a = L(or.from), z = R(cur.to);
        zone(g, tr, a, z, or.hi, or.lo, S.cRange, 0.1, 0.4);
        if (or.done !== undefined) {
          hLine(g, tr, a, z, or.hi, S.cDown, 2);
          hLine(g, tr, a, z, or.lo, S.cUp, 2);
          if (S.labels) {
            const x = (Math.max(0, a) + Math.min(tr.plotRight, z)) / 2;
            if (S.names) word('OPENING RANGE', a, z, tr.pToY((or.hi + or.lo) / 2), alpha(S.cRange, 0.8));
            tag(g, x, tr.pToY(or.hi), `Range high ${fmtP(or.hi)}`, '#c04a4a');
            tag(g, x, tr.pToY(or.lo), `Range low ${fmtP(or.lo)}`, '#2f8f5d');
          }
        }
      }
      if (S.marks) for (const q of res.impulses) if (q.shown && w.inView(q.i)) tag(g, w.X(q.i), tr.pToY(bars[q.i].l) + 16, `${q.dir === 1 ? 'Buy' : 'Sell'} vol ${q.size}`, q.dir === 1 ? '#0a9c6c' : '#d6304c');
    });
    if (S.table) {
      const s = orpState(bars, res), c = (d: number) => (d === 1 ? S.cUp : d === -1 ? S.cDown : S.cRange);
      const nodes = (kind: string) => res.now?.nodes.filter((q) => q.kind === kind).map((q) => fmtP(q.p)).join(' | ') || '–';
      const count = (d: number) => String(cur ? res.impulses.filter((q) => q.shown && q.dir === d && q.i >= cur.from).length : 0);
      drawTable(g, tr, ID, 'OPENING RANGE PROFILE', [
        ['State', s.text, c(s.dir)],
        ['Trend', `${res.trend.dir === 1 ? 'Bullish' : res.trend.dir === -1 ? 'Bearish' : 'Chop'} · ${res.trend.score}/100`, c(res.trend.dir)],
        ['Last full session', s.last ?? '–', c(s.last?.toLowerCase().includes('up') ? 1 : s.last?.toLowerCase().includes('down') ? -1 : 0)],
        ['Previous nodes', s.magnet.text, c(s.magnet.dir)],
        ['Range size', or ? fmtP(or.hi - or.lo) : '–'],
        ['POC', nodes('POC')],
        ['HVN', nodes('HVN'), S.cHvn],
        ['LVN', nodes('LVN'), S.cLvn],
        ['Buy / sell marks', `${count(1)} / ${count(-1)}`],
      ]);
    }
    if (S.meter) drawMeter(g, tr, res, S.cUp, S.cDown);
  };
}
