import { describe, expect, it } from 'vitest';
import { highBodyLevel, lowBodyLevel, MSNR_DEFAULTS, msnrActive, MsnrBar, msnrConfluence, msnrDirection, msnrDirectionAt, msnrMssSignal, msnrOutcome, msnrPlan, msnrPriceAt, msnrQmEarly, msnrQmEntry, msnrSwings, runMsnr } from '../src/indicators/msnr';

const H = 3_600_000;
const P = { ...MSNR_DEFAULTS, pivot: 2 };

/**
 * A zig-zag through `points`, `n` bars per leg: each bar opens at the previous close and closes `1/n` of the way to
 * the next point; wicks 0.1 beyond the body. A peak is then a bull candle closing AT the point followed by a bear
 * candle opening at it → its MSNR body level is exactly the point, its wick the point + 0.1.
 */
function zig(points: number[], n = 4): MsnrBar[] {
  const out: MsnrBar[] = [];
  let o = points[0];
  for (let j = 0; j + 1 < points.length; j++)
    for (let m = 0; m < n; m++) {
      const c = points[j] + ((points[j + 1] - points[j]) * (m + 1)) / n;
      out.push({ t: out.length * H, o, h: Math.max(o, c) + 0.1, l: Math.min(o, c) - 0.1, c });
      o = c;
    }
  return out;
}

describe('MSNR body levels (close / open, not the wick)', () => {
  it('swing high = max(bull close, bear open) at the peak; swing low = min(bear close, bull open); fallback = body top / bottom', () => {
    const b: MsnrBar[] = [
      { t: 0, o: 100, h: 101, l: 99, c: 100.5 },
      { t: H, o: 100.5, h: 103, l: 100, c: 102 }, // bull, closes 102
      { t: 2 * H, o: 102.2, h: 105, l: 101, c: 101.5 }, // bear, opens 102.2, wick 105
      { t: 3 * H, o: 101.5, h: 101.8, l: 99, c: 99.5 },
    ];
    expect(highBodyLevel(b, 2)).toBe(102.2);
    expect(highBodyLevel(b, 2, 'close')).toBe(102);
    expect(highBodyLevel(b, 3)).toBe(101.5); // no bull→bear pair: body top
    const lows: MsnrBar[] = [
      { t: 0, o: 105, h: 105, l: 103, c: 103.5 },
      { t: H, o: 103.5, h: 104, l: 100, c: 101 }, // bear, closes 101
      { t: 2 * H, o: 100.8, h: 103, l: 98, c: 102.5 }, // bull, opens 100.8, wick 98
    ];
    expect(lowBodyLevel(lows, 2)).toBe(100.8);
    const sw = msnrSwings(zig([100, 110, 104, 112]), 2);
    expect(sw.find((s) => s.kind === 'H')).toMatchObject({ i: 3, conf: 5, body: 110 });
    expect(sw.find((s) => s.kind === 'H')!.wick).toBeCloseTo(110.1, 9);
  });
});

