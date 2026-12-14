import { afterEach, describe, expect, it } from 'vitest';
import { clearCache, setFetch } from '../src/coin/api';
import {
  CFG_KEY,
  diffSnapshots,
  filterHolders,
  MAX_WALLETS,
  parseBlockscoutBalances,
  parseBlockscoutNative,
  parseEtherscanTokenTx,
  parseGtTrades,
  parseJupBalances,
  parseSolTokenAccounts,
  pollDelay,
  smartMoney,
  STATE_KEY,
  support,
  topBuyers,
  units,
  WhaleTracker,
  type Alert,
  type KV,
  type Snapshot,
  type WhaleEvent,
} from '../src/coin/whaleTracker';

const memKV = (): KV & { m: Map<string, string> } => {
  const m = new Map<string, string>();
  return { m, get: (k) => m.get(k) ?? null, set: (k, v) => void m.set(k, v) };
};
const snap = (at: number, h: Record<string, [string, number, number]>): Snapshot => {
  const holdings = Object.fromEntries(Object.entries(h).map(([token, [symbol, amount, priceUsd]]) => [token, { token, symbol, name: symbol, amount, priceUsd, usd: amount * priceUsd }]));
  return { at, holdings, totalUsd: 0, source: 'test' };
};
const W = { id: 'ethereum:0xw', chainId: 'ethereum' };
const O = { minUsd: 1000, largeUsd: 50_000 };

describe('whale tracker parsers', () => {
  it('converts big integer strings to units', () => {
    expect(units('1500000', 6)).toBeCloseTo(1.5);
    expect(units('123456789012345678901234', 18)).toBeCloseTo(123456.789012345678, 6);
    expect(units('1234567890123456', 18)).toBeCloseTo(0.001234567890123456, 12);
  });
  it('parses Blockscout token balances and native balance', () => {
    const raw = [
      { token: { address_hash: '0xA0b8', decimals: '6', exchange_rate: '0.9997', symbol: 'USDC', name: 'USD Coin', type: 'ERC-20' }, value: '20807553' },
      { token: { address_hash: '0xNFT', decimals: null, symbol: 'NFT', type: 'ERC-721' }, value: '1' },
      { token: { address_hash: '0xPEPE', decimals: '18', exchange_rate: null, symbol: 'PEPE', name: 'Pepe', type: 'ERC-20' }, value: '5000000000000000000000' },
    ];
    const h = parseBlockscoutBalances(raw);
    expect(h).toHaveLength(2);
    expect(h[0]).toMatchObject({ token: '0xa0b8', symbol: 'USDC' });
    expect(h[0].amount).toBeCloseTo(20.807553);
    expect(h[0].usd).toBeCloseTo(20.8015, 3);
    expect(h[1].priceUsd).toBe(0);
    expect(parseBlockscoutNative({ coin_balance: '2000000000000000000', exchange_rate: '1470.13' })).toEqual({ amount: 2, priceUsd: 1470.13 });
  });
  it('parses Jupiter balances and Solana RPC token accounts', () => {
    expect(parseJupBalances({ SOL: { uiAmount: 44.6 }, Mint1: { uiAmount: 25000 }, Dust: { uiAmount: 0 } })).toEqual({ native: 44.6, Mint1: 25000 });
    const rpc = { result: { value: [1, 2].map(() => ({ account: { data: { parsed: { info: { mint: 'MintA', tokenAmount: { uiAmount: 5 } } } } } })) } };
    expect(parseSolTokenAccounts(rpc)).toEqual({ MintA: 10 });
  });
  it('parses Etherscan tokentx into signed transfers', () => {
    const raw = {
      status: '1',
      result: [
        { contractAddress: '0xTOK', tokenSymbol: 'TOK', tokenDecimal: '18', value: '2000000000000000000', to: '0xW', from: '0xother', blockNumber: '10', timeStamp: '100', hash: '0xh1' },
        { contractAddress: '0xtok', tokenSymbol: 'TOK', tokenDecimal: '18', value: '500000000000000000', to: '0xpool', from: '0xw', blockNumber: '11', timeStamp: '101', hash: '0xh2' },
      ],
    };
    const t = parseEtherscanTokenTx(raw, '0xw');
    expect(t.map((x) => x.delta)).toEqual([2, -0.5]);
    expect(t[1]).toMatchObject({ token: '0xtok', block: 11, ts: 101_000 });
    expect(parseEtherscanTokenTx({ status: '0', result: 'Missing/Invalid API Key' }, '0xw')).toEqual([]);
  });
  it('parses GeckoTerminal trades and ranks large buyers', () => {
    const mk = (w: string, kind: string, usd: number) => ({ attributes: { tx_from_address: w, kind, volume_in_usd: String(usd), block_timestamp: '2026-12-14T04:53:35Z' } });
    const tr = parseGtTrades({ data: [mk('A', 'buy', 12000), mk('B', 'buy', 3000), mk('A', 'buy', 8000), mk('B', 'sell', 9000), mk('C', 'buy', 6000)] });
    expect(tr[0]).toMatchObject({ wallet: 'A', kind: 'buy', usd: 12000 });
    const top = topBuyers(tr, 5000);
    expect(top.map((r) => r.wallet)).toEqual(['A', 'C']);
    expect(top[0]).toMatchObject({ buyUsd: 20000, trades: 2 });
  });
  it('drops contracts, LP, lockers, burn and exchange holders', () => {
    const hs = filterHolders(
      [
        { address: '0x000000000000000000000000000000000000dEaD', pct: 30 },
        { address: '0xF977814e90dA44bFA03b6295A0616a897441aceC', pct: 12 },
        { address: '0xpool', pct: 9 },
        { address: '0xc', pct: 5, isContract: true },
        { address: '0xlock', pct: 4, locked: true },
        { address: '0xcex', pct: 3, tag: 'Gate.io 1' },
        { address: '0xwhale', pct: 2 },
      ],
      [{ address: '0xPOOL', pct: 100 }],
    );
    expect(hs.map((h) => h.address)).toEqual(['0xwhale']);
  });
  it('says which source tracks a chain', () => {
    expect(support('solana', false).ok).toBe(true);
    expect(support('ethereum', false)).toMatchObject({ ok: true, via: 'Blockscout' });
    expect(support('bsc', false).ok).toBe(false);
    expect(support('bsc', true).ok).toBe(true);
    expect(support('ton', true).ok).toBe(false);
  });
});

