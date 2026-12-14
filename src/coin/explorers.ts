/**
 * Block-explorer scan for the Coin tab ("Explorer scan", "Deployer check", "BTC lookup"): what the chain itself says
 * about a contract, its deployer and its holders, straight from the explorers.
 *
 * Sources (all send CORS headers; verified live 2026-12):
 *   Etherscan API V2  one free key ('etherscanKey') covers Ethereum, BscScan, BaseScan, Arbiscan, PolygonScan, Snowtrace,
 *                     Optimism, Linea, Blast, Scroll… via chainid= (the free tier may refuse some chains: we fall back).
 *   Blockscout        keyless; its Etherscan-compatible /api (getsourcecode, getcontractcreation, txlist, tokentx) and
 *                     /api/v2 (token, holders, proxy type) on the chains it indexes.
 *   Sourcify          keyless verified source when neither explorer has it.
 *   Public RPC        publicnode & co: eth_getCode (bytecode selector scan), owner() / storage slots (proxy), timestamps.
 *   Solana RPC        publicnode (api.mainnet-beta refuses browser origins): mint / freeze authority, Token-2022
 *                     extensions, largest accounts. Solscan Pro (optional 'solscanKey') adds holders and creator.
 *   TronScan          keyless contract + TRC-20 info (verified, proxy, creator, method selectors, holders).
 *   mempool.space     Bitcoin address / tx lookup ("BTCscan"), blockstream.info as fallback (same Esplora API).
 * Every finding is a heuristic hint to read the code, never proof. Nothing here signs, sends or connects a wallet.
 */
import { dexSearch, getJson, HttpError } from './api';
import { CHAINS, chainOf, isEvmAddress, isSolanaAddress } from './chains';
import { scanSources, type CodeReport } from './contractScan';
import { parseSourcify, type SourceFile } from './parsers';

// ── Small readers ──────────────────────────────────────────────────────────

type Rec = Record<string, unknown>;
const obj = (v: unknown): Rec | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : '');
const num = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const MIN = 60_000;
export const ZERO = '0x0000000000000000000000000000000000000000';
const DEAD_RE = /^0x0{40}$|^0x0{36}dead$|^0x000000000000000000000000000000000000dead$/i;
export const isDeadOwner = (a: string | undefined) => !!a && DEAD_RE.test(a);
/** Raw integer string with `dec` decimals → float (approximate for display). */
export const units = (raw: string | number | undefined, dec = 0): number | undefined => {
  const n = num(raw);
  return n === undefined ? undefined : n / 10 ** dec;
};

// ── Chains: explorer sites, RPC, Blockscout ────────────────────────────────

export interface ExplorerSite {
  name: string;
  /** Site root, no trailing slash. */
  base: string;
}
const SITE_NAMES: Record<string, string> = {
  ethereum: 'Etherscan', bsc: 'BscScan', base: 'BaseScan', arbitrum: 'Arbiscan', polygon: 'PolygonScan', avalanche: 'Snowtrace', optimism: 'Optimistic Etherscan',
  linea: 'LineaScan', blast: 'BlastScan', scroll: 'ScrollScan', mantle: 'MantleScan', sonic: 'SonicScan', zksync: 'zkSync Explorer', unichain: 'Uniscan',
  berachain: 'BeraScan', abstract: 'AbScan', apechain: 'ApeScan', celo: 'CeloScan', cronos: 'CronoScan', fantom: 'FtmScan', hyperevm: 'HyperEVMScan',
  pulsechain: 'PulseChain Scan', metis: 'Metis Explorer', seiv2: 'Seitrace', solana: 'Solscan', tron: 'TronScan', bitcoin: 'mempool.space',
};
export function siteOf(chainId: string): ExplorerSite | undefined {
  if (chainId === 'bitcoin') return { name: 'mempool.space', base: 'https://mempool.space' };
  if (chainId === 'solana') return { name: 'Solscan', base: 'https://solscan.io' };
  if (chainId === 'tron') return { name: 'TronScan', base: 'https://tronscan.org/#' };
  const e = chainOf(chainId).explorer;
  if (!e || !/\/token\/$/.test(e)) return undefined;
  return { name: SITE_NAMES[chainId] ?? new URL(e).host, base: e.replace(/\/token\/$/, '') };
}
export type PageKind = 'address' | 'token' | 'tx' | 'code';
/** Explorer page for an address / token / tx / verified code on that chain. */
export function pageUrl(chainId: string, kind: PageKind, id: string): string | undefined {
  const s = siteOf(chainId);
  if (!s) return undefined;
  const e = encodeURIComponent(id);
  if (chainId === 'solana') return `${s.base}/${kind === 'tx' ? 'tx' : kind === 'token' ? 'token' : 'account'}/${e}`;
  if (chainId === 'tron') return `${s.base}/${kind === 'tx' ? 'transaction' : kind === 'token' ? 'token20' : kind === 'code' ? 'contract' : 'address'}/${e}${kind === 'code' ? '/code' : ''}`;
  if (chainId === 'bitcoin') return `${s.base}/${kind === 'tx' ? 'tx' : 'address'}/${e}`;
  return `${s.base}/${kind === 'tx' ? 'tx' : kind === 'token' ? 'token' : 'address'}/${e}${kind === 'code' ? '#code' : ''}`;
}

/** Keyless public JSON-RPC per EVM chain (CORS checked). */
export const RPC: Record<string, string> = {
  ethereum: 'https://ethereum-rpc.publicnode.com', bsc: 'https://bsc-rpc.publicnode.com', base: 'https://base-rpc.publicnode.com',
  arbitrum: 'https://arbitrum-one-rpc.publicnode.com', polygon: 'https://polygon-bor-rpc.publicnode.com', optimism: 'https://optimism-rpc.publicnode.com',
  avalanche: 'https://avalanche-c-chain-rpc.publicnode.com', linea: 'https://linea-rpc.publicnode.com', scroll: 'https://scroll-rpc.publicnode.com',
  mantle: 'https://mantle-rpc.publicnode.com', sonic: 'https://sonic-rpc.publicnode.com', unichain: 'https://unichain-rpc.publicnode.com',
  berachain: 'https://berachain-rpc.publicnode.com', celo: 'https://celo-rpc.publicnode.com', pulsechain: 'https://pulsechain-rpc.publicnode.com',
  cronos: 'https://cronos-evm-rpc.publicnode.com', zksync: 'https://mainnet.era.zksync.io', hyperevm: 'https://rpc.hyperliquid.xyz/evm',
  seiv2: 'https://evm-rpc.sei-apis.com', metis: 'https://andromeda.metis.io/?owner=1088', apechain: 'https://apechain.calderachain.xyz/http', abstract: 'https://api.mainnet.abs.xyz',
};
/** Blockscout instances (keyless). Some sit behind a bot check and may refuse: errors are reported, not fatal. */
export const BLOCKSCOUT: Record<string, string> = {
  ethereum: 'https://eth.blockscout.com', base: 'https://base.blockscout.com', arbitrum: 'https://arbitrum.blockscout.com', polygon: 'https://polygon.blockscout.com',
  optimism: 'https://optimism.blockscout.com', scroll: 'https://scroll.blockscout.com', zksync: 'https://zksync.blockscout.com', unichain: 'https://unichain.blockscout.com',
  celo: 'https://celo.blockscout.com',
};
const SOL_RPC = ['https://solana-rpc.publicnode.com', 'https://api.mainnet-beta.solana.com'];
const BTC_API = ['https://mempool.space/api', 'https://blockstream.info/api'];
const TRONSCAN = 'https://apilist.tronscanapi.com/api';
const ETHERSCAN = 'https://api.etherscan.io/v2/api';

/** EVM chains Explorer scan offers (Etherscan V2, Blockscout or a public RPC covers them). */
export const EVM_CHAINS: readonly string[] = CHAINS.filter((c) => c.evm && (RPC[c.id] || BLOCKSCOUT[c.id])).map((c) => c.id);
/** Order of the auto-detect probe (eth_getCode on each). */
export const DETECT_ORDER: readonly string[] = ['ethereum', 'bsc', 'base', 'arbitrum', 'polygon', 'optimism', 'avalanche', 'linea', 'sonic', 'scroll', 'mantle', 'unichain', 'berachain', 'zksync'];

// ── Input detection ────────────────────────────────────────────────────────

