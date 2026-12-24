import { describe, expect, it } from 'vitest';
import { HVN_DEFAULTS, type HvnBar, type HvnParams, hvnProfile, parseHvnWindow, priceStep, runOfSniperHvn } from '../src/indicators/ofSniperHvn';
import { planFromText, strategyOfText } from '../src/notify/rules';
import { hvnAlertText, hvnNotice, loadHvnUi } from '../src/ui/ofSniperHvnMount';

const M5 = 300_000;
/** 18:00 New York on Tue 13 Jan 2026: a new futures day. */
const D0 = Date.UTC(2026, 0, 13, 23, 0);
const P = (o: Partial<HvnParams> = {}): HvnParams => ({ ...HVN_DEFAULTS, useWin: false, cushion: 0, ...o });
const bar = (t: number, o: number, h: number, l: number, c: number, v = 100, buyShare = 0.5): HvnBar => ({ t, o, h, l, c, v, buy: v * buyShare, sell: v * (1 - buyShare) });
/** Day 1: heavy trade at 100–102 and 110–112, a thin move between. 276 bars, then day 2 starts at 23:00 UTC. */
const day1 = (): HvnBar[] =>
  Array.from({ length: 276 }, (_, i) => {
    const mid = i < 138 ? 101 : 111;
    return i === 138 ? bar(D0 + i * M5, 101, 112, 100, 111, 20) : bar(D0 + i * M5, mid, mid + 1, mid - 1, mid + (i % 2 ? 0.2 : -0.2));
  });
const D1 = D0 + 288 * M5;
/** Quiet day-2 bars above the lower node, then the test bar. */
const quiet = (n: number, px: number) => Array.from({ length: n }, (_, i) => bar(D1 + i * M5, px, px + 0.6, px - 0.6, px));
const after = (b: HvnBar[], ...r: Array<[number, number, number, number, number?, number?]>) => {
  const t = b[b.length - 1].t;
  return [...b, ...r.map(([o, h, l, c, v, s], i) => bar(t + (i + 1) * M5, o, h, l, c, v, s))];
};

describe('OF Sniper HVN profile', () => {
  it('finds the two nodes, their gap and the price step', () => {
    const p = hvnProfile(day1(), P(), 0.01);
    expect(p.nodes).toHaveLength(2);
    const [a, z] = p.nodes;
    expect([a.lo, a.hi, z.lo, z.hi].map((x) => Math.round(x))).toEqual([100, 102, 110, 112]);
    expect([a.gap, z.gap]).toEqual([true, false]);
    expect(a.peak).toBeGreaterThan(a.lo);
    expect(priceStep([{ o: 1.25, h: 2.5, l: 1, c: 1.75 }])).toBe(0.25);
    expect(priceStep([{ o: 1.10001, h: 1.10003, l: 1.09999, c: 1.10002 }])).toBeCloseTo(0.00001, 10);
  });
  it('uses the previous day only and needs over 100 bars of it', () => {
    const r = runOfSniperHvn([...day1(), ...quiet(3, 104)], P());
    expect([r.from, r.priorBars, r.profile?.nodes.length]).toEqual([276, 276, 2]);
    const short = runOfSniperHvn([...day1().slice(-90), ...quiet(3, 104)], P());
    expect([short.profile, short.priorBars]).toEqual([undefined, 90]);
    expect(hvnNotice(short, { p: P() }, M5)).toContain('90 bars');
  });
});

