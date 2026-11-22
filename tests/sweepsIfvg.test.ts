import { describe, expect, it } from 'vitest';
import type { AlcBar } from '../src/indicators/alchemist';
import { fvgPasses, inferTick, inNyRth, ptsPct, runSweepsIfvg, sweepsIfvgAlertJson, tickDecimals } from '../src/indicators/sweepsIfvg';
import { sweepsScanBars, sweepsStageAlerts } from '../src/indicators/sweepsIfvgScan';
import { msnrConfluenceOf, msnrDecision, runSweepsIfvgMsnr } from '../src/indicators/sweepsIfvgMsnr';
import { SWEEPS_IFVG_DEFAULTS } from '../src/indicators/sweepsIfvg';
import type { MsnrLevel, MsnrType } from '../src/indicators/msnr';

const S30 = 30_000;
type Row = [number, number, number, number];
const mk = (rows: Row[]): AlcBar[] => rows.map(([o, h, l, c], i) => ({ t: i * S30, o, h, l, c }));
/** Price mirror around 100 (highs ↔ lows): turns every bearish shape into its bullish twin. */
const mirror = (rows: Row[]): Row[] => rows.map(([o, h, l, c]) => [200 - o, 200 - l, 200 - h, 200 - c]);

// Swing high 110 at bar 3 (Swings = 2, confirmed on bar 5); a bullish FVG 104–106 (origin bar 1) on the way up.
const UP: Row[] = [
  [100, 101, 99, 100],
  [100, 104, 100, 104],
  [104, 108, 103, 107],
  [107, 110, 106, 109],
  [109, 109, 105, 106],
  [106, 108, 104.5, 105],
];
// Bar 6 wicks to 111 and closes back below 110 (bearish sweep); bar 7 closes below the FVG (bearish IFVG); bar 8
// retraces into it (sell 104); bars 9–10 fall to the 2R target 90 (stop 111, risk 7).
const SHORT: Row[] = [...UP, [105, 111, 104.5, 107], [107, 107, 102, 103], [103, 104.5, 102.5, 103.5], [103, 103.5, 95, 96], [96, 97, 89, 90]];
const P = { swings: 2, filter: 'off' as const, slTicks: 0, target: 'rr' as const, rr: 2 };

describe('Liquidity sweeps', () => {
  it('Only Wicks: a wick above the swing high with a close below is one bearish sweep; a close above is none', () => {
    const a = runSweepsIfvg(mk([...UP, [105, 112, 104.5, 108]]), { swings: 2, filter: 'off' });
    const bear = a.sweeps.filter((s) => s.dir === -1);
    expect(bear).toHaveLength(1);
    expect(bear[0]).toMatchObject({ i: 6, level: 110, levelI: 3, extreme: 112, mode: 'wick' });
    expect(a.levels.find((l) => l.kind === 'high' && l.i === 3)).toMatchObject({ iConf: 5, iEnd: 6, end: 'sweep' });
    const b = runSweepsIfvg(mk([...UP, [105, 112, 104.5, 111]]), { swings: 2, filter: 'off' });
    expect(b.sweeps.filter((s) => s.dir === -1)).toHaveLength(0);
    expect(b.levels.find((l) => l.kind === 'high' && l.i === 3)?.end).toBe('break');
  });

  it('Outbreaks & Retest: a close above, then a wick back below that closes above, is a bullish sweep', () => {
    const rows: Row[] = [...UP, [106, 112, 105, 111], [111, 112, 109, 111.5]];
    const r = runSweepsIfvg(mk(rows), { swings: 2, filter: 'off', sweepMode: 'retest' });
    expect(r.sweeps).toHaveLength(1);
    expect(r.sweeps[0]).toMatchObject({ dir: 1, i: 7, level: 110, extreme: 109, mode: 'retest' });
    expect(runSweepsIfvg(mk(rows), { swings: 2, filter: 'off', sweepMode: 'wicks' }).sweeps.filter((s) => s.level === 110)).toHaveLength(0);
    // 'both' catches the wick sweep too.
    expect(runSweepsIfvg(mk([...UP, [105, 112, 104.5, 108]]), { swings: 2, filter: 'off', sweepMode: 'both' }).sweeps.some((s) => s.mode === 'wick')).toBe(true);
  });

  it('a pivot is not used before its confirmation bar', () => {
    // The same wick on bar 4 (before the swing high at 3 is confirmed on bar 5) is not a sweep.
    const rows: Row[] = [UP[0], UP[1], UP[2], UP[3], [109, 111, 105, 106]];
    expect(runSweepsIfvg(mk(rows), { swings: 2, filter: 'off' }).sweeps).toHaveLength(0);
  });
});

