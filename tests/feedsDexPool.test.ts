import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearCache, setFetch } from '../src/coin/api';
import { dexPoolCandles, dexPoolOhlcvUrl, DexPoolFeed, dexPoolPrice, normalizeDexPoolSymbol, parseDexPoolSymbol, parseDexPoolTrades, primeDexPoolPrice, rememberDexPoolPrice, TxDedupe } from '../src/feeds/dexPool';
import { autoRowSize, createFeed, normalizeSymbol } from '../src/feeds/registry';
import type { Trade } from '../src/core/types';
import { dexCoinFilter, dexPoolLabel, dexPoolName, dexSources, mergePicker, parseGtTrendingPicker, rememberDexPoolName, universePicker } from '../src/feeds/dexPool';
import { _resetUniverse, chartSymbol, noteCoins, universe } from '../src/coin/universe';
import type { TokenPair } from '../src/coin/parsers';
import type { SymbolInfo } from '../src/feeds/symbols';

const SOL_POOL = '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2';
const row = (o: Record<string, unknown>) => ({ type: 'trade', attributes: o });
// GeckoTerminal trades (newest first). buy: quote → base (base = "to"); sell: base → quote (base = "from").
const RAW = {
  data: [
    row({ block_timestamp: '2026-12-14T19:05:48Z', tx_hash: 'T3', kind: 'buy', from_token_amount: '0.028971', to_token_amount: '0.000506772', price_from_in_usd: '0.9974', price_to_in_usd: '57.0221', volume_in_usd: '0.0289' }),
    row({ block_timestamp: '2026-12-14T19:05:38Z', tx_hash: 'T2', kind: 'sell', from_token_amount: '2.5', to_token_amount: '142.208982', price_from_in_usd: '57.0221', price_to_in_usd: '1.0024', volume_in_usd: '142.555' }),
    row({ block_timestamp: '2026-12-14T19:05:30Z', tx_hash: 'BAD', kind: 'buy', from_token_amount: '1', to_token_amount: '1', price_from_in_usd: '1', price_to_in_usd: '999', is_anomalous: true }),
    row({ block_timestamp: '', tx_hash: 'NOTS', kind: 'buy', to_token_amount: '1', price_to_in_usd: '1' }),
    row({ block_timestamp: '2026-12-14T19:05:20Z', tx_hash: 'T1', kind: 'buy', from_token_amount: '10', to_token_amount: '0.2', price_to_in_usd: '50', volume_in_usd: '10' }),
  ],
};

afterEach(() => {
  setFetch((...a) => fetch(...a));
  clearCache();
  vi.useRealTimers();
});

describe('dexpool symbol', () => {
  it('parses network:pool, network/pool and GeckoTerminal URLs; keeps Solana case, lower-cases hex', () => {
    expect(parseDexPoolSymbol(`solana:${SOL_POOL}`)).toEqual({ network: 'solana', pool: SOL_POOL });
    expect(parseDexPoolSymbol(`SOLANA/${SOL_POOL}`)).toEqual({ network: 'solana', pool: SOL_POOL });
    expect(parseDexPoolSymbol('eth:0xAbCdEf0000000000000000000000000000000001')).toEqual({ network: 'eth', pool: '0xabcdef0000000000000000000000000000000001' });
    expect(parseDexPoolSymbol('https://www.geckoterminal.com/polygon_pos/pools/0xABCDEF0000000000000000000000000000000002')).toEqual({ network: 'polygon_pos', pool: '0xabcdef0000000000000000000000000000000002' });
    expect(parseDexPoolSymbol('BTCUSDT')).toBeUndefined();
    expect(normalizeDexPoolSymbol(` bsc:0xAA${'0'.repeat(38)} `)).toBe(`bsc:0xaa${'0'.repeat(38)}`);
  });
  it('the registry never upper-cases a pool and builds a DexPoolFeed', () => {
    expect(normalizeSymbol('dexpool', `solana:${SOL_POOL}`)).toBe(`solana:${SOL_POOL}`);
    expect(normalizeSymbol('dexpool', '')).toBe(`solana:${SOL_POOL}`);
    const f = createFeed('dexpool', `solana:${SOL_POOL}`);
    expect(f).toBeInstanceOf(DexPoolFeed);
    expect(f?.feedKind).toBe('dexpool');
    expect(f?.hasDepth).toBe(false);
    expect((f as DexPoolFeed).network).toBe('solana');
    expect((f as DexPoolFeed).pool).toBe(SOL_POOL);
  });
  it('auto row size follows the last known price (meme coin vs SOL)', () => {
    rememberDexPoolPrice('base:0xmeme000000000000000000000000000000000001', 0.00001234);
    rememberDexPoolPrice(`solana:${SOL_POOL}`, 57);
    const meme = autoRowSize('dexpool', 'base:0xmeme000000000000000000000000000000000001');
    expect(meme).toBeGreaterThan(0);
    expect(meme).toBeLessThan(0.0000001);
    expect(autoRowSize('dexpool', `solana:${SOL_POOL}`)).toBeCloseTo(0.02, 6);
    expect(autoRowSize('dexpool', 'eth:0xunknown00000000000000000000000000000000')).toBe(0.01);
  });
});

