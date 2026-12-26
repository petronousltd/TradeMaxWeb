/**
 * Small-move size calculator for the chart's long / short tool: how big a position makes a small move pay, side by
 * side in two modes — RISK ("I lose $X if the stop is hit") and GOAL ("I want $X at the target") — for
 *   - forex on MT5 (lots: 100 000 units, pip value via the quote → account rate),
 *   - synthetic indices on Deriv MT5 (lots: contract size per lot, 1 for Volatility / Boom / Crash by default),
 *   - Deriv Multipliers (stake × multiplier × % move; the loss can never exceed the stake).
 * Account currency = USD. Every result shows the loss beside the profit, the margin / stake tied up, the leverage
 * used and the share of the account at risk, with warnings when one trade risks too much.
 */

export type CalcMarket = 'fx' | 'mt5' | 'mult' | 'fut';

/** Futures contract specs: $ per 1.0 point (point value) and the tick size. CME / CBOT / NYMEX / COMEX / Eurex. */
export const FUT_SPECS: Record<string, { pv: number; tick: number; name: string; ccy?: 'EUR' }> = {
  ES: { pv: 50, tick: 0.25, name: 'E-mini S&P 500' },
  MES: { pv: 5, tick: 0.25, name: 'Micro E-mini S&P 500' },
  NQ: { pv: 20, tick: 0.25, name: 'E-mini Nasdaq-100' },
  MNQ: { pv: 2, tick: 0.25, name: 'Micro E-mini Nasdaq-100' },
  YM: { pv: 5, tick: 1, name: 'E-mini Dow' },
  MYM: { pv: 0.5, tick: 1, name: 'Micro E-mini Dow' },
  RTY: { pv: 50, tick: 0.1, name: 'E-mini Russell 2000' },
  M2K: { pv: 5, tick: 0.1, name: 'Micro E-mini Russell 2000' },
  CL: { pv: 1000, tick: 0.01, name: 'Crude oil' },
  MCL: { pv: 100, tick: 0.01, name: 'Micro crude oil' },
  QM: { pv: 500, tick: 0.025, name: 'E-mini crude oil' },
  NG: { pv: 10000, tick: 0.001, name: 'Natural gas' },
  GC: { pv: 100, tick: 0.1, name: 'Gold' },
  MGC: { pv: 10, tick: 0.1, name: 'Micro gold' },
  SI: { pv: 5000, tick: 0.005, name: 'Silver' },
  SIL: { pv: 1000, tick: 0.005, name: 'Micro silver' },
  HG: { pv: 25000, tick: 0.0005, name: 'Copper' },
  '6E': { pv: 125000, tick: 0.00005, name: 'Euro FX' },
  M6E: { pv: 12500, tick: 0.0001, name: 'Micro Euro FX' },
  '6B': { pv: 62500, tick: 0.0001, name: 'British pound' },
  '6J': { pv: 12500000, tick: 0.0000005, name: 'Japanese yen' },
  '6A': { pv: 100000, tick: 0.00005, name: 'Australian dollar' },
  '6C': { pv: 100000, tick: 0.00005, name: 'Canadian dollar' },
  ZB: { pv: 1000, tick: 1 / 32, name: 'US T-bond' },
  ZN: { pv: 1000, tick: 1 / 64, name: '10-year T-note' },
  ZF: { pv: 1000, tick: 1 / 128, name: '5-year T-note' },
  ZT: { pv: 2000, tick: 1 / 256, name: '2-year T-note' },
  ZC: { pv: 50, tick: 0.25, name: 'Corn (cents)' },
  ZS: { pv: 50, tick: 0.25, name: 'Soybeans (cents)' },
  ZW: { pv: 50, tick: 0.25, name: 'Wheat (cents)' },
  BTC: { pv: 5, tick: 5, name: 'CME Bitcoin' },
  MBT: { pv: 0.1, tick: 5, name: 'Micro Bitcoin' },
  ETH: { pv: 50, tick: 0.5, name: 'CME Ether' },
  MET: { pv: 0.1, tick: 0.5, name: 'Micro Ether' },
  FDAX: { pv: 25, tick: 0.5, name: 'DAX (EUR)', ccy: 'EUR' },
  FDXM: { pv: 5, tick: 1, name: 'Mini-DAX (EUR)', ccy: 'EUR' },
  FESX: { pv: 10, tick: 1, name: 'Euro Stoxx 50 (EUR)', ccy: 'EUR' },
};

