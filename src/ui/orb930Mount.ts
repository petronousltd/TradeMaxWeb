/**
 * 9:30 Opening Range (src/indicators/orb930.ts, Pack 21) on the chart and as a scanner
 * (Indicators & Strategies → "9:30 ORB on chart" / "9:30 ORB scan · settings"):
 *  - Chart: the 9:30–9:35 range (UTC by default) drawn like the video — the range box with "9:30", "high 9:35" and
 *    "low", the grey FVG box of the break, the candle that dug into it and the engulfing candle, then the position:
 *    pink risk box ($ risk / −1R) and green reward box ($ × 3 / +3R) — and a rules checklist ① range ② FVG break
 *    ③ dig ④ engulfing entry ⑤ stop / target with ✓ / … / ✗ and the reason when there is no trade. Last N sessions.
 *  - Scanner: today's setup on every asset of the chart's market (1-minute history), with the Show filter by rule depth.
 *  - Settings in the same window (and in the Report's ⚙ Inputs): timezone, times, R : R, FVG / engulfing / stop rules.
 * Closed bars only. Nothing is traded.
 *
 * Usage (main.ts): mountOrb930({ app, chart });
 */
import { liveSignals, LiveSignalState, publishRules, RECENT_BARS, signalLine } from '../notify/rules';
import { panelPos } from './panelDrag';
import type { OrderflowApp } from '../app';
import { FootprintBar, PriceGrid } from '../core/types';
import { fetchHistoryBars } from '../feeds/history';
import { createFeed } from '../feeds/registry';
import { fetchSymbols, SymbolInfo } from '../feeds/symbols';
import { hhmm, ORB930_DEFAULTS, Orb930Bar, Orb930Day, Orb930Params, runOrb930, zoneTime } from '../indicators/orb930';
import { perfStats, PerfStats } from '../indicators/perfStats';
import type { ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { checklistTop, dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { loadShow, saveShow, ShowDefs, showSelectHtml, showsRow, validShow } from './scanShowSets';
import { onSettingsChanged } from './settingsBus';

export const ORB930_KEY = 'trademax.orb930.v1';
export interface Orb930Ui {
  enabled: boolean;
  /** Sessions drawn on the chart (the latest first). */
  days: number;
  /** $ risked per trade, for the position boxes' labels (the video: $100 → $300). */
  riskCash: number;
  panel: boolean;
  max: number;
  showAll: boolean;
  p: Orb930Params;
}
export const ORB930_UI_DEFAULTS: Orb930Ui = { enabled: false, days: 3, riskCash: 100, panel: true, max: 80, showAll: false, p: { ...ORB930_DEFAULTS } };
export function loadOrb930(): Orb930Ui {
  try {
    const raw = JSON.parse(localStorage.getItem(ORB930_KEY) ?? '{}') as Partial<Orb930Ui>;
    return { ...ORB930_UI_DEFAULTS, ...raw, p: { ...ORB930_DEFAULTS, ...(raw.p ?? {}) } };
  } catch {
    return { ...ORB930_UI_DEFAULTS, p: { ...ORB930_DEFAULTS } };
  }
}

const TZ_NAME: Record<string, string> = { UTC: 'UTC', 'America/New_York': 'New York', 'Europe/London': 'London' };
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtP = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Number(v.toPrecision(6)).toString());
const toBars = (bs: readonly FootprintBar[]): Orb930Bar[] => bs.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
const side = (d: Orb930Day) => ((d.fvg?.dir ?? d.trade?.dir) === 1 ? 'LONG' : 'SHORT');
/** One line for the scanner and the chart chip. */
export function orb930Label(d: Orb930Day): string {
  if (d.status === 'trade') return `IN TRADE ${side(d)}`;
  if (d.status === 'done') return `${side(d)} ${d.trade?.how === 'target' ? 'hit TP' : d.trade?.how === 'stop' ? 'hit SL' : 'closed at the flat time'} (${(d.trade?.r ?? 0) >= 0 ? '+' : ''}${(d.trade?.r ?? 0).toFixed(2)}R)`;
  if (d.status === 'dig') return `${side(d)} · dug into the FVG — waiting for the engulfing`;
  if (d.status === 'fvg') return `${side(d)} FVG break — waiting for price to dig into it`;
  if (d.status === 'no-trade') return `no trade today${d.why ? ` (${d.why})` : ''}`;
  return 'range set — waiting for a break with an FVG';
}
/** The Show filter by rule depth. */
export const ORB930_SCAN_SHOW: ShowDefs<Orb930Day> = [
  ['fvg', '② FVG break or later', (d) => d.stage >= 2 && d.status !== 'no-trade'],
  ['dig', '③ Dug into the FVG or later', (d) => d.stage >= 3 && d.status !== 'no-trade'],
  ['entry', '④ All rules · engulfing entry today (in trade or done)', (d) => d.stage >= 4],
  ['trade', 'In trade now', (d) => d.status === 'trade'],
  ['waiting', '① Range set · waiting for the break', (d) => d.status === 'waiting'],
  ['tp', 'Hit TP today', (d) => d.trade?.how === 'target'],
  ['long', 'Long (live)', (d) => d.status !== 'no-trade' && d.stage >= 2 && side(d) === 'LONG'],
  ['short', 'Short (live)', (d) => d.status !== 'no-trade' && d.stage >= 2 && side(d) === 'SHORT'],
];

export function mountOrb930(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const orbSig: LiveSignalState = {};
  const sym = () => app.feed?.symbol ?? '';
  const S = loadOrb930();
  const save = () => {
    try {
      localStorage.setItem(ORB930_KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const tzName = () => TZ_NAME[S.p.tz] ?? S.p.tz;
  const nextRange = () => {
    const m = (S.p.start - zoneTime(Date.now(), S.p.tz).min + 1440) % 1440 || 1440;
    return `next ${hhmm(S.p.start)} ${tzName()} range in ${Math.floor(m / 60)}h ${m % 60}m`;
  };

  // ── Chart ──
  let cache: { key: string; days: Orb930Day[]; bars: Orb930Bar[]; perf: PerfStats } | undefined;
  const latest = () => {
    const closed = ((app.fp?.bars ?? []) as FootprintBar[]).slice(0, -1);
    if (closed.length < 10) return undefined;
    const last = closed[closed.length - 1];
    const key = `${JSON.stringify(S.p)}|${closed.length}|${last.start}|${last.close}`;
    if (cache?.key !== key) {
      const bars = toBars(closed);
      const days = runOrb930(bars, S.p);
      const done = days.flatMap((x) => (x.trade && x.trade.r !== undefined && x.trade.how ? [{ dir: x.trade.dir, r: x.trade.r }] : []));
      cache = { key, days, bars, perf: perfStats(done) };
      // New signal on the latest closed bars → event list → Telegram / WhatsApp (src/notify/rules.ts).
      liveSignals(orbSig, days.flatMap((d) => (d.trade && d.trade.i >= closed.length - RECENT_BARS ? [{ key: `${closed[d.trade.i]?.start}|${d.trade.dir}`, text: signalLine('9:30 ORB', sym(), d.trade.dir, d.trade.entry, d.trade.stop, d.trade.target) }] : [])), !app.replaying && app.status?.state === 'live', (text) => app.pushEvent({ ts: Date.now(), level: 'signal', text }));
    }
    return cache;
  };
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    const c = latest();
    const tf = app.cfg.timeframeMs || 60_000;
    const top = tr.priceTop ?? 0;
    const wrongTf = tf > 300_000 ? ' · use a 1-minute chart' : '';
    if (!c || !c.days.length) {
      const msg = `9:30 Opening Range · ${nextRange()}${wrongTf}`;
      g.save();
      g.font = '11px system-ui, sans-serif';
      g.fillStyle = 'rgba(14,10,9,0.85)';
      g.fillRect(8, top + 24, g.measureText(msg).width + 10, 16);
      g.fillStyle = '#a8957d';
      g.textBaseline = 'middle';
      g.fillText(msg, 13, top + 32);
      g.restore();
      return;
    }
    const X = (i: number) => tr.tsToX(c.bars[Math.min(i, c.bars.length - 1)].t);
    const Xend = (i: number) => tr.tsToX(c.bars[Math.min(i, c.bars.length - 1)].t + tf);
    const Y = (p: number) => Math.round(tr.pToY(p)) + 0.5;
    g.save();
    g.beginPath();
    g.rect(0, top, tr.plotRight, tr.priceBottom - top);
    g.clip();
    g.font = '11px system-ui, sans-serif';
    const line = (x0: number, x1: number, y: number, col: string, w = 1) => {
      g.strokeStyle = col;
      g.lineWidth = w;
      g.beginPath();
      g.moveTo(x0, y);
      g.lineTo(x1, y);
      g.stroke();
      g.lineWidth = 1;
    };
    const tag = (txt: string, x: number, y: number, col: string, base: CanvasTextBaseline = 'bottom') => {
      g.textBaseline = base;
      g.fillStyle = col;
      g.fillText(txt, x, y);
    };
    const shown = c.days.slice(-Math.max(1, S.days));
    for (const d of shown) {
      const latestDay = d === c.days[c.days.length - 1];
      const t = d.trade;
      const endI = t?.exitI ?? (d.fvg ? Math.min(c.bars.length - 1, d.fvg.i + S.p.retestBars) : d.r1 + 60);
      const rx0 = X(d.r0);
      const rx1 = latestDay && t?.exitI === undefined ? tr.plotRight : Math.max(Xend(d.r1), Xend(endI));
      // ① The range: the 9:30–9:35 candle box, its high and low carried right (the video's black lines).
      g.fillStyle = 'rgba(160,170,190,0.08)';
      g.fillRect(rx0, Y(d.hi), Xend(d.r1) - rx0, Y(d.lo) - Y(d.hi));
      line(rx0, rx1, Y(d.hi), '#c9ced6');
      line(rx0, rx1, Y(d.lo), '#c9ced6');
      g.strokeStyle = '#c9ced6';
      g.beginPath();
      g.moveTo(rx0 + 0.5, Y(d.hi));
      g.lineTo(rx0 + 0.5, Y(d.lo));
      g.stroke();
      tag(`high ${hhmm(S.p.start + S.p.rangeMin)}  ${fmtP(d.hi)}`, rx0 + 3, Y(d.hi) - 2, '#c9ced6');
      tag(`low  ${fmtP(d.lo)}`, rx0 + 3, Y(d.lo) + 2, '#c9ced6', 'top');
      tag(hhmm(S.p.start), rx0 - g.measureText(hhmm(S.p.start)).width - 3, (Y(d.hi) + Y(d.lo)) / 2, '#c9ced6', 'middle');
      // ② The FVG of the break: the grey box.
      if (d.fvg) {
        const fx0 = X(d.fvg.i1);
        const fx1 = t ? Xend(t.i) : Math.max(Xend(d.fvg.i), Xend(Math.min(c.bars.length - 1, d.fvg.i + S.p.retestBars)));
        g.fillStyle = 'rgba(189,189,189,0.42)';
        g.fillRect(fx0, Y(d.fvg.top), Math.max(6, fx1 - fx0), Y(d.fvg.bot) - Y(d.fvg.top));
        tag('FVG', fx0 + 3, Y(Math.max(d.fvg.top, d.fvg.bot)) - 2, '#bdbdbd');
      }
      // ③ The candle that dug into the gap, ④ the engulfing candle.
      const dot = (i: number, p: number, txt: string, col: string, below: boolean) => {
        const x = (X(i) + Xend(i)) / 2;
        g.fillStyle = col;
        g.beginPath();
        g.arc(x, Y(p) + (below ? 6 : -6), 3, 0, Math.PI * 2);
        g.fill();
        tag(txt, x - g.measureText(txt).width / 2, Y(p) + (below ? 11 : -11), col, below ? 'top' : 'bottom');
      };
      const dir = d.fvg?.dir ?? -1;
      if (d.dig !== undefined) dot(d.dig, dir === -1 ? c.bars[d.dig].h : c.bars[d.dig].l, 'dig', '#ffb74d', dir === 1);
      if (d.engulf !== undefined) dot(d.engulf, dir === -1 ? c.bars[d.engulf].l : c.bars[d.engulf].h, 'engulf ✓', dir === -1 ? '#ef5350' : '#26a69a', dir === -1);
      // ⑤ The position: risk box (pink) and reward box (green), as in the video.
      if (t && !dirFlipped('orb930')) {
        const px0 = X(t.i);
        const px1 = t.exitI !== undefined ? Xend(t.exitI) : Math.max(px0 + 60, tr.plotRight - 4);
        g.fillStyle = 'rgba(239,83,80,0.20)';
        g.fillRect(px0, Math.min(Y(t.entry), Y(t.stop)), px1 - px0, Math.abs(Y(t.stop) - Y(t.entry)));
        g.fillStyle = 'rgba(38,166,154,0.20)';
        g.fillRect(px0, Math.min(Y(t.entry), Y(t.target)), px1 - px0, Math.abs(Y(t.target) - Y(t.entry)));
        line(px0, px1, Y(t.entry), t.dir === 1 ? '#26a69a' : '#ef5350', 1.5);
        const rc = S.riskCash;
        g.font = 'bold 12px system-ui, sans-serif';
        tag(`$${rc.toLocaleString('en-US')}  −1R  SL ${fmtP(t.stop)}`, px0 + 4, (Y(t.entry) + Y(t.stop)) / 2, '#ff8a80', 'middle');
        tag(`$${(rc * S.p.rr).toLocaleString('en-US')}  +${S.p.rr}R  TP ${fmtP(t.target)}`, px0 + 4, (Y(t.entry) + Y(t.target)) / 2, '#69f0ae', 'middle');
        g.font = '11px system-ui, sans-serif';
        tag(`${t.dir === 1 ? 'BUY' : 'SELL'} ${fmtP(t.entry)}`, px0 + 4, Y(t.entry) + (t.dir === 1 ? 2 : -2), t.dir === 1 ? '#26a69a' : '#ef5350', t.dir === 1 ? 'top' : 'bottom');
        if (t.exitI !== undefined && t.r !== undefined) {
          const out = `${t.how === 'target' ? 'TP' : t.how === 'stop' ? 'SL' : hhmm(S.p.flat)} ${t.r >= 0 ? '+' : ''}${t.r.toFixed(2)}R`;
          tag(out, Xend(t.exitI) + 3, Y(t.how === 'target' ? t.target : t.how === 'stop' ? t.stop : c.bars[t.exitI].c), t.r >= 0 ? '#69f0ae' : '#ff8a80', 'middle');
        }
      }
    }
    g.restore();
    // The rules checklist for the latest session (top right, stacked with the other checklists).
    if (S.panel) {
      const d = c.days[c.days.length - 1];
      const t = d.trade;
      const tm = (i: number | undefined) => (i === undefined ? '' : hhmm(zoneTime(c.bars[i].t, S.p.tz).min));
      const ok = (stage: number) => (d.stage >= stage ? '✓' : d.status === 'no-trade' ? '✗' : '…');
      const lines = [
        `✓ ① Range ${hhmm(S.p.start)}–${hhmm(S.p.start + S.p.rangeMin)} · high ${fmtP(d.hi)} · low ${fmtP(d.lo)}`,
        `${ok(2)} ② Break with an FVG (not a close, not a wick)${d.fvg ? ` · ${side(d)} ${tm(d.fvg.i)} · FVG ${fmtP(Math.min(d.fvg.top, d.fvg.bot))}–${fmtP(Math.max(d.fvg.top, d.fvg.bot))}` : ''}`,
        `${ok(3)} ③ Price digs into the FVG${d.dig !== undefined ? ` · ${tm(d.dig)}` : ''}`,
        `${ok(4)} ④ That candle gets engulfed → entry${t ? ` · ${t.dir === 1 ? 'BUY' : 'SELL'} ${fmtP(t.entry)} ${tm(t.i)}` : ''}`,
        t
          ? `${d.stage >= 5 ? '✓' : '…'} ⑤ SL ${fmtP(t.stop)} (−$${S.riskCash}) · TP ${fmtP(t.target)} (+$${S.riskCash * S.p.rr}, ${S.p.rr}R)${t.exitI !== undefined ? ` → ${t.how === 'target' ? 'TP hit' : t.how === 'stop' ? 'SL hit' : `flat at ${hhmm(S.p.flat)}`} ${(t.r ?? 0) >= 0 ? '+' : ''}${(t.r ?? 0).toFixed(2)}R` : ' · in trade'}`
          : `○ ⑤ Stop beyond the dig / engulfing candle · target ${S.p.rr}R`,
      ];
      if (d.status === 'no-trade') lines.push(`✗ No trade today: ${d.why ?? 'rules not met'}`);
      const head = `9:30 OPENING RANGE · ${d.day} · ${tzName()}${wrongTf}`;
      g.save();
      g.font = 'bold 11px Inter, system-ui, sans-serif';
      const w = Math.min(520, Math.max(g.measureText(head).width, ...lines.map((s) => g.measureText(s).width)) + 18);
      const h = (lines.length + 1) * 14 + 10;
      const defX = Math.max(4, tr.plotRight - w - 8);
      publishRules('9.30 Opening Range', head, lines); // the rules checker goes with its Telegram / WhatsApp alerts
      const { x, y } = panelPos('orb930Mount:rules', defX, checklistTop(g.canvas, top, h), w, h);
      g.fillStyle = 'rgba(19,23,34,.86)';
      g.beginPath();
      g.roundRect?.(x, y, w, h, 6);
      g.fill();
      g.fillStyle = '#ffb74d';
      g.textBaseline = 'alphabetic';
      g.fillText(head, x + 8, y + 16);
      g.font = '11px Inter, system-ui, sans-serif';
      lines.forEach((s, k) => {
        g.fillStyle = s.startsWith('✓') ? '#d1d4dc' : s.startsWith('✗') ? '#ff8a80' : '#8a8f9c';
        g.fillText(s, x + 8, y + 30 + k * 14, w - 14);
      });
      g.restore();
    }
  };

  // ── Scanner + settings window ──
  type Row = { info: SymbolInfo; d?: Orb930Day; price?: number; err?: string };
  let rows: Row[] = [];
  let kind = '';
  let running: AbortController | undefined;
  let progress = '';
  const bodies = new Set<HTMLElement>();
  const kindNow = () => app.feed?.feedKind ?? (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? 'binance';
  const RANK: Record<Orb930Day['status'], number> = { trade: 0, dig: 1, fvg: 2, done: 3, waiting: 4, 'no-trade': 5 };
  let show = validShow(ORB930_SCAN_SHOW, loadShow('orb930'));
  const toTime = (min: number) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
  const settingsHtml = () => {
    const p = S.p;
    const sel = (k: string, cur: string, opts: Array<[string, string]>) => `<select data-or="${k}">${opts.map(([v, l]) => `<option value="${v}"${v === cur ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
    const num = (k: string, v: number, min: number, max: number, step: number) => `<input type="number" data-or="${k}" value="${v}" min="${min}" max="${max}" step="${step}" style="width:62px">`;
    const chk = (k: string, v: boolean, l: string) => `<label><input type="checkbox" data-or="${k}"${v ? ' checked' : ''}> ${l}</label>`;
    const time = (k: string, v: number) => `<input type="time" data-or="${k}" value="${toTime(v)}" style="width:86px">`;
    return `<details class="or-set"><summary>⚙ Settings (rules, times, display)</summary><div class="or-grid">
      <label>Timezone ${sel('tz', p.tz, [['UTC', 'UTC'], ['America/New_York', 'New York'], ['Europe/London', 'London']])}</label>
      <label>Range start ${time('start', p.start)}</label>
      <label>Range length ${num('rangeMin', p.rangeMin, 1, 120, 1)} min</label>
      <label>Last entry ${time('lastEntry', p.lastEntry)}</label>
      <label>Flat at ${time('flat', p.flat)}</label>
      <label>Reward : risk ${num('rr', p.rr, 0.5, 10, 0.5)}</label>
      <label>Stop ${sel('stopMode', p.stopMode, [['dig', 'beyond the dig / engulfing candle'], ['fvg', 'beyond the far side of the FVG']])}</label>
      <label>Stop buffer ${num('stopBuf', p.stopBuf, 0, 1, 0.01)} × range</label>
      <label>Wait for the dig + engulfing ${num('retestBars', p.retestBars, 1, 300, 1)} bars</label>
      <label>Sides ${sel('dirs', p.dirs, [['both', 'long and short'], ['long', 'long only'], ['short', 'short only']])}</label>
      ${chk('overlap', p.overlap, 'FVG may start inside the range (as in the video)')}
      ${chk('strictEngulf', p.strictEngulf, 'Strict engulfing (open beyond the body too)')}
      ${chk('closeBeyond', p.closeBeyond, 'Engulfing closes back outside the FVG')}
      ${chk('bothSides', p.bothSides, 'Other side after a cancelled break')}
      <label>Sessions on chart ${num('days', S.days, 1, 30, 1)}</label>
      <label>Risk shown $ ${num('riskCash', S.riskCash, 1, 1e6, 1)}</label>
      ${chk('panel', S.panel, 'Rules checklist')}
      <button data-or="reset">Defaults</button></div></details>`;
  };
  const cell = (r: Row) => {
    if (r.err) return `<span class="or-m">${esc(r.err)}</span>`;
    const d = r.d;
    if (!d) return '<span class="or-m">…</span>';
    const t = d.trade;
    const lv = t ? `<div>entry ${fmtP(t.entry)} · SL ${fmtP(t.stop)} · TP ${fmtP(t.target)}</div>` : d.fvg ? `<div>FVG ${fmtP(Math.min(d.fvg.top, d.fvg.bot))}–${fmtP(Math.max(d.fvg.top, d.fvg.bot))}</div>` : '';
    const cls = d.status === 'trade' || d.status === 'fvg' || d.status === 'dig' ? (side(d) === 'SHORT' ? 'or-s' : 'or-b') : 'or-m';
    return `<b class="${cls}">${esc(orb930Label(d))}</b> · range ${fmtP(d.lo)}–${fmtP(d.hi)} · rules ${Math.min(4, d.stage)}/4${lv}`;
  };
  const render = () => {
    const sorted = [...rows].sort((a, b) => RANK[a.d?.status ?? 'no-trade'] - RANK[b.d?.status ?? 'no-trade']);
    const shown = show !== 'all' ? sorted.filter((r) => r.d && showsRow(ORB930_SCAN_SHOW, show, r.d)) : S.showAll ? sorted : sorted.filter((r) => r.d && r.d.status !== 'no-trade' && r.d.status !== 'waiting');
    for (const b of bodies)
      b.innerHTML = `<div class="or-w"><div class="or-bar"><b>${esc(kind || kindNow())}</b>
        <select data-or="max">${[30, 80, 150, 400].map((n) => `<option value="${n}"${n === S.max ? ' selected' : ''}>${n === 400 ? 'All' : `Top ${n}`}</option>`).join('')}</select>
        ${running ? '<button data-or="stop">■ Stop</button>' : '<button data-or="scan" class="or-go">Scan</button>'}
        ${showSelectHtml('or', ORB930_SCAN_SHOW, show)}
        <label><input type="checkbox" data-or="all"${S.showAll ? ' checked' : ''}> All</label>
        <button data-or="chart" class="${S.enabled ? 'or-on' : ''}">${S.enabled ? '✓ On chart' : 'Show on chart'}</button></div>
        <div class="or-m">${esc(progress)} · 1-minute bars · today's ${hhmm(S.p.start)}–${hhmm(S.p.start + S.p.rangeMin)} ${esc(tzName())} range · range → FVG break → dig → engulfing → ${S.p.rr}R</div>
        ${settingsHtml()}${perfPanelSettingsHtml('orb930')}
        <table class="or-t"><tr><th>Asset</th><th>Price</th><th>9:30 Opening Range</th><th></th></tr>${
          shown.length
            ? shown.map((r) => `<tr><td><b>${esc(r.info.symbol)}</b></td><td>${fmtP(r.price)}</td><td>${cell(r)}</td><td><button data-or="view" data-sym="${esc(r.info.symbol)}">📈</button></td></tr>`).join('')
            : `<tr><td colspan="4" class="or-m">${!rows.length ? 'Press Scan.' : rows.some((r) => r.d) ? (show !== 'all' ? 'No asset matches — pick another “Show” filter.' : 'Nothing in play today.') : esc(`No session in the 1-minute history yet — ${nextRange()}.`)}</td></tr>`
        }</table></div>`;
  };
  const scan = async () => {
    running?.abort();
    const ac = new AbortController();
    running = ac;
    kind = kindNow();
    rows = [];
    progress = 'Loading…';
    render();
    try {
      rows = (await fetchSymbols(kind)).symbols.slice(0, S.max).map((info) => ({ info }));
      let next = 0;
      let done = 0;
      const grid = new PriceGrid(1);
      const worker = async () => {
        while (!ac.signal.aborted && next < rows.length) {
          const r = rows[next++];
          try {
            const feed = createFeed(kind, r.info.symbol);
            if (!feed) throw new Error('not available');
            const fp = await fetchHistoryBars(feed, 60_000, grid, 1000, ac.signal);
            const days = runOrb930(toBars(fp.slice(0, -1)), S.p);
            r.d = days[days.length - 1];
            r.price = fp[fp.length - 1]?.close;
            if (!r.d) r.err = nextRange();
          } catch (e) {
            if (ac.signal.aborted) return;
            r.err = String((e as Error)?.message ?? e).slice(0, 60);
          }
          progress = `${++done}/${rows.length}`;
          render();
          await new Promise((res) => setTimeout(res, 120));
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      progress = ac.signal.aborted ? `Stopped ${done}/${rows.length}` : `${rows.length} assets`;
    } catch (e) {
      progress = `Failed: ${String((e as Error)?.message ?? e).slice(0, 60)}`;
    }
    if (running === ac) running = undefined;
    render();
  };
  const view = (sym: string) => {
    if (!S.enabled) setEnabled(true);
    const fs = document.getElementById('feed') as HTMLSelectElement | null;
    if (fs && fs.value !== kind) {
      fs.value = kind;
      fs.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const tf = document.getElementById('tf') as HTMLSelectElement | null;
    if (tf) tf.value = '60000';
    const el = document.getElementById('symbol') as HTMLInputElement | null;
    if (!el) return;
    el.value = sym;
    el.dispatchEvent(new Event('change', { bubbles: true }));
    if (app.feed) document.getElementById('stop')?.click();
    document.getElementById('start')?.click();
  };
  const fromTime = (v: string, d: number) => {
    const m = /^(\d{1,2}):(\d{2})/.exec(v);
    return m ? Math.min(1439, Number(m[1]) * 60 + Number(m[2])) : d;
  };
  const onWin = (e: Event) => {
    const t = e.target as HTMLElement;
    const act = t.closest<HTMLElement>('[data-or]')?.dataset.or;
    if (!act) return;
    if (e.type === 'change') {
      const v = (t as HTMLInputElement).value;
      const ck = (t as HTMLInputElement).checked;
      const p = S.p as unknown as Record<string, unknown>;
      if (act === 'max') S.max = Number(v);
      else if (act === 'all') S.showAll = ck;
      else if (act === 'show') {
        show = validShow(ORB930_SCAN_SHOW, v);
        saveShow('orb930', show);
        render();
        return;
      } else if (act === 'days') S.days = Math.max(1, Math.min(30, Math.round(Number(v)) || 3));
      else if (act === 'riskCash') S.riskCash = Math.max(1, Number(v) || 100);
      else if (act === 'panel') S.panel = ck;
      else if (act === 'start' || act === 'lastEntry' || act === 'flat') p[act] = fromTime(v, p[act] as number);
      else if (act === 'tz' || act === 'stopMode' || act === 'dirs') p[act] = v;
      else if (act === 'overlap' || act === 'strictEngulf' || act === 'closeBeyond' || act === 'bothSides') p[act] = ck;
      else if (act === 'rangeMin' || act === 'rr' || act === 'stopBuf' || act === 'retestBars') {
        const n = Number(v);
        if (Number.isFinite(n) && n >= 0) p[act] = act === 'rangeMin' || act === 'retestBars' ? Math.max(1, Math.round(n)) : n;
      } else return;
      if (!['max', 'all', 'days', 'riskCash', 'panel'].includes(act)) rows = [];
      save();
      cache = undefined;
      app.dirty = true;
      render();
      return;
    }
    if (act === 'scan') void scan();
    else if (act === 'stop') {
      running?.abort();
      running = undefined;
      render();
    } else if (act === 'view') view(t.closest<HTMLElement>('[data-sym]')!.dataset.sym!);
    else if (act === 'chart') {
      setEnabled(!S.enabled);
      render();
    } else if (act === 'reset') {
      S.p = { ...ORB930_DEFAULTS };
      Object.assign(S, { days: ORB930_UI_DEFAULTS.days, riskCash: ORB930_UI_DEFAULTS.riskCash, panel: true });
      rows = [];
      cache = undefined;
      save();
      app.dirty = true;
      render();
    }
  };
  // The Report tab's ⚙ Inputs rewrote the settings: reload them, drop stale results, redraw.
  onSettingsChanged(ORB930_KEY, () => {
    Object.assign(S, loadOrb930());
    cache = undefined;
    rows = [];
    app.dirty = true;
    render();
  });
  if (!document.getElementById('or-style')) {
    const st = document.createElement('style');
    st.id = 'or-style';
    st.textContent = `.or-w{display:flex;flex-direction:column;gap:6px;font-size:12px}.or-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.or-go{background:var(--accent2,#d32f2f);color:#fff;border:0;border-radius:4px;padding:3px 10px;font-weight:600;cursor:pointer}
.or-m{color:var(--muted,#a8957d);font-size:11px}.or-b{color:#26a69a}.or-s{color:#ef5350}.or-t{width:100%;border-collapse:collapse}
.or-t th{text-align:left;color:var(--muted,#a8957d);font-weight:500;border-bottom:1px solid var(--border,#3a2a20);padding:3px 6px}
.or-t td{border-bottom:1px solid #2c1d14;padding:4px 6px;vertical-align:top}.or-on{outline:1px solid var(--accent,#f2b705)}
.or-set summary{cursor:pointer;color:var(--accent,#f2b705)}.or-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:4px 12px;margin-top:6px}
.or-grid label{display:flex;gap:6px;align-items:center;font-size:11px}`;
    document.head.append(st);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'orb930-scan',
        title: '⏰ 9:30 Opening Range · scanner & settings',
        build: (body: HTMLElement) => {
          bodies.add(body);
          render();
          body.addEventListener('click', onWin);
          body.addEventListener('change', onWin);
          return () => {
            bodies.delete(body);
            body.removeEventListener('click', onWin);
            body.removeEventListener('change', onWin);
          };
        },
      },
    }),
  );

  // Ribbon: Indicators & Strategies → 9:30 ORB.
  let onBtn: HTMLButtonElement | null = null;
  const setEnabled = (on: boolean) => {
    S.enabled = on;
    onBtn?.classList.toggle('or-on', on);
    if (onBtn) onBtn.title = `9:30 Opening Range on chart: ${on ? 'ON' : 'off'} — ${hhmm(S.p.start)}–${hhmm(S.p.start + S.p.rangeMin)} ${tzName()} range, FVG break, dig, engulfing, ${S.p.rr}R (1-minute chart)`;
    save();
    app.dirty = true;
  };
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="orb930ChartBtn"><span>⏰</span>9:30 ORB on chart</button><button class="rbig" id="orb930ScanBtn" title="9:30 Opening Range on every asset of the market (1-minute) and its settings"><span>🔎</span>9:30 ORB scan · settings</button></div>' +
      '<div class="rcap">9.30 Opening Range</div>'; // no ':' — ribbon dropdown titles are split on it
    pane.append(group);
    onBtn = group.querySelector<HTMLButtonElement>('#orb930ChartBtn');
    // Right-click = this strategy's settings window (the settings are saved and shared with the chart and its scanners).
    onBtn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'orb930-scan' } }));
    });
    onBtn?.addEventListener('click', () => setEnabled(!S.enabled));
    group.querySelector('#orb930ScanBtn')?.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'orb930-scan' } })));
  }
  setEnabled(S.enabled);
  registerPerfPanel('orb930', { label: '9:30 Opening Range', defPos: 'Bottom Right', redraw: () => (app.dirty = true) });
  const prevP = chart.overlay;
  chart.overlay = (g, tr) => {
    prevP?.(g, tr);
    const c = S.enabled && !tr.priceBased ? latest() : undefined;
    if (!c) return;
    drawPerfPanel(g, tr, 'orb930', '9:30 OPENING RANGE', c.perf, { dir: { bars: app.fp?.bars, t: c.bars, trades: () => c.days.map((x) => x.trade && dirTrade(x.trade.dir, x.trade.i, x.trade.entry, x.trade.stop, x.trade.target, x.trade.exitI, x.trade.how === 'time')) }, visible: () => S.enabled, extra: [['SESSIONS', String(c.days.length)], ['TIMEZONE', tzName()]] });
  };
  registerChartLayer('orb930', { label: '9:30 Opening Range', isOn: () => S.enabled, off: () => setEnabled(false) });
}
