import { describe, expect, it } from 'vitest';
import { DAY, HOUR } from '../src/core/timeframes';
import type { Bar } from '../src/indicators/barTools';
import { confirmation, LZ_DEFAULTS, runLiquidityZones } from '../src/indicators/liquidityZones';
import { tradesScanHit } from '../src/indicators/tradeScan';
import { barsLeft, OB_DEFAULTS, runObRetest } from '../src/indicators/obRetest';
import { BREAK_DEFAULTS, runSmartBreakout } from '../src/indicators/smartBreakout';
import { runSmartMoneyTrap, TRAP_DEFAULTS } from '../src/indicators/smartMoneyTrap';
import { longTarget, runWyckoff, shortTarget, WY_DEFAULTS } from '../src/indicators/wyckoffAccumulation';
import { STRATEGIES } from '../src/notify/rules';
import { LZ_GROUPS, LZ_UI, lzEntryText, lzEventText, nearest } from '../src/ui/liquidityZonesMount';
import { OB_GROUPS, OB_UI, obBlockText, obEntryText, obOutText, obTouchText } from '../src/ui/obRetestMount';
import { BREAK_GROUPS, BREAK_UI, breakCaption, breakOutText, breakText } from '../src/ui/smartBreakoutMount';
import { TRAP_GROUPS, TRAP_UI, trapEntryText } from '../src/ui/smartMoneyTrapMount';
import { WY_GROUPS, WY_UI, wyEntryText, wyEventText, wyStatus } from '../src/ui/wyckoffMount';

const f = (v: number) => v.toFixed(2);
const strategyOf = (text: string) => STRATEGIES.filter((s) => s.match.test(text)).map((s) => s.name);
/** Made-up candles with trends, quiet stretches and volume bursts; the same ones for the same seed. */
function market(seed: number, n = 1500): Bar[] {
  let s = seed, p = 100, drift = 0, size = 1;
  const rnd = () => ((s = (s * 16807) % 2147483647) - 1) / 2147483646;
  return Array.from({ length: n }, (_, i) => {
    if (i % 40 === 0) [drift, size] = [(rnd() - 0.5) * 0.5, 0.2 + rnd() * 1.2];
    const o = p, c = o + drift + (rnd() - 0.5) * size * 2, h = Math.max(o, c) + rnd() * size, l = Math.min(o, c) - rnd() * size;
    p = c;
    return { t: i * 4 * HOUR, o, h, l, c, v: 100 + rnd() * 100 + (rnd() > 0.85 ? 300 : 0) };
  });
}
const flip = (b: readonly Bar[]): Bar[] => b.map((x) => ({ ...x, o: 1000 - x.o, h: 1000 - x.l, l: 1000 - x.h, c: 1000 - x.c }));
/** Candles along straight lines through [bar, price]; `set` replaces single ones. */
function path(corners: Array<[number, number]>, set: Record<number, Partial<Bar>> = {}, wick = 0.3): Bar[] {
  const out: Bar[] = [];
  for (let n = 1; n < corners.length; n++) {
    const [i0, p0] = corners[n - 1], [i1, p1] = corners[n];
    for (let i = i0; i < i1; i++) {
      const o = p0 + ((p1 - p0) * (i - i0)) / (i1 - i0), c = p0 + ((p1 - p0) * (i + 1 - i0)) / (i1 - i0);
      out.push({ t: i * HOUR, o, c, h: Math.max(o, c) + wick, l: Math.min(o, c) - wick, v: 100, ...set[i] });
    }
  }
  return out;
}
const daily = (b: readonly Bar[]): Bar[] => {
  const out: Bar[] = [];
  for (let i = 0; i + 6 <= b.length; i += 6) {
    const d = b.slice(i, i + 6);
    out.push({ t: d[0].t, o: d[0].o, h: Math.max(...d.map((x) => x.h)), l: Math.min(...d.map((x) => x.l)), c: d[5].c, v: 1 });
  }
  return out;
};
const seeds = [7, 42, 2026];

