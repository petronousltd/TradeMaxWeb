/**
 * Backtest report maths (pure): turns a strategy's closed trades (R multiples with fill / exit times, many markets)
 * into one account run and the report's KPIs. Used by src/ui/reportMount.ts (the Report ribbon tab). The single-market
 * rule backtester has its own simpler stats in src/backtest/.
 *  - simulate(): one account, fixed-$ or %-of-balance risk per trade, costs per trade, a cap on trades open at once;
 *    a trade is taken only if the free balance (balance − risk already committed) still covers its risk and costs.
 *    Settles each trade at its exit; an entry and an exit on the same bar settle in that order.
 *  - kpis(): returns, CAGR, win rate with a 95 % Wilson interval, profit factor, expectancy, payoff, drawdown ($, %,
 *    duration, time under water), Sharpe / Sortino / Calmar on daily returns, Ulcer index and Martin ratio, SQN,
 *    t-statistic and p-value of the mean R, Kelly fraction, streaks, skew / kurtosis, exposure and concurrency, and
 *    breakdowns by side, market, month, weekday and hour.
 *  - monteCarlo(): resamples the taken trades' net R (with replacement, seeded) to show the spread of outcomes: end
 *    balance and drawdown percentiles and the chance of running out of money.
 */

export interface BtTrade {
  symbol: string;
  venue: string;
  /** Report strategy id (for comparisons and drill-down). */
  strategy?: string;
  dir: 1 | -1;
  entry: number;
  sl: number;
  tp?: number;
  /** Result in R (before costs). */
  r: number;
  how: string;
  tFill: number;
  tExit: number;
  /** Still open at the last bar (r = unrealised R at the last close) — chart only, never in the statistics. */
  open?: boolean;
  /** A setup waiting to fill (tFill = the last bar). */
  pending?: boolean;
  /** The strategy has no stop: `sl` is one ATR away, only there to say what 1R is. */
  noStop?: boolean;
  /** The strategy's own drawing of this setup (what its chart overlay shows), for the Report chart. */
  draw?: SetupDraw[];
  /** Exit under each stop-management rule (key from stopMgmt.stopKey) where it differs from the strategy's own. */
  alt?: Record<string, { r: number; tExit: number; how: string }>;
}

/** Drawing colours: bull / bear (direction), key (levels, ranges), info (context). */
export type DrawTone = 'bull' | 'bear' | 'key' | 'info';
/**
 * One piece of a strategy's setup drawing, in time (ms, bar open) and price:
 *  - zone: a box (POI, order block, FVG, supply / demand, range);
 *  - line: a level or a segment (p1 ≠ p0 = sloped, e.g. a pattern leg); dashed for projected / invalidated;
 *  - mark: a labelled point (sweep, CISD, BOS, pattern point X/A/B/C/D).
 * Keep a setup to a handful of pieces (≤ 8): every trade in a long backtest carries its own.
 */
export type SetupDraw =
  | { k: 'zone'; t0: number; t1: number; p0: number; p1: number; tone?: DrawTone; label?: string }
  | { k: 'line'; t0: number; t1: number; p0: number; p1?: number; tone?: DrawTone; dash?: boolean; label?: string }
  | { k: 'mark'; t: number; p: number; label: string; tone?: DrawTone; below?: boolean };

/**
 * How each trade is sized:
 *  - 'fixed': risk `risk` dollars (stop-out = −risk);
 *  - 'percent': risk `risk` % of the balance when the trade opens;
 *  - 'notional': `risk` USD of margin × leverage = the order value (an exchange's "Amount");
 *  - 'margin': `risk` % of the balance as margin × leverage (an exchange's 25 / 50 / 75 / 100 % buttons);
 *  - 'contracts': `risk` futures contracts × pointValue $ per 1.0 price move.
 */
export type Sizing = 'fixed' | 'percent' | 'notional' | 'margin' | 'contracts';
export interface SimOpts {
  balance: number;
  sizing: Sizing;
  risk: number;
  /** Commission + spread per trade, in dollars. */
  costPerTrade: number;
  /** Most trades open at once (0 = no cap). */
  maxOpen: number;
  /** Leverage for 'notional' / 'margin' (default 10). */
  leverage?: number;
  /** Exchange fee per side, % of the order value ('notional' / 'margin'). */
  feePct?: number;
  /** Maintenance margin, % of the order value (default 0.5): sets the liquidation price. */
  mmPct?: number;
  /** Futures: $ per 1.0 price move per contract (default 1) and commission $ per contract round trip. */
  pointValue?: number;
  commission?: number;
}

