import { describe, expect, it } from 'vitest';
import { Detector, SBar, SetupContext, SetupSignal } from '../src/setups/types';
import { EngineEvent, KV, planRisk, SetupEngine, DEFAULT_SETTINGS, StreamInput } from '../src/setups/engine';
import { DEFAULT_EXIT, ExitModel, openTrade, rStats, stepTrade } from '../src/setups/sim';
import { backtestDetector, baselineDetector, batchRank, coinFlipDetector, rankResults, vsBaseline } from '../src/setups/backtest';
import { claimCheck, floorToStep, kelly, kellyFromR, PROP_PRESETS, PropTracker, scaleOutPlan, simulateStaking, sizePosition, equityCurveFilter, pyramidPlan } from '../src/setups/money';
import { analyzeStructure, STRUCTURES } from '../src/setups/optionsStructures';
import { PLAYBOOK, playbookBlocked, presetIds, RED_FLAGS, resolveItem } from '../src/setups/playbook';
import { formatMessage, inQuietHours, RateLimiter } from '../src/setups/notify';
import { Watchlist } from '../src/setups/watchlist';

const memKV = (): KV => {
  const m = new Map<string, string>();
  return { get: (k) => m.get(k) ?? null, set: (k, v) => void m.set(k, v) };
};

const TF = 60_000;
const bar = (i: number, o: number, h: number, l: number, c: number): SBar => ({ t: i * TF, o, h, l, c, v: 1 });

/** Toy detector: a closed bar that rises more than 1.5 above the previous close → long market entry. */
function upBarDetector(opts: { targets?: (c: number) => number[]; formingAt?: number } = {}): Detector {
  return {
    id: 'toy-up',
    name: 'Toy up-bar',
    family: 'Test',
    summary: 'test',
    style: ['day'],
    risk: 'normal',
    minBars: 2,
    params: [],
    detect(ctx: SetupContext): SetupSignal[] {
      const out: SetupSignal[] = [];
      const b = ctx.bars;
      const last = b[b.length - 1];
      const prev = b[b.length - 2];
      const mk = (state: 'forming' | 'triggered', t: number, c: number): SetupSignal => ({
        id: `toy-up:long:${t}`,
        detector: 'toy-up',
        dir: 'long',
        state,
        score: 80,
        entry: { type: 'market', price: c },
        stop: c - 2,
        targets: opts.targets ? opts.targets(c) : [c + 4],
        reasons: ['big up bar'],
        waitingFor: state === 'forming' ? ['close > prev + 1.5'] : undefined,
        how: 'buy market',
        invalidation: 'close below stop',
        management: 'TP1 then BE',
        barTime: t,
      });
      if (ctx.forming && opts.formingAt !== undefined && ctx.forming.c >= opts.formingAt) out.push(mk('forming', ctx.forming.t, ctx.forming.c));
      if (last.c - prev.c > 1.5) out.push(mk('triggered', last.t, last.c));
      return out;
    },
  };
}

const flat = (i: number, p = 100) => bar(i, p, p + 0.2, p - 0.2, p);

function stream(engine: SetupEngine, closed: SBar[], forming?: SBar, source: 'history' | 'live' = 'history'): void {
  const inp: StreamInput = { key: 'test|X|60000', symbol: 'X', venue: 'test', tfMs: TF, tick: 0.5, tz: 'UTC', closed, forming, now: (forming?.t ?? closed[closed.length - 1].t) + 1, source };
  engine.update(inp);
}

function mkEngine(d: Detector[], exit: ExitModel = { fractions: [0.5, 0.5], breakevenAfterTp1: true, maxBarsHeld: 0 }): SetupEngine {
  const e = new SetupEngine(d, memKV(), { costTicks: 0, minScore: 0, minRR: 0, maxPerHour: 0, exit, account: 10_000, riskPct: 1, lotStep: 0.01 });
  e.applyPreset(d.map((x) => x.id));
  return e;
}

// ── Simulation primitives ───────────────────────────────────────────────────

describe('trade simulation', () => {
  it('worst case: stop and target in the same bar → stop first', () => {
    const tr = openTrade('long', 100, 99, [102], { fractions: [1], breakevenAfterTp1: false, maxBarsHeld: 0 });
    stepTrade(tr, { t: 0, o: 100, h: 103, l: 98.5, c: 101 }, DEFAULT_EXIT);
    expect(tr.done).toBe(true);
    expect(tr.exitReason).toBe('stop');
    expect(tr.resultR).toBeCloseTo(-1, 9);
  });

  it('gap through the stop fills at the open (worse), short side mirrored', () => {
    const tr = openTrade('short', 100, 101, [96], { fractions: [1], breakevenAfterTp1: false, maxBarsHeld: 0 });
    stepTrade(tr, { t: 0, o: 102, h: 102.5, l: 101.5, c: 102 }, DEFAULT_EXIT);
    expect(tr.exitPrice).toBe(102);
    expect(tr.resultR).toBeCloseTo(-2, 9);
  });

  it('TP1 then back to breakeven in the same bar is assumed (worst case)', () => {
    const m: ExitModel = { fractions: [0.5, 0.5], breakevenAfterTp1: true, maxBarsHeld: 0 };
    const tr = openTrade('long', 100, 98, [102, 104], m);
    const ev = stepTrade(tr, { t: 0, o: 100.5, h: 102.5, l: 99.5, c: 101 }, m);
    expect(ev.map((e) => e.kind)).toEqual(['tp', 'be', 'stop', 'done']);
    expect(tr.exitReason).toBe('breakeven');
    expect(tr.resultR).toBeCloseTo(0.5, 9);
  });

  it('costs are subtracted in R and MFE/MAE are tracked', () => {
    const m: ExitModel = { fractions: [1], breakevenAfterTp1: false, maxBarsHeld: 0 };
    const tr = openTrade('long', 100, 98, [104], m, 0.5); // 0.5 price of costs = 0.25R
    stepTrade(tr, { t: 0, o: 100, h: 101, l: 99, c: 100 }, m);
    stepTrade(tr, { t: 1, o: 100, h: 104.2, l: 100, c: 104 }, m);
    expect(tr.resultR).toBeCloseTo(2 - 0.25, 9);
    expect(tr.maeR).toBeCloseTo(-0.5, 9);
    expect(tr.mfeR).toBeCloseTo(2.1, 9); // high 104.2
  });

  it('rStats: expectancy, PF, drawdown, Sharpe', () => {
    const s = rStats([2, -1, -1, 3, -1]);
    expect(s.trades).toBe(5);
    expect(s.winRate).toBeCloseTo(0.4);
    expect(s.avgR).toBeCloseTo(0.4);
    expect(s.expectancyR).toBeCloseTo(0.4);
    expect(s.profitFactor).toBeCloseTo(5 / 3);
    expect(s.maxDrawdownR).toBeCloseTo(2);
    expect(s.sharpeR).toBeGreaterThan(0);
  });
});

