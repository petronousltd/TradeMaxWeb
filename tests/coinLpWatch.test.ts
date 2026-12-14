import { afterEach, describe, expect, it } from 'vitest';
import { clearCache, setFetch } from '../src/coin/api';
import type { TokenPair } from '../src/coin/parsers';
import { adjustedChangePct, detectLp, fetchLpLogs, lockStatus, LpWatcher, newPoolRows, parseLpLogs, pushPoint, TOPIC, type KV, type LpAlert } from '../src/coin/lpWatch';

const memKV = (): KV & { m: Map<string, string> } => {
  const m = new Map<string, string>();
  return { m, get: (k) => m.get(k) ?? null, set: (k, v) => void m.set(k, v) };
};
const P = '0x' + 'a'.repeat(40);
const pair = (liq: number, price: number, o: Partial<TokenPair> = {}): TokenPair => ({
  chainId: 'ethereum', dexId: 'uniswap', pairAddress: P, address: '0x' + 'b'.repeat(40), name: 'X', symbol: 'X', quoteSymbol: 'WETH', priceUsd: price, liquidityUsd: liq, fdv: 0, mcap: 0,
  vol: { m5: 0, h1: 0, h6: 0, h24: 0 }, chg: { m5: 0, h1: 0, h6: 0, h24: 0 }, buys: { m5: 0, h1: 0, h6: 0, h24: 0 }, sells: { m5: 0, h1: 0, h6: 0, h24: 0 },
  createdAt: 0, websites: [], socials: [], boosts: 0, source: 'dexscreener', ...o,
});

afterEach(() => {
  setFetch((...a) => fetch(...a));
  clearCache();
});

describe('detection', () => {
  it('removes the price effect (√price) from the liquidity change', () => {
    // Price ×4 with no LP change: pool value ×2 → adjusted 0.
    expect(adjustedChangePct({ t: 0, liq: 100, price: 1 }, { t: 1, liq: 200, price: 4 })).toBeCloseTo(0);
    expect(adjustedChangePct({ t: 0, liq: 100, price: 1 }, { t: 1, liq: 50, price: 1 })).toBeCloseTo(-50);
  });
  it('flags a rug, a drop and an add inside the window only', () => {
    const m = 60_000;
    expect(detectLp([{ t: 0, liq: 100_000, price: 1 }, { t: 2 * m, liq: 10_000, price: 1 }])?.kind).toBe('rug');
    expect(detectLp([{ t: 0, liq: 100_000, price: 1 }, { t: 2 * m, liq: 60_000, price: 1 }])?.kind).toBe('drop');
    expect(detectLp([{ t: 0, liq: 100_000, price: 1 }, { t: 2 * m, liq: 150_000, price: 1 }])?.kind).toBe('add');
    // A sell-off halving the price is not a rug: liquidity falls with √0.5 ≈ 0.707.
    expect(detectLp([{ t: 0, liq: 100_000, price: 1 }, { t: 2 * m, liq: 70_710, price: 0.5 }])).toBeUndefined();
    // Outside the window: ignored.
    expect(detectLp([{ t: 0, liq: 100_000, price: 1 }, { t: 30 * m, liq: 10_000, price: 1 }])).toBeUndefined();
  });
  it('pushPoint merges near-duplicates and trims', () => {
    const h = pushPoint([], { t: 0, liq: 1, price: 1 });
    pushPoint(h, { t: 1000, liq: 2, price: 1 });
    expect(h).toHaveLength(1);
    for (let i = 1; i <= 10; i++) pushPoint(h, { t: i * 10_000, liq: i, price: 1 }, 5);
    expect(h).toHaveLength(5);
  });
});

describe('lock status', () => {
  it('splits burned, locked and unlocked LP', () => {
    const l = lockStatus({ lpHolders: [{ address: '0x000000000000000000000000000000000000dead', pct: 60 }, { address: '0xlock', pct: 30, locked: true, tag: 'UNCX' }, { address: '0xwallet', pct: 10, isContract: false }] });
    expect(l.burnedPct).toBe(60);
    expect(l.lockedPct).toBe(30);
    expect(l.verdict).toBe('locked');
    expect(l.lockers).toEqual(['UNCX']);
    expect(l.topUnlocked?.address).toBe('0xwallet');
    const u = lockStatus({ lpHolders: [{ address: '0xdev', pct: 95, isContract: false }] });
    expect(u.verdict).toBe('unlocked');
    expect(u.text).toMatch(/can remove liquidity/);
    expect(lockStatus(undefined).verdict).toBe('unknown');
    expect(lockStatus({ lpHolders: [], lpLockedPct: 70 }).verdict).toBe('partial');
  });
});