export interface SimTrade extends BtTrade {
  riskUsd: number;
  /** Costs of this trade ($): cost per trade + exchange fees or futures commission. */
  cost: number;
  /** Order value ($) for leveraged sizing. */
  orderValue?: number;
  /** The stop was beyond the liquidation price and the trade lost: the margin is gone instead of 1R. */
  liquidated?: boolean;
  pnl: number;
  /** R after costs. */
  rNet: number;
  balAfter: number;
}

export interface SimResult {
  opts: SimOpts;
  taken: SimTrade[];
  skipped: number;
  skippedCap: number;
  skippedMoney: number;
  /** Balance after each exit (time, balance), starting with (from, balance). */
  curve: Array<[number, number]>;
  end: number;
  /** When the account could no longer fund a trade (undefined if never). */
  ruinAt?: number;
  maxOpen: number;
  /** Time with at least one trade open (ms). */
  exposureMs: number;
  /** Trades whose stop sat beyond the liquidation price (leveraged sizing). */
  stopBeyondLiq: number;
  liquidations: number;
}

interface Sized {
  riskUsd: number;
  cost: number;
  /** Money the trade ties up while open (margin for leveraged sizing, else the risk). */
  hold: number;
  orderValue?: number;
  /** Adverse move (fraction of entry) that liquidates; undefined when not leveraged. */
  liqFrac?: number;
}
/** Size of one trade on the current balance (see Sizing). */
export function sizeTrade(o: SimOpts, t: Pick<BtTrade, 'entry' | 'sl'>, bal: number): Sized {
  const dist = Math.abs(t.entry - t.sl);
  const d = t.entry > 0 ? dist / t.entry : 0;
  switch (o.sizing) {
    case 'notional':
    case 'margin': {
      const lev = Math.max(1, o.leverage ?? 10);
      const margin = o.sizing === 'notional' ? o.risk : (bal * o.risk) / 100;
      const orderValue = margin * lev;
      return { riskUsd: orderValue * d, cost: o.costPerTrade + 2 * orderValue * ((o.feePct ?? 0) / 100), hold: margin, orderValue, liqFrac: Math.max(0, 1 / lev - (o.mmPct ?? 0.5) / 100) };
    }
    case 'contracts': {
      const riskUsd = o.risk * (o.pointValue ?? 1) * dist;
      return { riskUsd, cost: o.costPerTrade + o.risk * (o.commission ?? 0), hold: riskUsd };
    }
    case 'percent': {
      const riskUsd = (bal * o.risk) / 100;
      return { riskUsd, cost: o.costPerTrade, hold: riskUsd };
    }
    default:
      return { riskUsd: o.risk, cost: o.costPerTrade, hold: o.risk };
  }
}

const riskOf = (o: SimOpts, bal: number) => (o.sizing === 'fixed' ? o.risk : (bal * o.risk) / 100);

