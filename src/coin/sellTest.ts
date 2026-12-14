/**
 * "Can I buy AND sell this token?" — a keyless auto-test that never spends real funds.
 *
 * EVM (Ethereum, BNB Chain, Base, Polygon, Arbitrum, OP, Linea):
 *  1. Own on-chain simulation: a throw-away contract is injected with eth_call `stateOverride` (code + 100 native coins
 *     at a fake address) and, inside ONE simulated call on the latest block, it quotes the router, buys with the native
 *     coin, approves, quotes the sell, sells everything back and returns tokens received, coins returned and gas.
 *     Nothing is broadcast: eth_call executes locally on the RPC node and is thrown away.
 *     Routers: Uniswap V2 (Ethereum, Base), PancakeSwap V2 (BNB Chain). Tokens without a V2 pool skip this test.
 *  2. View probes (eth_call): paused(), tradingEnabled()/tradingOpen()/…, blacklist functions, max-tx / max-wallet
 *     limits, transfer-delay / cooldown switches.
 *  3. honeypot.is simulation (buy/sell tax, gas, isHoneypot) + GoPlus owner-power flags.
 * Solana:
 *  1. Jupiter quote SOL → token → SOL (route exists both ways, implied round-trip loss).
 *  2. Mint account via public RPC getAccountInfo jsonParsed: mint / freeze authority, Token-2022 extensions
 *     (transfer fee, transfer hook, permanent delegate, non-transferable, default-frozen, pausable).
 *  3. GoPlus Solana + RugCheck flags.
 * Output: PASS / WARN / FAIL with every reason tagged by the test that produced it. Results are estimates from
 * simulations and third-party data, never a guarantee: an owner can change taxes or pause trading at any time.
 *
 * Auto-test: SellMonitor re-runs the test every N minutes for tokens in the paper wallet / watchlist and emits an
 * alert when taxes, limits or the verdict change (diffReports).
 */
import { getJson } from './api';
import { chainOf, isEvmAddress, isSolanaAddress } from './chains';
import { parseGoPlusEvm, parseGoPlusSolana, parseHoneypotIs, parseRugCheck, type Security } from './parsers';

export type Verdict = 'PASS' | 'WARN' | 'FAIL';
export type Level = 'fail' | 'warn' | 'ok' | 'info';

export interface Reason {
  level: Level;
  text: string;
  /** The test that produced it. */
  source: string;
}

export interface TestRun {
  name: string;
  /** true = ran and answered, false = ran and failed / errored, undefined = not applicable. */
  ok?: boolean;
  detail: string;
}

export interface SellReport {
  chainId: string;
  address: string;
  at: number;
  symbol?: string;
  canBuy?: boolean;
  canSell?: boolean;
  /** Measured or implied loss of a buy followed by an immediate sell, percent (LP fees + price impact + taxes). */
  roundTripPct?: number;
  buyTax?: number;
  sellTax?: number;
  transferTax?: number;
  buyGas?: number;
  sellGas?: number;
  /** Max transaction / wallet limits as % of total supply. */
  maxTxPct?: number;
  maxWalletPct?: number;
  verdict: Verdict;
  reasons: Reason[];
  tests: TestRun[];
}

// ── Small ABI / hex helpers ─────────────────────────────────────────────────

const addrWord = (a: string) => a.toLowerCase().replace(/^0x/, '').padStart(64, '0');
export const encodeCall = (selector: string, words: string[] = []) => `0x${selector}${words.join('')}`;
const word = (data: string, i: number): bigint => {
  const h = data.replace(/^0x/, '').slice(i * 64, i * 64 + 64);
  return h.length === 64 ? BigInt(`0x${h}`) : 0n;
};

/** Decodes an Error(string) revert payload; returns a short hex tag for custom errors. */
export function decodeRevert(data: string): string {
  const h = data.replace(/^0x/, '');
  if (!h) return 'reverted without a reason';
  if (h.startsWith('08c379a0') && h.length >= 8 + 128) {
    const len = Number(BigInt(`0x${h.slice(8 + 64, 8 + 128)}`));
    const bytes = h.slice(8 + 128, 8 + 128 + len * 2);
    let s = '';
    for (let i = 0; i < bytes.length; i += 2) s += String.fromCharCode(parseInt(bytes.slice(i, i + 2), 16));
    return s.replace(/[^\x20-\x7e]/g, '').trim() || 'reverted';
  }
  if (h.startsWith('4e487b71')) return `panic 0x${h.slice(-2)}`;
  return `custom error 0x${h.slice(0, 8)}`;
}

// ── Tiny EVM assembler for the simulation contract ─────────────────────────

type Item = number | { label: string } | { ref: string };
const OP = { STOP: 0x00, ADD: 0x01, SUB: 0x03, ISZERO: 0x15, ADDRESS: 0x30, CALLDATASIZE: 0x36, RETURNDATASIZE: 0x3d, RETURNDATACOPY: 0x3e, SELFBALANCE: 0x47, MLOAD: 0x51, MSTORE: 0x52, JUMP: 0x56, JUMPI: 0x57, GAS: 0x5a, JUMPDEST: 0x5b, SWAP1: 0x90, CALL: 0xf1, RETURN: 0xf3, STATICCALL: 0xfa } as const;

function push(v: bigint): number[] {
  let h = v.toString(16);
  if (h.length % 2) h = `0${h}`;
  const bytes = h.match(/../g)!.map((x) => parseInt(x, 16));
  return [0x5f + bytes.length, ...bytes];
}

