import { describe, expect, it } from 'vitest';
import { allocate, AlgoSpec, icebergSlices, isSchedule, isWeights, povSchedule, simulateAlgo, twapSchedule, volumeProfile, vwapSchedule, vwapWeights } from '../src/quant/arb/execAlgos';
import { imbalanceForwardCorr, leadLag, microprice, QueueEstimator, weightedImbalance } from '../src/quant/arb/micro';
import { DEFAULT_MM, MmEvent, runMarketMaker } from '../src/quant/arb/mmSim';
import { gauss, rng } from '../src/quant/arb/stats';
import { BookSnapshot, Trade } from '../src/core/types';
import { PaperBroker, Fill } from '../src/exec/paper';

const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
const isLot = (x: number, lot: number) => Math.abs(x / lot - Math.round(x / lot)) < 1e-9;

describe('execution schedulers: child sizes sum to the parent and respect limits', () => {
  it('TWAP equal slices, lot rounding and max child', () => {
    expect(twapSchedule(10, 4)).toEqual([2.5, 2.5, 2.5, 2.5]);
    const s = twapSchedule(1.03, 4, { lot: 0.01 });
    expect(sum(s)).toBeCloseTo(1.03, 10);
    expect(s.every((x) => isLot(x, 0.01))).toBe(true);
    expect(Math.max(...s) - Math.min(...s)).toBeLessThanOrEqual(0.01 + 1e-12);
    const capped = twapSchedule(10, 4, { maxChild: 2 });
    expect(sum(capped)).toBeCloseTo(10, 10);
    expect(capped.every((x) => x <= 2 + 1e-12)).toBe(true);
    expect(capped.length).toBe(5); // 4 slices at the cap + 1 extra
  });

  it('VWAP follows the intraday profile', () => {
    const DAY = 86_400_000;
    const candles = [];
    for (let d = 0; d < 3; d++) for (let h = 0; h < 24; h++) candles.push({ t: d * DAY + h * 3_600_000, v: h < 12 ? 1 : 3 });
    const prof = volumeProfile(candles, 3_600_000);
    expect(prof).toHaveLength(24);
    expect(sum(prof)).toBeCloseTo(1, 12);
    expect(prof[13] / prof[1]).toBeCloseTo(3, 12);
    const w = vwapWeights(prof, 10 * 3_600_000, 4 * 3_600_000, 4); // 10:00–14:00 → 1,1,3,3
    expect(w[2] / w[0]).toBeCloseTo(3, 12);
    const s = vwapSchedule(8, prof, 10 * 3_600_000, 4 * 3_600_000, 4, { lot: 0.5, maxChild: 2.5 });
    expect(sum(s)).toBeCloseTo(8, 10);
    expect(s.every((x) => x <= 2.5 && isLot(x, 0.5))).toBe(true);
    expect(s[0]).toBeLessThan(s[3]);
  });

  it('POV takes participation × interval volume, capped, and stops at the parent', () => {
    const s = povSchedule(5, [10, 0, 30, 10, 50, 50], 0.1, { maxChild: 2.5 });
    expect(s).toEqual([1, 0, 2.5, 1.5]); // done after 4 intervals
    expect(sum(s)).toBeCloseTo(5, 12);
    expect(s.every((x) => x <= 2.5)).toBe(true);
  });

  it('iceberg slices never exceed the show size and sum to the parent', () => {
    expect(icebergSlices(1, 0.3)).toEqual([0.3, 0.3, 0.3, 0.1]);
    const j = icebergSlices(5, 0.4, { lot: 0.01, jitter: 0.5, seed: 9 });
    expect(sum(j)).toBeCloseTo(5, 9);
    expect(j.every((x) => x <= 0.4 + 1e-12 && x > 0)).toBe(true);
  });

  it('implementation shortfall front-loads with urgency and is TWAP at zero urgency', () => {
    expect(isWeights(4, 0)).toEqual([1, 1, 1, 1]);
    const w = isWeights(5, 3);
    expect(sum(w)).toBeCloseTo(1, 12);
    for (let i = 1; i < w.length; i++) expect(w[i]).toBeLessThan(w[i - 1]);
    const s = isSchedule(3, 5, 3, { lot: 0.001, maxChild: 1 });
    expect(sum(s)).toBeCloseTo(3, 9);
    expect(s.every((x) => x <= 1 + 1e-12)).toBe(true);
  });

  it('allocate handles degenerate weights', () => {
    expect(sum(allocate(7, [0, 0, 0]))).toBeCloseTo(7, 12);
    expect(allocate(0, [1, 2])).toEqual([0, 0]);
  });
});