export type InputKind = 'evm' | 'evm-tx' | 'solana' | 'tron' | 'btc' | 'btc-tx' | 'unknown';
export interface DetectedInput {
  kind: InputKind;
  value: string;
  /** Chain implied by a pasted explorer link (etherscan.io → ethereum…). */
  chainHint?: string;
}
const HOST_HINT: Array<[RegExp, string]> = [
  [/(^|\.)etherscan\.io$/, 'ethereum'], [/optimistic\.etherscan\.io$/, 'optimism'], [/bscscan\.com$/, 'bsc'], [/basescan\.org$/, 'base'], [/arbiscan\.io$/, 'arbitrum'],
  [/polygonscan\.com$/, 'polygon'], [/snowtrace\.io$/, 'avalanche'], [/lineascan\.build$/, 'linea'], [/blastscan\.io$/, 'blast'], [/scrollscan\.com$/, 'scroll'],
  [/sonicscan\.org$/, 'sonic'], [/mantlescan\.xyz$/, 'mantle'], [/uniscan\.xyz$/, 'unichain'], [/berascan\.com$/, 'berachain'], [/solscan\.io$/, 'solana'],
  [/tronscan\.(org|io)$/, 'tron'], [/mempool\.space$|blockstream\.info$/, 'bitcoin'], [/^eth\.blockscout\.com$/, 'ethereum'], [/^base\.blockscout\.com$/, 'base'],
];
const BTC_ADDR = /^(bc1[02-9ac-hj-np-z]{11,71}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/;
const TRON_ADDR = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;

export function detectInput(raw: string): DetectedInput {
  let s = raw.trim();
  let chainHint: string | undefined;
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      const host = u.host.toLowerCase();
      const hit = HOST_HINT.find(([re]) => re.test(host));
      // optimistic.etherscan.io also matches the etherscan rule: prefer the more specific one.
      chainHint = /optimistic\.etherscan/.test(host) ? 'optimism' : hit?.[1];
      const parts = `${u.pathname}/${u.hash.replace(/^#/, '')}`.split(/[/?#]/).filter(Boolean);
      s = parts.reverse().find((p) => detectInput(p).kind !== 'unknown') ?? s;
    } catch {
      /* not a URL after all */
    }
  }
  const evm = s.match(/0x[0-9a-fA-F]{64}|0x[0-9a-fA-F]{40}/)?.[0];
  if (evm && evm.length === 66) return { kind: 'evm-tx', value: evm, chainHint };
  if (evm && isEvmAddress(evm)) return { kind: 'evm', value: evm, chainHint };
  if (/^[0-9a-fA-F]{64}$/.test(s)) return { kind: 'btc-tx', value: s.toLowerCase(), chainHint: 'bitcoin' };
  if (TRON_ADDR.test(s)) return { kind: 'tron', value: s, chainHint: 'tron' };
  if (BTC_ADDR.test(s) && (s.startsWith('bc1') || s.length <= 35)) return { kind: 'btc', value: s, chainHint: 'bitcoin' };
  if (isSolanaAddress(s)) return { kind: 'solana', value: s, chainHint: 'solana' };
  return { kind: 'unknown', value: s, chainHint };
}

// ── Risky selectors (bytecode-level checks) ────────────────────────────────

export type SelSeverity = 'high' | 'medium' | 'low' | 'info';
export interface RiskySelector {
  sel: string;
  sig: string;
  group: 'Mint' | 'Blacklist' | 'Fees' | 'Limits' | 'Trading' | 'Ownership' | 'Upgrade' | 'Funds' | 'Destroy';
  severity: SelSeverity;
  why: string;
}
const R = (sel: string, sig: string, group: RiskySelector['group'], severity: SelSeverity, why: string): RiskySelector => ({ sel, sig, group, severity, why });
/** 4-byte selectors (keccak256 of the signature, first 4 bytes) of owner powers seen in honeypots and rugs. */
export const RISKY_SELECTORS: readonly RiskySelector[] = [
  R('40c10f19', 'mint(address,uint256)', 'Mint', 'high', 'Someone can create new tokens and dilute holders.'),
  R('a0712d68', 'mint(uint256)', 'Mint', 'high', 'Someone can create new tokens and dilute holders.'),
  R('cc872b66', 'issue(uint256)', 'Mint', 'high', 'Issues new supply (USDT-style).'),
  R('9dc29fac', 'burn(address,uint256)', 'Mint', 'medium', 'May burn tokens from other wallets.'),
  R('f9f92be4', 'blacklist(address)', 'Blacklist', 'high', 'A wallet can be blocked from selling.'),
  R('0ecb93c0', 'addBlackList(address)', 'Blacklist', 'high', 'A wallet can be blocked from selling.'),
  R('153b0d1e', 'setBlacklist(address,bool)', 'Blacklist', 'high', 'A wallet can be blocked from selling.'),
  R('44337ea1', 'addToBlacklist(address)', 'Blacklist', 'high', 'A wallet can be blocked from selling.'),
  R('455a4396', 'blacklistAddress(address,bool)', 'Blacklist', 'high', 'A wallet can be blocked from selling.'),
  R('9c0db5f3', 'setBots(address[],bool)', 'Blacklist', 'high', '"Bot" lists often block ordinary buyers from selling.'),
  R('342aa8b5', 'setBot(address,bool)', 'Blacklist', 'high', '"Bot" lists often block ordinary buyers from selling.'),
  R('d34628cc', 'addBots(address[])', 'Blacklist', 'high', '"Bot" lists often block ordinary buyers from selling.'),
  R('8d1fdf2f', 'freeze(address)', 'Blacklist', 'high', 'A wallet balance can be frozen.'),
  R('53d6fd59', 'setWhitelist(address,bool)', 'Blacklist', 'medium', 'Only listed wallets may be allowed to trade.'),
  R('69fe0e2d', 'setFee(uint256)', 'Fees', 'medium', 'Tax can be changed after launch (up to 100% unless capped in code).'),
  R('0b78f9c0', 'setFees(uint256,uint256)', 'Fees', 'medium', 'Buy / sell tax can be changed after launch.'),
  R('061c82d0', 'setTaxFeePercent(uint256)', 'Fees', 'medium', 'Tax can be changed after launch.'),
  R('0cc835a3', 'setBuyFee(uint256)', 'Fees', 'medium', 'Buy tax can be changed after launch.'),
  R('8b4cee08', 'setSellFee(uint256)', 'Fees', 'medium', 'Sell tax can be raised: classic honeypot switch.'),
  R('c647b20e', 'setTaxes(uint256,uint256)', 'Fees', 'medium', 'Buy / sell tax can be changed after launch.'),
  R('6db79437', 'updateFees(uint256,uint256)', 'Fees', 'medium', 'Buy / sell tax can be changed after launch.'),
  R('6612e66f', 'setExcludedFromFee(address,bool)', 'Fees', 'low', 'Insiders can trade tax-free.'),
  R('437823ec', 'excludeFromFee(address)', 'Fees', 'low', 'Insiders can trade tax-free.'),
  R('ea414b28', 'setTaxWallet(address)', 'Fees', 'low', 'Tax receiver can be changed.'),
  R('5d098b38', 'setMarketingWallet(address)', 'Fees', 'low', 'Tax receiver can be changed.'),
  R('ec28438a', 'setMaxTxAmount(uint256)', 'Limits', 'medium', 'Max transaction can be set so low you cannot sell.'),
  R('d543dbeb', 'setMaxTxPercent(uint256)', 'Limits', 'medium', 'Max transaction can be set so low you cannot sell.'),
  R('bc337182', 'setMaxTx(uint256)', 'Limits', 'medium', 'Max transaction can be set so low you cannot sell.'),
  R('ea1644d5', 'setMaxWalletSize(uint256)', 'Limits', 'low', 'Max wallet size can be changed.'),
  R('5d0044ca', 'setMaxWallet(uint256)', 'Limits', 'low', 'Max wallet size can be changed.'),
  R('8456cb59', 'pause()', 'Trading', 'medium', 'All transfers can be paused.'),
  R('3f4ba83a', 'unpause()', 'Trading', 'info', 'Pairs with pause().'),
  R('c2e5ec04', 'setTradingEnabled(bool)', 'Trading', 'medium', 'Trading can be switched off again.'),
  R('379ba1d9', 'setTradingStatus(bool)', 'Trading', 'medium', 'Trading can be switched off again.'),
  R('8a8c523c', 'enableTrading()', 'Trading', 'low', 'Launch switch: harmless once called, unless it can be undone.'),
  R('c9567bf9', 'openTrading()', 'Trading', 'low', 'Launch switch common in copy-paste meme tokens.'),
  R('e01af92c', 'setSwapEnabled(bool)', 'Trading', 'low', 'Tax swap can be toggled.'),
  R('5932ead1', 'setCooldownEnabled(bool)', 'Trading', 'low', 'Trade cooldown can be toggled.'),
  R('c0d78655', 'setRouter(address)', 'Trading', 'medium', 'Router swap: can redirect sells.'),
  R('8187f516', 'setPair(address)', 'Trading', 'low', 'Pair address can be changed.'),
  R('8da5cb5b', 'owner()', 'Ownership', 'info', 'Ownable: read below whether it is renounced.'),
  R('f2fde38b', 'transferOwnership(address)', 'Ownership', 'info', 'Owner can hand control to another wallet.'),
  R('715018a6', 'renounceOwnership()', 'Ownership', 'info', 'Owner can give up control (check if done).'),
  R('3659cfe6', 'upgradeTo(address)', 'Upgrade', 'high', 'Logic can be swapped for any new code.'),
  R('4f1ef286', 'upgradeToAndCall(address,bytes)', 'Upgrade', 'high', 'Logic can be swapped for any new code.'),
  R('8f283970', 'changeAdmin(address)', 'Upgrade', 'medium', 'Proxy admin can be changed.'),
  R('3ccfd60b', 'withdraw()', 'Funds', 'low', 'Owner can pull native coin held by the contract.'),
  R('57376198', 'rescueTokens(address,uint256)', 'Funds', 'low', 'Owner can pull tokens held by the contract.'),
  R('41c0e1b5', 'kill()', 'Destroy', 'high', 'Contract can be destroyed.'),
  R('83197ef0', 'destroy()', 'Destroy', 'high', 'Contract can be destroyed.'),
];

/** Drops the Solidity CBOR metadata tail (its bytes would read as fake opcodes). */
function stripMetadata(hex: string): string {
  if (hex.length < 4) return hex;
  const len = parseInt(hex.slice(-4), 16);
  if (Number.isFinite(len) && len > 10 && len < 200 && (len + 2) * 2 < hex.length) {
    const tail = hex.slice(-(len + 2) * 2, -4);
    if (/^a[1-6]/.test(tail)) return hex.slice(0, -(len + 2) * 2);
  }
  return hex;
}

export interface BytecodeScan {
  /** Runtime bytecode size in bytes. */
  size: number;
  /** Every 4-byte constant pushed (dispatcher selectors and others). */
  selectors: Set<string>;
  delegatecall: boolean;
  selfdestruct: boolean;
  /** EIP-1167 minimal proxy target. */
  minimalProxyTo?: string;
}

/** Walks the opcodes (push data skipped) collecting PUSH4 constants (and PUSH3 = selectors with a leading zero byte). */
export function scanBytecode(code: string): BytecodeScan {
  const full = (code.startsWith('0x') ? code.slice(2) : code).toLowerCase();
  const out: BytecodeScan = { size: full.length / 2, selectors: new Set(), delegatecall: false, selfdestruct: false };
  const mp = full.match(/^363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3/);
  if (mp) out.minimalProxyTo = '0x' + mp[1];
  const h = stripMetadata(full);
  for (let i = 0; i + 2 <= h.length; ) {
    const op = parseInt(h.slice(i, i + 2), 16);
    i += 2;
    if (op >= 0x60 && op <= 0x7f) {
      const n = op - 0x5f;
      if (op === 0x63 && i + 8 <= h.length) out.selectors.add(h.slice(i, i + 8));
      else if (op === 0x62 && i + 6 <= h.length) out.selectors.add('00' + h.slice(i, i + 6));
      i += n * 2;
    } else if (op === 0xf4) out.delegatecall = true;
    else if (op === 0xff) out.selfdestruct = true;
  }
  return out;
}

export interface SelectorHit extends RiskySelector {
  found: boolean;
}
/** The risky selector table with `found` set for each selector present. */
export function matchSelectors(present: Iterable<string>): SelectorHit[] {
  const set = new Set([...present].map((s) => s.replace(/^0x/, '').toLowerCase()));
  return RISKY_SELECTORS.map((r) => ({ ...r, found: set.has(r.sel) }));
}

// ── ABI helpers ────────────────────────────────────────────────────────────

/** Last 20 bytes of a 32-byte word → checksum-free 0x address; undefined when not a word. */
export function wordToAddress(word: string | undefined): string | undefined {
  const h = (word ?? '').replace(/^0x/, '');
  if (!/^[0-9a-fA-F]{64}$/.test(h)) return undefined;
  return '0x' + h.slice(24).toLowerCase();
}
/** Decodes an ABI-encoded `string` return (or a bytes32 one, as old tokens use). */
export function decodeAbiString(ret: string | undefined): string | undefined {
  const h = (ret ?? '').replace(/^0x/, '');
  if (h.length < 64) return undefined;
  const bytes = (hex: string) => {
    const b: number[] = [];
    for (let i = 0; i + 2 <= hex.length; i += 2) {
      const c = parseInt(hex.slice(i, i + 2), 16);
      if (c === 0) break;
      b.push(c);
    }
    return new TextDecoder().decode(new Uint8Array(b)).trim();
  };
  if (h.length >= 128) {
    const off = parseInt(h.slice(0, 64), 16) * 2;
    const len = parseInt(h.slice(off, off + 64), 16);
    if (off === 64 && Number.isFinite(len) && len < 200 && off + 64 + len * 2 <= h.length) return bytes(h.slice(off + 64, off + 64 + len * 2)) || undefined;
  }
  return bytes(h.slice(0, 64)) || undefined;
}
const hexNum = (h: unknown): number | undefined => {
  const s = str(h);
  if (!/^0x[0-9a-fA-F]+$/.test(s)) return undefined;
  const n = parseInt(s, 16);
  return Number.isFinite(n) ? n : undefined;
};

// ── Etherscan-style parsers (Etherscan V2 and Blockscout /api) ─────────────

/** `{status, message, result}` → result; throws on an API error text (bad key, rate limit, chain not on free tier). */
export function esResult(raw: unknown): unknown {
  const o = obj(raw);
  if (!o) throw new Error('empty answer');
  const res = o.result;
  if (typeof res === 'string' && (o.status === '0' || /NOTOK|error/i.test(str(o.message)))) throw new Error(res || str(o.message) || 'API error');
  if (res === undefined || res === null) {
    if (/no (transactions|records|token)/i.test(str(o.message))) return [];
    throw new Error(str(o.message) || 'no result');
  }
  return res;
}

export interface ContractSource {
  verified: boolean;
  name?: string;
  compiler?: string;
  license?: string;
  optimization?: string;
  evmVersion?: string;
  proxy?: boolean;
  implementation?: string;
  sources: SourceFile[];
  /** Which explorer answered. */
  source: string;
}

/** Etherscan's SourceCode is plain Solidity, `{...}` multi-file JSON or `{{...}}` standard-input JSON. */
export function splitSourceCode(code: string, name = 'Contract'): SourceFile[] {
  const s = code.trim();
  if (!s) return [];
  if (s.startsWith('{')) {
    const body = s.startsWith('{{') ? s.slice(1, -1) : s;
    try {
      const j = obj(JSON.parse(body));
      const src = obj(j?.sources) ?? j;
      if (src) {
        const files = Object.entries(src)
          .map(([path, v]) => ({ path, content: str(obj(v)?.content) }))
          .filter((f) => f.content);
        if (files.length) return files;
      }
    } catch {
      /* fall through: treat as one file */
    }
  }
  return [{ path: `${name}.sol`, content: s }];
}

export function parseEsSource(raw: unknown, source: string): ContractSource {
  const r = obj(arr(esResult(raw))[0]) ?? obj(esResult(raw));
  if (!r) return { verified: false, sources: [], source };
  const code = str(r.SourceCode);
  const name = str(r.ContractName) || undefined;
  const sources = splitSourceCode(code, name);
  for (const a of arr(r.AdditionalSources)) {
    const f = obj(a);
    if (f && str(f.SourceCode)) sources.push({ path: str(f.Filename) || 'extra.sol', content: str(f.SourceCode) });
  }
  const impl = str(r.Implementation) || str(r.ImplementationAddress);
  const opt = str(r.OptimizationUsed);
  const settings = obj(r.CompilerSettings);
  const optimizer = obj(settings?.optimizer);
  return {
    verified: sources.length > 0,
    name,
    compiler: str(r.CompilerVersion) || undefined,
    license: str(r.LicenseType) || undefined,
    optimization: opt ? (opt === '1' ? `on (${str(r.Runs) || '?'} runs)` : 'off') : optimizer ? (optimizer.enabled ? `on (${str(optimizer.runs) || str(r.OptimizationRuns) || '?'} runs)` : 'off') : undefined,
    evmVersion: str(r.EVMVersion) || (settings ? str(settings.evmVersion) : '') || undefined,
    proxy: str(r.Proxy) === '1' || str(r.IsProxy) === 'true' || (!!impl && isEvmAddress(impl)),
    implementation: isEvmAddress(impl) ? impl : undefined,
    sources,
    source,
  };
}

export interface Creation {
  creator?: string;
  txHash?: string;
  /** Unix ms (when the API gives it). */
  at?: number;
  block?: number;
}
export function parseEsCreation(raw: unknown): Creation | undefined {
  const r = obj(arr(esResult(raw))[0]);
  if (!r) return undefined;
  const creator = str(r.contractCreator);
  const ts = num(r.timestamp);
  return { creator: isEvmAddress(creator) ? creator : undefined, txHash: str(r.txHash) || undefined, at: ts ? ts * 1000 : undefined, block: num(r.blockNumber) };
}

export interface WalletTx {
  hash: string;
  at: number;
  from: string;
  to: string;
  /** Address of a contract this tx deployed. */
  created?: string;
  failed?: boolean;
}
export function parseEsTxs(raw: unknown): WalletTx[] {
  const res = esResult(raw);
  return arr(res)
    .map(obj)
    .filter((t): t is Rec => !!t)
    .map((t) => {
      const ca = str(t.contractAddress);
      return { hash: str(t.hash), at: (num(t.timeStamp) ?? 0) * 1000, from: str(t.from), to: str(t.to), created: !str(t.to) && isEvmAddress(ca) ? ca : undefined, failed: str(t.isError) === '1' };
    });
}

export interface Transfer {
  hash: string;
  at: number;
  from: string;
  to: string;
  amount?: number;
  symbol?: string;
}
export function parseEsTokenTx(raw: unknown): Transfer[] {
  return arr(esResult(raw))
    .map(obj)
    .filter((t): t is Rec => !!t)
    .map((t) => ({ hash: str(t.hash), at: (num(t.timeStamp) ?? 0) * 1000, from: str(t.from), to: str(t.to), amount: units(str(t.value), num(t.tokenDecimal) ?? 18), symbol: str(t.tokenSymbol) || undefined }));
}

// ── Blockscout v2 parsers ──────────────────────────────────────────────────

export interface TokenFacts {
  name?: string;
  symbol?: string;
  decimals?: number;
  /** Whole tokens. */
  totalSupply?: number;
  holders?: number;
  type?: string;
  priceUsd?: number;
  source: string;
}
export function parseBsToken(raw: unknown): TokenFacts | undefined {
  const t = obj(raw);
  if (!t || (!t.symbol && !t.holders_count && !t.name)) return undefined;
  const dec = num(t.decimals);
  return {
    name: str(t.name) || undefined,
    symbol: str(t.symbol) || undefined,
    decimals: dec,
    totalSupply: units(str(t.total_supply), dec ?? 0),
    holders: num(t.holders_count ?? t.holders),
    type: str(t.type) || undefined,
    priceUsd: num(t.exchange_rate),
    source: 'Blockscout',
  };
}
export interface AddressFacts {
  isContract?: boolean;
  verified?: boolean;
  creator?: string;
  creationTx?: string;
  proxyType?: string;
  implementations: string[];
  name?: string;
  isScam?: boolean;
  balance?: number;
  token?: TokenFacts;
}
export function parseBsAddress(raw: unknown): AddressFacts | undefined {
  const a = obj(raw);
  if (!a || !a.hash) return undefined;
  const impls = arr(a.implementations)
    .map((x) => str(obj(x)?.address_hash ?? obj(x)?.address))
    .filter(isEvmAddress);
  const creator = str(a.creator_address_hash);
  return {
    isContract: typeof a.is_contract === 'boolean' ? a.is_contract : undefined,
    verified: typeof a.is_verified === 'boolean' ? a.is_verified : undefined,
    creator: isEvmAddress(creator) ? creator : undefined,
    creationTx: str(a.creation_transaction_hash ?? a.creation_tx_hash) || undefined,
    proxyType: str(a.proxy_type) || undefined,
    implementations: impls,
    name: str(a.name) || undefined,
    isScam: a.is_scam === true,
    balance: units(str(a.coin_balance), 18),
    token: a.token ? parseBsToken(a.token) : undefined,
  };
}
export interface HolderRow {
  address: string;
  amount?: number;
  /** Share of total supply, %. */
  pct?: number;
  label?: string;
  isContract?: boolean;
}
export function parseBsHolders(raw: unknown, decimals = 18, totalSupply?: number): HolderRow[] {
  return arr(obj(raw)?.items)
    .map(obj)
    .filter((h): h is Rec => !!h)
    .map((h) => {
      const a = obj(h.address);
      const amount = units(str(h.value), decimals);
      const tag = obj(arr(obj(a?.metadata)?.tags)[0]);
      return {
        address: str(a?.hash),
        amount,
        pct: amount !== undefined && totalSupply ? (amount / totalSupply) * 100 : undefined,
        label: str(tag?.name) || str(a?.name) || undefined,
        isContract: a?.is_contract === true,
      };
    })
    .filter((h) => h.address);
}

// ── Solana / Tron / Bitcoin parsers ────────────────────────────────────────

export interface SolanaAccount {
  exists: boolean;
  kind: 'mint' | 'wallet' | 'program' | 'other';
  program?: string;
  token2022?: boolean;
  mintAuthority?: string | null;
  freezeAuthority?: string | null;
  decimals?: number;
  supply?: number;
  lamports?: number;
  /** Token-2022 extensions worth a look (transfer fee, permanent delegate, hook, default frozen…). */
  extensions: Array<{ name: string; detail?: string; risky: boolean }>;
  metaName?: string;
  metaSymbol?: string;
  updateAuthority?: string;
}
const RISKY_EXT: Record<string, string> = {
  transferFeeConfig: 'Transfer fee charged on every transfer',
  permanentDelegate: 'Permanent delegate can move or burn anyone’s tokens',
  transferHook: 'Transfer hook program runs on every transfer (can block sells)',
  nonTransferable: 'Tokens cannot be transferred',
  defaultAccountState: 'New token accounts may start frozen',
  mintCloseAuthority: 'Mint account can be closed',
  pausableConfig: 'Transfers can be paused',
};
export function parseSolAccount(raw: unknown): SolanaAccount {
  const v = obj(obj(obj(raw)?.result)?.value);
  if (!v) return { exists: false, kind: 'other', extensions: [] };
  const owner = str(v.owner);
  const data = obj(v.data);
  const parsed = obj(data?.parsed);
  const info = obj(parsed?.info);
  const lamports = num(v.lamports);
  if (parsed?.type === 'mint' && info) {
    const dec = num(info.decimals) ?? 0;
    const extensions: SolanaAccount['extensions'] = [];
    let metaName: string | undefined, metaSymbol: string | undefined, updateAuthority: string | undefined;
    for (const e of arr(info.extensions)) {
      const x = obj(e);
      const name = str(x?.extension);
      const st = obj(x?.state);
      if (!name) continue;
      if (name === 'tokenMetadata') {
        metaName = str(st?.name) || undefined;
        metaSymbol = str(st?.symbol) || undefined;
        updateAuthority = str(st?.updateAuthority) || undefined;
        continue;
      }
      if (name === 'metadataPointer' || name === 'groupPointer' || name === 'groupMemberPointer' || name === 'tokenGroupMember' || name === 'tokenGroup') continue;
      let detail: string | undefined;
      let risky = name in RISKY_EXT;
      if (name === 'transferFeeConfig') {
        const bps = num(obj(st?.newerTransferFee)?.transferFeeBasisPoints) ?? num(obj(st?.olderTransferFee)?.transferFeeBasisPoints);
        detail = bps !== undefined ? `${(bps / 100).toFixed(2)}%` : undefined;
        risky = (bps ?? 1) > 0 || !!str(st?.transferFeeConfigAuthority);
      } else if (name === 'permanentDelegate') detail = str(st?.delegate) || undefined;
      else if (name === 'transferHook') {
        detail = str(st?.programId) || undefined;
        risky = !!detail;
      } else if (name === 'defaultAccountState') {
        detail = str(st?.accountState) || undefined;
        risky = detail === 'frozen';
      }
      extensions.push({ name, detail, risky });
    }
    return {
      exists: true,
      kind: 'mint',
      program: str(data?.program) || owner,
      token2022: str(data?.program) === 'spl-token-2022',
      mintAuthority: info.mintAuthority === undefined ? undefined : str(info.mintAuthority) || null,
      freezeAuthority: info.freezeAuthority === undefined ? undefined : str(info.freezeAuthority) || null,
      decimals: dec,
      supply: units(str(info.supply), dec),
      lamports,
      extensions,
      metaName,
      metaSymbol,
      updateAuthority,
    };
  }
  if (v.executable === true) return { exists: true, kind: 'program', program: owner, lamports, extensions: [] };
  if (owner === '11111111111111111111111111111111') return { exists: true, kind: 'wallet', program: owner, lamports, extensions: [] };
  return { exists: true, kind: 'other', program: owner, lamports, extensions: [] };
}
export function parseSolLargest(raw: unknown, supply?: number): HolderRow[] {
  return arr(obj(obj(raw)?.result)?.value)
    .map(obj)
    .filter((x): x is Rec => !!x)
    .map((x) => {
      const amount = num(x.uiAmount) ?? num(x.uiAmountString);
      return { address: str(x.address), amount, pct: amount !== undefined && supply ? (amount / supply) * 100 : undefined, label: 'token account' };
    })
    .filter((h) => h.address);
}
export interface SolscanMeta {
  holders?: number;
  creator?: string;
  createdAt?: number;
  createTx?: string;
  name?: string;
  symbol?: string;
}
export function parseSolscanMeta(raw: unknown): SolscanMeta | undefined {
  const o = obj(raw);
  const d = obj(o?.data);
  if (!d || o?.success === false) return undefined;
  const t = num(d.created_time ?? d.first_mint_time);
  return { holders: num(d.holder), creator: str(d.creator) || undefined, createdAt: t ? t * 1000 : undefined, createTx: str(d.create_tx) || undefined, name: str(d.name) || undefined, symbol: str(d.symbol) || undefined };
}
export interface SolSig {
  sig: string;
  at?: number;
  failed: boolean;
}
export function parseSolSigs(raw: unknown): SolSig[] {
  return arr(obj(raw)?.result)
    .map(obj)
    .filter((x): x is Rec => !!x)
    .map((x) => ({ sig: str(x.signature), at: num(x.blockTime) ? (num(x.blockTime) as number) * 1000 : undefined, failed: !!x.err }));
}

export interface TronContract {
  verified: boolean;
  name?: string;
  proxy: boolean;
  implementation?: string;
  creator?: string;
  creationTx?: string;
  createdAt?: number;
  txCount?: number;
  selectors: string[];
  methods: Record<string, string>;
  tags: string[];
}
export function parseTronContract(raw: unknown): TronContract | undefined {
  const d = obj(arr(obj(raw)?.data)[0]);
  if (!d || !d.address) return undefined;
  const methods: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj(d.methodMap) ?? {})) methods[k.toLowerCase().padStart(8, '0')] = str(v);
  const cr = obj(d.creator);
  return {
    verified: num(d.verify_status) === 2,
    name: str(d.name) || undefined,
    proxy: d.is_proxy === true,
    implementation: str(d.proxy_implementation) || undefined,
    creator: str(cr?.address) || undefined,
    creationTx: str(cr?.txHash) || undefined,
    createdAt: num(d.date_created),
    txCount: num(d.trxCount),
    selectors: Object.keys(methods),
    methods,
    tags: [str(d.publicTag), str(d.blueTag), str(d.redTag) && `⚠ ${str(d.redTag)}`, str(d.greyTag)].filter(Boolean),
  };
}
export function parseTronToken(raw: unknown): TokenFacts | undefined {
  const t = obj(arr(obj(raw)?.trc20_tokens)[0]);
  if (!t) return undefined;
  const dec = num(t.decimals);
  return {
    name: str(t.name) || undefined,
    symbol: str(t.symbol) || undefined,
    decimals: dec,
    totalSupply: units(str(t.total_supply_with_decimals), dec ?? 0),
    holders: num(t.holders_count),
    type: 'TRC-20',
    priceUsd: num(obj(t.market_info)?.priceInUsd),
    source: 'TronScan',
  };
}

