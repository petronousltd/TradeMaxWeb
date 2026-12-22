/**
 * Broker Hedge (Trade tab → ⚖️ Broker Hedge, a copy of Vest Pass for retail broker accounts): plan a two-account hedge
 * on Deriv, Weltrade and Exness with each broker's real prices and trading conditions, and show exactly what it costs
 * and where it breaks. Planning only — nothing here can place an order.
 *
 * The maths, stated plainly (every number in the window comes from these identities):
 *  - Pair P&L. Long L lots on account A (filled at A's ask), short L lots on account B (filled at B's bid). Closed at
 *    the same moment, A sells at its bid and B buys at its ask. With v = money per 1.0 price move per lot:
 *        P&L(A) + P&L(B) = −L·(spreadA·vA + spreadB·vB) − commissions + swaps + L·v·(Δ basis)
 *    On one broker the basis term is 0, so the pair can only lose the costs — whatever the price does. A hedge on your
 *    own money therefore never makes a profit by itself; its only effect is to move money from one account to the other.
 *  - Stop-out. Each account's equity falls 1:1 with its leg's adverse move. In percent mode the broker closes the leg
 *    when equity ≤ stop-out % × margin; that adverse move is d = (equity₀ − so·margin) ÷ (L·v). After the first
 *    stop-out the other account is a naked position.
 *  - Safe size. Both legs survive an adverse move m when L ≤ balance ÷ (cost per lot + v·m + so·margin per lot).
 *  - Recovery (martingale / grid). With a bracket of ±s around the fill, a driftless price closes the long at the bid,
 *    so the take-profit needs +s+spread and the stop −s+spread: P(win) = (s − spread) ÷ 2s. Doubling after each loss
 *    keeps the expected value of a cycle exactly 0 before costs (and below 0 after them) and adds a ruin probability
 *    (1 − p)^k per cycle, k = levels the balance can pay. No sizing rule turns a fair game into a sure profit.
 */

export type BrokerId = 'deriv' | 'weltrade' | 'exness';
export const BROKERS: Array<{ id: BrokerId; name: string }> = [
  { id: 'deriv', name: 'Deriv' },
  { id: 'weltrade', name: 'Weltrade' },
  { id: 'exness', name: 'Exness' },
];
export const MIN_BALANCE = 100;

/** One broker's conditions for the planned symbol. Money is in the account currency. */
export interface BrokerSpec {
  broker: BrokerId;
  symbol: string;
  bid: number;
  ask: number;
  ts: number;
  /** Where bid / ask and the specs came from. */
  source: 'mt5' | 'public' | 'manual';
  /** Money per 1.0 price move per lot (MT5: tickValue ÷ tickSize; else contract size). */
  vpp: number;
  contractSize: number;
  volMin: number;
  volStep: number;
  /** Commission per lot per side. */
  comm: number;
  /** One lot, one night (negative = you pay). */
  swapLong: number;
  swapShort: number;
  /** Margin of one lot (0 = price × contract ÷ leverage). */
  marginPerLot: number;
  leverage: number;
  /** Stop-out level, % of margin. */
  soPct: number;
  currency: string;
  notes: string[];
}

export const spreadOf = (s: Pick<BrokerSpec, 'bid' | 'ask'>) => Math.max(0, s.ask - s.bid);
export const midOf = (s: Pick<BrokerSpec, 'bid' | 'ask'>) => (s.bid + s.ask) / 2;
export const marginOf = (s: BrokerSpec) => (s.marginPerLot > 0 ? s.marginPerLot : s.leverage > 0 ? (midOf(s) * s.contractSize) / s.leverage : 0);
/** Round-trip cost of one lot on this broker: the spread once plus commission on both sides. */
export const roundTripPerLot = (s: BrokerSpec) => spreadOf(s) * s.vpp + 2 * s.comm;
export const floorStep = (x: number, step: number) => (step > 0 ? Number((Math.floor(x / step + 1e-9) * step).toPrecision(12)) : x);

export interface HedgeAcct {
  id: string;
  name: string;
  broker: BrokerId;
  /** Closed balance, ≥ MIN_BALANCE. */
  balance: number;
}

export interface HedgeInput {
  long: { acct: HedgeAcct; spec: BrokerSpec };
  short: { acct: HedgeAcct; spec: BrokerSpec };
  /** 0 = the safe size for `surviveMovePct`. */
  lots: number;
  nights: number;
  /** Adverse move both legs must survive, % of price (safe-size rule). */
  surviveMovePct: number;
}

export interface LegResult {
  acct: HedgeAcct;
  spec: BrokerSpec;
  side: 'long' | 'short';
  entry: number;
  margin: number;
  /** Equity right after the fill (the spread and the opening commission are already lost). */
  equity0: number;
  /** Adverse price move that triggers the broker's stop-out, and the price where it happens. */
  stopMove: number;
  stopPrice: number;
  /** Margin level right after the fill, %. */
  marginLevel: number;
  cost: number;
}

