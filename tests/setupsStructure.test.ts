import { describe, expect, it } from 'vitest';
import { SBar, SetupContext, SetupSignal, defaults } from '../src/setups/types';
import { STRUCTURE_DETECTORS } from '../src/setups/detectors/structureSessions';
import { prep, tzOffsetMin } from '../src/setups/detectors/struct/core';
import { killZone } from '../src/setups/detectors/struct/smc';
import { checkHarmonic, harmonicPRZ } from '../src/setups/detectors/struct/fibHarmonic';
import { lastDigitStats, boomCrashInfo } from '../src/setups/detectors/struct/deriv';
import { usHolidays } from '../src/setups/detectors/struct/sessions';

// ── fixtures ────────────────────────────────────────────────────────────────────────────────────────────

const M = 60_000;
const H = 3_600_000;
const D = 86_400_000;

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

function walk(n: number, t0: number, tf: number, seed: number, withDelta = false): SBar[] {
  const r = rng(seed);
  const out: SBar[] = [];
  let p = 100;
  let drift = 0;
  for (let i = 0; i < n; i++) {
    if (i % 60 === 0) drift = (r() - 0.5) * 0.1;
    const o = p;
    const c = o + drift + (r() - 0.5) * 0.8 + (r() < 0.02 ? (r() - 0.5) * 4 : 0);
    const h = Math.max(o, c) + r() * 0.4;
    const l = Math.min(o, c) - r() * 0.4;
    const v = 100 + Math.floor(r() * 200);
    const b: SBar = { t: t0 + i * tf, o: +o.toFixed(2), h: +h.toFixed(2), l: +l.toFixed(2), c: +c.toFixed(2), v };
    if (withDelta) b.delta = Math.round((c - o) * 60 + (r() - 0.5) * 80);
    out.push(b);
    p = b.c;
  }
  return out;
}

/** Linear legs: each [target, bars] moves the close linearly; wicks ±noise. */
function legs(t0: number, tf: number, start: number, pts: Array<[number, number]>, noise = 0.1, v = 100): SBar[] {
  const out: SBar[] = [];
  let p = start;
  let t = t0;
  for (const [target, n] of pts) {
    for (let k = 1; k <= n; k++) {
      const c = p + (target - p) / (n - k + 1);
      out.push({ t, o: p, h: Math.max(p, c) + noise, l: Math.min(p, c) - noise, c, v });
      p = c;
      t += tf;
    }
  }
  return out;
}
const nextT = (bars: SBar[], tf: number) => bars[bars.length - 1].t + tf;
const add = (bars: SBar[], tf: number, o: number, h: number, l: number, c: number, v = 100, extra: Partial<SBar> = {}) => {
  bars.push({ t: nextT(bars, tf), o, h, l, c, v, ...extra });
  return bars;
};

function mkCtx(bars: SBar[], o: Partial<SetupContext> = {}): SetupContext {
  return { symbol: 'TEST', venue: 'binance', tfMs: 5 * M, bars, tick: 0.01, tz: 'UTC', ...o };
}
const det = (id: string) => {
  const d = STRUCTURE_DETECTORS.find((x) => x.id === id);
  if (!d) throw new Error(`no detector ${id}`);
  return d;
};
const run = (id: string, bars: SBar[], o: Partial<SetupContext> = {}, p = {}) => det(id).detect(mkCtx(bars, o), { ...defaults(det(id)), ...p });
/** Runs the detector on every prefix (bars[0..i]) and returns every signal with the prefix length. */
function walkAll(id: string, bars: SBar[], o: Partial<SetupContext> = {}, p = {}, from = 0): Array<SetupSignal & { at: number }> {
  const out: Array<SetupSignal & { at: number }> = [];
  for (let i = Math.max(from, 3); i <= bars.length; i++) for (const s of run(id, bars.slice(0, i), o, p)) out.push({ ...s, at: i });
  return out;
}
const trig = (sigs: SetupSignal[], dir?: string) => sigs.filter((s) => s.state === 'triggered' && (!dir || s.dir === dir));

function assertContract(s: SetupSignal, bars: SBar[], detId: string) {
  const sg = s.dir === 'long' ? 1 : -1;
  expect(s.detector).toBe(detId);
  expect(s.id).toMatch(new RegExp(`^${detId}:(long|short):-?\\d+$`));
  expect(s.id.startsWith(`${detId}:${s.dir}:`)).toBe(true);
  expect(Number.isFinite(s.entry.price) && Number.isFinite(s.stop)).toBe(true);
  expect((s.entry.price - s.stop) * sg).toBeGreaterThan(0);
  expect(s.targets.length).toBeGreaterThan(0);
  for (const t of s.targets) expect((t - s.entry.price) * sg).toBeGreaterThan(0);
  for (let i = 1; i < s.targets.length; i++) expect((s.targets[i] - s.targets[i - 1]) * sg).toBeGreaterThan(0);
  expect(s.score).toBeGreaterThanOrEqual(0);
  expect(s.score).toBeLessThanOrEqual(100);
  expect(s.reasons.length).toBeGreaterThan(0);
  expect(s.how.length && s.invalidation.length && s.management.length).toBeTruthy();
  if (s.state === 'forming') expect(s.waitingFor?.length).toBeGreaterThan(0);
  if (s.state === 'triggered') expect(s.barTime).toBe(bars[bars.length - 1].t);
}

// ── contract, determinism and no look-ahead over every detector ─────────────────────────────────────────

