/**
 * Real swaps for the Coin tab: quotes, transaction building and receipt reading. Signing happens only in the user's
 * wallet (src/coin/wallet.ts); this module never holds a key and never broadcasts by itself.
 *
 *  EVM     Uniswap-V2-style routers (Uniswap V2 on Ethereum and Base, PancakeSwap V2 on BNB Chain — router / WETH
 *          addresses shared with src/coin/sellTest.ts). Buy = swapExactETHForTokensSupportingFeeOnTransferTokens,
 *          sell = swapExactTokensForETHSupportingFeeOnTransferTokens after an ERC-20 approve of the exact amount when
 *          the allowance is short. Quotes are eth_call getAmountsOut on a public RPC; calldata is encoded by the small
 *          ABI encoder below (selectors hard-coded and unit-tested against keccak256 of the signatures).
 *          Price impact = how much worse the real size fills than a 1/1000 probe of the same route.
 *  Solana  Jupiter's keyless API (lite-api.jup.ag/swap/v1): /quote, then /swap → a base64 versioned transaction the
 *          wallet signs and sends.
 * Amounts are integers in the token's smallest unit (bigint). Quotes are estimates: the pool can move before the
 * transaction lands, which is what the slippage limit (minimum out) protects against.
 */
import { dexTokens, getJson } from './api';
import { b64encode } from './hotWallet';
import { EVM, parseJup, type JupQuote } from './sellTest';

// ── ABI encoding ────────────────────────────────────────────────────────────

/** 4-byte selectors = first 4 bytes of keccak256(signature). Verified in tests/coinSwap.test.ts. */
export const SIGS = {
  getAmountsOut: 'getAmountsOut(uint256,address[])',
  buy: 'swapExactETHForTokensSupportingFeeOnTransferTokens(uint256,address[],address,uint256)',
  sell: 'swapExactTokensForETHSupportingFeeOnTransferTokens(uint256,uint256,address[],address,uint256)',
  approve: 'approve(address,uint256)',
  allowance: 'allowance(address,address)',
  balanceOf: 'balanceOf(address)',
  decimals: 'decimals()',
} as const;
export const SEL: Record<keyof typeof SIGS, string> = {
  getAmountsOut: 'd06ca61f',
  buy: 'b6f9de95',
  sell: '791ac947',
  approve: '095ea7b3',
  allowance: 'dd62ed3e',
  balanceOf: '70a08231',
  decimals: '313ce567',
};

export type AbiType = 'uint256' | 'address' | 'address[]';
const MAX_U256 = (1n << 256n) - 1n;

export function u256(n: bigint): string {
  if (n < 0n || n > MAX_U256) throw new Error('uint256 out of range');
  return n.toString(16).padStart(64, '0');
}
export function addrWord(a: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw new Error(`bad address ${a}`);
  return a.slice(2).toLowerCase().padStart(64, '0');
}

/** Standard ABI head/tail encoding for the three types the router calls need. */
export function encodeArgs(types: readonly AbiType[], vals: readonly unknown[]): string {
  if (types.length !== vals.length) throw new Error('argument count');
  const heads: string[] = [];
  const tails: string[] = [];
  let tailBytes = types.length * 32;
  types.forEach((t, i) => {
    const v = vals[i];
    if (t === 'uint256') heads.push(u256(v as bigint));
    else if (t === 'address') heads.push(addrWord(v as string));
    else {
      const arr = v as string[];
      heads.push(u256(BigInt(tailBytes)));
      const tail = u256(BigInt(arr.length)) + arr.map(addrWord).join('');
      tails.push(tail);
      tailBytes += tail.length / 2;
    }
  });
  return heads.join('') + tails.join('');
}

export const encodeFn = (sel: string, types: readonly AbiType[] = [], vals: readonly unknown[] = []) => `0x${sel}${encodeArgs(types, vals)}`;

