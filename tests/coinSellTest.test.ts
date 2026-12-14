import { afterEach, describe, expect, it } from 'vitest';
import { clearCache, setFetch } from '../src/coin/api';
import { buildSimCode, decodeRevert, decodeSim, diffReports, interpretProbes, parseJup, parseMint, PROBES, SellMonitor, sellTest, SIM_SELF, verdictOf, type MonitorStore, type SellReport } from '../src/coin/sellTest';

const w = (n: bigint | number) => BigInt(n).toString(16).padStart(64, '0');
const errString = (s: string) => `08c379a0${w(0x20)}${w(s.length)}${Buffer.from(s).toString('hex').padEnd(64, '0')}`;
const simOk = (o: { got: bigint; qBuy: bigint; qSell: bigint; back: bigint; left?: bigint }) => `0x${w(0)}${w(o.got)}${w(150000)}${w(o.qSell)}${w(o.back)}${w(90000)}${w(o.left ?? 0n)}${w(o.qBuy)}`;
const simFail = (stage: number, o: { got?: bigint; qBuy?: bigint }, rev: string) => `0x${w(stage)}${w(o.got ?? 0n)}${w(120000)}${w(0)}${w(0)}${w(0)}${w(0)}${w(o.qBuy ?? 0n)}${w(rev.length / 2)}${rev}`;

const TOKEN = '0x1111111111111111111111111111111111111111';
const PAIR = '0x2222222222222222222222222222222222222222';
const E18 = 10n ** 18n;

describe('simulation bytecode', () => {
  it('assembles with resolved jump labels and embeds the addresses', () => {
    const code = buildSimCode('0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D', '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', TOKEN, SIM_SELF, E18);
    expect(code).toMatch(/^0x36/); // CALLDATASIZE first
    expect(code.length % 2).toBe(0);
    expect(code.toLowerCase()).toContain('7a250d5630b4cf539739df2c5dacb4c659f2488d');
    expect(code).toContain('1111111111111111111111111111111111111111');
    // every PUSH2 jump target points at a JUMPDEST (0x5b)
    const bytes = code.slice(2).match(/../g)!.map((b) => parseInt(b, 16));
    for (let i = 0; i < bytes.length; i++) {
      const op = bytes[i];
      if (op === 0x61 && (bytes[i + 3] === 0x57 || bytes[i + 3] === 0x56)) expect(bytes[(bytes[i + 1] << 8) | bytes[i + 2]]).toBe(0x5b);
      if (op >= 0x60 && op <= 0x7f) i += op - 0x5f;
    }
  });

  it('decodes a successful round trip into taxes and loss', () => {
    const r = decodeSim(simOk({ qBuy: 1000n, got: 900n, qSell: 50n * 10n ** 16n, back: 45n * 10n ** 16n }), E18);
    expect(r.ok).toBe(true);
    expect(r.buyTax).toBe(10);
    expect(r.sellTax).toBe(10);
    expect(r.roundTripPct).toBe(55);
    expect(r.buyGas).toBe(150000);
  });

  it('decodes a failing sell with its revert reason and still measures the buy', () => {
    const r = decodeSim(simFail(7, { got: 10n, qBuy: 1000n }, errString('TRANSFER_FAILED')), E18);
    expect(r.ok).toBe(false);
    expect(r.stageName).toBe('sell swap');
    expect(r.error).toBe('TRANSFER_FAILED');
    expect(r.buyTax).toBe(99);
  });

  it('decodes revert payloads', () => {
    expect(decodeRevert('')).toMatch(/without/);
    expect(decodeRevert(errString('Trading not open'))).toBe('Trading not open');
    expect(decodeRevert('4e487b71' + w(0x11))).toBe('panic 0x11');
    expect(decodeRevert('deadbeef')).toBe('custom error 0xdeadbeef');
  });
});

