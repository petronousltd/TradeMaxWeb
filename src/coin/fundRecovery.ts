/**
 * Fund recovery for the Coin tab ("Recover funds"): helps a user get back THEIR OWN stuck funds by legitimate means
 * only. It reads the stuck contract (owner, verified source, bytecode) through the existing read-only layers and, when a
 * legitimate path exists, PREPARES an UNSIGNED transaction ({to, data, value}) that the user approves in their own
 * wallet.
 *
 * HARD SAFETY LINE: this module never signs, never sends, never connects a wallet and never touches a private key. It
 * prepares calldata only, and only for:
 *   1. owner-only rescue functions (withdraw / rescueETH / rescueTokens / sweep …) on a contract the user OWNS
 *      (contract owner() equals the user's wallet) — the funds go to the owner, i.e. the user;
 *   2. public self-service functions (claim / withdraw / emergencyWithdraw / redeem) that credit msg.sender — the caller
 *      receives their own entitlement.
 * It will NOT prepare anything that pulls funds from a third party or from a contract the user does not control, and it
 * offers no exploit. If the funds are stuck in a honeypot the user does not own, it says so plainly and points to the
 * realistic, legitimate options instead.
 *
 * Selectors are hard-coded and unit-tested against keccak256 of their signatures (tests/coinFundRecovery*.test.ts,
 * mirroring tests/coinSwap.test.ts). Calldata is built with the audited ABI encoder in src/coin/swap.ts.
 */
import { chainOf, isEvmAddress } from './chains';
import { functionsOf, stripComments } from './contractScan';
import { evmRpc, scanBytecode, scanExplorer, type ExplorerOpts, type ExplorerReport } from './explorers';
import { encodeFn } from './swap';

// ── Recovery function catalogue (selectors verified in tests) ───────────────

/** Signatures whose 4-byte selector = keccak256(sig)[0..4]; verified in tests/coinFundRecovery.test.ts. */
export const REC_SIGS = {
  withdraw: 'withdraw()',
  withdrawETH: 'withdrawETH()',
  withdrawAll: 'withdrawAll()',
  claim: 'claim()',
  claimTokens: 'claimTokens()',
  emergencyWithdraw: 'emergencyWithdraw()',
  redeem: 'redeem()',
  rescueETHnoarg: 'rescueETH()',
  recoverETH: 'recoverETH()',
  sweep: 'sweep()',
  rescueETH: 'rescueETH(uint256)',
  rescueToken: 'rescueToken(address)',
  recoverTokens: 'recoverTokens(address)',
  sweepToken: 'sweepToken(address)',
  rescueTokens: 'rescueTokens(address,uint256)',
  transfer: 'transfer(address,uint256)',
  balanceOf: 'balanceOf(address)',
} as const;
export type RecFn = keyof typeof REC_SIGS;
export const REC_SEL: Record<RecFn, string> = {
  withdraw: '3ccfd60b',
  withdrawETH: 'e086e5ec',
  withdrawAll: '853828b6',
  claim: '4e71d92d',
  claimTokens: '48c54b9d',
  emergencyWithdraw: 'db2e21bc',
  redeem: 'be040fb0',
  rescueETHnoarg: '20800a00',
  recoverETH: '0614117a',
  sweep: '35faa416',
  rescueETH: '9e252f00',
  rescueToken: '4460d3cf',
  recoverTokens: '16114acd',
  sweepToken: '1be19560',
  rescueTokens: '57376198',
  transfer: 'a9059cbb',
  balanceOf: '70a08231',
};

/** No-argument functions, split by who may legitimately call them. */
const OWNER_NOARG: RecFn[] = ['withdraw', 'withdrawETH', 'withdrawAll', 'emergencyWithdraw', 'rescueETHnoarg', 'recoverETH', 'sweep'];
const PUBLIC_NOARG: RecFn[] = ['claim', 'claimTokens', 'redeem'];
/** Owner-only functions that take a stuck-token (and amount) argument. */
const TOKEN_ARG: RecFn[] = ['rescueToken', 'recoverTokens', 'sweepToken', 'rescueTokens'];

const OWNER_MOD = /\b(onlyOwner|onlyRole|onlyAdmin|onlyOperator|onlyDev|onlyAuthorized|onlyManager|onlyGov\w*|auth)\b/;

// ── Model ───────────────────────────────────────────────────────────────────

