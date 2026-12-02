import { describe, expect, it } from 'vitest';
import { strategyOfText } from '../src/notify/rules';
import { szsScanBars } from '../src/indicators/szsScan';
import { bodyLevels, runSzsModel, structureTrend, SZS_DEFAULTS, type SzBar, type SzHtf } from '../src/indicators/szsModel';
import { loadSzsModelUi, SZS_CLAIM } from '../src/ui/szsModelMount';

const M = 60_000;
const D = 1440 * M;
/** UTC time on 14 Jan 2026 (NY = UTC−5: the 9:30 NYSE open is 14:30 UTC). */
const at = (h: number, m = 0) => Date.UTC(2026, 0, 14, h, m);
const filler = (t: number, p = 100): SzBar => ({ t, o: p, h: p + 0.3, l: p - 0.3, c: p });

type Row = [number, number, number, number];
/**
 * 15m bars 04:00–20:00 UTC (fillers: neither bullish nor bearish), with a range at 13:45–14:15 UTC
 * (bull 100 → 101, bear 101 → 100.4, bear 100.4 → 100.0; top 101, bottom 99.8), a breakout at 14:30 (9:30 NY,
 * 100.75 → 101.25, 0.56 tall = 47 % of the 1.2 range), `after` from 14:45, then fillers at `tail`.
 */
function session(after: Row[], breakout: Row = [100.75, 101.28, 100.72, 101.25], tail = 101.5): SzBar[] {
  const rows = new Map<number, Row>([
    [at(13, 45), [100, 101.1, 99.9, 101]],
    [at(14, 0), [101, 101.05, 100.3, 100.4]],
    [at(14, 15), [100.4, 100.5, 99.8, 100.0]],
    [at(14, 30), breakout],
  ]);
  after.forEach((r, k) => rows.set(at(14, 45) + k * 15 * M, r));
  const lastAfter = at(14, 45) + (after.length - 1) * 15 * M;
  const bars: SzBar[] = [];
  for (let t = at(4); t <= at(20); t += 15 * M) {
    const r = rows.get(t);
    bars.push(r ? { t, o: r[0], h: r[1], l: r[2], c: r[3] } : filler(t, t > lastAfter ? tail : 100));
  }
  return bars;
}
const DIP: Row = [101.25, 101.27, 101.0, 101.2]; // lower wick 0.2, stays under the 101.28 trigger, closes above 101
const FILL: Row = [101.2, 101.6, 101.15, 101.5]; // breaks 101.28
const TP: Row = [101.5, 101.9, 101.4, 101.8]; // 1:1 = 101.28 + 0.56 = 101.84
const bull = (t: number, o = 100, c = 100.5): SzBar => ({ t, o, h: Math.max(o, c) + 0.2, l: Math.min(o, c) - 0.2, c });
/** Previous days / 4H candles: both bullish (or both bearish). */
const daily = (dir: 1 | -1): SzBar[] => [Date.UTC(2026, 0, 12), Date.UTC(2026, 0, 13)].map((t) => (dir === 1 ? bull(t) : bull(t, 100.5, 100)));
const h4 = (dir: 1 | -1): SzBar[] => [at(4), at(8)].map((t) => (dir === 1 ? bull(t) : bull(t, 100.5, 100)));
const ONLY_NY = { windows: SZS_DEFAULTS.windows.map((w) => ({ ...w, on: w.name === 'NYSE' })) };
const neg = (b: SzBar): SzBar => ({ t: b.t, o: 200 - b.o, h: 200 - b.l, l: 200 - b.h, c: 200 - b.c });

