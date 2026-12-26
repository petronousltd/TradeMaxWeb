/**
 * Auction Model: direction → location → trigger. An own build of a model described in a public trading video.
 *
 *  1. Direction. The volume profile of the last finished session gives POC, VAH and VAL. Inside the value area the
 *     market is in balance: no trades. A strong context candle (5m) that closes outside, and the next ones holding
 *     there, put it out of balance; closing back for a few candles ends that.
 *  2. Location. The impulse runs from the swing that started the breakout to the first confirmed swing beyond it. Its
 *     own profile has a thin band, the low-volume node (LVN). A further swing in the same direction measures it again.
 *  3. Trigger, on the chart's candles (1m). Price comes back to the LVN, trades through it, returns to it, a big order
 *     prints in the trade's direction, and a full-body candle closes beyond it. The first push is never taken.
 *
 * Stop behind the big order. Target: the POC of an earlier session that lies in the trade's direction, all out there.
 * With no such POC, or on a day that already moved a lot, the stop trails instead. The stop goes to break-even once the
 * swing the pullback came from breaks. Flat before the close. Risk is a share of the account per trade, with a daily
 * limit, and once the day is in profit only a part of that profit is risked.
 *
 * Big orders: real trades where the caller has them (`BigOrders`), else a stand-in, a candle with far more volume than
 * usual. Sizes in ticks: a real tick when given, else 1/40 of the median context candle of the session before (about
 * NQ's own proportions). Every step uses closed candles up to that moment only. Pure and DOM-free.
 */
import { valueArea, VolumeProfile } from '../core/volumeProfile';
import { type Bar, hhmm, htfCandles, inHours, nyMinute, pivotAt, slotOf, type Trade } from './barTools';
import { atr } from './library';

export interface AucParams {
  /** The session whose profile counts, when trades may open, and when everything is closed; New York time. */
  hours: string;
  trade: string;
  flat: string;
  /** Breakouts before the session opens count too. */
  pre: boolean;
  ctx: number;
  rowTicks: number;
  /** Value area in %. */
  va: number;
  /** Strong candle: body as a share of its range, and range in ATRs. */
  body: number;
  range: number;
  hold: number;
  reaccept: number;
  lookback: number;
  lvn: 'deepest' | 'middle';
  lvnMin: number;
  alert: number;
  source: 'auto' | 'orders' | 'bars';
  /** Stand-in: volume × the median of the last `bigLen` candles. */
  big: number;
  bigLen: number;
  absorb: number;
  needAbsorb: boolean;
  cvd: boolean;
  cvdBars: number;
  full: number;
  /** 'retest': through the whole LVN, back to it, then the entry. 'inside': price may also turn inside it. */
  entry: 'retest' | 'inside';
  /** The whole body beyond the LVN; false = the candle may open inside it. */
  strict: boolean;
  stop: number;
  target: 'last' | 'near' | 'prior';
  minRr: number;
  be: number;
  beAt: 'swing' | 'bounce';
  /** Day's range in % of the last close that makes it a trend day. */
  trend: number;
  trail: 'swing' | 'atr';
  trailAtr: number;
  /** 0 = automatic. */
  tick: number;
  risk: number;
  dayLimit: number;
  clean: number;
  share: number;
}
export const AUC_DEFAULTS: AucParams = {
  hours: '0930-1600', trade: '0930-1200', flat: '1555', pre: false, ctx: 300_000, rowTicks: 4, va: 70,
  body: 0.6, range: 1, hold: 2, reaccept: 3, lookback: 12, lvn: 'deepest', lvnMin: 4, alert: 8,
  source: 'auto', big: 3, bigLen: 30, absorb: 4, needAbsorb: false, cvd: false, cvdBars: 5, full: 0.7, entry: 'retest', strict: false,
  stop: 4, target: 'last', minRr: 2, be: 1, beAt: 'swing', trend: 2, trail: 'swing', trailAtr: 2, tick: 0,
  risk: 0.25, dayLimit: 2, clean: 1, share: 0.5,
};
type Dir = 1 | -1;

/** Why these settings cannot run on candles of this size; '' = fine. */
export function aucProblem(p: Pick<AucParams, 'ctx' | 'hours' | 'trade' | 'flat'>, tf: number): string {
  if (tf > p.ctx || p.ctx % tf) return `use a chart of ${p.ctx / 60_000}m or lower that divides into it, best 1m`;
  const [a, z] = [hhmm(p.hours.slice(0, 4)), hhmm(p.hours.slice(5))];
  if (z <= a) return 'the session must end on the day it starts';
  if (hhmm(p.flat) <= a || hhmm(p.flat) > z) return 'the closing time must lie inside the session';
  return '';
}

