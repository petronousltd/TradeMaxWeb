import { describe, expect, it } from 'vitest';
import { adxSeries, CRTLOC_DEFAULTS, crtLocAlertJson, crtLocCandles, crtLocChecklist, crtLocStage, inCrtLocSession, isNyRangeCandle, runCrtLoc, ukHour, type CrtLocBar, type CrtLocParams } from '../src/indicators/crtLoc';
import { crtLocScanBars } from '../src/indicators/crtLocScan';

const M = 60_000;
const H = 60 * M;
const T0 = Date.UTC(2026, 0, 5); // a Monday, 00:00 UTC

/** A driftless random walk of 5m candles with 16 additive sub-steps each (real high / low paths). */
function walk(n: number, seed: number, t0 = T0, p0 = 1.12, step = 0.0001): CrtLocBar[] {
  let s = seed >>> 0;
  const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const out: CrtLocBar[] = [];
  let p = p0;
  for (let i = 0; i < n; i++) {
    const o = p;
    let h = p;
    let l = p;
    for (let k = 0; k < 16; k++) {
      p += (rnd() < 0.5 ? -1 : 1) * step;
      h = Math.max(h, p);
      l = Math.min(l, p);
    }
    out.push({ t: t0 + i * 5 * M, o, h, l, c: p });
  }
  return out;
}

/** Plain filters: any candle, no trend / mistakes — the bare three-candle model. */
const BARE: Partial<CrtLocParams> = { rangeMode: 'any', trendMode: 'off', chop: false, breakout: false, htfLevel: 'off', pip: 0.0001 };

interface Sc {
  crh: number;
  crl: number;
  /** Sweep extreme, the FVG's top / bottom (bearish: the gap between the 3rd and 5th sweep-hour bars), sweep close. */
  sw: number;
  gTop: number;
  gBot: number;
  close: number;
}
/** The pack's acceptance case (§8): CRH 1.1210 / CRL 1.1200, sweep 1.12105, FVG 1.12080–1.12090, close back inside. */
const PACK: Sc = { crh: 1.121, crl: 1.12, sw: 1.12105, gTop: 1.1209, gBot: 1.1208, close: 1.1206 };
/** Bar indices in a scenario: the sweep hour starts at 48, its FVG completes at 52; the fill comes at 61. */
const I_FVG = 52;
const I_FILL = 61;

/**
 * A bearish CRT on 5m bars (1H CRT): three flat hours, the range hour (bearish candle, H crh / L crl), the sweep hour (up
 * to `sw` at its 2nd bar, then a displacement leaving the FVG gBot–gTop, closing at `close`), then the retrace into the
 * FVG (fill at gBot) and the drop through 1:1 to below the CRL.
 */
function scenario(x: Partial<Sc> = {}): CrtLocBar[] {
  const s: Sc = { ...PACK, ...x };
  const rg = s.crh - s.crl;
  const m0 = (s.crh + s.crl) / 2;
  const e = rg * 0.1;
  const z = s.gBot - 0.2 * (s.gBot - m0);
  const tiny = rg * 0.02;
  const out: CrtLocBar[] = [];
  let t = T0;
  const b = (o: number, h: number, l: number, c: number) => {
    out.push({ t, o, h: Math.max(h, o, c), l: Math.min(l, o, c), c });
    t += 5 * M;
  };
  for (let k = 0; k < 12 * 3; k++) b(m0, m0 + e, m0 - e, m0);
  b(m0, s.crh, m0 - e, m0 + e / 2);
  for (let k = 0; k < 10; k++) b(m0, m0 + e, m0 - e, m0);
  b(m0, m0, s.crl, m0 - e / 2);
  // Sweep hour.
  b(m0 - e / 2, m0 + e / 2, m0 - e, m0);
  b(m0, s.sw, m0 - e / 2, s.gTop + tiny);
  b(s.gTop + tiny, s.gTop + tiny, s.gTop, s.gTop);
  b(s.gTop, s.gTop, z - tiny, z);
  b(z, s.gBot, z - tiny, z);
  for (let k = 0; k < 6; k++) b(z, z + tiny / 2, z - tiny, z);
  b(z, Math.max(z, s.close), Math.min(z - tiny, s.close), s.close);
  // Next hour: up into the FVG (fill at gBot), then down through the CRL.
  b(s.close, z + tiny, Math.min(s.close, z - tiny), z + tiny);
  b(z + tiny, s.gBot + tiny, z, z + 2 * tiny);
  b(z + 2 * tiny, z + 2 * tiny, m0 - 0.3 * rg, m0 - 0.3 * rg);
  b(m0 - 0.3 * rg, m0 - 0.3 * rg, s.crl + tiny, s.crl + tiny);
  b(s.crl + tiny, s.crl + tiny, s.crl - 2 * tiny, s.crl - tiny);
  for (let k = 0; k < 31; k++) b(s.crl - tiny, s.crl, s.crl - 2 * tiny, s.crl - tiny);
  return out;
}
/** Mirror prices around 1.1205 (a bullish copy of a bearish scenario). */
const mirror = (bars: CrtLocBar[]): CrtLocBar[] => bars.map((x) => ({ t: x.t, o: 2.241 - x.o, h: 2.241 - x.l, l: 2.241 - x.h, c: 2.241 - x.c }));