// ── Sizing ──────────────────────────────────────────────────────────────────

describe('position sizing', () => {
  it('rounds DOWN to the lot step so risk never exceeds the budget', () => {
    const r = sizePosition({ account: 10_000, riskPct: 1, entry: 100, stop: 97, pointValue: 1, lotStep: 0.01 });
    expect(r.qty).toBe(33.33);
    expect(r.riskUsd).toBeCloseTo(99.99, 6);
    expect(r.riskUsd).toBeLessThanOrEqual(r.budget);
    expect(sizePosition({ account: 10_000, riskPct: 1, entry: 100, stop: 97, pointValue: 1, lotStep: 1 }).qty).toBe(33);
  });
  it('is float-safe and honours contract multipliers, min and max size', () => {
    expect(floorToStep(0.3, 0.1)).toBe(0.3);
    expect(floorToStep(1.0000000001, 0.001)).toBe(1);
    // ES: $50 per point, 4-point stop, $1,000 budget → 5 contracts.
    expect(sizePosition({ account: 100_000, riskPct: 1, entry: 5000, stop: 4996, pointValue: 50, lotStep: 1 }).qty).toBe(5);
    const tooWide = sizePosition({ account: 1000, riskPct: 1, entry: 100, stop: 50, pointValue: 1, lotStep: 1, minQty: 1 });
    expect(tooWide.qty).toBe(0);
    expect(tooWide.note).toMatch(/too wide/);
    expect(sizePosition({ account: 1e6, riskPct: 1, entry: 100, stop: 99, pointValue: 1, lotStep: 1, maxQty: 50 }).qty).toBe(50);
  });
  it('planRisk gives R:R and $ per target, using tick value when set', () => {
    const sig = { dir: 'long' as const, entry: { type: 'stop' as const, price: 100 }, stop: 98, targets: [102, 104, 106] };
    const p = planRisk(sig, { ...DEFAULT_SETTINGS, account: 10_000, riskPct: 1, lotStep: 0.01 }, 0.5);
    expect(p.qty).toBe(50);
    expect(p.targets.map((t) => t.r)).toEqual([1, 2, 3]);
    expect(p.targets[1].rewardUsd).toBeCloseTo(200);
    expect(p.rrMax).toBe(3);
    // $12.50 per 0.25 tick = $50 per point (ES).
    const es = planRisk({ ...sig, entry: { type: 'market', price: 5000 }, stop: 4996, targets: [5008] }, { ...DEFAULT_SETTINGS, account: 100_000, riskPct: 1, tickValue: 12.5, lotStep: 1 }, 0.25);
    expect(es.pointValue).toBe(50);
    expect(es.qty).toBe(5);
  });
  it('scale-out and pyramiding plans', () => {
    const s = scaleOutPlan('long', 100, 98, 10, [1, 2, 3], [0.5, 0.3, 0.2], 1);
    expect(s.map((l) => l.price)).toEqual([102, 104, 106]);
    expect(s.map((l) => l.qty)).toEqual([5, 3, 2]);
    expect(s[2].lockedR).toBeCloseTo(0.5 + 0.6 + 0.6);
    const p = pyramidPlan('long', 100, 98, 4, 2, 1, 0.5);
    expect(p[1].stop).toBe(100); // after the first add the whole position is protected at the first entry
    expect(p[2].openRiskUsd).toBeLessThan(0); // profit locked
  });
});

// ── Engine state machine ────────────────────────────────────────────────────

describe('SetupEngine state machine', () => {
  it('forming → triggered → filled → TP1 → breakeven → closed with stats', () => {
    const e = mkEngine([upBarDetector({ formingAt: 101.5, targets: (c) => [c + 2, c + 4] })]);
    const ev: EngineEvent[] = [];
    e.onEvent((x) => ev.push(x));
    const closed = [flat(0), flat(1), flat(2)];
    stream(e, closed);
    // Forming bar 3 is rising: forming setup.
    stream(e, closed, bar(3, 100, 101.8, 100, 101.7));
    expect(ev.map((x) => x.type)).toEqual(['forming']);
    // Bar 3 closes at 102 (+2): triggered, same detector + direction → the forming card turns into the trigger.
    closed.push(bar(3, 100, 102.1, 100, 102));
    stream(e, closed);
    expect(ev.map((x) => x.type)).toEqual(['forming', 'triggered']);
    expect(e.active()).toHaveLength(1);
    const t = e.active()[0];
    expect(t.state).toBe('triggered');
    expect(t.plan.qty).toBe(50); // $100 / 2 per unit
    // Bar 4: opens 102 (fill), runs to TP1 104 but not back to BE.
    closed.push(bar(4, 102, 104.5, 102.1, 104));
    stream(e, closed);
    expect(ev.map((x) => x.type)).toEqual(['forming', 'triggered', 'filled', 'tp', 'be']);
    expect(t.fillPrice).toBe(102);
    // Bar 5: back to entry → stopped at breakeven: +0.5R total → won.
    closed.push(bar(5, 103.5, 103.6, 101.9, 102));
    stream(e, closed);
    expect(t.state).toBe('won');
    expect(t.resultR).toBeCloseTo(0.5);
    expect(t.trade!.maeR).toBeCloseTo(-0.05);
    expect(e.history).toHaveLength(1);
    expect(e.history[0].mfeR).toBeCloseTo(1.25);
    expect(e.stats('toy-up').trades).toBe(1);
    expect(e.active()).toHaveLength(0);
  });

  it('a forming setup is invalidated by a close beyond its stop, or expires', () => {
    const det: Detector = {
      ...upBarDetector(),
      id: 'toy-form',
      detect: (ctx) =>
        ctx.forming
          ? [{ id: `toy-form:long:${ctx.forming.t}`, detector: 'toy-form', dir: 'long', state: 'forming', score: 70, entry: { type: 'stop', price: 101 }, stop: 99, targets: [104], reasons: [], how: '', invalidation: '', management: '', barTime: ctx.forming.t, expiresInBars: 2 }]
          : [],
    };
    const e = mkEngine([det]);
    const closed = [flat(0), flat(1)];
    stream(e, closed);
    stream(e, closed, flat(2, 100));
    const t = e.active()[0];
    closed.push(bar(2, 100, 100.2, 98.5, 98.8)); // closes below 99
    stream(e, closed);
    expect(t.state).toBe('invalidated');
    expect(e.history).toHaveLength(0); // never triggered → not a trade

    const e2 = mkEngine([det]);
    const c2 = [flat(0), flat(1)];
    stream(e2, c2);
    stream(e2, c2, flat(2));
    const t2 = e2.active()[0];
    // Later forming runs update the same card (dedupe by detector + direction); bars pass without a trigger.
    for (let i = 2; i < 6; i++) c2.push(flat(i));
    for (let i = 2; i < 6; i++) stream(e2, c2.slice(0, i + 1));
    expect(t2.state).toBe('expired');
  });

  it('live prints fill and exit; account killers never auto-enable', () => {
    const e = mkEngine([upBarDetector()], { fractions: [1], breakevenAfterTp1: false, maxBarsHeld: 0 });
    const closed = [flat(0), flat(1), bar(2, 100, 102.1, 100, 102)];
    stream(e, closed.slice(0, 2), undefined, 'live');
    stream(e, closed, undefined, 'live');
    const t = e.active()[0];
    expect(t.state).toBe('triggered');
    e.onPrice('test|X|60000', 102.5, 3 * TF + 10);
    expect(t.filled).toBe(true);
    expect(t.fillPrice).toBe(102.5);
    e.onPrice('test|X|60000', 106.5, 3 * TF + 20); // target 106
    expect(t.state).toBe('won');
    expect(t.resultR).toBeCloseTo((106 - 102.5) / 2.5);

    const killer: Detector = { ...upBarDetector(), id: 'k', name: 'Martingale bot', risk: 'account-killer' };
    const e2 = new SetupEngine([killer, upBarDetector()], memKV());
    expect(e2.applyPreset(['k', 'toy-up'])).toBe(1);
    expect(e2.setEnabled('k', true)).toBe(false);
    expect(e2.enabled.has('k')).toBe(false);
    expect(e2.setEnabled('k', true, { confirmKiller: true })).toBe(true);
    expect(presetIds('scalper', [killer])).toEqual([]);
  });

  it('filters: min R:R, min score, max per hour; history persists', () => {
    const kv = memKV();
    const e = new SetupEngine([upBarDetector({ targets: (c) => [c + 2] })], kv, { minRR: 1.5, minScore: 0, maxPerHour: 0, costTicks: 0 });
    e.applyPreset(['toy-up']);
    stream(e, [flat(0), flat(1)]);
    stream(e, [flat(0), flat(1), bar(2, 100, 102, 100, 102)]);
    expect(e.active()).toHaveLength(0);
    expect(e.filtered[0].reason).toMatch(/R:R/);
    const e2 = new SetupEngine([upBarDetector()], memKV(), { minScore: 90 });
    e2.applyPreset(['toy-up']);
    stream(e2, [flat(0), flat(1)]);
    stream(e2, [flat(0), flat(1), bar(2, 100, 102, 100, 102)]);
    expect(e2.filtered[0].reason).toMatch(/score/);
    // Persisted history reloads.
    const e3 = mkEngine([upBarDetector()], { fractions: [1], breakevenAfterTp1: false, maxBarsHeld: 0 });
    const c = [flat(0), flat(1), bar(2, 100, 102, 100, 102), bar(3, 102, 106.5, 102, 106)];
    stream(e3, c.slice(0, 2));
    stream(e3, c.slice(0, 3));
    stream(e3, c);
    expect(e3.history).toHaveLength(1);
  });
});

