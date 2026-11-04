import { describe, expect, it } from 'vitest';
import type { CBar, CBubble, CLevels, Callout } from '../src/indicators/vpCallouts';
import { DEFAULT_CALLOUTS, detectCallouts, simulateEntry } from '../src/indicators/vpCallouts';
import { DEFAULT_SCAN_RULE, emaOf, patternsOf, ruleLabel, scanVpEntries, sessionVwap, simulateScan } from '../src/indicators/vpScanner';
import type { ScanEntry, ScanRule } from '../src/indicators/vpScanner';

const H = 900_000;
/** Flat bars around 100 (range 1) with a given close series. */
const barsOf = (closes: number[], t0 = Date.UTC(2026, 9, 2)): CBar[] =>
  closes.map((c, i) => ({ t: t0 + i * H, o: closes[i - 1] ?? c, h: Math.max(c, closes[i - 1] ?? c) + 0.5, l: Math.min(c, closes[i - 1] ?? c) - 0.5, c, v: 10, delta: 0 }));
const levelsOf = (n: number, L: Partial<CLevels> = {}): CLevels[] => Array.from({ length: n }, () => ({ pvah: 105, pval: 95, ppoc: 100, poc: 100, ...L }));

const ref = (kind: Callout['kind'], dir: 1 | -1, bar: number, level?: Callout['level']): Callout => ({ kind, dir, bar, at: bar, price: 100, title: kind, body: '', level, evidence: { bars: [bar] } });
/** An ENTRY callout at bar `at` with optional exhaustion. */
function entry(at: number, dir: 1 | -1, opts: { exh?: boolean; level?: 'VAH' | 'VAL' | 'POC' | 'pPOC'; price?: number; stop?: number; target?: number; setupBar?: number } = {}): Callout {
  const level = { name: opts.level ?? (dir < 0 ? 'VAH' : 'VAL'), price: 100 } as const;
  const setup = ref('absorption', dir, opts.setupBar ?? at - 2, level);
  const control: Callout = { ...ref('control', dir, at), evidence: { refs: [setup], bars: [setup.bar, at] } };
  const refs = opts.exh ? [setup, ref('exhaustion', dir, at - 1), control] : [setup, control];
  const price = opts.price ?? 100;
  const stop = opts.stop ?? price - dir * 1;
  const target = opts.target ?? price + dir * 2;
  const risk = Math.abs(price - stop);
  return {
    kind: 'entry',
    dir,
    bar: at,
    at,
    price,
    title: 'ENTRY',
    body: '',
    level,
    evidence: { refs, bars: opts.exh ? [setup.bar, at - 1, at] : [setup.bar, at] },
    entry: { price, stop, target, targetName: 'POC', rr: Math.abs(target - price) / risk, risk },
  };
}
const rule = (r: Partial<ScanRule>): ScanRule => ({ ...DEFAULT_SCAN_RULE, ...r });

