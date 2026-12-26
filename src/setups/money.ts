/**
 * Money management (playbook LIST B §10): position sizing, Kelly, pyramiding, scale-out, breakeven rules,
 * staking-system SIMULATORS with a Monte-Carlo risk of ruin, equity-curve trading and a prop-firm rules tracker.
 *
 * The negative-progression staking systems (martingale, D'Alembert, Labouchère, Fibonacci) exist here ONLY as
 * simulators so users can see why they ruin accounts — nothing in the app sizes live signals with them.
 */
import { Dir } from './types';

// ── Fixed-fractional sizing ──────────────────────────────────────────────────

export interface SizingInput {
  account: number;
  /** Risk per trade in % of account (1 = 1%). */
  riskPct: number;
  entry: number;
  stop: number;
  /** $ per 1.0 price move per 1 unit (contract multiplier; 1 for spot/perps quoted in USD). */
  pointValue: number;
  /** Size increment (0.001 BTC, 1 contract, 0.01 lot). */
  lotStep: number;
  minQty?: number;
  maxQty?: number;
}

export interface SizingResult {
  /** Units, rounded DOWN to the lot step so the risk never exceeds the budget. */
  qty: number;
  /** Risk budget in $. */
  budget: number;
  /** $ actually at risk with the rounded qty. */
  riskUsd: number;
  /** $ risk per unit (stop distance × point value). */
  riskPerUnit: number;
  /** Why qty is 0 or was capped, if it was. */
  note?: string;
}

/** Number of decimals of a step, for float-safe rounding. */
function decimals(step: number): number {
  const s = String(step);
  if (s.includes('e-')) return Number(s.split('e-')[1]);
  const i = s.indexOf('.');
  return i < 0 ? 0 : s.length - i - 1;
}

/** Floors x to a multiple of step (float-safe). */
export function floorToStep(x: number, step: number): number {
  if (!(step > 0)) return x;
  const d = decimals(step);
  return Number((Math.floor(x / step + 1e-9) * step).toFixed(d));
}

/** Fixed-fractional position size: qty = (account × risk%) ÷ (|entry − stop| × pointValue), floored to the lot step. */
export function sizePosition(i: SizingInput): SizingResult {
  const budget = Math.max(0, i.account) * (Math.max(0, i.riskPct) / 100);
  const riskPerUnit = Math.abs(i.entry - i.stop) * Math.max(0, i.pointValue);
  if (!(riskPerUnit > 0)) return { qty: 0, budget, riskUsd: 0, riskPerUnit, note: 'stop equals entry' };
  let qty = floorToStep(budget / riskPerUnit, i.lotStep);
  let note: string | undefined;
  if (i.maxQty !== undefined && i.maxQty > 0 && qty > i.maxQty) {
    qty = floorToStep(i.maxQty, i.lotStep);
    note = `capped at max size ${i.maxQty}`;
  }
  if (i.minQty !== undefined && qty < i.minQty) {
    note = `stop too wide for the risk budget (needs ≥ ${i.minQty} lot; budget $${budget.toFixed(2)} buys ${qty})`;
    qty = 0;
  }
  if (qty <= 0 && !note) note = 'stop too wide for the risk budget at this lot step';
  return { qty, budget, riskUsd: qty * riskPerUnit, riskPerUnit, note };
}

// ── Kelly ────────────────────────────────────────────────────────────────────

/**
 * Kelly fraction f* = W − (1 − W) / B, where W = win rate and B = avg win ÷ avg loss.
 * Returned as a fraction of equity to RISK per trade (clamped to [0, 1]); half-Kelly = f* / 2.
 */
export function kelly(winRate: number, avgWin: number, avgLoss: number): { full: number; half: number; edge: number } {
  if (!(avgLoss > 0) || !(avgWin > 0)) return { full: 0, half: 0, edge: 0 };
  const b = avgWin / avgLoss;
  const f = winRate - (1 - winRate) / b;
  const full = Math.max(0, Math.min(1, f));
  return { full, half: full / 2, edge: winRate * avgWin - (1 - winRate) * avgLoss };
}

