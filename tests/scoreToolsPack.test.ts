import { describe, expect, it } from 'vitest';
import { HOUR, MIN } from '../src/core/timeframes';
import { ABS_DEFAULTS, runAbsorptionZones } from '../src/indicators/absorptionZones';
import { POC_DEFAULTS, pocProfile, runAuctionPoc } from '../src/indicators/auctionPoc';
import { type Bar, htfCandles } from '../src/indicators/barTools';
import { gradeOf, IFVS_DEFAULTS, type IfvgParams, needOf, runIfvgScore, volumePoints } from '../src/indicators/ifvgScore';
import { COMPASS_DEFAULTS, type CompassParams, gauss4, runTrendCompass, TUNINGS } from '../src/indicators/trendCompass';
import { STRATEGIES } from '../src/notify/rules';
import { ABS_GROUPS, ABS_UI, absEntryText, absOutText } from '../src/ui/absorptionZonesMount';
import { POC_GROUPS, POC_UI, pocEntryText, pocOutText } from '../src/ui/auctionPocMount';
import { loadTool } from '../src/ui/chartTool';
import { IFVS_GROUPS, IFVS_UI, ifvgAnyText, ifvgExpiredText, ifvgFillText, ifvgHigher, ifvgSetupText, ifvgSweepText, ifvgTag } from '../src/ui/ifvgScoreMount';
import { COMPASS_GROUPS, COMPASS_UI, compassEntryText, compassOutText } from '../src/ui/trendCompassMount';

const f = (v: number) => v.toFixed(2), TF = 15 * MIN, seeds = [7, 42, 2026];
const strategyOf = (text: string) => STRATEGIES.filter((s) => s.match.test(text)).map((s) => s.name);
/** Made-up candles with trends, quiet stretches and volume bursts. */
function market(seed: number, n = 1600, tf = TF): Bar[] {
  let s = seed, p = 500, drift = 0, size = 1;
  const rnd = () => ((s = (s * 16807) % 2147483647) - 1) / 2147483646;
  return Array.from({ length: n }, (_, i) => {
    if (i % 40 === 0) [drift, size] = [(rnd() - 0.5) * 0.8, 0.3 + rnd() * 1.2];
    const o = p, c = o + drift + (rnd() - 0.5) * size * 3, h = Math.max(o, c) + rnd() * size * 0.5, l = Math.min(o, c) - rnd() * size * 0.5;
    p = c;
    return { t: i * tf, o, h, l, c, v: 100 + rnd() * 100 + (rnd() > 0.85 ? 300 : 0) };
  });
}
const flip = (b: readonly Bar[]): Bar[] => b.map((x) => ({ ...x, o: 1000 - x.o, h: 1000 - x.l, l: 1000 - x.h, c: 1000 - x.c }));
/** Every closed trade obeys: the stop counts first, nothing before the entry bar, R as published. */
function honest(b: readonly Bar[], trades: ReadonlyArray<{ i: number; dir: 1 | -1; entry: number; stop: number; target: number; exitI?: number; win?: boolean; timed?: boolean; r?: number }>, from = 1) {
  for (const t of trades) {
    const hitStop = (x: Bar) => (t.dir === 1 ? x.l <= t.stop : x.h >= t.stop), hitTarget = (x: Bar) => (t.dir === 1 ? x.h >= t.target : x.l <= t.target), end = t.exitI ?? b.length;
    for (let i = t.i + from; i < end; i++) expect(hitStop(b[i]) || (i > t.i && hitTarget(b[i]))).toBe(false);
    if (t.exitI === undefined || t.timed) continue;
    expect(t.win ? hitTarget(b[t.exitI]) && !hitStop(b[t.exitI]) : hitStop(b[t.exitI])).toBe(true);
  }
}
const cut = [700, 1101, 1387];

