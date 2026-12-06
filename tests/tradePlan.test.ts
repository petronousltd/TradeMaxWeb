import { describe, expect, it } from 'vitest';
import type { FootprintBar } from '../src/core/types';
import { buildTradePlan, clusterLevels, planNarrative, planPrompt, vwapBands, type TpLevel } from '../src/ai/tradePlan';
import { backtestPlans, btPlanStats } from '../src/ai/tradePlanBacktest';
import { knowledgeFor } from '../src/ai/indicatorKnowledge';
import { activeRules, publishRules, strategyOfText } from '../src/notify/rules';

const ROW = 0.25;
const M5 = 5 * 60_000;
const DAY0 = Date.UTC(2026, 0, 12);
/** A footprint candle with its volume spread evenly over its rows. */
function fb(t: number, o: number, h: number, l: number, c: number, v = 100): FootprintBar {
  const levels = new Map<number, { bid: number; ask: number }>();
  const r0 = Math.round(l / ROW);
  const r1 = Math.round(h / ROW);
  const per = v / (r1 - r0 + 1);
  for (let r = r0; r <= r1; r++) levels.set(r, { bid: per / 2, ask: per / 2 });
  return { start: t, open: o, high: h, low: l, close: c, volume: v, delta: 0, maxDelta: 0, minDelta: 0, trades: 1, levels };
}
/** Deterministic pseudo-random walk (no Math.random). */
function rng(seed: number) {
  let s = seed;
  return () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
}
/** Day 1: a range around 100. Day 2: opens near 100 and trends in steps with pullbacks. */
function twoDays(trend = 1): FootprintBar[] {
  const out: FootprintBar[] = [];
  const r = rng(7);
  let px = 100;
  for (let k = 0; k < 288; k++) {
    const o = px;
    const c = 100 + Math.sin(k / 9) * 2 + (r() - 0.5);
    out.push(fb(DAY0 + k * M5, o, Math.max(o, c) + 0.5, Math.min(o, c) - 0.5, c));
    px = c;
  }
  for (let k = 0; k < 150; k++) {
    const o = px;
    const c = px + trend * (0.12 + (k % 12 < 4 ? -0.2 : 0.08)) + (r() - 0.5) * 0.2;
    out.push(fb(DAY0 + 86_400_000 + k * M5, o, Math.max(o, c) + 0.4, Math.min(o, c) - 0.4, c));
    px = c;
  }
  return out;
}

describe('Kumo Plan levels', () => {
  it('clusters levels within the tolerance and scores distinct kinds', () => {
    const L = (price: number, kind: TpLevel['kind'], w: number): TpLevel => ({ price, kind, label: kind, w });
    const z = clusterLevels([L(100, 'pVAH', 2), L(100.2, 'VWAP', 2), L(100.3, 'VWAP', 2), L(105, 'PDH', 1.5)], 0.5);
    expect(z).toHaveLength(2);
    expect([z[0].lo, z[0].hi]).toEqual([100, 100.3]);
    expect(z[0].score).toBe(4);
    expect(z[1].members.map((m) => m.kind)).toEqual(['PDH']);
  });

  it('chains neighbours (round 3080, pVAH 3086, VWAP 3089.7) but caps the zone at 1.5 × tol', () => {
    const L = (price: number, kind: TpLevel['kind'], w: number): TpLevel => ({ price, kind, label: kind, w });
    const z = clusterLevels([L(3080, 'round', 0.5), L(3086.1, 'pVAH', 2), L(3089.7, 'VWAP', 2), L(3095, '+1σ', 1)], 7.8);
    expect(z.map((x) => x.score)).toEqual([4.5, 1]);
    expect([z[0].lo, z[0].hi]).toEqual([3080, 3089.7]);
  });

  it('VWAP of equal-volume candles is the mean typical price', () => {
    const bars = [fb(0, 10, 11, 9, 10), fb(M5, 10, 13, 11, 12)];
    const v = vwapBands(bars, 0);
    expect(v.vwap[1]).toBeCloseTo((10 + 12) / 2, 9);
    expect(v.sigma[1]).toBeCloseTo(1, 9);
  });
});