export interface UnsignedTx {
  chainId: string;
  /** Target contract. */
  to: string;
  /** ABI-encoded calldata. */
  data: string;
  /** Native value to send with the call (always 0x0 for a recovery call). */
  value: string;
}
export interface RecoveryPath {
  fn: RecFn;
  /** Human label, e.g. "Withdraw native coin held by the contract (owner only)". */
  label: string;
  /** The exact call, e.g. "rescueTokens(0xToken, 1000000)". */
  call: string;
  tx: UnsignedTx;
  /** Who may call it. */
  access: 'owner' | 'public';
  confidence: 'high' | 'medium' | 'low';
  why: string;
}
export interface RecoveryPlan {
  input: string;
  chainId: string;
  contract: string;
  wallet: string;
  at: number;
  report: ExplorerReport;
  /** Does the contract's owner() equal the user's wallet? */
  isOwner: boolean;
  /** The user's token balance of this contract (ERC-20), when readable. */
  walletTokenBalance?: bigint;
  /** Native coin held by the contract (what a withdraw would move), when readable. */
  contractNativeBalance?: bigint;
  /** Recovery functions seen but gated to the owner (reported, not prepared) when the user is not the owner. */
  ownerOnlySeen: RecFn[];
  paths: RecoveryPath[];
  /** Honest, plain-language conclusion. */
  conclusion: string;
  /** Realistic legitimate options when there is no recoverable path. */
  options: string[];
  errors: Record<string, string>;
}

export interface RecoveryOpts extends ExplorerOpts {
  /** Address of a token stuck INSIDE the contract, for a rescueTokens(token, …) path (optional). */
  stuckToken?: string;
}

const lc = (a: string | undefined) => (a ?? '').toLowerCase();
const hexToBig = (h: unknown): bigint | undefined => {
  const s = typeof h === 'string' ? h : '';
  return /^0x[0-9a-fA-F]+$/.test(s) ? BigInt(s) : undefined;
};

// ── Function detection (pure) ───────────────────────────────────────────────

export interface FnInfo {
  fn: RecFn;
  /** Present in the deployed bytecode (PUSH4 dispatcher selector). */
  inBytecode: boolean;
  /** Found in verified source. */
  inSource: boolean;
  /** Source says it is owner / role gated (undefined = source not verified, so unknown). */
  ownerGated?: boolean;
}

/** Which recovery functions exist, from the deployed bytecode selectors and (if verified) the source. */
export function detectFunctions(selectors: Iterable<string>, source: string | undefined): FnInfo[] {
  const present = new Set([...selectors].map((s) => s.replace(/^0x/, '').toLowerCase()));
  const fns = source ? functionsOf(stripComments(source)) : [];
  const out: FnInfo[] = [];
  for (const fn of Object.keys(REC_SIGS) as RecFn[]) {
    if (fn === 'balanceOf' || fn === 'transfer') continue; // helpers, not recovery entry points
    const sel = REC_SEL[fn];
    const inBytecode = present.has(sel);
    const name = REC_SIGS[fn].slice(0, REC_SIGS[fn].indexOf('('));
    const srcFn = fns.find((f) => f.name === name);
    const inSource = !!srcFn;
    if (!inBytecode && !inSource) continue;
    const ownerGated = source === undefined ? undefined : srcFn ? OWNER_MOD.test(srcFn.header) || new RegExp(`${OWNER_MOD.source}`).test(srcFn.body.slice(0, 200)) : undefined;
    out.push({ fn, inBytecode, inSource, ownerGated });
  }
  return out;
}

// ── Build a path (pure) ─────────────────────────────────────────────────────

function pathFor(fn: RecFn, chainId: string, contract: string, opt: { amount?: bigint; token?: string }): RecoveryPath | undefined {
  let data: string;
  let call: string;
  let label: string;
  let access: 'owner' | 'public' = OWNER_NOARG.includes(fn) || TOKEN_ARG.includes(fn) ? 'owner' : 'public';
  if (PUBLIC_NOARG.includes(fn) || OWNER_NOARG.includes(fn)) {
    data = encodeFn(REC_SEL[fn]);
    call = `${REC_SIGS[fn]}`;
    label = access === 'owner' ? `${fn}() — pull funds held by the contract to the owner` : `${fn}() — claim your entitlement to your own wallet`;
  } else if (fn === 'rescueETH') {
    if (opt.amount === undefined) return undefined;
    data = encodeFn(REC_SEL.rescueETH, ['uint256'], [opt.amount]);
    call = `rescueETH(${opt.amount})`;
    label = 'rescueETH(amount) — pull the contract’s native balance to the owner';
  } else if (fn === 'rescueTokens') {
    if (!opt.token || opt.amount === undefined) return undefined;
    data = encodeFn(REC_SEL.rescueTokens, ['address', 'uint256'], [opt.token, opt.amount]);
    call = `rescueTokens(${opt.token}, ${opt.amount})`;
    label = 'rescueTokens(token, amount) — pull a stuck ERC-20 held by the contract to the owner';
  } else if (fn === 'rescueToken' || fn === 'recoverTokens' || fn === 'sweepToken') {
    if (!opt.token) return undefined;
    data = encodeFn(REC_SEL[fn], ['address'], [opt.token]);
    call = `${fn}(${opt.token})`;
    label = `${fn}(token) — pull a stuck ERC-20 held by the contract to the owner`;
  } else return undefined;
  return {
    fn,
    label,
    call,
    tx: { chainId, to: contract, data, value: '0x0' },
    access,
    confidence: access === 'owner' ? 'high' : 'low',
    why:
      access === 'owner'
        ? 'This is an owner-only rescue function and you are the contract owner, so this call is legitimate and sends the funds to you.'
        : 'This looks like a public self-service function that credits the caller (msg.sender = your wallet). Verify you actually qualify — if you do not, the call will simply revert and move nothing.',
  };
}