describe('the 8 MSNR levels', () => {
  it('Classic A: second peak at the first peak body level → A-Level at the body (not the wick), SELL on the rejection', () => {
    const r = runMsnr(zig([100, 110, 104, 110, 103, 110, 104]), P);
    const a = r.levels.find((L) => L.type === 'A')!;
    expect(a).toMatchObject({ side: -1, price: 110, peaks: [3, 11] });
    // The third visit to 110 touches it and closes back below with a bearish body → SELL.
    expect(a.signals.some((s) => s.dir === -1 && s.kind === 'reject')).toBe(true);
  });

  it('Classic V: the mirror on lows → V-Level, BUY on the rejection', () => {
    const r = runMsnr(zig([110, 100, 106, 100, 107, 100, 106]), P);
    const v = r.levels.find((L) => L.type === 'V')!;
    expect(v).toMatchObject({ side: 1, price: 100 });
    expect(v.signals.some((s) => s.dir === 1)).toBe(true);
  });

  it('QML: high, low, higher high, close below the low (MSS) → QML at the first high body, sell on the return', () => {
    const r = runMsnr(zig([100, 110, 104, 114, 100, 110, 96]), P);
    const q = r.levels.find((L) => L.type === 'QML' && L.side === -1)!;
    expect(q.price).toBe(110);
    expect(q.qm!.mssPrice).toBeCloseTo(103.9, 9); // the broken low (wick)
    expect(q.qm!.head).toBeCloseTo(114.1, 9);
    expect(r.levels.filter((L) => L.type === 'QML' && L.side === -1)).toHaveLength(1);
    expect(q.signals.some((s) => s.dir === -1)).toBe(true);
    // Buy QML: low, high, lower low, close above the high.
    const rb = runMsnr(zig([110, 100, 106, 96, 110, 100, 114]), P);
    expect(rb.levels.find((L) => L.type === 'QML' && L.side === 1)).toMatchObject({ price: 100 });
  });

  it('QML MSS-candle entry: at the MSS close, in the QML direction, stop beyond the head (+0.15 ATR)', () => {
    const b = zig([100, 110, 104, 114, 98]);
    const r = runMsnr(b, P);
    const q = r.levels.find((L) => L.type === 'QML' && L.side === -1)!;
    const s = msnrMssSignal(q, b)!;
    expect(s).toMatchObject({ i: q.iAct, dir: -1, price: b[q.iAct].c, fresh: true });
    expect(b[q.iAct].c).toBeLessThan(q.qm!.mssPrice); // the close through the MSS line
    const pl = msnrPlan(r, b, q, s, -1, 0.15, q.qm!.head);
    expect(pl.entry).toBe(b[q.iAct].c);
    expect(pl.stop).toBeCloseTo(q.qm!.head + 0.15 * r.atr[q.iAct], 9);
    expect(pl.checks.structure).toBe(true);
    expect(msnrMssSignal(r.levels.find((L) => L.type !== 'QML')!, b)).toBeUndefined();
  });

  it('QM box early stage: forming (head in, MSS not yet) → new (MSS, price not back) → gone once price returns', () => {
    // H1 110, L1 104, head 114, pulling back to 108: the MSS (a close below 103.9) has not happened yet.
    const fb = zig([100, 110, 104, 114, 108]);
    const forming = msnrQmEarly(fb, runMsnr(fb, P), P).find((q) => q.side === -1)!;
    expect(forming).toMatchObject({ stage: 'forming', qml: 110 });
    expect(forming.mss).toBeCloseTo(103.9, 9);
    expect(forming.head).toBeCloseTo(114.1, 9);
    expect(forming.distAtr).toBeGreaterThan(0);
    // The drop closes below 103.9: confirmed, not yet back at the QML → 'new'.
    const nb = zig([100, 110, 104, 114, 98]);
    const fresh = msnrQmEarly(nb, runMsnr(nb, P), P, 10);
    expect(fresh.some((q) => q.stage === 'forming' && q.side === -1)).toBe(false);
    expect(fresh.find((q) => q.stage === 'new' && q.side === -1)).toMatchObject({ qml: 110 });
    // Price back at 110: the QML was touched → no longer early.
    const rb = zig([100, 110, 104, 114, 98, 110]);
    expect(msnrQmEarly(rb, runMsnr(rb, P), P, 30).some((q) => q.stage === 'new' && q.side === -1)).toBe(false);
    // Head exceeded before any MSS: no QM at all.
    const xb = zig([100, 110, 104, 114, 108, 116]);
    expect(msnrQmEarly(xb, runMsnr(xb, P), P).some((q) => q.side === -1 && q.head < 115)).toBe(false);
  });

  it('RBS: a close above a swing high body level, then the retest from above → BUY (retest); SBR mirrors it', () => {
    const r = runMsnr(zig([100, 106, 102, 110, 106, 112]), P);
    const rbs = r.levels.find((L) => L.type === 'RBS' && L.price === 106)!;
    expect(rbs.side).toBe(1);
    expect(rbs.signals[0]).toMatchObject({ dir: 1, kind: 'retest' });
    const s = runMsnr(zig([110, 104, 108, 100, 104, 98]), P);
    const sbr = s.levels.find((L) => L.type === 'SBR' && L.price === 104)!;
    expect(sbr.side).toBe(-1);
    expect(sbr.signals[0]).toMatchObject({ dir: -1, kind: 'retest' });
  });

  it("OCL (the guide's default): close = next open, colour change AND an impulse body ≥ 1 ATR → line at that price", () => {
    const base: MsnrBar[] = Array.from({ length: 20 }, (_, i) => ({ t: i * H, o: 100, h: 100.6, l: 99.4, c: i % 2 ? 100.3 : 99.7 }));
    const tail = (o20: number) => [
      { t: 20 * H, o: o20, h: Math.max(o20, 100) + 0.2, l: Math.min(o20, 100) - 0.2, c: 100 },
      { t: 21 * H, o: 100, h: 104, l: 99.9, c: 103.8 }, // bull impulse opening at the previous close
      { t: 22 * H, o: 103.8, h: 104, l: 103, c: 103.5 },
    ];
    // Bear → bull junction + impulse: one OCL (support).
    const o = runMsnr([...base, ...tail(100.4)], P).levels.filter((L) => L.type === 'OCL');
    expect(o).toHaveLength(1);
    expect(o[0]).toMatchObject({ price: 100, side: 1, i0: 20, iAct: 21 });
    // Bull → bull: no colour change → none by default; 'impulse' and 'either' modes take it.
    const sameColour = [...base, ...tail(99.7)];
    expect(runMsnr(sameColour, P).levels.filter((L) => L.type === 'OCL')).toHaveLength(0);
    expect(runMsnr(sameColour, { ...P, oclMode: 'impulse' }).levels.filter((L) => L.type === 'OCL')).toHaveLength(1);
    expect(runMsnr(sameColour, { ...P, oclMode: 'either' }).levels.filter((L) => L.type === 'OCL').length).toBeGreaterThanOrEqual(1);
  });

  it('Trendline: two falling body highs → the 3rd touch is a SELL, a close through it is a BREAK', () => {
    // Highs 120 and 116 four bars a leg → slope −0.5 / bar; the next rally reaches the line, then it breaks.
    const r = runMsnr(zig([100, 120, 105, 116, 100, 111.5, 103, 125]), P);
    const tl = r.levels.filter((L) => L.type === 'TL' && L.side === -1).find((L) => L.anchors![0].p === 120 && L.anchors![1].p === 116)!;
    expect(tl.slope).toBeCloseTo(-0.5, 9);
    expect(msnrPriceAt(tl, 19)).toBeCloseTo(120 - 0.5 * 16, 9);
    expect(tl.signals.find((s) => s.kind === 'touch3')).toMatchObject({ dir: -1 });
    expect(tl.state).toBe('broken');
    expect(tl.signals.find((s) => s.kind === 'break')).toMatchObject({ dir: 1 });
  });

  it('CE W 50%: a sweep of the last swing low with a long wick, closing back above → line at the exact wick 50 %', () => {
    const b = zig([110, 100, 108], 4);
    b.push({ t: b.length * H, o: 104, h: 104.5, l: 99, c: 104.6 }); // sweeps 99.9, closes back above, wick 5 ≥ 1.5 × 0.6
    b.push({ t: b.length * H, o: 104.6, h: 105, l: 104, c: 104.8 });
    const ce = runMsnr(b, P).levels.find((L) => L.type === 'CE')!;
    expect(ce).toMatchObject({ side: 1, price: (104 + 99) / 2 });
    expect(ce.swept).toBeCloseTo(99.9, 9);
  });
});

