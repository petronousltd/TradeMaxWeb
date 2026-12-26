import { describe, it, expect, vi } from 'vitest';
import {
  COMPULSORY,
  entryDecision,
  removeWaiting,
  upsertWaiting,
  waitingDue,
  zoneDistancePct,
  type EntrySignal,
  type EntrySignalFn,
  FIND_SOURCES,
  findSources,
  pickChains,
  pickSources,
  pickState,
  sourceCounts,
  PIPE_KEY,
  PRESETS,
  SAFE_CAPS,
  PUMP_FLOOR,
  paperRoundTrip,
  rulesForEntry,
  analysisGate,
  defaultConfig,
  emptyPipeState,
  emptyStages,
  entriesToday,
  executePlan,
  findGate,
  firstFail,
  funnel,
  loadPipeState,
  monitorRows,
  planAction,
  preRank,
  presetConfig,
  rankScore,
  phaseDecision,
  probPoints,
  PROB_BASE,
  RADAR_TIE,
  EXTENDED_REASON,
  type PhaseCfg,
  type PhaseFn,
  type PhaseRead,
  type PredictFn,
  type ProbRead,
  type PumpPhase,
  realTradeEvent,
  recordEntry,
  rulesText,
  safetyGate,
  sanitizeConfig,
  saveCustomPreset,
  savePipeState,
  sizeTrade,
  sortCands,
  toPaperRules,
  tokenKey,
  tradeGate,
  type Entry,
  type KV,
  type SafetyFacts,
  type StageResult,
} from '../src/coin/pipeline';
import { DEFAULT_LIMITS, DEFAULT_RULES } from '../src/coin/tradeRules';
import { newWallet } from '../src/coin/paperWallet';
import { SOURCE_DEFS } from '../src/coin/sources';
import type { TokenPair } from '../src/coin/parsers';
import type { RoundTrip } from '../src/coin/coinJournal';

const NOW = Date.UTC(2026, 11, 15, 12);
const H = 3_600_000;
const w = (v: number) => ({ m5: v, h1: v, h6: v, h24: v });

function pair(o: Partial<TokenPair> = {}): TokenPair {
  return {
    chainId: 'solana',
    dexId: 'raydium',
    pairAddress: 'POOL1',
    address: 'Mint1111111111111111111111111111111111111',
    name: 'Test',
    symbol: 'TST',
    quoteSymbol: 'SOL',
    priceUsd: 0.01,
    liquidityUsd: 100_000,
    fdv: 1_000_000,
    mcap: 1_000_000,
    vol: w(200_000),
    chg: w(5),
    buys: w(60),
    sells: w(40),
    createdAt: NOW - 6 * H,
    websites: [],
    socials: [],
    boosts: 0,
    source: 'dexscreener',
    ...o,
  };
}

const memKV = (): KV & { m: Map<string, string> } => {
  const m = new Map<string, string>();
  return { m, getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) };
};

const goodSafety: SafetyFacts = {
  safety: { score: 80, verdict: 'safe', gates: [], parts: [] },
  sec: { lpLockedPct: 100, top10Pct: 20, buyTax: 0, sellTax: 0 },
  sell: { verdict: 'PASS', buyTax: 0, sellTax: 0, roundTripPct: 1.2 },
  sellAvailable: true,
  verify: { verified: true, reason: 'ok', chainKind: 'solana' },
  launch: { score: 70, verdict: 'fair', devSells: 0, devSoldUsd: 0, bundles: 0 },
  paper: { ok: true, buyUsd: 10, buyQty: 990, buyFillPrice: 0.0101, sellUsd: 9.7, sellFillPrice: 0.0098, roundTripPct: 3 },
};

describe('config, presets, sanitize', () => {
  it('defaults are safe: paper target, approve-each signing, execute off', () => {
    const c = defaultConfig();
    expect(c.trade.target).toBe('paper');
    expect(c.trade.realSign).toBe('approve');
    expect(c.run.act).toBe(false);
    expect(c.safety.enabled && c.safety.requireVerified).toBe(true);
  });
  it('sanitize rejects malformed values and clamps', () => {
    const c = sanitizeConfig({ find: { minLiqUsd: 'x', maxCandidates: 9999, modes: ['bogus'], curve: 'nope', sources: { jupiter: false, evil: true } }, trade: { target: 'moon', realSign: 'yolo', sizeUsd: -5 }, run: { intervalSec: 1, maxEval: 99 } });
    const d = defaultConfig();
    expect(c.find.minLiqUsd).toBe(d.find.minLiqUsd);
    expect(c.find.maxCandidates).toBe(300);
    expect(c.find.modes).toEqual(d.find.modes);
    expect(c.find.curve).toBe(d.find.curve);
    expect(c.find.sources.jupiter).toBe(false);
    expect((c.find.sources as Record<string, boolean>).evil).toBeUndefined();
    expect(c.trade.target).toBe('paper');
    expect(c.trade.realSign).toBe('approve');
    expect(c.trade.sizeUsd).toBe(0);
    expect(c.run.intervalSec).toBe(60);
    expect(c.run.maxEval).toBe(12);
  });
  it('presets differ and keep target / signing / execute', () => {
    const keep = defaultConfig();
    keep.trade.target = 'real';
    keep.run.act = true;
    const cons = presetConfig('conservative', keep);
    const agg = presetConfig('aggressive', keep);
    expect(cons.find.minLiqUsd).toBeGreaterThan(agg.find.minLiqUsd);
    expect(cons.safety.strictUnknown).toBe(true);
    expect(agg.find.curve).toBe('any');
    expect(cons.trade.target).toBe('real');
    expect(agg.run.act).toBe(true);
    expect(cons.monitor.rules.stopLossPct).toBe(20);
    expect(presetConfig('balanced')).toEqual(defaultConfig());
    expect(Object.keys(PRESETS)).toEqual(['conservative', 'balanced', 'aggressive']);
  });
  it('round-trips through storage with custom presets', () => {
    const kv = memKV();
    const s = emptyPipeState();
    s.config.trade.sizeUsd = 33;
    expect(saveCustomPreset(s, '  mine ')).toBe('mine');
    expect(saveCustomPreset(s, 'balanced')).toBeUndefined();
    savePipeState(s, kv);
    expect(kv.m.has(PIPE_KEY)).toBe(true);
    expect(PIPE_KEY).toMatch(/^trademax\.coin\./);
    const l = loadPipeState(kv);
    expect(l.config.trade.sizeUsd).toBe(33);
    expect(l.custom.mine.trade.sizeUsd).toBe(33);
    kv.m.set(PIPE_KEY, '{bad json');
    expect(loadPipeState(kv)).toEqual(emptyPipeState());
  });
});

