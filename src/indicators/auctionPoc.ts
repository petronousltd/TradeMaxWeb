/**
 * Auction PoC: volume profiles of finished swings, their untouched points of control, and closes that leave the value
 * area of the last bars.
 *
 * Port of "Algor 1H Auction Profile & PoC Engine" © Algor_Terminal, a Pine script under the Mozilla Public License 2.0
 * (https://mozilla.org/MPL/2.0/); this file stays under that licence.
 *  - Blocks: a swing ends once price turns by `swing` × ATR(48). Its volume, spread evenly over each bar's range, gives
 *    point of control (PoC), value area and CLV delta. Its PoC runs on as a line until price touches it ("naked").
 *  - Balance: the same profile, 12 rows, over the `window` bars before the current one.
 *  - Signal: a close outside that value area, beyond the middle of the range and far enough from the PoC, with order flow
 *    (volume weighted close location of `flow` bars) on its side. Or, after a wide balance, a reclaim of its inner half.
 *  - Regime: one signal per direction until the other side signals, or a close beyond the defence line ends it.
 *
 * The script gives no exit ("user sets TP/SL"). Our trades: entry at the signal's close, stop at the defence line, target
 * `rr` × the risk as in the author's published picture; the opposite signal closes an open one. Closed bars only.
 * Pure and DOM-free.
 */
import { type Bar, followTrade, nyDay, nyMinute, type Trade } from './barTools';
import { atr } from './library';

const RING = 600, NAKED_AGE = 720, TAC_ROWS = 12, TOUCHED_KEPT = 24, HOUR = 3_600_000;
export interface PocParams {
  swing: number;
  minLeg: number;
  rows: number;
  va: number;
  naked: number;
  again: 'flips' | 'one';
  window: number;
  flow: number;
  minFlow: number;
  atrLen: number;
  accept: number;
  away: number;
  half: boolean;
  cooldown: number;
  zone: 'poc' | 'atr';
  zoneAtr: number;
  hours: 'all' | 'ldnny' | 'ny' | 'raw';
  gapGuard: boolean;
  gap: number;
  exit: 'rr' | 'flip';
  rr: number;
}
export const POC_DEFAULTS: PocParams = {
  swing: 2.6, minLeg: 6, rows: 16, va: 70, naked: 3, again: 'flips', window: 18, flow: 6, minFlow: 10, atrLen: 14, accept: 0.12, away: 0.38, half: true, cooldown: 3,
  zone: 'poc', zoneAtr: 1.35, hours: 'all', gapGuard: true, gap: 2.25, exit: 'rr', rr: 2,
};
export interface PocProfile {
  from: number;
  to: number;
  lo: number;
  hi: number;
  poc: number;
  vah: number;
  val: number;
  rows: number[];
  pocRow: number;
  loRow: number;
  hiRow: number;
  max: number;
  total: number;
  /** Buying minus selling by close location, in %. */
  delta: number;
  /** False when the bars had no volume and each one counted the same. */
  real: boolean;
}
export interface PocBlock extends PocProfile {
  dir: 1 | -1;
}
export interface NakedPoc {
  p: number;
  i: number;
  /** Bar that touched it. */
  endI?: number;
}
export type PocWhy = 'escape' | 'absorption' | 'reclaim' | 'again';
export const POC_WHY: Record<PocWhy, string> = { escape: 'left the value area', absorption: 'reversal inside a wide balance', reclaim: 'left the value area after an old PoC', again: 'second entry after a pullback' };
export interface PocSignal {
  i: number;
  dir: 1 | -1;
  why: PocWhy;
  entry: number;
  /** Edge of the value area (or its stand-in) and the defence line. */
  shelf: number;
  defence: number;
  flow: number;
  /** Bar of the close beyond the defence line. */
  endI?: number;
}
export interface PocTrade extends Trade {
  signal: PocSignal;
  exit?: number;
}
export interface PocResult {
  blocks: PocBlock[];
  /** The swing that is still running. */
  live?: PocBlock;
  naked: NakedPoc[];
  touched: NakedPoc[];
  signals: PocSignal[];
  trades: PocTrade[];
  /** Balance before the newest bar. */
  tac?: PocProfile;
  /** The balance's PoC and edges, per bar. */
  bands: Array<{ poc: number; vah: number; val: number } | undefined>;
  flow: number;
  regime: 1 | -1 | 0;
  volatility: 'expanded' | 'compressed' | 'balanced';
}

