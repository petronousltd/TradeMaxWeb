import { describe, expect, it } from 'vitest';
import type { Bar } from '../src/indicators/barTools';
import { CRT_CORE_DEFAULTS, type CrtCoreParams, crtCoreFrames, crtCoreRecord, crtCoreTest, runCrtCore } from '../src/indicators/crtCore';
import { strategyOfText, planFromText } from '../src/notify/rules';
import { loadTool } from '../src/ui/chartTool';
import { CRT_CORE_GROUPS, CRT_CORE_UI, crtCoreAlertText } from '../src/ui/crtCoreMount';

const M = 60_000, H = 60 * M;
/** Wednesday 18:00 New York (winter time). */
const T0 = Date.UTC(2026, 10, 18, 23, 0);
const one: CrtCoreParams = { ...CRT_CORE_DEFAULTS, tf1: H, tf2: 0, tf3: 0 };
type C = [o: number, h: number, l: number, c: number];
const bars = (list: C[], tf: number, t0 = T0): Bar[] => list.map(([o, h, l, c], i) => ({ t: t0 + i * tf, o, h, l, c, v: 1 }));
// A bearish mother (range 100–110), then a sweep of its low that closes back inside.
const mother: C = [109, 110, 100, 101], sweep: C = [101, 104, 98, 102], quiet: C = [102, 104, 101, 103];

describe('CRT Core: the two candles', () => {
  const m = { o: 109, h: 110, l: 100, c: 101, whole: true };
  const t = (k: Partial<{ h: number; l: number; c: number }>, p: Partial<CrtCoreParams> = {}, mm = {}) => crtCoreTest({ ...m, ...mm }, { h: 104, l: 98, c: 102, ...k }, { ...one, ...p });
  it('long after a low sweep, short after a high sweep', () => {
    expect(t({})).toBe(1);
    expect(t({ h: 112, l: 105, c: 108 })).toBe(-1);
  });
  it('refuses the wrong close, a double sweep and no sweep', () => {
    expect(t({ c: 100 })).toBe(0);
    expect(t({ c: 105 })).toBe(1);
    expect(t({ h: 106, c: 105.1 })).toBe(0);
    expect(t({ h: 110 })).toBe(0);
    expect(t({ l: 100 })).toBe(0);
  });
  it('mother: long wick, no body, not whole', () => {
    expect(t({}, { maxWick: 12 })).toBe(0);
    expect(t({}, { maxWick: 12.5 })).toBe(1);
    expect(t({}, {}, { o: 101 })).toBe(0);
    expect(t({}, {}, { whole: false })).toBe(0);
  });
  it('reversal and continuation switches', () => {
    expect(t({}, { rev: false })).toBe(0);
    expect(t({}, { cont: false })).toBe(1);
    expect(t({}, { cont: false }, { o: 101, c: 109 })).toBe(0);
  });
});

describe('CRT Core: a set-up\'s life', () => {
  const run = (rest: C[], p = one) => runCrtCore(bars([mother, sweep, ...rest], H), p, H);
  it('levels', () => {
    const { setups, frames } = run([]);
    expect(setups).toHaveLength(1);
    expect(setups[0]).toMatchObject({ dir: 1, reversal: true, from: 0, i: 1, edge: 110, wick: 98, fail: 97, hit: false, reached: false });
    expect(frames[0].live).toBe(setups[0]);
  });
  it('fails at the fail level, also on the candle that touches the edge', () => {
    expect(run([quiet, [103, 104, 97, 99]]).setups[0]).toMatchObject({ end: 3, result: 'failed', outside: [[3, 3]] });
    const both = run([[103, 111, 96, 100.5]]).setups;
    expect(both[0]).toMatchObject({ end: 2, result: 'failed' });
    expect(crtCoreRecord(both)).toEqual({ hit: 0, of: 1 });
  });
  it('edge first, then failed; and done below the wick', () => {
    const s = run([[103, 111, 102, 109], [109, 109, 97, 101]]).setups;
    expect(s[0]).toMatchObject({ hit: true, reached: true, end: 3, result: 'reached, then failed' });
    expect(crtCoreRecord(s)).toEqual({ hit: 1, of: 1 });
    expect(run([[103, 111, 102, 109], [109, 109, 97.5, 101]]).setups[0]).toMatchObject({ end: 3, result: 'done' });
    expect(run([[102, 104, 97.5, 101]]).setups[0].end).toBeUndefined();
  });
  it('the fail level shows only while closing outside', () => {
    expect(run([[102, 103, 98.5, 99], [99, 100, 98.5, 99.5], [99, 102, 98.5, 101], quiet, [101, 102, 98.5, 99]]).setups[0].outside).toEqual([[2, 4], [6, 6]]);
  });
  it('a new set-up waits for the edge, then replaces the old one', () => {
    const again: C[] = [[105, 105.5, 100.2, 101], [101, 103, 99, 102]];
    expect(run(again).setups).toHaveLength(1);
    const s = run([[103, 111, 102, 109], ...again]).setups;
    expect(s.map((x) => [x.i, x.result])).toEqual([[1, 'reached'], [4, undefined]]);
  });
  it('repeats and Off are dropped; a chart that is too big gives nothing', () => {
    expect(crtCoreFrames({ tf1: H, tf2: H, tf3: 0 })).toEqual([H]);
    expect(runCrtCore(bars([mother, sweep], 2 * H), one, 2 * H)).toMatchObject({ setups: [], frames: [{ ok: false }] });
  });
});

