import { afterEach, describe, expect, it } from 'vitest';
import { clearCache, setFetch, type DeepScan } from '../src/coin/api';
import type { Finding } from '../src/coin/contractScan';
import type { ExplorerReport, SelectorHit } from '../src/coin/explorers';
import type { Security, TokenPair } from '../src/coin/parsers';
import * as A from '../src/coin/scamAutopsy';

afterEach(() => {
  setFetch((...a) => fetch(...a));
  clearCache();
});

// ── Factories ────────────────────────────────────────────────────────────────

const report = (over: Partial<ExplorerReport> = {}): ExplorerReport => ({
  input: '0x' + 'cc'.repeat(20),
  kind: 'evm',
  chainId: 'ethereum',
  address: '0x' + 'cc'.repeat(20),
  at: Date.now(),
  isContract: true,
  holders: [],
  transfers: [],
  alsoOn: [],
  flags: [],
  answered: ['RPC', 'Blockscout'],
  errors: {},
  ...over,
});
const finding = (over: Partial<Finding> = {}): Finding => ({ id: 'blacklist', title: 'Blacklist / bot list', severity: 'high', why: 'x', file: 'src/Token.sol', line: 42, excerpt: 'mapping(address=>bool) _bots;', ...over });
const sec = (over: Partial<Security> = {}): Security => ({ sources: ['GoPlus', 'honeypot.is'], topHolders: [], lpHolders: [], inCex: [], risks: [], notes: [], ...over });
const pair = (over: Partial<TokenPair> = {}): TokenPair => ({
  chainId: 'ethereum',
  dexId: 'uniswap',
  pairAddress: '0x' + 'pp'.replace(/p/g, 'a').repeat(1) + 'a'.repeat(38),
  address: '0x' + 'cc'.repeat(20),
  name: 'Rug',
  symbol: 'RUG',
  quoteSymbol: 'WETH',
  priceUsd: 0.001,
  liquidityUsd: 25000,
  fdv: 1e6,
  mcap: 1e6,
  vol: { m5: 0, h1: 0, h6: 0, h24: 50000 },
  chg: { m5: 0, h1: 0, h6: 0, h24: 0 },
  buys: { m5: 0, h1: 0, h6: 0, h24: 300 },
  sells: { m5: 0, h1: 0, h6: 0, h24: 2 },
  createdAt: Date.now() - 86_400_000,
  websites: [],
  socials: [],
  boosts: 0,
  source: 'dexscreener',
  ...over,
});
const scan = (security: Security): DeepScan => ({ key: 'ethereum:x', at: Date.now(), security, errors: {}, covered: [], answered: security.sources });

// ── Buyer-term mechanisms ─────────────────────────────────────────────────────

describe('explainFinding', () => {
  it('turns a blacklist finding into a buyer-facing warning with the source location', () => {
    const m = A.explainFinding(finding());
    expect(m.level).toBe('high');
    expect(m.title.toLowerCase()).toContain('block');
    expect(m.source).toContain('Token.sol:42');
  });
  it('explains an uncapped fee setter as a 100% sell tax', () => {
    expect(A.explainFinding(finding({ id: 'feeSetterUncapped' })).title).toMatch(/100%|no cap/i);
  });
});

describe('explainSelector', () => {
  it('maps a Mint selector to a mint warning', () => {
    const hit: SelectorHit = { sel: '40c10f19', sig: 'mint(address,uint256)', group: 'Mint', severity: 'high', why: 'x', found: true };
    const m = A.explainSelector(hit);
    expect(m.title.toLowerCase()).toContain('mint');
    expect(m.source).toContain('40c10f19');
  });
});

describe('explainSecurity', () => {
  it('reports a honeypot and a high sell tax', () => {
    const ms = A.explainSecurity(sec({ isHoneypot: true, sellTax: 99 }));
    expect(ms.some((m) => /honeypot/i.test(m.title))).toBe(true);
    expect(ms.some((m) => /sell tax/i.test(m.title))).toBe(true);
  });
});

describe('buyerMechanisms', () => {
  it('prefers source findings and sorts worst first, de-duplicating', () => {
    const r = report({ code: { files: 1, scannedFiles: 1, lines: 10, findings: [finding({ id: 'pause', severity: 'medium', title: 'Pause' }), finding()], counts: { high: 1, medium: 1, low: 0, info: 0 } }, contract: { verified: true, sources: [], source: 'Etherscan' } });
    const ms = A.buyerMechanisms(r, scan(sec({ isHoneypot: true })));
    expect(ms[0].level).toBe('high');
    const titles = ms.map((m) => m.title);
    expect(new Set(titles).size).toBe(titles.length);
  });
  it('uses bytecode selectors only when source is unverified', () => {
    const selectors: SelectorHit[] = [{ sel: '40c10f19', sig: 'mint(address,uint256)', group: 'Mint', severity: 'high', why: 'x', found: true }];
    const verified = report({ contract: { verified: true, sources: [], source: 'Etherscan' }, bytecode: { size: 1, selectors, delegatecall: false, selfdestruct: false } });
    const unverified = report({ contract: { verified: false, sources: [], source: 'Etherscan' }, bytecode: { size: 1, selectors, delegatecall: false, selfdestruct: false } });
    expect(A.buyerMechanisms(verified, undefined).some((m) => /mint/i.test(m.title))).toBe(false);
    expect(A.buyerMechanisms(unverified, undefined).some((m) => /mint/i.test(m.title))).toBe(true);
  });
});

// ── Honeypot detection ─────────────────────────────────────────────────────────

