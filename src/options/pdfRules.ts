/**
 * Rules and formulas from the shorter option PDFs, as pure functions (used by the book library window,
 * src/ui/optionsPdfMount.ts):
 *  - Option Adjustments (after M. Catolico, "Trade Adjustment Basics"): 1-period σ = P·V/√t, the 1.5 σ noise trigger,
 *    the normal probability table, the bullish adjustment tree (long call → vertical → butterfly → condor on rallies;
 *    long call → 1×2 ratio → open ratio condor → lower open ratio condor on declines), the box lock-in, exits.
 *  - Option Strategy Cheat Sheet: per strategy the IV-vs-HV condition, volatility / skew / DTE window and profit target;
 *    iron-butterfly wing = ATM IV · √(days / 365) · ATM strike.
 *  - Option & Future Basics: futures daily mark-to-market, contract value, chips (intrinsic) and hawa (time value)
 *    measured from the futures price.
 *  - Option Derivative (primer): put-call parity, the first-order delta / gamma / theta updates, delta-by-moneyness
 *    bands, normal coverage (68.3 / 95.4 / 99.7 %).
 *  - Option Trading Secrets: the long-dated debit spread "surrogate" (gold 2000 / 2400 example), the write-side
 *    guard (no put writing into a major downtrend) and the four-question option analysis.
 */
import { bsm, probAbove, probTouch, type Right } from './pricing';
import { erf } from './strategies';

// ── Catolico: noise threshold ───────────────────────────────────────────────

/** One-period standard deviation of the underlying: P · V / √t (t = periods per year; 252 days, 6.5 × 252 hours). */
export const sigmaMove = (P: number, V: number, periodsPerYear = 252) => (P * V) / Math.sqrt(periodsPerYear);
/** n-day σ: P · V · √(n / 252). */
export const sigmaDays = (P: number, V: number, n: number) => P * V * Math.sqrt(n / 252);
/** Two-sided normal coverage of ±k σ (1.5 σ → 86.6 %). */
export const coverage = (k: number) => erf(k / Math.SQRT2);
export const PROB_TABLE = [1, 1.5, 2, 2.5, 3].map((k) => ({ k, p: coverage(k) }));

export type Move = 'up' | 'down' | 'none';

/** Has the price left the noise band k·σ around the last decision price? */
export function triggerMove(last: number, now: number, V: number, k = 1.5, periodsPerYear = 252): { move: Move; band: number } {
  const band = k * sigmaMove(last, V, periodsPerYear);
  return { move: now >= last + band ? 'up' : now <= last - band ? 'down' : 'none', band };
}

// ── Catolico: adjustment tree on a call position (strike → signed qty) ──────

export type CallBook = Record<number, number>;
export type AdjState = 'long_call' | 'vertical' | 'fly' | 'condor' | 'ratio' | 'open_ratio_condor' | 'open_ratio_condor_2';

export interface AdjStep {
  from: AdjState;
  move: 'up' | 'down';
  to: AdjState;
  /** Orders to add, strike offsets from the reference strike K (in strike steps). */
  add: Array<{ dk: number; qty: number }>;
  text: string;
}

/** The worked sequences (strikes in steps of one listed strike; K = the original long call strike). */
export const ADJ_TREE: AdjStep[] = [
  { from: 'long_call', move: 'up', to: 'vertical', add: [{ dk: 1, qty: -1 }], text: 'Rally past the trigger: sell the next call up → bull vertical (locks part of the gain, cuts the cost basis).' },
  { from: 'vertical', move: 'up', to: 'fly', add: [{ dk: 1, qty: -1 }, { dk: 2, qty: 1 }], text: 'Rally again: sell another short-strike call and buy the next one up → butterfly (often a net credit = locked profit; hold with minimal adjustment).' },
  { from: 'fly', move: 'up', to: 'condor', add: [{ dk: 1, qty: 1 }, { dk: 2, qty: -2 }, { dk: 3, qty: 1 }], text: 'Rally again: fly roll — buy the body call, sell two of the next strike, buy the one above → condor (profit zone shifts up; reverts to a debit).' },
  { from: 'long_call', move: 'down', to: 'ratio', add: [{ dk: 1, qty: -2 }], text: 'Drop past the trigger: sell two calls one strike up → 1×2 ratio (cost reduction; uncovered call above).' },
  { from: 'ratio', move: 'down', to: 'open_ratio_condor', add: [{ dk: -1, qty: 1 }, { dk: 0, qty: -2 }, { dk: 1, qty: 1 }], text: 'Drop again: add a butterfly one strike lower → open ratio condor (profit zone ratchets down, residual short-call risk much smaller).' },
  { from: 'open_ratio_condor', move: 'down', to: 'open_ratio_condor_2', add: [{ dk: -2, qty: 1 }, { dk: -1, qty: -2 }, { dk: 0, qty: 1 }], text: 'Drop again: add another butterfly lower. At the next step it is prudent to consider closing rather than adjusting again.' },
];

