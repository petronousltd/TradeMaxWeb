import { describe, expect, it } from 'vitest';
import { emptySecurity, type Candle, type Security, type TokenPair } from '../src/coin/parsers';
import { ema, holdScore, momentumScore, pathFromChanges, rsi, safetyScore, screenLabel, shortlists, socialScore, technicals, type Scored } from '../src/coin/scoring';

const NOW = Date.UTC(2026, 11, 13);
const pair = (o: Partial<TokenPair> = {}): TokenPair => ({
  chainId: 'ethereum',
  dexId: 'uniswap',
  pairAddress: '0xpair',
  address: '0xtoken',
  name: 'Token',
  symbol: 'TKN',
  quoteSymbol: 'WETH',
  priceUsd: 1,
  liquidityUsd: 500_000,
  fdv: 5_000_000,
  mcap: 5_000_000,
  vol: { m5: 5_000, h1: 60_000, h6: 300_000, h24: 1_200_000 },
  chg: { m5: 1, h1: 4, h6: 12, h24: 30 },
  buys: { m5: 20, h1: 300, h6: 1500, h24: 5000 },
  sells: { m5: 10, h1: 150, h6: 1000, h24: 3500 },
  createdAt: NOW - 40 * 86_400_000,
  websites: ['https://t.io'],
  socials: [
    { type: 'twitter', url: 'https://x.com/t' },
    { type: 'telegram', url: 'https://t.me/t' },
  ],
  boosts: 0,
  source: 'dexscreener',
  ...o,
});
const clean = (o: Partial<Security> = {}): Security => ({
  ...emptySecurity(),
  sources: ['GoPlus', 'honeypot.is'],
  isHoneypot: false,
  simulationOk: true,
  buyTax: 0,
  sellTax: 0,
  openSource: true,
  ownerRenounced: true,
  mintable: false,
  blacklist: false,
  lpLockedPct: 99,
  top10Pct: 15,
  holderCount: 5000,
  ...o,
});

describe('safety gates', () => {
  it('a clean token is safe', () => {
    const r = safetyScore({ pair: pair(), sec: clean(), evm: true });
    expect(r.gates).toEqual([]);
    expect(r.verdict).toBe('safe');
    expect(r.score).toBeGreaterThanOrEqual(90);
  });
  it('honeypot → honeypot verdict, score capped', () => {
    const r = safetyScore({ pair: pair(), sec: clean({ isHoneypot: true }), evm: true });
    expect(r.verdict).toBe('honeypot');
    expect(r.score).toBeLessThanOrEqual(20);
  });
  it('sell tax above 20% is a hard fail; 20% exactly is not', () => {
    expect(safetyScore({ pair: pair(), sec: clean({ sellTax: 21 }), evm: true }).verdict).toBe('danger');
    expect(safetyScore({ pair: pair(), sec: clean({ sellTax: 20 }), evm: true }).gates).toEqual([]);
  });
  it('failed simulation and cannot-sell are hard fails', () => {
    expect(safetyScore({ pair: pair(), sec: clean({ simulationOk: false }) }).gates[0]).toMatch(/simulation/);
    expect(safetyScore({ pair: pair(), sec: clean({ cannotSell: true }) }).verdict).toBe('danger');
  });
  it('mint / blacklist only fail while the owner is in control', () => {
    expect(safetyScore({ pair: pair(), sec: clean({ mintable: true, ownerRenounced: false }) }).verdict).toBe('danger');
    expect(safetyScore({ pair: pair(), sec: clean({ blacklist: true, ownerRenounced: false }) }).verdict).toBe('danger');
    expect(safetyScore({ pair: pair(), sec: clean({ blacklist: true, ownerRenounced: true }) }).gates).toEqual([]);
  });
  it('freeze authority and balance edits always fail', () => {
    expect(safetyScore({ pair: pair({ chainId: 'solana' }), sec: clean({ freezeAuthority: true }) }).verdict).toBe('danger');
    expect(safetyScore({ pair: pair(), sec: clean({ ownerChangeBalance: true }) }).verdict).toBe('danger');
  });
  it('no data → unknown, never safe', () => {
    const r = safetyScore({ pair: pair() });
    expect(r.verdict).toBe('unknown');
    expect(r.score).toBeLessThanOrEqual(50);
  });
  it('soft risks lower the score with reasons', () => {
    const r = safetyScore({ pair: pair({ liquidityUsd: 8000 }), sec: clean({ lpLockedPct: 10, top10Pct: 70, openSource: false, proxy: true }), evm: true });
    expect(r.gates).toEqual([]);
    expect(r.verdict).toBe('danger');
    for (const l of ['LP mostly unlocked', 'Concentrated holders', 'Not verified', 'Upgradeable proxy', 'Thin liquidity']) expect(r.parts.map((p) => p.label)).toContain(l);
  });
  it('risky code findings count', () => {
    const base = safetyScore({ pair: pair(), sec: clean() }).score;
    const withCode = safetyScore({ pair: pair(), sec: clean(), code: { files: 1, scannedFiles: 1, lines: 10, findings: [], counts: { high: 2, medium: 1, low: 0, info: 0 } } }).score;
    expect(base - withCode).toBe(19);
  });
});

