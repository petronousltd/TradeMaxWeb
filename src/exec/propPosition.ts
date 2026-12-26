/**
 * Prop position — the Long / Short position tool sized by the Prop calc engine (src/exec/propCalc.ts) instead of
 * account × risk %: the account, rules, divisor N and trade log are the Prop calc's own (saved by the Prop calc window,
 * localStorage trademax.propCalc.v1), so both always agree.
 *   risk budget = remaining drawdown ÷ N (capped by the daily loss limit) → the lot size for the chart's asset at the
 *   drawn stop → the $ at the stop and at the drawn target → the plan: trade / done for today / take a break /
 *   defensive / target reached / breached, the WIN and LOSS branches, trades left today, wins to the target.
 * Lots only — forex (100 000 units), gold / silver (100 / 5 000 oz) and Deriv synthetics (1): no futures logic.
 */
import { DrawdownType, propPlan, PropPlan, propSize, replayLog, rulesFromPct } from './propCalc';
import { calcFxPair, calcMetalOz, calcQuoteRate } from './sizeCalc';
import { stakePlan, StakeResult } from './stakeCalc';

export const PROP_KEY = 'trademax.propCalc.v1';

export interface PropAccountNow {
  startBalance: number;
  maxDD: number;
  dailyLimit: number;
  target: number;
  type: DrawdownType;
  lock: boolean;
  divisor: number;
  balance: number;
  peak: number;
  todayPnl: number;
  /** Round-turn commission per lot ($; 0 = none). */
  commission: number;
  /** Results of the logged trades (for the losing-streak check). */
  recent: number[];
}

const DEF = { startBalance: 50_000, maxDD: 2_000, dailyLimit: 0, target: 3_000, divisor: 7 };
const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const sameLocalDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();

/** The Prop calc's account now, from its saved state (same rules as the Prop calc window). */
export function propAccountFrom(raw: string | null, now = Date.now()): PropAccountNow {
  let s: Record<string, unknown> = {};
  try {
    s = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    s = {};
  }
  const startBalance = num(s.startBalance, DEF.startBalance);
  const R =
    s.rulesPct === true
      ? rulesFromPct(startBalance, { maxLossPct: num(s.maxLossPct, 4), dailyLossPct: num(s.dailyPct, 2), targetPct: num(s.targetPct, 6) })
      : { maxDD: num(s.maxDD, DEF.maxDD), dailyLimit: num(s.dailyLimit, DEF.dailyLimit), target: num(s.target, DEF.target) };
  const type: DrawdownType = s.type === 'trailing-eod' || s.type === 'static' ? s.type : 'trailing-intraday';
  const acc = { startBalance, maxDD: R.maxDD, type, lock: s.lock !== false, divisor: num(s.divisor, DEF.divisor) };
  const log = Array.isArray(s.log)
    ? (s.log as Array<{ pnl?: unknown; t?: unknown }>).filter((t) => typeof t?.pnl === 'number').map((t) => ({ pnl: t.pnl as number, t: typeof t.t === 'number' ? t.t : undefined }))
    : [];
  const useLog = s.useLog !== false;
  const rows = replayLog(acc, log);
  const last = rows[rows.length - 1];
  const fromLog = useLog && rows.length > 0;
  const balance = fromLog ? last.balance : num(s.balance, startBalance);
  const peak = fromLog ? last.peak : Math.max(num(s.peak, startBalance), balance);
  const todayPnl = useLog ? log.filter((t) => t.t !== undefined && sameLocalDay(t.t, now)).reduce((a, t) => a + t.pnl, 0) : num(s.todayPnl, 0);
  return { ...acc, dailyLimit: R.dailyLimit, target: R.target, balance, peak, todayPnl, commission: Math.max(0, num(s.commission, 0)), recent: log.map((t) => t.pnl) };
}

