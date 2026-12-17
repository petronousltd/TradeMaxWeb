import { describe, expect, it } from 'vitest';
import { bytesToHex } from '../src/coin/hotWallet';
import { actionHash, floatToWire, msgpack, signL1, signUser, splitSig, type MP } from '../src/perps/hlSign';

// Vectors from hyperliquid-python-sdk tests/signing_test.py.
const KEY = '0x0123456789012345678901234567890123456789012345678901234567890123';
const big = (h: string) => BigInt(h);
const order = (o: { sz: number; px: number; tif?: string; cloid?: string; trigger?: { triggerPx: number; isMarket: boolean; tpsl: string } }, asset: number): MP => ({
  type: 'order',
  orders: [
    {
      a: asset,
      b: true,
      p: floatToWire(o.px),
      s: floatToWire(o.sz),
      r: false,
      t: o.trigger ? { trigger: { isMarket: o.trigger.isMarket, triggerPx: floatToWire(o.trigger.triggerPx), tpsl: o.trigger.tpsl } } : { limit: { tif: o.tif ?? 'Gtc' } },
      c: o.cloid,
    },
  ],
  grouping: 'na',
});
const same = (sig: { r: string; s: string; v: number }, r: string, s: string, v: number) => {
  expect(big(sig.r)).toBe(big(r));
  expect(big(sig.s)).toBe(big(s));
  expect(sig.v).toBe(v);
};

describe('Hyperliquid signing matches the official SDK', () => {
  it('float_to_wire', () => {
    expect(floatToWire(100)).toBe('100');
    expect(floatToWire(0.0147)).toBe('0.0147');
    expect(floatToWire(1670.1)).toBe('1670.1');
    expect(floatToWire(-0)).toBe('0');
    expect(() => floatToWire(0.123456789)).toThrow();
  });

  it('msgpack encodes ints, strings, maps like Python', () => {
    expect(bytesToHex(msgpack({ a: 1, b: 'x' }))).toBe('82a16101a162a178');
    expect(bytesToHex(msgpack(100000000000))).toBe('cf000000174876e800');
    expect(bytesToHex(msgpack([true, false, null, -1, 300]))).toBe('95c3c2c0ffcd012c');
  });

  it('phantom agent connectionId (production order)', () => {
    const h = actionHash(order({ sz: 0.0147, px: 1670.1, tif: 'Ioc' }, 4), null, 1677777606040);
    expect(`0x${bytesToHex(h)}`).toBe('0x0fcbeda5ae3c4950a548021552a4fea2226858c4453571bf3f24ba017eac2908');
  });

  it('L1 dummy action, mainnet / testnet / vault', () => {
    const a: MP = { type: 'dummy', num: 100000000000 };
    same(signL1(KEY, a, 0, true), '0x53749d5b30552aeb2fca34b530185976545bb22d0b3ce6f62e31be961a59298', '0x755c40ba9bf05223521753995abb2f73ab3229be8ec921f350cb447e384d8ed8', 27);
    same(signL1(KEY, a, 0, false), '0x542af61ef1f429707e3c76c5293c80d01f74ef853e34b76efffcb57e574f9510', '0x17b8b32f086e8cdede991f1e2c529f5dd5297cbe8128500e00cbaf766204a613', 28);
    same(signL1(KEY, a, 0, true, '0x1719884eb866cb12b2287399b15f7db5e7d775ea'), '0x3c548db75e479f8012acf3000ca3a6b05606bc2ec0c29c50c515066a326239', '0x4d402be7396ce74fbba3795769cda45aec00dc3125a984f2a9f23177b190da2c', 28);
  });

  it('order, order with cloid, tp/sl trigger order', () => {
    const o = order({ sz: 100, px: 100 }, 1);
    same(signL1(KEY, o, 0, true), '0xd65369825a9df5d80099e513cce430311d7d26ddf477f5b3a33d2806b100d78e', '0x2b54116ff64054968aa237c20ca9ff68000f977c93289157748a3162b6ea940e', 28);
    same(signL1(KEY, o, 0, false), '0x82b2ba28e76b3d761093aaded1b1cdad4960b3af30212b343fb2e6cdfa4e3d54', '0x6b53878fc99d26047f4d7e8c90eb98955a109f44209163f52d8dc4278cbbd9f5', 27);
    const c = order({ sz: 100, px: 100, cloid: '0x00000000000000000000000000000001' }, 1);
    same(signL1(KEY, c, 0, true), '0x41ae18e8239a56cacbc5dad94d45d0b747e5da11ad564077fcac71277a946e3', '0x3c61f667e747404fe7eea8f90ab0e76cc12ce60270438b2058324681a00116da', 27);
    const t = order({ sz: 100, px: 100, trigger: { triggerPx: 103, isMarket: true, tpsl: 'sl' } }, 1);
    same(signL1(KEY, t, 0, true), '0x98343f2b5ae8e26bb2587daad3863bc70d8792b09af1841b6fdd530a2065a3f9', '0x6b5bb6bb0633b710aa22b721dd9dee6d083646a5f8e581a20b545be6c1feb405', 27);
  });

  it('user-signed withdraw (EIP-712, wallet side)', () => {
    const m = { hyperliquidChain: 'Testnet', destination: '0x5e9ee1089755c3435139848e47e6635505d5a13a', amount: '1', time: 1687816341423 };
    same(signUser(KEY, 'HyperliquidTransaction:Withdraw', m, 0x66eee), '0x8363524c799e90ce9bc41022f7c39b4e9bdba786e5f9c72b20e43e1462c37cf9', '0x58b1411a775938b83e29182e8ef74975f9054c8e97ebf5ec2dc8d51bfc893881', 28);
  });

  it('splits wallet signatures', () => {
    const s = splitSig(`0x${'11'.repeat(32)}${'22'.repeat(32)}1c`);
    expect(s).toEqual({ r: `0x${'11'.repeat(32)}`, s: `0x${'22'.repeat(32)}`, v: 28 });
    expect(splitSig(`0x${'11'.repeat(64)}00`).v).toBe(27);
  });
});
