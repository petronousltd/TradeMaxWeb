/**
 * The book strategy library: every strategy the eleven option books document, grouped by book, as leg recipes that are
 * priced with Black-Scholes on a model market (spot, ATM IV, skew, DTE, strike step) or mapped onto a loaded chain,
 * plus the PDFs' own worked examples (exact strikes, premiums, lot and the stated expiry P&L) so the window can show the
 * source numbers next to the recomputed ones. Rules are paraphrased with short attributions — no PDF text is copied.
 * Used by src/ui/optionsPdfMount.ts; tested in tests/pdfStrategies.test.ts.
 */
import { bsm, YEAR_MS, type Right } from './pricing';
import type { OptLeg } from './strategies';

export type PdfId = 'strategies' | 'elliott' | 'johnson' | 'adjust' | 'cheat' | 'velez' | 'garch' | 'radial' | 'derivative' | 'basics' | 'secrets';

export interface PdfSource {
  id: PdfId;
  title: string;
  /** Short attribution. */
  by: string;
  file: string;
  /** What the window builds from it. */
  built: string;
  /** What it describes that cannot be built, and why. */
  limits: string[];
}

export const PDFS: PdfSource[] = [
  { id: 'strategies', title: 'Option Trading Strategies', by: 'NIFTY / RIL strategy e-book (50 strategies)', file: 'kupdf.net_option-trading-strategiespdf.pdf', built: 'All 50 strategies (15 bullish, 27 neutral, 8 bearish) with their worked expiry examples recomputed.', limits: ['Calendar and diagonal examples mix lot sizes (50 vs 250) and need a pricing model — they are priced here with Black-Scholes, so the book\'s calendar case numbers are shown but not matched.', 'Several stated example P&Ls are arithmetically wrong in the book; the table flags them.', 'No entry / exit / adjustment rules beyond one-line notes.'] },
  { id: 'elliott', title: 'Option Trading with Elliott Wave', by: 'after W. Gorman (EWI), Course 1: Vertical Spreads', file: 'kupdf.net_option-trading-with-elliott-wave (1).pdf', built: 'The 10 vertical strategies, the wave → strategy matrix, Fibonacci price / time targets, hard rules and the four worked trades.', limits: ['Wave counting is subjective: the planner takes your count (the chart\'s OPTION TACTICS layer has an automatic ATR-zigzag count).', 'The attribute tables are images in the book; they were rebuilt from the prose.', 'Option stops are not guaranteed in fast markets — exits are underlying levels.'] },
  { id: 'johnson', title: 'Option Strategy Risk/Return Ratios', by: 'after Brian Johnson (2014)', file: 'kupdf.net_brian-johnson-option-strategy-risk-return-ratios-…pdf', built: 'DTRRR / VTRRR / RTRRR, the 9-point scenario table and chart with the −4 warning line, the five income strategies (monthly and weekly) and the delta-neutral condor optimiser.', limits: ['The book\'s scenario Greeks come from OptionVue\'s skew + CEV model (not published); scenarios here are sticky-strike with a linear skew.', 'DVIV / DVRF need vol-index and T-bill history: they are inputs (defaults from the book\'s example).', 'The integer hybrid optimiser is only described conceptually; the condor grid search is built, the hybrid uses the book\'s legs.'] },
  { id: 'adjust', title: 'Option Adjustments', by: 'after M. Catolico, "Trade Adjustment Basics" (2007)', file: 'kupdf.net_option-adjustments.pdf', built: 'The σ noise trigger (P·V/√t, 1.5 σ), the probability table, the up / down adjustment tree (vertical, fly, condor, ratio, open ratio condor), the box lock-in and the exit rules.', limits: ['Some decision-tree edges (vertical down, fly down, ratio up, "reverse fly roll") are pictured with no construction — not built.', 'Position IV for multi-leg trades is not defined in the book; a single common IV is used.', 'The hourly-threshold example labels a 1 σ number as 1.5 σ; the formula is used with k applied separately.'] },
  { id: 'cheat', title: 'Option Strategy Cheat Sheet', by: 'one-page cheat sheet', file: 'kupdf.net_option-strategy-cheat-sheet.pdf', built: 'Nine rows as checklists (IV vs HV, IV trend, skew, DTE window, profit target, credit) and the iron-butterfly wing formula.', limits: ['Skew conditions are qualitative ("flat", "somewhat steep"); they are shown, not scored.', 'Technical confirmation (RSI, MACD…) is left to the chart.'] },
  { id: 'velez', title: 'Option Trading Tactics', by: 'after Oliver Velez, "Options Trading The Pristine Way" (2001)', file: 'kupdf.net_option-trading-tactics-with-oliver-velez (1).pdf', built: 'The Pristine combination scan (3–5 bar run, COG / tail, band + CCI(5)) on the loaded daily bars, the buy-call / buy-put choice, the NASDAQ 20/40 MA rule and the QCOM / INTC break-evens.', limits: ['Tail size and entry stops are not quantified in the book; the defaults of the existing OPTION TACTICS layer are used and marked.'] },
  { id: 'garch', title: 'GARCH Models in Option Trading', by: 'after K. Juttmann (AENORM 56, 2007)', file: 'kupdf.net_garch-in-option-trading.pdf', built: 'GARCH(1,1), TARCH and CTARCH fitted by Student-t maximum likelihood on the loaded history, vol forecasts over the option life, the buy / sell / filtered signal and the delta-neutral portfolio return (eq. 7).', limits: ['The 2001–2006 Euro Stoxx back-test needs daily historical implied vols, which free feeds do not provide; the signal is computed for today (and on the IV history TradeMax stores).'] },
  { id: 'radial', title: 'Radial Option Pricing', by: 'after A. Pena, "Option Pricing with Radial Basis Functions" (Wilmott)', file: 'kupdf.net_radial-option-pricing.pdf', built: 'The multiquadric RBF collocation pricer (European call, American put, up-and-out call), the convergence table vs Black-Scholes, Δ / Γ, and the V-surface over price × time.', limits: ['θ and the shape parameter are not stated in the paper; θ = ½ and c = 4·Δx reproduce its tables to 5 decimals.', 'The American put T = 3 case gives 6.9394 vs the paper\'s 6.9305 (an unreported detail).'] },
  { id: 'derivative', title: 'Option Derivative (primer)', by: 'student primer on calls, puts and Greeks', file: 'kupdf.net_option-derivative-final.pdf', built: 'The four single-leg positions, put-call parity, first-order delta / gamma / theta updates, delta bands, premium-vs-volatility and time-decay charts.', limits: ['Strategies such as covered calls or straddles are only named, without legs (they are built under the Strategies PDF).', 'The historical-vol formula and exchange margin are not in the book.'] },
  { id: 'basics', title: 'Option & Future Basics', by: 'NSE F&O basics slides', file: 'kupdf.net_option-amp-future-basics.pdf', built: 'Long / short futures, the daily mark-to-market ledger, roll-over, buying / selling options, the long future + protective put and long + short-ATM-call hedges, chips & hawa.', limits: ['SPAN / exposure margins and lot-size tables come from the exchange and change over time.', 'A few slide figures are inconsistent (e.g. a notional that is not price × lot); they are not used.'] },
  { id: 'secrets', title: 'Option Trading Secrets', by: 'slides on option analysis and writing', file: 'kupdf.net_option-trading-secrets.pdf', built: 'The long-dated debit-spread "surrogate" (gold 2000 / 2400), the four-question option analysis (fair value, P(profit), P(touch), delta), the no-put-writing-in-a-downtrend guard, naked put and credit spread writing.', limits: ['Psychology slides ("tell no one", stratagems) are guidance, not rules.'] },
];