describe('MSNR lifecycle and confluence', () => {
  it('fresh → tested on the first touch → broken on a body close through it', () => {
    const r = runMsnr(zig([100, 106, 102, 110, 106, 112, 104, 100]), P);
    const rbs = r.levels.find((L) => L.type === 'RBS' && L.price === 106)!;
    expect(rbs.touches.length).toBeGreaterThan(0);
    expect(rbs.state).toBe('broken');
    expect(rbs.iBroken).toBeGreaterThan(rbs.touches[0]);
    expect(msnrActive(r.levels).includes(rbs)).toBe(false);
  });

  it('confluence groups two or more TYPES within the tolerance', () => {
    const r = runMsnr(zig([100, 110, 104, 110, 103, 112, 106, 115]), P);
    const act = msnrActive(r.levels, 10);
    const groups = msnrConfluence(act, 20, 0.5);
    for (const g of groups) {
      expect(new Set(g.types).size).toBeGreaterThanOrEqual(2);
      for (const L of g.levels) expect(Math.abs(msnrPriceAt(L, 20) - g.price)).toBeLessThanOrEqual(0.5);
    }
  });
});

describe("the guide's A+ checklist, trade plan and exits", () => {
  it('signals carry fresh / confluence; the first RBS retest sets retestI; flips need only a close (flipTol 0)', () => {
    const r = runMsnr(zig([100, 106, 102, 110, 106, 112]), P);
    const rbs = r.levels.find((L) => L.type === 'RBS' && L.price === 106)!;
    expect(rbs.retestI).toBe(rbs.signals[0].i);
    expect(rbs.signals[0]).toMatchObject({ kind: 'retest', fresh: true });
    expect(Array.isArray(rbs.signals[0].conf)).toBe(true);
  });

  it('plan: entry = signal close, stop beyond the wick + 0.15 ATR, TP1 = nearer of next level / 2R, score = checks passed', () => {
    const b = zig([100, 106, 102, 110, 106, 112]);
    const r = runMsnr(b, P);
    const rbs = r.levels.find((L) => L.type === 'RBS' && L.price === 106)!;
    const s = rbs.signals[0];
    const pl = msnrPlan(r, b, rbs, s, 1);
    expect(pl.entry).toBe(b[s.i].c);
    expect(pl.stop).toBeCloseTo(b[s.i].l - 0.15 * r.atr[s.i], 9);
    expect((pl.tp1 - pl.entry) / pl.risk).toBeLessThanOrEqual(2 + 1e-9);
    expect(pl.tp2).toBeGreaterThan(pl.tp1);
    expect(pl.checks).toMatchObject({ fresh: true, htf: true, reject: true, structure: true });
    expect(pl.score).toBe(Object.values(pl.checks).filter(Boolean).length);
    // Against the higher-timeframe direction: one point less.
    expect(msnrPlan(r, b, rbs, s, -1).score).toBe(pl.score - 1);
  });

  it('exits: stop = −1R; TP1 half + break-even; TP1 then TP2; time stop at the close', () => {
    const bars: MsnrBar[] = [{ t: 0, o: 100, h: 100.5, l: 99.5, c: 100 }];
    const plan = { dir: 1 as const, entry: 100, stop: 99, risk: 1, tp1: 102, tp2: 103.5, roomR: 2, checks: {} as never, score: 0 };
    const run = (path: Array<[number, number, number]>) =>
      msnrOutcome(plan, [...bars, ...path.map(([h, l, c], k) => ({ t: (k + 1) * H, o: 100, h, l, c }))], 0, 20);
    expect(run([[100.5, 98.5, 99]])).toMatchObject({ r: -1, how: 'sl' });
    expect(run([[102.2, 100.1, 102], [101, 99.8, 100]])).toMatchObject({ r: 1, how: 'be' }); // 0.5 × 2R + 0.5 × 0
    expect(run([[102.2, 100.1, 102], [103.6, 101.5, 103.4]])).toMatchObject({ r: 0.5 * 2 + 0.5 * 3.5, how: 'tp2' });
    const flat = Array.from({ length: 20 }, () => [100.6, 99.6, 100.4] as [number, number, number]);
    expect(run(flat)).toMatchObject({ how: 'time' });
    expect(run(flat).r).toBeCloseTo(0.4, 9);
  });

  it('higher-timeframe direction = the newest QML / RBS / SBR event, read only from closed HTF candles', () => {
    const b = zig([100, 106, 102, 110, 106, 112]);
    const r = runMsnr(b, P);
    const firstRbs = r.levels.filter((L) => L.type === 'RBS').sort((x, y) => x.iAct - y.iAct)[0];
    expect(msnrDirection(r, firstRbs.iAct)).toBe(1);
    expect(msnrDirection(r, firstRbs.iAct - 1)).not.toBe(1);
    expect(msnrDirectionAt(r, b, H, b[firstRbs.iAct].t + H)).toBe(1);
    expect(msnrDirectionAt(r, b, H, b[firstRbs.iAct].t + H - 1)).not.toBe(1);
  });
});

