import { describe, expect, it } from 'vitest';
import { SA_PAIRS, type SBar } from '../src/indicators/statArb';
import type { SoloBar } from '../src/indicators/statSolo';
import { newSignals, scanFilterOf, scanPair, scanPairs, scanShows, scanSolo, scoreOf, SCAN_EXTRA_PAIRS, SOLO_PRESETS, starSignals, type ScanSig } from '../src/indicators/statScan';
import type { StarView } from '../src/ui/starCard';

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
const gauss = (r: () => number) => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());

/** y = 1.3·x + a reverting residual (bp). `kick` stretches the residual on the newest bars. */
function pair(n: number, seed = 3, kick = 0) {
  const r = rng(seed);
  const T0 = Date.UTC(2026, 0, 5, 15, 0);
  let cy = 100;
  let cx = 100;
  let res = 0;
  const y: SBar[] = [];
  const x: SBar[] = [];
  for (let i = 0; i < n; i++) {
    const t = T0 + i * 300_000;
    const rx = 5 * gauss(r);
    res = 2 * gauss(r) - 0.7 * res + (i >= n - 2 ? kick : 0);
    const ry = 1.3 * rx + res;
    const ny = cy * Math.exp(ry / 1e4);
    const nx = cx * Math.exp(rx / 1e4);
    y.push({ t, o: cy, h: Math.max(cy, ny), l: Math.min(cy, ny), c: ny, delta: 100 * ry });
    x.push({ t, o: cx, h: Math.max(cx, nx), l: Math.min(cx, nx), c: nx, delta: 100 * rx });
    cy = ny;
    cx = nx;
  }
  return [y, x];
}

function ou(n: number, seed: number, last = 0): SoloBar[] {
  const r = rng(seed);
  const c = [100];
  for (let i = 1; i < n; i++) c.push(c[i - 1] + 0.15 * (100 - c[i - 1]) + 0.6 * gauss(r));
  if (last) c[n - 1] += last;
  return c.map((v, i) => {
    const o = i ? c[i - 1] : v;
    return { t: Date.UTC(2026, 0, 5) + i * 60_000, o, h: Math.max(o, v) + 0.3, l: Math.min(o, v) - 0.3, c: v, v: 100, delta: v - o };
  });
}

const sig = (code: ScanSig['code'], side: 1 | -1 | 0 = 1, strength: 1 | 2 | 3 = 3): ScanSig => ({ code, side, strength, text: '', barsAgo: 0 });

