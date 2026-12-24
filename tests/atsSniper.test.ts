import { describe, expect, it } from 'vitest';
import { ATS_DEFAULTS, type AtsBar, type AtsBurst, atsBursts, atsInSession, type AtsParams, runAtsSniper } from '../src/indicators/atsSniper';
import { planFromText, strategyOfText } from '../src/notify/rules';
import { atsAlertText, atsEvents, loadAtsUi } from '../src/ui/atsSniperMount';
import { flatVolume, parseMarketRef, realVolumeMarket } from '../src/ui/sourceCandles';

const M = 60_000, TF = 5 * M;
/** 03:00 New York on Wed 14 Jan 2026: the London + NY session opens. */
const T0 = Date.UTC(2026, 0, 14, 8, 0);
const P = (o: Partial<AtsParams> = {}): AtsParams => ({ ...ATS_DEFAULTS, printLen: 20, spread: 0.001, ...o });
const B = (i: number, o: number, h: number, l: number, c: number, v = 100): AtsBar => ({ t: T0 + i * TF, o, h, l, c, v });
/** 40 bars swinging between 99 and 101 (VWAP 100, deviation about 0.7, ATR about 1), small prints only. */
const base = (n = 40) => Array.from({ length: n }, (_, i) => { const m = 100 + Math.sin(i / 3); return B(i, m, m + 0.5, m - 0.5, m); });
const small = (n: number): AtsBurst[] => Array.from({ length: n }, (_, i) => ({ buy: 10 + (i % 3), sell: 10 + (i % 2), buyLvl: 100, sellLvl: 100 }));
const run = (extra: AtsBar[], big: AtsBurst, p = P()) => {
  const bars = [...base(), ...extra];
  const u = small(bars.length);
  u[40] = big;
  return runAtsSniper(bars, u, p, TF, 0.01);
};
const buyAt = (lvl: number): AtsBurst => ({ buy: 90, sell: 5, buyLvl: lvl, sellLvl: lvl });

describe('ATS Sniper volume inside a bar', () => {
  const sub = [0, 1, 2, 3, 4].map((k): AtsBar => ({ t: T0 + k * M, o: 10, h: 12, l: 9, c: [11, 9, 10, 12, 9.5][k], v: [5, 7, 30, 8, 2][k] }));
  it('takes the largest up, down and flat candle and its close', () => {
    // The flat candle's 30 is split 15 / 15 and is the largest on both sides.
    expect(atsBursts([B(0, 10, 12, 9, 9.5)], TF, sub, T0, T0 + TF)).toEqual([{ buy: 15, sell: 15, buyLvl: 10, sellLvl: 10 }]);
  });
  it('moves levels of another market to the chart price and leaves unknown bars out', () => {
    const [a, b] = atsBursts([B(0, 10, 12, 9, 12.5), B(1, 10, 12, 9, 10)], TF, sub, T0, T0 + TF, true);
    expect(a?.buyLvl).toBeCloseTo(13, 9);
    expect(b).toBeUndefined();
  });
  it('gives no print until the whole lookback is known', () => {
    const bars = base(), u: Array<AtsBurst | undefined> = small(40);
    u[30] = buyAt(100);
    expect(runAtsSniper(bars, u, P(), TF).prints.map((q) => q.i)).toEqual([30]);
    u[12] = undefined;
    expect(runAtsSniper(bars, u, P(), TF).prints).toEqual([]);
  });
});

describe('ATS Sniper sessions and VWAP', () => {
  it.each([['London + NY', '2026-01-14T08:00Z', '2026-01-14T22:00Z'], ['London', '2026-07-15T07:00Z', '2026-07-15T15:30Z'], ['New York', '2026-07-15T12:00Z', '2026-07-15T21:00Z'], ['Asia', '2026-01-14T00:00Z', '2026-01-14T09:00Z']] as const)('%s opens and closes on its own clock', (session, a, z) => {
    const f = atsInSession(P({ session }));
    expect([f(Date.parse(a) - M), f(Date.parse(a)), f(Date.parse(z) - M), f(Date.parse(z))]).toEqual([false, true, true, false]);
  });
  it('restarts the VWAP each session', () => {
    const b = [B(0, 10, 10, 10, 10), B(1, 20, 20, 20, 20, 300), B(170, 9, 9, 9, 9), B(288, 40, 40, 40, 40)];
    const r = runAtsSniper(b, [], P(), TF);
    expect(r.vwap).toEqual([10, 17.5, NaN, 40]);
    expect(r.sessFrom).toBe(3);
  });
});

