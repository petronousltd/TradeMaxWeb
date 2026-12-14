import { afterEach, describe, expect, it } from 'vitest';
import { clearCache, setFetch } from '../src/coin/api';
import * as S from '../src/coin/swap';
import * as W from '../src/coin/wallet';

// ── Reference keccak256 (test-only, to verify the hard-coded selectors) ─────
const RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n, 0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an, 0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an, 0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
const ROT = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];
const M = (1n << 64n) - 1n;
const rotl = (x: bigint, n: number) => (n === 0 ? x : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & M);
function keccak256(msg: string): string {
  const bytes = [...new TextEncoder().encode(msg)];
  const rate = 136;
  bytes.push(0x01);
  while (bytes.length % rate) bytes.push(0);
  bytes[bytes.length - 1] |= 0x80;
  const s = new Array<bigint>(25).fill(0n);
  for (let off = 0; off < bytes.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let v = 0n;
      for (let b = 7; b >= 0; b--) v = (v << 8n) | BigInt(bytes[off + i * 8 + b]);
      s[i] ^= v;
    }
    for (let r = 0; r < 24; r++) {
      const C = [0, 1, 2, 3, 4].map((x) => s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20]);
      for (let x = 0; x < 5; x++) {
        const d = C[(x + 4) % 5] ^ rotl(C[(x + 1) % 5], 1);
        for (let y = 0; y < 25; y += 5) s[y + x] ^= d;
      }
      const B = new Array<bigint>(25).fill(0n);
      for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) B[y + ((2 * x + 3 * y) % 5) * 5] = rotl(s[x + y * 5], ROT[x + y * 5]);
      for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) s[x + y * 5] = B[x + y * 5] ^ (~B[((x + 1) % 5) + y * 5] & M & B[((x + 2) % 5) + y * 5]);
      s[0] ^= RC[r];
    }
  }
  let out = '';
  for (let i = 0; i < 4; i++) for (let b = 0; b < 8; b++) out += Number((s[i] >> BigInt(8 * b)) & 255n).toString(16).padStart(2, '0');
  return out;
}

afterEach(() => {
  setFetch((...a) => fetch(...a));
  clearCache();
});