describe('CRT Core: building candles', () => {
  it('4h candles start at 18:00 New York in winter and summer', () => {
    for (const t0 of [T0, Date.UTC(2026, 6, 15, 22, 0)]) {
      const list: C[] = [[109, 110, 106, 107], [107, 108, 104, 105], [105, 106, 102, 103], [103, 104, 100, 101], [101, 102, 98, 99], [99, 101, 98.5, 100.5], [100.5, 104, 100, 103], [103, 103, 101, 102]];
      const s = runCrtCore(bars(list, H, t0), { ...one, tf1: 4 * H }, H).setups;
      expect(s).toMatchObject([{ from: 0, i: 7, hi: 110, lo: 100, dir: 1 }]);
    }
  });
  it('a chart that starts inside a candle does not use that candle', () => {
    expect(runCrtCore(bars([mother, mother, sweep], 30 * M, T0 + 30 * M), one, 30 * M).setups).toEqual([]);
  });
  it('with a 17:00 break the last 4h candle closes at 17:00, without one an hour later', () => {
    const flat = (n: number, c: C): C[] => Array.from({ length: n }, () => c);
    // 18:00 to 17:00 = 23 bars; the mother is 10:00–14:00 and the sweep comes after 14:00.
    const day: C[] = [...flat(16, [109, 109, 108, 109]), mother, ...flat(3, [101, 102, 100.5, 101]), sweep, quiet, quiet];
    const at = day.length;
    const b = [...bars(day, H), ...bars([quiet, quiet], H, T0 + 24 * H)];
    expect(runCrtCore(b, { ...one, tf1: 4 * H }, H).setups.map((s) => s.i)).toEqual([at - 1]);
    const through = bars([...day, quiet, quiet], H);
    expect(runCrtCore(through, { ...one, tf1: 4 * H }, H).setups.map((s) => s.i)).toEqual([at]);
  });
  it('no repainting: a longer history keeps every earlier set-up', () => {
    let s = 7, p = 100;
    const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const b = Array.from({ length: 6000 }, (_, i): Bar => {
      const o = p, c = o + (rnd() - 0.5);
      p = c;
      return { t: T0 + i * 5 * M, o, h: Math.max(o, c) + rnd() * 0.2, l: Math.min(o, c) - rnd() * 0.2, c, v: 1 };
    });
    const id = (n: number) => runCrtCore(b.slice(0, n), CRT_CORE_DEFAULTS, 5 * M).setups.map((x) => `${x.tf}|${x.i}|${x.dir}|${x.edge}`);
    const all = id(6000);
    expect(new Set(all.map((x) => x.split('|')[0])).size).toBe(3);
    for (const n of [1500, 3333, 5001]) expect(id(n)).toEqual(all.filter((x) => Number(x.split('|')[1]) < n));
    for (const f of [30 * M, H, 4 * H]) {
      const own = runCrtCore(b, CRT_CORE_DEFAULTS, 5 * M).setups.filter((x) => x.tf === f);
      own.slice(1).forEach((x, k) => expect(own[k].end).toBeLessThanOrEqual(x.i));
    }
  });
});

it('CRT Core: settings and alerts', () => {
  expect(CRT_CORE_GROUPS.flatMap((g) => g[1].map((f) => f.k as string)).sort()).toEqual(Object.keys(CRT_CORE_UI).filter((k) => k !== 'enabled').sort());
  expect(loadTool(JSON.stringify(CRT_CORE_UI), CRT_CORE_UI, CRT_CORE_GROUPS)).toEqual(CRT_CORE_UI);
  expect(loadTool('{"tf1":0,"tf2":"7","closeLimit":90}', CRT_CORE_UI, CRT_CORE_GROUPS)).toMatchObject({ tf1: 0, tf2: H, closeLimit: 50 });
  const { setups } = runCrtCore(bars([mother, sweep], H), one, H);
  const text = crtCoreAlertText(setups[0], 'XAUUSD', String);
  expect(text).toBe('CRT Core · 1h long reversal · XAUUSD · edge 110 · fail level 97');
  expect(strategyOfText(text)).toBe('CRT Core');
  expect(strategyOfText('CRT 1H confirmed')).toBe('CRT');
  expect(planFromText(text)).toBeUndefined();
});
