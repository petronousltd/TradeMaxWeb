import { describe, expect, it } from 'vitest';
import { chainOf, dextoolsUrl, explorerUrl, splitGtId } from '../src/coin/chains';
import {
  bestPairs,
  mergeSecurity,
  parseDexPairs,
  parseDexProfiles,
  parseDextoolsAudit,
  parseGoPlusEvm,
  parseGoPlusSolana,
  parseGtOhlcv,
  parseGtPools,
  parseHoneypotIs,
  parseRugCheck,
  parseSourcify,
  top10Share,
} from '../src/coin/parsers';

const dsPair = (over: Record<string, unknown> = {}) => ({
  chainId: 'ethereum',
  dexId: 'uniswap',
  url: 'https://dexscreener.com/ethereum/0xpair',
  pairAddress: '0xA43fe16908251ee70EF74718545e4FE6C5cCEc9f',
  baseToken: { address: '0x6982508145454Ce325dDbE47a25d4ec3d2311933', name: 'Pepe', symbol: 'PEPE' },
  quoteToken: { address: '0xC02a', name: 'Wrapped Ether', symbol: 'WETH' },
  priceUsd: '0.000003632',
  txns: { m5: { buys: 3, sells: 2 }, h1: { buys: 40, sells: 30 }, h6: { buys: 200, sells: 210 }, h24: { buys: 900, sells: 800 } },
  volume: { m5: 1000, h1: 20000, h6: 150000, h24: 900000 },
  priceChange: { m5: 0.1, h1: -0.5, h6: 2.3, h24: 5.1 },
  liquidity: { usd: 22000000, base: 1, quote: 2 },
  fdv: 1500000000,
  marketCap: 1500000000,
  pairCreatedAt: 1681492871000,
  info: { imageUrl: 'https://img/x.png', websites: [{ label: 'Website', url: 'https://pepe.vip' }], socials: [{ type: 'twitter', url: 'https://x.com/pepecoineth' }, { type: 'telegram', url: 'https://t.me/pepe' }] },
  boosts: { active: 10 },
  ...over,
});

describe('chains', () => {
  it('maps provider ids and links', () => {
    expect(chainOf('ethereum').goplus).toBe('1');
    expect(chainOf('ethereum').honeypotIs).toBe(true);
    expect(chainOf('polygon').gt).toBe('polygon_pos');
    expect(chainOf('weirdchain').label).toBe('Weirdchain');
    expect(dextoolsUrl('ethereum', '0xp')).toBe('https://www.dextools.io/app/en/ether/pair-explorer/0xp');
    expect(explorerUrl('solana', 'Mint')).toBe('https://solscan.io/token/Mint');
  });
  it('splits GeckoTerminal ids by the longest network prefix', () => {
    expect(splitGtId('polygon_pos_0xabc')).toMatchObject({ address: '0xabc' });
    expect(splitGtId('polygon_pos_0xabc').chain?.id).toBe('polygon');
    expect(splitGtId('eth_0xdef').chain?.id).toBe('ethereum');
    expect(splitGtId('solana_So111').chain?.id).toBe('solana');
  });
});

describe('DexScreener parsers', () => {
  it('parses a search response into pairs', () => {
    const [p] = parseDexPairs({ schemaVersion: '1.0.0', pairs: [dsPair()] });
    expect(p.symbol).toBe('PEPE');
    expect(p.priceUsd).toBeCloseTo(0.000003632);
    expect(p.liquidityUsd).toBe(22000000);
    expect(p.buys.h1).toBe(40);
    expect(p.sells.h24).toBe(800);
    expect(p.chg.h24).toBe(5.1);
    expect(p.websites).toEqual(['https://pepe.vip']);
    expect(p.socials.map((s) => s.type)).toEqual(['twitter', 'telegram']);
    expect(p.boosts).toBe(10);
  });
  it('parses tokens/v1 arrays and drops broken rows', () => {
    const list = parseDexPairs([dsPair(), { chainId: 'x' }, null, 5]);
    expect(list).toHaveLength(1);
  });
  it('keeps the deepest pair per token', () => {
    const a = parseDexPairs([dsPair(), dsPair({ pairAddress: '0xsmall', liquidity: { usd: 10 } })]);
    const b = bestPairs(a);
    expect(b).toHaveLength(1);
    expect(b[0].pairAddress).toBe('0xA43fe16908251ee70EF74718545e4FE6C5cCEc9f');
  });
  it('parses profiles and boosts', () => {
    const r = parseDexProfiles([
      { url: 'u', chainId: 'solana', tokenAddress: 'Mint1', icon: 'https://i', description: 'd', links: [{ type: 'twitter', url: 'https://x.com/a' }, { label: 'Website', url: 'https://a.io' }] },
      { chainId: 'base', tokenAddress: '0x1', totalAmount: 500 },
      { nope: 1 },
    ]);
    expect(r).toHaveLength(2);
    expect(r[0].links).toEqual([
      { type: 'twitter', url: 'https://x.com/a' },
      { type: 'website', url: 'https://a.io' },
    ]);
    expect(r[1].boost).toBe(500);
  });
});

