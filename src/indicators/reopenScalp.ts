/**
 * Reopen Scalp (a gold scalper's routine at the 18:00 New York reopen after the daily maintenance break):
 *   1. Wait for the reopen: the first candle at/after 18:00 (local time of `tz`) that follows a break of ≥ breakMin
 *      minutes without candles. Its open is the reference price.
 *   2. Tick travel: the first move of triggerTicks from the reference, either way → enter that way (base size).
 *   3. Winning route: each further addTicks beyond the last fill → add (up to maxAdds); after an add the stop moves to
 *      the average fill (break-even). Exit the whole position at once when price gives back giveTicks from its best
 *      (the move stalls) or after maxHoldSec.
 *   4. Reversal route: the first leg cut at a loss (cutTicks against it, "within seconds") → flip to the other side at
 *      that price with base size. A second failure → done for the day. A winning exit also ends the day.
 *   New entries only within windowSec of the reopen.
 * Inside a candle the path is assumed open → the nearer extreme → the other extreme → close, walked one tick at a
 * time (stop orders fill at their level, a gap at the open fills at the open). On 1-second candles that is close to
 * the real path; on 1-minute candles it is a rough guess — the trader works inside the first minute.
 * Pure.
 */
import { pbdLocal } from './pbdRanges';

export interface RsBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}
export interface RsParams {
  tz: string;
  /** Reopen time (minutes of the local day) and the break before it. */
  openMin: number;
  breakMin: number;
  /** false = take the first candle at/after openMin even without a break (24-hour markets). */
  needBreak: boolean;
  tickSize: number;
  triggerTicks: number;
  cutTicks: number;
  addTicks: number;
  maxAdds: number;
  giveTicks: number;
  /** Stop to the average fill after an add. */
  beAfterAdd: boolean;
  flip: boolean;
  windowSec: number;
  maxHoldSec: number;
}
export const RS_DEFAULTS: RsParams = {
  tz: 'America/New_York',
  openMin: 18 * 60,
  breakMin: 30,
  needBreak: true,
  tickSize: 0.1,
  triggerTicks: 20,
  cutTicks: 15,
  addTicks: 20,
  maxAdds: 1,
  giveTicks: 25,
  beAfterAdd: true,
  flip: true,
  windowSec: 120,
  maxHoldSec: 74,
};

export type RsWhy = 'cut' | 'trail' | 'be' | 'time';
export interface RsFill {
  t: number;
  i: number;
  px: number;
  size: number;
}
export interface RsLeg {
  dir: 1 | -1;
  fills: RsFill[];
  iExit?: number;
  tExit?: number;
  exit?: number;
  why?: RsWhy;
  /** Price units × size. */
  pnl: number;
  best: number;
  open: boolean;
}
export interface RsSession {
  day: string;
  iOpen: number;
  ref: number;
  /** High–low of the reopen candle, in ticks. */
  rangeTicks: number;
  legs: RsLeg[];
  pnl: number;
  /** 'no move' = the trigger never came within the window. */
  end: 'win' | 'loss' | 'flat' | 'no move' | 'open';
}
export interface RsNow {
  /** Minutes until the next reopen (local clock of the last candle). */
  minsToOpen: number;
  session?: RsSession;
  inWindow: boolean;
}
export interface RsResult {
  sessions: RsSession[];
  now: RsNow;
  stage: string;
}

/** The path inside a candle: open → nearer extreme → other extreme → close. */
function pathOf(b: RsBar): number[] {
  return b.h - b.o <= b.o - b.l ? [b.o, b.h, b.l, b.c] : [b.o, b.l, b.h, b.c];
}

