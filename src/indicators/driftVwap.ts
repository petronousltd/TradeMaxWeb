/**
 * Drift VWAP Pullback — a mechanical long / short intraday model from a quant trader's video (built for NQ 5m).
 * Pure, DOM-free. Chart layer: src/ui/driftVwapMount.ts; scanner: src/indicators/driftVwapScan.ts.
 *
 *  - VWAP of the 15-minute candles (hlc3 × volume), anchored at the 09:30 New York open, shown on the 5m chart.
 *  - Every 15 minutes the drift is checked. Long drift: the 15m close above the VWAP, the VWAP higher than 15 minutes
 *    earlier, and the price up ≥ 0.1 % over the past hour. Short drift: the mirror.
 *  - No trades in the first hour (09:30–10:30). Trigger: with a long drift, the first red candle (the pullback towards
 *    the VWAP) → market buy at the next candle's open; with a short drift the first green candle → sell.
 *  - Exits: a fixed stop and a smaller fixed target (the video: NQ 80 points risk for 40 long / 45 short). Stop first
 *    when one candle touches both.
 *  - Guardrails: one position at a time, at most 4 trades and 2 losses a day, no new trades after 15:30, everything
 *    flat at 15:55 New York.
 *
 * Also: `dvPropSim` — the video's prop-firm Monte Carlo (resample trading days, walk the challenge's profit target
 * and trailing drawdown) → the chance to pass one challenge and at least one of k attempts.
 * Every 5m candle is judged with the 15m drift known at its close (no look-ahead).
 */
import { nyTime } from './nyOrbFvg';

export interface DvBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  /** Volume (missing / 0 everywhere → equal weights, a TWAP). */
  v?: number;
}
export type DvUnit = 'pct' | 'points' | 'atr';
export interface DvParams {
  /** Session open / close, New York minutes. */
  openMin: number;
  closeMin: number;
  /** No trades this long after the open. */
  noTradeMin: number;
  /** No new entries after / flat at (New York minutes). */
  lastEntryMin: number;
  flatMin: number;
  /** Drift: price change over this many minutes ≥ minMovePct %. */
  lookbackMin: number;
  minMovePct: number;
  /** Stop / targets in `unit` (pct = % of the entry price, points = price units, atr = × ATR(14) of the chart). */
  unit: DvUnit;
  stop: number;
  tpLong: number;
  tpShort: number;
  maxTrades: number;
  maxLosses: number;
  /** Count the loss limit as losses in a row (a win resets it) instead of losses in the day. */
  lossesInRow: boolean;
  /** Only the first candle of each pullback (the previous candle had the drift's colour). */
  freshPullback: boolean;
}
/** The video's NQ numbers (80 / 40 / 45 points) as % of a ~25 000 NQ, so they carry to other markets. */
export const DV_DEFAULTS: DvParams = {
  openMin: 570,
  closeMin: 960,
  noTradeMin: 60,
  lastEntryMin: 930,
  flatMin: 955,
  lookbackMin: 60,
  minMovePct: 0.1,
  unit: 'pct',
  stop: 0.32,
  tpLong: 0.16,
  tpShort: 0.18,
  maxTrades: 4,
  maxLosses: 2,
  lossesInRow: false,
  freshPullback: true,
};
/** The exact video numbers for NQ (points). */
export const DV_NQ_POINTS: Pick<DvParams, 'unit' | 'stop' | 'tpLong' | 'tpShort'> = { unit: 'points', stop: 80, tpLong: 40, tpShort: 45 };

const M15 = 15 * 60_000;
const nyCache = new Map<number, { day: string; min: number }>();
/** New York day + minute of the day (cached per minute). */
export function dvNy(t: number): { day: string; min: number } {
  const k = Math.floor(t / 60_000);
  let v = nyCache.get(k);
  if (!v) {
    if (nyCache.size > 400_000) nyCache.clear();
    v = nyTime(k * 60_000);
    nyCache.set(k, v);
  }
  return v;
}

