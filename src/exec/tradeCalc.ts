/**
 * Professional trade calculator (pure math, no DOM). One input describes the account, the instrument, the trade
 * (entry, stop, several targets with scale-out %) and every cost; the result has the position size and everything
 * that follows from it:
 *  - size: lots / contracts / units (rounded down to the lot step, min / max / margin caps), notional, margin,
 *    effective leverage, pip / tick / point value;
 *  - risk: stop distance in price, ticks, pips and %, cash risk incl. costs, % of balance, breakeven price after costs,
 *    liquidation price (isolated margin) and whether the stop sits beyond it;
 *  - reward: each target's price, distance, R multiple and net profit for its share, totals and the blended R:R;
 *  - expectancy (with a win rate): EV in R and cash, breakeven win rate, Kelly fraction, risk of ruin (50 % drawdown,
 *    diffusion approximation), expected longest losing streak, trades until the daily loss limit, compounding.
 * Prices are in the instrument's quote currency; `quoteToAccount` converts quote-currency amounts to the account
 * currency (1 for USD-quoted markets on a USD account).
 */

export type Side = 'long' | 'short';
export type InstrumentKind = 'forex' | 'crypto-spot' | 'crypto-perp' | 'futures' | 'stock' | 'cfd' | 'synthetic' | 'custom';
export type StopMode = 'price' | 'ticks' | 'pips' | 'pct' | 'atr';
export type TargetMode = 'price' | 'r' | 'ticks' | 'pips' | 'pct';

export interface CalcInput {
  balance: number;
  riskMode: 'pct' | 'cash';
  riskPct: number;
  riskCash: number;
  side: Side;
  entry: number;
  stop: { mode: StopMode; value: number };
  /** ATR in price units (for the 'atr' stop mode). */
  atr?: number;
  targets: Array<{ mode: TargetMode; value: number; closePct: number }>;
  /** Minimum price increment. */
  tickSize: number;
  /** Forex pip (0.0001, 0.01 for JPY quotes); other markets: equal to the tick or a point. */
  pipSize: number;
  /** Units of the underlying per 1 lot / contract (forex 100,000; futures multiplier; crypto 1). */
  contractSize: number;
  /** 1 unit of the quote currency in the account currency. */
  quoteToAccount: number;
  lotStep: number;
  minQty: number;
  /** 0 = no maximum. */
  maxQty: number;
  /** 1 = no leverage (cash). */
  leverage: number;
  /** Maintenance margin as % of notional (liquidation price). */
  maintMarginPct: number;
  /** Account currency per lot, round trip. */
  commissionPerLot: number;
  /** % of notional per side. */
  commissionPct: number;
  /** Price units, paid once (half on entry, half on exit). */
  spread: number;
  /** Ticks per side. */
  slippageTicks: number;
  /** Swap / funding cost, % of notional per day. */
  financingPctPerDay: number;
  holdDays: number;
  /** 0–1, for the expectancy block. */
  winRate: number;
  /** % of balance; 0 = none. */
  maxDailyLossPct: number;
  /** Trades for the compounding projection. */
  projectionTrades: number;
}

export interface TargetResult {
  price: number;
  distance: number;
  distancePct: number;
  r: number;
  closePct: number;
  qty: number;
  /** Net of this share's costs, account currency. */
  profit: number;
  cumulative: number;
}

export interface CalcResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  stopPrice: number;
  stopDistance: number;
  stopTicks: number;
  stopPips: number;
  stopPct: number;
  riskBudget: number;
  /** Lots / contracts after rounding and caps. */
  qty: number;
  qtyRaw: number;
  /** Why qty was capped, if it was. */
  cappedBy?: 'max' | 'margin' | 'min';
  units: number;
  notional: number;
  margin: number;
  effectiveLeverage: number;
  maxQtyByMargin: number;
  /** Account currency per 1.0 price move per lot. */
  pointValuePerLot: number;
  pipValuePerLot: number;
  tickValuePerLot: number;
  costs: { commission: number; spread: number; slippage: number; financing: number; total: number };
  /** Cash lost at the stop, costs included. */
  risk: number;
  riskPctOfBalance: number;
  breakeven: number;
  liquidation?: number;
  stopBeyondLiquidation: boolean;
  targets: TargetResult[];
  totalProfit: number;
  /** Total net profit ÷ risk (all targets hit as planned). */
  rr: number;
  expectancy: {
    evR: number;
    evCash: number;
    breakevenWinRate: number;
    kelly: number;
    riskOfRuin50: number;
    longestLosingStreak100: number;
    tradesToDailyLimit: number;
    projected: number;
  };
}