/** The futures root of a symbol (ES, ESZ5, ESZ25, ES1!, /ES, @ES, MNQH6 …), or undefined. */
export function calcFutRoot(symbol: string): string | undefined {
  const s = symbol.toUpperCase().replace(/^[/@]/, '').replace(/[.:\s].*$/, '');
  // A bare coin name is the coin (Hyperliquid, spot), not the CME future: that one has a month, "1!" or a leading slash.
  if ((s === 'BTC' || s === 'ETH') && !/^[/@]/.test(symbol)) return undefined;
  const roots = Object.keys(FUT_SPECS).sort((a, b) => b.length - a.length);
  for (const r of roots) {
    if (!s.startsWith(r)) continue;
    const rest = s.slice(r.length);
    if (rest === '' || /^[FGHJKMNQUVXZ]\d{1,2}$/.test(rest) || /^\d!$/.test(rest)) return r;
  }
  return undefined;
}

export interface CalcCfg {
  market: CalcMarket;
  /** Futures: $ per 1.0 point per contract, the commission per contract round trip and the margin per contract. */
  pointValue?: number;
  commission?: number;
  contractMargin?: number;
  tick?: number;
  /** Units per 1.0 lot (forex 100 000; Deriv synthetics usually 1). */
  contract: number;
  /** Quote currency → USD (1 for XXX/USD and synthetics; 1 ÷ price for USD/XXX; 0 = unknown). */
  quoteRate: number;
  /** Account leverage for the margin (MT5), e.g. 500 for 1:500. */
  leverage: number;
  /** Deriv multiplier (×), e.g. 100. */
  multiplier: number;
  /** Spread / cost per trade in price units (paid once, on entry). */
  spread: number;
  minLot: number;
  lotStep: number;
}

export interface CalcSide {
  /** Lots (MT5) or stake in $ (Multipliers). */
  size: number;
  unit: 'lot' | 'stake' | 'contract';
  profit: number;
  /** Negative. */
  loss: number;
  /** Margin (MT5) or stake (Multipliers) tied up. */
  margin: number;
  /** Notional ÷ account. */
  levUsed: number;
  /** Loss at the stop as % of the account. */
  riskPct: number;
  /** Spread cost in $. */
  cost: number;
  warn: string[];
}

export interface CalcResult {
  risk: CalcSide;
  goal: CalcSide;
  /** % move to the stop and to the target. */
  stopPct: number;
  targetPct: number;
  /** Multipliers: the % move against you that wipes the stake (100 ÷ multiplier). */
  wipePct?: number;
  valid: boolean;
}

const roundStep = (x: number, step: number, up: boolean) => {
  if (!(step > 0)) return x;
  const k = x / step;
  const r = up ? Math.ceil(k - 1e-9) : Math.floor(k + 1e-9);
  return Number((r * step).toFixed(8));
};

const CCY = new Set(['USD', 'EUR', 'GBP', 'JPY', 'CHF', 'CAD', 'AUD', 'NZD', 'SEK', 'NOK', 'DKK', 'SGD', 'HKD', 'ZAR', 'MXN', 'TRY', 'PLN', 'CNH', 'HUF', 'CZK', 'ILS', 'THB']);