const words = (hex: string): bigint[] => {
  const h = hex.replace(/^0x/, '');
  const out: bigint[] = [];
  for (let i = 0; i + 64 <= h.length; i += 64) out.push(BigInt(`0x${h.slice(i, i + 64)}`));
  return out;
};
export const decodeUint = (hex: string): bigint => words(hex)[0] ?? 0n;

/** Decodes a returned uint256[] (getAmountsOut). */
export function decodeUintArray(hex: string): bigint[] {
  const w = words(hex);
  if (w.length < 2) throw new Error('empty answer');
  const off = Number(w[0] / 32n);
  const len = Number(w[off] ?? 0n);
  if (!len || off + len >= w.length) throw new Error('bad uint[] answer');
  return w.slice(off + 1, off + 1 + len);
}

export const buyData = (minOut: bigint, path: readonly string[], to: string, deadline: bigint) => encodeFn(SEL.buy, ['uint256', 'address[]', 'address', 'uint256'], [minOut, path, to, deadline]);
export const sellData = (amountIn: bigint, minOut: bigint, path: readonly string[], to: string, deadline: bigint) =>
  encodeFn(SEL.sell, ['uint256', 'uint256', 'address[]', 'address', 'uint256'], [amountIn, minOut, path, to, deadline]);
export const approveData = (spender: string, amount: bigint) => encodeFn(SEL.approve, ['address', 'uint256'], [spender, amount]);

// ── Amount helpers ──────────────────────────────────────────────────────────

/** "1.5" with 18 decimals → 1500000000000000000n (truncates extra digits). */
export function toUnits(v: string | number, decimals: number): bigint {
  const s = typeof v === 'number' ? v.toFixed(Math.min(decimals, 18)) : v.trim();
  if (!/^\d*\.?\d*$/.test(s) || s === '' || s === '.') throw new Error(`bad amount ${v}`);
  const [i, f = ''] = s.split('.');
  return BigInt((i || '0') + f.slice(0, decimals).padEnd(decimals, '0'));
}
export function fromUnits(n: bigint, decimals: number): number {
  const neg = n < 0n;
  const a = neg ? -n : n;
  const d = 10n ** BigInt(decimals);
  const v = Number(a / d) + Number(a % d) / Number(d);
  return neg ? -v : v;
}
/** a × pct / 100 with basis-point precision. */
export const pctOf = (a: bigint, pct: number) => (a * BigInt(Math.round(Math.max(0, Math.min(100, pct)) * 100))) / 10000n;

/** Minimum out after the expected token tax and the user's slippage. */
export function minOutOf(out: bigint, slippagePct: number, taxPct = 0): bigint {
  const keep = (100 - Math.max(0, taxPct)) * (100 - Math.max(0, slippagePct));
  return keep <= 0 ? 0n : (out * BigInt(Math.round(keep * 100))) / 1_000_000n;
}

/** Price impact (percent) of the real size vs a small probe of the same route: 1 − (outBig/inBig)/(outSmall/inSmall). */
export function impactOf(inBig: bigint, outBig: bigint, inSmall: bigint, outSmall: bigint): number {
  if (outSmall <= 0n || inBig <= 0n) return 100;
  const r = Number((outBig * inSmall * 1_000_000n) / (outSmall * inBig)) / 1_000_000;
  return Math.max(0, Math.min(100, (1 - r) * 100));
}

// ── Chains ──────────────────────────────────────────────────────────────────

export const WSOL = 'So11111111111111111111111111111111111111112';
const SOL_RPCS = ['https://solana-rpc.publicnode.com', 'https://api.mainnet-beta.solana.com'];
const JUP = 'https://lite-api.jup.ag/swap/v1';

export interface TradeChain {
  id: string;
  label: string;
  kind: 'evm' | 'sol';
  evm?: number;
  native: string;
  decimals: number;
  router?: string;
  weth?: string;
  dex: string;
  txUrl: string;
}

