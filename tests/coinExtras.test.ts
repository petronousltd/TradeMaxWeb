import { afterEach, describe, expect, it } from 'vitest';
import { clearCache, setFetch } from '../src/coin/api';
import { adjustedLiqDrop, CoinAlertEngine, evaluate, parseOrders, parseRules, RULES_KEY, STATE_KEY, type AlertRule, type KV, type RuleState } from '../src/coin/coinAlerts';
import { analyzeLaunch, launchCheck, parseGoPlusCreator, parseRugReport, parseTrades, type Trade } from '../src/coin/launchForensics';
import { bestIndex, parseGasPrice, parseMarkets, parsePrioFees, parseSectors, parseTrending, poolsPerHour, positionSize, regime } from '../src/coin/marketContext';
import type { TokenPair } from '../src/coin/parsers';

const pair = (o: Partial<TokenPair> = {}): TokenPair => ({
  chainId: 'solana',
  dexId: 'raydium',
  pairAddress: 'POOL',
  address: 'TOKEN',
  name: 'Test',
  symbol: 'TST',
  quoteSymbol: 'SOL',
  priceUsd: 1,
  liquidityUsd: 100_000,
  fdv: 1_000_000,
  mcap: 1_000_000,
  vol: { m5: 0, h1: 0, h6: 0, h24: 0 },
  chg: { m5: 0, h1: 0, h6: 0, h24: 0 },
  buys: { m5: 0, h1: 0, h6: 0, h24: 0 },
  sells: { m5: 0, h1: 0, h6: 0, h24: 0 },
  createdAt: 0,
  websites: [],
  socials: [],
  boosts: 0,
  source: 'dexscreener',
  ...o,
});
const rule = (o: Partial<AlertRule>): AlertRule => ({ id: 'r1', chainId: 'solana', address: 'TOKEN', symbol: 'TST', kind: 'priceAbove', value: 2, enabled: true, createdAt: 0, ...o });
const memKV = (): KV & { m: Map<string, string> } => {
  const m = new Map<string, string>();
  return { m, get: (k) => m.get(k) ?? null, set: (k, v) => void m.set(k, v) };
};

afterEach(() => {
  setFetch((...a) => fetch(...a));
  clearCache();
});