/** Lot spec for the chart's asset: $ per 1.00 price move per lot, the step and the minimum (no futures). */
export interface PropLotSpec {
  /** $ per 1.00 price move per lot (= units × quote→USD). */
  usdPerPoint: number;
  /** Units per lot and the quote → USD rate (1 when the price is in USD). */
  units: number;
  quoteRate: number;
  /** What a unit is: currency units, oz, or coins / index units. */
  unitName: string;
  step: number;
  minLot: number;
  what: string;
  crossWarn: boolean;
  /** Forex / metals trade in lots; crypto / indices / synthetics are shown in units and USD. */
  lotted: boolean;
}

export function propLotSpec(symbol: string, price: number): PropLotSpec {
  const metal = calcMetalOz(symbol);
  if (metal) {
    const q = calcQuoteRate(symbol, price);
    return { usdPerPoint: metal * (q > 0 ? q : 1), units: metal, quoteRate: q > 0 ? q : 1, unitName: 'oz', step: 0.01, minLot: 0.01, what: `${metal.toLocaleString('en-US')} oz per lot`, crossWarn: !(q > 0), lotted: true };
  }
  if (calcFxPair(symbol) || symbol.toUpperCase().startsWith('FRX')) {
    const q = calcQuoteRate(symbol, price);
    return { usdPerPoint: 100_000 * (q > 0 ? q : 1), units: 100_000, quoteRate: q > 0 ? q : 1, unitName: 'units', step: 0.01, minLot: 0.01, what: '100 000 units per lot', crossWarn: !(q > 0), lotted: true };
  }
  // Deriv synthetics / indices / crypto: 1 unit per lot, priced in USD.
  return { usdPerPoint: 1, units: 1, quoteRate: 1, unitName: 'units', step: 0.001, minLot: 0.001, what: '1 unit per lot', crossWarn: false, lotted: false };
}

export interface PropPositionResult {
  valid: boolean;
  lots: number;
  /** $ lost at the stop and made at the target (commission included), for `lots`. */
  risk: number;
  profit: number;
  rr: number;
  budget: number;
  remaining: number;
  floor: number;
  plan?: PropPlan;
  spec: PropLotSpec;
  /** Spread used (price units). */
  spread: number;
  warnings: string[];
}

/** The prop-sized position for a drawn long / short (entry, stop, target). */
export function propPosition(side: 'long' | 'short', entry: number, stop: number, target: number, symbol: string, a: PropAccountNow, spread = 0): PropPositionResult {
  const d = side === 'long' ? 1 : -1;
  const spec = propLotSpec(symbol, entry);
  // The spread is paid once: it adds to the distance to the stop and comes off the distance to the target.
  const sp = Math.max(0, spread || 0);
  const stopDist = (entry - stop) * d + sp, tgtDist = (target - entry) * d - sp;
  const valid = (entry - stop) * d > 0 && tgtDist > 0 && entry > 0;
  const base = propSize({ ...a, stopPoints: 0, pointValue: 0, commission: 0, rewardR: 2 });
  const warnings = base.warnings.filter((w) => !/stop distance|point value/.test(w));
  const out: PropPositionResult = { valid, lots: 0, risk: 0, profit: 0, rr: valid ? tgtDist / stopDist : 0, budget: base.budget, remaining: base.remaining, floor: base.floor, spec, spread: sp, warnings };
  if (!valid) return out;
  const perLot = stopDist * spec.usdPerPoint + a.commission;
  let lots = Number((Math.floor(base.budget / perLot / spec.step + 1e-9) * spec.step).toFixed(6));
  if (lots < spec.minLot) {
    lots = 0;
    if (!base.breached) warnings.push(`the ÷${Math.round(a.divisor)} budget $${base.budget.toFixed(2)} is under the minimum ${spec.minLot} lot ($${(spec.minLot * perLot).toFixed(2)}) — tighten the stop or stand aside`);
  }
  // Cross pair (quote not in USD, no rate): the $ per pip is unknown, so no size rather than a wrong one.
  if (spec.crossWarn) {
    lots = 0;
    warnings.push('cross pair: the $ per pip is unknown (quote not in USD) — no size; use a USD-quoted pair');
  }
  out.lots = lots;
  out.risk = lots * perLot;
  out.profit = lots * (tgtDist * spec.usdPerPoint - a.commission);
  out.plan = propPlan({ ...a, risk: out.risk, winProfit: Math.max(0, out.profit) });
  return out;
}