describe('statScan', () => {
  it('lists every free-source pair plus the extra ones, no duplicate ids, no chart-only source', () => {
    const ps = scanPairs();
    const ids = ps.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const e of SCAN_EXTRA_PAIRS) expect(ids).toContain(e.id);
    expect(ps.every((p) => p.sources.every((s) => s.kind !== 'chart'))).toBe(true);
    expect(ps.length).toBeGreaterThan(SA_PAIRS.length);
    for (const e of SCAN_EXTRA_PAIRS) expect(SA_PAIRS.some((p) => p.id === e.id)).toBe(false);
  });

  it('scans a related pair: fit, z and records', () => {
    const h = scanPair(pair(1200))!;
    expect(h).toBeDefined();
    expect(h.r2).toBeGreaterThan(0.5);
    expect(Number.isFinite(h.z)).toBe(true);
    expect(h.bars).toBe(1200);
    expect(h.sigs.some((s) => s.code === 'WEAK')).toBe(false);
  });

  it('flags a stretched gap on the newest bar (ENTRY or STRETCH, side against the stretch)', () => {
    const h = scanPair(pair(1200, 3, 40))!;
    const s = h.sigs.find((x) => x.code === 'ENTRY' || x.code === 'STRETCH');
    expect(s).toBeDefined();
    // Target rich vs its hedge → sell the target.
    expect(s!.side).toBe(-1);
    expect(h.score).toBeGreaterThan(1);
  });

  it('marks unrelated legs WEAK', () => {
    const [y] = pair(1200, 3);
    const [x] = pair(1200, 99);
    const h = scanPair([y, x])!;
    expect(h.sigs.some((s) => s.code === 'WEAK')).toBe(true);
  });

  it('returns nothing when there is too little shared history', () => {
    expect(scanPair(pair(50))).toBeUndefined();
    expect(scanPair([pair(500)[0]])).toBeUndefined();
  });

  it('single asset: fair price, and a stretch / fade on a big last-bar move', () => {
    const calm = scanSolo(ou(800, 5))!;
    expect(calm).toBeDefined();
    expect(Number.isFinite(calm.fair)).toBe(true);
    const hit = scanSolo(ou(800, 5, 6))!;
    expect(Math.abs(hit.z)).toBeGreaterThan(Math.abs(calm.z));
    const s = hit.sigs.find((x) => x.code === 'FADE' || x.code === 'STRETCH' || x.code === 'TRAP');
    expect(s).toBeDefined();
    expect(s!.side).toBe(-1);
    expect(hit.score).toBeGreaterThan(calm.score);
  });

  it('single asset: too short a history gives nothing', () => {
    expect(scanSolo(ou(30, 1))).toBeUndefined();
  });

  it('score: strongest real signal first; WEAK / POOL alone do not count as signals', () => {
    expect(scoreOf([sig('ENTRY')], 0, 0)).toBeGreaterThan(scoreOf([sig('EARLY', 1, 2)], 4, 0));
    expect(scoreOf([sig('WEAK', 0, 1), sig('POOL', 1, 1)], 0, 0)).toBe(0);
  });

  it('filters', () => {
    expect(scanShows([sig('POOL', 1, 1)], 'signals')).toBe(false);
    expect(scanShows([sig('STRETCH', 1, 1)], 'signals')).toBe(true);
    expect(scanShows([sig('STRETCH', 1, 1)], 'act')).toBe(false);
    expect(scanShows([sig('FADE', -1)], 'act')).toBe(true);
    expect(scanShows([sig('FADE', -1)], 'buy')).toBe(false);
    expect(scanShows([sig('FADE', -1)], 'sell')).toBe(true);
    expect(scanShows(undefined, 'all')).toBe(true);
    expect(scanFilterOf('nope')).toBe('signals');
  });

  it('alerts only on signals new since the last scan (the first scan only seeds)', () => {
    const seen = new Map<string, string>();
    expect(newSignals(seen, [{ key: 'a', sigs: [sig('ENTRY')] }])).toHaveLength(0);
    expect(newSignals(seen, [{ key: 'a', sigs: [sig('ENTRY')] }])).toHaveLength(0);
    const n = newSignals(seen, [{ key: 'a', sigs: [sig('ENTRY'), sig('BREAKOUT', 1, 3)] }]);
    expect(n.map((x) => x.sig.code)).toEqual(['BREAKOUT']);
    // A watch-level signal never alerts.
    expect(newSignals(seen, [{ key: 'a', sigs: [sig('STRETCH', 1, 1)] }])).toHaveLength(0);
  });

  it('presets name a feed and symbols', () => {
    for (const p of SOLO_PRESETS) {
      expect(p.kind).toBeTruthy();
      expect(p.syms.length).toBeGreaterThanOrEqual(10);
    }
  });
it('★ pairs: the extra models run and give a regime summary', () => {
    const h = scanPair(pair(1200), {}, {}, 2, { names: ['Y', 'X'], mode: 'revert', tf: 300_000 })!;
    expect(h.star).toBeDefined();
    expect(['revert', 'trend', 'unclear']).toContain(h.star!.regime);
    expect(h.star!.use).toBeTruthy();
    // The plain scan has no ★ summary.
    expect(scanPair(pair(1200))!.star).toBeUndefined();
  });

  it('★ single asset: the extra models run', () => {
    const h = scanSolo(ou(800, 5, 6), {}, 3, { name: 'X', tf: 60_000 })!;
    expect(h.star).toBeDefined();
    expect(scanSolo(ou(800, 5))!.star).toBeUndefined();
  });

  it('★ regime switch and ML filter move the rank; bands become a signal', () => {
    const rec = (n: number, avg: number) => ({ n, hit: 0.5, avg, sum: n * avg });
    const v = (now: 'revert' | 'trend', p?: number): StarView => ({
      names: ['A', 'B'],
      regime: { now, z: 0, sw: { auto: rec(0, 0), fade: rec(0, 0), brk: rec(0, 0), skipped: 0 }, fade: 'pair reversion', brk: 'rally catcher' },
      bands: { b: { entry: 2, exit: 0, ins: rec(20, 3), oos: rec(10, 2), list: [], z: -2.5, side: 1 }, unit: 'spread' },
      meta: { m: { taken: rec(0, 0), skipped: rec(0, 0), all: rec(0, 0), p, rated: 40 }, what: 'pair signal', live: p !== undefined },
    });
    const fade = [sig('ENTRY', 1)];
    expect(starSignals(v('trend'), fade).star!.adj).toBeLessThan(0);
    expect(starSignals(v('revert'), fade).star!.adj).toBeGreaterThan(0);
    expect(starSignals(v('revert', 0.3), fade).star!.adj).toBeLessThan(starSignals(v('revert', 0.7), fade).star!.adj);
    const b = starSignals(v('revert'), fade).sigs.find((s) => s.code === 'BANDS')!;
    expect(b.side).toBe(1);
    expect(b.strength).toBe(3);
  });
});

