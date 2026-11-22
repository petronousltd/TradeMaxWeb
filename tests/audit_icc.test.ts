import { describe, expect, it } from 'vitest';
import type { AlcBar } from '../src/indicators/alchemist';
import { iccSession, runIcc } from '../src/indicators/icc';

// Audit of ICC against the ROADMAP v1.42.59 spec (the video itself is not on disk).
const H1 = 3_600_000;
const T0 = Date.UTC(2026, 0, 5, 13);
const mk = (rows: Array<[number, number, number, number]>, t0 = T0): AlcBar[] => rows.map(([o, h, l, c], i) => ({ t: t0 + i * H1, o, h, l, c }));
// Same setup as tests/icc.test.ts: LOI 104 (body), higher low 101.2, correction bar 14, shift 20, entry 21, target 107.
const ROWS: Array<[number, number, number, number]> = [
  [100, 100.5, 99.5, 100], [100, 100.2, 98.5, 99], [99, 99.2, 97.8, 98], [98, 100, 97.9, 99.8], [99.8, 102, 99.5, 101.8],
  [101.8, 104.5, 101.5, 104], [104, 104.2, 102.5, 102.8], [102.8, 103, 101.6, 101.9], [101.9, 102.2, 101.2, 101.6],
  [101.6, 103.5, 101.5, 103.3], [103.3, 105.5, 103.2, 105.2], [105.2, 106.8, 105, 106.5], [106.5, 107, 106, 106.2],
  [106.2, 106.3, 104.8, 105], [105, 105.1, 103.5, 103.7], [103.7, 103.75, 103.2, 103.4], [103.4, 103.6, 102.8, 103],
  [103, 103.8, 102.9, 103.6], [103.6, 103.7, 102.6, 102.7], [102.7, 102.9, 102.3, 102.5], [102.5, 103.9, 102.4, 103.85],
  [103.85, 104.6, 103.8, 104.4], [104.4, 105.7, 104.3, 105.6], [105.6, 107.2, 105.5, 107],
];
const OPEN = { structMs: H1, align: 'off' as const, london: true, newYork: true, asia: true };
const long = (rows = ROWS, p: object = OPEN) => runIcc(mk(rows), p).setups.find((x) => x.dir === 1 && x.loi === 104)!;

describe('ICC audit (ROADMAP v1.42.59)', () => {
  it('level of interest on the body by default, on the wick when asked', () => {
    expect(long().loi).toBe(104);
    const w = runIcc(mk(ROWS), { ...OPEN, level: 'wick' }).setups.find((x) => x.dir === 1)!;
    expect(w.loi).toBe(104.5);
  });

  it('continuation entry on the break back through the level, no close needed (fill at the level)', () => {
    const s = long();
    expect(s.iEntry).toBe(21);
    expect(s.entry).toBe(104); // bar 21 opens 103.85 and trades through 104 — filled at the level
    const c = long(ROWS, { ...OPEN, entry: 'close' });
    expect(c.entry).toBe(104.4); // the close variant waits for the bar's close
  });

  it('target = the indication extreme, half off at the halfway point', () => {
    const s = long();
    expect(s.target).toBe(107);
    expect(s.half).toBe((104 + 107) / 2);
  });

  it('the correction candle itself closing through the higher low invalidates the setup', () => {
    const rows = ROWS.map((x) => [...x] as [number, number, number, number]);
    rows[14] = [105, 105.1, 100.9, 101.0]; // closes back below 104 AND below the 101.2 higher low
    rows[15] = [101.0, 103.75, 101.0, 103.4]; // closes back above the higher low next bar
    const s = long(rows);
    expect(s.iCorr).toBe(14);
    expect(s.phase).toBe('invalidated');
    expect(s.iExit).toBe(14);
    expect(s.iEntry).toBeUndefined();
  });

  it('news: a bar whose span overlaps the ±10 min window gets no entry (release 15 min into the entry bar)', () => {
    const t21 = T0 + 21 * H1;
    const news = t21 + 15 * 60_000;
    const s = long(ROWS, { ...OPEN, blackouts: [{ from: news - 600_000, to: news + 600_000 }] });
    expect(s.iEntry === undefined || s.iEntry > 21).toBe(true);
    // A window that ends exactly at the bar's open does not block it ([from, to) is half-open).
    const ok = long(ROWS, { ...OPEN, blackouts: [{ from: t21 - 1_200_000, to: t21 }] });
    expect(ok.iEntry).toBe(21);
  });

  it('sessions: London from 03:00 New York, New York from 09:30 New York; Asia off by default', () => {
    expect(iccSession(Date.UTC(2026, 0, 5, 7, 59))).toBe('asia'); // 02:59 EST
    expect(iccSession(Date.UTC(2026, 0, 5, 8, 0))).toBe('london'); // 03:00 EST
    expect(iccSession(Date.UTC(2026, 6, 6, 7, 0))).toBe('london'); // 03:00 EDT
    const s = long(ROWS, { structMs: H1, align: 'off' as const }); // defaults: London + New York only
    // Bar 21 = 05:00 New York (London) → still entered.
    expect(s.iEntry).toBe(21);
  });

  it('4H must agree (strict): no long while the 4H trend is not bullish', () => {
    const s = long(ROWS, { ...OPEN, align: 'strict' as const });
    expect(s.iEntry).toBeUndefined(); // 24 one-hour bars: the 4H has no two confirmed swings yet → trend 0
  });
});
