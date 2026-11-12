import { describe, expect, it } from 'vitest';
import { CDX_DEFAULTS, CdxBar, cdxBias, cdxStats, cdxStatus, htfBiasAt, inSession, nyMinutes, rma, runCdx } from '../src/indicators/cdx';

const M = 60_000;
const T0 = Date.UTC(2026, 10, 9, 0, 0); // a Monday, 00:00 UTC

/**
 * Stair-step trends: phases of `len` bars alternating up / down; inside each, 6-bar impulses and 3-bar pullbacks
 * (swings to break, liquidity to sweep, OB bodies, pullbacks for the OTE) with a little noise.
 */
function waves(phases: number, len = 60, start = 100): CdxBar[] {
  const out: CdxBar[] = [];
  let p = start;
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648 - 0.5) * 0.3;
  for (let g = 0; g < phases; g++) {
    const dir = g % 2 === 0 ? 1 : -1;
    for (let k = 0; k < len; k++) {
      const step = k % 9 < 6 ? dir * 1 : -dir * 0.8;
      const o = p;
      const c = p + step + rnd();
      out.push({ t: T0 + out.length * M, o, h: Math.max(o, c) + 0.3, l: Math.min(o, c) - 0.3, c });
      p = c;
    }
  }
  return out;
}

describe('CDX helpers (Pine semantics)', () => {
  it('rma is Wilder smoothing seeded with the SMA', () => {
    const r = rma([1, 2, 3, 4, 5], 3);
    expect(r.slice(0, 2).every(Number.isNaN)).toBe(true);
    expect(r[2]).toBe(2);
    expect(r[3]).toBeCloseTo((2 * 2 + 4) / 3, 12);
  });

  it('sessions at a fixed UTC offset (start in, end out, overnight wraps) and New York time with DST', () => {
    expect(inSession(Date.UTC(2026, 10, 9, 14, 30), '0930-1600', -5)).toBe(true); // 09:30 at UTC−5
    expect(inSession(Date.UTC(2026, 10, 9, 21, 0), '0930-1600', -5)).toBe(false); // 16:00 → out
    expect(inSession(Date.UTC(2026, 10, 9, 23, 0), '2200-0200', 0)).toBe(true);
    expect(inSession(Date.UTC(2026, 10, 9, 1, 0), '2200-0200', 0)).toBe(true);
    expect(nyMinutes(Date.UTC(2026, 10, 9, 20, 0))).toBe(15 * 60); // EST (UTC−5) in November
    expect(nyMinutes(Date.UTC(2026, 6, 9, 19, 0))).toBe(15 * 60); // EDT (UTC−4) in July
  });

  it('bias flips on a close through the last confirmed swing; HTF alignment reads the previous HTF bar', () => {
    const b = waves(2, 60);
    const bias = cdxBias(b);
    expect(bias[55]).toBe(1); // the rising stairs broke swing highs
    expect(bias[115]).toBe(-1); // the falling stairs broke swing lows
    expect(htfBiasAt(b, bias, b[30].t)).toBe(bias[29]);
    expect(htfBiasAt(b, bias, b[0].t - 1)).toBe(0);
  });
});