/** Chains with a real-trading route. */
export const TRADE_CHAINS: Record<string, TradeChain> = {
  solana: { id: 'solana', label: 'Solana', kind: 'sol', native: 'SOL', decimals: 9, weth: WSOL, dex: 'Jupiter', txUrl: 'https://solscan.io/tx/' },
  ethereum: { id: 'ethereum', label: 'Ethereum', kind: 'evm', evm: 1, native: 'ETH', decimals: 18, router: EVM.ethereum.router, weth: EVM.ethereum.weth, dex: EVM.ethereum.dex ?? 'Uniswap V2', txUrl: 'https://etherscan.io/tx/' },
  bsc: { id: 'bsc', label: 'BNB Chain', kind: 'evm', evm: 56, native: 'BNB', decimals: 18, router: EVM.bsc.router, weth: EVM.bsc.weth, dex: EVM.bsc.dex ?? 'PancakeSwap V2', txUrl: 'https://bscscan.com/tx/' },
  base: { id: 'base', label: 'Base', kind: 'evm', evm: 8453, native: 'ETH', decimals: 18, router: EVM.base.router, weth: EVM.base.weth, dex: EVM.base.dex ?? 'Uniswap V2', txUrl: 'https://basescan.org/tx/' },
  polygon: { id: 'polygon', label: 'Polygon', kind: 'evm', evm: 137, native: 'POL', decimals: 18, router: EVM.polygon.router, weth: EVM.polygon.weth, dex: EVM.polygon.dex ?? 'QuickSwap V2', txUrl: 'https://polygonscan.com/tx/' },
  arbitrum: { id: 'arbitrum', label: 'Arbitrum', kind: 'evm', evm: 42161, native: 'ETH', decimals: 18, router: EVM.arbitrum.router, weth: EVM.arbitrum.weth, dex: EVM.arbitrum.dex ?? 'Uniswap V2', txUrl: 'https://arbiscan.io/tx/' },
  optimism: { id: 'optimism', label: 'OP', kind: 'evm', evm: 10, native: 'ETH', decimals: 18, router: EVM.optimism.router, weth: EVM.optimism.weth, dex: EVM.optimism.dex ?? 'Uniswap V2', txUrl: 'https://optimistic.etherscan.io/tx/' },
  linea: { id: 'linea', label: 'Linea', kind: 'evm', evm: 59144, native: 'ETH', decimals: 18, router: EVM.linea.router, weth: EVM.linea.weth, dex: EVM.linea.dex ?? 'SushiSwap V2', txUrl: 'https://lineascan.build/tx/' },
};
export const tradeChain = (id: string): TradeChain | undefined => TRADE_CHAINS[id];
export const txUrl = (chainId: string, tx: string) => (TRADE_CHAINS[chainId] ? TRADE_CHAINS[chainId].txUrl + tx : '');

// ── RPC ─────────────────────────────────────────────────────────────────────

let seq = 0;
async function rpc(urls: readonly string[], method: string, params: unknown[], ttl = 0): Promise<unknown> {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  let last: unknown;
  for (const url of urls) {
    try {
      const raw = (await getJson(url, ttl, { body, cacheKey: ttl ? `trade-rpc:${url}:${body}` : `trade-rpc:${++seq}:${Date.now()}` })) as { result?: unknown; error?: { message?: string } } | null;
      if (raw?.error) throw new Error(raw.error.message ?? 'RPC error');
      return raw?.result;
    } catch (e) {
      last = e;
    }
  }
  throw last instanceof Error ? last : new Error('RPC failed');
}
const evmRpcs = (chainId: string) => EVM[chainId]?.rpcs ?? [];
export const ethCall = async (chainId: string, to: string, data: string): Promise<string> => String(await rpc(evmRpcs(chainId), 'eth_call', [{ to, data }, 'latest']));

