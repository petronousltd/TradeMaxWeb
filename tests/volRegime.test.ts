import { describe, expect, it } from 'vitest';
import type { Bar } from '../src/indicators/barTools';
import { VR_DEFAULTS, type VixBar, type VolRegimeParams, bucketOf, realizedVolPct, runVolRegime, vixAligned } from '../src/indicators/volRegime';
import { STRATEGIES } from '../src/notify/rules';
import { VR_GROUPS, VR_UI, vrEntryText } from '../src/ui/volRegimeMount';

const f = (v: number) => v.toFixed(2);
const strategyOf = (text: string) => STRATEGIES.filter((s) => s.match.test(text)).map((s) => s.name);
const DAY = 86_400_000;

/** Small windows so short constructed series warm up quickly. */
const P: VolRegimeParams = {
  ...VR_DEFAULTS,
  rvLen: 5,
  smaTrend: 5,
  smaSupport: 10,
  breakoutLen: 10,
  volLen: 5,
  atrLen: 5,
  rsiLen: 5,
  mrSwingLook: 5,
  mrTimeStop: 8,
};

/** A seeded daily walk with trends and quiet stretches, with volume. */
function walk(seed: number, n = 900): Bar[] {
  let s = seed, p = 1000, drift = 0, size = 1;
  const rnd = () => ((s = (s * 16807) % 2147483647) - 1) / 2147483646;
  return Array.from({ length: n }, (_, i) => {
    if (i % 40 === 0) [drift, size] = [(rnd() - 0.5) * 1.6, 0.4 + rnd() * 3];
    const o = p, c = o + drift + (rnd() - 0.5) * size * 2, h = Math.max(o, c) + rnd() * size, l = Math.min(o, c) - rnd() * size;
    p = Math.max(1, c);
    return { t: i * DAY, o, h, l, c: p, v: 100 + rnd() * 100 };
  });
}

