import { describe, expect, it } from 'vitest';
import type { Bar } from '../src/indicators/barTools';
import type { CrtBar } from '../src/indicators/crt';
import { CRTG_DEFAULTS, type CrtGoldParams, runCrtGold } from '../src/indicators/crtGold';
import { STRATEGIES } from '../src/notify/rules';
import { CRTG_GROUPS, CRTG_UI, crtgEntryText } from '../src/ui/crtGoldMount';

const f = (v: number) => v.toFixed(2);
const strategyOf = (text: string) => STRATEGIES.filter((s) => s.match.test(text)).map((s) => s.name);
const TF = 900_000; // 15m chart
const DAYMS = 86_400_000;

/** A seeded 15-minute walk with trends and quiet stretches. */
function walk(seed: number, n = 3000): Bar[] {
  let s = seed, p = 1000, drift = 0, size = 1;
  const rnd = () => ((s = (s * 16807) % 2147483647) - 1) / 2147483646;
  return Array.from({ length: n }, (_, i) => {
    if (i % 32 === 0) [drift, size] = [(rnd() - 0.5) * 0.8, 0.4 + rnd() * 2];
    const o = p, c = o + drift + (rnd() - 0.5) * size * 2, h = Math.max(o, c) + rnd() * size, l = Math.min(o, c) - rnd() * size;
    p = c;
    return { t: i * TF, o, h, l, c, v: 100 + rnd() * 100 };
  });
}
/** Resample bars into candles of `tf` (floor-aligned). */
function resample(b: readonly Bar[], tf: number): CrtBar[] {
  const out: CrtBar[] = [];
  for (const x of b) {
    const t = Math.floor(x.t / tf) * tf, last = out[out.length - 1];
    if (last?.t === t) { last.h = Math.max(last.h, x.h); last.l = Math.min(last.l, x.l); last.c = x.c; }
    else out.push({ t, o: x.o, h: x.h, l: x.l, c: x.c });
  }
  return out;
}
/** Only fully-closed daily candles (their window ends within the data). */
const dailyOf = (b: readonly Bar[]) => resample(b, DAYMS).filter((r) => r.t + DAYMS <= b[b.length - 1].t + TF);

/**
 * One bullish previous-candle CRT at a known bar, with controllable confirmation volume and time, plus daily candles.
 * Warm-up bars are identical (no sweep); C1 is the range, C2 sweeps the low and closes back inside.
 */
function scenario(confTime: number, confVol: number, dailyClose: number): { bars: Bar[]; daily: CrtBar[] } {
  const W = 30, base = confTime - (W + 1) * TF;
  const bars: Bar[] = [];
  for (let i = 0; i < W; i++) bars.push({ t: base + i * TF, o: 100, h: 100.05, l: 99.95, c: 100, v: 100 });
  bars.push({ t: base + W * TF, o: 100, h: 101, l: 99, c: 100.5, v: 100 }); // C1 range
  bars.push({ t: confTime, o: 99, h: 100, l: 98.5, c: 99.5, v: confVol }); // C2 sweeps 99, closes 99.5
  for (let j = 1; j <= 12; j++) bars.push({ t: confTime + j * TF, o: 99.6, h: 101.6, l: 99.55, c: 101.2, v: 100 }); // rise through TP3
  // Daily candles for ~30 days before the confirmation, constant close.
  const day0 = Math.floor(confTime / DAYMS) * DAYMS;
  const daily: CrtBar[] = [];
  for (let d = 30; d >= 1; d--) daily.push({ t: day0 - d * DAYMS, o: dailyClose, h: dailyClose + 1, l: dailyClose - 1, c: dailyClose });
  return { bars, daily };
}
const LONDON = 18_800 * DAYMS + 9 * 3_600_000; // 09:00 UTC → 10:00 CET (London window)
const QUIET = 18_800 * DAYMS + 2 * 3_600_000; // 02:00 UTC → 03:00 CET (quiet hours)
/** Base params with every filter off, so one CRT is taken: used to switch a single filter on. */
const BARE: CrtGoldParams = { ...CRTG_DEFAULTS, refTf: 0, slBufAtr: 0, useQuality: false, useBias: false, useNews: false, useKill: false, minRr: 0, side: 'both' };

