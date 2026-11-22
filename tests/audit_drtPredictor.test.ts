/**
 * Audit of the DRT Predictor against Pack 9 (Ali Khan, "The Market Is Predictable Once You See This…",
 * PROMPT_DRT_Predictor.md + TRANSCRIPT_DRT.txt + reference frames 01–15). The lesson's worked numbers as unit tests.
 */
import { describe, expect, it } from 'vitest';
import { DrtBar } from '../src/indicators/drt';
import { consolidationDeviations, DEFAULT_PRED, drtLevels, drtZone, runDrtPredictor } from '../src/indicators/drtPredictor';
import { BarLike } from '../src/drawing/geometry';
import { makeObj } from '../src/drawing/model';
import { primitives, PrimCtx, Proj } from '../src/drawing/primitives';

const PIP = 0.0001;
const H4 = 4 * 3_600_000;
const T0 = Date.UTC(2026, 0, 5, 1); // a Monday, 01:00 UTC
type Row = [number, number, number, number];
const mk = (rows: Row[]): DrtBar[] => rows.map(([o, h, l, c], k) => ({ t: T0 + k * H4, o, h, l, c }));

// EUR/USD 4h shaped like frames 01–03: base, consolidation 1.16688 / 1.16188 holding the DR high, sell program to 1.14688.
const PRE: Row[] = Array.from({ length: 20 }, (_, k) => {
  const base = 1.15 + (k % 2) * 0.002 + k * 0.0001;
  return [base, base + 0.004, base, base + 0.002];
});
const RISE: Row[] = [[1.153, 1.1625, 1.153, 1.162]];
const CONS: Row[] = [
  [1.162, 1.1655, 1.16188, 1.164],
  [1.164, 1.166, 1.163, 1.1645],
  [1.1645, 1.16688, 1.164, 1.165], // DR high, highest up-close candle
  [1.165, 1.1662, 1.1628, 1.1635],
  [1.1635, 1.165, 1.1625, 1.164],
  [1.1636, 1.1658, 1.163, 1.1642],
  [1.1648, 1.166, 1.1632, 1.1638],
  [1.1638, 1.1652, 1.1625, 1.163],
];
const DROP: Row[] = [
  [1.163, 1.1632, 1.1575, 1.158],
  [1.158, 1.1585, 1.1555, 1.156],
  [1.156, 1.1565, 1.1535, 1.154],
  [1.154, 1.1545, 1.1515, 1.152],
  [1.152, 1.1525, 1.1497, 1.15],
  [1.15, 1.1505, 1.1482, 1.1488],
  [1.1488, 1.1495, 1.14688, 1.1475], // DR low
  [1.1475, 1.151, 1.1472, 1.1505],
  [1.1505, 1.153, 1.1498, 1.1525],
  [1.1525, 1.1545, 1.152, 1.154],
  [1.154, 1.1558, 1.1535, 1.1552],
  [1.1552, 1.157, 1.1548, 1.1565],
];
const P = { ...DEFAULT_PRED, pivot: 3, intPivot: 2 };
const LESSON = runDrtPredictor(mk([...PRE, ...RISE, ...CONS, ...DROP]), P);

describe('Pack 9 audit — defaults (PROMPT §2.1, §2.2, §2.5, §2.6, §2.7)', () => {
  it('pivot 10, internal pivot 3, consolidation 6–20 bars ≤ 1.5 × ATR(14), 4 deviations, FVG min 0.1 ATR, 09:00', () => {
    expect(DEFAULT_PRED).toMatchObject({ pivot: 10, intPivot: 3, consMin: 6, consMax: 20, consK: 1.5, devs: 4, fvgMinAtr: 0.1, stopRun: true, nineMin: 540 });
  });
});

