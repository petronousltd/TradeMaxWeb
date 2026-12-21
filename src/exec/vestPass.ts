/**
 * Vest Pass (Trade tab → 🎯 Vest Pass): plan, guard and size Vest Capital accounts (vestmarkets.com) on live Vest prices.
 *
 * Vest Capital rules modelled (src/report/propFirms.json, vest-markets, checked 2026-11-27):
 *  - 1-Step (Customizer): profit target 5 / 10 / 15 / 20 %, STATIC max drawdown 6 / 7 / 8 % of the starting size.
 *    The floor (size − drawdown) is checked against EQUITY, open P&L included, in real time; touching it closes the
 *    account for good. No hard daily loss limit (an optional soft personal limit, reset 6:00 PM New York).
 *  - Instant: no target; the drawdown equals the one-time payment (≈ 2 %); same static equity floor.
 *
 *  vestPlan      risk per trade = room to the floor ÷ N (capped by the soft daily room ÷ 2) → quantity at an ATR stop
 *                from the live Vest candles, leverage check, the price that would breach the floor, wins to the target.
 *  vestPassOdds  Monte Carlo pass / fail odds from your own Sim trades' R results (or a win-rate / reward:risk model).
 *  vestGuard     live rule guard: equity vs floor, soft daily limit, daily profit lock, target reached, news window.
 *  vestTwinPlan  one signal on two (or more) accounts, same direction, each sized to its own room.
 *  vestHedgePlan two evaluation accounts, one long and one short on the same market, each take-profit at the other's
 *                stop (the "hedge pair"): the price levels, the move needed, what each account ends with, the cost.
 *
 * Vest's own Prop Trading Terms (next.vestmarkets.com/prop-terms-of-service) allow offsetting positions across your
 * accounts ("Such hedging, without more, is not a Prohibited Use") but prohibit hedging that exploits the Program's
 * economic structure, eliminates aggregate exposure through such exploitation or shifts losses to Vest, and Vest
 * bans self-matching (your orders filling against each other). Vest decides where that line is: vestHedgePlan shows
 * the clause, refuses funded / Instant accounts (there a hedge only moves the loss onto Vest) and refuses a pair
 * whose loser would breach before the winner passes. Planning only — nothing here can place an order on Vest.
 */

export type VestType = '1-step' | 'instant';
export const VEST_SIZES = [500, 1000, 2500, 5000, 10000, 25000, 50000, 100000] as const;
export const VEST_TARGETS = [5, 10, 15, 20] as const;
export const VEST_DDS = [6, 7, 8] as const;

export interface VestOpenPos {
  side: 'long' | 'short';
  qty: number;
  entry: number;
}

export interface VestAcct {
  id: string;
  name: string;
  type: VestType;
  size: number;
  /** % of size; ignored on Instant. */
  targetPct: number;
  /** % of size. */
  ddPct: number;
  /** Closed balance now (what Vest shows without open trades). */
  balance: number;
  /** Optional open position: its P&L is marked on the live Vest price (Vest checks equity). */
  pos?: VestOpenPos;
  /** Balance at the start of today's Vest day (6 PM New York reset) and that day's key. */
  dayStart: number;
  dayKey: string;
  /** Your own soft daily loss limit, % of size (0 = off). */
  softDailyPct: number;
  /** Stop for the day after this much profit, % of size (0 = off). */
  dayGoalPct: number;
  /** Passed and live (funded): its profit is paid out by Vest. */
  funded?: boolean;
}

export interface VestRules {
  target: number;
  maxDD: number;
  floor: number;
  /** Balance that passes (Infinity on Instant: no target). */
  goal: number;
}

const fin = (x: number, d = 0) => (Number.isFinite(x) ? x : d);

export function vestRules(a: Pick<VestAcct, 'type' | 'size' | 'targetPct' | 'ddPct'>): VestRules {
  const maxDD = (a.size * a.ddPct) / 100;
  const target = a.type === 'instant' ? 0 : (a.size * a.targetPct) / 100;
  return { target, maxDD, floor: a.size - maxDD, goal: a.type === 'instant' ? Infinity : a.size + target };
}

/** Vest's trading day: it resets at 6:00 PM New York, so 18:00 NY = the start of the next day's key. */
export function vestDayKey(now = Date.now()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now + 6 * 3_600_000));
}