describe('Smart Breakout', () => {
  const run = (b: Bar[], q = {}) => runSmartBreakout(b, { ...BREAK_DEFAULTS, minGrade: 'C', trend: false, ...q }, b.map((x) => x.c - x.o), daily(b));
  const quiet = path([[0, 100], [15, 130], [30, 100], [45, 130], [60, 100], [75, 130], [90, 100], [105, 130], [120, 100], [135, 130], [150, 115]]);
  // Small candles between 114.5 and 117.1, then one strong candle.
  const base = Array.from({ length: 30 }, (_, i): Bar => {
    const mid = [115, 115.8, 116.6, 115.8][i % 4];
    return { t: (150 + i) * HOUR, o: mid - 0.2, c: mid + 0.2, h: mid + 0.5, l: mid - 0.5, v: 100 };
  });
  const b = [...quiet, ...base, { t: 180 * HOUR, o: 116, h: 118.6, l: 115.9, c: 118.5, v: 400 }];

  it('takes the close out of a squeeze and boxes exactly the squeezed bars', () => {
    const r = run(b), k = r.breakouts[0];
    expect(r.breakouts).toHaveLength(1);
    expect([k.i, k.dir, k.zone.hi, k.zone.lo]).toEqual([180, 1, 117.1, 114.5]);
    expect(k.bars).toBe(180 - k.zone.from);
    expect(r.trades[0].entry).toBe(118.5);
    expect(r.trades[0].stop).toBeCloseTo(118.5 - 1.5 * r.trades[0].atr, 9);
  });
  it('says why a close outside is not taken', () => {
    const last = (x: Partial<Bar>) => [...b.slice(0, -1), { ...b[180], ...x }];
    expect(run(last({ v: 110 })).missed.pop()?.why).toBe('volume');
    expect(run(last({ o: 118.3 })).missed.pop()?.why).toBe('body');
    expect(run(last({ h: 127, c: 126 })).missed.pop()?.why).toBe('climax');
    expect(run(b, { minRange: 3 }).missed.pop()?.why).toBe('narrow');
  });
  it('trails by the ATR of the entry and never loosens; the exit is the trail or a worse open', () => {
    let n = 0;
    for (const s of seeds)
      for (const t of run(market(s), { regime: 'off', vol: 0, body: 0.2, maxRange: 9, maxBar: 0 }).trades) {
        for (let k = 1; k < t.trail.length; k++) expect((t.trail[k] - t.trail[k - 1]) * t.dir).toBeGreaterThanOrEqual(0);
        if (t.r === undefined) continue;
        expect((t.exit! - t.trail[t.trail.length - 1]) * t.dir).toBeLessThanOrEqual(0);
        expect(t.r).toBeCloseTo(((t.exit! - t.entry) * t.dir) / (1.5 * t.atr), 9);
        n++;
      }
    expect(n).toBeGreaterThan(5);
  });
  it('writes texts that belong to it', () => {
    const r = run(b), k = r.breakouts[0], t = { ...r.trades[0], r: 1.234, exit: 120 };
    expect(breakCaption(k)).toMatch(/^\d+b \/ \d\.\dx ATR$/);
    expect(breakText(k, t, 118.5, 'X', f)).toContain('LONG X @ 118.50 · SL');
    for (const x of [breakText(k, t, 1, 'X', f), breakText(k, undefined, 1, 'X', f), breakOutText(t, 'X', f)]) expect(strategyOf(x)).toEqual(['Smart Breakout']);
  });
});