// ── Leg recipes ──────────────────────────────────────────────────────────────

/** Strike rule: listed-strike steps from ATM, a target |delta|, or a fraction of spot. */
export type StrikeRule = number | { delta: number } | { pct: number };

export interface LegSpec {
  kind: Right | 'stock';
  qty: number;
  k?: StrikeRule;
  exp?: 'near' | 'far';
  /** Stock: entry price offset in strike steps (stock repair: bought higher). */
  px?: number;
  /** Stock: size it as the delta hedge of the option legs (qty sign: +1 hedge, −1 opposite). */
  hedge?: boolean;
}

export interface BookExample {
  /** Spot at entry. */
  spot: number;
  lot: number;
  /** Compact legs: "+C5200@200 -2P5100@50 +S5200" (S = stock / future at the price after @, default spot). */
  legs: string;
  /** Expiry spot → P&L stated in the book (whole lot). */
  cases: Array<[number, number]>;
  note?: string;
}

export interface PdfStrategy {
  id: string;
  pdf: PdfId;
  name: string;
  view: string;
  legs: LegSpec[];
  /** Default DTE: near and far expiry. */
  dte?: [number, number];
  entry?: string[];
  exit?: string[];
  adjust?: string[];
  example?: BookExample;
  /** Cheat-sheet row key. */
  cheat?: string;
  /** Default model market for this strategy (e.g. Johnson's RUT example). */
  market?: Partial<ModelMarket>;
}

const C = (k: StrikeRule, qty = 1, exp?: 'near' | 'far'): LegSpec => ({ kind: 'call', qty, k, exp });
const P = (k: StrikeRule, qty = 1, exp?: 'near' | 'far'): LegSpec => ({ kind: 'put', qty, k, exp });
const STK = (qty = 100, px?: number): LegSpec => ({ kind: 'stock', qty, px });

const s = (id: string, name: string, view: string, legs: LegSpec[], x: Partial<PdfStrategy> = {}): PdfStrategy => ({ id, pdf: 'strategies', name, view, legs, ...x });

