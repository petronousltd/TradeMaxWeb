import { describe, expect, it } from 'vitest';
import { strategyOfText } from '../src/notify/rules';
import { DV_DEFAULTS, dvPropSim, runDriftVwap, type DvBar } from '../src/indicators/driftVwap';
import { driftVwapScanBars } from '../src/indicators/driftVwapScan';
import { dolScanBars } from '../src/indicators/dolScan';
import { DV_CLAIM, loadDriftVwapUi } from '../src/ui/driftVwapMount';

const M = 60_000;
/** 2026-01-13 09:30 New York (EST, UTC−5). */
const OPEN = Date.UTC(2026, 0, 13, 14, 30);

/**
 * One RTH session of 5m bars: a steady climb of `step` a bar (green candles), with red candles at the given bar
 * indexes (bar k starts at 09:30 + 5k minutes).
 */
function session(step = 0.1, reds: number[] = [], n = 78, start = OPEN, base = 100): DvBar[] {
  const out: DvBar[] = [];
  let c = base;
  for (let k = 0; k < n; k++) {
    const o = c;
    const red = reds.includes(k);
    c = red ? o - step / 2 : o + step;
    out.push({ t: start + k * 5 * M, o, h: Math.max(o, c) + step / 4, l: Math.min(o, c) - step / 4, c, v: 1000 });
  }
  return out;
}
const mirror = (bars: DvBar[]): DvBar[] => bars.map((b) => ({ t: b.t, o: 200 - b.o, h: 200 - b.l, l: 200 - b.h, c: 200 - b.c, v: b.v }));

describe('Drift VWAP engine', () => {
  it('buys the first red candle of an up drift at the next open, after the first hour', () => {
    const bars = session(0.1, [15]);
    const r = runDriftVwap(bars, {});
    expect(r.trades.length).toBeGreaterThanOrEqual(1);
    const t = r.trades[0];
    expect(t).toMatchObject({ dir: 1, iSignal: 15, iEntry: 16, status: 'win' });
    expect(t.entry).toBeCloseTo(bars[16].o, 9);
    expect(t.stop).toBeCloseTo(t.entry * (1 - DV_DEFAULTS.stop / 100), 9);
    expect(t.target).toBeCloseTo(t.entry * (1 + DV_DEFAULTS.tpLong / 100), 9);
    expect(t.drift.dir).toBe(1);
  });

  it('mirrors for shorts (target uses the short distance)', () => {
    const r = runDriftVwap(mirror(session(0.1, [15])), {});
    const t = r.trades[0];
    expect(t).toMatchObject({ dir: -1, iSignal: 15, status: 'win' });
    expect(t.target).toBeCloseTo(t.entry * (1 - DV_DEFAULTS.tpShort / 100), 9);
  });

  it('takes no trade in the first hour', () => {
    expect(runDriftVwap(session(0.1, [6, 9]), {}).trades).toHaveLength(0);
  });

  it('needs a drift: a flat market gives no trade', () => {
    expect(runDriftVwap(session(0, [15, 20, 25]), {}).trades).toHaveLength(0);
  });

  it('only the first candle of a pullback (unless switched off)', () => {
    expect(runDriftVwap(session(0.1, [20, 21]), {}).trades.map((t) => t.iSignal)).toEqual([20]);
    expect(runDriftVwap(session(0.1, [20, 21]), { freshPullback: false }).trades.map((t) => t.iSignal)).toContain(20);
  });

  it('limits trades per day', () => {
    const reds = [15, 20, 25, 30, 35, 40, 45];
    expect(runDriftVwap(session(0.1, reds), {}).trades).toHaveLength(DV_DEFAULTS.maxTrades);
    expect(runDriftVwap(session(0.1, reds), { maxTrades: 2 }).trades).toHaveLength(2);
  });

  it('takes no new entry after 15:30 and is flat by 15:55', () => {
    // Red candle at 15:40 (bar 74): too late.
    expect(runDriftVwap(session(0.1, [74]), {}).trades).toHaveLength(0);
    // A trade that never reaches its target or stop is closed flat at 15:55.
    const r = runDriftVwap(session(0.1, [60]), { unit: 'points', stop: 50, tpLong: 50, tpShort: 50 });
    expect(r.trades[0]).toMatchObject({ status: 'flat' });
    expect(r.trades[0].iExit).toBeLessThanOrEqual(77);
  });

  it('has no look-ahead: a truncated history gives the same earlier trade', () => {
    const bars = session(0.1, [15, 40]);
    const full = runDriftVwap(bars, {});
    const part = runDriftVwap(bars.slice(0, 30), {});
    expect(part.trades[0]).toMatchObject({ iSignal: full.trades[0].iSignal, entry: full.trades[0].entry, stop: full.trades[0].stop, target: full.trades[0].target, status: full.trades[0].status });
    // The signal candle just closed → a pending market order.
    expect(runDriftVwap(bars.slice(0, 16), {}).trades[0]).toMatchObject({ status: 'pending', iSignal: 15 });
  });

  it('prop simulation: all winners pass, all losers fail', () => {
    const win = runDriftVwap(session(0.1, [15, 20, 25, 30]), { unit: 'points', stop: 1, tpLong: 0.05 });
    const o = { pointValue: 20000, contracts: 1, costPerTrade: 0, target: 3000, maxDd: 2000, maxDays: 20, sims: 200, seed: 1 };
    const w = dvPropSim(win.trades, win.days, o)!;
    expect(w.pass).toBe(1);
    expect(w.attempts[3]).toBe(1);
    const lose = win.trades.map((t) => ({ ...t, status: 'loss' as const, pnl: -1, r: -1 }));
    const l = dvPropSim(lose, win.days, o)!;
    expect(l.pass).toBe(0);
    expect(l.fail).toBe(1);
  });
});

describe('Drift VWAP scan + settings', () => {
  it('reports the signal, then the trade', () => {
    const bars = session(0.1, [15]);
    expect(driftVwapScanBars(bars.slice(0, 16))).toMatchObject({ stage: 'signal · market buy at the next open', rank: 6, dir: 1 });
    expect(driftVwapScanBars(bars.slice(0, 17)).rank).toBeGreaterThanOrEqual(4);
  });
  it('shows the drift setup while waiting for the pullback', () => {
    const h = driftVwapScanBars(session(0.1, []).slice(0, 20));
    expect(h).toMatchObject({ stage: 'setup · up drift · waiting for the first red candle', rank: 5, dir: 1 });
  });
  it('counts its alerts as Drift VWAP; DOL scan alerts as DOL Model', () => {
    expect(strategyOfText('Drift VWAP scan · NQ 5m · LONG signal · market buy at the next open')).toBe('Drift VWAP');
    expect(strategyOfText('Drift VWAP · NQ · BUY @ 1 · SL 0 · TP 2')).toBe('Drift VWAP');
    expect(strategyOfText('DOL scan · NQ 5m · LONG triggered · in trade')).toBe('DOL Model');
  });
  it('DOL scan runs on candles', () => {
    const h = dolScanBars(session(0.1, [15]));
    expect(typeof h.stage).toBe('string');
    expect(h.rank).toBeGreaterThanOrEqual(1);
  });
  it('loads the defaults', () => {
    expect(loadDriftVwapUi().p).toEqual(DV_DEFAULTS);
    expect(DV_CLAIM.pass1).toBe('49.8 %');
  });
});
