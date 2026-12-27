/**
 * Auction PoC on the chart — Indicators & Strategies → Flow & Reversal → Order-flow & auction models. Draws
 * src/indicators/auctionPoc.ts: volume profiles of the swings, untouched PoCs, the active defence zone and the trades.
 *
 * Usage (main.ts): mountAuctionPoc({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { cryptoMarket } from '../feeds/marketKind';
import { POC_DEFAULTS, POC_WHY, type PocBlock, type PocParams, type PocResult, type PocSignal, type PocTrade, runAuctionPoc } from '../indicators/auctionPoc';
import type { Bar } from '../indicators/barTools';
import { dirSuffix } from '../notify/dirAlert';
import { aucSize } from './auctionModelMount';
import type { ChartTransform, ChartView } from './chart';
import { alpha, chartTool, drawNotice, drawTable, hLine, inPlot, note, pick, tag, toBar, toolCache, type ToolGroups, tradeMarks, tradePanel, viewOf, zone } from './chartTool';
import { dirOf } from './perfPanel';
import { chartVolume, VOLUME_SOURCES, type VolumeSource } from './sourceCandles';

const ID = 'auction-poc', NAME = 'Auction PoC';
export type PocUi = PocParams & { enabled: boolean; src: VolumeSource; custom: string; past: number; equity: number; risk: number } & Record<'live' | 'pills' | 'rays' | 'spine' | 'channel' | 'zoneBox' | 'marks' | 'table' | 'aIn' | 'aOut' | 'aEnd' | 'aTouch', boolean> & Record<'cBull' | 'cBear' | 'cPoc' | 'cLive', string>;
export const POC_UI: PocUi = {
  ...POC_DEFAULTS, enabled: false, src: 'auto', custom: 'binance:XAUUSDT', past: 12, equity: 25_000, risk: 1, live: true, pills: true, rays: true, spine: false, channel: false, zoneBox: true, marks: true, table: true, aIn: true, aOut: true, aEnd: false, aTouch: false,
  cBull: '#06b6d4', cBear: '#f43f5e', cPoc: '#f59e0b', cLive: '#818cf8',
};
export const POC_GROUPS: ToolGroups<PocUi> = [
  ['Swing profiles', [{ k: 'swing', label: 'A swing turns by (× ATR 48)', num: [1.4, 8, 'any'] }, { k: 'minLeg', label: 'Min bars per swing', num: [4, 48, 1] }, { k: 'rows', label: 'Price rows', num: [10, 24, 1] }, { k: 'va', label: 'Value area (%)', num: [50, 85, 'any'] }, { k: 'naked', label: 'Untouched PoCs kept', num: [0, 6, 1] }]],
  ['Signal', [{ k: 'again', label: 'Per direction', options: [['flips', 'one signal until it flips or fails'], ['one', 'one more after a pullback']] }, { k: 'cooldown', label: 'Pullback entry after (bars)', num: [1, 20, 1] }, { k: 'window', label: 'Balance of the last (bars)', num: [10, 48, 1] }, { k: 'flow', label: 'Order flow over (bars)', num: [3, 16, 1] }, { k: 'minFlow', label: 'Min order flow (%)', num: [0, 40, 'any'] }, { k: 'atrLen', label: 'ATR length', num: [5, 100, 1] }, { k: 'accept', label: 'Close beyond the value area by (ATR)', num: [0, 1, 'any'] }, { k: 'away', label: 'Close away from the PoC by (ATR)', num: [0.1, 1.5, 'any'] }, { k: 'half', label: 'Close in its half of the candle', type: 'check' }]],
  ['Defence line', [{ k: 'zone', label: 'Width from', options: [['poc', 'PoC / value edge, near the ATR width'], ['atr', 'ATR only']] }, { k: 'zoneAtr', label: 'ATR width (×)', num: [0.5, 4, 'any'] }]],
  ['Trades', [{ k: 'exit', label: 'Leave at', options: [['rr', 'target, stop or opposite signal'], ['flip', 'stop or opposite signal']] }, { k: 'rr', label: 'Target (R)', num: [0.1, 50, 'any'] }, { k: 'equity', label: 'Account ($)', num: [1, 1e9, 'any'] }, { k: 'risk', label: 'Risk per trade (%)', num: [0.01, 10, 'any'] }]],
  ['When', [{ k: 'hours', label: 'Hours (not for coins)', options: [['all', 'all but 17:00 to 18:00 New York'], ['ldnny', '03:00 to 16:00 New York'], ['ny', '09:30 to 16:00 New York'], ['raw', 'always']] }, { k: 'gapGuard', label: 'Skip bars that open with a gap', type: 'check' }, { k: 'gap', label: 'Gap (× ATR)', num: [0.5, 5, 'any'] }]],
  ['Volume', [{ k: 'src', label: 'Source', options: VOLUME_SOURCES }, { k: 'custom', label: 'Custom market', type: 'market' }]],
  ['Alerts', [{ k: 'aIn', label: 'Signal', type: 'check' }, { k: 'aOut', label: 'Trade closed', type: 'check' }, { k: 'aEnd', label: 'Close beyond the defence line', type: 'check' }, { k: 'aTouch', label: 'Old PoC touched', type: 'check' }]],
  ['Show', [{ k: 'past', label: 'Finished profiles shown', num: [0, 65, 1] }, { k: 'live', label: 'Running swing', type: 'check' }, { k: 'pills', label: 'Delta and volume', type: 'check' }, { k: 'rays', label: 'Untouched PoCs', type: 'check' }, { k: 'spine', label: 'Swing lines', type: 'check' }, { k: 'channel', label: 'Rolling value area', type: 'check' }, { k: 'zoneBox', label: 'Defence zone', type: 'check' }, { k: 'marks', label: 'Trades', type: 'check' }, { k: 'table', label: 'Table', type: 'check' }, { k: 'cBull', label: 'Up', type: 'color' }, { k: 'cBear', label: 'Down', type: 'color' }, { k: 'cPoc', label: 'PoC', type: 'color' }, { k: 'cLive', label: 'Running swing', type: 'color' }]],
];

/** A market with candles on a Saturday trades round the clock. */
export const roundTheClock = (kind: string, symbol: string, b: readonly Bar[]): boolean => cryptoMarket(kind, symbol) || b.slice(-3000).some((x) => new Date(x.t).getUTCDay() === 6 && new Date(x.t).getUTCHours() >= 6);
const signed = (v: number, d = 0): string => `${v >= 0 ? '+' : ''}${v.toFixed(d)}`;
const short = (v: number): string => (v >= 1e9 ? `${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(1)}K` : v.toFixed(0));
export const pocPill = (q: PocBlock): string => `${q.dir === 1 ? '▲' : '▼'} ${signed(q.delta)}% Δ · ${short(q.total)}${q.real ? '' : ' bars'}`;
export const pocTail = (s: Pick<PocSignal, 'why' | 'flow'>): string => `${POC_WHY[s.why]} · flow ${signed(s.flow)}%`;
export const pocEntryText = (s: PocSignal, t: PocTrade | undefined, sym: string, f: (v: number) => string, size: string): string =>
  t ? `${NAME} · ${s.dir === 1 ? 'LONG' : 'SHORT'} ${sym} @ ${f(t.entry)} · SL ${f(t.stop)}${Number.isFinite(t.target) ? ` · TP ${f(t.target)}` : ''} · ${pocTail(s)} · size ${size}` : `${NAME} · ${s.dir === 1 ? 'buy' : 'sell'} signal again · ${sym} · close ${f(s.entry)} · ${pocTail(s)}`;