/** Kelly from a list of R results (backtest or journal). */
export function kellyFromR(rs: readonly number[]): { full: number; half: number; edge: number; n: number } {
  const wins = rs.filter((r) => r > 0);
  const losses = rs.filter((r) => r < 0);
  const n = rs.length;
  if (!n) return { full: 0, half: 0, edge: 0, n };
  const avgW = wins.length ? wins.reduce((a, b) => a + b, 0) / wins.length : 0;
  const avgL = losses.length ? -losses.reduce((a, b) => a + b, 0) / losses.length : 0;
  if (!losses.length) return { full: wins.length ? 1 : 0, half: wins.length ? 0.5 : 0, edge: avgW, n };
  return { ...kelly(wins.length / n, avgW, avgL), n };
}

// ── Claim checker ────────────────────────────────────────────────────────────

/**
 * Checks a marketing claim: expectancy per trade in R = W × (reward ÷ risk) − (1 − W), and the break-even win rate
 * risk ÷ (risk + reward). "90% win rate at 1:10 risk-to-reward" (risk 10, reward 1) → −0.01R per trade: negative.
 */
export function claimCheck(winRatePct: number, risk: number, reward: number): { expectancyR: number; breakEvenWinRate: number; rr: number; verdict: 'positive' | 'negative' | 'zero' } {
  const w = Math.min(1, Math.max(0, winRatePct / 100));
  const rr = risk > 0 ? reward / risk : NaN;
  const expectancyR = w * rr - (1 - w);
  const breakEvenWinRate = risk + reward > 0 ? risk / (risk + reward) : NaN;
  const verdict = Math.abs(expectancyR) < 1e-9 ? 'zero' : expectancyR > 0 ? 'positive' : 'negative';
  return { expectancyR, breakEvenWinRate, rr, verdict };
}

// ── Scale-out, breakeven, pyramiding ─────────────────────────────────────────

export interface ScaleLevel {
  r: number;
  price: number;
  qty: number;
  /** R locked in once this level fills (sum over filled levels, assuming the rest stops at breakeven). */
  lockedR: number;
}

/** Partial take-profits at R multiples (default 1R/2R/3R with 50/30/20%). */
export function scaleOutPlan(dir: Dir, entry: number, stop: number, qty: number, levels = [1, 2, 3], fractions = [0.5, 0.3, 0.2], lotStep = 0): ScaleLevel[] {
  const risk = Math.abs(entry - stop);
  const sgn = dir === 'long' ? 1 : -1;
  const out: ScaleLevel[] = [];
  let left = qty;
  let locked = 0;
  levels.forEach((r, i) => {
    const last = i === levels.length - 1;
    let q = last ? left : qty * (fractions[i] ?? 0);
    if (lotStep > 0) q = last ? Number(left.toFixed(decimals(lotStep))) : floorToStep(q, lotStep);
    q = Math.min(q, left);
    left -= q;
    locked += qty > 0 ? (q / qty) * r : 0;
    out.push({ r, price: entry + sgn * r * risk, qty: q, lockedR: locked });
  });
  return out;
}

/** Breakeven rule: once price reaches entry + triggerR × risk, move the stop to entry ± offset (ticks). */
export function breakevenRule(dir: Dir, entry: number, stop: number, triggerR = 1, offsetTicks = 0, tick = 0): { triggerPrice: number; newStop: number } {
  const risk = Math.abs(entry - stop);
  const sgn = dir === 'long' ? 1 : -1;
  return { triggerPrice: entry + sgn * triggerR * risk, newStop: entry + sgn * offsetTicks * tick };
}

export interface PyramidAdd {
  /** 0 = initial entry. */
  n: number;
  price: number;
  qty: number;
  /** Stop for the WHOLE position after this add. */
  stop: number;
  /** Average entry after this add. */
  avgEntry: number;
  /** $ at risk for the whole position at the new stop (negative = profit locked). */
  openRiskUsd: number;
}

