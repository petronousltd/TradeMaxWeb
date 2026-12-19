/**
 * Indicators → 🎛 Optimizer: find better inputs for one indicator / strategy with a statistical or ML model, and say
 * honestly whether the result is likely to hold.
 *
 * Pick a strategy (any Report strategy with adjustable inputs: the same engines and saved settings as the chart),
 * feed, symbol(s), timeframe and dates; tick the inputs to vary and their ranges. The search (src/report/smartOpt.ts)
 * runs in a Web Worker (src/workers/paramOpt.worker.ts) on real historical bars from the app's feeds
 * (src/report/data.ts loadRange), with fees, slippage and a flat cost taken off every trade.
 *
 * Shown apart: in-sample (ranked on) and out-of-sample (never used to choose); deflated Sharpe, White's Reality
 * Check, walk-forward re-picks, the minimum trade count, and a stability heatmap. Apply writes a row's values into the
 * strategy's saved settings (the chart, scanners and Report use them); Undo puts the previous values back.
 */
import type { OrderflowApp } from '../app';
import { tfLabel } from '../core/timeframes';
import { loadRange } from '../report/data';
import type { ParamAxis, ParamMarket, ParamRank } from '../report/paramOpt';
import { PARAM_RANK } from '../report/paramOpt';
import { strategyCtx } from '../report/runCtx';
import { DEFAULT_COSTS, axisValues, neighbourhood, plateauScore, rankBy, SEARCH_METHODS, stabilityGrid, surrogateOf, type Costs, type PickMode, type SearchMethod, type Trial } from '../report/smartOpt';
import { smartJobSteps, type JobStep, type SimAccount, type SimSummary, type SmartJob, type SmartJobResult } from '../report/smartOptJob';
import { REPORT_STRATEGIES, type ReportStrategy } from '../report/strategies';
import { inputsOf, inputValue, isSection, resetInputGroup, resetSettingsSection, setInputValue, setSettingsValue, settingsSection } from '../report/strategyInputs';
import type { OptWorkerIn, OptWorkerOut } from '../workers/paramOpt.worker';
import { fallbackSymbols, fetchSymbols } from '../feeds/symbols';

const KEY = 'trademax.paramOptimizer.v1';
const DAY = 86_400_000;
const M = 60_000;
const TFS = [M, 5 * M, 15 * M, 30 * M, 60 * M, 240 * M, DAY];
const NOT_FEEDS = new Set(['synthetic', 'csv', 'venue-file', 'multi', 'multi-open', 'spread', 'mt5', 'atas', 'ib', 'rithmic', 'ninjatrader', 'tradingview']);

interface Vary {
  on: boolean;
  from?: number;
  to?: number;
  step?: number;
}
interface Settings {
  st: string;
  feed: string;
  symbols: string;
  tf: number;
  from: string;
  to: string;
  method: SearchMethod;
  budget: number;
  by: ParamRank;
  minTrades: number;
  split: number;
  folds: number;
  costs: Costs;
  perR: number;
  pick: PickMode;
  /** Sim trade: the account the chosen settings are simulated on. */
  acct: SimAccount;
  vary: Record<string, Vary>;
}
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const defaults = (): Settings => ({
  st: '',
  feed: '',
  symbols: '',
  tf: 0,
  from: iso(Date.now() - 120 * DAY),
  to: iso(Date.now()),
  method: 'gp',
  budget: 60,
  by: 'sharpe',
  minTrades: 30,
  split: 0.7,
  folds: 4,
  costs: { ...DEFAULT_COSTS },
  perR: 100,
  pick: 'plateau',
  acct: { balance: 10_000, sizing: 'percent', risk: 1, maxOpen: 3 },
  vary: {},
});
function load(): Settings {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Settings>;
    const d = defaults();
    return { ...d, ...v, costs: { ...d.costs, ...(v.costs ?? {}) }, acct: { ...d.acct, ...(v.acct ?? {}) }, vary: v.vary && typeof v.vary === 'object' ? v.vary : {} };
  } catch {
    return defaults();
  }
}

/** One input of a strategy as the optimizer varies it. */
export interface OptInput {
  key: string;
  label: string;
  target: ParamAxis['target'];
  type: 'num' | 'bool' | 'select';
  cur: unknown;
  min?: number;
  max?: number;
  step?: number;
  opts?: unknown[];
}
/** A select input's option labels by input label (a timeframe shows as "1H", not 3600000). */
const optLabels = new Map<string, Map<string, string>>();
/** The strategy's adjustable inputs (its ⚙ Inputs: store fields and Indicator-settings fields). */
export function strategyOptInputs(id: string): OptInput[] {
  const out: OptInput[] = [];
  for (const g of inputsOf(id)?.groups ?? []) {
    if (isSection(g)) {
      const sec = settingsSection(g.section);
      if (!sec) continue;
      for (const [k, label, min, max, step] of sec.fields) {
        const fv = sec.factory(k);
        if (typeof fv !== 'number' && typeof fv !== 'boolean') continue;
        out.push({ key: `s:${g.section}:${k}`, label: `${sec.tool}: ${label}`, target: { kind: 'section', section: g.section, k }, type: typeof fv === 'boolean' ? 'bool' : 'num', cur: sec.value(k), min, max, step });
      }
      continue;
    }
    for (const f of g.fields) {
      out.push({
        key: `k:${g.key}:${g.path}:${f.k}`,
        label: f.label,
        target: { kind: 'store', key: g.key, path: g.path, k: f.k },
        type: f.type,
        cur: inputValue(g, f.k),
        ...(f.type === 'num' ? { min: f.min, max: f.max, step: f.step } : {}),
        ...(f.type === 'select' ? { opts: f.opts.map((o) => o[0]) } : {}),
      });
      if (f.type === 'select') optLabels.set(f.label, new Map(f.opts.map(([v, l]) => [String(v), l])));
    }
  }
  return out;
}
/** Why a strategy cannot be optimised on its own ('' = it can). */
export const notOptimizable = (x: ReportStrategy): string =>
  x.secondaryOnly || x.state ? 'filter only, no trades of its own (use it as a secondary in the Report)' : (inputsOf(x.id)?.groups.length ?? 0) === 0 ? 'no adjustable inputs' : '';
export const optimizableStrategies = (): ReportStrategy[] => REPORT_STRATEGIES.filter((x) => !notOptimizable(x));

/** Default range of a number input: ±50 % around the current value (at least ±4 steps), on its step, inside limits. */
export function defaultRange(i: OptInput): { from: number; to: number; step: number } {
  const cur = Number(i.cur);
  const step = i.step && i.step > 0 ? i.step : Math.abs(cur) >= 1 ? 1 : 0.1;
  const span = Math.max(Math.abs(cur) * 0.5, 4 * step);
  const dec = Math.max(0, Math.min(8, Math.ceil(-Math.log10(step) + 1e-9)));
  const snap = (v: number) => Number((Math.round(v / step) * step).toFixed(dec));
  const from = snap(Math.max(i.min ?? -Infinity, cur - span));
  const to = snap(Math.min(i.max ?? Infinity, cur + span));
  return { from: Number.isFinite(from) ? from : cur, to: Number.isFinite(to) ? to : cur, step };
}
/** The values an input is searched over. */
export function inputAxisValues(i: OptInput, v: Vary | undefined): unknown[] {
  if (i.type === 'bool') return [i.cur === true, i.cur !== true];
  if (i.type === 'select') return i.opts?.length ? [i.cur, ...i.opts.filter((o) => o !== i.cur)] : [i.cur];
  const d = defaultRange(i);
  const vals = axisValues(v?.from ?? d.from, v?.to ?? d.to, v?.step && v.step > 0 ? v.step : d.step, 40).filter((x) => (i.min === undefined || x >= i.min) && (i.max === undefined || x <= i.max));
  const cur = Number(i.cur);
  if (Number.isFinite(cur) && !vals.includes(cur)) vals.push(cur);
  return vals.sort((a, b) => a - b);
}