// Option Trading Strategies (50): strikes in steps of one listed strike from ATM, as in the book's 100-point NIFTY grid.
const STRATEGIES: PdfStrategy[] = [
  s('long_call', 'Long call', 'Bullish', [C(0)], { example: { spot: 5300, lot: 50, legs: '+C5200@200', cases: [[5500, 5000], [5100, -10000]] }, entry: ['Buy when you expect a rise; risk is the premium.'] }),
  s('synthetic_long_call', 'Synthetic long call', 'Bullish', [STK(), P(0)], { example: { spot: 720, lot: 250, legs: '+S720 +P700@10', cases: [[690, -7500], [720, -2500], [750, 5000]] }, entry: ['Own the stock and buy an ATM / OTM put: a call-like payoff.'] }),
  s('short_put', 'Short put', 'Bullish', [P(0, -1)], { example: { spot: 5200, lot: 50, legs: '-P5200@70', cases: [[5400, 3500], [5000, -6500]] } }),
  s('covered_call', 'Covered call', 'Neutral to mildly bullish', [STK(), C(1, -1)], { example: { spot: 745, lot: 250, legs: '+S745 -C760@15', cases: [[755, 6250], [780, 7500]] }, entry: ['The call strike is the price you would be happy to sell at.'] }),
  s('long_combo', 'Long combo', 'Bullish', [P(-2, -1), C(2)], { example: { spot: 5200, lot: 50, legs: '-P5000@25 +C5400@35', cases: [[4800, -20500], [5100, -5500], [5600, 9500]], note: 'The book\'s 4800 and 5100 cases are arithmetically off (−10 500 and −500 by its own premiums).' } }),
  s('collar', 'Collar', 'Protected bullish', [STK(), P(0), C(2, -1)], { example: { spot: 5200, lot: 50, legs: '+S5200 -C5400@25 +P5200@85', cases: [[4900, -3000], [5200, -3000], [5500, 7000]] } }),
  s('bull_call_spread', 'Bull call spread', 'Moderately bullish', [C(-1), C(1, -1)], { example: { spot: 5180, lot: 50, legs: '+C5100@165 -C5300@55', cases: [[5000, -5500], [5200, 6000], [5400, 4500]], note: 'The book\'s 5200 case (+6 000) is wrong: by its premiums it is −500.' }, cheat: 'bull_call_spread' }),
  s('bull_put_spread', 'Bull put spread', 'Moderately bullish (credit)', [P(-2), P(1, -1)], { example: { spot: 5300, lot: 50, legs: '+P5100@45 -P5400@180', cases: [[5000, -8250], [5200, -3250], [5500, 6750]] }, cheat: 'bull_put_spread' }),
  s('call_backspread', 'Call ratio backspread', 'Bullish, volatility up', [C(-1, -1), C(1, 2)], { example: { spot: 5200, lot: 50, legs: '-C5100@165 +2C5300@50', cases: [[5500, 3250], [4900, 3250], [5250, -4250]] }, cheat: 'ratio_backspread_credit' }),
  s('married_put', 'Married put', 'Bullish with insurance', [STK(), P(0)], { example: { spot: 745, lot: 250, legs: '+S745 +P740@20', cases: [[710, -6250], [740, -6250], [770, 1250]] } }),
  s('bull_calendar', 'Bull calendar spread', 'Mildly bullish, time decay', [C(1, -1, 'near'), C(1, 1, 'far')], { dte: [30, 60], example: { spot: 5300, lot: 50, legs: '-C5400@25 +C5400@110', cases: [], note: 'Calendar P&L at the near expiry depends on the far leg\'s value — priced here with Black-Scholes; the book\'s cases mix lot sizes.' } }),
  s('covered_combination', 'Covered combination', 'Neutral to mildly bullish', [STK(), C(1, -1), P(-1, -1)], { example: { spot: 745, lot: 250, legs: '+S745 -C760@15 -P720@1', cases: [[700, -12250], [740, 2750], [780, 7750]] } }),
  s('diagonal_bull_call', 'Diagonal bull call spread', 'Bullish', [C(1, -1, 'near'), C(-1, 1, 'far')], { dte: [30, 60] }),
  s('stock_repair', 'Stock repair', 'Recover a losing long', [STK(100, 2), C(0), C(1, -2)], { example: { spot: 5200, lot: 50, legs: '+S5400 +C5200@100 -2C5300@55', cases: [[5100, -14500], [5300, 500], [5500, 500]] }, entry: ['After a loss on a long: buy 1 ATM call, sell 2 OTM calls for ~zero cost — the break-even drops, upside is capped.'] }),
  s('protective_put', 'Protective put', 'Bullish with insurance', [STK(), P(0)], { example: { spot: 745, lot: 250, legs: '+S745 +P740@20', cases: [[710, -6250], [740, -6250], [770, 1250]] }, exit: ['After a sharp rally a stop can be placed on the put (its time value decays as the stock rises).'] }),
  // Neutral (27)
  s('long_straddle', 'Long straddle', 'Big move either way', [C(0), P(0)], { example: { spot: 5250, lot: 50, legs: '+C5200@130 +P5200@65', cases: [[4600, 20250], [5100, -4750], [5600, 10250]] } }),
  s('short_straddle', 'Short straddle', 'Range-bound', [C(0, -1), P(0, -1)], { example: { spot: 5200, lot: 50, legs: '-C5200@100 -P5200@80', cases: [[5000, -1000], [5250, 6500], [5400, -1000]] } }),
  s('long_strangle', 'Long strangle', 'Big move either way', [C(1), P(-1)], { example: { spot: 5200, lot: 50, legs: '+C5300@55 +P5100@50', cases: [[4800, 9750], [5100, -5250], [5600, 9750]] } }),
  s('short_strangle', 'Short strangle', 'Range-bound', [C(1, -1), P(-1, -1)], { example: { spot: 5200, lot: 50, legs: '-C5300@55 -P5100@50', cases: [[5000, 0], [5250, 5000], [5400, 0]], note: 'The book used 50 for the call premium in its cases (credit 5 000); with 55 the cases are 250 / 5 250 / 250.' }, cheat: 'short_strangle' }),
  s('long_call_butterfly', 'Long call butterfly', 'Pinned near the body', [C(-1), C(0, -2), C(1)], { example: { spot: 5200, lot: 50, legs: '-2C5200@100 +C5100@165 +C5300@55', cases: [[4900, -1000], [5200, 4000], [5400, -1000]] } }),
  s('short_call_butterfly', 'Short call butterfly', 'Breakout either way', [C(-1, -1), C(0, 2), C(1, -1)], { example: { spot: 5200, lot: 50, legs: '+2C5200@100 -C5100@165 -C5300@55', cases: [[4900, 1000], [5200, -10500], [5500, 1000]], note: 'The book\'s 5200 case (−10 500) should be −4 000.' } }),
  s('long_put_butterfly', 'Long put butterfly', 'Pinned near the body', [P(-1), P(0, -2), P(1)], { example: { spot: 5200, lot: 50, legs: '-2P5200@85 +P5100@50 +P5300@135', cases: [[5000, -750], [5200, 4250], [5400, -750]] } }),
  s('short_put_butterfly', 'Short put butterfly', 'Breakout either way', [P(-1, -1), P(0, 2), P(1, -1)], { example: { spot: 5200, lot: 50, legs: '+2P5200@85 -P5100@50 -P5300@135', cases: [[5000, 750], [5200, -4250], [5400, 750]] } }),
  s('strap', 'Strap', 'Big move, more likely up', [C(0, 2), P(0)], { example: { spot: 5200, lot: 50, legs: '+2C5200@100 +P5200@85', cases: [[4900, 750], [5200, -14250], [5400, 5750]] } }),
  s('strip', 'Strip', 'Big move, more likely down', [P(0, 2), C(0)], { example: { spot: 5200, lot: 50, legs: '+2P5200@85 +C5200@100', cases: [[4900, 16500], [5200, -13500], [5400, -3500]] } }),
  s('long_call_ladder', 'Long call ladder', 'Mildly bullish, vol down', [C(-1), C(1, -1), C(2, -1)], { example: { spot: 5200, lot: 50, legs: '+C5100@165 -C5300@55 -C5400@25', cases: [[5100, -4250], [5300, 5750], [5500, 750]] } }),
  s('long_put_ladder', 'Long put ladder', 'Mildly bearish, vol down', [P(2), P(0, -1), P(-1, -1)], { example: { spot: 5200, lot: 50, legs: '+P5400@200 -P5200@85 -P5100@50', cases: [[5100, 6750], [5300, 1750], [5500, -3250]] } }),
  s('short_call_ladder', 'Short call ladder', 'Bullish, vol up', [C(-1, -1), C(0), C(1)], { example: { spot: 5200, lot: 50, legs: '-C5100@165 +C5200@100 +C5300@55', cases: [[4900, 500], [5200, -4500], [5500, 5500]] } }),
  s('short_put_ladder', 'Short put ladder', 'Bearish, vol up', [P(1, -1), P(0), P(-1)], { example: { spot: 5200, lot: 50, legs: '-P5300@135 +P5200@85 +P5100@50', cases: [[4900, 5000], [5200, -8500], [5500, 0]], note: 'The book\'s 5200 case (−8 500) should be −5 000.' } }),
  s('long_call_condor', 'Long call condor', 'Range-bound', [C(-2), C(-1, -1), C(1, -1), C(2)], { example: { spot: 5200, lot: 50, legs: '+C5000@240 -C5100@165 -C5300@55 +C5400@25', cases: [[4900, -2250], [5200, 2750], [5500, -2250]] } }),
  s('short_call_condor', 'Short call condor', 'Breakout either way', [C(-2, -1), C(-1), C(1), C(2, -1)], { example: { spot: 5200, lot: 50, legs: '-C5000@240 +C5100@165 +C5300@55 -C5400@25', cases: [[4900, 2250], [5200, -2750], [5500, 2250]] } }),
  s('neutral_calendar', 'Neutral calendar spread', 'Neutral, time decay', [C(0, -1, 'near'), C(0, 1, 'far')], { dte: [30, 60], example: { spot: 5300, lot: 50, legs: '-C5300@65 +C5300@160', cases: [], note: 'Needs a pricing model at the near expiry (priced here); the book\'s cases mix lot sizes.' }, cheat: 'long_calendar' }),
  s('long_guts', 'Long guts', 'Big move either way', [C(-1), P(1)], { example: { spot: 5250, lot: 50, legs: '+C5200@100 +P5300@135', cases: [[5000, 3250], [5250, -6750], [5500, 6750]], note: 'The book\'s 5500 case (6 750) should be 3 250.' } }),
  s('short_guts', 'Short guts', 'Range-bound', [C(-1, -1), P(1, -1)], { example: { spot: 5250, lot: 50, legs: '-C5200@100 -P5300@135', cases: [[5000, -3250], [5250, 6750], [5500, -3250]] } }),
  s('ratio_call_spread', 'Ratio call spread (1:2)', 'Neutral to mildly bullish', [C(-1), C(1, -2)], { example: { spot: 5200, lot: 50, legs: '+C5100@165 -2C5300@55', cases: [[5000, -2750], [5200, 2250], [5400, 2250]] }, cheat: 'ratio_frontspread_credit' }),
  s('ratio_call_write', 'Ratio call write', 'Neutral', [STK(), C(0, -2)], { example: { spot: 5200, lot: 50, legs: '+S5200 -2C5200@100', cases: [[5000, 0], [5200, 10000], [5400, 0]] } }),
  s('ratio_put_spread', 'Ratio put spread (1:2)', 'Neutral to mildly bearish', [P(1), P(-1, -2)], { example: { spot: 5200, lot: 50, legs: '+P5300@135 -2P5100@50', cases: [[5000, 3250], [5200, 3250], [5400, -1750]] } }),
  s('ratio_put_write', 'Ratio put write', 'Neutral', [STK(-100), P(0, -2)], { example: { spot: 5200, lot: 50, legs: '-S5200 -2P5200@85', cases: [[5000, -1500], [5200, 8500], [5400, -1500]] } }),
  s('iron_condor', 'Iron condor', 'Range-bound (credit)', [C(2, -1), C(3), P(-1, -1), P(-2)], { example: { spot: 5200, lot: 50, legs: '-C5400@25 +C5500@10 -P5100@50 +P5000@25', cases: [[4800, -3000], [5300, 2000], [5700, -3000]] }, cheat: 'iron_condor' }),
  s('iron_butterfly', 'Iron butterfly', 'Pinned (credit)', [C(0, -1), C(1), P(0, -1), P(-1)], { example: { spot: 5200, lot: 50, legs: '-C5200@100 +C5300@55 -P5200@85 +P5100@50', cases: [[5000, -1000], [5200, 4000], [5400, -1000]] }, cheat: 'iron_butterfly' }),
  s('reverse_iron_condor', 'Reverse iron condor', 'Breakout either way', [C(2, -1), C(1), P(-1), P(-2, -1)], { example: { spot: 5200, lot: 50, legs: '-C5400@25 +C5300@55 +P5100@50 -P5000@25', cases: [[4800, 2250], [5200, -2750], [5600, 2250]] } }),
  s('reverse_iron_butterfly', 'Reverse iron butterfly', 'Breakout either way', [C(1, -1), C(0), P(0), P(-1, -1)], { example: { spot: 5200, lot: 50, legs: '-C5300@55 +C5200@100 +P5200@85 -P5100@50', cases: [[5000, 1000], [5200, -4000], [5400, 1000]] } }),
  s('calendar_straddle', 'Calendar straddle', 'Neutral, time decay', [C(0, -1, 'near'), P(0, -1, 'near'), C(0, 1, 'far'), P(0, 1, 'far')], { dte: [30, 60] }),
  // Bearish (8)
  s('short_call', 'Short call', 'Bearish', [C(1, -1)], { example: { spot: 5300, lot: 50, legs: '-C5400@120', cases: [[5200, 6000], [5600, -4000]] } }),
  s('long_put', 'Long put', 'Bearish', [P(0)], { example: { spot: 5200, lot: 50, legs: '+P5300@115', cases: [[5100, 4250]] } }),
  s('protective_call', 'Protective call', 'Short stock with insurance', [STK(-100), C(0)], { example: { spot: 745, lot: 250, legs: '-S745 +C740@22', cases: [[720, 750], [742, -4250], [760, -4250]] } }),
  s('covered_put', 'Covered put', 'Bearish to neutral', [STK(-100), P(0, -1)], { example: { spot: 5200, lot: 50, legs: '-S5200 -P5200@100', cases: [[5000, 5000], [5200, 5000], [5400, -5000]] } }),
  s('bear_call_spread', 'Bear call spread', 'Moderately bearish (credit)', [C(2), C(-2, -1)], { example: { spot: 5300, lot: 50, legs: '+C5500@35 -C5100@275', cases: [[5000, 12000], [5200, 7000], [5600, -8000]] } }),
  s('bear_put_spread', 'Bear put spread', 'Moderately bearish', [P(2), P(-2, -1)], { example: { spot: 5200, lot: 50, legs: '+P5400@200 -P5000@30', cases: [[4900, 11500], [5300, -3500], [5500, -8500]], note: 'The book states the outlay as 13 500; by its premiums it is 8 500.' } }),
  s('put_backspread', 'Put ratio backspread', 'Bearish, volatility up', [P(1, -1), P(-1, 2)], { example: { spot: 5200, lot: 50, legs: '-P5300@135 +2P5100@50', cases: [[4900, 1750], [5250, -750], [5500, 1750]] } }),
  s('diagonal_bear_put', 'Diagonal bear put spread', 'Bearish', [P(-1, -1, 'near'), P(1, 1, 'far')], { dte: [30, 60] }),
];

