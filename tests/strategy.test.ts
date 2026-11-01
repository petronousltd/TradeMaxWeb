import { describe, expect, it } from 'vitest';
import { applyTrade, FootprintAggregator, newBar } from '../src/core/footprint';
import { inWindow } from '../src/core/session';
import { FootprintBar, PriceGrid } from '../src/core/types';
import { Fill, PaperBroker } from '../src/exec/paper';
import { SyntheticFeed } from '../src/feeds/synthetic';
import { parseTradesCsv } from '../src/feeds/replay';
import { CreamerEngine, DEFAULT_CREAMER, StrategyEvent } from '../src/strategy/creamer';
import { DEFAULT_RISK, RiskManager } from '../src/strategy/risk';

describe('risk manager', () => {
  it('sizes so a stop-out loses at most riskPerTrade', () => {
    const r = new RiskManager({ ...DEFAULT_RISK, riskPerTrade: 200, pointValue: 2 });
    expect(r.size(20000, 19990)).toBe(10); // 10 pts × $2 = $20 per contract
    expect(r.size(20000, 19900)).toBe(1);
    expect(r.size(20000, 19800)).toBe(0); // $400 per contract > risk → skip
  });

  it('locks the session after two consecutive losses', () => {
    const r = new RiskManager({ ...DEFAULT_RISK, maxTradesPerSession: 10 });
    r.onExit(-50);
    expect(r.blocked()).toBeUndefined();
    r.onExit(-50);
    expect(r.blocked()).toMatch(/2 losses/);
    r.newSession();
    expect(r.blocked()).toBeUndefined();
  });
});

describe('paper broker', () => {
  it('fills entry on the next trade and stops out through the stop', () => {
    const b = new PaperBroker(0);
    const fills: Fill[] = [];
    b.onFill((f) => fills.push(f));
    b.enter('long', 2, 95, 110, 't');
    b.onTrade({ ts: 1, price: 100, size: 1, side: 'buy' });
    b.onTrade({ ts: 2, price: 94, size: 1, side: 'sell' });
    expect(fills.map((f) => f.kind)).toEqual(['entry', 'stop']);
    expect(fills[1].price).toBe(94); // gap through the stop fills at the worse trade price
    expect(fills[1].r).toBeCloseTo(-1.2);
  });

  it('only fills targets when traded through', () => {
    const b = new PaperBroker(0);
    const fills: Fill[] = [];
    b.onFill((f) => fills.push(f));
    b.enter('short', 1, 105, 90, 't');
    b.onTrade({ ts: 1, price: 100, size: 1, side: 'sell' });
    b.onTrade({ ts: 2, price: 90, size: 1, side: 'sell' });
    expect(fills).toHaveLength(1);
    b.onTrade({ ts: 3, price: 89.75, size: 1, side: 'sell' });
    expect(fills[1]).toMatchObject({ kind: 'target', price: 90, r: 2 });
  });
});

describe('CSV replay parser', () => {
  it('accepts headers in any order and several side/time formats', () => {
    const t = parseTradesCsv('side,price,qty,timestamp\nB,100.25,3,2026-01-05T14:30:00Z\nsell,100,1,1767623401\n');
    expect(t).toEqual([
      { ts: Date.UTC(2026, 0, 5, 14, 30), price: 100.25, size: 3, side: 'buy' },
      { ts: 1767623401000, price: 100, size: 1, side: 'sell' },
    ]);
  });

  it('reads Databento side codes (A = sell aggressor) and ns / µs timestamps', () => {
    const t = parseTradesCsv('ts_event,price,size,side\n1767623401000000000,100,1,A\n1767623402000000,101,2,B\n');
    expect(t).toEqual([
      { ts: 1767623401000, price: 100, size: 1, side: 'sell' },
      { ts: 1767623402000, price: 101, size: 2, side: 'buy' },
    ]);
  });
});