export function simulate(trades: readonly BtTrade[], opts: SimOpts, from: number): SimResult {
  type Ev = { t: number; o: number; x: BtTrade };
  const ev: Ev[] = [];
  for (const x of trades) {
    ev.push({ t: x.tFill, o: 1, x });
    ev.push({ t: x.tExit, o: x.tExit === x.tFill ? 2 : 0, x });
  }
  ev.sort((a, b) => a.t - b.t || a.o - b.o);
  let bal = opts.balance;
  let committed = 0;
  const open = new Map<BtTrade, Sized>();
  let stopBeyondLiq = 0;
  let liquidations = 0;
  const taken: SimTrade[] = [];
  let skippedCap = 0;
  let skippedMoney = 0;
  let maxOpen = 0;
  let ruinAt: number | undefined;
  let exposureMs = 0;
  let openSince = 0;
  const curve: Array<[number, number]> = [[from, bal]];
  for (const e of ev) {
    if (e.o === 1) {
      if (opts.maxOpen > 0 && open.size >= opts.maxOpen) {
        skippedCap++;
        continue;
      }
      const z = sizeTrade(opts, e.x, bal);
      if (!(z.riskUsd > 0) || bal - committed < z.hold + z.cost) {
        skippedMoney++;
        // Nothing open and the balance cannot fund this trade: the account is out.
        if (ruinAt === undefined && open.size === 0 && (bal <= 0 || bal < z.hold + z.cost)) ruinAt = e.t;
        continue;
      }
      if (open.size === 0) openSince = e.t;
      open.set(e.x, z);
      committed += z.hold;
      maxOpen = Math.max(maxOpen, open.size);
    } else {
      const z = open.get(e.x);
      if (z === undefined) continue;
      open.delete(e.x);
      committed -= z.hold;
      if (open.size === 0) exposureMs += e.t - openSince;
      const d = e.x.entry > 0 ? Math.abs(e.x.entry - e.x.sl) / e.x.entry : 0;
      const beyond = z.liqFrac !== undefined && d >= z.liqFrac;
      if (beyond) stopBeyondLiq++;
      // A losing trade whose stop sat beyond the liquidation price is liquidated first: the whole margin is lost.
      const liquidated = beyond && e.x.r < 0;
      if (liquidated) liquidations++;
      const pnl = liquidated ? -z.hold - z.cost : e.x.r * z.riskUsd - z.cost;
      bal += pnl;
      taken.push({ ...e.x, ...(liquidated ? { how: 'liquidated' } : {}), riskUsd: z.riskUsd, cost: z.cost, orderValue: z.orderValue, liquidated: liquidated || undefined, pnl, rNet: pnl / z.riskUsd, balAfter: bal });
      curve.push([e.t, bal]);
    }
  }
  return { opts, taken, skipped: skippedCap + skippedMoney, skippedCap, skippedMoney, curve, end: bal, ruinAt, maxOpen, exposureMs, stopBeyondLiq, liquidations };
}

// ── Statistics helpers ─────────────────────────────────────────────────────────

const mean = (a: readonly number[]) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
function sd(a: readonly number[]): number {
  if (a.length < 2) return 0;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1));
}
/** Standard normal CDF (Abramowitz–Stegun 7.1.26 erf, |error| < 1.5e-7). */
export function normCdf(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}
/** Two-sided p-value of a t statistic with `df` degrees of freedom (Fisher's normal approximation of Student's t). */
export function pValueT(t: number, df: number): number {
  if (!Number.isFinite(t) || df < 1) return 1;
  const z = (t * (1 - 1 / (4 * df))) / Math.sqrt(1 + (t * t) / (2 * df));
  return Math.min(1, 2 * (1 - normCdf(Math.abs(z))));
}
/** 95 % Wilson score interval of a proportion, in %. */
export function wilson(k: number, n: number): [number, number] {
  if (!n) return [0, 0];
  const z = 1.959964;
  const p = k / n;
  const den = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / den;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / den;
  return [Math.max(0, c - h) * 100, Math.min(1, c + h) * 100];
}

export interface Group {
  key: string;
  n: number;
  wins: number;
  winRate: number;
  pnl: number;
  r: number;
}
function groupBy(ts: readonly SimTrade[], keyOf: (t: SimTrade) => string): Group[] {
  const m = new Map<string, SimTrade[]>();
  for (const t of ts) {
    const k = keyOf(t);
    const a = m.get(k);
    if (a) a.push(t);
    else m.set(k, [t]);
  }
  return [...m.entries()].map(([key, a]) => {
    const wins = a.filter((t) => t.pnl > 0).length;
    return { key, n: a.length, wins, winRate: (wins / a.length) * 100, pnl: a.reduce((s, t) => s + t.pnl, 0), r: a.reduce((s, t) => s + t.rNet, 0) };
  });
}

