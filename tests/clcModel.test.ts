import { describe, expect, it } from 'vitest';
import { strategyOfText } from '../src/notify/rules';
import { clcScanBars } from '../src/indicators/clcScan';
import { CLC_DEFAULTS, clcValueArea, niceStep, runClcModel, tpoLvns, type ClcBar } from '../src/indicators/clcModel';
import { CLC_CLAIM, loadClcModelUi } from '../src/ui/clcModelMount';

const M = 60_000;
const UTC = { tz: 'UTC', start: '00:00', minutes: 1440 };
const d1 = Date.UTC(2026, 0, 13);
const d2 = Date.UTC(2026, 0, 14);
type B = [number, number, number, number, number, number]; // o h l c v delta

/**
 * Day 1 (UTC): 5m bars oscillating 96.8–97.2 (POC ≈ 96.95). Day 2: 40 bars of balance 99.7–100.3 with a seller
 * candle (−200 delta) near VAL every 5th bar, then `after` (default: a breakdown through VAL on 4× volume and two
 * follow-through candles down to the day-1 POC).
 */
function market(after: B[] = [BREAK, FOLLOW, TO_POC]): ClcBar[] {
  const bars: ClcBar[] = [];
  for (let k = 0; k < 288; k++) {
    const up = k % 2 === 0;
    bars.push({ t: d1 + k * 5 * M, o: up ? 96.9 : 97.1, h: 97.2, l: 96.8, c: up ? 97.1 : 96.9, v: 100, delta: 0 });
  }
  for (let k = 0; k < 40; k++) {
    const t = d2 + k * 5 * M;
    if (k % 5 === 3) bars.push({ t, o: 99.8, h: 99.85, l: 99.55, c: 99.7, v: 150, delta: -200 });
    else if (k % 2 === 0) bars.push({ t, o: 99.8, h: 100.3, l: 99.7, c: 100.2, v: 100, delta: 20 });
    else bars.push({ t, o: 100.2, h: 100.3, l: 99.7, c: 99.8, v: 100, delta: -20 });
  }
  after.forEach(([o, h, l, c, v, delta], k) => bars.push({ t: d2 + (40 + k) * 5 * M, o, h, l, c, v, delta }));
  return bars;
}
const BREAK: B = [99.8, 99.85, 98.8, 98.9, 400, -300];
const FOLLOW: B = [98.9, 99.0, 98.3, 98.4, 200, -100];
const TO_POC: B = [98.4, 98.5, 97.0, 97.1, 200, -100];
const run = (bars: ClcBar[], p = {}) => runClcModel(bars, p, { spec: UTC, binSize: 0.1 });
const mirror = (bars: ClcBar[]): ClcBar[] => bars.map((b) => ({ t: b.t, o: 200 - b.o, h: 200 - b.l, l: 200 - b.h, c: 200 - b.c, v: b.v, delta: -(b.delta ?? 0) }));