describe('Wyckoff Accumulation', () => {
  // Fall, climax 80, rally 92, test 82, four swings, a dip to 78.6 and back, strength, break of the range high.
  const b = path([[0, 100], [35, 101], [50, 80], [60, 92], [70, 82], [80, 90], [90, 83], [100, 91], [110, 82.5], [120, 90.5], [130, 81], [132, 79.2], [135, 83], [150, 98]], { 49: { v: 500 } });
  const r = runWyckoff(b, WY_DEFAULTS), s = r.done[0];

  it('names the phases of a textbook range in order', () => {
    expect(r.events.map((e) => e.kind).filter((k) => k !== 'SOW')).toEqual(['SC', 'AR', 'ST', 'SPRING', 'SOS', 'E']);
    expect([s.sc.i, s.ar!.i, s.st!.i]).toEqual([50, 60, 70].map((x) => expect.closeTo(x, -0.31)));
    expect(s.lo).toBeCloseTo(79.7, 9);
    expect(s.hi).toBeCloseTo(92.3, 9);
    expect(s.spring!.p).toBeCloseTo(78.9, 9);
  });
  it('shows a swing only when it is confirmed', () => {
    for (const e of r.events) if (['SC', 'AR', 'ST'].includes(e.kind)) expect(e.i - e.at).toBe(5);
  });
  it('buys strength with the stop below the spring and the long target of the path', () => {
    const t = r.trades[0];
    expect(t.i).toBe(s.sosI);
    expect(t.stop).toBeLessThan(s.spring!.p);
    expect(t.target).toBeCloseTo(s.hi + 0.1 * (s.hi - s.lo), 9);
    expect(t.win).toBe(true);
    expect(runWyckoff(b, { ...WY_DEFAULTS, entry: 'break', target: 'height' }).trades[0].i).toBe(s.eI);
    expect(runWyckoff(b, { ...WY_DEFAULTS, entry: 'off' }).trades).toEqual([]);
  });
  it('needs a climax, drops a range that breaks down, and shows the open one', () => {
    expect(runWyckoff(b.map((x) => ({ ...x, v: 0 })), { ...WY_DEFAULTS, rngMult: 9 }).events).toEqual([]);
    const down = runWyckoff([...b.slice(0, 95), ...path([[0, 85], [10, 60]]).map((x) => ({ ...x, t: x.t + 95 * HOUR }))], WY_DEFAULTS);
    expect([down.done.length, down.failed]).toEqual([0, 1]);
    const now = runWyckoff(b.slice(0, 100), WY_DEFAULTS).now!;
    expect(now.stage).toBe(3);
    expect(wyStatus(now)[0]).toBe('B');
    expect(longTarget(now, WY_DEFAULTS)).toBeGreaterThan(now.hi);
    expect(shortTarget(now, WY_DEFAULTS)).toBeLessThan(now.lo);
  });
  it('writes texts that belong to it', () => {
    for (const x of [wyEntryText(r.trades[0], 'X', f, false), wyEventText('SPRING', 'X', '1')]) expect(strategyOf(x)).toEqual(['Wyckoff Accumulation']);
  });
});