export interface BtcAddress {
  address: string;
  /** Confirmed balance, BTC. */
  balance: number;
  pending: number;
  received: number;
  sent: number;
  txCount: number;
  pendingTx: number;
  utxos: number;
}
const SAT = 1e8;
export function parseBtcAddress(raw: unknown): BtcAddress | undefined {
  const o = obj(raw);
  const c = obj(o?.chain_stats);
  if (!o || !c) return undefined;
  const m = obj(o.mempool_stats) ?? {};
  const f = num(c.funded_txo_sum) ?? 0;
  const s = num(c.spent_txo_sum) ?? 0;
  return {
    address: str(o.address),
    balance: (f - s) / SAT,
    pending: ((num(m.funded_txo_sum) ?? 0) - (num(m.spent_txo_sum) ?? 0)) / SAT,
    received: f / SAT,
    sent: s / SAT,
    txCount: num(c.tx_count) ?? 0,
    pendingTx: num(m.tx_count) ?? 0,
    utxos: (num(c.funded_txo_count) ?? 0) - (num(c.spent_txo_count) ?? 0),
  };
}
export interface BtcTx {
  txid: string;
  confirmed: boolean;
  at?: number;
  height?: number;
  /** BTC. */
  fee: number;
  /** sat/vB. */
  feeRate?: number;
  inputs: number;
  outputs: number;
  /** BTC in / out of the transaction. */
  totalOut: number;
  /** Net change for the looked-up address, BTC (undefined for a plain tx lookup). */
  delta?: number;
  vsize?: number;
}
export function parseBtcTx(raw: unknown, address?: string): BtcTx | undefined {
  const t = obj(raw);
  if (!t || !t.txid) return undefined;
  const st = obj(t.status);
  const vin = arr(t.vin).map(obj).filter((x): x is Rec => !!x);
  const vout = arr(t.vout).map(obj).filter((x): x is Rec => !!x);
  let delta: number | undefined;
  if (address) {
    let d = 0;
    for (const o of vout) if (str(o.scriptpubkey_address) === address) d += num(o.value) ?? 0;
    for (const i of vin) if (str(obj(i.prevout)?.scriptpubkey_address) === address) d -= num(obj(i.prevout)?.value) ?? 0;
    delta = d / SAT;
  }
  const fee = num(t.fee) ?? 0;
  const weight = num(t.weight);
  const vsize = weight ? Math.ceil(weight / 4) : undefined;
  const bt = num(st?.block_time);
  return {
    txid: str(t.txid),
    confirmed: st?.confirmed === true,
    at: bt ? bt * 1000 : undefined,
    height: num(st?.block_height),
    fee: fee / SAT,
    feeRate: vsize ? fee / vsize : undefined,
    inputs: vin.length,
    outputs: vout.length,
    totalOut: vout.reduce((a, o) => a + (num(o.value) ?? 0), 0) / SAT,
    delta,
    vsize,
  };
}

