import { describe, expect, it } from 'vitest';
import type { CrtBar } from '../src/indicators/crt';
import { CiSetup, closedHtf, CRT_IRL_DEFAULTS, crtIrlAlertJson, ltfTrade, runCrtIrl } from '../src/indicators/crtIrl';
import { crtIrlLabel, crtIrlPerfTrades } from '../src/ui/crtIrlMount';

const M15 = 15 * 60_000;
const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 16, 0, 0);
type C = [number, number, number, number];

/** Each 1H candle as four 15m bars (open → low → high → close for up candles, open → high → low → close for down). */
function expand(candles: C[]): CrtBar[] {
  const out: CrtBar[] = [];
  candles.forEach(([o, h, l, c], j) => {
    const p = c >= o ? [o, l, h, c] : [o, h, l, c];
    for (let k = 0; k < 3; k++) out.push({ t: T0 + j * H + k * M15, o: p[k], h: Math.max(p[k], p[k + 1]), l: Math.min(p[k], p[k + 1]), c: p[k + 1] });
    out.push({ t: T0 + j * H + 3 * M15, o: c, h: c, l: c, c });
  });
  return out;
}
/** One more flat 1H candle after the last one. */
const withTail = (cs: C[]): C[] => {
  const c = cs[cs.length - 1][3];
  return [...cs, [c, c, c, c]];
};
const P = { htfPivot: 2, fvgMinAtr: 0.2 };

// Model 2 (video example 2): a swing high 108, then C2 sweeps C1's high AND that swing high and closes back below; an
// unmitigated bullish FVG 101–102.6 sits below the CRT low (105).
const ERL_BEAR: C[] = [
  [100, 101, 99.5, 100.8],
  [100.8, 103, 100.6, 102.8],
  [102.8, 106, 102.6, 105.8], // bullish FVG 101–102.6
  [105.8, 107, 103, 106.5],
  [106.5, 108, 106, 107.5], // swing high 108 (confirmed two candles later)
  [107.5, 107.8, 105.5, 106],
  [106, 106.5, 104.8, 105.2],
  [105.2, 106.8, 105, 106.5], // C1
  [106.5, 108.6, 106.2, 106.3], // C2: sweeps 106.8 and 108, closes 106.3 (lower half)
];

// Model 1 (video example 1): an untaken high 108, a swing high 103 broken (bullish structure), a bullish FVG 100–103,
// price retraces into it and a bullish CRT forms there.
const IRL_BULL: C[] = [
  [104, 105, 103.5, 104.5],
  [104.5, 106, 104, 105.8],
  [105.8, 108, 105.5, 106], // swing high 108 (stays untaken)
  [106, 106.5, 104, 104.5],
  [104.5, 105, 102, 102.5],
  [101, 101.5, 100.5, 101],
  [101, 102, 100.8, 101.8],
  [101.8, 103, 101.5, 102.5], // swing high 103
  [102.5, 102.7, 100.5, 100.8],
  [100.8, 101, 99, 99.3],
  [99.3, 99.5, 97, 97.5], // swing low 97
  [97.5, 99, 97.3, 98.8],
  [98.8, 100, 98.5, 99.8],
  [99.8, 103.5, 99.6, 103.3], // close above 103 → bullish structure
  [103.3, 105, 103, 104.8], // bullish FVG 100–103
  [104.8, 105.5, 104, 104.3],
  [104.3, 104.5, 102.6, 103], // C1: retraces into the FVG
  [103, 103.8, 101.8, 103.3], // C2: sweeps C1's low, closes back inside, above the FVG bottom
];

