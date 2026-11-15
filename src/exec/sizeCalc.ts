/**
 * Small-move size calculator for the chart's long / short tool: how big a position makes a small move pay, side by
 * side in two modes — RISK ("I lose $X if the stop is hit") and GOAL ("I want $X at the target") — for
 *   - forex on MT5 (lots: 100 000 units, pip value via the quote → account rate),
 *   - synthetic indices on Deriv MT5 (lots: contract size per lot, 1 for Volatility / Boom / Crash by default),
 *   - Deriv Multipliers (stake × multiplier × % move; the loss can never exceed the stake).
 * Account currency = USD. Every result shows the loss beside the profit, the margin / stake tied up, the leverage
 * used and the share of the account at risk, with warnings when one trade risks too much.
 */

export type CalcMarket = 'fx' | 'mt5' | 'mult';

export interface CalcCfg {
  market: CalcMarket;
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
  unit: 'lot' | 'stake';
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

/** Guess the market from the symbol (Deriv names, frx…, 6-letter pairs). */
export function calcMarketOf(symbol: string): 'fx' | 'syn' | 'other' {
  const s = symbol.toUpperCase().replace(/[^A-Z0-9_]/g, '');
  if (s.startsWith('FRX') || /^[A-Z]{6}$/.test(s)) return 'fx';
  if (/^(R_|1HZ|BOOM|CRASH|STPRNG|JD|RDBEAR|RDBULL|WLD|DEX|RB|DSI|STEP|MULTIRANGE|RANGE)/.test(s) || /VOLATILITY|BOOM|CRASH|JUMP|STEP|DRIFT/.test(s)) return 'syn';
  return 'other';
}

/** Quote → USD rate for a forex symbol at `price` (XXX/USD → 1, USD/XXX → 1 ÷ price, a cross → 0 = unknown). */
export function calcQuoteRate(symbol: string, price: number): number {
  const s = symbol.toUpperCase().replace(/^FRX/, '').replace(/[^A-Z]/g, '');
  if (s.length !== 6) return 1;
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
    o.riskPct = account > 0 ? (-o.loss / account) * 100 : 0;
    if (o.riskPct > 10) o.warn.push(`loses ${o.riskPct.toFixed(0)}% of the account at the stop`);
    else if (o.riskPct > 2) o.warn.push(`${o.riskPct.toFixed(1)}% of the account at risk (most traders keep 1–2%)`);
    if (o.unit === 'lot' && o.margin > account) o.warn.push('needs more margin than the account');
    if (o.cost > 0 && o.profit > 0 && o.cost / (o.profit + o.cost) > 0.25) o.warn.push(`spread eats ${Math.round((o.cost / (o.profit + o.cost)) * 100)}% of the move`);
    return o;
  };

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
    if (rStake > account) w0.push('the stake is more than the account');
    return { risk: mk(rStake, [...w0]), goal: mk(gStake, gw.concat(gStake > account ? ['the stake is more than the account'] : [])), stopPct, targetPct, wipePct, valid };
  }

  // MT5 lots (forex and synthetics): $ per 1.0 price unit per lot = contract × quote rate.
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
  let rLots = roundStep(riskAmt / lossPerLot, cfg.lotStep, false);
  const rw = [...w0];
  if (rLots < cfg.minLot) {
    rw.push(`the minimum lot ${cfg.minLot} risks more than you set`);
    rLots = cfg.minLot;
  }
  let gLots = winPerLot > 0 ? roundStep(goal / winPerLot, cfg.lotStep, true) : 0;
  const gw = [...w0];
  if (winPerLot <= 0) gw.push('the spread is bigger than the move to the target');
  else if (gLots < cfg.minLot) gLots = cfg.minLot;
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
}

/** The calculator config for a tool on `symbol` at `price` ("auto" picks forex lots or Deriv MT5 lots). */
export function calcCfgOf(p: CalcProps, symbol: string, price: number): CalcCfg {
  const kind = calcMarketOf(symbol);
  const market: CalcMarket = p.market && p.market !== 'auto' ? p.market : kind === 'fx' ? 'fx' : 'mt5';
  const d = calcDefaults(market);
  // Metals on MT5: gold 100 oz per lot, silver 5 000 oz.
  const sym = symbol.toUpperCase();
  const metal = market === 'fx' ? (sym.includes('XAU') ? 100 : sym.includes('XAG') ? 5000 : 0) : 0;
  return {
    market,
    contract: p.contract && p.contract > 0 ? p.contract : metal || d.contract,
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
const sizeTxt = (s: CalcSide) => (s.unit === 'stake' ? `stake ${money(s.size)}` : `${Number(s.size.toFixed(3))} lot${s.size === 1 ? '' : 's'}`);

/** One line per mode for the chart: "RISK $100 → 0.44 lots · +$200 / −$100 · margin $4.40 · 2.0% of the account". */
export function calcLines(r: CalcResult, cfg: CalcCfg, riskAmt: number, goal: number): { risk: string; goal: string; head: string } {
  const one = (name: string, amt: number, s: CalcSide) =>
    `${name} ${money(amt)} → ${sizeTxt(s)} · +${money(s.profit)} /${money(s.loss)} · ${s.unit === 'stake' ? 'stake' : 'margin'} ${money(s.margin)} · ${s.riskPct.toFixed(1)}% of acct · ${s.levUsed.toFixed(1)}× lev${s.warn.length ? ` ⚠ ${s.warn[0]}` : ''}`;
  const mk = cfg.market === 'fx' ? 'Forex lots' : cfg.market === 'mt5' ? 'Deriv MT5 lots' : `Deriv Multipliers ×${cfg.multiplier}`;
  const head = `${mk} · move to target ${r.targetPct.toFixed(2)}% · to stop ${r.stopPct.toFixed(2)}%${r.wipePct !== undefined ? ` · stake wiped at ${r.wipePct.toFixed(2)}% against` : ''}${cfg.spread > 0 ? ` · spread ${cfg.spread}` : ''}`;
  return { risk: one('RISK', riskAmt, r.risk), goal: one('GOAL', goal, r.goal), head };
}

/** Defaults per market (Deriv synthetics on MT5: contract 1, min lot 0.001 as on Volatility 75). */
export function calcDefaults(market: CalcMarket): Pick<CalcCfg, 'contract' | 'leverage' | 'minLot' | 'lotStep' | 'multiplier'> {
  if (market === 'fx') return { contract: 100_000, leverage: 500, minLot: 0.01, lotStep: 0.01, multiplier: 100 };
  if (market === 'mt5') return { contract: 1, leverage: 1000, minLot: 0.001, lotStep: 0.001, multiplier: 100 };
  return { contract: 1, leverage: 1, minLot: 0, lotStep: 0, multiplier: 100 };
}
