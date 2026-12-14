import { describe, expect, it, beforeEach } from 'vitest';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import * as HW from '../src/coin/hotWallet';
import * as R from '../src/coin/tradeRules';
import { b58encode } from '../src/coin/wallet';

// All keys below are PUBLIC test vectors (the famous EIP-155 example key, RFC-style throwaway seeds). No real funds.
const EIP155_KEY = '4646464646464646464646464646464646464646464646464646464646464646';
const EIP155_ADDRESS = '0x9d8A62f656a8d1615C1294fd71e9CFb3E4855A4F';

describe('RLP encoder (reference vectors)', () => {
  const hex = (b: Uint8Array) => HW.bytesToHex(b);
  const str = (s: string) => new TextEncoder().encode(s);
  it('matches the Ethereum yellow-paper vectors', () => {
    expect(hex(HW.rlpEncode(str('dog')))).toBe('83646f67');
    expect(hex(HW.rlpEncode(new Uint8Array()))).toBe('80'); // empty string
    expect(hex(HW.rlpEncode([]))).toBe('c0'); // empty list
    expect(hex(HW.rlpEncode(HW.bigintToBytes(0x0fn)))).toBe('0f'); // single byte < 0x80 encodes as itself
    expect(hex(HW.rlpEncode(HW.bigintToBytes(1024n)))).toBe('820400');
    expect(hex(HW.rlpEncode([str('cat'), str('dog')]))).toBe('c88363617483646f67');
  });
  it('encodes a long string with the 0xb7+len-of-len prefix', () => {
    const long = new Uint8Array(56).fill(0x61); // 56 × 'a'
    expect(hex(HW.rlpEncode(long)).slice(0, 4)).toBe('b838'); // 0xb8, length 0x38 = 56
  });
});

describe('EVM address derivation', () => {
  it('derives the known EIP-155 example address (secp256k1 → keccak → last 20 bytes, EIP-55)', () => {
    expect(HW.evmAddressFromPrivateKey(EIP155_KEY)).toBe(EIP155_ADDRESS);
  });
  it('EIP-55 checksum matches a well-known address', () => {
    expect(HW.toChecksumAddress('0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed')).toBe('0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed');
  });
  it('rejects a malformed key', () => {
    expect(() => HW.evmAddressFromPrivateKey('0x1234')).toThrow();
  });
});

describe('EIP-1559 signing', () => {
  const tx: HW.Eip1559Tx = {
    chainId: 1n,
    nonce: 7n,
    maxPriorityFeePerGas: 1_500_000_000n,
    maxFeePerGas: 30_000_000_000n,
    gasLimit: 120_000n,
    to: '0x3535353535353535353535353535353535353535',
    value: 1_000_000_000_000_000n,
    data: '0xabcdef',
    accessList: [],
  };
  it('produces a type-0x02 envelope whose sender recovers to the key address', () => {
    const signed = HW.signEip1559(tx, EIP155_KEY);
    expect(signed.raw.startsWith('0x02')).toBe(true);
    expect(signed.from).toBe(EIP155_ADDRESS);
  });
  it('the signature equals an independent noble sign of the same keccak signing-hash (deterministic)', () => {
    // Rebuild the signing hash independently from our exported RLP + noble keccak, then sign with noble directly.
    const fields: HW.RlpItem[] = [
      HW.bigintToBytes(tx.chainId), HW.bigintToBytes(tx.nonce), HW.bigintToBytes(tx.maxPriorityFeePerGas), HW.bigintToBytes(tx.maxFeePerGas),
      HW.bigintToBytes(tx.gasLimit), HW.hexToBytes(tx.to), HW.bigintToBytes(tx.value), HW.hexToBytes(tx.data), [],
    ];
    const payload = new Uint8Array([0x02, ...HW.rlpEncode(fields)]);
    const h = keccak_256(payload);
    expect(HW.bytesToHex(HW.eip1559SigningHash(tx))).toBe(HW.bytesToHex(h));
    const sig = secp256k1.sign(h, HW.hexToBytes(EIP155_KEY), { prehash: false, format: 'recovered' });
    const signed = HW.signEip1559(tx, EIP155_KEY);
    // Our serialized envelope must contain exactly noble's r and s.
    expect(signed.raw).toContain(HW.bytesToHex(sig.slice(1, 33)));
    expect(signed.raw).toContain(HW.bytesToHex(sig.slice(33, 65)));
  });
  it('verifies the published EIP-155 LEGACY tx vector through our RLP + keccak (full crypto pipeline)', () => {
    const ib = (n: bigint) => HW.bigintToBytes(n);
    const fields: HW.RlpItem[] = [ib(9n), ib(20_000_000_000n), ib(21_000n), HW.hexToBytes('3535353535353535353535353535353535353535'), ib(1_000_000_000_000_000_000n), new Uint8Array(), ib(1n), new Uint8Array(), new Uint8Array()];
    const h = keccak_256(HW.rlpEncode(fields));
    const sig = secp256k1.sign(h, HW.hexToBytes(EIP155_KEY), { prehash: false, format: 'recovered' });
    expect(HW.bytesToHex(sig.slice(1, 33))).toBe('28ef61340bd939bc2195fe537567866003e1a15d3c71ff63e1590620aa636276');
    expect(HW.bytesToHex(sig.slice(33, 65))).toBe('67cbe9d8997f761aecb703304b3800ccf555c9f3dc64214b297fb1966a3b6d83');
    expect(27 + sig[0]).toBe(27);
  });
});