/** A new Vest day: today's start balance becomes the current closed balance. */
export function rollDay(a: VestAcct, now = Date.now()): VestAcct {
  const k = vestDayKey(now);
  return a.dayKey === k ? a : { ...a, dayKey: k, dayStart: a.balance };
}

export function openPnl(pos: VestOpenPos | undefined, price: number): number {
  if (!pos || !(pos.qty > 0) || !Number.isFinite(price) || !Number.isFinite(pos.entry)) return 0;
  return (pos.side === 'long' ? price - pos.entry : pos.entry - price) * pos.qty;
}

export function vestEquity(a: VestAcct, price: number): number {
  return a.balance + openPnl(a.pos, price);
}

/** Simple ATR (mean true range) of the last `n` candles. */
export function atrOf(bars: ReadonlyArray<{ h: number; l: number; c: number }>, n = 14): number {
  if (bars.length < 2) return NaN;
  const from = Math.max(1, bars.length - n);
  let s = 0;
  let k = 0;
  for (let i = from; i < bars.length; i++) {
    const b = bars[i];
    const pc = bars[i - 1].c;
    s += Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc));
    k++;
  }
  return k ? s / k : NaN;
}

export const floorTo = (x: number, step: number) => (step > 0 ? Number((Math.floor(x / step + 1e-9) * step).toPrecision(12)) : x);

// ── Planner ──
export interface VestPlanInput {
  acct: VestAcct;
  price: number;
  atr: number;
  /** Stop = stopAtr × ATR. */
  stopAtr: number;
  /** Reward : risk of the target. */
  rr: number;
  /** Risk = room ÷ divisor (3–15). */
  divisor: number;
  /** Quantity step of the market (units). */
  step: number;
  /** Vest's leverage cap for the market (funded accounts: gold 25×, stocks 5×, FX 100×). */
  maxLev: number;
  /** Fee % per side of notional. */
  feePct: number;
  side: 'long' | 'short';
  now?: number;
}

export interface VestPlan {
  equity: number;
  room: number;
  roomPct: number;
  toTarget: number;
  risk: number;
  stopDist: number;
  stop: number;
  target: number;
  qty: number;
  /** $ lost at the stop / won at the target with this quantity (fees included). */
  lossAtStop: number;
  winAtTarget: number;
  notional: number;
  leverage: number;
  /** Quantity cut by the leverage cap. */
  levCapped: boolean;
  /** Price at which equity would touch the floor with this position (on top of any open one). */
  breachPrice: number;
  winsToTarget: number;
  /** Straight losses (risk shrinking each time) the account survives at this stop. */
  lossesToFail: number;
  error?: string;
}