const ew = (id: string, name: string, view: string, legs: LegSpec[], x: Partial<PdfStrategy>): PdfStrategy => ({ id, pdf: 'elliott', name, view, legs, ...x });
const EW_STRATS: PdfStrategy[] = [
  ew('ew_bull_call_spread', 'Bull call spread', 'Countertrend up-move: waves 2, 4, B, D, X of a downtrend — early entry', [C(0), C(3, -1)], { dte: [120, 120], entry: ['Long the ATM (or slightly ITM) call, short the call at the Fibonacci target.', 'Enter early in the wave; 3–6 months, shorter only when the time projection says the move is near.'], exit: ['Unwind at the target, or if the count is invalidated (the hard rules).'] }),
  ew('ew_bear_put_spread', 'Bear put spread', 'Countertrend down-move: waves 2, 4, B, D, X of an uptrend — early entry', [P(0), P(-3, -1)], { dte: [120, 120], example: { spot: 1.5854, lot: 1, legs: '+P1.585@0.0228 -P1.525@0.0054', cases: [[1.5676, 0], [1.525, 0.0426], [1.6, -0.0174]], note: 'Euro FX, 23 Apr 2008: debit 0.0174, max reward 0.0426, break-even 1.5676; closed 8 May for +0.0211.' }, entry: ['Long the ATM put, short the put at the target (diagonal start / Fibonacci retracement).'], exit: ['Exit at the target; plan B above the wave-5 projection / divider.'] }),
  ew('ew_bull_call_ladder', 'Bull call ladder', 'Countertrend up-move, middle stage (e.g. wave C of 2)', [C(-1), C(3, -1), C(4, -1)], { dte: [30, 30], example: { spot: 1862.5, lot: 1, legs: '+C1850@84 -C2010@18.5 -C2050@11', cases: [[1850, -54.5], [2010, 105.5], [1904.5, 0], [2155.5, 0]], note: 'NASDAQ-100, 16 Apr 2008: debit 54.50, max reward 105.50, break-evens 1904.50 / 2155.50; closed 13 May for +32 (59 %).' }, entry: ['First short at the Fibonacci cluster (C = A with .618), second short so the upper break-even sits beyond the .786 retracement.'], exit: ['Close if price breaks the low of wave B; unwind at the cluster.'] }),
  ew('ew_bear_put_ladder', 'Bear put ladder', 'Countertrend down-move, middle stage', [P(1), P(-3, -1), P(-4, -1)], { dte: [30, 30], entry: ['Mirror of the call ladder. Second break-even = K2 + K3 − K1 + debit (the book\'s text has the sign wrong).'] }),
  ew('ew_ratio_call', 'Ratio call spread (1:2)', 'Late stage of a wave 2 / 4 that is countertrend two degrees up — expecting up', [C(-1), C(2, -2)], { dte: [30, 30], entry: ['Only waves 2 or 4, at a relatively low degree, late in the wave; push the upper break-even as far as possible.'], exit: ['Uncapped risk: rely on the hard rules only.'] }),
  ew('ew_ratio_put', 'Ratio put spread (1:2)', 'Late stage of a wave 2 / 4, countertrend two degrees up — expecting down', [P(1), P(-2, -2)], { dte: [30, 30] }),
  ew('ew_bear_call_ladder', 'Bear call ladder (credit)', 'With the trend up: wave 3 / 5 after a shallow or ambiguous 2 / 4', [C(-1, -1), C(1), C(3)], { dte: [140, 140], example: { spot: 315, lot: 1, legs: '-C300@31.40 +C330@18.11 +C350@12.68', cases: [[300, 0.61], [330, -29.39], [379.39, 0], [395, 15.61]], note: 'Heating oil (×100), 11 Apr 2008: credit 0.61, max risk 29.39, break-evens 300.61 / 379.39; closed 22 May for +31.04.' }, entry: ['Must be a net credit; long strikes at the first wave-5 target; expiry at or after the .382 time target.'], exit: ['Hold toward the .618 target when an extension is plausible; exit on a channel break.'] }),
  ew('ew_bull_put_ladder', 'Bull put ladder (credit)', 'With the trend down: wave 3 / 5 after a shallow / ambiguous 2 / 4', [P(1, -1), P(-1), P(-3)], { dte: [140, 140] }),
  ew('ew_call_backspread', 'Call ratio backspread', 'With the trend up: extended 3rd / 5th after a deep 2 / 4, clear count', [C(-1, -1), C(0, 2)], { dte: [150, 150], example: { spot: 9.5, lot: 1, legs: '-C9.00@1.571 +2C9.50@1.310', cases: [[9.5, -1.549], [11.049, 0], [13.75, 2.701]], note: 'Natural gas, 27 Mar 2008: debit 1.049, max risk 1.549, break-even 11.049, +2.701 at 13.750; closed 8 Jul for +1.454.' }, entry: ['Smallest debit with the break-even near the minimum (.618) target; expiry after the Fibonacci time window.'], exit: ['Unwind at least a month before expiry (time decay); plan-B unwind one tick beyond the wave that must not be overlapped.'] }),
  ew('ew_put_backspread', 'Put ratio backspread', 'With the trend down: extended 3rd / 5th after a deep 2 / 4', [P(1, -1), P(0, 2)], { dte: [150, 150], entry: ['Break-even = lower strike − max risk (the book\'s text has the sign wrong).'] }),
];