describe('buildEip1559 (mocked RPC)', () => {
  it('fills nonce from pending, buffers estimated gas, and derives maxFee from base + priority', async () => {
    const calls: string[] = [];
    const rpc: HW.EvmRpc = async (m) => {
      calls.push(m);
      if (m === 'eth_getTransactionCount') return '0x5';
      if (m === 'eth_estimateGas') return '0x5208'; // 21000
      if (m === 'eth_maxPriorityFeePerGas') return '0x3b9aca00'; // 1 gwei
      if (m === 'eth_feeHistory') return { baseFeePerGas: ['0x77359400'] }; // 2 gwei
      throw new Error(`unexpected ${m}`);
    };
    const t = await HW.buildEip1559({ rpc, chainId: 8453, from: '0x'.padEnd(42, '1'), to: '0x'.padEnd(42, '2'), data: '0x', value: 0n });
    expect(t.nonce).toBe(5n);
    expect(t.gasLimit).toBe((21_000n * 125n) / 100n); // +25%
    expect(t.maxPriorityFeePerGas).toBe(1_000_000_000n);
    expect(t.maxFeePerGas).toBe(2_000_000_000n * 2n + 1_000_000_000n);
    expect(t.chainId).toBe(8453n);
    expect(calls).toContain('eth_feeHistory');
  });
});

describe('Solana ed25519 derivation & signing', () => {
  const SEED = '9d61b19deffebc3c6a5e8de63ed4b12b66f0b5a6e0e0a4f89a36fdd0fecf0e9c';
  it('derives the address = base58(pubkey) and matches noble', () => {
    const seed = HW.hexToBytes(SEED);
    const pub = ed25519.getPublicKey(seed);
    const sk = HW.normalizeSolKey(seed);
    expect(HW.bytesToHex(sk.publicKey)).toBe(HW.bytesToHex(pub));
    expect(sk.address).toBe(b58encode(pub));
  });
  it('accepts a 64-byte secret (seed||pubkey) and its base58, rejects a mismatch', () => {
    const seed = HW.hexToBytes(SEED);
    const pub = ed25519.getPublicKey(seed);
    const full = new Uint8Array([...seed, ...pub]);
    expect(HW.normalizeSolKey(full).address).toBe(b58encode(pub));
    expect(HW.normalizeSolKey(b58encode(full)).address).toBe(b58encode(pub));
    const bad = new Uint8Array([...seed, ...pub]);
    bad[40] ^= 0xff;
    expect(() => HW.normalizeSolKey(bad)).toThrow();
  });
  it('signs the message of a serialized tx and places the signature in the fee-payer slot', () => {
    const sk = HW.normalizeSolKey(HW.hexToBytes(SEED));
    // Minimal legacy tx: shortvec(1) sig count, 1 empty sig slot, then a message whose first account key is us.
    const message = new Uint8Array([1, 0, 0, /*shortvec accts=*/ 1, ...sk.publicKey, ...new Uint8Array(32) /*blockhash*/]);
    const tx = new Uint8Array([1, ...new Uint8Array(64), ...message]);
    const signed = HW.signSolTransaction(tx, sk);
    const sig = signed.slice(1, 65);
    expect(ed25519.verify(sig, message, sk.publicKey)).toBe(true);
    // Message bytes are untouched.
    expect(HW.bytesToHex(signed.slice(65))).toBe(HW.bytesToHex(message));
  });
  it('refuses a tx that does not need our signature', () => {
    const sk = HW.normalizeSolKey(HW.hexToBytes(SEED));
    const other = ed25519.getPublicKey(HW.hexToBytes('11'.repeat(32)));
    const message = new Uint8Array([1, 0, 0, 1, ...other, ...new Uint8Array(32)]);
    const tx = new Uint8Array([1, ...new Uint8Array(64), ...message]);
    expect(() => HW.signSolTransaction(tx, sk)).toThrow();
  });
  it('decodes shortvec lengths (compact-u16)', () => {
    expect(HW.decodeShortvec(new Uint8Array([0x05]))).toEqual({ value: 5, size: 1 });
    expect(HW.decodeShortvec(new Uint8Array([0x80, 0x01])).value).toBe(128);
  });
});