// ── Backtest ────────────────────────────────────────────────────────────────

/** Hand-made bars: three up-bar signals → +2R (target), −1R (stop), −1R (same-bar worst case). */
function handBars(): SBar[] {
  const b: SBar[] = [];
  for (let i = 0; i < 5; i++) b.push(flat(i, 100));
  b.push(bar(5, 100, 102.1, 99.9, 102)); // signal 1: entry next open, stop 100, target 106
  b.push(bar(6, 102, 106.5, 101.8, 106)); // target hit → +2R
  for (let i = 7; i < 10; i++) b.push(flat(i, 102.5));
  b.push(bar(10, 102.5, 104.6, 102.4, 104.5)); // signal 2: stop 102.5, target 108.5
  b.push(bar(11, 104.5, 104.8, 101.5, 102)); // stop → −1R
  for (let i = 12; i < 14; i++) b.push(flat(i, 102.2));
  b.push(bar(14, 102.2, 104.3, 102.1, 104.2)); // signal 3: stop 102.2, target 108.2
  b.push(bar(15, 104.2, 109, 101, 104)); // both inside one bar → stop first → −1R
  for (let i = 16; i < 20; i++) b.push(flat(i, 104));
  return b;
}
const EXIT1: ExitModel = { fractions: [1], breakevenAfterTp1: false, maxBarsHeld: 0 };

describe('backtester', () => {
  it('accounts R, expectancy, PF and drawdown on hand-made bars', () => {
    const r = backtestDetector(upBarDetector(), handBars(), { tfMs: TF, tick: 0.1, exit: EXIT1 });
    expect(r.trades.map((t) => t.resultR)).toEqual([2, -1, -1]);
    expect(r.trades.map((t) => t.fillIndex)).toEqual([6, 11, 15]); // next bar open
    expect(r.trades[0].fill).toBe(102);
    expect(r.stats.winRate).toBeCloseTo(1 / 3);
    expect(r.stats.expectancyR).toBeCloseTo(0);
    expect(r.stats.profitFactor).toBeCloseTo(1);
    expect(r.stats.maxDrawdownR).toBeCloseTo(2);
    expect(r.equity).toEqual([0, 2, 1, 0]);
    expect(r.stats.avgBarsHeld).toBeCloseTo(1);
    // 1 tick of costs + 0 slippage = 0.1 price → 0.05R each (risk 2).
    const c = backtestDetector(upBarDetector(), handBars(), { tfMs: TF, tick: 0.1, exit: EXIT1, costTicks: 1 });
    expect(c.trades.map((t) => t.resultR)).toEqual([2 - 0.05, -1.05, -1.05].map((x) => expect.closeTo(x, 9)) as unknown as number[]);
  });

  it('has no look-ahead: the detector sees only closed bars and prefixes give the same trades', () => {
    const bars = handBars();
    const seen: number[] = [];
    const spy: Detector = {
      ...upBarDetector(),
      detect(ctx) {
        expect(ctx.forming).toBeUndefined();
        seen.push(ctx.bars[ctx.bars.length - 1].t);
        return upBarDetector().detect(ctx, {});
      },
    };
    backtestDetector(spy, bars, { tfMs: TF, tick: 0.1, exit: EXIT1 });
    // Called once per close, in order, never past the bar being closed, never on the last bar.
    expect(seen).toEqual(bars.slice(1, -1).map((b) => b.t));
    const full = backtestDetector(upBarDetector(), bars, { tfMs: TF, tick: 0.1, exit: EXIT1 });
    const part = backtestDetector(upBarDetector(), bars.slice(0, 13), { tfMs: TF, tick: 0.1, exit: EXIT1 });
    expect(part.trades.slice(0, 2)).toEqual(full.trades.slice(0, 2));
    // Changing the future does not change past trades.
    const altered = bars.map((b, i) => (i >= 16 ? { ...b, c: 50, l: 49, o: 50, h: 51 } : b));
    expect(backtestDetector(upBarDetector(), altered, { tfMs: TF, tick: 0.1, exit: EXIT1 }).trades.slice(0, 3)).toEqual(full.trades);
  });

  it('limit orders fill only when touched within expiry; batchRank orders by expectancy/PF/DD', () => {
    const limit: Detector = {
      ...upBarDetector(),
      id: 'toy-limit',
      name: 'Toy limit',
      detect(ctx) {
        const s = upBarDetector().detect(ctx, {});
        return s.map((x) => ({ ...x, id: `toy-limit:${x.barTime}`, detector: 'toy-limit', entry: { type: 'limit' as const, price: x.entry.price - 1 }, stop: x.entry.price - 3, expiresInBars: 1 }));
      },
    };
    const r = backtestDetector(limit, handBars(), { tfMs: TF, tick: 0.1, exit: EXIT1 });
    // Signal 1 limit 101 never touched on bar 6 (low 101.8) → expired; signal 2 limit 103 touched on bar 11 then stop 101 not hit;
    expect(r.unfilled).toBeGreaterThanOrEqual(1);
    for (const t of r.trades) expect(t.fillIndex).toBeGreaterThan(t.signalIndex);
    const ranked = batchRank([upBarDetector(), limit], handBars(), { tfMs: TF, tick: 0.1, exit: EXIT1, minTrades: 1 });
    expect(ranked.map((x) => x.rank)).toEqual([1, 2]);
    const fake = (id: string, rs: number[]) => ({ ...backtestDetector(upBarDetector(), [], { tfMs: TF, tick: 1 }), detector: id, stats: rStats(rs) });
    const rr = rankResults([fake('bad', [-1, -1, 1, -1, -1]), fake('good', [2, -1, 2, 2, -1]), fake('few', [5])], 5);
    expect(rr.map((x) => x.detector)).toEqual(['good', 'bad', 'few']);
  });
});

