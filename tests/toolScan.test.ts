import { describe, expect, it } from 'vitest';
import { scanTools, TOOL_IDS } from '../src/indicators/toolScan';

const DAY = 86_400_000;
function path(points: number[], step = 1) {
  const out: Array<{ t: number; o: number; h: number; l: number; c: number }> = [];
  let t = 0;
  for (let k = 1; k < points.length; k++) {
    const a = points[k - 1], b = points[k];
    const n = Math.max(1, Math.round(Math.abs(b - a) / step));
    for (let j = 1; j <= n; j++) {
      const c = a + ((b - a) * j) / n, o = a + ((b - a) * (j - 1)) / n;
      out.push({ t: (t += DAY), o, h: Math.max(o, c) + 0.3, l: Math.min(o, c) - 0.3, c });
    }
  }
  return out;
}

describe('tool scan: the five tools summarised per asset', () => {
  it('returns a summary for every tool, with Elliott wave 5 as a fresh with-trend setup', () => {
    const bars = path([90, 100, 120, 110, 150, 140, 143]);
    const r = scanTools(bars, { tfMs: DAY, recent: 3 });
    expect(Object.keys(r).sort()).toEqual([...TOOL_IDS].sort());
    expect(r.elliott).toMatchObject({ fresh: true, dir: 1 });
    expect(r.elliott!.head).toMatch(/Wave 5 up/);
    expect(r.elliott!.lines.join()).toMatch(/unwind/);
    for (const t of TOOL_IDS) expect(typeof r[t]!.head).toBe('string');
  });

  it('only the requested tools run; too few bars = nothing', () => {
    const bars = path([90, 100, 120, 110, 150, 140, 143]);
    expect(Object.keys(scanTools(bars, { tfMs: DAY, recent: 3 }, ['g24']))).toEqual(['g24']);
    expect(scanTools(bars.slice(0, 20), { tfMs: DAY, recent: 3 })).toEqual({});
  });
});
