/**
 * ICC — Indication · Correction · Continuation (the Trades By Sci method, as taught in "Master ICC Trading: The A-Z
 * Guide", Taps Trades). Timestamps refer to that video.
 *  - Trend alignment (22:18–23:28): structure on the 4H and 1H must coincide (bullish + bullish for longs); the 15m /
 *    5m then show the same characteristics.
 *  - Indication (23:36–23:54): low → high → higher low → HIGHER HIGH. The level of interest (LOI) is the broken high,
 *    on the candle body (default) or wick (24:06).
 *  - Correction (26:05–26:19): price breaks back below the LOI without breaking the higher low (a second higher low).
 *  - LTF confirmation (26:41–27:20, 37:38–39:54): on the small timeframe the correction's structure breaks in the
 *    trend direction — the first break of structure after the correction.
 *  - Continuation (27:30, 41:40): price breaks back above the LOI → entry (no need to wait for a candle close), in the
 *    London or New York session only (27:37; London from 03:00, New York from 09:30 New York time, 13:52–14:47).
 *  - Target (27:49): the indication's higher high; half off at the halfway point (27:56). Stop (28:27): below the
 *    previous swing low (the correction low), or the halfway point (42:36).
 *  - News (10:23–12:09): no entries from 5–10 min before to after high-impact US news (blackout windows).
 * Downtrends mirror everything. Swing size, waiting times and the stop buffer are not given in the video: chosen here.
 */
import { aggregateHtf, AlcBar } from './alchemist';

export interface IccParams {
  /** Timeframe the three phases are marked on (the video: 4H, or 1H when the 4H is unclear). */
  structMs: number;
  /** Higher timeframe that must agree ('strict' = same trend, 'notAgainst' = not the opposite trend, 'off'). */
  htfMs: number;
  align: 'strict' | 'notAgainst' | 'off';
  /** Swing pivot strength (bars each side) on every timeframe. */
  pivot: number;
  level: 'body' | 'wick';
  /** Small-timeframe break of structure required after the correction. */
  ltfConfirm: boolean;
  entry: 'break' | 'close';
  stop: 'swing' | 'half';
  stopBuf: number;
  /** Minimum reward : risk (target distance / stop distance) for a continuation entry; below it the setup is skipped. */
  minRR: number;
  partial: boolean;
  partialPct: number;
  london: boolean;
  newYork: boolean;
  asia: boolean;
  /** Struct bars to wait for the correction + continuation before the setup expires. */
  maxWait: number;
  /** Base bars a trade may stay open. */
  maxHold: number;
  /** No new entries inside these windows (high-impact news). */
  blackouts?: ReadonlyArray<{ from: number; to: number }>;
}

export const ICC_DEFAULTS: IccParams = {
  structMs: 3_600_000,
  htfMs: 14_400_000,
  align: 'strict',
  pivot: 2,
  level: 'body',
  ltfConfirm: true,
  entry: 'break',
  stop: 'swing',
  stopBuf: 0.1,
  minRR: 1,
  partial: true,
  partialPct: 50,
  london: true,
  newYork: true,
  asia: false,
  maxWait: 24,
  maxHold: 500,
};

export type IccPhase = 'indication' | 'correction' | 'open' | 'win' | 'loss' | 'timeout' | 'invalidated' | 'expired' | 'missed';

export interface IccSetup {
  dir: 1 | -1;
  /** Swing points (struct-TF bar indices) and prices: L1 / H1 for longs (H1 / L1 for shorts). */
  s1: { i: number; p: number };
  s2: { i: number; p: number };
  /** The higher low (lower high) the correction must not break. */
  guard: number;
  /** Level of interest (the broken swing, body or wick). */
  loi: number;
  /** Base-bar indices of each phase. */
  iInd: number;
  iCorr?: number;
  iShift?: number;
  iEntry?: number;
  iExit?: number;
  /** The indication extreme = target. */
  extreme: number;
  corrExtreme?: number;
  entry?: number;
  stop?: number;
  target?: number;
  half?: number;
  exitPx?: number;
  r?: number;
  partialDone?: boolean;
  /**
   * The entry bar also reached beyond the correction extreme: 'before' = it opened beyond the stop, so the dip came
   * first (part of the correction; the stop moved past it); 'after' = the order inside the bar is unknown, counted as
   * stopped on the entry bar (conservative).
   */
  dip?: 'before' | 'after';
  phase: IccPhase;
  note?: string;
}

