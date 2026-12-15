import { afterEach, describe, expect, it, vi } from 'vitest';
import { backoffMs, CURVE_DONE_MCAP_SOL, curveOf, curveProgressFromMcapSol, curveProgressFromVTokens, curveText, launchpadName, parsePumpPortal, PumpPortalFeed, type SocketLike } from '../src/coin/pumpfun';
import { cgHits, hitToPair, mergeHits, noteOrigins, parseCgCoins, parseCgPlatforms, parseClanker, parseDextoolsRanking, parseJupTokens, parseZoraExplore, pumpHits, SOURCE_DEFS, sourceOn, type SourceHit } from '../src/coin/sources';
import { clearCache, dextoolsHot, jupTokens, setFetch } from '../src/coin/api';
import type { TokenPair } from '../src/coin/parsers';

const MINT = 'FJ4SDXMWYFzKHZUwKs8Ns2ageSfFKat9cT5G9f4X4T7N';
const PMINT = 'GK2bdf1cN3c9f1dHLQ5DLBdzJBb5ztUwx83gg6btpump';
// A real PumpPortal create event (2026-12-14), trimmed.
const CREATE = { signature: 'x', mint: MINT, traderPublicKey: '7JXZxeQ2TUjJyZw1mdME2GYNeWvyUE6SmiSw39NJMxZs', txType: 'create', initialBuy: 2115327.7, solAmount: 0.059259258, vTokensInBondingCurve: 1070884672.297204, vSolInBondingCurve: 30.059259258, marketCapSol: 28.069557848389476, name: 'Chan Club', symbol: 'CHANCLUB', uri: 'https://ipfs.io/ipfs/Qm', pool: 'pump' };

const pair = (over: Partial<TokenPair> = {}): TokenPair => ({
  chainId: 'solana',
  dexId: 'pumpfun',
  pairAddress: 'P1',
  address: PMINT,
  name: 'ZkyLab',
  symbol: 'ZKY',
  quoteSymbol: 'SOL',
  priceUsd: 0.0000078,
  liquidityUsd: 0,
  fdv: 7870,
  mcap: 7870,
  vol: { m5: 0, h1: 0, h6: 0, h24: 50_000 },
  chg: { m5: 0, h1: 0, h6: 0, h24: 0 },
  buys: { m5: 0, h1: 0, h6: 0, h24: 1 },
  sells: { m5: 0, h1: 0, h6: 0, h24: 1 },
  createdAt: 1,
  websites: [],
  socials: [],
  boosts: 0,
  source: 'dexscreener',
  ...over,
});

describe('pump.fun bonding curve', () => {
  it('is 0% at launch and 100% at the completion market cap, monotonic in between', () => {
    expect(curveProgressFromVTokens(1_073_000_000)).toBe(0);
    expect(curveProgressFromVTokens(279_900_000)).toBeCloseTo(100, 6);
    expect(curveProgressFromMcapSol(27.958993476)).toBeCloseTo(0, 3);
    expect(CURVE_DONE_MCAP_SOL).toBeGreaterThan(400);
    expect(CURVE_DONE_MCAP_SOL).toBeLessThan(420);
    expect(curveProgressFromMcapSol(CURVE_DONE_MCAP_SOL)).toBeCloseTo(100, 4);
    expect(curveProgressFromMcapSol(10_000)).toBe(100);
    const a = curveProgressFromMcapSol(60) as number;
    const b = curveProgressFromMcapSol(120) as number;
    expect(a).toBeGreaterThan(0);
    expect(b).toBeGreaterThan(a);
    expect(curveProgressFromMcapSol(0)).toBeUndefined();
    expect(curveProgressFromVTokens(Number.NaN)).toBeUndefined();
  });
  it('labels curve vs migrated pairs from the dex id; Zora / Clanker coins get no fake migration', () => {
    const onCurve = curveOf(pair(), 140);
    expect(onCurve.launchpad).toBe('pump.fun');
    expect(onCurve.curve?.complete).toBe(false);
    expect(onCurve.curve?.progress).toBeGreaterThan(0);
    const mig = curveOf(pair({ dexId: 'pumpswap', liquidityUsd: 40_000 }), 140);
    expect(mig.curve).toMatchObject({ complete: true, migratedTo: 'PumpSwap' });
    expect(curveText(mig.curve)).toBe('migrated → PumpSwap');
    expect(curveOf(pair({ chainId: 'base', dexId: 'uniswap', address: '0xabc', launchpad: 'Zora' }), 0).curve).toBeUndefined();
    // A source said "not graduated" (Meteora DBC): a normal dex id must not flip it to migrated.
    expect(curveOf(pair({ dexId: 'meteora', address: 'Mx', launchpad: 'Meteora DBC', curve: { complete: false } }), 140).curve?.complete).toBe(false);
    expect(launchpadName('met-dbc')).toBe('Meteora DBC');
    expect(launchpadName('raydium-launchlab')).toBe('LaunchLab');
    expect(launchpadName('something-new')).toBe('something-new');
  });
});