describe('CRT Gold engine', () => {
  const seeds = [7, 42, 2026];

  it('has a setting for every rule, and a UI value for every setting', () => {
    const keys = CRTG_GROUPS.flatMap(([, g]) => g.map((x) => x.k));
    for (const k of Object.keys(CRTG_DEFAULTS)) expect(keys, k).toContain(k);
    for (const k of keys) expect(CRTG_UI).toHaveProperty(k);
  });

  it('every trade has a real stop on the right side, ordered targets and a resolved result', () => {
    for (const s of seeds) {
      const b = walk(s), daily = dailyOf(b);
      const r = runCrtGold(b, CRTG_DEFAULTS, TF, b, daily);
      for (const t of r.setups) {
        expect((t.entry - t.stop) * t.dir, 'risk').toBeGreaterThan(0);
        expect((t.tp3 - t.entry) * t.dir, 'reward').toBeGreaterThan(0);
        for (const a of [t.tp1, t.tp2, t.tp3]) expect((a - t.entry) * t.dir).toBeGreaterThan(0);
        expect((t.tp2 - t.tp1) * t.dir).toBeGreaterThanOrEqual(0);
        expect((t.tp3 - t.tp2) * t.dir).toBeGreaterThanOrEqual(0);
        expect(t.rr).toBeGreaterThanOrEqual(CRTG_DEFAULTS.minRr);
        if (t.exitI !== undefined) {
          expect(t.exitI).toBeGreaterThan(t.i);
          expect(Number.isFinite(t.r!)).toBe(true);
          expect(t.reached).toBeGreaterThanOrEqual(0);
          expect(t.reached).toBeLessThanOrEqual(3);
        }
      }
      expect(r.wins + r.losses).toBe(r.setups.filter((t) => t.exitI !== undefined).length);
    }
  });

  it('never changes a past entry when later candles arrive', () => {
    for (const s of seeds) {
      const b = walk(s), all = runCrtGold(b, CRTG_DEFAULTS, TF, b, dailyOf(b)).setups;
      for (const cut of [1200, 2000, 2600]) {
        const sub = b.slice(0, cut), bound = sub[sub.length - 1].t - DAYMS; // only setups confirmed well before the cut
        const past = runCrtGold(sub, CRTG_DEFAULTS, TF, sub, dailyOf(sub)).setups.filter((t) => t.tConf <= bound);
        const want = all.filter((t) => t.tConf <= bound);
        expect(past.map((t) => [t.i, t.dir, t.entry, t.stop, t.tConf, t.biasOk])).toEqual(want.map((t) => [t.i, t.dir, t.entry, t.stop, t.tConf, t.biasOk]));
      }
    }
  });

  it('reads a textbook CRT on the previous candle: low sweep, close back inside → the levels', () => {
    const { bars } = scenario(LONDON, 100, 95);
    const r = runCrtGold(bars, BARE, TF, bars, []);
    expect(r.setups).toHaveLength(1);
    const t = r.setups[0];
    expect(t.dir).toBe(1);
    expect(t.crh).toBeCloseTo(101, 9);
    expect(t.crl).toBeCloseTo(99, 9);
    expect(t.sweep).toBeCloseTo(98.5, 9);
    expect(t.entry).toBeCloseTo(99.5, 9);
    expect(t.stop).toBeCloseTo(98.5, 9); // slBufAtr 0
    expect(t.tp1).toBeCloseTo(100, 9); // CRL + 0.5 × 2
    expect(t.tp2).toBeCloseTo(100.8, 9); // CRL + 0.9 × 2
    expect(t.tp3).toBeCloseTo(101, 9); // CRH
    expect(t.win).toBe(true);
  });

  it('a bearish CRT: high sweep, close back inside → a short to CRL', () => {
    const W = 5, base = 0;
    const bars: Bar[] = [];
    for (let i = 0; i < W; i++) bars.push({ t: base + i * TF, o: 100, h: 100.05, l: 99.95, c: 100, v: 100 });
    bars.push({ t: base + W * TF, o: 100, h: 110, l: 90, c: 95, v: 100 }); // C1
    bars.push({ t: base + (W + 1) * TF, o: 105, h: 115, l: 98, c: 106, v: 100 }); // C2 sweeps high, closes inside
    bars.push({ t: base + (W + 2) * TF, o: 100, h: 101, l: 89, c: 90, v: 100 }); // drives to CRL
    const t = runCrtGold(bars, BARE, TF, bars, []).setups[0];
    expect(t.dir).toBe(-1);
    expect(t.sweep).toBeCloseTo(115, 9);
    expect(t.entry).toBeCloseTo(106, 9);
    expect(t.stop).toBeCloseTo(115, 9);
    expect(t.tp3).toBeCloseTo(90, 9);
  });

  it('the daily-EMA bias gate takes longs only above the daily EMA', () => {
    const bull = scenario(LONDON, 100, 95); // daily EMA 95, close 99.5 → bullish
    const bear = scenario(LONDON, 100, 105); // daily EMA 105, close 99.5 → bearish
    expect(runCrtGold(bull.bars, { ...BARE, useBias: true }, TF, bull.bars, bull.daily).setups).toHaveLength(1);
    expect(runCrtGold(bear.bars, { ...BARE, useBias: true }, TF, bear.bars, bear.daily).setups).toHaveLength(0);
    // Still taken when the gate is off.
    expect(runCrtGold(bear.bars, BARE, TF, bear.bars, bear.daily).setups).toHaveLength(1);
  });

  it('the news filter needs a volume (or volatility) spike', () => {
    const hi = scenario(LONDON, 400, 95); // confirmation volume 400 ≫ 20-SMA ≈ 100 → spike
    const lo = scenario(LONDON, 100, 95); // flat volume → no spike
    const p = { ...BARE, useNews: true, atrMult: 50 }; // atr spike disabled, so volume alone decides
    expect(runCrtGold(hi.bars, p, TF, hi.bars, hi.daily).setups).toHaveLength(1);
    expect(runCrtGold(lo.bars, p, TF, lo.bars, lo.daily).setups).toHaveLength(0);
  });

  it('the killzone filter rejects the quiet hours', () => {
    const inKz = scenario(LONDON, 100, 95);
    const quiet = scenario(QUIET, 100, 95);
    expect(runCrtGold(inKz.bars, { ...BARE, useKill: true }, TF, inKz.bars, inKz.daily).setups).toHaveLength(1);
    expect(runCrtGold(quiet.bars, { ...BARE, useKill: true }, TF, quiet.bars, quiet.daily).setups).toHaveLength(0);
    // Off → taken at any hour.
    expect(runCrtGold(quiet.bars, BARE, TF, quiet.bars, quiet.daily).setups).toHaveLength(1);
  });

  it('respects the allowed direction', () => {
    for (const s of seeds) {
      const b = walk(s), daily = dailyOf(b);
      const longs = runCrtGold(b, { ...CRTG_DEFAULTS, side: 'long' }, TF, b, daily).setups;
      expect(longs.every((t) => t.dir === 1)).toBe(true);
      const shorts = runCrtGold(b, { ...CRTG_DEFAULTS, side: 'short' }, TF, b, daily).setups;
      expect(shorts.every((t) => t.dir === -1)).toBe(true);
    }
  });

  it('writes an entry text that belongs only to it', () => {
    const t = { dir: 1 as const, entry: 100, stop: 95, tp1: 102, tp2: 108, tp3: 110, biasOk: true, newsOk: true, volSpike: true, inKill: true } as Parameters<typeof crtgEntryText>[0];
    expect(strategyOf(crtgEntryText(t, 'XAUUSD', f))).toEqual(['CRT Gold']);
  });
});