export interface Kpis {
  start: number;
  end: number;
  net: number;
  returnPct: number;
  cagrPct: number;
  days: number;
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  winCi: [number, number];
  grossProfit: number;
  grossLoss: number;
  profitFactor: number;
  expectancyUsd: number;
  expectancyR: number;
  avgWinUsd: number;
  avgLossUsd: number;
  avgWinR: number;
  avgLossR: number;
  payoff: number;
  /** Win rate needed to break even at this payoff ratio, %. */
  breakEvenWin: number;
  largestWin: number;
  largestLoss: number;
  maxDdUsd: number;
  maxDdPct: number;
  maxDdDays: number;
  underwaterPct: number;
  recoveryFactor: number;
  sharpe: number;
  sortino: number;
  calmar: number;
  volPct: number;
  ulcer: number;
  martin: number;
  sqn: number;
  tStat: number;
  pValue: number;
  kellyPct: number;
  maxWinStreak: number;
  maxLossStreak: number;
  /** Longest losing run expected by chance at this win rate and trade count (≈ ln N / −ln(1 − p)). */
  expectedLossStreak: number;
  skew: number;
  kurtosis: number;
  avgHoldH: number;
  exposurePct: number;
  maxOpen: number;
  tradesPerDay: number;
  skipped: number;
  skippedCap: number;
  skippedMoney: number;
  ruinAt?: number;
  costs: number;
  liquidations: number;
  stopBeyondLiq: number;
  byDir: Group[];
  bySymbol: Group[];
  byVenue: Group[];
  byStrategy: Group[];
  byMonth: Group[];
  byWeekday: Group[];
  byHour: Group[];
  /** Weekday (0 = Mon) × UTC hour → trades and net R. */
  heat: Array<{ wd: number; h: number; n: number; r: number }>;
  /** Daily account balance at the end of each UTC day, from → to. */
  daily: Array<[number, number]>;
  /** Drawdown % (≤ 0) at each curve point. */
  underwater: Array<[number, number]>;
  /** Monthly return % keyed "YYYY-MM". */
  monthly: Array<[string, number]>;
  /** Net-R histogram: bucket lower edge (0.5R steps, clamped to −2 … 10) → count. */
  rHist: Array<[number, number]>;
}

const DAY = 86_400_000;