describe('PumpPortal messages', () => {
  it('parses create, migrate, acks and junk totally', () => {
    const c = parsePumpPortal(JSON.stringify(CREATE), 1000);
    expect(c.kind).toBe('create');
    if (c.kind !== 'create') throw new Error('x');
    expect(c.launch).toMatchObject({ mint: MINT, name: 'Chan Club', symbol: 'CHANCLUB', creator: CREATE.traderPublicKey, seenAt: 1000 });
    expect(c.launch.progress).toBeGreaterThan(0);
    expect(c.launch.progress).toBeLessThan(1);
    expect(parsePumpPortal({ signature: 's', mint: MINT, txType: 'migrate', pool: 'pump-amm' })).toEqual({ kind: 'migrate', mint: MINT, pool: 'pump-amm' });
    expect(parsePumpPortal({ message: 'Successfully subscribed to token creation events.' }).kind).toBe('ack');
    expect(parsePumpPortal('not json').kind).toBe('other');
    expect(parsePumpPortal({ mint: 'bad mint!', txType: 'create' }).kind).toBe('other');
    expect(parsePumpPortal({ mint: MINT, txType: 'buy' }).kind).toBe('other');
    expect(parsePumpPortal(null).kind).toBe('other');
  });
});

class FakeSocket implements SocketLike {
  sent: string[] = [];
  closed = false;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  send(d: string) {
    this.sent.push(d);
  }
  close() {
    this.closed = true;
  }
}

describe('PumpPortalFeed', () => {
  afterEach(() => vi.useRealTimers());
  it('subscribes to launches + migrations, keeps newest first, marks migrations, reconnects with backoff, stops cleanly', () => {
    vi.useFakeTimers();
    const socks: FakeSocket[] = [];
    const changes: string[] = [];
    const f = new PumpPortalFeed(
      () => {
        const s = new FakeSocket();
        socks.push(s);
        return s;
      },
      (k) => changes.push(k),
      2,
    );
    f.start();
    f.start(); // idempotent
    expect(socks).toHaveLength(1);
    socks[0].onopen?.({});
    expect(socks[0].sent.map((s) => JSON.parse(s).method)).toEqual(['subscribeNewToken', 'subscribeMigration']);
    expect(f.status.connected).toBe(true);
    socks[0].onmessage?.({ data: JSON.stringify(CREATE) });
    vi.advanceTimersByTime(5);
    socks[0].onmessage?.({ data: JSON.stringify({ ...CREATE, mint: PMINT, name: 'Second' }) });
    expect(f.list().map((l) => l.name)).toEqual(['Second', 'Chan Club']);
    socks[0].onmessage?.({ data: JSON.stringify({ mint: MINT, txType: 'migrate', pool: 'pump-amm' }) });
    expect(f.launches.get(MINT)?.migratedAt).toBeGreaterThan(0);
    expect(f.launches.size).toBe(2);
    expect(changes).toContain('migrate');
    // Drop → reconnect after 1 s, then 2 s on the next failure.
    socks[0].onclose?.({});
    expect(f.status.connected).toBe(false);
    vi.advanceTimersByTime(999);
    expect(socks).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(socks).toHaveLength(2);
    socks[1].onclose?.({});
    vi.advanceTimersByTime(1999);
    expect(socks).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(socks).toHaveLength(3);
    f.stop();
    expect(socks[2].closed).toBe(true);
    vi.advanceTimersByTime(120_000);
    expect(socks).toHaveLength(3);
    expect(f.active).toBe(false);
    expect(backoffMs(0)).toBe(1000);
    expect(backoffMs(20)).toBe(60_000);
  });
});

