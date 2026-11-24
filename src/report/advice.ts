/**
 * Report suggestions (pure): from a finished backtest's trades, the account settings and its KPIs, works out
 *  - a safe risk per trade: the largest % of balance (from a ladder) where Monte Carlo runs of these trades run out of
 *    money ≤ 1 % of the time and the 95th-percentile drawdown stays within the drawdown limit; capped at ¼ Kelly;
 *  - the balance the chosen $ risk needs for that %, and how many losses in a row the account can take;
 *  - the trading window: named sessions (UTC) and the best 4-hour window by net R, with enough trades;
 *  - plain rules to avoid blowing the account (daily loss limit, stop after a losing run, open-trade cap, markets /
 *    hours to skip), each from the numbers.
 * Used by src/ui/reportMount.ts (Suggestions view). Guidance from past results, not a forecast.
 */
import { Kpis, monteCarlo, SimOpts, SimTrade } from './metrics';

export interface RiskStep {
  pct: number;
  ruinPct: number;
  dd95: number;
  medianEnd: number;
}
export interface SessionStat {
  name: string;
  /** UTC hours [start, end). */
  from: number;
  to: number;
  n: number;
  winRate: number;
  r: number;
  avgR: number;
}
export interface Advice {
  hasEdge: boolean;
  /** Suggested risk per trade, % of balance (0 = do not trade it live). */
  riskPct: number;
  riskUsd: number;
  /** Balance the user's chosen $ risk needs at the suggested %. */
  balanceForRisk: number;
  /** Losses in a row the chosen settings can absorb before the account cannot fund a trade. */
  lossesToRuin: number;
  /** 95th-percentile longest losing run in resampled sequences. */
  streak95: number;
  quarterKellyPct: number;
  ladder: RiskStep[];
  sessions: SessionStat[];
  bestWindow?: SessionStat;
  worstHours: string[];
  skipMarkets: string[];
  bestMarkets: string[];
  dailyStopR: number;
  maxOpenSuggest: number;
  steps: string[];
}

const LADDER = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 5, 7.5, 10];
export const SESSIONS: Array<[string, number, number]> = [
  ['Asia (Tokyo)', 0, 9],
  ['London', 7, 16],
  ['New York', 13, 22],
  ['London–New York overlap', 13, 16],
  ['Late US / pre-Asia', 21, 24],
];

/** Longest losing run, 95th percentile, from resampled win/loss sequences (seeded). */
function streak95(rNet: readonly number[], runs = 400): number {
  const n = rNet.length;
  if (!n) return 0;
  let a = 99;
  const rand = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const longest: number[] = [];
  for (let k = 0; k < runs; k++) {
    let s = 0;
    let m = 0;
    for (let i = 0; i < n; i++) {
      if (rNet[Math.floor(rand() * n)] < 0) m = Math.max(m, ++s);
      else s = 0;
    }
    longest.push(m);
  }
  longest.sort((x, y) => x - y);
  return longest[Math.floor(0.95 * (runs - 1))];
}

