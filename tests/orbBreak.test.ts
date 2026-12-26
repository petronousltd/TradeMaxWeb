import { describe, expect, it } from 'vitest';
import { ADX_ORB_DEFAULTS, EMA_ORB_DEFAULTS, INTRADAY_ORB_DEFAULTS, ORB_2R_DEFAULTS, type OrbBreakParams, orbBreakProblem, orbBreakState, runOrbBreak, VWAP_ORB_DEFAULTS } from '../src/indicators/orbBreak';
import type { Bar } from '../src/indicators/barTools';
import { eventOfText, planFromText, strategyOfText } from '../src/notify/rules';
import { ADX_ORB_GROUPS, ADX_ORB_UI, EMA_ORB_GROUPS, EMA_ORB_UI, evenRate, INTRADAY_ORB_GROUPS, INTRADAY_ORB_UI, ORB_2R_GROUPS, ORB_2R_UI, orbBreakAlertText, VWAP_ORB_GROUPS, VWAP_ORB_UI } from '../src/ui/orbBreakMount';
import { loadTool } from '../src/ui/chartTool';

const M5 = 300_000;
// Midnight UTC in June: 09:30 New York = bar 162, 18:00 = bar 264, 09:30 the next day = bar 450.
const T0 = Date.UTC(2026, 5, 1);
const bar = (i: number, o: number, h: number, l: number, c: number): Bar => ({ t: T0 + i * M5, o, h, l, c, v: 1 });
const RANGE = { 162: bar(162, 100, 110, 95, 100), 163: bar(163, 100, 106, 90, 100), 164: bar(164, 100, 105, 95, 100) };
const data = (over: Record<number, Bar> = {}, n = 288) => Array.from({ length: n }, (_, i) => over[i] ?? RANGE[i as 162] ?? bar(i, 100, 104, 96, 100));
const run = (over: Record<number, Bar>, p: Partial<OrbBreakParams> = {}, n = 288) => runOrbBreak(data(over, n), { ...ADX_ORB_DEFAULTS, adxMin: 0, ...p }, M5);
const day = (over: Record<number, Bar>, p: Partial<OrbBreakParams> = {}, n = 288) => runOrbBreak(data(over, n), { ...INTRADAY_ORB_DEFAULTS, ...p }, M5);
const up = (i: number) => bar(i, 100, 112, 99, 111), down = (i: number) => bar(i, 100, 101, 88, 89);

function walk(n: number, seed = 7): Bar[] {
  let s = seed, c = 2000;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  return Array.from({ length: n }, (_, i) => {
    const o = c;
    c = o + (rnd() - 0.5) * 4 + Math.sin(i / 60) * 1.5;
    return bar(i, o, Math.max(o, c) + rnd() * 1.5, Math.min(o, c) - rnd() * 1.5, c);
  });
}