describe('in-memory signer registry & auto-sign gate', () => {
  beforeEach(() => HW.forgetHotKeys());
  it('is off by default and only active when enabled AND a key is loaded', () => {
    expect(HW.isUnattendedActive()).toBe(false);
    HW.setUnattended(true);
    expect(HW.isUnattendedActive()).toBe(false); // no key yet
    const addr = HW.loadEvmHotKey(EIP155_KEY);
    expect(addr).toBe(EIP155_ADDRESS);
    expect(HW.isUnattendedActive()).toBe(true);
  });
  it('canAutoSign requires the switch, a loaded key and a matching owner', () => {
    HW.loadEvmHotKey(EIP155_KEY);
    expect(HW.canAutoSign('evm', EIP155_ADDRESS)).toBe(false); // switch still off
    HW.setUnattended(true);
    expect(HW.canAutoSign('evm', EIP155_ADDRESS)).toBe(true);
    expect(HW.canAutoSign('evm', '0x0000000000000000000000000000000000000001')).toBe(false);
    expect(HW.canAutoSign('sol', EIP155_ADDRESS)).toBe(false); // no sol key
  });
  it('forget wipes the signer and turns the switch off', () => {
    HW.loadEvmHotKey(EIP155_KEY);
    HW.setUnattended(true);
    HW.forgetHotKeys();
    expect(HW.hotEvm()).toBeUndefined();
    expect(HW.isUnattendedActive()).toBe(false);
    expect(HW.unattendedEnabled()).toBe(false);
  });
});

describe('tradeRules single enforcement point', () => {
  const base = () => ({ armed: true, limits: { ...R.DEFAULT_LIMITS, chains: [...R.DEFAULT_LIMITS.chains] }, log: [] as R.LogEntry[] });
  const guard: R.GuardInput = { verdict: 'safe', sellTestAvailable: true, sellTest: 'PASS' };
  it('a clean buy within limits may auto-execute', () => {
    const d = R.mayAutoExecute({ side: 'buy', chainId: 'solana', usd: 10, slippagePct: 1, impactPct: 1, taxPct: 0 }, base(), guard);
    expect(d.ok).toBe(true);
  });
  it('blocks a buy over the per-trade limit', () => {
    const d = R.mayAutoExecute({ side: 'buy', chainId: 'solana', usd: 9999, slippagePct: 1, impactPct: 1 }, base(), guard);
    expect(d.ok).toBe(false);
    expect(d.reasons.join(' ')).toMatch(/per-trade/);
  });
  it('blocks a buy flagged honeypot by the guard', () => {
    const d = R.mayAutoExecute({ side: 'buy', chainId: 'solana', usd: 10, slippagePct: 1, impactPct: 1 }, base(), { verdict: 'honeypot', sellTestAvailable: true, sellTest: 'FAIL' });
    expect(d.ok).toBe(false);
    expect(d.reasons.join(' ')).toMatch(/honeypot/i);
  });
  it('refuses to auto-buy when no guard is supplied', () => {
    expect(R.mayAutoExecute({ side: 'buy', chainId: 'solana', usd: 10, slippagePct: 1, impactPct: 1 }, base()).ok).toBe(false);
  });
  it('a disarmed state blocks buys but sells still go through limits (risk-reducing)', () => {
    const s = { ...base(), armed: false };
    expect(R.mayAutoExecute({ side: 'buy', chainId: 'solana', usd: 10, slippagePct: 1, impactPct: 1 }, s, guard).ok).toBe(false);
    expect(R.mayAutoExecute({ side: 'sell', chainId: 'solana', usd: 10, slippagePct: 1, impactPct: 1 }, s).ok).toBe(true);
  });
  it('autoSign is off by default and never silently enabled from a tampered value', () => {
    expect(R.emptyState().autoSign).toBe('approve');
    const kv = { store: {} as Record<string, string>, getItem(k: string) { return this.store[k] ?? null; }, setItem(k: string, v: string) { this.store[k] = v; } };
    kv.setItem(R.TRADE_KEY, JSON.stringify({ autoSign: 'something-else' }));
    expect(R.loadState(kv).autoSign).toBe('approve');
    kv.setItem(R.TRADE_KEY, JSON.stringify({ autoSign: 'unattended' }));
    expect(R.loadState(kv).autoSign).toBe('unattended');
  });
});
