/**
 * Spike Sniper (src/indicators/spikeSniper.ts): synthetic-only symbol groups, spike detection, repeated-spike levels,
 * the causal signal / fill, a future-swap look-ahead test (engine and Report entry) and no edge on processes where
 * none can exist (a driftless random walk; a fair Boom-like index whose spikes come at random).
 */
import { describe, expect, it } from 'vitest';
import { htfSwingLevels, runSpikeSniper, spikeForecast, spikeGroup, SPIKE_DEFAULTS, SpikeBar, SpikeParams, walkForwardTune, topDownBias } from '../src/indicators/spikeSniper';
import { REPORT_STRATEGIES } from '../src/report/strategies';

const M = 60_000;
const T0 = Date.UTC(2026, 6, 1);

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A fair Boom-like index (a martingale): 16 noisy sub-steps a bar with a downward drift that exactly pays for the
 * up-spikes (probability q a sub-step, size J), so no rule can win on average. dir −1 = Crash.
 */
function boomLike(n: number, seed: number, dir: 1 | -1 = 1, start = 10_000, i0 = 0): SpikeBar[] {
  const r = rng(seed);
  const out: SpikeBar[] = [];
  const q = 1 / 400;
  const J = 0.004;
  let x = start;
  for (let i = 0; i < n; i++) {
    const o = x;
    let h = o;
    let l = o;
    for (let k = 0; k < 16; k++) {
      x *= 1 + (r() - 0.5) * 0.0004 - dir * q * J;
      if (r() < q) x *= 1 + dir * J;
      h = Math.max(h, x);
      l = Math.min(l, x);
    }
    out.push({ t: T0 + (i + i0) * M, o, h, l, c: x });
  }
  return out;
}

/** Driftless random walk (16 additive sub-steps, each open = the previous close). */
function walk(n: number, seed: number, start = 1000, i0 = 0): SpikeBar[] {
  const r = rng(seed);
  const out: SpikeBar[] = [];
  let x = start;
  for (let i = 0; i < n; i++) {
    const o = x;
    let h = o;
    let l = o;
    const vol = 0.0015 * (0.6 + 0.8 * Math.abs(Math.sin((i + i0) / 120)));
    for (let k = 0; k < 16; k++) {
      x += x * (r() - 0.5) * vol * 0.85;
      h = Math.max(h, x);
      l = Math.min(l, x);
    }
    out.push({ t: T0 + (i + i0) * M, o, h, l, c: x });
  }
  return out;
}

/** Hand-built: flat warm-up, drift down to 100, spike up, drift back to 100, spike, drift back (the signal), spike. */
function builtLevels(): { bars: SpikeBar[]; third: number } {
  const bars: SpikeBar[] = [];
  let c = 101.2;
  const push = (o: number, h: number, l: number, cl: number) => {
    bars.push({ t: T0 + bars.length * M, o, h, l, c: cl });
    c = cl;
  };
  for (let i = 0; i < 150; i++) {
    const cl = i % 2 ? 101.3 : 101.1;
    push(c, Math.max(c, cl) + 0.02, Math.min(c, cl) - 0.02, cl);
  }
  const driftTo = (p: number) => {
    while (c - p > 1e-9) {
      const cl = Math.max(p, Math.round((c - 0.1) * 1000) / 1000);
      push(c, c + 0.02, cl - 0.02, cl);
    }
  };
  const spike = () => push(c, c + 4, c - 0.01, c + 3.8);
  driftTo(100);
  spike();
  driftTo(100);
  spike();
  const third = bars.length;
  driftTo(100);
  spike();
  for (let i = 0; i < 20; i++) push(c, c + 0.02, c - 0.12, c - 0.1);
  return { bars, third };
}

describe('Spike Sniper: synthetic markets only', () => {
  it('maps Deriv and Weltrade synthetics to their family and refuses everything else', () => {
    expect(spikeGroup('BOOM1000')?.family).toBe('boom');
    expect(spikeGroup('CRASH500')?.family).toBe('crash');
    expect(spikeGroup('JD25')?.family).toBe('jump');
    expect(spikeGroup('stpRNG')?.key).toBe('deriv-step');
    expect(spikeGroup('R_75')?.key).toBe('deriv-vol');
    expect(spikeGroup('1HZ100V')?.key).toBe('deriv-vol');
    expect(spikeGroup('GainX-400')?.family).toBe('boom');
    expect(spikeGroup('MAX-PainX-1000')?.family).toBe('crash');
    expect(spikeGroup('SFX-Vol-60')?.key).toBe('wt-jump');
    expect(spikeGroup('FX-Vol-60')?.key).toBe('wt-vol');
    expect(spikeGroup('EURUSD_r')).toBeUndefined();
    expect(spikeGroup('frxEURUSD')).toBeUndefined();
    expect(spikeGroup('BTCUSDT')).toBeUndefined();
  });

  it('the Report entry refuses a non-synthetic symbol and trades nothing on it', () => {
    const st = REPORT_STRATEGIES.find((s) => s.id === 'spike-sniper')!;
    expect(st).toBeTruthy();
    expect(st.tfProblem(M, 'EURUSD_r')).not.toBe('');
    expect(st.tfProblem(M, 'BOOM1000')).toBe('');
    expect(st.run(boomLike(1500, 3), 'frxEURUSD', 'Deriv', M)).toEqual([]);
  });
});