const jn = (id: string, name: string, legs: LegSpec[], dte: [number, number], x: Partial<PdfStrategy> = {}): PdfStrategy => ({
  id,
  pdf: 'johnson',
  name,
  view: 'Market-neutral income',
  legs,
  dte,
  market: { S: 901.6, iv: 0.206, step: 5, skew: 0.9, r: 0.001, q: 0, nearDte: dte[0], farDte: dte[1] },
  entry: ['Enter as one delta-neutral limit order at the mid (put strikes sit farther out than call strikes because of skew).', 'Prefer the candidate with the least negative DTRRR, VTRRR and RTRRR.'],
  adjust: ['Adjust when DTRRR or VTRRR crosses your warning level (the book illustrates −4.00); choose the adjustment whose resulting ratios are best.'],
  exit: ['Exit at a more extreme ratio level, or at your P&L targets; never hold with Theta ≤ 0.', 'Calendars: do not hold past the front expiry.'],
  ...x,
});
const JOHNSON: PdfStrategy[] = [
  jn('jn_iron_condor', 'Iron condor (RUT, monthly)', [C({ delta: 0.0676 }, 3), C({ delta: 0.106 }, -3), P({ delta: 0.0986 }, -3), P({ delta: 0.0604 }, 3)], [29, 57]),
  jn('jn_calendar', 'ATM call calendar (monthly)', [C(0, -8, 'near'), C(0, 8, 'far')], [29, 57]),
  jn('jn_iron_butterfly', 'Iron butterfly, broken wing (monthly)', [C({ delta: 0.137 }, 2), C(0, -2), P(0, -2), P({ delta: 0.135 }, 2)], [29, 57]),
  jn('jn_double_diagonal', 'Double diagonal', [C({ delta: 0.211 }, 1, 'far'), C(0, -1), P(0, -1), P({ delta: 0.223 }, 1, 'far')], [29, 57]),
  jn('jn_hybrid', 'Hybrid (put BWB + put calendar + call BWB)', [P({ pct: 870 / 901.6 }, 4), P({ pct: 855 / 901.6 }, -8), P({ pct: 825 / 901.6 }, 4), P({ pct: 850 / 901.6 }, -1, 'near'), P({ pct: 850 / 901.6 }, 1, 'far'), C({ pct: 955 / 901.6 }, 1), C({ pct: 940 / 901.6 }, -2), C({ pct: 930 / 901.6 }, 1)], [29, 57], { entry: ['Put butterfly first (largest cost impact), then the put calendar (hedges delta / vega), then the call butterfly — delta-neutral only in aggregate.'] }),
  jn('jn_weekly_condor', 'Iron condor (weekly, 8 DTE)', [C({ delta: 0.0676 }, 3), C({ delta: 0.106 }, -3), P({ delta: 0.0986 }, -3), P({ delta: 0.0604 }, 3)], [8, 15]),
  jn('jn_weekly_calendar', 'ATM calendar (weekly 8 / 15 DTE)', [C(0, -8, 'near'), C(0, 8, 'far')], [8, 15]),
  jn('jn_weekly_butterfly', 'Iron butterfly (weekly)', [C({ delta: 0.137 }, 2), C(0, -2), P(0, -2), P({ delta: 0.135 }, 2)], [8, 15]),
];

