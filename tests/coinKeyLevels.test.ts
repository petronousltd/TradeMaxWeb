import { describe, expect, it } from 'vitest';
import { entrySignal, fairValue, flowImbalance, keyLevels, pivots, volumeProfile, walkForward, type KeyLevel, type TradeLike } from '../src/coin/keyLevels';
import type { Candle } from '../src/coin/parsers';

const MS = 300_000;
const T0 = Date.UTC(2026, 0, 1);

/** Candle from a close path: o = previous close, small wicks; `buy` 0…1 sets where the close sits in the range. */
function bar(i: number, o: number, c: number, v: number, wickUp = 0.002, wickDn = 0.002): Candle {
  return { t: T0 + i * MS, o, c, h: Math.max(o, c) * (1 + wickUp), l: Math.min(o, c) * (1 - wickDn), v };
}

/** Triangle range 1.0 ↔ 2.0 (period 40): holds at 1.0 (bullish, heavy), rejections at 2.0 (upper wicks). */
function rangeSeries(cycles = 6): Candle[] {
  const out: Candle[] = [];
  let p = 1.5;
  let i = 0;
  for (let k = 0; k < cycles; k++) {
    // down 1.5 → 1.0
    for (let s = 0; s < 10; s++, i++) {
      const c = 1.5 - (0.5 * (s + 1)) / 10;
      out.push(bar(i, p, c, 100));
      p = c;
    }
    // hold at 1.0: wick below, close near the high, heavy volume
    for (let s = 0; s < 3; s++, i++) {
      const c = 1.02;
      out.push({ t: T0 + i * MS, o: p, c, h: 1.03, l: 0.98, v: 600 });
      p = c;
    }
    // up 1.0 → 2.0
    for (let s = 0; s < 17; s++, i++) {
      const c = 1.02 + (0.95 * (s + 1)) / 17;
      out.push(bar(i, p, c, 100));
      p = c;
    }
    // rejection at 2.0: long upper wick, close lower
    for (let s = 0; s < 3; s++, i++) {
      const c = 1.94;
      out.push({ t: T0 + i * MS, o: p, c, h: 2.02, l: 1.93, v: 300 });
      p = c;
    }
    // back to 1.5
    for (let s = 0; s < 7; s++, i++) {
      const c = 1.94 - (0.44 * (s + 1)) / 7;
      out.push(bar(i, p, c, 100));
      p = c;
    }
  }
  return out;
}

const demand = (lv: KeyLevel[]) => lv.filter((z) => z.kind === 'demand');
const supply = (lv: KeyLevel[]) => lv.filter((z) => z.kind === 'supply');

describe('volumeProfile', () => {
  it('finds the POC and a 70% value area around heavy volume', () => {
    const cs: Candle[] = [];
    for (let i = 0; i < 120; i++) {
      const mid = i % 2 ? 1.1 : 1 + (i % 21) / 100; // half the bars sit at 1.10 with 10× volume
      cs.push({ t: T0 + i * MS, o: mid * 0.999, c: mid * 1.001, h: mid * 1.003, l: mid * 0.997, v: i % 2 ? 1000 : 100 });
    }
    const vp = volumeProfile(cs);
    expect(vp.poc).toBeGreaterThan(1.09);
    expect(vp.poc).toBeLessThan(1.11);
    expect(vp.val).toBeLessThanOrEqual(1.1);
    expect(vp.vah).toBeGreaterThanOrEqual(1.1);
    const inside = vp.bins.filter((b) => b.lo >= vp.val - 1e-12 && b.hi <= vp.vah + 1e-12).reduce((s, b) => s + b.vol, 0);
    expect(inside / vp.total).toBeGreaterThanOrEqual(0.7);
    expect(vp.hvn.length).toBeGreaterThan(0);
    expect(vp.log).toBe(true);
  });
});

