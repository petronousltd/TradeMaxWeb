import { expect, it, describe } from 'vitest';
import { AUC_DEFAULTS, type AucExtra, type AucOrder, type AucParams, aucProblem, aucProfile, aucQty, aucState, BigOrders, runAuctionModel, thinBands } from '../src/indicators/auctionModel';
import type { Bar } from '../src/indicators/barTools';
import { strategyOfText } from '../src/notify/rules';
import { AUC_GROUPS, AUC_UI, aucEntryText, aucEventText, aucSize, aucTick } from '../src/ui/auctionModelMount';

const M = 60_000, DAY = 86_400_000, OPEN = Date.UTC(2026, 0, 6, 14, 30); // 09:30 New York
type C = [o: number, h: number, l: number, c: number, v?: number];
const at = (t0: number, list: C[]): Bar[] => list.map(([o, h, l, c, v = 100], i) => ({ t: t0 + i * M, o, h, l, c, v }));
/** A full session whose volume by price is exactly `vol(row)`. */
const session = (t0: number, lo: number, hi: number, vol: (row: number) => number): Bar[] => {
  const n = hi - lo + 1, times = Math.floor(390 / n);
  return at(t0, Array.from({ length: 390 }, (_, i): C => {
    const r = lo + (i % n);
    return [r + 0.25, r + 0.9, r + 0.1, r + 0.5, i < n * times ? vol(r) : 0];
  }));
};
const older = session(OPEN - 2 * DAY, 18_700, 18_776, (r) => (r === 18_738 ? 300 : 100));
const prior = session(OPEN - DAY, 18_540, 18_630, (r) => (r === 18_585 ? 200 : r >= 18_560 && r <= 18_610 ? 100 : 55));
const up = (a: number, b: number, per = 100): C => [a, b, a, b, (b - a) * per];
const flat = (p: number): C => [p, p, p, p, 0];
const inside: C[] = Array.from({ length: 12 }, () => [[18_604, 18_609, 18_604, 18_608], [18_608, 18_608, 18_599, 18_600], [18_600, 18_604, 18_600, 18_604], flat(18_604), flat(18_604)] as C[]).flat();
const breakout: C[] = [[18_600, 18_605, 18_598.5, 18_605, 800], up(18_605, 18_608), up(18_608, 18_610), up(18_610, 18_611), [18_611, 18_612.5, 18_611, 18_612, 150]];
const hold: C[] = [up(18_612, 18_614), up(18_614, 18_616), up(18_616, 18_618), flat(18_618), flat(18_618), up(18_618, 18_622), up(18_622, 18_630), flat(18_630), flat(18_630), flat(18_630)];
const leg: C[] = [up(18_630, 18_639), up(18_639, 18_640, 60), up(18_640, 18_646, 10), up(18_646, 18_647, 60), up(18_647, 18_660), up(18_660, 18_670), up(18_670, 18_680), up(18_680, 18_690), up(18_690, 18_700), up(18_700, 18_704.75)];
const fade: C[] = [[18_704, 18_704, 18_690, 18_690], ...Array.from({ length: 4 }, () => flat(18_690)), [18_690, 18_690, 18_670, 18_670], ...Array.from({ length: 4 }, () => flat(18_670))];
const touch: C[] = [[18_668, 18_668, 18_653, 18_655], [18_645.5, 18_652, 18_645, 18_652]];
const entry: C[] = [[18_652, 18_652, 18_639.75, 18_641], [18_641.5, 18_646.5, 18_641.5, 18_645], [18_645, 18_645.5, 18_643, 18_644.5], [18_644.5, 18_652, 18_643.75, 18_651.5]];
const setup = [...inside, ...breakout, ...hold, ...leg, ...fade];
const today = (more: C[]): Bar[] => [...older, ...prior, ...at(OPEN, more)];
const OFF = older.length + prior.length, T = setup.length;
const buy = (k: number, p: number, size = 41): AucOrder => ({ t: OPEN + (T + k) * M + 5000, p, size, dir: 1 });
const X: AucExtra = { tick: 0.25, orders: [buy(1, 18_645.5), buy(4, 18_643.25)], ordersFrom: 0 };
/** The run, cut to today: the session before trades below the older one, so it has a day of its own. */
const run = (list: C[], p: Partial<AucParams> = {}, x: AucExtra = X) => {
  const r = runAuctionModel(today(list), { ...AUC_DEFAULTS, ...p }, M, x);
  return { ...r, days: r.days.filter((d) => d.from >= OFF), locations: r.locations.filter((q) => q.i >= OFF), trades: r.trades.filter((t) => t.i >= OFF), events: r.events.filter((e) => e.i >= OFF) };
};
const kinds = (r: ReturnType<typeof run>) => r.events.map((e) => e.kind);