function tape(n: number, seed = 1): Trade[] {
  const u = rng(seed);
  let p = 100;
  return Array.from({ length: n }, (_, i) => {
    p += gauss(u) * 0.05;
    return { ts: i * 1000, price: Number(p.toFixed(2)), size: 0.5 + u() * 2, side: u() > 0.5 ? 'buy' : 'sell' };
  });
}

describe('offline algo simulator', () => {
  const trades = tape(600);
  const base: AlgoSpec = { algo: 'twap', side: 'buy', qty: 6, durationMs: 300_000, slices: 10, lot: 0.01, maxChild: 1 };
  for (const algo of ['twap', 'vwap', 'pov', 'iceberg', 'is'] as const)
    it(`${algo}: children sum to parent, respect max child, fills tracked`, () => {
      const spec: AlgoSpec = { ...base, algo, participation: 0.2, showSize: 0.7, urgency: 2, profile: new Array(48).fill(1 / 48) };
      const r = simulateAlgo(trades, spec, 0.01);
      const sizes = r.children.map((c) => c.qty);
      expect(sum(sizes)).toBeCloseTo(6, 9);
      expect(sizes.every((x) => x <= (algo === 'iceberg' ? 0.7 : 1) + 1e-9)).toBe(true);
      const st = r.stats();
      expect(st.done).toBe(true);
      expect(st.filled).toBeCloseTo(6, 9);
      expect(st.arrival).toBe(trades[0].price);
      expect(Number.isFinite(st.slipVsArrivalBps!)).toBe(true);
      expect(Number.isFinite(st.slipVsVwapBps!)).toBe(true);
    });

  it('limit price holds children back', () => {
    const r = simulateAlgo(trades, { ...base, limitPrice: 0 }, 0);
    expect(r.children).toHaveLength(0);
  });
});

describe('paper broker child orders', () => {
  it('opens then adds on the same side with a weighted entry; rejects the opposite side', () => {
    const b = new PaperBroker(0);
    const fills: Fill[] = [];
    b.onFill((f) => fills.push(f));
    expect(b.marketChild('long', 1, 'a#1')).toBe(true);
    b.onTrade({ ts: 1, price: 100, size: 1, side: 'buy' });
    expect(b.marketChild('long', 3, 'a#2')).toBe(true);
    expect(b.marketChild('short', 1, 'x')).toBe(false);
    b.onTrade({ ts: 2, price: 104, size: 1, side: 'buy' });
    expect(b.position!.qty).toBe(4);
    expect(b.position!.entry).toBeCloseTo(103, 12);
    expect(fills.map((f) => f.reason)).toEqual(['a#1', 'a#2']);
    b.onTrade({ ts: 3, price: 1, size: 1, side: 'sell' }); // stop at 0 never triggers
    expect(b.position).toBeDefined();
    b.flatten('done');
    b.onTrade({ ts: 4, price: 105, size: 1, side: 'buy' });
    expect(b.position).toBeUndefined();
    expect(fills[2].points).toBeCloseTo(8, 12);
  });

  it('plain enter() entries are unchanged (no reason field)', () => {
    const b = new PaperBroker(0);
    const fills: Fill[] = [];
    b.onFill((f) => fills.push(f));
    b.enter('long', 1, 90, 110, 't');
    b.onTrade({ ts: 1, price: 100, size: 1, side: 'buy' });
    expect(fills[0]).toEqual({ kind: 'entry', side: 'long', price: 100, qty: 1, ts: 1 });
  });
});