/** Volume by price of bars `from` to `to`; value area grown row by row around the PoC, the upper row first on a tie. */
export function pocProfile(b: readonly Bar[], from: number, to: number, count: number, va: number): PocProfile | undefined {
  if (to - from < 2) return undefined;
  let lo = Infinity, top = -Infinity, vol = 0;
  for (let i = from; i <= to; i++) [lo, top, vol] = [Math.min(lo, b[i].l), Math.max(top, b[i].h), vol + (b[i].v || 0)];
  const real = vol > 0, size = Math.max(top - lo, Math.abs(lo) * 1e-9 || 1e-9), step = size / count, hi = lo + size, rows = new Array<number>(count).fill(0);
  const at = (p: number) => Math.max(0, Math.min(count - 1, Math.floor((p - lo) / step)));
  let buy = 0, total = 0;
  for (let i = from; i <= to; i++) {
    const x = b[i], v = real ? x.v || 0 : 1, span = x.h - x.l, clv = span > 0 ? (x.c - x.l) / span : 0.5, r0 = at(x.l), r1 = at(x.h);
    if (!(v > 0)) continue;
    for (let r = r0; r <= r1; r++) {
      const at0 = lo + r * step, part = r0 === r1 ? v : v * (Math.max(0, Math.min(x.h, r === count - 1 ? hi : at0 + step) - Math.max(x.l, at0)) / span);
      rows[r] += part;
      buy += part * clv;
      total += part;
    }
  }
  const max = Math.max(...rows), pocRow = rows.indexOf(max);
  let loRow = pocRow, hiRow = pocRow, sum = max;
  while (sum < total * (va / 100) && (loRow > 0 || hiRow < count - 1)) {
    const up = hiRow < count - 1 ? rows[hiRow + 1] : -1, down = loRow > 0 ? rows[loRow - 1] : -1;
    if (up >= down) [hiRow, sum] = [hiRow + 1, sum + up];
    else [loRow, sum] = [loRow - 1, sum + down];
  }
  return { from, to, lo, hi, rows, max, total, real, pocRow, loRow, hiRow, poc: lo + (pocRow + 0.5) * step, val: lo + loRow * step, vah: hiRow === count - 1 ? hi : lo + (hiRow + 1) * step, delta: total > 0 ? ((2 * buy - total) / total) * 100 : 0 };
}

