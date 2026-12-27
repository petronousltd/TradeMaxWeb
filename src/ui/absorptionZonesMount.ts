/**
 * Absorption Zones on the chart — Indicators & Strategies → Flow & Reversal → Order-flow & auction models. Draws
 * src/indicators/absorptionZones.ts: volume rows, the buy / sell spine, graded zones and the trades.
 *
 * Usage (main.ts): mountAbsorptionZones({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { ABS_DEFAULTS, type AbsHow, type AbsMap, absorptionMap, type AbsParams, type AbsPath, type AbsResult, type AbsTrade, type AbsZone, runAbsorptionZones } from '../indicators/absorptionZones';
import { dirSuffix } from '../notify/dirAlert';
import { aucSize } from './auctionModelMount';
import type { ChartTransform, ChartView } from './chart';
import { alpha, chartTool, drawNotice, drawTable, hLine, inPlot, note, pick, tag, toBar, toolCache, type ToolGroups, tradeMarks, tradePanel, viewOf, zone } from './chartTool';
import { dirOf } from './perfPanel';
import { chartVolume, VOLUME_SOURCES, type VolumeSource } from './sourceCandles';

const ID = 'absorption-zones', NAME = 'Absorption Zones';
export type AbsUi = AbsParams & { enabled: boolean; src: VolumeSource; custom: string; equity: number; risk: number; span: number; thin: number } & Record<'strips' | 'spine' | 'zones' | 'follow' | 'marks' | 'table' | 'aIn' | 'aOut' | 'aLock', boolean> & Record<'cBuy' | 'cSell' | 'cPoc', string>;
export const ABS_UI: AbsUi = {
  ...ABS_DEFAULTS, enabled: false, src: 'auto', custom: 'binance:XAUUSDT', equity: 25_000, risk: 1, span: 68, thin: 6, strips: true, spine: true, zones: true, follow: true, marks: true, table: true, aIn: true, aOut: true, aLock: false,
  cBuy: '#10b981', cSell: '#f43f5e', cPoc: '#f59e0b',
};
export const ABS_GROUPS: ToolGroups<AbsUi> = [
  ['Profile', [{ k: 'look', label: 'Lookback (bars)', num: [40, 600, 1] }, { k: 'rows', label: 'Price rows', num: [16, 44, 1] }, { k: 'tact', label: 'Second, shorter lookback (bars)', num: [40, 200, 1] }, { k: 'va', label: 'Value area (%)', num: [55, 85, 'any'] }]],
  ['Zones', [{ k: 'buys', label: 'Buy zones', num: [0, 5, 1] }, { k: 'sells', label: 'Sell zones', num: [0, 5, 1] }, { k: 'minVol', label: 'Min volume (× average row)', num: [0.25, 1.6, 'any'] }, { k: 'minImb', label: 'Strong imbalance (%)', num: [4, 35, 'any'] }, { k: 'sep', label: 'Rows between zones', num: [1, 5, 1] }, { k: 'merge', label: 'Join strong neighbours', type: 'check' }]],
  ['Entries', [{ k: 'lock', label: 'PoC lock', options: [['strict', 'longs above, shorts below the PoC'], ['adaptive', 'also flips on a dense newer PoC'], ['off', 'off, both sides']] }, { k: 'absorb', label: 'Absorption: rejection of a zone', type: 'check' }, { k: 'trap', label: 'Trap: failed exit from the value area', type: 'check' }, { k: 'flow', label: 'Flow: pullback in a trend', type: 'check' }, { k: 'anchor', label: 'Anchor: PoC taken back or lost', type: 'check' }, { k: 'minBar', label: 'Min order flow of the candle (%)', num: [5, 60, 'any'] }]],
  ['Guards', [{ k: 'room', label: 'Room to the next opposite zone', type: 'check' }, { k: 'roomAtr', label: 'Room (× ATR)', num: [0.5, 2, 'any'] }, { k: 'late', label: 'No late flow entries', type: 'check' }, { k: 'swing', label: 'Anchor needs a prior swing', type: 'check' }, { k: 'ceiling', label: 'Easier anchor shorts', type: 'check' }, { k: 'lockout', label: 'Pause at the price of a loss', type: 'check' }, { k: 'cool', label: 'Same side again after (bars)', num: [4, 30, 1] }, { k: 'coolRev', label: 'Other side after (bars)', num: [1, 15, 1] }]],
  ['Trades', [{ k: 'fill', label: 'Entry', options: [['open', 'next candle\'s open'], ['close', 'signal candle\'s close']] }, { k: 'rr', label: 'Target (R)', num: [1, 5, 'any'] }, { k: 'pad', label: 'Stop beyond the swing (ATR)', num: [0.1, 0.7, 'any'] }, { k: 'minStop', label: 'Min stop (ATR)', num: [0.8, 2.2, 'any'] }, { k: 'maxStop', label: 'Max stop (ATR)', num: [1.4, 3.8, 'any'] }, { k: 'flip', label: 'Close when the lock flips', type: 'check' }, { k: 'shield', label: 'Stop to +0.15R after +1.65R', type: 'check' }, { k: 'expire', label: 'Close after a time', type: 'check' }, { k: 'hold', label: 'Time (bars)', num: [14, 160, 1] }, { k: 'equity', label: 'Account ($)', num: [1, 1e9, 'any'] }, { k: 'risk', label: 'Risk per trade (%)', num: [0.01, 10, 'any'] }]],
  ['Volume', [{ k: 'src', label: 'Source', options: VOLUME_SOURCES }, { k: 'custom', label: 'Custom market', type: 'market' }]],
  ['Alerts', [{ k: 'aIn', label: 'Entry', type: 'check' }, { k: 'aOut', label: 'Trade closed', type: 'check' }, { k: 'aLock', label: 'PoC lock flips', type: 'check' }]],
  ['Show', [{ k: 'zones', label: 'Zones', type: 'check' }, { k: 'span', label: 'Zone length (bars)', num: [25, 250, 1] }, { k: 'strips', label: 'Volume rows', type: 'check' }, { k: 'thin', label: 'Hide rows below (% of the PoC)', num: [0, 30, 'any'] }, { k: 'spine', label: 'Buy / sell spine', type: 'check' }, { k: 'follow', label: 'Follow the chart when scrolled back', type: 'check' }, { k: 'marks', label: 'Trades', type: 'check' }, { k: 'table', label: 'Table', type: 'check' }, { k: 'cBuy', label: 'Buy', type: 'color' }, { k: 'cSell', label: 'Sell', type: 'color' }, { k: 'cPoc', label: 'PoC', type: 'color' }]],
];

export const ABS_PATHS: Record<AbsPath, string> = { absorb: 'zone rejected', trap: 'failed exit from the value area', flow: 'pullback in the trend', anchor: 'PoC taken back' };
export const absTail = (t: Pick<AbsTrade, 'path' | 'dir'>): string => (t.path === 'anchor' && t.dir === -1 ? 'PoC lost' : ABS_PATHS[t.path]);
export const HOW_CLOSED: Record<AbsHow, string> = { stop: 'stop', target: 'target', flip: 'PoC lock flipped', shield: 'moved stop', time: 'time is up' };
const WHY: Record<AbsZone['why'], [buy: string, sell: string]> = { poc: ['PoC', 'PoC'], flow: ['buyers absorb', 'sellers absorb'], wick: ['rejected wicks', 'rejected wicks'], volume: ['heavy volume', 'heavy volume'] };
const signed = (v: number, d = 0): string => `${v >= 0 ? '+' : ''}${v.toFixed(d)}`;
export const absZoneText = (z: AbsZone): string => `${z.dir === 1 ? 'BUY' : 'SELL'} ${'★'.repeat(z.stars)} ${WHY[z.why][z.dir === 1 ? 0 : 1]} ${signed(z.imb)}%${z.holds ? ` · held ${z.holds}×` : ''}`;
export const nearestZone = (m: AbsMap | undefined, dir: 1 | -1, c: number): AbsZone | undefined => m?.zones.filter((z) => z.dir === dir).sort((a, b) => Math.abs(a.lo + a.hi - 2 * c) - Math.abs(b.lo + b.hi - 2 * c))[0];
export const absEntryText = (t: AbsTrade, sym: string, f: (v: number) => string, size: string): string => `${NAME} · ${t.dir === 1 ? 'LONG' : 'SHORT'} ${sym} @ ${f(t.entry)} · SL ${f(t.stop)} · TP ${f(t.target)} · ${absTail(t)} · size ${size}`;
export const absOutText = (t: AbsTrade, sym: string, f: (v: number) => string): string => `${NAME} · ${t.dir === 1 ? 'long' : 'short'} closed (${HOW_CLOSED[t.how!]}) · ${sym} ${signed(t.r!, 2)}R · price ${f(t.exit!)}`;

export function mountAbsorptionZones(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<AbsUi>({
    app, id: ID, name: NAME, icon: '🦋', defaults: ABS_UI, groups: ABS_GROUPS, perf: true,
    tip: 'graded buy and sell zones from volume by price, and entries on the right side of the PoC with stop and 2R target.',
    note: 'Volume by price of the last 200 bars. Each candle\'s volume is split into buying and selling from its body and where it closes, so these are estimates, not real orders. Orange = the row with the most volume (PoC). Zones: up to three buy and three sell zones with one to three stars; "held" counts how often price came back and closed on the right side. Spine at the right edge: estimated buying to the left, selling to the right. Entries: longs only after a close above the PoC, shorts only below it (PoC lock); the stop lies behind the last swing, the target is 2R, and an open trade closes when the lock flips. With the lock on, traps are very rare, because they start on the other side of the PoC. One trade at a time. Port of an open script by Algor_Terminal (MPL 2.0), without its webhook text. In our test on 4-hour candles over four years the default settings about broke even on BTC and SOL and lost on ETH. No spread or commission in the record. Closed bars only; not advice.',
  });
  const volume = chartVolume(app), run = toolCache<AbsResult>(app), old = new WeakMap<AbsResult, { key: string; map?: AbsMap }>();
  let fmtP = String as (v: number) => string;
  const size = (t: AbsTrade, sym: string): string => aucSize((S.equity * S.risk) / 100, Math.abs(t.target - t.entry) / S.rr, sym);
  const read = (tr: ChartTransform) => {
    if (!S.enabled || tr.priceBased) return undefined;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const p = pick<AbsParams>(S, ABS_DEFAULTS), sym = app.feed?.symbol ?? '', vb = volume(S.src, S.custom);
    if (!vb || vb.bars.length < 3) return { note: vb?.note };
    const got = run(`${JSON.stringify(p)}|${vb.key}`, () => vb.bars.map(toBar), (b) => runAbsorptionZones(b, p), (r, _b, li) => {
      const say = (level: 'info' | 'signal', text: string) => app.pushEvent({ ts: Date.now(), level, text });
      const t = r.trades[r.trades.length - 1], out = r.trades.slice(-2).find((x) => x.exitI === li), now = r.regime[li], was = r.regime[li - 1];
      if (S.aOut && out) say('info', absOutText(out, sym, fmtP));
      if (S.aLock && now && was && now !== was) say('info', `${NAME} · PoC lock flips · ${sym} · now ${now === 1 ? 'longs' : 'shorts'} only`);
      if (S.aIn && t?.i === li) say('signal', absEntryText(t, sym, fmtP, size(t, sym)) + dirSuffix(dirOf(ID), t));
    });
    return { note: vb.note || (vb.bars.length < S.look ? `the lookback needs ${S.look} candles, the chart has ${vb.bars.length}` : ''), p, sym, ...got };
  };
  /** The newest map, or the one of the last visible bar when the chart is scrolled back. */
  const mapAt = (d: { p: AbsParams; bars: ReturnType<typeof toBar>[]; res: AbsResult }, tr: ChartTransform): AbsMap | undefined => {
    const li = d.bars.length - 1, end = viewOf(app, tr, d.bars).i1;
    if (!S.follow || end >= li - 2 || end < 12) return d.res.map;
    const key = `${end}`, had = old.get(d.res);
    if (had?.key === key) return had.map;
    const map = absorptionMap(d.bars, end, d.res.regime[end], d.p);
    old.set(d.res, { key, map });
    return map;
  };
  /** Middle of the spine and the longest wing, in pixels. */
  const spineAt = (tr: ChartTransform) => {
    const wing = Math.min(64, tr.plotRight * 0.07);
    return { wing, x: tr.plotRight - wing - 52 };
  };

  const prevU = chart.underlay;
  chart.underlay = (g, tr) => {
    prevU?.(g, tr);
    const d = read(tr);
    if (!d || !('bars' in d)) return;
    const m = mapAt(d, tr);
    if (!m) return;
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, d.bars), max = m.vol[m.poc], right = S.spine ? Math.max(w.X(m.end), spineAt(tr).x) : w.X(m.end);
      if (S.strips)
        m.vol.forEach((v, r) => {
          const share = v / max, imb = v > 0 ? ((m.bid[r] - m.ask[r]) / v) * 100 : 0;
          if (share < S.thin / 100) return;
          const c = r === m.poc ? S.cPoc : Math.abs(imb) < 3 ? '#94a3b8' : imb > 0 ? S.cBuy : S.cSell;
          zone(g, tr, w.X(m.end - Math.round(m.bars * (0.16 + 0.84 * share))), right, m.lo + (r + 0.97) * m.step, m.lo + (r + 0.03) * m.step, c, r === m.poc ? 0.14 : 0.03 + share * 0.07);
        });
      if (S.zones)
        for (const z of m.zones) {
          const c = z.why === 'poc' ? S.cPoc : z.dir === 1 ? S.cBuy : S.cSell, x0 = w.X(m.end - Math.max(8, Math.min(z.age, S.span))), x1 = w.X(m.end + 2);
          zone(g, tr, x0, x1, z.hi, z.lo, c, z.inside ? 0.22 : 0.16);
          g.fillStyle = alpha(c, 0.85);
          g.fillRect(x0, tr.pToY(z.hi), 3, tr.pToY(z.lo) - tr.pToY(z.hi));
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
    const { bars, res, sym } = d, li = bars.length - 1, m = mapAt(d, tr), open = res.trades.length && res.trades[res.trades.length - 1].exitI === undefined ? res.trades[res.trades.length - 1] : undefined;
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      if (S.zones && m)
        for (const z of m.zones) {
          const c = z.why === 'poc' ? S.cPoc : z.dir === 1 ? S.cBuy : S.cSell, x0 = w.X(m.end - Math.max(8, Math.min(z.age, S.span)));
          hLine(g, tr, x0, w.X(m.end + 2), z.dir === 1 ? z.hi : z.lo, alpha(c, 0.8), 1);
          note(g, absZoneText(z), Math.max(4, x0 + 6), tr.pToY(z.dir === 1 ? z.lo : z.hi), c, 'left', z.dir === 1 ? 1 : -1);
        }
      if (S.spine && m) {
        const { x, wing } = spineAt(tr), side = Math.max(...m.bid, ...m.ask), y = (r: number) => tr.pToY(m.lo + r * m.step), avg = m.total / m.vol.length;
        g.fillStyle = 'rgba(15,23,42,0.72)';
        g.fillRect(x - wing - 3, y(m.vol.length) - 3, wing * 2 + 6, y(0) - y(m.vol.length) + 6);
        g.fillStyle = 'rgba(148,163,184,0.1)';
        g.fillRect(x - wing - 3, y(m.vaHi + 1), wing * 2 + 6, y(m.vaLo) - y(m.vaHi + 1));
        m.vol.forEach((v, r) => {
          const top = y(r + 0.91), h = Math.max(1, y(r + 0.09) - top), va = r >= m.vaLo && r <= m.vaHi, poc = r === m.poc, b = (m.bid[r] / side) * wing, a = (m.ask[r] / side) * wing, imb = v > 0 ? ((m.bid[r] - m.ask[r]) / v) * 100 : 0;
          g.fillStyle = poc ? alpha(S.cPoc, 0.75) : alpha(S.cBuy, va ? 0.5 : 0.28);
          g.fillRect(x - b, top, b, h);
          g.fillStyle = poc ? alpha(S.cPoc, 0.75) : alpha(S.cSell, va ? 0.5 : 0.28);
          g.fillRect(x, top, a, h);
          g.fillStyle = poc ? S.cPoc : b > a ? S.cBuy : S.cSell;
          g.fillRect(b > a ? x - (b - a) : x, top + h * 0.3, Math.abs(a - b), h * 0.4);
          const name = poc ? 'PoC ' : r === m.vaHi ? 'VAH ' : r === m.vaLo ? 'VAL ' : '';
          if (name || (Math.abs(imb) >= 15 && v >= avg * 0.72)) note(g, `${name}${signed(imb)}%`, x + wing + 4, top + h / 2 + 8, poc ? S.cPoc : imb >= 8 ? S.cBuy : imb <= -8 ? S.cSell : '#94a3b8', 'left');
        });
        tag(g, x, y(m.vol.length) - 12, 'BUY | SELL', '#0f172a');
      }
      if (S.marks) tradeMarks(g, tr, w, ID, res.trades, bars, S.cBuy, S.cSell);
    });
    if (S.table && m) {
      const c = bars[m.end].c, near = (z?: AbsZone) => (z ? `${fmtP(z.lo)} to ${fmtP(z.hi)} ${'★'.repeat(z.stars)}` : 'none'), col = (v: number) => (v > 0 ? S.cBuy : v < 0 ? S.cSell : '#ffffff');
      drawTable(g, tr, ID, 'ABSORPTION ZONES', [
        ['Trade', open ? `${open.dir === 1 ? 'Long' : 'Short'} at ${fmtP(open.entry)}` : 'none open', open ? col(open.dir) : '#ffffff'],
        ...(open ? [['SL · TP', `${fmtP(open.stop)} · ${fmtP(open.target)}`], ['Size', size(open, sym)]] as const : []),
        ['PoC lock', d.p.lock === 'off' ? 'off' : m.side === 1 ? 'longs only' : 'shorts only', d.p.lock === 'off' ? '#ffffff' : col(m.side)],
        ['PoC', fmtP(m.pocP), S.cPoc],
        ['Value area', `${fmtP(m.val)} to ${fmtP(m.vah)}`],
        ['Buying · selling', `${m.buying.toFixed(0)}% · ${(100 - m.buying).toFixed(0)}%`, col(Math.abs(2 * m.buying - 100) >= 4 ? m.buying - 50 : 0)],
        ['Buy zone', near(nearestZone(m, 1, c)), S.cBuy],
        ['Sell zone', near(nearestZone(m, -1, c)), S.cSell],
        ['Trend · RSI', `${res.trend === 1 ? 'up' : res.trend === -1 ? 'down' : 'flat'} · ${res.rsi.toFixed(0)}`, col(res.trend)],
      ], S.spine);
    }
    if (li >= 0) tradePanel(g, tr, app, ID, 'ABSORPTION ZONES', res, bars, res.trades, () => S.enabled);
  };
}