describe('probes, mint, quotes, verdict', () => {
  it('interprets view probes against supply', () => {
    const ans: Array<string | undefined> = PROBES.map(() => undefined);
    const idx = (sig: string) => PROBES.findIndex((p) => p.sig === sig);
    ans[idx('paused()')] = `0x${w(1)}`;
    ans[idx('tradingOpen()')] = `0x${w(0)}`;
    ans[idx('isBlacklisted(address)')] = `0x${w(0)}`;
    ans[idx('_maxTxAmount()')] = `0x${w(10n * E18)}`;
    ans[idx('maxWallet()')] = `0x${w(20n * E18)}`;
    ans[idx('cooldownEnabled()')] = `0x${w(1)}`;
    ans[idx('maxTxAmount()')] = '0x'; // not implemented
    const f = interpretProbes(ans, 1000n * E18);
    expect(f.paused).toBe(true);
    expect(f.tradingOff).toBe('tradingOpen()');
    expect(f.blacklistFns).toEqual(['isBlacklisted(address)']);
    expect(f.maxTxPct).toBe(1);
    expect(f.maxWalletPct).toBe(2);
    expect(f.delay).toEqual(['cooldownEnabled()']);
  });

  it('reads Token-2022 extensions from a jsonParsed mint', () => {
    const m = parseMint({
      value: {
        owner: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
        data: {
          parsed: {
            type: 'mint',
            info: {
              mintAuthority: null,
              freezeAuthority: 'Frz111',
              extensions: [
                { extension: 'transferFeeConfig', state: { transferFeeConfigAuthority: 'Auth1', newerTransferFee: { transferFeeBasisPoints: 500 } } },
                { extension: 'permanentDelegate', state: { delegate: 'Del1' } },
                { extension: 'transferHook', state: { programId: 'Hook1' } },
                { extension: 'pausableConfig', state: { paused: false, authority: 'P1' } },
              ],
            },
          },
        },
      },
    });
    expect(m).toMatchObject({ token2022: true, freezeAuthority: 'Frz111', transferFeeBps: 500, transferFeeAuthority: 'Auth1', permanentDelegate: 'Del1', transferHook: 'Hook1', pausable: { paused: false, authority: 'P1' } });
    expect(m?.mintAuthority).toBeUndefined();
    expect(parseMint({ value: { data: { parsed: { type: 'account' } } } })).toBeUndefined();
  });

  it('parses Jupiter quotes', () => {
    expect(parseJup({ inAmount: '100', outAmount: '5000', priceImpactPct: '0.01', routePlan: [{ swapInfo: { label: 'Raydium' } }] })).toEqual({ inAmount: 100n, outAmount: 5000n, impactPct: 1, route: 'Raydium' });
    expect(parseJup({ error: 'No routes found' })).toBeUndefined();
  });

  it('verdict = worst level', () => {
    expect(verdictOf([])).toBe('PASS');
    expect(verdictOf([{ level: 'info', text: '', source: '' }, { level: 'warn', text: '', source: '' }])).toBe('WARN');
    expect(verdictOf([{ level: 'warn', text: '', source: '' }, { level: 'fail', text: '', source: '' }])).toBe('FAIL');
  });
});

// ── Mocked end-to-end ───────────────────────────────────────────────────────

type Handler = (url: string, body: string | undefined) => unknown;
function mock(h: Handler) {
  clearCache();
  setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const data = h(String(input), init?.body as string | undefined);
    return new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch);
}
afterEach(() => setFetch((...a) => fetch(...a)));

function evmRpc(sim: string, probe: (sel: string) => string | undefined = () => undefined) {
  return (body: string) => {
    const calls = JSON.parse(body) as Array<{ id: number; method: string; params: Array<{ to: string; data: string }> }>;
    return calls.map((c) => {
      const d = c.params[0].data;
      if (c.params[0].to.toLowerCase() === SIM_SELF.toLowerCase()) return { id: c.id, result: sim };
      if (d.startsWith('0xe6a43905')) return { id: c.id, result: `0x${w(BigInt(PAIR))}` };
      if (d.startsWith('0x70a08231')) return { id: c.id, result: `0x${w(100n * E18)}` };
      if (d.startsWith('0x18160ddd')) return { id: c.id, result: `0x${w(1000n * E18)}` };
      if (d.startsWith('0x95d89b41')) return { id: c.id, result: `0x${w(0x20)}${w(3)}${Buffer.from('TST').toString('hex').padEnd(64, '0')}` };
      const r = probe(d.slice(2, 10));
      return r ? { id: c.id, result: r } : { id: c.id, error: { message: 'execution reverted' } };
    });
  };
}