/** Prepare an unsigned ERC-20 transfer of the user's OWN tokens to a destination they choose (normal wallet action). */
export function prepareTokenTransfer(chainId: string, token: string, to: string, amount: bigint): RecoveryPath {
  return {
    fn: 'transfer',
    label: 'transfer(to, amount) — move your own tokens to a wallet you choose',
    call: `transfer(${to}, ${amount})`,
    tx: { chainId, to: token, data: encodeFn(REC_SEL.transfer, ['address', 'uint256'], [to, amount]), value: '0x0' },
    access: 'public',
    confidence: 'high',
    why: 'This is an ordinary ERC-20 transfer of tokens your wallet already holds. It is not a recovery exploit — it only works if the token does not block your transfers.',
  };
}

// ── Entry ───────────────────────────────────────────────────────────────────

/** Read the stuck contract and the user's wallet, and return the legitimate recovery paths (unsigned) plus an honest conclusion. */
export async function planRecovery(contract: string, wallet: string, opt: RecoveryOpts = {}): Promise<RecoveryPlan> {
  const errors: Record<string, string> = {};
  if (!isEvmAddress(contract)) throw new Error('Recovery currently supports EVM contracts (0x…). Paste the stuck contract address.');
  if (!isEvmAddress(wallet)) throw new Error('Enter your own wallet address (0x…) so we can check whether you own or qualify for the funds.');
  const report = await scanExplorer(contract, opt);
  const chainId = report.chainId || opt.chainId || 'ethereum';
  const key = opt.etherscanKey ?? '';

  const isOwner = !!report.owner?.address && lc(report.owner.address) === lc(wallet) && !report.owner.renounced;

  // Read balances and bytecode (read-only RPC).
  const [code, nativeBal, tokBal] = await Promise.all([
    evmRpc(chainId, 'eth_getCode', [contract, 'latest'], key).then((c) => String(c ?? ''), () => ''),
    evmRpc(chainId, 'eth_getBalance', [contract, 'latest'], key).then(hexToBig, () => undefined),
    evmRpc(chainId, 'eth_call', [{ to: contract, data: encodeFn(REC_SEL.balanceOf, ['address'], [wallet]) }, 'latest'], key).then(hexToBig, () => undefined),
  ]);
  const selectors = code.length > 4 ? scanBytecode(code).selectors : new Set<string>();
  const source = report.contract?.verified ? (report.contract.sources.map((f) => f.content).join('\n') || undefined) : undefined;
  const found = detectFunctions(selectors, source);

  const paths: RecoveryPath[] = [];
  const ownerOnlySeen: RecFn[] = [];
  const stuckToken = opt.stuckToken && isEvmAddress(opt.stuckToken) ? opt.stuckToken : undefined;
  let stuckTokenBal: bigint | undefined;
  if (stuckToken) stuckTokenBal = await evmRpc(chainId, 'eth_call', [{ to: stuckToken, data: encodeFn(REC_SEL.balanceOf, ['address'], [contract]) }, 'latest'], key).then(hexToBig, () => undefined);

  for (const f of found) {
    const ownerFn = OWNER_NOARG.includes(f.fn) || TOKEN_ARG.includes(f.fn);
    // A function the source confirms is owner-gated, or (unverified source) a conventionally owner-only rescue: only
    // prepared when the user is the owner. If they are not, we only NOTE that it exists — we never hand over a call
    // that would try to drain a contract the user does not control.
    const gated = f.ownerGated === true || (f.ownerGated === undefined && ownerFn);
    if (gated && !isOwner) {
      ownerOnlySeen.push(f.fn);
      continue;
    }
    if (ownerFn && !isOwner && f.ownerGated === false) {
      // Source explicitly says it is NOT owner-gated — treat as public self-service.
      const p = pathFor(f.fn, chainId, contract, { amount: f.fn === 'rescueETH' ? nativeBal : undefined, token: TOKEN_ARG.includes(f.fn) ? stuckToken : undefined });
      if (p) paths.push({ ...p, access: 'public', confidence: 'low', why: 'The verified source does not gate this to the owner, so it may be callable by anyone. Verify you qualify; if not it will revert and move nothing.' });
      continue;
    }
    const p = pathFor(f.fn, chainId, contract, { amount: f.fn === 'rescueETH' ? nativeBal : stuckTokenBal, token: stuckToken });
    if (p) paths.push(p);
    else if (TOKEN_ARG.includes(f.fn)) ownerOnlySeen.push(f.fn); // needs a stuck-token address the user did not supply
  }

  // Build the honest conclusion + options.
  let conclusion: string;
  const options: string[] = [];
  if (paths.length) {
    conclusion = isOwner
      ? `You are the owner of this contract (owner() returns your wallet). ${paths.length} legitimate recovery call${paths.length > 1 ? 's are' : ' is'} prepared below as UNSIGNED transactions — review and approve each in your own wallet.`
      : `This contract exposes ${paths.length} public self-service function${paths.length > 1 ? 's' : ''} that credit the caller. ${paths.length > 1 ? 'They are' : 'It is'} prepared below as UNSIGNED transaction${paths.length > 1 ? 's' : ''}; it only succeeds if you genuinely qualify.`;
  } else if (report.isContract === false) {
    conclusion = 'That address is a wallet, not a contract: there is nothing to call. If your funds are in a token, open Scam autopsy on the token to see whether selling is blocked.';
  } else if (ownerOnlySeen.length && !isOwner) {
    conclusion = `This contract has owner-only rescue function${ownerOnlySeen.length > 1 ? 's' : ''} (${ownerOnlySeen.join(', ')}), but owner() is ${report.owner?.address ? `${report.owner.address}, not your wallet` : 'not your wallet'}. There is no legitimate way for you to recover funds from a contract you do not control, and TradeMax will not attempt to drain it. Your options are the legitimate ones below.`;
    pushLegitOptions(options, report);
  } else {
    conclusion = 'No legitimate recovery path was found: this contract exposes no withdraw / claim / rescue function you can call, and TradeMax never offers an exploit against a contract you do not own.';
    pushLegitOptions(options, report);
  }
  if (tokBal !== undefined && tokBal > 0n && !paths.some((p) => p.fn === 'transfer')) {
    options.unshift('You still hold this token in your wallet. If the token does not block your transfers, you can sell or move it normally from the Trade window — run Scam autopsy first to confirm sells are not blocked.');
  }

  return {
    input: contract,
    chainId,
    contract,
    wallet,
    at: Date.now(),
    report,
    isOwner,
    walletTokenBalance: tokBal,
    contractNativeBalance: nativeBal,
    ownerOnlySeen,
    paths,
    conclusion,
    options,
    errors,
  };
}

