/**
 * SMC / ICT (LIST A §3) and Wyckoff: order blocks, FVGs, BOS/CHoCH, liquidity sweeps (equal highs/lows and prior
 * session highs/lows), premium/discount, kill-zone FVGs, Silver Bullet, Power of 3 (AMD), OTE, Judas swing,
 * Wyckoff spring/upthrust and SOS/SOW, plus the ICT/TH3-style sweep → CHoCH → FVG model (LIST B §2).
 * ICT windows use New York time via Intl (DST-correct); the Asian range uses Tokyo time.
 */
import { Detector, Dir, Params, SetupSignal } from '../../types';
import {
  P_BUF, Prep, atrAt, bear, body, bull, confluence, days, define, fmtP, inWin, memo, mk, mgmt, nextSwing, num, pivots, structure, tzArr, volSma,
} from './core';

const SMC = 'SMC / ICT';
const NY = 'America/New_York';
const TOKYO = 'Asia/Tokyo';
const LONDON = 'Europe/London';

// ── Shared: FVGs, zone retests, BOS events, kill zones ─────────────────────────────────────────────────

export interface Gap { i: number; dir: Dir; top: number; bot: number }

export function fvgs(P: Prep, minAtr = 0.2): Gap[] {
  return memo(P, `fvg${minAtr}`, () => {
    const out: Gap[] = [];
    for (let i = Math.max(2, P.S); i <= P.L; i++) {
      const a = minAtr * atrAt(P, i);
      if (P.l[i] - P.h[i - 2] >= a && P.l[i] - P.h[i - 2] > 0) out.push({ i, dir: 'long', top: P.l[i], bot: P.h[i - 2] });
      if (P.l[i - 2] - P.h[i] >= a && P.l[i - 2] - P.h[i] > 0) out.push({ i, dir: 'short', top: P.l[i - 2], bot: P.h[i] });
    }
    return out;
  });
}

/** First return into [bot, top] after bar `from`: triggered when the LAST bar is that first touch and did not close through. */
export function zoneRetest(P: Prep, dir: Dir, top: number, bot: number, from: number, maxAge: number): 'forming' | 'triggered' | null {
  for (let i = from + 1; i <= P.L; i++) {
    const through = dir === 'long' ? P.c[i] < bot : P.c[i] > top;
    const touch = dir === 'long' ? P.l[i] <= top : P.h[i] >= bot;
    if (touch) return i === P.L && !through ? 'triggered' : null;
    if (through) return null;
  }
  return P.L - from <= maxAge ? 'forming' : null;
}

export interface BosEvent { i: number; dir: Dir; kind: 'BOS' | 'CHoCH'; level: number; origin: number; originI: number }

/** Close-based structure breaks of the last confirmed k-fractal swing; CHoCH when it flips the prior trend. */
export function bosEvents(P: Prep, k = 3): BosEvent[] {
  return memo(P, `bos${k}`, () => {
    const st = structure(P, k);
    const out: BosEvent[] = [];
    let trend = 0, brokenH = -1, brokenL = -1;
    for (let i = Math.max(1, P.S); i <= P.L; i++) {
      if (st.shI[i] >= 0 && st.shI[i] !== brokenH && P.c[i] > st.shP[i]) {
        brokenH = st.shI[i];
        let oi = st.shI[i];
        for (let j = st.shI[i]; j <= i; j++) if (P.l[j] < P.l[oi]) oi = j;
        out.push({ i, dir: 'long', kind: trend === -1 ? 'CHoCH' : 'BOS', level: st.shP[i], origin: P.l[oi], originI: oi });
        trend = 1;
      }
      if (st.slI[i] >= 0 && st.slI[i] !== brokenL && P.c[i] < st.slP[i]) {
        brokenL = st.slI[i];
        let oi = st.slI[i];
        for (let j = st.slI[i]; j <= i; j++) if (P.h[j] > P.h[oi]) oi = j;
        out.push({ i, dir: 'short', kind: trend === 1 ? 'CHoCH' : 'BOS', level: st.slP[i], origin: P.h[oi], originI: oi });
        trend = -1;
      }
    }
    return out;
  });
}

/** ICT kill zones in New York time: London 02:00–05:00, New York 07:00–10:00. */
export function killZone(P: Prep, i: number): 'London' | 'New York' | null {
  const m = tzArr(P, NY).min[i];
  return inWin(m, 120, 180) ? 'London' : inWin(m, 420, 180) ? 'New York' : null;
}

/** Daily bias from the prior New York day: close above its midpoint = bullish. */
export function dailyBias(P: Prep): Dir | null {
  const { list } = days(P, NY);
  if (list.length < 2) return null;
  const d = list[list.length - 2];
  return d.c > (d.h + d.l) / 2 ? 'long' : d.c < (d.h + d.l) / 2 ? 'short' : null;
}

function emitGap(P: Prep, p: Params, id: string, g: Gap, score: number, extra: string[], maxAge: number, label = 'FVG', allow?: (i: number) => boolean): SetupSignal | null {
  const st = zoneRetest(P, g.dir, g.top, g.bot, g.i, maxAge);
  if (!st || (allow && !allow(P.L))) return null;
  const s = g.dir === 'long' ? 1 : -1;
  const buf = num(p, 'buf', 0.25) * P.A;
  const stop = (g.dir === 'long' ? Math.min(P.l[g.i - 2], P.l[g.i - 1]) : Math.max(P.h[g.i - 2], P.h[g.i - 1])) - s * buf;
  const entry = g.dir === 'long' ? g.top : g.bot;
  let ext = g.dir === 'long' ? P.h[g.i] : P.l[g.i];
  for (let i = g.i; i < P.L; i++) ext = g.dir === 'long' ? Math.max(ext, P.h[i]) : Math.min(ext, P.l[i]);
  const cf = confluence(P, g.dir);
  return mk(id, P, {
    dir: g.dir, state: st, anchor: P.t[g.i], score: score + cf.pts, type: 'limit', entry, zone: [g.bot, g.top], stop,
    targets: [ext, nextSwing(P, ext, g.dir)].filter((x): x is number => x !== undefined),
    reasons: [`${g.dir === 'long' ? 'Bullish' : 'Bearish'} ${label} ${fmtP(P, g.bot)}–${fmtP(P, g.top)}`, ...extra, ...cf.reasons, ...(st === 'triggered' ? ['First retest of the gap (limit filled)'] : [])],
    waitingFor: [`a first retest of the gap at ${fmtP(P, entry)}`],
    how: `Limit at the gap edge ${fmtP(P, entry)} (CE = ${fmtP(P, (g.top + g.bot) / 2)} for a better fill).`,
    invalidation: `A close ${g.dir === 'long' ? 'below' : 'above'} ${fmtP(P, g.dir === 'long' ? g.bot : g.top)} (gap filled through).`,
    management: mgmt(g.dir, { extra: 'TP1 = the displacement extreme (liquidity).' }), expires: maxAge,
  });
}

