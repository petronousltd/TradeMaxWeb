/**
 * Tools → Risk (GS Quant): market risk for the active feed's symbols, computed by Goldman Sachs' open-source GS Quant
 * library in a local sidecar (bridges/python/gsquant_server.py; src/analysis/gsRisk.ts).
 *
 *  - Symbols: the chart's symbol plus a list you type (the active feed's tickers), and a benchmark (Vest → NQ,
 *    crypto venues → BTC, US stocks → SPY).
 *  - Per symbol: returns, annualised volatility (22 / 66 day, EWMA) with its percentile and regime, daily σ, 1-day
 *    VaR / CVaR 95 %, max drawdown over a year, Sharpe, z-score, RSI, beta and correlation to the benchmark, the
 *    volatility stop (k × daily σ) and the order value that loses your $ risk there (default: the Prop calc's ÷N
 *    budget). Correlation matrix between the symbols (66 days).
 *  - Daily closes come from the feed's own history (src/report/data.ts loadRange); nothing is sent anywhere else.
 * A mini window ('trademax:mini-register', key 'gs-risk'), opened from the Tools ribbon.
 *
 * Usage (main.ts): mountRisk({ app });
 */
import type { OrderflowApp } from '../app';
import { DAY_MS, defaultBenchmark, orderValueFor, requestRisk, RiskResponse, SymbolRisk, toRiskBars, volRegime, volStop } from '../analysis/gsRisk';
import { propSize } from '../exec/propCalc';
import { propAccountNow } from '../exec/propPosition';
import { cachedSymbol } from '../feeds/symbols';
import { loadRange } from '../report/data';

const KEY = 'trademax.gsRisk.v1';

interface Settings {
  symbols: string[];
  benchmark: string;
  days: number;
  /** $ risk at the volatility stop (0 = the Prop calc's ÷N budget). */
  riskUsd: number;
  /** Volatility stop = k × daily σ. */
  k: number;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function load(): Settings {
  const d: Settings = { symbols: [], benchmark: '', days: 365, riskUsd: 0, k: 1.5 };
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Settings>;
    return {
      symbols: Array.isArray(v.symbols) ? v.symbols.filter((x) => typeof x === 'string').slice(0, 39) : d.symbols,
      benchmark: typeof v.benchmark === 'string' ? v.benchmark : d.benchmark,
      days: [180, 365, 730].includes(v.days as number) ? (v.days as number) : d.days,
      riskUsd: typeof v.riskUsd === 'number' && v.riskUsd >= 0 ? v.riskUsd : d.riskUsd,
      k: typeof v.k === 'number' && v.k > 0 && v.k <= 10 ? v.k : d.k,
    };
  } catch {
    return d;
  }
}