describe('coin alerts: rule evaluation', () => {
  it('price level fires once per crossing and re-arms after crossing back', () => {
    const r = rule({ kind: 'priceAbove', value: 2, cooldownMin: 0 });
    let s: RuleState = {};
    let o = evaluate(r, { pair: pair({ priceUsd: 1.5 }) }, s, 1000);
    expect(o.fired).toBeUndefined();
    s = o.state;
    o = evaluate(r, { pair: pair({ priceUsd: 2.1 }) }, s, 2000);
    expect(o.fired?.title).toContain('above');
    s = o.state;
    o = evaluate(r, { pair: pair({ priceUsd: 2.3 }) }, s, 3000);
    expect(o.fired).toBeUndefined(); // still above: no repeat
    s = o.state;
    s = evaluate(r, { pair: pair({ priceUsd: 1.9 }) }, s, 4000).state;
    expect(evaluate(r, { pair: pair({ priceUsd: 2.05 }) }, s, 5000).fired).toBeDefined();
  });

  it('respects the cooldown and builds a stable dedupe key', () => {
    const r = rule({ kind: 'priceBelow', value: 1, cooldownMin: 30 });
    const a = evaluate(r, { pair: pair({ priceUsd: 0.9 }) }, {}, 60_000);
    expect(a.fired?.dedupeKey).toMatch(/^coinalert:r1:/);
    let s = evaluate(r, { pair: pair({ priceUsd: 1.2 }) }, a.state, 120_000).state;
    expect(evaluate(r, { pair: pair({ priceUsd: 0.8 }) }, s, 180_000).fired).toBeUndefined();
    s = evaluate(r, { pair: pair({ priceUsd: 1.2 }) }, s, 200_000).state;
    expect(evaluate(r, { pair: pair({ priceUsd: 0.8 }) }, s, 60_000 + 31 * 60_000).fired).toBeDefined();
  });

  it('% change, volume surge and imbalance', () => {
    expect(evaluate(rule({ kind: 'change', value: 20, win: 'h1', dir: 'down' }), { pair: pair({ chg: { m5: 0, h1: -25, h6: 0, h24: 0 } }) }, {}, 1).fired?.level).toBe('warn');
    expect(evaluate(rule({ kind: 'change', value: 20, win: 'h1', dir: 'up' }), { pair: pair({ chg: { m5: 0, h1: -25, h6: 0, h24: 0 } }) }, {}, 1).fired).toBeUndefined();
    // 5m volume 6k vs 12k / 12 = 1k average → 6×
    expect(evaluate(rule({ kind: 'volSurge', value: 3 }), { pair: pair({ vol: { m5: 6000, h1: 12_000, h6: 0, h24: 0 } }) }, {}, 1).fired?.title).toContain('6×');
    expect(evaluate(rule({ kind: 'volSurge', value: 3 }), { pair: pair({ vol: { m5: 600, h1: 1200, h6: 0, h24: 0 } }) }, {}, 1).fired).toBeUndefined(); // below $1k
    const imb = rule({ kind: 'imbalance', value: 75, win: 'm5', dir: 'up', param: 20 });
    expect(evaluate(imb, { pair: pair({ buys: { m5: 40, h1: 0, h6: 0, h24: 0 }, sells: { m5: 5, h1: 0, h6: 0, h24: 0 } }) }, {}, 1).fired).toBeDefined();
    expect(evaluate(imb, { pair: pair({ buys: { m5: 9, h1: 0, h6: 0, h24: 0 }, sells: { m5: 1, h1: 0, h6: 0, h24: 0 } }) }, {}, 1).fired).toBeUndefined(); // too few txns
  });

  it('liquidity drop is price-adjusted', () => {
    // Price halves: √0.5 ≈ 0.707 of the depth is expected without any LP removal.
    expect(adjustedLiqDrop(100_000, 1, 70_711, 0.5)).toBeCloseTo(0, 3);
    expect(adjustedLiqDrop(100_000, 1, 50_000, 1)).toBeCloseTo(0.5);
    const r = rule({ kind: 'liqDrop', value: 30, param: 60 });
    let s = evaluate(r, { pair: pair({ liquidityUsd: 100_000, priceUsd: 1 }) }, {}, 0).state;
    const moved = evaluate(r, { pair: pair({ liquidityUsd: 71_000, priceUsd: 0.5 }) }, s, 60_000);
    expect(moved.fired).toBeUndefined(); // price explains it
    s = moved.state;
    const pulled = evaluate(r, { pair: pair({ liquidityUsd: 20_000, priceUsd: 0.5 }) }, s, 120_000);
    expect(pulled.fired?.level).toBe('danger');
  });

  it('safety change needs a baseline; promo fires on new paid orders only', () => {
    const r = rule({ kind: 'safety', cooldownMin: 0 });
    let s = evaluate(r, { verdict: 'safe', score: 80 }, {}, 1).state;
    expect(evaluate(r, { verdict: 'safe', score: 78 }, s, 2).fired).toBeUndefined();
    const ch = evaluate(r, { verdict: 'danger', score: 30 }, s, 3);
    expect(ch.fired?.title).toContain('safe → danger');
    const p = rule({ kind: 'promo', cooldownMin: 0 });
    s = evaluate(p, { orders: [{ type: 'tokenProfile', ts: 100 }] }, {}, 1).state;
    expect(s.promoTs).toBe(100);
    expect(evaluate(p, { orders: [{ type: 'tokenProfile', ts: 100 }] }, s, 2).fired).toBeUndefined();
    const f = evaluate(p, { orders: [{ type: 'boost', ts: 200, amount: 30 }, { type: 'tokenProfile', ts: 100 }] }, s, 3);
    expect(f.fired?.body).toContain('boost ×30');
  });

  it('parses DexScreener orders and stored rules', () => {
    const o = parseOrders({ orders: [{ type: 'tokenAd', status: 'approved', paymentTimestamp: 5 }], boosts: [{ amount: 10, paymentTimestamp: 9 }] });
    expect(o.map((x) => x.type)).toEqual(['boost', 'tokenAd']);
    expect(parseRules('[{"id":"a","chainId":"base","address":"0x1","kind":"bogus"},{"id":"b","chainId":"base","address":"0x1","kind":"promo","value":0}]').map((r) => r.id)).toEqual(['b']);
    expect(parseRules('not json')).toEqual([]);
  });
});

