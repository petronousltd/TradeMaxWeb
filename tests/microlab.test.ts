import { describe, expect, it } from 'vitest';
import { alertLevel, bvcBuyShare, dailySigma, profileLevels, sessionLevels, fingerprint, horizonOutlook, marketState, eigRegime, expandingCdf, flowByTier, minTrl, ML_DEFAULTS, momentumVote, psr, riskStats, runLab, tCdf, tickRule, volumeBuckets, vpinSeries, type MlBar, type Print } from '../src/stats/microlab';

const bar = (t: number, c: number, v: number, buy?: number): MlBar => ({ t, o: c, h: c, l: c, c, v, buy });

describe('Microstructure Lab', () => {
  it('tick rule carries the last label on unchanged prices', () => {
    expect(tickRule([10, 11, 11, 10, 10, 12])).toEqual([1, 1, 1, -1, -1, 1]);
  });

  it('BVC: flat price = half buys; +1σ = Φ(1); Student-t is fatter', () => {
    expect(bvcBuyShare(0, 1)).toBeCloseTo(0.5, 6);
    expect(bvcBuyShare(1, 1)).toBeCloseTo(0.841345, 5);
    expect(tCdf(2, 4)).toBeCloseTo(0.941942, 5);
    expect(tCdf(-1, 10)).toBeCloseTo(0.170447, 5);
    expect(bvcBuyShare(2, 1, { bvcDist: 't', tDf: 4 })).toBeCloseTo(0.941942, 5);
  });

  it('VPIN matches a hand-computed 3-bucket example (overflow split across buckets)', () => {
    // V = 10. Bar 1: 10 all buys → bucket 1 (B 10, S 0). Bar 2: 15 with 1/3 buys → bucket 2 (B 3.33, S 6.67) and 5 into
    // bucket 3 (B 1.67, S 3.33). Bar 3: 5 all sells → bucket 3 (B 1.67, S 8.33).
    const b = volumeBuckets([bar(1, 100, 10, 10), bar(2, 99, 15, 5), bar(3, 98, 5, 0)], 10);
    expect(b.length).toBe(3);
    expect(b[1].vBuy).toBeCloseTo(10 / 3, 9);
    expect(b[2].vBuy).toBeCloseTo(5 / 3, 9);
    expect(b[2].vSell).toBeCloseTo(25 / 3, 9);
    // |S−B|: 10, 10/3, 20/3 → Σ = 20 → VPIN = 20 / (3·10) = 0.6667
    expect(vpinSeries(b, 3)[2]).toBeCloseTo(2 / 3, 9);
    expect(vpinSeries(b, 3)[1]).toBeNaN();
  });

  it('VPIN CDF uses only the past, and the alert levels are 0.80 / 0.90 / 0.95', () => {
    const x = Array.from({ length: 30 }, (_, i) => i);
    const c = expandingCdf(x, 20);
    expect(c[19]).toBeNaN();
    expect(c[25]).toBe(1); // a new high ranks above everything seen before
    expect(expandingCdf([...x, 5], 20).at(-1)).toBeCloseTo(6 / 30, 9);
    expect([alertLevel(0.5), alertLevel(0.85), alertLevel(0.92), alertLevel(0.97)]).toEqual([0, 1, 2, 3]);
  });

  it('PSR and MinTRL match the closed forms', () => {
    // SR 0.1 per period, n 100, normal returns: penalty 1.005 → z = 0.1·√99/√1.005
    expect(psr(0.1, 100, 0, 3)).toBeCloseTo(0.83949, 4);
    expect(minTrl(0.1, 0, 3)).toBeCloseTo(1 + 1.005 * (1.6448536 / 0.1) ** 2, 3);
    // Negative skew and fat tails lower PSR and lengthen MinTRL.
    expect(psr(0.1, 100, -1, 6)).toBeLessThan(psr(0.1, 100, 0, 3));
    expect(minTrl(0.1, -1, 6)).toBeGreaterThan(minTrl(0.1, 0, 3));
    expect(minTrl(0, 0, 3)).toBe(Infinity);
  });

  it('VAR eigenvalues classify stable / steady / explosive', () => {
    expect(eigRegime([[0.5, 0.1], [0.1, 0.4]]).regime).toBe('stable');
    expect(eigRegime([[1, 0], [0, 0.3]]).regime).toBe('steady');
    expect(eigRegime([[1.2, 0.1], [0, 0.5]]).regime).toBe('explosive');
    expect(eigRegime([[0, -1.2], [1.2, 0]]).rho).toBeCloseTo(1.2, 9); // complex pair: modulus √det
  });

  it('risk: historical VaR, Kelly cap, Cornish-Fisher widens VaR for negative skew', () => {
    const r = Array.from({ length: 100 }, (_, i) => (i - 49.5) / 1000);
    const k = riskStats(r)!;
    expect(k.var95.hist).toBeCloseTo(0.0455, 4); // 5th smallest of −0.0495 … step 0.001
    const skewed = [...Array.from({ length: 95 }, () => 0.01), ...Array.from({ length: 5 }, () => -0.1)];
    const s = riskStats(skewed)!;
    expect(s.var95.cf).toBeGreaterThan(s.var95.param);
    expect(Math.abs(s.kellyCapped)).toBeLessThanOrEqual(ML_DEFAULTS.kellyCap);
  });

  it('flow by tier: big prints are institutional, their net side is reported apart from retail', () => {
    const ps: Print[] = [];
    for (let i = 0; i < 90; i++) ps.push({ ts: i, side: i % 3 ? 'sell' : 'buy', size: 1 + (i % 3), price: 100 });
    for (let i = 0; i < 10; i++) ps.push({ ts: 100 + i, side: 'buy', size: 50, price: 101, levels: 3 });
    const f = flowByTier(ps)!;
    const inst = f.tiers.find((t) => t.tier === 'institutional')!;
    expect(inst.buy).toBe(500);
    expect(inst.sell).toBe(0);
    expect(inst.sweeps).toBe(10);
    const retail = f.tiers.find((t) => t.tier === 'retail')!;
    expect(retail.net).toBeLessThan(0);
  });

  it('fingerprint: a sliced buy metaorder reads as an institution; coin-flip flow does not', () => {
    const meta: Print[] = Array.from({ length: 400 }, (_, i) => ({ ts: i * 37, side: Math.floor(i / 20) % 5 === 4 ? 'sell' : 'buy', size: 3.17 + (i % 7) * 0.31, price: 100 + i * 0.01 }));
    const fm = fingerprint(meta)!;
    expect(fm.persistence).toBeGreaterThan(0.1);
    expect(fm.reads[0][1]).toBe('inst');
    expect(fm.reads[0][0]).toMatch(/buy side/);
    let s2 = 11;
    const rnd = () => (s2 = (s2 * 16807) % 2147483647) / 2147483647;
    const noise: Print[] = Array.from({ length: 400 }, (_, i) => ({ ts: i * 500, side: rnd() < 0.5 ? 'buy' : 'sell', size: 1 + Math.round(rnd() * 4), price: 100 }));
    const fn = fingerprint(noise)!;
    expect(Math.abs(fn.persistence)).toBeLessThan(0.1);
    expect(fn.reads.some(([, t]) => t === 'inst')).toBe(false);
  });

  it('market state: rally, sell-off, range, breakout and squeeze are told apart', () => {
    let s3 = 5;
    const rnd = () => (s3 = (s3 * 16807) % 2147483647) / 2147483647 - 0.5;
    const ms = (c: number[]) => marketState(c, c.map((x) => x * 1.0005), c.map((x) => x * 0.9995), 100)!;
    const up = Array.from({ length: 200 }, (_, i) => 100 * Math.exp(i * 0.002 + rnd() * 0.002));
    expect(ms(up).kind).toBe('rally');
    expect(ms(up.map((x) => 1e4 / x)).kind).toBe('selloff');
    const range = Array.from({ length: 200 }, (_, i) => 100 + Math.sin(i / 6) * 1 + rnd() * 0.3);
    const r = ms(range);
    expect(r.kind).toBe('range');
    expect(r.hi).toBeGreaterThan(100.8);
    const brk = [...range.slice(0, 190), ...Array.from({ length: 10 }, (_, i) => 101.5 + i * 0.4 + rnd())];
    expect(ms(brk).kind).toBe('breakoutUp');
    const sq = [...range.slice(0, 170), ...Array.from({ length: 30 }, () => 100 + rnd() * 0.02)];
    expect(ms(sq).kind).toBe('squeeze');
    expect(marketState([1, 2, 3], [1, 2, 3], [1, 2, 3], 100)).toBeUndefined();
  });

  it('horizon outlook: weighted lean, agreement, confidence cap and volatility range', () => {
    const e = (vote: number, w = 1) => ({ name: 'x', vote, w, note: '' });
    const rows = horizonOutlook({ now: [e(1), e(1), e(0.5, 2)], day: [e(1), e(-1)], week: [], month: [e(3, 0.5)], year: [e(-0.5, 4)] }, 100, 0.01, 0.002, { day: 1, week: 5, month: 21, year: 252 });
    const [now, day, week, month, year] = rows;
    expect(now.lean).toBeCloseTo(0.75, 10);
    expect(now.side).toBe('Bullish');
    expect(now.agreement).toBe(1);
    expect(now.confidence).toBeCloseTo(1, 10);
    expect(day.side).toBe('Neutral');
    expect(day.agreement).toBe(0);
    expect(week.evidence).toHaveLength(0);
    expect(week.confidence).toBe(0);
    expect(month.evidence[0].vote).toBe(1); // clipped
    expect(month.confidence).toBeLessThanOrEqual(0.5); // under 2 units of evidence
    expect(year.side).toBe('Bearish');
    // Range: σ√days in log terms around the spot.
    expect(week.range!.hi1).toBeCloseTo(100 * Math.exp(0.01 * Math.sqrt(5)), 10);
    expect(now.range!.lo1).toBeCloseTo(100 * Math.exp(-0.002), 10);
    expect(dailySigma([1, 2, 3])).toBeNaN();
    const c = Array.from({ length: 61 }, (_, i) => 100 * Math.exp(0.01 * (i % 2 ? 1 : -1)));
    expect(dailySigma(c)).toBeCloseTo(0.02 * Math.sqrt(60 / 59), 6);
  });

  it('session levels: VWAP, POC and a 70 % value area around it', () => {
    // 100 bars at 1.10 (heavy) and 20 bars at 1.20 (light): VWAP between, POC at the heavy price.
    const day = Date.UTC(2026, 0, 6);
    const mk = (i: number, p: number, v: number) => ({ t: day + i * 60_000, o: p, h: p, l: p, c: p, v });
    const bars = [...Array.from({ length: 100 }, (_, i) => mk(i, 1.1, 10)), ...Array.from({ length: 20 }, (_, i) => mk(100 + i, 1.2, 10))];
    const l = profileLevels(bars)!;
    expect(l.vwap).toBeCloseTo((1.1 * 1000 + 1.2 * 200) / 1200, 10);
    expect(Math.abs(l.poc - 1.1)).toBeLessThan(0.001);
    expect(l.val).toBeCloseTo(1.1, 6);
    expect(l.vah).toBeLessThan(1.11); // 83 % of the volume sits at 1.10: the value area never reaches 1.20
    expect(l.sd).toBeGreaterThan(0);
    // Prior session skips an empty weekend day.
    const fri = bars.map((b) => ({ ...b, t: b.t - 3 * 86_400_000 }));
    const s2 = sessionLevels([...fri, ...bars]);
    expect(s2.today!.day).toBe(day);
    expect(s2.prev!.day).toBe(day - 3 * 86_400_000);
    expect(profileLevels(bars.slice(0, 5))).toBeUndefined();
  });

  it('momentum vote counts the signs of the 1/3/6/12-month returns', () => {
    const up = Array.from({ length: 300 }, (_, i) => 100 + i);
    expect(momentumVote(up).vote).toBe(4);
    expect(momentumVote(up.slice(0, 100)).n).toBe(2);
  });

  it('runs end to end and gives a decision with no look-ahead weights', () => {
    let p = 100;
    let s = 7;
    const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647 - 0.5;
    const bars: MlBar[] = [];
    for (let i = 0; i < 6000; i++) {
      const c = p + rnd() * 0.4;
      bars.push({ t: Date.UTC(2026, 0, 1) + i * 60_000, o: p, h: Math.max(p, c) + 0.05, l: Math.min(p, c) - 0.05, c, v: 50 + Math.abs(rnd()) * 200 });
      p = c;
    }
    const r = runLab(bars, []);
    expect(r.buckets.length).toBeGreaterThan(150);
    expect(r.method).toBe('bvc');
    expect(r.decision).toBeDefined();
    expect(['LONG', 'SHORT', 'FLAT']).toContain(r.decision!.side);
    expect(r.models.every((m) => m.w === 0 || m.psr >= 0.5)).toBe(true);
    expect(r.states.at(-1)!.cdf).toBeGreaterThanOrEqual(0);
    expect(runLab(bars.map((b) => ({ ...b, v: 0 }))).notes[0]).toMatch(/no traded volume/);
    // A strong daily downtrend is a bias filter only: the momentum model never gets a weight from intraday drift.
    const down = Array.from({ length: 300 }, (_, i) => 200 - i * 0.3);
    const rd = runLab(bars, down);
    expect(rd.momentum.vote).toBe(-4);
    expect(rd.models.find((m) => m.id === 'momentum')!.w).toBe(0);
  });
});