describe('keyLevels', () => {
  it('ranks buyer-demand zones first and finds supply at repeated rejections', () => {
    const cs = rangeSeries();
    const lv = keyLevels(cs, undefined, { price: 1.5 });
    expect(lv[0].kind).toBe('demand');
    const d = demand(lv)[0];
    expect(d.lo).toBeLessThan(1.04);
    expect(d.hi).toBeGreaterThan(0.99);
    expect(d.label).toMatch(/^Buyers waiting \d+$/);
    expect(d.rejections).toBeGreaterThanOrEqual(3);
    const s = supply(lv).find((z) => z.hi >= 1.95 && z.lo <= 2.02);
    expect(s).toBeDefined();
    expect(s!.strength).toBeGreaterThan(20);
    expect(s!.rejections).toBeGreaterThanOrEqual(3);
    for (const z of lv) {
      expect(z.strength).toBeGreaterThanOrEqual(0);
      expect(z.strength).toBeLessThanOrEqual(100);
      expect(z.lo).toBeLessThan(z.hi);
    }
    expect(pivots(cs).some((p) => p.type === 'high' && p.price > 2)).toBe(true);
  });

  it('net-buy swap clusters add a swapFlow component', () => {
    const cs = rangeSeries();
    const trades: TradeLike[] = Array.from({ length: 30 }, (_, k) => ({ ts: cs[cs.length - 1].t - k * 1000, priceUsd: 1.01, usd: 500, kind: 'buy' as const }));
    const lv = keyLevels(cs, trades, { price: 1.5 });
    const d = demand(lv)[0];
    expect(d.components.find((c) => c.name === 'swapFlow')!.value).toBeGreaterThan(0.5);
  });
});

/** Zone at ~1.0 visited 3 times (separated by excursions to 1.3) with buy volume per visit `vols`, buy share `share`. */
function revisits(vols: number[], share: number[], breakDown = false): Candle[] {
  const out: Candle[] = [];
  let i = 0;
  let p = 1.3;
  for (let s = 0; s < 20; s++, i++) out.push(bar(i, p, p, 50, 0.003, 0.003));
  vols.forEach((v, k) => {
    for (let s = 0; s < 6; s++, i++) {
      const c = 1.3 - (0.27 * (s + 1)) / 6;
      out.push(bar(i, p, c, 50));
      p = c;
    }
    for (let s = 0; s < 2; s++, i++) {
      const l = breakDown && k === vols.length - 1 ? 0.85 : 0.99;
      const c = l + (1.03 - l) * share[k];
      out.push({ t: T0 + i * MS, o: p, c, h: 1.03, l, v });
      p = c;
    }
    for (let s = 0; s < 6; s++, i++) {
      const c = p + (1.3 - p) * ((s + 1) / 6);
      out.push(bar(i, p, c, 50));
      p = c;
    }
  });
  return out;
}

const zoneAt1 = (cs: Candle[]) => demand(keyLevels(cs, undefined, { price: 1.3, minStrength: 0 })).find((z) => z.lo <= 1.01 && z.hi >= 1.0)!;