export interface DvState {
  /** 15m candle close time. */
  t: number;
  day: string;
  vwap: number;
  close: number;
  /** Price change over the lookback, %. */
  chg: number;
  rising: boolean;
  falling: boolean;
  dir: 1 | -1 | 0;
}
export type DvStatus = 'pending' | 'open' | 'win' | 'loss' | 'flat';
export interface DvTrade {
  dir: 1 | -1;
  day: string;
  /** The pullback candle (signal) and the entry candle (its next open). */
  iSignal: number;
  iEntry?: number;
  iExit?: number;
  status: DvStatus;
  entry: number;
  stop: number;
  target: number;
  exit?: number;
  /** Result in price units and in R (risk = entry − stop). */
  pnl: number;
  r: number;
  drift: DvState;
}
export interface DvNow {
  dir: 1 | -1 | 0;
  state?: DvState;
  inWindow: boolean;
  day?: string;
  tradesToday: number;
  lossesToday: number;
  /** Losses in a row (a win resets it). */
  lossRun: number;
  blocked?: string;
}
export interface DvResult {
  trades: DvTrade[];
  states: DvState[];
  /** The 15m VWAP known at each bar's close (NaN outside the session). */
  vwap: Float64Array;
  /** Session days seen (for the prop simulation). */
  days: string[];
  now: DvNow;
  stage: string;
  barMs: number;
  /** Chart timeframe does not divide 15 minutes. */
  unsupported: boolean;
  noVolume: boolean;
}

export function dvBarMs(bars: readonly DvBar[]): number {
  const d: number[] = [];
  for (let i = 1; i < Math.min(bars.length, 300); i++) if (bars[i].t > bars[i - 1].t) d.push(bars[i].t - bars[i - 1].t);
  d.sort((a, b) => a - b);
  return d.length ? d[d.length >> 1] : 5 * 60_000;
}

