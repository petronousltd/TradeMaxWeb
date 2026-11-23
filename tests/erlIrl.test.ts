import { describe, expect, it } from 'vitest';
import { EI_DEFAULTS, EiBar, eiContext, eiHtf, eiSimulate, EiSignal, runErlIrl } from '../src/indicators/erlIrl';

// Scaled-down timeframes: 1-minute chart bars, 8-minute "liquidity" candles.
const MIN = 60_000;
const HTF = 8 * MIN;
const T0 = Date.UTC(2026, 10, 16, 0, 0);
type C = [number, number, number, number];

function expandHtf(cs: C[]): EiBar[] {
  const out: EiBar[] = [];
  cs.forEach(([o, h, l, c]) => {
    const p = c >= o ? [o, l, h, c] : [o, h, l, c];
    for (let k = 0; k < 3; k++) out.push({ t: T0 + out.length * MIN, o: p[k], h: Math.max(p[k], p[k + 1]), l: Math.min(p[k], p[k + 1]), c: p[k + 1] });
    for (let k = 0; k < 5; k++) out.push({ t: T0 + out.length * MIN, o: c, h: c, l: c, c });
  });
  return out;
}
const more = (bars: EiBar[], rows: C[]): EiBar[] => [...bars, ...rows.map(([o, h, l, c], k) => ({ t: T0 + (bars.length + k) * MIN, o, h, l, c }))];
const P = { htf: HTF, htfPivot: 2, fvgMinAtr: 0.2, lookbackHtf: 2 };

// Up move with a bullish FVG 101–102.6 (j3), a swing high 107.2 (j5, confirmed at j7), a bearish FVG 105–105.8 (j7),
// then j8 retraces into the bullish FVG (low 102.0) and closes 102.9.
const UP: C[] = [
  [100, 100.8, 99.6, 100.4],
  [100.4, 101, 100, 100.8],
  [100.8, 103, 100.6, 102.8],
  [102.8, 106, 102.6, 105.8],
  [105.8, 107, 105.4, 106.6],
  [106.6, 107.2, 105.8, 106],
  [106, 106.5, 104.5, 104.8],
  [104.8, 105, 103, 103.2],
  [103.2, 103.4, 102.0, 102.9],
];
const I_SIG = 8 * 8 + 7; // the last bar of j8
const RALLY: C[] = [
  [102.9, 103.5, 102.8, 103.4],
  [103.4, 104.1, 103.3, 104.0],
  [104.0, 104.6, 103.9, 104.5],
  [104.5, 105.1, 104.4, 105.0],
];
const sig = (over: Partial<EiSignal> = {}): EiSignal => ({ key: 'k', dir: 1, i: I_SIG, entry: 102.9, stop: 101.8, target: 104, limit: false, ...over });

describe('ERL/IRL layer: the liquidity map', () => {
  it('swings, fair value gaps and the last known candle per bar', () => {
    const bars = expandHtf(UP);
    const m = eiHtf(bars, HTF, P);
    expect(m.H).toHaveLength(9);
    expect(m.swings.filter((s) => s.kind === 'high').map((s) => [s.price, s.jConf])).toEqual([[107.2, 7]]);
    // Also a bullish 103–105.4 (j4, later filled) and a bearish 103.4–104.5 made by the retrace candle j8 itself.
    expect(m.fvgs.map((f) => [f.dir, f.bot, f.top, f.j])).toEqual([
      [1, 101, 102.6, 3],
      [1, 103, 105.4, 4],
      [-1, 105, 105.8, 7],
      [-1, 103.4, 104.5, 8],
    ]);
    expect(m.known[6]).toBe(-1);
    expect(m.known[7]).toBe(0);
    expect(m.known[I_SIG]).toBe(8);
  });
});

describe('ERL/IRL layer: context, grade and draw', () => {
  it('a buy at an unmitigated bullish IRL is graded A; the ERL target is capped at an opposing IRL in the way', () => {
    const bars = expandHtf(UP);
    const c = eiContext(bars, eiHtf(bars, HTF, P), sig(), P);
    expect(c.grade).toBe('A');
    expect(c.atIrl).toMatchObject({ bot: 101, top: 102.6 });
    expect(c.tookErl).toBeUndefined();
    expect(c.biasAligned).toBe(false);
    expect(c.draw).toEqual({ price: 103.4, kind: 'irl' }); // the nearest opposing IRL, before the ERL 107.2
    expect(c.conflict).toBe(true);
    expect(c.why[0]).toBe('At the bullish IRL 101–102.6');
  });

  it('a sell there has no context', () => {
    const bars = expandHtf(UP);
    const c = eiContext(bars, eiHtf(bars, HTF, P), sig({ dir: -1, stop: 104, target: 101 }), P);
    expect(c.grade).toBe('—');
    expect(c.draw).toBeUndefined();
  });

  it('a sweep of a confirmed swing low that closes back above is an ERL sweep (A)', () => {
    const cs: C[] = [
      [105, 105.5, 104.5, 105],
      [105, 105.2, 103.5, 103.8],
      [103.8, 104, 102, 102.5], // swing low 102 (confirmed at k4)
      [102.5, 104, 102.3, 103.8],
      [103.8, 104.5, 103.5, 104.2],
      [104.2, 104.4, 103, 103.2],
    ];
    const bars = more(expandHtf(cs), [
      [103.2, 103.3, 101.5, 101.8],
      [101.8, 102.6, 101.7, 102.4],
    ]);
    const i = bars.length - 1;
    const c = eiContext(bars, eiHtf(bars, HTF, P), { dir: 1, i, entry: 102.4, target: 104 }, P);
    expect(c.tookErl).toMatchObject({ price: 102, kind: 'low' });
    expect(c.grade).toBe('A');
    expect(c.why[0]).toBe('Swept the swing low (ERL) 102 and closed back');
  });

  it('no look-ahead: the context of a signal is the same with or without the later bars', () => {
    const full = more(expandHtf(UP), RALLY);
    const a = eiContext(full, eiHtf(full, HTF, P), sig(), P);
    const cut = full.slice(0, I_SIG + 1);
    const b = eiContext(cut, eiHtf(cut, HTF, P), sig(), P);
    expect(a).toEqual(b);
  });
});