describe('find gate', () => {
  const f = defaultConfig().find;
  it('passes a token inside every band', () => {
    expect(findGate(pair(), f, NOW).status).toBe('pass');
  });
  it('fails each band with a tag', () => {
    const tags = (p: TokenPair, cfg = f) => findGate(p, cfg, NOW).fails.map((x) => x.tag);
    expect(tags(pair({ createdAt: NOW - 2 * 60_000 }))).toContain('age');
    expect(tags(pair({ createdAt: NOW - 100 * H }))).toContain('age');
    expect(tags(pair({ createdAt: 0 }))).toContain('age');
    expect(tags(pair({ liquidityUsd: 1000 }))).toContain('liquidity');
    expect(tags(pair({ liquidityUsd: 9e6 }))).toContain('liquidity');
    expect(tags(pair({ vol: w(10) }))).toContain('volume');
    expect(tags(pair({ mcap: 0, fdv: 0 }))).toContain('market cap');
    expect(tags(pair({ mcap: 9e8 }))).toContain('market cap');
    expect(tags(pair(), { ...f, chains: ['base'] })).toContain('chain');
  });
  it('launchpad curve filter, and curve tokens skip the liquidity floor', () => {
    const curve = pair({ liquidityUsd: 0, curve: { complete: false, progress: 40 } });
    expect(findGate(curve, f, NOW).fails.map((x) => x.tag)).toEqual(['launchpad']);
    expect(findGate(curve, { ...f, curve: 'on-curve' }, NOW).status).toBe('pass');
    expect(findGate(pair(), { ...f, curve: 'migrated' }, NOW).fails[0].tag).toBe('launchpad');
    expect(findGate(pair({ curve: { complete: true } }), { ...f, curve: 'migrated' }, NOW).status).toBe('pass');
  });
  it('off stage passes through', () => {
    expect(findGate(pair({ liquidityUsd: 0 }), { ...f, enabled: false }, NOW).status).toBe('off');
  });
  it('preRank prefers fresh, busy, bought tokens', () => {
    expect(preRank(pair({ createdAt: NOW - H }), f, NOW)).toBeGreaterThan(preRank(pair({ createdAt: NOW - 70 * H, buys: w(10), sells: w(90), chg: w(-5) }), f, NOW));
  });
});

describe('safety gate', () => {
  const s = defaultConfig().safety;
  const tags = (x: SafetyFacts, cfg = s, phase: 'scan' | 'checks' | 'full' = 'full') => safetyGate(x, cfg, phase).fails.map((f) => f.tag);
  it('passes when every check is fine', () => {
    expect(safetyGate(goodSafety, s).status).toBe('pass');
  });
  it('blocks danger / honeypot verdicts and low scores', () => {
    expect(tags({ ...goodSafety, safety: { score: 80, verdict: 'honeypot', gates: ['x'], parts: [] } })).toContain('verdict');
    expect(tags({ ...goodSafety, safety: { score: 80, verdict: 'danger', gates: [], parts: [] } })).toContain('verdict');
    expect(tags({ ...goodSafety, safety: { score: 30, verdict: 'caution', gates: [], parts: [] } })).toContain('safety score');
    expect(tags({ ...goodSafety, safety: undefined })).toContain('deep scan');
    expect(tags({ ...goodSafety, sec: { ...goodSafety.sec, isHoneypot: true } })).toContain('honeypot');
  });
  it('compulsory sell test: WARN or FAIL rejects with the reason; missing / unavailable rejects', () => {
    const fail = safetyGate({ ...goodSafety, sell: { verdict: 'FAIL', reason: 'sell reverted' } }, s);
    expect(fail.status).toBe('fail');
    expect(fail.fails.find((f) => f.tag === 'sell test')?.text).toContain('sell reverted');
    expect(tags({ ...goodSafety, sell: { verdict: 'WARN', reason: 'high tax' } })).toContain('sell test');
    expect(tags({ ...goodSafety, sell: undefined })).toContain('sell test');
    expect(tags({ ...goodSafety, sellAvailable: false })).toContain('sell test');
    expect(tags({ ...goodSafety, sell: { verdict: 'PASS', roundTripPct: 30 } })).toContain('sell test');
  });
  it('compulsory checks apply even with the Safety stage switched off', () => {
    const off = { ...s, enabled: false };
    expect(safetyGate(goodSafety, off).status).toBe('pass');
    expect(tags({ ...goodSafety, sell: { verdict: 'WARN' } }, off)).toEqual(['sell test']);
    expect(tags({ ...goodSafety, paper: undefined }, off)).toEqual(['paper round trip']);
    expect(tags({ ...goodSafety, sell: { verdict: 'FAIL' }, paper: undefined }, { ...off, strictUnknown: true })).toEqual(['sell test', 'paper round trip']);
  });
  it('compulsory paper round trip: not run / failed / above cap rejects', () => {
    expect(tags({ ...goodSafety, paper: undefined })).toContain('paper round trip');
    expect(tags({ ...goodSafety, paper: { ...goodSafety.paper!, ok: false, error: 'paper sell filled at $0 (cannot sell)' } })).toContain('paper round trip');
    expect(tags({ ...goodSafety, paper: { ...goodSafety.paper!, roundTripPct: 16 } })).toContain('paper round trip');
    expect(tags({ ...goodSafety, paper: { ...goodSafety.paper!, roundTripPct: 9 } }, { ...s, maxPaperRoundTripPct: 8 })).toContain('paper round trip');
    // a config bypassing sanitize still cannot loosen past the safe cap
    expect(tags({ ...goodSafety, paper: { ...goodSafety.paper!, roundTripPct: 40 } }, { ...s, maxPaperRoundTripPct: 90 })).toContain('paper round trip');
    expect(tags({ ...goodSafety, sell: { verdict: 'PASS', roundTripPct: 40 } }, { ...s, maxSellRoundTripPct: 90 })).toContain('sell test');
  });
  it('verified contract, taxes, LP lock, holders', () => {
    expect(tags({ ...goodSafety, verify: { verified: false, reason: 'no source', chainKind: 'evm' } })).toContain('verified');
    expect(tags({ ...goodSafety, verify: undefined })).toContain('verified');
    expect(tags({ ...goodSafety, sell: { verdict: 'PASS', sellTax: 12 } })).toContain('tax');
    expect(tags({ ...goodSafety, sell: { verdict: 'PASS' }, sec: { ...goodSafety.sec, buyTax: 9 } })).toContain('tax');
    expect(tags({ ...goodSafety, sec: { lpLockedPct: 10, top10Pct: 20 } })).toContain('lp lock');
    expect(tags({ ...goodSafety, sec: { lpLockedPct: 100, top10Pct: 70 } })).toContain('holders');
  });
  it('unknowns pass by default and fail when strict', () => {
    const unk: SafetyFacts = { ...goodSafety, sec: {}, sell: { verdict: 'PASS' }, launch: undefined };
    expect(safetyGate(unk, s).status).toBe('pass');
    const t = tags(unk, { ...s, strictUnknown: true });
    expect(t).toEqual(expect.arrayContaining(['tax', 'lp lock', 'holders', 'launch']));
  });
  it('launch fairness floor and dev dump', () => {
    expect(tags({ ...goodSafety, launch: { score: 20, verdict: 'mixed', devSells: 0, devSoldUsd: 0, bundles: 3 } })).toContain('launch');
    expect(tags({ ...goodSafety, launch: { score: 80, verdict: 'unfair', devSells: 0, devSoldUsd: 0, bundles: 0 } })).toContain('launch');
    expect(tags({ ...goodSafety, launch: { score: 80, verdict: 'fair', devSells: 2, devSoldUsd: 5000, bundles: 0 } })).toContain('dev dump');
    expect(tags({ ...goodSafety, launch: { score: 80, verdict: 'fair', devSells: 2, devSoldUsd: 5000, bundles: 0 } }, { ...s, noDevDump: false })).not.toContain('dev dump');
  });
  it('phases: heavy and compulsory checks run only for survivors', () => {
    const noHeavy: SafetyFacts = { ...goodSafety, sell: undefined, verify: undefined, launch: undefined, paper: undefined };
    expect(safetyGate(noHeavy, s, 'scan').status).toBe('pass');
    expect(tags(noHeavy, s, 'checks')).toEqual(['verified']);
    expect(tags({ ...noHeavy, verify: goodSafety.verify }, s, 'checks')).toEqual([]);
    expect(tags({ ...noHeavy, verify: goodSafety.verify }, s, 'full')).toEqual(['sell test', 'paper round trip']);
  });
  it('the Safety stage is never "off": the compulsory checks always gate', () => {
    expect(safetyGate({ sellAvailable: false }, { ...s, enabled: false }).status).toBe('fail');
  });
});

