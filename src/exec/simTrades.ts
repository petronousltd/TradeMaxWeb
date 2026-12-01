/**
 * Sim trades — quick-scalp SIMULATOR (paper only, nothing is ever sent to a broker).
 *
 * The user types a $ stop-loss and a $ target profit; this module turns them into exact stop / target prices for the
 * chart's market (rounded to the instrument tick), opens a simulated trade at the current price and closes it the
 * moment the target or the stop is touched. DOM-free: the UI lives in src/ui/simTradesMount.ts.
 *
 * Sizing modes (the user flips between them):
 *  - 'lots'  — FX / CFD lots: 1 lot FX = 100,000 units of the base, metals by ounces per lot (XAU 100, XAG 5,000),
 *              index CFDs / synthetics 1 per point, futures 1 lot = 1 contract (point value).
 *  - 'perp'  — perp / prop-firm futures: futures in contracts × point value (NQ $20, ES $50, MNQ $2, MES $5, GC $100,
 *              CL $1,000), everything else as a raw quantity (coins, ounces, shares, units) with leverage.
 *
 * Point values, contract sizes and ticks come from the existing tables: presetFor / autoQuoteToAccount
 * (src/exec/tradeCalc.ts) and futuresTick / futuresPointValue (src/feeds/futuresSpecs.ts).
 */
import { autoQuoteToAccount, InstrumentKind, presetFor } from './tradeCalc';
import { futuresPointValue, futuresTick } from '../feeds/futuresSpecs';

export type SimMode = 'lots' | 'perp';
export type SimSide = 'long' | 'short';

export const SIM_KEY = 'trademax.simTrades.v1';

export interface SimSpec {
  kind: InstrumentKind;
  mode: SimMode;
  /** Short badge: FX lots, Futures, Perp, CFD, Synthetic, Stock, Spot. */
  badge: string;
  /** Size unit shown to the user. */
  unit: 'lots' | 'contracts' | 'qty' | 'shares';
  /** Price increment the stop / target are rounded to. */
  tick: number;
  /** Pip size (forex), else the tick. */
  pip: number;
  /** Account $ per 1.0 price move per 1 size unit. */
  pv: number;
  /** Size step and minimum. */
  step: number;
  minQty: number;
  /** Default leverage of the venue / instrument class. */
  leverage: number;
  /** Maintenance margin %, for the liquidation estimate. */
  mmPct: number;
  /** Units of the underlying per size unit (100,000 per FX lot …). */
  contractSize: number;
  /** Where the point value came from, and a warning when it is a guess. */
  source: string;
  warning?: string;
}

export interface SimSpecOverrides {
  pv?: number;
  tick?: number;
  leverage?: number;
}

/** Natural sizing mode of an asset class (the user can still flip it). */
export function defaultSimMode(kind: InstrumentKind): SimMode {
  return kind === 'forex' || kind === 'cfd' || kind === 'synthetic' ? 'lots' : 'perp';
}

const r12 = (x: number) => Number(x.toPrecision(12));

/**
 * Size unit spec for the chart's market. `rowSize` / `venueTick` are the fallbacks for the tick of markets without
 * a fixed table (crypto, CFDs, synthetics): the venue's own pip first, then the chart's price row.
 */
