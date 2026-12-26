/**
 * Auction Model on the chart — Indicators & Strategies → Flow & Reversal → Order-flow & auction models. Draws
 * src/indicators/auctionModel.ts: the previous session's value area, the impulse with its low-volume node, big-order
 * bubbles, and trades with their boxes and record. Collects the real big orders from the trade stream.
 *
 * Usage (main.ts): mountAuctionModel({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { Trade } from '../core/types';
import { futuresPointValue, futuresRoot } from '../feeds/futuresSpecs';
import { AUC_DEFAULTS, type AucEvent, type AucKind, type AucParams, type AucProfile, aucProblem, aucQty, type AucResult, aucState, type AucTrade, BigOrders, runAuctionModel } from '../indicators/auctionModel';
import { type Bar, nyDay } from '../indicators/barTools';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartView } from './chart';
import { alpha, chartTool, cross, drawNotice, drawTable, hLine, inPlot, note, pick, tag, toBar, toolCache, type ToolGroups, tradePanel, viewOf, zone } from './chartTool';
import { shortVol } from './heavyAbsorptionMount';
import { dirFlipped, dirOf } from './perfPanel';
import { chartVolume, higherCandles, VOLUME_SOURCES, type VolumeSource } from './sourceCandles';

const ID = 'auction-model', NAME = 'Auction Model';
export type AucUi = AucParams & { enabled: boolean; lots: number; share2: number; merge: number; equity: number; src: VolumeSource; custom: string; days: number } & Record<'value' | 'impulse' | 'others' | 'bubbles' | 'boxes' | 'table' | 'aState' | 'aLevel' | 'aIn' | 'aOut', boolean> & Record<'cUp' | 'cDown' | 'cIn' | 'cOut', string>;
export const AUC_UI: AucUi = {
  ...AUC_DEFAULTS, enabled: false, lots: 30, share2: 0.2, merge: 0, equity: 100_000, src: 'auto', custom: 'binance:XAUUSDT', days: 2,
  value: true, impulse: true, others: false, bubbles: true, boxes: true, table: true, aState: true, aLevel: true, aIn: true, aOut: true, cUp: '#26a69a', cDown: '#ef5350', cIn: '#2f5fe0', cOut: '#b8a22e',
};
export const AUC_GROUPS: ToolGroups<AucUi> = [
  ['1 · Direction', [{ k: 'hours', label: 'Session (New York)', type: 'session' }, { k: 'ctx', label: 'Context candles', options: [[180_000, '3m'], [300_000, '5m'], [900_000, '15m']] }, { k: 'va', label: 'Value area %', num: [50, 95, 'any'] }, { k: 'rowTicks', label: 'Profile row (ticks)', num: [1, 100, 1] }, { k: 'body', label: 'Strong candle: body, share of its range', num: [0, 1, 'any'] }, { k: 'range', label: 'range × ATR', num: [0, 10, 'any'] }, { k: 'hold', label: 'Closes that must hold outside', num: [0, 20, 1] }, { k: 'reaccept', label: 'Closes back that end it', num: [1, 20, 1] }, { k: 'pre', label: 'Count breakouts before the open', type: 'check' }]],
  ['2 · Location', [{ k: 'lookback', label: 'Impulse start within (context candles)', num: [2, 100, 1] }, { k: 'lvn', label: 'Low-volume node', options: [['deepest', 'Thinnest'], ['middle', 'Nearest the middle']] }, { k: 'lvnMin', label: 'Min height (ticks)', num: [1, 400, 1] }, { k: 'alert', label: 'Alert before it (ticks)', num: [0, 1000, 1] }]],
  ['3 · Trigger', [{ k: 'entry', label: 'Entry', options: [['retest', 'Breaks through the node, then retests it'], ['inside', 'May also turn inside the node']] }, { k: 'source', label: 'Big orders', options: [['auto', 'Real where available, else heavy candles'], ['orders', 'Real orders only'], ['bars', 'Heavy candles only']] }, { k: 'lots', label: 'NQ / MNQ: contracts, at least', num: [5, 5000, 1] }, { k: 'share2', label: 'Other markets: biggest % of orders', num: [0.01, 5, 'any'] }, { k: 'merge', label: 'One order: fills within (ms)', num: [0, 1000, 1] }, { k: 'big', label: 'Heavy candle: volume × median', num: [1, 50, 'any'] }, { k: 'bigLen', label: 'of the last (candles)', num: [5, 500, 1] }, { k: 'full', label: 'Full body, share of its range', num: [0.1, 1, 'any'] }, { k: 'strict', label: 'Candle must also open beyond the node', type: 'check' }, { k: 'absorb', label: 'Absorbed: at most past the node (ticks)', num: [0, 1000, 1] }, { k: 'needAbsorb', label: 'Needs absorption first', type: 'check' }, { k: 'cvd', label: 'Volume delta must agree', type: 'check' }, { k: 'cvdBars', label: 'over (candles)', num: [1, 200, 1] }]],
  ['Stop, target, hours', [{ k: 'trade', label: 'Entries (New York)', type: 'session' }, { k: 'flat', label: 'Close everything at', type: 'time' }, { k: 'stop', label: 'Stop behind the order (ticks)', num: [0, 1000, 1] }, { k: 'target', label: 'Target POC', options: [['last', 'Latest session with its POC ahead'], ['near', 'Nearest POC ahead'], ['prior', 'Session before only']] }, { k: 'minRr', label: 'Min target (R)', num: [0, 50, 'any'] }, { k: 'beAt', label: 'Break-even when', options: [['swing', 'the impulse’s end breaks'], ['bounce', 'the bounce at the node breaks']] }, { k: 'be', label: 'plus (ticks)', num: [0, 1000, 1] }, { k: 'trend', label: 'Trend day from a range of %', num: [0.1, 100, 'any'] }, { k: 'trail', label: 'Trailing stop', options: [['swing', 'Last context swing'], ['atr', 'ATR']] }, { k: 'trailAtr', label: 'ATR ×', num: [0.1, 50, 'any'] }, { k: 'tick', label: 'Tick size (0 = automatic)', num: [0, 1e6, 'any'] }]],
  ['Risk', [{ k: 'equity', label: 'Account ($)', num: [1, 1e10, 'any'] }, { k: 'risk', label: 'Risk per trade %', num: [0.01, 100, 'any'] }, { k: 'dayLimit', label: 'Daily loss limit %', num: [0.01, 100, 'any'] }, { k: 'clean', label: 'Trades before risking profit', num: [1, 50, 1] }, { k: 'share', label: 'Then risk this share of the day’s profit', num: [0.01, 1, 'any'] }]],
  ['Volume data', [{ k: 'src', label: 'Source', options: VOLUME_SOURCES }, { k: 'custom', label: 'Custom source', type: 'market' }]],
  ['Alerts', [{ k: 'aState', label: 'In / out of balance', type: 'check' }, { k: 'aLevel', label: 'Low-volume node, big order, absorption', type: 'check' }, { k: 'aIn', label: 'Entry', type: 'check' }, { k: 'aOut', label: 'Exit, break-even, daily limit', type: 'check' }]],
  ['Show', [{ k: 'days', label: 'Newest days', num: [1, 30, 1] }, { k: 'value', label: 'Previous session', type: 'check' }, { k: 'impulse', label: 'Impulse and node', type: 'check' }, { k: 'others', label: 'Other thin bands', type: 'check' }, { k: 'bubbles', label: 'Big orders', type: 'check' }, { k: 'boxes', label: 'Trades', type: 'check' }, { k: 'table', label: 'Table', type: 'check' }, { k: 'cUp', label: 'Up', type: 'color' }, { k: 'cDown', label: 'Down', type: 'color' }, { k: 'cIn', label: 'Value area', type: 'color' }, { k: 'cOut', label: 'Outside it', type: 'color' }]],
];

/** NQ and MNQ keep the model's own numbers (30 contracts, ticks of 0.25); other markets are measured. */
export const isNq = (symbol: string): boolean => ['NQ', 'MNQ'].includes(futuresRoot(symbol) ?? '');
export const aucTick = (symbol: string): number | undefined => (isNq(symbol) ? 0.25 : undefined);

