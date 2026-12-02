import { describe, expect, it } from 'vitest';
import type { AlcBar } from '../src/indicators/alchemist';
import { ICC_DEFAULTS, iccSession, runIcc, trendAt, trendSeries } from '../src/indicators/icc';
import { iccScanBars } from '../src/indicators/iccScan';

const H1 = 3_600_000;
const T0 = Date.UTC(2026, 0, 5, 13);
const mk = (rows: Array<[number, number, number, number]>, t0 = T0): AlcBar[] => rows.map(([o, h, l, c], i) => ({ t: t0 + i * H1, o, h, l, c }));

// Indication: L1 97.8 (bar 2) → H1 104.5 / body 104 (bar 5) → higher low 101.2 (bar 8) → close 105.2 > 104 (bar 10).
// Correction: close back below 104 (bar 14), low 102.3 (bar 19) holds above 101.2. Shift: the minor lower high 103.8
// (bar 17) broken on bar 20. Continuation: bar 21 breaks back above 104; halfway 105.5 (bar 22); target 107 (bar 23).
const ROWS: Array<[number, number, number, number]> = [
  [100, 100.5, 99.5, 100], [100, 100.2, 98.5, 99], [99, 99.2, 97.8, 98], [98, 100, 97.9, 99.8], [99.8, 102, 99.5, 101.8],
  [101.8, 104.5, 101.5, 104], [104, 104.2, 102.5, 102.8], [102.8, 103, 101.6, 101.9], [101.9, 102.2, 101.2, 101.6],
  [101.6, 103.5, 101.5, 103.3], [103.3, 105.5, 103.2, 105.2], [105.2, 106.8, 105, 106.5], [106.5, 107, 106, 106.2],
  [106.2, 106.3, 104.8, 105], [105, 105.1, 103.5, 103.7], [103.7, 103.75, 103.2, 103.4], [103.4, 103.6, 102.8, 103],
  [103, 103.8, 102.9, 103.6], [103.6, 103.7, 102.6, 102.7], [102.7, 102.9, 102.3, 102.5], [102.5, 103.9, 102.4, 103.85],
  [103.85, 104.6, 103.8, 104.4], [104.4, 105.7, 104.3, 105.6], [105.6, 107.2, 105.5, 107],
];
const OPEN = { structMs: H1, align: 'off' as const, london: true, newYork: true, asia: true };