describe('testEvm (mocked)', () => {
  it('PASS for a clean token: simulation sells everything back', async () => {
    mock((url, body) => {
      if (url.includes('publicnode') || url.includes('base.org')) return evmRpc(simOk({ qBuy: 1000n, got: 1000n, qSell: 99n * 10n ** 15n, back: 99n * 10n ** 15n }))(body!);
      if (url.includes('honeypot.is')) return { simulationSuccess: true, honeypotResult: { isHoneypot: false }, simulationResult: { buyTax: 0, sellTax: 0, transferTax: 0, buyGas: '150000', sellGas: '100000' }, summary: { risk: 'low', flags: [] } };
      if (url.includes('gopluslabs')) return { code: 1, result: { [TOKEN]: { is_honeypot: '0', cannot_sell_all: '0', buy_tax: '0', sell_tax: '0', owner_address: '0x0000000000000000000000000000000000000000' } } };
      throw new Error(url);
    });
    const r = await sellTest('base', TOKEN);
    expect(r.canBuy).toBe(true);
    expect(r.canSell).toBe(true);
    expect(r.buyTax).toBe(0);
    expect(r.sellTax).toBe(0);
    expect(r.symbol).toBe('TST');
    expect(r.roundTripPct).toBe(1); // amountIn = reserve / 1000 = 0.1 ETH, back 0.099 ETH
    expect(r.tests.find((t) => t.name === 'On-chain simulation')?.ok).toBe(true);
  });

  it('FAIL when the simulated sell reverts and the token is paused', async () => {
    mock((url, body) => {
      if (url.includes('publicnode')) return evmRpc(simFail(7, { got: 900n, qBuy: 1000n }, errString('Pancake: TRANSFER_FAILED')), (sel) => (sel === '5c975abb' ? `0x${w(1)}` : undefined))(body!);
      if (url.includes('honeypot.is')) return { simulationSuccess: true, honeypotResult: { isHoneypot: true }, simulationResult: { buyTax: 10, sellTax: 100 } };
      if (url.includes('gopluslabs')) return { code: 1, result: { [TOKEN]: { is_blacklisted: '1', owner_address: '0xabc0000000000000000000000000000000000001' } } };
      throw new Error(url);
    });
    const r = await sellTest('bsc', TOKEN);
    expect(r.verdict).toBe('FAIL');
    expect(r.canBuy).toBe(true);
    expect(r.canSell).toBe(false);
    expect(r.buyTax).toBe(10);
    const txt = r.reasons.map((x) => `${x.level}:${x.source}:${x.text}`).join('\n');
    expect(txt).toMatch(/fail:On-chain simulation:Buy works but the sell reverts \(Pancake: TRANSFER_FAILED\)/);
    expect(txt).toMatch(/fail:Contract view probes:paused\(\)/);
    expect(txt).toMatch(/fail:honeypot.is/);
    expect(txt).toMatch(/warn:GoPlus:Owner can blacklist/);
  });
});