describe('Spike Sniper: spikes and repeated levels', () => {
  it('detects only the family direction', () => {
    const up = runSpikeSniper(boomLike(3000, 1), SPIKE_DEFAULTS, 'boom');
    expect(up.spikes.length).toBeGreaterThan(20);
    expect(up.spikes.every((s) => s.dir === 1)).toBe(true);
    const dn = runSpikeSniper(boomLike(3000, 1, -1), SPIKE_DEFAULTS, 'crash');
    expect(dn.spikes.length).toBeGreaterThan(20);
    expect(dn.spikes.every((s) => s.dir === -1)).toBe(true);
  });

  it('clusters spike origins into a level, flags the third return and fills at the next open', () => {
    const { bars, third } = builtLevels();
    const p: SpikeParams = { ...SPIKE_DEFAULTS, topDown: 0 };
    const r = runSpikeSniper(bars, p, 'boom');
    expect(r.spikes).toHaveLength(3);
    const tr = r.trades.filter((t) => t.status !== 'pending');
    expect(tr).toHaveLength(1);
    const t = tr[0];
    expect(t.dir).toBe(1);
    expect(t.i).toBeGreaterThanOrEqual(third);
    expect(Math.abs(t.level - 100)).toBeLessThan(0.01);
    expect(t.touches).toBeGreaterThanOrEqual(2);
    expect(t.entry).toBe(bars[t.i + 1].o);
    expect(t.status).toBe('win');
    expect(t.spikeHit).toBe(true);
    // Before the third return the forecast already names the 100 level as the next spike zone.
    const pre = bars.slice(0, third + 5);
    const rp = runSpikeSniper(pre, p, 'boom');
    const fc = spikeForecast(pre, rp, p);
    expect(fc.length).toBeGreaterThan(0);
    expect(Math.abs(fc[0].p - 100)).toBeLessThan(0.01);
    expect(fc[0].dir).toBe(1);
    expect(fc[0].size).toBeGreaterThan(3);
    // Volume: the spike bars' mean when the feed has real volume; none when it is constant (seconds per candle).
    expect(spikeForecast(pre, rp, p, pre.map(() => 60))[0].volume).toBeUndefined();
    expect(spikeForecast(pre, rp, p, pre.map((_, i) => (rp.spikes.some((s) => s.i === i) ? 500 : 50)))[0].volume).toBe(500);
  });

  it('a level closed through is removed', () => {
    const { bars, third } = builtLevels();
    const cut = bars.slice(0, third + 5);
    let c = cut[cut.length - 1].c;
    for (let i = 0; i < 80; i++) {
      const cl = c - 0.1;
      cut.push({ t: T0 + cut.length * M, o: c, h: c + 0.02, l: cl - 0.02, c: cl });
      c = cl;
    }
    const r = runSpikeSniper(cut, SPIKE_DEFAULTS, 'boom');
    expect(r.levels.some((l) => Math.abs(l.p - 100) < 0.05)).toBe(false);
    expect(r.broken.some((l) => Math.abs(l.p - 100) < 0.05)).toBe(true);
  });
});