describe('Kumo Plan engine', () => {
  it('trend up from the prior value: bullish, A+ longs only, below price, stop under the zone, targets above', () => {
    const p = buildTradePlan(twoDays(), ROW)!;
    expect(p.bias).toBe('bullish');
    expect(p.headline).toMatch(/^BULLISH — buy pullbacks/);
    expect(p.levels.some((l) => l.kind === 'pVAH')).toBe(true);
    expect(p.setups.length).toBeGreaterThan(0);
    for (const s of p.setups) {
      expect(s.grade).toBe('A+');
      expect(s.dir).toBe(1);
      expect(s.zone.lo).toBeLessThanOrEqual(p.price);
      expect(s.stop).toBeLessThan(s.zone.lo);
      expect(s.rr).toBeGreaterThanOrEqual(2);
      expect(s.zone.score).toBeGreaterThanOrEqual(3);
      for (let k = 1; k < s.targets.length; k++) expect(s.targets[k].price).toBeGreaterThan(s.targets[k - 1].price);
      expect(s.targets[0].price).toBeGreaterThan(s.entry);
    }
    expect(p.noChase).toBe(p.stretch >= 1.5);
  });

  it('mirror: a trend down is bearish with shorts only', () => {
    // This series' short zones stack 2 levels (B+): include B+ to check the mirrored logic.
    const p = buildTradePlan(twoDays(-1), ROW, { p: { aPlusOnly: false } })!;
    expect(p.bias).toBe('bearish');
    expect(p.setups.length).toBeGreaterThan(0);
    for (const s of p.setups) {
      expect(s.dir).toBe(-1);
      expect(s.stop).toBeGreaterThan(s.zone.hi);
    }
  });

  it('A+ only by default; B+ appear only when asked for', () => {
    const all = buildTradePlan(twoDays(), ROW, { p: { aPlusOnly: false, minScore: 20 } })!;
    expect(all.setups.every((s) => s.grade === 'B+')).toBe(true);
    expect(buildTradePlan(twoDays(), ROW, { p: { minScore: 20 } })!.setups).toHaveLength(0);
  });

  it('fundamentals: synthetic indices are technicals only; a high-impact release in the window blocks A+', () => {
    const bars = twoDays();
    expect(buildTradePlan(bars, ROW, { synthetic: true })!.news.text).toMatch(/Synthetic index/);
    const now = bars[bars.length - 1].start;
    const ev = [{ ts: now + 10 * 60_000, title: 'CPI m/m', currency: 'USD', impact: 'High' as const, forecast: '0.3%', previous: '0.2%' }];
    const p = buildTradePlan(bars, ROW, { events: ev, currencies: ['USD'], now, p: { aPlusOnly: false } })!;
    expect(p.news.blocking).toBe(true);
    expect(p.news.text).toMatch(/CPI m\/m in 10 min/);
    expect(p.setups.length).toBeGreaterThan(0);
    expect(p.setups.every((s) => s.grade === 'B+' && s.downgrade.some((d) => /news/.test(d)))).toBe(true);
  });

  it('a missed A+ is scored to a level the plan would have targeted, reached before the stop', () => {
    const p = buildTradePlan(twoDays(), ROW)!;
    if (p.missed) {
      const m = p.missed;
      expect(m.achievedR).toBeGreaterThanOrEqual(2);
      expect(m.achievedR).toBeCloseTo((m.dir * (m.target - m.entry)) / Math.abs(m.entry - m.stop), 6);
      expect(m.targetLabel.length).toBeGreaterThan(0);
      expect(m.members.some((k) => ['pVAH', 'pVAL', 'pPOC', 'PDH', 'PDL', 'PDC'].includes(k))).toBe(true);
    }
    expect(buildTradePlan(twoDays(), ROW, { noMissed: true })!.missed).toBeUndefined();
  });

  it('indicator levels drawn on the chart join the confluence under their own names', () => {
    const bars = twoDays();
    const base = buildTradePlan(bars, ROW)!;
    // Two indicator levels just under a lone Kumo level (more than 0.1 ATR from any Kumo level) stack into its zone.
    const own = base.levels.map((l) => l.price);
    const lone = base.zones.filter((z) => z.hi < base.price - base.atr && z.score < 3 && !own.some((o) => o < z.lo - 0.15 * base.atr && o > z.lo - 0.65 * base.atr)).sort((a, b) => b.mid - a.mid)[0];
    expect(lone).toBeDefined();
    const extra = [
      { price: lone.lo - 0.3 * base.atr, label: 'Bullish OB', w: 1.5 },
      { price: lone.lo - 0.5 * base.atr, label: 'MSNR support', w: 1.5 },
    ];
    const p = buildTradePlan(bars, ROW, { extra, p: { aPlusOnly: false } })!;
    const z = p.zones.find((x) => x.members.some((m) => m.label === 'Bullish OB'))!;
    expect(z.members.some((m) => m.label === 'MSNR support')).toBe(true);
    // Two 1.5 levels would add 3; indicator levels add at most IND_CAP (2).
    expect(z.score).toBeCloseTo(lone.score + 2, 9);
    // A copy of a Kumo level adds nothing; a level far from price is ignored.
    const dup = buildTradePlan(bars, ROW, { extra: [{ price: base.vwap, label: 'VWAP', w: 2 }, { price: base.price * 3, label: 'far', w: 2 }] })!;
    expect(dup.levels.filter((l) => l.kind === 'ind')).toHaveLength(0);
  });

  it('needs at least 20 candles', () => {
    expect(buildTradePlan(twoDays().slice(0, 10), ROW)).toBeUndefined();
  });

  it('narrative and prompt carry only the computed numbers and each indicator’s meaning', () => {
    const p = buildTradePlan(twoDays(), ROW)!;
    const lines = planNarrative(p, ['TM VP Suite']);
    expect(lines[0]).toMatch(/^Bias bullish/);
    const meaning = knowledgeFor('TM VP Suite')!;
    const pr = planPrompt(p, { symbol: 'ES', tf: '5m', active: [{ name: 'TM VP Suite', meaning }] });
    expect(pr.system).toMatch(/Use ONLY the numbers/);
    expect(pr.system).toMatch(/## A\+ plan/);
    const data = JSON.parse(pr.user.slice(pr.user.indexOf('{')));
    expect(data.active_indicators[0].meaning.measures).toMatch(/POC/);
    expect(data.price).toBe(p.price);
  });
});

describe('Kumo Plan backtest', () => {
  const day3 = twoDays()
    .slice(288)
    .map((b, k) => fb(DAY0 + 2 * 86_400_000 + k * M5, b.open + 5, b.high + 5, b.low + 5, b.close + 5));
  const bars = [...twoDays(), ...day3];

  it('walk-forward: setups found on a prefix are identical to the full run (no look-ahead)', () => {
    const full = backtestPlans(bars, ROW);
    const cut = 400;
    const part = backtestPlans(bars.slice(0, cut), ROW);
    const early = full.filter((t) => t.iSignal < cut);
    const key = (t: (typeof full)[number]) => [t.iSignal, t.dir, t.zoneLo, t.zoneHi, t.stop];
    expect(part.map(key)).toEqual(early.map(key));
  });

  it('only A+ setups; results add up', () => {
    const tr = backtestPlans(bars, ROW, { bt: { exitAt: 2 } });
    expect(tr.length).toBeGreaterThan(0);
    expect(tr.some((t) => t.iFill !== undefined)).toBe(true);
    expect(tr.every((t) => t.grade === 'A+')).toBe(true);
    for (const t of tr) {
      if (t.iFill !== undefined) expect(t.iFill).toBeGreaterThan(t.iSignal);
      if (t.outcome === 'T2') expect(t.r).toBeCloseTo((t.dir * (t.targets[1].price - t.entry)) / Math.abs(t.entry - t.stop), 6);
      if (t.outcome === 'stop') expect(t.r).toBeLessThan(0);
      if (t.outcome === 'expired') expect(t.iFill).toBeUndefined();
    }
    const st = btPlanStats(tr);
    expect(st.setups).toBe(tr.length);
    expect(st.filled).toBe(tr.filter((t) => t.iFill !== undefined).length);
  });
});

describe('indicator knowledge and the active-indicator board', () => {
  it('knows the main families and returns undefined for unknown names', () => {
    expect(knowledgeFor('VWAP + VP')?.name).toMatch(/Volume profile/);
    expect(knowledgeFor('Drift VWAP')?.name).toMatch(/VWAP/);
    expect(knowledgeFor('Step NR4')?.implies).toMatch(/Compression/);
    expect(knowledgeFor('CRT')?.read).toMatch(/CRL/);
    expect(knowledgeFor('Something unheard of')).toBeUndefined();
  });

  it('lists the rules checkers drawn recently, newest first, and routes Kumo Plan alerts', () => {
    publishRules('Test A', 'A head', ['a1'], 1000);
    publishRules('Test B', 'B head', ['b1'], 2000);
    const r = activeRules(2500).filter((x) => x.strategy.startsWith('Test'));
    expect(r.map((x) => x.strategy)).toEqual(['Test B', 'Test A']);
    expect(activeRules(2000 + 11 * 60_000).some((x) => x.strategy.startsWith('Test'))).toBe(false);
    expect(strategyOfText('Kumo Plan · ES · BUY @ 5000 · SL 4990')).toBe('Kumo Plan');
  });
});