// ── Report model ───────────────────────────────────────────────────────────

export type FlagLevel = 'high' | 'medium' | 'low' | 'ok' | 'info';
export interface Flag {
  level: FlagLevel;
  text: string;
  why?: string;
}
export interface DeployerFacts {
  address: string;
  /** Wallet's first transaction seen (Unix ms) → wallet age. */
  firstTxAt?: number;
  /** Outgoing tx count (nonce). */
  nonce?: number;
  /** Transactions loaded (capped at `cap`). */
  txLoaded: number;
  cap: number;
  deploys: Array<{ address: string; at: number; hash: string }>;
  balance?: number;
  /** Funded by (first incoming tx sender). */
  fundedBy?: string;
  source: string;
}
export interface ExplorerReport {
  input: string;
  kind: InputKind;
  chainId: string;
  address: string;
  at: number;
  isContract?: boolean;
  contract?: ContractSource;
  /** Implementation contract source (proxy). */
  implSource?: ContractSource;
  proxy?: { kind: string; implementation?: string; admin?: string };
  owner?: { address?: string; renounced?: boolean; via: string };
  creation?: Creation;
  deployer?: DeployerFacts;
  token?: TokenFacts;
  holders: HolderRow[];
  transfers: Transfer[];
  bytecode?: { size: number; selectors: SelectorHit[]; delegatecall: boolean; selfdestruct: boolean; implSize?: number };
  code?: CodeReport;
  solana?: SolanaAccount & { meta?: SolscanMeta; sigs: SolSig[] };
  tron?: TronContract;
  btc?: { address?: BtcAddress; tx?: BtcTx; txs: BtcTx[] };
  /** Other EVM chains with code at the same address. */
  alsoOn: string[];
  flags: Flag[];
  answered: string[];
  errors: Record<string, string>;
}
export interface ExplorerOpts {
  chainId?: string;
  etherscanKey?: string;
  solscanKey?: string;
  /** Skip holders / transfers (Deployer check). */
  lite?: boolean;
}

