/**
 * ATS Sniper on the chart — Indicators & Strategies → Flow & Reversal → ATS Sniper. Draws src/indicators/atsSniper.ts
 * (the user's Pine script "ATS Order Flow Sniper"): session VWAP and deviation lines, big-print bubbles, AGG / ABS
 * trades with their risk and reward boxes, a dashboard and the shared performance panel (With / Opposite / Mirror).
 *
 * Big prints need the volume inside each bar: 1-minute candles of the volume source (Auto = the chart's own market;
 * gold = Binance's XAUUSDT perpetual, as in the script; silver, BTC and ETH too where the feed has no volume). A bar is only judged once its 1-minute candles are in, so a
 * signal never changes afterwards. Without such candles (or on a 1-minute chart of its own market) the bar itself counts.
 * Alerts go to the Signals & Trades log. Closed bars only; nothing is traded.
 *
 * Usage (main.ts): mountAtsSniper({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { ATS_DEFAULTS, ATS_FILTERS, ATS_MAX_TF, ATS_SESSIONS, ATS_ZONES, type AtsBar, atsBursts, type AtsParams, type AtsResult, type AtsTrade, runAtsSniper } from '../indicators/atsSniper';
import { parseHvnWindow } from '../indicators/ofSniperHvn';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { panelPos } from './panelDrag';
import { checklistTop, dirFlipped, dirOf, dirTrade, drawPerfPanel, perfOf, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { flatVolume, insideCandles, marketKey, parseMarketRef } from './sourceCandles';

const KEY = 'trademax.atsSniper.v1';
const ID = 'ats-sniper';
const MIN = 60_000;
/** Most 1-minute candles loaded: about two weeks of a 24-hour market. */
const MAX_MINUTES = 20_000;
type BoolKey = 'dash' | 'bands' | 'bubbles' | 'aSignal' | 'aFill' | 'aTp1' | 'aClose' | 'aNoFill';
export interface AtsUi extends Record<BoolKey, boolean> {
  enabled: boolean;
  p: AtsParams;
  src: 'auto' | 'chart' | 'custom';
  /** "feed:SYMBOL", e.g. binance:XAUUSDT. */
  custom: string;
  json: boolean;
  maxTrades: number;
}
const BOOLS: BoolKey[] = ['dash', 'bands', 'bubbles', 'aSignal', 'aFill', 'aTp1', 'aClose', 'aNoFill'];
const defaults = (): AtsUi => ({
  enabled: false, p: { ...ATS_DEFAULTS }, src: 'auto', custom: 'binance:XAUUSDT', json: false, maxTrades: 5,
  dash: true, bands: false, bubbles: true, aSignal: true, aFill: true, aTp1: true, aClose: true, aNoFill: true,
});
type NumKey = { [K in keyof AtsParams]: AtsParams[K] extends number ? K : never }[keyof AtsParams];
type FlagKey = 'absStretch' | 'beOnTp1' | 'newsOn';
type Field = [key: NumKey, label: string, min: number, max: number, step: number];
const GROUPS: Array<[title: string, fields: Field[], flags: Array<[FlagKey, string]>]> = [
  ['Battle (AGG / ABS)', [['battleBars', 'Bars to watch after a print', 2, 200, 1], ['pushAtr', 'AGG: push needed (ATR)', 0, 20, 0.1], ['holdAtr', 'AGG: max give-back past the level (ATR)', 0, 20, 0.05], ['absAtr', 'ABS: max advance (ATR)', 0, 20, 0.05], ['slopeLen', 'VWAP trend lookback (bars)', 1, 500, 1], ['overZ', 'No signal beyond this many VWAP deviations', 0, 20, 0.25]], [['absStretch', 'ABS only at stretched VWAP levels']]],
  ['Trade plan', [['boxAtr', 'AGG entry box depth (ATR)', 0, 10, 0.05], ['pendBars', 'Bars a pending entry stays valid', 1, 500, 1], ['minStopAtr', 'Min stop distance (ATR)', 0.1, 20, 0.1], ['spread', 'Spread cushion (price units, 0 = 2 ticks)', 0, 1e6, 0.0001], ['minTpAtr', 'Min distance to a target (ATR)', 0, 20, 0.05], ['tp1Pct', 'Closed at TP1 (%)', 0, 100, 5], ['newsMult', 'Abnormal candle: range above (× ATR)', 0.5, 50, 0.5], ['newsCool', 'Bars to stay out after one', 1, 500, 1]], [['beOnTp1', 'Stop to break-even after TP1'], ['newsOn', 'Skip signals after abnormal candles']]],
];
const PRINT_LEN: Field = ['printLen', 'Threshold lookback (bars)', 20, 1000, 1];
const FIELD = new Map([PRINT_LEN, ...GROUPS.flatMap((g) => g[1])].map((f) => [f[0], f]));
const clampField = (k: NumKey, v: number) => {
  const [, , lo, hi, step] = FIELD.get(k)!;
  const x = Math.max(lo, Math.min(hi, v));
  return step === 1 ? Math.round(x) : x;
};
/** Saved settings; anything damaged falls back to the script's default. */
export function loadAtsUi(raw: string | null): AtsUi {
  const S = defaults();
  let v: Partial<AtsUi> | null = null;
  try {
    v = JSON.parse(raw ?? '{}') as Partial<AtsUi> | null;
  } catch {
    /* corrupt storage */
  }
  if (!v || typeof v !== 'object') return S;
  for (const k of [...BOOLS, 'enabled', 'json'] as const) if (typeof v[k] === 'boolean') S[k] = v[k];
  if (v.src === 'chart' || v.src === 'custom') S.src = v.src;
  if (typeof v.custom === 'string' && parseMarketRef(v.custom)) S.custom = v.custom;
  if (Number.isFinite(v.maxTrades)) S.maxTrades = Math.max(1, Math.min(100, Math.round(v.maxTrades!)));
  const q = v.p;
  if (!q || typeof q !== 'object') return S;
  for (const k of FIELD.keys()) if (Number.isFinite(q[k])) S.p[k] = clampField(k, q[k]);
  for (const [, , flags] of GROUPS) for (const [k] of flags) if (typeof q[k] === 'boolean') S.p[k] = q[k];
  if (Object.hasOwn(ATS_FILTERS, q.filter)) S.p.filter = q.filter;
  if (ATS_SESSIONS.includes(q.session)) S.p.session = q.session;
  if (ATS_ZONES.includes(q.customTz)) S.p.customTz = q.customTz;
  if (typeof q.customSess === 'string' && parseHvnWindow(q.customSess)) S.p.customSess = q.customSess;
  return S;
}

