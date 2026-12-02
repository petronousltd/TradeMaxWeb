import { describe, expect, it } from 'vitest';
import { strategyOfText } from '../src/notify/rules';
import { SN_DEFAULTS, runStepNr4, snStats, type SnBar } from '../src/indicators/stepNr4';
import { stepNr4ScanBars } from '../src/indicators/stepNr4Scan';
import { loadStepNr4Ui, SN_CLAIM, SN_SIZING_DEFAULTS, snTradeUsd } from '../src/ui/stepNr4Mount';

const H = 3_600_000;
/** 00:00 New York on 13 Jan 2026 (05:00 UTC). */
const T0 = Date.UTC(2026, 0, 13, 5);
const bar = (k: number, mid: number, range: number, t0 = T0): SnBar => ({ t: t0 + k * H, o: mid, h: mid + range / 2, l: mid - range / 2, c: mid });
/** 20 warm-up candles alternating 10 / 12 points of range (never 3 shrinking in a row), ending on a 12, then 9, 7, 5:
 *  a compression of 4 (12 ≥ 9 ≥ 7 ≥ 5) closing on candle 22. Last candle 97.5 – 102.5. */
function base(t0 = T0): SnBar[] {
  const out: SnBar[] = [];
  for (let k = 0; k < 20; k++) out.push(bar(k, 100, k % 2 ? 12 : 10, t0));
  [9, 7, 5].forEach((r, j) => out.push(bar(20 + j, 100, r, t0)));
  return out;
}
const push = (bs: SnBar[], o: number, h: number, l: number, c: number) => bs.push({ t: bs[bs.length - 1].t + H, o, h, l, c });

describe('Step NR4 engine', () => {
  it('finds the step-by-step compression and arms a buy stop / sell stop a tick beyond the last candle', () => {
    const r = runStepNr4(base());
    expect(r.setups).toHaveLength(1);
    const s = r.setups[0];
    expect([s.iFirst, s.iLast]).toEqual([19, 22]);
    expect(s.ranges).toEqual([12, 9, 7, 5]);
    expect(r.now.setup).toBe(s);
    expect(r.now.buyStop).toBe(102.75);
    expect(r.now.sellStop).toBe(97.25);
    expect(r.trades).toHaveLength(0);
    expect(r.stage).toMatch(/waiting for a tick beyond/);
  });

  it('alternating ranges never make a setup; strict mode rejects equal ranges', () => {
    const flat = Array.from({ length: 30 }, (_, k) => bar(k, 100, k % 2 ? 12 : 10));
    expect(runStepNr4(flat).setups).toHaveLength(0);
    const eq = Array.from({ length: 6 }, (_, k) => bar(k, 100, 8));
    expect(runStepNr4(eq).setups.length).toBeGreaterThan(0);
    expect(runStepNr4(eq, { strict: true }).setups).toHaveLength(0);
  });

  it('long breakout: pieces at 1R and 3R, stop to break-even, the rest exits on the trail in profit', () => {
    const bs = base();
    push(bs, 100, 103.5, 99.5, 103); // triggers 102.75 (low first, then up)
    let r = runStepNr4(bs);
    const t0 = r.trades[0];
    expect(t0.dir).toBe(1);
    expect(t0.entry).toBe(102.75);
    const risk = t0.entry - t0.stop0;
    expect(risk).toBeGreaterThan(0);
    // Rally to 4R in small steps, then fall hard.
    let px = 103;
    while (px < t0.entry + 4 * risk) {
      push(bs, px, px + 3, px - 0.5, px + 2.5);
      px += 2.5;
    }
    push(bs, px, px + 0.5, px - 6 * risk, px - 6 * risk);
    r = runStepNr4(bs);
    const t = r.trades[0];
    expect(r.trades).toHaveLength(1);
    expect(t.pieces.map((p) => p.px)).toEqual([t.entry + risk, t.entry + 3 * risk]);
    expect(t.pieces.map((p) => p.pct)).toEqual([33, 33]);
    expect(t.status).toBe('trail');
    expect(t.exit!).toBeGreaterThan(t.entry);
    expect(t.r).toBeCloseTo(t.pnl / risk, 9);
    expect(t.r).toBeGreaterThan(1);
    expect(t.mfeR).toBeGreaterThanOrEqual(4);
    // The stop never loosened.
    for (let k = 1; k < t.stops.length; k++) expect(t.stops[k]).toBeGreaterThanOrEqual(t.stops[k - 1]);
  });

  it('short breakout that reverses: −1R at the first stop, and the long side never triggers (one and done)', () => {
    const bs = base();
    push(bs, 100, 100.5, 96, 96.5); // high first (nearer), then down through 97.25
    const t0 = runStepNr4(bs).trades[0];
    expect(t0.dir).toBe(-1);
    expect(t0.entry).toBe(97.25);
    push(bs, 97, t0.stop0 + 5, 96.8, t0.stop0 + 4); // through the stop and beyond the buy level
    push(bs, 110, 115, 108, 114);
    const r = runStepNr4(bs);
    expect(r.trades).toHaveLength(1);
    const t = r.trades[0];
    expect(t.status).toBe('stop');
    // The trail already tightened at the entry candle's close, so the loss is at most 1R.
    expect(t.exit).toBe(t.stops[0]);
    expect(t.r).toBeCloseTo((t.entry - t.stops[0]) / (t.stop0 - t.entry), 9);
    expect(t.r).toBeLessThan(0);
    expect(t.r).toBeGreaterThanOrEqual(-1);
    expect(r.setups[0].end).toBe('short');
  });

  it('a gap through the stop fills at the open, not the stop', () => {
    const bs = base();
    push(bs, 100, 103.5, 99.5, 103);
    const t0 = runStepNr4(bs).trades[0];
    const gap = t0.stop0 - 10;
    push(bs, gap, gap + 1, gap - 1, gap);
    const t = runStepNr4(bs).trades[0];
    expect(t.exit).toBe(gap);
    expect(t.r).toBeLessThan(-1);
  });

  it('one trade per day: a second compression the same New York day stays untraded', () => {
    // Start at 05:00 New York so the first trade and the second compression fall on the same day.
    const t0 = T0 - 19 * H;
    const bs = base(t0);
    push(bs, 100, 103.5, 99.5, 103);
    const first = runStepNr4(bs).trades[0];
    push(bs, 103, 103.5, first.stop0 - 1, first.stop0 - 1); // stopped out
    // A new compression: 12, 9, 7, 5 around 90, then a break up.
    for (const rg of [12, 9, 7, 5]) push(bs, 90, 90 + rg / 2, 90 - rg / 2, 90);
    push(bs, 90, 96, 89.9, 95);
    const r = runStepNr4(bs);
    expect(r.setups.length).toBeGreaterThanOrEqual(2);
    expect(r.setups[r.setups.length - 1].end).toBeUndefined();
    expect(r.trades).toHaveLength(1);
    expect(r.now.dayUsed).toBe(true);
    expect(runStepNr4(bs, { onePerDay: false }).trades).toHaveLength(2);
  });

  it('levels expire after expiryBars; a side switched off ends the setup without a trade', () => {
    const bs = base();
    for (const rg of [5.4, 5.2, 5.4, 5.2]) push(bs, 100, 100 + rg / 2, 100 - rg / 2, 100);
    const r = runStepNr4(bs, { expiryBars: 3 });
    expect(r.setups[0].end).toBe('expired');
    expect(r.now.setup).toBeUndefined();
    const s = base();
    push(s, 100, 100.5, 96, 96.5);
    const lo = runStepNr4(s, { sides: 'long' });
    expect(lo.trades).toHaveLength(0);
    expect(lo.setups[0].end).toBe('side off');
  });

  it('no look-ahead: trades on a prefix match the full run', () => {
    const bs = base();
    push(bs, 100, 103.5, 99.5, 103);
    for (let k = 0; k < 30; k++) push(bs, 103 + k, 105 + k + (k % 3), 102 + k - (k % 2), 104 + k);
    const full = runStepNr4(bs);
    const part = runStepNr4(bs.slice(0, 30));
    expect(part.trades[0].entry).toBe(full.trades[0].entry);
    expect(part.trades[0].stop0).toBe(full.trades[0].stop0);
    expect(part.trades[0].stops).toEqual(full.trades[0].stops.slice(0, part.trades[0].stops.length));
  });

  it('stats', () => {
    const bs = base();
    push(bs, 100, 100.5, 96, 96.5);
    const t0 = runStepNr4(bs).trades[0];
    push(bs, 97, t0.stop0 + 5, 96.8, t0.stop0 + 4);
    const t = runStepNr4(bs).trades[0];
    const s = snStats([t]);
    expect(s).toMatchObject({ trades: 1, winRate: 0 });
    expect(s.sumR).toBeCloseTo(t.r, 9);
    expect(s.maxDdR).toBeCloseTo(-t.r, 9);
  });
});

