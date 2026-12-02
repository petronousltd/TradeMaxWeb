/**
 * P·b·D Ranges (a range trader's framework, 15-minute chart): markets spend most of the time in ranges ("fair value")
 * and move between them.
 *   - Zone: a run of ≥ minBars candles whose high–low stays within maxWidthAtr × ATR, confirmed once one edge has
 *     been touched `touches` times (three lows or three highs — separate visits to the edge band). Shape: P = a strong
 *     move up into the range, b = a strong move down into it, D = no strong move before it.
 *   - Range trade: limit at the edge band (the edge ± touchTol × height), target the other side of the zone, stop
 *     stopBuf × height beyond the edge.
 *   - Breakout with confirmation: a candle closes outside the zone, price pulls back to the edge (or into the zone)
 *     without closing back inside, then a candle closes beyond the breakout candle → market at that close. Stop beyond
 *     the pullback. Target: the next fair value in the way (another zone's near edge), the beginning of the move
 *     (a P breaking down / a b breaking up) or the move copied from the zone (the impulse for a continuation, the
 *     zone's height otherwise) — the nearest that pays at least minRr.
 *   - False break (the "perfect" trade): price closes outside (or wicks beyond the edge band) and closes back inside →
 *     market at that close the other way, stop beyond the extreme; first target the other side of the zone (a part
 *     taken there, stop to break-even), the rest to the next target as above.
 *   Filters: entries only inside trading hours (local time of `tz`), no zone that is completed in the evening, no new
 *   trade after maxLossesDay losses in a day. One position at a time; swing holds (no time exit).
 * The trader keeps his exact zone-drawing rules private — these are an objective approximation of what he describes.
 * No look-ahead: each bar only uses bars up to it; limit fills and stops are checked inside the bar, stop first.
 * Pure.
 */
import { hrAtr } from './hurstRotation';

export interface PbdBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}
export type PbdShape = 'P' | 'b' | 'D';
export type PbdKind = 'range' | 'breakout' | 'reclaim';
export type PbdSides = 'both' | 'long' | 'short';
export interface PbdParams {
  atrLen: number;
  /** Shortest range (bars) and how far back a range may reach. 15m: 24 bars = 6 h ("half a day"). */
  minBars: number;
  maxBars: number;
  maxWidthAtr: number;
  touches: number;
  /** Edge band, as a fraction of the zone height. */
  touchTol: number;
  impulseAtr: number;
  impulseBars: number;
  range: boolean;
  breakout: boolean;
  reclaim: boolean;
  sides: PbdSides;
  stopBuf: number;
  /** Least reward : risk for breakout and false-break trades, and for range trades. */
  minRr: number;
  minRrRange: number;
  /** Bars to wait after a close outside for the pullback and the confirmation (or the close back inside). */
  breakWait: number;
  /** Share taken at the first target, and the stop to break-even after it. */
  partial: number;
  beAfterTp1: boolean;
  tz: string;
  /** Entries only from … to … (minutes of the local day); zones completed at or after lateMin are skipped. */
  tradeFrom: number;
  tradeTo: number;
  lateMin: number;
  maxLossesDay: number;
  /** A zone is dropped this many bars after it was confirmed. */
  expiryBars: number;
}
export const PBD_DEFAULTS: PbdParams = {
  atrLen: 14,
  minBars: 24,
  maxBars: 192,
  maxWidthAtr: 6,
  touches: 3,
  touchTol: 0.15,
  impulseAtr: 4,
  impulseBars: 16,
  range: true,
  breakout: true,
  reclaim: true,
  sides: 'both',
  stopBuf: 0.15,
  minRr: 3,
  minRrRange: 2,
  breakWait: 8,
  partial: 0.3,
  beAfterTp1: true,
  tz: 'Europe/Berlin',
  tradeFrom: 8 * 60,
  tradeTo: 20 * 60,
  lateMin: 18 * 60,
  maxLossesDay: 3,
  expiryBars: 288,
};