// ── Profiles ──

export interface AucProfile {
  lo: number;
  step: number;
  rows: number[];
  max: number;
}
/** Value area of a profile, in prices. */
export function aucValue(q: AucProfile, pct: number): { poc: number; vah: number; val: number } | undefined {
  const vp = new VolumeProfile();
  q.rows.forEach((v, r) => vp.addLevel(r, 0, v));
  const a = valueArea(vp, pct / 100);
  return a && { poc: q.lo + (a.poc + 0.5) * q.step, vah: q.lo + (a.vah + 1) * q.step, val: q.lo + a.val * q.step };
}
/** Volume by price; each candle's volume is spread evenly over its range. No volume at all: every candle counts the same. */
export function aucProfile(b: readonly Bar[], from: number, to: number, row: number): AucProfile | undefined {
  let hi = -Infinity, lo = Infinity, vol = 0;
  for (let i = from; i <= to; i++) [hi, lo, vol] = [Math.max(hi, b[i].h), Math.min(lo, b[i].l), vol + b[i].v];
  if (!(hi > lo) || !(row > 0)) return undefined;
  const step = row * Math.max(1, Math.ceil((hi - lo) / row / 2000));
  const at = (v: number) => Math.floor(v / step + 1e-9), first = at(lo), n = Math.max(1, Math.ceil(hi / step - 1e-9) - first);
  const rows = new Array<number>(n).fill(0), row0 = first * step;
  for (let i = from; i <= to; i++) {
    const x = b[i], v = vol > 0 ? x.v : 1, size = x.h - x.l;
    const a = Math.min(n - 1, at(x.l) - first), z = Math.min(n - 1, at(x.h) - first);
    if (!(size > 0)) rows[a] += v;
    else for (let r = a; r <= z; r++) rows[r] += (v * Math.max(0, Math.min(x.h, row0 + step * (r + 1)) - Math.max(x.l, row0 + step * r))) / size;
  }
  return { lo: row0, step, rows, max: Math.max(...rows) };
}

export interface AucNode {
  lo: number;
  hi: number;
}
/**
 * Thin bands of an impulse's profile inside its middle 80 %, best first by `how`: holes with more volume on both sides.
 * Only a profile without any hole falls back to its thinnest rows, which can be the tail at one end.
 */
export function thinBands(q: AucProfile, lo: number, hi: number, minHeight: number, how: AucParams['lvn']): AucNode[] {
  const v = q.rows, n = v.length, pad = (hi - lo) * 0.1;
  const s = v.map((_, r) => (v[Math.max(0, r - 1)] + v[r] + v[Math.min(n - 1, r + 1)]) / 3);
  const a = Math.ceil((lo + pad - q.lo) / q.step - 1e-9), z = Math.floor((hi - pad - q.lo) / q.step + 1e-9) - 1;
  if (z - a < 2) return [];
  const avg = v.reduce((x, y) => x + y, 0) / n, mid = (lo + hi) / 2;
  // Volume next to a hole must be clearly higher on each side, or the hole is only a step in a slope.
  const peak = (from: number, to: number) => Math.max(0, ...s.slice(from, to)), hole = (r: number) => Math.min(peak(0, r), peak(r + 1, n)) >= s[r] + (avg - s[r]) * 0.5;
  let mins: number[] = [];
  for (let r = a; r <= z; r++) if (s[r] < avg && (r === a || s[r] < s[r - 1]) && (r === z || s[r] <= s[r + 1])) mins.push(r);
  if (mins.some(hole)) mins = mins.filter(hole);
  const centre = (r: number) => q.lo + (r + 0.5) * q.step;
  mins.sort((x, y) => (how === 'middle' ? Math.abs(centre(x) - mid) - Math.abs(centre(y) - mid) : s[x] - s[y]) || x - y);
  const out: AucNode[] = [], used = new Set<number>();
  for (const m of mins) {
    if (used.has(m)) continue;
    const top = s[m] + (avg - s[m]) * 0.25;
    let f = m, t = m;
    while (f > a && s[f - 1] <= top) f--;
    while (t < z && s[t + 1] <= top) t++;
    while ((t - f + 1) * q.step < minHeight - 1e-9 && (f > a || t < z)) if (t >= z || (f > a && s[f - 1] <= s[t + 1])) f--; else t++;
    for (let r = f; r <= t; r++) used.add(r);
    out.push({ lo: q.lo + f * q.step, hi: q.lo + (t + 1) * q.step });
  }
  return out;
}