describe('Step NR4 scan, alerts and settings', () => {
  it('armed stage with both levels, then in trade', () => {
    const armed = stepNr4ScanBars(base().map((b) => ({ ...b })));
    expect(armed.rank).toBe(6);
    expect(armed.stage).toMatch(/^armed · compression of 4 · buy stop .* \/ sell stop /);
    const bs = base();
    push(bs, 100, 103.5, 99.5, 103);
    const tr = stepNr4ScanBars(bs);
    expect(tr.rank).toBe(7);
    expect(tr.dir).toBe(1);
    expect(tr.stage).toBe('triggered · in trade');
  });

  it('routes alerts and scan rows to the Step NR4 rules', () => {
    expect(strategyOfText('Step NR4 · ES · BUY @ 5000 · SL 4980')).toBe('Step NR4');
    expect(strategyOfText('Step NR4 scan · NQ 1h · armed · compression of 4')).toBe('Step NR4');
  });

  it('defaults, claims and $ sizing', () => {
    expect(loadStepNr4Ui().p).toEqual(SN_DEFAULTS);
    expect(SN_CLAIM.pf).toBe('6.84');
    const bs = base();
    push(bs, 100, 100.5, 96, 96.5);
    const t0 = runStepNr4(bs).trades[0];
    push(bs, 97, t0.stop0 + 5, 96.8, t0.stop0 + 4);
    const t = runStepNr4(bs).trades[0];
    const risk = t.stop0 - t.entry;
    const n = Math.max(1, Math.floor(500 / (risk * 2)));
    expect(snTradeUsd(t, SN_SIZING_DEFAULTS)).toBeCloseTo(t.pnl * 2 * n - 1.5 * n, 6);
  });
});
