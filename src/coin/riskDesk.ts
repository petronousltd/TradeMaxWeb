/**
 * Coin risk desk maths (pure): portfolio risk of the paper wallet's open tokens from their hourly pool candles.
 *   • Per token: EWMA (λ 0.94) hourly vol → 24 h vol, standalone 24 h VaR 99.
 *   • Portfolio: 24 h historical-simulation VaR 95 / 99 and ES 97.5 over overlapping 24 h windows of common hours;
 *     EWMA covariance → Euler component VaR (each token's additive share).
 *   • Liquidity: exit cost from pool depth (same impact model as the paper wallet) and liquidity-adjusted VaR.
 *   • Concentration (largest weight, HHI), stress scenarios, vol-target sizing and limit checks.
 */
import { alignedReturns, componentVar, ewmaCovariance, historicalTail, normInv } from '../risk/core';
import { DEFAULT_FEE, impactPct } from './paperWallet';

export interface RiskToken {
  key: string;
  symbol: string;
  /** Mark value, USD. */
  value: number;
  /** Pool liquidity, USD. */
  liq: number;
  /** Hourly closes, oldest first. */
  bars: ReadonlyArray<{ t: number; close: number }>;
  /** The sell test says it cannot be sold. */
  cannotSell?: boolean;
  taxPct?: number;
}

export interface CoinLimits {
  /** Max one token, % of equity. */
  maxPosPct: number;
  /** Max liquidity-adjusted 24 h VaR 99, % of equity. */
  maxVarPct: number;
  /** Max position as % of its pool's liquidity. */
  maxPoolPct: number;
  /** 24 h VaR 99 budget per position, % of equity (vol-target sizing). */
  budgetPct: number;
}

export const DEFAULT_COIN_LIMITS: CoinLimits = { maxPosPct: 10, maxVarPct: 15, maxPoolPct: 2, budgetPct: 1 };

export interface TokenRisk {
  key: string;
  symbol: string;
  value: number;
  weight: number;
  /** 24 h vol (fraction). */
  vol24: number;
  /** Standalone 24 h VaR 99 (normal on EWMA vol, capped at the value), USD. */
  var99: number;
  /** Euler component of the portfolio parametric VaR 99, USD (NaN without enough joint data). */
  component: number;
  /** Cost to exit now (impact + fee + tax), USD. */
  exitCost: number;
  /** Position as % of pool liquidity. */
  poolPct: number;
  /** Notional whose 24 h VaR 99 equals the budget, USD. */
  targetNotional: number;
  hours: number;
}

export interface CoinRisk {
  equity: number;
  invested: number;
  tokens: TokenRisk[];
  /** Historical 24 h over common hours (+ standalone VaR of tokens without joint data). */
  hist: { var95: number; var99: number; es975: number; windows: number };
  /** Parametric (EWMA covariance) 24 h VaR 99. */
  paramVar99: number;
  exitCost: number;
  /** Liquidity-adjusted VaR 99 = max(historical, parametric) + exit cost. */
  lvar99: number;
  maxWeight: number;
  /** Herfindahl index of position weights (1 = all in one token). */
  hhi: number;
  stress: Array<{ name: string; pnl: number; note: string }>;
  limits: Array<{ name: string; value: number; limit: number; ok: boolean }>;
  /** Correlation of hourly returns (EWMA) for tokens with joint data. */
  corr: { symbols: string[]; m: number[][] };
}

const H24 = 24;
/** Hours of data a token needs to join the correlated measures. */
export const MIN_HOURS = 48;

function ewmaVolHourly(r: readonly number[], lambda = 0.94): number {
  if (r.length < 5) return NaN;
  const seed = r.slice(0, Math.min(20, r.length));
  let v = seed.reduce((a, x) => a + x * x, 0) / seed.length;
  for (let i = seed.length; i < r.length; i++) v = lambda * v + (1 - lambda) * r[i] * r[i];
  return Math.sqrt(v);
}

/** USD lost to impact, fee and tax when selling the whole position now (all of it if it cannot be sold). */
export function exitCostOf(t: Pick<RiskToken, 'value' | 'liq' | 'cannotSell' | 'taxPct'>, feePct = DEFAULT_FEE): number {
  if (t.cannotSell) return t.value;
  const net = t.value * (1 - impactPct(t.value, t.liq) / 100) * (1 - feePct / 100) * (1 - (t.taxPct ?? 0) / 100);
  return Math.max(0, t.value - net);
}

