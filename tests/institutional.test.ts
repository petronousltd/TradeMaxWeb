import { describe, expect, it } from 'vitest';
import { applyTrade, newBar } from '../src/core/footprint';
import { LargeTradeDetector, oiRegime, vwapSeries } from '../src/core/institutional';
import { PriceGrid, Side } from '../src/core/types';
import { parseCot, splitCsvLine, summarizeCot } from '../src/positioning/cot';
import { interpret, toBinanceSymbol } from '../src/positioning/crowd';

const grid = new PriceGrid(1);
const t = (ts: number, price: number, size: number, side: Side) => ({ ts, price, size, side });

describe('VWAP', () => {
  it('matches Σpv/Σv and the volume-weighted σ, and resets per session', () => {
    const a = newBar(0, 100);
    applyTrade(a, t(0, 100, 1, 'buy'), grid);
    applyTrade(a, t(0, 102, 3, 'sell'), grid);
    const b = newBar(60_000, 104);
    applyTrade(b, t(60_000, 104, 4, 'buy'), grid);
    const v = vwapSeries([a, b], grid, () => false);
    expect(v[0]!.vwap).toBeCloseTo((100 + 306) / 4); // 101.5
    expect(v[0]!.sd).toBeCloseTo(Math.sqrt((100 ** 2 + 3 * 102 ** 2) / 4 - 101.5 ** 2));
    expect(v[1]!.vwap).toBeCloseTo((100 + 306 + 416) / 8);
    const reset = vwapSeries([a, b], grid, (i) => i === 1);
    expect(reset[1]).toMatchObject({ vwap: 104, sd: 0, reset: true });
  });

  it('anchors at a chosen bar', () => {
    const bars = [100, 110, 120].map((p, i) => {
      const b = newBar(i * 60_000, p);
      applyTrade(b, t(i * 60_000, p, 1, 'buy'), grid);
      return b;
    });
    const v = vwapSeries(bars, grid, () => false, 1);
    expect(v[0]).toBeUndefined();
    expect(v[2]!.vwap).toBe(115);
  });
});

describe('large trades / sweeps', () => {
  it('reassembles child fills into one parent print and flags sweeps', () => {
    const d = new LargeTradeDetector({ multiple: 5, windowMs: 50 });
    let ts = 0;
    for (let i = 0; i < 50; i++) d.add(t((ts += 1000), 100, 1, i % 2 ? 'buy' : 'sell')); // typical print = 1
    const base = (ts += 1000);
    expect(d.add(t(base, 100, 4, 'buy'))).toBeUndefined();
    expect(d.add(t(base + 5, 101, 4, 'buy'))).toBeUndefined();
    expect(d.add(t(base + 10, 102, 4, 'buy'))).toBeUndefined();
    const big = d.add(t(base + 2000, 102, 1, 'sell'))!; // next print closes the parent
    expect(big).toMatchObject({ side: 'buy', size: 12, levels: 3, sweep: true });
    expect(big.price).toBeCloseTo(101);
    expect(big.multiple).toBeGreaterThan(5);
  });
});

describe('OI regime', () => {
  it('classifies the four price × OI quadrants', () => {
    expect(oiRegime(0.01, 0.02)).toBe('new-longs');
    expect(oiRegime(-0.01, 0.02)).toBe('new-shorts');
    expect(oiRegime(0.01, -0.02)).toBe('short-covering');
    expect(oiRegime(-0.01, -0.02)).toBe('long-liquidation');
    expect(oiRegime(0.0001, 0.02)).toBe('neutral');
  });
});

describe('crowd positioning', () => {
  it('maps venue symbols to Binance symbols', () => {
    expect(toBinanceSymbol('BTC-USDT-SWAP')).toBe('BTCUSDT');
    expect(toBinanceSymbol('PF_XBTUSD')).toBe('BTCUSDT');
    expect(toBinanceSymbol('BTC-PERPETUAL')).toBe('BTCUSDT');
    expect(toBinanceSymbol('ETH')).toBe('ETHUSDT');
    expect(toBinanceSymbol('BTC-USD')).toBe('BTCUSDT');
    expect(toBinanceSymbol('SOLUSDT')).toBe('SOLUSDT');
  });

  it('reads crowded retail longs against large traders', () => {
    const notes = interpret({
      symbol: 'BTCUSDT', at: 0, oiHistory: [], errors: [], notes: [],
      crowdLongPct: 74, topPositionLongPct: 52, smartMinusCrowd: -22, regime1h: 'short-covering', fundingAnnualPct: 35,
    });
    expect(notes[0]).toMatch(/crowded long/);
    expect(notes.join(' ')).toMatch(/LESS long than the crowd/);
    expect(notes.join(' ')).toMatch(/short covering/);
    expect(notes.join(' ')).toMatch(/longs paying/);
  });
});

describe('CFTC COT / TFF parser', () => {
  const header =
    'Market_and_Exchange_Names,As_of_Date_In_Form_YYMMDD,Report_Date_as_YYYY-MM-DD,Open_Interest_All,' +
    'Dealer_Positions_Long_All,Dealer_Positions_Short_All,Asset_Mgr_Positions_Long_All,Asset_Mgr_Positions_Short_All,' +
    'Lev_Money_Positions_Long_All,Lev_Money_Positions_Short_All,Other_Rept_Positions_Long_All,Other_Rept_Positions_Short_All,' +
    'NonRept_Positions_Long_All,NonRept_Positions_Short_All';
  const row = (date: string, d: number[]) => `"NASDAQ MINI - CHICAGO MERCANTILE EXCHANGE",${date.replace(/-/g, '').slice(2)},${date},1000,${d.join(',')}`;
  const csv = [
    header,
    row('2026-10-13', [100, 300, 400, 100, 50, 250, 50, 50, 200, 100]),
    row('2026-10-20', [120, 300, 450, 100, 60, 300, 50, 50, 180, 110]),
    row('2026-10-27', [150, 300, 500, 100, 40, 350, 50, 50, 150, 140]),
  ].join('\n');

  it('splits quoted CSV fields', () => {
    expect(splitCsvLine('"A, B",1,"say ""hi"""')).toEqual(['A, B', '1', 'say "hi"']);
  });

  it('computes nets, weekly change and COT index by trader class', () => {
    const rows = parseCot(csv);
    expect(rows).toHaveLength(3);
    const s = summarizeCot(rows, 'NASDAQ MINI - CHICAGO MERCANTILE EXCHANGE')!;
    expect(s.report).toBe('TFF');
    expect(s.date).toBe('2026-10-27');
    const g = Object.fromEntries(s.stats.map((x) => [x.group, x]));
    expect(g.assetMgr).toMatchObject({ net: 400, weeklyChange: 50, cotIndex: 100 }); // most long in window
    expect(g.levFunds).toMatchObject({ net: -310, weeklyChange: -70, cotIndex: 0 }); // most short in window
    expect(g.nonRept.net).toBe(10);
    expect(g.assetMgr.netPctOi).toBeCloseTo(40);
    expect(s.notes.join(' ')).toMatch(/Asset managers .* added net longs while small traders did the opposite/);
  });

  it('rejects files without headers', () => {
    expect(() => parseCot('1,2,3\n4,5,6')).toThrow(/headers/);
  });
});