// ── Order blocks ─────────────────────────────────────────────────────────────────────────────────────────

function orderBlocks(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const out: Array<SetupSignal | null> = [];
  const disp = num(p, 'dispAtr', 1.2), maxAge = num(p, 'maxAge', 80), buf = num(p, 'buf', 0.25) * P.A;
  const done = new Set<Dir>();
  const ev = bosEvents(P, 3);
  for (let e = ev.length - 1; e >= 0 && done.size < 2; e--) {
    const x = ev[e];
    if (done.has(x.dir) || P.L - x.i > maxAge) continue;
    const s = x.dir === 'long' ? 1 : -1;
    // displacement: the break bar or the 3 bars into it move ≥ disp×ATR
    const move = (P.c[x.i] - P.o[Math.max(0, x.i - 2)]) * s;
    if (body(P, x.i) < disp * atrAt(P, x.i) && move < 1.6 * disp * atrAt(P, x.i)) continue;
    let ob = -1;
    for (let j = x.i - 1; j >= Math.max(0, x.i - 8); j--) if (x.dir === 'long' ? bear(P, j) : bull(P, j)) { ob = j; break; }
    if (ob < 0) continue;
    done.add(x.dir);
    const top = P.h[ob], bot = P.l[ob];
    const st = zoneRetest(P, x.dir, top, bot, x.i, maxAge);
    if (!st) continue;
    let ext = P.h[x.i];
    for (let i = x.i; i < P.L; i++) ext = x.dir === 'long' ? Math.max(ext, P.h[i]) : Math.min(ext, P.l[i]);
    const kz = killZone(P, P.L);
    const cf = confluence(P, x.dir);
    out.push(mk(id, P, {
      dir: x.dir, state: st, anchor: P.t[ob], score: 50 + (x.kind === 'CHoCH' ? 5 : 8) + (kz ? 8 : 0) + cf.pts, type: 'limit',
      entry: x.dir === 'long' ? top : bot, zone: [bot, top], stop: (x.dir === 'long' ? bot : top) - s * buf,
      targets: [ext, nextSwing(P, ext, x.dir)].filter((y): y is number => y !== undefined),
      reasons: [`${x.dir === 'long' ? 'Bullish' : 'Bearish'} order block (last opposite candle before the ${x.kind} of ${fmtP(P, x.level)})`, 'Displacement through structure', ...(kz ? [`In the ${kz} kill zone`] : []), ...cf.reasons],
      waitingFor: [`price to return into the block ${fmtP(P, bot)}–${fmtP(P, top)}`],
      how: `Limit at the block edge ${fmtP(P, x.dir === 'long' ? top : bot)}; mean threshold ${fmtP(P, (top + bot) / 2)}.`,
      invalidation: `A close beyond the block (${fmtP(P, x.dir === 'long' ? bot : top)}).`,
      management: mgmt(x.dir, { extra: 'TP1 = displacement extreme.' }), expires: maxAge,
    }));
  }
  return out;
}

// ── FVG, kill-zone FVG, Silver Bullet ───────────────────────────────────────────────────────────────────

function fvgDet(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const gaps = fvgs(P, num(p, 'minAtr', 0.3));
  const out: Array<SetupSignal | null> = [];
  const count: Record<Dir, number> = { long: 0, short: 0 };
  const maxAge = num(p, 'maxAge', 40);
  for (let k = gaps.length - 1; k >= 0 && P.L - gaps[k].i <= maxAge; k--) {
    const g = gaps[k];
    if (count[g.dir] >= 2) continue;
    const kz = killZone(P, g.i);
    const s = emitGap(P, p, id, g, 48 + (kz ? 8 : 0), kz ? [`Created in the ${kz} kill zone`] : [], maxAge);
    if (s) { out.push(s); count[g.dir]++; }
  }
  return out;
}

function killzoneFvg(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const bias = dailyBias(P);
  const gaps = fvgs(P, num(p, 'minAtr', 0.3));
  for (let k = gaps.length - 1; k >= 0; k--) {
    const g = gaps[k];
    if (P.L - g.i > 30) break;
    const kz = killZone(P, g.i);
    if (!kz || (bias && g.dir !== bias)) continue;
    return [emitGap(P, p, id, g, 55 + (bias ? 8 : 0), [`Formed in the ${kz} kill zone (New York time)`, ...(bias ? ['Aligned with the prior-day bias'] : [])], 30, 'FVG', (i) => killZone(P, i) !== null)];
  }
  return [];
}

function silverBullet(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const ny = tzArr(P, NY);
  const inSB = (i: number) => inWin(ny.min[i], 600, 60) && ny.day[i] === ny.day[P.L];
  if (!inSB(P.L)) return [];
  const gaps = fvgs(P, num(p, 'minAtr', 0.2));
  const out: Array<SetupSignal | null> = [];
  for (let k = gaps.length - 1; k >= 0 && out.length < 2; k--) {
    const g = gaps[k];
    if (!inSB(g.i)) { if (ny.day[g.i] !== ny.day[P.L] || ny.min[g.i] < 600) break; continue; }
    const s = emitGap(P, p, id, g, 58, ['FVG formed inside the 10:00–11:00 New York Silver Bullet window'], 60, 'FVG', inSB);
    if (s) out.push(s);
  }
  return out;
}

// ── BOS / CHoCH ──────────────────────────────────────────────────────────────────────────────────────────