/** Box settings the stake plan reads (src/drawing/model.ts PositionProps). */
export interface StakeOpts {
  spread?: number;
  tFee?: number;
  tMm?: number;
  sRisk?: number;
  sProfit?: number;
  sMaxLev?: number;
}

/** Stake & leverage for the prop box: risk = the $ typed (0 = the ÷N budget), the asset's quote rate and units. */
export function propStake(o: StakeOpts, side: 'long' | 'short', entry: number, stop: number, target: number, pp: PropPositionResult, a: PropAccountNow, limits: { maxLeverage?: number; mmPct?: number } = {}): StakeResult {
  return stakePlan({
    side,
    entry,
    stop,
    target,
    riskUsd: o.sRisk && o.sRisk > 0 ? o.sRisk : pp.budget,
    profitUsd: o.sProfit && o.sProfit > 0 ? o.sProfit : 0,
    spread: o.spread ?? 0,
    feePct: o.tFee ?? 0.035,
    // Typed values win; else the venue's own limits for this market (Vest GC 25×), else 0.5 % / 50×.
    mmPct: o.tMm ?? limits.mmPct ?? 0.5,
    maxLev: o.sMaxLev && o.sMaxLev >= 1 ? o.sMaxLev : (limits.maxLeverage ?? 50),
    account: a.balance,
    quoteRate: pp.spec.quoteRate,
    unitsPerLot: pp.spec.units,
  });
}

const usd = (v: number) => `$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const lotTxt = (n: number) => `${Number(n.toFixed(3))} lot${n === 1 ? '' : 's'}`;

/** Chart lines for the box: the size line, the account line, the plan headline and the branches. */
export function propPositionLines(r: PropPositionResult, a: PropAccountNow): { size: string; account: string; plan: string; branches: string[]; status: PropPlan['status'] | 'invalid' } {
  const n = Math.max(3, Math.min(15, Math.round(a.divisor)));
  if (!r.valid) return { size: r.spread > 0 ? 'Prop: the target must be past the entry by more than the spread, the stop on the other side' : 'Prop: the stop and the target must be on opposite sides of the entry', account: '', plan: '', branches: [], status: 'invalid' };
  return {
    size: `PROP ÷${n}: ${r.lots > 0 ? (r.spec.lotted ? `${lotTxt(r.lots)} (${r.spec.what})` : `${Number((r.lots * r.spec.units).toFixed(3))} ${r.spec.unitName}`) : 'no trade'} · −${usd(r.risk)} / +${usd(r.profit)} · R:R ${r.rr.toFixed(2)}${r.spread > 0 ? ' · spread in' : ''}`,
    account: `Balance ${usd(a.balance)} · floor ${usd(r.floor)} · room ${usd(Math.max(0, r.remaining))} · budget ${usd(r.budget)}${a.dailyLimit > 0 ? ` · daily limit ${usd(a.dailyLimit)}` : ''}`,
    plan: r.plan?.headline ?? '',
    branches: [...(r.plan?.steps ?? []), ...r.warnings.map((w) => `⚠ ${w}`)],
    status: r.plan?.status ?? 'trade',
  };
}

// ── Cached read of the saved Prop calc state (the chart draws every frame) ──
let cache: { at: number; raw: string | null; acc: PropAccountNow } | undefined;
export function propAccountNow(): PropAccountNow {
  const now = Date.now();
  if (cache && now - cache.at < 1000) return cache.acc;
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(PROP_KEY);
  } catch {
    raw = null;
  }
  cache = { at: now, raw, acc: cache && cache.raw === raw && now - cache.at < 60_000 ? cache.acc : propAccountFrom(raw, now) };
  return cache.acc;
}
