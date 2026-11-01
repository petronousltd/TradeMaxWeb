import { expectancyObjective } from '../backtest/optimize';
import { runPortfolio, PortfolioDataset, PortfolioResult } from '../backtest/portfolio';
import { namedObjective, numericPaths, optimizeRules, RuleOptimizeResult, RuleParamSpace, runRuleBacktest, walkForwardRules } from '../backtest/rulesBacktest';
import { BacktestStats, EquityPoint } from '../backtest/stats';
import { Trade } from '../core/types';
import { parseTradesCsv } from '../feeds/replay';
import { SyntheticFeed } from '../feeds/synthetic';
import { RiskConfig } from '../strategy/risk';
import { parseCondition, printCondition, RULE_PRESETS, RuleStrategy, RuleStrategyInput, SERIES_SPECS, validateStrategy } from '../strategy/rules';
import { parseRecording } from '../workflow/recorder';
import { maxOf, minOf } from '../core/arrayStats';

/**
 * No-code rule strategy builder: edit conditions in the compact text syntax (live parse errors), stop / target /
 * risk / session, then Backtest, Optimize (grid or genetic over JSON paths), Walk-forward or Portfolio
 * (several synthetic seeds and/or CSV files). Strategies persist to localStorage and export/import as JSON.
 *
 * Renders entirely inside `root`; no element ids are used, so several instances can coexist.
 */
export interface StrategyBuilderDeps {
  /** Tape for Backtest / Optimize / Walk-forward. */
  getTrades(): Promise<Trade[]>;
  /** Footprint row size for getTrades() data and uploaded portfolio CSVs. */
  rowSize(): number;
  /** Shown as a "Run live" button when provided. */
  onRunLive?(strategy: RuleStrategy): void;
  /** Optional default timeframe (ms) used when the strategy has none. */
  timeframeMs?(): number;
}

const STORE_KEY = 'trademax.ruleStrategies';
const SYNTH_ROW = 0.5;
const SYNTH_START = Date.UTC(2026, 0, 4, 17, 0);

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const r2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : x > 0 ? '∞' : '—');
const cls = (x: number) => (x >= 0 ? 'pos' : 'neg');

const RISK_FIELDS: Array<[keyof RiskConfig, string]> = [
  ['riskPerTrade', 'Risk per trade'],
  ['pointValue', 'Point value'],
  ['qtyStep', 'Qty step'],
  ['maxQty', 'Max qty'],
  ['maxConsecutiveLosses', 'Max consecutive losses'],
  ['maxTradesPerSession', 'Max trades / session'],
  ['dailyLossLimit', 'Daily loss limit'],
];

const COND_FIELDS = [
  ['longEntry', 'Long entry'],
  ['longExit', 'Long exit (optional)'],
  ['shortEntry', 'Short entry'],
  ['shortExit', 'Short exit (optional)'],
] as const;

function injectStyle(): void {
  if (document.getElementById('ruleBuilderStyle')) return;
  const st = document.createElement('style');
  st.id = 'ruleBuilderStyle';
  st.textContent = `
.ruleBuilder textarea { width: 100%; box-sizing: border-box; font-family: ui-monospace, Consolas, monospace; font-size: 11px; resize: vertical; }
.ruleBuilder .rbStatus { font-size: 10px; min-height: 12px; word-break: break-word; }
.ruleBuilder .rbRanges input { width: 64px; }
.ruleBuilder .rbRanges input[data-f='path'] { width: 150px; }
.ruleBuilder table { border-collapse: collapse; font-size: 11px; }
.ruleBuilder td, .ruleBuilder th { padding: 1px 4px; text-align: right; }
.ruleBuilder td:first-child, .ruleBuilder th:first-child { text-align: left; }
.ruleBuilder details { margin: 4px 0; }
.ruleBuilder summary { cursor: pointer; color: var(--muted); font-size: 11px; }
.ruleBuilder .rbScroll { overflow-x: auto; }`;
  document.head.appendChild(st);
}

export class StrategyBuilderPanel {
  private readonly el: HTMLDivElement;
  private busy = false;
  private lastOpt?: RuleOptimizeResult;

  constructor(
    readonly root: HTMLElement,
    private readonly deps: StrategyBuilderDeps,
  ) {
    injectStyle();
    this.el = document.createElement('div');
    this.el.className = 'ruleBuilder';
    this.el.innerHTML = this.template();
    this.q('paths').id = `rbPaths${Math.random().toString(36).slice(2, 10)}`;
    root.appendChild(this.el);
    this.wire();
    this.refreshSaved();
    this.setStrategy(RULE_PRESETS['vwap-reclaim']);
    this.q<HTMLSelectElement>('preset').value = 'vwap-reclaim';
  }

  /** Remove the panel's DOM. */
  destroy(): void {
    this.el.remove();
  }