export function adjustBook(book: CallBook, K: number, step: number, add: ReadonlyArray<{ dk: number; qty: number }>): CallBook {
  const out: CallBook = { ...book };
  for (const a of add) {
    const k = Number((K + a.dk * step).toFixed(6));
    out[k] = (out[k] ?? 0) + a.qty;
    if (out[k] === 0) delete out[k];
  }
  return out;
}

export function nextAdjustment(state: AdjState, move: 'up' | 'down'): AdjStep | undefined {
  return ADJ_TREE.find((s) => s.from === state && s.move === move);
}

/** Box lock-in of a winning call vertical K1 / K2: add −1 K1 put, +1 K2 put; locked value K2 − K1 at expiry. */
export const boxLegs = (K1: number, K2: number) => [
  { right: 'call' as Right, K: K1, qty: 1 },
  { right: 'call' as Right, K: K2, qty: -1 },
  { right: 'put' as Right, K: K1, qty: -1 },
  { right: 'put' as Right, K: K2, qty: 1 },
];
export const boxProfit = (K1: number, K2: number, netCost: number) => K2 - K1 - netCost;

export const ADJ_EXITS = [
  'Closing a winner outright is fine — adjusting is optional when it only adds commissions.',
  'A butterfly put on for a net credit has locked a profit: hold it with minimal adjustment.',
  'After about three adjustments against you, consider closing rather than adjusting again.',
  'Adjusting lowers the cost basis and moves the profit zone; it never turns a loser into a winner.',
  'Boxes: watch dividends (early assignment of the short legs) and pin risk at expiry.',
  'Long premium (negative theta): short decision frame — a day or an hour. Short premium: up to a week, or widen the trigger to 2–2.5 σ.',
];

// ── Cheat sheet ──────────────────────────────────────────────────────────────

export type IvTrend = 'rising' | 'falling' | 'stable';

export interface CheatRow {
  key: string;
  name: string;
  /** Needed IV vs HV relation (undefined = not stated). */
  ivVsHv?: 'above' | 'below';
  ivLevel?: 'low' | 'high' | 'any';
  /** Acceptable IV trends. */
  trend?: IvTrend[];
  skew: string;
  dte: [number, number];
  /** Profit target as a fraction of the credit / debit (from the sheet), if stated. */
  target?: [number, number];
  /** Must be entered for a credit. */
  credit?: boolean;
  notes: string[];
}

