/**
 * DOL / SZS / CLC Model in the Report (src/report/strategiesModels.ts): the Report's closed trades are the engine's
 * own (same R, fill and exit bars as the window's performance panel counts), the inputs edit the windows' own stores,
 * and no entry depends on later bars (a longer future-swap check than the bias audit, which sees few DOL sessions).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { REPORT_STRATEGIES } from '../src/report/strategies';
import { inputsOf, isSection, setInputValue, type StoreGroup } from '../src/report/strategyInputs';
import { runDolModel } from '../src/indicators/dolModel';
import { runSzsModel } from '../src/indicators/szsModel';
import { runClcModel } from '../src/indicators/clcModel';
import { clcSpecFor } from '../src/report/strategiesModels';
import { loadDolModelUi } from '../src/ui/dolModelMount';
import { loadSzsModelUi } from '../src/ui/szsModelMount';
import { loadClcModelUi } from '../src/ui/clcModelMount';
import type { BtTrade } from '../src/report/metrics';

type Bar = { t: number; o: number; h: number; l: number; c: number; v: number };
const M = 60_000;
const T0 = Date.UTC(2026, 6, 1);

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** Driftless random walk (each open = the previous close), as the bias audit's. */
function walk(n: number, seed: number, tf: number, start = 1000, from = 0): Bar[] {
  const r = rng(seed);
  const out: Bar[] = [];
  let p = start;
  for (let i = 0; i < n; i++) {
    const vol = 0.0015 * (0.6 + 0.8 * Math.abs(Math.sin((i + from) / 120)));
    const o = p;
    let x = o;
    let h = o;
    let l = o;
    for (let k = 0; k < 16; k++) {
      x += x * (r() - 0.5) * vol * 0.85;
      h = Math.max(h, x);
      l = Math.min(l, x);
    }
    out.push({ t: T0 + (i + from) * tf, o, h, l, c: x, v: 100 + r() * 900 });
    p = x;
  }
  return out;
}
const st = (id: string) => REPORT_STRATEGIES.find((s) => s.id === id)!;
const closed = (ts: BtTrade[]) => ts.filter((t) => !t.open);
const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;

// In-memory localStorage (the windows' stores) for the inputs tests.
let mem: Map<string, string>;
const g = globalThis as unknown as { localStorage?: unknown };
let prevLs: unknown;
beforeEach(() => {
  prevLs = g.localStorage;
  mem = new Map();
  g.localStorage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
});
afterEach(() => {
  g.localStorage = prevLs;
});