export type AtsEventKind = 'signal' | 'entry_filled' | 'tp1' | 'closed' | 'no_fill';
/** What happened to the trades on bars `from`…`to`, oldest first. */
export function atsEvents(r: Pick<AtsResult, 'trades'>, from: number, to: number): Array<{ kind: AtsEventKind; i: number; t: AtsTrade }> {
  const out: Array<{ kind: AtsEventKind; i: number; t: AtsTrade }> = [];
  for (const t of r.trades.slice(-(to - from + 3))) {
    const add = (kind: AtsEventKind, i: number | undefined) => i !== undefined && i >= from && i <= to && out.push({ kind, i, t });
    add('signal', t.i);
    if (t.type === 'AGG') add('entry_filled', t.fillI);
    add('tp1', t.tp1I);
    add(t.how === 'No fill' ? 'no_fill' : 'closed', t.exitI);
  }
  return out.sort((a, b) => a.i - b.i);
}
const signed = (r: number) => `${r >= 0 ? '+' : ''}${r.toFixed(2)}R`;
export function atsAlertText(kind: AtsEventKind, t: AtsTrade, sym: string, f: (v: number) => string): string {
  const side = t.dir === 1 ? 'LONG' : 'SHORT';
  const head = `ATS Sniper · ${side} ${t.type} ${sym}`;
  const plan = `SL ${f(t.stop)} · TP1 ${f(t.tp1)} · TP2 ${f(t.tp2)}`;
  if (kind === 'signal') return `${head} · ${t.type === 'AGG' ? 'limit' : 'entry'} ${f(t.entry)} · ${plan} · ${t.rr2.toFixed(1)}R`;
  if (kind === 'entry_filled') return `${head} · filled @ ${f(t.entry)} · ${plan}`;
  if (kind === 'tp1') return `${head} · TP1 hit`;
  return `${head} · ${kind === 'no_fill' ? 'not filled' : `closed: ${t.how} ${signed(t.r!)}`}`;
}

