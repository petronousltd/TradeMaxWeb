import { describe, expect, it } from 'vitest';
import { SECTIONS } from '../src/ui/indicatorSettings';

describe('Indicator settings window', () => {
  it('every listed setting exists in its tool defaults as a number or switch', () => {
    const missing: string[] = [];
    for (const s of SECTIONS)
      for (const [k] of s.fields) {
        const v = s.obj[k];
        if (typeof v !== 'number' && typeof v !== 'boolean') missing.push(`${s.id}.${k}`);
      }
    expect(missing).toEqual([]);
  });

  it('numeric ranges contain the factory value', () => {
    const bad: string[] = [];
    for (const s of SECTIONS)
      for (const [k, , mn, mx] of s.fields) {
        const v = s.obj[k];
        if (typeof v === 'number' && ((mn !== undefined && v < mn) || (mx !== undefined && v > mx))) bad.push(`${s.id}.${k}=${v}`);
      }
    expect(bad).toEqual([]);
  });

  it('covers the tools that had hidden settings', () => {
    expect(SECTIONS.length).toBeGreaterThanOrEqual(20);
    expect(SECTIONS.reduce((a, s) => a + s.fields.length, 0)).toBeGreaterThanOrEqual(106);
  });
});
