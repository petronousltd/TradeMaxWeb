/**
 * AMT Grade — auction-market reversals at the previous cash session's value area, graded A+ / A / B / C
 * (pure, DOM-free). Chart layer: src/ui/amtGradeMount.ts.
 *
 * Context → location → trigger, as described in the interview:
 *   - Context: your macro bias (long only / short only / both, set by hand) and the market regime, classified from the
 *     last N completed sessions by directionality (net move ÷ total range) and volatility (average range vs its longer
 *     baseline): directional / rotational × low / high volatility.
 *   - Location (longs at the previous session's VAL, shorts at VAH — 70 % value area of the cash session):
 *       B = price comes to the edge and holds there;
 *       A = a failed auction: price trades beyond the edge, then comes back inside (within `maxPokeBars` candles).
 *   - Trigger, always an initiative candle back towards value (bullish for longs) with high volume and delta on its
 *     side; graded by what happened at the low:
 *       C = strong low: high volume on the way down and on the way up (no exhaustion);
 *       B = exhaustion: volume dries up at the low, then picks up back into value;
 *       A = absorption at the low (a high-volume candle with selling delta that still closes in its upper half) and
 *           extreme delta on the way back inside.
 *   - Grade = location × trigger: A+ = A·A; A = A·B or B·A; B = B·B or A·C; C = B·C.
 * Entry at the trigger candle's close; stop beyond the extreme of the move; target 1:rr (5 by default — the interview's
 * 1:5–1:7) or the POC / the other value-area edge. Out early when the initiative candle's imbalance zone (its open to
 * its body midpoint) is violated on a close or tested a third time. Flat at the session end.
 *
 * Volume is relative (× the average of the previous `volLen` candles) or absolute (contracts per candle, e.g. the ES
 * 1-minute numbers: ≥ 3 500 on the failed auction, ≤ 1 500 drying up, ≥ 3 000 back inside). Delta: the bar's own
 * (footprint / taker volume) where given, else estimated from the candle — flagged. Every decision at bar i uses bars
 * ≤ i only (no look-ahead, no repaint).
 */
import { clcValueArea, niceStep } from './clcModel';
import { dvNy } from './driftVwap';

const MIN = 60_000;

export interface AgBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v?: number;
  /** ask − bid volume (missing → estimated from the candle). */
  delta?: number;
}
export type AgGrade = 'A+' | 'A' | 'B' | 'C';
export const AG_GRADES: AgGrade[] = ['A+', 'A', 'B', 'C'];
export const gradeRank = (g: AgGrade): number => 4 - AG_GRADES.indexOf(g);
export type AgSession = 'ny' | 'utc';
export type AgTarget = 'rr' | 'poc' | 'edge';
export type AgSides = 'both' | 'long' | 'short';
export type AgRegimeFilter = 'off' | 'noCounter' | 'rotational';

export interface AgParams {
  /** Cash session that builds the value area and holds the trades: New York 09:30–16:00, or the UTC day (crypto). */
  session: AgSession;
  /** Value-area share of the session volume. */
  vaPct: number;
  /** Macro bias set by hand (context). */
  sides: AgSides;
  /** Lowest grade that is traded (the rest are shown and counted). */
  minGrade: AgGrade;
  /** "At the edge": the low within this × ATR(14) of VAL (high of VAH). */
  touchAtr: number;
  /** A failed auction trades at least this × ATR beyond the edge. */
  pokeAtr: number;
  /** The trigger must come within this many candles of the extreme. */
  maxPokeBars: number;
  volUnit: 'rel' | 'abs';
  /** Candles averaged for relative volume. */
  volLen: number;
  /** High volume (failed auction / strong low / absorption candle). */
  highVol: number;
  /** Volume drying up at the low. */
  dryVol: number;
  /** Initiative candle volume. */
  initVol: number;
  /** Initiative candle: delta ÷ volume on its side at least this. */
  initDelta: number;
  /** "Extreme" delta for the A trigger. */
  strongDelta: number;
  /** Absorption candle: delta ÷ volume against the trade at least this (sellers hitting, price held). */
  absorbDelta: number;
  target: AgTarget;
  rr: number;
  stopBufAtr: number;
  /** Out when the initiative candle's imbalance zone is violated / tested a third time. */
  clusterExit: boolean;
  /** Tries per side per session. */
  maxTries: number;
  /** New York minutes (session 'ny'): no entries after, flat at. */
  lastEntryMin: number;
  flatMin: number;
  /** Sessions in the regime read. */
  regimeSessions: number;
  regimeFilter: AgRegimeFilter;
  /** Directional when net move ÷ total range ≥ this. */
  dirMin: number;
  /** High volatility when the average range ≥ this × its baseline. */
  volHigh: number;
}