describe('ADX ORB', () => {
  it('has the script\'s defaults', () => {
    expect(ADX_ORB_DEFAULTS).toEqual({ from: '0930', minutes: 15, adxLen: 14, adxMin: 35, rr: 0.5, perDay: 0 });
  });
  it('enters on the close beyond the range, stop at the other side, half the risk as target', () => {
    const r = run({ 165: up(165), 166: bar(166, 111, 122, 110, 121) });
    expect(r.days[0]).toMatchObject({ from: 165, hi: 110, lo: 90, long: true, short: false });
    expect(r.trades).toEqual([{ i: 165, dir: 1, entry: 111, stop: 90, target: 121.5, exitI: 166, win: true, r: 0.5 }]);
    expect(run({ 165: down(165) }).trades[0]).toMatchObject({ dir: -1, entry: 89, stop: 110, target: 78.5 });
  });
  it('a wick beyond the range or a bar inside it is no entry', () => {
    expect(run({ 165: bar(165, 100, 120, 80, 109) }).trades).toEqual([]);
    expect(run({ 164: up(164) }).trades).toEqual([]);
  });
  it('waits for the ADX, and enters later when it rises while price is still beyond the range', () => {
    expect(run({ 165: up(165) }, { adxMin: 99 }).trades).toEqual([]);
    const climb = Object.fromEntries(Array.from({ length: 30 }, (_, k) => [165 + k, bar(165 + k, 110 + k, 113 + k, 109 + k, 112 + k)]));
    const r = run(climb, { adxMin: 35 });
    const first = r.adx.findIndex((v, i) => i >= 165 && v > 35);
    expect(first).toBeGreaterThan(165);
    expect(r.trades[0].i).toBe(first);
  });
  it('once per side and session; the opposite side can enter on the bar that stops the first trade', () => {
    const r = run({ 165: up(165), 166: bar(166, 111, 112, 88, 89), 170: up(170), 175: down(175) });
    expect(r.trades.map((t) => [t.i, t.dir])).toEqual([[165, 1], [166, -1]]);
    expect(r.trades[0]).toMatchObject({ exitI: 166, win: false, r: -1 });
    expect(run({ 165: up(165), 166: bar(166, 111, 112, 88, 89) }, { perDay: 1 }).trades).toHaveLength(1);
  });
  it('a new session starts at 18:00 New York: yesterday\'s range is gone and both sides are free again', () => {
    expect(run({ 270: up(270) }).trades).toEqual([]);
    const r2 = { 450: bar(450, 100, 110, 95, 100), 451: bar(451, 100, 106, 90, 100), 452: bar(452, 100, 105, 95, 100) };
    const two = run({ 165: up(165), 166: bar(166, 111, 122, 110, 121), ...r2, 453: up(453) }, {}, 576);
    expect(two.days).toHaveLength(2);
    expect(two.trades.map((t) => t.i)).toEqual([165, 453]);
  });
  it('one trade at a time, held overnight; a signal meanwhile uses up its side', () => {
    const hold = Object.fromEntries(Array.from({ length: 294 }, (_, k) => [166 + k, bar(166 + k, 111, 112, 109, 111)]));
    const r = run({ 165: up(165), ...hold, 460: bar(460, 111, 113, 110, 112.5), 461: bar(461, 112, 122, 111, 115), 462: bar(462, 115, 116, 114, 115) }, {}, 463);
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0]).toMatchObject({ i: 165, exitI: 461 });
    expect(r.days[1]).toMatchObject({ long: true, entries: 1 });
  });
  it('no range from a history that starts inside it, and no entry in the warm-up', () => {
    expect(runOrbBreak(data({ 170: up(170) }).slice(163), { ...ADX_ORB_DEFAULTS, adxLen: 2, adxMin: 0 }, M5).days).toEqual([]);
    const early = runOrbBreak(data({ 165: up(165), 230: up(230) }).slice(150), { ...ADX_ORB_DEFAULTS, adxLen: 2, adxMin: 0 }, M5);
    expect(early.days[0].long).toBe(true);
    expect(early.trades).toEqual([]);
  });
  it('never repaints', () => {
    const b = walk(3000), p = { ...ADX_ORB_DEFAULTS, adxMin: 20 };
    const find = (n: number) => runOrbBreak(b.slice(0, n), p, M5).trades.map((t) => [t.i, t.dir, t.stop, t.target]);
    const all = find(3000);
    expect(all.length).toBeGreaterThan(5);
    for (const n of [1100, 1777, 2501]) {
      const part = find(n);
      expect(part).toEqual(all.filter((t) => t[0] < n));
    }
  });
  it('says what it waits for', () => {
    const at = (over: Record<number, Bar>, n: number, p = {}) => {
      const q = { ...ADX_ORB_DEFAULTS, adxMin: 0, ...p }, b = data(over, n);
      return orbBreakState(b, runOrbBreak(b, q, M5), q, M5);
    };
    expect(at({}, 160).text).toBe('waits for a complete opening range');
    expect(at({}, 170).text).toBe('waits for a close beyond the range');
    expect(at({ 169: up(169) }, 170, { adxMin: 99 })).toMatchObject({ near: 1, text: 'beyond the range, waits for the ADX above 99' });
    expect(at({ 165: up(165) }, 170)).toMatchObject({ near: 0, text: 'waits for a close below the range' });
    expect(at({ 165: up(165) }, 170, { perDay: 1 }).text).toBe('done for this session');
    expect(at({}, 270).day).toBeUndefined();
  });
  it('refuses charts and hours that cannot measure the range', () => {
    const P = ADX_ORB_DEFAULTS;
    expect([1, 3, 5, 15].map((m) => orbBreakProblem(P, m * 60_000))).toEqual(['', '', '', '']);
    for (const m of [2, 10, 30, 60, 240]) expect(orbBreakProblem(P, m * 60_000), String(m)).toMatch(/faster chart/);
    expect(orbBreakProblem({ ...P, from: '1700', minutes: 60 }, M5)).toMatch(/18:00/);
    expect(orbBreakProblem({ ...P, from: '1800', minutes: 60 }, M5)).toBe('');
  });
  it('settings, alerts and the break-even rate', () => {
    const keys = ADX_ORB_GROUPS.flatMap((g) => g[1].map((f) => f.k as string));
    expect([...keys].sort()).toEqual(Object.keys(ADX_ORB_UI).filter((k) => k !== 'enabled').sort());
    expect(loadTool(JSON.stringify(ADX_ORB_UI), ADX_ORB_UI, ADX_ORB_GROUPS)).toEqual(ADX_ORB_UI);
    expect(loadTool('{"minutes":9999,"rr":-1,"from":"2500"}', ADX_ORB_UI, ADX_ORB_GROUPS)).toMatchObject({ minutes: 390, rr: 0.1, from: '0930' });
    const text = orbBreakAlertText('ADX ORB', { i: 1, dir: 1, entry: 2000, stop: 1990, target: 2005 }, 'XAUUSD_r', (v) => v.toFixed(2), 41.6);
    expect(strategyOfText(text)).toBe('ADX ORB');
    expect(planFromText(text)).toMatchObject({ entry: 2000, stop: 1990, target: 2005 });
    expect(eventOfText('ADX ORB', 'ADX ORB scan · X 5m · LONG in trade · entry 1')).toBe('entry');
    expect(evenRate(0.5)).toBeCloseTo(66.67, 1);
  });
});