describe('Liquidity & Zone Master', () => {
  const b = path([[0, 100], [15, 110], [30, 100], [45, 108], [60, 100]], { 45: { o: 108, h: 111, l: 107.5, c: 108 } });

  it('sweeps a level only with a close back inside', () => {
    const r = runLiquidityZones(b, LZ_DEFAULTS);
    expect(r.swept.filter((q) => q.side === 1).map((q) => [q.i, q.p, q.sweptI])).toEqual([[15, 110.3, 45]]);
    const over = b.map((x, i) => (i === 45 ? { ...x, c: 110.9 } : x)).slice(0, 46);
    expect(runLiquidityZones(over, LZ_DEFAULTS).levels.some((q) => q.p === 110.3)).toBe(true);
  });
  it('sells after the rejection, stop beyond the sweep, target at the next level or zone', () => {
    const t = runLiquidityZones(b, LZ_DEFAULTS).trades[0];
    expect([t.i, t.dir, t.how, t.entry]).toEqual([45, -1, 'rejection', 108]);
    expect(t.stop).toBeGreaterThan(111);
    expect(t.target).toBeLessThan(101);
    expect(runLiquidityZones(b, { ...LZ_DEFAULTS, target: 'rr' }).trades[0].target).toBeCloseTo(108 - 2 * (t.stop - 108), 9);
  });
  it('keeps the newest levels and zones per side, and no zone price has closed beyond', () => {
    for (const s of seeds) {
      const m = market(s), r = runLiquidityZones(m, LZ_DEFAULTS);
      for (const side of [1, -1] as const) {
        expect(r.levels.filter((q) => q.side === side).length).toBeLessThanOrEqual(5);
        const z = r.zones.filter((q) => q.side === side);
        expect(z.length).toBeLessThanOrEqual(3);
        for (const q of z) expect(m.slice(q.i + 10).some((x) => (side === 1 ? x.c > q.hi : x.c < q.lo))).toBe(false);
      }
      const up = nearest(r.levels, 1, m[m.length - 1].c);
      if (up) expect(up.p).toBeGreaterThan(m[m.length - 1].c);
    }
  });
  it('knows a rejection and an engulfing candle', () => {
    const c = (o: number, h: number, l: number, x: number): Bar => ({ t: 0, o, h, l, c: x, v: 1 });
    expect(confirmation([c(5, 6, 4, 5), c(5, 5.2, 3, 5.1)], 1, 1)).toBe('rejection');
    expect(confirmation([c(5, 5.1, 3.9, 4), c(3.9, 5.3, 3.8, 5.2)], 1, 1)).toBe('engulfing');
    expect(confirmation([c(5, 5.1, 3.9, 4), c(4.1, 5.3, 4, 4.6)], 1, 1)).toBeUndefined();
  });
  it('writes texts that belong to it', () => {
    const r = runLiquidityZones(b, LZ_DEFAULTS);
    for (const x of [lzEntryText(r.trades[0], 'X', f), ...r.events.map((e) => lzEventText(e, 'X', f))]) expect(strategyOf(x)).toEqual(['Liquidity & Zone Master']);
  });
});

describe('Order Block Retest', () => {
  // Swing high 104.3, pullback to 100, a strong break, back into the block, a green close above it, then a run.
  const b = path([[0, 100], [20, 104], [28, 100], [29, 101], [30, 105], [33, 107], [38, 101], [39, 103.5], [60, 130], [75, 110]]);
  const r = runObRetest(b, OB_DEFAULTS), t = r.trades[0], k = t.block;

  it('takes the last opposite candle where the breaking leg began', () => {
    expect([k.dir, k.orgI, k.swing.p]).toEqual([1, 27, 104.3]);
    expect(k.obI).toBeLessThanOrEqual(27);
    expect(k.hi - k.lo).toBeGreaterThanOrEqual(k.atr);
    expect(k.inval).toBeCloseTo(k.lo - 0.5 * k.atr, 9);
  });
  it('enters at the close back out, after the touch', () => {
    expect(k.touchI).toBeLessThanOrEqual(t.i);
    expect(b[t.i].c).toBeGreaterThan(k.hi);
    expect(b[t.i].c).toBeGreaterThan(b[t.i].o);
    expect([t.entry, t.stop]).toEqual([b[t.i].c, k.inval]);
  });
  it('trails the best price at 4R from the next bar on', () => {
    const risk = t.entry - t.stop;
    expect(t.how).toBe('trail');
    expect(t.path[t.path.length - 1]).toBeCloseTo(t.best.p - 4 * risk, 9);
    expect(t.r).toBeCloseTo((t.exit! - t.entry) / risk, 9);
    expect(runObRetest(b, { ...OB_DEFAULTS, exit: 'fixed' }).trades[0]).toMatchObject({ how: 'target', win: true });
    expect(runObRetest(b, { ...OB_DEFAULTS, maxHold: 10 }).trades[0]).toMatchObject({ how: 'time', exitI: t.i + 10 });
  });
  it('has one block or trade at a time and gives every block an end', () => {
    for (const s of seeds) {
      const m = runObRetest(market(s), { ...OB_DEFAULTS, disp: 0.3 });
      expect(m.trades.length).toBeGreaterThan(3);
      m.blocks.forEach((q, i) => {
        if (q === m.wait) return expect(q.out).toBeUndefined();
        expect(q.endI! - q.armI).toBeLessThanOrEqual(48);
        if (m.blocks[i + 1]) expect(m.blocks[i + 1].armI).toBeGreaterThanOrEqual(q.endI!);
      });
      m.trades.forEach((q, i) => m.trades[i + 1] && expect(m.trades[i + 1].i).toBeGreaterThan(q.exitI!));
    }
  });
  it('filters by the 4h average, and takes nothing without enough candles', () => {
    expect(runObRetest(b, { ...OB_DEFAULTS, trend: 'h4' }, []).blocks).toEqual([]);
    const h4 = (c: number) => Array.from({ length: 220 }, (_, i): Bar => ({ t: (i - 220) * 4 * HOUR, o: c, h: c, l: c, c, v: 1 }));
    expect(runObRetest(b, { ...OB_DEFAULTS, trend: 'h4' }, h4(50)).trades).toHaveLength(1);
    expect(runObRetest(b, { ...OB_DEFAULTS, trend: 'h4' }, h4(200)).trades).toHaveLength(0);
  });
  it('counts down the bars and writes texts that belong to it', () => {
    expect(barsLeft({ ...k, touchI: undefined }, k.armI + 8, OB_DEFAULTS)).toBe(40);
    expect(barsLeft({ ...k, touchI: k.armI + 5 }, k.armI + 8, OB_DEFAULTS)).toBe(9);
    expect(obEntryText(t, 'X', f, OB_DEFAULTS)).toContain('stop trails 4R');
    for (const x of [obEntryText(t, 'X', f, OB_DEFAULTS), obOutText(t, 'X', f), obBlockText(k, 'X', f, OB_DEFAULTS), obTouchText(k, 'X', f, OB_DEFAULTS)]) expect(strategyOf(x)).toEqual(['Order Block Retest']);
  });
});

