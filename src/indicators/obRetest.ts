/**
 * Order Block Retest: one set-up from the break of structure to the exit. Own TypeScript version of the logic of the open
 * script "Order Block Retest Entry Engine" by tradewsamet: same rules, defaults and order of checks per bar.
 *
 *  1  A close beyond the latest unbroken swing (`swingLen` bars each side) is a break of structure (BOS).
 *  2  Order block: the last opposite candle within 5 bars at or before the extreme the leg started from, up to that extreme.
 *     Lower than `minWidth` ATR it takes in up to 3 candles before it, else it is skipped. The leg needs one body of
 *     `disp` ATR. The block must lie fully behind the BOS close.
 *  3  Price has `retestBars` to come back. A close through the far edge or a touch of the stop level ends the wait.
 *  4  Entry: a close back out of the block with a body in its direction, within `confirmBars` of the first touch.
 *     Stop: far edge plus `buffer` ATR. Risk must be between 0.3 and 4 ATR (ATR of the BOS bar).
 *  5  Exit: a stop that trails the best price at `trailR` R (moved at the close, so it holds from the next bar), a fixed
 *     multiple, or the end of the BOS leg (1R to 3R); each also after `maxHold` bars. Stop first, then target; a bar that
 *     opens beyond a level leaves at its open.
 *
 * One block or trade at a time: a new block replaces a waiting one, none is taken while a trade is open. Closed bars only.
 * Pure and DOM-free.
 */
import type { Bar, Trade } from './barTools';
import { lastClosed } from './dolShared';
import { atr, ema } from './library';

const OB_SCAN = 5, MAX_MERGE = 3, MIN_RISK = 0.3, MAX_RISK = 4, SWING_CAP = 450;
export const H4 = 14_400_000;
export interface ObParams {
  swingLen: number;
  minWidth: number;
  disp: number;
  retestBars: number;
  confirmBars: number;
  buffer: number;
  trend: 'off' | 'ema' | 'h4';
  exit: 'runner' | 'fixed' | 'leg';
  trailR: number;
  fixedR: number;
  maxHold: number;
}
export const OB_DEFAULTS: ObParams = { swingLen: 5, minWidth: 1, disp: 1, retestBars: 48, confirmBars: 12, buffer: 0.5, trend: 'off', exit: 'runner', trailR: 4, fixedR: 2, maxHold: 96 };
export type ObOut = 'entry' | 'broken' | 'expired' | 'replaced' | 'risk';
export interface Block {
  dir: 1 | -1;
  hi: number;
  lo: number;
  /** Stop level. */
  inval: number;
  /** First candle of the block, start of the leg, bar of the BOS. */
  obI: number;
  orgI: number;
  armI: number;
  touchI?: number;
  /** Swing that was broken. */
  swing: { i: number; p: number };
  atr: number;
  /** Farthest price of the leg so far. */
  ext: number;
  endI?: number;
  out?: ObOut;
}
export interface ObTrade extends Trade {
  block: Block;
  /** Stop in force on each bar after the entry, and the one for the next bar. */
  path: number[];
  stopNow: number;
  /** Best price, and its bar. */
  best: { i: number; p: number };
  how?: 'target' | 'stop' | 'trail' | 'time';
  exit?: number;
}
export interface ObResult {
  /** All blocks, in order. */
  blocks: Block[];
  /** The one that waits for its retest or entry. */
  wait?: Block;
  trades: ObTrade[];
  /** Latest unbroken swings. */
  up?: number;
  down?: number;
}
/** The close that would trigger the entry must be beyond this edge. */
export const nearEdge = (k: Pick<Block, 'dir' | 'hi' | 'lo'>): number => (k.dir === 1 ? k.hi : k.lo);
/** Bars left for the retest, or for the entry after it. */
export const barsLeft = (k: Block, li: number, p: Pick<ObParams, 'retestBars' | 'confirmBars'>): number =>
  Math.max(0, Math.min(k.armI + p.retestBars, k.touchI === undefined ? Infinity : k.touchI + p.confirmBars) - li);

