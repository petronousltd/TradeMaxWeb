import { describe, expect, it } from 'vitest';
import { autoParticipation, classifyCreamer, dayStats, markToMarket, percentile, presetFor } from '../src/ui/liveStrategyMount';
import { CreamerEngine, DEFAULT_CREAMER } from '../src/strategy/creamer';
import { DEFAULT_RISK, RiskManager } from '../src/strategy/risk';
import { PaperBroker } from '../src/exec/paper';
import { FootprintBar, PriceGrid } from '../src/core/types';

describe('live strategy helpers', () => {
  it('percentile and auto participation', () => {
    expect(percentile([1, 2, 3, 4, 5], 0.5)).toBe(3);
    expect(percentile([10, 20], 0.6)).toBeCloseTo(16);
    expect(autoParticipation(Array.from({ length: 100 }, (_, i) => i + 1))).toBe(60);
    expect(Number.isNaN(autoParticipation([]))).toBe(true);
  });

  it('classifies Creamer events into alert types', () => {
    expect(classifyCreamer({ level: 'signal', text: 'Discount zone reached — armed, waiting for absorption' })?.type).toBe('forming');
    expect(classifyCreamer({ level: 'trade', text: 'ENTRY LONG 2 @ ~100, stop 99, target 103 (~3.0R)' })).toEqual({ type: 'triggered', title: 'ENTRY LONG' });
    expect(classifyCreamer({ level: 'trade', text: 'EXIT (stop) @ 99  -1.00R  -2.00' })?.type).toBe('lost');
    expect(classifyCreamer({ level: 'trade', text: 'EXIT (target) @ 103  2.50R  +5.00' })?.title).toBe('EXIT +2.50R');
    expect(classifyCreamer({ level: 'trade', text: 'Trail stop → 101' })).toBeUndefined();
    expect(classifyCreamer({ level: 'info', text: 'New session' })).toBeUndefined();
  });

  it('marks positions to market and sums the day', () => {
    const m = markToMarket({ side: 'short', qty: 2, entry: 100, stop: 102, target: 96, risk: 2 }, 99, 5);
    expect(m.pnl).toBe(10);
    expect(m.r).toBe(0.5);
    expect(m.toStop).toBe(3);
    expect(m.toTarget).toBe(3);
    const s = dayStats([
      { ts: 1, kind: 'entry', side: 'long', price: 1, qty: 1, symbol: 'X', source: 'p' },
      { ts: 2, kind: 'target', side: 'long', price: 2, qty: 1, r: 2, pnl: 20, symbol: 'X', source: 'p' },
      { ts: 3, kind: 'stop', side: 'long', price: 1, qty: 1, r: -1, pnl: -30, symbol: 'X', source: 'p' },
    ]);
    expect(s).toMatchObject({ trades: 2, wins: 1, netR: 1, netPnl: -10, maxDd: 30 });
    expect(presetFor('00:00', 1440)).toBe('all');
    expect(presetFor('09:31', 90)).toBe('custom');
  });

  it('warms the strategy up from history without events or orders', () => {
    const grid = new PriceGrid(1);
    const broker = new PaperBroker(0);
    const eng = new CreamerEngine({ ...DEFAULT_CREAMER, tz: 'UTC', sessionStart: '00:00' }, grid, new RiskManager(DEFAULT_RISK), broker);
    const events: string[] = [];
    eng.onEvent((e) => events.push(e.text));
    const bars: FootprintBar[] = [];
    const t0 = Date.UTC(2026, 0, 5);
    for (let i = 0; i < 600; i++) {
      const p = 100 + 10 * Math.sin(i / 15) + i * 0.02;
      const lv = new Map([[grid.row(p), { bid: 5, ask: 5 }]]);
      bars.push({ start: t0 + i * 300_000, open: p, high: p + 1, low: p - 1, close: p, volume: 10, delta: 0, maxDelta: 0, minDelta: 0, trades: 1, levels: lv });
    }
    expect(eng.warmup(bars)).toBe(true);
    expect(events).toEqual([]);
    expect(eng.prevVA).toBeDefined();
    expect(eng.bars.length).toBe(600);
    expect(broker.position).toBeUndefined();
  });
});