describe('FVG volatility filter', () => {
  it('an 8-point gap with ATR 10: kept at 0.5 × ATR, filtered at 1.0 × ATR', () => {
    const base = { filter: 'atr' as const, pctMin: 0, stdevMult: 0 };
    expect(fvgPasses(8, { ...base, volMult: 0.5 }, { atr: 10 })).toBe(true);
    expect(fvgPasses(8, { ...base, volMult: 1 }, { atr: 10 })).toBe(false);
    expect(fvgPasses(8, { ...base, filter: 'pct', volMult: 0, pctMin: 0.025 }, { price: 27_000 })).toBe(true); // 0.0296 %
    expect(fvgPasses(8, { ...base, filter: 'stdev', volMult: 0, stdevMult: 1 }, { stdev: 9 })).toBe(false);
    expect(fvgPasses(0, { ...base, filter: 'off', volMult: 0 }, {})).toBe(false);
  });

  it('the engine drops small gaps and counts them', () => {
    const loose = runSweepsIfvg(mk(SHORT), { ...P, filter: 'off' });
    const strict = runSweepsIfvg(mk(SHORT), { ...P, filter: 'pct', pctMin: 50 });
    expect(loose.fvgs.length).toBeGreaterThan(0);
    expect(strict.fvgs).toHaveLength(0);
    expect(strict.stats.filtered).toBe(loose.fvgs.length);
  });
});

describe('Inverse FVGs', () => {
  it('a bullish FVG closed below becomes a bearish IFVG drawn from the original gap', () => {
    const r = runSweepsIfvg(mk(SHORT), P);
    const g = r.fvgs.find((f) => f.iOrigin === 1)!;
    expect(g).toMatchObject({ dir: 1, i: 3, top: 106, bottom: 104, state: 'inverted', iState: 7 });
    const f = r.ifvgs.find((x) => x.iInv === 7)!;
    expect(f.dir).toBe(-1);
    // The box's left edge is the original FVG's first bar, with the original range.
    expect(f).toMatchObject({ iOrigin: 1, iFvg: 3, top: 106, bottom: 104 });
  });

  it('a gap fully filled by a wick before any close through it does not invert (unless allowed)', () => {
    // Bar 6 wicks down to 103.5 (through the 104 bottom) and closes back inside; bar 7 then closes below.
    const rows: Row[] = [...UP, [105, 106, 103.5, 105], [105, 105, 101, 102]];
    expect(runSweepsIfvg(mk(rows), { swings: 2, filter: 'off' }).ifvgs.some((x) => x.iOrigin === 1)).toBe(false);
    expect(runSweepsIfvg(mk(rows), { swings: 2, filter: 'off', allowFilled: true }).ifvgs.some((x) => x.iOrigin === 1 && x.iInv === 7)).toBe(true);
  });

  it('nothing repaints: a prefix gives the same sweeps and inversions as the full run', () => {
    const full = runSweepsIfvg(mk(SHORT), P);
    for (let k = 6; k <= SHORT.length; k++) {
      const pre = runSweepsIfvg(mk(SHORT.slice(0, k)), P);
      expect(pre.sweeps.map((s) => [s.dir, s.i, s.level, s.extreme])).toEqual(full.sweeps.filter((s) => s.i < k).map((s) => [s.dir, s.i, s.level, s.extreme]));
      expect(pre.ifvgs.map((f) => [f.dir, f.iOrigin, f.iInv])).toEqual(full.ifvgs.filter((f) => f.iInv < k).map((f) => [f.dir, f.iOrigin, f.iInv]));
    }
  });
});