export function vestPlan(x: VestPlanInput): VestPlan {
  const acct = rollDay(x.acct, x.now);
  const R = vestRules(acct);
  const equity = vestEquity(acct, x.price);
  const room = equity - R.floor;
  const toTarget = Number.isFinite(R.goal) ? R.goal - equity : Infinity;
  const div = Math.max(3, Math.min(15, Math.round(fin(x.divisor, 5))));
  let risk = Math.max(0, room) / div;
  if (acct.softDailyPct > 0) {
    const dayRoom = (acct.size * acct.softDailyPct) / 100 + (equity - acct.dayStart);
    risk = Math.min(risk, Math.max(0, dayRoom) / 2);
  }
  // No point risking more than the target needs at the chosen R:R (plus a little for fees).
  if (Number.isFinite(toTarget) && toTarget > 0 && x.rr > 0) risk = Math.min(risk, (toTarget / x.rr) * 1.05);
  const g = x.side === 'long' ? 1 : -1;
  const stopDist = Math.max(0, fin(x.stopAtr, 1.5) * fin(x.atr));
  const stop = x.price - g * stopDist;
  const target = x.price + g * stopDist * Math.max(0, x.rr);
  const fee = Math.max(0, fin(x.feePct)) / 100;
  const out: VestPlan = { equity, room, roomPct: R.maxDD > 0 ? room / R.maxDD : 0, toTarget, risk, stopDist, stop, target, qty: 0, lossAtStop: 0, winAtTarget: 0, notional: 0, leverage: 0, levCapped: false, breachPrice: NaN, winsToTarget: Infinity, lossesToFail: 0 };
  if (!(x.price > 0)) return { ...out, error: 'No live Vest price yet.' };
  if (room <= 0) return { ...out, error: 'Equity is at or below the drawdown floor: the account is breached.' };
  if (Number.isFinite(toTarget) && toTarget <= 0) return { ...out, winsToTarget: 0, error: 'Target reached: no new trade needed.' };
  if (!(stopDist > 0)) return { ...out, error: 'No ATR yet (waiting for Vest candles).' };
  // Per unit: the stop move + fees on entry and exit (taken on notional).
  const perUnit = stopDist + fee * (x.price + stop);
  let qty = floorTo(risk / perUnit, x.step);
  const levCap = x.maxLev > 0 ? floorTo((equity * x.maxLev) / x.price, x.step) : Infinity;
  const levCapped = qty > levCap;
  if (levCapped) qty = levCap;
  if (!(qty > 0)) return { ...out, error: `One step (${x.step}) already risks $${(x.step * perUnit).toFixed(2)}, more than the $${risk.toFixed(2)} budget. Use a tighter stop or a market with a smaller step.` };
  const lossAtStop = qty * perUnit;
  const winAtTarget = qty * (stopDist * x.rr - fee * (x.price + target));
  const notional = qty * x.price;
  // Equity hits the floor when the open P&L of both positions = −room at price P (linear in P).
  const posQ = acct.pos && acct.pos.qty > 0 ? (acct.pos.side === 'long' ? 1 : -1) * acct.pos.qty : 0;
  const netQ = posQ + g * qty;
  const breachPrice = netQ !== 0 ? x.price - room / netQ : NaN;
  // Losses: each one shrinks the room by the risk taken; the next risk is room ÷ N again (same stop).
  let r = room;
  let losses = 0;
  while (losses < 50) {
    const q = floorTo(Math.min(r / div / perUnit, levCap), x.step);
    if (!(q > 0) || q * perUnit >= r) break;
    r -= q * perUnit;
    losses++;
  }
  const winsToTarget = Number.isFinite(toTarget) ? (winAtTarget > 0 ? Math.ceil(toTarget / winAtTarget - 1e-9) : Infinity) : Infinity;
  return { ...out, qty, lossAtStop, winAtTarget, notional, leverage: notional / equity, levCapped, breachPrice, winsToTarget, lossesToFail: losses };
}

// ── Pass odds ──
export interface VestOddsInput {
  acct: VestAcct;
  /** Trade results in R (from Sim trades). With fewer than `minTrades`, the win-rate model is used. */
  rs: readonly number[];
  winRate: number;
  rr: number;
  divisor: number;
  /** Trades per attempt before it counts as unfinished. */
  maxTrades?: number;
  paths?: number;
  seed?: number;
  minTrades?: number;
}

export interface VestOdds {
  pass: number;
  fail: number;
  unfinished: number;
  /** Median trades to pass (passing paths only). */
  medTrades: number;
  source: 'sim' | 'model';
  n: number;
  expectancyR: number;
}

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

export function vestPassOdds(x: VestOddsInput): VestOdds {
  const R = vestRules(x.acct);
  const minT = x.minTrades ?? 10;
  const sim = x.rs.filter(Number.isFinite);
  const useSim = sim.length >= minT;
  const wr = Math.min(1, Math.max(0, fin(x.winRate, 0.5)));
  const rr = Math.max(0, fin(x.rr, 2));
  const draw = useSim ? (u: number) => sim[Math.min(sim.length - 1, Math.floor(u * sim.length))] : (u: number) => (u < wr ? rr : -1);
  const expectancyR = useSim ? sim.reduce((a, b) => a + b, 0) / sim.length : wr * rr - (1 - wr);
  const div = Math.max(3, Math.min(15, Math.round(fin(x.divisor, 5))));
  const paths = x.paths ?? 2000;
  const maxT = x.maxTrades ?? 200;
  const rand = rng(x.seed ?? 7);
  // Instant accounts have no target: "pass" = +10 % of the size (a payout-sized gain) for the odds.
  const goal = Number.isFinite(R.goal) ? R.goal : x.acct.size * 1.1;
  let pass = 0;
  let fail = 0;
  const tr: number[] = [];
  for (let p = 0; p < paths; p++) {
    let eq = x.acct.balance;
    let outcome = 0;
    let k = 0;
    while (k < maxT) {
      const room = eq - R.floor;
      if (room <= 1e-9) {
        outcome = -1;
        break;
      }
      if (eq >= goal) {
        outcome = 1;
        break;
      }
      let risk = room / div;
      if (rr > 0) risk = Math.min(risk, ((goal - eq) / rr) * 1.05);
      eq += draw(rand()) * risk;
      k++;
      if (eq - R.floor <= 1e-9) {
        outcome = -1;
        break;
      }
      if (eq >= goal) {
        outcome = 1;
        break;
      }
    }
    if (outcome > 0) {
      pass++;
      tr.push(k);
    } else if (outcome < 0) fail++;
  }
  tr.sort((a, b) => a - b);
  return { pass: pass / paths, fail: fail / paths, unfinished: (paths - pass - fail) / paths, medTrades: tr.length ? tr[tr.length >> 1] : NaN, source: useSim ? 'sim' : 'model', n: sim.length, expectancyR };
}

