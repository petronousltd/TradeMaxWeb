import { describe, expect, it } from 'vitest';
import { FootprintAggregator } from '../src/core/footprint';
import { PriceGrid } from '../src/core/types';
import { SyntheticFeed } from '../src/feeds/synthetic';
import { DEFAULT_CREAMER } from '../src/strategy/creamer';
import { replayCreamer } from '../src/strategy/creamerReplay';
import { DEFAULT_RISK } from '../src/strategy/risk';

/** Permissive settings so the engine trades on synthetic data (as in backtest.test.ts). */
const CFG = {
  ...DEFAULT_CREAMER,
  bias: 'both' as const,
  requireOutsideValue: false,
  requireInternalStructure: false,
  participationMin: 0,
  tradeWindowStart: '00:00',
  tradeWindowMinutes: 1440,
  swingStrength: 3,
  minorStrength: 1,
  minLegRows: 4,
  armedTimeoutBars: 10,
  retestTimeoutBars: 6,
};
const RISK = { ...DEFAULT_RISK, maxTradesPerSession: 50, maxConsecutiveLosses: 50, dailyLossLimit: 1e9, riskPerTrade: 1000, pointValue: 2 };

function bars() {
  const fp = new FootprintAggregator(new PriceGrid(0.5), 180_000, 100_000);
  for (const t of new SyntheticFeed({ seed: 7, startTs: Date.UTC(2026, 0, 4, 17, 0) }).generate(24 * 3600).trades) fp.add(t);
  return fp.bars.slice(0, -1);
}

describe('TM Creamer on the chart history', () => {
  const bs = bars();
  const rep = replayCreamer(bs, CFG, RISK, 0.5);

  it('draws every step of the process, in time order, with prices inside the bars', () => {
    const kinds = new Set(rep.marks.map((m) => m.kind));
    for (const k of ['armed', 'absorb', 'shift', 'entry', 'exit'] as const) expect(kinds.has(k)).toBe(true);
    // Steps are stamped with their bar open; exits with the fill time inside the bar, so compare the steps only.
    const steps = rep.marks.filter((m) => m.kind !== 'exit');
    for (let i = 1; i < steps.length; i++) expect(steps[i].ts).toBeGreaterThanOrEqual(steps[i - 1].ts);
    expect(rep.withFootprint).toBe(rep.bars);
    const lo = Math.min(...bs.map((b) => b.low));
    const hi = Math.max(...bs.map((b) => b.high));
    for (const m of rep.marks) expect(m.price >= lo - 50 && m.price <= hi + 50).toBe(true);
  });

  it('trades have a stop on the losing side, exit after entry, and an R that matches the prices', () => {
    expect(rep.trades.length).toBeGreaterThan(2);
    for (const t of rep.trades) {
      const d = t.side === 'long' ? 1 : -1;
      expect(d * (t.entry - t.stop)).toBeGreaterThan(0);
      expect(t.exitTs).toBeGreaterThan(t.entryTs);
      expect(t.r).toBeCloseTo((d * (t.exit - t.entry)) / Math.abs(t.entry - t.stop), 6);
    }
  });

  it('never looks ahead: a shorter history gives the same steps up to its end', () => {
    const cut = Math.floor(bs.length * 0.6);
    const part = replayCreamer(bs.slice(0, cut), CFG, RISK, 0.5);
    const end = bs[cut - 1].start;
    const same = (ms: typeof rep.marks) => ms.filter((m) => m.kind !== 'exit' && m.ts < end).map((m) => `${m.kind}|${m.ts}|${m.price}`);
    expect(same(part.marks)).toEqual(same(rep.marks));
  });

  it('estimated backfill candles (approx) never confirm a setup, even with a footprint', () => {
    const bare = bs.map((b) => ({ ...b, approx: true }));
    const r = replayCreamer(bare, CFG, RISK, 0.5);
    expect(r.withFootprint).toBe(0);
    expect(r.trades.length).toBe(0);
    expect(r.marks.some((m) => m.kind === 'absorb' || m.kind === 'entry')).toBe(false);
  });
});
