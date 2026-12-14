import { afterEach, describe, expect, it } from 'vitest';
import { clearCache, setFetch } from '../src/coin/api';
import * as F from '../src/coin/fundRecovery';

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

// ── Selector correctness ────────────────────────────────────────────────────

describe('recovery selectors', () => {
  it('reference keccak works', () => {
    expect(keccak256('transfer(address,uint256)').slice(0, 8)).toBe('a9059cbb');
  });
  it('every REC_SEL = keccak256(signature)[0..4]', () => {
    for (const k of Object.keys(F.REC_SIGS) as Array<keyof typeof F.REC_SIGS>) expect(F.REC_SEL[k], k).toBe(keccak256(F.REC_SIGS[k]).slice(0, 8));
  });
  it('matches well-known values', () => {
    expect(F.REC_SEL).toMatchObject({ withdraw: '3ccfd60b', claim: '4e71d92d', rescueTokens: '57376198', transfer: 'a9059cbb', balanceOf: '70a08231' });
  });
});

// ── Pure detection ────────────────────────────────────────────────────────────

describe('detectFunctions', () => {
  it('finds a function present in the bytecode selectors', () => {
    const got = F.detectFunctions(['3ccfd60b', '70a08231'], undefined);
    expect(got.find((f) => f.fn === 'withdraw')).toBeTruthy();
    expect(got.find((f) => f.fn === 'withdraw')?.ownerGated).toBeUndefined(); // source not verified → unknown
  });
  it('reads owner-gating from verified source', () => {
    const src = 'contract C { function withdraw() public onlyOwner { } function claim() public { } }';
    const got = F.detectFunctions([], src);
    expect(got.find((f) => f.fn === 'withdraw')?.ownerGated).toBe(true);
    expect(got.find((f) => f.fn === 'claim')?.ownerGated).toBe(false);
  });
});

describe('prepareTokenTransfer', () => {
  it('encodes an ERC-20 transfer of the user’s own tokens', () => {
    const p = F.prepareTokenTransfer('ethereum', '0x' + '11'.repeat(20), '0x' + '22'.repeat(20), 1000n);
    expect(p.tx.data.startsWith('0xa9059cbb')).toBe(true);
    expect(p.tx.data.slice(10)).toBe('22'.repeat(20).padStart(64, '0') + (1000n).toString(16).padStart(64, '0'));
    expect(p.tx.value).toBe('0x0');
    expect(p.access).toBe('public');
  });
});

describe('hand-off helpers', () => {
  const path: F.RecoveryPath = {
    fn: 'withdraw',
    label: 'withdraw()',
    call: 'withdraw()',
    tx: { chainId: 'ethereum', to: '0x' + 'ab'.repeat(20), data: '0x3ccfd60b', value: '0x0' },
    access: 'owner',
    confidence: 'high',
    why: 'owner',
  };
  it('recoverEventDetail carries the unsigned tx only (no keys, no signing)', () => {
    const d = F.recoverEventDetail(path);
    expect(d).toEqual({ chainId: 'ethereum', to: path.tx.to, data: '0x3ccfd60b', value: '0x0', label: 'withdraw()' });
  });
  it('recoverCallText shows the exact call and states TradeMax never signs', () => {
    const txt = F.recoverCallText(path);
    expect(txt).toContain('withdraw()');
    expect(txt).toContain('0x3ccfd60b');
    expect(txt).toMatch(/never signs/i);
  });
});

// ── Integration: planRecovery over a mocked chain ───────────────────────────

const WALLET = '0x' + '11'.repeat(20);
const CONTRACT = '0x' + 'cc'.repeat(20);
const DEPLOYER = '0x' + 'de'.repeat(20);
const ownerWord = (a: string) => '0x' + a.slice(2).toLowerCase().padStart(64, '0');
// Runtime bytecode containing PUSH4 0x3ccfd60b (withdraw) as a dispatcher selector.
const BYTECODE = '0x6080604052' + '63' + '3ccfd60b' + '00';
const SOURCE_OWNER = 'contract Rug { address _owner; function withdraw() public onlyOwner { payable(_owner).transfer(address(this).balance); } }';