export function simSpecFor(kind: InstrumentKind, symbol: string, price: number, mode: SimMode, opts: { rowSize?: number; venueTick?: number; venueLeverage?: number; venueMmPct?: number } = {}, ov: SimSpecOverrides = {}): SimSpec {
  const fTick = futuresTick(symbol);
  const fPv = futuresPointValue(symbol);
  const rowTick = opts.venueTick && opts.venueTick > 0 ? opts.venueTick : (opts.rowSize ?? 0);
  const preset = presetFor(kind, symbol, rowTick, { tick: fTick, pointValue: fPv });
  const q2aRaw = autoQuoteToAccount(symbol, price, 'USD');
  const q2a = q2aRaw !== undefined && Number.isFinite(q2aRaw) && q2aRaw > 0 ? q2aRaw : 1;
  let warning = q2aRaw === undefined ? `No quote → USD rate for ${symbol}: 1 quote unit is taken as $1 — set the point value by hand.` : undefined;
  let pv: number;
  let unit: SimSpec['unit'];
  let step: number;
  let minQty: number;
  let contractSize: number;
  let source: string;
  if (kind === 'futures') {
    pv = fPv ?? preset.contractSize;
    if (fPv === undefined) warning = `Point value of ${symbol} unknown — $${pv}/pt assumed; set it by hand.`;
    unit = 'contracts';
    step = 1;
    minQty = 1;
    contractSize = pv;
    source = fPv !== undefined ? `CME spec $${pv}/pt per contract` : 'assumed';
    if (fPv !== undefined) warning = undefined;
  } else if (mode === 'lots') {
    contractSize = preset.contractSize;
    pv = contractSize * q2a;
    unit = kind === 'stock' ? 'shares' : 'lots';
    step = preset.lotStep;
    minQty = preset.minQty;
    source = kind === 'forex' ? `1 lot = ${contractSize.toLocaleString('en-US')} units` : contractSize !== 1 ? `1 lot = ${contractSize.toLocaleString('en-US')} oz` : '1 lot = 1 per point';
  } else {
    contractSize = 1;
    pv = q2a;
    unit = kind === 'stock' ? 'shares' : 'qty';
    step = kind === 'forex' ? 1 : kind === 'stock' ? 1 : 0.001;
    minQty = step;
    source = kind === 'forex' ? 'qty in base units' : 'qty × price move';
  }
  const tick = ov.tick && ov.tick > 0 ? ov.tick : kind === 'futures' ? (fTick ?? preset.tickSize) : preset.tickSize;
  const badge = kind === 'forex' ? (mode === 'lots' ? 'FX lots' : 'FX units') : kind === 'futures' ? (mode === 'perp' ? 'Prop futures' : 'Futures') : kind === 'crypto-perp' ? (mode === 'perp' ? 'Perp' : 'Crypto CFD') : kind === 'crypto-spot' ? 'Spot' : kind === 'cfd' ? 'CFD' : kind === 'synthetic' ? 'Synthetic' : kind === 'stock' ? 'Stock' : 'Custom';
  const leverage = ov.leverage && ov.leverage >= 1 ? ov.leverage : opts.venueLeverage && opts.venueLeverage >= 1 ? opts.venueLeverage : preset.leverage;
  if (ov.pv && ov.pv > 0) {
    pv = ov.pv;
    source = 'manual';
    warning = undefined;
  }
  return { kind, mode, badge, unit, tick, pip: kind === 'forex' ? preset.pipSize : tick, pv, step, minQty, leverage, mmPct: opts.venueMmPct ?? preset.maintMarginPct, contractSize, source, warning };
}

export interface SimPlanInput {
  side: SimSide;
  /** Fill price of the entry (market price ± slippage). */
  entry: number;
  size: number;
  /** $ lost at the stop (fees and stop slippage included). */
  slUsd: number;
  /** $ made at the target (fees included). */
  tpUsd: number;
  spec: Pick<SimSpec, 'tick' | 'pip' | 'pv' | 'leverage' | 'mmPct' | 'kind'>;
  /** Commission $ per side per size unit. */
  feePerSide?: number;
  /** Slippage on market fills (entry and stop), in ticks. */
  slippageTicks?: number;
}

export interface SimPlan {
  ok: boolean;
  error?: string;
  entry: number;
  stop: number;
  target: number;
  stopTicks: number;
  targetTicks: number;
  /** Price distances. */
  stopDist: number;
  targetDist: number;
  /** Distances in pips (forex) — else equal to ticks × tick ÷ pip. */
  stopPips: number;
  targetPips: number;
  /** $ actually lost at the stop / made at the target after rounding, costs included. */
  lossAtStop: number;
  profitAtTarget: number;
  rr: number;
  /** $ per tick for this size. */
  perTick: number;
  fees: number;
  stopSlip: number;
  breakeven: number;
  notional: number;
  margin: number;
  liquidation?: number;
}

/** Round a price to the tick grid (12 significant digits to kill float dust). */
export function roundToTick(p: number, tick: number): number {
  return tick > 0 ? r12(Math.round(p / tick) * tick) : p;
}

