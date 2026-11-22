import { describe, expect, it } from 'vitest';
import type { AlcBar } from '../src/indicators/alchemist';
import { ptsPct, runSweepsIfvg, SWEEPS_IFVG_DEFAULTS } from '../src/indicators/sweepsIfvg';
import { loadSweepsIfvgUi } from '../src/ui/sweepsIfvgMount';

// Audit of Pack 16 (Liquidity Sweeps + Inverse FVGs) against PROMPT_Sweeps_IFVG.md and the reference frames.
const S30 = 30_000;
type Row = [number, number, number, number];
const mk = (rows: Row[]): AlcBar[] => rows.map(([o, h, l, c], i) => ({ t: i * S30, o, h, l, c }));
const mirror = (rows: Row[]): Row[] => rows.map(([o, h, l, c]) => [200 - o, 200 - l, 200 - h, 200 - c]);

// Swing high 110 at bar 3 (Swings 2, confirmed on bar 5); a bullish FVG: bar 1 high 104 < bar 3 low 106 (origin bar 1).
const UP: Row[] = [
  [100, 101, 99, 100],
  [100, 104, 100, 104],
  [104, 108, 103, 107],
  [107, 110, 106, 109],
  [109, 109, 105, 106],
  [106, 108, 104.5, 105],
];
const SHORT: Row[] = [...UP, [105, 111, 104.5, 107], [107, 107, 102, 103], [103, 104.5, 102.5, 103.5], [103, 103.5, 95, 96], [96, 97, 88, 89]];
const P = { swings: 2, filter: 'off' as const, target: 'rr' as const, rr: 2, slTicks: 2, tick: 0.25, minRiskAtr: 0 };

describe('Pack 16 audit: defaults and colours', () => {
  it('engine defaults match the pack (Swings 5, Only Wicks, ATR 14 × 0.5, max bars 100, 20 levels, lookback 20, 2R, edge entry)', () => {
    expect(SWEEPS_IFVG_DEFAULTS).toMatchObject({ swings: 5, sweepMode: 'wicks', retestBars: 10, maxBars: 100, maxLevels: 20, filter: 'atr', atrLen: 14, volMult: 0.5, signals: true, sweepLookback: 20, entry: 'edge', rr: 2 });
  });
  it('UI colours: bullish sweep #ffeb3b, bearish sweep #9c27b0, bull IFVG #089981, bear IFVG #f23645, 10 IFVGs per side', () => {
    const ui = loadSweepsIfvgUi();
    expect(ui).toMatchObject({ bullColor: '#ffeb3b', bearColor: '#9c27b0', bullIfvgColor: '#089981', bearIfvgColor: '#f23645', maxIfvg: 10, ifvgEnd: 'dotted', showOrigin: true });
  });
});

describe('Pack 16 audit: Only Wicks', () => {
  it('a close exactly on the swing high is not a sweep (the pack needs close < swingHigh)', () => {
    const r = runSweepsIfvg(mk([...UP, [105, 112, 104.5, 110]]), { swings: 2, filter: 'off' });
    expect(r.sweeps).toHaveLength(0);
    expect(r.levels.find((l) => l.kind === 'high' && l.i === 3)?.iEnd).toBeUndefined();
  });
  it('the sweep box runs from the swept level to the wick high; the level stops at the sweep bar', () => {
    const r = runSweepsIfvg(mk(SHORT), P);
    expect(r.sweeps[0]).toMatchObject({ dir: -1, i: 6, level: 110, extreme: 111 });
    expect(r.levels.find((l) => l.kind === 'high' && l.price === 110)).toMatchObject({ iConf: 5, iEnd: 6, end: 'sweep' });
  });
});

describe('Pack 16 audit: IFVG and the short trade', () => {
  it('a bullish FVG closed below its bottom is a bearish IFVG drawn from the original gap', () => {
    const r = runSweepsIfvg(mk(SHORT), P);
    // Bars 0–2 (101–103) also gap; the 104–106 one is the gap that inverts first (bar 7 closes 103 < 104).
    expect(r.fvgs.find((g) => g.iOrigin === 1)).toMatchObject({ dir: 1, iOrigin: 1, i: 3, top: 106, bottom: 104 });
    expect(r.ifvgs[0]).toMatchObject({ dir: -1, iOrigin: 1, top: 106, bottom: 104, iInv: 7 });
  });
  it('entry at the IFVG bottom, stop above the sweep high + 2 ticks, target 2R, filled and won', () => {
    const s = runSweepsIfvg(mk(SHORT), P).signals[0];
    expect(s).toMatchObject({ dir: -1, i: 7, entry: 104, stop: 111.5, target: 89, status: 'win', iFill: 8, iExit: 10 });
    expect(s.r).toBeCloseTo(2, 10);
    expect(runSweepsIfvg(mk(SHORT), { ...P, entry: 'mid' }).signals[0].entry).toBe(105);
  });
  it('a close back above the top of a bearish IFVG ends it', () => {
    const r = runSweepsIfvg(mk([...SHORT.slice(0, 8), [103, 107, 103, 106.5]]), { ...P, signals: false });
    expect(r.ifvgs[0].iEnd).toBe(8);
  });
  it('the long is the mirror (bullish sweep → bullish IFVG → buy the top, stop below the sweep low)', () => {
    const s = runSweepsIfvg(mk(mirror(SHORT)), P).signals[0];
    expect(s).toMatchObject({ dir: 1, entry: 96, stop: 88.5, target: 111, status: 'win' });
    expect(runSweepsIfvg(mk(mirror(SHORT)), P).ifvgs[0]).toMatchObject({ dir: 1, iOrigin: 1, top: 96, bottom: 94 });
  });
});

describe('Pack 16 audit: position labels from the video', () => {
  it('reproduces the points (%) labels', () => {
    expect(ptsPct(22, 24_247.75)).toBe('22.00 (0.091%)');
    expect(ptsPct(12.5, 27_015.75)).toBe('12.50 (0.046%)');
    expect(ptsPct(62.75, 27_075.25)).toBe('62.75 (0.232%)');
    expect(ptsPct(62.5, 27_075.25)).toBe('62.50 (0.231%)');
  });
});