export interface AucSession {
  slot: number;
  /** Start of its first candle and end of its last one. */
  t0: number;
  t1: number;
  hi: number;
  lo: number;
  close: number;
  /** Price of one tick for the session after it. */
  unit: number;
  poc: number;
  vah: number;
  val: number;
  profile: AucProfile;
}
interface Span {
  slot: number;
  from: number;
  to: number;
  over: boolean;
  whole: boolean;
}
/** Sessions in a candle list; `whole` = over, and not cut off by the start of the history. */
function spans(b: readonly Bar[], tf: number, hours: string): Span[] {
  const from = hhmm(hours.slice(0, 4)), len = hhmm(hours.slice(5)) - from, out: Span[] = [];
  for (let i = 0; i < b.length; i++) {
    const m = nyMinute(b[i].t);
    if (m < from || m >= from + len) continue;
    const slot = slotOf(b[i].t, from), s = out[out.length - 1];
    if (s?.slot === slot) s.to = i;
    else out.push({ slot, from: i, to: i, over: true, whole: i > 0 || m < from + tf / 60_000 });
  }
  const s = out[out.length - 1];
  if (s && s.to === b.length - 1 && nyMinute(b[s.to].t) + tf / 60_000 < from + len) s.whole = s.over = false;
  return out;
}
function sessionOf(b: readonly Bar[], tf: number, s: Span, p: AucParams, tick: number): AucSession | undefined {
  const part = b.slice(s.from, s.to + 1);
  const sizes = htfCandles(part, tf, Math.max(tf, p.ctx)).candles.map((c) => c.h - c.l).sort((x, y) => x - y);
  const unit = tick > 0 ? tick : sizes[sizes.length >> 1] / 40;
  const q = part.length > 2 && unit > 0 ? aucProfile(part, 0, part.length - 1, unit * p.rowTicks) : undefined;
  if (!q) return undefined;
  const a = aucValue(q, p.va);
  if (!a) return undefined;
  return {
    slot: s.slot, t0: part[0].t, t1: part[part.length - 1].t + tf, hi: Math.max(...part.map((x) => x.h)), lo: Math.min(...part.map((x) => x.l)), close: part[part.length - 1].c,
    unit, ...a, profile: q,
  };
}

// ── Big orders ──

export interface AucOrder {
  t: number;
  p: number;
  size: number;
  dir: Dir;
}
/**
 * Real big orders from the trade stream: fills with the same side within `mergeMs` of the first are one order. NQ takes
 * a fixed size; other markets take the biggest share of their own last orders, judged from the ones before.
 */
export class BigOrders {
  readonly list: AucOrder[] = [];
  /** From here on every trade was seen (and, with an automatic size, enough came before). */
  from = Infinity;
  private cur?: { t: number; pv: number; size: number; dir: Dir };
  private readonly sizes = new Float64Array(5000);
  private seen = 0;
  /** Automatic size; Infinity until enough orders were seen. */
  auto = Infinity;
  constructor(private readonly o: { fixed: boolean; mergeMs: number; share: number }) {}
  onTrade(t: { ts: number; price: number; size: number; side: 'buy' | 'sell' }): void {
    if (!(t.size > 0)) return;
    const dir: Dir = t.side === 'buy' ? 1 : -1, c = this.cur;
    if (this.o.fixed && this.from === Infinity) this.from = t.ts;
    if (c && c.dir === dir && t.ts >= c.t && t.ts - c.t <= this.o.mergeMs) {
      c.pv += t.price * t.size;
      c.size += t.size;
      return;
    }
    this.close();
    this.cur = { t: t.ts, pv: t.price * t.size, size: t.size, dir };
  }
  private close(): void {
    const c = this.cur;
    if (!c) return;
    this.cur = undefined;
    if (c.size >= (this.o.fixed ? 5 : this.auto)) {
      this.list.push({ t: c.t, p: c.pv / c.size, size: c.size, dir: c.dir });
      if (this.list.length > 20_000) this.list.splice(0, 5000);
    }
    if (this.o.fixed) return;
    this.sizes[this.seen++ % 5000] = c.size;
    if (this.seen >= 1000 && this.seen % 1000 === 0) {
      const v = this.sizes.slice(0, Math.min(this.seen, 5000)).sort();
      this.auto = v[Math.min(v.length - 1, Math.floor(v.length * (1 - this.o.share / 100)))];
      if (this.from === Infinity) this.from = c.t;
    }
  }
  /** Orders of at least `min` (fixed size only), the running one included. */
  orders(min: number): AucOrder[] {
    const c = this.cur, all = c && c.size >= (this.o.fixed ? 5 : this.auto) ? [...this.list, { t: c.t, p: c.pv / c.size, size: c.size, dir: c.dir }] : this.list;
    return this.o.fixed ? all.filter((x) => x.size >= min) : [...all];
  }
}

