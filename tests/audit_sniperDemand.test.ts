import { describe, expect, it } from 'vitest';
import type { AlcBar } from '../src/indicators/alchemist';
import { demandCandle, fibLevel, runSniper, SNIPER_DEFAULTS, SNIPER_FIB, sniperEntry } from '../src/indicators/sniperDemand';

// Audit of Pack 14 (Sniper Demand 50%) against the numbers on the reference frames.
const H1 = 3_600_000;
const T0 = Date.UTC(2026, 0, 5);
type Row = [number, number, number, number];
const mk = (rows: Row[]): AlcBar[] => rows.map(([o, h, l, c], i) => ({ t: T0 + i * H1, o, h, l, c }));
const WARM: Row[] = Array.from({ length: 16 }, (_, i) => {
  const b = 1.83 + (i % 4) * 0.0004;
  return [b, b + 0.0012, b - 0.0012, b + 0.0002];
});
// Same wave as tests/sniperDemand.test.ts: demand candle at bar 21, impulse 22, BOS 23, higher high 25, fill 28, TP 31.
const BASE: Row[] = [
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
  [1.8405, 1.841, 1.83805, 1.8395],
  [1.8395, 1.844, 1.839, 1.8435],
  [1.8435, 1.8475, 1.843, 1.847],
  [1.847, 1.8485, 1.8465, 1.848],
  [1.848, 1.8482, 1.847, 1.8475],
  [1.8475, 1.8478, 1.846, 1.8465],
];
const P = { pivot: 2, minWaveAtr: 2, pip: 0.0001, dir: 'long' as const };
const swap = (rows: Row[], i: number, r: Row): Row[] => rows.map((x, j) => (j === i ? r : x));

describe('Audit Pack 14 — frame 04 Fib labels', () => {
  // The hand-drawn anchors sit between pipettes; 1.841296 / 1.834536 reproduce every label on the frame to 5 digits.
  const hi = 1.841296;
  const lo = 1.834536;
  const screen: Array<[number, string]> = [
    [-0.618, '1.84547'],
    [-0.272, '1.84313'],
    [0, '1.84130'],
    [0.236, '1.83970'],
    [0.382, '1.83871'],
    [0.5, '1.83792'],
    [0.618, '1.83712'],
    [0.786, '1.83598'],
    [1, '1.83454'],
    [1.272, '1.83270'],
    [1.618, '1.83036'],
  ];
  it('draws every TradingView level shown on the frame', () => {
    expect([...SNIPER_FIB]).toEqual(screen.map(([f]) => f));
    for (const [f, txt] of screen) expect(fibLevel(hi, lo, f).toFixed(5)).toBe(txt);
  });
  it('50 % 1.83792 → sniper ray 1.83805 (frame 05)', () => {
    expect(sniperEntry((hi + lo) / 2, 0.0001, 1)).toBe(1.83805);
    expect(sniperEntry((1.8413 + 1.83454) / 2, 0.0001, 1)).toBe(1.83805);
    expect(sniperEntry(1.83792, 0.0001, 1)).toBe(1.83805);
  });
});

describe('Audit Pack 14 — "one number above with a five on the end"', () => {
  it('bumps the 4th decimal by one and puts a 5 in the 5th, whatever the 5th was', () => {
    for (const [p50, e] of [
      [1.8379, 1.83805],
      [1.83791, 1.83805],
      [1.83795, 1.83805],
      [1.83799, 1.83805],
      [1.838, 1.83815],
    ] as const)
      expect(sniperEntry(p50, 0.0001, 1)).toBe(e);
  });
  it('uses the 50 % number as displayed (a 6th decimal that rounds into the next pip carries)', () => {
    expect(sniperEntry(1.837996, 0.0001, 1)).toBe(1.83815); // shown as 1.83800 → 1.83815
    expect(sniperEntry(1.837994, 0.0001, 1)).toBe(1.83805); // shown as 1.83799 → 1.83805
    expect(sniperEntry(1.837996, 0.0001, -1)).toBe(1.83785); // short mirror of 1.83800
  });
  it('generalises by the instrument pip (JPY 3-digit, gold 2-digit)', () => {
    expect(sniperEntry(150.231, 0.01, 1)).toBe(150.245);
    expect(sniperEntry(2650.31, 0.1, 1)).toBe(2650.45);
    expect(sniperEntry(150.239, 0.01, -1)).toBe(150.225);
  });
});

describe('Audit Pack 14 — detector', () => {
  it('defaults follow the pack (pivot 5, 3 ATR, BOS, maxBack 3, creator rounding, key low, wave high, 4R option, min RR 2, expiry 50)', () => {
    expect(SNIPER_DEFAULTS).toMatchObject({ pivot: 5, minWaveAtr: 3, requireBos: true, maxBack: 3, merge: false, rounding: 'creator', slMode: 'keyLow', slBufPips: 0, tpMode: 'waveHigh', rMult: 4, minRR: 2, expiry: 50, dir: 'both', entryMode: 'limit' });
  });
  it('demand candle is the opposite colour right before the first green impulse candle', () => {
    const b = mk(BASE);
    const z = demandCandle(b, 21, 25, 1, 3, false)!;
    expect(b[z.iImpulse].c > b[z.iImpulse].o).toBe(true);
    expect(b[z.i1].c < b[z.i1].o).toBe(true);
    expect(z.i1).toBe(z.iImpulse - 1);
  });
  it('reproduces 1.83792 → 1.83805, SL at the key low, TP at the higher high, zero drawdown', () => {
    const s = runSniper(mk(BASE), P).setups.find((x) => x.zone.i1 === 21)!;
    expect(s.p50).toBe(1.83792);
    expect(s.sniper).toBe(1.83805);
    expect(s.entry).toBe(1.83805);
    expect(s.stop).toBe(1.83454);
    expect(s.target).toBe(1.848);
    expect(s.status).toBe('win');
    expect(s.maePips).toBeCloseTo(0, 9);
  });
  it('engine entry agrees with its own displayed 50 % (carry case)', () => {
    const s = runSniper(mk(swap(BASE, 21, [1.841, 1.841323, 1.83467, 1.835])), P).setups.find((x) => x.zone.i1 === 21)!;
    expect(s.p50).toBe(1.838);
    expect(s.entry).toBe(1.83815);
    expect(s.stop).toBe(1.83467);
  });
  it('4R fixed target gives exactly +4R on a TP', () => {
    const s = runSniper(mk(BASE), { ...P, tpMode: 'fixedR', rMult: 4, minRR: 0 }).setups.find((x) => x.zone.i1 === 21)!;
    expect(s.rr).toBeCloseTo(4, 9);
    expect(s.target).toBe(Number((1.83805 + 4 * (1.83805 - 1.83454)).toFixed(5)));
  });
  it('frame 07 position-tool numbers: Target 0.00901 (0.49%) 90.1, Stop 0.00616 (0.34%) 61.6, RR 1.46', () => {
    const entry = 1.83805;
    const tp = 1.84706;
    const sl = 1.83189;
    const pip = 0.0001;
    expect((tp - entry).toFixed(5)).toBe('0.00901');
    expect((((tp - entry) / entry) * 100).toFixed(2)).toBe('0.49');
    expect(((tp - entry) / pip).toFixed(1)).toBe('90.1');
    expect((entry - sl).toFixed(5)).toBe('0.00616');
    expect((((entry - sl) / entry) * 100).toFixed(2)).toBe('0.34');
    expect(((entry - sl) / pip).toFixed(1)).toBe('61.6');
    expect(((tp - entry) / (entry - sl)).toFixed(2)).toBe('1.46');
  });
});
