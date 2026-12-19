import { describe, expect, it } from 'vitest';
import { aggregate, bucketStart, EBP_DEFAULTS, ebpDir, ebpLevel, ebpMonteCarlo, ebpPointValue, nyHour, pinDir, propMaths, replayChallenge, runEbpSuite, type EbpBar } from '../src/indicators/ebpSuite';

const M = 60_000;
const H = 60 * M;
const T0 = Date.UTC(2026, 5, 2, 13, 0); // a Tuesday, 09:00 New York (EDT)
const bar = (i: number, o: number, h: number, l: number, c: number, tf = 30 * M): EbpBar => ({ t: T0 + i * tf, o, h, l, c });

describe('EBP Suite — M1 detection and Fib (pack §9)', () => {
  it('bearish, none, none; bullish mirror', () => {
    const prior = bar(0, 100, 110, 98, 108);
    expect(ebpDir([prior, bar(1, 108, 112, 96, 99)], 1)).toBe(-1);
    // Not bearish (101 > the prior open 100). The pack says 'none', but this outside bar also sweeps the prior low and
    // closes above the prior open, so by the notes' bullish rule it IS a bullish EBP.
    expect(ebpDir([prior, bar(1, 108, 112, 96, 101)], 1)).toBe(1);
    expect(ebpDir([prior, bar(1, 108, 109, 96, 99)], 1)).toBe(0);
    expect(ebpDir([bar(0, 100, 102, 90, 92), bar(1, 92, 101.5, 88, 101)], 1)).toBe(1);
  });
  it('Fib from the target side', () => {
    expect([0.25, 0.5, 0.75].map((f) => ebpLevel(-1, 112, 96, f))).toEqual([100, 104, 108]);
    expect(ebpLevel(1, 112, 96, 0)).toBe(112);
  });
});

describe('Prop maths', () => {
  it('full 6% DD: 10% → 1.67R (1.7 rounded), 5% → 0.83R (0.9)', () => {
    const base = { ...EBP_DEFAULTS, riskMode: 'full' as const, maxDDPct: 6 };
    expect(propMaths({ ...base, profitTargetPct: 10, propRound: false }).propR).toBeCloseTo(1.6667, 3);
    expect(propMaths({ ...base, profitTargetPct: 10, propRound: true }).propR).toBe(1.7);
    expect(propMaths({ ...base, profitTargetPct: 5, propRound: false }).propR).toBeCloseTo(0.8333, 3);
    expect(propMaths({ ...base, profitTargetPct: 5, propRound: true }).propR).toBe(0.9);
  });
  it('video check: stop 85.75 → 1.7R ≈ 146 pts, 0.9R ≈ 77.5 pts', () => {
    expect(85.75 * 1.7).toBeCloseTo(145.8, 1);
    expect(85.75 * 0.9).toBeCloseTo(77.2, 1);
  });
  it('point values', () => {
    expect(ebpPointValue('NQH7')).toBe(20);
    expect(ebpPointValue('MNQZ6')).toBe(2);
    expect(ebpPointValue('ESZ6')).toBe(50);
    expect(ebpPointValue('MESZ6')).toBe(5);
    expect(ebpPointValue('NDX-USD-PERP')).toBe(1);
  });
  it('challenge: $10k, full-DD risk, +1.67R passes, −1R fails', () => {
    const p = { accountSize: 10_000, profitTargetPct: 10, maxDDPct: 6, ddType: 'static' as const };
    expect(replayChallenge([10 / 6], 6, p).state).toBe('PASSED');
    expect(replayChallenge([-1], 6, p).state).toBe('FAILED');
    const mc = ebpMonteCarlo([10 / 6, -1, 10 / 6, 10 / 6], 6, p, 4000);
    expect(mc.passRate).toBeGreaterThan(70);
    expect(mc.passRate).toBeLessThan(80); // one-trade win rate 75%
  });
});

/** M5 on a 30m chart: prior, the bearish EBP, then the next candle(s). */
function m5Run(next: EbpBar[], extra: Partial<typeof EBP_DEFAULTS> = {}) {
  const bars = [bar(0, 100, 110, 98, 108), bar(1, 108, 112, 96, 99), ...next];
  return runEbpSuite({ bars, barMs: 30 * M, symbol: 'NQH7' }, { m3: false, m4: false, m5Loc: 'off', costs: false, side: 'bear', ...extra }).setups.filter((s) => s.model === 'M5');
}

