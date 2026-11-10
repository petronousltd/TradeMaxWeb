/**
 * Prop-firm "Drawdown ÷ 7" risk sizer (pure). The rule: before every trade, risk = remaining drawdown ÷ 7 (divisor
 * 3–15). Losses shrink the next risk by (N−1)/N, so a losing streak cannot wipe the account quickly; when the trailing
 * max-loss limit moves up after a win, the room — and the risk — grow back.
 *
 *  floor        trailing: min(peak − maxDD, start [if the lock is on]); static: start − maxDD
 *  remaining    balance − floor
 *  budget       remaining ÷ divisor (or min(that, daily remaining ÷ 2) with a daily loss limit)
 *  per contract stop (points) × point value + round-turn commission
 *  contracts    floor(budget ÷ per contract); 0 → "below 1 contract" (+ the micro contract when there is one)
 *  losses to min ceil( ln(perContract·N / remaining) / ln((N−1)/N) ): straight losses until the budget < 1 contract
 *
 * The rule controls position size; it does not create an edge (see PROP_CALC_NOTE).
 */

export type DrawdownType = 'trailing-intraday' | 'trailing-eod' | 'static';

export interface PropAccount {
  startBalance: number;
  maxDD: number;
  type: DrawdownType;
  /** The trailing floor stops at the starting balance (the usual prop rule). */
  lock: boolean;
  /** Divisor N (3–15); the video uses 7. */
  divisor: number;
}

export interface PropSizeInput extends PropAccount {
  balance: number;
  /** Highest balance so far (the trailing floor follows it); ignored for a static drawdown. */
  peak: number;
  /** Stop distance in points (price units) and $ per point per contract. */
  stopPoints: number;
  pointValue: number;
  /** Round-turn commission per contract, $. */
  commission: number;
  /** Optional daily loss limit $ (0 = off) and today's realised P&L. */
  dailyLimit: number;
  todayPnl: number;
  /** Reward multiple for the target (R). */
  rewardR: number;
}

export interface PropSizeResult {
  floor: number;
  remaining: number;
  /** Remaining as a share of the max drawdown (0–1+). */
  remainingPct: number;
  budget: number;
  /** True when the daily limit made the budget smaller. */
  dailyCapped: boolean;
  perContract: number;
  contracts: number;
  actualRisk: number;
  targetProfit: number;
  /** If the next trade loses the full budget: the remaining drawdown and the next budget. */
  nextRemaining: number;
  nextBudget: number;
  /** Straight losses until the budget is smaller than one contract (0 = already). */
  lossesToMin: number;
  breached: boolean;
  warnings: string[];
}

export const PROP_CALC_NOTE =
  'This rule controls position size — it does not create an edge. It slows a drawdown down, but a strategy that loses on average still loses, only more slowly. Check your firm\'s current terms (intraday vs end-of-day trailing, the lock level, daily loss limits, consistency rules).';

/** Micro contract for a full-size future (NQ → MNQ …). */
export const MICRO_OF: Record<string, string> = { NQ: 'MNQ', ES: 'MES', YM: 'MYM', RTY: 'M2K', GC: 'MGC', CL: 'MCL', SI: 'SIL', HG: 'MHG', '6E': 'M6E', BTC: 'MBT', ETH: 'MET' };

export const clampDivisor = (n: number) => Math.max(3, Math.min(15, Math.round(Number.isFinite(n) ? n : 7)));

/** The liquidation floor: trailing = peak − maxDD (capped at the start balance when locked); static = start − maxDD. */
export function propFloor(a: PropAccount, peak: number): number {
  if (a.type === 'static') return a.startBalance - a.maxDD;
  const trail = Math.max(peak, a.startBalance) - a.maxDD;
  return a.lock ? Math.min(trail, a.startBalance) : trail;
}