function assemble(items: Item[]): string {
  const pos = new Map<string, number>();
  let pc = 0;
  for (const it of items) {
    if (typeof it === 'number') pc += 1;
    else if ('label' in it) {
      pos.set(it.label, pc);
      pc += 1;
    } else pc += 3;
  }
  const out: number[] = [];
  for (const it of items) {
    if (typeof it === 'number') out.push(it);
    else if ('label' in it) out.push(OP.JUMPDEST);
    else {
      const p = pos.get(it.ref);
      if (p === undefined) throw new Error(`label ${it.ref}`);
      out.push(0x61, p >> 8, p & 0xff);
    }
  }
  return `0x${out.map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/** Result memory layout (word index → meaning) of the simulation contract. */
const RES = 0x400;
const R_GOT = 1, R_BUYGAS = 2, R_QSELL = 3, R_BACK = 4, R_SELLGAS = 5, R_LEFT = 6, R_QBUY = 7;
const CD = 0x100;
const PRE = 0x380;
const DEADLINE = 0xffffffffffn;
const MAXU = (1n << 256n) - 1n;
export const SIM_STAGES = ['ok', 'buy quote (router getAmountsOut)', 'buy swap', 'balanceOf after buy', 'buy returned 0 tokens', 'approve router', 'sell quote', 'sell swap', 'balanceOf after sell'] as const;

/**
 * Bytecode: quote buy → buy (native coin) → balanceOf → approve(max) → quote sell → sell all → balanceOf.
 * Always returns the 8 result words (word 0 = failed stage, 0 = ok); a failure appends [revertLen, revertData…].
 * An empty-calldata call (the router paying out native coin) just STOPs so it can receive.
 */
export function buildSimCode(router: string, weth: string, token: string, self: string, amountIn: bigint): string {
  const R = BigInt(router), W = BigInt(weth), T = BigInt(token), S = BigInt(self);
  const it: Item[] = [];
  const op = (...o: number[]) => it.push(...o);
  const p = (v: bigint | number) => it.push(...push(BigInt(v)));
  const mstore = (off: number, v: bigint) => (p(v), p(off), op(OP.MSTORE));
  const writeCall = (sel: string, words: bigint[]) => {
    mstore(CD, BigInt(`0x${sel}`) << 224n);
    words.forEach((w, i) => mstore(CD + 4 + 32 * i, w));
  };
  const memCopy = (from: number, to: number) => (p(from), op(OP.MLOAD), p(to), op(OP.MSTORE));
  const failIfZero = (stage: number) => (op(OP.ISZERO), it.push({ ref: `f${stage}` }), op(OP.JUMPI));
  const staticCall = (to: bigint, argsSize: number, retSize: number, stage: number) => {
    p(retSize), p(0), p(argsSize), p(CD), p(to), op(OP.GAS, OP.STATICCALL);
    failIfZero(stage);
  };
  const call = (to: bigint, value: bigint, argsSize: number, stage: number, gasSlot?: number) => {
    if (gasSlot !== undefined) op(OP.GAS);
    p(0), p(0), p(argsSize), p(CD), p(value), p(to), op(OP.GAS, OP.CALL);
    failIfZero(stage);
    if (gasSlot !== undefined) op(OP.GAS, OP.SWAP1, OP.SUB), p(RES + 32 * gasSlot), op(OP.MSTORE);
  };
  op(OP.CALLDATASIZE), it.push({ ref: 'main' }), op(OP.JUMPI, OP.STOP), it.push({ label: 'main' });
  // 1 quote buy
  writeCall('d06ca61f', [amountIn, 0x40n, 2n, W, T]);
  staticCall(R, 4 + 32 * 5, 0x80, 1);
  memCopy(0x60, RES + 32 * R_QBUY);
  // 2 buy
  writeCall('b6f9de95', [0n, 0x80n, S, DEADLINE, 2n, W, T]);
  call(R, amountIn, 4 + 32 * 7, 2, R_BUYGAS);
  // 3 balanceOf
  writeCall('70a08231', [S]);
  staticCall(T, 0x24, 0x20, 3);
  memCopy(0, RES + 32 * R_GOT);
  // 4 zero tokens?
  p(RES + 32 * R_GOT), op(OP.MLOAD, OP.ISZERO), it.push({ ref: 'f4' }), op(OP.JUMPI);
  // 5 approve
  writeCall('095ea7b3', [R, MAXU]);
  call(T, 0n, 0x44, 5);
  // 6 quote sell (amount patched from memory)
  writeCall('d06ca61f', [0n, 0x40n, 2n, T, W]);
  memCopy(RES + 32 * R_GOT, CD + 4);
  staticCall(R, 4 + 32 * 5, 0x80, 6);
  memCopy(0x60, RES + 32 * R_QSELL);
  // 7 sell everything
  op(OP.SELFBALANCE), p(PRE), op(OP.MSTORE);
  writeCall('791ac947', [0n, 0n, 0xa0n, S, DEADLINE, 2n, T, W]);
  memCopy(RES + 32 * R_GOT, CD + 4);
  call(R, 0n, 4 + 32 * 8, 7, R_SELLGAS);
  p(PRE), op(OP.MLOAD, OP.SELFBALANCE, OP.SUB), p(RES + 32 * R_BACK), op(OP.MSTORE);
  // 8 balance left
  writeCall('70a08231', [S]);
  staticCall(T, 0x24, 0x20, 8);
  memCopy(0, RES + 32 * R_LEFT);
  p(0x100), p(RES), op(OP.RETURN);
  for (let s = 1; s <= 8; s++) it.push({ label: `f${s}` }), p(s), it.push({ ref: 'fail' }), op(OP.JUMP);
  // failure: stage into word 0, keep the measured words, append [revertLen, revertData…]
  it.push({ label: 'fail' });
  p(RES), op(OP.MSTORE);
  op(OP.RETURNDATASIZE), p(RES + 0x100), op(OP.MSTORE);
  op(OP.RETURNDATASIZE), p(0), p(RES + 0x120), op(OP.RETURNDATACOPY);
  op(OP.RETURNDATASIZE), p(0x120), op(OP.ADD), p(RES), op(OP.RETURN);
  return assemble(it);
}

export interface SimResult {
  ok: boolean;
  stage: number;
  stageName: string;
  error?: string;
  amountIn: bigint;
  quotedBuy: bigint;
  got: bigint;
  quotedSell: bigint;
  back: bigint;
  left: bigint;
  buyGas: number;
  sellGas: number;
  /** Derived, percent. */
  buyTax?: number;
  sellTax?: number;
  roundTripPct?: number;
}

const ratioPct = (a: bigint, b: bigint): number => (b > 0n ? Number((a * 1_000_000n) / b) / 10_000 : 0);
const clampTax = (x: number) => Math.max(0, Math.min(100, Math.round(x * 100) / 100));

/** Decodes the simulation contract's return data. */
export function decodeSim(data: string, amountIn: bigint): SimResult {
  const stage = Number(word(data, 0));
  const r: SimResult = { ok: stage === 0, stage, stageName: SIM_STAGES[stage] ?? `stage ${stage}`, amountIn, got: word(data, R_GOT), buyGas: Number(word(data, R_BUYGAS)), quotedSell: word(data, R_QSELL), back: word(data, R_BACK), sellGas: Number(word(data, R_SELLGAS)), left: word(data, R_LEFT), quotedBuy: word(data, R_QBUY) };
  if (stage !== 0) {
    const len = Number(word(data, 8));
    const rev = data.replace(/^0x/, '').slice(9 * 64, 9 * 64 + len * 2);
    r.error = stage === 4 ? 'the buy delivered 0 tokens' : decodeRevert(rev);
    if (stage > 3 && r.quotedBuy > 0n) r.buyTax = clampTax(100 - ratioPct(r.got, r.quotedBuy));
    return r;
  }
  if (r.quotedBuy > 0n) r.buyTax = clampTax(100 - ratioPct(r.got, r.quotedBuy));
  if (r.quotedSell > 0n) r.sellTax = clampTax(100 - ratioPct(r.back, r.quotedSell));
  if (amountIn > 0n) r.roundTripPct = clampTax(100 - ratioPct(r.back, amountIn));
  return r;
}

// ── Chain config ────────────────────────────────────────────────────────────

interface EvmCfg {
  rpcs: string[];
  router?: string;
  factory?: string;
  weth?: string;
  dex?: string;
  native: string;
  /** LP fee per swap, percent. */
  lpFee?: number;
}
export const EVM: Record<string, EvmCfg> = {
  ethereum: { rpcs: ['https://ethereum-rpc.publicnode.com'], router: '0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D', factory: '0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f', weth: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', dex: 'Uniswap V2', native: 'ETH', lpFee: 0.3 },
  bsc: { rpcs: ['https://bsc-rpc.publicnode.com', 'https://bsc-dataseed.bnbchain.org'], router: '0x10ED43C718714eb63d5aA57B78B54704E256024E', factory: '0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73', weth: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c', dex: 'PancakeSwap V2', native: 'BNB', lpFee: 0.25 },
  base: { rpcs: ['https://base-rpc.publicnode.com', 'https://mainnet.base.org'], router: '0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24', factory: '0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6', weth: '0x4200000000000000000000000000000000000006', dex: 'Uniswap V2', native: 'ETH', lpFee: 0.3 },
  arbitrum: { rpcs: ['https://arbitrum-one-rpc.publicnode.com'], router: '0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24', factory: '0xf1D7CC64Fb4452F05c498126312eBE29f30Fbcf9', weth: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1', dex: 'Uniswap V2', native: 'ETH', lpFee: 0.3 },
  polygon: { rpcs: ['https://polygon-bor-rpc.publicnode.com'], router: '0xa5E0829CaCEd8fFDD4De3c43696c57F7D7A678ff', factory: '0x5757371414417b8C6CAad45bAeF941aBc7d3Ab32', weth: '0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270', dex: 'QuickSwap V2', native: 'POL', lpFee: 0.3 },
  optimism: { rpcs: ['https://optimism-rpc.publicnode.com'], router: '0x4A7b5Da61326A6379179b40d00F57E5bbDC962c2', factory: '0x0c3c1c532F1e39EdF36BE9Fe0bE1410313E074Bf', weth: '0x4200000000000000000000000000000000000006', dex: 'Uniswap V2', native: 'ETH', lpFee: 0.3 },
  linea: { rpcs: ['https://linea-rpc.publicnode.com'], router: '0x2ABf469074dc0b54d793850807E6eb5Faf2625b1', factory: '0xFbc12984689e5f15626Bad03Ad60160Fe98B303C', weth: '0xe5D7C2a44FfDDf6b295A15c148167daaAf5Cf34f', dex: 'SushiSwap V2', native: 'ETH', lpFee: 0.3 },
  avalanche: { rpcs: ['https://avalanche-c-chain-rpc.publicnode.com'], native: 'AVAX' },
};
const SOL_RPCS = ['https://solana-rpc.publicnode.com', 'https://api.mainnet-beta.solana.com'];
const JUP = 'https://lite-api.jup.ag/swap/v1/quote';
const WSOL = 'So11111111111111111111111111111111111111112';
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
/** Fake addresses used only inside eth_call (never funded on chain). */
export const SIM_SELF = '0x5e11fe5700000000000000000000000000c0ffee';
const SIM_FROM = '0x5e11fe5700000000000000000000000000000b0b';
const ZERO = `0x${'0'.repeat(40)}`;

const MIN = 60_000;
const TTL = 2 * MIN;

async function rpcBatch(urls: string[], calls: Array<{ method: string; params: unknown[] }>, ttl = TTL): Promise<Array<{ result?: unknown; error?: { message?: string; data?: unknown } }>> {
  const body = JSON.stringify(calls.map((c, i) => ({ jsonrpc: '2.0', id: i + 1, method: c.method, params: c.params })));
  let last: unknown;
  for (const url of urls) {
    try {
      const raw = await getJson(url, ttl, { body, cacheKey: `rpc:${url}:${body}` });
      const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [];
      const byId = new Map<number, { result?: unknown; error?: { message?: string } }>();
      for (const x of list as Array<{ id?: number; result?: unknown; error?: { message?: string } }>) if (x && typeof x.id === 'number') byId.set(x.id, x);
      if (!byId.size) throw new Error('empty RPC answer');
      return calls.map((_, i) => byId.get(i + 1) ?? { error: { message: 'missing' } });
    } catch (e) {
      last = e;
    }
  }
  throw last instanceof Error ? last : new Error('RPC failed');
}
async function rpc(urls: string[], method: string, params: unknown[], ttl = TTL): Promise<unknown> {
  const [r] = await rpcBatch(urls, [{ method, params }], ttl);
  if (r.error) throw new Error(r.error.message ?? 'RPC error');
  return r.result;
}
const ethCall = (to: string, data: string) => ({ method: 'eth_call', params: [{ to, data }, 'latest'] });

// ── EVM view probes ─────────────────────────────────────────────────────────

interface Probe {
  sig: string;
  sel: string;
  kind: 'pause' | 'trading' | 'blacklist' | 'maxTx' | 'maxWallet' | 'delay';
  arg?: boolean;
}
export const PROBES: Probe[] = [
  { sig: 'paused()', sel: '5c975abb', kind: 'pause' },
  { sig: 'tradingEnabled()', sel: '4ada218b', kind: 'trading' },
  { sig: 'tradingOpen()', sel: 'ffb54a99', kind: 'trading' },
  { sig: 'tradingActive()', sel: 'bbc0c742', kind: 'trading' },
  { sig: 'isTradingEnabled()', sel: '064a59d0', kind: 'trading' },
  { sig: 'isBlacklisted(address)', sel: 'fe575a87', kind: 'blacklist', arg: true },
  { sig: 'blacklist(address)', sel: 'f9f92be4', kind: 'blacklist', arg: true },
  { sig: 'isBlackListed(address)', sel: 'e47d6060', kind: 'blacklist', arg: true },
  { sig: '_isBlacklisted(address)', sel: '1cdd3be3', kind: 'blacklist', arg: true },
  { sig: 'bots(address)', sel: 'bfd79284', kind: 'blacklist', arg: true },
  { sig: 'isBot(address)', sel: '3bbac579', kind: 'blacklist', arg: true },
  { sig: '_maxTxAmount()', sel: '7d1db4a5', kind: 'maxTx' },
  { sig: 'maxTxAmount()', sel: '8c0b5e22', kind: 'maxTx' },
  { sig: 'maxTransactionAmount()', sel: 'c8c8ebe4', kind: 'maxTx' },
  { sig: '_maxWalletSize()', sel: '8f9a55c0', kind: 'maxWallet' },
  { sig: 'maxWallet()', sel: 'f8b45b05', kind: 'maxWallet' },
  { sig: 'maxWalletAmount()', sel: 'aa4bde28', kind: 'maxWallet' },
  { sig: '_maxWalletAmount()', sel: '6c0a24eb', kind: 'maxWallet' },
  { sig: 'maxWalletSize()', sel: '8f3fa860', kind: 'maxWallet' },
  { sig: 'transferDelayEnabled()', sel: 'c876d0b9', kind: 'delay' },
  { sig: 'cooldownEnabled()', sel: 'a985ceef', kind: 'delay' },
];

export interface ProbeFacts {
  paused?: boolean;
  tradingOff?: string;
  blacklistFns: string[];
  maxTxPct?: number;
  maxWalletPct?: number;
  delay: string[];
}

/** Interprets probe answers (32-byte words or errors) against total supply. */
export function interpretProbes(answers: Array<string | undefined>, totalSupply: bigint): ProbeFacts {
  const f: ProbeFacts = { blacklistFns: [], delay: [] };
  PROBES.forEach((pr, i) => {
    const a = answers[i];
    if (!a || a.replace(/^0x/, '').length !== 64) return; // not implemented / reverted / odd fallback
    const v = BigInt(a);
    if (pr.kind === 'pause') f.paused = v === 1n ? true : v === 0n ? false : f.paused;
    else if (pr.kind === 'trading' && v === 0n) f.tradingOff = pr.sig;
    else if (pr.kind === 'blacklist' && v <= 1n) f.blacklistFns.push(pr.sig);
    else if ((pr.kind === 'maxTx' || pr.kind === 'maxWallet') && totalSupply > 0n && v > 0n && v < totalSupply) {
      const pct = ratioPct(v, totalSupply);
      if (pr.kind === 'maxTx') f.maxTxPct = Math.min(f.maxTxPct ?? 100, pct);
      else f.maxWalletPct = Math.min(f.maxWalletPct ?? 100, pct);
    } else if (pr.kind === 'delay' && v === 1n) f.delay.push(pr.sig);
  });
  return f;
}

// ── Solana mint ─────────────────────────────────────────────────────────────

export interface MintFacts {
  token2022: boolean;
  mintAuthority?: string;
  freezeAuthority?: string;
  transferFeeBps?: number;
  transferFeeAuthority?: string;
  transferHook?: string;
  permanentDelegate?: string;
  nonTransferable?: boolean;
  defaultFrozen?: boolean;
  pausable?: { paused: boolean; authority?: string };
  extensions: string[];
}

type J = Record<string, unknown>;
const o = (v: unknown): J => (v && typeof v === 'object' && !Array.isArray(v) ? (v as J) : {});
const s = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** getAccountInfo(jsonParsed) of a mint → authorities + Token-2022 extensions. */
export function parseMint(raw: unknown): MintFacts | undefined {
  const value = o(o(raw).value);
  const parsed = o(o(value.data).parsed);
  if (parsed.type !== 'mint') return undefined;
  const info = o(parsed.info);
  const f: MintFacts = { token2022: value.owner === TOKEN_2022, mintAuthority: s(info.mintAuthority), freezeAuthority: s(info.freezeAuthority), extensions: [] };
  for (const e of Array.isArray(info.extensions) ? info.extensions : []) {
    const ext = s(o(e).extension) ?? '';
    const st = o(o(e).state);
    f.extensions.push(ext);
    if (ext === 'transferFeeConfig') {
      const now = o(st.newerTransferFee);
      f.transferFeeBps = Number(now.transferFeeBasisPoints ?? o(st.olderTransferFee).transferFeeBasisPoints ?? 0);
      f.transferFeeAuthority = s(st.transferFeeConfigAuthority);
    } else if (ext === 'transferHook') f.transferHook = s(st.programId) ?? 'set';
    else if (ext === 'permanentDelegate') f.permanentDelegate = s(st.delegate);
    else if (ext === 'nonTransferable') f.nonTransferable = true;
    else if (ext === 'defaultAccountState') f.defaultFrozen = st.accountState === 'frozen';
    else if (ext === 'pausableConfig' || ext === 'pausable') f.pausable = { paused: st.paused === true, authority: s(st.authority) };
  }
  if (f.transferHook === 'set') f.transferHook = undefined;
  return f;
}

export interface JupQuote {
  inAmount: bigint;
  outAmount: bigint;
  impactPct: number;
  route: string;
}
export function parseJup(raw: unknown): JupQuote | undefined {
  const j = o(raw);
  if (typeof j.outAmount !== 'string' || !/^\d+$/.test(j.outAmount)) return undefined;
  const plan = Array.isArray(j.routePlan) ? j.routePlan : [];
  return {
    inAmount: BigInt(String(j.inAmount ?? '0').replace(/\D/g, '') || '0'),
    outAmount: BigInt(j.outAmount),
    impactPct: Number(j.priceImpactPct ?? 0) * 100,
    route: [...new Set(plan.map((p) => s(o(o(p).swapInfo).label)).filter(Boolean))].join(' → ') || 'route',
  };
}

// ── Verdict ─────────────────────────────────────────────────────────────────

export function verdictOf(reasons: readonly Reason[]): Verdict {
  if (reasons.some((r) => r.level === 'fail')) return 'FAIL';
  if (reasons.some((r) => r.level === 'warn')) return 'WARN';
  return 'PASS';
}

const r2 = (x: number) => Math.round(x * 100) / 100;

/** Adds tax / round-trip reasons from the best measurement available. */
function taxReasons(rep: SellReport, add: (l: Level, t: string, src: string) => void, src: string) {
  if (rep.sellTax !== undefined) {
    if (rep.sellTax >= 50) add('fail', `Sell tax ${rep.sellTax}%: most of a sale is taken`, src);
    else if (rep.sellTax >= 10) add('warn', `High sell tax ${rep.sellTax}%`, src);
  }
  if (rep.buyTax !== undefined) {
    if (rep.buyTax >= 50) add('fail', `Buy tax ${rep.buyTax}%`, src);
    else if (rep.buyTax >= 10) add('warn', `High buy tax ${rep.buyTax}%`, src);
  }
  if (rep.roundTripPct !== undefined) {
    if (rep.roundTripPct >= 60) add('fail', `Buy then sell loses ${rep.roundTripPct}%`, src);
    else if (rep.roundTripPct >= 15) add('warn', `Buy then sell loses ${rep.roundTripPct}%`, src);
  }
}

/** Owner-power / limit flags shared by GoPlus EVM and probes. */
function secReasons(sec: Partial<Security>, add0: (l: Level, t: string, src: string) => void, src: string) {
  // Owner-only switches are moot once ownership is renounced (unless it can be reclaimed / is hidden).
  const moot = sec.ownerRenounced === true && !sec.hiddenOwner && !sec.canTakeBackOwnership;
  const OWNER = /^Owner can|^Whitelist|^Trading cooldown/;
  const add = (l: Level, t: string, s2: string) => (moot && l === 'warn' && OWNER.test(t) ? add0('info', `${t} (owner renounced: inactive)`, s2) : add0(l, t, s2));
  if (sec.isHoneypot) add('fail', 'Flagged as honeypot', src);
  if (sec.cannotSell) add('fail', 'Cannot sell all tokens', src);
  if (sec.cannotBuy) add('fail', 'Cannot buy', src);
  if (sec.transferPausable) add('warn', 'Owner can pause transfers', src);
  if (sec.blacklist) add('warn', 'Owner can blacklist wallets', src);
  if (sec.taxModifiable) add('warn', 'Owner can change taxes', src);
  if (sec.tradingCooldown) add('warn', 'Trading cooldown between trades', src);
  if (sec.ownerChangeBalance) add('fail', 'Owner can change balances', src);
  if (sec.hiddenOwner) add('warn', 'Hidden owner', src);
  if (sec.canTakeBackOwnership) add('warn', 'Ownership can be reclaimed', src);
  if (sec.selfdestruct) add('warn', 'Contract can self-destruct', src);
  if (sec.antiWhaleModifiable) add('warn', 'Owner can change max-tx / max-wallet limits', src);
  if (sec.whitelist) add('warn', 'Whitelist: only listed wallets may trade at times', src);
  if (sec.proxy) add('warn', 'Upgradeable proxy: logic can be replaced', src);
  if (sec.mintable) add('warn', 'Supply can be minted', src);
  if (sec.honeypotSameCreator) add('warn', 'Creator made honeypots before', src);
}

// ── EVM test ────────────────────────────────────────────────────────────────

async function evmSim(cfg: EvmCfg, token: string): Promise<{ sim?: SimResult; skip?: string; pool?: string }> {
  if (!cfg.router || !cfg.factory || !cfg.weth) return { skip: 'no V2 router configured for this chain' };
  const [pairR] = await rpcBatch(cfg.rpcs, [ethCall(cfg.factory, encodeCall('e6a43905', [addrWord(cfg.weth), addrWord(token)]))]);
  const pair = typeof pairR.result === 'string' ? `0x${pairR.result.slice(-40)}` : ZERO;
  if (pair === ZERO) return { skip: `no ${cfg.dex} pool with ${cfg.native} (token may trade on V3 / other DEX only)` };
  const reserve = BigInt((await rpc(cfg.rpcs, 'eth_call', [{ to: cfg.weth, data: encodeCall('70a08231', [addrWord(pair)]) }, 'latest'])) as string);
  if (reserve === 0n) return { skip: 'pool is empty', pool: pair };
  let amountIn = reserve / 1000n; // ~0.1% of the pool → small impact
  if (amountIn < 10n ** 13n) amountIn = 10n ** 13n;
  if (amountIn > 5n * 10n ** 18n) amountIn = 5n * 10n ** 18n;
  const code = buildSimCode(cfg.router, cfg.weth, token, SIM_SELF, amountIn);
  const res = await rpc(cfg.rpcs, 'eth_call', [{ from: SIM_FROM, to: SIM_SELF, data: '0x01', gas: '0x1c9c380' }, 'latest', { [SIM_SELF]: { code, balance: `0x${(100n * 10n ** 18n).toString(16)}` } }], MIN);
  if (typeof res !== 'string') throw new Error('odd eth_call answer');
  return { sim: decodeSim(res, amountIn), pool: pair };
}

async function evmProbes(cfg: EvmCfg, token: string): Promise<{ facts: ProbeFacts; symbol?: string }> {
  const calls = [ethCall(token, encodeCall('18160ddd')), ethCall(token, encodeCall('95d89b41')), ...PROBES.map((p) => ethCall(token, encodeCall(p.sel, p.arg ? [addrWord(SIM_FROM)] : [])))];
  const out = await rpcBatch(cfg.rpcs, calls);
  const res = out.map((x) => (typeof x.result === 'string' && !x.error ? x.result : undefined));
  const supply = res[0] && res[0].length >= 66 ? BigInt(res[0].slice(0, 66)) : 0n;
  let symbol: string | undefined;
  const sy = res[1]?.replace(/^0x/, '');
  if (sy && sy.length >= 192) {
    const len = Number(BigInt(`0x${sy.slice(64, 128)}`));
    symbol = (sy.slice(128, 128 + len * 2).match(/../g) ?? []).map((b) => String.fromCharCode(parseInt(b, 16))).join('').replace(/[^\x20-\x7e]/g, '') || undefined;
  }
  return { facts: interpretProbes(res.slice(2), supply), symbol };
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function testEvm(chainId: string, address: string): Promise<SellReport> {
  const c = chainOf(chainId);
  const cfg = EVM[chainId];
  const rep: SellReport = { chainId, address, at: Date.now(), verdict: 'PASS', reasons: [], tests: [] };
  const add = (level: Level, text: string, source: string) => rep.reasons.push({ level, text, source });
  const [simR, probeR, hpR, gpR] = await Promise.allSettled([
    cfg ? evmSim(cfg, address) : Promise.resolve({ skip: 'no public RPC configured' } as { sim?: SimResult; skip?: string; pool?: string }),
    cfg ? evmProbes(cfg, address) : Promise.reject(new Error('no public RPC configured')),
    c.honeypotIs ? getJson(`https://api.honeypot.is/v2/IsHoneypot?address=${address}&chainID=${c.evm}`, 5 * MIN, { allow4xx: true }) : Promise.reject(new Error('not covered')),
    c.goplus && c.goplus !== 'solana' ? getJson(`https://api.gopluslabs.io/api/v1/token_security/${c.goplus}?contract_addresses=${encodeURIComponent(address)}`, 5 * MIN) : Promise.reject(new Error('not covered')),
  ]);
  let simSell: boolean | undefined;
  // 1 own simulation
  const SIM = 'On-chain simulation';
  if (simR.status === 'fulfilled' && simR.value.sim) {
    const sim = simR.value.sim;
    const native = cfg?.native ?? 'coin';
    if (sim.ok) {
      rep.canBuy = true;
      rep.canSell = sim.back > 0n;
      simSell = rep.canSell;
      rep.buyTax = sim.buyTax;
      rep.sellTax = sim.sellTax;
      rep.roundTripPct = sim.roundTripPct;
      rep.buyGas = sim.buyGas;
      rep.sellGas = sim.sellGas;
      const amt = Number(sim.amountIn) / 1e18;
      rep.tests.push({ name: SIM, ok: true, detail: `${cfg?.dex}: bought with ${amt.toPrecision(3)} ${native} and sold everything back in one eth_call (state override, nothing broadcast). Round trip −${sim.roundTripPct}% incl. ~${r2((cfg?.lpFee ?? 0.3) * 2)}% LP fees.` });
      if (sim.left > 0n && sim.got > 0n && ratioPct(sim.left, sim.got) > 1) add('warn', `Only part of the tokens could be sold (${r2(100 - ratioPct(sim.left, sim.got))}%)`, SIM);
      if (!rep.canSell) add('fail', 'Sell returned nothing', SIM);
      taxReasons(rep, add, SIM);
    } else {
      const why = `${sim.stageName} failed: ${sim.error}`;
      rep.tests.push({ name: SIM, ok: false, detail: why });
      if (sim.stage >= 5) {
        rep.canBuy = true;
        rep.canSell = false;
        simSell = false;
        rep.buyTax = sim.buyTax;
        rep.buyGas = sim.buyGas || undefined;
        add('fail', `Buy works but the ${sim.stage === 5 ? 'approve' : 'sell'} reverts (${sim.error})`, SIM);
        if (sim.buyTax !== undefined && sim.buyTax >= 50) add('fail', `Buy tax ${sim.buyTax}%: the buy delivered almost nothing`, SIM);
      } else if (sim.stage === 2 || sim.stage === 4) {
        rep.canBuy = false;
        add('warn', `Simulated buy failed (${sim.error}). Trading may be off, or the token blocks contract buyers`, SIM);
      } else add('info', why, SIM);
    }
  } else {
    const why = simR.status === 'fulfilled' ? (simR.value.skip ?? 'skipped') : `RPC error: ${errText(simR.reason)}`;
    rep.tests.push({ name: SIM, ok: simR.status === 'fulfilled' ? undefined : false, detail: why });
  }
  // 2 probes
  const PR = 'Contract view probes';
  if (probeR.status === 'fulfilled') {
    const f = probeR.value.facts;
    rep.symbol = probeR.value.symbol;
    rep.maxTxPct = f.maxTxPct;
    rep.maxWalletPct = f.maxWalletPct;
    const found: string[] = [];
    if (f.paused) add('fail', 'paused() = true: transfers are paused', PR), found.push('paused');
    if (f.tradingOff) add('fail', `${f.tradingOff} = false: trading not enabled yet`, PR), found.push('trading off');
    if (f.blacklistFns.length) add('warn', `Has a blacklist function (${f.blacklistFns.join(', ')})`, PR), found.push('blacklist');
    if (f.maxTxPct !== undefined) add(f.maxTxPct < 0.5 ? 'warn' : 'info', `Max transaction ${r2(f.maxTxPct)}% of supply`, PR), found.push('max tx');
    if (f.maxWalletPct !== undefined) add(f.maxWalletPct < 0.5 ? 'warn' : 'info', `Max wallet ${r2(f.maxWalletPct)}% of supply`, PR), found.push('max wallet');
    if (f.delay.length) add('warn', `Transfer delay / cooldown on (${f.delay.join(', ')})`, PR), found.push('cooldown');
    rep.tests.push({ name: PR, ok: true, detail: `${PROBES.length} common view functions checked${found.length ? `: ${found.join(', ')}` : ', none set'}. Custom-named switches are not detectable this way.` });
  } else rep.tests.push({ name: PR, ok: cfg ? false : undefined, detail: errText(probeR.reason) });
  // 3 honeypot.is
  const HP = 'honeypot.is';
  if (hpR.status === 'fulfilled') {
    const h = parseHoneypotIs(hpR.value);
    const sim = o(o(hpR.value).simulationResult);
    if (h) {
      rep.tests.push({ name: HP, ok: true, detail: `Simulation ${h.simulationOk === false ? 'failed' : 'ran'}${h.buyTax !== undefined ? ` · buy ${r2(h.buyTax)}% / sell ${r2(h.sellTax ?? 0)}%` : ''}${h.hpRisk ? ` · risk ${h.hpRisk}` : ''}` });
      if (h.isHoneypot) add('fail', 'honeypot.is: HONEYPOT (simulated sell failed)', HP);
      if (h.simulationOk === false) add('warn', 'honeypot.is could not simulate a trade', HP);
      if (rep.buyTax === undefined && h.buyTax !== undefined) rep.buyTax = r2(h.buyTax);
      if (rep.sellTax === undefined && h.sellTax !== undefined) rep.sellTax = r2(h.sellTax);
      if (h.transferTax !== undefined) rep.transferTax = r2(h.transferTax);
      if (rep.buyGas === undefined && Number(sim.buyGas)) rep.buyGas = Number(sim.buyGas);
      if (rep.sellGas === undefined && Number(sim.sellGas)) rep.sellGas = Number(sim.sellGas);
      if (rep.canBuy === undefined && h.simulationOk) rep.canBuy = true;
      if (rep.canSell === undefined && h.isHoneypot !== undefined) rep.canSell = !h.isHoneypot;
      if (simSell === undefined) taxReasons({ ...rep, roundTripPct: undefined }, add, HP);
      for (const fl of h.risks ?? []) if (fl.level === 'danger') add('warn', fl.description ?? fl.name, HP);
      const hasMax = Object.keys(sim).some((k) => /^max/i.test(k));
      if (hasMax) add('warn', 'Max buy / sell limits detected', HP);
    } else rep.tests.push({ name: HP, ok: false, detail: 'no data for this token' });
  } else rep.tests.push({ name: HP, ok: c.honeypotIs ? false : undefined, detail: errText(hpR.reason) });
  // 4 GoPlus
  const GP = 'GoPlus';
  if (gpR.status === 'fulfilled') {
    const g = parseGoPlusEvm(gpR.value);
    if (g) {
      rep.tests.push({ name: GP, ok: true, detail: 'Owner powers / tax flags read' });
      secReasons(g, add, GP);
      if (rep.buyTax === undefined && g.buyTax !== undefined) rep.buyTax = r2(g.buyTax);
      if (rep.sellTax === undefined && g.sellTax !== undefined) rep.sellTax = r2(g.sellTax);
      if (rep.canSell === undefined && g.cannotSell !== undefined) rep.canSell = !g.cannotSell && !g.isHoneypot;
    } else rep.tests.push({ name: GP, ok: false, detail: 'no data for this token' });
  } else rep.tests.push({ name: GP, ok: c.goplus ? false : undefined, detail: errText(gpR.reason) });
  if (simSell === true && rep.reasons.some((x) => x.source !== SIM && /honeypot|cannot sell/i.test(x.text))) add('info', 'Our own simulation sold fine right now; providers disagree — the sell may be blocked for some wallets or later', SIM);
  if (rep.canSell === undefined) add('warn', 'No sell test could run: unverified', 'Summary');
  rep.verdict = verdictOf(rep.reasons);
  return rep;
}

