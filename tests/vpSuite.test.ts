import { describe, expect, it } from 'vitest';
import type { FootprintBar } from '../src/core/types';
import { bubbleRadius, deltaBucket, DevPoc, fmtK, OrderAggregator, OrderSizes, profileOf, sessionKey, sessionVps, sizesInformative, TICKS_ONLY_FEEDS, valueArea } from '../src/indicators/vpSuite';
import { CBar, CBubble, CLevels, computeLevels, DEFAULT_CALLOUTS, detectCallouts, simulateEntry } from '../src/indicators/vpCallouts';

const fp = (start: number, rows: Array<[number, number, number]>, o = 100, c = 100): FootprintBar => {
  const levels = new Map(rows.map(([r, bid, ask]) => [r, { bid, ask }]));
  const vol = rows.reduce((s, [, b, a]) => s + a + b, 0);
  const delta = rows.reduce((s, [, b, a]) => s + a - b, 0);
  const ps = rows.map(([r]) => r);
  return { start, open: o, close: c, high: Math.max(...ps), low: Math.min(...ps), volume: vol, delta, maxDelta: 0, minDelta: 0, trades: 1, levels };
};

describe('Orderflow VP Suite — data', () => {
  it('merges same-side prints within the window into one order with size, prints, range and VWAP', () => {
    const a = new OrderAggregator(50);
    expect(a.add({ ts: 0, price: 100, size: 2, side: 'sell' }, 0)).toBeUndefined();
    expect(a.add({ ts: 30, price: 99.5, size: 1, side: 'sell' }, 0)).toBeUndefined();
    expect(a.add({ ts: 75, price: 99, size: 1, side: 'sell' }, 0)).toBeUndefined(); // 45 ms after the last print
    const o = a.add({ ts: 200, price: 99, size: 5, side: 'sell' }, 0)!; // 125 ms gap: new order
    expect(o).toMatchObject({ side: 'sell', size: 4, prints: 3, avg: 4 / 3, high: 100, low: 99 });
    expect(o.vwap).toBeCloseTo((200 + 99.5 + 99) / 4);
    const o2 = a.add({ ts: 210, price: 99, size: 1, side: 'buy' }, 0)!; // side change closes it
    expect(o2).toMatchObject({ side: 'sell', size: 5, prints: 1 });
    expect(a.flush()).toMatchObject({ side: 'buy', size: 1 });
    expect(a.flush()).toBeUndefined();
  });

  it('bubble threshold is a percentile of recent orders; radius ∝ √size clamped 4–34 px', () => {
    const s = new OrderSizes(100);
    for (let i = 1; i <= 100; i++) s.push(i);
    expect(s.threshold(0.95)).toBe(95);
    s.push(1000); // oldest drops out
    expect(s.threshold(1)).toBe(1000);
    expect(bubbleRadius(100, 100)).toBe(34);
    expect(bubbleRadius(25, 100)).toBe(19);
    expect(bubbleRadius(0, 100)).toBe(4);
    expect(bubbleRadius(1e9, 100)).toBe(34);
  });

  it('tick-volume data (every order size 1) has no big orders', () => {
    const ticks = new OrderSizes();
    for (let i = 0; i < 1000; i++) ticks.push(1);
    expect(sizesInformative(ticks)).toBe(false);
    const real = new OrderSizes();
    for (let i = 0; i < 1000; i++) real.push(i % 50 === 0 ? 40 : 0.01 * (1 + (i % 7)));
    expect(sizesInformative(real)).toBe(true);
    const few = new OrderSizes();
    few.push(1);
    expect(sizesInformative(few)).toBe(true); // undecided before 500 orders
    expect(TICKS_ONLY_FEEDS.has('deriv')).toBe(true);
  });

  it('delta / volume colour buckets', () => {
    expect(deltaBucket(30, 100)).toBe('strongBuy');
    expect(deltaBucket(10, 100)).toBe('buy');
    expect(deltaBucket(2, 100)).toBe('balanced');
    expect(deltaBucket(-10, 100)).toBe('sell');
    expect(deltaBucket(-40, 100)).toBe('strongSell');
    expect(deltaBucket(5, 0)).toBe('balanced');
    expect([fmtK(23_000), fmtK(-1500), fmtK(753), fmtK(1.25e6)]).toEqual(['23K', '-1.5K', '753', '1.3M']);
  });

  it('value area by the two-row method encloses ≥ 70 % around the POC', () => {
    // rows 0..9 with volume peaked at row 6.
    const vols = [1, 2, 3, 5, 8, 12, 20, 9, 4, 1];
    const p = profileOf([fp(0, vols.map((v, r) => [r, v / 2, v / 2] as [number, number, number]))], 0, 0, 1)!;
    const va = valueArea(p)!;
    expect(va.poc).toBe(6);
    const inside = vols.slice(va.valIdx, va.vahIdx + 1).reduce((s, x) => s + x, 0);
    expect(inside / vols.reduce((s, x) => s + x, 0)).toBeGreaterThanOrEqual(0.7);
    // Two-row step: from 6, above pair 9+4 = 13 < below pair 12+8 = 20 → rows 5, 4 join first.
    expect(va.valIdx).toBeLessThanOrEqual(4);
    expect(va.vahIdx).toBe(8); // then the pair above (9 + 4) beats the pair below (5 + 3): rows 7 and 8 join together
  });

  it('groups rows to at most maxRows and splits UTC days / Monday weeks', () => {
    const p = profileOf([fp(0, [[0, 1, 1], [999, 1, 1]])], 0, 0, 1, 100)!;
    expect(p.vol.length).toBeLessThanOrEqual(100);
    expect(p.total).toBe(4);
    const mon = Date.UTC(2026, 10, 2); // a Monday
    expect(sessionKey(mon - 1, 'weekly')).not.toBe(sessionKey(mon, 'weekly'));
    expect(sessionKey(mon + 6 * 86_400_000, 'weekly')).toBe(sessionKey(mon, 'weekly'));
    const s = sessionVps([fp(mon, [[5, 1, 1]]), fp(mon + 3600e3, [[6, 2, 2]]), fp(mon + 86_400_000, [[9, 1, 1]])], 1, 'daily');
    expect(s.map((x) => [x.firstIdx, x.lastIdx, x.closed])).toEqual([
      [0, 1, true],
      [2, 2, false],
    ]);
    expect(s[0].va!.poc).toBe(6);
    const d = new DevPoc(1);
    d.add(fp(0, [[5, 3, 0]]));
    d.add(fp(1, [[7, 1, 1]]));
    expect(d.poc).toBe(5);
  });
});

