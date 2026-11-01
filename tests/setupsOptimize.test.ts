import { describe, expect, it } from 'vitest';
import { backtestDetector, coinFlipDetector, prepareFrames } from '../src/setups/backtest';
import { KV, SetupEngine } from '../src/setups/engine';
import {
  applyAllRecommended,
  applyOptimized,
  compactTrades,
  isTradesR,
  K_OPTIMIZED,
  loadOptimized,
  mergeBars,
  optimizeDetector,
  OptimizeResult,
  oosTradesR,
  revertToDefaults,
  robustScore,
  saveOptimized,
  searchSpace,
  SearchDim,
  seeded,
  selectBest,
  staleness,
  walkForwardFolds,
} from '../src/setups/optimize';
import { Detector, Params, SBar, SetupContext, SetupSignal } from '../src/setups/types';
import { walk } from './setupsIndicatorsFixtures';

const TF = 300_000;

/** Momentum toy: close above/below the close `len` bars ago → market entry, stop k×range, 2R target. */
function momentum(): Detector {
  return {
    id: 'toy-mom',
    name: 'Toy momentum',
    family: 'Test',
    summary: 'toy',
    style: ['day'],
    risk: 'normal',
    minBars: 40,
    params: [
      { key: 'len', label: 'Lookback', type: 'number', default: 10, min: 2, max: 30, step: 1 },
      { key: 'k', label: 'Stop × range', type: 'number', default: 1, min: 0.5, max: 3, step: 0.5 },
      { key: 'fade', label: 'Fade', type: 'boolean', default: false },
    ],
    detect(ctx: SetupContext, p: Params): SetupSignal[] {
      const b = ctx.bars;
      const L = b.length - 1;
      const len = Number(p.len);
      if (L < len + 2 || L % 3) return [];
      let up = b[L].c > b[L - len].c;
      if (p.fade === true) up = !up;
      const rng = Math.max(1e-6, b[L].h - b[L].l) * Number(p.k);
      const dir = up ? 'long' : 'short';
      const sg = up ? 1 : -1;
      return [{ id: `toy-mom:${dir}:${b[L].t}`, detector: 'toy-mom', dir, state: 'triggered', score: 60, entry: { type: 'market', price: b[L].c }, stop: b[L].c - sg * rng, targets: [b[L].c + sg * 2 * rng], reasons: [], how: '', invalidation: '', management: '', barTime: b[L].t }];
    },
  };
}

/** Ignores its parameter: every candidate trades identically. */
function inert(): Detector {
  const m = momentum();
  return { ...m, id: 'toy-inert', params: [{ key: 'x', label: 'Unused', type: 'number', default: 3, min: 1, max: 6, step: 1 }], detect: (ctx) => m.detect(ctx, { len: 10, k: 1, fade: false }) };
}

const EXIT = { fractions: [1], breakevenAfterTp1: false, maxBarsHeld: 12 };
const data = (bars: SBar[]) => ({ bars, venue: 'test', symbol: 'TOY', bt: { tfMs: TF, tick: 0.01, window: 120, exit: EXIT } });

describe('search space', () => {
  it('uses min/max/step, ×0.5…×2 around the default when missing, and booleans / selects', () => {
    const dims = searchSpace([
      { key: 'a', label: 'a', type: 'number', default: 10, min: 5, max: 15, step: 5 },
      { key: 'b', label: 'b', type: 'number', default: 14 },
      { key: 'c', label: 'c', type: 'number', default: 1.5 },
      { key: 'd', label: 'd', type: 'boolean', default: true },
      { key: 'e', label: 'e', type: 'select', default: 'y', options: ['x', 'y', 'z'] },
    ]);
    expect(dims[0].values).toEqual([5, 10, 15]);
    expect(dims[0].values[dims[0].def]).toBe(10);
    expect(dims[1].values[0]).toBe(7);
    expect(dims[1].values[dims[1].values.length - 1]).toBe(28);
    expect(dims[1].values.every((v) => Number.isInteger(v))).toBe(true);
    expect(dims[1].values).toContain(14);
    expect(dims[2].values[0]).toBeCloseTo(0.75);
    expect(dims[2].values[dims[2].values.length - 1]).toBeCloseTo(3);
    expect(dims[2].values).toContain(1.5);
    expect(dims[3].values).toEqual([false, true]);
    expect(dims[3].def).toBe(1);
    expect(dims[4].values).toEqual(['x', 'y', 'z']);
    expect(dims[4].def).toBe(1);
  });
  it('thins wide ranges but keeps the default', () => {
    const [d] = searchSpace([{ key: 'n', label: 'n', type: 'number', default: 37, min: 1, max: 500, step: 1 }]);
    expect(d.values.length).toBeLessThanOrEqual(26);
    expect(d.values[d.def]).toBe(37);
    expect(d.values[0]).toBe(1);
    expect(d.values[d.values.length - 1]).toBe(500);
  });
});