/** "13 MNQ" for a risk in dollars; NQ is sized in MNQ, a tenth of it. */
export function aucSize(usd: number, dist: number, symbol: string): string {
  const root = futuresRoot(symbol), nq = isNq(symbol);
  const qty = aucQty(usd, dist, nq ? 2 : futuresPointValue(symbol));
  return root ? `${qty} ${nq ? 'MNQ' : root}` : `${Number(qty.toPrecision(3))} units`;
}
export const aucEntryText = (t: AucTrade, sym: string, f: (v: number) => string, equity: number): string => {
  const poc = Number.isFinite(t.target), risk = Math.abs(t.entry - t.stop);
  return `${NAME} · ${t.dir === 1 ? 'LONG' : 'SHORT'} ${sym} @ ${f(t.entry)} · SL ${f(t.stop)}${poc ? ` · TP ${f(t.target)}` : ''} · ${poc ? `earlier POC, ${(Math.abs(t.target - t.entry) / risk).toFixed(1)}R` : 'trailing stop, no fixed target'} · ${t.order.real ? 'big order' : 'heavy candle'} · risk ${t.risk.toFixed(2)} % (${aucSize((equity * t.risk) / 100, risk, sym)}) · phase ${t.phase}`;
};
export const aucEventText = (e: AucEvent, sym: string, price: string): string => `${NAME} · ${e.text} · ${sym} · close ${price}`;
const STATE_KINDS: AucKind[] = ['BALANCE', 'IMBALANCE_UP', 'IMBALANCE_DOWN'], LEVEL_KINDS: AucKind[] = ['LVN_SET', 'LVN_APPROACH', 'ABSORPTION', 'BIG_ORDER', 'SKIPPED'], OUT_KINDS: AucKind[] = ['MOVE_BE', 'TP_POC', 'SL', 'CLOSED', 'DAILY_LIMIT_HIT'];

