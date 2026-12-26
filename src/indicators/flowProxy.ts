/**
 * Flow Proxy Map: own rules built from a written description (no code was given). It estimates buying and selling from
 * candles only: every small candle inside a chart bar counts as buying when it closed up and as selling when it closed
 * down. From that come, per trading day:
 *  - heat: volume traded at each price over the last `window` bars, as a share of the busiest price;
 *  - shelves: the peaks of that heat;
 *  - absorption: a bar with heavy volume that went nowhere, or closed against its own estimated flow;
 *  - trades: price sweeps a swing or comes back to a shelf, and at least `need` of five checks agree.
 * It never sees the order book, resting orders or who traded. None of the numbers is a tested edge.
 * Closed bars only. Pure and DOM-free.
 */
import { type Bar, followTrade, inHours, nyDay, pivotAt, slotOf, type Trade } from './barTools';
import { atr, sma } from './library';

export interface FlowProxyParams {
  /** Bars the heat remembers. */
  window: number;
  /** Height of one price row, × ATR 14 at the start of the day. */
  row: number;
  /** A peak with at least this share of the busiest row is a shelf. */
  shelf: number;
  /** Volume of an absorption bar, × the average of the 50 bars before. */
  heavy: number;
  /** Its body at most this share of its range. */
  body: number;
  /** Bars on each side of a swing. */
  swing: number;
  /** Checks that must agree, of five. */
  need: number;
  /** Stop beyond the last three bars, × ATR. */
  pad: number;
  minRr: number;
  maxRr: number;
  /** Entries only in these New York hours, Monday to Friday. */
  regular: boolean;
  hours: string;
}
export const FLOW_PROXY_DEFAULTS: FlowProxyParams = { window: 72, row: 0.25, shelf: 0.6, heavy: 1.5, body: 0.35, swing: 5, need: 3, pad: 0.25, minRr: 1.5, maxRr: 4, regular: true, hours: '0930-1600' };

/** Shares of the busiest row where the levels 1–5 start: little, some, average, heavy, max. */
export const HEAT_STEPS = [0.12, 0.3, 0.5, 0.7, 0.88];
export const HEAT_WORDS = ['few', 'little', 'some', 'average', 'heavy', 'max'];
export const FLOW_CHECKS = ['swing swept', 'at a shelf', 'flow turned', 'absorption', 'close rejects'] as const;

/** One price row that kept its heat level over bars `from`–`to`. */
export interface HeatRun {
  from: number;
  to: number;
  lo: number;
  hi: number;
  level: number;
}
export interface Shelf {
  lo: number;
  hi: number;
  p: number;
  share: number;
}
export interface FlowTrade extends Trade {
  /** Which of FLOW_CHECKS agreed. */
  checks: boolean[];
}
export interface FlowProxyResult {
  buy: number[];
  sell: number[];
  heat: HeatRun[];
  /** Shelves as of the newest bar. */
  shelves: Shelf[];
  absorption: Array<{ i: number; dir: 1 | -1; rel: number }>;
  /** Volume by price of the newest trading day. */
  profile?: { from: number; lo: number; step: number; buy: number[]; sell: number[] };
  trades: FlowTrade[];
  /** The newest bar's best side when it is at a swing or shelf. */
  near?: { dir: 1 | -1; checks: boolean[] };
  /** First bar with small candles inside. */
  start: number;
}
export const checkCount = (c: readonly boolean[]): number => c.filter(Boolean).length;
export const checkWords = (c: readonly boolean[]): string => FLOW_CHECKS.filter((_, k) => c[k]).join(', ');

const CALM = 12, RECENT = 6, SWING_AGE = 150;