/** The 6 letters of a real currency pair (EURUSD, frxGBPJPY, EUR/USD, EUR_USD, OANDA:EUR_USD), else undefined. */
export function calcFxPair(symbol: string): string | undefined {
  const s = symbol.toUpperCase().replace(/^[A-Z]+:/, '').replace(/^FRX/, '').replace(/[^A-Z]/g, '');
  return s.length === 6 && CCY.has(s.slice(0, 3)) && CCY.has(s.slice(3)) ? s : undefined;
}

/** Ounces per MT5 lot of a spot metal by any of its names (XAUUSD, frxXAUUSD, XAU_USD, GOLD, xyz:GOLD, SILVER …). */
export function calcMetalOz(symbol: string): number | undefined {
  const s = symbol.toUpperCase().replace(/^[A-Z]+:/, '').replace(/^FRX/, '');
  if (/^(XAU|GOLD|PAXG|XAUT)/.test(s)) return 100;
  if (/^(XAG|SILVER)/.test(s)) return 5000;
  if (/^(XPT|XPD|PLATINUM|PALLADIUM)/.test(s)) return 100;
  return undefined;
}

/** Guess the market from the symbol (Deriv names, frx…, 6-letter pairs, spot metals). */
export function calcMarketOf(symbol: string): 'fx' | 'syn' | 'fut' | 'other' {
  if (calcFutRoot(symbol)) return 'fut';
  if (calcMetalOz(symbol) || calcFxPair(symbol)) return 'fx';
  const s = symbol.toUpperCase().replace(/[^A-Z0-9_]/g, '');
  if (s.startsWith('FRX')) return 'fx';
  if (/^(R_|1HZ|BOOM|CRASH|STPRNG|JD|RDBEAR|RDBULL|WLD|DEX|RB|DSI|STEP|MULTIRANGE|RANGE)/.test(s) || /VOLATILITY|BOOM|CRASH|JUMP|STEP|DRIFT/.test(s)) return 'syn';
  return 'other';
}

/** Quote → USD rate for a forex symbol at `price` (XXX/USD → 1, USD/XXX → 1 ÷ price, a cross → 0 = unknown). */
export function calcQuoteRate(symbol: string, price: number): number {
  if (calcMetalOz(symbol)) {
    // XAU_JPY, XAUEUR…: priced in that currency, whose dollar rate is not known from this price.
    const ccy = /^(?:XAU|XAG|XPT|XPD)([A-Z]{3})/.exec(symbol.toUpperCase().replace(/^[A-Z]+:/, '').replace(/^FRX/, '').replace(/[^A-Z]/g, ''))?.[1];
    return ccy && ccy !== 'USD' && CCY.has(ccy) ? 0 : 1;
  }
  const s = calcFxPair(symbol);
  if (!s) return 1;
  if (s.endsWith('USD')) return 1;
  if (s.startsWith('USD') && price > 0) return 1 / price;
  return 0;
}