describe('Sweep → IFVG signals', () => {
  it('short: bearish sweep, bearish IFVG, sell at the IFVG bottom, SL above the sweep high, TP 2R', () => {
    const r = runSweepsIfvg(mk(SHORT), P);
    expect(r.signals).toHaveLength(1);
    const s = r.signals[0];
    expect(s).toMatchObject({ dir: -1, i: 7, entry: 104, stop: 111, target: 90, targetKind: 'rr', iFill: 8, status: 'win', iExit: 10 });
    expect(s.rr).toBeCloseTo(2, 9);
    expect(s.r).toBeCloseTo(2, 9);
    expect(s.sweep.i).toBe(6);
    expect(r.stats.bear).toMatchObject({ trades: 1, wins: 1 });
  });

  it('long: the mirror (bullish sweep, bullish IFVG, buy at its top)', () => {
    const r = runSweepsIfvg(mk(mirror(SHORT)), P);
    expect(r.signals).toHaveLength(1);
    expect(r.signals[0]).toMatchObject({ dir: 1, entry: 96, stop: 89, target: 110, status: 'win' });
    expect(r.signals[0].ifvg).toMatchObject({ dir: 1, iOrigin: 1, top: 96, bottom: 94 });
  });

  it('entry at the 50 %, the stop buffer in ticks and a swing target', () => {
    const mid = runSweepsIfvg(mk(SHORT), { ...P, entry: 'mid', slTicks: 2, tick: 0.25 }).signals[0];
    expect(mid.entry).toBe(105);
    expect(mid.stop).toBe(111.5);
    // Never retraced to 105, and price reached the 92 target first → cancelled.
    expect(mid.target).toBe(92);
    expect(mid.status).toBe('cancelled');
    // No confirmed swing low below the entry → the swing target falls back to R.
    expect(runSweepsIfvg(mk(SHORT), { ...P, target: 'swing' }).signals[0].targetKind).toBe('rr');
  });

  it('a bar touching the entry and the stop is a loss; no sweep in the look-back means no signal', () => {
    const rows: Row[] = [...SHORT.slice(0, 8), [103, 112, 102.5, 110]];
    const s = runSweepsIfvg(mk(rows), P).signals[0];
    expect(s).toMatchObject({ status: 'loss', iFill: 8, iExit: 8 });
    expect(s.r).toBeCloseTo(-1, 9);
    expect(runSweepsIfvg(mk(SHORT), { ...P, sweepLookback: 0 }).signals).toHaveLength(0);
    expect(runSweepsIfvg(mk(SHORT), { ...P, signals: false }).signals).toHaveLength(0);
  });

  it('a stop closer than minRiskAtr × ATR is skipped (no fake 600R setups)', () => {
    expect(runSweepsIfvg(mk(SHORT), { ...P, atrLen: 2, minRiskAtr: 10 }).signals[0].status).toBe('skipped');
    expect(runSweepsIfvg(mk(SHORT), { ...P, atrLen: 2, minRiskAtr: 0.5 }).signals[0].status).toBe('win');
  });

  it('the scan row goes armed → pending → open → done, with alerts on the changes', () => {
    const seen = new Map<string, string>();
    const stages = [7, 8, 9, 11].map((k) => sweepsScanBars(mk(SHORT.slice(0, k)), P));
    expect(stages.map((h) => h.stage)).toEqual(['armed', 'pending', 'open', 'done']);
    expect(stages[1].distTicks).toBeCloseTo(1 / 0.5, 9);
    expect(sweepsStageAlerts(seen, [{ symbol: 'NQ', hit: stages[0] }])).toHaveLength(0);
    expect(sweepsStageAlerts(seen, [{ symbol: 'NQ', hit: stages[1] }])).toHaveLength(1);
    expect(sweepsStageAlerts(seen, [{ symbol: 'NQ', hit: stages[2] }], true)).toHaveLength(1);
    expect(sweepsStageAlerts(seen, [{ symbol: 'NQ', hit: stages[2] }])).toHaveLength(0);
  });
});