describe('Intraday ORB', () => {
  // 16:00 New York = bar 240, so the bar that ends then is 239.
  const quiet = (a: number, z: number, c = 111) => Object.fromEntries(Array.from({ length: z - a + 1 }, (_, k) => [a + k, bar(a + k, c, c + 1, c - 2, c)]));
  it('has the script\'s defaults and no ADX', () => {
    expect(INTRADAY_ORB_DEFAULTS).toEqual({ from: '0930', minutes: 15, rr: 1.25, hours: true, first: '0945', last: '1600', flat: '1600', perDay: 0 });
    const r = day({ 165: up(165), 166: bar(166, 111, 138, 110, 137) });
    expect(r.adx).toEqual([]);
    expect(r.trades).toEqual([{ i: 165, dir: 1, entry: 111, stop: 90, target: 137.25, exitI: 166, win: true, r: 1.25 }]);
  });
  it('closes at 16:00 at that bar\'s close', () => {
    const r = day({ 165: up(165), ...quiet(166, 238), 239: bar(239, 111, 118, 110, 117), 240: bar(240, 117, 200, 1, 117) });
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0]).toMatchObject({ exitI: 239, timed: true, win: true });
    expect(r.trades[0].r).toBeCloseTo(6 / 21, 9);
  });
  it('a stop or target on the closing bar still counts first', () => {
    expect(day({ 165: up(165), ...quiet(166, 238), 239: bar(239, 111, 140, 110, 117) }).trades[0]).toMatchObject({ exitI: 239, win: true, r: 1.25 });
  });
  it('a session that ends early closes on its last bar', () => {
    const b = data({ 165: up(165), ...quiet(166, 200) }, 500).filter((_, i) => i <= 200 || i >= 264);
    const r = runOrbBreak(b, INTRADAY_ORB_DEFAULTS, M5);
    expect(r.trades[0]).toMatchObject({ i: 165, exitI: 200, timed: true });
  });
  it('entries only inside the hours; a break outside them does not use up the side', () => {
    expect(day({ 239: up(239) }).trades).toEqual([]);
    expect(day({ 250: up(250) }).trades).toEqual([]);
    expect(day({ 170: up(170), 180: up(180) }, { first: '1100' }).trades.map((t) => t.i)).toEqual([180]);
    expect(day({ 170: up(170) }, { first: '1100', hours: false }).trades.map((t) => t.i)).toEqual([170]);
  });
  it('never repaints and holds nothing past 16:00', () => {
    const b = walk(3000);
    const find = (n: number) => runOrbBreak(b.slice(0, n), INTRADAY_ORB_DEFAULTS, M5).trades;
    const all = find(3000);
    expect(all.length).toBeGreaterThan(5);
    for (const n of [1100, 1777, 2501]) expect(find(n).map((t) => [t.i, t.dir, t.stop, t.target])).toEqual(all.filter((t) => t.i < n).map((t) => [t.i, t.dir, t.stop, t.target]));
    for (const t of all) if (t.exitI !== undefined) expect(t.exitI % 288).toBeLessThan(240);
  });
  it('states, refused hours, settings and alerts', () => {
    const st = (over: Record<number, Bar>, n: number, p: Partial<OrbBreakParams> = {}) => {
      const q = { ...INTRADAY_ORB_DEFAULTS, ...p }, b = data(over, n);
      return orbBreakState(b, runOrbBreak(b, q, M5), q, M5).text;
    };
    expect(st({}, 170)).toBe('waits for a close beyond the range');
    expect(st({}, 170, { first: '1100' })).toBe('no entries before 11:00');
    expect(st({}, 245)).toBe('no more entries this session');
    expect(orbBreakProblem({ ...INTRADAY_ORB_DEFAULTS, flat: '0940' }, M5)).toMatch(/closing time/);
    expect(orbBreakProblem({ ...INTRADAY_ORB_DEFAULTS, first: '1500', last: '1000' }, M5)).toMatch(/last entry/);
    expect(INTRADAY_ORB_GROUPS.flatMap((g) => g[1].map((f) => f.k as string)).sort()).toEqual(Object.keys(INTRADAY_ORB_UI).filter((k) => k !== 'enabled').sort());
    expect(loadTool(JSON.stringify(INTRADAY_ORB_UI), INTRADAY_ORB_UI, INTRADAY_ORB_GROUPS)).toEqual(INTRADAY_ORB_UI);
    const text = orbBreakAlertText('Intraday ORB', { i: 1, dir: -1, entry: 2000, stop: 2010, target: 1987.5 }, 'NQ', (v) => v.toFixed(2));
    expect(strategyOfText(text)).toBe('Intraday ORB');
    expect(planFromText(text)).toMatchObject({ side: 'short', entry: 2000, stop: 2010, target: 1987.5 });
  });
});