  /** Current form as a validated strategy (undefined and errors shown when invalid). */
  getStrategy(): RuleStrategy | undefined {
    const { input, errors } = this.readForm();
    const v = validateStrategy(input);
    const all = [...errors, ...(v.ok ? [] : v.errors)];
    this.showErrors(all);
    return all.length === 0 && v.ok ? v.strategy : undefined;
  }

  /** Load a strategy into the form. Optimizer ranges are re-seeded unless `keepRanges`. */
  setStrategy(s: RuleStrategy | RuleStrategyInput, keepRanges = false): void {
    const v = validateStrategy(s);
    if (!v.ok) {
      this.showErrors(v.errors);
      return;
    }
    if (!keepRanges) this.q('ranges').innerHTML = '';
    const st = v.strategy;
    this.setVal('name', st.name);
    this.setVal('tf', String((st.timeframeMs ?? this.deps.timeframeMs?.() ?? 60_000) / 1000));
    this.setVal(
      'params',
      Object.entries(st.params ?? {})
        .map(([k, x]) => `${k} = ${x}`)
        .join('\n'),
    );
    this.setVal('longEntry', st.long ? printCondition(st.long.entry) : '');
    this.setVal('longExit', st.long?.exit ? printCondition(st.long.exit) : '');
    this.setVal('shortEntry', st.short ? printCondition(st.short.entry) : '');
    this.setVal('shortExit', st.short?.exit ? printCondition(st.short.exit) : '');
    this.setVal('stopType', st.stop.type);
    this.setVal('stopValue', String(st.stop.value));
    this.setVal('stopAtr', String(st.stop.atrPeriod ?? 14));
    this.setVal('stopBuffer', String(st.stop.buffer ?? 0));
    this.setVal('targetType', st.target.type);
    this.setVal('targetValue', String(st.target.value));
    this.setVal('targetAtr', String(st.target.atrPeriod ?? 14));
    this.setVal('maxBars', String(st.maxBarsInTrade ?? 0));
    for (const [k] of RISK_FIELDS) this.setVal(`risk_${k}`, st.risk[k] !== undefined ? String(st.risk[k]) : '');
    const ses = st.session;
    this.q<HTMLInputElement>('sesOn').checked = !!ses;
    this.setVal('sesTz', ses?.tz ?? 'America/New_York');
    this.setVal('sesStart', ses?.start ?? '09:30');
    this.setVal('sesMinutes', String(ses?.minutes ?? 390));
    this.setVal('sesReset', ses?.resetAt ?? '');
    this.q<HTMLInputElement>('sesFlat').checked = !!ses?.flatOutside;
    this.refreshAll();
  }

  // ── DOM ───────────────────────────────────────────────────────────────────

  private q<T extends HTMLElement = HTMLInputElement>(k: string): T {
    const e = this.el.querySelector<T>(`[data-k="${k}"]`);
    if (!e) throw new Error(`builder: missing element ${k}`);
    return e;
  }
  private val(k: string): string {
    return (this.q<HTMLInputElement>(k).value ?? '').trim();
  }
  private num(k: string, fallback: number): number {
    const v = this.val(k);
    const n = Number(v);
    return v !== '' && Number.isFinite(n) ? n : fallback;
  }
  private setVal(k: string, v: string): void {
    this.q<HTMLInputElement>(k).value = v;
  }

