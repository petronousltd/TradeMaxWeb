/**
 * Strategy Lab ("Quant" sidebar tab): multi-asset research, backtests, walk-forward, Monte Carlo,
 * pairs scanner, correlation heatmap and the strategy catalogue. Research and paper only — nothing
 * here routes orders; the optional paper button talks to the app's PaperBroker.
 *
 * Usage (src/main.ts, `app` in scope):
 *   import { mountQuantLab } from './ui/quantLabMount';
 *   mountQuantLab({ app });
 */
import './quantLab.css';
import { CATALOG, catalogCounts, CatalogEntry, FAMILIES, REALITY_CHECK, searchCatalog, Support } from '../quant/catalog';
import { Aligned, AssetCtx, column, customUniverse, Interval, loadUniverse, LoadResult, sliceAligned, UNIVERSES, UniversePreset } from '../quant/data';
import { backtestWeights, BacktestResult, monteCarlo, MonteCarloResult, Overlay, runStrategy, walkForward, WalkForwardResult } from '../quant/portfolioBacktest';
import { defaults, insufficient, leadLagAt, Params, scanPairs, STRATEGIES, StrategyDef, strategyById } from '../quant/strategies';
import { correlationMatrix, ewmaVol } from '../quant/stats';
import { openSideTab } from './ribbon';
import { drawEquityChart, drawHeatmap } from './quantLabCharts';

/** The parts of OrderflowApp the lab uses (kept structural so a stub works in the console). */
export interface QuantLabHost {
  feed?: { symbol: string };
  broker?: {
    readonly position?: unknown;
    enter(side: 'long' | 'short', qty: number, stop: number, target: number | undefined, tag: string): void;
  };
  lastTrade?: { price: number; ts: number };
  pushEvent?(e: { ts: number; level: 'info'; text: string }): void;
}

const STORE = 'trademax.quantLab.v1';
const TAB_ID = 'quantTab';

interface Saved {
  universe: string;
  custom: string;
  interval: Interval;
  bars: number;
  strategy: string;
  params: Record<string, Params>;
  costBps: number;
  rebalance: number;
  levCap: number;
  volOn: boolean;
  volTarget: number;
  notional: number;
}

const DEFAULT_SAVED: Saved = {
  universe: 'multi',
  custom: 'BTC, ETH, xyz:GOLD, xyz:SP500',
  interval: '1d',
  bars: 365,
  strategy: 'tsmom',
  params: {},
  costBps: 5,
  rebalance: 1,
  levCap: 2,
  volOn: false,
  volTarget: 0.15,
  notional: 1000,
};

function load(): Saved {
  try {
    return { ...DEFAULT_SAVED, ...(JSON.parse(localStorage.getItem(STORE) ?? '{}') as Partial<Saved>) };
  } catch {
    return { ...DEFAULT_SAVED };
  }
}

function save(s: Saved): void {
  try {
    localStorage.setItem(STORE, JSON.stringify(s));
  } catch {
    /* storage unavailable */
  }
}

const esc = (x: string) => x.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const pct = (x: number, d = 1) => (Number.isFinite(x) ? `${(x * 100).toFixed(d)}%` : '—');
const f2 = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : '—');
const cls = (x: number) => (x > 0 ? 'qlPos' : x < 0 ? 'qlNeg' : '');
const shortCoin = (c: string) => c.replace(/^xyz:/, '');

const SUPPORT_LABEL: Record<Support, string> = { live: 'Live', backtest: 'Backtest', scanner: 'Scanner', info: 'Info' };

interface RunOutput {
  def: StrategyDef;
  params: Params;
  data: Aligned;
  weights: number[][];
  bt: BacktestResult;
  bench: BacktestResult;
  wf: WalkForwardResult;
  mc: MonteCarloResult;
}