// ── The run ──

export interface AucBubble extends AucOrder {
  i: number;
  /** A real order; false = the stand-in, a candle with `rel` × the usual volume. */
  real: boolean;
  rel?: number;
}
export interface AucLocation {
  dir: Dir;
  /** Bar the swing was confirmed on: nothing here existed before it. */
  i: number;
  from: number;
  to: number;
  /** Where the impulse started and ended. */
  start: number;
  end: number;
  node: AucNode;
  /** Other thin bands, best first. */
  others: AucNode[];
  alert: number;
  profile: AucProfile;
  /** The impulse's own value area. */
  vah: number;
  val: number;
  /** Last bar it was in use. */
  last: number;
}
export interface AucTrade extends Trade {
  how?: 'target' | 'stop' | 'even' | 'trail' | 'time';
  mode: 'poc' | 'trail';
  /** Price it was closed at. */
  exit?: number;
  order: AucBubble;
  absorbed: boolean;
  /** Bar and level of the move to break-even. */
  beI?: number;
  beLevel: number;
  /** Bar that made that level. */
  beFrom: number;
  /** % of the account at risk, and whether it came out of the day's profit. */
  risk: number;
  phase: 1 | 2;
  /** The stop after each bar since the entry. */
  stops: number[];
}
export type AucKind = 'BALANCE' | 'IMBALANCE_UP' | 'IMBALANCE_DOWN' | 'LVN_SET' | 'LVN_APPROACH' | 'ABSORPTION' | 'BIG_ORDER' | 'TRIGGER_LONG' | 'TRIGGER_SHORT' | 'MOVE_BE' | 'TP_POC' | 'SL' | 'CLOSED' | 'TRAIL_MODE' | 'DAILY_LIMIT_HIT' | 'SKIPPED';
export interface AucEvent {
  i: number;
  kind: AucKind;
  dir: Dir | 0;
  p: number;
  text: string;
}
export interface AucDay {
  from: number;
  to: number;
  prior: AucSession;
  /** Tick size used that day. */
  unit: number;
  state: Dir | 0;
  loc?: AucLocation;
  /** Steps of the trigger done so far. */
  step: { near?: number; broke?: number; back?: number; order?: AucBubble; absorbed: boolean };
  /** % of the account won or lost, trades, and whether the next one risks only profit. */
  pnl: number;
  count: number;
  phase: 1 | 2;
  nextRisk: number;
  limit: boolean;
  /** False once the session is over. */
  live: boolean;
}
export interface AucResult {
  sessions: AucSession[];
  days: AucDay[];
  locations: AucLocation[];
  bubbles: AucBubble[];
  trades: AucTrade[];
  events: AucEvent[];
}
export interface AucExtra {
  /** The market's real tick; without it (and without one in the settings) sizes come from the market itself. */
  tick?: number;
  /** Buy minus sell volume per bar. */
  delta?: readonly number[];
  /** Closed context candles that reach further back than the bars, for the older sessions. */
  older?: readonly Bar[];
  orders?: readonly AucOrder[];
  /** Real orders are complete from this time on. */
  ordersFrom?: number;
}