const roundDown = (x: number, step: number) => (step > 0 ? Math.floor(x / step + 1e-9) * step : x);
const fix = (x: number) => Number(x.toPrecision(12));

/** Stop price from the chosen mode. */
export function stopPriceOf(inp: Pick<CalcInput, 'side' | 'entry' | 'stop' | 'tickSize' | 'pipSize' | 'atr'>): number {
  const g = inp.side === 'long' ? 1 : -1;
  const v = inp.stop.value;
  switch (inp.stop.mode) {
    case 'price':
      return v;
    case 'ticks':
      return inp.entry - g * v * inp.tickSize;
    case 'pips':
      return inp.entry - g * v * inp.pipSize;
    case 'pct':
      return inp.entry * (1 - (g * v) / 100);
    case 'atr':
      return inp.entry - g * v * (inp.atr ?? NaN);
  }
}

/** Target price from the chosen mode (R = multiples of the stop distance). */
export function targetPriceOf(inp: Pick<CalcInput, 'side' | 'entry' | 'tickSize' | 'pipSize'>, stopDistance: number, t: { mode: TargetMode; value: number }): number {
  const g = inp.side === 'long' ? 1 : -1;
  switch (t.mode) {
    case 'price':
      return t.value;
    case 'r':
      return inp.entry + g * t.value * stopDistance;
    case 'ticks':
      return inp.entry + g * t.value * inp.tickSize;
    case 'pips':
      return inp.entry + g * t.value * inp.pipSize;
    case 'pct':
      return inp.entry * (1 + (g * t.value) / 100);
  }
}

/** Expected longest run of losses in n trades at loss probability q (Schilling's approximation). */
export function expectedLongestStreak(n: number, q: number): number {
  if (q >= 1) return n;
  if (!(q > 0) || n <= 0) return 0;
  return Math.max(0, Math.log(n * (1 - q)) / Math.log(1 / q));
}

/**
 * Probability of a drawdown of `drawdownR` (in R units) before getting away, for trades with win probability p,
 * average win W (R) and a 1R loss: diffusion approximation exp(−2·μ·D / σ²). 1 when the edge is not positive.
 */
export function riskOfRuin(p: number, W: number, drawdownR: number): number {
  const mu = p * W - (1 - p);
  if (!(mu > 0)) return 1;
  const v = p * (W - mu) ** 2 + (1 - p) * (-1 - mu) ** 2;
  return Math.min(1, Math.exp((-2 * mu * drawdownR) / v));
}

