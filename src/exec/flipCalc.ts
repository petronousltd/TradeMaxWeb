/**
 * Flip calculator math: turn a small balance into a goal (default $50 → $10,000) in ONE move by stacking positions
 * (a pyramid) on a signal's trade — entry, stop and target from the selected indicator (MSNR by default).
 *
 *  - Leg 0 opens at the entry; leg k adds when price has moved k × addEveryR × R in favour (R = entry → stop).
 *  - After each add the stop of the WHOLE position trails: to the previous leg's price ('prev'), to the entry ('be'),
 *    or stays ('none'). Each leg is sized so that leg alone risks riskPct % of the open equity at its fill (down to its
 *    stop), rounded down to the lot step and capped by the margin the open equity allows at the leverage.
 *  - Every fill pays the spread, slippage on both sides and the round-turn commission, in the account currency.
 *  - The goal is reached at the price where the open equity (all legs filled before it) equals the goal.
 *
 * simulateFlip() replays a plan on real candles (stop first when a candle reaches both, gap-aware), and flipJourney()
 * bootstraps the historical results into a compounding journey (several flips in a row) with the odds of reaching the
 * goal vs. busting. Pure; the window is src/ui/flipCalcMount.ts. Nothing is traded.
 */

export interface FlipBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface FlipAsset {
  /** Units per lot (forex 100,000; XAU 100; synthetic / crypto 1). */
  contractSize: number;
  /** Account currency per 1 unit of the quote currency. */
  quoteToAccount: number;
  lotStep: number;
  minQty: number;
  /** 0 = no maximum. */
  maxQty: number;
  leverage: number;
  /** Round-turn commission per lot (account currency). */
  commissionPerLot: number;
  /** Spread and slippage per side, in price. */
  spread: number;
  slippage: number;
}

export interface FlipParams {
  start: number;
  goal: number;
  /** Number of positions (1 = a single position). */
  legs: number;
  /** An add every this many R in favour. */
  addEveryR: number;
  /** % of the open equity each leg risks to its own stop. */
  riskPct: number;
  trail: 'prev' | 'be' | 'none';
  /** Exit: the signal's target, a fixed R, or the goal price (hold every leg until the goal is reached). */
  targetMode: 'signal' | 'r' | 'goal';
  targetR: number;
  /** Time exit after this many candles (0 = none). */
  maxHold: number;
  /** Break-even: once price is this many R in profit the stop moves to the entry (0 = off). */
  beAtR: number;
  /** Share of the balance a trade may use (%); the rest is a reserve the trade never touches. */
  allocPct: number;
}

export const FLIP_DEFAULTS: FlipParams = { start: 50, goal: 10_000, legs: 4, addEveryR: 1, riskPct: 50, trail: 'prev', targetMode: 'goal', targetR: 10, maxHold: 200, beAtR: 1, allocPct: 20 };
const allocOf = (p: FlipParams) => Math.min(100, Math.max(1, p.allocPct ?? 100)) / 100;

/** The stop after the break-even rule at `price` (never looser than `stop`). */
export function flipBreakEven(stop: number, entry: number, r: number, dir: 1 | -1, beAtR: number, price: number): number {
  if (!(beAtR > 0) || !(r > 0)) return stop;
  if ((price - (entry + dir * beAtR * r)) * dir < 0) return stop;
  return (entry - stop) * dir > 0 ? entry : stop;
}

export interface FlipSignal {
  i: number;
  dir: 1 | -1;
  entry: number;
  stop: number;
  /** The indicator's own target (undefined = none). */
  target?: number;
  label: string;
}

export interface FlipLeg {
  k: number;
  price: number;
  lots: number;
  /** Stop of the whole position once this leg is on. */
  stopAfter: number;
  /** Margin in use with this leg on (account currency). */
  margin: number;
  /** Open equity at this leg's fill (before its costs). */
  equityAtFill: number;
  /** Equity if the stop is hit with legs 0..k on. */
  equityIfStopped: number;
  note?: string;
}

