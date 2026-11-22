import { describe, expect, it } from 'vitest';
import { CRT_DEFAULTS, CrtBar, CrtSetup, CrtTfResult, crtOf, crtOrders, crtState, crtTpRates, resampleCrt, runCrtTf } from '../src/indicators/crt';

/**
 * Audit of CRT Pro against Pack 10 (CRT Master replica): the worked prices on the reference frames
 * (XAUUSD 1H: TP1 4008.80, TP2 4018.60, TP3 4021.20, `1H Entry 3989.21 – 3991.19`, the stats card).
 */
const M = 60_000;
const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 12, 0, 0);

function path(t0: number, open: number, closes: number[]): CrtBar[] {
  let o = open;
  return closes.map((c, k) => {
    const b = { t: t0 + k * M, o, h: Math.max(o, c), l: Math.min(o, c), c };
    o = c;
    return b;
  });
}
const fill = (n: number, v: number) => new Array(n).fill(v) as number[];

// Mother candle of the reference (frames 05/06/18): a bearish 1H candle, open 4018.60, high 4021.20 (CRH | TP3),
// low 3996.40 (CRL = 2 × TP1 − TP3), close ≈ 3999.80.
const C1: CrtBar = { t: T0, o: 4018.6, h: 4021.2, l: 3996.4, c: 3999.8 };

describe('Pack 10 reference levels (alert "CRT 1H BULL | XAUUSD")', () => {
  it('TP1 (50 %) 4008.80 and TP3 = CRH 4021.20 exactly; TP2 4018.60 at the 0.895 level (default input 0.90 → 4018.72)', () => {
    const c2 = { t: T0 + H, o: 3999.8, h: 4006, l: 3989.9, c: 4004.5 };
    const s = crtOf(C1, c2, H, 20)!;
    expect(s.dir).toBe(1);
    expect(s.crl).toBe(3996.4);
    expect(s.tp1.toFixed(2)).toBe('4008.80');
    expect(s.tp3.toFixed(2)).toBe('4021.20');
    expect(s.tp2.toFixed(2)).toBe('4018.72'); // default 0.90 (spec: [INFERRED] input)
    const lvl = (4018.6 - 3996.4) / 24.8;
    expect(crtOf(C1, c2, H, 20, { ...CRT_DEFAULTS, tp2Lvl: lvl })!.tp2.toFixed(2)).toBe('4018.60');
    // SL = the manipulation low minus the ATR buffer.
    expect(s.sl).toBeCloseTo(3989.9 - 0.05 * 20, 9);
    expect(s.sweep).toBe(3989.9);
  });

  it('CRT Fibo zone = `1H Entry 3989.21 – 3991.19`, below the swept low, shown while C2 is still below CRL (unconfirmed)', () => {
    // Frame 06: the sweep candle is forming and trades at 3995.10, under CRL; the entry zone is already drawn below it.
    const forming = path(T0 + H, 3999.8, [3998, 3996, 3995.1]);
    // The user kept the retrace zone as the default: the zone below the swept low is fibMode 'ext' (or 'both').
    const r = runCrtTf(H, [C1], forming, { ...CRT_DEFAULTS, fibMode: 'ext' }, resampleCrt(forming, H)[0]);
    expect(r.setups).toHaveLength(0);
    const u = r.unconfirmed!;
    expect(u).toMatchObject({ dir: 1, confirmed: false, sweep: 3995.1 });
    const z = u.entries.find((e) => e.model === 'fibo')!;
    expect(z.bot.toFixed(2)).toBe('3989.21');
    expect(z.top.toFixed(2)).toBe('3991.19');
    expect(z.limit).toBe(z.top); // buy limit at the zone's near edge
    expect(z.top).toBeLessThan(u.sweep); // below the swept low
    expect(crtState(r, T0 + H + 3 * M).state).toBe('Unconfirmed');
    expect(crtTpRates(r).n).toBe(0); // never counted
  });

  it('bear CRT mirrors the CRT Fibo band above CRH; the retrace zone is the default; both zones on request', () => {
    const c1 = { t: 0, o: 105, h: 110, l: 100, c: 105 };
    const bars = path(H, 105, [111, 112, 109]);
    const r = runCrtTf(H, [c1], bars, { ...CRT_DEFAULTS, fibMode: 'ext' }, resampleCrt(bars, H)[0]);
    const z = r.unconfirmed!.entries[0];
    expect(r.unconfirmed!.dir).toBe(-1);
    expect(z.bot).toBeCloseTo(112.1, 9);
    expect(z.top).toBeCloseTo(112.9, 9);
    expect(z.limit).toBe(z.bot);
    expect(z.fiboExt).toBe(true);
    // Default: the retrace of the sweep leg.
    const ret = runCrtTf(H, [c1], bars, CRT_DEFAULTS, resampleCrt(bars, H)[0]).unconfirmed!.entries[0];
    expect(ret.bot).toBeCloseTo(109 + 0.618 * 3, 9);
    expect(ret.fiboExt).toBeUndefined();
    // Both: two Fibo entries, the retrace first, then the zone beyond the swept end.
    const both = runCrtTf(H, [c1], bars, { ...CRT_DEFAULTS, fibMode: 'both' }, resampleCrt(bars, H)[0]).unconfirmed!.entries.filter((e) => e.model === 'fibo');
    expect(both).toHaveLength(2);
    expect(both[0].bot).toBeCloseTo(ret.bot, 9);
    expect([both[1].bot, both[1].top, both[1].fiboExt]).toEqual([z.bot, z.top, true]);
  });

  it('unconfirmed needs a one-sided sweep; a forming candle that swept both sides is none; confirmed needs the close back inside', () => {
    const c1 = { t: 0, o: 105, h: 110, l: 100, c: 105 };
    expect(crtOf(c1, { t: H, o: 105, h: 111, l: 99, c: 105 }, H, 5, CRT_DEFAULTS, true)).toBeUndefined();
    expect(crtOf(c1, { t: H, o: 105, h: 106, l: 97, c: 99 }, H, 5, CRT_DEFAULTS, true)).toBeDefined();
    expect(crtOf(c1, { t: H, o: 105, h: 106, l: 97, c: 99 }, H, 5)).toBeUndefined();
  });
});