export function kpis(sim: SimResult, from: number, to: number): Kpis {
  const T = sim.taken;
  const start = sim.opts.balance;
  const end = sim.end;
  const days = Math.max(1, (to - from) / DAY);
  const wins = T.filter((t) => t.pnl > 0);
  const losses = T.filter((t) => t.pnl < 0);
  const grossProfit = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = -losses.reduce((s, t) => s + t.pnl, 0);
  const rs = T.map((t) => t.rNet);
  const mR = mean(rs);
  const sR = sd(rs);

  // Drawdown along the trade-by-trade balance.
  let peak = start;
  let peakT = from;
  let maxDdUsd = 0;
  let maxDdPct = 0;
  let maxDdDays = 0;
  let underMs = 0;
  let sumSq = 0;
  const underwater: Array<[number, number]> = [];
  for (let i = 0; i < sim.curve.length; i++) {
    const [t, b] = sim.curve[i];
    if (b >= peak) {
      peak = b;
      peakT = t;
    } else maxDdDays = Math.max(maxDdDays, (t - peakT) / DAY);
    const ddPct = peak > 0 ? ((peak - b) / peak) * 100 : 0;
    maxDdUsd = Math.max(maxDdUsd, peak - b);
    maxDdPct = Math.max(maxDdPct, ddPct);
    underwater.push([t, -ddPct]);
    const next = i + 1 < sim.curve.length ? sim.curve[i + 1][0] : to;
    if (b < peak) underMs += Math.max(0, next - t);
    sumSq += ddPct * ddPct;
  }
  if (end < peak) maxDdDays = Math.max(maxDdDays, (to - peakT) / DAY);
  const ulcer = Math.sqrt(sumSq / Math.max(1, sim.curve.length));

  // Balance at the end of each UTC day → daily returns.
  const daily: Array<[number, number]> = [];
  let ci = 0;
  let bal = start;
  for (let d = Math.floor(from / DAY) * DAY; d < to; d += DAY) {
    while (ci < sim.curve.length && sim.curve[ci][0] < d + DAY) bal = sim.curve[ci++][1];
    daily.push([d, bal]);
  }
  const dr: number[] = [];
  let prev = start;
  for (const [, b] of daily) {
    dr.push(prev > 0 ? b / prev - 1 : 0);
    prev = b;
  }
  const mD = mean(dr);
  const sD = sd(dr);
  const down = Math.sqrt(mean(dr.map((x) => Math.min(0, x) ** 2)));
  const ann = Math.sqrt(365);
  const growth = start > 0 ? Math.max(0, end) / start : 0;
  const cagrPct = growth > 0 ? (growth ** (365 / days) - 1) * 100 : -100;

  // Monthly returns (balance at month end vs the previous month end).
  const monthly: Array<[string, number]> = [];
  let mStart = start;
  let curKey = '';
  let last = start;
  for (const [d, b] of daily) {
    const k = new Date(d).toISOString().slice(0, 7);
    if (k !== curKey) {
      if (curKey) monthly.push([curKey, mStart > 0 ? (last / mStart - 1) * 100 : 0]);
      curKey = k;
      mStart = last;
    }
    last = b;
  }
  if (curKey) monthly.push([curKey, mStart > 0 ? (last / mStart - 1) * 100 : 0]);

  // Streaks, in exit order.
  let ws = 0;
  let ls = 0;
  let maxWinStreak = 0;
  let maxLossStreak = 0;
  for (const t of T) {
    if (t.pnl > 0) {
      ws++;
      ls = 0;
      maxWinStreak = Math.max(maxWinStreak, ws);
    } else if (t.pnl < 0) {
      ls++;
      ws = 0;
      maxLossStreak = Math.max(maxLossStreak, ls);
    }
  }
  const p = T.length ? wins.length / T.length : 0;
  const avgWinR = wins.length ? mean(wins.map((t) => t.rNet)) : 0;
  const avgLossR = losses.length ? mean(losses.map((t) => t.rNet)) : 0;
  const payoff = avgLossR < 0 ? avgWinR / -avgLossR : 0;
  const tStat = sR > 0 ? (mR / sR) * Math.sqrt(T.length) : 0;

  const hist = new Map<number, number>();
  for (const x of rs) {
    const b = Math.max(-2, Math.min(10, Math.floor(x * 2) / 2));
    hist.set(b, (hist.get(b) ?? 0) + 1);
  }

  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const order = (g: Group[], keys: string[]) => keys.map((k) => g.find((x) => x.key === k)).filter((x): x is Group => !!x);
  const maxPct = maxDdPct;
  return {
    start,
    end,
    net: end - start,
    returnPct: start > 0 ? (end / start - 1) * 100 : 0,
    cagrPct,
    days,
    trades: T.length,
    wins: wins.length,
    losses: losses.length,
    winRate: p * 100,
    winCi: wilson(wins.length, T.length),
    grossProfit,
    grossLoss,
    profitFactor: grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? Infinity : 0,
    expectancyUsd: T.length ? (grossProfit - grossLoss) / T.length : 0,
    expectancyR: mR,
    avgWinUsd: wins.length ? grossProfit / wins.length : 0,
    avgLossUsd: losses.length ? -grossLoss / losses.length : 0,
    avgWinR,
    avgLossR,
    payoff,
    breakEvenWin: payoff > 0 ? (100 / (1 + payoff)) : 0,
    // reduce, not Math.max(...x): 100k+ trades exceed the engine's argument limit.
    largestWin: wins.reduce((m, t) => (t.pnl > m ? t.pnl : m), wins.length ? -Infinity : 0),
    largestLoss: losses.reduce((m, t) => (t.pnl < m ? t.pnl : m), losses.length ? Infinity : 0),
    maxDdUsd,
    maxDdPct,
    maxDdDays,
    underwaterPct: (underMs / Math.max(1, to - from)) * 100,
    recoveryFactor: maxDdUsd > 0 ? (end - start) / maxDdUsd : 0,
    sharpe: sD > 0 ? (mD / sD) * ann : 0,
    sortino: down > 0 ? (mD / down) * ann : 0,
    // Under 3 months, annualising one month's result inflates CAGR, so Calmar uses the plain return.
    calmar: maxPct > 0 ? (days >= 90 ? cagrPct : start > 0 ? (end / start - 1) * 100 : 0) / maxPct : 0,
    volPct: sD * ann * 100,
    ulcer,
    martin: ulcer > 0 ? ((growth - 1) * 100) / ulcer : 0,
    // Van Tharp's SQN caps the trade count at 100 so large samples are comparable.
    sqn: sR > 0 ? (Math.sqrt(Math.min(100, T.length)) * mR) / sR : 0,
    tStat,
    pValue: pValueT(tStat, T.length - 1),
    kellyPct: payoff > 0 ? (p - (1 - p) / payoff) * 100 : 0,
    maxWinStreak,
    maxLossStreak,
    expectedLossStreak: p > 0 && p < 1 && T.length > 1 ? Math.log(T.length) / -Math.log(1 - p) : 0,
    skew: sR > 0 ? mean(rs.map((x) => ((x - mR) / sR) ** 3)) : 0,
    kurtosis: sR > 0 ? mean(rs.map((x) => ((x - mR) / sR) ** 4)) - 3 : 0,
    avgHoldH: T.length ? mean(T.map((t) => (t.tExit - t.tFill) / 3_600_000)) : 0,
    exposurePct: (sim.exposureMs / Math.max(1, to - from)) * 100,
    maxOpen: sim.maxOpen,
    tradesPerDay: T.length / days,
    skipped: sim.skipped,
    skippedCap: sim.skippedCap,
    skippedMoney: sim.skippedMoney,
    ruinAt: sim.ruinAt,
    costs: T.reduce((s2, t) => s2 + t.cost, 0),
    liquidations: sim.liquidations,
    stopBeyondLiq: sim.stopBeyondLiq,
    byDir: order(groupBy(T, (t) => (t.dir === 1 ? 'Long' : 'Short')), ['Long', 'Short']),
    bySymbol: groupBy(T, (t) => `${t.venue}|${t.symbol}`).sort((a, b) => b.pnl - a.pnl),
    byVenue: groupBy(T, (t) => t.venue).sort((a, b) => b.pnl - a.pnl),
    byStrategy: groupBy(T, (t) => t.strategy ?? '').sort((a, b) => b.pnl - a.pnl),
    byMonth: groupBy(T, (t) => new Date(t.tFill).toISOString().slice(0, 7)).sort((a, b) => a.key.localeCompare(b.key)),
    byWeekday: order(groupBy(T, (t) => wd[new Date(t.tFill).getUTCDay()]), ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']),
    byHour: groupBy(T, (t) => String(new Date(t.tFill).getUTCHours()).padStart(2, '0')).sort((a, b) => a.key.localeCompare(b.key)),
    heat: (() => {
      const m = new Map<number, { wd: number; h: number; n: number; r: number }>();
      for (const t of T) {
        const d = new Date(t.tFill);
        const wd = (d.getUTCDay() + 6) % 7;
        const k = wd * 24 + d.getUTCHours();
        const c = m.get(k) ?? { wd, h: d.getUTCHours(), n: 0, r: 0 };
        c.n++;
        c.r += t.rNet;
        m.set(k, c);
      }
      return [...m.values()];
    })(),
    daily,
    underwater,
    monthly,
    rHist: [...hist.entries()].sort((a, b) => a[0] - b[0]),
  };
}

/** Seeded PRNG (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface MonteCarlo {
  runs: number;
  /** End balance percentiles 5 / 25 / 50 / 75 / 95. */
  end: [number, number, number, number, number];
  /** Max drawdown % percentiles 50 / 95. */
  ddPct: [number, number];
  /** Share of runs that ran out of money (could no longer fund a trade), %. */
  ruinPct: number;
  /** Share of runs that ended above the start, %. */
  profitPct: number;
  /** Balance bands along the run: [p5, p50, p95] at evenly spaced trade steps (step 0 = the start). */
  bands: Array<[number, number, number]>;
}

