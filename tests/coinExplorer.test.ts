import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearCache, setFetch } from '../src/coin/api';
import {
  btcLookup,
  buildFlags,
  decodeAbiString,
  detectInput,
  esResult,
  matchSelectors,
  pageUrl,
  parseBsHolders,
  parseBtcAddress,
  parseBtcTx,
  parseEsCreation,
  parseEsSource,
  parseEsTxs,
  parseSolAccount,
  parseTronContract,
  reportLinks,
  RISKY_SELECTORS,
  scanBytecode,
  scanExplorer,
  scanSolana,
  scanTron,
  splitSourceCode,
  wordToAddress,
} from '../src/coin/explorers';
import { renderExplorerReport } from '../src/ui/coinExplorerMount';

const TOKEN = '0x1111111111111111111111111111111111111111';
const DEPLOYER = '0x2222222222222222222222222222222222222222';
const OWNER = '0x3333333333333333333333333333333333333333';
const word = (a: string) => '0x' + a.replace(/^0x/, '').padStart(64, '0');
// PUSH4 mint, PUSH4 setSellFee, PUSH2 0xffff (data, not an opcode), CBOR metadata tail full of 0xff.
const CODE = '0x6340c10f19' + '638b4cee08' + '61ffff' + '5b00' + 'a2' + 'ff'.repeat(50) + '0033';

