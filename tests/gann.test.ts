import { describe, expect, it } from 'vitest';
import {
  atr,
  DAY_MS,
  gannBox,
  gannCycles,
  gannFan,
  gannKey,
  gannLinePriceAt,
  GannItem,
  hitTestGann,
  loadGannItems,
  saveGannItems,
  scaleFromAtr,
  scaleFromPivots,
  squareOf9,
  validateGannItem,
} from '../src/analysis/gann';

const MIN = 60_000;

describe('gann fan', () => {
  const pivot = { t: 0, p: 100 };
  it('up fan: 1x1 rises scale per bar; 2x1 twice; 1x2 half', () => {
    const lines = gannFan({ pivot, scale: 2, barMs: MIN, dir: 'up', horizonBars: 10 });
    expect(lines.map((l) => l.label)).toEqual(['1x8', '1x4', '1x3', '1x2', '1x1', '2x1', '3x1', '4x1', '8x1']);
    const by = Object.fromEntries(lines.map((l) => [l.label, l]));
    // after 10 bars: 1x1 → 100 + 10·2 = 120; 2x1 → 140; 1x2 → 110; 1x8 → 102.5; 8x1 → 260
    expect(gannLinePriceAt(by['1x1'], 10 * MIN)).toBeCloseTo(120);
    expect(gannLinePriceAt(by['2x1'], 10 * MIN)).toBeCloseTo(140);
    expect(gannLinePriceAt(by['1x2'], 10 * MIN)).toBeCloseTo(110);
    expect(gannLinePriceAt(by['1x8'], 10 * MIN)).toBeCloseTo(102.5);
    expect(gannLinePriceAt(by['8x1'], 10 * MIN)).toBeCloseTo(260);
    expect(gannLinePriceAt(by['1x3'], 3 * MIN)).toBeCloseTo(102);
    expect(by['1x1'].b).toEqual({ t: 10 * MIN, p: 120 });
  });
  it('down fan mirrors', () => {
    const l = gannFan({ pivot, scale: 2, barMs: MIN, dir: 'down', horizonBars: 10 }).find((x) => x.label === '1x1')!;
    expect(gannLinePriceAt(l, 5 * MIN)).toBeCloseTo(90);
  });
  it('invalid scale → no lines', () => {
    expect(gannFan({ pivot, scale: 0, barMs: MIN, dir: 'up' })).toEqual([]);
  });
});

describe('auto scale', () => {
  it('ATR = mean true range of last n bars', () => {
    // TRs from bar1: max(12-9, |12-10|, |9-10|)=3; bar2: max(11-8, |11-11|, |8-11|)=3; bar3: max(15-12,|15-9|,|12-9|)=6
    const H = [11, 12, 11, 15];
    const L = [9, 9, 8, 12];
    const C = [10, 11, 9, 14];
    expect(atr(H, L, C, 3)).toBeCloseTo(4);
    expect(atr(H, L, C, 2)).toBeCloseTo(4.5);
    expect(scaleFromAtr(H, L, C, 3)).toBeCloseTo(4);
    expect(atr([1], [1], [1])).toBeUndefined();
  });
  it('pivot-to-pivot: |Δp| / bars', () => {
    expect(scaleFromPivots({ t: 0, p: 100 }, { t: 20 * MIN, p: 150 }, MIN)).toBeCloseTo(2.5);
    expect(scaleFromPivots({ t: 0, p: 100 }, { t: 0, p: 150 }, MIN)).toBeUndefined();
  });
});

describe('gann box', () => {
  it('divides price and time', () => {
    const b = gannBox({ t: 0, p: 100 }, { t: 1000, p: 200 });
    expect(b.prices.map((x) => x.p)).toEqual([100, 125, 138.2, 150, 161.8, 175, 200].map((v) => expect.closeTo(v, 9)));
    expect(b.times.map((x) => x.t)).toEqual([0, 250, 382, 500, 618, 750, 1000].map((v) => expect.closeTo(v, 9)));
    expect(b.diagonals[1]).toEqual({ a: { t: 0, p: 200 }, b: { t: 1000, p: 100 } });
  });
});