export interface FlipPlan {
  dir: 1 | -1;
  entry: number;
  stop: number;
  /** R in price (entry → stop). */
  r: number;
  /** Where the position is closed (the target or the goal price); undefined when the goal cannot be reached. */
  exit?: number;
  legs: FlipLeg[];
  /** Equity at the exit with the legs filled before it. */
  finalEquity: number;
  multiple: number;
  /** Price where the open equity reaches the goal (all legs on), if it can. */
  goalPrice?: number;
  /** Move needed to the exit: in R and in %. */
  moveR: number;
  movePct: number;
  reachesGoal: boolean;
  /** Flips like this one in a row (compounding) to reach the goal; Infinity when it does not grow the balance. */
  flipsNeeded: number;
  costs: number;
  warnings: string[];
  /** The part of the balance the trade uses, and the reserve it never touches (base + reserve = the balance). */
  base: number;
  reserve: number;
}

const pvOf = (a: FlipAsset) => a.contractSize * a.quoteToAccount;
const floorStep = (q: number, step: number) => (step > 0 ? Math.floor(q / step + 1e-9) * step : q);
const costPerLot = (a: FlipAsset) => (a.spread + 2 * a.slippage) * pvOf(a) + a.commissionPerLot;

/** Open equity at price x with these legs on (costs included). */
export function flipEquityAt(start: number, legs: readonly Pick<FlipLeg, 'price' | 'lots'>[], dir: 1 | -1, a: FlipAsset, x: number): number {
  const pv = pvOf(a);
  let e = start;
  for (const L of legs) e += L.lots * ((x - L.price) * dir * pv) - L.lots * costPerLot(a);
  return e;
}

/**
 * The plan for a signal. Only allocPct % of the balance goes into the trade (sizing, margin and losses come from that
 * part); the reserve is added back to every equity figure.
 */
export function flipPlan(sig: Pick<FlipSignal, 'dir' | 'entry' | 'stop' | 'target'>, a: FlipAsset, p: FlipParams = FLIP_DEFAULTS): FlipPlan {
  const base = p.start * allocOf(p);
  const reserve = p.start - base;
  const core = planCore(sig, a, { ...p, start: base, goal: p.goal - reserve });
  const legs = core.legs.map((L) => ({ ...L, equityAtFill: L.equityAtFill + reserve, equityIfStopped: L.equityIfStopped + reserve }));
  const finalEquity = core.finalEquity + reserve;
  const multiple = p.start > 0 ? finalEquity / p.start : 1;
  return {
    ...core,
    legs,
    finalEquity,
    multiple,
    reachesGoal: finalEquity >= p.goal - 1e-9,
    flipsNeeded: multiple > 1 ? Math.max(1, Math.ceil(Math.log(p.goal / p.start) / Math.log(multiple) - 1e-9)) : Infinity,
    base,
    reserve,
  };
}

