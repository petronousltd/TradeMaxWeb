import { describe, expect, it } from 'vitest';
import type { LevelVolume } from '../src/core/types';
import { aggressionAtEnd, barDelta, classifyCondition, OF_DEFAULTS, psychLevels, psychStepFor, runOfModels, type OfBar, type OfParams } from '../src/indicators/orderflowModels';
import { runVwapProfile, vpSessionSpec, VWAP_PROFILE_DEFAULTS, type VpLevels } from '../src/indicators/vwapProfile';
import { loadOfModelsUi, OF_CLAIMS } from '../src/ui/ofModelsMount';

const T0 = Date.UTC(2026, 10, 2);
const M = 60_000;
const P = (o: Partial<OfParams>): OfParams => ({ ...OF_DEFAULTS, m1: false, m2: false, m3: false, gate: false, tolRows: 0, ...o });
const bar = (k: number, open: number, high: number, low: number, close: number, delta: number): OfBar => ({ start: T0 + k * M, open, high, low, close, volume: 10, delta });
const va = (val: number, poc: number, vah: number): VpLevels => ({ val, poc, vah, total: 1, enclosed: 0.7 });

describe('helpers', () => {
  it('psychological step and levels', () => {
    expect(psychStepFor(4100)).toBe(50);
    expect(psychStepFor(20000)).toBe(250);
    expect(psychStepFor(90000)).toBe(1000);
    expect(psychLevels(4080, 4210, 50)).toEqual([4100, 4150, 4200]);
  });

  it('delta: footprint, exact, else estimated from the bar (flagged)', () => {
    const levels = new Map<number, LevelVolume>([
      [100, { bid: 5, ask: 2 }],
      [101, { bid: 1, ask: 6 }],
    ]);
    expect(barDelta({ start: 0, open: 100, high: 101, low: 100, close: 101, volume: 14, levels })).toEqual({ d: 2, approx: false });
    expect(barDelta({ start: 0, open: 100, high: 101, low: 100, close: 101, volume: 14, delta: -3 })).toEqual({ d: -3, approx: false });
    // No order flow: 10 × (101 − 100) / (102 − 100) = 5.
    expect(barDelta({ start: 0, open: 100, high: 102, low: 100, close: 101, volume: 10 })).toEqual({ d: 5, approx: true });
  });

  it('aggression at the far end: footprint rows in the outer third, else the close in the outer 40 %', () => {
    const levels = new Map<number, LevelVolume>([
      [100, { bid: 9, ask: 1 }], // bottom third: sellers
      [103, { bid: 1, ask: 9 }],
    ]);
    expect(aggressionAtEnd({ start: 0, open: 102, high: 103, low: 100, close: 101, volume: 20, levels }, -1, 1)).toBe(true);
    expect(aggressionAtEnd({ start: 0, open: 102, high: 103, low: 100, close: 101, volume: 20 }, -1, 1)).toBe(true); // 101 ≤ 100 + 1.2
    expect(aggressionAtEnd({ start: 0, open: 102, high: 103, low: 100, close: 102, volume: 20 }, -1, 1)).toBe(false);
  });

  it('market condition: overlapping value = balance, value moving = trend, else mixed', () => {
    expect(classifyCondition([va(100, 105, 110), va(101, 104, 109), va(99, 105, 111)]).kind).toBe('balance');
    expect(classifyCondition([va(100, 105, 110), va(108, 112, 116), va(115, 120, 125)]).kind).toBe('trendUp');
    expect(classifyCondition([va(115, 120, 125), va(108, 112, 116), va(100, 105, 110)]).kind).toBe('trendDown');
    expect(classifyCondition([va(100, 105, 110), va(120, 125, 130), va(99, 104, 109)]).kind).toBe('mixed');
    expect(classifyCondition([va(100, 105, 110)]).kind).toBe('unknown');
    expect(classifyCondition([va(100, 105, 110), va(101, 104, 109), va(99, 105, 111)]).text).toBe('Balance (3 sessions)');
  });
});