describe('Creamer engine — scripted A+ long', () => {
  /** One 5-minute bar; `levels` = {price: [bid, ask]} applied low→high, bid before ask. */
  function mk(i: number, h: number, l: number, o: number, c: number, levels?: Record<number, [number, number]>): FootprintBar {
    const start = Date.UTC(2026, 0, 5, 13, 15) + i * 300_000; // bar 15 = 09:30 New York
    const b = newBar(start, o);
    const lv = levels ?? Object.fromEntries(Array.from({ length: h - l + 1 }, (_, k) => [l + k, [10, 10]]));
    for (const [p, [bid, ask]] of Object.entries(lv)) {
      if (bid) applyTrade(b, { ts: start, price: Number(p), size: bid, side: 'sell' }, grid1);
      if (ask) applyTrade(b, { ts: start, price: Number(p), size: ask, side: 'buy' }, grid1);
    }
    Object.assign(b, { open: o, high: h, low: l, close: c });
    return b;
  }
  const grid1 = new PriceGrid(1);

  it('leg → discount zone → absorption → dominance shift → failed retest → entry → target', () => {
    const cfg = { ...DEFAULT_CREAMER, bias: 'long' as const, requireOutsideValue: false, swingStrength: 2, minorStrength: 1, minLegRows: 10, participationMin: 0 };
    const broker = new PaperBroker(0);
    const engine = new CreamerEngine(cfg, grid1, new RiskManager(DEFAULT_RISK), broker);
    const events: string[] = [];
    const fills: Fill[] = [];
    engine.onEvent((e) => events.push(e.text));
    broker.onFill((f) => fills.push(f));

    // Up leg 100 → 140 with an internal higher low at bar 6.
    const path: Array<[number, number, number, number]> = [
      [106, 102, 105, 103], [104, 101, 103, 102], [103, 100, 102, 101], [110, 101, 101, 109], [118, 108, 109, 117],
      [122, 114, 117, 120], [120, 112, 120, 113], [128, 115, 113, 127], [134, 124, 127, 133], [138, 130, 133, 137],
      [140, 134, 137, 135], [137, 131, 135, 132], [135, 128, 132, 129], [130, 122, 129, 123], [124, 116, 123, 117],
    ];
    path.forEach(([h, l, o, c], i) => engine.onBarClose(mk(i, h, l, o, c)));
    expect(engine.leg).toMatchObject({ dir: 'up', low: 100, high: 140, valid: true });
    expect(engine.leg!.shallow).toBeCloseTo(111.8);
    expect(engine.leg!.deep).toBeCloseTo(104.56);

    // 09:30 — sellers drive into the zone and close on the low: armed, no absorption yet.
    const sell = Object.fromEntries(Array.from({ length: 8 }, (_, k) => [110 + k, [50, 10] as [number, number]]));
    engine.onBarClose(mk(15, 117, 110, 116, 110, sell));
    expect(engine.phase).toBe('armed');

    // 09:35 — heavy selling at 107–109 gets absorbed, buyers take over and close near the high.
    engine.onBarClose(
      mk(16, 112, 107, 111, 111.5, { 107: [100, 10], 108: [100, 10], 109: [100, 10], 110: [10, 200], 111: [10, 200], 112: [10, 200] }),
    );
    expect(engine.phase).toBe('shifted');

    // 09:40 — sellers try again, fail above the first failure (107), bar flips bullish → entry.
    engine.onBarClose(mk(17, 113, 109, 112, 112.8, { 109: [50, 0], 110: [5, 40], 111: [5, 40], 112: [5, 40], 113: [0, 30] }));
    expect(engine.phase).toBe('in-trade');
    expect(events.find((e) => e.startsWith('ENTRY LONG'))).toMatch(/stop 105, target 140/);

    broker.onTrade({ ts: 1, price: 113, size: 1, side: 'buy' }); // entry fill
    broker.onTrade({ ts: 2, price: 141, size: 1, side: 'buy' }); // through the swing-high target
    expect(fills.map((f) => f.kind)).toEqual(['entry', 'target']);
    expect(fills[1].r).toBeCloseTo((140 - 113) / (113 - 105));
    expect(engine.phase).toBe('idle');
  });

  it('does not arm or enter inside a news blackout window', () => {
    const t930 = Date.UTC(2026, 0, 5, 13, 15) + 15 * 300_000; // bar 15 start
    const cfg = {
      ...DEFAULT_CREAMER,
      bias: 'long' as const,
      requireOutsideValue: false,
      swingStrength: 2,
      minorStrength: 1,
      minLegRows: 10,
      participationMin: 0,
      newsBlackouts: [{ from: t930 + 60_000, to: t930 + 20 * 60_000, title: 'USD CPI' }],
    };
    const engine = new CreamerEngine(cfg, grid1, new RiskManager(DEFAULT_RISK), new PaperBroker(0));
    const events: string[] = [];
    engine.onEvent((e) => events.push(e.text));
    const path: Array<[number, number, number, number]> = [
      [106, 102, 105, 103], [104, 101, 103, 102], [103, 100, 102, 101], [110, 101, 101, 109], [118, 108, 109, 117],
      [122, 114, 117, 120], [120, 112, 120, 113], [128, 115, 113, 127], [134, 124, 127, 133], [138, 130, 133, 137],
      [140, 134, 137, 135], [137, 131, 135, 132], [135, 128, 132, 129], [130, 122, 129, 123], [124, 116, 123, 117],
    ];
    path.forEach(([h, l, o, c], i) => engine.onBarClose(mk(i, h, l, o, c)));
    const sell = Object.fromEntries(Array.from({ length: 8 }, (_, k) => [110 + k, [50, 10] as [number, number]]));
    engine.onBarClose(mk(15, 117, 110, 116, 110, sell)); // 09:30 bar overlaps the 09:31 blackout start
    expect(engine.phase).toBe('idle');
    expect(events.some((e) => /news blackout: USD CPI/.test(e))).toBe(true);
  });
});