export function calcTrade(inp: CalcInput): CalcResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const g = inp.side === 'long' ? 1 : -1;
  const entry = inp.entry;
  const stopPrice = stopPriceOf(inp);
  const stopDistance = Math.abs(entry - stopPrice);
  if (!(entry > 0)) errors.push('Enter an entry price.');
  if (!Number.isFinite(stopPrice)) errors.push(inp.stop.mode === 'atr' ? 'No ATR yet — load a chart or use another stop mode.' : 'Enter a stop.');
  else if (!(g * (entry - stopPrice) > 0)) errors.push(`The stop must be ${inp.side === 'long' ? 'below' : 'above'} the entry for a ${inp.side}.`);
  if (!(inp.contractSize > 0)) errors.push('Contract size must be above 0.');
  if (!(inp.quoteToAccount > 0)) errors.push('Quote → account rate must be above 0.');

  const pointValuePerLot = inp.contractSize * inp.quoteToAccount;
  const notionalPerLot = entry * pointValuePerLot;
  const lev = inp.leverage > 0 ? inp.leverage : 1;
  // Costs per lot, account currency.
  const cCommission = inp.commissionPerLot + ((2 * inp.commissionPct) / 100) * notionalPerLot;
  const cSpread = inp.spread * pointValuePerLot;
  const cSlippage = 2 * inp.slippageTicks * inp.tickSize * pointValuePerLot;
  const cFinancing = (inp.financingPctPerDay / 100) * notionalPerLot * Math.max(0, inp.holdDays);
  const costPerLot = cCommission + cSpread + cSlippage + cFinancing;
  const lossPerLot = stopDistance * pointValuePerLot + costPerLot;

  const riskBudget = inp.riskMode === 'pct' ? (inp.balance * inp.riskPct) / 100 : inp.riskCash;
  if (!(riskBudget > 0)) errors.push('Set the risk (% of balance or a cash amount).');
  const maxQtyByMargin = notionalPerLot > 0 ? (inp.balance * lev) / notionalPerLot : 0;

  let qtyRaw = lossPerLot > 0 && riskBudget > 0 ? riskBudget / lossPerLot : 0;
  if (!Number.isFinite(qtyRaw)) qtyRaw = 0;
  let qty = roundDown(qtyRaw, inp.lotStep);
  let cappedBy: CalcResult['cappedBy'];
  if (inp.maxQty > 0 && qty > inp.maxQty) {
    qty = inp.maxQty;
    cappedBy = 'max';
  }
  if (maxQtyByMargin > 0 && qty > maxQtyByMargin) {
    qty = roundDown(maxQtyByMargin, inp.lotStep);
    cappedBy = 'margin';
    warnings.push(`Size capped by margin: ${fix(qty)} lots uses the whole balance at ${lev}× leverage.`);
  }
  if (qty < inp.minQty || qty <= 0) {
    if (errors.length === 0) errors.push(`The risk allows ${fix(qtyRaw)} lots — below the minimum ${inp.minQty || inp.lotStep}. Raise the risk or tighten the stop.`);
    qty = 0;
    cappedBy = 'min';
  }
  qty = fix(qty);

  const notional = qty * notionalPerLot;
  const margin = notional / lev;
  const scale = (x: number) => x * qty;
  const costs = { commission: scale(cCommission), spread: scale(cSpread), slippage: scale(cSlippage), financing: scale(cFinancing), total: scale(costPerLot) };
  const risk = scale(lossPerLot);
  const riskPctOfBalance = inp.balance > 0 ? (risk / inp.balance) * 100 : 0;
  const breakeven = pointValuePerLot > 0 ? entry + (g * costPerLot) / pointValuePerLot : entry;

  // Liquidation (isolated margin, linear contract): the adverse move eats the margin down to maintenance.
  let liquidation: number | undefined;
  if (lev > 1) liquidation = entry * (1 - g * (1 / lev - inp.maintMarginPct / 100));
  const stopBeyondLiquidation = liquidation !== undefined && Number.isFinite(stopPrice) && g * (stopPrice - liquidation) <= 0;
  if (stopBeyondLiquidation) errors.push(`The stop is beyond the liquidation price (${fix(liquidation!)}) — lower the leverage or tighten the stop.`);

  // Targets: shares normalised so they sum to 100 % (the last one takes any remainder).
  const tgs = inp.targets.filter((t) => Number.isFinite(t.value) && t.value !== 0);
  let left = 100;
  const targets: TargetResult[] = [];
  let cumulative = 0;
  tgs.forEach((t, k) => {
    const share = k === tgs.length - 1 ? left : Math.max(0, Math.min(left, t.closePct));
    left -= share;
    const price = targetPriceOf(inp, stopDistance, t);
    const distance = g * (price - entry);
    if (!(distance > 0)) warnings.push(`TP${k + 1} is not on the profit side of the entry.`);
    const q = (qty * share) / 100;
    const profit = q * (distance * pointValuePerLot - costPerLot);
    cumulative += profit;
    targets.push({ price, distance, distancePct: entry > 0 ? (distance / entry) * 100 : 0, r: stopDistance > 0 ? distance / stopDistance : 0, closePct: share, qty: fix(q), profit, cumulative });
  });
  const totalProfit = cumulative;
  const rr = risk > 0 ? totalProfit / risk : 0;
  if (targets.length && qty > 0 && rr < 1) warnings.push(`Reward:risk ${rr.toFixed(2)} is under 1 after costs.`);
  if (riskPctOfBalance > 2) warnings.push(`Risking ${riskPctOfBalance.toFixed(2)} % of the balance on one trade (professionals usually stay at 0.5–2 %).`);
  if (costs.total > 0 && risk > 0 && costs.total / risk > 0.2) warnings.push(`Costs are ${((costs.total / risk) * 100).toFixed(0)} % of the risk — a wider stop or a cheaper venue would help.`);
  if (inp.balance > 0 && notional / inp.balance > 10) warnings.push(`Effective leverage ${(notional / inp.balance).toFixed(1)}× is high.`);

  // Expectancy block.
  const p = Math.min(1, Math.max(0, inp.winRate));
  const W = rr;
  const evR = p * W - (1 - p);
  const evCash = evR * risk;
  const breakevenWinRate = W > 0 ? 1 / (1 + W) : 1;
  const kelly = W > 0 ? p - (1 - p) / W : 0;
  const rPct = riskPctOfBalance > 0 ? riskPctOfBalance : 0;
  const riskOfRuin50 = rPct > 0 ? riskOfRuin(p, W, 50 / rPct) : 1;
  const longestLosingStreak100 = expectedLongestStreak(100, 1 - p);
  const tradesToDailyLimit = inp.maxDailyLossPct > 0 && rPct > 0 ? Math.floor(inp.maxDailyLossPct / rPct + 1e-9) : 0;
  const projected = inp.balance * Math.pow(1 + (evR * rPct) / 100, Math.max(0, inp.projectionTrades));

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    stopPrice,
    stopDistance,
    stopTicks: inp.tickSize > 0 ? stopDistance / inp.tickSize : 0,
    stopPips: inp.pipSize > 0 ? stopDistance / inp.pipSize : 0,
    stopPct: entry > 0 ? (stopDistance / entry) * 100 : 0,
    riskBudget,
    qty,
    qtyRaw,
    cappedBy,
    units: qty * inp.contractSize,
    notional,
    margin,
    effectiveLeverage: inp.balance > 0 ? notional / inp.balance : 0,
    maxQtyByMargin,
    pointValuePerLot,
    pipValuePerLot: inp.pipSize * pointValuePerLot,
    tickValuePerLot: inp.tickSize * pointValuePerLot,
    costs,
    risk,
    riskPctOfBalance,
    breakeven,
    liquidation,
    stopBeyondLiquidation,
    targets,
    totalProfit,
    rr,
    expectancy: { evR, evCash, breakevenWinRate, kelly, riskOfRuin50, longestLosingStreak100, tradesToDailyLimit, projected },
  };
}

