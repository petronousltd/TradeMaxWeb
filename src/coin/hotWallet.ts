/**
 * Dedicated HOT-WALLET signer for the Coin tab's UNATTENDED auto-trading (path B of "real wallet connect that is use
 * for auto trading"). Unlike src/coin/wallet.ts (extension, approve-each, no key), this module signs a transaction
 * itself, from a trading-only private key the USER loaded into the encrypted vault. It is OFF by default, only active
 * while a key is loaded AND the "Unattended auto-sign" switch is on, and every trade must still pass the tradeRules
 * limits (src/coin/tradeRules.ts checkLimits / guardBuy) before it is signed — enforced by the callers that use it.
 *
 * Pure, testable crypto (no network, no vault I/O):
 *   EVM     secp256k1 pubkey → keccak_256 → last-20-bytes checksummed address; an EIP-1559 (type 0x02) transaction
 *           builder, a reference RLP encoder, and sign (recovery id → yParity). All verified in tests against the
 *           published EIP-155 signing vector and round-trip sender recovery. No curve math is hand-rolled — it comes
 *           from the audited @noble/curves + @noble/hashes.
 *   Solana  ed25519 sign of a serialized (legacy or v0) transaction's message, placing the signature in the fee
 *           payer's slot; address = base58(pubkey).
 *
 * The in-memory signer registry at the bottom holds the loaded keys for THIS process only (never serialized, never
 * logged); clear()/forget() wipes it. A browser tab, the desktop app or the 24/7 server engine page each hold their
 * own copy only while armed.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { b58decode, b58encode, sameAddr } from './wallet';

// ── Byte helpers ──────────────────────────────────────────────────────────────

export function hexToBytes(hex: string): Uint8Array {
  let h = hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
  if (h.length % 2) h = `0${h}`;
  if (!/^[0-9a-fA-F]*$/.test(h)) throw new Error('not hex');
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}
export function bytesToHex(b: Uint8Array): string {
  let s = '';
  for (const x of b) s += x.toString(16).padStart(2, '0');
  return s;
}
export function concatBytes(...arrs: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const a of arrs) n += a.length;
  const out = new Uint8Array(n);
  let p = 0;
  for (const a of arrs) {
    out.set(a, p);
    p += a.length;
  }
  return out;
}
/** A non-negative bigint as the shortest big-endian byte string (0 → empty, as RLP / EIP-1559 require). */
export function bigintToBytes(n: bigint): Uint8Array {
  if (n < 0n) throw new Error('negative');
  if (n === 0n) return new Uint8Array();
  let h = n.toString(16);
  if (h.length % 2) h = `0${h}`;
  return hexToBytes(h);
}
export function bytesToBigint(b: Uint8Array): bigint {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  return n;
}
export function b64encode(bytes: Uint8Array): string {
  if (typeof btoa === 'function') {
    let bin = '';
    for (const x of bytes) bin += String.fromCharCode(x);
    return btoa(bin);
  }
  // Node without atob/btoa (tests / server build helpers).
  return (globalThis as { Buffer?: { from(b: Uint8Array): { toString(enc: string): string } } }).Buffer!.from(bytes).toString('base64');
}

// ── RLP encoding (Ethereum yellow-paper; verified against reference vectors) ───

export type RlpItem = Uint8Array | RlpItem[];

function rlpLength(len: number, offset: number): Uint8Array {
  if (len < 56) return new Uint8Array([offset + len]);
  const lenBytes = bigintToBytes(BigInt(len));
  return concatBytes(new Uint8Array([offset + 55 + lenBytes.length]), lenBytes);
}
export function rlpEncode(item: RlpItem): Uint8Array {
  if (Array.isArray(item)) {
    const body = concatBytes(...item.map(rlpEncode));
    return concatBytes(rlpLength(body.length, 0xc0), body);
  }
  if (item.length === 1 && item[0] < 0x80) return item;
  return concatBytes(rlpLength(item.length, 0x80), item);
}

// ── EVM address (EIP-55 checksum) ──────────────────────────────────────────────