/**
 * Generic (uncached) EVM JSON-RPC call on a chain's public RPCs — used by the unattended hot-wallet signer
 * (src/coin/hotWallet.ts) for eth_getTransactionCount / eth_estimateGas / fee reads and eth_sendRawTransaction.
 * The extension path never needs this: there the wallet estimates gas and broadcasts.
 */
export const evmRpc = (chainId: string, method: string, params: unknown[]): Promise<unknown> => rpc(evmRpcs(chainId), method, params);

export async function evmDecimals(chainId: string, token: string): Promise<number> {
  const d = Number(decodeUint(await ethCall(chainId, token, encodeFn(SEL.decimals))));
  if (!Number.isInteger(d) || d < 0 || d > 36) throw new Error('token decimals unreadable');
  return d;
}
export const evmBalance = async (chainId: string, token: string, owner: string) => decodeUint(await ethCall(chainId, token, encodeFn(SEL.balanceOf, ['address'], [owner])));
export const evmAllowance = async (chainId: string, token: string, owner: string, spender: string) => decodeUint(await ethCall(chainId, token, encodeFn(SEL.allowance, ['address', 'address'], [owner, spender])));
export const evmNativeBalance = async (chainId: string, owner: string) => BigInt(String(await rpc(evmRpcs(chainId), 'eth_getBalance', [owner, 'latest'])));

// ── Quotes ──────────────────────────────────────────────────────────────────

export interface Quote {
  chainId: string;
  side: 'buy' | 'sell';
  token: string;
  amountIn: bigint;
  amountOut: bigint;
  minOut: bigint;
  impactPct: number;
  slippagePct: number;
  taxPct: number;
  route: string;
  at: number;
  /** Jupiter's raw quote (needed for /swap). */
  jup?: unknown;
}

/** EVM quote for a buy (native → token) or a sell (token → native). `taxPct` = expected buy or sell tax. */
export async function quoteEvm(chainId: string, side: 'buy' | 'sell', token: string, amountIn: bigint, slippagePct: number, taxPct = 0): Promise<Quote> {
  const c = tradeChain(chainId);
  if (!c?.router || !c.weth) throw new Error(`No V2 router for ${chainId}`);
  if (amountIn <= 0n) throw new Error('Amount must be above zero');
  const path = side === 'buy' ? [c.weth, token] : [token, c.weth];
  const small = amountIn / 1000n || 1n;
  const [big, probe] = await Promise.all([ethCall(chainId, c.router, encodeFn(SEL.getAmountsOut, ['uint256', 'address[]'], [amountIn, path])), ethCall(chainId, c.router, encodeFn(SEL.getAmountsOut, ['uint256', 'address[]'], [small, path]))]);
  const out = decodeUintArray(big).at(-1) ?? 0n;
  const outSmall = decodeUintArray(probe).at(-1) ?? 0n;
  if (out <= 0n) throw new Error('The pool returns nothing for this amount (no V2 liquidity?)');
  return { chainId, side, token, amountIn, amountOut: out, minOut: minOutOf(out, slippagePct, taxPct), impactPct: impactOf(amountIn, out, small, outSmall), slippagePct, taxPct, route: `${c.dex} ${side === 'buy' ? `${c.native} → token` : `token → ${c.native}`}`, at: Date.now() };
}

export function jupQuoteUrl(inputMint: string, outputMint: string, amount: bigint, slippageBps: number): string {
  return `${JUP}/quote?inputMint=${encodeURIComponent(inputMint)}&outputMint=${encodeURIComponent(outputMint)}&amount=${amount}&slippageBps=${Math.round(slippageBps)}&restrictIntermediateTokens=true`;
}