describe('Report: DOL / SZS / CLC Model', () => {
  it('are listed under Liquidity & SMC with the ribbon names', () => {
    for (const [id, name] of [
      ['dol-model', /^DOL Model \(/],
      ['szs-model', /^SZS Model \(/],
      ['clc-model', /^CLC Model \(/],
    ] as const) {
      const s = st(id);
      expect(s, id).toBeTruthy();
      expect(s.name).toMatch(name);
      expect(s.group).toBe('Liquidity & SMC');
      expect(s.about().length).toBeGreaterThan(20);
      expect(s.tfProblem(s.defaultTf)).toBe('');
    }
    expect(st('dol-model').tfProblem(15 * M)).not.toBe('');
    expect(st('szs-model').tfProblem(60 * M)).not.toBe('');
    expect(st('clc-model').tfProblem(4 * 60 * M)).not.toBe('');
  });

  it('DOL: closed trades = the engine’s (window perf panel: outcome ≠ open), same R / fill / exit', () => {
    let total = 0;
    for (const seed of [11, 22, 33, 44, 55, 66]) {
      const bars = walk(15000, seed, M);
      const eng = runDolModel(bars, loadDolModelUi().p).trades.filter((t) => t.outcome !== 'open');
      const rep = closed(st('dol-model').run(bars, 'RW', 'T', M));
      expect(rep.length).toBe(eng.length);
      const es = [...eng].sort((a, b) => a.i - b.i);
      rep.forEach((t, k) => {
        const e = es[k];
        expect(t.tFill).toBe(bars[e.i].t);
        expect(t.tExit).toBe(bars[e.iExit].t);
        expect(near(t.r, e.r)).toBe(true);
        expect(t.dir).toBe(e.dir);
        expect(near(t.entry, e.entry) && near(t.sl, e.stop0) && near(t.tp!, e.target)).toBe(true);
      });
      total += rep.length;
    }
    expect(total).toBeGreaterThan(0);
  });

  it('DOL: SMT "required" uses the peer from ctx.legs (no peer → no trades, as the window)', () => {
    mem.set('trademax.dolModel.v1', JSON.stringify({ p: { smt: 'require' } }));
    expect(st('dol-model').needs!(M, 'NQ', 'cme')).toEqual({ pair: ['ES'] });
    const bars = walk(15000, 22, M);
    expect(closed(st('dol-model').run(bars, 'NQ', 'T', M))).toHaveLength(0);
    const peer = walk(15000, 23, M);
    const eng = runDolModel(bars, loadDolModelUi().p, { peer }).trades.filter((t) => t.outcome !== 'open');
    expect(closed(st('dol-model').run(bars, 'NQ', 'T', M, { legs: { ES: peer } })).map((t) => t.r)).toEqual([...eng].sort((a, b) => a.i - b.i).map((t) => t.r));
  });

  it('SZS: closed trades = the engine’s win / loss / be / flat setups, same R / fill / exit', () => {
    let total = 0;
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const bars = walk(6000, seed * 101, 5 * M);
      const eng = runSzsModel(bars, loadSzsModelUi().p).setups.filter((s) => ['win', 'loss', 'be', 'flat'].includes(s.status));
      const rep = closed(st('szs-model').run(bars, 'RW', 'T', 5 * M));
      expect(rep.length).toBe(eng.length);
      const es = [...eng].sort((a, b) => a.iFill! - b.iFill!);
      rep.forEach((t, k) => {
        const e = es[k];
        expect(t.tFill).toBe(bars[e.iFill!].t);
        expect(t.tExit).toBe(bars[e.iExit!].t);
        expect(near(t.r, e.r)).toBe(true);
        expect(near(t.entry, e.entry) && near(t.sl, e.stop0)).toBe(true);
      });
      total += rep.length;
    }
    expect(total).toBeGreaterThan(0);
  });

  it('CLC: closed trades = the engine’s trades (status ≠ open), same R / fill / exit', () => {
    let total = 0;
    for (const seed of [9, 19, 29]) {
      const bars = walk(4000, seed, 5 * M);
      const eng = runClcModel(bars, loadClcModelUi().p, { spec: clcSpecFor(bars) }).trades.filter((s) => s.status !== 'open');
      const rep = closed(st('clc-model').run(bars, 'RW', 'T', 5 * M));
      expect(rep.length).toBe(eng.length);
      const es = [...eng].sort((a, b) => a.iBreak - b.iBreak);
      rep.forEach((t, k) => {
        const e = es[k];
        expect(t.tFill).toBe(bars[e.iBreak].t);
        expect(t.tExit).toBe(bars[e.iExit!].t);
        expect(near(t.r, e.r)).toBe(true);
        expect(near(t.entry, e.entry) && near(t.sl, e.stop0)).toBe(true);
      });
      total += rep.length;
    }
    expect(total).toBeGreaterThan(0);
  });

  it('CLC: the feed session is 00:00 UTC on around-the-clock markets, 18:00 New York otherwise', () => {
    expect(clcSpecFor(walk(3000, 1, 5 * M), 'feed')).toEqual({ tz: 'UTC', start: '00:00', minutes: 1440 });
    const weekdays = walk(3000, 1, 5 * M).filter((b) => ![0, 6].includes(new Date(b.t).getUTCDay()));
    expect(clcSpecFor(weekdays, 'feed')).toEqual({ tz: 'America/New_York', start: '18:00', minutes: 1440 });
    expect(clcSpecFor(weekdays, 'rth').start).toBe('09:30');
  });

  it('inputs point at the windows’ stores, every field is a default key, and an edit changes the backtest', () => {
    const keys: Record<string, string> = { 'dol-model': 'trademax.dolModel.v1', 'szs-model': 'trademax.szsModel.v1', 'clc-model': 'trademax.clcModel.v1' };
    for (const [id, key] of Object.entries(keys)) {
      const si = inputsOf(id)!;
      expect(si.groups.length).toBeGreaterThan(0);
      for (const grp of si.groups) {
        expect(isSection(grp)).toBe(false);
        const sg = grp as StoreGroup;
        expect(sg.key).toBe(key);
        const def = sg.defaults();
        for (const f of sg.fields) {
          expect(Object.prototype.hasOwnProperty.call(def, f.k), `${id} ${f.k}`).toBe(true);
          if (f.type === 'num') expect(f.min! <= (def[f.k] as number) && (def[f.k] as number) <= f.max!, `${id} ${f.k} default in range`).toBe(true);
          if (f.type === 'select') expect(f.opts.some(([v]) => v === def[f.k]), `${id} ${f.k} default listed`).toBe(true);
        }
      }
    }
    // The optimizer's write goes to the window's own settings and the next run uses it.
    const g1 = inputsOf('szs-model')!.groups.find((x) => !isSection(x) && (x as StoreGroup).fields.some((f) => f.k === 'rr')) as StoreGroup;
    setInputValue(g1, 'rr', 2);
    expect(loadSzsModelUi().p.rr).toBe(2);
    const g2 = inputsOf('clc-model')!.groups.find((x) => !isSection(x) && (x as StoreGroup).fields.some((f) => f.k === 'target')) as StoreGroup;
    setInputValue(g2, 'target', 'rr');
    setInputValue(g2, 'rr', 1.5);
    const bars = walk(4000, 9, 5 * M);
    const wins = closed(st('clc-model').run(bars, 'RW', 'T', 5 * M)).filter((t) => t.how.startsWith('win'));
    expect(wins.length).toBeGreaterThan(0);
    for (const t of wins) expect(t.r).toBeCloseTo(1.5, 9);
  });

  it('no entry depends on later bars (future swap on long walks)', () => {
    for (const [id, tf, n] of [
      ['dol-model', M, 15000],
      ['szs-model', 5 * M, 6000],
      ['clc-model', 5 * M, 4000],
    ] as const) {
      const base = walk(n, 777, tf);
      const key = (t: BtTrade) => `${t.tFill}|${t.dir}|${t.entry.toPrecision(10)}|${t.sl.toPrecision(10)}`;
      const full = st(id).run(base, 'RW', 'T', tf);
      let checked = 0;
      for (const k of [Math.floor(n * 0.4), Math.floor(n * 0.6), Math.floor(n * 0.85)]) {
        const cutEnd = base[k].t + tf;
        const alt = [...base.slice(0, k + 1), ...walk(n - k - 1, 5000 + k, tf, base[k].c, k + 1)];
        const sw = st(id).run(alt, 'RW', 'T', tf);
        const A = full.filter((t) => t.tFill < cutEnd && !t.pending).map(key).sort();
        const B = sw.filter((t) => t.tFill < cutEnd && !t.pending).map(key).sort();
        expect(B, `${id} cut ${k}`).toEqual(A);
        // Trades closed before the cut are identical, R included.
        const Ac = full.filter((t) => !t.open && t.tExit < base[k].t).map((t) => `${key(t)}|${t.r}`);
        const Bc = sw.filter((t) => !t.open && t.tExit < base[k].t).map((t) => `${key(t)}|${t.r}`);
        expect(Bc, `${id} closed before cut ${k}`).toEqual(Ac);
        checked += A.length;
      }
      expect(checked, id).toBeGreaterThan(0);
    }
  });
});