function planCore(sig: Pick<FlipSignal, 'dir' | 'entry' | 'stop' | 'target'>, a: FlipAsset, p: FlipParams): Omit<FlipPlan, 'base' | 'reserve'> {
  const d = sig.dir;
  const r = Math.abs(sig.entry - sig.stop);
  const warnings: string[] = [];
  const pv = pvOf(a);
  const empty = (why: string): Omit<FlipPlan, 'base' | 'reserve'> => ({ dir: d, entry: sig.entry, stop: sig.stop, r, legs: [], finalEquity: p.start, multiple: 1, moveR: 0, movePct: 0, reachesGoal: false, flipsNeeded: Infinity, costs: 0, warnings: [why] });
  if (!(r > 0) || !(pv > 0) || !(p.start > 0)) return empty('Entry and stop must differ, and the contract size and balance must be above 0.');
  if ((sig.stop - sig.entry) * d >= 0) return empty('The stop is on the wrong side of the entry.');

  // The exit before sizing: the signal's target / a fixed R; the goal mode exits where the equity reaches the goal.
  const fixedExit = p.targetMode === 'signal' ? sig.target : p.targetMode === 'r' ? sig.entry + d * p.targetR * r : undefined;
  if (p.targetMode === 'signal' && fixedExit === undefined) warnings.push('This signal has no target: using the goal price.');
  const beyondExit = (x: number) => fixedExit !== undefined && (x - fixedExit) * d >= 0;

  const legs: FlipLeg[] = [];
  const n = Math.max(1, Math.round(p.legs));
  let stopNow = sig.stop;
  for (let k = 0; k < n; k++) {
    const price = sig.entry + d * k * p.addEveryR * r;
    if (k > 0 && beyondExit(price)) {
      warnings.push(`Leg ${k + 1} would add at or beyond the exit: ${k} leg${k > 1 ? 's' : ''} used.`);
      break;
    }
    const stopAfter = k === 0 ? sig.stop : p.trail === 'prev' ? legs[legs.length - 1].price : p.trail === 'be' ? sig.entry : sig.stop;
    const equity = flipEquityAt(p.start, legs, d, a, price);
    if (!(equity > 0)) break;
    const dist = Math.abs(price - stopAfter);
    if (!(dist > 0)) {
      warnings.push(`Leg ${k + 1}: the trailed stop sits on its fill — raise "add every R".`);
      break;
    }
    const riskBudget = (p.riskPct / 100) * equity;
    let lots = riskBudget / (dist * pv + costPerLot(a));
    // Margin: every leg's notional at this price ÷ leverage must fit in the open equity.
    const used = legs.reduce((s, L) => s + L.lots, 0) * a.contractSize * price * a.quoteToAccount;
    const freeNotional = Math.max(0, equity * Math.max(1, a.leverage) - used);
    const maxByMargin = freeNotional / (a.contractSize * price * a.quoteToAccount);
    let note: string | undefined;
    if (lots > maxByMargin) {
      lots = maxByMargin;
      note = `capped by margin (${a.leverage}× leverage)`;
    }
    if (a.maxQty > 0 && lots > a.maxQty) {
      lots = a.maxQty;
      note = 'capped at the maximum size';
    }
    lots = floorStep(lots, a.lotStep);
    const minLot = Math.max(a.minQty, a.lotStep > 0 ? a.lotStep : 0);
    if (lots < minLot - 1e-12 || !(lots > 0)) {
      const tail = k === 0 ? '' : ' (stopped adding)';
      if (maxByMargin < minLot) {
        // Leverage that would let the equity carry the minimum lot on top of the legs already on.
        const need = (used + minLot * a.contractSize * price * a.quoteToAccount) / Math.max(1e-9, equity);
        warnings.push(`Leg ${k + 1}: the margin at ${a.leverage}× leverage does not cover the minimum lot (${minLot}) — it needs about ${Math.ceil(need)}× leverage or a bigger balance${tail}.`);
      } else warnings.push(`Leg ${k + 1}: ${p.riskPct}% risk of ${equity.toFixed(2)} is below the minimum lot (${minLot}) at this stop distance — raise the risk or the balance${tail}.`);
      break;
    }
    stopNow = stopAfter;
    const leg: FlipLeg = { k, price, lots, stopAfter, margin: 0, equityAtFill: equity, equityIfStopped: 0, note };
    legs.push(leg);
    leg.margin = (legs.reduce((s, L) => s + L.lots, 0) * a.contractSize * price * a.quoteToAccount) / Math.max(1, a.leverage);
    leg.equityIfStopped = Math.max(0, flipEquityAt(p.start, legs, d, a, stopAfter));
  }
  if (!legs.length) return { ...empty(warnings[warnings.length - 1] ?? 'No position fits.'), warnings };

  // Goal price with every leg on: start + Σ lots(x − P)·d·pv − costs = goal.
  const lotSum = legs.reduce((s, L) => s + L.lots, 0);
  const costs = legs.reduce((s, L) => s + L.lots * costPerLot(a), 0);
  const base = legs.reduce((s, L) => s + L.lots * L.price, 0);
  let goalPrice: number | undefined = (p.goal - p.start + costs) / (d * pv * lotSum) + base / lotSum;
  // Only valid beyond the last leg (before it, fewer legs are on).
  if ((goalPrice - legs[legs.length - 1].price) * d < 0) {
    goalPrice = undefined;
    for (let m = 1; m <= legs.length && goalPrice === undefined; m++) {
      const on = legs.slice(0, m);
      const ls = on.reduce((s, L) => s + L.lots, 0);
      const c = on.reduce((s, L) => s + L.lots * costPerLot(a), 0);
      const b = on.reduce((s, L) => s + L.lots * L.price, 0);
      const x = (p.goal - p.start + c) / (d * pv * ls) + b / ls;
      const next = legs[m]?.price;
      if ((x - on[m - 1].price) * d >= 0 && (next === undefined || (x - next) * d < 0)) goalPrice = x;
    }
  }
  if (goalPrice !== undefined && !(goalPrice > 0)) goalPrice = undefined;

  const exit = fixedExit ?? goalPrice;
  const onAtExit = exit === undefined ? legs : legs.filter((L) => (exit - L.price) * d > 0 || L.k === 0);
  const finalEquity = exit === undefined ? p.start : Math.max(0, flipEquityAt(p.start, onAtExit, d, a, exit));
  const multiple = finalEquity / p.start;
  if (exit === undefined) warnings.push('The goal price is out of reach (it would be at or below zero).');
  if (stopNow !== sig.stop && p.trail === 'none') warnings.push('The stop never moves: one reversal after the last add loses the whole stack.');
  return {
    dir: d,
    entry: sig.entry,
    stop: sig.stop,
    r,
    exit,
    legs,
    finalEquity,
    multiple,
    goalPrice,
    moveR: exit === undefined ? Infinity : ((exit - sig.entry) * d) / r,
    movePct: exit === undefined ? Infinity : (Math.abs(exit - sig.entry) / sig.entry) * 100,
    reachesGoal: finalEquity >= p.goal - 1e-9,
    flipsNeeded: multiple > 1 ? Math.max(1, Math.ceil(Math.log(p.goal / p.start) / Math.log(multiple) - 1e-9)) : Infinity,
    costs: onAtExit.reduce((s, L) => s + L.lots * costPerLot(a), 0),
    warnings,
  };
}

