import { describe, expect, it } from 'vitest';
import { autoScanOnce, DEFAULT_AUTO, loadAutoCfg, pickTokens, staleAuto, type AutoDeps } from '../src/coin/whaleAutoScan';
import { CR_DEFAULT, CR_MAX_LISTS, crListsOf, crTtlMs, parseCoinranking, SOURCE_DEFS } from '../src/coin/sources';
import type { TokenPair } from '../src/coin/parsers';
import type { TrackedWallet, WalletState } from '../src/coin/whaleTracker';

const H = 3_600_000;
const pool = (sym: string, liq: number, vol: number, chainId = 'solana'): TokenPair =>
  ({ chainId, dexId: 'raydium', pairAddress: `P${sym}`, address: `T${sym}`, symbol: sym, liquidityUsd: liq, vol: { m5: 0, h1: 0, h6: 0, h24: vol } }) as unknown as TokenPair;
const wallet = (id: string, addedAt: number, auto = true): TrackedWallet => ({ id, address: id, chainId: 'solana', label: id, alert: true, source: 'buyer', addedAt, ...(auto ? { auto: true } : {}) });

describe('whale auto scan: settings', () => {
  it('defaults, clamps and survives junk', () => {
    expect(loadAutoCfg(null)).toEqual(DEFAULT_AUTO);
    expect(loadAutoCfg('not json')).toEqual(DEFAULT_AUTO);
    expect(loadAutoCfg('null')).toEqual(DEFAULT_AUTO);
    const c = loadAutoCfg(JSON.stringify({ on: false, maxAuto: 999, everyMin: 1, chains: [] }));
    expect(c).toMatchObject({ on: false, maxAuto: 50, everyMin: 5, chains: DEFAULT_AUTO.chains });
  });
});

describe('whale auto scan: picking tokens', () => {
  it('skips thin and recently scanned pools, keeps one pool per token, busiest first', () => {
    const cfg = { ...DEFAULT_AUTO, tokensPerRun: 2, minLiqUsd: 50_000 };
    const deeper = { ...pool('A', 200_000, 1e6), pairAddress: 'PA2' } as TokenPair;
    const got = pickTokens([pool('A', 80_000, 1e6), deeper, pool('B', 10_000, 9e9), pool('C', 90_000, 5e6), pool('D', 90_000, 2e5)], cfg, new Set(['solana:tc']));
    expect(got.map((p) => p.pairAddress)).toEqual(['PA2', 'PD']);
  });
});

describe('whale auto scan: rotation', () => {
  const now = 100 * H;
  const st = (m: Record<string, WalletState>) => (id: string) => m[id] ?? {};
  it('drops quiet auto wallets, never manual ones', () => {
    const ws = [wallet('old', now - 30 * H), wallet('active', now - 30 * H), wallet('mine', now - 99 * H, false), wallet('new', now - H)];
    expect(staleAuto(ws, st({ active: { lastActivity: now - H } }), DEFAULT_AUTO, now)).toEqual(['old']);
  });
  it('makes room by removing the quietest auto wallets', () => {
    const cfg = { ...DEFAULT_AUTO, maxAuto: 3 };
    const ws = [wallet('a', now - 5 * H), wallet('b', now - 3 * H), wallet('c', now - 2 * H)];
    expect(staleAuto(ws, st({}), cfg, now, 2)).toEqual(['a', 'b']);
  });
});