describe('ATS Sniper trades', () => {
  // Buyers print big at 101.2 (stretched above VWAP), cannot advance, and price closes back under it.
  const abs = [B(40, 101, 101.4, 100.9, 101.2), B(41, 101.2, 101.4, 100.8, 100.9)];
  it('ABS: sells the failed buyers at the close, targets on the VWAP lines', () => {
    const r = run(abs, buyAt(101.2), P({ minStopAtr: 0.3 }));
    const t = r.trades[0];
    expect(t).toMatchObject({ i: 41, fillI: 41, dir: -1, type: 'ABS', entry: 100.9 });
    expect(t.stop).toBeCloseTo(101.4 + 0.001, 9);
    expect((100.9 - t.tp1) / t.risk).toBeGreaterThanOrEqual(1.2);
    const lines = [-3, -2, -1, 0, 1].map((k) => r.vwap[41] + k * r.dev[41]);
    for (const p of [t.tp1, t.tp2]) expect(lines.some((l) => Math.abs(l - p) < 1e-9)).toBe(true);
    expect(run(abs, buyAt(101.2), P({ minStopAtr: 5 })).trades).toEqual([]); // reward too small
  });
  it('manages it: TP1 then break-even, stop first in one bar, session end at the previous close', () => {
    const p = P({ minStopAtr: 0.3 });
    const t = run(abs, buyAt(101.2), p).trades[0];
    const rr1 = (t.entry - t.tp1) / t.risk;
    const be = run([...abs, B(42, 100.9, 100.9, t.tp1 - 0.01, t.tp1), B(43, t.tp1, 101, t.tp1, 100.9)], buyAt(101.2), p).trades[0];
    expect([be.how, be.tp1I, be.exitI]).toEqual(['BE', 42, 43]);
    expect(be.r).toBeCloseTo(0.5 * rr1, 9);
    expect(run([...abs, B(42, 100.9, 102, 90, 95)], buyAt(101.2), p).trades[0]).toMatchObject({ how: 'SL', r: -1 });
    const end = run([...abs, B(42, 100.9, 101, 100.7, 100.8), B(168, 100.8, 100.9, 100.7, 100.7)], buyAt(101.2), p).trades[0];
    expect([end.how, end.exit]).toEqual(['Session end', 100.8]);
  });
  // Buyers print at 100.2 and price runs on: a limit just above the level.
  const agg = [B(40, 100, 100.4, 100, 100.3), B(41, 100.3, 101.3, 100.3, 100.6)];
  const loose = P({ filter: 'Loose', minStopAtr: 0.1, slopeLen: 1, pushAtr: 0.5, minTpAtr: 0.3, boxAtr: 0.05 });
  it('AGG: waits for its limit, fills on the way back or expires', () => {
    const bars = [...base(), ...agg];
    const u = small(bars.length);
    u[40] = buyAt(100.2);
    const t = runAtsSniper(bars, u, loose, TF, 0.01).trades[0];
    expect(t).toMatchObject({ i: 41, dir: 1, type: 'AGG', level: 100.2 });
    expect(t.fillI).toBeUndefined();
    const far = (n: number) => Array.from({ length: n }, (_, k) => B(42 + k, 100.8, 100.9, 100.7, 100.8));
    expect(run([...agg, ...far(11)], buyAt(100.2), loose).trades[0]).toMatchObject({ how: 'No fill', exitI: 52 });
    const f = run([...agg, ...far(2), B(44, 100.7, 100.7, t.entry - 0.001, 100.5)], buyAt(100.2), loose).trades[0];
    expect(f.fillI).toBe(44);
  });
  it('stays out after an abnormal candle and on charts above 5 minutes', () => {
    const p = P({ minStopAtr: 0.3, newsMult: 0.3 });
    expect(run(abs, buyAt(101.2), p).trades).toEqual([]);
    const bars = [...base(), ...abs], u = small(42);
    u[40] = buyAt(101.2);
    expect(runAtsSniper(bars, u, P({ minStopAtr: 0.3 }), 15 * M, 0.01).trades).toEqual([]);
  });
  it('never changes a past print or trade when bars are added', () => {
    let s = 11;
    const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
    let c = 100;
    const bars: AtsBar[] = [], u: AtsBurst[] = [];
    for (let i = 0; i < 6000; i++) {
      const o = c;
      c += (100 - c) * 0.01 + rnd() - 0.5;
      bars.push(B(i, o, Math.max(o, c) + rnd() * 0.3, Math.min(o, c) - rnd() * 0.3, c, 50 + rnd() * 100));
      u.push({ buy: rnd() ** 6 * 100, sell: rnd() ** 6 * 100, buyLvl: o + (c - o) * rnd(), sellLvl: o + (c - o) * rnd() });
    }
    const p = P({ filter: 'Loose', spread: 0 });
    const full = runAtsSniper(bars, u, p, TF);
    expect(new Set(full.trades.map((t) => t.type)).size).toBe(2);
    const sig = (r: typeof full, n: number) => r.trades.filter((t) => t.i < n).map((t) => [t.i, t.dir, t.entry, t.stop, t.tp1, t.tp2]);
    for (const n of [1500, 3333, 5000]) {
      const part = runAtsSniper(bars.slice(0, n), u, p, TF);
      expect(sig(part, n)).toEqual(sig(full, n));
      expect(part.prints).toEqual(full.prints.filter((q) => q.i < n));
    }
    // No two trades at once.
    for (let k = 1; k < full.trades.length; k++) expect(full.trades[k].i).toBeGreaterThanOrEqual(full.trades[k - 1].exitI!);
  });
});