export function propSize(x: PropSizeInput): PropSizeResult {
  const n = clampDivisor(x.divisor);
  const k = (n - 1) / n;
  const floor = propFloor(x, x.peak);
  const remaining = x.balance - floor;
  const warnings: string[] = [];
  const breached = remaining <= 0;
  let budget = Math.max(0, remaining) / n;
  let dailyCapped = false;
  if (x.dailyLimit > 0) {
    const dailyLeft = x.dailyLimit + Math.min(0, x.todayPnl);
    const cap = Math.max(0, dailyLeft) / 2;
    if (cap < budget) {
      budget = cap;
      dailyCapped = true;
    }
  }
  const perContract = Math.max(0, x.stopPoints) * Math.max(0, x.pointValue) + Math.max(0, x.commission);
  const contracts = perContract > 0 ? Math.floor(budget / perContract + 1e-9) : 0;
  const actualRisk = contracts * perContract;
  const targetProfit = contracts * Math.max(0, x.stopPoints) * Math.max(0, x.pointValue) * Math.max(0, x.rewardR) - contracts * Math.max(0, x.commission);
  const nextRemaining = Math.max(0, remaining) - budget;
  const nextBudget = nextRemaining / n;
  let lossesToMin = 0;
  if (perContract > 0 && remaining > 0 && remaining / n >= perContract) lossesToMin = Math.ceil(Math.log((perContract * n) / remaining) / Math.log(k));
  if (breached) warnings.push('Max-loss limit reached — the account is breached. Stop trading it.');
  else {
    if (perContract <= 0) warnings.push('Enter a stop distance and a point value to size the trade.');
    else if (contracts === 0) warnings.push('Risk budget below 1 contract — use the micro contract, tighten the stop, or stand aside.');
    if (remaining < 0.25 * x.maxDD) warnings.push(`Remaining drawdown is under 25 % of the max (${Math.round((remaining / x.maxDD) * 100)} %).`);
    if (dailyCapped) warnings.push('The daily loss limit is the tighter limit today (budget = daily room ÷ 2).');
  }
  return { floor, remaining, remainingPct: x.maxDD > 0 ? remaining / x.maxDD : 0, budget, dailyCapped, perContract, contracts, actualRisk, targetProfit, nextRemaining, nextBudget, lossesToMin, breached, warnings };
}

/** Remaining drawdown and next risk after 0, 1, 2 … straight losses of the full budget. */
export function lossLadder(remaining: number, divisor: number, steps = 7): Array<{ losses: number; remaining: number; risk: number }> {
  const n = clampDivisor(divisor);
  const out: Array<{ losses: number; remaining: number; risk: number }> = [];
  let r = Math.max(0, remaining);
  for (let i = 0; i <= steps; i++) {
    out.push({ losses: i, remaining: r, risk: r / n });
    r -= r / n;
  }
  return out;
}

export interface LogTrade {
  pnl: number;
  /** Trade time, ms (optional; used for end-of-day trailing). */
  t?: number;
}

export interface LogRow {
  pnl: number;
  balance: number;
  peak: number;
  floor: number;
  remaining: number;
  /** Risk for the NEXT trade after this one. */
  nextRisk: number;
  breached: boolean;
}

/**
 * Replays a trade log: balance, high-water mark, floor, remaining drawdown and the next ÷N risk after each trade.
 * Intraday trailing follows every closed trade's balance; end-of-day trailing only the last balance of each day
 * (by `t`, UTC — trades without a time count as their own day). Stops changing once breached.
 */
export function replayLog(a: PropAccount, trades: readonly LogTrade[]): LogRow[] {
  const n = clampDivisor(a.divisor);
  const rows: LogRow[] = [];
  let bal = a.startBalance;
  let peak = a.startBalance;
  let breached = false;
  const day = (t?: number) => (t === undefined ? NaN : Math.floor(t / 86_400_000));
  for (let i = 0; i < trades.length; i++) {
    bal += breached ? 0 : trades[i].pnl;
    const endOfDay = a.type !== 'trailing-eod' || i === trades.length - 1 || !(day(trades[i].t) === day(trades[i + 1].t));
    if (a.type !== 'static' && endOfDay && !breached) peak = Math.max(peak, bal);
    const floor = propFloor(a, peak);
    const remaining = bal - floor;
    if (remaining <= 0) breached = true;
    rows.push({ pnl: trades[i].pnl, balance: bal, peak, floor, remaining, nextRisk: breached ? 0 : remaining / n, breached });
  }
  return rows;
}

export interface SimInput extends PropAccount {
  trades: number;
  sims: number;
  /** 0–1 */
  winRate: number;
  /** Reward multiple of a win (a loss = −1R). */
  rewardR: number;
  /** Fixed $ risk per trade for the comparison (0 = the first ÷N budget). */
  fixedRisk: number;
  seed: number;
}

export interface SimSide {
  /** Share of runs that hit the floor. */
  ruin: number;
  /** Median remaining drawdown at the end ($). */
  medianRemaining: number;
  /** Median ending balance ($). */
  medianBalance: number;
}