export interface HedgePlan {
  ok: boolean;
  lots: number;
  safeLots: number;
  legs: [LegResult, LegResult];
  spreadCost: number;
  commission: number;
  swap: number;
  /** What the pair makes if both close together at today's spreads (always ≤ 0 on one broker). */
  net: number;
  /** Cross-broker pairs: price gap between the two brokers now (long mid − short mid) and money per 1.0 change. */
  basis?: { gap: number; perUnit: number };
  /** Cost as % of the two balances. */
  netPctOfBalances: number;
  /** The first leg the broker would close, and the move that does it (% of price). */
  firstStop: { side: 'long' | 'short'; movePct: number };
  warnings: string[];
}

function leg(acct: HedgeAcct, spec: BrokerSpec, side: 'long' | 'short', lots: number): LegResult {
  const entry = side === 'long' ? spec.ask : spec.bid;
  const margin = lots * marginOf(spec);
  const cost = lots * (spreadOf(spec) * spec.vpp + spec.comm);
  const equity0 = acct.balance - cost;
  const per = lots * spec.vpp;
  const stopMove = per > 0 ? Math.max(0, (equity0 - (spec.soPct / 100) * margin) / per) : Infinity;
  // Marked at the closing side: a long is marked at the bid, a short at the ask.
  const stopPrice = side === 'long' ? spec.bid - stopMove : spec.ask + stopMove;
  return { acct, spec, side, entry, margin, equity0, stopMove, stopPrice, marginLevel: margin > 0 ? (equity0 / margin) * 100 : Infinity, cost };
}

/** Largest lot size (on the volume step) with which an account survives an adverse move of `movePct` %. */
export function safeLots(balance: number, s: BrokerSpec, movePct: number): number {
  const m = (midOf(s) * movePct) / 100;
  const den = spreadOf(s) * s.vpp + s.comm + s.vpp * m + (s.soPct / 100) * marginOf(s);
  if (!(den > 0)) return 0;
  const l = floorStep(balance / den, s.volStep || 0.01);
  return l >= (s.volMin || 0.01) ? l : 0;
}

export function hedgePlan(x: HedgeInput): HedgePlan {
  const { long: L, short: Sh } = x;
  const warnings: string[] = [];
  for (const a of [L.acct, Sh.acct]) if (a.balance < MIN_BALANCE) warnings.push(`${a.name}: balance below $${MIN_BALANCE}`);
  if (L.acct.id === Sh.acct.id) warnings.push('Both legs are on the same account: most brokers net or lock them — use two accounts.');
  const safe = Math.min(safeLots(L.acct.balance, L.spec, x.surviveMovePct), safeLots(Sh.acct.balance, Sh.spec, x.surviveMovePct));
  const step = Math.max(L.spec.volStep || 0.01, Sh.spec.volStep || 0.01);
  const lots = x.lots > 0 ? floorStep(x.lots, step) : floorStep(safe, step);
  const minLot = Math.max(L.spec.volMin || 0.01, Sh.spec.volMin || 0.01);
  if (lots < minLot) warnings.push(`The smallest lot (${minLot}) is too big for these balances to survive a ${x.surviveMovePct} % move.`);
  const lg = leg(L.acct, L.spec, 'long', lots);
  const sg = leg(Sh.acct, Sh.spec, 'short', lots);
  const spreadCost = lots * (spreadOf(L.spec) * L.spec.vpp + spreadOf(Sh.spec) * Sh.spec.vpp);
  const commission = lots * 2 * (L.spec.comm + Sh.spec.comm);
  const swap = lots * x.nights * (L.spec.swapLong + Sh.spec.swapShort);
  const net = -spreadCost - commission + swap;
  const cross = L.spec.broker !== Sh.spec.broker;
  const basis = cross ? { gap: midOf(L.spec) - midOf(Sh.spec), perUnit: (lots * (L.spec.vpp + Sh.spec.vpp)) / 2 } : undefined;
  if (cross) warnings.push('Two brokers: their prices differ and drift apart, so the pair also carries basis risk (gain or loss on the gap).');
  if (Math.abs(L.spec.vpp - Sh.spec.vpp) / Math.max(L.spec.vpp, Sh.spec.vpp) > 0.01) warnings.push('The two legs move by different money per point (contract sizes differ): the hedge is not equal.');
  if (x.lots > 0 && x.lots > safe) warnings.push(`Lot size ${x.lots} is above the safe size ${safe} for a ${x.surviveMovePct} % move.`);
  const first: 'long' | 'short' = lg.stopMove <= sg.stopMove ? 'long' : 'short';
  const fm = first === 'long' ? lg.stopMove : sg.stopMove;
  warnings.push('After one leg is stopped out the other account is a naked position: close it at once or it can lose too.');
  const bal = L.acct.balance + Sh.acct.balance;
  return {
    ok: lots >= minLot,
    lots,
    safeLots: safe,
    legs: [lg, sg],
    spreadCost,
    commission,
    swap,
    net,
    basis,
    netPctOfBalances: bal > 0 ? (net / bal) * 100 : 0,
    firstStop: { side: first, movePct: (fm / midOf(first === 'long' ? L.spec : Sh.spec)) * 100 },
    warnings,
  };
}

