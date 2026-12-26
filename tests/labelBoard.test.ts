import { describe, expect, it } from 'vitest';
import { capAlpha, DENSITY, formatPrice, formatVolume, LabelBoard, LABEL_H, LP, makeDensity, overlaps, spreadVertically, textTick, tickDecimals } from '../src/ui/labelBoard';
import { effectiveBigPrintK } from '../src/indicators/orderflowSuite';

/** 6 px per character, y = 1000 − price (1 px per price unit), plot 0…500 × 0…800. */
const board = (o: Partial<ConstructorParameters<typeof LabelBoard>[0]> = {}) =>
  new LabelBoard({ measure: (s) => s.length * 6, toY: (p) => 1000 - p, top: 0, bottom: 800, right: 500, tick: 0.5, ...o });

describe('price formatting', () => {
  it('rounds to the tick with exactly the tick decimals', () => {
    expect(tickDecimals(0.5)).toBe(1);
    expect(tickDecimals(0.25)).toBe(2);
    expect(tickDecimals(5)).toBe(0);
    expect(tickDecimals(0.00001)).toBe(5);
    expect(tickDecimals(2.5e-7)).toBe(8);
    expect(formatPrice(77514.0000001, 0.5)).toBe('77514.0');
    expect(formatPrice(77514.26, 0.5)).toBe('77514.5');
    expect(formatPrice(1.0849999999, 0.00001)).toBe('1.08500');
    expect(formatPrice(4321.13, 0.25)).toBe('4321.25');
    expect(formatPrice(-0.0000001, 0.01)).toBe('0.00');
    expect(formatPrice(NaN, 0.5)).toBe('—');
    // Rows coarser than the tick: the text follows the prices, not the row.
    expect(formatPrice(3641.9, textTick(0.2, [3641.9, 3654.7999999999997, 3647.4]))).toBe('3641.9');
    expect(formatPrice(1455.67, textTick(0.1, [1455.67, 1455.7]))).toBe('1455.67');
    expect(textTick(0.25, [4321.25, 4320.5])).toBe(0.25);
    expect(textTick(0.00001, [1.08512, 1.0850000000000002])).toBe(0.00001);
    expect(textTick(0.2, [3641.93333333])).toBe(0.1);
    expect(textTick(0.2, [])).toBe(0.2);
    expect(textTick(5, [97512.3])).toBe(1);
  });
  it('formats volumes consistently (k / M / B)', () => {
    expect(formatVolume(845)).toBe('845');
    expect(formatVolume(12_400)).toBe('12.4k');
    expect(formatVolume(125_400)).toBe('125k');
    expect(formatVolume(3_140_000)).toBe('3.1M');
    expect(formatVolume(1.2e9)).toBe('1.20B');
    expect(formatVolume(2.34)).toBe('2.3');
    expect(formatVolume(0.0123)).toBe('0.012');
    expect(formatVolume(-1500)).toBe('−1.5k');
  });
});

