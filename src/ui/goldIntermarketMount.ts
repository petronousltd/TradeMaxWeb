/**
 * Indicators & Strategies → Gold XAG·DXY: the gold intermarket strategy (`indicators/goldIntermarket.ts`) on the main
 * chart. Silver and DXY candles come from the chart's own feed (same timeframe). When the feed has no DXY, the index
 * is rebuilt from its six component FX pairs with the ICE formula (labelled "synthetic").
 * Draws entries / exits, the open trade's stop and target, SMT marks and a factor panel; the window shows the live
 * factors and the measured results next to a gold-only baseline on the same bars.
 * Settings: `trademax.goldIntermarket.v1`.
 */
import type { OrderflowApp } from '../app';
import { PriceGrid, type FootprintBar } from '../core/types';
import { fetchHistoryBars, hasHistory } from '../feeds/history';
import { autoRowSize, createFeed, normalizeSymbol } from '../feeds/registry';
import { dxyComponentsFor, dxyFor, GI_DEFAULTS, GI_INTRADAY_NOTE, GI_PRESETS, isGoldSymbol, runGoldIntermarket, silverFor, syntheticDxy, type GBar, type GiParams, type GiResult, type GiStats, type GiTrade } from '../indicators/goldIntermarket';
import { perfStats } from '../indicators/perfStats';
import { signalLine } from '../notify/rules';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { onSettingsChanged } from './settingsBus';

const KEY = 'trademax.goldIntermarket.v1';
interface Ui {
  on: boolean;
  p: GiParams;
  /** Overrides ('' = automatic). */
  silverSym: string;
  dxySym: string;
  alerts: boolean;
  showPanel: boolean;
  showTrades: boolean;
  showSmt: boolean;
}
const DEF: Ui = { on: false, p: { ...GI_DEFAULTS }, silverSym: '', dxySym: '', alerts: true, showPanel: true, showTrades: true, showSmt: true };

function load(): Ui {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Ui>;
    const s: Ui = { ...DEF, ...raw, p: { ...GI_DEFAULTS, ...(raw.p ?? {}) } };
    if (typeof s.silverSym !== 'string') s.silverSym = '';
    if (typeof s.dxySym !== 'string') s.dxySym = '';
    return s;
  } catch {
    return { ...DEF, p: { ...GI_DEFAULTS } };
  }
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const toG = (b: FootprintBar): GBar => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close });
const UP = '#26a69a';
const DN = '#ef5350';
const GOLD = '#f5c542';

interface Peer {
  key: string;
  silver: GBar[];
  dxy: GBar[];
  silverSym?: string;
  dxySym?: string;
  /** Component pairs used when DXY is synthetic. */
  dxyParts?: string[];
  inflight: boolean;
  lastTry: number;
  error?: string;
  ac?: AbortController;
}