/** Normalises a 32-byte secp256k1 private key (hex, with or without 0x). */
export function normalizeEvmKey(raw: string): Uint8Array {
  const b = hexToBytes(raw.trim());
  if (b.length !== 32) throw new Error('An EVM private key is 32 bytes (64 hex characters)');
  if (bytesToBigint(b) === 0n) throw new Error('invalid private key (zero)');
  return b;
}
export function evmAddressFromPublicKey(pub: Uint8Array): string {
  const body = pub.length === 65 ? pub.slice(1) : pub.length === 64 ? pub : (() => { throw new Error('bad public key'); })();
  const hash = keccak_256(body);
  return toChecksumAddress(bytesToHex(hash.slice(-20)));
}
export function evmAddressFromPrivateKey(priv: Uint8Array | string): string {
  const pk = typeof priv === 'string' ? normalizeEvmKey(priv) : priv;
  return evmAddressFromPublicKey(secp256k1.getPublicKey(pk, false));
}
/** EIP-55 mixed-case checksum of a 20-byte hex address (no 0x in / 0x out). */
export function toChecksumAddress(hexAddr: string): string {
  const addr = hexAddr.toLowerCase().replace(/^0x/, '');
  const hash = bytesToHex(keccak_256(new TextEncoder().encode(addr)));
  let out = '0x';
  for (let i = 0; i < addr.length; i++) out += parseInt(hash[i], 16) >= 8 ? addr[i].toUpperCase() : addr[i];
  return out;
}

// ── EIP-1559 (type 0x02) transaction ───────────────────────────────────────────

export interface Eip1559Tx {
  chainId: bigint;
  nonce: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  gasLimit: bigint;
  /** 20-byte hex address. */
  to: string;
  value: bigint;
  /** 0x-prefixed calldata (may be '0x'). */
  data: string;
  /** Always empty here (no access list). */
  accessList?: [];
}

const txFields = (t: Eip1559Tx): RlpItem[] => [
  bigintToBytes(t.chainId),
  bigintToBytes(t.nonce),
  bigintToBytes(t.maxPriorityFeePerGas),
  bigintToBytes(t.maxFeePerGas),
  bigintToBytes(t.gasLimit),
  hexToBytes(t.to),
  bigintToBytes(t.value),
  hexToBytes(t.data || '0x'),
  [],
];

/** keccak256(0x02 || rlp([chainId, nonce, maxPrio, maxFee, gas, to, value, data, []])) — the hash the sender signs. */
export function eip1559SigningHash(t: Eip1559Tx): Uint8Array {
  const payload = concatBytes(new Uint8Array([0x02]), rlpEncode(txFields(t)));
  return keccak_256(payload);
}

export interface SignedTx {
  /** 0x-prefixed raw transaction for eth_sendRawTransaction. */
  raw: string;
  /** 0x-prefixed transaction hash (keccak256 of the signed envelope). */
  hash: string;
  from: string;
}

/** Signs an EIP-1559 transaction with a secp256k1 private key (recovery id → yParity). */
export function signEip1559(t: Eip1559Tx, priv: Uint8Array | string): SignedTx {
  const pk = typeof priv === 'string' ? normalizeEvmKey(priv) : priv;
  const h = eip1559SigningHash(t);
  const sig = secp256k1.sign(h, pk, { prehash: false, format: 'recovered' });
  const yParity = sig[0]; // 0 or 1
  const r = sig.slice(1, 33);
  const s = sig.slice(33, 65);
  const signed = concatBytes(
    new Uint8Array([0x02]),
    // RLP integers carry no leading zero bytes (about 1 signature in 128 has one in r or s): nodes refuse the padded form.
    rlpEncode([...txFields(t), bigintToBytes(BigInt(yParity)), bigintToBytes(bytesToBigint(r)), bigintToBytes(bytesToBigint(s))]),
  );
  return { raw: `0x${bytesToHex(signed)}`, hash: `0x${bytesToHex(keccak_256(signed))}`, from: evmAddressFromPrivateKey(pk) };
}

// ── EVM RPC (fetch injected so tests never touch the network) ───────────────────

export interface EvmRpc {
  (method: string, params: unknown[]): Promise<unknown>;
}

const toBig = (x: unknown): bigint => BigInt(typeof x === 'string' ? x : `0x${Number(x).toString(16)}`);

/**
 * Fills nonce / gas / fee fields from the chain and builds the EIP-1559 tx. nonce via eth_getTransactionCount
 * 'pending'; gasLimit via eth_estimateGas (+25 % head-room); fees via eth_maxPriorityFeePerGas + eth_feeHistory base,
 * falling back to eth_gasPrice. `rpc` is injected (coinTradeMount wires it to the public RPCs in swap.ts).
 */