describe('Smart Money Trap', () => {
  const trap = { o: 109, h: 111, l: 108.5, c: 109.5, v: 300 };
  const b = path([[0, 80], [30, 110], [60, 90], [80, 109], [110, 60]], { 80: trap, 85: { h: 111.5, l: 100, c: 105, v: 400 } });
  const r = runSmartMoneyTrap(b, TRAP_DEFAULTS), t = r.trades[0];

  it('sells the false break of a confirmed swing once', () => {
    expect(r.trades).toHaveLength(1);
    expect([t.i, t.dir, t.entry, t.level.p, t.level.from]).toEqual([80, -1, 109.5, 110.3, 54].map((x, n) => (n === 4 ? t.level.i + 25 : x)));
    expect(t.stop).toBeGreaterThan(111);
    const risk = t.stop - t.entry;
    t.targets.forEach((v, n) => expect(v).toBeCloseTo(t.entry - (n + 1) * risk, 9));
  });
  it('asks for volume and, when on, the right side of the average', () => {
    const thin = b.map((x) => ({ ...x, v: 100 }));
    expect(runSmartMoneyTrap(thin, TRAP_DEFAULTS)).toMatchObject({ trades: [], missed: [{ i: 80, dir: -1, why: 'volume' }, { why: 'volume' }] });
    expect(runSmartMoneyTrap(thin, { ...TRAP_DEFAULTS, useVol: false }).trades).toHaveLength(1);
    expect(runSmartMoneyTrap(b, { ...TRAP_DEFAULTS, useEma: true, emaLen: 20 }).missed[0]).toMatchObject({ i: 80, why: 'trend' });
  });
  it('leaves at the chosen target and counts the targets reached', () => {
    const one = runSmartMoneyTrap(b, { ...TRAP_DEFAULTS, final: 1 }).trades[0];
    expect(one.target).toBe(one.targets[0]);
    for (const s of seeds) for (const q of runSmartMoneyTrap(market(s), { ...TRAP_DEFAULTS, left: 10, right: 10 }).trades) if (q.r !== undefined) expect(q.win).toBe(q.reached === 3);
  });
  it('writes a text that belongs to it', () => expect(strategyOf(trapEntryText(t, 'X', f))).toEqual(['Smart Money Trap']));
});