describe('VWAP ORB', () => {
  const run10 = (over: Record<number, Bar>, p: Partial<OrbBreakParams> = {}, n = 288) => runOrbBreak(data(over, n), { ...VWAP_ORB_DEFAULTS, ...p }, M5);
  it('has the script\'s defaults and a 10-minute range', () => {
    expect(VWAP_ORB_DEFAULTS).toEqual({ from: '0930', minutes: 10, vwapFrom: '0930', rr: 1, hours: true, first: '0930', last: '1600', flat: '1545', perDay: 0 });
    const r = run10({ 164: up(164), 165: bar(165, 111, 133, 110, 131) });
    expect(r.days[0]).toMatchObject({ from: 164, hi: 110, lo: 90 });
    expect(r.trades[0]).toMatchObject({ i: 164, dir: 1, entry: 111, stop: 90, target: 132, exitI: 165, r: 1 });
  });
  it('the VWAP starts at 09:30, weighs by volume and restarts each session', () => {
    const v = (i: number, c: number, vol: number): Bar => ({ ...bar(i, c, c, c, c), v: vol });
    const r = run10({ 162: v(162, 100, 1), 163: v(163, 110, 3) }, {}, 576);
    expect(r.vwap[161]).toBeNaN();
    expect(r.vwap[162]).toBe(100);
    expect(r.vwap[163]).toBe(107.5);
    expect(r.vwap[449]).toBeNaN();
    expect(r.vwap[450]).toBeCloseTo(100, 9);
  });
  it('a close beyond the range on the wrong side of the VWAP waits, and does not use up the side', () => {
    // Heavy trading at 130 lifts the VWAP above the breakout close.
    const heavy = { 164: { ...bar(164, 100, 130, 100, 105), v: 500 }, 165: up(165) };
    const r = run10(heavy, {}, 166);
    expect(r.trades).toEqual([]);
    expect(r.vwap[165]).toBeGreaterThan(111);
    const b = data(heavy, 166);
    expect(orbBreakState(b, r, VWAP_ORB_DEFAULTS, M5)).toMatchObject({ near: 1, text: 'beyond the range, waits for the upper side of the VWAP' });
    expect(run10({ ...heavy, 166: bar(166, 111, 116, 110, 115) }, {}, 167).trades.map((t) => t.i)).toEqual([166]);
  });
  it('no volume, no trades; flat at 15:45', () => {
    const still = data({ 164: up(164) }).map((x) => ({ ...x, v: 0 }));
    expect(runOrbBreak(still, VWAP_ORB_DEFAULTS, M5).trades).toEqual([]);
    const hold = Object.fromEntries(Array.from({ length: 80 }, (_, k) => [165 + k, bar(165 + k, 111, 112, 109, 111)]));
    expect(run10({ 164: up(164), ...hold }).trades[0]).toMatchObject({ exitI: 236, timed: true });
  });
  it('never repaints', () => {
    const b = walk(3000), find = (n: number) => runOrbBreak(b.slice(0, n), VWAP_ORB_DEFAULTS, M5).trades.map((t) => [t.i, t.dir, t.stop, t.target]);
    const all = find(3000);
    expect(all.length).toBeGreaterThan(5);
    for (const n of [1100, 1777, 2501]) expect(find(n)).toEqual(all.filter((t) => t[0] < n));
  });
  it('fits 1m, 2m, 5m and 10m charts only; settings and alerts', () => {
    expect([1, 2, 5, 10].map((m) => orbBreakProblem(VWAP_ORB_DEFAULTS, m * 60_000))).toEqual(['', '', '', '']);
    expect(orbBreakProblem(VWAP_ORB_DEFAULTS, 900_000)).toMatch(/faster chart/);
    expect(VWAP_ORB_GROUPS.flatMap((g) => g[1].map((f) => f.k as string)).sort()).toEqual(Object.keys(VWAP_ORB_UI).filter((k) => k !== 'enabled').sort());
    expect(loadTool(JSON.stringify(VWAP_ORB_UI), VWAP_ORB_UI, VWAP_ORB_GROUPS)).toEqual(VWAP_ORB_UI);
    const text = orbBreakAlertText('VWAP ORB', { i: 1, dir: 1, entry: 2000, stop: 1990, target: 2010 }, 'NQ', (v) => v.toFixed(2));
    expect(strategyOfText(text)).toBe('VWAP ORB');
    expect(planFromText(text)).toMatchObject({ entry: 2000, stop: 1990, target: 2010 });
  });
});