const newReport = (input: string, kind: InputKind, chainId: string, address: string): ExplorerReport => ({ input, kind, chainId, address, at: Date.now(), holders: [], transfers: [], alsoOn: [], flags: [], answered: [], errors: {} });

/** Runs a provider call, records who answered / failed, never throws. */
async function tryJob<T>(r: ExplorerReport, name: string, p: () => Promise<T>): Promise<T | undefined> {
  try {
    const v = await p();
    if (v !== undefined && !r.answered.includes(name)) r.answered.push(name);
    return v;
  } catch (e) {
    r.errors[name] = errText(e);
    return undefined;
  }
}

// ── EVM calls ──────────────────────────────────────────────────────────────

/** Blockscout GET with one retry after a 429 (getJson already pushed the host's next slot 15 s out). */
async function bsGet(url: string, ttl: number): Promise<unknown> {
  try {
    return await getJson(url, ttl);
  } catch (e) {
    if (e instanceof HttpError && e.status === 429) return getJson(url, ttl);
    throw e;
  }
}

let rpcId = 0;
/** JSON-RPC on the chain's public node; with an Etherscan key, Etherscan's proxy module is the fallback. */
export async function evmRpc(chainId: string, method: string, params: unknown[], etherscanKey = '', ttl = 5 * MIN): Promise<unknown> {
  const url = RPC[chainId];
  const ck = `rpc:${chainId}:${method}:${JSON.stringify(params)}`;
  let firstErr: unknown;
  if (url) {
    try {
      const raw = obj(await getJson(url, ttl, { body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }), cacheKey: ck }));
      if (raw?.error) throw new Error(str(obj(raw.error)?.message) || 'RPC error');
      return raw?.result;
    } catch (e) {
      firstErr = e;
    }
  }
  const evm = chainOf(chainId).evm;
  if (etherscanKey && evm) {
    const q = new URLSearchParams({ chainid: String(evm), module: 'proxy', action: method });
    if (method === 'eth_call') {
      const c = obj(params[0]);
      q.set('to', str(c?.to));
      q.set('data', str(c?.data));
      q.set('tag', 'latest');
    } else if (method === 'eth_getCode' || method === 'eth_getTransactionCount' || method === 'eth_getBalance') {
      q.set('address', str(params[0]));
      q.set('tag', 'latest');
    } else if (method === 'eth_getStorageAt') {
      q.set('address', str(params[0]));
      q.set('position', str(params[1]));
      q.set('tag', 'latest');
    } else if (method === 'eth_getTransactionByHash') q.set('txhash', str(params[0]));
    else if (method === 'eth_getBlockByNumber') {
      q.set('tag', str(params[0]));
      q.set('boolean', 'false');
    }
    const raw = obj(await getJson(`${ETHERSCAN}?${q}&apikey=${encodeURIComponent(etherscanKey)}`, ttl, { cacheKey: `es-${ck}` }));
    if (raw?.error) throw new Error(str(obj(raw.error)?.message) || 'RPC error');
    if (raw?.status === '0') throw new Error(str(raw.result) || 'Etherscan error');
    return raw?.result;
  }
  throw firstErr ?? new Error(`no public RPC for ${chainOf(chainId).label}`);
}

/** Etherscan-style call: Etherscan V2 (key) first, then the chain's Blockscout /api. Returns the raw answer and who gave it. */
export async function esCall(chainId: string, params: Record<string, string>, etherscanKey = '', ttl = 10 * MIN): Promise<{ raw: unknown; source: string }> {
  const q = new URLSearchParams(params).toString();
  const errs: string[] = [];
  const evm = chainOf(chainId).evm;
  if (etherscanKey && evm) {
    try {
      const raw = await getJson(`${ETHERSCAN}?chainid=${evm}&${q}&apikey=${encodeURIComponent(etherscanKey)}`, ttl, { cacheKey: `es:${evm}:${q}` });
      esResult(raw);
      return { raw, source: 'Etherscan' };
    } catch (e) {
      errs.push(`Etherscan: ${errText(e)}`);
    }
  }
  const bs = BLOCKSCOUT[chainId];
  if (bs) {
    try {
      const raw = await bsGet(`${bs}/api?${q}`, ttl);
      esResult(raw);
      return { raw, source: 'Blockscout' };
    } catch (e) {
      errs.push(`Blockscout: ${errText(e)}`);
    }
  }
  throw new Error(errs.join(' · ') || (etherscanKey ? 'no explorer API for this chain' : 'add a free Etherscan key (no keyless explorer for this chain)'));
}

const SLOT_IMPL = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const SLOT_ADMIN = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103';
const SLOT_BEACON = '0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50';
const SLOT_ZOS = '0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3';
const SLOT_1822 = '0xc5f16f0fcc639fa48a6947836d9850f504798523bf8c9a3a87d5876cf622bcf7';
const nonZero = (a: string | undefined) => (a && !/^0x0{40}$/.test(a) ? a : undefined);