describe('whale moves', () => {
  it('classifies a swap from a stablecoin as a new BUY', () => {
    const e = diffSnapshots(snap(0, { usdc: ['USDC', 100_000, 1] }), snap(1, { usdc: ['USDC', 40_000, 1], pepe: ['PEPE', 6e9, 0.00001] }), W, O);
    expect(e).toHaveLength(1);
    expect(e[0]).toMatchObject({ type: 'BUY', symbol: 'PEPE', newPosition: true, closed: false, large: true, inferred: true });
    expect(e[0].usd).toBeCloseTo(60_000);
  });
  it('classifies a full exit into the native coin as SELL (closed)', () => {
    const e = diffSnapshots(snap(0, { native: ['ETH', 1, 3000], tok: ['TOK', 1000, 5] }), snap(1, { native: ['ETH', 2.6, 3000] }), W, O);
    expect(e[0]).toMatchObject({ type: 'SELL', closed: true, usd: 5000 });
  });
  it('reports transfers without a swap leg as IN / OUT, quote transfers only when LARGE', () => {
    expect(diffSnapshots(snap(0, { tok: ['TOK', 1000, 5] }), snap(1, { tok: ['TOK', 3000, 5] }), W, O)[0]).toMatchObject({ type: 'IN', newPosition: false });
    expect(diffSnapshots(snap(0, { usdc: ['USDC', 10_000, 1] }), snap(1, { usdc: ['USDC', 0, 1] }), W, O)).toEqual([]);
    expect(diffSnapshots(snap(0, { usdc: ['USDC', 100_000, 1] }), snap(1, {}), W, O)[0]).toMatchObject({ type: 'OUT', large: true, closed: true });
  });
  it('ignores dust, unpriced tokens and tiny relative changes', () => {
    expect(diffSnapshots(snap(0, {}), snap(1, { spam: ['SPAM', 1e12, 0] }), W, O)).toEqual([]);
    expect(diffSnapshots(snap(0, { tok: ['TOK', 10, 5] }), snap(1, { tok: ['TOK', 50, 5] }), W, O)).toEqual([]);
    expect(diffSnapshots(snap(0, { st: ['stETH', 1000, 3000] }), snap(1, { st: ['stETH', 1000.5, 3000] }), W, O)).toEqual([]);
  });
  it('flags smart money when K wallets buy the same token in the window', () => {
    const ev = (w: string, ts: number, type: WhaleEvent['type'] = 'BUY', newPosition = false): WhaleEvent => ({ id: `${w}${ts}`, ts, walletId: w, chainId: 'solana', type, token: 'MintX', symbol: 'X', delta: 1, usd: 2000, newPosition, closed: false, large: false, inferred: true });
    const now = 10 * 3600_000;
    const events = [ev('a', now - 1000), ev('b', now - 2000), ev('a', now - 3000), ev('c', now - 7 * 3600_000), ev('d', now - 500, 'IN', true), ev('e', now - 100, 'IN', false)];
    const s = smartMoney(events, 3, 6 * 3600_000, now);
    expect(s).toHaveLength(1);
    expect(s[0].wallets.sort()).toEqual(['a', 'b', 'd']);
    expect(s[0].usd).toBe(8000);
    expect(smartMoney(events, 4, 6 * 3600_000, now)).toEqual([]);
  });
  it('jitters the poll delay inside 2–5 minutes', () => {
    expect(pollDelay(3, () => 0)).toBe(144_000);
    expect(pollDelay(3, () => 1)).toBe(216_000);
    expect(pollDelay(10, () => 0.5)).toBe(300_000);
    expect(pollDelay(1, () => 0.5)).toBe(120_000);
  });
});

