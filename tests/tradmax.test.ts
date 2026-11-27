import { describe, expect, it } from 'vitest';
import { runTm, simulate, tmChecklist, type TmBar, type TmPrepared } from '../src/indicators/tradmaxCore';
import { TM_STRATEGIES } from '../src/indicators/tradmaxStrategies';

/** Deterministic random walk with trending and ranging stretches and occasional shocks. */
function walk(n: number, tf: number, seed = 5): TmBar[] {
  let a = seed;
  const rnd = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out: TmBar[] = [];
  let p = 1.1;
  let drift = 0;
  let vol = 0.0008;
  for (let i = 0; i < n; i++) {
    if (i % 200 === 0) drift = (rnd() - 0.5) * 0.0006 * (rnd() < 0.5 ? 0 : 1);
    if (i % 37 === 0) vol = 0.0003 + rnd() * 0.001;
    const shock = rnd() < 0.004 ? (rnd() - 0.5) * 0.02 : 0;
    const o = p;
    const c = o + drift + (rnd() - 0.5) * vol + shock;
    out.push({
      t: Date.UTC(2026, 0, 5) + i * tf,
      o,
      h: Math.max(o, c) + rnd() * vol * 0.6,
      l: Math.min(o, c) - rnd() * vol * 0.6,
      c,
    });
    p = c;
  }
  return out;
}

describe('TradMax simulator', () => {
  const bars: TmBar[] = [
    { t: 0, o: 10, h: 10, l: 10, c: 10 },
    { t: 1, o: 10, h: 10.5, l: 9.9, c: 10.2 },
    { t: 2, o: 10.2, h: 11.2, l: 9.4, c: 10.8 }, // stop and target both inside → stop first
    { t: 3, o: 10, h: 10, l: 10, c: 10 },
  ];
  const at = (i: number, s: Partial<ReturnType<TmPrepared['evalBar']>['signal']>): TmPrepared => ({
    evalBar: (k) =>
      k === i
        ? {
            dir: 1,
            stage: 1,
            checks: [],
            signal: {
              dir: 1,
              stop: 9.5,
              target: 11,
              maxHold: 10,
              tag: 't',
              ...s,
            } as never,
          }
        : { dir: 0, stage: 0, checks: [] },
  });
  it('stop first when both are inside one candle; fills at the signal close', () => {
    const [t] = simulate(bars, at(1, {}), 0);
    expect(t.entry).toBe(10.2);
    expect(t.exitI).toBe(2);
    expect(t.how).toBe('stop');
    expect(t.r).toBeCloseTo(-1, 9);
  });
  it('a gap through the stop fills at the open', () => {
    const g: TmBar[] = [...bars.slice(0, 2), { t: 2, o: 9, h: 9.2, l: 8.8, c: 9 }];
    const [t] = simulate(g, at(1, {}), 0);
    expect(t.exit).toBe(9);
    expect(t.r).toBeCloseTo((9 - 10.2) / 0.7, 9);
  });
  it('time exit and session flat at the close', () => {
    const flat: TmBar[] = [...bars.slice(0, 2), { t: 2, o: 10.2, h: 10.3, l: 10.1, c: 10.25 }, { t: 3, o: 10.25, h: 10.3, l: 10.1, c: 10.3 }];
    expect(simulate(flat, at(1, { maxHold: 1 }), 0)[0]).toMatchObject({
      exitI: 2,
      how: 'time',
      exit: 10.25,
    });
    expect(simulate(flat, at(1, { flatI: 3 }), 0)[0]).toMatchObject({
      exitI: 3,
      how: 'session',
      exit: 10.3,
    });
  });
});

