import { describe, expect, it } from 'vitest';
import { cleanName, levelsFromCapture, numbersIn, startCapture, weightOf, type Capture } from '../src/ui/chartLevelCapture';
import type { ChartTransform } from '../src/ui/chart';

/** Price 3000 at y = 500, 3100 at y = 0 (5 px per point). */
const M = { pToY: (p: number) => 500 - (p - 3000) * 5, yToP: (y: number) => 3000 + (500 - y) / 5, priceTop: 0, priceBottom: 500, plotRight: 800, pricePerPx: 0.2 };

describe('chart level capture', () => {
  it('reads numbers that are prices, not times, percentages, R multiples or 70K', () => {
    expect(numbersIn('POINT OF CONTROL · 3,135.3').map((n) => n.v)).toEqual([3135.3]);
    expect(numbersIn('12:30 · 2.9% · -1.0R · ΣV 70K · +1σ').map((n) => n.v)).toEqual([]);
    expect(cleanName('  VALUE AREA HIGH · ')).toBe('VALUE AREA HIGH');
    expect(weightOf('pVAH')).toBe(2);
    expect(weightOf('Bullish OB')).toBe(1.5);
    expect(weightOf('Something')).toBe(1);
  });

  it('turns labels, texts at their own height and named lines into levels; the rest are markers', () => {
    const cap: Capture = {
      prices: [{ price: 3050, text: 'pVAH' }],
      texts: [
        { x: 300, y: M.pToY(3020.5), text: 'VALUE AREA LOW · 3,020.5' },
        { x: 300, y: 20, text: 'TM VP Suite %V 2.90%' },
        { x: 600, y: M.pToY(3080) - 4, text: 'Bullish OB' },
        { x: 650, y: M.pToY(3010), text: 'CISD' },
      ],
      lines: [
        { y: M.pToY(3080), x0: 100, x1: 700 },
        { y: M.pToY(3050), x0: 100, x1: 700 },
      ],
    };
    const r = levelsFromCapture(cap, M, [{ price: 3090, label: 'Call wall' }]);
    const names = r.levels.map((l) => `${l.label}@${l.price.toFixed(1)}`);
    expect(names).toContain('pVAH@3050.0');
    expect(names).toContain('VALUE AREA LOW@3020.5');
    expect(names).toContain('Bullish OB@3080.0');
    expect(names).toContain('Call wall@3090.0');
    // The unnamed line at pVAH repeats a named level: dropped.
    expect(r.levels.some((l) => l.label === 'indicator line')).toBe(false);
    expect(r.markers.map((m) => m.text)).toEqual(['CISD']);
  });

  it('records what is drawn and restores the canvas and label board afterwards', () => {
    const calls: string[] = [];
    class Ctx {
      textBaseline = 'middle';
      moveTo() {
        calls.push('m');
      }
      lineTo() {
        calls.push('l');
      }
      fillText() {
        calls.push('t');
      }
    }
    class Board {
      price() {
        calls.push('p');
      }
      text() {
        calls.push('x');
      }
    }
    const g = new Ctx() as unknown as CanvasRenderingContext2D;
    const board = new Board();
    const tr = { ...M, labels: board } as unknown as ChartTransform;
    const c = startCapture(g, tr);
    g.moveTo(100, 250);
    g.lineTo(700, 250);
    g.fillText('Key level', 650, 245);
    (board as unknown as { price(r: unknown): void }).price({ price: 3040, text: 'ORH' });
    const got = c.stop();
    expect(calls).toEqual(['m', 'l', 't', 'p']);
    expect(got.lines).toHaveLength(1);
    expect(got.prices).toEqual([{ price: 3040, text: 'ORH' }]);
    expect(Object.hasOwn(g, 'lineTo')).toBe(false);
    expect(Object.hasOwn(board, 'price')).toBe(false);
  });
});