describe('compulsory checks cannot be disabled', () => {
  it('no config switch exists and stored flags are ignored', () => {
    const c = sanitizeConfig({ safety: { requireSellPass: false, allowSellWarn: true, paperRoundTrip: false, maxPaperRoundTripPct: 99, maxSellRoundTripPct: 99, maxBuyTaxPct: 50, maxSellTaxPct: 50, paperProbeUsd: 1e6 } });
    const sc = c.safety as unknown as Record<string, unknown>;
    expect(sc.requireSellPass).toBeUndefined();
    expect(sc.allowSellWarn).toBeUndefined();
    expect(sc.paperRoundTrip).toBeUndefined();
    expect(c.safety.maxPaperRoundTripPct).toBe(SAFE_CAPS.maxPaperRoundTripPct);
    expect(c.safety.maxSellRoundTripPct).toBe(SAFE_CAPS.maxSellRoundTripPct);
    expect(c.safety.maxBuyTaxPct).toBe(SAFE_CAPS.maxBuyTaxPct);
    expect(c.safety.maxSellTaxPct).toBe(SAFE_CAPS.maxSellTaxPct);
    expect(c.safety.paperProbeUsd).toBe(SAFE_CAPS.paperProbeUsd);
    // tightening is kept
    expect(sanitizeConfig({ safety: { maxPaperRoundTripPct: 5 } }).safety.maxPaperRoundTripPct).toBe(5);
    expect(COMPULSORY).toEqual(['sell test', 'paper round trip']);
  });
  it('every preset and a stored config keep them within caps', () => {
    for (const id of Object.keys(PRESETS) as Array<keyof typeof PRESETS>) {
      const c = presetConfig(id);
      expect(c.safety.maxPaperRoundTripPct).toBeLessThanOrEqual(SAFE_CAPS.maxPaperRoundTripPct);
      expect(c.safety.maxSellRoundTripPct).toBeLessThanOrEqual(SAFE_CAPS.maxSellRoundTripPct);
      expect(safetyGate({ ...goodSafety, sell: { verdict: 'WARN' } }, c.safety).status).toBe('fail');
      expect(safetyGate({ ...goodSafety, paper: undefined }, c.safety).status).toBe('fail');
    }
    const kv = memKV();
    kv.m.set(PIPE_KEY, JSON.stringify({ config: { safety: { enabled: false, maxPaperRoundTripPct: 80 } } }));
    const l = loadPipeState(kv);
    expect(l.config.safety.maxPaperRoundTripPct).toBe(SAFE_CAPS.maxPaperRoundTripPct);
    expect(safetyGate({ ...goodSafety, sell: { verdict: 'FAIL' } }, l.config.safety).status).toBe('fail');
  });
});

describe('paper round trip (scratch wallet)', () => {
  const p = pair({ priceUsd: 0.01, liquidityUsd: 100_000 });
  it('completes with measured taxes and impact, without touching the real paper wallet', () => {
    const real = newWallet(10_000, NOW);
    const before = JSON.stringify(real);
    const kv = memKV();
    const dispatch = vi.fn();
    vi.stubGlobal('document', { dispatchEvent: dispatch });
    try {
      const r = paperRoundTrip(p, { verdict: 'PASS', buyTax: 1, sellTax: 2 }, { usd: 10, feePct: 0.25, now: NOW });
      expect(r.ok).toBe(true);
      expect(r.buyUsd).toBe(10);
      expect(r.buyQty).toBeGreaterThan(0);
      expect(r.sellUsd).toBeGreaterThan(9);
      expect(r.sellUsd).toBeLessThan(10);
      expect(r.roundTripPct).toBeGreaterThan(3); // fees 2×0.25% + taxes 1%+2% + impact
      expect(r.roundTripPct).toBeLessThan(4);
      expect(r.sellFillPrice).toBeLessThan(r.buyFillPrice);
      expect(dispatch).not.toHaveBeenCalled(); // no 'trademax:coin-trade-done' for probe fills
    } finally {
      vi.unstubAllGlobals();
    }
    expect(JSON.stringify(real)).toBe(before);
    expect(kv.m.size).toBe(0);
  });
  it('fails on a cannot-sell token (paper sell fills at $0)', () => {
    const r = paperRoundTrip(p, { verdict: 'FAIL', canSell: false }, { usd: 10, now: NOW });
    expect(r.ok).toBe(false);
    expect(r.sellUsd).toBe(0);
    expect(r.error).toMatch(/\$0/);
    expect(safetyGate({ ...goodSafety, paper: r }, defaultConfig().safety).fails.map((f) => f.tag)).toContain('paper round trip');
  });
  it('fails without price / liquidity, and the cap is enforced on heavy taxes', () => {
    expect(paperRoundTrip(pair({ priceUsd: 0 }), undefined, { usd: 10, now: NOW }).ok).toBe(false);
    expect(paperRoundTrip(pair({ liquidityUsd: 0 }), undefined, { usd: 10, now: NOW }).ok).toBe(false);
    const taxed = paperRoundTrip(p, { verdict: 'PASS', buyTax: 9, sellTax: 9 }, { usd: 10, now: NOW });
    expect(taxed.ok).toBe(true);
    expect(taxed.roundTripPct).toBeGreaterThan(15);
    expect(safetyGate({ ...goodSafety, sell: { verdict: 'PASS' }, paper: taxed }, defaultConfig().safety).fails.map((f) => f.tag)).toContain('paper round trip');
  });
});

describe('analysis gate + ranking', () => {
  const a = defaultConfig().analysis;
  const facts = { pump: { score: 70, blocks: [], band: 'elevated' as const }, momentum: 65, hold: 50, social: 40, safetyScore: 80, regime: 'neutral' as const, ageH: 6 };
  it('ranks by weighted mean of the available parts', () => {
    const w1 = { ...a, weights: { pump: 1, momentum: 0, hold: 0, social: 0, safety: 0, fresh: 0 } };
    expect(rankScore(facts, w1, 72)).toBe(70);
    expect(rankScore({ pump: facts.pump }, a, 72)).toBe(70); // missing parts leave the denominator
    expect(rankScore({}, a, 72)).toBe(0);
  });
  it('smart money boosts rank up to the cap', () => {
    const base = rankScore(facts, a, 72);
    expect(rankScore({ ...facts, smartWallets: 2 }, a, 72)).toBe(Math.min(100, base + 10));
    expect(rankScore({ ...facts, smartWallets: 50 }, a, 72)).toBe(Math.min(100, base + a.smartMaxBoost));
  });
  it('gate floors', () => {
    expect(analysisGate(facts, a, 72).result.status).toBe('pass');
    const tags = (x: object, cfg = a) => analysisGate({ ...facts, ...x }, cfg, 72).result.fails.map((f) => f.tag);
    expect(tags({ pump: { score: 20, blocks: [], band: 'low' } })).toContain('pump');
    expect(tags({ pump: { score: 90, blocks: ['honeypot'], band: 'high' } })).toContain('pump');
    expect(tags({ pump: undefined })).toContain('pump');
    expect(tags({ momentum: 10 })).toContain('momentum');
    expect(tags({ hold: 10 }, { ...a, minHold: 40 })).toContain('hold');
    expect(tags({ momentum: undefined })).toContain('momentum');
  });
  it('market regime filter', () => {
    expect(analysisGate({ ...facts, regime: 'risk-off' }, a, 72).result.fails[0].tag).toBe('regime');
    expect(analysisGate({ ...facts, regime: 'neutral' }, { ...a, regime: 'risk-on-only' }, 72).result.fails[0].tag).toBe('regime');
    expect(analysisGate({ ...facts, regime: 'risk-off' }, { ...a, regime: 'any' }, 72).result.status).toBe('pass');
  });
  it('min rank', () => {
    expect(analysisGate(facts, { ...a, minRank: 99 }, 72).result.fails.map((f) => f.tag)).toContain('rank');
  });
  it('optional checks off still reports a rank and still gates on pump', () => {
    const r = analysisGate({ ...facts, momentum: 0, regime: 'risk-off' }, { ...a, enabled: false }, 72);
    expect(r.result.status).toBe('pass');
    expect(r.rank).toBeGreaterThan(0);
    expect(analysisGate({ ...facts, pump: undefined }, { ...a, enabled: false }, 72).result.status).toBe('fail');
  });
});