describe('Model 1: failed auction at the previous value area', () => {
  // Previous session: one footprint bar → VAL 99, POC 100, VAH 103 (70 %).
  const prevLevels = new Map<number, LevelVolume>(
    (
      [
        [98, 4],
        [99, 8],
        [100, 20],
        [101, 8],
        [102, 6],
        [103, 5],
        [104, 5],
        [105, 4],
        [106, 3],
      ] as Array<[number, number]>
    ).map(([r, v]) => [r, { bid: v / 2, ask: v / 2 }]),
  );
  const prev: OfBar = { start: T0, open: 100, high: 106, low: 98, close: 100, volume: 63, levels: prevLevels };
  const build = (b2Delta = -15, b4Delta = -8) => [
    prev,
    bar(1, 101, 102, 100.5, 102, 10),
    bar(2, 102, 103.6, 101.8, 103.4, 20), // pokes above pVAH 103 (CVD 30)
    bar(3, 103.4, 104, 103, 103.5, b2Delta), // higher high 104 with CVD lower (15 < 30): divergence
    bar(4, 103.5, 103.7, 102.4, 102.6, -10), // closes back inside the value area
    bar(5, 102.6, 102.7, 101.9, 102.2, b4Delta), // 2nd candle: negative delta, close at the bottom → short 102.2
    bar(6, 102.2, 102.3, 99.9, 100.1, -5), // reaches the POC 100
  ];
  const run = (bars: OfBar[], o: Partial<OfParams> = {}) =>
    runOfModels(bars, { ids: bars.map((_, k) => (k === 0 ? 'A' : 'B')), vwap: bars.map(() => 100), sd: bars.map(() => 1) }, 1, VWAP_PROFILE_DEFAULTS, P({ m1: true, ...o }));

  it('short at the close of the confirmation candle, stop beyond the poke, T1 = POC, T2 = VAL', () => {
    const r = run(build());
    expect(r.setups).toHaveLength(1);
    const s = r.setups[0];
    expect(s.model).toBe('m1');
    expect(s.dir).toBe(-1);
    expect(s.i).toBe(5);
    expect(s.entry).toBe(102.2);
    expect(s.stop).toBe(104); // the poke high (conservative, tolerance 0)
    expect(s.target).toBe(100);
    expect(s.target2).toBe(99);
    expect(s.rWin).toBeCloseTo(2.2 / 1.8, 10);
    expect(s.outcome).toBe('win');
    expect(r.cvd.slice(1, 4)).toEqual([10, 30, 15]);
  });

  it('aggressive stop = the close-back candle’s high', () => {
    expect(run(build(), { m1Stop: 'aggressive' }).setups[0].stop).toBe(103.7);
  });

  it('needs the CVD divergence, a negative-delta confirmation and R:R ≥ the minimum', () => {
    expect(run(build(25)).setups).toHaveLength(0); // CVD made a higher high too: no divergence
    expect(run(build(25), { m1Divergence: false }).setups).toHaveLength(1);
    expect(run(build(-15, 4)).setups).toHaveLength(0); // confirmation candle with positive delta
    expect(run(build(), { m1MinRR: 1.3 }).setups).toHaveLength(0); // 1.22 < 1.3
  });

  it('gated: only in a balance market (one completed session is not enough to call it)', () => {
    const r = run(build(), { gate: true });
    expect(r.setups).toHaveLength(0);
    expect(r.status.find((s) => s.model === 'm1')?.text).toMatch(/^off — Condition: needs 2\+ completed sessions/);
  });
});

describe('Model 2: liquidity sweep at a business zone', () => {
  const build = (d6 = -6, d7 = -7) => [
    bar(0, 102, 103, 101, 102.5, 1),
    bar(1, 102.5, 103, 100.2, 101, -1), // swing low 100.2 (pivot 1)
    bar(2, 101, 104, 100.5, 103.5, 3),
    bar(3, 103.5, 106, 103, 105.5, 5),
    bar(4, 105.5, 108.5, 105, 108, 5),
    bar(5, 108, 110.4, 107.8, 109.6, 4), // the run reaches psych 110 (CVD 17)
    bar(6, 109.6, 110.2, 109, 109.2, d6), // counter candle 1
    bar(7, 109.2, 109.4, 108.2, 108.4, d7), // counter candle 2, CVD below where it was before the touch → short
    bar(8, 108.4, 108.6, 100, 100.5, -9), // reaches the swing low
  ];
  const run = (bars: OfBar[], o: Partial<OfParams> = {}) =>
    runOfModels(bars, { ids: bars.map(() => 'A'), vwap: bars.map(() => 100), sd: bars.map(() => 1) }, 1, VWAP_PROFILE_DEFAULTS, P({ m2: true, psychStep: 10, pivot: 1, ...o }));

  it('short at the second counter candle, stop beyond the zone + ATR share, target the nearest swing low', () => {
    const r = run(build());
    expect(r.setups).toHaveLength(1);
    const s = r.setups[0];
    expect(s.model).toBe('m2');
    expect(s.dir).toBe(-1);
    expect(s.i).toBe(7);
    expect(s.entry).toBe(108.4);
    expect(s.target).toBe(100.2);
    expect(s.stop).toBeGreaterThan(110.4);
    expect(s.stop).toBeLessThan(111.5);
    expect(s.rWin).toBeGreaterThanOrEqual(3);
    expect(s.outcome).toBe('win');
    expect(s.note).toMatch(/psych 110 swept/);
  });

  it('needs CVD to turn against the run, and the minimum R:R', () => {
    expect(run(build(6, 7)).setups).toHaveLength(0); // red candles but CVD still rising
    expect(run(build(), { m2MinRR: 10 }).setups).toHaveLength(0);
  });

  it('gated: only on a directional day (no previous session here → no day bias)', () => {
    expect(run(build(), { gate: true }).setups).toHaveLength(0);
  });
});

