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

/** TP / SL; BE = the stop moved to break-even was hit; TS = the trailing stop was hit; TP1 = the partial take-profit; manual = closed by hand. */
export type SimExit = 'TP' | 'SL' | 'manual' | 'BE' | 'TS' | 'TP1';
/** How a sim enters: at market now, or a pending limit / stop order that fills when the price touches it. */
export type SimOrder = 'market' | 'limit' | 'stop';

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
  // ── Pro features (all optional so older saved sims still load) ──
  /** A pending limit / stop entry not filled yet: no P&L; it is cancelled, not closed. */
  pending?: boolean;
  order?: SimOrder;
  placedAt?: number;
  /** The stop when the sim filled and its $ loss: the 1R that R multiples, break-even and partials use. */
  stop0?: number;
  risk0?: number;
  /** Management: stop to break-even at +beR R; trail the stop trailTicks behind the best price; take partPct % off at +partR R (0 / undefined = off). */
  beR?: number;
  trailTicks?: number;
  partR?: number;
  partPct?: number;
  beDone?: boolean;
  partDone?: boolean;
  /** Who moved the stop last (sets the exit reason: BE / TS / SL). */
  stopTag?: 'be' | 'trail' | 'manual';
  /** A partial close points at the sim it came from. */
  parent?: string;
}

const gOf = (t: Pick<SimTrade, 'side'>) => (t.side === 'long' ? 1 : -1);

/** $ lost if the stop fills at `stop` (stop slippage included); negative = profit locked in. */
export function simRiskAt(t: Pick<SimTrade, 'side' | 'entry' | 'size' | 'pv' | 'fees' | 'slipTicks' | 'tick'>, stop: number): number {
  return r12(-simPnlAt(t, stop - gOf(t) * t.slipTicks * t.tick));
}

/** Which pending order an entry at `entry` is, with the market at `last`: a buy below the price is a limit, above it a stop. */
export function simOrderFor(side: SimSide, entry: number, last: number | undefined, tick: number): SimOrder {
  if (last === undefined || !(last > 0) || Math.abs(entry - last) < Math.max(tick, 1e-12) * 0.5) return 'market';
  return (side === 'long') === entry < last ? 'limit' : 'stop';
}

/**
 * Drag a level of a sim to `price` (snapped to the tick). A filled sim keeps its entry; a pending order (or a plan)
 * moves its whole bracket when the entry moves. A stop / target that would sit on the wrong side of the market (or of
 * the entry, for a pending order) is refused. The stop's $ loss (risk) follows the stop.
 */
export function simMove(t: SimTrade, which: 'entry' | 'stop' | 'target', price: number, last?: number): { ok: boolean; error?: string } {
  const p = roundToTick(price, t.tick);
  if (!(p > 0)) return { ok: false, error: 'Price must be above zero.' };
  const g = gOf(t);
  const side = t.side === 'long' ? 'buy' : 'sell';
  const ref = t.pending || last === undefined ? t.entry : last;
  if (which === 'entry') {
    if (!t.pending) return { ok: false, error: 'Filled: the entry cannot move (drag the stop or the target).' };
    const d = r12(p - t.entry);
    t.entry = p;
    t.stop = r12(t.stop + d);
    t.target = r12(t.target + d);
    t.best = t.worst = p;
    if (!(t.stop > 0)) return { ok: false, error: 'The stop would go below zero.' };
    t.order = simOrderFor(t.side, p, last, t.tick);
  } else if (which === 'stop') {
    if (g * (ref - p) <= 0) return { ok: false, error: `A ${side}'s stop must sit ${g > 0 ? 'below' : 'above'} ${t.pending ? 'the entry' : 'the price'}.` };
    t.stop = p;
    if (!t.pending) t.stopTag = 'manual';
  } else {
    if (g * (p - ref) <= 0) return { ok: false, error: `A ${side}'s target must sit ${g > 0 ? 'above' : 'below'} ${t.pending ? 'the entry' : 'the price'}.` };
    t.target = p;
  }
  t.risk = simRiskAt(t, t.stop);
  if (t.pending) {
    t.risk0 = t.risk;
    t.stop0 = t.stop;
  }
  return { ok: true };
}

/** Break-even after fees for a filled sim, rounded outward to the tick (the stop there loses nothing). */
export function simBreakeven(t: Pick<SimTrade, 'side' | 'entry' | 'size' | 'pv' | 'fees' | 'slipTicks' | 'tick'>): number {
  const g = gOf(t);
  const k = t.size * t.pv;
  const raw = t.entry + g * ((k > 0 ? t.fees / k : 0) + t.slipTicks * t.tick);
  return t.tick > 0 ? r12((g > 0 ? Math.ceil(raw / t.tick - 1e-9) : Math.floor(raw / t.tick + 1e-9)) * t.tick) : raw;
}