describe('structure detectors: contract & no look-ahead', () => {
  const datasets: Array<{ name: string; bars: SBar[]; ctx: Partial<SetupContext> }> = [
    { name: '1m NY', bars: walk(1600, Date.UTC(2026, 2, 9, 4), M, 1, true), ctx: { tfMs: M, tz: 'America/New_York' } },
    { name: '5m UTC', bars: walk(1200, Date.UTC(2026, 9, 28), 5 * M, 2, true), ctx: { tfMs: 5 * M } },
    { name: '15m London', bars: walk(900, Date.UTC(2026, 10, 1), 15 * M, 3), ctx: { tfMs: 15 * M, tz: 'Europe/London' } },
    { name: '1h', bars: walk(700, Date.UTC(2026, 0, 5), H, 4), ctx: { tfMs: H } },
    { name: '1d', bars: walk(400, Date.UTC(2025, 0, 1), D, 5), ctx: { tfMs: D, tz: 'America/New_York' } },
    { name: 'deriv boom', bars: walk(600, Date.UTC(2026, 5, 1), M, 6), ctx: { tfMs: M, venue: 'deriv', symbol: 'BOOM1000' } },
    { name: 'deriv R_100', bars: walk(600, Date.UTC(2026, 5, 1), M, 7), ctx: { tfMs: M, venue: 'deriv', symbol: 'R_100' } },
  ];

  it('every detector has a valid definition', () => {
    const ids = new Set<string>();
    for (const d of STRUCTURE_DETECTORS) {
      expect(ids.has(d.id)).toBe(false);
      ids.add(d.id);
      expect(d.family).toMatch(/^(Price action|Chart pattern|SMC \/ ICT|Wyckoff|Supply & demand \/ volume|Order flow|Fibonacci & harmonics|Session & time|Index & stock|Futures \/ prop|Deriv synthetic|Crypto|Forex|Social media)$/);
      expect(d.summary.length).toBeGreaterThan(10);
      expect(d.minBars).toBeGreaterThan(0);
    }
    expect(STRUCTURE_DETECTORS.length).toBeGreaterThanOrEqual(70);
  });

  for (const ds of datasets) {
    it(`signals honour the contract on ${ds.name} data (stops/targets on the right sides, ids, states)`, () => {
      const step = Math.max(1, Math.floor(ds.bars.length / 160));
      let total = 0;
      for (const d of STRUCTURE_DETECTORS) {
        if (d.venues && !d.venues.includes(ds.ctx.venue ?? 'binance')) continue;
        for (let i = d.minBars; i <= ds.bars.length; i += step) {
          const bars = ds.bars.slice(0, i);
          for (const s of d.detect(mkCtx(bars, ds.ctx), defaults(d))) { assertContract(s, bars, d.id); total++; }
        }
      }
      expect(total).toBeGreaterThan(0);
    });
  }

  it('no look-ahead: results for a prefix are identical before and after later bars are seen, and with a different future', () => {
    const base = walk(900, Date.UTC(2026, 2, 9, 4), 5 * M, 11, true);
    const alt = [...base.slice(0, 700), ...walk(200, base[700].t, 5 * M, 99, true).map((b) => ({ ...b, o: b.o + 7, h: b.h + 7, l: b.l + 7, c: b.c + 7 }))];
    const cx = { tfMs: 5 * M, tz: 'America/New_York' };
    for (const d of STRUCTURE_DETECTORS) {
      if (d.venues) continue;
      for (const i of [300, 450, 600, 700]) {
        const before = d.detect(mkCtx(base.slice(0, i), cx), defaults(d));
        d.detect(mkCtx(base, cx), defaults(d)); // warm caches with the full series
        const after = d.detect(mkCtx(base.slice(0, i), cx), defaults(d));
        const other = d.detect(mkCtx(alt.slice(0, i), cx), defaults(d));
        expect(after).toEqual(before);
        expect(other).toEqual(before);
      }
    }
  });

  it('triggered signals emitted during a bar-by-bar walk never change when more bars arrive', () => {
    const base = walk(500, Date.UTC(2026, 10, 2, 13), 5 * M, 21, true);
    const cx = { tfMs: 5 * M, tz: 'America/New_York' };
    for (const d of STRUCTURE_DETECTORS) {
      if (d.venues) continue;
      const seen = new Map<string, string>();
      for (let i = d.minBars; i <= base.length; i++) {
        for (const s of d.detect(mkCtx(base.slice(0, i), cx), defaults(d))) {
          if (s.state !== 'triggered') continue;
          const key = `${s.id}@${s.barTime}`;
          const j = JSON.stringify(s);
          if (seen.has(key)) expect(seen.get(key)).toBe(j);
          seen.set(key, j);
          expect(s.barTime).toBe(base[i - 1].t);
        }
      }
    }
  });

  it('is silent on a perfectly flat market', () => {
    const flat: SBar[] = [];
    for (let i = 0; i < 600; i++) flat.push({ t: Date.UTC(2026, 2, 10) + i * 5 * M, o: 100, h: 100, l: 100, c: 100, v: 100, delta: 0 });
    for (const d of STRUCTURE_DETECTORS) {
      if (d.venues) continue;
      expect(trig(d.detect(mkCtx(flat, { tfMs: 5 * M, tz: 'America/New_York' }), defaults(d)))).toEqual([]);
    }
  });

  it('runs in roughly linear time over a 500-bar window', () => {
    const bars = walk(5000, Date.UTC(2026, 2, 2), M, 31, true);
    const cx = mkCtx(bars, { tfMs: M, tz: 'America/New_York' });
    const t0 = performance.now();
    for (const d of STRUCTURE_DETECTORS) d.detect(cx, defaults(d));
    const t1 = performance.now();
    for (const d of STRUCTURE_DETECTORS) d.detect(mkCtx(bars.slice(0, 4999), { tfMs: M, tz: 'America/New_York' }), defaults(d));
    const t2 = performance.now();
    expect(t1 - t0).toBeLessThan(3000);
    expect(t2 - t1).toBeLessThan(3000);
  });
});

// ── deterministic scenarios ─────────────────────────────────────────────────────────────────────────────

const T0 = Date.UTC(2026, 2, 10, 0, 0);