describe('Model 3: VWAP 2σ fade', () => {
  // VWAP 100, σ 1 → +2σ 102, +1σ 101.
  const build = (d2 = -6) => [bar(0, 100, 100.5, 99.5, 100, 0), bar(1, 100.5, 102.8, 100.4, 102.5, 5), bar(2, 102.5, 102.6, 101.6, 101.8, d2), bar(3, 101.8, 101.9, 100.9, 101, -3)];
  const run = (bars: OfBar[], o: Partial<OfParams> = {}) =>
    runOfModels(bars, { ids: bars.map(() => 'A'), vwap: bars.map(() => 100), sd: bars.map(() => 1) }, 1, VWAP_PROFILE_DEFAULTS, P({ m3: true, ...o }));

  it('short after a close above +2σ and a bearish candle with negative delta; target +1σ; stop wick + 25 % of the candle', () => {
    const r = run(build());
    expect(r.setups).toHaveLength(1);
    const s = r.setups[0];
    expect(s.model).toBe('m3');
    expect(s.dir).toBe(-1);
    expect(s.entry).toBe(101.8);
    expect(s.target).toBe(101);
    expect(s.stop).toBeCloseTo(102.8 + 0.25 * 1.0, 10);
    expect(s.outcome).toBe('win');
    expect(r.up2[1]).toBe(102);
  });

  it('needs the delta to confirm the reversal', () => {
    expect(run(build(2)).setups).toHaveLength(0);
  });

  it('status says when the next candle can confirm', () => {
    const st = run(build().slice(0, 2)).status.find((x) => x.model === 'm3')!;
    expect(st.ready).toBe(true);
    expect(st.text).toMatch(/closed above \+2σ/);
  });
});

describe('no look-ahead / no repaint', () => {
  it('every setup found on a cut history is the same on the full history', () => {
    let x = 11;
    const rnd = () => (x = (x * 48271) % 2147483647) / 2147483647;
    let px = 4100;
    const bars: OfBar[] = [];
    for (let i = 0; i < 3000; i++) {
      const o = px;
      let h = o;
      let l = o;
      for (let k = 0; k < 6; k++) {
        px += (rnd() - 0.5) * 3;
        h = Math.max(h, px);
        l = Math.min(l, px);
      }
      bars.push({ start: T0 + i * 5 * M, open: o, high: h, low: l, close: px, volume: 1 + rnd() * 50, delta: (rnd() - 0.5) * 40 });
    }
    const spec = vpSessionSpec('utc', { tz: 'UTC', sessionStart: '00:00' }, { tz: 'UTC', start: '00:00', hours: 24 });
    const key = (s: { model: string; i: number; dir: number; entry: number; stop: number; target: number }) => `${s.model}|${s.i}|${s.dir}|${s.entry}|${s.stop}|${s.target}`;
    for (const gate of [false, true]) {
      const p = { ...OF_DEFAULTS, gate };
      const full = runOfModels(bars, runVwapProfile(bars, spec, 0.1), 0.1, VWAP_PROFILE_DEFAULTS, p);
      expect(full.setups.length).toBeGreaterThan(gate ? 0 : 5);
      for (const cut of [800, 1500, 2300]) {
        const part = bars.slice(0, cut);
        const pr = runOfModels(part, runVwapProfile(part, spec, 0.1), 0.1, VWAP_PROFILE_DEFAULTS, p);
        const A = full.setups.filter((s) => s.i < cut).map(key);
        const B = pr.setups.map(key);
        expect(B).toEqual(A);
      }
    }
  });
});

describe('OF Models indicator settings', () => {
  const withStorage = (raw: string | null, fn: () => void) => {
    const g = globalThis as unknown as { localStorage?: unknown };
    const prev = g.localStorage;
    g.localStorage = { getItem: () => raw, setItem: () => {} };
    try {
      fn();
    } finally {
      g.localStorage = prev;
    }
  };

  it('starts off with every model on, the gate on and the video’s defaults', () => {
    withStorage(null, () => {
      const s = loadOfModelsUi();
      expect(s.on).toBe(false);
      expect([s.of.m1, s.of.m2, s.of.m3, s.of.gate]).toEqual([true, true, true, true]);
      expect([s.of.m1MinRR, s.of.m3Sd, s.of.m3TargetSd]).toEqual([1.2, 2, 1]);
    });
  });

  it('keeps saved values, fills new ones and repairs a bad stop mode', () => {
    withStorage(JSON.stringify({ on: true, of: { m2: false, m1Stop: 'nonsense' }, session: 'nope' }), () => {
      const s = loadOfModelsUi();
      expect(s.on).toBe(true);
      expect(s.of.m2).toBe(false);
      expect(s.of.m1).toBe(true);
      expect(s.of.m1Stop).toBe('conservative');
      expect(s.session).toBe('feed');
    });
  });

  it('shows the claims next to the measured results', () => {
    expect(OF_CLAIMS).toEqual({ m1: '60–65 % to POC', m2: '35–40 % at 1:4+', m3: '~70 % to 1σ' });
  });
});