describe('Creamer engine on synthetic data (end-to-end)', () => {
  it('runs a full simulated day without breaking its own risk rules', () => {
    const grid = new PriceGrid(0.5);
    const feed = new SyntheticFeed({ seed: 7, startTs: Date.UTC(2026, 0, 4, 17, 0) });
    const { trades } = feed.generate(36 * 3600);
    const fp = new FootprintAggregator(grid, 5 * 60_000, 100_000);
    const broker = new PaperBroker(0.125);
    const risk = new RiskManager(DEFAULT_RISK);
    const engine = new CreamerEngine(DEFAULT_CREAMER, grid, risk, broker);
    const events: StrategyEvent[] = [];
    const fills: Fill[] = [];
    engine.onEvent((e) => events.push(e));
    broker.onFill((f) => fills.push(f));

    for (const t of trades) {
      const u = fp.add(t);
      if (u.closed) engine.onBarClose(u.closed);
      broker.onTrade(t);
    }

    expect(engine.bars.length).toBeGreaterThan(300);
    expect(engine.prevVA).toBeDefined();
    expect(events.some((e) => e.text.startsWith('New '))).toBe(true);

    // Invariants: every entry has a protective stop on the correct side, and exits follow entries.
    const entries = events.filter((e) => e.text.startsWith('ENTRY'));
    for (const e of entries) {
      const m = /ENTRY (LONG|SHORT) .* @ ~([\d.]+), stop ([\d.]+)/.exec(e.text)!;
      const [px, stop] = [Number(m[2]), Number(m[3])];
      expect(m[1] === 'LONG' ? stop < px : stop > px).toBe(true);
    }
    let open = 0;
    for (const f of fills) {
      open += f.kind === 'entry' ? 1 : -1;
      expect(open === 0 || open === 1).toBe(true);
    }
    // Only enters inside the NY window (event ts = start of the bar that triggered it).
    for (const e of entries) expect(inWindow(e.ts, 'America/New_York', '09:30', 90)).toBe(true);
    console.log(`synthetic day: ${engine.bars.length} bars, ${entries.length} entries, ${fills.length} fills`);
  });
});
