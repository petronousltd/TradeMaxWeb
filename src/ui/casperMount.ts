/**
 * 9:00 FVG scalp (Casper SMC's 1-minute strategy, src/indicators/nyOrbFvg.ts) on the chart and as a scanner
 * (Indicators & Strategies → Signals & models → 9:00 FVG scalp):
 *  - Chart layer: today's (or the last session's) 9:00–9:05 New York range, the fair value gap outside it, the entry /
 *    SL / TP (2R) and the state: waiting for the break, FVG — waiting for the tap + engulfing (bounce rule), IN TRADE,
 *    hit TP / SL, or no trade today. Closed bars only; best on a 1-minute chart.
 *  - Scanner: the same on every asset of the chart's market (1-minute history): in trade, FVG waiting, done today.
 * Tested before costs: bounce rule +0.16R (gold +0.35R); crypto fees on 1-minute stops make it lose — the window
 * says so. Nothing is traded.
 *
 * Usage (main.ts, after mountDrt): mountNyOrbFvg({ app, chart });
 */
import { liveSignals, LiveSignalState, RECENT_BARS, signalLine } from '../notify/rules';
import type { OrderflowApp } from '../app';
import { FootprintBar, PriceGrid } from '../core/types';
import { fetchHistoryBars } from '../feeds/history';
import { createFeed } from '../feeds/registry';
import { fetchSymbols, SymbolInfo } from '../feeds/symbols';
import { DEFAULT_ORB, nyTime, OrbBar, OrbDay, runOrb } from '../indicators/nyOrbFvg';
import type { ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { onSettingsChanged } from './settingsBus';
import { perfStats, PerfStats } from '../indicators/perfStats';
import { dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { loadShow, orbScanShows, saveShow, showSelectHtml, showsRow, validShow } from './scanShowSets';
import { panelPos } from './panelDrag';

const KEY = 'trademax.nyOrb.v1';
interface S {
  enabled: boolean;
  bounce: boolean;
  max: number;
  showAll: boolean;
}
const NOTE = 'Tested on 120 days of 1-minute data: before costs the bounce rule averaged +0.16R per trade (gold +0.35R), the basic entry −0.08R. Crypto fees on 1-minute stops turn it negative — use low-cost markets (futures), PAXG / crypto only on paper.';
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtP = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Number(v.toPrecision(6)).toString());
const toOrb = (bs: readonly FootprintBar[]): OrbBar[] => bs.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
const label = (d: OrbDay): string => {
  const side = d.fvg?.dir === -1 || d.trade?.dir === -1 ? 'SELL' : 'BUY';
  if (d.status === 'trade') return `IN TRADE ${side}`;
  if (d.status === 'done') return `${side} ${d.trade?.how === 'target' ? 'hit TP' : d.trade?.how === 'stop' ? 'hit SL' : 'closed at 16:00'} (${(d.trade?.r ?? 0).toFixed(2)}R)`;
  if (d.status === 'fvg') return `${side} FVG — waiting for the tap + engulfing`;
  if (d.status === 'no-trade') return 'no trade today';
  return 'waiting for a break with an FVG';
};
/** Time until the next 9:00 New York range (the history holds no session yet — 1-minute history reaches ~16 h back). */
const nextRange = (): string => {
  const m = (540 - nyTime(Date.now()).min + 1440) % 1440 || 1440;
  return `next New York 9:00 range in ${Math.floor(m / 60)}h ${m % 60}m`;
};

export function mountNyOrbFvg(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const nySig: LiveSignalState = {};
  const sym = () => app.feed?.symbol ?? '';
  const s: S = (() => {
    try {
      return { enabled: false, bounce: true, max: 80, showAll: false, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<S>) };
    } catch {
      return { enabled: false, bounce: true, max: 80, showAll: false };
    }
  })();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(s));
    } catch {
      /* storage unavailable */
    }
  };
  const params = () => ({ ...DEFAULT_ORB, bounce: s.bounce });

  // ── Chart layer ──
  let cache: { key: string; d?: OrbDay; bars: OrbBar[]; perf: PerfStats; days: number; trades: NonNullable<OrbDay['trade']>[] } | undefined;
  const latest = () => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    const closed = all.slice(0, -1);
    if (closed.length < 10) return undefined;
    const last = closed[closed.length - 1];
    const key = `${s.bounce}|${closed.length}|${last.start}|${last.close}`;
    if (cache?.key !== key) {
      const bars = toOrb(closed);
      const days = runOrb(bars, params());
      // Every closed day's trade on this chart feeds the performance panel.
      const done = days.flatMap((x) => (x.trade && x.trade.r !== undefined && x.trade.how ? [{ dir: x.trade.dir, r: x.trade.r }] : []));
      cache = { key, d: days[days.length - 1], bars, perf: perfStats(done), days: days.length, trades: days.flatMap((x) => (x.trade ? [x.trade] : [])) };
      // New signal on the latest closed bars → event list → Telegram / WhatsApp (src/notify/rules.ts).
      liveSignals(nySig, days.flatMap((d) => (d.trade && d.trade.i >= closed.length - RECENT_BARS ? [{ key: `${closed[d.trade.i]?.start}|${d.trade.dir}`, text: signalLine('NY 9AM FVG', sym(), d.trade.dir, d.trade.entry, d.trade.stop, d.trade.target) }] : [])), !app.replaying && app.status?.state === 'live', (text) => app.pushEvent({ ts: Date.now(), level: 'signal', text }));
    }
    return cache;
  };
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!s.enabled || tr.priceBased) return;
    const c = latest();
    const d = c?.d;
    const tf = app.cfg.timeframeMs || 60_000;
    if (!c || !d) {
      const msg = `9:00 FVG scalp · ${nextRange()}${tf > 300_000 ? ' · use a 1-minute chart' : ''}`;
      g.save();
      g.font = '11px system-ui, sans-serif';
      const mw = g.measureText(msg).width + 10;
      const { x: mx, y: my } = panelPos('casperMount:status', 8, (tr.priceTop ?? 0) + 24, mw, 16);
      g.fillStyle = 'rgba(14,10,9,0.85)';
      g.fillRect(mx, my, mw, 16);
      g.fillStyle = '#a8957d';
      g.textBaseline = 'middle';
      g.fillText(msg, mx + 5, my + 8);
      g.restore();
      return;
    }
    const top = tr.priceTop ?? 0;
    const x = (i: number) => tr.tsToX(c.bars[Math.min(i, c.bars.length - 1)].t);
    const y = (p: number) => Math.round(tr.pToY(p)) + 0.5;
    g.save();
    g.beginPath();
    g.rect(0, top, tr.plotRight, tr.priceBottom - top);
    g.clip();
    g.font = '10px system-ui, sans-serif';
    g.textBaseline = 'bottom';
    // Range: the 9:00 candle box, and its high / low carried to the right.
    const rx0 = x(d.r0);
    const rx1 = tr.tsToX(c.bars[d.r1].t + tf);
    g.fillStyle = 'rgba(79,140,255,0.12)';
    g.fillRect(rx0, y(d.hi), rx1 - rx0, y(d.lo) - y(d.hi));
    for (const [p, n] of [[d.hi, 'NY 9:00 high'], [d.lo, 'NY 9:00 low']] as const) {
      g.strokeStyle = '#4f8cff';
      g.setLineDash([5, 4]);
      g.beginPath();
      g.moveTo(rx0, y(p));
      g.lineTo(tr.plotRight, y(p));
      g.stroke();
      g.setLineDash([]);
      g.fillStyle = '#4f8cff';
      g.fillText(`${n} ${fmtP(p)}`, rx0 + 3, y(p) - 2);
    }
    // FVG outside the range.
    if (d.fvg) {
      const col = d.fvg.dir === 1 ? '38,166,154' : '239,83,80';
      const fx0 = x(d.fvg.i - 1);
      const fx1 = d.trade ? x(d.trade.i) : tr.plotRight;
      g.fillStyle = `rgba(${col},0.25)`;
      g.fillRect(fx0, y(d.fvg.top), Math.max(6, fx1 - fx0), y(d.fvg.bot) - y(d.fvg.top));
      g.fillStyle = `rgb(${col})`;
      g.fillText('FVG', fx0 + 2, y(Math.max(d.fvg.top, d.fvg.bot)) - 2);
    }
    // Entry / SL / TP.
    if (d.trade && !dirFlipped('ny-orb-fvg')) {
      const t = d.trade;
      const tx0 = x(t.i);
      const tx1 = t.exitI !== undefined ? tr.tsToX(c.bars[t.exitI].t + tf) : tr.plotRight;
      const seg = (p: number, col: string, txt: string, w: number, dash: number[] = []) => {
        g.strokeStyle = col;
        g.lineWidth = w;
        g.setLineDash(dash);
        g.beginPath();
        g.moveTo(tx0, y(p));
        g.lineTo(tx1, y(p));
        g.stroke();
        g.setLineDash([]);
        g.lineWidth = 1;
        g.fillStyle = col;
        g.fillText(txt, tx0 + 3, y(p) - 2);
      };
      seg(t.stop, '#ef5350', `SL ${fmtP(t.stop)}`, 1, [2, 3]);
      seg(t.target, '#26a69a', `TP ${fmtP(t.target)} (2R)`, 1, [2, 3]);
      seg(t.entry, t.dir === 1 ? '#26a69a' : '#ef5350', `ENTRY ${t.dir === 1 ? 'BUY' : 'SELL'} ${fmtP(t.entry)}`, 2);
    }
    // State chip under the range.
    const chip = `9:00 FVG scalp ${d.day} · ${label(d)}${tf > 300_000 ? ' · use a 1-minute chart' : ''}`;
    g.font = '11px system-ui, sans-serif';
    const w = g.measureText(chip).width + 10;
    const cy = Math.min(tr.priceBottom - 18, y(d.lo) + 6);
    g.fillStyle = 'rgba(14,10,9,0.85)';
    g.fillRect(Math.max(8, rx0), cy, w, 16);
    g.fillStyle = d.status === 'done' && (d.trade?.r ?? 0) < 0 ? '#ef5350' : d.status === 'no-trade' || d.status === 'waiting' ? '#a8957d' : '#26a69a';
    g.textBaseline = 'middle';
    g.fillText(chip, Math.max(8, rx0) + 5, cy + 8);
    g.restore();
  };

  // ── Scanner ──
  type Row = { info: SymbolInfo; d?: OrbDay; price?: number; err?: string };
  let rows: Row[] = [];
  let kind = '';
  let running: AbortController | undefined;
  let progress = '';
  const bodies = new Set<HTMLElement>();
  const kindNow = () => app.feed?.feedKind ?? (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? 'binance';
  const RANK: Record<OrbDay['status'], number> = { trade: 0, fvg: 1, done: 2, waiting: 3, 'no-trade': 4 };
  // "Show" display filter (rules passed so far today; remembered).
  let show = validShow(orbScanShows(true), loadShow('ny-orb'));
  const cell = (r: Row) => {
    if (r.err) return `<span class="no-m">${esc(r.err)}</span>`;
    const d = r.d;
    if (!d) return '<span class="no-m">…</span>';
    const t = d.trade;
    const lv = t ? `<div>entry ${fmtP(t.entry)} · SL ${fmtP(t.stop)} · TP ${fmtP(t.target)}</div>` : d.fvg ? `<div>FVG ${fmtP(Math.min(d.fvg.top, d.fvg.bot))}–${fmtP(Math.max(d.fvg.top, d.fvg.bot))}</div>` : '';
    const cls = d.status === 'trade' || d.status === 'fvg' ? (d.fvg?.dir === -1 ? 'no-s' : 'no-b') : 'no-m';
    return `<b class="${cls}">${esc(label(d))}</b> · range ${fmtP(d.lo)}–${fmtP(d.hi)}${lv}`;
  };
  const render = () => {
    const sorted = [...rows].sort((a, b) => RANK[a.d?.status ?? 'no-trade'] - RANK[b.d?.status ?? 'no-trade']);
    const shows = orbScanShows(s.bounce);
    const shown = show !== 'all' ? sorted.filter((r) => r.d && showsRow(shows, show, r.d)) : s.showAll ? sorted : sorted.filter((r) => r.d && r.d.status !== 'no-trade' && r.d.status !== 'waiting');
    for (const b of bodies)
      b.innerHTML = `<div class="no-w"><div class="no-bar"><b>${esc(kind || kindNow())}</b>
        <select data-no="bounce"><option value="1"${s.bounce ? ' selected' : ''}>Bounce rule (tap + engulfing)</option><option value="0"${s.bounce ? '' : ' selected'}>Basic (FVG close)</option></select>
        <select data-no="max">${[30, 80, 150, 400].map((n) => `<option value="${n}"${n === s.max ? ' selected' : ''}>${n === 400 ? 'All' : `Top ${n}`}</option>`).join('')}</select>
        ${running ? '<button data-no="stop">■ Stop</button>' : '<button data-no="scan" class="no-go">Scan</button>'}
        ${showSelectHtml('no', shows, show)}
        <label><input type="checkbox" data-no="all"${s.showAll ? ' checked' : ''}> All</label></div>
        <div class="no-m">${esc(progress)} · 1-minute bars · today's New York session</div><div class="no-m">${esc(NOTE)}</div>${perfPanelSettingsHtml('ny-orb-fvg')}
        <table class="no-t"><tr><th>Asset</th><th>Price</th><th>9:00 FVG scalp</th><th></th></tr>${
          shown.length ? shown.map((r) => `<tr><td><b>${esc(r.info.symbol)}</b></td><td>${fmtP(r.price)}</td><td>${cell(r)}</td><td><button data-no="view" data-sym="${esc(r.info.symbol)}">📈</button></td></tr>`).join('') : `<tr><td colspan="4" class="no-m">${!rows.length ? 'Press Scan.' : rows.some((r) => r.d) ? (show !== 'all' ? 'No asset matches — pick another “Show” filter.' : 'Nothing in play today.') : esc(`No 9:00 session in the 1-minute history yet — ${nextRange()}.`)}</td></tr>`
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
      rows = (await fetchSymbols(kind)).symbols.slice(0, s.max).map((info) => ({ info }));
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
            const days = runOrb(toOrb(fp.slice(0, -1)), params());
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
    if (!s.enabled) setEnabled(true);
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
  const onWin = (e: Event) => {
    const t = e.target as HTMLElement;
    const act = t.closest<HTMLElement>('[data-no]')?.dataset.no;
    if (e.type === 'change') {
      const v = (t as HTMLSelectElement).value;
      if (act === 'bounce') {
        s.bounce = v === '1';
        rows = [];
      } else if (act === 'max') s.max = Number(v);
      else if (act === 'all') s.showAll = (t as HTMLInputElement).checked;
      else if (act === 'show') {
        show = validShow(orbScanShows(s.bounce), v);
        saveShow('ny-orb', show);
        render();
        return;
      } else return;
      save();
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
  };
  // The Report tab's ⚙ Inputs rewrote the settings: reload them (no save back), drop stale results, redraw.
  onSettingsChanged(KEY, () => {
    try {
      Object.assign(s, { enabled: false, bounce: true, max: 80, showAll: false }, JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<S>);
    } catch {
      /* keep the current settings */
    }
    cache = undefined;
    rows = [];
    app.dirty = true;
    render();
  });
  if (!document.getElementById('no-style')) {
    const st = document.createElement('style');
    st.id = 'no-style';
    st.textContent = `.no-w{display:flex;flex-direction:column;gap:6px;font-size:12px}.no-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.no-go{background:var(--accent2,#d32f2f);color:#fff;border:0;border-radius:4px;padding:3px 10px;font-weight:600;cursor:pointer}
.no-m{color:var(--muted,#a8957d);font-size:11px}.no-b{color:#26a69a}.no-s{color:#ef5350}.no-t{width:100%;border-collapse:collapse}
.no-t th{text-align:left;color:var(--muted,#a8957d);font-weight:500;border-bottom:1px solid var(--border,#3a2a20);padding:3px 6px}
.no-t td{border-bottom:1px solid #2c1d14;padding:4px 6px;vertical-align:top}.no-on{outline:1px solid var(--accent,#f2b705)}`;
    document.head.append(st);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'ny-orb-scan',
        title: '⏱ 9:00 FVG scalp scanner',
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

  // Ribbon: Indicators & Strategies → "9:00 FVG scalp" (folded into Signals & models by the ribbon dropdowns).
  let onBtn: HTMLButtonElement | null = null;
  const setEnabled = (on: boolean) => {
    s.enabled = on;
    onBtn?.classList.toggle('no-on', on);
    if (onBtn) onBtn.title = `9:00 FVG scalp on chart: ${on ? 'ON' : 'off'} — NY 9:00 range, FVG outside it, entry / SL / TP 2R (1-minute chart)`;
    save();
    app.dirty = true;
  };
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="nyOrbChartBtn"><span>⏱</span>9:00 scalp on chart</button><button class="rbig" id="nyOrbScanBtn" title="9:00 FVG scalp on every asset of the market (1-minute)"><span>🔎</span>9:00 scalp scan</button></div>' +
      '<div class="rcap">NY 9AM FVG scalp</div>'; // no ':' — ribbon dropdown titles are split on it
    pane.append(group);
    onBtn = group.querySelector<HTMLButtonElement>('#nyOrbChartBtn');
    // Right-click = this strategy's settings window (the settings are saved and shared with the chart and its scanners).
    onBtn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'ny-orb-scan' } }));
    });
    onBtn?.addEventListener('click', () => setEnabled(!s.enabled));
    group.querySelector('#nyOrbScanBtn')?.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'ny-orb-scan' } })));
  }
  setEnabled(s.enabled);
  // Performance panel over every 9:00 FVG trade on this chart (shared; × hides it, the title folds it).
  registerPerfPanel('ny-orb-fvg', { label: '9:00 FVG scalp', defPos: 'Bottom Right', redraw: () => (app.dirty = true) });
  const prevP = chart.overlay;
  chart.overlay = (g, tr) => {
    prevP?.(g, tr);
    const c = s.enabled && !tr.priceBased ? latest() : undefined;
    if (!c) return;
    drawPerfPanel(g, tr, 'ny-orb-fvg', '9:00 FVG SCALP', c.perf, { dir: { bars: app.fp?.bars, t: c.bars, trades: () => c.trades.map((x) => dirTrade(x.dir, x.i, x.entry, x.stop, x.target, x.exitI, x.how === 'time')) }, visible: () => s.enabled, extra: [['NY SESSIONS', String(c.days)]] });
  };
  registerChartLayer('ny-orb-fvg', { label: '9:00 FVG scalp', isOn: () => s.enabled, off: () => setEnabled(false) });
}
