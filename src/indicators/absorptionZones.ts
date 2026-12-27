/**
 * Absorption Zones: volume by price of the last bars with an estimated buying and selling share, graded buy and sell
 * zones, and entries on the side of the point of control (PoC).
 *
 * Port of "Algor Liquidity Absorption & Order-Flow Zones" © Algor_Terminal, published as an open Pine script. It names no
 * licence of its own, so TradingView's default applies: Mozilla Public License 2.0 (https://mozilla.org/MPL/2.0/).
 *  - Buying share of a bar: 55 % body ÷ range and 45 % close location, 5 to 95 %. Rows in a rejected wick count for more.
 *  - Lock: longs only above the PoC of the last 200 bars, shorts only below; it flips on a close beyond the PoC row.
 *  - Entries: absorption (rejection of a zone), trap (failed move out of the value area), flow (pullback in a trend) and
 *    anchor (PoC taken back or lost). One trade at a time, stop behind the last swing, target `rr` × the risk.
 *
 * The profile behind an entry ends one bar earlier. Closed bars only; the stop counts before the target. The script starts
 * its simulation 2,500 bars back; ours starts at the first loaded bar, so old results do not move. Pure and DOM-free.
 */
import type { Bar, Trade } from './barTools';
import { atr, ema, rsi } from './library';

const TACT_ROWS = 24;
export interface AbsParams {
  look: number;
  tact: number;
  rows: number;
  va: number;
  buys: number;
  sells: number;
  minVol: number;
  minImb: number;
  sep: number;
  merge: boolean;
  lock: 'strict' | 'adaptive' | 'off';
  room: boolean;
  roomAtr: number;
  late: boolean;
  swing: boolean;
  ceiling: boolean;
  absorb: boolean;
  trap: boolean;
  flow: boolean;
  anchor: boolean;
  lockout: boolean;
  minBar: number;
  pad: number;
  minStop: number;
  maxStop: number;
  cool: number;
  coolRev: number;
  fill: 'open' | 'close';
  rr: number;
  flip: boolean;
  shield: boolean;
  expire: boolean;
  hold: number;
}
export const ABS_DEFAULTS: AbsParams = {
  look: 200, tact: 100, rows: 28, va: 70, buys: 3, sells: 3, minVol: 0.6, minImb: 10, sep: 2, merge: true, lock: 'strict', room: true, roomAtr: 0.95, late: true, swing: true, ceiling: true,
  absorb: true, trap: true, flow: true, anchor: true, lockout: true, minBar: 18, pad: 0.28, minStop: 1.2, maxStop: 2.45, cool: 10, coolRev: 3, fill: 'open', rr: 2, flip: true, shield: false, expire: false, hold: 48,
};
export type AbsPath = 'absorb' | 'trap' | 'flow' | 'anchor';
export type AbsHow = 'stop' | 'target' | 'flip' | 'shield' | 'time';
export interface AbsTrade extends Trade {
  path: AbsPath;
  /** Fills at the next bar's open; until then entry, stop and target count from the close. */
  waiting?: boolean;
  exit?: number;
  how?: AbsHow;
}
interface Rows {
  lo: number;
  step: number;
  vol: number[];
  bid: number[];
  ask: number[];
  /** Volume in rejected lower and upper wicks. */
  low: number[];
  up: number[];
  /** Oldest bar that traded in the row, in bars back. */
  age: number[];
  total: number;
  poc: number;
  vaLo: number;
  vaHi: number;
}
export interface AbsZone {
  dir: 1 | -1;
  lo: number;
  hi: number;
  /** Buying minus selling, %. */
  imb: number;
  age: number;
  holds: number;
  stars: 1 | 2 | 3;
  why: 'poc' | 'flow' | 'wick' | 'volume';
  inside: boolean;
}
export interface AbsMap extends Rows {
  end: number;
  bars: number;
  pocP: number;
  vah: number;
  val: number;
  /** Side of the PoC lock. */
  side: 1 | -1;
  /** Buying share of the whole profile, %. */
  buying: number;
  /** Best zones first. */
  zones: AbsZone[];
}
export interface AbsResult {
  trades: AbsTrade[];
  /** PoC lock per bar. */
  regime: Array<1 | -1 | 0>;
  map?: AbsMap;
  atr: number;
  rsi: number;
  trend: 1 | -1 | 0;
}