export function runAuctionModel(b: readonly Bar[], p: AucParams, tf: number, x: AucExtra = {}): AucResult {
  const out: AucResult = { sessions: [], days: [], locations: [], bubbles: [], trades: [], events: [] };
  const n = b.length;
  if (n < 3 || aucProblem(p, tf)) return out;
  const tick = p.tick || x.tick || 0;
  const own = spans(b, tf, p.hours);
  const got = new Map<number, AucSession>();
  const add = (list: readonly Bar[], size: number, s: Span) => {
    const q = s.whole ? sessionOf(list, size, s, p, tick) : undefined;
    if (q) got.set(s.slot, q);
  };
  if (x.older?.length) for (const s of spans(x.older, p.ctx, p.hours)) add(x.older, p.ctx, s);
  for (const s of own) add(b, tf, s);
  out.sessions = [...got.values()].sort((a, z) => a.slot - z.slot);

  const real = p.source === 'bars' ? Infinity : (x.ordersFrom ?? Infinity);
  const at: AucBubble[][] = b.map(() => []);
  {
    let i = 0;
    for (const o of [...(x.orders ?? [])].sort((q, r) => q.t - r.t)) {
      while (i < n && b[i].t + tf <= o.t) i++;
      if (i >= n) break;
      if (o.t >= b[i].t && b[i].t >= real) at[i].push({ ...o, i, real: true });
    }
  }
  if (p.source !== 'orders') {
    const win: number[] = [];
    for (let i = 0; i < n; i++) {
      const q = b[i];
      if (win.length === p.bigLen && b[i].t < real) {
        const mid = [...win].sort((r, s) => r - s)[p.bigLen >> 1], d = Math.sign(x.delta?.[i] || q.c - q.o);
        if (mid > 0 && q.v >= p.big * mid && d) at[i].push({ i, t: q.t, p: (q.h + q.l + q.c) / 3, size: q.v, dir: d as Dir, real: false, rel: q.v / mid });
      }
      win.push(q.v);
      if (win.length > p.bigLen) win.shift();
    }
  }
  out.bubbles = at.flat();

  const { candles, done } = htfCandles(b, tf, p.ctx);
  const hs = candles.map((c) => c.h), ls = candles.map((c) => c.l);
  const ohlc = (v: ReadonlyArray<{ o: number; h: number; l: number; c: number }>) => ({ open: v.map((q) => q.o), high: v.map((q) => q.h), low: v.map((q) => q.l), close: v.map((q) => q.c), volume: [], delta: [], time: [] });
  const actx = atr(ohlc(candles), 14), a1 = p.trail === 'atr' ? atr(ohlc(b), 14) : [];

  const last = own[own.length - 1];
  const segs = own.map((s, k) => ({ from: p.pre && k ? own[k - 1].to + 1 : s.from, to: s.to, slot: s.slot, over: s.over, open: s.from }));
  if (p.pre && last && last.to < n - 1) segs.push({ from: last.to + 1, to: n - 1, slot: Infinity, over: false, open: n });
  for (const seg of segs) {
    const past = out.sessions.filter((s) => s.slot < seg.slot && s.t1 <= b[seg.from].t), prior = past[past.length - 1];
    if (prior) out.days.push(runDay(b, p, tf, x, out, { ...seg, prior, past, at, candles, done, hs, ls, actx, a1 }));
  }
  return out;
}

interface DayIn {
  from: number;
  to: number;
  over: boolean;
  /** First bar of the session itself. */
  open: number;
  prior: AucSession;
  past: AucSession[];
  at: AucBubble[][];
  candles: ReturnType<typeof htfCandles>['candles'];
  done: number[];
  hs: number[];
  ls: number[];
  actx: number[];
  a1: number[];
}
const px = (v: number): string => String(Number(v.toPrecision(8)));