describe('dexpool trades', () => {
  it('parses base-token price / size / side, drops anomalous and broken rows, oldest first', () => {
    const t = parseDexPoolTrades(RAW);
    expect(t.map((x) => x.txHash)).toEqual(['T1', 'T2', 'T3']);
    expect(t[1]).toMatchObject({ side: 'sell', price: 57.0221, size: 2.5, usd: 142.555 });
    expect(t[2]).toMatchObject({ side: 'buy', price: 57.0221, size: 0.000506772 });
    expect(t[0].ts).toBe(Date.parse('2026-12-14T19:05:20Z'));
    expect(parseDexPoolTrades(null)).toEqual([]);
  });

  it('de-duplicates by tx hash with bounded memory', () => {
    const d = new TxDedupe(3);
    expect(['a', 'b', 'a', 'c', 'd'].map((h) => d.add(h))).toEqual([true, true, false, true, true]);
    expect(d.size).toBe(3);
    expect(d.add('a')).toBe(true); // forgotten after the cap
  });

  it('first poll seeds (status live), later polls emit only unseen swaps, time never goes backwards', async () => {
    const pages = [RAW, { data: [row({ block_timestamp: '2026-12-14T19:05:40Z', tx_hash: 'T4', kind: 'sell', from_token_amount: '1', to_token_amount: '57', price_from_in_usd: '56.9' }), ...RAW.data] }];
    let k = 0;
    const urls: string[] = [];
    const feed = new DexPoolFeed(`solana:${SOL_POOL}`, 0.02, { fetchJson: async (u) => (urls.push(u), pages[Math.min(k++, pages.length - 1)]) });
    const trades: Trade[] = [];
    const status: string[] = [];
    feed.onTrade((t) => trades.push(t));
    feed.onStatus((s) => status.push(s));
    expect(await feed.poll()).toEqual([]);
    expect(trades).toHaveLength(0);
    expect(status).toContain('live');
    const fresh = await feed.poll();
    expect(fresh.map((t) => t.txHash)).toEqual(['T4']);
    expect(trades).toEqual([{ ts: Date.parse('2026-12-14T19:05:48Z'), price: 56.9, size: 1, side: 'sell' }]);
    expect(await feed.poll()).toEqual([]);
    expect(urls[0]).toBe(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${SOL_POOL}/trades`);
    expect(dexPoolPrice(`solana:${SOL_POOL}`)).toBe(57.0221);
  });

  it('reports errors (404 = unknown pool) and stays quiet after stop', async () => {
    const err = Object.assign(new Error('HTTP 404'), { status: 404 });
    const feed = new DexPoolFeed('eth:0xdead000000000000000000000000000000000000', 0.01, { fetchJson: async () => Promise.reject(err) });
    const st: Array<[string, string | undefined]> = [];
    feed.onStatus((s, d) => st.push([s, d]));
    await feed.poll();
    expect(st[0][0]).toBe('error');
    expect(st[0][1]).toMatch(/does not know pool/);
    const bad = new DexPoolFeed('BTCUSDT', 1);
    const st2: string[] = [];
    bad.onStatus((s) => st2.push(s));
    bad.start();
    expect(st2).toEqual(['error']);
  });

  it('start polls on an interval through getJson (mocked fetch) and stop halts it', async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    setFetch((async (u: RequestInfo | URL) => {
      calls.push(String(u));
      return new Response(JSON.stringify(RAW), { status: 200 });
    }) as typeof fetch);
    const feed = new DexPoolFeed(`solana:${SOL_POOL}`, 0.02, { pollMs: 6000 });
    const st: string[] = [];
    feed.onStatus((s) => st.push(s));
    feed.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toHaveLength(1);
    expect(st).toEqual(['connecting', 'live']);
    feed.stop();
    expect(st.at(-1)).toBe('stopped');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(calls).toHaveLength(1);
  });
});

describe('dexpool history + price', () => {
  it('builds the OHLCV URL per interval and converts USD volume to base units', async () => {
    expect(dexPoolOhlcvUrl('solana', SOL_POOL, 5 * 60_000, 300)).toBe(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${SOL_POOL}/ohlcv/minute?aggregate=5&limit=300&currency=usd`);
    expect(dexPoolOhlcvUrl('eth', '0xp', 4 * 3_600_000, 5000, 1_797_275_100_000)).toBe('https://api.geckoterminal.com/api/v2/networks/eth/pools/0xp/ohlcv/hour?aggregate=4&limit=1000&currency=usd&before_timestamp=1797275099');
    expect(() => dexPoolOhlcvUrl('eth', '0xp', 2 * 60_000, 10)).toThrow();
    const raw = { data: { attributes: { ohlcv_list: [[1797275100, 57, 58, 56, 57, 570], [1797274800, 56, 57, 55, 56, 112]] } } };
    const c = await dexPoolCandles('solana', SOL_POOL, 5 * 60_000, 2, undefined, async () => raw);
    expect(c.map((k) => k.t)).toEqual([1797274800_000, 1797275100_000]);
    expect(c[1].v).toBeCloseTo(10);
    const older = await dexPoolCandles('solana', SOL_POOL, 5 * 60_000, 2, 1797275100_000, async () => raw);
    expect(older.map((k) => k.t)).toEqual([1797274800_000]);
  });

  it('primes the pool price from the pool endpoint (mocked fetch)', async () => {
    setFetch((async () => new Response(JSON.stringify({ data: { attributes: { base_token_price_usd: '0.0000421' } } }), { status: 200 })) as typeof fetch);
    expect(await primeDexPoolPrice('base:0xfeed000000000000000000000000000000000001')).toBeCloseTo(0.0000421);
    expect(dexPoolPrice('base:0xFEED000000000000000000000000000000000001')).toBeCloseTo(0.0000421);
    expect(await primeDexPoolPrice('nope')).toBeUndefined();
  });
});

