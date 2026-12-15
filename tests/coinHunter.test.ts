import { describe, expect, it } from 'vitest';
import { emptySecurity, type Security, type TokenPair } from '../src/coin/parsers';
import { HuntTape, huntScore, velocity, type Snap } from '../src/coin/hunter';
import { defaultConfig, entryDecision, igniting, loadPipeState, noteRejected, pickHeavy, recentlyRejected, REJECT_TTL_MS, type EntrySignal, type KV } from '../src/coin/pipeline';
import { oodClamp, usableFit } from '../src/coin/pumpPredict';
import { safetyScore } from '../src/coin/scoring';

const NOW = 1_800_000_000_000;
const H = 3_600_000;
const pair = (o: Partial<TokenPair> = {}): TokenPair => ({
  chainId: 'solana',
  dexId: 'raydium',
  pairAddress: 'Pool1',
  address: 'Mint1',
  name: 'Gem',
  symbol: 'GEM',
  quoteSymbol: 'SOL',
  priceUsd: 0.0004,
  liquidityUsd: 60_000,
  fdv: 400_000,
  mcap: 400_000,
  vol: { m5: 25_000, h1: 180_000, h6: 400_000, h24: 600_000 },
  chg: { m5: 6, h1: 35, h6: 60, h24: 80 },
  buys: { m5: 120, h1: 900, h6: 2500, h24: 4000 },
  sells: { m5: 50, h1: 400, h6: 1600, h24: 2800 },
  createdAt: NOW - 10 * H,
  websites: ['https://gem.io'],
  socials: [{ type: 'twitter', url: 'https://x.com/gem' }],
  boosts: 0,
  source: 'dexscreener',
  ...o,
});
const safe = { verdict: 'safe', gates: [] as string[] };
const snaps = (pts: Array<[number, number, number, number]>): Snap[] => pts.map(([h, mcap, liq, buys]) => ({ t: NOW + h * H, mcap, liq, buysH1: buys, sellsH1: 100, price: mcap / 1e9 }));

describe('3X hunter', () => {
  it('velocity needs two snapshots ≥ 10 min apart', () => {
    expect(velocity(snaps([[0, 1, 1, 1]]))).toBeUndefined();
    expect(velocity(snaps([[0, 1e5, 1, 1], [0.05, 2e5, 1, 1]]))).toBeUndefined();
    expect(velocity(snaps([[0, 1e5, 1e4, 100], [1, 2e5, 2e4, 150]]))).toMatchObject({ hours: 1, mcapX: 2, liqChgPct: 100, buysChgPct: 50 });
  });
  it('the tape merges close rescans, keeps order and caps history', () => {
    const t = new HuntTape();
    const p = pair();
    t.note('k', p, NOW);
    t.note('k', { ...p, mcap: 500_000 }, NOW + 30_000); // < 2 min: replaces, keeps the first time
    expect(t.get('k')).toHaveLength(1);
    expect(t.get('k')[0]).toMatchObject({ t: NOW, mcap: 500_000 });
    t.note('k', p, NOW + 5 * 60_000);
    expect(t.get('k')).toHaveLength(2);
    t.note('k', { ...p, priceUsd: 0 }, NOW + 10 * 60_000); // no price: ignored
    expect(t.get('k')).toHaveLength(2);
  });
  it('growth across rescans, breadth and radar lift a safe early coin into 3X watch', () => {
    const p = pair({ origins: ['DexScreener boosts', 'GeckoTerminal trending', 'Jupiter'] });
    const cold = huntScore({ pair: p, safety: safe, now: NOW });
    const hot = huntScore({ pair: p, safety: safe, radar: 80, snaps: snaps([[0, 200_000, 40_000, 500], [1, 400_000, 60_000, 900]]), now: NOW + H });
    expect(hot.score).toBeGreaterThan(cold.score);
    expect(hot.tier).toBe('3x-watch');
    expect(hot.parts.map((x) => x.label)).toEqual(expect.arrayContaining(['Cap climbing', 'Liquidity growing', 'More buyers', 'Many sources', 'Radar flow']));
  });
  it('no safety scan caps at 60; a hard gate blocks', () => {
    const p = pair({ origins: ['A', 'B', 'C'] });
    const sn = snaps([[0, 200_000, 40_000, 500], [1, 400_000, 60_000, 900]]);
    const un = huntScore({ pair: p, radar: 90, snaps: sn, now: NOW + H });
    expect(un.score).toBeLessThanOrEqual(60);
    expect(un.tier).not.toBe('3x-watch');
    const bad = huntScore({ pair: p, radar: 90, snaps: sn, safety: { verdict: 'danger', gates: ['Flagged as a honeypot'] }, now: NOW + H });
    expect(bad.tier).toBe('blocked');
    expect(bad.score).toBeLessThanOrEqual(10);
    expect(bad.flags[0]).toContain('honeypot');
  });
  it('a liquidity pull and an already-ran coin are flagged and pushed down', () => {
    const p = pair({ origins: ['A', 'B', 'C'] });
    const rug = huntScore({ pair: p, safety: safe, snaps: snaps([[0, 400_000, 60_000, 900], [1, 380_000, 20_000, 900]]), now: NOW + H });
    expect(rug.score).toBeLessThanOrEqual(20);
    expect(rug.flags.join(' ')).toContain('Liquidity');
    const ran = huntScore({ pair: pair({ chg: { m5: 2, h1: 10, h6: 120, h24: 650 } }), safety: safe, now: NOW });
    const fresh = huntScore({ pair: pair(), safety: safe, now: NOW });
    expect(ran.score).toBeLessThan(fresh.score);
    expect(ran.flags.join(' ')).toContain('Already');
  });
});