describe('LabelBoard — right price column', () => {
  it('merges labels at the same tick into one ("pVAL · Week open")', () => {
    const b = board();
    b.price({ price: 500, text: 'pVAL', color: '#7986cb', priority: LP.key });
    b.price({ price: 500.1, text: 'Week open', color: '#b0bec5', priority: LP.other }); // same 0.5 tick
    b.price({ price: 300, text: 'VWAP', color: '#e040fb', priority: LP.session });
    const col = b.layoutColumn();
    expect(col).toHaveLength(2);
    const merged = col.find((c) => c.text.startsWith('pVAL'))!;
    expect(merged.text).toBe('pVAL · Week open 500.0');
    expect(merged.color).toBe('#7986cb'); // colour of the higher-priority member
    expect(merged.priority).toBe(LP.key);
  });

  it('nudges overlapping labels apart, keeps order and stays inside the pane', () => {
    const b = board();
    for (const [p, t] of [
      [500, 'A'],
      [501, 'B'],
      [502, 'C'],
      [503, 'D'],
    ] as const)
      b.price({ price: p, text: t, color: '#fff', priority: LP.other });
    const col = b.layoutColumn();
    expect(col.map((c) => c.text[0])).toEqual(['D', 'C', 'B', 'A']); // top-down = descending price
    for (let i = 1; i < col.length; i++) expect(col[i].y - col[i - 1].y).toBeGreaterThanOrEqual(LABEL_H - 1e-9);
    // The cluster stays centred on the true prices (mean desired y = 498.5).
    const mean = col.reduce((s, c) => s + c.y, 0) / col.length;
    expect(mean).toBeCloseTo(498.5, 6);
    // Edge: a label at the very top is pushed inside.
    const b2 = board();
    b2.price({ price: 1000, text: 'Top', color: '#fff', priority: LP.other });
    b2.price({ price: 999, text: 'Next', color: '#fff', priority: LP.other });
    const c2 = b2.layoutColumn();
    expect(Math.min(...c2.map((c) => c.y - LABEL_H / 2))).toBeGreaterThanOrEqual(0);
  });

  it('drops the lowest priority first when over the density cap', () => {
    const b = board({ maxPriceLabels: 2 });
    b.price({ price: 100, text: 'other', color: '#fff', priority: LP.other });
    b.price({ price: 200, text: 'VWAP', color: '#fff', priority: LP.session });
    b.price({ price: 300, text: 'STOP', color: '#fff', priority: LP.position });
    b.price({ price: 400, text: 'HVN', color: '#fff', priority: LP.hvn });
    const names = b.layoutColumn().map((c) => c.text.split(' ')[0]);
    expect(names.sort()).toEqual(['STOP', 'VWAP']);
  });

  it('drops by priority when the pane is too short for every label', () => {
    const b = board({ top: 0, bottom: LABEL_H * 2, toY: () => LABEL_H, maxPriceLabels: 40 });
    b.price({ price: 1, text: 'low', color: '#fff', priority: LP.other });
    b.price({ price: 2, text: 'mid', color: '#fff', priority: LP.key });
    b.price({ price: 3, text: 'high', color: '#fff', priority: LP.setup });
    const col = b.layoutColumn();
    expect(col.map((c) => c.text.split(' ')[0]).sort()).toEqual(['high', 'mid']);
  });

  it('the live price is an invisible top-priority slot other labels move around', () => {
    const b = board();
    b.live(500);
    b.price({ price: 500, text: 'VWAP', color: '#fff', priority: LP.session });
    const col = b.layoutColumn();
    const ghost = col.find((c) => c.ghost)!;
    const vwap = col.find((c) => !c.ghost)!;
    expect(Math.abs(vwap.y - ghost.y)).toBeGreaterThanOrEqual(LABEL_H - 1e-9);
    expect(vwap.desiredY).toBe(500); // leader tick points at the true price
  });

  it('skips labels outside the pane and shortens long merged names', () => {
    const b = board({ maxColumnW: 140 });
    b.price({ price: -500, text: 'off-screen', color: '#fff', priority: LP.position });
    b.price({ price: 600, text: 'Monthly open', color: '#fff', priority: LP.key });
    b.price({ price: 600, text: 'Week open', color: '#fff', priority: LP.key });
    const col = b.layoutColumn();
    expect(col).toHaveLength(1);
    expect(col[0].text).toBe('Monthly open +1 600.0');
    expect(col[0].w).toBeLessThanOrEqual(140);
    // Narrower still: the name is cut with an ellipsis, the price always stays.
    const n = board({ maxColumnW: 90 });
    n.price({ price: 600, text: 'Monthly open', color: '#fff', priority: LP.key });
    n.price({ price: 600, text: 'Week open', color: '#fff', priority: LP.key });
    const c2 = n.layoutColumn()[0];
    expect(c2.text).toBe('Monthl… 600.0');
    expect(c2.w).toBeLessThanOrEqual(90);
  });
});