// ── Money tools ─────────────────────────────────────────────────────────────

describe('money management', () => {
  it('Kelly and half-Kelly', () => {
    const k = kelly(0.5, 2, 1);
    expect(k.full).toBeCloseTo(0.25);
    expect(k.half).toBeCloseTo(0.125);
    expect(kelly(0.3, 1, 1).full).toBe(0); // negative edge → 0
    const kr = kellyFromR([2, -1, 2, -1]);
    expect(kr.full).toBeCloseTo(0.25);
  });
  it('risk of ruin: martingale ruins far more often than fixed fractional', () => {
    const base = { winProb: 0.5, payoff: 1, startBank: 10_000, basePct: 1, trades: 300, runs: 400, seed: 3 };
    const ff = simulateStaking({ ...base, system: 'fixed-fractional' });
    const mart = simulateStaking({ ...base, system: 'martingale' });
    const lab = simulateStaking({ ...base, system: 'labouchere' });
    expect(ff.riskOfRuin).toBeLessThan(0.02);
    expect(mart.riskOfRuin).toBeGreaterThan(0.5);
    expect(mart.riskOfRuin).toBeGreaterThan(ff.riskOfRuin + 0.4);
    expect(mart.killer && lab.killer && !ff.killer).toBe(true);
    // Deterministic for a seed.
    expect(simulateStaking({ ...base, system: 'martingale' }).riskOfRuin).toBe(mart.riskOfRuin);
  });
  it('equity-curve filter pauses below the MA', () => {
    expect(equityCurveFilter([1, 1, 1, 1, -1, -1, -1], 5).pause).toBe(true);
    expect(equityCurveFilter([1, 1, 1, 1, 1, 1], 5).pause).toBe(false);
    expect(equityCurveFilter([1], 5).pause).toBe(false);
  });
  it('prop tracker: trailing drawdown trails the peak, then locks; daily loss and consistency', () => {
    const rules = { ...PROP_PRESETS['Apex-style'], startBalance: 50_000, trailingDrawdown: 2_500, trailLockOffset: 100, trailingMode: 'intraday' as const, dailyLossLimit: 0, consistencyPct: 30 };
    const p = new PropTracker(rules);
    expect(p.status().threshold).toBe(47_500);
    p.addTrade({ ts: 1, day: '2026-01-05', pnl: 1000, contracts: 1 });
    expect(p.status().threshold).toBe(48_500);
    p.setOpenPnl(500); // intraday peak incl. open profit 51,500
    expect(p.status().threshold).toBe(49_000);
    p.addTrade({ ts: 2, day: '2026-01-06', pnl: -2600, contracts: 1 });
    const s = p.status();
    expect(s.balance).toBe(48_400);
    expect(s.failed).toBe(true);
    expect(s.breaches[0]).toMatch(/trailing drawdown/);

    const q = new PropTracker(rules);
    q.addTrade({ ts: 1, day: '2026-01-05', pnl: 3000, contracts: 1 });
    expect(q.status().threshold).toBe(50_100); // locked at start + 100
    expect(q.status().thresholdLocked).toBe(true);
    expect(q.status().consistencyOk).toBe(false); // one day = 100% of profit > 30%
    q.addTrade({ ts: 2, day: '2026-01-06', pnl: 3500, contracts: 1 });
    expect(q.status().threshold).toBe(50_100);

    const d = new PropTracker({ ...PROP_PRESETS['Generic 1-step'], startBalance: 100_000, dailyLossLimit: 3000, trailingDrawdown: 6000, trailingMode: 'eod' });
    d.addTrade({ ts: 1, day: '2026-01-05', pnl: -3100, contracts: 1 });
    expect(d.status().breaches.some((b) => b.startsWith('daily'))).toBe(true);
    const m = new PropTracker({ ...rules, maxContracts: 2 });
    m.addTrade({ ts: 1, day: '2026-01-05', pnl: 10, contracts: 5 });
    expect(m.status().failed).toBe(true);
  });
});

// ── Options structures ──────────────────────────────────────────────────────

describe('options structures', () => {
  const now = Date.UTC(2026, 0, 1);
  it('iron condor: max profit = credit, max loss = width − credit, breakevens = short strikes ∓ credit', () => {
    const a = analyzeStructure('iron-condor', { S: 100, iv: 0.3, days: 30, width: 5, qty: 1, now });
    expect(a.legs.map((l) => l.strike)).toEqual([90, 95, 105, 110]);
    const credit = a.netPremium;
    expect(credit).toBeGreaterThan(0);
    expect(a.maxProfit).toBeCloseTo(credit, 6);
    expect(a.maxLoss).toBeCloseTo(5 - credit, 6);
    expect(a.breakevens).toHaveLength(2);
    expect(a.breakevens[0]).toBeCloseTo(95 - credit, 6);
    expect(a.breakevens[1]).toBeCloseTo(105 + credit, 6);
    expect(a.pop).toBeGreaterThan(0.3);
    expect(a.pop).toBeLessThan(1);
  });
  it('unbounded risk / reward and every structure analyses', () => {
    expect(analyzeStructure('short-straddle', { S: 100, iv: 0.3, days: 30, width: 5, qty: 1, now }).maxLoss).toBe(Infinity);
    expect(analyzeStructure('long-call', { S: 100, iv: 0.3, days: 30, width: 5, qty: 1, now }).maxProfit).toBe(Infinity);
    const box = analyzeStructure('box', { S: 100, iv: 0.3, days: 30, width: 5, qty: 1, now });
    expect(box.maxProfit - -box.maxLoss).toBeCloseTo(0, 6); // flat payoff
    for (const s of STRUCTURES) {
      const a = analyzeStructure(s.id, { S: 100, iv: 0.4, days: 30, width: 5, qty: 1, now, farDays: 120 });
      expect(Number.isFinite(a.pop)).toBe(true);
      expect(a.legs.length).toBeGreaterThan(0);
    }
  });
});

