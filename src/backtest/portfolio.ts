import { localTime } from '../core/session';
import { Trade } from '../core/types';
import { CreamerConfig } from '../strategy/creamer';
import { DEFAULT_RISK, RiskConfig } from '../strategy/risk';
import { assertStrategy, RuleStrategy, RuleStrategyInput } from '../strategy/rules';
import { BacktestResult, BacktestTrade, PreparedReplay, runBacktest } from './engine';
import { resolveRuleRisk, ruleTimeframe, runRuleBacktest } from './rulesBacktest';
import { BacktestStats, computeStats, equityCurve, EquityPoint } from './stats';

/**
 * Multi-symbol portfolio backtest. Each symbol is backtested independently with the same strategy (rule JSON or
 * the Creamer engine); the closed trades are then merged into one account in chronological order:
 *
 *   1. all trades sorted by entry time (ties: dataset order)
 *   2. maxConcurrent: a trade is skipped while `maxConcurrent` accepted positions are still open
 *      (a position exiting at the same timestamp frees its slot)
 *   3. allocation
 *        'equal'      — capital split equally into one sleeve per symbol; each trade keeps its simulated
 *                        currency P&L (native contract sizing of that symbol's riskPerTrade / pointValue)
 *        'fixed-risk' — every trade risks the same cash amount: portfolio P&L = net R × riskPerTrade,
 *                        so symbols with different point values / volatility contribute equal risk
 *   4. merged equity = startingCapital + cumulative P&L at each accepted trade's exit time
 *
 * Simplification: per-symbol simulations do not see the portfolio (skipped trades do not change a symbol's own
 * later trades, and there is no cross-symbol margin model).
 */

export interface PortfolioDataset {
  symbol: string;
  trades: readonly Trade[] | PreparedReplay;
  rowSize: number;
  /** Per-symbol point value (overrides risk.pointValue for this symbol). */
  pointValue?: number;
  /** Per-symbol slippage in rows (× rowSize). Overrides opts.slippageRows. */
  slippageRows?: number;
  /** Per-symbol round-turn commission per contract. Overrides opts.commissionPerContract. */
  commissionPerContract?: number;
}

export type PortfolioStrategy = RuleStrategy | RuleStrategyInput | 'creamer' | { type: 'creamer'; config?: Partial<CreamerConfig> };

export interface PortfolioOptions {
  startingCapital?: number;
  /** Default 'equal'. */
  allocation?: 'equal' | 'fixed-risk';
  /** Max simultaneously open positions across symbols. Default unlimited. */
  maxConcurrent?: number;
  /** Bar timeframe; rules default to strategy.timeframeMs, Creamer to 60 s. */
  timeframeMs?: number;
  /** Merged over DEFAULT_RISK (← strategy.risk for rule strategies). */
  risk?: Partial<RiskConfig>;
  commissionPerContract?: number;
  /** Slippage in rows. Default 0. */
  slippageRows?: number;
  /** Time zone for daily P&L buckets (correlation). Default UTC. */
  tz?: string;
}

export interface PortfolioTrade extends BacktestTrade {
  symbol: string;
  /** P&L credited to the portfolio after allocation. */
  portfolioPnl: number;
}

export interface PortfolioSymbolResult {
  symbol: string;
  /** Stand-alone backtest of this symbol (its own capital sleeve). */
  result: BacktestResult;
  taken: number;
  skipped: number;
  /** Sum of portfolioPnl of the accepted trades. */
  portfolioPnl: number;
}

export interface PortfolioResult {
  symbols: PortfolioSymbolResult[];
  /** Accepted trades in exit-time order (the order the equity curve applies them). */
  trades: PortfolioTrade[];
  /** Trades rejected by maxConcurrent. */
  skipped: PortfolioTrade[];
  equity: EquityPoint[];
  stats: BacktestStats;
  /** Pearson correlation of per-symbol daily portfolio P&L over days on which any symbol closed a trade. */
  correlation: { symbols: string[]; matrix: number[][] };
  daily: { days: string[]; pnl: Record<string, number[]> };
}

function isCreamer(s: PortfolioStrategy): s is 'creamer' | { type: 'creamer'; config?: Partial<CreamerConfig> } {
  return s === 'creamer' || (typeof s === 'object' && s !== null && (s as { type?: unknown }).type === 'creamer');
}

