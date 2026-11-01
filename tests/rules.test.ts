import { describe, expect, it } from 'vitest';
import { BacktestOptions, prepareReplay, runBacktest } from '../src/backtest/engine';
import { expectancyObjective } from '../src/backtest/optimize';
import { pearson, runPortfolio } from '../src/backtest/portfolio';
import { getPath, numericPaths, optimizeRules, replayEngine, runRuleBacktest, setPath, walkForwardRules } from '../src/backtest/rulesBacktest';
import { computeStats } from '../src/backtest/stats';
import { footprintAbsorption } from '../src/core/absorption';
import { FootprintAggregator } from '../src/core/footprint';
import { findImbalances, stackedImbalances } from '../src/core/imbalance';
import { vwapSeries } from '../src/core/institutional';
import { FootprintBar, LevelVolume, PriceGrid, Trade } from '../src/core/types';
import { Fill, PaperBroker } from '../src/exec/paper';
import { SyntheticFeed } from '../src/feeds/synthetic';
import { CreamerEngine, DEFAULT_CREAMER, StrategyEvent } from '../src/strategy/creamer';
import { DEFAULT_RISK, RiskManager } from '../src/strategy/risk';
import {
  computeOperand,
  evaluateCondition,
  parseCondition,
  PRESET_DELTA_DIVERGENCE,
  PRESET_STACKED_IMBALANCE,
  PRESET_VWAP_RECLAIM,
  printCondition,
  RULE_PRESETS,
  RuleEngine,
  RuleStrategy,
  RuleStrategyInput,
  validateStrategy,
} from '../src/strategy/rules';

const T0 = Date.UTC(2026, 0, 5, 14, 0);
const MIN = 60_000;
const grid1 = new PriceGrid(1);
const CTX = { grid: grid1 };

/** Hand-built bar: one level at the close carrying the whole volume (enough for field/derived tests). */
function bar(i: number, o: number, h: number, l: number, c: number, extra: Partial<FootprintBar> = {}): FootprintBar {
  const volume = extra.volume ?? 10;
  const delta = extra.delta ?? 0;
  const levels = extra.levels ?? new Map<number, LevelVolume>([[grid1.row(c), { bid: (volume - delta) / 2, ask: (volume + delta) / 2 }]]);
  return { start: T0 + i * MIN, open: o, high: h, low: l, close: c, volume, delta, maxDelta: Math.max(0, delta), minDelta: Math.min(0, delta), trades: 1, levels, ...extra, };
}

const closesToBars = (cs: number[]) => cs.map((c, i) => bar(i, c, c, c, c));

/** Scripted tape: one array of prices per 1-minute bar, prints 1 s apart, buy on up-ticks. */
function scripted(t0: number, bars: number[][]): Trade[] {
  const out: Trade[] = [];
  let prev = bars[0][0];
  bars.forEach((ps, b) =>
    ps.forEach((price, j) => {
      out.push({ ts: t0 + b * MIN + j * 1000, price, size: 1, side: price >= prev ? 'buy' : 'sell' });
      prev = price;
    }),
  );
  return out;
}

let synth: Trade[] | undefined;
/** 8 simulated hours across UTC midnight (session resets), generated once. */
function tape(): Trade[] {
  synth ??= new SyntheticFeed({ seed: 11, startTs: Date.UTC(2026, 0, 4, 20, 0) }).generate(8 * 3600).trades;
  return synth;
}
let synthBars: FootprintBar[] | undefined;
function tapeBars(): FootprintBar[] {
  synthBars ??= [...prepareReplay(tape(), 180_000, 0.5).closed];
  return synthBars;
}