function runDay(b: readonly Bar[], p: AucParams, tf: number, x: AucExtra, out: AucResult, q: DayIn): AucDay {
  const { prior, candles } = q, u = p.tick || x.tick || prior.unit;
  const inTrade = inHours(p.trade), end = hhmm(p.flat);
  const day: AucDay = { from: q.from, to: q.to, prior, unit: u, state: 0, step: { absorbed: false }, pnl: 0, count: 0, phase: 1, nextRisk: p.risk, limit: false, live: !q.over };
  const say = (i: number, kind: AucKind, dir: Dir | 0, price: number, text: string) => out.events.push({ i, kind, dir, p: price, text });
  let cand: { dir: Dir; k: number; left: number } | undefined, broke = 0, back = 0;
  let endK = 0, startK = 0, held = 0;
  let opp: { p: number; worst: number } | undefined, bounce = NaN;
  // Furthest price since the impulse, and the end of an impulse that price has undone.
  let ext = NaN, extI = 0, undone = NaN;
  let tr: AucTrade | undefined, stop = NaN, trailed = false;
  let hi = -Infinity, lo = Infinity, skipped = -1;
  const reset = () => {
    day.step = { absorbed: false };
    opp = undefined;
    bounce = NaN;
  };
  const drop = () => {
    day.loc = undefined;
    reset();
  };
  const plan = () => {
    day.phase = day.count >= p.clean && day.pnl > 1e-9 ? 2 : 1;
    day.nextRisk = Math.max(0, Math.min(day.phase === 2 ? day.pnl * p.share : p.risk, p.dayLimit + day.pnl));
  };

  const locate = (i: number, c: number, dir: Dir) => {
    const v = dir === 1 ? q.hs : q.ls, m = c - 2;
    if (m < broke || Number.isNaN(pivotAt(v, c, 2, dir))) return;
    const old = day.loc, end = old?.end ?? undone;
    if ((v[m] - end) * dir <= 0) return;
    // The first impulse starts at the swing before the breakout. After a new extreme: a new leg from the pullback once
    // that reached the LVN, else (or with no thin band in that leg) the whole move again. An undone impulse never returns.
    if (Number.isNaN(end)) measure(i, m, dir, Math.max(0, broke - p.lookback + 1), broke);
    else if (!old) measure(i, m, dir, endK, m);
    else if (day.step.near === undefined || !measure(i, m, dir, endK, m)) measure(i, m, dir, startK, startK);
  };
  const measure = (i: number, m: number, dir: Dir, a: number, z: number): boolean => {
    const v = dir === 1 ? q.hs : q.ls, far = dir === 1 ? q.ls : q.hs;
    let s = a;
    for (let k = a; k <= z; k++) if ((far[k] - far[s]) * dir <= 0) s = k;
    let e = s;
    for (let k = s; k <= m; k++) if ((v[k] - v[e]) * dir >= 0) e = k;
    let from = candles[s].from, to = candles[e].to;
    const [A, B] = dir === 1 ? (['l', 'h'] as const) : (['h', 'l'] as const);
    for (let k = from; k <= candles[s].to; k++) if (b[k][A] === far[s]) from = k;
    for (let k = to; k >= candles[e].from; k--) if (b[k][B] === v[e]) to = k;
    const low = Math.min(far[s], v[e]), high = Math.max(far[s], v[e]);
    const prof = to > from ? aucProfile(b, from, to, u * p.rowTicks) : undefined;
    const bands = prof ? thinBands(prof, low, high, u * p.lvnMin, p.lvn) : [];
    if (!prof || !bands.length) return false;
    const va = aucValue(prof, p.va)!;
    [startK, endK, ext, extI, undone] = [s, e, v[e], to, NaN];
    reset();
    const node = bands[0];
    day.loc = { dir, i, from, to, start: far[s], end: v[e], node, others: bands.slice(1, 4), alert: dir === 1 ? node.hi + p.alert * u : node.lo - p.alert * u, profile: prof, vah: va.vah, val: va.val, last: i };
    out.locations.push(day.loc);
    say(i, 'LVN_SET', dir, node.lo, `low-volume node ${px(node.lo)} to ${px(node.hi)}`);
    return true;
  };

  const context = (i: number, c: number) => {
    const k = candles[c], up = k.c > prior.vah, dn = k.c < prior.val;
    if (day.state) {
      back = (day.state === 1 ? up : dn) ? 0 : back + 1;
      if (back >= p.reaccept) {
        day.state = 0;
        drop();
        say(i, 'BALANCE', 0, k.c, 'closed back in the value area');
      }
    }
    if (cand) {
      if (cand.dir === 1 ? up : dn) cand.left--;
      else cand = undefined;
    }
    const dir: Dir | 0 = up ? 1 : dn ? -1 : 0, size = k.h - k.l;
    if (!cand && dir && dir !== day.state && size > 0 && ((k.c - k.o) * dir) / size >= p.body - 1e-9 && size >= p.range * q.actx[c]) cand = { dir, k: c, left: p.hold };
    if (cand && cand.left <= 0) {
      day.state = cand.dir;
      broke = cand.k;
      back = held = 0;
      cand = undefined;
      undone = NaN;
      drop();
      say(i, day.state === 1 ? 'IMBALANCE_UP' : 'IMBALANCE_DOWN', day.state, k.c, `out of balance ${day.state === 1 ? 'above' : 'below'} the value area`);
    }
    // Swings after the breakout that were confirmed while the market still had to hold count too.
    if (day.state) for (let k = day.loc ? c : Math.max(broke + 2, held); k <= c; k++) locate(i, k, day.state);
    held = c + 1;
  };

  const target = (entry: number, dir: Dir): number => {
    const ahead = (s: AucSession) => (s.poc - entry) * dir > 0;
    const list = p.target === 'prior' ? [prior].filter(ahead) : q.past.filter(ahead);
    if (p.target === 'near') list.sort((r, s) => Math.abs(s.poc - entry) - Math.abs(r.poc - entry));
    return list[list.length - 1]?.poc ?? NaN;
  };

  const manage = (i: number, cs: number[]) => {
    const t = tr!, d = t.dir, k = b[i];
    const over = nyMinute(k.t) + tf / 60_000 >= end || (q.over && i === q.to);
    const close = (exit: number, how: NonNullable<AucTrade['how']>) => {
      const r = ((exit - t.entry) * d) / Math.abs(t.entry - t.stop);
      Object.assign(t, { exitI: i, exit, how, r, win: r > 0, timed: how !== 'target' && how !== 'stop' });
      t.stops.push(stop);
      tr = undefined;
      day.pnl += t.risk * r;
      day.count++;
      say(i, how === 'target' ? 'TP_POC' : how === 'time' ? 'CLOSED' : 'SL', d, exit, `${{ target: 'target POC reached', stop: 'stopped', even: 'closed by the break-even stop', trail: 'closed by the trailing stop', time: 'closed before the end of the session' }[how]} ${r >= 0 ? '+' : ''}${r.toFixed(2)}R`);
      plan();
      if (!day.limit && day.pnl <= -p.dayLimit + 1e-9) {
        day.limit = true;
        say(i, 'DAILY_LIMIT_HIT', 0, exit, `daily loss limit of ${p.dayLimit} % reached, no more entries today`);
      }
    };
    // The stop counts first. A candle that opens past it fills there, not at the stop.
    if (d === 1 ? k.l <= stop : k.h >= stop) return close(d === 1 ? Math.min(stop, k.o) : Math.max(stop, k.o), trailed ? 'trail' : t.beI !== undefined ? 'even' : 'stop');
    if (d === 1 ? k.h >= t.target : k.l <= t.target) return close(t.target, 'target');
    if (over) return close(k.c, 'time');
    const tighten = (v: number) => (v - stop) * d > 0 && ((stop = v), true);
    if (t.beI === undefined && (d === 1 ? k.h > t.beLevel : k.l < t.beLevel)) {
      t.beI = i;
      tighten(t.entry + d * p.be * u);
      say(i, 'MOVE_BE', d, stop, 'stop to break-even');
    }
    if (t.mode === 'trail') {
      if (p.trail === 'atr') trailed = tighten(k.c - d * p.trailAtr * q.a1[i]) || trailed;
      else
        for (const c of cs) {
          const v = c - 2 >= 0 && candles[c - 2].to > t.i ? pivotAt(d === 1 ? q.ls : q.hs, c, 2, -d as Dir) : NaN;
          if (Number.isFinite(v)) trailed = tighten(v - d * p.stop * u) || trailed;
        }
    }
    t.stops.push(stop);
  };

  const trigger = (i: number) => {
    const L = day.loc!, d = L.dir, k = b[i], st = day.step;
    L.last = i;
    if (i <= L.i) return;
    // Everything below is written for a long; `d` mirrors it.
    const worst = d === 1 ? k.l : k.h, best = d === 1 ? k.h : k.l;
    const near = d === 1 ? L.node.hi : L.node.lo, far = d === 1 ? L.node.lo : L.node.hi;
    const past = (v: number, level: number) => (v - level) * d;
    if (past(best, ext) > 0) [ext, extI] = [best, i];
    if (past(k.c, L.start) < 0) {
      undone = ext;
      return drop();
    }
    if (st.near === undefined) {
      if (past(worst, L.alert) > 0) return;
      st.near = i;
      say(i, 'LVN_APPROACH', d, L.alert, `price is coming to the low-volume node ${px(L.node.lo)} to ${px(L.node.hi)}`);
    }
    bounce = i > st.near ? (d === 1 ? Math.max : Math.min)(Number.isNaN(bounce) ? best : bounce, best) : bounce;
    const stopOf = (o: AucBubble) => (o.real ? o.p : d === 1 ? b[o.i].l : b[o.i].h) - d * p.stop * u;
    if (st.order && past(worst, stopOf(st.order)) <= 0) st.order = undefined;
    if (st.broke === undefined) {
      if (p.entry === 'inside' ? past(worst, near) < 0 : past(worst, far) < 0) st.broke = i;
      if (p.entry === 'inside') st.back = st.broke;
    } else if (st.back === undefined && past(best, near) >= 0) st.back = i;
    const fresh = st.back !== undefined && st.back < i;
    if (opp) opp.worst = d === 1 ? Math.min(opp.worst, k.l) : Math.max(opp.worst, k.h);
    let soaked = false;
    for (const o of q.at[i]) {
      if (past(o.p, far) < -p.absorb * u || past(o.p, L.alert) > 0) continue;
      if (o.dir !== d) {
        opp = { p: o.p, worst };
        // The stand-in shows it inside one candle: heavy selling that closed up or left a long wick.
        if (!o.real) soaked = past(k.c, k.o) >= 0 || (Math.min(k.o * d, k.c * d) - worst * d) >= (k.h - k.l) / 2;
      } else if (!st.order && st.broke !== undefined) {
        st.order = o;
        say(i, 'BIG_ORDER', d, o.p, `${o.real ? `big ${d === 1 ? 'buy' : 'sell'} order` : `heavy ${d === 1 ? 'buying' : 'selling'} candle (${o.rel!.toFixed(1)}x volume)`} at ${px(o.p)}`);
      }
    }
    if (!st.absorbed && opp && (soaked || past(k.c, opp.p) >= 0) && past(opp.worst, d === 1 ? Math.min(far, opp.p) : Math.max(far, opp.p)) >= -p.absorb * u) {
      st.absorbed = true;
      say(i, 'ABSORPTION', d, opp.p, `${d === 1 ? 'selling' : 'buying'} absorbed at ${px(opp.p)}`);
    }
    const size = k.h - k.l;
    if (!fresh || !st.order || !(size > 0) || tr || day.limit || day.nextRisk <= 1e-9) return;
    if (!inTrade(k.t) || nyMinute(k.t) + tf / 60_000 >= end || i < q.open) return;
    if (((k.c - k.o) * d) / size < p.full - 1e-9 || past(k.c, near) <= 0 || past(k.o, p.strict ? near : far) <= 0 || past(worst, L.alert) > 0) return;
    if (p.needAbsorb && !st.absorbed) return;
    if (p.cvd) {
      let sum = 0;
      for (let j = Math.max(0, i - p.cvdBars + 1); j <= i; j++) sum += x.delta?.[j] ?? Math.sign(b[j].c - b[j].o) * b[j].v;
      if (sum * d <= 0) return;
    }
    const entry = k.c, sl = stopOf(st.order), risk = (entry - sl) * d;
    if (!(risk > 0)) return;
    const poc = hi - lo >= (prior.close * p.trend) / 100 ? NaN : target(entry, d);
    if (Math.abs(poc - entry) / risk < p.minRr) {
      if (skipped !== L.i) say(i, 'SKIPPED', d, entry, `trigger left out: the POC ${px(poc)} pays only ${(Math.abs(poc - entry) / risk).toFixed(1)}R`);
      skipped = L.i;
      return;
    }
    const mode = Number.isNaN(poc) ? 'trail' : 'poc';
    tr = { i, dir: d, entry, stop: sl, target: poc, mode, order: st.order, absorbed: st.absorbed, beLevel: p.beAt === 'swing' || Number.isNaN(bounce) ? ext : bounce, beFrom: p.beAt === 'swing' || Number.isNaN(bounce) ? extI : i, risk: day.nextRisk, phase: day.phase, stops: [sl] };
    [stop, trailed] = [sl, false];
    out.trades.push(tr);
    say(i, d === 1 ? 'TRIGGER_LONG' : 'TRIGGER_SHORT', d, entry, mode === 'poc' ? `target POC ${px(poc)}` : 'no fixed target');
    if (mode === 'trail') say(i, 'TRAIL_MODE', d, sl, hi - lo >= (prior.close * p.trend) / 100 ? 'trend day: the stop trails' : 'no earlier POC ahead: the stop trails');
    // Another trade at this node needs a break and a return of its own.
    day.step = { near: i, absorbed: false };
    opp = undefined;
    bounce = NaN;
  };

  for (let i = q.from; i <= q.to; i++) {
    if (i >= q.open) [hi, lo] = [Math.max(hi, b[i].h), Math.min(lo, b[i].l)];
    const cs: number[] = [];
    for (let c = i ? q.done[i - 1] : 0; c < q.done[i]; c++) if (candles[c].from >= q.from) cs.push(c);
    if (tr) manage(i, cs);
    for (const c of cs) context(i, c);
    if (day.loc) trigger(i);
  }
  return day;
}

