import { describe, expect, it } from 'vitest';
import { detectZones, OF_DEFAULTS, OF_LEVELS, ofFib, ofNiceStep, ofQty, ofTick, runOfFib, type OfBar, type OfParams } from '../src/indicators/ofFibEntry';
import { ofFibScanBars } from '../src/indicators/ofFibEntryScan';

/** 27 Oct 2026 is EDT (UTC−4): 09:30 New York = 13:30 UTC. */
const ny = (h: number, m: number) => Date.UTC(2026, 9, 27, h + 4, m);
const bar = (h: number, m: number, o: number, hi: number, l: number, c: number): OfBar => ({ t: ny(h, m), o, h: hi, l, c });
const ZONE = { lo: 7709.75, hi: 7712.5, size: 592, side: 1 as const };
const P: Partial<OfParams> = { source: 'manual', manual: [ZONE], slipTicks: 0, commission: 0 };

/** 09:30 open, high of day 7,744.75 at 09:31, a slide toward the zone until 10:19. */
function morning(): OfBar[] {
  const out: OfBar[] = [bar(9, 30, 7735, 7740, 7734, 7739), bar(9, 31, 7739, 7744.75, 7738, 7740)];
  let p = 7740;
  for (let m = 32; m < 80; m++) {
    const n = p - 0.5;
    out.push(bar(9 + Math.floor(m / 60), m % 60, p, p + 0.25, n - 0.25, n));
    p = n;
  }
  return out;
}

