import { describe, expect, it } from 'vitest';
import { runStopPro, type SpBar } from '../src/indicators/stopTrackerPro';

const M = 15 * 60_000;
const T0 = Date.UTC(2026, 10, 2);
/** Two equal highs near 110, then a wick through them that closes back below (a stop hunt), then a run below 100. */
function series(): { bars: SpBar[]; huntAt: number } {
  const out: SpBar[] = [];
  const bar = (o: number, h: number, l: number, c: number, v = 100) => out.push({ t: T0 + out.length * M, o, h, l, c, v });
  for (let k = 0; k < 40; k++) bar(105, 105.6, 104.4, 105 + ((k % 2) - 0.5) * 0.4);
  // Swing high #1 at 110
  [106, 108, 110, 108, 106, 105, 104].forEach((c, k) => bar(c - 0.5, k === 2 ? 110 : c + 0.4, c - 0.9, c));
  for (let k = 0; k < 10; k++) bar(104.5, 105.2, 103.8, 104.5);
  // Swing high #2 at 110.05 (equal high)
  [106, 108, 110, 108, 106, 104].forEach((c, k) => bar(c - 0.5, k === 2 ? 110.05 : c + 0.4, c - 0.9, c));
  for (let k = 0; k < 10; k++) bar(104.5, 105.2, 103.8, 104.5);
  const huntAt = out.length;
  bar(105, 111.5, 104.8, 106, 400); // wick through both highs, close back inside, heavy volume
  for (let k = 0; k < 6; k++) bar(105, 105.5, 103.5, 104);
  bar(103.5, 103.6, 98, 98.5, 500); // runs the sell stops below the lows
  for (let k = 0; k < 4; k++) bar(98.5, 99, 97.5, 98);
  return { bars: out, huntAt };
}

describe('Stop Tracker Pro', () => {
  it('merges equal highs into one stronger buy-stop pool above them', () => {
    const { bars, huntAt } = series();
    const r = runStopPro(bars.slice(0, huntAt));
    const top = r.pools.find((p) => p.side === 'buy' && Math.abs(p.level - 110.05) < 0.2)!;
    expect(top).toBeDefined();
    expect(top.tags).toContain('Equal highs');
    expect(top.touches).toBeGreaterThanOrEqual(2);
    expect(top.price).toBeGreaterThan(top.level);
    expect(r.magnet.above?.pool).toBe(top);
  });

  it('grades the wick through the equal highs as a stop hunt, then a sell-stop run', () => {
    const { bars, huntAt } = series();
    const r = runStopPro(bars, [{ ts: bars[huntAt].t + 1000, kind: 'stop', v: 25, price: 110.5 }], {}, M);
    const hunt = r.events.find((e) => e.i === huntAt && e.side === 'buy')!;
    expect(hunt).toBeDefined();
    expect(hunt.kind).toBe('hunt');
    expect(hunt.flow).toBe(1);
    expect(hunt.rvol).toBeGreaterThan(2);
    expect(hunt.grade).toBeGreaterThan(50);
    const run = r.events.find((e) => e.side === 'sell' && e.kind === 'run');
    expect(run).toBeDefined();
    expect(run!.i).toBeGreaterThan(huntAt);
  });

  it('is causal: a pool is never hit on the bar that confirms it', () => {
    const { bars } = series();
    const r = runStopPro(bars);
    for (const p of r.pools) if (p.hitI !== undefined) expect(p.hitI).toBeGreaterThan(p.fromI);
  });

  it('gives Chandelier trailing stops on the right side of price for the trend', () => {
    const { bars } = series();
    const r = runStopPro(bars);
    let checked = 0;
    for (let i = 30; i < bars.length; i++) {
      if (r.trendDir[i] === 1) {
        expect(r.longStops[i]).toBeLessThan(bars[i].c);
        checked++;
      } else if (r.trendDir[i] === -1) {
        expect(r.shortStops[i]).toBeGreaterThan(bars[i].c);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(20);
  });
});