// ── Solana test ─────────────────────────────────────────────────────────────

const LAMPORTS = 100_000_000n; // 0.1 SOL

export async function testSolana(mint: string): Promise<SellReport> {
  const rep: SellReport = { chainId: 'solana', address: mint, at: Date.now(), verdict: 'PASS', reasons: [], tests: [] };
  const add = (level: Level, text: string, source: string) => rep.reasons.push({ level, text, source });
  const [mintR, buyR, gpR, rcR] = await Promise.allSettled([
    rpc(SOL_RPCS, 'getAccountInfo', [mint, { encoding: 'jsonParsed' }]).then((v) => parseMint({ value: v && typeof v === 'object' && 'value' in (v as J) ? (v as J).value : v })),
    getJson(`${JUP}?inputMint=${WSOL}&outputMint=${encodeURIComponent(mint)}&amount=${LAMPORTS}&slippageBps=5000`, MIN, { allow4xx: true }),
    getJson(`https://api.gopluslabs.io/api/v1/solana/token_security?contract_addresses=${encodeURIComponent(mint)}`, 5 * MIN),
    getJson(`https://api.rugcheck.xyz/v1/tokens/${encodeURIComponent(mint)}/report/summary`, 5 * MIN, { allow4xx: true }),
  ]);
  // 1 mint account
  const MI = 'Mint account (RPC)';
  let fee = 0;
  if (mintR.status === 'fulfilled' && mintR.value) {
    const m = mintR.value;
    rep.tests.push({ name: MI, ok: true, detail: `${m.token2022 ? 'Token-2022' : 'SPL Token'}${m.extensions.length ? ` · extensions: ${m.extensions.join(', ')}` : ''}` });
    if (m.freezeAuthority) add('warn', 'Freeze authority set: your token account can be frozen (sells blocked)', MI);
    if (m.mintAuthority) add('warn', 'Mint authority set: supply can be inflated', MI);
    if (m.nonTransferable) add('fail', 'Non-transferable token: cannot be sold', MI);
    if (m.defaultFrozen) add('fail', 'New token accounts start frozen', MI);
    if (m.pausable?.paused) add('fail', 'Token is paused', MI);
    else if (m.pausable) add('warn', 'Pausable: an authority can pause all transfers', MI);
    if (m.permanentDelegate) add('fail', 'Permanent delegate: an authority can move or burn your tokens', MI);
    if (m.transferHook) add('warn', 'Transfer hook: custom program runs on every transfer (can block sells)', MI);
    if (m.transferFeeBps !== undefined) {
      fee = m.transferFeeBps / 100;
      rep.transferTax = fee;
      if (fee >= 10) add(fee >= 50 ? 'fail' : 'warn', `Transfer fee ${fee}%`, MI);
      if (m.transferFeeAuthority) add('warn', 'Transfer fee can be raised by its authority', MI);
    }
  } else rep.tests.push({ name: MI, ok: false, detail: mintR.status === 'rejected' ? errText(mintR.reason) : 'not a token mint' });
  // 2 Jupiter round trip
  const JU = 'Jupiter quote';
  const buy = buyR.status === 'fulfilled' ? parseJup(buyR.value) : undefined;
  if (buy && buy.outAmount > 0n) {
    rep.canBuy = true;
    try {
      const sellRaw = await getJson(`${JUP}?inputMint=${encodeURIComponent(mint)}&outputMint=${WSOL}&amount=${buy.outAmount}&slippageBps=5000`, MIN, { allow4xx: true });
      const sell = parseJup(sellRaw);
      if (sell && sell.outAmount > 0n) {
        rep.canSell = true;
        rep.roundTripPct = clampTax(100 - ratioPct(sell.outAmount, LAMPORTS));
        rep.tests.push({ name: JU, ok: true, detail: `0.1 SOL → token via ${buy.route}, back via ${sell.route}: −${rep.roundTripPct}% implied (quotes only, not an executed transaction).` });
        taxReasons(rep, add, JU);
      } else {
        rep.canSell = false;
        const err = s(o(sellRaw).error) ?? s(o(sellRaw).errorCode) ?? 'no route';
        rep.tests.push({ name: JU, ok: false, detail: `Buy route found, sell: ${err}` });
        add('fail', `No sell route back to SOL (${err})`, JU);
      }
    } catch (e) {
      rep.tests.push({ name: JU, ok: false, detail: `sell quote: ${errText(e)}` });
    }
  } else {
    const err = buyR.status === 'fulfilled' ? (s(o(buyR.value).error) ?? 'no route') : errText(buyR.reason);
    rep.tests.push({ name: JU, ok: false, detail: `No buy route: ${err}` });
    add('warn', `No Jupiter route to buy (${err})`, JU);
  }
  // 3 GoPlus + RugCheck
  if (gpR.status === 'fulfilled') {
    const g = parseGoPlusSolana(gpR.value);
    if (g) {
      rep.tests.push({ name: 'GoPlus', ok: true, detail: 'Authorities / transfer fee flags read' });
      if (g.ownerChangeBalance) add('fail', 'Balance-mutable authority: balances can be changed', 'GoPlus');
      if (g.cannotSell) add('fail', 'Non-transferable', 'GoPlus');
      if (g.closable) add('warn', 'Mint can be closed', 'GoPlus');
      if (g.taxModifiable) add('warn', 'Transfer fee can be upgraded', 'GoPlus');
      if (mintR.status !== 'fulfilled' || !mintR.value) {
        if (g.freezeAuthority) add('warn', 'Freeze authority set', 'GoPlus');
        if (g.mintable) add('warn', 'Mint authority set', 'GoPlus');
        if (g.transferHook) add('warn', 'Transfer hook set', 'GoPlus');
      }
    } else rep.tests.push({ name: 'GoPlus', ok: false, detail: 'no data for this token' });
  } else rep.tests.push({ name: 'GoPlus', ok: false, detail: errText(gpR.reason) });
  if (rcR.status === 'fulfilled') {
    const rc = parseRugCheck(rcR.value);
    if (rc) {
      rep.tests.push({ name: 'RugCheck', ok: true, detail: `${rc.risks?.length ?? 0} risk items${rc.rugScore !== undefined ? ` · score ${rc.rugScore}/100 (lower is safer)` : ''}` });
      for (const x of rc.risks ?? []) if (x.level === 'danger' && !/freeze|mint authority/i.test(x.name)) add('warn', `${x.name}${x.description ? ` — ${x.description}` : ''}`, 'RugCheck');
    } else rep.tests.push({ name: 'RugCheck', ok: false, detail: 'no data for this token' });
  } else rep.tests.push({ name: 'RugCheck', ok: false, detail: errText(rcR.reason) });
  if (rep.canSell === undefined) add('warn', 'No sell route could be checked: unverified', 'Summary');
  rep.verdict = verdictOf(rep.reasons);
  return rep;
}

