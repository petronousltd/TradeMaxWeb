import { describe, expect, it } from 'vitest';
import { APA_DEFAULTS, apaAols, apaHigherTf, apaLes, runApa } from '../src/indicators/apa';
import { CE_DEFAULTS, CeBar, ceAtr, runConfEntry } from '../src/indicators/confEntry';

const H = 900_000;
function run(out: CeBar[], from: number, to: number, n: number): void {
  let o = out.length ? out[out.length - 1].c : from;
  for (let m = 0; m < n; m++) {
    const c = from + ((to - from) * (m + 1)) / n;
    out.push({ t: out.length * H, o, h: Math.max(o, c) + 0.1, l: Math.min(o, c) - 0.1, c });
    o = c;
  }
}
const bar = (out: CeBar[], o: number, h: number, l: number, c: number) => out.push({ t: out.length * H, o, h, l, c });
const flat = (out: CeBar[], n: number, p = 104) => {
  for (let k = 0; k < n; k++) bar(out, p, p + 0.3, p - 0.3, p + (k % 2 ? 0.1 : -0.1));
};
const mirror = (b: CeBar[]) => b.map((x) => ({ t: x.t, o: 200 - x.o, h: 200 - x.l, l: 200 - x.h, c: 200 - x.c }));
const P = { ...CE_DEFAULTS, pivot: 2 };

describe('APA areas of liquidity (types 1–3) and consumption', () => {
  const pair = (c1: [number, number, number, number], c2: [number, number, number, number]) => {
    const b: CeBar[] = [];
    flat(b, 20);
    bar(b, ...c1);
    bar(b, ...c2);
    return b;
  };
  it("type 2: bearish then bullish, candle 2 sweeps the low and closes above candle 1's high", () => {
    const b = pair([105, 105.2, 102.8, 103], [103, 105.8, 102, 105.6]);
    const a = apaAols(b, ceAtr(b)).pop()!;
    expect(a).toMatchObject({ type: 'T2', dir: 1, top: 105, bot: 102, validation: 105.2, invalidation: 102, state: 'fresh' });
  });
  it('type 1: two bullish candles, the sweep and the engulfing close; type 3: no sweep', () => {
    const t1 = pair([103, 105.2, 102.8, 105], [105, 105.8, 102.5, 105.6]);
    expect(apaAols(t1, ceAtr(t1)).pop()).toMatchObject({ type: 'T1', dir: 1 });
    const t3 = pair([105, 105.2, 102.8, 103], [103, 105.6, 102.9, 105.5]);
    expect(apaAols(t3, ceAtr(t3)).pop()).toMatchObject({ type: 'T3', dir: 1, bot: 102.8 });
    // Not engulfing (closes below candle 1's high): no AOL.
    const no = pair([105, 105.2, 102.8, 103], [103, 105.1, 102, 105]);
    expect(apaAols(no, ceAtr(no)).filter((a) => a.i === no.length - 1)).toHaveLength(0);
  });
  it('the bearish mirror is a supply AOL', () => {
    const b = mirror(pair([105, 105.2, 102.8, 103], [103, 105.8, 102, 105.6]));
    expect(apaAols(b, ceAtr(b)).pop()).toMatchObject({ type: 'T2', dir: -1, top: 98, bot: 95 });
  });
  it('tapped when price trades into it, consumed at 50 %, invalid on a close beyond the sweep', () => {
    const b = pair([105, 105.2, 102.8, 103], [103, 105.8, 102, 105.6]);
    bar(b, 105.6, 106, 105.2, 105.8);
    bar(b, 105.8, 105.9, 104.6, 105); // into the zone (top 105): tapped
    let a = apaAols(b, ceAtr(b)).find((x) => x.i === 21)!;
    expect(a.state).toBe('tapped');
    bar(b, 105, 105.1, 103.4, 104); // 50 % = 103.5: consumed
    a = apaAols(b, ceAtr(b)).find((x) => x.i === 21)!;
    expect(a.state).toBe('consumed');
    bar(b, 104, 104.1, 101.5, 101.8); // closes below 102: invalid
    a = apaAols(b, ceAtr(b)).find((x) => x.i === 21)!;
    expect(a).toMatchObject({ state: 'invalid', invalidI: 25 });
  });
});

describe('APA liquidity engineering', () => {
  /** A swing high at 110 (wick 110.1), a low at 104, a thrust to 111 that closes back below, a CHoCH below 103.9,
   *  the return to 110.1 (entry), then down. */
  function le(): CeBar[] {
    const b: CeBar[] = [];
    run(b, 98, 100, 3);
    run(b, 100, 110, 4);
    run(b, 110, 104, 4);
    run(b, 104, 109.5, 4);
    bar(b, 109.5, 111, 109.3, 109.8); // thrust above 110.1, closes back below
    run(b, 109.8, 103, 5); // CHoCH: closes below 103.9
    run(b, 103, 110.2, 6); // back to the level
    run(b, 110.2, 98, 6);
    return b;
  }
  it('finds level → thrust → back inside → CHoCH, and the FMD', () => {
    const b = le();
    const res = runConfEntry(b, P);
    const x = apaLes(b, res).find((l) => l.dir === -1 && Math.abs(l.level - 110.1) < 1e-9)!;
    expect(x).toBeDefined();
    expect(x.fmd).toBe(111);
    expect(x.chochPrice).toBeCloseTo(103.9, 9);
    expect(x.reclaimI).toBe(x.thrustI);
    expect(b[x.chochI].c).toBeLessThan(103.9);
  });
  it('the LE setup sells the return to the level, stop beyond the FMD, and wins; the HTF bias can veto it', () => {
    const b = le();
    const ap = { ...APA_DEFAULTS, modules: { ob: false, aol: false, le: true } };
    const s = runApa(b, P, ap).setups.find((x) => x.module === 'LE' && x.dir === -1 && Math.abs(x.entry - 110.1) < 1e-9)!;
    expect(s).toBeDefined();
    expect(s.stop).toBeGreaterThan(111);
    expect(s.state).toBe('entered');
    expect(s.outcome!.how).toBe('tp2');
    const vetoed = runApa(b, P, ap, { htfBiasAt: () => 1 }).setups.find((x) => x.module === 'LE' && x.dir === -1 && Math.abs(x.entry - 110.1) < 1e-9)!;
    expect(vetoed).toMatchObject({ state: 'lowrr', reason: 'against the higher-timeframe bias' });
    expect(vetoed.entryI).toBeUndefined();
  });
});

describe('APA timeframe cycles', () => {
  it('maps each timeframe to the one that sets its bias (Monthly → 1D → 1H → 15m → 3m; Weekly → H4 → 30m → 5m)', () => {
    const M = 60_000, Hr = 60 * M, D = 24 * Hr;
    expect(apaHigherTf(3 * M)).toBe(15 * M);
    expect(apaHigherTf(15 * M)).toBe(Hr);
    expect(apaHigherTf(Hr)).toBe(D);
    expect(apaHigherTf(5 * M)).toBe(30 * M);
    expect(apaHigherTf(30 * M)).toBe(4 * Hr);
    expect(apaHigherTf(4 * Hr)).toBe(7 * D);
  });
});