describe('objective', () => {
  it('prefers positive expectancy over a high win rate with a negative expectancy', () => {
    const highWin = Array.from({ length: 40 }, (_, i) => (i % 10 === 9 ? -2 : 0.1)); // 90 % wins, −0.11R / trade
    const edge = Array.from({ length: 40 }, (_, i) => (i % 5 < 2 ? 2 : -1)); // 40 % wins, +0.2R / trade
    const a = robustScore(highWin, { minTrades: 20 });
    const b = robustScore(edge, { minTrades: 20 });
    expect(a.winRate).toBeGreaterThan(b.winRate);
    expect(a.expectancyR).toBeLessThan(0);
    expect(b.score).toBeGreaterThan(a.score);
  });
  it('penalises too few trades and deep drawdowns', () => {
    const few = robustScore([1, 1, 1, -1], { minTrades: 20 });
    const many = robustScore(Array.from({ length: 40 }, (_, i) => (i % 2 ? 1 : -1 + 0.5)), { minTrades: 20 });
    expect(few.score).toBeLessThan(many.score);
    const smooth = robustScore(Array.from({ length: 40 }, (_, i) => (i % 2 ? 1 : -0.5)), { minTrades: 20 });
    const clustered = robustScore([...Array(20).fill(1), ...Array(20).fill(-0.5)].reverse(), { minTrades: 20 });
    expect(smooth.expectancyR).toBeCloseTo(clustered.expectancyR);
    expect(smooth.score).toBeGreaterThan(clustered.score);
    expect(robustScore([], { minTrades: 20 }).score).toBe(-1);
  });
});

describe('neighbourhood robustness', () => {
  it('picks a broad plateau over a lonely peak', () => {
    const dims: SearchDim[] = [{ key: 'n', type: 'number', values: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], def: 0 }];
    const s = [-0.2, -0.5, 1.0, -0.5, -0.2, -0.2, 0.7, 0.8, 0.7, -0.2];
    const pick = selectBest(s.map((score, i) => ({ idx: [i], score })), dims)!;
    expect(pick.best.idx).toEqual([7]);
    expect(pick.neighbourMean).toBeCloseTo(0.7);
  });
  it('defaults win ties', () => {
    const dims: SearchDim[] = [{ key: 'n', type: 'number', values: [1, 2, 3], def: 1 }];
    expect(selectBest([0, 1, 2].map((i) => ({ idx: [i], score: 0.3 })), dims)!.best.idx).toEqual([1]);
  });
});