/**
 * $ SL and $ TP → stop and target prices. The stop distance is rounded DOWN to whole ticks (the loss never exceeds
 * the $ SL; at least 1 tick), the target distance UP (the target pays at least the $ asked for).
 */
export function simPlan(x: SimPlanInput): SimPlan {
  const { side, size, spec } = x;
  const g = side === 'long' ? 1 : -1;
  const tick = spec.tick > 0 ? spec.tick : 0;
  const entry = tick ? roundToTick(x.entry, tick) : x.entry;
  const unitPv = size * spec.pv;
  const fees = 2 * Math.max(0, x.feePerSide ?? 0) * size;
  const stopSlip = Math.max(0, x.slippageTicks ?? 0) * tick * unitPv;
  const bad = (error: string): SimPlan => ({ ok: false, error, entry, stop: NaN, target: NaN, stopTicks: 0, targetTicks: 0, stopDist: NaN, targetDist: NaN, stopPips: NaN, targetPips: NaN, lossAtStop: NaN, profitAtTarget: NaN, rr: NaN, perTick: tick * unitPv, fees, stopSlip, breakeven: NaN, notional: NaN, margin: NaN });
  if (!(entry > 0)) return bad('No price yet — start a feed.');
  if (!(size > 0)) return bad('Enter a size.');
  if (!(unitPv > 0)) return bad('Point value unknown — set it by hand.');
  if (!(x.slUsd > 0) || !(x.tpUsd > 0)) return bad('Enter the $ stop loss and the $ target.');
  const slRoom = x.slUsd - fees - stopSlip;
  if (!(slRoom > 0)) return bad(`Fees + slippage (${(fees + stopSlip).toFixed(2)}) eat the whole $ SL — lower the size or raise the SL.`);
  const rawStop = slRoom / unitPv;
  const rawTarget = (x.tpUsd + fees) / unitPv;
  let stopTicks = 0;
  let targetTicks = 0;
  let stopDist: number;
  let targetDist: number;
  if (tick) {
    stopTicks = Math.floor(rawStop / tick + 1e-9);
    if (stopTicks < 1) return bad(`The $ SL is less than 1 tick (${(tick * unitPv + fees + stopSlip).toFixed(2)} at this size) — lower the size or raise the SL.`);
    targetTicks = Math.max(1, Math.ceil(rawTarget / tick - 1e-9));
    stopDist = r12(stopTicks * tick);
    targetDist = r12(targetTicks * tick);
  } else {
    stopDist = rawStop;
    targetDist = rawTarget;
  }
  const stop = r12(entry - g * stopDist);
  const target = r12(entry + g * targetDist);
  if (!(stop > 0)) return bad('The stop is below zero — lower the $ SL or raise the size.');
  const lossAtStop = stopDist * unitPv + fees + stopSlip;
  const profitAtTarget = targetDist * unitPv - fees;
  const notional = entry * unitPv;
  const lev = spec.leverage >= 1 ? spec.leverage : 1;
  const pip = spec.pip > 0 ? spec.pip : tick || 1;
  let liquidation: number | undefined;
  if (lev > 1 && spec.kind !== 'futures') {
    const d = 1 / lev - spec.mmPct / 100;
    liquidation = d > 0 ? r12(entry * (1 - g * d)) : entry;
  }
  return {
    ok: true,
    entry,
    stop,
    target,
    stopTicks,
    targetTicks,
    stopDist,
    targetDist,
    stopPips: stopDist / pip,
    targetPips: targetDist / pip,
    lossAtStop,
    profitAtTarget,
    rr: profitAtTarget / lossAtStop,
    perTick: tick * unitPv,
    fees,
    stopSlip,
    breakeven: r12(entry + (g * fees) / unitPv),
    notional,
    margin: notional / lev,
    liquidation,
  };
}

/** Inverse: the size whose loss at a stop `stopDist` away is at most `slUsd` (rounded down to the step). */
export function simSizeForRisk(slUsd: number, stopDist: number, pv: number, step: number, feePerSide = 0): number {
  if (!(slUsd > 0) || !(stopDist > 0) || !(pv > 0)) return 0;
  const raw = slUsd / (stopDist * pv + 2 * Math.max(0, feePerSide));
  const st = step > 0 ? step : 1e-8;
  return r12(Math.floor(raw / st + 1e-9) * st);
}