function pushLegitOptions(options: string[], report: ExplorerReport): void {
  options.push(
    'Report the scam to the exchange or on-ramp you bought through, with the Scam autopsy report and the contract address — they may freeze the scammer’s deposit address.',
    'Report to law enforcement / your national cybercrime unit and (US) the FTC or IC3; include the autopsy report as evidence.',
    report.chainId === 'ethereum' || report.chainId === 'bsc' ? 'If the scammer’s wallet later deposits to a known exchange, that exchange can act on a law-enforcement request — the autopsy money-trail lists any labelled destinations.' : 'Keep the on-chain evidence (addresses, transaction hashes) for any future investigation.',
    'A realised loss on a worthless token may be deductible as a capital loss — ask a tax professional in your country.',
  );
}

// ── Hand-off to the wallet layer (no signing here) ──────────────────────────

/** The detail for the 'trademax:coin-recover' event the wallet layer (coinTradeMount) can handle to open an approve ticket. */
export function recoverEventDetail(path: RecoveryPath): { chainId: string; to: string; data: string; value: string; label: string } {
  return { chainId: path.tx.chainId, to: path.tx.to, data: path.tx.data, value: path.tx.value, label: path.label };
}

/** The exact call for the user to paste into their own wallet / a tool like Etherscan "Write Contract", when no wallet is connected. */
export function recoverCallText(path: RecoveryPath): string {
  return [
    `Network:  ${chainOf(path.tx.chainId).label} (${path.tx.chainId})`,
    `To:       ${path.tx.to}`,
    `Value:    0 (no native coin is sent)`,
    `Function: ${path.call}`,
    `Calldata: ${path.tx.data}`,
    '',
    'Sign this in YOUR OWN wallet. TradeMax never signs, never sends and never holds your keys.',
  ].join('\n');
}