/** Monte-Carlo: the same win / loss sequences sized ÷N vs a fixed $ risk, on the account's floor rules. */
export function simulate(x: SimInput): { divided: SimSide; fixed: SimSide; fixedRisk: number } {
  const n = clampDivisor(x.divisor);
  const fixedRisk = x.fixedRisk > 0 ? x.fixedRisk : x.maxDD / n;
  let s = (x.seed >>> 0) || 1;
  const rnd = () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };
  const run = (sized: (remaining: number) => number, wins: boolean[]) => {
    let bal = x.startBalance;
    let peak = x.startBalance;
    for (const w of wins) {
      const remaining = bal - propFloor(x, peak);
      if (remaining <= 1e-9) return { bal, remaining: 0, ruined: true };
      const risk = Math.min(sized(remaining), remaining);
      bal += w ? risk * x.rewardR : -risk;
      if (x.type !== 'static') peak = Math.max(peak, bal);
      if (bal - propFloor(x, peak) <= 1e-9) return { bal, remaining: 0, ruined: true };
    }
    return { bal, remaining: bal - propFloor(x, peak), ruined: false };
  };
  const div: Array<{ bal: number; remaining: number; ruined: boolean }> = [];
  const fix: Array<{ bal: number; remaining: number; ruined: boolean }> = [];
  for (let k = 0; k < Math.max(1, x.sims); k++) {
    const wins = Array.from({ length: Math.max(1, x.trades) }, () => rnd() < x.winRate);
    div.push(run((rem) => rem / n, wins));
    fix.push(run(() => fixedRisk, wins));
  }
  const med = (v: number[]) => {
    const a = [...v].sort((p, q) => p - q);
    return a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2;
  };
  const side = (r: typeof div): SimSide => ({ ruin: r.filter((z) => z.ruined).length / r.length, medianRemaining: med(r.map((z) => Math.max(0, z.remaining))), medianBalance: med(r.map((z) => z.bal)) });
  return { divided: side(div), fixed: side(fix), fixedRisk };
}

// ── Prop-firm rules as % of the account, and the dynamic plan ────────────────────────────────────────────────────

export interface PropRulesPct {
  /** % of the account size (e.g. max loss 4 %, daily loss 2 %, profit target 6 %); 0 = none. */
  maxLossPct: number;
  dailyLossPct: number;
  targetPct: number;
}

/** $ amounts of %-of-account rules (rounded to cents). */
export function rulesFromPct(account: number, r: PropRulesPct): { maxDD: number; dailyLimit: number; target: number } {
  const c = (p: number) => Math.round(account * Math.max(0, p)) / 100;
  return { maxDD: c(r.maxLossPct), dailyLimit: c(r.dailyLossPct), target: c(r.targetPct) };
}

export interface PlanInput extends PropAccount {
  balance: number;
  peak: number;
  /** Profit target $ above the start balance (0 = none). */
  target: number;
  dailyLimit: number;
  todayPnl: number;
  /** Cash at risk on the next trade (after rounding to lots) and its profit at the target, both net of costs. */
  risk: number;
  winProfit: number;
  /** Results of the trades so far (newest last), for the losing-streak check. */
  recent: number[];
}

export interface PlanBranch {
  balance: number;
  floor: number;
  remaining: number;
  nextRisk: number;
}

export interface PropPlan {
  status: 'breached' | 'target' | 'stop-today' | 'break' | 'defensive' | 'trade';
  headline: string;
  steps: string[];
  ifWin: PlanBranch;
  ifLoss: PlanBranch;
  /** $ still needed to the profit target (0 when reached / no target). */
  toTarget: number;
  /** Wins of `winProfit` needed to reach the target (Infinity without a win size). */
  winsToTarget: number;
  /** Trades of `risk` the daily loss limit still allows today (Infinity without a daily limit). */
  tradesLeftToday: number;
  /** Losing streak at the end of `recent`. */
  lossStreak: number;
}