export interface IccResult {
  setups: IccSetup[];
  struct: AlcBar[];
  /** Trend per base bar (+1 / −1 / 0) on the HTF, struct TF, 15m and base TF (closed bars only). */
  trend: { htf: number[]; struct: number[]; m15: number[]; base: number[] };
  baseMs: number;
  /** ATR 14 of the base bars (the stop buffer uses it). */
  atr: number[];
  stats: { setups: number; trades: number; wins: number; losses: number; winRate: number; avgR: number; totalR: number };
}

/** New York hour + minute as HHMM (DST-aware). */
const nyFmt = typeof Intl !== 'undefined' ? new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }) : undefined;
export function nyHm(t: number): number {
  if (nyFmt) {
    const parts = nyFmt.formatToParts(new Date(t));
    const h = Number(parts.find((p) => p.type === 'hour')?.value ?? 0) % 24;
    const m = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
    return h * 100 + m;
  }
  const d = new Date(t - 5 * 3_600_000);
  return d.getUTCHours() * 100 + d.getUTCMinutes();
}
/** The video's sessions in New York time: London 03:00–09:29, New York 09:30–16:59, Asia otherwise. */
export function iccSession(t: number): 'london' | 'newYork' | 'asia' {
  const hm = nyHm(t);
  if (hm >= 300 && hm < 930) return 'london';
  if (hm >= 930 && hm < 1700) return 'newYork';
  return 'asia';
}

interface Swing {
  i: number;
  conf: number;
  p: number;
  body: number;
}
function swings(b: readonly AlcBar[], k: number) {
  const hi: Swing[] = [], lo: Swing[] = [];
  for (let i = k; i < b.length - k; i++) {
    let isH = true, isL = true;
    for (let j = 1; j <= k; j++) {
      if (b[i - j].h > b[i].h || b[i + j].h >= b[i].h) isH = false;
      if (b[i - j].l < b[i].l || b[i + j].l <= b[i].l) isL = false;
    }
    if (isH) hi.push({ i, conf: i + k, p: b[i].h, body: Math.max(b[i].o, b[i].c) });
    if (isL) lo.push({ i, conf: i + k, p: b[i].l, body: Math.min(b[i].o, b[i].c) });
  }
  return { hi, lo };
}
/** Trend from the last two confirmed swing highs and lows known by TF bar k (+1 HH+HL, −1 LH+LL, 0 mixed). */
export function trendAt(sw: { hi: ReadonlyArray<{ conf: number; p: number }>; lo: ReadonlyArray<{ conf: number; p: number }> }, k: number): number {
  const H = sw.hi.filter((s) => s.conf <= k), L = sw.lo.filter((s) => s.conf <= k);
  if (H.length < 2 || L.length < 2) return 0;
  const h2 = H[H.length - 1].p, h1 = H[H.length - 2].p, l2 = L[L.length - 1].p, l1 = L[L.length - 2].p;
  if (h2 > h1 && l2 > l1) return 1;
  if (h2 < h1 && l2 < l1) return -1;
  return 0;
}
/**
 * trendAt for a non-decreasing series of TF bar indices, in one pass (swings are ordered by confirmation, so two
 * pointers replace the per-bar filtering): same result as ks.map((k) => trendAt(sw, k)).
 */
export function trendSeries(sw: { hi: ReadonlyArray<{ conf: number; p: number }>; lo: ReadonlyArray<{ conf: number; p: number }> }, ks: readonly number[]): number[] {
  const out = new Array<number>(ks.length).fill(0);
  let a = 0;
  let z = 0;
  for (let i = 0; i < ks.length; i++) {
    const k = ks[i];
    while (a < sw.hi.length && sw.hi[a].conf <= k) a++;
    while (z < sw.lo.length && sw.lo[z].conf <= k) z++;
    if (a < 2 || z < 2) continue;
    const h2 = sw.hi[a - 1].p, h1 = sw.hi[a - 2].p, l2 = sw.lo[z - 1].p, l1 = sw.lo[z - 2].p;
    out[i] = h2 > h1 && l2 > l1 ? 1 : h2 < h1 && l2 < l1 ? -1 : 0;
  }
  return out;
}