export async function buildEip1559(o: { rpc: EvmRpc; chainId: number; from: string; to: string; data: string; value: bigint }): Promise<Eip1559Tx> {
  const nonce = toBig(await o.rpc('eth_getTransactionCount', [o.from, 'pending']));
  let gasLimit: bigint;
  try {
    const est = toBig(await o.rpc('eth_estimateGas', [{ from: o.from, to: o.to, value: `0x${o.value.toString(16)}`, data: o.data || '0x' }]));
    gasLimit = (est * 125n) / 100n;
  } catch (e) {
    // The node already knows this call fails: sending it would only burn the fee.
    if (/revert|insufficient (funds|balance)|exceeds balance/i.test(e instanceof Error ? e.message : String(e))) throw e;
    gasLimit = 300_000n; // no answer: conservative fallback for a router swap
  }
  let maxPriorityFeePerGas: bigint;
  let baseFee: bigint;
  try {
    maxPriorityFeePerGas = toBig(await o.rpc('eth_maxPriorityFeePerGas', []));
  } catch {
    maxPriorityFeePerGas = 1_500_000_000n; // 1.5 gwei
  }
  try {
    const fh = (await o.rpc('eth_feeHistory', ['0x1', 'latest', []])) as { baseFeePerGas?: string[] };
    const last = fh?.baseFeePerGas?.at(-1);
    baseFee = last ? toBig(last) : 0n;
  } catch {
    baseFee = 0n;
  }
  if (baseFee === 0n) {
    const gp = toBig(await o.rpc('eth_gasPrice', []));
    baseFee = gp;
    if (maxPriorityFeePerGas > gp) maxPriorityFeePerGas = gp;
  }
  const maxFeePerGas = baseFee * 2n + maxPriorityFeePerGas;
  return { chainId: BigInt(o.chainId), nonce, maxPriorityFeePerGas, maxFeePerGas, gasLimit, to: o.to, value: o.value, data: o.data || '0x', accessList: [] };
}

// ── Solana transaction signing (ed25519) ────────────────────────────────────────

/** compact-u16 ("shortvec") decoder → { value, size } (Solana wire format for array lengths). */
export function decodeShortvec(bytes: Uint8Array, offset = 0): { value: number; size: number } {
  let value = 0;
  let size = 0;
  for (;;) {
    const byte = bytes[offset + size];
    value |= (byte & 0x7f) << (size * 7);
    size++;
    if ((byte & 0x80) === 0) break;
    if (size > 3) throw new Error('bad shortvec');
  }
  return { value: value >>> 0, size };
}

export interface SolSecret {
  secretSeed: Uint8Array; // 32-byte ed25519 seed
  publicKey: Uint8Array; // 32-byte
  address: string; // base58(publicKey)
}

/** Accepts a 64-byte secret key (seed||pubkey), a 32-byte seed, or a base58 encoding of either. */
export function normalizeSolKey(raw: string | Uint8Array): SolSecret {
  let bytes: Uint8Array;
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (t.startsWith('[')) bytes = new Uint8Array(JSON.parse(t) as number[]);
    else if (/^[0-9a-fA-F]+$/.test(t) && (t.length === 64 || t.length === 128)) bytes = hexToBytes(t);
    else bytes = b58decode(t);
  } else bytes = raw;
  let seed: Uint8Array;
  if (bytes.length === 64) seed = bytes.slice(0, 32);
  else if (bytes.length === 32) seed = bytes;
  else throw new Error('A Solana secret key is 64 bytes (or a 32-byte seed)');
  const publicKey = ed25519.getPublicKey(seed);
  // When a full 64-byte key was given, sanity-check its embedded public key.
  if (bytes.length === 64 && bytesToHex(bytes.slice(32)) !== bytesToHex(publicKey)) throw new Error('secret key and public key do not match');
  return { secretSeed: seed, publicKey, address: b58encode(publicKey) };
}

/**
 * Signs a serialized Solana transaction (legacy or v0) for `secret`, writing the signature into the slot of the
 * account that matches `secret`'s public key. Returns the fully-serialized signed transaction bytes.
 */