/** Runs the right test for the chain. Unsupported chains get a WARN "not tested". */
export async function sellTest(chainId: string, address: string): Promise<SellReport> {
  const a = address.trim();
  if (chainId === 'solana' && isSolanaAddress(a)) return testSolana(a);
  if (isEvmAddress(a) && chainOf(chainId).evm) return testEvm(chainId, a);
  return { chainId, address: a, at: Date.now(), verdict: 'WARN', reasons: [{ level: 'warn', text: `No buy/sell test for ${chainOf(chainId).label} yet`, source: 'Summary' }], tests: [] };
}

// ── Change detection / alerts ───────────────────────────────────────────────

const RANK: Record<Verdict, number> = { PASS: 0, WARN: 1, FAIL: 2 };

/** Alerts worth showing when a re-test differs from the previous one (taxes changed, sell blocked, …). */
export function diffReports(prev: SellReport | undefined, next: SellReport): string[] {
  if (!prev) return [];
  const out: string[] = [];
  const tax = (k: 'buyTax' | 'sellTax' | 'transferTax', name: string) => {
    const a = prev[k], b = next[k];
    if (a !== undefined && b !== undefined && Math.abs(a - b) >= 1) out.push(`${name} ${a}% → ${b}%`);
  };
  tax('buyTax', 'Buy tax');
  tax('sellTax', 'Sell tax');
  tax('transferTax', 'Transfer tax');
  if (prev.canSell === true && next.canSell === false) out.push('Selling is now BLOCKED');
  if (prev.canBuy === true && next.canBuy === false) out.push('Buying now fails');
  if (prev.canSell === false && next.canSell === true) out.push('Selling works again');
  if (RANK[next.verdict] !== RANK[prev.verdict]) out.push(`Verdict ${prev.verdict} → ${next.verdict}`);
  const was = new Set(prev.reasons.filter((r) => r.level === 'fail').map((r) => r.text));
  for (const r of next.reasons) if (r.level === 'fail' && !was.has(r.text) && !out.length) out.push(r.text);
  if (prev.maxTxPct !== next.maxTxPct && (prev.maxTxPct !== undefined || next.maxTxPct !== undefined)) out.push(`Max tx ${prev.maxTxPct ?? 'none'} → ${next.maxTxPct ?? 'none'}% of supply`);
  return out;
}