describe('ERL/IRL layer: simulation and the two versions', () => {
  it('both versions with the same rules; the conservative IRL target is used only when it pays the minimum R', () => {
    const bars = more(expandHtf(UP), RALLY);
    const r = runErlIrl(bars, [sig()], MIN, P);
    const x = r.items[0];
    expect(x.orig).toMatchObject({ status: 'closed', how: 'tp', iFill: I_SIG, iExit: I_SIG + 2 });
    expect(x.orig.r).toBeCloseTo(1);
    // The IRL 103.4 is only 0.45R away (< minRR 1): the ERL/IRL version keeps the original target.
    expect(x.next).toMatchObject({ status: 'closed', how: 'tp', target: 104, iExit: I_SIG + 2 });
    expect(r.stats).toMatchObject({ signals: 1, a: 1, aPlus: 0, none: 0 });
    const low = runErlIrl(bars, [sig()], MIN, { ...P, targetMode: 'draw', minRR: 0.4 }).items[0].next!;
    expect(low).toMatchObject({ status: 'closed', how: 'tp', target: 103.4, iExit: I_SIG + 1 });
    expect(low.r).toBeCloseTo(0.5 / 1.1);
  });

  it('the grade filter, filter only by default, and the minimum R for the liquidity target', () => {
    expect(EI_DEFAULTS.targetMode).toBe('orig');
    const bars = more(expandHtf(UP), RALLY);
    const plain = sig({ key: 'p', i: 20, entry: bars[20].c, stop: bars[20].c - 1, target: bars[20].c + 2 });
    const r = runErlIrl(bars, [plain, sig()], MIN, P);
    expect(r.items[0].ctx.grade).toBe('—');
    expect(r.items[0].next).toBeUndefined();
    expect(runErlIrl(bars, [plain], MIN, { ...P, minGrade: 'all' }).items[0].next).toBeDefined();
    expect(runErlIrl(bars, [sig()], MIN, { ...P, minGrade: 'A+' }).items[0].next).toBeUndefined();
    expect(runErlIrl(bars, [sig()], MIN, { ...P, targetMode: 'orig' }).items[0].next?.target).toBe(104);
    expect(runErlIrl(bars, [sig()], MIN, { ...P, targetMode: 'draw', minRR: 3 }).items[0].next?.target).toBe(104); // the IRL is only 0.45R away
    expect(runErlIrl(bars, [sig()], MIN, { ...P, targetMode: 'draw', minRR: 0.4 }).items[0].next?.target).toBe(103.4);
  });

  it('limit fills, a target first is a miss, a bar touching the stop and the target is a loss', () => {
    const rows: C[] = [
      [103, 103.2, 102.8, 103.1],
      [103.1, 103.2, 102.4, 102.6], // trades through the buy limit 102.5 → filled
      [102.6, 104.2, 101.0, 104.0], // touches the stop 101.5 and the target 104 → the stop
    ];
    const bars = more(expandHtf(UP), rows);
    const base = bars.length - 4;
    const s = sig({ i: base, entry: 102.5, stop: 101.5, target: 104, limit: true });
    expect(eiSimulate(bars, s, 104, { entryBars: 10, maxHold: 100 })).toMatchObject({ status: 'closed', iFill: base + 2, iExit: base + 3, how: 'sl', r: -1 });
    const miss = more(expandHtf(UP), [[103, 104.5, 102.9, 104.4]]);
    expect(eiSimulate(miss, sig({ i: miss.length - 2, entry: 102.5, stop: 101.5, limit: true }), 104, { entryBars: 10, maxHold: 100 }).status).toBe('missed');
    expect(eiSimulate(bars, sig({ entry: 102.9, stop: 103.5 }), 104, { entryBars: 10, maxHold: 100 }).status).toBe('invalid');
  });
});
