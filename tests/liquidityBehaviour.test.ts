import { describe, expect, it } from 'vitest';
import type { ExpBar } from '../src/indicators/expansion';
import { Behaviour, measureBehaviour, rate, suggestNextAction, verdict } from '../src/indicators/liquidityBehaviour';
import { LiquidityEngine } from '../src/indicators/liquidityMap';

const H = 3_600_000;
function walk(n: number, seed = 11): ExpBar[] {
  let s = seed;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const out: ExpBar[] = [];
  let p = 100;
  for (let i = 0; i < n; i++) {
    const o = p;
    p += (rnd() - 0.5) * 2;
    out.push({ t: i * H, o, h: Math.max(o, p) + rnd() * 0.5, l: Math.min(o, p) - rnd() * 0.5, c: p, v: 1 });
  }
  return out;
}
const fmt = (p: number) => p.toFixed(2);

describe('per-market liquidity behaviour', () => {
  it('a random walk behaves like chance', () => {
    const b = measureBehaviour(walk(4000));
    expect(b.toward.n).toBeGreaterThan(300);
    expect(b.sweep.n + b.break.n).toBeGreaterThan(100);
    for (const v of [b.toward, b.sweep, b.break]) if (v.n >= 30) expect(Math.abs(rate(v).z)).toBeLessThan(4);
  });

  it('verdict needs 30 cases and 2 standard errors', () => {
    expect(verdict({ n: 10, hits: 10, chanceSum: 5, varSum: 2.5 })).toBe('too few');
    expect(verdict({ n: 100, hits: 70, chanceSum: 50, varSum: 25 })).toBe('continues');
    expect(verdict({ n: 100, hits: 30, chanceSum: 50, varSum: 25 })).toBe('reverses');
    expect(verdict({ n: 100, hits: 53, chanceSum: 50, varSum: 25 })).toBe('chance');
  });
});

describe('next action', () => {
  const base = (): LiquidityEngine => {
    const e = new LiquidityEngine({ swingLen: 2, eqTolAtr: 0.1, maxPools: 40, periodLevels: false });
    const path = [100, 103, 105, 103, 100, 97, 95, 97, 100, 102, 104.5, 102, 100, 98, 95.5, 98, 100];
    path.forEach((p, i) => e.push({ t: i * H, o: p, h: p + 0.3, l: p - 0.3, c: p, v: 1 }));
    return e;
  };
  const beh = (sweepHits: number): Behaviour => ({
    bars: 3000,
    toward: { n: 500, hits: 345, chanceSum: 350, varSum: 105 },
    sweep: { n: 100, hits: sweepHits, chanceSum: 55, varSum: 24.75, away: [60, 58, 56, 55], awayN: [100, 100, 100, 100] },
    break: { n: 100, hits: 68, chanceSum: 68, varSum: 21.8, away: [40, 42, 45, 47], awayN: [100, 100, 100, 100] },
  });

  it('between pools: waits, names the likely draw and where not to put stops', () => {
    const a = suggestNextAction({ engine: base(), price: 100, behaviour: beh(55), pUp: 0.6, fmt });
    expect(a.kind).toBe('wait');
    expect(a.headline).toMatch(/next draw ↑/);
    expect(a.steps.join(' ')).toMatch(/Keep stops away from SSL/);
  });

  it('at a pool: watch for sweep or break on the close', () => {
    const e = base();
    const above = e.nearest(100).above!;
    const a = suggestNextAction({ engine: e, price: above.price - 0.1, behaviour: beh(55), pUp: 0.7, fmt });
    expect(a.kind).toBe('watch');
    expect(a.steps.join(' ')).toMatch(/sweep/);
  });

  it('after a sweep: a plan only when this market reverses beyond chance', () => {
    const e = base();
    const above = e.nearest(100).above!;
    e.push({ t: 17 * H, o: 100, h: above.price + 0.5, l: 99.5, c: 100.5, v: 1 });
    expect(e.sweeps.at(-1)?.how).toBe('sweep');
    const noEdge = suggestNextAction({ engine: e, price: 100.5, behaviour: beh(56), pUp: 0.5, fmt });
    expect(noEdge.kind).toBe('wait');
    expect(noEdge.headline).toMatch(/no proven follow-through/);
    // A tendency alone no longer gives a pullback entry with a tight stop: without a live plan it says "no clean entry".
    const reverses = suggestNextAction({ engine: e, price: 100.5, behaviour: beh(35), pUp: 0.5, fmt });
    expect(reverses.kind).toBe('wait');
    expect(reverses.dir).toBe(-1);
    expect(reverses.headline).toMatch(/no clean entry/);
  });

  it('a live plan shows as ARMED (watch, waiting for the opposing sweep) and then as an open PLAN with reward:risk', () => {
    const e = base();
    const pool = { id: 1, side: 'sell' as const, price: 100, kind: 'swing' as const, strength: 1, touches: 1, born: 0 };
    const opp = { id: 2, side: 'buy' as const, price: 110, kind: 'equal' as const, strength: 2, touches: 2, born: 0 };
    const armed = { rule: 'sweepConfirm' as const, how: 'break' as const, dir: -1 as const, eventIdx: 5, eventT: 0, pool, opp, target: 95, atr: 2, state: 'armed' as const, ageBars: 3 };
    const w = suggestNextAction({ engine: e, price: 101, behaviour: beh(65), fmt, plan: armed, cat: 'synthetic' });
    expect(w).toMatchObject({ kind: 'watch', stage: 'armed', dir: -1, opp: 110, target: 95 });
    expect(w.headline).toMatch(/Armed SHORT — sell after a sweep of BSL EQUAL ×2 110/);
    expect(w.steps.join(' ')).toMatch(/Cancel if a candle closes above 110/);
    expect(w.steps.join(' ')).toMatch(/Tested out of sample on synthetic markets/);
    const open = suggestNextAction({ engine: e, price: 107, behaviour: beh(65), fmt, plan: { ...armed, state: 'open', entry: 107, stop: 111 } });
    expect(open).toMatchObject({ kind: 'plan', stage: 'open', entry: 107, stop: 111, target: 95 });
    expect(open.rr).toBeCloseTo(3);
  });
});

describe('analyzeMarket (panel + scanner)', () => {
  it('returns pools, behaviour and an action from candles alone', async () => {
    const { analyzeMarket } = await import('../src/indicators/liquidityBehaviour');
    const a = analyzeMarket(walk(1200), H, undefined, fmt)!;
    expect(a.behaviour.bars).toBe(1200);
    expect(['wait', 'watch', 'plan']).toContain(a.action.kind);
    expect(a.engine.pools.length).toBeGreaterThan(0);
    expect(analyzeMarket(walk(100), H)).toBeUndefined();
  });
});
