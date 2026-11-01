import { describe, expect, it } from 'vitest';
import { benfordDistance, blockEntropy, burstRatio, firstDigit, isRoundSize, kyleLambda, QfBar, QfBarBuilder, qfDerive, runsZ, signMI, signPersistence, VacuumMeter } from '../src/indicators/quantumFlow';

let seed = 11;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const randomSigns = (n: number) => Array.from({ length: n }, () => (rnd() < 0.5 ? 1 : -1));

describe('Quantum Flow — tape statistics', () => {
  it('entropy: patterned flow is low, coin flips are high', () => {
    expect(blockEntropy(Array.from({ length: 300 }, (_, i) => (i % 2 ? 1 : -1)))).toBeLessThan(0.4);
    expect(blockEntropy(Array.from({ length: 300 }, () => 1))).toBe(0);
    expect(blockEntropy(randomSigns(5000))).toBeGreaterThan(0.98);
    expect(blockEntropy([1, -1])).toBeNaN();
  });

  it('metaorder persistence and runs clustering detect split orders', () => {
    // Runs of 10 same-side prints (a metaorder sliced into child orders).
    const split = Array.from({ length: 1000 }, (_, i) => (Math.floor(i / 10) % 2 ? 1 : -1));
    // Lags 1–5 of runs of 10: 0.8, 0.6, 0.4, 0.2, 0 → mean 0.4.
    expect(signPersistence(split)).toBeCloseTo(0.4, 1);
    expect(runsZ(split)).toBeLessThan(-10);
    const noise = randomSigns(4000);
    expect(Math.abs(signPersistence(noise))).toBeLessThan(0.05);
    expect(Math.abs(runsZ(noise))).toBeLessThan(3);
  });

  it('Kyle λ recovers the price impact per unit of signed size', () => {
    const prices = [100];
    const signed = [0];
    for (let i = 1; i < 500; i++) {
      const q = (rnd() - 0.5) * 4;
      signed.push(q);
      prices.push(prices[i - 1] + 0.05 * q + (rnd() - 0.5) * 0.001);
    }
    expect(kyleLambda(prices, signed)).toBeCloseTo(0.05, 2);
  });

  it("Benford: natural sizes fit, fixed-size bots don't; round sizes", () => {
    const natural = Array.from({ length: 5000 }, () => 10 ** (rnd() * 4)); // log-uniform follows Benford
    expect(benfordDistance(natural)).toBeLessThan(0.05);
    expect(benfordDistance(Array.from({ length: 500 }, () => 0.5))).toBeGreaterThan(0.8);
    expect(firstDigit(0.0042)).toBe(4);
    expect(isRoundSize(0.5)).toBe(true);
    expect(isRoundSize(25)).toBe(true);
    expect(isRoundSize(0.012)).toBe(true);
    expect(isRoundSize(0.01234)).toBe(false);
  });

  it('burst ratio, mutual information, liquidity vacuum', () => {
    const ts = [...Array.from({ length: 50 }, (_, i) => i * 1000), ...Array.from({ length: 50 }, () => 70_500)];
    expect(burstRatio(ts)).toBeGreaterThan(20);
    const a = randomSigns(500);
    expect(signMI(a, a).mi).toBeCloseTo(1, 1);
    expect(signMI(a, a.map((x) => -x)).sign).toBe(-1);
    expect(signMI(a, randomSigns(500)).mi).toBeLessThan(0.02);
    const v = new VacuumMeter(5, 0.5);
    const book = (bid: number, ask: number) => ({ ts: 0, bids: [[100, bid]] as Array<[number, number]>, asks: [[101, ask]] as Array<[number, number]> });
    v.onBook(book(10, 10));
    v.onBook(book(10, 2)); // asks drained
    expect(v.value).toBeGreaterThan(0.3);
  });

  it('bar builder keeps exact totals', () => {
    const b = new QfBarBuilder(0);
    for (let i = 0; i < 200; i++) b.add({ ts: i * 10, price: 100 + (i % 7) * 0.1, size: 1 + (i % 3), side: i % 4 ? 'buy' : 'sell' });
    const q = b.finish();
    expect(q.trades).toBe(200);
    expect(q.volume).toBe(Array.from({ length: 200 }, (_, i) => 1 + (i % 3)).reduce((x, y) => x + y, 0));
    expect(q.high).toBeCloseTo(100.6, 8);
    expect(Number.isFinite(q.entropy)).toBe(true);
  });
});

describe('Quantum Flow — self-learning models', () => {
  /** Synthetic bars where a high Kyle λ is followed by a big move of random direction. */
  function world(n: number): QfBar[] {
    const bars: QfBar[] = [];
    let p = 100;
    let lam = 0.1;
    for (let i = 0; i < n; i++) {
      const big = lam > 0.5;
      const move = (rnd() < 0.5 ? -1 : 1) * (big ? 1 + rnd() : 0.1 * rnd());
      const o = p;
      p = p + move;
      const next = rnd(); // recorded on this bar, decides the NEXT bar's size
      bars.push({ start: i * 300_000, trades: 500, open: o, high: Math.max(o, p) + 0.05, low: Math.min(o, p) - 0.05, close: p, volume: 100, delta: (rnd() - 0.5) * 40, entropy: 0.9, persistence: 0, runsZ: 0, lambdaBp: next, benford: 0.05, roundShare: 0.5, burst: 3, vacuum: 0 });
      lam = next;
    }
    return bars;
  }

  it('Q-Expansion learns a real size signal; Q-Prob finds nothing in random direction', () => {
    const r = qfDerive(world(1500));
    expect(r.bigCalls).toBeGreaterThan(100);
    expect(r.bigHits / r.bigCalls).toBeGreaterThan(0.75);
    if (r.calls > 50) expect(Math.abs(r.hits / r.calls - 0.5)).toBeLessThan(0.1);
  });

  it('is causal: later bars never change earlier outputs', () => {
    const w = world(600);
    const a = qfDerive(w.slice(0, 400)).derived;
    const b = qfDerive(w).derived.slice(0, 400);
    expect(b.map((d) => d.pBig)).toEqual(a.map((d) => d.pBig));
    expect(b.map((d) => d.vpinPct)).toEqual(a.map((d) => d.vpinPct));
  });
});