const ad = (id: string, name: string, legs: LegSpec[], x: Partial<PdfStrategy> = {}): PdfStrategy => ({ id, pdf: 'adjust', name, view: 'Bullish start, adjusted as price moves', legs, dte: [30, 60], market: { S: 80, iv: 0.3, step: 5, skew: 0, r: 0.05 }, ...x });
const ADJUST: PdfStrategy[] = [
  ad('ca_long_call', 'Long call (start)', [C(0)], { adjust: ['Up past 1.5 σ → sell the next call: vertical.', 'Down past 1.5 σ → sell two calls one strike up: 1×2 ratio.'] }),
  ad('ca_vertical', 'Vertical (after a rally)', [C(0), C(1, -1)], { adjust: ['Up again → butterfly (sell another short-strike call, buy the next one up).'] }),
  ad('ca_fly', 'Butterfly (after two rallies)', [C(0), C(1, -2), C(2)], { adjust: ['Up again → fly roll into a condor.'], exit: ['A fly put on for a credit has locked a profit: hold with minimal adjustment.'] }),
  ad('ca_condor', 'Condor (fly roll up)', [C(0), C(1, -1), C(2, -1), C(3)]),
  ad('ca_ratio', '1×2 ratio (after a drop)', [C(0), C(1, -2)], { adjust: ['Down again → add a butterfly one strike lower: open ratio condor.'] }),
  ad('ca_open_ratio_condor', 'Open ratio condor (after two drops)', [C(-1), C(0, -1), C(1, -1)], { adjust: ['Down again → add another butterfly lower; after that consider closing.'] }),
  ad('ca_box', 'Box (lock a winning vertical)', [C(0), C(1, -1), P(0, -1), P(1)], { exit: ['Locked value = strike width at expiry; watch dividends and pin risk.'] }),
];

const ch = (id: string, name: string, view: string, legs: LegSpec[], cheat: string, dte: [number, number]): PdfStrategy => ({ id, pdf: 'cheat', name, view, legs, cheat, dte });
const CHEAT: PdfStrategy[] = [
  ch('cs_credit_vertical', 'Vertical spread (credit)', 'Directional, IV > HV', [P(-1, -1), P(-2)], 'bull_put_spread', [45, 45]),
  ch('cs_debit_vertical', 'Vertical spread (debit)', 'Directional, IV < HV', [C(0), C(2, -1)], 'bull_call_spread', [60, 60]),
  ch('cs_iron_condor', 'Iron condor', 'IV > HV, any IV level, falling', [C(2, -1), C(3), P(-2, -1), P(-3)], 'iron_condor', [60, 60]),
  ch('cs_iron_butterfly', 'Iron butterfly (formula wings)', 'IV > HV, mid-range and falling', [C(0, -1), C(2), P(0, -1), P(-2)], 'iron_butterfly', [20, 20]),
  ch('cs_long_calendar', 'Long calendar', 'IV low, good term structure', [C(0, -1, 'near'), C(0, 1, 'far')], 'long_calendar', [20, 50]),
  ch('cs_short_calendar', 'Short calendar', 'IV high, directional opinion', [C(0, 1, 'near'), C(0, -1, 'far')], 'short_calendar', [20, 50]),
  ch('cs_short_strangle', 'Short strangle', 'IV high, IV > HV', [C(2, -1), P(-2, -1)], 'short_strangle', [20, 20]),
  ch('cs_ratio_long', 'Ratio spread (long) for a credit', 'Directional, IV low', [C(-1, -1), C(1, 2)], 'ratio_backspread_credit', [45, 45]),
  ch('cs_ratio_short', 'Ratio spread (short) for a credit', 'Underlying must move away from the strikes', [C(0), C(2, -2)], 'ratio_frontspread_credit', [45, 45]),
];

const vz = (id: string, name: string, view: string, legs: LegSpec[], x: Partial<PdfStrategy>): PdfStrategy => ({ id, pdf: 'velez', name, view, legs, dte: [35, 35], ...x });
const VELEZ: PdfStrategy[] = [
  vz('vz_long_call', 'Buy calls (Pristine buy setup)', 'After 3–5 red bars + bottoming tail / bull COG, at the lower band with CCI(5) oversold, in an uptrend', [C(0)], { example: { spot: 50, lot: 1, legs: '+C50@3', cases: [[47, -3], [50, -3], [53, 0], [57, 4]], note: 'QCOM Sept 50 call for $3: break-even 53, max loss 3 (per share).' }, entry: ['ATM for both worked examples; 1–2 strikes ITM (high delta) when less sure.', 'Expiry beyond the holding period + 15 days — decay accelerates in the last 15 days.'], exit: ['Target: the 20 SMA, then the opposite band; most you can lose is the premium.'] }),
  vz('vz_long_put', 'Buy puts (Pristine sell setup)', 'After 3–5 green bars + topping tail / bear COG, at the upper band with CCI(5) overbought, in a downtrend', [P(0)], { example: { spot: 32.5, lot: 1, legs: '+P32.5@2.5', cases: [[35, -2.5], [30, 0], [27, 3]], note: 'INTC Aug 32.50 put for $2.50: break-even 30.' } }),
  vz('vz_short_put', 'Sell puts (NASDAQ above rising 20 / 40 MA)', 'Uptrend on the index', [P(-1, -1)], { example: { spot: 32.5, lot: 1, legs: '-P32.5@2.5', cases: [[35, 2.5], [30, 0], [27, -3]] } }),
  vz('vz_short_call', 'Sell calls (NASDAQ below falling 20 / 40 MA)', 'Downtrend on the index', [C(1, -1)], { example: { spot: 50, lot: 1, legs: '-C50@3', cases: [[50, 3], [53, 0], [57, -4]] } }),
];

