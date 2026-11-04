import { describe, expect, it } from 'vitest';
import type { BridgeCommand } from '../src/feeds/bridgeProtocol';
import { LiveBroker } from '../src/exec/liveBroker';
import { LiquidityEngine } from '../src/indicators/liquidityMap';
import { scopeStorage } from '../src/ui/winScope';

describe('audit fixes (1.38.2)', () => {
  it('a live flatten that cannot be sent is reported and keeps the working order state', () => {
    let up = true;
    const sent: BridgeCommand[] = [];
    const refused: string[] = [];
    const lb = new LiveBroker({
      send: (c) => (up ? (sent.push(c), true) : false),
      account: 'A1',
      symbol: 'NQ',
      approve: () => ({ ok: true, riskUsd: 10 }),
      sent: () => undefined,
      pointValue: () => 2,
      lastPrice: () => 100,
      tick: () => 0.25,
      algoStopTicks: () => 8,
      now: () => 0,
      refused: (what, why) => refused.push(`${what}: ${why}`),
    });
    expect(lb.enterFor('manual', 'long', 1, 95, 110, 't')).toBeUndefined();
    expect(lb.hasPending).toBe(true);
    up = false;
    lb.flatten('test');
    expect(refused.join()).toMatch(/FLATTEN: bridge not connected .* still OPEN/);
    expect(lb.hasPending).toBe(true); // nothing was cancelled bridge-side
    up = true;
    lb.flatten('test');
    expect(sent.at(-1)).toMatchObject({ t: 'flatten', account: 'A1', symbol: 'NQ' });
    expect(lb.hasPending).toBe(false);
  });

  it("an anonymous enter() reports why a live order was refused", () => {
    const refused: string[] = [];
    const lb = new LiveBroker({
      send: () => true,
      account: 'A1',
      symbol: 'NQ',
      approve: () => ({ ok: false, reason: 'max risk per trade' }),
      sent: () => undefined,
      pointValue: () => 2,
      lastPrice: () => 100,
      tick: () => 0.25,
      algoStopTicks: () => 8,
      now: () => 0,
      refused: (what, why) => refused.push(`${what}: ${why}`),
    });
    lb.enter('long', 1, 95, 110, 't');
    expect(refused).toEqual(['entry: max risk per trade']);
  });

  it("the liquidity engine reports a candle's sweeps even when its log is trimmed", () => {
    const e = new LiquidityEngine();
    let seen = 0;
    let logged = 0;
    // Saw-tooth: every few candles a new swing forms and is taken.
    for (let i = 0; i < 6000; i++) {
      const base = 100 + (i % 7 < 3 ? i % 7 : 6 - (i % 7)) * 2;
      const b = { t: i * 60_000, o: base, h: base + 1 + (i % 3) * 0.5, l: base - 1 - (i % 2) * 0.5, c: base + (i % 2 ? 0.3 : -0.3), v: 1 };
      const before = e.sweeps.length;
      e.push(b);
      seen += e.lastSweeps.length;
      logged += Math.max(0, e.sweeps.length - before);
    }
    expect(seen).toBeGreaterThan(500); // the log (max 500) was trimmed
    expect(seen).toBeGreaterThan(logged); // the old `slice(before)` lost the events of each trimming candle
  });

  it('live-trading safety keys are shared by every chart window', () => {
    class Store {
      m = new Map<string, string>();
      getItem(k: string) {
        return this.m.has(k) ? this.m.get(k)! : null;
      }
      setItem(k: string, v: string) {
        this.m.set(k, String(v));
      }
      removeItem(k: string) {
        this.m.delete(k);
      }
    }
    const s = new Store();
    scopeStorage(Store.prototype, s, 'w3:');
    s.setItem('trademax.live.lock.v1', '{"day":"x","reason":"daily loss"}');
    s.setItem('trademax.layout', '9');
    expect(s.m.get('trademax.live.lock.v1')).toBe('{"day":"x","reason":"daily loss"}'); // unscoped: all windows see it
    expect(s.m.get('w3:trademax.layout')).toBe('9');
    expect(s.m.has('trademax.layout')).toBe(false);
  });
});