describe('MSNR QM entry modes (retest + rejection / market at the MSS close / both)', () => {
  // A sell QM: head 114, QML 110, MSS candle closes at 100 (index 0 here); ATR 1 → stop 114.15, TP2 = 100 − 3.5 × 14.15.
  const q = { side: -1 as const, qml: 110, head: 114, mssI: 0 };
  const bar = (o: number, h: number, l: number, c: number, t = 0) => ({ t, o, h, l, c });
  const mss = bar(104, 104.5, 99.5, 100);
  const runaway = [mss, bar(100, 101, 80, 81), bar(81, 82, 50, 51)];
  const pullback = [mss, bar(100, 105, 99, 104), bar(110, 110.5, 107.5, 108), bar(108, 108.5, 50, 51)];
  it('runaway: the MSS entry wins 3.5R, the retest misses it, both is in with half', () => {
    const m = msnrQmEntry(runaway, q, 1, 'mss')!;
    expect(m.stop).toBeCloseTo(114.15, 9);
    expect(m).toMatchObject({ state: 'tp2', tp1Hit: true });
    expect(m.r).toBeCloseTo(3.5, 9);
    expect(msnrQmEntry(runaway, q, 1, 'retest')).toMatchObject({ state: 'missed' });
    const both = msnrQmEntry(runaway, q, 1, 'both')!;
    expect(both.state).toBe('tp2');
    expect(both.legs[1].fillI).toBeUndefined();
    expect(both.r!).toBeGreaterThan(2.5);
    expect(both.r!).toBeLessThan(3.5);
  });
  it('pullback: the retest fills at the rejection close, both adds at the QML and improves the average', () => {
    const r = msnrQmEntry(pullback, q, 1, 'retest')!;
    expect(r.legs[0]).toMatchObject({ fillI: 2, entry: 108 });
    expect(r.state).toBe('tp2');
    const both = msnrQmEntry(pullback, q, 1, 'both')!;
    expect(both.legs[1]).toMatchObject({ fillI: 2, entry: 110 });
    expect(both.avg).toBeCloseTo(105, 9);
    expect(both.rr).toBeGreaterThan(msnrQmEntry(pullback, q, 1, 'mss')!.rr);
  });
  it('the head taken out: stop for the MSS entry, invalid for a retest that never filled', () => {
    const up = [mss, bar(100, 115, 99, 114.5)];
    expect(msnrQmEntry(up, q, 1, 'mss')).toMatchObject({ state: 'sl' });
    expect(msnrQmEntry(up, q, 1, 'mss')!.r).toBeCloseTo(-1, 9);
    // The candle runs through the QML to the stop: no rejection close, so the retest never filled.
    expect(msnrQmEntry(up, q, 1, 'retest')).toMatchObject({ state: 'invalid' });
  });
});