describe('rule parser', () => {
  const samples = [
    'close crossesAbove vwap AND deltaPct > 0.2',
    'close > open',
    'close[1] < sma(close, 20)[2]',
    '(close > open OR delta > 0) AND volume >= 100',
    'close > open OR delta > 0 AND volume >= 100',
    '(a1 > 0)'.replace('a1', 'trades'),
    'NOT (close > open AND delta < 0)',
    'NOT absorption(bullish)',
    'close > vwapUpper(2) - atr(14) * 0.5',
    'close - open > (high - low) * 0.6',
    'high - (low - close) <= 3 / (2 * volume)',
    '-1 * deltaPct > $min',
    'close < -2.5',
    'imbalanceCount(buy, 3) >= 2 AND stackedImbalance(sell, 4) < 3',
    'highest(high, 10)[1] crossesBelow lowest(cvd, $n)',
    'ema(deltaPct, 5) > 0 AND barsSinceSessionOpen >= 3',
    '((close > open))',
    'close > open AND (delta > 0 AND volume > 0)',
    'cvd',
  ];

  it('round-trips print(parse(x)) back to the same tree', () => {
    for (const s of samples) {
      const c = parseCondition(s);
      const printed = printCondition(c);
      expect(parseCondition(printed), `${s} → ${printed}`).toEqual(c);
      expect(printCondition(parseCondition(printed))).toBe(printed); // canonical text is a fixed point
    }
  });

  it('builds the expected tree and canonical text', () => {
    const c = parseCondition('Close CROSSESABOVE VWAP and deltaPct > .2');
    expect(c).toEqual({
      kind: 'and',
      all: [
        { kind: 'cmp', left: { kind: 'series', fn: 'close', args: [], offset: 0 }, op: 'crossesAbove', right: { kind: 'series', fn: 'vwap', args: [], offset: 0 } },
        { kind: 'cmp', left: { kind: 'series', fn: 'deltaPct', args: [], offset: 0 }, op: '>', right: { kind: 'const', value: 0.2 } },
      ],
    });
    expect(printCondition(c)).toBe('close crossesAbove vwap AND deltaPct > 0.2');
    // AND binds tighter than OR; arithmetic precedence is standard.
    expect(parseCondition('a > 1 OR b > 2 AND c > 3'.replace(/\b([abc])\b/g, (m) => ({ a: 'open', b: 'high', c: 'low' })[m]!)).kind).toBe('or');
    expect(printCondition(parseCondition('close > (open + 1) * 2'))).toBe('close > (open + 1) * 2');
    expect(printCondition(parseCondition('close > open + (1 * 2)'))).toBe('close > open + 1 * 2');
  });

  it('reports clear errors with positions', () => {
    expect(() => parseCondition('close > smaa(close, 3)')).toThrow(/Unknown series 'smaa' \(at 9\)/);
    expect(() => parseCondition('close > sma(close)')).toThrow(/sma takes 2 argument/);
    expect(() => parseCondition('close[-1] > open')).toThrow(/Offset must be a non-negative integer/);
    expect(() => parseCondition('close > open AND')).toThrow(/Expected a value/);
    expect(() => parseCondition('(close > open')).toThrow(/Expected '\)'/);
    expect(() => parseCondition('close open')).toThrow(/Expected a comparator/);
    expect(() => parseCondition('close > open #')).toThrow(/Unexpected character '#'/);
  });
});

