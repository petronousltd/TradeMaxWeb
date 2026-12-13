import { describe, expect, it } from 'vitest';
import { ORB930_DEFAULTS, runOrb930, zoneTime, type Orb930Bar } from '../src/indicators/orb930';

const M = 60_000;
const DAY0 = Date.UTC(2026, 10, 24); // a Tuesday
const at = (h: number, m: number) => DAY0 + (h * 60 + m) * M;
type Row = [number, number, number, number];
/** 1m bars from 9:00 UTC: quiet 9:00–9:29, then the rows from 9:30 on. */
const day = (rows: Row[]): Orb930Bar[] => {
  const out: Orb930Bar[] = [];
  for (let k = 0; k < 30; k++) out.push({ t: at(9, k), o: 102, h: 102.2, l: 101.8, c: 102 });
  rows.forEach(([o, h, l, c], k) => out.push({ t: at(9, 30) + k * M, o, h, l, c }));
  return out;
};
// The video, as numbers. Range 9:30–9:34: highs 105 106 104 103 102, lows 101 102 100 99.5 100 → H 106 / L 99.5.
const RANGE: Row[] = [
  [102, 105, 101, 104],
  [104, 106, 102, 103],
  [103, 104, 100, 101],
  [101, 103, 99.5, 102],
  [102, 102, 100, 101],
];
const AFTER: Row[] = [
  [101, 103, 100.5, 102], // 9:35 up to the high side
  [102, 102.5, 101, 101.2], // 9:36 red
  [101.2, 101.4, 100.4, 100.6], // 9:37 red
  [100.6, 100.9, 100.2, 100.7], // 9:38 c1: small green, low 100.2 (inside the range)
  [100.6, 100.7, 98.5, 98.7], // 9:39 c2: the big red through the low
  [98.7, 99.3, 98.0, 98.1], // 9:40 c3: high 99.3 < c1 low 100.2 → FVG 99.3–100.2, below the low 99.5 ✓
  [98.1, 98.6, 97.8, 98.4], // 9:41 green, does not reach the gap
  [98.4, 99.5, 98.2, 99.0], // 9:42 DIG: trades into the gap (high 99.5 ≥ 99.3)
  [99.0, 99.1, 97.9, 98.0], // 9:43 ENGULFING: red, closes under the dig candle's body (98.4) → entry 98.0
  [98.0, 98.2, 96.0, 96.2],
  [96.2, 96.4, 94.5, 94.6],
  [94.6, 94.8, 93.3, 93.4], // reaches 93.5 = 98.0 − 3 × 1.5 → TP
];
const mirror = (bs: Orb930Bar[]): Orb930Bar[] => bs.map((b) => ({ t: b.t, o: 200 - b.o, h: 200 - b.l, l: 200 - b.h, c: 200 - b.c }));

describe('9:30 Opening Range (video rules)', () => {
  it('range 9:30–9:35 UTC, FVG break, dig, engulfing entry, 3R target', () => {
    const bars = day([...RANGE, ...AFTER]);
    const [d] = runOrb930(bars);
    expect(d).toMatchObject({ day: '2026-11-24', hi: 106, lo: 99.5 });
    expect(d.fvg).toMatchObject({ dir: -1, top: 100.2, bot: 99.3 });
    expect(zoneTime(bars[d.dig!].t, 'UTC').min).toBe(9 * 60 + 42);
    expect(zoneTime(bars[d.engulf!].t, 'UTC').min).toBe(9 * 60 + 43);
    expect(d.trade).toMatchObject({ dir: -1, entry: 98, stop: 99.5, target: 93.5, how: 'target', r: 3 });
    expect(d.stage).toBe(5);
  });

  it('a close below the low without a gap is not a break', () => {
    const noGap: Row[] = AFTER.slice(0, 4).concat([[100.6, 100.7, 98.5, 98.7], [98.7, 100.4, 98.0, 98.1]], AFTER.slice(6));
    const [d] = runOrb930(day([...RANGE, ...noGap]));
    expect(d.fvg).toBeUndefined();
    expect(d.trade).toBeUndefined();
  });

  it('no engulfing → no trade; a close back above the gap cancels', () => {
    const noEngulf = AFTER.slice(0, 8).concat([[99.0, 99.2, 98.6, 98.9]]);
    expect(runOrb930(day([...RANGE, ...noEngulf]))[0]).toMatchObject({ stage: 3, status: 'dig' });
    const back = AFTER.slice(0, 7).concat([[98.4, 100.6, 98.2, 100.5]]);
    const [d] = runOrb930(day([...RANGE, ...back]));
    expect(d.status).toBe('no-trade');
    expect(d.why).toMatch(/closed back/);
  });

  it('options: the gap fully outside the range; strict engulfing; stop beyond the FVG', () => {
    expect(runOrb930(day([...RANGE, ...AFTER]), { ...ORB930_DEFAULTS, overlap: false })[0].fvg).toBeUndefined();
    // The engulfing candle opened at the dig close (99.0) = the top of its body → strict passes too.
    expect(runOrb930(day([...RANGE, ...AFTER]), { ...ORB930_DEFAULTS, strictEngulf: true })[0].trade?.entry).toBe(98);
    expect(runOrb930(day([...RANGE, ...AFTER]), { ...ORB930_DEFAULTS, stopMode: 'fvg' })[0].trade?.stop).toBe(100.2);
  });

  it('long is the mirror image; the timezone moves the range', () => {
    const [l] = runOrb930(mirror(day([...RANGE, ...AFTER])));
    expect(l.trade).toMatchObject({ dir: 1, entry: 102, stop: 100.5, target: 106.5, how: 'target' });
    // 9:30 UTC is 4:30 in New York: the New York range has not formed in these bars.
    expect(runOrb930(day([...RANGE, ...AFTER]), { ...ORB930_DEFAULTS, tz: 'America/New_York' })).toHaveLength(0);
  });

  it('range completeness by time: a missing minute keeps the day, a gap at the history start fakes nothing', () => {
    const full = day([...RANGE, ...AFTER]);
    const gap = full.filter((b) => b.t !== at(9, 32));
    expect(runOrb930(gap)[0]).toMatchObject({ day: '2026-11-24', hi: 106, lo: 99.5 });
    // History opens at 8:00, then 9:30 / 9:31: the range (to 9:35) is still forming.
    expect(runOrb930([{ t: at(8, 0), o: 102, h: 102, l: 102, c: 102 }, ...full.filter((b) => b.t >= at(9, 30) && b.t <= at(9, 31))])).toEqual([]);
  });

  it('no look-ahead: cutting the bars at any point never changes what was already decided', () => {
    const bars = day([...RANGE, ...AFTER]);
    const full = runOrb930(bars)[0];
    for (let n = 40; n <= bars.length; n++) {
      const d = runOrb930(bars.slice(0, n))[0];
      if (d?.trade && d.trade.exitI !== undefined) expect(d.trade).toEqual(full.trade);
      if (d?.fvg) expect(d.fvg).toEqual(full.fvg);
    }
  });
});