describe('price action', () => {
  const srBase = () => legs(T0, 5 * M, 104, [[100, 8], [104, 8], [100, 8], [104, 8], [100, 8], [104, 8], [100, 8], [104, 8], [101, 6]]);

  it('S/R bounce triggers on a rejection at a clustered support, and stays silent on a close through it', () => {
    const bars = add(srBase(), 5 * M, 101, 101.3, 100.0, 101.2);
    const s = trig(run('pa_sr_bounce', bars), 'long');
    expect(s.length).toBe(1);
    expect(s[0].stop).toBeLessThan(99.9);
    expect(s[0].targets[0]).toBeGreaterThan(101.2);
    const fail = add(srBase(), 5 * M, 101, 101.1, 99.3, 99.5);
    expect(trig(run('pa_sr_bounce', fail), 'long')).toEqual([]);
  });

  it('pin bar at support: forming on the pin, triggered (same id) when the next bar breaks the pin high', () => {
    const bars = add(srBase(), 5 * M, 100.9, 101.0, 99.95, 100.95);
    const f = run('pa_pin_bar', bars).filter((x) => x.dir === 'long');
    expect(f.length).toBe(1);
    expect(f[0].state).toBe('forming');
    expect(f[0].entry.type).toBe('stop');
    expect(f[0].reasons.join(' ')).toMatch(/S\/R/);
    expect(f[0].score).toBeGreaterThan(30);
    add(bars, 5 * M, 100.95, 101.4, 100.8, 101.3);
    const t = trig(run('pa_pin_bar', bars), 'long');
    expect(t.length).toBe(1);
    expect(t[0].id).toBe(f[0].id);
    expect(t[0].entry.price).toBeCloseTo(101.01, 6);
    expect(t[0].stop).toBeLessThan(99.95);
  });

  it('candlestick without level or trend context is scored low (≤ 30)', () => {
    const bars = legs(T0, 5 * M, 100, [[100, 70]], 0.3);
    add(bars, 5 * M, 100.2, 100.3, 99.2, 100.25);
    const s = run('pa_pin_bar', bars);
    expect(s.length).toBe(1);
    expect(s[0].score).toBeLessThanOrEqual(30);
  });

  it('NR7: OCO forming on the narrow bar, only the broken side triggers', () => {
    const r = rng(5);
    const bars: SBar[] = [];
    for (let i = 0; i < 30; i++) { const o = 100 + (r() - 0.5); bars.push({ t: T0 + i * H, o, h: o + 0.8 + r() * 0.3, l: o - 0.8 - r() * 0.3, c: o + (r() - 0.5) * 0.4, v: 100 }); }
    add(bars, H, 100, 100.15, 99.9, 100.05);
    expect(run('pa_nr_breakout', bars, { tfMs: H }).map((s) => s.state)).toEqual(['forming', 'forming']);
    add(bars, H, 100.05, 100.6, 99.95, 100.5);
    const s = run('pa_nr_breakout', bars, { tfMs: H });
    expect(s.length).toBe(1);
    expect(s[0].dir).toBe('long');
    expect(s[0].state).toBe('triggered');
    expect(s[0].stop).toBeLessThan(99.9);
  });

  it('SFP: wick above an untouched confirmed swing high and a close back below triggers a short', () => {
    const bars = legs(T0, 15 * M, 100, [[100, 20], [105, 10], [101, 8], [103.5, 6]]);
    add(bars, 15 * M, 103.5, 105.6, 103.4, 104.6);
    const s = trig(run('pa_sfp', bars, { tfMs: 15 * M }), 'short');
    expect(s.length).toBe(1);
    expect(s[0].stop).toBeGreaterThan(105.6);
    expect(s[0].targets[0]).toBeLessThan(104.6);
  });
});

describe('chart patterns', () => {
  it('double top: exactly one short trigger on the first close below the neckline', () => {
    const bars = legs(T0, 15 * M, 96, [[96, 20], [95, 4], [105, 12], [101, 8], [105, 8], [99, 10]]);
    const t = trig(walkAll('cp_double', bars, { tfMs: 15 * M }));
    expect(t.length).toBe(1);
    expect(t[0].dir).toBe('short');
    expect(t[0].entry.price).toBeLessThan(100.9);
    expect(t[0].stop).toBeGreaterThan(105.1);
    expect(t[0].targets[t[0].targets.length - 1]).toBeLessThan(100.9 - 3.5);
  });

  it('head & shoulders: neckline break short with a measured-move target and stop above the right shoulder', () => {
    const bars = legs(T0, 15 * M, 95, [[95, 30], [102, 8], [99, 6], [106, 8], [99, 8], [102, 6], [94, 12]]);
    const t = trig(walkAll('cp_head_shoulders', bars, { tfMs: 15 * M }));
    expect(t.length).toBe(1);
    expect(t[0].dir).toBe('short');
    expect(t[0].stop).toBeGreaterThan(102.1);
    expect(Math.min(...t[0].targets)).toBeLessThan(93);
  });

  it('bull flag: breakout close above the flag triggers a long', () => {
    const bars = legs(T0, 5 * M, 100, [[100, 25], [106, 5], [105.2, 3], [105.7, 3]]);
    add(bars, 5 * M, 105.7, 107, 105.6, 106.9);
    const t = trig(run('cp_flag', bars), 'long');
    expect(t.length).toBe(1);
    expect(t[0].stop).toBeLessThan(105.2);
    expect(t[0].targets[t[0].targets.length - 1]).toBeGreaterThan(110);
  });
});