describe('M5 intraday prop', () => {
  it('default stop: a few points past the swept (prior) candle high — 110 + 2 = 112 (notes; video ≈ Fib 0.8)', () => {
    const fill = [bar(2, 99, 104.5, 98, 103), bar(3, 103, 103, 80, 81)];
    const s = m5Run(fill)[0];
    expect(s.stop).toBe(112);
    expect(s.target).toBeCloseTo(104 - 1.7 * 8, 6);
    expect(s.levels[3]).toBe(108); // the stop sits between Fib 0.75 and 1, as on the video
  });
  it('pack test (stop above the EBP high): entry 104, stop 114, 10% → TP 87.33 exact / 87 rounded; 5% → 95.67 / 95', () => {
    const fill = [bar(2, 99, 104.5, 98, 103), bar(3, 103, 103, 80, 81)];
    const m5Run2 = (n: EbpBar[], e: Partial<typeof EBP_DEFAULTS> = {}) => m5Run(n, { m5SlRef: 'ebp', ...e });
    const exact = m5Run2(fill, { propRound: false })[0];
    expect(exact.entry).toBe(104);
    expect(exact.stop).toBe(114);
    expect(exact.target).toBeCloseTo(87.333, 2);
    expect(m5Run2(fill)[0].target).toBeCloseTo(87, 6);
    expect(m5Run2(fill, { profitTargetPct: 5, propRound: false })[0].target).toBeCloseTo(95.667, 2);
    expect(m5Run2(fill, { profitTargetPct: 5 })[0].target).toBeCloseTo(95, 6);
    const w = m5Run2(fill)[0];
    expect(w.status).toBe('win');
    expect(w.r).toBeCloseTo(1.7, 6);
  });
  it('no fill: the next candle only reaches 103.5 → no trade', () => {
    const s = m5Run([bar(2, 99, 103.5, 95, 96), bar(3, 96, 110, 95, 109)])[0];
    expect(s.status).toBe('nofill');
  });
  it('PO3: a short only after price traded above the next open', () => {
    const s = m5Run([bar(2, 101, 101, 95, 95.5)], { m5Po3: true })[0];
    expect(s.tPo3).toBeUndefined();
    expect(s.tFill).toBeUndefined();
    const s2 = m5Run([bar(2, 101, 105, 100, 102), bar(3, 102, 102, 80, 81)], { m5Po3: true })[0];
    expect(s2.tPo3).toBeDefined();
    expect(s2.tFill).toBeDefined();
  });
  it('sizing: qty = risk cash ÷ (stop distance × point value)', () => {
    const s = m5Run([bar(2, 99, 104.5, 98, 103)])[0];
    expect(s.riskCash).toBe(600);
    expect(s.qty).toBeCloseTo(600 / (8 * 20), 9);
  });
  it('the location filter (on by default) skips an EBP away from any key level', () => {
    const bars = [bar(0, 100, 110, 98, 108), bar(1, 108, 112, 96, 99), bar(2, 99, 104.5, 98, 103)];
    const s = runEbpSuite({ bars, barMs: 30 * M }, { m3: false, m4: false }).setups[0];
    expect(s.status).toBe('skipped');
    expect(s.why).toBe('not at a key level');
  });
});

describe('M5 liquidity: session highs / lows', () => {
  it('an EBP that sweeps the London high and closes back below it is at a key level', () => {
    // 30m candles from 02:00 NY (06:00 UTC, June): London 02:00–07:00 high 120, then the EBP at 09:30 NY sweeps it.
    const t0 = Date.UTC(2026, 5, 2, 6, 0);
    const bars: EbpBar[] = [];
    for (let k = 0; k < 10; k++) bars.push({ t: t0 + k * 30 * M, o: 110, h: k === 3 ? 120 : 112, l: 108, c: 111 });
    for (let k = 10; k < 15; k++) bars.push({ t: t0 + k * 30 * M, o: 111, h: 115, l: 109, c: 114 });
    bars.push({ t: t0 + 15 * 30 * M, o: 114, h: 122, l: 108, c: 110 }); // sweeps 120 (and the prior 115), closes < prior open 111
    const s = runEbpSuite({ bars, barMs: 30 * M }, { m3: false, m4: false, side: 'bear', pivotLen: 40 }).setups.find((x) => x.model === 'M5' && x.t === bars[15].t)!;
    expect(s.location).toBe('liquidity');
    expect(s.locLabel).toBe('London high');
  });
});