describe('ICC — Indication · Correction · Continuation', () => {
  it('finds the three phases and the trade exactly as the video describes', () => {
    const r = runIcc(mk(ROWS), OPEN);
    const longs = r.setups.filter((s) => s.dir === 1);
    expect(longs.length).toBe(1);
    const s = longs[0];
    expect(s.loi).toBe(104); // body of the broken high
    expect(s.guard).toBe(101.2); // the higher low the correction must hold
    expect(s.iInd).toBe(11);
    expect(s.iCorr).toBe(14);
    expect(s.iShift).toBe(20);
    expect(s.iEntry).toBe(21);
    expect(s.entry).toBe(104);
    expect(s.target).toBe(107);
    expect(s.half).toBe(105.5);
    expect(s.stop!).toBeLessThan(102.3);
    expect(s.phase).toBe('win');
    expect(s.partialDone).toBe(true);
    const risk = 104 - s.stop!;
    expect(s.r!).toBeCloseTo((0.5 * 1.5 + 0.5 * 3) / risk, 9);
    expect(r.stats.trades).toBe(1);
  });

  it('a correction that closes below the higher low is invalidated', () => {
    const rows = ROWS.map((x) => [...x] as [number, number, number, number]);
    rows[19] = [102.7, 102.9, 100.8, 101.0];
    const s = runIcc(mk(rows), OPEN).setups.find((x) => x.dir === 1)!;
    expect(s.phase).toBe('invalidated');
    expect(s.iEntry).toBeUndefined();
  });

  it('no entry outside the allowed sessions', () => {
    const s = runIcc(mk(ROWS), { ...OPEN, london: false, newYork: false, asia: false }).setups.find((x) => x.dir === 1)!;
    expect(s.iEntry).toBeUndefined();
    expect(['correction', 'expired']).toContain(s.phase);
  });

  it('no entry inside a news blackout', () => {
    const t21 = T0 + 21 * H1;
    const s = runIcc(mk(ROWS), { ...OPEN, blackouts: [{ from: t21 - 600_000, to: t21 + 600_000 }] }).setups.find((x) => x.dir === 1)!;
    expect(s.iEntry === undefined || s.iEntry > 21).toBe(true);
  });

  it('a late break (past halfway to the target) is missed, not chased', () => {
    // News blocks bars 21–22; by bar 23 price opens at 105.6, past the 105.5 halfway point.
    const t21 = T0 + 21 * H1;
    const s = runIcc(mk(ROWS), { ...OPEN, blackouts: [{ from: t21 - 1, to: t21 + H1 + 1 }] }).setups.find((x) => x.dir === 1)!;
    expect(s.phase).toBe('missed');
    expect(s.iEntry).toBeUndefined();
  });

  it('without the small-TF confirmation the entry comes on the first break back above the LOI', () => {
    const s = runIcc(mk(ROWS), { ...OPEN, ltfConfirm: false }).setups.find((x) => x.dir === 1)!;
    expect(s.iEntry).toBe(21);
  });

  it('stop at the halfway point between the entry and the swing stop', () => {
    const a = runIcc(mk(ROWS), OPEN).setups.find((x) => x.dir === 1)!;
    const b = runIcc(mk(ROWS), { ...OPEN, stop: 'half' }).setups.find((x) => x.dir === 1)!;
    expect(b.stop!).toBeCloseTo((104 + a.stop!) / 2, 9);
  });

  it('a downtrend mirror produces a short', () => {
    const rows = ROWS.map(([o, h, l, c]) => [200 - o, 200 - l, 200 - h, 200 - c] as [number, number, number, number]);
    const s = runIcc(mk(rows), OPEN).setups.find((x) => x.dir === -1)!;
    expect(s).toBeDefined();
    expect(s.loi).toBe(96);
    expect(s.iEntry).toBe(21);
    expect(s.phase).toBe('win');
  });

  it('runs 3000 five-minute bars quickly (the chart sends up to 3000)', () => {
    let s = 3;
    const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 31 - 1);
    const bars: AlcBar[] = [];
    let p = 2000;
    for (let i = 0; i < 3000; i++) {
      const o = p;
      p += rnd() * 2 + Math.sin(i / 80);
      bars.push({ t: T0 + i * 300_000, o, h: Math.max(o, p) + Math.abs(rnd()), l: Math.min(o, p) - Math.abs(rnd()), c: p });
    }
    const t0 = performance.now();
    const r = runIcc(bars);
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(1500);
    for (const su of r.setups) if (su.iEntry !== undefined) expect(su.iEntry).toBeGreaterThan(su.iCorr!);
  });

  it('sessions in New York time (London 03:00, New York 09:30)', () => {
    expect(iccSession(Date.UTC(2026, 0, 5, 8, 30))).toBe('london'); // 03:30 EST
    expect(iccSession(Date.UTC(2026, 0, 5, 14, 29))).toBe('london'); // 09:29 EST
    expect(iccSession(Date.UTC(2026, 0, 5, 14, 30))).toBe('newYork'); // 09:30 EST
    expect(iccSession(Date.UTC(2026, 0, 6, 2, 0))).toBe('asia'); // 21:00 EST
    expect(iccSession(Date.UTC(2026, 6, 6, 13, 30))).toBe('newYork'); // 09:30 EDT
  });

  it('trend from the last two confirmed swings', () => {
    const up = { hi: [{ conf: 1, p: 10 }, { conf: 3, p: 12 }], lo: [{ conf: 2, p: 8 }, { conf: 4, p: 9 }] };
    expect(trendAt(up, 4)).toBe(1);
    expect(trendAt(up, 3)).toBe(0); // only one low known yet
    const dn = { hi: [{ conf: 1, p: 12 }, { conf: 3, p: 10 }], lo: [{ conf: 2, p: 9 }, { conf: 4, p: 8 }] };
    expect(trendAt(dn, 4)).toBe(-1);
  });
});