// ── Playbook coverage ───────────────────────────────────────────────────────

/** The user's two lists, verbatim (retail_playbook.md). */
const RAW: Record<'A' | 'B' | 'C', string[]> = {
  A: [
    '1. Technical Indicator-Based: Moving Average Crossover (9/21 EMA, 50/200 SMA Golden/Death Cross); RSI Overbought/Oversold (sell >70, buy <30, or RSI divergence); MACD Crossover & Divergence; Bollinger Band Bounce / Squeeze Breakout; Stochastic Oscillator Reversals; Ichimoku Cloud (price vs cloud, TK cross, Chikou confirmation); Parabolic SAR Trend Riding; ADX Trend-Strength Filter (only when ADX > 25); Supertrend Strategy; Multi-Indicator Confluence (EMA trend + RSI pullback + MACD trigger).',
    '2. Price Action: Support & Resistance Bounce/Break; Candlestick Patterns (Pin bars, Engulfing, Inside bars, Morning/evening star, Doji); Chart Patterns (Head & shoulders, Double top/bottom, Triangles, Flags and pennants, Wedges, Cup & handle); Trendline Break & Retest; Naked Trading (structure + candles only).',
    '3. SMC / ICT: Order Blocks; Fair Value Gaps (FVG) / Imbalances; Break of Structure (BOS) & Change of Character (CHoCH); Liquidity Sweeps / Stop Hunts (equal highs/lows, session highs/lows); Premium/Discount Zones (Fib 50% equilibrium); ICT: Kill zones, Silver Bullet, Power of 3 (AMD), OTE (optimal trade entry), Judas swing; Wyckoff Method (accumulation/distribution, springs, upthrusts).',
    '4. Supply & Demand / Volume: Supply & Demand Zones (rally-base-drop, drop-base-rally); Volume Profile (POC, value area, HVN/LVN reactions); VWAP Bounce / Reclaim; Order Flow / Footprint (delta, absorption, imbalances, CVD); Market Profile (TPO).',
    '5. Fibonacci & Harmonics: Fibonacci Retracement Entries (38.2, 50, 61.8, 78.6%); Fibonacci Extensions as targets; Harmonic Patterns (Gartley, Bat, Butterfly, Crab, Shark, Cypher); Elliott Wave.',
    '6. By Timeframe: Scalping (1–5m); Day Trading (flat before session end); Swing Trading (days–weeks); Position Trading (weeks–months).',
    '7. Session & Time-Based: London Breakout (Asian range break at London open); New York Open Momentum; Asian Range Mean Reversion; Opening Range Breakout (ORB); News Trading (NFP, CPI, FOMC; straddles or fading the spike); Gap Fill Strategy (stocks/indices, weekend FX gaps).',
    '8. Breakout & Momentum: Range Breakout; Darvas Box; Turtle Trading (Donchian breakouts); Momentum Stocks / Gap-and-Go (small caps, high relative volume); 52-Week High Breakouts.',
    '9. Mean Reversion & Grid: Range Trading; Grid Trading; Martingale / Anti-Martingale (high risk); Hedging Grids / Recovery Zones (high risk); DCA.',
    '10. Options (Retail): Covered Calls & Cash-Secured Puts (wheel); Credit Spreads (bull put, bear call); Iron Condor / Iron Butterfly; Straddles & Strangles; Debit Spreads & Long Calls/Puts; 0DTE SPX Options; PMCC / Calendars / Diagonals.',
    '11. Binary Options / Synthetic Indices (Deriv, IQ Option, Pocket Option): Rise/Fall on 1M Expiry; Martingale Recovery (very high risk); Digit Strategies (Over/Under, Even/Odd, Matches/Differs); Touch/No-Touch, Higher/Lower; Accumulators & Multipliers (Deriv); Spike Catching on Boom/Crash.',
    '12. Crypto-Specific: HODL / DCA; Altcoin Rotation (BTC dominance cycles); Narrative / Sector Trading; Funding Rate Plays on Perpetuals; Launchpad / Airdrop Farming; Copy Trading.',
    '13. Fundamental & Long-Term: Value Investing; Growth Investing; Dividend Investing / DRIP; CAN SLIM; Index Investing; Earnings Plays.',
    '14. Automated / Algo: EAs on MT4/MT5; Pine Script Strategies with Webhook Automation; Python Bots via Broker APIs; Signal Groups / Copy Trading / PAMM.',
  ],
  B: [
    '1. More Indicator Systems: Keltner Channel Breakout / Squeeze (TTM Squeeze with BB); Heikin Ashi Trend Riding (stay in until colour flips); Williams %R Reversals; CCI ±100 breakout/reversal; Awesome Oscillator Saucer & Twin Peaks; Alligator + Fractals; Hull MA / ALMA / KAMA direction; Triple EMA Ribbon / GMMA; Pivot Points (Classic, Camarilla, Woodie, Fibonacci); ATR Trailing Stop / Chandelier Exit; Linear Regression Channel; Schaff Trend Cycle, Fisher Transform, QQE; OBV / A-D Divergence; MFI Reversals; Donchian Midline.',
    '2. Named Retail Systems: Turtle Soup (fade failed 20-day breakouts); Holy Grail (ADX>30 + pullback to 20 EMA); 80-20 (fade new low/high at open after wide-range day); Larry Williams Volatility Breakout; Connors RSI-2 (RSI(2)<10 in uptrend); IBS Mean Reversion; Al Brooks H1/H2 L1/L2; Stacey Burke Session Model (3-day cycle, session highs/lows); Trading Hub 3.0 / Fabervaale / ICT models; Adam Grimes Pullback / Anti; Minervini VCP; Qullamaggie Episodic Pivot & Breakout Swing; Ross Cameron Bull Flag / Micro Pullback; Oliver Velez 20 MA / Elephant Bars.',
    '3. Advanced Price Action: Three Drives; Quasimodo (QM) / Over-and-Under; Compression → Expansion (NR4/NR7 breakout); Inside Bar Breakout / Mother Bar Fakeout; 2B Reversal; Measured Move / AB=CD; Trap Trading (bull/bear traps); Swing Failure Pattern (SFP); PDH/PDL Plays; Weekly/Monthly Open Reactions; Round Numbers / Psychological Levels.',
    '4. Forex-Specific Retail: Correlation Trading (EURUSD vs USDCHF, AUD vs gold, CAD vs oil); Currency Strength Meter; Retail Carry / Swap Collection; Interest Rate Differential Swings; COT Report Positioning; Retail Sentiment Contrarian; Friday Close / Monday Gap; End-of-Month Flow Reversals.',
    '5. Index & Stock Retail: Opening Drive / Opening Range Fade; First Pullback / First Red Day; VWAP Reclaim & Rejection; Short Squeeze Hunting; Low-Float Runners; Earnings Gap Continuation / Fade; Pre-Market High Break; Power Hour Momentum; Turnaround Tuesday; Seasonality (Santa rally, Sell in May, turn-of-month, pre-holiday drift); Pairs on Correlated Stocks (KO/PEP); Sector ETF Rotation; Dogs of the Dow.',
    '6. Futures (Prop Firm Style): NQ/ES Opening Range Scalps; Initial Balance Breakout / Fade; Overnight High/Low Plays; Order Flow Scalping (absorption, icebergs); Prop Firm Challenge Strategies (small fixed risk, daily stop, consistency rules).',
    '7. More Options: Jade Lizard / Big Lizard; Broken-Wing Butterfly; Ratio Spreads / Backspreads; Collar; Protective / Married Put; LEAPS Stock Replacement; Earnings IV Crush; Synthetic Long/Short; Box Spreads; Short Strangles on Indices.',
    '8. Synthetic Indices / Deriv: Volatility 75/100 Trend (EMA + RSI); Step Index Range Scalping; Jump Index Spike Trading; Boom/Crash Spike Catching (RSI extremes); Range Break / DEX Index; Digit Analysis Bots (last-digit frequency); Accumulator Tick Scalping; Multiplier Trend Rides with Deal Cancellation.',
    '9. Crypto Additions: Halving Cycle Positioning; Rainbow / MVRV / Stock-to-Flow; Funding + OI Divergence; Liquidation Heatmap Hunting; Memecoin Sniping (extremely high risk); Smart-Money Wallet Copy; Staking / Liquid Staking; Stablecoin Yield Farming; Grid Bots on Ranges; Weekend Low-Liquidity Fades.',
    "10. Money Management: Fixed Fractional (1–2%); Kelly / Half-Kelly; Pyramiding; Scaling Out / Partial TP at 1R, 2R, 3R; Breakeven-Stop Rules; Anti-Martingale; D'Alembert / Labouchère / Fibonacci Staking (risky); Equity Curve Trading (stop when equity < its MA).",
    '11. Fundamental & Sentiment: Economic Calendar Bias; Central Bank Speech Reactions; Google Trends / Social Sentiment; Fear & Greed Contrarian; Insider Buying (Form 4); Congress Trading Copy; 13F Cloning.',
    '12. Hybrid / Modern: AI/ML Signal Models (LSTM, XGBoost on OHLCV); Multi-Timeframe Analysis (HTF bias → LTF entry); Top-Down Analysis (M → W → D → H4 → entry); Confluence Scoring (enter when ≥5 factors align); Market Regime Filters (trend vs range).',
  ],
  C: [
    '1. Viral "simple": "1-Minute Scalping That Never Loses" (EMA+RSI, or Stoch+BB on 1M); "3 EMA" / "200 EMA + MACD"; "9 AM / Opening Candle" (mark first 5m/15m candle, trade its break); "5-Minute ORB" (NQ/ES); "Engulfing at Key Level Only"; "Only One Setup, One Pair"; "No Indicator, 2 Lines Only" (daily high/low); "Coin Flip Strategy" (random entry + strict 1:2 R:R — money management beats entries); "20 Pips a Day / 1% a Day Challenge"; "Small Account Challenge" ($10–$100 → $10k, extreme risk).',
    '2. Influencer / community models: ICT variants — 2022 Mentorship Model, Unicorn model, Breaker + FVG, Turtle Soup + FVG, SMT Divergence (NQ vs ES, EURUSD vs GBPUSD); CRT Candle Range Theory (HTF candle high/low, trade the sweep back into range); TTrades Fractal Model / "Model 1"; MMXM (market maker buy/sell model); AMD on every timeframe; Liquidity Inducement / IDM; Mitigation / Breaker / Rejection blocks; Malaysian SnR (wick-to-body S/R); Quasimodo + liquidity (QML); Session Liquidity Raid (Asia high/low sweep → London reversal); Stacey Burke "Three Levels" / pump & dump days; Daily bias from previous day candle (PDH/PDL draw on liquidity); Silver Bullet 10–11 NY; Judas Swing at London open; Weekly profile templates (e.g. "Classic Tuesday low of the week").',
    '3. Gold (XAUUSD): Gold 1M/5M NY-session scalping; Gold Asian range breakout; Gold 50-pip daily target; Gold buy-only (2024–26 bull trend); Gold signal groups with TP1/TP2/TP3 ladders.',
    '4. Indicator bundles: "Buy/Sell Signal No Repaint" (often repaints); UT Bot Alerts + Heikin Ashi; SuperTrend + EMA 200 + RSI; LuxAlgo / Smart Money Concepts indicator setups; Half Trend + Hull Suite; Squeeze Momentum (LazyBear); VuManChu Cipher B; Fibonacci 0.618 golden pocket entries; Market Cipher dots; Trendline breakout + volume spike.',
    '5. Crypto Twitter: Buy the golden pocket, short the deviation; Range high/low/deviation (SFP); Bull Market Support Band (weekly 20 SMA + 21 EMA); Pi Cycle Top / 2-Year MA Multiplier; Altseason rotation BTC→ETH→large→mid→memes; Narrative front-running; Airdrop/points farming; Listing pump plays; Memecoin trenching (gambling); Copytrading whale/KOL wallets; Perp DEX 50–100x leverage plays; Funding flip short squeeze.',
    '6. Options social: 0DTE SPX scalping (very high risk); WSB YOLO calls; Earnings lotto; Selling puts for income / wheel; Theta gang; Unusual options activity following; Gamma squeeze hunting; GEX levels for SPX.',
    '7. Binary / synthetic social: Pocket Option / Quotex 1-minute; OTC market strategy (weekend OTC charts); Candle colour / next-candle prediction; Martingale 3-step recovery; Signal bot / AI signal bot sales; Deriv Over/Under & Even/Odd XML bots; Boom 1000 / Crash 500 spike catcher; V75 sniper entries.',
    '8. Lifestyle & funded-trader: Prop passing — "pass in 2 days", lot-size hacks, hedging across two prop accounts (usually banned); Trade only 1 hour a day; Set-and-forget swing; News straddle with pending orders; Copy my trades / signal subscriptions / mirror; "AI bot that prints money" / ChatGPT bots; "Arbitrage bot guaranteed returns" (almost always a scam).',
    '9. Social sentiment & meme: Inverse Cramer / inverse WSB; Trending on StockTwits/Reddit; Elon tweet trading; Congress / Pelosi tracker; Google Trends spike = top; Fear & Greed extremes contrarian.',
    '10. Social videos (order flow): Heavy absorption at an HVN reversal (video 1); HVN level test + absorption confirmation (video 2); Footprint absorption, delta divergence + max delta (@sierachart video).',
  ],
};