export interface PbdZone {
  id: number;
  lo: number;
  hi: number;
  /** First bar of the range, the bar it was confirmed on, and the bar it ended (broken, traded or expired). */
  iStart: number;
  iConf: number;
  iEnd?: number;
  shape: PbdShape;
  /** Where the move into the zone began (P: its low, b: its high), and the move's size. */
  origin?: number;
  impulse: number;
  lowTouches: number;
  highTouches: number;
  endWhy?: string;
}
export type PbdStatus = 'open' | 'target' | 'stop' | 'be';
export interface PbdTrade {
  kind: PbdKind;
  dir: 1 | -1;
  zone: number;
  shape: PbdShape;
  iEntry: number;
  entry: number;
  stop0: number;
  stop: number;
  tp1?: number;
  target: number;
  tp1Hit: boolean;
  iExit?: number;
  exit?: number;
  status: PbdStatus;
  /** Price units (with the partial) and R (risk = entry − initial stop). */
  pnl: number;
  r: number;
  why: string;
}
export interface PbdSkip {
  i: number;
  zone: number;
  dir: 1 | -1;
  kind: PbdKind;
  why: string;
}
export interface PbdNow {
  zone?: PbdZone;
  /** 'in' = inside the zone; 'up' / 'down' = closed outside, waiting for the pullback / confirmation. */
  state?: 'in' | 'up' | 'down';
  retest: boolean;
  breakHigh?: number;
  breakLow?: number;
  /** The range-trade limits that are working (inside trading hours, no position). */
  buyLimit?: number;
  sellLimit?: number;
  lossesToday: number;
  inHours: boolean;
}
export interface PbdResult {
  zones: PbdZone[];
  trades: PbdTrade[];
  skips: PbdSkip[];
  atr: Float64Array;
  now: PbdNow;
  stage: string;
}