export function runReopenScalp(bars: readonly RsBar[], p: Partial<RsParams> = {}): RsResult {
  const P: RsParams = { ...RS_DEFAULTS, ...p };
  const n = bars.length;
  const tk = P.tickSize > 0 ? P.tickSize : 0.1;
  const round = (x: number) => Math.round(x / tk) * tk;
  const sessions: RsSession[] = [];
  let barMs = 60_000;
  for (let k = 1; k < Math.min(n, 30); k++) {
    const dt = bars[k].t - bars[k - 1].t;
    if (dt > 0) barMs = Math.min(barMs, dt);
  }
  let lastDay = '';
  let S: RsSession | undefined;
  let leg: RsLeg | undefined;
  let state: 'wait' | 'in' | 'done' = 'done';
  /** The state as the closures left it (TypeScript would otherwise narrow it at the call sites). */
  const cur = (): 'wait' | 'in' | 'done' => state;
  let tOpen = 0;

  const avg = (l: RsLeg) => {
    const sz = l.fills.reduce((a, f) => a + f.size, 0);
    return l.fills.reduce((a, f) => a + f.px * f.size, 0) / sz;
  };
  const stopOf = (l: RsLeg) => {
    const d = l.dir;
    let s = l.fills[0].px - d * P.cutTicks * tk;
    if (l.fills.length > 1 && P.beAfterAdd) s = d === 1 ? Math.max(s, avg(l)) : Math.min(s, avg(l));
    const trail = l.best - d * P.giveTicks * tk;
    return d === 1 ? Math.max(s, trail) : Math.min(s, trail);
  };
  const openLeg = (d: 1 | -1, i: number, t: number, px: number) => {
    leg = { dir: d, fills: [{ t, i, px, size: 1 }], pnl: 0, best: px, open: true };
    S!.legs.push(leg);
    state = 'in';
  };
  const close = (i: number, t: number, px: number, forced?: RsWhy) => {
    const l = leg!;
    l.iExit = i;
    l.tExit = t;
    l.exit = px;
    l.open = false;
    l.pnl = l.fills.reduce((a, f) => a + f.size * l.dir * (px - f.px), 0);
    const a = avg(l);
    l.why = forced ?? (l.dir * (px - a) > 1e-9 ? 'trail' : Math.abs(px - a) <= 1e-9 ? 'be' : 'cut');
    S!.pnl += l.pnl;
    leg = undefined;
    // Reversal route: the first leg cut at a loss → the other side, base size, at the same price.
    if (!forced && l.pnl < -1e-9 && P.flip && S!.legs.length < 2 && t - tOpen <= P.windowSec * 1000) openLeg(-l.dir as 1 | -1, i, t, px);
    else {
      state = 'done';
      S!.end = S!.pnl > 1e-9 ? 'win' : S!.pnl < -1e-9 ? 'loss' : 'flat';
    }
  };
  /** One price step at time t (gap = the candle's open: fills at that price). */
  const step = (i: number, t: number, px: number, gap: boolean) => {
    if (state === 'wait') {
      if (t - tOpen >= P.windowSec * 1000) return;
      const up = S!.ref + P.triggerTicks * tk;
      const dn = S!.ref - P.triggerTicks * tk;
      if (px >= up - 1e-9) openLeg(1, i, t, gap ? px : up);
      else if (px <= dn + 1e-9) openLeg(-1, i, t, gap ? px : dn);
      return;
    }
    if (state !== 'in' || !leg) return;
    const l = leg;
    const d = l.dir;
    const s = stopOf(l);
    if (d * (px - s) <= 1e-9) {
      close(i, t, gap ? px : s);
      return;
    }
    if (d * (px - l.best) > 0) l.best = px;
    const last = l.fills[l.fills.length - 1].px;
    if (l.fills.length - 1 < P.maxAdds && d * (px - last) >= P.addTicks * tk - 1e-9 && t - tOpen < P.windowSec * 1000) {
      l.fills.push({ t, i, px: gap ? px : round(last + d * P.addTicks * tk), size: 1 });
    }
  };

  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const loc = pbdLocal(b.t, P.tz);
    // ── A reopen? ──
    if (i > 0 && loc.day !== lastDay && loc.min >= P.openMin && loc.min < P.openMin + Math.max(1, Math.ceil(P.windowSec / 60))) {
      if (!P.needBreak || b.t - bars[i - 1].t >= P.breakMin * 60_000) {
        if (leg) close(i - 1, bars[i - 1].t + barMs, bars[i - 1].c, 'time');
        lastDay = loc.day;
        tOpen = b.t;
        S = { day: loc.day, iOpen: i, ref: b.o, rangeTicks: Math.round((b.h - b.l) / tk), legs: [], pnl: 0, end: 'no move' };
        sessions.push(S);
        state = 'wait';
      }
    }
    if (!S || state === 'done') continue;
    // ── Walk the candle ──
    const path = pathOf(b);
    step(i, b.t, path[0], true);
    for (let k = 1; k < path.length && cur() !== 'done'; k++) {
      const a = path[k - 1];
      const z = path[k];
      const nStep = Math.min(5000, Math.round(Math.abs(z - a) / tk));
      const sg = Math.sign(z - a);
      for (let s = 1; s <= nStep && cur() !== 'done'; s++) step(i, b.t, a + sg * s * tk, false);
    }
    // ── Time limits at the candle's end ──
    const tEnd = b.t + barMs;
    if (cur() === 'in' && leg && tEnd - leg.fills[0].t >= P.maxHoldSec * 1000) close(i, tEnd, b.c, 'time');
    if (cur() === 'wait' && tEnd - tOpen >= P.windowSec * 1000) state = 'done';
  }
  if (S && cur() === 'in') S.end = 'open';

  // ── Now ──
  const L = n - 1;
  const lc = L >= 0 ? pbdLocal(bars[L].t, P.tz) : { day: '', min: 0 };
  const minsToOpen = (P.openMin - lc.min + 1440) % 1440;
  const lastS = sessions[sessions.length - 1];
  const today = lastS && lastS.day === lc.day ? lastS : undefined;
  const inWindow = !!today && bars[L].t + barMs - bars[today.iOpen].t < P.windowSec * 1000;
  const now: RsNow = { minsToOpen, session: today, inWindow };
  let stage: string;
  const openLegNow = today?.legs.find((x) => x.open);
  const hhmm = `${String(Math.floor(P.openMin / 60)).padStart(2, '0')}:${String(P.openMin % 60).padStart(2, '0')}`;
  if (openLegNow) stage = `In a ${openLegNow.dir === 1 ? 'long' : 'short'} · ${openLegNow.fills.length} fill(s)${today!.legs.length > 1 ? ' · flipped' : ''}`;
  else if (inWindow && today && !today.legs.length) stage = `Reopen · waiting for ${P.triggerTicks} ticks of travel`;
  else if (today) stage = `Done for today (${today.end})`;
  else stage = `Waiting for the ${hhmm} reopen · ${minsToOpen} min`;
  return { sessions, now, stage };
}

