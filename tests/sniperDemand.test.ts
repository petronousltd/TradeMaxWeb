import { describe, expect, it } from 'vitest';
import type { AlcBar } from '../src/indicators/alchemist';
import { autoPip, demandCandle, fibLevel, runSniper, sniperAlertJson, sniperEntry, sniperPipFor } from '../src/indicators/sniperDemand';

const H1 = 3_600_000;
const T0 = Date.UTC(2026, 0, 5);
type Row = [number, number, number, number];
const mk = (rows: Row[]): AlcBar[] => rows.map(([o, h, l, c], i) => ({ t: T0 + i * H1, o, h, l, c }));

// Warm-up (ATR), a previous high 1.8440 (bar 18), the bearish demand candle 1.84130 / 1.83454 at the key low (bar 21),
// the green impulse (bar 22) that breaks 1.8440 by close (bar 23), the higher high 1.8480 (bar 25, confirmed bar 27),
// the retrace that fills 1.83805 to the pip (bar 28) and the rally to the target (bar 31).
const WARM: Row[] = Array.from({ length: 16 }, (_, i) => {
  const b = 1.83 + (i % 4) * 0.0004;
  return [b, b + 0.0012, b - 0.0012, b + 0.0002];
});
const BASE: Row[] = [
  ...WARM,
  [1.832, 1.836, 1.8315, 1.8355],
  [1.8355, 1.84, 1.835, 1.8395],
  [1.8395, 1.844, 1.839, 1.843],
  [1.843, 1.8435, 1.84, 1.8405],
  [1.8405, 1.842, 1.838, 1.8385],
  [1.841, 1.8413, 1.83454, 1.835], // 21 demand candle (bearish)
  [1.835, 1.842, 1.8348, 1.8418], // 22 first green candle of the impulse
  [1.8418, 1.845, 1.841, 1.8445], // 23 BOS close above 1.8440
  [1.8445, 1.847, 1.844, 1.8465],
  [1.8465, 1.848, 1.8455, 1.846], // 25 higher high 1.8480
  [1.846, 1.847, 1.843, 1.8435],
  [1.8435, 1.8445, 1.84, 1.8405], // 27 published (pivot 2)
  [1.8405, 1.841, 1.83805, 1.8395], // 28 filled at 1.83805, zero drawdown
  [1.8395, 1.844, 1.839, 1.8435],
  [1.8435, 1.8475, 1.843, 1.847],
  [1.847, 1.8485, 1.8465, 1.848], // 31 target 1.8480
  [1.848, 1.8482, 1.847, 1.8475],
  [1.8475, 1.8478, 1.846, 1.8465],
];
const P = { pivot: 2, minWaveAtr: 2, pip: 0.0001, dir: 'long' as const };
const swap = (rows: Row[], i: number, r: Row): Row[] => rows.map((x, j) => (j === i ? r : x));
const mirror = (rows: Row[]): Row[] => rows.map(([o, h, l, c]) => [3.68 - o, 3.68 - l, 3.68 - h, 3.68 - c]);