export function runDriftVwap(bars: readonly DvBar[], params: Partial<DvParams> = {}): DvResult {
  const P: DvParams = { ...DV_DEFAULTS, ...params };
  const n = bars.length;
  const barMs = dvBarMs(bars);
  const unsupported = !(barMs <= M15 && M15 % barMs === 0);
  const noVolume = !bars.some((b) => (b.v ?? 0) > 0);
  const vwapA = new Float64Array(n).fill(NaN);
  const trades: DvTrade[] = [];
  const states: DvState[] = [];
  const days: string[] = [];
  if (unsupported || n < 2)
    return { trades, states, vwap: vwapA, days, now: { dir: 0, inWindow: false, tradesToday: 0, lossesToday: 0, lossRun: 0 }, stage: unsupported ? 'Use a 1m / 3m / 5m / 15m chart' : 'No data', barMs, unsupported, noVolume };

  // ATR(14) for the 'atr' unit.
  const atr = new Float64Array(n);
  {
    let s = 0;
    const q: number[] = [];
    for (let i = 0; i < n; i++) {
      const b = bars[i];
      const pc = i ? bars[i - 1].c : b.c;
      const tr = Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc));
      q.push(tr);
      s += tr;
      if (q.length > 14) s -= q.shift()!;
      atr[i] = s / q.length;
    }
  }
  const dist = (k: number, entry: number, i: number) => (P.unit === 'points' ? k : P.unit === 'atr' ? k * atr[i] : (entry * k) / 100);

  // 15m candle being built + every finished 15m close (for the lookback).
  const closeAt = new Map<number, number>();
  let bk: { start: number; h: number; l: number; c: number; v: number } | undefined;
  let sessDay: string | undefined;
  let sessOpen = NaN;
  let cumPV = 0;
  let cumV = 0;
  let prevVwap = NaN;
  let state: DvState | undefined;
  let curVwap = NaN;
  let tradesToday = 0;
  let lossesToday = 0;
  let lossRun = 0;
  let open: DvTrade | undefined;
  let pending: DvTrade | undefined;

  const exit = (tr: DvTrade, i: number, px: number, status: DvStatus) => {
    tr.iExit = i;
    tr.exit = px;
    tr.status = status;
    tr.pnl = tr.dir * (px - tr.entry);
    tr.r = tr.pnl / Math.abs(tr.entry - tr.stop) || 0;
    if (tr.pnl < 0) {
      lossesToday++;
      lossRun++;
    } else lossRun = 0;
    open = undefined;
  };

  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const ny = dvNy(b.t);
    const inRth = ny.min >= P.openMin && ny.min < P.closeMin;
    // New session.
    if (inRth && ny.day !== sessDay) {
      if (open && i > 0) exit(open, i - 1, bars[i - 1].c, 'flat');
      if (pending) trades.splice(trades.indexOf(pending), 1);
      pending = undefined;
      sessDay = ny.day;
      days.push(ny.day);
      sessOpen = b.o;
      cumPV = cumV = 0;
      prevVwap = NaN;
      curVwap = NaN;
      state = undefined;
      bk = undefined;
      tradesToday = lossesToday = lossRun = 0;
    }
    // Out of the session with a position (gap in the data): flat at the last close.
    if (!inRth && open && i > 0) exit(open, i - 1, bars[i - 1].c, 'flat');
    if (!inRth && pending) {
      trades.splice(trades.indexOf(pending), 1);
      pending = undefined;
    }

    // ── Fill a pending market order at this open, then manage the position on this candle ──
    if (pending && inRth) {
      const tr = pending;
      pending = undefined;
      tr.iEntry = i;
      tr.entry = b.o;
      tr.stop = b.o - tr.dir * dist(P.stop, b.o, Math.max(0, i - 1));
      tr.target = b.o + tr.dir * dist(tr.dir === 1 ? P.tpLong : P.tpShort, b.o, Math.max(0, i - 1));
      tr.status = 'open';
      tradesToday++;
      open = tr;
    }
    if (open && inRth) {
      const tr = open;
      const hitStop = tr.dir === 1 ? b.l <= tr.stop : b.h >= tr.stop;
      const hitTgt = tr.dir === 1 ? b.h >= tr.target : b.l <= tr.target;
      if (hitStop) exit(tr, i, tr.stop, 'loss');
      else if (hitTgt) exit(tr, i, tr.target, 'win');
      else if (ny.min + barMs / 60_000 >= P.flatMin) exit(tr, i, b.c, 'flat');
    }

    // ── 15m candle (session only) → VWAP + drift at its close ──
    const s15 = Math.floor(b.t / M15) * M15;
    const closes15 = b.t + barMs >= s15 + M15;
    if (inRth) {
      if (!bk || bk.start !== s15) bk = { start: s15, h: b.h, l: b.l, c: b.c, v: 0 };
      bk.h = Math.max(bk.h, b.h);
      bk.l = Math.min(bk.l, b.l);
      bk.c = b.c;
      bk.v += Math.max(0, b.v ?? 0);
      if (closes15) {
        const tp = (bk.h + bk.l + bk.c) / 3;
        const w = noVolume ? 1 : bk.v;
        cumPV += tp * w;
        cumV += w;
        const vwap = cumV > 0 ? cumPV / cumV : tp;
        const end = s15 + M15;
        closeAt.set(end, bk.c);
        const ref = closeAt.get(end - P.lookbackMin * 60_000) ?? sessOpen;
        const chg = ref > 0 ? ((bk.c - ref) / ref) * 100 : 0;
        const rising = Number.isFinite(prevVwap) && vwap > prevVwap;
        const falling = Number.isFinite(prevVwap) && vwap < prevVwap;
        const dir: 1 | -1 | 0 = bk.c > vwap && rising && chg >= P.minMovePct ? 1 : bk.c < vwap && falling && chg <= -P.minMovePct ? -1 : 0;
        state = { t: end, day: sessDay!, vwap, close: bk.c, chg, rising, falling, dir };
        states.push(state);
        prevVwap = vwap;
        curVwap = vwap;
      }
    } else if (closes15) closeAt.set(s15 + M15, b.c); // overnight closes count for the 1h move too
    vwapA[i] = inRth ? curVwap : NaN;

    // ── Trigger on this closed candle → market order at the next open ──
    if (!inRth || open || pending || !state || state.dir === 0) continue;
    const endMin = ny.min + barMs / 60_000;
    if (ny.min < P.openMin + P.noTradeMin || endMin > P.lastEntryMin) continue;
    if (tradesToday >= P.maxTrades || (P.lossesInRow ? lossRun : lossesToday) >= P.maxLosses) continue;
    const d = state.dir;
    if (!(d === 1 ? b.c < b.o : b.c > b.o)) continue;
    if (P.freshPullback && i > 0) {
      const p = bars[i - 1];
      if ((d === 1 ? p.c < p.o : p.c > p.o) && dvNy(p.t).day === ny.day) continue; // not the first candle of this pullback
    }
    pending = {
      dir: d,
      day: ny.day,
      iSignal: i,
      status: 'pending',
      entry: b.c,
      stop: b.c - d * dist(P.stop, b.c, i),
      target: b.c + d * dist(d === 1 ? P.tpLong : P.tpShort, b.c, i),
      pnl: 0,
      r: 0,
      drift: state,
    };
    trades.push(pending);
  }
  const ny = dvNy(bars[n - 1].t);
  const inSess = ny.min >= P.openMin && ny.min < P.closeMin && ny.day === sessDay;
  const endMin = ny.min + barMs / 60_000;
  const inWindow = inSess && ny.min >= P.openMin + P.noTradeMin && endMin <= P.lastEntryMin;
  const blocked = tradesToday >= P.maxTrades ? `${P.maxTrades} trades today` : (P.lossesInRow ? lossRun : lossesToday) >= P.maxLosses ? `${P.maxLosses} losses ${P.lossesInRow ? 'in a row' : 'today'}` : undefined;
  const now: DvNow = { dir: inSess ? (state?.dir ?? 0) : 0, state: inSess ? state : undefined, inWindow, day: sessDay, tradesToday: inSess ? tradesToday : 0, lossesToday: inSess ? lossesToday : 0, lossRun: inSess ? lossRun : 0, blocked: inSess ? blocked : undefined };
  let stage: string;
  if (pending) stage = `Signal · market ${pending.dir === 1 ? 'buy' : 'sell'} at the next open`;
  else if (open) stage = `In trade · ${open.dir === 1 ? 'long' : 'short'} from ${Number(open.entry.toPrecision(10))}`;
  else if (!inSess) stage = 'Outside the New York session';
  else if (ny.min < P.openMin + P.noTradeMin) stage = 'First hour · no trades (the VWAP is forming)';
  else if (endMin > P.lastEntryMin) stage = 'After 15:30 · no new trades';
  else if (blocked) stage = `Done for today (${blocked})`;
  else if (now.dir === 0) stage = 'No drift · waiting for price, VWAP slope and the 1h move to line up';
  else stage = `${now.dir === 1 ? 'Up' : 'Down'} drift · waiting for the first ${now.dir === 1 ? 'red' : 'green'} candle`;
  return { trades, states, vwap: vwapA, days, now, stage, barMs, unsupported, noVolume };
}