/**
 * Pyramiding (adding to winners): each add is placed every `stepR` in profit, sized `shrink` × the previous add,
 * and the stop for the whole position is trailed to the previous add's price — so total open risk never
 * exceeds the initial risk.
 */
export function pyramidPlan(dir: Dir, entry: number, stop: number, qty: number, adds = 3, stepR = 1, shrink = 0.5, pointValue = 1): PyramidAdd[] {
  const risk = Math.abs(entry - stop);
  const sgn = dir === 'long' ? 1 : -1;
  const out: PyramidAdd[] = [];
  let totQ = qty;
  let cost = entry * qty;
  let q = qty;
  let curStop = stop;
  out.push({ n: 0, price: entry, qty, stop, avgEntry: entry, openRiskUsd: risk * qty * pointValue });
  let prevPrice = entry;
  for (let k = 1; k <= adds; k++) {
    const price = entry + sgn * k * stepR * risk;
    q = q * shrink;
    totQ += q;
    cost += price * q;
    curStop = prevPrice;
    prevPrice = price;
    const avg = cost / totQ;
    out.push({ n: k, price, qty: q, stop: curStop, avgEntry: avg, openRiskUsd: (avg - curStop) * sgn * totQ * pointValue });
  }
  return out;
}

// ── Staking simulators + risk of ruin ────────────────────────────────────────

export type StakingSystem = 'fixed-fractional' | 'anti-martingale' | 'martingale' | 'dalembert' | 'labouchere' | 'fibonacci';

export const STAKING: Record<StakingSystem, { name: string; killer: boolean; desc: string }> = {
  'fixed-fractional': { name: 'Fixed fractional', killer: false, desc: 'Risk the same % of current equity every trade.' },
  'anti-martingale': { name: 'Anti-martingale', killer: false, desc: 'Double the stake after a win (up to 3 steps), back to base after a loss.' },
  martingale: { name: 'Martingale', killer: true, desc: 'Double the stake after every loss to "win it back". Guaranteed ruin on a long losing run.' },
  dalembert: { name: "D'Alembert", killer: true, desc: 'Stake +1 unit after a loss, −1 unit after a win.' },
  labouchere: { name: 'Labouchère', killer: true, desc: 'Cancellation list 1-2-3-4: stake first+last; loss appends the stake.' },
  fibonacci: { name: 'Fibonacci staking', killer: true, desc: 'Move one step up the Fibonacci sequence after a loss, two down after a win.' },
};

export interface StakingInput {
  system: StakingSystem;
  /** Probability of a win. */
  winProb: number;
  /** Payoff of a win in multiples of the stake (1 = even money / 1R). A loss loses the stake. */
  payoff: number;
  startBank: number;
  /** Base stake as % of the starting bank. */
  basePct: number;
  trades: number;
  runs: number;
  /** Ruin when equity falls below this fraction of the start (default 0.5 = a 50% drawdown). */
  ruinLevel?: number;
  seed?: number;
}

export interface StakingResult {
  system: StakingSystem;
  killer: boolean;
  /** Share of runs that hit the ruin level (or could not afford the next stake). */
  riskOfRuin: number;
  medianFinal: number;
  p5Final: number;
  p95Final: number;
  medianMaxDD: number;
  /** One representative path (the median-final run). */
  sample: number[];
}

/** Small deterministic PRNG (mulberry32) so simulations are reproducible. */
export function rng(seed = 1): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))));
  return sorted[i];
}

const FIB = [1, 1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144, 233, 377, 610, 987, 1597, 2584, 4181, 6765];

