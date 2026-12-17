/**
 * Hyperliquid request signing (port of hyperliquid-python-sdk hyperliquid/utils/signing.py; tests/hlSign.test.ts checks
 * it against that SDK's published test vectors).
 *
 *  L1 actions (order / cancel / updateLeverage), signed by the TRADE-ONLY agent key held in this browser:
 *    hash = keccak256( msgpack(action) ‖ nonce (u64 BE) ‖ 0x00 | 0x01 ‖ vault )
 *    EIP-712 { name:'Exchange', version:'1', chainId:1337, verifyingContract:0x0 }
 *            Agent(string source, bytes32 connectionId) with source 'a' mainnet / 'b' testnet.
 *  User-signed actions (approveAgent, withdraw3) are signed by the user's OWN wallet (EIP-712 via
 *  eth_signTypedData_v4): `userTypedData` builds the payload; the private key never enters TradeMax.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, evmAddressFromPrivateKey, hexToBytes } from '../coin/hotWallet';

// ── msgpack (the subset Python msgpack.packb emits for these actions: map, array, str, int, bool, nil) ──
export type MP = null | boolean | number | bigint | string | MP[] | { [k: string]: MP | undefined };

export function msgpack(v: MP): Uint8Array {
  const out: number[] = [];
  const be = (n: bigint, bytes: number) => {
    for (let i = bytes - 1; i >= 0; i--) out.push(Number((n >> BigInt(8 * i)) & 0xffn));
  };
  const enc = (x: MP | undefined): void => {
    if (x === null || x === undefined) out.push(0xc0);
    else if (x === true) out.push(0xc3);
    else if (x === false) out.push(0xc2);
    else if (typeof x === 'number' || typeof x === 'bigint') {
      if (typeof x === 'number' && !Number.isInteger(x)) throw new Error('msgpack: floats are not used on the wire');
      const n = BigInt(x);
      if (n >= 0n) {
        if (n < 128n) out.push(Number(n));
        else if (n < 256n) (out.push(0xcc), be(n, 1));
        else if (n < 65536n) (out.push(0xcd), be(n, 2));
        else if (n < 4294967296n) (out.push(0xce), be(n, 4));
        else (out.push(0xcf), be(n, 8));
      } else {
        const m = (bits: number) => n & ((1n << BigInt(bits)) - 1n);
        if (n >= -32n) out.push(Number(m(8)));
        else if (n >= -128n) (out.push(0xd0), be(m(8), 1));
        else if (n >= -32768n) (out.push(0xd1), be(m(16), 2));
        else if (n >= -2147483648n) (out.push(0xd2), be(m(32), 4));
        else (out.push(0xd3), be(m(64), 8));
      }
    } else if (typeof x === 'string') {
      const b = new TextEncoder().encode(x);
      if (b.length < 32) out.push(0xa0 | b.length);
      else if (b.length < 256) out.push(0xd9, b.length);
      else if (b.length < 65536) (out.push(0xda), be(BigInt(b.length), 2));
      else (out.push(0xdb), be(BigInt(b.length), 4));
      out.push(...b);
    } else if (Array.isArray(x)) {
      if (x.length < 16) out.push(0x90 | x.length);
      else if (x.length < 65536) (out.push(0xdc), be(BigInt(x.length), 2));
      else (out.push(0xdd), be(BigInt(x.length), 4));
      x.forEach(enc);
    } else {
      // Insertion order, like a Python dict. Undefined values are skipped (absent keys).
      const ks = Object.keys(x).filter((k) => x[k] !== undefined);
      if (ks.length < 16) out.push(0x80 | ks.length);
      else (out.push(0xde), be(BigInt(ks.length), 2));
      for (const k of ks) (enc(k), enc(x[k]));
    }
  };
  enc(v);
  return Uint8Array.from(out);
}

/** float_to_wire: ≤ 8 decimals, trailing zeros stripped ('100', '0.0147', '1670.1'); throws if it would round. */
export function floatToWire(x: number): string {
  const r = x.toFixed(8);
  if (Math.abs(Number(r) - x) >= 1e-12) throw new Error(`float_to_wire causes rounding: ${x}`);
  const s = r.replace(/0+$/, '').replace(/\.$/, '');
  return s === '-0' ? '0' : s;
}

const cat = (...xs: Uint8Array[]) => {
  const o = new Uint8Array(xs.reduce((n, x) => n + x.length, 0));
  let i = 0;
  for (const x of xs) (o.set(x, i), (i += x.length));
  return o;
};
const fixed = (n: number | bigint, len: number) => {
  const b = new Uint8Array(len);
  let v = BigInt(n);
  for (let i = len - 1; i >= 0; i--) ((b[i] = Number(v & 0xffn)), (v >>= 8n));
  return b;
};
const kstr = (s: string) => keccak_256(new TextEncoder().encode(s));
const addrWord = (a: string) => cat(new Uint8Array(12), hexToBytes(a));