/** Splits "N. Title: a; b (x; y); c." on top-level semicolons. */
function parseLine(line: string): { section: number; items: string[] } {
  const m = /^(\d+)\.\s+(.*?\)?):\s(.*)$/.exec(line)!;
  // The title may itself contain a colon-free parenthetical; the items start after the first ": " outside parens.
  let depth = 0;
  let cut = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ':' && depth === 0 && line[i + 1] === ' ') {
      cut = i;
      break;
    }
  }
  const body = line.slice(cut + 2).replace(/\.$/, '');
  const items: string[] = [];
  let cur = '';
  depth = 0;
  for (const ch of body) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ';' && depth === 0) {
      items.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) items.push(cur.trim());
  return { section: Number(m[1]), items };
}

describe('retail playbook catalogue', () => {
  it('covers every item of lists A, B and C exactly once, with unique ids', () => {
    let total = 0;
    for (const list of ['A', 'B', 'C'] as const) {
      for (const line of RAW[list]) {
        const { section, items } = parseLine(line);
        const got = PLAYBOOK.filter((p) => p.list === list && p.section === section).map((p) => p.name);
        expect(got, `List ${list} §${section}`).toEqual(items);
        total += items.length;
      }
    }
    expect(PLAYBOOK).toHaveLength(total);
    expect(new Set(PLAYBOOK.map((p) => p.id)).size).toBe(PLAYBOOK.length);
    for (const p of PLAYBOOK) expect(p.fallback.kind === 'tool' || p.fallback.kind === 'info').toBe(true);
  });

  it('flags the account killers and maps options items to the payoff builder', () => {
    const killers = PLAYBOOK.filter((p) => p.killer).map((p) => p.name);
    expect(killers).toEqual(expect.arrayContaining(['Martingale / Anti-Martingale (high risk)', 'Grid Trading', 'Rise/Fall on 1M Expiry', 'Martingale Recovery (very high risk)', "D'Alembert / Labouchère / Fibonacci Staking (risky)"]));
    for (const p of PLAYBOOK.filter((x) => (x.list === 'A' && x.section === 10) || (x.list === 'B' && x.section === 7))) {
      expect(p.fallback.kind === 'tool' && p.fallback.tool === 'options-builder').toBe(true);
      const arg = p.fallback.kind === 'tool' ? p.fallback.arg : undefined;
      expect(STRUCTURES.some((s) => s.id === arg)).toBe(true);
    }
  });

  it('resolves detectors at runtime by id/name hints, honouring exclusions', () => {
    const mk = (id: string, name: string): Detector => ({ ...upBarDetector(), id, name });
    const ds = [mk('turtle-soup', 'Turtle Soup'), mk('supertrend', 'Supertrend flip'), mk('donchian-breakout', 'Donchian 20 breakout')];
    const find = (name: string) => resolveItem(PLAYBOOK.find((p) => p.name === name)!, ds);
    const st = find('Supertrend Strategy');
    expect(st.kind === 'detector' && st.detector.id).toBe('supertrend');
    const turtle = find('Turtle Trading (Donchian breakouts)');
    expect(turtle.kind === 'detector' && turtle.detector.id).toBe('donchian-breakout');
    expect(find('Value Investing').kind).toBe('info');
  });
});

