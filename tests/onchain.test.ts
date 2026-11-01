import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  FetchLike,
  fetchOnchain,
  largeTxs,
  MEMPOOL_BASE,
  parseDifficulty,
  parseFees,
  parseHashrate,
  parseHeight,
  parseMempool,
  parsePriceUsd,
  parseRecentTxs,
} from '../src/analysis/onchain';

// Fixtures recorded from https://mempool.space/api on 2026-10-29.
const dir = join(__dirname, 'fixtures', 'onchain');
const raw = (f: string) => readFileSync(join(dir, f), 'utf8');
const fx = (f: string) => JSON.parse(raw(f)) as unknown;

const routes: Record<string, string> = {
  '/v1/fees/recommended': 'fees.json',
  '/mempool': 'mempool.json',
  '/v1/mining/hashrate/3d': 'hashrate.json',
  '/v1/difficulty-adjustment': 'difficulty.json',
  '/blocks/tip/height': 'height.json',
  '/v1/prices': 'prices.json',
  '/mempool/recent': 'recent.json',
};

function mockFetch(fail: string[] = []): { fn: FetchLike; calls: string[] } {
  const calls: string[] = [];
  const fn: FetchLike = async (url) => {
    calls.push(url);
    const path = url.replace(MEMPOOL_BASE, '');
    const file = routes[path];
    if (!file || fail.includes(path)) return { ok: false, status: 503, json: async () => ({}), text: async () => '' };
    const body = raw(file);
    return { ok: true, status: 200, json: async () => JSON.parse(body) as unknown, text: async () => body };
  };
  return { fn, calls };
}

describe('onchain parsers (recorded fixtures)', () => {
  it('fees', () => {
    expect(parseFees(fx('fees.json'))).toEqual({ fastest: 1, halfHour: 1, hour: 1, economy: 1, minimum: 1 });
    expect(() => parseFees({ fastestFee: 'x' })).toThrow();
  });
  it('mempool', () => {
    const m = parseMempool(fx('mempool.json'));
    expect(m.count).toBe(55114);
    expect(m.vsize).toBe(21225495);
    expect(m.totalFeeBtc).toBeCloseTo(0.0291834, 9);
    expect(m.blocksToClear).toBeCloseTo(21.225495, 6);
  });
  it('hashrate', () => {
    const h = parseHashrate(fx('hashrate.json'));
    expect(h.currentEhs).toBeCloseTo(1071.014627, 3);
    expect(h.currentDifficulty).toBeCloseTo(148364561003867.4, 0);
    expect(h.series).toHaveLength(3);
    expect(h.series[0].t).toBe(1793059200_000);
    // (1010.896 / 1124.381 − 1)·100
    expect(h.changePct).toBeCloseTo((1.010896058541474 / 1.124381176973027 - 1) * 100, 6);
  });
  it('difficulty adjustment', () => {
    const d = parseDifficulty(fx('difficulty.json'));
    expect(d).toMatchObject({ remainingBlocks: 2009, nextRetargetHeight: 975744, estimatedRetargetMs: 1794525997600, remainingTimeMs: 1220266600 });
    expect(d.estChangePct).toBeCloseTo(-1.0220591, 6);
    expect(d.avgBlockSec).toBeCloseTo(633.285, 3);
  });
  it('height (plain text) and price', () => {
    expect(parseHeight(raw('height.json'))).toBe(973735);
    expect(() => parseHeight('<html>')).toThrow();
    expect(parsePriceUsd(fx('prices.json'))).toBe(80295);
  });
  it('recent txs + large heuristic', () => {
    const txs = parseRecentTxs(fx('recent.json'));
    expect(txs).toHaveLength(10);
    expect(txs[0]).toMatchObject({ valueBtc: 0.00014971, feeSat: 15, vsize: 125, feeRate: 0.12 });
    expect(largeTxs(txs, 1)).toEqual([]);
    const big = largeTxs(
      [
        { txid: 'a', valueBtc: 2, feeSat: 0, vsize: 1, feeRate: 0 },
        { txid: 'b', valueBtc: 0.5, feeSat: 0, vsize: 1, feeRate: 0 },
        { txid: 'c', valueBtc: 7, feeSat: 0, vsize: 1, feeRate: 0 },
      ],
      1,
    );
    expect(big.map((t) => t.txid)).toEqual(['c', 'a']);
  });
});

describe('fetchOnchain (mocked fetch)', () => {
  it('fetches all endpoints into one snapshot', async () => {
    const { fn, calls } = mockFetch();
    const s = await fetchOnchain({ fetchFn: fn, now: () => 42 });
    expect(calls).toHaveLength(7);
    expect(s.errors).toEqual([]);
    expect(s.at).toBe(42);
    expect(s.height).toBe(973735);
    expect(s.fees?.fastest).toBe(1);
    expect(s.mempool?.count).toBe(55114);
    expect(s.hashrate?.series).toHaveLength(3);
    expect(s.difficulty?.remainingBlocks).toBe(2009);
    expect(s.priceUsd).toBe(80295);
    expect(s.largeTxs).toEqual([]);
  });
  it('tolerates per-endpoint failures', async () => {
    const { fn } = mockFetch(['/mempool', '/blocks/tip/height']);
    const s = await fetchOnchain({ fetchFn: fn });
    expect(s.mempool).toBeUndefined();
    expect(s.height).toBeUndefined();
    expect(s.fees).toBeDefined();
    expect(s.errors).toEqual(['mempool: /mempool: HTTP 503', 'height: /blocks/tip/height: HTTP 503']);
  });
  it('network errors never throw', async () => {
    const s = await fetchOnchain({ fetchFn: async () => Promise.reject(new Error('offline')) });
    expect(s.errors).toHaveLength(7);
    expect(s.errors[0]).toBe('fees: offline');
  });
});