describe('testSolana (mocked)', () => {
  const MINT = 'Mint1111111111111111111111111111111111111';
  it('measures the Jupiter round trip and flags freeze authority', async () => {
    mock((url, body) => {
      if (url.includes('solana')) {
        if (url.includes('gopluslabs')) return { code: 1, result: { [MINT]: { mintable: { status: '0' }, freezable: { status: '1' } } } };
        const c = JSON.parse(body!) as Array<{ id: number }>;
        return c.map((x) => ({ id: x.id, result: { value: { owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', data: { parsed: { type: 'mint', info: { mintAuthority: null, freezeAuthority: 'F1' } } } } } }));
      }
      if (url.includes('jup.ag')) return url.includes(`inputMint=So111`) ? { inAmount: '100000000', outAmount: '1000', routePlan: [{ swapInfo: { label: 'Raydium' } }] } : { inAmount: '1000', outAmount: '97000000', routePlan: [{ swapInfo: { label: 'Raydium' } }] };
      if (url.includes('rugcheck')) return { score_normalised: 10, risks: [] };
      throw new Error(url);
    });
    const r = await sellTest('solana', MINT);
    expect(r.canBuy).toBe(true);
    expect(r.canSell).toBe(true);
    expect(r.roundTripPct).toBe(3);
    expect(r.verdict).toBe('WARN');
    expect(r.reasons.some((x) => /Freeze authority/.test(x.text) && x.source === 'Mint account (RPC)')).toBe(true);
  });

  it('FAIL when there is no sell route', async () => {
    mock((url, body) => {
      if (url.includes('gopluslabs')) return { code: 1, result: {} };
      if (url.includes('jup.ag')) return url.includes(`inputMint=So111`) ? { inAmount: '100000000', outAmount: '1000' } : { error: 'No routes found' };
      if (url.includes('rugcheck')) return { risks: [] };
      const c = JSON.parse(body!) as Array<{ id: number }>;
      return c.map((x) => ({ id: x.id, result: { value: { owner: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', data: { parsed: { type: 'mint', info: { extensions: [{ extension: 'nonTransferable' }] } } } } } }));
    });
    const r = await sellTest('solana', MINT);
    expect(r.canSell).toBe(false);
    expect(r.verdict).toBe('FAIL');
    expect(r.reasons.some((x) => /No sell route/.test(x.text))).toBe(true);
    expect(r.reasons.some((x) => /Non-transferable/.test(x.text))).toBe(true);
  });
});

// ── Change detection + monitor ──────────────────────────────────────────────

const rep = (o: Partial<SellReport>): SellReport => ({ chainId: 'bsc', address: TOKEN, at: Date.now(), verdict: 'PASS', reasons: [], tests: [], ...o });

describe('diffReports / SellMonitor', () => {
  it('detects tax hikes and sell blocks', () => {
    expect(diffReports(undefined, rep({}))).toEqual([]);
    const ch = diffReports(rep({ sellTax: 5, canSell: true }), rep({ sellTax: 30, canSell: false, verdict: 'FAIL', reasons: [{ level: 'fail', text: 'x', source: 's' }] }));
    expect(ch).toContain('Sell tax 5% → 30%');
    expect(ch).toContain('Selling is now BLOCKED');
    expect(ch).toContain('Verdict PASS → FAIL');
    expect(diffReports(rep({ sellTax: 5 }), rep({ sellTax: 5.4 }))).toEqual([]);
  });

  it('re-tests due tokens and emits an alert on change', async () => {
    let tax = 2;
    let saved: MonitorStore | undefined;
    const runs: string[] = [];
    const m = new SellMonitor(
      () => undefined,
      (s) => (saved = structuredClone(s)),
      () => [{ chainId: 'bsc', address: TOKEN, symbol: 'TST' }],
      async (c, a) => (runs.push(`${c}:${a}`), rep({ sellTax: tax })),
    );
    const alerts: unknown[] = [];
    m.addEventListener('alert', (e) => alerts.push((e as CustomEvent).detail));
    const t0 = Date.now();
    await m.sweep(t0);
    expect(runs).toHaveLength(1);
    await m.sweep(t0 + 60_000); // not due yet (10 min default)
    expect(runs).toHaveLength(1);
    tax = 25;
    await m.sweep(t0 + 11 * 60_000);
    expect(runs).toHaveLength(2);
    expect(alerts).toHaveLength(1);
    expect((alerts[0] as { changes: string[] }).changes[0]).toBe('Sell tax 2% → 25%');
    expect(saved?.alerts).toHaveLength(1);
    expect(m.report('bsc', TOKEN.toUpperCase().replace('0X', '0x'))?.sellTax).toBe(25);
  });
});
