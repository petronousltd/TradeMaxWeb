import { describe, expect, it } from 'vitest';
import type { AlcBar } from '../src/indicators/alchemist';
import { engulfDir, runEngulf } from '../src/indicators/engulfingBar';

// Audit of Pack 15 (Engulfing Bar Play) against PROMPT_Engulfing_Bar_Play.md §8 and the 4 slides.
const H1 = 3_600_000;
type Row = [number, number, number, number];
const mk = (rows: Row[]): AlcBar[] => rows.map(([o, h, l, c], i) => ({ t: i * H1, o, h, l, c }));
const mirror = (rows: Row[]): Row[] => rows.map(([o, h, l, c]) => [200 - o, 200 - l, 200 - h, 200 - c]);

const PRIOR: Row = [100, 110, 98, 108];
const EB: Row = [109, 112, 96, 99];
const QUIET: Row = [99, 99.5, 97, 98]; // next candle: no fill, no target, no close beyond 0.75

describe('audit: Engulfing Bar Play (Pack 15)', () => {
  it('§8: 112 > 110 and 99 < 100 → bearish EB; R = 16 → levels 112 / 108 / 104 / 100 / 96 (0 = the EB low)', () => {
    const s = runEngulf(mk([PRIOR, EB])).setups[0];
    expect(s.dir).toBe(-1);
    expect(s.range).toBe(16);
    expect(s.levels).toEqual([96, 100, 104, 108, 112]);
    // Default entry = limit at 0.25, stop above 0.75, target = EB low (level 0).
    expect([s.entry, s.stop, s.target]).toEqual([100, 108, 96]);
  });

  it('§8: close 101 (not below the prior open 100) → no signal; high 109 (not above 110) → no signal', () => {
    expect(engulfDir(mk([PRIOR, [109, 112, 96, 101]]), 1)).toBe(0);
    expect(runEngulf(mk([PRIOR, [109, 112, 96, 101]])).setups).toHaveLength(0);
    expect(engulfDir(mk([PRIOR, [108.5, 109, 96, 99]]), 1)).toBe(0);
    expect(runEngulf(mk([PRIOR, [108.5, 109, 96, 99]])).setups).toHaveLength(0);
  });

  it('§8: next candle trades to 103 then 95 → filled at 100 (0.25), TP at 96', () => {
    const s = runEngulf(mk([PRIOR, EB, [99, 103, 95, 95.5]])).setups[0];
    expect(s.iFill).toBe(2);
    expect(s.status).toBe('win');
    expect(s.exit).toBe(96);
  });

  it('§3 RR examples: 0.25/0.75 = 0.5R, 0.5/0.75 = 2R, 0.5/1.0 = 1R', () => {
    const b = mk([PRIOR, EB]);
    expect(runEngulf(b).setups[0].rr).toBeCloseTo(0.5, 9);
    expect(runEngulf(b, { entryMode: 'q50' }).setups[0].rr).toBeCloseTo(2, 9);
    expect(runEngulf(b, { entryMode: 'q50', stopMode: 'q100' }).setups[0].rr).toBeCloseTo(1, 9);
  });

  it('§2 mirror: bullish levels from the high, band 0.25–0.5 read from the top, target = EB high', () => {
    const s = runEngulf(mk(mirror([PRIOR, EB]))).setups[0];
    expect(s.dir).toBe(1);
    expect(s.levels).toEqual([104, 100, 96, 92, 88]);
    expect([s.entry, s.stop, s.target]).toEqual([100, 92, 104]);
  });

  it('§9: a bar that touches the entry and the SL counts as SL (even when it later reaches the target)', () => {
    // validity 2; the 2nd candle opens below the band, spikes through the entry 100 and the stop 108, then falls to 95.
    const s = runEngulf(mk([PRIOR, EB, QUIET, [99, 109, 95, 96]]), { validity: 2 }).setups[0];
    expect(s.iFill).toBe(3);
    expect(s.status).toBe('loss');
    expect(s.r).toBeCloseTo(-1, 9);
  });

  it('§3: before a fill, trading to L0 cancels the limit even with an extension target', () => {
    // Green next candle: O 99 → L 95 (through L0 = 96) → H 101 (would touch the 100 limit) → C 100.5.
    const s = runEngulf(mk([PRIOR, EB, [99, 101, 95, 100.5]]), { targetMode: 'ext50' }).setups[0];
    expect(s.target).toBe(88);
    expect(s.status).toBe('cancelled');
    // Filled first, then through L0: the trade stays open towards the extension target.
    expect(runEngulf(mk([PRIOR, EB, [99, 103, 95, 96]]), { targetMode: 'ext50' }).setups[0].status).toBe('open');
  });

  it('§3: the limit lives only for the next candle by default', () => {
    const s = runEngulf(mk([PRIOR, EB, QUIET, [98, 101, 97, 100]])).setups[0];
    expect(s.status).toBe('expired');
    expect(s.iExit).toBe(2);
  });
});