export function sizeCalc(side: 'long' | 'short', entry: number, stop: number, target: number, account: number, riskAmt: number, goal: number, cfg: CalcCfg): CalcResult {
  const dir = side === 'long' ? 1 : -1;
  const dStop = (entry - stop) * dir, dTgt = (target - entry) * dir;
  const valid = dStop > 0 && dTgt > 0 && entry > 0;
  const stopPct = entry > 0 ? (Math.abs(entry - stop) / entry) * 100 : 0;
  const targetPct = entry > 0 ? (Math.abs(target - entry) / entry) * 100 : 0;
  const empty = (): CalcSide => ({ size: 0, unit: cfg.market === 'mult' ? 'stake' : 'lot', profit: 0, loss: 0, margin: 0, levUsed: 0, riskPct: 0, cost: 0, warn: [] });
  if (!valid) return { risk: empty(), goal: empty(), stopPct, targetPct, valid };

  const finish = (o: CalcSide) => {
    // The size comes from the $ amounts only; the account balance is not used for sizing or warnings.
    o.riskPct = account > 0 ? (-o.loss / account) * 100 : 0;
    if (o.cost > 0 && o.profit > 0 && o.cost / (o.profit + o.cost) > 0.25) o.warn.push(`${o.unit === 'contract' ? 'commission + spread' : 'spread'} eats ${Math.round((o.cost / (o.profit + o.cost)) * 100)}% of the move`);
    return o;
  };

  if (cfg.market === 'fut') {
    // Whole contracts: $ per contract = points × point value (± spread) ∓ the round-trip commission.
    const pv = Math.max(1e-12, cfg.pointValue ?? 0);
    const com = Math.max(0, cfg.commission ?? 0);
    const lossPerC = (dStop + cfg.spread) * pv + com;
    const winPerC = (dTgt - cfg.spread) * pv - com;
    const mk = (n: number, why: string[]): CalcSide =>
      finish({
        size: n,
        unit: 'contract',
        profit: n * Math.max(0, winPerC),
        loss: -n * lossPerC,
        margin: futMargin(n, pv * entry, cfg),
        levUsed: account > 0 ? (n * pv * entry) / account : 0,
        riskPct: 0,
        cost: n * (cfg.spread * pv + com),
        warn: why,
      });
    const w0 = cfg.pointValue ? [] : ['unknown contract: set the point value'];
    let rN = Math.floor(riskAmt / lossPerC + 1e-9);
    const rw = [...w0];
    if (rN < 1) {
      rw.push(`1 contract risks $${lossPerC.toFixed(2)}, more than you set — use the micro or a tighter stop`);
      rN = 1;
    }
    const gw = [...w0];
    let gN = winPerC > 0 ? Math.max(1, Math.ceil(goal / winPerC - 1e-9)) : 0;
    if (winPerC <= 0) {
      gw.push('commission + spread are bigger than the move to the target');
      gN = 0;
    }
    return { risk: mk(rN, rw), goal: mk(gN, gw), stopPct, targetPct, valid };
  }

  if (cfg.market === 'mult') {
    const m = Math.max(1, cfg.multiplier);
    const wipePct = 100 / m;
    // P/L = stake × multiplier × move ÷ entry; the spread counts as an adverse move on entry; the loss stops at the stake.
    const lossPerStake = Math.min(1, (m * (dStop + cfg.spread)) / entry);
    const winPerStake = (m * Math.max(0, dTgt - cfg.spread)) / entry;
    const mk = (stake: number, why: string[]): CalcSide =>
      finish({
        size: stake,
        unit: 'stake',
        profit: stake * winPerStake,
        loss: -stake * lossPerStake,
        margin: stake,
        levUsed: account > 0 ? (stake * m) / account : 0,
        riskPct: 0,
        cost: (stake * m * cfg.spread) / entry,
        warn: why,
      });
    const w0 = stopPct >= wipePct ? [`the stop is beyond the stake-wipe point (${wipePct.toFixed(2)}% against): the whole stake is lost first`] : [];
    const rStake = Math.max(1, Number((riskAmt / Math.max(1e-12, lossPerStake)).toFixed(2)));
    const gStake = winPerStake > 0 ? Math.max(1, Number((goal / winPerStake).toFixed(2))) : 0;
    const gw = winPerStake > 0 ? [...w0] : [...w0, 'the spread is bigger than the move to the target'];
    return { risk: mk(rStake, [...w0]), goal: mk(gStake, gw), stopPct, targetPct, wipePct, valid };
  }

  // MT5 lots (forex and synthetics): $ per 1.0 price unit per lot = contract × quote rate.
  // Cross pair with no quote → USD rate: sizing at a rate of 1 is badly wrong (EURGBP ~27 % over the risk budget,
  // EURJPY ~150× too small), so no size until the rate is set — never a wrong number with only a warning.
  if (!(cfg.quoteRate > 0) && cfg.market === 'fx') {
    const need = ['cross pair: set the quote → USD rate to size this trade'];
    return { risk: { ...empty(), warn: [...need] }, goal: { ...empty(), warn: [...need] }, stopPct, targetPct, valid };
  }
  const q = cfg.quoteRate > 0 ? cfg.quoteRate : 1;
  const v = Math.max(1e-12, cfg.contract * q);
  const lossPerLot = (dStop + cfg.spread) * v;
  const winPerLot = (dTgt - cfg.spread) * v;
  const mk = (lots: number, why: string[]): CalcSide =>
    finish({
      size: lots,
      unit: 'lot',
      profit: lots * Math.max(0, winPerLot),
      loss: -lots * lossPerLot,
      margin: (lots * cfg.contract * entry * q) / Math.max(1, cfg.leverage),
      levUsed: account > 0 ? (lots * cfg.contract * entry * q) / account : 0,
      riskPct: 0,
      cost: lots * cfg.spread * v,
      warn: why,
    });
  const w0 = cfg.quoteRate > 0 ? [] : ['cross pair: set the quote → USD rate for exact dollars'];
  // The exact lots the amount needs (rounded to the lot step); under the broker's minimum the exact size is shown
  // with a note, never silently replaced by the minimum.
  const under = (need: number, w: string[]) => {
    w.push(`under the ${cfg.minLot} lot minimum — ${cfg.minLot} lot = ${money(cfg.minLot * lossPerLot)} at the stop`);
    return Number(need.toPrecision(2));
  };
  const rNeed = riskAmt / lossPerLot;
  const rw = [...w0];
  let rLots = roundStep(rNeed, cfg.lotStep, false);
  if (rLots < cfg.minLot) rLots = under(rNeed, rw);
  const gw = [...w0];
  let gLots = 0;
  if (winPerLot <= 0) gw.push('the spread is bigger than the move to the target');
  else {
    const gNeed = goal / winPerLot;
    gLots = roundStep(gNeed, cfg.lotStep, true);
    if (gNeed < cfg.minLot) gLots = under(gNeed, gw);
  }
  return { risk: mk(rLots, rw), goal: mk(gLots, gw), stopPct, targetPct, valid };
}