describe('CLC Model engine', () => {
  it('shorts the close out of balance through VAL and the selling delta row, targeting the earlier POC', () => {
    const r = run(market());
    expect(r.sessions[0]).toMatchObject({ id: '2026-01-13', poc: 96.95 });
    expect(r.trades).toHaveLength(1);
    const s = r.trades[0];
    expect(s).toMatchObject({ dir: -1, iBreak: 328, status: 'win', entry: 98.9 });
    expect(s.checks.every((c) => c.ok)).toBe(true);
    expect(s.deltaLevel).toBeLessThanOrEqual(s.val);
    expect(s.targetWhy).toMatch(/next POC 96\.95/);
    expect(s.target).toBeGreaterThan(96.95); // exits a little before the POC
    expect(s.stop0).toBeGreaterThan(99.85); // beyond the candle's high (no footprint rows)
    expect(s.r).toBeCloseTo(s.rr, 9);
  });

  it('mirrors for longs', () => {
    const r = run(mirror(market()));
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0]).toMatchObject({ dir: 1, status: 'win' });
    expect(r.trades[0].entry).toBeCloseTo(101.1, 9);
  });

  it('skips absorption: a bearish candle with buying delta', () => {
    const r = run(market([[99.8, 99.85, 98.8, 98.9, 400, 250], FOLLOW]));
    expect(r.trades).toHaveLength(0);
    expect(r.setups[0]).toMatchObject({ status: 'skip' });
    expect(r.setups[0].why).toMatch(/absorption/);
  });

  it('skips a break without volume behind it', () => {
    const r = run(market([[99.8, 99.85, 98.8, 98.9, 90, -80], FOLLOW]));
    expect(r.trades).toHaveLength(0);
    expect(r.setups[0].why).toMatch(/volume/);
  });

  it('needs an extreme delta row at the edge (unless switched off)', () => {
    const flat = market().map((b) => ({ ...b, delta: b.t >= d2 && b.t < d2 + 40 * 5 * M ? 0 : b.delta }));
    const r = run(flat);
    expect(r.trades).toHaveLength(0);
    expect(r.setups[0].why).toMatch(/no extreme selling delta/);
    expect(run(flat, { needDelta: false }).trades).toHaveLength(1);
  });

  it('does not trade inside value and stays flat at the session end', () => {
    expect(run(market([])).setups).toHaveLength(0);
    expect(run(market([])).stage).toMatch(/^Balance · short on a close below/);
    // Breakdown on the last bar of day 2 → the next session flattens it.
    const bars = market();
    const late = bars.slice(0, 328).map((b) => (b.t >= d2 ? { ...b, t: b.t + (288 - 41) * 5 * M } : b));
    const brk = { ...bars[328], t: d2 + 287 * 5 * M };
    const next = { t: d2 + 288 * 5 * M, o: 98.9, h: 99, l: 98.8, c: 98.85, v: 100, delta: 0 };
    const r = run([...late, brk, next]);
    expect(r.trades[0]).toMatchObject({ status: 'flat', iExit: 328 });
    expect(r.trades[0].r).toBe(0);
  });

  it('skips a target closer than minR, uses 1:rr when the POC is too far', () => {
    expect(run(market(), { minR: 3 }).setups[0].why).toMatch(/only .*R away/);
    const far = run(market(), { maxR: 1 }).setups[0];
    expect(far.targetWhy).toMatch(/1:2 \(next POC/);
    expect(far.rr).toBeCloseTo(2, 9);
  });

  it('has no look-ahead: a truncated history gives the same earlier results', () => {
    const bars = market();
    const full = run(bars);
    const part = run(bars.slice(0, 329));
    expect(part.trades[0]).toMatchObject({ iBreak: 328, entry: 98.9, status: 'open', stop0: full.trades[0].stop0, target: full.trades[0].target });
  });

  it('value area, TPO low-volume nodes and the row step', () => {
    const rows = new Map<number, { v: number; d: number; tpo: number }>();
    [1, 2, 10, 3, 1].forEach((v, k) => rows.set(k, { v, d: 0, tpo: 1 }));
    expect(clcValueArea(rows, 1, 0.7)).toMatchObject({ poc: 2.5, val: 2, vah: 4 });
    const t = new Map<number, { v: number; d: number; tpo: number }>();
    [5, 9, 9, 9, 8, 1, 1, 1, 8, 9, 9, 9, 5].forEach((x, k) => t.set(k, { v: x, d: 0, tpo: x }));
    expect(tpoLvns(t, 1)).toEqual([6.5]);
    expect(niceStep(0.37)).toBeCloseTo(0.2, 12);
    expect(niceStep(7)).toBe(5);
  });
});

describe('CLC scan + settings', () => {
  const crt = (bars: ClcBar[]) => bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, delta: b.delta }));
  it('reports the trade in progress, then the TP', () => {
    const open = clcScanBars(crt(market()).slice(0, 330), {}, UTC);
    expect(open).toMatchObject({ stage: 'triggered · in trade', rank: 7, dir: -1 });
    expect(open.lines[0]).toMatch(/entry 98\.900/);
    const tp = clcScanBars(crt(market()), {}, UTC);
    expect(tp).toMatchObject({ stage: 'TP hit', rank: 4 });
  });
  it('arms at the value-area edge in balance', () => {
    const bars = crt(market([[99.8, 99.85, 99.6, 99.65, 100, -10]]));
    const h = clcScanBars(bars, {}, UTC);
    expect(h.stage).toMatch(/^setup · balance at the edge · close below .* triggers the short$/);
    expect(h).toMatchObject({ rank: 5, dir: -1 });
  });
  it('counts its alerts as CLC Model', () => {
    expect(strategyOfText('CLC scan · NQ 5m · SHORT triggered · in trade')).toBe('CLC Model');
    expect(strategyOfText('CLC Model · NQ · SELL @ 1 · SL 2 · TP 0')).toBe('CLC Model');
  });
  it('loads the defaults', () => {
    const ui = loadClcModelUi();
    expect(ui.p).toEqual(CLC_DEFAULTS);
    expect(ui.session).toBe('feed');
    expect(CLC_CLAIM).toMatch(/1:1\.5/);
  });
});