describe('a trailed stop in the scanner', () => {
  const o = { lastT: 10 * HOUR, tfMs: HOUR, price: 110 }, t = { t: 0, dir: 1 as const, entry: 100, stop: 90, stopNow: 105, filled: true };
  it('is shown while the trade is open; the first stop stays the risk of a closed one', () => {
    expect(tradesScanHit([t], o).lines[0]).toContain('SL 105');
    expect(tradesScanHit([{ ...t, how: 'win', exitT: 10 * HOUR, r: 0.5 }], o).lines[0]).toContain('SL 90');
  });
});

describe('all five', () => {
  const tools: Array<[string, (b: Bar[]) => { trades: Array<{ i: number; dir: number; r?: number; entry: number; stop: number }> }, boolean]> = [
    ['Smart Breakout', (b) => runSmartBreakout(b, BREAK_DEFAULTS, b.map((x) => x.c - x.o), daily(b)), true],
    ['Wyckoff Accumulation', (b) => runWyckoff(b, WY_DEFAULTS), false],
    ['Liquidity & Zone Master', (b) => runLiquidityZones(b, LZ_DEFAULTS), true],
    ['Order Block Retest', (b) => runObRetest(b, { ...OB_DEFAULTS, trend: 'ema' }), true],
    ['Smart Money Trap', (b) => runSmartMoneyTrap(b, TRAP_DEFAULTS), true],
  ];
  it.each(tools)('%s never changes a past entry when bars are added', (_, run) => {
    for (const s of seeds) {
      const b = market(s), all = run(b).trades;
      for (const n of [401, 777, 1200]) expect(run(b.slice(0, n)).trades.map((t) => [t.i, t.dir, t.entry, t.stop])).toEqual(all.filter((t) => t.i < n).map((t) => [t.i, t.dir, t.entry, t.stop]));
    }
  });
  it.each(tools.filter((t) => t[2]))('%s treats both directions alike', (_, run) => {
    for (const s of seeds) {
      const b = market(s), a = run(b).trades, m = run(flip(b)).trades;
      expect(m.map((t) => [t.i, -t.dir])).toEqual(a.map((t) => [t.i, t.dir]));
      m.forEach((t, i) => t.r !== undefined && expect(t.r).toBeCloseTo(a[i].r!, 6));
    }
  });
  it('has a setting for every rule', () => {
    const pairs: Array<[object, object, ReadonlyArray<readonly [string, ReadonlyArray<{ k: string }>]>]> = [[BREAK_DEFAULTS, BREAK_UI, BREAK_GROUPS as never], [WY_DEFAULTS, WY_UI, WY_GROUPS as never], [LZ_DEFAULTS, LZ_UI, LZ_GROUPS as never], [OB_DEFAULTS, OB_UI, OB_GROUPS as never], [TRAP_DEFAULTS, TRAP_UI, TRAP_GROUPS as never]];
    for (const [rules, ui, groups] of pairs) {
      const keys = groups.flatMap(([, g]) => g.map((x) => x.k));
      for (const k of Object.keys(rules)) expect(keys).toContain(k);
      for (const k of keys) expect(ui).toHaveProperty(k);
      expect(new Set(keys).size).toBe(keys.length);
    }
  });
  it('trend candles of a day count only once the day is over', () => {
    const b = market(7), d = daily(b), cut = b.findIndex((x) => x.t >= 100 * DAY) + 2;
    const past = runSmartBreakout(b.slice(0, cut), BREAK_DEFAULTS, [], d), known = runSmartBreakout(b.slice(0, cut), BREAK_DEFAULTS, [], d.filter((x) => x.t + DAY <= b[cut - 1].t));
    expect(past.breakouts).toEqual(known.breakouts);
  });
});