// ── Sim book ─────────────────────────────────────────────────────────────────

export type SimExit = 'TP' | 'SL' | 'manual';

export interface SimTrade {
  id: string;
  symbol: string;
  feed: string;
  badge: string;
  unit: string;
  side: SimSide;
  size: number;
  entry: number;
  stop: number;
  target: number;
  /** $ per 1.0 move per size unit. */
  pv: number;
  tick: number;
  /** Round-turn fees $ (whole trade). */
  fees: number;
  slipTicks: number;
  /** $ lost at the stop (the 1R). */
  risk: number;
  openedAt: number;
  /** Best / worst price seen while open (MFE / MAE). */
  best: number;
  worst: number;
  closedAt?: number;
  exit?: number;
  reason?: SimExit;
  pnl?: number;
  r?: number;
}

/** Unrealised (or realised at `price`) $ P&L of a sim, fees included. */
export function simPnlAt(t: Pick<SimTrade, 'side' | 'entry' | 'size' | 'pv' | 'fees'>, price: number): number {
  const g = t.side === 'long' ? 1 : -1;
  return (price - t.entry) * g * t.size * t.pv - t.fees;
}

/** MFE / MAE in $ (gross of fees, from the best / worst price seen). */
export function simExcursions(t: SimTrade): { mfe: number; mae: number } {
  const g = t.side === 'long' ? 1 : -1;
  const k = t.size * t.pv;
  return { mfe: Math.max(0, (t.best - t.entry) * g * k), mae: Math.min(0, (t.worst - t.entry) * g * k) };
}

export function closeSim(t: SimTrade, price: number, ts: number, reason: SimExit): SimTrade {
  t.exit = price;
  t.closedAt = ts;
  t.reason = reason;
  t.pnl = Number(simPnlAt(t, price).toFixed(2));
  t.r = t.risk > 0 ? t.pnl / t.risk : 0;
  return t;
}

/**
 * Feed one price range (a trade: lo = hi = price; a bar: its low / high) to the open sims of `symbol`.
 * A touch is enough: the target fills at its price, the stop at the worse of the stop and the print, minus the
 * slippage ticks. When one range covers both levels the stop is taken (conservative). Returns the sims it closed.
 */
export function simOnPrice(trades: SimTrade[], symbol: string, lo: number, hi: number, ts: number): SimTrade[] {
  const out: SimTrade[] = [];
  if (!(lo > 0) || !(hi > 0)) return out;
  for (const t of trades) {
    if (t.closedAt !== undefined || t.symbol !== symbol || ts < t.openedAt) continue;
    const long = t.side === 'long';
    t.best = long ? Math.max(t.best, hi) : Math.min(t.best, lo);
    t.worst = long ? Math.min(t.worst, lo) : Math.max(t.worst, hi);
    const slip = t.slipTicks * t.tick;
    if (long ? lo <= t.stop : hi >= t.stop) {
      const px = long ? Math.min(lo, t.stop) - slip : Math.max(hi, t.stop) + slip;
      out.push(closeSim(t, r12(px), ts, 'SL'));
    } else if (long ? hi >= t.target : lo <= t.target) {
      out.push(closeSim(t, t.target, ts, 'TP'));
    }
  }
  return out;
}

export interface SimStats {
  trades: number;
  wins: number;
  winRate: number;
  expectancyR: number;
  net: number;
  profitFactor: number;
  avgHoldMs: number;
}

export function simStats(closed: readonly SimTrade[]): SimStats {
  const c = closed.filter((t) => t.closedAt !== undefined && Number.isFinite(t.pnl));
  const n = c.length;
  const wins = c.filter((t) => (t.pnl ?? 0) > 0).length;
  const gw = c.reduce((a, t) => a + Math.max(0, t.pnl ?? 0), 0);
  const gl = c.reduce((a, t) => a + Math.max(0, -(t.pnl ?? 0)), 0);
  return {
    trades: n,
    wins,
    winRate: n ? wins / n : 0,
    expectancyR: n ? c.reduce((a, t) => a + (t.r ?? 0), 0) / n : 0,
    net: c.reduce((a, t) => a + (t.pnl ?? 0), 0),
    profitFactor: gl > 0 ? gw / gl : gw > 0 ? Infinity : 0,
    avgHoldMs: n ? c.reduce((a, t) => a + ((t.closedAt ?? t.openedAt) - t.openedAt), 0) / n : 0,
  };
}