function bosChoch(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const ev = bosEvents(P, num(p, 'k', 3));
  const out: Array<SetupSignal | null> = [];
  const buf = num(p, 'buf', 0.25) * P.A;
  const st = structure(P, num(p, 'k', 3));
  const last = ev[ev.length - 1];
  if (last && last.i === P.L) {
    const s = last.dir === 'long' ? 1 : -1;
    const opp = last.dir === 'long' ? st.slP[P.L] : st.shP[P.L];
    let stop = Number.isFinite(opp) && (P.c[P.L] - opp) * s > 0 ? opp : last.origin;
    if ((P.c[P.L] - stop) * s > 4 * P.A) stop = last.origin;
    const cf = confluence(P, last.dir);
    out.push(mk(id, P, {
      dir: last.dir, state: 'triggered', anchor: P.t[last.i], score: 48 + (last.kind === 'CHoCH' ? 4 : 10) + (body(P, P.L) > P.A ? 6 : 0) + cf.pts,
      entry: P.c[P.L], stop: stop - s * buf, targets: [nextSwing(P, P.c[P.L], last.dir)].filter((x): x is number => x !== undefined),
      reasons: [`${last.kind}: close ${last.dir === 'long' ? 'above' : 'below'} swing ${fmtP(P, last.level)}`, ...cf.reasons],
      how: `Enter on the break close, or better: a limit at 50% of the break leg (${fmtP(P, (P.c[P.L] + last.origin) / 2)}).`,
      invalidation: `A close back ${last.dir === 'long' ? 'below' : 'above'} ${fmtP(P, last.level)}.`, management: mgmt(last.dir),
      meta: { kind: last.kind },
    }));
  }
  // forming: pressing an unbroken swing in the current trend direction
  const trendDir = last?.dir;
  if (trendDir && !(last && last.i === P.L)) {
    const s = trendDir === 'long' ? 1 : -1;
    const lvl = trendDir === 'long' ? st.shP[P.L] : st.slP[P.L];
    const brokenAlready = ev.some((e) => e.dir === trendDir && e.level === lvl);
    if (Number.isFinite(lvl) && !brokenAlready && (lvl - P.c[P.L]) * s > 0 && (lvl - P.c[P.L]) * s <= 0.4 * P.A) {
      const opp = trendDir === 'long' ? st.slP[P.L] : st.shP[P.L];
      out.push(mk(id, P, {
        dir: trendDir, state: 'forming', anchor: P.t[trendDir === 'long' ? st.shI[P.L] : st.slI[P.L]], score: 42, type: 'stop', entry: lvl + s * 0.05 * P.A,
        stop: (Number.isFinite(opp) ? opp : P.c[P.L] - s * 2 * P.A) - s * buf, targets: [],
        reasons: [`Trend ${trendDir === 'long' ? 'up' : 'down'}; price pressing swing ${fmtP(P, lvl)}`],
        waitingFor: [`a close ${trendDir === 'long' ? 'above' : 'below'} ${fmtP(P, lvl)} (BOS)`],
        how: 'Wait for a candle close through the swing, then enter on the close or the 50% pullback.', invalidation: 'Price rejects and breaks the opposite swing.', management: mgmt(trendDir), expires: 6,
      }));
    }
  }
  return out;
}

// ── Liquidity sweeps ────────────────────────────────────────────────────────────────────────────────────

/** Sweep of `lvl` (side 'high' = buy-side liquidity above): wick/close through, then close back inside. */
export function sweepSignal(P: Prep, p: Params, id: string, lvl: number, side: 'high' | 'low', anchor: number, label: string, establishedAt: number, target?: number): SetupSignal | null {
  const L = P.L;
  const dir: Dir = side === 'high' ? 'short' : 'long';
  const s = dir === 'long' ? 1 : -1;
  const beyond = (i: number) => (side === 'high' ? P.h[i] > lvl : P.l[i] < lvl);
  const closedBeyond = (i: number) => (side === 'high' ? P.c[i] > lvl : P.c[i] < lvl);
  // the level must be untouched between when it was established and the sweep (bars before L-1)
  for (let i = establishedAt + 1; i < L - 1; i++) if (beyond(i)) return null;
  const buf = num(p, 'buf', 0.25) * P.A;
  const ext = side === 'high' ? Math.max(P.h[L], P.h[L - 1]) : Math.min(P.l[L], P.l[L - 1]);
  const cf = confluence(P, dir);
  const kz = killZone(P, L);
  const reasons = [label, ...(kz ? [`In the ${kz} kill zone`] : []), ...cf.reasons];
  const sweptPrev = beyond(L - 1);
  const swept = beyond(L) || sweptPrev;
  if (!swept) return null;
  if (sweptPrev && !closedBeyond(L - 1)) return null; // L-1 already was a complete sweep bar (signalled then)
  if (sweptPrev && closedBeyond(L - 1) && closedBeyond(L)) return null; // two closes beyond = acceptance, not a sweep
  if (!closedBeyond(L)) {
    const depth = Math.abs(ext - lvl);
    return mk(id, P, {
      dir, state: 'triggered', anchor, score: 52 + (kz ? 8 : 0) + (depth < 0.6 * P.A ? 5 : 0) + cf.pts, entry: P.c[L], stop: ext - s * buf,
      targets: target !== undefined ? [target] : [nextSwing(P, P.c[L], dir)].filter((x): x is number => x !== undefined),
      reasons: [...reasons, `Wick through ${fmtP(P, lvl)} and a close back inside`],
      how: 'Enter at the close back inside the level (stop hunt reversal).', invalidation: `A new extreme beyond ${fmtP(P, ext)}.`,
      management: mgmt(dir, { extra: 'Exit if price closes back beyond the swept level.' }),
    });
  }
  return mk(id, P, {
    dir, state: 'forming', anchor, score: 40 + cf.pts, type: 'stop', entry: lvl - s * 0.02 * P.A, stop: ext - s * buf, targets: target !== undefined ? [target] : [],
    reasons, waitingFor: [`a close back ${side === 'high' ? 'below' : 'above'} the swept ${side} ${fmtP(P, lvl)}`],
    how: 'Only act if the next bar closes back inside the level.', invalidation: 'A second close beyond the level (true breakout).', management: mgmt(dir), expires: 2,
  });
}