describe('Auction Model: direction', () => {
  it('reads the value area of the last session', () => {
    const s = run(setup).sessions;
    expect(s).toHaveLength(2);
    expect([s[1].val, s[1].vah, s[1].poc]).toEqual([18_560, 18_611, 18_585.5]);
    expect(s[0].poc).toBe(18_738.5);
  });
  it('needs a strong close outside and two more that hold', () => {
    const n = inside.length + breakout.length;
    expect(run(setup.slice(0, n + 9)).days[0].state).toBe(0);
    const r = run(setup.slice(0, n + 10));
    expect(r.days[0].state).toBe(1);
    expect(r.events).toMatchObject([{ kind: 'IMBALANCE_UP', i: OFF + n + 9 }]);
    // Weak body: opens at 18609 with the same range.
    const weak = [...breakout];
    weak[0] = [18_609, 18_609, 18_598.5, 18_605, 800];
    expect(kinds(run([...inside, ...weak, ...hold]))).toEqual([]);
    // One close back inside cancels it.
    expect(kinds(run([...inside, ...breakout, ...hold.slice(0, 4), flat(18_610), ...hold.slice(5)]))).toEqual([]);
  });
  it('goes back to balance after three closes inside', () => {
    const base = [...inside, ...breakout, ...hold];
    expect(kinds(run([...base, ...Array.from({ length: 10 }, () => flat(18_600))]))).not.toContain('BALANCE');
    const r = run([...base, ...Array.from({ length: 15 }, () => flat(18_600))]);
    expect(kinds(r).filter((k) => !k.startsWith('LVN'))).toEqual(['IMBALANCE_UP', 'BALANCE']);
    expect(aucState(r).text).toMatch(/balance/);
  });
});

describe('Auction Model: impulse upkeep', () => {
  // Pullback into the node, then a higher high at 18710 that its own two lower candles confirm.
  const higher: C[] = [...touch, up(18_652, 18_710), flat(18_709), flat(18_709), ...Array.from({ length: 10 }, () => flat(18_700))];
  it('a new extreme replaces the impulse, or at least its end', () => {
    const list = [...setup, ...higher, ...Array.from({ length: 5 }, () => flat(18_700))], r = run(list);
    expect(r.locations.at(-1)!.end).toBe(18_710);
    expect(r.locations).toHaveLength(2);
  });
  it('an impulse that price undid is never set again', () => {
    const list = [...setup, up(18_598, 18_640), [18_640, 18_640, 18_590, 18_590] as C, ...Array.from({ length: 3 }, () => flat(18_625)), ...Array.from({ length: 4 }, () => [up(18_625, 18_660), flat(18_640), flat(18_640), flat(18_630), flat(18_630)]).flat()];
    const r = run(list);
    expect(r.locations).toHaveLength(1);
    expect(r.days[0].state).toBe(1);
  });
  it('levels are prices that really traded', () => {
    const list = [...setup, ...higher], b = today(list), r = runAuctionModel(b, AUC_DEFAULTS, M, X);
    for (const q of r.locations) {
      const s = b.slice(q.from, q.to + 1), hi = Math.max(...s.map((x) => x.h)), lo = Math.min(...s.map((x) => x.l));
      expect([q.start, q.end]).toEqual(q.dir === 1 ? [lo, hi] : [hi, lo]);
      expect(q.node.lo).toBeGreaterThan(lo);
      expect(q.node.hi).toBeLessThan(hi);
    }
  });
});

it('Auction Model: impulse, node and alert level of the example', () => {
  const r = run(setup), q = r.locations[0];
  expect(r.locations).toHaveLength(1);
  expect(q).toMatchObject({ dir: 1, i: OFF + T - 1, start: 18_598.5, end: 18_704.75, node: { lo: 18_640, hi: 18_646 }, alert: 18_648 });
  expect(run(setup, { alert: 32 }).locations[0].alert).toBe(18_654);
});