/** Probes eth_getCode on the main EVM chains: the chains where the address is a contract. */
export async function detectEvmChains(address: string, etherscanKey = '', order: readonly string[] = DETECT_ORDER): Promise<string[]> {
  const res = await Promise.all(
    order.map((c) =>
      evmRpc(c, 'eth_getCode', [address, 'latest'], etherscanKey, 30 * MIN).then(
        (code) => (str(code).length > 4 ? c : undefined),
        () => undefined,
      ),
    ),
  );
  return res.filter((x): x is string => !!x);
}

async function loadSource(r: ExplorerReport, chainId: string, address: string, key: string, label: string): Promise<ContractSource | undefined> {
  const viaEs = await tryJob(r, `${label} source`, async () => {
    const { raw, source } = await esCall(chainId, { module: 'contract', action: 'getsourcecode', address }, key, 60 * MIN);
    return parseEsSource(raw, source);
  });
  if (viaEs?.verified) return viaEs;
  const evm = chainOf(chainId).evm;
  if (!evm) return viaEs;
  const sf = await tryJob(r, 'Sourcify', async () => parseSourcify(await getJson(`https://sourcify.dev/server/v2/contract/${evm}/${address}?fields=sources`, 60 * MIN, { allow4xx: true })));
  if (sf?.length) return { verified: true, sources: sf, source: 'Sourcify', name: viaEs?.name, compiler: viaEs?.compiler, proxy: viaEs?.proxy, implementation: viaEs?.implementation };
  if (sf) r.answered = r.answered.filter((x) => x !== 'Sourcify');
  return viaEs ?? (sf ? { verified: false, sources: [], source: 'Sourcify' } : undefined);
}

/** Wallet history: age, nonce, contracts it deployed, who funded it. */
export async function deployerFacts(chainId: string, address: string, key = '', r?: ExplorerReport): Promise<DeployerFacts> {
  const rep = r ?? newReport(address, 'evm', chainId, address);
  const cap = 500;
  const [txs, nonce, bal] = await Promise.all([
    tryJob(rep, 'Deployer txs', async () => {
      const { raw, source } = await esCall(chainId, { module: 'account', action: 'txlist', address, startblock: '0', endblock: '99999999', page: '1', offset: String(cap), sort: 'asc' }, key, 10 * MIN);
      return { list: parseEsTxs(raw), source };
    }),
    tryJob(rep, 'RPC nonce', async () => hexNum(await evmRpc(chainId, 'eth_getTransactionCount', [address, 'latest'], key))),
    tryJob(rep, 'RPC balance', async () => {
      const h = str(await evmRpc(chainId, 'eth_getBalance', [address, 'latest'], key));
      return /^0x[0-9a-f]+$/i.test(h) ? Number(BigInt(h)) / 1e18 : undefined;
    }),
  ]);
  const list = txs?.list ?? [];
  const low = address.toLowerCase();
  const firstIn = list.find((t) => t.to.toLowerCase() === low);
  return {
    address,
    firstTxAt: list[0]?.at || undefined,
    nonce,
    txLoaded: list.length,
    cap,
    deploys: list.filter((t) => t.created && !t.failed && t.from.toLowerCase() === low).map((t) => ({ address: t.created as string, at: t.at, hash: t.hash })),
    balance: bal,
    fundedBy: firstIn?.from,
    source: txs?.source ?? 'RPC',
  };
}

async function blockTime(chainId: string, txHash: string, key: string): Promise<number | undefined> {
  const tx = obj(await evmRpc(chainId, 'eth_getTransactionByHash', [txHash], key, 24 * 60 * MIN));
  const bn = str(tx?.blockNumber);
  if (!bn) return undefined;
  const b = obj(await evmRpc(chainId, 'eth_getBlockByNumber', [bn, false], key, 24 * 60 * MIN));
  const ts = hexNum(b?.timestamp);
  return ts ? ts * 1000 : undefined;
}

/** Full EVM scan: verified source, proxy, owner, deployer, holders, transfers, bytecode selectors, source scan. */
export async function scanEvm(chainId: string, address: string, opt: ExplorerOpts = {}, input = address): Promise<ExplorerReport> {
  const key = opt.etherscanKey ?? '';
  const r = newReport(input, 'evm', chainId, address);
  const bs = BLOCKSCOUT[chainId];
  const [code, bsAddr] = await Promise.all([
    tryJob(r, 'RPC', async () => str(await evmRpc(chainId, 'eth_getCode', [address, 'latest'], key))),
    bs ? tryJob(r, 'Blockscout', async () => parseBsAddress(await bsGet(`${bs}/api/v2/addresses/${address}`, 10 * MIN))) : Promise.resolve(undefined),
  ]);
  r.isContract = code !== undefined ? code.length > 4 : bsAddr?.isContract;
  if (!r.isContract) {
    if (r.isContract === false) r.deployer = await deployerFacts(chainId, address, key, r);
    finishFlags(r);
    return r;
  }
  const evmCode = code ?? '';
  // Proxy: storage slots + Blockscout's proxy type + the explorer's Implementation field.
  const slots = await Promise.all(
    [SLOT_IMPL, SLOT_BEACON, SLOT_ZOS, SLOT_1822, SLOT_ADMIN].map((s) => evmRpc(chainId, 'eth_getStorageAt', [address, s, 'latest'], key).then((v) => nonZero(wordToAddress(str(v))), () => undefined)),
  );
  const [contract, creation, ownerRet, getOwnerRet] = await Promise.all([
    loadSource(r, chainId, address, key, 'Explorer'),
    bsAddr?.creator && !key
      ? Promise.resolve<Creation>({ creator: bsAddr.creator, txHash: bsAddr.creationTx })
      : tryJob(r, 'Creation', async () => {
          const { raw } = await esCall(chainId, { module: 'contract', action: 'getcontractcreation', contractaddresses: address }, key, 24 * 60 * MIN);
          return parseEsCreation(raw);
        }),
    evmRpc(chainId, 'eth_call', [{ to: address, data: '0x8da5cb5b' }, 'latest'], key).then((v) => str(v), () => ''),
    evmRpc(chainId, 'eth_call', [{ to: address, data: '0x893d20e8' }, 'latest'], key).then((v) => str(v), () => ''),
  ]);
  r.contract = contract;
  const bc = scanBytecode(evmCode);
  const impl = slots[0] ?? slots[2] ?? slots[3] ?? bc.minimalProxyTo ?? contract?.implementation ?? bsAddr?.implementations[0];
  const proxyKind = slots[0] ? 'EIP-1967' : slots[1] ? 'EIP-1967 beacon' : slots[2] ? 'OpenZeppelin (legacy)' : slots[3] ? 'EIP-1822 UUPS' : bc.minimalProxyTo ? 'EIP-1167 clone' : bsAddr?.proxyType || (contract?.proxy ? 'explorer-flagged' : '');
  if (proxyKind || impl) r.proxy = { kind: proxyKind || 'proxy', implementation: impl, admin: slots[4] };
  // Owner: owner() then getOwner().
  const ow = wordToAddress(ownerRet) ?? wordToAddress(getOwnerRet);
  if (ow) r.owner = { address: ow, renounced: isDeadOwner(ow), via: wordToAddress(ownerRet) ? 'owner()' : 'getOwner()' };
  // Creation + deployer.
  r.creation = creation ?? (bsAddr?.creator ? { creator: bsAddr.creator, txHash: bsAddr.creationTx } : undefined);
  const jobs: Promise<unknown>[] = [];
  if (r.creation?.txHash && !r.creation.at) jobs.push(tryJob(r, 'Creation time', async () => blockTime(chainId, r.creation?.txHash as string, key)).then((t) => r.creation && t && (r.creation.at = t)));
  if (r.creation?.creator) jobs.push(deployerFacts(chainId, r.creation.creator, key, r).then((d) => (r.deployer = d)));
  // Implementation: source + bytecode.
  let implCode = '';
  if (impl) {
    jobs.push(loadSource(r, chainId, impl, key, 'Implementation').then((s) => (r.implSource = s)));
    jobs.push(evmRpc(chainId, 'eth_getCode', [impl, 'latest'], key).then((c) => (implCode = str(c)), () => undefined));
  }
  // Token facts, holders, transfers.
  r.token = bsAddr?.token;
  if (!opt.lite) {
    if (bs && !r.token) jobs.push(tryJob(r, 'Blockscout token', async () => parseBsToken(await bsGet(`${bs}/api/v2/tokens/${address}`, 10 * MIN))).then((t) => t && (r.token = t)));
    jobs.push(
      tryJob(r, 'Transfers', async () => {
        const { raw } = await esCall(chainId, { module: 'account', action: 'tokentx', contractaddress: address, page: '1', offset: '25', sort: 'desc' }, key, 2 * MIN);
        return parseEsTokenTx(raw);
      }).then((t) => t && (r.transfers = t)),
    );
    if (key && !bs) {
      jobs.push(
        tryJob(r, 'Etherscan holders', async () => {
          const { raw } = await esCall(chainId, { module: 'token', action: 'tokenholdercount', contractaddress: address }, key, 30 * MIN);
          return num(esResult(raw));
        }).then((h) => h !== undefined && (r.token = { ...(r.token ?? { source: 'Etherscan' }), holders: h })),
      );
    }
  }
  await Promise.all(jobs);
  // ERC-20 basics by eth_call when no explorer gave them.
  if (!r.token?.symbol) {
    const [n, s, d, ts] = await Promise.all(['0x06fdde03', '0x95d89b41', '0x313ce567', '0x18160ddd'].map((data) => evmRpc(chainId, 'eth_call', [{ to: address, data }, 'latest'], key).then((v) => str(v), () => '')));
    const dec = hexNum(d && d !== '0x' ? d : undefined);
    if (s && s !== '0x') {
      r.token = {
        ...(r.token ?? { source: 'RPC' }),
        name: r.token?.name ?? decodeAbiString(n),
        symbol: decodeAbiString(s),
        decimals: r.token?.decimals ?? dec,
        totalSupply: r.token?.totalSupply ?? (ts && ts !== '0x' ? Number(BigInt(ts)) / 10 ** (dec ?? 18) : undefined),
      };
    }
  }
  if (!opt.lite && bs && r.token) {
    const tk = r.token;
    await tryJob(r, 'Holders', async () => parseBsHolders(await bsGet(`${bs}/api/v2/tokens/${address}/holders`, 10 * MIN), tk.decimals ?? 18, tk.totalSupply)).then((h) => h && (r.holders = h.slice(0, 20)));
  }
  const implScan = implCode.length > 4 ? scanBytecode(implCode) : undefined;
  const sels = new Set([...bc.selectors, ...(implScan?.selectors ?? [])]);
  r.bytecode = { size: bc.size, selectors: matchSelectors(sels), delegatecall: bc.delegatecall, selfdestruct: bc.selfdestruct || !!implScan?.selfdestruct, implSize: implScan?.size };
  const files = [...(r.contract?.sources ?? []), ...(r.implSource?.sources ?? []).map((f) => ({ path: `impl/${f.path}`, content: f.content }))];
  if (files.length) r.code = scanSources(files);
  finishFlags(r);
  return r;
}