// ── Prop-firm guard ──────────────────────────────────────────────────────────

export interface SimGuardCfg {
  /** 0 = off. */
  account: number;
  dailyLimit: number;
  maxDD: number;
}

export interface SimGuard {
  on: boolean;
  balance: number;
  /** Max-loss floor (trailing on the closed balance, locked at the starting balance). */
  floor: number;
  todayPnl: number;
  /** Open sims' loss at their stops. */
  openRisk: number;
  /** $ that can still be lost today / overall before a rule breaks (open risk already deducted). */
  roomToday: number;
  roomDD: number;
  room: number;
  block: boolean;
  warn: boolean;
  message?: string;
}

/** Can a new sim that loses `newRisk` at its stop be taken under the prop rules? */
export function simGuard(cfg: SimGuardCfg, trades: readonly SimTrade[], newRisk: number, now = Date.now()): SimGuard {
  const day = new Date(now).toDateString();
  const closed = trades.filter((t) => t.closedAt !== undefined).sort((a, b) => (a.closedAt ?? 0) - (b.closedAt ?? 0));
  let balance = cfg.account;
  let peak = cfg.account;
  for (const t of closed) {
    balance += t.pnl ?? 0;
    peak = Math.max(peak, balance);
  }
  const floor = cfg.maxDD > 0 ? Math.min(peak - cfg.maxDD, cfg.account) : -Infinity;
  const todayPnl = closed.filter((t) => new Date(t.closedAt!).toDateString() === day).reduce((a, t) => a + (t.pnl ?? 0), 0);
  const openRisk = trades.filter((t) => t.closedAt === undefined).reduce((a, t) => a + t.risk, 0);
  const roomToday = cfg.dailyLimit > 0 ? cfg.dailyLimit + todayPnl - openRisk : Infinity;
  const roomDD = cfg.maxDD > 0 ? balance - floor - openRisk : Infinity;
  const room = Math.min(roomToday, roomDD);
  const on = cfg.account > 0 && (cfg.dailyLimit > 0 || cfg.maxDD > 0);
  const block = on && newRisk > room + 1e-9;
  const warn = on && !block && Number.isFinite(room) && newRisk > room * 0.5;
  const which = roomToday <= roomDD ? 'daily loss limit' : 'max drawdown';
  const message = !on ? undefined : block ? `BLOCKED — a stop-out (${newRisk.toFixed(2)}) breaches the ${which}: only ${Math.max(0, room).toFixed(2)} left.` : warn ? `A stop-out uses ${Math.round((newRisk / room) * 100)}% of the ${which} room left (${room.toFixed(2)}).` : undefined;
  return { on, balance, floor, todayPnl, openRisk, roomToday, roomDD, room, block, warn, message };
}

/** Closed sims as CSV. */
export function simCsv(trades: readonly SimTrade[]): string {
  const head = 'opened,closed,symbol,feed,type,side,size,unit,entry,stop,target,exit,reason,pnl_usd,r,mfe_usd,mae_usd,hold_s';
  const rows = trades
    .filter((t) => t.closedAt !== undefined)
    .map((t) => {
      const { mfe, mae } = simExcursions(t);
      return [new Date(t.openedAt).toISOString(), new Date(t.closedAt!).toISOString(), t.symbol, t.feed, t.badge, t.side, t.size, t.unit, t.entry, t.stop, t.target, t.exit, t.reason, t.pnl?.toFixed(2), t.r?.toFixed(3), mfe.toFixed(2), mae.toFixed(2), Math.round((t.closedAt! - t.openedAt) / 1000)]
        .map((v) => {
          const s = String(v ?? '');
          return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        })
        .join(',');
    });
  return [head, ...rows].join('\n');
}