describe('selectors', () => {
  it('reference keccak works', () => {
    expect(keccak256('')).toBe('c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
    expect(keccak256('transfer(address,uint256)').slice(0, 8)).toBe('a9059cbb');
  });
  it('every hard-coded selector = keccak256(signature)[0..4]', () => {
    for (const k of Object.keys(S.SIGS) as Array<keyof typeof S.SIGS>) expect(S.SEL[k], k).toBe(keccak256(S.SIGS[k]).slice(0, 8));
  });
  it('matches the well-known values', () => {
    expect(S.SEL).toMatchObject({ approve: '095ea7b3', balanceOf: '70a08231', allowance: 'dd62ed3e', decimals: '313ce567', getAmountsOut: 'd06ca61f', buy: 'b6f9de95', sell: '791ac947' });
  });
});

const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const ME = '0x1111111111111111111111111111111111111111';

describe('ABI encoder', () => {
  it('encodes getAmountsOut exactly as the call verified live on Ethereum', () => {
    const w = (h: string) => h.replace(/^0x/, '').toLowerCase().padStart(64, '0');
    const expected = '0xd06ca61f' + w((10n ** 16n).toString(16)) + w('40') + w('2') + w(WETH) + w(USDC);
    expect(S.encodeFn(S.SEL.getAmountsOut, ['uint256', 'address[]'], [10n ** 16n, [WETH, USDC]])).toBe(expected);
  });
  it('lays out the buy call (dynamic array after the static heads)', () => {
    const d = S.buyData(123n, [WETH, USDC], ME, 999n).slice(10);
    const word = (i: number) => d.slice(i * 64, i * 64 + 64);
    expect(BigInt(`0x${word(0)}`)).toBe(123n);
    expect(BigInt(`0x${word(1)}`)).toBe(128n); // 4 heads × 32
    expect(word(2)).toBe(ME.slice(2).padStart(64, '0'));
    expect(BigInt(`0x${word(3)}`)).toBe(999n);
    expect(BigInt(`0x${word(4)}`)).toBe(2n);
    expect(word(5).endsWith(WETH.slice(2).toLowerCase())).toBe(true);
    expect(d.length).toBe(7 * 64);
  });
  it('lays out the sell call with offset 160', () => {
    const d = S.sellData(5n, 4n, [USDC, WETH], ME, 7n).slice(10);
    expect(BigInt(`0x${d.slice(128, 192)}`)).toBe(160n);
    expect(d.length).toBe(8 * 64);
  });
  it('rejects bad input', () => {
    expect(() => S.addrWord('0x123')).toThrow();
    expect(() => S.u256(-1n)).toThrow();
    expect(() => S.u256(1n << 256n)).toThrow();
  });
  it('decodes the live getAmountsOut answer', () => {
    const live = '0x00000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000002386f26fc100000000000000000000000000000000000000000000000000000000000000e0d78c';
    expect(S.decodeUintArray(live)).toEqual([10n ** 16n, 0xe0d78cn]);
    expect(() => S.decodeUintArray('0x')).toThrow();
  });
});

describe('amount math', () => {
  it('units', () => {
    expect(S.toUnits('1.5', 18)).toBe(1500000000000000000n);
    expect(S.toUnits('0.123456789', 6)).toBe(123456n);
    expect(S.toUnits(2, 9)).toBe(2000000000n);
    expect(() => S.toUnits('abc', 6)).toThrow();
    expect(S.fromUnits(1500000n, 6)).toBe(1.5);
  });
  it('min out includes tax and slippage', () => {
    expect(S.minOutOf(10000n, 1)).toBe(9900n);
    expect(S.minOutOf(10000n, 2, 5)).toBe(9310n);
    expect(S.minOutOf(10000n, 0, 100)).toBe(0n);
  });
  it('price impact from the probe', () => {
    expect(S.impactOf(1000n, 1000n, 1n, 1n)).toBe(0);
    expect(S.impactOf(1000n, 900n, 1n, 1n)).toBeCloseTo(10, 5);
    expect(S.impactOf(1000n, 0n, 1n, 0n)).toBe(100);
  });
  it('pctOf', () => {
    expect(S.pctOf(1000n, 25)).toBe(250n);
    expect(S.pctOf(1000n, 150)).toBe(1000n);
  });
});

/** Fake JSON-RPC: getAmountsOut returns out = in × 2000 × (1 − in/1e20) (bigger trades fill worse). */
function mockRpc(extra: (body: { method: string; params: unknown[] }) => unknown = () => undefined) {
  const calls: string[] = [];
  setFetch((async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    calls.push(`${url} ${body.method}`);
    let result = extra(body);
    if (result === undefined && body.method === 'eth_call') {
      const data = String(body.params[0].data);
      if (data.startsWith('0xd06ca61f')) {
        const ain = BigInt(`0x${data.slice(10, 74)}`);
        const out = (ain * 2000n * (10n ** 20n - ain)) / 10n ** 20n;
        result = `0x${S.u256(32n)}${S.u256(2n)}${S.u256(ain)}${S.u256(out)}`;
      }
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), { status: 200 });
  }) as typeof fetch);
  return calls;
}

describe('EVM quote and plan', () => {
  it('quotes a buy with impact, tax-aware min out', async () => {
    mockRpc();
    const q = await S.quoteEvm('ethereum', 'buy', USDC, 10n ** 18n, 2, 5);
    expect(q.amountOut).toBe((10n ** 18n * 2000n * (10n ** 20n - 10n ** 18n)) / 10n ** 20n);
    expect(q.impactPct).toBeGreaterThan(0.9);
    expect(q.impactPct).toBeLessThan(1.1);
    expect(q.minOut).toBe(S.minOutOf(q.amountOut, 2, 5));
    expect(q.route).toContain('Uniswap V2');
  });
  it('refuses unknown chains and zero amounts', async () => {
    await expect(S.quoteEvm('avalanche', 'buy', USDC, 1n, 1)).rejects.toThrow(/router/);
    await expect(S.quoteEvm('ethereum', 'buy', USDC, 0n, 1)).rejects.toThrow();
  });
  it('plans approve only when the allowance is short', () => {
    const q: S.Quote = { chainId: 'bsc', side: 'sell', token: USDC, amountIn: 100n, amountOut: 50n, minOut: 49n, impactPct: 0, slippagePct: 1, taxPct: 0, route: '', at: Date.now() };
    const p = S.evmPlan(q, ME, 10, 0n, 1_700_000_000_000);
    expect(p.approve?.to).toBe(USDC);
    expect(p.approve?.data.startsWith('0x095ea7b3')).toBe(true);
    expect(p.approve?.data.endsWith(S.u256(100n))).toBe(true);
    expect(p.swap.to).toBe(S.TRADE_CHAINS.bsc.router);
    expect(p.swap.data.startsWith('0x791ac947')).toBe(true);
    expect(S.evmPlan(q, ME, 10, 100n).approve).toBeUndefined();
    const b = S.evmPlan({ ...q, side: 'buy' }, ME, 10);
    expect(b.swap.value).toBe(100n);
    expect(b.swap.data.startsWith('0xb6f9de95')).toBe(true);
  });
  it('deadline', () => {
    expect(S.deadlineOf(10, 1_700_000_000_000)).toBe(1_700_000_600n);
  });
  it('reads decimals and rejects nonsense', async () => {
    mockRpc((b) => (b.method === 'eth_call' ? `0x${S.u256(9n)}` : undefined));
    expect(await S.evmDecimals('ethereum', USDC)).toBe(9);
    clearCache();
    mockRpc((b) => (b.method === 'eth_call' ? `0x${S.u256(300n)}` : undefined));
    await expect(S.evmDecimals('ethereum', USDC)).rejects.toThrow();
  });
});