describe('CRT Model + Location (lessons): range → sweep → entry', () => {
  it('pack §8: swept the CRH and closed back inside → bearish CRT; a close above the CRH → invalid, no setup', () => {
    const r = runCrtLoc(scenario(), BARE);
    const S = r.setups.find((x) => x.dir === -1)!;
    expect(S).toBeDefined();
    expect(S.crh).toBeCloseTo(1.121, 10);
    expect(S.crl).toBeCloseTo(1.12, 10);
    expect(S.sweepPrice).toBeCloseTo(1.12105, 10);
    expect(S.status).toBe('traded');
    const bad = runCrtLoc(scenario({ close: 1.1212 }), BARE);
    expect(bad.setups.some((x) => x.dir === -1 && x.tRange === S.tRange)).toBe(false);
    expect(bad.invalids.some((x) => x.dir === -1 && x.tRange === S.tRange && x.close > x.crh)).toBe(true);
  });

  it('pack §8 (stop beyond the sweep, lesson 1): short at the FVG 1.12080, SL 1.12125 (sweep + 2 pips) → 1R = 4.5 pips, TP1 1.12035 (50 %), TP2 = CRL 1.12000', () => {
    const SW = { ...BARE, slMode: 'sweep' as const };
    const r = runCrtLoc(scenario(), SW);
    const T = r.trades[0];
    expect(T.dir).toBe(-1);
    expect(T.from).toBe('limit');
    expect(T.entry).toBeCloseTo(1.1208, 10);
    expect(T.sl).toBeCloseTo(1.12125, 10);
    expect(T.pips).toBeCloseTo(4.5, 6);
    expect(T.oneR).toBeCloseTo(1.12035, 10);
    expect(T.tp).toBeCloseTo(1.12, 10);
    expect(T.rr).toBeCloseTo(80 / 45, 6);
    expect(T.status).toBe('closed');
    expect(T.how).toBe('tp');
    expect(T.partialI).toBeDefined();
    // 50 % at 1R + 50 % at the CRL.
    expect(T.r!).toBeCloseTo(0.5 * 1 + 0.5 * (80 / 45), 6);
    // Without the partial: all at the CRL.
    const full = runCrtLoc(scenario(), { ...SW, partial: false }).trades[0];
    expect(full.r!).toBeCloseTo(80 / 45, 6);
  });

  it('lesson 2 default: sell limit at the start of the gap, stop above the gap (not too close: + buffer), target the CRL', () => {
    const T = runCrtLoc(scenario(), BARE).trades[0];
    expect(CRTLOC_DEFAULTS.slMode).toBe('fvg');
    expect(T.entry).toBeCloseTo(1.1208, 10);
    expect(T.sl).toBeCloseTo(1.1209 + 0.0002, 10);
    expect(T.tp).toBeCloseTo(1.12, 10);
    expect(T.rr).toBeCloseTo(80 / 30, 6);
    expect(T.status).toBe('closed');
    expect(T.how).toBe('tp');
  });

  it('lesson 2 at 4:40 (EUR/USD 5m): CRH 1.12245, CRL 1.12170, FVG 1.12240–1.12250 → entry 1.12240, stop 1.12262, ≈ 3.2R to the CRL', () => {
    const bars = scenario({ crh: 1.12245, crl: 1.1217, sw: 1.12252, gTop: 1.1225, gBot: 1.1224, close: 1.12235 });
    // Stop above the gap (1.12250) with a 1.2-pip buffer = 1.12262, as drawn.
    const T = runCrtLoc(bars, { ...BARE, slBufPips: 1.2 }).trades[0];
    expect(T.entry).toBeCloseTo(1.1224, 9);
    expect(T.sl).toBeCloseTo(1.12262, 9);
    expect(T.tp).toBeCloseTo(1.1217, 9);
    expect(T.rr).toBeCloseTo(70 / 22, 6);
    expect(T.rr).toBeGreaterThan(3.1);
  });

  it('bullish mirror: swept the CRL, closed back inside → long at the bullish FVG, target the CRH', () => {
    const r = runCrtLoc(mirror(scenario()), { ...BARE, slMode: 'sweep' });
    const S = r.setups.find((x) => x.dir === 1)!;
    expect(S.sweepPrice).toBeCloseTo(2.241 - 1.12105, 10);
    const T = S.trades[0];
    expect(T.entry).toBeCloseTo(2.241 - 1.1208, 10);
    expect(T.sl).toBeCloseTo(2.241 - 1.12125, 10);
    expect(T.tp).toBeCloseTo(2.241 - 1.12, 10);
    expect(T.r!).toBeCloseTo(0.5 + 0.5 * (80 / 45), 6);
  });

  it('waits for the sweep candle to close: nothing is known or armed before it (live mode starts earlier, marked unconfirmed)', () => {
    const bars = scenario();
    const r = runCrtLoc(bars, BARE);
    const S = r.setups.find((x) => x.dir === -1)!;
    const closeIdx = bars.findIndex((b) => b.t + 5 * M === S.tSweep + H);
    expect(S.iArm).toBe(closeIdx + 1);
    for (const T of S.trades) expect(T.iArm).toBeGreaterThanOrEqual(closeIdx);
    const live = runCrtLoc(bars, { ...BARE, waitClose: false });
    const L = live.setups.find((x) => x.dir === -1 && x.tRange === S.tRange)!;
    expect(L.live).toBe(true);
    expect(L.iArm).toBeLessThan(S.iArm);
    expect(L.confirmed).toBe(true);
    // Live, but the sweep candle then closes above the CRH: invalid, its order cancelled before any fill.
    const inv = runCrtLoc(scenario({ close: 1.1212 }), { ...BARE, waitClose: false });
    const X = inv.setups.find((x) => x.dir === -1 && x.tRange === S.tRange)!;
    expect(X.status).toBe('invalid');
    expect(X.confirmed).toBe(false);
    expect(X.note).toBe('sweep candle closed beyond the range');
    expect(X.trades.some((T) => T.status === 'pending')).toBe(false);
  });

  it('entry options: market on the sweep close, FVG stop, wick rejection', () => {
    const bars = scenario();
    const mk = runCrtLoc(bars, { ...BARE, entryMode: 'market', minRR: 0 }).trades[0];
    expect(mk.from).toBe('market');
    expect(mk.entry).toBeCloseTo(PACK.close, 10);
    expect(bars[mk.iArm].t + 5 * M).toBe(Math.floor(bars[mk.iArm].t / H) * H + H);
    const fv = runCrtLoc(bars, { ...BARE, slMode: 'fvg' }).trades[0];
    expect(fv.sl).toBeCloseTo(1.1209 + 0.0002, 10);
    const wk = runCrtLoc(walk(12 * 24 * 20, 5), { ...BARE, entryMode: 'wick' });
    expect(wk.trades.length).toBeGreaterThan(0);
    for (const T of wk.trades) {
      expect(T.from).toBe('market');
      expect(T.mode).toBe('wick');
    }
  });

  it('lesson 2 "too late" rule: half the range filled → no market entry, wait for the pullback into the FVG; a limit never reached before the target = missed', () => {
    // A drop past the middle (1.1205) inside the sweep candle after the extreme.
    const bars = scenario();
    bars[I_FVG + 1] = { ...bars[I_FVG + 1], l: 1.12045 };
    // The FVG limit is still placed (it waits for the pullback) and fills on the retrace.
    const S = runCrtLoc(bars, BARE).setups.find((x) => x.dir === -1)!;
    expect(S.trades.length).toBe(1);
    expect(S.trades[0].from).toBe('limit');
    expect(S.trades[0].entry).toBeCloseTo(1.1208, 10);
    // At market on the sweep close: too late.
    const mk = runCrtLoc(bars, { ...BARE, entryMode: 'market', minRR: 0 }).setups.find((x) => x.dir === -1)!;
    expect(mk.status).toBe('late');
    expect(mk.trades.length).toBe(0);
    expect(runCrtLoc(bars, { ...BARE, entryMode: 'market', minRR: 0, skipHalf: false }).setups.find((x) => x.dir === -1)!.trades.length).toBe(1);
    // A limit that is never filled before price reaches the CRL: missed (lesson 2, the tiny-FVG example).
    const b2 = scenario();
    b2[I_FILL] = { ...b2[I_FILL], h: 1.12078 };
    const m = runCrtLoc(b2, BARE).trades[0];
    expect(m.status).toBe('missed');
  });
});

