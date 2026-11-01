import { FootprintAggregator } from '../core/footprint';
import { FootprintBar, PriceGrid, Trade } from '../core/types';
import { Fill, PaperBroker } from '../exec/paper';
import { CreamerConfig, CreamerEngine, DEFAULT_CREAMER, StrategyEvent } from '../strategy/creamer';
import { DEFAULT_RISK, RiskConfig, RiskManager } from '../strategy/risk';
import { BacktestStats, computeStats, equityCurve, EquityPoint } from './stats';

/**
 * Event-driven backtester. Replays a trade tape through the *same* code path as `app.ts`:
 *   trade → FootprintAggregator.add → (closed bar → CreamerEngine.onBarClose) → PaperBroker.onTrade
 * so there is no separate backtest logic and no look-ahead: the strategy only sees closed bars and
 * the broker fills against prints that come after the decision.
 */

export interface BacktestOptions {
  timeframeMs: number;
  rowSize: number;
  /** Merged over DEFAULT_CREAMER. */
  strategy?: Partial<CreamerConfig>;
  /** Merged over DEFAULT_RISK. */
  risk?: Partial<RiskConfig>;
  /** Round-turn commission per contract (entry + exit), account currency. Default 0. */
  commissionPerContract?: number;
  /** Adverse slippage in price units on market entries, stops and the end-of-data close. Default 0. */
  slippage?: number;
  /** Currency per 1.0 price move per contract; overrides `risk.pointValue` so sizing and P&L agree. */
  pointValue?: number;
  /** Equity at the start of the run (for the equity curve and drawdown %). Default 10,000. */
  startingCapital?: number;
  /** Close a position still open at the end of the data at the last print (exitKind 'end'). Default true. */
  closeAtEnd?: boolean;
  /** Receives strategy events (diagnostics). Off by default: events are formatted per bar. */
  onEvent?: (e: StrategyEvent) => void;
}

export type ExitKind = 'stop' | 'target' | 'flatten' | 'end';

/** One completed round trip. */
export interface BacktestTrade {
  entryTs: number;
  exitTs: number;
  side: 'long' | 'short';
  qty: number;
  /** Fill prices, slippage included. */
  entry: number;
  exit: number;
  /** Initial risk per unit, |entry − initial stop|. */
  risk: number;
  /** Net R: pnl / (risk × qty × pointValue), i.e. after commission. */
  r: number;
  /** Price-only R as the broker reports it: (exit − entry)·dir / risk. */
  rGross: number;
  /** Net currency P&L: points × qty × pointValue − commission. */
  pnl: number;
  commission: number;
  /** Maximum adverse / favourable excursion in (gross) R, from every print while the position was open. MAE ≤ 0 ≤ MFE. */
  mae: number;
  mfe: number;
  exitKind: ExitKind;
  reason?: string;
}

export interface BacktestResult {
  trades: BacktestTrade[];
  /** Starting point plus one point per closed trade (at exitTs). */
  equity: EquityPoint[];
  stats: BacktestStats;
  bars: number;
  ticks: number;
}

/**
 * Trades bucketed into footprint bars once, so many backtests (optimiser, walk-forward) with the same
 * timeframe/rowSize skip re-aggregation. `closeAt[k]` is the index of the trade that closes `closed[k]`;
 * the replay hands `closed[k]` to the strategy right before broker.onTrade(trades[closeAt[k]]),
 * exactly as FootprintAggregator.add reports `closed` for that trade.
 */
export interface PreparedReplay {
  readonly trades: readonly Trade[];
  readonly timeframeMs: number;
  readonly rowSize: number;
  readonly closeAt: Int32Array;
  readonly closed: readonly FootprintBar[];
}

/**
 * Aggregate a tape into bars. Input must be time-ordered; an unsorted tape is stably sorted (copy) first,
 * because a late print would otherwise mutate a bar the strategy already saw (look-ahead in a precomputed replay).
 */
export function prepareReplay(trades: readonly Trade[], timeframeMs: number, rowSize: number): PreparedReplay {
  const tape = isSorted(trades) ? trades : [...trades].sort((a, b) => a.ts - b.ts);
  const fp = new FootprintAggregator(new PriceGrid(rowSize), timeframeMs, 2);
  const closeAt: number[] = [];
  const closed: FootprintBar[] = [];
  for (let i = 0; i < tape.length; i++) {
    const u = fp.add(tape[i]);
    if (u.closed) {
      closeAt.push(i);
      closed.push(u.closed);
    }
  }
  return { trades: tape, timeframeMs, rowSize, closeAt: Int32Array.from(closeAt), closed };
}

function isSorted(t: readonly Trade[]): boolean {
  for (let i = 1; i < t.length; i++) if (t[i].ts < t[i - 1].ts) return false;
  return true;
}