const GARCH: PdfStrategy[] = [
  { id: 'ga_long_hedged_put', pdf: 'garch', name: 'Long delta-hedged ATM put (GARCH > IV)', view: 'Buy volatility: the forecast exceeds the implied vol', legs: [P(0), { kind: 'stock', qty: 1, hedge: true }], dte: [30, 30], entry: ['Long one ATM put plus Δ of the underlying (delta neutral) when the GARCH forecast over the option life is above its IV.', 'Filtered rule: only when the gap exceeds a threshold.'], exit: ['Hold one day, then re-evaluate (the paper re-decides daily).'] },
  { id: 'ga_short_hedged_put', pdf: 'garch', name: 'Short delta-hedged ATM put (GARCH < IV)', view: 'Sell volatility: implied vol is above the forecast', legs: [P(0, -1), { kind: 'stock', qty: -1, hedge: true }], dte: [30, 30], entry: ['Short the ATM put, hedged with −Δ of the underlying, when IV exceeds the GARCH forecast.'], exit: ['One-day holding period; the paper found profits came from overpriced options (2003–04), not from detecting cheap ones.'] },
];

const RADIAL: PdfStrategy[] = [
  { id: 'rb_euro_call', pdf: 'radial', name: 'European call (RBF-priced)', view: 'Benchmark contract', legs: [C(0)], dte: [365, 365], market: { S: 15, iv: 0.3, r: 0.05, step: 1, skew: 0 } },
  { id: 'rb_american_put', pdf: 'radial', name: 'American put (RBF with early exercise)', view: 'Benchmark contract', legs: [P(0)], dte: [152, 152], market: { S: 50, iv: 0.4, r: 0.1, step: 1, skew: 0 } },
  { id: 'rb_up_out_call', pdf: 'radial', name: 'Up-and-out call (barrier at 2× strike)', view: 'Cheaper capped call; payoff 0 once the barrier is touched', legs: [C(0)], dte: [365, 365], market: { S: 15, iv: 0.3, r: 0.05, step: 1, skew: 0 } },
];

const DERIV: PdfStrategy[] = [
  { id: 'dv_long_call', pdf: 'derivative', name: 'Long call', view: 'Bullish', legs: [C(0)], example: { spot: 67, lot: 1, legs: '+C75@5', cases: [[85, 5], [65, -5], [75, -5]] }, entry: ['Buy when IV is relatively low for this underlying.'] },
  { id: 'dv_short_call', pdf: 'derivative', name: 'Short call', view: 'Flat / bearish', legs: [C(1, -1)], entry: ['Sell when IV is relatively high; avoid shorting ATM options (highest gamma).'] },
  { id: 'dv_long_put', pdf: 'derivative', name: 'Long put', view: 'Bearish', legs: [P(0)], example: { spot: 950, lot: 600, legs: '+P930@10', cases: [[920, 0], [950, -6000], [900, 12000]] }, exit: ['Exercising at the strike does not cover the premium — profit starts below K − premium.'] },
  { id: 'dv_short_put', pdf: 'derivative', name: 'Short put', view: 'Flat / bullish', legs: [P(-1, -1)] },
];

const BASICS: PdfStrategy[] = [
  { id: 'fb_long_future', pdf: 'basics', name: 'Long future', view: 'Bullish (daily MTM)', legs: [STK(100)], example: { spot: 1000, lot: 500, legs: '+S1000', cases: [[1200, 100000], [1000, 0], [600, -200000]] }, entry: ['Prefer the near month for liquidity.'], exit: ['Before expiry: settle, take delivery, or roll over.'] },
  { id: 'fb_short_future', pdf: 'basics', name: 'Short future', view: 'Bearish', legs: [STK(-100)] },
  { id: 'fb_buy_option', pdf: 'basics', name: 'Option buying (ATM call)', view: 'Rise expected; margin = premium', legs: [C(0)], exit: ['On expiry day the premium collapses to intrinsic — exit before.'] },
  { id: 'fb_sell_option', pdf: 'basics', name: 'Option selling (OTM call with hawa)', view: 'Sideways, low VIX, narrow bands', legs: [C(1, -1)], entry: ['Sell strikes rich in time value (hawa); avoid selling when VIX is high.'] },
  { id: 'fb_future_put', pdf: 'basics', name: 'Long future + protective put', view: 'Bullish with limited risk (lower margin)', legs: [STK(100), P(-1)] },
  { id: 'fb_hedge_call', pdf: 'basics', name: 'Long future + short ATM call', view: 'Bullish to range-bound', legs: [STK(100), C(0, -1)] },
  { id: 'fb_rollover', pdf: 'basics', name: 'Roll-over (near → next month)', view: 'Keep the futures position past expiry', legs: [STK(100)], entry: ['Sell the current-month contract and buy the next / far month on or before expiry.'] },
];

const SECRETS: PdfStrategy[] = [
  { id: 'ts_surrogate', pdf: 'secrets', name: 'Long-term debit call spread ("surrogate")', view: 'Leveraged long-dated view', legs: [C({ pct: 1 }), C({ pct: 1.2 }, -1)], dte: [365, 365], market: { S: 2000, iv: 0.18, step: 50, skew: 0.2 }, example: { spot: 2000, lot: 1, legs: '+C2000@105 -C2400@50', cases: [[2400, 345], [2000, -55]], note: 'Gold: cost 55 for a 400 payoff (the slide quotes the 400 / 55 payoff ratio, ~7×; net profit is 345, ~6.3×).' } },
  { id: 'ts_naked_put', pdf: 'secrets', name: 'Naked put writing', view: 'Get paid to buy lower', legs: [P(-2, -1)], dte: [40, 40], entry: ['Not into a major downtrend (no catching falling knives).', 'Check time and distance: the two factors for writers.'], exit: ['Use a stop; cover when most of the value is gone; exit when the scenario or trend changes.'] },
  { id: 'ts_credit_spread', pdf: 'secrets', name: 'Credit spread (writer with defined risk)', view: 'High probability writing', legs: [P(-2, -1), P(-4)], dte: [40, 40], entry: ['Design the spread for the risk / reward picture; avoid repair and delta-neutral constructions.'] },
];

