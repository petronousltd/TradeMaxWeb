import { describe, expect, it } from 'vitest';
import { DrtBar } from '../src/indicators/drt';
import { consolidationDeviations, DEFAULT_PRED, drtLevels, drtZone, predictorStatus, runDrtPredictor } from '../src/indicators/drtPredictor';

const H4 = 4 * 3_600_000;
const T0 = Date.UTC(2026, 0, 5, 1); // a Monday, 01:00 UTC
const mk = (rows: Array<[number, number, number, number]>, t0 = T0): DrtBar[] => rows.map(([o, h, l, c], k) => ({ t: t0 + k * H4, o, h, l, c }));

// The lesson's EUR/USD 4h example: consolidation 1.16688 / 1.16188 at the top, a sell program to 1.14688.
const PRE: Array<[number, number, number, number]> = Array.from({ length: 20 }, (_, k) => {
  const base = 1.15 + (k % 2) * 0.002 + k * 0.0001;
  return [base, base + 0.004, base, base + 0.002];
});
const RISE: Array<[number, number, number, number]> = [[1.153, 1.1625, 1.153, 1.162]];
const CONS: Array<[number, number, number, number]> = [
  [1.162, 1.1655, 1.16188, 1.164],
  [1.164, 1.166, 1.163, 1.1645],
  [1.1645, 1.16688, 1.164, 1.165], // the high (an up-close candle: the bearish order block)
  [1.165, 1.1662, 1.1628, 1.1635],
  [1.1635, 1.165, 1.1625, 1.164],
  [1.1636, 1.1658, 1.163, 1.1642],
  [1.1648, 1.166, 1.1632, 1.1638],
  [1.1638, 1.1652, 1.1625, 1.163],
];
const DROP: Array<[number, number, number, number]> = [
  [1.163, 1.1632, 1.1575, 1.158],
  [1.158, 1.1585, 1.1555, 1.156],
  [1.156, 1.1565, 1.1535, 1.154],
  [1.154, 1.1545, 1.1515, 1.152],
  [1.152, 1.1525, 1.1497, 1.15],
  [1.15, 1.1505, 1.1482, 1.1488],
  [1.1488, 1.1495, 1.14688, 1.1475], // the low
  [1.1475, 1.151, 1.1472, 1.1505],
  [1.1505, 1.153, 1.1498, 1.1525],
  [1.1525, 1.1545, 1.152, 1.154],
  [1.154, 1.1558, 1.1535, 1.1552],
  [1.1552, 1.157, 1.1548, 1.1565],
];
const LESSON = mk([...PRE, ...RISE, ...CONS, ...DROP]);
const P = { ...DEFAULT_PRED, pivot: 3, intPivot: 2 };

describe('DRT Predictor — the lesson\'s numbers', () => {
  it('consolidation 1.16688 / 1.16188 (50 pips) → deviations 1.15688, 1.15188, 1.14688', () => {
    const d = consolidationDeviations(1.16688, 1.16188, -1, 3);
    expect(d[0]).toBeCloseTo(1.15688, 9);
    expect(d[1]).toBeCloseTo(1.15188, 9);
    expect(d[2]).toBeCloseTo(1.14688, 9);
    expect(consolidationDeviations(1.16688, 1.16188, 1, 1)[0]).toBeCloseTo(1.17188, 9);
  });

  it('range 1.16688 / 1.14688 → 25 DRT 1.15188, 50 DRT 1.15688, 75 DRT 1.16188', () => {
    const lv = drtLevels(1.16688, 1.14688);
    expect(lv.l25).toBeCloseTo(1.15188, 9);
    expect(lv.l50).toBeCloseTo(1.15688, 9);
    expect(lv.l75).toBeCloseTo(1.16188, 9);
    expect(drtZone(1.16328, 1.16688, 1.14688)).toEqual({ pct: expect.closeTo(82, 6), zone: 'extreme premium' });
    expect(drtZone(1.149, 1.16688, 1.14688).zone).toBe('extreme discount');
  });

  it('finds the range, the consolidation and its deviations on the bars, with the DRT confluence ★', () => {
    const r = runDrtPredictor(LESSON, P);
    expect(r.range).toMatchObject({ hi: 1.16688, lo: 1.14688, legDir: -1 });
    expect(r.cons).toMatchObject({ hi: 1.16688, lo: 1.16188, dir: -1 });
    expect(r.cons!.devs.slice(0, 3).map((d) => [Number(d.p.toFixed(5)), d.conf])).toEqual([
      [1.15688, '50 DRT'],
      [1.15188, '25 DRT'],
      [1.14688, 'DR low'],
    ]);
  });

  it('bearish order block = the highest up-close candle in the extreme premium; MT touched, no body above → respected', () => {
    const r = runDrtPredictor(LESSON, P);
    const ob = r.obs.find((o) => o.kind === 'bear')!;
    expect(ob).toMatchObject({ top: 1.16688, bot: 1.1645, status: 'respected' });
    expect(ob.mt).toBeCloseTo((1.16688 + 1.1645) / 2, 9);
    // A later body close above the MT → failed.
    const failed = runDrtPredictor(mk([...PRE, ...RISE, ...CONS.slice(0, 4), [1.164, 1.1666, 1.1638, 1.1662], ...CONS.slice(5), ...DROP]), P);
    expect(failed.obs.find((o) => o.kind === 'bear')?.status).toBe('failed');
  });
});