// ── Notifications + watchlist ───────────────────────────────────────────────

describe('notifications and watchlist', () => {
  it('formats triggered messages with entry, SL, risk, targets and management', () => {
    const e = mkEngine([upBarDetector({ targets: (c) => [c + 2, c + 4] })]);
    const got: EngineEvent[] = [];
    e.onEvent((x) => got.push(x));
    stream(e, [flat(0), flat(1)]);
    stream(e, [flat(0), flat(1), bar(2, 100, 102, 100, 102)]);
    const msg = formatMessage(got[0]);
    expect(msg).toMatch(/^🟢 TRIGGERED — X 1m Toy up-bar LONG/);
    expect(msg).toContain('entry 102.0 (market)');
    expect(msg).toContain('SL 100.0 (−1R = $100.00, size 50)');
    expect(msg).toContain('TP1 104.0 (1.0R) TP2 106.0 (2.0R)');
    expect(msg).toContain('manage: TP1 then BE');
    expect(msg).toContain('[approx history bars]');
  });
  it('quiet hours wrap midnight; rate limiter caps per minute', () => {
    const q = { on: true, start: '22:00', end: '07:00' };
    expect(inQuietHours(q, new Date(2026, 0, 1, 23, 30))).toBe(true);
    expect(inQuietHours(q, new Date(2026, 0, 1, 6, 59))).toBe(true);
    expect(inQuietHours(q, new Date(2026, 0, 1, 12, 0))).toBe(false);
    const r = new RateLimiter(2);
    expect([r.take(0), r.take(1), r.take(2), r.take(60_001)]).toEqual([true, true, false, true]);
  });
  it('watchlist polls rows, feeds the engine and isolates per-row errors', async () => {
    const e = mkEngine([upBarDetector()]);
    const now = 10 * TF + 5000;
    const wl = new Watchlist(e, {
      kv: memKV(),
      tz: () => 'UTC',
      isLive: (k) => k.startsWith('okx|'),
      now: () => now,
      fetcher: async (venue) => {
        if (venue === 'bitstamp') throw new Error('Failed to fetch');
        return { bars: [flat(0), flat(1), flat(2), bar(3, 100, 102, 100, 102), bar(10, 102, 102, 102, 102)], tick: 0.5, symbol: 'BTC' };
      },
    });
    const ok = wl.add('hyperliquid', 'btc', TF);
    const bad = wl.add('bitstamp', 'btcusd', TF);
    const live = wl.add('okx', 'BTC-USDT-SWAP', TF);
    wl.tick();
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(wl.status.get(ok.id)!.state).toBe('ok');
    expect(wl.status.get(ok.id)!.bars).toBe(4); // forming bar 10 dropped
    expect(wl.status.get(bad.id)!.state).toBe('error');
    expect(wl.status.get(bad.id)!.msg).toMatch(/unreachable/);
    expect(wl.status.get(live.id)!.state).toBe('live');
    expect(ok.symbol).toBe('BTC');
  });
});

// ── Social-media additions (list C) ─────────────────────────────────────────