/** `h4` = closed 4h candles, for the 4h trend filter only. */
export function runObRetest(b: readonly Bar[], p: ObParams, h4: readonly Bar[] = []): ObResult {
  const res: ObResult = { blocks: [], trades: [] }, L = p.swingLen, close = b.map((x) => x.c);
  const A = atr({ open: b.map((x) => x.o), high: b.map((x) => x.h), low: b.map((x) => x.l), close, volume: [], delta: [], time: [] }, 14);
  const ref = p.trend === 'ema' ? ema(close, 200) : p.trend === 'h4' ? lastClosed(b, h4, H4, ema(h4.map((x) => x.c), 200), NaN) : [];
  const swing: Record<1 | -1, { i: number; p: number } | undefined> = { 1: undefined, [-1]: undefined } as never;
  let k: Block | undefined, t: ObTrade | undefined;
  const drop = (i: number, out: ObOut) => {
    k!.endI = i;
    k!.out = out;
    k = undefined;
  };
  for (let i = 0; i < b.length; i++) {
    const x = b[i], a = A[i];
    if (Number.isNaN(a)) continue;

    // 1 · the open trade
    if (t) {
      const d = t.dir, risk = Math.abs(t.entry - t.stop), stop = t.stopNow, over = (v: number, q: number) => (v - q) * d;
      const far = d === 1 ? x.h : x.l, near = d === 1 ? x.l : x.h, worse = d === 1 ? Math.min : Math.max, better = d === 1 ? Math.max : Math.min;
      t.path.push(stop);
      if (over(far, t.best.p) > 0) t.best = { i, p: far };
      let exit: number | undefined;
      if (over(near, stop) <= 0) [exit, t.how] = [worse(x.o, stop), over(stop, t.stop) > 1e-12 ? 'trail' : 'stop'];
      else if (p.exit !== 'runner' && over(far, t.target) >= 0) [exit, t.how] = [better(x.o, t.target), 'target'];
      else if (i - t.i >= p.maxHold) [exit, t.how] = [x.c, 'time'];
      if (exit === undefined) {
        if (p.exit === 'runner') t.stopNow = better(stop, t.best.p - d * p.trailR * risk);
      } else {
        const r = over(exit, t.entry) / risk;
        // `timed` tells the flipped record to leave with the trade: its exit is no fixed price.
        Object.assign(t, { exit, exitI: i, r, win: r > 0, timed: t.how === 'trail' || t.how === 'time' });
        t = undefined;
      }
    }

    // 2 · the waiting block
    if (k && !t && i > k.armI) {
      const d = k.dir;
      k.ext = d === 1 ? Math.max(k.ext, x.h) : Math.min(k.ext, x.l);
      if (d === 1 ? x.c < k.lo || x.l <= k.inval : x.c > k.hi || x.h >= k.inval) drop(i, 'broken');
      else {
        if (k.touchI === undefined && (d === 1 ? x.l <= k.hi : x.h >= k.lo)) k.touchI = i;
        if (k.touchI !== undefined && (d === 1 ? x.c > k.hi && x.c > x.o : x.c < k.lo && x.c < x.o)) {
          const risk = (x.c - k.inval) * d;
          if (risk < MIN_RISK * k.atr || risk > MAX_RISK * k.atr || risk <= 0) drop(i, 'risk');
          else {
            const leg = ((k.ext - x.c) * d) / risk, tR = p.exit === 'fixed' ? p.fixedR : p.exit === 'leg' ? Math.min(Math.max(leg, 1), 3) : NaN;
            t = { i, dir: d, entry: x.c, stop: k.inval, target: x.c + d * tR * risk, block: k, path: [], stopNow: k.inval, best: { i, p: x.c } };
            res.trades.push(t);
            drop(i, 'entry');
          }
        } else if (i >= k.armI + p.retestBars || (k.touchI !== undefined && i - k.touchI >= p.confirmBars)) drop(i, 'expired');
      }
    }

    // 3 · swings: strictly beyond the bars on the left, equal allowed on the right
    if (i >= 2 * L) {
      const j = i - L, q = b[j];
      let up = true, down = true;
      for (let n = i - 2 * L; n <= i; n++) {
        if (n === j) continue;
        if (n < j ? b[n].h >= q.h : b[n].h > q.h) up = false;
        if (n < j ? b[n].l <= q.l : b[n].l < q.l) down = false;
      }
      if (up) swing[1] = { i: j, p: q.h };
      if (down) swing[-1] = { i: j, p: q.l };
    }

    // 4 · break of structure → order block
    for (const d of [1, -1] as const) {
      const s = swing[d];
      if (!s || (x.c - s.p) * d <= 0) continue;
      swing[d] = undefined;
      if (t || (p.trend !== 'off' && !((x.c - ref[i]) * d > 0)) || i - s.i > SWING_CAP) continue;
      let org = Math.min(s.i + 1, i);
      for (let n = org; n <= i; n++) if (d === 1 ? b[n].l < b[org].l : b[n].h > b[org].h) org = n;
      let ob = org;
      for (let n = org; n >= Math.max(org - OB_SCAN, 0); n--)
        if ((b[n].c - b[n].o) * d < 0) {
          ob = n;
          break;
        }
      let hi = -Infinity, lo = Infinity;
      const take = (n: number) => ([hi, lo] = [Math.max(hi, b[n].h), Math.min(lo, b[n].l)]);
      for (let n = ob; n <= org; n++) take(n);
      for (let m = 0; hi - lo < p.minWidth * a && m < MAX_MERGE && ob > 0; m++) take(--ob);
      if (hi - lo < p.minWidth * a || (d === 1 ? hi >= x.c : lo <= x.c)) continue;
      let body = 0, ext = d === 1 ? b[org].h : b[org].l;
      for (let n = org; n <= i; n++) {
        if (n > org) body = Math.max(body, Math.abs(b[n].c - b[n].o));
        ext = d === 1 ? Math.max(ext, b[n].h) : Math.min(ext, b[n].l);
      }
      if (p.disp > 0 && body < p.disp * a) continue;
      if (k) drop(i, 'replaced');
      k = { dir: d, hi, lo, inval: d === 1 ? lo - p.buffer * a : hi + p.buffer * a, obI: ob, orgI: org, armI: i, swing: s, atr: a, ext };
      res.blocks.push(k);
    }
  }
  if (k) res.wait = k;
  [res.up, res.down] = [swing[1]?.p, swing[-1]?.p];
  return res;
}
