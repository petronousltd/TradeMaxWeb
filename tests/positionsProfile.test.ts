import { describe, expect, it } from 'vitest';
import { POSITIONS_PROFILE, boxTrades, oneAtATime, flipTrades, perfOf, tradeR, breakTrades, setupStats, setupVerdict, type PPTrade, pocEvents, optsOf, twoPropZ, wilson, buildRows, contextFor, findNodes, nodeState, scanEvents, walkHistory, type PPOpts, type PPRows } from '../src/indicators/positionsProfile';
import type { Ohlcv } from '../src/indicators/library';

const NODE_OPTS = { smooth: 1, hvnPct: 0.5, lvnPct: 0.25, mergeRows: 1 };
// Rows of 1 point from 100: 10 at 100–101, 2 + 2 at 101–103 (thin), 12 + 12 at 103–105.
const rows: PPRows = { lo: 100, step: 1, vol: [10, 2, 2, 12, 12], buy: [5, 1, 1, 6, 6], sell: [5, 1, 1, 6, 6], realDelta: false };

const bars = (closes: number[], lows?: number[]): Ohlcv => ({
  time: closes.map((_, i) => i * 60000),
  open: closes.map((c, i) => (i ? closes[i - 1] : c)),
  high: closes.map((c, i) => Math.max(c, i ? closes[i - 1] : c) + 0.05),
  low: closes.map((c, i) => lows?.[i] ?? Math.min(c, i ? closes[i - 1] : c) - 0.05),
  close: closes,
  volume: closes.map(() => 100),
  delta: closes.map(() => 0),
});

describe('Positions Profile', () => {
  const pr = findNodes(rows, NODE_OPTS);
  it('finds the two wide nodes and the thin gap between them', () => {
    expect(pr.nodes.map((n) => [n.bot, n.top])).toEqual([
      [100, 101],
      [103, 105],
    ]);
    expect(pr.gaps).toHaveLength(1);
    expect(pr.gaps[0]).toMatchObject({ bot: 101, top: 103, thin: true });
  });
  it('colours by who is winning: above / inside / below', () => {
    const b = pr.nodes[1];
    expect(nodeState(b, 106)).toBe('above');
    expect(nodeState(b, 104)).toBe('inside');
    expect(nodeState(b, 102)).toBe('below');
  });
  it('step-in 104.6–105.0, get-out 103.0–103.4, air pocket to 101', () => {
    const cx = contextFor(pr, 1, 'long', 0.2 * 2);
    expect(cx.stepIn[0]).toBeCloseTo(104.6, 9);
    expect(cx.stepIn[1]).toBeCloseTo(105, 9);
    expect(cx.getOut[0]).toBeCloseTo(103, 9);
    expect(cx.getOut[1]).toBeCloseTo(103.4, 9);
    expect(cx.next).toBe(101);
  });
  it('DEFENDED after a test, BREAK_GET_OUT on a close below the node, then the air-pocket run', () => {
    const cx = contextFor(pr, 1, 'long', 0.4);
    const def = scanEvents(bars([106, 104.8, 105.3]), 1, 2, cx, 3, 50);
    expect(def.map((e) => e.type)).toEqual(['TEST_STEP_IN', 'DEFENDED']);
    const brk = scanEvents(bars([106, 104.8, 102.9, 102, 100.9]), 1, 4, cx, 3, 50);
    expect(brk.map((e) => e.type)).toEqual(['TEST_STEP_IN', 'BREAK_GET_OUT', 'AIR_POCKET_RUN']);
    expect(brk[2]).toMatchObject({ at: 4, bars: 2 });
  });
  it('price-action confirmation: a down candle back above the band is not a defence under "Candle"', () => {
    const cx = contextFor(pr, 1, 'long', 0.4);
    const d = bars([106, 104.8, 105.3]);
    d.open[2] = 105.6; // closes above the band but as a red candle
    expect(scanEvents(d, 1, 2, cx, 3, 50, 'Close back').map((e) => e.type)).toContain('DEFENDED');
    expect(scanEvents(d, 1, 2, cx, 3, 50, 'Candle').map((e) => e.type)).not.toContain('DEFENDED');
  });
  it('drops a test still undecided when the data ends', () => {
    const cx = contextFor(pr, 1, 'long', 0.4);
    expect(scanEvents(bars([106, 104.8]), 1, 1, cx, 3, 50)).toEqual([]);
  });
  it('statistics: Wilson interval and two-proportion z', () => {
    const [lo, hi] = wilson(80, 100);
    expect(lo).toBeCloseTo(0.711, 3);
    expect(hi).toBeCloseTo(0.867, 3);
    expect(twoPropZ(80, 100, 50, 100)).toBeCloseTo(4.45, 2);
    expect(twoPropZ(50, 100, 50, 100)).toBe(0);
  });
  it('spreads each bar over its rows and splits buyers / sellers by real delta', () => {
    const d: Ohlcv = { time: [0], open: [100], high: [104], low: [100], close: [103], volume: [80], delta: [40] };
    const r = buildRows(d, 0, 0, 4)!;
    expect(r.vol.map((v) => +v.toFixed(6))).toEqual([20, 20, 20, 20]);
    expect(r.buy[0]).toBeCloseTo(15, 9); // (80 + 40) / 2 = 60 buy → 75 %
    expect(r.realDelta).toBe(true);
  });
  it('history never looks ahead: a prefix reports the same events', () => {
    let s = 7;
    const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647) - 0.5;
    const cl: number[] = [];
    let p = 100;
    for (let i = 0; i < 1500; i++) cl.push(100 + 6 * Math.sin(i / 45) + (p += rnd() * 0.6) - 100);
    const d = bars(cl);
    d.volume = cl.map(() => 50 + Math.abs(rnd()) * 100);
    const o: PPOpts = { ...NODE_OPTS, smooth: 3, mode: 'Fixed lookback', lookback: 200, rows: 40, depthPct: 20, depthAtr: 0, defendBars: 3, runBars: 50, evalBars: 100000, confirm: 'Close back', step: 10, swingLen: 10 };
    const atr = cl.map(() => 1);
    const full = walkHistory(d, o, atr);
    const m = 1100;
    const pre = walkHistory({ ...Object.fromEntries(Object.entries(d).map(([k, v]) => [k, (v as number[]).slice(0, m)])) } as unknown as Ohlcv, o, atr);
    const key = (e: { type: string; at: number; side: string }) => `${e.type}${e.at}${e.side}`;
    expect(full.tests).toBeGreaterThan(5);
    // The prefix drops tests still undecided at its end, so compare up to a few bars before it.
    expect(pre.events.filter((e) => e.at < m - 10).map(key)).toEqual(full.events.filter((e) => e.at < m - 10).map(key));
    expect(full.ctrlTests).toBeGreaterThan(0);
  });
  it('the indicator runs on a chart-sized series', () => {
    const cl = Array.from({ length: 3000 }, (_, i) => 100 + 5 * Math.sin(i / 60) + (i % 7) * 0.1);
    const inp = Object.fromEntries(POSITIONS_PROFILE.inputs.map((x) => [x.id, x.default])) as Record<string, string | number | boolean>;
    const t = performance.now();
    const out = POSITIONS_PROFILE.compute(bars(cl), inp);
    expect(performance.now() - t).toBeLessThan(1500);
    expect(out._stats).toHaveLength(8);
    expect(out.defLong).toHaveLength(3000);
  });
});