/** Monte-Carlo of a staking system over i.i.d. win/loss trades. */
export function simulateStaking(i: StakingInput): StakingResult {
  const rand = rng(i.seed ?? 42);
  const ruinAt = i.startBank * (i.ruinLevel ?? 0.5);
  const unit = i.startBank * (i.basePct / 100);
  const finals: Array<{ f: number; path: number[] }> = [];
  const dds: number[] = [];
  let ruined = 0;
  for (let run = 0; run < i.runs; run++) {
    let bank = i.startBank;
    let peak = bank;
    let dd = 0;
    let stepN = 1; // martingale multiplier / d'Alembert units / fib index / anti-martingale level
    let lab = [1, 2, 3, 4];
    let ruin = false;
    const path = [bank];
    for (let k = 0; k < i.trades; k++) {
      let stake: number;
      switch (i.system) {
        case 'fixed-fractional':
          stake = bank * (i.basePct / 100);
          break;
        case 'anti-martingale':
          stake = bank * (i.basePct / 100) * stepN;
          break;
        case 'martingale':
          stake = unit * stepN;
          break;
        case 'dalembert':
          stake = unit * Math.max(1, stepN);
          break;
        case 'labouchere':
          if (!lab.length) lab = [1, 2, 3, 4];
          stake = unit * (lab.length === 1 ? lab[0] : lab[0] + lab[lab.length - 1]);
          break;
        case 'fibonacci':
          stake = unit * FIB[Math.min(FIB.length - 1, stepN - 1)];
          break;
      }
      if (stake > bank) {
        // Cannot fund the system's next stake: the progression is broken = ruin.
        ruin = true;
        stake = bank;
      }
      const win = rand() < i.winProb;
      bank += win ? stake * i.payoff : -stake;
      switch (i.system) {
        case 'anti-martingale':
          stepN = win ? Math.min(stepN * 2, 8) : 1;
          break;
        case 'martingale':
          stepN = win ? 1 : stepN * 2;
          break;
        case 'dalembert':
          stepN = win ? Math.max(1, stepN - 1) : stepN + 1;
          break;
        case 'labouchere':
          if (win) lab = lab.length <= 2 ? [] : lab.slice(1, -1);
          else lab.push(stake / unit);
          break;
        case 'fibonacci':
          stepN = win ? Math.max(1, stepN - 2) : Math.min(FIB.length, stepN + 1);
          break;
        default:
          break;
      }
      peak = Math.max(peak, bank);
      dd = Math.max(dd, peak > 0 ? (peak - bank) / peak : 0);
      path.push(bank);
      if (bank <= ruinAt || bank <= 0) ruin = true;
      if (ruin) break;
    }
    if (ruin) ruined++;
    finals.push({ f: bank, path });
    dds.push(dd);
  }
  finals.sort((a, b) => a.f - b.f);
  dds.sort((a, b) => a - b);
  const fs = finals.map((x) => x.f);
  const med = finals[Math.floor((finals.length - 1) / 2)];
  return {
    system: i.system,
    killer: STAKING[i.system].killer,
    riskOfRuin: i.runs ? ruined / i.runs : 0,
    medianFinal: quantile(fs, 0.5),
    p5Final: quantile(fs, 0.05),
    p95Final: quantile(fs, 0.95),
    medianMaxDD: quantile(dds, 0.5),
    sample: med?.path ?? [],
  };
}

// ── Equity-curve trading ─────────────────────────────────────────────────────

/**
 * Equity-curve filter: pause live signals while the cumulative-R curve is below its simple moving average.
 * Keep tracking shadow (paper) results while paused so the curve can recover.
 */
export function equityCurveFilter(rs: readonly number[], maPeriod = 10): { pause: boolean; equity: number; ma: number; curve: number[] } {
  const curve: number[] = [];
  let e = 0;
  for (const r of rs) curve.push((e += r));
  if (curve.length < maPeriod || maPeriod < 2) return { pause: false, equity: e, ma: NaN, curve };
  let s = 0;
  for (let k = curve.length - maPeriod; k < curve.length; k++) s += curve[k];
  const ma = s / maPeriod;
  return { pause: e < ma, equity: e, ma, curve };
}

