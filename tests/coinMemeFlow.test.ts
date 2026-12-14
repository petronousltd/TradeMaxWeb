import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearCache, setFetch } from '../src/coin/api';
import {
  chainNode,
  fetchPoolTrades,
  hashStr,
  MemeFlowStream,
  parseTrades,
  readWatchlist,
  scatterPoint,
  topVerifiedSwaps,
  totalsByChain,
  totalsByCoin,
  volumeTimeline,
  type MemeCoin,
  type MemeTrade,
} from '../src/coin/memeFlow';

const CTX = { chainId: 'solana', address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', poolAddress: 'POOL1', symbol: 'TST' };

const tradeRaw = (o: Partial<Record<string, unknown>>) => ({ type: 'trade', attributes: o });

const RAW = {
  data: [
    tradeRaw({
      block_timestamp: '2026-12-14T16:45:50Z',
      tx_hash: 'TX_A',
      tx_from_address: 'WALLET_A',
      kind: 'buy',
      from_token_address: 'OTHER',
      to_token_address: CTX.address,
      from_token_amount: '0.5',
      to_token_amount: '1000',
      price_from_in_usd: '57.1',
      price_to_in_usd: '0.0012',
      volume_in_usd: '1234.5',
    }),
    tradeRaw({
      block_timestamp: '2026-12-14T16:45:44Z',
      tx_hash: 'TX_B',
      tx_from_address: 'WALLET_B',
      kind: 'sell',
      from_token_address: CTX.address,
      to_token_address: 'OTHER',
      from_token_amount: '500',
      to_token_amount: '0.2',
      price_from_in_usd: '0.0013',
      price_to_in_usd: '57.1',
      volume_in_usd: '42',
    }),
    tradeRaw({ tx_from_address: 'NO_HASH' }), // dropped: no tx_hash
  ],
};

afterEach(() => {
  clearCache();
  setFetch((...a) => fetch(...a));
  vi.restoreAllMocks();
});

describe('parseTrades', () => {
  it('maps GeckoTerminal trade fields and picks the meme token price side', () => {
    const ts = parseTrades(RAW, CTX);
    expect(ts).toHaveLength(2);
    expect(ts[0]).toMatchObject({ txHash: 'TX_A', wallet: 'WALLET_A', kind: 'buy', usd: 1234.5, priceUsd: 0.0012, chainId: 'solana', symbol: 'TST', poolAddress: 'POOL1' });
    expect(ts[0].ts).toBe(Date.parse('2026-12-14T16:45:50Z'));
    // Sell: token is the FROM side, so price comes from price_from_in_usd.
    expect(ts[1]).toMatchObject({ txHash: 'TX_B', kind: 'sell', usd: 42, priceUsd: 0.0013 });
  });
  it('is total on garbage input', () => {
    expect(parseTrades(null, CTX)).toEqual([]);
    expect(parseTrades({ data: 'nope' }, CTX)).toEqual([]);
    expect(parseTrades({ data: [{}, { attributes: {} }] }, CTX)).toEqual([]);
  });
});

describe('chain anchors and scatter (not geography)', () => {
  it('hashStr is deterministic and unsigned', () => {
    expect(hashStr('abc')).toBe(hashStr('abc'));
    expect(hashStr('abc')).not.toBe(hashStr('abd'));
    expect(hashStr('x')).toBeGreaterThanOrEqual(0);
  });
  it('known chains have fixed labelled nodes', () => {
    expect(chainNode('ethereum')).toMatchObject({ label: 'Ethereum' });
    expect(chainNode('solana').lat).toBe(chainNode('solana').lat); // stable
    const a = chainNode('ethereum');
    expect(a.lon).toBeGreaterThanOrEqual(-180);
    expect(a.lon).toBeLessThanOrEqual(180);
  });
  it('unknown chains get a stable in-range pseudo node', () => {
    const n1 = chainNode('madeupchain');
    const n2 = chainNode('madeupchain');
    expect(n1).toEqual(n2);
    expect(n1.lat).toBeGreaterThanOrEqual(-60);
    expect(n1.lat).toBeLessThanOrEqual(60);
  });
  it('scatterPoint is deterministic per wallet and in range', () => {
    const p = scatterPoint('WALLET_A');
    expect(p).toEqual(scatterPoint('WALLET_A'));
    expect(scatterPoint('WALLET_A')).not.toEqual(scatterPoint('WALLET_B'));
    expect(p.lon).toBeGreaterThanOrEqual(-180);
    expect(p.lon).toBeLessThanOrEqual(180);
    expect(p.lat).toBeGreaterThanOrEqual(-60);
    expect(p.lat).toBeLessThanOrEqual(60);
  });
});

describe('aggregates', () => {
  const T = (o: Partial<MemeTrade>): MemeTrade => ({ txHash: 't', wallet: 'w', kind: 'buy', usd: 0, priceUsd: 0, ts: 0, chainId: 'solana', address: 'A', poolAddress: 'P', symbol: 'S', ...o });
  it('totals by coin and by chain', () => {
    const trades = [T({ chainId: 'solana', address: 'A', kind: 'buy', usd: 100 }), T({ chainId: 'solana', address: 'A', kind: 'sell', usd: 40 }), T({ chainId: 'ethereum', address: 'B', kind: 'buy', usd: 10 })];
    expect(totalsByCoin(trades).get('solana:a')).toEqual({ buy: 100, sell: 40, n: 2 });
    expect(totalsByChain(trades).get('solana')).toEqual({ buy: 100, sell: 40, n: 2 });
    expect(totalsByChain(trades).get('ethereum')).toEqual({ buy: 10, sell: 0, n: 1 });
  });
  it('buckets a volume timeline by time', () => {
    const now = 100_000;
    const trades = [T({ ts: now - 500, kind: 'buy', usd: 5 }), T({ ts: now - 1500, kind: 'sell', usd: 7 }), T({ ts: now - 50_000, kind: 'buy', usd: 999 })];
    const { buy, sell } = volumeTimeline(trades, 1000, 3, now);
    expect(buy[2]).toBe(5); // last bucket
    expect(sell[1]).toBe(7); // middle bucket
    expect(buy[0]).toBe(0); // the 50s-old trade is outside the 3s window
  });
});

describe('topVerifiedSwaps', () => {
  const T = (o: Partial<MemeTrade>): MemeTrade => ({ txHash: 't', wallet: 'w', kind: 'buy', usd: 0, priceUsd: 0, ts: 0, chainId: 'solana', address: 'A', poolAddress: 'P', symbol: 'S', ...o });
  // Verified: solana:A and ethereum:C. Unverified: solana:B.
  const verified = (t: Pick<MemeTrade, 'chainId' | 'address'>) => (t.chainId === 'solana' && t.address === 'A') || (t.chainId === 'ethereum' && t.address === 'C');

  it('keeps only verified-contract coins and ranks by USD desc', () => {
    const trades = [
      T({ txHash: 'a', chainId: 'solana', address: 'A', usd: 500 }),
      T({ txHash: 'b', chainId: 'solana', address: 'B', usd: 9000 }), // unverified → excluded despite being largest
      T({ txHash: 'c', chainId: 'ethereum', address: 'C', usd: 1200 }),
      T({ txHash: 'd', chainId: 'solana', address: 'A', usd: 50 }),
    ];
    const top = topVerifiedSwaps(trades, verified, 5);
    expect(top.map((t) => t.txHash)).toEqual(['c', 'a', 'd']);
    expect(top.some((t) => t.address === 'B')).toBe(false);
  });

  it('limits to n and breaks USD ties by most-recent', () => {
    const trades = [
      T({ txHash: 'old', chainId: 'solana', address: 'A', usd: 100, ts: 1000 }),
      T({ txHash: 'new', chainId: 'solana', address: 'A', usd: 100, ts: 2000 }),
      T({ txHash: 'big', chainId: 'solana', address: 'A', usd: 300, ts: 500 }),
    ];
    expect(topVerifiedSwaps(trades, verified, 2).map((t) => t.txHash)).toEqual(['big', 'new']);
  });

  it('ignores zero-USD trades and honours the time window', () => {
    const now = 100_000;
    const trades = [
      T({ txHash: 'zero', chainId: 'solana', address: 'A', usd: 0, ts: now - 1000 }),
      T({ txHash: 'stale', chainId: 'solana', address: 'A', usd: 400, ts: now - 600_000 }),
      T({ txHash: 'fresh', chainId: 'solana', address: 'A', usd: 200, ts: now - 1000 }),
    ];
    const top = topVerifiedSwaps(trades, verified, 5, { windowMs: 300_000, now });
    expect(top.map((t) => t.txHash)).toEqual(['fresh']);
  });

  it('does not mutate the input buffer and returns [] when none verified', () => {
    const trades = [T({ txHash: 'x', chainId: 'solana', address: 'B', usd: 10 }), T({ txHash: 'y', chainId: 'solana', address: 'A', usd: 5 })];
    const snapshot = trades.slice();
    expect(topVerifiedSwaps(trades, () => false, 5)).toEqual([]);
    expect(trades).toEqual(snapshot); // order preserved
  });
});

describe('MemeFlowStream', () => {
  const coin: MemeCoin = { chainId: 'solana', address: 'A', symbol: 'S', poolAddress: 'POOL' };
  const mk = (txHash: string, usd = 100, kind: 'buy' | 'sell' = 'buy'): MemeTrade => ({ txHash, wallet: 'w' + txHash, kind, usd, priceUsd: 1, ts: Date.now(), chainId: 'solana', address: 'A', poolAddress: 'POOL', symbol: 'S' });

  it('dedupes by tx_hash across polls and keeps a newest-first buffer', async () => {
    let batch: MemeTrade[] = [mk('1'), mk('2')]; // fetcher returns newest-first
    const seen: MemeTrade[] = [];
    const s = new MemeFlowStream([coin], { onTrade: (t) => seen.push(t), fetcher: async () => batch });
    const first = await s.pollAll();
    expect(first.map((t) => t.txHash)).toEqual(['2', '1']); // returned oldest-first
    expect(s.trades.map((t) => t.txHash)).toEqual(['1', '2']); // buffer newest-first
    batch = [mk('3'), mk('2'), mk('1')]; // 2 and 1 already seen
    const second = await s.pollAll();
    expect(second.map((t) => t.txHash)).toEqual(['3']);
    expect(s.trades.map((t) => t.txHash)).toEqual(['3', '1', '2']);
    expect(seen.map((t) => t.txHash)).toEqual(['2', '1', '3']);
  });

  it('respects minUsd and the buffer cap', async () => {
    const big = Array.from({ length: 10 }, (_, i) => mk('b' + i, 100));
    const s = new MemeFlowStream([coin], { minUsd: 50, max: 4, fetcher: async () => [mk('small', 10), ...big] });
    await s.pollAll();
    expect(s.trades).toHaveLength(4); // capped
    expect(s.trades.some((t) => t.txHash === 'small')).toBe(false); // filtered by minUsd
  });

  it('reports fetch errors and continues', async () => {
    const errs: unknown[] = [];
    const s = new MemeFlowStream([coin], { onError: (_c, e) => errs.push(e), fetcher: async () => { throw new Error('boom'); } });
    await expect(s.pollAll()).resolves.toEqual([]);
    expect(errs).toHaveLength(1);
  });
});

describe('fetchPoolTrades via setFetch', () => {
  it('calls the GeckoTerminal pool-trades endpoint and parses', async () => {
    const calls: string[] = [];
    setFetch(async (url) => {
      calls.push(String(url));
      return new Response(JSON.stringify(RAW), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const ts = await fetchPoolTrades(CTX, 0);
    expect(calls[0]).toContain('/networks/solana/pools/POOL1/trades');
    expect(ts).toHaveLength(2);
  });
  it('returns [] for a chain GeckoTerminal does not index', async () => {
    const ts = await fetchPoolTrades({ chainId: 'nope-chain', address: 'A', poolAddress: 'P', symbol: 'S' });
    expect(ts).toEqual([]);
  });
});

describe('readWatchlist', () => {
  it('reads the coin watchlist shape and skips bad rows', () => {
    const store = { getItem: () => JSON.stringify([{ chainId: 'solana', address: 'A', symbol: 'S', added: 1 }, { chainId: 'eth' }, 'junk']) };
    expect(readWatchlist(store)).toEqual([{ chainId: 'solana', address: 'A', symbol: 'S' }]);
  });
  it('is safe with no storage', () => {
    expect(readWatchlist({ getItem: () => null })).toEqual([]);
  });
});