describe('technicals', () => {
  const candles = (f: (i: number) => number, n = 80): Candle[] => Array.from({ length: n }, (_, i) => ({ t: i * 3600_000, o: f(i - 1), h: f(i) * 1.01, l: f(i) * 0.99, c: f(i), v: 100 }));
  it('ema and rsi', () => {
    expect(ema([1, 1, 1], 5)).toEqual([1, 1, 1]);
    expect(rsi(Array.from({ length: 30 }, (_, i) => i + 1))).toBe(100);
    expect(rsi([1, 2])).toBe(50);
    const down = rsi(Array.from({ length: 30 }, (_, i) => 100 - i));
    expect(down).toBe(0);
  });
  it('uptrend vs downtrend', () => {
    const up = technicals(candles((i) => 1 + i * 0.02))!;
    expect(up.trend).toBe('up');
    expect(up.retPct).toBeGreaterThan(100);
    const dn = technicals(candles((i) => 3 - i * 0.02))!;
    expect(dn.trend).toBe('down');
    expect(dn.ddPct).toBeGreaterThan(40);
    expect(technicals(candles((i) => i, 3))).toBeUndefined();
  });
  it('sparkline path from window changes', () => {
    const p = pathFromChanges({ priceUsd: 2, chg: { m5: 0, h1: 0, h6: 100, h24: 100 } });
    expect(p).toEqual([1, 1, 2, 2, 2]);
    expect(pathFromChanges({ priceUsd: 0, chg: { m5: 0, h1: 0, h6: 0, h24: 0 } })).toEqual([]);
  });
});

describe('momentum, social, hold and shortlists', () => {
  it('strong flow scores higher than a fading one', () => {
    const strong = momentumScore(pair());
    const weak = momentumScore(pair({ chg: { m5: -2, h1: -8, h6: -20, h24: -40 }, buys: { m5: 2, h1: 50, h6: 300, h24: 1000 }, sells: { m5: 10, h1: 200, h6: 900, h24: 3000 } }));
    expect(strong.score).toBeGreaterThan(weak.score + 20);
    expect(strong.parts.map((p) => p.label)).toEqual(['Turnover', 'Buy pressure', 'Price trend', 'Liquidity depth', 'Activity']);
  });
  it('social presence', () => {
    const s = socialScore(pair(), NOW);
    expect(s.score).toBe(90);
    expect(socialScore(pair({ websites: [], socials: [], createdAt: 0 }), NOW).score).toBe(0);
  });
  it('shortlists only keep safe tokens', () => {
    const mk = (o: Partial<TokenPair>, sec: Security): Scored => {
      const p = pair(o);
      const safety = safetyScore({ pair: p, sec, evm: true });
      const social = socialScore(p, NOW);
      return { pair: p, safety, momentum: momentumScore(p), social, hold: holdScore(p, safety, social, sec, undefined, NOW) };
    };
    const good = mk({ address: '0x1' }, clean());
    const hp = mk({ address: '0x2' }, clean({ isHoneypot: true }));
    const young = mk({ address: '0x3', createdAt: NOW - 3600_000 }, clean());
    const l = shortlists([good, hp, young], { now: NOW });
    expect(l.trade).toContain(good);
    expect(l.trade).not.toContain(hp);
    expect(l.hold).toContain(good);
    expect(l.hold).not.toContain(young);
    expect(screenLabel(hp, l)).toBe('Avoid');
    expect(screenLabel(good, l)).toBe('Trade + hold');
  });
});