export async function quoteSol(side: 'buy' | 'sell', mint: string, amountIn: bigint, slippagePct: number, taxPct = 0): Promise<Quote> {
  if (amountIn <= 0n) throw new Error('Amount must be above zero');
  const [i, o] = side === 'buy' ? [WSOL, mint] : [mint, WSOL];
  const raw = await getJson(jupQuoteUrl(i, o, amountIn, Math.round((slippagePct + Math.max(0, taxPct)) * 100)), 0, { cacheKey: `jupq:${Date.now()}:${++seq}` });
  const q: JupQuote | undefined = parseJup(raw);
  if (!q) throw new Error((raw as { error?: string } | null)?.error ?? 'Jupiter found no route');
  const min = BigInt(String((raw as { otherAmountThreshold?: string }).otherAmountThreshold ?? '0').replace(/\D/g, '') || '0');
  return { chainId: 'solana', side, token: mint, amountIn, amountOut: q.outAmount, minOut: min || minOutOf(q.outAmount, slippagePct, taxPct), impactPct: q.impactPct, slippagePct, taxPct, route: `Jupiter: ${q.route}`, at: Date.now(), jup: raw };
}

export const QUOTE_MAX_AGE_MS = 30_000;
export const quoteFresh = (q: Quote, now = Date.now()) => now - q.at < QUOTE_MAX_AGE_MS;

// ── Transactions ────────────────────────────────────────────────────────────

export interface EvmPlan {
  /** Approve first (sell with a short allowance). */
  approve?: { to: string; data: string };
  swap: { to: string; data: string; value: bigint };
}

export const deadlineOf = (minutes: number, now = Date.now()) => BigInt(Math.floor(now / 1000) + Math.max(1, Math.round(minutes * 60)));

/** Builds the router call for a quote; `allowance` is the owner's current allowance (sells). */
export function evmPlan(q: Quote, owner: string, deadlineMin: number, allowance = 0n, now = Date.now()): EvmPlan {
  const c = tradeChain(q.chainId);
  if (!c?.router || !c.weth) throw new Error('No router');
  // minOut collapses to 0 only when the tax+slippage estimate exceeds 100% (e.g. an over-stated
  // tax). Sending with minOut = 0 means "accept any output", which a sandwich bot can drain to dust.
  // Refuse rather than broadcast a swap with no slippage floor.
  if (q.minOut <= 0n) throw new Error('No slippage protection (minimum-out is zero) — refusing to send. Lower the tax estimate or raise liquidity.');
  const dl = deadlineOf(deadlineMin, now);
  if (q.side === 'buy') return { swap: { to: c.router, data: buyData(q.minOut, [c.weth, q.token], owner, dl), value: q.amountIn } };
  return {
    approve: allowance < q.amountIn ? { to: q.token, data: approveData(c.router, q.amountIn) } : undefined,
    swap: { to: c.router, data: sellData(q.amountIn, q.minOut, [q.token, c.weth], owner, dl), value: 0n },
  };
}

export interface JupSwap {
  tx: Uint8Array;
  lastValidBlockHeight?: number;
  simError?: string;
}
export function parseJupSwap(raw: unknown): JupSwap {
  const r = (raw ?? {}) as { swapTransaction?: string; lastValidBlockHeight?: number; simulationError?: { error?: string; errorCode?: string } | null; error?: string };
  if (typeof r.swapTransaction !== 'string' || !r.swapTransaction) throw new Error(r.error ?? 'Jupiter returned no transaction');
  const bin = atob(r.swapTransaction);
  const tx = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) tx[i] = bin.charCodeAt(i);
  return { tx, lastValidBlockHeight: r.lastValidBlockHeight, simError: r.simulationError ? r.simulationError.error ?? r.simulationError.errorCode ?? 'simulation failed' : undefined };
}

/** Jupiter builds the transaction for the user's public key (keyless). */
export async function jupSwapTx(q: Quote, owner: string): Promise<JupSwap> {
  if (!q.jup) throw new Error('Not a Jupiter quote');
  const body = JSON.stringify({ quoteResponse: q.jup, userPublicKey: owner, dynamicComputeUnitLimit: true, dynamicSlippage: false, prioritizationFeeLamports: 'auto' });
  return parseJupSwap(await getJson(`${JUP}/swap`, 0, { body, cacheKey: `jups:${Date.now()}:${++seq}` }));
}