// ── Solana / Tron / Bitcoin scans ──────────────────────────────────────────

async function solRpc(method: string, params: unknown[], ttl = 5 * MIN): Promise<unknown> {
  let last: unknown;
  for (const url of SOL_RPC) {
    try {
      const raw = obj(await getJson(url, ttl, { body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }), cacheKey: `sol:${method}:${JSON.stringify(params)}`, allow4xx: true }));
      if (raw?.error) throw new Error(str(obj(raw.error)?.message) || 'RPC error');
      return raw;
    } catch (e) {
      last = e;
    }
  }
  throw last instanceof Error ? last : new Error('Solana RPC failed');
}

export async function scanSolana(address: string, opt: ExplorerOpts = {}, input = address): Promise<ExplorerReport> {
  const r = newReport(input, 'solana', 'solana', address);
  const acc = await tryJob(r, 'Solana RPC', async () => parseSolAccount(await solRpc('getAccountInfo', [address, { encoding: 'jsonParsed' }])));
  if (acc) {
    r.solana = { ...acc, sigs: [] };
    r.isContract = acc.kind === 'mint' || acc.kind === 'program';
    const jobs: Promise<unknown>[] = [];
    if (acc.kind === 'mint') {
      r.token = { name: acc.metaName, symbol: acc.metaSymbol, decimals: acc.decimals, totalSupply: acc.supply, type: acc.token2022 ? 'Token-2022' : 'SPL', source: 'Solana RPC' };
      if (!opt.lite) jobs.push(tryJob(r, 'Largest accounts', async () => parseSolLargest(await solRpc('getTokenLargestAccounts', [address]), acc.supply)).then((h) => h && (r.holders = h.slice(0, 20))));
      if (opt.solscanKey) {
        jobs.push(
          tryJob(r, 'Solscan', async () => parseSolscanMeta(await getJson(`https://pro-api.solscan.io/v2.0/token/meta?address=${encodeURIComponent(address)}`, 10 * MIN, { headers: { token: opt.solscanKey as string }, cacheKey: `solscan:${address}` }))).then((m) => {
            if (!m || !r.solana) return;
            r.solana.meta = m;
            if (r.token) {
              r.token.holders = m.holders;
              r.token.name ??= m.name;
              r.token.symbol ??= m.symbol;
            }
            if (m.creator) r.creation = { creator: m.creator, txHash: m.createTx, at: m.createdAt };
          }),
        );
      }
    }
    if (acc.kind !== 'mint' || !opt.solscanKey) jobs.push(tryJob(r, 'Signatures', async () => parseSolSigs(await solRpc('getSignaturesForAddress', [address, { limit: 25 }], 2 * MIN))).then((s) => s && r.solana && (r.solana.sigs = s)));
    await Promise.all(jobs);
  }
  finishFlags(r);
  return r;
}

export async function scanTron(address: string, opt: ExplorerOpts = {}, input = address): Promise<ExplorerReport> {
  const r = newReport(input, 'tron', 'tron', address);
  const [c, t] = await Promise.all([
    tryJob(r, 'TronScan', async () => parseTronContract(await getJson(`${TRONSCAN}/contract?contract=${encodeURIComponent(address)}`, 10 * MIN))),
    opt.lite ? Promise.resolve(undefined) : tryJob(r, 'TronScan token', async () => parseTronToken(await getJson(`${TRONSCAN}/token_trc20?contract=${encodeURIComponent(address)}&showAll=1`, 10 * MIN))),
  ]);
  if (c) {
    r.tron = c;
    r.isContract = true;
    r.contract = { verified: c.verified, name: c.name, proxy: c.proxy, implementation: c.implementation, sources: [], source: 'TronScan' };
    if (c.proxy) r.proxy = { kind: 'TronScan-flagged', implementation: c.implementation };
    r.creation = { creator: c.creator, txHash: c.creationTx, at: c.createdAt };
    if (c.creator) r.deployer = { address: c.creator, txLoaded: 0, cap: 0, deploys: [], source: 'TronScan' };
    r.bytecode = { size: 0, selectors: matchSelectors(c.selectors), delegatecall: false, selfdestruct: false };
  } else r.isContract = false;
  if (t) r.token = t;
  finishFlags(r);
  return r;
}

/** Same Esplora call on mempool.space and blockstream.info at once: the first good answer wins (one may be slow or blocked). */
async function btcGet(path: string, ttl: number): Promise<{ raw: unknown; source: string }> {
  try {
    return await Promise.any(BTC_API.map(async (b) => ({ raw: await getJson(`${b}${path}`, ttl), source: new URL(b).host })));
  } catch (e) {
    const first = e instanceof AggregateError ? e.errors[0] : e;
    throw first instanceof Error ? first : new Error('Bitcoin API failed');
  }
}

/** "BTCscan": a Bitcoin address (balance, history) or a transaction id. */
export async function btcLookup(input: string): Promise<ExplorerReport> {
  const d = detectInput(input);
  const value = d.kind === 'btc' || d.kind === 'btc-tx' ? d.value : input.trim();
  const r = newReport(input, d.kind === 'btc-tx' ? 'btc-tx' : 'btc', 'bitcoin', value);
  r.btc = { txs: [] };
  if (r.kind === 'btc-tx') {
    const tx = await tryJob(r, 'Bitcoin API', async () => {
      const { raw, source } = await btcGet(`/tx/${value}`, 2 * MIN);
      r.answered.push(source);
      return parseBtcTx(raw);
    });
    if (tx) r.btc.tx = tx;
  } else {
    const [a, txs] = await Promise.all([
      tryJob(r, 'Bitcoin API', async () => {
        const { raw, source } = await btcGet(`/address/${value}`, MIN);
        r.answered.push(source);
        return parseBtcAddress(raw);
      }),
      tryJob(r, 'Bitcoin txs', async () => arr((await btcGet(`/address/${value}/txs`, MIN)).raw).map((t) => parseBtcTx(t, value)).filter((t): t is BtcTx => !!t)),
    ]);
    r.btc.address = a;
    r.btc.txs = txs ?? [];
  }
  finishFlags(r);
  return r;
}

/** The same address can hold unrelated code on several chains: prefer the chain where the token actually trades (DexScreener, most liquidity). */
export async function pickTradedChain(address: string, found: readonly string[]): Promise<string | undefined> {
  if (found.length < 2) return found[0];
  const low = address.toLowerCase();
  const pairs = await dexSearch(address).catch(() => []);
  return pairs.filter((p) => found.includes(p.chainId) && p.address.toLowerCase() === low).sort((a, b) => b.liquidityUsd - a.liquidityUsd)[0]?.chainId;
}

/** Entry point: detects the input type (or uses opt.chainId), auto-detects the EVM chain by bytecode. */
export async function scanExplorer(input: string, opt: ExplorerOpts = {}): Promise<ExplorerReport> {
  const d = detectInput(input);
  const pick = opt.chainId && opt.chainId !== 'auto' ? opt.chainId : undefined;
  if (pick === 'bitcoin' || d.kind === 'btc' || d.kind === 'btc-tx') return btcLookup(input);
  if (pick === 'solana' || (d.kind === 'solana' && !pick)) return scanSolana(d.value, opt, input);
  if (pick === 'tron' || (d.kind === 'tron' && !pick)) return scanTron(d.value, opt, input);
  if (d.kind === 'evm') {
    let chain = pick ?? d.chainHint;
    let alsoOn: string[] = [];
    if (!chain) {
      const found = await detectEvmChains(d.value, opt.etherscanKey);
      chain = (await pickTradedChain(d.value, found)) ?? found[0] ?? 'ethereum';
      alsoOn = found.filter((c) => c !== chain);
    }
    const rep = await scanEvm(chain, d.value, opt, input);
    rep.alsoOn = alsoOn;
    return rep;
  }
  const r = newReport(input, d.kind, pick ?? d.chainHint ?? '', d.value);
  r.flags.push({ level: 'info', text: d.kind === 'evm-tx' ? 'That is a transaction hash: open it on the explorer (links above). Paste a contract or wallet address to scan.' : 'Not a recognised address. Paste an EVM (0x…), Solana, Tron (T…) or Bitcoin address, or an explorer link.' });
  return r;
}