describe('square of 9', () => {
  it('(√p ± deg/180)² around 100', () => {
    const lv = squareOf9(100);
    const m = Object.fromEntries(lv.map((l) => [l.deg, l.p]));
    expect(m[45]).toBeCloseTo(105.0625);
    expect(m[90]).toBeCloseTo(110.25);
    expect(m[180]).toBeCloseTo(121);
    expect(m[360]).toBeCloseTo(144);
    expect(m[-45]).toBeCloseTo(95.0625);
    expect(m[-90]).toBeCloseTo(90.25);
    expect(m[-180]).toBeCloseTo(81);
    expect(m[-360]).toBeCloseTo(64);
    expect(lv.map((l) => l.p)).toEqual([...lv.map((l) => l.p)].sort((a, b) => a - b));
  });
  it('drops negative roots for small prices', () => {
    // √1 = 1: −180° → 0 (dropped, root not > 0), −360° → root −1 (dropped)
    expect(squareOf9(1).some((l) => l.deg === -360 || l.deg === -180)).toBe(false);
    expect(squareOf9(0)).toEqual([]);
  });
});

describe('time cycles', () => {
  it('bars and calendar days', () => {
    const c = gannCycles(1000, 'bars', 5 * MIN, [30, 90]);
    expect(c).toEqual([
      { count: 30, unit: 'bars', t: 1000 + 150 * MIN, label: '30b' },
      { count: 90, unit: 'bars', t: 1000 + 450 * MIN, label: '90b' },
    ]);
    expect(gannCycles(0, 'days', 5 * MIN).map((x) => x.t / DAY_MS)).toEqual([30, 45, 60, 90, 120, 144, 180, 360]);
  });
});

describe('items model', () => {
  const items: GannItem[] = [
    { id: 'a', kind: 'fan', anchor: { t: 0, p: 100 }, scale: 2, barMs: MIN, dir: 'up' },
    { id: 'b', kind: 'box', anchor: { t: 0, p: 100 }, second: { t: 10 * MIN, p: 120 } },
    { id: 'c', kind: 'sq9', anchor: { t: 0, p: 100 } },
    { id: 'd', kind: 'cycles', anchor: { t: 0, p: 100 }, barMs: MIN, mode: 'bars' },
  ];
  it('save/load round trip per symbol, drops invalid', () => {
    const m = new Map<string, string>();
    const store = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
    saveGannItems(store, 'btcusdt', items);
    expect(gannKey('btcusdt')).toBe('trademax.gann.BTCUSDT');
    expect(loadGannItems(store, 'BTCUSDT')).toEqual(items);
    m.set(gannKey('x'), JSON.stringify({ items: [{ id: 'z', kind: 'fan', anchor: { t: 0, p: 1 }, scale: -1, barMs: 1, dir: 'up' }, items[2]] }));
    expect(loadGannItems(store, 'x')).toEqual([items[2]]);
    m.set(gannKey('y'), '{bad');
    expect(loadGannItems(store, 'y')).toEqual([]);
    saveGannItems(store, 'btcusdt', []);
    expect(m.has(gannKey('btcusdt'))).toBe(false);
    expect(validateGannItem({ id: 'q', kind: 'nope', anchor: { t: 0, p: 0 } })).toBeUndefined();
  });
  it('hit-testing', () => {
    const tol = { t: MIN / 2, p: 0.5 };
    expect(hitTestGann(items[0], { t: 5 * MIN, p: 110 }, tol)).toBe(true); // on 1x1
    expect(hitTestGann(items[0], { t: 5 * MIN, p: 99 }, tol)).toBe(false); // below every up-line
    expect(hitTestGann(items[1], { t: 5 * MIN, p: 120 }, tol)).toBe(true); // top edge
    expect(hitTestGann(items[1], { t: 5 * MIN, p: 110 }, tol)).toBe(false); // interior
    expect(hitTestGann(items[2], { t: 5 * MIN, p: 121.2 }, tol)).toBe(true); // +180°
    expect(hitTestGann(items[3], { t: 45 * MIN, p: 50 }, tol)).toBe(true);
    expect(hitTestGann(items[3], { t: 40 * MIN, p: 50 }, tol)).toBe(false);
  });
});
