import { describe, expect, it } from 'vitest';
import { strategyOfText } from '../src/notify/rules';
import { RS_DEFAULTS, rsStats, runReopenScalp, type RsBar } from '../src/indicators/reopenScalp';
import { reopenScalpScanBars } from '../src/indicators/reopenScalpScan';
import { loadReopenScalpUi, RS_CLAIM, rsSessionUsd } from '../src/ui/reopenScalpMount';

const SEC = 1000;
/** 18:00 New York in January = 23:00 UTC. */
const OPEN = Date.UTC(2026, 0, 13, 23, 0, 0);
/** Two 1-second candles before the 17:00 break, then 1-second candles from the reopen with these closes (from 2000). */
function day(closes: number[], opts: { noBreak?: boolean; ms?: number } = {}): RsBar[] {
  const ms = opts.ms ?? SEC;
  const out: RsBar[] = [];
  const pre = opts.noBreak ? OPEN - 2 * ms : OPEN - 3600 * SEC - 2 * SEC;
  out.push({ t: pre, o: 2000, h: 2000, l: 2000, c: 2000 }, { t: pre + (opts.noBreak ? ms : SEC), o: 2000, h: 2000, l: 2000, c: 2000 });
  let prev = 2000;
  closes.forEach((c, k) => {
    out.push({ t: OPEN + k * ms, o: prev, h: Math.max(prev, c), l: Math.min(prev, c), c });
    prev = c;
  });
  return out;
}

describe('Reopen Scalp engine', () => {
  it('winning route: tick travel up → long, add 20 ticks higher, exit all on 25 ticks back from the best', () => {
    const r = runReopenScalp(day([2000.5, 2001.2, 2002.1, 2003, 2004.2, 2006, 2008, 2007, 2005.4, 2010]));
    expect(r.sessions).toHaveLength(1);
    const s = r.sessions[0];
    expect(s.ref).toBe(2000);
    expect(s.legs).toHaveLength(1);
    const l = s.legs[0];
    expect(l.dir).toBe(1);
    expect(l.fills.map((f) => f.px)).toEqual([expect.closeTo(2002, 6), expect.closeTo(2004, 6)]);
    expect(l.why).toBe('trail');
    expect(l.exit).toBeCloseTo(2005.5, 6);
    expect(s.pnl).toBeCloseTo(3.5 + 1.5, 6);
    expect(s.end).toBe('win');
  });

  it('reversal route: cut at 15 ticks, flip short at the same price, add, exit on the give-back', () => {
    const s = runReopenScalp(day([2001, 2002.1, 2001.2, 2000.4, 1999, 1997, 1995, 1998])).sessions[0];
    expect(s.legs.map((l) => [l.dir, l.why])).toEqual([
      [1, 'cut'],
      [-1, 'trail'],
    ]);
    expect(s.legs[0].pnl).toBeCloseTo(-1.5, 6);
    expect(s.legs[1].fills.map((f) => f.px)).toEqual([expect.closeTo(2000.5, 6), expect.closeTo(1998.5, 6)]);
    expect(s.legs[1].exit).toBeCloseTo(1997.5, 6);
    expect(s.pnl).toBeCloseTo(-1.5 + 4, 6);
    const st = rsStats([s]);
    expect(st).toMatchObject({ traded: 1, winSessions: 1, orders: 2, winOrders: 1 });
  });

  it('a second failure ends the day', () => {
    const s = runReopenScalp(day([2001, 2002.1, 2000.4, 2001, 2002.1, 2005, 2010, 2000])).sessions[0];
    expect(s.legs).toHaveLength(2);
    expect(s.legs.every((l) => l.why === 'cut')).toBe(true);
    expect(s.pnl).toBeCloseTo(-3, 6);
    expect(s.end).toBe('loss');
  });

  it('exits after the longest hold (74 s)', () => {
    const ramp = [2001, 2002.1, ...Array.from({ length: 100 }, (_, k) => 2002.1 + 0.015 * (k + 1))];
    const l = runReopenScalp(day(ramp)).sessions[0].legs[0];
    expect(l.why).toBe('time');
    expect(((l.tExit ?? 0) - l.fills[0].t) / SEC).toBe(74);
  });

  it('needs the break before the reopen (unless switched off); no travel = no trade', () => {
    const cont = day([2000.5, 2003], { noBreak: true });
    expect(runReopenScalp(cont).sessions).toHaveLength(0);
    expect(runReopenScalp(cont, { needBreak: false }).sessions).toHaveLength(1);
    const quiet = runReopenScalp(day(Array.from({ length: 150 }, (_, k) => 2000 + (k % 2) * 0.5)));
    expect(quiet.sessions[0]).toMatchObject({ end: 'no move', legs: [] });
    expect(rsStats(quiet.sessions)).toMatchObject({ sessions: 1, traded: 0 });
  });

  it('1-minute candles: walks open → nearer extreme → other extreme → close', () => {
    const bars = day([], { ms: 60 * SEC });
    bars.push({ t: OPEN, o: 2000, h: 2010, l: 1999, c: 2008 }, { t: OPEN + 60 * SEC, o: 2008, h: 2009, l: 2005, c: 2006 });
    const l = runReopenScalp(bars).sessions[0].legs[0];
    expect(l.dir).toBe(1);
    expect(l.fills).toHaveLength(2);
    expect(l.exit).toBeCloseTo(2007.5, 6);
    expect(l.iExit).toBe(bars.length - 1);
  });

  it('$ per session after costs', () => {
    const s = runReopenScalp(day([2000.5, 2001.2, 2002.1, 2003, 2004.2, 2006, 2008, 2007, 2005.4])).sessions[0];
    expect(rsSessionUsd(s, { pointValue: 10, contracts: 2, costPerFill: 1.5 })).toBeCloseTo(5 * 10 * 2 - 2 * 1.5 * 2, 6);
  });
});

describe('Reopen Scalp scan + settings', () => {
  it('setup before the reopen → armed in the window → triggered', () => {
    const pre = day([]).slice(0, 2);
    expect(reopenScalpScanBars(pre)).toMatchObject({ rank: 5 });
    expect(reopenScalpScanBars(pre).stage).toMatch(/^setup · reopen at 18:00 in 61 min/);
    expect(reopenScalpScanBars(day([2000.5, 2000.2]))).toMatchObject({ rank: 6, stage: 'armed · reopen, waiting for 20 ticks of travel' });
    expect(reopenScalpScanBars(day([2001, 2002.1, 2002.6]))).toMatchObject({ rank: 7, stage: 'triggered · in trade', dir: 1 });
  });
  it('counts its alerts as Reopen Scalp', () => {
    expect(strategyOfText('Reopen Scalp scan · MGC 1m · LONG triggered · in trade')).toBe('Reopen Scalp');
    expect(strategyOfText('Reopen Scalp · MGC · BUY @ 2002 · SL 2000.5')).toBe('Reopen Scalp');
  });
  it('loads the defaults', () => {
    expect(loadReopenScalpUi().p).toEqual(RS_DEFAULTS);
    expect(RS_DEFAULTS).toMatchObject({ tz: 'America/New_York', openMin: 1080, maxHoldSec: 74, tickSize: 0.1 });
    expect(RS_CLAIM.sessions).toMatchObject({ win: 15, loss: 7 });
  });
});