export const pocOutText = (t: PocTrade, sym: string, f: (v: number) => string): string => `${NAME} · ${t.dir === 1 ? 'long' : 'short'} closed (${t.timed ? 'opposite signal' : t.win ? 'target' : 'stop'}) · ${sym} ${signed(t.r!, 2)}R · price ${f(t.exit!)}`;

export function mountAuctionPoc(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<PocUi>({
    app, id: ID, name: NAME, icon: '🏛️', defaults: POC_UI, groups: POC_GROUPS, perf: true,
    tip: 'volume profiles of each swing with untouched PoCs, and closes that leave the value area of the last 18 bars.',
    note: 'Each finished swing gets a volume profile: orange = the price with the most volume (PoC), coloured = the value area (70 % of the volume), grey = outside it. A PoC that price has not touched again runs on as a dashed line. A swing is known only after price has turned, so its profile appears late. Signal: a close outside the value area of the last 18 bars, with order flow on its side. Order flow and delta here come from where each candle closes in its range, not from real buy and sell trades. The coloured zone runs from the entry to the defence line; a close beyond that line ends the signal. Tuned for 1h. The published code names no exit; ours is the defence line as the stop and 2R as the target, as in its author\'s picture. Coins and other markets that trade at weekends have no blocked hours. The size is a guide from your account and risk settings. Port of an open script by Algor_Terminal (MPL 2.0), without its webhook text. No spread or commission in the record. Closed bars only; not advice.',
  });
  const volume = chartVolume(app), run = toolCache<PocResult>(app);
  let fmtP = String as (v: number) => string;
  const size = (s: PocSignal, sym: string): string => aucSize((S.equity * S.risk) / 100, Math.abs(s.entry - s.defence), sym);
  const read = (tr: ChartTransform) => {
    if (!S.enabled || tr.priceBased) return undefined;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const p = pick<PocParams>(S, POC_DEFAULTS), sym = app.feed?.symbol ?? '', tf = app.cfg.timeframeMs || 60_000, vb = volume(S.src, S.custom);
    if (!vb || vb.bars.length < 3) return { note: vb?.note };
    const got = run(`${JSON.stringify(p)}|${tf}|${vb.key}`, () => vb.bars.map(toBar), (b) => runAuctionPoc(b, p, tf, roundTheClock(app.feed?.feedKind ?? '', sym, b)), (r, _b, li) => {
      const say = (level: 'info' | 'signal', text: string) => app.pushEvent({ ts: Date.now(), level, text });
      const s = r.signals[r.signals.length - 1], t = r.trades[r.trades.length - 1], out = r.trades.slice(-2).find((x) => x.exitI === li), ended = r.signals.slice(-2).find((x) => x.endI === li);
      if (S.aOut && out) say('info', pocOutText(out, sym, fmtP));
      if (S.aEnd && ended) say('info', `${NAME} · close beyond the defence line · ${sym} · ${ended.dir === 1 ? 'buy' : 'sell'} signal over at ${fmtP(ended.defence)}`);
      if (S.aTouch) for (const q of r.touched) if (q.endI === li) say('info', `${NAME} · old PoC touched · ${sym} · ${fmtP(q.p)}`);
      if (S.aIn && s?.i === li) say('signal', pocEntryText(s, t?.signal === s ? t : undefined, sym, fmtP, size(s, sym)) + (t?.signal === s ? dirSuffix(dirOf(ID), { ...t, target: Number.isFinite(t.target) ? t.target : undefined }) : ''));
    });
    return { note: vb.note || (vb.bars.length < 60 ? 'needs about 60 candles' : ''), p, sym, ...got };
  };

  const prevU = chart.underlay;
  chart.underlay = (g, tr) => {
    prevU?.(g, tr);
    const d = read(tr);
    if (!d || !('bars' in d)) return;
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, d.bars), { res } = d;
      const block = (q: PocBlock, live: boolean) => {
        const x0 = w.X(q.from), x1 = w.X(q.to);
        if (x1 < 0 || x0 > tr.plotRight) return;
        const c = live ? S.cLive : q.delta >= 0 ? S.cBull : S.cBear, span = q.to - q.from, step = (q.hi - q.lo) / q.rows.length, longest = Math.max(2, Math.round(span * (live ? 0.38 : 0.48)));
        zone(g, tr, x0, x1, q.vah, q.val, c, live ? 0.04 : 0.06);
        const xOf = (r: number) => Math.min(x1, x0 + Math.max(1, Math.round((q.rows[r] / q.max) * longest)) * w.bw);
        q.rows.forEach((v, r) => {
          const share = v / q.max, y = tr.pToY(q.lo + (r + 1) * step);
          g.fillStyle = r === q.pocRow ? alpha(S.cPoc, live ? 0.32 : 0.46) : r >= q.loRow && r <= q.hiRow ? alpha(c, live ? 0.14 + share * 0.14 : 0.25 + share * 0.22) : alpha('#64748b', 0.2);
          g.fillRect(x0, y, xOf(r) - x0, tr.pToY(q.lo + r * step) - y);
        });
        g.strokeStyle = alpha(c, live ? 0.5 : 0.75);
        g.lineWidth = 1;
        g.beginPath();
        g.moveTo(x0, tr.pToY(q.lo));
        q.rows.forEach((_, r) => {
          g.lineTo(xOf(r), tr.pToY(q.lo + r * step));
          g.lineTo(xOf(r), tr.pToY(q.lo + (r + 1) * step));
        });
        g.lineTo(x0, tr.pToY(q.hi));
        g.stroke();
        hLine(g, tr, x0, x1, q.vah, alpha(c, 0.6), 1, [1, 3]);
        hLine(g, tr, x0, x1, q.val, alpha(c, 0.6), 1, [1, 3]);
        hLine(g, tr, x0, x1, q.poc, live ? alpha(S.cPoc, 0.7) : S.cPoc, live ? 1 : 1.5, live ? [6, 4] : []);
      };
      if (S.past) for (const q of res.blocks.slice(-S.past)) block(q, false);
      if (S.live && res.live) block(res.live, true);
      const s = res.signals[res.signals.length - 1];
      if (S.zoneBox && s && s.endI === undefined) zone(g, tr, w.X(s.i), w.X(d.bars.length - 1 + 6), Math.max(s.entry, s.defence), Math.min(s.entry, s.defence), s.dir === 1 ? S.cBull : S.cBear, 0.12, 0.3);
    });
  };
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    const d = read(tr);
    if (!d) return;
    if (d.note) drawNotice(g, tr, ID, `${NAME}: ${d.note}`);
    if (!('bars' in d)) return;
    const { bars, res, sym } = d, li = bars.length - 1, s = res.signals[li < 0 ? 0 : res.signals.length - 1], on = s && s.endI === undefined ? s : undefined;
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars), shown = S.past ? res.blocks.slice(-S.past) : [];
      if (S.channel)
        for (const [k, c] of [['vah', S.cBull], ['poc', S.cPoc], ['val', S.cBear]] as const) {
          g.strokeStyle = alpha(c, 0.7);
          g.lineWidth = 1;
          g.beginPath();
          for (let i = Math.max(0, w.i0), up = false; i <= Math.min(li, w.i1); i++) {
            const v = res.bands[i]?.[k];
            if (v === undefined) continue;
            if (up) g.lineTo(w.X(i) - w.bw / 2, tr.pToY(v));
            else g.moveTo(w.X(i) - w.bw / 2, tr.pToY(v));
            g.lineTo(w.X(i) + w.bw / 2, tr.pToY(v));
            up = true;
          }
          g.stroke();
        }
      for (const q of shown) {
        if (S.spine) {
          g.strokeStyle = alpha(q.dir === 1 ? S.cBull : S.cBear, 0.6);
          g.setLineDash([5, 4]);
          g.beginPath();
          g.moveTo(w.X(q.from), tr.pToY(q.dir === 1 ? bars[q.from].l : bars[q.from].h));
          g.lineTo(w.X(q.to), tr.pToY(q.dir === 1 ? bars[q.to].h : bars[q.to].l));
          g.stroke();
          g.setLineDash([]);
        }
        if (S.pills && w.inView(q.to)) tag(g, w.X(q.to), tr.pToY(q.dir === 1 ? q.hi : q.lo) - q.dir * 12, pocPill(q), q.delta >= 0 ? '#0369a1' : '#9f1239');
      }
      if (S.rays) {
        for (const q of res.touched) hLine(g, tr, w.X(q.i), w.X(q.endI!), q.p, alpha(S.cPoc, 0.45), 1, [1, 3]);
        for (const q of res.naked) {
          hLine(g, tr, w.X(q.i), w.X(li + 3), q.p, S.cPoc, 1, [6, 4]);
          note(g, `nPoC ${fmtP(q.p)}`, Math.min(w.X(li + 3) + 4, tr.plotRight - 80), tr.pToY(q.p) + 5, S.cPoc, 'left');
        }
      }
      if (S.zoneBox && on) {
        const c = on.dir === 1 ? S.cBull : S.cBear, x0 = w.X(on.i), x1 = w.X(li + 6);
        hLine(g, tr, x0, x1, on.entry, c, 1.5);
        hLine(g, tr, x0, x1, on.shelf, alpha(S.cPoc, 0.7), 1, [1, 3]);
        hLine(g, tr, x0, x1, on.defence, '#94a3b8', 1.5, [6, 4]);
        note(g, `${on.dir === 1 ? 'buy' : 'sell'} zone ${fmtP(on.entry)}`, Math.min(x1 + 4, tr.plotRight - 100), tr.pToY(on.entry) + 5, c, 'left');
        note(g, `defence ${fmtP(on.defence)}`, Math.min(x1 + 4, tr.plotRight - 100), tr.pToY(on.defence) + 5, '#94a3b8', 'left');
      }
      if (S.marks) {
        tradeMarks(g, tr, w, ID, res.trades, bars, S.cBull, S.cBear);
        // Signals while a trade in the same direction was still open.
        const traded = new Set(res.trades.map((t) => t.signal));
        for (const q of res.signals) if (!traded.has(q) && w.inView(q.i)) tag(g, w.X(q.i), tr.pToY(q.dir === 1 ? bars[q.i].l : bars[q.i].h) + q.dir * 14, q.dir === 1 ? 'BUY' : 'SELL', q.dir === 1 ? S.cBull : S.cBear);
      }
    });
    if (S.table) {
      const c = bars[li].c, t = res.tac, col = (v: number) => (v > 0 ? S.cBull : v < 0 ? S.cBear : '#ffffff');
      drawTable(g, tr, ID, 'AUCTION PoC', [
        ['Now', on ? `${on.dir === 1 ? 'Buy' : 'Sell'} signal at ${fmtP(on.entry)}` : 'waits for a signal', on ? col(on.dir) : '#ffffff'],
        ...(on ? [['Defence · size', `${fmtP(on.defence)} · ${size(on, sym)}`]] as const : []),
        ['Price is', !t ? '–' : c > t.vah ? 'above value' : c < t.val ? 'below value' : 'inside value', !t ? '#ffffff' : col(c > t.vah ? 1 : c < t.val ? -1 : 0)],
        ['Value area', t ? `${fmtP(t.val)} to ${fmtP(t.vah)}` : '–'],
        ['PoC', t ? fmtP(t.poc) : '–', S.cPoc],
        ['Order flow', `${signed(res.flow, 1)}%`, col(Math.abs(res.flow) >= S.minFlow ? res.flow : 0)],
        ['Volatility', res.volatility],
      ]);
    }
    tradePanel(g, tr, app, ID, 'AUCTION PoC', res, bars, res.trades, () => S.enabled);
  };
}
