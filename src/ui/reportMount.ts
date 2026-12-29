/**
 * Report ribbon tab: backtests TradeMax strategies over many markets and dates and shows the result as a dashboard.
 *  - Ribbon (Report tab): feeds (several at once), markets (all / top N / the chart's / my list), strategies (several at
 *    once, each with its saved indicator settings), timeframe, period (1M / 3M / 6M / 1Y or calendar dates), account
 *    (balance, $ or % risk, costs per trade, max trades open), Run / Stop / Report / CSV.
 *  - Run: downloads each feed · market · timeframe once (cached, src/report/data.ts), runs each strategy's engine
 *    (src/report/strategies.ts), and fills the dashboard while it goes.
 *  - Dashboard (below the ribbon): Overview (KPI tiles, equity + drawdown, monthly returns, R distribution), Compare
 *    (each strategy, feed and side as its own account), Breakdown (markets, months, sides, strategies, feeds, weekdays,
 *    hours, weekday × hour), Risk (Monte Carlo, drawdown, streaks, significance, sizing), Trades, Data coverage.
 *    Click any row, bar or cell to drill down: the whole report filters to it (chips at the top undo it).
 *  - Account, cost and period changes inside the downloaded range recompute at once; feed / market / strategy /
 *    timeframe changes need Run (cached data makes a re-run quick). Maths: src/report/metrics.ts. Signals only.
 */
import { bestRisk, closedTrades, historicalPass, monteCarloPass, riskLadder, tradingDays, type SimOpts as PropSimOpts, type ChallengeStats, type FailReason, type PhaseRules, type SimTradeR } from '../report/propSim';
import { checkFirm, confirmFirm, datasetInfo, dueFirms, refreshDataset, propFirms, propPrograms, setProgramPhases, watchAvailable, watchState, type FirmMeta, type ProgramMeta } from '../report/propRules';
import { autoValues, PARAM_RANK, paramSearchSteps, paramWalkForward, rankParamRows, refineAxes, type ParamAxis, type ParamInput, type ParamMarket, type ParamRank, type ParamResult, type ParamRow } from '../report/paramOpt';
import { strategyCtx } from '../report/runCtx';
import { addStopAlts, applyStop, ruleOfKey, StopRule, STOP_GRID, stopKey, stopLabel } from '../report/stopMgmt';
import { inputChanged, inputsOf, inputValue, isSection, resetInputGroup, resetSettingsSection, setInputValue, setSettingsValue, settingsSection, type InputField, type StoreGroup } from '../report/strategyInputs';
import type { OrderflowApp } from '../app';
import { TIMEFRAMES } from '../core/timeframes';
import { fetchSymbols, SymbolInfo } from '../feeds/symbols';
import { loadRange } from '../report/data';
import { createAutoTrade } from './autoTradeMount';
import { KumoRecord, kumoStats, scoreKumo } from '../ai/kumo';
import { buildKumoRelational, kumoRelationalForecast, parseKumoRelational } from '../ai/kumoRelational';
import type { ExpBar } from '../indicators/expansion';
import type { DrawModel } from '../indicators/liquidityMap';
import drawStudy from '../indicators/liquidityDraw.json';
import { categoryOf } from '../setups/quantStudy';
import { analystPrompt, KUMO_TAG_NAMES, KumoTag, kumoTag, mdLite, reportInsights } from '../report/ai';
import { advise } from '../report/advice';
import { docx, DocTable, pptx, ReportDoc, reportHtml, Sheet, xlsx } from '../report/export';
import { AGREE_RULES, AgreeRule, COMBINE_MODES, CombineMode, COMBO_ID, combineTrades } from '../report/combine';
import { BtTrade, DrawTone, Group, kpis, Kpis, mcOpts, monteCarlo, robustness, simulate, SimOpts, SimTrade, Sizing } from '../report/metrics';
import { flipReportTrades } from '../report/flipDir';
import { DIRECTION_LABEL, isTradeDirection, TRADE_DIRECTIONS, type TradeDirection } from '../indicators/tradeDir';
import { BiasState, REPORT_STRATEGIES, ReportStrategy } from '../report/strategies';
import { LEFT_OUT, REPORT_ALL, TOOL_INPUTS } from '../report/strategiesTools';
import { createTop5 } from './top5View';
import { apMethodLab, ApLab, AP_METHODS, AP_RULES, ApPool, apPoolSteps, ApRank, ApRuleCompare, apSimulate, AutoPilot, candidateTrades, compareApRules, DEFAULT_WEIGHTS, heatmap, Leg, OptCandidate, OptInput, OptResult, OptRow, OptStats, Overfit, optimizeAsync, overfit, pareto, portfolio, RANK_BY, rankRows, RankBy, RankWeights, sensitivity, sessions, WalkForward, walkForward } from '../report/optimizer';

const KEY = 'trademax.report.v1';
const M = 60_000;
const H = 60 * M;
const DAY = 24 * H;
type Period = '1M' | '3M' | '6M' | '1Y' | 'custom';
type Markets = 'all' | 'top10' | 'top25' | 'top50' | 'chart' | 'list' | 'group';
export interface ReportSettings {
  feeds: string[];
  markets: Markets;
  list: string;
  /** Markets = 'group': the feed's category (Weltrade: Forex Majors, Metals, SyntX …; Deriv: forex, synthetic_index …). */
  group: string;
  strategies: string[];
  /** 0 = each strategy's own timeframe. */
  tf: number;
  period: Period;
  from: string;
  to: string;
  balance: number;
  sizing: Sizing;
  risk: number;
  cost: number;
  maxOpen: number;
  /** Leveraged sizing: leverage, fee % per side, maintenance margin %. Futures: $ per point, commission per contract. */
  lev: number;
  feePct: number;
  mmPct: number;
  pointValue: number;
  commission: number;
  /** strategies[0] = the primary strategy, the rest = secondaries. How they combine (portfolio = all trades). */
  combine: CombineMode;
  /** Entry confluence: all / any / at least two secondaries must agree. */
  agree: AgreeRule;
  /** Confirmation window, hours either side of the entry. */
  comboH: number;
  /** Stop management: the strategy's own stop, breakeven, trailing, or both (replayed on the candles). */
  stopMode: 'own' | 'be' | 'trail' | 'both';
  /** Breakeven: once +beAt R, stop to entry + beLock R. Trailing: from +trAt R, trDist R behind the best price. */
  beAt: number;
  beLock: number;
  trAt: number;
  trDist: number;
  /** Take the strategies' trades as they are, or the other side of them (src/report/flipDir.ts). Never auto-trade. */
  direction: TradeDirection;
}
/** The Report's stop rule. */
export function stopRuleOf(s: Pick<ReportSettings, 'stopMode' | 'beAt' | 'beLock' | 'trAt' | 'trDist'>): StopRule {
  const be = s.stopMode === 'be' || s.stopMode === 'both';
  const tr = s.stopMode === 'trail' || s.stopMode === 'both';
  return { beAt: be ? s.beAt : 0, beLock: be ? s.beLock : 0, trAt: tr ? s.trAt : 0, trDist: tr ? s.trDist : 0 };
}
const DEF: ReportSettings = {
  feeds: ['deriv'],
  markets: 'all',
  list: '',
  group: '',
  strategies: ['poi-cisd'],
  tf: 0,
  period: '1M',
  from: '',
  to: '',
  balance: 10_000,
  sizing: 'fixed',
  risk: 200,
  cost: 0,
  maxOpen: 0,
  combine: 'portfolio',
  agree: 'any',
  comboH: 4,
  lev: 10,
  feePct: 0.035,
  mmPct: 0.5,
  pointValue: 1,
  commission: 0,
  stopMode: 'own',
  beAt: 1,
  beLock: 0,
  trAt: 1,
  trDist: 1,
  direction: 'with',
};
/** Feeds without a market list or long public history (replays, synthetic, spreads, bridges). */
const NOT_FEEDS = new Set(['synthetic', 'csv', 'venue-file', 'multi', 'multi-open', 'spread', 'mt5', 'atas', 'ib', 'rithmic', 'ninjatrader', 'tradingview']);
const MONTHS = { '1M': 1, '3M': 3, '6M': 6, '1Y': 12 } as const;

interface Cov {
  venue: string;
  kind: string;
  symbol: string;
  tf: number;
  bars: number;
  first?: number;
  last?: number;
  trades: number;
  err?: string;
  /** Start of the loaded window (the chart reuses the cached candles). */
  loadFrom: number;
}
interface Run {
  from: number;
  to: number;
  trades: BtTrade[];
  cov: Cov[];
  done: number;
  total: number;
  running: boolean;
  label: string;
  strategies: string[];
  notes: string[];
  /** Bias-only secondaries (Top-down MTF): strategy → venue|symbol → state. */
  states: Record<string, Record<string, BiasState>>;
  /** Open trades and waiting setups at the last bar (chart only). */
  open: BtTrade[];
  /** Secondary-only signals (Key Levels, AMD Cycle): confirmations / exits, never in the statistics. */
  signals: BtTrade[];
  /** Stop-management rules replayed on this run's candles (stopMgmt keys); another rule needs a new Run. */
  stopKeys?: string[];
}
type Filter = Partial<Record<'venue' | 'strategy' | 'symbol' | 'month' | 'dir' | 'wd' | 'hour' | 'kumo', string>>;
type Tab = 'overview' | 'chart' | 'top5' | 'opt' | 'advice' | 'ai' | 'robust' | 'saved' | 'compare' | 'breakdown' | 'risk' | 'trades' | 'data';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmt = (n: number, d = 2) => (Number.isFinite(n) ? n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }) : n > 0 ? '∞' : '–');
const usd = (n: number, sign = false) => (Number.isFinite(n) ? `${sign && n > 0 ? '+' : n < 0 ? '−' : ''}$${fmt(Math.abs(n))}` : '–');
const pct = (n: number, sign = false, d = 1) => (Number.isFinite(n) ? `${sign && n > 0 ? '+' : n < 0 ? '−' : ''}${fmt(Math.abs(n), d)} %` : '–');
const fR = (n: number) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${fmt(Math.abs(n))}R`;
const tone = (n: number) => (n > 0 ? 'rp-pos' : n < 0 ? 'rp-neg' : '');
const dayStr = (t: number) => new Date(t).toISOString().slice(0, 10);
const when = (t: number) => new Date(t).toLocaleString('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit' });
const tfName = (ms: number) => TIMEFRAMES.find(([v]) => v === ms)?.[1] ?? (ms >= H ? `${ms / H}h` : `${ms / M}m`);
const monthName = (k: string) => new Date(`${k}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'short', year: '2-digit', timeZone: 'UTC' });
const WD = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

export function loadReportSettings(): ReportSettings {
  try {
    const s = { ...DEF, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<ReportSettings>) };
    if (!COMBINE_MODES.some(([m]) => m === s.combine)) s.combine = 'portfolio';
    return s;
  } catch {
    return { ...DEF };
  }
}

/** [from, to) of the chosen period; presets end now. */
export function reportPeriod(s: Pick<ReportSettings, 'period' | 'from' | 'to'>, now = Date.now()): [number, number] {
  if (s.period !== 'custom') {
    const d = new Date(now);
    d.setUTCMonth(d.getUTCMonth() - MONTHS[s.period]);
    return [d.getTime(), now];
  }
  const a = Date.parse(`${s.from}T00:00:00Z`);
  const b = Date.parse(`${s.to}T00:00:00Z`) + DAY;
  return Number.isFinite(a) && Number.isFinite(b) && b > a ? [a, Math.min(b, now)] : reportPeriod({ ...s, period: '1M' }, now);
}

/** A strategy's timeframe: the chosen one, else its own default, else the first that works. */
function tfFor(st: ReportStrategy, tf: number): { tf: number; why: string } {
  if (tf) return { tf, why: st.tfProblem(tf) };
  for (const c of [st.defaultTf, 15 * M, 5 * M, 30 * M, H, M]) if (!st.tfProblem(c)) return { tf: c, why: '' };
  return { tf: st.defaultTf, why: st.tfProblem(st.defaultTf) };
}

// ── SVG charts ───────────────────────────────────────────────────────────────

interface Series {
  pts: Array<[number, number]>;
  color: string;
  width?: number;
  step?: boolean;
}
function niceTicks(lo: number, hi: number, n = 5): number[] {
  if (!(hi > lo)) return [lo];
  const raw = (hi - lo) / n;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((k) => k >= raw) ?? raw;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(+v.toPrecision(12));
  return out;
}
/** Charts the pointer can read: id → series, x range and value format (filled by lineChart, read by the hover code). */
const CHARTS = new Map<string, { series: Series[]; x0: number; x1: number; yFmt: (v: number) => string; names?: string[] }>();
let chartSeq = 0;
function lineChart(series: Series[], x0: number, x1: number, o: { h?: number; yFmt?: (v: number) => string; base?: number; area?: boolean; bands?: Array<[number, number, number]>; bandX?: number[]; names?: string[] } = {}): string {
  const W = 760;
  const Hh = o.h ?? 240;
  const L = 64;
  const R = 12;
  const T = 10;
  const B = 24;
  const all = series
    .flatMap((s) => s.pts.map((p) => p[1]))
    .concat(o.base !== undefined ? [o.base] : [])
    .concat(o.bands ? o.bands.flat() : []);
  if (!all.length) return '<div class="rp-empty">No data</div>';
  let lo = Math.min(...all);
  let hi = Math.max(...all);
  if (hi === lo) {
    hi += 1;
    lo -= 1;
  }
  const pad = (hi - lo) * 0.06;
  lo -= pad;
  hi += pad;
  const x = (t: number) => L + ((t - x0) / Math.max(1, x1 - x0)) * (W - L - R);
  const y = (v: number) => T + ((hi - v) / (hi - lo)) * (Hh - T - B);
  const yf = o.yFmt ?? ((v: number) => fmt(v, 0));
  let g = '';
  for (const v of niceTicks(lo, hi)) g += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="rp-grid"/><text x="${L - 6}" y="${y(v) + 4}" text-anchor="end" class="rp-ax">${esc(yf(v))}</text>`;
  const nX = 6;
  for (let k = 0; k <= nX; k++) {
    const t = x0 + ((x1 - x0) * k) / nX;
    g += `<text x="${x(t)}" y="${Hh - 6}" text-anchor="${k === 0 ? 'start' : k === nX ? 'end' : 'middle'}" class="rp-ax">${new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })}</text>`;
  }
  if (o.base !== undefined) g += `<line x1="${L}" x2="${W - R}" y1="${y(o.base)}" y2="${y(o.base)}" class="rp-base"/>`;
  if (o.bands && o.bandX) {
    const up = o.bands.map((b, i) => `${x(o.bandX![i]).toFixed(1)},${y(b[2]).toFixed(1)}`);
    const dn = o.bands.map((b, i) => `${x(o.bandX![i]).toFixed(1)},${y(b[0]).toFixed(1)}`).reverse();
    g += `<polygon points="${[...up, ...dn].join(' ')}" class="rp-band rp-fade"/>`;
    g += `<polyline points="${o.bands.map((b, i) => `${x(o.bandX![i]).toFixed(1)},${y(b[1]).toFixed(1)}`).join(' ')}" class="rp-bandmid" fill="none"/>`;
  }
  for (const s of series) {
    if (!s.pts.length) continue;
    let d = `M${x(s.pts[0][0]).toFixed(1)},${y(s.pts[0][1]).toFixed(1)}`;
    for (let i = 1; i < s.pts.length; i++) d += s.step ? ` H${x(s.pts[i][0]).toFixed(1)} V${y(s.pts[i][1]).toFixed(1)}` : ` L${x(s.pts[i][0]).toFixed(1)},${y(s.pts[i][1]).toFixed(1)}`;
    if (o.area) g += `<path d="${d} V${y(o.base ?? 0).toFixed(1)} H${x(s.pts[0][0]).toFixed(1)} Z" fill="${s.color}" opacity=".16" class="rp-fade"/>`;
    g += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${s.width ?? 2}" pathLength="1" class="rp-draw" stroke-linejoin="round"/>`;
  }
  const id = `c${++chartSeq}`;
  if (series.length) CHARTS.set(id, { series, x0, x1, yFmt: yf, names: o.names });
  g += `<line class="rp-cross" x1="0" x2="0" y1="${T}" y2="${Hh - B}" visibility="hidden"/>`;
  return `<svg viewBox="0 0 ${W} ${Hh}" class="rp-svg${series.length ? ' rp-hov' : ''}" data-chart="${id}" data-l="${L}" data-r="${R}" data-w="${W}" role="img">${g}</svg>`;
}

interface BarRow {
  label: string;
  sub?: string;
  v: number;
  text: string;
  extra?: string;
  f: keyof Filter;
  key: string;
}
/** Horizontal bar rows; each row drills down on click. */
function barRows(rows: BarRow[], active?: string): string {
  if (!rows.length) return '<div class="rp-empty">No trades</div>';
  const max = Math.max(...rows.map((r) => Math.abs(r.v)), 1e-9);
  return `<div class="rp-bars">${rows
    .map(
      (r, i) => `<button type="button" class="rp-barrow${active === r.key ? ' rp-on' : ''}" data-f="${r.f}" data-v="${esc(r.key)}" title="Show only ${esc(r.label)}">
      <span class="rp-bl"><b>${esc(r.label)}</b>${r.sub ? `<small>${esc(r.sub)}</small>` : ''}</span>
      <span class="rp-bt"><i class="rp-bar ${r.v >= 0 ? 'rp-barp' : 'rp-barn'}" style="width:${((Math.abs(r.v) / max) * 100).toFixed(1)}%;animation-delay:${Math.min(i, 20) * 25}ms"></i></span>
      <span class="rp-bv ${tone(r.v)}">${r.text}${r.extra ? `<small>${r.extra}</small>` : ''}</span></button>`,
    )
    .join('')}</div>`;
}
const groupRows = (g: Group[], f: keyof Filter, label: (k: string) => string, sub?: (x: Group) => string): BarRow[] =>
  g.map((x) => ({ label: label(x.key), sub: sub ? sub(x) : `${x.n} trades · ${fmt(x.winRate, 0)} % win`, v: x.pnl, text: usd(x.pnl, true), extra: fR(x.r), f, key: x.key }));