describe('microstructure', () => {
  const book: BookSnapshot = { ts: 0, bids: [[99, 3], [98, 1]], asks: [[101, 1], [102, 5]] };
  it('weighted imbalance and microprice', () => {
    expect(weightedImbalance(book, 1)).toBeCloseTo(0.5, 12);
    expect(weightedImbalance(book, 2, 0.5)).toBeCloseTo((2 + 0.5 * -4) / (4 + 0.5 * 6), 12);
    expect(microprice(book)).toBeCloseTo((99 * 1 + 101 * 3) / 4, 12); // 100.5, leaning to the ask
    expect(weightedImbalance({ bids: [], asks: [] })).toBe(0);
    expect(microprice({ bids: [], asks: [] })).toBeNaN();
  });

  it('forward correlation of imbalance with the next mid move', () => {
    const u = rng(4);
    const s: Array<{ ts: number; imb: number; mid: number }> = [];
    let mid = 100;
    let imb = 0;
    for (let i = 0; i < 400; i++) {
      s.push({ ts: i * 1000, imb, mid });
      mid += imb * 0.1 + gauss(u) * 0.01; // imbalance predicts the next move
      imb = u() * 2 - 1;
    }
    const r = imbalanceForwardCorr(s, 1000);
    expect(r.n).toBe(399);
    expect(r.corr).toBeGreaterThan(0.8);
    expect(r.hitRate).toBeGreaterThan(0.8);
  });

  it('queue estimator: trades eat the queue, cancels move us up pro-rata', () => {
    const q = new QueueEstimator('bid', 99, 1, book);
    expect(q.ahead).toBe(3);
    q.onTrade({ ts: 1, price: 99, size: 1, side: 'sell' });
    expect(q.ahead).toBe(2);
    q.onBook({ bids: [[99, 1]], asks: [[101, 1]] }); // level went 2 → 1: all cancels ahead of us (we joined last)
    expect(q.ahead).toBeCloseTo(1, 12);
    q.onTrade({ ts: 2, price: 99, size: 1.5, side: 'sell' });
    expect(q.ahead).toBe(0);
    expect(q.filled).toBeCloseTo(0.5, 12);
    q.onTrade({ ts: 3, price: 99, size: 5, side: 'buy' }); // wrong side
    expect(q.filled).toBeCloseTo(0.5, 12);
  });

  it('lead-lag detects which venue moves first', () => {
    const u = rng(8);
    const a: Array<[number, number]> = [];
    const b: Array<[number, number]> = [];
    let p = 100;
    const path: number[] = [];
    for (let i = 0; i < 600; i++) path.push((p *= Math.exp(gauss(u) * 0.001)));
    for (let i = 0; i < 600; i++) {
      a.push([i * 100, path[i]]);
      b.push([i * 100, path[Math.max(0, i - 3)]]); // B repeats A 300 ms later
    }
    const r = leadLag(a, b, 100, 10, ['HL', 'OKX']);
    expect(r.bestLag).toBe(3);
    expect(r.bestLagMs).toBe(300);
    expect(r.bestCorr).toBeGreaterThan(0.95);
    expect(r.verdict).toContain('HL leads');
  });
});

describe('market-making simulator', () => {
  it('keeps inventory within ±maxInventory and reports stats', () => {
    const u = rng(21);
    const ev: MmEvent[] = [];
    let mid = 100;
    for (let i = 0; i < 3000; i++) {
      mid += gauss(u) * 0.05 + 0.01; // drift up: sellers keep hitting us on the way? buyers lift our asks
      const bid = Math.round((mid - 0.05) * 100) / 100;
      ev.push({ kind: 'book', book: { ts: i * 100, bids: [[bid, 1 + u()]], asks: [[bid + 0.1, 1 + u()]] } });
      const side = u() > 0.4 ? 'buy' : 'sell';
      ev.push({ kind: 'trade', trade: { ts: i * 100 + 50, price: side === 'buy' ? bid + 0.1 : bid, size: 0.5 + u(), side } });
    }
    const cfg = { ...DEFAULT_MM, tick: 0.01, quoteSize: 0.2, maxInventory: 0.5, halfSpreadBps: 2, skewBps: 1, fillShare: 1, markoutMs: 1000 };
    const sim = runMarketMaker(ev, cfg);
    const st = sim.stats();
    expect(st.fills).toBeGreaterThan(50);
    expect(st.maxAbsInventory).toBeLessThanOrEqual(0.5 + 1e-12);
    for (const [, inv] of sim.series) expect(Math.abs(inv)).toBeLessThanOrEqual(0.5 + 1e-12);
    expect(Number.isFinite(st.pnl)).toBe(true);
    expect(st.adverseShare).toBeGreaterThanOrEqual(0);
    expect(st.adverseShare).toBeLessThanOrEqual(1);
    expect(sim.cash + sim.inventory * mid).toBeCloseTo(st.pnl, 0);
  });

  it('skews quotes away from inventory', () => {
    const cfg = { ...DEFAULT_MM, tick: 0.01, quoteSize: 1, maxInventory: 5, halfSpreadBps: 10, skewBps: 10, fillShare: 1 };
    const book: BookSnapshot = { ts: 0, bids: [[99.5, 1]], asks: [[100.5, 1]] };
    const flat = runMarketMaker([{ kind: 'book', book }], cfg);
    const long = runMarketMaker([{ kind: 'book', book }, { kind: 'trade', trade: { ts: 1, price: 99, size: 3, side: 'sell' } }, { kind: 'book', book: { ...book, ts: 2 } }], cfg);
    expect(long.inventory).toBe(1);
    expect(long.ask!.price).toBeLessThan(flat.ask!.price);
    expect(long.bid!.price).toBeLessThan(flat.bid!.price);
  });
});