  private template(): string {
    const presets = Object.entries(RULE_PRESETS)
      .map(([k, p]) => `<option value="${esc(k)}">${esc(p.name)}</option>`)
      .join('');
    const conds = COND_FIELDS.map(
      ([k, label]) => `<label style="display:block">${label}</label>
        <textarea data-k="${k}" rows="2" spellcheck="false"></textarea>
        <div class="rbStatus muted" data-k="${k}Status"></div>`,
    ).join('');
    const risk = RISK_FIELDS.map(([k, label]) => `<label>${label} <input data-k="risk_${k}" type="number" step="any" placeholder="default" /></label>`).join('');
    const help = Object.entries(SERIES_SPECS)
      .map(([k, s]) => `<b>${esc(k)}</b> — ${esc(s.help)}`)
      .join('<br/>');
    return `
      <div class="form">
        <label>Preset <select data-k="preset"><option value="">— custom —</option>${presets}</select></label>
        <label>Saved <span><select data-k="saved"></select> <button data-k="load">Load</button> <button data-k="del">✕</button></span></label>
        <label>Name <input data-k="name" type="text" /></label>
        <label>Timeframe (s) <input data-k="tf" type="number" min="1" step="1" /></label>
      </div>
      <h4>Conditions</h4>
      ${conds}
      <label style="display:block">Parameters (<code>name = value</code> per line, use as <code>$name</code>)</label>
      <textarea data-k="params" rows="2" spellcheck="false"></textarea>
      <div class="rbStatus muted" data-k="paramsStatus"></div>
      <details><summary>Syntax &amp; series</summary><div class="muted" style="font-size:10px">
        Comparators: <code>&gt; &lt; &gt;= &lt;= crossesAbove crossesBelow</code>; groups: <code>AND OR NOT ( )</code>;
        math: <code>+ - * /</code>; offsets: <code>close[1]</code> = previous closed bar.<br/>${help}</div></details>
      <h4>Stop / target</h4>
      <div class="form">
        <label>Stop <span><select data-k="stopType"><option value="atr">ATR ×</option><option value="ticks">ticks</option><option value="percent">%</option><option value="swing">swing (bars)</option></select>
          <input data-k="stopValue" type="number" step="any" /></span></label>
        <label>Stop ATR period / swing buffer (ticks) <span><input data-k="stopAtr" type="number" step="1" min="1" /> <input data-k="stopBuffer" type="number" step="any" min="0" /></span></label>
        <label>Target <span><select data-k="targetType"><option value="r">R ×</option><option value="ticks">ticks</option><option value="atr">ATR ×</option><option value="none">none</option></select>
          <input data-k="targetValue" type="number" step="any" /></span></label>
        <label>Target ATR period <input data-k="targetAtr" type="number" step="1" min="1" /></label>
        <label>Max bars in trade (0 = off) <input data-k="maxBars" type="number" step="1" min="0" /></label>
      </div>
      <h4>Risk</h4>
      <div class="form">${risk}</div>
      <h4>Session</h4>
      <div class="form">
        <label><span><input data-k="sesOn" type="checkbox" /> restrict entries to a session window</span></label>
        <label>Time zone <input data-k="sesTz" type="text" /></label>
        <label>Start (HH:MM) <input data-k="sesStart" type="text" size="5" /></label>
        <label>Minutes <input data-k="sesMinutes" type="number" step="1" min="1" max="1440" /></label>
        <label>Reset VWAP/CVD at (blank = start) <input data-k="sesReset" type="text" size="5" /></label>
        <label><span><input data-k="sesFlat" type="checkbox" /> flatten outside the window</span></label>
      </div>
      <div class="rbStatus" data-k="errors"></div>
      <h4>Backtest settings</h4>
      <div class="form">
        <label>Commission / contract <input data-k="comm" type="number" step="any" value="1.24" /></label>
        <label>Slippage (rows) <input data-k="slip" type="number" step="any" value="0.25" /></label>
        <label>Starting capital <input data-k="cap" type="number" value="25000" /></label>
      </div>
      <div class="btnrow">
        <button data-k="runBt" class="primary">Backtest</button>
        <button data-k="runOpt">Optimize</button>
        <button data-k="runWf">Walk-forward</button>
        <button data-k="runPf">Portfolio</button>
        ${this.deps.onRunLive ? '<button data-k="runLive">Run live</button>' : ''}
      </div>
      <div class="btnrow">
        <button data-k="save">Save</button>
        <button data-k="export">Export JSON</button>
        <button data-k="import">Import JSON</button>
        <input data-k="importFile" type="file" accept=".json,application/json" style="display:none" />
      </div>
      <details data-k="optBox"><summary>Optimizer &amp; walk-forward settings</summary>
        <div class="rbScroll"><table class="rbRanges"><thead><tr><th>JSON path</th><th>min</th><th>max</th><th>step</th><th></th></tr></thead><tbody data-k="ranges"></tbody></table></div>
        <datalist data-k="paths"></datalist>
        <div class="btnrow"><button data-k="addRange">+ range</button></div>
        <div class="form">
          <label>Method <select data-k="method"><option value="grid">Grid</option><option value="genetic">Genetic</option></select></label>
          <label>Objective <select data-k="objective"><option value="expectancyR">Expectancy (R)</option><option value="netPnl">Net P&amp;L</option><option value="profitFactor">Profit factor</option><option value="sharpe">Sharpe (per trade)</option></select></label>
          <label>Min trades <input data-k="minTrades" type="number" value="10" min="0" /></label>
          <label>Genetic population / generations / seed <span><input data-k="gPop" type="number" value="20" min="2" style="width:44px" /> <input data-k="gGen" type="number" value="10" min="1" style="width:44px" /> <input data-k="gSeed" type="number" value="1" style="width:44px" /></span></label>
          <label>Walk-forward folds / IS fraction <span><input data-k="wfFolds" type="number" value="4" min="1" style="width:44px" /> <input data-k="wfIs" type="number" value="0.7" step="0.05" min="0.05" max="0.95" style="width:52px" /></span></label>
        </div>
      </details>
      <details data-k="pfBox"><summary>Portfolio settings</summary>
        <div class="form">
          <label>Synthetic seeds (comma separated) <input data-k="pfSeeds" type="text" value="1, 2, 3" /></label>
          <label>Synthetic hours each <input data-k="pfHours" type="number" value="24" min="1" /></label>
          <label>CSV / recording files <input data-k="pfFiles" type="file" multiple accept=".csv,.txt,.ndjson,.gz" /></label>
          <label>Allocation <select data-k="pfAlloc"><option value="equal">Equal capital (native sizing)</option><option value="fixed-risk">Fixed risk per trade (R × risk)</option></select></label>
          <label>Max concurrent positions (0 = ∞) <input data-k="pfMax" type="number" value="0" min="0" /></label>
        </div>
      </details>
      <canvas data-k="equity" style="width:100%;height:70px"></canvas>
      <div data-k="out" class="crowd"></div>`;
  }