// ── Prop-firm rules tracker ──────────────────────────────────────────────────

export interface PropRules {
  name: string;
  startBalance: number;
  /** Max loss per trading day in $ (0 = none). */
  dailyLossLimit: number;
  /** Trailing drawdown in $ (0 = none). */
  trailingDrawdown: number;
  /** 'intraday' trails the highest equity seen (including open profit); 'eod' trails end-of-day balances. */
  trailingMode: 'intraday' | 'eod';
  /** The threshold stops trailing once it reaches startBalance + this ($). */
  trailLockOffset: number;
  /** Best day may be at most this % of total profit (0 = no rule). */
  consistencyPct: number;
  maxContracts: number;
  /** Profit target in $ (0 = none). */
  profitTarget: number;
}

export const PROP_PRESETS: Record<string, PropRules> = {
  'Apex-style': {
    name: 'Apex-style (generic trailing threshold — enter your account values)',
    startBalance: 50_000,
    dailyLossLimit: 0,
    trailingDrawdown: 2_500,
    trailingMode: 'intraday',
    trailLockOffset: 100,
    consistencyPct: 30,
    maxContracts: 10,
    profitTarget: 3_000,
  },
  'Generic 1-step': {
    name: 'Generic 1-step evaluation (enter your firm’s values)',
    startBalance: 100_000,
    dailyLossLimit: 3_000,
    trailingDrawdown: 6_000,
    trailingMode: 'eod',
    trailLockOffset: 0,
    consistencyPct: 50,
    maxContracts: 20,
    profitTarget: 10_000,
  },
};

export interface PropTrade {
  ts: number;
  /** Trading day key (YYYY-MM-DD). */
  day: string;
  pnl: number;
  contracts: number;
  /** Added from a paper fill: tracked here, never counted against the live account's rules. */
  paper?: boolean;
}

export interface PropStatus {
  balance: number;
  /** Equity incl. open P&L. */
  equity: number;
  peak: number;
  /** Liquidation threshold (account fails at or below this). */
  threshold: number;
  thresholdLocked: boolean;
  distanceToThreshold: number;
  todayPnl: number;
  dailyRemaining: number;
  bestDay: number;
  totalProfit: number;
  consistencyOk: boolean;
  /** Best day as % of total profit. */
  bestDayShare: number;
  breaches: string[];
  passed: boolean;
  failed: boolean;
  days: Array<{ day: string; pnl: number }>;
}

/** Tracks a prop account against its rules. Feed closed trades (and optionally open P&L). */
export class PropTracker {
  readonly trades: PropTrade[] = [];
  private openPnl = 0;
  private peakIntraday: number;
  private failedReason?: string;

  constructor(public rules: PropRules) {
    this.peakIntraday = rules.startBalance;
  }

  addTrade(t: PropTrade): PropStatus {
    const before = this.balance();
    const breaches: string[] = [];
    if (this.rules.maxContracts > 0 && t.contracts > this.rules.maxContracts) breaches.push(`size ${t.contracts} > max ${this.rules.maxContracts}`);
    this.trades.push(t);
    this.openPnl = 0;
    if (this.rules.trailingMode === 'intraday') this.peakIntraday = Math.max(this.peakIntraday, this.balance(), before);
    if (!this.failedReason && breaches.length) this.failedReason = breaches[0];
    return this.latch(this.status(t.day), t.day);
  }

  /** A trailing-drawdown breach fails the account for good: a later recovery above the threshold does not undo it. */
  private latch(st: PropStatus, today?: string): PropStatus {
    if (this.failedReason) return st;
    const hit = st.breaches.find((b) => b.startsWith('trailing drawdown'));
    if (!hit) return st;
    this.failedReason = hit;
    return this.status(today);
  }