describe('M3 H4', () => {
  it('pin bar: takes out the prior low, closes inside the prior range', () => {
    expect(pinDir([bar(0, 105, 110, 100, 102, 4 * H), bar(1, 102, 106, 98, 104, 4 * H)], 1)).toBe(1);
    expect(pinDir([bar(0, 105, 110, 100, 102, 4 * H), bar(1, 102, 111, 98, 104, 4 * H)], 1)).toBe(0);
  });
  it('NY 4H buckets start at 02 · 06 · 10 · 14 · 18 · 22 (summer and winter)', () => {
    expect(nyHour(bucketStart(Date.UTC(2026, 5, 2, 11, 30), 4 * H))).toBe(6);
    expect(nyHour(bucketStart(Date.UTC(2026, 0, 13, 12, 30), 4 * H))).toBe(6);
  });
  it('entry 0.5 = 104, stop past 0.75 = 110, 2R target 92 in the AM window', () => {
    const t02 = Date.UTC(2026, 5, 2, 2, 0); // 22:00 EDT the day before; EBP = the 02:00 candle, next = 06:00 (AM)
    const b4 = (k: number, o: number, h: number, l: number, c: number): EbpBar => ({ t: t02 + k * 4 * H, o, h, l, c });
    const bars = [b4(0, 100, 110, 98, 108), b4(1, 108, 112, 96, 99), b4(2, 99, 104.5, 98, 103), b4(3, 103, 103, 85, 86)];
    const r = runEbpSuite({ bars, barMs: 4 * H, symbol: 'ESZ6' }, { m4: false, m5: false, costs: false, m3Po3: false });
    const s = r.setups.find((x) => x.model === 'M3')!;
    expect(s.window).toBe('AM');
    expect(s.entry).toBe(104);
    expect(s.stop).toBe(110);
    expect(s.target).toBe(92);
    expect(s.status).toBe('win');
    expect(s.r).toBeCloseTo(2, 9);
  });
});

describe('M4 daily DOL', () => {
  it('bearish daily EBP 26,400 / 26,050: DOL 26,050, 0.5 = 26,225, 0.75 = 26,312.5', () => {
    expect(ebpLevel(-1, 26400, 26050, 0)).toBe(26050);
    expect(ebpLevel(-1, 26400, 26050, 0.5)).toBe(26225);
    expect(ebpLevel(-1, 26400, 26050, 0.75)).toBe(26312.5);
  });
});

describe('aggregation and no lookahead', () => {
  it('closed buckets only', () => {
    const bs = Array.from({ length: 5 }, (_, i) => bar(i, 1, 2, 0.5, 1.5));
    expect(aggregate(bs, 30 * M, H).length).toBe(2);
  });
  it('a setup does not change when later bars are added', () => {
    let x = 20000;
    let s = 3;
    const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
    const bs: EbpBar[] = [];
    for (let i = 0; i < 1500; i++) {
      const o = x;
      x += (rnd() - 0.5) * 40;
      bs.push({ t: T0 + i * 5 * M, o, h: Math.max(o, x) + rnd() * 15, l: Math.min(o, x) - rnd() * 15, c: x });
    }
    const a = runEbpSuite({ bars: bs.slice(0, 1000), barMs: 5 * M }, {});
    const b = runEbpSuite({ bars: bs, barMs: 5 * M }, {});
    const done = a.setups.filter((q) => q.status === 'win' || q.status === 'loss' || q.status === 'nofill' || q.status === 'skipped');
    expect(done.length).toBeGreaterThan(3);
    for (const q of done) {
      const m = b.setups.find((z) => z.model === q.model && z.t === q.t && z.dir === q.dir);
      expect(m?.status).toBe(q.status);
      expect(m?.r).toBe(q.r);
    }
  });
});