// ── Guard ──
export type GuardLevel = 'good' | 'watch' | 'danger' | 'locked' | 'breached' | 'passed';

export interface VestGuardInput {
  acct: VestAcct;
  price: number;
  /** $ the next trade loses at its stop (0 = only the state, no trade check). */
  newRisk: number;
  /** News times (ms) and the ± window in minutes. */
  news: readonly number[];
  newsMin: number;
  /** Block new trades inside the news window (else warn only). */
  newsBlock: boolean;
  now?: number;
}

export interface VestGuard {
  level: GuardLevel;
  equity: number;
  room: number;
  roomPct: number;
  todayPnl: number;
  /** New trades not allowed. */
  block: boolean;
  messages: string[];
}

export function vestGuard(x: VestGuardInput): VestGuard {
  const now = x.now ?? Date.now();
  const a = rollDay(x.acct, now);
  const R = vestRules(a);
  const equity = vestEquity(a, x.price);
  const room = equity - R.floor;
  const roomPct = R.maxDD > 0 ? room / R.maxDD : 0;
  const todayPnl = equity - a.dayStart;
  const msgs: string[] = [];
  let level: GuardLevel = roomPct > 0.5 ? 'good' : roomPct > 0.25 ? 'watch' : 'danger';
  let block = false;
  if (room <= 0) {
    return { level: 'breached', equity, room, roomPct, todayPnl, block: true, messages: [`Equity ${equity.toFixed(2)} is at or below the floor ${R.floor.toFixed(2)}: Vest closes the account at this level.`] };
  }
  if (equity >= R.goal) {
    level = 'passed';
    block = true;
    msgs.push(`Target reached (${equity.toFixed(2)} ≥ ${R.goal.toFixed(2)}): stop trading and close open positions so the pass is locked in.`);
  }
  if (a.softDailyPct > 0 && todayPnl <= -(a.size * a.softDailyPct) / 100) {
    if (level !== 'passed') level = 'locked';
    block = true;
    msgs.push(`Your daily loss limit (${a.softDailyPct}% = ${((a.size * a.softDailyPct) / 100).toFixed(2)}) is hit: done until the 6 PM New York reset.`);
  }
  if (a.dayGoalPct > 0 && todayPnl >= (a.size * a.dayGoalPct) / 100 && level !== 'passed') {
    level = 'locked';
    block = true;
    msgs.push(`Today's profit goal (${a.dayGoalPct}%) is reached: locked until the 6 PM New York reset.`);
  }
  if (x.newRisk > 0 && x.newRisk >= room) {
    block = true;
    msgs.push(`A stop-out on the next trade (${x.newRisk.toFixed(2)}) would breach the floor: only ${room.toFixed(2)} of room left.`);
  } else if (x.newRisk > 0 && x.newRisk > room * 0.34) {
    msgs.push(`The next trade risks ${Math.round((x.newRisk / room) * 100)}% of the room left: consider a smaller size.`);
  }
  const w = Math.max(0, x.newsMin) * 60_000;
  const near = w > 0 ? x.news.find((t) => Math.abs(t - now) <= w) : undefined;
  if (near !== undefined) {
    const mins = Math.round((near - now) / 60_000);
    msgs.push(`News ${mins >= 0 ? `in ${mins} min` : `${-mins} min ago`}: Vest can cut leverage around major releases and spreads widen.`);
    if (x.newsBlock) block = true;
  }
  if (level === 'danger') msgs.push(`Only ${(roomPct * 100).toFixed(0)}% of the drawdown left: trade minimum size or stop for today.`);
  else if (level === 'watch') msgs.push(`${(roomPct * 100).toFixed(0)}% of the drawdown left: sizes are shrinking.`);
  return { level, equity, room, roomPct, todayPnl, block, messages: msgs };
}