describe('IFVG Score', () => {
  const free: Partial<IfvgParams> = { needSweep: false, needTrend: false, mode: 'loose' };
  const run = (b: readonly Bar[], q: Partial<IfvgParams> = {}, tf = TF) => runIfvgScore(b, { ...IFVS_DEFAULTS, ...q }, tf);

  it('has the published points, grades and moving score', () => {
    expect([1.7, 1.6, 1.3, 1.1, 1, 0.9, NaN].map(volumePoints)).toEqual([14, 14, 11, 8, 4, 0, 0]);
    expect([95, 80, 79, 65, 59].map(gradeOf)).toEqual(['A+', 'A', 'B+', 'B', 'C']);
    const p = IFVS_DEFAULTS;
    expect(needOf(p, true, true, 1.1)).toBe(62); // the published picture
    expect(needOf(p, true, true, 1.5)).toBe(60);
    expect(needOf(p, false, false, 0.5)).toBe(90);
    expect(needOf(p, undefined, undefined, 1.1)).toBe(70);
    expect(needOf({ ...p, base: 40 }, true, true, 2)).toBe(55);
    expect(needOf({ ...p, mode: 'careful' }, false, false, 0)).toBe(82);
  });
  it('turns a bullish gap that price closes below into a short from its lower edge', () => {
    const flat = Array.from({ length: 40 }, (_, i): Bar => ({ t: i * TF, o: 100, h: 100.5, l: 99.5, c: 100, v: 100 }));
    const add = (o: number, h: number, l: number, c: number, v = 100) => flat.push({ t: flat.length * TF, o, h, l, c, v });
    add(100, 103.2, 100, 103);
    add(103, 104, 102.5, 103.5); // gap 100.5 to 102.5
    add(103.5, 104, 102.8, 103);
    add(103, 103.1, 99.8, 100, 300); // closes below the gap
    add(100, 100.4, 99.6, 100);
    add(100, 100.6, 99.5, 100.2); // back at the edge
    const r = run(flat, { ...free, minQuality: 0, mode: 'own', tf1: TF, tf2: TF }), s = r.setups[0];
    expect(r.checks).toHaveLength(1);
    expect([s.i, s.dir, s.entry, s.check.far, s.check.from, s.fillI]).toEqual([43, -1, 100.5, 102.5, 41, 45]);
    expect((s.entry - s.target) / (s.stop - s.entry)).toBeCloseTo(3, 9);
    expect(run(flat, { ...free, mode: 'own', minQuality: 0, clear: 5 }).checks).toHaveLength(0);
  });
  it('adds the score up as described and says what is missing', () => {
    let n = 0;
    for (const s of seeds) for (const c of run(market(s)).checks) {
      const agree = c.trends.filter((t) => t === c.dir).length, trend = !agree ? 0 : agree === c.trends.length ? 18 : 10;
      expect(c.score).toBeCloseTo(c.quality / 2 + { dir: 18, any: 9, none: 0 }[c.swept] + trend + volumePoints(c.volume), 9);
      expect(c.quality).toBeGreaterThanOrEqual(0);
      expect(c.quality).toBeLessThanOrEqual(100);
      expect(c.miss.includes('score')).toBe(c.score < c.need);
      expect(c.miss.includes('quality')).toBe(c.quality < 65);
      n++;
    }
    expect(n).toBeGreaterThan(100);
  });
  it('runs one setup at a time, fills only at the edge and expires on time', () => {
    let expired = 0;
    for (const seed of seeds) {
      const b = market(seed), r = run(b, free);
      expect(r.trades.length).toBeGreaterThan(5);
      r.setups.forEach((s, k) => {
        if (k) expect(s.i).toBeGreaterThanOrEqual(r.setups[k - 1].endI!);
        if (s.fillI !== undefined) expect(b[s.fillI].l <= s.entry && b[s.fillI].h >= s.entry || (s.dir === 1 ? b[s.fillI].h < s.entry : b[s.fillI].l > s.entry)).toBe(true);
        if (s.end === 'expired') [expired] = [expired + 1, expect(s.endI! - s.i).toBe(20)];
      });
      honest(b, r.trades, 0);
    }
    expect(expired).toBeGreaterThan(0);
  });
  it('mirrors', () => {
    for (const seed of seeds) {
      const b = market(seed), a = run(b, free), z = run(flip(b), free);
      expect(z.setups.map((s) => [s.i, -s.dir, s.fillI, s.end, s.check.tf])).toEqual(a.setups.map((s) => [s.i, s.dir, s.fillI, s.end, s.check.tf]));
    }
  });
  it('never changes what it showed when new candles come, on every timeframe', () => {
    const b = market(42), all = run(b, free);
    expect(new Set(all.checks.map((c) => c.tf)).size).toBe(3);
    for (const n of cut) {
      const part = run(b.slice(0, n), free);
      expect(part.checks).toEqual(all.checks.filter((c) => c.i < n));
      expect(part.setups.map((s) => [s.i, s.entry, s.stop])).toEqual(all.setups.filter((s) => s.i < n).map((s) => [s.i, s.entry, s.stop]));
    }
  });
  it('reads higher candles from before the chart, and none that overlap it', () => {
    const b = market(7), from = 805, older = (tf: number) => htfCandles(b, TF, tf).candles.map((k) => ({ t: b[k.from].t, o: k.o, h: k.h, l: k.l, c: k.c, v: k.v }));
    const full = run(b), part = runIfvgScore(b.slice(from), IFVS_DEFAULTS, TF, older), bare = run(b.slice(from));
    expect(part.trends).toEqual(full.trends);
    const late = (r: typeof full, d: number) => r.checks.filter((c) => c.tf === 4 * HOUR && c.i + d >= from + 16).map((c) => [c.i + d, c.dir, +c.line.toFixed(6)]);
    expect(late(part, from).length).toBeGreaterThan(late(bare, from).length);
    expect(late(part, from)).toEqual(late(full, 0));
  });
  it('leaves out timeframes at or below the chart', () => {
    expect(ifvgHigher(IFVS_DEFAULTS, HOUR)).toEqual([4 * HOUR]);
    expect(new Set(run(market(7, 900, HOUR), free, HOUR).checks.map((c) => c.tf))).toEqual(new Set([HOUR, 4 * HOUR]));
    expect(run(market(7, 900, 24 * HOUR), free, 24 * HOUR).trends).toEqual([]);
  });
  it('labels like the published chart', () => {
    expect(ifvgTag({ tf: TF, dir: -1, quality: 71, score: 79 })).toBe('15m IFVG− B+ 71 S79');
    expect(ifvgTag({ tf: HOUR, dir: 1, quality: 66, score: 83 })).toBe('1h IFVG+ B66 S83');
  });
});