// ── Pattern callouts on synthetic bars ──────────────────────────────────────

const bar = (i: number, o: number, h: number, l: number, c: number, delta = 0, v = 100): CBar => ({ t: i * 300_000, o, h, l, c, v, delta });
/** 40 quiet bars around 100 (ATR ≈ 1) so ATR and the delta percentile warm up. */
const warm = (): CBar[] => Array.from({ length: 40 }, (_, i) => bar(i, 100, 100.5, 99.5, 100 + (i % 2 ? 0.1 : -0.1), i % 2 ? 5 : -5));
const lv = (n: number, l: Partial<CLevels>): CLevels[] => Array.from({ length: n }, () => ({ pvah: 105, pval: 95, ppoc: 100, poc: 100, ...l }));
const P = { ...DEFAULT_CALLOUTS, tick: 0.01 };
const bub = (bar: number, side: 'buy' | 'sell', vwap: number, size = 50, id = bar * 10): CBubble => ({ id, bar, side, size, vwap, high: vwap + 0.05, low: vwap - 0.05 });
const bubblesFor = (n: number, list: CBubble[]) => {
  const out: CBubble[][] = Array.from({ length: n }, () => []);
  for (const b of list) out[b.bar].push(b);
  return out;
};

/** Run-up into the VAH (105) with fading delta, big buys absorbed there, then a big sell breaks the bar's low. */
function shortScenario(): { bars: CBar[]; bubbles: CBubble[][] } {
  const bars = warm();
  const rise = [101, 102, 103, 104];
  rise.forEach((c, k) => bars.push(bar(40 + k, c - 1, c + 0.3, c - 1.1, c, 40)));
  bars.push(bar(44, 104, 105.2, 103.9, 104.8, 1200)); // into the VAH, big + delta, closes under it (absorption)
  bars.push(bar(45, 104.8, 105.1, 104.3, 104.6, -500)); // fading deltas at the high
  bars.push(bar(46, 104.6, 104.9, 104.2, 104.4, -92)); // pivot 44 confirmed (R = 2)
  bars.push(bar(47, 104.4, 104.7, 103.95, 104.1, -30));
  bars.push(bar(48, 104.1, 104.2, 102.8, 103.0, -75)); // big sell, close below 44's low → control + entry
  for (let k = 49; k < 80; k++) bars.push(bar(k, 103 - (k - 49) * 0.2, 103.2 - (k - 49) * 0.2, 102.4 - (k - 49) * 0.2, 102.6 - (k - 49) * 0.2, -20));
  const bubbles = bubblesFor(bars.length, [bub(44, 'buy', 105.0, 80, 1), bub(48, 'sell', 103.4, 90, 2)]);
  return { bars, bubbles };
}