/** `even`: each row a bar touches gets the same part of its volume; otherwise the part follows the overlap. */
function profile(b: readonly Bar[], from: number, to: number, count: number, va: number, even: boolean): Rows | undefined {
  let lo = Infinity, hi = -Infinity, sum = 0;
  for (let i = from; i <= to; i++) [lo, hi, sum] = [Math.min(lo, b[i].l), Math.max(hi, b[i].h), sum + (b[i].v || 0)];
  const step = Math.max(hi - lo, Math.abs(lo) * 1e-9 || 1e-9) / count, zeros = () => new Array<number>(count).fill(0);
  const vol = zeros(), bid = zeros(), ask = zeros(), low = zeros(), up = zeros(), age = zeros();
  const at = (p: number) => Math.max(0, Math.min(count - 1, Math.floor((p - lo) / step)));
  for (let i = from; i <= to; i++) {
    const { o, h, l, c, v: raw } = b[i], v = sum > 0 ? raw || 0 : 1, span = h - l, bot = Math.min(o, c), top = Math.max(o, c);
    if (!(v > 0)) continue;
    const share = buyShare(b[i]), r0 = at(l), r1 = at(h);
    for (let r = r0; r <= r1; r++) {
      const rl = lo + step * r, rh = rl + step, over = Math.min(h, rh) - Math.max(l, rl);
      let part = v, s = share;
      if (r0 !== r1) {
        if (!even && over <= 0) continue;
        part = even ? v / (r1 - r0 + 1) : v * (over / span);
        if (rh <= bot + step * 0.15 && c > l + span * 0.35) {
          s = Math.max(share, 0.74);
          low[r] += part;
        } else if (rl >= top - step * 0.15 && c < h - span * 0.35) {
          s = Math.min(share, 0.26);
          up[r] += part;
        }
      }
      vol[r] += part;
      bid[r] += part * s;
      ask[r] += part * (1 - s);
      age[r] = Math.max(age[r], to - i);
    }
  }
  const total = vol.reduce((a, x) => a + x, 0);
  if (!(total > 0)) return undefined;
  const poc = vol.indexOf(Math.max(...vol)), two = (r: number, d: number) => (vol[r + d] ?? 0) + (vol[r + 2 * d] ?? 0);
  let vaLo = poc, vaHi = poc, acc = vol[poc];
  while (acc < total * (va / 100) && (vaHi < count - 1 || vaLo > 0)) {
    const above = two(vaHi, 1), below = two(vaLo, -1);
    if (vaHi < count - 1 && (vaLo <= 0 || above >= below)) [acc, vaHi] = [acc + above, Math.min(count - 1, vaHi + 2)];
    else [acc, vaLo] = [acc + below, Math.max(0, vaLo - 2)];
  }
  return { lo, step, vol, bid, ask, low, up, age, total, poc, vaLo, vaHi };
}
const buyShare = ({ o, h, l, c }: Bar): number => {
  const span = h - l;
  return span > 0 ? Math.max(0.05, Math.min(0.95, 0.5 + 0.5 * (0.55 * ((c - o) / span) + 0.45 * ((c - l - (h - c)) / span)))) : 0.5;
};