describe('SMC / ICT and Wyckoff', () => {
  const fvgBars = () => {
    const b = legs(T0, 5 * M, 100, [[100, 30]]);
    add(b, 5 * M, 100, 100.2, 99.8, 100.1);
    add(b, 5 * M, 100.1, 103, 100, 102.9);
    add(b, 5 * M, 102.9, 103.5, 101.5, 103.4);
    return b.concat(legs(nextT(b, 5 * M), 5 * M, 103.4, [[103.8, 3]]));
  };

  it('FVG: forming while price is away, triggered with the same id on the first retest; stop below the gap candles', () => {
    const b = fvgBars();
    const f = run('smc_fvg', b).filter((s) => s.dir === 'long' && Math.abs(s.entry.price - 101.5) < 1e-6);
    expect(f.length).toBe(1);
    expect(f[0].state).toBe('forming');
    add(b, 5 * M, 103.6, 103.7, 101.4, 102.2);
    const t = trig(run('smc_fvg', b), 'long');
    expect(t.length).toBe(1);
    expect(t[0].id).toBe(f[0].id);
    expect(t[0].entry.type).toBe('limit');
    expect(t[0].entry.price).toBeCloseTo(101.5, 6);
    expect(t[0].entry.zone).toEqual([100.2, 101.5]);
    expect(t[0].stop).toBeLessThan(99.8);
    expect(t[0].targets[0]).toBeGreaterThan(103.5);
    add(b, 5 * M, 102.2, 102.5, 101.4, 102);
    expect(trig(run('smc_fvg', b), 'long')).toEqual([]); // only the first retest
  });

  it('equal-highs liquidity sweep: wick through and close back below triggers a short', () => {
    const b = legs(T0, 5 * M, 100, [[100, 30], [105, 8], [102, 6], [105, 6], [103, 6], [104, 3]]);
    add(b, 5 * M, 104, 105.6, 103.9, 104.5);
    const t = trig(run('smc_sweep_equal', b), 'short');
    expect(t.length).toBe(1);
    expect(t[0].stop).toBeGreaterThan(105.6);
  });

  it('BOS after higher highs/lows triggers long on the breaking close', () => {
    const b = legs(T0, 5 * M, 100, [[100, 20], [104, 6], [102, 5], [106, 6], [103, 5], [108, 6]]);
    const t = trig(walkAll('smc_bos_choch', b), 'long');
    expect(t.length).toBeGreaterThan(0);
    const last = t[t.length - 1];
    expect(last.meta?.kind).toMatch(/BOS|CHoCH/);
    expect(last.stop).toBeLessThan(last.entry.price);
  });

  it('Wyckoff spring: pierce of the range low and close back inside', () => {
    const pts: Array<[number, number]> = [];
    for (let k = 0; k < 7; k++) pts.push([100, 5], [104, 5]);
    const b = legs(T0, 15 * M, 102, pts);
    b.push(...legs(nextT(b, 15 * M), 15 * M, 104, [[101, 3]]));
    add(b, 15 * M, 101, 101.2, 99.4, 100.9);
    const t = trig(run('wyckoff_spring_ut', b, { tfMs: 15 * M }), 'long');
    expect(t.length).toBe(1);
    expect(t[0].stop).toBeLessThan(99.4);
    expect(t[0].targets.some((x) => x > 103.9)).toBe(true);
  });

  it('kill zones use New York time across DST (March and November)', () => {
    const at = (iso: string) => prep(mkCtx([0, 1, 2].map((k) => ({ t: Date.parse(iso) + k * M, o: 1, h: 1, l: 1, c: 1, v: 1 }))));
    expect(killZone(at('2026-03-10T06:30:00Z'), 0)).toBe('London'); // 02:30 EDT
    expect(killZone(at('2026-03-06T06:30:00Z'), 0)).toBe(null); // 01:30 EST
    expect(killZone(at('2026-11-03T07:30:00Z'), 0)).toBe('London'); // 02:30 EST
    expect(killZone(at('2026-11-03T11:30:00Z'), 0)).toBe(null); // 06:30 EST
    expect(killZone(at('2026-11-03T12:30:00Z'), 0)).toBe('New York'); // 07:30 EST
    expect(killZone(at('2026-10-30T11:30:00Z'), 0)).toBe('New York'); // 07:30 EDT
  });
});

describe('Fibonacci & harmonics', () => {
  it('harmonic ratio checks: Gartley, Bat, Butterfly, Crab, Shark, Cypher accept their ratios and reject others', () => {
    expect(checkHarmonic('Gartley', 0, 10, 3.82, 7.639, 2.14)).toBe(true);
    expect(checkHarmonic('Gartley', 0, 10, 5, 7.5, 2.14)).toBe(false); // AB/XA 0.5
    expect(checkHarmonic('Bat', 0, 10, 5.5, 9.487, 1.14)).toBe(true);
    expect(checkHarmonic('Bat', 0, 10, 5.5, 9.487, 2.14)).toBe(false); // D at 0.786, not 0.886
    expect(checkHarmonic('Butterfly', 0, 10, 2.14, 7.0975, -2.72)).toBe(true);
    expect(checkHarmonic('Crab', 0, 10, 3.82, 7.639, -6.18)).toBe(true);
    expect(checkHarmonic('Crab', 0, 10, 3.82, 7.639, 2.14)).toBe(false);
    expect(checkHarmonic('Shark', 0, 10, 5, 11.35, 0)).toBe(true); // O-X-A-B-C mapped onto X-A-B-C-D
    expect(checkHarmonic('Shark', 0, 10, 5, 9, 0)).toBe(false); // B must extend XA by 1.13–1.618
    expect(checkHarmonic('Cypher', 0, 10, 5, 13, 13 - 0.786 * 13)).toBe(true);
    expect(checkHarmonic('Cypher', 0, 10, 5, 13, 13 - 0.6 * 13)).toBe(false);
    expect(checkHarmonic('Gartley', 10, 0, 6.18, 2.361, 7.86)).toBe(true); // bearish mirror
    const z = harmonicPRZ('Gartley', 0, 10, 3.82, 7.639)!;
    expect(z[0]).toBeLessThan(2.14);
    expect(z[1]).toBeGreaterThan(2.14);
  });

  it('harmonic detector: bullish Gartley rejection inside the PRZ triggers a long', () => {
    const b = legs(T0, 15 * M, 104, [[104, 25], [100, 6], [110, 10], [103.82, 7], [107.64, 6], [102.8, 6]]);
    add(b, 15 * M, 102.8, 103.0, 102.1, 102.95);
    const t = trig(run('fib_harmonic', b, { tfMs: 15 * M }), 'long');
    expect(t.length).toBe(1);
    expect(t[0].reasons[0]).toMatch(/Gartley/);
    expect(t[0].stop).toBeLessThan(102.1);
    expect(t[0].targets.length).toBeGreaterThanOrEqual(2);
  });

  it('Fibonacci retracement: rejection at the 50% level triggers with extension targets', () => {
    const b = legs(T0, 15 * M, 100, [[100, 40], [99, 3], [110, 15], [104.8, 6]]);
    add(b, 15 * M, 104.8, 105.3, 104.45, 105.2);
    const t = trig(run('fib_retracement', b, { tfMs: 15 * M }), 'long');
    expect(t.length).toBe(1);
    expect(t[0].meta?.fib).toBe(0.5);
    expect(t[0].stop).toBeLessThan(103.18);
    expect(Math.max(...t[0].targets)).toBeGreaterThan(110);
  });
});

