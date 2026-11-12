import { describe, expect, it } from 'vitest';
import { CDX_DEFAULTS, CdxBar, CdxStatus, cdxStatus, runCdx } from '../src/indicators/cdx';
import { drtCdxAgree, drtCdxPerformance, readCdx, readDrt, sumStats } from '../src/indicators/drtCdx';
import { DEFAULT_PRED, drtLevels, PredResult, runDrtPredictor } from '../src/indicators/drtPredictor';

const M = 60_000;
const T0 = Date.UTC(2026, 10, 9, 0, 0);

const pred = (over: Partial<PredResult>): PredResult => ({ obs: [], fvgs: [], liq: [], nineBars: [], signals: [], keyLevels: {}, ...over });
const cdxSt = (over: Partial<CdxStatus>): CdxStatus => ({ trend: 1, hot: false, rank: 0, ...over });
const lv = drtLevels(110, 90); // 50 DRT 100, 25 DRT 95, 75 DRT 105

describe('DRT read', () => {
  it('program > OB in the extreme zone > zone half; a stopped-out program does not count', () => {
    const sig = { dir: 1 as const, i: 95, entry: 92, stop: 89, targets: [100], target: 100, at9: false, obI: 90, how: 'open' as const };
    expect(readDrt(pred({ signals: [sig], zone: { pct: 10, zone: 'extreme discount' } }), 100, 3)).toMatchObject({ dir: 1, kind: 'program', barsAgo: 4 });
    // Closed at its stop inside the fresh window → falls back to the OB / zone.
    const stopped = { ...sig, how: 'stop' as const, i: 98 };
    const ob = { kind: 'bear' as const, i0: 80, i1: 81, top: 109, bot: 107, mt: 108, status: 'respected' as const, star: true };
    expect(readDrt(pred({ signals: [stopped], obs: [ob], zone: { pct: 90, zone: 'extreme premium' } }), 100, 3)).toMatchObject({ dir: -1, kind: 'ob', star: true });
    // A failed OB is ignored → zone.
    expect(readDrt(pred({ obs: [{ ...ob, status: 'failed' }], zone: { pct: 90, zone: 'extreme premium' } }), 100, 3)).toMatchObject({ dir: -1, kind: 'zone' });
    expect(readDrt(pred({ zone: { pct: 40, zone: 'discount' } }), 100, 3)).toMatchObject({ dir: 1, kind: 'zone' });
    expect(readDrt(pred({ zone: { pct: 120, zone: 'above the range' } }), 100, 3)).toMatchObject({ dir: 0, kind: 'none' });
  });
});

describe('CDX read', () => {
  it('fresh signal > open trade > OTE within 1 ATR > engine trend', () => {
    const open = { dir: -1 as const, entry: 100, stop: 102, t1: 96, t2: 94, r: 0.4, barsIn: 7 };
    expect(readCdx(cdxSt({ last: { dir: 1, barsAgo: 1, score: 4 }, open }), 3)).toMatchObject({ dir: 1, kind: 'signal' });
    expect(readCdx(cdxSt({ last: { dir: -1, barsAgo: 7, score: 4 }, open }), 3)).toMatchObject({ dir: -1, kind: 'trade' });
    expect(readCdx(cdxSt({ ote: { dir: -1, level: 101, stop: 103, target: 97, distAtr: 0.6 } }), 3)).toMatchObject({ dir: -1, kind: 'ote' });
    expect(readCdx(cdxSt({ ote: { dir: -1, level: 101, stop: 103, target: 97, distAtr: 2 }, trend: 1 }), 3)).toMatchObject({ dir: 1, kind: 'trend' });
  });
});