describe('Auction Model: trigger', () => {
  const all = [...setup, ...touch, ...entry];
  it('never takes the first touch', () => {
    const r = run([...setup, ...touch]);
    expect(kinds(r)).toContain('LVN_APPROACH');
    expect(r.trades).toEqual([]);
  });
  it('takes the retest behind the big order', () => {
    const r = run(all), t = r.trades[0];
    expect(r.trades).toHaveLength(1);
    expect(t).toMatchObject({ i: OFF + all.length - 1, dir: 1, entry: 18_651.5, stop: 18_642.25, target: 18_738.5, mode: 'poc' });
    expect((t.target - t.entry) / (t.entry - t.stop)).toBeCloseTo(9.4, 1);
    expect(kinds(r)).toEqual(expect.arrayContaining(['BIG_ORDER', 'TRIGGER_LONG']));
  });
  it('needs the order, the full body and, when set, the open beyond the node', () => {
    expect(run(all, {}, { ...X, orders: [] }).trades).toEqual([]);
    expect(run(all, { full: 0.9 }).trades).toEqual([]);
    expect(run(all, { strict: true }).trades).toEqual([]);
    expect(run(all, { trade: '0930-1000' }).trades).toEqual([]);
    expect(run(all, { minRr: 12 }).trades).toEqual([]);
  });
  it('inside: takes the turn in the node that the written rule skips', () => {
    // Down into the node without going through it, a big buy inside, then a full close above it.
    const turn: C[] = [[18_668, 18_668, 18_653, 18_655], [18_655, 18_655, 18_641, 18_642], [18_642, 18_645, 18_642, 18_644], [18_644, 18_652, 18_643.75, 18_651.5]];
    const x = { ...X, orders: [buy(2, 18_643.25)] }, list = [...setup, ...turn];
    expect(run(list, {}, x).trades).toEqual([]);
    expect(run(list, { entry: 'inside' }, x).trades[0]).toMatchObject({ entry: 18_651.5, stop: 18_642.25, beLevel: 18_704.75 });
    expect(run(list, { entry: 'inside' }, { ...X, orders: [] }).trades).toEqual([]);
  });
  it('mirrors for shorts', () => {
    const K = 40_000, flip = (b: Bar): Bar => ({ ...b, o: K - b.o, h: K - b.l, l: K - b.h, c: K - b.c });
    const r = runAuctionModel(today(all).map(flip), AUC_DEFAULTS, M, { ...X, orders: X.orders!.map((o) => ({ ...o, p: K - o.p, dir: -1 as const })) });
    expect(r.trades[0]).toMatchObject({ dir: -1, entry: K - 18_651.5, stop: K - 18_642.25, target: K - 18_738.5 });
  });
  it('break-even past the impulse, then out at the POC, then only profit at risk', () => {
    const r = run([...all, up(18_651.5, 18_706), up(18_706, 18_740)]), t = r.trades[0], d = r.days[0];
    expect(t).toMatchObject({ how: 'target', win: true, exit: 18_738.5, beI: OFF + all.length });
    expect(t.stops[1]).toBe(18_651.75);
    expect(kinds(r).slice(-2)).toEqual(['MOVE_BE', 'TP_POC']);
    expect(d.phase).toBe(2);
    expect(d.nextRisk).toBeCloseTo(d.pnl / 2, 9);
    expect(run([...all, up(18_651.5, 18_706), [18_706, 18_706, 18_640, 18_640]]).trades[0]).toMatchObject({ how: 'even', exit: 18_651.75 });
  });
  it('stops, and ends the day at the loss limit', () => {
    const fall: C = [18_651.5, 18_652, 18_641, 18_641];
    expect(run([...all, fall]).trades[0]).toMatchObject({ how: 'stop', r: -1, win: false });
    const r = run([...all, fall], { risk: 2 });
    expect(r.days[0]).toMatchObject({ pnl: -2, limit: true, nextRisk: 0 });
    expect(kinds(r).slice(-1)).toEqual(['DAILY_LIMIT_HIT']);
    // A candle that opens past the stop fills at its open.
    expect(run([...all, [18_630, 18_631, 18_628, 18_629]]).trades[0].exit).toBe(18_630);
  });
  it('trails without a POC ahead and is flat before the close', () => {
    const r = run([...all, ...Array.from({ length: 390 - all.length }, () => flat(18_660))], { target: 'prior' }), t = r.trades[0];
    expect(t).toMatchObject({ mode: 'trail', how: 'time' });
    expect(Number.isNaN(t.target)).toBe(true);
    expect(today(all)[0].t && new Date(OPEN + (t.exitI! - OFF + 1) * M).toISOString().slice(11, 16)).toBe('20:55');
  });
  it('stand-in: a heavy candle, never called a real order', () => {
    const list = all.map((c): C => [c[0], c[1], c[2], c[3], 100]);
    for (let i = 0; i < T; i++) list[i] = setup[i];
    list[T + 4] = [18_643.5, 18_645.5, 18_643, 18_644.5, 1500];
    const r = run(list, { source: 'bars', bigLen: 5 }, { tick: 0.25 });
    expect(r.trades[0]).toMatchObject({ stop: 18_642, order: { real: false } });
    expect(run(list, { source: 'orders' }, { tick: 0.25 }).trades).toEqual([]);
  });
  it('does not repaint', () => {
    const list = [...all, up(18_651.5, 18_706), up(18_706, 18_740), ...Array.from({ length: 10 }, () => flat(18_700))];
    const b = today(list), full = runAuctionModel(b, AUC_DEFAULTS, M, X);
    for (let n = OFF + 1; n < b.length; n++) {
      const r = runAuctionModel(b.slice(0, n), AUC_DEFAULTS, M, X);
      expect(r.events).toEqual(full.events.filter((e) => e.i < n));
      expect(r.trades.map((t) => [t.i, t.entry, t.stop, t.target])).toEqual(full.trades.filter((t) => t.i < n).map((t) => [t.i, t.entry, t.stop, t.target]));
    }
  });
});