describe('OF Sniper HVN trades', () => {
  const base = () => [...day1(), ...quiet(30, 103)];
  // Sellers hit the top edge of the lower node (102) and are absorbed.
  const absorb: [number, number, number, number, number, number] = [102.9, 103, 102, 102.8, 200, 0.3];
  const entry = runOfSniperHvn(after(base(), absorb), P());

  it('takes the absorption long to the next node', () => {
    expect(entry.trades).toHaveLength(1);
    const t = entry.trades[0], [, up] = entry.profile!.nodes;
    expect(t).toMatchObject({ dir: 1, type: 'ABS', entry: 102.8, tp1: up.lo, tp2: up.peak, i: 306 });
    expect(entry.open).toBe(t);
    expect(t.risk).toBeCloseTo(Math.max(0.8 * entry.atr, 102.8 - Math.min(102, entry.profile!.nodes[0].hi)), 9);
  });
  it.each([['too little volume', { volMult: 3 }], ['share too small', { shareMin: 0.8 }], ['cushion ruins the reward', { cushion: 50 }]])('skips it: %s', (_n, o) => {
    expect(runOfSniperHvn(after(base(), absorb), P(o)).trades).toEqual([]);
  });
  it('skips it outside the trade window', () => {
    expect(runOfSniperHvn(after(base(), absorb), P({ useWin: true, window: '0300-1600' })).trades).toEqual([]);
  });
  it('closes half at TP1, then the rest at TP2 or at entry', () => {
    const t = entry.trades[0];
    const run = (...r: Array<[number, number, number, number]>) => runOfSniperHvn(after(base(), absorb, ...r), P()).trades[0];
    const rr1 = (t.tp1 - t.entry) / t.risk, rr2 = (t.tp2 - t.entry) / t.risk;
    const mid = Number(((t.tp1 + t.tp2) / 2).toFixed(2)); // past TP1, short of TP2
    const tp2 = run([103, mid, 103, 109], [109, 111.9, 108, 111]);
    expect([tp2.how, tp2.tp1I, tp2.exitI]).toEqual(['TP2', 307, 308]);
    expect(tp2.r).toBeCloseTo(0.5 * rr1 + 0.5 * rr2, 9);
    const be = run([103, mid, 103, 109], [109, 109.1, 102.5, 103]);
    expect(be.how).toBe('BE');
    expect(be.r).toBeCloseTo(0.5 * rr1, 9);
    expect(be.stop).toBe(t.stop); // the opening stop is kept for the record
    expect(run([103, 111.9, 100, 105])).toMatchObject({ how: 'SL', r: -1 }); // both in one bar: the stop counts
  });
  it('fades a weak close outside a node', () => {
    const b = after([...day1(), ...quiet(30, 111)], [111.5, 113.2, 111.4, 113, 60, 0.6], [113, 113.1, 111.6, 111.7, 60, 0.4]);
    const t = runOfSniperHvn(b, P({ minRR: 0.1, minTp1: 0.05 })).trades[0];
    const [, z] = runOfSniperHvn(b, P()).profile!.nodes;
    expect(t).toMatchObject({ dir: -1, type: 'FADE', i: 307, tp1: z.peak, tp2: z.lo });
  });
  it('closes an open trade when the window ends', () => {
    const p = P({ useWin: true, window: '1800-2035' }); // the entry bar opens at 20:30
    const t = runOfSniperHvn(after(base(), absorb, [102.8, 103.4, 102.7, 103.3]), p).trades[0];
    expect(t.how).toBe('SESS');
    expect(t.r).toBeCloseTo(0.5 / t.risk, 9);
  });
  it('never changes a past trade when bars are added', () => {
    let s = 7;
    const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
    let c = 100;
    const b = Array.from({ length: 6000 }, (_, i) => {
      const o = c;
      c += (100 - c) * 0.01 + rnd() - 0.5;
      return bar(D0 + i * M5, o, Math.max(o, c) + rnd() * 0.3, Math.min(o, c) - rnd() * 0.3, c, 50 + rnd() * 150, rnd());
    });
    const full = runOfSniperHvn(b, P({ minRR: 0.3 }), 'cme', 0.01).trades;
    expect(new Set(full.map((t) => t.type)).size).toBe(2);
    for (const n of [2000, 3777, 5000]) {
      const part = runOfSniperHvn(b.slice(0, n), P({ minRR: 0.3 }), 'cme', 0.01).trades;
      expect(part.map((t) => [t.i, t.dir, t.entry, t.stop, t.tp1])).toEqual(full.filter((t) => t.i < n).map((t) => [t.i, t.dir, t.entry, t.stop, t.tp1]));
    }
  });
});

describe('OF Sniper HVN window', () => {
  it('reads times and falls back to defaults for damaged settings', () => {
    expect(parseHvnWindow('0300-1600')).toEqual([180, 960]);
    for (const s of ['', '3-16', '2500-0100', '0100-0100']) expect(parseHvnWindow(s), s).toBeUndefined();
    for (const raw of [null, 'x', 'null']) expect(loadHvnUi(raw).p).toEqual(HVN_DEFAULTS);
    expect(loadHvnUi(JSON.stringify({ p: { bins: 9999, window: '<b>', minRR: 'x' } })).p).toEqual({ ...HVN_DEFAULTS, bins: 200 });
  });
  it('writes an alert the plan reader understands', () => {
    const t = hvnAlertText({ i: 1, dir: -1, type: 'FADE', entry: 100, stop: 102, tp1: 97, tp2: 95, risk: 2 }, 'XAUUSD', String);
    expect(strategyOfText(t)).toBe('OF Sniper HVN');
    expect(planFromText(t)).toEqual({ side: 'short', entry: 100, stop: 102, target: 97 });
  });
});