export const AG_DEFAULTS: AgParams = {
  session: 'ny',
  vaPct: 0.7,
  sides: 'both',
  minGrade: 'B',
  touchAtr: 0.3,
  pokeAtr: 0.1,
  maxPokeBars: 10,
  volUnit: 'rel',
  volLen: 20,
  highVol: 1.8,
  dryVol: 0.8,
  initVol: 1.5,
  initDelta: 0.2,
  strongDelta: 0.35,
  absorbDelta: 0.15,
  target: 'rr',
  rr: 5,
  stopBufAtr: 0.1,
  clusterExit: true,
  maxTries: 3,
  lastEntryMin: 945,
  flatMin: 955,
  regimeSessions: 10,
  regimeFilter: 'off',
  dirMin: 0.3,
  volHigh: 1.15,
};
/** The interview's ES 1-minute numbers (contracts per candle). */
export const AG_ES_1M: Partial<AgParams> = { volUnit: 'abs', highVol: 3500, dryVol: 1500, initVol: 3000 };

export interface AgVa {
  poc: number;
  vah: number;
  val: number;
}
export interface AgSessionInfo {
  day: string;
  i0: number;
  i1: number;
  /** This session's own value area (known at its end). */
  va?: AgVa;
  /** The previous session's value area — the one traded in this session. */
  ref?: AgVa;
}
export type AgStatus = 'open' | 'win' | 'loss' | 'cut' | 'flat' | 'skip';
export interface AgSetup {
  dir: 1 | -1;
  day: string;
  /** Extreme of the move and the trigger (initiative) candle. */
  iExt: number;
  iTrig: number;
  ext: number;
  edge: number;
  loc: 'A' | 'B';
  trig: 'A' | 'B' | 'C';
  grade: AgGrade;
  taken: boolean;
  why: string;
  entry: number;
  stop: number;
  target: number;
  rr: number;
  status: AgStatus;
  iExit?: number;
  exit?: number;
  exitWhy?: string;
  /** Realised R (open: marked to the last close) and price result. */
  r: number;
  pnl: number;
  /** Imbalance zone of the initiative candle. */
  zoneLo: number;
  zoneHi: number;
  /** Trigger facts (volume × average or contracts, delta ÷ volume). */
  facts: { moveVol: number; dryVol: number; trigVol: number; trigDelta: number; absorption: boolean };
}
export type AgRegimeKind = 'dirLow' | 'dirHigh' | 'rotHigh' | 'rotLow' | 'unknown';
export const AG_REGIME_LABEL: Record<AgRegimeKind, string> = {
  dirLow: 'Directional · low volatility (impulsive, shallow pullbacks)',
  dirHigh: 'Directional · high volatility (trend with deep pullbacks)',
  rotHigh: 'Rotational · high volatility (big swings inside a range)',
  rotLow: 'Rotational · low volatility (tight range)',
  unknown: 'Not enough sessions yet',
};
export interface AgRegime {
  kind: AgRegimeKind;
  /** +1 up / −1 down (directional regimes), 0 otherwise. */
  dir: 0 | 1 | -1;
  directionality: number;
  volRatio: number;
  sessions: number;
}
export interface AgWatch {
  dir: 1 | -1;
  edge: number;
  ext: number;
  iExt: number;
  poked: boolean;
}
export interface AgResult {
  barMs: number;
  sessions: AgSessionInfo[];
  setups: AgSetup[];
  trades: AgSetup[];
  /** Regime as of the last bar's session (from the sessions before it). */
  regime: AgRegime;
  /** Bars inside a cash session (−1 = outside). */
  sessionOf: Int32Array;
  watch: AgWatch[];
  stage: string;
  noVolume: boolean;
  approxDelta: boolean;
}

