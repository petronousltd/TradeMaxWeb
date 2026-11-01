import { describe, expect, it } from 'vitest';
import { annualiseFunding, breakEvenHours, fundingSpreads, fundingStability, FundingQuote, spotPerpCarry, twoLegRoundTripBps } from '../src/quant/arb/funding';
import { annualisedBasis, basisCurve, calendarSpreads, cashAndCarry } from '../src/quant/arb/basis';
import { crossEdge, crossEdges, gapsVsMedian, triangular, VenueQuote } from '../src/quant/arb/crossExchange';
import { parseDeribitFutureExpiry, parseHlFunding, parseHlPredicted, parseOkxExpiry, parseOkxFunding, isNetworkBlock, BlockedError } from '../src/quant/arb/venues';
import { YEAR_MS } from '../src/quant/arb/stats';

const DAY = 86_400_000;

describe('funding annualisation and break-even', () => {
  it('annualises per-interval rates for 1 h and 8 h venues', () => {
    expect(annualiseFunding(0.0001, 8)).toBeCloseTo(0.0001 * 1095, 12); // 3 prints/day × 365
    expect(annualiseFunding(0.0000125, 1)).toBeCloseTo(0.1095, 10); // HL 0.00125 %/h ≈ 10.95 %
    expect(annualiseFunding(0.0001, 0)).toBeNaN();
  });

  it('break-even hours = round-trip cost ÷ hourly edge; never when the edge is ≤ 0', () => {
    const rt = twoLegRoundTripBps(5, 4.5); // 2 × (5 + 4.5) = 19 bps
    expect(rt).toBe(19);
    expect(breakEvenHours({ edgePerHour: 0.0001 / 8, roundTripBps: rt })).toBeCloseTo(0.0019 / (0.0001 / 8), 9); // 152 h
    expect(breakEvenHours({ edgePerHour: 0, roundTripBps: 10 })).toBe(Infinity);
    expect(breakEvenHours({ edgePerHour: -1e-5, roundTripBps: 10 })).toBe(Infinity);
  });

  it('ranks cross-venue spreads: long the low-funding venue, short the high one', () => {
    const q = (venue: string, rate: number, iv: number, fee: number): FundingQuote => ({ venue, coin: 'BTC', instrument: 'BTC', rate, intervalHours: iv, takerBps: fee });
    const s = fundingSpreads([q('HL', 0.00001, 1, 4.5), q('OKX', 0.0001, 8, 5), q('Deribit', -0.00008, 8, 5)], { holdHours: 168 });
    expect(s).toHaveLength(3);
    const best = s[0];
    // Hourly: HL 1e-5, OKX 1.25e-5, Deribit −1e-5 → widest is long Deribit / short OKX: 2.25e-5 per hour.
    expect(best.long.venue).toBe('Deribit');
    expect(best.short.venue).toBe('OKX');
    expect(best.hourlyDiff).toBeCloseTo(2.25e-5, 12);
    expect(best.aprDiff).toBeCloseTo(2.25e-5 * 8760, 9);
    expect(best.roundTripBps).toBe(20);
    expect(best.breakEvenHours).toBeCloseTo(0.002 / 2.25e-5, 6);
    expect(best.netAprAtHold).toBeCloseTo(((2.25e-5 * 168 - 0.002) / 168) * 8760, 9);
    expect(s[2].short.venue).toBe('OKX');
    expect(s[2].long.venue).toBe('HL');
  });

  it('spot-perp carry adds converging entry basis to collected funding', () => {
    const c = spotPerpCarry({ venue: 'OKX', coin: 'BTC', instrument: 'BTC-USDT-SWAP', rate: 0.0001, intervalHours: 8, takerBps: 5, mark: 100_100 }, { venue: 'Bitstamp', price: 100_000, takerBps: 10 }, { holdHours: 80 });
    expect(c.basis).toBeCloseTo(0.001, 12);
    expect(c.fundingApr).toBeCloseTo(0.1095, 10);
    expect(c.roundTripBps).toBe(30);
    expect(c.breakEvenHours).toBeCloseTo(0.003 / (0.0001 / 8), 6);
    expect(c.netAprAtHold).toBeCloseTo(((0.0001 / 8) * 80 + 0.001 - 0.003) / 80 * 8760, 9);
  });

  it('measures funding persistence', () => {
    const h = [1, 2, 3, 4, -1, 2, 3, 4].map((x, i) => ({ ts: i * 3_600_000, rate: x * 1e-5 }));
    const st = fundingStability(h, 1);
    expect(st.n).toBe(8);
    expect(st.sameSignShare).toBeCloseTo(7 / 8, 12);
    expect(st.currentStreak).toBe(3);
    expect(st.meanApr).toBeCloseTo((18 / 8) * 1e-5 * 8760, 9);
  });
});