describe('sessions: DST-correct windows', () => {
  it('Intl offsets switch on the right dates for New York and London (March and November)', () => {
    expect(tzOffsetMin('America/New_York', Date.UTC(2026, 2, 7, 12))).toBe(-300);
    expect(tzOffsetMin('America/New_York', Date.UTC(2026, 2, 9, 12))).toBe(-240);
    expect(tzOffsetMin('Europe/London', Date.UTC(2026, 2, 28, 12))).toBe(0);
    expect(tzOffsetMin('Europe/London', Date.UTC(2026, 2, 30, 12))).toBe(60);
    expect(tzOffsetMin('America/New_York', Date.UTC(2026, 9, 31, 12))).toBe(-240);
    expect(tzOffsetMin('America/New_York', Date.UTC(2026, 10, 2, 12))).toBe(-300);
    expect(tzOffsetMin('Europe/London', Date.UTC(2026, 9, 24, 12))).toBe(60);
    expect(tzOffsetMin('Europe/London', Date.UTC(2026, 9, 26, 12))).toBe(0);
    expect(tzOffsetMin('Asia/Tokyo', Date.UTC(2026, 6, 1))).toBe(540);
  });

  function londonDay(date: number, breakMin: number): SBar[] {
    const bars: SBar[] = [];
    for (let m = 0; m < 12 * 60; m += 5) {
      const t = date + m * M;
      if (m === breakMin) { bars.push({ t, o: 100.3, h: 101.6, l: 100.2, c: 101.5, v: 100 }); continue; }
      let o = 100 + 0.5 * Math.sin(m / 30), c = 100 + 0.5 * Math.sin((m + 5) / 30);
      if (m >= 360) { o = 100; c = 100.05; }
      if (m > breakMin) { o = 101.5; c = 101.55; }
      bars.push({ t, o, h: Math.max(o, c) + 0.1, l: Math.min(o, c) - 0.1, c, v: 100 });
    }
    return bars;
  }
  const lbo = (date: number, br: number) => trig(walkAll('sess_london_breakout', londonDay(date, br), { tfMs: 5 * M }, {}, 60));

  it('London breakout of the Tokyo-session range follows London local time (GMT in March/November, BST in July)', () => {
    const mar = Date.UTC(2026, 2, 10), jul = Date.UTC(2026, 6, 7), nov = Date.UTC(2026, 10, 3);
    const a = lbo(mar, 490); // 08:10 GMT
    expect(a.length).toBe(1);
    expect(a[0].dir).toBe('long');
    expect(a[0].id).toBe(`sess_london_breakout:long:${mar}`);
    expect(a[0].stop).toBeLessThan(101.5);
    expect(lbo(mar, 450).length).toBe(0); // 07:30 GMT: before the London open
    expect(lbo(jul, 430).length).toBe(1); // 07:10 UTC = 08:10 BST
    expect(lbo(jul, 630).length).toBe(0); // 10:30 UTC = 11:30 BST: window over
    expect(lbo(nov, 490).length).toBe(1);
    expect(lbo(nov, 430).length).toBe(0); // 07:10 GMT
  });

  function nyDay(date: number, openMin: number): SBar[] {
    const bars: SBar[] = [];
    for (let m = 11 * 60; m < 18 * 60; m += 5) {
      const t = date + m * M;
      if (m >= openMin && m < openMin + 15) bars.push({ t, o: 100, h: 101, l: 99, c: 100, v: 100 });
      else if (m === openMin + 30) bars.push({ t, o: 100, h: 101.6, l: 99.9, c: 101.5, v: 100 });
      else if (m > openMin + 30) bars.push({ t, o: 101.5, h: 101.6, l: 101.4, c: 101.5, v: 100 });
      else bars.push({ t, o: 100, h: 100.1, l: 99.9, c: 100, v: 100 });
    }
    return bars;
  }

  it('ORB uses 09:30 New York local time before/after the March and November DST switches', () => {
    for (const [date, openMin] of [[Date.UTC(2026, 2, 6), 870], [Date.UTC(2026, 2, 10), 810], [Date.UTC(2026, 9, 30), 810], [Date.UTC(2026, 10, 3), 870]]) {
      const t = trig(walkAll('sess_orb', nyDay(date, openMin), { tfMs: 5 * M, tz: 'America/New_York' }, {}, 20));
      expect(t.length).toBe(1);
      expect(t[0].id).toBe(`sess_orb:long:${date + openMin * M}`);
      expect(t[0].stop).toBeLessThan(100);
      expect(t[0].stop).toBeGreaterThan(99.5); // stop at the OR midpoint minus a buffer
      expect(t[0].targets[0]).toBeGreaterThan(101.5);
    }
  });

  function sbDay(date: number, gapMin: number): SBar[] {
    const bars: SBar[] = [];
    for (let m = 12 * 60; m < 16 * 60; m++) {
      const t = date + m * M;
      if (m === gapMin) bars.push({ t, o: 100, h: 100.1, l: 99.9, c: 100.05, v: 100 });
      else if (m === gapMin + 1) bars.push({ t, o: 100.05, h: 101.5, l: 100, c: 101.4, v: 100 });
      else if (m === gapMin + 2) bars.push({ t, o: 101.4, h: 101.9, l: 100.6, c: 101.8, v: 100 });
      else if (m > gapMin + 2 && m < gapMin + 8) bars.push({ t, o: 101.8, h: 101.9, l: 101.7, c: 101.8, v: 100 });
      else if (m === gapMin + 8) bars.push({ t, o: 101.5, h: 101.6, l: 100.55, c: 101.0, v: 100 });
      else if (m > gapMin + 8) bars.push({ t, o: 101, h: 101.1, l: 100.9, c: 101, v: 100 });
      else bars.push({ t, o: 100, h: 100.05, l: 99.95, c: 100, v: 100 });
    }
    return bars;
  }

  it('Silver Bullet only fires for an FVG inside 10:00–11:00 New York time (EDT and EST)', () => {
    const sb = (date: number, m: number) => trig(walkAll('ict_silver_bullet', sbDay(date, m), { tfMs: M }, {}, 30));
    const hit = (x: SetupSignal[]) => x.filter((s) => s.dir === 'long' && Math.abs(s.entry.price - 100.6) < 1e-9);
    expect(hit(sb(Date.UTC(2026, 2, 10), 14 * 60 + 15)).length).toBe(1); // 10:15 EDT
    expect(hit(sb(Date.UTC(2026, 10, 3), 15 * 60 + 15)).length).toBe(1); // 10:15 EST
    expect(sb(Date.UTC(2026, 2, 10), 15 * 60 + 15).length).toBe(0); // 11:15 EDT
    expect(sb(Date.UTC(2026, 10, 3), 13 * 60 + 15).length).toBe(0); // 08:15 EST
  });

  it('NYSE holiday calendar (pre-holiday seasonality)', () => {
    const dn = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d) / D;
    const h = usHolidays(2026);
    for (const d of [dn(2026, 1, 1), dn(2026, 1, 19), dn(2026, 4, 3), dn(2026, 6, 19), dn(2026, 7, 3), dn(2026, 11, 26), dn(2026, 12, 25)]) expect(h.has(d)).toBe(true);
    expect(h.has(dn(2026, 7, 4))).toBe(false); // Saturday: observed Friday
    const days: SBar[] = [];
    for (let d = Date.UTC(2026, 10, 2); d <= Date.UTC(2026, 10, 25); d += D) {
      const w = new Date(d).getUTCDay();
      if (w === 0 || w === 6) continue;
      days.push({ t: d, o: 100, h: 101, l: 99, c: 100.2, v: 100 });
    }
    const s = run('idx_seasonality', days, { tfMs: D });
    expect(s.length).toBe(1);
    expect(s[0].reasons.join(' ')).toMatch(/pre-holiday/);
  });

  it('Turnaround Tuesday on daily bars', () => {
    const days: SBar[] = [];
    let p = 100;
    for (let d = Date.UTC(2026, 9, 12); d <= Date.UTC(2026, 9, 23); d += D) {
      const w = new Date(d).getUTCDay();
      if (w === 0 || w === 6) continue;
      days.push({ t: d, o: p, h: p + 0.6, l: p - 0.3, c: p + 0.1, v: 100 });
      p += 0.1;
    }
    days.push({ t: Date.UTC(2026, 9, 26), o: p, h: p + 0.2, l: p - 1.8, c: p - 1.5, v: 100 });
    const mon = days[days.length - 1];
    days.push({ t: Date.UTC(2026, 9, 27), o: mon.c - 0.1, h: mon.c + 1, l: mon.c - 0.3, c: mon.c + 0.7, v: 100 });
    const t = trig(run('idx_turnaround_tuesday', days, { tfMs: D }));
    expect(t.length).toBe(1);
    expect(t[0].dir).toBe('long');
    expect(t[0].stop).toBeLessThan(mon.l);
    expect(run('idx_turnaround_tuesday', days.slice(0, -2), { tfMs: D })).toEqual([]);
  });

  it('gap fill: session gap up fades once price closes below the opening bar', () => {
    const b: SBar[] = [];
    for (let k = 0; k < 96; k++) {
      const o = 100 + 0.5 * Math.sin(k / 8), c = k === 95 ? 100 : 100 + 0.5 * Math.sin((k + 1) / 8);
      b.push({ t: Date.UTC(2026, 2, 9) + k * 15 * M, o, h: Math.max(o, c) + 0.1, l: Math.min(o, c) - 0.1, c, v: 100 });
    }
    b.push({ t: Date.UTC(2026, 2, 10), o: 102, h: 102.3, l: 101.8, c: 102.1, v: 100 });
    expect(run('sess_gap_fill', b, { tfMs: 15 * M })[0]?.state).toBe('forming');
    add(b, 15 * M, 102.1, 102.2, 101.5, 101.6);
    const t = trig(run('sess_gap_fill', b, { tfMs: 15 * M }), 'short');
    expect(t.length).toBe(1);
    expect(t[0].stop).toBeGreaterThan(102.3);
    expect(t[0].targets.slice(0, 2)).toEqual([101, 100]);
  });
});