/** Big orders of the chart's market, history replay included: starts over whenever the chart loads its trades again. */
function orderStream(app: OrderflowApp, opt: () => { mergeMs: number; share: number }) {
  let fp: unknown, key = '', rev = 0;
  let big = new BigOrders({ fixed: false, mergeMs: 0, share: 0.2 });
  const sync = () => {
    const o = opt(), sym = app.feed?.symbol ?? '', k = `${sym}|${o.mergeMs}|${o.share}`;
    if (app.tradeFp === fp && k === key) return;
    [fp, key] = [app.tradeFp, k];
    big = new BigOrders({ fixed: isNq(sym), ...o });
    rev++;
  };
  const host = app.plugins, orig = host.onTrade.bind(host);
  host.onTrade = (t: Trade) => {
    orig(t);
    sync();
    big.onTrade(t);
  };
  if (typeof window !== 'undefined') window.addEventListener('trademax:history-replayed', () => (rev++, (app.dirty = true)));
  return () => (sync(), { big, rev });
}

export function mountAuctionModel(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<AucUi>({
    app, id: ID, name: NAME, icon: '⚖️', defaults: AUC_UI, groups: AUC_GROUPS, perf: true,
    tip: 'direction from the previous day\'s value area, location at the impulse\'s low-volume node, trigger from a big order.',
    note: 'Made for NQ in the New York session on a 1-minute chart. (1) Inside the previous session\'s value area nothing is traded; a strong 5-minute close outside that holds gives the direction. (2) The impulse gets its own profile: its thinnest band is the low-volume node (LVN). (3) Price must break the node, come back to it, show a big order in the trade\'s direction and close a full-body candle beyond it. Stop behind the big order; everything out at the POC of an earlier session ahead, or a trailing stop when there is none or the day already moved a lot. ● = real big orders, only for the trades this chart has loaded; ○ = a stand-in, a candle with far more volume than usual, which does not say who traded. Older history and the scanner use the stand-in, so their record is not that of real orders. Expect several small losses in a row. Profiles spread each candle\'s volume over its range. No spread or commission in the record. Closed bars only; nothing is traded, not advice.',
  });
  const volume = chartVolume(app), higher = higherCandles(app, 3000);
  const stream = orderStream(app, () => ({ mergeMs: S.merge, share: S.share2 }));
  const run = toolCache<AucResult>(app);
  let fmtP = String as (v: number) => string;
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const p = pick<AucParams>(S, AUC_DEFAULTS), tf = app.cfg.timeframeMs || 60_000, sym = app.feed?.symbol ?? '';
    const problem = aucProblem(p, tf);
    if (problem) return drawNotice(g, tr, ID, `${NAME}: ${problem}`);
    const vb = volume(S.src, S.custom);
    if (vb?.note) drawNotice(g, tr, ID, `${NAME}: ${vb.note}`);
    if (!vb || vb.bars.length < 3) return;
    const old = higher(p.ctx, vb.bars[vb.bars.length - 1].start + tf);
    if (old === '…') return drawNotice(g, tr, ID, `${NAME}: loading earlier sessions…`);
    const older: Bar[] = old === 'n/a' ? [] : old, { big, rev } = stream();
    const { bars, res } = run(`${JSON.stringify(p)}|${S.lots}|${rev}|${older.length}@${older[older.length - 1]?.t}|${vb.key}`, () => vb.bars.map(toBar), (b) => runAuctionModel(b, p, tf, { tick: aucTick(sym), delta: vb.bars.map((x) => x.delta), older, orders: big.orders(S.lots), ordersFrom: vb.other ? Infinity : big.from }), (r, b, li) => {
      const say = (level: 'info' | 'signal', text: string) => app.pushEvent({ ts: Date.now(), level, text });
      for (const e of r.events) {
        if (e.i !== li) continue;
        if ((S.aState && STATE_KINDS.includes(e.kind)) || (S.aLevel && LEVEL_KINDS.includes(e.kind)) || (S.aOut && OUT_KINDS.includes(e.kind))) say('info', aucEventText(e, sym, fmtP(b[li].c)));
      }
      const t = r.trades[r.trades.length - 1];
      if (S.aIn && t?.i === li) say('signal', aucEntryText(t, sym, fmtP, S.equity) + dirSuffix(dirOf(ID), { ...t, target: Number.isFinite(t.target) ? t.target : undefined }));
    });
    const li = bars.length - 1, days = res.days.slice(-S.days), first = days[0]?.from ?? 0;
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars), L = (i: number) => w.X(i) - w.bw / 2, R = (i: number) => w.X(i) + w.bw / 2;
      const draw = (q: AucProfile, x0: number, wide: number, inside: (v: number) => boolean) =>
        q.rows.forEach((v, r) => {
          if (!(v > 0)) return;
          const y = tr.pToY(q.lo + q.step * (r + 1)), hgt = tr.pToY(q.lo + q.step * r) - y;
          g.fillStyle = alpha(inside(q.lo + q.step * (r + 0.5)) ? S.cIn : S.cOut, 0.4);
          g.fillRect(x0, y, Math.max(1, (v / q.max) * wide), Math.max(1, hgt - (hgt > 3 ? 1 : 0)));
        });
      if (S.value)
        for (const d of days) {
          const q = d.prior, a = bars.findIndex((x) => x.t >= q.t0), loaded = a >= 0 && bars[a].t < q.t1, x0 = loaded ? L(a) : L(d.from), x1 = d.live ? tr.plotRight + 2 : R(d.to);
          if (x1 < 0 || (loaded ? x0 : L(0)) > tr.plotRight) continue;
          // On its own session. Where the feed has no candles that far back, just left of the first candle, never over today's.
          const wide = Math.min(tr.plotRight * 0.14, loaded ? Math.max(30, (L(d.from) - x0) * 0.35) : tr.plotRight * 0.1), p0 = loaded ? x0 : L(0) - wide - 4;
          draw(q.profile, p0, wide, (v) => v >= q.val && v <= q.vah);
          if (!loaded) note(g, 'previous session', p0, tr.pToY(q.profile.lo + q.profile.step * q.profile.rows.length), '#c3cad8', 'left');
          hLine(g, tr, p0, x1, q.vah, '#d5dae6');
          hLine(g, tr, p0, x1, q.val, '#d5dae6');
          hLine(g, tr, p0, x1, q.poc, '#e53946', 1.5);
          if (d === days[days.length - 1]) for (const [t, v, c] of [['VAH', q.vah, '#d5dae6'], ['POC', q.poc, '#ff6b76'], ['VAL', q.val, '#d5dae6']] as const) note(g, `${t} ${fmtP(v)}`, Math.max(6, L(d.from) + 4), tr.pToY(v), c, 'left', t === 'VAL' ? -1 : 1);
        }
      if (S.impulse)
        for (const [k, q] of res.locations.entries()) {
          if (q.i < first || q.last < w.i0 || q.from > w.i1) continue;
          const now = q === days[days.length - 1]?.loc && days[days.length - 1].live, next = res.locations[k + 1], x0 = L(q.from), x1 = now ? tr.plotRight + 2 : R(q.last);
          // The profile of the newest impulse of a day, and of those that led to a trade; each node box starts where the last one ended.
          const prof = !next || nyDay(bars[next.i].t) !== nyDay(bars[q.i].t) || res.trades.some((t) => t.i >= q.i && t.i <= q.last);
          const z0 = prof ? Math.max(L(q.to), k && res.locations[k - 1].last >= q.to ? R(res.locations[k - 1].last) : 0) : L(q.i);
          if (prof) draw(q.profile, x0, Math.min(tr.plotRight * 0.12, Math.max(24, (R(q.to) - x0) * 0.5)), (v) => v >= q.val && v <= q.vah);
          zone(g, tr, z0, x1, q.node.hi, q.node.lo, '#9aa3b5', 0.22, 0.45);
          if (S.others) for (const o of q.others) zone(g, tr, z0, x1, o.hi, o.lo, '#9aa3b5', 0.08, 0.2);
          // Beside the box when there is room: inside it the candles make it unreadable.
          if (now) note(g, 'low volume node', tr.plotRight - 6, tr.pToY(q.node.hi), '#c3cad8');
          else if (prof) note(g, 'low volume node', Math.max(6, z0), tr.pToY(q.node.lo), '#c3cad8', 'left', -1);
          if (now) hLine(g, tr, R(q.i), x1, q.alert, '#ffd54f', 1, [2, 4]);
        }
      if (S.bubbles)
        for (const q of res.bubbles) {
          if (q.i < first || !w.inView(q.i)) continue;
          const c = q.dir === 1 ? S.cUp : S.cDown, rel = q.real ? q.size / (isNq(sym) ? S.lots : Math.max(big.auto, 1e-12)) : q.rel! / p.big;
          g.beginPath();
          g.arc(w.X(q.i), tr.pToY(q.p), Math.min(18, 4 + 3 * Math.sqrt(rel)), 0, Math.PI * 2);
          g.strokeStyle = c;
          g.lineWidth = 1.5;
          if (q.real) {
            g.fillStyle = alpha(c, 0.45);
            g.fill();
          }
          g.stroke();
        }
      if (S.boxes)
        for (const t of res.trades) {
          if (t.i < first || (t.exitI ?? li) < w.i0 || t.i > w.i1) continue;
          if (!dirFlipped(ID)) {
            const x0 = w.X(t.i), x1 = Math.max(R(t.exitI ?? li), x0 + 8), poc = Number.isFinite(t.target);
            zone(g, tr, x0, x1, Math.max(t.entry, t.stop), Math.min(t.entry, t.stop), S.cDown, 0.2, 0.5);
            if (poc) {
              zone(g, tr, x0, x1, Math.max(t.entry, t.target), Math.min(t.entry, t.target), S.cUp, 0.14, 0.4);
              note(g, `Previous Balance Area POC ${fmtP(t.target)}`, x0, tr.pToY(t.target), S.cUp, 'left', t.dir);
            }
            hLine(g, tr, w.X(t.beFrom), t.beI === undefined ? x1 : R(t.beI), t.beLevel, '#ffd54f', 1, [4, 3]);
            note(g, `stop to break-even past ${fmtP(t.beLevel)}`, x0, tr.pToY(t.beLevel), '#ffd54f', 'left', t.dir);
            // Beside the box, clear of the BUY / SELL tag; on its other side at the edge of the chart.
            const right = x1 + 80 < tr.plotRight;
            note(g, 'STOP LOSS', right ? x1 + 5 : x0 - 5, tr.pToY(t.stop) + 7, S.cDown, right ? 'left' : 'right');
            g.fillStyle = '#ffd54f';
            t.stops.forEach((v, k) => v !== t.stop && w.inView(t.i + k) && g.fillRect(L(t.i + k), tr.pToY(v) - 0.5, w.bw, 1.5));
            if (t.exitI !== undefined) cross(g, w.X(t.exitI), tr.pToY(t.exit!), t.win ? S.cUp : S.cDown);
          }
          if (w.inView(t.i)) tag(g, w.X(t.i), (t.dir === 1 ? Math.max(tr.pToY(bars[t.i].l), tr.pToY(t.stop)) : Math.min(tr.pToY(bars[t.i].h), tr.pToY(t.stop))) + t.dir * 14, t.dir === 1 ? 'BUY' : 'SELL', t.dir === 1 ? S.cUp : S.cDown);
        }
    });
    if (S.table) {
      const s = aucState(res), d = s.day, q = d?.loc, t = s.trade, c = (v: number) => (v > 0 ? S.cUp : v < 0 ? S.cDown : '#ffffff');
      const o = d?.step.order, usd = d ? (S.equity * d.nextRisk) / 100 : 0;
      drawTable(g, tr, ID, 'AUCTION MODEL', [
        ['Now', s.text, c(s.dir)],
        ...(d ? [['Value area', `${fmtP(d.prior.val)} – ${fmtP(d.prior.vah)}`], ['Direction', d.state === 1 ? 'Up, above value' : d.state === -1 ? 'Down, below value' : 'Balance', c(d.state)]] as const : []),
        ...(q ? [['Impulse', `${fmtP(q.start)} → ${fmtP(q.end)}`], ['Low-volume node', `${fmtP(q.node.lo)} – ${fmtP(q.node.hi)} · alert ${fmtP(q.alert)}`]] as const : []),
        ...(q && !t ? [['Trigger', `absorption ${d!.step.absorbed ? '✓' : '–'} · big order ${o ? `✓ ${o.real ? shortVol(o.size) : `${o.rel!.toFixed(1)}x`}` : '–'}`]] as const : []),
        ...(t ? [['Entry / stop', `${fmtP(t.entry)} / ${fmtP(t.stops[t.stops.length - 1])}`], ['Target', Number.isFinite(t.target) ? `${fmtP(t.target)} · ${(Math.abs(t.target - t.entry) / Math.abs(t.entry - t.stop)).toFixed(1)}R` : 'trailing stop'], ['Break-even', t.beI === undefined ? `past ${fmtP(t.beLevel)}` : 'done'], ['Size', aucSize((S.equity * t.risk) / 100, Math.abs(t.entry - t.stop), sym)]] as const : []),
        ...(d ? [['Day', `phase ${d.phase} · ${d.count} closed · ${d.pnl >= 0 ? '+' : ''}${d.pnl.toFixed(2)} %`, c(d.pnl)], ['Next risk', d.limit ? 'none, limit reached' : `${d.nextRisk.toFixed(2)} % ($${usd.toFixed(0)})${d.phase === 2 ? ' of the profit' : ''}`], ['Left before the daily limit', `${Math.max(0, S.dayLimit + d.pnl).toFixed(2)} %`]] as const : []),
      ]);
    }
    const closed = res.trades.filter((t) => t.exitI !== undefined), n = (f: (t: AucTrade) => boolean) => `${closed.filter(f).length} of ${closed.length}`;
    const avgR = (f: (t: AucTrade) => boolean) => { const v = closed.filter(f); return v.length ? `${(v.reduce((a, t) => a + t.r!, 0) / v.length).toFixed(2)}R (${v.length})` : '–'; };
    const traded = res.days.filter((d) => d.count), pnl = traded.map((d) => d.pnl), sg = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(2)} %`;
    let run1 = 0, worst = 0;
    for (const t of closed) worst = Math.max(worst, (run1 = t.r! < 0 ? run1 + 1 : 0));
    tradePanel(g, tr, app, ID, 'AUCTION MODEL', res, bars, res.trades, () => S.enabled, [['ON REAL BIG ORDERS', n((t) => t.order.real)], ['REACHED THE POC', n((t) => t.how === 'target')], ['AVG: POC TARGET', avgR((t) => t.mode === 'poc')], ['AVG: TRAILING', avgR((t) => t.mode === 'trail')], ['LONGEST LOSING RUN', String(worst)], ['TRADES / DAY', res.days.length ? (res.trades.length / res.days.length).toFixed(2) : '–'], ['BEST / WORST DAY', pnl.length ? `${sg(Math.max(...pnl))} / ${sg(Math.min(...pnl))}` : '–']]);
  };
}
