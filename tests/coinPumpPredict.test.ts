import { describe, expect, it } from 'vitest';
import type { Candle } from '../src/coin/parsers';
import {
  auc,
  brier,
  buildDataset,
  calibration,
  crossSectionPrecision,
  fitLogReg,
  ledgerStats,
  logRegProb,
  N_QUANT,
  parseModel,
  peakAfter,
  precisionAtK,
  predict,
  PumpLedger,
  qualAdjust,
  QUAL_CLAMP,
  quantFeaturesAt,
  timeSplit,
  trainModel,
  walkForward,
  WARMUP,
  type KV,
  type QuantModel,
} from '../src/coin/pumpPredict';

const H = 3_600_000;
/** Deterministic PRNG. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
function walk(n: number, seed: number, t0 = 0): Candle[] {
  const r = rng(seed);
  const out: Candle[] = [];
  let p = 1;
  for (let i = 0; i < n; i++) {
    const o = p;
    p = Math.max(1e-6, p * Math.exp((r() - 0.5) * 0.08));
    out.push({ t: t0 + i * H, o, h: Math.max(o, p) * 1.01, l: Math.min(o, p) * 0.99, c: p, v: 1000 * (0.5 + r()) });
  }
  return out;
}
/** Random walk with occasional ×2.5 jumps (so 2× / 3× labels exist). */
function pumpy(n: number, seed: number): Candle[] {
  const r = rng(seed * 7 + 3);
  const c = walk(n, seed);
  let k = 1;
  return c.map((b, i) => {
    if (i > 40 && r() < 0.02) k *= 2.5;
    else if (r() < 0.02) k /= 2;
    return { ...b, o: b.o * k, h: b.h * k, l: b.l * k, c: b.c * k };
  });
}
const memKV = (): KV & { m: Map<string, string> } => {
  const m = new Map<string, string>();
  return { m, getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) };
};

describe('feature extraction has no look-ahead', () => {
  it('features at t use only bars ≤ t', () => {
    const c = walk(120, 1);
    const i = 60;
    const f = quantFeaturesAt(c, i)!;
    expect(f).toHaveLength(N_QUANT);
    // Mutate every future bar wildly: features at i must not change.
    const fut = c.map((b, k) => (k > i ? { ...b, c: b.c * 50, h: b.h * 80, v: b.v * 1e6 } : b));
    expect(quantFeaturesAt(fut, i)).toEqual(f);
    // A change to bar i itself does change them.
    const now = c.map((b, k) => (k === i ? { ...b, c: b.c * 2, h: b.h * 2 } : b));
    expect(quantFeaturesAt(now, i)).not.toEqual(f);
  });
  it('needs the warm-up', () => {
    const c = walk(40, 2);
    expect(quantFeaturesAt(c, WARMUP - 1)).toBeUndefined();
    expect(quantFeaturesAt(c, WARMUP)).toBeDefined();
  });
  it('labels use only bars strictly after t', () => {
    const c = walk(80, 3).map((b) => ({ ...b, c: 1, h: 1, o: 1, l: 1 }));
    c[50] = { ...c[50], c: 10, h: 10 }; // spike AT t: not counted
    expect(peakAfter(c, 50, { horizonBars: 5 })).toBeCloseTo(0.1, 10); // entry = the spiked close 10, later closes 1
    c[53] = { ...c[53], c: 2.5, h: 2.5 };
    expect(peakAfter(c, 50, { horizonBars: 5 })).toBe(0.25); // entry is the spiked close 10 → 2.5 / 10
    expect(peakAfter(c, 49, { horizonBars: 3 })).toBe(10);
    // Incomplete window → no label.
    expect(peakAfter(c, 78, { horizonBars: 5 })).toBeUndefined();
  });
  it('dataset rows carry the right labels', () => {
    const c = walk(200, 4);
    const rows = buildDataset([{ id: 'a', candles: c }], { horizonH: 24, step: 6 });
    expect(rows.length).toBeGreaterThan(10);
    for (const r of rows) {
      const i = c.findIndex((b) => b.t === r.t);
      expect(i + 24).toBeLessThan(c.length);
      expect(r.y2).toBe(r.peak >= 2 ? 1 : 0);
      expect(r.x).toEqual(quantFeaturesAt(c, i));
    }
  });
});