function atr14(b: readonly AlcBar[]): number[] {
  const out: number[] = [];
  let a = NaN;
  b.forEach((x, i) => {
    const tr = i ? Math.max(x.h - x.l, Math.abs(x.h - b[i - 1].c), Math.abs(x.l - b[i - 1].c)) : x.h - x.l;
    a = i < 14 ? (i ? (a * i + tr) / (i + 1) : tr) : (a * 13 + tr) / 14;
    out.push(a);
  });
  return out;
}

export function runIcc(b: readonly AlcBar[], params: Partial<IccParams> = {}): IccResult {
  const P: IccParams = { ...ICC_DEFAULTS, ...params };
  const n = b.length;
  const gaps: number[] = [];
  for (let i = 1; i < n; i++) if (b[i].t > b[i - 1].t) gaps.push(b[i].t - b[i - 1].t);
  gaps.sort((a, z) => a - z);
  const baseMs = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 300_000;
  const atr = atr14(b);
  // Timeframes (closed bars only: a TF bar is known from the first base bar of the next TF bar).
  const tf = (ms: number) => {
    const { htf, htfOf } = aggregateHtf(b, Math.max(ms, baseMs));
    return { bars: htf, of: htfOf, sw: swings(htf, P.pivot) };
  };
  const S = tf(P.structMs), Hh = tf(P.htfMs), M = tf(900_000);
  const baseSw = swings(b, P.pivot);
  // Trend per base bar from the swings confirmed by the last closed bar of each TF (one pass each, O(bars + swings)).
  const prevOf = (of: readonly number[]) => of.map((x) => x - 1);
  const trend = {
    htf: trendSeries(Hh.sw, prevOf(Hh.of)),
    struct: trendSeries(S.sw, prevOf(S.of)),
    m15: trendSeries(M.sw, prevOf(M.of)),
    base: trendSeries(
      baseSw,
      b.map((_, i) => i - 1),
    ),
  };
  const lvl = (s: Swing) => (P.level === 'body' ? s.body : s.p);
  const inSession = (t: number) => {
    const s = iccSession(t);
    return s === 'london' ? P.london : s === 'newYork' ? P.newYork : P.asia;
  };
  // A break entry fills anywhere inside its bar: block the bar when its span [t, t + baseMs) overlaps a news window
  // [from, to) — a 15m bar opening 15 min before the release would otherwise allow an entry 5 min before it.
  const blocked = (t: number) => !!P.blackouts?.some((w) => t < w.to && t + baseMs > w.from);
  /** First base bar after struct bar k closed. */
  const firstBaseOf = (k: number) => {
    for (let i = 0; i < n; i++) if (S.of[i] > k) return i;
    return n;
  };
  const alignOk = (dir: 1 | -1, i: number) => {
    const t = trend.htf[i];
    return P.align === 'off' || (P.align === 'strict' ? t === dir : t !== -dir);
  };

  const setups: IccSetup[] = [];
  // Every indication (both directions) first; then one setup at a time in indication order (a shared busy flag:
  // a long and a short are never live together).
  const found: IccSetup[] = [];
  for (const dir of [1, -1] as const) {
    const breaks = dir === 1 ? S.sw.hi : S.sw.lo; // H1 for longs (L1 for shorts): the swing that gets broken
    const bases = dir === 1 ? S.sw.lo : S.sw.hi; // L1 for longs: the swing before it
    for (const h1 of breaks) {
      const l1 = [...bases].reverse().find((x) => x.i < h1.i);
      if (!l1) continue;
      const loi = lvl(h1);
      // Indication: the first struct close beyond the LOI (a move beyond L1 first kills this structure).
      let k = -1;
      for (let j = Math.max(h1.conf, h1.i + 1); j < S.bars.length; j++) {
        if (dir === 1 ? S.bars[j].l < l1.p : S.bars[j].h > l1.p) break;
        if (dir === 1 ? S.bars[j].c > loi : S.bars[j].c < loi) {
          k = j;
          break;
        }
      }
      if (k < 0) continue;
      // The higher low (lower high) between H1 and the break.
      let guard = dir === 1 ? Infinity : -Infinity;
      for (let j = h1.i + 1; j <= k; j++) guard = dir === 1 ? Math.min(guard, S.bars[j].l) : Math.max(guard, S.bars[j].h);
      if (!(dir === 1 ? guard > l1.p : guard < l1.p)) continue;
      const iInd = firstBaseOf(k);
      if (iInd >= n) continue;
      found.push({ dir, s1: { i: l1.i, p: l1.p }, s2: { i: h1.i, p: h1.p }, guard, loi, iInd, extreme: dir === 1 ? S.bars[k].h : S.bars[k].l, phase: 'indication' });
    }
  }
  found.sort((a, z) => a.iInd - z.iInd || a.s2.i - z.s2.i || z.dir - a.dir);
  let busyUntil = -1;
  for (const su of found) {
    if (su.iInd <= busyUntil) continue;
    busyUntil = simulate(su);
    setups.push(su);
  }

  function simulate(su: IccSetup): number {
    const d = su.dir;
    const deadline = su.iInd + Math.max(1, Math.round((P.maxWait * P.structMs) / baseMs));
    for (let i = su.iInd; i < n; i++) {
      const x = b[i];
      if (i > deadline && su.iEntry === undefined) {
        su.phase = 'expired';
        su.iExit = i;
        return i;
      }
      if (su.iCorr === undefined) {
        // Still extending the indication: the extreme is the target.
        su.extreme = d === 1 ? Math.max(su.extreme, x.h) : Math.min(su.extreme, x.l);
        if (d === 1 ? x.c < su.loi : x.c > su.loi) {
          su.iCorr = i;
          su.corrExtreme = d === 1 ? x.l : x.h;
          su.phase = 'correction';
          // The correction must hold the higher low (lower high) — the correction candle itself included.
          if (d === 1 ? x.c < su.guard : x.c > su.guard) {
            su.phase = 'invalidated';
            su.note = d === 1 ? 'closed below the higher low' : 'closed above the lower high';
            su.iExit = i;
            return i;
          }
        }
        continue;
      }
      if (su.iEntry === undefined) {
        // Correction: must not break the higher low (lower high).
        if (d === 1 ? x.c < su.guard : x.c > su.guard) {
          su.phase = 'invalidated';
          su.note = d === 1 ? 'closed below the higher low' : 'closed above the lower high';
          su.iExit = i;
          return i;
        }
        const shiftKnown = !P.ltfConfirm || (su.iShift !== undefined && su.iShift < i);
        // Continuation: the break back through the LOI.
        const broke = P.entry === 'break' ? (d === 1 ? x.h > su.loi : x.l < su.loi) : d === 1 ? x.c > su.loi : x.c < su.loi;
        if (broke && shiftKnown && inSession(x.t) && !blocked(x.t) && alignOk(d, i)) {
          const fill = P.entry === 'break' ? (d === 1 ? Math.max(x.o, su.loi) : Math.min(x.o, su.loi)) : x.c;
          if (!(d * (su.extreme - fill) > 0)) {
            su.phase = 'missed';
            su.note = 'price already at the target';
            su.iExit = i;
            return i;
          }
          // The entry is the break of the level (27:30): once price is past halfway to the target it is too late.
          if (d * (fill - su.loi) > 0.5 * d * (su.extreme - su.loi)) {
            su.phase = 'missed';
            su.note = 'late — price already past halfway to the target';
            su.iExit = i;
            return i;
          }
          const stopOf = (cx: number) => {
            const sw = cx - d * P.stopBuf * atr[i];
            return P.stop === 'swing' ? sw : (fill + sw) / 2;
          };
          let stop = stopOf(su.corrExtreme!);
          // Entry-bar dip convention (break entries): the entry bar also reaches the stop. Inside one OHLC bar the order
          // of the dip and the break is unknown, so it counts as stopped (conservative) — unless the bar OPENED at or
          // beyond the stop: then the dip provably came first, it is part of the correction, and the stop moves past it.
          let dip: IccSetup['dip'];
          if (P.entry === 'break' && (d === 1 ? x.l <= stop : x.h >= stop)) {
            if (d === 1 ? x.o <= stop : x.o >= stop) {
              dip = 'before';
              su.corrExtreme = d === 1 ? Math.min(su.corrExtreme!, x.l) : Math.max(su.corrExtreme!, x.h);
              stop = stopOf(su.corrExtreme);
            } else dip = 'after';
          }
          const risk = d * (fill - stop);
          if (risk > 0 && (d * (su.extreme - fill)) / risk < P.minRR) {
            su.phase = 'missed';
            su.note = `reward : risk ${((d * (su.extreme - fill)) / risk).toFixed(2)} < ${P.minRR}`;
            su.iExit = i;
            return i;
          }
          if (risk > 0) {
            su.iEntry = i;
            su.entry = fill;
            su.stop = stop;
            su.target = su.extreme;
            su.half = (fill + su.extreme) / 2;
            su.phase = 'open';
            if (dip) su.dip = dip;
            if (dip === 'before') su.note = 'entry bar opened below the correction low: stop moved past its low';
            if (dip === 'after') {
              su.note = 'entry bar also reached the stop (order inside the bar unknown): counted as stopped';
              return finish(su, i, stop, 'loss');
            }
            continue;
          }
        }
        // Track the correction extreme (the stop) and the small-TF break of structure; a new correction extreme
        // cancels an earlier shift (a new one must form after it).
        const cx = d === 1 ? Math.min(su.corrExtreme!, x.l) : Math.max(su.corrExtreme!, x.h);
        const newX = cx !== su.corrExtreme;
        if (newX) su.iShift = undefined;
        su.corrExtreme = cx;
        if (P.ltfConfirm && su.iShift === undefined && !newX) {
          // The latest base swing against the trend that formed after the correction began (a lower high in a pullback).
          const opp = d === 1 ? baseSw.hi : baseSw.lo;
          let sh: Swing | undefined;
          for (let q = opp.length - 1; q >= 0; q--)
            if (opp[q].conf <= i && opp[q].i >= su.iCorr) {
              sh = opp[q];
              break;
            }
          if (sh && (d === 1 ? x.c > sh.p : x.c < sh.p)) su.iShift = i;
        }
        continue;
      }
      // In the trade: stop first (conservative), then the halfway partial, then the target.
      if (d === 1 ? x.l <= su.stop! : x.h >= su.stop!) return finish(su, i, d === 1 ? Math.min(x.o, su.stop!) : Math.max(x.o, su.stop!), 'loss');
      if (P.partial && !su.partialDone && (d === 1 ? x.h >= su.half! : x.l <= su.half!)) su.partialDone = true;
      if (d === 1 ? x.h >= su.target! : x.l <= su.target!) return finish(su, i, su.target!, 'win');
      if (i - su.iEntry >= P.maxHold) return finish(su, i, x.c, 'timeout');
    }
    if (su.iEntry !== undefined) su.r = rOf(su, b[n - 1].c);
    return n;
  }
  function rOf(su: IccSetup, px: number): number {
    const d = su.dir;
    const risk = Math.abs(su.entry! - su.stop!);
    const p = P.partial && su.partialDone ? P.partialPct / 100 : 0;
    return (p * d * (su.half! - su.entry!) + (1 - p) * d * (px - su.entry!)) / risk;
  }
  function finish(su: IccSetup, i: number, px: number, ph: 'win' | 'loss' | 'timeout'): number {
    su.iExit = i;
    su.exitPx = px;
    su.phase = ph;
    su.r = rOf(su, px);
    return i;
  }

  setups.sort((a, z) => a.iInd - z.iInd);
  const done = setups.filter((s) => s.phase === 'win' || s.phase === 'loss' || s.phase === 'timeout');
  const wins = done.filter((s) => (s.r ?? 0) > 0).length;
  const totalR = done.reduce((a, s) => a + (s.r ?? 0), 0);
  return {
    setups,
    struct: S.bars,
    trend,
    baseMs,
    atr,
    stats: { setups: setups.length, trades: done.length, wins, losses: done.length - wins, winRate: done.length ? (100 * wins) / done.length : NaN, avgR: done.length ? totalR / done.length : NaN, totalR },
  };
}