describe('coin alerts: engine', () => {
  it('polls, fires through onAlert and keeps rules / state in separate keys', async () => {
    const kv = memKV();
    const fired: string[] = [];
    let px = 1;
    let t = 1_000_000;
    const e = new CoinAlertEngine({ kv, now: () => t, pairs: async () => [pair({ priceUsd: px })], onAlert: (f) => fired.push(f.title) });
    e.add({ chainId: 'solana', address: 'TOKEN', symbol: 'TST', kind: 'priceAbove', value: 2 });
    expect(JSON.parse(kv.m.get(RULES_KEY) ?? '[]')).toHaveLength(1);
    await e.poll();
    expect(fired).toEqual([]);
    px = 2.5;
    t += 60_000;
    await e.poll();
    expect(fired).toHaveLength(1);
    const st = JSON.parse(kv.m.get(STATE_KEY) ?? '{}');
    expect(st.log).toHaveLength(1);
    // A second engine (e.g. the server's alert engine) reads the same mirrored rules.
    const e2 = new CoinAlertEngine({ kv, pairs: async () => [], onAlert: () => undefined });
    expect(e2.rules[0].kind).toBe('priceAbove');
    e.remove(e.rules[0].id);
    expect(JSON.parse(kv.m.get(RULES_KEY) ?? '[]')).toHaveLength(0);
  });
});

// ── Launch forensics ───────────────────────────────────────────────────────

const T0 = Date.parse('2026-12-14T05:00:00Z');
const gtTrade = (i: number, o: { block: number; sec: number; from: string; kind: 'buy' | 'sell'; amt: number; usd?: number }) => ({
  id: `t${i}`,
  type: 'trade',
  attributes: {
    block_number: o.block,
    block_timestamp: new Date(T0 + o.sec * 1000).toISOString().replace('.000', ''),
    tx_hash: `tx${i}`,
    tx_from_address: o.from,
    kind: o.kind,
    from_token_address: o.kind === 'buy' ? 'So111' : 'MINT',
    to_token_address: o.kind === 'buy' ? 'MINT' : 'So111',
    from_token_amount: o.kind === 'buy' ? '1' : String(o.amt),
    to_token_amount: o.kind === 'buy' ? String(o.amt) : '1',
    volume_in_usd: String(o.usd ?? 100),
  },
});