it('Auction Model: profile keeps all volume and finds the thin band', () => {
  const b = at(0, [up(100, 110), up(110, 113, 5), up(113, 125)]), q = aucProfile(b, 0, 2, 1)!;
  expect(q.rows.reduce((x, y) => x + y, 0)).toBeCloseTo(2215, 6);
  expect(thinBands(q, 100, 125, 1, 'deepest')[0]).toEqual({ lo: 111, hi: 112 });
  expect(thinBands(q, 100, 125, 3, 'deepest')[0].hi - thinBands(q, 100, 125, 3, 'deepest')[0].lo).toBe(3);
  // The thin tail at the start is not a hole; the thicker gap in the middle is.
  const tail = aucProfile(at(0, [up(100, 104, 2), up(104, 112), up(112, 115, 20), up(115, 125)]), 0, 3, 1)!;
  expect(thinBands(tail, 100, 125, 1, 'deepest')[0]).toEqual({ lo: 113, hi: 114 });
  expect(aucProfile(at(0, [flat(5)]), 0, 0, 1)).toBeUndefined();
});

describe('Auction Model: big orders', () => {
  it('joins fills of one order', () => {
    const o = new BigOrders({ fixed: true, mergeMs: 0, share: 0.2 });
    for (const [ts, price, size, side] of [[1, 100, 20, 'buy'], [1, 101, 20, 'buy'], [1, 101, 30, 'sell'], [2, 100, 29, 'buy']] as const) o.onTrade({ ts, price, size, side });
    expect(o.orders(30)).toEqual([{ t: 1, p: 100.5, size: 40, dir: 1 }, { t: 1, p: 101, size: 30, dir: -1 }]);
    expect(o.from).toBe(1);
  });
  it('measures other markets, and says nothing before it can', () => {
    const o = new BigOrders({ fixed: false, mergeMs: 0, share: 1 });
    for (let i = 0; i < 999; i++) o.onTrade({ ts: i, price: 1, size: 1 + (i % 100) / 100, side: 'buy' });
    expect([o.orders(0).length, o.from]).toEqual([0, Infinity]);
    for (let i = 999; i < 1100; i++) o.onTrade({ ts: i, price: 1, size: i === 1050 ? 50 : 1, side: 'buy' });
    expect(o.orders(0).map((q) => q.size)).toEqual([50]);
    expect(Number.isFinite(o.from)).toBe(true);
  });
});

it('Auction Model: size, settings and alerts', () => {
  expect(aucQty(250, 9.25, 2)).toBe(13);
  expect(aucSize(250, 9.25, 'NQ=F')).toBe('13 MNQ');
  expect(aucSize(250, 10, 'BTCUSDT')).toBe('25 units');
  expect([aucTick('MNQZ6'), aucTick('BTCUSDT')]).toEqual([0.25, undefined]);
  expect(aucProblem(AUC_DEFAULTS, M)).toBe('');
  expect(aucProblem(AUC_DEFAULTS, 15 * M)).toMatch(/5m or lower/);
  expect(aucProblem({ ...AUC_DEFAULTS, flat: '1700' }, M)).not.toBe('');
  for (const [, fields] of AUC_GROUPS) for (const f of fields) expect(AUC_UI).toHaveProperty(f.k);
  const r = run([...setup, ...touch, ...entry]), text = aucEntryText(r.trades[0], 'NQ', String, 100_000);
  expect(text).toBe('Auction Model · LONG NQ @ 18651.5 · SL 18642.25 · TP 18738.5 · earlier POC, 9.4R · big order · risk 0.25 % (13 MNQ) · phase 1');
  for (const t of [text, aucEventText(r.events[0], 'NQ', '1')]) expect(strategyOfText(t)).toBe('Auction Model');
});