function sweepEqual(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const tol = num(p, 'eqTol', 0.15) * P.A;
  const pv = pivots(P, 2).filter((x) => x.conf <= P.L - 1 && P.L - x.i <= num(p, 'look', 150));
  const out: Array<SetupSignal | null> = [];
  for (const side of ['high', 'low'] as const) {
    const ps = pv.filter((x) => x.kind === side);
    let best: { lvl: number; i0: number; last: number; n: number } | null = null;
    for (let a = ps.length - 1; a >= 1 && !best; a--) {
      for (let b = a - 1; b >= 0; b--) {
        if (ps[a].i - ps[b].i < 3 || Math.abs(ps[a].p - ps[b].p) > tol) continue;
        const lvl = side === 'high' ? Math.max(ps[a].p, ps[b].p) : Math.min(ps[a].p, ps[b].p);
        let clean = true; // nothing traded through between the two pivots
        for (let i = ps[b].i + 1; i < ps[a].i; i++) if (side === 'high' ? P.h[i] > lvl : P.l[i] < lvl) { clean = false; break; }
        if (clean) { best = { lvl, i0: ps[b].i, last: ps[a].i, n: 2 }; break; }
      }
    }
    if (!best) continue;
    out.push(sweepSignal(P, p, id, best.lvl, side, P.t[best.i0], `Equal ${side}s at ${fmtP(P, best.lvl)} (resting stops)`, best.last));
  }
  return out;
}

interface SessLevel { lvl: number; side: 'high' | 'low'; name: string; at: number; anchor: number }

/** Prior-day H/L (ctx.tz) and the latest completed Asian (Tokyo 09:00–15:00) and London (08:00–16:00) session H/L. */
export function sessionLevels(P: Prep): SessLevel[] {
  return memo(P, 'sessLv', () => {
    const out: SessLevel[] = [];
    const { list } = days(P, P.ctx.tz);
    if (list.length >= 2) {
      const d = list[list.length - 2];
      let hi = d.i0, lo = d.i0;
      for (let i = d.i0; i <= d.i1; i++) { if (P.h[i] >= P.h[hi]) hi = i; if (P.l[i] <= P.l[lo]) lo = i; }
      out.push({ lvl: d.h, side: 'high', name: 'Prior-day high', at: d.i1, anchor: P.t[hi] }, { lvl: d.l, side: 'low', name: 'Prior-day low', at: d.i1, anchor: P.t[lo] });
    }
    for (const [tz, start, len, name] of [[TOKYO, 540, 360, 'Asian session'], [LONDON, 480, 480, 'London session']] as const) {
      const r = lastCompletedSession(P, tz, start, len);
      if (!r) continue;
      out.push({ lvl: r.h, side: 'high', name: `${name} high`, at: r.i1, anchor: P.t[r.hi] }, { lvl: r.l, side: 'low', name: `${name} low`, at: r.i1, anchor: P.t[r.lo] });
    }
    return out;
  });
}

/** Most recent session window [start, start+len) local in `tz` that has fully closed before bar L. */
export function lastCompletedSession(P: Prep, tz: string, start: number, len: number): { i0: number; i1: number; h: number; l: number; hi: number; lo: number } | null {
  const z = tzArr(P, tz);
  let i = P.L;
  while (i >= 0 && inWin(z.min[i], start, len)) i--; // skip the in-progress session
  while (i >= 0 && !inWin(z.min[i], start, len)) i--;
  if (i < 0) return null;
  const i1 = i;
  let hi = i, lo = i;
  while (i >= 0 && inWin(z.min[i], start, len) && P.t[i1] - P.t[i] < len * 60_000) {
    if (P.h[i] >= P.h[hi]) hi = i;
    if (P.l[i] <= P.l[lo]) lo = i;
    i--;
  }
  return { i0: i + 1, i1, h: P.h[hi], l: P.l[lo], hi, lo };
}

function sweepSession(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  return sessionLevels(P).map((x) => sweepSignal(P, p, id, x.lvl, x.side, x.anchor, `${x.name} ${fmtP(P, x.lvl)} swept`, x.at));
}

// ── Premium / discount ──────────────────────────────────────────────────────────────────────────────────

function premiumDiscount(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const st = structure(P, num(p, 'k', 5));
  const L = P.L, hi = st.shP[L], lo = st.slP[L];
  if (!Number.isFinite(hi) || !Number.isFinite(lo) || hi - lo < 3 * P.A) return [];
  const ev = bosEvents(P, num(p, 'k', 5));
  const trend = ev.length ? ev[ev.length - 1].dir : null;
  if (!trend) return [];
  const eq = (hi + lo) / 2, buf = num(p, 'buf', 0.25) * P.A;
  const s = trend === 'long' ? 1 : -1;
  const pos = (P.c[L] - lo) / (hi - lo);
  const inZone = trend === 'long' ? pos <= 0.5 && P.c[L] > lo : pos >= 0.5 && P.c[L] < hi;
  if (!inZone) return [];
  const deep = trend === 'long' ? pos <= 0.3 : pos >= 0.7;
  const turn = trend === 'long' ? P.c[L] > P.h[L - 1] && bull(P, L) : P.c[L] < P.l[L - 1] && bear(P, L);
  const anchor = P.t[trend === 'long' ? st.slI[L] : st.shI[L]];
  const reasons = [`Dealing range ${fmtP(P, lo)}–${fmtP(P, hi)}, equilibrium ${fmtP(P, eq)}`, `Price in ${trend === 'long' ? 'discount' : 'premium'} (${(pos * 100).toFixed(0)}% of range), structure ${trend === 'long' ? 'bullish' : 'bearish'}`, ...(deep ? ['Deep (OTE area)'] : [])];
  const cf = confluence(P, trend);
  const stop = (trend === 'long' ? lo : hi) - s * buf;
  const tg = [eq, trend === 'long' ? hi : lo];
  if (turn) {
    return [mk(id, P, { dir: trend, state: 'triggered', anchor, score: 50 + (deep ? 10 : 0) + cf.pts, entry: P.c[L], stop, targets: tg, reasons: [...reasons, 'Turn bar closed beyond the prior bar', ...cf.reasons],
      how: 'Enter at the close of the turn bar inside the discount/premium half.', invalidation: `Range ${trend === 'long' ? 'low' : 'high'} broken.`, management: mgmt(trend, { extra: 'TP1 = equilibrium, TP2 = opposite end of the range.' }) })];
  }
  return [mk(id, P, { dir: trend, state: 'forming', anchor, score: 38 + (deep ? 8 : 0) + cf.pts, type: 'stop', entry: trend === 'long' ? P.h[L] : P.l[L], stop, targets: tg, reasons,
    waitingFor: [`a close ${trend === 'long' ? 'above' : 'below'} the prior bar ${trend === 'long' ? 'high' : 'low'} (turn)`], how: 'Wait for a turn bar while in the discount/premium half.',
    invalidation: 'Range extreme broken.', management: mgmt(trend), expires: 10 })];
}