/** Monte Carlo resamples R, so leveraged / futures sizing maps to its average $ risk (or % of balance for 'margin'). */
export function mcOpts(sim: SimResult): SimOpts {
  const o = sim.opts;
  if (o.sizing === 'fixed' || o.sizing === 'percent') return o;
  const T = sim.taken;
  if (!T.length) return { ...o, sizing: 'fixed', risk: 0, costPerTrade: 0 };
  if (o.sizing === 'margin') return { ...o, sizing: 'percent', risk: mean(T.map((t) => (t.riskUsd / Math.max(1e-9, t.balAfter - t.pnl)) * 100)), costPerTrade: 0 };
  return { ...o, sizing: 'fixed', risk: mean(T.map((t) => t.riskUsd)), costPerTrade: 0 };
}

const pctOf = (sorted: readonly number[], q: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))];

/** Resamples the taken trades' net R with replacement, one trade at a time, `runs` times. */
export function monteCarlo(rNet: readonly number[], opts: SimOpts, runs = 1000, seed = 42): MonteCarlo {
  const n = rNet.length;
  const b0 = opts.balance;
  if (!n) return { runs: 0, end: [b0, b0, b0, b0, b0], ddPct: [0, 0], ruinPct: 0, profitPct: 0, bands: [] };
  const rand = rng(seed);
  const ends: number[] = [];
  const dds: number[] = [];
  let ruined = 0;
  const steps = Math.min(n, 200);
  const at: number[][] = Array.from({ length: steps + 1 }, () => []);
  for (let k = 0; k < runs; k++) {
    let bal = b0;
    let peak = bal;
    let dd = 0;
    let dead = false;
    at[0].push(bal);
    let s = 1;
    for (let i = 0; i < n; i++) {
      if (!dead) {
        const risk = riskOf(opts, bal);
        if (!(risk > 0) || bal < risk + opts.costPerTrade) dead = true;
        else {
          bal += rNet[Math.floor(rand() * n)] * risk;
          peak = Math.max(peak, bal);
          dd = Math.max(dd, peak > 0 ? ((peak - bal) / peak) * 100 : 0);
        }
      }
      while (s <= steps && i + 1 >= Math.round((s * n) / steps)) at[s++].push(bal);
    }
    if (dead) ruined++;
    ends.push(bal);
    dds.push(dd);
  }
  ends.sort((a, b) => a - b);
  dds.sort((a, b) => a - b);
  return {
    runs,
    end: [pctOf(ends, 0.05), pctOf(ends, 0.25), pctOf(ends, 0.5), pctOf(ends, 0.75), pctOf(ends, 0.95)],
    ddPct: [pctOf(dds, 0.5), pctOf(dds, 0.95)],
    ruinPct: (ruined / runs) * 100,
    profitPct: (ends.filter((e) => e > b0).length / runs) * 100,
    bands: at.map((a) => {
      const s = [...a].sort((x, y) => x - y);
      return [pctOf(s, 0.05), pctOf(s, 0.5), pctOf(s, 0.95)] as [number, number, number];
    }),
  };
}