export function mountQuantLab({ app }: { app: QuantLabHost }): { open(): void } {
  const st = load();
  let loaded: (LoadResult & { key: string; funded: boolean }) | undefined;
  let lastRun: RunOutput | undefined;
  let busy: AbortController | undefined;

  // ── Sidebar tab + pane ────────────────────────────────────────────────────
  const nav = document.querySelector<HTMLElement>('nav.tabs');
  const btn = document.createElement('button');
  btn.className = 'tab';
  btn.dataset.tab = TAB_ID;
  btn.textContent = 'Quant';
  btn.title = 'Strategy Lab: multi-asset quant research and backtests';
  nav?.appendChild(btn);

  const pane = document.createElement('div');
  pane.className = 'panel tabPane scroll';
  pane.id = TAB_ID;
  pane.hidden = true;
  const panes = document.querySelectorAll('.tabPane');
  const lastPane = panes[panes.length - 1];
  if (lastPane?.parentElement) lastPane.parentElement.insertBefore(pane, lastPane.nextSibling);
  else (nav?.parentElement ?? document.body).appendChild(pane);

  btn.addEventListener('click', () => {
    for (const o of document.querySelectorAll<HTMLButtonElement>('.tab')) {
      o.classList.toggle('active', o === btn);
      const p = document.getElementById(o.dataset.tab ?? '');
      if (p) p.hidden = o !== btn;
    }
    requestAnimationFrame(redrawCharts);
  });

  // Opened from Home → Panels ▾ → Research → Quant (no separate ribbon button).

  // ── Markup ────────────────────────────────────────────────────────────────
  const uniOpts = UNIVERSES.map((u) => `<option value="${u.id}">${esc(u.name)}</option>`).join('') + '<option value="custom">Custom…</option>';
  const stratOpts = [...new Set(STRATEGIES.map((s) => s.family))]
    .map((fam) => `<optgroup label="${esc(fam)}">${STRATEGIES.filter((s) => s.family === fam).map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</optgroup>`)
    .join('');

  pane.innerHTML = `
  <div class="ql">
    <div class="qlHead"><h3>Strategy Lab</h3><button class="qlSmall" data-ql="wide" title="Widen the side panel">⇔ Wide</button></div>
    <div class="qlNote">Research, signals and backtests on free Hyperliquid data. No live routing; the paper button only uses the paper broker.</div>

    <details class="qlCard" open><summary>Universe &amp; data</summary>
      <div class="qlGrid">
        <label>Universe <select data-ql="universe">${uniOpts}</select></label>
        <label class="qlCustom">Coins <input data-ql="custom" placeholder="BTC, xyz:GOLD, …" /></label>
        <label>Bars <select data-ql="interval"><option value="1d">Daily</option><option value="4h">4 hours</option><option value="1h">1 hour</option></select></label>
        <label>History (bars) <input data-ql="bars" type="number" min="60" max="5000" step="10" /></label>
      </div>
      <div class="qlRow"><button data-ql="load">Load data</button><span data-ql="dataStatus" class="qlMuted">Not loaded</span></div>
      <div data-ql="dropped" class="qlMuted qlSmallText"></div>
    </details>

    <details class="qlCard" open><summary>Strategy</summary>
      <label class="qlFull">Strategy <select data-ql="strategy">${stratOpts}</select></label>
      <div data-ql="rules" class="qlRules"></div>
      <div data-ql="params" class="qlGrid"></div>
      <div class="qlGrid">
        <label title="Cost per unit of traded notional">Cost (bps) <input data-ql="cost" type="number" min="0" step="0.5" /></label>
        <label>Rebalance every (bars) <input data-ql="rebalance" type="number" min="1" step="1" /></label>
        <label>Leverage cap (gross) <input data-ql="lev" type="number" min="0.1" step="0.5" /></label>
        <label><span><input data-ql="volOn" type="checkbox" /> Vol-target overlay</span> <input data-ql="volTarget" type="number" min="0.01" step="0.01" title="Annualised target" /></label>
      </div>
      <div class="qlRow"><button class="primary" data-ql="run">Run backtest</button><button data-ql="cancel" hidden>Cancel</button></div>
      <div data-ql="runStatus" class="qlStatus"></div>
    </details>

    <details class="qlCard" data-ql="resultsCard" open><summary>Results</summary>
      <div data-ql="results"><div class="qlMuted">Run a backtest to see the equity curve, drawdown and statistics.</div></div>
    </details>

    <details class="qlCard" open><summary>Current signals</summary>
      <div data-ql="signals" class="qlMuted">—</div>
      <div class="qlRow qlPaper">
        <label>Paper notional (USD) <input data-ql="notional" type="number" min="1" step="100" /></label>
        <button data-ql="paper" disabled title="Enabled when the chart's feed symbol is part of the result">Paper-trade current symbol</button>
      </div>
      <div data-ql="paperMsg" class="qlMuted qlSmallText"></div>
    </details>

    <details class="qlCard"><summary>Pairs / cointegration scanner</summary>
      <div class="qlRow"><label>Window <input data-ql="pairWin" type="number" value="120" min="40" step="10" style="width:64px" /></label><button data-ql="scan">Scan pairs</button></div>
      <div data-ql="pairs" class="qlMuted">Load data, then scan.</div>
    </details>

    <details class="qlCard"><summary>Correlation heatmap</summary>
      <div class="qlRow"><label>Window <input data-ql="corrWin" type="number" value="90" min="20" step="10" style="width:64px" /></label><button data-ql="corr">Draw</button></div>
      <canvas data-ql="heat" class="qlCanvas"></canvas>
      <div data-ql="corrNote" class="qlMuted qlSmallText"></div>
    </details>

    <details class="qlCard" open><summary>Strategy catalogue</summary>
      <div class="qlReality"><b>Reality check</b><ul>${REALITY_CHECK.map((r) => `<li>${esc(r)}</li>`).join('')}</ul></div>
      <div data-ql="counts" class="qlCounts"></div>
      <input data-ql="search" class="qlSearch" placeholder="Search strategies, data needs, tabs…" />
      <div data-ql="catalog"></div>
    </details>
  </div>`;

  const q = <T extends HTMLElement>(k: string) => pane.querySelector<T>(`[data-ql="${k}"]`)!;
  const universeSel = q<HTMLSelectElement>('universe');
  const customIn = q<HTMLInputElement>('custom');
  const intervalSel = q<HTMLSelectElement>('interval');
  const barsIn = q<HTMLInputElement>('bars');
  const stratSel = q<HTMLSelectElement>('strategy');
  const costIn = q<HTMLInputElement>('cost');
  const rebIn = q<HTMLInputElement>('rebalance');
  const levIn = q<HTMLInputElement>('lev');
  const volOn = q<HTMLInputElement>('volOn');
  const volTarget = q<HTMLInputElement>('volTarget');
  const notionalIn = q<HTMLInputElement>('notional');

  universeSel.value = st.universe;
  customIn.value = st.custom;
  intervalSel.value = st.interval;
  barsIn.value = String(st.bars);
  stratSel.value = strategyById(st.strategy) ? st.strategy : 'tsmom';
  costIn.value = String(st.costBps);
  rebIn.value = String(st.rebalance);
  levIn.value = String(st.levCap);
  volOn.checked = st.volOn;
  volTarget.value = String(st.volTarget);
  notionalIn.value = String(st.notional);

  const syncCustom = () => (q('custom').parentElement!.hidden = universeSel.value !== 'custom');
  syncCustom();

  const persist = () => {
    st.universe = universeSel.value;
    st.custom = customIn.value;
    st.interval = intervalSel.value as Interval;
    st.bars = Number(barsIn.value) || 365;
    st.strategy = stratSel.value;
    st.params[stratSel.value] = readParams();
    st.costBps = Number(costIn.value) || 0;
    st.rebalance = Math.max(1, Number(rebIn.value) || 1);
    st.levCap = Number(levIn.value) || 2;
    st.volOn = volOn.checked;
    st.volTarget = Number(volTarget.value) || 0.15;
    st.notional = Number(notionalIn.value) || 1000;
    save(st);
  };

  // ── Params form ───────────────────────────────────────────────────────────
  const currentDef = () => strategyById(stratSel.value) ?? STRATEGIES[0];

  function renderParams(): void {
    const def = currentDef();
    const vals = { ...defaults(def), ...(st.params[def.id] ?? {}) };
    q('rules').innerHTML = `${esc(def.rules)}${def.universe ? ` <span class="qlMuted">Suggested universe: ${esc(UNIVERSES.find((u) => u.id === def.universe)?.name ?? def.universe)}.</span>` : ''}${def.needsFunding ? ' <span class="qlBadge qlScanner">needs funding history</span>' : ''}`;
    q('params').innerHTML = def.params.length
      ? def.params
          .map((p) => {
            const v = esc(String(vals[p.key] ?? p.default));
            if (p.type === 'select') return `<label>${esc(p.label)} <select data-param="${p.key}">${(p.options ?? []).map((o) => `<option ${o === String(vals[p.key]) ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select></label>`;
            if (p.type === 'text') return `<label>${esc(p.label)} <input data-param="${p.key}" value="${v}" /></label>`;
            return `<label>${esc(p.label)} <input data-param="${p.key}" type="number" value="${v}" ${p.min !== undefined ? `min="${p.min}"` : ''} step="${p.step ?? 1}" /></label>`;
          })
          .join('')
      : '<div class="qlMuted">No parameters.</div>';
  }

  function readParams(): Params {
    const def = currentDef();
    const out: Params = {};
    for (const p of def.params) {
      const el = q('params').querySelector<HTMLInputElement | HTMLSelectElement>(`[data-param="${p.key}"]`);
      if (!el) continue;
      out[p.key] = p.type === 'number' ? Number(el.value) : el.value;
    }
    return out;
  }

  stratSel.addEventListener('change', () => {
    renderParams();
    persist();
    const def = currentDef();
    // Nudge to the suggested universe when the current one cannot run it.
    if (def.universe && loaded?.data && insufficient(def, loaded.data)) q('runStatus').innerHTML = `<span class="qlWarn">${esc(insufficient(def, loaded.data)!)}</span>`;
    else q('runStatus').textContent = '';
  });
  pane.addEventListener('change', (e) => {
    if ((e.target as HTMLElement).closest('[data-param], [data-ql="cost"], [data-ql="rebalance"], [data-ql="lev"], [data-ql="volOn"], [data-ql="volTarget"], [data-ql="notional"]')) persist();
  });
  universeSel.addEventListener('change', () => {
    syncCustom();
    persist();
  });
  for (const el of [customIn, intervalSel, barsIn]) el.addEventListener('change', persist);
  renderParams();

  // ── Data loading ──────────────────────────────────────────────────────────
  const universe = (): UniversePreset => (universeSel.value === 'custom' ? customUniverse(customIn.value) : UNIVERSES.find((u) => u.id === universeSel.value) ?? UNIVERSES[0]);
  const dataKey = () => `${universeSel.value}|${customIn.value}|${intervalSel.value}|${barsIn.value}`;

  function setBusy(on: boolean): AbortController | undefined {
    busy?.abort();
    busy = on ? new AbortController() : undefined;
    q('cancel').hidden = !on;
    q<HTMLButtonElement>('run').disabled = on;
    q<HTMLButtonElement>('load').disabled = on;
    return busy;
  }

  async function ensureData(withFunding: boolean): Promise<LoadResult | undefined> {
    const key = dataKey();
    if (loaded && loaded.key === key && (!withFunding || loaded.funded)) return loaded;
    const ac = setBusy(true)!;
    const status = q('dataStatus');
    status.className = 'qlStatus';
    status.innerHTML = '<span class="qlSpin"></span> Loading from Hyperliquid…';
    try {
      const u = universe();
      if (u.assets.length < 2) throw new Error('Pick at least two coins.');
      const r = await loadUniverse({
        universe: u,
        interval: intervalSel.value as Interval,
        bars: Math.max(60, Math.min(5000, Number(barsIn.value) || 365)),
        withFunding,
        signal: ac.signal,
        onProgress: (m) => (status.innerHTML = `<span class="qlSpin"></span> ${esc(m)}`),
      });
      loaded = { ...r, key, funded: withFunding };
      renderDataStatus();
      return loaded;
    } catch (e) {
      if (ac.signal.aborted) status.innerHTML = '<span class="qlWarn">Cancelled.</span>';
      else status.innerHTML = `<span class="qlErr">Load failed: ${esc((e as Error).message)}</span>`;
      return undefined;
    } finally {
      if (busy === ac) setBusy(false);
    }
  }

  function renderDataStatus(): void {
    const status = q('dataStatus');
    const r = loaded;
    if (!r) return;
    if (!r.data) {
      status.innerHTML = '<span class="qlWarn">Insufficient data: fewer than 2 assets with enough aligned history.</span>';
    } else {
      const d = r.data;
      const span = `${new Date(d.times[0]).toISOString().slice(0, 10)} → ${new Date(d.times[d.times.length - 1]).toISOString().slice(0, 10)}`;
      status.innerHTML = `<span class="qlOk">${d.assets.length} assets × ${d.times.length} bars</span> <span class="qlMuted">${span}${d.funding ? ' · funding loaded' : ''}</span>`;
    }
    const notes = [...r.dropped.map((x) => `${shortCoin(x.coin)}: ${x.reason}`), ...r.errors.map((x) => `${shortCoin(x.coin)}: ${x.error}`)];
    q('dropped').innerHTML = notes.length ? `Skipped / issues: ${notes.map(esc).join(' · ')}` : '';
  }

  q('load').addEventListener('click', () => {
    loaded = undefined;
    void ensureData(currentDef().needsFunding === true);
  });
  q('cancel').addEventListener('click', () => setBusy(false));

  // ── Backtest ──────────────────────────────────────────────────────────────
  const btOpts = () => ({ costBps: Number(costIn.value) || 0, rebalanceEvery: Math.max(1, Number(rebIn.value) || 1), leverageCap: Number(levIn.value) || 2 });
  const overlay = (): Overlay => (volOn.checked ? { volTarget: { target: Number(volTarget.value) || 0.15, window: 30, maxLev: Number(levIn.value) || 2 } } : {});

  q('run').addEventListener('click', async () => {
    persist();
    const def = currentDef();
    const params = { ...defaults(def), ...readParams() };
    const status = q('runStatus');
    const r = await ensureData(def.needsFunding === true);
    if (!r) return;
    let d = r.data;
    if (d && def.needsFunding && d.fundingFrom && d.fundingFrom > 0) d = sliceAligned(d, d.fundingFrom, d.times.length);
    const why = insufficient(def, d, params);
    if (why || !d) {
      status.innerHTML = `<span class="qlWarn">Insufficient data: ${esc(why ?? 'no data')}</span>${def.universe ? ` <button class="qlSmall" data-ql-uni="${def.universe}">Use suggested universe</button>` : ''}`;
      status.querySelector<HTMLButtonElement>('[data-ql-uni]')?.addEventListener('click', () => {
        universeSel.value = def.universe!;
        syncCustom();
        persist();
        q<HTMLButtonElement>('run').click();
      });
      return;
    }
    status.innerHTML = '<span class="qlSpin"></span> Running backtest, walk-forward and Monte Carlo…';
    await new Promise((res) => setTimeout(res, 20));
    try {
      const t0 = performance.now();
      const weights = runStrategy(def, d, params, overlay());
      const bt = backtestWeights(d, weights, btOpts());
      const eqw = strategyById('eqw')!;
      const bench = backtestWeights(d, runStrategy(eqw, d), btOpts());
      const wf = walkForward(d, def, params, { folds: 4, bt: btOpts(), overlay: overlay() });
      const mc = monteCarlo(bt.rets.slice(1), { paths: 500, block: 5, seed: 7 });
      lastRun = { def, params, data: d, weights, bt, bench, wf, mc };
      status.innerHTML = `<span class="qlOk">Done in ${Math.round(performance.now() - t0)} ms.</span>`;
      renderResults();
      renderSignals();
    } catch (e) {
      status.innerHTML = `<span class="qlErr">Backtest failed: ${esc((e as Error).message)}</span>`;
    }
  });

  function renderResults(): void {
    const r = lastRun;
    const box = q('results');
    if (!r) return;
    const s = r.bt.stats;
    const b = r.bench.stats;
    const rows: Array<[string, string, string]> = [
      ['Total return', pct(s.totalReturn), pct(b.totalReturn)],
      ['CAGR', pct(s.cagr), pct(b.cagr)],
      ['Ann. volatility', pct(s.annVol), pct(b.annVol)],
      ['Sharpe', f2(s.sharpe), f2(b.sharpe)],
      ['Sortino', f2(s.sortino), f2(b.sortino)],
      ['Max drawdown', pct(s.maxDrawdown), pct(b.maxDrawdown)],
      ['Calmar', f2(s.calmar), f2(b.calmar)],
      ['Turnover / bar (ann.)', `${pct(s.turnover)} (${f2(s.annTurnover, 1)}×)`, `${pct(b.turnover)}`],
      ['Avg gross exposure', f2(s.avgGross), f2(b.avgGross)],
      ['Hit rate', pct(s.hitRate, 0), pct(b.hitRate, 0)],
      ['Costs paid', pct(s.costPaid, 2), pct(b.costPaid, 2)],
      ['Funding paid', pct(s.fundingPaid, 2), pct(b.fundingPaid, 2)],
      ['Bars', String(s.bars), String(b.bars)],
    ];
    const attr = [...r.bt.attribution].sort((x, y) => Math.abs(y.total) - Math.abs(x.total));
    const searched = r.wf.searched.length ? r.wf.searched.join(', ') : 'none (no grid)';
    box.innerHTML = `
      <div class="qlTitle">${esc(r.def.name)} · ${r.data.assets.length} assets · ${r.data.interval}${volOn.checked ? ' · vol-target overlay' : ''}</div>
      <canvas data-ql="equity" class="qlCanvas"></canvas>
      <div class="qlScroll"><table class="qlTable"><thead><tr><th>Statistic</th><th>Strategy</th><th>Equal-wt</th></tr></thead><tbody>
        ${rows.map(([k, v, w]) => `<tr><td>${k}</td><td>${v}</td><td class="qlMuted">${w}</td></tr>`).join('')}
      </tbody></table></div>
      <div class="qlSub">Per-asset attribution <span class="qlMuted">(equity units, simple-return approximation)</span></div>
      <div class="qlScroll"><table class="qlTable"><thead><tr><th>Asset</th><th>Price</th><th>Funding</th><th>Costs</th><th>Total</th><th>Avg w</th></tr></thead><tbody>
        ${attr.map((a) => `<tr><td title="${esc(a.asset)}">${esc(a.label)}</td><td class="${cls(a.pricePnl)}">${pct(a.pricePnl)}</td><td class="${cls(a.fundingPnl)}">${pct(a.fundingPnl, 2)}</td><td class="qlNeg">${pct(a.costPnl, 2)}</td><td class="${cls(a.total)}"><b>${pct(a.total)}</b></td><td>${f2(a.avgWeight)}</td></tr>`).join('')}
      </tbody></table></div>
      <div class="qlSub">Walk-forward (anchored, ${r.wf.folds.length} folds; searched: ${esc(searched)}) · stitched OOS Sharpe <b class="${cls(r.wf.oosSharpe)}">${f2(r.wf.oosSharpe)}</b></div>
      ${
        r.wf.folds.length
          ? `<div class="qlScroll"><table class="qlTable"><thead><tr><th>OOS window</th><th>Best params</th><th>IS Sh</th><th>OOS Sh</th><th>OOS ret</th><th>OOS DD</th></tr></thead><tbody>
        ${r.wf.folds
          .map((f) => {
            const p = r.wf.searched.map((k) => `${k}=${f.best[k]}`).join(' ') || '—';
            return `<tr><td>${fmtDate(r.data.times[f.oosFrom])}→${fmtDate(r.data.times[f.oosTo - 1])}</td><td>${esc(p)}</td><td>${f2(f.isSharpe)}</td><td class="${cls(f.oosSharpe)}">${f2(f.oosSharpe)}</td><td class="${cls(f.oosReturn)}">${pct(f.oosReturn)}</td><td>${pct(f.oosMaxDD)}</td></tr>`;
          })
          .join('')}
      </tbody></table></div>`
          : '<div class="qlWarn">Insufficient data for walk-forward (needs ≥ 50 bars).</div>'
      }
      <div class="qlSub">Monte Carlo (${r.mc.paths} block-bootstrap paths, block ${r.mc.block})</div>
      <table class="qlTable"><tbody>
        <tr><td>Max drawdown median / 95th / 99th</td><td>${pct(r.mc.maxDD.p50)} / ${pct(r.mc.maxDD.p95)} / ${pct(r.mc.maxDD.p99)}</td></tr>
        <tr><td>Final return 5th / median / 95th</td><td>${pct(r.mc.finalReturn.p5)} / ${pct(r.mc.finalReturn.p50)} / ${pct(r.mc.finalReturn.p95)}</td></tr>
        <tr><td>Probability of loss</td><td>${pct(r.mc.probLoss, 0)}</td></tr>
      </tbody></table>
      <div class="qlMuted qlSmallText">Weights decided at bar t's close earn bar t+1. Costs ${btOpts().costBps} bps per unit turnover, rebalance every ${btOpts().rebalanceEvery} bar(s), gross cap ${btOpts().leverageCap}×${r.data.funding ? ', funding charged' : ', no funding data (not charged)'}. Short, young histories → wide uncertainty.</div>`;
    redrawCharts();
  }

  const fmtDate = (t: number | undefined) => (t === undefined ? '—' : new Date(t).toISOString().slice(0, 10));

  function redrawCharts(): void {
    if (pane.hidden) return;
    const r = lastRun;
    const c = pane.querySelector<HTMLCanvasElement>('[data-ql="equity"]');
    if (r && c) drawEquityChart(c, { times: r.bt.times, equity: r.bt.equity, drawdown: r.bt.drawdown, benchmark: r.bench.equity, bands: r.mc.bands });
  }
  window.addEventListener('resize', () => requestAnimationFrame(redrawCharts));

  // ── Signals + paper ───────────────────────────────────────────────────────
  const normSym = (s: string) => s.toUpperCase().replace(/[-_/]?(USDT|USDC|USD|PERP|SWAP)$/i, '').replace(/^XYZ:/, 'xyz:');
  function feedMatch(d: Aligned): number {
    const sym = app.feed?.symbol;
    if (!sym) return -1;
    const exact = d.assets.indexOf(sym);
    if (exact >= 0) return exact;
    return d.assets.findIndex((a) => normSym(a) === normSym(sym));
  }

  function renderSignals(): void {
    const r = lastRun;
    const box = q('signals');
    const paperBtn = q<HTMLButtonElement>('paper');
    if (!r) return;
    const T = r.data.times.length;
    const w = r.weights[T - 1];
    const ctx = loaded?.ctx ?? new Map<string, AssetCtx>();
    const vols = r.data.assets.map((_, j) => ewmaVol(column(r.data.rets, j).slice(1), 0.94, r.data.periodsPerYear).at(-1) ?? NaN);
    const order = w.map((_, j) => j).sort((a, b) => Math.abs(w[b]) - Math.abs(w[a]));
    let extra = '';
    if (r.def.id === 'leadlag') {
      const il = r.data.assets.indexOf(String(r.params.leader));
      const ifo = r.data.assets.indexOf(String(r.params.follower));
      if (il >= 0 && ifo >= 0) {
        const ll = leadLagAt(r.data, il, ifo, T - 1, Number(r.params.window) || 90, Number(r.params.lag) || 1);
        extra = `<div class="qlSmallText">Lead-lag ρ = ${f2(ll.rho, 3)}, ρ√n = ${f2(ll.score)} (${Math.abs(ll.score) >= Number(r.params.zMin) ? 'significant' : 'not significant → flat'})</div>`;
      }
    }
    box.className = '';
    box.innerHTML = `<div class="qlSmallText qlMuted">Target weights as of ${fmtDate(r.data.times[T - 1])} close (apply to the next bar).</div>${extra}
      <div class="qlScroll"><table class="qlTable"><thead><tr><th>Asset</th><th>Weight</th><th>Side</th><th>Vol (ann.)</th><th>Funding/h</th><th>Mark</th></tr></thead><tbody>
      ${order
        .map((j) => {
          const c = ctx.get(r.data.assets[j]);
          const x = w[j];
          return `<tr><td title="${esc(r.data.assets[j])}">${esc(r.data.labels[j])}</td><td class="${cls(x)}">${f2(x, 3)}</td><td>${Math.abs(x) < 1e-6 ? 'flat' : x > 0 ? 'long' : 'short'}</td><td>${pct(vols[j], 0)}</td><td>${c ? `${(c.funding * 100).toFixed(4)}%` : '—'}</td><td>${c ? c.markPx.toPrecision(6) : f2(r.data.closes[T - 1][j], 4)}</td></tr>`;
        })
        .join('')}</tbody></table></div>`;
    const j = feedMatch(r.data);
    paperBtn.disabled = !(j >= 0 && app.broker && Math.abs(w[j]) > 1e-6);
    q('paperMsg').textContent = !app.broker
      ? 'No paper broker attached — paper button disabled.'
      : j < 0
        ? `Chart feed symbol ${app.feed?.symbol ? `"${app.feed.symbol}"` : '(none)'} is not in this result — paper button disabled.`
        : Math.abs(w[j]) < 1e-6
          ? `${r.data.labels[j]} is flat in the latest signal.`
          : `Will send a paper ${w[j] > 0 ? 'long' : 'short'} of ${r.data.labels[j]} sized ${f2(Math.abs(w[j]), 3)} × notional, stop at 2× daily vol.`;
  }

  q('paper').addEventListener('click', () => {
    const r = lastRun;
    if (!r || !app.broker) return;
    const j = feedMatch(r.data);
    if (j < 0) return;
    const T = r.data.times.length;
    const w = r.weights[T - 1][j];
    if (Math.abs(w) < 1e-6) return;
    if (app.broker.position) {
      q('paperMsg').textContent = 'The paper broker already holds a position; flatten it first (Trade tab).';
      return;
    }
    const price = app.lastTrade?.price ?? r.data.closes[T - 1][j];
    const notional = Number(notionalIn.value) || 1000;
    const qty = (notional * Math.abs(w)) / price;
    const dailyVol = (ewmaVol(column(r.data.rets, j).slice(1), 0.94, 365).at(-1) ?? 0.5) / Math.sqrt(365);
    const dist = price * Math.max(0.005, 2 * dailyVol * Math.sqrt(r.data.interval === '1d' ? 1 : 1 / 6));
    const side = w > 0 ? 'long' : 'short';
    const stop = side === 'long' ? price - dist : price + dist;
    if (!window.confirm(`Paper ${side} ${qty.toPrecision(4)} ${r.data.labels[j]} @ ~${price.toPrecision(6)}, stop ${stop.toPrecision(6)}?\n(Paper broker only — no live order.)`)) return;
    app.broker.enter(side, qty, stop, undefined, `quant:${r.def.id}`);
    app.pushEvent?.({ ts: app.lastTrade?.ts ?? Date.now(), level: 'info', text: `[Quant lab] paper ${side} ${qty.toPrecision(4)} ${r.data.labels[j]} from ${r.def.name}` });
    q('paperMsg').textContent = `Sent paper ${side} ${qty.toPrecision(4)} (fills on the next trade).`;
  });

  // ── Pairs scanner ─────────────────────────────────────────────────────────
  q('scan').addEventListener('click', async () => {
    const box = q('pairs');
    box.className = 'qlStatus';
    box.innerHTML = '<span class="qlSpin"></span> Scanning…';
    const r = await ensureData(false);
    const d = r?.data;
    if (!d) {
      box.innerHTML = '<span class="qlWarn">Insufficient data — load a universe with at least 2 assets.</span>';
      return;
    }
    const win = Math.min(d.times.length, Math.max(40, Number(q<HTMLInputElement>('pairWin').value) || 120));
    await new Promise((res) => setTimeout(res, 10));
    const rows = scanPairs(d, win).slice(0, 25);
    const label = (c: string) => d.labels[d.assets.indexOf(c)] ?? shortCoin(c);
    box.className = '';
    box.innerHTML = `<div class="qlSmallText qlMuted">Engle-Granger on log prices, last ${win} bars, ${d.assets.length * (d.assets.length - 1) / 2} pairs; top 25 by ADF statistic. Approximate MacKinnon p-values.</div>
      <div class="qlScroll"><table class="qlTable"><thead><tr><th>Pair</th><th>β</th><th>ADF</th><th>p≈</th><th>Half-life</th><th>Hurst</th><th>ρ ret</th><th>z now</th></tr></thead><tbody>
      ${rows
        .map(
          (x) =>
            `<tr class="${x.cointegrated ? 'qlHit' : ''}"><td>${esc(label(x.a))} / ${esc(label(x.b))}</td><td>${f2(x.beta)}</td><td>${f2(x.adfStat)}</td><td>${f2(x.p, 3)}</td><td>${Number.isFinite(x.halfLife) ? f2(x.halfLife, 1) : '∞'}</td><td>${f2(x.hurst)}</td><td>${f2(x.corr)}</td><td class="${Math.abs(x.z) >= 2 ? 'qlWarn' : ''}">${f2(x.z)}</td></tr>`,
        )
        .join('')}</tbody></table></div><div class="qlSmallText qlMuted">Highlighted rows reject a unit root at 5%. Scanning many pairs finds some by chance — confirm out of sample.</div>`;
  });

  // ── Correlation heatmap ───────────────────────────────────────────────────
  q('corr').addEventListener('click', async () => {
    const note = q('corrNote');
    note.textContent = 'Loading…';
    const r = await ensureData(false);
    const d = r?.data;
    if (!d) {
      note.innerHTML = '<span class="qlWarn">Insufficient data.</span>';
      return;
    }
    const win = Math.min(d.times.length - 1, Math.max(20, Number(q<HTMLInputElement>('corrWin').value) || 90));
    const cols = d.assets.map((_, j) => column(d.rets, j).slice(-win));
    drawHeatmap(q<HTMLCanvasElement>('heat'), d.labels, correlationMatrix(cols));
    note.textContent = `Correlation of ${d.interval} log returns over the last ${win} bars. Gold = positive, red = negative.`;
  });

  // ── Catalogue ─────────────────────────────────────────────────────────────
  const counts = catalogCounts();
  q('counts').innerHTML =
    `<span>${CATALOG.length} strategies · ${FAMILIES.length} families</span>` +
    (Object.keys(counts) as Support[]).map((k) => `<span class="qlBadge ql${k[0].toUpperCase() + k.slice(1)}">${SUPPORT_LABEL[k]} ${counts[k]}</span>`).join('') +
    '<span class="qlBadge qlRetail">★ retail-replicable</span>';

  function renderCatalog(): void {
    const items = searchCatalog(q<HTMLInputElement>('search').value);
    const byFam = FAMILIES.map((f) => [f, items.filter((c) => c.family === f)] as const).filter(([, xs]) => xs.length);
    q('catalog').innerHTML = byFam.length
      ? byFam
          .map(
            ([f, xs]) => `<div class="qlFam"><div class="qlFamName">${esc(f)} <span class="qlMuted">(${xs.length})</span></div>${xs
              .map(
                (c) => `<div class="qlEntry${c.where || c.strategyId ? ' qlLink' : ''}" data-cat="${c.id}" title="${c.where || c.strategyId ? 'Click to open' : ''}">
                  <div class="qlEntryHead"><span class="qlBadge ql${c.support[0].toUpperCase() + c.support.slice(1)}">${SUPPORT_LABEL[c.support]}</span>${c.retail ? '<span class="qlStar" title="Retail-replicable">★</span>' : ''}<b>${esc(c.name)}</b></div>
                  <div class="qlEntryDesc">${esc(c.description)}</div>
                  ${c.panel ? `<div class="qlEntryWhere">→ ${esc(c.panel)}${c.where && c.where !== TAB_ID && !document.querySelector(`.tab[data-tab="${c.where}"]`) ? ' <span class="qlWarn">(tab not installed)</span>' : ''}</div>` : ''}
                  ${c.needs ? `<div class="qlEntryNeeds">Needs: ${esc(c.needs)}</div>` : ''}
                </div>`,
              )
              .join('')}</div>`,
          )
          .join('')
      : '<div class="qlMuted">No matches.</div>';
  }

  q('search').addEventListener('input', renderCatalog);
  q('catalog').addEventListener('click', (e) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-cat]');
    if (!el) return;
    const c: CatalogEntry | undefined = CATALOG.find((x) => x.id === el.dataset.cat);
    if (!c) return;
    if (c.strategyId) {
      stratSel.value = c.strategyId;
      stratSel.dispatchEvent(new Event('change'));
      const def = currentDef();
      if (def.universe && universeSel.value !== def.universe && universeSel.value !== 'custom') {
        universeSel.value = def.universe;
        syncCustom();
        persist();
      }
      stratSel.closest('details')!.open = true;
      stratSel.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } else if (c.where) {
      openSideTab(c.where);
    }
  });
  renderCatalog();

  // ── Wide mode ─────────────────────────────────────────────────────────────
  q('wide').addEventListener('click', () => {
    const layout = document.querySelector<HTMLElement>('.layout');
    if (!layout) return;
    const wide = layout.classList.toggle('qlWideSide');
    q('wide').classList.toggle('active', wide);
    window.dispatchEvent(new Event('resize'));
  });

  return { open: () => openSideTab(TAB_ID) };
}