/** Deployer check: for a contract, its creator's history; for a wallet, its own. */
export async function deployerCheck(input: string, opt: ExplorerOpts = {}): Promise<ExplorerReport> {
  const d = detectInput(input);
  if (d.kind === 'tron' || d.kind === 'solana') return scanExplorer(input, { ...opt, lite: true });
  if (d.kind !== 'evm') return scanExplorer(input, opt);
  let chain = opt.chainId && opt.chainId !== 'auto' ? opt.chainId : d.chainHint;
  if (!chain) {
    const found = await detectEvmChains(d.value, opt.etherscanKey);
    chain = (await pickTradedChain(d.value, found)) ?? found[0] ?? 'ethereum';
  }
  return scanEvm(chain, d.value, { ...opt, lite: true }, input);
}

// ── Flags ──────────────────────────────────────────────────────────────────

const DAY = 86_400_000;
const ago = (t: number) => {
  const d = (Date.now() - t) / DAY;
  return d < 1 ? `${Math.max(1, Math.round(d * 24))}h` : d < 60 ? `${Math.round(d)}d` : d < 730 ? `${Math.round(d / 30)}mo` : `${(d / 365).toFixed(1)}y`;
};

/** Plain-language findings, worst first. */
export function buildFlags(r: ExplorerReport): Flag[] {
  const f: Flag[] = [];
  const add = (level: FlagLevel, text: string, why?: string) => f.push({ level, text, why });
  if (r.kind === 'btc' || r.kind === 'btc-tx') return f;
  if (r.isContract === false) {
    add('info', 'Wallet (no contract code here).', r.kind === 'evm' ? 'An externally owned account: the deployer view below shows its history.' : undefined);
  }
  if (r.isContract) {
    if (r.contract?.verified === false && r.kind !== 'solana') add('high', 'Source code NOT verified.', 'Nobody can read what this contract does; the bytecode check below is the only view. Most scams skip verification.');
    else if (r.contract?.verified) add('ok', `Source verified (${r.contract.source}).`, 'Readable source matches the deployed bytecode.');
    if (r.proxy) add('medium', `Upgradeable proxy (${r.proxy.kind}).`, 'The owner / admin can replace the logic at any time: today’s safe code says nothing about tomorrow’s.');
    if (r.owner) {
      if (r.owner.renounced) add('ok', 'Ownership renounced.', `${r.owner.via} returns the zero / dead address.`);
      else add('medium', 'Has an active owner.', `${r.owner.via} returns ${r.owner.address}: that wallet holds the owner-only powers listed below.`);
    }
    if (r.code) {
      const c = r.code.counts;
      if (c.high) add('high', `${c.high} high-risk code pattern${c.high > 1 ? 's' : ''} in the verified source.`, 'See “Source code scan”: owner powers like blacklists, uncapped taxes, balance edits.');
      else if (c.medium) add('medium', `${c.medium} medium-risk code pattern${c.medium > 1 ? 's' : ''} in the source.`);
    }
    const hits = r.bytecode?.selectors.filter((s) => s.found && s.severity !== 'info') ?? [];
    const groups = [...new Set(hits.filter((h) => h.severity === 'high').map((h) => h.group))];
    if (groups.length) add(r.owner?.renounced ? 'medium' : 'high', `Bytecode has owner powers: ${groups.join(', ')}.`, `Found function selectors: ${hits.filter((h) => h.severity === 'high').map((h) => h.sig).join(', ')}.${r.owner?.renounced ? ' Ownership is renounced, so onlyOwner functions are likely dead.' : ''}`);
    else if (hits.length) add('low', `Bytecode has adjustable settings (${[...new Set(hits.map((h) => h.group))].join(', ')}).`);
    if (r.bytecode?.selfdestruct) add('medium', 'SELFDESTRUCT opcode present.', 'The contract may be able to delete itself (heuristic opcode scan).');
  }
  const s = r.solana;
  if (s?.kind === 'mint') {
    if (s.mintAuthority) add('high', 'Mint authority is active.', `${s.mintAuthority} can print unlimited new supply.`);
    else if (s.mintAuthority === null) add('ok', 'Mint authority revoked.');
    if (s.freezeAuthority) add('high', 'Freeze authority is active.', `${s.freezeAuthority} can freeze any holder’s tokens (they cannot sell).`);
    else if (s.freezeAuthority === null) add('ok', 'Freeze authority revoked.');
    for (const e of s.extensions) if (e.risky) add('medium', `Token-2022: ${RISKY_EXT[e.name] ?? e.name}${e.detail ? ` (${e.detail})` : ''}.`);
  } else if (s && !s.exists) add('info', 'No such account on Solana mainnet.');
  if (r.tron?.tags.some((t) => t.startsWith('⚠'))) add('high', 'TronScan has a warning tag on this contract.');
  const t = r.token;
  if (t?.holders !== undefined) {
    if (t.holders < 50) add('medium', `Only ${t.holders.toLocaleString()} holders.`, 'Very thin distribution: a few wallets control the price.');
  }
  const top = r.holders.filter((h) => h.pct !== undefined && !/burn|dead|null/i.test(h.label ?? '') && !isDeadOwner(h.address));
  const top10 = top.slice(0, 10).reduce((a, h) => a + (h.pct ?? 0), 0);
  if (top.length && top10 > 50) add(top10 > 80 ? 'high' : 'medium', `Top 10 holders own ${top10.toFixed(0)}%.`, 'Includes pools, lockers and exchanges: check the labels.');
  if (r.creation?.at && Date.now() - r.creation.at < 3 * DAY) add('medium', `Contract is new (${ago(r.creation.at)} old).`, 'Most rugs happen in the first days.');
  const dep = r.deployer;
  if (dep && r.isContract !== false) {
    const n = dep.deploys.length;
    if (n >= 10) add('high', `Deployer created ${n}${dep.txLoaded >= dep.cap ? '+' : ''} contracts.`, 'Serial deployer: common for launch-and-rug wallets. Check what happened to their other tokens.');
    else if (n >= 3) add('medium', `Deployer created ${n} contracts.`, 'Check the deployer’s other tokens below.');
    if (dep.firstTxAt && r.creation?.at && r.creation.at - dep.firstTxAt < DAY) add('medium', 'Deployer wallet was brand new at launch.', 'Fresh wallets hide history: a common rug pattern (not proof).');
  }
  if (dep && r.isContract === false && dep.deploys.length >= 3) add(dep.deploys.length >= 10 ? 'high' : 'medium', `This wallet deployed ${dep.deploys.length}${dep.txLoaded >= dep.cap ? '+' : ''} contracts.`, 'Serial deployer: check what happened to its earlier tokens.');
  const order: Record<FlagLevel, number> = { high: 0, medium: 1, low: 2, info: 3, ok: 4 };
  return f.sort((a, b) => order[a.level] - order[b.level]);
}
function finishFlags(r: ExplorerReport): void {
  r.flags = buildFlags(r);
}

/** Explorer links for a report (address page, code tab, token page, Blockscout, Sourcify, other chains). */
export function reportLinks(r: ExplorerReport): Array<{ label: string; url: string }> {
  const out: Array<{ label: string; url: string }> = [];
  const push = (label: string, url: string | undefined) => url && !out.some((x) => x.url === url) && out.push({ label, url });
  const site = siteOf(r.chainId);
  if (!r.address) return out;
  if (r.kind === 'evm-tx') {
    for (const c of ['ethereum', 'bsc', 'base', 'arbitrum', 'polygon', 'optimism', 'avalanche']) push(siteOf(c)?.name ?? c, pageUrl(c, 'tx', r.address));
    return out;
  }
  if (r.chainId === 'bitcoin') {
    push('mempool.space', pageUrl('bitcoin', r.kind === 'btc-tx' ? 'tx' : 'address', r.address));
    push('Blockstream', `https://blockstream.info/${r.kind === 'btc-tx' ? 'tx' : 'address'}/${encodeURIComponent(r.address)}`);
    return out;
  }
  if (site) {
    push(site.name, pageUrl(r.chainId, r.token ? 'token' : 'address', r.address));
    if (r.isContract && r.chainId !== 'solana') push(`${site.name} code`, pageUrl(r.chainId, 'code', r.address));
    if (r.token && r.chainId !== 'solana' && r.chainId !== 'tron') push(`${site.name} holders`, `${pageUrl(r.chainId, 'token', r.address)}#balances`);
  }
  if (r.chainId === 'solana') {
    push('Solana Explorer', `https://explorer.solana.com/address/${encodeURIComponent(r.address)}`);
    if (r.solana?.kind === 'mint') push('RugCheck', `https://rugcheck.xyz/tokens/${encodeURIComponent(r.address)}`);
  }
  const bs = BLOCKSCOUT[r.chainId];
  if (bs) push('Blockscout', `${bs}/address/${r.address}`);
  const evm = chainOf(r.chainId).evm;
  if (evm && r.isContract) push('Sourcify', `https://repo.sourcify.dev/${evm}/${r.address}`);
  if (r.token) push('DexScreener', `https://dexscreener.com/${r.chainId}/${r.address}`);
  if (r.proxy?.implementation) push('Implementation', pageUrl(r.chainId, 'code', r.proxy.implementation));
  return out;
}