describe('Pattern callouts', () => {
  it('finds absorption at the VAH, exhaustion at the high, sellers taking control and a short entry', () => {
    const { bars, bubbles } = shortScenario();
    const c = detectCallouts(bars, bubbles, lv(bars.length, {}), P);
    const abs = c.find((x) => x.kind === 'absorption' && x.dir < 0)!;
    expect(abs).toMatchObject({ bar: 44, at: 47, level: { name: 'VAH', price: 105 } });
    expect(abs.evidence.bubbles![0].id).toBe(1);
    const ex = c.find((x) => x.kind === 'exhaustion' && x.dir < 0)!;
    expect(ex.bar).toBe(44);
    expect(ex).toMatchObject({ at: 46, price: 105.2 });
    expect(ex.evidence.deltas!.map((d) => d.delta)).toEqual([1200, -500, -92]);
    expect(ex.body).toMatch(/Delta fades at the high: .*\+1.2K, -500, -92/);
    const ctl = c.find((x) => x.kind === 'control')!;
    expect(ctl).toMatchObject({ dir: -1, at: 48, title: 'SELLERS TAKE CONTROL' });
    expect(ctl.evidence.bubbles![0].id).toBe(2);
    expect(c.filter((x) => x.kind === 'control')).toHaveLength(1);
    // Both the absorption and the trapped buyers at the VAH led to it.
    expect(ctl.evidence.refs!.map((r) => r.kind).sort()).toEqual(['absorption', 'trapped']);
    const e = c.find((x) => x.kind === 'entry')!;
    expect(e).toMatchObject({ dir: -1, at: 48, title: 'ENTRY — SHORT' });
    expect(e.entry!.price).toBe(103.0);
    expect(e.entry!.stop).toBeGreaterThan(105.2);
    expect(e.entry!.target).toBe(100); // POC, ≥ 1 R below
    expect(e.entry!.rr).toBeGreaterThanOrEqual(1);
    const t = simulateEntry(bars, e, 48, 0)!;
    expect(t.exit).toBe('target');
    expect(t.r).toBeCloseTo(e.entry!.rr);
  });

  it('does not repaint: detections up to a bar are identical whatever comes after it', () => {
    const { bars, bubbles } = shortScenario();
    const levels = lv(bars.length, {});
    const all = detectCallouts(bars, bubbles, levels, P);
    const strip = (x: typeof all) => x.map((y) => `${y.kind}${y.dir}@${y.at}/${y.bar}`);
    for (const cut of [44, 46, 47, 48, 60]) {
      const part = detectCallouts(bars.slice(0, cut + 1), bubbles.slice(0, cut + 1), levels.slice(0, cut + 1), P);
      expect(strip(part)).toEqual(strip(all.filter((y) => y.at <= cut)));
    }
  });

  it('no absorption when price closes above the level after it; no entry without exhaustion', () => {
    const { bars, bubbles } = shortScenario();
    const broken = bars.map((b, i) => (i === 45 ? { ...b, h: 106, c: 105.8 } : b));
    expect(detectCallouts(broken, bubbles, lv(bars.length, {}), P).some((x) => x.kind === 'absorption' && x.dir < 0)).toBe(false);
    // Rising deltas at the high: no exhaustion, so the full-confluence entry is withheld…
    const strong = bars.map((b, i) => (i >= 45 && i <= 47 ? { ...b, delta: 1300 + i } : b));
    const c2 = detectCallouts(strong, bubbles, lv(bars.length, {}), P);
    expect(c2.some((x) => x.kind === 'exhaustion' && x.dir < 0)).toBe(false);
    expect(c2.some((x) => x.kind === 'entry')).toBe(false);
    // …unless the confluence is relaxed.
    expect(detectCallouts(strong, bubbles, lv(bars.length, {}), { ...P, requireExhaustion: false }).some((x) => x.kind === 'entry')).toBe(true);
  });

  it('trapped sellers below the POC: big sell, then a close back above its VWAP', () => {
    const bars = warm();
    bars.push(bar(40, 99.6, 99.7, 98.9, 99.0, -300)); // big sell at 99.2, below the POC (100)
    bars.push(bar(41, 99.0, 99.4, 98.9, 99.3, 50));
    bars.push(bar(42, 99.3, 99.9, 99.2, 99.8, 200)); // closes above 99.2 + buffer
    for (let k = 43; k < 50; k++) bars.push(bar(k, 99.8, 100.2, 99.6, 100, 0));
    const c = detectCallouts(bars, bubblesFor(bars.length, [bub(40, 'sell', 99.2, 70, 7)]), lv(bars.length, {}), P);
    const t = c.find((x) => x.kind === 'trapped')!;
    expect(t).toMatchObject({ dir: 1, bar: 40, at: 41, title: 'TRAPPED SELLERS' }); // 99.3 > 99.2 + buffer
    expect(t.evidence.bubbles![0].id).toBe(7);
    // Price keeps falling: not trapped.
    const down = bars.map((b, i) => (i > 40 ? { ...b, h: 99, l: 98, c: 98.2 } : b));
    expect(detectCallouts(down, bubblesFor(bars.length, [bub(40, 'sell', 99.2, 70, 7)]), lv(bars.length, {}), P).some((x) => x.kind === 'trapped' && x.dir > 0)).toBe(false);
  });

  it('trapped buyers at the VAH: no new high above the bubble within the confirm bars', () => {
    const bars = warm();
    bars.push(bar(40, 104.5, 105.1, 104.4, 104.9, 300));
    for (let k = 41; k < 50; k++) bars.push(bar(k, 104.8, 104.95, 104.3, 104.5, -10));
    const c = detectCallouts(bars, bubblesFor(bars.length, [bub(40, 'buy', 105, 70, 9)]), lv(bars.length, {}), P);
    const t = c.find((x) => x.kind === 'trapped' && x.dir < 0)!;
    expect(t).toMatchObject({ title: 'TRAPPED BUYERS', at: 43, level: { name: 'VAH', price: 105 } });
    const higher = bars.map((b, i) => (i === 42 ? { ...b, h: 106 } : b));
    expect(detectCallouts(higher, bubblesFor(bars.length, [bub(40, 'buy', 105, 70, 9)]), lv(bars.length, {}), P).some((x) => x.kind === 'trapped' && x.dir < 0)).toBe(false);
  });

  it('levels: prior-day value area / POC from the footprint, developing POC today', () => {
    const d0 = Date.UTC(2026, 9, 1);
    const day1 = [fp(d0, [[100, 5, 5], [101, 1, 1]]), fp(d0 + 300e3, [[100, 5, 5], [99, 1, 1]])];
    const day2 = [fp(d0 + 86_400_000, [[110, 1, 1]]), fp(d0 + 86_400_000 + 300e3, [[111, 4, 4]])];
    const L = computeLevels([...day1, ...day2], 1);
    expect(L[0].ppoc).toBeNaN();
    expect(L[2]).toMatchObject({ ppoc: 100, poc: 110 });
    expect(L[3].poc).toBe(111);
    expect(L[3].pval).toBeLessThanOrEqual(100);
    expect(L[3].pvah).toBeGreaterThanOrEqual(100);
  });
});