/** The tool's saved settings (a subset of the drawing's PositionProps). */
export interface CalcProps {
  account: number;
  riskPct: number;
  market?: 'auto' | CalcMarket;
  goal?: number;
  spread?: number;
  contract?: number;
  quoteRate?: number;
  leverage?: number;
  multiplier?: number;
  /** Futures: $ per point (0 = from the contract table), commission $ per contract round trip, margin $ per contract. */
  pointValue?: number;
  commission?: number;
  contractMargin?: number;
  /** Futures: EUR → USD for Eurex contracts (0 = 1.08). */
  eurUsd?: number;
}

/**
 * The $ to risk and the $ goal: the typed stop-loss $ / take-profit $ when set (no account balance involved),
 * else the old account × risk % and the profit goal (0 = 5 × the risk).
 */
export function calcAmounts(p: CalcProps & { slAmt?: number; tpAmt?: number }): { riskAmt: number; goal: number } {
  const riskAmt = p.slAmt && p.slAmt > 0 ? p.slAmt : (p.account * p.riskPct) / 100;
  const goal = p.tpAmt && p.tpAmt > 0 ? p.tpAmt : p.goal && p.goal > 0 ? p.goal : riskAmt * 5;
  return { riskAmt, goal };
}

/** The calculator config for a tool on `symbol` at `price` ("auto" picks futures contracts, forex lots or Deriv MT5 lots). */
export function calcCfgOf(p: CalcProps, symbol: string, price: number): CalcCfg {
  const kind = calcMarketOf(symbol);
  const market: CalcMarket = p.market && p.market !== 'auto' ? p.market : kind === 'fut' ? 'fut' : kind === 'fx' ? 'fx' : 'mt5';
  if (market === 'fut') {
    const root = calcFutRoot(symbol);
    const spec = root ? FUT_SPECS[root] : undefined;
    const eur = spec?.ccy === 'EUR' ? (p.eurUsd && p.eurUsd > 0 ? p.eurUsd : 1.08) : 1;
    return {
      market,
      pointValue: p.pointValue && p.pointValue > 0 ? p.pointValue : spec ? spec.pv * eur : 0,
      commission: p.commission && p.commission > 0 ? p.commission : 0,
      contractMargin: p.contractMargin && p.contractMargin > 0 ? p.contractMargin : 0,
      tick: spec?.tick,
      contract: 1,
      quoteRate: 1,
      // Futures leverage × (1, 5, 10, 25, 50, 100 …): margin = contract value ÷ leverage; 0 = default (margin $/contract).
      leverage: p.leverage && p.leverage > 0 ? p.leverage : 0,
      multiplier: 1,
      spread: p.spread && p.spread > 0 ? p.spread : 0,
      minLot: 1,
      lotStep: 1,
    };
  }
  const d = calcDefaults(market);
  // Metals on MT5: gold 100 oz per lot, silver 5 000 oz. "Forex" on something that is not a currency pair or a
  // metal (an index or crypto CFD) is 1 unit per lot, not 100 000.
  const metal = calcMetalOz(symbol);
  const fxUnits = metal ?? (calcFxPair(symbol) || symbol.toUpperCase().startsWith('FRX') ? d.contract : 1);
  return {
    market,
    contract: p.contract && p.contract > 0 ? p.contract : market === 'fx' ? fxUnits : d.contract,
    quoteRate: p.quoteRate && p.quoteRate > 0 ? p.quoteRate : market === 'fx' ? calcQuoteRate(symbol, price) : 1,
    leverage: p.leverage && p.leverage > 0 ? p.leverage : d.leverage,
    multiplier: p.multiplier && p.multiplier > 0 ? p.multiplier : d.multiplier,
    spread: p.spread && p.spread > 0 ? p.spread : 0,
    minLot: d.minLot,
    lotStep: d.lotStep,
  };
}