// ── Auto-test monitor ───────────────────────────────────────────────────────

export interface Alert {
  at: number;
  chainId: string;
  address: string;
  symbol?: string;
  changes: string[];
}

export interface MonitorStore {
  reports: Record<string, SellReport>;
  alerts: Alert[];
  intervalMin: number;
  includeWatchlist: boolean;
}

export const tokenKey = (chainId: string, address: string) => `${chainId}:${chainId === 'solana' ? address : address.toLowerCase()}`;

/**
 * Re-runs tests for a dynamic set of tokens every `intervalMin` minutes, keeps the last report per token and emits
 * alerts on change. Storage is injected (localStorage in the app, a Map in tests).
 */
export class SellMonitor extends EventTarget {
  store: MonitorStore;
  private timer: ReturnType<typeof setInterval> | undefined;
  private running = new Set<string>();
  constructor(
    load: () => MonitorStore | undefined,
    private save: (s: MonitorStore) => void,
    private tokens: () => Array<{ chainId: string; address: string; symbol?: string }>,
    private run: (chainId: string, address: string) => Promise<SellReport> = sellTest,
  ) {
    super();
    this.store = { reports: {}, alerts: [], intervalMin: 10, includeWatchlist: true, ...(load() ?? {}) };
  }
  report(chainId: string, address: string): SellReport | undefined {
    return this.store.reports[tokenKey(chainId, address)];
  }
  isRunning(chainId: string, address: string): boolean {
    return this.running.has(tokenKey(chainId, address));
  }
  /** Tests one token now (de-duplicated while running); emits 'report' and maybe 'alert'. */
  async test(chainId: string, address: string, symbol?: string): Promise<SellReport> {
    const k = tokenKey(chainId, address);
    this.running.add(k);
    this.dispatchEvent(new CustomEvent('change'));
    try {
      const rep = await this.run(chainId, address);
      if (!rep.symbol && symbol) rep.symbol = symbol;
      const prev = this.store.reports[k];
      const changes = diffReports(prev, rep);
      this.store.reports[k] = rep;
      if (changes.length) {
        const a: Alert = { at: rep.at, chainId, address, symbol: rep.symbol ?? symbol, changes };
        this.store.alerts = [a, ...this.store.alerts].slice(0, 100);
        this.dispatchEvent(new CustomEvent('alert', { detail: a }));
      }
      this.save(this.store);
      return rep;
    } finally {
      this.running.delete(k);
      this.dispatchEvent(new CustomEvent('change'));
    }
  }
  /** Tests every tracked token whose report is missing or older than the interval. Sequential (rate limits). */
  async sweep(now = Date.now()): Promise<void> {
    for (const t of this.tokens()) {
      const r = this.report(t.chainId, t.address);
      if (r && now - r.at < this.store.intervalMin * MIN - 5000) continue;
      if (this.isRunning(t.chainId, t.address)) continue;
      try {
        await this.test(t.chainId, t.address, t.symbol);
      } catch {
        /* next sweep retries */
      }
    }
  }
  start(pollMs = 30_000): void {
    this.stop();
    void this.sweep();
    this.timer = setInterval(() => void this.sweep(), pollMs);
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
  setInterval(min: number): void {
    this.store.intervalMin = Math.max(1, Math.min(1440, Math.round(min)));
    this.save(this.store);
  }
}