describe('pipeline rotation (rejected coins go to the back)', () => {
  const kept = ['a', 'b', 'c', 'd', 'e', 'f'].map((key) => ({ key }));
  it('picks unchecked coins first, then falls back to recently rejected ones', () => {
    const s: { rejected?: Record<string, number> } = {};
    noteRejected(s, 'a', 'safety', NOW);
    noteRejected(s, 'b', 'analysis', NOW);
    expect(pickHeavy(kept, s.rejected, 4, NOW).map((x) => x.key)).toEqual(['c', 'd', 'e', 'f']);
    expect(pickHeavy(kept.slice(0, 3), s.rejected, 3, NOW).map((x) => x.key)).toEqual(['c', 'a', 'b']);
    expect(recentlyRejected(s, 'b', NOW + REJECT_TTL_MS.analysis + 1)).toBe(false);
    expect(recentlyRejected(s, 'a', NOW + REJECT_TTL_MS.analysis + 1)).toBe(true);
    expect(pickHeavy(kept, s.rejected, 2, NOW + REJECT_TTL_MS.safety + 1).map((x) => x.key)).toEqual(['a', 'b']);
  });
  it('the memo survives a reload without expired keys', () => {
    const m = new Map<string, string>();
    const kv: KV = { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) } as KV;
    const now = Date.now();
    kv.setItem('trademax.coin.pipeline.v1', JSON.stringify({ rejected: { live: now + 60_000, old: now - 1 } }));
    const st = loadPipeState(kv);
    expect(Object.keys(st.rejected ?? {})).toEqual(['live']);
  });
});

describe('prediction model guard', () => {
  const m = { mean: [5.97, 0], std: [0.2, 1], w: [-0.15, 0.1], b: -3 };
  it('clamps out-of-range features to ±3 SD and names them', () => {
    const r = oodClamp(m, [Math.log1p(12), 0.5]); // a 12-hour-old coin vs ~16-day-old training pools
    expect(r.ood).toEqual([0]);
    expect(r.x[0]).toBeCloseTo(5.97 - 0.6, 6);
    expect(r.x[1]).toBe(0.5);
    expect(oodClamp(m, [6.0, 0]).ood).toEqual([]);
  });
  it('rejects a diverged fit', () => {
    expect(usableFit(m)).toBe(true);
    expect(usableFit({ ...m, b: -907460000 })).toBe(false);
    expect(usableFit({ ...m, w: [Number.NaN, 0] })).toBe(false);
  });
});