const money = (v: number) => {
  const a = Math.abs(v);
  return `${v < 0 ? '−' : ''}$${a >= 1000 ? a.toLocaleString('en-US', { maximumFractionDigits: 0 }) : a.toFixed(2)}`;
};
const lotTxt = (n: number) => `${n > 0 && n < 0.01 ? Number(n.toPrecision(2)) : Number(n.toFixed(3))} lot${n === 1 ? '' : 's'}`;
const sizeTxt = (s: CalcSide) => (s.unit === 'stake' ? `stake ${money(s.size)}` : s.unit === 'contract' ? `${s.size} contract${s.size === 1 ? '' : 's'}` : lotTxt(s.size));

/** One line per mode for the chart: "RISK $100 → 0.21 lots · +$200 / −$100 · margin $16". Sized from the $ amount alone. */
export function calcLines(r: CalcResult, cfg: CalcCfg, riskAmt: number, goal: number): { risk: string; goal: string; head: string } {
  const one = (name: string, amt: number, s: CalcSide) =>
    `${name} ${money(amt)} → ${sizeTxt(s)} · +${money(s.profit)} /${money(s.loss)}${s.unit === 'contract' ? futMarginTxt(s.margin, cfg) : ` · ${s.unit === 'stake' ? 'stake' : 'margin'} ${money(s.margin)}`}${s.warn.length ? ` ⚠ ${s.warn[0]}` : ''}`;
  const mk =
    cfg.market === 'fut'
      ? `Futures · $${Number((cfg.pointValue ?? 0).toFixed(4))}/point${cfg.commission ? ` · commission $${cfg.commission}/contract` : ''}`
      : cfg.market === 'fx'
        ? `Lots · ${cfg.contract.toLocaleString('en-US')} unit${cfg.contract === 1 ? '' : 's'}/lot = $${Number((cfg.contract * (cfg.quoteRate > 0 ? cfg.quoteRate : 1)).toPrecision(6)).toLocaleString('en-US')} per 1.00 move`
        : cfg.market === 'mt5'
          ? 'Deriv MT5 lots'
          : `Deriv Multipliers ×${cfg.multiplier}`;
  const head = `${mk} · move to target ${r.targetPct.toFixed(2)}% · to stop ${r.stopPct.toFixed(2)}%${r.wipePct !== undefined ? ` · stake wiped at ${r.wipePct.toFixed(2)}% against` : ''}${cfg.spread > 0 ? ` · spread ${cfg.spread}` : ''}`;
  return { risk: one('RISK', riskAmt, r.risk), goal: one('GOAL', goal, r.goal), head };
}