// ── Balances / decimals (Solana) ────────────────────────────────────────────

export async function solDecimals(mint: string): Promise<number> {
  const r = (await rpc(SOL_RPCS, 'getTokenSupply', [mint], 3600_000)) as { value?: { decimals?: number } } | null;
  const d = r?.value?.decimals;
  if (typeof d !== 'number') throw new Error('mint decimals unreadable');
  return d;
}
export async function solTokenBalance(owner: string, mint: string): Promise<bigint> {
  const r = (await rpc(SOL_RPCS, 'getTokenAccountsByOwner', [owner, { mint }, { encoding: 'jsonParsed' }])) as { value?: Array<{ account?: { data?: { parsed?: { info?: { tokenAmount?: { amount?: string } } } } } }> } | null;
  let sum = 0n;
  for (const a of r?.value ?? []) sum += BigInt(a.account?.data?.parsed?.info?.tokenAmount?.amount ?? '0');
  return sum;
}
export const solNativeBalance = async (owner: string) => BigInt(((await rpc(SOL_RPCS, 'getBalance', [owner])) as { value?: number } | null)?.value ?? 0);

/** Broadcasts a signed Solana transaction (raw bytes) on the public RPCs; returns the signature. Hot-wallet path only. */
export async function solSendRaw(txBytes: Uint8Array): Promise<string> {
  const b64 = b64encode(txBytes);
  return String(await rpc(SOL_RPCS, 'sendTransaction', [b64, { encoding: 'base64', skipPreflight: false, maxRetries: 3 }]));
}

export const tokenDecimals = (chainId: string, token: string) => (chainId === 'solana' ? solDecimals(token) : evmDecimals(chainId, token));
export const tokenBalance = (chainId: string, token: string, owner: string) => (chainId === 'solana' ? solTokenBalance(owner, token) : evmBalance(chainId, token, owner));
export const nativeBalance = (chainId: string, owner: string) => (chainId === 'solana' ? solNativeBalance(owner) : evmNativeBalance(chainId, owner));

/** USD price of the chain's native coin (DexScreener, best-liquidity pair of the wrapped coin). */
export async function nativeUsd(chainId: string): Promise<number> {
  const c = tradeChain(chainId);
  if (!c?.weth) throw new Error('unknown chain');
  const pairs = (await dexTokens([{ chainId, address: c.weth }])).filter((p) => p.address.toLowerCase() === c.weth!.toLowerCase() && p.priceUsd > 0);
  pairs.sort((a, b) => b.liquidityUsd - a.liquidityUsd);
  if (!pairs[0]) throw new Error(`no ${c.native} price`);
  return pairs[0].priceUsd;
}

// ── Receipts ────────────────────────────────────────────────────────────────

const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const WITHDRAWAL = '0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65';

export interface Settled {
  ok: boolean;
  /** Network fee in the native coin's smallest unit. */
  fee: bigint;
  /** Tokens received by the owner (buys) / sent by the owner (sells), smallest unit. */
  tokenDelta?: bigint;
  /** Native coin received (sells), smallest unit. */
  nativeOut?: bigint;
}