describe('OF Fib Entry', () => {
  it('Fib levels of the video zone, tick-rounded, and the short mirror', () => {
    expect(ofFib(7709.75, 7712.5, 1, OF_LEVELS, 0.25)).toEqual([7709.75, 7710.75, 7711.5, 7712.5, 7713.25, 7714.25]);
    const s = ofFib(7719, 7721.5, -1, OF_LEVELS, 0.25);
    expect(s[0]).toBe(7721.5);
    expect(s[3]).toBe(7719);
    expect(s[5]).toBe(7717.5);
  });

  it('tap of the 1 → buy stop 7,714.25 → filled → SL 7,709.75, TP HOD 7,744.75 = 6.78R, 3 ES', () => {
    const bars = morning();
    const iTap = bars.length;
    bars.push(bar(10, 20, 7715, 7715.5, 7712.5, 7713.5)); // taps the 1
    bars.push(bar(10, 21, 7713.5, 7719.5, 7713.25, 7719)); // fills on the bounce
    let p = 7719;
    for (let m = 22; m < 60; m++) {
      bars.push(bar(10, m, p, p + 1, p - 0.25, p + 0.75));
      p += 0.75;
    }
    const r = runOfFib(bars, P);
    const s = r.setups[0];
    expect(s.iTap).toBe(iTap);
    expect(s.moves[0][1]).toBe(7714.25);
    expect(s.entry).toBe(7714.25);
    expect(s.fillLevel).toBe('1.618');
    expect(s.sl).toBe(7709.75);
    expect(s.tp).toBe(7744.75);
    expect(s.tpLabel).toBe('HOD');
    expect(s.qty).toBe(3);
    expect(s.state).toBe('closed');
    expect(s.r!.toFixed(2)).toBe('6.78');
    expect(s.usd).toBeCloseTo(30.5 * 50 * 3, 6);
    // The 1:40 frame: +5.25 points on 3 ES = $787.50 open.
    expect((7719.5 - s.entry!) * 50 * s.qty!).toBe(787.5);
    expect(r.events.map((e) => e.type)).toEqual(expect.arrayContaining(['ZONE_NEW', 'ZONE_TAP', 'STOP_PLACED', 'FILLED', 'TP_HOD']));
  });

  it('steps the stop down: price reaches 0.618 before a fill → stop to 1.272', () => {
    const bars = morning();
    bars.push(bar(10, 20, 7715, 7715.5, 7712.5, 7713.5));
    bars.push(bar(10, 21, 7713, 7713.5, 7711.5, 7712)); // reaches 0.618 = 7,711.50, no fill
    bars.push(bar(10, 22, 7712, 7713.5, 7711.75, 7713.25)); // fills at the lowered stop
    const r = runOfFib(bars, P);
    const s = r.setups[0];
    expect(s.moves.map((m) => m[1])).toEqual([7714.25, 7713.25]);
    expect(r.events.some((e) => e.type === 'STOP_MOVED' && e.price === 7713.25)).toBe(true);
    expect(s.entry).toBe(7713.25);
    expect(s.fillLevel).toBe('1.272');
  });

  it('absorption: a close below Fib 0 before the fill cancels, no trade', () => {
    const bars = morning();
    bars.push(bar(10, 20, 7715, 7715.5, 7712.5, 7713.5));
    bars.push(bar(10, 21, 7713, 7713.25, 7709.5, 7709.5));
    const r = runOfFib(bars, P);
    expect(r.setups[0].state).toBe('cancelled');
    expect(r.setups[0].why).toBe('absorbed');
    expect(r.events.some((e) => e.type === 'CANCEL_ABSORBED')).toBe(true);
    expect(r.stats.trades).toBe(0);
    expect(r.stats.cancelRate).toBe(1);
  });

  it('a tap outside the session window does not count', () => {
    const bars = morning().map((b) => ({ ...b, t: b.t + 3 * 3_600_000 }));
    bars.push(bar(13, 20, 7715, 7715.5, 7712.5, 7713.5));
    expect(runOfFib(bars, P).setups).toHaveLength(0);
  });

  it('scan row: a working buy stop after the tap is "armed", with the order price', () => {
    const bars = morning();
    bars.push(bar(10, 20, 7715, 7715.5, 7712.5, 7713.5));
    const h = ofFibScanBars(
      bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c })),
      { ...P, tickSize: 0.25 },
    );
    expect(h.rank).toBe(6);
    expect(h.stage).toContain('buy stop 7714.25 (1.618)');
  });

  it('auto scale keeps ES at 0.25 and lifts a finely quoted market to 1/16 of its candle range', () => {
    expect(ofTick([{ t: 0, o: 7700, h: 7704, l: 7700, c: 7702 }], OF_DEFAULTS)).toBe(0.25);
    expect(ofTick([{ t: 0, o: 3000, h: 3003, l: 3000, c: 3002 }], { ...OF_DEFAULTS, tickSize: 0.01 })).toBe(0.2);
    expect(ofTick([{ t: 0, o: 3000, h: 3003, l: 3000, c: 3002 }], { ...OF_DEFAULTS, tickSize: 0.01, autoScale: false })).toBe(0.01);
    expect(ofNiceStep(0.19)).toBe(0.2);
    expect(ofNiceStep(0.3)).toBe(0.5);
  });

  it('size: risk cash ÷ (points × $/point), capped', () => {
    expect(ofQty(OF_DEFAULTS, 4.5)).toBe(3);
    expect(ofQty({ ...OF_DEFAULTS, maxContracts: 2 }, 4.5)).toBe(2);
    expect(ofQty(OF_DEFAULTS, 40)).toBe(1);
  });

  it('volume zones: a bucket far above its neighbours is a ★ buyer zone, ranked 1', () => {
    const h = new Map<number, [number, number]>();
    for (let k = 7690; k <= 7730; k++) h.set(k, [8, 8]);
    // [hit the bid, lifted the offer]: buy volume (the default) is the offer side.
    h.set(7700, [8, 50]);
    h.set(7711, [8, 600]);
    const zs = detectZones(h, { ...OF_DEFAULTS, minRatio: 10, tickSize: 0.25 }, 1);
    const big = zs.find((z) => z.lo === 7711)!;
    expect(big.side).toBe(1);
    expect(big.rank).toBe(1);
    expect(big.star).toBe(true);
    expect(zs.find((z) => z.lo === 7700)!.star).toBe(false);
  });

  it('defaults are the parameters of the prompt', () => {
    const D = OF_DEFAULTS;
    expect(OF_LEVELS).toEqual([0, 0.382, 0.618, 1, 1.272, 1.618]);
    expect([D.source, D.buyerVol, D.bucketTicks, D.lookbackBars, D.strengthMult, D.neighbours, D.minRatio]).toEqual(['volume', 'aggressive', 4, 0, 5, 10, 10]);
    expect([D.orderType, D.limitTicks, D.stepGap, D.cancelTicks, D.maxBars, D.sides]).toEqual(['stop', 2, 2, 4, 30, 'both']);
    expect([D.useSession, D.tz, D.sessStart, D.sessEnd]).toEqual([true, 'America/New_York', '09:30', '11:30']);
    expect([D.slMode, D.tpMode, D.minRR, D.maxContracts, D.pointValue, D.commission, D.slipTicks]).toEqual(['fib0', 'hod', 2, 3, 50, 2.25, 1]);
  });

  it('no footprint: a closed-up candle is buy volume, a closed-down one sell volume (prompt §A)', () => {
    const bars: OfBar[] = [
      { t: ny(9, 30), o: 100, h: 101, l: 100, c: 101, v: 40 }, // up: 40 buy volume over 100–101
      { t: ny(9, 31), o: 105, h: 105, l: 104, c: 104, v: 40 }, // down: 40 sell volume over 104–105
    ];
    for (let k = 0; k < 30; k++) bars.push({ t: ny(9, 32 + k), o: 120 + k, h: 120.25 + k, l: 120 + k, c: 120 + k, v: 1 });
    const r = runOfFib(bars, { tickSize: 0.25, autoScale: false, strengthMult: 3, minRatio: 1 });
    expect(r.zones.some((z) => z.side === 1 && z.lo >= 100 && z.hi <= 102)).toBe(true);
    expect(r.zones.some((z) => z.side === -1 && z.lo >= 104 && z.hi <= 106)).toBe(true);
  });

  // ── Audit fixes ──
  it('auto scale leaves exchange ticks alone (NQ 1m, ES 5m)', () => {
    expect(ofTick([{ t: 0, o: 20000, h: 20010, l: 20000, c: 20005 }], OF_DEFAULTS)).toBe(0.25);
    expect(ofTick([{ t: 0, o: 7700, h: 7704.5, l: 7700, c: 7702 }], OF_DEFAULTS)).toBe(0.25);
  });

  it('short Fib is the exact mirror of the long at a half tick', () => {
    const L = ofFib(100, 100.25, 1, [0, 0.5, 1], 0.25);
    const S = ofFib(100, 100.25, -1, [0, 0.5, 1], 0.25);
    expect(L[1] - L[0]).toBe(S[0] - S[1]);
  });

  const filledOn = (fill: OfBar, p: Partial<OfParams>) => {
    const bars = morning();
    bars.push(bar(10, 20, 7715, 7715.5, 7712.5, 7713.5));
    bars.push(fill);
    return runOfFib(bars, { ...P, ...p }).setups[0];
  };
  it('fill candle: no stop-out at a stop loss the candle never traded', () => {
    // SL 40 ticks under the fill (7,704.25); the candle's low 7,708.50 is under the cancel line but above the SL.
    const s = filledOn(bar(10, 21, 7713.5, 7715, 7708.5, 7714.5), { slMode: 'ticks', slTicks: 40 });
    expect(s.entry).toBe(7714.25);
    expect(s.sl).toBe(7704.25);
    expect(s.state).toBe('filled');
  });
  it('fill candle: a low through the stop loss is taken as a stop-out (worst case)', () => {
    const s = filledOn(bar(10, 21, 7713.5, 7715, 7709.5, 7714.5), {});
    expect(s.state).toBe('closed');
    expect(s.why).toBe('stop');
    expect(s.exit).toBe(7709.75);
  });

  it('a session that wraps past midnight still takes the tap', () => {
    const bars = morning();
    bars.push(bar(10, 20, 7715, 7715.5, 7712.5, 7713.5));
    expect(runOfFib(bars, { ...P, sessStart: '18:00', sessEnd: '11:30' }).setups).toHaveLength(1);
  });

  it('scan on ES with tick 0 uses the contract tick (7,714.25, not 7,714.20)', () => {
    const bars = morning();
    bars.push(bar(10, 20, 7715, 7715.5, 7712.5, 7713.5));
    const h = ofFibScanBars(
      bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c })),
      { ...P, tickSize: 0 },
      'ESZ6',
    );
    expect(h.stage).toContain('buy stop 7714.25 (1.618)');
  });

  it('histogram buckets leave exactly when their candles roll out of the lookback', () => {
    // Fractional volumes that would leave floating-point residue; lookback 2 rolls the first candles out.
    const bars: OfBar[] = [0, 1, 2, 3].map((k) => ({ t: ny(9, 30 + k), o: 100 + k * 10, h: 100.75 + k * 10, l: 100 + k * 10, c: 100.5 + k * 10, v: 0.1 + 0.2 }));
    const r = runOfFib(bars, { lookbackBars: 2, tickSize: 0.25, autoScale: false, source: 'volume' });
    expect(r.zones.every((z) => z.lo >= 120)).toBe(true);
  });
});