describe('detectHoneypot', () => {
  it('flags a honeypot from the sell simulation', () => {
    const hp = A.detectHoneypot(report(), scan(sec({ isHoneypot: true })));
    expect(hp.detected).toBe(true);
    expect(hp.how).toMatch(/cannot sell/i);
  });
  it('ties a honeypot to a code finding line when there is no simulation', () => {
    const hp = A.detectHoneypot(report({ code: { files: 1, scannedFiles: 1, lines: 1, findings: [finding()], counts: { high: 1, medium: 0, low: 0, info: 0 } } }), undefined);
    expect(hp.detected).toBe(true);
    expect(hp.evidence).toContain('Token.sol:42');
  });
  it('is honest when nothing is detected', () => {
    const hp = A.detectHoneypot(report(), scan(sec()));
    expect(hp.detected).toBe(false);
    expect(hp.evidence).toMatch(/not a guarantee/i);
  });
});

// ── Trapped value ──────────────────────────────────────────────────────────────

describe('estimateTrapped', () => {
  it('labels the estimate and uses the 24h window when sells are near zero', () => {
    const t = A.estimateTrapped(pair(), scan(sec({ holderCount: 500 })), false);
    expect(t.liquidityUsd).toBe(25000);
    expect(t.holders).toBe(500);
    expect(t.estBuyerUsdStuck).toBeGreaterThan(0);
    expect(t.basis).toMatch(/estimate/i);
  });
  it('returns no estimate and explains when there is no pair', () => {
    const t = A.estimateTrapped(undefined, undefined, true);
    expect(t.estBuyerUsdStuck).toBeUndefined();
    expect(t.basis).toMatch(/no dexscreener/i);
  });
});

// ── Verdict + exports ────────────────────────────────────────────────────────

describe('buildVerdict', () => {
  it('calls a detected honeypot do-not-buy', () => {
    const v = A.buildVerdict(report(), { detected: true, how: 'cannot sell', evidence: 'x' }, []);
    expect(v.level).toBe('high');
    expect(v.headline).toMatch(/honeypot/i);
  });
  it('is informational when nothing is found', () => {
    const v = A.buildVerdict(report(), { detected: false, how: '', evidence: '' }, []);
    expect(v.level).toBe('info');
  });
});

function fullReport(): A.AutopsyReport {
  const r = report({ token: { name: 'Rug', symbol: 'RUG', source: 'Blockscout', holders: 500 }, deployer: { address: '0x' + 'de'.repeat(20), txLoaded: 100, cap: 500, deploys: [{ address: '0x' + '11'.repeat(20), at: Date.now(), hash: '0x' + 'a'.repeat(64) }], source: 'Etherscan' } });
  const mechanisms = A.buyerMechanisms(r, scan(sec({ isHoneypot: true })));
  const honeypot = A.detectHoneypot(r, scan(sec({ isHoneypot: true })));
  const trapped = A.estimateTrapped(pair(), scan(sec({ holderCount: 500 })), true);
  return {
    input: r.address,
    chainId: 'ethereum',
    address: r.address,
    at: Date.now(),
    report: r,
    scan: scan(sec({ isHoneypot: true })),
    pair: pair(),
    mechanisms,
    honeypot,
    trapped,
    deployer: { address: '0x' + 'de'.repeat(20), serial: false, otherTokens: [], note: 'one contract' },
    moneyTrail: [{ from: '0x' + 'de'.repeat(20), to: '0x722122df12d4e14e13ac3b6895a86e84145b6967', hash: '0x' + 'b'.repeat(64), label: 'Tornado Cash router', kind: 'mixer', at: Date.now() }],
    verdict: A.buildVerdict(r, honeypot, mechanisms),
    links: [{ label: 'Etherscan', url: 'https://etherscan.io/token/x' }],
    errors: {},
  };
}

describe('exports', () => {
  it('autopsyShareText reads as a handover report and names the honeypot', () => {
    const txt = A.autopsyShareText(fullReport());
    expect(txt).toMatch(/SCAM AUTOPSY/);
    expect(txt).toMatch(/HONEYPOT: YES/);
    expect(txt).toMatch(/Tornado Cash router/);
    expect(txt).toMatch(/never moves or hides funds/i);
  });
  it('autopsyCsv is valid rows with a header', () => {
    const csv = A.autopsyCsv(fullReport());
    const lines = csv.split('\r\n');
    expect(lines[0]).toBe('"section","level","title","detail","source"');
    expect(lines.some((l) => l.startsWith('"verdict"'))).toBe(true);
    expect(lines.some((l) => l.includes('mixer'))).toBe(true);
  });
});

// ── Observational outflow trace (mocked explorer) ──────────────────────────────

describe('traceOutflows', () => {
  it('labels a known mixer destination, read-only', async () => {
    const wallet = '0x' + 'de'.repeat(20);
    const tornado = '0x722122df12d4e14e13ac3b6895a86e84145b6967';
    setFetch((async (url: string) => {
      if (String(url).includes('action=txlist')) {
        return new Response(
          JSON.stringify({ status: '1', message: 'OK', result: [{ hash: '0x' + 'f'.repeat(64), timeStamp: String(Math.floor(Date.now() / 1000)), from: wallet, to: tornado, isError: '0', contractAddress: '' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch);
    const errors: Record<string, string> = {};
    const moves = await A.traceOutflows('ethereum', wallet, '', errors);
    expect(moves.length).toBe(1);
    expect(moves[0].kind).toBe('mixer');
    expect(moves[0].label).toMatch(/tornado/i);
  });
});