export interface FlipRun {
  equity: number;
  multiple: number;
  how: 'goal' | 'target' | 'stop' | 'time' | 'open' | 'bust';
  legsFilled: number;
  exitI?: number;
}

/**
 * The plan on real candles from bar i + 1 (leg 0 fills at the signal bar's close): each candle checks the stop first
 * (gap-aware), then fills the adds it reaches (and trails the stop; a candle that also reaches the new stop exits
 * there), then the exit. Time exit at a close after maxHold candles; 'open' when the bars run out.
 */
export function simulateFlip(plan: FlipPlan, bars: readonly FlipBar[], i: number, a: FlipAsset, p: FlipParams = FLIP_DEFAULTS): FlipRun {
  const d = plan.dir;
  const base = plan.base ?? p.start;
  const reserve = plan.reserve ?? 0;
  const total = base + reserve;
  if (!plan.legs.length) return { equity: total, multiple: 1, how: 'open', legsFilled: 0 };
  let filled = 1;
  let stop = plan.legs[0].stopAfter;
  // The trade can lose its own part at most; the reserve stays.
  const eq = (x: number) => reserve + Math.max(0, flipEquityAt(base, plan.legs.slice(0, filled), d, a, x));
  const done = (x: number, how: FlipRun['how'], k: number): FlipRun => {
    const e = eq(x);
    return { equity: e, multiple: e / total, how: e - reserve <= 0 ? 'bust' : how, legsFilled: filled, exitI: k };
  };
  const last = p.maxHold > 0 ? Math.min(bars.length - 1, i + p.maxHold) : bars.length - 1;
  for (let k = i + 1; k <= last; k++) {
    const b = bars[k];
    if (d === 1 ? b.l <= stop : b.h >= stop) return done(d === 1 ? Math.min(b.o, stop) : Math.max(b.o, stop), 'stop', k);
    while (filled < plan.legs.length && (d === 1 ? b.h >= plan.legs[filled].price : b.l <= plan.legs[filled].price)) {
      stop = plan.legs[filled].stopAfter;
      filled++;
      if (d === 1 ? b.l <= stop : b.h >= stop) return done(stop, 'stop', k);
    }
    if (plan.exit !== undefined && (d === 1 ? b.h >= plan.exit : b.l <= plan.exit)) return done(plan.exit, plan.reachesGoal ? 'goal' : 'target', k);
    if (eq(b.c) >= p.goal) return done(b.c, 'goal', k);
    // Break-even from the next candle on (which side of the candle came first is unknown).
    stop = flipBreakEven(stop, plan.entry, plan.r, d, p.beAtR ?? 0, d === 1 ? b.h : b.l);
  }
  if (p.maxHold > 0 && i + p.maxHold <= bars.length - 1) return done(bars[i + p.maxHold].c, 'time', i + p.maxHold);
  const e = bars.length > i ? eq(bars[bars.length - 1].c) : total;
  return { equity: e, multiple: e / total, how: 'open', legsFilled: filled };
}

