import { describe, expect, it } from 'vitest';
import { MAGE_DEFAULTS, type MageBar, mageLive, type MageParams, parseMageSession, runCdxMage } from '../src/indicators/cdxMage';
import { strategyOfText } from '../src/notify/rules';
import { loadMageUi, mageAlertText } from '../src/ui/cdxMageMount';

const M = 60_000;
const TF = 15 * M;
/** 9:30 New York on Wed 14 Jan 2026 (EST) and Wed 15 Jul 2026 (EDT). */
const WINTER = Date.UTC(2026, 0, 14, 14, 30);
const SUMMER = Date.UTC(2026, 6, 15, 13, 30);
const P = (o: Partial<MageParams> = {}): MageParams => ({ ...structuredClone(MAGE_DEFAULTS), ...o });
const bars = (t0: number, hlc: Array<[number, number, number]>): MageBar[] => hlc.map(([h, l, c], i) => ({ t: t0 + i * TF, o: c, h, l, c }));
/** Range 100–110, a close above, a new high, a close below (rotation), a new low, then a close back above. */
const DAY: Array<[number, number, number]> = [[108, 100, 105], [110, 102, 106], [109, 101, 108], [112, 106, 111], [115, 110, 109], [109, 98, 99], [101, 97, 100], [112, 99, 111]];

describe('CDX Mage sessions', () => {
  it('reads HHMM-HHMM and refuses anything else', () => {
    expect(parseMageSession('2030-0000')).toEqual([1230, 0]);
    expect(parseMageSession(' 0930-1000 ')).toEqual([570, 600]);
    for (const s of ['', '9:30-10:00', '2500-2600', '0930-0930', '0960-1000']) expect(parseMageSession(s), s).toBeUndefined();
  });
  it.each([['winter', WINTER], ['summer', SUMMER]])('builds the New York range from its own two bars (%s)', (_n, t0) => {
    const r = runCdxMage(bars(t0, DAY), P(), TF);
    expect(r.boxes).toEqual([{ id: 'ny', t0, t1: t0 + 2 * TF, hi: 110, lo: 100 }]);
  });
  it('runs Asia across midnight and stops at 00:00', () => {
    const t0 = Date.UTC(2026, 0, 15, 1, 0); // 20:00 New York
    const flat: Array<[number, number, number]> = Array.from({ length: 16 }, () => [110, 100, 105]);
    const at = (k: number) => runCdxMage(bars(t0, flat.map((x, i) => (i === k ? [112, 100, 111] : x))), P(), TF).events.map((e) => e.id);
    expect(at(15)).toEqual(['asia']); // 23:45
    expect(runCdxMage(bars(t0, [...flat, [112, 100, 111]]), P(), TF).events).toEqual([]); // 00:00
  });
  it('has nothing on daily charts or for a session that is off', () => {
    expect(runCdxMage(bars(WINTER, DAY), P(), 1440 * M).boxes).toEqual([]);
    const p = P();
    p.ny.on = false;
    expect(runCdxMage(bars(WINTER, DAY), p, TF).events).toEqual([]);
  });
});

describe('CDX Mage breaks', () => {
  const r = runCdxMage(bars(WINTER, DAY), P(), TF);
  it('marks one break, one rotation and the new extremes', () => {
    expect(r.events.map((e) => [e.kind, e.i, e.dir])).toEqual([['up', 3, 1], ['extreme', 4, 1], ['rotation', 5, -1], ['extreme', 6, -1]]);
    expect(r.sessions.ny).toMatchObject({ breaks: 1, rotations: 1, dir: -1, hi: 110, lo: 100 });
  });
  it('draws the range levels and fixed targets, to the end of the window', () => {
    expect(r.levels.map((l) => [l.kind, Number(l.p.toFixed(3)), (l.t0 - WINTER) / TF])).toEqual([
      ['fib', 106.18, 3], ['mid', 105, 3], ['fib', 103.82, 3], ['target', 112.72, 3], ['target', 116.18, 3], ['target', 97.28, 5], ['target', 93.82, 5],
    ]);
    expect(new Set(r.levels.map((l) => l.t1))).toEqual(new Set([WINTER + 8 * TF]));
  });
  it('a wick outside the range is not a break', () => expect(runCdxMage(bars(WINTER, [[110, 100, 105], [110, 100, 105], [115, 95, 110]]), P(), TF).events).toEqual([]));
  it('never changes a past signal when bars are added', () => {
    let s = 5;
    const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
    let c = 100;
    const b = bars(WINTER, Array.from({ length: 2000 }, () => ((c += rnd() - 0.5), [c + rnd(), c - rnd(), c])));
    const full = runCdxMage(b, P(), TF).events;
    expect(new Set(full.map((e) => e.kind)).size).toBe(6);
    for (const n of [500, 1111, 1700]) expect(runCdxMage(b.slice(0, n), P(), TF).events).toEqual(full.filter((e) => e.i < n));
  });
});