describe('discovery source parsers', () => {
  it('Jupiter tokens v2: launchpad, graduation, socials, creator, stats', () => {
    const hs = parseJupTokens([
      { id: PMINT, name: 'A', symbol: 'A', icon: 'https://i/x.webp', dev: 'Dev1', launchpad: 'pump.fun', mcap: 1592.6, usdPrice: 0.0000016, liquidity: 1993, twitter: 'https://x.com/a', website: 'https://a.io', firstPool: { createdAt: '2026-12-14T20:53:27Z' }, stats24h: { buyVolume: 10, sellVolume: 5, numBuys: 3, numSells: 1, priceChange: 12 } },
      { id: 'NV2RYH954cTJ3ckFUpvfqaQXU4ARqqDH3562nFSpump', launchpad: 'pump.fun', graduatedPool: 'A6KH', graduatedAt: '2026-02-05T09:01:05Z' },
      { id: 'omfg', launchpad: 'met-dbc' },
      { name: 'no id' },
      'junk',
    ]);
    expect(hs).toHaveLength(3);
    expect(hs[0]).toMatchObject({ chainId: 'solana', origin: 'Jupiter', launchpad: 'pump.fun', creator: 'Dev1', mcapUsd: 1592.6, liquidityUsd: 1993, vol24: 15, buys24: 3, sells24: 1, chg24: 12, curve: { complete: false } });
    expect(hs[0].createdAt).toBe(Date.parse('2026-12-14T20:53:27Z'));
    expect(hs[0].links.map((l) => l.type).sort()).toEqual(['twitter', 'website']);
    expect(hs[1].curve).toMatchObject({ complete: true, progress: 100, migratedAt: Date.parse('2026-02-05T09:01:05Z') });
    expect(hs[2].launchpad).toBe('Meteora DBC');
  });
  it('CoinGecko: trending + markets mapped to contracts on supported chains only', () => {
    const plat = parseCgPlatforms([
      { id: 'pepe', platforms: { ethereum: '0x6982508145454ce325ddbe47a25d4ec3d2311933', 'binance-smart-chain': '0x25d887ce7a35172c62febfd67a1856f20faebb00', 'some-l9': '0x1' } },
      { id: 'bonk', platforms: { solana: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' } },
      { id: 'dogecoin', platforms: {} },
    ]);
    expect(plat.get('pepe')?.map((p) => p.chainId)).toEqual(['ethereum', 'bsc']);
    expect(plat.has('dogecoin')).toBe(false);
    const coins = [...parseCgCoins({ coins: [{ item: { id: 'bonk', name: 'Bonk', symbol: 'bonk', large: 'https://img/b.png', data: { price: 0.00002, market_cap: '$1,234,567', total_volume: '$99,000', price_change_percentage_24h: { usd: -3 } } } }] }), ...parseCgCoins([{ id: 'pepe', name: 'Pepe', symbol: 'pepe', market_cap: 5e9, total_volume: 3e8, current_price: 0.00001 }, { id: 'dogecoin', name: 'Doge', symbol: 'doge' }])];
    expect(coins[0]).toMatchObject({ id: 'bonk', symbol: 'BONK', mcap: 1234567, vol24: 99000, chg24: -3 });
    const hs = cgHits(coins, plat);
    expect(hs.map((h) => `${h.chainId}:${h.symbol}`)).toEqual(['solana:BONK', 'ethereum:PEPE', 'bsc:PEPE']);
    expect(hs.every((h) => h.origin === 'CoinGecko')).toBe(true);
  });
  it('Zora explore and Clanker lists', () => {
    const z = parseZoraExplore({ exploreList: { edges: [{ node: { address: '0xf871d1226e6c86e42c4a7756276ff236c9fb8112', name: 'L-4', symbol: 'L4', chainId: 8453, marketCap: '344.21', volume24h: '12.84', createdAt: '2026-12-14T20:49:01+00:00', creatorAddress: '0xa1dd434ea67fad0ac358831819969119758c7fc4', creatorProfile: { handle: 'nate' }, mediaContent: { previewImage: { small: 'https://img/z.png' } } } }, { node: { address: 'bad' } }, { node: { address: '0x0000000000000000000000000000000000000001', platformBlocked: true } }] } });
    expect(z).toHaveLength(1);
    expect(z[0]).toMatchObject({ chainId: 'base', launchpad: 'Zora', origin: 'Zora', mcapUsd: 344.21, icon: 'https://img/z.png', creator: '0xa1dd434ea67fad0ac358831819969119758c7fc4' });
    const c = parseClanker({ data: [{ contract_address: '0xac500C2EFa157094C97E80ecC4C32E813F65cCcC', name: 'Router', symbol: 'CR', chain_id: 8453, img_url: 'https://img/c.png', deployed_at: '2026-12-14T20:54:45.000Z', msg_sender: '0xEA3cD5D331ED52d13896ef00D86Ec38488A32114', socialLinks: [{ name: 'x', link: 'https://x.com/cr' }, { name: 'telegram', link: 'https://t.me/cr' }, { name: 'web', link: 'javascript:alert(1)' }], market: { marketCap: 3979, priceUsd: 0.0000039, liquidityUsd: 3978, volume24h: 1426, buys24h: 12, sells24h: 9 } }, { contract_address: 'nope' }] });
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ chainId: 'base', launchpad: 'Clanker', liquidityUsd: 3978, buys24: 12, creator: '0xEA3cD5D331ED52d13896ef00D86Ec38488A32114' });
    expect(c[0].links.map((l) => l.type)).toEqual(['twitter', 'telegram']);
  });
});