describe('strategy validation', () => {
  const ok: RuleStrategyInput = {
    name: 't',
    params: { n: 3 },
    long: { entry: 'close > sma(close, $n)' },
    stop: { type: 'ticks', value: 4 },
    target: { type: 'r', value: 2 },
    risk: { riskPerTrade: 100 },
  };

  it('normalises text conditions', () => {
    const v = validateStrategy(ok);
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.strategy.long!.entry.kind).toBe('cmp');
  });

  it('lists every problem with a JSON path', () => {
    const v = validateStrategy({
      ...ok,
      name: '',
      long: { entry: 'close > sma(close, $missing)', exit: 'close > ' },
      short: { entry: { kind: 'cmp', left: { kind: 'series', fn: 'atr', args: [0], offset: 0 }, op: '=>', right: { kind: 'const', value: 1 } } },
      stop: { type: 'pips', value: -1 },
      target: { type: 'r', value: 0 },
      risk: { riskPerTrade: -5, foo: 1 },
      session: { tz: 'Mars/Base', start: '25:00', minutes: 0 },
    });
    expect(v.ok).toBe(false);
    const e = v.errors.join('\n');
    for (const s of [
      'name: required',
      "long.entry.right.args[1]: unknown parameter '$missing'",
      'long.exit: Expected a value',
      "short.entry.op: unknown comparator '=>'",
      'short.entry.left.args[0]: must be a positive integer',
      'stop.type',
      'stop.value: must be > 0',
      'target.value: must be > 0',
      'risk.riskPerTrade',
      'risk.foo: unknown field',
      "session.tz: unknown time zone 'Mars/Base'",
      'session.start',
      'session.minutes',
    ])
      expect(e).toContain(s);
  });

  it('ships three valid presets', () => {
    expect(Object.keys(RULE_PRESETS)).toHaveLength(3);
    for (const p of [PRESET_VWAP_RECLAIM, PRESET_DELTA_DIVERGENCE, PRESET_STACKED_IMBALANCE]) expect(validateStrategy(p).ok).toBe(true);
  });
});