describe('LabelBoard — inline labels', () => {
  it('skips an inline label that collides with a higher-priority one', () => {
    const b = board();
    b.text({ x: 100, y: 100, text: 'marker', color: '#fff', priority: LP.marker });
    b.text({ x: 104, y: 102, text: 'zone tag', color: '#fff', priority: LP.other });
    b.text({ x: 300, y: 100, text: 'far', color: '#fff', priority: LP.marker });
    const out = b.layoutInline();
    expect(out.map((o) => o.text).sort()).toEqual(['far', 'zone tag']);
  });

  it('never covers a column label or a reserved box, and respects the inline cap', () => {
    const b = board({ maxInlineLabels: 1 });
    b.price({ price: 900, text: 'VWAP', color: '#fff', priority: LP.session }); // y = 100, right-aligned at 500
    b.reserve({ x: 0, y: 300, w: 100, h: 20 });
    b.text({ x: 480, y: 104, text: 'under column', color: '#fff', align: 'right' });
    b.text({ x: 10, y: 312, text: 'under reserve', color: '#fff' });
    b.text({ x: 200, y: 500, text: 'ok 1', color: '#fff' });
    b.text({ x: 200, y: 600, text: 'ok 2', color: '#fff' });
    const out = b.layoutInline(b.layoutColumn());
    expect(out.map((o) => o.text)).toEqual(['ok 1']);
  });

  it('place() is a synchronous first-come collision check', () => {
    const b = board();
    expect(b.place({ x: 0, y: 0, w: 50, h: 12 })).toEqual({ x: 0, y: 0 });
    expect(b.place({ x: 20, y: 5, w: 50, h: 12 })).toBeNull();
    expect(b.place({ x: 60, y: 0, w: 50, h: 12 })).not.toBeNull();
    // Queued inline labels also avoid what place() took.
    b.text({ x: 10, y: 10, text: 'clash', color: '#fff' });
    expect(b.layoutInline()).toHaveLength(0);
  });

  it('overlaps / spreadVertically basics', () => {
    expect(overlaps({ x: 0, y: 0, w: 10, h: 10 }, { x: 12, y: 0, w: 10, h: 10 })).toBe(false);
    expect(overlaps({ x: 0, y: 0, w: 10, h: 10 }, { x: 10, y: 0, w: 10, h: 10 })).toBe(true); // 1 px gap kept
    expect(spreadVertically([100, 300], 14, 0, 800)).toEqual([100, 300]);
    expect(spreadVertically([100, 101], 14, 0, 800)).toEqual([93.5, 107.5]);
  });
});

describe('Chart density', () => {
  it('levels scale monotonically (Clean ≤ Normal ≤ Detailed)', () => {
    const [c, n, d] = [DENSITY.clean, DENSITY.normal, DENSITY.detailed];
    for (const k of ['maxPriceLabels', 'maxInlineLabels', 'maxPrints', 'maxZones', 'historySessions', 'fadeBeyond', 'maxDivergences'] as const) {
      expect(c[k]).toBeLessThanOrEqual(n[k]);
      expect(n[k]).toBeLessThanOrEqual(d[k]);
    }
    // Thinning works the other way: Clean removes the most overlapping bubbles.
    expect(c.printThin).toBeGreaterThan(n.printThin);
    expect(n.printThin).toBeGreaterThan(d.printThin);
  });

  it('fades far objects, keeps the nearest N and cuts history by sessions', () => {
    const DAY = 86_400_000;
    const lastTs = Date.UTC(2026, 9, 30, 5, 30);
    const clean = makeDensity(DENSITY.clean, { refPrice: 100, span: 100, lastTs });
    expect(clean.fade(110)).toBe(1);
    expect(clean.fade(200)).toBeLessThan(1);
    expect(clean.fade(10_000)).toBeCloseTo(0.3);
    const items = [10, 95, 300, 101, 99, 250].map((p) => ({ p }));
    expect(clean.nearest(items, (x) => x.p).map((x) => x.p)).toEqual([95, 101, 99]); // 3 nearest, order kept
    expect(clean.cutoffTs).toBe(Date.UTC(2026, 9, 30)); // today's session only
    const normal = makeDensity(DENSITY.normal, { refPrice: 100, span: 100, lastTs });
    expect(normal.cutoffTs).toBe(Date.UTC(2026, 9, 30) - 2 * DAY);
    expect(normal.nearest(items, (x) => x.p)).toHaveLength(6);
    const detailed = makeDensity(DENSITY.detailed, { refPrice: 100, span: 100, lastTs });
    expect(detailed.cutoffTs).toBe(-Infinity);
    expect(detailed.fade(10_000)).toBe(1);
  });

  it('caps combined alpha of stacked fills', () => {
    expect(capAlpha(0.3, 0)).toBe(0.3);
    expect(capAlpha(0.3, 0.3)).toBeCloseTo(0.15);
    expect(capAlpha(0.3, 0.5)).toBe(0);
  });

  it('big prints: auto k is 2 on futures / bridges and 2.5 on crypto; manual k wins when auto is off', () => {
    expect(effectiveBigPrintK({ k: 2, kAuto: true }, false)).toBe(2);
    expect(effectiveBigPrintK({ k: 2, kAuto: true }, true)).toBe(2.5);
    expect(effectiveBigPrintK({ k: 3.2, kAuto: false }, true)).toBe(3.2);
    expect(effectiveBigPrintK({ k: 3.2, kAuto: true }, true)).toBe(3.2); // a typed k overrides auto
    expect(effectiveBigPrintK({ k: 2, kAuto: false }, true)).toBe(2);
  });
});