// ── Amount lock: a stop-loss $ and a take-profit $ fix the size and tie the two lines together ──

export interface CalcLock {
  stop: number;
  target: number;
  /** Lots / stake $ / contracts. */
  size: number;
  unit: 'lot' | 'stake' | 'contract';
  /** The $ at the stop (negative) and at the target, after the size rounding. */
  loss: number;
  profit: number;
  margin: number;
  /** Notional ÷ account (× 100 = leverage %). */
  levUsed: number;
  warn: string[];
}

/**
 * The size that loses exactly `slAmt` at the stop and the line that makes exactly `tpAmt` at the target. `moved`
 * is the line the user dragged: 'stop' (or the entry) → the size from the stop, the target follows; 'target' → the
 * size from the target, the stop follows. Sizes round DOWN to the lot / contract step and the other line is then
 * placed from that size, so both amounts hold to the cent (unless the minimum size is bigger than the amount).
 */
export function calcLock(side: 'long' | 'short', entry: number, stop: number, target: number, moved: 'stop' | 'target', slAmt: number, tpAmt: number, account: number, cfg: CalcCfg): CalcLock | undefined {
  const d = side === 'long' ? 1 : -1;
  if (!(slAmt > 0) || !(tpAmt > 0) || !(entry > 0)) return undefined;
  const unit: CalcLock['unit'] = cfg.market === 'mult' ? 'stake' : cfg.market === 'fut' ? 'contract' : 'lot';
  const q = cfg.quoteRate > 0 ? cfg.quoteRate : 1;
  // $ per 1.0 price point per 1 size unit, and the fixed cost per size unit (futures commission).
  const vp = cfg.market === 'fut' ? (cfg.pointValue ?? 0) : cfg.market === 'mult' ? Math.max(1, cfg.multiplier) / entry : cfg.contract * q;
  const com = cfg.market === 'fut' ? Math.max(0, cfg.commission ?? 0) : 0;
  if (!(vp > 0)) return undefined;
  const sp = cfg.spread;
  const step = cfg.market === 'fut' ? 1 : cfg.market === 'mult' ? 0.01 : cfg.lotStep;
  const minSize = cfg.market === 'fut' ? 1 : cfg.market === 'mult' ? 1 : cfg.minLot;
  const warn: string[] = [];
  const down = (x: number) => {
    let s = roundStep(x, step, false);
    if (s < minSize) {
      if (unit === 'lot') {
        // Lots: keep the exact size the amounts need and say it is under the broker's minimum.
        warn.push(`under the ${minSize} lot minimum`);
        return Number(x.toPrecision(2));
      }
      warn.push(`the minimum ${unit === 'contract' ? '1 contract' : 'stake $1'} is bigger than the amount — use a closer line or a micro contract`);
      s = minSize;
    }
    return s;
  };
  let size: number, dStop: number, dTgt: number;
  if (moved === 'target') {
    const dT = (target - entry) * d;
    if (!(dT - sp > 0)) return undefined;
    size = down(tpAmt / (vp * (dT - sp) - com));
    dTgt = (tpAmt / size + com) / vp + sp;
    dStop = (slAmt / size - com) / vp - sp;
  } else {
    const dS = (entry - stop) * d;
    if (!(dS > 0)) return undefined;
    size = down(slAmt / (vp * (dS + sp) + com));
    dStop = (slAmt / size - com) / vp - sp;
    dTgt = (tpAmt / size + com) / vp + sp;
  }
  if (!(dStop > 0)) {
    warn.push('costs exceed the stop amount at this size');
    dStop = Math.max(1e-9, (entry - stop) * d);
  }
  if (cfg.market === 'mult' && (dStop / entry) * 100 >= 100 / Math.max(1, cfg.multiplier)) warn.push(`the stop is beyond the stake-wipe point (${(100 / Math.max(1, cfg.multiplier)).toFixed(2)}% against): the stake is lost first`);
  const notional = unit === 'stake' ? size * Math.max(1, cfg.multiplier) : unit === 'contract' ? size * vp * entry : size * cfg.contract * entry * q;
  const margin = unit === 'stake' ? size : unit === 'contract' ? futMargin(size, vp * entry, cfg) : notional / Math.max(1, cfg.leverage);
  const loss = -(size * vp * (dStop + sp) + size * com);
  const profit = size * vp * (dTgt - sp) - size * com;
  return { stop: entry - d * dStop, target: entry + d * dTgt, size, unit, loss, profit, margin, levUsed: account > 0 ? notional / account : 0, warn };
}