describe('DEX pool market list: names and every Coin source', () => {
  const pair = (o: Partial<TokenPair>): TokenPair => ({ chainId: 'solana', dexId: 'raydium', pairAddress: 'PoolBonk1111111111111111', address: 'MintBonk1111111111111111', name: 'Bonk', symbol: 'BONK', quoteSymbol: 'SOL', priceUsd: 0.00002, liquidityUsd: 9e6, fdv: 0, mcap: 0, vol: { m5: 0, h1: 0, h6: 0, h24: 5e7 }, chg: { m5: 0, h1: 0, h6: 0, h24: 4.2 }, buys: { m5: 0, h1: 0, h6: 0, h24: 0 }, sells: { m5: 0, h1: 0, h6: 0, h24: 0 }, createdAt: 1, websites: [], socials: [], boosts: 0, source: 'dexscreener', ...o }) as TokenPair;
  afterEach(() => _resetUniverse());

  it('keeps one entry per token with the deeper pool, the union of sources, and skips pool-less launchpad rows', () => {
    _resetUniverse();
    expect(noteCoins([pair({ origins: ['DexScreener'] })], undefined, 1000)).toBe(1);
    noteCoins([pair({ pairAddress: 'ShallowPool111111111111', liquidityUsd: 10, origins: ['pump.fun'] }), pair({ address: 'X', pairAddress: '', source: 'launchpad' })], 'Auto pipeline', 2000);
    const u = universe(3000);
    expect(u).toHaveLength(1);
    expect(u[0]).toMatchObject({ pool: 'PoolBonk1111111111111111', origins: ['DexScreener', 'pump.fun', 'Auto pipeline'], seen: 2000 });
    expect(chartSymbol({ chainId: 'ethereum', pool: '0xABC' })).toBe('eth:0xabc');
    expect(chartSymbol({ chainId: 'nochain', pool: 'p' })).toBe('');
  });

  it('lists universe coins by name with their sources and remembers the name for the chart legend', () => {
    _resetUniverse();
    noteCoins([pair({ origins: ['Jupiter'] })]);
    const [s] = universePicker();
    expect(s).toMatchObject({ symbol: 'solana:PoolBonk1111111111111111', base: 'BONK', quote: 'SOL', name: 'BONK / SOL · Bonk', market: 'Solana', chain: 'solana', token: 'MintBonk1111111111111111', sources: ['Jupiter'] });
    expect(dexPoolName('solana:PoolBonk1111111111111111')).toBe('BONK / SOL');
    expect(dexPoolLabel('solana:PoolBonk1111111111111111')).toBe('BONK / SOL · Solana');
    expect(dexPoolLabel('solana:UnknownPool11111111111')).toBe('solana:UnknownPool11111111111');
  });

  it('parses GeckoTerminal trending pools (fee suffix dropped) and merges with universe rows', () => {
    const raw = { data: [{ attributes: { address: '0xABCD', name: 'PEPE / WETH 0.3%', base_token_price_usd: '0.00001', volume_usd: { h24: '900' }, price_change_percentage: { h24: '-2.5' }, reserve_in_usd: '50000', pool_created_at: '2026-12-01T00:00:00Z' }, relationships: { network: { data: { id: 'eth' } }, base_token: { data: { id: 'eth_0xtoken' } } } }] };
    const gt = parseGtTrendingPicker(raw);
    expect(gt[0]).toMatchObject({ symbol: 'eth:0xabcd', base: 'PEPE', quote: 'WETH', market: 'Ethereum', chain: 'ethereum', token: '0xtoken', chg24: -2.5, liq: 50000, sources: ['GeckoTerminal trending'] });
    expect(dexPoolName('eth:0xabcd')).toBe('PEPE / WETH');
    rememberDexPoolName('eth:0xabcd', 'PEPE / WETH');
    const m = mergePicker([{ ...gt[0], sources: ['Coinranking · Trending'], quoteVolume: undefined }], gt);
    expect(m).toHaveLength(1);
    expect(m[0].sources).toEqual(['Coinranking · Trending', 'GeckoTerminal trending']);
    expect(m[0].quoteVolume).toBe(900);
  });

  it('filters by chain / source / search and sorts', () => {
    const L: SymbolInfo[] = [
      { symbol: 'solana:A', base: 'BONK', quote: 'SOL', name: 'BONK / SOL · Bonk', chain: 'solana', token: 'MintA', sources: ['Jupiter', 'DexScreener'], quoteVolume: 10, chg24: 5, liq: 1, createdAt: 1 },
      { symbol: 'eth:b', base: 'PEPE', quote: 'WETH', chain: 'ethereum', token: '0xb', sources: ['Coinranking · Trending'], quoteVolume: 30, chg24: -9, liq: 3, createdAt: 3 },
      { symbol: 'solana:C', base: 'BONKY', quote: 'SOL', chain: 'solana', sources: ['pump.fun', 'DexScreener'], quoteVolume: 20, chg24: 50, liq: 2, createdAt: 2 },
    ];
    expect(dexSources(L)).toEqual(['DexScreener', 'Coinranking · Trending', 'Jupiter', 'pump.fun']);
    expect(dexCoinFilter(L, {}).map((s) => s.base)).toEqual(['PEPE', 'BONKY', 'BONK']);
    expect(dexCoinFilter(L, { chain: 'solana', sort: 'chg' }).map((s) => s.base)).toEqual(['BONKY', 'BONK']);
    expect(dexCoinFilter(L, { sort: 'los' })[0].base).toBe('PEPE');
    expect(dexCoinFilter(L, { sort: 'new' })[0].base).toBe('PEPE');
    expect(dexCoinFilter(L, { source: 'DexScreener' }).map((s) => s.base)).toEqual(['BONKY', 'BONK']);
    expect(dexCoinFilter(L, { q: 'bonk' }).map((s) => s.base)).toEqual(['BONK', 'BONKY']);
    expect(dexCoinFilter(L, { q: '0xb' }).map((s) => s.base)).toEqual(['PEPE']);
  });
});