/** Move the stop of a filled sim to break-even (refused while the price is not past it). */
export function simToBreakeven(t: SimTrade, last: number): { ok: boolean; error?: string } {
  if (t.pending) return { ok: false, error: 'Not filled yet.' };
  const be = simBreakeven(t);
  if (gOf(t) * (last - be) <= 0) return { ok: false, error: 'The price is not past break-even yet.' };
  t.stop = be;
  t.stopTag = 'be';
  t.beDone = true;
  t.risk = simRiskAt(t, be);
  return { ok: true };
}

/**
 * Close `frac` (0–1) of a filled sim at `price`: returns the closed part as its own sim (fees and risk split
 * pro rata) and shrinks the open one. `frac` ≥ 1 (or a part too small) closes the whole sim.
 */
export function simPartial(t: SimTrade, frac: number, price: number, ts: number, reason: SimExit = 'manual'): SimTrade {
  const part = r12(t.size * Math.min(1, Math.max(0, frac)));
  if (!(part > 0) || !(t.size - part > 1e-12)) return closeSim(t, price, ts, reason);
  const f = part / t.size;
  const child: SimTrade = { ...t, id: `${t.id}.${Math.round(ts % 1e6).toString(36)}`, size: part, fees: r12(t.fees * f), risk: r12(t.risk * f), risk0: r12((t.risk0 ?? t.risk) * f), parent: t.id };
  t.size = r12(t.size - part);
  t.fees = r12(t.fees - child.fees);
  t.risk = r12(t.risk - child.risk);
  t.risk0 = r12((t.risk0 ?? t.risk) - (child.risk0 ?? 0));
  return closeSim(child, price, ts, reason);
}

export interface SimEvent {
  kind: 'fill' | 'be' | 'trail' | 'part' | 'close';
  trade: SimTrade;
  /** For 'trail': the first move of this sim's trailing stop. */
  first?: boolean;
}

/**
 * Feed one price range to the sims of `symbol` (a print: lo = hi = price; a bar: its low / high) and run the
 * book: pending orders fill on a touch (limits at their price — never better, as a print stream passes through it — stops at the worse of the order and the print, plus
 * slippage), filled sims stop out / take profit (as simOnPrice), the partial take-profit fires at +partR, and the
 * break-even / trailing stop rules move the stop (after the exit checks, so a print never exits on a stop it moved
 * itself). Closed partials are appended to `trades`. Returns what happened, in order.
 */
export function simStep(trades: SimTrade[], symbol: string, lo: number, hi: number, ts: number): SimEvent[] {
  const ev: SimEvent[] = [];
  if (!(lo > 0) || !(hi > 0)) return ev;
  for (const t of trades.slice()) {
    if (t.closedAt !== undefined || t.symbol !== symbol || ts < (t.placedAt ?? t.openedAt)) continue;
    const long = t.side === 'long';
    const g = long ? 1 : -1;
    const slip = t.slipTicks * t.tick;
    if (t.pending) {
      const lim = t.order !== 'stop';
      const hit = lim ? (long ? lo <= t.entry : hi >= t.entry) : long ? hi >= t.entry : lo <= t.entry;
      if (!hit) continue;
      const px = lim ? t.entry : long ? Math.max(t.entry, lo) + slip : Math.min(t.entry, hi) - slip;
      t.entry = roundToTick(px, t.tick);
      t.pending = false;
      t.openedAt = ts;
      t.best = t.worst = t.entry;
      t.risk = t.risk0 = simRiskAt(t, t.stop);
      t.stop0 = t.stop;
      ev.push({ kind: 'fill', trade: t });
    }
    t.best = long ? Math.max(t.best, hi) : Math.min(t.best, lo);
    t.worst = long ? Math.min(t.worst, lo) : Math.max(t.worst, hi);
    if (long ? lo <= t.stop : hi >= t.stop) {
      const px = long ? Math.min(lo, t.stop) - slip : Math.max(hi, t.stop) + slip;
      ev.push({ kind: 'close', trade: closeSim(t, r12(px), ts, t.stopTag === 'trail' ? 'TS' : t.stopTag === 'be' ? 'BE' : 'SL') });
      continue;
    }
    if (long ? hi >= t.target : lo <= t.target) {
      ev.push({ kind: 'close', trade: closeSim(t, t.target, ts, 'TP') });
      continue;
    }
    const rDist = Math.abs(t.entry - (t.stop0 ?? t.stop));
    const fav = (t.best - t.entry) * g;
    if (rDist > 0 && (t.partPct ?? 0) > 0 && (t.partR ?? 0) > 0 && !t.partDone) {
      const at = r12(t.entry + g * (t.partR ?? 0) * rDist);
      if (g * (t.target - at) > 0 && (long ? hi >= at : lo <= at)) {
        t.partDone = true;
        const part = simPartial(t, (t.partPct ?? 0) / 100, at, ts, 'TP1');
        if (part !== t) trades.push(part);
        ev.push({ kind: 'part', trade: part });
        if (part === t) continue;
      }
    }
    if (rDist > 0 && (t.beR ?? 0) > 0 && !t.beDone && fav >= (t.beR ?? 0) * rDist) {
      const be = simBreakeven(t);
      t.beDone = true;
      if (g * (be - t.stop) > 0 && g * ((long ? hi : lo) - be) > 0) {
        t.stop = be;
        t.stopTag = 'be';
        t.risk = simRiskAt(t, be);
        ev.push({ kind: 'be', trade: t });
      }
    }
    if ((t.trailTicks ?? 0) > 0 && fav >= (t.trailTicks ?? 0) * t.tick) {
      const cand = roundToTick(t.best - g * (t.trailTicks ?? 0) * t.tick, t.tick);
      if (g * (cand - t.stop) > 0 && g * (cand - t.entry) >= 0) {
        const first = t.stopTag !== 'trail';
        t.stop = cand;
        t.stopTag = 'trail';
        t.risk = simRiskAt(t, cand);
        ev.push({ kind: 'trail', trade: t, first });
      }
    }
  }
  return ev;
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
  const r1 = t.risk0 ?? t.risk;
  t.r = r1 > 0 ? t.pnl / r1 : 0;
  t.pending = false;
  return t;
}