describe('whale auto scan: one pass', () => {
  it('adds the top buyers of the hottest token as auto wallets and moves on next time', async () => {
    let list: TrackedWallet[] = [wallet('mine', 0, false)];
    const added: unknown[] = [];
    const d: AutoDeps = {
      trending: async (c) => (c === 'solana' ? [pool('HOT', 500_000, 9e6)] : []),
      buyers: async () => [{ wallet: 'W1', buyUsd: 9e4, sellUsd: 0, trades: 3 }, { wallet: 'mine', buyUsd: 8e4, sellUsd: 0, trades: 1 }, { wallet: 'W2', buyUsd: 7e4, sellUsd: 0, trades: 2 }],
      wallets: () => list,
      state: () => ({}),
      add: (w) => {
        added.push(w);
        list = [...list, { ...wallet(w.address, 0), label: w.label }];
        return undefined;
      },
      remove: (id) => (list = list.filter((w) => w.id !== id)),
      now: () => 1000,
    };
    const recent = new Map<string, number>();
    const r = await autoScanOnce(d, { ...DEFAULT_AUTO, chains: ['solana', 'base'], buyersPerToken: 2 }, recent);
    expect(r).toMatchObject({ tokens: ['HOT'], added: 2, removed: 0, errors: [] });
    expect(added).toEqual([
      { address: 'W1', chainId: 'solana', label: '🤖 HOT buyer', source: 'buyer', from: { chainId: 'solana', address: 'THOT', symbol: 'HOT' }, auto: true },
      expect.objectContaining({ address: 'W2', auto: true }),
    ]);
    const again = await autoScanOnce(d, DEFAULT_AUTO, recent);
    expect(again.tokens).toEqual([]);
  });
  it('reports a failing source instead of throwing', async () => {
    const d = { trending: async () => Promise.reject(new Error('Failed to fetch')), buyers: async () => [], wallets: () => [], state: () => ({}), add: () => undefined, remove: () => undefined, now: () => 0 } as AutoDeps;
    const r = await autoScanOnce(d, { ...DEFAULT_AUTO, chains: ['solana'] }, new Map());
    expect(r.errors).toEqual(['solana trending: Failed to fetch']);
    expect(r.added).toBe(0);
  });
});

describe('Coinranking source', () => {
  it('is listed as a trending source', () => {
    expect(SOURCE_DEFS.find((d) => d.id === 'coinranking')).toMatchObject({ host: 'api.coinranking.com', modes: ['trending'], on: true });
  });
  it('maps the first supported contract and skips coins without one', () => {
    const raw = {
      status: 'success',
      data: {
        coins: [
          { symbol: 'DOGE', contractAddresses: ['osmosis/factory/osmo1/alloyed/allDOGE'] },
          { symbol: 'PEPE', name: 'Pepe', iconUrl: 'https://cdn.coinranking.com/p.png', price: '0.00001', marketCap: '4000000000', '24hVolume': '500000000', change: '-3.1', contractAddresses: ['ethereum/0x6982508145454Ce325dDbE47a25d4ec3d2311933', 'bnb-smart-chain/0x25d8'] },
          { symbol: 'BNBX', contractAddresses: ['unknownchain/0x1', 'bnb-smart-chain/0xabc'] },
          null,
        ],
      },
    };
    const hs = parseCoinranking(raw, 'Coinranking · Trending');
    expect(hs.map((h) => [h.symbol, h.chainId, h.address])).toEqual([
      ['PEPE', 'ethereum', '0x6982508145454Ce325dDbE47a25d4ec3d2311933'],
      ['BNBX', 'bsc', '0xabc'],
    ]);
    expect(hs[0]).toMatchObject({ origin: 'Coinranking · Trending', priceUsd: 0.00001, mcapUsd: 4e9, vol24: 5e8, chg24: -3.1, icon: 'https://cdn.coinranking.com/p.png' });
    expect(parseCoinranking(null)).toEqual([]);
  });
  it('cleans the picked lists and stretches the cache with more lists', () => {
    expect(crListsOf(undefined)).toEqual(CR_DEFAULT);
    expect(crListsOf(['new', 'bogus', 'new'])).toEqual(['new']);
    expect(crListsOf(['shitcoins', 'top100', 'trending', 'gainers', 'losers', 'new'])).toHaveLength(CR_MAX_LISTS);
    expect(crTtlMs(4)).toBe(80 * 60_000);
    // ~2,200 calls a month whatever the number of lists (free tier: 2,500).
    for (const n of [1, 3, 5]) expect(n * ((30 * 24 * 60) / (crTtlMs(n) / 60_000))).toBeLessThanOrEqual(2200);
  });
});
