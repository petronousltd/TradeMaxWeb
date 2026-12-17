import { describe, expect, it } from 'vitest';
import { parseBinance, parseGate, parseHtx, parseMarkets, parseOkx, quotesFor, type SpotSources } from '../src/perps/data';
import { depthWithin, eligibility, fundingView, matchDiscovered, median, oracleCheck, perpBase, RULES, type PerpMarket } from '../src/perps/eligibility';

const NOW = 1_800_000_000_000;
const mkt = (p: Partial<PerpMarket> = {}): PerpMarket => ({ name: 'WIF', maxLeverage: 5, delisted: false, markPx: 1, oraclePx: 1, fundingH: 0.0000125, dayVolUsd: 5e6, oiUsd: 2e6, prevDayPx: 0.95, ...p });
const q = (source: string, px: number, age = 0) => ({ source, px, at: NOW - age });

describe('perps eligibility', () => {
  it('scales k-markets to 1,000 units', () => {
    expect(perpBase('kPEPE')).toEqual({ base: 'PEPE', unit: 1000 });
    expect(perpBase('WIF')).toEqual({ base: 'WIF', unit: 1 });
    expect(perpBase('kaito')).toEqual({ base: 'kaito', unit: 1 });
  });

  it('measures depth within ±1 % on the thinner side', () => {
    const d = depthWithin([{ px: 99.9, sz: 100 }, { px: 99, sz: 1000 }, { px: 98, sz: 9999 }], [{ px: 100.1, sz: 10 }, { px: 101.5, sz: 9999 }], 0.01);
    expect(d.mid).toBeCloseTo(100);
    expect(d.bid).toBeCloseTo(99.9 * 100 + 99 * 1000);
    expect(d.ask).toBeCloseTo(100.1 * 10);
    expect(d.min).toBe(d.ask);
    expect(depthWithin([], [], 0.01).min).toBe(0);
  });

  it('oracle check needs 2 live independent prices and a small gap', () => {
    expect(median([3, 1, 2, NaN, 0])).toBe(2);
    expect(oracleCheck(1, [q('A', 1.001)], NOW).ok).toBe(false);
    const stale = oracleCheck(1, [q('A', 1), q('B', 1, RULES.staleMs + 1)], NOW);
    expect(stale.ok).toBe(false);
    expect(stale.reason).toMatch(/1 stale/);
    const ok = oracleCheck(1.005, [q('A', 1), q('B', 1.002), q('C', 0.999)], NOW);
    expect(ok.ok).toBe(true);
    expect(ok.index).toBe(1);
    const far = oracleCheck(1.05, [q('A', 1), q('B', 1)], NOW);
    expect(far.ok).toBe(false);
    expect(far.deviation).toBeCloseTo(0.05);
  });

  it('unsupported for structural failures, suspended for oracle, pending until measured', () => {
    const good = oracleCheck(1, [q('A', 1), q('B', 1)], NOW);
    const bad = oracleCheck(1, [q('A', 1.2), q('B', 1.2)], NOW);
    expect(eligibility(mkt(), 1e6, good).status).toBe('eligible');
    expect(eligibility(mkt({ dayVolUsd: 10 }), 1e6, good)).toMatchObject({ status: 'unsupported', reason: expect.stringMatching(/24 h volume/) });
    expect(eligibility(mkt({ delisted: true }), 1e6, good).status).toBe('unsupported');
    expect(eligibility(mkt(), 10, good).reason).toMatch(/depth/);
    expect(eligibility(mkt(), 1e6, bad).status).toBe('suspended');
    // A structural failure wins over a bad oracle: the market is not tradeable at all.
    expect(eligibility(mkt({ dayVolUsd: 10 }), 1e6, bad).status).toBe('unsupported');
    expect(eligibility(mkt(), undefined, good).status).toBe('pending');
    expect(eligibility(mkt(), 1e6, undefined).status).toBe('pending');
  });

  it('funding view', () => {
    const f = fundingView(0.0000125);
    expect(f.h8).toBeCloseTo(0.0001);
    expect(f.apr).toBeCloseTo(0.1095);
  });

  it('matches discovered coins by symbol and price, flags name-only matches', () => {
    const markets = [mkt({ name: 'WIF', markPx: 1 }), mkt({ name: 'kPEPE', markPx: 0.01 }), mkt({ name: 'OLD', delisted: true })];
    const coin = (symbol: string, priceUsd: number) => ({ chainId: 'solana', address: symbol, symbol, name: symbol, priceUsd, liq: 1, createdAt: 0 });
    const [wif, fakeWif, pepe, none, old] = matchDiscovered([coin('WIF', 1.02), coin('wif', 0.00002), coin('PEPE', 0.00001), coin('NEWMEME', 1), coin('OLD', 1)], markets);
    expect(wif).toMatchObject({ perp: 'WIF', sameCoin: true });
    expect(fakeWif).toMatchObject({ perp: 'WIF', sameCoin: false });
    expect(fakeWif.note).toMatch(/name only/);
    expect(pepe).toMatchObject({ perp: 'kPEPE', sameCoin: true });
    expect(none.perp).toBeUndefined();
    expect(none.note).toMatch(/no perp/);
    expect(old.perp).toBeUndefined();
  });
});