// ── Power of 3 / AMD ─────────────────────────────────────────────────────────────────────────────────────

function amd(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const ny = tzArr(P, NY), tk = tzArr(P, TOKYO);
  const L = P.L, D = ny.day[L], m = ny.min[L];
  if (!(m >= 300 && m < 660)) return []; // after London KZ, until 11:00 NY
  let aHi = -Infinity, aLo = Infinity, lHi = -Infinity, lLo = Infinity, aN = 0, lN = 0, aStart = -1;
  let i = L;
  for (; i >= 0 && ny.day[i] >= D - 1; i--) {
    if (tk.day[i] === D && inWin(tk.min[i], 540, 360)) { aHi = Math.max(aHi, P.h[i]); aLo = Math.min(aLo, P.l[i]); aN++; aStart = i; }
    if (ny.day[i] === D && inWin(ny.min[i], 120, 180)) { lHi = Math.max(lHi, P.h[i]); lLo = Math.min(lLo, P.l[i]); lN++; }
  }
  if (aN < 2 || lN < 1) return [];
  const sweptLo = lLo < aLo, sweptHi = lHi > aHi;
  if (sweptLo === sweptHi) return [];
  const dir: Dir = sweptLo ? 'long' : 'short';
  const s = dir === 'long' ? 1 : -1;
  const buf = num(p, 'buf', 0.25) * P.A;
  const range = aHi - aLo, mid = (aHi + aLo) / 2;
  const stop = (dir === 'long' ? lLo : lHi) - s * buf;
  // trigger: first NY-window (07:00–11:00) bar with a displacement close beyond the prior bar, back inside / beyond the Asia mid
  let trig = -1;
  for (let j = L; j >= 1 && ny.day[j] === D && ny.min[j] >= 420; j--) {
    const ok = inWin(ny.min[j], 420, 240) && body(P, j) >= 0.6 * atrAt(P, j) && (P.c[j] - P.c[j - 1]) * s > 0 && (P.c[j] - (dir === 'long' ? P.h[j - 1] : P.l[j - 1])) * s > 0 && (P.c[j] - mid) * s > -0.25 * range;
    if (ok) trig = j;
  }
  const reasons = [`Accumulation: Asian range ${fmtP(P, aLo)}–${fmtP(P, aHi)}`, `Manipulation: London swept the Asian ${sweptLo ? 'low' : 'high'} (${fmtP(P, sweptLo ? lLo : lHi)})`];
  const tg = [dir === 'long' ? aHi : aLo, dir === 'long' ? aHi + range : aLo - range];
  const anchor = P.t[aStart];
  if (trig === L) {
    return [mk(id, P, { dir, state: 'triggered', anchor, score: 62, entry: P.c[L], stop, targets: tg, reasons: [...reasons, 'Distribution: New York displacement in the opposite direction'],
      how: 'Enter at the close of the NY displacement bar.', invalidation: 'Price takes out the London manipulation extreme.', management: mgmt(dir, { time: 'flat by the New York close' }) })];
  }
  if (trig >= 0) return [];
  return [mk(id, P, { dir, state: 'forming', anchor, score: 45, type: 'stop', entry: dir === 'long' ? P.h[L] : P.l[L], stop, targets: tg, reasons,
    waitingFor: ['a New York (07:00–11:00 NY) displacement close against the London sweep'], how: 'Wait for NY to displace away from the manipulation extreme.',
    invalidation: 'London extreme taken out again.', management: mgmt(dir), expires: 24 })];
}

// ── OTE ─────────────────────────────────────────────────────────────────────────────────────────────────

function ote(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const ev = bosEvents(P, 3);
  const last = ev[ev.length - 1];
  if (!last || P.L - last.i > num(p, 'maxAge', 60) || last.i === P.L) return [];
  const dir = last.dir, s = dir === 'long' ? 1 : -1;
  let ext = dir === 'long' ? -Infinity : Infinity, extI = last.i;
  for (let i = last.i; i < P.L; i++) if ((dir === 'long' ? P.h[i] > ext : P.l[i] < ext)) { ext = dir === 'long' ? P.h[i] : P.l[i]; extI = i; }
  const leg = Math.abs(ext - last.origin);
  if (leg < 2 * P.A) return [];
  const lvl = (r: number) => ext - s * leg * r;
  const p62 = lvl(0.62), p705 = lvl(0.705), p79 = lvl(0.79);
  for (let i = extI + 1; i < P.L; i++) if (dir === 'long' ? P.l[i] <= p705 : P.h[i] >= p705) return []; // already filled earlier
  for (let i = extI + 1; i <= P.L; i++) if ((dir === 'long' ? P.l[i] <= last.origin : P.h[i] >= last.origin)) return [];
  const buf = num(p, 'buf', 0.25) * P.A;
  const stop = last.origin - s * buf;
  const tg = [ext, ext + s * 0.272 * leg, ext + s * 0.618 * leg];
  const reasons = [`${last.kind} at ${fmtP(P, last.level)}; impulse ${fmtP(P, last.origin)} → ${fmtP(P, ext)}`, `OTE zone 62–79%: ${fmtP(P, p62)}–${fmtP(P, p79)} (70.5% = ${fmtP(P, p705)})`];
  const kz = killZone(P, P.L);
  const touched = dir === 'long' ? P.l[P.L] <= p705 : P.h[P.L] >= p705;
  return [mk(id, P, {
    dir, state: touched ? 'triggered' : 'forming', anchor: P.t[last.i], score: (touched ? 58 : 44) + (kz ? 8 : 0), type: 'limit', entry: p705, zone: [p62, p79], stop, targets: tg,
    reasons: [...reasons, ...(kz ? [`In the ${kz} kill zone`] : []), ...(touched ? ['Price reached 70.5% (limit filled)'] : [])],
    waitingFor: [`a retracement into ${fmtP(P, p62)}–${fmtP(P, p79)}`], how: `Limit at 70.5% (${fmtP(P, p705)}), stop beyond the 100% (impulse origin).`,
    invalidation: `Impulse origin ${fmtP(P, last.origin)} broken.`, management: mgmt(dir, { extra: 'TP1 = impulse extreme, then −27% / −62% extensions.' }), expires: 30,
  })];
}

