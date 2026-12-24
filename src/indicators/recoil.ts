/**
 * RECOIL: port of the user's Pine v6 script "RECOIL AMZN". In the New York session a swing is swept, then a strong bar
 * closes back over it: entry, stop beyond the sweep, a first scale a fixed distance away, and a target and runner from
 * the session open ± part of the daily ATR (or 2R / 3R). A new entry replaces the running one.
 * The script also tests the levels on the entry bar, whose range came before the entry; here they count from the next
 * bar, and the stop counts first. The daily ATR is that of the last closed day. Closed bars only. Pure and DOM-free.
 */
import { type Bar, followTrade, inHours, nyDay, pivotAt, type Signal, type Trade } from './barTools';
import { atr } from './library';

export interface RecoilParams {
  pivot: number;
  atr: number;
  disp: number;
  ttl: number;
  buffer: number;
  hours: string;
  /** First scale, in price points. */
  scale: number;
  /** Which level the record closes at. */
  exit: 'target' | 'runner';
}
export const RECOIL_DEFAULTS: RecoilParams = { pivot: 5, atr: 14, disp: 0.4, ttl: 10, buffer: 0.1, hours: '0930-1600', scale: 1, exit: 'target' };
export type RecoilLevel = 'scale' | 'goal' | 'runner';
export interface RecoilTrade extends Trade, Record<RecoilLevel, number> {
  grade: 'A' | 'B' | 'C';
  wide: boolean;
  /** Bar each level was reached. */
  hits: Partial<Record<RecoilLevel | 'stop', number>>;
}
export interface RecoilResult {
  armed: Signal[];
  /** Session open while in session, else NaN. */
  open: number[];
  trades: RecoilTrade[];
}

/** `daily` = ATR of the last closed day for each bar. */
export function runRecoil(b: readonly Bar[], p: RecoilParams, daily: readonly number[]): RecoilResult {
  const h = b.map((x) => x.h), l = b.map((x) => x.l);
  const a = atr({ open: b.map((x) => x.o), high: h, low: l, close: b.map((x) => x.c), volume: [], delta: [], time: [] }, p.atr);
  const inside = inHours(p.hours);
  const out: RecoilResult = { armed: [], open: [], trades: [] };
  const swing = { 1: NaN, [-1]: NaN };
  const arm: Partial<Record<1 | -1, { i: number; tip: number; level: number }>> = {};
  let open = NaN, was = false, day = NaN;
  for (let i = 0; i < b.length; i++) {
    const x = b[i];
    const on = inside(x.t), d = nyDay(x.t);
    if (on && (!was || d !== day)) open = x.o;
    was = on;
    day = d;
    out.open.push(on ? open : NaN);
    // swing[1] = the low a long needs swept, swing[−1] = the high of a short.
    for (const dir of [1, -1] as const) {
      const px = pivotAt(dir === 1 ? l : h, i, p.pivot, dir === 1 ? -1 : 1);
      if (Number.isFinite(px)) swing[dir] = px;
    }
    for (const dir of [1, -1] as const) {
      const tip = dir === 1 ? x.l : x.h;
      if (on && !arm[dir] && (swing[dir] - tip) * dir > 0) {
        arm[dir] = { i, tip, level: swing[dir] };
        out.armed.push({ i, dir });
      }
      const s = arm[dir];
      if (s && i - s.i > p.ttl) arm[dir] = undefined;
      const q = arm[dir];
      const body = (x.c - x.o) * dir;
      if (!q || !on || !((x.c - q.level) * dir > 0) || !(body > 0) || !(body >= a[i] * p.disp)) continue;
      const stop = q.tip - dir * a[i] * p.buffer;
      const risk = (x.c - stop) * dir;
      const past = (v: number, than: number) => (v - than) * dir > 0;
      const scale = x.c + dir * p.scale;
      const near = open + dir * daily[i] * 0.25, far = open + dir * daily[i] * 0.5;
      const raw = past(near, scale) ? near : x.c + dir * risk * 2;
      const run = past(far, raw) ? far : x.c + dir * risk * 3;
      const runner = past(run, scale) ? run : x.c + dir * risk * 3;
      const goal = past(raw, scale) ? raw : NaN;
      const score = +(body >= a[i] * 0.8) + +((q.level - q.tip) * dir <= a[i] * 0.5) + +(risk <= a[i] * 1.5);
      out.trades.push({ i, dir, entry: x.c, stop, scale, goal, runner, target: p.exit === 'target' && Number.isFinite(goal) ? goal : runner, grade: score >= 3 ? 'A' : score === 2 ? 'B' : 'C', wide: risk > a[i] * 1.5, hits: {} });
      arm[dir] = undefined;
    }
  }
  out.trades.forEach((t, k) => {
    const next = out.trades[k + 1]?.i ?? Infinity;
    // Both directions can enter on one bar: the later one replaces the first at once.
    Object.assign(t, next === t.i ? { exitI: t.i, r: 0, win: false, timed: true } : followTrade(b, t.i, t.dir, t.entry, t.stop, t.target, next));
    for (let j = t.i + 1; j < b.length && j <= next; j++) {
      if (t.dir === 1 ? b[j].l <= t.stop : b[j].h >= t.stop) {
        t.hits.stop = j;
        break;
      }
      for (const n of ['scale', 'goal', 'runner'] as const) if (t.dir === 1 ? b[j].h >= t[n] : b[j].l <= t[n]) t.hits[n] ??= j;
      if (t.hits.runner !== undefined) break;
    }
  });
  return out;
}