export function coinRisk(tokens: readonly RiskToken[], cash: number, L: CoinLimits = DEFAULT_COIN_LIMITS): CoinRisk {
  const invested = tokens.reduce((a, t) => a + t.value, 0);
  const equity = cash + invested;
  const z99 = normInv(0.99);
  const rets = tokens.map((t) => {
    const px = t.bars.filter((b) => b.close > 0).map((b) => b.close);
    const r: number[] = [];
    for (let i = 1; i < px.length; i++) r.push(Math.log(px[i] / px[i - 1]));
    return r;
  });
  const ok = rets.map((r) => r.length >= MIN_HOURS);
  const joint = tokens.filter((_, i) => ok[i]);
  const al = alignedReturns(joint.map((t) => t.bars));
  const nH = joint.length ? al.t.length : 0;
  // Overlapping 24 h windows of common hours, today's values.
  const pnl: number[] = [];
  for (let e = H24; e <= nH; e++) {
    let s = 0;
    joint.forEach((t, j) => {
      let r = 0;
      for (let k = e - H24; k < e; k++) r += al.cols[j][k];
      s += t.value * Math.expm1(r);
    });
    pnl.push(s);
  }
  const t95 = historicalTail(pnl, 0.95);
  const t99 = historicalTail(pnl, 0.99);
  const t975 = historicalTail(pnl, 0.975);
  const cov = nH >= 30 ? ewmaCovariance(al.cols).map((row) => row.map((v) => v * H24)) : [];
  const cv = cov.length ? componentVar(joint.map((t) => t.value), cov, 0.99) : undefined;
  const sd = cov.map((row, i) => Math.sqrt(row[i]));
  const corr = { symbols: cov.length ? joint.map((t) => t.symbol) : [], m: cov.map((row, i) => row.map((v, j) => (sd[i] > 0 && sd[j] > 0 ? v / (sd[i] * sd[j]) : i === j ? 1 : 0))) };

  const budget = (equity * L.budgetPct) / 100;
  let ji = 0;
  const trs: TokenRisk[] = tokens.map((t, i) => {
    const vol24 = ewmaVolHourly(rets[i]) * Math.sqrt(H24);
    const comp = ok[i] && cv ? cv.component[ji] : NaN;
    if (ok[i]) ji++;
    const loss = Math.min(1, z99 * vol24);
    return {
      key: t.key,
      symbol: t.symbol,
      value: t.value,
      weight: equity > 0 ? t.value / equity : 0,
      vol24,
      var99: Number.isFinite(vol24) ? t.value * loss : NaN,
      component: comp,
      exitCost: exitCostOf(t),
      poolPct: t.liq > 0 ? (100 * t.value) / t.liq : Infinity,
      targetNotional: Number.isFinite(vol24) && loss > 0 ? budget / loss : 0,
      hours: rets[i].length,
    };
  });
  const exitCost = trs.reduce((a, t) => a + t.exitCost, 0);
  // Tokens outside the joint measures add their standalone VaR (or their whole value), with no diversification credit.
  const standalone = (pick: (i: number) => boolean) => trs.filter((_, i) => pick(i)).reduce((a, t) => a + (Number.isFinite(t.var99) ? t.var99 : t.value), 0);
  const hist99 = (Number.isFinite(t99.var) ? t99.var : 0) + standalone((i) => !ok[i]);
  const param99 = cv ? cv.var + standalone((i) => !ok[i]) : standalone(() => true);
  const lvar99 = Math.min(invested, Math.max(hist99, param99)) + exitCost;
  const hhi = invested > 0 ? trs.reduce((a, t) => a + (t.value / invested) ** 2, 0) : 0;
  const maxWeight = Math.max(0, ...trs.map((t) => t.weight));
  const maxPool = Math.max(0, ...trs.map((t) => t.poolPct));
  const biggest = trs.reduce<TokenRisk | undefined>((a, t) => (!a || t.value > a.value ? t : a), undefined);
  const exitAll = (f: (t: RiskToken) => RiskToken) => tokens.reduce((a, t) => a + exitCostOf(f(t)), 0);
  const stress = [
    { name: 'Meme market −30 %', pnl: -0.3 * invested, note: 'Every token −30 % (a routine meme drawdown)' },
    { name: 'Meme market −50 %', pnl: -0.5 * invested, note: 'Every token −50 % (sector crash)' },
    { name: 'Meme market −80 %', pnl: -0.8 * invested, note: 'Every token −80 % (meme-winter drawdown)' },
    { name: `Largest token rugs${biggest ? ` (${biggest.symbol})` : ''}`, pnl: -(biggest?.value ?? 0) * 0.99, note: 'Liquidity pulled: the biggest position goes to −99 %' },
    { name: 'Pools halve, exit everything', pnl: -exitAll((t) => ({ ...t, liq: t.liq / 2 })), note: 'Pool depth halves, then every position is sold at once' },
    { name: '−30 %, pools halve, exit', pnl: -0.3 * invested - exitAll((t) => ({ ...t, value: t.value * 0.7, liq: t.liq / 2 })), note: 'Market −30 %, liquidity halves, then everything is sold' },
  ];
  const pctE = (x: number) => (equity > 0 ? (100 * x) / equity : Infinity);
  const limits = [
    { name: 'Largest position, % of equity', value: maxWeight * 100, limit: L.maxPosPct, ok: maxWeight * 100 <= L.maxPosPct },
    { name: 'Liquidity-adjusted VaR 99, % of equity', value: pctE(lvar99), limit: L.maxVarPct, ok: pctE(lvar99) <= L.maxVarPct },
    { name: 'Largest position, % of its pool', value: maxPool, limit: L.maxPoolPct, ok: maxPool <= L.maxPoolPct },
  ];
  return {
    equity,
    invested,
    tokens: trs,
    hist: { var95: Number.isFinite(t95.var) ? t95.var : 0, var99: hist99, es975: (Number.isFinite(t975.es) ? t975.es : 0), windows: pnl.length },
    paramVar99: param99,
    exitCost,
    lvar99,
    maxWeight,
    hhi,
    stress,
    limits,
    corr,
  };
}