describe('series on hand-built bars', () => {
  const closes = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const bars = closesToBars(closes);

  it('bar fields and offsets', () => {
    expect(computeOperand(bars, 'close', CTX)).toEqual(closes);
    const prev = computeOperand(bars, 'close[1]', CTX);
    expect(prev[0]).toBeNaN();
    expect(prev.slice(1)).toEqual(closes.slice(0, -1));
    expect(computeOperand(bars, 'close[3] + 1', CTX)[5]).toBe(4);
  });

  it('sma / highest / lowest with warm-up', () => {
    const sma = computeOperand(bars, 'sma(close, 3)', CTX);
    expect(sma.slice(0, 2).every(Number.isNaN)).toBe(true);
    expect(sma.slice(2)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
    expect(computeOperand(bars, 'sma(close, 3)[1]', CTX)[9]).toBe(8);
    expect(computeOperand(bars, 'highest(close, 4)', CTX)[5]).toBe(6);
    expect(computeOperand(bars, 'lowest(close, 4)', CTX)[5]).toBe(3);
    expect(computeOperand(bars, 'lowest(close, 4)', CTX)[2]).toBeNaN();
  });

  it('ema seeded with the SMA of the first n values', () => {
    const ema = computeOperand(bars, 'ema(close, 3)', CTX);
    // alpha = 0.5; seed = (1+2+3)/3 = 2 at index 2; then e += 0.5·(x − e)
    let e = 2;
    expect(ema[1]).toBeNaN();
    expect(ema[2]).toBe(2);
    for (let i = 3; i < closes.length; i++) {
      e += 0.5 * (closes[i] - e);
      expect(ema[i]).toBeCloseTo(e, 12);
    }
  });

  it('atr (Wilder) from true ranges', () => {
    const b = [bar(0, 10, 12, 9, 11), bar(1, 11, 13, 10, 12), bar(2, 12, 12, 8, 9), bar(3, 9, 15, 9, 14), bar(4, 14, 14, 13, 13)];
    // TR: 3, max(3,|13−11|,|10−11|)=3, max(4,0,4)=4, max(6,6,0)=6, max(1,0,1)=1
    const atr = computeOperand(b, 'atr(3)', CTX);
    expect(atr[1]).toBeNaN();
    expect(atr[2]).toBeCloseTo(10 / 3);
    expect(atr[3]).toBeCloseTo(((10 / 3) * 2 + 6) / 3);
    expect(atr[4]).toBeCloseTo(((((10 / 3) * 2 + 6) / 3) * 2 + 1) / 3);
  });

  it('crossesAbove / crossesBelow, also with offsets', () => {
    const b = closesToBars([5, 4, 3, 6, 7, 2]);
    expect(evaluateCondition(b, 'close crossesAbove 4.5', CTX)).toEqual([false, false, false, true, false, false]);
    expect(evaluateCondition(b, 'close crossesBelow 4.5', CTX)).toEqual([false, true, false, false, false, true]);
    expect(evaluateCondition(b, 'close[1] crossesAbove 4.5', CTX)).toEqual([false, false, false, false, true, false]);
    // series vs series: close crosses its own previous close = direction change up
    expect(evaluateCondition(b, 'close crossesAbove close[1]', CTX)).toEqual([false, false, false, true, false, false]);
  });

  it('deltaPct, cvd and barsSinceSessionOpen reset at the session boundary', () => {
    const mid = Date.UTC(2026, 0, 6);
    const b = [
      { ...bar(0, 1, 1, 1, 1, { volume: 10, delta: 4 }), start: mid - 2 * MIN },
      { ...bar(1, 1, 1, 1, 1, { volume: 20, delta: -5 }), start: mid - MIN },
      { ...bar(2, 1, 1, 1, 1, { volume: 0, delta: 0 }), start: mid },
      { ...bar(3, 1, 1, 1, 1, { volume: 8, delta: 2 }), start: mid + MIN },
    ];
    expect(computeOperand(b, 'deltaPct', CTX)).toEqual([0.4, -0.25, 0, 0.25]);
    expect(computeOperand(b, 'cvd', CTX)).toEqual([4, -1, 0, 2]);
    expect(computeOperand(b, 'barsSinceSessionOpen', CTX)).toEqual([0, 1, 0, 1]);
    // with an explicit session that resets at 23:59 UTC the boundary moves one bar earlier
    expect(computeOperand(b, 'barsSinceSessionOpen', { grid: grid1, session: { tz: 'UTC', resetAt: '23:59' } })).toEqual([0, 0, 1, 2]);
  });

  it('absorption(bias) is 1 exactly when footprintAbsorption fires', () => {
    const levels = new Map<number, LevelVolume>([
      [100, { bid: 50, ask: 5 }],
      [101, { bid: 5, ask: 5 }],
      [102, { bid: 2, ask: 10 }],
      [104, { bid: 0, ask: 3 }],
    ]);
    const abs = bar(0, 101, 104, 100, 104, { volume: 80, delta: -44, levels });
    const plain = bar(1, 104, 104, 104, 104);
    expect(footprintAbsorption(abs, grid1)?.bias).toBe('bullish');
    expect(computeOperand([abs, plain], 'absorption(bullish)', CTX)).toEqual([1, 0]);
    expect(computeOperand([abs, plain], 'absorption(bearish)', CTX)).toEqual([0, 0]);
  });
});

describe('series on synthetic footprint bars', () => {
  const g = new PriceGrid(0.5);
  const ctx = { grid: g };

  it('vwap / bands equal vwapSeries with UTC-day resets', () => {
    const bars = tapeBars();
    const day = (i: number) => new Date(bars[i].start).toISOString().slice(0, 10);
    const ref = vwapSeries(bars, g, (i) => day(i) !== day(i - 1));
    const vw = computeOperand(bars, 'vwap', ctx);
    const up = computeOperand(bars, 'vwapUpper(2)', ctx);
    const lo = computeOperand(bars, 'vwapLower(1.5)', ctx);
    expect(ref.some((p) => p?.reset && p !== ref[0])).toBe(true); // the tape crosses midnight
    ref.forEach((p, i) => {
      expect(vw[i]).toBeCloseTo(p!.vwap, 9);
      expect(up[i]).toBeCloseTo(p!.vwap + 2 * p!.sd, 9);
      expect(lo[i]).toBeCloseTo(p!.vwap - 1.5 * p!.sd, 9);
    });
  });

  it('imbalance counts match findImbalances / stackedImbalances', () => {
    const bars = tapeBars();
    const cnt = computeOperand(bars, 'imbalanceCount(sell, 3)', ctx);
    const stk = computeOperand(bars, 'stackedImbalance(buy, 3)', ctx);
    bars.forEach((b, i) => {
      const imbs = findImbalances(b, { ratio: 3, minVolume: 1 });
      expect(cnt[i]).toBe(imbs.filter((x) => x.side === 'sell').length);
      expect(stk[i]).toBe(stackedImbalances(imbs, 1).filter((r) => r.side === 'buy').reduce((m, r) => Math.max(m, r.count), 0));
    });
  });

  it('no look-ahead: value at bar k is identical when computed from bars[0..k] only', () => {
    const bars = tapeBars();
    const ops = ['sma(close, 5)', 'ema(delta, 8)[1]', 'atr(14)', 'highest(high, 10)', 'cvd', 'vwapUpper(1)', 'close - sma(close, 3)[2]'];
    for (const op of ops) {
      const full = computeOperand(bars, op, ctx);
      for (const k of [0, 3, 17, 40, bars.length - 1]) {
        const part = computeOperand(bars.slice(0, k + 1), op, ctx);
        expect(Object.is(part[k], full[k]) || part[k] === full[k], `${op} @${k}`).toBe(true);
      }
    }
    const cond = 'close crossesAbove vwap AND deltaPct > 0';
    const full = evaluateCondition(bars, cond, ctx);
    for (const k of [5, 25, bars.length - 1]) expect(evaluateCondition(bars.slice(0, k + 1), cond, ctx)[k]).toBe(full[k]);
  });
});

// ── Engine on scripted tapes ────────────────────────────────────────────────

const SCRIPT: RuleStrategyInput = {
  name: 'script',
  long: { entry: 'close crossesAbove 100.5' },
  stop: { type: 'ticks', value: 2 },
  target: { type: 'r', value: 2 },
  risk: { riskPerTrade: 100, pointValue: 1, maxQty: 1000 },
};
const OPTS1 = { timeframeMs: MIN, rowSize: 1 };

describe('RuleEngine', () => {
  it('enters on the next print after the signal bar and exits at the target', () => {
    const t = scripted(T0, [[100, 100], [100, 101], [101, 103, 106, 106], [106]]);
    const events: StrategyEvent[] = [];
    const res = runRuleBacktest(t, SCRIPT, { ...OPTS1, onEvent: (e) => events.push(e) });
    expect(res.trades).toHaveLength(1);
    const tr = res.trades[0];
    // signal at bar 1 close (101): stop 99, target 101 + 2·2 = 105; fill at bar 2's first print 101 → qty 100/2 = 50
    expect(tr).toMatchObject({ side: 'long', entry: 101, exit: 105, qty: 50, risk: 2, exitKind: 'target', pnl: 200, r: 2, entryTs: T0 + 2 * MIN });
    expect(tr.mfe).toBe(2.5); // high 106 → (106 − 101) / 2
    expect(events.some((e) => e.level === 'trade' && e.text.startsWith('ENTRY LONG 50'))).toBe(true);
  });

  it('stops out at the first print through the stop (gap = worse price)', () => {
    const t = scripted(T0, [[100, 100], [100, 101], [101, 100, 98, 97], [97]]);
    const res = runRuleBacktest(t, SCRIPT, OPTS1);
    expect(res.trades).toHaveLength(1);
    expect(res.trades[0]).toMatchObject({ exit: 98, exitKind: 'stop', pnl: -150, r: -1.5 });
    expect(res.trades[0].mae).toBe(-1.5);
  });

  it('exit rule flattens at the next print after the bar that triggered it', () => {
    const s = { ...SCRIPT, long: { entry: 'close crossesAbove 100.5', exit: 'close < 100.5' }, target: { type: 'none' as const, value: 0 } };
    const t = scripted(T0, [[100, 100], [100, 101], [101, 100.2], [100.3, 100.4], [100.4]]);
    const res = runRuleBacktest(t, s, OPTS1);
    expect(res.trades).toHaveLength(1);
    expect(res.trades[0]).toMatchObject({ entry: 101, exit: 100.3, exitKind: 'flatten', reason: 'long exit rule' });
  });

  it('time exit after maxBarsInTrade closed bars; no entry outside the session window', () => {
    const s = { ...SCRIPT, target: { type: 'none' as const, value: 0 }, maxBarsInTrade: 2 };
    const t = scripted(T0, [[100, 100], [100, 101], [101, 101.5], [101.6, 101.7], [101.8], [102]]);
    const res = runRuleBacktest(t, s, OPTS1);
    expect(res.trades[0]).toMatchObject({ exit: 101.8, exitKind: 'flatten' });
    expect(res.trades[0].reason).toMatch(/time exit/);
    // session window 15:00–16:00 UTC excludes the 14:0x signal
    const closed = runRuleBacktest(t, { ...s, session: { tz: 'UTC', start: '15:00', minutes: 60 } }, OPTS1);
    expect(closed.trades).toHaveLength(0);
  });

  it('respects the risk manager (trades per session) and never stacks entries', () => {
    const s = { ...SCRIPT, long: { entry: 'close > 0' }, target: { type: 'ticks' as const, value: 1 }, risk: { ...SCRIPT.risk, maxTradesPerSession: 2 } };
    const bars: number[][] = [];
    for (let i = 0; i < 12; i++) bars.push([100 + i * 2, 101 + i * 2, 102 + i * 2]);
    const res = runRuleBacktest(scripted(T0, bars), s, OPTS1);
    expect(res.trades).toHaveLength(2);
    expect(res.trades.every((x) => x.exitKind === 'target')).toBe(true);
  });

  it('rule backtest equals a hand-written aggregator → engine → broker loop', () => {
    const trades = tape();
    const strat: RuleStrategy = { ...PRESET_VWAP_RECLAIM, risk: { ...PRESET_VWAP_RECLAIM.risk, riskPerTrade: 500, maxTradesPerSession: 50 } };
    const res = runRuleBacktest(trades, strat, { rowSize: 0.5, slippage: 0.25, pointValue: 2, closeAtEnd: false });
    expect(res.trades.length).toBeGreaterThan(0);

    const g = new PriceGrid(0.5);
    const fp = new FootprintAggregator(g, 180_000);
    const broker = new PaperBroker(0.25);
    const risk = new RiskManager({ ...DEFAULT_RISK, ...strat.risk, pointValue: 2 });
    const engine = new RuleEngine(strat, g, risk, broker);
    const fills: Fill[] = [];
    broker.onFill((f) => fills.push(f));
    for (const t of trades) {
      const u = fp.add(t);
      if (u.closed) engine.onBarClose(u.closed);
      broker.onTrade(t);
    }
    const exits = fills.filter((f) => f.kind !== 'entry');
    expect(res.trades.map((x) => x.pnl)).toEqual(exits.map((f) => f.points! * 2));
    expect(res.trades.map((x) => x.exitTs)).toEqual(exits.map((f) => f.ts));
    expect(res.trades.map((x) => x.rGross)).toEqual(exits.map((f) => f.r));
  });

  it('replayEngine reproduces runBacktest exactly for the Creamer engine', () => {
    const base: BacktestOptions = {
      timeframeMs: 180_000,
      rowSize: 0.5,
      slippage: 0.125,
      commissionPerContract: 1,
      pointValue: 2,
      strategy: { bias: 'both', requireOutsideValue: false, requireInternalStructure: false, participationMin: 0, tradeWindowStart: '00:00', tradeWindowMinutes: 1440, swingStrength: 3, minorStrength: 1, minLegRows: 4, armedTimeoutBars: 10, retestTimeoutBars: 6 },
      risk: { maxTradesPerSession: 50, maxConsecutiveLosses: 50, dailyLossLimit: 1e9, riskPerTrade: 1000 },
    };
    const rep = prepareReplay(tape(), 180_000, 0.5);
    const ref = runBacktest(rep, base);
    const riskCfg = { ...DEFAULT_RISK, ...base.risk, pointValue: 2 };
    const mine = replayEngine(rep, ({ grid, broker, risk }) => new CreamerEngine({ ...DEFAULT_CREAMER, ...base.strategy }, grid, risk, broker), riskCfg, {
      pointValue: 2,
      commissionPerContract: 1,
      slippage: 0.125,
      startingCapital: 10_000,
      closeAtEnd: true,
    });
    expect(mine).toEqual(ref);
  });
});

describe('rule optimiser', () => {
  const strat: RuleStrategy = { ...PRESET_VWAP_RECLAIM, risk: { ...PRESET_VWAP_RECLAIM.risk, maxTradesPerSession: 50, maxConsecutiveLosses: 50 } };
  const base = { rowSize: 0.5, pointValue: 2, slippage: 0.125 };
  const space = { 'params.minDeltaPct': { values: [0.05, 0.1, 0.2] }, 'stop.value': { min: 1, max: 2, step: 0.5 } };

  it('JSON paths: get / set / enumerate', () => {
    expect(getPath(strat, 'stop.value')).toBe(1.5);
    expect(getPath(strat, 'long.entry.all[1].left.kind')).toBe('series');
    expect(setPath(strat, 'params.minDeltaPct', 0.3).params!.minDeltaPct).toBe(0.3);
    expect(strat.params!.minDeltaPct).toBe(0.1); // original untouched
    expect(() => setPath(strat, 'stop.type', 1)).toThrow(/not a numeric field/);
    expect(() => setPath(strat, 'nope.x', 1)).toThrow();
    expect(numericPaths(strat).map((p) => p.path)).toContain('stop.atrPeriod');
  });

  it('grid search is deterministic and ranks best first', () => {
    const rep = prepareReplay(tape(), 180_000, 0.5);
    const o = { space, base, objective: expectancyObjective(1) };
    const a = optimizeRules(rep, strat, o);
    const b = optimizeRules(rep, strat, o);
    expect(a.evaluations).toHaveLength(9);
    expect(a.evaluations.map((e) => [e.params, e.score])).toEqual(b.evaluations.map((e) => [e.params, e.score]));
    const scores = a.evaluations.map((e) => e.score);
    expect([...scores].sort((x, y) => y - x)).toEqual(scores);
    // best params really give the reported stats
    const check = runRuleBacktest(rep, a.bestStrategy!, base);
    expect(check.stats.expectancyR).toBeCloseTo(a.best!.stats.expectancyR, 12);

    const g1 = optimizeRules(rep, strat, { ...o, method: 'genetic', genetic: { seed: 3, population: 6, generations: 3 } });
    const g2 = optimizeRules(rep, strat, { ...o, method: 'genetic', genetic: { seed: 3, population: 6, generations: 3 } });
    expect(g1.evaluations.map((e) => [e.params, e.score])).toEqual(g2.evaluations.map((e) => [e.params, e.score]));
    expect(g1.best!.score).toBeLessThanOrEqual(a.best!.score);
  });

  it('invalid substitutions are rejected, not thrown', () => {
    const rep = prepareReplay(tape(), 180_000, 0.5);
    const r = optimizeRules(rep, strat, { space: { 'stop.atrPeriod': { values: [0, 14] } }, base, objective: expectancyObjective(0) });
    const bad = r.evaluations.find((e) => e.params['stop.atrPeriod'] === 0)!;
    expect(bad.score).toBe(-Infinity);
    expect(bad.error).toMatch(/atrPeriod/);
    expect(() => optimizeRules(rep, strat, { space: { 'stop.type': { values: [1] } }, base })).toThrow(/not a numeric field/);
  });

  it('walk-forward produces OOS folds from IS-only parameters', () => {
    const wf = walkForwardRules(tape(), strat, { space: { 'params.minDeltaPct': { values: [0.05, 0.2] } }, base, folds: 2, objective: expectancyObjective(1) });
    expect(wf.folds).toHaveLength(2);
    for (const f of wf.folds) {
      expect(f.outOfSample.from).toBe(f.inSample.to);
      for (const t of f.oosTrades) expect(t.entryTs >= f.outOfSample.from && t.entryTs < f.outOfSample.to).toBe(true);
    }
    expect(wf.oosStats.count).toBe(wf.oosTrades.length);
  });
});

describe('portfolio', () => {
  // A: one +2R winner (pnl 200), open from T0+2:00 to T0+2:41.
  // B: one −1.5R loser (pnl −150 at pointValue 1), open from T0+2:30 to T0+2:32 — inside A's trade.
  const winTape = scripted(T0, [[100, 100], [100, 101], [101, ...new Array<number>(40).fill(102), 106], [106]]);
  const loseTape = scripted(T0 + 30_000, [[100, 100], [100, 101], [101, 100, 98, 97], [97]]);
  const nextDay = scripted(T0 + 86_400_000, [[100, 100], [100, 101], [101, 103, 106, 106], [106]]);

  it('merges chronologically with equal allocation (raw P&L)', () => {
    const p = runPortfolio(
      [
        { symbol: 'A', trades: winTape, rowSize: 1 },
        { symbol: 'B', trades: loseTape, rowSize: 1 },
      ],
      SCRIPT,
      { startingCapital: 1000, allocation: 'equal', timeframeMs: MIN },
    );
    expect(p.trades.map((t) => [t.symbol, t.portfolioPnl])).toEqual([
      ['B', -150],
      ['A', 200],
    ]); // applied in exit-time order: B's stop (2:32) before A's target (2:41)
    expect(p.equity.map((e) => e.equity)).toEqual([1000, 850, 1050]);
    expect(p.stats.netPnl).toBe(50);
    expect(p.stats.maxDrawdown).toBe(150);
    expect(p.symbols.map((s) => s.result.stats.startingCapital)).toEqual([500, 500]);
  });

  it('fixed-risk scales every trade to R × riskPerTrade and maxConcurrent skips overlaps', () => {
    const p = runPortfolio(
      [
        { symbol: 'A', trades: winTape, rowSize: 1, pointValue: 1 },
        { symbol: 'B', trades: loseTape, rowSize: 1, pointValue: 5 },
      ],
      SCRIPT,
      { startingCapital: 1000, allocation: 'fixed-risk', maxConcurrent: 1, timeframeMs: MIN, risk: { riskPerTrade: 100 } },
    );
    expect(p.trades).toHaveLength(1);
    expect(p.trades[0].symbol).toBe('A'); // A enters first (B is 30 s later), B is skipped while A is open
    expect(p.trades[0].portfolioPnl).toBeCloseTo(2 * 100);
    expect(p.skipped.map((t) => t.symbol)).toEqual(['B']);
    expect(p.symbols.find((s) => s.symbol === 'B')!.skipped).toBe(1);
    expect(p.stats.netPnl).toBeCloseTo(200);
  });

  it('daily P&L correlation', () => {
    const p = runPortfolio(
      [
        { symbol: 'A', trades: [...winTape, ...nextDay], rowSize: 1 },
        { symbol: 'B', trades: loseTape, rowSize: 1 },
      ],
      SCRIPT,
      { startingCapital: 1000, timeframeMs: MIN },
    );
    expect(p.daily.days).toHaveLength(2);
    expect(p.daily.pnl.A).toEqual([200, 200]);
    expect(p.daily.pnl.B).toEqual([-150, 0]);
    expect(p.correlation.matrix[0][0]).toBeNaN(); // A has zero variance
    expect(p.correlation.matrix[1][1]).toBeCloseTo(1);
    expect(pearson([1, 2, 3], [2, 4, 6])).toBeCloseTo(1);
    expect(pearson([1, 2, 3], [3, 2, 1])).toBeCloseTo(-1);
    expect(computeStats(p.trades.map((t) => ({ r: t.r, pnl: t.portfolioPnl })), { startingCapital: 1000 }).netPnl).toBe(p.stats.netPnl);
  });

  it('runs the Creamer engine per symbol', () => {
    const p = runPortfolio([{ symbol: 'S', trades: winTape, rowSize: 1 }], 'creamer', { timeframeMs: MIN });
    expect(p.symbols[0].result.bars).toBe(3);
    expect(p.stats.count).toBe(0);
  });
});