export function mountAtsSniper(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(KEY);
  } catch {
    /* storage unavailable */
  }
  let S = loadAtsUi(stored);
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const tfMs = () => app.cfg.timeframeMs || MIN;
  let fmtP = (v: number) => (Math.abs(v) >= 1000 ? v.toFixed(2) : String(Number(v.toPrecision(6))));
  const toBar = (b: FootprintBar): AtsBar => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume });

  let note = '';
  // The volume inside each bar: 1-minute candles of the volume source.
  const inside = insideCandles(app, MAX_MINUTES, (t) => (note = t));

  // ── Engine run: once per judged bar, new candles or settings change ──
  interface Cache {
    key: string;
    market: string;
    bars: AtsBar[];
    res: AtsResult;
    source: string;
    /** First bar whose inside volume is known. */
    since?: number;
  }
  let cache: Cache | undefined;
  let alertedT = 0;
  const state = (): Cache | undefined => {
    const tf = tfMs();
    const market = marketKey(app);
    if (tf > ATS_MAX_TF) note = 'Signals off: use a chart of 5m or lower';
    // Above 5 minutes only the VWAP is drawn: no candles are loaded for it.
    const m = tf > ATS_MAX_TF ? undefined : inside(S.src, S.custom, MIN, true, true);
    if (m) note = m.note;
    else if (tf <= ATS_MAX_TF) return cache?.market === market ? cache : undefined;
    const raw = m?.bars ?? ((app.fp?.bars ?? []) as FootprintBar[]).slice(0, -1);
    if (!raw.length) return undefined;
    const last = raw[raw.length - 1];
    const key = `${JSON.stringify(S.p)}|${m?.key ?? `${market}|${raw.length}|${raw[0].start}|${last.start}|${last.close}`}`;
    if (cache?.key !== key) {
      const bars = raw.map(toBar);
      const bursts = m ? atsBursts(bars, tf, m.sub.map(toBar), m.from, m.to, !!m.other) : [];
      const prev = cache;
      const since = bursts.findIndex((u) => u);
      cache = { key, market, bars, res: runAtsSniper(bars, bursts, S.p, tf), source: !m || m.whole ? 'whole bars' : `${m.other?.symbol ?? app.feed?.symbol} @ 1m`, since: since < 0 ? undefined : bars[since].t };
      if (prev?.market === market) fireAlerts(prev.bars[prev.bars.length - 1].t);
    }
    return cache;
  };
  const ALERT: Record<AtsEventKind, BoolKey> = { signal: 'aSignal', entry_filled: 'aFill', tp1: 'aTp1', closed: 'aClose', no_fill: 'aNoFill' };
  const fireAlerts = (prevT: number) => {
    const { bars, res } = cache!;
    const li = bars.length - 1;
    const after = Math.max(prevT, alertedT);
    if (bars[li].t <= after) return;
    alertedT = bars[li].t;
    if (app.replaying || app.status.state !== 'live') return;
    const sym = app.feed?.symbol ?? '';
    // At most the last three bars: after a gap, older events are history.
    for (const { kind, i, t } of atsEvents(res, li - 2, li)) {
      if (bars[i].t <= after || !S[ALERT[kind]]) continue;
      // The flipped plan goes with the alert of the bar the trade starts on.
      const flip = (kind === 'signal' && t.type === 'ABS') || kind === 'entry_filled' ? dirSuffix(dirOf(ID), { dir: t.dir, entry: t.entry, stop: t.stop, target: t.tp1 }) : '';
      const json = S.json ? ` · ${JSON.stringify({ event: kind, symbol: sym, tf: Math.round(tfMs() / 1000), side: t.dir === 1 ? 'LONG' : 'SHORT', type: t.type, entry: t.entry, sl: t.stop, tp1: t.tp1, tp2: t.tp2, r: t.r })}` : '';
      app.pushEvent({ ts: Date.now(), level: kind === 'signal' ? 'signal' : 'info', text: atsAlertText(kind, t, sym, fmtP) + flip + json });
    }
  };

  // ── Chart layer ──
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const cs = state();
    if (cs) {
      draw(g, tr, cs);
      drawPerfPanel(g, tr, ID, 'ATS SNIPER', perfOf(cs.res, () => cs.res.trades.filter((t) => t.r !== undefined).map((t) => ({ dir: t.dir, r: t.r! }))), {
        dir: { bars: app.fp?.bars, t: cs.bars, trades: () => cs.res.trades.map((t) => dirTrade(t.dir, t.fillI, t.entry, t.stop, t.tp1, t.exitI, t.how === 'Session end')) },
        visible: () => S.enabled,
      });
    }
    if (S.dash) dashboard(g, tr, cs);
  };
  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, { bars, res }: Cache) => {
    const top = tr.priceTop ?? 0;
    const xR = tr.plotRight;
    const bw = tr.barW ?? 8;
    const X = (i: number) => tr.tsToX(bars[i].t) + bw / 2;
    const Y = (p: number) => Math.round(tr.pToY(p)) + 0.5;
    const i0 = Math.max(0, Math.floor(tr.first) - 1), i1 = Math.min(bars.length - 1, Math.ceil(tr.last) + 1);
    g.save();
    g.beginPath();
    g.rect(0, top, xR, tr.priceBottom - top);
    g.clip();
    const curve = (k: number, col: string, w: number) => {
      g.strokeStyle = col;
      g.lineWidth = w;
      g.beginPath();
      let on = false;
      for (let i = i0; i <= i1; i++) {
        const v = res.vwap[i] + (k ? k * res.dev[i] : 0);
        // Each session starts a new line.
        if (!Number.isFinite(v) || !res.inSess[i - 1]) on = false;
        if (!Number.isFinite(v)) continue;
        if (on) g.lineTo(X(i), tr.pToY(v));
        else g.moveTo(X(i), tr.pToY(v));
        on = true;
      }
      g.stroke();
    };
    if (S.bands) for (const k of [-2, -1, 1, 2]) curve(k, `rgba(158,158,158,${Math.abs(k) === 1 ? 0.6 : 0.4})`, 1);
    curve(0, '#ffffff', 2);
    if (S.bubbles)
      for (const q of res.prints) {
        if (q.i < i0 || q.i > i1) continue;
        g.fillStyle = q.dir === 1 ? 'rgba(76,175,80,0.55)' : 'rgba(242,54,69,0.55)';
        g.beginPath();
        g.arc(X(q.i), tr.pToY(q.level), q.ratio > 3 ? 13 : q.ratio > 2.2 ? 10 : q.ratio > 1.6 ? 7 : 5, 0, Math.PI * 2);
        g.fill();
      }
    const tag = (txt: string, x: number, y: number, bg: string, center = false) => {
      g.font = '600 10px system-ui, sans-serif';
      const w = g.measureText(txt).width + 8;
      const x0 = Math.max(2, Math.min(xR - w - 2, center ? x - w / 2 : x));
      g.fillStyle = bg;
      g.fillRect(x0, y - 7, w, 14);
      g.fillStyle = '#ffffff';
      g.textAlign = 'left';
      g.textBaseline = 'middle';
      g.fillText(txt, x0 + 4, y + 0.5);
    };
    // Opposite / Mirror draw their own boxes (perfPanel) in place of these.
    if (!dirFlipped(ID))
      for (const t of res.trades.slice(-S.maxTrades)) {
        const x0 = X(t.i);
        const x1 = t.exitI === undefined ? Math.min(xR, X(bars.length - 1) + 6 * bw) : X(t.exitI);
        if (x1 < 0 || x0 > xR) continue;
        const box = (a: number, b: number, rgb: string, to: number, fill = 0.13) => {
          const y = Math.min(Y(a), Y(b)), h = Math.abs(Y(a) - Y(b));
          g.fillStyle = `rgba(${rgb},${fill})`;
          g.fillRect(x0, y, to - x0, h);
          g.strokeStyle = `rgba(${rgb},0.6)`;
          g.lineWidth = 1;
          g.strokeRect(x0, y, to - x0, h);
        };
        if (t.how !== 'No fill') {
          box(t.entry, t.stop, '242,54,69', x1);
          box(t.entry, t.tp2, '76,175,80', x1);
          g.strokeStyle = '#66bb6a';
          g.setLineDash([5, 4]);
          g.beginPath();
          g.moveTo(x0, Y(t.tp1));
          g.lineTo(x1, Y(t.tp1));
          g.stroke();
          g.setLineDash([]);
        }
        if (t.type === 'AGG') box(t.entry, t.level, '41,98,255', t.fillI === undefined ? x1 : Math.max(x0 + bw, X(t.fillI)), 0.3);
        const long = t.dir === 1;
        tag(`${long ? 'LONG' : 'SHORT'} · ${t.type} · ${t.rr2.toFixed(1)}R`, x0, long ? Y(bars[t.i].l) + 14 : Y(bars[t.i].h) - 14, long ? '#2e7d32' : '#c62828', true);
        if (t.tp1I !== undefined && t.how !== 'TP2') tag('TP1', X(t.tp1I) + 4, Y(t.tp1), '#2e7d32');
        if (t.how === 'No fill') tag('No fill', x1 + 4, Y(t.entry), '#616161');
        else if (t.how) tag(`${t.how} ${signed(t.r!)}`, x1 + 4, Y(t.exit!), t.r! > 0 ? '#2e7d32' : t.r! < 0 ? '#c62828' : '#616161');
      }
    g.restore();
  };
  const dashboard = (g: CanvasRenderingContext2D, tr: ChartTransform, cs: Cache | undefined) => {
    const W = '#e6e6e6', DIM = '#b8bcc8', UP = '#66bb6a', DN = '#ef5350';
    const rows: Array<[string, string, string]> = [['ATS Sniper', S.p.filter, '#ff9800']];
    if (cs) {
      const { res, bars } = cs;
      const li = bars.length - 1;
      const vw = res.vwap[li], c = bars[li].c;
      const o = res.open;
      const done = res.trades.filter((t) => t.r !== undefined);
      const sum = (ts: AtsTrade[]) => `${ts.length} trades, ${ts.filter((t) => t.r! > 0).length} wins, ${ts.reduce((a, t) => a + t.r!, 0).toFixed(1)}R`;
      const lastT = [...res.trades].reverse().find((t) => t.how);
      rows.push(['Session', `${S.p.session} (${res.inSess[li] ? 'open' : 'closed'})`, W]);
      rows.push(['VWAP bias', Number.isFinite(vw) ? (c > vw ? 'Bullish (above)' : 'Bearish (below)') : 'n/a', Number.isFinite(vw) ? (c > vw ? UP : DN) : DIM]);
      rows.push(['Trade', o ? `${o.dir === 1 ? 'LONG' : 'SHORT'} ${o.type} ${o.fillI === undefined ? 'pending' : 'live'}` : 'none', o ? (o.dir === 1 ? UP : DN) : DIM]);
      if (o) {
        const be = o.tp1I !== undefined && S.p.beOnTp1;
        rows.push(['Entry / stop', `${fmtP(o.entry)} / ${fmtP(be ? o.entry : o.stop)}`, W], ['TP1 / TP2', `${fmtP(o.tp1)} / ${fmtP(o.tp2)}`, W]);
        if (o.fillI !== undefined) rows.push(['Open P/L', signed(((c - o.entry) * o.dir) / o.risk), W]);
      }
      rows.push(['Last', lastT ? (lastT.r === undefined ? 'No fill' : `${lastT.how} ${signed(lastT.r)}`) : '-', W]);
      rows.push(['This session', sum(done.filter((t) => t.exitI! >= res.sessFrom)), W]);
      rows.push([cs.since ? `Since ${new Date(cs.since).toLocaleDateString()}` : 'All', sum(done), W]);
      rows.push(['Volume', cs.source, DIM]);
      if (flatVolume(app.fp?.bars ?? [])) rows.push(['VWAP', 'no volume in this feed: all bars weigh the same', '#ffb74d']);
    }
    if (note) rows.push(['Note', note, '#ffb74d']);
    g.save();
    g.font = '600 11px system-ui, sans-serif';
    const c0 = Math.max(...rows.map((r) => g.measureText(r[0]).width)) + 14;
    const w = c0 + Math.max(...rows.map((r) => g.measureText(r[1]).width)) + 14;
    const h = rows.length * 17 + 4;
    const { x, y } = panelPos(`${ID}:dash`, tr.plotRight - w - 8, checklistTop(g.canvas, tr.priceTop ?? 0, h), w, h);
    g.fillStyle = 'rgba(0,0,0,0.85)';
    g.fillRect(x, y, w, h);
    g.strokeStyle = 'rgba(138,143,156,0.35)';
    g.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    g.textAlign = 'left';
    g.textBaseline = 'middle';
    rows.forEach(([a, v, c], k) => {
      g.fillStyle = k ? DIM : '#ffffff';
      g.fillText(a, x + 7, y + 11 + k * 17);
      g.fillStyle = c;
      g.fillText(v, x + 7 + c0, y + 11 + k * 17);
    });
    g.restore();
  };

  // ── Settings window ──
  const bodies = new Set<HTMLElement>();
  let onBtn: HTMLButtonElement | null = null;
  const chk = (k: string, label: string, on: boolean) => `<label><input type="checkbox" data-ats="${k}"${on ? ' checked' : ''}> ${label}</label>`;
  const sel = (k: string, label: string, cur: string, opts: ReadonlyArray<readonly [string, string]>) => `<label>${label} <select data-ats="${k}">${opts.map(([v, t]) => `<option value="${v}"${v === cur ? ' selected' : ''}>${t}</option>`).join('')}</select></label>`;
  const same = (xs: readonly string[]) => xs.map((x) => [x, x] as const);
  const num = ([k, l, lo, hi, st]: Field) => `<label>${l} <input type="number" data-ats="p.${k}" min="${lo}" max="${hi}" step="${k === 'spread' ? 'any' : st}" value="${S.p[k]}"></label>`;
  const set = (title: string, html: string) => `<fieldset class="ats-set"><legend>${title}</legend>${html}</fieldset>`;
  const render = () => {
    const html =
      `<div class="ats-win"><div><button data-ats-act="toggle" class="${S.enabled ? 'ats-on' : ''}">${S.enabled ? '● ATS Sniper on chart' : '○ ATS Sniper off'}</button> <button data-ats-act="reset">Reset to defaults</button></div>` +
      '<div class="ats-note">Bubbles = unusually large one-sided volume inside a bar. AGG: price pushes on from that level and holds it, limit entry on the way back. ABS: price cannot advance and closes back through it, entry the other way. Targets are the next two VWAP deviation lines. Charts of 5 minutes or less. The volume inside each bar comes from 1-minute candles, so a signal shows a few seconds after its bar closes. Results have no spread or commission in them; nothing is traded, not advice.</div>' +
      set('General', sel('p.filter', 'Filter mode', S.p.filter, same(Object.keys(ATS_FILTERS))) + sel('p.session', 'Session', S.p.session, same(ATS_SESSIONS)) + (S.p.session === 'Custom' ? `<label>Hours <input type="text" data-ats="p.customSess" value="${S.p.customSess}" maxlength="9" placeholder="HHMM-HHMM"></label>${sel('p.customTz', 'Time zone', S.p.customTz, same(ATS_ZONES))}` : '')) +
      set('Big prints', sel('src', 'Volume source', S.src, [['auto', 'Auto (gold: Binance XAUUSDT)'], ['chart', 'Chart'], ['custom', 'Custom']]) + (S.src === 'custom' ? `<label>Feed and symbol <input type="text" data-ats="custom" class="ats-wide" value="${S.custom}" maxlength="65" placeholder="binance:XAUUSDT"></label>` : '') + num(PRINT_LEN)) +
      GROUPS.map(([title, fields, flags]) => set(title, fields.map(num).join('') + flags.map(([k, l]) => chk(`p.${k}`, l, S.p[k])).join(''))).join('') +
      set('Show', chk('dash', 'Dashboard', S.dash) + chk('bubbles', 'Big-print bubbles', S.bubbles) + chk('bands', 'VWAP deviation lines', S.bands) + `<label>Newest trades drawn <input type="number" data-ats="maxTrades" min="1" max="100" step="1" value="${S.maxTrades}"></label>`) +
      set('Alerts', chk('aSignal', 'New signal', S.aSignal) + chk('aFill', 'Entry filled', S.aFill) + chk('aTp1', 'TP1 hit', S.aTp1) + chk('aClose', 'Trade closed', S.aClose) + chk('aNoFill', 'No fill', S.aNoFill) + chk('json', 'Add JSON', S.json)) +
      `${perfPanelSettingsHtml(ID)}</div>`;
    for (const b of bodies) b.innerHTML = html;
  };
  const changed = () => {
    save();
    app.dirty = true;
    if (onBtn) {
      onBtn.classList.toggle('ats-on', S.enabled);
      onBtn.setAttribute('aria-pressed', String(S.enabled));
    }
    render();
  };
  const setEnabled = (on: boolean) => {
    S.enabled = on;
    changed();
  };
  const onClick = (e: Event) => {
    const act = (e.target as HTMLElement).closest<HTMLElement>('[data-ats-act]')?.dataset.atsAct;
    if (act === 'toggle') setEnabled(!S.enabled);
    else if (act === 'reset') {
      S = { ...defaults(), enabled: S.enabled };
      changed();
    }
  };
  const onChange = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const k = el.dataset.ats;
    if (!k) return;
    // The loader checks every value, so a wrong one is refused and the field goes back to the last good one.
    const v = el.type === 'checkbox' ? el.checked : el.type === 'number' ? (el.value.trim() ? Number(el.value) : undefined) : el.value.trim();
    const next = JSON.parse(JSON.stringify(S)) as Record<string, unknown> & { p: Record<string, unknown> };
    const [to, name] = k.startsWith('p.') ? [next.p, k.slice(2)] : [next, k];
    const old = to[name];
    to[name] = v;
    const typed = name === 'customSess' ? !!parseHvnWindow(String(v)) : name === 'custom' ? !!parseMarketRef(String(v)) : typeof v === typeof old;
    if (!typed) to[name] = old;
    S = loadAtsUi(JSON.stringify(next));
    changed();
  };
  if (!document.getElementById('ats-style')) {
    const st = document.createElement('style');
    st.id = 'ats-style';
    st.textContent = `.ats-win{display:flex;flex-direction:column;gap:8px;font-size:12px;min-width:320px}.ats-win button{cursor:pointer;padding:4px 10px}
.ats-on{outline:1px solid #66bb6a;color:#66bb6a}.ats-note{color:var(--muted,#a8957d);font-size:11px;line-height:1.4}
.ats-set{display:flex;flex-wrap:wrap;gap:6px 14px;align-items:center;border:1px solid rgba(138,143,156,.3);border-radius:6px;margin:0;padding:6px 10px}
.ats-set label{display:flex;gap:6px;align-items:center}.ats-set input[type=number]{width:64px}.ats-set input[type=text]{width:84px}.ats-set input.ats-wide{width:150px}`;
    document.head.append(st);
  }
  registerPerfPanel(ID, { label: 'ATS Sniper', defPos: 'Bottom Right', redraw: () => (app.dirty = true) });
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: ID,
        title: '🏹 ATS Sniper settings',
        build: (body: HTMLElement) => {
          bodies.add(body);
          render();
          body.addEventListener('click', onClick);
          body.addEventListener('change', onChange);
          return () => {
            bodies.delete(body);
            body.removeEventListener('click', onClick);
            body.removeEventListener('change', onChange);
          };
        },
      },
    }),
  );

  // ── Ribbon: Indicators & Strategies → ATS Sniper ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: ID } }));
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="atsSniperBtn" title="ATS Sniper: big prints, who won the battle after them (AGG / ABS), entries with stop and VWAP targets. Right-click: settings."><span>🏹</span>ATS Sniper</button>' +
      '<button class="rbig" id="atsSniperSettingsBtn" title="ATS Sniper: filter, session, volume source, trade plan and alerts"><span>⚙️</span>ATS settings</button></div>' +
      '<div class="rcap">ATS Sniper</div>';
    pane.append(group);
    onBtn = group.querySelector<HTMLButtonElement>('#atsSniperBtn');
    onBtn?.addEventListener('click', () => setEnabled(!S.enabled));
    onBtn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    group.querySelector('#atsSniperSettingsBtn')?.addEventListener('click', open);
  }
  changed();
  registerChartLayer(ID, { label: 'ATS Sniper', isOn: () => S.enabled, off: () => setEnabled(false) });
}