describe('Trend Compass', () => {
  const run = (b: readonly Bar[], q: Partial<CompassParams> = {}) => runTrendCompass(b, { ...COMPASS_DEFAULTS, ...q });
  it('smooths with unit gain and halves the power at its cut-off', () => {
    expect(gauss4(new Array(50).fill(7), 22)[49]).toBeCloseTo(7, 9);
    const w = gauss4(Array.from({ length: 2000 }, (_, i) => Math.sin((2 * Math.PI * i) / 22)), 22).slice(1000);
    expect(Math.max(...w)).toBeCloseTo(Math.SQRT1_2, 1);
  });
  it('turns the side only on a clear close, and marks signals with the trend line as strong', () => {
    for (const seed of seeds) {
      const r = run(market(seed));
      expect(r.signals.length).toBeGreaterThan(10);
      r.signals.forEach((s, k) => {
        if (k) expect(s.dir).toBe(-r.signals[k - 1].dir);
        expect(Math.sign(r.tilt[s.i])).toBe(s.dir);
        expect(Math.abs(r.tilt[s.i])).toBe(1);
        expect(s.strong).toBe(r.trend[s.i] === s.dir);
      });
      const strong = run(market(seed), { only: 'strong' });
      expect(strong.signals).toEqual(r.signals.filter((s) => s.strong));
    }
  });
  it('keeps the trend line on its side of price until a close crosses it', () => {
    const b = market(42), r = run(b);
    let turns = 0;
    for (let i = 101; i < b.length; i++) {
      if (r.trend[i] !== r.trend[i - 1]) turns++;
      else expect((b[i].c - r.line[i]) * r.trend[i]).toBeGreaterThanOrEqual(0);
    }
    expect(turns).toBeGreaterThan(3);
  });
  it('mirrors, scores included', () => {
    for (const mode of ['trend', 'reversal'] as const) {
      const b = market(7), a = run(b, { mode }), z = run(flip(b), { mode });
      expect(z.signals.map((s) => [s.i, -s.dir, s.strong])).toEqual(a.signals.map((s) => [s.i, s.dir, s.strong]));
      a.score.forEach((v, i) => (Number.isFinite(v) ? expect(z.score[i]).toBeCloseTo(10 - v, 6) : expect(z.score[i]).toBeNaN()));
    }
  });
  it('never changes a shown signal, with Auto too', () => {
    const b = market(2026);
    for (const q of [{}, { auto: true }, { mode: 'reversal' as const, auto: true }]) {
      const all = run(b, q);
      expect(all.signals.length).toBeGreaterThan(3);
      for (const n of cut) {
        const part = run(b.slice(0, n), q);
        expect(part.signals).toEqual(all.signals.filter((s) => s.i < n));
        expect(part.score).toEqual(all.score.slice(0, n));
        expect(part.ranging).toEqual(all.ranging.slice(0, n));
        expect(part.candles).toEqual(all.candles.filter((c) => c.i < n));
      }
    }
  });
  it('names the best tuning from closed trades and keeps the scores inside 0 to 10', () => {
    const b = market(42), r = run(b), sums = TUNINGS.map((tuning) => run(b, { tuning }).trades.filter((t) => t.exitI !== undefined).reduce((s, t) => s + t.r!, 0));
    expect(r.best!.r).toBeCloseTo(Math.max(...sums), 6);
    for (const v of [...r.score, ...r.ranging]) if (Number.isFinite(v)) expect(v >= 0 && v <= 10).toBe(true);
    honest(b, r.trades);
    honest(b, run(b, { exit: 'signal' }).trades);
  });
  it('manages with no volume and few candles', () => {
    expect(run([]).signals).toEqual([]);
    expect(run(market(7, 30)).trades).toEqual([]);
    expect(run(market(7).map((x) => ({ ...x, v: 0 }))).ranges.mid[500]).toBeGreaterThan(0);
  });
});