/** Bar interval (median step of the first bars). */
function barMsOf(bars: readonly AgBar[]): number {
  const d: number[] = [];
  for (let i = 1; i < Math.min(bars.length, 300); i++) if (bars[i].t > bars[i - 1].t) d.push(bars[i].t - bars[i - 1].t);
  d.sort((a, b) => a - b);
  return d.length ? d[d.length >> 1] : 5 * MIN;
}

/** Regime of a list of completed sessions (open, high, low, close) against a longer baseline of ranges. */
export function agRegime(sess: ReadonlyArray<{ o: number; h: number; l: number; c: number }>, n: number, dirMin: number, volHigh: number): AgRegime {
  const last = sess.slice(-n);
  if (last.length < Math.max(3, Math.ceil(n / 2))) return { kind: 'unknown', dir: 0, directionality: NaN, volRatio: NaN, sessions: last.length };
  const ranges = last.reduce((a, s) => a + (s.h - s.l), 0);
  const net = last[last.length - 1].c - last[0].o;
  const directionality = ranges > 0 ? Math.abs(net) / ranges : 0;
  const pct = (s: { h: number; l: number; c: number }) => (s.c > 0 ? (s.h - s.l) / s.c : 0);
  const avg = last.reduce((a, s) => a + pct(s), 0) / last.length;
  const base = sess.slice(-Math.max(n * 4, 40)).map(pct).sort((a, b) => a - b);
  const med = base[base.length >> 1] || avg;
  const volRatio = med > 0 ? avg / med : 1;
  const directional = directionality >= dirMin;
  const high = volRatio >= volHigh;
  const kind: AgRegimeKind = directional ? (high ? 'dirHigh' : 'dirLow') : high ? 'rotHigh' : 'rotLow';
  return { kind, dir: directional ? (net > 0 ? 1 : -1) : 0, directionality, volRatio, sessions: last.length };
}