describe('explorer parsers', () => {
  it('detects input kinds and explorer links', () => {
    expect(detectInput(TOKEN)).toMatchObject({ kind: 'evm', value: TOKEN });
    expect(detectInput(`https://bscscan.com/token/${TOKEN}#code`)).toMatchObject({ kind: 'evm', chainHint: 'bsc' });
    expect(detectInput(`https://optimistic.etherscan.io/address/${TOKEN}`).chainHint).toBe('optimism');
    expect(detectInput('0x' + 'a'.repeat(64)).kind).toBe('evm-tx');
    expect(detectInput('a'.repeat(64)).kind).toBe('btc-tx');
    expect(detectInput('bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh').kind).toBe('btc');
    expect(detectInput('1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa').kind).toBe('btc');
    expect(detectInput('TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t').kind).toBe('tron');
    expect(detectInput('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v').kind).toBe('solana');
    expect(detectInput('https://tronscan.org/#/contract/TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t').kind).toBe('tron');
    expect(detectInput('hello').kind).toBe('unknown');
  });
  it('builds explorer page URLs per chain', () => {
    expect(pageUrl('ethereum', 'code', TOKEN)).toBe(`https://etherscan.io/address/${TOKEN}#code`);
    expect(pageUrl('bsc', 'token', TOKEN)).toBe(`https://bscscan.com/token/${TOKEN}`);
    expect(pageUrl('base', 'tx', '0xab')).toBe('https://basescan.org/tx/0xab');
    expect(pageUrl('avalanche', 'address', TOKEN)).toBe(`https://snowtrace.io/address/${TOKEN}`);
    expect(pageUrl('solana', 'address', 'Mint')).toBe('https://solscan.io/account/Mint');
    expect(pageUrl('tron', 'code', 'Tx')).toBe('https://tronscan.org/#/contract/Tx/code');
    expect(pageUrl('bitcoin', 'tx', 'ab')).toBe('https://mempool.space/tx/ab');
  });
  it('splits Etherscan source formats', () => {
    expect(splitSourceCode('contract A {}', 'A')).toEqual([{ path: 'A.sol', content: 'contract A {}' }]);
    const std = '{' + JSON.stringify({ language: 'Solidity', sources: { 'src/A.sol': { content: 'a' }, 'src/B.sol': { content: 'b' } } }) + '}';
    expect(splitSourceCode(std).map((f) => f.path)).toEqual(['src/A.sol', 'src/B.sol']);
    expect(splitSourceCode(JSON.stringify({ 'X.sol': { content: 'x' } }))).toEqual([{ path: 'X.sol', content: 'x' }]);
    expect(splitSourceCode('')).toEqual([]);
  });
  it('parses getsourcecode (Etherscan and Blockscout shapes)', () => {
    const es = parseEsSource({ status: '1', message: 'OK', result: [{ SourceCode: 'contract T {}', ContractName: 'T', CompilerVersion: 'v0.8.20', OptimizationUsed: '1', Runs: '200', LicenseType: 'MIT', Proxy: '1', Implementation: OWNER }] }, 'Etherscan');
    expect(es).toMatchObject({ verified: true, name: 'T', compiler: 'v0.8.20', optimization: 'on (200 runs)', license: 'MIT', proxy: true, implementation: OWNER });
    const bs = parseEsSource({ message: 'OK', result: [{ SourceCode: 'a', ContractName: 'P', IsProxy: 'false', AdditionalSources: [{ Filename: 'lib.sol', SourceCode: 'b' }], CompilerSettings: { optimizer: { enabled: false } } }] }, 'Blockscout');
    expect(bs.sources).toHaveLength(2);
    expect(bs.optimization).toBe('off');
    expect(bs.proxy).toBe(false);
    expect(parseEsSource({ status: '1', result: [{ SourceCode: '', ABI: 'Contract source code not verified' }] }, 'Etherscan').verified).toBe(false);
  });
  it('raises Etherscan error texts and accepts empty lists', () => {
    expect(() => esResult({ status: '0', message: 'NOTOK', result: 'Missing/Invalid API Key' })).toThrow(/API Key/);
    expect(esResult({ status: '0', message: 'No transactions found', result: [] })).toEqual([]);
  });
  it('parses creation and wallet txs (deployments)', () => {
    expect(parseEsCreation({ status: '1', result: [{ contractCreator: DEPLOYER, txHash: '0xabc', timestamp: '1700000000' }] })).toEqual({ creator: DEPLOYER, txHash: '0xabc', at: 1_700_000_000_000, block: undefined });
    const txs = parseEsTxs({ status: '1', result: [{ hash: '0x1', timeStamp: '100', from: DEPLOYER, to: '', contractAddress: TOKEN, isError: '0' }, { hash: '0x2', timeStamp: '200', from: DEPLOYER, to: OWNER, contractAddress: '' }] });
    expect(txs[0].created).toBe(TOKEN);
    expect(txs[1].created).toBeUndefined();
  });
  it('parses Blockscout holders with share of supply', () => {
    const h = parseBsHolders({ items: [{ address: { hash: OWNER, is_contract: true, metadata: { tags: [{ name: 'Uniswap V2' }] } }, value: '250000000000000000000' }] }, 18, 1000);
    expect(h[0]).toMatchObject({ address: OWNER, amount: 250, pct: 25, label: 'Uniswap V2', isContract: true });
  });
  it('scans bytecode opcodes, skipping push data and metadata', () => {
    const b = scanBytecode(CODE);
    expect(b.selectors.has('40c10f19')).toBe(true);
    expect(b.selectors.has('8b4cee08')).toBe(true);
    expect(b.selfdestruct).toBe(false);
    expect(b.delegatecall).toBe(false);
    expect(scanBytecode('0x5bf4ff').selfdestruct).toBe(true);
    const clone = scanBytecode('0x363d3d373d3d3d363d73' + OWNER.slice(2) + '5af43d82803e903d91602b57fd5bf3');
    expect(clone.minimalProxyTo).toBe(OWNER);
    const hits = matchSelectors(b.selectors).filter((s) => s.found);
    expect(hits.map((s) => s.sig)).toEqual(['mint(address,uint256)', 'setSellFee(uint256)']);
    expect(new Set(RISKY_SELECTORS.map((s) => s.sel)).size).toBe(RISKY_SELECTORS.length);
  });
  it('decodes ABI words and strings', () => {
    expect(wordToAddress(word(OWNER))).toBe(OWNER);
    expect(wordToAddress('0x')).toBeUndefined();
    const s = '0x' + (32).toString(16).padStart(64, '0') + (4).toString(16).padStart(64, '0') + Buffer.from('PEPE').toString('hex').padEnd(64, '0');
    expect(decodeAbiString(s)).toBe('PEPE');
    expect(decodeAbiString('0x' + Buffer.from('MKR').toString('hex').padEnd(64, '0'))).toBe('MKR');
  });
  it('parses a Solana Token-2022 mint with risky extensions', () => {
    const a = parseSolAccount({ result: { value: { owner: 'TokenzQd', lamports: 1, data: { program: 'spl-token-2022', parsed: { type: 'mint', info: { decimals: 6, supply: '1000000000', mintAuthority: null, freezeAuthority: 'Frz', extensions: [{ extension: 'transferFeeConfig', state: { newerTransferFee: { transferFeeBasisPoints: 500 } } }, { extension: 'permanentDelegate', state: { delegate: 'Del' } }, { extension: 'tokenMetadata', state: { name: 'Cat', symbol: 'CAT', updateAuthority: 'Upd' } }] } } } } } });
    expect(a).toMatchObject({ kind: 'mint', token2022: true, mintAuthority: null, freezeAuthority: 'Frz', supply: 1000, metaSymbol: 'CAT' });
    expect(a.extensions.map((e) => [e.name, e.detail, e.risky])).toEqual([
      ['transferFeeConfig', '5.00%', true],
      ['permanentDelegate', 'Del', true],
    ]);
    expect(parseSolAccount({ result: { value: null } }).exists).toBe(false);
  });
  it('parses TronScan contract method selectors', () => {
    const t = parseTronContract({ data: [{ address: 'T1', verify_status: 2, is_proxy: false, name: 'X', creator: { address: 'TC', txHash: 'h' }, date_created: 5, methodMap: { cc872b66: 'issue(uint256)', a9059cbb: 'transfer(address,uint256)' }, redTag: 'Scam' }] })!;
    expect(t).toMatchObject({ verified: true, creator: 'TC', createdAt: 5 });
    expect(matchSelectors(t.selectors).filter((s) => s.found).map((s) => s.sig)).toEqual(['issue(uint256)']);
    expect(t.tags).toContain('⚠ Scam');
  });
  it('parses Esplora address and tx', () => {
    const a = parseBtcAddress({ address: 'bc1x', chain_stats: { funded_txo_count: 3, funded_txo_sum: 300_000_000, spent_txo_count: 1, spent_txo_sum: 100_000_000, tx_count: 4 }, mempool_stats: { funded_txo_sum: 5000, spent_txo_sum: 0, tx_count: 1 } })!;
    expect(a).toMatchObject({ balance: 2, pending: 0.00005, txCount: 4, utxos: 2 });
    const t = parseBtcTx({ txid: 'ab', fee: 1000, weight: 800, status: { confirmed: true, block_time: 10, block_height: 5 }, vin: [{ prevout: { scriptpubkey_address: 'bc1x', value: 50_000 } }], vout: [{ scriptpubkey_address: 'bc1y', value: 49_000 }] }, 'bc1x')!;
    expect(t).toMatchObject({ confirmed: true, at: 10_000, vsize: 200, feeRate: 5, delta: -0.0005, inputs: 1, outputs: 1 });
  });
});