describe('GeckoTerminal parsers', () => {
  it('parses pools with included base tokens', () => {
    const raw = {
      data: [
        {
          id: 'eth_0xpool',
          type: 'pool',
          attributes: { name: 'PEPE / WETH 0.3%', address: '0xpool', base_token_price_usd: '0.0000036', fdv_usd: '1500000000', market_cap_usd: null, pool_created_at: '2023-04-14T17:21:11Z', reserve_in_usd: '22000000', price_change_percentage: { m5: '0.1', h1: '-1', h6: '2', h24: '5' }, transactions: { h1: { buys: 10, sells: 4 }, h24: { buys: 100, sells: 90 } }, volume_usd: { h24: '900000' } },
          relationships: { base_token: { data: { id: 'eth_0xtoken', type: 'token' } }, dex: { data: { id: 'uniswap_v2' } } },
        },
      ],
      included: [{ id: 'eth_0xtoken', type: 'token', attributes: { name: 'Pepe', symbol: 'PEPE', address: '0xtoken', image_url: 'missing.png' } }],
    };
    const [p] = parseGtPools(raw);
    expect(p.chainId).toBe('ethereum');
    expect(p.address).toBe('0xtoken');
    expect(p.symbol).toBe('PEPE');
    expect(p.quoteSymbol).toBe('WETH');
    expect(p.mcap).toBe(1500000000);
    expect(p.buys.h1).toBe(10);
    expect(p.imageUrl).toBeUndefined();
    expect(p.createdAt).toBe(Date.parse('2023-04-14T17:21:11Z'));
  });
  it('parses OHLCV newest-first into oldest-first ms candles', () => {
    const c = parseGtOhlcv({ data: { attributes: { ohlcv_list: [[1797199200, 3, 4, 2, 3.5, 100], [1797195600, 2, 3.2, 1.9, 3, 50], [1, 0, 0, 0, 0, 0]] } } });
    expect(c.map((x) => x.t)).toEqual([1797195600000, 1797199200000]);
    expect(c[1].c).toBe(3.5);
  });
});