describe('Positions now (live estimate)', () => {
  it('counts buyers above price as trapped and selling below their entry as possible exits', async () => {
    const { positionsNow } = await import('../src/indicators/positionsProfile');
    const r: PPRows = { lo: 100, step: 1, vol: [10, 10, 10, 10], buy: [5, 5, 8, 8], sell: [5, 5, 2, 2], realDelta: false };
    // Live close 101.5: buyers in rows 102–104 (16 of 26) are underwater; sellers in row 100 (5 of 14) too.
    const d = bars([103, 102, 101.5]);
    d.delta = [0, -40, -40]; // the last two bars are mostly selling
    const nw = positionsNow(d, r, 0, 2);
    expect(nw.trappedBuy).toBeCloseTo(16 / 26, 9);
    expect(nw.trappedSell).toBeCloseTo(5 / 14, 9);
    expect(nw.trappedBuyAt).toBeCloseTo((8 * 102.5 + 8 * 103.5) / 16, 9);
    expect(nw.newBuyShare).toBeCloseTo(0.3, 9); // (100 − 40) / 2 / 100
    expect(nw.exitLong).toBeGreaterThan(0);
  });
});

describe('Positions Profile node split', () => {
  it('splits one wide run at a clear valley into two nodes with a thin gap', () => {
    const r: PPRows = { lo: 0, step: 1, vol: [10, 12, 10, 3, 10, 12, 10], buy: [5, 6, 5, 1, 5, 6, 5], sell: [5, 6, 5, 2, 5, 6, 5], realDelta: false };
    const one = findNodes(r, { smooth: 1, hvnPct: 0.2, lvnPct: 0.25, mergeRows: 1, splitPct: 0 });
    expect(one.nodes).toHaveLength(1);
    const two = findNodes(r, { smooth: 1, hvnPct: 0.2, lvnPct: 0.25, mergeRows: 1, splitPct: 0.6 });
    expect(two.nodes.map((n) => [n.bot, n.top])).toEqual([
      [0, 3],
      [4, 7],
    ]);
    expect(two.gaps[0]).toMatchObject({ bot: 3, top: 4, thin: true });
  });
});