/** Today's news times from "08:30, 14:00" (New York clock, today's New York date). Bad entries are skipped. */
export function parseNewsTimes(text: string, now = Date.now()): number[] {
  const ny = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const parts = Object.fromEntries(ny.formatToParts(new Date(now)).map((p) => [p.type, p.value]));
  // New York's offset from UTC right now (minutes).
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute);
  const off = Math.round((asUtc - Math.floor(now / 60_000) * 60_000) / 60_000);
  const out: number[] = [];
  for (const s of text.split(/[,;\s]+/)) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
    if (!m || +m[1] > 23 || +m[2] > 59) continue;
    out.push(Date.UTC(+parts.year, +parts.month - 1, +parts.day, +m[1], +m[2]) - off * 60_000);
  }
  return out;
}

// ── Two accounts, one signal, same side ──
export interface VestTwinRow {
  id: string;
  name: string;
  side: 'long' | 'short';
  qty: number;
  lossAtStop: number;
  winAtTarget: number;
  roomAfterStop: number;
  blocked: boolean;
  note?: string;
}

/** Every account gets the signal's side (never the opposite one), sized to its own room and rules. */
export function vestTwinPlan(
  accts: readonly VestAcct[],
  sig: { side: 'long' | 'short'; price: number; atr: number; stopAtr: number; rr: number },
  common: { divisor: number; step: number; maxLev: number; feePct: number },
  guard: { news: readonly number[]; newsMin: number; newsBlock: boolean; now?: number },
): VestTwinRow[] {
  return accts.map((a) => {
    const pl = vestPlan({ acct: a, price: sig.price, atr: sig.atr, stopAtr: sig.stopAtr, rr: sig.rr, side: sig.side, ...common, now: guard.now });
    const g = vestGuard({ acct: a, price: sig.price, newRisk: pl.lossAtStop, ...guard });
    const blocked = g.block || !!pl.error;
    return {
      id: a.id,
      name: a.name,
      side: sig.side,
      qty: blocked ? 0 : pl.qty,
      lossAtStop: blocked ? 0 : pl.lossAtStop,
      winAtTarget: blocked ? 0 : pl.winAtTarget,
      roomAfterStop: pl.room - (blocked ? 0 : pl.lossAtStop),
      blocked,
      note: pl.error ?? (g.block ? g.messages.find((m) => !/drawdown left/.test(m)) ?? g.messages[0] : undefined),
    };
  });
}

export const VEST_PASS_KEY = 'trademax.vestPass.v1';

/** Sim trades hook: why a new sim is refused while the Vest guard's linked account is locked, else undefined. */
export function vestSimBlock(raw: string | null, now = Date.now()): string | undefined {
  try {
    const s = JSON.parse(raw ?? 'null') as { linkSim?: boolean; accts?: VestAcct[]; active?: string; lastPrice?: number } | null;
    if (!s?.linkSim || !Array.isArray(s.accts)) return undefined;
    const a = s.accts.find((x) => x.id === s.active) ?? s.accts[0];
    if (!a) return undefined;
    const g = vestGuard({ acct: a, price: fin(Number(s.lastPrice), a.pos?.entry ?? 0), newRisk: 0, news: [], newsMin: 0, newsBlock: false, now });
    return g.block ? `Vest Pass guard (${a.name}): ${g.messages[0] ?? g.level}` : undefined;
  } catch {
    return undefined;
  }
}

export function newVestAcct(id: string, name: string, now = Date.now()): VestAcct {
  return { id, name, type: '1-step', size: 1000, targetPct: 5, ddPct: 6, balance: 1000, dayStart: 1000, dayKey: vestDayKey(now), softDailyPct: 0, dayGoalPct: 0 };
}

// ── Hedge pair: two evaluation accounts, opposite sides ──
export interface VestHedgeInput {
  long: VestAcct;
  short: VestAcct;
  price: number;
  /** Notional ÷ equity on each account (the video: 1×). */
  leverage: number;
  step: number;
  maxLev: number;
  /** Fee % per side of notional. */
  feePct: number;
  /** Extra margin before the floor ($) kept on the losing side for slippage. */
  buffer: number;
}