export function actionHash(action: MP, vault: string | null, nonce: number): Uint8Array {
  return keccak_256(cat(msgpack(action), fixed(nonce, 8), vault ? cat(Uint8Array.of(1), hexToBytes(vault)) : Uint8Array.of(0)));
}

const DOMAIN_T = kstr('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)');
const ZERO = '0x0000000000000000000000000000000000000000';
const domainSeparator = (name: string, chainId: number) => keccak_256(cat(DOMAIN_T, kstr(name), kstr('1'), fixed(chainId, 32), addrWord(ZERO)));
const digest = (domain: Uint8Array, struct: Uint8Array) => keccak_256(cat(Uint8Array.of(0x19, 0x01), domain, struct));

export interface Sig {
  r: string;
  s: string;
  v: number;
}

function signDigest(d: Uint8Array, priv: string): Sig {
  const sig = secp256k1.sign(d, hexToBytes(priv), { prehash: false, format: 'recovered' });
  return { r: `0x${bytesToHex(sig.slice(1, 33))}`, s: `0x${bytesToHex(sig.slice(33, 65))}`, v: 27 + sig[0] };
}

/** The EIP-712 digest an agent key signs for an L1 action. */
export function l1Digest(action: MP, vault: string | null, nonce: number, mainnet: boolean): Uint8Array {
  const struct = keccak_256(cat(kstr('Agent(string source,bytes32 connectionId)'), kstr(mainnet ? 'a' : 'b'), actionHash(action, vault, nonce)));
  return digest(domainSeparator('Exchange', 1337), struct);
}

export function signL1(priv: string, action: MP, nonce: number, mainnet: boolean, vault: string | null = null): Sig {
  return signDigest(l1Digest(action, vault, nonce, mainnet), priv);
}

// ── user-signed actions (the user's own wallet signs; these builders only make the typed data) ──
export const USER_TYPES = {
  'HyperliquidTransaction:ApproveAgent': [
    { name: 'hyperliquidChain', type: 'string' },
    { name: 'agentAddress', type: 'address' },
    { name: 'agentName', type: 'string' },
    { name: 'nonce', type: 'uint64' },
  ],
  'HyperliquidTransaction:Withdraw': [
    { name: 'hyperliquidChain', type: 'string' },
    { name: 'destination', type: 'string' },
    { name: 'amount', type: 'string' },
    { name: 'time', type: 'uint64' },
  ],
} as const;
export type UserType = keyof typeof USER_TYPES;

/** eth_signTypedData_v4 payload. `signatureChainId` = the wallet's current chain (wallets refuse a mismatched domain). */
export function userTypedData(primaryType: UserType, message: Record<string, string | number>, signatureChainId: number) {
  return {
    domain: { name: 'HyperliquidSignTransaction', version: '1', chainId: signatureChainId, verifyingContract: ZERO },
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' },
      ],
      [primaryType]: USER_TYPES[primaryType],
    },
    primaryType,
    message,
  };
}

/** The digest a wallet computes for `userTypedData`. */
export function userDigest(primaryType: UserType, message: Record<string, string | number>, signatureChainId: number): Uint8Array {
  const fields = USER_TYPES[primaryType];
  const typeStr = `${primaryType}(${fields.map((f) => `${f.type} ${f.name}`).join(',')})`;
  const enc = fields.map((f) => (f.type === 'string' ? kstr(String(message[f.name])) : f.type === 'address' ? addrWord(String(message[f.name])) : fixed(BigInt(message[f.name]), 32)));
  return digest(domainSeparator('HyperliquidSignTransaction', signatureChainId), keccak_256(cat(kstr(typeStr), ...enc)));
}

/** Local signing of a user action: tests only (in the app the user's wallet signs). */
export function signUser(priv: string, primaryType: UserType, message: Record<string, string | number>, signatureChainId: number): Sig {
  return signDigest(userDigest(primaryType, message, signatureChainId), priv);
}

/** Splits a 65-byte 0x signature from eth_signTypedData_v4 into {r, s, v}. */
export function splitSig(hex: string): Sig {
  const h = hex.replace(/^0x/, '');
  if (h.length !== 130) throw new Error('unexpected signature length');
  const v = Number.parseInt(h.slice(128, 130), 16);
  return { r: `0x${h.slice(0, 64)}`, s: `0x${h.slice(64, 128)}`, v: v < 27 ? v + 27 : v };
}

/** A fresh trade-only agent key (32 random bytes) and its address. */
export function newAgentKey(): { priv: string; address: string } {
  const priv = `0x${bytesToHex(secp256k1.utils.randomSecretKey())}`;
  return { priv, address: evmAddressFromPrivateKey(priv) };
}