describe('SZS Model — Story · Zone · Strat', () => {
  it('bullish daily + 4H → range → strong close above → dip → buy stop at the breakout high → 1:1', () => {
    const r = runSzsModel(session([DIP, FILL, TP]), ONLY_NY, { daily: daily(1), h4: h4(1) });
    expect(r.trades).toHaveLength(1);
    const t = r.trades[0];
    expect(t.dir).toBe(1);
    expect(t.window).toBe('NYSE');
    expect(t.rangeTop).toBeCloseTo(101);
    expect(t.rangeBot).toBeCloseTo(99.8);
    expect(t.entry).toBeCloseTo(101.28);
    expect(t.stop0).toBeCloseTo(100.72);
    expect(t.target).toBeCloseTo(101.84);
    expect(t.status).toBe('win');
    expect(t.r).toBeCloseTo(1);
  });

  it('mirrors for shorts (bearish daily + 4H, negated prices)', () => {
    const bars = session([DIP, FILL, TP]).map(neg);
    const r = runSzsModel(bars, ONLY_NY, { daily: daily(-1), h4: h4(-1) });
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0].dir).toBe(-1);
    expect(r.trades[0].entry).toBeCloseTo(200 - 101.28);
    expect(r.trades[0].stop0).toBeCloseTo(200 - 100.72);
    expect(r.trades[0].status).toBe('win');
  });

  it('trades only with the bias: bearish daily + 4H → no long', () => {
    const r = runSzsModel(session([DIP, FILL, TP]), ONLY_NY, { daily: daily(-1), h4: h4(-1) });
    expect(r.trades.filter((t) => t.dir === 1)).toHaveLength(0);
    expect(r.bias.kind).toBe('bear');
  });

  it('mixed bias: the story (structure) decides, or the session is skipped', () => {
    const r = runSzsModel(session([DIP, FILL, TP]), { ...ONLY_NY, mixed: 'skip' }, { daily: daily(1), h4: h4(-1) });
    expect(r.trades).toHaveLength(0);
    // Weekly higher highs + higher lows → the mixed session trades long.
    const wk: SzBar[] = [90, 92, 91, 95, 94, 98, 97, 99].map((p, k) => ({ t: Date.UTC(2025, 10, 3) + k * 7 * D, o: p, h: p + 1, l: p - 1, c: p + 0.5 }));
    const r2 = runSzsModel(session([DIP, FILL, TP]), ONLY_NY, { daily: daily(1), h4: h4(-1), weekly: wk });
    expect(r2.trades).toHaveLength(1);
    expect(r2.trades[0].bias).toMatch(/weekly structure up/);
  });

  it('a close back inside the range before the fill cancels the breakout', () => {
    const r = runSzsModel(session([[101.25, 101.27, 100.5, 100.8], FILL, TP]), ONLY_NY, { daily: daily(1), h4: h4(1) });
    expect(r.trades).toHaveLength(0);
    expect(r.setups.some((s) => s.status === 'invalid')).toBe(true);
  });

  it('a break of the high with no dip first ("nipple" wick) is skipped', () => {
    const r = runSzsModel(session([[101.25, 101.4, 101.24, 101.35], TP]), ONLY_NY, { daily: daily(1), h4: h4(1) });
    expect(r.trades).toHaveLength(0);
    expect(r.setups.some((s) => s.status === 'nipple')).toBe(true);
  });

  it('a breakout candle bigger than 50 % of the range is skipped', () => {
    const big: Row = [100.5, 101.6, 100.5, 101.5];
    const r = runSzsModel(session([DIP, FILL, TP], big), ONLY_NY, { daily: daily(1), h4: h4(1) });
    expect(r.trades).toHaveLength(0);
    expect(r.setups.find((s) => s.status === 'skip')?.why).toMatch(/too big/);
    expect(runSzsModel(session([[101.55, 101.58, 101.2, 101.5], [101.5, 101.8, 101.45, 101.7], TP], big), { ...ONLY_NY, maxBreakRange: 0 }, { daily: daily(1), h4: h4(1) }).trades).toHaveLength(1);
  });

  it('no buys at an unbroken daily resistance (until a daily close above it)', () => {
    // 11 Jan bull → 12 Jan bear: daily resistance at 101.3, still unbroken; 13 Jan closes bullish (bias stays bullish).
    const dd: SzBar[] = [
      { t: Date.UTC(2026, 0, 11), o: 99, h: 101.5, l: 98.8, c: 101.3 },
      { t: Date.UTC(2026, 0, 12), o: 101.3, h: 101.4, l: 99.8, c: 100 },
      { t: Date.UTC(2026, 0, 13), o: 100, h: 100.4, l: 99.7, c: 100.2 },
    ];
    const r = runSzsModel(session([DIP, FILL, TP]), ONLY_NY, { daily: dd, h4: h4(1) });
    expect(r.trades).toHaveLength(0);
    expect(r.setups.find((s) => s.status === 'skip')?.why).toMatch(/daily resistance/);
    expect(runSzsModel(session([DIP, FILL, TP]), { ...ONLY_NY, zoneFilter: false }, { daily: dd, h4: h4(1) }).trades).toHaveLength(1);
  });

  it('outside the session windows nothing is taken', () => {
    const r = runSzsModel(session([DIP, FILL, TP]), { windows: SZS_DEFAULTS.windows.map((w) => ({ ...w, on: w.name === 'London' })) }, { daily: daily(1), h4: h4(1) });
    expect(r.setups).toHaveLength(0);
  });

  it('no look-ahead: waiting after the breakout, open after the fill, the same trade on the full history', () => {
    const bars = session([DIP, FILL, TP]);
    const ib = bars.findIndex((b) => b.t === at(14, 30));
    const opts = { daily: daily(1), h4: h4(1) };
    expect(runSzsModel(bars.slice(0, ib), ONLY_NY, opts).setups).toHaveLength(0);
    expect(runSzsModel(bars.slice(0, ib + 1), ONLY_NY, opts).setups[0].status).toBe('waiting');
    expect(runSzsModel(bars.slice(0, ib + 2), ONLY_NY, opts).setups[0].status).toBe('waiting');
    const open = runSzsModel(bars.slice(0, ib + 3), ONLY_NY, opts).trades[0];
    expect(open.status).toBe('open');
    expect(open.iFill).toBe(ib + 2);
    expect(runSzsModel(bars, ONLY_NY, opts).trades[0].iFill).toBe(ib + 2);
  });

  it('body levels break on a close, not a wick; structure reads HH/HL', () => {
    const c: SzHtf[] = (
      [
        [100, 102, 99, 101.5],
        [101.5, 101.8, 100, 100.5], // resistance at 101.5
        [100.5, 102.5, 100.2, 101.2], // wick through, close below → still unbroken
        [101.2, 102, 101, 101.9], // close above → broken
      ] as Row[]
    ).map(([o, h, l, cl], k) => ({ t: k * D, o, h, l, c: cl, end: (k + 1) * D }));
    const res = bodyLevels(c, 1440).filter((l) => l.side === 1);
    expect(res[0].price).toBeCloseTo(101.5);
    expect(res[0].broke).toBe(4 * D);
    const up = [1, 3, 2, 5, 4, 7, 6].map((p, k) => ({ t: k, o: p, h: p + 1, l: p - 1, c: p }));
    expect(structureTrend(up)).toBe(1);
    expect(structureTrend(up.map((b) => ({ ...b, h: -b.l, l: -b.h })))).toBe(-1);
  });

  it('scan row: setup (stop waiting) then in trade, and its alerts count as SZS Model', () => {
    const bars = session([DIP, FILL, TP]);
    const ib = bars.findIndex((b) => b.t === at(14, 30));
    const ext = { daily: daily(1), h4: h4(1) };
    const p = { ...SZS_DEFAULTS, ...ONLY_NY };
    const w = szsScanBars(bars.slice(0, ib + 1), p, ext);
    expect(w.stage).toMatch(/^setup · buy stop/);
    expect(w.rank).toBe(5);
    expect(w.dir).toBe(1);
    expect(w.lines[0]).toMatch(/entry 101\.280 · SL 100\.720 · TP 101\.840/);
    const o = szsScanBars(bars.slice(0, ib + 3), p, ext);
    expect(o.stage).toBe('triggered · in trade');
    expect(o.rank).toBe(7);
    expect(o.key).not.toBe(w.key);
    expect(szsScanBars(bars.slice(0, ib + 4), p, ext).stage).toBe('TP hit');
    expect(strategyOfText('SZS scan · BTCUSDT 15m · LONG setup · buy stop …')).toBe('SZS Model');
    expect(strategyOfText('SZS Model · BTCUSDT · BUY @ 1 · SL 0 · TP 2')).toBe('SZS Model');
  });

  it('settings load with defaults and the claim is shown', () => {
    const ui = loadSzsModelUi();
    expect(ui.p.target).toBe('1r');
    expect(ui.p.windows.map((w) => w.name)).toEqual(['Asia', 'London', 'NYSE', 'Power hour']);
    expect(SZS_CLAIM).toMatch(/70/);
  });
});