describe('compulsory pump analysis', () => {
  const a = defaultConfig().analysis;
  const facts = { pump: { score: 70, blocks: [] as string[], band: 'elevated' as const }, momentum: 65, regime: 'neutral' as const };
  it('cannot be disabled: no switch, floor enforced by sanitize, presets and stored configs', () => {
    const c = sanitizeConfig({ analysis: { enabled: false, minPump: 0, pumpRequired: false } });
    expect((c.analysis as unknown as Record<string, unknown>).pumpRequired).toBeUndefined();
    expect(c.analysis.minPump).toBe(PUMP_FLOOR);
    expect(sanitizeConfig({ analysis: { minPump: 75 } }).analysis.minPump).toBe(75);
    for (const id of Object.keys(PRESETS) as Array<keyof typeof PRESETS>) expect(presetConfig(id).analysis.minPump).toBeGreaterThanOrEqual(PUMP_FLOOR);
    const kv = memKV();
    kv.m.set(PIPE_KEY, JSON.stringify({ config: { analysis: { enabled: false, minPump: 1 } } }));
    expect(loadPipeState(kv).config.analysis.minPump).toBe(PUMP_FLOOR);
  });
  it('missing / uncomputable score rejects with the reason', () => {
    const r = analysisGate({ ...facts, pump: undefined, pumpError: 'no candles' }, { ...a, enabled: false }, 72).result;
    expect(r.status).toBe('fail');
    expect(r.fails[0]).toMatchObject({ tag: 'pump' });
    expect(r.fails[0].text).toContain('no candles');
    const blocked = analysisGate({ ...facts, pump: { score: 5, blocks: ['honeypot'], band: 'low' } }, a, 72).result;
    expect(blocked.fails[0].text).toContain('honeypot');
  });
  it('below-minimum rejects; a raw config below the floor still uses the floor', () => {
    expect(analysisGate({ ...facts, pump: { score: 55, blocks: [], band: 'moderate' } }, { ...a, minPump: 60 }, 72).result.fails[0].tag).toBe('pump');
    expect(analysisGate({ ...facts, pump: { score: PUMP_FLOOR - 1, blocks: [], band: 'low' } }, { ...a, minPump: 0, minRank: 0 }, 72).result.fails[0].tag).toBe('pump');
    expect(analysisGate({ ...facts, pump: { score: PUMP_FLOOR, blocks: [], band: 'moderate' } }, { ...a, minPump: 0, minRank: 0, minMomentum: 0 }, 72).result.status).toBe('pass');
  });
  it('exit plan pre-fills the Monitor rules (stop never looser than the template)', () => {
    const plan = { stopPct: -22.4, targets: [{ mult: 2, sellPct: 35, price: 0, rMultiple: 0 }, { mult: 3, sellPct: 30, price: 0, rMultiple: 0 }] };
    const r = rulesForEntry({ rules: DEFAULT_RULES, usePumpPlan: true }, plan);
    expect(r.stopLossPct).toBe(22);
    expect(r.tp).toEqual([{ mult: 2, pct: 35 }, { mult: 3, pct: 30 }]);
    expect(r.trail).toEqual(DEFAULT_RULES.trail);
    expect(rulesForEntry({ rules: DEFAULT_RULES, usePumpPlan: true }, { ...plan, stopPct: -50 }).stopLossPct).toBe(35);
    expect(rulesForEntry({ rules: DEFAULT_RULES, usePumpPlan: false }, plan)).toEqual(DEFAULT_RULES);
    expect(rulesForEntry({ rules: DEFAULT_RULES, usePumpPlan: true })).toEqual(DEFAULT_RULES);
  });
});

describe('trade sizing, caps, de-dupe', () => {
  const t = defaultConfig().trade;
  it('paper size: configured USD cut by the impact cap', () => {
    expect(sizeTrade({ ...t, sizeUsd: 25, maxImpactPct: 2 }, DEFAULT_LIMITS, 1_000_000).usd).toBe(25);
    const thin = sizeTrade({ ...t, sizeUsd: 25, maxImpactPct: 2 }, DEFAULT_LIMITS, 1000);
    expect(thin.usd).toBe(10); // 2% of half of $1000
    expect(thin.notes.join()).toMatch(/impact/);
    expect(sizeTrade({ ...t, sizeUsd: 500, maxImpactPct: 0 }, DEFAULT_LIMITS, 1000).usd).toBe(500);
  });
  it('real size never exceeds the Trade limits', () => {
    const r = sizeTrade({ ...t, target: 'real', sizeUsd: 500, maxImpactPct: 0 }, DEFAULT_LIMITS, 1e9);
    expect(r.usd).toBe(DEFAULT_LIMITS.perTradeUsd);
    expect(r.notes.join()).toMatch(/per-trade/);
    // limits' impact cap applies to real even when the pipeline's is off
    expect(sizeTrade({ ...t, target: 'real', sizeUsd: 50, maxImpactPct: 0 }, { ...DEFAULT_LIMITS, maxImpactPct: 1 }, 2000).usd).toBe(10);
    for (const liq of [500, 5000, 50_000, 5e6]) for (const size of [1, 30, 80, 1000]) expect(sizeTrade({ ...t, target: 'real', sizeUsd: size }, DEFAULT_LIMITS, liq).usd).toBeLessThanOrEqual(DEFAULT_LIMITS.perTradeUsd);
  });
  const entry = (o: Partial<Entry> = {}): Entry => ({ key: 'solana:A', chainId: 'solana', address: 'A', symbol: 'A', mode: 'paper', usd: 10, at: NOW - H, rank: 60, status: 'paper-bought', auto: false, note: '', rules: DEFAULT_RULES, ...o });
  const gi = (o = {}) => ({ key: 'solana:B', chainId: 'solana', usd: 20, safetyOn: true, runCount: 0, limits: DEFAULT_LIMITS, now: NOW, ...o });
  it('passes when nothing blocks', () => {
    expect(tradeGate(gi(), t, { entries: [], seen: {} }).status).toBe('pass');
  });
  it('de-dupes open entries and honours cooldown', () => {
    const tags = (s: { entries: Entry[]; seen: Record<string, number> }, i = gi()) => tradeGate(i, t, s).fails.map((f) => f.tag);
    expect(tags({ entries: [entry({ key: 'solana:B' })], seen: {} })).toContain('duplicate');
    expect(tags({ entries: [entry({ key: 'solana:B', closedAt: NOW - 1000 })], seen: { 'solana:B': NOW - H } })).toEqual(['cooldown']);
    expect(tags({ entries: [], seen: { 'solana:B': NOW - 13 * H } })).toEqual([]);
  });
  it('max open, daily cap, per-run cap', () => {
    const open3 = [1, 2, 3].map((i) => entry({ key: `k${i}` }));
    expect(tradeGate(gi(), t, { entries: open3, seen: {} }).fails.map((f) => f.tag)).toContain('max open');
    const day = [1, 2, 3, 4, 5].map((i) => entry({ key: `d${i}`, closedAt: NOW }));
    expect(entriesToday({ entries: day }, NOW)).toBe(5);
    expect(tradeGate(gi(), t, { entries: day, seen: {} }).fails.map((f) => f.tag)).toContain('daily cap');
    expect(tradeGate(gi({ runCount: 1 }), t, { entries: [], seen: {} }).fails.map((f) => f.tag)).toContain('run cap');
    // blocked entries do not count
    expect(entriesToday({ entries: [entry({ status: 'blocked' })] }, NOW)).toBe(0);
  });
  it('real target needs Safety on and an allowed chain; zero size fails', () => {
    const real = { ...t, target: 'real' as const };
    expect(tradeGate(gi({ safetyOn: false }), real, { entries: [], seen: {} }).fails[0].tag).toBe('safety off');
    expect(tradeGate(gi({ chainId: 'tron' }), real, { entries: [], seen: {} }).fails.map((f) => f.tag)).toContain('chain');
    expect(tradeGate(gi({ usd: 0 }), t, { entries: [], seen: {} }).fails.map((f) => f.tag)).toContain('size');
    expect(tradeGate(gi({ safetyOn: false }), t, { entries: [], seen: {} }).status).toBe('pass'); // paper may run without safety
  });
  it('recordEntry sets cooldown only for non-blocked entries', () => {
    const s = emptyPipeState();
    recordEntry(s, entry({ key: 'x', status: 'blocked' }));
    expect(s.seen.x).toBeUndefined();
    recordEntry(s, entry({ key: 'y' }));
    expect(s.seen.y).toBe(NOW - H);
    expect(s.entries.length).toBe(2);
  });
});