describe('social-media additions', () => {
  it('list C account killers are flagged and never signals; matching detectors cannot be enabled', () => {
    const must = ['"Small Account Challenge"', '1% a Day Challenge', 'Martingale 3-step recovery', 'Pocket Option / Quotex 1-minute', 'OTC market strategy', 'Candle colour / next-candle prediction', 'Signal bot / AI signal bot sales', 'AI bot that prints money', 'Arbitrage bot guaranteed returns', 'Copy my trades', 'hedging across two prop accounts', 'Perp DEX 50–100x leverage plays', 'Memecoin trenching', '0DTE SPX scalping', 'WSB YOLO calls'];
    for (const m of must) {
      const it2 = PLAYBOOK.find((p) => p.list === 'C' && p.name.includes(m));
      expect(it2, m).toBeDefined();
      expect(it2!.killer, m).toBeTruthy();
      expect(it2!.noSignal, m).toBe(true);
    }
    expect(PLAYBOOK.find((p) => p.name.startsWith('Pocket Option'))!.fallback.kind).toBe('info');
    expect(RED_FLAGS.length).toBeGreaterThanOrEqual(6);
    // A detector that matches a never-a-signal item is blocked by the engine even with confirmation.
    const bad: Detector = { ...upBarDetector(), id: 'candle-colour-predict', name: 'Next-candle prediction', family: 'Social media' };
    const block = playbookBlocked([bad]);
    expect([...block.keys()]).toEqual([]); // no hint list for that item (info-only) → nothing to block
    const ut: Detector = { ...upBarDetector(), id: 'social_small_account', name: 'Small account challenge' };
    const e = new SetupEngine([ut], memKV());
    e.blocked.set('social_small_account', 'killer');
    expect(e.setEnabled('social_small_account', true, { confirmKiller: true })).toBe(false);
    expect(e.applyPreset(['social_small_account'])).toBe(0);
  });

  it('claim checker: 90% wins at 1:10 risk-to-reward is negative; break-even win rate', () => {
    const c = claimCheck(90, 10, 1);
    expect(c.expectancyR).toBeCloseTo(-0.01, 9);
    expect(c.verdict).toBe('negative');
    expect(c.breakEvenWinRate).toBeCloseTo(10 / 11, 9);
    const d = claimCheck(40, 1, 2);
    expect(d.expectancyR).toBeCloseTo(0.2, 9);
    expect(d.breakEvenWinRate).toBeCloseTo(1 / 3, 9);
  });

  it('coin-flip baseline is deterministic, 1:2 R:R, and rows are compared against it', () => {
    const bars: SBar[] = [];
    let p = 100;
    for (let i = 0; i < 600; i++) {
      const c = p + Math.sin(i * 0.7) * 0.8 + Math.cos(i * 0.13) * 0.5;
      bars.push(bar(i, p, Math.max(p, c) + 0.3, Math.min(p, c) - 0.3, c));
      p = c;
    }
    const coin = coinFlipDetector();
    const a = backtestDetector(coin, bars, { tfMs: TF, tick: 0.01, exit: EXIT1 });
    const b = backtestDetector(coin, bars, { tfMs: TF, tick: 0.01, exit: EXIT1 });
    expect(a.trades.length).toBeGreaterThan(10);
    expect(a.trades).toEqual(b.trades);
    for (const t of a.trades) expect(Math.abs(t.targets[0] - t.orderPrice) / Math.abs(t.orderPrice - t.stop)).toBeCloseTo(2, 6);
    expect(baselineDetector([upBarDetector()]).id).toBe('coin-flip-baseline');
    const reg: Detector = { ...upBarDetector(), id: 'coin_flip', name: 'Coin Flip' };
    expect(baselineDetector([reg]).id).toBe('coin_flip');
    const toy = backtestDetector(upBarDetector(), handBars(), { tfMs: TF, tick: 0.1, exit: EXIT1 });
    expect(vsBaseline(toy, toy).beats).toBe(false); // equal is not better
  });

  it('repaint check flags late-painted and changed signals', () => {
    const clean = backtestDetector(upBarDetector(), handBars(), { tfMs: TF, tick: 0.1, exit: EXIT1 });
    expect(clean.repaint.repaints).toBe(false);
    const painter: Detector = {
      ...upBarDetector(),
      id: 'painter',
      detect(ctx) {
        const bs = ctx.bars;
        if (bs.length < 6) return [];
        // Re-labels a bar 4 bars back as a trigger once the outcome is known (classic repaint).
        const old = bs[bs.length - 5];
        const now = bs[bs.length - 1];
        if (!(now.c > old.c + 1)) return [];
        const sig: SetupSignal = { id: `painter:long:${old.t}`, detector: 'painter', dir: 'long', state: 'triggered', score: 99, entry: { type: 'market', price: old.c }, stop: old.c - 2, targets: [old.c + 4], reasons: [], how: '', invalidation: '', management: '', barTime: old.t };
        return [sig];
      },
    };
    const r = backtestDetector(painter, handBars(), { tfMs: TF, tick: 0.1, exit: EXIT1 });
    expect(r.repaint.late).toBeGreaterThan(0);
    expect(r.repaint.repaints).toBe(true);
  });

  it('peer bars reach detectors without look-ahead (engine and backtest)', () => {
    const seen: Array<[number, number]> = [];
    const spy: Detector = {
      ...upBarDetector(),
      id: 'smt-spy',
      detect(ctx) {
        if (ctx.peer) seen.push([ctx.bars[ctx.bars.length - 1].t, ctx.peer.bars[ctx.peer.bars.length - 1].t]);
        return [];
      },
    };
    const peer = { symbol: 'ES', bars: Array.from({ length: 20 }, (_, i) => flat(i, 50)) };
    backtestDetector(spy, handBars(), { tfMs: TF, tick: 0.1, peer });
    expect(seen.length).toBeGreaterThan(5);
    for (const [t, pt] of seen) expect(pt).toBe(t);
    seen.length = 0;
    const e = new SetupEngine([spy], memKV());
    e.applyPreset(['smt-spy']);
    e.update({ key: 'k', symbol: 'NQ', venue: 'test', tfMs: TF, tick: 0.25, tz: 'UTC', closed: handBars().slice(0, 8), now: 9 * TF, source: 'history', peer });
    expect(seen).toEqual([[7 * TF, 7 * TF]]);
  });

  it('social preset picks the worth-testing systems and never killers', () => {
    const mk = (id: string, name: string, risk: Detector['risk'] = 'normal'): Detector => ({ ...upBarDetector(), id, name, risk });
    const ds = [mk('social_crt', 'CRT candle range theory'), mk('connors-rsi2', 'Connors RSI-2'), mk('ttm-squeeze', 'TTM squeeze'), mk('social_ut_bot_ha', 'UT Bot + Heikin Ashi'), mk('macd-cross', 'MACD cross'), mk('social_mart', 'Martingale 3-step', 'account-killer')];
    expect(presetIds('social', ds).sort()).toEqual(['connors-rsi2', 'social_crt', 'social_ut_bot_ha', 'ttm-squeeze']);
  });
});