describe('TM VP Suite scanner — filters', () => {
  const bars = barsOf(Array.from({ length: 60 }, () => 100));
  const lv = levelsOf(60);

  it('pattern: full needs an exhaustion, two takes any setup + control', () => {
    const calls = [entry(30, 1, { exh: true }), entry(40, -1)];
    expect(patternsOf(calls[0])).toEqual(['absorption', 'exhaustion', 'control']);
    expect(scanVpEntries(bars, calls, lv, rule({ pattern: 'full' })).map((e) => e.at)).toEqual([30]);
    const two = scanVpEntries(bars, calls, lv, rule({ pattern: 'two' }));
    expect(two.map((e) => e.at)).toEqual([30, 40]);
    expect(two[1].patterns).toEqual(['absorption', 'control']);
    expect(two[0].reasons.join(' | ')).toContain('patterns: absorption + exhaustion + control');
  });

  it('location: edge keeps VAH / VAL / pPOC setups and drops the developing POC', () => {
    const calls = [entry(30, 1, { level: 'POC' }), entry(35, 1, { level: 'pPOC' }), entry(40, -1, { level: 'VAH' })];
    expect(scanVpEntries(bars, calls, lv, rule({ pattern: 'two', location: 'edge' })).map((e) => e.at)).toEqual([35, 40]);
    expect(scanVpEntries(bars, calls, lv, rule({ pattern: 'two', location: 'any' }))).toHaveLength(3);
  });

  it('trend ema: only trades with the EMA slope (symmetric for longs and shorts)', () => {
    const up = barsOf(Array.from({ length: 60 }, (_, i) => 100 + i * 0.2));
    const calls = [entry(40, 1, { price: up[40].c, stop: up[40].c - 1, target: up[40].c + 2 }), entry(45, -1, { price: up[45].c, stop: up[45].c + 1, target: up[45].c - 2 })];
    const r = scanVpEntries(up, calls, levelsOf(60), rule({ pattern: 'two', trend: 'ema' }));
    expect(r.map((e) => [e.at, e.dir])).toEqual([[40, 1]]);
    const down = barsOf(Array.from({ length: 60 }, (_, i) => 100 - i * 0.2));
    const calls2 = [entry(40, 1, { price: down[40].c, stop: down[40].c - 1, target: down[40].c + 2 }), entry(45, -1, { price: down[45].c, stop: down[45].c + 1, target: down[45].c - 2 })];
    expect(scanVpEntries(down, calls2, levelsOf(60), rule({ pattern: 'two', trend: 'ema' })).map((e) => e.dir)).toEqual([-1]);
    // Too early for the EMA: rejected.
    expect(scanVpEntries(up, [entry(10, 1, { price: up[10].c, stop: up[10].c - 1 })], levelsOf(60), rule({ pattern: 'two', trend: 'ema' }))).toEqual([]);
  });

  it('trend vwap: long only above the UTC-day VWAP, short only below; VWAP resets each day', () => {
    const b = barsOf([...Array.from({ length: 96 }, () => 50), ...Array.from({ length: 10 }, (_, i) => 100 + i)]);
    const vw = sessionVwap(b);
    expect(vw[95]).toBeCloseTo(50);
    expect(vw[96]).toBeCloseTo((b[96].h + b[96].l + b[96].c) / 3); // new day: only its own bar
    const calls = [entry(100, 1, { price: b[100].c, stop: b[100].c - 1 }), entry(101, -1, { price: b[101].c, stop: b[101].c + 1 })];
    expect(scanVpEntries(b, calls, levelsOf(b.length), rule({ pattern: 'two', trend: 'vwap' })).map((e) => e.dir)).toEqual([1]);
  });

  it('ema helper', () => {
    expect(emaOf(barsOf([1, 1, 1]), 3)).toEqual([1, 1, 1]);
    expect(emaOf(barsOf([0, 2]), 3)[1]).toBeCloseTo(1);
  });
});

describe('TM VP Suite scanner — exits', () => {
  const bars = barsOf(Array.from({ length: 60 }, () => 100));
  const lv = levelsOf(60);

  it('callout exit keeps the callout stop / target', () => {
    const [e] = scanVpEntries(bars, [entry(30, -1, { stop: 101, target: 97 })], lv, rule({ pattern: 'two' }));
    expect(e).toMatchObject({ at: 30, dir: -1, entry: 100, stop: 101, target: 97, rr: 3, risk: 1 });
  });

  it('va exit targets the opposite prior value-area edge and skips when < 1 R away', () => {
    const [e] = scanVpEntries(bars, [entry(30, -1, { stop: 101 })], lv, rule({ pattern: 'two', exit: 'va' }));
    expect(e).toMatchObject({ target: 95, targetName: 'VAL', rr: 5 });
    expect(scanVpEntries(bars, [entry(30, -1, { stop: 108 })], lv, rule({ pattern: 'two', exit: 'va', maxRiskAtr: 100 }))).toEqual([]);
  });

  it('fixed R exit: stop beyond the extreme since the setup + 0.1 ATR, target k R', () => {
    const [e] = scanVpEntries(bars, [entry(30, 1, { setupBar: 27 })], lv, rule({ pattern: 'two', exit: '2R' }));
    // Bars 27…30 have low 99.5; ATR of flat range-1 bars = 1.
    expect(e.stop).toBeCloseTo(99.5 - 0.1);
    expect(e.target).toBeCloseTo(100 + 2 * 0.6);
    expect(e.rr).toBeCloseTo(2);
    expect(e.targetName).toBe('2R');
  });

  it('skips stops further than maxRiskAtr', () => {
    expect(scanVpEntries(bars, [entry(30, 1, { stop: 90 })], lv, rule({ pattern: 'two' }))).toEqual([]);
  });

  it('simulation: stop first when a bar touches both; costs in R; time exit; undefined when unresolved', () => {
    const e: ScanEntry = { at: 0, t: 0, dir: 1, entry: 100, stop: 99, target: 102, targetName: '2R', risk: 1, rr: 2, patterns: [], reasons: [] };
    const b = (h: number, l: number, c = 100): CBar => ({ t: 0, o: 100, h, l, c, v: 1, delta: 0 });
    expect(simulateScan([b(100, 100), b(103, 98)], e, 48, 0)).toMatchObject({ exit: 'stop', r: -1 });
    const w = simulateScan([b(100, 100), b(100.5, 99.5), b(102, 100)], e, 48, 0.001)!;
    expect(w.exit).toBe('target');
    expect(w.gross).toBe(2);
    expect(w.r).toBeCloseTo(2 - 0.1);
    expect(simulateScan([b(100, 100), b(101, 99.5, 100.5), b(101, 99.5, 101)], e, 2, 0)).toMatchObject({ exit: 'time', r: 1, bars: 2 });
    expect(simulateScan([b(100, 100), b(101, 99.5)], e, 48, 0)).toBeUndefined();
  });

  it('labels', () => {
    expect(ruleLabel(DEFAULT_SCAN_RULE)).toBe('full · trend none · loc any · exit callout');
  });
});