describe('DRT Predictor — stop-run anchoring and programs', () => {
  it('a wick through equal lows that closes back inside anchors the range to the equal lows, not the wick', () => {
    // Equal lows at 1.1500 (two swing lows), then a wick to 1.1490 that closes back above 1.1500.
    const rows: Array<[number, number, number, number]> = [
      ...PRE.slice(0, 16),
      [1.158, 1.162, 1.157, 1.161],
      [1.161, 1.166, 1.16, 1.165],
      [1.165, 1.1665, 1.158, 1.159],
      [1.159, 1.1595, 1.154, 1.155],
      [1.155, 1.1555, 1.1505, 1.1515],
      [1.1515, 1.153, 1.15, 1.1525], // swing low 1.1500
      [1.1525, 1.1555, 1.152, 1.155],
      [1.155, 1.1565, 1.1535, 1.1545],
      [1.1545, 1.155, 1.1515, 1.152],
      [1.152, 1.1528, 1.15, 1.1522], // equal low 1.1500
      [1.1522, 1.155, 1.1518, 1.1545],
      [1.1545, 1.1552, 1.153, 1.1535],
      [1.1535, 1.154, 1.149, 1.1512], // stop run: wick 1.1490, close back above
      [1.1512, 1.1545, 1.151, 1.154],
      [1.154, 1.1575, 1.1535, 1.157],
      [1.157, 1.159, 1.1565, 1.1585],
      [1.1585, 1.1598, 1.158, 1.159],
    ];
    const r = runDrtPredictor(mk(rows), P);
    expect(r.range?.wickLo).toBeCloseTo(1.149, 9);
    expect(r.range?.lo).toBeCloseTo(1.15, 9);
  });

  it('SELL program: back in the extreme premium, MT touched, down close below it → entry, stop above the OB, TP the 50 DRT', () => {
    const rows: Array<[number, number, number, number]> = [
      ...PRE,
      ...RISE,
      ...CONS,
      ...DROP,
      [1.1565, 1.159, 1.156, 1.1585],
      [1.1585, 1.161, 1.158, 1.1605],
      [1.1605, 1.163, 1.16, 1.1625],
      [1.1645, 1.166, 1.1625, 1.163], // into the OB: high above its MT, closes down below it
      [1.163, 1.1632, 1.1595, 1.16],
      [1.16, 1.1602, 1.1575, 1.158],
      [1.158, 1.1582, 1.1562, 1.1565], // reaches the 50 DRT 1.15688
      [1.1565, 1.157, 1.155, 1.1555],
      [1.1555, 1.156, 1.1545, 1.155],
      [1.155, 1.1556, 1.154, 1.1548],
    ];
    const bars = mk(rows);
    const r = runDrtPredictor(bars, P);
    // First the buy program out of the extreme discount (bullish OB at the low), then the sell program at the top.
    expect(r.signals[0]).toMatchObject({ dir: 1, how: 'target' });
    const s = r.signals.find((x) => x.dir === -1)!;
    expect(s).toMatchObject({ dir: -1, entry: 1.163, how: 'target' });
    expect(s.target).toBeCloseTo(1.15688, 9);
    expect(s.stop).toBeGreaterThan(1.16688);
    expect(s.r).toBeGreaterThan(0);
    expect(predictorStatus(r, bars.length, 10).kind).toBe('signal');
  });

  it('no look-ahead: programs found on a prefix are the same in the full run', () => {
    const rows = [...PRE, ...RISE, ...CONS, ...DROP];
    const full = runDrtPredictor(mk(rows), P);
    for (const n of [30, 40, 45]) {
      const part = runDrtPredictor(mk(rows.slice(0, n)), P);
      expect(part.signals.map((s) => [s.i, s.dir, s.entry])).toEqual(full.signals.filter((s) => s.i < n).map((s) => [s.i, s.dir, s.entry]));
    }
  });
});