describe('Sniper Demand 50% — entry rounding and Fib', () => {
  it('rounds the 50 % up one pip with a five on the end (1.83792 → 1.83805)', () => {
    expect(sniperEntry(1.83792, 0.0001, 1)).toBe(1.83805);
    expect(sniperEntry((1.8413 + 1.83454) / 2, 0.0001, 1)).toBe(1.83805);
    expect(sniperEntry(1.8379, 0.0001, 1)).toBe(1.83805); // exactly on a pip: still one number above
    expect(sniperEntry(1.83792, 0.0001, -1)).toBe(1.83785); // shorts: one pip below, five on the end
    expect(sniperEntry(1.83792, 0.0001, 1, 'plain')).toBe(1.83792);
    expect(sniperEntry(1.83792, 0.0001, 1, 'offset', 2)).toBe(1.83812);
    expect(sniperEntry(150.237, 0.01, 1)).toBe(150.245); // JPY
    expect(sniperEntry(2650.37, 0.1, 1)).toBe(2650.45); // gold
  });
  it('matches the Fib read from the screen (0 % 1.84130, 100 % 1.83454)', () => {
    const f = (x: number) => fibLevel(1.8413, 1.83454, x);
    expect(f(0.5)).toBeCloseTo(1.83792, 5);
    expect(f(0.236)).toBeCloseTo(1.8397, 4);
    expect(f(0.618)).toBeCloseTo(1.83712, 4);
    expect(f(1.272)).toBeCloseTo(1.8327, 4);
    expect(f(1.618)).toBeCloseTo(1.83036, 4);
  });
  it('picks the pip size per instrument', () => {
    expect(sniperPipFor('EURUSD', 1.08)).toBe(0.0001);
    expect(sniperPipFor('frxGBPJPY', 190)).toBe(0.01);
    expect(sniperPipFor('XAUUSD', 2650)).toBe(0.1);
    expect(sniperPipFor('BTCUSDT', 95000)).toBe(1);
    expect(autoPip(1.84)).toBe(0.0001);
  });
});