// ── Prop-firm challenge simulation ──
export interface DvPropOpts {
  /** $ per price unit per contract (NQ 20, MNQ 2, ES 50, GC 100). */
  pointValue: number;
  contracts: number;
  /** Round-turn costs per contract, $. */
  costPerTrade: number;
  target: number;
  /** Trailing max drawdown from the equity peak (stops trailing once it reaches the start balance). */
  maxDd: number;
  maxDays: number;
  sims: number;
  seed: number;
}
export const DV_PROP_DEFAULTS: DvPropOpts = { pointValue: 20, contracts: 1, costPerTrade: 5, target: 3000, maxDd: 2000, maxDays: 20, sims: 5000, seed: 7 };
export interface DvPropResult {
  pass: number;
  fail: number;
  timeout: number;
  avgDaysToPass: number;
  /** Chance to pass at least one of 1, 2, 3, 4 attempts. */
  attempts: number[];
  daysUsed: number;
}

/** Resample the history's session days (days without a trade included) and walk each challenge trade by trade. */
export function dvPropSim(trades: readonly DvTrade[], days: readonly string[], o: Partial<DvPropOpts> = {}): DvPropResult | undefined {
  const O: DvPropOpts = { ...DV_PROP_DEFAULTS, ...o };
  const byDay = new Map<string, number[]>();
  for (const d of days) byDay.set(d, []);
  for (const t of trades) {
    if (t.status === 'open' || t.status === 'pending') continue;
    const arr = byDay.get(t.day) ?? [];
    arr.push(t.pnl * O.pointValue * O.contracts - O.costPerTrade * O.contracts);
    byDay.set(t.day, arr);
  }
  const pool = [...byDay.values()];
  if (!pool.some((d) => d.length) || !(O.sims >= 1)) return undefined;
  let seed = O.seed >>> 0 || 1;
  const rnd = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 4294967296;
  };
  let pass = 0;
  let fail = 0;
  let daysSum = 0;
  for (let s = 0; s < O.sims; s++) {
    let eq = 0;
    let peak = 0;
    let done = 0;
    let d = 0;
    while (d < O.maxDays && !done) {
      d++;
      for (const x of pool[Math.floor(rnd() * pool.length)]) {
        eq += x;
        peak = Math.max(peak, eq);
        if (eq <= Math.min(peak, O.maxDd) - O.maxDd) {
          done = -1;
          break;
        }
        if (eq >= O.target) {
          done = 1;
          break;
        }
      }
    }
    if (done === 1) {
      pass++;
      daysSum += d;
    } else if (done === -1) fail++;
  }
  const p = pass / O.sims;
  return {
    pass: p,
    fail: fail / O.sims,
    timeout: (O.sims - pass - fail) / O.sims,
    avgDaysToPass: pass ? daysSum / pass : NaN,
    attempts: [1, 2, 3, 4].map((k) => 1 - Math.pow(1 - p, k)),
    daysUsed: pool.length,
  };
}

