/**
 * Step NR4 (a funded futures trader's adapted NR4 breakout, 1-hour chart, ES / NQ):
 *   1. Compression: `steps` consecutive candles, each with a range (high − low) no larger than the one before — the
 *      volatility contracts step by step until the last candle is the tightest of the run.
 *   2. Levels: the last compression candle's high and low. Price ticking above the high → long, below the low →
 *      short (a stop order one tick beyond). The first side to trigger cancels the other; no re-entry the other way —
 *      one signal per compression. Levels expire after `expiryBars`; a newer compression replaces untriggered levels.
 *   3. One trade per market per day (local day of `tz`). Holds overnight.
 *   4. Exits: a volatility trailing stop — trailAtr × ATR from the best price since entry, never loosened — cuts
 *      losers early and lets winners run; pieces are taken off at scale1R and scale2R (the stop goes to break-even
 *      after the first) and the rest rides the trail.
 * The trader keeps his volatility measure and his scale-out points private; ATR and R-multiples are stand-ins.
 * Inside a candle the path is assumed open → nearer extreme → other extreme → close (only matters on the entry bar).
 * No look-ahead: the trail moves at each close using that close's ATR. Pure.
 */
import { hrAtr } from './hurstRotation';
import { pbdLocal } from './pbdRanges';

export interface SnBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}
export type SnSides = 'both' | 'long' | 'short';
export interface SnParams {
  steps: number;
  /** true = each range strictly smaller than the one before. */
  strict: boolean;
  tickSize: number;
  /** Ticks beyond the level for the stop entry. */
  entryTicks: number;
  expiryBars: number;
  atrLen: number;
  trailAtr: number;
  /** Profit pieces: R multiples and the % of the position taken at each (0 = off). */
  scale1R: number;
  scale1Pct: number;
  scale2R: number;
  scale2Pct: number;
  beAfterScale: boolean;
  onePerDay: boolean;
  tz: string;
  sides: SnSides;
}
export const SN_DEFAULTS: SnParams = {
  steps: 4,
  strict: false,
  tickSize: 0.25,
  entryTicks: 1,
  expiryBars: 24,
  atrLen: 14,
  trailAtr: 2.5,
  scale1R: 1,
  scale1Pct: 33,
  scale2R: 3,
  scale2Pct: 33,
  beAfterScale: true,
  onePerDay: true,
  tz: 'America/New_York',
  sides: 'both',
};

export interface SnSetup {
  /** First and last (tightest) candle of the compression. */
  iFirst: number;
  iLast: number;
  hi: number;
  lo: number;
  ranges: number[];
  /** Bar the levels ended on, and why. */
  iEnd?: number;
  end?: 'long' | 'short' | 'expired' | 'replaced' | 'in a trade' | 'side off';
}
export interface SnPiece {
  i: number;
  px: number;
  pct: number;
}
export type SnStatus = 'open' | 'trail' | 'stop' | 'be';
export interface SnTrade {
  dir: 1 | -1;
  setup: number;
  iEntry: number;
  entry: number;
  stop0: number;
  /** The stop after each closed bar from the entry on (stops[k] applies to bar iEntry + 1 + k). */
  stops: number[];
  stop: number;
  pieces: SnPiece[];
  iExit?: number;
  exit?: number;
  status: SnStatus;
  /** Price units per 1 unit of position (pieces weighted), and in R (risk = |entry − stop0|). */
  pnl: number;
  r: number;
  /** Best R reached. */
  mfeR: number;
}
export interface SnNow {
  setup?: SnSetup;
  buyStop?: number;
  sellStop?: number;
  /** Candles in the current shrinking run so far (≥ 1). */
  run: number;
  dayUsed: boolean;
  atr: number;
}
export interface SnResult {
  setups: SnSetup[];
  trades: SnTrade[];
  atr: Float64Array;
  now: SnNow;
  stage: string;
}