describe('agreement', () => {
  const open = { dir: 1 as const, entry: 92, stop: 89, t1: 98, t2: 104, r: 0.5, barsIn: 1 };

  it('★★★ both firing, ★★ one firing, ★ bias only, none when they disagree', () => {
    const drtOb = readDrt(pred({ obs: [{ kind: 'bull', i0: 5, i1: 6, top: 92, bot: 90, mt: 91, status: 'untouched', star: false }], zone: { pct: 10, zone: 'extreme discount' }, levels: lv }), 100, 3);
    const drtZone = readDrt(pred({ zone: { pct: 40, zone: 'discount' }, levels: lv }), 100, 3);
    const cdxTrade = readCdx(cdxSt({ open }), 3);
    const cdxTrend = readCdx(cdxSt({ trend: 1 }), 3);
    expect(drtCdxAgree(drtOb, cdxTrade).tier).toBe(3);
    expect(drtCdxAgree(drtZone, cdxTrade).tier).toBe(2);
    expect(drtCdxAgree(drtOb, cdxTrend).tier).toBe(2);
    expect(drtCdxAgree(drtZone, cdxTrend).tier).toBe(1);
    expect(drtCdxAgree(drtZone, readCdx(cdxSt({ trend: -1 }), 3))).toMatchObject({ dir: 0, tier: 0 });
    // Stronger ranks first.
    expect(drtCdxAgree(drtOb, cdxTrade).rank).toBeLessThan(drtCdxAgree(drtZone, cdxTrade).rank);
    expect(drtCdxAgree(drtZone, cdxTrade).rank).toBeLessThan(drtCdxAgree(drtZone, cdxTrend).rank);
  });

  it("plan: CDX's entry and stop, DRT grades beyond the entry as targets", () => {
    const a = drtCdxAgree(readDrt(pred({ zone: { pct: 10, zone: 'extreme discount' }, levels: lv }), 100, 3), readCdx(cdxSt({ open }), 3));
    expect(a.plan).toEqual({ entry: 92, stop: 89, from: 'CDX trade', targets: [{ name: '50 DRT', p: 100 }, { name: '75 DRT', p: 105 }, { name: 'range high', p: 110 }] });
    // Short from an OTE limit at 104: targets below it only (50 DRT, 25 DRT, range low).
    const s = drtCdxAgree(
      readDrt(pred({ zone: { pct: 80, zone: 'extreme premium' }, levels: lv }), 100, 3),
      readCdx(cdxSt({ trend: -1, ote: { dir: -1, level: 104, stop: 111, target: 96, distAtr: 0.3 } }), 3),
    );
    expect(s.plan?.from).toBe('CDX OTE');
    expect(s.plan?.targets.map((t) => t.name)).toEqual(['50 DRT', '25 DRT', 'range low']);
  });
});

describe('performance (the CDX trades the DRT Predictor agreed with at entry)', () => {
  // Stair-step trends with pullbacks and noise.
  const bars: CdxBar[] = [];
  let p = 100;
  let seed = 3;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648 - 0.5) * 0.4;
  for (let g = 0; g < 10; g++)
    for (let k = 0; k < 70; k++) {
      const dir = g % 2 ? -1 : 1;
      const o = p;
      const c = p + (k % 9 < 6 ? dir : -dir * 0.8) + rnd();
      bars.push({ t: T0 + bars.length * M, o, h: Math.max(o, c) + 0.3, l: Math.min(o, c) - 0.3, c });
      p = c;
    }
  const cdx = runCdx(bars, { ...CDX_DEFAULTS, mode: 'Signals only', qTrend: false, qSess: false });

  it('agreed trades are a subset of the CDX trades, each agreeing with the DRT read on the bars up to its entry', () => {
    const perf = drtCdxPerformance(bars, cdx, DEFAULT_PRED, { recent: 3, minTier: 2 });
    expect(perf.all.trades).toBeGreaterThan(0);
    expect(perf.stats.trades).toBeLessThanOrEqual(perf.all.trades);
    for (const t of perf.agreed) {
      expect(cdx.trades).toContain(t);
      const upto = bars.slice(0, t.i + 1);
      expect(readDrt(runDrtPredictor(upto, DEFAULT_PRED), upto.length, 3).dir).toBe(t.dir);
    }
    // ★★★ (DRT firing at entry) keeps no more than ★★.
    const strict = drtCdxPerformance(bars, cdx, DEFAULT_PRED, { recent: 3, minTier: 3 });
    expect(strict.agreed.length).toBeLessThanOrEqual(perf.agreed.length);
    expect(strict.agreed.every((t) => perf.agreed.includes(t))).toBe(true);
  });

  it('sumStats adds assets: win rate over wins + losses, AVG RUNNER weighted by wins', () => {
    const a = { trades: 4, wins: 2, losses: 1, voids: 1, winRate: 66.7, avgR: 2 };
    const b = { trades: 3, wins: 1, losses: 2, voids: 0, winRate: 33.3, avgR: 5 };
    expect(sumStats([a, b])).toEqual({ trades: 7, wins: 3, losses: 3, voids: 1, winRate: 50, avgR: 3 });
    expect(sumStats([])).toEqual({ trades: 0, wins: 0, losses: 0, voids: 0, winRate: 0, avgR: 0 });
  });

  it('cdxStatus + readCdx run end to end with the agreement on real engine output', () => {
    const st = cdxStatus(cdx, bars, 3);
    const drt = readDrt(runDrtPredictor(bars, DEFAULT_PRED), bars.length, 3);
    const a = drtCdxAgree(drt, readCdx(st, 3), bars[bars.length - 1].c);
    expect([0, 1, 2, 3]).toContain(a.tier);
    if (a.tier) expect(a.dir).toBe(drt.dir);
  });
});