describe('accumulation (buyers waiting to buy more)', () => {
  it('rising buying on revisits = accumulating, strength up; falling = exhausting, strength down', () => {
    const up = zoneAt1(revisits([200, 400, 800], [0.6, 0.75, 0.9]));
    const dn = zoneAt1(revisits([800, 400, 200], [0.9, 0.75, 0.6]));
    expect(up.acc!.state).toBe('accumulating');
    expect(up.acc!.score).toBeGreaterThan(0);
    expect(up.acc!.revisits).toBe(2);
    expect(dn.acc!.state).toBe('exhausting');
    expect(dn.acc!.score).toBeLessThan(0);
    const flat = zoneAt1(revisits([400, 400, 400], [0.75, 0.75, 0.75]));
    expect(up.strength).toBeGreaterThanOrEqual(flat.strength);
    expect(dn.acc!.score).toBeLessThan(flat.acc!.score);
    expect(up.acc!.text).toMatch(/accumulating \(2 revisits, buying ↑/);
  });

  it('absorption: heavy selling into the zone without a break raises absorption; a breakdown does not', () => {
    const held = zoneAt1(revisits([600, 600, 600], [0.15, 0.15, 0.15]));
    expect(held.acc!.absorption).toBeGreaterThan(0.5);
    const broke = revisits([600, 600, 600], [0.15, 0.15, 0.15], true);
    const z = demand(keyLevels(broke, undefined, { price: 1.3, minStrength: 0 })).find((q) => q.lo <= 1.0 && q.hi >= 0.99);
    expect(z?.acc?.absorption ?? 0).toBe(0);
  });

  it('counts repeat buyers and their share of zone buying', () => {
    const cs = revisits([400, 400, 400], [0.7, 0.7, 0.7]);
    const trades: TradeLike[] = [];
    for (let k = 0; k < 14; k++) for (let r = 0; r < 2; r++) trades.push({ ts: T0 + k * 1000 + r, priceUsd: 1.005, usd: 100, kind: 'buy', wallet: `w${k}` });
    trades.push({ ts: T0, priceUsd: 1.005, usd: 100, kind: 'buy', wallet: 'once' });
    const z = demand(keyLevels(cs, trades, { price: 1.3, minStrength: 0 })).find((q) => q.lo <= 1.005 && q.hi >= 1.005)!;
    expect(z.acc!.repeatBuyers).toBe(14);
    expect(z.acc!.repeatShare).toBeCloseTo(2800 / 2900, 3);
    expect(z.acc!.text).toContain('14 repeat buyers');
  });
});

describe('fairValue', () => {
  it('blends anchored VWAP and POC; discount below equilibrium', () => {
    const cs = rangeSeries();
    const fv = fairValue(cs, { price: 1.05 });
    expect(fv.swingLo).toBeLessThan(1);
    expect(fv.swingHi).toBeGreaterThan(2);
    expect(fv.eq).toBeCloseTo((fv.swingHi + fv.swingLo) / 2, 9);
    expect(fv.zone).toBe('discount');
    expect(fv.discountPct).toBeGreaterThan(0);
    expect(fairValue(cs, { price: 1.95 }).zone).toBe('premium');
    expect(fv.fair).toBeCloseTo((fv.vwap + fv.poc) / 2, 9);
  });
});

describe('entrySignal', () => {
  it('BUY: at a strong buyer zone, at a discount, sells fading, R:R ≥ 2', () => {
    const cs = rangeSeries();
    let p = cs[cs.length - 1].c;
    let i = cs.length;
    // Sell down into the zone…
    for (let s = 0; s < 10; s++, i++) {
      const c = 1.5 - (0.45 * (s + 1)) / 10;
      cs.push({ t: T0 + i * MS, o: p, c, h: p * 1.001, l: c * 0.999, v: 200 });
      p = c;
    }
    // …then buyers step in: small bullish bars at 1.03–1.06 (sells fading).
    for (let s = 0; s < 6; s++, i++) {
      const c = p + 0.004;
      cs.push({ t: T0 + i * MS, o: p, c, h: c * 1.001, l: p * 0.995, v: 150 });
      p = c;
    }
    const sig = entrySignal(cs, undefined, undefined, { noValidation: true });
    expect(sig.nearestDemand).toBeDefined();
    expect(sig.flow.fading).toBe(true);
    expect(sig.rrToSupply).toBeGreaterThanOrEqual(2);
    expect(sig.state).toBe('buy');
    expect(sig.headline).toBe('BUY ZONE');
    expect(sig.stop).toBeLessThan(sig.nearestDemand!.lo);
  });

  it('AVOID: pressed into overhead supply with poor reward:risk', () => {
    const cs = rangeSeries();
    let p = cs[cs.length - 1].c;
    let i = cs.length;
    for (let s = 0; s < 12; s++, i++) {
      const c = 1.5 + (0.46 * (s + 1)) / 12;
      cs.push(bar(i, p, c, 120));
      p = c;
    }
    const sig = entrySignal(cs, undefined, undefined, { noValidation: true });
    expect(sig.state).toBe('avoid');
    expect(sig.headline).toBe('AVOID');
  });

  it('WAIT mid-range: names the nearest buyer zone as the entry zone', () => {
    const cs = rangeSeries();
    const sig = entrySignal(cs, undefined, 1.5, { noValidation: true }, (x) => x.toFixed(2));
    expect(sig.state).toBe('wait');
    expect(sig.entryZone!.lo).toBeLessThan(1.05);
    expect(sig.headline).toMatch(/^WAIT — buyers waiting at /);
    expect(sig.reasons.some((r) => r.startsWith('Pull back to buyers waiting'))).toBe(true);
  });

  it('downgrades an exhausting zone away from BUY', () => {
    const cs = revisits([800, 400, 150], [0.9, 0.7, 0.55]);
    const last = cs[cs.length - 1];
    // walk back into the zone
    let p = last.c;
    for (let s = 0; s < 6; s++) {
      const c = p - 0.045;
      cs.push(bar(cs.length, p, c, 60));
      p = c;
    }
    const sig = entrySignal(cs, undefined, undefined, { noValidation: true });
    expect(sig.state).not.toBe('buy');
  });
});

describe('flowImbalance', () => {
  it('reads swaps when there are enough, else candles', () => {
    const cs = rangeSeries(2);
    const end = cs[cs.length - 1].t + MS;
    const trades: TradeLike[] = [];
    for (let k = 0; k < 8; k++) trades.push({ ts: end - MS * 2 - k, priceUsd: 1, usd: 100, kind: 'buy' }); // recent
    for (let k = 0; k < 8; k++) trades.push({ ts: end - MS * 8 - k, priceUsd: 1, usd: 100, kind: 'sell' }); // prior
    const f = flowImbalance(cs, trades);
    expect(f.source).toBe('swaps');
    expect(f.recent).toBe(1);
    expect(f.prior).toBe(-1);
    expect(f.fading).toBe(true);
    expect(flowImbalance(cs).source).toBe('candles');
  });
});

describe('walkForward', () => {
  it('has no look-ahead: levels at window i only use bars < i', () => {
    const cs = rangeSeries();
    const seen = new Map<number, KeyLevel[]>();
    walkForward(cs, undefined, { onWindow: (i, lv) => seen.set(i, lv) });
    expect(seen.size).toBeGreaterThan(3);
    for (const [i, lv] of seen) {
      // Scramble the future: the levels for window i must not change.
      const fut = cs.map((c, k) => (k >= i ? { ...c, h: c.h * 3, l: c.l / 3, v: c.v * 50 } : c));
      expect(keyLevels(fut.slice(0, i))).toEqual(lv);
      expect(lv).toEqual(keyLevels(cs.slice(0, i)));
    }
  });

  it('buyer zones in a mean-reverting range beat the random-zone baseline, with N reported', () => {
    const v = walkForward(rangeSeries(10), undefined, { k: 15, warm: 80 });
    expect(v.demand.n).toBeGreaterThan(0);
    expect(v.baselineDemand.n).toBeGreaterThan(0);
    expect(v.demand.rate).toBeGreaterThan(v.baselineDemand.rate);
    expect(v.text).toMatch(/Buyer zones held \d+% vs \d+% baseline, N=\d+/);
    expect(v.small).toBe(v.demand.n < 20);
  });

  it('flags a small sample', () => {
    const v = walkForward(rangeSeries(3), undefined, { k: 12 });
    expect(v.small).toBe(true);
    expect(v.text).toMatch(/small sample|N=0/);
  });
});

describe('zoneFill (chart bands)', () => {
  it('buyer zones are green and brighter than supply; opacity scales with strength', async () => {
    const { zoneFill } = await import('../src/coin/coinChart');
    const alpha = (s: string) => Number(s.slice(s.lastIndexOf(',') + 1, -1));
    expect(zoneFill('demand', 80)).toMatch(/^rgba\(38,166,154,/);
    expect(zoneFill('supply', 80)).toMatch(/^rgba\(239,83,80,/);
    expect(alpha(zoneFill('demand', 80))).toBeGreaterThan(alpha(zoneFill('supply', 80)));
    expect(alpha(zoneFill('demand', 90))).toBeGreaterThan(alpha(zoneFill('demand', 30)));
  });
});