describe('basis and term structure', () => {
  const now = Date.UTC(2026, 0, 1);
  it('annualises basis across expiries', () => {
    expect(annualisedBasis(101, 100, YEAR_MS / 4)).toBeCloseTo(0.04, 12);
    const c = basisCurve(
      [
        { venue: 'D', instrument: 'Q2', expiry: now + 182.5 * DAY, price: 102 },
        { venue: 'D', instrument: 'Q1', expiry: now + 91.25 * DAY, price: 101 },
        { venue: 'D', instrument: 'old', expiry: now - DAY, price: 99 },
        { venue: 'D', instrument: 'inv', expiry: now + 365 * DAY, price: 99 },
      ],
      100,
      now,
    );
    expect(c.map((p) => p.instrument)).toEqual(['Q1', 'Q2', 'inv']);
    expect(c[0].annualised).toBeCloseTo(0.04, 10);
    expect(c[1].annualised).toBeCloseTo(0.04, 10);
    expect(c[0].state).toBe('contango');
    expect(c[2].state).toBe('backwardation');
    expect(c[2].annualised).toBeCloseTo(-0.01, 10);
    const cal = calendarSpreads(c);
    expect(cal[0].spread).toBeCloseTo(1, 12);
    expect(cal[0].forwardRate).toBeCloseTo((102 / 101 - 1) * 4, 9);
    expect(cal[1].inverted).toBe(true);
  });

  it('cash-and-carry locks F − S less fees, margin capital and financing', () => {
    const r = cashAndCarry({ spot: 100_000, future: 102_000, expiry: now + YEAR_MS / 2, now, qty: 1, spotFeeBps: 10, futFeeBps: 5, marginPct: 0.1, holdToExpiry: true });
    expect(r.grossUsd).toBe(2000);
    expect(r.feesUsd).toBeCloseTo(100 + 51, 9);
    expect(r.capital).toBeCloseTo(110_200, 9);
    expect(r.netUsd).toBeCloseTo(1849, 9);
    expect(r.apr).toBeCloseTo((1849 / 110_200) * 2, 9);
    expect(r.grossApr).toBeCloseTo(0.04, 9);
    const early = cashAndCarry({ spot: 100_000, future: 102_000, expiry: now + YEAR_MS / 2, now, qty: 1, spotFeeBps: 10, futFeeBps: 5, marginPct: 0.1, holdToExpiry: false, fundingCostApr: 0.05 });
    expect(early.feesUsd).toBeCloseTo(302, 9);
    expect(early.financingUsd).toBeCloseTo(110_200 * 0.05 * 0.5, 6);
  });
});