// ── Instruments ──────────────────────────────────────────────────────────────

export interface InstrumentPreset {
  kind: InstrumentKind;
  tickSize: number;
  pipSize: number;
  contractSize: number;
  lotStep: number;
  minQty: number;
  leverage: number;
  maintMarginPct: number;
  commissionPerLot: number;
  commissionPct: number;
  financingPctPerDay: number;
}

const USD_LIKE = new Set(['USD', 'USDT', 'USDC', 'USDE', 'FDUSD', 'BUSD', 'DAI']);

/** Base / quote of a symbol in the app's formats (EUR/USD, EUR_USD, frxEURUSD, BTCUSDT, BTC/USDT:USDT, XAUUSD). */
export function splitSymbol(symbol: string): { base?: string; quote?: string } {
  const s = symbol
    .toUpperCase()
    .replace(/^FRX/, '')
    .replace(/^OANDA:/, '')
    .replace(/:.*$/, '');
  // A quote is letters only (R_100, 1HZ75V are synthetic index names, not pairs).
  const m = /^([A-Z0-9]+)[/_-]([A-Z]{3,5})$/.exec(s);
  if (m) return { base: m[1], quote: m[2] };
  const q = /^([A-Z0-9]+?)(USDT|USDC|FDUSD|USD|EUR|GBP|JPY|CHF|CAD|AUD|NZD|KRW)$/.exec(s);
  return q ? { base: q[1], quote: q[2] } : {};
}

/**
 * Quote currency → account currency rate from the symbol itself when possible (EUR/USD on a USD account = 1;
 * USD/JPY = 1 ÷ price); undefined when another market's rate is needed (EUR/GBP on a USD account).
 */
export function autoQuoteToAccount(symbol: string, price: number, account: string): number | undefined {
  const { base, quote } = splitSymbol(symbol);
  const acct = account.toUpperCase();
  const same = (a?: string) => !!a && (a === acct || (USD_LIKE.has(a) && USD_LIKE.has(acct)));
  if (!quote) return 1; // index / synthetic / stock points quoted in the account currency
  if (same(quote)) return 1;
  if (same(base) && price > 0) return 1 / price;
  return undefined;
}

