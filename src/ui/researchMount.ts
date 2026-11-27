/**
 * RESEARCH ribbon group (Indicators & Strategies): three papers built in.
 *  - Global FX vol  — Menkhoff, Sarno, Schmeling & Schrimpf (CTVOL): σ^FX across the forex pairs, the AR(1) shock,
 *                     its regime quartile, each currency's volatility beta and the beta-sort back-test (window).
 *  - HAR vol        — Djanga, Cucuringu & Zhang (SSRN 5048674): HAR realised-vol forecast pane (library 'harVol').
 *  - 151 Strategies — Kakushadze & Serur (SSRN 3247865): the technical rules on the chart with trades and results.
 *  - Factor scan    — the book's stock factors ranked across the current venue's symbols.
 * Nothing places orders.
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { PriceGrid } from '../core/types';
import { fetchHistoryBars } from '../feeds/history';
import { createFeed } from '../feeds/registry';
import { fetchSymbols } from '../feeds/symbols';
import { GfvResult, gfvLeg, globalFxVol, GfvSeries } from '../indicators/globalFxVol';
import type { IndicatorManager } from '../indicators/manager';
import { FACTOR_NOTES, FactorRow, factors151, FactorSeries, run151, S151Bars, S151Params, S151Result, S151Rule, S151_DEFAULTS, S151_RULES } from '../indicators/strategies151';
import type { ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { TIMEFRAMES } from '../core/timeframes';
import { FACTOR_SCAN_SHOW, loadShow, saveShow, showSelectHtml, showsRow, validShow } from './scanShowSets';

const KEY = 'trademax.research.v1';

interface RsUi {
  s151: boolean;
  rule: S151Rule;
  p: S151Params;
  gfvTf: number;
  gfvBars: number;
  gfvMax: number;
  gfvGroup: 'month' | 'bars';
  gfvWin: number;
  facTf: number;
  facMax: number;
}
const DEFAULTS: RsUi = { s151: false, rule: 'ma2', p: { ...S151_DEFAULTS }, gfvTf: 86_400_000, gfvBars: 1500, gfvMax: 20, gfvGroup: 'month', gfvWin: 21, facTf: 86_400_000, facMax: 30 };

const TFS = TIMEFRAMES; // every timeframe, 1s … 1M (core/timeframes)
const tfLabel = (ms: number) => TFS.find(([v]) => v === ms)?.[1] ?? `${Math.round(ms / 60_000)}m`;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const fx = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : '–');
const pc = (v: number, d = 2) => (Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(d)} %` : '–');

/** Numeric parameters shown per 151 rule. */
const RULE_PARAMS: Record<S151Rule, Array<[keyof S151Params, string]>> = {
  ma1: [['ma1', 'SMA length T']],
  ma2: [['fast', 'Fast T′'], ['slow', 'Slow T'], ['stopPct', 'Stop-loss % (0 = off)']],
  ma3: [['t1', 'T1'], ['t2', 'T2'], ['t3', 'T3']],
  pivot: [],
  channel: [['chanLen', 'Channel T']],
  ibs: [['ibsLo', 'Long below'], ['ibsHi', 'Short above']],
  knn: [['knnHold', 'Hold T bars'], ['knnF1', 'Return look-back'], ['knnF2', 'Vol look-back'], ['knnF3', 'MA look-back'], ['knnTrain', 'Training T*'], ['knnZ', 'Threshold z']],
  hp: [['hpLambda', 'λ'], ['hpWin', 'Window'], ['fast', 'Fast MA'], ['slow', 'Slow MA']],
};