// ── End-to-end with a mocked network ───────────────────────────────────────

type Route = (url: string, body: Record<string, unknown> | undefined) => unknown;
function mock(route: Route): string[] {
  const calls: string[] = [];
  setFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    calls.push(body ? `${url} ${String(body.method)}` : url);
    const data = route(url, body);
    if (data === undefined) return new Response('{"message":"not found"}', { status: 404 });
    return new Response(JSON.stringify(data), { status: 200 });
  }) as typeof fetch);
  return calls;
}
const rpcOk = (result: unknown) => ({ jsonrpc: '2.0', id: 1, result });

describe('explorer scans (mocked network)', () => {
  beforeEach(() => clearCache());
  afterEach(() => setFetch((...a) => fetch(...a)));

  it('scans an unverified EVM token: bytecode selectors, owner, deployer, holders', async () => {
    const now = Math.floor(Date.now() / 1000);
    const calls = mock((url, body) => {
      if (body) {
        const m = String(body.method);
        const p = body.params as unknown[];
        if (m === 'eth_getCode') return rpcOk(String(p[0]).toLowerCase() === TOKEN ? CODE : '0x');
        if (m === 'eth_getStorageAt') return rpcOk(word('0x0'));
        if (m === 'eth_call') return rpcOk((p[0] as { data: string }).data === '0x8da5cb5b' ? word(OWNER) : '0x');
        if (m === 'eth_getTransactionCount') return rpcOk('0x2a');
        if (m === 'eth_getBalance') return rpcOk('0xde0b6b3a7640000');
        if (m === 'eth_getTransactionByHash') return rpcOk({ blockNumber: '0x10' });
        if (m === 'eth_getBlockByNumber') return rpcOk({ timestamp: '0x' + (now - 3600).toString(16) });
        return rpcOk(null);
      }
      if (url.includes('/api/v2/addresses/')) return { hash: TOKEN, is_contract: true, is_verified: false, creator_address_hash: DEPLOYER, creation_transaction_hash: '0xc0', implementations: [], token: { name: 'Rug', symbol: 'RUG', decimals: '18', total_supply: '1000000000000000000000', holders_count: '12' } };
      if (url.includes('/api/v2/tokens/') && url.endsWith('/holders')) return { items: [{ address: { hash: DEPLOYER }, value: '900000000000000000000' }] };
      if (url.includes('/api/v2/tokens/')) return { name: 'Rug', symbol: 'RUG', decimals: '18', total_supply: '1000000000000000000000', holders_count: '12' };
      if (url.includes('action=getsourcecode')) return { message: 'OK', result: [{ SourceCode: '', ABI: 'Contract source code not verified' }] };
      if (url.includes('action=getcontractcreation')) return { message: 'OK', result: [{ contractCreator: DEPLOYER, txHash: '0xc0' }] };
      if (url.includes('action=txlist')) return { message: 'OK', result: Array.from({ length: 12 }, (_, i) => ({ hash: `0x${i}`, timeStamp: String(now - 7200 + i), from: DEPLOYER, to: '', contractAddress: '0x' + String(i + 1).padStart(40, '4'), isError: '0' })) };
      if (url.includes('action=tokentx')) return { message: 'OK', result: [{ hash: '0xt', timeStamp: String(now), from: DEPLOYER, to: OWNER, value: '5000000000000000000', tokenDecimal: '18', tokenSymbol: 'RUG' }] };
      if (url.includes('sourcify.dev')) return undefined;
      return undefined;
    });
    const r = await scanExplorer(TOKEN, { chainId: 'ethereum' });
    expect(calls.some((c) => c.includes('etherscan.io'))).toBe(false); // keyless
    expect(r.chainId).toBe('ethereum');
    expect(r.isContract).toBe(true);
    expect(r.contract?.verified).toBe(false);
    expect(r.owner).toEqual({ address: OWNER, renounced: false, via: 'owner()' });
    expect(r.creation?.creator).toBe(DEPLOYER);
    expect(r.creation?.at).toBeGreaterThan(0);
    expect(r.deployer?.deploys).toHaveLength(12);
    expect(r.deployer?.nonce).toBe(42);
    expect(r.deployer?.balance).toBeCloseTo(1);
    expect(r.token).toMatchObject({ symbol: 'RUG', holders: 12, totalSupply: 1000 });
    expect(r.holders[0].pct).toBeCloseTo(90);
    expect(r.transfers[0].amount).toBe(5);
    expect(r.bytecode?.selectors.filter((s) => s.found).map((s) => s.group)).toEqual(['Mint', 'Fees']);
    const texts = r.flags.map((f) => `${f.level}:${f.text}`);
    expect(texts).toEqual(
      expect.arrayContaining([
        'high:Source code NOT verified.',
        'high:Bytecode has owner powers: Mint.',
        'high:Deployer created 12 contracts.',
        'medium:Has an active owner.',
        'medium:Only 12 holders.',
        'high:Top 10 holders own 90%.',
      ]),
    );
    expect(r.flags[0].level).toBe('high');
    expect(reportLinks(r).map((l) => l.label)).toEqual(expect.arrayContaining(['Etherscan', 'Etherscan code', 'Blockscout', 'Sourcify']));
    const html = renderExplorerReport(r);
    expect(html).toContain('Bytecode check');
    expect(html).toContain('setSellFee(uint256)');
    expect(html).toContain('Deployer');
    expect(html).not.toContain('<script');
    expect(renderExplorerReport(r, 'deployer')).toContain('Contracts deployed');
  });

  it('uses the Etherscan key first and scans verified source', async () => {
    const calls = mock((url, body) => {
      if (body) {
        const m = String(body.method);
        if (m === 'eth_getCode') return rpcOk(CODE);
        if (m === 'eth_call') return rpcOk(word('0x000000000000000000000000000000000000dead'));
        return rpcOk(word('0x0'));
      }
      if (url.includes('api.etherscan.io') && url.includes('getsourcecode')) return { status: '1', message: 'OK', result: [{ SourceCode: 'contract T { function setSellFee(uint256 f) external onlyOwner { sellFee = f; } }', ContractName: 'T', CompilerVersion: 'v0.8.20' }] };
      if (url.includes('api.etherscan.io')) return { status: '0', message: 'NOTOK', result: 'Free API access is not supported for this chain' };
      return undefined;
    });
    const r = await scanExplorer(TOKEN, { chainId: 'bsc', etherscanKey: 'test-key' });
    expect(calls.some((c) => c.includes('api.etherscan.io') && c.includes('chainid=56'))).toBe(true);
    expect(r.contract).toMatchObject({ verified: true, source: 'Etherscan', name: 'T' });
    expect(r.owner?.renounced).toBe(true);
    expect(r.code).toBeDefined();
    expect(r.errors.Creation).toMatch(/Free API access/);
    expect(r.flags.find((f) => f.text.startsWith('Ownership renounced'))?.level).toBe('ok');
    expect(r.flags.find((f) => f.text.startsWith('Bytecode has owner powers'))?.level).toBe('medium'); // renounced → downgraded
  });

  it('auto-detects the EVM chain from bytecode', async () => {
    mock((url, body) => {
      if (body && body.method === 'eth_getCode') return rpcOk(url.includes('base-rpc') ? CODE : '0x');
      if (body) return rpcOk('0x');
      return undefined;
    });
    const r = await scanExplorer(TOKEN, { lite: true });
    expect(r.chainId).toBe('base');
  });

  it('scans a Solana mint and flags live authorities', async () => {
    mock((_url, body) => {
      if (body?.method === 'getAccountInfo') return rpcOk({ value: { owner: 'Tokenkeg', lamports: 1, data: { program: 'spl-token', parsed: { type: 'mint', info: { decimals: 0, supply: '100', mintAuthority: 'MintAuth', freezeAuthority: null } } } } });
      if (body?.method === 'getTokenLargestAccounts') return rpcOk({ value: [{ address: 'Acc1', uiAmount: 60 }] });
      if (body?.method === 'getSignaturesForAddress') return rpcOk([{ signature: 'sig1', blockTime: 1, err: null }]);
      return undefined;
    });
    const r = await scanSolana('So1anaMint1111111111111111111111111111111');
    expect(r.solana?.mintAuthority).toBe('MintAuth');
    expect(r.holders[0].pct).toBe(60);
    expect(r.flags.map((f) => f.text)).toEqual(expect.arrayContaining(['Mint authority is active.', 'Freeze authority revoked.', 'Top 10 holders own 60%.']));
    expect(renderExplorerReport(r)).toContain('Authorities');
  });

  it('scans a Tron contract via TronScan', async () => {
    mock((url) => {
      if (url.includes('/contract?')) return { data: [{ address: 'TR7', verify_status: 2, name: 'Tether', creator: { address: 'TC', txHash: 'h' }, date_created: 1, methodMap: { '0ecb93c0': 'addBlackList(address)' } }] };
      if (url.includes('/token_trc20?')) return { trc20_tokens: [{ name: 'Tether USD', symbol: 'USDT', decimals: 6, total_supply_with_decimals: '1000000', holders_count: 99 }] };
      return undefined;
    });
    const r = await scanTron('TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t');
    expect(r.token).toMatchObject({ symbol: 'USDT', holders: 99, totalSupply: 1 });
    expect(r.flags.map((f) => f.text)).toContain('Bytecode has owner powers: Blacklist.');
  });

  it('looks up a Bitcoin address, falling back to blockstream.info', async () => {
    const calls = mock((url) => {
      if (url.startsWith('https://mempool.space')) return undefined; // 404 → fallback
      if (url.endsWith('/txs')) return [{ txid: 'ab', fee: 500, weight: 400, status: { confirmed: true, block_time: 5 }, vin: [], vout: [{ scriptpubkey_address: 'bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh', value: 100_000 }] }];
      return { address: 'bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh', chain_stats: { funded_txo_sum: 100_000, spent_txo_sum: 0, tx_count: 1, funded_txo_count: 1, spent_txo_count: 0 }, mempool_stats: {} };
    });
    const r = await btcLookup('bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh');
    expect(calls.some((c) => c.startsWith('https://blockstream.info'))).toBe(true);
    expect(r.btc?.address?.balance).toBeCloseTo(0.001);
    expect(r.btc?.txs[0].delta).toBeCloseTo(0.001);
    expect(renderExplorerReport(r, 'btc')).toContain('Latest 1 transactions');
  });

  it('explains non-address input', async () => {
    const r = await scanExplorer('not an address');
    expect(r.flags[0].level).toBe('info');
    expect(buildFlags(r)).toEqual([]);
  });
});