describe('Blockscout LP logs', () => {
  const raw = {
    items: [
      { topics: [TOPIC.v2Mint], block_timestamp: '2026-12-14T04:00:00.000000Z', transaction_hash: '0xmint', block_number: 10, decoded: { parameters: [{ name: 'amount0', value: '5' }, { name: 'amount1', value: '7' }] } },
      { topics: ['0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822'], transaction_hash: '0xswap' },
      { topics: [TOPIC.v3Burn], block_timestamp: '2026-12-14T05:00:00Z', transaction_hash: '0xburn', block_number: 11 },
    ],
  };
  it('keeps only Mint / Burn, newest first', () => {
    const l = parseLpLogs(raw);
    expect(l.map((x) => x.kind)).toEqual(['burn', 'mint']);
    expect(l[1]).toMatchObject({ tx: '0xmint', amount0: '5', amount1: '7' });
    expect(parseLpLogs(null)).toEqual([]);
  });
  it('fetches keyless and falls back gracefully', async () => {
    setFetch((async (u: string) => {
      expect(String(u)).toContain('eth.blockscout.com/api/v2/addresses/');
      return new Response(JSON.stringify(raw), { status: 200 });
    }) as typeof fetch);
    expect((await fetchLpLogs('ethereum', P)).logs).toHaveLength(2);
    expect((await fetchLpLogs('solana', 'abc')).error).toMatch(/No keyless log source/);
    setFetch((async () => new Response('x', { status: 500 })) as typeof fetch);
    clearCache();
    expect((await fetchLpLogs('optimism', P)).error).toMatch(/Blockscout unavailable/);
  });
});

describe('LpWatcher', () => {
  it('persists, ingests snapshots, raises one rug alert per window and notifies sinks', () => {
    const kv = memKV();
    let now = 1_000_000;
    const w = new LpWatcher(kv, () => now);
    const got: LpAlert[] = [];
    w.onAlert((a) => got.push(a));
    w.watch(pair(100_000, 1));
    expect(w.isWatched('ethereum', P.toUpperCase().replace('0X', '0x'))).toBe(true);
    now += 60_000;
    w.ingest([pair(99_000, 1)]);
    expect(got).toHaveLength(0);
    now += 60_000;
    w.ingest([pair(5_000, 1)]);
    expect(got).toHaveLength(1);
    expect(got[0].kind).toBe('rug');
    expect(got[0].level).toBe('danger');
    now += 30_000;
    w.ingest([pair(4_000, 1)]);
    expect(got).toHaveLength(1); // de-duplicated within the window
    const again = new LpWatcher(kv, () => now);
    expect(again.state.pairs).toHaveLength(1);
    expect(again.state.alerts[0].kind).toBe('rug');
    again.unwatch('ethereum', P);
    expect(again.state.pairs).toHaveLength(0);
  });
  it('records first Mint/Burn logs silently, then alerts on new ones', () => {
    const w = new LpWatcher(memKV(), () => 5);
    w.watch(pair(1, 1));
    const wp = w.state.pairs[0];
    expect(w.ingestLogs(wp, [{ t: 1, kind: 'mint', tx: '0x1', block: 1 }])).toHaveLength(0);
    const a = w.ingestLogs(wp, [{ t: 2, kind: 'burn', tx: '0x2', block: 2 }, { t: 1, kind: 'mint', tx: '0x1', block: 1 }]);
    expect(a.map((x) => x.kind)).toEqual(['burn']);
  });
  it('polls DexScreener pairs with a mocked fetch', async () => {
    const urls: string[] = [];
    setFetch((async (u: string) => {
      urls.push(String(u));
      if (String(u).includes('dexscreener')) return new Response(JSON.stringify({ pairs: [{ chainId: 'ethereum', pairAddress: P, baseToken: { address: '0x' + 'b'.repeat(40), symbol: 'X' }, quoteToken: { symbol: 'WETH' }, priceUsd: '1', liquidity: { usd: 1234 } }] }), { status: 200 });
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    }) as typeof fetch);
    const w = new LpWatcher(memKV(), () => 10);
    w.watch(pair(1000, 1));
    await w.poll();
    expect(urls[0]).toContain(`/latest/dex/pairs/ethereum/${P}`);
    expect(w.snap.get(`ethereum:${P}`)?.liquidityUsd).toBe(1234);
  });
});

describe('new pools', () => {
  it('sorts newest first and flags thin initial liquidity', () => {
    const now = 10 * 60_000;
    const rows = newPoolRows([pair(3_000, 1, { createdAt: now - 5 * 60_000 }), pair(50_000, 1, { createdAt: now - 60_000 }), pair(10_000, 1, { createdAt: 0 })], now);
    expect(rows.map((r) => r.liqFlag)).toEqual(['ok', 'tiny', 'low']);
    expect(rows[0].ageMin).toBe(1);
  });
});