describe('Jupiter', () => {
  const quote = { inputMint: S.WSOL, inAmount: '10000000', outputMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', outAmount: '578688', otherAmountThreshold: '572902', priceImpactPct: '0.0006', routePlan: [{ swapInfo: { label: 'Raydium CLMM' } }] };
  it('parses the live quote shape', async () => {
    let seen = '';
    setFetch((async (url: string) => ((seen = url), new Response(JSON.stringify(quote)))) as typeof fetch);
    const q = await S.quoteSol('buy', quote.outputMint, 10_000_000n, 1);
    expect(seen).toContain('/swap/v1/quote?inputMint=So111');
    expect(seen).toContain('slippageBps=100');
    expect(q.amountOut).toBe(578688n);
    expect(q.minOut).toBe(572902n);
    expect(q.impactPct).toBeCloseTo(0.06, 5);
    expect(q.route).toContain('Raydium');
    expect(q.jup).toEqual(quote);
  });
  it('adds the token tax to Jupiter slippage', () => {
    expect(S.jupQuoteUrl('a', 'b', 5n, 350)).toContain('slippageBps=350');
  });
  it('decodes /swap and surfaces simulation errors', () => {
    const tx = new Uint8Array([1, 2, 3, 250]);
    const b64 = btoa(String.fromCharCode(...tx));
    expect(S.parseJupSwap({ swapTransaction: b64, lastValidBlockHeight: 9 }).tx).toEqual(tx);
    expect(S.parseJupSwap({ swapTransaction: b64, simulationError: { errorCode: 'TRANSACTION_ERROR', error: 'insufficient funds' } }).simError).toBe('insufficient funds');
    expect(() => S.parseJupSwap({ error: 'no route' })).toThrow('no route');
  });
  it('posts the quote and the PUBLIC key only', async () => {
    let body = '';
    setFetch((async (_u: string, init?: RequestInit) => ((body = String(init?.body)), new Response(JSON.stringify({ swapTransaction: btoa('x') })))) as typeof fetch);
    await S.jupSwapTx({ chainId: 'solana', side: 'buy', token: 'm', amountIn: 1n, amountOut: 1n, minOut: 1n, impactPct: 0, slippagePct: 1, taxPct: 0, route: '', at: 0, jup: quote }, 'PubKey111');
    const j = JSON.parse(body);
    expect(Object.keys(j).sort()).toEqual(['dynamicComputeUnitLimit', 'dynamicSlippage', 'prioritizationFeeLamports', 'quoteResponse', 'userPublicKey']);
    expect(j.userPublicKey).toBe('PubKey111');
  });
});

describe('receipts', () => {
  const T = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const WD = '0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65';
  const pad = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, '0')}`;
  const router = S.TRADE_CHAINS.ethereum.router!;
  it('reads a buy receipt', () => {
    const r = { status: '0x1', gasUsed: '0x5208', effectiveGasPrice: '0x3b9aca00', logs: [{ address: USDC.toLowerCase(), topics: [T, pad(router), pad(ME)], data: `0x${S.u256(777n)}` }] };
    expect(S.parseEvmReceipt(r, { token: USDC, owner: ME, router, weth: WETH })).toEqual({ ok: true, fee: 21000n * 10n ** 9n, tokenDelta: 777n, nativeOut: undefined });
  });
  it('reads a sell receipt with the router unwrapping WETH', () => {
    const r = { status: '0x1', gasUsed: '0x1', effectiveGasPrice: '0x1', logs: [{ address: USDC, topics: [T, pad(ME), pad(router)], data: `0x${S.u256(500n)}` }, { address: WETH, topics: [WD, pad(router)], data: `0x${S.u256(42n)}` }] };
    expect(S.parseEvmReceipt(r, { token: USDC, owner: ME, router, weth: WETH })).toMatchObject({ ok: true, tokenDelta: 500n, nativeOut: 42n });
  });
  it('failed and pending receipts', () => {
    expect(S.parseEvmReceipt({ status: '0x0', gasUsed: '0x1', effectiveGasPrice: '0x1', logs: [] }, { token: USDC, owner: ME })?.ok).toBe(false);
    expect(S.parseEvmReceipt(null, { token: USDC, owner: ME })).toBeUndefined();
  });
  it('reads a Solana transaction', () => {
    const owner = 'Own1111';
    const mint = 'Mint111';
    const tx = {
      meta: { err: null, fee: 5000, preBalances: [2_000_000_000, 0], postBalances: [1_899_995_000, 0], preTokenBalances: [], postTokenBalances: [{ mint, owner, uiTokenAmount: { amount: '123456' } }] },
      transaction: { message: { accountKeys: [{ pubkey: owner }, { pubkey: 'x' }] } },
    };
    expect(S.parseSolTx(tx, owner, mint)).toEqual({ ok: true, fee: 5000n, tokenDelta: 123456n, nativeOut: undefined });
    const sell = { ...tx, meta: { ...tx.meta, preBalances: [1_000_000_000], postBalances: [1_499_995_000], preTokenBalances: [{ mint, owner, uiTokenAmount: { amount: '100' } }], postTokenBalances: [] } };
    expect(S.parseSolTx(sell, owner, mint)).toEqual({ ok: true, fee: 5000n, tokenDelta: 100n, nativeOut: 500_000_000n });
    expect(S.parseSolTx({ meta: { ...tx.meta, err: { InstructionError: [] } }, transaction: tx.transaction }, owner, mint)?.ok).toBe(false);
    expect(S.parseSolTx(null, owner, mint)).toBeUndefined();
  });
  it('waits for a receipt through retries', async () => {
    let n = 0;
    setFetch((async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: ++n < 3 ? null : { status: '0x1', gasUsed: '0x1', effectiveGasPrice: '0x2', logs: [] } }))) as typeof fetch);
    const s = await S.waitSettled('ethereum', '0xabc', { token: USDC, owner: ME }, 10_000, async () => undefined);
    expect(s).toEqual({ ok: true, fee: 2n, tokenDelta: undefined, nativeOut: undefined });
  });
});

describe('wallet helpers', () => {
  it('base58', () => {
    expect(W.b58encode(new TextEncoder().encode('Hello World!'))).toBe('2NEpo7TZRRrLZSi2U');
    expect(W.b58encode(new Uint8Array(32))).toBe('11111111111111111111111111111111');
    const r = crypto.getRandomValues(new Uint8Array(64));
    r[0] = 0;
    expect(W.b58decode(W.b58encode(r))).toEqual(r);
  });
  it('detects pasted secrets but not addresses', () => {
    expect(W.detectSecret('0x' + 'ab'.repeat(32))).toMatch(/private key/);
    expect(W.detectSecret('ab'.repeat(32))).toMatch(/private key/);
    expect(W.detectSecret(W.b58encode(crypto.getRandomValues(new Uint8Array(64)).map((x) => x | 1)))).toMatch(/Solana secret/);
    expect(W.detectSecret(`[${Array.from({ length: 64 }, (_, i) => i).join(',')}]`)).toMatch(/Solana secret/);
    expect(W.detectSecret('abandon ability able about above absent absorb abstract absurd abuse access accident')).toMatch(/12-word/);
    expect(W.detectSecret(Array(24).fill('zoo').join(' '))).toMatch(/24-word/);
    expect(W.detectSecret(USDC)).toBeUndefined();
    expect(W.detectSecret('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')).toBeUndefined();
    expect(W.detectSecret('pepe')).toBeUndefined();
    expect(W.detectSecret('')).toBeUndefined();
  });
  it('runtime', () => {
    expect(W.runtime({})).toBe('web');
    expect(W.runtime({ trademaxDesktop: {} })).toBe('desktop');
    expect(W.runtime({ trademaxDesktop: {}, trademaxWeb: { status: () => ({ role: 'worker' }) } })).toBe('worker');
    expect(W.runtime({ trademaxDesktop: {}, trademaxWeb: { status: () => ({ role: 'tab' }) } })).toBe('web');
  });
});

describe('wallet discovery and signing (mock wallets — no real wallet)', () => {
  const fakeWin = () => Object.assign(new EventTarget(), {}) as unknown as NonNullable<Parameters<typeof W.discoverEvm>[0]>;
  it('EIP-6963 announcements', async () => {
    const win = fakeWin();
    const reqs: string[] = [];
    const provider: W.Eip1193 = { request: async (a) => (reqs.push(a.method), a.method === 'eth_requestAccounts' ? [ME] : a.method === 'eth_chainId' ? '0x38' : `0x${'1'.repeat(64)}`) };
    win.addEventListener('eip6963:requestProvider', () => win.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: { info: { uuid: 'u', name: 'Rabby', rdns: 'io.rabby', icon: 'data:,' }, provider } })));
    const list = await W.discoverEvm(win, 5);
    expect(list.map((w) => w.name)).toEqual(['Rabby']);
    expect(await W.evmConnect(list[0])).toEqual({ address: ME, chainId: 56 });
    expect(await W.evmSend(list[0], { from: ME, to: USDC, data: '0x', value: 16n })).toBe(`0x${'1'.repeat(64)}`);
    await W.evmEnsureChain(list[0], 56);
    expect(reqs).not.toContain('wallet_switchEthereumChain');
  });
  it('falls back to window.ethereum', async () => {
    const win = fakeWin() as unknown as Record<string, unknown>;
    win.ethereum = { isMetaMask: true, request: async () => [] };
    const list = await W.discoverEvm(win as never, 5);
    expect(list[0].name).toBe('MetaMask');
    await expect(W.evmConnect(list[0])).rejects.toThrow(/no account/);
  });
  it('rejects a wallet answer that is not a tx hash', async () => {
    await expect(W.evmSend({ kind: 'evm', id: 'x', name: 'x', provider: { request: async () => 'nope' } }, { from: ME, to: ME, data: '0x' })).rejects.toThrow();
  });
  it('Wallet Standard Solana wallet: connect + signAndSend with raw bytes', async () => {
    const win = fakeWin();
    const sig = new Uint8Array(64).fill(7);
    let got: { transaction?: Uint8Array; chain?: string } = {};
    const wallet = {
      name: 'Phantom',
      chains: ['solana:mainnet'],
      accounts: [],
      features: {
        'standard:connect': { connect: async () => ({ accounts: [{ address: 'Pk1111' }] }) },
        'solana:signAndSendTransaction': { signAndSendTransaction: async (i: { transaction: Uint8Array; chain: string }) => ((got = i), [{ signature: sig }]) },
      },
    };
    win.addEventListener('wallet-standard:app-ready', (e) => ((e as CustomEvent).detail as { register(w: unknown): void }).register(wallet));
    const list = await W.discoverSol(win, 5);
    expect(list.map((w) => w.name)).toEqual(['Phantom']);
    expect(await W.solConnect(list[0])).toEqual({ address: 'Pk1111' });
    const tx = new Uint8Array([9, 9, 9]);
    expect(await W.solSignAndSend(list[0], tx)).toBe(W.b58encode(sig));
    expect(got.transaction).toBe(tx);
    expect(got.chain).toBe('solana:mainnet');
  });
  it('Phantom legacy request() fallback sends base58 bytes', async () => {
    let params: unknown;
    const w: W.SolWallet = { kind: 'sol', id: 'phantom', name: 'Phantom', legacy: { connect: async () => ({ publicKey: { toString: () => 'Pk2' } }), request: async (a) => ((params = a.params), { signature: 'Sig' }) } };
    expect(await W.solConnect(w)).toEqual({ address: 'Pk2' });
    expect(await W.solSignAndSend(w, new Uint8Array([0, 1]))).toBe('Sig');
    expect(params).toEqual({ message: W.b58encode(new Uint8Array([0, 1])) });
  });
});
