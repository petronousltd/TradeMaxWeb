import { describe, expect, it } from 'vitest';
import {
  atr,
  defaultInputs,
  dmi,
  ema,
  ichimoku,
  INDICATORS,
  INDICATOR_MAP,
  Ohlcv,
  pivots,
  psar,
  rma,
  rsi,
  runIndicator,
  sma,
  stdev,
  supertrend,
  wma,
} from '../src/indicators/library';
import { compileCustom, CUSTOM_TEMPLATE, JSON_TEMPLATE, validateCustomDef } from '../src/indicators/custom';
import { IndicatorManager } from '../src/indicators/manager';

const DAY = 86_400_000;

function fromCloses(c: number[], spread = 1, t0 = 0, step = 60_000): Ohlcv {
  return {
    time: c.map((_, i) => t0 + i * step),
    open: c.map((x, i) => (i ? c[i - 1] : x)),
    high: c.map((x, i) => Math.max(x, i ? c[i - 1] : x) + spread / 2),
    low: c.map((x, i) => Math.min(x, i ? c[i - 1] : x) - spread / 2),
    close: c.slice(),
    volume: c.map((_, i) => 100 + ((i * 37) % 90)),
    delta: c.map((_, i) => ((i * 13) % 21) - 10),
  };
}

/** Deterministic pseudo-random walk (LCG) with realistic OHLC. */
function walk(n: number, seed = 7): Ohlcv {
  let s = seed;
  const rnd = () => ((s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296);
  const d: Ohlcv = { time: [], open: [], high: [], low: [], close: [], volume: [], delta: [] };
  let p = 100;
  for (let i = 0; i < n; i++) {
    const o = p;
    p = Math.max(1, p + (rnd() - 0.5) * 2);
    d.time.push(i * 3_600_000);
    d.open.push(o);
    d.close.push(p);
    d.high.push(Math.max(o, p) + rnd());
    d.low.push(Math.min(o, p) - rnd());
    d.volume.push(50 + Math.floor(rnd() * 500));
    d.delta.push(Math.round((rnd() - 0.5) * 100));
  }
  return d;
}

function slice(d: Ohlcv, n: number): Ohlcv {
  return {
    time: d.time.slice(0, n),
    open: d.open.slice(0, n),
    high: d.high.slice(0, n),
    low: d.low.slice(0, n),
    close: d.close.slice(0, n),
    volume: d.volume.slice(0, n),
    delta: d.delta.slice(0, n),
  };
}

describe('primitives', () => {
  it('SMA / WMA / EMA seed', () => {
    const x = [1, 2, 3, 4, 5, 6];
    expect(sma(x, 3).slice(2)).toEqual([2, 3, 4, 5]);
    expect(Number.isNaN(sma(x, 3)[1])).toBe(true);
    expect(wma(x, 3)[2]).toBeCloseTo((1 + 4 + 9) / 6);
    const e = ema(x, 3); // seed SMA(1,2,3)=2, α=0.5
    expect(e[2]).toBe(2);
    expect(e[3]).toBeCloseTo(3);
    expect(e[4]).toBeCloseTo(4);
    const r = rma(x, 3); // α=1/3
    expect(r[3]).toBeCloseTo(2 + (4 - 2) / 3);
  });

  it('stdev is the population standard deviation', () => {
    expect(stdev([2, 4, 4, 4, 5, 5, 7, 9], 8)[7]).toBeCloseTo(2);
  });
});

describe('RSI (Wilder) on the classic StockCharts dataset', () => {
  const closes = [
    44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.1, 45.42, 45.84, 46.08, 45.89, 46.03, 45.61, 46.28, 46.28, 46.0, 46.03, 46.41, 46.22, 45.64, 46.21, 46.25, 45.71, 46.45, 45.78, 45.35, 44.03,
    44.18, 44.22, 44.57, 43.42, 42.66, 43.13,
  ];
  const ref = [70.53, 66.32, 66.55, 69.41, 66.36, 57.97, 62.93, 63.26, 56.06, 62.38, 54.71, 50.42, 39.99, 41.46, 41.87, 45.46, 37.3, 33.08, 37.77];
  it('matches the published table', () => {
    const r = rsi(closes, 14);
    expect(Number.isNaN(r[13])).toBe(true);
    ref.forEach((v, k) => expect(Math.abs(r[14 + k] - v)).toBeLessThan(0.15));
  });
});

describe('MACD 12/26/9', () => {
  it('first values at 25 / 33 and steady state on a linear ramp', () => {
    const x = Array.from({ length: 400 }, (_, i) => 100 + i);
    const o = runIndicator(INDICATOR_MAP.get('macd')!, fromCloses(x));
    expect(Number.isNaN(o.macd[24])).toBe(true);
    expect(o.macd[25]).not.toBeNaN();
    expect(Number.isNaN(o.signal[32])).toBe(true);
    expect(o.signal[33]).not.toBeNaN();
    // EMA of a unit ramp lags by (len−1)/2 → MACD → 12.5 − 5.5 = 7, histogram → 0.
    expect(o.macd[399]).toBeCloseTo(7, 6);
    expect(o.signal[399]).toBeCloseTo(7, 6);
    expect(o.hist[399]).toBeCloseTo(0, 6);
  });
  it('equals EMA12 − EMA26 and its 9-EMA', () => {
    const d = walk(200);
    const o = runIndicator(INDICATOR_MAP.get('macd')!, d);
    const m = ema(d.close, 12).map((x, i) => x - ema(d.close, 26)[i]);
    expect(o.macd[150]).toBeCloseTo(m[150], 10);
    expect(o.signal[150]).toBeCloseTo(ema(m, 9)[150], 10);
  });
});

describe('Bollinger Bands 20/2', () => {
  it('closes 1..20 → basis 10.5, ±2·√(399/12)', () => {
    const x = Array.from({ length: 20 }, (_, i) => i + 1);
    const o = runIndicator(INDICATOR_MAP.get('bb')!, fromCloses(x));
    const sd = Math.sqrt(399 / 12);
    expect(o.basis[19]).toBeCloseTo(10.5);
    expect(o.upper[19]).toBeCloseTo(10.5 + 2 * sd);
    expect(o.lower[19]).toBeCloseTo(10.5 - 2 * sd);
  });
});

describe('ATR (Wilder)', () => {
  it('hand-computed, length 3', () => {
    const d: Ohlcv = {
      time: [0, 1, 2, 3, 4],
      open: [10, 10, 11, 12, 11],
      high: [11, 12, 13, 13, 12],
      low: [9, 10, 11, 10, 10],
      close: [10, 11, 12, 11, 11],
      volume: [1, 1, 1, 1, 1],
      delta: [0, 0, 0, 0, 0],
    };
    // TR: 2 (h−l), max(2,|12−10|,|10−10|)=2, max(2,|13−11|,0)=2, max(3,|13−12|,|10−12|)=3, max(2,1,1)=2
    const a = atr(d, 3);
    expect(a[2]).toBeCloseTo(2);
    expect(a[3]).toBeCloseTo((2 * 2 + 3) / 3);
    expect(a[4]).toBeCloseTo(((7 / 3) * 2 + 2) / 3);
  });
});

describe('ADX / DMI', () => {
  it('steady uptrend → +DI 100, −DI 0, ADX 100', () => {
    const n = 80;
    const d: Ohlcv = {
      time: Array.from({ length: n }, (_, i) => i),
      open: Array.from({ length: n }, (_, i) => i),
      high: Array.from({ length: n }, (_, i) => i + 1),
      low: Array.from({ length: n }, (_, i) => i),
      close: Array.from({ length: n }, (_, i) => i + 1),
      volume: Array(n).fill(1),
      delta: Array(n).fill(0),
    };
    const r = dmi(d, 14, 14);
    expect(Number.isNaN(r.plus[13])).toBe(true);
    expect(r.plus[14]).toBeCloseTo(100);
    expect(r.minus[14]).toBeCloseTo(0);
    expect(Number.isNaN(r.adx[26])).toBe(true);
    expect(r.adx[27]).toBeCloseTo(100);
  });
  it('hand-computed, length 2', () => {
    const d: Ohlcv = {
      time: [0, 1, 2, 3],
      open: [0, 0, 0, 0],
      high: [10, 12, 11, 14],
      low: [8, 9, 7, 10],
      close: [9, 11, 8, 13],
      volume: [1, 1, 1, 1],
      delta: [0, 0, 0, 0],
    };
    // bar1: up=2, down=-1 → +DM 2, −DM 0; TR=max(3,3,0)=3
    // bar2: up=-1, down=2 → +DM 0, −DM 2; TR=max(4,0,4)=4
    // bar3: up=3, down=-3 → +DM 3, −DM 0; TR=max(4,6,2)=6
    const r = dmi(d, 2, 2);
    // seed (bars 1,2): +DM 1, −DM 1, TR 3.5 → +DI = −DI = 28.571
    expect(r.plus[2]).toBeCloseTo((100 * 1) / 3.5);
    expect(r.minus[2]).toBeCloseTo((100 * 1) / 3.5);
    // bar3: +DM = 0.5·1+0.5·3 = 2, −DM = 0.5, TR = 4.75
    expect(r.plus[3]).toBeCloseTo((100 * 2) / 4.75);
    expect(r.minus[3]).toBeCloseTo((100 * 0.5) / 4.75);
    // ADX seed = mean(DX2, DX3) = (0 + 1.5/2.5)/2 = 0.3 → 30
    expect(r.adx[3]).toBeCloseTo(30);
  });
});

describe('SuperTrend', () => {
  it('flips down after a sharp drop and back up after a rally', () => {
    const c = [...Array.from({ length: 30 }, (_, i) => 100 + i), ...Array.from({ length: 15 }, (_, i) => 125 - i * 4), ...Array.from({ length: 20 }, (_, i) => 70 + i * 5)];
    const d = fromCloses(c);
    const s = supertrend(d, 3, 10);
    expect(s.dir[29]).toBe(1);
    const flipDown = s.dir.findIndex((x, i) => i > 29 && x === -1);
    expect(flipDown).toBeGreaterThan(29);
    expect(flipDown).toBeLessThan(40);
    // On the flip bar close is below the previous up-band.
    expect(d.close[flipDown]).toBeLessThan(s.up[flipDown - 1]);
    expect(Number.isNaN(s.up[flipDown])).toBe(true);
    const flipUp = s.dir.findIndex((x, i) => i > flipDown && x === 1);
    expect(flipUp).toBeGreaterThan(44);
    expect(d.close[flipUp]).toBeGreaterThan(s.dn[flipUp - 1]);
  });
});

describe('Parabolic SAR', () => {
  it('starts below price in an uptrend and accelerates', () => {
    const c = Array.from({ length: 20 }, (_, i) => 100 + i * 2);
    const d = fromCloses(c);
    d.low[0] = 95; // bar 0 must sit below bar 1 or Pine's SAR flips immediately
    const s = psar(d, 0.02, 0.02, 0.2);
    expect(Number.isNaN(s[0])).toBe(true);
    for (let i = 1; i < 20; i++) expect(s[i]).toBeLessThan(d.low[i]);
    // SAR rises bar after bar.
    for (let i = 3; i < 20; i++) expect(s[i]).toBeGreaterThan(s[i - 1]);
  });
});

describe('Ichimoku', () => {
  it('lines, spans and displacement offsets', () => {
    const d = walk(120);
    const r = ichimoku(d, 9, 26, 52);
    const mid = (len: number, i: number) => (Math.max(...d.high.slice(i - len + 1, i + 1)) + Math.min(...d.low.slice(i - len + 1, i + 1))) / 2;
    expect(r.conv[60]).toBeCloseTo(mid(9, 60));
    expect(r.base[60]).toBeCloseTo(mid(26, 60));
    expect(r.spanA[60]).toBeCloseTo((mid(9, 60) + mid(26, 60)) / 2);
    expect(r.spanB[60]).toBeCloseTo(mid(52, 60));
    expect(Number.isNaN(r.spanB[50])).toBe(true);
    const def = INDICATOR_MAP.get('ichimoku')!;
    const p = defaultInputs(def);
    expect(def.outputs.find((o) => o.id === 'spanA')!.offset!(p)).toBe(25);
    expect(def.outputs.find((o) => o.id === 'spanB')!.offset!(p)).toBe(25);
    expect(def.outputs.find((o) => o.id === 'lagging')!.offset!(p)).toBe(-25);
  });
});

describe('Pivot points (daily)', () => {
  const d: Ohlcv = {
    time: [0, DAY / 2, DAY, DAY + 3600_000],
    open: [100, 105, 108, 109],
    high: [110, 112, 111, 115],
    low: [95, 100, 104, 106],
    close: [105, 108, 109, 112],
    volume: [1, 1, 1, 1],
    delta: [0, 0, 0, 0],
  };
  // Day 1: H 112, L 95, C 108 → P = 105
  it('Traditional', () => {
    const r = pivots(d, 'Traditional');
    expect(Number.isNaN(r.P[1])).toBe(true);
    expect(r.P[2]).toBeCloseTo(105);
    expect(r.R1[2]).toBeCloseTo(115);
    expect(r.S1[2]).toBeCloseTo(98);
    expect(r.R2[2]).toBeCloseTo(122);
    expect(r.S2[2]).toBeCloseTo(88);
    expect(r.R3[2]).toBeCloseTo(132);
    expect(r.S3[2]).toBeCloseTo(81);
    expect(r.P[3]).toBeCloseTo(105);
  });
  it('Fibonacci and Camarilla', () => {
    const f = pivots(d, 'Fibonacci');
    expect(f.R1[2]).toBeCloseTo(105 + 0.382 * 17);
    expect(f.S2[2]).toBeCloseTo(105 - 0.618 * 17);
    const c = pivots(d, 'Camarilla');
    expect(c.R1[2]).toBeCloseTo(108 + (1.1 * 17) / 12);
    expect(c.S4[2]).toBeCloseTo(108 - (1.1 * 17) / 2);
  });
});

describe('Other reference values', () => {
  const d = walk(300);
  const run = (id: string, p?: Record<string, number | string | boolean>) => runIndicator(INDICATOR_MAP.get(id)!, d, p);
  it('Williams %R and Stochastic bounds', () => {
    const w = run('willr').r.filter((x) => !Number.isNaN(x));
    expect(Math.min(...w)).toBeGreaterThanOrEqual(-100);
    expect(Math.max(...w)).toBeLessThanOrEqual(0);
    const k = run('stoch').k.filter((x) => !Number.isNaN(x));
    expect(Math.min(...k)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...k)).toBeLessThanOrEqual(100);
  });
  it('OBV, ROC, Momentum, Volume', () => {
    const c = [10, 11, 10, 10, 12];
    const x = fromCloses(c);
    x.volume = [5, 6, 7, 8, 9];
    const o = runIndicator(INDICATOR_MAP.get('obv')!, x).obv;
    expect(o).toEqual([0, 6, -1, -1, 8]);
    expect(runIndicator(INDICATOR_MAP.get('roc')!, x, { length: 2 }).roc[4]).toBeCloseTo(20);
    expect(runIndicator(INDICATOR_MAP.get('mom')!, x, { length: 1 }).mom[4]).toBe(2);
  });
  it('CCI on a known series', () => {
    const x = fromCloses([1, 2, 3, 4, 5]);
    x.high = [1, 2, 3, 4, 5];
    x.low = [1, 2, 3, 4, 5];
    // tp = close; SMA(5)=3; mean dev = (2+1+0+1+2)/5 = 1.2 → CCI = (5−3)/(0.015·1.2)
    expect(runIndicator(INDICATOR_MAP.get('cci')!, x, { length: 5 }).cci[4]).toBeCloseTo(2 / 0.018);
  });
  it('cumulative delta and delta histogram', () => {
    const x = fromCloses([1, 2, 3]);
    x.delta = [5, -2, 4];
    expect(runIndicator(INDICATOR_MAP.get('cumdelta')!, x).cd).toEqual([5, 3, 7]);
    expect(runIndicator(INDICATOR_MAP.get('deltahist')!, x).delta).toEqual([5, -2, 4]);
  });
  it('Balance of power and Chaikin Money Flow', () => {
    const x: Ohlcv = { time: [0], open: [10], high: [12], low: [8], close: [11], volume: [100], delta: [0] };
    expect(runIndicator(INDICATOR_MAP.get('bop')!, x).bop[0]).toBeCloseTo(0.25);
    expect(runIndicator(INDICATOR_MAP.get('cmf')!, x, { length: 1 }).cmf[0]).toBeCloseTo(0.5);
  });
  it('Aroon: new high on the last bar → 100', () => {
    const x = fromCloses(Array.from({ length: 30 }, (_, i) => i));
    expect(runIndicator(INDICATOR_MAP.get('aroon')!, x).up[29]).toBe(100);
    expect(runIndicator(INDICATOR_MAP.get('aroon')!, x).down[29]).toBe(0);
  });
});