/** What to do next — recomputed after every trade: the win / loss branches, the daily room, the path to the target. */
export function propPlan(x: PlanInput): PropPlan {
  const n = clampDivisor(x.divisor);
  const branch = (bal: number): PlanBranch => {
    const peak = x.type === 'static' ? x.peak : Math.max(x.peak, bal);
    const floor = propFloor(x, peak);
    const remaining = bal - floor;
    return { balance: bal, floor, remaining, nextRisk: Math.max(0, remaining) / n };
  };
  const remaining = x.balance - propFloor(x, x.peak);
  const ifWin = branch(x.balance + Math.max(0, x.winProfit));
  const ifLoss = branch(x.balance - Math.max(0, x.risk));
  const toTarget = x.target > 0 ? Math.max(0, x.startBalance + x.target - x.balance) : 0;
  const winsToTarget = toTarget > 0 && x.winProfit > 0 ? Math.ceil(toTarget / x.winProfit) : toTarget > 0 ? Infinity : 0;
  const dailyLeft = x.dailyLimit > 0 ? x.dailyLimit + Math.min(0, x.todayPnl) : Infinity;
  const tradesLeftToday = x.dailyLimit > 0 ? (x.risk > 0 ? Math.max(0, Math.floor(dailyLeft / x.risk + 1e-9)) : 0) : Infinity;
  let lossStreak = 0;
  for (let i = x.recent.length - 1; i >= 0 && x.recent[i] < 0; i--) lossStreak++;
  const usd = (v: number) => `$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const steps: string[] = [];
  let status: PropPlan['status'] = 'trade';
  let headline: string;
  if (remaining <= 0) {
    status = 'breached';
    headline = 'Account breached — stop trading it.';
  } else if (x.target > 0 && toTarget <= 0) {
    status = 'target';
    headline = `Profit target reached (${usd(x.target)}) — stop and request the payout / pass. More trades only add risk.`;
  } else if (x.dailyLimit > 0 && tradesLeftToday < 1) {
    status = 'stop-today';
    headline = `Daily room ${usd(Math.max(0, dailyLeft))} is less than one trade's risk — done for today.`;
  } else if (lossStreak >= 3) {
    status = 'break';
    headline = `${lossStreak} losses in a row — take a break before the next trade. The ÷${n} rule has already cut the risk to ${usd(remaining / n)}.`;
  } else if (remaining < 0.25 * x.maxDD) {
    status = 'defensive';
    headline = `Under 25 % of the room left — only A-grade setups; the risk is down to ${usd(remaining / n)}.`;
  } else headline = `Next trade: risk ${usd(x.risk)} for ${usd(x.winProfit)}.`;
  if (status !== 'breached' && status !== 'target') {
    steps.push(`If it WINS: balance ${usd(ifWin.balance)}, room ${usd(ifWin.remaining)} → next risk ${usd(ifWin.nextRisk)}.`);
    steps.push(`If it LOSES: balance ${usd(ifLoss.balance)}, room ${usd(ifLoss.remaining)} → next risk ${usd(ifLoss.nextRisk)}.`);
    if (x.dailyLimit > 0) steps.push(`Today: ${usd(Math.max(0, dailyLeft))} of the daily limit left = ${tradesLeftToday} more losing trade${tradesLeftToday === 1 ? '' : 's'} at this size.`);
    if (x.target > 0) steps.push(Number.isFinite(winsToTarget) ? `Target: ${usd(toTarget)} to go ≈ ${winsToTarget} win${winsToTarget === 1 ? '' : 's'} at this size.` : `Target: ${usd(toTarget)} to go.`);
  }
  return { status, headline, steps, ifWin, ifLoss, toTarget, winsToTarget, tradesLeftToday, lossStreak };
}

// ── Order-ticket numbers for the Prop calc (leverage, fail price, account health, open P&L) ──

/** Prices where a position of `qty` lots, opened at `entry`, takes the account to the max-loss floor (costs incl.). */
export function failPrices(x: { entry: number; qty: number; pointValuePerLot: number; costs: number; room: number }): { long?: number; short?: number } {
  const perPrice = x.qty * x.pointValuePerLot;
  if (!(perPrice > 0) || !(x.entry > 0)) return {};
  const move = (x.room - x.costs) / perPrice;
  if (!(move > 0)) return { long: x.entry, short: x.entry };
  return { long: x.entry - move > 0 ? x.entry - move : undefined, short: x.entry + move };
}

/** Margin liquidation prices (isolated, linear) for both sides; none without leverage. */
export function liquidationPrices(entry: number, leverage: number, maintMarginPct: number): { long?: number; short?: number } {
  if (!(leverage > 1) || !(entry > 0)) return {};
  const d = 1 / leverage - maintMarginPct / 100;
  if (!(d > 0)) return { long: entry, short: entry };
  return { long: entry * (1 - d), short: entry * (1 + d) };
}