describe('CDX Mage three drive', () => {
  const zig = (hs: number[]) => bars(WINTER, hs.map((h) => [h, h - 1, h - 0.5]));
  it('needs three rising swing highs, known only when the third is confirmed', () => {
    const r = runCdxMage(zig([1, 5, 1, 6, 1, 7, 1]), P({ pivLen: 1 }), TF);
    expect(r.events.filter((e) => e.kind === 'sellDrive')).toEqual([{ kind: 'sellDrive', i: 6, at: 5, dir: -1 }]);
    expect(r.sessions.ny.drives).toBe(1);
  });
  it('finds three falling swing lows and can be switched off', () => {
    const hs = [9, 5, 9, 4, 9, 3, 9];
    expect(runCdxMage(zig(hs), P({ pivLen: 1 }), TF).events.some((e) => e.kind === 'buyDrive' && e.at === 5)).toBe(true);
    expect(runCdxMage(zig(hs), P({ pivLen: 1, drives: false }), TF).events.some((e) => e.kind === 'buyDrive')).toBe(false);
  });
});

describe('CDX Mage forming bar', () => {
  it('grows the range box without touching the closed result', () => {
    const b = bars(WINTER, DAY);
    const r = runCdxMage(b.slice(0, 1), P(), TF);
    const l = mageLive(r, b[1], P(), TF);
    expect(l.boxes).toEqual([{ id: 'ny', t0: WINTER, t1: WINTER + 2 * TF, hi: 110, lo: 100 }]);
    expect(r.boxes[0].hi).toBe(108);
  });
  it('carries the levels along but gives no break', () => {
    const b = bars(WINTER, DAY);
    expect(mageLive(runCdxMage(b.slice(0, 3), P(), TF), b[3], P(), TF).sessions.ny).toMatchObject({ at: 'window', dir: 0, breaks: 0 });
    const r = runCdxMage(b.slice(0, 4), P(), TF);
    expect([...mageLive(r, b[4], P(), TF).levelEnd.values()]).toEqual(Array(5).fill(WINTER + 5 * TF));
  });
});

describe('CDX Mage window', () => {
  it('falls back to the script defaults for damaged settings', () => {
    for (const raw of [null, 'x', 'null', '[]']) expect(loadMageUi(raw).p).toEqual(MAGE_DEFAULTS);
    const s = loadMageUi(JSON.stringify({ enabled: true, colors: { asia: 'red"' }, p: { pivLen: 0, ny: { range: '<b>', window: '1000-1500' } } }));
    expect([s.enabled, s.p.pivLen, s.p.ny.range, s.p.ny.window, s.colors.asia]).toEqual([true, 1, '0930-1000', '1000-1500', '#9c27b0']);
  });
  it('alerts belong to CDX Mage, not CDX', () => {
    const t = mageAlertText({ kind: 'rotation', i: 1, at: 1, dir: -1, id: 'london' }, 'XAUUSD', '2650');
    expect(t).toBe('CDX Mage · London rotation break down · XAUUSD · close 2650');
    expect(strategyOfText(t)).toBe('CDX Mage');
    expect(strategyOfText('CDX LONG on XAUUSD @ 1')).toBe('CDX');
  });
});