describe('library integrity', () => {
  it('has ≥ 40 indicators with unique ids, docs and complete outputs', () => {
    expect(INDICATORS.length).toBeGreaterThanOrEqual(40);
    expect(new Set(INDICATORS.map((d) => d.id)).size).toBe(INDICATORS.length);
    const d = walk(400);
    for (const def of INDICATORS) {
      expect(def.doc.length).toBeGreaterThan(10);
      const out = runIndicator(def, d);
      for (const o of def.outputs) {
        expect(out[o.id], `${def.id}.${o.id}`).toBeDefined();
        expect(out[o.id].length, `${def.id}.${o.id}`).toBe(400);
        // Every indicator must produce some values on 400 bars.
      }
      const anyValue = def.outputs.some((o) => out[o.id].some((x) => Number.isFinite(x)));
      expect(anyValue, def.id).toBe(true);
    }
  });

  it('no look-ahead: value at i equals the value computed on bars[0..i]', () => {
    const d = walk(260, 11);
    const checkpoints = [60, 120, 180, 259];
    for (const def of INDICATORS) {
      if (def.repaints) continue;
      const full = runIndicator(def, d);
      for (const i of checkpoints) {
        const part = runIndicator(def, slice(d, i + 1));
        for (const o of def.outputs) {
          const a = full[o.id][i];
          const b = part[o.id][i];
          if (Number.isNaN(a)) expect(Number.isNaN(b), `${def.id}.${o.id}@${i}`).toBe(true);
          else expect(b, `${def.id}.${o.id}@${i}`).toBeCloseTo(a, 8);
        }
      }
    }
  });
});