/** What the entries need of the profile that ended at bar `end`. */
function snapshot(b: readonly Bar[], end: number, bars: number, count: number, p: AbsParams) {
  const from = Math.max(0, end - bars + 1), q = end - from >= 19 ? profile(b, from, end, count, p.va, true) : undefined;
  if (!q) return undefined;
  const { lo, step, vol } = q, avg = q.total / count, size = step * count, c = b[end].c;
  // Best row per question: zone to buy, zone to sell, wall above, shelf below, strong demand below.
  const best = { buy: [0, -1], sell: [0, -1], wall: [0, -1], shelf: [0, -1], demand: [0, -1] };
  const offer = (k: keyof typeof best, score: number, r: number) => {
    if (score > best[k][0]) best[k] = [score, r];
  };
  for (let r = 0; r < count; r++) {
    const v = vol[r], imb = v > 0 ? ((q.bid[r] - q.ask[r]) / v) * 100 : 0, bot = lo + step * r, top = bot + step, mid = bot + step * 0.5, base = (v / avg) * (1 / (1 + Math.abs(c - mid) / (size * 0.25)));
    const lw = q.low[r], uw = q.up[r], share = (w: number) => w / Math.max(v, 1e-8);
    if (bot <= c + step * 0.25 && (v >= avg * p.minVol || lw >= avg * 0.22) && (imb >= 6 || (r === q.poc && c >= mid) || share(lw) >= 0.26)) offer('buy', base * (imb >= p.minImb ? 1.45 : 1), r);
    if (top >= c - step * 0.25 && (v >= avg * p.minVol || uw >= avg * 0.22) && (imb <= -6 || (r === q.poc && c < mid) || share(uw) >= 0.26)) offer('sell', base * (imb <= -p.minImb ? 1.45 : 1), r);
    if (bot >= c + step * 0.35 && (v >= avg * 0.85 || uw >= avg * 0.24) && (imb <= -4 || share(uw) >= 0.28)) offer('wall', base * (imb <= -p.minImb ? 1.35 : 1), r);
    if (top <= c - step * 0.35 && (v >= avg * 0.85 || lw >= avg * 0.24) && (imb >= 4 || share(lw) >= 0.28)) offer('shelf', base * (imb >= p.minImb ? 1.35 : 1), r);
    if (top <= c - step * 0.75 && v >= avg * 0.85 && imb >= p.minImb) offer('demand', base, r);
  }
  const edge = (k: keyof typeof best, more: number) => (best[k][1] < 0 ? NaN : lo + step * (best[k][1] + more));
  const bot = lo + q.poc * step, top = lo + (q.poc + 1) * step, buyLo = edge('buy', 0), sellHi = edge('sell', 1);
  return { pocLo: bot, pocHi: top, poc: (bot + top) * 0.5, dense: vol[q.poc] / avg, vah: lo + (q.vaHi + 1) * step, val: lo + q.vaLo * step, buyLo, buyHi: buyLo + step * 1.25, sellHi, sellLo: sellHi - step * 1.25, wall: edge('wall', 0), shelf: edge('shelf', 1), demand: edge('demand', 1) };
}

