import { describe, expect, it } from 'vitest';
import type { AlcBar } from '../src/indicators/alchemist';
import { engulfScanBars, engulfStageAlerts } from '../src/indicators/engulfingBarScan';

const H1 = 3_600_000;
type Row = [number, number, number, number];
const mk = (rows: Row[]): AlcBar[] => rows.map(([o, h, l, c], i) => ({ t: i * H1, o, h, l, c }));
// The acceptance-test shape at FX prices: EB 1.1012 / 1.0996, 0.25 = 1.1000, 0.75 = 1.1008.
const PRIOR: Row = [1.1, 1.101, 1.0998, 1.1008];
const EB: Row = [1.1009, 1.1012, 1.0996, 1.0999];
const FILL: Row = [1.0999, 1.1003, 1.0997, 1.1001];

describe('Engulfing Bar Play scan glue', () => {
  it('lists the fresh EB with its limit waiting, then the fill, with an alert on the change', () => {
    const a = engulfScanBars(mk([PRIOR, EB]), 'frxEURUSD');
    expect(a.pip).toBe(0.0001);
    expect(a.stage).toBe('pending');
    expect(a.setup!.dir).toBe(-1);
    expect(a.setup!.entry).toBeCloseTo(1.1, 9);
    expect(a.distPips).toBeCloseTo(1, 6);
    expect(a.barsAgo).toBe(0);
    const b = engulfScanBars(mk([PRIOR, EB, FILL]), 'frxEURUSD');
    expect(b.stage).toBe('open');
    expect(b.barsAgo).toBe(0);
    const seen = new Map<string, string>();
    expect(engulfStageAlerts(seen, [{ symbol: 'frxEURUSD', hit: a }])).toHaveLength(0);
    const ch = engulfStageAlerts(seen, [{ symbol: 'frxEURUSD', hit: b }], true);
    expect(ch).toHaveLength(1);
    expect(ch[0].hit.stage).toBe('open');
  });

  it('says none without an engulfing bar', () => {
    expect(engulfScanBars(mk([PRIOR, PRIOR]), 'frxEURUSD').stage).toBe('none');
  });
});