// ── Judas swing ─────────────────────────────────────────────────────────────────────────────────────────

function judas(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const ny = tzArr(P, NY);
  const L = P.L, D = ny.day[L];
  if (ny.min[L] >= 300) return [];
  const bias = dailyBias(P);
  if (!bias) return [];
  let i0 = L;
  while (i0 > 0 && ny.day[i0 - 1] === D) i0--;
  if (ny.day[i0] !== D) return [];
  const mo = P.o[i0];
  const s = bias === 'long' ? 1 : -1;
  const far = (i: number) => (bias === 'long' ? P.l[i] : P.h[i]);
  let ext = mo, extI = i0;
  for (let i = i0; i <= L; i++) if ((far(i) - ext) * s < 0) { ext = far(i); extI = i; }
  if ((mo - ext) * s < num(p, 'minAtr', 1) * P.A) return [];
  const buf = num(p, 'buf', 0.25) * P.A;
  const { list } = days(P, NY);
  const prev = list.length >= 2 ? list[list.length - 2] : undefined;
  const tg = prev ? [bias === 'long' ? prev.h : prev.l] : [];
  const reasons = [`Prior-day bias ${bias === 'long' ? 'bullish' : 'bearish'}`, `Fake move ${bias === 'long' ? 'below' : 'above'} the New York midnight open ${fmtP(P, mo)} to ${fmtP(P, ext)}`];
  // trigger: first close back through the midnight open inside the London kill zone, after the extreme
  let first = -1;
  for (let i = extI + 1; i <= L; i++) if ((P.c[i] - mo) * s > 0) { first = i; break; }
  if (first === L && inWin(ny.min[L], 120, 180)) {
    return [mk(id, P, { dir: bias, state: 'triggered', anchor: P.t[i0], score: 60, entry: P.c[L], stop: ext - s * buf, targets: tg, reasons: [...reasons, 'Closed back through the midnight open in the London kill zone'],
      how: 'Enter at the close back through the midnight open.', invalidation: 'Judas extreme taken out.', management: mgmt(bias, { time: 'exit by 11:00 New York if TP1 is not hit' }) })];
  }
  if (first >= 0) return [];
  return [mk(id, P, { dir: bias, state: 'forming', anchor: P.t[i0], score: 44, type: 'stop', entry: mo, stop: ext - s * buf, targets: tg, reasons,
    waitingFor: [`a close back ${bias === 'long' ? 'above' : 'below'} the midnight open ${fmtP(P, mo)} during 02:00–05:00 New York`], how: 'Buy/sell back through the midnight open once the fake move fails.',
    invalidation: 'No reclaim by 05:00 New York.', management: mgmt(bias), expires: 12 })];
}

// ── Wyckoff ─────────────────────────────────────────────────────────────────────────────────────────────

function tradingRange(P: Prep, n: number, end: number): { hi: number; lo: number; ok: boolean } {
  let hi = -Infinity, lo = Infinity;
  const s0 = Math.max(0, end - n + 1);
  for (let i = s0; i <= end; i++) { hi = Math.max(hi, P.h[i]); lo = Math.min(lo, P.l[i]); }
  const mid = (hi + lo) / 2;
  let crosses = 0;
  for (let i = s0 + 1; i <= end; i++) if ((P.c[i] - mid) * (P.c[i - 1] - mid) < 0) crosses++;
  const h = hi - lo;
  return { hi, lo, ok: end - s0 + 1 >= n * 0.9 && h >= 2 * P.A && h <= 12 * P.A && crosses >= 4 };
}

function springUt(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const n = num(p, 'range', 40), L = P.L;
  const tr = tradingRange(P, n, L - 2);
  if (!tr.ok) return [];
  const out: Array<SetupSignal | null> = [];
  const buf = num(p, 'buf', 0.25) * P.A, h = tr.hi - tr.lo, vs = volSma(P, 20);
  for (const dir of ['long', 'short'] as Dir[]) {
    const s = dir === 'long' ? 1 : -1;
    const edge = dir === 'long' ? tr.lo : tr.hi;
    const pierce = (i: number) => (dir === 'long' ? P.l[i] < edge : P.h[i] > edge);
    const backIn = (i: number) => (P.c[i] - edge) * s > 0;
    if (pierce(L - 1) && backIn(L - 1)) continue; // L-1 was the spring itself
    if (!(pierce(L) || pierce(L - 1)) || !backIn(L)) {
      if (pierce(L) && !backIn(L) && Math.abs(P.c[L] - edge) < P.A) {
        out.push(mk(id, P, { dir, state: 'forming', anchor: P.t[L - n], score: 40, type: 'stop', entry: edge, stop: (dir === 'long' ? P.l[L] : P.h[L]) - s * buf, targets: [(tr.hi + tr.lo) / 2, dir === 'long' ? tr.hi : tr.lo],
          reasons: [`Trading range ${fmtP(P, tr.lo)}–${fmtP(P, tr.hi)} (${n} bars)`, `Price ${dir === 'long' ? 'below the range low' : 'above the range high'}`],
          waitingFor: [`a close back inside the range (${dir === 'long' ? 'above' : 'below'} ${fmtP(P, edge)})`], how: 'Enter on the close back inside (spring/upthrust confirmation).',
          invalidation: 'Acceptance outside the range (two closes beyond).', management: mgmt(dir), expires: 3 }));
      }
      continue;
    }
    const ext = dir === 'long' ? Math.min(P.l[L], P.l[L - 1]) : Math.max(P.h[L], P.h[L - 1]);
    const vr = Number.isFinite(vs[L]) && vs[L] > 0 ? P.v[L] / vs[L] : 1;
    out.push(mk(id, P, {
      dir, state: 'triggered', anchor: P.t[L - n], score: 55 + (Math.abs(ext - edge) < 0.75 * P.A ? 6 : 0) + (vr < 1 ? 4 : 0) + confluence(P, dir).pts, entry: P.c[L], stop: ext - s * buf,
      targets: [(tr.hi + tr.lo) / 2, dir === 'long' ? tr.hi : tr.lo, dir === 'long' ? tr.hi + h : tr.lo - h],
      reasons: [`Trading range ${fmtP(P, tr.lo)}–${fmtP(P, tr.hi)}`, `${dir === 'long' ? 'Spring below the range low' : 'Upthrust above the range high'} and a close back inside`, `Volume ${vr.toFixed(1)}× average`],
      how: 'Enter at the close back inside the range; add on a low-volume test of the spring/UT.', invalidation: `Price beyond the ${dir === 'long' ? 'spring low' : 'upthrust high'} ${fmtP(P, ext)}.`,
      management: mgmt(dir, { extra: 'TP1 = range midpoint (creek), TP2 = opposite edge, TP3 = range height projected.' }),
      meta: { phase: dir === 'long' ? 'C (spring)' : 'C (UTAD)' },
    }));
  }
  return out;
}