/** The chart line for the amount lock: "🔒 SL $100 · TP $300 → 0.442 lots · −$100.00 / +$300.00 · margin $4.40 · leverage 240% (2.4×)". */
export function calcLockLine(k: CalcLock, cfg: CalcCfg, slAmt: number, tpAmt: number): string {
  const sz = k.unit === 'stake' ? `stake ${money(k.size)}` : k.unit === 'contract' ? `${k.size} contract${k.size === 1 ? '' : 's'}` : lotTxt(k.size);
  const mg = k.unit === 'contract' ? futMarginTxt(k.margin, cfg) : ` · ${k.unit === 'stake' ? 'stake' : 'margin'} ${money(k.margin)}`;
  return `🔒 SL ${money(slAmt)} · TP ${money(tpAmt)} → ${sz} · ${money(k.loss)} / +${money(k.profit)}${mg}${k.warn.length ? ` ⚠ ${k.warn[0]}` : ''}`;
}

/** Futures margin: contract value ÷ the chosen leverage ×, else the margin $ per contract (0 when neither is set). */
function futMargin(n: number, valuePerContract: number, cfg: CalcCfg): number {
  return cfg.leverage > 0 ? (n * valuePerContract) / cfg.leverage : n * Math.max(0, cfg.contractMargin ?? 0);
}

/** " · 10× · margin $6,000" / " · margin $2,000" / "" for futures. */
function futMarginTxt(margin: number, cfg: CalcCfg): string {
  if (cfg.leverage > 0) return ` · ${cfg.leverage}× · margin ${money(margin)}`;
  return cfg.contractMargin && cfg.contractMargin > 0 ? ` · margin ${money(margin)}` : '';
}

/** Defaults per market (Deriv synthetics on MT5: contract 1, min lot 0.001 as on Volatility 75). */
export function calcDefaults(market: CalcMarket): Pick<CalcCfg, 'contract' | 'leverage' | 'minLot' | 'lotStep' | 'multiplier'> {
  if (market === 'fx') return { contract: 100_000, leverage: 500, minLot: 0.01, lotStep: 0.01, multiplier: 100 };
  if (market === 'mt5') return { contract: 1, leverage: 1000, minLot: 0.001, lotStep: 0.001, multiplier: 100 };
  if (market === 'fut') return { contract: 1, leverage: 1, minLot: 1, lotStep: 1, multiplier: 1 };
  return { contract: 1, leverage: 1, minLot: 0, lotStep: 0, multiplier: 100 };
}
