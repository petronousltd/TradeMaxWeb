/**
 * The TradMax tab: TradeMax's own strategies (src/indicators/tradmaxStrategies.ts), one or more per trading style.
 *  - Ribbon (TradMax): pick the strategy, put it on the chart, open the TradMax lab or its scanner.
 *  - Chart: the strategy's lines, its trades (entry / stop / target boxes) and setups, the rules checker (top right:
 *    ✓ met · … waiting for · ✗ why not) and the performance panel.
 *  - Lab (full window): every strategy by style with its idea, rules and results on real history; its settings (also in
 *    the Report's ⚙ Inputs); its performance on the chart's history; and a scanner over the feed's markets with the
 *    Show filter by step. News trading also lists the next high-impact releases from the calendar.
 * Settings: localStorage `trademax.tm.<id>.v1` (per strategy) and `trademax.tradmax.ui.v1` (the tab). Nothing trades.
 *
 * Usage (main.ts): mountTradmax({ app, chart });
 */
import { publishRules } from '../notify/rules';
import type { OrderflowApp } from '../app';
import { fetchCalendar, filterEvents } from '../analysis/calendar';
import { FootprintBar, PriceGrid } from '../core/types';
import { fetchHistoryBars } from '../feeds/history';
import { createFeed } from '../feeds/registry';
import { fetchSymbols, SymbolInfo } from '../feeds/symbols';
import { perfStats, PerfStats } from '../indicators/perfStats';
import { runTm, tmChecklist, type TmBar, type TmResult, type TmStrategy } from '../indicators/tradmaxCore';
import { TM_RESEARCH } from '../indicators/tradmaxResearch';
import { TM_STRATEGIES, tmById } from '../indicators/tradmaxStrategies';
import { loadTmParams, tfName, tmKey } from '../report/strategiesTradmax';
import type { ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { checklistTop, dirFlipped, dirTrade, drawPerfPanel, registerPerfPanel } from './perfPanel';
import { panelPos } from './panelDrag';
import { loadShow, saveShow, ShowDefs, showSelectHtml, showsRow, validShow } from './scanShowSets';
import { onSettingsChanged, settingsChanged } from './settingsBus';

type AnyS = TmStrategy<Record<string, unknown>>;
const UI_KEY = 'trademax.tradmax.ui.v1';
interface Ui {
  active: string;
  on: boolean;
  panel: boolean;
  setups: number;
  max: number;
  showAll: boolean;
}
const UI_DEF: Ui = {
  active: TM_STRATEGIES[0].id,
  on: false,
  panel: true,
  setups: 8,
  max: 80,
  showAll: false,
};
function loadUi(): Ui {
  try {
    const u = {
      ...UI_DEF,
      ...(JSON.parse(localStorage.getItem(UI_KEY) ?? '{}') as Partial<Ui>),
    };
    if (!tmById(u.active)) u.active = UI_DEF.active;
    return u;
  } catch {
    return { ...UI_DEF };
  }
}
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtP = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Number(v.toPrecision(6)).toString());
const sgn = (v: number, d = 2) => `${v >= 0 ? '+' : ''}${v.toFixed(d)}`;
const toBars = (bs: readonly FootprintBar[]): TmBar[] => bs.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
const STYLE_ICON: Record<string, string> = {
  Scalping: '⚡',
  'Day trading': '☀',
  'Swing trading': '〰',
  'Position trading': '🏔',
  'Trend trading': '📈',
  'Range trading': '↔',
  'News trading': '📰',
  Algorithmic: '🤖',
};

export interface TmRow {
  stage: number;
  steps: number;
  dir: 1 | -1 | 0;
  open: boolean;
  recent: boolean;
  label: string;
}
export const TM_SHOW: ShowDefs<TmRow> = [
  ['open', 'In a trade now', (r) => r.open],
  ['ready', 'One step from a signal', (r) => !r.open && r.stage >= r.steps - 1 && r.stage > 0],
  ['half', 'Half the steps met or more', (r) => !r.open && r.stage * 2 >= r.steps],
  ['recent', 'Signal in the last 10 candles', (r) => r.recent],
  ['long', 'Long side', (r) => r.dir === 1],
  ['short', 'Short side', (r) => r.dir === -1],
];
export function tmRow(s: AnyS, bars: readonly TmBar[], p: Record<string, unknown>, res: TmResult): TmRow {
  const ck = tmChecklist(s, bars, p, res);
  const last = res.trades[res.trades.length - 1];
  const open = !!last && last.exitI === undefined;
  const live = ck.checks.find((c) => c.mark !== '✓');
  return {
    stage: Math.min(ck.stage, s.rules.length),
    steps: s.rules.length,
    dir: ck.dir,
    open,
    recent: !!last && bars.length - 1 - last.i <= 10,
    label: open ? ck.checks[0].text : `step ${Math.min(ck.stage, s.rules.length)}/${s.rules.length}${live ? ` — ${live.text}` : ''}`,
  };
}