describe('volume & order flow', () => {
  const absorbBars = (approx = false, delta = true) => {
    const b: SBar[] = legs(T0, 5 * M, 101, [[101, 15], [95, 20]], 0.1).map((x, i) => ({ ...x, ...(delta ? { delta: i < 15 ? 0 : -20 } : {}), ...(approx ? { approx: true } : {}) }));
    add(b, 5 * M, 95.0, 95.15, 94.85, 95.1, 400, { ...(delta ? { delta: -150 } : {}), ...(approx ? { approx: true } : {}) });
    return b;
  };

  it('absorption at a 20-bar low: forming, then triggered on the break; approx deltas score lower; no delta = silent', () => {
    const b = absorbBars();
    const f = run('of_absorption', b).filter((s) => s.dir === 'long');
    expect(f.length).toBe(1);
    expect(f[0].state).toBe('forming');
    add(b, 5 * M, 95.1, 95.4, 95.0, 95.3, 120, { delta: 30 });
    const t = trig(run('of_absorption', b), 'long');
    expect(t.length).toBe(1);
    expect(t[0].stop).toBeLessThan(94.85);
    expect(trig(run('fut_of_scalp', b), 'long').length).toBe(1);
    const ap = absorbBars(true);
    add(ap, 5 * M, 95.1, 95.4, 95.0, 95.3, 120, { delta: 30, approx: true });
    const ta = trig(run('of_absorption', ap), 'long');
    expect(ta[0].score).toBe(t[0].score - 20);
    expect(ta[0].reasons.join(' ')).toMatch(/estimated/);
    expect(run('of_absorption', absorbBars(false, false))).toEqual([]);
  });

  it('VWAP reclaim: forming on the cross, triggered (same id) when the next bar holds', () => {
    const b = legs(T0, 5 * M, 100, [[100, 20], [98, 10]]);
    add(b, 5 * M, 98, 100.4, 97.9, 100.2);
    const f = run('vwap_reclaim', b).filter((s) => s.dir === 'long');
    expect(f.length).toBe(1);
    expect(f[0].state).toBe('forming');
    add(b, 5 * M, 100.2, 100.6, 99.9, 100.4);
    const t = trig(run('vwap_reclaim', b), 'long');
    expect(t.length).toBe(1);
    expect(t[0].id).toBe(f[0].id);
  });
});