describe('TM VP Suite scanner — on real detectCallouts output', () => {
  // Deterministic random walk with bubbles, enough to produce callouts.
  let s = 7;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const n = 600;
  const bars: CBar[] = [];
  let p = 100;
  for (let i = 0; i < n; i++) {
    const o = p;
    p += (rnd() - 0.5) * 2;
    const h = Math.max(o, p) + rnd();
    const l = Math.min(o, p) - rnd();
    bars.push({ t: Date.UTC(2026, 9, 2) + i * H, o, h, l, c: p, v: 100 + rnd() * 50, delta: (rnd() - 0.5) * 100 });
  }
  const bubbles: CBubble[][] = bars.map((b, i) =>
    rnd() < 0.5 ? [{ id: i, bar: i, side: rnd() < 0.5 ? 'buy' : 'sell', size: 50, vwap: rnd() < 0.5 ? b.h - 0.1 : b.l + 0.1, high: b.h, low: b.l }] : [],
  );
  const levels: CLevels[] = bars.map((_, i) => {
    const w = bars.slice(Math.max(0, i - 96), i + 1);
    const c = w.map((x) => x.c).sort((a, b) => a - b);
    return { pvah: c[Math.floor(c.length * 0.85)], pval: c[Math.floor(c.length * 0.15)], ppoc: c[Math.floor(c.length / 2)], poc: bars[i].c };
  });
  const P = { ...DEFAULT_CALLOUTS, tick: 0.01, requireExhaustion: false };
  const calls = detectCallouts(bars, bubbles, levels, P);

  it('pattern full equals detectCallouts with requireExhaustion: true; callout exit simulates like simulateEntry', () => {
    const full = detectCallouts(bars, bubbles, levels, { ...P, requireExhaustion: true }).filter((c) => c.kind === 'entry');
    const scan = scanVpEntries(bars, calls, levels, rule({ pattern: 'full' }));
    expect(scan.map((e) => [e.at, e.dir])).toEqual(full.map((c) => [c.at, c.dir]));
    for (let k = 0; k < full.length; k++) expect(simulateScan(bars, scan[k], 48, 0.0008)?.r).toBeCloseTo(simulateEntry(bars, full[k], 48, 0.0008)?.r ?? NaN);
    expect(scanVpEntries(bars, calls, levels, rule({ pattern: 'two' })).length).toBeGreaterThanOrEqual(scan.length);
    expect(calls.some((c) => c.kind === 'entry')).toBe(true);
  });

  it('no look-ahead: scanning a prefix of closed bars gives the same opportunities up to its end', () => {
    for (const r of [rule({ pattern: 'two', trend: 'ema', exit: '2R' }), rule({ pattern: 'two', trend: 'vwap', exit: 'va' }), rule({ pattern: 'two', location: 'edge', exit: '1R' })]) {
      const all = scanVpEntries(bars, calls, levels, r);
      for (const cut of [200, 350, 480]) {
        const pc = detectCallouts(bars.slice(0, cut + 1), bubbles.slice(0, cut + 1), levels.slice(0, cut + 1), P);
        const part = scanVpEntries(bars.slice(0, cut + 1), pc, levels.slice(0, cut + 1), r);
        expect(part.map((e) => ({ ...e, reasons: undefined, level: undefined }))).toEqual(all.filter((e) => e.at <= cut).map((e) => ({ ...e, reasons: undefined, level: undefined })));
      }
    }
  });
});