function sosSow(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const n = num(p, 'range', 40), L = P.L;
  const tr = tradingRange(P, n, L - 1);
  if (!tr.ok) return [];
  const vs = volSma(P, 20), buf = num(p, 'buf', 0.25) * P.A, h = tr.hi - tr.lo;
  const out: Array<SetupSignal | null> = [];
  for (const dir of ['long', 'short'] as Dir[]) {
    const s = dir === 'long' ? 1 : -1;
    const edge = dir === 'long' ? tr.hi : tr.lo;
    if (!((P.c[L] - edge) * s > 0.1 * P.A && (P.c[L - 1] - edge) * s <= 0)) continue;
    const vr = Number.isFinite(vs[L]) && vs[L] > 0 ? P.v[L] / vs[L] : 0;
    if (body(P, L) < 0.7 * P.A || vr < num(p, 'minVol', 1.5)) continue;
    out.push(mk(id, P, {
      dir, state: 'triggered', anchor: P.t[L - n], score: 55 + Math.min(15, (vr - 1.5) * 10) + confluence(P, dir).pts, entry: P.c[L],
      stop: (dir === 'long' ? Math.min(P.l[L], edge - 0.25 * h) : Math.max(P.h[L], edge + 0.25 * h)) - s * buf, targets: [edge + s * h],
      reasons: [`Sign of ${dir === 'long' ? 'strength' : 'weakness'}: wide ${dir === 'long' ? 'up' : 'down'} bar out of the ${n}-bar range`, `Volume ${vr.toFixed(1)}× average`],
      how: 'Enter at the close, or on the first low-volume back-up (LPS/LPSY) to the broken edge.', invalidation: 'Close back inside the range below its upper quarter.',
      management: mgmt(dir, { extra: 'Target = range height projected from the breakout.' }),
    }));
  }
  return out;
}

// ── ICT / TH3 model: sweep → CHoCH → FVG ─────────────────────────────────────────────────────────────────

function th3Model(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const st = structure(P, 3);
  const gaps = fvgs(P, 0.2);
  const look = num(p, 'look', 60);
  const out: Array<SetupSignal | null> = [];
  for (const dir of ['long', 'short'] as Dir[]) {
    const s = dir === 'long' ? 1 : -1;
    let found = false;
    for (let sw = P.L - 2; sw >= Math.max(1, P.L - look) && !found; sw--) {
      const lvl = dir === 'long' ? st.slP[sw] : st.shP[sw];
      if (!Number.isFinite(lvl)) continue;
      const swept = dir === 'long' ? P.l[sw] < lvl && P.c[sw] > lvl : P.h[sw] > lvl && P.c[sw] < lvl;
      if (!swept) continue;
      let ch = -1;
      for (let i = sw + 1; i <= P.L; i++) {
        const opp = dir === 'long' ? st.shP[i] : st.slP[i];
        if (Number.isFinite(opp) && (P.c[i] - opp) * s > 0) { ch = i; break; }
        if ((dir === 'long' ? P.l[i] < P.l[sw] : P.h[i] > P.h[sw])) break;
      }
      if (ch < 0) continue;
      const g = [...gaps].reverse().find((x) => x.dir === dir && x.i > sw && x.i <= Math.min(P.L, ch + 2));
      if (!g) continue;
      found = true;
      const from = Math.max(g.i, ch);
      const state = zoneRetest(P, dir, g.top, g.bot, from, 30);
      if (!state) continue;
      const buf = num(p, 'buf', 0.25) * P.A;
      const ext = dir === 'long' ? P.l[sw] : P.h[sw];
      out.push(mk(id, P, {
        dir, state, anchor: P.t[sw], score: (state === 'triggered' ? 62 : 48) + (killZone(P, P.L) ? 6 : 0), type: 'limit', entry: dir === 'long' ? g.top : g.bot, zone: [g.bot, g.top],
        stop: ext - s * buf, targets: [nextSwing(P, P.c[P.L], dir)].filter((x): x is number => x !== undefined),
        reasons: [`Liquidity sweep of ${fmtP(P, lvl)}`, `CHoCH on bar ${P.L - ch} bars ago`, `FVG ${fmtP(P, g.bot)}–${fmtP(P, g.top)} in the displacement`],
        waitingFor: [`a retest of the FVG at ${fmtP(P, dir === 'long' ? g.top : g.bot)}`], how: 'Limit in the FVG created by the CHoCH displacement; stop beyond the sweep extreme.',
        invalidation: 'Sweep extreme taken out.', management: mgmt(dir, { extra: 'TP1 = opposing liquidity (last swing).' }), expires: 30,
      }));
    }
  }
  return out;
}

const NUMP = (key: string, label: string, def: number, min: number, max: number, step: number) => ({ key, label, type: 'number' as const, default: def, min, max, step });
const H = 3_600_000;