const tzFmts = new Map<string, Intl.DateTimeFormat>();
const tzCache = new Map<string, { day: string; min: number }>();
/** Local day + minute of the day in a time zone (cached per minute; an unknown zone falls back to UTC). */
export function pbdLocal(t: number, tz: string): { day: string; min: number } {
  const k = `${tz}|${Math.floor(t / 60_000)}`;
  let v = tzCache.get(k);
  if (v) return v;
  let f = tzFmts.get(tz);
  if (!f) {
    const o: Intl.DateTimeFormatOptions = { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
    try {
      f = new Intl.DateTimeFormat('en-CA', { ...o, timeZone: tz });
    } catch {
      f = new Intl.DateTimeFormat('en-CA', { ...o, timeZone: 'UTC' });
    }
    tzFmts.set(tz, f);
  }
  const p: Record<string, string> = {};
  for (const x of f.formatToParts(new Date(Math.floor(t / 60_000) * 60_000))) p[x.type] = x.value;
  v = { day: `${p.year}-${p.month}-${p.day}`, min: (Number(p.hour) % 24) * 60 + Number(p.minute) };
  if (tzCache.size > 400_000) tzCache.clear();
  tzCache.set(k, v);
  return v;
}

/** Separate visits to a band: a bar in the band whose previous bar was not. */
function visits(bars: readonly PbdBar[], s: number, e: number, inBand: (b: PbdBar) => boolean): number {
  let n = 0;
  let prev = false;
  for (let k = s; k <= e; k++) {
    const x = inBand(bars[k]);
    if (x && !prev) n++;
    prev = x;
  }
  return n;
}

export function runPbdRanges(bars: readonly PbdBar[], p: Partial<PbdParams> = {}): PbdResult {
  const P: PbdParams = { ...PBD_DEFAULTS, ...p };
  const n = bars.length;
  const atr = hrAtr(bars, Math.max(1, Math.floor(P.atrLen)));
  const zones: PbdZone[] = [];
  const trades: PbdTrade[] = [];
  const skips: PbdSkip[] = [];
  const sideOk = (d: 1 | -1) => P.sides === 'both' || (P.sides === 'long' ? d === 1 : d === -1);

  let Z: PbdZone | undefined;
  let state: 'in' | 'up' | 'down' = 'in';
  let bk = { i: 0, high: 0, low: 0, ext: 0, pull: 0, retest: false };
  let free = 0; // a new zone must start at or after this bar
  let pos: PbdTrade | undefined;
  let risk = 0;
  let day = '';
  let lossesToday = 0;

  const retire = (i: number, why: string) => {
    if (Z) {
      Z.iEnd = i;
      Z.endWhy = why;
    }
    Z = undefined;
    state = 'in';
    free = i + 1;
  };
  /** Targets beyond the entry: the nearest, and the nearest paying ≥ minRr. */
  const targets = (z: PbdZone, d: 1 | -1, e: number, R: number, kind: PbdKind) => {
    const H = z.hi - z.lo;
    const c: number[] = [];
    if (kind === 'reclaim') c.push(d === 1 ? z.hi : z.lo);
    const reversal = (z.shape === 'P' && d === -1) || (z.shape === 'b' && d === 1);
    if (reversal && z.origin !== undefined) c.push(z.origin);
    const cont = (z.shape === 'P' && d === 1) || (z.shape === 'b' && d === -1);
    c.push(d === 1 ? z.hi + (cont ? z.impulse : H) : z.lo - (cont ? z.impulse : H));
    for (const o of zones) {
      if (o.id === z.id) continue;
      const edge = d === 1 ? o.lo : o.hi;
      if (d * (edge - e) > 0) c.push(edge);
    }
    const ahead = c.filter((x) => d * (x - e) > 0).sort((a, b) => d * (a - b));
    return { first: ahead[0], final: ahead.find((x) => Math.abs(x - e) >= P.minRr * R) };
  };
  const open = (kind: PbdKind, d: 1 | -1, i: number, entry: number, stop: number, why: string, z: PbdZone): boolean => {
    if (!sideOk(d)) return false;
    const R = Math.abs(entry - stop);
    if (!(R > 0)) return false;
    let target: number;
    let tp1: number | undefined;
    if (kind === 'range') {
      target = d === 1 ? z.hi - P.touchTol * (z.hi - z.lo) : z.lo + P.touchTol * (z.hi - z.lo);
      if (Math.abs(target - entry) < P.minRrRange * R) {
        skips.push({ i, zone: z.id, dir: d, kind, why: `1:${(Math.abs(target - entry) / R).toFixed(1)} below 1:${P.minRrRange}` });
        return false;
      }
    } else {
      const t = targets(z, d, entry, R, kind);
      if (t.final === undefined) {
        skips.push({ i, zone: z.id, dir: d, kind, why: `no target at 1:${P.minRr} or more` });
        return false;
      }
      target = t.final;
      if (P.partial > 0 && t.first !== undefined && t.first !== t.final) tp1 = t.first;
    }
    pos = { kind, dir: d, zone: z.id, shape: z.shape, iEntry: i, entry, stop0: stop, stop, tp1, target, tp1Hit: false, status: 'open', pnl: 0, r: 0, why };
    risk = R;
    trades.push(pos);
    return true;
  };
  const close = (i: number, px: number, status: PbdStatus) => {
    const t = pos!;
    const part = t.tp1Hit ? P.partial : 0;
    t.iExit = i;
    t.exit = px;
    t.status = status;
    t.pnl = part * t.dir * ((t.tp1 ?? t.entry) - t.entry) + (1 - part) * t.dir * (px - t.entry);
    t.r = t.pnl / risk || 0;
    if (t.pnl < 0) lossesToday++;
    pos = undefined;
  };
  /** Exits inside bar i (stop first). A limit filled on this bar fills at its price, so the gap rule applies later. */
  const manage = (i: number) => {
    const t = pos!;
    const b = bars[i];
    const d = t.dir;
    const later = i > t.iEntry;
    if (d === 1 ? b.l <= t.stop : b.h >= t.stop) {
      close(i, later ? (d === 1 ? Math.min(t.stop, b.o) : Math.max(t.stop, b.o)) : t.stop, t.tp1Hit && t.stop === t.entry ? 'be' : 'stop');
      return;
    }
    if (t.tp1 !== undefined && !t.tp1Hit && (d === 1 ? b.h >= t.tp1 : b.l <= t.tp1)) {
      t.tp1Hit = true;
      if (P.beAfterTp1) t.stop = t.entry;
    }
    if (d === 1 ? b.h >= t.target : b.l <= t.target) close(i, later ? (d === 1 ? Math.max(t.target, b.o) : Math.min(t.target, b.o)) : t.target, 'target');
  };

  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const loc = pbdLocal(b.t, P.tz);
    if (loc.day !== day) {
      day = loc.day;
      lossesToday = 0;
    }
    const a = atr[i];
    // ── 1. The open trade (opened on an earlier bar) ──
    if (pos && pos.iEntry < i) manage(i);
    const canEnter = () => !pos && lossesToday < P.maxLossesDay && loc.min >= P.tradeFrom && loc.min < P.tradeTo;

    // ── 2. The active zone ──
    if (Z && state === 'in' && i - Z.iConf > P.expiryBars) retire(i, 'expired');
    if (Z && i > Z.iConf) {
      const H = Z.hi - Z.lo;
      const band = P.touchTol * H;
      const buf = P.stopBuf * H;
      if (state === 'in') {
        // Range trade: resting limits at the edge bands (not when one candle spans both, nor when the bar opens outside
        // the zone — a gap through the edge is a breakout, and the limit would fill beyond its own stop).
        let filled = false;
        if (P.range && canEnter() && b.o >= Z.lo && b.o <= Z.hi) {
          const hitLo = b.l <= Z.lo + band;
          const hitHi = b.h >= Z.hi - band;
          if (hitLo !== hitHi) {
            const d: 1 | -1 = hitLo ? 1 : -1;
            const lim = d === 1 ? Z.lo + band : Z.hi - band;
            const px = d === 1 ? Math.min(b.o, lim) : Math.max(b.o, lim);
            filled = open('range', d, i, px, d === 1 ? Z.lo - buf : Z.hi + buf, `range trade at the ${d === 1 ? 'low' : 'high'} of the ${Z.shape} zone`, Z);
            if (filled) manage(i);
          }
        }
        if (!filled) {
          if (b.c > Z.hi) {
            state = 'up';
            bk = { i, high: b.h, low: b.l, ext: b.h, pull: Infinity, retest: false };
          } else if (b.c < Z.lo) {
            state = 'down';
            bk = { i, high: b.h, low: b.l, ext: b.l, pull: -Infinity, retest: false };
          } else if (P.reclaim && canEnter() && b.l < Z.lo - band && b.c >= Z.lo) {
            if (open('reclaim', 1, i, b.c, b.l - buf, `false break below the ${Z.shape} zone, closed back inside`, Z)) retire(i, 'false break, long');
          } else if (P.reclaim && canEnter() && b.h > Z.hi + band && b.c <= Z.hi) {
            if (open('reclaim', -1, i, b.c, b.h + buf, `false break above the ${Z.shape} zone, closed back inside`, Z)) retire(i, 'false break, short');
          }
        }
      } else if (i > bk.i) {
        const d: 1 | -1 = state === 'up' ? 1 : -1;
        const edge = d === 1 ? Z.hi : Z.lo;
        bk.ext = d === 1 ? Math.max(bk.ext, b.h) : Math.min(bk.ext, b.l);
        if (d === 1 ? b.c < Z.hi : b.c > Z.lo) {
          // Back inside: a false breakout, traded the other way.
          const inside = d === 1 ? b.c >= Z.lo : b.c <= Z.hi;
          const nd: 1 | -1 = d === 1 ? -1 : 1;
          if (P.reclaim && inside && canEnter() && open('reclaim', nd, i, b.c, d === 1 ? bk.ext + buf : bk.ext - buf, `false break${d === 1 ? 'out above' : 'down below'} the ${Z.shape} zone, closed back inside`, Z)) retire(i, 'false break');
          else if (inside) state = 'in';
          else retire(i, 'through the zone');
        } else {
          bk.pull = d === 1 ? Math.min(bk.pull, b.l) : Math.max(bk.pull, b.h);
          if (d === 1 ? b.l <= edge + band : b.h >= edge - band) bk.retest = true;
          if (bk.retest && (d === 1 ? b.c > bk.high : b.c < bk.low)) {
            if (P.breakout && canEnter()) {
              const stop = d === 1 ? Math.min(bk.pull, edge) - buf : Math.max(bk.pull, edge) + buf;
              open('breakout', d, i, b.c, stop, `breakout ${d === 1 ? 'above' : 'below'} the ${Z.shape} zone, pullback to the edge, confirmed`, Z);
            }
            retire(i, 'breakout');
          } else if (i - bk.i >= P.breakWait) retire(i, bk.retest ? 'no confirmation' : 'no pullback (too fast)');
        }
      }
    }

    // ── 3. A new zone ending at this bar ──
    if (!Z && Number.isFinite(a) && a > 0 && i - free + 1 >= P.minBars) {
      const maxW = P.maxWidthAtr * a;
      let hi = -Infinity;
      let lo = Infinity;
      let s = i;
      for (let k = i; k >= free && i - k + 1 <= P.maxBars; k--) {
        const h2 = Math.max(hi, bars[k].h);
        const l2 = Math.min(lo, bars[k].l);
        if (h2 - l2 > maxW) break;
        hi = h2;
        lo = l2;
        s = k;
      }
      if (i - s + 1 >= P.minBars) {
        const H = hi - lo;
        const band = P.touchTol * H;
        const lowT = visits(bars, s, i, (x) => x.l <= lo + band);
        const highT = visits(bars, s, i, (x) => x.h >= hi - band);
        if (H > 0 && Math.max(lowT, highT) >= P.touches) {
          if (loc.min >= P.lateMin || loc.min < P.tradeFrom) free = i + 1; // completed in the evening / night: not traded
          else {
            const mid = (hi + lo) / 2;
            let oLo = Infinity;
            let oHi = -Infinity;
            for (let k = Math.max(0, s - P.impulseBars); k < s; k++) {
              oLo = Math.min(oLo, bars[k].l);
              oHi = Math.max(oHi, bars[k].h);
            }
            const up = Number.isFinite(oLo) && oLo < lo ? mid - oLo : 0;
            const dn = Number.isFinite(oHi) && oHi > hi ? oHi - mid : 0;
            const thr = P.impulseAtr * a;
            const shape: PbdShape = up >= thr && up >= dn ? 'P' : dn >= thr ? 'b' : 'D';
            Z = { id: zones.length, lo, hi, iStart: s, iConf: i, shape, origin: shape === 'P' ? oLo : shape === 'b' ? oHi : undefined, impulse: shape === 'P' ? up : shape === 'b' ? dn : 0, lowTouches: lowT, highTouches: highT };
            zones.push(Z);
            state = 'in';
          }
        }
      }
    }
  }

  // ── Now ──
  const L = n - 1;
  const lc = L >= 0 ? pbdLocal(bars[L].t, P.tz) : { day: '', min: 0 };
  const inHours = lc.min >= P.tradeFrom && lc.min < P.tradeTo;
  const lt = lc.day === day ? lossesToday : 0;
  const now: PbdNow = { zone: Z, state: Z ? state : undefined, retest: !!Z && state !== 'in' && bk.retest, lossesToday: lt, inHours };
  if (Z && state !== 'in') {
    now.breakHigh = bk.high;
    now.breakLow = bk.low;
  }
  if (Z && state === 'in' && !pos && P.range && inHours && lt < P.maxLossesDay) {
    const band = P.touchTol * (Z.hi - Z.lo);
    if (sideOk(1)) now.buyLimit = Z.lo + band;
    if (sideOk(-1)) now.sellLimit = Z.hi - band;
  }
  let stage: string;
  const op = pos as PbdTrade | undefined;
  if (op) stage = `In a ${op.kind === 'range' ? 'range' : op.kind === 'breakout' ? 'breakout' : 'false-break'} ${op.dir === 1 ? 'long' : 'short'}${op.tp1Hit ? ' · first target taken' : ''}`;
  else if (!Z) stage = n ? 'No confirmed zone (a range with 3 touches) yet' : 'No data';
  else if (state === 'in') stage = `${Z.shape} zone · ${!inHours ? 'outside trading hours' : lt >= P.maxLossesDay ? `${P.maxLossesDay} losses today, done` : 'range trades at the edges'}`;
  else stage = `${Z.shape} zone broken ${state === 'up' ? 'up' : 'down'} · ${bk.retest ? `pulled back, waiting for a close ${state === 'up' ? 'above' : 'below'} the breakout candle` : 'waiting for the pullback to the edge'}`;
  return { zones, trades, skips, atr, now, stage };
}