export interface VestHedgeOutcome {
  /** The price that ends the pair (the winner's take-profit = the loser's stop). */
  price: number;
  movePct: number;
  winner: string;
  winnerEnd: number;
  winnerPasses: boolean;
  loser: string;
  loserEnd: number;
  /** Room the loser keeps above its floor (negative = breached). */
  loserRoom: number;
}

export interface VestHedgePlan {
  qty: number;
  notional: number;
  /** Long account: take-profit up / stop down; short account: the mirror. */
  longTp: number;
  longSl: number;
  shortTp: number;
  shortSl: number;
  up: VestHedgeOutcome;
  down: VestHedgeOutcome;
  /** Round-trip fees of both accounts. */
  fees: number;
  ok: boolean;
  errors: string[];
  warnings: string[];
}

export const VEST_HEDGE_CLAUSE =
  'Vest Prop Terms: offsetting positions across your accounts are allowed ("Such hedging, without more, is not a Prohibited Use"), but hedging that exploits the economic structure of the Program, artificially eliminates aggregate exposure through such exploitation or shifts losses to Vest is a Prohibited Use, and self-matching (your orders filling against your own) results in a ban. Vest decides which side of that line a pair is on.';

/** The video's method, checked: long on one account, short on the other, each take-profit at the other's stop. */
export function vestHedgePlan(x: VestHedgeInput): VestHedgePlan {
  const errors: string[] = [];
  const warnings: string[] = [];
  const L = vestRules(x.long);
  const S = vestRules(x.short);
  const fee = Math.max(0, fin(x.feePct)) / 100;
  const empty = (): VestHedgeOutcome => ({ price: NaN, movePct: NaN, winner: '', winnerEnd: NaN, winnerPasses: false, loser: '', loserEnd: NaN, loserRoom: NaN });
  const out: VestHedgePlan = { qty: 0, notional: 0, longTp: NaN, longSl: NaN, shortTp: NaN, shortSl: NaN, up: empty(), down: empty(), fees: 0, ok: false, errors, warnings };
  if (x.long.id === x.short.id) errors.push('Pick two different accounts.');
  for (const a of [x.long, x.short]) {
    if (a.type === 'instant' || a.funded) errors.push(`${a.name} is a live (${a.type === 'instant' ? 'Instant' : 'funded'}) account: a hedge there only moves the loss onto Vest, which its terms prohibit. Evaluation accounts only.`);
    if (a.pos && a.pos.qty > 0) errors.push(`${a.name} already has an open position: close it first.`);
  }
  if (!(x.price > 0)) errors.push('No live Vest price yet.');
  if (errors.length) return out;
  const eqL = x.long.balance;
  const eqS = x.short.balance;
  const lev = Math.max(0.1, fin(x.leverage, 1));
  if (x.maxLev > 0 && lev > x.maxLev) warnings.push(`${lev}× is above Vest's ${x.maxLev}× cap for this market: capped.`);
  const useLev = x.maxLev > 0 ? Math.min(lev, x.maxLev) : lev;
  const qty = floorTo((Math.min(eqL, eqS) * useLev) / x.price, x.step);
  if (!(qty > 0)) {
    errors.push(`One step (${x.step}) is more than ${useLev}× of the smaller account.`);
    return out;
  }
  // Winner needs its target after both fees: q·d − fee·q·(2P ± d) ≥ target. Solve for the distance d each way.
  const dUp = (L.target + fee * qty * 2 * x.price) / (qty * (1 - fee)); // long wins on a rise
  const dDn = (S.target + fee * qty * 2 * x.price) / (qty * (1 + fee)); // short wins on a fall
  const lossAt = (d: number, sideUp: boolean) => qty * d + fee * qty * (2 * x.price + (sideUp ? d : -d));
  const outcome = (up: boolean): VestHedgeOutcome => {
    const d = up ? dUp : dDn;
    const p = up ? x.price + d : x.price - d;
    const win = up ? x.long : x.short;
    const lose = up ? x.short : x.long;
    const wR = up ? L : S;
    const lR = up ? S : L;
    const winGain = qty * d - fee * qty * (2 * x.price + (up ? d : -d));
    const loss = lossAt(d, up);
    return { price: p, movePct: d / x.price, winner: win.name, winnerEnd: win.balance + winGain, winnerPasses: win.balance + winGain >= wR.goal - 1e-6, loser: lose.name, loserEnd: lose.balance - loss, loserRoom: lose.balance - loss - lR.floor };
  };
  const up = outcome(true);
  const down = outcome(false);
  out.qty = qty;
  out.notional = qty * x.price;
  out.longTp = up.price;
  out.shortSl = up.price;
  out.shortTp = down.price;
  out.longSl = down.price;
  out.up = up;
  out.down = down;
  out.fees = 2 * fee * qty * 2 * x.price;
  const buf = Math.max(0, fin(x.buffer));
  for (const o of [up, down]) {
    if (o.loserRoom <= buf) {
      errors.push(`If price goes ${o === up ? 'up' : 'down'} ${(o.movePct * 100).toFixed(2)}%, ${o.loser} hits its floor (room ${o.loserRoom.toFixed(2)}) before ${o.winner} reaches its target. The pair only works when the target is smaller than the drawdown (e.g. 5% target with 6–8% drawdown), with room left for fees and slippage.`);
    }
  }
  if (!errors.length) {
    warnings.push(`The losing account is left ${Math.min(up.loserRoom, down.loserRoom).toFixed(2)} above its floor: one more small loss closes it. The method buys one pass for two evaluation fees; it adds no edge.`);
    warnings.push('Place both orders as market orders (never two resting limits that could fill against each other): self-matching gets accounts banned.');
  }
  out.ok = errors.length === 0;
  return out;
}