export function runAmtGrade(bars: readonly AgBar[], params: Partial<AgParams> = {}): AgResult {
  const P: AgParams = { ...AG_DEFAULTS, ...params };
  const n = bars.length;
  const barMs = barMsOf(bars);
  const noVolume = !bars.some((b) => (b.v ?? 0) > 0);
  let approxDelta = false;
  const res: AgResult = { barMs, sessions: [], setups: [], trades: [], regime: { kind: 'unknown', dir: 0, directionality: NaN, volRatio: NaN, sessions: 0 }, sessionOf: new Int32Array(n).fill(-1), watch: [], stage: 'Waiting for data', noVolume, approxDelta };
  if (n < 3) return res;

  // ── Session of each bar ──
  const dayOf = (b: AgBar): string | undefined => {
    if (P.session === 'utc') return new Date(b.t).toISOString().slice(0, 10);
    const ny = dvNy(b.t);
    return ny.min >= 570 && ny.min < 960 ? ny.day : undefined;
  };
  const minOf = (t: number) => (P.session === 'utc' ? Math.floor((t % 86_400_000) / MIN) : dvNy(t).min);
  const lastEntry = P.session === 'utc' ? 1440 - 30 : P.lastEntryMin;
  const flatAt = P.session === 'utc' ? 1440 - 5 : P.flatMin;

  // ── ATR(14), volume measure, delta ──
  const atr = new Float64Array(n);
  {
    let a = 0;
    for (let i = 0; i < n; i++) {
      const b = bars[i];
      const tr = i ? Math.max(b.h - b.l, Math.abs(b.h - bars[i - 1].c), Math.abs(b.l - bars[i - 1].c)) : b.h - b.l;
      a = i < 14 ? (a * i + tr) / (i + 1) : (a * 13 + tr) / 14;
      atr[i] = a;
    }
  }
  const vol = (i: number) => bars[i].v ?? 0;
  const vm = new Float64Array(n); // volume measure: × the previous volLen average, or contracts
  {
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const k = Math.min(i, P.volLen);
      const avg = k ? sum / k : vol(i);
      vm[i] = P.volUnit === 'abs' ? vol(i) : avg > 0 ? vol(i) / avg : 0;
      sum += vol(i);
      if (i >= P.volLen) sum -= vol(i - P.volLen);
    }
  }
  const dShare = (i: number) => {
    const b = bars[i];
    const v = vol(i);
    if (!(v > 0)) return 0;
    let d = b.delta;
    if (d === undefined) {
      approxDelta = true;
      d = b.h > b.l ? (v * (b.c - b.o)) / (b.h - b.l) : 0;
    }
    return d / v;
  };

  // ── Profile row size (fixed from the first bars) ──
  const rs = bars
    .slice(0, 300)
    .map((b) => b.h - b.l)
    .filter((x) => x > 0)
    .sort((a, b) => a - b);
  const bs = niceStep((rs.length ? rs[rs.length >> 1] : Math.abs(bars[0].c) * 1e-3 || 1e-3) * 0.25);

  type Rows = Map<number, { v: number; d: number; tpo: number }>;
  let cur: { info: AgSessionInfo; rows: Rows; o: number; h: number; l: number; c: number } | undefined;
  const done: Array<{ o: number; h: number; l: number; c: number }> = [];
  const closeSession = () => {
    if (!cur) return;
    cur.info.va = clcValueArea(cur.rows, bs, P.vaPct);
    done.push({ o: cur.o, h: cur.h, l: cur.l, c: cur.c });
    cur = undefined;
  };

  // ── Trade / watch state ──
  let pos: AgSetup | undefined;
  let zoneTouches = 0;
  let zoneAway = false;
  const tries = new Map<string, number>(); // day|dir → tries
  type W = AgWatch & { needLeave: boolean; active: boolean };
  const watch: Record<1 | -1, W> = {
    1: { dir: 1, edge: NaN, ext: NaN, iExt: -1, poked: false, needLeave: false, active: false },
    [-1]: { dir: -1, edge: NaN, ext: NaN, iExt: -1, poked: false, needLeave: false, active: false },
  } as Record<1 | -1, W>;
  const resetWatch = () => {
    for (const d of [1, -1] as const) Object.assign(watch[d], { active: false, needLeave: false, iExt: -1, poked: false });
  };
  const close = (t: AgSetup, i: number, px: number, status: AgStatus, why: string) => {
    t.iExit = i;
    t.exit = px;
    t.status = status;
    t.exitWhy = why;
    t.pnl = (px - t.entry) * t.dir;
    const risk = Math.abs(t.entry - t.stop);
    t.r = risk > 0 ? t.pnl / risk : 0;
    pos = undefined;
  };

  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const day = dayOf(b);
    // Session change / outside the session.
    if (!day || day !== cur?.info.day) {
      if (pos && (!day || pos.day !== day)) close(pos, i - 1, bars[i - 1].c, 'flat', 'session end');
      if (cur && cur.info.day !== day) closeSession();
      if (!day) continue;
      const prev = res.sessions[res.sessions.length - 1];
      const info: AgSessionInfo = { day, i0: i, i1: i, ref: prev?.va };
      res.sessions.push(info);
      cur = { info, rows: new Map(), o: b.o, h: b.h, l: b.l, c: b.c };
      resetWatch();
    }
    const S = cur!;
    S.info.i1 = i;
    S.h = Math.max(S.h, b.h);
    S.l = Math.min(S.l, b.l);
    S.c = b.c;
    res.sessionOf[i] = res.sessions.length - 1;
    // Profile rows: the candle's volume spread evenly over its range (one unit per candle without volume).
    {
      const lo = Math.floor(b.l / bs);
      const hi = Math.max(lo, Math.ceil(b.h / bs) - 1);
      const share = (noVolume ? 1 : vol(i)) / (hi - lo + 1);
      for (let k = lo; k <= hi; k++) {
        const r = S.rows.get(k);
        if (r) r.v += share;
        else S.rows.set(k, { v: share, d: 0, tpo: 1 });
      }
    }
    const m = minOf(b.t);
    const barEndMin = m + barMs / MIN;

    // ── Manage the open trade (from the candle after the entry) ──
    if (pos && i > pos.iTrig) {
      const t = pos;
      const d = t.dir;
      if (d === 1 ? b.o <= t.stop : b.o >= t.stop) close(t, i, b.o, 'loss', 'gap through the stop');
      else if (d === 1 ? b.l <= t.stop : b.h >= t.stop) close(t, i, t.stop, 'loss', 'stop');
      else if (d === 1 ? b.h >= t.target : b.l <= t.target) close(t, i, t.target, 'win', 'target');
      else if (P.clusterExit) {
        const inZone = d === 1 ? b.l <= t.zoneHi : b.h >= t.zoneLo;
        if (inZone && zoneAway) {
          zoneTouches++;
          zoneAway = false;
        } else if (!inZone) zoneAway = true;
        const violated = d === 1 ? b.c < t.zoneLo : b.c > t.zoneHi;
        if (violated) close(t, i, b.c, 'cut', 'imbalance zone violated');
        else if (zoneTouches >= 3) close(t, i, b.c, 'cut', 'imbalance zone tested a third time');
      }
      if (pos && barEndMin >= flatAt) close(pos, i, b.c, 'flat', 'session end');
    }

    // ── Setups at the previous session's value area ──
    const ref = S.info.ref;
    if (!ref || noVolume) continue;
    const A = atr[i] || b.h - b.l || bs;
    for (const dir of [1, -1] as const) {
      const w = watch[dir];
      const edge = dir === 1 ? ref.val : ref.vah;
      w.edge = edge;
      const near = dir === 1 ? b.l <= edge + P.touchAtr * A : b.h >= edge - P.touchAtr * A;
      if (w.needLeave) {
        if (dir === 1 ? b.c > edge + P.touchAtr * A : b.c < edge - P.touchAtr * A) w.needLeave = false;
        continue;
      }
      if (!w.active) {
        if (!near) continue;
        Object.assign(w, { active: true, ext: dir === 1 ? b.l : b.h, iExt: i, poked: false });
      } else if (dir === 1 ? b.l < w.ext : b.h > w.ext) {
        w.ext = dir === 1 ? b.l : b.h;
        w.iExt = i;
      }
      w.poked = dir === 1 ? w.ext < edge - P.pokeAtr * A : w.ext > edge + P.pokeAtr * A;
      // Ran away towards value without a trigger, or no trigger in time → reset.
      if ((dir === 1 ? b.c > edge + 2 * A : b.c < edge - 2 * A) || i - w.iExt > P.maxPokeBars) {
        w.active = false;
        w.needLeave = true;
        continue;
      }
      // Trigger: an initiative candle back towards value, closing inside (beyond the edge on the value side).
      const body = (b.c - b.o) * dir;
      const ds = dShare(i) * dir;
      const inside = dir === 1 ? b.c > edge : b.c < edge;
      if (!(body > 0 && inside && vm[i] >= P.initVol && ds >= P.initDelta)) continue;
      // Grades.
      const j = w.iExt;
      let moveVol = 0;
      for (let k = Math.max(S.info.i0, j - 3); k <= j; k++) moveVol = Math.max(moveVol, vm[k]);
      let dry = Infinity;
      for (let k = j; k < i; k++) dry = Math.min(dry, vm[k]);
      if (!Number.isFinite(dry)) dry = vm[j];
      let absorption = false;
      for (let k = Math.max(S.info.i0, j - 1); k < i; k++) {
        const x = bars[k];
        const held = dir === 1 ? x.c >= x.l + 0.5 * (x.h - x.l) : x.c <= x.h - 0.5 * (x.h - x.l);
        if (vm[k] >= P.highVol && -dShare(k) * dir >= P.absorbDelta && held) absorption = true;
      }
      const strong = ds >= P.strongDelta;
      const loc: 'A' | 'B' = w.poked ? 'A' : 'B';
      const trig: 'A' | 'B' | 'C' = absorption && strong ? 'A' : dry <= P.dryVol && i > j ? 'B' : 'C';
      const grade: AgGrade = loc === 'A' ? (trig === 'A' ? 'A+' : trig === 'B' ? 'A' : 'B') : trig === 'A' ? 'A' : trig === 'B' ? 'B' : 'C';
      w.active = false;
      w.needLeave = true;
      // Plan.
      const entry = b.c;
      const stop = w.ext - dir * P.stopBufAtr * A;
      const risk = Math.abs(entry - stop);
      let target = entry + dir * P.rr * risk;
      const alt = P.target === 'poc' ? ref.poc : P.target === 'edge' ? (dir === 1 ? ref.vah : ref.val) : NaN;
      if (Number.isFinite(alt) && (alt - entry) * dir >= 0.5 * risk) target = alt;
      const key = `${day}|${dir}`;
      const tr = tries.get(key) ?? 0;
      let why = '';
      if (gradeRank(grade) < gradeRank(P.minGrade)) why = `grade ${grade} below ${P.minGrade}`;
      else if ((P.sides === 'long' && dir === -1) || (P.sides === 'short' && dir === 1)) why = `bias ${P.sides} only`;
      else if (pos) why = 'already in a trade';
      else if (tr >= P.maxTries) why = `${P.maxTries} tries this session`;
      else if (m + barMs / MIN > lastEntry) why = 'too late in the session';
      else if (!(risk > 0)) why = 'no risk distance';
      else {
        const rg = agRegime(done, P.regimeSessions, P.dirMin, P.volHigh);
        if (P.regimeFilter === 'noCounter' && rg.dir === -dir) why = `against a ${rg.dir === 1 ? 'up' : 'down'} regime`;
        if (P.regimeFilter === 'rotational' && (rg.kind === 'dirLow' || rg.kind === 'dirHigh')) why = 'directional regime (rotational only)';
      }
      const zLo = dir === 1 ? b.o : (b.o + b.c) / 2;
      const zHi = dir === 1 ? (b.o + b.c) / 2 : b.o;
      const s: AgSetup = {
        dir,
        day,
        iExt: j,
        iTrig: i,
        ext: w.ext,
        edge,
        loc,
        trig,
        grade,
        taken: !why,
        why: why || 'taken',
        entry,
        stop,
        target,
        rr: risk > 0 ? Math.abs(target - entry) / risk : 0,
        status: why ? 'skip' : 'open',
        r: 0,
        pnl: 0,
        zoneLo: zLo,
        zoneHi: zHi,
        facts: { moveVol, dryVol: dry, trigVol: vm[i], trigDelta: ds, absorption },
      };
      res.setups.push(s);
      if (!why) {
        tries.set(key, tr + 1);
        res.trades.push(s);
        pos = s;
        zoneTouches = 0;
        zoneAway = false;
      }
    }
  }
  if (cur) {
    // The last session is still running: its value area is not final, but shown.
    cur.info.va = clcValueArea(cur.rows, bs, P.vaPct);
  }
  if (pos) {
    const last = bars[n - 1];
    pos.pnl = (last.c - pos.entry) * pos.dir;
    const risk = Math.abs(pos.entry - pos.stop);
    pos.r = risk > 0 ? pos.pnl / risk : 0;
  }
  res.approxDelta = approxDelta;

  // ── Regime (completed sessions before the current one) and the stage ──
  const lastIn = res.sessionOf[n - 1] >= 0;
  res.regime = agRegime(done, P.regimeSessions, P.dirMin, P.volHigh);
  res.watch = lastIn ? ([1, -1] as const).filter((d) => watch[d].active).map((d) => ({ dir: d, edge: watch[d].edge, ext: watch[d].ext, iExt: watch[d].iExt, poked: watch[d].poked })) : [];
  const lastS = res.setups[res.setups.length - 1];
  if (noVolume) res.stage = 'No volume on this feed — the model needs volume';
  else if (pos) res.stage = `In trade ${pos.dir === 1 ? 'long' : 'short'} · grade ${pos.grade} · target ${pos.target.toPrecision(6)}`;
  else if (!lastIn) res.stage = P.session === 'ny' ? 'Outside the New York cash session' : 'Outside the session';
  else if (!res.sessions[res.sessions.length - 1].ref) res.stage = 'First session — the value area builds today';
  else if (lastS && lastS.iTrig === n - 1) res.stage = lastS.taken ? `Trigger · grade ${lastS.grade} ${lastS.dir === 1 ? 'long' : 'short'}` : `Trigger · grade ${lastS.grade} skipped (${lastS.why})`;
  else if (res.watch.length) {
    const w = res.watch[0];
    res.stage = `${w.poked ? 'Failed auction' : 'At the edge'} ${w.dir === 1 ? 'below VAL' : 'above VAH'} · waiting for the initiative candle`;
  } else res.stage = 'Inside / away from value · waiting for the edge';
  return res;
}