describe('Auction PoC and Absorption Zones', () => {
  it('puts all volume into the profile and the PoC inside the value area', () => {
    const b = market(7), q = pocProfile(b, 100, 160, POC_DEFAULTS.rows, POC_DEFAULTS.va)!;
    expect(q.rows.reduce((s, v) => s + v, 0)).toBeCloseTo(b.slice(100, 161).reduce((s, x) => s + x.v, 0), 4);
    expect(q.poc).toBeLessThanOrEqual(q.vah);
    expect(q.poc).toBeGreaterThanOrEqual(q.val);
  });
  it('keep old signals when new candles come', () => {
    let n = 0;
    for (const seed of seeds) {
      const b = market(seed, 1600, HOUR), poc = runAuctionPoc(b, POC_DEFAULTS, HOUR, true), abs = runAbsorptionZones(b, ABS_DEFAULTS);
      n += poc.signals.length + abs.trades.length;
      const k = cut[seeds.indexOf(seed)], p2 = runAuctionPoc(b.slice(0, k), POC_DEFAULTS, HOUR, true), a2 = runAbsorptionZones(b.slice(0, k), ABS_DEFAULTS);
      expect(p2.signals.map((s) => [s.i, s.dir, s.entry, s.defence])).toEqual(poc.signals.filter((s) => s.i < k).map((s) => [s.i, s.dir, s.entry, s.defence]));
      expect(a2.trades.filter((t) => !t.waiting).map((t) => [t.i, t.dir, t.entry, t.path])).toEqual(abs.trades.filter((t) => t.i < k - 1).map((t) => [t.i, t.dir, t.entry, t.path]));
      honest(b, poc.trades);
    }
    expect(n).toBeGreaterThan(20);
  });
});

describe('settings and alerts of the four tools', () => {
  it('start with the defaults of the engine and list every setting', () => {
    for (const [ui, groups, d] of [[IFVS_UI, IFVS_GROUPS, IFVS_DEFAULTS], [COMPASS_UI, COMPASS_GROUPS, COMPASS_DEFAULTS], [POC_UI, POC_GROUPS, POC_DEFAULTS], [ABS_UI, ABS_GROUPS, ABS_DEFAULTS]] as Array<[any, any, any]>) {
      expect(ui).toMatchObject(d);
      const keys = groups.flatMap(([, fields]: any) => fields.map((x: any) => x.k));
      expect(Object.keys(d).filter((k) => !keys.includes(k))).toEqual([]);
      expect(loadTool(null, ui, groups)).toEqual(ui);
      expect(loadTool(JSON.stringify(ui), ui, groups)).toEqual(ui);
    }
  });
  it('write alerts that belong to exactly one strategy', () => {
    const b = market(42, 1600, HOUR), s = runIfvgScore(b, { ...IFVS_DEFAULTS, needSweep: false, needTrend: false, mode: 'loose' }, HOUR), c = runTrendCompass(b, COMPASS_DEFAULTS), closed = c.trades.find((t) => t.exitI !== undefined)!;
    for (const text of [ifvgSetupText(s.setups[0], 'X', f), ifvgFillText(s.trades[0], 'X', f), ifvgExpiredText(s.setups[0], 'X', f), ifvgSweepText(s.sweeps[0], 'X', f), ifvgAnyText(s.checks[0], 'X', f)]) expect(strategyOf(text)).toEqual(['IFVG Score']);
    for (const text of [compassEntryText(c.trades[0], 'X', f), compassOutText(closed, 'X', f, 1)]) expect(strategyOf(text)).toEqual(['Trend Compass']);
    const poc = runAuctionPoc(b, POC_DEFAULTS, HOUR, true), pt = poc.trades.find((t) => t.exitI !== undefined)!, at = seeds.flatMap((q) => runAbsorptionZones(market(q, 1600, HOUR), ABS_DEFAULTS).trades).find((t) => t.how)!;
    for (const text of [pocEntryText(pt.signal, pt, 'X', f, '1'), pocOutText(pt, 'X', f)]) expect(strategyOf(text)).toEqual(['Auction PoC']);
    for (const text of [absEntryText(at, 'X', f, '1'), absOutText(at, 'X', f)]) expect(strategyOf(text)).toEqual(['Absorption Zones']);
  });
});