describe('merging source hits into scanner rows', () => {
  it('enriches resolved pairs, keeps origins, and builds launchpad rows for tokens DexScreener does not know yet', () => {
    const launches = [
      { mint: MINT, name: 'Chan Club', symbol: 'CHAN', creator: 'C1', seenAt: 5000, marketCapSol: 28, progress: 0.3 },
      { mint: PMINT, name: 'ZkyLab', symbol: 'ZKY', creator: 'C2', seenAt: 4000, migratedAt: 4500, migratedPool: 'pump-amm' },
    ];
    const hs = pumpHits(launches, 150);
    expect(hs[0].mcapUsd).toBeCloseTo(28 * 150);
    expect(hs[1].curve).toMatchObject({ complete: true, migratedTo: 'PumpSwap' });
    const jup: SourceHit = { chainId: 'solana', address: PMINT, origin: 'Jupiter', launchpad: 'pump.fun', links: [{ type: 'twitter', url: 'https://x.com/z' }], icon: 'https://i/z.png' };
    const origins = new Map<string, Set<string>>();
    noteOrigins(origins, 'pump.fun', hs);
    noteOrigins(origins, 'Jupiter', [jup]);
    const resolved = [pair({ dexId: 'pumpswap', liquidityUsd: 30_000 })];
    const out = mergeHits(resolved, [...hs, jup], origins, 150);
    expect(out).toHaveLength(2);
    const z = out.find((p) => p.address === PMINT) as TokenPair;
    expect(z.origins?.sort()).toEqual(['Jupiter', 'pump.fun']);
    expect(z).toMatchObject({ launchpad: 'pump.fun', creator: 'C2', imageUrl: 'https://i/z.png', curve: { complete: true, migratedTo: 'PumpSwap' } });
    expect(z.socials).toEqual([{ type: 'twitter', url: 'https://x.com/z' }]);
    const fresh = out.find((p) => p.address === MINT) as TokenPair;
    expect(fresh).toMatchObject({ source: 'launchpad', dexId: 'launchpad', name: 'Chan Club', creator: 'C1', launchpad: 'pump.fun', createdAt: 5000, curve: { complete: false } });
    expect(fresh.mcap).toBeCloseTo(4200);
    expect(fresh.origins).toEqual(['pump.fun']);
    // Inputs untouched.
    expect(resolved[0].origins).toBeUndefined();
    expect(hitToPair({ chainId: 'base', address: '0x1', origin: 'Zora', links: [] }).quoteSymbol).toBe('');
  });
  it('source switches default on and respect saved prefs', () => {
    expect(SOURCE_DEFS.map((d) => d.id)).toEqual(expect.arrayContaining(['pumpportal', 'jupiter', 'coingecko', 'zora', 'clanker', 'gtlaunch', 'dexcto']));
    expect(sourceOn('pumpportal', {})).toBe(true);
    expect(sourceOn('pumpportal', { pumpportal: false })).toBe(false);
    expect(SOURCE_DEFS.find((d) => d.id === 'pumpportal')?.modes).toEqual(['launchpads']);
  });
});