export const PDF_STRATEGIES: PdfStrategy[] = [...STRATEGIES, ...EW_STRATS, ...JOHNSON, ...ADJUST, ...CHEAT, ...VELEZ, ...GARCH, ...RADIAL, ...DERIV, ...BASICS, ...SECRETS];

export const strategiesOf = (pdf: PdfId) => PDF_STRATEGIES.filter((x) => x.pdf === pdf);
export const pdfStrategy = (id: string) => PDF_STRATEGIES.find((x) => x.id === id);

// ── Model market and pricing ────────────────────────────────────────────────

export interface ModelMarket {
  S: number;
  /** ATM IV (decimal). */
  iv: number;
  /** Put skew: IV(K) = IV − skew · ln(K / S). */
  skew: number;
  r: number;
  q: number;
  now: number;
  nearDte: number;
  farDte: number;
  /** Listed strike increment. */
  step: number;
  /** Multiplier on every leg's quantity. */
  qty: number;
}

export function autoStep(S: number): number {
  if (S < 5) return 0.25 * 10 ** Math.floor(Math.log10(S));
  if (S < 25) return 0.5;
  if (S < 100) return 1;
  if (S < 250) return 2.5;
  if (S < 1000) return 5;
  if (S < 3000) return 10;
  return 50;
}

export const ivAtStrike = (m: Pick<ModelMarket, 'S' | 'iv' | 'skew'>, K: number) => Math.max(0.02, m.iv - m.skew * Math.log(K / m.S));
const roundTo = (x: number, step: number) => Number((Math.round(x / step) * step).toFixed(8));

/** Strike for a |delta| target (bisection on K with the skewed IV), rounded to the step. */
export function strikeForDelta(m: ModelMarket, right: Right, target: number, T: number): number {
  const d = (K: number) => Math.abs(bsm({ right, S: m.S, K, T, sigma: ivAtStrike(m, K), r: m.r, q: m.q }).delta);
  let lo = m.S * 0.2;
  let hi = m.S * 3;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    const v = d(mid);
    // call |Δ| falls with K, put |Δ| rises with K
    if (right === 'call' ? v > target : v < target) lo = mid;
    else hi = mid;
  }
  return roundTo((lo + hi) / 2, m.step);
}

export function strikeOf(m: ModelMarket, right: Right, rule: StrikeRule | undefined, T: number): number {
  const atm = roundTo(m.S, m.step);
  if (rule === undefined) return atm;
  if (typeof rule === 'number') return Number((atm + rule * m.step).toFixed(8));
  if ('delta' in rule) return strikeForDelta(m, right, rule.delta, T);
  return roundTo(m.S * rule.pct, m.step);
}

/** Price a strategy's legs on the model market (Black-Scholes, skewed IV per strike). */
export function buildModelLegs(st: Pick<PdfStrategy, 'legs'>, m: ModelMarket): OptLeg[] {
  const out: OptLeg[] = [];
  const hedges: Array<{ leg: OptLeg; sign: number }> = [];
  for (const l of st.legs) {
    if (l.kind === 'stock') {
      const leg: OptLeg = { kind: 'stock', qty: l.qty * m.qty, price: Number((m.S + (l.px ?? 0) * m.step).toFixed(8)) };
      if (l.hedge) hedges.push({ leg, sign: Math.sign(l.qty) || 1 });
      out.push(leg);
      continue;
    }
    const dte = l.exp === 'far' ? m.farDte : m.nearDte;
    const T = Math.max(1 / 365, dte / 365);
    const K = strikeOf(m, l.kind, l.k, T);
    const iv = ivAtStrike(m, K);
    const price = bsm({ right: l.kind, S: m.S, K, T, sigma: iv, r: m.r, q: m.q }).price;
    out.push({ kind: l.kind, qty: l.qty * m.qty, strike: K, expiry: m.now + dte * 86_400_000, expDate: new Date(m.now + dte * 86_400_000).toISOString().slice(0, 10), price, iv });
  }
  if (hedges.length) {
    // Option delta in shares, hedged by the stock leg(s).
    let delta = 0;
    for (const l of out) if (l.kind !== 'stock') delta += l.qty * 100 * bsm({ right: l.kind, S: m.S, K: l.strike!, T: Math.max(1 / 365, (l.expiry! - m.now) / YEAR_MS), sigma: l.iv!, r: m.r, q: m.q }).delta;
    for (const h of hedges) h.leg.qty = Math.round(-delta);
  }
  return out;
}

// ── Book examples ────────────────────────────────────────────────────────────

export interface ExLeg {
  kind: Right | 'stock';
  qty: number;
  K?: number;
  price: number;
}

/** Parse "+C5200@200 -2P5100@50 +S5200@5200" (S: stock / future; price defaults to the strike-less number). */
export function parseExLegs(text: string, spot: number): ExLeg[] {
  return text
    .trim()
    .split(/\s+/)
    .map((tok) => {
      const m = /^([+-])(\d*)([CPS])([\d.]+)?(?:@([\d.]+))?$/.exec(tok);
      if (!m) throw new Error(`bad leg ${tok}`);
      const qty = (m[1] === '-' ? -1 : 1) * (m[2] ? Number(m[2]) : 1);
      if (m[3] === 'S') return { kind: 'stock' as const, qty, price: Number(m[5] ?? m[4] ?? spot) };
      return { kind: m[3] === 'C' ? ('call' as const) : ('put' as const), qty, K: Number(m[4]), price: Number(m[5] ?? 0) };
    });
}

/** Expiry P&L of a book example for the whole lot. */
export function examplePnl(legs: readonly ExLeg[], S: number, lot: number): number {
  let s = 0;
  for (const l of legs) {
    const v = l.kind === 'stock' ? S : l.kind === 'call' ? Math.max(0, S - l.K!) : Math.max(0, l.K! - S);
    s += l.qty * (v - l.price);
  }
  return s * lot;
}

export function exampleRows(ex: BookExample): Array<{ S: number; stated: number; computed: number; ok: boolean }> {
  const legs = parseExLegs(ex.legs, ex.spot);
  return ex.cases.map(([S, stated]) => {
    const computed = examplePnl(legs, S, ex.lot);
    return { S, stated, computed, ok: Math.abs(computed - stated) <= Math.max(0.006, Math.abs(stated) * 1e-6) };
  });
}

/** Net premium of a book example (+ debit / − credit) for the lot. */
export const exampleNet = (legs: readonly ExLeg[], lot: number) => legs.reduce((a, l) => a + (l.kind === 'stock' ? 0 : l.qty * l.price), 0) * lot;