describe('safety contract: trade events', () => {
  const p = pair();
  it('real mode sends auto:true ONLY when armed unattended in the pipeline', () => {
    expect(realTradeEvent({ realSign: 'approve' }, p, 20)).toEqual({ chainId: 'solana', address: p.address, side: 'buy', usd: 20 });
    expect('auto' in realTradeEvent({ realSign: 'approve' }, p, 20)).toBe(false);
    expect(realTradeEvent({ realSign: 'unattended' }, p, 20).auto).toBe(true);
    const c = defaultConfig();
    c.trade.target = 'real';
    c.run.act = true;
    const plan = planAction(c, p, 20, { dryRun: false });
    expect(plan.kind === 'real' && plan.event.auto).toBeFalsy();
    c.trade.realSign = 'unattended';
    const plan2 = planAction(c, p, 20, { dryRun: false });
    expect(plan2.kind === 'real' && plan2.event.auto).toBe(true);
  });
  it('dry run and execute-off never plan anything', () => {
    const c = defaultConfig();
    c.trade.target = 'real';
    c.trade.realSign = 'unattended';
    c.run.act = true;
    expect(planAction(c, p, 20, { dryRun: true }).kind).toBe('none');
    c.run.act = false;
    expect(planAction(c, p, 20, { dryRun: false }).kind).toBe('none');
    c.run.act = true;
    c.trade.enabled = false;
    expect(planAction(c, p, 20, { dryRun: false }).kind).toBe('none');
  });
  it('paper mode never emits a real trade event', () => {
    const c = defaultConfig();
    c.run.act = true;
    c.trade.realSign = 'unattended'; // irrelevant for paper
    const plan = planAction(c, p, 20, { dryRun: false });
    expect(plan.kind).toBe('paper');
    const emitTrade = vi.fn();
    const paperBuy = vi.fn(() => ({ ok: true as const }));
    const r = executePlan(plan, { emitTrade, paperBuy });
    expect(emitTrade).not.toHaveBeenCalled();
    expect(paperBuy).toHaveBeenCalledWith(20);
    expect(r?.status).toBe('paper-bought');
    const refused = executePlan(plan, { emitTrade, paperBuy: () => ({ ok: false, error: 'Not enough cash' }) });
    expect(refused?.status).toBe('blocked');
    expect(emitTrade).not.toHaveBeenCalled();
  });
  it('real plan dispatches exactly one event and never paper-buys', () => {
    const emitTrade = vi.fn();
    const paperBuy = vi.fn(() => ({ ok: true as const }));
    const r = executePlan({ kind: 'real', event: realTradeEvent({ realSign: 'approve' }, p, 15) }, { emitTrade, paperBuy });
    expect(emitTrade).toHaveBeenCalledTimes(1);
    expect(paperBuy).not.toHaveBeenCalled();
    expect(r).toMatchObject({ status: 'proposed', auto: false });
    expect(executePlan({ kind: 'none', reason: 'dry run' }, { emitTrade, paperBuy })).toBeUndefined();
    expect(emitTrade).toHaveBeenCalledTimes(1);
  });
});

describe('funnel + candidates', () => {
  const st = (stage: StageResult['stage'], status: StageResult['status'], tag?: string): StageResult => ({ stage, status, ok: [], fails: tag ? [{ tag, text: `${tag} text` }] : [] });
  const cand = (find: StageResult, safety: StageResult, analysis: StageResult, trade: StageResult, rank = 0) => ({ stages: { ...emptyStages(), find, safety, analysis, trade }, rank });
  const cands = [
    cand(st('find', 'fail', 'liquidity'), st('safety', 'pending'), st('analysis', 'pending'), st('trade', 'pending')),
    cand(st('find', 'fail', 'liquidity'), st('safety', 'pending'), st('analysis', 'pending'), st('trade', 'pending')),
    cand(st('find', 'fail', 'age'), st('safety', 'pending'), st('analysis', 'pending'), st('trade', 'pending')),
    cand(st('find', 'pass'), st('safety', 'fail', 'sell test'), st('analysis', 'pending'), st('trade', 'pending'), 10),
    cand(st('find', 'pass'), st('safety', 'pass'), st('analysis', 'pass'), st('trade', 'fail', 'cooldown'), 50),
    cand(st('find', 'pass'), st('safety', 'pass'), st('analysis', 'pass'), st('trade', 'pass'), 70),
  ];
  it('counts entered / passed per stage with top reasons', () => {
    const f = funnel(cands);
    expect(f.map((r) => [r.stage, r.entered, r.passed])).toEqual([
      ['find', 6, 3],
      ['safety', 3, 2],
      ['analysis', 2, 2],
      ['trade', 2, 1],
      ['monitor', 0, 0],
    ]);
    expect(f[0].top[0]).toEqual({ tag: 'liquidity', n: 2, example: 'liquidity text' });
    expect(f[0].top[1].tag).toBe('age');
    expect(f[1].top[0].tag).toBe('sell test');
  });
  it('firstFail and sort (deepest stage first, then rank)', () => {
    expect(firstFail(cands[3])).toBe('safety');
    expect(firstFail(cands[5])).toBeUndefined();
    const sorted = sortCands([...cands]);
    expect(sorted[0]).toBe(cands[5]);
    expect(sorted[1]).toBe(cands[4]);
  });
});