describe('walk-forward folds', () => {
  it('anchored and rolling splits: OOS follows IS and never overlaps it', () => {
    const a = walkForwardFolds(1000, 100, 4, 'anchored');
    expect(a).toHaveLength(4);
    for (const f of a) {
      expect(f.isFrom).toBe(100);
      expect(f.oosFrom).toBe(f.isTo);
      expect(f.oosTo).toBeGreaterThan(f.oosFrom);
    }
    expect(a[3].oosTo).toBe(1000);
    const r = walkForwardFolds(1000, 100, 3, 'rolling');
    expect(r.map((f) => f.isFrom)).toEqual([100, 325, 550]);
    for (const f of r) expect(f.isTo - f.isFrom).toBe(225);
    expect(walkForwardFolds(10, 9, 4)).toEqual([]);
  });
  it('in-sample trades do not depend on any bar after the in-sample window (no leakage)', () => {
    const bars = walk(600, 5, TF);
    const [f0] = walkForwardFolds(bars.length, 40, 3);
    const altered = bars.map((b, i) => (i >= f0.isTo ? { ...b, o: b.o * 1.3, h: b.h * 1.5, l: b.l * 0.7, c: b.c * 0.8 } : b));
    const d = momentum();
    const p = { len: 7, k: 1.5, fade: false };
    const t1 = compactTrades(backtestDetector(d, bars, { tfMs: TF, tick: 0.01, window: 120, params: p, exit: EXIT }).trades);
    const t2 = compactTrades(backtestDetector(d, altered, { tfMs: TF, tick: 0.01, window: 120, params: p, exit: EXIT }).trades);
    const is1 = isTradesR(t1, f0.isFrom, f0.isTo);
    expect(is1.length).toBeGreaterThan(8);
    expect(isTradesR(t2, f0.isFrom, f0.isTo)).toEqual(is1);
    expect(oosTradesR(t2, f0.oosFrom, f0.oosTo)).not.toEqual(oosTradesR(t1, f0.oosFrom, f0.oosTo));
  });
  it('fold 1 picks the same parameters whatever happens after its in-sample window', async () => {
    const bars = walk(700, 9, TF);
    const folds = walkForwardFolds(bars.length, 40, 3);
    const altered = bars.map((b, i) => (i >= folds[0].isTo ? { ...b, h: b.h + 3, c: b.c + (i % 2 ? 2 : -2) } : b));
    const r1 = await optimizeDetector(momentum(), data(bars), { budget: 40, folds: 3, seed: 3, minIsTrades: 5 });
    const r2 = await optimizeDetector(momentum(), data(altered), { budget: 40, folds: 3, seed: 3, minIsTrades: 5 });
    expect(r2.folds[0].params).toEqual(r1.folds[0].params);
    expect(r2.folds[0].isScore).toBeCloseTo(r1.folds[0].isScore, 12);
  });
});

describe('optimizer', () => {
  it('is deterministic for a seed and stays within the budget', async () => {
    const bars = walk(700, 2, TF);
    const strip = (r: OptimizeResult) => ({ ...r, ts: 0, ms: 0, evalsPerSec: 0 });
    const a = await optimizeDetector(momentum(), data(bars), { budget: 50, seed: 42, folds: 3 });
    const b = await optimizeDetector(momentum(), data(bars), { budget: 50, seed: 42, folds: 3 });
    expect(strip(a)).toEqual(strip(b));
    expect(a.evaluations).toBeLessThanOrEqual(50);
    expect(a.evaluations).toBeGreaterThan(20);
    expect(a.folds).toHaveLength(3);
    expect(['apply', 'keep', 'insufficient']).toContain(a.verdict);
    const r = seeded(42);
    const s = seeded(42);
    expect([r(), r(), r()]).toEqual([s(), s(), s()]);
  });
  it('keeps the defaults when no candidate improves out of sample', async () => {
    const bars = walk(700, 4, TF);
    const r = await optimizeDetector(inert(), data(bars), { budget: 30, folds: 3, minIsTrades: 5 }, { coinDetector: coinFlipDetector() });
    expect(r.changed).toEqual([]);
    expect(r.best).toEqual({ x: 3 });
    expect(r.oosOpt).toEqual(r.oosDefault);
    expect(r.verdict === 'keep' || r.verdict === 'insufficient').toBe(true);
    expect(r.verdict).not.toBe('apply');
    expect(r.oosCoin.trades).toBeGreaterThan(0);
  });
  it('never recommends without beating the defaults by the margin', async () => {
    const bars = walk(700, 6, TF);
    const r = await optimizeDetector(momentum(), data(bars), { budget: 40, folds: 3, margin: 100 }, { coinDetector: coinFlipDetector() });
    expect(r.verdict).not.toBe('apply');
  });
  it('flags order-flow detectors on approximate bars instead of tuning them', async () => {
    const bars = walk(400, 4, TF).map((b) => ({ ...b, approx: true, delta: 0 }));
    const d = { ...momentum(), id: 'of_delta_toy', family: 'Volume / order flow' };
    const r = await optimizeDetector(d, data(bars), { budget: 10 });
    expect(r.verdict).toBe('skipped');
    expect(r.flags.join(' ')).toMatch(/order-flow delta/);
  });
  it('can be cancelled', async () => {
    const ac = new AbortController();
    ac.abort();
    const r = await optimizeDetector(momentum(), data(walk(500, 1, TF)), { budget: 30 }, { signal: ac.signal });
    expect(r.evaluations).toBe(0);
    expect(r.verdict).not.toBe('apply');
  });
  it('shared replay windows give identical trades', () => {
    const bars = walk(400, 8, TF);
    const fr = prepareFrames(bars, { tfMs: TF, window: 120 });
    const a = backtestDetector(momentum(), bars, { tfMs: TF, tick: 0.01, window: 120 });
    const b = backtestDetector(momentum(), bars, { tfMs: TF, tick: 0.01, window: 120, frames: fr });
    expect(b.trades).toEqual(a.trades);
  });
});