/** `tf` = bar length in ms; `crypto` = trades round the clock, so no hours are skipped. */
export function runAuctionPoc(b: readonly Bar[], p: PocParams, tf: number, crypto: boolean): PocResult {
  const res: PocResult = { blocks: [], naked: [], touched: [], signals: [], trades: [], bands: [], flow: 0, regime: 0, volatility: 'balanced' }, n = b.length;
  const src = { open: b.map((x) => x.o), high: b.map((x) => x.h), low: b.map((x) => x.l), close: b.map((x) => x.c), volume: [], delta: [], time: [] }, A = atr(src, p.atrLen), A48 = atr(src, 48);
  const pct = A.map((a, i) => (a / Math.max(b[i].c, 0.0001)) * 100);
  const clipped = (from: number, i: number) => Math.max(from, i - RING + 1);
  let leg: { dir: 1 | -1; i0: number; i: number; p: number } | undefined, naked: Array<NakedPoc & { armed: boolean }> = [];
  let zone: PocSignal | undefined, best = 0, pulled = false, used = 0;
  const flowAt = (i: number): number => {
    const from = Math.max(0, i - p.flow + 1);
    let vol = 0, sum = 0, all = 0;
    for (let k = from; k <= i; k++) vol += b[k].v || 0;
    for (let k = from; k <= i; k++) {
      const x = b[k], span = x.h - x.l, weight = vol > 0 ? x.v || 0 : span;
      sum += span > 0 ? (weight * (2 * x.c - x.l - x.h)) / span : 0;
      all += weight;
    }
    return all > 0 ? (sum / all) * 100 : 0;
  };
  /** Width of the defence zone: down to the value edge or PoC, held near `zoneAtr` ATR. */
  const width = (i: number, d: 1 | -1, t: PocProfile): number => {
    const c = b[i].c, a = A[i], base = a * p.zoneAtr, edge = d === 1 ? t.vah : t.val;
    if (p.zone === 'atr') return base;
    const raw = (c - ((c - edge) * d > 0 && (c - edge) * d >= a * 0.55 ? edge : t.poc)) * d + a * 0.18;
    return raw > 0 ? Math.max(base * 0.88, Math.min(base * 1.12, raw)) : base;
  };

  for (let i = 0; i < n; i++) {
    const x = b[i], a = A[i], prev = b[i - 1] ?? x, before = b[i - 1]?.c ?? x.o, ready = a > 0 && !Number.isNaN(A48[i]);
    // Old PoCs: they count once price has been away from them.
    const swept = { 1: false, [-1]: false } as Record<1 | -1, boolean>;
    naked = naked.filter((q) => {
      if (i - q.i > NAKED_AGE) return false;
      if (x.l > q.p + a * 0.3 || x.h < q.p - a * 0.3) q.armed = true;
      if (!q.armed || x.l > q.p || x.h < q.p) return true;
      if (before >= q.p && x.c > q.p) swept[1] = true;
      if (before <= q.p && x.c < q.p) swept[-1] = true;
      res.touched.push({ p: q.p, i: q.i, endI: i });
      if (res.touched.length > TOUCHED_KEPT) res.touched.shift();
      return false;
    });

    if (ready) {
      const far = (d: 1 | -1) => (d === 1 ? x.h : x.l);
      if (!leg) {
        const dir = x.c >= x.o ? 1 : -1;
        leg = { dir, i0: i, i, p: far(dir) };
      } else {
        const d = leg.dir;
        if ((far(d) - leg.p) * d >= 0) [leg.p, leg.i] = [far(d), i];
        else if ((leg.p - far(-d as 1 | -1)) * d >= A48[i] * p.swing) {
          const q = leg.i - leg.i0 >= p.minLeg ? pocProfile(b, clipped(leg.i0, i), leg.i, p.rows, p.va) : undefined;
          if (q) {
            res.blocks.push({ ...q, dir: d });
            if (p.naked > 0) naked.push({ p: q.poc, i: leg.i, armed: x.l > q.poc + a * 0.25 || x.h < q.poc - a * 0.25 });
            if (naked.length > p.naked) naked.shift();
          }
          leg = { dir: -d as 1 | -1, i0: leg.i, i, p: far(-d as 1 | -1) };
        }
      }
    }

    const t = ready && i >= p.window + 2 ? pocProfile(b, i - p.window, i - 1, TAC_ROWS, p.va) : undefined;
    if (t) res.tac = t;
    res.bands.push(t && { poc: t.poc, vah: t.vah, val: t.val });
    const flow = (res.flow = flowAt(i));

    // The running signal: a pullback for a second entry, or its end.
    if (zone && zone.endI === undefined) {
      const d = zone.dir;
      best = Math.max(best, d === 1 ? x.h - zone.entry : zone.entry - x.l);
      if (used < 1 && t && best >= Math.abs(zone.entry - zone.defence) * 1.25 && (d === 1 ? x.l <= t.vah + a * 0.2 : x.h >= t.val - a * 0.2)) pulled = true;
      if ((x.c - zone.defence) * d < 0) {
        zone.endI = i;
        res.regime = 0;
        [pulled, used] = [false, 0];
      }
    }

    const last96 = i >= 95 ? pct.slice(i - 95, i + 1) : [], mid = last96.length && !last96.some(Number.isNaN) ? last96.sort((m, q) => m - q) && (last96[47] + last96[48]) / 2 : NaN, ratio = mid > 0 ? pct[i] / mid : 1;
    res.volatility = ratio >= 1.25 ? 'expanded' : ratio <= 0.8 ? 'compressed' : 'balanced';
    if (!t) continue;

    const min = nyMinute(x.t), weekday = (((nyDay(x.t) + 4) % 7) + 7) % 7, week = weekday >= 1 && weekday <= 5, main = week && min >= 180 && min < 960;
    const roll = tf <= 2 * HOUR && !crypto && min >= 1020 && min < 1080, intraday = tf < 24 * HOUR;
    const open = p.hours === 'raw' ? true : p.hours === 'all' ? !roll : crypto || !intraday || (p.hours === 'ldnny' ? main && !roll : week && min >= 570 && min < 960);
    if (!open || (p.gapGuard && Math.abs(x.o - before) >= a * p.gap)) continue;
    const away = (res.volatility === 'compressed' && !crypto && !main ? p.away + 0.1 : res.volatility === 'expanded' ? Math.max(0.2, p.away - 0.06) : p.away) * a, middle = (t.hi + t.lo) / 2, hl2 = (x.h + x.l) / 2;
    const look = (d: 1 | -1) => {
      const edge = d === 1 ? t.vah : t.val, over = (v: number) => (x.c - v) * d, need = swept[d] ? Math.max(4, p.minFlow - 3) : p.minFlow;
      const candle = (x.c - x.o) * d > 0 && (!p.half || over(hl2) >= 0) && over(middle) > 0;
      const escape = candle && over(edge) >= a * p.accept && over(t.poc) >= away && flow * d >= need;
      const absorb = candle && t.vah - t.val >= a * 2.5 && over((t.poc + edge) / 2) >= 0 && over(d === 1 ? t.lo : t.hi) >= a * 1.35 && flow * d >= Math.max(18, p.minFlow + 6);
      const first = (escape || absorb) && res.regime !== d;
      const back = (y: Bar) => (d === 1 ? y.l <= edge + a * 0.2 : y.h >= edge - a * 0.2);
      const again = p.again === 'one' && !!zone && zone.endI === undefined && used < 1 && i - zone.i >= p.cooldown && res.regime === d && pulled && (back(x) || back(prev)) && (x.c - x.o) * d >= a * 0.25 && escape;
      return first ? ((swept[d] ? 'reclaim' : escape ? 'escape' : 'absorption') as PocWhy) : again ? 'again' : undefined;
    };
    const up = look(1), why = up ?? look(-1);
    if (!why) continue;
    const dir = up ? 1 : -1, w = width(i, dir, t), entry = x.c, defence = dir === 1 ? Math.max(entry - w, 0) : entry + w, edge = dir === 1 ? t.vah : t.val, room = ((entry - edge) * dir) / w;
    zone = { i, dir, why, entry, defence, shelf: room > 0.08 && room < 0.92 ? edge : entry - dir * w * 0.45, flow };
    [used, pulled, best] = [why === 'again' ? used + 1 : 0, false, 0];
    res.regime = dir;
    res.signals.push(zone);
  }

  for (const s of res.signals) {
    const last = res.trades[res.trades.length - 1];
    if (last && last.dir === s.dir && (last.exitI === undefined || last.exitI > s.i)) continue;
    const risk = Math.abs(s.entry - s.defence), other = res.signals.find((q) => q.i > s.i && q.dir !== s.dir)?.i;
    if (!(risk > 0)) continue;
    const target = p.exit === 'rr' ? s.entry + s.dir * p.rr * risk : NaN;
    const t: PocTrade = { i: s.i, dir: s.dir, entry: s.entry, stop: s.defence, target, signal: s, ...followTrade(b, s.i, s.dir, s.entry, s.defence, target, other) };
    if (t.exitI !== undefined) t.exit = t.timed ? b[t.exitI].c : t.win ? target : t.stop;
    res.trades.push(t);
  }
  if (leg && n - 1 - leg.i0 >= 3) {
    const q = pocProfile(b, clipped(leg.i0, n - 1), n - 1, p.rows, p.va);
    if (q) res.live = { ...q, dir: leg.dir };
  }
  res.naked = naked.map(({ p: v, i }) => ({ p: v, i }));
  return res;
}