/**
 * Feed one price range (a trade: lo = hi = price; a bar: its low / high) to the open sims of `symbol`.
 * A touch is enough: the target fills at its price, the stop at the worse of the stop and the print, minus the
 * slippage ticks. When one range covers both levels the stop is taken (conservative). Returns the sims it closed.
 */
export function simOnPrice(trades: SimTrade[], symbol: string, lo: number, hi: number, ts: number): SimTrade[] {
  return simStep(trades, symbol, lo, hi, ts)
    .filter((e) => e.kind === 'close' || e.kind === 'part')
    .map((e) => e.trade);
}

export interface SimStats {
  trades: number;
  wins: number;
  winRate: number;
  expectancyR: number;
  net: number;
  profitFactor: number;
  avgHoldMs: number;
  avgWin: number;
  avgLoss: number;
  best: number;
  worst: number;
  /** Deepest fall of the closed-trade equity from its peak, $ (≤ 0). */
  maxDD: number;
  /** Current run: +n wins / −n losses in a row. */
  streak: number;
  maxWinStreak: number;
  maxLossStreak: number;
  /** Closed-trade equity after each sim, in close order. */
  equity: number[];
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
    ...runStats(c),
  };
}

function runStats(c: readonly SimTrade[]) {
  const s = c.slice().sort((a, b) => (a.closedAt ?? 0) - (b.closedAt ?? 0));
  const w = s.filter((t) => (t.pnl ?? 0) > 0).map((t) => t.pnl ?? 0);
  const l = s.filter((t) => (t.pnl ?? 0) <= 0).map((t) => t.pnl ?? 0);
  let eq = 0;
  let peak = 0;
  let maxDD = 0;
  let streak = 0;
  let maxWinStreak = 0;
  let maxLossStreak = 0;
  const equity: number[] = [];
  for (const t of s) {
    const p = t.pnl ?? 0;
    eq = r12(eq + p);
    equity.push(eq);
    peak = Math.max(peak, eq);
    maxDD = Math.min(maxDD, eq - peak);
    streak = p > 0 ? (streak > 0 ? streak + 1 : 1) : streak < 0 ? streak - 1 : -1;
    maxWinStreak = Math.max(maxWinStreak, streak);
    maxLossStreak = Math.max(maxLossStreak, -streak);
  }
  const avg = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
  return { avgWin: avg(w), avgLoss: avg(l), best: s.length ? Math.max(...s.map((t) => t.pnl ?? 0)) : 0, worst: s.length ? Math.min(...s.map((t) => t.pnl ?? 0)) : 0, maxDD: r12(maxDD), streak, maxWinStreak, maxLossStreak, equity };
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
  // A stop moved past the entry locks profit in: it adds no risk.
  const openRisk = trades.filter((t) => t.closedAt === undefined).reduce((a, t) => a + Math.max(0, t.risk), 0);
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