describe("Pack 9 audit — the lesson's worked numbers", () => {
  it('consolidation 1.16688 / 1.16188 is exactly 50 pips', () => {
    expect((1.16688 - 1.16188) / PIP).toBeCloseTo(50, 6);
  });

  it('−1 / −2 / −3 SD = 1.15688 / 1.15188 / 1.14688; the real low 1.14686 is two pipettes (0.2 pip) from −3 SD', () => {
    const d = consolidationDeviations(1.16688, 1.16188, -1, 4);
    expect(d.map((x) => Number(x.toFixed(5)))).toEqual([1.15688, 1.15188, 1.14688, 1.14188]);
    expect(Math.abs(d[2] - 1.14686) / PIP).toBeCloseTo(0.2, 6);
  });

  it('buy programs mirror upward: +1 / +2 / +3 SD above the consolidation high', () => {
    expect(consolidationDeviations(1.16688, 1.16188, 1, 3).map((x) => Number(x.toFixed(5)))).toEqual([1.17188, 1.17688, 1.18188]);
  });

  it('range 1.16688 / 1.14688 → 25 DRT 1.15188, 50 DRT 1.15688, 75 DRT 1.16188 (eighths 12.5 … 87.5)', () => {
    const lv = drtLevels(1.16688, 1.14688);
    expect([lv.l25, lv.l50, lv.l75].map((x) => Number(x.toFixed(5)))).toEqual([1.15188, 1.15688, 1.16188]);
    expect(lv.eighths.map((x) => Number(x.toFixed(5)))).toEqual([1.14938, 1.15438, 1.15938, 1.16438]);
  });

  it('the deviations coincide with the DRT grades (−1 = 50 DRT, −2 = 25 DRT, −3 = DR low) and the 75 DRT is the consolidation low', () => {
    const lv = drtLevels(1.16688, 1.14688);
    const d = consolidationDeviations(1.16688, 1.16188, -1, 3);
    expect(d[0]).toBeCloseTo(lv.l50, 9);
    expect(d[1]).toBeCloseTo(lv.l25, 9);
    expect(d[2]).toBeCloseTo(lv.lo, 9);
    expect(lv.l75).toBeCloseTo(1.16188, 9);
  });

  it('zones: 75 → high extreme premium, 50 → 75 premium, 25 → 50 discount, low → 25 extreme discount; "Price at 82%"', () => {
    const z = (p: number) => drtZone(p, 1.16688, 1.14688).zone;
    expect(z(1.165)).toBe('extreme premium');
    expect(z(1.16)).toBe('premium');
    expect(z(1.154)).toBe('discount');
    expect(z(1.15)).toBe('extreme discount');
    expect(drtZone(1.16328, 1.16688, 1.14688).pct).toBeCloseTo(82, 6);
  });
});