/** Ounces per standard lot of a spot metal (XAU 100, XAG 5,000, XPT / XPD 100), undefined for anything else. */
export function metalOuncesPerLot(symbol: string): number | undefined {
  const { base } = splitSymbol(symbol);
  return base === 'XAU' || base === 'GOLD' ? 100 : base === 'XAG' || base === 'SILVER' ? 5000 : base === 'XPT' || base === 'XPD' ? 100 : undefined;
}

/**
 * Why the quote → account rate cannot be trusted, if it cannot: the symbol does not give it (EUR/GBP on a USD account)
 * and the manual rate is unset or still 1 between two different currencies. The calculator must not silently size
 * with 1 then.
 */
export function conversionProblem(symbol: string, price: number, account: string, manualRate: number): string | undefined {
  if (autoQuoteToAccount(symbol, price, account) !== undefined) return undefined;
  const { quote } = splitSymbol(symbol);
  const pair = `${quote ?? 'quote'} → ${account.toUpperCase()}`;
  if (!(manualRate > 0) || manualRate === 1) return `The ${pair} rate is unknown for ${symbol} — enter it in "1 quote unit = ? ${account.toUpperCase()}" (sizes are wrong until you do).`;
  return undefined;
}

/** Sensible defaults for an instrument class (every value stays editable in the calculator). */
export function presetFor(kind: InstrumentKind, symbol: string, rowSize: number, futures?: { tick?: number; pointValue?: number }): InstrumentPreset {
  const { quote } = splitSymbol(symbol);
  const tick = rowSize > 0 ? rowSize : 0.01;
  switch (kind) {
    case 'forex': {
      const pip = quote === 'JPY' ? 0.01 : 0.0001;
      return { kind, tickSize: pip / 10, pipSize: pip, contractSize: 100_000, lotStep: 0.01, minQty: 0.01, leverage: 30, maintMarginPct: 1.67, commissionPerLot: 7, commissionPct: 0, financingPctPerDay: 0.01 };
    }
    case 'crypto-perp':
      return { kind, tickSize: tick, pipSize: tick, contractSize: 1, lotStep: 0.001, minQty: 0.001, leverage: 10, maintMarginPct: 0.5, commissionPerLot: 0, commissionPct: 0.05, financingPctPerDay: 0.03 };
    case 'crypto-spot':
      return { kind, tickSize: tick, pipSize: tick, contractSize: 1, lotStep: 0.0001, minQty: 0.0001, leverage: 1, maintMarginPct: 0, commissionPerLot: 0, commissionPct: 0.1, financingPctPerDay: 0 };
    case 'futures':
      return { kind, tickSize: futures?.tick ?? tick, pipSize: futures?.tick ?? tick, contractSize: futures?.pointValue ?? 1, lotStep: 1, minQty: 1, leverage: 20, maintMarginPct: 4, commissionPerLot: 4.5, commissionPct: 0, financingPctPerDay: 0 };
    case 'stock':
      return { kind, tickSize: 0.01, pipSize: 0.01, contractSize: 1, lotStep: 1, minQty: 1, leverage: 1, maintMarginPct: 0, commissionPerLot: 0, commissionPct: 0.05, financingPctPerDay: 0 };
    case 'cfd':
      // Metals are sized in standard lots like MT5: 1 lot XAU = 100 oz, XAG = 5,000 oz (index CFDs: 1 per point).
      return { kind, tickSize: tick, pipSize: tick, contractSize: metalOuncesPerLot(symbol) ?? 1, lotStep: 0.01, minQty: 0.01, leverage: 20, maintMarginPct: 2.5, commissionPerLot: 0, commissionPct: 0, financingPctPerDay: 0.02 };
    case 'synthetic':
      return { kind, tickSize: tick, pipSize: tick, contractSize: 1, lotStep: 0.001, minQty: 0.001, leverage: 1, maintMarginPct: 0, commissionPerLot: 0, commissionPct: 0, financingPctPerDay: 0 };
    case 'custom':
      return { kind, tickSize: tick, pipSize: tick, contractSize: 1, lotStep: 0.01, minQty: 0, leverage: 1, maintMarginPct: 0, commissionPerLot: 0, commissionPct: 0, financingPctPerDay: 0 };
  }
}