  /** Open (unrealised) P&L on trading day `today`; intraday trailing uses the highest equity incl. open profit. */
  setOpenPnl(pnl: number, today?: string): PropStatus {
    this.openPnl = pnl;
    const bal = this.balance();
    if (this.rules.trailingMode === 'intraday') this.peakIntraday = Math.max(this.peakIntraday, bal + pnl);
    return this.latch(this.status(today), today);
  }

  reset(rules = this.rules): void {
    this.rules = rules;
    this.trades.length = 0;
    this.openPnl = 0;
    this.peakIntraday = rules.startBalance;
    this.failedReason = undefined;
  }

  private balance(): number {
    return this.rules.startBalance + this.trades.reduce((a, t) => a + t.pnl, 0);
  }

  /** `today` = the current trading day (default: the last day with a trade): its P&L is "today", and an end-of-day trail does not count it yet. */
  status(today?: string): PropStatus {
    const r = this.rules;
    const days = new Map<string, number>();
    for (const t of this.trades) days.set(t.day, (days.get(t.day) ?? 0) + t.pnl);
    const dayList = [...days.entries()].map(([day, pnl]) => ({ day, pnl })).sort((a, b) => (a.day < b.day ? -1 : 1));
    const balance = this.balance();
    const equity = balance + this.openPnl;
    // Peak used for trailing.
    let peak: number;
    if (r.trailingMode === 'intraday') {
      peak = Math.max(this.peakIntraday, r.startBalance);
      // Rebuild from closed balances in case trades were added in bulk.
      let b = r.startBalance;
      for (const t of this.trades) peak = Math.max(peak, (b += t.pnl));
      peak = Math.max(peak, equity);
    } else {
      peak = r.startBalance;
      let b = r.startBalance;
      for (const d of dayList) {
        b += d.pnl;
        if (d.day !== today) peak = Math.max(peak, b);
      }
    }
    const lockAt = r.startBalance + r.trailLockOffset;
    let threshold = r.trailingDrawdown > 0 ? peak - r.trailingDrawdown : -Infinity;
    let locked = false;
    if (r.trailingDrawdown > 0 && threshold >= lockAt) {
      // The threshold stops trailing once it reaches the lock level (start balance + offset).
      threshold = lockAt;
      locked = true;
    }
    const todayPnl = ((today === undefined ? dayList[dayList.length - 1]?.pnl : days.get(today)) ?? 0) + this.openPnl;
    const totalProfit = balance - r.startBalance;
    const bestDay = dayList.reduce((m, d) => Math.max(m, d.pnl), 0);
    const share = totalProfit > 0 ? (bestDay / totalProfit) * 100 : 0;
    const consistencyOk = !(r.consistencyPct > 0) || totalProfit <= 0 || share <= r.consistencyPct;
    const breaches: string[] = [];
    if (this.failedReason) breaches.push(this.failedReason);
    if (equity <= threshold) breaches.push(`trailing drawdown: equity ${equity.toFixed(2)} ≤ threshold ${threshold.toFixed(2)}`);
    for (const d of dayList) if (r.dailyLossLimit > 0 && d.pnl <= -r.dailyLossLimit) breaches.push(`daily loss limit hit on ${d.day} (${d.pnl.toFixed(2)})`);
    if (r.dailyLossLimit > 0 && this.openPnl < 0 && todayPnl <= -r.dailyLossLimit && !breaches.some((b) => b.startsWith('daily'))) breaches.push('daily loss limit hit (incl. open P&L)');
    const failed = breaches.length > 0;
    const passed = !failed && r.profitTarget > 0 && totalProfit >= r.profitTarget && consistencyOk;
    return {
      balance,
      equity,
      peak,
      threshold,
      thresholdLocked: locked,
      distanceToThreshold: equity - threshold,
      todayPnl,
      dailyRemaining: r.dailyLossLimit > 0 ? r.dailyLossLimit + todayPnl : Infinity,
      bestDay,
      totalProfit,
      consistencyOk,
      bestDayShare: share,
      breaches,
      passed,
      failed,
      days: dayList,
    };
  }
}