export interface FlipJourney {
  /** Share of journeys that reached the goal / went below the smallest tradeable balance / ran out of flips. */
  pGoal: number;
  pBust: number;
  pStuck: number;
  medianFlips?: number;
  /** A few sample equity paths (for the chart). */
  paths: number[][];
}

/** Small seeded RNG (mulberry32) so the journey is the same every time for the same inputs. */
export function flipRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Compounding journey: start at `start`, take flips one after another, each one's multiple drawn from the historical
 * flips (bootstrap); stop at the goal, below `minBalance` (bust: the smallest position no longer fits) or after
 * `maxFlips`. The multiples scale with the balance (min-lot rounding ignored).
 */
export function flipJourney(multiples: readonly number[], start: number, goal: number, minBalance: number, o: { runs?: number; maxFlips?: number; seed?: number; paths?: number } = {}): FlipJourney {
  const runs = o.runs ?? 4000;
  const maxFlips = o.maxFlips ?? 100;
  const keep = o.paths ?? 12;
  if (!multiples.length) return { pGoal: 0, pBust: 0, pStuck: 1, paths: [] };
  const rnd = flipRng(o.seed ?? 7);
  let goalN = 0, bustN = 0;
  const flips: number[] = [];
  const paths: number[][] = [];
  for (let r = 0; r < runs; r++) {
    let e = start;
    const path = [e];
    let k = 0;
    for (; k < maxFlips && e < goal && e >= minBalance; k++) {
      e *= multiples[Math.floor(rnd() * multiples.length)];
      if (r < keep) path.push(e);
    }
    if (e >= goal) {
      goalN++;
      flips.push(k);
    } else if (e < minBalance) bustN++;
    if (r < keep) paths.push(path);
  }
  flips.sort((u, v) => u - v);
  return { pGoal: goalN / runs, pBust: bustN / runs, pStuck: (runs - goalN - bustN) / runs, medianFlips: flips.length ? flips[Math.floor(flips.length / 2)] : undefined, paths };
}

/** Smallest balance that can open the first leg of this plan's shape (min lot at the stop distance and the margin). */
export function flipMinBalance(sig: Pick<FlipSignal, 'entry' | 'stop'>, a: FlipAsset, p: FlipParams): number {
  const q = Math.max(a.minQty, a.lotStep);
  const lossAtStop = q * (Math.abs(sig.entry - sig.stop) * pvOf(a) + costPerLot(a));
  const margin = (q * a.contractSize * sig.entry * a.quoteToAccount) / Math.max(1, a.leverage);
  // The trade's part (allocPct % of the balance) must carry it.
  return Math.max(lossAtStop / Math.max(1e-9, p.riskPct / 100), margin) / allocOf(p);
}
