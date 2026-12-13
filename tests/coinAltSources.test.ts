import { describe, expect, it } from 'vitest';
import { birdeyeUrl, dexguruUrl, poocoinUrl } from '../src/coin/chains';
import { bitqueryTradersQuery, parseBirdeyeOverview, parseBirdeyeSecurity, parseBitqueryTraders } from '../src/coin/parsers';

describe('DEXTools alternatives', () => {
  it('builds Birdeye, DexGuru and PooCoin links', () => {
    expect(birdeyeUrl('solana', 'Mint')).toBe('https://birdeye.so/solana/token/Mint');
    expect(dexguruUrl('ethereum', '0xa')).toBe('https://dex.guru/token/eth/0xa');
    expect(poocoinUrl('bsc', '0xb')).toBe('https://poocoin.app/tokens/0xb');
    expect(poocoinUrl('ethereum', '0xb')).toBeUndefined();
    expect(dexguruUrl('solana', 'x')).toBeUndefined();
  });
  it('parses Birdeye Solana security', () => {
    const s = parseBirdeyeSecurity({ success: true, data: { freezeable: null, freezeAuthority: null, mutableMetadata: true, top10HolderPercent: 0.31, top10UserPercent: 0.22, creatorPercentage: 0.01, nonTransferable: false, transferFeeEnable: null, isToken2022: false, fakeToken: null } })!;
    expect(s.freezeAuthority).toBe(false);
    expect(s.metadataMutable).toBe(true);
    expect(s.top10Pct).toBeCloseTo(22);
    expect(s.creatorPct).toBeCloseTo(1);
    expect(s.cannotSell).toBe(false);
    expect(s.risks).toEqual([]);
    expect(parseBirdeyeSecurity({ success: false, message: 'Unauthorized' })).toBeUndefined();
  });
  it('parses Birdeye EVM security as GoPlus-style flags', () => {
    const s = parseBirdeyeSecurity({ success: true, data: { is_honeypot: '1', sell_tax: '0.5', is_open_source: '1' } })!;
    expect(s.isHoneypot).toBe(true);
    expect(s.sellTax).toBeCloseTo(50);
  });
  it('parses Birdeye overview', () => {
    expect(parseBirdeyeOverview({ data: { holder: 1200, uniqueWallet24h: 300, trade24h: 4500 } })).toEqual({ holders: 1200, wallets24h: 300, trades24h: 4500 });
  });
  it('Bitquery query and response', () => {
    const q = bitqueryTradersQuery('eth', '0xabc', '2026-12-12T00:00:00Z');
    expect(q.query).toContain('EVM(network: eth, dataset: combined)');
    expect(q.variables).toEqual({ token: '0xabc', since: '2026-12-12T00:00:00Z' });
    expect(bitqueryTradersQuery('solana', 'M', 's').query).toContain('MintAddress');
    expect(bitqueryTradersQuery('eth}{evil', 'x', 's').query).toContain('EVM(network: ethevil, dataset');
    expect(parseBitqueryTraders({ data: { EVM: { DEXTradeByTokens: [{ trades: '120', buyers: '40', sellers: '35' }] } } })).toEqual({ trades: 120, buyers: 40, sellers: 35 });
    expect(parseBitqueryTraders({ errors: [{ message: 'x' }] })).toBeUndefined();
  });
});