describe('CRT + IRL / ERL: context', () => {
  it('only closed higher-timeframe candles are used', () => {
    const bars = expand(ERL_BEAR);
    expect(closedHtf(bars, H).htf).toHaveLength(ERL_BEAR.length);
    expect(closedHtf(bars.slice(0, -2), H).htf).toHaveLength(ERL_BEAR.length - 1);
  });

  it('Model 2: a CRT whose sweep takes a swing high, with rejection and the IRL below the CRT low, is A+', () => {
    const r = runCrtIrl(expand(withTail(ERL_BEAR)), H, P);
    const s = r.setups.find((x) => x.j2 === 8)!;
    expect(s).toMatchObject({ model: 'erl', dir: -1, grade: 'A+', rejection: true, conflict: false, crh: 106.8, crl: 105, tp1: 105, tp2: 102.6 });
    expect(s.tookErl?.price).toBe(108);
    expect(s.drawIrl).toMatchObject({ dir: 1, bot: 101, top: 102.6 });
    expect(s.why[0]).toMatch(/swept the swing high \(ERL\) 108/);
    expect(crtIrlLabel(s)).toBe('CRT·ERL A+ ▼');
  });

  it('Model 2 conflict: an unmitigated IRL above the CRT low gives one conservative target', () => {
    const cs = ERL_BEAR.map((c) => [...c] as C);
    cs[3] = [105.8, 107, 105, 106.5]; // bullish FVG 103–105 (low 105 > high 103 two candles back)
    cs[7] = [105.2, 106.8, 104.5, 106.5]; // C1 low 104.5 taps it without filling it: the FVG top 105 is above the CRT low
    const s = runCrtIrl(expand(withTail(cs)), H, P).setups.find((x) => x.j2 === 8)!;
    expect(s.drawIrl).toMatchObject({ bot: 103, top: 105 });
    expect(s).toMatchObject({ model: 'erl', conflict: true, grade: 'A', tp1: 106.2 }); // C2's low, reached before the FVG
    expect(s.tp2).toBeUndefined();
    expect(crtIrlLabel(s)).toBe('CRT·ERL A ▼ · conservative TP');
  });

  it('Model 1: a bullish CRT inside a bullish IRL with bullish structure is A+, TP1 the CRT high, TP2 the ERL', () => {
    const r = runCrtIrl(expand(withTail(IRL_BULL)), H, P);
    const s = r.setups.find((x) => x.j2 === 17)!;
    expect(s).toMatchObject({ model: 'irl', dir: 1, grade: 'A+', biasAligned: true, crh: 104.5, crl: 102.6, tp1: 104.5, tp2: 108 });
    expect(s.atIrl).toMatchObject({ dir: 1, bot: 100, top: 103 });
  });

  it('Model 1 against the structure bias is no context (with requireBias)', () => {
    const cs = IRL_BULL.map((c) => [...c] as C);
    // The swing high is 106 instead of 103 and is never closed above; the last break (a close below the 100.5 swing low)
    // was down, so the bias is bearish. The bullish FVG 100–103 is unchanged.
    cs[7] = [101.8, 106, 101.5, 102.5];
    const a = runCrtIrl(expand(withTail(cs)), H, P).setups.find((x) => x.j2 === 17)!;
    expect(a.biasAligned).toBe(false);
    expect(a.grade).toBe('—');
    expect(a.trade).toBeUndefined();
    const b = runCrtIrl(expand(withTail(cs)), H, { ...P, requireBias: false }).setups.find((x) => x.j2 === 17)!;
    expect(b).toMatchObject({ model: 'irl', grade: 'A' });
  });

  it('a CRT with no liquidity context is graded "—" and never traded', () => {
    const cs: C[] = [
      [100, 101, 99, 100.5],
      [100.5, 101.2, 99.8, 100.2],
      [100.2, 100.9, 99.5, 100.4], // sweeps C1's low 99.8, closes back inside; no FVG, no confirmed swing
    ];
    const r = runCrtIrl(expand(withTail(cs)), H, P);
    const s = r.setups.find((x) => x.j2 === 2)!;
    expect(s).toMatchObject({ model: 'none', grade: '—' });
    expect(s.trade).toBeUndefined();
    expect(r.stats.context).toBe(0);
  });

  it('non-repainting: setups seen on a shorter history are identical in the full run', () => {
    const bars = expand(withTail([...IRL_BULL, ...ERL_BEAR.map(([o, h, l, c]) => [o + 10, h + 10, l + 10, c + 10] as C)]));
    const sig = (r: ReturnType<typeof runCrtIrl>) => r.setups.map((s) => `${s.j2}|${s.dir}|${s.model}|${s.grade}|${s.tp1}|${s.tp2}`);
    const full = sig(runCrtIrl(bars, H, P));
    expect(full.length).toBeGreaterThan(2);
    for (const k of [40, 72, 100]) {
      const part = sig(runCrtIrl(bars.slice(0, k), H, P));
      expect(full.slice(0, part.length)).toEqual(part);
    }
  });
});