export const CHEAT_SHEET: CheatRow[] = [
  { key: 'bull_put_spread', name: 'Vertical spread (credit)', ivVsHv: 'above', trend: ['stable', 'falling'], skew: 'Flat areas where the hedge is cheap', dte: [30, 60], target: [0.6, 0.7], credit: true, notes: ['Directional opinion.', 'Check the expected range; place the short strike outside it.', 'Confirm with technicals (RSI, stochastics, MACD, Bollinger, Fibonacci).'] },
  { key: 'bull_call_spread', name: 'Vertical spread (debit)', ivVsHv: 'below', trend: ['rising'], skew: 'An up-tick in skew where the short leg is sold expensive', dte: [30, 90], notes: ['Directional opinion.', 'Theta negative.', 'Confirm with technicals.'] },
  { key: 'iron_condor', name: 'Iron condor', ivVsHv: 'above', ivLevel: 'any', trend: ['falling', 'stable'], skew: 'Somewhat steep', dte: [60, 60], target: [0.5, 0.6], credit: true, notes: ['Any IV level, ideally falling.'] },
  { key: 'iron_butterfly', name: 'Iron butterfly', ivVsHv: 'above', trend: ['falling'], skew: 'Flat put skew, steep call skew: buy the strangle cheap, sell the straddle expensive', dte: [10, 30], target: [0.1, 0.1], credit: true, notes: ['IV mid-range and falling.', 'Take ~10 % and get out quickly.', 'ATM decays exponentially, OTM much less.', 'Wings: ATM IV × √(days / 365) × ATM strike.'] },
  { key: 'long_calendar', name: 'Long calendar', ivLevel: 'low', skew: 'Not much impact', dte: [10, 30], notes: ['Low IV, good (positive) term structure.', 'Long vega — back month moves more with IV; you want IV up.', 'Theta positive.', 'Sell the front month when it trades ~10 % above its normal IV.', 'Front IV above back IV is a good sign — check for an event.'] },
  { key: 'short_calendar', name: 'Short calendar', ivLevel: 'high', skew: 'Not much', dte: [10, 30], notes: ['High IV, negative term structure, directional opinion helps.', 'Short vega — you want IV to drop; theta negative.', 'Front months with low IV vs the back months.', 'The IV drop must outpace the theta loss. Check for events.'] },
  { key: 'short_strangle', name: 'Short strangle', ivVsHv: 'above', ivLevel: 'high', trend: ['stable', 'falling'], skew: 'Elevated', dte: [10, 30], notes: ['Good for earnings; timing matters.', 'Collect the most IV before the exponential theta decay starts.'] },
  { key: 'ratio_backspread_credit', name: 'Ratio spread (long)', ivLevel: 'low', skew: 'Flat', dte: [30, 60], target: [0.05, 0.1], credit: true, notes: ['Directional opinion; IV low.', 'Enter for a credit.', 'Needs a move in your direction and IV to rise; 5–10 % profit target.'] },
  { key: 'ratio_frontspread_credit', name: 'Ratio spread (short)', skew: '—', dte: [0, 365], credit: true, notes: ['Always enter for a credit.', 'Needs the underlying to move against the strikes (skew shrinks; it then closes for a credit too).', 'If it can be closed for a credit — exit.', 'If it moves toward the strikes, wait until the long has intrinsic value and the short does not (close to expiry).'] },
];

export interface CheatIn {
  iv: number;
  hv: number;
  trend: IvTrend;
  dte: number;
  /** IV rank 0–1 (for "low" / "high"). */
  ivRank?: number;
  /** Net premium per share: + debit, − credit. */
  net?: number;
}

export function cheatCheck(row: CheatRow, x: CheatIn): Array<{ test: string; ok: boolean | undefined }> {
  const out: Array<{ test: string; ok: boolean | undefined }> = [];
  if (row.ivVsHv) out.push({ test: `IV ${row.ivVsHv === 'above' ? '>' : '<'} HV (${(x.iv * 100).toFixed(1)} vs ${(x.hv * 100).toFixed(1)})`, ok: row.ivVsHv === 'above' ? x.iv > x.hv : x.iv < x.hv });
  if (row.ivLevel && row.ivLevel !== 'any') out.push({ test: `IV ${row.ivLevel} (rank ${x.ivRank === undefined ? '—' : Math.round(x.ivRank * 100)})`, ok: x.ivRank === undefined ? undefined : row.ivLevel === 'low' ? x.ivRank < 0.35 : x.ivRank > 0.5 });
  if (row.trend) out.push({ test: `IV ${row.trend.join(' or ')} (now ${x.trend})`, ok: row.trend.includes(x.trend) });
  out.push({ test: `${row.dte[0]}–${row.dte[1]} days (now ${Math.round(x.dte)})`, ok: x.dte >= row.dte[0] - 0.5 && x.dte <= row.dte[1] + 0.5 });
  if (row.credit && x.net !== undefined) out.push({ test: 'Entered for a credit', ok: x.net < 0 });
  return out;
}

/** Iron-butterfly wing width: ATM IV · √(days / 365) · ATM strike. */
export const ironFlyWing = (atmIv: number, days: number, atmStrike: number) => atmIv * Math.sqrt(days / 365) * atmStrike;

// ── Futures basics ───────────────────────────────────────────────────────────

