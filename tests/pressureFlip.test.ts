import { describe, expect, it } from 'vitest';
import { PfBar, runPressureFlip } from '../src/indicators/pressureFlip';
import { detectorById } from '../src/setups/registry';
import { defaults } from '../src/setups/types';

const MIN = 60_000;

/** 40 quiet bars, an 8-bar sell-off, then a bullish rejection candle (long lower wick, close near the high, big volume). */
function selloffThenHammer(quiet = 40): PfBar[] {
  const bars: PfBar[] = [];
  let p = 100;
  for (let i = 0; i < quiet; i++) {
    const o = p;
    const c = p + (i % 2 ? 0.3 : -0.3);
    bars.push({ t: i * MIN, o, h: Math.max(o, c) + 0.3, l: Math.min(o, c) - 0.3, c, v: 100 });
    p = c;
  }
  for (let i = 0; i < 8; i++) {
    const o = p;
    const c = p - 1.2;
    bars.push({ t: bars.length * MIN, o, h: o + 0.1, l: c - 0.1, c, v: 120 });
    p = c;
  }
  // Hammer: opens near the prior close, spikes down, closes in the top of its range above the open.
  const o = p;
  // Range 4.1: body 1.5 (37 % ≥ 30 %), lower wick 2.5 (61 % ≥ 35 %), close at 98 % of the range.
  bars.push({ t: bars.length * MIN, o, h: o + 1.6, l: o - 2.5, c: o + 1.5, v: 400 });
  return bars;
}

const NO_FILTERS = { useRsi: false, optimizer: false, autoBest: false, tick: 0.01 };

describe('Candle Pressure Flip engine', () => {
  it('flags a bullish flip after an exhaustion sell-off with a rejection wick and a volume burst', () => {
    const bars = selloffThenHammer();
    const r = runPressureFlip(bars, NO_FILTERS);
    const t = r.trades.at(-1)!;
    expect(t).toBeDefined();
    expect(t.i).toBe(bars.length - 1);
    expect(t.dir).toBe(1);
    expect(t.entry).toBe(bars.at(-1)!.c);
    const risk = t.entry - t.sl;
    expect(risk).toBeGreaterThan(0);
    expect(t.tp).toBeCloseTo(t.entry + risk * 2, 8); // default 2R target, ATR×4 stop
    expect(t.score).toBeGreaterThanOrEqual(62);
    expect(t.result).toBe('open');
    // Without the volume burst there is no signal.
    const quiet = bars.map((b, i) => (i === bars.length - 1 ? { ...b, v: 100 } : b));
    expect(runPressureFlip(quiet, NO_FILTERS).trades.filter((x) => x.i === bars.length - 1)).toHaveLength(0);
  });

  it('resolves from the next bar on; a bar touching both stop and target is a loss by default', () => {
    const bars = selloffThenHammer();
    const t0 = runPressureFlip(bars, NO_FILTERS).trades.at(-1)!;
    const n = bars.length;
    const both: PfBar = { t: n * MIN, o: t0.entry, h: t0.tp + 1, l: t0.sl - 1, c: t0.entry, v: 100 };
    expect(runPressureFlip([...bars, both], NO_FILTERS).trades.at(-1)!.result).toBe('loss');
    expect(runPressureFlip([...bars, both], { ...NO_FILTERS, sameBar: 'tp' }).trades.at(-1)!.result).toBe('win');
    const target: PfBar = { t: n * MIN, o: t0.entry, h: t0.tp + 0.01, l: t0.entry - 0.1, c: t0.tp, v: 100 };
    const r = runPressureFlip([...bars, target], NO_FILTERS);
    expect(r.trades.at(-1)).toMatchObject({ result: 'win', exitI: n });
    expect(r.stats).toMatchObject({ trades: 1, wins: 1, losses: 0, netR: 2 });
  });

  it('no look-ahead: results on a prefix never change when more bars are added', () => {
    const bars = selloffThenHammer();
    for (let i = 0; i < 60; i++) {
      const p = bars.at(-1)!.c;
      const c = p + Math.sin(i) * 0.8;
      bars.push({ t: bars.length * MIN, o: p, h: Math.max(p, c) + 0.4, l: Math.min(p, c) - 0.4, c, v: 100 + (i % 7) * 30 });
    }
    const full = runPressureFlip(bars, { optimizer: true, autoBest: true, optMinTrades: 1, tick: 0.01 });
    for (const cut of [55, 70, 90]) {
      const part = runPressureFlip(bars.slice(0, cut), { optimizer: true, autoBest: true, optMinTrades: 1, tick: 0.01 });
      const sigsFull = full.trades.filter((t) => t.i < cut).map((t) => [t.i, t.dir, t.entry, t.sl, t.tp]);
      expect(part.trades.map((t) => [t.i, t.dir, t.entry, t.sl, t.tp])).toEqual(sigsFull);
    }
    expect(full.combos).toHaveLength(81);
    expect(runPressureFlip(bars, { grid: 'light' }).combos).toHaveLength(27);
  });

  it('runs as the "Candle Pressure Flip" strategy with entry, stop and one target', () => {
    const d = detectorById('pressure-flip')!;
    expect(d).toBeDefined();
    const bars = selloffThenHammer(70); // the strategy needs ≥ 60 bars
    const sb = bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v }));
    const sigs = d.detect({ symbol: 'TEST', venue: 'test', tfMs: MIN, bars: sb, tick: 0.01, tz: 'UTC' }, { ...defaults(d), useRsi: false });
    expect(sigs).toHaveLength(1);
    const s = sigs[0];
    expect(s).toMatchObject({ detector: 'pressure-flip', dir: 'long', state: 'triggered' });
    expect(s.entry.price).toBeCloseTo(bars.at(-1)!.c, 2);
    expect(s.stop).toBeLessThan(s.entry.price);
    expect(s.targets).toHaveLength(1);
  });
});