describe('Jupiter fetcher', () => {
  afterEach(() => {
    setFetch((...a) => fetch(...a));
    clearCache();
  });
  it('asks lite-api tokens v2 and parses the answer', async () => {
    const urls: string[] = [];
    setFetch((async (u: string) => {
      urls.push(String(u));
      return new Response(JSON.stringify([{ id: PMINT, launchpad: 'pump.fun' }]), { status: 200 });
    }) as unknown as typeof fetch);
    const hs = await jupTokens('toptrending', '1h', 20);
    expect(urls[0]).toBe('https://lite-api.jup.ag/tokens/v2/toptrending/1h?limit=20');
    expect(hs[0]).toMatchObject({ address: PMINT, launchpad: 'pump.fun' });
    await jupTokens('recent');
    expect(urls[1]).toBe('https://lite-api.jup.ag/tokens/v2/recent');
  });
});

describe('pump.fun follow-ups', () => {
  it('a graduation a source saw wins over a lingering curve pair; nameless migration stubs make no row', async () => {
    const g = curveOf(pair({ dexId: 'meteoradbc', address: 'PSTR', launchpad: 'Meteora DBC', curve: { complete: true } }), 140);
    expect(g.curve).toMatchObject({ complete: true, progress: 100 });
    expect(g.curve?.migratedTo).toBeUndefined();
    expect(curveText(g.curve)).toBe('migrated');
    const stub = pumpHits([{ mint: MINT, name: '', symbol: '', creator: '', seenAt: 1, migratedAt: 2 }], 150);
    expect(mergeHits([], stub, new Map(), 150)).toEqual([]);
    const { upstreamFor, XREST_HOSTS } = await import('../server/proxy');
    expect(XREST_HOSTS.clanker).toBe('www.clanker.world');
    expect(upstreamFor('/xrest/clanker/api/tokens?sort=desc&page=1')).toBe('https://www.clanker.world/api/tokens?sort=desc&page=1');
  });
});

describe('DEXTools source', () => {
  afterEach(() => {
    setFetch((...a) => fetch(...a));
    clearCache();
  });
  it('is listed, on by default, trending mode', () => {
    const d = SOURCE_DEFS.find((x) => x.id === 'dextools');
    expect(d).toMatchObject({ label: 'DEXTools', host: 'public-api.dextools.io', modes: ['trending'], on: true });
    expect(sourceOn('dextools', { dextools: false })).toBe(false);
  });
  it('parses ranking rows and skips rows without a main token', () => {
    const raw = { statusCode: 200, data: [{ rank: 1, address: 'POOL1', mainToken: { address: PMINT, name: 'Pump', symbol: 'PMP' } }, { rank: 2, address: 'POOL2' }, null, { mainToken: { address: 7 } }] };
    const hs = parseDextoolsRanking(raw, 'solana');
    expect(hs).toEqual([{ chainId: 'solana', address: PMINT, origin: 'DEXTools', name: 'Pump', symbol: 'PMP', links: [] }]);
    expect(parseDextoolsRanking(null, 'solana')).toEqual([]);
    expect(parseDextoolsRanking({ data: 'x' }, 'solana')).toEqual([]);
  });
  it('makes no request without a key', async () => {
    let n = 0;
    setFetch((async () => { n++; return new Response('{}', { status: 200 }); }) as unknown as typeof fetch);
    expect(await dextoolsHot(['solana'], '')).toEqual([]);
    expect(n).toBe(0);
  });
  it('calls hot pools + gainers per chain with the key header and the chosen plan', async () => {
    const seen: Array<{ u: string; k: string | null }> = [];
    setFetch((async (u: string, init?: RequestInit) => {
      seen.push({ u: String(u), k: new Headers(init?.headers).get('X-API-KEY') });
      return new Response(JSON.stringify({ data: [{ mainToken: { address: PMINT } }] }), { status: 200 });
    }) as unknown as typeof fetch);
    const hs = await dextoolsHot(['solana', 'nochain'], 'test-key', 'standard');
    expect(seen.map((s) => s.u)).toEqual(['https://public-api.dextools.io/standard/v2/ranking/solana/hotpools', 'https://public-api.dextools.io/standard/v2/ranking/solana/gainers']);
    expect(seen.every((s) => s.k === 'test-key')).toBe(true);
    expect(hs).toHaveLength(2);
  });
});