export function runPortfolio(datasets: readonly PortfolioDataset[], strategy: PortfolioStrategy, opts: PortfolioOptions = {}): PortfolioResult {
  if (datasets.length === 0) throw new Error('runPortfolio: no datasets');
  const names = new Set<string>();
  for (const d of datasets) {
    if (names.has(d.symbol)) throw new Error(`runPortfolio: duplicate symbol '${d.symbol}'`);
    names.add(d.symbol);
  }
  const capital = opts.startingCapital ?? 10_000;
  const allocation = opts.allocation ?? 'equal';
  const sleeve = allocation === 'equal' ? capital / datasets.length : capital;
  const maxConcurrent = opts.maxConcurrent && opts.maxConcurrent > 0 ? opts.maxConcurrent : Infinity;

  const rule = isCreamer(strategy) ? undefined : assertStrategy(strategy);
  const creamerCfg = isCreamer(strategy) && typeof strategy === 'object' ? strategy.config : undefined;

  const perSymbol = datasets.map((d) => {
    const slippage = (d.slippageRows ?? opts.slippageRows ?? 0) * d.rowSize;
    const commissionPerContract = d.commissionPerContract ?? opts.commissionPerContract ?? 0;
    let result: BacktestResult;
    let riskPerTrade: number;
    if (rule) {
      const base = { timeframeMs: opts.timeframeMs, rowSize: d.rowSize, risk: opts.risk, pointValue: d.pointValue, commissionPerContract, slippage, startingCapital: sleeve };
      riskPerTrade = resolveRuleRisk(rule, base).riskPerTrade;
      result = runRuleBacktest(d.trades, rule, { ...base, timeframeMs: ruleTimeframe(rule, base) });
    } else {
      riskPerTrade = { ...DEFAULT_RISK, ...opts.risk }.riskPerTrade;
      result = runBacktest(d.trades, {
        timeframeMs: opts.timeframeMs ?? 60_000,
        rowSize: d.rowSize,
        strategy: creamerCfg,
        risk: opts.risk,
        pointValue: d.pointValue,
        commissionPerContract,
        slippage,
        startingCapital: sleeve,
      });
    }
    return { d, result, riskPerTrade };
  });

  const all: Array<PortfolioTrade & { k: number }> = [];
  perSymbol.forEach(({ d, result, riskPerTrade }, k) => {
    for (const t of result.trades)
      all.push({ ...t, symbol: d.symbol, portfolioPnl: allocation === 'fixed-risk' ? t.r * riskPerTrade : t.pnl, k });
  });
  all.sort((a, b) => a.entryTs - b.entryTs || a.k - b.k || a.exitTs - b.exitTs);

  const accepted: PortfolioTrade[] = [];
  const skipped: PortfolioTrade[] = [];
  let openExits: number[] = [];
  for (const { k, ...t } of all) {
    openExits = openExits.filter((x) => x > t.entryTs);
    if (openExits.length >= maxConcurrent) {
      skipped.push(t);
      continue;
    }
    openExits.push(t.exitTs);
    accepted.push(t);
  }
  accepted.sort((a, b) => a.exitTs - b.exitTs || a.entryTs - b.entryTs);

  const statTrades = accepted.map((t) => ({ r: t.r, pnl: t.portfolioPnl, exitTs: t.exitTs }));
  const firstTs = Math.min(
    ...datasets.map((d) => {
      const tr = 'closeAt' in d.trades ? d.trades.trades : d.trades;
      return tr.length ? tr[0].ts : Infinity;
    }),
  );
  const equity = equityCurve(statTrades, capital, Number.isFinite(firstTs) ? firstTs : 0);
  const stats = computeStats(statTrades, { startingCapital: capital });

  // Daily P&L per symbol and correlation.
  const tz = opts.tz ?? 'UTC';
  const symbols = datasets.map((d) => d.symbol);
  const byDay = new Map<string, Map<string, number>>();
  for (const t of accepted) {
    const day = localTime(t.exitTs, tz).date;
    let m = byDay.get(day);
    if (!m) byDay.set(day, (m = new Map()));
    m.set(t.symbol, (m.get(t.symbol) ?? 0) + t.portfolioPnl);
  }
  const days = [...byDay.keys()].sort();
  const pnl: Record<string, number[]> = {};
  for (const s of symbols) pnl[s] = days.map((day) => byDay.get(day)!.get(s) ?? 0);
  const matrix = symbols.map((a) => symbols.map((b) => pearson(pnl[a], pnl[b])));

  return {
    symbols: perSymbol.map(({ d, result }) => {
      const mine = accepted.filter((t) => t.symbol === d.symbol);
      return {
        symbol: d.symbol,
        result,
        taken: mine.length,
        skipped: skipped.filter((t) => t.symbol === d.symbol).length,
        portfolioPnl: mine.reduce((s, t) => s + t.portfolioPnl, 0),
      };
    }),
    trades: accepted,
    skipped,
    equity,
    stats,
    correlation: { symbols, matrix },
    daily: { days, pnl },
  };
}

/** Pearson correlation; NaN when either series has zero variance or fewer than 2 points. */
export function pearson(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 2) return NaN;
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) {
    ma += a[i];
    mb += b[i];
  }
  ma /= n;
  mb /= n;
  let sab = 0, saa = 0, sbb = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma;
    const y = b[i] - mb;
    sab += x * y;
    saa += x * x;
    sbb += y * y;
  }
  return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : NaN;
}