export interface Robustness {
  /** In-sample (first 70 % of the period) and out-of-sample (last 30 %) results, each its own account. */
  split: number;
  is: Kpis;
  oos: Kpis;
  /** Average R a trade before costs: the cost per trade (in R) that would erase the edge. */
  breakEvenCostR: number;
  /** Results at extra costs per trade, in R of the risk. */
  costRows: Array<{ costR: number; costUsd: number; expR: number; net: number; pf: number }>;
  /** Rolling window over taken trades (exit order): [exit time, win rate %, mean net R]. */
  rolling: Array<[number, number, number]>;
  window: number;
}

export function robustness(trades: readonly BtTrade[], opts: SimOpts, from: number, to: number): Robustness {
  const split = from + (to - from) * 0.7;
  const is = kpis(simulate(trades.filter((t) => t.tFill < split), opts, from), from, split);
  const oos = kpis(simulate(trades.filter((t) => t.tFill >= split), opts, split), split, to);
  const all = simulate(trades, opts, from);
  const gross = all.taken.length ? all.taken.reduce((s, t) => s + t.r, 0) / all.taken.length : 0;
  const riskUsd = all.taken.length ? all.taken.reduce((s2, t) => s2 + t.riskUsd, 0) / all.taken.length : riskOf(opts, opts.balance);
  const costRows = [0, 0.05, 0.1, 0.2, 0.3].map((c) => {
    const o = { ...opts, costPerTrade: opts.costPerTrade + c * riskUsd };
    const k = kpis(simulate(trades, o, from), from, to);
    return { costR: c, costUsd: o.costPerTrade, expR: k.expectancyR, net: k.net, pf: k.profitFactor };
  });
  const n = all.taken.length;
  const window = Math.max(10, Math.min(30, Math.round(n / 5)));
  const rolling: Array<[number, number, number]> = [];
  for (let i = window - 1; i < n; i++) {
    const w = all.taken.slice(i - window + 1, i + 1);
    rolling.push([w[w.length - 1].tExit, (w.filter((t) => t.pnl > 0).length / window) * 100, w.reduce((s, t) => s + t.rNet, 0) / window]);
  }
  return { split, is, oos, breakEvenCostR: gross, costRows, rolling, window };
}