/** The profile and zones to draw, as they stood at the close of bar `end`. */
export function absorptionMap(b: readonly Bar[], end: number, regime: 1 | -1 | 0, p: AbsParams): AbsMap | undefined {
  const from = Math.max(0, end - p.look), q = end - from >= 12 ? profile(b, from, end, p.rows, p.va, false) : undefined;
  if (!q) return undefined;
  const { lo, step, vol, bid, ask } = q, n = p.rows, x = b[end], c = x.c, avg = q.total / n, max = vol[q.poc], pocP = lo + step * (q.poc + 0.5), side = regime === 1 || (regime === 0 && c >= pocP) ? 1 : -1;
  const zones: AbsZone[] = [], sum = (a: number[]) => a.reduce((s, v) => s + v, 0), buying = (sum(bid) / q.total) * 100;
  for (const d of [1, -1] as const) {
    const wick = d === 1 ? q.low : q.up, mid = (r: number) => lo + step * (r + 0.5), used = new Array<boolean>(n).fill(false);
    const scores = vol.map((v, r) => {
      const imb = v > 0 ? ((bid[r] - ask[r]) / v) * 100 * d : 0, w = wick[r], share = w / Math.max(v, 1e-8), poc = r === q.poc && side === d, near = d === 1 ? lo + step * r : lo + step * (r + 1);
      const placed = poc || (r !== q.poc && (c - near) * d >= 0 && (c - mid(r)) * d >= -step * 0.3);
      const heavy = v >= avg * p.minVol || w >= avg * 0.2 || (d === -1 && r >= n - 2 && v >= avg * 0.3);
      const good = poc || imb >= p.minImb || (v >= avg * 1.1 && imb >= -5) || (share >= 0.28 && imb >= 0) || (d === -1 && r === n - 1 && w > 0);
      return placed && heavy && good ? (v / max) * (imb >= p.minImb ? 1.5 + imb / 45 : imb >= 0 ? 1.05 + imb / 80 : 0.78) * (poc ? 1.45 : 1) * (1 + 0.7 * share) : -1;
    });
    for (let pick = 0; pick < (d === 1 ? p.buys : p.sells); pick++) {
      let top = -1;
      scores.forEach((s, r) => {
        if (!used[r] && s > (top < 0 ? 0 : scores[top])) top = r;
      });
      if (top < 0) break;
      let r0 = top, r1 = top;
      if (p.merge) {
        const free = (r: number) => r >= 0 && r < n && !used[r], far = top - d, near = top + d, sFar = free(far) ? scores[far] : -1, sNear = free(near) && (c - mid(near)) * d >= -step * 0.2 ? scores[near] : -1, need = scores[top] * 0.48;
        const other = sFar >= need && sFar >= sNear ? far : sNear >= need ? near : top;
        [r0, r1] = [Math.min(top, other), Math.max(top, other)];
      }
      for (let r = Math.max(0, r0 - p.sep); r <= Math.min(n - 1, r1 + p.sep); r++) used[r] = true;
      const of = (a: number[]) => sum(a.slice(r0, r1 + 1)), v = of(vol), imb = v > 0 ? ((of(bid) - of(ask)) / v) * 100 : 0, age = Math.max(...q.age.slice(r0, r1 + 1)), bot = lo + step * r0, hi = lo + step * (r1 + 1), poc = q.poc >= r0 && q.poc <= r1;
      // Times price left the zone, came back and closed on its side.
      let holds = 0, gone = false;
      if (age >= 4)
        for (let i = Math.max(from, end - age + 2); i < end; i++) {
          const edge = d === 1 ? hi : bot, far = d === 1 ? bot : hi, tip = d === 1 ? b[i].l : b[i].h;
          if ((tip - edge) * d > step * 0.35) gone = true;
          else if (gone && (tip - edge) * d <= step * 0.12 && (b[i].c - far) * d >= -step * 0.1) [holds, gone] = [holds + 1, false];
        }
      const dense = v / (r1 - r0 + 1) / avg, strong = imb * d >= p.minImb;
      zones.push({
        dir: d, lo: bot, hi, imb, age, holds, inside: x.l <= hi && x.h >= bot, stars: (dense >= 1.3 && strong) || dense >= 1.85 || poc ? 3 : dense >= 0.9 || strong ? 2 : 1,
        why: poc ? 'poc' : strong ? 'flow' : of(wick) / Math.max(v, 1e-8) >= 0.28 ? 'wick' : 'volume',
      });
    }
  }
  return { ...q, end, bars: end - from, pocP, side, buying, zones, vah: lo + step * (q.vaHi + 1), val: lo + step * q.vaLo };
}