describe('ICC — audit fixes', () => {
  const walk = (seed: number, n = 3000): AlcBar[] => {
    let s = seed;
    const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
    const out: AlcBar[] = [];
    let px = 100;
    for (let i = 0; i < n; i++) {
      const o = px, c = o + (rnd() - 0.5) * 0.6;
      out.push({ t: Date.UTC(2026, 0, 5) + i * 300_000, o, h: Math.max(o, c) + rnd() * 0.25, l: Math.min(o, c) - rnd() * 0.25, c });
      px = c;
    }
    return out;
  };

  it('1. a new correction low after the shift cancels it: a new shift must form before the entry', () => {
    const rows = ROWS.map((x) => [...x] as [number, number, number, number]);
    rows.splice(21, 0, [103.85, 103.9, 101.4, 101.5], [101.5, 102.0, 101.3, 101.9]); // new low 101.3 (> HL 101.2) after the bar-20 shift
    const s = runIcc(mk(rows), OPEN).setups.find((x) => x.dir === 1)!;
    expect(s.iShift).toBe(23); // the old code kept the stale bar-20 shift and entered on bar 23
    expect(s.iEntry).toBeUndefined();
    expect(s.note).toBe('reward : risk 0.80 < 1'); // the fresh break (bar 24) is too close to the target now
  });

  it('2. minimum reward : risk: a continuation below it is skipped (default 1.0)', () => {
    expect(ICC_DEFAULTS.minRR).toBe(1);
    const s = runIcc(mk(ROWS), { ...OPEN, minRR: 2 }).setups.find((x) => x.dir === 1)!; // 3 / 1.84 = 1.63R
    expect(s).toMatchObject({ phase: 'missed', note: 'reward : risk 1.63 < 2' });
    expect(s.iEntry).toBeUndefined();
  });

  it('3. one setup at a time: a long and a short are never live together', () => {
    const r = runIcc(walk(7), { align: 'off', asia: true });
    expect(r.setups.length).toBeGreaterThan(5);
    const end = (x: (typeof r.setups)[number]) => x.iExit ?? Infinity;
    for (const a of r.setups) for (const z of r.setups) if (a !== z) expect(a.iInd > end(z) || z.iInd > end(a)).toBe(true); // the old code had 4 overlaps here
  });

  it('4. entry-bar dip: stopped when the order inside the bar is unknown, flagged; moved past the dip when it opened below', () => {
    const after = ROWS.map((x) => [...x] as [number, number, number, number]);
    after[21] = [103.85, 104.6, 102.0, 104.4]; // opens above the stop, dips below it, breaks the LOI
    const a = runIcc(mk(after), OPEN).setups.find((x) => x.dir === 1)!;
    expect(a).toMatchObject({ phase: 'loss', iEntry: 21, iExit: 21, dip: 'after', r: -1 });
    expect(a.note).toMatch(/counted as stopped/);
    const before = ROWS.map((x) => [...x] as [number, number, number, number]);
    before[21] = [102.0, 104.6, 101.8, 104.4]; // opens below the stop: the dip came first
    const b = runIcc(mk(before), OPEN).setups.find((x) => x.dir === 1)!;
    expect(b).toMatchObject({ phase: 'win', iEntry: 21, dip: 'before' }); // the old code booked a −1R loss here
    expect(b.stop!).toBeLessThan(101.8);
  });

  it('5. scan row: the LOI and the higher low as alert-image marks from the broken swing, the planned stop on the engine ATR', () => {
    const h = iccScanBars(mk(ROWS).slice(0, 20), OPEN); // in the correction
    const r = runIcc(mk(ROWS).slice(0, 20), OPEN);
    const t0 = r.struct[h.setup!.s2.i].t;
    expect(h.dir).toBe(1);
    expect(h.marks).toEqual([
      { price: 104, label: 'LOI', color: '#f2a93b', t: t0 },
      { price: 101.2, label: 'HL (must hold)', color: '#cfd6e4', dash: true, t: t0 },
    ]);
    expect(h.plan!.stop!).toBeCloseTo(h.setup!.corrExtreme! - ICC_DEFAULTS.stopBuf * r.atr[19], 12);
  });

  it('6. the incremental trend equals the per-bar trend', () => {
    const b = walk(11, 1500);
    const r = runIcc(b);
    const sw = { hi: [] as Array<{ conf: number; p: number }>, lo: [] as Array<{ conf: number; p: number }> };
    for (let i = 2; i < b.length - 2; i++) {
      let H = true, L = true;
      for (let j = 1; j <= 2; j++) {
        if (b[i - j].h > b[i].h || b[i + j].h >= b[i].h) H = false;
        if (b[i - j].l < b[i].l || b[i + j].l <= b[i].l) L = false;
      }
      if (H) sw.hi.push({ conf: i + 2, p: b[i].h });
      if (L) sw.lo.push({ conf: i + 2, p: b[i].l });
    }
    const ks = b.map((_, i) => i - 1);
    expect(trendSeries(sw, ks)).toEqual(ks.map((k) => trendAt(sw, k)));
    expect(r.trend.base).toEqual(ks.map((k) => trendAt(sw, k)));
  });
});