describe('Volatility Regime engine', () => {
  it('has a setting for every rule, and a UI value for every setting', () => {
    const keys = VR_GROUPS.flatMap(([, g]) => g.map((x) => x.k));
    for (const k of Object.keys(VR_DEFAULTS)) expect(keys, k).toContain(k);
    for (const k of keys) expect(VR_UI).toHaveProperty(k);
  });

  it('every trade is a real long with a stop below the entry and a resolved result', () => {
    for (const seed of [7, 42, 2026]) {
      const r = runVolRegime(walk(seed), P, DAY);
      for (const t of r.trades) {
        expect(t.dir).toBe(1);
        expect(t.entry - t.stop, 'risk').toBeGreaterThan(0);
        if (t.exitI !== undefined) {
          expect(t.exitI).toBeGreaterThanOrEqual(t.i);
          expect(Number.isFinite(t.r!)).toBe(true);
          expect(['target', 'stop', 'win', 'loss', 'time']).toContain(t.how);
        }
      }
      expect(r.wins + r.losses).toBe(r.trades.filter((t) => t.exitI !== undefined).length);
    }
  });

  it('never changes a trade that closed before new candles arrive (no repaint)', () => {
    for (const seed of [7, 42, 2026]) {
      const b = walk(seed), full = runVolRegime(b, P, DAY).trades;
      for (const cut of [400, 600, 800]) {
        const bound = cut - 2;
        const sub = runVolRegime(b.slice(0, cut), P, DAY).trades.filter((t) => t.exitI !== undefined && t.exitI < bound);
        const want = full.filter((t) => t.exitI !== undefined && t.exitI < bound);
        const key = (t: (typeof full)[number]) => [t.sigI, t.i, t.kind, t.entry, t.stop, t.exitI, t.r];
        expect(sub.map(key)).toEqual(want.map(key));
      }
    }
  });

  it('a constructed momentum case: low volatility, rising SMA, RSI > 50, breakout → a momentum long with the right stop', () => {
    // A quiet, steadily rising series: low realised vol → momentum regime; close at the high → a breakout.
    const bars: Bar[] = [];
    for (let i = 0; i < 30; i++) {
      const o = 100 + i * 0.3, c = o + 0.25; // small up candles (low vol)
      bars.push({ t: i * DAY, o, h: c, l: o - 0.05, c, v: i === 24 ? 400 : 100 }); // a volume spike on bar 24
    }
    const r = runVolRegime(bars, P, DAY);
    const mom = r.trades.find((t) => t.kind === 'momentum');
    expect(mom, 'a momentum long was taken').toBeTruthy();
    expect(mom!.dir).toBe(1);
    expect(mom!.bucket === 'low' || mom!.bucket === 'normal').toBe(true);
    // Stop = the nearer (higher) of the trend SMA at the signal and −stopPct % from the entry.
    const want = Math.max(r.smaTrend[mom!.sigI], mom!.entry * (1 - P.stopPct / 100));
    expect(mom!.stop).toBeCloseTo(want < mom!.entry ? want : mom!.entry * (1 - P.stopPct / 100), 6);
    expect(mom!.i).toBe(mom!.sigI + 1); // filled at the next bar's open
    expect(mom!.entry).toBeCloseTo(bars[mom!.sigI + 1].o, 9);
  });

  it('a constructed mean-reversion case: an elevated regime from a supplied VIX series + an RSI cross + volume → a mean-reversion long', () => {
    // A long uptrend (the trend SMA rising, price above the slower support SMA), a 4-bar pullback that drives RSI below
    // 40 and price below the trend SMA but above support, then a slow green recovery with a volume spike on the bar
    // where RSI crosses back above 40. The trend SMA(20) stays rising through the shallow-vs-trend dip.
    const bars: Bar[] = [];
    let price = 100;
    for (let i = 0; i < 45; i++) { price += 0.7; bars.push({ t: i * DAY, o: price - 0.6, h: price + 0.1, l: price - 0.7, c: price, v: 100 }); }
    for (let i = 45; i < 49; i++) { price -= 1.6; bars.push({ t: i * DAY, o: price + 1.6, h: price + 1.7, l: price - 0.15, c: price, v: 110 }); }
    // Slow green recovery; a volume spike on bar 52, where RSI(5) crosses back above 40.
    for (let i = 49; i < 66; i++) { price += 0.3; bars.push({ t: i * DAY, o: price - 0.3, h: price + 0.1, l: price - 0.35, c: price, v: i === 52 ? 400 : 100 }); }
    const vix: VixBar[] = bars.map((b) => ({ t: b.t, o: 25, h: 25, l: 25, c: 25 })); // elevated (20–30) everywhere
    const r = runVolRegime(bars, { ...P, smaTrend: 20, smaSupport: 40, regimeSource: 'vix' }, DAY, vix);
    expect(r.source).toBe('vix');
    expect(r.bucketNow).toBe('elevated');
    const mr = r.trades.find((t) => t.kind === 'meanRev');
    expect(mr, 'a mean-reversion long was taken').toBeTruthy();
    expect(mr!.dir).toBe(1);
    expect(mr!.bucket).toBe('elevated');
    expect(Number.isFinite(mr!.target)).toBe(true);
    expect(mr!.target).toBeCloseTo(mr!.entry * (1 + P.mrTargetPct / 100), 6);
    expect(mr!.entry - mr!.stop).toBeGreaterThan(0);
  });

  it('both regime sources work: the proxy reads this symbol, a supplied VIX overrides it', () => {
    const b = walk(99);
    const proxy = runVolRegime(b, { ...P, regimeSource: 'proxy' }, DAY);
    expect(proxy.source).toBe('proxy');
    expect(proxy.vixSupplied).toBe(false);
    // The same bars, but the regime is read from the supplied VIX: a calm VIX vs a crisis VIX give different buckets.
    const calm: VixBar[] = b.map((x) => ({ t: x.t, o: 12, h: 12, l: 12, c: 12 }));
    const crisis: VixBar[] = b.map((x) => ({ t: x.t, o: 40, h: 40, l: 40, c: 40 }));
    const rCalm = runVolRegime(b, { ...P, regimeSource: 'vix' }, DAY, calm);
    const rCrisis = runVolRegime(b, { ...P, regimeSource: 'vix' }, DAY, crisis);
    expect(rCalm.source).toBe('vix');
    expect(rCalm.bucketNow).toBe('low');
    expect(rCrisis.bucketNow).toBe('crisis');
    // Crisis regime never opens a new long.
    expect(rCrisis.trades.length).toBe(0);
    // 'vix' with no series supplied falls back to the proxy and says so.
    const fallback = runVolRegime(b, { ...P, regimeSource: 'vix' }, DAY, []);
    expect(fallback.source).toBe('proxy');
    expect(fallback.vixSupplied).toBe(false);
  });

  it('the realised-volatility proxy is annualised and the VIX alignment is causal', () => {
    const close = Array.from({ length: 300 }, (_, i) => 100 * Math.exp(0.01 * Math.sin(i / 5)));
    const rv = realizedVolPct(close, 20, 252);
    expect(rv.slice(25).every((x) => Number.isFinite(x) && x > 0)).toBe(true);
    // The VIX in force at a bar is the last daily candle fully closed by the bar's close, never a later one.
    const bars: Bar[] = Array.from({ length: 5 }, (_, i) => ({ t: i * DAY, o: 1, h: 1, l: 1, c: 1, v: 0 }));
    const vix: VixBar[] = [{ t: 0, o: 0, h: 0, l: 0, c: 10 }, { t: 2 * DAY, o: 0, h: 0, l: 0, c: 20 }, { t: 4 * DAY, o: 0, h: 0, l: 0, c: 30 }];
    const a = vixAligned(bars, vix, DAY);
    expect(a[0]).toBe(10); // day 0 closes at day 1: VIX day 0 is in
    expect(a[1]).toBe(10); // day 1 closes at day 2: VIX day 2 not yet closed
    expect(a[2]).toBe(20);
    expect(a[3]).toBe(20);
    expect(a[4]).toBe(30);
    expect(bucketOf(10, P)).toBe('low');
    expect(bucketOf(25, P)).toBe('elevated');
    expect(bucketOf(40, P)).toBe('crisis');
  });

  it('writes an entry text that belongs only to it', () => {
    const t = { dir: 1 as const, kind: 'momentum' as const, entry: 100, stop: 98, target: NaN, bucket: 'low' as const } as Parameters<typeof vrEntryText>[0];
    expect(strategyOf(vrEntryText(t, 'SPX', f))).toEqual(['Volatility Regime']);
  });
});