describe('Positions Profile trade boxes', () => {
  const mk = (rows: Array<[number, number, number, number]>): Ohlcv => ({
    time: rows.map((_, i) => i * 60_000),
    open: rows.map((r) => r[0]),
    high: rows.map((r) => r[1]),
    low: rows.map((r) => r[2]),
    close: rows.map((r) => r[3]),
    volume: rows.map(() => 10),
    delta: rows.map(() => NaN),
  });
  it('long box: stop past the band, target 1.5R, win / loss / open', () => {
    // entry close 105 at bar 0, band 104.6–105, stopAtr 0 → stop 104.6, risk 0.4, target 105.6
    const d = mk([
      [105, 105.2, 104.8, 105],
      [105, 105.3, 104.9, 105.2],
      [105.2, 105.7, 105.1, 105.6],
    ]);
    const a = [1, 1, 1];
    const [t] = boxTrades(d, [{ type: 'DEFENDED', at: 0, side: 'long', band: [104.6, 105] }], a, 1.5, 0, 50);
    expect(t.stop).toBeCloseTo(104.6);
    expect(t.target).toBeCloseTo(105.6);
    expect(t).toMatchObject({ result: 'win', end: 2 });
    const lossD = mk([
      [105, 105.2, 104.8, 105],
      [105, 105.7, 104.5, 105],
    ]);
    expect(boxTrades(lossD, [{ type: 'DEFENDED', at: 0, side: 'long', band: [104.6, 105] }], a, 1.5, 0, 50)[0].result).toBe('loss'); // both touched → loss
    const openD = mk([
      [105, 105.2, 104.8, 105],
      [105, 105.3, 104.9, 105.1],
    ]);
    expect(boxTrades(openD, [{ type: 'DEFENDED', at: 0, side: 'long', band: [104.6, 105] }], a, 1.5, 0, 50)[0].result).toBe('open');
  });
  it('short box mirrors, and the indicator outputs boxes + stats', () => {
    const d = mk([
      [103, 103.2, 102.9, 103],
      [103, 103.1, 102.3, 102.4],
    ]);
    const [t] = boxTrades(d, [{ type: 'DEFENDED', at: 0, side: 'short', band: [103, 103.4] }], [1, 1], 1.5, 0, 50);
    expect(t).toMatchObject({ result: 'win', stop: 103.4 });
    expect(t.target).toBeCloseTo(102.4);
  });
});

describe('Positions Profile POC boxes', () => {
  it('long on a touch of the POC below that closes back above, stop past the wick', () => {
    const n = 400;
    const time: number[] = [], open: number[] = [], high: number[] = [], low: number[] = [], close: number[] = [], volume: number[] = [], delta: number[] = [];
    for (let i = 0; i < n; i++) {
      // Build a node at 100 (lots of volume), then trade above it at 104, then dip to 100 and reject.
      const c = i < 300 ? 100 + Math.sin(i) * 0.3 : i === 350 ? 100.6 : 104 + Math.sin(i) * 0.3;
      const lo = i === 350 ? 99.9 : c - 0.3;
      time.push(i * 60_000);
      open.push(i === 350 ? 101.5 : c);
      high.push(i === 350 ? 101.5 : c + 0.3);
      low.push(lo);
      close.push(c);
      volume.push(i < 300 ? 50 : 5);
      delta.push(NaN);
    }
    const d = { time, open, high, low, close, volume, delta };
    const o = { ...optsOf({ mode: 'Fixed lookback', lookback: 340, rows: 60, smooth: 3, hvnPct: 35, lvnPct: 25, mergeRows: 1, splitPct: 60, depthMode: '% of node', depthPct: 20, depthAtr: 0.25, defendBars: 3, confirm: 'Close back', runBars: 50, evalBars: 100 }) };
    const ev = pocEvents(d, o, close.map(() => 0.5));
    const e = ev.find((x) => x.at === 350);
    expect(e?.side).toBe('long');
    expect(e?.band?.[0]).toBeCloseTo(99.9);
    // Nothing before the profile could see it (no lookahead): every event is after the lookback.
    expect(ev.every((x) => x.at > 340)).toBe(true);
  });
});