export function mountResearch(ctx: { app: OrderflowApp; chart: ChartView; indicators: IndicatorManager }): void {
  const { app, chart, indicators } = ctx;
  const S: RsUi = (() => {
    try {
      const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<RsUi>;
      return { ...DEFAULTS, ...raw, p: { ...S151_DEFAULTS, ...(raw.p ?? {}) } };
    } catch {
      return { ...DEFAULTS, p: { ...S151_DEFAULTS } };
    }
  })();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const kindNow = () => app.feed?.feedKind ?? (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? 'deriv';

  // ── 151 Strategies: chart layer + results window ──
  let cache: { key: string; bars: S151Bars; res: S151Result } | undefined;
  const result151 = () => {
    // Key from the raw bars (no copy per frame); the bars are only copied when the cache misses.
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    const nClosed = all.length - 1;
    if (nClosed < 30) return undefined;
    const last = all[nClosed - 1];
    const key = `${S.rule}|${JSON.stringify(S.p)}|${app.feed?.symbol ?? ''}|${nClosed}|${all[0].start}|${last.start}|${last.close}`;
    if (cache?.key === key) return cache;
    const src = all.slice(Math.max(0, nClosed - 3000), nClosed);
    const bars: S151Bars = {
      time: src.map((b) => b.start),
      open: src.map((b) => b.open),
      high: src.map((b) => b.high),
      low: src.map((b) => b.low),
      close: src.map((b) => b.close),
    };
    cache = { key, bars, res: run151(S.rule, bars, S.p) };
    queueMicrotask(render151);
    return cache;
  };
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.s151 || tr.priceBased) return;
    const cs = result151();
    if (!cs) return;
    const { bars, res } = cs;
    const top = tr.priceTop ?? 0;
    g.save();
    g.beginPath();
    g.rect(0, top, tr.plotRight, tr.priceBottom - top);
    g.clip();
    const x0 = -20, x1 = tr.plotRight + 20;
    for (const ln of res.lines) {
      g.strokeStyle = ln.color;
      g.lineWidth = 1.4;
      g.beginPath();
      let pen = false;
      for (let i = 0; i < bars.time.length; i++) {
        const v = ln.values[i];
        const x = tr.tsToX(bars.time[i]);
        if (!Number.isFinite(v) || x < x0 || x > x1) {
          pen = false;
          continue;
        }
        const y = tr.pToY(v);
        if (pen) g.lineTo(x, y);
        else g.moveTo(x, y);
        pen = true;
      }
      g.stroke();
    }
    // Trades: entry triangles, exit crosses, dotted link coloured by result.
    g.font = '10px Inter, system-ui, sans-serif';
    for (const t of res.trades) {
      const xa = tr.tsToX(bars.time[t.entry]), xb = tr.tsToX(bars.time[t.exit]);
      if (xb < x0 || xa > x1) continue;
      const ya = tr.pToY(t.entryPrice), yb = tr.pToY(t.exitPrice);
      const col = t.side === 1 ? '#26a69a' : '#ef5350';
      g.strokeStyle = t.ret >= 0 ? 'rgba(38,166,154,.7)' : 'rgba(239,83,80,.7)';
      g.setLineDash([3, 3]);
      g.beginPath();
      g.moveTo(xa, ya);
      g.lineTo(xb, yb);
      g.stroke();
      g.setLineDash([]);
      g.fillStyle = col;
      g.beginPath();
      const s = t.side === 1 ? 1 : -1;
      g.moveTo(xa, ya + 4 * s);
      g.lineTo(xa - 5, ya + 12 * s);
      g.lineTo(xa + 5, ya + 12 * s);
      g.closePath();
      g.fill();
      if (!t.open) {
        g.strokeStyle = '#cfd6e4';
        g.beginPath();
        g.moveTo(xb - 3, yb - 3);
        g.lineTo(xb + 3, yb + 3);
        g.moveTo(xb + 3, yb - 3);
        g.lineTo(xb - 3, yb + 3);
        g.stroke();
      }
    }
    // Card.
    const st = res.stats;
    const name = S151_RULES.find((r) => r.id === S.rule)?.name ?? S.rule;
    const lines = [`151 Strategies · ${name}`, `${st.trades} trades · win ${fx(st.winRate, 0)} % · avg ${pc(st.avg)}`, `total ${pc(st.total)} · max DD ${fx(st.maxDD, 1)} % · in market ${fx(st.exposure, 0)} %`, 'gross, no costs'];
    const w = Math.max(...lines.map((l) => g.measureText(l).width)) + 14;
    const cx = 10, cy = top + 10;
    g.fillStyle = 'rgba(10,12,19,.82)';
    g.strokeStyle = 'rgba(255,255,255,.12)';
    g.beginPath();
    g.roundRect?.(cx, cy, w, lines.length * 14 + 8, 6);
    g.fill();
    g.stroke();
    lines.forEach((l, i) => {
      g.fillStyle = i === 0 ? '#eef1f6' : i === 3 ? '#8a93a6' : '#cfd6e4';
      g.fillText(l, cx + 7, cy + 15 + i * 14);
    });
    g.restore();
  };

  const b151 = new Set<HTMLElement>();
  const render151 = () => {
    if (!b151.size) return;
    const cs = S.s151 ? result151() : undefined;
    const ps = RULE_PARAMS[S.rule]
      .map(([k, label]) => `<label class="rsr-row">${esc(label)}<input type="number" step="any" data-rsr-p="${k}" value="${S.p[k]}"></label>`)
      .join('');
    const st = cs?.res.stats;
    const recent = (cs?.res.trades ?? []).slice(-12).reverse();
    const html = `<div class="rsr-win">
<label class="rsr-row"><span><input type="checkbox" data-rsr="s151" ${S.s151 ? 'checked' : ''}> Show on the chart</span></label>
<label class="rsr-row">Rule<select data-rsr="rule">${S151_RULES.map((r) => `<option value="${r.id}" ${r.id === S.rule ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}</select></label>
${S.rule === 'channel' ? `<label class="rsr-row">Mode<select data-rsr="chanMode"><option value="fade" ${S.p.chanMode === 'fade' ? 'selected' : ''}>Fade the bands (book)</option><option value="breakout" ${S.p.chanMode === 'breakout' ? 'selected' : ''}>Breakout</option></select></label>` : ''}
${ps}
${
  st
    ? `<div class="rsr-h">Results on ${cs!.bars.time.length} closed bars</div>
<div class="rsr-grid"><span>Trades</span><b>${st.trades}</b><span>Win rate</span><b>${fx(st.winRate, 1)} %</b><span>Average</span><b>${pc(st.avg)}</b><span>Total</span><b>${pc(st.total)}</b><span>Max drawdown</span><b>${fx(st.maxDD, 1)} %</b><span>In market</span><b>${fx(st.exposure, 0)} %</b></div>
<div class="rsr-h">Latest trades</div>
<table class="rsr-t"><tr><th>Side</th><th>Entry</th><th>Exit</th><th>Return</th></tr>${recent
        .map((t) => `<tr><td>${t.side === 1 ? 'Long' : 'Short'}</td><td>${fx(t.entryPrice, 5)}</td><td>${t.open ? 'open' : fx(t.exitPrice, 5)}</td><td class="${t.ret >= 0 ? 'rsr-up' : 'rsr-dn'}">${pc(t.ret)}</td></tr>`)
        .join('')}</table>`
    : `<div class="rsr-note">${S.s151 ? 'Connect a chart with at least 30 closed bars.' : 'Tick “Show on the chart” to run the rule on the current chart.'}</div>`
}
<div class="rsr-note">Kakushadze &amp; Serur, <i>151 Trading Strategies</i>: the book gives the rules, not performance. Results are gross (no costs or slippage), decided on a bar's close and held from the next bar. Paper trading only.</div></div>`;
    for (const b of b151) b.innerHTML = html;
  };
  const on151 = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const k = el.dataset.rsr;
    if (k === 's151') S.s151 = el.checked;
    else if (k === 'rule') S.rule = el.value as S151Rule;
    else if (k === 'chanMode') S.p.chanMode = el.value as S151Params['chanMode'];
    const pk = el.dataset.rsrP as keyof S151Params | undefined;
    if (pk) {
      const v = Number(el.value);
      if (Number.isFinite(v) && v >= 0) (S.p as unknown as Record<string, number>)[pk] = v;
    }
    save();
    cache = undefined;
    btn151?.classList.toggle('rsr-on', S.s151);
    app.dirty = true;
    render151();
  };

  // ── Global FX vol window ──
  const bGfv = new Set<HTMLElement>();
  let gfv: GfvResult | undefined;
  let gfvMsg = 'Press Run to load the forex pairs.';
  let gfvRun: AbortController | undefined;
  const loadMany = async (kind: string, symbols: string[], tf: number, count: number, ac: AbortController, onProgress: (done: number) => void) => {
    const out: Array<{ symbol: string; fp: FootprintBar[] }> = [];
    let next = 0, done = 0;
    const grid = new PriceGrid(1);
    const worker = async () => {
      while (!ac.signal.aborted && next < symbols.length) {
        const sym = symbols[next++];
        try {
          const feed = createFeed(kind, sym);
          if (feed) {
            const fp = (await fetchHistoryBars(feed, tf, grid, count, ac.signal)) as FootprintBar[];
            if (fp.length > 30) out.push({ symbol: sym, fp: fp.slice(0, -1) });
          }
        } catch {
          /* skip symbols without data */
        }
        onProgress(++done);
        await new Promise((r) => setTimeout(r, 120));
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    return out;
  };
  const runGfv = async () => {
    gfvRun?.abort();
    const ac = new AbortController();
    gfvRun = ac;
    gfv = undefined;
    gfvMsg = 'Loading symbols…';
    renderGfv();
    try {
      const kind = kindNow();
      const list = await fetchSymbols(kind);
      const fxSyms = list.symbols
        .filter((s) => /^frx/i.test(s.symbol) || s.market === 'forex' || !!gfvLeg(s.symbol))
        .filter((s) => /^(frx)?[A-Z]{6}$/i.test(s.symbol.replace(/[^A-Za-z]/g, '')))
        // Currencies only: metals (XAU, XAG, XPT, XPD) and crypto are not in the paper's σ^FX.
        .filter((s) => !/XA[UG]|XP[TD]|BTC|ETH/i.test(s.symbol) && (!s.market || /forex|fx|currenc/i.test(s.market)))
        .map((s) => s.symbol);
      // Prefer the USD legs (they carry betas); crosses still feed σ.
      fxSyms.sort((a, b) => Number(!!gfvLeg(b)) - Number(!!gfvLeg(a)));
      const pick = fxSyms.slice(0, S.gfvMax);
      if (pick.length < 3) {
        gfvMsg = `Need at least 3 forex pairs on this venue (${kind}); found ${pick.length}. Switch the feed to Deriv and run again.`;
        renderGfv();
        return;
      }
      const data = await loadMany(kind, pick, S.gfvTf, S.gfvBars, ac, (d) => {
        gfvMsg = `Loading ${d}/${pick.length} pairs…`;
        renderGfv();
      });
      if (ac.signal.aborted) return;
      const series: GfvSeries[] = data.map(({ symbol, fp }) => ({ symbol, t: fp.map((b) => b.start), c: fp.map((b) => b.close) }));
      gfv = globalFxVol(series, { group: S.gfvGroup, win: S.gfvWin });
      const nb = Math.max(...series.map((x) => x.t.length));
      gfvMsg = `${series.length} pairs · ${tfLabel(S.gfvTf)} · ${nb} bars · ${gfv.periods.length} periods`;
      if (gfv.periods.length < 50)
        gfvMsg += ` — this venue returned only ${nb} bars per pair, too few ${S.gfvGroup === 'month' ? 'months' : 'periods'} for betas. Try Periods = “Blocks of N bars” (e.g. 4h with N = 6 = daily periods).`;
    } catch (e) {
      gfvMsg = `Failed: ${String((e as Error)?.message ?? e).slice(0, 80)}`;
    }
    if (gfvRun === ac) gfvRun = undefined;
    renderGfv();
  };
  const QCOL = ['#5d6475', '#26a69a', '#8bc34a', '#f2a93b', '#ef5350'];
  const QNAME = ['n/a', 'Q1 calm', 'Q2', 'Q3', 'Q4 vol shock'];
  const sparkSvg = (vals: number[], qs: number[], bars: boolean) => {
    const W = 420, H = 70;
    const ok = vals.map((v, i) => ({ v, i })).filter((x) => Number.isFinite(x.v));
    if (ok.length < 2) return '';
    const lo = Math.min(0, ...ok.map((x) => x.v)), hi = Math.max(...ok.map((x) => x.v));
    const y = (v: number) => H - 4 - ((v - lo) / (hi - lo || 1)) * (H - 8);
    const step = W / vals.length;
    if (bars)
      return `<svg viewBox="0 0 ${W} ${H}" class="rsr-svg">${ok
        .map((x) => `<rect x="${(x.i * step).toFixed(1)}" y="${Math.min(y(x.v), y(0)).toFixed(1)}" width="${Math.max(1, step - 1).toFixed(1)}" height="${Math.abs(y(x.v) - y(0)).toFixed(1)}" fill="${QCOL[qs[x.i] ?? 0]}"/>`)
        .join('')}<line x1="0" x2="${W}" y1="${y(0)}" y2="${y(0)}" stroke="#5d6475" stroke-width=".5"/></svg>`;
    return `<svg viewBox="0 0 ${W} ${H}" class="rsr-svg"><polyline fill="none" stroke="#4fc3f7" stroke-width="1.5" points="${ok.map((x) => `${(x.i * step + step / 2).toFixed(1)},${y(x.v).toFixed(1)}`).join(' ')}"/></svg>`;
  };
  const renderGfv = () => {
    if (!bGfv.size) return;
    const opt = (v: number, cur: number, l: string) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${l}</option>`;
    let body = '';
    if (gfv && gfv.periods.length) {
      const P = gfv.periods;
      const last = P[P.length - 1];
      const tail = P.slice(-72);
      body = `<div class="rsr-h">Regime now</div>
<div class="rsr-badge" style="border-color:${QCOL[last.quartile]}"><b style="color:${QCOL[last.quartile]}">${QNAME[last.quartile]}</b> · σ ${fx(last.sigma * 1e4, 1)} bp per bar · shock ${fx(last.dSigma * 1e4, 2)} bp · ${new Date(last.t).toISOString().slice(0, 10)}</div>
<div class="rsr-note">Paper (Fig. 2): carry earned ≈ +12–15 % p.a. in shock quartiles 1–3 and ≈ −9 % p.a. in the top quartile. That is measured in the same month, not a forecast.</div>
<div class="rsr-h">Global FX volatility σ (last ${tail.length} periods)</div>${sparkSvg(tail.map((p) => p.sigma), tail.map((p) => p.quartile), false)}
<div class="rsr-h">Volatility shocks Δσ by quartile</div>${sparkSvg(tail.map((p) => p.dSigma), tail.map((p) => p.quartile), true)}
<div class="rsr-h">Volatility betas (rolling 36 periods)</div>
<div class="rsr-note">Beta of each currency's return (held vs USD) on the volatility shock. Low or negative beta means it falls when volatility jumps: exposed, and the paper's long side. High beta means it rises: a hedge, and the short side.</div>
${
  gfv.betas.length
    ? `<table class="rsr-t"><tr><th>Ccy</th><th>Pair</th><th>Beta</th><th>t</th><th>Quintile</th><th>Mean/period</th></tr>${gfv.betas
        .map((b) => `<tr><td><b>${esc(b.ccy)}</b></td><td>${esc(b.symbol)}</td><td>${fx(b.beta, 3)}</td><td>${fx(b.tstat, 2)}</td><td>${b.quintile === 1 ? 'Q1 · exposed (long)' : b.quintile === 5 ? 'Q5 · hedge (short)' : `Q${b.quintile}`}</td><td>${pc(b.meanRet)}</td></tr>`)
        .join('')}</table>`
    : '<div class="rsr-note">Not enough periods for betas yet (needs ≥ 18 with returns). Load more history or use smaller periods.</div>'
}
<div class="rsr-h">Beta sort: long Q1 / short Q5</div>
<div class="rsr-grid"><span>Periods</span><b>${gfv.sort.ret.length}</b><span>Mean / period</span><b>${pc(gfv.sort.mean * 100)}</b><span>Annualised</span><b>${pc(gfv.sort.annual * 100)}</b><span>t-stat</span><b>${fx(gfv.sort.tstat, 2)}</b></div>
<div class="rsr-note">Paper: ≈ 4.1 % p.a., t = 1.91, which is marginal. Spot returns stand in for forward-implied excess returns (no carry), and the AR(1) is fit on past periods only.</div>`;
    }
    const html = `<div class="rsr-win">
<div class="rsr-row">Timeframe<select data-gf="tf">${TFS.map(([v, l]) => opt(v, S.gfvTf, l)).join('')}</select></div>
<div class="rsr-row">History bars<input type="number" data-gf="bars" value="${S.gfvBars}" min="200" max="5000" step="100"></div>
<div class="rsr-row">Max pairs<input type="number" data-gf="max" value="${S.gfvMax}" min="3" max="60"></div>
<div class="rsr-row">Periods<select data-gf="group"><option value="month" ${S.gfvGroup === 'month' ? 'selected' : ''}>Calendar months (paper)</option><option value="bars" ${S.gfvGroup === 'bars' ? 'selected' : ''}>Blocks of N bars</option></select></div>
${S.gfvGroup === 'bars' ? `<div class="rsr-row">N bars per period<input type="number" data-gf="win" value="${S.gfvWin}" min="2" max="500"></div>` : ''}
<div class="rsr-row"><button data-gf="run">${gfvRun ? 'Stop' : 'Run'}</button><span class="rsr-note">${esc(gfvMsg)}</span></div>
${body}
<div class="rsr-note">Menkhoff, Sarno, Schmeling &amp; Schrimpf, “Carry Trades and Global FX Volatility”: σ = the average over days of the cross-sectional mean |daily log return|; the shock is the AR(1) innovation. Nothing is traded.</div></div>`;
    for (const b of bGfv) b.innerHTML = html;
  };
  const onGfv = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const k = el.closest<HTMLElement>('[data-gf]')?.dataset.gf;
    if (!k) return;
    if (e.type === 'click') {
      if (k !== 'run') return;
      if (gfvRun) {
        gfvRun.abort();
        gfvRun = undefined;
        gfvMsg = 'Stopped.';
        renderGfv();
      } else void runGfv();
      return;
    }
    const v = Number(el.value);
    if (k === 'tf') S.gfvTf = v;
    else if (k === 'bars' && v >= 100) S.gfvBars = Math.min(5000, v);
    else if (k === 'max' && v >= 3) S.gfvMax = Math.min(60, v);
    else if (k === 'group') S.gfvGroup = el.value as RsUi['gfvGroup'];
    else if (k === 'win' && v >= 2) S.gfvWin = v;
    save();
    renderGfv();
  };

  // ── Factor scan window ──
  const bFac = new Set<HTMLElement>();
  let facRows: FactorRow[] = [];
  let facMsg = 'Press Scan to rank the current venue’s symbols.';
  let facRun: AbortController | undefined;
  let facKind = '';
  // "Show" display filter (decile / side; remembered).
  let facShow = validShow(FACTOR_SCAN_SHOW, loadShow('factors'));
  const runFac = async () => {
    facRun?.abort();
    const ac = new AbortController();
    facRun = ac;
    facRows = [];
    facMsg = 'Loading symbols…';
    renderFac();
    try {
      facKind = kindNow();
      const list = await fetchSymbols(facKind);
      const pick = list.symbols.slice(0, S.facMax).map((s) => s.symbol);
      const data = await loadMany(facKind, pick, S.facTf, 400, ac, (d) => {
        facMsg = `Loading ${d}/${pick.length}…`;
        renderFac();
      });
      if (ac.signal.aborted) return;
      const series: FactorSeries[] = data.map(({ symbol, fp }) => ({
        symbol,
        bars: { time: fp.map((b) => b.start), open: fp.map((b) => b.open), high: fp.map((b) => b.high), low: fp.map((b) => b.low), close: fp.map((b) => b.close), volume: fp.map((b) => b.volume) },
      }));
      facRows = factors151(series);
      facMsg = `${series.length} symbols · ${tfLabel(S.facTf)} · ${pick.length - series.length} without data`;
    } catch (e) {
      facMsg = `Failed: ${String((e as Error)?.message ?? e).slice(0, 80)}`;
    }
    if (facRun === ac) facRun = undefined;
    renderFac();
  };
  const renderFac = () => {
    if (!bFac.size) return;
    const opt = (v: number, cur: number, l: string) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${l}</option>`;
    const cell = (v: number, d = 2, pct = false) => `<td class="${v > 0 ? 'rsr-up' : v < 0 ? 'rsr-dn' : ''}">${pct ? pc(v, d) : fx(v, d)}</td>`;
    const html = `<div class="rsr-win rsr-wide">
<div class="rsr-row">Timeframe<select data-fc="tf">${TFS.map(([v, l]) => opt(v, S.facTf, l)).join('')}</select>
Max symbols<input type="number" data-fc="max" value="${S.facMax}" min="5" max="150">
${showSelectHtml('fc', FACTOR_SCAN_SHOW, facShow, 'Every symbol')}
<button data-fc="run">${facRun ? 'Stop' : 'Scan'}</button></div>
<div class="rsr-note">${esc(facMsg)}</div>
${
  facRows.length
    ? `<table class="rsr-t"><tr><th>Symbol</th><th title="Composite of demeaned ranks, −1 … +1">Score</th><th>Decile</th><th title="${esc(FACTOR_NOTES.mom)}">Mom</th><th title="${esc(FACTOR_NOTES.riskAdjMom)}">Risk-adj</th><th title="${esc(FACTOR_NOTES.vol)}">Vol</th><th title="${esc(FACTOR_NOTES.ibs)}">IBS</th><th title="${esc(FACTOR_NOTES.gap)}">Gap</th><th title="${esc(FACTOR_NOTES.maDist)}">vs MA200</th><th title="${esc(FACTOR_NOTES.clusterMR)}">Mean rev</th></tr>${facRows
        .filter((r) => showsRow(FACTOR_SCAN_SHOW, facShow, r))
        .map(
          (r) =>
            `<tr class="rsr-click" data-fc-sym="${esc(r.symbol)}"><td><b>${esc(r.symbol)}</b></td>${cell(r.score, 2)}<td>${r.decile || '–'}</td>${cell(r.mom, 1, true)}${cell(r.riskAdjMom, 2)}<td>${fx(r.vol, 2)}</td><td>${fx(r.ibs, 2)}</td>${cell(r.gap, 2, true)}${cell(r.maDist, 1, true)}${cell(r.clusterMR, 2, true)}</tr>`,
        )
        .join('')}</table>`
    : ''
}
<div class="rsr-note">Kakushadze &amp; Serur's factors (momentum 12-1, risk-adjusted momentum, low volatility, IBS, gap reversal, trend vs MA200, cluster mean reversion), ranked across this venue's symbols. Decile 10 is the long end and decile 1 the short end. The book reports no performance for them. Click a row to open the chart.</div></div>`;
    for (const b of bFac) b.innerHTML = html;
  };
  const onFac = (e: Event) => {
    const t = e.target as HTMLInputElement;
    const row = t.closest<HTMLElement>('[data-fc-sym]');
    if (e.type === 'click' && row) {
      const fs = document.getElementById('feed') as HTMLSelectElement | null;
      if (fs && facKind && fs.value !== facKind) {
        fs.value = facKind;
        fs.dispatchEvent(new Event('change', { bubbles: true }));
      }
      const s = document.getElementById('symbol') as HTMLInputElement | null;
      if (!s) return;
      s.value = row.dataset.fcSym!;
      s.dispatchEvent(new Event('change', { bubbles: true }));
      if (app.feed) document.getElementById('stop')?.click();
      document.getElementById('start')?.click();
      return;
    }
    const k = t.closest<HTMLElement>('[data-fc]')?.dataset.fc;
    if (!k) return;
    if (e.type === 'click') {
      if (k !== 'run') return;
      if (facRun) {
        facRun.abort();
        facRun = undefined;
        facMsg = 'Stopped.';
        renderFac();
      } else void runFac();
      return;
    }
    if (k === 'show') {
      facShow = validShow(FACTOR_SCAN_SHOW, t.value);
      saveShow('factors', facShow);
      renderFac();
      return;
    }
    const v = Number(t.value);
    if (k === 'tf') S.facTf = v;
    else if (k === 'max' && v >= 5) S.facMax = Math.min(150, v);
    save();
    renderFac();
  };

  // ── Styles + windows ──
  if (!document.getElementById('rsr-style')) {
    const stl = document.createElement('style');
    stl.id = 'rsr-style';
    stl.textContent = `.rsr-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:340px;max-width:520px}
.rsr-wide{max-width:820px}
.rsr-row{display:flex;gap:6px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.rsr-row input[type=number]{width:90px}
.rsr-h{font-weight:700;margin-top:6px}
.rsr-note{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.rsr-grid{display:grid;grid-template-columns:auto auto auto auto;gap:2px 10px}
.rsr-grid span{color:var(--muted,#8a93a6)}
.rsr-t{border-collapse:collapse;width:100%;font-size:11px}
.rsr-t th,.rsr-t td{padding:2px 5px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06)}
.rsr-t th:first-child,.rsr-t td:first-child{text-align:left}
.rsr-up{color:#26a69a}.rsr-dn{color:#ef5350}
.rsr-click{cursor:pointer}.rsr-click:hover{background:rgba(255,255,255,.05)}
.rsr-svg{width:100%;height:70px;background:rgba(255,255,255,.02);border-radius:4px}
.rsr-badge{border:1px solid;border-radius:999px;padding:3px 10px;align-self:flex-start}
.rsr-on{background:#26a69a !important;color:#000 !important;border-radius:4px}`;
    document.head.append(stl);
  }
  const register = (key: string, title: string, set: Set<HTMLElement>, render: () => void, handler: (e: Event) => void) =>
    document.dispatchEvent(
      new CustomEvent('trademax:mini-register', {
        detail: {
          key,
          title,
          build: (body: HTMLElement) => {
            set.add(body);
            render();
            body.addEventListener('change', handler);
            body.addEventListener('click', handler);
            return () => {
              set.delete(body);
              body.removeEventListener('change', handler);
              body.removeEventListener('click', handler);
            };
          },
        },
      }),
    );
  register('research-gfv', 'Global FX volatility (Menkhoff et al.)', bGfv, renderGfv, onGfv);
  register('research-151', '151 Trading Strategies (Kakushadze & Serur)', b151, render151, (e) => {
    if (e.type === 'change') on151(e);
  });
  register('research-factors', 'Factor scan (151 Strategies)', bFac, renderFac, onFac);
  const open = (key: string) => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key } }));

  // ── Ribbon: Indicators & Strategies → RESEARCH ──
  let btn151: HTMLButtonElement | null = null;
  let btnHar: HTMLButtonElement | null = null;
  const harOn = () => indicators.instances.some((i) => i.indicatorId === 'harVol');
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="rsGfvBtn" title="Global FX volatility (Menkhoff, Sarno, Schmeling &amp; Schrimpf): the cross-pair volatility, its shock quartile, each currency\'s volatility beta and the beta-sort back-test."><span>🌐</span>Global FX vol</button>' +
      '<button class="rbig" id="rsHarBtn" title="HAR volatility forecast (Djanga, Cucuringu &amp; Zhang): realised vs forecast volatility pane with expansion / contraction dots. Click again to remove."><span>📈</span>HAR vol</button>' +
      '<button class="rbig" id="rs151Btn" title="151 Trading Strategies (Kakushadze &amp; Serur): moving averages, pivots, channel, IBS, k-NN and HP-filter rules on the chart with trades and results. Click again to remove; right-click for settings."><span>📘</span>151 Strategies</button>' +
      '<button class="rbig" id="rsFacBtn" title="Factor scan: the book\'s momentum, low-vol, IBS, gap, trend and mean-reversion factors ranked across this venue\'s symbols."><span>🔎</span>Factor scan</button></div>' +
      '<div class="rcap">RESEARCH</div>';
    pane.append(group);
    btn151 = group.querySelector('#rs151Btn');
    btnHar = group.querySelector('#rsHarBtn');
    group.querySelector('#rsGfvBtn')?.addEventListener('click', () => open('research-gfv'));
    group.querySelector('#rsFacBtn')?.addEventListener('click', () => open('research-factors'));
    // Click = on (and open its window); click again = off; right-click = settings.
    btn151?.addEventListener('click', () => {
      S.s151 = !S.s151;
      save();
      cache = undefined;
      app.dirty = true;
      btn151?.classList.toggle('rsr-on', S.s151);
      render151();
      if (S.s151) open('research-151');
    });
    btn151?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open('research-151');
    });
    btnHar?.addEventListener('click', () => {
      if (harOn()) indicators.removeIndicator('harVol');
      else indicators.add('harVol');
      app.dirty = true;
    });
    indicators.onChange(() => btnHar?.classList.toggle('rsr-on', harOn()));
    btnHar?.classList.toggle('rsr-on', harOn());
    btn151?.classList.toggle('rsr-on', S.s151);
  }
  registerChartLayer('strategies151', {
    label: '151 Strategies',
    isOn: () => S.s151,
    off: () => {
      S.s151 = false;
      save();
      cache = undefined;
      btn151?.classList.remove('rsr-on');
      app.dirty = true;
      render151();
    },
  });
}