describe('launch forensics', () => {
  const trades = {
    data: [
      gtTrade(1, { block: 100, sec: 1, from: 'A', kind: 'buy', amt: 50_000_000 }),
      gtTrade(2, { block: 100, sec: 1, from: 'B', kind: 'buy', amt: 50_000_000 }),
      gtTrade(3, { block: 100, sec: 1, from: 'C', kind: 'buy', amt: 50_000_000 }),
      gtTrade(4, { block: 101, sec: 2, from: 'D', kind: 'buy', amt: 50_000_000 }),
      gtTrade(5, { block: 150, sec: 60, from: 'E', kind: 'buy', amt: 10_000_000 }),
      gtTrade(6, { block: 400, sec: 900, from: 'DEV', kind: 'sell', amt: 5_000_000, usd: 900 }),
      gtTrade(7, { block: 401, sec: 901, from: 'A', kind: 'sell', amt: 50_000_000 }),
    ].reverse(), // GT returns newest first
  };

  it('parses trades relative to the token, oldest first', () => {
    const t = parseTrades(trades, 'mint');
    expect(t).toHaveLength(7);
    expect(['A', 'B', 'C']).toContain(t[0].from);
    expect(t[0].kind).toBe('buy');
    expect(t.at(-1)?.kind).toBe('sell');
    expect(t.at(-1)?.amount).toBe(50_000_000);
  });

  it('finds snipers, same-block bundles, identical sizes and dev sells', () => {
    const t = parseTrades(trades, 'MINT');
    const r = analyzeLaunch({ trades: t, createdAt: T0, supply: 1_000_000_000, dev: { creator: 'DEV', creatorPct: 12, source: 'GoPlus' }, minutes: 5, blocks: 3, chainId: 'base' });
    expect(r.coverage.reachesLaunch).toBe(true);
    expect(r.early?.wallets).toBe(5);
    expect(r.early?.firstBlocks.boughtPct).toBeCloseTo(20);
    expect(r.early?.boughtPct).toBeCloseTo(21);
    expect(r.bundles).toHaveLength(1);
    expect(r.bundles[0].wallets).toBe(3);
    expect(r.dev.sells).toHaveLength(1);
    expect(r.parts.map((p) => p.label)).toEqual(expect.arrayContaining(['Sniped first blocks', 'Same-block bundles', 'Dev holds a lot', 'Dev sold']));
    expect(r.verdict).toBe('unfair');
    expect(r.confidence).toBe('high');
    expect(r.early?.top.find((b) => b.wallet === 'A')?.sold).toBe(50_000_000);
  });

  it('says so when the history does not reach the launch', () => {
    const t: Trade[] = [{ block: 9, ts: T0 + 5 * 3600_000, tx: 'x', from: 'Q', kind: 'buy', amount: 1, usd: 1 }];
    const r = analyzeLaunch({ trades: t, createdAt: T0 });
    expect(r.coverage.reachesLaunch).toBe(false);
    expect(r.coverage.note).toContain('does not reach the launch');
    expect(r.early).toBeUndefined();
    expect(r.verdict).toBe('unknown');
    expect(analyzeLaunch({ trades: t, createdAt: 0 }).coverage.reachesLaunch).toBeUndefined();
  });

  it('parses RugCheck insider networks and GoPlus creator data', () => {
    const rc = parseRugReport({
      creator: 'DEV',
      creatorBalance: 100_000_000_000_000,
      token: { supply: 1_000_000_000_000_000, decimals: 6 },
      graphInsidersDetected: 140,
      insiderNetworks: [{ id: 'x', size: 30, activeAccounts: 30, type: 'transfer', tokenAmount: 300_000_000_000_000, currentHolding: 150_000_000_000_000 }],
      creatorTokens: Array.from({ length: 12 }, () => ({})),
      risks: [{ name: 'Creator history of rugged tokens' }],
      launchpad: { name: 'Pump.Fun' },
    });
    expect(rc?.creatorPct).toBeCloseTo(10);
    expect(rc?.supply).toBe(1e9);
    expect(rc?.insiderHoldPct).toBeCloseTo(15);
    expect(rc?.networks[0].soldPct).toBeCloseTo(50);
    expect(rc?.ruggedBefore).toBe(true);
    const r = analyzeLaunch({ trades: [], createdAt: T0, rug: rc });
    expect(r.parts.map((p) => p.label)).toEqual(expect.arrayContaining(['Insider networks', 'Creator rugged before', 'Serial deployer', 'Many insider wallets']));
    const gp = parseGoPlusCreator({ code: 1, result: { '0xabc': { creator_address: '0xdev', creator_percent: '0.051', total_supply: '1000' } } });
    expect(gp?.creatorPct).toBeCloseTo(5.1);
    expect(gp?.supply).toBe(1000);
  });

  it('launchCheck fetches GeckoTerminal + RugCheck (mocked)', async () => {
    const urls: string[] = [];
    setFetch((async (u: string | URL | Request) => {
      const s = String(u);
      urls.push(s);
      const body = s.includes('geckoterminal') ? trades : s.includes('rugcheck') ? { creator: 'DEV', creatorBalance: 0, token: { supply: 1e15, decimals: 6 }, graphInsidersDetected: 0, insiderNetworks: null } : {};
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch);
    const r = await launchCheck({ chainId: 'solana', address: 'MINT', pairAddress: 'POOL', createdAt: T0, fdv: 0, priceUsd: 0 });
    expect(urls.some((u) => u.includes('/networks/solana/pools/POOL/trades'))).toBe(true);
    expect(urls.some((u) => u.includes('rugcheck.xyz/v1/tokens/MINT/report'))).toBe(true);
    expect(r.dev.holdPct).toBe(0);
    expect(r.early?.boughtPct).toBeCloseTo(21);
    expect(r.dev.sells).toHaveLength(1);
  });
});

// ── Market context, compare, calculator ────────────────────────────────────

describe('market context', () => {
  it('parses CoinGecko markets, categories and trending', () => {
    const m = parseMarkets([{ id: 'bitcoin', symbol: 'btc', current_price: 50000, price_change_percentage_24h_in_currency: -2.5, price_change_percentage_7d_in_currency: -8 }]);
    expect(m[0]).toMatchObject({ symbol: 'BTC', chg24: -2.5, chg7d: -8 });
    const s = parseSectors([
      { id: 'layer-1', name: 'L1', market_cap: 1e12 },
      { id: 'solana-meme-coins', name: 'Solana Meme', market_cap: 1.6e9, market_cap_change_24h: 1.7 },
      { id: 'meme-token', name: 'Meme', market_cap: 17e9, market_cap_change_24h: 0.7, top_3_coins_id: ['dogecoin'] },
      { id: 'tiny-meme', name: 'Tiny', market_cap: 1e6 },
      { id: 'chinese-meme', name: 'Chinese Meme', market_cap: 6e8 },
    ]);
    expect(s.map((x) => x.id)).toEqual(['meme-token', 'solana-meme-coins', 'chinese-meme']);
    const t = parseTrending({ coins: [{ item: { id: 'x', name: 'X', symbol: 'X', market_cap_rank: 5, data: { price_change_percentage_24h: { usd: 12 } } } }] });
    expect(t[0].chg24).toBe(12);
  });

  it('estimates new pools per hour, gas and Solana priority fees', () => {
    const data = Array.from({ length: 21 }, (_, i) => ({ attributes: { pool_created_at: new Date(T0 + i * 3000).toISOString() } }));
    expect(poolsPerHour({ data }).perHour).toBeCloseTo(1200);
    expect(parseGasPrice({ result: '0x2fc373d' })).toBeCloseTo(0.050084, 5);
    expect(parseGasPrice({ error: {} })).toBeUndefined();
    const pf = parsePrioFees({ result: [0, 0, 100, 200, 300].map((f) => ({ prioritizationFee: f })) });
    expect(pf?.medianMicro).toBe(100);
    expect(pf?.paidShare).toBe(60);
  });

  it('reads the regime with reasons', () => {
    const on = regime({ majors: [{ id: 'bitcoin', symbol: 'BTC', chg24: 3, chg7d: 8 }, { id: 'solana', symbol: 'SOL', chg24: 5, chg7d: 18 }], sectors: [{ id: 'meme-token', name: 'Meme', chg24: 6, top: [] }] });
    expect(on.read).toBe('risk-on');
    expect(on.parts.length).toBeGreaterThan(3);
    const off = regime({ majors: [{ id: 'bitcoin', symbol: 'BTC', chg24: -6, chg7d: -15 }], sectors: [{ id: 'meme-token', name: 'Meme', chg24: -7, top: [] }] });
    expect(off.read).toBe('risk-off');
    expect(regime({ majors: [], sectors: [] }).read).toBe('unknown');
  });

  it('picks the best value per compare row', () => {
    expect(bestIndex([1, 5, 3], 'max')).toBe(1);
    expect(bestIndex([1, 5, 3], 'min')).toBe(0);
    expect(bestIndex([5, 5, 3], 'max')).toBeUndefined();
    expect(bestIndex([undefined, 4], 'max')).toBeUndefined();
    expect(bestIndex([1, 2], 'none')).toBeUndefined();
  });

  it('sizes a position after taxes, slippage and fees', () => {
    const r = positionSize({ account: 1000, riskPct: 2, entry: 1, stop: 0.8 });
    expect(r.ok).toBe(true);
    expect(r.sizeUsd).toBeCloseTo(100); // $20 risk / 20% stop
    expect(r.maxLossUsd).toBeCloseTo(20);
    expect(r.breakEvenPct).toBeCloseTo(0);
    const t = positionSize({ account: 1000, riskPct: 2, entry: 1, stop: 0.8, buyTaxPct: 5, sellTaxPct: 5, slipPct: 1, feesUsd: 1, target: 2, liquidityUsd: 5_000 });
    expect(t.maxLossUsd).toBeCloseTo(20, 6);
    expect(t.sizeUsd).toBeLessThan(100);
    expect(t.breakEvenPct).toBeGreaterThan(10);
    expect(t.impactBuyPct).toBeCloseTo((t.sizeUsd / 2_500) * 100);
    expect(t.targetPnlUsd).toBeGreaterThan(0);
    expect(t.warnings.join(' ')).toMatch(/impact/i);
    const capped = positionSize({ account: 100, riskPct: 50, entry: 1, stop: 0.99 });
    expect(capped.capped).toBe(true);
    expect(capped.sizeUsd).toBe(100);
    expect(positionSize({ account: 100, riskPct: 2, entry: 1, stop: 1.2 }).ok).toBe(false);
  });
});
