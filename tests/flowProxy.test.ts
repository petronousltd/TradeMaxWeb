import { describe, expect, it } from 'vitest';
import type { Bar } from '../src/indicators/barTools';
import { checkCount, FLOW_PROXY_DEFAULTS, type FlowProxyParams, runFlowProxy } from '../src/indicators/flowProxy';
import { planFromText, strategyOfText } from '../src/notify/rules';
import { loadTool } from '../src/ui/chartTool';
import { FLOW_PROXY_GROUPS, FLOW_PROXY_UI, flowAbsorbText, flowProxyText } from '../src/ui/flowProxyMount';

const M = 60_000, M5 = 5 * M, T0 = Date.UTC(2026, 11, 7);
/** 1m candles of a seeded walk and the 5m bars made of them. */
function walk(n: number, seed = 7) {
  let s = seed, p = 1000;
  const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const sub = Array.from({ length: n * 5 }, (_, i): Bar => {
    const o = p, c = o + (rnd() - 0.5) * 2 + Math.sin(i / 160) * 0.12;
    p = c;
    return { t: T0 + i * M, o, h: Math.max(o, c) + rnd() * 0.6, l: Math.min(o, c) - rnd() * 0.6, c, v: 10 + rnd() * 20 * (rnd() > 0.95 ? 6 : 1) };
  });
  return { sub, bars: Array.from({ length: n }, (_, k) => join(sub.slice(k * 5, k * 5 + 5))) };
}
const join = (q: Bar[]): Bar => ({ t: q[0].t, o: q[0].o, h: Math.max(...q.map((x) => x.h)), l: Math.min(...q.map((x) => x.l)), c: q[q.length - 1].c, v: q.reduce((a, x) => a + x.v, 0) });
const run = (b: Bar[], sub: Bar[], p: Partial<FlowProxyParams> = {}, align = false) => runFlowProxy(b, sub, { ...FLOW_PROXY_DEFAULTS, regular: false, ...p }, M5, 'utc', align);

describe('Flow Proxy Map: estimate', () => {
  it('small candles that close up are buying, down selling, flat ones half each', () => {
    const q = [[10, 12, 5], [12, 11, 3], [11, 11, 4]].map(([o, c, v], k): Bar => ({ t: T0 + k * M, o, h: 13, l: 9, c, v }));
    const r = run([join(q)], q);
    expect([r.buy, r.sell]).toEqual([[7], [5]]);
  });
  it('without smaller candles the close position splits the bar', () => {
    const x: Bar = { t: T0, o: 10, h: 14, l: 10, c: 13, v: 8 };
    expect(run([x], [x])).toMatchObject({ buy: [6], sell: [2] });
  });
  it('bars before the small candles are left out; none at all gives nothing', () => {
    const { bars, sub } = walk(300);
    const r = run(bars, sub.slice(500));
    expect(r.start).toBe(100);
    expect(r.buy.slice(0, 100).every((v) => v === 0)).toBe(true);
    expect(r.trades.every((t) => t.i >= 100)).toBe(true);
    expect(run(bars, [])).toMatchObject({ trades: [], heat: [], shelves: [] });
  });
  it('another market\'s prices move to the chart\'s', () => {
    const { bars, sub } = walk(400);
    const a = run(bars, sub), z = run(bars, sub.map((x) => ({ ...x, o: x.o + 50, h: x.h + 50, l: x.l + 50, c: x.c + 50 })), {}, true);
    expect(z.trades.map((t) => [t.i, t.dir])).toEqual(a.trades.map((t) => [t.i, t.dir]));
    a.profile!.buy.forEach((v, k) => expect(z.profile!.buy[k]).toBeCloseTo(v, 6));
  });
});