describe('monitor', () => {
  it('maps the rule template onto paper rules and text', () => {
    expect(toPaperRules(DEFAULT_RULES)).toEqual({ tp: 100, sl: 35, trail: 25, timeMin: 48 * 60 });
    expect(toPaperRules({ tp: [] })).toEqual({});
    expect(rulesText(DEFAULT_RULES)).toContain('SL −35%');
    expect(rulesText({ tp: [] })).toBe('no exit rules');
  });
  it('live P/L for paper and real entries', () => {
    const k1 = tokenKey('solana', 'P1');
    const k2 = tokenKey('base', '0xABC');
    const entries: Entry[] = [
      { key: k1, chainId: 'solana', address: 'P1', symbol: 'P', mode: 'paper', usd: 20, at: NOW - H, rank: 60, status: 'paper-bought', auto: false, note: '', rules: DEFAULT_RULES },
      { key: k2, chainId: 'base', address: '0xABC', symbol: 'R', mode: 'real', usd: 30, at: NOW - H, rank: 60, status: 'proposed', auto: false, note: '', rules: DEFAULT_RULES },
      { key: 'solana:gone', chainId: 'solana', address: 'gone', symbol: 'G', mode: 'paper', usd: 10, at: NOW - H, rank: 60, status: 'paper-bought', auto: false, note: '', rules: DEFAULT_RULES },
      { key: 'x', chainId: 'solana', address: 'x', symbol: 'X', mode: 'paper', usd: 10, at: NOW, rank: 0, status: 'blocked', auto: false, note: '', rules: DEFAULT_RULES },
    ];
    const trip = { mode: 'real', chainId: 'base', address: '0xabc', status: 'open', openedAt: NOW - H + 60_000, qtyOpen: 100, avgEntry: 0.3, cost: 30, pnlUsd: 0, pnlPct: 0 } as unknown as RoundTrip;
    const rows = monitorRows(entries, { trips: [trip], paper: { [k1]: { qty: 1000, cost: 20, lastPrice: 0.02 } }, prices: { [k1]: 0.03, [k2]: 0.45 } });
    expect(rows.length).toBe(3);
    expect(rows[0]).toMatchObject({ state: 'open', valueUsd: 30, pnlUsd: 10 });
    expect(rows[0].pnlPct).toBeCloseTo(50);
    expect(rows[1].state).toBe('open');
    expect(rows[1].pnlUsd).toBeCloseTo(15);
    expect(rows[2].state).toBe('closed');
    const awaiting = monitorRows([entries[1]], { trips: [], paper: {}, prices: {} }, entries[1].at + 60_000);
    expect(awaiting[0].state).toBe('awaiting fill');
  });
});

describe('find source picker', () => {
  const ids = FIND_SOURCES.map((d) => d.id as string);
  it('lists every scanner source from SOURCE_DEFS plus the watchlist', () => {
    for (const d of SOURCE_DEFS) expect(ids).toContain(d.id);
    expect(ids).toContain('watchlist');
    expect(ids).not.toContain('pumpportal');
    const extra = findSources([...SOURCE_DEFS, { id: 'newsrc' as never, label: 'New', host: 'x', modes: ['new'], on: true, desc: '' }]);
    expect(extra.map((d) => d.id)).toContain('newsrc');
    expect(FIND_SOURCES.find((d) => d.id === 'zora')?.chains).toEqual(['base']);
    expect(FIND_SOURCES.find((d) => d.id === 'dexscreener')?.chains).toBeUndefined();
  });
  it('master state: all / none / some (indeterminate)', () => {
    expect(pickState(Object.fromEntries(ids.map((i) => [i, true])), ids)).toBe('all');
    expect(pickState({}, ids)).toBe('none');
    expect(pickState({ jupiter: true }, ids)).toBe('some');
  });
  it('select all, quick picks, toggle', () => {
    const f = defaultConfig().find;
    const all = pickSources(f, 'all');
    expect(pickState(all.sources, ids)).toBe('all');
    expect(all.modes).toEqual(['trending', 'new', 'launchpads']);
    const lp = pickSources(f, 'launchpads');
    expect(lp.modes).toEqual(['launchpads']);
    expect(lp.sources.zora && lp.sources.jupiter).toBe(true);
    expect(lp.sources.dexscreener).toBe(false);
    const tr = pickSources(f, 'trending');
    expect(tr.modes).toEqual(['trending']);
    expect(tr.sources.coingecko && tr.sources.dexcto).toBe(true);
    expect(tr.sources.zora).toBe(false);
    expect(pickSources(f, { id: 'watchlist', on: true }).sources.watchlist).toBe(true);
  });
  it('at least one source must stay selected', () => {
    const f = defaultConfig().find;
    const none = pickSources(f, 'none');
    expect(none.message).toMatch(/At least one/);
    expect(none.sources).toEqual(f.sources);
    const one = { ...f, sources: { jupiter: true } };
    const off = pickSources(one, { id: 'jupiter', on: false });
    expect(off.message).toBeDefined();
    expect(off.sources.jupiter).toBe(true);
    // stored config with nothing ticked falls back to the defaults
    const c = sanitizeConfig({ find: { sources: Object.fromEntries(ids.map((i) => [i, false])) } });
    expect(pickState(c.find.sources, ids)).not.toBe('none');
    // saved in presets / config
    const s = emptyPipeState();
    s.config.find.sources = pickSources(f, 'launchpads').sources;
    saveCustomPreset(s, 'lp');
    expect(s.custom.lp.find.sources.zora).toBe(true);
    expect(s.custom.lp.find.sources.dexscreener).toBe(false);
  });
  it('chain picker with All chains and at-least-one', () => {
    const all = ['solana', 'base', 'bsc'];
    expect(pickChains(['base'], all, 'all').chains).toEqual([]);
    expect(pickChains([], all, { id: 'base', on: false }).chains).toEqual(['solana', 'bsc']);
    expect(pickChains(['solana', 'bsc'], all, { id: 'base', on: true }).chains).toEqual([]);
    const last = pickChains(['base'], all, { id: 'base', on: false });
    expect(last.message).toBeDefined();
    expect(last.chains).toEqual(['base']);
  });
  it('funnel per source', () => {
    const ok = (stage: StageResult['stage']): StageResult => ({ stage, status: 'pass', ok: [], fails: [] });
    const bad: StageResult = { stage: 'find', status: 'fail', ok: [], fails: [{ tag: 'age', text: '' }] };
    const c = [
      { pair: pair({ origins: ['Jupiter', 'pump.fun'] }), stages: { ...emptyStages(), find: ok('find'), safety: ok('safety'), analysis: ok('analysis'), trade: ok('trade') } },
      { pair: pair({ origins: ['Jupiter'] }), stages: { ...emptyStages(), find: bad } },
    ];
    const r = sourceCounts(c);
    expect(r[0]).toEqual({ origin: 'Jupiter', found: 2, passedFind: 1, passedAll: 1 });
    expect(r[1]).toEqual({ origin: 'pump.fun', found: 1, passedFind: 1, passedAll: 1 });
  });
});