describe('perps data parsers', () => {
  it('parses Hyperliquid metaAndAssetCtxs', () => {
    const [m] = parseMarkets([{ universe: [{ name: 'WIF', maxLeverage: 5 }] }, [{ markPx: '2', oraclePx: '2.01', funding: '0.00001', dayNtlVlm: '1000', openInterest: '10', prevDayPx: '1.9' }]]);
    expect(m).toMatchObject({ name: 'WIF', maxLeverage: 5, delisted: false, markPx: 2, oiUsd: 20, dayVolUsd: 1000, fundingH: 0.00001 });
  });

  it('parses exchange tickers to USDT tables and scales k-markets', () => {
    expect(parseBinance([{ symbol: 'PEPEUSDT', price: '0.00001' }, { symbol: 'PEPEBTC', price: '1' }]).get('PEPE')).toBe(0.00001);
    expect(parseGate([{ currency_pair: 'WIF_USDT', last: '1.1' }]).get('WIF')).toBe(1.1);
    expect(parseHtx({ data: [{ symbol: 'wifusdt', close: 1.2 }] }).get('WIF')).toBe(1.2);
    expect(parseOkx({ data: [{ instId: 'WIF-USDT', last: '1.3' }] }).get('WIF')).toBe(1.3);
    const spot: SpotSources = { tables: [{ source: 'A', at: NOW, table: new Map([['PEPE', 0.00001]]) }, { source: 'B', at: NOW, table: new Map([['1000PEPE', 0.0101]]) }], failed: [] };
    const qs = quotesFor('kPEPE', spot);
    expect(qs.map((x) => x.source)).toEqual(['A', 'B']);
    expect(qs[0].px).toBeCloseTo(0.01);
    expect(qs[1].px).toBeCloseTo(0.0101);
  });
});

import { pumpSignal, type Candle } from '../src/perps/pumpWatch';

/** 96 hourly bars: a gently noisy base around 100, then `tail` closes with volume `tailVol`. */
function bars(tail: number[] = [], tailVol = 100, base = 100, wiggle = 1): Candle[] {
  const out: Candle[] = [];
  const n = 96 - tail.length;
  for (let i = 0; i < n; i++) {
    const c = base + wiggle * Math.sin(i * 1.3);
    out.push({ t: i * 3_600_000, o: c, h: c + 0.3, l: c - 0.3, c, v: 100 });
  }
  tail.forEach((c, k) => out.push({ t: (n + k) * 3_600_000, o: c, h: c, l: c, c, v: tailVol }));
  return out;
}