export function mountTradmax(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const U = loadUi();
  const saveUi = () => {
    try {
      localStorage.setItem(UI_KEY, JSON.stringify(U));
    } catch {
      /* storage unavailable */
    }
  };
  const strat = (): AnyS => tmById(U.active) as unknown as AnyS;
  const params = new Map<string, Record<string, unknown>>();
  const P = (s: AnyS) => {
    let p = params.get(s.id);
    if (!p) params.set(s.id, (p = loadTmParams(s) as Record<string, unknown>));
    return p;
  };
  const saveP = (s: AnyS) => {
    try {
      localStorage.setItem(tmKey(s.id), JSON.stringify(P(s)));
    } catch {
      /* storage unavailable */
    }
    settingsChanged(tmKey(s.id));
  };
  for (const s of TM_STRATEGIES)
    onSettingsChanged(tmKey(s.id), () => {
      params.delete(s.id);
      cache = undefined;
      app.dirty = true;
      if (!view.hidden) render();
    });

  // ── The chart ──
  let cache: { key: string; res: TmResult; bars: TmBar[]; perf: PerfStats } | undefined;
  const chartTf = () => app.cfg.timeframeMs || 60_000;
  const latest = () => {
    const closed = ((app.fp?.bars ?? []) as FootprintBar[]).slice(0, -1);
    if (closed.length < 5) return undefined;
    const s = strat();
    const p = P(s);
    const last = closed[closed.length - 1];
    const key = `${s.id}|${JSON.stringify(p)}|${chartTf()}|${closed.length}|${last.start}|${last.close}`;
    if (cache?.key !== key) {
      const bars = toBars(closed);
      const res = runTm(s, bars, p, chartTf());
      cache = {
        key,
        res,
        bars,
        perf: perfStats(res.trades.flatMap((t) => (t.r !== undefined ? [{ dir: t.dir, r: t.r }] : []))),
      };
    }
    return cache;
  };
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!U.on || tr.priceBased) return;
    const c = latest();
    if (!c) return;
    const s = strat();
    const tf = chartTf();
    const top = tr.priceTop ?? 0;
    const N = c.bars.length;
    const X = (i: number) => tr.tsToX(c.bars[Math.max(0, Math.min(i, N - 1))].t);
    const Xe = (i: number) => tr.tsToX(c.bars[Math.max(0, Math.min(i, N - 1))].t + tf);
    const Y = (p: number) => Math.round(tr.pToY(p)) + 0.5;
    g.save();
    g.beginPath();
    g.rect(0, top, tr.plotRight, tr.priceBottom - top);
    g.clip();
    // Lines of the strategy.
    for (const pl of c.res.prep.plots ?? []) {
      g.strokeStyle = pl.color;
      g.lineWidth = 1.25;
      g.setLineDash(pl.dash ? [4, 4] : []);
      g.beginPath();
      let on = false;
      for (let i = Math.max(0, N - 3000); i < N; i++) {
        const v = pl.values[i];
        const x = (X(i) + Xe(i)) / 2;
        if (!Number.isFinite(v) || x < -20 || x > tr.plotRight + 20) {
          on = false;
          continue;
        }
        if (!on) g.moveTo(x, Y(v));
        else g.lineTo(x, Y(v));
        on = true;
      }
      g.stroke();
    }
    g.setLineDash([]);
    g.font = '10px system-ui, sans-serif';
    const label = (txt: string, x: number, y: number, bg: string) => {
      const w = g.measureText(txt).width + 8;
      g.fillStyle = bg;
      g.fillRect(x, y - 8, w, 16);
      g.fillStyle = '#fff';
      g.textBaseline = 'middle';
      g.fillText(txt, x + 4, y);
    };
    const TONE = {
      info: 'rgba(144,164,174,',
      key: 'rgba(255,213,79,',
      buy: 'rgba(38,166,154,',
      sell: 'rgba(239,83,80,',
    } as const;
    for (const t of c.res.trades.slice(-Math.max(1, U.setups))) {
      for (const d of c.res.prep.draw?.(t) ?? []) {
        const col = TONE[d.tone];
        if (d.k === 'box') {
          g.fillStyle = `${col}0.12)`;
          g.strokeStyle = `${col}0.8)`;
          const x0 = X(d.i0);
          const w = Math.max(2, Xe(d.i1) - x0);
          g.fillRect(x0, Math.min(Y(d.p0), Y(d.p1)), w, Math.abs(Y(d.p1) - Y(d.p0)));
          g.strokeRect(x0, Math.min(Y(d.p0), Y(d.p1)), w, Math.abs(Y(d.p1) - Y(d.p0)));
          if (d.label) {
            g.fillStyle = `${col}1)`;
            g.textBaseline = 'bottom';
            g.fillText(d.label, x0 + 2, Math.min(Y(d.p0), Y(d.p1)) - 2);
          }
        } else {
          g.strokeStyle = `${col}0.9)`;
          g.setLineDash(d.dash ? [4, 3] : []);
          g.beginPath();
          g.moveTo(X(d.i0), Y(d.p));
          g.lineTo(Xe(d.i1), Y(d.p));
          g.stroke();
          g.setLineDash([]);
          if (d.label) {
            g.fillStyle = `${col}1)`;
            g.textBaseline = 'bottom';
            g.fillText(d.label, X(d.i0) + 2, Y(d.p) - 2);
          }
        }
      }
      const B = t.dir === 1;
      if (dirFlipped('tradmax')) continue;
      const px0 = Xe(t.i);
      const px1 = t.exitI !== undefined ? Xe(t.exitI) : Math.max(px0 + 60, tr.plotRight - 8);
      g.fillStyle = 'rgba(239,83,80,0.22)';
      g.fillRect(px0, Math.min(Y(t.entry), Y(t.stop)), px1 - px0, Math.abs(Y(t.stop) - Y(t.entry)));
      if (t.target !== undefined) {
        g.fillStyle = 'rgba(0,230,118,0.18)';
        g.fillRect(px0, Math.min(Y(t.entry), Y(t.target)), px1 - px0, Math.abs(Y(t.target) - Y(t.entry)));
      }
      g.strokeStyle = B ? '#26a69a' : '#ef5350';
      g.beginPath();
      g.moveTo(px0, Y(t.entry));
      g.lineTo(px1, Y(t.entry));
      g.stroke();
      label(`${B ? '▲' : '▼'} ${t.tag}${t.exitI !== undefined ? ` → ${t.how} ${sgn(t.r ?? 0)}R` : ' (open)'}`, px0 + 2, Y(t.entry) + (B ? 12 : -12), B ? '#00796b' : '#c62828');
    }
    g.restore();
    if (U.panel) {
      const ck = tmChecklist(s, c.bars, P(s), c.res);
      const head = `${STYLE_ICON[s.style] ?? ''} TRADMAX · ${ck.head}${s.tfs.includes(tf) ? '' : ` · built for ${s.tfs.map(tfName).join('/')}`}`;
      const lines = ck.checks.map((x) => `${x.mark} ${x.text}`);
      g.save();
      g.font = 'bold 11px Inter, system-ui, sans-serif';
      const w = Math.min(660, Math.max(g.measureText(head).width, ...lines.map((x) => g.measureText(x).width)) + 18);
      const h = (lines.length + 1) * 14 + 10;
      publishRules('TradMax', head, lines); // the rules checker goes with its Telegram / WhatsApp alerts
      const { x, y } = panelPos('tradmaxMount:checker', Math.max(4, tr.plotRight - w - 8), checklistTop(g.canvas, top, h), w, h);
      g.fillStyle = 'rgba(19,23,34,.9)';
      g.beginPath();
      g.roundRect?.(x, y, w, h, 6);
      g.fill();
      g.textBaseline = 'alphabetic';
      g.fillStyle = '#ffb74d';
      g.fillText(head, x + 8, y + 16, w - 14);
      g.font = '11px Inter, system-ui, sans-serif';
      ck.checks.forEach((k, j) => {
        g.fillStyle = k.mark === '✓' ? '#d1d4dc' : k.mark === '✗' ? '#ff8a80' : '#8a8f9c';
        g.fillText(lines[j], x + 8, y + 30 + j * 14, w - 14);
      });
      g.restore();
    }
  };
  registerPerfPanel('tradmax', {
    label: 'TradMax strategy',
    defPos: 'Bottom Right',
    redraw: () => (app.dirty = true),
  });
  const prevP = chart.overlay;
  chart.overlay = (g, tr) => {
    prevP?.(g, tr);
    const c = U.on && !tr.priceBased ? latest() : undefined;
    if (!c) return;
    drawPerfPanel(g, tr, 'tradmax', `TRADMAX · ${strat().name.toUpperCase()}`, c.perf, {
      dir: { bars: app.fp?.bars, t: c.bars, trades: () => c.res.trades.map((x) => dirTrade(x.dir, x.i, x.entry, x.stop, x.target, x.exitI, x.how === 'time' || x.how === 'session')) },
      visible: () => U.on,
      extra: [
        ['STYLE', strat().style],
        ['SIGNALS', String(c.res.trades.length)],
      ],
    });
  };
  const setOn = (on: boolean) => {
    U.on = on;
    saveUi();
    app.dirty = true;
    syncRibbon();
  };
  registerChartLayer('tradmax', {
    label: 'TradMax strategy',
    isOn: () => U.on,
    off: () => setOn(false),
  });

  // ── Scanner ──
  type Row = { info: SymbolInfo; st?: TmRow; price?: number; err?: string };
  let rows: Row[] = [];
  let scanFor = '';
  let scanKind = '';
  let scanTf = 0;
  let running: AbortController | undefined;
  let progress = '';
  let show = validShow(TM_SHOW, loadShow('tradmax'));
  const kindNow = () => app.feed?.feedKind ?? (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? 'binance';
  const scan = async () => {
    running?.abort();
    const ac = new AbortController();
    running = ac;
    const s = strat();
    const p = { ...P(s) };
    scanFor = s.id;
    scanKind = kindNow();
    scanTf = s.tfs.includes(chartTf()) ? chartTf() : s.defaultTf;
    rows = [];
    progress = 'Loading markets…';
    render();
    try {
      rows = (await fetchSymbols(scanKind)).symbols.slice(0, U.max).map((info) => ({ info }));
      let next = 0;
      let done = 0;
      const grid = new PriceGrid(1);
      const need = Math.min(1500, Math.max(400, s.warm(p) + 250));
      const worker = async () => {
        while (!ac.signal.aborted && next < rows.length) {
          const r = rows[next++];
          try {
            const feed = createFeed(scanKind, r.info.symbol);
            if (!feed) throw new Error('not available');
            const fp = await fetchHistoryBars(feed, scanTf, grid, need, ac.signal);
            const bars = toBars(fp.slice(0, -1));
            r.st = tmRow(s, bars, p, runTm(s, bars, p, scanTf));
            r.price = fp[fp.length - 1]?.close;
          } catch (e) {
            if (ac.signal.aborted) return;
            r.err = String((e as Error)?.message ?? e).slice(0, 60);
          }
          progress = `${++done}/${rows.length}`;
          if (!view.hidden && sub === 'scan') render();
          await new Promise((res) => setTimeout(res, 120));
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      progress = ac.signal.aborted ? `Stopped ${done}/${rows.length}` : `${rows.length} markets · ${tfName(scanTf)}`;
    } catch (e) {
      progress = `Failed: ${String((e as Error)?.message ?? e).slice(0, 60)}`;
    }
    if (running === ac) running = undefined;
    render();
  };
  const openChart = (sym: string) => {
    if (!U.on) setOn(true);
    const fs = document.getElementById('feed') as HTMLSelectElement | null;
    if (fs && fs.value !== scanKind) {
      fs.value = scanKind;
      fs.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const tfSel = document.getElementById('tf') as HTMLSelectElement | null;
    if (tfSel && scanTf) {
      tfSel.value = String(scanTf);
      tfSel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const el = document.getElementById('symbol') as HTMLInputElement | null;
    if (!el) return;
    el.value = sym;
    el.dispatchEvent(new Event('change', { bubbles: true }));
    if (app.feed) document.getElementById('stop')?.click();
    document.getElementById('start')?.click();
    view.hidden = true;
  };

  // ── Calendar (news trading) ──
  let news: string | undefined;
  const loadNews = async () => {
    news = '<span class="tm-m">Loading the calendar…</span>';
    render();
    try {
      const ev = filterEvents(await fetchCalendar(), 'High')
        .filter((e) => e.ts >= Date.now() - 3_600_000)
        .slice(0, 8);
      news = ev.length
        ? ev.map((e) => `<div>${new Date(e.ts).toUTCString().slice(0, 22)} UTC · <b>${esc(e.currency)}</b> ${esc(e.title)}</div>`).join('')
        : '<span class="tm-m">No high-impact release left this week.</span>';
    } catch (e) {
      news = `<span class="tm-m">Calendar unavailable: ${esc(String((e as Error)?.message ?? e).slice(0, 80))}</span>`;
    }
    render();
  };

  // ── The lab (full window) ──
  type Sub = 'overview' | 'settings' | 'perf' | 'scan';
  let sub: Sub = 'overview';
  const view = document.createElement('div');
  view.id = 'tmView';
  view.hidden = true;
  document.body.append(view);
  const place = () => {
    const rb = document.getElementById('ribbon')?.getBoundingClientRect();
    view.style.top = `${Math.max(0, rb ? rb.bottom : 0)}px`;
  };
  addEventListener('resize', () => !view.hidden && place());
  const openView = (s?: Sub) => {
    if (s) sub = s;
    place();
    view.hidden = false;
    render();
  };

  const verdictBadge = (id: string) => {
    const r = TM_RESEARCH.by[id];
    if (!r) return '<span class="tm-badge tm-b0">not yet tested</span>';
    return `<span class="tm-badge ${r.verdict === 'edge' ? 'tm-b1' : r.verdict === 'weak' ? 'tm-b2' : 'tm-b3'}">${r.verdict === 'edge' ? 'edge on real data' : r.verdict === 'weak' ? 'weak / mixed' : 'no edge found'}</span>`;
  };
  const fieldHtml = (s: AnyS) => {
    const p = P(s);
    return s.fields
      .map((f) => {
        const v = p[f.k];
        const ctl =
          f.type === 'num'
            ? `<input type="number" data-tf="${f.k}" value="${Number(v)}" min="${f.min}" max="${f.max}" step="${f.step}">`
            : f.type === 'bool'
              ? `<input type="checkbox" data-tf="${f.k}"${v ? ' checked' : ''}>`
              : `<select data-tf="${f.k}">${f.opts.map(([o, l]) => `<option value="${o}"${String(o) === String(v) ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
        return `<label class="tm-f"><span>${esc(f.label)}</span>${ctl}</label>`;
      })
      .join('');
  };
  const equitySvg = (rs: number[]) => {
    if (rs.length < 2) return '';
    let e = 0;
    const pts = [0, ...rs.map((r) => (e += r))];
    const lo = Math.min(...pts);
    const hi = Math.max(...pts);
    const W = 520;
    const H = 120;
    const xy = pts.map((v, i) => `${((i / (pts.length - 1)) * W).toFixed(1)},${(H - ((v - lo) / Math.max(1e-9, hi - lo)) * (H - 8) - 4).toFixed(1)}`).join(' ');
    const z = H - ((0 - lo) / Math.max(1e-9, hi - lo)) * (H - 8) - 4;
    return `<svg class="tm-eq" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><line x1="0" x2="${W}" y1="${z}" y2="${z}" stroke="currentColor" stroke-opacity=".25" stroke-dasharray="3 3"/><polyline fill="none" stroke="${e >= 0 ? '#26a69a' : '#ef5350'}" stroke-width="2" points="${xy}"/></svg>`;
  };
  const overviewHtml = (s: AnyS) => {
    const r = TM_RESEARCH.by[s.id];
    const rows = r?.rows ?? [];
    const table = rows.length
      ? `<table class="tm-t"><tr><th>Market</th><th>TF</th><th>Part</th><th>Trades</th><th>Win</th><th>Net R / trade</th><th>Profit factor</th><th>Max DD (R)</th></tr>${rows
          .map(
            (x) =>
              `<tr><td>${esc(x.m)}</td><td>${tfName(x.tf * 60_000)}</td><td>${x.part === 'IS' ? 'in-sample' : x.part === 'FRESH' ? '<b>fresh exam</b>' : x.part === 'NEW' ? '<b>new market</b>' : '<b>out-of-sample</b>'}</td><td>${x.n}</td><td>${(x.win * 100).toFixed(0)} %</td><td class="${x.net >= 0 ? 'tm-pos' : 'tm-neg'}">${sgn(x.net, 3)}</td><td>${x.pf.toFixed(2)}</td><td>${x.dd.toFixed(1)}</td></tr>`,
          )
          .join(
            '',
          )}</table><p class="tm-m">${esc(TM_RESEARCH.data)} · ${esc(TM_RESEARCH.asOf)}. Net = after spread / fees. In-sample = the older 60 % of each history, out-of-sample = the newest 40 % (never used to choose the rules), new market = an earlier exam market, fresh exam = a market never used for any choice (the final test). “Edge” needs a strong result on all the earlier data and a positive fresh exam. Past results do not promise future ones.</p>`
      : '<p class="tm-m">Not yet tested on real history.</p>';
    return `<div class="tm-ov"><p class="tm-idea">${esc(s.idea)}</p>
      <h4>Rules (the checker’s steps)</h4><ol class="tm-rules">${s.rules.map((x) => `<li>${esc(x)}</li>`).join('')}</ol>
      <p class="tm-m">Built for ${s.tfs.map(tfName).join(' / ')} · default ${tfName(s.defaultTf)}. Entries at the signal candle’s close; stops / targets on real prices, stop first; one position at a time.</p>
      ${s.style === 'News trading' ? `<h4>Next high-impact releases</h4><div class="tm-news">${news ?? '<button data-tm="news">Load the calendar</button>'}</div>` : ''}
      <h4>Results on real history ${verdictBadge(s.id)}</h4>${r?.note ? `<p>${esc(r.note)}</p>` : ''}${table}</div>`;
  };
  const perfHtml = (s: AnyS) => {
    const c = U.active === s.id ? latest() : undefined;
    if (!c) return '<p class="tm-m">Start a chart (any feed) to backtest this strategy on its history.</p>';
    const closed = c.res.trades.filter((t) => t.r !== undefined);
    const st = c.perf;
    const k = (l: string, v: string, cls = '') => `<div class="tm-k"><small>${l}</small><b class="${cls}">${v}</b></div>`;
    return `<p class="tm-m">${esc(app.feed?.feedKind ?? '')} · ${esc((document.getElementById('symbol') as HTMLInputElement | null)?.value ?? '')} · ${tfName(chartTf())} · ${c.bars.length} candles on the chart${s.tfs.includes(chartTf()) ? '' : ` · <b>not a timeframe it is built for (${s.tfs.map(tfName).join(' / ')})</b>`}. Gross (no costs). For many markets and dates with costs and account results: Report → strategy “TradMax · ${esc(s.name)}”.</p>
      <div class="tm-kpis">${k('Trades', String(closed.length))}${k('Win rate', `${st.winRate.toFixed(1)} %`)}${k('Total', `${sgn(st.totalR, 1)}R`, st.totalR >= 0 ? 'tm-pos' : 'tm-neg')}${k('Expectancy', `${sgn(st.avgR, 3)}R`, st.avgR >= 0 ? 'tm-pos' : 'tm-neg')}${k('Profit factor', Number.isFinite(st.profitFactor) ? st.profitFactor.toFixed(2) : '∞')}${k('Max drawdown', `${st.maxDrawdownR.toFixed(1)}R`)}</div>
      ${equitySvg(closed.map((t) => t.r!))}
      <table class="tm-t"><tr><th>Time (UTC)</th><th>Side</th><th>Setup</th><th>Entry</th><th>Stop</th><th>Target</th><th>Exit</th><th>R</th></tr>${c.res.trades
        .slice(-40)
        .reverse()
        .map(
          (t) =>
            `<tr><td>${new Date(c.bars[t.i].t).toISOString().slice(0, 16).replace('T', ' ')}</td><td class="${t.dir === 1 ? 'tm-pos' : 'tm-neg'}">${t.dir === 1 ? 'Long' : 'Short'}</td><td>${esc(t.tag)}</td><td>${fmtP(t.entry)}</td><td>${fmtP(t.stop)}</td><td>${fmtP(t.target)}</td><td>${t.exitI !== undefined ? `${t.how} ${fmtP(t.exit)}` : 'open'}</td><td class="${(t.r ?? 0) >= 0 ? 'tm-pos' : 'tm-neg'}">${t.r !== undefined ? sgn(t.r) : '—'}</td></tr>`,
        )
        .join('')}</table>`;
  };
  const scanHtml = (s: AnyS) => {
    const mine = scanFor === s.id;
    const sorted = mine ? [...rows].sort((a, b) => (b.st ? b.st.stage + (b.st.open ? 10 : 0) : -1) - (a.st ? a.st.stage + (a.st.open ? 10 : 0) : -1)) : [];
    const shown =
      show !== 'all' ? sorted.filter((r) => r.st && showsRow(TM_SHOW, show, r.st)) : U.showAll ? sorted : sorted.filter((r) => r.st && (r.st.open || r.st.recent || r.st.stage * 2 >= r.st.steps));
    return `<div class="tm-bar"><b>${esc(mine ? scanKind : kindNow())}</b>
      <select data-tm="max">${[30, 80, 150, 400].map((n) => `<option value="${n}"${n === U.max ? ' selected' : ''}>${n === 400 ? 'All' : `Top ${n}`}</option>`).join('')}</select>
      ${running ? '<button data-tm="stop">■ Stop</button>' : '<button data-tm="scan" class="tm-go">Scan</button>'}
      ${showSelectHtml('tm', TM_SHOW, show)}
      <label><input type="checkbox" data-tm="all"${U.showAll ? ' checked' : ''}> All</label>
      <span class="tm-m">${esc(mine ? progress : '')} · scans on ${tfName(s.tfs.includes(chartTf()) ? chartTf() : s.defaultTf)} (the chart’s timeframe when it is one it is built for)</span></div>
      <table class="tm-t"><tr><th>Market</th><th>Price</th><th>${esc(s.name)}</th><th></th></tr>${
        shown.length
          ? shown
              .map(
                (r) =>
                  `<tr><td><b>${esc(r.info.symbol)}</b></td><td>${fmtP(r.price)}</td><td>${r.err ? `<span class="tm-m">${esc(r.err)}</span>` : r.st ? `<span class="${r.st.dir === 1 ? 'tm-pos' : r.st.dir === -1 ? 'tm-neg' : 'tm-m'}">${esc(r.st.label)}</span>` : '…'}</td><td><button data-tm="view" data-sym="${esc(r.info.symbol)}" title="Open on the chart with the strategy on">📈</button></td></tr>`,
              )
              .join('')
          : `<tr><td colspan="4" class="tm-m">${!mine || !rows.length ? 'Press Scan.' : show !== 'all' ? 'No market matches — pick another “Show” filter.' : 'Nothing close to a signal (tick All to see every market).'}</td></tr>`
      }</table>`;
  };
  const render = () => {
    if (view.hidden) return;
    const s = strat();
    const styles = [...new Set(TM_STRATEGIES.map((x) => x.style))];
    const list = styles
      .map(
        (st) =>
          `<div class="tm-sty"><small>${STYLE_ICON[st] ?? ''} ${esc(st)}</small>${TM_STRATEGIES.filter((x) => x.style === st)
            .map((x) => `<button class="tm-card${x.id === s.id ? ' tm-on' : ''}" data-tm="pick" data-id="${x.id}"><b>${esc(x.name)}</b>${verdictBadge(x.id)}</button>`)
            .join('')}</div>`,
      )
      .join('');
    const body =
      sub === 'overview'
        ? overviewHtml(s)
        : sub === 'settings'
          ? `<div class="tm-grid">${fieldHtml(s)}</div><p><button data-tm="reset">Defaults</button> <span class="tm-m">Saved at once; the chart, scanner and the Report (⚙ Inputs) use the same settings.</span></p><h4>Display</h4><div class="tm-grid"><label class="tm-f"><span>Trades drawn on the chart</span><input type="number" data-tm="setups" value="${U.setups}" min="1" max="200" step="1"></label><label class="tm-f"><span>Rules checker on the chart</span><input type="checkbox" data-tm="panel"${U.panel ? ' checked' : ''}></label></div>`
          : sub === 'perf'
            ? perfHtml(s)
            : scanHtml(s);
    view.innerHTML = `<div class="tm-head"><h2>TradMax</h2><span class="tm-m">TradeMax’s own strategies — one or more per trading style, each with a rules checker, settings, scanner and results on real history. Nothing here places trades.</span><span style="flex:1"></span><button data-tm="close">✕ Close</button></div>
      <div class="tm-main"><aside class="tm-side">${list}</aside><section class="tm-body">
        <div class="tm-title"><h3>${STYLE_ICON[s.style] ?? ''} ${esc(s.name)} <small>${esc(s.style)}</small></h3>
          <button data-tm="chart" class="${U.on ? 'tm-go' : ''}">${U.on ? '✓ On the chart' : 'Show on the chart'}</button>
          ${!s.tfs.includes(chartTf()) ? `<button data-tm="tf" title="Switch the chart to ${tfName(s.defaultTf)}">Chart → ${tfName(s.defaultTf)}</button>` : ''}</div>
        <nav class="tm-tabs">${(['overview', 'settings', 'perf', 'scan'] as Sub[]).map((k) => `<button data-tm="sub" data-k="${k}" class="${sub === k ? 'tm-on' : ''}">${{ overview: 'Overview & results', settings: 'Settings', perf: 'Performance (chart)', scan: 'Scanner' }[k]}</button>`).join('')}</nav>
        ${body}</section></div>`;
  };
  const onView = (e: Event) => {
    const t = e.target as HTMLElement;
    const s = strat();
    if (e.type === 'change') {
      const f = t.closest<HTMLElement>('[data-tf]')?.dataset.tf;
      const el = t as HTMLInputElement;
      if (f) {
        const def = s.fields.find((x) => x.k === f);
        if (!def) return;
        const p = P(s);
        if (def.type === 'num') {
          const v = Number(el.value);
          if (!Number.isFinite(v)) return;
          p[f] = Math.min(def.max, Math.max(def.min, v));
        } else if (def.type === 'bool') p[f] = el.checked;
        else p[f] = typeof s.defaults[f] === 'number' ? Number(el.value) : el.value;
        saveP(s);
        cache = undefined;
        if (scanFor === s.id) rows = [];
        app.dirty = true;
        return;
      }
      const a = t.closest<HTMLElement>('[data-tm]')?.dataset.tm;
      if (a === 'max') U.max = Number(el.value) || 80;
      else if (a === 'all') U.showAll = el.checked;
      else if (a === 'setups') U.setups = Math.max(1, Math.min(200, Math.round(Number(el.value)) || 8));
      else if (a === 'panel') U.panel = el.checked;
      else if (a === 'show') {
        show = validShow(TM_SHOW, el.value);
        saveShow('tradmax', show);
      } else return;
      saveUi();
      app.dirty = true;
      render();
      return;
    }
    const btn = t.closest<HTMLElement>('[data-tm]');
    const a = btn?.dataset.tm;
    if (!a || btn!.tagName === 'SELECT' || btn!.tagName === 'INPUT') return;
    if (a === 'close') view.hidden = true;
    else if (a === 'pick') {
      U.active = btn!.dataset.id!;
      cache = undefined;
      saveUi();
      syncRibbon();
      app.dirty = true;
      render();
    } else if (a === 'sub') {
      sub = btn!.dataset.k as Sub;
      render();
    } else if (a === 'chart') {
      setOn(!U.on);
      render();
    } else if (a === 'tf') {
      const tfSel = document.getElementById('tf') as HTMLSelectElement | null;
      if (tfSel) {
        tfSel.value = String(s.defaultTf);
        tfSel.dispatchEvent(new Event('change', { bubbles: true }));
      }
      setTimeout(render, 300);
    } else if (a === 'reset') {
      params.set(s.id, { ...s.defaults });
      saveP(s);
      cache = undefined;
      app.dirty = true;
      render();
    } else if (a === 'scan') void scan();
    else if (a === 'stop') {
      running?.abort();
      running = undefined;
      render();
    } else if (a === 'view') openChart(btn!.dataset.sym!);
    else if (a === 'news') void loadNews();
  };
  view.addEventListener('click', onView);
  view.addEventListener('change', onView);
  addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !view.hidden && !(e.target as HTMLElement).closest?.('input,select,textarea')) view.hidden = true;
  });

  if (!document.getElementById('tm-style')) {
    const st = document.createElement('style');
    st.id = 'tm-style';
    st.textContent = `#tmView{position:fixed;left:0;right:0;bottom:0;z-index:9000;background:var(--bg);color:var(--text);display:flex;flex-direction:column;border-top:1px solid var(--border);font-size:12px}
#tmView[hidden]{display:none}
.tm-head{display:flex;align-items:center;gap:12px;padding:10px 16px;border-bottom:1px solid var(--border);background:var(--panel);flex-wrap:wrap}.tm-head h2{margin:0;font-size:16px}
.tm-main{flex:1;display:flex;min-height:0}.tm-side{width:270px;flex:0 0 270px;overflow:auto;border-right:1px solid var(--border);padding:10px;display:flex;flex-direction:column;gap:10px}
.tm-sty small{display:block;color:var(--muted);font-weight:600;margin-bottom:4px;text-transform:uppercase;letter-spacing:.04em}
.tm-card{display:flex;flex-direction:column;align-items:flex-start;gap:3px;width:100%;text-align:left;background:var(--panel);border:1px solid var(--border);border-radius:8px;padding:7px 9px;color:var(--text);cursor:pointer;margin-bottom:4px}
.tm-card.tm-on{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent) inset}
.tm-badge{font-size:10px;border-radius:999px;padding:1px 7px}.tm-b0{background:#37474f;color:#cfd8dc}.tm-b1{background:#1b5e20;color:#c8e6c9}.tm-b2{background:#5d4037;color:#ffe0b2}.tm-b3{background:#4a1c1c;color:#ffcdd2}
.tm-body{flex:1;overflow:auto;padding:12px 18px;min-width:0}.tm-title{display:flex;align-items:center;gap:10px;flex-wrap:wrap}.tm-title h3{margin:0;font-size:16px}.tm-title small{color:var(--muted);font-weight:400}
.tm-tabs{display:flex;gap:6px;margin:10px 0;flex-wrap:wrap}.tm-tabs button{background:var(--panel);border:1px solid var(--border);color:var(--text);border-radius:999px;padding:4px 12px;cursor:pointer}
.tm-tabs button.tm-on,.tm-go{background:var(--accent)!important;color:#1a1205!important;border-color:var(--accent)!important;font-weight:700}
.tm-m{color:var(--muted);font-size:11px}.tm-pos{color:#26a69a}.tm-neg{color:#ef5350}.tm-idea{font-size:13px;line-height:1.5;max-width:900px}
.tm-rules{margin:4px 0 8px;padding-left:20px;line-height:1.6}.tm-ov h4{margin:14px 0 6px}
.tm-t{border-collapse:collapse;margin:6px 0;min-width:520px}.tm-t th{text-align:left;color:var(--muted);font-weight:500;border-bottom:1px solid var(--border);padding:3px 8px}.tm-t td{border-bottom:1px solid var(--border);padding:3px 8px;font-variant-numeric:tabular-nums}
.tm-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:6px 16px}.tm-f{display:flex;justify-content:space-between;align-items:center;gap:8px}.tm-f input[type=number]{width:80px}
.tm-kpis{display:flex;gap:10px;flex-wrap:wrap;margin:8px 0}.tm-k{background:var(--panel);border:1px solid var(--border);border-radius:8px;padding:6px 12px;min-width:100px}.tm-k small{display:block;color:var(--muted)}.tm-k b{font-size:15px}
.tm-eq{width:100%;max-width:720px;height:120px;color:var(--text)}.tm-bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:6px}.tm-news div{padding:2px 0}
.tm-rib-on{outline:1px solid var(--accent)}`;
    document.head.append(st);
  }

  // ── Ribbon ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="tradmax"]');
  const syncRibbon = () => {
    const sel = document.getElementById('tmPick') as HTMLSelectElement | null;
    if (sel) sel.value = U.active;
    const b = document.getElementById('tmChartBtn');
    b?.classList.toggle('tm-rib-on', U.on);
    if (b) b.title = `${strat().name} on the chart: ${U.on ? 'ON' : 'off'}`;
  };
  if (pane) {
    const styles = [...new Set(TM_STRATEGIES.map((x) => x.style))];
    pane.innerHTML = `<div class="rgroup"><div class="rcol"><select id="tmPick" title="TradMax strategy">${styles
      .map(
        (st) =>
          `<optgroup label="${esc(st)}">${TM_STRATEGIES.filter((x) => x.style === st)
            .map((x) => `<option value="${x.id}">${esc(x.name)}</option>`)
            .join('')}</optgroup>`,
      )
      .join('')}</select></div><div class="rcap">Strategy</div></div>
      <div class="rgroup"><div class="rrow"><button class="rbig" id="tmChartBtn" title="Draw the selected strategy’s signals, stops and targets on the chart"><span>🧭</span>On chart</button><button class="rbig" id="tmLabBtn" title="Every TradMax strategy: idea, rules, results on real history, settings, performance"><span>🧪</span>Lab</button><button class="rbig" id="tmScanBtn" title="Scan the feed’s markets with the selected strategy"><span>🔎</span>Scanner</button><button class="rbig" id="tmSetBtn" title="Settings of the selected TradMax strategy"><span>⚙</span>Settings</button></div><div class="rcap">TradMax</div></div>`;
    pane.querySelector('#tmPick')?.addEventListener('change', (e) => {
      U.active = (e.target as HTMLSelectElement).value;
      cache = undefined;
      saveUi();
      syncRibbon();
      app.dirty = true;
      render();
    });
    pane.querySelector('#tmChartBtn')?.addEventListener('click', () => setOn(!U.on));
    pane.querySelector('#tmLabBtn')?.addEventListener('click', () => openView('overview'));
    pane.querySelector('#tmScanBtn')?.addEventListener('click', () => openView('scan'));
    pane.querySelector('#tmSetBtn')?.addEventListener('click', () => openView('settings'));
  }
  syncRibbon();
}