describe('CRT Model + Location: higher timeframes, rules on a long series, honesty', () => {
  const bars = walk(12 * 24 * 60, 7);
  const r = runCrtLoc(bars, { pip: 0.0001 });
  const C = crtLocCandles(bars, H);

  it('CRT-TF candles are complete and used only from their close', () => {
    for (const c of C) {
      expect(c.t % H).toBe(0);
      expect(bars[c.k].t + 5 * M).toBe(c.t + H);
    }
    for (const S of r.setups) {
      expect(bars[S.iArm - 1].t + 5 * M).toBe(S.tSweep + H);
      expect(S.tKnown).toBe(S.tSweep + H);
    }
  });

  it('every setup is a real CRT: the next candle swept one end and closed back inside', () => {
    const byT = new Map(C.map((c, j) => [c.t, j]));
    expect(r.setups.length).toBeGreaterThan(20);
    for (const S of r.setups) {
      const j = byT.get(S.tSweep)!;
      const R = C[j - 1];
      const W = C[j];
      expect(R.t).toBe(S.tRange);
      expect(S.crh).toBe(R.h);
      expect(S.crl).toBe(R.l);
      if (S.dir === -1) expect(W.h > R.h && W.l >= R.l && W.c < R.h && W.c > R.l).toBe(true);
      else expect(W.l < R.l && W.h <= R.h && W.c > R.l && W.c < R.h).toBe(true);
    }
    for (const X of r.invalids) expect(X.close >= X.crh || X.close <= X.crl).toBe(true);
  });

  it('defaults: only at a point of interest, with the trend, on a counter-trend (pullback) range candle', () => {
    const ok = r.setups.filter((S) => S.status !== 'rejected');
    expect(ok.length).toBeGreaterThan(0);
    for (const S of ok) {
      expect(S.locs.length).toBeGreaterThanOrEqual(1);
      expect(S.trend).toBe(S.dir);
      // The range is a counter-trend candle: bullish (or doji) for a sell, bearish (or doji) for a buy.
      const R = C.find((c) => c.t === S.tRange)!;
      expect(S.dir === -1 ? R.c >= R.o : R.c <= R.o).toBe(true);
      if (S.sd) {
        expect(S.sd.reacts.length).toBeGreaterThanOrEqual(2);
        expect(S.sd.dir).toBe(S.dir);
        if (S.dir === -1) expect(S.sd.bot <= S.sweepPrice && S.sd.top >= S.crh).toBe(true);
        else expect(S.sd.top >= S.sweepPrice && S.sd.bot <= S.crl).toBe(true);
      }
      if (S.fib) {
        // The CRT forms at a pullback level: range near end ≤ 78.6 %, sweep ≥ 50 %, the impulse start not taken.
        const span = S.fib.hi - S.fib.lo;
        const near = S.dir === 1 ? (S.fib.hi - S.crh) / span : (S.crl - S.fib.lo) / span;
        const sw = S.dir === 1 ? (S.fib.hi - S.sweepPrice) / span : (S.sweepPrice - S.fib.lo) / span;
        expect(near).toBeLessThanOrEqual(0.786 + 1e-9);
        expect(sw).toBeGreaterThanOrEqual(0.5 - 1e-9);
        expect(sw).toBeLessThan(1);
      }
      if (S.level) {
        expect(S.level.touches).toBeGreaterThanOrEqual(3);
        expect(S.level.flip).toBe(true);
        expect(S.dir === -1 ? S.sweepClose < S.level.price && S.sweepPrice >= S.level.price : S.sweepClose > S.level.price && S.sweepPrice <= S.level.price).toBe(true);
      }
    }
    for (const S of r.setups.filter((x) => x.status === 'rejected')) expect(S.rejects.length).toBeGreaterThan(0);
    for (const T of r.trades) expect(r.setups[T.si].status).not.toBe('rejected');
    // Each location type occurs on a long series.
    const seen = new Set([...runCrtLoc(bars, { ...BARE, rangeMode: 'poi' }).setups, ...runCrtLoc(bars, { ...BARE, rangeMode: 'poi', trendMode: 'any', lvlTouches: 2, lvlFlip: false }).setups].flatMap((S) => S.locs));
    expect([...seen].sort()).toEqual(['level', 'pullback', 'sd']);
  });

  it('every trade follows the rules: FVG after the sweep, stop beyond the gap, target the opposite end, fills from the next bar', () => {
    const a = runCrtLoc(bars, { ...BARE });
    expect(a.trades.length).toBeGreaterThan(20);
    for (const T of a.trades) {
      const S = a.setups[T.si];
      const d = S.dir;
      expect(T.zone).toBeDefined();
      expect(T.zone!.i0).toBeGreaterThanOrEqual(S.extI);
      const g0 = bars[T.zone!.i0];
      const g2 = bars[T.zone!.i];
      if (d === -1) expect(g2.h).toBeLessThan(g0.l);
      else expect(g2.l).toBeGreaterThan(g0.h);
      expect(T.sl).toBeCloseTo((d === -1 ? T.zone!.top : T.zone!.bot) - d * 0.0002, 10);
      expect(T.tp).toBe(d === -1 ? S.crl : S.crh);
      if (T.from === 'limit') expect(T.entry).toBe(d === -1 ? T.zone!.bot : T.zone!.top);
      if (T.iFill !== undefined && T.from === 'limit') expect(T.iFill).toBeGreaterThan(T.iArm);
      if (T.status === 'closed') {
        expect(T.iExit!).toBeGreaterThanOrEqual(T.iFill!);
        if (T.how === 'sl') expect(T.r!).toBeCloseTo(-1, 9);
        if (T.how === 'be') expect(T.r!).toBeCloseTo(0.5, 9);
      }
    }
  });

  it('no look-ahead: swapping the future does not change anything decided before it (default and live mode)', () => {
    const cut = 12 * 24 * 35;
    const alt = walk(bars.length - cut, 999, bars[cut].t, bars[cut - 1].c);
    const swapped = [...bars.slice(0, cut), ...alt];
    for (const extra of [{}, { waitClose: false }, BARE, { ...BARE, entryMode: 'deepest' as const, stack: true }]) {
      const a = runCrtLoc(bars, { pip: 0.0001, ...extra });
      const b = runCrtLoc(swapped, { pip: 0.0001, ...extra });
      const sig = (x: typeof a) =>
        x.setups
          .filter((S) => S.iArm <= cut)
          .map((S) => `${S.dir}|${S.tRange}|${S.tSweep}|${S.live ? S.tKnown : S.sweepPrice}|${S.locs.join(',')}|${S.rejects.join(',')}|${S.trend}`)
          .join('\n');
      expect(sig(b)).toBe(sig(a));
      const arms = (x: typeof a) =>
        x.trades
          .filter((T) => T.iArm < cut)
          .map((T) => `${T.iArm}|${T.entry}|${T.sl}|${T.tp}|${T.from}`)
          .join('\n');
      expect(arms(b)).toBe(arms(a));
      const done = (x: typeof a) =>
        x.trades
          .filter((T) => T.status === 'closed' && T.iExit! < cut)
          .map((T) => `${T.iArm}|${T.iExit}|${T.r}`)
          .join('\n');
      expect(done(b)).toBe(done(a));
    }
  });

  it('live mode with the chop filter: no look-ahead into the forming sweep candle, and no crash at the live edge', () => {
    const live = { pip: 0.0001, waitClose: false, chop: true, chopAdx: 15, chopAlt: 2 };
    // Truncate at every bar of a few days: at the live edge the sweep candle is not in H yet (this used to throw), and a
    // live setup must be decided exactly as in the full run (where H[jr + 1] holds the sweep candle's future).
    const a = runCrtLoc(bars, live);
    const key = (S: (typeof a.setups)[number]) => `${S.dir}|${S.tRange}|${S.iArm}`;
    const full = new Map(a.setups.filter((S) => S.live).map((S) => [key(S), S.rejects.join(',')]));
    let liveAtEdge = 0;
    for (let n = 12 * 24 * 20; n < 12 * 24 * 20 + 96; n++) {
      for (const S of runCrtLoc(bars.slice(0, n), live).setups.filter((x) => x.live && x.iArm === n - 1)) {
        liveAtEdge++;
        expect(full.get(key(S))).toBe(S.rejects.join(','));
      }
    }
    expect(liveAtEdge).toBeGreaterThan(0);
  });

  it('no edge from nowhere: on driftless random walks the result is not significantly positive', () => {
    for (const extra of [BARE, { ...BARE, trendMode: 'with' as const }, { ...BARE, entryMode: 'market' as const }]) {
      const rs: number[] = [];
      for (const seed of [1, 2, 3, 4]) for (const T of runCrtLoc(walk(12 * 24 * 40, seed), { pip: 0.0001, ...extra }).trades) if (T.status === 'closed') rs.push(T.r!);
      expect(rs.length).toBeGreaterThan(10);
      const mean = rs.reduce((x, y) => x + y, 0) / rs.length;
      const sd = Math.sqrt(rs.reduce((x, y) => x + (y - mean) ** 2, 0) / (rs.length - 1));
      expect(mean / (sd / Math.sqrt(rs.length))).toBeLessThan(3.5);
    }
  });

  it('filters only remove setups: mistakes, premium / discount, more locations', () => {
    const key = (S: { dir: number; tRange: number }) => `${S.dir}|${S.tRange}`;
    const acc = (x: ReturnType<typeof runCrtLoc>) => new Set(x.setups.filter((S) => S.status !== 'rejected').map(key));
    const loose = { pip: 0.0001, chop: false, breakout: false, htfLevel: 'off' as const };
    const base = acc(runCrtLoc(bars, loose));
    for (const extra of [{ chop: true }, { breakout: true }, { htfLevel: 'both' as const }, { pdFilter: true }, { minLoc: 2 }]) {
      const s = acc(runCrtLoc(bars, { ...loose, ...extra }));
      for (const k of s) expect(base.has(k)).toBe(true);
    }
    for (const S of runCrtLoc(bars, { ...BARE, pdFilter: true }).setups.filter((x) => x.status !== 'rejected')) expect(S.pd!.side).toBe(S.dir === -1 ? 'premium' : 'discount');
    const all = runCrtLoc(bars, { pip: 0.0001, htfLevel: 'both' });
    expect(Object.keys(all.stats.rejectBy)).toEqual(expect.arrayContaining(['choppy market', 'not at a point of interest', 'HTF level beyond the stop']));
  });

  it('chop: ADX below the threshold; breakout of a tight consolidation', () => {
    const x = adxSeries(C);
    expect(x.slice(0, 27).every((v) => Number.isNaN(v))).toBe(true);
    expect(x.slice(27).every((v) => v >= 0 && v <= 100)).toBe(true);
    const a = runCrtLoc(bars, { ...BARE, chop: true, chopAdx: 101 });
    for (const S of a.setups) if (S.tSweep >= C[30].t) expect(S.rejects).toContain('choppy market');
    const b = runCrtLoc(bars, { ...BARE, breakout: true, consBars: 10, consAtr: 100 });
    const br = b.setups.filter((y) => y.rejects.includes('breakout candle'));
    expect(br.length).toBeGreaterThan(0);
    for (const S of br) {
      const j = C.findIndex((c) => c.t === S.tRange);
      const hi = Math.max(...C.slice(j - 10, j).map((c) => c.h));
      const lo = Math.min(...C.slice(j - 10, j).map((c) => c.l));
      expect(C[j].c > hi || C[j].c < lo).toBe(true);
    }
  });

  it('trend "any" tags counter-trend setups CT; "with" never trades against it', () => {
    const a = runCrtLoc(bars, { ...BARE, trendMode: 'any' });
    expect(a.setups.some((S) => S.ct)).toBe(true);
    for (const S of a.setups) expect(S.ct).toBe(S.trend !== 0 && S.trend !== S.dir);
    const w = runCrtLoc(bars, { ...BARE, trendMode: 'with', pullbackCandle: false });
    for (const S of w.setups.filter((y) => y.status !== 'rejected')) expect(S.trend).toBe(S.dir);
  });

  it('NY-session CRT: the range is the candle just before the NY open; entries only in the NY session', () => {
    expect(isNyRangeCandle(Date.UTC(2026, 0, 6, 12), H, 13)).toBe(true);
    expect(isNyRangeCandle(Date.UTC(2026, 0, 6, 11), H, 13)).toBe(false);
    expect(isNyRangeCandle(Date.UTC(2026, 6, 6, 11), H, 13)).toBe(true); // BST: 11:00 UTC = 12:00 UK
    expect(isNyRangeCandle(Date.UTC(2026, 0, 6, 8), 4 * H, 13)).toBe(true);
    const n = runCrtLoc(bars, { ...BARE, rangeMode: 'ny' });
    const ok = n.setups.filter((S) => S.status !== 'rejected');
    expect(ok.length).toBeGreaterThan(0);
    for (const S of ok) {
      expect(ukHour(S.tRange + H)).toBe(13);
      expect(S.ny).toBe(true);
    }
    for (const T of n.trades) expect(inCrtLocSession(T.tArm, { ...CRTLOC_DEFAULTS, session: 'ny' })).toBe(true);
  });

  it('news blackouts: no orders inside a window', () => {
    const a = runCrtLoc(bars, BARE);
    const wins = a.trades.slice(0, 5).map((T) => ({ from: T.tArm - 30 * M, to: T.tArm + 30 * M }));
    const b = runCrtLoc(bars, BARE, { blackouts: wins });
    for (const T of b.trades) expect(wins.some((w) => T.tArm >= w.from && T.tArm < w.to)).toBe(false);
    const off = runCrtLoc(bars, { ...BARE, news: false }, { blackouts: wins });
    expect(off.trades.length).toBe(a.trades.length);
  });

  it('options: next-liquidity target beyond the range, stacked FVG orders, deepest FVG, partial off', () => {
    const lq = runCrtLoc(bars, { ...BARE, tpMode: 'liq' });
    for (const T of lq.trades) {
      const S = lq.setups[T.si];
      expect(T.dir === -1 ? T.tp <= S.crl : T.tp >= S.crh).toBe(true);
    }
    const st = runCrtLoc(bars, { ...BARE, stack: true, stackMax: 3 });
    expect(st.setups.some((S) => S.trades.length > 1)).toBe(true);
    expect(st.setups.every((S) => S.trades.length <= 3)).toBe(true);
    const dp = runCrtLoc(bars, { ...BARE, entryMode: 'deepest' });
    expect(dp.trades.length).toBeGreaterThan(0);
    const np = runCrtLoc(bars, { ...BARE, partial: false });
    for (const T of np.trades) expect(T.partialI).toBeUndefined();
  });

  it('checklist, stage, alerts and the scan row describe the latest setup', () => {
    const f = (x: number) => x.toFixed(5);
    const rows = crtLocChecklist(r, {}, f, (t) => new Date(t).toISOString(), '1H', '5m', bars[bars.length - 1].t);
    expect(rows[0][0]).toMatch(/^1H trend/);
    expect(rows.some(([s]) => s.startsWith('Range '))).toBe(true);
    expect(rows[rows.length - 1][0]).toMatch(/^Today: /);
    expect(crtLocStage(r).stage.length).toBeGreaterThan(0);
    const S = r.current!;
    const j = JSON.parse(crtLocAlertJson('FVG_ENTRY_SET', S, S.trades[0], 'frxEURUSD', '5m', bars[0].t));
    expect(j.event).toBe('FVG_ENTRY_SET');
    expect(j.dir).toBe(S.dir === 1 ? 'long' : 'short');
    expect(j.crh).toBe(S.crh);
    const hit = crtLocScanBars(bars, { pip: 0.0001 }, { tf: H, ctxTf: 4 * H, tfName: (ms) => `${ms / H}H` });
    expect(hit.record).toMatch(/setups/);
    expect(typeof hit.rank).toBe('number');
  });
});