const esc = (x: unknown) => String(x).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const f2 = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : v > 0 ? '∞' : '—');
const fR = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(2)}R` : '—');
const usd = (v: number) => (Number.isFinite(v) ? `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString(undefined, { maximumFractionDigits: 0 })}` : '—');
const pct = (v: number, d = 0) => (Number.isFinite(v) ? `${(v * 100).toFixed(d)}%` : '—');
const tone = (v: number) => (v > 0 ? 'po-up' : v < 0 ? 'po-dn' : '');
const fmtVal = (v: unknown, label?: string) =>
  (label !== undefined ? optLabels.get(label)?.get(String(v)) : undefined) ?? (typeof v === 'boolean' ? (v ? 'on' : 'off') : typeof v === 'number' ? String(Number(v.toFixed(6))) : String(v));

type Col = { k: string; label: string; tip: string; side: 'is' | 'oos'; get: (r: Trial) => number; show: (v: number) => string; tone?: boolean };
const COLS = (perR: number): Col[] =>
  (['is', 'oos'] as const).flatMap((side): Col[] => [
    { k: `${side}.net`, label: 'Net', tip: `Net P&L after costs (R, and $ at $${perR} risk a trade)`, side, get: (r) => r[side].sumR, show: (v) => `${fR(v)}<small> ${usd(v * perR)}</small>`, tone: true },
    { k: `${side}.win`, label: 'Win %', tip: 'Winning trades', side, get: (r) => r[side].winRate, show: (v) => `${f2(v, 0)}%` },
    { k: `${side}.pf`, label: 'PF', tip: 'Profit factor (gross wins ÷ gross losses, after costs)', side, get: (r) => r[side].pf, show: (v) => f2(v) },
    { k: `${side}.dd`, label: 'Max DD', tip: 'Largest drop from a peak of the R curve', side, get: (r) => -r[side].maxDdR, show: (v) => `${f2(-v)}R` },
    { k: `${side}.sharpe`, label: 'Sharpe', tip: 'Per-trade Sharpe (mean R ÷ SD of R)', side, get: (r) => r[side].sharpe, show: (v) => f2(v), tone: true },
    { k: `${side}.sortino`, label: 'Sortino', tip: 'Per-trade Sortino (mean R ÷ downside deviation)', side, get: (r) => r[side].sortino, show: (v) => f2(v), tone: true },
    { k: `${side}.n`, label: 'Trades', tip: 'Closed trades', side, get: (r) => r[side].n, show: (v) => String(v) },
  ]);

export function mountParamOptimizer(ctx: { app: OrderflowApp }): void {
  const { app } = ctx;
  let S = load();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const bodies = new Set<HTMLElement>();
  let busy = false;
  let progress = '';
  /** Auto mode: the round shown in the progress line ('' when not in Auto). */
  let autoTag = '';
  /** Auto mode: what each round found (shown above the results). */
  let autoLog: string[] = [];
  let pctDone = 0;
  let err = '';
  let note = '';
  let out: (SmartJobResult & { st: string; symbols: string[]; tf: number; worker: boolean; inputs: OptInput[]; pick: PickMode }) | undefined;
  let stop: (() => void) | undefined;
  let sortK = 'rank';
  let sortDir = 1;
  let view: 'both' | 'is' | 'oos' = 'both';
  let hx = 0;
  let hy = 1;
  let undo: Array<() => void> = [];
  /** What the last Accept / Reset did (for the Undo line). */
  let undoWhat = '';
  /** Each Optimise again searches with a new seed. */
  let seed = 7;

  const feeds = (): Array<[string, string]> => {
    const sel = document.getElementById('feed') as HTMLSelectElement | null;
    const list: Array<[string, string]> = [];
    // The user does not want Yahoo data: never offered here.
    for (const o of Array.from(sel?.options ?? [])) if (o.value && !NOT_FEEDS.has(o.value) && !o.value.startsWith('mt5') && !/yahoo/i.test(o.value + o.text)) list.push([o.value, o.text.replace(/\s+[—(].*$/, '').trim()]);
    return list.length
      ? list
      : [
          ['deriv', 'Deriv'],
          ['hyperliquid', 'Hyperliquid'],
        ];
  };
  const feedNow = () => {
    const fs = feeds();
    const k = S.feed || app.feed?.feedKind || '';
    return fs.some(([v]) => v === k) ? k : fs[0][0];
  };
  const symLists = new Map<string, string[]>();
  const symLoading = new Set<string>();
  const symbolChoices = (feed: string): string[] => {
    if (!symLists.has(feed)) symLists.set(feed, fallbackSymbols(feed).map((x) => x.symbol));
    if (!symLoading.has(feed)) {
      symLoading.add(feed);
      fetchSymbols(feed)
        .then((l) => {
          if (l.symbols.length && !l.fallback) {
            symLists.set(feed, l.symbols.slice(0, 400).map((x) => x.symbol));
            if (!busy) render();
          }
        })
        .catch(() => undefined);
    }
    return symLists.get(feed) ?? [];
  };
  const symbolsNow = () =>
    (S.symbols.trim() || app.feed?.symbol || (document.getElementById('symbol') as HTMLInputElement | null)?.value || '')
      .split(/[,\s]+/)
      .map((x) => x.trim())
      .filter(Boolean)
      .slice(0, 6);
  const strat = () => {
    const list = optimizableStrategies();
    return list.find((x) => x.id === S.st) ?? list[0];
  };
  const tfNow = (st: ReportStrategy | undefined) => (S.tf > 0 ? S.tf : (st?.defaultTf ?? 15 * M));

  // ── View ───────────────────────────────────────────────────────────────────

  /** Symbol dropdown for the chosen feed (the chart's symbol first), with extra symbols as removable chips (up to 6). */
  const symbolPicker = (dis: string): string => {
    const chosen = symbolsNow();
    const list = symbolChoices(feedNow());
    const all = [...new Set([...chosen, ...list])];
    const first = chosen[0] ?? '';
    const opts = (skip: string[], cur: string) => all.filter((x) => !skip.includes(x) || x === cur).map((x) => `<option value="${esc(x)}" ${x === cur ? 'selected' : ''}>${esc(x)}</option>`).join('');
    const chips = chosen.slice(1).map((x) => `<span class="po-chip">${esc(x)}<button type="button" data-po="sym-x" data-k="${esc(x)}" title="Remove ${esc(x)}" ${dis}>×</button></span>`).join('');
    const add = chosen.length < 6 ? `<select data-po="sym-add" title="Add another symbol: the search runs over all of them together" ${dis}><option value="">＋ add symbol</option>${opts(chosen, '')}</select>` : '';
    return `<label title="Symbol(s) to backtest on. The list is the feed's markets by 24 h volume">Symbol(s) <select data-po="sym1" ${dis}>${opts(chosen, first)}</select></label>${chips}${add}`;
  };
  const controls = (st: ReportStrategy | undefined, inputs: OptInput[]): string => {
    const groups = new Map<string, ReportStrategy[]>();
    // Every Report strategy is listed; the ones that cannot be optimised on their own are shown greyed out with the reason.
    for (const x of REPORT_STRATEGIES) {
      const g = x.group ?? 'Strategies';
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g)!.push(x);
    }
    const tf = tfNow(st);
    const tfWhy = st ? symbolsNow().map((s) => st.tfProblem(tf, s)).find(Boolean) || st.tfProblem(tf) : '';
    const space = inputs.filter((i) => S.vary[i.key]?.on).reduce((n, i) => n * inputAxisValues(i, S.vary[i.key]).length, 1);
    const ticked = inputs.filter((i) => S.vary[i.key]?.on).length;
    const dis = busy ? 'disabled' : '';
    const sel = <T extends string | number>(act: string, opts: Array<[T, string]>, cur: T, tip = '') =>
      `<select data-po="${act}" ${dis} title="${esc(tip)}">${opts.map(([v, l]) => `<option value="${esc(v)}" ${v === cur ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
    const num = (act: string, v: number, step: number, min: number, max: number, w = 64, tip = '') => `<input type="number" data-po="${act}" value="${v}" step="${step}" min="${min}" max="${max}" style="width:${w}px" ${dis} title="${esc(tip)}">`;
    const rows = inputs
      .map((i) => {
        const v = S.vary[i.key];
        const on = !!v?.on;
        const vals = inputAxisValues(i, v);
        const d = i.type === 'num' ? defaultRange(i) : undefined;
        const box = (act: string, val: number) => `<input type="number" data-po="${act}" data-k="${esc(i.key)}" value="${val}" step="${d?.step ?? 1}" ${dis}>`;
        const range = i.type === 'num' && d ? `<span class="po-rng">from ${box('v-from', v?.from ?? d.from)} to ${box('v-to', v?.to ?? d.to)} step ${box('v-step', v?.step ?? d.step)}</span>` : `<span class="po-mut">${i.type === 'bool' ? 'on / off' : `${vals.length} choices`}</span>`;
        return `<tr class="${on ? 'po-on' : ''}"><td><label><input type="checkbox" data-po="v-on" data-k="${esc(i.key)}" ${on ? 'checked' : ''} ${dis}> ${esc(i.label)}</label></td><td class="po-mut">${esc(fmtVal(i.cur, i.label))}</td><td>${range}</td><td class="po-mut">${on ? `${vals.length} values` : ''}</td></tr>`;
      })
      .join('');
    return `<div class="po-ctl">
      <label>Indicator / strategy <select data-po="st" ${dis}>${[...groups]
        .map(([g, xs]) => `<optgroup label="${esc(g)}">${xs.map((x) => { const why = notOptimizable(x); return `<option value="${esc(x.id)}" ${x.id === st?.id ? 'selected' : ''} ${why ? `disabled class="po-opt-off" title="${esc(why)}"` : ''}>${esc(x.name)}${why ? ` — ${esc(why)}` : ''}</option>`; }).join('')}</optgroup>`)
        .join('')}</select></label>
      <label>Feed ${sel('feed', feeds(), feedNow())}</label>
      ${symbolPicker(dis)}
      <label>Timeframe ${sel('tf', TFS.map((t): [number, string] => [t, tfLabel(t)]), tf)}</label>
      <label>From <input type="date" data-po="from" value="${esc(S.from)}" ${dis}></label>
      <label>To <input type="date" data-po="to" value="${esc(S.to)}" ${dis}></label>
    </div>
    <div class="po-ctl">
      <label>Method ${sel('method', SEARCH_METHODS.map(([v, l]): [SearchMethod, string] => [v, l]), S.method, SEARCH_METHODS.find((m) => m[0] === S.method)?.[2])}</label>
      <label title="Combinations to backtest. More tries = more chance the best is luck (the deflated Sharpe accounts for it)">Budget ${num('budget', S.budget, 10, 10, 1000)}</label>
      <label>Optimise ${sel('by', PARAM_RANK.map(([v, l]): [ParamRank, string] => [v, l]), S.by)}</label>
      <label title="Combinations with fewer in-sample trades are never ranked">Min trades ${num('minTrades', S.minTrades, 5, 5, 1000, 58)}</label>
      <label title="Share of the period used to choose (in-sample); the rest is out-of-sample">In-sample ${num('split', Math.round(S.split * 100), 5, 40, 90, 52)}%</label>
      <label title="Anchored walk-forward: before each fold the best on everything before it is chosen and traded on the fold">WF folds ${num('folds', S.folds, 1, 2, 10, 46)}</label>
      <label title="Peak: the single best in-sample score. Plateau (robust): the best mean score of a combination and its neighbours — prefers a broad good region over a lucky spike">Pick by ${sel('pick', [['plateau', 'Plateau (robust)'], ['peak', 'Peak score']] as Array<[PickMode, string]>, S.pick)}</label>
    </div>
    <div class="po-ctl">
      <label title="Exchange / broker fee, % of price, each side">Fee ${num('feePct', S.costs.feePct, 0.005, 0, 2, 64)}%/side</label>
      <label title="Slippage, % of price, each side">Slippage ${num('slipPct', S.costs.slipPct, 0.005, 0, 2, 64)}%/side</label>
      <label title="A flat cost per trade in R (spread, commission)">Flat ${num('fixedR', S.costs.fixedR, 0.01, 0, 2, 58)}R</label>
      <label title="Dollars risked per trade (to show P&L in $)">$ per R ${num('perR', S.perR, 10, 1, 1e7, 72)}</label>
    </div>
    <div class="po-ctl">
      <b title="After the search, the chosen and the current settings are traded on a simulated account (the Report's trade simulator)">Sim trade</b>
      <label>Start balance $ ${num('a-balance', S.acct.balance, 1000, 100, 1e9, 88)}</label>
      <label>Sizing ${sel('a-sizing', [['percent', '% of balance a trade'], ['fixed', 'Fixed $ a trade']] as Array<[SimAccount['sizing'], string]>, S.acct.sizing)}</label>
      <label>Risk ${num('a-risk', S.acct.risk, S.acct.sizing === 'percent' ? 0.25 : 10, 0.01, 1e7, 64)}${S.acct.sizing === 'percent' ? '%' : '$'}</label>
      <label title="Most trades open at once (0 = no cap)">Max open ${num('a-maxOpen', S.acct.maxOpen, 1, 0, 100, 46)}</label>
      ${busy ? '<button type="button" class="po-btn" data-po="stop">■ Stop</button>' : `<button type="button" class="po-btn po-go" data-po="run" ${ticked && !tfWhy ? '' : 'disabled'}>🎛 Optimise</button><button type="button" class="po-btn po-go" data-po="auto" ${inputs.length && !tfWhy ? '' : 'disabled'} title="Auto: tick every input, search with the reinforcement-learning policy, then re-centre on the best and search again until it stops improving (up to 3 rounds). Out-of-sample stays untouched; nothing is applied until you Accept">🤖 Auto (self-learning)</button>`}
    </div>
    ${tfWhy ? `<div class="po-warn">${esc(tfWhy)}</div>` : ''}
    ${st ? `<div class="po-mut po-about">${esc(st.about())}</div>` : ''}
    <div class="po-ctl"><b>Inputs</b><button type="button" class="po-btn po-sm" data-po="reset" ${dis} title="Put every input of this strategy back to its original (factory) value">⟲ Reset to original settings</button><span class="po-mut">Tick the inputs to vary; numbers get a From / To / Step range.</span></div>
    <div class="po-tw po-inputs"><table class="po-t"><tr><th>Vary</th><th>Now</th><th>Range</th><th></th></tr>${rows || '<tr><td colspan="4" class="po-mut">This strategy has no adjustable inputs.</td></tr>'}</table></div>
    <div class="po-mut">${ticked} input${ticked === 1 ? '' : 's'} ticked · ${space.toLocaleString()} combinations in the ranges · ${Math.min(S.budget, space + 1)} will be backtested</div>`;
  };

  const spark = (trace: number[]): string => {
    const ys = trace.filter((v) => Number.isFinite(v));
    if (ys.length < 2) return '';
    const lo = Math.min(...ys);
    const hi = Math.max(...ys);
    const W = 240;
    const H = 40;
    const pts = trace.map((v, i) => (Number.isFinite(v) ? `${((i / (trace.length - 1)) * W).toFixed(1)},${(H - 2 - ((v - lo) / Math.max(1e-9, hi - lo)) * (H - 4)).toFixed(1)}` : '')).filter(Boolean);
    return `<svg class="po-spark" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" aria-label="Best in-sample score after each trial"><polyline fill="none" stroke="#26a69a" stroke-width="1.5" points="${pts.join(' ')}"/></svg>`;
  };

  /** Cumulative R after costs: the chosen row against the current settings, the in-sample / out-of-sample split marked. */
  const equity = (best: Trial, cur: Trial | undefined, split: number, from: number, to: number): string => {
    const W = 260;
    const H = 70;
    const lines = [best, ...(cur && cur !== best ? [cur] : [])].map((r) => {
      let c = 0;
      return [[from, 0] as [number, number], ...r.pts.map((p): [number, number] => [p.t, (c += p.r)])];
    });
    const ys = lines.flat().map((q) => q[1]);
    const lo = Math.min(0, ...ys);
    const hi = Math.max(0, ...ys);
    const X = (t: number) => (((t - from) / Math.max(1, to - from)) * W).toFixed(1);
    const Y = (v: number) => (H - 3 - ((v - lo) / Math.max(1e-9, hi - lo)) * (H - 6)).toFixed(1);
    const path = (pts: Array<[number, number]>) => pts.map(([t, v]) => `${X(t)},${Y(v)}`).join(' ');
    const curLine = lines[1] ? `<polyline fill="none" stroke="#ffc107" stroke-width="1.2" opacity=".8" points="${path(lines[1])}"/>` : '';
    return `<svg class="po-spark" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" aria-label="Equity curve after costs"><line x1="${X(split)}" x2="${X(split)}" y1="0" y2="${H}" stroke="#9fb3ff" stroke-dasharray="3 3"/><line x1="0" x2="${W}" y1="${Y(0)}" y2="${Y(0)}" stroke="rgba(255,255,255,.15)"/>${curLine}<polyline fill="none" stroke="#26a69a" stroke-width="1.6" points="${path(lines[0])}"/></svg><div class="po-mut"><span class="po-up">━</span> chosen · <span style="color:#ffc107">━</span> current · ┆ out-of-sample starts</div>`;
  };

  const card = (title: string, body: string, ok?: boolean) => `<div class="po-card ${ok === undefined ? '' : ok ? 'po-pass' : 'po-fail'}"><div class="po-h">${title}${ok === undefined ? '' : ok ? ' ✓' : ' ✗'}</div>${body}</div>`;

  const table = (ranked: Trial[], cur: Trial | undefined): string => {
    if (!out) return '';
    const { res } = out;
    const cols = COLS(S.perR).filter((c) => view === 'both' || c.side === view);
    const rows = ranked.slice(0, 150);
    if (cur && !rows.includes(cur)) rows.push(cur);
    const rankOf = new Map(ranked.map((r, i) => [r, i]));
    const col = cols.find((c) => c.k === sortK);
    const val = (c: Col, r: Trial) => {
      const v = c.get(r);
      return Number.isFinite(v) ? v : v > 0 ? 1e9 : -1e9;
    };
    if (col) rows.sort((a, b) => sortDir * (val(col, a) - val(col, b)));
    else rows.sort((a, b) => sortDir * ((rankOf.get(a) ?? 1e9) - (rankOf.get(b) ?? 1e9)));
    const arrow = (k: string) => (sortK === k ? (sortDir < 0 ? ' ▾' : ' ▴') : '');
    const span = (side: 'is' | 'oos') => cols.filter((c) => c.side === side).length;
    const head1 = `<tr><th colspan="${2 + res.axes.length}"></th>${view !== 'oos' ? `<th colspan="${span('is')}" class="po-is">In-sample (ranked on)</th>` : ''}${view !== 'is' ? `<th colspan="${span('oos')}" class="po-oos">Out-of-sample</th>` : ''}<th></th></tr>`;
    const head2 = `<tr><th data-sort="rank" class="po-s">#${arrow('rank')}</th><th>How</th>${res.axes.map((a) => `<th>${esc(a.label)}</th>`).join('')}${cols.map((c) => `<th data-sort="${c.k}" class="po-s ${c.side === 'is' ? 'po-is' : 'po-oos'}" title="${esc(c.tip)}">${c.label}${arrow(c.k)}</th>`).join('')}<th></th></tr>`;
    const body = rows
      .map((r) => {
        const rk = rankOf.get(r);
        const how = r.current ? 'now' : r.via === 'model' ? '🧠' : r.via === 'grid' ? '▦' : '🎲';
        const cells = cols
          .map((c) => {
            const v = c.get(r);
            return `<td class="${c.tone ? tone(v) : ''} ${c.side === 'is' ? 'po-is' : 'po-oos'}">${c.show(v)}</td>`;
          })
          .join('');
        const btn = r.current ? '' : `<button type="button" class="po-btn po-sm" data-po="apply" data-i="${res.rows.indexOf(r)}" title="Accept: write this row into the strategy settings">Accept</button>`;
        return `<tr class="${r.current ? 'po-cur' : ''}"><td>${rk === undefined ? '—' : rk + 1}</td><td class="po-mut" title="${r.current ? 'Current settings' : r.via === 'model' ? 'Chosen by the model' : r.via}">${how}</td>${r.values.map((v, k) => `<td>${esc(fmtVal(v, res.axes[k]?.label))}</td>`).join('')}${cells}<td>${btn}</td></tr>`;
      })
      .join('');
    const tabs = (['both', 'is', 'oos'] as const).map((v) => `<button type="button" class="po-btn po-sm ${view === v ? 'po-act' : ''}" data-po="view" data-v="${v}">${v === 'both' ? 'Both' : v === 'is' ? 'In-sample' : 'Out-of-sample'}</button>`).join('');
    return `<div class="po-ctl po-tabs"><b>Results</b> ${tabs}<span class="po-mut">Ranked by in-sample ${esc(PARAM_RANK.find((x) => x[0] === res.by)?.[1] ?? '')} (≥ ${res.minTrades} trades; the current settings are always listed). Click a heading to sort.</span></div>
      <div class="po-tw"><table class="po-t po-res">${head1}${head2}${body}</table></div>`;
  };

  const heatmap = (): string => {
    if (!out) return '';
    const { res } = out;
    const axes = res.axes.map((a, i) => [i, a] as const).filter(([, a]) => a.values.length >= 2);
    if (axes.length < 2) return `<div class="po-mut">Stability heatmap: vary at least two inputs to see one.</div>`;
    if (!axes.some(([i]) => i === hx)) hx = axes[0][0];
    if (!axes.some(([i]) => i === hy) || hy === hx) hy = axes.find(([i]) => i !== hx)![0];
    const g = stabilityGrid(res, hx, hy, surrogateOf(res));
    const all = g.cell.flat().filter((v): v is number => v !== undefined && Number.isFinite(v));
    const lo = Math.min(...all, 0);
    const hi = Math.max(...all, 0);
    const color = (v: number) => {
      // Diverging around 0: red for losing scores, green for winning.
      const t = v >= 0 ? (hi > 0 ? v / hi : 0) : lo < 0 ? -v / -lo : 0;
      return v >= 0 ? `rgba(38,166,154,${(0.12 + 0.75 * t).toFixed(2)})` : `rgba(239,83,80,${(0.12 + 0.75 * t).toFixed(2)})`;
    };
    const best = rankBy(res, out.pick)[0];
    const pick = (act: string, cur: number) => `<select data-po="${act}">${axes.map(([i, a]) => `<option value="${i}" ${i === cur ? 'selected' : ''}>${esc(a.label)}</option>`).join('')}</select>`;
    const rows = g.ys
      .map((yv, j) => {
        const cells = g.xs
          .map((xv, i) => {
            const v = g.cell[j][i];
            const isBest = !!best && fmtVal(best.values[hx]) === fmtVal(xv) && fmtVal(best.values[hy]) === fmtVal(yv);
            if (v === undefined || !Number.isFinite(v)) return `<td class="po-hm-x" title="${g.tested[j][i] ? `tried ${g.tested[j][i]}×, under ${res.minTrades} trades` : 'not tried'}">${g.tested[j][i] ? '·' : ''}</td>`;
            return `<td style="background:${color(v)}" class="${g.est[j][i] ? 'po-hm-e' : ''} ${isBest ? 'po-hm-b' : ''}" title="${g.est[j][i] ? 'Model estimate (not backtested)' : `Backtested ${g.tested[j][i]}×: best in-sample score`}">${g.est[j][i] ? '~' : ''}${f2(v, 2)}</td>`;
          })
          .join('');
        return `<tr><th>${esc(fmtVal(yv, res.axes[hy].label))}</th>${cells}</tr>`;
      })
      .join('');
    return `<div class="po-ctl po-tabs"><b>Parameter stability</b> X ${pick('hx', hx)} Y ${pick('hy', hy)} <span class="po-mut">Best in-sample score in each cell (other inputs free). ~ = the model's estimate where nothing was tried; · = tried, too few trades. Outlined = the best row.</span></div>
      <div class="po-tw"><table class="po-t po-hm"><tr><th>${esc(res.axes[hy].label)} ↓ / ${esc(res.axes[hx].label)} →</th>${g.xs.map((x) => `<th>${esc(fmtVal(x, res.axes[hx].label))}</th>`).join('')}</tr>${rows}</table></div>`;
  };

  /** Sim trade: the chosen vs the current settings on the simulated account (whole period and out-of-sample only). */
  const simView = (): string => {
    const sim = out?.sim;
    if (!out || !sim) return '';
    const cols: Array<[string, SimSummary | undefined]> = [
      ['Chosen · whole period', sim.best.all],
      ['Current · whole period', sim.current?.all],
      ['Chosen · out-of-sample', sim.best.oos],
      ['Current · out-of-sample', sim.current?.oos],
    ];
    const shown = cols.filter((c): c is [string, SimSummary] => !!c[1]);
    const rowsDef: Array<[string, (k: SimSummary['k']) => string, ((k: SimSummary['k']) => number)?]> = [
      ['End balance', (k) => usd(k.end)],
      ['Net P&L', (k) => usd(k.net), (k) => k.net],
      ['Return', (k) => `${f2(k.returnPct, 1)}%`, (k) => k.returnPct],
      ['CAGR', (k) => `${f2(k.cagrPct, 1)}%`, (k) => k.cagrPct],
      ['Trades (skipped)', (k) => `${k.trades}${k.skipped ? ` (${k.skipped})` : ''}`],
      ['Win rate', (k) => `${f2(k.winRate, 0)}%`],
      ['Profit factor', (k) => f2(k.profitFactor)],
      ['Expectancy a trade', (k) => usd(k.expectancyUsd), (k) => k.expectancyUsd],
      ['Max drawdown', (k) => `${usd(-k.maxDdUsd)} (${f2(k.maxDdPct, 1)}%) · ${f2(k.maxDdDays, 0)} d`],
      ['Sharpe / Sortino (daily, yearly)', (k) => `${f2(k.sharpe)} / ${f2(k.sortino)}`],
      ['Calmar · Recovery', (k) => `${f2(k.calmar)} · ${f2(k.recoveryFactor)}`],
      ['Longest losing streak', (k) => String(k.maxLossStreak)],
      ['Kelly (full)', (k) => `${f2(k.kellyPct, 1)}%`],
      ['Avg hold · trades a day', (k) => `${f2(k.avgHoldH, 1)} h · ${f2(k.tradesPerDay, 2)}`],
      ['Ruin', (k) => (k.ruinAt ? `<span class="po-dn">${iso(k.ruinAt)}</span>` : 'never')],
    ];
    const body = rowsDef.map(([l, f, t]) => `<tr><th>${l}</th>${shown.map(([, x]) => `<td class="${t ? tone(t(x.k)) : ''}">${f(x.k)}</td>`).join('')}</tr>`).join('');
    const a = sim.account;
    // Balance curves: chosen vs current over the whole period, the out-of-sample start marked.
    const W = 520;
    const H = 120;
    const lines = [sim.best.all.curve, sim.current?.all.curve].filter((c): c is Array<[number, number]> => !!c && c.length > 1);
    const ys = lines.flat().map((q) => q[1]);
    const lo = Math.min(a.balance, ...ys);
    const hi = Math.max(a.balance, ...ys);
    const t0 = out.res.from;
    const t1 = out.res.to;
    const X = (t: number) => (((t - t0) / Math.max(1, t1 - t0)) * W).toFixed(1);
    const Y = (v: number) => (H - 4 - ((v - lo) / Math.max(1e-9, hi - lo)) * (H - 8)).toFixed(1);
    const pl = (c: Array<[number, number]>, col: string, w: number) => `<polyline fill="none" stroke="${col}" stroke-width="${w}" points="${c.map(([t, v]) => `${X(t)},${Y(v)}`).join(' ')}"/>`;
    const chart = lines.length
      ? `<svg class="po-bal" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-label="Simulated balance"><line x1="0" x2="${W}" y1="${Y(a.balance)}" y2="${Y(a.balance)}" stroke="rgba(255,255,255,.18)"/><line x1="${X(out.res.splitAt)}" x2="${X(out.res.splitAt)}" y1="0" y2="${H}" stroke="#9fb3ff" stroke-dasharray="4 3"/>${lines[1] ? pl(lines[1], '#ffc107', 1.3) : ''}${pl(lines[0], '#26a69a', 1.8)}</svg><div class="po-mut"><span class="po-up">━</span> chosen · <span style="color:#ffc107">━</span> current · ┆ out-of-sample starts · start ${usd(a.balance)}</div>`
      : '';
    return `<div class="po-ctl po-tabs"><b>Sim trade — account simulation</b><span class="po-mut">${usd(a.balance)} start · ${a.sizing === 'percent' ? `${a.risk}% of balance` : usd(a.risk)} risked a trade · max ${a.maxOpen || '∞'} open · the same costs as above taken off every trade. The out-of-sample columns start again from ${usd(a.balance)} at ${iso(out.res.splitAt)}.</span></div>
      <div class="po-simgrid"><div class="po-tw"><table class="po-t po-sim"><tr><th></th>${shown.map(([l]) => `<th>${l}</th>`).join('')}</tr>${body}</table></div><div>${chart}</div></div>`;
  };

  const results = (): string => {
    if (!out) return '';
    const { res, dsr, rc, wf, pbo, importance, boot } = out;
    const ranked = rankBy(res, out.pick);
    const best = (out.bestIndex !== undefined ? res.rows[out.bestIndex] : undefined) ?? ranked[0];
    const cur = res.rows.find((r) => r.current);
    const lab = PARAM_RANK.find((x) => x[0] === res.by)?.[1] ?? res.by;
    const method = SEARCH_METHODS.find((m) => m[0] === res.method)?.[1] ?? '';
    const head = `<div class="po-mut">${esc(REPORT_STRATEGIES.find((x) => x.id === out!.st)?.name ?? out.st)} · ${esc(out.symbols.join(', '))} · ${tfLabel(out.tf)} · ${iso(res.from)} → ${iso(res.to - 1)} (in-sample to ${iso(res.splitAt)}) · ${res.tested} combinations tried of ${res.space.toLocaleString()} · ${esc(method)} · ${out.worker ? 'ran in a background worker' : 'ran on the page (workers unavailable)'}</div>${out.errors.length ? `<div class="po-warn">${esc(out.errors.join(' · '))}</div>` : ''}`;
    const auto = autoLog.length ? `<div class="po-ok">🤖 ${autoLog.map(esc).join(' · ')}</div>` : '';
    if (!best) return `${head}${auto}<div class="po-warn">No combination reached ${res.minTrades} in-sample trades, so none is ranked. Widen the dates, add symbols, use a lower timeframe or lower Min trades (fewer trades = less reliable).</div>${note ? `<div class="po-warn">${esc(note)}</div>` : ""}${table(ranked, cur)}`;
    const nb = neighbourhood(res, best);
    const oosOk = best.oos.n >= 5 && best.oos.sumR > 0;
    const beatCur = cur ? best.oos.sumR > cur.oos.sumR : true;
    const dsrOk = (dsr?.dsr ?? 0) >= 0.95;
    const rcOk = rc ? rc.p < 0.05 : undefined;
    const wfOk = wf ? wf.wfMean > 0 && wf.wfMean >= wf.currentMean : undefined;
    const stableOk = Number.isFinite(nb.keep) ? nb.keep >= 0.5 : undefined;
    const pboOk = pbo && Number.isFinite(pbo.pbo) ? pbo.pbo < 0.5 : undefined;
    const mcOk = boot && boot.runs ? boot.net[0] > 0 : undefined;
    const list = [oosOk && beatCur, dsrOk, rcOk, wfOk, stableOk, pboOk, mcOk];
    const passes = list.filter((x) => x === true).length;
    const checks = list.filter((x) => x !== undefined).length;
    const vals = (r: Trial) => res.axes.map((a, i) => `${esc(a.label)} <b>${esc(fmtVal(r.values[i], a.label))}</b>`).join(' · ');
    const cards = [
      card(
        out.pick === 'plateau' ? 'Best in-sample (robust plateau pick)' : 'Best in-sample (peak)',
        `<div>${vals(best)}</div><div>${esc(lab)}: <b>${f2(best.y, 3)}</b>${cur ? ` (current ${Number.isFinite(cur.y) ? f2(cur.y, 3) : `under ${res.minTrades} trades`})` : ''}</div><div>${best.is.n} trades · net <span class="${tone(best.is.sumR)}">${fR(best.is.sumR)}</span> · whole period ${fR(best.all.sumR)} after costs, ${fR(best.grossR)} before</div><div class="po-mut">Plateau score ${f2(plateauScore(res, best), 3)} (mean with its neighbours)</div>${equity(best, cur, res.splitAt, res.from, res.to)}`,
      ),
      card(
        'Out-of-sample (never used to choose)',
        `<div>Best: <span class="${tone(best.oos.sumR)}">${fR(best.oos.sumR)}</span> · ${best.oos.n} trades · PF ${f2(best.oos.pf)} · Sharpe ${f2(best.oos.sharpe)}</div>${cur ? `<div>Current settings: <span class="${tone(cur.oos.sumR)}">${fR(cur.oos.sumR)}</span> · ${cur.oos.n} trades</div>` : ''}<div class="po-mut">${oosOk ? (beatCur ? 'Held up and beat the current settings.' : 'Positive, but not better than the current settings.') : best.oos.n < 5 ? 'Too few out-of-sample trades to judge.' : 'Did not hold up after the in-sample period.'}</div>`,
        oosOk && beatCur,
      ),
      dsr
        ? card(
            'Deflated Sharpe (multiple testing)',
            `<div>DSR <b>${pct(dsr.dsr, 1)}</b> · PSR ${pct(dsr.psr, 1)}</div><div>Sharpe ${f2(dsr.sr, 3)} vs ${f2(dsr.sr0, 3)} expected from the best of ${dsr.trials} tries with no edge · ${dsr.T} trades · skew ${f2(dsr.skew)} · kurtosis ${f2(dsr.kurt)}</div><div class="po-mut">≥ 95 % means the Sharpe is unlikely to be the luck of trying ${dsr.trials} combinations.</div>`,
            dsrOk,
          )
        : '',
      rc ? card("White's Reality Check", `<div>p = <b>${f2(rc.p, 3)}</b></div><div class="po-mut">${rc.rules} rules × ${rc.days} in-sample days, ${rc.boots} stationary-bootstrap samples, benchmark = no trade. Below 0.05: the best rule's edge is unlikely to be data-snooping.</div>`, rcOk) : '',
      wf
        ? card(
            `Walk-forward (${wf.wfR.length} folds, anchored)`,
            `<div>Re-picking before each fold: <span class="${tone(wf.wfMean)}">${fR(wf.wfMean)}</span> a fold · ${wf.positive} of ${wf.wfR.length} positive</div><div>Keeping the current settings: <span class="${tone(wf.currentMean)}">${fR(wf.currentMean)}</span> a fold</div><div class="po-mut">${wf.wfR.map((x) => fR(x)).join(' · ')}</div>`,
            wfOk,
          )
        : '',
      card(
        'Stability',
        `<div>${nb.n} neighbouring combinations tried (at most one step on each input)</div><div>They keep <b>${Number.isFinite(nb.keep) ? pct(nb.keep) : '—'}</b> of the best's score · ${nb.positive} of ${nb.n} profitable in-sample</div><div class="po-mut">A plateau (≥ 50 %) is more trustworthy than a lone spike. See the heatmap below.</div>`,
        stableOk,
      ),
      pbo && Number.isFinite(pbo.pbo)
        ? card(
            'Probability of backtest overfitting',
            `<div>PBO <b>${pct(pbo.pbo)}</b> · winner's mean out-of-sample rank ${pct(pbo.meanRank)}</div><div class="po-mut">Combinatorially symmetric cross-validation: ${pbo.splits} ways of splitting ${pbo.blocks} blocks of days in half, ${pbo.rules} rules. The share of splits where the training winner lands in the worse half out-of-sample. Below 50 % passes; below 20 % is strong.</div>`,
            pboOk,
          )
        : '',
      boot && boot.runs
        ? card(
            'Monte Carlo (trades resampled)',
            `<div>Net over ${best.all.n} trades: 5 % <span class="${tone(boot.net[0])}">${fR(boot.net[0])}</span> · median ${fR(boot.net[1])} · 95 % ${fR(boot.net[2])}</div><div>Max drawdown: median ${f2(boot.dd[0])}R · bad case (95 %) <b>${f2(boot.dd[1])}R</b> (${usd(boot.dd[1] * S.perR)})</div><div class="po-mut">${boot.runs} resamples; ${pct(boot.lossShare)} lose. Passes when even the 5 % case is positive.</div>`,
            mcOk,
          )
        : '',
      importance?.length
        ? card(
            'What matters (ML importance)',
            `${importance
              .slice()
              .sort((a, b) => b.share - a.share)
              .map((x) => `<div class="po-imp"><span>${esc(x.label)}</span><i style="width:${(x.share * 100).toFixed(0)}%"></i><b>${pct(x.share)}</b></div>`)
              .join('')}<div class="po-mut">Random-forest permutation importance: how much the predicted score breaks when an input is shuffled. Inputs near 0 % barely matter — leave them at their defaults.</div>`,
          )
        : '',
      card(
        'Search',
        `<div>Best ${esc(lab)} after each try</div>${spark(res.trace)}<div class="po-mut">${res.method === 'rl' ? `${res.rows.filter((r) => r.via === 'policy').length} chosen by the learned policy` : `${res.rows.filter((r) => r.via === 'model').length} chosen by the model`} · ${res.rows.filter((r) => r.via === 'random' || r.via === 'grid').length} ${res.method === 'grid' ? 'grid' : 'random'} · costs: fee ${S.costs.feePct}% + slippage ${S.costs.slipPct}% a side + ${S.costs.fixedR}R a trade</div>`,
      ),
    ].join('');
    const verdict = `<div class="po-verdict"><b>${passes} of ${checks} overfitting checks passed.</b> ${
      passes === checks && checks >= 4 ? 'The best combination looks robust on this data — in the past only: test it on demo before real money.' : passes >= Math.ceil(checks / 2) ? 'Mixed: treat the improvement as uncertain.' : 'The in-sample improvement is likely luck or curve-fitting: keep the current settings or widen the test.'
    } Optimised numbers are in-sample; the out-of-sample and walk-forward numbers are closer to what trading it would have given, and nothing here promises profit.</div>`;
    const decide = `<div class="po-ctl po-decide"><b>Best combination:</b> ${vals(best)}<button type="button" class="po-btn po-go" data-po="apply" data-i="${res.rows.indexOf(best)}" title="Write these values into the strategy's settings (its window, the chart, scanners, alerts and Report use them)">✓ Accept</button><button type="button" class="po-btn po-no" data-po="reject" title="Keep the current settings and clear these results">✗ Reject</button><button type="button" class="po-btn" data-po="again" title="Search again with a new seed, the ranges re-centred on this best combination">↻ Optimise again</button></div>`;
    return `${head}${auto}${verdict}${decide}${undo.length ? `<div class="po-ok">${esc(undoWhat)} <button type="button" class="po-btn po-sm" data-po="undo">↶ Undo</button></div>` : ''}<div class="po-cards">${cards}</div>${simView()}${note ? `<div class="po-ok">${esc(note)}</div>` : ''}${table(ranked, cur)}${heatmap()}`;
  };

  const render = () => {
    if (!bodies.size) return;
    const st = strat();
    const inputs = st ? strategyOptInputs(st.id) : [];
    // Start with the first two numeric inputs ticked (the rest are a click away).
    if (st && !inputs.some((i) => i.key in S.vary)) inputs.filter((i) => i.type === 'num').slice(0, 2).forEach((i) => (S.vary[i.key] = { on: true }));
    const html = `<div class="po-win">
      <div class="po-mut po-intro">Finds better inputs for a strategy by backtesting it on real history from your feeds, with costs. A statistical (Gaussian-process) or machine-learning (random-forest) model learns from each backtest which combination to try next. It ranks on the in-sample part only, shows the rest separately, and checks how much of the result could be luck.</div>
      ${controls(st, inputs)}
      ${busy || progress ? `<div class="po-prog"><div style="width:${(pctDone * 100).toFixed(1)}%"></div></div><div class="po-mut">${esc(progress)}</div>` : ''}
      ${err ? `<div class="po-warn">${esc(err)}</div>` : ''}
      ${!out && undo.length ? `<div class="po-ok">${esc(undoWhat)} <button type="button" class="po-btn po-sm" data-po="undo">↶ Undo</button></div>` : ''}
      ${!out && note ? `<div class="po-warn">${esc(note)}</div>` : ''}
      ${results()}
    </div>`;
    for (const b of bodies) {
      const tw = b.querySelector<HTMLElement>('.po-res')?.parentElement;
      const keep = tw?.scrollTop ?? 0;
      b.innerHTML = html;
      const tw2 = b.querySelector<HTMLElement>('.po-res')?.parentElement;
      if (tw2) tw2.scrollTop = keep;
    }
  };

  // ── Run ────────────────────────────────────────────────────────────────────

  const runOnPage = (job: SmartJob, onStep: (s: JobStep) => void, signal: AbortSignal): Promise<SmartJobResult> =>
    new Promise((resolve, reject) => {
      const g = smartJobSteps(job, REPORT_STRATEGIES);
      const tick = () => {
        const t0 = performance.now();
        try {
          let last: JobStep | undefined;
          while (performance.now() - t0 < 30) {
            if (signal.aborted) return reject(new DOMException('stopped', 'AbortError'));
            const x = g.next();
            if (x.done) return resolve(x.value);
            last = x.value;
          }
          if (last) onStep(last);
        } catch (e) {
          return reject(e);
        }
        setTimeout(tick, 0);
      };
      tick();
    });

  const runInWorker = (job: SmartJob, onStep: (s: JobStep) => void, signal: AbortSignal): Promise<SmartJobResult> =>
    new Promise((resolve, reject) => {
      let w: Worker;
      try {
        w = new Worker(new URL('../workers/paramOpt.worker.ts', import.meta.url), { type: 'module' });
      } catch (e) {
        reject(Object.assign(new Error('no worker'), { noWorker: true, cause: e }));
        return;
      }
      let started = false;
      const end = () => w.terminate();
      signal.addEventListener('abort', () => {
        end();
        reject(new DOMException('stopped', 'AbortError'));
      });
      w.onerror = (e) => {
        e.preventDefault?.();
        end();
        reject(Object.assign(new Error(e.message || 'worker failed'), { noWorker: !started }));
      };
      w.onmessage = (e: MessageEvent<OptWorkerOut>) => {
        const m = e.data;
        if (m.type === 'progress') {
          started = true;
          onStep(m.step);
        } else if (m.type === 'done') {
          end();
          resolve(m.result);
        } else {
          end();
          reject(new Error(m.message));
        }
      };
      const storage: Array<[string, string]> = [];
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k !== null) storage.push([k, localStorage.getItem(k) ?? '']);
        }
      } catch {
        /* storage unavailable: the worker runs with the defaults */
      }
      w.postMessage({ type: 'start', job, storage } satisfies OptWorkerIn);
    });

  const run = async () => {
    const st = strat();
    if (!st || busy) return;
    const inputs = strategyOptInputs(st.id);
    const vary = inputs.filter((i) => S.vary[i.key]?.on);
    const tf = tfNow(st);
    const syms = symbolsNow();
    const from = Date.parse(`${S.from}T00:00:00Z`);
    const to = Math.min(Date.now(), Date.parse(`${S.to}T00:00:00Z`) + DAY);
    err = '';
    note = '';
    if (!vary.length) err = 'Tick at least one input to vary.';
    else if (!syms.length) err = 'Enter a symbol.';
    else if (!(to - from >= 3 * DAY)) err = 'Pick at least a few days between From and To.';
    if (err) return render();
    busy = true;
    out = undefined;
    undo = [];
    const ac = new AbortController();
    stop = () => ac.abort();
    const kind = feedNow();
    const venue = feeds().find(([v]) => v === kind)?.[1] ?? kind;
    try {
      const markets: ParamMarket[] = [];
      const warm = Math.max(10 * DAY, 400 * tf, (st.warmDays ?? 0) * DAY);
      const skipped: string[] = [];
      for (let i = 0; i < syms.length; i++) {
        const sym = syms[i];
        const why = st.tfProblem(tf, sym);
        if (why) {
          skipped.push(`${sym}: ${why}`);
          continue;
        }
        progress = `Loading ${sym} ${tfLabel(tf)} history from ${venue} (${i + 1} of ${syms.length})…`;
        pctDone = i / syms.length / 4;
        render();
        const rb = await loadRange(kind, sym, tf, from - warm, to, ac.signal);
        if (rb.bars.length < 60) {
          skipped.push(`${sym}: only ${rb.bars.length} bars from ${venue} for these dates`);
          continue;
        }
        const rctx = await strategyCtx(st, kind, sym, tf, from - warm, to, ac.signal);
        markets.push({ bars: rb.bars, symbol: sym, venue, tf, ctx: rctx });
      }
      note = skipped.length ? `Skipped — ${skipped.join(' · ')}` : '';
      if (!markets.length) throw new Error(skipped.join(' · ') || 'no market loaded');
      // What the venue really gave: a venue with a short history (Vest: ~500 candles per timeframe, so 1m ≈ 8 hours)
      // can start long after From, leaving the in-sample part empty. Trim the dates to the data so both parts have
      // candles, and say so.
      const hm = (t: number) => new Date(t).toISOString().slice(0, 16).replace('T', ' ');
      const firstT = Math.min(...markets.map((m) => m.bars[0].t));
      const lastT = Math.max(...markets.map((m) => m.bars[m.bars.length - 1].t)) + tf;
      const cover = markets.map((m) => `${m.symbol}: ${m.bars.length.toLocaleString()} candles, ${hm(m.bars[0].t)} → ${hm(m.bars[m.bars.length - 1].t + tf)} UTC`).join(' · ');
      let runFrom = from;
      let runTo = to;
      if (firstT > from + 2 * tf || lastT < to - 2 * tf) {
        runFrom = Math.max(from, firstT + Math.min(warm, (lastT - firstT) * 0.1));
        runTo = Math.min(to, lastT);
        const short = markets.some((m) => m.bars.length <= 600);
        note = [
          note,
          `Data from ${venue}: ${cover}. Dates trimmed to the data (${hm(runFrom)} → ${hm(runTo)} UTC) so the in-sample and out-of-sample parts both have candles.`,
          short ? `${venue} gives only about 500 candles per timeframe — too short to trust; use a higher timeframe (${venue} H1 ≈ 3 weeks, 4H ≈ 80 days) or a venue with deep history.` : '',
        ]
          .filter(Boolean)
          .join(' ');
      }
      const axes: ParamAxis[] = vary.map((i) => ({ label: i.label, target: i.target, values: inputAxisValues(i, S.vary[i.key]), step: i.step, min: i.min, max: i.max }));
      const job: SmartJob = {
        strategyId: st.id,
        axes,
        markets,
        opts: { method: S.method, budget: S.budget, by: S.by, minTrades: S.minTrades, split: S.split, from: runFrom, to: runTo, current: vary.map((i) => i.cur), seed },
        costs: { ...S.costs },
        folds: S.folds,
        boots: 400,
        pick: S.pick,
        sim: { ...S.acct },
      };
      const t0 = performance.now();
      const onStep = (s: JobStep) => {
        pctDone = 0.25 + 0.75 * (s.done / Math.max(1, s.total));
        progress = autoTag +
          (s.phase === 'checks'
            ? 'Overfitting checks (deflated Sharpe, Reality Check bootstrap, walk-forward)…'
            : `Backtested ${s.done} of ${s.total} combinations · best in-sample ${Number.isFinite(s.best) ? s.best.toFixed(3) : '— (none with enough trades yet)'} · ${((performance.now() - t0) / 1000).toFixed(0)} s`);
        render();
      };
      let worker = true;
      let result: SmartJobResult;
      try {
        result = await runInWorker(job, onStep, ac.signal);
      } catch (e) {
        if (!(e as { noWorker?: boolean }).noWorker || ac.signal.aborted) throw e;
        worker = false;
        progress = 'Background worker unavailable: running on the page…';
        render();
        result = await runOnPage(job, onStep, ac.signal);
      }
      out = { ...result, st: st.id, symbols: markets.map((m) => m.symbol), tf, worker, inputs: vary, pick: S.pick };
      sortK = 'rank';
      sortDir = 1;
      progress = '';
    } catch (e) {
      progress = '';
      err = ac.signal.aborted ? 'Stopped.' : `The optimizer failed: ${String((e as Error)?.message ?? e).slice(0, 160)}`;
    }
    busy = false;
    stop = undefined;
    render();
  };

  /**
   * 🤖 Auto: the optimizer drives itself. It ticks every input (numbers get their automatic range), searches with the
   * reinforcement-learning policy, then re-centres the ranges on the best combination and searches again with a new
   * seed, round after round, until a round no longer improves the robust (plateau) in-sample score or 3 rounds are
   * done. Every round keeps the out-of-sample period untouched, so the final checks stay honest. Nothing is applied:
   * Accept / Reject stay with you.
   */
  const autoRun = async () => {
    const st = strat();
    if (!st || busy) return;
    const inputs = strategyOptInputs(st.id);
    if (!inputs.length) return;
    const was = { method: S.method, budget: S.budget, pick: S.pick };
    for (const i of inputs) S.vary[i.key] = { ...(S.vary[i.key] ?? {}), on: true };
    S.method = 'rl';
    S.pick = 'plateau';
    autoLog = [];
    let prev = -Infinity;
    const ROUNDS = 3;
    for (let r = 1; r <= ROUNDS; r++) {
      const space = inputs.reduce((n, i) => n * inputAxisValues(i, S.vary[i.key]).length, 1);
      S.budget = Math.max(40, Math.min(r === 1 ? 300 : 160, space + 1));
      autoTag = `🤖 Auto round ${r} of ${ROUNDS} · `;
      await run();
      if (!out) break; // stopped or failed: the message is already shown
      const best = rankBy(out.res, out.pick)[0];
      const score = best ? plateauScore(out.res, best) : -Infinity;
      autoLog.push(`Round ${r}: ${out.res.tested} tried · robust score ${Number.isFinite(score) ? score.toFixed(3) : '—'}${best ? ` · out-of-sample ${best.oos.sumR.toFixed(1)}R over ${best.oos.n} trades` : ''}`);
      if (!best) {
        autoLog.push(`No combination reached ${S.minTrades} in-sample trades: try longer dates, more symbols, a venue with deeper history, or lower Min trades.`);
        break;
      }
      if (r === ROUNDS) break;
      if (r > 1 && !(score > prev + Math.max(1e-3, Math.abs(prev) * 0.01))) {
        autoLog.push('Stopped: the last round did not improve the robust score (converged).');
        break;
      }
      prev = Math.max(prev, score);
      recentre(best);
      seed++;
    }
    autoTag = '';
    S.method = was.method;
    S.budget = was.budget;
    S.pick = was.pick;
    save();
    render();
  };

  /** Write a row's values into the strategy's saved settings (the chart, scanners and Report use them). */
  const apply = (row: Trial) => {
    if (!out) return;
    const st = out.st;
    const now = strategyOptInputs(st);
    const prev: Array<() => void> = [];
    out.res.axes.forEach((ax, a) => {
      const t = ax.target;
      const v = row.values[a];
      const was = now.find((i) => JSON.stringify(i.target) === JSON.stringify(t))?.cur;
      if (t.kind === 'section') {
        if (typeof v === 'number' || typeof v === 'boolean') {
          setSettingsValue(t.section, t.k, v);
          if (typeof was === 'number' || typeof was === 'boolean') prev.push(() => setSettingsValue(t.section, t.k, was));
        }
      } else {
        const g = { title: '', key: t.key, path: t.path, defaults: () => ({}), fields: [] };
        setInputValue(g, t.k, v);
        if (was !== undefined) prev.push(() => setInputValue(g, t.k, was));
      }
    });
    undo = prev;
    undoWhat = 'Accepted: these values are now in the strategy’s settings (its window, the chart, scanners, alerts and Report).';
    note = '';
    app.dirty = true;
    render();
  };

  /** Optimise again: each number range keeps its width, centred on the best value (inside the input's limits). */
  const recentre = (best: Trial | undefined) => {
    if (!out || !best) return;
    out.inputs.forEach((i, a) => {
      const b = best.values[a];
      if (i.type !== 'num' || typeof b !== 'number') return;
      const d = defaultRange(i);
      const v = S.vary[i.key] ?? { on: true };
      const half = Math.abs((v.to ?? d.to) - (v.from ?? d.from)) / 2;
      const step = v.step && v.step > 0 ? v.step : d.step;
      const dec = Math.max(0, Math.min(8, Math.ceil(-Math.log10(step) + 1e-9)));
      const snap = (x: number) => Number((Math.round(x / step) * step).toFixed(dec));
      S.vary[i.key] = { ...v, on: true, from: snap(Math.max(i.min ?? -Infinity, b - half)), to: snap(Math.min(i.max ?? Infinity, b + half)), step };
    });
    save();
  };

  /** Every input of the strategy back to its original (factory) value; Undo puts the values from before back. */
  const resetOriginal = () => {
    const st = strat();
    if (!st || busy) return;
    const before = strategyOptInputs(st.id);
    for (const g of inputsOf(st.id)?.groups ?? []) {
      if (isSection(g)) resetSettingsSection(g.section);
      else resetInputGroup(g);
    }
    undo = before.map((i) => () => {
      const t = i.target;
      if (t.kind === 'section') {
        if (typeof i.cur === 'number' || typeof i.cur === 'boolean') setSettingsValue(t.section, t.k, i.cur);
      } else setInputValue({ title: '', key: t.key, path: t.path, defaults: () => ({}), fields: [] }, t.k, i.cur);
    });
    undoWhat = `${st.name}: every input is back to its original value.`;
    out = undefined;
    note = '';
    // The ranges were set around the old values: start them again around the originals.
    for (const i of before) if (S.vary[i.key]) S.vary[i.key] = { on: S.vary[i.key].on };
    save();
    app.dirty = true;
    render();
  };

  // ── Events ─────────────────────────────────────────────────────────────────

  const onClick = (e: Event) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-po],[data-sort]');
    if (!el) return;
    if (el.dataset.sort && el.tagName === 'TH') {
      const k = el.dataset.sort;
      if (sortK === k) sortDir = -sortDir;
      else {
        sortK = k;
        sortDir = k === 'rank' ? 1 : -1;
      }
      return render();
    }
    const act = el.dataset.po;
    if (act === 'sym-x' && !busy) {
      S.symbols = symbolsNow().filter((x) => x !== el.dataset.k).join(',');
      save();
      return render();
    }
    if (act === 'run') {
      autoLog = [];
      void run();
    } else if (act === 'auto') void autoRun();
    else if (act === 'stop') stop?.();
    else if (act === 'view') {
      view = (el.dataset.v as typeof view) ?? 'both';
      render();
    } else if (act === 'apply' && out) {
      const r = out.res.rows[Number(el.dataset.i)];
      if (r) apply(r);
    } else if (act === 'reject') {
      // Keep the current settings (undo an Accept made from these results) and clear them.
      if (undoWhat.startsWith('Accepted')) for (const u of undo) u();
      undo = [];
      out = undefined;
      note = 'Rejected: the strategy keeps its current settings.';
      app.dirty = true;
      render();
    } else if (act === 'again' && out) {
      recentre(rankBy(out.res, out.pick)[0]);
      seed++;
      void run();
    } else if (act === 'reset') resetOriginal();
    else if (act === 'undo') {
      for (const u of undo) u();
      undo = [];
      undoWhat = '';
      note = 'Undone: the previous values are back.';
      app.dirty = true;
      render();
    }
  };
  const onChange = (e: Event) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    const act = el.dataset.po;
    if (!act || busy) return;
    const n = Number(el.value);
    const k = el.dataset.k ?? '';
    if (act === 'st') {
      S.st = el.value;
      S.tf = 0;
    } else if (act === 'feed') {
      S.feed = el.value;
      // Symbols are named differently on each venue: start from the chart's symbol again.
      S.symbols = '';
    }
    else if (act === 'sym1' || act === 'sym-add') {
      const cur = symbolsNow();
      const next = act === 'sym1' ? [el.value, ...cur.slice(1).filter((x) => x !== el.value)] : el.value && !cur.includes(el.value) ? [...cur, el.value] : cur;
      S.symbols = next.filter(Boolean).slice(0, 6).join(',');
    }
    else if (act === 'tf') S.tf = n;
    else if (act === 'from' || act === 'to') S[act] = el.value;
    else if (act === 'method') S.method = el.value as SearchMethod;
    else if (act === 'by') S.by = el.value as ParamRank;
    else if (act === 'budget' && n >= 5) S.budget = Math.min(1000, Math.round(n));
    else if (act === 'minTrades' && n >= 1) S.minTrades = Math.round(n);
    else if (act === 'split' && n >= 30 && n <= 95) S.split = n / 100;
    else if (act === 'folds' && n >= 2) S.folds = Math.min(10, Math.round(n));
    else if ((act === 'feePct' || act === 'slipPct' || act === 'fixedR') && n >= 0) S.costs[act] = n;
    else if (act === 'perR' && n > 0) S.perR = n;
    else if (act === 'pick') S.pick = el.value as PickMode;
    else if (act === 'a-sizing') S.acct.sizing = el.value as SimAccount['sizing'];
    else if ((act === 'a-balance' || act === 'a-risk') && n > 0) S.acct[act === 'a-balance' ? 'balance' : 'risk'] = n;
    else if (act === 'a-maxOpen' && n >= 0) S.acct.maxOpen = Math.round(n);
    else if (act === 'v-on') S.vary[k] = { ...(S.vary[k] ?? {}), on: (el as HTMLInputElement).checked };
    else if ((act === 'v-from' || act === 'v-to' || act === 'v-step') && Number.isFinite(n)) S.vary[k] = { ...(S.vary[k] ?? {}), on: S.vary[k]?.on ?? true, [act.slice(2)]: n };
    else if (act === 'hx') hx = n;
    else if (act === 'hy') hy = n;
    save();
    render();
  };

  if (!document.getElementById('po-style')) {
    const stl = document.createElement('style');
    stl.id = 'po-style';
    stl.textContent = `.po-win{display:flex;flex-direction:column;gap:7px;font-size:12px;min-width:min(360px,100%);max-width:1180px}
.po-ctl{display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center}
.po-ctl label{display:flex;gap:4px;align-items:center;white-space:nowrap}
.po-ctl select,.po-ctl input{max-width:240px}
.po-chip{display:inline-flex;align-items:center;gap:2px;padding:1px 2px 1px 7px;border:1px solid var(--border,#2a2f3a);border-radius:10px;font-size:11px}
.po-chip button{border:0;background:none;color:inherit;cursor:pointer;padding:0 4px;font-size:12px;line-height:1}
.po-opt-off{color:#7a7f8a}
.po-mut{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.po-intro,.po-about{max-width:900px}
.po-warn{color:#ffb74d;font-size:11.5px}
.po-ok{color:#26a69a;font-size:11.5px;display:flex;gap:8px;align-items:center}
.po-btn{padding:3px 10px;border-radius:5px;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.06);color:inherit;cursor:pointer}
.po-btn:disabled{opacity:.45;cursor:default}
.po-go{background:#00897b;border-color:#00897b;color:#fff;font-weight:600}
.po-no{border-color:rgba(239,83,80,.6)}
.po-decide{padding:6px 8px;border:1px solid rgba(38,166,154,.4);border-radius:7px}
.po-sm{padding:1px 7px;font-size:11px}
.po-act{background:rgba(38,166,154,.35)}
.po-tw{overflow:auto;max-height:420px;border:1px solid rgba(255,255,255,.08);border-radius:6px}
.po-inputs{max-height:220px}
.po-t{border-collapse:collapse;width:100%;font-size:11.5px}
.po-t th,.po-t td{padding:3px 6px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06);white-space:nowrap}
.po-t th{position:sticky;top:0;background:var(--panel,#141a24);z-index:1;font-weight:600}
.po-res tr:nth-child(2) th{top:22px}
.po-t th:first-child,.po-t td:first-child{text-align:left}
.po-inputs td:first-child,.po-inputs td:nth-child(3){text-align:left}
.po-rng input{width:64px}
.po-on td{background:rgba(38,166,154,.07)}
.po-s{cursor:pointer;user-select:none}
.po-oos{color:#9fb3ff}
.po-res td.po-oos{color:inherit;background:rgba(120,140,255,.05)}
.po-res td.po-oos.po-up{color:#26a69a}.po-res td.po-oos.po-dn{color:#ef5350}
.po-cur td{background:rgba(255,193,7,.08)}
.po-up{color:#26a69a}.po-dn{color:#ef5350}
.po-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:6px}
.po-card{border:1px solid rgba(255,255,255,.1);border-radius:7px;padding:6px 8px;display:flex;flex-direction:column;gap:3px}
.po-card .po-btn{align-self:flex-start;margin-top:3px}
.po-pass{border-color:rgba(38,166,154,.55)}.po-fail{border-color:rgba(239,83,80,.5)}
.po-h{font-weight:700;font-size:11px;letter-spacing:.03em}
.po-verdict{padding:6px 8px;border-radius:6px;background:rgba(255,255,255,.04);line-height:1.4}
.po-prog{height:4px;border-radius:2px;background:rgba(255,255,255,.08);overflow:hidden}.po-prog div{height:100%;background:#26a69a;transition:width .2s}
.po-hm td{text-align:center;min-width:44px}.po-hm-e{font-style:italic;opacity:.7}.po-hm-b{outline:2px solid #fff;outline-offset:-2px;font-weight:700}.po-hm-x{color:var(--muted,#8a93a6)}
.po-imp{display:grid;grid-template-columns:minmax(80px,1fr) 2fr auto;gap:6px;align-items:center}.po-imp span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.po-imp i{display:block;height:7px;border-radius:3px;background:#26a69a;min-width:1px}
.po-simgrid{display:grid;grid-template-columns:minmax(0,1.2fr) minmax(0,1fr);gap:8px;align-items:start}.po-sim th:first-child{text-align:left}.po-bal{width:100%;height:120px;display:block}
@media (max-width:860px){.po-simgrid{grid-template-columns:1fr}}
.po-spark{display:block;max-width:100%}
@media (max-width:640px){.po-ctl label{white-space:normal}.po-cards{grid-template-columns:1fr}}`;
    document.head.append(stl);
  }

  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'param-optimizer',
        title: 'Indicator optimizer — statistical / ML parameter search with overfitting checks',
        build: (body: HTMLElement) => {
          bodies.add(body);
          if (!busy) S = load();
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
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'param-optimizer' } }));

  // ── Ribbon: Indicators & Strategies → 🎛 Optimizer ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="paramOptimizerBtn" title="Indicator optimizer: improve a strategy’s inputs with a Bayesian (Gaussian-process) or random-forest model, with out-of-sample, deflated-Sharpe, Reality Check and walk-forward checks"><span>🎛</span>Optimizer</button></div>' +
      '<div class="rcap">Optimizer</div>';
    pane.append(group);
    group.querySelector('#paramOptimizerBtn')?.addEventListener('click', open);
  }
}