describe('persistence, apply and revert', () => {
  const memKV = (): KV & { m: Map<string, string> } => {
    const m = new Map<string, string>();
    return { m, get: (k) => m.get(k) ?? null, set: (k, v) => void m.set(k, v) };
  };
  it('apply writes the engine params (persisted), revert restores defaults, apply-all only takes recommendations', async () => {
    const kv = memKV();
    const d = momentum();
    const eng = new SetupEngine([d, inert()], kv);
    applyOptimized(eng, d.id, { len: 20, k: 2, fade: false });
    expect(eng.paramsOf(d).len).toBe(20);
    expect(JSON.parse(kv.m.get('trademax.setups.params.v1')!)['toy-mom'].len).toBe(20);
    revertToDefaults(eng, d.id);
    expect(eng.paramsOf(d).len).toBe(10);
    expect(eng.params[d.id]).toBeUndefined();
    const bars = walk(700, 2, TF);
    const r = await optimizeDetector(d, data(bars), { budget: 20, folds: 3 });
    const fake: OptimizeResult[] = [
      { ...r, verdict: 'apply', best: { len: 5, k: 1.5, fade: true } },
      { ...r, detector: 'toy-inert', verdict: 'keep', best: { x: 6 } },
    ];
    expect(applyAllRecommended(eng, fake)).toEqual(['toy-mom']);
    expect(eng.paramsOf(d)).toEqual({ len: 5, k: 1.5, fade: true });
    expect(eng.params['toy-inert']).toBeUndefined();
    // Stored per detector × venue × symbol × TF.
    saveOptimized(kv, fake);
    const back = loadOptimized(kv);
    expect(Object.keys(back).sort()).toEqual(['toy-inert|test|TOY|300000', 'toy-mom|test|TOY|300000']);
    expect(kv.m.has(K_OPTIMIZED)).toBe(true);
    expect(staleness({ ...r, ts: 0, to: 0 }, 30 * 86_400_000).stale).toBe(true);
    expect(staleness({ ...r, ts: Date.now(), to: Date.now() }, Date.now()).stale).toBe(false);
  });
  it('merges history with exact chart bars (chart wins on the same open time)', () => {
    const h: SBar[] = [1, 2, 3].map((t) => ({ t, o: 1, h: 1, l: 1, c: 1, v: 1, approx: true }));
    const c: SBar[] = [3, 4].map((t) => ({ t, o: 2, h: 2, l: 2, c: 2, v: 2 }));
    const m = mergeBars(h, c);
    expect(m.map((b) => b.t)).toEqual([1, 2, 3, 4]);
    expect(m[2].approx).toBeUndefined();
  });
});