describe('Pack 9 audit — detector on lesson-shaped bars', () => {
  it('dealing range = highest high / lowest low of the leg; the high came first (sell program)', () => {
    expect(LESSON.range).toMatchObject({ hi: 1.16688, lo: 1.14688, legDir: -1 });
  });

  it('finds the 50-pip initial consolidation holding the DR high and projects 4 deviations below it with ★ confluence', () => {
    const c = LESSON.cons!;
    expect(c).toMatchObject({ hi: 1.16688, lo: 1.16188, dir: -1 });
    expect((c.hi - c.lo) / PIP).toBeCloseTo(50, 6);
    expect(c.devs.map((d) => [Number(d.p.toFixed(5)), d.conf])).toEqual([
      [1.15688, '50 DRT'],
      [1.15188, '25 DRT'],
      [1.14688, 'DR low'],
      [1.14188, undefined],
    ]);
  });

  it('bearish OB = highest up-close candle in the extreme premium, boxed open → high, MT = 50 %; touched, no body above → respected', () => {
    const ob = LESSON.obs.find((o) => o.kind === 'bear')!;
    expect(ob).toMatchObject({ top: 1.16688, bot: 1.1645, status: 'respected' });
    expect(ob.mt).toBeCloseTo((1.16688 + 1.1645) / 2, 9);
  });

  it('a body close above the bearish MT → failed', () => {
    const r = runDrtPredictor(mk([...PRE, ...RISE, ...CONS.slice(0, 4), [1.164, 1.1666, 1.1638, 1.1662], ...CONS.slice(5), ...DROP]), P);
    expect(r.obs.find((o) => o.kind === 'bear')?.status).toBe('failed');
  });

  it('bullish OB = consecutive down-close candles in the extreme discount merged, boxed low → open, MT = 50 %', () => {
    const ob = LESSON.obs.find((o) => o.kind === 'bull')!;
    expect(ob.i1 - ob.i0).toBeGreaterThanOrEqual(1); // "two consecutive down-close candles" merged
    expect(ob.bot).toBeCloseTo(1.14688, 9);
    expect(ob.top).toBeCloseTo(1.152, 9);
    expect(ob.bot).toBeLessThanOrEqual(drtLevels(1.16688, 1.14688).l25); // trades in the extreme discount
    expect(ob.mt).toBeCloseTo((ob.top + ob.bot) / 2, 9);
  });

  it('sell-side imbalance = high[0] < low[2] with CE at 50 %; balanced once price delivers through the CE', () => {
    // Bars 28–30: low[28] = 1.1625, high[30] = 1.1585 → gap 1.1625 / 1.1585, CE 1.1605 (never revisited).
    const f = LESSON.fvgs.find((x) => x.dir === -1 && x.i === 29)!;
    expect(f).toMatchObject({ top: 1.1625, bot: 1.1585, balanced: false });
    expect(f.ce).toBeCloseTo(1.1605, 9);
    for (const g of LESSON.fvgs) expect(g.ce).toBeCloseTo((g.top + g.bot) / 2, 12);
    // A lower gap traded back through on the rally → balanced.
    expect(LESSON.fvgs.find((x) => x.dir === -1 && x.i === 33)?.balanced).toBe(true);
  });

  it('buy-side imbalance = low[0] > high[2]', () => {
    const f = LESSON.fvgs.find((x) => x.dir === 1 && x.i === 37)!;
    expect(f).toMatchObject({ top: 1.152, bot: 1.151 }); // low[38] 1.152 > high[36] 1.151
  });

  it('stop run through equal lows anchors the range to the equal-lows price, not the wick', () => {
    const rows: Row[] = [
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
      [1.1535, 1.154, 1.149, 1.1512], // wick to 1.1490, closes back above
      [1.1512, 1.1545, 1.151, 1.154],
      [1.154, 1.1575, 1.1535, 1.157],
      [1.157, 1.159, 1.1565, 1.1585],
      [1.1585, 1.1598, 1.158, 1.159],
    ];
    const r = runDrtPredictor(mk(rows), P);
    expect(r.range?.wickLo).toBeCloseTo(1.149, 9);
    expect(r.range?.lo).toBeCloseTo(1.15, 9);
  });
});

describe('Pack 9 audit — DRT Predictor fib colours (PROMPT §2.1, §2.2)', () => {
  const proj: Proj = { plotRight: 1000, priceBottom: 500, tsToX: (t) => t / 1000, xToTs: (x) => x * 1000, pToY: (p) => 500 - p, yToP: (y) => 500 - y };
  const MS = 10_000;
  const base: BarLike[] = Array.from({ length: 30 }, (_, i) => ({ start: i * MS, open: 109.5, high: i === 25 ? 110 : 109.9, low: 109, close: 109.6, volume: 1 }));
  const drop: BarLike[] = Array.from({ length: 10 }, (_, k) => {
    const c = 108 - k * 2;
    return { start: (30 + k) * MS, open: c + 1.5, high: c + 1.8, low: k === 9 ? 90 : c - 0.4, close: c, volume: 1 };
  });
  const ctx: PrimCtx = { bars: [...base, ...drop], barMs: MS };
  const prims = primitives(makeObj('drtpredfib', [{ t: 25 * MS, p: 110 }, { t: 39 * MS, p: 90 }]), proj, ctx) as unknown as Array<Record<string, unknown>>;

  it('consolidation box and deviation lines are blue #2962ff (box at 60 % transparency)', () => {
    const box = prims.find((x) => x.k === 'poly' && x.c === '#2962ff' && x.dash === 'dash');
    expect(box).toMatchObject({ fill: '#2962ff', fillAlpha: 0.4 });
    for (const p of [108, 107, 106, 105]) expect(prims.some((x) => x.k === 'seg' && x.y0 === proj.pToY(p) && x.c === '#2962ff')).toBe(true);
  });

  it('50 DRT red #f23645, 25 / 75 DRT orange #ff9800', () => {
    const at = (p: number) => prims.find((x) => x.k === 'seg' && x.y0 === proj.pToY(p) && x.y1 === proj.pToY(p) && x.c !== '#2962ff');
    expect(at(100)?.c).toBe('#f23645');
    expect(at(95)?.c).toBe('#ff9800');
    expect(at(105)?.c).toBe('#ff9800');
  });
});