/** What the model waits for now, in one line. */
export function aucState(r: AucResult): { text: string; dir: Dir | 0; day?: AucDay; trade?: AucTrade } {
  const day = r.days[r.days.length - 1], t = r.trades[r.trades.length - 1];
  if (!day) return { text: 'needs a full session before today', dir: 0 };
  if (t && t.exitI === undefined) return { text: t.dir === 1 ? 'long' : 'short', dir: t.dir, day, trade: t };
  if (!day.live) return { text: 'session over', dir: 0, day };
  if (day.limit) return { text: 'daily loss limit reached', dir: 0, day };
  if (!day.state) return { text: 'in balance, no trades', dir: 0, day };
  const s = day.step;
  const text = !day.loc ? 'out of balance, waiting for an impulse and its pullback' : s.near === undefined ? 'waiting for price at the LVN' : s.broke === undefined ? 'at the LVN, waiting for the break' : s.back === undefined ? 'broke the LVN, waiting for the retest' : !s.order ? 'retested, waiting for a big order' : 'big order in, waiting for a full-body close';
  return { text, dir: day.state, day };
}
/** Contracts for a risk in dollars; `point` = dollars per 1.0 of price per contract. Whole contracts only for futures. */
export const aucQty = (usd: number, dist: number, point?: number): number => (point ? Math.floor(usd / (dist * point) + 1e-9) : usd / dist);