function mockChain(opts: { owner: string; source: string }): typeof fetch {
  return (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
    if (body?.method) {
      // JSON-RPC
      const m = body.method as string;
      const p = body.params as unknown[];
      if (m === 'eth_getCode') return json({ jsonrpc: '2.0', id: body.id, result: BYTECODE });
      if (m === 'eth_getStorageAt') return json({ jsonrpc: '2.0', id: body.id, result: '0x' + '0'.repeat(64) });
      if (m === 'eth_getBalance') return json({ jsonrpc: '2.0', id: body.id, result: '0xde0b6b3a7640000' });
      if (m === 'eth_call') {
        const data = String((p[0] as { data?: string })?.data ?? '');
        if (data === '0x8da5cb5b') return json({ jsonrpc: '2.0', id: body.id, result: ownerWord(opts.owner) }); // owner()
        if (data.startsWith('0x70a08231')) return json({ jsonrpc: '2.0', id: body.id, result: '0x0' }); // balanceOf
        return json({ jsonrpc: '2.0', id: body.id, result: '0x' });
      }
      return json({ jsonrpc: '2.0', id: body.id, result: '0x' });
    }
    // Blockscout / Etherscan-style GETs
    if (url.includes('/api/v2/addresses/')) return json({ hash: CONTRACT, is_contract: true });
    if (url.includes('action=getsourcecode')) return json({ status: '1', message: 'OK', result: [{ SourceCode: opts.source, ContractName: 'Rug', CompilerVersion: 'v0.8.20', Proxy: '0' }] });
    if (url.includes('action=getcontractcreation')) return json({ status: '1', message: 'OK', result: [{ contractCreator: DEPLOYER, txHash: '0x' + 'aa'.repeat(32) }] });
    if (url.includes('action=txlist')) return json({ status: '1', message: 'OK', result: [] });
    if (url.includes('action=tokentx')) return json({ status: '1', message: 'OK', result: [] });
    if (url.includes('/api/v2/tokens/')) return json({ status: '0', message: 'NOTOK', result: null });
    if (url.includes('sourcify')) return new Response(JSON.stringify({}), { status: 404 });
    return json({ status: '0', message: 'NOTOK', result: null });
  }) as unknown as typeof fetch;
}

describe('planRecovery (mocked chain)', () => {
  it('prepares the owner withdraw path only when the user IS the owner', async () => {
    setFetch(mockChain({ owner: WALLET, source: SOURCE_OWNER }));
    const plan = await F.planRecovery(CONTRACT, WALLET, { chainId: 'ethereum' });
    expect(plan.isOwner).toBe(true);
    const withdraw = plan.paths.find((p) => p.fn === 'withdraw');
    expect(withdraw).toBeTruthy();
    expect(withdraw!.tx.data).toBe('0x3ccfd60b');
    expect(withdraw!.tx.value).toBe('0x0');
    expect(withdraw!.access).toBe('owner');
    expect(plan.conclusion).toMatch(/owner/i);
  });

  it('does NOT prepare an owner-only path for a non-owner, and says so honestly', async () => {
    clearCache();
    setFetch(mockChain({ owner: '0x' + '99'.repeat(20), source: SOURCE_OWNER }));
    const plan = await F.planRecovery(CONTRACT, WALLET, { chainId: 'ethereum' });
    expect(plan.isOwner).toBe(false);
    expect(plan.paths.find((p) => p.fn === 'withdraw')).toBeUndefined();
    expect(plan.ownerOnlySeen).toContain('withdraw');
    expect(plan.conclusion).toMatch(/do not control|not your wallet|no legitimate/i);
    expect(plan.options.length).toBeGreaterThan(0);
  });

  it('offers a public claim() to anyone (credits the caller)', async () => {
    clearCache();
    const src = 'contract C { function claim() public { } }';
    setFetch(mockChain({ owner: '0x' + '99'.repeat(20), source: src }));
    // bytecode must carry claim() selector 4e71d92d
    const f = mockChain({ owner: '0x' + '99'.repeat(20), source: src });
    setFetch((async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (body?.method === 'eth_getCode') return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: '0x6080' + '63' + '4e71d92d' + '00' }), { status: 200 });
      return f(url, init);
    }) as unknown as typeof fetch);
    const plan = await F.planRecovery(CONTRACT, WALLET, { chainId: 'ethereum' });
    const claim = plan.paths.find((p) => p.fn === 'claim');
    expect(claim).toBeTruthy();
    expect(claim!.access).toBe('public');
    expect(claim!.tx.data).toBe('0x4e71d92d');
  });

  it('rejects a non-EVM / malformed input safely', async () => {
    await expect(F.planRecovery('not-an-address', WALLET, {})).rejects.toThrow();
    await expect(F.planRecovery(CONTRACT, 'nope', {})).rejects.toThrow();
  });
});
