import { describe, expect, it } from 'vitest';
import { bigEnough, cleanRun, HD_DEFAULTS, hdChecklist, heikinAshi, isClean, isDoji, runHaDoji, type HaCandle, type HdBar } from '../src/indicators/haDoji';

/** Deterministic random walk with trends (1-minute bars). */
function walk(n: number, seed = 3): HdBar[] {
  let a = seed;
  const rnd = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out: HdBar[] = [];
  let p = 48000;
  let drift = 0;
  for (let i = 0; i < n; i++) {
    if (i % 120 === 0) drift = (rnd() - 0.5) * 6;
    const o = p;
    const c = o + drift + (rnd() - 0.5) * 18;
    out.push({ t: Date.UTC(2026, 10, 2, 14) + i * 60_000, o, h: Math.max(o, c) + rnd() * 8, l: Math.min(o, c) - rnd() * 8, c });
    p = c;
  }
  return out;
}

describe('1m Heikin-Ashi doji scalper (the six-step checklist)', () => {
  it('Heikin-Ashi formula', () => {
    const [a, b] = heikinAshi([
      { t: 0, o: 10, h: 12, l: 9, c: 11 },
      { t: 1, o: 11, h: 14, l: 10, c: 13 },
    ]);
    expect(a).toEqual({ o: 10.5, c: 10.5, h: 12, l: 9 });
    expect(b.o).toBe(10.5);
    expect(b.c).toBe(12);
    expect(b.h).toBe(14);
    expect(b.l).toBe(10);
  });

  it('the rule card’s numbers: clean green candles (no bottom wick), the doji, high volume, stop and 1:1 target', () => {
    const g1: HaCandle = { o: 48180, c: 48195, h: 48197, l: 48180 };
    const g2: HaCandle = { o: 48195, c: 48212, h: 48214, l: 48195 };
    expect(isClean(g1, -1, HD_DEFAULTS.wickTol) && isClean(g2, -1, HD_DEFAULTS.wickTol)).toBe(true);
    expect(isClean({ ...g2, l: 48190 }, -1, HD_DEFAULTS.wickTol)).toBe(false); // a bottom wick → not clean
    expect(isClean(g1, 1, HD_DEFAULTS.wickTol)).toBe(false); // green is not a buy pullback
    const doji: HaCandle = { o: 48210, c: 48206, h: 48224, l: 48198 }; // body 4, range 26
    expect(isDoji(doji, HD_DEFAULTS)).toBe(true);
    expect(isDoji({ o: 48200, c: 48220, h: 48224, l: 48198 }, HD_DEFAULTS)).toBe(false); // big body
    expect(isDoji({ o: 48210, c: 48206, h: 48210, l: 48190 }, HD_DEFAULTS)).toBe(false); // no top wick
    // Sizes 15, 17, 20 before it; the doji is 26 → high volume.
    const prev = (r: number, base: number): HaCandle => ({ o: base, c: base + r * 0.5, h: base + r, l: base });
    const seq = [prev(15, 48000), prev(17, 48000), prev(20, 48000), doji];
    expect(bigEnough(seq, 3, HD_DEFAULTS).ok).toBe(true);
    // A 16-point doji: bigger than one of the last two (17, 20)? → no.
    const small = [...seq.slice(0, 3), { o: 48210, c: 48208, h: 48216, l: 48200 }];
    expect(bigEnough(small, 3, HD_DEFAULTS).ok).toBe(false);
    expect(bigEnough(small, 3, { sizeN: 3, sizeRule: 'any' }).ok).toBe(true); // ≥ the 15 three back
    expect(bigEnough(seq, 3, { sizeN: 3, sizeRule: 'all' }).ok).toBe(true);
    // Stop above the doji wick (48,224) → risk from the drawn entry 48,206 = 18 → 1:1 target 48,188.
    const stop = doji.h;
    expect(doji.c - (stop - doji.c)).toBe(48188);
  });

  it('every trade obeys all six rules exactly (long random walk)', () => {
    const bars = walk(6000);
    const r = runHaDoji(bars);
    expect(r.trades.length).toBeGreaterThan(5);
    for (const t of r.trades) {
      const x = r.ha[t.i];
      // ② the EMA side
      expect(t.dir === 1 ? x.c > r.ema[t.i] : x.c < r.ema[t.i]).toBe(true);
      // ③ at least 2 clean opposite-colour candles directly before the doji
      expect(t.pullN).toBeGreaterThanOrEqual(2);
      expect(cleanRun(r.ha, t.i - 1, t.dir, HD_DEFAULTS.wickTol)).toBe(t.pullN);
      // ④ a doji, high volume, entry at the real close of that candle
      expect(isDoji(x, HD_DEFAULTS)).toBe(true);
      expect(bigEnough(r.ha, t.i, HD_DEFAULTS).ok).toBe(true);
      expect(t.entry).toBe(bars[t.i].c);
      // ⑤ stop at the doji's HA wick
      expect(t.stop).toBe(t.dir === 1 ? x.l : x.h);
      // ⑥ 1:1 from the drawn entry (the doji's HA close)
      expect(t.target).toBeCloseTo(t.drawn + t.dir * Math.abs(t.drawn - t.stop), 9);
      if (t.how === 'target') expect(t.r).toBeCloseTo(Math.abs(t.target - t.entry) / Math.abs(t.entry - t.stop), 9);
      if (t.how === 'stop') expect(t.r).toBe(-1);
    }
    // One position at a time.
    for (let k = 1; k < r.trades.length; k++) expect(r.trades[k].i).toBeGreaterThan(r.trades[k - 1].exitI ?? Infinity);
  });

  it('no setup is missed: every flat bar where the six rules hold (checked independently) is a trade, and nothing else', () => {
    const bars = walk(6000, 7);
    const p = { ...HD_DEFAULTS, minRR: 0 }; // the video's rules only
    const r = runHaDoji(bars, p);
    const ha = heikinAshi(bars);
    // EMA 100 of the HA close, written out here rather than reusing the engine's.
    const k = 2 / (p.emaLen + 1);
    const e: number[] = [];
    ha.forEach((x, i) => e.push(i ? k * x.c + (1 - k) * e[i - 1] : x.c));
    const traded = new Map(r.trades.map((t) => [t.i, t]));
    let busyUntil = -1;
    let checked = 0;
    for (let i = p.emaLen; i < bars.length; i++) {
      if (i <= busyUntil) {
        expect(traded.has(i)).toBe(false); // one position at a time
        continue;
      }
      const x = ha[i];
      const dir = x.c > e[i] ? 1 : x.c < e[i] ? -1 : 0; // ② side of the EMA
      let ok = dir !== 0;
      if (ok) {
        // ③ at least 2 consecutive opposite-colour candles with no wick on the trade side, right before the doji
        let n = 0;
        for (let j = i - 1; j >= 0; j--) {
          const c = ha[j];
          const rg = c.h - c.l;
          const clean = rg > 0 && (dir === 1 ? c.c < c.o && c.h - c.o <= p.wickTol * rg : c.c > c.o && c.o - c.l <= p.wickTol * rg);
          if (!clean) break;
          n++;
        }
        // ④ doji: small body, wicks both sides; size ≥ one of the last 2 candles
        const rg = x.h - x.l;
        const doji = rg > 0 && Math.abs(x.c - x.o) <= p.dojiBody * rg && x.h - Math.max(x.o, x.c) >= p.dojiWick * rg && Math.min(x.o, x.c) - x.l >= p.dojiWick * rg;
        const big = [1, 2].some((q) => rg >= ha[i - q].h - ha[i - q].l);
        // ⑤ ⑥ stop at the HA wick, 1:1 from the HA close; the real fill must sit between them
        const stop = dir === 1 ? x.l : x.h;
        const target = x.c + dir * Math.abs(x.c - stop);
        const fill = bars[i].c;
        ok = n >= 2 && doji && big && (fill - stop) * dir > 0 && (target - fill) * dir > 0;
      }
      expect(traded.has(i)).toBe(ok);
      if (ok) {
        checked++;
        busyUntil = traded.get(i)!.exitI ?? Infinity;
      }
    }
    expect(checked).toBe(r.trades.length);
    expect(checked).toBeGreaterThan(5);
  });

  it('options: real-close EMA, strict size rule, stop beyond the real wick, sides', () => {
    const bars = walk(6000);
    const base = runHaDoji(bars).trades.length;
    expect(runHaDoji(bars, { ...HD_DEFAULTS, sizeRule: 'all', sizeN: 3 }).trades.length).toBeLessThanOrEqual(base);
    for (const t of runHaDoji(bars, { ...HD_DEFAULTS, slSrc: 'real' }).trades) expect(t.stop).toBe(t.dir === 1 ? bars[t.i].l : bars[t.i].h);
    expect(runHaDoji(bars, { ...HD_DEFAULTS, dirs: 'long' }).trades.every((t) => t.dir === 1)).toBe(true);
    expect(runHaDoji(bars, { ...HD_DEFAULTS, emaSrc: 'real' }).trades.length).toBeGreaterThan(0);
    // Min R:R on the real fill: every trade's target is at least minRR × risk away; 0 lets the video's 1:1-on-HA trades through.
    expect(HD_DEFAULTS.minRR).toBe(0); // the video's rules by default
    const guarded = runHaDoji(bars, { ...HD_DEFAULTS, minRR: 0.5 }).trades;
    for (const t of guarded) expect(Math.abs(t.target - t.entry)).toBeGreaterThanOrEqual(0.5 * Math.abs(t.entry - t.stop) - 1e-9);
    expect(guarded.length).toBeLessThanOrEqual(base);
  });

  it('no look-ahead: a signal on a bar is the same with or without later bars', () => {
    const bars = walk(3000);
    const full = runHaDoji(bars).trades;
    for (const t of full.slice(0, 8)) {
      const cut = runHaDoji(bars.slice(0, t.i + 1)).trades.find((x) => x.i === t.i);
      expect(cut).toBeDefined();
      expect({ ...cut!, exitI: undefined, r: undefined, how: undefined }).toEqual({ ...t, exitI: undefined, r: undefined, how: undefined });
    }
  });

  it('rules checker: six steps with what each waits for', () => {
    const bars = walk(3000);
    const r = runHaDoji(bars);
    const ck = hdChecklist(r, bars, HD_DEFAULTS);
    expect(ck.checks[0].text).toMatch(/Heikin-Ashi candles · 100 EMA/);
    expect(ck.checks[1].text).toMatch(/(Above|Below) the 100 EMA → (BUYS|SELLS) only/);
    expect(ck.checks[2].text).toMatch(/Clean pullback|High-volume doji/);
    const short = hdChecklist(runHaDoji(bars.slice(0, 50)), bars.slice(0, 50), HD_DEFAULTS);
    expect(short.head).toMatch(/needs 100 candles/);
  });
});