export const contractValue = (price: number, lot: number) => price * lot;

/** Daily mark-to-market: each day (close − previous reference) × lot × side; the first reference is the entry. */
export function markToMarket(entry: number, closes: readonly number[], lot: number, side: 1 | -1 = 1): Array<{ close: number; mtm: number; cum: number }> {
  let ref = entry;
  let cum = 0;
  return closes.map((c) => {
    const mtm = (c - ref) * lot * side;
    cum += mtm;
    ref = c;
    return { close: c, mtm, cum };
  });
}

/** Chips (intrinsic, from the FUTURES price) and hawa (time value) of an option. */
export function chipsHawa(right: Right, K: number, futures: number, premium: number): { chips: number; hawa: number } {
  const chips = Math.max(0, right === 'call' ? futures - K : K - futures);
  return { chips, hawa: premium - chips };
}

// ── Derivative primer ────────────────────────────────────────────────────────

/** Put-call parity c = S + p − X e^{−rT}: the call implied by a put (and vice versa). */
export const parityCall = (S: number, p: number, X: number, r: number, T: number) => S + p - X * Math.exp(-r * T);
export const parityPut = (S: number, c: number, X: number, r: number, T: number) => c - S + X * Math.exp(-r * T);
/** First-order updates used in the primer. */
export const deltaUpdate = (premium: number, delta: number, dS: number) => premium + delta * dS;
export const gammaUpdate = (delta: number, gamma: number, dS: number) => delta + gamma * dS;
export const thetaUpdate = (premium: number, theta: number, days: number) => premium + theta * days;

export const DELTA_BANDS = [
  { band: 'Deep ITM', lo: 0.8, hi: 1 },
  { band: 'Slightly ITM', lo: 0.6, hi: 1 },
  { band: 'ATM', lo: 0.45, hi: 0.55 },
  { band: 'Slightly OTM', lo: 0.3, hi: 0.45 },
  { band: 'Deep OTM', lo: 0, hi: 0.3 },
];
export const NORMAL_COVERAGE = [1, 2, 3].map((k) => ({ k, p: coverage(k) }));

// ── Trading secrets ──────────────────────────────────────────────────────────

/** Long-dated debit spread ("surrogate"): payoff at the short strike vs the cost. */
export function surrogate(Klong: number, longCost: number, Kshort: number, shortCredit: number): { cost: number; width: number; maxProfit: number; payoffOverCost: number; profitOverCost: number } {
  const cost = longCost - shortCredit;
  const width = Kshort - Klong;
  return { cost, width, maxProfit: width - cost, payoffOverCost: width / cost, profitOverCost: (width - cost) / cost };
}

/** Write-side guard: no naked put into a major downtrend (close below a falling 50-day average). */
export function majorDowntrend(closes: readonly number[], n = 50, slopeBars = 10): boolean {
  if (closes.length < n + slopeBars) return false;
  const sma = (end: number) => closes.slice(end - n, end).reduce((a, b) => a + b, 0) / n;
  const now = sma(closes.length);
  const before = sma(closes.length - slopeBars);
  return closes[closes.length - 1] < now && now < before;
}

export interface OptionAnalysis {
  fair: number;
  market: number;
  /** + overvalued (good to sell), − undervalued (good to buy), fraction of fair. */
  rich: number;
  /** Probability of profit held to expiry (buyer's view). */
  popBuyer: number;
  /** Probability the strike is touched before expiry. */
  pTouch: number;
  delta: number;
}

/** The four entry questions: fair value (at your vol forecast), P(profit) to expiry, P(touch), delta. */
export function optionAnalysis(right: Right, S: number, K: number, T: number, market: number, iv: number, forecastVol: number, r = 0, q = 0): OptionAnalysis {
  const fair = bsm({ right, S, K, T, sigma: forecastVol, r, q }).price;
  const g = bsm({ right, S, K, T, sigma: iv, r, q });
  const be = right === 'call' ? K + market : K - market;
  const pAbove = probAbove(S, be, T, iv, r, q);
  return { fair, market, rich: fair > 0 ? (market - fair) / fair : 0, popBuyer: right === 'call' ? pAbove : 1 - pAbove, pTouch: probTouch(S, K, T, iv, r, q), delta: g.delta };
}