// ── Monte Carlo drawdown yardstick ──
export interface DvYardstick {
  /** Trades per window. */
  n: number;
  /** Drawdown ($) that 95 % / 99 % of the resampled n-trade windows stay within. */
  p95: number;
  p99: number;
  /** Worst drawdown ($) inside the last n closed trades (NaN with fewer trades). */
  current: number;
  /** current > p95: outside the expected range, the video's cue to stop the strategy and check it. */
  breach: boolean;
  trades: number;
}

/** Worst peak-to-trough drop of a running sum, starting at 0. */
export function dvMaxDrawdown(xs: readonly number[]): number {
  let eq = 0;
  let peak = 0;
  let dd = 0;
  for (const x of xs) {
    eq += x;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, peak - eq);
  }
  return dd;
}

/**
 * Resample n closed trades (with replacement) many times; the 95th / 99th percentile of the worst drawdown over n
 * trades is the expected range. A live drawdown beyond it says something changed (or the backtest was overfit),
 * not ordinary variance.
 */
export function dvYardstick(trades: readonly DvTrade[], o: Partial<DvPropOpts> & { n?: number } = {}): DvYardstick | undefined {
  const O: DvPropOpts = { ...DV_PROP_DEFAULTS, ...o };
  const n = Math.max(2, Math.floor(o.n ?? 10));
  const usd = trades.filter((t) => t.status !== 'open' && t.status !== 'pending').map((t) => t.pnl * O.pointValue * O.contracts - O.costPerTrade * O.contracts);
  if (usd.length < 5 || !(O.sims >= 1)) return undefined;
  let seed = O.seed >>> 0 || 1;
  const rnd = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 4294967296;
  };
  const dds = new Float64Array(O.sims);
  const w = new Array<number>(n);
  for (let s = 0; s < O.sims; s++) {
    for (let k = 0; k < n; k++) w[k] = usd[Math.floor(rnd() * usd.length)];
    dds[s] = dvMaxDrawdown(w);
  }
  dds.sort();
  const q = (p: number) => dds[Math.min(dds.length - 1, Math.floor(p * dds.length))];
  const current = usd.length >= n ? dvMaxDrawdown(usd.slice(-n)) : NaN;
  const p95 = q(0.95);
  return { n, p95, p99: q(0.99), current, breach: current > p95, trades: usd.length };
}