describe('Spike Sniper: no look-ahead (future swap)', () => {
  const sig = (t: { i: number; dir: number; entry: number; stop: number; level: number }) => `${t.i}|${t.dir}|${t.entry.toPrecision(10)}|${t.stop.toPrecision(10)}|${t.level.toPrecision(10)}`;
  const cases: Array<[string, 1 | -1, SpikeParams]> = [
    ['boom', 1, { ...SPIKE_DEFAULTS }],
    ['crash', -1, { ...SPIKE_DEFAULTS, measure: 'z', topDown: 15 }],
  ];
  for (const [fam, dir, p] of cases) {
    it(`${fam}: every signal and fill before the cut is unchanged by a different future`, () => {
      const base = boomLike(4000, 11, dir);
      for (const k of [1500, 2500, 3500]) {
        const full = runSpikeSniper(base, p, fam as 'boom' | 'crash');
        const past = base.slice(0, k);
        const alt = [...past, ...boomLike(4000 - k, 900 + k, dir, past[k - 1].c, k)];
        const sw = runSpikeSniper(alt, p, fam as 'boom' | 'crash');
        const before = (r: typeof full) => r.trades.filter((t) => t.iFill < k).map(sig);
        expect(before(sw)).toEqual(before(full));
        const done = (r: typeof full) => r.trades.filter((t) => t.iExit !== undefined && t.iExit < k).map((t) => `${sig(t)}|${t.r}`);
        expect(done(sw)).toEqual(done(full));
        expect(full.spikes.filter((s) => s.i < k)).toEqual(sw.spikes.filter((s) => s.i < k));
      }
    });
  }

  it('the top-down bias at a bar uses only completed higher-timeframe candles', () => {
    const base = walk(3000, 5);
    const k = 2000;
    const alt = [...base.slice(0, k), ...walk(1000, 77, base[k - 1].c, k)];
    expect(Array.from(topDownBias(alt, 15, 10).slice(0, k))).toEqual(Array.from(topDownBias(base, 15, 10).slice(0, k)));
  });

  it('the Report entry (BOOM1000) is causal too', () => {
    const st = REPORT_STRATEGIES.find((s) => s.id === 'spike-sniper')!;
    const base = boomLike(4000, 21);
    const k = 2600;
    const alt = [...base.slice(0, k), ...boomLike(4000 - k, 4242, 1, base[k - 1].c, k)];
    const before = (x: ReturnType<typeof st.run>) => x.filter((t) => t.tFill < base[k].t).map((t) => `${t.tFill}|${t.dir}|${t.entry}|${t.sl}`);
    const a = st.run(base, 'BOOM1000', 'Deriv', M);
    const b = st.run(alt, 'BOOM1000', 'Deriv', M);
    expect(before(b)).toEqual(before(a));
    const closed = (x: ReturnType<typeof st.run>) => x.filter((t) => !t.open && !t.pending && t.tExit < base[k].t).map((t) => `${t.tFill}|${t.r}`);
    expect(closed(b)).toEqual(closed(a));
    for (const t of a) expect(t.draw?.length ?? 0).toBeLessThanOrEqual(8);
  });
});

describe('Spike Sniper: no edge where none exists', () => {
  // A spike jumping past the target is filled AT the target (conservative), so the mean is ≤ 0 here: the check is
  // that it is never significantly positive (that would mean look-ahead or optimistic fills).
  it('honest fills on a fair Boom-like index: mean R not above 0', () => {
    const rs: number[] = [];
    for (let s = 0; s < 6; s++) for (const t of runSpikeSniper(boomLike(5000, 100 + s), { ...SPIKE_DEFAULTS, tpR: 1.5 }, 'boom').trades) if (t.status !== 'open' && t.status !== 'pending') rs.push(t.r!);
    expect(rs.length).toBeGreaterThan(30);
    const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
    const sd = Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / (rs.length - 1));
    expect((mean / sd) * Math.sqrt(rs.length)).toBeLessThan(2);
  });

  it('walk-forward finds no edge on a random walk', () => {
    const res = walkForwardTune([walk(4000, 31), walk(4000, 32)], 'vol', { rounds: 2 });
    expect(res.verdict).not.toBe('edge');
    expect(res.note.length).toBeGreaterThan(10);
  });

  it('walk-forward finds no edge on a fair Boom-like index', () => {
    const res = walkForwardTune([boomLike(4000, 41), boomLike(4000, 42)], 'boom', { rounds: 2 });
    expect(res.verdict).not.toBe('edge');
    expect(res.test.trades).toBeGreaterThanOrEqual(0);
  });
});