// ── Custom indicators ──────────────────────────────────────────────────────
function memStorage(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
    key: () => null,
    get length() {
      return m.size;
    },
  };
}

describe('custom indicators', () => {
  it('validation reports clear errors', async () => {
    expect(validateCustomDef(null).errors[0]).toMatch(/definition object/);
    const r = validateCustomDef({ id: '1bad', name: '', placement: 'side', outputs: [], compute: 3 });
    const all = r.errors.join('\n');
    expect(all).toMatch(/id:/);
    expect(all).toMatch(/name:/);
    expect(all).toMatch(/placement:/);
    expect(all).toMatch(/outputs:/);
    expect(all).toMatch(/compute:/);
    expect((await compileCustom('return {', 'js')).errors[0]).toMatch(/Script error/);
    expect((await compileCustom('{bad json', 'json')).errors[0]).toMatch(/JSON parse error/);
  });

  it('template compiles; uploaded indicator computes correctly through the manager', async () => {
    const m = new IndicatorManager(memStorage(), () => 0);
    let redraws = 0;
    m.onRedraw(() => redraws++);
    const res = await m.custom.save(CUSTOM_TEMPLATE, 'js');
    expect(res.errors).toEqual([]);
    const id = res.def!.id;
    expect(id).toBe('custom:ema_cross');
    const inst = m.add(id, { fast: 3, slow: 5 })!;
    expect(inst.paneId).toBe(inst.id);
    const bars = Array.from({ length: 50 }, (_, i) => ({ start: i * 60_000, open: 100 + i, high: 101 + i, low: 99 + i, close: 100 + i + Math.sin(i), volume: 10, delta: 1 }));
    m.setBars(bars);
    // Results are computed in the sandbox worker: NaN until the first one arrives, then a redraw request.
    expect(m.result(inst.id)!.diff.every((x) => Number.isNaN(x))).toBe(true);
    await m.idle();
    expect(redraws).toBeGreaterThan(0);
    const out = m.result(inst.id)!;
    const close = bars.map((b) => b.close);
    const diff = ema(close, 3).map((x, i) => x - ema(close, 5)[i]);
    expect(out.diff[40]).toBeCloseTo(diff[40], 10);
    expect(out.signal[40]).toBeCloseTo(ema(diff, 5)[40], 10);
    // Persisted source survives a reload.
    const st = memStorage();
    const m1 = new IndicatorManager(st);
    await m1.custom.save(CUSTOM_TEMPLATE, 'js');
    m1.add('custom:ema_cross');
    const m2 = new IndicatorManager(st);
    expect(m2.instances.length).toBe(1);
    expect(m2.defOf('custom:ema_cross')?.name).toBe('EMA Cross Histogram');
  });

  it('JSON formula definitions work', async () => {
    const m = new IndicatorManager(memStorage());
    const r = await m.custom.save(JSON_TEMPLATE, 'json');
    expect(r.errors).toEqual([]);
    const inst = m.add('custom:hl_range', { len: 2 })!;
    m.setBars([0, 1, 2].map((i) => ({ start: i, open: 1, high: 2 + i, low: 1, close: 1 })));
    expect(m.result(inst.id)!.range[2]).toBeCloseTo((2 + 3) / 2);
  });

  it('errors are isolated and the instance is disabled after repeated failures', async () => {
    const m = new IndicatorManager(memStorage(), () => 0);
    m.liveThrottleMs = 0;
    const src = `return { id: 'boom', name: 'Boom', placement: 'pane', outputs: [{ key: 'x', type: 'line' }],
      compute(bars) { if (bars.length > 300) throw new Error('kaput'); return { x: bars.close.slice(0, bars.length) }; } };`;
    expect((await m.custom.save(src, 'js')).errors).toEqual([]);
    const bad = m.add('custom:boom')!;
    const good = m.add('rsi')!;
    const bars = Array.from({ length: 301 }, (_, i) => ({ start: i, open: 1, high: 2, low: 0.5, close: 1 + (i % 5), volume: 1 }));
    for (let k = 0; k < 3; k++) {
      bars[300] = { ...bars[300], close: 2 + k };
      m.setBars(bars.slice());
      m.result(bad.id); // posts the bars to the sandbox
      await m.idle();
      expect(m.result(bad.id)).toBeUndefined();
      expect(m.result(good.id)!.rsi.length).toBe(301);
    }
    expect(m.get(bad.id)!.visible).toBe(false);
    expect(m.get(bad.id)!.error).toMatch(/Disabled after 3 errors: kaput/);
    // Wrong output length is rejected by the wrapper.
    const short = `return { id: 'short', name: 'S', outputs: [{ key: 'x' }], compute(b) { return { x: [1, 2] }; } };`;
    expect((await m.custom.save(short, 'js')).errors[0]).toMatch(/length 2; it must equal/);
  });
});