describe('EMA ORB', () => {
  it('has the script\'s defaults, and settings that load', () => {
    expect(EMA_ORB_DEFAULTS).toEqual({ from: '0930', minutes: 15, emaLen: 50, rr: 10, hours: true, first: '0930', last: '1600', flat: '1600', perDay: 0 });
    expect(EMA_ORB_GROUPS.flatMap((g) => g[1].map((f) => f.k as string)).sort()).toEqual(Object.keys(EMA_ORB_UI).filter((k) => k !== 'enabled').sort());
    expect(strategyOfText(orbBreakAlertText('EMA ORB', { i: 1, dir: 1, entry: 2000, stop: 1990, target: 2100 }, 'NQ', String))).toBe('EMA ORB');
  });
  it('enters on the right side of the EMA only, 10 × the risk, never before bar 200, closed by 16:00', () => {
    const b = walk(6000), r = runOrbBreak(b, EMA_ORB_DEFAULTS, M5), all = runOrbBreak(b, { ...EMA_ORB_DEFAULTS, emaLen: undefined }, M5);
    expect(r.trades.length).toBeGreaterThan(8);
    expect(r.trades).not.toEqual(all.trades.filter((t) => t.i >= 200));
    for (const t of r.trades) {
      expect((t.entry - r.ema[t.i]) * t.dir).toBeGreaterThan(0);
      expect(t.target).toBeCloseTo(t.entry + 10 * (t.entry - t.stop), 9);
      expect(t.i).toBeGreaterThanOrEqual(200);
      expect(t.exitI! - t.i).toBeLessThan(76);
    }
    for (const n of [2100, 3777]) expect(runOrbBreak(b.slice(0, n), EMA_ORB_DEFAULTS, M5).trades.map((t) => t.i)).toEqual(r.trades.filter((t) => t.i < n).map((t) => t.i));
  });
  it('a breakout on the wrong side of the EMA waits and keeps its side', () => {
    // A long fall into the session keeps the EMA far above the range.
    const b = Array.from({ length: 451 + 5 }, (_, i) => (i < 440 ? bar(i, 300 - i / 3, 301 - i / 3, 299 - i / 3, 300 - i / 3) : bar(i, 100, 104, 96, 100)));
    b[454] = bar(454, 100, 107, 99, 106);
    const r = runOrbBreak(b.slice(0, 455), EMA_ORB_DEFAULTS, M5);
    expect(r.ema[454]).toBeGreaterThan(106);
    expect(r.trades.filter((t) => t.i === 454)).toEqual([]);
    expect(orbBreakState(b.slice(0, 455), r, EMA_ORB_DEFAULTS, M5)).toMatchObject({ near: 1, text: 'beyond the range, waits for a close above the EMA 50' });
  });
});