describe('logistic regression', () => {
  it('learns a known synthetic signal', () => {
    const r = rng(7);
    const X: number[][] = [];
    const y: number[] = [];
    for (let i = 0; i < 3000; i++) {
      const a = (r() - 0.5) * 4;
      const b = (r() - 0.5) * 4;
      const noise = (r() - 0.5) * 4;
      X.push([a, b, noise]);
      const p = 1 / (1 + Math.exp(-(-1 + 1.5 * a - 0.8 * b)));
      y.push(r() < p ? 1 : 0);
    }
    const m = fitLogReg(X, y, { lambda: 0.01 });
    // Weights are on standardised features: convert back (w / std).
    const raw = m.w.map((w, j) => w / m.std[j]);
    expect(raw[0]).toBeGreaterThan(1.2);
    expect(raw[0]).toBeLessThan(1.8);
    expect(raw[1]).toBeLessThan(-0.55);
    expect(raw[1]).toBeGreaterThan(-1.05);
    expect(Math.abs(raw[2])).toBeLessThan(0.15);
    expect(logRegProb(m, [1, 0, 0])).toBeGreaterThan(logRegProb(m, [-1, 0, 0]));
  });
  it('L2 shrinks weights', () => {
    const X = [[1], [2], [3], [4], [5], [6]];
    const y = [0, 0, 1, 0, 1, 1];
    expect(Math.abs(fitLogReg(X, y, { lambda: 100 }).w[0])).toBeLessThan(Math.abs(fitLogReg(X, y, { lambda: 0.01 }).w[0]));
  });
});

describe('time-split evaluation', () => {
  it('test rows are strictly later than every training label window', () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ t: i * H }));
    const { train, test } = timeSplit(rows, 60 * H, 24 * H);
    expect(Math.max(...train.map((r) => r.t)) + 24 * H).toBeLessThanOrEqual(Math.min(...test.map((r) => r.t)));
    expect(train.length).toBe(37); // t ≤ 36 h
    expect(test.length).toBe(40);
  });
  it('walk-forward folds respect time and report out-of-sample numbers only', () => {
    // Signal: rows with high x[0] pump. Two eras so the folds have both classes.
    const r = rng(11);
    const rows = Array.from({ length: 2000 }, (_, i) => {
      const x = Array.from({ length: N_QUANT }, () => r() - 0.5);
      const y = r() < 1 / (1 + Math.exp(-(-2 + 4 * x[0]))) ? 1 : 0;
      return { id: `s${i % 50}`, t: Math.floor(i / 50) * 6 * H, x, peak: y ? 2.5 : 1, y2: y as 0 | 1, y3: 0 as 0 | 1 };
    });
    const e = walkForward(rows, { target: 2, horizonH: 24 });
    expect(e.folds.length).toBeGreaterThan(2);
    for (const f of e.folds) expect(f.cut).toBeGreaterThan(0);
    expect(e.n).toBe(e.folds.reduce((s, f) => s + f.testN, 0));
    expect(e.n).toBeLessThan(rows.length); // never scores training rows
    expect(e.auc).toBeGreaterThan(0.7);
    expect(e.brier).toBeLessThan(e.brierBase);
    expect(e.p10.groups).toBeGreaterThan(0);
  });
  it('trainModel builds a serialisable model with OOS reports', () => {
    const series = Array.from({ length: 12 }, (_, k) => ({ id: `p${k}`, candles: pumpy(400, 100 + k) }));
    const m = trainModel(series, { horizonH: 6, step: 3 });
    expect(m).toBeDefined();
    const back = parseModel(JSON.stringify(m));
    expect(back?.eval2.n).toBe(m!.eval2.n);
    const pr = predict({ candles: series[0].candles }, back!);
    expect(pr!.pump2x).toBeGreaterThanOrEqual(0);
    expect(pr!.pump3x).toBeLessThanOrEqual(pr!.pump2x);
  });
});