  private wire(): void {
    for (const [k] of COND_FIELDS) this.q(k).addEventListener('input', () => this.refreshCond(k));
    this.q('params').addEventListener('input', () => this.refreshAll());
    this.el.addEventListener('change', (e) => {
      const k = (e.target as HTMLElement).dataset.k;
      if (k && !['preset', 'saved', 'importFile', 'pfFiles', 'method', 'objective'].includes(k)) this.refreshAll(false);
    });
    this.q<HTMLSelectElement>('preset').addEventListener('change', () => {
      const p = RULE_PRESETS[this.q<HTMLSelectElement>('preset').value];
      if (p) this.setStrategy(p);
    });
    this.q('load').addEventListener('click', () => {
      const s = this.loadStore()[this.q<HTMLSelectElement>('saved').value];
      if (s) this.setStrategy(s);
    });
    this.q('del').addEventListener('click', () => {
      const name = this.q<HTMLSelectElement>('saved').value;
      if (!name || !confirm(`Delete saved strategy "${name}"?`)) return;
      const store = this.loadStore();
      delete store[name];
      this.writeStore(store);
      this.refreshSaved();
    });
    this.q('save').addEventListener('click', () => {
      const s = this.getStrategy();
      if (!s) return;
      const store = this.loadStore();
      store[s.name] = s;
      this.writeStore(store);
      this.refreshSaved(s.name);
      this.out(`<div class="muted">Saved “${esc(s.name)}”.</div>`);
    });
    this.q('export').addEventListener('click', () => {
      const s = this.getStrategy();
      if (s) download(`${s.name.replace(/[^\w-]+/g, '_') || 'strategy'}.json`, JSON.stringify(s, null, 2), 'application/json');
    });
    this.q('import').addEventListener('click', () => this.q('importFile').click());
    this.q<HTMLInputElement>('importFile').addEventListener('change', async (e) => {
      const input = e.target as HTMLInputElement;
      const f = input.files?.[0];
      input.value = '';
      if (!f) return;
      try {
        const v = validateStrategy(JSON.parse(await f.text()));
        if (!v.ok) return this.showErrors(v.errors);
        this.setStrategy(v.strategy);
        this.q<HTMLSelectElement>('preset').value = '';
        this.out(`<div class="muted">Imported “${esc(v.strategy.name)}”.</div>`);
      } catch (err) {
        this.showErrors([`import: ${String(err)}`]);
      }
    });
    this.q('addRange').addEventListener('click', () => this.addRange());
    this.q('ranges').addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest('button[data-rm]');
      if (b) b.closest('tr')?.remove();
    });

    this.q('runBt').addEventListener('click', () => this.run('bt'));
    this.q('runOpt').addEventListener('click', () => this.run('opt'));
    this.q('runWf').addEventListener('click', () => this.run('wf'));
    this.q('runPf').addEventListener('click', () => this.run('pf'));
    if (this.deps.onRunLive)
      this.q('runLive').addEventListener('click', () => {
        const s = this.getStrategy();
        if (s) this.deps.onRunLive!(s);
      });
    this.el.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).dataset.k === 'applyBest' && this.lastOpt?.bestStrategy) {
        this.setStrategy(this.lastOpt.bestStrategy, true);
        this.q<HTMLSelectElement>('preset').value = '';
      }
    });
  }

  // ── Form ↔ strategy ───────────────────────────────────────────────────────

  private readParams(): { params: Record<string, number>; errors: string[] } {
    const params: Record<string, number> = {};
    const errors: string[] = [];
    this.val('params')
      .split(/[\n;,]+/)
      .map((l) => l.trim())
      .filter(Boolean)
      .forEach((line) => {
        const m = /^\$?([A-Za-z_]\w*)\s*[=:]\s*(-?[\d.]+(?:e[+-]?\d+)?)$/i.exec(line);
        if (!m || !Number.isFinite(Number(m[2]))) errors.push(`params: cannot read "${line}" (use name = number)`);
        else params[m[1]] = Number(m[2]);
      });
    return { params, errors };
  }

  private readForm(): { input: RuleStrategyInput; errors: string[] } {
    const { params, errors } = this.readParams();
    const risk: Partial<RiskConfig> = {};
    for (const [k] of RISK_FIELDS) {
      const v = this.val(`risk_${k}`);
      if (v !== '') risk[k] = Number(v);
    }
    const side = (entry: string, exit: string) => {
      const en = this.val(entry);
      const ex = this.val(exit);
      if (!en) {
        if (ex) errors.push(`${exit}: an exit needs an entry condition`);
        return undefined;
      }
      return ex ? { entry: en, exit: ex } : { entry: en };
    };
    const stopType = this.val('stopType') as RuleStrategy['stop']['type'];
    const targetType = this.val('targetType') as RuleStrategy['target']['type'];
    const input: RuleStrategyInput = {
      name: this.val('name'),
      timeframeMs: Math.round(this.num('tf', 60) * 1000),
      stop: {
        type: stopType,
        value: this.num('stopValue', NaN),
        ...(stopType === 'atr' ? { atrPeriod: this.num('stopAtr', 14) } : {}),
        ...(stopType === 'swing' ? { buffer: this.num('stopBuffer', 0) } : {}),
      },
      target: { type: targetType, value: targetType === 'none' ? 0 : this.num('targetValue', NaN), ...(targetType === 'atr' ? { atrPeriod: this.num('targetAtr', 14) } : {}) },
      risk,
    };
    if (Object.keys(params).length) input.params = params;
    const long = side('longEntry', 'longExit');
    const short = side('shortEntry', 'shortExit');
    if (long) input.long = long;
    if (short) input.short = short;
    const maxBars = this.num('maxBars', 0);
    if (maxBars > 0) input.maxBarsInTrade = maxBars;
    if (this.q<HTMLInputElement>('sesOn').checked) {
      input.session = { tz: this.val('sesTz'), start: this.val('sesStart'), minutes: this.num('sesMinutes', NaN) };
      if (this.val('sesReset')) input.session.resetAt = this.val('sesReset');
      if (this.q<HTMLInputElement>('sesFlat').checked) input.session.flatOutside = true;
    }
    return { input, errors };
  }

  private refreshCond(k: string): void {
    const text = this.val(k);
    const st = this.q(`${k}Status`);
    if (!text) {
      st.className = 'rbStatus muted';
      st.textContent = k.endsWith('Exit') ? 'no exit rule (stop/target only)' : 'side disabled';
      return;
    }
    try {
      const canonical = printCondition(parseCondition(text));
      st.className = 'rbStatus muted';
      st.textContent = `✓ ${canonical}`;
    } catch (e) {
      st.className = 'rbStatus neg';
      st.textContent = (e as Error).message;
    }
  }

  private refreshAll(conds = true): void {
    if (conds) for (const [k] of COND_FIELDS) this.refreshCond(k);
    const { errors } = this.readParams();
    const ps = this.q('paramsStatus');
    ps.className = errors.length ? 'rbStatus neg' : 'rbStatus muted';
    ps.textContent = errors.join('; ');
    const s = this.getStrategy();
    if (s) this.refreshPaths(s);
  }

  private showErrors(errors: string[]): void {
    const e = this.q('errors');
    e.className = errors.length ? 'rbStatus neg' : 'rbStatus muted';
    e.innerHTML = errors.length ? errors.map((x) => `<div>${esc(x)}</div>`).join('') : '✓ strategy valid';
  }

  private refreshPaths(s: RuleStrategy): void {
    const dl = this.q('paths');
    dl.innerHTML = numericPaths(s)
      .map((p) => `<option value="${esc(p.path)}">${p.value}</option>`)
      .join('');
    if (this.q('ranges').children.length === 0) {
      // Seed sensible defaults: every parameter plus the stop / target multiples.
      for (const p of numericPaths(s).filter((x) => x.path.startsWith('params.') || x.path === 'stop.value' || x.path === 'target.value').slice(0, 3)) {
        const v = p.value;
        const step = Number.isInteger(v) && Math.abs(v) >= 2 ? Math.max(1, Math.round(v / 4)) : Number((Math.abs(v) / 2 || 0.1).toFixed(4));
        this.addRange(p.path, Number((v - step).toFixed(6)), Number((v + step).toFixed(6)), step);
      }
    }
  }

  private addRange(path = '', min = 0, max = 0, step = 1): void {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td><input data-f="path" type="text" list="${this.q('paths').id}" value="${esc(path)}" /></td>
      <td><input data-f="min" type="number" step="any" value="${min}" /></td>
      <td><input data-f="max" type="number" step="any" value="${max}" /></td>
      <td><input data-f="step" type="number" step="any" value="${step}" /></td>
      <td><button data-rm="1">✕</button></td>`;
    this.q('ranges').appendChild(tr);
  }

  private readSpace(): RuleParamSpace {
    const space: RuleParamSpace = {};
    for (const tr of Array.from(this.q('ranges').querySelectorAll('tr'))) {
      const f = (n: string) => (tr.querySelector(`[data-f="${n}"]`) as HTMLInputElement).value.trim();
      const path = f('path');
      if (!path) continue;
      const min = Number(f('min'));
      const max = Number(f('max'));
      const step = Number(f('step'));
      if (![min, max, step].every(Number.isFinite) || step <= 0 || max < min) throw new Error(`Range for '${path}': need min ≤ max and step > 0`);
      space[path] = { min, max, step };
    }
    if (Object.keys(space).length === 0) throw new Error('Add at least one parameter range (Optimizer settings).');
    return space;
  }

  // ── Storage ───────────────────────────────────────────────────────────────

  private loadStore(): Record<string, RuleStrategy> {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      const obj = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const out: Record<string, RuleStrategy> = {};
      for (const [k, v] of Object.entries(obj)) {
        const r = validateStrategy(v);
        if (r.ok) out[k] = r.strategy;
      }
      return out;
    } catch {
      return {};
    }
  }

  private writeStore(s: Record<string, RuleStrategy>): void {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(s));
    } catch (e) {
      this.showErrors([`save failed: ${String(e)}`]);
    }
  }

  private refreshSaved(select?: string): void {
    const names = Object.keys(this.loadStore()).sort();
    const sel = this.q<HTMLSelectElement>('saved');
    sel.innerHTML = names.length ? names.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join('') : '<option value="">(none saved)</option>';
    if (select) sel.value = select;
  }

  // ── Runs ──────────────────────────────────────────────────────────────────

  private out(html: string): void {
    this.q('out').innerHTML = html;
  }

  private settings() {
    const rowSize = this.deps.rowSize();
    return {
      rowSize,
      commissionPerContract: this.num('comm', 0),
      slippageRows: this.num('slip', 0),
      startingCapital: this.num('cap', 25_000),
    };
  }

  private objective() {
    const name = this.val('objective') as 'expectancyR' | 'netPnl' | 'profitFactor' | 'sharpe';
    const minTrades = this.num('minTrades', 10);
    return name === 'expectancyR' ? expectancyObjective(minTrades) : namedObjective(name, minTrades);
  }

  private run(kind: 'bt' | 'opt' | 'wf' | 'pf'): void {
    if (this.busy) return;
    const strategy = this.getStrategy();
    if (!strategy) return this.out('<div class="neg">Fix the strategy errors first.</div>');
    this.busy = true;
    const buttons = Array.from(this.el.querySelectorAll<HTMLButtonElement>('.btnrow button'));
    buttons.forEach((b) => (b.disabled = true));
    this.out('<div class="muted">Running…</div>');
    setTimeout(async () => {
      try {
        if (kind === 'pf') await this.runPortfolio(strategy);
        else {
          const trades = await this.deps.getTrades();
          if (trades.length === 0) throw new Error('No trades in the selected data source.');
          const st = this.settings();
          const base = {
            rowSize: st.rowSize,
            commissionPerContract: st.commissionPerContract,
            slippage: st.slippageRows * st.rowSize,
            startingCapital: st.startingCapital,
          };
          if (kind === 'bt') {
            const res = runRuleBacktest(trades, strategy, base);
            this.out(statsTable(res.stats, `${trades.length.toLocaleString()} prints · ${res.bars} bars`) + exitBreakdown(res.trades.map((t) => t.exitKind)));
            drawEquity(this.q<HTMLCanvasElement>('equity'), res.equity);
          } else if (kind === 'opt') {
            const space = this.readSpace();
            const method = this.val('method') as 'grid' | 'genetic';
            const opt = optimizeRules(trades, strategy, {
              space,
              base,
              objective: this.objective(),
              method,
              genetic: { population: this.num('gPop', 20), generations: this.num('gGen', 10), seed: this.num('gSeed', 1) },
            });
            this.lastOpt = opt;
            this.out(optTable(opt, Object.keys(space), method));
            if (opt.bestStrategy) drawEquity(this.q<HTMLCanvasElement>('equity'), runRuleBacktest(trades, opt.bestStrategy, base).equity);
          } else {
            const wf = walkForwardRules(trades, strategy, {
              space: this.readSpace(),
              base,
              objective: this.objective(),
              method: this.val('method') as 'grid' | 'genetic',
              genetic: { population: this.num('gPop', 20), generations: this.num('gGen', 10), seed: this.num('gSeed', 1) },
              folds: this.num('wfFolds', 4),
              inSampleFraction: this.num('wfIs', 0.7),
            });
            let eq = st.startingCapital;
            const pts: EquityPoint[] = [{ ts: wf.folds[0]?.outOfSample.from ?? 0, equity: eq }];
            for (const t of wf.oosTrades) pts.push({ ts: t.exitTs, equity: (eq += t.pnl) });
            drawEquity(this.q<HTMLCanvasElement>('equity'), pts);
            this.out(
              `<h4>Walk-forward (${wf.folds.length} folds)</h4><div class="rbScroll"><table><tr><th>Fold</th><th>Params (IS best)</th><th>IS R</th><th>OOS R</th><th>OOS n</th><th></th></tr>
              ${wf.folds
                .map((f) => {
                  const flag = f.isStats.count === 0 ? 'no IS trades' : f.overfit ? '⚠ overfit' : '';
                  const p = f.params ? Object.entries(f.params).map(([k, v]) => `${esc(k)}=${v}`).join(', ') : '—';
                  return `<tr><td>${f.index + 1}</td><td>${p}</td><td>${r2(f.isStats.expectancyR)}</td><td class="${cls(f.oosStats.expectancyR)}">${r2(f.oosStats.expectancyR)}</td><td>${f.oosStats.count}</td><td>${flag}</td></tr>`;
                })
                .join('')}</table></div>` +
                (wf.oosStats.count === 0
                  ? '<div class="muted">No out-of-sample trades — nothing to judge.</div>'
                  : `<div>Out-of-sample: <b class="${cls(wf.oosStats.expectancyR)}">${r2(wf.oosStats.expectancyR)} R</b> over ${wf.oosStats.count} trades${wf.overfit ? ' — <span class="neg">overfitting suspected</span>' : ''}</div>` +
                    statsTable(wf.oosStats, 'out-of-sample trades only')),
            );
          }
        }
      } catch (e) {
        this.out(`<div class="neg">${esc(String((e as Error).message ?? e))}</div>`);
      } finally {
        this.busy = false;
        buttons.forEach((b) => (b.disabled = false));
      }
    }, 20);
  }

  private async runPortfolio(strategy: RuleStrategy): Promise<void> {
    const st = this.settings();
    const hours = Math.max(1, this.num('pfHours', 24));
    const datasets: PortfolioDataset[] = [];
    const seeds = this.val('pfSeeds')
      .split(/[\s,;]+/)
      .filter(Boolean)
      .map(Number);
    if (seeds.some((s) => !Number.isInteger(s))) throw new Error('Seeds must be integers, e.g. "1, 2, 3".');
    for (const seed of seeds)
      datasets.push({ symbol: `SYN-${seed}`, rowSize: SYNTH_ROW, trades: new SyntheticFeed({ seed, startTs: SYNTH_START }).generate(hours * 3600).trades });
    for (const f of Array.from(this.q<HTMLInputElement>('pfFiles').files ?? [])) {
      const trades = /\.ndjson/.test(f.name) ? (await parseRecording(f)).trades : parseTradesCsv(await f.text());
      if (trades.length === 0) throw new Error(`${f.name}: no trades parsed`);
      let symbol = f.name.replace(/\.(csv|txt|ndjson|gz)+$/gi, '');
      while (datasets.some((d) => d.symbol === symbol)) symbol += "'";
      datasets.push({ symbol, rowSize: st.rowSize, trades });
    }
    if (datasets.length === 0) throw new Error('Add synthetic seeds and/or CSV files in Portfolio settings.');
    const p = runPortfolio(datasets, strategy, {
      startingCapital: st.startingCapital,
      allocation: this.val('pfAlloc') as 'equal' | 'fixed-risk',
      maxConcurrent: this.num('pfMax', 0),
      commissionPerContract: st.commissionPerContract,
      slippageRows: st.slippageRows,
    });
    drawEquity(this.q<HTMLCanvasElement>('equity'), p.equity);
    this.out(portfolioHtml(p));
  }
}

// ── Rendering helpers ───────────────────────────────────────────────────────

function statsTable(s: BacktestStats, data: string): string {
  return `<table>
    <tr><td>Data</td><td>${esc(data)}</td></tr>
    <tr><td>Trades</td><td>${s.count} (${(s.winRate * 100).toFixed(0)}% win)</td></tr>
    <tr><td>Net P&amp;L</td><td class="${cls(s.netPnl)}">${s.netPnl.toFixed(2)}</td></tr>
    <tr><td>Expectancy</td><td class="${cls(s.expectancyR)}">${r2(s.expectancyR)} R</td></tr>
    <tr><td>Profit factor</td><td>${r2(s.profitFactor)}</td></tr>
    <tr><td>Avg win / loss</td><td>${r2(s.avgWinR)} R / ${r2(s.avgLossR)} R</td></tr>
    <tr><td>Max drawdown</td><td>${s.maxDrawdown.toFixed(0)} (${(s.maxDrawdownPct * 100).toFixed(1)}%)</td></tr>
    <tr><td>Sharpe / Sortino (per trade)</td><td>${r2(s.sharpe)} / ${r2(s.sortino)}</td></tr>
    <tr><td>Longest losing streak</td><td>${s.longestLosingStreak}</td></tr>
  </table>${s.count < 30 ? '<div class="muted">Fewer than 30 trades — not statistically meaningful.</div>' : ''}`;
}

function exitBreakdown(kinds: string[]): string {
  if (kinds.length === 0) return '';
  const c = new Map<string, number>();
  for (const k of kinds) c.set(k, (c.get(k) ?? 0) + 1);
  return `<div class="muted">Exits: ${[...c].map(([k, n]) => `${esc(k)} ${n}`).join(' · ')}</div>`;
}

function optTable(opt: RuleOptimizeResult, keys: string[], method: string): string {
  const top = opt.evaluations.slice(0, 10);
  const short = (k: string) => esc(k.split('.').slice(-2).join('.'));
  const rows = top
    .map(
      (e, i) => `<tr><td>${i + 1}</td>${keys.map((k) => `<td>${e.params[k]}</td>`).join('')}<td>${e.score === -Infinity ? (e.error ? 'invalid' : 'rejected') : r2(e.score)}</td>
        <td>${e.stats.count}</td><td>${(e.stats.winRate * 100).toFixed(0)}%</td><td class="${cls(e.stats.expectancyR)}">${r2(e.stats.expectancyR)}</td>
        <td class="${cls(e.stats.netPnl)}">${e.stats.netPnl.toFixed(0)}</td><td>${r2(e.stats.profitFactor)}</td><td>${e.stats.maxDrawdown.toFixed(0)}</td></tr>`,
    )
    .join('');
  const best = opt.best
    ? `<div>Best: ${keys.map((k) => `${esc(k)} = <b>${opt.best!.params[k]}</b>`).join(', ')} → score <b>${r2(opt.best.score)}</b>
        <button data-k="applyBest">Apply best</button></div>${statsTable(opt.best.stats, 'best parameter set (in-sample)')}`
    : '<div class="neg">No parameter set met the objective (too few trades?). Lower “Min trades” or widen the ranges.</div>';
  return `<h4>Optimizer (${esc(method)}, ${opt.evaluations.length} evaluations)</h4>${best}
    <h4>Top 10</h4><div class="rbScroll"><table><tr><th>#</th>${keys.map((k) => `<th title="${esc(k)}">${short(k)}</th>`).join('')}<th>Score</th><th>n</th><th>Win</th><th>Exp R</th><th>Net</th><th>PF</th><th>DD</th></tr>${rows}</table></div>
    <div class="muted">In-sample results — confirm with Walk-forward before trusting them.</div>`;
}

function portfolioHtml(p: PortfolioResult): string {
  const sym = p.symbols
    .map((s) => {
      const st = s.result.stats;
      return `<tr><td>${esc(s.symbol)}</td><td>${s.taken}${s.skipped ? ` <span class="muted">(+${s.skipped} skipped)</span>` : ''}</td><td class="${cls(s.portfolioPnl)}">${s.portfolioPnl.toFixed(0)}</td>
        <td class="${cls(st.expectancyR)}">${r2(st.expectancyR)}</td><td>${r2(st.profitFactor)}</td><td>${(st.winRate * 100).toFixed(0)}%</td></tr>`;
    })
    .join('');
  const names = p.correlation.symbols;
  const corr = `<table><tr><th></th>${names.map((n) => `<th>${esc(n)}</th>`).join('')}</tr>${p.correlation.matrix
    .map((row, i) => `<tr><td>${esc(names[i])}</td>${row.map((v) => `<td>${Number.isFinite(v) ? v.toFixed(2) : '—'}</td>`).join('')}</tr>`)
    .join('')}</table>`;
  return `<h4>Portfolio (${p.symbols.length} symbols, ${p.trades.length} trades${p.skipped.length ? `, ${p.skipped.length} skipped by max concurrent` : ''})</h4>
    <div class="rbScroll"><table><tr><th>Symbol</th><th>Trades</th><th>P&amp;L</th><th>Exp R</th><th>PF</th><th>Win</th></tr>${sym}</table></div>
    <h4>Combined</h4>${statsTable(p.stats, `${p.daily.days.length} trading days`)}
    <h4>Daily P&amp;L correlation</h4><div class="rbScroll">${corr}</div>`;
}

function drawEquity(c: HTMLCanvasElement, pts: readonly EquityPoint[]): void {
  const dpr = window.devicePixelRatio || 1;
  const W = c.clientWidth;
  const H = c.clientHeight;
  c.width = W * dpr;
  c.height = H * dpr;
  const g = c.getContext('2d');
  if (!g) return;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = '#110c0a';
  g.fillRect(0, 0, W, H);
  const eq = pts.map((p) => p.equity);
  if (eq.length < 2) return;
  const lo = minOf(eq);
  const hi = maxOf(eq);
  const y = (v: number) => H - 4 - ((v - lo) / (hi - lo || 1)) * (H - 8);
  g.strokeStyle = '#3a2a20';
  g.beginPath();
  g.moveTo(0, y(eq[0]));
  g.lineTo(W, y(eq[0]));
  g.stroke();
  g.strokeStyle = eq[eq.length - 1] >= eq[0] ? '#2bd99f' : '#ff5d73';
  g.beginPath();
  eq.forEach((v, i) => (i ? g.lineTo((i / (eq.length - 1)) * W, y(v)) : g.moveTo(0, y(v))));
  g.stroke();
}

function download(name: string, data: string, type: string): void {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