describe('ATS Sniper window', () => {
  it('checks saved settings', () => {
    for (const raw of [null, 'x', 'null', '{"p":null}']) expect(loadAtsUi(raw).p).toEqual(ATS_DEFAULTS);
    const s = loadAtsUi(JSON.stringify({ src: 'custom', custom: '<img>', p: { filter: 'toString', session: 'x', printLen: 1, customSess: '9-5' } }));
    expect([s.src, s.custom, s.p]).toEqual(['custom', 'binance:XAUUSDT', { ...ATS_DEFAULTS, printLen: 20 }]);
  });
  it('knows feeds without volume and where to read it instead', () => {
    expect(parseMarketRef('okx:BTC-USDT-SWAP')).toEqual({ kind: 'okx', symbol: 'BTC-USDT-SWAP' });
    expect(parseMarketRef('javascript:alert(1)')).toBeUndefined();
    expect(['XAUUSD_r', 'XAGUSD', 'cryBTCUSD', 'EURUSD_r'].map((x) => realVolumeMarket(x)?.symbol)).toEqual(['XAUUSDT', 'XAGUSDT', 'BTCUSDT', undefined]);
    const flat = Array.from({ length: 50 }, () => ({ volume: 300 }));
    expect([flatVolume(flat), flatVolume([...flat, { volume: 7 }, { volume: 300 }])]).toEqual([true, false]);
  });
  it('writes the events of a trade in order, readable as a plan', () => {
    const t = { i: 5, fillI: 6, dir: 1 as const, type: 'AGG' as const, level: 99, entry: 100, stop: 98, tp1: 103, tp2: 105, risk: 2, rr2: 2.5, tp1I: 7, exitI: 8, exit: 100, how: 'BE' as const, r: 0.75 };
    expect(atsEvents({ trades: [t] }, 5, 8).map((e) => e.kind)).toEqual(['signal', 'entry_filled', 'tp1', 'closed']);
    expect(atsEvents({ trades: [t] }, 8, 8).map((e) => e.kind)).toEqual(['closed']);
    const text = atsAlertText('signal', t, 'XAUUSD', String);
    expect(strategyOfText(text)).toBe('ATS Sniper');
    expect(planFromText(text)).toEqual({ side: 'long', entry: 100, stop: 98, target: 103 });
    expect(atsAlertText('closed', t, 'XAUUSD', String)).toContain('closed: BE +0.75R');
  });
});