export function mountRisk(deps: { app: OrderflowApp }): void {
  const { app } = deps;
  const s = load();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(s));
    } catch {
      /* storage blocked */
    }
  };
  let result: RiskResponse | undefined;
  let status = 'Pick symbols and press Run.';
  let busy: AbortController | undefined;
  let lastKind = '';
  const bodies = new Set<HTMLElement>();

  const kind = () => app.feed?.feedKind ?? '';
  const chartSym = () => app.feed?.symbol ?? '';
  const budget = () => {
    try {
      return propSize({ ...propAccountNow(), stopPoints: 0, pointValue: 0, commission: 0, rewardR: 2 }).budget;
    } catch {
      return 0;
    }
  };
  const riskUsd = () => (s.riskUsd > 0 ? s.riskUsd : budget());
  const symbolsNow = () => {
    const list = [...new Set([chartSym(), ...s.symbols].map((x) => x.trim()).filter(Boolean))];
    const b = s.benchmark || defaultBenchmark(kind(), list) || '';
    return { list: b && !list.includes(b) ? [...list, b] : list, bench: b };
  };

  const f = (v: number | null | undefined, d = 2, suf = '') => (v === null || v === undefined || !Number.isFinite(v) ? '—' : `${v.toFixed(d)}${suf}`);
  const px = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : Number(v.toPrecision(7)).toLocaleString('en-US', { maximumFractionDigits: 8 }));
  const usd = (v: number | undefined) => (v === undefined ? '—' : `$${v.toLocaleString('en-US', { maximumFractionDigits: 0 })}`);
  const sgnCls = (v: number | null) => (v === null ? '' : v > 0 ? 'gr-g' : v < 0 ? 'gr-r' : '');
  const regimeCls: Record<string, string> = { low: 'gr-lo', normal: '', high: 'gr-hi', extreme: 'gr-x' };
  const name = (sym: string) => cachedSymbol(kind(), sym)?.name;

  function row(sym: string, m: SymbolRisk, bench: string | null): string {
    const vs = volStop(m, s.k);
    const ov = orderValueFor(riskUsd(), m, s.k);
    const reg = volRegime(m.volPctile);
    const nm = name(sym);
    return `<tr${sym === chartSym() ? ' class="gr-cur"' : ''}>
      <td title="${esc(nm ?? sym)}"><b>${esc(sym)}</b>${nm ? `<div class="gr-n">${esc(nm.split(' · ').slice(-1)[0])}</div>` : ''}</td>
      <td>${px(m.last)}</td>
      <td class="${sgnCls(m.ret1d)}">${f(m.ret1d, 2, '%')}</td><td class="${sgnCls(m.ret5d)}">${f(m.ret5d, 2, '%')}</td><td class="${sgnCls(m.ret22d)}">${f(m.ret22d, 1, '%')}</td>
      <td>${f(m.volShort, 1, '%')}</td><td>${f(m.volLong, 1, '%')}</td><td>${f(m.volEwma, 1, '%')}</td>
      <td class="${reg ? regimeCls[reg] : ''}">${reg ? `${reg} (${f(m.volPctile, 0)})` : '—'}</td>
      <td>${f(m.var95, 2, '%')} / ${f(m.cvar95, 2, '%')}</td>
      <td class="gr-r">${m.maxDrawdown === null ? '—' : `${(m.maxDrawdown * 100).toFixed(1)}%`}</td>
      <td>${f(m.sharpe, 2)}</td><td>${f(m.z20, 2)}</td><td>${f(m.rsi14, 0)}</td>
      <td>${sym === bench ? '<i>bench</i>' : f(m.beta, 2)}</td><td>${sym === bench ? '' : f(m.corrBench, 2)}</td>
      <td>${vs ? `${px(vs.dist)} <span class="gr-n">(${vs.pct.toFixed(2)}%)</span>` : '—'}</td>
      <td><b>${usd(ov)}</b></td>
    </tr>`;
  }

  function corrHtml(r: RiskResponse): string {
    if (!r.corr || r.corr.symbols.length < 2) return '';
    const cell = (v: number | null) => {
      if (v === null) return '<td>—</td>';
      const a = Math.min(1, Math.abs(v));
      const bg = v >= 0 ? `rgba(38,166,154,${(a * 0.75).toFixed(2)})` : `rgba(239,83,80,${(a * 0.75).toFixed(2)})`;
      return `<td style="background:${bg}">${v.toFixed(2)}</td>`;
    };
    const syms = r.corr.symbols;
    return `<div class="gr-h">Correlation of daily returns (66 days)</div><div class="gr-scroll"><table class="gr-t gr-c"><tr><th></th>${syms.map((x) => `<th>${esc(x)}</th>`).join('')}</tr>${r.corr.matrix
      .map((rowv, i) => `<tr><th>${esc(syms[i])}</th>${rowv.map(cell).join('')}</tr>`)
      .join('')}</table></div>`;
  }

  function html(): string {
    const { list } = symbolsNow();
    const r = result;
    const skipped = r ? Object.entries(r.skipped) : [];
    return `<div class="gr">
      <div class="gr-row">
        <label>Symbols <input data-g="symbols" value="${esc(s.symbols.join(', '))}" placeholder="e.g. GC-PERP, PLTR-USD-PERP" title="The active feed's tickers, comma separated; the chart's symbol (${esc(chartSym() || '—')}) is always included"></label>
        <label>Benchmark <input data-g="benchmark" value="${esc(s.benchmark)}" placeholder="${esc(defaultBenchmark(kind(), list) ?? '')}" style="width:120px"></label>
        <label>History <select data-g="days">${[180, 365, 730].map((d) => `<option value="${d}"${d === s.days ? ' selected' : ''}>${d === 730 ? '2 years' : d === 365 ? '1 year' : '6 months'}</option>`).join('')}</select></label>
        <label>Risk $ <input data-g="riskUsd" type="number" min="0" step="any" value="${s.riskUsd || ''}" placeholder="${budget() ? budget().toFixed(2) : '0'}" style="width:80px" title="$ lost at the volatility stop (empty = the Prop calc's ÷N budget)"></label>
        <label>Stop k×σ <input data-g="k" type="number" min="0.25" max="10" step="0.25" value="${s.k}" style="width:56px"></label>
        <button data-g="run"${busy ? ' disabled' : ''}>${busy ? 'Running…' : '▶ Run'}</button>
      </div>
      <div class="gr-st">${esc(status)}${r ? ` · ${esc(r.engine)} · benchmark ${esc(r.benchmark ?? '—')} · ${list.length} symbols` : ''}</div>
      ${
        r
          ? `<div class="gr-scroll"><table class="gr-t"><tr><th>Symbol</th><th>Last</th><th>1D</th><th>5D</th><th>22D</th><th title="Annualised volatility, 22 days">Vol 22d</th><th title="Annualised volatility, 66 days">Vol 66d</th><th title="Exponentially weighted volatility">EWMA</th><th title="Where today's 22-day volatility sits in the last year (percentile)">Vol regime</th><th title="1-day historical VaR / CVaR at 95 %, % of price">VaR / CVaR 95</th><th>Max DD 1y</th><th title="Annualised, risk-free 0">Sharpe</th><th title="Price vs its 20-day mean, in standard deviations">Z 20</th><th>RSI 14</th><th title="To the benchmark, 66 days">Beta</th><th>Corr</th><th title="Volatility stop: k × daily σ of returns">Stop ${s.k}σ</th><th title="Order value that loses your $ risk at that stop (before spread and fees)">Order value for ${usd(riskUsd())}</th></tr>${Object.entries(r.symbols)
              .map(([k2, m]) => row(k2, m, r.benchmark))
              .join('')}</table></div>${corrHtml(r)}`
          : ''
      }
      ${skipped.length ? `<div class="gr-warn">⚠ Skipped: ${skipped.map(([k2, w]) => `${esc(k2)} (${esc(w)})`).join(' · ')}</div>` : ''}
      <div class="gr-note">Computed by Goldman Sachs' open-source <b>GS Quant</b> library (gs_quant.timeseries) on the feed's daily closes — offline, no Marquee account. VaR / CVaR are historical (the worst 5 % of the last year's days); Sharpe uses a 0 risk-free rate. The volatility stop and order value are a sizing guide before spread and fees: past volatility, not a forecast.</div>
    </div>`;
  }

  function render(): void {
    for (const b of bodies) b.innerHTML = html();
  }

  async function run(): Promise<void> {
    if (busy) return;
    const k = kind();
    if (!k) {
      status = 'Start a feed first (Home → Connect): the daily closes come from it.';
      return render();
    }
    const { list, bench } = symbolsNow();
    if (!list.length) {
      status = 'Add at least one symbol.';
      return render();
    }
    const ac = new AbortController();
    busy = ac;
    status = `Loading ${list.length} daily histories from ${k}…`;
    render();
    try {
      const now = Date.now();
      const from = now - (s.days + 5) * DAY_MS;
      const series: Record<string, { t: number[]; c: number[] }> = {};
      const failed: string[] = [];
      let i = 0;
      const worker = async () => {
        while (i < list.length && !ac.signal.aborted) {
          const sym = list[i++];
          try {
            const rb = await loadRange(k, sym, DAY_MS, from, now, ac.signal);
            const bars = toRiskBars(rb.bars);
            if (bars.t.length) series[sym] = bars;
            else failed.push(sym);
          } catch {
            failed.push(sym);
          }
          status = `Loaded ${Object.keys(series).length + failed.length} / ${list.length}…`;
          render();
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      if (!Object.keys(series).length) throw new Error(`no daily history from ${k} for ${list.join(', ')}`);
      status = 'GS Quant is computing…';
      render();
      result = await requestRisk({ series, benchmark: series[bench] ? bench : undefined, short: 22, long: 66, corrMax: 15 });
      for (const x of failed) result.skipped[x] = 'no daily history from this feed';
      status = `Updated ${new Date().toLocaleTimeString()}`;
    } catch (e) {
      status = `⚠ ${e instanceof Error ? e.message : String(e)}`;
    } finally {
      busy = undefined;
      render();
    }
  }

  function onInput(e: Event): void {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    const g = el.dataset.g;
    if (!g) return;
    if (g === 'symbols') s.symbols = el.value.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean).slice(0, 39);
    else if (g === 'benchmark') s.benchmark = el.value.trim();
    else if (g === 'days') s.days = Number(el.value) || 365;
    else if (g === 'riskUsd') s.riskUsd = Math.max(0, Number(el.value) || 0);
    else if (g === 'k') s.k = Math.min(10, Math.max(0.25, Number(el.value) || 1.5));
    save();
    // Sizing fields re-render the table at once; list fields wait for Run.
    if (e.type === 'change' && (g === 'riskUsd' || g === 'k') && result) render();
  }
  function onClick(e: Event): void {
    if ((e.target as HTMLElement).closest('[data-g="run"]')) void run();
  }

  // A new feed: its tickers differ — clear the typed list's result (the list itself is kept per session of use).
  setInterval(() => {
    const k = kind();
    if (k && k !== lastKind) {
      if (lastKind) {
        result = undefined;
        status = `Feed changed to ${k}: pick its symbols and press Run.`;
        if (bodies.size) render();
      }
      lastKind = k;
    }
  }, 2000);

  if (!document.getElementById('gs-risk-css')) {
    const st = document.createElement('style');
    st.id = 'gs-risk-css';
    st.textContent = `
.gr{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:min(1100px,92vw)}
.gr-row{display:flex;flex-wrap:wrap;gap:8px;align-items:end}
.gr-row label{display:flex;flex-direction:column;gap:2px;color:var(--muted,#a8957d);font-size:11px}
.gr-row input[data-g="symbols"]{width:280px}
.gr-row button{padding:5px 12px;font-weight:700}
.gr-st{color:var(--muted,#a8957d)}
.gr-scroll{overflow:auto;max-height:52vh}
.gr-t{border-collapse:collapse;width:100%}
.gr-t th,.gr-t td{padding:3px 6px;border-bottom:1px solid rgba(128,128,128,.25);text-align:right;white-space:nowrap}
.gr-t th:first-child,.gr-t td:first-child{text-align:left}
.gr-t th{position:sticky;top:0;background:var(--panel,#16110d);font-weight:600;font-size:11px}
.gr-c td{text-align:center;min-width:44px}
.gr-n{color:var(--muted,#a8957d);font-size:10px;font-weight:400}
.gr-cur td{background:rgba(242,183,5,.08)}
.gr-g{color:#26a69a}.gr-r{color:#ef5350}
.gr-lo{color:#4fc3f7}.gr-hi{color:#ffb74d}.gr-x{color:#ef5350;font-weight:700}
.gr-h{font-weight:700;margin-top:4px}
.gr-warn{color:#f2b705}
.gr-note{color:var(--muted,#a8957d);font-size:11px;border-top:1px solid rgba(128,128,128,.25);padding-top:5px}`;
    document.head.append(st);
  }

  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'gs-risk',
        title: '📐 Risk — GS Quant',
        build: (outer: HTMLElement) => {
          const body = document.createElement('div');
          outer.replaceChildren(body);
          bodies.add(body);
          render();
          body.addEventListener('input', onInput);
          body.addEventListener('change', onInput);
          body.addEventListener('click', onClick);
          body.addEventListener('keydown', (e) => {
            if ((e as KeyboardEvent).key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT') void run();
          });
          return () => {
            bodies.delete(body);
            body.removeEventListener('input', onInput);
            body.removeEventListener('change', onInput);
            body.removeEventListener('click', onClick);
          };
        },
      },
    }),
  );

  // ── Ribbon: Tools → Risk ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="toolsR"]');
  const group = document.createElement('div');
  group.className = 'rgroup';
  group.innerHTML = `<div class="rrow"><button class="rbig" id="gsRiskBtn" title="Volatility, VaR, drawdown, beta, correlation and volatility-based sizing for the feed's symbols (GS Quant)"><span>📐</span>Risk</button></div><div class="rcap">GS Quant</div>`;
  pane?.append(group);
  group.querySelector('#gsRiskBtn')?.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'gs-risk' } })));
}