describe('CRT + IRL / ERL: lower-timeframe entry', () => {
  const T2 = Date.UTC(2026, 10, 18, 10, 0);
  const setup = (over: Partial<CiSetup> = {}): CiSetup => ({
    model: 'irl',
    dir: 1,
    t1: T2 - H,
    t2: T2,
    tConf: T2 + H,
    j2: 1,
    crh: 104,
    crl: 100.5,
    c2h: 102,
    c2l: 99.2,
    sweep: 99.2,
    sl: 99,
    biasAligned: true,
    rejection: true,
    conflict: false,
    grade: 'A+',
    tp1: 104,
    tp2: 106,
    why: [],
    ...over,
  });
  type R = [number, number, number, number];
  const ltf = (rows: R[]): CrtBar[] => rows.map(([o, h, l, c], i) => ({ t: T2 + i * M15, o, h, l, c }));
  // C2 (bars 0–3): a swing high 101.6 at bar 2; after the close a shift above it at bar 6 leaves an FVG 100.6–100.8.
  const BASE: R[] = [
    [101.2, 101.3, 100.5, 100.8],
    [100.8, 101.3, 100.0, 101.0],
    [101.0, 101.6, 100.6, 101.4],
    [101.4, 101.5, 100.2, 100.4],
    [100.4, 100.6, 100.1, 100.5],
    [100.5, 101.0, 100.3, 100.9],
    [100.9, 102.4, 100.8, 102.3], // shift: close above 101.6; FVG low 100.8 > high 100.6 two bars back
    [102.3, 102.8, 101.9, 102.6],
    [102.6, 102.7, 100.7, 101.2], // fills the limit 100.8
  ];
  const p = { ...CRT_IRL_DEFAULTS };

  it('shift + FVG limit, sweep stop, half at TP1 then break-even, the rest at TP2', () => {
    const bars = ltf([...BASE, [101.2, 103, 101.1, 102.9], [102.9, 104.2, 102.8, 104.1], [104.1, 106.3, 104, 106.2]]);
    const t = ltfTrade(bars, setup(), p);
    expect(t).toMatchObject({ status: 'closed', iMss: 6, mssLevel: 101.6, iArm: 6, entry: 100.8, sl: 99, stopKind: 'sweep', iFill: 8, iExit: 11, how: 'tp2' });
    expect(t.rr).toBeCloseTo(5.2 / 1.8);
    expect(t.r).toBeCloseTo(0.5 * (3.2 / 1.8) + 0.5 * (5.2 / 1.8));
  });

  it('after TP1 a return to the entry closes the rest at break-even', () => {
    const t = ltfTrade(ltf([...BASE, [101.2, 104.2, 101.1, 104], [104, 104.1, 100.5, 100.6]]), setup(), p);
    expect(t).toMatchObject({ status: 'closed', how: 'be' });
    expect(t.r).toBeCloseTo(0.5 * (3.2 / 1.8));
  });

  it('a stop before TP1 is −1R', () => {
    expect(ltfTrade(ltf([...BASE, [101.2, 101.5, 98.8, 99]]), setup(), p)).toMatchObject({ status: 'closed', how: 'sl', r: -1 });
  });

  it('auto stop: the sweep stop misses the minimum R:R, the tight stop beyond the FVG candle makes it', () => {
    const t = ltfTrade(ltf(BASE), setup({ sl: 96 }), p);
    expect(t.stopKind).toBe('tight');
    expect(t.sl!).toBeLessThan(100.1);
    expect(t.sl!).toBeGreaterThan(99.9);
    expect(t.rr!).toBeGreaterThanOrEqual(2);
    expect(ltfTrade(ltf(BASE), setup({ sl: 96 }), { ...p, stopMode: 'sweep' })).toMatchObject({ status: 'skipped', skip: 'reward : risk 1.08 < 2' });
  });

  it('no shift yet stays pending; ran to TP1 first or the stop level broken is skipped', () => {
    expect(ltfTrade(ltf(BASE.slice(0, 5)), setup(), p).status).toBe('pending');
    expect(ltfTrade(ltf([...BASE.slice(0, 5), [100.5, 104.5, 100.3, 104.2]]), setup(), p)).toMatchObject({ status: 'skipped', skip: 'ran to TP1 without an entry' });
    expect(ltfTrade(ltf([...BASE.slice(0, 5), [100.5, 100.6, 98.5, 98.7]]), setup(), p)).toMatchObject({ status: 'skipped', skip: 'stop level broken before a shift' });
  });

  it('closed trades feed the performance panel; the alert payload', () => {
    const s = setup();
    s.trade = ltfTrade(ltf([...BASE, [101.2, 101.5, 98.8, 99]]), s, p);
    expect(crtIrlPerfTrades([s, setup()])).toEqual([{ dir: 1, r: -1 }]);
    const j = JSON.parse(crtIrlAlertJson('CI_SL', s, 'XAUUSD', '15m', '1H', T2));
    expect(j).toMatchObject({ event: 'CI_SL', side: 'buy', model: 'irl', grade: 'A+', tp1: 104, tp2: 106, entry: 100.8, sl: 99, r: -1 });
  });
});