describe('Deriv synthetics', () => {
  const boom = () => {
    const b: SBar[] = [];
    for (let i = 0; i < 60; i++) { const o = 100 + (i % 2 ? 0.1 : 0); const c = 100 + (i % 2 ? 0 : 0.1); b.push({ t: T0 + i * M, o, h: Math.max(o, c) + 0.02, l: Math.min(o, c) - 0.02, c, v: 1 }); }
    return b.concat(legs(T0 + 60 * M, M, 100, [[98.5, 30]], 0.02, 1));
  };

  it('Boom spike catching triggers once when RSI enters the oversold extreme; expected spike frequency from the name', () => {
    const t = trig(walkAll('deriv_boom_crash', boom(), { tfMs: M, venue: 'deriv', symbol: 'BOOM1000' }, {}, 40));
    expect(t.length).toBe(1);
    expect(t[0].dir).toBe('long');
    expect(t[0].meta?.expectedSpikeTicks).toBe(1000);
    expect(t[0].meta?.expectedSpikeBars).toBeCloseTo(16.7, 1);
    expect(t[0].reasons.join(' ')).toMatch(/RNG-driven synthetic, no proven edge/);
    expect(walkAll('deriv_boom_crash', boom(), { tfMs: M, venue: 'deriv', symbol: 'R_100' }, {}, 40)).toEqual([]);
    expect(boomCrashInfo('Crash 500 Index')).toEqual({ kind: 'crash', ticks: 500 });
    expect(det('deriv_boom_crash').venues).toEqual(['deriv']);
  });

  it('Rise/Fall 1-minute signals are risk-flagged and carry the no-edge note', () => {
    expect(det('deriv_rise_fall_1m').risk).toBe('elevated');
    const b = legs(T0, M, 100, [[100, 20], [98, 10], [99, 4]], 0.02);
    const t = trig(walkAll('deriv_rise_fall_1m', b, { tfMs: M, venue: 'deriv', symbol: 'R_10' }));
    expect(t.length).toBeGreaterThan(0);
    for (const s of t) expect(s.reasons).toContain('RNG-driven synthetic, no proven edge');
    expect(walkAll('deriv_rise_fall_1m', b, { tfMs: 5 * M, venue: 'deriv', symbol: 'R_10' })).toEqual([]);
  });

  it('digit statistics: uniform digits pass, a biased digit fails the chi-square', () => {
    const u = lastDigitStats(Array.from({ length: 1000 }, (_, i) => i / 100), 2);
    expect(u.counts.every((c) => c === 100)).toBe(true);
    expect(u.chi2).toBe(0);
    expect(u.pValue).toBeGreaterThan(0.9);
    const bad = lastDigitStats(Array.from({ length: 1000 }, (_, i) => (i % 2 ? 1.07 : i / 100)), 2);
    expect(bad.chi2).toBeGreaterThan(100);
    expect(bad.pValue).toBeLessThan(0.001);
  });
});

// ── LIST C: social-media detectors ──────────────────────────────────────────────────────────────────────

/** Completed HTF candles (bucket fully closed by the end of the last LTF bar). */
function aggHtf(bars: SBar[], ltf: number, htf: number): SBar[] {
  const out: SBar[] = [];
  const end = bars[bars.length - 1].t + ltf;
  for (const b of bars) {
    const k = Math.floor(b.t / htf) * htf;
    const cur = out[out.length - 1];
    if (!cur || cur.t !== k) out.push({ t: k, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v });
    else { cur.h = Math.max(cur.h, b.h); cur.l = Math.min(cur.l, b.l); cur.c = b.c; cur.v += b.v; }
  }
  return out.filter((x) => x.t + htf <= end);
}