describe('Sniper Demand 50% — detector', () => {
  it('finds the demand candle: the opposite colour right before the impulse', () => {
    const z = demandCandle(mk(BASE), 21, 25, 1, 3, false)!;
    expect(z.i1).toBe(21);
    expect(z.iImpulse).toBe(22);
    expect(z.hi).toBe(1.8413);
    expect(z.lo).toBe(1.83454);
  });
  it('builds the buy limit, SL at the key low, TP at the higher high, filled with zero drawdown', () => {
    const r = runSniper(mk(BASE), P);
    const s = r.setups.find((x) => x.zone.i1 === 21)!;
    expect(s).toBeDefined();
    expect(s.dir).toBe(1);
    expect(s.p50).toBe(1.83792);
    expect(s.entry).toBe(1.83805);
    expect(s.stop).toBe(1.83454);
    expect(s.target).toBe(1.848);
    expect(s.waveStart.i).toBe(21);
    expect(s.waveEnd.i).toBe(25);
    expect(s.iPub).toBe(27);
    expect(s.iFill).toBe(28);
    expect(s.status).toBe('win');
    expect(s.iExit).toBe(31);
    expect(s.maePips).toBeCloseTo(0, 6);
    expect(s.r).toBeCloseTo((1.848 - 1.83805) / (1.83805 - 1.83454), 6);
    expect(r.stats.zeroDdPct).toBe(100);
  });
  it('targets a fixed 4R when asked', () => {
    const s = runSniper(mk(BASE), { ...P, tpMode: 'fixedR', rMult: 4 }).setups.find((x) => x.zone.i1 === 21)!;
    expect(s.target).toBeCloseTo(1.83805 + 4 * 0.00351, 5);
    expect(s.rr).toBeCloseTo(4, 6);
  });
  it('counts a fill and a stop on one bar as a loss', () => {
    const s = runSniper(mk(swap(BASE, 28, [1.8405, 1.841, 1.834, 1.835])), P).setups.find((x) => x.zone.i1 === 21)!;
    expect(s.status).toBe('loss');
    expect(s.r).toBe(-1);
    expect(s.maeR).toBe(1);
  });
  it('cancels the limit when price makes a new high beyond the target first', () => {
    const s = runSniper(mk(swap(BASE, 28, [1.8405, 1.849, 1.8402, 1.8488])), P).setups.find((x) => x.zone.i1 === 21)!;
    expect(s.status).toBe('cancelled');
    expect(s.iFill).toBeUndefined();
  });
  it('marks it missed when the entry traded before the high was confirmed (no repaint)', () => {
    const s = runSniper(mk(swap(BASE, 26, [1.846, 1.847, 1.838, 1.8435])), P).setups.find((x) => x.zone.i1 === 21)!;
    expect(s.status).toBe('missed');
  });
  it('skips setups below the minimum RR', () => {
    const r = runSniper(mk(BASE), { ...P, minRR: 3 });
    expect(r.setups.find((x) => x.zone.i1 === 21)).toBeUndefined();
    expect(r.stats.skippedRR).toBeGreaterThan(0);
  });
  it('market: enters on the confirmation close without waiting for the pullback', () => {
    const s = runSniper(mk(BASE), { ...P, entryMode: 'market', minRR: 1 }).setups.find((x) => x.zone.i1 === 21)!;
    expect(s.entryType).toBe('market');
    expect(s.entry).toBe(1.8405); // close of bar 27
    expect(s.sniper).toBe(1.83805);
    expect(s.iFill).toBe(27);
    expect(s.maePips).toBeCloseTo(24.5, 6); // the pullback to 1.83805 is now drawdown
    expect(s.status).toBe('win');
    expect(s.iExit).toBe(31);
  });
  it('market: no market entry once price is already past the sniper price (stop a pip away)', () => {
    const rows = swap(swap(BASE, 26, [1.846, 1.847, 1.838, 1.8435]), 27, [1.8435, 1.8445, 1.8375, 1.8379]);
    for (const entryMode of ['market', 'limitOrMarket'] as const) {
      const s = runSniper(mk(rows), { ...P, entryMode, minRR: 1 }).setups.find((x) => x.zone.i1 === 21)!;
      expect(s.status).toBe('missed');
      expect(s.entryType).toBe('limit');
    }
  });
  it('limit or market: takes a missed limit at market instead', () => {
    const rows = swap(BASE, 26, [1.846, 1.847, 1.838, 1.8435]);
    expect(runSniper(mk(rows), { ...P, minRR: 1 }).setups.find((x) => x.zone.i1 === 21)!.status).toBe('missed');
    const s = runSniper(mk(rows), { ...P, entryMode: 'limitOrMarket', minRR: 1 }).setups.find((x) => x.zone.i1 === 21)!;
    expect(s.entryType).toBe('market');
    expect(s.entry).toBe(1.8405);
    expect(s.status).toBe('win');
    // A normal fill stays a limit at the sniper price.
    const l = runSniper(mk(BASE), { ...P, entryMode: 'limitOrMarket' }).setups.find((x) => x.zone.i1 === 21)!;
    expect(l.entryType).toBe('limit');
    expect(l.entry).toBe(1.83805);
  });
  it('breakout: enters on the close that breaks the previous high, target in R', () => {
    const s = runSniper(mk(BASE), { ...P, entryMode: 'breakout', rMult: 0.3, minRR: 0.3 }).setups.find((x) => x.zone.i1 === 21)!;
    expect(s.entryType).toBe('market');
    expect(s.iFill).toBe(23); // bar 23 closes 1.8445 above the 1.8440 high
    expect(s.entry).toBe(1.8445);
    expect(s.stop).toBe(1.83454);
    expect(s.waveEnd.p).toBe(1.844); // the broken high
    expect(s.target).toBe(1.84749);
    expect(s.status).toBe('win');
    expect(s.iExit).toBe(25);
    expect(s.maePips).toBeCloseTo(5, 6);
  });
  it('mirrors for supply / shorts', () => {
    const r = runSniper(mk(mirror(BASE)), { ...P, dir: 'short' });
    const s = r.setups.find((x) => x.zone.i1 === 21)!;
    expect(s.dir).toBe(-1);
    expect(s.zone.hi).toBeCloseTo(3.68 - 1.83454, 9);
    expect(s.entry).toBe(1.84195); // 50 % 1.84208 → one pip below, five on the end
    expect(s.stop).toBe(1.84546);
    expect(s.target).toBe(1.832);
    expect(s.status).toBe('win');
  });
  it('emits the MT5 / webhook JSON', () => {
    const s = runSniper(mk(BASE), P).setups.find((x) => x.zone.i1 === 21)!;
    expect(JSON.parse(sniperAlertJson('NEW_SETUP', s, 'EURUSD', '1H'))).toEqual({ event: 'NEW_SETUP', dir: 'BUY', entry: 1.83805, sl: 1.83454, tp: 1.848, rr: 2.83, ticker: 'EURUSD', tf: '1H' });
  });
});