/** Strategy and risk configs after merging options over the defaults (pointValue override applied). */
export function resolveConfigs(opts: BacktestOptions): { strategy: CreamerConfig; risk: RiskConfig } {
  const strategy = { ...DEFAULT_CREAMER, ...opts.strategy };
  const risk = { ...DEFAULT_RISK, ...opts.risk };
  if (opts.pointValue !== undefined) risk.pointValue = opts.pointValue;
  return { strategy, risk };
}

/**
 * Run one backtest. Accepts a raw tape or a PreparedReplay; a prepared replay must have been built with
 * the same timeframeMs/rowSize. Optional `range` restricts *recorded* trades to entries in [from, to)
 * while the whole tape still drives the engine (used by walk-forward for warm-up history).
 */
export function runBacktest(
  data: readonly Trade[] | PreparedReplay,
  opts: BacktestOptions,
  range?: { from: number; to: number },
): BacktestResult {
  const rep = 'closeAt' in data ? data : prepareReplay(data, opts.timeframeMs, opts.rowSize);
  if (rep.timeframeMs !== opts.timeframeMs || rep.rowSize !== opts.rowSize)
    throw new Error('PreparedReplay timeframe/rowSize differ from backtest options');

  const { strategy, risk: riskCfg } = resolveConfigs(opts);
  const pv = riskCfg.pointValue;
  const commissionRT = opts.commissionPerContract ?? 0;
  const slippage = opts.slippage ?? 0;
  const capital = opts.startingCapital ?? 10_000;

  const grid = new PriceGrid(opts.rowSize);
  const broker = new PaperBroker(slippage);
  const risk = new RiskManager(riskCfg);
  const engine = new CreamerEngine(strategy, grid, risk, broker);
  if (opts.onEvent) engine.onEvent(opts.onEvent);

  const out: BacktestTrade[] = [];
  let open: { entryTs: number; side: 'long' | 'short'; qty: number; entry: number; risk: number; lo: number; hi: number } | undefined;
  let px = 0; // price of the print currently being processed

  const record = (kind: ExitKind, exitPx: number, exitTs: number, reason?: string) => {
    const o = open!;
    open = undefined;
    const dir = o.side === 'long' ? 1 : -1;
    const lo = Math.min(o.lo, exitPx);
    const hi = Math.max(o.hi, exitPx);
    const commission = commissionRT * o.qty;
    const pnl = (exitPx - o.entry) * dir * o.qty * pv - commission;
    const riskCash = o.risk * o.qty * pv;
    if (range && (o.entryTs < range.from || o.entryTs >= range.to)) return;
    out.push({
      entryTs: o.entryTs,
      exitTs,
      side: o.side,
      qty: o.qty,
      entry: o.entry,
      exit: exitPx,
      risk: o.risk,
      r: riskCash > 0 ? pnl / riskCash : 0,
      rGross: o.risk > 0 ? ((exitPx - o.entry) * dir) / o.risk : 0,
      pnl,
      commission,
      mae: o.risk > 0 ? Math.min(0, (dir > 0 ? lo - o.entry : o.entry - hi) / o.risk) : 0,
      mfe: o.risk > 0 ? Math.max(0, (dir > 0 ? hi - o.entry : o.entry - lo) / o.risk) : 0,
      exitKind: kind,
      reason,
    });
  };

  // Registered after the engine's own listener, so the engine has already updated risk state.
  broker.onFill((f: Fill) => {
    if (f.kind === 'entry') {
      const pos = broker.position!;
      open = { entryTs: f.ts, side: f.side, qty: f.qty, entry: f.price, risk: pos.risk, lo: f.price, hi: f.price };
      return;
    }
    if (open) {
      open.lo = Math.min(open.lo, px);
      open.hi = Math.max(open.hi, px);
      record(f.kind, f.price, f.ts, f.reason);
    }
  });

  const { trades, closeAt, closed } = rep;
  let k = 0;
  let nextClose = closeAt.length > 0 ? closeAt[0] : -1;
  for (let i = 0; i < trades.length; i++) {
    const t = trades[i];
    if (i === nextClose) {
      engine.onBarClose(closed[k++]);
      nextClose = k < closeAt.length ? closeAt[k] : -1;
    }
    px = t.price;
    broker.onTrade(t);
    if (open) {
      if (t.price < open.lo) open.lo = t.price;
      if (t.price > open.hi) open.hi = t.price;
    }
  }

  if (open && (opts.closeAtEnd ?? true) && trades.length > 0) {
    const last = trades[trades.length - 1];
    const exitPx = open.side === 'long' ? last.price - slippage : last.price + slippage;
    record('end', exitPx, last.ts, 'end of data');
  }

  const startTs = range ? range.from : trades.length > 0 ? trades[0].ts : 0;
  return {
    trades: out,
    equity: equityCurve(out, capital, startTs),
    stats: computeStats(out, { startingCapital: capital }),
    bars: closed.length,
    ticks: trades.length,
  };
}