export interface PbdStats {
  trades: number;
  winRate: number;
  pfR: number;
  sumR: number;
  maxLossRun: number;
  byKind: Record<PbdKind, { n: number; win: number; sumR: number }>;
}
/** Closed-trade stats in R: win rate, profit factor, the longest losing run, per trade type. */
export function pbdStats(trades: readonly PbdTrade[]): PbdStats {
  const c = trades.filter((t) => t.status !== 'open');
  let gw = 0;
  let gl = 0;
  let run = 0;
  let maxRun = 0;
  const byKind: PbdStats['byKind'] = { range: { n: 0, win: 0, sumR: 0 }, breakout: { n: 0, win: 0, sumR: 0 }, reclaim: { n: 0, win: 0, sumR: 0 } };
  for (const t of c) {
    if (t.r > 0) gw += t.r;
    else gl -= t.r;
    run = t.r < 0 ? run + 1 : 0;
    maxRun = Math.max(maxRun, run);
    const k = byKind[t.kind];
    k.n++;
    if (t.r > 0) k.win++;
    k.sumR += t.r;
  }
  const wins = c.filter((t) => t.r > 0).length;
  return { trades: c.length, winRate: c.length ? wins / c.length : NaN, pfR: gl > 0 ? gw / gl : gw > 0 ? Infinity : NaN, sumR: gw - gl, maxLossRun: maxRun, byKind };
}