export function signSolTransaction(txBytes: Uint8Array, secret: SolSecret): Uint8Array {
  const sv = decodeShortvec(txBytes, 0);
  const sigCount = sv.value;
  const sigStart = sv.size;
  const messageStart = sigStart + sigCount * 64;
  const message = txBytes.slice(messageStart);
  // Parse the message header + static account keys to find our signer index.
  let p = 0;
  const versioned = (message[0] & 0x80) !== 0;
  if (versioned) p += 1; // version byte
  const numRequiredSignatures = message[p];
  p += 3; // numRequiredSignatures, numReadonlySigned, numReadonlyUnsigned
  const keys = decodeShortvec(message, p);
  p += keys.size;
  let signerIndex = -1;
  for (let i = 0; i < keys.value; i++) {
    const key = message.slice(p + i * 32, p + i * 32 + 32);
    if (i < numRequiredSignatures && bytesToHex(key) === bytesToHex(secret.publicKey)) {
      signerIndex = i;
      break;
    }
  }
  if (signerIndex < 0) throw new Error('This transaction does not require a signature from the hot wallet');
  const signature = ed25519.sign(message, secret.secretSeed);
  const out = txBytes.slice();
  out.set(signature, sigStart + signerIndex * 64);
  return out;
}

/** The transaction id (first signature, base58) of a signed Solana transaction. */
export function solSignatureOf(signed: Uint8Array): string {
  const at = decodeShortvec(signed, 0).size;
  return b58encode(signed.slice(at, at + 64));
}

// ── In-memory signer registry (memory only; never serialized or logged) ─────────

export class EvmHotSigner {
  readonly address: string;
  private readonly priv: Uint8Array;
  constructor(privHex: string) {
    this.priv = normalizeEvmKey(privHex);
    this.address = evmAddressFromPrivateKey(this.priv);
  }
  signTx(t: Eip1559Tx): SignedTx {
    return signEip1559(t, this.priv);
  }
  /** Overwrites the key bytes in memory. */
  wipe(): void {
    this.priv.fill(0);
  }
}

export class SolHotSigner {
  readonly address: string;
  private readonly secret: SolSecret;
  constructor(secret: string | Uint8Array) {
    this.secret = normalizeSolKey(secret);
    this.address = this.secret.address;
  }
  sign(txBytes: Uint8Array): Uint8Array {
    return signSolTransaction(txBytes, this.secret);
  }
  wipe(): void {
    this.secret.secretSeed.fill(0);
  }
}

interface HotState {
  /** The "Unattended auto-sign" switch. Active trading also needs a loaded signer. */
  enabled: boolean;
  evm?: EvmHotSigner;
  sol?: SolHotSigner;
}
const H: HotState = { enabled: false };

export const setUnattended = (on: boolean): void => {
  H.enabled = on;
};
export const unattendedEnabled = (): boolean => H.enabled;
/** True only when unattended is on AND at least one key is loaded. */
export const isUnattendedActive = (): boolean => H.enabled && !!(H.evm || H.sol);

export function loadEvmHotKey(privHex: string): string {
  H.evm?.wipe();
  H.evm = new EvmHotSigner(privHex);
  return H.evm.address;
}
export function loadSolHotKey(secret: string | Uint8Array): string {
  H.sol?.wipe();
  H.sol = new SolHotSigner(secret);
  return H.sol.address;
}
export const hotEvm = (): EvmHotSigner | undefined => H.evm;
export const hotSol = (): SolHotSigner | undefined => H.sol;
export const hotAddress = (kind: 'evm' | 'sol'): string | undefined => (kind === 'evm' ? H.evm?.address : H.sol?.address);

/** Forgets the key(s): wipes bytes, drops the signer and turns the switch off. */
export function forgetHotKeys(kind?: 'evm' | 'sol'): void {
  if (!kind || kind === 'evm') {
    H.evm?.wipe();
    H.evm = undefined;
  }
  if (!kind || kind === 'sol') {
    H.sol?.wipe();
    H.sol = undefined;
  }
  if (!H.evm && !H.sol) H.enabled = false;
}

/** May the hot wallet auto-sign for `owner` on this kind of chain right now? (switch on + key loaded + same address). */
export function canAutoSign(kind: 'evm' | 'sol', owner: string | undefined): boolean {
  if (!isUnattendedActive()) return false;
  const addr = hotAddress(kind);
  return !!addr && !!owner && sameAddr(addr, owner);
}