// ── Vest order ticket: the numbers to type into Vest's Market order form ──
export interface VestTicketInput {
  side: 'long' | 'short';
  qty: number;
  price: number;
  /** The account's balance (Vest's trading power = balance × leverage). */
  equity: number;
  tp: number;
  sl: number;
  /** Vest's leverage cap for the market and its maintenance margin % (cross margin). */
  maxLev: number;
  mmPct: number;
  /** Fee % per side (Vest's ticket shows 0.01 %). */
  feePct: number;
  /** Leverage you set on Vest; 0 = the lowest whole number that fits the order. */
  leverage?: number;
}

export interface VestTicket {
  /** Leverage to set on the ticket (Vest's 25× button). */
  leverage: number;
  /** Amount (USD) = the order value Vest shows. */
  amountUsd: number;
  /** Units, for the ⇅ toggle. */
  units: number;
  tradingPower: number;
  /** Where to put the % slider (order value ÷ trading power). */
  pctOfPower: number;
  margin: number;
  tp: { price: number; usd: number; pct: number; roePct: number };
  sl: { price: number; usd: number; pct: number; roePct: number };
  /** Fee $ to open (the ticket's "Fee"). */
  fee: number;
  /** Estimated liquidation price (cross margin: equity falls to the maintenance margin). */
  liq: number;
  /** The leverage needed is above the market's cap. */
  overCap: boolean;
}

export function vestTicket(x: VestTicketInput): VestTicket {
  const g = x.side === 'long' ? 1 : -1;
  const notional = Math.max(0, x.qty) * x.price;
  const need = x.equity > 0 ? notional / x.equity : Infinity;
  const cap = x.maxLev > 0 ? x.maxLev : 100;
  const lev = x.leverage && x.leverage > 0 ? Math.min(cap, x.leverage) : Math.min(cap, Math.max(1, Math.ceil(need - 1e-9)));
  const power = Math.max(0, x.equity) * lev;
  const fee = Math.max(0, fin(x.feePct)) / 100;
  const margin = notional / lev;
  const leg = (px: number) => {
    const usd = g * (px - x.price) * x.qty - fee * x.qty * px;
    return { price: px, usd, pct: x.price > 0 ? (g * (px - x.price)) / x.price : NaN, roePct: margin > 0 ? usd / margin : NaN };
  };
  const mm = Math.max(0, fin(x.mmPct)) / 100;
  // Cross margin: equity + g·q·(P − E) = mm·q·P → P = (g·q·E − equity) / (g·q − mm·q).
  const q = x.qty;
  const den = g * q - mm * q;
  const liqRaw = q > 0 && den !== 0 ? (g * q * x.price - x.equity) / den : NaN;
  const liq = Number.isFinite(liqRaw) && liqRaw > 0 ? liqRaw : NaN;
  return {
    leverage: lev,
    amountUsd: notional,
    units: x.qty,
    tradingPower: power,
    pctOfPower: power > 0 ? notional / power : NaN,
    margin,
    tp: leg(x.tp),
    sl: leg(x.sl),
    fee: fee * notional,
    liq,
    overCap: need > cap + 1e-9,
  };
}