export function runAbsorptionZones(b: readonly Bar[], p: AbsParams): AbsResult {
  const n = b.length, close = b.map((x) => x.c), A = atr({ open: b.map((x) => x.o), high: b.map((x) => x.h), low: b.map((x) => x.l), close, volume: [], delta: [], time: [] }, 14);
  const [e9, e21, e50, e200] = [9, 21, 50, 200].map((len) => ema(close, len)), R = rsi(close, 9).map((v) => (Number.isNaN(v) ? 50 : v));
  const trades: AbsTrade[] = [], regime: AbsResult['regime'] = [], last = n - 1;
  /** Extreme of `len` bars that end `back` bars before i, seen from side d: the low for 1, the high for −1. NaN when bars are missing. */
  const tip = (i: number, d: 1 | -1, len: number, back = 0): number => {
    if (i - back - len + 1 < 0) return NaN;
    let v = Infinity;
    for (let k = i - back - len + 1; k <= i - back; k++) v = Math.min(v, d === 1 ? b[k].l : -b[k].h);
    return v * d;
  };
  let lock: 1 | -1 | 0 = 0, flipI = -10_000, open: AbsTrade | undefined, risk = 0, safe = false, flag = { i: -10_000, d: 0, p: NaN }, loss = { i: -10_000, d: 0, p: NaN };

  for (let i = 0; i < n; i++) {
    const x = b[i], c = x.c, a = Number.isNaN(A[i]) ? c * 0.005 : A[i], imb = x.h > x.l ? (2 * buyShare(x) - 1) * 100 : 0;
    if (open?.waiting) {
      const { dir } = open;
      Object.assign(open, { waiting: undefined, entry: x.o, stop: x.o - dir * risk, target: x.o + dir * risk * p.rr });
    }
    const big = snapshot(b, i - 1, p.look, p.rows, p), was = lock;
    let small = p.lock === 'adaptive' ? snapshot(b, i - 1, p.tact, TACT_ROWS, p) : undefined;
    if (big) {
      const dense = (d: 1 | -1) => !!small && (big.poc - c) * d >= a * 2.5 && small.dense >= 1.95 && (d === 1 ? c > small.pocHi + a * 0.12 && c > e50[i] : c < small.pocLo - a * 0.15 && c < e50[i]);
      if (lock === 0) lock = c >= big.poc ? 1 : -1;
      else if (lock === -1 && ((c > big.pocHi + a * 0.04 && c >= e9[i] && c >= e21[i] - a * 0.05) || (c > big.pocHi + a * 0.45 && c > e21[i]) || dense(1))) [lock, flipI] = [1, i];
      else if (lock === 1 && ((c < big.pocLo - a * 0.15 && c <= e9[i] && c <= e21[i] + a * 0.05) || (c < big.pocLo - a * 0.55 && c < e21[i]) || dense(-1))) [lock, flipI] = [-1, i];
    }
    regime.push(lock);
    const flipped = was !== 0 && lock !== was ? lock : 0;

    if (open && i > open.i) {
      const t = open, d = t.dir, held = i - (p.fill === 'open' ? t.i + 1 : t.i), done = (how: AbsHow, exit: number, r: number) => {
        Object.assign(t, { exitI: i, exit, how, r, win: r > 0, timed: how === 'stop' || how === 'target' ? undefined : true });
        loss = r > 0 ? { ...loss, d: 0 } : { i, d, p: t.entry };
        open = undefined;
      };
      if ((d === 1 ? x.l : x.h) * d <= t.stop * d) done(safe ? 'shield' : 'stop', t.stop, safe ? 0.15 : -1);
      else if ((d === 1 ? x.h : x.l) * d >= t.target * d) done('target', t.target, p.rr);
      else if (p.flip && flipped === -d) done('flip', c, ((c - t.entry) * d) / risk);
      else if (p.expire && held >= p.hold) done('time', c, ((c - t.entry) * d) / risk);
      else if (p.shield && !safe && held >= 1 && ((d === 1 ? x.h : x.l) - t.entry) * d >= risk * 1.65) [safe, t.stop] = [true, t.entry + d * risk * 0.15];
    }
    if (open || !big || i < 1) continue;

    const prev = b[i - 1], since = i - flag.i, fits = (d: 1 | -1) => (p.lock === 'off' || lock === d) && (flag.d === 0 || (flag.d === d ? since >= p.cool : since >= p.coolRev || flipped === d));
    const pushes = (d: 1 | -1) => (c - x.o) * d > 0 && (c - e9[i]) * d >= 0 && imb * d >= p.minBar;
    if (!([1, -1] as const).some((d) => fits(d) && pushes(d))) continue;
    small ??= snapshot(b, i - 1, p.tact, TACT_ROWS, p);
    if (!small) continue;
    const s = small, slope = (e50[i] - (Number.isNaN(e50[i - 6] ?? NaN) ? e50[i] : e50[i - 6])) / (6 * a), speed = (c - (b[i - 6]?.c ?? c)) / a;
    let path = 0;
    for (let k = Math.max(1, i - 23); k <= i; k++) path += Math.abs(close[k] - close[k - 1]);
    const er = path > 0 && i >= 24 ? Math.abs(c - close[i - 24]) / path : 0, rsis = R.slice(Math.max(0, i - 4), i + 1);

    /** The entry on side d, or undefined. Prices are compared times d, RSI is mirrored around 50, so one text serves both sides. */
    const look = (d: 1 | -1): { path: AbsPath; stopAt: number; only: boolean } | undefined => {
      if (!fits(d) || !pushes(d)) return undefined;
      const e: 1 | -1 = d === 1 ? -1 : 1, by = (u: number, v: number) => (u - v) * d, r = d === 1 ? R[i] : 100 - R[i], rs = d === 1 ? rsis : rsis.map((v) => 100 - v), rLow = Math.min(...rs), rTop = Math.max(...rs);
      const same = (q: { i: number; d: number; p: number }) => q.d === d && Math.abs(c - q.p) < a * 1.1;
      if ((p.lockout && i - loss.i <= 28 && same(loss)) || (flag.d === d && since < 22 && !(Math.abs(c - flag.p) >= a * 1.05))) return undefined;
      const trend = (t: 1 | -1) => (e21[i] - e50[i]) * t > 0 && (c - e50[i]) * t >= -a * 0.2 && slope * t >= 0.012, withIt = trend(d), against = trend(e);
      const falling = (by(c, e200[i]) < 0 && by(c, e50[i]) < 0 && slope * d < -0.065) || speed * d < -2.3;
      const broke = by(c, d === 1 ? prev.h : prev.l) > 0, wall = d === 1 ? big.wall : big.shelf, wall2 = d === 1 ? s.wall : s.shelf, high24 = by(c, tip(i, e, 24, 1)) >= 0;
      const clear = (v: number, need: number) => Number.isNaN(v) || by(v, c) >= a * need, room = (!p.room || clear(wall, p.roomAtr) || high24) && (clear(wall2, 1.1) || (!p.room && withIt) || high24);
      const low3 = tip(i, d, 3), calm = !against && (by(c, e200[i]) >= 0 || withIt || (p.lock !== 'off' && lock === d) || Math.abs(slope) <= 0.03);
      // Near side = the one price comes from: the top of a level for longs, its bottom for shorts.
      const near = (q: typeof s) => (d === 1 ? q.pocHi : q.pocLo), farSide = (q: typeof s) => (d === 1 ? q.pocLo : q.pocHi), value = (q: typeof s) => (d === 1 ? q.vah : q.val);
      const inZone = (q: typeof s) => {
        const [front, back] = d === 1 ? [q.buyHi, q.buyLo] : [q.sellLo, q.sellHi];
        return by(low3, front) <= a * 0.12 && by(low3, back) >= -a * 0.35 && by(c, back) >= 0;
      };
      const absorb = p.absorb && (inZone(s) || inZone(big)) && calm && !falling && room && rLow <= 50 && r <= 64 && broke;
      const edge = d === 1 ? big.val : big.vah, swept = by(low3, edge) < -a * 0.1 && (by(d === 1 ? prev.l : prev.h, edge) < 0 || by(x.o, edge) < 0);
      const trap = p.trap && !falling && !against && swept && by(c, edge) > a * 0.05 && by(value(big), c) >= a * 1.25 && rLow <= 45 && broke;
      const back = (front: number, behind: number, hold: number, m1: number, m2: number) => by(low3, front) <= a * m1 && by(low3, behind) >= -a * m2 && by(c, hold) >= 0;
      const node = back(near(big), farSide(big), big.poc, 0.25, 0.5) || back(s.poc, s.poc, s.poc, 0.28, 0.55) || back(value(big), value(big), value(big), 0.28, 0.55) || back(value(s), value(s), value(s), 0.28, 0.55) || (er >= 0.24 && by(tip(i, d, 6), e21[i]) <= a * 0.3 && by(c, e21[i]) >= 0);
      const late = p.late && (d === 1 ? c >= big.vah - a * 0.2 && rTop >= 68 && e9[i] < e21[i] : c <= big.val + a * 0.25 && rTop >= 66);
      const flow = p.flow && withIt && !falling && room && !late && by(tip(i, e, 16, 1), tip(i, d, 6)) >= a * 1.2 && node && rLow <= 56 && r >= 41 && r <= 66.5 && broke;
      const hi36 = tip(i, -1, 36, 1), lo36 = tip(i, 1, 36, 1), wide = !p.swing || (d === -1 && p.ceiling) || hi36 - lo36 >= a * 2.8;
      const roomD = d === -1 && p.ceiling ? Number.isNaN(s.demand) || c - s.demand >= a * 1.15 || withIt : room;
      const atPoc = by(low3, near(big)) <= a * 0.45 && by(c, big.poc) >= 0 && by(c, near(big)) <= a * 1.35, came = by(tip(i, d, 18), farSide(big)) < 0 || i - flipI <= 10;
      const span = x.h - x.l, bar = by(c, e21[i]) >= -a * 0.05 && by(d === 1 ? x.h : x.l, c) / span <= 0.4 && (broke || (flipped === d && imb * d >= 20));
      const anchor = p.anchor && wide && !falling && speed * d > -0.9 && by(tip(i, d, 2), d === 1 ? lo36 : hi36) > a * 0.2 && atPoc && came && bar && roomD && r >= 43 && r <= 74;
      if (!absorb && !trap && !flow && !anchor) return undefined;
      const only = anchor && !absorb && !trap && !flow;
      return { path: anchor ? 'anchor' : trap ? 'trap' : flow ? 'flow' : 'absorb', only, stopAt: only ? tip(i, d, p.swing && !(d === -1 && p.ceiling) ? 3 : 2) : tip(i, d, 7) };
    };
    const up = look(1), hit = up ?? look(-1);
    if (!hit) continue;
    const dir = up ? 1 : -1, raw = (c - hit.stopAt) * dir + a * p.pad;
    if (!hit.only && !(raw <= a * p.maxStop)) continue;
    risk = Math.max(a * p.minStop, hit.only ? Math.min(raw, a * p.maxStop) : raw);
    safe = false;
    open = { i, dir, path: hit.path, entry: c, stop: c - dir * risk, target: c + dir * risk * p.rr, ...(p.fill === 'open' ? { waiting: true } : {}) };
    trades.push(open);
    flag = { i, d: dir, p: c };
    loss = { ...loss, d: 0 };
  }
  return { trades, regime, map: n ? absorptionMap(b, last, regime[last], p) : undefined, atr: A[last] ?? NaN, rsi: R[last] ?? NaN, trend: (Math.sign(e21[last] - e50[last]) || 0) as 1 | -1 | 0 };
}