describe('Positions Profile break setups and verdicts', () => {
  const mk = (rows: Array<[number, number, number, number]>): Ohlcv => ({
    time: rows.map((_, i) => i * 60_000),
    open: rows.map((r) => r[0]),
    high: rows.map((r) => r[1]),
    low: rows.map((r) => r[2]),
    close: rows.map((r) => r[3]),
    volume: rows.map(() => 10),
    delta: rows.map(() => NaN),
  });
  it('a node below price breaking down is a SHORT to the next node, stop back inside the get-out band', () => {
    // node bottom 103, get-out band 103–103.4, next node top 101; break close 102.8
    const d = mk([
      [103.2, 103.3, 102.7, 102.8],
      [102.8, 102.9, 101.8, 101.9],
      [101.9, 102, 100.9, 101],
    ]);
    const [t] = breakTrades(d, [{ type: 'BREAK_GET_OUT', at: 0, side: 'long', band: [103, 103.4], next: 101 }], [1, 1, 1], 0, 50, 1);
    expect(t).toMatchObject({ side: 'short', kind: 2, stop: 103.4, target: 101, result: 'win', end: 2 });
    expect(t.rr).toBeCloseTo(1.8 / 0.6);
    // Too close a next node (reward < minRr × risk) is skipped.
    expect(breakTrades(d, [{ type: 'BREAK_GET_OUT', at: 0, side: 'long', band: [103, 103.4], next: 102.6 }], [1, 1, 1], 0, 50, 1)).toHaveLength(0);
  });
  it('verdict: proven needs ≥ 30 trades and t ≥ 2; few or negative trades are not proven', () => {
    const mkT = (w: number, l: number, rr = 1.5): PPTrade[] => [
      ...Array.from({ length: w }, (_, i) => ({ side: 'long' as const, at: i, entry: 1, stop: 0, target: 2, end: i, result: 'win' as const, kind: 0 as const, rr })),
      ...Array.from({ length: l }, (_, i) => ({ side: 'long' as const, at: i, entry: 1, stop: 0, target: 2, end: i, result: 'loss' as const, kind: 0 as const, rr })),
    ];
    expect(setupVerdict(setupStats(mkT(40, 30), 0))).toBe('proven'); // 57% at 1:1.5, +0.43 R, n 70
    expect(setupVerdict(setupStats(mkT(5, 3), 0))).toBe('positive'); // positive but only 8 trades
    expect(setupVerdict(setupStats(mkT(30, 45), 0))).toBe('losing'); // 40% at 1:1.5 → 0 R
    expect(setupVerdict(setupStats(mkT(10, 10), 1))).toBe('none'); // other kind
  });
});

describe('Positions Profile one trade at a time', () => {
  it('drops trades that start before the previous one ended', () => {
    const t = (at: number, end: number): PPTrade => ({ side: 'long', at, entry: 1, stop: 0, target: 2, end, result: 'win', kind: 1, rr: 1.5 });
    expect(oneAtATime([t(0, 5), t(3, 8), t(5, 9), t(6, 7), t(10, 12)]).map((x) => x.at)).toEqual([0, 6, 10]);
  });
});

describe('Positions Profile opposite side + performance', () => {
  // o/h/l/c rows: entry bar 0 at 100, then price falls to 98 (a long with stop 99 loses; the flip wins).
  const d: Ohlcv = { time: [0, 1, 2, 3], open: [100, 100, 99.5, 98.6], high: [100.1, 100.2, 99.6, 98.7], low: [99.9, 99.4, 98.5, 98], close: [100, 99.5, 98.6, 98.1], volume: [1, 1, 1, 1], delta: [0, 0, 0, 0] };
  const long: PPTrade = { side: 'long', at: 0, entry: 100, stop: 99, target: 101.5, end: 2, result: 'loss', kind: 0, rr: 1.5 };
  it('opposite, same R:R: short with stop 101 and target 98.5, walked on the bars', () => {
    const [t] = flipTrades(d, [long], 50, false);
    expect([t.side, t.stop, t.target, t.rr, t.result]).toEqual(['short', 101, 98.5, 1.5, 'win']);
  });
  it('mirror: stop at the old target, target at the old stop, R:R inverted', () => {
    const [t] = flipTrades(d, [long], 50, true);
    expect([t.side, t.stop, t.target, t.result]).toEqual(['short', 101.5, 99, 'win']);
    expect(t.rr).toBeCloseTo(1 / 1.5);
  });
  it('perfOf: net R after cost, profit factor parts, drawdown, long/short split', () => {
    const w: PPTrade = { ...long, result: 'win' };
    const p = perfOf([long, long, w, { ...long, result: 'open' }], 0.1);
    expect(p.n).toBe(3);
    expect(p.wins).toBe(1);
    expect(p.sumR).toBeCloseTo(-1.1 - 1.1 + 1.4);
    expect(p.maxDD).toBeCloseTo(2.2);
    expect(p.equity.length).toBe(3);
    expect([p.longN, p.longW, p.shortN]).toEqual([3, 1, 0]);
    expect(tradeR(w, 0)).toBe(1.5);
  });
});