describe('breakout entries', () => {
  const e = defaultConfig().analysis.entry;
  const sig = (o: Partial<EntrySignal> = {}): EntrySignal => ({
    state: 'wait',
    entryZone: { lo: 0.009, hi: 0.0105 },
    fair: 0.011,
    discountPct: -20,
    stop: 0.0115,
    invalidation: 0.011,
    nearestDemand: { price: 0.0095, lo: 0.009, hi: 0.01, strength: 70 },
    rrToSupply: Number.NaN,
    reasons: ['Above fair value'],
    confidence: 'medium',
    ...o,
  });
  it('igniting = early, or pre-pump confirmed by the radar', () => {
    expect(igniting({ phase: 'early' })).toBe(true);
    expect(igniting({ phase: 'pre-pump', radar: 60 })).toBe(true);
    expect(igniting({ phase: 'pre-pump', radar: 20 })).toBe(false);
    expect(igniting({ phase: 'late', radar: 99 })).toBe(false);
    expect(igniting(undefined)).toBe(false);
  });
  it('an igniting coin at its highs is a BUY (blue sky R:R is open, not a failure); a non-igniting one waits', () => {
    const b = entryDecision(sig(), e, 0.013, true, { phase: 'early', radar: 70 });
    expect(b.decision).toBe('buy');
    expect(b.ok[0]).toContain('breakout');
    expect(b.ok[0]).toContain('open');
    expect(entryDecision(sig(), e, 0.013, true, { phase: 'mid' }).decision).toBe('wait');
    expect(entryDecision(sig(), { ...e, breakout: false }, 0.013, true, { phase: 'early' }).decision).toBe('wait');
  });
  it('breakout straight into supply waits; avoid still rejects', () => {
    expect(entryDecision(sig({ rrToSupply: 0.6 }), e, 0.013, true, { phase: 'early' }).decision).toBe('wait');
    expect(entryDecision(sig({ state: 'avoid' }), e, 0.013, true, { phase: 'early' }).decision).toBe('avoid');
  });
  it('pullback path: unknown R:R with no supply overhead no longer fails the floor', () => {
    const r = entryDecision(sig({ state: 'buy', discountPct: 5, stop: 0.0085 }), { ...e, maxAboveFairPct: 100 }, 0.0098);
    expect(r.decision).toBe('buy');
    expect(r.ok[0]).toContain('open');
    const s2 = sig({ state: 'buy', nearestSupply: { price: 0.012, lo: 0.0115, hi: 0.0125, strength: 60 } });
    expect(entryDecision(s2, { ...e, maxAboveFairPct: 100 }, 0.0098).decision).toBe('wait');
  });
});

describe('safety: missing data is not safe data', () => {
  const sec = (o: Partial<Security> = {}): Security => ({ ...emptySecurity(), sources: ['RugCheck'], ownerRenounced: true, top10Pct: 20, mintable: false, freezeAuthority: false, ...o });
  const labels = (s: Security, p = pair(), evm = false) => safetyScore({ pair: p, sec: s, evm }).parts.map((x) => x.label);
  it('unknown Solana authorities and unknown top-10 share cost points', () => {
    expect(labels(sec())).not.toContain('Authorities unknown');
    expect(labels(sec({ mintable: undefined, freezeAuthority: undefined }))).toContain('Authorities unknown');
    expect(labels(sec({ top10Pct: undefined }))).toContain('Top holders unknown');
    const full = safetyScore({ pair: pair(), sec: sec() }).score;
    const gaps = safetyScore({ pair: pair(), sec: sec({ mintable: undefined, freezeAuthority: undefined, top10Pct: undefined }) }).score;
    expect(gaps).toBeLessThan(full);
  });
  it('an EVM token with no measured sell tax and no simulation is penalized', () => {
    const p = pair({ chainId: 'base', address: '0xabc' });
    expect(labels(sec({ sellTax: undefined }), p, true)).toContain('Sell tax unknown');
    expect(labels(sec({ sellTax: undefined, simulationOk: true }), p, true)).not.toContain('Sell tax unknown');
    expect(labels(sec({ sellTax: 0 }), p, true)).not.toContain('Sell tax unknown');
  });
});