describe('cross-exchange and triangular arbitrage', () => {
  const q = (venue: string, bid: number, ask: number, fee: number): VenueQuote => ({ venue, kind: 'perp', instrument: 'BTC', bid, ask, takerBps: fee, ts: 1000 });
  it('computes gross and fee-adjusted edge in bps', () => {
    const e = crossEdge(q('A', 99_990, 100_000, 5), q('B', 100_100, 100_110, 4.5));
    const mid = (99_995 + 100_105) / 2;
    expect(e.grossBps).toBeCloseTo((100 / mid) * 1e4, 9);
    expect(e.netBps).toBeCloseTo(e.grossBps - 9.5, 9);
    const all = crossEdges([q('A', 99_990, 100_000, 5), q('B', 100_100, 100_110, 4.5), q('bad', 0, 0, 1)]);
    expect(all).toHaveLength(2);
    expect(all[0].buy.venue).toBe('A');
    expect(all[1].netBps).toBeLessThan(0);
    const g = gapsVsMedian([q('A', 99, 101, 0), q('B', 109, 111, 0), q('C', 104, 106, 0)]);
    expect(g[2].gapBps).toBeCloseTo(0, 12);
    expect(g[0].gapBps).toBeCloseTo((100 / 105 - 1) * 1e4, 9);
  });

  it('triangular loop math with spreads and fees', () => {
    // Consistent mids: ETH/BTC = 3000 / 100000 = 0.03 → no free loop.
    const fair = triangular({ bid: 100_000, ask: 100_000 }, { bid: 3000, ask: 3000 }, { bid: 0.03, ask: 0.03 }, 0);
    expect(fair.viaBase).toBeCloseTo(1, 12);
    expect(fair.viaCross).toBeCloseTo(1, 12);
    expect(fair.impliedCrossGapBps).toBeCloseTo(0, 9);
    // Cross quoted 1 % cheap: buy ETH via BTC, sell for USDT → +1 % gross, minus 3 × fee.
    const cheap = triangular({ bid: 100_000, ask: 100_000 }, { bid: 3000, ask: 3000 }, { bid: 0.0297, ask: 0.0297 }, 10);
    expect(cheap.best).toBe('viaBase');
    expect(cheap.viaBase).toBeCloseTo((1 / 100_000) * (1 / 0.0297) * 3000 * 0.999 ** 3, 12);
    expect(cheap.bestBps).toBeCloseTo((cheap.viaBase - 1) * 1e4, 9);
    expect(cheap.impliedCrossGapBps).toBeCloseTo(-100, 6);
  });
});

describe('venue parsers', () => {
  it('parses Hyperliquid funding and predicted Binance/Bybit rates', () => {
    const r = parseHlFunding(
      [{ universe: [{ name: 'BTC' }, { name: 'OLD', isDelisted: true }, { name: 'xyz:TSLA' }] }, [
        { funding: '0.0000125', markPx: '80000', oraclePx: '80010', openInterest: '10', dayNtlVlm: '1e9' },
        { funding: '0.1', markPx: '1', oraclePx: '1', openInterest: '1', dayNtlVlm: '1' },
        { funding: '-0.00002', markPx: '400', oraclePx: '400', openInterest: '5', dayNtlVlm: '1' },
      ]],
      'HL xyz',
    );
    expect(r.map((x) => x.coin)).toEqual(['BTC', 'TSLA']);
    expect(r[0].oi).toBe(800_000);
    expect(r[0].intervalHours).toBe(1);
    const p = parseHlPredicted([['BTC', [['BinPerp', { fundingRate: '0.0001', nextFundingTime: 1, fundingIntervalHours: 8 }], ['HlPerp', { fundingRate: '0.00001', nextFundingTime: 1 }], ['BybitPerp', null]]]]);
    expect(p).toHaveLength(1);
    expect(p[0].venue).toBe('Binance');
    expect(p[0].predicted).toBe(true);
  });

  it('parses OKX funding intervals and expiries, Deribit expiries', () => {
    const f = parseOkxFunding([
      { instId: 'BTC-USDT-SWAP', fundingRate: '0.0001', fundingTime: '1000', nextFundingTime: String(1000 + 8 * 3_600_000) },
      { instId: 'X-USDT-SWAP', fundingRate: '0.0002', fundingTime: '1000', prevFundingTime: String(1000 - 4 * 3_600_000) },
      { instId: 'BTC-USD-SWAP', fundingRate: '0.0001', fundingTime: '1000' },
    ]);
    expect(f.map((x) => [x.coin, x.intervalHours])).toEqual([['BTC', 8], ['X', 4]]);
    expect(parseOkxExpiry('BTC-USD-261225')).toBe(Date.UTC(2026, 11, 25, 8));
    expect(parseDeribitFutureExpiry('BTC-29JAN27')).toBe(Date.UTC(2027, 0, 29, 8));
    expect(parseDeribitFutureExpiry('BTC-PERPETUAL')).toBeUndefined();
  });

  it('classifies network blocks', () => {
    expect(isNetworkBlock(new TypeError('Failed to fetch'))).toBe(true);
    expect(isNetworkBlock(new BlockedError('Binance'))).toBe(true);
    expect(isNetworkBlock(new Error('HTTP 429'))).toBe(false);
  });
});