describe('ORB 2R', () => {
  const D2 = ORB_2R_DEFAULTS;
  const go = (over: Record<number, Bar>, p: Partial<OrbBreakParams> = {}, n = 288) => runOrbBreak(data(over, n), { ...D2, ...p }, M5);
  it('enters on the close beyond the range with twice the risk as target', () => {
    const r = go({ 165: up(165), 166: bar(166, 111, 154, 110, 150) });
    expect(r.trades).toEqual([{ i: 165, dir: 1, entry: 111, stop: 90, target: 153, exitI: 166, win: true, r: 2 }]);
    expect(go({ 165: down(165) }).trades[0]).toMatchObject({ dir: -1, entry: 89, stop: 110, target: 47 });
  });
  it('the same side again after the trade ended, on a fresh break only', () => {
    // 166 stops the long and closes above the range; 167 stays above it; only 169 comes from inside.
    const over = { 165: up(165), 166: bar(166, 111, 113, 89, 112), 167: up(167), 169: up(169) };
    expect(go(over).trades.map((t) => [t.i, t.exitI])).toEqual([[165, 166], [169, 239]]);
    expect(go(over, { perDay: 1 }).trades.map((t) => t.i)).toEqual([165]);
  });
  it('the bar that ends a trade does not open the next one', () => {
    expect(go({ 165: up(165), 166: bar(166, 111, 112, 88, 89), 167: down(167), 170: down(170) }).trades.map((t) => [t.i, t.dir])).toEqual([[165, 1], [170, -1]]);
  });
  it('a break during a trade does not count for the daily limit', () => {
    const r = go({ 165: up(165), 170: up(170), 171: bar(171, 111, 112, 89, 100), 175: up(175) }, { perDay: 2 });
    expect(r.trades.map((t) => t.i)).toEqual([165, 175]);
  });
  it('hours count at the close, both ends included; flat at 16:00; no entry on the closing bar', () => {
    expect(go({ 167: up(167) }, { first: '1000' }).trades.map((t) => t.i)).toEqual([167]);
    expect(go({ 166: up(166) }, { first: '1000' }).trades).toEqual([]);
    expect(go({ 167: up(167) }, { last: '1000' }).trades.map((t) => t.i)).toEqual([167]);
    expect(go({ 168: up(168) }, { last: '1000' }).trades).toEqual([]);
    expect(go({ 238: up(238) }).trades[0]).toMatchObject({ i: 238, exitI: 239, timed: true });
    expect(go({ 239: up(239) }).trades).toEqual([]);
  });
  it('Monday to Friday, without a warm-up', () => {
    const shift = (days: number) => runOrbBreak(data({ 165: up(165) }).map((x) => ({ ...x, t: x.t + days * 86_400_000 })), D2, M5).trades.length;
    // T0 is a Monday.
    expect([0, 1, 2, 3, 4, 5, 6, 7].map(shift)).toEqual([1, 1, 1, 1, 1, 0, 0, 1]);
    expect(runOrbBreak(data({ 165: up(165) }).slice(160), D2, M5).trades).toHaveLength(1);
  });
  it('agrees with a direct reading of the script on random data, and never repaints', () => {
    const b = walk(6000);
    const out: Array<[number, number, number | undefined, number | undefined]> = [];
    let hi = NaN, lo = NaN, side = 0, e = 0, s = 0, tg = 0, date = '', at = 0;
    b.forEach((x, i) => {
      const ny = new Date(x.t - 4 * 3_600_000), m = ny.getUTCHours() * 60 + ny.getUTCMinutes(), wd = ny.getUTCDay() % 6 !== 0;
      if (ny.toISOString().slice(0, 10) !== date) [date, hi, lo, side] = [ny.toISOString().slice(0, 10), NaN, NaN, 0];
      if (wd && m >= 570 && m < 585) [hi, lo] = [Math.max(hi || -Infinity, x.h), Math.min(lo || Infinity, x.l)];
      const flat = !side;
      if (side) {
        const stop = side === 1 ? x.l <= s : x.h >= s, win = !stop && (side === 1 ? x.h >= tg : x.l <= tg);
        if (stop || win || m + 5 >= 960) {
          out[at][2] = i;
          out[at][3] = stop ? -1 : win ? 2 : ((x.c - e) * side) / Math.abs(e - s);
          side = 0;
        }
      }
      if (!flat || !wd || m < 585 || m + 5 >= 960 || Number.isNaN(hi)) return;
      const L = x.c > hi && b[i - 1].c <= hi, S = x.c < lo && b[i - 1].c >= lo;
      if (!L && !S) return;
      [side, e, s] = [L ? 1 : -1, x.c, L ? lo : hi];
      tg = e + side * Math.abs(e - s) * 2;
      at = out.push([i, side, undefined, undefined]) - 1;
    });
    const r = runOrbBreak(b, D2, M5).trades;
    expect(r.length).toBeGreaterThan(15);
    expect(r.map((t) => [t.i, t.dir, t.exitI])).toEqual(out.map((t) => t.slice(0, 3)));
    r.forEach((t, k) => t.r !== undefined && expect(t.r).toBeCloseTo(out[k][3]!, 9));
    for (const n of [2100, 3777]) expect(runOrbBreak(b.slice(0, n), D2, M5).trades.map((t) => t.i)).toEqual(r.filter((t) => t.i < n).map((t) => t.i));
  });
  it('states, settings and alerts', () => {
    const st = (over: Record<number, Bar>, n: number, p: Partial<OrbBreakParams> = {}) => {
      const q = { ...D2, ...p }, b = data(over, n);
      return orbBreakState(b, runOrbBreak(b, q, M5), q, M5);
    };
    const sat = data({}, 170).map((x) => ({ ...x, t: x.t + 5 * 86_400_000 }));
    expect(orbBreakState(sat, runOrbBreak(sat, D2, M5), D2, M5).text).toBe('no trades at the weekend');
    expect(st({}, 170).text).toBe('waits for a close beyond the range');
    expect(st({ 169: up(169) }, 170)).toMatchObject({ near: 0, text: 'beyond the range, needs a close back inside first' });
    expect(st({ 165: up(165) }, 170, { perDay: 1 }).text).toBe('done for this session');
    expect(st({}, 166, { first: '1000' }).text).toBe('no entries before 10:00');
    expect(st({}, 167, { first: '1000' }).text).toBe('waits for a close beyond the range');
    expect(ORB_2R_GROUPS.flatMap((g) => g[1].map((f) => f.k as string)).sort()).toEqual(Object.keys(ORB_2R_UI).filter((k) => k !== 'enabled' && k !== 'again').sort());
    expect(loadTool(JSON.stringify(ORB_2R_UI), ORB_2R_UI, ORB_2R_GROUPS)).toEqual(ORB_2R_UI);
    const text = orbBreakAlertText('ORB 2R', { i: 1, dir: 1, entry: 2000, stop: 1990, target: 2020 }, 'NQ', (v) => v.toFixed(2));
    expect(strategyOfText(text)).toBe('ORB 2R');
    expect(planFromText(text)).toMatchObject({ entry: 2000, stop: 1990, target: 2020 });
  });
});