export function mountReport(ctx: { app: OrderflowApp }): void {
  const { app } = ctx;
  const pane = document.querySelector<HTMLElement>('[data-rpane="report"]');
  if (!pane) return;
  const S = loadReportSettings();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  let run: Run | undefined;
  let ac: AbortController | undefined;
  let filter: Filter = {};
  let tab: Tab = 'overview';
  let tradeQuery = '';
  let stale = false;
  // Optimizer: its own run with every strategy, the search result and the view's choices.
  let optRun: Run | undefined;
  let optIn: OptInput | undefined;
  let opt: OptResult | undefined;
  let optBusy = '';
  let optBy: RankBy = 'score';
  let optMin = 8;
  /** The optimizer also tries breakeven / trailing stops on its best candidates. */
  let optStops = true;
  let optShown: OptRow[] = [];
  let optW: RankWeights = { ...DEFAULT_WEIGHTS };
  let optFolds = 5;
  let optAnchored = false;
  let optStep = '';
  let optSub: OptSub = 'rank';
  let optParetoOnly = false;
  /** Candidate inspected on the Winner view ('' = the best). */
  let optFocus = '';
  /** Analyses of the current search, keyed by their settings. */
  const optCache = new Map<string, unknown>();

  if (!document.getElementById('rp-style')) {
    const st = document.createElement('style');
    st.id = 'rp-style';
    st.textContent = `
.rp-pane .rgroup{justify-content:center}
.rp-pane .rcol{gap:4px}
.rp-pane label.rp-in{display:flex;align-items:center;gap:4px;font-size:11px;color:var(--muted);white-space:nowrap}
.rp-pane input[type=number]{width:72px}.rp-pane input[type=date]{width:122px}
.rp-pane select,.rp-pane input{font-size:11px}
.rp-seg{display:inline-flex;border:1px solid var(--border);border-radius:5px;overflow:hidden;align-self:flex-start}
.rp-seg button{background:transparent;border:0;color:var(--text);font-size:11px;padding:3px 9px;cursor:pointer}
.rp-seg button.rp-on{background:var(--accent);color:#1a1205;font-weight:700}
.rp-pick{min-width:120px;max-width:200px;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px}
.rp-pop{position:fixed;z-index:10050;background:linear-gradient(var(--panel),var(--panel)),var(--bg);border:1px solid var(--border);border-radius:8px;padding:8px;max-height:60vh;overflow:auto;box-shadow:0 10px 30px rgba(0,0,0,.45);display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:240px;max-width:380px}
.rp-pop label{display:flex;gap:6px;align-items:flex-start;cursor:pointer}.rp-pop small{color:var(--muted);display:block}
.rp-logo{position:relative;display:inline-grid;place-items:center;width:18px;height:18px;flex:0 0 18px;border-radius:4px;background:var(--panel2,#333);color:var(--text);font-size:8px;font-weight:700;vertical-align:middle;overflow:hidden}.rp-logo img{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#fff}
.rp-firm{display:inline-flex;gap:6px;align-items:center;white-space:nowrap}.rp-firmrow{padding:8px 0;border-top:1px solid var(--border)}.rp-plist2{margin:4px 0;padding-left:18px;font-size:12px}.rp-plist2 li{margin:2px 0}
.rp-plist{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:4px 14px}.rp-pchk{display:flex;gap:6px;align-items:flex-start;font-size:12px;cursor:pointer}.rp-pchk small{display:block}
.rp-inpop{min-width:340px;max-width:440px;max-height:72vh}.rp-inhead small{margin-top:2px}.rp-instrat{border-top:1px solid var(--border);padding-top:6px}.rp-instrat summary{cursor:pointer;margin-bottom:4px}.rp-instrat summary small{display:inline}
.rp-ingrp{margin:4px 0 8px}.rp-ingt{display:flex;justify-content:space-between;align-items:center;font-weight:600;color:var(--muted);margin-bottom:3px}.rp-inrow{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:2px 0}.rp-inrow span{flex:1}
.rp-runbtn.rp-busy span{animation:rpSpin 1s linear infinite;display:inline-block}
@keyframes rpSpin{to{transform:rotate(360deg)}}
#rpView{position:fixed;left:0;right:0;bottom:0;z-index:9000;background:var(--bg);color:var(--text);display:flex;flex-direction:column;border-top:1px solid var(--border)}
#rpView[hidden]{display:none}
.rp-head{display:flex;align-items:center;gap:12px;padding:10px 16px;border-bottom:1px solid var(--border);background:var(--panel);flex-wrap:wrap}
.rp-head h2{margin:0;font-size:16px}
.rp-head .rp-sum{color:var(--muted);font-size:12px;flex:1;min-width:200px}
.rp-x{background:transparent;border:1px solid var(--border);color:var(--text);border-radius:6px;padding:4px 10px;cursor:pointer}
.rp-prog{height:3px;background:var(--border);position:relative;overflow:hidden}.rp-prog i{position:absolute;left:0;top:0;bottom:0;background:var(--accent);transition:width .4s}
.rp-tabs{display:flex;gap:2px;padding:0 12px;border-bottom:1px solid var(--border);background:var(--panel);overflow-x:auto}
.rp-tabs button{background:transparent;border:0;border-bottom:2px solid transparent;color:var(--muted);padding:8px 12px;cursor:pointer;font-size:12px;white-space:nowrap}
.rp-tabs button.rp-on{color:var(--text);border-bottom-color:var(--accent)}
.rp-chips{display:flex;gap:6px;align-items:center;flex-wrap:wrap;padding:8px 16px 0;font-size:12px;color:var(--muted)}
.rp-chip{background:color-mix(in srgb,var(--accent) 18%,transparent);color:var(--text);border:1px solid color-mix(in srgb,var(--accent) 50%,transparent);border-radius:999px;padding:2px 10px;cursor:pointer;font-size:12px}
.rp-body{flex:1;overflow:auto;padding:12px 16px 32px}
.rp-verdict{font-size:13px;line-height:1.55;margin:4px 0 12px;max-width:120ch}
.rp-warn{color:#f0b35a}
.rp-grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,440px),1fr));gap:12px}
.rp-card{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:12px;min-width:0}
.rp-card h3{margin:0 0 8px;font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:var(--muted);font-weight:600}
.rp-pop label[hidden]{display:none}.rp-find{position:sticky;top:-8px;padding:6px 8px;z-index:1;background:var(--bg);border:1px solid var(--border);border-radius:6px;color:var(--text)}
.rp-t5g{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:12px;margin:12px 0}.rp-t5{display:flex;flex-direction:column;gap:8px;align-items:flex-start}.rp-t5 h3{margin:0}.rp-t5n{font-size:16px}.rp-t5 small{color:var(--muted)}.rp-t5 .rp-x{margin-top:auto}
.rp-tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:8px;margin-bottom:12px}
.rp-tile{background:var(--panel);border:1px solid var(--border);border-radius:8px;padding:9px 10px;display:flex;flex-direction:column;gap:2px}
.rp-tile span{font-size:11px;color:var(--muted)}.rp-tile b{font:600 17px/1.15 ui-monospace,Consolas,monospace;font-variant-numeric:tabular-nums}
.rp-tile small{font-size:10.5px;color:var(--muted)}
.rp-svg{width:100%;height:auto;display:block}
.rp-grid{stroke:var(--border);stroke-width:1}.rp-base{stroke:var(--muted);stroke-dasharray:4 4;opacity:.7}
.rp-ax{fill:var(--muted);color:var(--muted);font:10px ui-monospace,Consolas,monospace}
.rp-band{fill:var(--accent);opacity:.16}.rp-bandmid{stroke:var(--accent);stroke-width:1.6;stroke-dasharray:5 4}
.rp-pos{color:#3fcf97}.rp-neg{color:#f07a72}
.rp-bars{display:flex;flex-direction:column;gap:3px}
.rp-barrow{all:unset;display:grid;grid-template-columns:minmax(110px,1.3fr) 2fr minmax(110px,auto);gap:10px;align-items:center;padding:4px 6px;border-radius:6px;cursor:pointer;font-size:12px}
.rp-barrow:hover,.rp-barrow:focus-visible{background:color-mix(in srgb,var(--accent) 10%,transparent)}
.rp-barrow.rp-on{outline:1px solid var(--accent)}
.rp-bl{display:flex;flex-direction:column;min-width:0}.rp-bl b{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}.rp-bl small{color:var(--muted);font-size:10.5px}
.rp-bt{height:10px;background:color-mix(in srgb,var(--border) 60%,transparent);border-radius:5px;overflow:hidden}
.rp-bar{display:block;height:100%;border-radius:5px;transform-origin:left}
.rp-barp{background:#3fcf97}.rp-barn{background:#f07a72}
.rp-bv{text-align:right;font:600 12px ui-monospace,Consolas,monospace;display:flex;flex-direction:column}.rp-bv small{color:var(--muted);font-weight:400}
.rp-t{border-collapse:collapse;width:100%;font-size:12px}
.rp-t th,.rp-t td{padding:5px 8px;text-align:right;white-space:nowrap;border-bottom:1px solid color-mix(in srgb,var(--border) 70%,transparent);font-variant-numeric:tabular-nums}
.rp-t th{color:var(--muted);font-weight:600;font-size:11px;position:sticky;top:0;background:var(--panel)}
.rp-t th:first-child,.rp-t td:first-child,.rp-t .l{text-align:left}
.rp-t tr[data-f]{cursor:pointer}.rp-t tr[data-f]:hover td{background:color-mix(in srgb,var(--accent) 8%,transparent)}
.rp-tw{overflow:auto;max-height:520px}
.rp-heat{display:grid;gap:3px}
.rp-cell{all:unset;border-radius:4px;padding:6px 4px;text-align:center;font:11px ui-monospace,Consolas,monospace;cursor:pointer}
.rp-cell.rp-on{outline:2px solid var(--accent)}
.rp-cell:focus-visible{outline:2px solid var(--accent)}
.rp-empty{color:var(--muted);font-size:12px;padding:12px 0}
.rp-legend{display:flex;gap:14px;flex-wrap:wrap;font-size:11px;color:var(--muted);margin-top:6px}.rp-legend i{display:inline-block;width:12px;height:3px;border-radius:2px;margin-right:5px;vertical-align:middle}
.rp-kv{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:4px 18px;font-size:12px}
.rp-kv div{display:flex;justify-content:space-between;gap:8px;border-bottom:1px dashed var(--border);padding:3px 0}.rp-kv span{color:var(--muted)}.rp-kv b{font-family:ui-monospace,Consolas,monospace;font-weight:600;text-align:right}
.rp-go{all:unset;box-sizing:border-box;background:var(--panel);border:1px solid var(--border);border-radius:8px;padding:9px 10px;display:flex;flex-direction:column;gap:2px;cursor:pointer;transition:border-color .15s,transform .15s}
.rp-go:hover,.rp-go:focus-visible{border-color:var(--accent);transform:translateY(-1px)}
.rp-hov{cursor:crosshair}.rp-cross{stroke:var(--muted);stroke-dasharray:3 3}
#rpTip{position:fixed;z-index:10060;pointer-events:none;background:var(--panel);border:1px solid var(--border);border-radius:6px;padding:6px 8px;font:11px ui-monospace,Consolas,monospace;box-shadow:0 6px 18px rgba(0,0,0,.4);white-space:nowrap}
#rpTip[hidden]{display:none}
.rp-t th{cursor:pointer;user-select:none}.rp-t th:hover{color:var(--text)}
.rp-link{all:unset;color:var(--accent);cursor:pointer;text-transform:none;letter-spacing:0}
.rp-ins{margin:0;padding-left:18px;display:grid;gap:5px;font-size:13px;line-height:1.45}
.rp-ai{font-size:13px;line-height:1.55;max-width:110ch}.rp-ai h4{margin:12px 0 4px;font-size:13px;color:var(--accent)}.rp-ai ul,.rp-ai ol{margin:4px 0;padding-left:20px;display:grid;gap:3px}.rp-ai p{margin:4px 0}
.rp-btn{background:var(--accent);color:#1a1205;border:0;border-radius:6px;padding:6px 12px;font-weight:700;cursor:pointer}.rp-btn[disabled]{opacity:.5;cursor:default}
.rp-anim .rp-draw{stroke-dasharray:1;stroke-dashoffset:1;animation:rpDraw 1.1s cubic-bezier(.3,.7,.2,1) forwards}
.rp-anim .rp-bar{animation:rpGrow .7s cubic-bezier(.3,.7,.2,1) both}
.rp-anim .rp-fade,.rp-anim .rp-tile,.rp-anim .rp-cell{animation:rpFade .5s ease-out both}
@keyframes rpDraw{to{stroke-dashoffset:0}}@keyframes rpGrow{from{transform:scaleX(0)}}@keyframes rpFade{from{opacity:0;transform:translateY(4px)}}
@media (prefers-reduced-motion:reduce){.rp-anim .rp-draw,.rp-anim .rp-bar,.rp-anim .rp-fade,.rp-anim .rp-tile,.rp-anim .rp-cell{animation:none;stroke-dashoffset:0}}
`;
    document.head.append(st);
  }

  // ── Ribbon pane ──
  pane.classList.add('rp-pane');
  const feedOptions = (): Array<[string, string]> => {
    const sel = document.getElementById('feed') as HTMLSelectElement | null;
    const out: Array<[string, string]> = [];
    for (const o of Array.from(sel?.options ?? [])) if (o.value && !NOT_FEEDS.has(o.value) && !o.value.startsWith('mt5')) out.push([o.value, o.text.replace(/\s+[—(].*$/, '').trim()]);
    return out.length
      ? out
      : [
          ['deriv', 'Deriv'],
          ['vest', 'Vest Markets'],
          ['hyperliquid', 'Hyperliquid'],
        ];
  };
  const feedLabel = (k: string) => feedOptions().find(([v]) => v === k)?.[1] ?? k;
  /** The combination's name, e.g. "POI · CISD ✚ CRT · IRL (confirmed ±4 h)". */
  const comboName = () => {
    const names = (run?.strategies ?? S.strategies).map((id) => REPORT_ALL.find((x) => x.id === id)?.name ?? id);
    const [p, ...sec] = names;
    const agree = AGREE_RULES.find(([a]) => a === S.agree)?.[1] ?? '';
    const parts = [S.combine === 'filter' || S.combine === 'both' ? `entries when ${agree} (±${S.comboH} h)` : '', S.combine === 'exit' || S.combine === 'both' ? 'exit on an opposite secondary signal' : ''].filter(Boolean);
    return `${p} · secondary ${sec.join(' + ')} · ${parts.join(' · ')}`;
  };
  /** Strategy <option>s grouped like the Indicators tab. */
  function groupedOptions(): string {
    const groups = [...new Set(REPORT_ALL.map((x) => x.group ?? 'Other'))];
    return groups.filter((g) => REPORT_ALL.some((x) => (x.group ?? 'Other') === g && !x.secondaryOnly && !x.state)).map((g) => `<optgroup label="${esc(g)}">${REPORT_ALL.filter((x) => (x.group ?? 'Other') === g && !x.secondaryOnly && !x.state).map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join('')}</optgroup>`).join('');
  }
  const stratOf = (id: string): Pick<ReportStrategy, 'name'> | undefined => (id === COMBO_ID ? { name: `Combined: ${comboName()}` } : REPORT_ALL.find((s) => s.id === id));
  /** Trades the report shows: the combination's when combining, else every strategy's. */
  /** The run's trades under the Report's stop rule (cached per run and rule). */
  let stopView: { R: Run; key: string; n: number; out: BtTrade[] } | undefined;
  const runTrades = (R: Run): BtTrade[] => {
    const key = stopKey(stopRuleOf(S));
    if (!key || !(R.stopKeys ?? []).includes(key)) return R.trades;
    if (stopView?.R !== R || stopView.key !== key || stopView.n !== R.trades.length) stopView = { R, key, n: R.trades.length, out: R.trades.map((t) => applyStop(t, key)) };
    return stopView.out;
  };
  const comboTrades = (R: Run) => (S.combine === 'portfolio' ? [] : combineTrades([...runTrades(R), ...R.signals], { primary: R.strategies[0], secondaries: R.strategies.slice(1), mode: S.combine, agree: S.agree, windowMs: S.comboH * H, states: R.states }));
  const viewTrades = (R: Run) => (S.combine === 'portfolio' || R.strategies.length < 2 ? runTrades(R) : comboTrades(R));
  const tfOpts = TIMEFRAMES.filter(([v]) => v >= M && v <= 4 * H);
  pane.innerHTML = `
<div class="rgroup"><div class="rrow">
  <button class="rbig rp-runbtn" id="rpRun" title="Download the data (cached) and backtest every strategy on every market"><span>▶</span>Run</button>
  <button class="rbig" id="rpOpt" title="Backtest and rank every strategy combination"><span>🏆</span>Optimize</button>
  <button class="rbig" id="rpTop5" title="Top 5 tools and assets: test every tool on every chosen market and rank the best five, each with its best asset"><span>🥇</span>Top 5 tools</button>
  <button class="rbig" id="rpStop" title="Stop the run (keeps what is done)"><span>■</span>Stop</button>
  <button class="rbig" id="rpOpen" title="Show the report"><span>📊</span>Report</button>
  <button class="rbig" id="rpCsv" title="Export the report as shown (Excel, Word, PowerPoint, HTML, PDF, CSV)"><span>⬇</span>Export ▾</button>
</div><div class="rcap">Backtest</div></div>
<div class="rgroup"><div class="rcol">
  <label class="rp-in">Feeds <button type="button" class="rp-pick" id="rpFeeds"></button></label>
  <label class="rp-in">Markets <select id="rpMarkets"><option value="all">All markets</option><option value="top10">Top 10</option><option value="top25">Top 25</option><option value="top50">Top 50</option><option value="chart">The chart's market</option><option value="list">My list…</option><option value="group">By category…</option></select></label>
  <select id="rpGroup" title="The feed's market category" hidden></select>
  <input id="rpList" placeholder="Symbols, comma separated" style="width:200px" hidden>
</div><div class="rcap">Data</div></div>
<div class="rgroup"><div class="rcol">
  <div style="display:flex;gap:6px;align-items:center"><label class="rp-in" title="The strategy that makes the trades">Primary <select id="rpPrimary" style="max-width:170px">${groupedOptions()}</select></label><label class="rp-in" title="Secondary strategies: confirm or exit the primary, or trade as a portfolio">Secondary <button type="button" class="rp-pick" id="rpStrats"></button></label><button type="button" class="rp-pick" id="rpInputs" title="Edit strategy inputs (shared with their chart windows)">⚙ Inputs</button></div>
  <div style="display:flex;gap:6px;align-items:center"><select id="rpCombine" title="How the secondaries act on the primary">${COMBINE_MODES.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select><select id="rpAgree" title="Entry confluence: how many secondaries must agree">${AGREE_RULES.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select><label class="rp-in" title="Confluence window: the secondaries' entries must be within this many hours of the primary's entry">± <input type="number" id="rpComboH" min="0" step="0.5" style="width:44px"> h</label></div>
  <label class="rp-in">Timeframe <select id="rpTf"><option value="0">Each strategy's own</option>${tfOpts.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></label>
</div><div class="rcap">Strategy</div></div>
<div class="rgroup"><div class="rcol">
  <label class="rp-in" title="With: the strategies' own trades. Opposite: the other side, same stop distance and reward : risk. Mirror: the other side with the stop at the old target and the target at the old stop. Press Run after changing it. Auto-trade always trades With.">Direction <select id="rpDir">${TRADE_DIRECTIONS.map((d) => `<option value="${d}">${DIRECTION_LABEL[d]}</option>`).join('')}</select></label>
  <label class="rp-in" title="Manage the stop after entry, candle by candle">Stop <select id="rpStopMode"><option value="own">Strategy's own</option><option value="be">Breakeven</option><option value="trail">Trailing</option><option value="both">Breakeven + trailing</option></select></label>
  <div style="display:flex;gap:6px;align-items:center" id="rpBeRow"><label class="rp-in" title="Move the stop to the entry once the trade is this many R in profit">BE at + <input type="number" id="rpBeAt" min="0.1" max="20" step="0.1" style="width:48px">R</label><label class="rp-in" title="Where the breakeven stop goes: 0 = the entry; 0.1 = lock in +0.1R (covers costs)">lock <input type="number" id="rpBeLock" min="-0.9" max="5" step="0.05" style="width:48px">R</label></div>
  <div style="display:flex;gap:6px;align-items:center" id="rpTrRow"><label class="rp-in" title="Start trailing once the trade is this many R in profit (0 = from the entry)">Trail from + <input type="number" id="rpTrAt" min="0" max="20" step="0.1" style="width:48px">R</label><label class="rp-in" title="Keep the stop this many R behind the best price since the entry">by <input type="number" id="rpTrDist" min="0.1" max="20" step="0.1" style="width:48px">R</label></div>
</div><div class="rcap">Exits</div></div>
<div class="rgroup"><div class="rcol">
  <div class="rp-seg" id="rpPeriod">${(['1M', '3M', '6M', '1Y'] as const).map((p) => `<button type="button" data-p="${p}" title="The last ${MONTHS[p] === 12 ? 'year' : `${MONTHS[p]} month${MONTHS[p] > 1 ? 's' : ''}`}">${p}</button>`).join('')}</div>
  <div style="display:flex;gap:4px;align-items:center"><input type="date" id="rpFrom" aria-label="From"><span class="rp-in">→</span><input type="date" id="rpTo" aria-label="To"></div>
</div><div class="rcap">Period</div></div>
<div class="rgroup"><div class="rcol">
  <div style="display:flex;gap:8px;align-items:center"><label class="rp-in">Balance $<input type="number" id="rpBal" min="1" step="100"></label><label class="rp-in"><span id="rpRiskL">Risk</span> <input type="number" id="rpRisk" min="0" step="any" style="width:60px"></label><select id="rpSizing" title="How each trade is sized"><option value="fixed">Risk $ a trade</option><option value="percent">Risk % of balance</option><option value="notional">USD amount × leverage</option><option value="margin">% of balance × leverage</option><option value="contracts">Futures contracts</option></select></div>
  <div style="display:flex;gap:8px;align-items:center"><label class="rp-in" title="Commission + spread per trade, in dollars">Costs $/trade <input type="number" id="rpCost" min="0" step="any" style="width:60px"></label><label class="rp-in" title="Most trades open at once (0 = no limit)">Max open <input type="number" id="rpMax" min="0" step="1" style="width:52px"></label></div>
  <div style="display:flex;gap:8px;align-items:center" id="rpLevRow"><label class="rp-in" title="Leverage: order value = margin × leverage">Lev <input type="number" id="rpLev" min="1" step="1" style="width:48px">×</label><label class="rp-in" title="Exchange fee per side, % of the order value">Fee <input type="number" id="rpFee" min="0" step="0.005" style="width:56px">%</label><label class="rp-in" title="Maintenance margin, % of the order value: sets the liquidation price">MM <input type="number" id="rpMm" min="0" step="0.1" style="width:48px">%</label></div>
  <div style="display:flex;gap:8px;align-items:center" id="rpFutRow"><label class="rp-in" title="Dollars per 1.0 price move per contract (ES 50, NQ 20, MES 5, CL 1000, GC 100)">$ / point <input type="number" id="rpPv" min="0" step="any" style="width:60px"></label><label class="rp-in" title="Commission per contract, round trip">Comm $ <input type="number" id="rpComm" min="0" step="any" style="width:52px"></label></div>
</div><div class="rcap">Account</div></div>`;
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

  const syncPane = () => {
    $('rpFeeds').textContent = S.feeds.map(feedLabel).join(', ') || 'Pick feeds';
    $<HTMLSelectElement>('rpPrimary').value = S.strategies[0] ?? 'poi-cisd';
    $('rpStrats').textContent = S.strategies.slice(1).map((id) => stratOf(id)?.name ?? id).join(', ') || 'None';
    $<HTMLSelectElement>('rpAgree').value = S.agree;
    $<HTMLSelectElement>('rpAgree').disabled = S.combine !== 'filter' && S.combine !== 'both';
    $<HTMLSelectElement>('rpMarkets').value = S.markets;
    $<HTMLInputElement>('rpList').hidden = S.markets !== 'list';
    $<HTMLSelectElement>('rpGroup').hidden = S.markets !== 'group';
    if (S.markets === 'group') void fillGroups();
    $<HTMLInputElement>('rpList').value = S.list;
    $<HTMLSelectElement>('rpTf').value = String(S.tf);
    $<HTMLSelectElement>('rpCombine').value = S.combine;
    $<HTMLInputElement>('rpComboH').value = String(S.comboH);
    $<HTMLInputElement>('rpComboH').disabled = S.combine !== 'filter' && S.combine !== 'both';
    for (const b of Array.from($('rpPeriod').querySelectorAll<HTMLButtonElement>('button'))) b.classList.toggle('rp-on', b.dataset.p === S.period);
    const [a, b] = reportPeriod(S);
    $<HTMLInputElement>('rpFrom').value = dayStr(a);
    $<HTMLInputElement>('rpTo').value = dayStr(b - 1);
    $<HTMLInputElement>('rpFrom').max = $<HTMLInputElement>('rpTo').max = dayStr(Date.now());
    $<HTMLSelectElement>('rpDir').value = S.direction;
    $<HTMLSelectElement>('rpStopMode').value = S.stopMode;
    $<HTMLInputElement>('rpBeAt').value = String(S.beAt);
    $<HTMLInputElement>('rpBeLock').value = String(S.beLock);
    $<HTMLInputElement>('rpTrAt').value = String(S.trAt);
    $<HTMLInputElement>('rpTrDist').value = String(S.trDist);
    $('rpBeRow').hidden = S.stopMode !== 'be' && S.stopMode !== 'both';
    $('rpTrRow').hidden = S.stopMode !== 'trail' && S.stopMode !== 'both';
    $<HTMLInputElement>('rpBal').value = String(S.balance);
    $<HTMLInputElement>('rpRisk').value = String(S.risk);
    $<HTMLSelectElement>('rpSizing').value = S.sizing;
    $('rpRiskL').textContent = { fixed: 'Risk $', percent: 'Risk %', notional: 'Margin $', margin: 'Margin %', contracts: 'Contracts' }[S.sizing];
    $('rpLevRow').hidden = S.sizing !== 'notional' && S.sizing !== 'margin';
    $('rpFutRow').hidden = S.sizing !== 'contracts';
    $<HTMLInputElement>('rpLev').value = String(S.lev);
    $<HTMLInputElement>('rpFee').value = String(S.feePct);
    $<HTMLInputElement>('rpMm').value = String(S.mmPct);
    $<HTMLInputElement>('rpPv').value = String(S.pointValue);
    $<HTMLInputElement>('rpComm').value = String(S.commission);
    $<HTMLInputElement>('rpCost').value = String(S.cost);
    $<HTMLInputElement>('rpMax').value = String(S.maxOpen);
    const busy = !!run?.running;
    $('rpRun').classList.toggle('rp-busy', busy);
    $('rpRun').innerHTML = busy ? `<span>⟳</span>${run!.done}/${run!.total}` : '<span>▶</span>Run';
    $('rpTop5').classList.toggle('rp-busy', top5.running);
    $('rpTop5').innerHTML = top5.running ? `<span>⟳</span>${top5.progress()}` : '<span>🥇</span>Top 5 tools';
    const ob = !!optRun?.running || optBusy === 'searching';
    $('rpOpt').classList.toggle('rp-busy', ob);
    $('rpOpt').innerHTML = ob ? `<span>⟳</span>${optRun?.running ? `${optRun.done}/${optRun.total}` : optStep || 'Ranking'}` : '<span>🏆</span>Optimize';
  };

  // Checklist popovers (feeds, strategies).
  let pop: HTMLElement | undefined;
  const closePop = () => {
    pop?.remove();
    pop = undefined;
  };
  const openPop = (anchor: HTMLElement, items: Array<[string, string, string?]>, chosen: string[], onPick: (v: string[]) => void, foot = '') => {
    closePop();
    const p = document.createElement('div');
    p.className = 'rp-pop';
    const row = ([v, l, sub]: [string, string, string?]) => `<label><input type="checkbox" value="${esc(v)}" ${chosen.includes(v) ? 'checked' : ''}><span>${esc(l)}${sub ? `<small>${esc(sub)}</small>` : ''}</span></label>`;
    // The chosen ones first, so they are not lost in a long list.
    p.innerHTML = [...items.filter(([v]) => chosen.includes(v)), ...items.filter(([v]) => !chosen.includes(v))].map(row).join('') + foot;
    if (items.length > 20) {
      const q = document.createElement('input');
      q.type = 'search';
      q.className = 'rp-find';
      q.placeholder = `Search ${items.length} tools`;
      q.setAttribute('aria-label', q.placeholder);
      q.addEventListener('input', () => {
        const want = q.value.toLowerCase().split(/\s+/).filter(Boolean);
        for (const l of Array.from(p.querySelectorAll('label'))) l.hidden = !want.every((w) => l.textContent!.toLowerCase().includes(w));
      });
      p.prepend(q);
    }
    document.body.append(p);
    const r = anchor.getBoundingClientRect();
    p.style.left = `${Math.max(8, Math.min(r.left, innerWidth - p.offsetWidth - 8))}px`;
    p.style.top = `${r.bottom + 4}px`;
    p.addEventListener('change', (e) => (e.target as HTMLElement).matches('.rp-find') || onPick(Array.from(p.querySelectorAll<HTMLInputElement>('input:checked')).map((i) => i.value)));
    pop = p;
  };
  document.addEventListener('mousedown', (e) => {
    if (pop && !pop.contains(e.target as Node) && !(e.target as HTMLElement).closest('.rp-pick, #rpCsv')) closePop();
  });
  $('rpFeeds').addEventListener('click', (e) =>
    pop
      ? closePop()
      : openPop(e.currentTarget as HTMLElement, feedOptions(), S.feeds, (v) => {
          S.feeds = v;
          changed(true);
        }),
  );
  $('rpStrats').addEventListener('click', (e) =>
    pop
      ? closePop()
      : openPop(
          e.currentTarget as HTMLElement,
          REPORT_ALL.filter((s) => s.id !== S.strategies[0]).map((s): [string, string, string] => [s.id, s.name, `${s.group ?? ''} · ${s.about()}`]),
          S.strategies.slice(1),
          (v) => {
            S.strategies = [S.strategies[0] ?? 'poi-cisd', ...v.filter((x) => x !== S.strategies[0])];
            changed(true);
          },
          `<details><summary>On the Indicators &amp; Strategies tab, but not testable here</summary>${LEFT_OUT.map(([n, w]) => `<small><b>${esc(n)}</b>: ${esc(w)}.</small>`).join('')}</details>`,
        ),
  );
  // ⚙ Inputs: every chosen strategy's inputs, in the same saved settings as its chart window (one source of truth).
  const fieldHtml = (gi: string, f: InputField, v: unknown, changedF: boolean): string => {
    const tag = `data-inp="${gi}" data-k="${esc(f.k)}"`;
    const ctl =
      f.type === 'bool'
        ? `<input type="checkbox" ${tag} ${v ? 'checked' : ''}>`
        : f.type === 'select'
          ? `<select ${tag}>${f.opts.map(([ov, ol]) => `<option value="${esc(String(ov))}" ${String(ov) === String(v) ? 'selected' : ''}>${esc(ol)}</option>`).join('')}</select>`
          : `<input type="number" ${tag} value="${esc(String(v ?? ''))}" ${f.min !== undefined ? `min="${f.min}"` : ''} ${f.max !== undefined ? `max="${f.max}"` : ''} step="${f.step ?? 'any'}" style="width:78px">`;
    return `<div class="rp-inrow"${f.hint ? ` title="${esc(f.hint)}"` : ''}><span>${esc(f.label)}${changedF ? ' <b class="rp-warn" title="Changed from the default">•</b>' : ''}</span>${ctl}</div>`;
  };
  /** Groups shown in the popup by 'strategyIndex.groupIndex': a window store, or an Indicator-settings section id. */
  let inpGroups = new Map<string, StoreGroup | string>();
  const inputsHtml = (): string => {
    inpGroups = new Map();
    return (
      `<div class="rp-inhead"><b>Strategy inputs</b><small>Saved in each strategy's own settings: the chart, scanners, alerts and the Report all use the same values. A change marks the report out of date — press ▶ Run.</small></div>` +
      S.strategies
        .map((id, si) => {
          const st = REPORT_ALL.find((x) => x.id === id);
          const spec = inputsOf(id) ?? TOOL_INPUTS.find((x) => x.id === id);
          const body = !spec?.groups.length
            ? (spec?.note ? '' : '<small>Its settings are the ones in its own window on the Indicators &amp; Strategies tab.</small>')
            : spec.groups
                .map((g, gi) => {
                  const key = `${si}.${gi}`;
                  if (isSection(g)) {
                    const sec = settingsSection(g.section);
                    if (!sec) return '';
                    inpGroups.set(key, g.section);
                    const rows = sec.fields
                      .map(([k, label, min, max, step]) => {
                        const fv = sec.factory(k);
                        if (typeof fv !== 'number' && typeof fv !== 'boolean') return '';
                        const f: InputField = typeof fv === 'boolean' ? { k, label, type: 'bool' } : { k, label, type: 'num', min, max, step };
                        return fieldHtml(key, f, sec.value(k), sec.value(k) !== fv);
                      })
                      .join('');
                    return `<div class="rp-ingrp"><div class="rp-ingt">${esc(sec.tool)} · advanced<button type="button" class="rp-x" data-inreset="${key}">Reset</button></div>${rows}</div>`;
                  }
                  inpGroups.set(key, g);
                  return `<div class="rp-ingrp"><div class="rp-ingt">${esc(g.title)}<button type="button" class="rp-x" data-inreset="${key}">Reset</button></div>${g.fields.map((f) => fieldHtml(key, f, inputValue(g, f.k), inputChanged(g, f.k))).join('')}</div>`;
                })
                .join('');
          return `<details class="rp-instrat" ${si === 0 ? 'open' : ''}><summary><b>${esc(st?.name ?? id)}</b> <small>${si === 0 ? 'primary' : 'secondary'}</small></summary>${spec?.note ? `<small>${esc(spec.note)}</small>` : ''}${body}</details>`;
        })
        .join('')
    );
  };
  const openInputs = (anchor: HTMLElement) => {
    closePop();
    const p = document.createElement('div');
    p.className = 'rp-pop rp-inpop';
    const paint = () => {
      const was = Array.from(p.querySelectorAll<HTMLDetailsElement>('details')).map((d) => d.open);
      const top = p.scrollTop;
      p.innerHTML = inputsHtml();
      if (was.length) Array.from(p.querySelectorAll<HTMLDetailsElement>('details')).forEach((d, i) => (d.open = was[i] ?? d.open));
      p.scrollTop = top;
    };
    paint();
    document.body.append(p);
    const r = anchor.getBoundingClientRect();
    p.style.left = `${Math.max(8, Math.min(r.left, innerWidth - p.offsetWidth - 8))}px`;
    p.style.top = `${r.bottom + 4}px`;
    p.addEventListener('change', (e) => {
      const el = e.target as HTMLInputElement;
      const g = inpGroups.get(el.dataset.inp ?? '');
      const k = el.dataset.k;
      if (!g || !k) return;
      const isBool = el.type === 'checkbox';
      if (typeof g === 'string') {
        const n = Number(el.value);
        if (!isBool && (el.value === '' || !Number.isFinite(n))) return;
        setSettingsValue(g, k, isBool ? el.checked : n);
      } else {
        const f = g.fields.find((x) => x.k === k);
        if (!f) return;
        let v: unknown = el.checked;
        if (f.type === 'num') {
          const n = Number(el.value);
          if (el.value === '' || !Number.isFinite(n)) return;
          v = Math.min(f.max ?? Infinity, Math.max(f.min ?? -Infinity, n));
        } else if (f.type === 'select') {
          const o = f.opts.find(([ov]) => String(ov) === el.value);
          if (!o) return;
          v = o[0];
        }
        setInputValue(g, k, v);
      }
      changed(true);
      paint();
    });
    p.addEventListener('click', (e) => {
      const key = (e.target as HTMLElement).closest<HTMLElement>('[data-inreset]')?.dataset.inreset;
      if (!key) return;
      e.preventDefault();
      const g = inpGroups.get(key);
      if (typeof g === 'string') resetSettingsSection(g);
      else if (g) resetInputGroup(g);
      changed(true);
      paint();
    });
    pop = p;
  };
  $('rpInputs').addEventListener('click', (e) => (pop?.classList.contains('rp-inpop') ? closePop() : openInputs(e.currentTarget as HTMLElement)));
  $('rpPeriod').addEventListener('click', (e) => {
    const p = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-p]')?.dataset.p as Period | undefined;
    if (!p) return;
    S.period = p;
    changed(false);
  });
  // On the document: the ribbon can move these groups into its "More" menu, outside the pane.
  document.addEventListener('change', (e) => {
    const id = (e.target as HTMLElement).id;
    if (!id.startsWith('rp')) return;
    const v = (e.target as HTMLInputElement).value;
    const n = Number(v);
    if (id === 'rpMarkets') S.markets = v as Markets;
    else if (id === 'rpList') S.list = v;
    else if (id === 'rpGroup') S.group = v;
    else if (id === 'rpTf') S.tf = n;
    else if (id === 'rpCombine') S.combine = (COMBINE_MODES.find(([m]) => m === v)?.[0] ?? 'portfolio') as CombineMode;
    else if (id === 'rpAgree') S.agree = (AGREE_RULES.find(([m]) => m === v)?.[0] ?? 'any') as AgreeRule;
    else if (id === 'rpPrimary') S.strategies = [v, ...S.strategies.slice(1).filter((x) => x !== v)];
    else if (id === 'rpComboH' && n >= 0) S.comboH = n;
    else if (id === 'rpFrom' || id === 'rpTo') {
      const [a, b] = reportPeriod(S);
      S.from = id === 'rpFrom' ? v : dayStr(a);
      S.to = id === 'rpTo' ? v : dayStr(b - 1);
      S.period = 'custom';
    } else if (id === 'rpBal' && n > 0) S.balance = n;
    else if (id === 'rpRisk' && n > 0) S.risk = n;
    else if (id === 'rpSizing') S.sizing = (['fixed', 'percent', 'notional', 'margin', 'contracts'] as Sizing[]).includes(v as Sizing) ? (v as Sizing) : 'fixed';
    else if (id === 'rpLev' && n >= 1) S.lev = n;
    else if (id === 'rpFee' && n >= 0) S.feePct = n;
    else if (id === 'rpMm' && n >= 0) S.mmPct = n;
    else if (id === 'rpPv' && n > 0) S.pointValue = n;
    else if (id === 'rpComm' && n >= 0) S.commission = n;
    else if (id === 'rpCost' && n >= 0) S.cost = n;
    else if (id === 'rpMax' && n >= 0) S.maxOpen = Math.floor(n);
    else if (id === 'rpStopMode') S.stopMode = (['own', 'be', 'trail', 'both'] as const).find((m) => m === v) ?? 'own';
    else if (id === 'rpDir') S.direction = isTradeDirection(v) ? v : 'with';
    else if (id === 'rpBeAt' && n > 0) S.beAt = n;
    else if (id === 'rpBeLock' && n > -1 && n < S.beAt) S.beLock = n;
    else if (id === 'rpTrAt' && n >= 0) S.trAt = n;
    else if (id === 'rpTrDist' && n > 0) S.trDist = n;
    else return;
    // A stop rule this run did not replay needs a new Run (the grid and the run's own rule are ready at once).
    const stopNew = id.startsWith('rpStop') || id.startsWith('rpBe') || id.startsWith('rpTr') ? !!run && !(run.stopKeys ?? []).concat('').includes(stopKey(stopRuleOf(S))) : false;
    changed(stopNew || ['rpMarkets', 'rpList', 'rpGroup', 'rpTf', 'rpPrimary', 'rpDir'].includes(id));
  });
  /** Data / strategy changes mark the report stale (Run); account and period changes inside the data redraw now. */
  const changed = (needsRun: boolean) => {
    save();
    if (run) {
      const [a, b] = reportPeriod(S);
      if (needsRun || a < run.from - DAY || b > run.to + DAY) stale = true;
    }
    syncPane();
    render(true);
  };

  /** The categories of the chosen feeds' markets (from their symbol lists). */
  let groupsKey = '';
  const fillGroups = async () => {
    const key = S.feeds.join(',');
    const sel = $<HTMLSelectElement>('rpGroup');
    if (key !== groupsKey) {
      groupsKey = key;
      const counts = new Map<string, number>();
      for (const kind of S.feeds) {
        try {
          for (const x of (await fetchSymbols(kind)).symbols) if (x.market) counts.set(x.market, (counts.get(x.market) ?? 0) + 1);
        } catch {
          /* list unavailable */
        }
      }
      sel.innerHTML = counts.size ? [...counts].map(([g, n]) => `<option value="${esc(g)}">${esc(g)} (${n})</option>`).join('') : '<option value="">No categories for these feeds</option>';
    }
    if (!S.group || ![...sel.options].some((o) => o.value === S.group)) S.group = sel.options[0]?.value ?? '';
    sel.value = S.group;
  };

  // ── Run ──
  const marketsFor = async (kind: string): Promise<SymbolInfo[]> => {
    if (S.markets === 'chart') {
      const cur = app.feed?.feedKind ?? $<HTMLSelectElement>('feed')?.value;
      return app.feed && cur === kind ? [{ symbol: app.feed.symbol, base: app.feed.symbol, quote: '' }] : [];
    }
    const all = (await fetchSymbols(kind)).symbols;
    if (S.markets === 'list') {
      const want = S.list
        .split(/[\s,;]+/)
        .filter(Boolean)
        .map((x) => x.toLowerCase());
      return all.filter((s) => want.includes(s.symbol.toLowerCase()) || want.includes(s.base.toLowerCase()));
    }
    if (S.markets === 'group') return all.filter((s) => (s.market ?? '') === S.group);
    const n = S.markets === 'top10' ? 10 : S.markets === 'top25' ? 25 : S.markets === 'top50' ? 50 : Infinity;
    return all.slice(0, n);
  };
  /** Optimizer timeframe: the chosen one, or 15m when the Report is on Auto (one download per market). */
  const optTf = () => S.tf || 15 * M;
  /** mode 'opt': every strategy that works on the timeframe, into optRun, then the optimizer search. */
  const start = async (mode: 'report' | 'opt' = 'report') => {
    // optBusy covers the optimizer's search too (its downloads are done, so optRun.running is already false).
    if (run?.running || optRun?.running || optBusy || top5.running) return;
    const isOpt = mode === 'opt';
    const strategies = isOpt ? REPORT_STRATEGIES.filter((s) => !s.tfProblem(optTf())) : S.strategies.map((id) => REPORT_ALL.find((x) => x.id === id)).filter((s): s is ReportStrategy => !!s);
    const [from, to] = reportPeriod(S);
    const R: Run = { from, to, trades: [], cov: [], done: 0, total: 0, running: true, label: '', strategies: strategies.map((s) => s.id), notes: [], states: {}, open: [], signals: [] };
    if (isOpt) {
      optRun = R;
      opt = undefined;
      optBusy = 'loading';
    } else {
      run = R;
      stale = false;
      filter = {};
    }
    ac = new AbortController();
    const signal = ac.signal;
    R.label = `${isOpt ? `Optimizer · ${strategies.length} strategies` : strategies.map((s) => s.name).join(' + ') || 'No strategy'} · ${S.feeds.map(feedLabel).join(' + ') || 'no feed'} · ${dayStr(from)} → ${dayStr(to - 1)}`;
    if (!strategies.length || !S.feeds.length) R.notes.push('Pick at least one feed and one strategy on the Report tab.');
    const byTf = new Map<number, ReportStrategy[]>();
    for (const s of strategies) {
      const { tf, why } = tfFor(s, isOpt ? optTf() : S.tf);
      if (why) {
        R.notes.push(`${s.name} left out: ${why}.`);
        continue;
      }
      byTf.set(tf, [...(byTf.get(tf) ?? []), s]);
    }
    if (isOpt) tab = 'opt';
    open(true);
    type Task = { kind: string; info: SymbolInfo; tf: number; strats: ReportStrategy[] };
    const tasks: Task[] = [];
    for (const kind of S.feeds) {
      try {
        const ms = await marketsFor(kind);
        if (!ms.length) R.notes.push(`${feedLabel(kind)}: no markets match the Markets choice.`);
        for (const info of ms) for (const [tf, strats] of byTf) tasks.push({ kind, info, tf, strats });
      } catch (e) {
        R.notes.push(`${feedLabel(kind)}: its market list did not load (${String((e as Error).message ?? e).slice(0, 80)}).`);
      }
    }
    R.total = tasks.length;
    syncPane();
    render(false);
    let next = 0;
    let lastDraw = 0;
    // Breakeven / trailing rules replayed on every market's candles: the Optimizer's grid + the Report's own rule.
    const stopRules = [...STOP_GRID, stopRuleOf(S)];
    // The Optimizer's picks can be sent to auto-trade, which trades the strategies' own side: it never searches flipped trades.
    const direction: TradeDirection = isOpt ? 'with' : S.direction;
    if (direction !== 'with') R.notes.push(`Direction ${DIRECTION_LABEL[direction]}: every trade is the other side of the strategy's. Auto-trade still trades the strategies' own side.`);
    R.stopKeys = [...new Set(stopRules.map(stopKey).filter(Boolean))];
    const worker = async () => {
      while (!signal.aborted && next < tasks.length) {
        const k = tasks[next++];
        const venue = feedLabel(k.kind);
        // Warm-up before the period: structure engines need history (10 days or 400 bars, whichever is longer).
        const warm = Math.max(10 * DAY, 400 * k.tf, ...k.strats.map((s) => (s.warmDays ?? 0) * DAY));
        const cov: Cov = { venue, kind: k.kind, symbol: k.info.symbol, tf: k.tf, bars: 0, trades: 0, loadFrom: from - warm };
        try {
          const rb = await loadRange(k.kind, k.info.symbol, k.tf, from - warm, to, signal);
          cov.bars = rb.bars.length;
          cov.first = rb.first;
          cov.last = rb.last;
          if (rb.bars.length >= 60)
            for (const st of k.strats) {
              // Strategies limited to some markets (Spike Sniper: synthetics only) skip the others.
              if (st.tfProblem(k.tf, k.info.symbol)) continue;
              if (st.state) {
                (R.states[st.id] ??= {})[`${venue}|${k.info.symbol}`] = st.state(rb.bars, k.tf);
                continue;
              }
              let all: BtTrade[];
              try {
                // What the chart tool also uses: real higher-timeframe history, the calendar, the symbol's tick size.
                const ctx = await strategyCtx(st, k.kind, k.info.symbol, k.tf, from - warm, to, signal, k.info.pip);
                all = st.run(rb.bars, k.info.symbol, venue, k.tf, ctx);
                if (direction !== 'with' && !st.secondaryOnly) all = flipReportTrades(all, rb.bars, direction);
              } catch (e) {
                // One engine failing must not lose the market's other strategies.
                const msg = `${st.name} failed on ${k.info.symbol}: ${String((e as Error).message ?? e).slice(0, 60)}`;
                if (!R.notes.includes(msg) && R.notes.length < 12) R.notes.push(msg);
                continue;
              }
              for (const t of all) t.strategy = st.id;
              if (!st.secondaryOnly) addStopAlts(all, rb.bars, stopRules);
              if (st.secondaryOnly) {
                R.signals.push(...all);
                continue;
              }
              R.open.push(...all.filter((t) => t.open));
              const ts = all.filter((t) => !t.open && t.tFill >= from && t.tFill < to);
              R.trades.push(...ts);
              cov.trades += ts.length;
            }
          else cov.err = rb.bars.length ? 'too little history' : 'no candles';
        } catch (e) {
          if (signal.aborted) return;
          cov.err = String((e as Error).message ?? e).slice(0, 90);
        }
        R.cov.push(cov);
        R.done++;
        await new Promise((r) => setTimeout(r, 0));
        if (performance.now() - lastDraw > 1000) {
          lastDraw = performance.now();
          syncPane();
          render(false);
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    R.running = false;
    if (signal.aborted) R.notes.push(`Stopped after ${R.done} of ${R.total} downloads; the report covers those.`);
    if (isOpt && signal.aborted) optBusy = '';
    else if (isOpt) {
      optBusy = 'searching';
      // The search's own stop handle from this moment (a Stop pressed before it starts must still cancel it).
      optStep = '';
      const sac = new AbortController();
      ac = sac;
      syncPane();
      render(false);
      await new Promise((r) => setTimeout(r, 30));
      const all = REPORT_STRATEGIES.filter((s) => R.strategies.includes(s.id));
      optIn = {
        trades: R.trades,
        signals: R.signals,
        states: R.states,
        primaries: all.filter((s) => !s.secondaryOnly && !s.state).map((s) => s.id),
        secondaries: all.map((s) => s.id),
        from: R.from,
        to: R.to,
        windowMs: S.comboH * H,
        minTrades: optMin,
        stops: optStops ? R.stopKeys : [],
      };
      optCache.clear();
      optFocus = '';
      let last = 0;
      try {
        opt = await optimizeAsync(optIn, {
          signal: sac.signal,
          onStep: (d, t) => {
            optStep = `${d}/${t}`;
            if (performance.now() - last > 300) {
              last = performance.now();
              // A progress redraw must never end the search: show its error in the console only.
              try {
                syncPane();
                render(false);
              } catch (e) {
                console.error('Optimizer progress redraw failed', e);
              }
            }
          },
        });
      } catch (e) {
        opt = undefined;
        if (sac.signal.aborted || (e as Error)?.name === 'AbortError') R.notes.push('Optimizer stopped before the search finished: press Run the optimizer to start again.');
        else {
          console.error('Optimizer search failed', e);
          R.notes.push(`Optimizer search failed: ${String((e as Error)?.message ?? e).slice(0, 160)}. Press Run the optimizer to try again.`);
        }
      }
      optBusy = '';
    }
    syncPane();
    render(true);
  };
  $('rpRun').addEventListener('click', () => void start());
  $('rpOpt').addEventListener('click', () => {
    tab = 'opt';
    void start('opt');
  });
  $('rpTop5').addEventListener('click', () => {
    tab = 'top5';
    open(true);
    if (!run?.running && !optRun?.running && !optBusy) top5.start();
  });
  $('rpStop').addEventListener('click', () => {
    ac?.abort();
    top5.stop();
  });
  $('rpOpen').addEventListener('click', () => open(true));
  $('rpCsv').addEventListener('click', (e) => {
    if (pop) return closePop();
    const anchor = e.currentTarget as HTMLElement;
    closePop();
    const p2 = document.createElement('div');
    p2.className = 'rp-pop';
    p2.innerHTML = (
      [
        ['xlsx', '📗 Excel (.xlsx)', 'Summary, trades, markets, months, strategies, feeds, sessions, risk ladder, balance'],
        ['docx', '📘 Word (.docx)', 'The written report with its tables'],
        ['pptx', '📙 PowerPoint (.pptx)', 'Slides with editable charts and tables'],
        ['html', '🌐 HTML', 'One self-contained page to open in any browser'],
        ['pdf', '📕 PDF', 'The HTML report printed to PDF'],
        ['csv', '🧾 CSV', 'The trades only'],
      ] as Array<[string, string, string]>
    )
      .map(([v, l, sub]) => `<button type="button" class="rp-x" data-exp="${v}" style="text-align:left"><b>${l}</b><small>${sub}</small></button>`)
      .join('');
    document.body.append(p2);
    const r = anchor.getBoundingClientRect();
    p2.style.left = `${Math.max(8, Math.min(r.left, innerWidth - p2.offsetWidth - 8))}px`;
    p2.style.top = `${r.bottom + 4}px`;
    p2.addEventListener('click', (ev) => {
      const kind = (ev.target as HTMLElement).closest<HTMLElement>('[data-exp]')?.dataset.exp;
      if (!kind) return;
      closePop();
      void exportAs(kind);
    });
    pop = p2;
  });

  // ── Dashboard ──
  const view = document.createElement('div');
  view.id = 'rpView';
  view.hidden = true;
  document.body.append(view);
  const place = () => {
    const rb = document.getElementById('ribbon')?.getBoundingClientRect();
    view.style.top = `${Math.max(0, rb ? rb.bottom : 0)}px`;
  };
  addEventListener('resize', () => !view.hidden && place());
  const open = (anim: boolean) => {
    place();
    view.hidden = false;
    render(anim);
  };

  const opts = (): SimOpts => ({ balance: S.balance, sizing: S.sizing, risk: S.risk, costPerTrade: S.cost, maxOpen: S.maxOpen, leverage: S.lev, feePct: S.feePct, mmPct: S.mmPct, pointValue: S.pointValue, commission: S.commission });
  /** How the sizing reads in text. */
  const sizingText = () =>
    S.sizing === 'fixed'
      ? `${usd(S.risk)} risk a trade`
      : S.sizing === 'percent'
        ? `${pct(S.risk)} risk a trade`
        : S.sizing === 'notional'
          ? `${usd(S.risk)} margin × ${S.lev} = ${usd(S.risk * S.lev)} a trade, fee ${fmt(S.feePct, 3)} %`
          : S.sizing === 'margin'
            ? `${pct(S.risk)} of balance × ${S.lev} a trade, fee ${fmt(S.feePct, 3)} %`
            : `${fmt(S.risk, 0)} contracts × ${usd(S.pointValue)} a point, ${usd(S.commission)} commission`;
  const monthOf = (t: number) => new Date(t).toISOString().slice(0, 7);
  const match = (t: BtTrade, f: Filter) =>
    (!f.venue || t.venue === f.venue) &&
    (!f.strategy || t.strategy === f.strategy) &&
    (!f.symbol || `${t.venue}|${t.symbol}` === f.symbol) &&
    (!f.month || monthOf(t.tFill) === f.month) &&
    (!f.dir || (t.dir === 1 ? 'Long' : 'Short') === f.dir) &&
    (!f.wd || WD[(new Date(t.tFill).getUTCDay() + 6) % 7] === f.wd) &&
    (!f.hour || String(new Date(t.tFill).getUTCHours()).padStart(2, '0') === f.hour) &&
    (!f.kumo || kumoTag(t, kumoRecs()) === f.kumo);
  const period = (): [number, number] => {
    const [a, b] = reportPeriod(S);
    return run ? [Math.max(a, run.from), Math.min(b, run.to)] : [a, b];
  };
  const inPeriod = (ts: BtTrade[]) => {
    const [a, b] = period();
    return ts.filter((t) => t.tFill >= a && t.tFill < b);
  };
  const filterLabel = (k: keyof Filter, v: string) => (k === 'kumo' ? KUMO_TAG_NAMES[v as KumoTag] : k === 'strategy' ? (stratOf(v)?.name ?? v) : k === 'symbol' ? v.split('|')[1] : k === 'month' ? monthName(v) : k === 'hour' ? `${v}:00 UTC` : v);

  // ⚡ Auto-trade engine (paper by default): ticks in the background whether or not the Report view is open.
  const atUi = createAutoTrade({
    app,
    venueOf: (k) => feedLabel(k),
    report: () => ({ ...S, rule: apRule() }),
    rerender: () => render(false),
    visible: () => !view.hidden && tab === 'opt' && optSub === 'trade' && !(document.activeElement as HTMLElement | null)?.closest?.('.rp-body input'),
  });

  // 🥇 Top 5 tools and assets: its own run, next to the report's.
  const top5 = createTop5({
    period: () => reportPeriod(S),
    opts: () => opts(),
    feeds: () => S.feeds,
    feedLabel,
    markets: marketsFor,
    tfFor: (st) => tfFor(st, S.tf),
    tfName,
    direction: () => S.direction,
    redraw: () => {
      syncPane();
      if (tab === 'top5') render(false);
    },
    open: (p) => {
      if (run?.running || optRun?.running || optBusy || top5.running) return;
      Object.assign(S, { feeds: [p.kind], markets: 'list', list: p.symbol, strategies: [p.tool], tf: p.tf });
      save();
      tab = 'overview';
      syncPane();
      void start();
    },
  });

  const render = (anim: boolean) => {
    if (view.hidden) return;
    CHARTS.clear();
    const R = run;
    const tabs: Array<[Tab, string]> = [
      ['overview', 'Overview'],
      ['chart', '📈 Chart'],
      ['top5', '🥇 Top 5 tools and assets'],
      ['opt', '🏆 Optimizer'],
      ['advice', 'Suggestions'],
      ['ai', '✨ AI insights'],
      ['compare', 'Compare'],
      ['breakdown', 'Breakdown'],
      ['risk', 'Risk & Monte Carlo'],
      ['robust', 'Robustness'],
      ['trades', 'Trades'],
      ['data', 'Data coverage'],
      ['saved', `Saved runs${savedRuns().length ? ` (${savedRuns().length})` : ''}`],
    ];
    const head = `<div class="rp-head"><h2>Backtest report</h2><div class="rp-sum">${R ? esc(R.label) : 'Pick feeds, strategies, a period and the account on the Report tab, then press ▶ Run.'}${R?.running ? ` · loading ${R.done} of ${R.total}…` : ''}${stale ? ' · <span class="rp-warn">Settings changed: press ▶ Run to update</span>' : ''}</div>
      ${R && !R.running && R.trades.length ? '<button type="button" class="rp-x" data-act="snap" title="Save this report (with the current drill-down) to compare later">💾 Save</button>' : ''}<button type="button" class="rp-x" data-act="close" title="Close the report (Esc)">✕ Close</button></div>
      <div class="rp-prog"><i style="width:${R && R.total ? (R.done / R.total) * 100 : 0}%"></i></div>
      <div class="rp-tabs">${tabs.map(([k, l]) => `<button type="button" data-tab="${k}" class="${tab === k ? 'rp-on' : ''}">${l}</button>`).join('')}</div>`;
    const chips = (Object.entries(filter) as Array<[keyof Filter, string | undefined]>).filter((x): x is [keyof Filter, string] => !!x[1]);
    const chipRow = chips.length
      ? `<div class="rp-chips">Showing only: ${chips.map(([k, v]) => `<button type="button" class="rp-chip" data-unf="${k}" title="Remove this filter">${esc(filterLabel(k, v))} ✕</button>`).join('')}<button type="button" class="rp-chip" data-unf="*">Clear all</button></div>`
      : '';
    let body: string;
    if (tab === 'top5') body = top5.view();
    else if (tab === 'opt') body = optView();
    else if (!R) body = tab === 'saved' ? savedView(undefined) : '<div class="rp-empty">No run yet.</div>';
    else {
      const base = inPeriod(viewTrades(R));
      const ts = base.filter((t) => match(t, filter));
      const [a, b] = period();
      const sim = simulate(ts, opts(), a);
      const k = kpis(sim, a, b);
      body =
        tab === 'overview'
          ? overview(k, sim.curve, a, b, sim.taken)
          : tab === 'chart'
            ? chartView(R, sim.taken)
          : tab === 'ai'
            ? aiView(R, k, sim.taken, base, a, b)
            : tab === 'robust'
              ? robustView(ts, a, b)
              : tab === 'saved'
                ? savedView(k)
                : tab === 'advice'
            ? suggestions(k, sim.taken)
            : tab === 'compare'
            ? compare(R, inPeriod(runTrades(R).concat(comboTrades(R))), a, b)
            : tab === 'breakdown'
              ? breakdown(k)
              : tab === 'risk'
                ? risk(k, sim.taken.map((t) => t.rNet), a, b, mcOpts(sim))
                : tab === 'trades'
                  ? trades(sim.taken)
                  : coverage(R);
      const combo = S.combine !== 'portfolio' ? (R.strategies.length < 2 ? '<div class="rp-verdict rp-warn">Pick at least one secondary strategy on the Report tab and press Run.</div>' : `<div class="rp-verdict">Showing the combination <b>${esc(comboName())}</b>: ${base.length} trades from ${R.trades.length} strategy trades. Compare shows it next to each strategy alone.</div>`) : '';
      body = combo + body;
      if (R.notes.length) body = `<div class="rp-verdict rp-warn">${R.notes.map(esc).join('<br>')}</div>${body}`;
    }
    const scroll = view.querySelector('.rp-body')?.scrollTop ?? 0;
    const animate = anim && !reduced();
    view.innerHTML = `${head}${chipRow}<div class="rp-body${animate ? ' rp-anim' : ''}">${body}</div>`;
    const bd = view.querySelector('.rp-body');
    if (bd && !anim) bd.scrollTop = scroll;
    if (animate) countUp();
    if (tab === 'chart') drawChart();
  };

  /** Tile numbers count up to their value. */
  const countUp = () => {
    const els = Array.from(view.querySelectorAll<HTMLElement>('[data-to]'));
    const t0 = performance.now();
    const step = (now: number) => {
      const p = Math.min(1, (now - t0) / 700);
      const e = 1 - (1 - p) ** 3;
      for (const el of els) {
        const v = Number(el.dataset.to) * e;
        const s = el.dataset.s === '1';
        const kind = el.dataset.k;
        el.textContent = kind === 'usd' ? usd(v, s) : kind === 'pct' ? pct(v, s) : kind === 'r' ? fR(v) : fmt(v, Number(el.dataset.d ?? 2));
      }
      if (p < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  };
  const num = (v: number, k: 'usd' | 'pct' | 'r' | 'n', sign = false, d = 2) => {
    const txt = k === 'usd' ? usd(v, sign) : k === 'pct' ? pct(v, sign) : k === 'r' ? fR(v) : fmt(v, d);
    return Number.isFinite(v) ? `<b class="${sign ? tone(v) : ''}" data-to="${v}" data-k="${k}" data-s="${sign ? 1 : 0}" data-d="${d}">${txt}</b>` : `<b>${txt}</b>`;
  };
  const tile = (label: string, value: string, sub = '', hint = '', go?: Tab) =>
    go
      ? `<button type="button" class="rp-tile rp-go" data-tab="${go}" title="${esc(hint)} · click for details"><span>${label}</span>${value}${sub ? `<small>${sub}</small>` : ''}</button>`
      : `<div class="rp-tile" title="${esc(hint)}"><span>${label}</span>${value}${sub ? `<small>${sub}</small>` : ''}</div>`;

  const verdict = (k: Kpis): string => {
    if (!k.trades) return 'No closed trades in this selection.';
    const sig = k.pValue < 0.05 ? `statistically significant (p = ${fmt(k.pValue, 3)})` : `not statistically different from zero yet (p = ${fmt(k.pValue, 2)})`;
    const ruin = k.ruinAt ? ` <span class="rp-warn">The account ran out of money on ${when(k.ruinAt)} UTC and could not take later trades.</span>` : '';
    return `<b>${k.trades} trades, ${fmt(k.winRate, 1)} % won</b> (likely range ${fmt(k.winCi[0], 0)}–${fmt(k.winCi[1], 0)} %; break-even at this payoff needs ${fmt(k.breakEvenWin, 0)} %). Each trade made <b class="${tone(k.expectancyR)}">${fR(k.expectancyR)}</b> (${usd(k.expectancyUsd, true)}) after costs, ${sig}. The account went from ${usd(k.start)} to <b class="${tone(k.net)}">${usd(k.end)}</b> (${pct(k.returnPct, true)}), its deepest drop ${pct(-k.maxDdPct)} (${usd(-k.maxDdUsd)}).${ruin}`;
  };

  const overview = (k: Kpis, curve: Array<[number, number]>, a: number, b: number, taken: SimTrade[]): string => {
    const ins = reportInsights(k, k.trades ? advise(taken, opts(), k) : undefined);
    const eq: Array<[number, number]> = [...curve, [b, k.end]];
    const tiles = [
      tile('Net profit', num(k.net, 'usd', true), `end balance ${usd(k.end)}`, 'Ending balance minus the start, after costs', 'breakdown'),
      tile('Return', num(k.returnPct, 'pct', true), k.days >= 90 ? `CAGR ${pct(k.cagrPct, true)}` : 'CAGR needs 3+ months', 'Total return; CAGR is the compounded yearly rate', 'breakdown'),
      tile('Win rate', num(k.winRate, 'pct'), `95 % range ${fmt(k.winCi[0], 0)}–${fmt(k.winCi[1], 0)} %`, 'Wilson 95 % interval: where the true win rate likely lies for this many trades', 'trades'),
      tile('Profit factor', num(k.profitFactor, 'n'), `${usd(k.grossProfit)} won · ${usd(k.grossLoss)} lost`, 'Gross profit ÷ gross loss; above 1 makes money', 'compare'),
      tile('Expectancy', num(k.expectancyR, 'r'), `${usd(k.expectancyUsd, true)} a trade`, 'Average result per trade after costs', 'advice'),
      tile('Payoff ratio', num(k.payoff, 'n'), `break-even win ${fmt(k.breakEvenWin, 0)} %`, 'Average win ÷ average loss (R)', 'risk'),
      tile('Max drawdown', num(-k.maxDdPct, 'pct'), `${usd(-k.maxDdUsd)} · ${fmt(k.maxDdDays, 0)} days long`, 'Largest fall from a balance high; the longest time below a high', 'risk'),
      tile('Sharpe', num(k.sharpe, 'n'), `Sortino ${fmt(k.sortino)}`, 'Annualised mean ÷ volatility of daily returns; Sortino counts only downside volatility', 'risk'),
      tile('Calmar', num(k.calmar, 'n'), `recovery factor ${fmt(k.recoveryFactor)}`, 'CAGR (or the return, under 3 months) ÷ max drawdown %; recovery = net profit ÷ max drawdown $', 'risk'),
      tile('SQN', num(k.sqn, 'n'), `t ${fmt(k.tStat)} · p ${fmt(k.pValue, 3)}`, "Van Tharp's system quality number; t-test of the mean R against zero", 'risk'),
      tile('Trades', num(k.trades, 'n', false, 0), `${fmt(k.tradesPerDay, 1)} a day · ${k.skipped} not taken`, 'Closed trades the account took; not taken = no free money or over the open-trade cap', 'trades'),
      tile('Exposure', num(k.exposurePct, 'pct'), `max ${k.maxOpen} open · holds ${fmt(k.avgHoldH, 1)} h`, 'Share of the period with at least one trade open', 'data'),
    ].join('');
    return `<div class="rp-verdict">${verdict(k)}</div>
    <div class="rp-tiles">${tiles}</div>
    ${ins.length ? `<div class="rp-card" style="margin-bottom:12px"><h3>Insights from the numbers · <button type="button" class="rp-link" data-tab="ai">ask the AI analyst for more ✨</button></h3><ul class="rp-ins">${ins.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>` : ''}
    <div class="rp-grid2">
      <div class="rp-card"><h3>Account balance and drawdown</h3>${lineChart([{ pts: eq, color: k.net >= 0 ? '#3fcf97' : '#f07a72', step: true }], a, b, { base: k.start, area: true, yFmt: (v) => `$${fmt(v, 0)}`, names: ['Balance'] })}
      ${lineChart([{ pts: [...k.underwater, [b, k.underwater.at(-1)?.[1] ?? 0]], color: '#f07a72', step: true, width: 1.5 }], a, b, { h: 110, base: 0, area: true, yFmt: (v) => `${fmt(v, 1)}%`, names: ['Drawdown'] })}
      <div class="rp-legend"><span><i style="background:#3fcf97"></i>balance after each exit</span><span><i style="background:#f07a72"></i>drop from the balance high</span></div></div>
      <div class="rp-card"><h3>Monthly account return · click a month</h3>${monthHeat(k)}
      <h3 style="margin-top:14px">Result of each trade (R after costs)</h3>${hist(k)}</div>
    </div>
    <div class="rp-grid2" style="margin-top:12px">
      <div class="rp-card"><h3>Strategies · click to drill down</h3>${barRows(groupRows(k.byStrategy, 'strategy', (x) => stratOf(x)?.name ?? x), filter.strategy)}</div>
      <div class="rp-card"><h3>Feeds · click to drill down</h3>${barRows(groupRows(k.byVenue, 'venue', (x) => x), filter.venue)}</div>
      <div class="rp-card"><h3>Best and worst markets</h3>${barRows(groupRows([...k.bySymbol.slice(0, 5), ...k.bySymbol.slice(5).slice(-5)], 'symbol', (x) => x.split('|')[1], (x) => `${x.key.split('|')[0]} · ${x.n} trades · ${fmt(x.winRate, 0)} % win`), filter.symbol)}</div>
      <div class="rp-card"><h3>Longs vs shorts</h3>${barRows(groupRows(k.byDir, 'dir', (x) => x), filter.dir)}</div>
    </div>`;
  };
  const monthHeat = (k: Kpis): string => {
    if (!k.monthly.length) return '<div class="rp-empty">No months</div>';
    const max = Math.max(...k.monthly.map(([, v]) => Math.abs(v)), 1e-9);
    const cell = ([m, v]: [string, number]) => {
      const a = Math.min(1, Math.abs(v) / max);
      const bg = v >= 0 ? `rgba(63,207,151,${(0.12 + a * 0.6).toFixed(2)})` : `rgba(240,122,114,${(0.12 + a * 0.6).toFixed(2)})`;
      return `<button type="button" class="rp-cell${filter.month === m ? ' rp-on' : ''}" data-f="month" data-v="${m}" style="background:${bg}" title="${monthName(m)}: ${pct(v, true)} account return; click to see only trades entered this month">${monthName(m)}<br><b>${pct(v, true)}</b></button>`;
    };
    return `<div class="rp-heat" style="grid-template-columns:repeat(${Math.min(6, k.monthly.length)},1fr)">${k.monthly.map(cell).join('')}</div>`;
  };
  const hist = (k: Kpis): string => {
    if (!k.rHist.length) return '<div class="rp-empty">No trades</div>';
    const W = 760;
    const Hh = 150;
    // Lay the 0.5R bins on a contiguous axis (zeros filled in, break-even always in view) so a few
    // trades read as a small distribution rather than one bar stretched across the whole chart.
    const counts = new Map(k.rHist);
    let loH = 0, hiH = 0;
    for (const [edge] of k.rHist) {
      loH = Math.min(loH, Math.round(edge * 2));
      hiH = Math.max(hiH, Math.round(edge * 2));
    }
    const bins: Array<[number, number]> = [];
    for (let h = loH; h <= hiH; h++) {
      const edge = h / 2;
      bins.push([edge, counts.get(edge) ?? 0]);
    }
    const n = bins.length;
    const max = Math.max(...bins.map(([, c]) => c), 1);
    // Bar width capped so a lone bin is a normal bar; the whole group is then centred.
    const bw = Math.min((W - 40) / n, 64);
    const x0 = 20 + ((W - 40) - bw * n) / 2;
    let g = '';
    bins.forEach(([edge, c], i) => {
      const h = (c / max) * (Hh - 36);
      const x = x0 + i * bw;
      if (c > 0)
        g += `<rect x="${(x + 2).toFixed(1)}" y="${(Hh - 20 - h).toFixed(1)}" width="${Math.max(2, bw - 4).toFixed(1)}" height="${h.toFixed(1)}" rx="2" fill="${edge < 0 ? '#f07a72' : '#3fcf97'}" class="rp-fade" style="animation-delay:${i * 30}ms"><title>${fmt(edge, 1)}R to ${fmt(edge + 0.5, 1)}R: ${c} trades</title></rect>`;
      if (n <= 26 || i % 2 === 0) g += `<text x="${(x + bw / 2).toFixed(1)}" y="${Hh - 6}" text-anchor="middle" class="rp-ax">${edge >= 10 ? '10+' : fmt(edge, 1)}</text>`;
      if (c > 0) g += `<text x="${(x + bw / 2).toFixed(1)}" y="${(Hh - 24 - h).toFixed(1)}" text-anchor="middle" class="rp-ax">${c}</text>`;
    });
    return `<svg viewBox="0 0 ${W} ${Hh}" class="rp-svg">${g}</svg>`;
  };

  /** Each strategy, feed and side as its own account with the same settings (the other drill-downs still apply). */
  const compare = (R: Run, base: BtTrade[], a: number, b: number): string => {
    const palette = ['#f2b705', '#4fc4ad', '#7aa7ff', '#f07a72', '#c792ea', '#9ccc65', '#ffab70', '#80deea'];
    const block = (title: string, groups: Array<[string, string, BtTrade[]]>, f: keyof Filter) => {
      const rows = groups
        .map(([key, label, ts], i) => {
          const s = simulate(
            ts.filter((t) => match(t, { ...filter, [f]: undefined })),
            opts(),
            a,
          );
          return { key, label, k: kpis(s, a, b), curve: [...s.curve, [b, s.end] as [number, number]], color: palette[i % palette.length] };
        })
        .filter((r) => r.k.trades > 0);
      if (!rows.length) return '';
      const chart = lineChart(
        rows.map((r) => ({ pts: r.curve, color: r.color, step: true })),
        a,
        b,
        { base: S.balance, yFmt: (v) => `$${fmt(v, 0)}`, names: rows.map((r) => r.label) },
      );
      const cols: Array<[string, (k: Kpis) => number, (v: number) => string, boolean]> = [
        ['Net', (k) => k.net, (v) => usd(v, true), true],
        ['Return', (k) => k.returnPct, (v) => pct(v, true), true],
        ['Trades', (k) => k.trades, (v) => fmt(v, 0), false],
        ['Win %', (k) => k.winRate, (v) => fmt(v, 1), true],
        ['PF', (k) => k.profitFactor, (v) => fmt(v), true],
        ['Exp. R', (k) => k.expectancyR, (v) => fR(v), true],
        ['Max DD', (k) => -k.maxDdPct, (v) => pct(v), true],
        ['Sharpe', (k) => k.sharpe, (v) => fmt(v), true],
        ['SQN', (k) => k.sqn, (v) => fmt(v), true],
        ['p-value', (k) => -k.pValue, (v) => fmt(-v, 3), true],
      ];
      const best = cols.map(([, sel]) => Math.max(...rows.map((r) => sel(r.k))));
      const table = `<div class="rp-tw"><table class="rp-t"><tr><th>${title}</th>${cols.map(([c]) => `<th>${c}</th>`).join('')}</tr>${rows
        .map(
          (r) =>
            `<tr data-f="${f}" data-v="${esc(r.key)}" title="Show only ${esc(r.label)}"><td><i style="display:inline-block;width:10px;height:10px;border-radius:3px;background:${r.color};margin-right:6px"></i>${esc(r.label)}${r.k.ruinAt ? ' <span class="rp-warn">· ran out</span>' : ''}</td>${cols
              .map(([, sel, fm, hi], ci) => {
                const v = sel(r.k);
                return `<td class="${hi && rows.length > 1 && v === best[ci] ? 'rp-pos' : ''}">${fm(v)}</td>`;
              })
              .join('')}</tr>`,
        )
        .join('')}</table></div>`;
      return `<div class="rp-card" style="margin-bottom:12px"><h3>${title} compared · each as its own account, same balance, risk and costs · best in green · click a row to drill down</h3>${chart}<div class="rp-legend">${rows.map((r) => `<span><i style="background:${r.color}"></i>${esc(r.label)}</span>`).join('')}</div>${table}</div>`;
    };
    // Feeds and sides compare what the report shows (the combination when combining).
    const sideBase = inPeriod(viewTrades(R));
    const venues = [...new Set(sideBase.map((t) => t.venue))];
    const html =
      block(
        'Strategies',
        [...R.strategies, ...(S.combine !== 'portfolio' && R.strategies.length > 1 ? [COMBO_ID] : [])].map((id): [string, string, BtTrade[]] => [id, stratOf(id)?.name ?? id, base.filter((t) => t.strategy === id)]),
        'strategy',
      ) +
      block(
        'Feeds',
        venues.map((v): [string, string, BtTrade[]] => [v, v, sideBase.filter((t) => t.venue === v)]),
        'venue',
      ) +
      block(
        'Sides',
        [
          ['Long', 'Longs', sideBase.filter((t) => t.dir === 1)],
          ['Short', 'Shorts', sideBase.filter((t) => t.dir === -1)],
        ],
        'dir',
      );
    return html || '<div class="rp-empty">No trades to compare. Pick two or more strategies or feeds on the Report tab and press Run.</div>';
  };

  const breakdown = (k: Kpis): string => {
    const maxHeat = Math.max(...k.heat.map((c) => Math.abs(c.r)), 1e-9);
    let heat = '<div class="rp-heat" style="grid-template-columns:40px repeat(24,minmax(22px,1fr))"><span></span>';
    for (let h = 0; h < 24; h++) heat += `<span class="rp-ax" style="text-align:center;font-size:9px">${h}</span>`;
    for (let wd = 0; wd < 7; wd++) {
      heat += `<span class="rp-ax" style="align-self:center">${WD[wd]}</span>`;
      for (let h = 0; h < 24; h++) {
        const c = k.heat.find((x) => x.wd === wd && x.h === h);
        const a = c ? Math.min(1, Math.abs(c.r) / maxHeat) : 0;
        const bg = !c ? 'transparent' : c.r >= 0 ? `rgba(63,207,151,${(0.12 + a * 0.7).toFixed(2)})` : `rgba(240,122,114,${(0.12 + a * 0.7).toFixed(2)})`;
        heat += c ? `<button type="button" class="rp-cell" style="background:${bg};padding:5px 0" data-f="hour" data-v="${String(h).padStart(2, '0')}" title="${WD[wd]} ${h}:00 UTC: ${c.n} trades, ${fR(c.r)}">${c.n}</button>` : '<span></span>';
      }
    }
    heat += '</div>';
    return `<div class="rp-grid2">
      <div class="rp-card"><h3>Markets · top 40 by profit · click to drill down</h3>${barRows(
        groupRows(k.bySymbol.slice(0, 40), 'symbol', (x) => x.split('|')[1], (x) => `${x.key.split('|')[0]} · ${x.n} trades · ${fmt(x.winRate, 0)} % win`),
        filter.symbol,
      )}
      ${k.bySymbol.length > 40 ? `<div class="rp-legend">${k.bySymbol.length - 40} more markets. The worst: ${k.bySymbol.slice(-3).map((x) => `${esc(x.key.split('|')[1])} ${usd(x.pnl, true)}`).join(', ')}</div>` : ''}</div>
      <div class="rp-card"><h3>Months (by entry)</h3>${barRows(groupRows(k.byMonth, 'month', monthName), filter.month)}
      <h3 style="margin-top:14px">Strategies</h3>${barRows(groupRows(k.byStrategy, 'strategy', (x) => stratOf(x)?.name ?? x), filter.strategy)}
      <h3 style="margin-top:14px">Feeds</h3>${barRows(groupRows(k.byVenue, 'venue', (x) => x), filter.venue)}
      <h3 style="margin-top:14px">Sides</h3>${barRows(groupRows(k.byDir, 'dir', (x) => x), filter.dir)}</div>
      <div class="rp-card"><h3>Weekday of entry (UTC)</h3>${barRows(groupRows(k.byWeekday, 'wd', (x) => x), filter.wd)}</div>
      <div class="rp-card"><h3>Hour of entry (UTC)</h3>${barRows(groupRows(k.byHour, 'hour', (x) => `${x}:00`), filter.hour)}</div>
      <div class="rp-card" style="grid-column:1/-1"><h3>Weekday × hour (UTC) · trades per cell, colour = net R · click a cell to keep that hour</h3><div style="overflow-x:auto">${heat}</div></div>
    </div>`;
  };

  const risk = (k: Kpis, rNet: number[], a: number, b: number, mo: SimOpts): string => {
    const mc = monteCarlo(rNet, mo, 1000, 7);
    const xs = mc.bands.map((_, i) => a + ((b - a) * i) / Math.max(1, mc.bands.length - 1));
    const kv = (pairs: Array<[string, string, string?]>) => `<div class="rp-kv">${pairs.map(([l, v, h]) => `<div title="${esc(h ?? '')}"><span>${l}</span><b>${v}</b></div>`).join('')}</div>`;
    return `<div class="rp-grid2">
      <div class="rp-card"><h3>Monte Carlo · ${mc.runs} reshuffled runs of these ${rNet.length} trades</h3>
      ${mc.runs ? lineChart([], a, b, { bands: mc.bands, bandX: xs, base: S.balance, yFmt: (v) => `$${fmt(v, 0)}` }) : '<div class="rp-empty">No trades</div>'}
      <div class="rp-legend"><span><i style="background:var(--accent);opacity:.45"></i>5th–95th percentile of balances</span><span><i style="background:var(--accent)"></i>median path</span><span>trades drawn at random with replacement, same sizing</span></div>
      ${kv([
        ['Runs ending in profit', pct(mc.profitPct), 'Share of runs that finish above the starting balance'],
        ['Runs that ran out of money', `<span class="${mc.ruinPct > 0 ? 'rp-neg' : ''}">${pct(mc.ruinPct)}</span>`, 'Share of runs where the balance could no longer fund one trade'],
        ['End balance · 5th percentile', usd(mc.end[0])],
        ['End balance · median', usd(mc.end[2])],
        ['End balance · 95th percentile', usd(mc.end[4])],
        ['Max drawdown · median run', pct(-mc.ddPct[0])],
        ['Max drawdown · 95th percentile', pct(-mc.ddPct[1]), '1 run in 20 had a deeper drop than this'],
      ])}</div>
      <div class="rp-card"><h3>Drawdown and streaks</h3>${kv([
        ['Max drawdown', `${pct(-k.maxDdPct)} · ${usd(-k.maxDdUsd)}`],
        ['Longest time below a high', `${fmt(k.maxDdDays, 1)} days`],
        ['Time under water', pct(k.underwaterPct), 'Share of the period spent below the previous balance high'],
        ['Ulcer index', fmt(k.ulcer), 'Root-mean-square drawdown %: lower is smoother'],
        ['Martin ratio', fmt(k.martin), 'Return % ÷ Ulcer index'],
        ['Recovery factor', fmt(k.recoveryFactor), 'Net profit ÷ max drawdown $'],
        ['Longest losing streak', `${k.maxLossStreak} (chance alone ≈ ${fmt(k.expectedLossStreak, 0)})`, 'Expected by chance ≈ ln N ÷ −ln(1 − win rate)'],
        ['Longest winning streak', String(k.maxWinStreak)],
        ['Largest win · loss', `${usd(k.largestWin, true)} · ${usd(k.largestLoss, true)}`],
        ['Volatility of daily returns (yearly)', pct(k.volPct)],
      ])}
      <h3 style="margin-top:14px">Edge and position sizing</h3>${kv([
        ['t-statistic (mean R vs 0)', fmt(k.tStat)],
        ['p-value', `<span class="${k.pValue < 0.05 ? 'rp-pos' : 'rp-warn'}">${fmt(k.pValue, 4)}</span>`, 'Chance of an average this far from zero if the strategy had no edge; below 0.05 is significant'],
        ['SQN', fmt(k.sqn), 'below 1.6 poor · 1.6–2 average · 2–3 good · 3–5 excellent'],
        ['Kelly fraction', pct(k.kellyPct), 'Share of the balance a full-Kelly bettor would risk per trade at this win rate and payoff; most traders use a quarter of it or less'],
        ['Your sizing', sizingText()],
        ['Equivalent risk per trade', mo.sizing === 'fixed' ? `${usd(mo.risk)} = ${pct((mo.risk / S.balance) * 100)} of the start` : pct(mo.risk), 'What a stop-out costs on average with your sizing'],
        ...(k.stopBeyondLiq ? ([['Stops beyond liquidation', `<span class="rp-neg">${k.stopBeyondLiq} trades · ${k.liquidations} liquidated</span>`, 'At this leverage the liquidation price sat before the stop: a loss took the whole margin']] as Array<[string, string, string]>) : []),
        ['Average win · loss', `${fR(k.avgWinR)} · ${fR(k.avgLossR)}`],
        ['Skew · excess kurtosis', `${fmt(k.skew)} · ${fmt(k.kurtosis)}`, 'Shape of the R distribution: positive skew = a few large winners carry the result'],
        ['Costs paid', usd(k.costs)],
        ['Trades not taken', `${k.skippedMoney} no free money · ${k.skippedCap} over the cap`],
      ])}</div></div>`;
  };

  // ── AI: NVIDIA chat analyst + TM Kumo AI forecasts (window.trademaxAi, desktop app; key set in the Kumo AI panel) ──
  type AiApi = {
    status(): Promise<{ hasKey: boolean; model: string }>;
    forecast(req: { system: string; user: string }): Promise<{ text?: string; model?: string; error?: string }>;
    kumo(payload: Record<string, unknown>): Promise<{ result?: unknown; error?: string }>;
  };
  const aiApi = (): AiApi | undefined => (window as unknown as { trademaxAi?: AiApi }).trademaxAi;
  let aiStatus: { hasKey: boolean; model: string } | undefined;
  let aiText = '';
  let aiMeta = '';
  let aiBusy = '';
  let aiErr = '';
  let kumoBusy = '';
  let kumoN = 10;
  const RK = 'trademax.report.kumo.v1';
  const loadRecs = (key: string): KumoRecord[] => {
    try {
      const r = JSON.parse(localStorage.getItem(key) ?? '[]') as KumoRecord[];
      return Array.isArray(r) ? r : [];
    } catch {
      return [];
    }
  };
  let reportRecs = loadRecs(RK);
  const saveRecs = () => {
    try {
      localStorage.setItem(RK, JSON.stringify(reportRecs.slice(-500)));
    } catch {
      /* storage unavailable */
    }
  };
  /** Forecasts from the Kumo AI panel and from this report. */
  const kumoRecs = (): KumoRecord[] => [...loadRecs('trademax.kumo.v1'), ...reportRecs];
  const MODELS = (drawStudy as unknown as { classes: Record<string, { model: DrawModel }> }).classes;
  const refreshAiStatus = () =>
    void aiApi()
      ?.status()
      .then((st) => {
        aiStatus = st;
        if (tab === 'ai') render(false);
      })
      .catch(() => undefined);

  const analyse = async (k: Kpis, taken: SimTrade[], base: BtTrade[]) => {
    const api = aiApi();
    if (!api || aiBusy || !run) return;
    aiBusy = 'The AI analyst is reading the report…';
    aiErr = '';
    render(false);
    try {
      const [a, b] = period();
      const ad = advise(taken, opts(), k);
      const groups = (['agree', 'disagree', 'range'] as KumoTag[])
        .map((tag) => {
          const ts = simulate(base.filter((t) => match(t, { ...filter, kumo: tag })), opts(), a).taken;
          return { tag, n: ts.length, winRate: ts.length ? (ts.filter((t) => t.pnl > 0).length / ts.length) * 100 : 0, r: ts.reduce((s2, t) => s2 + t.rNet, 0) };
        })
        .filter((x) => x.n > 0);
      const prompt = analystPrompt({
        label: run.label,
        period: [a, b],
        account: { balance: S.balance, sizing: sizingText(), risk: S.risk, costPerTrade: S.cost, maxOpen: S.maxOpen },
        filter: Object.fromEntries(Object.entries(filter).map(([fk, v]) => [fk, v ? filterLabel(fk as keyof Filter, v) : undefined])),
        k,
        mc: monteCarlo(taken.map((t) => t.rNet), mcOpts(simulate(taken, opts(), a)), 1000, 7),
        advice: ad,
        kumo: groups.length ? groups : undefined,
        strategyNames: { ...Object.fromEntries(REPORT_ALL.map((x) => [x.id, x.name])), [COMBO_ID]: `Combined: ${comboName()}` },
      });
      const res = await api.forecast(prompt);
      if (res.error || !res.text) throw new Error(res.error ?? 'No answer.');
      aiText = res.text;
      aiMeta = `${res.model ?? 'NVIDIA chat model'} · ${new Date().toLocaleString()}${Object.values(filter).some(Boolean) ? ' · on the drill-down shown' : ''}`;
    } catch (e) {
      aiErr = String((e as Error).message ?? e).slice(0, 300);
    } finally {
      aiBusy = '';
      render(false);
    }
  };

  /** Asks TM Kumo AI for a forecast on the report's best (or most traded) markets, one request each. */
  const askKumo = async (k: Kpis) => {
    const api = aiApi();
    const R = run;
    if (!api || kumoBusy || !R) return;
    const picks = k.bySymbol.slice(0, kumoN);
    const now = Date.now();
    try {
      for (let i = 0; i < picks.length; i++) {
        const [venue, symbol] = picks[i].key.split('|');
        const cov = R.cov.find((c) => c.venue === venue && c.symbol === symbol);
        if (!cov) continue;
        kumoBusy = `Asking Kumo AI about ${symbol} (${i + 1} of ${picks.length})…`;
        render(false);
        try {
          const rb = await loadRange(cov.kind, symbol, cov.tf, now - 1200 * cov.tf, now, new AbortController().signal);
          const bars: ExpBar[] = rb.bars.map((x) => ({ t: x.t, o: x.o, h: x.h, l: x.l, c: x.c, v: x.v }));
          const cat = categoryOf(cov.kind, symbol);
          const req = buildKumoRelational(bars, { model: cat ? MODELS[cat]?.model : undefined });
          if (!req) throw new Error(`needs 300+ candles (have ${bars.length})`);
          let res = await api.kumo(req.payload);
          if (res.error && /wait/i.test(res.error)) {
            await new Promise((r) => setTimeout(r, 4500));
            res = await api.kumo(req.payload);
          }
          if (res.error || res.result === undefined) throw new Error(res.error ?? 'no answer');
          const fc = kumoRelationalForecast(parseKumoRelational(res.result, req), req);
          const last = bars[bars.length - 1];
          reportRecs.push({ id: `r${Date.now().toString(36)}${i}`, symbol, kind: cov.kind, tfMs: cov.tf, at: last.t, price: last.c, dir: fc.dir, target: fc.target, invalidation: fc.invalidation, horizonBars: fc.horizonBars, confidence: fc.confidence, model: 'nvidia/kumo-relational' });
          saveRecs();
        } catch (e) {
          R.notes.push(`Kumo AI · ${symbol}: ${String((e as Error).message ?? e).slice(0, 100)}`);
        }
        await new Promise((r) => setTimeout(r, 1200));
      }
    } finally {
      kumoBusy = '';
      render(true);
    }
  };

  /** Scores this report's past Kumo forecasts against the candles that followed (cached data, no AI call). */
  let scoring = false;
  const scoreRecs = async () => {
    if (scoring) return;
    scoring = true;
    let changedAny = false;
    try {
      for (const r of reportRecs.filter((x) => !x.outcome && Date.now() > x.at + x.tfMs * 2)) {
        try {
          const rb = await loadRange(r.kind, r.symbol, r.tfMs, r.at - r.tfMs, Date.now(), new AbortController().signal);
          const sc = scoreKumo(r, rb.bars.map((x) => ({ t: x.t, o: x.o, h: x.h, l: x.l, c: x.c, v: x.v })));
          if (sc) {
            Object.assign(r, sc);
            changedAny = true;
          }
        } catch {
          /* try again next time */
        }
      }
    } finally {
      scoring = false;
      if (changedAny) {
        saveRecs();
        if (tab === 'ai') render(false);
      }
    }
  };

  let aiCtx: { k: Kpis; taken: SimTrade[]; base: BtTrade[] } | undefined;
  const aiView = (R: Run, k: Kpis, taken: SimTrade[], base: BtTrade[], a: number, b: number): string => {
    aiCtx = { k, taken, base };
    if (!aiStatus) refreshAiStatus();
    void scoreRecs();
    const api = aiApi();
    const keyOk = !!aiStatus?.hasKey;
    const need = !api ? 'AI needs the TradeMax desktop app.' : !keyOk ? 'Add your NVIDIA API key in Indicators → Institutional → 🔮 TM Kumo AI forecast, then come back.' : '';
    const recs = kumoRecs();
    // Did trades that Kumo agreed with do better?
    const groups = (['agree', 'disagree', 'range', 'none'] as KumoTag[]).map((tag) => {
      const s2 = simulate(base.filter((t) => match(t, { ...filter, kumo: tag })), opts(), a);
      return { tag, k: kpis(s2, a, b) };
    });
    const agreeRows = groups
      .filter((g2) => g2.k.trades > 0)
      .map((g2) => ({ label: KUMO_TAG_NAMES[g2.tag], sub: `${g2.k.trades} trades · ${fmt(g2.k.winRate, 0)} % win · PF ${fmt(g2.k.profitFactor)}`, v: g2.k.net, text: usd(g2.k.net, true), extra: `${fR(g2.k.expectancyR)} a trade`, f: 'kumo' as const, key: g2.tag }));
    const st = kumoStats(recs.filter((r) => r.at >= a - 30 * DAY));
    const mine = [...reportRecs].reverse().slice(0, 40);
    const stratView = (venueSym: string) => {
      const ts = runTrades(R).filter((t) => `${t.venue}|${t.symbol}` === venueSym);
      const lastT = ts[ts.length - 1];
      return { n: ts.length, r: ts.reduce((s2, t) => s2 + t.r, 0), side: lastT ? (lastT.dir === 1 ? 'up' : 'down') : undefined };
    };
    const kumoTable = mine.length
      ? `<div class="rp-tw"><table class="rp-t"><tr><th>Asked (UTC)</th><th class="l">Market</th><th>Timeframe</th><th>Price</th><th class="l">Kumo says</th><th>Target</th><th>Invalidation</th><th>Confidence</th><th class="l">Strategy's last trade</th><th class="l">Agreement</th><th class="l">Outcome</th></tr>${mine
          .map((r) => {
            const venue = R.cov.find((c) => c.symbol === r.symbol && c.kind === r.kind)?.venue ?? r.kind;
            const sv = stratView(`${venue}|${r.symbol}`);
            const agree = r.dir === 'range' || !sv.side ? '–' : r.dir === sv.side ? '<span class="rp-pos">✓ same way</span>' : '<span class="rp-neg">✗ opposite</span>';
            const out = r.outcome ? (r.outcome === 'target' ? '<span class="rp-pos">target hit</span>' : r.outcome === 'invalidated' ? '<span class="rp-neg">invalidated</span>' : `expired${r.rightSide ? ' (right side)' : ''}`) : 'open';
            return `<tr data-f="symbol" data-v="${esc(`${venue}|${r.symbol}`)}"><td>${when(r.at)}</td><td class="l"><b>${esc(r.symbol)}</b> <span class="rp-ax">${esc(venue)}</span></td><td>${tfName(r.tfMs)}</td><td>${fmt(r.price, r.price >= 100 ? 2 : 5)}</td><td class="l ${r.dir === 'up' ? 'rp-pos' : r.dir === 'down' ? 'rp-neg' : ''}">${r.dir === 'up' ? '↑ up' : r.dir === 'down' ? '↓ down' : '↔ range'}</td><td>${fmt(r.target, r.target >= 100 ? 2 : 5)}</td><td>${fmt(r.invalidation, r.invalidation >= 100 ? 2 : 5)}</td><td>${fmt(r.confidence * 100, 0)} %</td><td class="l">${sv.side ? `${sv.side === 'up' ? 'long' : 'short'} · ${fR(sv.r)} in ${sv.n}` : '–'}</td><td class="l">${agree}</td><td class="l">${out}</td></tr>`;
          })
          .join('')}</table></div>`
      : '<div class="rp-empty">No Kumo forecasts from the report yet.</div>';
    return `<div class="rp-grid2">
      <div class="rp-card" style="grid-column:1/-1"><h3>✨ AI analyst · NVIDIA chat model reads this report (the current drill-down) and writes insights, recommendations and a risk plan</h3>
        ${need ? `<div class="rp-warn">${esc(need)}</div>` : ''}
        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin:4px 0 8px"><button type="button" class="rp-btn" data-act="analyse" ${need || aiBusy || !k.trades ? 'disabled' : ''}>✨ Analyse this report</button>
        <span class="rp-ax" style="font-size:11px">${esc(aiBusy || (aiStatus?.model ? `Model: ${aiStatus.model}` : ''))}</span></div>
        ${aiErr ? `<div class="rp-neg">${esc(aiErr)}</div>` : ''}
        ${aiText ? `<div class="rp-ai">${mdLite(aiText)}</div><div class="rp-legend">${esc(aiMeta)} · the AI only sees this report's numbers; it can be wrong. Not financial advice.</div>` : '<div class="rp-empty">Press Analyse: one request with your NVIDIA key. The AI gets the KPIs, breakdowns, sessions, risk ladder, Monte Carlo and Kumo agreement shown in this report, nothing else.</div>'}
      </div>
      <div class="rp-card"><h3>🔮 TM Kumo AI · forecasts for this report's markets now</h3>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px"><label class="rp-ax" style="font-size:12px">Markets <select data-act="kumoN">${[5, 10, 20]
          .map((n) => `<option value="${n}" ${kumoN === n ? 'selected' : ''}>best ${n}</option>`)
          .join('')}</select></label><button type="button" class="rp-btn" data-act="kumo" ${need || kumoBusy || !k.bySymbol.length ? 'disabled' : ''}>🔮 Ask Kumo about ${Math.min(kumoN, k.bySymbol.length)} markets</button><span class="rp-ax" style="font-size:11px">${esc(kumoBusy || `${Math.min(kumoN, k.bySymbol.length)} NVIDIA requests`)}</span></div>
        <div class="rp-legend" style="margin:0 0 8px">Kumo reads the Liquidity Map, Liquidity scan and Top-down MTF readings of each market's last ~1,200 candles (the report's timeframe) and says where price goes next. Agreement compares it with the strategy's last trade there. Forecasts are scored against what price did, here and in the Kumo panel's track record.</div>
        ${kumoTable}</div>
      <div class="rp-card"><h3>Did following Kumo help? · report trades with a Kumo forecast made before the entry · click to drill down</h3>
        ${barRows(agreeRows, filter.kumo)}
        <div class="rp-kv" style="margin-top:10px"><div title="Up / down forecasts decided by target or invalidation"><span>Kumo forecasts decided</span><b>${st.decided}</b></div><div><span>Kumo hit rate</span><b>${st.hitRate !== undefined ? pct(st.hitRate * 100) : '–'}</b></div><div title="What the distance to target vs invalidation alone predicts"><span>Chance from distance alone</span><b>${st.baseline !== undefined ? pct(st.baseline * 100) : '–'}</b></div><div title="(hits − expected) ÷ standard error; 2+ on 30+ forecasts suggests real skill"><span>Edge over chance (z)</span><b>${st.z !== undefined ? fmt(st.z) : '–'}</b></div></div>
        <div class="rp-legend">${recs.length} Kumo forecasts known (Kumo panel + report). Trades only count as agreed / disagreed if a forecast on that market was made before the entry and was still inside its horizon.</div></div>
    </div>`;
  };

  // ── Chart: one market's candles with every setup (closed trades, open trades, waiting setups) ──
  let chartKey = '';
  let chartSpan = 300;
  /** A trade picked from the Trades tab (📈): the chart centres on its entry and outlines it; 0 = latest bars. */
  let chartFocus = 0;
  /** Show each setup's own drawing (zones, levels, pattern points — what the strategy draws on the chart). */
  let chartDraw = true;
  let chartBars: { key: string; bars: Array<{ t: number; o: number; h: number; l: number; c: number }> } | undefined;
  const chartView = (R: Run, taken: SimTrade[]): string => {
    const markets = [...new Map(R.cov.filter((c) => c.bars > 0).map((c) => [`${c.venue}|${c.symbol}`, c])).values()];
    if (!markets.length) return '<div class="rp-empty">No market loaded yet.</div>';
    if (filter.symbol && markets.some((c) => `${c.venue}|${c.symbol}` === filter.symbol)) chartKey = filter.symbol;
    if (!markets.some((c) => `${c.venue}|${c.symbol}` === chartKey)) chartKey = [...new Set(taken.map((t) => `${t.venue}|${t.symbol}`))][0] ?? `${markets[0].venue}|${markets[0].symbol}`;
    const cov = markets.find((c) => `${c.venue}|${c.symbol}` === chartKey)!;
    if (chartBars?.key !== chartKey) {
      const want = chartKey;
      void loadRange(cov.kind, cov.symbol, cov.tf, cov.loadFrom, R.to, new AbortController().signal)
        .then((rb) => {
          chartBars = { key: want, bars: rb.bars };
          if (tab === 'chart') render(false);
        })
        .catch(() => undefined);
    }
    const mine = taken.filter((t) => `${t.venue}|${t.symbol}` === chartKey);
    const live = R.open.filter((t) => `${t.venue}|${t.symbol}` === chartKey);
    const opts2 = markets.map((c) => `<option value="${esc(`${c.venue}|${c.symbol}`)}" ${`${c.venue}|${c.symbol}` === chartKey ? 'selected' : ''}>${esc(c.symbol)} · ${esc(c.venue)}</option>`).join('');
    const spans: Array<[number, string]> = [[150, '150 bars'], [300, '300'], [800, '800'], [100000, 'All']];
    const list = [...live, ...mine.slice(-12).reverse()]
      .map((t) => `<tr><td>${t.open ? (t.pending ? '<b class="rp-warn">waiting</b>' : '<b class="rp-warn">open now</b>') : when(t.tFill)}</td><td class="l">${esc(stratOf(t.strategy ?? '')?.name ?? '')}</td><td class="l ${t.dir === 1 ? 'rp-pos' : 'rp-neg'}">${t.dir === 1 ? 'Long' : 'Short'}</td><td>${fmt(t.entry, 5)}</td><td>${t.noStop ? '–' : fmt(t.sl, 5)}</td><td>${t.tp !== undefined ? fmt(t.tp, 5) : '–'}</td><td class="${tone(t.r)}">${fR('rNet' in t ? (t as SimTrade).rNet : t.r)}${t.open && !t.pending ? ' (unrealised)' : ''}</td></tr>`)
      .join('');
    return `<div class="rp-card"><div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px"><select id="rpChartMkt" aria-label="Market">${opts2}</select><span class="rp-seg" id="rpChartSpan">${spans.map(([v, l]) => `<button type="button" data-span="${v}" class="${chartSpan === v ? 'rp-on' : ''}">${l}</button>`).join('')}</span><button type="button" class="rp-x${chartDraw ? ' rp-on' : ''}" data-act="chart-draw" title="Show or hide each setup's own drawing (what the strategy draws on the live chart)">✏ Setup drawings ${chartDraw ? 'on' : 'off'}</button>${chartFocus ? `<button type="button" class="rp-x" data-act="chart-latest" title="Stop centring on the picked trade">Trade of ${esc(when(chartFocus))} · ✕ back to latest</button>` : ''}<span class="rp-legend" style="margin:0">${mine.length} closed · ${live.filter((t) => !t.pending).length} open · ${live.filter((t) => t.pending).length} waiting · ${tfName(cov.tf)} candles${chartBars?.key === chartKey ? '' : ' · loading…'}</span></div>
      <canvas id="rpChart" style="width:100%;height:440px;display:block;border-radius:8px;background:rgba(0,0,0,.25)"></canvas>
      <div class="rp-legend"><span><i style="background:#3fcf97"></i>target zone</span><span><i style="background:#f07a72"></i>stop zone</span><span>▲▼ entry · ● exit</span><span><i style="background:#7aa7ff"></i>setup drawing (the strategy's own)</span><span><i style="background:#f2b705"></i>open trade / waiting setup now (dashed)</span></div>
      <div class="rp-tw" style="margin-top:8px"><table class="rp-t"><tr><th>Entry (UTC)</th><th class="l">Strategy</th><th class="l">Side</th><th>Entry</th><th>Stop</th><th>Target</th><th>R</th></tr>${list || '<tr><td colspan="7">No trades on this market</td></tr>'}</table></div></div>`;
  };
  const drawChart = () => {
    const cv = view.querySelector<HTMLCanvasElement>('#rpChart');
    const R = run;
    if (!cv || !R || !chartBars || chartBars.key !== chartKey) return;
    const dpr = devicePixelRatio || 1;
    const W = cv.clientWidth;
    const Hh = cv.clientHeight;
    cv.width = W * dpr;
    cv.height = Hh * dpr;
    const g = cv.getContext('2d')!;
    g.scale(dpr, dpr);
    let bars = chartBars.bars.slice(-chartSpan);
    if (chartFocus) {
      // Centre the window on the picked trade's entry (a third of the span before it, the rest after).
      const all = chartBars.bars;
      let i = all.findIndex((b) => b.t >= chartFocus);
      if (i < 0) i = all.length - 1;
      const st = Math.max(0, Math.min(all.length - chartSpan, i - Math.floor(chartSpan / 3)));
      bars = all.slice(st, st + chartSpan);
    }
    if (bars.length < 2) return;
    const [a] = period();
    const sim = simulate(inPeriod(viewTrades(R)).filter((t) => match(t, filter)), opts(), a).taken.filter((t) => `${t.venue}|${t.symbol}` === chartKey);
    const live = R.open.filter((t) => `${t.venue}|${t.symbol}` === chartKey);
    const tf = bars[1].t - bars[0].t;
    const t0 = bars[0].t;
    const t1 = bars[bars.length - 1].t + tf * 10;
    let lo = Infinity;
    let hi = -Infinity;
    for (const b of bars) {
      lo = Math.min(lo, b.l);
      hi = Math.max(hi, b.h);
    }
    for (const t of [...sim, ...live]) if (t.tExit >= t0) for (const p of [t.entry, t.sl, t.tp ?? t.entry]) {
      lo = Math.min(lo, p);
      hi = Math.max(hi, p);
    }
    if (chartDraw && chartFocus) {
      const f = sim.find((t) => t.tFill === chartFocus);
      for (const d of f?.draw ?? []) for (const p of d.k === 'mark' ? [d.p] : d.k === 'zone' ? [d.p0, d.p1] : [d.p0, d.p1 ?? d.p0]) if (Number.isFinite(p)) {
        lo = Math.min(lo, p);
        hi = Math.max(hi, p);
      }
    }
    const pad = (hi - lo) * 0.05 || 1;
    lo -= pad;
    hi += pad;
    const L = 8;
    const RR = 74;
    const x = (t: number) => L + ((t - t0) / (t1 - t0)) * (W - L - RR);
    const y = (p: number) => 10 + ((hi - p) / (hi - lo)) * (Hh - 30);
    g.font = '10px ui-monospace,Consolas,monospace';
    for (let k = 0; k <= 5; k++) {
      const p = lo + ((hi - lo) * k) / 5;
      g.fillStyle = 'rgba(128,128,128,.15)';
      g.fillRect(L, y(p), W - L - RR, 1);
      g.fillStyle = '#a8957d';
      g.fillText(fmt(p, Math.abs(p) >= 100 ? 2 : 5), W - RR + 6, y(p) + 3);
    }
    for (let k = 0; k <= 4; k++) {
      const t = t0 + ((bars[bars.length - 1].t - t0) * k) / 4;
      g.fillText(new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }), x(t), Hh - 6);
    }
    const bw = Math.max(1, ((W - L - RR) / ((t1 - t0) / tf)) * 0.7);
    for (const b of bars) {
      g.strokeStyle = g.fillStyle = b.c >= b.o ? '#3fcf97' : '#f07a72';
      const xm = x(b.t + tf / 2);
      g.beginPath();
      g.moveTo(xm, y(b.h));
      g.lineTo(xm, y(b.l));
      g.stroke();
      g.fillRect(xm - bw / 2, Math.min(y(b.o), y(b.c)), bw, Math.max(1, Math.abs(y(b.c) - y(b.o))));
    }
    const box = (t: BtTrade, x0: number, x1: number, dashed: boolean, rNow: number) => {
      const ye = y(t.entry);
      const ys = y(t.sl);
      g.fillStyle = 'rgba(240,122,114,.18)';
      if (!t.noStop) g.fillRect(x0, Math.min(ye, ys), x1 - x0, Math.abs(ys - ye));
      if (t.tp !== undefined) {
        const yt = y(t.tp);
        g.fillStyle = 'rgba(63,207,151,.18)';
        g.fillRect(x0, Math.min(ye, yt), x1 - x0, Math.abs(yt - ye));
      }
      g.setLineDash(dashed ? [4, 3] : []);
      g.strokeStyle = dashed ? '#f2b705' : 'rgba(220,220,220,.85)';
      g.beginPath();
      g.moveTo(x0, ye);
      g.lineTo(x1, ye);
      g.stroke();
      g.setLineDash([]);
      g.fillStyle = t.dir === 1 ? '#3fcf97' : '#f07a72';
      g.beginPath();
      g.moveTo(x0, ye);
      g.lineTo(x0 - 5, ye + (t.dir === 1 ? 8 : -8));
      g.lineTo(x0 + 5, ye + (t.dir === 1 ? 8 : -8));
      g.fill();
      g.fillStyle = dashed ? '#f2b705' : rNow > 0 ? '#3fcf97' : '#f07a72';
      g.fillText(`${dashed ? (t.pending ? 'WAIT ' : 'OPEN ') : ''}${fR(rNow)}`, Math.min(x1 + 3, W - RR - 50), ye - 4);
    };
    const tEnd = bars[bars.length - 1].t + tf;
    // The setups' own drawings, under the trade boxes. With a picked trade, the others fade.
    if (chartDraw) {
      const TONE: Record<DrawTone, string> = { bull: '63,207,151', bear: '240,122,114', key: '122,167,255', info: '168,149,125' };
      const xr = (t: number) => Math.max(L, Math.min(W - RR, x(t)));
      g.save();
      g.beginPath();
      g.rect(L, 0, W - L - RR, Hh);
      g.clip();
      for (const t of [...sim, ...live]) {
        if (!t.draw?.length || t.tExit < t0 || t.tFill > tEnd + tf) continue;
        const a = chartFocus && t.tFill !== chartFocus ? 0.3 : 1;
        for (const d of t.draw) {
          const c = TONE[d.tone ?? 'key'];
          if (d.k === 'zone') {
            const x0 = xr(d.t0);
            const x1 = Math.max(x0 + 2, xr(d.t1 + tf));
            const ya = y(d.p0);
            const yb = y(d.p1);
            g.fillStyle = `rgba(${c},${0.13 * a})`;
            g.fillRect(x0, Math.min(ya, yb), x1 - x0, Math.max(1, Math.abs(yb - ya)));
            g.strokeStyle = `rgba(${c},${0.7 * a})`;
            g.strokeRect(x0, Math.min(ya, yb), x1 - x0, Math.max(1, Math.abs(yb - ya)));
            if (d.label) {
              g.fillStyle = `rgba(${c},${a})`;
              g.fillText(d.label, x0 + 2, Math.min(ya, yb) + 10);
            }
          } else if (d.k === 'line') {
            const x0 = xr(d.t0);
            const x1 = xr(d.t1 + (d.p1 === undefined || d.p1 === d.p0 ? tf : 0));
            g.strokeStyle = `rgba(${c},${0.85 * a})`;
            g.lineWidth = 1.3;
            g.setLineDash(d.dash ? [5, 4] : []);
            g.beginPath();
            g.moveTo(x0, y(d.p0));
            g.lineTo(x1, y(d.p1 ?? d.p0));
            g.stroke();
            g.setLineDash([]);
            g.lineWidth = 1;
            if (d.label) {
              g.fillStyle = `rgba(${c},${a})`;
              g.fillText(d.label, x0 + 2, y(d.p0) - 3);
            }
          } else {
            const xm = x(d.t + tf / 2);
            const ym = y(d.p);
            g.fillStyle = `rgba(${c},${a})`;
            g.beginPath();
            g.arc(xm, ym, 2.5, 0, Math.PI * 2);
            g.fill();
            const w = g.measureText(d.label).width;
            g.fillText(d.label, xm - w / 2, d.below ? ym + 12 : ym - 5);
          }
        }
      }
      g.restore();
    }
    for (const t of sim) {
      if (t.tExit < t0 || t.tFill > tEnd) continue;
      const x0 = x(t.tFill);
      const x1 = Math.max(x0 + 3, x(t.tExit + tf));
      box(t, x0, x1, false, t.rNet);
      if (chartFocus && t.tFill === chartFocus) {
        // The trade picked on the Trades tab: outlined in amber across its whole stop-to-target range.
        const ys = [t.entry, t.sl, t.tp ?? t.entry].map(y);
        g.strokeStyle = '#f2b705';
        g.lineWidth = 2;
        g.strokeRect(x0 - 3, Math.min(...ys) - 3, x1 - x0 + 6, Math.max(...ys) - Math.min(...ys) + 6);
        g.lineWidth = 1;
      }
      const exitPx = t.entry + t.r * Math.abs(t.entry - t.sl) * t.dir;
      g.fillStyle = t.rNet > 0 ? '#3fcf97' : '#f07a72';
      g.beginPath();
      g.arc(x1, y(exitPx), 3.5, 0, Math.PI * 2);
      g.fill();
    }
    for (const t of live) box(t, Math.max(L, x(t.tFill)), x(t1) - 2, true, t.r);
  };
  /** Robustness: in-sample vs out-of-sample, cost stress, rolling edge. */
  // ── Optimizer ──
  type OptSub = 'rank' | 'robust' | 'portfolio' | 'winner' | 'assets' | 'pilot' | 'params' | 'prop' | 'trade' | 'saved';

  // ── Parameter optimizer (Optimizer → 🎛 Parameters): one strategy's inputs, auto ranges, coarse → fine, honest ──
  let parSt = '';
  const parVary: Record<string, boolean> = {};
  let parBy: ParamRank = 'score';
  let parMin = 20;
  let parMax = 300;
  let parBusy = '';
  let parStep = '';
  let parPct = 0;
  let parAc: AbortController | undefined;
  let parRes: ParamResult | undefined;
  let parErr = '';
  let parShown: ParamRow[] = [];
  /** The strategy's inputs as the optimizer varies them (its ⚙ Inputs: store fields and Indicator-settings fields). */
  const parInputs = (id: string): ParamInput[] => {
    const out: ParamInput[] = [];
    for (const g of inputsOf(id)?.groups ?? []) {
      if (isSection(g)) {
        const sec = settingsSection(g.section);
        if (!sec) continue;
        for (const [k, label, min, max, step] of sec.fields) {
          const fv = sec.factory(k);
          if (typeof fv !== 'number' && typeof fv !== 'boolean') continue;
          out.push({ label: `${sec.tool}: ${label}`, target: { kind: 'section', section: g.section, k }, type: typeof fv === 'boolean' ? 'bool' : 'num', cur: sec.value(k), min, max, step });
        }
        continue;
      }
      for (const f of g.fields)
        out.push({
          label: f.label,
          target: { kind: 'store', key: g.key, path: g.path, k: f.k },
          type: f.type,
          cur: inputValue(g, f.k),
          ...(f.type === 'num' ? { min: f.min, max: f.max, step: f.step } : {}),
          ...(f.type === 'select' ? { opts: f.opts.map((o) => o[0]) } : {}),
        });
    }
    return out;
  };
  const parKey = (i: ParamInput) => (i.target.kind === 'section' ? `s:${i.target.section}:${i.target.k}` : `k:${i.target.key}:${i.target.path}:${i.target.k}`);
  const parStrats = () => REPORT_STRATEGIES.filter((x) => !x.secondaryOnly && !x.state && inputsOf(x.id)?.groups.length);
  /** The finished Report (or optimizer) run whose markets and period the search uses. */
  const parRun = (): Run | undefined => (run && !run.running ? run : optRun && !optRun.running ? optRun : undefined);
  const stepsAsync = async <T,>(g: Generator<{ done: number; total: number }, T>, label: string, signal: AbortSignal): Promise<T> => {
    let t0 = performance.now();
    for (;;) {
      if (signal.aborted) throw new DOMException('stopped', 'AbortError');
      const x = g.next();
      if (x.done) return x.value;
      if (performance.now() - t0 > 40) {
        parStep = `${label}: ${x.value.done} of ${x.value.total} combinations`;
        parPct = x.value.done / Math.max(1, x.value.total);
        render(false);
        await new Promise((r) => setTimeout(r, 0));
        t0 = performance.now();
      }
    }
  };
  const runParams = async () => {
    const R = parRun();
    const st = REPORT_STRATEGIES.find((x) => x.id === parSt);
    if (!R || !st || parBusy) return;
    const inputs = parInputs(st.id).filter((i) => parVary[parKey(i)]);
    if (!inputs.length) {
      parErr = 'Tick at least one input to vary.';
      render(false);
      return;
    }
    parErr = '';
    parRes = undefined;
    parBusy = 'load';
    parAc = new AbortController();
    const signal = parAc.signal;
    const tf = tfFor(st, S.tf).tf;
    const mk = [...new Map(R.cov.filter((c) => c.bars > 0).map((c) => [`${c.kind}|${c.symbol}`, c])).values()].filter((c) => !st.tfProblem(tf, c.symbol));
    const markets: ParamMarket[] = [];
    try {
      for (let i = 0; i < mk.length; i++) {
        if (signal.aborted) throw new DOMException('stopped', 'AbortError');
        const c = mk[i];
        parStep = `Loading ${c.symbol} (${i + 1} of ${mk.length})`;
        parPct = i / Math.max(1, mk.length);
        render(false);
        const warm = Math.max(10 * DAY, 400 * tf, (st.warmDays ?? 0) * DAY);
        const rb = await loadRange(c.kind, c.symbol, tf, R.from - warm, R.to, signal);
        if (rb.bars.length < 60) continue;
        const ctx = await strategyCtx(st, c.kind, c.symbol, tf, R.from - warm, R.to, signal);
        markets.push({ bars: rb.bars, symbol: c.symbol, venue: c.venue, tf, ctx });
      }
      if (!markets.length) throw new Error('no market with enough history for this strategy');
      parBusy = 'search';
      const current = inputs.map((i) => i.cur);
      const axes: ParamAxis[] = inputs.map((i) => ({ label: i.label, target: i.target, values: autoValues(i), step: i.step, min: i.min, max: i.max }));
      // Pass 1: the auto ranges (sampled when there are more combinations than the limit).
      const r1 = await stepsAsync(paramSearchSteps(st, axes, markets, { from: R.from, to: R.to, current, max: parMax }), 'Pass 1 (wide)', signal);
      // Pass 2: finer values around the best in-sample combinations.
      const ax2 = refineAxes(r1, parBy, parMin);
      const r2 = await stepsAsync(paramSearchSteps(st, ax2, markets, { from: R.from, to: R.to, current, max: Math.max(50, Math.round(parMax / 2)) }), 'Pass 2 (fine)', signal);
      const seen = new Set(r1.rows.map((r) => JSON.stringify(r.values)));
      const extra = r2.rows.filter((r) => !seen.has(JSON.stringify(r.values)));
      parRes = { ...r1, axes: r1.axes.map((a, i) => ({ ...a, values: [...new Set([...a.values, ...ax2[i].values])] })), rows: [...r1.rows, ...extra], tested: r1.rows.length + extra.length };
    } catch (e) {
      if (!signal.aborted) parErr = `The search failed: ${String((e as Error)?.message ?? e).slice(0, 120)}`;
      else parErr = 'Stopped.';
    }
    parBusy = '';
    parStep = '';
    render(false);
  };
  /** Write a row's values into the strategy's saved settings (the same as ⚙ Inputs: the chart uses them too). */
  const applyParams = (row: ParamRow) => {
    const res = parRes;
    if (!res) return;
    res.axes.forEach((ax, a) => {
      const t = ax.target;
      const v = row.values[a];
      if (t.kind === 'section') {
        if (typeof v === 'number' || typeof v === 'boolean') setSettingsValue(t.section, t.k, v);
      } else setInputValue({ title: '', key: t.key, path: t.path, defaults: () => ({}), fields: [] }, t.k, v);
    });
    parErr = '';
    parStep = 'Applied: these values are now the strategy’s settings (chart, scanners, Report). Press ▶ Run on the Report tab to see the full report with them.';
    changed(true);
  };
  const paramsView = (): string => {
    const R = parRun();
    const strats = parStrats();
    if (!strats.some((x) => x.id === parSt)) parSt = R?.strategies.find((id) => strats.some((x) => x.id === id)) ?? strats[0]?.id ?? '';
    const st = strats.find((x) => x.id === parSt);
    const inputs = st ? parInputs(st.id) : [];
    // Start with the first few numeric inputs ticked (the rest are a click away).
    if (st && !inputs.some((i) => parKey(i) in parVary)) inputs.filter((i) => i.type === 'num').slice(0, 3).forEach((i) => (parVary[parKey(i)] = true));
    const varied = inputs.filter((i) => parVary[parKey(i)]);
    const space = varied.reduce((n, i) => n * Math.max(1, autoValues(i).length), 1);
    const intro = `<div class="rp-verdict">Tries combinations of <b>${st ? esc(st.name) : 'a strategy'}</b>’s inputs on the Report’s markets, timeframe and period, with the strategy’s own engine and settings. Ranges are set <b>automatically</b> around each current value; a second pass searches <b>finer</b> around the best. Ranked on the <b>first 70 %</b> of the period only; the <b>last 30 %</b> (never used to choose) and a <b>walk-forward</b> re-pick show whether choosing this way holds up.</div>`;
    if (!R) return intro + '<div class="rp-empty">Press ▶ Run on the Report tab first: the parameter search uses its markets, timeframe and period.</div>';
    const ctl = `<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin:8px 0">
      <label class="rp-ax" style="font-size:12px">Strategy <select data-act="par-st">${strats.map((x) => `<option value="${esc(x.id)}" ${x.id === parSt ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>
      <label class="rp-ax" style="font-size:12px">Rank by <select data-act="par-by">${PARAM_RANK.map(([v, l]) => `<option value="${v}" ${parBy === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <label class="rp-ax" style="font-size:12px" title="Combinations with fewer in-sample trades are not ranked">Min trades <input type="number" data-act="par-min" min="3" max="500" step="1" value="${parMin}" style="width:56px"></label>
      <label class="rp-ax" style="font-size:12px" title="More combinations = more chance the best one is luck">Max combinations <select data-act="par-max">${[100, 300, 1000].map((v) => `<option value="${v}" ${parMax === v ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      ${parBusy ? '<button type="button" class="rp-btn" data-act="par-stop">■ Stop</button>' : `<button type="button" class="rp-btn" data-act="par-run" ${varied.length ? '' : 'disabled'}>🎛 Optimise ${st ? esc(st.name) : ''}</button>`}
    </div>`;
    const list = inputs
      .map((i) => `<label class="rp-pchk"><input type="checkbox" data-act="par-vary" data-pk="${esc(parKey(i))}" ${parVary[parKey(i)] ? 'checked' : ''}><span>${esc(i.label)}<small class="rp-ax"> now ${esc(String(i.cur))} → tries ${esc(autoValues(i).join(', '))}</small></span></label>`)
      .join('');
    const box = `<div class="rp-card"><h3>Inputs to vary · ${varied.length} ticked · ${space.toLocaleString('en-US')} combinations${space > parMax ? ` → ${parMax} sampled + a finer pass` : ' + a finer pass'}</h3><div class="rp-plist">${list || '<small>This strategy has no adjustable inputs.</small>'}</div></div>`;
    const prog = parBusy ? `<div class="rp-verdict">${esc(parStep)}…</div><div class="rp-oprog"><i style="width:${Math.round(parPct * 100)}%"></i></div>` : parStep ? `<div class="rp-verdict">${esc(parStep)}</div>` : '';
    const err = parErr ? `<div class="rp-verdict rp-warn">${esc(parErr)}</div>` : '';
    let out = '';
    const res = parRes;
    if (res && !parBusy) {
      const rows = rankParamRows(res, parBy, parMin);
      const cur = res.rows.find((r) => r.current);
      const ranked = rows.filter((r) => r.is.n >= parMin);
      const best = ranked.find((r) => !r.current) ?? ranked[0];
      const top = rows.slice(0, 15);
      if (cur && !top.includes(cur)) top.push(cur);
      parShown = top;
      const wf = paramWalkForward(res, parBy, parMin, 4);
      const short = (l: string) => (l.length > 22 ? `${l.slice(0, 21)}…` : l);
      const cell = (r: ParamRow, a: number) => {
        const v = r.values[a];
        const changedV = cur && JSON.stringify(v) !== JSON.stringify(cur.values[a]);
        return `<td>${changedV ? `<b>${esc(String(v))}</b>` : esc(String(v))}</td>`;
      };
      const held = best && cur && best !== cur && best.oos.n >= 3 && best.oos.meanR > 0 && best.oos.meanR > cur.oos.meanR;
      const wfOk = wf.wfMean > wf.currentMean && wf.wfMean > 0;
      const verdict = !best
        ? `<b class="rp-warn">No combination had ${parMin} in-sample trades.</b> Lower Min trades, or run the Report on a longer period / more markets.`
        : best === cur
          ? `<b class="rp-pos">Your current settings ranked best in-sample</b> among ${res.tested} combinations. Keep them.`
          : held && wfOk
            ? `<b class="rp-pos">The best in-sample combination also beat your current settings on the unseen 30 % (${fR(best.oos.meanR)} vs ${fR(cur!.oos.meanR)} a trade) and re-picking this way won in the walk-forward (${wf.positive} of 4 folds positive).</b> Worth trying on demo — ${res.tested} combinations were tested, so part of any edge is still luck.`
            : `<b class="rp-warn">The best in-sample combination did not hold up${best.oos.n < 3 ? ' (too few out-of-sample trades to tell)' : ` on the unseen 30 % (${fR(best.oos.meanR)} vs your current ${cur ? fR(cur.oos.meanR) : '–'} a trade)`}${wfOk ? '' : ', and re-picking in the walk-forward did not beat keeping your settings'}.</b> After ${res.tested} combinations the in-sample winner is mostly luck — keeping your current settings is the honest choice.`;
      const head = `<tr><th>#</th>${res.axes.map((a) => `<th title="${esc(a.label)}">${esc(short(a.label))}</th>`).join('')}<th>In-sample trades</th><th>In-sample avg R</th><th>In-sample PF</th><th>Unseen 30 % trades</th><th>Unseen avg R</th><th>Total R</th><th>Max DD</th><th></th></tr>`;
      const body = top
        .map(
          (r, i) =>
            `<tr${r.current ? ' style="background:color-mix(in srgb,var(--accent) 12%,transparent)"' : ''}><td>${r.current ? 'now' : rows.indexOf(r) + 1}</td>${res.axes.map((_, a) => cell(r, a)).join('')}<td>${r.is.n}</td><td class="${tone(r.is.meanR)}">${fR(r.is.meanR)}</td><td>${fmt(r.is.pf)}</td><td>${r.oos.n}</td><td class="${tone(r.oos.meanR)}">${fR(r.oos.meanR)}</td><td class="${tone(r.all.sumR)}">${fR(r.all.sumR)}</td><td>${fmt(r.all.maxDdR, 1)}R</td><td>${r.current ? '' : `<button type="button" class="rp-x" data-parapply="${i}" title="Save these values as the strategy’s settings (as ⚙ Inputs does)">Apply</button>`}</td></tr>`,
        )
        .join('');
      const wfTile = `<div class="rp-kv" style="margin:8px 0"><div title="Before each fold, the best combination on everything before it is chosen and traded on the fold"><span>Walk-forward re-pick (4 folds)</span><b class="${tone(wf.wfMean)}">${fR(wf.wfMean)} a fold</b></div><div><span>Keeping your settings</span><b class="${tone(wf.currentMean)}">${fR(wf.currentMean)} a fold</b></div><div><span>Folds positive</span><b>${wf.positive} of 4</b></div><div><span>Combinations tested</span><b>${res.tested}${res.space > res.tested ? ` of ${res.space.toLocaleString('en-US')}` : ''}</b></div><div><span>Markets</span><b>${res.markets}</b></div></div>`;
      out = `<div class="rp-card"><h3>Results · ranked on the first 70 % (${esc(PARAM_RANK.find(([v]) => v === parBy)?.[1] ?? parBy)})</h3><div class="rp-verdict">${verdict}</div>${wfTile}<div class="rp-tw"><table class="rp-t">${head}${body}</table></div><div class="rp-legend">Bold = changed from your current settings. “now” = your current settings. Results are before costs, in R, on the Report’s markets.</div></div>`;
    }
    return intro + ctl + err + box + prog + out;
  };

  // ── Prop firms (Optimizer → 🏆 Prop firms): which strategy would have passed which firm's challenge ──
  type PropRow = { key: string; strategy: string; hist: ChallengeStats; mc: ChallengeStats; risk: number; trades: number; meanR: number };
  let prRisk: 'auto' | number = 'auto';
  /** Your plan on the Prop firms tab (remembered): time goal, daily habits, what to check. */
  interface PropPlan {
    within: number | null;
    maxTrades: number | null;
    dayStop: number | null;
    dayLock: number | null;
    compound: boolean;
    kind: 'all' | '1' | '2' | '3' | 'instant';
    firm: string;
    strategy: string;
    minPass: number;
    /** Account size (0 = every size) and whether programs no longer sold are included. */
    size: number;
    legacy: boolean;
  }
  const PLAN_KEY = 'tm.prop.plan';
  const PLAN0: PropPlan = { within: null, maxTrades: null, dayStop: null, dayLock: null, compound: false, kind: 'all', firm: '', strategy: '', minPass: 0, size: 0, legacy: false };
  const prPlan: PropPlan = (() => {
    try {
      return { ...PLAN0, ...(JSON.parse(localStorage.getItem(PLAN_KEY) ?? '{}') as Partial<PropPlan>) };
    } catch {
      return { ...PLAN0 };
    }
  })();
  const savePlan = () => {
    try {
      localStorage.setItem(PLAN_KEY, JSON.stringify(prPlan));
    } catch {
      /* storage unavailable */
    }
  };
  const planOpts = (): Omit<PropSimOpts, 'riskPct'> => ({ costR: prCost, passWithinDays: prPlan.within, maxTradesDay: prPlan.maxTrades, dayStopPct: prPlan.dayStop, dayLockPct: prPlan.dayLock, compound: prPlan.compound });
  const kindOf = (p: ProgramMeta) => (p.instant ? 'instant' : String(Math.min(3, p.phases.length)));
  const planProgs = () => propPrograms().filter((p) => inMarket(p.market) && (prPlan.kind === 'all' || kindOf(p) === prPlan.kind) && (!prPlan.firm || p.firmId === prPlan.firm) && (!prPlan.size || p.size === prPlan.size) && (prPlan.legacy || !p.legacy));
  let prCost = 0;
  let prMarket: 'all' | 'forex' | 'futures' = 'all';
  let prBusy = false;
  let prStep = '';
  let prPct = 0;
  let prAc: AbortController | undefined;
  let prRows: PropRow[] | undefined;
  let prErr = '';
  let prEdit = '';
  let prAuto = false;
  const prChecking = new Set<string>();
  const FAIL_LABEL: Record<FailReason, string> = { daily: 'daily loss', max: 'max loss', time: 'time limit', consistency: 'consistency', goal: 'not within your days' };
  const inMarket = (m: string) => prMarket === 'all' || (prMarket === 'futures' ? /futures/i.test(m) : !/futures/i.test(m));
  const initials = (n: string) =>
    n
      .replace(/[^A-Za-z0-9 ]/g, ' ')
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((w) => w[0].toUpperCase())
      .join('');
  /** The firm's own icon (its site's favicon; a public icon service if that fails; its initials if both fail). */
  const firmLogo = (domain: string, name: string) =>
    `<span class="rp-logo" aria-hidden="true">${esc(initials(name))}${domain ? `<img src="https://${esc(domain)}/favicon.ico" data-alt="https://icons.duckduckgo.com/ip3/${esc(domain)}.ico" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}</span>`;
  const firmName = (f: { domain: string; name: string }) => `<span class="rp-firm">${firmLogo(f.domain, f.name)}<b>${esc(f.name)}</b></span>`;
  const pc = (x: number | null, d = 1) => (x === null ? '–' : `${fmt(x * 100, d).replace(/\.0+$/, '')} %`);
  const rulesShort = (p: ProgramMeta) =>
    p.phases
      .map((ph, i) => `${p.phases.length > 1 ? `P${i + 1}: ` : ''}${ph.target === null ? 'no target' : p.instant ? `first payout at ${pc(ph.target)}` : `target ${pc(ph.target)}`} · daily ${pc(ph.daily)} · max ${pc(ph.maxLoss)}${ph.maxType === 'static' ? '' : ph.maxType === 'trailing-eod' ? ' trailing (EOD)' : ' trailing'}${ph.minDays ? ` · min ${ph.minDays} d` : ''}${ph.maxDays ? ` · ${ph.maxDays} d limit` : ''}${ph.consistency ? ` · consistency ${pc(ph.consistency, 0)}` : ''}${ph.dailyPause ? ' · daily limit pauses the day' : ''}`)
      .join(' | ');
  const pctCell = (x: number) => (Number.isFinite(x) ? `<td style="background:color-mix(in srgb,var(${x >= 0.5 ? '--pos, #16a34a' : x >= 0.2 ? '--accent' : '--neg, #dc2626'}) ${Math.round(8 + x * 30)}%,transparent)"><b>${Math.round(x * 100)} %</b></td>` : '<td>–</td>');
  const openLink = (url: string) => {
    const desk = (window as unknown as { trademaxDesktop?: { openExternal?: (u: string) => Promise<boolean> } }).trademaxDesktop;
    if (desk?.openExternal) void desk.openExternal(url);
    else window.open(url, '_blank', 'noopener');
  };
  const runProp = async () => {
    const R = parRun();
    if (!R || prBusy) return;
    prBusy = true;
    prErr = '';
    prRows = undefined;
    prAc = new AbortController();
    const signal = prAc.signal;
    const by = new Map<string, SimTradeR[]>();
    for (const t of R.trades) {
      if (!t.strategy) continue;
      const a = by.get(t.strategy);
      if (a) a.push(t);
      else by.set(t.strategy, [t]);
    }
    const strats = [...by].map(([id, ts]) => ({ id, ts: closedTrades(ts) })).filter((x) => x.ts.length >= 10 && (!prPlan.strategy || x.id === prPlan.strategy));
    const progs = planProgs();
    const base = planOpts();
    const rows: PropRow[] = [];
    // Many sizes share the same % rules: simulate each rule set once per strategy and reuse it.
    const memo = new Map<string, Omit<PropRow, 'key'>>();
    try {
      if (!strats.length) throw new Error('no strategy in this run has 10 or more closed trades');
      const days = new Map(strats.map((x) => [x.id, tradingDays(x.ts, R.from, R.to)]));
      const total = strats.length * progs.length;
      let done = 0;
      let t0 = performance.now();
      for (const p of progs)
        for (const st of strats) {
          if (signal.aborted) throw new DOMException('stopped', 'AbortError');
          const mk = `${st.id}|${JSON.stringify(p.phases)}`;
          const hit = memo.get(mk);
          if (hit) {
            rows.push({ ...hit, key: p.key });
            done++;
            continue;
          }
          const d = days.get(st.id)!;
          let risk = typeof prRisk === 'number' ? prRisk : 1;
          let mc: ChallengeStats;
          if (prRisk === 'auto') {
            const b = bestRisk(d, p, base, 150);
            risk = b.riskPct;
            mc = b.stats;
          } else mc = monteCarloPass(d, p, { ...base, riskPct: risk }, 300);
          const hist = historicalPass(st.ts, p, R.from, R.to, { ...base, riskPct: risk }, 120);
          const row: PropRow = { key: p.key, strategy: st.id, hist, mc, risk, trades: st.ts.length, meanR: st.ts.reduce((a, t) => a + t.r, 0) / st.ts.length };
          memo.set(mk, row);
          rows.push(row);
          done++;
          if (performance.now() - t0 > 40) {
            prStep = `Simulating ${p.firmName} ${p.program} (${done} of ${total})`;
            prPct = done / total;
            render(false);
            await new Promise((r) => setTimeout(r, 0));
            t0 = performance.now();
          }
        }
      prRows = rows;
    } catch (e) {
      prErr = signal.aborted ? 'Stopped.' : `The check failed: ${String((e as Error)?.message ?? e).slice(0, 140)}`;
    }
    prBusy = false;
    prStep = '';
    render(false);
  };
  const checkFirms = async (fs: FirmMeta[]) => {
    for (const f of fs) {
      if (prChecking.has(f.id)) continue;
      prChecking.add(f.id);
      if (optSub === 'prop' && !prEdit) render(false);
      await checkFirm(f);
      prChecking.delete(f.id);
      if (optSub === 'prop' && !prEdit) render(false);
    }
  };
  const stratName = (id: string) => REPORT_ALL.find((x) => x.id === id)?.name ?? id;
  const mainFail = (s: ChallengeStats) => {
    const e = (Object.entries(s.fails) as Array<[FailReason, number]>).sort((a, b) => b[1] - a[1])[0];
    return e && e[1] > 0 ? `${FAIL_LABEL[e[0]]} (${Math.round((e[1] / Math.max(1, s.attempts)) * 100)} %)` : '–';
  };
  const editForm = (p: ProgramMeta) => {
    const f = (i: number, k: string, v: string, w = 54) => `<input data-pe="${i}:${k}" value="${esc(v)}" style="width:${w}px">`;
    const num0 = (x: number | null) => (x === null ? '' : String(Math.round(x * 10000) / 100));
    const rows = p.phases
      .map(
        (ph, i) =>
          `<tr><td>Phase ${i + 1}</td><td>${f(i, 'target', num0(ph.target))}</td><td>${f(i, 'daily', num0(ph.daily))}</td><td>${f(i, 'maxLoss', num0(ph.maxLoss))}</td><td><select data-pe="${i}:maxType">${(['static', 'trailing', 'trailing-eod'] as const).map((t) => `<option value="${t}" ${ph.maxType === t ? 'selected' : ''}>${t}</option>`).join('')}</select></td><td>${f(i, 'minDays', String(ph.minDays), 44)}</td><td>${f(i, 'maxDays', ph.maxDays === null ? '' : String(ph.maxDays), 44)}</td><td>${f(i, 'consistency', num0(ph.consistency), 44)}</td></tr>`,
      )
      .join('');
    return `<div class="rp-card" data-pe-form="${esc(p.key)}"><h3>Edit ${esc(p.firmName)} · ${esc(p.program)}</h3><div class="rp-tw"><table class="rp-t"><tr><th></th><th>Target %</th><th>Daily loss %</th><th>Max loss %</th><th>Max loss type</th><th>Min days</th><th>Day limit</th><th>Consistency %</th></tr>${rows}</table></div><div class="rp-legend">% of the account size. Empty = no such rule. Kept in this app; the simulation uses them at once.</div><div style="display:flex;gap:8px;margin-top:6px"><button type="button" class="rp-btn" data-prsave="${esc(p.key)}">Save</button><button type="button" class="rp-x" data-prreset="${esc(p.key)}">Back to the researched rules</button><button type="button" class="rp-x" data-predit="">Cancel</button></div></div>`;
  };
  const propView = (): string => {
    const R = parRun();
    const firms = propFirms();
    const progs = propPrograms();
    const watch = watchState();
    // Automatic rule watch: once a session, re-read the rules pages not checked in the last day.
    // Automatic updates, once a session: newer published rules first (once a day), then the rules-page watch.
    if (!prAuto) {
      prAuto = true;
      setTimeout(() => {
        void refreshDataset().then((r) => {
          if (r.updated) {
            prRows = undefined;
            prErr = '';
            prStep = `The prop-firm rules were updated online (dataset ${datasetInfo().date}). Press 🏆 Check again.`;
          }
          if (optSub === 'prop' && !prEdit) render(false);
          const due = watchAvailable() ? dueFirms() : [];
          if (due.length) void checkFirms(due);
        });
      }, 300);
    }
    const info = datasetInfo();
    const intro = `<div class="rp-verdict">Replays each strategy’s Report trades through each firm’s challenge rules — profit target, daily loss, max loss (static or trailing), minimum days, time limit, consistency — on <b>every start day</b> of the period, and on <b>${prRisk === 'auto' ? 'thousands of' : 'hundreds of'} random orders</b> of its own trading days (Monte Carlo). ${prRisk === 'auto' ? 'The risk per trade is chosen <b>automatically</b> per firm (the one with the best pass chance). ' : ''}Rules: ${info.firms} firms, ${info.programs} challenges and instant accounts, researched from the firms’ own pages (dataset ${esc(info.date)}, ${info.source === 'online' ? 'updated online' : 'built in'}); newer published rules are fetched automatically once a day and each firm’s rules page is re-checked for changes.</div>${prStep && !prBusy ? `<div class="rp-verdict">${esc(prStep)}</div>` : ''}`;
    const sel = (act: string, cur: unknown, opts: Array<[unknown, string]>) => `<select data-act="${act}">${opts.map(([v, l]) => `<option value="${esc(String(v ?? ''))}" ${String(v ?? '') === String(cur ?? '') ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
    const lab = (t: string, inner: string, title = '') => `<label class="rp-ax" style="font-size:12px"${title ? ` title="${esc(title)}"` : ''}>${t} ${inner}</label>`;
    const ladder = riskLadder({ passWithinDays: prPlan.within });
    const runStrats = R ? [...new Set(R.trades.map((t) => t.strategy).filter((x): x is string => !!x))] : [];
    const plan = `<div class="rp-card"><h3>Your plan</h3><div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
      ${lab('Pass within', sel('pr-within', prPlan.within, [[null, 'any time'], ...[1, 2, 3, 5, 7, 10, 14, 21, 30, 45, 60, 90].map((d) => [d, `${d} day${d > 1 ? 's' : ''}`] as [unknown, string])]), 'The whole challenge must be passed within this many calendar days (day 1 = the start day). Each extra phase starts the next day, so a 2-step needs at least 2 days.')}
      ${lab('Trades a day', sel('pr-maxtr', prPlan.maxTrades, [[null, 'all signals'], [1, 'max 1'], [2, 'max 2'], [3, 'max 3'], [5, 'max 5']]), 'Take at most this many of the strategy’s trades each day (the first ones)')}
      ${lab('My daily stop', sel('pr-dstop', prPlan.dayStop, [[null, 'firm’s limit only'], [0.5, '−0.5 %'], [1, '−1 %'], [1.5, '−1.5 %'], [2, '−2 %'], [3, '−3 %']]), 'Stop trading for the day after losing this much: keeps you away from the firm’s daily limit')}
      ${lab('Lock the day at', sel('pr-dlock', prPlan.dayLock, [[null, 'no lock'], [0.5, '+0.5 %'], [1, '+1 %'], [2, '+2 %'], [3, '+3 %'], [5, '+5 %']]), 'Stop trading for the day after making this much: spreads profit over days (consistency rules)')}
      <label class="rp-ax" style="font-size:12px" title="Risk a % of the current balance instead of the starting balance"><input type="checkbox" data-act="pr-comp" ${prPlan.compound ? 'checked' : ''}> Compound</label>
    </div><div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:6px">
      ${lab('Challenge type', sel('pr-kind', prPlan.kind, [['all', 'all'], ['1', '1-step'], ['2', '2-step'], ['3', '3-step'], ['instant', 'instant accounts']]))}
      ${lab('Firm', sel('pr-firm', prPlan.firm, [['', 'all firms'], ...propFirms().filter((f) => inMarket(f.market)).map((f) => [f.id, f.name] as [unknown, string])]))}
      ${lab('Strategy', sel('pr-strat', prPlan.strategy, [['', 'all in this run'], ...runStrats.map((id) => [id, stratName(id)] as [unknown, string])]))}
      ${lab('Account size', sel('pr-size', prPlan.size, [[0, 'every size'], ...[...new Set(propPrograms().map((p) => p.size))].sort((a, b) => a - b).map((z) => [z, z >= 1000 ? `${z / 1000}K` : String(z)] as [unknown, string])]))}
      <label class="rp-ax" style="font-size:12px" title="Programs the firm no longer sells (existing accounts may still be on them)"><input type="checkbox" data-act="pr-legacy" ${prPlan.legacy ? 'checked' : ''}> Include legacy</label>
      ${lab('Show', sel('pr-minpass', prPlan.minPass, [[0, 'all results'], [0.25, 'pass chance ≥ 25 %'], [0.5, '≥ 50 %'], [0.75, '≥ 75 %']]))}
      <button type="button" class="rp-x" data-act="pr-planreset">Reset plan</button>
    </div><div class="rp-legend">Your plan is applied on top of each firm’s rules in every simulated challenge. ${planProgs().length} challenges match.</div></div>`;
    const ctl = `<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin:8px 0">
      <label class="rp-ax" style="font-size:12px">Risk per trade <select data-act="pr-risk"><option value="auto" ${prRisk === 'auto' ? 'selected' : ''}>Auto (best per firm)</option>${ladder.map((r) => `<option value="${r}" ${prRisk === r ? 'selected' : ''}>${r} %</option>`).join('')}${typeof prRisk === 'number' && !ladder.includes(prRisk) ? `<option value="${prRisk}" selected>${prRisk} %</option>` : ''}</select></label>
      <label class="rp-ax" style="font-size:12px" title="Any exact risk per trade (% of the account per 1R)">or exact <input type="number" data-act="pr-riskn" min="0.05" max="10" step="0.05" value="" placeholder="%" style="width:56px">%</label>
      <label class="rp-ax" style="font-size:12px" title="Spread / commission per trade, in R, taken off every trade">Cost per trade <input type="number" data-act="pr-cost" min="0" max="1" step="0.01" value="${prCost}" style="width:56px">R</label>
      <label class="rp-ax" style="font-size:12px">Firms <select data-act="pr-market"><option value="all" ${prMarket === 'all' ? 'selected' : ''}>All</option><option value="forex" ${prMarket === 'forex' ? 'selected' : ''}>Forex / CFD</option><option value="futures" ${prMarket === 'futures' ? 'selected' : ''}>Futures</option></select></label>
      ${prBusy ? '<button type="button" class="rp-btn" data-act="pr-stop">■ Stop</button>' : `<button type="button" class="rp-btn" data-act="pr-run" ${R ? '' : 'disabled'}>🏆 Check the prop firms</button>`}
    </div>${plan}`;
    const prog = prBusy ? `<div class="rp-verdict">${esc(prStep || 'Starting…')}</div><div class="rp-oprog"><i style="width:${Math.round(prPct * 100)}%"></i></div>` : '';
    const err = prErr ? `<div class="rp-verdict rp-warn">${esc(prErr)}</div>` : '';
    let out = '';
    if (!R) out += '<div class="rp-empty">Press ▶ Run on the Report tab first: the check uses its strategies’ trades.</div>';
    if (prRows && !prBusy) {
      const pk = new Map(progs.map((p) => [p.key, p]));
      // One row per firm × program × rule set: the sizes that share the same % rules collapse into one.
      const baseName = (q: ProgramMeta) => (q.program.includes('·') ? q.program.replace(/\s*·\s*[^·]*$/, '') : q.program);
      const groups = new Map<string, { key: string; sizes: number[] }>();
      for (const k of new Set(prRows.map((r) => r.key))) {
        const q = pk.get(k);
        if (!q) continue;
        const g = `${q.firmId}|${baseName(q)}|${JSON.stringify(q.phases)}`;
        const e = groups.get(g);
        if (e) e.sizes.push(q.size);
        else groups.set(g, { key: k, sizes: [q.size] });
      }
      const keys = [...groups.values()].map((g) => g.key);
      const sizesOf = new Map([...groups.values()].map((g) => [g.key, [...new Set(g.sizes)].sort((a, b) => a - b)]));
      const kfmt = (z: number) => (z >= 1000 ? `${+(z / 1000).toFixed(1)}K` : String(z));
      const progLabel = (k: string) => {
        const q = pk.get(k)!;
        const zs = sizesOf.get(k) ?? [q.size];
        return `${baseName(q)} · ${zs.length > 4 ? `${kfmt(zs[0])}–${kfmt(zs[zs.length - 1])} (${zs.length} sizes)` : zs.map(kfmt).join(', ')}`;
      };
      const best = keys
        .map((k) => prRows!.filter((r) => r.key === k).sort((a, b) => (b.mc.passRate || 0) - (a.mc.passRate || 0) || (b.hist.passRate || 0) - (a.hist.passRate || 0))[0])
        .filter(Boolean)
        .sort((a, b) => (b.mc.passRate || 0) - (a.mc.passRate || 0));
      const shown = best.filter((r) => (r.mc.passRate || 0) >= prPlan.minPass);
      const top = best[0];
      // A pass chance built on a weak or short record is mostly variance: say so.
      const weak = top && (top.meanR < 0.1 || top.trades < 100);
      const caveat = top && weak ? ` <span class="rp-warn">Caution: its record is ${top.trades} trades at ${fR(top.meanR)} a trade${top.meanR < 0.1 ? ' — close to no edge, so this pass chance comes mostly from small risk and luck, not from the strategy' : ' — too few to trust'}. Run the Report on a longer period before paying for a challenge.</span>` : '';
      const verdict = !top
        ? 'No result.'
        : (top.mc.passRate || 0) >= 0.5
          ? `<b class="rp-pos">Best fit: ${esc(stratName(top.strategy))} on ${esc(pk.get(top.key)!.firmName)} ${esc(progLabel(top.key))} — passed ${Math.round(top.mc.passRate * 100)} % of the simulated challenges at ${top.risk} % risk a trade.</b> Past results; a challenge fee buys one attempt.${caveat}`
          : `<b class="rp-warn">No strategy passed half of any firm’s simulated challenges</b> (best: ${esc(stratName(top.strategy))} on ${esc(pk.get(top.key)!.firmName)} ${esc(progLabel(top.key))}, ${Math.round((top.mc.passRate || 0) * 100)} %). Run the Report on a longer period or try other strategies first.`;
      const body = shown
        .map((r) => {
          const p = pk.get(r.key)!;
          return `<tr><td>${firmName({ domain: p.domain, name: p.firmName })}</td><td>${esc(progLabel(r.key))}${p.legacy ? ' <small class="rp-warn">legacy</small>' : ''}${p.instant ? ' <small class="rp-ax">instant · first payout</small>' : ''}${p.edited ? ' <small class="rp-ax">(edited)</small>' : ''}</td><td><b>${esc(stratName(r.strategy))}</b><br><small class="rp-ax">${r.trades} trades · ${fR(r.meanR)} a trade</small></td>${pctCell(r.mc.passRate)}<td>${Number.isFinite(r.hist.passRate) ? `${Math.round(r.hist.passRate * 100)} % of ${r.hist.attempts}` : '–'}</td><td>${Number.isFinite(r.mc.medianDays) ? `${Math.round(r.mc.medianDays)} d` : '–'}</td><td>${r.risk} %</td><td>${mainFail(r.mc)}</td></tr>`;
        })
        .join('');
      const strats = [...new Set(prRows.map((r) => r.strategy))];
      const cell = new Map(prRows.map((r) => [`${r.key}|${r.strategy}`, r]));
      const matrix = `<div class="rp-tw"><table class="rp-t"><tr><th>Strategy</th>${keys.map((k) => `<th title="${esc(pk.get(k)!.firmName)} ${esc(progLabel(k))}">${firmLogo(pk.get(k)!.domain, pk.get(k)!.firmName)}<br><small>${esc(pk.get(k)!.firmName.slice(0, 14))}<br>${esc(baseName(pk.get(k)!).slice(0, 16))}</small></th>`).join('')}</tr>${strats
        .map((s) => `<tr><td><b>${esc(stratName(s))}</b></td>${keys.map((k) => pctCell(cell.get(`${k}|${s}`)?.mc.passRate ?? NaN)).join('')}</tr>`)
        .join('')}</table></div>`;
      out += `<div class="rp-card"><h3>Which strategy passes which firm</h3><div class="rp-verdict">${verdict}</div><div class="rp-tw"><table class="rp-t"><tr><th>Firm</th><th>Program</th><th>Best strategy</th><th title="Share of the Monte Carlo challenges passed">Pass chance</th><th title="Challenges started on each day of the Report period">Past start days passed</th><th>Median days to pass</th><th>Risk a trade</th><th>Most common failure</th></tr>${body}</table></div></div>`;
      out += `<div class="rp-card"><h3>Pass chance · every strategy × every firm</h3>${matrix}<div class="rp-legend">Monte Carlo pass chance at each cell’s risk (${prRisk === 'auto' ? 'auto per cell' : `${prRisk} %`}). Closed trades only (no open-trade equity), day boundary UTC, before costs unless a cost per trade is set; news, weekend and lot rules are not simulated. Not financial advice.</div></div>`;
      // Trade opportunities now: the waiting / just-triggered setups of the strategies that pass your chosen challenges.
      const fit = new Map<string, PropRow>();
      for (const r of prRows) {
        if (!pk.has(r.key) || (r.mc.passRate || 0) < Math.max(prPlan.minPass, 0.01)) continue;
        const b = fit.get(r.strategy);
        if (!b || (r.mc.passRate || 0) > (b.mc.passRate || 0)) fit.set(r.strategy, r);
      }
      const recent = (R?.to ?? 0) - 2 * 86_400_000;
      const live = (R?.open ?? [])
        .filter((t) => t.strategy && fit.has(t.strategy) && (t.pending || t.tFill >= recent))
        .sort((a, b) => (fit.get(b.strategy!)!.mc.passRate || 0) - (fit.get(a.strategy!)!.mc.passRate || 0) || b.tFill - a.tFill)
        .slice(0, 30);
      const pxo = (n: number | undefined) => (n === undefined ? '–' : Math.abs(n) >= 1000 ? fmt(n, 2) : Math.abs(n) >= 1 ? fmt(n, 4) : n.toPrecision(5));
      const oppRows = live
        .map((t) => {
          const r = fit.get(t.strategy!)!;
          const p = pk.get(r.key)!;
          const riskUsd = (r.risk / 100) * p.size;
          const dist = Math.abs(t.entry - t.sl);
          const units = dist > 0 ? riskUsd / dist : NaN;
          const fx = /^[A-Z]{6}$/.test(t.symbol.replace(/^(frx|cry|OTC_)/i, '').replace(/_r$/i, '').replace(/[^A-Z]/gi, '').toUpperCase()) && !/BTC|ETH|XAU|XAG/i.test(t.symbol);
          const rr = t.tp !== undefined && dist > 0 ? Math.abs(t.tp - t.entry) / dist : NaN;
          const ph = p.phases[0];
          const needR = ph.target !== null ? (ph.target * 100) / r.risk : NaN;
          const perDay = prPlan.within && Number.isFinite(needR) ? needR / prPlan.within : NaN;
          return `<tr><td><button type="button" class="rp-x" data-show="${esc(`${t.venue}|${t.symbol}`)}" data-at="${t.tFill}" title="Open the Report chart on this setup (its own drawing)">📈 Chart</button></td><td class="l"><b>${esc(t.symbol)}</b><br><small class="rp-ax">${esc(t.venue)}</small></td><td class="l ${t.dir === 1 ? 'rp-pos' : 'rp-neg'}"><b>${t.dir === 1 ? '▲ Long' : '▼ Short'}</b><br><small class="rp-ax">${t.pending ? 'waiting: place the order' : `triggered ${esc(when(t.tFill))}`}</small></td><td>${pxo(t.entry)}</td><td>${pxo(t.sl)}</td><td>${pxo(t.tp)}</td><td>${Number.isFinite(rr) ? `1 : ${fmt(rr, 1)}` : '–'}</td><td>${usd(riskUsd)}<br><small class="rp-ax">${r.risk} % of ${p.size.toLocaleString('en-US')}</small></td><td>${Number.isFinite(units) ? (fx ? `${fmt(units / 100_000, 2)} lots` : `${fmt(units, units >= 100 ? 0 : 3)} units`) : '–'}</td><td class="l"><b>${esc(stratName(t.strategy!))}</b><br>${firmName({ domain: p.domain, name: p.firmName })} <small>${esc(p.program)}</small></td>${pctCell(r.mc.passRate)}<td>${Number.isFinite(needR) ? `${fmt(needR, 1)}R${Number.isFinite(perDay) ? `<br><small class="rp-ax">≈ ${fmt(perDay, 1)}R a day</small>` : ''}` : '–'}</td></tr>`;
        })
        .join('');
      const goal = `${prPlan.within ? `pass within ${prPlan.within} day${prPlan.within > 1 ? 's' : ''}` : 'no time goal'} · ${prPlan.kind === 'all' ? 'all challenge types' : prPlan.kind === 'instant' ? 'instant accounts' : `${prPlan.kind}-step`} · ${prPlan.firm ? esc(propFirms().find((f) => f.id === prPlan.firm)?.name ?? prPlan.firm) : 'all firms'}${prMarket === 'all' ? '' : ` · ${prMarket}`}`;
      out += `<div class="rp-card"><h3>Trade opportunities for your plan · ${goal}</h3>${
        live.length
          ? `<div class="rp-tw"><table class="rp-t"><tr><th></th><th>Market</th><th>Direction</th><th>Entry</th><th>Stop</th><th>Target</th><th>Reward : risk</th><th>Risk</th><th title="Size so that the stop loses the risk amount (check your platform’s contract size)">Size</th><th>Strategy · fits</th><th>Pass chance</th><th title="Profit target of phase 1 in R at this risk; per day for your time goal">Needs</th></tr>${oppRows}</table></div>`
          : '<div class="rp-empty">No waiting or just-triggered setup right now from the strategies that pass your chosen challenges. Run the Report again later (or on more markets) to look for new ones.</div>'
      }<div class="rp-legend">Setups at the last candle of the Report run from the strategies that pass your chosen challenges (best fitting firm per strategy, sized at its risk). 📈 opens the chart with the setup’s own drawing. Signals only — nothing is sent to a broker; check the setup on the live chart before trading. Past results, not financial advice.</div></div>`;
    }
    // Firms and their rules (with the rule watch and your edits)
    const editing = progs.find((p) => p.key === prEdit);
    const list = firms
      .filter((f) => inMarket(f.market))
      .map((f) => {
        const w = watch[f.id];
        const busy = prChecking.has(f.id);
        const chip = busy
          ? '<span class="rp-ax">checking…</span>'
          : !w
            ? '<span class="rp-ax">not checked yet</span>'
            : w.status === 'same'
              ? `<span class="rp-pos">✓ rules page unchanged · ${new Date(w.checkedAt).toLocaleDateString()}</span>`
              : w.status === 'changed'
                ? `<span class="rp-warn">⚠ rules page changed${w.added?.length ? ` · new figures ${esc(w.added.slice(0, 8).join(', '))}` : ''}${w.removed?.length ? ` · gone ${esc(w.removed.slice(0, 8).join(', '))}` : ''}${Object.keys(w.missing ?? {}).length ? ` · not found: ${esc(Object.entries(w.missing!).map(([k, v]) => `${k} ${v.join('/')}`).join('; ').slice(0, 160))}` : ''}</span> <button type="button" class="rp-x" data-prconfirm="${esc(f.id)}" title="I looked at the page; the rules here are right (edit them first if not)">Confirm</button>`
                : `<span class="rp-ax">could not check: ${esc(w.error ?? '')}</span>`;
        const ps = progs
          .filter((p) => p.firmId === f.id)
          .map((p) => `<li>${p.legacy ? '<small class="rp-warn">legacy</small> · ' : ''}${p.instant ? '<b>Instant</b> · ' : ''}${esc(p.program)} · ${esc(p.currency)} ${p.size.toLocaleString('en-US')}${p.edited ? ' <small class="rp-warn">(edited)</small>' : ''}: <small>${esc(rulesShort(p))}</small> <button type="button" class="rp-x" data-predit="${esc(p.key)}">Edit</button></li>`)
          .join('');
        const other = f.other.length ? `<details><summary class="rp-ax">Other rules</summary><small>${f.other.map(([k, v]) => `<div><b>${esc(k)}</b>: ${esc(v)}</div>`).join('')}</small></details>` : '';
        const src = [f.rulesUrl, ...f.sources.filter((u) => u !== f.rulesUrl)].slice(0, 4).map((u, i) => `<a href="#" data-prlink="${esc(u)}">${i ? `source ${i}` : 'rules page'}</a>`).join(' · ');
        return `<div class="rp-firmrow"><div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">${firmName(f)}<small class="rp-ax">${esc(f.market)} · verified ${esc(f.verifiedOn)} · ${esc(f.confidence)} confidence</small>${chip}<button type="button" class="rp-x" data-prcheck="${esc(f.id)}" ${busy || !watchAvailable() ? 'disabled' : ''}>Check now</button></div><ul class="rp-plist2">${ps}</ul>${other}<small>${src}</small></div>`;
      })
      .join('');
    const firmsCard = `<div class="rp-card"><h3>Firms and their rules · ${firms.filter((f) => inMarket(f.market)).length} firms</h3><div class="rp-legend">The rules pages are re-read automatically once a day${watchAvailable() ? '' : ' (desktop app only)'}: when a page’s figures change, the firm is flagged here so you can look, edit the rules if they moved, and confirm. Rules are never changed silently from a web page.</div>${list}</div>`;
    return intro + ctl + err + prog + out + (editing ? editForm(editing) : '') + firmsCard;
  };
  // Auto-pilot simulation (daily re-optimisation): result, settings and its own stop handle.
  let ap: AutoPilot | undefined;
  let apBusy = '';
  let apAc: AbortController | undefined;
  let apLook = 14;
  let apTest = 30;
  let apShare = 1 / 3;
  let apRank: ApRank = 'net';
  let apStick = 0;
  let apRecent = 0;
  let apMinNet = 0;
  let apHold = 1;
  let apGate = false;
  let apCons = 0;
  let apTopK = 1;
  let apLab: ApLab | undefined;
  /** The candidate pool, built once per optimizer run (keyed by its input) and reused by every rule. */
  let apPool: { for: OptInput; pool: ApPool } | undefined;
  let apCmp: ApRuleCompare | undefined;
  interface OptSaved {
    id: string;
    at: number;
    label: string;
    tested: number;
    best: string;
    n: number;
    meanR: number;
    oosMeanR: number;
    robust: boolean;
    dsr: number;
    pbo: number;
    wfe: number;
    settings: Partial<ReportSettings>;
  }
  const OPT_SK = 'trademax.report.opt.v1';
  const optSaved = (): OptSaved[] => {
    try {
      const v = JSON.parse(localStorage.getItem(OPT_SK) ?? '[]') as OptSaved[];
      return Array.isArray(v) ? v : [];
    } catch {
      return [];
    }
  };
  const putOptSaved = (list: OptSaved[]) => {
    try {
      localStorage.setItem(OPT_SK, JSON.stringify(list.slice(-30)));
    } catch {
      /* storage unavailable */
    }
  };
  if (!document.getElementById('rp-opt-style')) {
    const st = document.createElement('style');
    st.id = 'rp-opt-style';
    st.textContent = `
#rpView .rp-osub{display:flex;gap:6px;flex-wrap:wrap;margin:2px 0 12px}
#rpView .rp-osub button{background:var(--panel);border:1px solid var(--border);color:var(--fg,inherit);border-radius:999px;padding:4px 12px;cursor:pointer;font-size:12px}
#rpView .rp-osub button.rp-on{background:var(--accent);color:#1a1205;border-color:var(--accent);font-weight:700}
#rpView .rp-heat td{min-width:54px;text-align:center;font-variant-numeric:tabular-nums}
#rpView .rp-heat th{font-size:10px;max-width:90px;white-space:normal;line-height:1.2}
#rpView .rp-ocards{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:10px}
#rpView .rp-ocard{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:6px}
#rpView .rp-ocard h4{margin:0;font-size:13px;display:flex;justify-content:space-between;gap:6px}
#rpView .rp-gauge{height:6px;border-radius:3px;background:var(--border);overflow:hidden}
#rpView .rp-gauge i{display:block;height:100%}
#rpView .rp-hours{display:flex;align-items:flex-end;gap:2px;height:90px;margin-top:6px}
#rpView .rp-hours div{flex:1;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;font-size:9px;color:var(--muted)}
#rpView .rp-hours i{display:block;width:100%;border-radius:2px 2px 0 0;min-height:1px}
#rpView .rp-oprog{height:4px;background:var(--border);border-radius:2px;overflow:hidden;max-width:420px}
#rpView .rp-oprog i{display:block;height:100%;background:var(--accent);transition:width .2s}`;
    document.head.append(st);
  }
  const memo = <T,>(k: string, f: () => T): T => {
    if (!optCache.has(k)) optCache.set(k, f());
    return optCache.get(k) as T;
  };
  const sName = (id: string) => REPORT_ALL.find((s) => s.id === id)?.name ?? id;
  const howOf = (c: OptCandidate) => (c.mode === 'portfolio' ? 'alone' : c.mode === 'filter' ? 'confirmed by' : c.mode === 'exit' ? 'exits on' : 'confirmed by + exits on');
  const stopTxt = (c: OptCandidate) => (c.stop ? ` · ${stopLabel(c.stop)}` : '');
  const candText = (c: OptCandidate) => (c.mode === 'portfolio' ? sName(c.primary) : `${sName(c.primary)} ${howOf(c)} ${c.secondaries.map(sName).join(c.agree === 'any' ? ' or ' : ' + ')}`) + stopTxt(c);
  const candName = (c: OptCandidate) => {
    const st = c.stop ? ` <small class="rp-ax" title="Stop management">· ${esc(stopLabel(c.stop))}</small>` : '';
    if (c.mode === 'portfolio') return `<b>${esc(sName(c.primary))}</b>${st}`;
    const secs = c.secondaries.map((s) => esc(sName(s))).join(c.agree === 'any' ? ' or ' : ' + ');
    return `<b>${esc(sName(c.primary))}</b> <small class="rp-ax">${howOf(c)}</small> ${secs}${st}`;
  };
  const scopeName = (s: string) => (s === '*' ? 'All markets' : s.includes('|') ? `${s.split('|')[1]} · ${s.split('|')[0]}` : s);
  const ranked = (kind: OptRow['kind'], perScope = Infinity) => (opt ? rankRows(opt.rows, optBy, kind, optMin, perScope, optW) : []);
  const moneyOf = (c: OptCandidate) => {
    const [pa, pb] = optRun ? [optRun.from, optRun.to] : reportPeriod(S);
    return memo(`$|${c.key}|${JSON.stringify(opts())}`, () => {
      const sim = simulate(candidateTrades(optIn!, c), opts(), pa);
      return { k: kpis(sim, pa, pb), sim };
    });
  };
  const robustMark = (r: OptStats) => (r.robust ? '<span class="rp-pos" title="Still made money in the last 30 % of the period">✓</span>' : '<span class="rp-ax" title="Did not hold up in the last 30 % of the period">–</span>');
  /** Remember a row for its buttons (data-apply / data-optfocus = index). */
  const reg = (r: OptRow) => {
    optShown.push(r);
    return optShown.length - 1;
  };
  const rowActions = (r: OptRow) => {
    const idx = reg(r);
    return `<td style="white-space:nowrap"><button type="button" class="rp-x" data-optfocus="${idx}" title="Inspect: sessions, hours and how sensitive it is to the window and agree rule">🔬</button> <button type="button" class="rp-x" data-apply="${idx}" title="Put this on the Report tab and run the full report">Apply ▶</button></td>`;
  };
  const OPT_HEAD = '<th>Trades</th><th>Win</th><th>Avg R</th><th>PF</th><th title="Per-trade Sharpe (avg R ÷ sd)">Sharpe</th><th title="Largest fall of cumulative R">Max DD</th><th>Total R</th>';
  const OPT_TAIL = '<th title="Average R in the last 30 % of the period (trades)">Later 30 %</th><th>Robust</th><th></th>';
  const statCells = (r: OptStats) =>
    `<td>${r.n}</td><td>${fmt(r.winRate, 0)} %</td><td class="${tone(r.meanR)}">${fR(r.meanR)}</td><td>${fmt(r.pf)}</td><td>${fmt(r.sharpe)}</td><td>${fmt(r.maxDdR, 1)}R</td><td class="${tone(r.sumR)}">${fR(r.sumR)}</td>`;
  const oosCells = (r: OptStats) => `<td class="${tone(r.oosMeanR)}">${r.oosN ? `${fR(r.oosMeanR)} <small class="rp-ax">${r.oosN}</small>` : '–'}</td><td>${robustMark(r)}</td>`;
  const gauge = (v: number, good: boolean, warn: boolean) => `<div class="rp-gauge"><i style="width:${Math.max(2, Math.min(100, v * 100)).toFixed(0)}%;background:${good ? '#3fcf97' : warn ? '#e8b04a' : '#f07a72'}"></i></div>`;

  /** Over-fitting checks and walk-forward for the current ranking (cached). */
  const optChecks = (best: OptRow) => ({
    of: memo(`of|${best.cand.key}|${optMin}`, () => overfit(opt!, best.cand.key, { minTrades: optMin })),
    wf: memo(`wf|${optFolds}|${optAnchored}|${optBy}|${optMin}`, () => walkForward(opt!, { folds: optFolds, anchored: optAnchored, by: optBy, minTrades: optMin })),
  });
  const verdictOf = (of: Overfit, wf: WalkForward) => {
    const pboOk = !Number.isFinite(of.pbo) || of.pbo <= 0.2;
    if (of.dsr >= 0.95 && pboOk && wf.efficiency >= 0.5) return ['rp-pos', 'Strong: survives the deflation for the search, low over-fitting probability, and walk-forward kept most of its edge.'];
    if (of.dsr >= 0.8 && (!Number.isFinite(of.pbo) || of.pbo <= 0.5) && wf.efficiency > 0) return ['rp-warn', 'Fair: some edge survives the checks, but size it down and keep testing forward.'];
    return ['rp-neg', 'Weak: after allowing for how many setups were tried, this looks more like luck than edge. Test longer or on more markets before trading it.'];
  };

  /**
   * The optimizer's test setup (period, data, account, sizing) and what that account did with the best setup, plus a
   * risk that keeps its worst losing streak inside a 20 % drawdown.
   */
  const setupCard = (R: Run, k: Kpis): string => {
    const days = Math.max(1, Math.round((R.to - R.from) / DAY));
    const cell = (l: string, v: string, sub = '') => `<div><span class="rp-ax" style="font-size:11px">${l}</span><br><b>${v}</b>${sub ? `<br><small class="rp-ax">${sub}</small>` : ''}</div>`;
    const riskUsd = S.sizing === 'fixed' ? S.risk : S.sizing === 'percent' ? (S.balance * S.risk) / 100 : NaN;
    const streak = Math.max(1, k.maxLossStreak);
    const safeUsd = (S.balance * 0.2) / Math.max(streak + 2, 6);
    const grid = (cells: string[]) => `<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px 16px;margin:6px 0 10px">${cells.join('')}</div>`;
    return `<div class="rp-card" style="margin:10px 0"><h3>Account &amp; test setup</h3>
      ${grid([
        cell('Period', `${dayStr(R.from)} → ${dayStr(R.to - 1)}`, `${days} days`),
        cell('Timeframe', tfName(R.cov[0]?.tf ?? optTf())),
        cell('Feeds', esc(S.feeds.map(feedLabel).join(' + ') || '–')),
        cell('Markets', `${opt?.markets ?? R.total}`, `${R.cov.filter((c) => c.err).length} failed downloads`),
        cell('Confirm / exit window', `± ${S.comboH} h`),
        cell('Account balance', usd(S.balance)),
        cell('Risk per trade', esc(sizingText()), Number.isFinite(riskUsd) ? `${pct((riskUsd / S.balance) * 100)} of the balance` : ''),
        cell('Max open trades', S.maxOpen > 0 ? String(S.maxOpen) : 'no limit', S.maxOpen > 0 ? `${k.skippedCap} trades skipped by the cap` : 'every signal is taken'),
        cell('Costs per trade', S.cost > 0 ? usd(S.cost) : '<span class="rp-warn">$0 — no spread</span>', S.cost > 0 ? '' : 'real fills pay the spread: set Costs on the Report tab'),
      ])}
      <h3 style="margin-top:4px">The best setup with this account</h3>
      ${grid([
        cell('Ending balance', `<span class="${tone(k.net)}">${usd(k.end)}</span>`, `${pct(k.returnPct, true)} in ${days} days`),
        cell('Per trade', `<span class="${tone(k.expectancyUsd)}">${usd(k.expectancyUsd, true)}</span>`, `avg win ${usd(k.avgWinUsd)} · avg loss ${usd(k.avgLossUsd)}`),
        cell('Max drawdown', `<span class="rp-neg">${usd(-Math.abs(k.maxDdUsd))}</span>`, `${pct(k.maxDdPct)} of the peak`),
        cell('Worst losing streak', `${k.maxLossStreak} in a row`, Number.isFinite(riskUsd) ? `= ${usd(-k.maxLossStreak * riskUsd)} at this risk` : ''),
        cell('Profit factor · Sharpe', `${fmt(k.profitFactor)} · ${fmt(k.sharpe)}`),
        cell('Kelly', `${pct(k.kellyPct)}`, 'use a quarter of it at most'),
        cell('Trades a day', fmt(k.tradesPerDay, 1), `${k.trades} trades`),
        cell('Largest win · loss', `${usd(k.largestWin, true)} · ${usd(k.largestLoss, true)}`),
        cell('Suggested risk', usd(safeUsd), `keeps a ${streak + 2}-loss run under a 20 % drawdown (${pct((safeUsd / S.balance) * 100)} a trade)`),
      ])}${k.ruinAt ? `<div class="rp-verdict rp-warn">This account ran out of money on ${esc(when(k.ruinAt))} with this risk: lower the risk or cap open trades.</div>` : ''}${S.maxOpen === 0 && k.maxOpen > 3 ? `<div class="rp-verdict rp-warn">Up to ${k.maxOpen} trades were open at once with no cap, so the $ figures assume ${usd(Number.isFinite(riskUsd) ? riskUsd * k.maxOpen : NaN)} at risk together. Set Max open on the Report tab for a realistic account result.</div>` : ''}
    </div>`;
  };

  /** Auto-pilot: re-optimise every 24 h on the look-back only, trade the low-drawdown pick with the highest net R. */
  const runPilot = async () => {
    if (!optIn || apBusy) return;
    const ac2 = new AbortController();
    apAc = ac2;
    apBusy = '0/1';
    render(false);
    let t0 = performance.now();
    try {
      if (apPool?.for !== optIn) {
        const g = apPoolSteps(optIn);
        for (;;) {
          if (ac2.signal.aborted) throw new DOMException('stopped', 'AbortError');
          const x = g.next();
          if (x.done) {
            apPool = { for: optIn, pool: x.value };
            apCmp = undefined;
            break;
          }
          if (performance.now() - t0 > 30) {
            apBusy = `${x.value.done}/${x.value.total}`;
            render(false);
            await new Promise((r) => setTimeout(r, 0));
            t0 = performance.now();
          }
        }
      }
      ap = apSimulate(apPool.pool, apRule());
    } catch (e) {
      if ((e as Error)?.name !== 'AbortError') console.error('Auto-pilot failed', e);
    }
    apBusy = '';
    render(true);
  };
  /** The rule set on the Auto-pilot controls. */
  const apRule = () => ({ lookbackDays: apLook, testDays: apTest, minTrades: Math.max(3, Math.round(optMin / 2)), ddShare: apShare, rank: apRank, stick: apStick, recentDays: apRecent, minNetR: apMinNet, holdDays: apHold, edgeGate: apGate, consistency: apCons, topK: apTopK });
  /** Honest rule finder: every rule over a tune month, then the unseen check month; chosen on the tune month only. */
  const findRule = async () => {
    if (!optIn || apBusy) return;
    if (apPool?.for !== optIn) await runPilot();
    if (!apPool) return;
    apBusy = 'rules';
    render(false);
    await new Promise((r) => setTimeout(r, 30));
    try {
      apCmp = compareApRules(apPool.pool, { lookbackDays: apLook, minTrades: Math.max(3, Math.round(optMin / 2)) }, Math.max(7, Math.min(30, apTest)));
    } catch (e) {
      console.error('Rule finder failed', e);
    }
    apBusy = '';
    render(false);
  };
  const useRule = (r: ApRuleCompare['chosen']) => {
    apShare = r.rule.ddShare ?? 1 / 3;
    apRank = r.rule.rank ?? 'net';
    apStick = r.rule.stick ?? 0;
    apRecent = r.rule.recentDays ?? 0;
    apMinNet = r.rule.minNetR ?? 0;
    if (apPool) ap = apSimulate(apPool.pool, apRule());
    render(true);
  };
  /** Method lab: every pick method in consecutive 30-day blocks (out of sample), plus the honest meta choice. */
  const runLab = async () => {
    if (!optIn || apBusy) return;
    if (apPool?.for !== optIn) await runPilot();
    if (!apPool) return;
    apBusy = 'lab';
    render(false);
    await new Promise((r) => setTimeout(r, 30));
    try {
      apLab = apMethodLab(apPool.pool, { lookbackDays: apLook, minTrades: Math.max(3, Math.round(optMin / 2)) }, AP_METHODS, 30);
    } catch (e) {
      console.error('Method lab failed', e);
    }
    apBusy = '';
    render(false);
  };
  const useMethod = (i: number) => {
    const r = apLab?.rows[i]?.rule;
    if (!r) return;
    apHold = r.holdDays ?? 1;
    apRank = r.rank ?? 'net';
    apShare = r.ddShare ?? 1 / 3;
    apGate = !!r.edgeGate;
    apCons = r.consistency ?? 0;
    apTopK = r.topK ?? 1;
    apMinNet = r.minNetR && r.minNetR < 1e6 ? r.minNetR : 0;
    apStick = r.stick ?? 0;
    apRecent = r.recentDays ?? 0;
    if (apPool) ap = apSimulate(apPool.pool, { ...apRule(), testDays: 100_000 });
    apTest = 365;
    render(true);
  };
  const labView = (): string => {
    if (!apLab) return '';
    const L = apLab;
    const riskUsd = S.sizing === 'fixed' ? S.risk : S.sizing === 'percent' ? (S.balance * S.risk) / 100 : NaN;
    const money = (r: number) => (Number.isFinite(riskUsd) ? `<br><small class="rp-ax">≈ ${usd(r * riskUsd, true)}</small>` : '');
    const months = L.blockStarts.map((t) => new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }));
    if (!L.blockStarts.length) return '<div class="rp-verdict rp-warn">The method lab needs at least one 30-day block after the look-back: pick a 3M, 6M or 1Y period on the Report tab and run the optimizer again.</div>';
    const byTotal = [...L.rows].sort((a, b) => b.sumR - a.sumR);
    const bestTotal = byTotal[0];
    const never = L.rows.find((r) => /Never/.test(r.label));
    const beatsNever = L.rows.filter((r) => r.sumR > 0.5 && !/Never/.test(r.label));
    const rows = L.rows
      .map((r, i) => `<tr${r === bestTotal ? ' style="background:color-mix(in srgb,var(--accent) 10%,transparent)"' : ''}><td class="l">${esc(r.label)}</td>${r.blocks.map((b) => `<td class="${tone(b)}">${fR(b)}</td>`).join('')}<td class="${tone(r.sumR)}"><b>${fR(r.sumR)}</b>${money(r.sumR)}</td><td>${fmt(r.posShare * 100, 0)} %</td><td class="${tone(r.worst)}">${fR(r.worst)}</td><td>${fmt(r.ddR, 1)}R</td><td>${r.n}</td><td>${/Never/.test(r.label) ? '' : `<button type="button" class="rp-x" data-aplab="${i}" title="Set the Auto-pilot to this method and show its simulation">Use</button>`}</td></tr>`)
      .join('');
    const meta = L.meta.blocks.length
      ? `<tr style="border-top:2px solid var(--line,#444)"><td class="l"><b>Meta: last months' best method, next month</b><br><small class="rp-ax">${L.meta.picks.map((p, j) => `${months[j + 1]}: ${esc(p)}`).join(' · ')}</small></td><td>–</td>${L.meta.blocks.map((b) => `<td class="${tone(b)}">${fR(b)}</td>`).join('')}<td class="${tone(L.meta.sumR)}"><b>${fR(L.meta.sumR)}</b>${money(L.meta.sumR)}</td><td>${fmt(L.meta.posShare * 100, 0)} %</td><td colspan="4"></td></tr>`
      : '';
    const verdict = !beatsNever.length
      ? `<b class="rp-warn">No pick method beat “never trade” on these markets and dates.</b> The strategies have no edge here that a picking rule can find — try other markets (forex, metals, crypto) or a longer period.`
      : L.meta.blocks.length && L.meta.sumR <= 0
        ? `<b class="rp-warn">Some methods ended up, but choosing between them month by month did not (meta ${fR(L.meta.sumR)}).</b> The winner in this table is likely luck; trust a method only if it is up in most months and the meta row is positive too.`
        : `<b class="rp-pos">${esc(bestTotal.label)} led (${fR(bestTotal.sumR)}, up in ${fmt(bestTotal.posShare * 100, 0)} % of months)</b> and choosing month by month held up (meta ${fR(L.meta.sumR)}). Use it on demo first; re-check on new months before risking money.`;
    return `<div class="rp-card" style="margin-top:10px"><h3>🧪 Method lab — which way of picking works</h3>
      <div class="rp-verdict">Every method re-picks on its own schedule from the last ${apLook} days only and trades out of sample; the results are cut into 30-day blocks. A method that is good, not lucky, is up in most months with a small worst month. The meta row picks, before each month, the method that did best in the months before it — that is the honest answer to “which method should I use?”.</div>
      <div class="rp-verdict">${verdict}${never ? '' : ''}</div>
      <div class="rp-tw"><table class="rp-t"><tr><th class="l">Method</th>${months.map((m) => `<th>${m}</th>`).join('')}<th>Total</th><th>Months up</th><th>Worst month</th><th>Max DD</th><th>Trades</th><th></th></tr>${rows}${meta}</table></div></div>`;
  };
  const rulesView = (): string => {
    if (!apCmp) return '';
    const c = apCmp;
    const riskUsd = S.sizing === 'fixed' ? S.risk : S.sizing === 'percent' ? (S.balance * S.risk) / 100 : NaN;
    const money = (r: number) => (Number.isFinite(riskUsd) ? ` <small class="rp-ax">≈ ${usd(r * riskUsd, true)}</small>` : '');
    const cellR = (x: { sumR: number; ddR: number; n: number }) => `<span class="${tone(x.sumR)}">${fR(x.sumR)}</span>${money(x.sumR)}<br><small class="rp-ax">max DD ${fmt(x.ddR, 1)}R · ${x.n} trades</small>`;
    const span = (a: number, b: number) => `${dayStr(a)} → ${dayStr(b - 1)}`;
    const better = c.chosen.check.sumR > c.baseline.check.sumR;
    const top = c.rows.slice(0, 12);
    return `<div class="rp-card" style="margin-top:10px"><h3>Best pick rule — chosen honestly</h3>
      <div class="rp-verdict">${AP_RULES.length} rules were run over the <b>tune month</b> (${span(c.tuneFrom, c.checkFrom)}); the one with the highest net there was then run on the <b>check month</b> (${span(c.checkFrom, c.to)}), which played no part in choosing it. The check month is the honest number.</div>
      <div class="rp-tiles">
        <div class="rp-tile" style="grid-column:span 2"><span>Chosen rule</span><b style="font-size:13px">${esc(c.chosen.label)}</b><small>tune ${fR(c.chosen.tune.sumR)} → <b class="${tone(c.chosen.check.sumR)}">check ${fR(c.chosen.check.sumR)}</b>${money(c.chosen.check.sumR)}</small></div>
        <div class="rp-tile" style="grid-column:span 2"><span>Today’s rule (for comparison)</span><b style="font-size:13px">lowest-DD third · highest net</b><small>tune ${fR(c.baseline.tune.sumR)} → <b class="${tone(c.baseline.check.sumR)}">check ${fR(c.baseline.check.sumR)}</b>${money(c.baseline.check.sumR)}</small></div>
        <div class="rp-tile"><span>Verdict</span><b class="${better ? 'rp-pos' : 'rp-warn'}">${better ? 'Better on unseen days' : 'Not better on unseen days'}</b><small>${better ? 'the improvement held on the check month' : 'the tune-month gain did not carry over: keep today’s rule'}</small></div>
      </div>
      <div class="rp-verdict"><button type="button" class="rp-btn" data-act="ap-use">Use the chosen rule ▶</button> <span class="rp-ax">Sets the controls above and re-runs the simulation with it.</span></div>
      <div class="rp-tw"><table class="rp-t"><tr><th class="l">Rule (best tune-month first)</th><th>Tune month</th><th>Check month (unseen)</th></tr>${top.map((r) => `<tr><td class="l">${esc(r.label)}</td><td>${cellR(r.tune)}</td><td>${cellR(r.check)}</td></tr>`).join('')}</table></div>
      <div class="rp-verdict rp-ax">Picking the rule with the best check month instead would be tuning on the answer, so the table is sorted by the tune month only.</div></div>`;
  };
  const pilotView = (): string => {
    const sel = (act: string, cur: number, list: Array<[number, string]>) => `<select data-act="${act}">${list.map(([v, l]) => `<option value="${v}" ${Math.abs(cur - v) < 1e-9 ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
    const controls = `<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin:6px 0 10px">
      ${apBusy ? '<button type="button" class="rp-btn" data-act="ap-stop">■ Stop</button>' : `<button type="button" class="rp-btn" data-act="ap-run">🤖 ${ap ? 'Run the simulation again' : 'Run the auto-pilot simulation'}</button>`}
      <label class="rp-ax" style="font-size:12px" title="How often the optimizer re-picks; the pick is held in between">Re-pick every ${sel('ap-hold', apHold, [[1, 'day'], [7, 'week'], [30, 'month']])}</label>
      <label class="rp-ax" style="font-size:12px" title="History each pick is chosen from">Look back ${sel('ap-look', apLook, [[7, '7 days'], [14, '14 days'], [21, '21 days'], [30, '30 days']])}</label>
      <label class="rp-ax" style="font-size:12px" title="Days simulated at the end of the period">Simulate ${sel('ap-test', apTest, [[7, 'last 7 days'], [14, 'last 14 days'], [30, 'last 30 days'], [60, 'last 60 days']])}</label>
      <label class="rp-ax" style="font-size:12px" title="Low drawdown: the share of profitable candidates with the smallest max drawdown; the pick is the highest net profit among them">Low drawdown ${sel('ap-share', apShare, [[0.25, 'lowest quarter'], [1 / 3, 'lowest third'], [0.5, 'lowest half'], [1, 'any (net only)']])}</label>
      <label class="rp-ax" style="font-size:12px" title="How the low-drawdown ones are ranked">Rank by <select data-act="ap-rank">${([['net', 'highest net'], ['netDd', 'net ÷ drawdown'], ['score', 'score'], ['lcb', 'shrunk (LCB)']] as Array<[ApRank, string]>).map(([v, l]) => `<option value="${v}" ${apRank === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <label class="rp-ax" style="font-size:12px" title="Keep yesterday's pick while it still qualifies and ranks within this much of the best (fewer switches)">Stick ${sel('ap-stick', apStick, [[0, 'off'], [0.1, '10 %'], [0.25, '25 %'], [0.5, '50 %']])}</label>
      <label class="rp-ax" style="font-size:12px" title="The pick must also have made money over the last days of the look-back">Recent form ${sel('ap-recent', apRecent, [[0, 'off'], [2, 'up 2 days'], [3, 'up 3 days'], [5, 'up 5 days']])}</label>
      <label class="rp-ax" style="font-size:12px" title="Stay flat when even the pick made less than this in the look-back">Skip weak days ${sel('ap-minnet', apMinNet, [[0, 'off'], [3, '< +3R'], [5, '< +5R'], [10, '< +10R']])}</label>
      <label class="rp-ax" style="font-size:12px" title="Stay flat unless the pick's lower confidence bound is above 0 (its edge does not look like luck)"><input type="checkbox" data-act="ap-gate" ${apGate ? 'checked' : ''}> only real-looking edges</label>
      <label class="rp-ax" style="font-size:12px" title="The pick must have made money in each part of the look-back">Consistent ${sel('ap-cons', apCons, [[0, 'off'], [2, 'both halves'], [3, 'all 3 thirds']])}</label>
      <label class="rp-ax" style="font-size:12px" title="Trade several picks at once, the risk split between them (the live engine trades the first pick)">Picks at once ${sel('ap-topk', apTopK, [[1, '1'], [3, '3'], [5, '5']])}</label>
      ${apBusy ? '' : `<button type="button" class="rp-x" data-act="ap-lab" title="Compare ${AP_METHODS.length} pick methods month by month (out of sample) and choose honestly">🧪 Method lab</button>`}
      ${apBusy ? '' : `<button type="button" class="rp-x" data-act="ap-find" title="Run ${AP_RULES.length} pick rules on a tune month, choose the best there, and show how it did on the unseen month after">🔎 Find the best rule (honest)</button>`}
    </div>`;
    const shareName = apShare >= 1 ? 'all' : apShare === 0.5 ? 'half' : apShare === 0.25 ? 'quarter' : 'third';
    const intro = `<div class="rp-verdict">What an auto-trader would have done: at <b>00:00 UTC every ${apHold === 30 ? 'month (30 days)' : apHold === 7 ? 'week' : 'day'}</b> it re-runs the optimizer on the <b>last ${apLook} days only</b>, keeps the profitable setups with enough trades, takes the <b>${shareName} with the lowest max drawdown</b>, picks the one with the <b>${apRank === 'net' ? 'highest net profit' : apRank === 'netDd' ? 'highest net ÷ drawdown' : 'best score'}</b>${apStick ? ` (keeping yesterday’s pick within ${fmt(apStick * 100, 0)} %)` : ''}${apRecent ? `, only if it is up over the last ${apRecent} days` : ''}${apMinNet ? `, and stays flat when that is under +${apMinNet}R` : ''} and trades only its entries that day (each held to its own exit). Every pick uses data from before its day only. Costs: ${S.cost > 0 ? usd(S.cost) : '<span class="rp-warn">$0 — set Costs on the Report tab for spread</span>'} a trade.</div>`;
    if (apBusy === 'lab') return controls + `<div class="rp-verdict">Running ${AP_METHODS.length} pick methods month by month…</div><div class="rp-oprog"><i style="width:60%"></i></div>`;
    if (apBusy === 'rules') return controls + `<div class="rp-verdict">Comparing ${AP_RULES.length} pick rules on the tune month and the unseen check month…</div><div class="rp-oprog"><i style="width:60%"></i></div>`;
    if (apBusy) {
      const [d, t] = apBusy.split('/').map(Number);
      return controls + intro + `<div class="rp-verdict">Building the daily candidates… ${d} of ${t}</div><div class="rp-oprog"><i style="width:${t ? (d / t) * 100 : 3}%"></i></div>`;
    }
    if (!ap) return controls + intro + '<div class="rp-empty">Press 🤖 Run the auto-pilot simulation. Tip: a 3-month period gives a full 30-day simulation after the look-back.</div>';
    const res = ap;
    const sim = simulate(res.trades, opts(), res.from);
    const k = kpis(sim, res.from, res.to);
    const wk0 = Math.max(res.from, res.to - 7 * DAY);
    const sim7 = simulate(res.trades.filter((t) => t.tFill >= wk0), opts(), wk0);
    const k7 = kpis(sim7, wk0, res.to);
    const nDays = res.days.length;
    const traded = res.days.filter((d) => d.trades.length).length;
    const tile = (l: string, kk: Kpis, days: number) => `<div class="rp-tile" style="grid-column:span 2"><span>${l}</span><b class="${tone(kk.net)}">${usd(kk.net, true)}</b><small>${pct(kk.returnPct, true)} · max DD ${usd(-Math.abs(kk.maxDdUsd))} (${pct(kk.maxDdPct)}) · ${kk.trades} trades · ${fmt(kk.winRate, 0)} % win · ${fmt(days, 0)} days</small></div>`;
    const tiles = `<div class="rp-tiles">${tile('Last 7 days', k7, Math.min(7, nDays))}${tile(`Whole simulation (${nDays} days)`, k, nDays)}
      <div class="rp-tile"><span>Ending balance</span><b>${usd(k.end)}</b><small>from ${usd(S.balance)}</small></div>
      <div class="rp-tile"><span>Days traded</span><b>${traded} / ${nDays}</b><small>${nDays - traded} days with no qualifying setup</small></div>
      <div class="rp-tile"><span>Candidates tested daily</span><b>${res.tested}</b><small>look-back ${res.lookbackDays} days</small></div>
      <div class="rp-tile"><span>Worst losing streak</span><b>${k.maxLossStreak}</b><small>Kelly ${pct(k.kellyPct)}</small></div></div>`;
    const curve = lineChart([{ pts: [...sim.curve, [res.to, sim.end] as [number, number]], color: k.net >= 0 ? '#3fcf97' : '#f07a72', step: true }], res.from, res.to, { base: S.balance, area: true, yFmt: (v) => `$${fmt(v, 0)}`, names: ['Balance'] });
    // Day rows: the pick, its look-back stats, and that day's result from the account simulation.
    const byDay = new Map<number, { n: number; r: number; pnl: number; bal: number }>();
    for (const t of sim.taken) {
      const d = Math.floor(t.tFill / DAY) * DAY;
      const x = byDay.get(d) ?? { n: 0, r: 0, pnl: 0, bal: 0 };
      x.n++;
      x.r += t.rNet;
      x.pnl += t.pnl;
      x.bal = t.balAfter;
      byDay.set(d, x);
    }
    let bal = S.balance;
    const rows = res.days
      .map((d) => {
        const x = byDay.get(d.day);
        if (x) bal = x.bal;
        const dayName = new Date(d.day).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
        return `<tr><td>${esc(dayName)}</td><td class="l">${d.cand ? candName(d.cand) : '<span class="rp-ax">no setup qualified — flat</span>'}</td><td>${d.cand ? fR(d.isSumR) : '–'}</td><td>${d.cand ? `${fmt(d.isMaxDdR, 1)}R` : '–'}</td><td>${d.cand ? d.isN : '–'}</td><td>${d.eligible}</td><td>${x?.n ?? 0}</td><td class="${tone(x?.r ?? 0)}">${x ? fR(x.r) : '–'}</td><td class="${tone(x?.pnl ?? 0)}">${x ? usd(x.pnl, true) : '–'}</td><td>${usd(bal)}</td></tr>`;
      })
      .join('');
    const table = `<div class="rp-card"><h3>Day by day</h3><div class="rp-tw" style="max-height:none"><table class="rp-t"><tr><th>Day (UTC)</th><th class="l">Pick for the day</th><th>Look-back net</th><th>Look-back max DD</th><th>Look-back trades</th><th>Qualified</th><th>Trades</th><th>Day R</th><th>Day P&amp;L</th><th>Balance</th></tr>${rows}</table></div></div>`;
    const caveat = `<div class="rp-verdict rp-ax">A simulation is not a promise: real fills pay spread and slippage, and a pick that worked on the last ${apLook} days can stop working. Run it on demo first, at small size, with Max open and Costs set.</div>`;
    return controls + intro + tiles + labView() + rulesView() + `<div class="rp-card"><h3>Account balance</h3>${curve}</div>` + table + caveat;
  };

  const optView = (): string => {
    optShown = [];
    const R = optRun;
    const [pa, pb] = R ? [R.from, R.to] : reportPeriod(S);
    const scope = R
      ? `Searched: ${esc(R.label.replace(/^Optimizer · /, ''))} · ${R.total} markets · ${tfName(R.cov[0]?.tf ?? optTf())}`
      : `${S.feeds.map(feedLabel).join(' + ') || 'no feed'} · ${esc($<HTMLSelectElement>('rpMarkets').selectedOptions[0]?.textContent ?? S.markets)} · ${tfName(optTf())} · ${dayStr(pa)} → ${dayStr(pb - 1)}`;
    const busy = !!R?.running || !!optBusy;
    const wIn = (k: keyof RankWeights, l: string) => `<label class="rp-ax" style="font-size:11px">${l} <input type="number" data-act="opt-w" data-w="${k}" min="0" max="5" step="0.5" value="${optW[k]}" style="width:46px"></label>`;
    const ctl = `<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:8px">
      ${busy ? '<button type="button" class="rp-btn" data-act="opt-stop">■ Stop</button>' : `<button type="button" class="rp-btn" data-act="opt-run">🏆 ${opt ? 'Run the optimizer again' : 'Run the optimizer'}</button>`}
      <label class="rp-ax" style="font-size:12px">Rank by <select data-act="opt-by">${RANK_BY.map(([v, l]) => `<option value="${v}" ${optBy === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <label class="rp-ax" style="font-size:12px" title="Also try breakeven and trailing stops (${STOP_GRID.length} rules + the Report tab's own) on the best candidates; each rule competes as its own candidate and is counted in the overfitting checks"><input type="checkbox" data-act="opt-stops" ${optStops ? 'checked' : ''}> test breakeven / trailing</label>
      <label class="rp-ax" style="font-size:12px">Min trades <input type="number" data-act="opt-min" min="3" max="200" step="1" value="${optMin}" style="width:56px"></label>
      <label class="rp-ax" style="font-size:12px" title="Walk-forward: the period is cut into folds + 1 parts; each fold picks the best on its in-sample part and trades it on the next">Walk-forward <select data-act="opt-folds">${[3, 4, 5, 6, 8].map((f) => `<option value="${f}" ${optFolds === f ? 'selected' : ''}>${f} folds</option>`).join('')}</select></label>
      <label class="rp-ax" style="font-size:12px" title="Anchored: every in-sample window starts at the beginning of the period; rolling: only the part before"><input type="checkbox" data-act="opt-anch" ${optAnchored ? 'checked' : ''}> anchored</label>
      ${opt ? '<button type="button" class="rp-x" data-act="opt-xlsx" title="All optimizer tables as an Excel workbook">⬇ Excel</button><button type="button" class="rp-x" data-act="opt-csv" title="The overall ranking as CSV">⬇ CSV</button><button type="button" class="rp-x" data-act="opt-save" title="Keep this optimizer result to compare later">💾 Save</button>' : ''}
    </div>${optBy === 'blend' ? `<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:8px"><span class="rp-ax" style="font-size:12px">Blend weights:</span>${wIn('edge', 'Edge (avg R)')}${wIn('drawdown', 'Low drawdown')}${wIn('trades', 'More trades')}${wIn('oos', 'Out of sample')}</div>` : ''}
    <div class="rp-ax" style="font-size:12px;margin-bottom:10px">${scope}${R ? '' : ` · uses the feeds, markets, timeframe, period, window (±${S.comboH} h) and account on the Report tab`}</div>`;
    const subs: Array<[OptSub, string]> = [
      ['rank', '🏆 Rankings'],
      ['robust', '🧪 Robustness'],
      ['portfolio', '💼 Portfolio'],
      ['winner', '🔬 Winner'],
      ['assets', '📍 Per asset'],
      ['pilot', '🤖 Auto-pilot'],
      ['params', '🎛 Parameters'],
      ['prop', '🏆 Prop firms'],
      // Web build: LIVE routes only to the user's own Alpaca account (Trade → Your Alpaca account); paper everywhere.
      ['trade', `⚡ Auto-trade${atUi.engine.st.enabled ? (atUi.engine.armed ? ' · LIVE' : ' · paper') : ''}`],
      ['saved', `💾 Saved${optSaved().length ? ` (${optSaved().length})` : ''}`],
    ];
    const subNav = `<div class="rp-osub">${subs.map(([k, l]) => `<button type="button" data-optsub="${k}" class="${optSub === k ? 'rp-on' : ''}">${l}</button>`).join('')}</div>`;
    const intro = `<div class="rp-verdict">The optimizer backtests <b>every strategy</b> on these feeds and markets. It then tries the best primaries with <b>each secondary</b> (confirm, exit or both) and with <b>pairs</b> of their best secondaries, and ranks them overall, per feed and per asset. Then it checks the winners for <b>over-fitting</b>: a deflated Sharpe ratio for the number of setups tried, the probability of backtest over-fitting (CSCV), and a walk-forward re-pick. It also builds a <b>portfolio</b> of low-correlated strategy × asset legs. ✓ robust means a setup still made money in the last 30 % of the period.</div>`;
    if (optSub === 'params') return subNav + paramsView();
    if (optSub === 'prop') return subNav + propView();
    if (optSub === 'trade') return ctl + subNav + atUi.view();
    if (optSub === 'saved') return ctl + subNav + savedOptView();
    if (optSub === 'pilot' && R && !R.running && optIn) return ctl + subNav + pilotView();
    if (!R) return ctl + subNav + intro + '<div class="rp-empty">Press 🏆 Run the optimizer (or Optimize on the Report tab). ⚡ Auto-trade runs its own daily optimisation and needs no run here.</div>';
    if (R.running) return `${ctl}${subNav}<div class="rp-verdict">Backtesting ${R.strategies.length} strategies: ${R.done} of ${R.total} downloads…</div><div class="rp-oprog"><i style="width:${R.total ? (R.done / R.total) * 100 : 0}%"></i></div>`;
    if (!opt && !optBusy) return `${ctl}${subNav}<div class="rp-verdict rp-warn">${R.notes.map(esc).join('<br>') || 'The optimizer was stopped.'}</div>`;
    if (optBusy === 'searching' || !opt || !optIn) {
      const [d, t] = optStep.split('/').map(Number);
      return `${ctl}<div class="rp-verdict">Searching single strategies and combinations… ${optStep ? `${d} of ${t} steps` : ''}</div><div class="rp-oprog"><i style="width:${t ? (d / t) * 100 : 3}%"></i></div>`;
    }
    const notes = R.notes.length ? `<div class="rp-verdict rp-warn">${R.notes.map(esc).join('<br>')}</div>` : '';
    const all = ranked('all');
    if (!all.length) return `${ctl}${notes}<div class="rp-verdict rp-warn">No strategy or combination had ${optMin} trades in this period (${R.trades.length} strategy trades on ${opt.markets} markets). Lower Min trades, or pick a longer period, more markets or a shorter timeframe.</div>`;
    const best = all[0];
    // optShown[0] is the best row ("Apply the best"); the tables' rows follow.
    optShown = [best];
    const bk = moneyOf(best.cand).k;
    const { of, wf } = optChecks(best);
    const [vTone, vText] = verdictOf(of, wf);
    const tiles = `<div class="rp-tiles">
      <div class="rp-tile" style="grid-column:span 2"><span>🏆 Best overall · ${esc(RANK_BY.find(([v]) => v === optBy)?.[1] ?? '')}</span><b style="font-size:14px">${candName(best.cand)}</b><small>${best.n} trades · ${fmt(best.winRate, 0)} % win · ${fR(best.meanR)} a trade · PF ${fmt(best.pf)} · Sharpe ${fmt(best.sharpe)}</small></div>
      <div class="rp-tile"><span>Net with your account</span><b class="${tone(bk.net)}">${usd(bk.net, true)}</b><small>${pct(bk.returnPct, true)} · max DD ${pct(bk.maxDdPct)}</small></div>
      <div class="rp-tile"><span>Later 30 % (out of sample)</span><b class="${tone(best.oosMeanR)}">${best.oosN ? fR(best.oosMeanR) : '–'}</b><small>${best.oosN} trades · ${best.robust ? 'held up ✓' : 'did not hold up'}</small></div>
      <div class="rp-tile rp-go" data-optsub="robust" style="cursor:pointer" title="Open the robustness checks"><span>Deflated Sharpe</span><b class="${of.dsr >= 0.95 ? 'rp-pos' : of.dsr >= 0.8 ? 'rp-warn' : 'rp-neg'}">${fmt(of.dsr * 100, 0)} %</b>${gauge(of.dsr, of.dsr >= 0.95, of.dsr >= 0.8)}<small>chance the edge is real after ${of.trials} tries</small></div>
      <div class="rp-tile rp-go" data-optsub="robust" style="cursor:pointer" title="Open the robustness checks"><span>Over-fitting (PBO)</span><b class="${!Number.isFinite(of.pbo) ? '' : of.pbo <= 0.2 ? 'rp-pos' : of.pbo <= 0.5 ? 'rp-warn' : 'rp-neg'}">${Number.isFinite(of.pbo) ? `${fmt(of.pbo * 100, 0)} %` : '–'}</b>${Number.isFinite(of.pbo) ? gauge(1 - of.pbo, of.pbo <= 0.2, of.pbo <= 0.5) : ''}<small>lower is better</small></div>
      <div class="rp-tile rp-go" data-optsub="robust" style="cursor:pointer" title="Open the walk-forward table"><span>Walk-forward efficiency</span><b class="${wf.efficiency >= 0.5 ? 'rp-pos' : wf.efficiency > 0 ? 'rp-warn' : 'rp-neg'}">${fmt(wf.efficiency * 100, 0)} %</b><small>${wf.positiveFolds} of ${wf.folds.length} folds positive</small></div>
      <div class="rp-tile"><span>Searched</span><b>${opt.tested}</b><small>${R.strategies.length} strategies · ${opt.markets} markets · ${opt.feeds} feeds</small></div>
    </div>
    ${setupCard(R, bk)}
    <div class="rp-verdict"><b class="${vTone}">${vText}</b></div>
    <div class="rp-verdict"><button type="button" class="rp-btn" data-apply="0">Apply the best ▶</button> <span class="rp-ax">The search picks the best of many tries, so expect live results to be weaker than shown. Trust ✓ robust rows with more trades, a high deflated Sharpe and a low PBO most.</span></div>`;
    const body =
      optSub === 'robust' ? robustOptView(all, of, wf) : optSub === 'portfolio' ? portfolioOptView() : optSub === 'winner' ? winnerOptView(best) : optSub === 'assets' ? assetsOptView() : rankOptView(all);
    return ctl + notes + tiles + subNav + body;
  };

  const rankOptView = (all: OptRow[]): string => {
    const front = memo(`pareto|${optMin}`, () => pareto(opt!.rows.filter((r) => r.kind === 'all' && r.n >= optMin)));
    const list = (optParetoOnly ? all.filter((r) => front.has(r.cand.key)) : all).slice(0, 20);
    const overall = `<div class="rp-card" style="margin-bottom:12px"><h3>Best overall · top ${list.length} of ${opt!.tested} tested <label class="rp-ax" style="font-size:12px;font-weight:400;margin-left:10px" title="Only setups no other beats on avg R, drawdown and number of trades at once"><input type="checkbox" data-act="opt-pareto" ${optParetoOnly ? 'checked' : ''}> Pareto front only (${[...front].length})</label></h3>
      <div class="rp-tw"><table class="rp-t"><tr><th>#</th><th class="l">Strategy</th>${OPT_HEAD}<th>Net $</th><th>Max DD %</th>${OPT_TAIL}</tr>${list
        .map((r, i) => {
          const m = moneyOf(r.cand).k;
          return `<tr><td>${i + 1}${front.has(r.cand.key) ? ' <span title="On the Pareto front: nothing beats it on avg R, drawdown and trades together" style="color:var(--accent)">◆</span>' : ''}</td><td class="l">${candName(r.cand)}</td>${statCells(r)}<td class="${tone(m.net)}">${usd(m.net, true)}</td><td>${pct(-m.maxDdPct)}</td>${oosCells(r)}${rowActions(r)}</tr>`;
        })
        .join('')}</table></div></div>`;
    const feeds = ranked('feed', 3);
    const byFeed = feeds.length
      ? `<div class="rp-card" style="margin-bottom:12px"><h3>Best per feed · top 3 each</h3><div class="rp-tw"><table class="rp-t"><tr><th class="l">Feed</th><th class="l">Strategy</th>${OPT_HEAD}${OPT_TAIL}</tr>${feeds.map((r) => `<tr><td class="l">${esc(r.scope)}</td><td class="l">${candName(r.cand)}</td>${statCells(r)}${oosCells(r)}${rowActions(r)}</tr>`).join('')}</table></div></div>`
      : '';
    const by = optBy === 'blend' ? 'score' : optBy;
    const hm = memo(`hm|${by}|${optMin}`, () => heatmap(opt!.rows, by, optMin));
    const cols = hm.secondaries.slice(0, 14);
    const vals = [...hm.cell.values()].filter(Number.isFinite);
    const lo = Math.min(0, ...vals);
    const hi = Math.max(1e-9, ...vals);
    const shade = (v: number | undefined) => {
      if (v === undefined) return 'style="color:var(--muted)"';
      const a = v >= 0 ? Math.min(1, v / hi) : Math.min(1, v / lo);
      return `style="background:${v >= 0 ? `rgba(63,207,151,${(0.12 + 0.55 * a).toFixed(2)})` : `rgba(240,122,114,${(0.12 + 0.55 * a).toFixed(2)})`}"`;
    };
    const fmtV = (v: number | undefined) => (v === undefined ? '·' : optBy === 'expectancy' ? fR(v) : fmt(v));
    const heat = hm.primaries.length
      ? `<div class="rp-card"><h3>Heatmap · primary × secondary (${esc(RANK_BY.find(([v]) => v === by)?.[1] ?? by)}, best mode; ${optMin}+ trades)</h3><div class="rp-tw"><table class="rp-t rp-heat"><tr><th class="l">Primary</th><th>alone</th>${cols.map((s) => `<th>${esc(sName(s))}</th>`).join('')}</tr>${hm.primaries
          .map((p) => `<tr><td class="l"><b>${esc(sName(p))}</b></td><td ${shade(hm.cell.get(`${p}|`))}>${fmtV(hm.cell.get(`${p}|`))}</td>${cols.map((s) => `<td ${shade(hm.cell.get(`${p}|${s}`))}>${fmtV(hm.cell.get(`${p}|${s}`))}</td>`).join('')}</tr>`)
          .join('')}</table></div><div class="rp-ax" style="font-size:11px;margin-top:6px">Green beats red. A column that is green across many primaries is a secondary that helps in general, not just for one strategy.</div></div>`
      : '';
    return overall + byFeed + heat;
  };

  const robustOptView = (all: OptRow[], of: Overfit, wf: WalkForward): string => {
    const best = all[0];
    const ofCard = `<div class="rp-card" style="margin-bottom:12px"><h3>Over-fitting checks · ${candName(best.cand)}</h3>
      <div class="rp-tw"><table class="rp-t"><tr><th class="l">Check</th><th>Value</th><th class="l">What it means</th></tr>
      <tr><td class="l">Deflated Sharpe ratio</td><td class="${of.dsr >= 0.95 ? 'rp-pos' : of.dsr >= 0.8 ? 'rp-warn' : 'rp-neg'}">${fmt(of.dsr * 100, 1)} %</td><td class="l">Probability the true per-trade Sharpe is above 0, after allowing for the best of ${of.trials} tries (skew and fat tails included). Above 95 % is strong.</td></tr>
      <tr><td class="l">Sharpe vs luck</td><td>${fmt(of.sharpe, 3)} vs ${fmt(of.sharpe0, 3)}</td><td class="l">The winner's per-trade Sharpe next to the Sharpe the best of ${of.trials} pure-luck tries would be expected to reach.</td></tr>
      <tr><td class="l">Probability of over-fitting (CSCV)</td><td class="${!Number.isFinite(of.pbo) ? '' : of.pbo <= 0.2 ? 'rp-pos' : of.pbo <= 0.5 ? 'rp-warn' : 'rp-neg'}">${Number.isFinite(of.pbo) ? `${fmt(of.pbo * 100, 1)} %` : '–'}</td><td class="l">The period is cut into 8 blocks and every half/half split is tried. PBO is how often the in-sample winner ranks below the median out of sample. Below 20 % is good; 50 % is a coin toss.</td></tr>
      <tr><td class="l">p-value · adjusted for ${of.trials} tries</td><td>${fmt(of.p, 4)} · ${fmt(of.pAdj, 4)}</td><td class="l">The chance of an average this good from zero edge, then multiplied by the number of setups tried (Bonferroni). Below 0.05 after adjusting is significant.</td></tr>
      </table></div></div>`;
    const wfCard = `<div class="rp-card" style="margin-bottom:12px"><h3>Walk-forward · ${wf.folds.length} folds, ${wf.anchored ? 'anchored' : 'rolling'} · re-picks the best (${esc(RANK_BY.find(([v]) => v === (optBy === 'blend' ? 'score' : optBy))?.[1] ?? '')}) on each in-sample window</h3>
      <div class="rp-tiles"><div class="rp-tile"><span>Efficiency</span><b class="${wf.efficiency >= 0.5 ? 'rp-pos' : wf.efficiency > 0 ? 'rp-warn' : 'rp-neg'}">${fmt(wf.efficiency * 100, 0)} %</b><small>out-of-sample ÷ in-sample avg R</small></div>
      <div class="rp-tile"><span>Out-of-sample trades</span><b class="${tone(wf.oosSumR)}">${fR(wf.oosSumR)}</b><small>${wf.oosN} trades · ${fR(wf.oosMeanR)} a trade</small></div>
      <div class="rp-tile"><span>Positive folds</span><b>${wf.positiveFolds} / ${wf.folds.length}</b><small>in-sample ${fR(wf.isMeanR)} a trade</small></div>
      <div class="rp-tile"><span>Stability</span><b>${fmt(wf.stability * 100, 0)} %</b><small>folds that picked the most common setup</small></div></div>
      <div class="rp-tw"><table class="rp-t"><tr><th>Fold</th><th>In sample</th><th class="l">Picked</th><th>IS avg R</th><th>Out of sample</th><th>OOS avg R</th></tr>${wf.folds
        .map((f, i) => {
          const c = f.key ? opt!.cands.get(f.key) : undefined;
          return `<tr><td>${i + 1}</td><td>${dayStr(f.isFrom)} → ${dayStr(f.isTo - 1)}</td><td class="l">${c ? candName(c) : '<span class="rp-ax">nothing with enough trades</span>'}</td><td class="${tone(f.isMeanR)}">${f.isN ? `${fR(f.isMeanR)} <small class="rp-ax">${f.isN}</small>` : '–'}</td><td>${dayStr(f.isTo)} → ${dayStr(f.oosTo - 1)}</td><td class="${tone(f.oosMeanR)}">${f.oosN ? `${fR(f.oosMeanR)} <small class="rp-ax">${f.oosN}</small>` : '–'}</td></tr>`;
        })
        .join('')}</table></div></div>`;
    const top = all.slice(0, 5);
    const mcs = memo(`mc|${top.map((r) => r.cand.key).join(',')}|${JSON.stringify(opts())}`, () =>
      top.map((r) => {
        const { sim } = moneyOf(r.cand);
        return { r, mc: monteCarlo(sim.taken.map((t) => t.rNet), mcOpts(sim), 1000, 11) };
      }),
    );
    const mcCard = `<div class="rp-card"><h3>Monte Carlo · top ${top.length} · 1,000 reshuffles each with your account (${esc(sizingText())})</h3>
      <div class="rp-tw"><table class="rp-t"><tr><th class="l">Strategy</th><th>Trades</th><th>Median end</th><th>Worst 5 % end</th><th>Median max DD</th><th>95 % max DD</th><th>Profitable runs</th><th>Risk of ruin</th></tr>${mcs
        .map(({ r, mc }) => `<tr><td class="l">${candName(r.cand)}</td><td>${r.n}</td><td class="${tone(mc.end[2] - S.balance)}">${usd(mc.end[2])}</td><td class="${tone(mc.end[0] - S.balance)}">${usd(mc.end[0])}</td><td>${pct(mc.ddPct[0])}</td><td class="${mc.ddPct[1] > 30 ? 'rp-neg' : ''}">${pct(mc.ddPct[1])}</td><td>${pct(mc.profitPct, false, 0)}</td><td class="${mc.ruinPct > 1 ? 'rp-neg' : 'rp-pos'}">${pct(mc.ruinPct, false, 1)}</td></tr>`)
        .join('')}</table></div><div class="rp-ax" style="font-size:11px;margin-top:6px">If the 95 % drawdown is more than you can sit through, lower the risk per trade on the Report tab: every $ figure here updates.</div></div>`;
    return ofCard + wfCard + mcCard;
  };

  const portfolioOptView = (): string => {
    const pf = memo(`pf|${optMin}`, () => portfolio(opt!, opt!.rows, { minTrades: optMin }));
    if (!pf) return `<div class="rp-verdict rp-warn">No portfolio: it needs at least two markets whose best setup has ${optMin}+ trades and held up out of sample. Add markets or lengthen the period.</div>`;
    const legRow = (l: Leg, i: number) => {
      const c = opt!.cands.get(l.key)!;
      const row = opt!.rows.find((r) => r.kind === 'asset' && r.scope === l.scope && r.cand.key === l.key);
      const risk = S.sizing === 'fixed' ? usd(S.risk * l.riskShare) : S.sizing === 'percent' ? pct(S.risk * l.riskShare, false, 2) : `${fmt(l.riskShare * 100, 0)} % of your size`;
      return `<tr><td>${i + 1}</td><td class="l"><b>${esc(scopeName(l.scope))}</b></td><td class="l">${candName(c)}</td><td>${l.n}</td><td class="${tone(l.meanR)}">${fR(l.meanR)}</td><td class="${tone(l.sumR)}">${fR(l.sumR)}</td><td>${fmt(l.dailyScore)}</td><td><b>${fmt(l.riskShare * 100, 0)} %</b></td><td>${risk}</td>${row ? rowActions(row) : '<td></td>'}</tr>`;
    };
    const names = pf.legs.map((l) => scopeName(l.scope).split(' · ')[0]);
    const corr = `<div class="rp-tw"><table class="rp-t rp-heat"><tr><th></th>${names.map((n) => `<th>${esc(n)}</th>`).join('')}</tr>${pf.corr
      .map((row, i) => `<tr><td class="l"><b>${esc(names[i])}</b></td>${row.map((v, j) => `<td style="${i === j ? '' : `background:rgba(${v > 0 ? '240,122,114' : '63,207,151'},${Math.min(0.6, Math.abs(v) * 0.9).toFixed(2)})`}">${i === j ? '–' : fmt(v)}</td>`).join('')}</tr>`)
      .join('')}</table></div>`;
    const gain = pf.bestSingle > 0 ? (pf.dailyScore / pf.bestSingle - 1) * 100 : 0;
    return `<div class="rp-tiles">
      <div class="rp-tile"><span>Legs</span><b>${pf.legs.length}</b><small>different markets, daily R correlation ≤ 0.5</small></div>
      <div class="rp-tile"><span>Portfolio total</span><b class="${tone(pf.sumR)}">${fR(pf.sumR)}</b><small>max DD ${fmt(pf.maxDdR, 1)}R (all legs at 1R)</small></div>
      <div class="rp-tile"><span>Daily consistency</span><b>${fmt(pf.dailyScore)}</b><small>vs ${fmt(pf.bestSingle)} for the best single leg${gain > 0 ? ` · <b class="rp-pos">+${fmt(gain, 0)} %</b>` : ''}</small></div>
    </div>
    <div class="rp-card" style="margin-bottom:12px"><h3>Suggested portfolio · risk split by inverse volatility</h3><div class="rp-tw"><table class="rp-t"><tr><th>#</th><th class="l">Market</th><th class="l">Strategy</th><th>Trades</th><th>Avg R</th><th>Total R</th><th title="Daily R mean ÷ sd × √days">Daily score</th><th>Risk share</th><th>Risk a trade</th><th></th></tr>${pf.legs.map(legRow).join('')}</table></div>
    <div class="rp-ax" style="font-size:11px;margin-top:6px">Each leg risks its share of your per-trade risk (${esc(sizingText())}), so trading all legs together keeps the account's risk where you set it. Steadier legs get more.</div></div>
    <div class="rp-card"><h3>Correlation of daily R between legs</h3>${corr}<div class="rp-ax" style="font-size:11px;margin-top:6px">Near 0 means the legs win and lose on different days, which is what smooths the equity curve.</div></div>`;
  };

  const winnerOptView = (best: OptRow): string => {
    const focus = (optFocus && opt!.rows.find((r) => r.kind === 'all' && r.cand.key === optFocus)) || best;
    const s = opt!.series.get(focus.cand.key);
    if (!s) return '';
    const se = memo(`ses|${focus.cand.key}`, () => sessions(s));
    const sens = memo(`sens|${focus.cand.key}`, () => sensitivity(optIn!, focus.cand, [1, 2, 4, 8, 12, 24], opt!.splitAt));
    const maxAbs = Math.max(1e-9, ...se.hours.map((h) => Math.abs(h.sumR)));
    const hours = `<div class="rp-hours">${se.hours.map((h) => `<div title="${h.name} UTC · ${h.n} trades · ${fR(h.meanR)} a trade · ${fmt(h.winRate, 0)} % win"><i style="height:${((Math.abs(h.sumR) / maxAbs) * 70).toFixed(0)}px;background:${h.sumR >= 0 ? '#3fcf97' : '#f07a72'}"></i>${h.name.slice(0, 2)}</div>`).join('')}</div>`;
    const bestSes = [...se.sessions].filter((x) => x.n >= 3).sort((a, b) => b.meanR - a.meanR)[0];
    const sesCard = `<div class="rp-card" style="margin-bottom:12px"><h3>When it works · ${candName(focus.cand)}</h3>
      <div class="rp-tw"><table class="rp-t"><tr><th class="l">Session</th><th>Trades</th><th>Win</th><th>Avg R</th><th>Total R</th></tr>${se.sessions.map((x) => `<tr><td class="l">${esc(x.name)}${bestSes && x.name === bestSes.name ? ' <b class="rp-pos">best</b>' : ''}</td><td>${x.n}</td><td>${x.n ? `${fmt(x.winRate, 0)} %` : '–'}</td><td class="${tone(x.meanR)}">${x.n ? fR(x.meanR) : '–'}</td><td class="${tone(x.sumR)}">${fR(x.sumR)}</td></tr>`).join('')}</table></div>
      <div class="rp-ax" style="font-size:11px;margin-top:8px">Total R by hour of entry (UTC). Hover a bar for details.</div>${hours}</div>`;
    let sensCard = '<div class="rp-verdict rp-ax">This setup has no secondary, so there is no window or agree rule to vary.</div>';
    if (sens.length) {
      const agrees = [...new Set(sens.map((c) => c.agree))];
      const hrs = [...new Set(sens.map((c) => c.hours))];
      const cell = (h: number, a: AgreeRule) => sens.find((c) => c.hours === h && c.agree === a)!.stats;
      const cur = (h: number, a: AgreeRule) => h === S.comboH && a === focus.cand.agree;
      const meanAll = sens.filter((c) => c.stats.n >= optMin);
      const posShare = meanAll.length ? meanAll.filter((c) => c.stats.meanR > 0).length / meanAll.length : 0;
      sensCard = `<div class="rp-card"><h3>Sensitivity · confluence window × agree rule (${esc(howOf(focus.cand))})</h3>
        <div class="rp-tw"><table class="rp-t rp-heat"><tr><th>Window</th>${agrees.map((a) => `<th>${esc(AGREE_RULES.find(([v]) => v === a)?.[1] ?? a)}</th>`).join('')}</tr>${hrs
          .map((h) => `<tr><td>±${h} h</td>${agrees.map((a) => {
            const x = cell(h, a);
            return `<td style="${cur(h, a) ? 'outline:2px solid var(--accent);' : ''}background:${x.n < optMin ? 'transparent' : x.meanR >= 0 ? 'rgba(63,207,151,.25)' : 'rgba(240,122,114,.25)'}">${x.n ? `${fR(x.meanR)} <small class="rp-ax">${x.n}</small>` : '–'}</td>`;
          }).join('')}</tr>`)
          .join('')}</table></div>
        <div class="rp-ax" style="font-size:11px;margin-top:6px">The outlined cell is the current setting. ${fmt(posShare * 100, 0)} % of the variants with ${optMin}+ trades are profitable: ${posShare >= 0.8 ? '<b class="rp-pos">a broad plateau, not a lucky spike</b>' : posShare >= 0.5 ? '<b class="rp-warn">works in some settings only</b>' : '<b class="rp-neg">a narrow spike, likely fragile</b>'}.</div></div>`;
    }
    return sesCard + sensCard;
  };

  const assetsOptView = (): string => {
    const assets = ranked('asset', 2);
    if (!assets.length) return `<div class="rp-verdict rp-warn">No single market had ${optMin}+ trades for a per-asset pick.</div>`;
    const byM = new Map<string, OptRow[]>();
    for (const r of assets) byM.set(r.scope, [...(byM.get(r.scope) ?? []), r]);
    const cards = [...byM.entries()]
      .map(([m, rs]) => {
        const r = rs[0];
        const alt = rs[1];
        const idx = reg(r);
        return `<div class="rp-ocard"><h4><span>📍 ${esc(scopeName(m))}</span>${r.robust ? '<span class="rp-pos" title="Held up in the last 30 %">✓ robust</span>' : '<span class="rp-warn">not robust</span>'}</h4>
          <div>${candName(r.cand)}</div>
          <div class="rp-ax" style="font-size:12px">${r.n} trades · ${fmt(r.winRate, 0)} % win · <b class="${tone(r.meanR)}">${fR(r.meanR)}</b> a trade · PF ${fmt(r.pf)} · max DD ${fmt(r.maxDdR, 1)}R</div>
          <div class="rp-ax" style="font-size:12px">Later 30 %: <b class="${tone(r.oosMeanR)}">${r.oosN ? fR(r.oosMeanR) : '–'}</b> over ${r.oosN} trades</div>
          ${alt ? `<div class="rp-ax" style="font-size:11px">Runner-up: ${candName(alt.cand)} (${fR(alt.meanR)}, ${alt.n})</div>` : ''}
          <div style="display:flex;gap:6px"><button type="button" class="rp-x" data-optfocus="${idx}">🔬 Inspect</button><button type="button" class="rp-btn" data-apply="${idx}">Apply to ${esc(m.split('|')[1])} ▶</button></div></div>`;
      })
      .join('');
    return `<div class="rp-ocards">${cards}</div>`;
  };

  const savedOptView = (): string => {
    const list = optSaved();
    if (!list.length) return '<div class="rp-empty">No saved optimizer results yet. Run the optimizer and press 💾 Save to keep one and compare it later.</div>';
    return `<div class="rp-card"><h3>Saved optimizer results · compare</h3><div class="rp-tw"><table class="rp-t"><tr><th>Saved</th><th class="l">Searched</th><th class="l">Best</th><th>Tested</th><th>Trades</th><th>Avg R</th><th>Later 30 %</th><th>Deflated Sharpe</th><th>PBO</th><th>WF efficiency</th><th></th></tr>${list
      .slice()
      .reverse()
      .map((x) => `<tr><td>${new Date(x.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</td><td class="l">${esc(x.label)}</td><td class="l">${esc(x.best)}</td><td>${x.tested}</td><td>${x.n}</td><td class="${tone(x.meanR)}">${fR(x.meanR)}</td><td class="${tone(x.oosMeanR)}">${fR(x.oosMeanR)} ${x.robust ? '✓' : ''}</td><td>${fmt(x.dsr * 100, 0)} %</td><td>${Number.isFinite(x.pbo) ? `${fmt(x.pbo * 100, 0)} %` : '–'}</td><td>${fmt(x.wfe * 100, 0)} %</td><td style="white-space:nowrap"><button type="button" class="rp-x" data-optload="${esc(x.id)}" title="Put these feeds, markets, timeframe and period on the Report tab">Load</button> <button type="button" class="rp-x" data-optdel="${esc(x.id)}" title="Delete">✕</button></td></tr>`)
      .join('')}</table></div></div>`;
  };

  const saveOpt = () => {
    if (!opt || !optRun) return;
    const best = ranked('all')[0];
    if (!best) return;
    const { of, wf } = optChecks(best);
    const x: OptSaved = {
      id: `o${Date.now().toString(36)}`,
      at: Date.now(),
      label: optRun.label.replace(/^Optimizer · /, ''),
      tested: opt.tested,
      best: candText(best.cand),
      n: best.n,
      meanR: best.meanR,
      oosMeanR: best.oosMeanR,
      robust: best.robust,
      dsr: of.dsr,
      pbo: of.pbo,
      wfe: wf.efficiency,
      settings: { feeds: S.feeds, markets: S.markets, list: S.list, group: S.group, tf: S.tf, period: S.period, from: S.from, to: S.to, comboH: S.comboH },
    };
    putOptSaved([...optSaved(), x]);
  };

  const exportOpt = (kind: 'csv' | 'xlsx') => {
    if (!opt) return;
    const statHead = ['Trades', 'Win %', 'Avg R', 'PF', 'Sharpe', 'Sortino', 'Calmar', 'SQN', 'Max DD R', 'Total R', 'Later 30 % avg R', 'Later 30 % trades', 'Robust'];
    const statRow = (r: OptStats): Array<string | number> => [r.n, +r.winRate.toFixed(1), +r.meanR.toFixed(4), Number.isFinite(r.pf) ? +r.pf.toFixed(3) : 'inf', +r.sharpe.toFixed(4), Number.isFinite(r.sortino) ? +r.sortino.toFixed(4) : 'inf', Number.isFinite(r.calmar) ? +r.calmar.toFixed(3) : 'inf', +r.sqn.toFixed(3), +r.maxDdR.toFixed(2), +r.sumR.toFixed(2), +r.oosMeanR.toFixed(4), r.oosN, r.robust ? 'yes' : 'no'];
    const front = pareto(opt.rows.filter((r) => r.kind === 'all' && r.n >= optMin));
    const overall: Array<Array<string | number>> = [['#', 'Strategy', 'Primary', 'How', 'Secondaries', 'Agree', ...statHead, 'Pareto'], ...ranked('all').map((r, i) => [i + 1, candText(r.cand), sName(r.cand.primary), howOf(r.cand), r.cand.secondaries.map(sName).join(' + '), r.cand.agree, ...statRow(r), front.has(r.cand.key) ? 'yes' : ''])];
    const stamp = new Date().toISOString().slice(0, 10);
    if (kind === 'csv') {
      const q = (v: string | number) => (typeof v === 'number' ? String(v) : `"${v.replace(/"/g, '""')}"`);
      saveBlob(new Blob([overall.map((r) => r.map(q).join(',')).join('\n')], { type: 'text/csv' }), `optimizer-${stamp}.csv`);
      return;
    }
    const best = ranked('all')[0];
    const sheets: Sheet[] = [
      { name: 'Overall', rows: overall },
      { name: 'Per feed', rows: [['Feed', 'Strategy', ...statHead], ...ranked('feed', 5).map((r) => [r.scope, candText(r.cand), ...statRow(r)])] },
      { name: 'Per asset', rows: [['Market', 'Feed', 'Strategy', ...statHead], ...ranked('asset', 3).map((r) => [r.scope.split('|')[1], r.scope.split('|')[0], candText(r.cand), ...statRow(r)])] },
    ];
    if (best) {
      const { of, wf } = optChecks(best);
      sheets.push({
        name: 'Over-fitting',
        rows: [
          ['Check', 'Value'],
          ['Best', candText(best.cand)],
          ['Candidates tried (with enough trades)', of.trials],
          ['Deflated Sharpe ratio', +of.dsr.toFixed(4)],
          ['Per-trade Sharpe', +of.sharpe.toFixed(4)],
          ['Expected best Sharpe from luck', +of.sharpe0.toFixed(4)],
          ['Probability of backtest over-fitting (CSCV)', Number.isFinite(of.pbo) ? +of.pbo.toFixed(4) : ''],
          ['p-value', +of.p.toFixed(6)],
          ['p-value × tries (Bonferroni)', +of.pAdj.toFixed(6)],
          ['Walk-forward efficiency', +wf.efficiency.toFixed(4)],
        ],
      });
      sheets.push({ name: 'Walk-forward', rows: [['Fold', 'IS from', 'IS to', 'Picked', 'IS trades', 'IS avg R', 'OOS to', 'OOS trades', 'OOS avg R'], ...wf.folds.map((f, i) => [i + 1, dayStr(f.isFrom), dayStr(f.isTo - 1), f.key ? candText(opt!.cands.get(f.key)!) : '', f.isN, +f.isMeanR.toFixed(4), dayStr(f.oosTo - 1), f.oosN, +f.oosMeanR.toFixed(4)])] });
    }
    const pf = portfolio(opt, opt.rows, { minTrades: optMin });
    if (pf) sheets.push({ name: 'Portfolio', rows: [['Market', 'Strategy', 'Trades', 'Avg R', 'Total R', 'Daily score', 'Risk share'], ...pf.legs.map((l) => [scopeName(l.scope), candText(opt!.cands.get(l.key)!), l.n, +l.meanR.toFixed(4), +l.sumR.toFixed(2), +l.dailyScore.toFixed(3), +l.riskShare.toFixed(4)])] });
    saveBlob(new Blob([xlsx(sheets) as BlobPart], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `optimizer-${stamp}.xlsx`);
  };

  const applyOpt = (r: OptRow) => {
    const c = r.cand;
    S.strategies = [c.primary, ...c.secondaries];
    {
      const sr = ruleOfKey(c.stop ?? '');
      S.stopMode = sr.beAt > 0 && sr.trDist > 0 ? 'both' : sr.beAt > 0 ? 'be' : sr.trDist > 0 ? 'trail' : 'own';
      if (sr.beAt > 0) {
        S.beAt = sr.beAt;
        S.beLock = sr.beLock;
      }
      if (sr.trDist > 0) {
        S.trAt = sr.trAt;
        S.trDist = sr.trDist;
      }
    }
    if (c.mode === 'portfolio') S.combine = 'portfolio';
    else {
      S.combine = c.mode;
      S.agree = c.agree;
    }
    if (r.kind !== 'all') {
      const venue = r.scope.split('|')[0];
      const kind = optRun?.cov.find((x) => x.venue === venue)?.kind;
      if (kind) S.feeds = [kind];
      if (r.kind === 'asset') {
        S.markets = 'list';
        S.list = r.scope.split('|')[1];
      }
    }
    if (!S.tf) S.tf = optTf();
    save();
    syncPane();
    tab = 'overview';
    void start();
  };

  const robustView = (ts: BtTrade[], a: number, b: number): string => {
    if (!ts.length) return '<div class="rp-empty">No trades in this selection.</div>';
    const rb = robustness(ts, opts(), a, b);
    const row = (name: string, k: Kpis) =>
      `<tr><td>${name}</td><td>${k.trades}</td><td>${fmt(k.winRate, 1)} %</td><td class="${tone(k.expectancyR)}">${fR(k.expectancyR)}</td><td>${fmt(k.profitFactor)}</td><td class="${tone(k.net)}">${usd(k.net, true)}</td><td>${pct(-k.maxDdPct)}</td><td>${fmt(k.pValue, 3)}</td></tr>`;
    const held =
      rb.is.trades < 10 || rb.oos.trades < 10
        ? '<span class="rp-warn">Too few trades in one half to judge (need 10+ each). Use a longer period.</span>'
        : rb.is.expectancyR > 0 && rb.oos.expectancyR > 0
          ? `<span class="rp-pos">The edge held on the later 30 % (${fR(rb.oos.expectancyR)} a trade vs ${fR(rb.is.expectancyR)} before).</span>`
          : rb.is.expectancyR > 0
            ? `<span class="rp-neg">The edge did not hold: ${fR(rb.is.expectancyR)} a trade in the first 70 %, ${fR(rb.oos.expectancyR)} after. The early result may be luck or a regime that ended.</span>`
            : rb.oos.expectancyR > 0
              ? '<span class="rp-warn">Losing early, winning late: the recent regime suits it. Watch whether it lasts.</span>'
              : '<span class="rp-neg">Negative in both parts.</span>';
    const be = rb.breakEvenCostR;
    const riskUsd = S.sizing === 'fixed' ? S.risk : (S.balance * S.risk) / 100;
    const roll = rb.rolling;
    return `<div class="rp-grid2">
      <div class="rp-card"><h3>In-sample vs out-of-sample · first 70 % vs last 30 % of the period (split ${when(rb.split)} UTC)</h3>
        <div class="rp-tw"><table class="rp-t"><tr><th>Part</th><th>Trades</th><th>Win</th><th>Per trade</th><th>PF</th><th>Net</th><th>Max DD</th><th>p-value</th></tr>${row('First 70 %', rb.is)}${row('Last 30 %', rb.oos)}</table></div>
        <div class="rp-verdict" style="margin-top:8px">${held}</div></div>
      <div class="rp-card"><h3>Cost stress test · extra cost per trade, in R of the risk</h3>
        <div class="rp-tw"><table class="rp-t"><tr><th>Extra cost</th><th>$ a trade (total)</th><th>Per trade</th><th>PF</th><th>Net</th></tr>${rb.costRows
          .map((c) => `<tr><td>${c.costR ? `+${fmt(c.costR, 2)}R` : 'as set'}</td><td>${usd(c.costUsd)}</td><td class="${tone(c.expR)}">${fR(c.expR)}</td><td>${fmt(c.pf)}</td><td class="${tone(c.net)}">${usd(c.net, true)}</td></tr>`)
          .join('')}</table></div>
        <div class="rp-verdict" style="margin-top:8px">${be > 0 ? `Break-even cost: about <b>${fR(be)}</b> a trade (${usd(be * riskUsd)} at ${usd(riskUsd)} risk). Spread + commission + slippage above that turns the result into a loss.` : '<span class="rp-neg">No edge before costs.</span>'}</div></div>
      <div class="rp-card" style="grid-column:1/-1"><h3>Rolling ${rb.window}-trade expectancy and win rate · is the edge steady, fading or growing?</h3>
        ${roll.length > 1 ? lineChart([{ pts: roll.map(([t, , e]) => [t, e] as [number, number]), color: '#f2b705' }], a, b, { h: 170, base: 0, yFmt: (v) => fR(v), names: ['Expectancy'] }) + lineChart([{ pts: roll.map(([t, w]) => [t, w] as [number, number]), color: '#7aa7ff' }], a, b, { h: 120, base: S.sizing ? undefined : undefined, yFmt: (v) => `${fmt(v, 0)}%`, names: ['Win rate'] }) : '<div class="rp-empty">Needs more trades.</div>'}
        <div class="rp-legend"><span><i style="background:#f2b705"></i>mean R of the last ${rb.window} trades (above the dashed line = making money)</span><span><i style="background:#7aa7ff"></i>win rate of the last ${rb.window} trades</span></div></div>
    </div>`;
  };

  // ── Saved runs: snapshots of finished reports to compare over time ──
  interface Saved {
    id: string;
    at: number;
    label: string;
    settings: ReportSettings;
    period: [number, number];
    k: Pick<Kpis, 'trades' | 'winRate' | 'expectancyR' | 'profitFactor' | 'net' | 'returnPct' | 'maxDdPct' | 'sharpe' | 'pValue' | 'sqn'>;
    filter: string;
  }
  const SK = 'trademax.report.saved.v1';
  const savedRuns = (): Saved[] => {
    try {
      const v = JSON.parse(localStorage.getItem(SK) ?? '[]') as Saved[];
      return Array.isArray(v) ? v : [];
    } catch {
      return [];
    }
  };
  const putSaved = (list: Saved[]) => {
    try {
      localStorage.setItem(SK, JSON.stringify(list.slice(-50)));
    } catch {
      /* storage unavailable */
    }
  };
  const snapshot = (k: Kpis) => {
    if (!run || run.running || !k.trades) return;
    const f = Object.entries(filter)
      .filter(([, v]) => v)
      .map(([fk, v]) => filterLabel(fk as keyof Filter, v!))
      .join(', ');
    putSaved([
      ...savedRuns(),
      {
        id: Date.now().toString(36),
        at: Date.now(),
        label: S.combine !== 'portfolio' && run.strategies.length > 1 ? `${run.label} · ${comboName()}` : run.label,
        settings: { ...S },
        period: period(),
        k: { trades: k.trades, winRate: k.winRate, expectancyR: k.expectancyR, profitFactor: k.profitFactor, net: k.net, returnPct: k.returnPct, maxDdPct: k.maxDdPct, sharpe: k.sharpe, pValue: k.pValue, sqn: k.sqn },
        filter: f,
      },
    ]);
  };
  const savedView = (k: Kpis | undefined): string => {
    const list = savedRuns().reverse();
    const save = k && run && !run.running && k.trades ? '<button type="button" class="rp-btn" data-act="snap">💾 Save this report</button>' : '';
    if (!list.length) return `<div class="rp-card"><h3>Saved runs</h3>${save}<div class="rp-empty">Nothing saved yet. Save a report to compare strategies, settings and months over time.</div></div>`;
    return `<div class="rp-card"><h3>Saved runs · click a heading to sort · load = put its settings back on the Report tab</h3><div style="margin-bottom:8px">${save}</div>
      <div class="rp-tw" style="max-height:none"><table class="rp-t"><tr><th>Saved</th><th class="l">Report</th><th>Trades</th><th>Win %</th><th>Per trade</th><th>PF</th><th>Net</th><th>Return</th><th>Max DD</th><th>Sharpe</th><th>SQN</th><th>p-value</th><th></th></tr>${list
        .map(
          (x) =>
            `<tr><td>${new Date(x.at).toLocaleDateString()}</td><td class="l" style="white-space:normal;min-width:260px">${esc(x.label)}${x.filter ? `<div class="rp-ax">only: ${esc(x.filter)}</div>` : ''}<div class="rp-ax">${usd(x.settings.balance)} · ${x.settings.sizing === 'fixed' ? `${usd(x.settings.risk)} risk` : x.settings.sizing === 'percent' ? `${pct(x.settings.risk)} risk` : x.settings.sizing === 'contracts' ? `${x.settings.risk} contracts` : `${x.settings.sizing === 'notional' ? usd(x.settings.risk) : pct(x.settings.risk)} × ${x.settings.lev ?? 10}`} a trade · costs ${usd(x.settings.cost)}</div></td><td>${x.k.trades}</td><td>${fmt(x.k.winRate, 1)}</td><td class="${tone(x.k.expectancyR)}">${fR(x.k.expectancyR)}</td><td>${fmt(x.k.profitFactor)}</td><td class="${tone(x.k.net)}">${usd(x.k.net, true)}</td><td class="${tone(x.k.returnPct)}">${pct(x.k.returnPct, true)}</td><td>${pct(-x.k.maxDdPct)}</td><td>${fmt(x.k.sharpe)}</td><td>${fmt(x.k.sqn)}</td><td>${fmt(x.k.pValue, 3)}</td><td><button type="button" class="rp-x" data-load="${x.id}" title="Put these settings back on the Report tab">Load</button> <button type="button" class="rp-x" data-del="${x.id}" title="Delete this saved run">✕</button></td></tr>`,
        )
        .join('')}</table></div></div>`;
  };

  /** Suggestions: safe risk, balance, sessions and rules, from this run's trades (src/report/advice.ts). */
  const suggestions = (k: Kpis, taken: SimTrade[]): string => {
    if (!k.trades) return '<div class="rp-empty">No closed trades in this selection.</div>';
    const ad = advise(taken, opts(), k);
    const userRisk = S.sizing === 'fixed' ? S.risk : S.sizing === 'percent' ? (S.balance * S.risk) / 100 : taken.length ? taken.reduce((s2, t) => s2 + t.riskUsd, 0) / taken.length : 0;
    const off = -new Date().getTimezoneOffset() / 60;
    const levNote =
      S.sizing === 'notional' || S.sizing === 'margin'
        ? `<div class="rp-verdict">Your sizing: <b>${esc(sizingText())}</b>. A stop-out costs about ${usd(userRisk)} on average (${pct((userRisk / S.balance) * 100)} of the balance). Liquidation sits ${pct(Math.max(0, 100 / S.lev - S.mmPct))} from the entry${k.stopBeyondLiq ? `; <span class="rp-neg">${k.stopBeyondLiq} stops were beyond it and ${k.liquidations} trades were liquidated: lower the leverage below ${Math.max(1, Math.floor(100 / (S.mmPct + 100 * Math.max(...taken.map((t) => Math.abs(t.entry - t.sl) / t.entry)))))}×</span>` : ''}.</div>`
        : S.sizing === 'contracts'
          ? `<div class="rp-verdict">Your sizing: <b>${esc(sizingText())}</b>. A stop-out costs about ${usd(userRisk)} on average (${pct((userRisk / S.balance) * 100)} of the balance).</div>`
          : '';
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'local time';
    const local = (h: number) => `${String((((h + off) % 24) + 24) % 24).padStart(2, '0')}:${String(Math.round((Math.abs(off) % 1) * 60)).padStart(2, '0')}`;
    const span = (a: number, b: number) => `${String(a % 24).padStart(2, '0')}:00–${String(b % 24).padStart(2, '0')}:00 UTC · ${local(a)}–${local(b)} ${esc(tz)}`;
    const riskTiles = [
      tile('Suggested risk a trade', `<b class="${ad.riskPct ? 'rp-pos' : 'rp-neg'}">${ad.riskPct ? `${fmt(ad.riskPct, 2)} %` : 'Do not trade live'}</b>`, ad.riskPct ? `${usd(ad.riskUsd)} on ${usd(S.balance)}` : 'no proven edge in this test', 'Largest % on the ladder where Monte Carlo runs of these trades ran out of money ≤ 1 % of the time, the 95th-percentile drawdown stayed within 30 % and the median run made money; capped at a quarter of Kelly'),
      tile('Balance for your risk', `<b>${ad.balanceForRisk ? usd(ad.balanceForRisk) : '–'}</b>`, `to risk ${usd(userRisk)} a trade at the suggested %`, 'Your $ risk ÷ the suggested %'),
      tile('Your risk now', `<b class="${ad.riskPct && (userRisk / S.balance) * 100 > ad.riskPct * 1.25 ? 'rp-neg' : ''}">${fmt((userRisk / S.balance) * 100, 2)} %</b>`, `${ad.lossesToRuin} losses in a row empty the account`, 'Your risk ÷ your balance'),
      tile('Losing run to expect', `<b>${ad.streak95}</b>`, '95 % of reshuffled runs stay at or below this', 'Longest losing streak, 95th percentile, from resampled trade sequences', 'risk'),
      tile('Quarter Kelly', `<b>${fmt(ad.quarterKellyPct, 2)} %</b>`, `full Kelly ${fmt(k.kellyPct, 1)} %`, 'A common upper bound for risk per trade'),
      tile('Daily stop', `<b>−${ad.dailyStopR}R</b>`, `max ${ad.maxOpenSuggest} trades open`, 'Stop trading for the day after this loss; cap on trades open at once'),
    ].join('');
    const ladder = `<div class="rp-tw"><table class="rp-t"><tr><th>Risk a trade</th><th>$ on ${usd(S.balance)}</th><th>Runs out of money</th><th>Drawdown (95th pct)</th><th>Median end balance</th></tr>${ad.ladder
      .map((r) => {
        const ok = r.ruinPct <= 1 && r.dd95 <= 30 && r.medianEnd > S.balance;
        return `<tr class="${r.pct === ad.riskPct ? 'rp-pos' : ''}"><td>${fmt(r.pct, 2)} %${r.pct === ad.riskPct ? ' ← suggested' : ''}</td><td>${usd((S.balance * r.pct) / 100)}</td><td class="${r.ruinPct > 1 ? 'rp-neg' : ''}">${pct(r.ruinPct)}</td><td class="${r.dd95 > 30 ? 'rp-neg' : ''}">${pct(-r.dd95)}</td><td class="${tone(r.medianEnd - S.balance)}">${usd(r.medianEnd)}${ok ? '' : ''}</td></tr>`;
      })
      .join('')}</table></div>`;
    const sess = barRows(
      ad.sessions.map((x) => ({ label: x.name, sub: `${span(x.from, x.to)} · ${x.n} trades · ${fmt(x.winRate, 0)} % win`, v: x.r, text: fR(x.r), extra: `${fR(x.avgR)} a trade`, f: 'hour' as const, key: String(x.from).padStart(2, '0') })),
    );
    return `${levNote}<div class="rp-verdict">${ad.hasEdge ? `This run made money. To keep it from blowing up, risk about <b class="rp-pos">${fmt(ad.riskPct, 2)} % a trade</b> (${usd(ad.riskUsd)} on ${usd(S.balance)})${ad.bestWindow ? ` and trade mainly <b>${span(ad.bestWindow.from, ad.bestWindow.to)}</b>` : ''}.` : '<span class="rp-warn">This run did not show an edge, so no risk size is safe for live trading with these settings.</span>'} Suggestions come from past results in this report, not a forecast.</div>
    <div class="rp-tiles">${riskTiles}</div>
    <div class="rp-grid2">
      <div class="rp-card"><h3>Steps to avoid blowing the account</h3><ol style="margin:0;padding-left:18px;display:grid;gap:6px;font-size:13px;line-height:1.45">${ad.steps.map((x) => `<li>${esc(x)}</li>`).join('')}</ol></div>
      <div class="rp-card"><h3>Risk ladder · Monte Carlo of these trades at each % of balance</h3>${ladder}</div>
      <div class="rp-card"><h3>Sessions · best time to trade this strategy (entry time)</h3>${sess}
      ${ad.bestWindow ? `<div class="rp-legend" style="font-size:12px">Best 4-hour window: <b class="${tone(ad.bestWindow.r)}">${span(ad.bestWindow.from, ad.bestWindow.to)}</b> · ${ad.bestWindow.n} trades · ${fR(ad.bestWindow.r)} · ${fmt(ad.bestWindow.winRate, 0)} % won</div>` : ''}
      ${ad.worstHours.length ? `<div class="rp-legend" style="font-size:12px">Weakest hours: ${ad.worstHours.map(esc).join(' · ')}</div>` : ''}</div>
      <div class="rp-card"><h3>Markets</h3><div class="rp-kv"><div><span>Best</span><b>${esc(ad.bestMarkets.join(', ') || '–')}</b></div><div><span>Drop or review</span><b class="rp-neg">${esc(ad.skipMarkets.join(', ') || '–')}</b></div></div>
      <div class="rp-legend">Your time zone: ${esc(tz)} (UTC${off >= 0 ? '+' : ''}${off}). Click a session or market elsewhere in the report to see only its trades.</div></div>
    </div>`;
  };

  const trades = (ts: SimTrade[]): string => {
    const q = tradeQuery.toLowerCase();
    const list = ts
      .filter((t) => !q || t.symbol.toLowerCase().includes(q) || t.venue.toLowerCase().includes(q))
      .slice(-1000)
      .reverse();
    const px = (n: number) => (Math.abs(n) >= 1000 ? fmt(n, 2) : Math.abs(n) >= 1 ? fmt(n, 4) : n.toPrecision(5));
    return `<div class="rp-card"><div style="display:flex;gap:8px;align-items:center;margin-bottom:8px;flex-wrap:wrap"><input id="rpQ" placeholder="Search market or feed" value="${esc(tradeQuery)}" style="width:220px"><span class="rp-legend" style="margin:0">${list.length} of ${ts.length} trades (newest first, up to 1,000) · 📈 shows a trade on the chart · click a row to keep only that market · ⬇ CSV on the ribbon saves them all</span></div>
    <div class="rp-tw" style="max-height:none"><table class="rp-t"><tr><th></th><th>Entry (UTC)</th><th class="l">Market</th><th class="l">Feed</th><th class="l">Strategy</th><th class="l">Side</th><th>Entry</th><th>Stop</th><th>Target</th><th>Exit (UTC)</th><th class="l">Exit</th><th>R</th><th>P&amp;L</th><th>Balance</th></tr>${list
      .map(
        (t) =>
          `<tr data-f="symbol" data-v="${esc(`${t.venue}|${t.symbol}`)}"><td><button type="button" class="rp-x" data-show="${esc(`${t.venue}|${t.symbol}`)}" data-at="${t.tFill}" title="Show this trade on the chart">📈</button></td><td>${when(t.tFill)}</td><td class="l"><b>${esc(t.symbol)}</b></td><td class="l">${esc(t.venue)}</td><td class="l">${esc(stratOf(t.strategy ?? '')?.name ?? '')}</td><td class="l ${t.dir === 1 ? 'rp-pos' : 'rp-neg'}">${t.dir === 1 ? 'Long' : 'Short'}</td><td>${px(t.entry)}</td><td>${t.noStop ? '–' : px(t.sl)}</td><td>${t.tp !== undefined ? px(t.tp) : '–'}</td><td>${when(t.tExit)}</td><td class="l">${esc(t.how)}</td><td class="${tone(t.rNet)}">${fR(t.rNet)}</td><td class="${tone(t.pnl)}">${usd(t.pnl, true)}</td><td>${usd(t.balAfter)}</td></tr>`,
      )
      .join('')}</table></div></div>`;
  };

  const coverage = (R: Run): string => {
    const partial = (c: Cov) => c.first !== undefined && c.first > R.from + 2 * DAY;
    const rows = [...R.cov].sort((x, y) => x.venue.localeCompare(y.venue) || x.symbol.localeCompare(y.symbol));
    return `<div class="rp-card"><h3>What was loaded · ${rows.length} downloads · ${rows.filter(partial).length} start after the period begins · ${rows.filter((c) => c.err).length} failed</h3>
    <div class="rp-legend" style="margin:0 0 8px">Strategies warm up on 10 days (or 400 bars) before the period; only trades that fill inside the period count. Venues that keep little history (Vest: its latest ~500 candles) cover only the end of a long period.</div>
    <div class="rp-tw" style="max-height:none"><table class="rp-t"><tr><th>Market</th><th class="l">Feed</th><th>Timeframe</th><th>Bars</th><th>First bar</th><th>Last bar</th><th>Trades</th><th class="l">Note</th></tr>${rows
      .map(
        (c) =>
          `<tr><td><b>${esc(c.symbol)}</b></td><td class="l">${esc(c.venue)}</td><td>${tfName(c.tf)}</td><td>${fmt(c.bars, 0)}</td><td class="${partial(c) ? 'rp-warn' : ''}">${c.first ? when(c.first) : '–'}</td><td>${c.last ? when(c.last) : '–'}</td><td>${c.trades}</td><td class="l ${c.err ? 'rp-neg' : ''}">${esc(c.err ?? (partial(c) ? 'starts late (venue history)' : ''))}</td></tr>`,
      )
      .join('')}</table></div></div>`;
  };

  const saveBlob = (blob: Blob, name: string) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  };
  /** What the report shows now (combination, period, drill-down) as one document for every export format. */
  const buildDoc = (): ReportDoc | undefined => {
    const R = run;
    if (!R) return undefined;
    const [a, b] = period();
    const sim = simulate(inPeriod(viewTrades(R)).filter((t) => match(t, filter)), opts(), a);
    const k = kpis(sim, a, b);
    const ad = k.trades ? advise(sim.taken, opts(), k) : undefined;
    const only = Object.entries(filter)
      .filter(([, v]) => v)
      .map(([fk, v]) => filterLabel(fk as keyof Filter, v!))
      .join(', ');
    const g = (title: string, gs: Group[], name: (x: string) => string): DocTable => ({
      title,
      head: [title.replace(/^By /, ''), 'Trades', 'Win %', 'R', 'P&L $'],
      rows: gs.map((x) => [name(x.key), x.n, +x.winRate.toFixed(1), +x.r.toFixed(2), +x.pnl.toFixed(2)]),
    });
    const px = (n: number | undefined) => (n === undefined ? '' : +n.toPrecision(8));
    const stripTags = (h: string) => h.replace(/<[^>]+>/g, '').replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c)));
    return {
      title: 'TradeMax backtest report',
      subtitle: `${S.combine !== 'portfolio' && R.strategies.length > 1 ? `Combined: ${comboName()}` : R.label}${only ? ` · only: ${only}` : ''}`,
      generated: `${dayStr(a)} → ${dayStr(b - 1)} (UTC) · balance ${usd(S.balance)} · ${sizingText()} · costs ${usd(S.cost)} a trade · made ${new Date().toLocaleString()}`,
      verdict: stripTags(verdict(k)),
      kpis: [
        ['Net profit', usd(k.net, true), `end balance ${usd(k.end)}`],
        ['Return', pct(k.returnPct, true), k.days >= 90 ? `CAGR ${pct(k.cagrPct, true)}` : 'CAGR needs 3+ months'],
        ['Win rate', pct(k.winRate), `95 % range ${fmt(k.winCi[0], 0)}–${fmt(k.winCi[1], 0)} %`],
        ['Profit factor', fmt(k.profitFactor), `${usd(k.grossProfit)} won · ${usd(k.grossLoss)} lost`],
        ['Expectancy', fR(k.expectancyR), `${usd(k.expectancyUsd, true)} a trade`],
        ['Payoff ratio', fmt(k.payoff), `break-even win ${fmt(k.breakEvenWin, 0)} %`],
        ['Max drawdown', pct(-k.maxDdPct), `${usd(-k.maxDdUsd)} · ${fmt(k.maxDdDays, 0)} days`],
        ['Sharpe · Sortino', `${fmt(k.sharpe)} · ${fmt(k.sortino)}`, 'daily returns, annualised'],
        ['Calmar · Recovery', `${fmt(k.calmar)} · ${fmt(k.recoveryFactor)}`, ''],
        ['SQN · p-value', `${fmt(k.sqn)} · ${fmt(k.pValue, 3)}`, `t ${fmt(k.tStat)}`],
        ['Trades', String(k.trades), `${fmt(k.tradesPerDay, 1)} a day · ${k.skipped} not taken`],
        ['Suggested risk', ad?.riskPct ? `${fmt(ad.riskPct, 2)} %` : 'Do not trade live', ad?.bestWindow ? `best window ${ad.bestWindow.name}` : ''],
      ],
      equity: [...sim.curve, [b, k.end]],
      startBalance: S.balance,
      from: a,
      to: b,
      monthly: k.monthly.map(([m, v]) => [monthName(m), v] as [string, number]),
      insights: reportInsights(k, ad),
      steps: ad?.steps ?? [],
      ai: aiText || undefined,
      tables: [
        g('By strategy', k.byStrategy, (x) => stratOf(x)?.name ?? x),
        g('By feed', k.byVenue, (x) => x),
        g('By month', k.byMonth, monthName),
        g('By side', k.byDir, (x) => x),
        ...(ad ? [{ title: 'Sessions (entry time, UTC)', head: ['Session', 'UTC', 'Trades', 'Win %', 'R'], rows: ad.sessions.map((x) => [x.name, `${x.from}:00–${x.to}:00`, x.n, +x.winRate.toFixed(1), +x.r.toFixed(2)]) }] : []),
        { title: 'By market', head: ['Market', 'Feed', 'Trades', 'Win %', 'R', 'P&L $'], rows: k.bySymbol.map((x) => [x.key.split('|')[1], x.key.split('|')[0], x.n, +x.winRate.toFixed(1), +x.r.toFixed(2), +x.pnl.toFixed(2)]) },
        ...(ad ? [{ title: 'Risk ladder (Monte Carlo)', head: ['Risk %', 'Runs out of money %', 'Drawdown 95th pct %', 'Median end $'], rows: ad.ladder.map((x) => [x.pct, +x.ruinPct.toFixed(1), +x.dd95.toFixed(1), Math.round(x.medianEnd)]) }] : []),
      ],
      trades: {
        title: 'Trades',
        head: ['Entry (UTC)', 'Exit (UTC)', 'Feed', 'Market', 'Strategy', 'Side', 'Entry', 'Stop', 'Target', 'Exit', 'R', 'P&L $', 'Balance $'],
        rows: [...sim.taken]
          .reverse()
          .map((t) => [new Date(t.tFill).toISOString().slice(0, 16).replace('T', ' '), new Date(t.tExit).toISOString().slice(0, 16).replace('T', ' '), t.venue, t.symbol, stratOf(t.strategy ?? '')?.name ?? '', t.dir === 1 ? 'Long' : 'Short', px(t.entry), t.noStop ? '' : px(t.sl), px(t.tp), t.how, +t.rNet.toFixed(3), +t.pnl.toFixed(2), +t.balAfter.toFixed(2)]),
      },
      note: 'Backtest of past candles with the indicators’ saved settings; entries fill as the engines model them, costs as set. Past results do not guarantee future results. Not financial advice. Made with TradeMax.',
    };
  };
  const exportAs = async (kind: string) => {
    if (kind === 'csv') return exportCsv();
    const d = buildDoc();
    if (!d) return;
    const name = `trademax-report-${dayStr(Date.now())}`;
    try {
      if (kind === 'xlsx') {
        const sheets = [
          { name: 'Summary', rows: [['Measure', 'Value', 'Detail'], [d.title, d.subtitle, d.generated], ['Verdict', d.verdict, ''], ...d.kpis] },
          { name: 'Trades', rows: [d.trades.head, ...d.trades.rows] },
          ...d.tables.map((t) => ({ name: t.title.replace(/^By /, 'By '), rows: [t.head, ...t.rows] })),
          { name: 'Balance', rows: [['Time (UTC)', 'Balance $'], ...d.equity.map(([t, v]) => [new Date(t).toISOString().slice(0, 16).replace('T', ' '), +v.toFixed(2)])] },
          { name: 'Insights', rows: [['Insights and suggestions'], ...d.insights.map((x) => [x]), ...d.steps.map((x) => [x]), ...(d.ai ? d.ai.split(/\r?\n/).filter((l) => l.trim()).map((l) => [l.trim()]) : [])] },
        ];
        saveBlob(new Blob([xlsx(sheets) as BlobPart], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `${name}.xlsx`);
      } else if (kind === 'docx') saveBlob(new Blob([docx(d) as BlobPart], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), `${name}.docx`);
      else if (kind === 'pptx') saveBlob(await pptx(d), `${name}.pptx`);
      else {
        const html = reportHtml(d, d.ai ? mdLite(d.ai) : undefined);
        if (kind === 'html') saveBlob(new Blob([html], { type: 'text/html' }), `${name}.html`);
        else {
          const desk = (window as unknown as { trademaxDesktop?: { reportPdf?: (h: string) => Promise<{ data?: string; error?: string }> } }).trademaxDesktop;
          if (desk?.reportPdf) {
            const res = await desk.reportPdf(html);
            if (res.error || !res.data) throw new Error(res.error ?? 'No PDF.');
            const bin = atob(res.data);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            saveBlob(new Blob([bytes], { type: 'application/pdf' }), `${name}.pdf`);
          } else {
            // Outside the desktop app: open the report and let the browser save it as PDF.
            const w = window.open('', '_blank');
            if (!w) throw new Error('Allow pop-ups to print the PDF, or export HTML instead.');
            w.document.write(html);
            w.document.close();
            setTimeout(() => w.print(), 400);
          }
        }
      }
    } catch (e) {
      run?.notes.push(`Export ${kind.toUpperCase()} failed: ${String((e as Error).message ?? e).slice(0, 120)}`);
      render(false);
    }
  };
  const exportCsv = () => {
    if (!run) return;
    const ts = simulate(
      inPeriod(viewTrades(run)).filter((t) => match(t, filter)),
      opts(),
      period()[0],
    ).taken;
    const head = ['entry_utc', 'exit_utc', 'feed', 'market', 'strategy', 'side', 'entry', 'stop', 'target', 'exit_reason', 'r_gross', 'r_net', 'risk_usd', 'pnl_usd', 'balance_after'];
    const lines = ts.map((t) =>
      [new Date(t.tFill).toISOString(), new Date(t.tExit).toISOString(), t.venue, t.symbol, stratOf(t.strategy ?? '')?.name ?? '', t.dir === 1 ? 'long' : 'short', t.entry, t.noStop ? '' : t.sl, t.tp ?? '', t.how, t.r.toFixed(4), t.rNet.toFixed(4), t.riskUsd.toFixed(2), t.pnl.toFixed(2), t.balAfter.toFixed(2)]
        .map((x) => `"${String(x).replace(/"/g, '""')}"`)
        .join(','),
    );
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([[head.join(','), ...lines].join('\n')], { type: 'text/csv' }));
    a.download = `trademax-report-${dayStr(Date.now())}.csv`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  };

  view.addEventListener(
    'error',
    (e) => {
      const img = e.target as HTMLImageElement | null;
      if (!img || img.tagName !== 'IMG' || !img.parentElement?.classList.contains('rp-logo')) return;
      const alt = img.dataset.alt;
      if (alt) {
        delete img.dataset.alt;
        img.src = alt;
      } else img.remove();
    },
    true,
  );
  view.addEventListener('click', (e) => {
    const el = e.target as HTMLElement;
    const show = el.closest<HTMLElement>('[data-show]');
    if (show) {
      // Trades tab 📈: open the chart on that market, centred on the trade.
      chartKey = show.dataset.show ?? chartKey;
      chartFocus = Number(show.dataset.at) || 0;
      if (chartSpan > 800 || !Number.isFinite(chartSpan)) chartSpan = 300;
      tab = 'chart';
      render(false);
      return;
    }
    if (el.closest('[data-act="close"]')) {
      view.hidden = true;
      return;
    }
    if (el.closest('[data-act="chart-draw"]')) {
      chartDraw = !chartDraw;
      render(false);
      return;
    }
    if (el.closest('[data-act="chart-latest"]')) {
      chartFocus = 0;
      render(false);
      return;
    }
    const span = el.closest<HTMLElement>('[data-span]')?.dataset.span;
    if (span) {
      chartSpan = Number(span);
      render(false);
      return;
    }
    if (el.closest('[data-act="ap-run"]')) {
      void runPilot();
      return;
    }
    if (el.closest('[data-act="ap-lab"]')) {
      void runLab();
      return;
    }
    const apl = el.closest<HTMLElement>('[data-aplab]')?.dataset.aplab;
    if (apl !== undefined) {
      useMethod(Number(apl));
      return;
    }
    if (el.closest('[data-act="ap-find"]')) {
      void findRule();
      return;
    }
    if (el.closest('[data-act="ap-use"]')) {
      if (apCmp) useRule(apCmp.chosen);
      return;
    }
    if (el.closest('[data-act="ap-stop"]')) {
      apAc?.abort();
      return;
    }
    if (atUi.click(el) || (tab === 'top5' && top5.click(el))) return;
    if (el.closest('[data-act="pr-run"]')) {
      void runProp();
      return;
    }
    if (el.closest('[data-act="pr-planreset"]')) {
      Object.assign(prPlan, PLAN0);
      savePlan();
      prRows = undefined;
      render(false);
      return;
    }
    if (el.closest('[data-act="pr-stop"]')) {
      prAc?.abort();
      return;
    }
    const prA = el.closest<HTMLElement>('[data-prlink],[data-prcheck],[data-prconfirm],[data-predit],[data-prsave],[data-prreset]');
    if (prA) {
      e.preventDefault();
      const d = prA.dataset;
      if (d.prlink) openLink(d.prlink);
      else if (d.prcheck) {
        const f = propFirms().find((x) => x.id === d.prcheck);
        if (f) void checkFirms([f]);
      } else if (d.prconfirm) {
        confirmFirm(d.prconfirm);
        render(false);
      } else if (d.predit !== undefined) {
        prEdit = d.predit;
        render(false);
      } else if (d.prreset) {
        setProgramPhases(d.prreset, null);
        prEdit = '';
        render(false);
      } else if (d.prsave) {
        const form = view.querySelector<HTMLElement>(`[data-pe-form="${CSS.escape(d.prsave)}"]`);
        const p = propPrograms().find((x) => x.key === d.prsave);
        if (form && p) {
          const phases: PhaseRules[] = p.phases.map((ph) => ({ ...ph }));
          let bad = '';
          form.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-pe]').forEach((inp) => {
            const [is, k] = (inp.dataset.pe ?? '').split(':');
            const ph = phases[Number(is)] as unknown as Record<string, unknown>;
            if (!ph) return;
            const v = inp.value.trim();
            if (k === 'maxType') ph.maxType = v;
            else if (k === 'minDays') ph.minDays = Math.max(0, Math.round(Number(v) || 0));
            else if (k === 'maxDays') ph.maxDays = v === '' ? null : Math.max(1, Math.round(Number(v) || 0));
            else {
              const n = v === '' ? null : Number(v);
              if (n !== null && !(Number.isFinite(n) && n >= 0 && n <= 100)) bad = `${k}: ${v}`;
              ph[k] = n === null ? null : n / 100;
            }
          });
          if (bad) prErr = `Not a valid %: ${bad}`;
          else {
            setProgramPhases(p.key, phases);
            prEdit = '';
            prErr = '';
            prRows = undefined;
          }
          render(false);
        }
      }
      return;
    }
    if (el.closest('[data-act="par-run"]')) {
      void runParams();
      return;
    }
    if (el.closest('[data-act="par-stop"]')) {
      parAc?.abort();
      return;
    }
    const parA = el.closest<HTMLElement>('[data-parapply]')?.dataset.parapply;
    if (parA !== undefined) {
      const r = parShown[Number(parA)];
      if (r) applyParams(r);
      return;
    }
    const osub = el.closest<HTMLElement>('[data-optsub]')?.dataset.optsub;
    if (osub) {
      optSub = osub as OptSub;
      render(false);
      return;
    }
    const ofc = el.closest<HTMLElement>('[data-optfocus]')?.dataset.optfocus;
    if (ofc !== undefined) {
      const r = optShown[Number(ofc)];
      if (r) {
        optFocus = r.cand.key;
        optSub = 'winner';
        render(false);
        view.querySelector('.rp-osub')?.scrollIntoView({ block: 'start' });
      }
      return;
    }
    const oload = el.closest<HTMLElement>('[data-optload]')?.dataset.optload;
    if (oload) {
      const x = optSaved().find((q) => q.id === oload);
      if (x) {
        Object.assign(S, x.settings);
        save();
        syncPane();
        render(false);
      }
      return;
    }
    const odel = el.closest<HTMLElement>('[data-optdel]')?.dataset.optdel;
    if (odel) {
      putOptSaved(optSaved().filter((q) => q.id !== odel));
      render(false);
      return;
    }
    const ap = el.closest<HTMLElement>('[data-apply]')?.dataset.apply;
    if (ap !== undefined) {
      const r = optShown[Number(ap)];
      if (r) applyOpt(r);
      return;
    }
    const act = el.closest<HTMLElement>('[data-act]')?.dataset.act;
    if (act === 'opt-run') {
      void start('opt');
      return;
    }
    if (act === 'opt-stop') {
      ac?.abort();
      return;
    }
    if (act === 'opt-csv' || act === 'opt-xlsx') {
      exportOpt(act === 'opt-csv' ? 'csv' : 'xlsx');
      return;
    }
    if (act === 'opt-save') {
      saveOpt();
      optSub = 'saved';
      render(false);
      return;
    }
    if (act === 'snap') {
      const R = run;
      if (R) {
        const [a, b] = period();
        snapshot(kpis(simulate(inPeriod(viewTrades(R)).filter((t) => match(t, filter)), opts(), a), a, b));
        render(true);
      }
      return;
    }
    const load = el.closest<HTMLElement>('[data-load]')?.dataset.load;
    if (load) {
      const x = savedRuns().find((q) => q.id === load);
      if (x) {
        Object.assign(S, x.settings);
        save();
        stale = !!run;
        syncPane();
        render(false);
      }
      return;
    }
    const del = el.closest<HTMLElement>('[data-del]')?.dataset.del;
    if (del) {
      putSaved(savedRuns().filter((q) => q.id !== del));
      render(false);
      return;
    }
    if (act === 'analyse' && aiCtx) {
      void analyse(aiCtx.k, aiCtx.taken, aiCtx.base);
      return;
    }
    if (act === 'kumo' && aiCtx) {
      void askKumo(aiCtx.k);
      return;
    }
    const tb = el.closest<HTMLElement>('[data-tab]')?.dataset.tab as Tab | undefined;
    if (tb) {
      tab = tb;
      render(true);
      return;
    }
    const un = el.closest<HTMLElement>('[data-unf]')?.dataset.unf;
    if (un) {
      if (un === '*') filter = {};
      else delete filter[un as keyof Filter];
      render(true);
      return;
    }
    const d = el.closest<HTMLElement>('[data-f]');
    if (d?.dataset.f && d.dataset.v !== undefined) {
      const f = d.dataset.f as keyof Filter;
      filter = { ...filter, [f]: filter[f] === d.dataset.v ? undefined : d.dataset.v };
      render(true);
    }
  });
  const tip = document.createElement('div');
  tip.id = 'rpTip';
  tip.hidden = true;
  document.body.append(tip);
  const chartAt = (e: MouseEvent) => {
    const svg = (e.target as Element).closest?.('svg.rp-hov') as SVGSVGElement | null;
    const c = svg ? CHARTS.get(svg.dataset.chart ?? '') : undefined;
    if (!svg || !c) return undefined;
    const r = svg.getBoundingClientRect();
    const W = Number(svg.dataset.w);
    const L = Number(svg.dataset.l);
    const R = Number(svg.dataset.r);
    const xs = ((e.clientX - r.left) / r.width) * W;
    const f = Math.max(0, Math.min(1, (xs - L) / (W - L - R)));
    return { svg, c, t: c.x0 + f * (c.x1 - c.x0), xs: Math.max(L, Math.min(W - R, xs)) };
  };
  view.addEventListener('mousemove', (e) => {
    const h = chartAt(e);
    for (const l of Array.from(view.querySelectorAll<SVGLineElement>('.rp-cross'))) if (!h || l.ownerSVGElement !== h.svg) l.setAttribute('visibility', 'hidden');
    if (!h) {
      tip.hidden = true;
      return;
    }
    const cross = h.svg.querySelector<SVGLineElement>('.rp-cross');
    cross?.setAttribute('x1', String(h.xs));
    cross?.setAttribute('x2', String(h.xs));
    cross?.setAttribute('visibility', 'visible');
    const rows = h.c.series.map((s, i) => {
      let v = s.pts[0]?.[1];
      for (const [t, y] of s.pts) {
        if (t > h.t) break;
        v = y;
      }
      return `<div><i style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${s.color};margin-right:5px"></i>${esc(h.c.names?.[i] ?? '')} ${v !== undefined ? esc(h.c.yFmt(v)) : '–'}</div>`;
    });
    tip.innerHTML = `<div style="color:var(--muted);margin-bottom:3px">${when(h.t)} UTC · click: only ${monthName(monthOf(h.t))}</div>${rows.join('')}`;
    tip.hidden = false;
    tip.style.left = `${Math.min(e.clientX + 14, innerWidth - tip.offsetWidth - 8)}px`;
    tip.style.top = `${Math.max(8, e.clientY - tip.offsetHeight - 10)}px`;
  });
  view.addEventListener('mouseleave', () => (tip.hidden = true));
  view.addEventListener(
    'click',
    (e) => {
      const h = chartAt(e);
      if (h) {
        e.stopPropagation();
        const m = monthOf(h.t);
        filter = { ...filter, month: filter.month === m ? undefined : m };
        tip.hidden = true;
        render(true);
        return;
      }
      // Any report table sorts by the clicked column (numbers by value, text alphabetically; again = reverse).
      const th = (e.target as HTMLElement).closest('th');
      const table = th?.closest('table.rp-t');
      if (!th || !table) return;
      e.stopPropagation();
      const head = th.parentElement!;
      const col = Array.from(head.children).indexOf(th);
      const rows = Array.from(table.querySelectorAll('tr')).filter((tr) => tr !== head);
      const dir = th.dataset.dir === 'desc' ? 1 : -1;
      for (const x of Array.from(head.children) as HTMLElement[]) {
        if (x !== th) delete x.dataset.dir;
        x.textContent = (x.textContent ?? '').replace(/ [▲▼]$/, '');
      }
      th.dataset.dir = dir === -1 ? 'desc' : 'asc';
      th.textContent += dir === -1 ? ' ▼' : ' ▲';
      const val = (tr: Element): number | string => {
        const txt = (tr.children[col]?.textContent ?? '').trim();
        const n = Number(txt.replace(/[−–]/g, '-').replace(/← suggested|· ran out/g, '').replace(/[$,%R+\s]/g, ''));
        return txt && Number.isFinite(n) ? n : txt.toLowerCase();
      };
      rows.sort((p, q) => {
        const a = val(p);
        const b = val(q);
        return dir * (typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b)));
      });
      const parent = rows[0]?.parentElement;
      for (const r of rows) parent?.append(r);
    },
    true,
  );
  view.addEventListener('change', (e) => {
    const t = e.target as HTMLSelectElement;
    if (atUi.change(t)) return;
    if (t.id === 'rpChartMkt') {
      chartKey = t.value;
      chartFocus = 0;
      filter = { ...filter, symbol: undefined };
      render(false);
      return;
    }
    if (t.dataset.act === 'kumoN') kumoN = Number(t.value) || 10;
    if (t.dataset.act === 'opt-by') optBy = t.value as RankBy;
    if (t.dataset.act === 'opt-stops') optStops = (t as unknown as HTMLInputElement).checked;
    if (t.dataset.act === 'opt-min') optMin = Math.max(3, Math.min(200, Math.round(Number(t.value)) || 8));
    if (t.dataset.act === 'opt-w') {
      const k = t.dataset.w as keyof RankWeights;
      optW = { ...optW, [k]: Math.max(0, Math.min(5, Number(t.value) || 0)) };
    }
    if (t.dataset.act === 'opt-folds') optFolds = Number(t.value) || 5;
    if (t.dataset.act === 'ap-look') apLook = Number(t.value) || 14;
    if (t.dataset.act === 'ap-test') apTest = Number(t.value) || 30;
    if (t.dataset.act === 'ap-share') apShare = Number(t.value) || 1 / 3;
    if (t.dataset.act === 'ap-rank') apRank = t.value as ApRank;
    if (t.dataset.act === 'ap-stick') apStick = Number(t.value) || 0;
    if (t.dataset.act === 'ap-recent') apRecent = Number(t.value) || 0;
    if (t.dataset.act === 'ap-minnet') apMinNet = Number(t.value) || 0;
    if (t.dataset.act === 'ap-hold') apHold = Number(t.value) || 1;
    if (t.dataset.act === 'ap-gate') apGate = (t as unknown as HTMLInputElement).checked;
    if (t.dataset.act === 'ap-cons') apCons = Number(t.value) || 0;
    if (t.dataset.act === 'ap-topk') apTopK = Number(t.value) || 1;
    // A rule change re-simulates at once on the built pool (no new downloads or search).
    if (/^ap-(share|rank|stick|recent|minnet|look|test|hold|gate|cons|topk)$/.test(t.dataset.act ?? '') && apPool && !apBusy) ap = apSimulate(apPool.pool, apRule());
    if (t.dataset.act === 'opt-anch') optAnchored = (t as unknown as HTMLInputElement).checked;
    if (t.dataset.act === 'opt-pareto') optParetoOnly = (t as unknown as HTMLInputElement).checked;
    if (t.dataset.act === 'pr-risk') prRisk = t.value === 'auto' ? 'auto' : Number(t.value) || 1;
    if (t.dataset.act === 'pr-cost') prCost = Math.max(0, Math.min(1, Number(t.value) || 0));
    if (t.dataset.act === 'pr-market') prMarket = t.value === 'forex' || t.value === 'futures' ? t.value : 'all';
    if (t.dataset.act === 'pr-riskn') {
      const v = Number(t.value);
      if (t.value.trim() && Number.isFinite(v) && v > 0) prRisk = Math.min(10, Math.round(v * 100) / 100);
    }
    const pv = (v: string) => (v === '' ? null : Number(v));
    if (t.dataset.act === 'pr-within') prPlan.within = pv(t.value);
    if (t.dataset.act === 'pr-maxtr') prPlan.maxTrades = pv(t.value);
    if (t.dataset.act === 'pr-dstop') prPlan.dayStop = pv(t.value);
    if (t.dataset.act === 'pr-dlock') prPlan.dayLock = pv(t.value);
    if (t.dataset.act === 'pr-comp') prPlan.compound = (t as unknown as HTMLInputElement).checked;
    if (t.dataset.act === 'pr-kind') prPlan.kind = (['all', '1', '2', '3', 'instant'].includes(t.value) ? t.value : 'all') as PropPlan['kind'];
    if (t.dataset.act === 'pr-firm') prPlan.firm = t.value;
    if (t.dataset.act === 'pr-strat') prPlan.strategy = t.value;
    if (t.dataset.act === 'pr-minpass') prPlan.minPass = Number(t.value) || 0;
    if (t.dataset.act === 'pr-size') prPlan.size = Number(t.value) || 0;
    if (t.dataset.act === 'pr-legacy') prPlan.legacy = (t as unknown as HTMLInputElement).checked;
    if (t.dataset.act?.startsWith('pr-')) savePlan();
    if (t.dataset.act?.startsWith('pr-') && t.dataset.act !== 'pr-minpass') prRows = undefined;
    if (t.dataset.act === 'par-st') {
      parSt = t.value;
      parRes = undefined;
      parStep = '';
      parErr = '';
    }
    if (t.dataset.act === 'par-by') parBy = (PARAM_RANK.find(([v]) => v === t.value)?.[0] ?? 'score') as ParamRank;
    if (t.dataset.act === 'par-min') parMin = Math.max(3, Math.min(500, Math.round(Number(t.value)) || 20));
    if (t.dataset.act === 'par-max') parMax = Number(t.value) || 300;
    if (t.dataset.act === 'par-vary' && t.dataset.pk) parVary[t.dataset.pk] = (t as unknown as HTMLInputElement).checked;
    render(false);
  });
  view.addEventListener('input', (e) => {
    const t = e.target as HTMLInputElement;
    if (t.id !== 'rpQ') return;
    tradeQuery = t.value;
    const pos = t.selectionStart;
    render(false);
    const q = view.querySelector<HTMLInputElement>('#rpQ');
    q?.focus();
    if (pos !== null) q?.setSelectionRange(pos, pos);
  });
  addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !view.hidden && !pop && !(e.target as HTMLElement).closest?.('input,select,textarea')) view.hidden = true;
  });
  syncPane();
}