describe('security parsers', () => {
  const gp = {
    code: 1,
    message: 'OK',
    result: {
      '0xabc': {
        buy_tax: '0.05',
        sell_tax: '0.25',
        is_honeypot: '0',
        is_mintable: '1',
        is_open_source: '1',
        is_blacklisted: '1',
        owner_address: '0x1111111111111111111111111111111111111111',
        owner_change_balance: '0',
        hidden_owner: '0',
        cannot_sell_all: '0',
        holder_count: '1234',
        creator_percent: '0.02',
        holders: [
          { address: '0x000000000000000000000000000000000000dead', percent: '0.4', is_locked: 0 },
          { address: '0xpairaddr', percent: '0.2', is_locked: 0, is_contract: 1 },
          { address: '0xwhale', percent: '0.15', is_locked: 0 },
          { address: '0xlocker', percent: '0.1', is_locked: 1 },
        ],
        lp_holders: [
          { address: '0x000000000000000000000000000000000000dead', percent: '0.95', is_locked: 0 },
          { address: '0xdev', percent: '0.05', is_locked: 0 },
        ],
        dex: [{ pair: '0xPairAddr', liquidity: '1000' }],
        is_in_cex: { listed: '1', cex_list: ['Binance'] },
      },
    },
  };
  it('parses GoPlus EVM flags, taxes, owner and concentration', () => {
    const s = parseGoPlusEvm(gp)!;
    expect(s.buyTax).toBeCloseTo(5);
    expect(s.sellTax).toBeCloseTo(25);
    expect(s.isHoneypot).toBe(false);
    expect(s.mintable).toBe(true);
    expect(s.ownerRenounced).toBe(false);
    expect(s.blacklist).toBe(true);
    expect(s.holderCount).toBe(1234);
    expect(s.creatorPct).toBeCloseTo(2);
    // burn address, the DEX pair and locked holders are excluded from the top-10 share
    expect(s.top10Pct).toBeCloseTo(15);
    expect(s.lpLockedPct).toBeCloseTo(95);
    expect(s.inCex).toEqual(['Binance']);
  });
  it('treats a zero / dead owner as renounced and errors as undefined', () => {
    const r = JSON.parse(JSON.stringify(gp));
    r.result['0xabc'].owner_address = '0x0000000000000000000000000000000000000000';
    expect(parseGoPlusEvm(r)!.ownerRenounced).toBe(true);
    expect(parseGoPlusEvm({ code: 2004, message: 'bad', result: {} })).toBeUndefined();
    expect(parseGoPlusEvm({ code: 1, result: {} })).toBeUndefined();
  });
  it('parses GoPlus Solana authorities', () => {
    const s = parseGoPlusSolana({
      code: 1,
      result: {
        Mint: {
          mintable: { authority: [], status: '0' },
          freezable: { authority: [{ address: 'x' }], status: '1' },
          balance_mutable_authority: { status: '0' },
          metadata_mutable: { status: '1' },
          non_transferable: '0',
          holder_count: '264946',
          holders: [{ account: 'A', percent: '0.1761', is_locked: 0 }],
          dex: [{ id: 'pool', tvl: '3229022', burn_percent: 99.73 }],
          transfer_hook: [],
        },
      },
    })!;
    expect(s.mintable).toBe(false);
    expect(s.ownerRenounced).toBe(true);
    expect(s.freezeAuthority).toBe(true);
    expect(s.metadataMutable).toBe(true);
    expect(s.cannotSell).toBe(false);
    expect(s.lpLockedPct).toBeCloseTo(99.73);
    expect(s.top10Pct).toBeCloseTo(17.61);
    expect(s.transferHook).toBe(false);
  });
  it('parses honeypot.is simulation', () => {
    const s = parseHoneypotIs({ summary: { risk: 'low', riskLevel: 1, flags: [] }, simulationSuccess: true, honeypotResult: { isHoneypot: false }, simulationResult: { buyTax: 1, sellTax: 2.5, transferTax: 0 }, contractCode: { openSource: true, isProxy: false }, token: { totalHolders: 579837 }, flags: [{ flag: 'high_tax', severity: 'high', description: 'High tax' }] })!;
    expect(s.isHoneypot).toBe(false);
    expect(s.simulationOk).toBe(true);
    expect(s.sellTax).toBe(2.5);
    expect(s.holderCount).toBe(579837);
    expect(s.risks?.[0]).toMatchObject({ name: 'high_tax', level: 'danger' });
    expect(parseHoneypotIs({ error: 'x' })).toBeUndefined();
  });
  it('parses RugCheck summaries', () => {
    const s = parseRugCheck({ score: 5001, score_normalised: 40, lpLockedPct: 12.5, risks: [{ name: 'Mint Authority still enabled', level: 'danger', description: 'More tokens can be minted', value: '' }, { name: 'Low Liquidity', level: 'warn', value: '$1,200' }] })!;
    expect(s.rugScore).toBe(40);
    expect(s.lpLockedPct).toBe(12.5);
    expect(s.mintable).toBe(true);
    expect(s.risks).toHaveLength(2);
    expect(parseRugCheck({ error: 'unable to generate report' })).toBeUndefined();
  });
  it('parses DEXTools audit', () => {
    const s = parseDextoolsAudit({ statusCode: 200, data: { isOpenSource: 'yes', isHoneypot: 'no', isMintable: 'no', isProxy: 'no', slippageModifiable: 'no', isBlacklisted: 'no', sellTax: { min: 0, max: 0.03, status: 'ok' }, buyTax: { min: 0, max: 0 }, isContractRenounced: 'yes', isPotentiallyScam: 'no' } })!;
    expect(s.isHoneypot).toBe(false);
    expect(s.sellTax).toBeCloseTo(3);
    expect(s.ownerRenounced).toBe(true);
    expect(s.risks).toEqual([]);
  });
  it('parses Sourcify v2 sources', () => {
    expect(parseSourcify({ sources: { 'A.sol': { content: 'contract A {}' }, 'B.sol': { content: '' } } })).toEqual([{ path: 'A.sol', content: 'contract A {}' }]);
    expect(parseSourcify({ customCode: 'not_found' })).toEqual([]);
  });
  it('merges providers worst-case', () => {
    const m = mergeSecurity([
      { source: 'GoPlus', data: { isHoneypot: false, sellTax: 3, ownerRenounced: true, openSource: true, lpLockedPct: 95 } },
      { source: 'honeypot.is', data: { isHoneypot: true, sellTax: 30, simulationOk: false, openSource: false } },
      { source: 'none', data: undefined },
    ]);
    expect(m.sources).toEqual(['GoPlus', 'honeypot.is']);
    expect(m.isHoneypot).toBe(true);
    expect(m.sellTax).toBe(30);
    expect(m.simulationOk).toBe(false);
    expect(m.openSource).toBe(false);
    expect(m.ownerRenounced).toBe(true);
    expect(m.lpLockedPct).toBe(95);
  });
  it('top10Share is undefined without holders', () => {
    expect(top10Share([])).toBeUndefined();
  });
});