describe('perps move watch', () => {
  it('flags a breakout on heavy volume as pumping, a breakdown as dumping', () => {
    const up = pumpSignal(bars([101, 104, 110], 400));
    expect(up.label).toBe('pumping');
    expect(up.breakout).toBe(true);
    expect(up.reasons.join(' ')).toMatch(/24 h high/);
    const down = pumpSignal(bars([99, 96, 90], 400));
    expect(down.label).toBe('dumping');
    expect(down.breakdown).toBe(true);
  });

  it('needs a set-up AND a lean for preparing to pump / preparing to fall', () => {
    // Wide early range, then a tight coil: squeeze. Volume picks up (1.6×).
    const coil = (lean: number) => {
      const b = bars([], 100, 100, 4);
      for (let i = 72; i < 96; i++) Object.assign(b[i], { c: 100 + (i >= 93 ? lean : 0.05 * Math.sin(i)), h: 100.3, l: 99.7, v: i >= 93 ? 160 : 100 });
      return b;
    };
    expect(pumpSignal(coil(0.8)).label).toBe('preparing');
    expect(pumpSignal(coil(-0.8)).label).toBe('weakening');
    // Same set-up with no lean: no direction, no label.
    expect(pumpSignal(coil(0)).label).toBe('none');
  });

  it('uses funding as fuel and open interest built while price is flat', () => {
    const b = bars([], 100, 100, 0.2);
    for (let i = 92; i < 96; i++) Object.assign(b[i], { c: 98, h: 98.3, l: 97.7 });
    const oi = [{ at: 0, oi: 1000 }, { at: 1, oi: 1100 }];
    const s = pumpSignal(b, oi, 0.0001);
    expect(s.longFuel).toBe(true);
    expect(s.label).toBe('weakening');
    expect(s.reasons.join(' ')).toMatch(/longs paying/);
    expect(pumpSignal(bars().slice(0, 10)).label).toBe('none');
  });
});

import { newTally, replay, trackRecord } from '../src/perps/pumpWatch';

describe('perps move-watch track record', () => {
  it('replays walk-forward with no look-ahead and counts each signal once', () => {
    const b = bars([], 100, 100, 1);
    // Append a breakout on heavy volume, then 20 flat bars.
    for (let k = 0; k < 3; k++) b.push({ t: (96 + k) * 3_600_000, o: 101, h: 104 + 3 * k, l: 101, c: 104 + 3 * k, v: 400 });
    for (let k = 0; k < 20; k++) b.push({ t: (99 + k) * 3_600_000, o: 120, h: 120.2, l: 119.8, c: 120, v: 100 });
    const T = trackRecord(replay(b, 12), 12);
    expect(T.base.n).toBe(b.length - 96 - 12);
    expect(T.labels.pumping.n).toBe(1);
    expect(T.labels.pumping.hit).toBe(1);
    // Changing a bar AFTER the signal's forward window must not change the signal count (no look-ahead).
    const b2 = b.map((x) => ({ ...x }));
    b2[b2.length - 1].c = 50;
    expect(trackRecord(replay(b2, 12), 12).labels.pumping.n).toBe(1);
    expect(trackRecord(newTally()).labels.dumping.hit).toBeNaN();
  });
});

import { dexMove } from '../src/coin/moveWatch';

describe('Coin scanner move watch', () => {
  const W = (m5: number, h1: number, h6: number, h24: number) => ({ m5, h1, h6, h24 });
  const pair = (o: Partial<Parameters<typeof dexMove>[0]> = {}) => ({ vol: W(1000, 12000, 60000, 240000), chg: W(0, 0, 0, 0), buys: W(10, 60, 300, 1200), sells: W(10, 60, 300, 1200), liquidityUsd: 50_000, ...o });
  it('labels pumps and dumps on heavy volume with the right side ahead', () => {
    expect(dexMove(pair({ vol: W(2000, 30000, 60000, 240000), chg: W(2, 15, 20, 30), buys: W(30, 100, 300, 1200), sells: W(10, 50, 300, 1200) })).label).toBe('pumping');
    expect(dexMove(pair({ vol: W(2000, 30000, 60000, 240000), chg: W(-2, -15, -20, -30), buys: W(10, 40, 300, 1200), sells: W(30, 100, 300, 1200) })).label).toBe('dumping');
  });
  it('pre-pump needs a set-up and a lean up; pre-fall a set-up and a lean down', () => {
    expect(dexMove(pair({ vol: W(2500, 20000, 60000, 240000), chg: W(1, 2, 3, 5), buys: W(25, 80, 300, 1200), sells: W(10, 50, 300, 1200) })).label).toBe('preparing');
    expect(dexMove(pair({ chg: W(-1, -2, 5, 80), buys: W(5, 40, 300, 1200), sells: W(20, 70, 300, 1200) })).label).toBe('weakening');
    expect(dexMove(pair()).label).toBe('none');
  });
  it('ignores thin tokens', () => {
    expect(dexMove(pair({ liquidityUsd: 1000 })).label).toBe('none');
    expect(dexMove(pair({ buys: W(1, 5, 10, 10), sells: W(1, 5, 10, 10) })).label).toBe('none');
  });
});