export interface RsStats {
  sessions: number;
  traded: number;
  winSessions: number;
  orders: number;
  winOrders: number;
  /** Net price units per base contract, average win ÷ average loss per session, longest hold (s), max drawdown. */
  net: number;
  winLoss: number;
  maxHoldSec: number;
  maxDd: number;
}
/** Per trading idea (session) and per leg ("order"); price units, before costs. */
export function rsStats(sessions: readonly RsSession[]): RsStats {
  const done = sessions.filter((s) => s.end !== 'open');
  const traded = done.filter((s) => s.legs.length);
  const wins = traded.filter((s) => s.pnl > 1e-9);
  const losses = traded.filter((s) => s.pnl < -1e-9);
  const legs = traded.flatMap((s) => s.legs).filter((l) => !l.open);
  const aw = wins.length ? wins.reduce((a, s) => a + s.pnl, 0) / wins.length : 0;
  const al = losses.length ? -losses.reduce((a, s) => a + s.pnl, 0) / losses.length : 0;
  let eq = 0;
  let peak = 0;
  let dd = 0;
  for (const s of traded) {
    eq += s.pnl;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, peak - eq);
  }
  return {
    sessions: done.length,
    traded: traded.length,
    winSessions: wins.length,
    orders: legs.length,
    winOrders: legs.filter((l) => l.pnl > 1e-9).length,
    net: traded.reduce((a, s) => a + s.pnl, 0),
    winLoss: al > 0 ? aw / al : aw > 0 ? Infinity : NaN,
    maxHoldSec: legs.reduce((m, l) => Math.max(m, ((l.tExit ?? 0) - l.fills[0].t) / 1000), 0),
    maxDd: dd,
  };
}