describe('CDX engine', () => {
  const bars = waves(8, 60);

  it('signals alternate LONG / SHORT (one per direction until the other fires), on engine flips', () => {
    const r = runCdx(bars, { ...CDX_DEFAULTS, mode: 'Signals only' });
    expect(r.markers.length).toBeGreaterThanOrEqual(6);
    for (let k = 1; k < r.markers.length; k++) expect(r.markers[k].dir).toBe(-r.markers[k - 1].dir);
    for (const m of r.markers) {
      expect(r.dir[m.i]).toBe(m.dir);
      expect(r.dir[m.i - 1]).toBe(-m.dir);
      expect(m.checks.score).toBeGreaterThanOrEqual(0);
      expect(m.checks.score).toBeLessThanOrEqual(6);
    }
  });

  it("trades: stop beyond entry, R = best excursion ÷ risk, win / loss by the script's rule", () => {
    const p = { ...CDX_DEFAULTS, mode: 'Signals only' as const, targetR: 0.9 };
    const r = runCdx(bars, p);
    expect(r.trades.length).toBe(r.markers.length);
    for (const t of r.trades) {
      expect(t.risk).toBeGreaterThan(0);
      expect((t.entry - t.stop) * t.dir).toBeGreaterThan(0);
      expect((t.t1 - t.entry) * t.dir).toBeGreaterThan(0);
      expect(t.r).toBeCloseTo(Math.max(0, ((t.best - t.entry) * t.dir) / t.risk), 9);
      if (t.res !== undefined) {
        expect(t.res).toBe(t.r >= p.targetR ? 1 : -1);
        expect(t.exit).toBe(t.stopped ? 'stop' : t.exit === 'replaced' ? 'replaced' : t.r >= p.runR ? 'runner' : 'stall');
      }
    }
    // Every trade but the last is closed; trends of 40 bars reach the 0.9R target most of the time.
    expect(r.trades.slice(0, -1).every((t) => t.res !== undefined)).toBe(true);
    const st = cdxStats(r.trades, bars, 0);
    expect(st.trades).toBe(r.trades.length - (r.trades[r.trades.length - 1].res === undefined ? 1 : 0));
    expect(st.wins + st.losses + st.voids).toBe(st.trades);
    expect(st.wins).toBeGreaterThan(0);
  });

  it('OTE: entry at the OTE level of the leg, stop at the leg origin, TP1 at the leg end', () => {
    const lvl = 0.2;
    const r = runCdx(bars, { ...CDX_DEFAULTS, mode: 'Signals + OTE', oteLvl: lvl });
    const fills = r.trades.filter((t) => !t.rally && t.exit !== 'void');
    expect(fills.length).toBeGreaterThan(0);
    for (const t of fills) {
      // Entry between the stop (leg origin) and TP1 (leg end), at the OTE level of the leg or a better open.
      expect((t.entry - t.stop) * t.dir).toBeGreaterThan(0);
      expect((t.t1 - t.entry) * t.dir).toBeGreaterThan(0);
      const ote = t.t1 - lvl * (t.t1 - t.stop);
      expect((ote - t.entry) * t.dir).toBeGreaterThanOrEqual(-1e-9);
    }
    // A pending setup reports its level from the formula end − lvl × (end − org).
    if (r.ote) expect(r.ote.level).toBeCloseTo(r.ote.end - lvl * (r.ote.end - r.ote.org), 9);
  });

  it('order blocks form on a body close through a body swing and turn ✖ when closed back through', () => {
    const r = runCdx(bars, { ...CDX_DEFAULTS, obKeep: true });
    expect(r.obs.length).toBeGreaterThan(0);
    for (const ob of r.obs) {
      expect(ob.born).toBeGreaterThan(ob.i0);
      const formed = bars[ob.born];
      expect(ob.dir === 1 ? formed.c > ob.level : formed.c < ob.level).toBe(true);
      if (ob.state === 'dis') {
        const end = bars[ob.endI];
        expect(ob.dir === 1 ? end.c < ob.level : end.c > ob.level).toBe(true);
      }
    }
    expect(r.obs.some((ob) => ob.state === 'dis')).toBe(true);
  });

  it('chop guard blocks signals in a flip storm; sessions box intraday bars only', () => {
    const choppy: CdxBar[] = Array.from({ length: 300 }, (_, i) => {
      const c = 100 + (i % 2 ? 3 : -3);
      return { t: T0 + i * M, o: 100, h: Math.max(100, c) + 0.2, l: Math.min(100, c) - 0.2, c };
    });
    const free = runCdx(choppy, { ...CDX_DEFAULTS, mode: 'Signals only', engine: 'ATR Trail', atrMult: 0.5, srcType: 'Regular Candles' });
    const guarded = runCdx(choppy, { ...CDX_DEFAULTS, mode: 'Signals only', engine: 'ATR Trail', atrMult: 0.5, srcType: 'Regular Candles', chop: true });
    expect(free.markers.length).toBeGreaterThan(guarded.markers.length);
    expect(runCdx(bars, CDX_DEFAULTS, { tfMs: M }).sessions.length).toBeGreaterThan(0);
    expect(runCdx(bars, CDX_DEFAULTS, { tfMs: 86_400_000 }).sessions.length).toBe(0);
  });
});

