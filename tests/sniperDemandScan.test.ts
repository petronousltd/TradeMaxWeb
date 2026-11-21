import { describe, expect, it } from 'vitest';
import type { AlcBar } from '../src/indicators/alchemist';
import { sniperScanBars, sniperStageAlerts } from '../src/indicators/sniperDemandScan';

const H1 = 3_600_000;
type Row = [number, number, number, number];
const mk = (rows: Row[]): AlcBar[] => rows.map(([o, h, l, c], i) => ({ t: i * H1, o, h, l, c }));
const WARM: Row[] = Array.from({ length: 16 }, (_, i) => {
  const b = 1.83 + (i % 4) * 0.0004;
  return [b, b + 0.0012, b - 0.0012, b + 0.0002];
});
// Same wave as tests/sniperDemand.test.ts, cut before the retrace fills the limit (bar 28).
const UP_TO_PUB: Row[] = [
  ...WARM,
  [1.832, 1.836, 1.8315, 1.8355],
  [1.8355, 1.84, 1.835, 1.8395],
  [1.8395, 1.844, 1.839, 1.843],
  [1.843, 1.8435, 1.84, 1.8405],
  [1.8405, 1.842, 1.838, 1.8385],
  [1.841, 1.8413, 1.83454, 1.835],
  [1.835, 1.842, 1.8348, 1.8418],
  [1.8418, 1.845, 1.841, 1.8445],
  [1.8445, 1.847, 1.844, 1.8465],
  [1.8465, 1.848, 1.8455, 1.846],
  [1.846, 1.847, 1.843, 1.8435],
  [1.8435, 1.8445, 1.84, 1.8405],
];
const FILL: Row = [1.8405, 1.841, 1.83805, 1.8395];
const P = { pivot: 2, minWaveAtr: 2, dir: 'long' as const };

describe('Sniper 50% scan glue', () => {
  it('lists the waiting limit, then the fill, with an alert on the change', () => {
    const a = sniperScanBars(mk(UP_TO_PUB), 'frxEURUSD', P);
    expect(a.pip).toBe(0.0001);
    expect(a.stage).toBe('pending');
    expect(a.setup!.entry).toBe(1.83805);
    expect(a.distPips).toBeCloseTo((1.8405 - 1.83805) / 0.0001, 6);
    const b = sniperScanBars(mk([...UP_TO_PUB, FILL]), 'frxEURUSD', P);
    expect(b.stage).toBe('open');
    expect(b.barsAgo).toBe(0);
    const seen = new Map<string, string>();
    expect(sniperStageAlerts(seen, [{ symbol: 'frxEURUSD', hit: a }])).toHaveLength(0);
    const ch = sniperStageAlerts(seen, [{ symbol: 'frxEURUSD', hit: b }], true);
    expect(ch).toHaveLength(1);
    expect(ch[0].hit.stage).toBe('open');
  });
});