describe('WhaleTracker', () => {
  afterEach(() => {
    setFetch((...a) => fetch(...a));
    clearCache();
  });

  it('caps wallets, validates addresses and stores the list under the mirrored personal key', () => {
    const kv = memKV();
    const t = new WhaleTracker({ kv });
    expect(t.add({ chainId: 'ethereum', address: 'nope' })).toMatch(/Not a/);
    expect(t.add({ chainId: 'bsc', address: '0x' + '1'.repeat(40) })).toMatch(/Etherscan/);
    for (let i = 0; i < MAX_WALLETS; i++) expect(t.add({ chainId: 'ethereum', address: '0x' + i.toString(16).padStart(40, '0') })).toBeUndefined();
    expect(t.add({ chainId: 'ethereum', address: '0x' + 'f'.repeat(40) })).toMatch(/Limit/);
    expect(t.add({ chainId: 'ethereum', address: '0x' + '0'.repeat(40) })).toMatch(/Already/);
    expect(CFG_KEY).toMatch(/^trademax\.alerts/); // personal + mirrored (server PERSONAL_KEYS)
    expect(STATE_KEY).toMatch(/^trademax\.web\./); // never mirrored
    expect(JSON.parse(kv.m.get(CFG_KEY)!).wallets).toHaveLength(MAX_WALLETS);
    expect(new WhaleTracker({ kv }).cfg.wallets).toHaveLength(MAX_WALLETS);
  });

  it('polls a Solana wallet (Jupiter + DexScreener), baselines first, then alerts a new buy', async () => {
    let jup: Record<string, { uiAmount: number }> = { SOL: { uiAmount: 100 } };
    const urls: string[] = [];
    setFetch((async (input: RequestInfo | URL) => {
      const u = String(input);
      urls.push(u);
      let body: unknown = {};
      if (u.includes('lite-api.jup.ag')) body = jup;
      else if (u.includes('api.dexscreener.com/tokens/v1/solana/')) {
        const ids = decodeURIComponent(u.split('/tokens/v1/solana/')[1]).split(',');
        body = ids.map((id) => ({ chainId: 'solana', dexId: 'raydium', pairAddress: `p${id}`, baseToken: { address: id, name: id === 'MintBONK' ? 'Bonk' : 'Wrapped SOL', symbol: id === 'MintBONK' ? 'BONK' : 'SOL' }, quoteToken: { symbol: 'USDC' }, priceUsd: id === 'MintBONK' ? '0.00002' : '150', liquidity: { usd: 1e6 }, volume: {}, priceChange: {}, txns: {} }));
      }
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch);
    const alerts: Alert[] = [];
    let now = 1_000_000;
    const t = new WhaleTracker({ kv: memKV(), onAlert: (a) => alerts.push(a), now: () => now, rand: () => 0.5 });
    t.cfg.smartK = 2;
    expect(t.add({ chainId: 'solana', address: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', label: 'Whale A' })).toBeUndefined();
    const w = t.cfg.wallets[0];
    expect(await t.poll(w)).toEqual([]);
    expect(t.state(w.id).snap?.totalUsd).toBeCloseTo(15_000);
    expect(t.state(w.id).nextAt).toBe(now + 180_000);
    now += 180_000;
    jup = { SOL: { uiAmount: 40 }, MintBONK: { uiAmount: 4e8 } };
    clearCache(); // getJson's 50 s cache (real polls are ≥ 96 s apart)
    const ev = await t.poll(w);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ type: 'BUY', symbol: 'BONK', newPosition: true });
    expect(alerts).toHaveLength(1);
    expect(alerts[0].title).toContain('NEW BUY BONK');
    expect(alerts[0].body).toContain('Not financial advice');
    expect(t.st.feed).toHaveLength(1);
    expect(urls.some((u) => u.includes('lite-api.jup.ag/ultra/v1/balances/9WzDX'))).toBe(true);
    // Muted wallet: still in the feed, no alert.
    t.update(w.id, { alert: false });
    now += 180_000;
    jup = { SOL: { uiAmount: 40 }, MintBONK: { uiAmount: 1e8 } };
    clearCache();
    const ev2 = await t.poll(w);
    expect(ev2[0]).toMatchObject({ type: 'OUT' });
    expect(alerts).toHaveLength(1);
  }, 20_000);

  it('records errors without throwing and keeps polling on schedule', async () => {
    setFetch((async () => new Response('{}', { status: 503 })) as typeof fetch);
    let now = 5_000;
    const t = new WhaleTracker({ kv: memKV(), now: () => now, rand: () => 0 });
    t.add({ chainId: 'ethereum', address: '0x' + 'a'.repeat(40) });
    const w = t.cfg.wallets[0];
    expect(await t.poll(w)).toEqual([]);
    expect(t.state(w.id).lastError).toMatch(/HTTP 503/);
    expect(t.state(w.id).nextAt).toBe(now + 144_000);
    now += 1;
  }, 20_000);
});