export function mountGoldIntermarket(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = load();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };

  // ── Peers from the chart's feed ──
  let peer: Peer = { key: '', silver: [], dxy: [], inflight: false, lastTry: 0 };
  const fetchSym = async (kind: string, sym: string, tf: number, count: number, signal: AbortSignal): Promise<GBar[]> => {
    const feed = createFeed(kind, sym);
    if (!feed || !hasHistory(feed)) return [];
    const grid = new PriceGrid(autoRowSize(kind, normalizeSymbol(kind, sym)));
    const h = await fetchHistoryBars(feed, tf, grid, count, signal).catch(() => [] as FootprintBar[]);
    return h.map(toG);
  };
  const firstOf = async (kind: string, syms: string[], tf: number, count: number, signal: AbortSignal) => {
    for (const s of syms) {
      if (signal.aborted) break;
      const b = await fetchSym(kind, s, tf, count, signal);
      if (b.length > 50) return { sym: s, bars: b };
    }
    return undefined;
  };
  const peers = (count: number, lastClosed: number) => {
    const kind = app.feed?.feedKind;
    const sym = app.feed?.symbol ?? '';
    const tf = app.cfg.timeframeMs;
    const key = `${kind}|${sym}|${tf}|${S.silverSym}|${S.dxySym}`;
    if (!kind) return peer;
    if (peer.key !== key) {
      peer.ac?.abort();
      peer = { key, silver: [], dxy: [], inflight: false, lastTry: 0 };
    }
    const stale = !peer.silver.length || !peer.dxy.length || peer.silver[peer.silver.length - 1].t < lastClosed;
    const now = Date.now();
    if (stale && !peer.inflight && now - peer.lastTry > (peer.error ? 60_000 : 15_000)) {
      peer.inflight = true;
      peer.lastTry = now;
      const ac = new AbortController();
      peer.ac = ac;
      const cur = peer;
      const n = Math.min(5000, count + 10);
      void (async () => {
        try {
          const sv = await firstOf(kind, S.silverSym ? [S.silverSym] : silverFor(sym), tf, n, ac.signal);
          let dx = await firstOf(kind, S.dxySym ? [S.dxySym] : dxyFor(sym), tf, n, ac.signal);
          let parts: string[] | undefined;
          if (!dx && !S.dxySym) {
            const comp = dxyComponentsFor(sym);
            const got: Record<string, GBar[]> = {};
            for (const [k, s] of Object.entries(comp)) {
              if (ac.signal.aborted) return;
              const b = await fetchSym(kind, s, tf, n, ac.signal);
              if (b.length > 50) got[k] = b;
            }
            const syn = syntheticDxy(got, S.p.maxFill);
            if (syn.bars.length > 50 && got.EURUSD) {
              dx = { sym: `synthetic DXY (${syn.used.length}/6: ${syn.used.join(', ')})`, bars: syn.bars };
              parts = syn.used;
            }
          }
          if (ac.signal.aborted) return;
          cur.silver = sv?.bars ?? [];
          cur.silverSym = sv?.sym;
          cur.dxy = dx?.bars ?? [];
          cur.dxySym = dx?.sym;
          cur.dxyParts = parts;
          const miss = [!sv && `silver (${(S.silverSym ? [S.silverSym] : silverFor(sym)).join(' / ') || 'no symbol known — set one'})`, !dx && 'DXY (no index and no EURUSD on this feed — set a DXY symbol)'].filter(Boolean);
          cur.error = miss.length ? `not on this feed: ${miss.join('; ')}` : undefined;
        } catch (e) {
          if (!ac.signal.aborted) cur.error = e instanceof Error ? e.message : String(e);
        } finally {
          cur.inflight = false;
          cache = undefined;
          app.dirty = true;
          render();
        }
      })();
    }
    return peer;
  };

  // ── Engine ──
  let cache: { key: string; bars: FootprintBar[]; res: GiResult; closed: number } | undefined;
  let alerted: Set<string> | undefined;
  const result = () => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    if (all.length < 120) return undefined;
    const closed = all.length - 1;
    const lastClosed = all[closed - 1].start;
    const pr = peers(closed, lastClosed);
    if (!pr.silver.length || !pr.dxy.length) return undefined;
    const key = `${JSON.stringify(S.p)}|${app.feed?.symbol}|${closed}|${all[0].start}|${lastClosed}|${all[closed - 1].close}|${pr.silver.length}|${pr.dxy.length}|${pr.silver[pr.silver.length - 1].t}`;
    if (cache?.key === key) return cache;
    const first = !cache;
    const res = runGoldIntermarket(all.slice(0, closed).map(toG), pr.silver, pr.dxy, S.p);
    cache = { key, bars: all, res, closed };
    fireAlerts(res.trades, all, closed, first);
    queueMicrotask(render);
    return cache;
  };
  const fireAlerts = (trades: GiTrade[], bars: FootprintBar[], closed: number, first: boolean) => {
    alerted ??= new Set();
    for (const t of trades) {
      const id = `${bars[t.i]?.start}|${t.dir}`;
      if (alerted.has(id)) continue;
      alerted.add(id);
      if (first || !S.alerts || app.replaying || app.status.state !== 'live' || t.i < closed - 2) continue;
      app.pushEvent({ ts: Date.now(), level: 'signal', text: signalLine('Gold XAG·DXY', app.feed?.symbol ?? '', t.dir, t.entry, t.stop, t.target, t.why) });
    }
  };

  // ── Chart layer ──
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.on || tr.priceBased) return;
    const c = result();
    if (!c) return;
    draw(g, tr, c);
    drawPerfPanel(g, tr, 'gold-im', 'GOLD XAG·DXY', perfStats(c.res.trades.filter((t) => t.outcome !== 'open').map((t) => ({ dir: t.dir, r: t.r, win: t.r > 0 }))), {
      visible: () => S.on,
      empty: 'No closed trade on this history',
      extra: [['GOLD-ONLY BASELINE', `${c.res.baseline.stats.n} tr · ${fmtR(c.res.baseline.stats.netR)}`]],
    });
  };
  const fmtR = (r: number) => (Number.isFinite(r) ? `${r >= 0 ? '+' : ''}${r.toFixed(1)}R` : '—');

  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, c: NonNullable<typeof cache>) => {
    const { bars, res } = c;
    const li = bars.length - 1;
    const half = Math.max(2, (tr.barW ?? 8) / 2);
    const xOf = (i: number) => tr.tsToX(bars[Math.min(i, li)].start);
    const right = tr.plotRight;
    g.save();
    g.font = '10px sans-serif';
    if (S.showTrades)
      for (const t of res.trades) {
        const x0 = xOf(t.entryI);
        const x1 = t.exitI !== undefined ? xOf(t.exitI) : Math.min(right - 2, xOf(li) + half);
        if (x1 < 0 || x0 > right) continue;
        const col = t.dir === 1 ? UP : DN;
        const y = tr.pToY(t.entry);
        // Entry triangle.
        g.fillStyle = col;
        g.beginPath();
        if (t.dir === 1) (g.moveTo(x0, y + 2), g.lineTo(x0 - 5, y + 10), g.lineTo(x0 + 5, y + 10));
        else (g.moveTo(x0, y - 2), g.lineTo(x0 - 5, y - 10), g.lineTo(x0 + 5, y - 10));
        g.fill();
        if (t.outcome === 'open') {
          g.setLineDash([4, 3]);
          for (const [p, cl, lb] of [
            [t.stop, DN, 'STOP'],
            [t.target, UP, 'TARGET'],
            [t.entry, GOLD, 'ENTRY'],
          ] as Array<[number, string, string]>) {
            const yy = tr.pToY(p);
            g.strokeStyle = cl;
            g.beginPath();
            g.moveTo(x0, yy);
            g.lineTo(x1, yy);
            g.stroke();
            g.fillStyle = cl;
            g.fillText(`XAG·DXY ${lb} ${tr.fmtPrice ? tr.fmtPrice(p) : p.toFixed(2)}`, Math.max(x0, 4) + 4, yy - 3);
          }
          g.setLineDash([]);
        } else if (t.exit !== undefined) {
          const ye = tr.pToY(t.exit);
          g.strokeStyle = t.r > 0 ? UP : DN;
          g.globalAlpha = 0.6;
          g.beginPath();
          g.moveTo(x0, y);
          g.lineTo(x1, ye);
          g.stroke();
          g.globalAlpha = 1;
          g.fillStyle = t.r > 0 ? UP : DN;
          g.fillRect(x1 - 2, ye - 2, 4, 4);
        }
      }
    if (S.showSmt)
      res.points.forEach((p, i) => {
        if (!p?.smt) return;
        const b = bars[i];
        const x = xOf(i);
        if (x < 0 || x > right) return;
        const y = p.smt === 1 ? tr.pToY(b.low) + 12 : tr.pToY(b.high) - 12;
        g.fillStyle = p.smt === 1 ? UP : DN;
        g.fillText('SMT', x - 9, y);
      });
    if (S.showPanel) {
      const p = [...res.points].reverse().find(Boolean);
      if (p) {
        const rows: Array<[string, number]> = [
          ['Composite', p.composite],
          ['Dollar (DXY)', p.dollar],
          ['Silver', p.silver],
          ['Gold/Silver', p.ratio],
          ['Gold trend', p.trend],
        ];
        const x = 8;
        let y = (tr.priceTop ?? 0) + 8;
        const w = 196;
        g.fillStyle = 'rgba(20,23,31,.82)';
        g.fillRect(x, y, w, 16 + rows.length * 14 + 16);
        g.fillStyle = GOLD;
        g.fillText(`GOLD XAG·DXY  ${p.composite > S.p.entry ? 'BULL' : p.composite < -S.p.entry ? 'BEAR' : 'NEUTRAL'}`, x + 6, (y += 12));
        for (const [k, v] of rows) {
          y += 14;
          g.fillStyle = '#b2b5be';
          g.fillText(k, x + 6, y);
          const bw = 60;
          const cx = x + 120;
          g.fillStyle = 'rgba(255,255,255,.08)';
          g.fillRect(cx - bw / 2, y - 8, bw, 8);
          g.fillStyle = v >= 0 ? UP : DN;
          g.fillRect(v >= 0 ? cx : cx + (v * bw) / 2, y - 8, (Math.abs(v) * bw) / 2, 8);
          g.fillStyle = '#d1d4dc';
          g.fillText(v.toFixed(2), x + 158, y);
        }
        y += 14;
        g.fillStyle = '#8a93a6';
        g.fillText(`ρ(gold, DXY) ${Number.isFinite(p.corr) ? p.corr.toFixed(2) : '—'} · GSR ${Number.isFinite(p.gsr) ? p.gsr.toFixed(1) : '—'}`, x + 6, y);
      }
    }
    g.restore();
  };

  // ── Window ──
  const bodies = new Set<HTMLElement>();
  const statRow = (name: string, s: GiStats) =>
    `<tr><td>${esc(name)}</td><td>${s.n}</td><td>${Number.isFinite(s.win) ? `${(s.win * 100).toFixed(0)} %` : '—'}</td><td>${Number.isFinite(s.pf) ? (s.pf === Infinity ? '∞' : s.pf.toFixed(2)) : '—'}</td><td>${Number.isFinite(s.avgR) ? s.avgR.toFixed(2) : '—'}</td><td class="${s.netR >= 0 ? 'gim-up' : 'gim-dn'}">${fmtR(s.netR)}</td><td>${s.maxDdR.toFixed(1)}R</td></tr>`;
  const pnum = (k: keyof GiParams, label: string, step: string, title = '') => `<label class="gim-row"${title ? ` title="${esc(title)}"` : ''}><span>${esc(label)}</span><input type="number" step="${step}" min="0" data-gim="p.${k}" value="${S.p[k]}"></label>`;
  const chk = (k: keyof Ui, label: string) => `<label><input type="checkbox" data-gim="${k}" ${S[k] ? 'checked' : ''}> ${esc(label)}</label>`;
  /** The preset whose tuned values S.p currently matches ('' = custom). */
  const presetOf = () => GI_PRESETS.find((x) => Object.entries(x.p).every(([k, v]) => (S.p as unknown as Record<string, unknown>)[k] === v))?.id ?? '';
  const render = () => {
    if (!bodies.size) return;
    const sym = app.feed?.symbol ?? '';
    const c = S.on ? cache : undefined;
    const res = c?.res;
    const p = res ? [...res.points].reverse().find(Boolean) : undefined;
    const st = peer.inflight
      ? 'Loading silver and DXY from the chart feed…'
      : peer.error
        ? `⚠ ${peer.error}`
        : peer.silverSym && peer.dxySym
          ? `Silver: ${peer.silverSym} (${peer.silver.length} bars) · DXY: ${peer.dxySym} (${peer.dxy.length} bars)`
          : '';
    const recent = res
      ? res.trades
          .slice(-12)
          .reverse()
          .map((t) => `<tr><td>${new Date(c!.bars[t.entryI]?.start ?? 0).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</td><td class="${t.dir === 1 ? 'gim-up' : 'gim-dn'}">${t.dir === 1 ? 'Long' : 'Short'}</td><td>${t.entry.toFixed(2)}</td><td>${t.stop.toFixed(2)}</td><td>${t.target.toFixed(2)}</td><td class="${t.r >= 0 ? 'gim-up' : 'gim-dn'}">${t.outcome === 'open' ? `open ${fmtR(t.r)}` : fmtR(t.r)}</td><td>${esc(t.why)} · ${t.outcome}</td></tr>`)
          .join('')
      : '';
    const html = `<div class="gim-win">
<div class="gim-row"><label><input type="checkbox" data-gim="on" ${S.on ? 'checked' : ''}> Show on the chart</label>${chk('alerts', 'Alerts')}</div>
${isGoldSymbol(sym) ? '' : `<div class="gim-warn">The chart shows ${esc(sym || 'no symbol')}: open a gold chart (XAUUSD, frxXAUUSD, XAU_USD, GC, GLD, xyz:GOLD …).</div>`}
<div class="gim-note">Gold traded from its drivers: a <b>weaker dollar</b> (DXY momentum, counted only while gold and DXY are actually moving inversely), <b>silver</b> momentum (the higher-beta metal often turns first), a <b>falling gold/silver ratio</b> (broad metals bid) and gold's own trend. Entries when the composite crosses ±${S.p.entry} with the trend, or on an <b>SMT</b> — gold sweeps a ${S.p.smtLook}-bar low / high that silver and DXY do not confirm. Stop ${S.p.stopAtr} × ATR, target 1:${S.p.rr}, exit early on a composite flip.</div>
<div class="gim-note">${esc(st)}</div>
${
  p
    ? `<div class="gim-h">NOW</div><table class="gim-t"><tr><th>Factor</th><th>Score</th><th>Weight</th></tr>${(
        [
          ['Composite', p.composite, ''],
          ['Dollar (DXY momentum, inverse)', p.dollar, `${S.p.wDollar} × ${Number.isFinite(p.corr) ? Math.min(1, Math.max(0, -p.corr / 0.5)).toFixed(2) : '0'} (ρ ${Number.isFinite(p.corr) ? p.corr.toFixed(2) : '—'})`],
          ['Silver momentum', p.silver, String(S.p.wSilver)],
          [`Gold/silver ratio ${p.gsr.toFixed(1)} (falling = bull)`, p.ratio, String(S.p.wRatio)],
          ['Gold trend (EMA spread / ATR)', p.trend, String(S.p.wTrend)],
        ] as Array<[string, number, string]>
      )
        .map(([k, v, w]) => `<tr><td>${esc(k)}</td><td class="${v >= 0 ? 'gim-up' : 'gim-dn'}">${v.toFixed(2)}</td><td>${esc(w)}</td></tr>`)
        .join('')}</table>${p.smt ? `<div class="${p.smt === 1 ? 'gim-up' : 'gim-dn'}">SMT ${p.smt === 1 ? 'bullish' : 'bearish'} on the last closed bar</div>` : ''}`
    : ''
}
${
  res
    ? `<div class="gim-h">RESULTS · loaded history (${c!.closed} bars, ${(res.coverage * 100).toFixed(0)} % with silver + DXY, ${S.p.costPct} % cost per round trip)</div>
<table class="gim-t"><tr><th>Rules</th><th>Trades</th><th>Win</th><th>PF</th><th>Avg R</th><th>Net</th><th>Max DD</th></tr>${statRow('Gold XAG·DXY (intermarket)', res.stats)}${statRow('Gold-only baseline (trend alone)', res.baseline.stats)}</table>
<div class="gim-note">${res.stats.n < 30 ? 'Fewer than 30 trades: too few to judge — load more history or use a lower timeframe. ' : ''}The baseline uses the same entries, stops and exits with the trend factor only: the gap between the two rows is what silver and DXY add on this market and timeframe.</div>
${recent ? `<table class="gim-t"><tr><th>Entry</th><th>Side</th><th>Price</th><th>Stop</th><th>Target</th><th>Result</th><th>Why</th></tr>${recent}</table>` : ''}`
    : `<div class="gim-note">${S.on ? 'Waiting for gold history (≥ 120 bars) and the silver / DXY candles.' : 'Tick “Show on the chart” to run it on the current chart.'}</div>`
}
<div class="gim-h">MARKETS (blank = automatic)</div>
<div class="gim-grid"><label class="gim-row"><span>Silver symbol</span><input type="text" data-gim="silverSym" value="${esc(S.silverSym)}" placeholder="${esc(silverFor(sym)[0] ?? 'XAGUSD')}"></label><label class="gim-row"><span>DXY symbol</span><input type="text" data-gim="dxySym" value="${esc(S.dxySym)}" placeholder="${esc(dxyFor(sym)[0] ?? 'synthetic')}"></label></div>
<div class="gim-h">PRESET</div>
<label class="gim-row"><span>Tuned settings</span><select data-gim="preset"><option value="">— custom —</option>${GI_PRESETS.map((x) => `<option value="${x.id}"${presetOf() === x.id ? ' selected' : ''}>${esc(x.label)}</option>`).join('')}</select></label>
${(() => {
  const pr = GI_PRESETS.find((x) => x.id === presetOf());
  return pr ? `<div class="gim-note">${esc(pr.evidence)}</div>` : '<div class="gim-note">Custom settings: not walk-forward tested.</div>';
})()}
${app.cfg.timeframeMs < 4 * 3_600_000 ? `<div class="gim-warn">${esc(GI_INTRADAY_NOTE)}</div>` : ''}
<div class="gim-h">RULES</div>
<div class="gim-grid">${pnum('entry', 'Entry threshold (0–1)', '0.05')}${pnum('stopAtr', 'Stop × ATR', '0.1')}${pnum('rr', 'Target R:R', '0.25')}${pnum('maxHold', 'Max bars in trade', '1')}${pnum('emaFast', 'EMA fast', '1')}${pnum('emaSlow', 'EMA slow', '1')}${pnum('momLen', 'Momentum look-back', '1')}${pnum('corrLen', 'Correlation window', '1')}${pnum('smtLook', 'SMT look-back', '1')}${pnum('atrLen', 'ATR length', '1')}${pnum('costPct', 'Cost per round trip %', '0.001')}${pnum('maxFill', 'Carry peer bars (max)', '1', 'A missing silver / DXY bar is carried forward at most this many bars')}</div>
<div class="gim-h">WEIGHTS</div>
<div class="gim-grid">${pnum('wDollar', 'Dollar', '0.05')}${pnum('wSilver', 'Silver', '0.05')}${pnum('wRatio', 'Gold/silver ratio', '0.05')}${pnum('wTrend', 'Gold trend', '0.05')}</div>
<div class="gim-row gim-chips"><label><input type="checkbox" data-gim="p.useSmt" ${S.p.useSmt ? 'checked' : ''}> SMT entries</label>${chk('showTrades', 'Trades')}${chk('showSmt', 'SMT marks')}${chk('showPanel', 'Factor panel')}</div>
${perfPanelSettingsHtml('gold-im')}
<div class="gim-note">Entries fill at the next bar's open; a stop and a target on one bar count as the stop. Synthetic DXY: ICE weights on the feed's EURUSD, USDJPY, GBPUSD, USDCAD, USDSEK, USDCHF (missing pairs rescaled; bar highs / lows are open / close only). Signals only — results are on the loaded history, not a forecast.</div></div>`;
    for (const b of bodies) b.innerHTML = html;
  };
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const k = el.dataset.gim;
    if (!k) return;
    if (k === 'preset') {
      const pr = GI_PRESETS.find((x) => x.id === el.value);
      if (!pr) return;
      Object.assign(S.p, pr.p);
    } else if (k.startsWith('p.')) {
      const pk = k.slice(2) as keyof GiParams;
      const O = S.p as unknown as Record<string, unknown>;
      if (el.type === 'checkbox') O[pk] = el.checked;
      else {
        const v = Number(el.value);
        if (!Number.isFinite(v) || v < 0) return;
        O[pk] = ['emaFast', 'emaSlow', 'momLen', 'corrLen', 'smtLook', 'atrLen', 'maxHold', 'maxFill'].includes(pk) ? Math.max(1, Math.round(v)) : v;
      }
    } else if (k === 'silverSym' || k === 'dxySym') S[k] = el.value.trim();
    else if (el.type === 'checkbox') (S as unknown as Record<string, unknown>)[k] = el.checked;
    save();
    cache = undefined;
    btn?.classList.toggle('dol-on', S.on);
    app.dirty = true;
    render();
  };
  if (!document.getElementById('gim-style')) {
    const stl = document.createElement('style');
    stl.id = 'gim-style';
    stl.textContent = `.gim-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:400px;max-width:680px}
.gim-row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.gim-row input[type=number]{width:80px}
.gim-row input[type=text]{width:130px}
.gim-chips{justify-content:flex-start;gap:4px 12px}
.gim-grid{display:grid;grid-template-columns:1fr 1fr;gap:4px 16px}
.gim-h{font-weight:700;margin-top:6px;font-size:11px;letter-spacing:.04em;color:var(--muted,#8a93a6)}
.gim-note{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.gim-warn{color:#f5c542;font-size:11px}
.gim-t{border-collapse:collapse;width:100%;font-size:11px}
.gim-t th,.gim-t td{padding:2px 6px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06);white-space:nowrap}
.gim-t th:first-child,.gim-t td:first-child,.gim-t td:last-child{text-align:left}
.gim-up{color:#26a69a}.gim-dn{color:#ef5350}`;
    document.head.append(stl);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'gold-intermarket',
        title: 'Gold XAG·DXY — gold from silver and the dollar index',
        build: (body: HTMLElement) => {
          bodies.add(body);
          render();
          body.addEventListener('change', onWin);
          return () => {
            bodies.delete(body);
            body.removeEventListener('change', onWin);
          };
        },
      },
    }),
  );
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'gold-intermarket' } }));

  let btn: HTMLButtonElement | null = null;
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="goldImBtn" title="Gold from silver and the dollar index (DXY): intermarket composite, SMT, measured vs a gold-only baseline. Right-click: settings."><span>🥇</span>Gold XAG·DXY</button></div>' +
      '<div class="rcap">Gold intermarket</div>';
    pane.append(group);
    btn = group.querySelector('#goldImBtn');
    btn?.addEventListener('click', () => {
      S.on = !S.on;
      save();
      cache = undefined;
      app.dirty = true;
      btn?.classList.toggle('dol-on', S.on);
      render();
      if (S.on) open();
    });
    btn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    btn?.classList.toggle('dol-on', S.on);
  }
  registerPerfPanel('gold-im', { label: 'Gold XAG·DXY', defPos: 'Bottom Right', redraw: () => (app.dirty = true) });
  registerChartLayer('gold-intermarket', {
    label: 'Gold XAG·DXY',
    isOn: () => S.on,
    off: () => {
      S.on = false;
      save();
      cache = undefined;
      btn?.classList.remove('dol-on');
      app.dirty = true;
      render();
    },
  });
  onSettingsChanged(KEY, () => {
    Object.assign(S, load());
    cache = undefined;
    btn?.classList.toggle('dol-on', S.on);
    app.dirty = true;
    render();
  });
}