describe('TradMax strategies', () => {
  // Strategies whose tested defaults are too strict to trade on a short random walk run with looser settings here.
  const LOOSE: Record<string, object> = {
    'tm-mis': { n: 3, closePct: 0.7, quietMax: 0.8 },
    'tm-sfd': { wait: 12, fade: 0.618 },
  };
  for (const s0 of TM_STRATEGIES) {
    const s = { ...s0, defaults: { ...s0.defaults, gRisk: 0, ...(LOOSE[s0.id] ?? {}) } };
    const tf = s.defaultTf;
    const bars = walk(s.defaultTf >= 86_400_000 ? 3000 : s.defaultTf <= 15 * 60_000 ? 30_000 : 8000, tf, 7);
    const res = runTm(s, bars, s.defaults, tf);

    it(`${s.name}: trades, every trade is valid and positions never overlap`, () => {
      expect(res.trades.length).toBeGreaterThanOrEqual(3);
      for (const t of res.trades) {
        expect(t.entry).toBe(bars[t.i].c);
        expect((t.entry - t.stop) * t.dir).toBeGreaterThan(0);
        if (t.target !== undefined) expect((t.target - t.entry) * t.dir).toBeGreaterThan(0);
        if (t.exitI !== undefined) {
          expect(t.exitI).toBeGreaterThan(t.i);
          expect(Number.isFinite(t.r)).toBe(true);
          if (t.how === 'stop') expect(t.r!).toBeLessThanOrEqual(-1 + 1e-9);
        }
      }
      for (let k = 1; k < res.trades.length; k++) expect(res.trades[k].i).toBeGreaterThan(res.trades[k - 1].exitI ?? Infinity);
    });

    it(`${s.name}: the checker is the engine (the last step is ✓ exactly on a signal bar)`, () => {
      const lastStep = s.rules.length;
      let sig = 0;
      for (let i = s.warm(s.defaults); i < bars.length; i += 1) {
        const ev = res.prep.evalBar(i);
        if (ev.signal) {
          sig++;
          expect(ev.checks.every((c) => c.mark === '✓')).toBe(true);
          expect(ev.checks.length).toBe(lastStep);
        } else expect(ev.checks.length < lastStep || ev.checks[lastStep - 1].mark !== '✓' || ev.checks.slice(0, lastStep).some((c) => c.mark !== '✓')).toBe(true);
      }
      expect(sig).toBeGreaterThanOrEqual(res.trades.length);
    });

    it(`${s.name}: no look-ahead (signals are the same with the future cut off)`, () => {
      for (const t of res.trades.slice(0, 6)) {
        const cut = bars.slice(0, t.i + 1);
        const ev = s.prepare(cut, s.defaults, tf).evalBar(t.i);
        expect(ev.signal).toBeDefined();
        expect(ev.signal!.dir).toBe(t.dir);
        expect(ev.signal!.stop).toBeCloseTo(t.stop, 12);
        if (t.target !== undefined) expect(ev.signal!.target).toBeCloseTo(t.target, 12);
      }
    });

    it(`${s.name}: checker head and steps on the latest bar`, () => {
      const ck = tmChecklist(s, bars, s.defaults, res);
      expect(ck.head).toMatch(new RegExp(s.name.toUpperCase()));
      expect(ck.checks.length).toBeGreaterThan(0);
      const few = bars.slice(0, Math.min(3, s.warm(s.defaults)));
      expect(tmChecklist(s, few, s.defaults, runTm(s, few, s.defaults, tf)).head).toMatch(/needs/);
    });
  }

  it('the guard: with the trend only keeps trend-side signals; a wide minimum stop removes tight-stop trades', () => {
    const s = TM_STRATEGIES.find((x) => x.id === 'tm-erp')!;
    const bars = walk(8000, s.defaultTf, 7);
    const base = { ...s.defaults, gTrend: 'off', gRisk: 0 };
    const all = runTm(s, bars, base, s.defaultTf).trades;
    const withT = runTm(s, bars, { ...base, gTrend: 'with', gLen: 200 }, s.defaultTf);
    expect(withT.trades.length).toBeGreaterThan(0);
    expect(withT.trades.length).toBeLessThanOrEqual(all.length);
    const ema = withT.prep.plots!.find((x) => x.name.startsWith('Long trend'))!.values;
    for (const t of withT.trades) expect((bars[t.i].c - ema[t.i]) * t.dir).toBeGreaterThan(0);
    for (const t of runTm(s, bars, { ...base, gRisk: 0.3 }, s.defaultTf).trades) expect((Math.abs(t.entry - t.stop) / t.entry) * 100).toBeGreaterThanOrEqual(0.3 - 1e-9);
  });

  it('every strategy has rules, fields with defaults and a style', () => {
    const styles = new Set(TM_STRATEGIES.map((s) => s.style));
    expect(styles.size).toBe(8);
    for (const s of TM_STRATEGIES) {
      expect(s.rules.length).toBeGreaterThanOrEqual(4);
      for (const f of s.fields) expect(f.k in (s.defaults as object)).toBe(true);
      expect(s.tfs).toContain(s.defaultTf);
    }
  });
});