describe('entry timing — buyers waiting (mocked key-level model)', () => {
  const e = defaultConfig().analysis.entry;
  const sig = (o: Partial<EntrySignal> = {}): EntrySignal => ({
    state: 'buy',
    entryZone: { lo: 0.009, hi: 0.0105 },
    fair: 0.011,
    discountPct: 5,
    stop: 0.0085,
    invalidation: 0.008,
    nearestSupply: { price: 0.016, lo: 0.015, hi: 0.017, strength: 60 },
    nearestDemand: { price: 0.0095, lo: 0.009, hi: 0.01, strength: 70, accumulating: true },
    rrToSupply: 3,
    reasons: ['buyers waiting at 0.0095'],
    confidence: 'medium',
    ...o,
  });
  const mock: EntrySignalFn = vi.fn((_c, _t, price) => (price <= 0.0105 ? sig() : sig({ state: 'wait', reasons: ['price above the buyer zone'] })));
  it('defaults', () => {
    expect(e).toEqual({ enabled: true, requireBuy: true, minZoneStrength: 50, requireAccumulating: false, minRR: 2, maxWaitH: 24, maxAboveFairPct: 0, breakout: true });
  });
  it('BUY proceeds, WAIT waits, AVOID rejects with reasons', () => {
    expect(entryDecision(mock([], undefined, 0.01), e, 0.01).decision).toBe('buy');
    const w = entryDecision(mock([], undefined, 0.012), e, 0.012);
    expect(w.decision).toBe('wait');
    expect(w.reason).toContain('price above the buyer zone');
    const av = entryDecision(sig({ state: 'avoid', reasons: ['heavy supply overhead'] }), e, 0.01);
    expect(av.decision).toBe('avoid');
    expect(av.fails[0]).toMatchObject({ tag: 'entry avoid' });
    expect(av.reason).toContain('heavy supply');
  });
  it('floors turn BUY into WAIT', () => {
    expect(entryDecision(sig({ nearestDemand: { price: 1, lo: 1, hi: 1, strength: 30 } }), e, 0.01).reason).toMatch(/strength/);
    expect(entryDecision(sig({ nearestDemand: { price: 1, lo: 1, hi: 1, strength: 80, accumulating: false } }), { ...e, requireAccumulating: true }, 0.01).reason).toMatch(/accumulating/);
    expect(entryDecision(sig({ rrToSupply: 1.2 }), e, 0.01).reason).toMatch(/reward:risk/);
    expect(entryDecision(sig(), e, 0.0115).reason).toMatch(/above fair/);
    expect(entryDecision(sig(), { ...e, maxAboveFairPct: 10 }, 0.0115).decision).toBe('buy');
    expect(entryDecision(sig({ state: 'wait' }), { ...e, requireBuy: false }, 0.01).decision).toBe('buy');
  });
  it('model not loaded / off never blocks', () => {
    expect(entryDecision(undefined, e, 0.01, false)).toMatchObject({ decision: 'unavailable', fails: [] });
    expect(entryDecision(undefined, e, 0.01, false).ok[0]).toBe('Entry timing: model not loaded');
    expect(entryDecision(sig({ state: 'avoid' }), { ...e, enabled: false }, 0.01).decision).toBe('off');
  });
  it('runs last in Analysis and only after the compulsory pump passed', () => {
    const a = defaultConfig().analysis;
    const facts = { pump: { score: 70, blocks: [] as string[], band: 'elevated' as const }, momentum: 65, regime: 'neutral' as const };
    const wait = entryDecision(sig({ state: 'wait' }), e, 0.01);
    const r = analysisGate(facts, a, 72, wait).result;
    expect(r.status).toBe('fail');
    expect(r.fails.map((f) => f.tag)).toEqual(['entry wait']);
    const low = analysisGate({ ...facts, pump: { score: 10, blocks: [], band: 'low' } }, a, 72, wait).result;
    expect(low.fails.map((f) => f.tag)).not.toContain('entry wait');
    expect(low.fails[0].tag).toBe('pump');
    expect(analysisGate(facts, a, 72, entryDecision(sig(), e, 0.01)).result.status).toBe('pass');
    const f = funnel([{ stages: { ...emptyStages(), analysis: r } }, { stages: { ...emptyStages(), analysis: analysisGate(facts, a, 72, entryDecision(sig({ state: 'avoid' }), e, 0.01)).result } }]);
    expect(f[2]).toMatchObject({ entered: 2, passed: 0, wait: 1, avoid: 1 });
  });
  it('waiting list: re-check when price enters the zone, keep expiry, expire after max wait', () => {
    const s = emptyPipeState();
    const base = { key: 'solana:W', chainId: 'solana', address: 'W', symbol: 'W', zone: { lo: 0.009, hi: 0.0105 }, fair: 0.011, reason: 'wait', lastPrice: 0.012, rank: 60 };
    const it1 = upsertWaiting(s, base, e.maxWaitH, NOW);
    expect(it1.expiresAt).toBe(NOW + 24 * H);
    upsertWaiting(s, { ...base, lastPrice: 0.0115 }, e.maxWaitH, NOW + 2 * H);
    expect(s.waiting.length).toBe(1);
    expect(s.waiting[0].expiresAt).toBe(NOW + 24 * H);
    expect(waitingDue(s, { 'solana:W': 0.012 }, NOW + 3 * H).due).toEqual([]);
    expect(zoneDistancePct(0.012, base.zone)).toBeCloseTo(14.29, 1);
    expect(zoneDistancePct(0.01, base.zone)).toBe(0);
    const due = waitingDue(s, { 'solana:W': 0.0101 }, NOW + 4 * H);
    expect(due.due.map((w) => w.key)).toEqual(['solana:W']);
    // the re-check with the model now BUY at that price → proceeds
    expect(entryDecision(mock([], undefined, 0.0101), e, 0.0101).decision).toBe('buy');
    removeWaiting(s, 'solana:W');
    expect(s.waiting).toEqual([]);
    upsertWaiting(s, base, e.maxWaitH, NOW);
    const ex = waitingDue(s, {}, NOW + 25 * H);
    expect(ex.expired.length).toBe(1);
    expect(s.waiting).toEqual([]);
    // persisted
    const kv = memKV();
    upsertWaiting(s, base, 24, NOW);
    savePipeState(s, kv);
    expect(loadPipeState(kv).waiting[0].key).toBe('solana:W');
  });
  it('entry levels feed the Monitor rules: tighter stop, nearest supply as first TP', () => {
    const r = rulesForEntry({ rules: DEFAULT_RULES, usePumpPlan: false, useEntryLevels: true }, undefined, { price: 0.01, signal: sig() });
    expect(r.stopLossPct).toBe(15); // max(stop, invalidation) = 0.0085 → −15%, tighter than −35%
    expect(r.tp[0]).toEqual({ mult: 1.6, pct: 50 });
    expect(r.tp.slice(1).every((t) => t.mult > 1.6)).toBe(true);
    expect(rulesForEntry({ rules: DEFAULT_RULES, usePumpPlan: false, useEntryLevels: false }, undefined, { price: 0.01, signal: sig() })).toEqual(DEFAULT_RULES);
    const loose = rulesForEntry({ rules: DEFAULT_RULES, usePumpPlan: false, useEntryLevels: true }, undefined, { price: 0.01, signal: sig({ stop: 0.004, invalidation: 0.003 }) });
    expect(loose.stopLossPct).toBe(35);
  });
});

describe('paperRoundTrip: bonding-curve tokens (no pool liquidity yet)', () => {
  it('prices the probe from the sell test route and reproduces its round trip', async () => {
    const { paperRoundTrip } = await import('../src/coin/pipeline');
    const tok = { chainId: 'solana', address: 'CurveMint', symbol: 'CRV', priceUsd: 0.00001, liquidityUsd: 0, pairAddress: '' };
    const r = paperRoundTrip(tok, { verdict: 'PASS', buyTax: 0, sellTax: 0, roundTripPct: 3, canSell: true }, { usd: 20 });
    expect(r.ok).toBe(true);
    expect(r.via).toBe('route');
    expect(r.roundTripPct).toBeGreaterThan(2);
    expect(r.roundTripPct).toBeLessThan(4);
  });
  it('still fails when the route cannot sell or nothing was measured', async () => {
    const { paperRoundTrip } = await import('../src/coin/pipeline');
    const tok = { chainId: 'solana', address: 'CurveMint', symbol: 'CRV', priceUsd: 0.00001, liquidityUsd: 0, pairAddress: '' };
    expect(paperRoundTrip(tok, { verdict: 'PASS', roundTripPct: 3, canSell: false }, { usd: 20 }).ok).toBe(false);
    expect(paperRoundTrip(tok, { verdict: 'PASS' }, { usd: 20 }).ok).toBe(false);
  });
  it('uses the pool when there is liquidity', async () => {
    const { paperRoundTrip } = await import('../src/coin/pipeline');
    const r = paperRoundTrip({ chainId: 'solana', address: 'M', symbol: 'M', priceUsd: 1, liquidityUsd: 500_000, pairAddress: 'P' }, { verdict: 'PASS', roundTripPct: 1 }, { usd: 20 });
    expect(r.ok).toBe(true);
    expect(r.via).toBe('pool');
  });
});