describe('CDX rebuild: channel engine, rally entries, stall / runner exits, voids', () => {
  const bars = waves(8, 80);

  it('CDX Channel (the default) follows the trend: long through the rising stairs, short through the falling ones', () => {
    expect(CDX_DEFAULTS.engine).toBe('CDX Channel');
    const r = runCdx(bars, { ...CDX_DEFAULTS, mode: 'Signals only' });
    for (let g = 1; g < 8; g++) expect(r.dir[g * 80 + 75]).toBe(g % 2 === 0 ? 1 : -1);
    // Rally catcher off = slower trend (EMA 55): never more flips than with EMA 30.
    const slow = runCdx(bars, { ...CDX_DEFAULTS, mode: 'Signals only', rally: false });
    expect(slow.markers.length).toBeLessThanOrEqual(r.markers.length);
  });

  it('rally entries: market entry at the close of each flip with an ATR 14 stop (OTE mode only)', () => {
    const r = runCdx(bars, { ...CDX_DEFAULTS, mode: 'Signals + OTE' });
    const rally = r.trades.filter((t) => t.rally);
    expect(rally.length).toBeGreaterThan(0);
    for (const t of rally) {
      expect(t.entry).toBe(bars[t.i].c);
      expect(r.dir[t.i]).toBe(t.dir);
      expect(r.dir[t.i - 1]).toBe(-t.dir);
      expect((t.entry - t.stop) * t.dir).toBeGreaterThan(0);
    }
    expect(runCdx(bars, { ...CDX_DEFAULTS, mode: 'Signals + OTE', rallyEnt: false }).trades.some((t) => t.rally)).toBe(false);
    expect(runCdx(bars, { ...CDX_DEFAULTS, mode: 'Signals only' }).trades.some((t) => t.rally)).toBe(false);
  });

  it('stall exits come after N bars without a new best; runner exits only past the runner R', () => {
    const p = { ...CDX_DEFAULTS, mode: 'Signals only' as const, runR: 1 };
    const r = runCdx(bars, p);
    const stalls = r.trades.filter((t) => t.exit === 'stall');
    const runners = r.trades.filter((t) => t.exit === 'runner');
    expect(stalls.length + runners.length).toBeGreaterThan(0);
    for (const t of [...stalls, ...runners]) {
      const n = t.exit === 'stall' ? p.stallN : p.runN;
      expect(t.exitI! - t.i).toBeGreaterThanOrEqual(n);
      if (t.exit === 'stall') {
        // No new best in the stall window.
        for (let k = t.exitI! - p.stallN + 1; k <= t.exitI!; k++) expect(t.dir === 1 ? bars[k].h <= t.best : bars[k].l >= t.best).toBe(true);
        expect(t.r).toBeLessThan(p.runR);
      } else expect(t.r).toBeGreaterThanOrEqual(p.runR);
    }
  });

  it('a fill candle through its stop is a void: −1R, never opened, out of the win rate; AVG RUNNER averages the wins', () => {
    // A seeded random walk: pullbacks reach the leg origin, so OTE 1 (= the origin, the stop) fills through its stop.
    let seed = 11;
    let px = 100;
    const walk: CdxBar[] = Array.from({ length: 1500 }, (_, i) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      const o = px;
      px += (seed / 2147483648 - 0.5) * 2;
      return { t: T0 + i * M, o, h: Math.max(o, px) + 0.3, l: Math.min(o, px) - 0.3, c: px };
    });
    const bars = walk;
    let voids = 0;
    for (const oteLvl of [0.88, 1]) {
      const r = runCdx(bars, { ...CDX_DEFAULTS, mode: 'Signals + OTE', oteLvl });
      for (const t of r.trades.filter((x) => x.exit === 'void')) {
        voids++;
        expect(t.r).toBe(-1);
        expect(t.res).toBe(0);
        expect(t.exitI).toBe(t.i);
        // Below OTE 1 the fill candle traded through the stop (at OTE 1 the risk is 0 and the stop is reset to 1 ATR).
        if (oteLvl < 1) expect(t.dir === 1 ? bars[t.i].l <= t.stop : bars[t.i].h >= t.stop).toBe(true);
      }
      // At OTE 1 the entry IS the stop: every OTE fill is a void, only rally entries open.
      if (oteLvl === 1) expect(r.trades.every((t) => t.rally || t.exit === 'void')).toBe(true);
      const st = cdxStats(r.trades, bars);
      const closed = r.trades.filter((t) => t.res !== undefined);
      const wins = closed.filter((t) => t.res === 1);
      expect(st.trades).toBe(closed.length);
      expect(st.voids).toBe(closed.filter((t) => t.res === 0).length);
      expect(st.avgR).toBeCloseTo(wins.length ? wins.reduce((s, t) => s + t.r, 0) / wins.length : 0, 9);
      expect(st.winRate).toBeCloseTo(st.wins + st.losses ? (st.wins * 100) / (st.wins + st.losses) : 0, 9);
    }
    expect(voids).toBeGreaterThan(0);
  });
});

describe('CDX scan status', () => {
  it('reports the last signal, the open trade and a pending OTE, and ranks fresh setups first', () => {
    const bars = waves(8, 60);
    const res = runCdx(bars, { ...CDX_DEFAULTS, mode: 'Signals only' });
    const st = cdxStatus(res, bars, 3);
    const lastI = bars.length - 1;
    const m = res.markers[res.markers.length - 1];
    expect(st.last).toEqual({ dir: m.dir, barsAgo: lastI - m.i, score: m.checks.score });
    const t = res.trades[res.trades.length - 1];
    if (t.res === undefined) expect(st.open).toMatchObject({ dir: t.dir, entry: t.entry, r: t.r, barsIn: lastI - t.i });
    expect(st.trend).toBe(res.dir[lastI]);
    // Cut the series right after a signal: fresh, hot, ranked ahead of an old one.
    const cut = bars.slice(0, m.i + 2);
    const fresh = cdxStatus(runCdx(cut, { ...CDX_DEFAULTS, mode: 'Signals only' }), cut, 3);
    expect(fresh.hot).toBe(true);
    expect(fresh.last?.barsAgo).toBe(1);
    expect(fresh.rank).toBeLessThan(st.hot ? Infinity : st.rank);
  });

  it('a pending OTE reports its level and distance from price in ATR', () => {
    const bars = waves(8, 60);
    for (let n = 200; n <= bars.length; n += 7) {
      const b = bars.slice(0, n);
      const res = runCdx(b, { ...CDX_DEFAULTS, mode: 'Signals + OTE' });
      if (!res.ote) continue;
      const st = cdxStatus(res, b, 3);
      expect(st.ote?.level).toBe(res.ote.level);
      expect(st.ote?.distAtr).toBeCloseTo(Math.abs(b[n - 1].c - res.ote.level) / res.atr[n - 1], 9);
      return;
    }
    throw new Error('no pending OTE found in the fixture');
  });
});