describe('Flow Proxy Map: map', () => {
  const { bars, sub } = walk(1500), r = run(bars, sub);
  it('the day profile holds the day\'s volume', () => {
    const d = r.profile!, sum = (v: number[]) => v.reduce((a, x) => a + x, 0);
    expect(new Date(bars[d.from].t).getUTCHours()).toBe(0);
    expect(sum(d.buy)).toBeCloseTo(sum(r.buy.slice(d.from)), 4);
    expect(sum(d.sell)).toBeCloseTo(sum(r.sell.slice(d.from)), 4);
  });
  it('heat rows never overlap in time and price; every day has a busiest row', () => {
    const seen = new Set<string>();
    for (const q of r.heat) {
      expect(q.to).toBeGreaterThanOrEqual(q.from);
      for (let i = q.from; i <= q.to; i++) {
        const key = `${i}|${q.lo.toFixed(6)}`;
        expect(seen.has(key)).toBe(false);
        seen.add(key);
      }
    }
    expect(new Set(r.heat.map((q) => q.level))).toEqual(new Set([1, 2, 3, 4, 5]));
    expect(r.shelves.length).toBeGreaterThan(0);
    expect(r.shelves[0].share).toBeCloseTo(1, 9);
  });
  it('absorption: heavy volume without progress, against the estimated flow', () => {
    expect(r.absorption.length).toBeGreaterThan(5);
    for (const q of r.absorption) {
      const x = bars[q.i];
      expect(q.rel).toBeGreaterThanOrEqual(1.5);
      expect(Math.abs(x.c - x.o) <= 0.35 * (x.h - x.l) || (r.buy[q.i] - r.sell[q.i]) * (x.c - x.o) < 0).toBe(true);
    }
  });
});

describe('Flow Proxy Map: trades', () => {
  const { bars, sub } = walk(3000), r = run(bars, sub, { need: 3 });
  it('enough checks, a place to trade from, one at a time, target within the limits', () => {
    expect(r.trades.length).toBeGreaterThan(5);
    r.trades.forEach((t, k) => {
      expect(checkCount(t.checks)).toBeGreaterThanOrEqual(3);
      expect(t.checks[0] || t.checks[1]).toBe(true);
      const rr = Math.abs(t.target - t.entry) / Math.abs(t.entry - t.stop);
      expect(rr).toBeGreaterThanOrEqual(1.5 - 1e-9);
      expect(rr).toBeLessThanOrEqual(4 + 1e-9);
      expect((t.entry - t.stop) * t.dir).toBeGreaterThan(0);
      if (k) expect(t.i).toBeGreaterThan(r.trades[k - 1].exitI!);
    });
    expect(run(bars, sub, { need: 4 }).trades.length).toBeLessThan(r.trades.length);
  });
  it('regular hours: weekdays 09:30 to 16:00 New York', () => {
    const day = run(bars, sub, { regular: true, need: 3 }).trades;
    expect(day.length).toBeGreaterThan(0);
    for (const t of day) {
      const at = new Date(bars[t.i].t + M5 - 5 * 3_600_000), m = at.getUTCHours() * 60 + at.getUTCMinutes();
      expect(m >= 570 && m < 960 && at.getUTCDay() % 6 !== 0).toBe(true);
    }
  });
  it('never repaints', () => {
    for (const n of [900, 1777, 2600]) {
      const q = run(bars.slice(0, n), sub.slice(0, n * 5), { need: 3 });
      expect(q.trades.map((t) => [t.i, t.dir, t.stop, t.target])).toEqual(r.trades.filter((t) => t.i < n).map((t) => [t.i, t.dir, t.stop, t.target]));
      expect(q.absorption).toEqual(r.absorption.filter((x) => x.i < n));
    }
  });
});

it('Flow Proxy Map: settings and alerts', () => {
  expect(FLOW_PROXY_GROUPS.flatMap((g) => g[1].map((f) => f.k as string)).sort()).toEqual(Object.keys(FLOW_PROXY_UI).filter((k) => k !== 'enabled').sort());
  expect(loadTool(JSON.stringify(FLOW_PROXY_UI), FLOW_PROXY_UI, FLOW_PROXY_GROUPS)).toEqual(FLOW_PROXY_UI);
  const text = flowProxyText({ i: 1, dir: 1, entry: 100, stop: 99, target: 102, checks: [true, true, true, false, true] }, 'BTC', String);
  expect(strategyOfText(text)).toBe('Flow Proxy Map');
  expect(planFromText(text)).toMatchObject({ entry: 100, stop: 99, target: 102 });
  expect(strategyOfText(flowAbsorbText(1, 2, 'BTC', '100'))).toBe('Flow Proxy Map');
});