export function runStepNr4(bars: readonly SnBar[], p: Partial<SnParams> = {}): SnResult {
  const P: SnParams = { ...SN_DEFAULTS, ...p };
  const n = bars.length;
  const steps = Math.max(2, Math.floor(P.steps));
  const tk = P.tickSize > 0 ? P.tickSize : 0.25;
  const atr = hrAtr(bars, Math.max(1, Math.floor(P.atrLen)));
  const setups: SnSetup[] = [];
  const trades: SnTrade[] = [];
  const sideOk = (d: 1 | -1) => P.sides === 'both' || (P.sides === 'long' ? d === 1 : d === -1);
  const rng = (i: number) => bars[i].h - bars[i].l;
  const stepOk = (i: number) => (P.strict ? rng(i) < rng(i - 1) : rng(i) <= rng(i - 1));
  const levels = [
    [P.scale1R, P.scale1Pct],
    [P.scale2R, P.scale2Pct],
  ].filter(([r, pct]) => r > 0 && pct > 0);
  let pending: SnSetup | undefined;
  let pos: SnTrade | undefined;
  let best = 0;
  let usedDay = '';
  let run = 1;

  const exitPos = (i: number, px: number) => {
    const t = pos!;
    const left = 100 - t.pieces.reduce((a, x) => a + x.pct, 0);
    t.iExit = i;
    t.exit = px;
    t.pnl = (t.pieces.reduce((a, x) => a + x.pct * t.dir * (x.px - t.entry), 0) + left * t.dir * (px - t.entry)) / 100;
    const risk = Math.abs(t.entry - t.stop0);
    t.r = risk > 0 ? t.pnl / risk : 0;
    t.status = Math.abs(px - t.entry) < 1e-9 ? 'be' : t.dir * (px - t.entry) > 0 ? 'trail' : 'stop';
    pos = undefined;
  };
  /** Stop, then the profit pieces, inside the part of bar i the trade lived through (lo / hi of that part). */
  const manage = (i: number, lo: number, hi: number, open: number, sameBar: boolean) => {
    const t = pos!;
    const d = t.dir;
    const risk = Math.abs(t.entry - t.stop0);
    if (d === 1 ? lo <= t.stop : hi >= t.stop) {
      exitPos(i, sameBar ? t.stop : d === 1 ? Math.min(t.stop, open) : Math.max(t.stop, open));
      return;
    }
    while (t.pieces.length < levels.length) {
      const [rm, pct] = levels[t.pieces.length];
      const px = t.entry + d * rm * risk;
      if (!(d === 1 ? hi >= px : lo <= px)) break;
      t.pieces.push({ i, px, pct: Math.min(pct, 100 - t.pieces.reduce((a, x) => a + x.pct, 0)) });
      if (P.beAfterScale) t.stop = d === 1 ? Math.max(t.stop, t.entry) : Math.min(t.stop, t.entry);
    }
    best = d === 1 ? Math.max(best, hi) : Math.min(best, lo);
    t.mfeR = Math.max(t.mfeR, risk > 0 ? (d * (best - t.entry)) / risk : 0);
  };

  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const day = pbdLocal(b.t, P.tz).day;
    // ── 1. The open trade (entered on an earlier bar) ──
    if (pos && pos.iEntry < i) manage(i, b.l, b.h, b.o, false);
    // ── 2. Pending levels ──
    if (pending && !pos && i > pending.iLast) {
      const S = pending;
      if (i - S.iLast > P.expiryBars) {
        S.iEnd = i;
        S.end = 'expired';
        pending = undefined;
      } else if (!(P.onePerDay && usedDay === day)) {
        const up = S.hi + P.entryTicks * tk;
        const dn = S.lo - P.entryTicks * tk;
        const hitUp = b.h >= up;
        const hitDn = b.l <= dn;
        if (hitUp || hitDn) {
          // Path: open → nearer extreme → other extreme → close.
          const highFirst = b.h - b.o <= b.o - b.l;
          const d: 1 | -1 = hitUp && hitDn ? (highFirst ? 1 : -1) : hitUp ? 1 : -1;
          S.iEnd = i;
          pending = undefined;
          if (!sideOk(d)) S.end = 'side off';
          else {
            S.end = d === 1 ? 'long' : 'short';
            const entry = d === 1 ? Math.max(up, b.o) : Math.min(dn, b.o);
            const a = i > 0 && Number.isFinite(atr[i - 1]) ? atr[i - 1] : rng(S.iLast);
            const stop0 = entry - d * P.trailAtr * a;
            pos = { dir: d, setup: setups.indexOf(S), iEntry: i, entry, stop0, stops: [], stop: stop0, pieces: [], status: 'open', pnl: 0, r: 0, mfeR: 0 };
            trades.push(pos);
            best = entry;
            usedDay = day;
            // The rest of the entry bar after the fill. Long: the low comes after the fill only if the high came
            // first; otherwise only the way from the high down to the close. Short mirrored.
            const restLo = d === 1 && !highFirst ? Math.min(b.c, entry) : b.l;
            const restHi = d === -1 && highFirst ? Math.max(b.c, entry) : b.h;
            manage(i, restLo, restHi, entry, true);
          }
        }
      }
    }
    // ── 3. The trail moves at the close (ATR of this bar), never loosened ──
    if (pos) {
      const a = atr[i];
      if (Number.isFinite(a)) {
        const tr = best - pos.dir * P.trailAtr * a;
        pos.stop = pos.dir === 1 ? Math.max(pos.stop, tr) : Math.min(pos.stop, tr);
      }
      pos.stops.push(pos.stop);
    }
    // ── 4. A compression completed at this close ──
    run = i > 0 && stepOk(i) ? run + 1 : 1;
    if (run >= steps && rng(i) > 0) {
      if (pending && pending.iEnd === undefined) {
        pending.iEnd = i;
        pending.end = 'replaced';
      }
      const S: SnSetup = { iFirst: i - steps + 1, iLast: i, hi: b.h, lo: b.l, ranges: Array.from({ length: steps }, (_, k) => rng(i - steps + 1 + k)) };
      setups.push(S);
      if (pos) {
        S.iEnd = i;
        S.end = 'in a trade';
        pending = undefined;
      } else pending = S;
    }
  }

  const L = n - 1;
  const lastDay = L >= 0 ? pbdLocal(bars[L].t, P.tz).day : '';
  const now: SnNow = { setup: pending, run, dayUsed: P.onePerDay && usedDay === lastDay, atr: L >= 0 ? atr[L] : NaN };
  if (pending) {
    if (sideOk(1)) now.buyStop = pending.hi + P.entryTicks * tk;
    if (sideOk(-1)) now.sellStop = pending.lo - P.entryTicks * tk;
  }
  const op = pos as SnTrade | undefined;
  let stage: string;
  if (op) stage = `In a ${op.dir === 1 ? 'long' : 'short'} breakout · ${op.pieces.length} piece(s) off · trail ${P.trailAtr} ATR`;
  else if (pending) stage = now.dayUsed ? 'Compression ready · today’s trade already taken' : `Compression of ${steps} · waiting for a tick beyond the high or low`;
  else stage = `Waiting for ${steps} candles shrinking step by step (${run} so far)`;
  return { setups, trades, atr, now, stage };
}

export interface SnStats {
  trades: number;
  winRate: number;
  pfR: number;
  /** Average win ÷ average loss (R). */
  rr: number;
  sumR: number;
  avgR: number;
  maxDdR: number;
}
export function snStats(trades: readonly SnTrade[]): SnStats {
  const c = trades.filter((t) => t.status !== 'open');
  const w = c.filter((t) => t.r > 1e-9);
  const l = c.filter((t) => t.r < -1e-9);
  const gw = w.reduce((a, t) => a + t.r, 0);
  const gl = -l.reduce((a, t) => a + t.r, 0);
  let eq = 0;
  let pk = 0;
  let dd = 0;
  for (const t of c) {
    eq += t.r;
    pk = Math.max(pk, eq);
    dd = Math.max(dd, pk - eq);
  }
  return {
    trades: c.length,
    winRate: c.length ? w.length / c.length : NaN,
    pfR: gl > 0 ? gw / gl : gw > 0 ? Infinity : NaN,
    rr: w.length && l.length ? gw / w.length / (gl / l.length) : NaN,
    sumR: gw - gl,
    avgR: c.length ? (gw - gl) / c.length : NaN,
    maxDdR: dd,
  };
}