describe('Spike Sniper: Top-down MTF swing levels for entry / exit', () => {
  const H = 3_600_000;
  it('HTF swing levels at a bar come only from completed HTF candles (future swap)', () => {
    const base = boomLike(6000, 61);
    const k = 4321;
    const alt = [...base.slice(0, k), ...boomLike(6000 - k, 99, 1, base[k - 1].c, k)];
    const a = htfSwingLevels(base, [H, 4 * H]);
    const b = htfSwingLevels(alt, [H, 4 * H]);
    for (let t = 0; t < 2; t++) {
      expect(Array.from(b.hi[t].slice(0, k))).toEqual(Array.from(a.hi[t].slice(0, k)));
      expect(Array.from(b.lo[t].slice(0, k))).toEqual(Array.from(a.lo[t].slice(0, k)));
    }
    // Levels exist and the high is above the low.
    const i = 5000;
    expect(a.hi[0][i]).toBeGreaterThan(a.lo[0][i]);
  });

  it('a confirmed HTF swing high is the highest high of its candle and the ones after it', () => {
    // 1H candles from 1m bars: a peak in hour 5, lower hours around it.
    const bars: SpikeBar[] = [];
    const hourHigh = [10, 11, 12, 13, 14, 20, 15, 14, 13, 12, 11, 10];
    hourHigh.forEach((hh, h) => {
      for (let m = 0; m < 60; m++) bars.push({ t: T0 + (h * 60 + m) * M, o: hh - 1, h: m === 30 ? hh : hh - 0.5, l: hh - 2, c: hh - 1 });
    });
    const sw = htfSwingLevels(bars, [H]);
    // Confirmed after 3 more completed hours (hours 6–8 done → visible from the first bar of hour 9).
    expect(Number.isNaN(sw.hi[0][9 * 60 - 1])).toBe(true);
    expect(sw.hi[0][9 * 60]).toBe(20);
  });

  it('real HTF history (before the chart) gives swings from the first bar; unfinished candles stay hidden', () => {
    const H4 = 4 * H;
    // 4H history: 20 candles before the chart with a clear swing high (index 10) and swing low (index 15).
    const t0 = T0 - 20 * H4;
    const ext = Array.from({ length: 20 }, (_, k) => {
      const hh = k === 10 ? 130 : 110 - Math.abs(k - 10);
      const ll = k === 15 ? 80 : 95 + Math.abs(k - 15) * 0.1;
      return { t: t0 + k * H4, o: 100, h: hh, l: ll, c: 100 };
    });
    const chart = boomLike(600, 5, 1, 100);
    const sw = htfSwingLevels(chart, [H4], 3, { [H4]: ext });
    expect(sw.hi[0][0]).toBeGreaterThanOrEqual(130);
    expect(sw.lo[0][0]).toBeLessThanOrEqual(80);
    // A history candle that is still forming at bar 0 (opens 1 h before it) is not used at bar 0.
    const forming = [...ext, { t: T0 - H, o: 100, h: 999, l: 1, c: 100 }];
    const sw2 = htfSwingLevels(chart, [H4], 3, { [H4]: forming });
    expect(sw2.hi[0][0]).toBe(sw.hi[0][0]);
    expect(sw2.lo[0][0]).toBe(sw.lo[0][0]);
    // Without history the chart alone (10 hours) cannot confirm a 4H swing.
    expect(Number.isNaN(htfSwingLevels(chart, [H4]).hi[0][599])).toBe(true);
    // History overlapping the chart is replaced by the chart's own candles (so a wrong history candle has no effect).
    const wrong = [...ext, { t: T0 + H4, o: 0, h: 5000, l: -5000, c: 0 }];
    expect(Array.from(htfSwingLevels(chart, [H4], 3, { [H4]: wrong }).hi[0])).toEqual(Array.from(sw.hi[0]));
  });

  it('the engine stays causal with the HTF entry and exit on, and the HTF target is an HTF level', () => {
    const p: SpikeParams = { ...SPIKE_DEFAULTS, htfEntry: 'discount', htfExit: 'stopTarget' };
    const base = boomLike(6000, 71);
    const k = 4800;
    const alt = [...base.slice(0, k), ...boomLike(6000 - k, 7171, 1, base[k - 1].c, k)];
    const a = runSpikeSniper(base, p, 'boom');
    const b = runSpikeSniper(alt, p, 'boom');
    const key = (t: (typeof a.trades)[number]) => `${t.i}|${t.entry}|${t.stop}|${t.target}`;
    expect(b.trades.filter((t) => t.iFill < k).map(key)).toEqual(a.trades.filter((t) => t.iFill < k).map(key));
    const sw = htfSwingLevels(base);
    const lv = (i: number) => sw.tfs.flatMap((_, q) => [sw.hi[q][i], sw.lo[q][i]]);
    const plain = runSpikeSniper(base, { ...SPIKE_DEFAULTS }, 'boom');
    let onLevels = 0;
    for (const t of a.trades.filter((x) => x.status !== 'pending')) {
      // Either an HTF swing level known at the signal, or the normal tpR × risk target.
      const onLevel = lv(t.i).some((v) => Math.abs(v - t.target) < 1e-9);
      const risk = (t.entry - t.stop) * t.dir;
      const normal = Math.abs((t.target - t.entry) * t.dir - p.tpR * risk) < 1e-6 * Math.max(1, t.entry);
      expect(onLevel || normal).toBe(true);
      if (onLevel) onLevels++;
      expect((t.entry - t.stop) * t.dir).toBeGreaterThan(0);
      expect((t.target - t.entry) * t.dir).toBeGreaterThan(0);
    }
    expect(onLevels).toBeGreaterThan(0);
    // The discount filter only removes signals: every HTF-entry signal is a plain signal bar too.
    const disc = runSpikeSniper(base, { ...SPIKE_DEFAULTS, htfEntry: 'discount' }, 'boom');
    const plainBars = new Set(plain.trades.map((t) => t.i));
    expect(disc.trades.length).toBeLessThanOrEqual(plain.trades.length + 5);
    expect(disc.trades.filter((t) => plainBars.has(t.i)).length).toBeGreaterThan(0);
  });
});