export const SMC_DETECTORS: Detector[] = [
  define({ id: 'smc_order_block', name: 'Order block (mitigation)', family: SMC, summary: 'Last opposite candle before a displacement (body ≥ 1.2×ATR) that breaks structure; limit at the block on the first return; stop beyond the block.', style: ['day', 'swing', 'scalp'], minBars: 60,
    params: [P_BUF, NUMP('dispAtr', 'Displacement body (×ATR)', 1.2, 0.5, 4, 0.1), NUMP('maxAge', 'Max bars since BOS', 80, 5, 400, 5)], run: orderBlocks }),
  define({ id: 'smc_fvg', name: 'Fair value gap retest', family: SMC, summary: '3-bar imbalance ≥ 0.3×ATR; limit at the gap edge on the first retest; stop beyond the gap candles.', style: ['scalp', 'day'], minBars: 30,
    params: [P_BUF, NUMP('minAtr', 'Min gap (×ATR)', 0.3, 0.05, 3, 0.05), NUMP('maxAge', 'Max bars', 40, 3, 300, 1)], run: fvgDet }),
  define({ id: 'smc_bos_choch', name: 'BOS / CHoCH', family: SMC, summary: 'Close through the last confirmed swing; CHoCH when it flips the prior structure. Stop beyond the opposite swing.', style: ['day', 'swing'], minBars: 40,
    params: [P_BUF, NUMP('k', 'Swing strength', 3, 2, 10, 1)], run: bosChoch }),
  define({ id: 'smc_sweep_equal', name: 'Liquidity sweep: equal highs/lows', family: SMC, summary: 'Two clean swing highs/lows within 0.15×ATR; a wick through and a close back inside triggers the reversal.', style: ['scalp', 'day'], minBars: 40,
    params: [P_BUF, NUMP('eqTol', 'Equal tolerance (×ATR)', 0.15, 0.02, 1, 0.01), NUMP('look', 'Lookback bars', 150, 20, 500, 10)], run: sweepEqual }),
  define({ id: 'smc_sweep_session', name: 'Liquidity sweep: session highs/lows', family: SMC, summary: 'Prior-day, Asian (Tokyo 09–15) and London (08–16) highs/lows swept by a wick, then a close back inside.', style: ['scalp', 'day'], minBars: 60, maxTf: 4 * H,
    params: [P_BUF], run: sweepSession }),
  define({ id: 'smc_premium_discount', name: 'Premium / discount', family: SMC, summary: 'Longs only below the 50% of the swing dealing range in bullish structure (shorts above in bearish); trigger = turn bar.', style: ['day', 'swing'], minBars: 60,
    params: [P_BUF, NUMP('k', 'Swing strength', 5, 2, 10, 1)], run: premiumDiscount }),
  define({ id: 'ict_killzone_fvg', name: 'ICT kill-zone FVG', family: SMC, summary: 'FVG formed inside the London (02–05) or New York (07–10) kill zone (New York time), with the prior-day bias; retest entry inside a kill zone.', style: ['scalp', 'day'], minBars: 60, maxTf: H,
    params: [P_BUF, NUMP('minAtr', 'Min gap (×ATR)', 0.3, 0.05, 3, 0.05)], run: killzoneFvg }),
  define({ id: 'ict_silver_bullet', name: 'ICT Silver Bullet', family: SMC, summary: 'Latest FVG inside 10:00–11:00 New York time; limit on its retest within the window.', style: ['scalp'], minBars: 30, maxTf: 15 * 60_000,
    params: [P_BUF, NUMP('minAtr', 'Min gap (×ATR)', 0.2, 0.05, 3, 0.05)], run: silverBullet }),
  define({ id: 'ict_power_of_3', name: 'ICT Power of 3 (AMD)', family: SMC, summary: 'Asian range (Tokyo 09–15), London kill zone sweeps one side, New York (07–11 NY) displaces the other way.', style: ['day'], minBars: 120, maxTf: H,
    params: [P_BUF], run: amd }),
  define({ id: 'ict_ote', name: 'ICT OTE', family: SMC, summary: 'After a BOS, limit at the 70.5% retracement inside the 62–79% zone of the impulse; stop beyond the origin; targets −27% / −62%.', style: ['day', 'swing'], minBars: 60,
    params: [P_BUF, NUMP('maxAge', 'Max bars since BOS', 60, 5, 300, 5)], run: ote }),
  define({ id: 'ict_judas', name: 'ICT Judas swing', family: SMC, summary: 'Early-session move ≥ 1×ATR against the prior-day bias from the New York midnight open, reclaimed during 02–05 NY.', style: ['day', 'scalp'], minBars: 60, maxTf: H,
    params: [P_BUF, NUMP('minAtr', 'Min fake move (×ATR)', 1, 0.2, 5, 0.1)], run: judas }),
  define({ id: 'ict_th3_model', name: 'ICT / TH3 sweep → CHoCH → FVG', family: SMC, summary: 'Liquidity sweep of a swing, then a CHoCH, then entry at the FVG left by the displacement (Trading Hub 3.0 / Fabervaale style).', style: ['scalp', 'day'], minBars: 60,
    params: [P_BUF, NUMP('look', 'Sweep lookback', 60, 10, 300, 5)], run: th3Model }),
  define({ id: 'wyckoff_spring_ut', name: 'Wyckoff spring / upthrust', family: 'Wyckoff', summary: 'Ranging (≥ 4 midline crosses, 2–12×ATR tall) for 40 bars; pierce of the edge then a close back inside.', style: ['day', 'swing'], minBars: 60,
    params: [P_BUF, NUMP('range', 'Range bars', 40, 15, 200, 5)], run: springUt }),
  define({ id: 'wyckoff_sos_sow', name: 'Wyckoff SOS / SOW', family: 'Wyckoff', summary: 'Wide bar (≥ 0.7×ATR body) closing out of the trading range on ≥ 1.5× volume; target = range height.', style: ['day', 'swing'], minBars: 60,
    params: [P_BUF, NUMP('range', 'Range bars', 40, 15, 200, 5), NUMP('minVol', 'Min relative volume', 1.5, 1, 5, 0.1)], run: sosSow }),
];