describe('metrics on known inputs', () => {
  it('AUC', () => {
    expect(auc([0.1, 0.2, 0.8, 0.9], [0, 0, 1, 1])).toBe(1);
    expect(auc([0.9, 0.8, 0.2, 0.1], [0, 0, 1, 1])).toBe(0);
    expect(auc([0.5, 0.5, 0.5, 0.5], [0, 1, 0, 1])).toBe(0.5);
    expect(auc([0.1, 0.4, 0.35, 0.8], [0, 0, 1, 1])).toBe(0.75);
    expect(auc([0.1, 0.2], [1, 1])).toBeNaN();
  });
  it('Brier', () => {
    expect(brier([1, 0], [1, 0])).toBe(0);
    expect(brier([0.5, 0.5], [1, 0])).toBe(0.25);
    expect(brier([0.2, 0.9], [0, 1])).toBeCloseTo((0.04 + 0.01) / 2, 10);
  });
  it('calibration bins', () => {
    const p = [0.1, 0.1, 0.2, 0.2, 0.8, 0.8, 0.9, 0.9];
    const y = [0, 0, 0, 1, 1, 1, 1, 0];
    const b = calibration(p, y, 2);
    expect(b).toHaveLength(2);
    expect(b[0]).toMatchObject({ n: 4, lo: 0.1, hi: 0.2, hitRate: 0.25 });
    expect(b[0].meanP).toBeCloseTo(0.15, 10);
    expect(b[1]).toMatchObject({ n: 4, hitRate: 0.75 });
    expect(b[1].meanP).toBeCloseTo(0.85, 10);
  });
  it('precision@k and cross-sectional precision', () => {
    expect(precisionAtK([0.9, 0.1, 0.8, 0.2], [1, 0, 0, 0], 2)).toBe(0.5);
    const t = [0, 0, 0, 0, 1, 1, 1, 1];
    const p = [0.9, 0.1, 0.2, 0.3, 0.1, 0.9, 0.2, 0.3];
    const y = [1, 0, 0, 0, 0, 1, 0, 1];
    const cs = crossSectionPrecision(t, p, y, 1);
    expect(cs).toMatchObject({ precision: 1, groups: 2, picks: 2 });
    expect(cs.base).toBeCloseTo(3 / 8, 10);
  });
});

describe('qualitative layer', () => {
  it('is conservative, clamped and blocks honeypots', () => {
    const all = qualAdjust({ website: false, x: false, telegram: false, lpLockedPct: 10, devHoldPct: 40, launchVerdict: 'unfair', sniperPct: 60, liquidityUsd: 500, regime: 'risk-off', top10Pct: 90, mcapLiq: 80, liqChangePct: -50 });
    expect(all.logit).toBe(-QUAL_CLAMP);
    expect(all.parts.length).toBeGreaterThan(5);
    expect(qualAdjust({ honeypot: true }).blocked).toBeTruthy();
    expect(qualAdjust(undefined).logit).toBe(0);
  });
});