/** Both accounts' equity at live quotes (each leg marked at its closing side), and what the pair nets if closed now. */
export function markPair(p: HedgePlan, longQ: { bid: number; ask: number }, shortQ: { bid: number; ask: number }) {
  const [lg, sg] = p.legs;
  const a = lg.equity0 + p.lots * lg.spec.vpp * (longQ.bid - lg.spec.bid);
  const b = sg.equity0 - p.lots * sg.spec.vpp * (shortQ.ask - sg.spec.ask);
  const closeComm = p.lots * (lg.spec.comm + sg.spec.comm);
  return { long: a, short: b, net: a + b - lg.acct.balance - sg.acct.balance - closeComm };
}

// ── Recovery (martingale / grid) calculator ──

export interface RecoveryInput {
  balance: number;
  lot0: number;
  /** Lot multiplier after each loss (2 = martingale). */
  mult: number;
  /** Take-profit = stop distance, in price. */
  step: number;
  spread: number;
  vpp: number;
  /** Commission per lot per side. */
  comm: number;
  /** P(win) per trade; undefined = the driftless value (step − spread) ÷ 2·step. */
  pWin?: number;
  volStep?: number;
}
export interface RecoveryResult {
  pWin: number;
  /** Levels the balance can pay for (losses in a row before the account cannot open the next lot). */
  levels: number;
  lots: number[];
  /** P(ruin) per cycle and the money lost when it happens. */
  ruinPerCycle: number;
  ruinLoss: number;
  /** Profit of a cycle that wins at its first trade. */
  winProfit: number;
  /** Exact expected value of one cycle (money). */
  ev: number;
  /** Expected cycles before ruin, and P(surviving 100 / 1000 cycles). */
  cyclesToRuin: number;
  survive100: number;
  survive1000: number;
}
export function recoveryOdds(x: RecoveryInput): RecoveryResult {
  const step = Math.max(1e-12, x.step);
  const p = x.pWin ?? Math.max(0, Math.min(1, (step - x.spread) / (2 * step)));
  // The spread is inside the odds (p); each trade wins or loses step·v, and pays commission on both sides.
  const winPer = step * x.vpp - 2 * x.comm;
  const lossPer = step * x.vpp + 2 * x.comm;
  const lots: number[] = [];
  let spent = 0;
  let lot = x.lot0;
  while (lots.length < 40) {
    const l = x.volStep ? Math.max(x.volStep, floorStep(lot, x.volStep)) : lot;
    if (spent + l * lossPer > x.balance) break;
    lots.push(l);
    spent += l * lossPer;
    lot *= x.mult;
  }
  const k = lots.length;
  let ev = 0;
  let lost = 0;
  let pReach = 1;
  for (let j = 0; j < k; j++) {
    ev += pReach * p * (lots[j] * winPer - lost);
    lost += lots[j] * lossPer;
    pReach *= 1 - p;
  }
  const q = k ? pReach : 1;
  ev -= q * lost;
  return {
    pWin: p,
    levels: k,
    lots,
    ruinPerCycle: q,
    ruinLoss: lost,
    winProfit: k ? lots[0] * winPer : 0,
    ev,
    cyclesToRuin: q > 0 ? 1 / q : Infinity,
    survive100: (1 - q) ** 100,
    survive1000: (1 - q) ** 1000,
  };
}

// ── Market list, typical specs and storage ──

export interface HedgeMarket {
  id: string;
  name: string;
  deriv: string;
  weltrade: string;
  /** Exness MT5 name on Standard accounts (Raw / Pro / Zero have no "m"); editable in the window. */
  exness: string;
  /** Typical MT5 contract size (check your broker's contract specification). */
  contract: number;
}
export const HEDGE_MARKETS: HedgeMarket[] = [
  { id: 'XAUUSD', name: 'Gold', deriv: 'frxXAUUSD', weltrade: 'XAUUSD_r', exness: 'XAUUSDm', contract: 100 },
  { id: 'XAGUSD', name: 'Silver', deriv: 'frxXAGUSD', weltrade: 'XAGUSD_r', exness: 'XAGUSDm', contract: 5000 },
  { id: 'EURUSD', name: 'EUR/USD', deriv: 'frxEURUSD', weltrade: 'EURUSD_r', exness: 'EURUSDm', contract: 100000 },
  { id: 'GBPUSD', name: 'GBP/USD', deriv: 'frxGBPUSD', weltrade: 'GBPUSD_r', exness: 'GBPUSDm', contract: 100000 },
  { id: 'USDJPY', name: 'USD/JPY', deriv: 'frxUSDJPY', weltrade: 'USDJPY_r', exness: 'USDJPYm', contract: 100000 },
  { id: 'BTCUSD', name: 'Bitcoin', deriv: 'cryBTCUSD', weltrade: 'BTCUSD_r', exness: 'BTCUSDm', contract: 1 },
];
/** Quoted in USD (money per point = contract size); USD/JPY etc. needs converting and is shown as approximate. */
export const usdQuoted = (id: string) => /USD$/.test(id);

export const BROKER_HEDGE_KEY = 'trademax.brokerHedge.v1';
