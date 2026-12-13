import { afterEach, describe, expect, it, vi } from 'vitest';
import { closedKlines, enrichRow, fundingIntervalOf, type RawKline } from '../src/analysis/scanner';
import { fetchCrowd } from '../src/positioning/crowd';

const M5 = 300_000;
/** 5m klines starting at t0, closes from `closes`, quote volume from `qv`. */
const klines = (t0: number, closes: number[], qv: (i: number) => number): RawKline[] =>
  closes.map((c, i) => [t0 + i * M5, String(c), String(c), String(c), String(c), '1', t0 + (i + 1) * M5 - 1, String(qv(i))]);

describe('scanner / crowd: forming bar and funding interval', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('closedKlines drops bars whose close time is in the future', () => {
    const k = klines(0, [1, 2, 3], () => 1);
    expect(closedKlines(k, 2 * M5).length).toBe(2);
    expect(closedKlines(k, 3 * M5).length).toBe(3);
  });

  it('enrichRow ignores the still-forming bar for relative volume and 1h change', () => {
    // 288 closed bars (quote vol 10, close 100) + one forming bar with a huge partial volume and spike.
    const closes = [...Array.from({ length: 288 }, () => 100), 200];
    const k = klines(0, closes, (i) => (i === 288 ? 1e6 : 10));
    const now = 288 * M5 + 1000; // inside the last bar
    const r = enrichRow({ symbol: 'X', last: 100, change24hPct: 0, quoteVolume: 1 }, undefined, k, now);
    expect(r.relVolume).toBeCloseTo(1, 8);
    expect(r.priceChange1hPct).toBeCloseTo(0, 8);
  });

  it('fundingIntervalOf falls back to 8h', () => {
    const info = [{ symbol: 'AUSDT', fundingIntervalHours: 4 }];
    expect(fundingIntervalOf(info, 'AUSDT')).toBe(4);
    expect(fundingIntervalOf(info, 'BUSDT')).toBe(8);
  });

  it('fetchCrowd annualises funding with the symbol’s real interval', async () => {
    const now = Date.now();
    const t0 = Math.floor(now / M5) * M5 - 13 * M5; // 13 closed bars + the forming one
    const k = klines(t0, [...Array.from({ length: 13 }, (_, i) => 100 + i), 999], () => 1);
    vi.stubGlobal('fetch', async (u: string) => {
      const url = String(u);
      const body = url.includes('fundingInfo')
        ? [{ symbol: 'ZZZUSDT', fundingIntervalHours: 4 }]
        : url.includes('premiumIndex')
          ? { lastFundingRate: '0.0001', markPrice: '1' }
          : url.includes('klines')
            ? k
            : [];
      return new Response(JSON.stringify(body), { status: 200 });
    });
    const s = await fetchCrowd('ZZZ');
    expect(s.fundingAnnualPct).toBeCloseTo(0.0001 * 6 * 365 * 100, 8);
    expect(s.priceChange1h).toBeCloseTo(112 / 100 - 1, 8);
  });
});