describe('Pack 10 entry models and trade management', () => {
  it('Golden Zone 0.5–0.618 follows the swing high, locks on touch; 50 % at TP1 with BE, the rest at TP2', () => {
    const h0 = path(T0, 105, [110, 100, ...fill(58, 105)]); // mother 100–110
    const h1 = path(T0 + H, 105, [97, ...fill(58, 99), 103]); // sweep to 97, close 103 → confirmed bull
    const h2 = path(T0 + 2 * H, 103, [104, 106, 107, 105, 103, 101.9, 103, 106, 109.5, ...fill(10, 109.5)]);
    const bars = [...h0, ...h1, ...h2];
    const r = runCrtTf(H, resampleCrt(bars, H).slice(0, 2), bars);
    const s = r.setups[0];
    const gz = s.entries.find((e) => e.model === 'golden')!;
    // Swing 97 → 105 at confirmation, extended to 107 before the touch: zone 107 − 0.5…0.618 × 10.
    expect(gz.swing).toEqual({ from: 97, to: 107 });
    expect(gz.top).toBeCloseTo(102, 9);
    expect(gz.bot).toBeCloseTo(107 - 6.18, 9);
    expect(gz.tFill).toBe(T0 + 2 * H + 5 * M); // locked at the touch (low 101.9)
    const risk = 102 - s.sl;
    expect(gz.how).toBe('tp2');
    expect(gz.r).toBeCloseTo(0.5 * ((105 - 102) / risk) + 0.5 * ((s.tp2 - 102) / risk), 9);
    expect(s.hit.tp1).toBe(T0 + 2 * H + M); // the CRT's own TP1 (the setup), before the entry existed
    expect(s.hit.tp2).toBe(T0 + 2 * H + 8 * M);
  });
});

describe('Pack 10 stats card', () => {
  const setup = (tp: number): CrtSetup => ({
    tf: H, dir: 1, t1: 0, t2: H, tConf: 2 * H, crh: 110, crl: 100, tp1: 105, tp2: 109, tp3: 110, sl: 96, sweep: 97, c2c: 101,
    confirmed: true, tracked: true, tEnd: 3 * H, endHow: tp >= 3 ? 'tp3' : 'sl',
    hit: { tp1: tp >= 1 ? 1 : undefined, tp2: tp >= 2 ? 1 : undefined, tp3: tp >= 3 ? 1 : undefined }, entries: [],
  });

  it('"4H 64% (59) · 44% (59) · 36% (59)": confirmed, closed setups only, sample shown under 100', () => {
    const setups = [...Array(21).fill(3), ...Array(5).fill(2), ...Array(12).fill(1), ...Array(21).fill(0)].map(setup);
    const res: CrtTfResult = { tf: 4 * H, setups, unconfirmed: { ...setup(3), confirmed: false } };
    const r = crtTpRates(res, 100);
    expect(r.n).toBe(59);
    expect([r.tp1, r.tp2, r.tp3].map(Math.round)).toEqual([64, 44, 36]);
  });

  it('"94 orders · +99.3 RR · Win 57% · Avg 2.6 RR" = orders, total R, win %, average R of the wins', () => {
    const s = setup(2);
    s.entries = [
      ...Array.from({ length: 54 }, () => ({ model: 'fibo' as const, dir: 1 as const, top: 0, bot: 0, limit: 0, tShown: 0, r: 139.3 / 54 })),
      ...Array.from({ length: 40 }, () => ({ model: 'demand' as const, dir: 1 as const, top: 0, bot: 0, limit: 0, tShown: 0, r: -1 })),
    ];
    const o = crtOrders([{ tf: H, setups: [s] }]);
    expect(o.orders).toBe(94);
    expect(o.totalR.toFixed(1)).toBe('99.3');
    expect(Math.round(o.win)).toBe(57);
    expect(o.avgWinR.toFixed(1)).toBe('2.6');
  });
});