interface RLog {
  address?: string;
  topics?: string[];
  data?: string;
}
/** Reads an EVM receipt: status, fee, token Transfer to/from the owner, WETH Withdrawal by the router. */
export function parseEvmReceipt(r: unknown, o: { token: string; owner: string; router?: string; weth?: string }): Settled | undefined {
  const x = r as { status?: string; gasUsed?: string; effectiveGasPrice?: string; logs?: RLog[] } | null;
  if (!x || typeof x.status !== 'string') return undefined;
  const fee = BigInt(x.gasUsed ?? '0x0') * BigInt(x.effectiveGasPrice ?? '0x0');
  const me = addrWord(o.owner);
  let tin = 0n;
  let tout = 0n;
  let nativeOut = 0n;
  for (const l of x.logs ?? []) {
    const t = (l.topics ?? []).map((s) => s.toLowerCase());
    const addr = (l.address ?? '').toLowerCase();
    if (t[0] === TRANSFER && addr === o.token.toLowerCase() && t.length >= 3) {
      const v = decodeUint(l.data ?? '0x');
      if (t[2].replace(/^0x/, '') === me) tin += v;
      if (t[1].replace(/^0x/, '') === me) tout += v;
    }
    if (t[0] === WITHDRAWAL && o.weth && addr === o.weth.toLowerCase() && o.router && t[1]?.replace(/^0x/, '') === addrWord(o.router)) nativeOut += decodeUint(l.data ?? '0x');
  }
  return { ok: x.status === '0x1', fee, tokenDelta: tin || tout || undefined, nativeOut: nativeOut || undefined };
}

/** Reads a Solana getTransaction (jsonParsed): ok, fee, owner's token balance change and SOL change (incl. fee). */
export function parseSolTx(r: unknown, owner: string, mint: string): Settled | undefined {
  const x = r as {
    meta?: { err?: unknown; fee?: number; preBalances?: number[]; postBalances?: number[]; preTokenBalances?: TokBal[]; postTokenBalances?: TokBal[] } | null;
    transaction?: { message?: { accountKeys?: Array<string | { pubkey?: string }> } };
  } | null;
  if (!x?.meta) return undefined;
  const keys = (x.transaction?.message?.accountKeys ?? []).map((k) => (typeof k === 'string' ? k : k.pubkey ?? ''));
  const i = keys.indexOf(owner);
  const sum = (l: TokBal[] | undefined) => (l ?? []).filter((b) => b.mint === mint && b.owner === owner).reduce((a, b) => a + BigInt(b.uiTokenAmount?.amount ?? '0'), 0n);
  const td = sum(x.meta.postTokenBalances) - sum(x.meta.preTokenBalances);
  const solDelta = i >= 0 ? BigInt((x.meta.postBalances?.[i] ?? 0) - (x.meta.preBalances?.[i] ?? 0)) : 0n;
  const fee = BigInt(x.meta.fee ?? 0);
  return { ok: x.meta.err == null, fee, tokenDelta: td === 0n ? undefined : td < 0n ? -td : td, nativeOut: solDelta + fee > 0n ? solDelta + fee : undefined };
}
interface TokBal {
  mint?: string;
  owner?: string;
  uiTokenAmount?: { amount?: string };
}

/** A clear "no" from the node (the transaction never entered the network), unlike a timeout or a lost answer. */
export const refusedByNode = (e: unknown): boolean => {
  const m = e instanceof Error ? e.message : String(e);
  return /insufficient (funds|lamports)|intrinsic gas|underpriced|nonce too (low|high)|invalid (sender|signature|transaction|chain)|rlp|gas limit|fee cap|simulation failed|blockhash not found/i.test(m) && !/already known|known transaction|already (been )?processed/i.test(m);
};

/** Polls until the transaction is final (or `timeoutMs`). undefined = still unknown. */
export async function waitSettled(chainId: string, tx: string, o: { token: string; owner: string }, timeoutMs = 180_000, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): Promise<Settled | undefined> {
  const c = tradeChain(chainId);
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      if (chainId === 'solana') {
        const r = await rpc(SOL_RPCS, 'getTransaction', [tx, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }]);
        const s = parseSolTx(r, o.owner, o.token);
        if (s) return s;
      } else {
        const r = await rpc(evmRpcs(chainId), 'eth_getTransactionReceipt', [tx]);
        const s = parseEvmReceipt(r, { ...o, router: c?.router, weth: c?.weth });
        if (s) return s;
      }
    } catch {
      /* retry */
    }
    await sleep(3000);
  }
  return undefined;
}