export function advise(taken: readonly SimTrade[], opts: SimOpts, k: Kpis, maxDdLimitPct = 30): Advice {
  const rNet = taken.map((t) => t.rNet);
  const hasEdge = k.trades >= 20 && k.expectancyR > 0 && k.profitFactor > 1;
  const quarterKellyPct = Math.max(0, k.kellyPct / 4);
  const ladder: RiskStep[] = rNet.length
    ? LADDER.map((pct) => {
        const mc = monteCarlo(rNet, { ...opts, sizing: 'percent', risk: pct, costPerTrade: 0 }, 400, 11);
        return { pct, ruinPct: mc.ruinPct, dd95: mc.ddPct[1], medianEnd: mc.end[2] };
      })
    : [];
  const safe = ladder.filter((s) => s.ruinPct <= 1 && s.dd95 <= maxDdLimitPct && s.medianEnd > opts.balance);
  let riskPct = hasEdge && safe.length ? safe[safe.length - 1].pct : 0;
  if (riskPct && quarterKellyPct > 0) riskPct = Math.min(riskPct, Math.max(0.25, Math.floor(quarterKellyPct * 4) / 4));
  // An edge that is not statistically proven yet gets a small size until more trades confirm it.
  if (riskPct && k.pValue >= 0.05) riskPct = Math.min(riskPct, 0.5);
  const userRiskUsd = opts.sizing === 'fixed' ? opts.risk : opts.sizing === 'percent' ? (opts.balance * opts.risk) / 100 : taken.length ? taken.reduce((s, t) => s + t.riskUsd, 0) / taken.length : 0;
  const s95 = streak95(rNet);

  // Sessions and the best 4-hour window (entry hour, UTC).
  const byHour = Array.from({ length: 24 }, () => ({ n: 0, w: 0, r: 0 }));
  for (const t of taken) {
    const h = new Date(t.tFill).getUTCHours();
    byHour[h].n++;
    byHour[h].r += t.rNet;
    if (t.rNet > 0) byHour[h].w++;
  }
  const win = (name: string, from: number, to: number): SessionStat => {
    let n = 0;
    let w = 0;
    let r = 0;
    for (let h = from; h < to; h++) {
      const c = byHour[h % 24];
      n += c.n;
      w += c.w;
      r += c.r;
    }
    return { name, from, to, n, winRate: n ? (w / n) * 100 : 0, r, avgR: n ? r / n : 0 };
  };
  const sessions = SESSIONS.map(([n, a, b]) => win(n, a, b));
  const minN = Math.max(5, Math.round(taken.length * 0.08));
  const windows = Array.from({ length: 24 }, (_, h) => win(`${String(h).padStart(2, '0')}:00–${String((h + 4) % 24).padStart(2, '0')}:00 UTC`, h, h + 4)).filter((s) => s.n >= minN);
  const bestWindow = windows.length ? windows.reduce((a, b) => (b.r > a.r ? b : a)) : undefined;
  const worstHours = byHour
    .map((c, h) => ({ h, ...c }))
    .filter((c) => c.n >= Math.max(4, minN / 2) && c.r < 0 && c.r / c.n < k.expectancyR - 0.25)
    .sort((a, b) => a.r - b.r)
    .slice(0, 4)
    .map((c) => `${String(c.h).padStart(2, '0')}:00 UTC (${c.n} trades, ${c.r.toFixed(1)}R)`);
  const skipMarkets = k.bySymbol
    .filter((g) => g.n >= 4 && g.r < -2)
    .slice(-6)
    .map((g) => `${g.key.split('|')[1]} (${g.r.toFixed(1)}R in ${g.n})`);
  const bestMarkets = k.bySymbol
    .filter((g) => g.n >= 3 && g.r > 0)
    .slice(0, 6)
    .map((g) => `${g.key.split('|')[1]} (+${g.r.toFixed(1)}R in ${g.n})`);
  const dailyStopR = Math.max(2, Math.min(5, Math.round(Math.max(2, s95 / 2))));
  const maxOpenSuggest = Math.max(1, Math.min(k.maxOpen || 1, riskPct ? Math.floor(6 / riskPct) : 1, 5));

  const steps: string[] = [];
  const riskNowPct = (userRiskUsd / opts.balance) * 100;
  if (!hasEdge)
    steps.push(
      k.trades < 20
        ? `Only ${k.trades} trades: too few to judge. Run a longer period or more markets before risking money.`
        : `This setup lost money over the test (${k.expectancyR.toFixed(2)}R a trade). Do not trade it live as it is; change the settings, markets or hours and test again.`,
    );
  if (k.pValue >= 0.05 && hasEdge) steps.push(`The edge is not yet statistically proven (p = ${k.pValue.toFixed(2)}). Start at the low end (0.25–0.5 % a trade) or on a demo until more trades confirm it.`);
  if (riskPct && riskNowPct > riskPct * 1.25) steps.push(`Your risk is ${riskNowPct.toFixed(1)} % of the balance a trade. Cut it to about ${riskPct} % (${'$'}${((opts.balance * riskPct) / 100).toFixed(0)}), or keep $${userRiskUsd.toFixed(0)} a trade with a balance of at least $${Math.ceil((userRiskUsd * 100) / riskPct).toLocaleString('en-US')}.`);
  if (k.stopBeyondLiq) steps.push(`${k.stopBeyondLiq} trades had the stop beyond the liquidation price at ${opts.leverage ?? 10}× and ${k.liquidations} were liquidated (the whole margin lost, not 1R). Lower the leverage so liquidation sits well past every stop.`);
  if (k.ruinAt) steps.push('The test account ran out of money. That alone means the risk per trade was too large for the balance.');
  steps.push(`Expect losing runs of up to ${s95} trades (95 % of reshuffled runs stay at or below this). Size so that ${s95} losses in a row cost no more than about ${Math.round(s95 * (riskPct || 0.5))} % of the balance.`);
  steps.push(`Stop for the day after −${dailyStopR}R, and pause for a day after ${Math.max(3, Math.round(s95 * 0.7))} losses in a row to check that the market still suits the strategy.`);
  if (k.maxOpen > maxOpenSuggest) steps.push(`The test had up to ${k.maxOpen} trades open at once. Cap it at ${maxOpenSuggest} so related markets moving together cannot hit several stops at once.`);
  if (bestWindow && bestWindow.r > 0) steps.push(`Trade mainly ${bestWindow.name} (${bestWindow.n} trades, ${bestWindow.r.toFixed(1)}R, ${bestWindow.winRate.toFixed(0)} % won).`);
  if (worstHours.length) steps.push(`Avoid new entries at ${worstHours.join(', ')}.`);
  if (skipMarkets.length) steps.push(`Drop or review the markets that lost the most: ${skipMarkets.join(', ')}.`);
  steps.push('Re-run this report every month; if the live win rate falls below the bottom of the 95 % range, stop and re-test.');

  return {
    hasEdge,
    riskPct,
    riskUsd: (opts.balance * riskPct) / 100,
    balanceForRisk: riskPct ? (userRiskUsd * 100) / riskPct : 0,
    lossesToRuin: userRiskUsd > 0 ? Math.floor(opts.balance / (userRiskUsd + opts.costPerTrade)) : 0,
    streak95: s95,
    quarterKellyPct,
    ladder,
    sessions,
    bestWindow,
    worstHours,
    skipMarkets,
    bestMarkets,
    dailyStopR,
    maxOpenSuggest,
    steps,
  };
}