export interface OpenPosition {
  side: 'long' | 'short';
  symbol: string;
  entry: number;
  qty: number;
  stop: number;
  target: number;
  /** Account currency per 1.0 price move per lot. */
  pointValuePerLot: number;
  /** Round-trip costs of the position, account currency. */
  costs: number;
  t: number;
}

/** Unrealized P&L of an open paper position at `price`, round-trip costs deducted. */
export function openPnl(o: OpenPosition, price: number): number {
  const g = o.side === 'long' ? 1 : -1;
  return Number.isFinite(price) ? g * (price - o.entry) * o.qty * o.pointValuePerLot - o.costs : -o.costs;
}

/** Account health: room above the max-loss floor (open P&L included) as a share of the max loss. */
export function accountHealth(x: { equity: number; floor: number; maxDD: number }): { room: number; pct: number; level: 'good' | 'watch' | 'danger' } {
  const room = x.equity - x.floor;
  const pct = Math.max(0, Math.min(1, room / Math.max(1e-9, x.maxDD)));
  return { room, pct, level: pct > 0.5 ? 'good' : pct > 0.25 ? 'watch' : 'danger' };
}

// ── Planning by cash: "I want to lose $X at my stop and make $Y at my target" ──

export interface PositionLeg {
  qty: number;
  entry: number;
  /** Costs still to pay on this leg (account currency per lot): round trip for a new order, exit only for one already open. */
  costPerLot: number;
}

/** P&L of legs on one side at `price` (account currency), their remaining costs deducted. */
export function positionPnlAt(side: 'long' | 'short', legs: readonly PositionLeg[], price: number, pointValuePerLot: number): number {
  const g = side === 'long' ? 1 : -1;
  return legs.reduce((a, l) => a + l.qty * (g * (price - l.entry) * pointValuePerLot - l.costPerLot), 0);
}

/** Loss of a position already open (same side) if the stop is hit: positive = a loss, negative = a locked-in profit. */
export function existingLossAtStop(side: 'long' | 'short', leg: PositionLeg, stop: number, pointValuePerLot: number): number {
  return leg.qty > 0 ? -positionPnlAt(side, [leg], stop, pointValuePerLot) : 0;
}

/**
 * Target price at which the whole position (the new order + any same-side position already open) makes `wantProfit`
 * after its remaining costs. Undefined when there is no size.
 */
export function cashTargetPrice(side: 'long' | 'short', legs: readonly PositionLeg[], wantProfit: number, pointValuePerLot: number): number | undefined {
  const q = legs.reduce((a, l) => a + l.qty, 0);
  if (!(q > 0) || !(pointValuePerLot > 0)) return undefined;
  const g = side === 'long' ? 1 : -1;
  const avg = legs.reduce((a, l) => a + l.qty * l.entry, 0) / q;
  const costs = legs.reduce((a, l) => a + l.qty * l.costPerLot, 0);
  return avg + (g * (wantProfit + costs)) / (pointValuePerLot * q);
}

/**
 * Size of a new order (lots, unrounded) so that the whole position makes `wantProfit` at the take-profit price(s):
 * the inverse of cashTargetPrice, for when the TP price is fixed (dragged on the mini chart) and the size gives.
 * `targets` are the TP prices with the share of the new order closed at each (shares sum to 1). A position already
 * open (`existing`) is counted at the last target. Undefined when a target is not beyond the entry after costs.
 */
export function qtyForProfit(
  side: 'long' | 'short',
  entry: number,
  targets: ReadonlyArray<{ price: number; share: number }>,
  costPerLot: number,
  wantProfit: number,
  pointValuePerLot: number,
  existing?: PositionLeg,
): number | undefined {
  if (!targets.length || !(pointValuePerLot > 0) || !Number.isFinite(entry)) return undefined;
  const g = side === 'long' ? 1 : -1;
  const perLot = targets.reduce((a, t) => a + t.share * g * (t.price - entry) * pointValuePerLot, 0) - costPerLot;
  if (!(perLot > 0) || !Number.isFinite(perLot)) return undefined;
  const ex = existing && existing.qty > 0 ? positionPnlAt(side, [existing], targets[targets.length - 1].price, pointValuePerLot) : 0;
  return Math.max(0, (wantProfit - ex) / perLot);
}