/** `sub`: the small candles, oldest first. `align`: they come from another market, so their prices move to the chart's. */
export function runFlowProxy(b: readonly Bar[], sub: readonly Bar[], p: FlowProxyParams, tfMs: number, day: 'utc' | 'cme', align = false): FlowProxyResult {
  const n = b.length;
  const buy = new Array<number>(n).fill(0), sell = new Array<number>(n).fill(0);
  const res: FlowProxyResult = { buy, sell, heat: [], shelves: [], absorption: [], trades: [], start: n };
  if (!n || !sub.length) return res;
  const start = b.findIndex((x) => x.t >= sub[0].t);
  if (start < 0) return res;
  res.start = start;
  const a = atr({ open: b.map((x) => x.o), high: b.map((x) => x.h), low: b.map((x) => x.l), close: b.map((x) => x.c), volume: [], delta: [], time: [] }, 14);
  const dayOf = (t: number) => (day === 'utc' ? Math.floor(t / 86_400_000) : slotOf(t, 1080));

  // Volume per bar and where inside the bar it traded.
  const parts: Array<Array<[lo: number, hi: number, buy: number, sell: number]>> = b.map(() => []);
  let k = 0;
  for (let i = start; i < n; i++) {
    const x = b[i], end = x.t + tfMs;
    while (k < sub.length && sub[k].t < x.t) k++;
    const from = k;
    while (k < sub.length && sub[k].t < end) k++;
    const own = k - from < 2;
    const list = own ? [{ ...x, v: k > from ? sub[from].v : x.v }] : sub.slice(from, k);
    const move = align && !own ? x.c - list[list.length - 1].c : 0;
    for (const s of list) {
      // A bar with nothing smaller inside: split by where it closed in its range.
      const up = own ? (s.h > s.l ? (s.c - s.l) / (s.h - s.l) : 0.5) : s.c > s.o ? 1 : s.c < s.o ? 0 : 0.5;
      const lo = Math.max(x.l, Math.min(x.h, s.l + move)), hi = Math.max(x.l, Math.min(x.h, s.h + move));
      parts[i].push([lo, hi, s.v * up, s.v * (1 - up)]);
      buy[i] += s.v * up;
      sell[i] += s.v * (1 - up);
    }
  }
  const vol = buy.map((v, i) => (i < start ? NaN : v + sell[i])), avg = sma(vol, 50);
  const net = (from: number, to: number) => {
    let s = 0;
    for (let i = Math.max(start, from); i <= to; i++) s += buy[i] - sell[i];
    return s;
  };
  const highs = b.map((x) => x.h), lows = b.map((x) => x.l);
  // Swings price has not passed yet: [price, bar].
  const swings: Record<1 | -1, Array<[number, number]>> = { 1: [], [-1]: [] };
  const open = inHours(p.hours);
  const allowed = (t: number) => !p.regular || (open(t) && ![5, 6].includes((((nyDay(t) + 3) % 7) + 7) % 7));

  let id = NaN, from = 0, step = NaN, base = 0, rows = 0;
  let roll = new Float64Array(0), dayBuy = new Float64Array(0), daySell = new Float64Array(0), level = new Int8Array(0), since = new Int32Array(0);
  const spread = (i: number, add: (row: number, buy: number, sell: number) => void) => {
    for (const [lo, hi, up, dn] of parts[i]) {
      const r0 = Math.max(0, Math.min(rows - 1, Math.floor((lo - base) / step))), r1 = Math.max(0, Math.min(rows - 1, Math.floor((hi - base) / step)));
      for (let r = r0; r <= r1; r++) {
        const part = hi > lo ? Math.max(0, Math.min(hi, base + step * (r + 1)) - Math.max(lo, base + step * r)) / (hi - lo) : 1 / (r1 - r0 + 1);
        add(r, up * part, dn * part);
      }
    }
  };
  const flush = (to: number) => {
    for (let r = 0; r < rows; r++) if (level[r]) res.heat.push({ from: since[r], to, lo: base + step * r, hi: base + step * (r + 1), level: level[r] });
  };
  let shelves: Shelf[] = [], free = start;
  for (let i = start; i < n; i++) {
    const x = b[i], d = dayOf(x.t);
    if (d !== id && a[i - 1] > 0) {
      flush(i - 1);
      id = d;
      from = i;
      step = a[i - 1] * p.row;
      // The day's full range only sizes the arrays; nothing reads a row before price has traded there.
      let hi = -Infinity, lo = Infinity;
      for (let j = i; j < n && dayOf(b[j].t) === d; j++) [hi, lo] = [Math.max(hi, b[j].h), Math.min(lo, b[j].l)];
      base = Math.floor(lo / step) * step;
      rows = Math.floor((hi - base) / step) + 1;
      [roll, dayBuy, daySell, level, since] = [new Float64Array(rows), new Float64Array(rows), new Float64Array(rows), new Int8Array(rows), new Int32Array(rows)];
    }
    if (!(step > 0)) continue;

    const rel = avg[i - 1] > 0 ? vol[i] / avg[i - 1] : 0, size = x.h - x.l, flow = buy[i] - sell[i];
    if (rel >= p.heavy && size > 0 && (Math.abs(x.c - x.o) <= p.body * size || flow * (x.c - x.o) < 0)) {
      const lean = Math.abs(flow) >= vol[i] * 0.05 ? -flow : Math.min(x.o, x.c) - x.l - (x.h - Math.max(x.o, x.c));
      if (lean) res.absorption.push({ i, dir: lean > 0 ? 1 : -1, rel });
    }

    // Trades read the shelves as they stood before this bar.
    const at = a[i];
    let best: { dir: 1 | -1; checks: boolean[] } | undefined, tie = false;
    if (at > 0)
      for (const dir of [1, -1] as const) {
        const ext = dir === 1 ? x.l : x.h;
        const swept = swings[dir === 1 ? -1 : 1].some(([q]) => (q - ext) * dir > 0 && (x.c - q) * dir > 0);
        const touch = shelves.some((s) => (ext - (dir === 1 ? s.hi : s.lo)) * dir <= at * 0.1 && (x.c - s.p) * dir > 0 && (b[i - 1].c - (dir === 1 ? s.lo : s.hi)) * dir > 0);
        if (!swept && !touch) continue;
        const checks = [swept, touch, net(i - 2, i) * dir > 0 && net(i - 2 - RECENT, i - 3) * dir < 0, res.absorption.some((q) => q.i > i - RECENT && q.dir === dir), size > 0 && Math.abs(x.c - ext) >= size * 0.6];
        const more = checkCount(checks) - (best ? checkCount(best.checks) : -1);
        tie = more === 0;
        if (more > 0) best = { dir, checks };
      }
    if (i === n - 1) res.near = tie ? undefined : best;
    if (best && !tie && checkCount(best.checks) >= p.need && i >= free && allowed(x.t + tfMs)) {
      const { dir, checks } = best;
      let edge = dir === 1 ? x.l : x.h;
      for (let j = Math.max(0, i - 2); j < i; j++) edge = dir === 1 ? Math.min(edge, b[j].l) : Math.max(edge, b[j].h);
      const stop = edge - dir * p.pad * at, risk = (x.c - stop) * dir;
      const aims = [...swings[dir].map(([q]) => q), ...shelves.map((s) => s.p)].map((q) => (q - x.c) * dir / risk).filter((r) => r >= p.minRr && r <= p.maxRr);
      if (risk > 0 && aims.length) {
        const target = x.c + dir * risk * Math.min(...aims);
        const t: FlowTrade = { i, dir, entry: x.c, stop, target, checks, ...followTrade(b, i, dir, x.c, stop, target) };
        res.trades.push(t);
        free = t.exitI === undefined ? Infinity : t.exitI + 1;
      }
    }

    for (const side of [1, -1] as const) {
      swings[side] = swings[side].filter(([q, born]) => i - born <= SWING_AGE && (side === 1 ? x.h <= q : x.l >= q));
      const q = pivotAt(side === 1 ? highs : lows, i, p.swing, side);
      if (Number.isFinite(q)) swings[side].push([q, i - p.swing]);
    }

    spread(i, (r, u, v) => {
      roll[r] += u + v;
      dayBuy[r] += u;
      daySell[r] += v;
    });
    if (i - p.window >= from) spread(i - p.window, (r, u, v) => (roll[r] = Math.max(0, roll[r] - u - v)));
    let max = 0;
    for (let r = 0; r < rows; r++) max = Math.max(max, roll[r]);
    // Yesterday's shelves stay until the new day has enough bars.
    if (i - from + 1 < CALM || !(max > 0)) continue;
    for (let r = 0; r < rows; r++) {
      const s = roll[r] / max;
      let lv = 0;
      while (lv < 5 && s >= HEAT_STEPS[lv]) lv++;
      if (lv === level[r]) continue;
      if (level[r]) res.heat.push({ from: since[r], to: i - 1, lo: base + step * r, hi: base + step * (r + 1), level: level[r] });
      level[r] = lv;
      since[r] = i;
    }
    const peaks: number[] = [];
    for (let r = 0; r < rows; r++) if (roll[r] >= max * p.shelf && roll[r] >= (roll[r - 1] ?? 0) && roll[r] > (roll[r + 1] ?? 0)) peaks.push(r);
    const kept: number[] = [];
    for (const r of peaks.sort((q, z) => roll[z] - roll[q])) if (kept.length < 4 && kept.every((q) => Math.abs(q - r) > 3)) kept.push(r);
    shelves = kept.map((r) => ({ lo: base + step * r, hi: base + step * (r + 1), p: base + step * (r + 0.5), share: roll[r] / max }));
  }
  flush(n - 1);
  res.shelves = shelves;
  if (rows) res.profile = { from, lo: base, step, buy: [...dayBuy], sell: [...daySell] };
  return res;
}