describe('helpers', () => {
  it('NY RTH, tick inference, points-and-% labels and the alert JSON', () => {
    expect(inNyRth(Date.UTC(2026, 10, 20, 15, 0))).toBe(true); // 10:00 EST
    expect(inNyRth(Date.UTC(2026, 10, 20, 14, 29))).toBe(false); // 09:29
    expect(inNyRth(Date.UTC(2026, 10, 20, 21, 0))).toBe(false); // 16:00
    expect(inferTick(mk([[27000, 27000.25, 26999.5, 27000.75]]))).toBe(0.25);
    expect(tickDecimals(0.25)).toBe(2);
    expect(tickDecimals(1)).toBe(0);
    expect(ptsPct(22, 24247.75)).toBe('22.00 (0.091%)');
    const r = runSweepsIfvg(mk(SHORT), P);
    const j = JSON.parse(sweepsIfvgAlertJson('BEAR_IFVG', { ifvg: r.ifvgs[0] }, 0.25, 'NQ1!', '30s', (i) => i * S30));
    expect(j).toEqual({ event: 'BEAR_IFVG', top: 106, bottom: 104, origin_bar: S30, ticker: 'NQ1!', tf: '30s' });
    const k = JSON.parse(sweepsIfvgAlertJson('SHORT_SIGNAL', { signal: r.signals[0] }, 0.25, 'NQ1!', '30s'));
    expect(k).toMatchObject({ event: 'SHORT_SIGNAL', dir: 'SELL', entry: 104, sl: 111, tp: 90, rr: 2 });
  });
});

describe('MSNR filters', () => {
  const lvl = (type: MsnrType, side: 1 | -1, price: number, iAct: number, extra: Partial<MsnrLevel> = {}): MsnrLevel => ({ type, side, price, i0: 0, iAct, state: 'fresh', touches: [], signals: [], ...extra });
  const atr = new Array(20).fill(4); // tol 0.25 × 4 = 1

  it('finds the same-side levels on the IFVG box and on the swept swing, only while active', () => {
    const s = runSweepsIfvg(mk(SHORT), P).signals[0]; // short, IFVG 104–106 on bar 7, swept 110 on bar 6
    const levels = [
      lvl('SBR', -1, 105, 3), // inside the box, resistance → on
      lvl('OCL', -1, 103.2, 3), // 0.8 below the box: within tol → on
      lvl('RBS', 1, 105, 3), // support: wrong side for a short
      lvl('A', -1, 110.5, 4), // the swept swing (within tol on bar 6)
      lvl('QML', -1, 105, 8), // activates after the signal → ignored
      lvl('TL', -1, 105, 2, { iBroken: 5 }), // broken before → ignored
    ];
    const c = msnrConfluenceOf(levels, atr, s, 0.25);
    expect(c.on.sort()).toEqual(['OCL', 'SBR']);
    expect(c.swept).toEqual(['A']);
  });

  it('filter and veto decisions per side', () => {
    const P0 = { ...SWEEPS_IFVG_DEFAULTS, msnrRequire: true, msnrVeto: true };
    expect(msnrDecision(-1, { on: ['SBR'], swept: [] }, P0)).toBe(true);
    expect(msnrDecision(-1, { on: ['RBS'], swept: [] }, P0)).toBe(false); // not a short type
    expect(msnrDecision(1, { on: ['OCL'], swept: ['RBS'] }, P0)).toBe(false); // vetoed long
    expect(msnrDecision(1, { on: ['OCL'], swept: ['V'] }, P0)).toBe(true);
    expect(msnrDecision(1, { on: [], swept: [] }, { ...P0, msnrRequire: false })).toBe(true);
  });

  it('a rejecting gate skips the signal (reason msnr) and the stats count it', () => {
    const r = runSweepsIfvg(mk(SHORT), P, { gate: () => ({ ok: false, on: [], swept: ['RBS'] }) });
    expect(r.signals[0]).toMatchObject({ status: 'skipped', skipReason: 'msnr', msnr: { on: [], swept: ['RBS'] } });
    expect(r.stats.skippedMsnr).toBe(1);
    expect(r.stats.trades).toBe(0);
    const ok = runSweepsIfvg(mk(SHORT), P, { gate: () => ({ ok: true, on: ['SBR'], swept: [] }) });
    expect(ok.signals[0]).toMatchObject({ status: 'win', msnr: { on: ['SBR'] } });
  });

  it('runSweepsIfvgMsnr: off = the plain engine; require with no MSNR level on these bars skips everything', () => {
    expect(runSweepsIfvgMsnr(mk(SHORT), P).signals[0].status).toBe('win');
    const f = runSweepsIfvgMsnr(mk(SHORT), { ...P, msnrRequire: true });
    expect(f.signals[0].skipReason).toBe('msnr');
  });
});
