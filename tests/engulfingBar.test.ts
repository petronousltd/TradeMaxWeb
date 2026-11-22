import { describe, expect, it } from 'vitest';
import type { AlcBar } from '../src/indicators/alchemist';
import { ebDepthLabel, engulfAlertJson, engulfDir, engulfEventOf, runEngulf } from '../src/indicators/engulfingBar';

const H1 = 3_600_000;
type Row = [number, number, number, number];
const mk = (rows: Row[]): AlcBar[] => rows.map(([o, h, l, c], i) => ({ t: i * H1, o, h, l, c }));
const mirror = (rows: Row[]): Row[] => rows.map(([o, h, l, c]) => [200 - o, 200 - l, 200 - h, 200 - c]);

// The pack's acceptance test: prior O 100 H 110 L 98 C 108, EB O 109 H 112 L 96 C 99 → levels 96 / 100 / 104 / 108 / 112.
const PRIOR: Row = [100, 110, 98, 108];
const EB: Row = [109, 112, 96, 99];
const NEXT_WIN: Row = [99, 103, 95, 96]; // trades to 103 (fills 100), then 95 (TP 96)

describe('Engulfing Bar Play', () => {
  it('detects the bearish EB by the 2 rules and draws the quadrants', () => {
    const b = mk([PRIOR, EB]);
    expect(engulfDir(b, 1)).toBe(-1);
    const r = runEngulf(b);
    expect(r.setups).toHaveLength(1);
    const s = r.setups[0];
    expect(s.dir).toBe(-1);
    expect(s.levels).toEqual([96, 100, 104, 108, 112]);
    expect(s.entry).toBe(100);
    expect(s.stop).toBe(108);
    expect(s.target).toBe(96);
    expect(s.rr).toBeCloseTo(0.5, 9);
    expect(s.status).toBe('pending');
    expect(s.complete).toBe(false);
    expect(engulfEventOf(s)).toBe('EB_BEAR');
  });

  it('rejects a close not below the prior open, and a high that does not take out the prior high', () => {
    expect(engulfDir(mk([PRIOR, [109, 112, 96, 101]]), 1)).toBe(0);
    expect(engulfDir(mk([PRIOR, [108.5, 109, 96, 99]]), 1)).toBe(0);
    expect(runEngulf(mk([PRIOR, [109, 112, 96, 101]])).setups).toHaveLength(0);
  });

  it('by default the EB’s wick and body must cover the prior candle (strict engulf); off = the pack’s 2 rules', () => {
    // Low 98.5 does not take out the prior low 98 — fine for the pack, rejected by strict.
    expect(engulfDir(mk([PRIOR, [109, 112, 98.5, 99]]), 1)).toBe(-1);
    expect(engulfDir(mk([PRIOR, [109, 112, 98.5, 99]]), 1, true)).toBe(0);
    // Opens at 107, inside the prior body (100–108) — fine for the pack, rejected by strict.
    expect(engulfDir(mk([PRIOR, [107, 112, 96, 99]]), 1)).toBe(-1);
    expect(engulfDir(mk([PRIOR, [107, 112, 96, 99]]), 1, true)).toBe(0);
    // Opening exactly at the prior close covers it.
    expect(engulfDir(mk([PRIOR, [108, 112, 96, 99]]), 1, true)).toBe(-1);
    expect(runEngulf(mk([PRIOR, [107, 112, 96, 99]])).setups).toHaveLength(0);
    expect(runEngulf(mk([PRIOR, [109, 112, 98.5, 99]])).setups).toHaveLength(0);
    expect(runEngulf(mk([PRIOR, [107, 112, 96, 99]]), { strictEngulf: false }).setups).toHaveLength(1);
    // A bullish EB mirrors the rules.
    expect(engulfDir(mk(mirror([PRIOR, [107, 112, 96, 99]])), 1)).toBe(1);
  });

  it('by default the EB closes in its bottom quadrant (as drawn on the slides); closeZone 1 = off', () => {
    const rows: Row[] = [[100, 110, 90, 108], [109, 112, 80, 95]]; // closes at 0.47 of its range
    expect(engulfDir(mk(rows), 1)).toBe(-1);
    expect(runEngulf(mk(rows)).setups).toHaveLength(0);
    expect(runEngulf(mk(rows), { closeZone: 1 }).setups).toHaveLength(1);
  });

  it('the next candle must manipulate UP into the band: one that gaps open at / above the entry is no trade', () => {
    // Opens at 101 (above the 0.25 entry 100): no manipulation into the band.
    const s = runEngulf(mk([PRIOR, EB, [101, 103, 95, 96]])).setups[0];
    expect(s.status).toBe('cancelled');
    expect(s.iFill).toBeUndefined();
    // Opening below the band and trading up into it is the play (the slides).
    expect(runEngulf(mk([PRIOR, EB, [99, 103, 95, 96]])).setups[0].status).toBe('win');
  });

  it('follows the next candle’s path: a red candle fills then expands (win), a green one expands first (cancel)', () => {
    expect(runEngulf(mk([PRIOR, EB, [99, 101, 95, 96]])).setups[0].status).toBe('win');
    // Green: O 99 → L 95 (target reached, no fill yet) → H 101 → C 100.5.
    expect(runEngulf(mk([PRIOR, EB, [99, 101, 95, 100.5]])).setups[0].status).toBe('cancelled');
  });

  it('fills at 0.25 and hits the EB low (acceptance test), and records the manipulation depth', () => {
    const r = runEngulf(mk([PRIOR, EB, NEXT_WIN]));
    const s = r.setups[0];
    expect(s.status).toBe('win');
    expect(s.iFill).toBe(2);
    expect(s.iExit).toBe(2);
    expect(s.r).toBeCloseTo(0.5, 9);
    expect(s.deepestNext).toBeCloseTo(7 / 16, 9);
    expect(ebDepthLabel(s.deepestNext)).toBe('0.25');
    expect(s.nextExpanded).toBe(true);
    expect(r.stats.reach25Pct).toBe(100);
    expect(r.stats.reach50Pct).toBe(0);
    expect(r.stats.playedPct).toBe(100);
    expect(r.stats.winRate).toBe(100);
    expect(r.stats.bear.trades).toBe(1);
    expect(r.stats.bull.setups).toBe(0);
  });

  it('a candle through 0.75 is a loss (entry and stop on one bar = SL)', () => {
    const s = runEngulf(mk([PRIOR, EB, [99, 109, 97, 108.5]])).setups[0];
    expect(s.status).toBe('loss');
    expect(s.r).toBeCloseTo(-1, 9);
    expect(ebDepthLabel(s.deepest)).toBe('0.75');
  });

  it('cancels when the target comes first, expires after the next candle', () => {
    expect(runEngulf(mk([PRIOR, EB, [99, 99.5, 95, 95.5]])).setups[0].status).toBe('cancelled');
    const ex = runEngulf(mk([PRIOR, EB, [99, 99.5, 97, 98], [98, 101, 97, 100]])).setups[0];
    expect(ex.status).toBe('expired');
    expect(ex.iExit).toBe(2);
    expect(engulfEventOf(ex)).toBe('EXPIRED');
    // A 2-candle window fills on the second candle.
    expect(runEngulf(mk([PRIOR, EB, [99, 99.5, 97, 98], [98, 101, 97, 100]]), { validity: 2 }).setups[0].status).toBe('open');
  });

  it('mirrors for the bullish EB', () => {
    const r = runEngulf(mk(mirror([PRIOR, EB, NEXT_WIN])));
    const s = r.setups[0];
    expect(s.dir).toBe(1);
    expect(s.levels).toEqual([104, 100, 96, 92, 88]);
    expect(s.entry).toBe(100);
    expect(s.stop).toBe(92);
    expect(s.status).toBe('win');
    expect(s.r).toBeCloseTo(0.5, 9);
    expect(r.stats.bull.trades).toBe(1);
    expect(runEngulf(mk(mirror([PRIOR, EB]))).setups[0].dir).toBe(1);
    expect(runEngulf(mk(mirror([PRIOR, EB])), { side: 'bear' }).setups).toHaveLength(0);
  });

  it('shows the entry / stop trade-offs from the pack (0.5 / 0.75 = 2R, 0.5 / 1.0 = 1R)', () => {
    const b = mk([PRIOR, EB]);
    expect(runEngulf(b, { entryMode: 'q50' }).setups[0].rr).toBeCloseTo(2, 9);
    expect(runEngulf(b, { entryMode: 'q50', stopMode: 'q100' }).setups[0].rr).toBeCloseTo(1, 9);
    expect(runEngulf(b, { entryMode: 'mid' }).setups[0].entry).toBe(102);
    expect(runEngulf(b, { targetMode: 'ext50' }).setups[0].target).toBe(88);
  });

  it('the min-RR filter skips the trade but keeps the setup for the prediction stats', () => {
    const r = runEngulf(mk([PRIOR, EB, NEXT_WIN]), { minRR: 1 });
    expect(r.setups[0].status).toBe('skipped');
    expect(r.stats.skippedRR).toBe(1);
    expect(r.stats.trades).toBe(0);
    expect(r.stats.reach25Pct).toBe(100);
  });

  it('scale-in fills both halves and averages the result', () => {
    const s = runEngulf(mk([PRIOR, EB, [99, 105, 95, 96]]), { entryMode: 'scale' }).setups[0];
    expect(s.legs).toEqual([100, 104]);
    expect(s.legsFilled).toBe(2);
    expect(s.status).toBe('win');
    // entry 102, stop 108 → risk 6; pnl ½·4 + ½·8 = 6 → +1R.
    expect(s.r).toBeCloseTo(1, 9);
  });

  it('filters: prior opposite colour, body %', () => {
    const bearPrior: Row = [108, 110, 98, 100];
    expect(runEngulf(mk([bearPrior, [109, 112, 96, 99]]), { priorOpposite: true }).setups).toHaveLength(0);
    expect(runEngulf(mk([PRIOR, EB]), { minBodyPct: 70 }).setups).toHaveLength(0);
    expect(runEngulf(mk([PRIOR, EB]), { minBodyPct: 50 }).setups).toHaveLength(1);
  });

  it('builds the alert JSON with all 5 levels', () => {
    const s = runEngulf(mk([PRIOR, EB])).setups[0];
    const j = JSON.parse(engulfAlertJson('EB_BEAR', s, 0.01, 'EURUSD', '1H'));
    expect(j).toMatchObject({ event: 'EB_BEAR', dir: 'SELL', high: 112, q075: 108, q05: 104, q025: 100, low: 96, entry: 100, sl: 108, tp: 96, rr: 0.5, ticker: 'EURUSD', tf: '1H' });
  });
});