describe('pump phase & probability (mocked phase / predict deps)', () => {
  const base = defaultConfig().analysis;
  const pc = (o: Partial<PhaseCfg> = {}): PhaseCfg => ({ ...base.phase, ...o });
  const ph = (p: PumpPhase): PhaseRead => ({ phase: p, reasons: [`mock ${p}`] });
  const prob = (p2: number, o: Partial<ProbRead> = {}): ProbRead => ({ pump2x: p2, pump3x: p2 / 2, horizonH: 24, baseRate: 0.013, confidence: { level: 'medium' }, topDrivers: [{ label: 'Volume surge', logOdds: 0.4 }], ...o });
  const ALL: PumpPhase[] = ['pre-pump', 'early', 'mid', 'late', 'exhausted', 'none'];
  const passing = (mode: PhaseCfg['mode']) => ALL.filter((p) => phaseDecision(ph(p), prob(0.02), pc({ mode })).decision === 'pass');
  const facts = { pump: { score: 70, blocks: [], band: 'elevated' as const }, momentum: 65, hold: 50, social: 40, safetyScore: 80, regime: 'neutral' as const, ageH: 6 };

  it('defaults: rank mode, late/exhausted rejection on, no floor, 24 h, a modest prob weight; sanitize clamps', () => {
    expect(base.phase).toEqual({ mode: 'rank', rejectLateExhausted: true, minPump2x: 0, horizonH: 24, probWeight: 1 });
    const c = sanitizeConfig({ analysis: { phase: { mode: 'yolo', rejectLateExhausted: false, minPump2x: 7, horizonH: 13, probWeight: 99 } } }).analysis.phase;
    expect(c).toEqual({ mode: 'rank', rejectLateExhausted: true, minPump2x: 1, horizonH: 24, probWeight: 10 });
    expect(sanitizeConfig({ analysis: { phase: { mode: 'early+mid', horizonH: 72 } } }).analysis.phase).toMatchObject({ mode: 'early+mid', horizonH: 72 });
    // Older stored configs without the step get it.
    expect(sanitizeConfig({ analysis: { minPump: 60 } }).analysis.phase.mode).toBe('rank');
  });
  it('rank mode rejects only late / exhausted, as already extended', () => {
    expect(passing('rank')).toEqual(['pre-pump', 'early', 'mid', 'none']);
    for (const p of ['late', 'exhausted'] as const) {
      const r = phaseDecision(ph(p), prob(0.2), pc());
      expect(r.decision).toBe('reject');
      expect(r.fails[0]).toEqual({ tag: 'phase', text: `Phase ${p}: ${EXTENDED_REASON}` });
      expect(EXTENDED_REASON).toBe("already extended — don't chase");
    }
  });
  it("'early' lets only pre-pump / early through; 'early+mid' adds mid", () => {
    expect(passing('early')).toEqual(['pre-pump', 'early']);
    expect(passing('early+mid')).toEqual(['pre-pump', 'early', 'mid']);
    expect(phaseDecision(ph('late'), prob(0.2), pc({ mode: 'early' })).fails[0].text).toContain(EXTENDED_REASON);
  });
  it('a missing phase read never blocks in rank mode, but does in the strict modes', () => {
    expect(phaseDecision(undefined, undefined, pc()).decision).toBe('unavailable');
    expect(phaseDecision(undefined, undefined, pc()).fails).toEqual([]);
    expect(phaseDecision(undefined, prob(0.05), pc({ mode: 'early' })).decision).toBe('reject');
  });
  it('minPump2x floor (0 = off) rejects coins below it or without a prediction', () => {
    expect(phaseDecision(ph('early'), prob(0.001), pc()).decision).toBe('pass');
    const lo = phaseDecision(ph('early'), prob(0.03), pc({ minPump2x: 0.05 }));
    expect(lo.decision).toBe('reject');
    expect(lo.fails[0].tag).toBe('P(2×)');
    expect(phaseDecision(ph('early'), prob(0.05), pc({ minPump2x: 0.05 })).decision).toBe('pass');
    expect(phaseDecision(ph('early'), undefined, pc({ minPump2x: 0.05 })).fails[0].text).toContain('not available');
    // Passing rows carry P(≥2×) with its confidence label.
    expect(phaseDecision(ph('mid'), prob(0.024), pc()).ok.join(' ')).toContain('P(≥2×) 2.4% in 24 h (medium confidence)');
  });
  it('P(≥2×) feeds the rank with probWeight (lift over the base rate); radar early score is a small tie-breaker', () => {
    expect(probPoints(PROB_BASE[24])).toBe(50);
    expect(probPoints(PROB_BASE[24] * 4)).toBe(100);
    expect(probPoints(PROB_BASE[24] / 2)).toBe(25);
    expect(probPoints(undefined)).toBeUndefined();
    const only = { ...base, weights: { pump: 1, momentum: 0, hold: 0, social: 0, safety: 0, fresh: 0 }, phase: pc({ probWeight: 1 }) };
    expect(rankScore({ pump: facts.pump, pump2x: 0.052, pump2xBase: 0.013 }, only, 72)).toBe(85); // (70 + 100) / 2
    expect(rankScore({ pump: facts.pump, pump2x: 0.013, pump2xBase: 0.013 }, only, 72)).toBe(60); // (70 + 50) / 2
    expect(rankScore({ pump: facts.pump }, only, 72)).toBe(70); // no prediction: leaves the denominator
    expect(rankScore({ pump: facts.pump, pump2x: 0.052 }, { ...only, phase: pc({ probWeight: 0 }) }, 72)).toBe(70);
    const hi = rankScore({ ...facts, pump2x: 0.06 }, base, 72);
    const low = rankScore({ ...facts, pump2x: 0.002 }, base, 72);
    expect(hi).toBeGreaterThan(low);
    const r0 = rankScore({ ...facts, pump2x: 0.02 }, base, 72);
    expect(rankScore({ ...facts, pump2x: 0.02, radar: 100 }, base, 72) - r0).toBeLessThanOrEqual(RADAR_TIE);
    expect(rankScore({ ...facts, pump2x: 0.02, radar: 100 }, base, 72)).toBeGreaterThan(r0);
  });
  it('runs after the compulsory pump analysis and before entry timing in the Analysis gate', () => {
    const a = { ...base, minRank: 0 };
    const late = phaseDecision(ph('late'), prob(0.1), a.phase);
    const r = analysisGate(facts, a, 72, entryDecision(undefined, a.entry, 1), late).result;
    expect(r.fails.map((f) => f.tag)).toEqual(['phase']);
    expect(r.ok.some((x) => x.startsWith('Entry timing'))).toBe(false); // entry not reached
    const noPump = analysisGate({ ...facts, pump: undefined }, a, 72, undefined, late).result;
    expect(noPump.fails.map((f) => f.tag)).toEqual(['pump']); // pump first; phase not evaluated
    const ok = analysisGate(facts, a, 72, undefined, phaseDecision(ph('early'), prob(0.02), a.phase)).result;
    expect(ok.status).toBe('pass');
    expect(ok.ok.slice(0, 3)).toEqual(['pump 70 (elevated)', 'phase early', 'P(≥2×) 2.0% in 24 h (medium confidence)']);
    // Applies even with the optional analysis checks off.
    expect(analysisGate(facts, { ...a, enabled: false }, 72, undefined, late).result.status).toBe('fail');
    // Funnel counts phase rejections.
    const st = emptyStages();
    st.analysis = r;
    expect(funnel([{ stages: st }]).find((x) => x.stage === 'analysis')?.phase).toBe(1);
  });
  it('the injected deps are called on the candles they are given (no fetching in the pipeline)', () => {
    const candles = [{ t: 1, o: 1, h: 1, l: 1, c: 1, v: 1 }];
    const phaseFn = vi.fn<PhaseFn>(() => ph('pre-pump'));
    const predictFn = vi.fn<PredictFn>(() => prob(0.004));
    const pair = { chainId: 'solana', address: 'M' } as TokenPair;
    const r = phaseDecision(phaseFn(candles), predictFn(candles, pair, 24), pc());
    expect(phaseFn).toHaveBeenCalledWith(candles);
    expect(predictFn).toHaveBeenCalledWith(candles, pair, 24);
    expect(r).toMatchObject({ decision: 'pass', phase: 'pre-pump' });
  });
});