describe('social-media detectors (LIST C)', () => {
  it('contract holds with a peer market, HTF candles and a gold symbol; and no look-ahead', () => {
    const bars = walk(1500, Date.UTC(2026, 2, 9), 5 * M, 41, true);
    const peer = walk(1500, Date.UTC(2026, 2, 9), 5 * M, 42, true);
    const soc = STRUCTURE_DETECTORS.filter((d) => d.family === 'Social media');
    expect(soc.length).toBeGreaterThanOrEqual(24);
    let total = 0;
    for (const d of soc) {
      for (let i = d.minBars; i <= bars.length; i += 7) {
        const b = bars.slice(0, i);
        const cx = { tfMs: 5 * M, tz: 'America/New_York', symbol: 'XAUUSD', venue: d.venues?.[0] ?? 'binance', peer: { symbol: 'PEER', bars: peer.slice(0, i) }, htf: { tfMs: H, bars: aggHtf(b, 5 * M, H) } };
        const sigs = d.detect(mkCtx(b, cx), defaults(d));
        for (const s of sigs) { assertContract(s, b, d.id); total++; }
        if (i % 140 === 0) {
          const alt = [...b, ...walk(50, nextT(b, 5 * M), 5 * M, i, true)];
          expect(d.detect(mkCtx(alt.slice(0, i), cx), defaults(d))).toEqual(sigs);
        }
      }
    }
    expect(total).toBeGreaterThan(0);
  });

  const smtPair = () => {
    const main = legs(T0, 5 * M, 100, [[100, 20], [104, 6], [101, 6], [105, 6], [102, 6]]);
    const peer = legs(T0, 5 * M, 200, [[200, 20], [208, 6], [202, 6], [206, 6], [203, 6]]);
    return { main, peer };
  };

  it('SMT divergence: main makes a higher high, the peer a lower high → short on confirmation; silent without a peer', () => {
    const { main, peer } = smtPair();
    const t = trig(walkAll('soc_smt_divergence', main, { peer: { symbol: 'ES', bars: peer } }));
    expect(t.length).toBe(1);
    expect(t[0].dir).toBe('short');
    expect(t[0].stop).toBeGreaterThan(105.1);
    expect(t[0].reasons.join(' ')).toMatch(/ES failed to confirm/);
    expect(walkAll('soc_smt_divergence', main)).toEqual([]);
    const confirmed = legs(T0, 5 * M, 200, [[200, 20], [208, 6], [202, 6], [210, 6], [203, 6]]);
    expect(trig(walkAll('soc_smt_divergence', main, { peer: { symbol: 'ES', bars: confirmed } }))).toEqual([]);
  });

  const crtDays = () => {
    const b: SBar[] = [];
    for (let k = 0; k < 96; k++) {
      const o = 100 + Math.sin(k / 6), c = 100 + Math.sin((k + 1) / 6);
      b.push({ t: Date.UTC(2026, 2, 9) + k * 15 * M, o, h: Math.max(o, c) + 0.05, l: Math.min(o, c) - 0.05, c, v: 100 });
    }
    b.push({ t: Date.UTC(2026, 2, 10), o: 100.5, h: 100.7, l: 100.3, c: 100.6, v: 100 });
    add(b, 15 * M, 100.6, 101.5, 100.5, 101.3);
    return b;
  };

  it('CRT: prior-day range candle swept above, close back inside → short targeting the opposite end', () => {
    const b = crtDays();
    expect(trig(run('soc_crt', b, { tfMs: 15 * M }))).toEqual([]);
    add(b, 15 * M, 101.3, 101.4, 100.6, 100.7);
    const t = trig(run('soc_crt', b, { tfMs: 15 * M }), 'short');
    expect(t.length).toBe(1);
    expect(t[0].stop).toBeGreaterThan(101.5);
    expect(t[0].targets[1]).toBeCloseTo(98.95, 1);
  });

  it('CRT uses the last closed ctx.htf candle when provided', () => {
    const b = legs(T0, 5 * M, 100, [[100, 30], [101, 6], [100.2, 6]]);
    add(b, 5 * M, 100.2, 100.3, 99.6, 99.7);
    add(b, 5 * M, 99.7, 100.4, 99.65, 100.3);
    const htf = aggHtf(b, 5 * M, H);
    const r = htf[htf.length - 1];
    const t = trig(run('soc_crt', b, { htf: { tfMs: H, bars: htf } }), 'long');
    expect(t.length).toBe(1);
    expect(t[0].id).toBe(`soc_crt:long:${r.t}`);
    expect(t[0].targets.some((x) => Math.abs(x - r.h) < 1e-6)).toBe(true);
  });

  it('session raid: London raids the Tokyo range and reverses (GMT in March, BST in July)', () => {
    const day = (date: number, raidMin: number) => {
      const bars: SBar[] = [];
      for (let m = 0; m < 12 * 60; m += 5) {
        const t = date + m * M;
        let o = 100 + 0.5 * Math.sin(m / 30), c = 100 + 0.5 * Math.sin((m + 5) / 30);
        if (m >= 360) { o = 100; c = 100.05; }
        if (m === raidMin) { bars.push({ t, o: 100.3, h: 101.0, l: 100.2, c: 100.9, v: 100 }); continue; }
        if (m === raidMin + 5) { bars.push({ t, o: 100.9, h: 100.95, l: 100.0, c: 100.1, v: 100 }); continue; }
        bars.push({ t, o, h: Math.max(o, c) + 0.1, l: Math.min(o, c) - 0.1, c, v: 100 });
      }
      return trig(walkAll('soc_session_raid', bars, { tfMs: 5 * M }, {}, 60));
    };
    const a = day(Date.UTC(2026, 2, 10), 450); // 07:30 GMT
    expect(a.length).toBe(1);
    expect(a[0].dir).toBe('short');
    expect(a[0].stop).toBeGreaterThan(101.0);
    expect(day(Date.UTC(2026, 2, 10), 390).length).toBe(0); // 06:30 GMT: before London 07:00
    expect(day(Date.UTC(2026, 6, 7), 390).length).toBe(1); // 06:30 UTC = 07:30 BST
  });

  it('gold presets only apply to gold symbols and always carry a 3-target ladder', () => {
    const londonGold = () => {
      const bars: SBar[] = [];
      for (let m = 0; m < 12 * 60; m += 5) {
        const t = Date.UTC(2026, 2, 10) + m * M;
        if (m === 490) { bars.push({ t, o: 100.3, h: 101.6, l: 100.2, c: 101.5, v: 100 }); continue; }
        let o = 100 + 0.5 * Math.sin(m / 30), c = 100 + 0.5 * Math.sin((m + 5) / 30);
        if (m >= 360) { o = 100; c = 100.05; }
        if (m > 490) { o = 101.5; c = 101.55; }
        bars.push({ t, o, h: Math.max(o, c) + 0.1, l: Math.min(o, c) - 0.1, c, v: 100 });
      }
      return bars;
    };
    const t = trig(walkAll('soc_gold_asia_breakout', londonGold(), { symbol: 'xyz:GOLD' }, {}, 60));
    expect(t.length).toBe(1);
    expect(t[0].targets.length).toBeGreaterThanOrEqual(3);
    expect(walkAll('soc_gold_asia_breakout', londonGold(), { symbol: 'EURUSD' }, {}, 60)).toEqual([]);
    const sc = STRUCTURE_DETECTORS.find((d) => d.id === 'soc_gold_ny_scalp')!;
    const bars = walk(2000, Date.UTC(2026, 2, 9), M, 77);
    let n = 0;
    for (let i = 200; i <= bars.length; i += 2) for (const s of trig(sc.detect(mkCtx(bars.slice(0, i), { tfMs: M, symbol: 'XAUUSD' }), defaults(sc)))) { expect(s.targets.length).toBe(3); n++; }
    expect(n).toBeGreaterThan(0);
  });

  it('short the deviation: SFP above a 50-bar range high, close back inside', () => {
    const pts: Array<[number, number]> = [];
    for (let k = 0; k < 6; k++) pts.push([100, 5], [104, 5]);
    const b = legs(T0, 15 * M, 102, pts);
    b.push(...legs(nextT(b, 15 * M), 15 * M, 104, [[103, 3]]));
    add(b, 15 * M, 103, 104.8, 102.9, 104.6);
    expect(trig(run('soc_short_deviation', b, { tfMs: 15 * M }))).toEqual([]);
    add(b, 15 * M, 104.6, 104.7, 103.2, 103.4);
    const t = trig(run('soc_short_deviation', b, { tfMs: 15 * M }), 'short');
    expect(t.length).toBe(1);
    expect(t[0].stop).toBeGreaterThan(104.8);
    expect(t[0].targets[t[0].targets.length - 1]).toBeLessThan(100.5);
  });

  it('golden pocket: rejection inside 0.618–0.65 triggers with three targets', () => {
    const b = legs(T0, 15 * M, 100, [[100, 40], [99, 3], [110, 15], [104, 6]]);
    // leg 98.9 → 110.1 (11.2): pocket 102.82–103.18
    add(b, 15 * M, 104, 104.2, 103.0, 104.1);
    const t = trig(run('soc_golden_pocket', b, { tfMs: 15 * M }), 'long');
    expect(t.length).toBe(1);
    expect(t[0].targets.length).toBeGreaterThanOrEqual(3);
    expect(t[0].stop).toBeLessThan(110.1 - 0.786 * 11.2);
  });

  it('engulfing-at-key-level is silent away from levels', () => {
    const b = legs(T0, 5 * M, 100, [[100, 60]], 0.3);
    add(b, 5 * M, 100.2, 100.3, 99.9, 99.95);
    add(b, 5 * M, 99.9, 100.9, 99.85, 100.8);
    expect(run('soc_engulfing_key_level', b)).toEqual([]);
  });
});