describe('prediction ledger', () => {
  const model = (): QuantModel => {
    const series = Array.from({ length: 10 }, (_, k) => ({ id: `p${k}`, candles: pumpy(300, 200 + k) }));
    return trainModel(series, { horizonH: 6, step: 3 })!;
  };
  it('logs, de-dupes, resolves after the horizon from future bars only, and reports stats', () => {
    const m = model();
    const kv = memKV();
    const L = new PumpLedger(kv);
    const c = walk(100, 9, 0);
    const t0 = c[c.length - 1].t;
    const pr = predict({ candles: c, now: t0, qual: { website: true, x: true, telegram: true } }, m)!;
    const e = L.log({ chainId: 'solana', address: 'Tok', pool: 'Pool', symbol: 'T', price: 1 }, pr)!;
    expect(e).toBeDefined();
    expect(e.q.length).toBeGreaterThan(0);
    // Same token within a quarter of the horizon: de-duped.
    expect(L.log({ chainId: 'solana', address: 'tok', price: 1 }, { ...pr, at: t0 + H })).toBeUndefined();
    // Not due before the horizon.
    expect(L.due(t0 + 5 * H)).toHaveLength(0);
    expect(L.resolve(e.id, [], t0 + 5 * H)).toBeUndefined();
    const fut: Candle[] = [
      { t: t0, o: 1, h: 9, l: 1, c: 9, v: 1 }, // the bar at t (not after): ignored
      { t: t0 + H, o: 1, h: 1.5, l: 1, c: 1.4, v: 1 },
      { t: t0 + 3 * H, o: 1.4, h: 2.4, l: 1.3, c: 2.2, v: 1 },
      { t: t0 + 9 * H, o: 2, h: 5, l: 2, c: 5, v: 1 }, // after the horizon: ignored
    ];
    expect(L.due(t0 + 6 * H)).toHaveLength(1);
    const r = L.resolve(e.id, fut, t0 + 6 * H)!;
    expect(r.outcome).toMatchObject({ peak: 2.2, hit2: true, hit3: false, bars: 2 });
    // Persisted under a per-user synced key.
    expect([...kv.m.keys()][0]).toMatch(/^trademax\.coin\./);
    const L2 = new PumpLedger(kv);
    expect(L2.resolved()).toHaveLength(1);
    const s = ledgerStats(L2.state.entries);
    expect(s).toMatchObject({ resolved: 1, open: 0, hits2: 1, hits3: 0 });
    expect(s.brier2).toBeCloseTo((e.p2 - 1) ** 2, 6);
    // Refit waits for enough N.
    expect(L2.refit()).toBeUndefined();
  });
  it('a dead pool (no bars in the window) resolves as a miss', () => {
    const m = model();
    const L = new PumpLedger();
    const c = walk(100, 10);
    const t0 = c[c.length - 1].t;
    const e = L.log({ chainId: 'base', address: '0xabc', pool: '0xp', price: 2 }, predict({ candles: c, now: t0 }, m)!)!;
    // Bars up to the prediction, none after it: the pool died → a miss.
    expect(L.resolve(e.id, c, t0 + 7 * H)!.outcome).toMatchObject({ hit2: false, peak: 0, bars: 0 });
  });
  it("candles that no longer reach back to the prediction are missing data, not a miss", () => {
    const m = model();
    const L = new PumpLedger();
    const c = walk(100, 10);
    const t0 = c[c.length - 1].t;
    const e = L.log({ chainId: "base", address: "0xabc", pool: "0xp", price: 2 }, predict({ candles: c, now: t0 }, m)!)!;
    const later = walk(50, 11).map((b, i) => ({ ...b, t: t0 + 30 * H + i * H }));
    expect(L.resolve(e.id, later, t0 + 90 * H)).toBeUndefined();
    expect(L.resolve(e.id, [], t0 + 90 * H)).toBeUndefined();
    expect(L.resolved()).toHaveLength(0);
    expect(L.due(t0 + 90 * H).map((x) => x.id)).not.toContain(e.id);
  });
  it('refits qualitative weights once N is large enough', () => {
    const m = model();
    const L = new PumpLedger();
    const c = walk(100, 12);
    const r = rng(5);
    for (let i = 0; i < 260; i++) {
      const smart = r() < 0.5;
      const pr = predict({ candles: c, now: i * 10 * H, qual: { smartWallets: smart ? 3 : 0 } }, m)!;
      const e = L.log({ chainId: 'solana', address: `T${i}`, pool: 'P', price: 1 }, pr)!;
      const hit = r() < (smart ? 0.5 : 0.1);
      L.resolve(e.id, [{ t: e.t + H, o: 1, h: 1, l: 1, c: hit ? 2.5 : 1, v: 1 }], e.t + 7 * H);
    }
    const w = L.refit(200)!;
    expect(w).toBeDefined();
    expect(w.smartMoney).toBeGreaterThan(0.25);
    expect(L.state.refitN).toBe(260);
  });
});
