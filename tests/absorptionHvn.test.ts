import { describe, expect, it } from 'vitest';
import { FootprintBar, LevelVolume, PriceGrid } from '../src/core/types';
import { HvnEngine, DEFAULT_HVN_PARAMS } from '../src/indicators/hvnProfile';
import { backtestDetector } from '../src/setups/backtest';
import { ABSORPTION_HVN_DETECTORS } from '../src/setups/detectors/absorptionHvn';
import { fpToSBar, KV, SetupEngine } from '../src/setups/engine';
import { PRESETS, presetIds, PLAYBOOK, resolveItem } from '../src/setups/playbook';
import { DETECTORS } from '../src/setups/registry';
import { BigPrintMark, defaults, Detector, Params, SetupContext, SetupSignal } from '../src/setups/types';

const TF = 300_000;
const DAY = 86_400_000;
const T0 = Math.floor(1.7e12 / DAY) * DAY + 3_600_000; // 01:00 UTC, hour aligned
const det = (id: string): Detector => ABSORPTION_HVN_DETECTORS.find((d) => d.id === id)!;
const AH = det('absorption-hvn');
const HT = det('hvn-test-absorption');
const FD = det('footprint-delta-absorption');

type Cell = [row: number, bid: number, ask: number];

/** Footprint bar with 1-tick rows: every row in [l, h] gets `base` bid/ask unless overridden by `cells`. */
function bar(i: number, o: number, h: number, l: number, c: number, cells: Cell[] = [], opt: { base?: number; approx?: boolean; delta?: number; maxDelta?: number; minDelta?: number } = {}): FootprintBar {
  const levels = new Map<number, LevelVolume>();
  const base = opt.base ?? 3;
  for (let r = l; r <= h; r++) levels.set(r, { bid: base, ask: base });
  for (const [r, bid, ask] of cells) levels.set(r, { bid, ask });
  let volume = 0;
  let delta = 0;
  for (const lv of levels.values()) {
    volume += lv.bid + lv.ask;
    delta += lv.ask - lv.bid;
  }
  if (opt.delta !== undefined) delta = opt.delta;
  return {
    start: T0 + i * TF,
    open: o,
    high: h,
    low: l,
    close: c,
    volume,
    delta,
    maxDelta: opt.maxDelta ?? Math.max(0, delta),
    minDelta: opt.minDelta ?? Math.min(0, delta),
    trades: 10,
    levels,
    approx: opt.approx,
  };
}

/** Price mirror (p → 400 − p): bids ↔ asks, delta sign flips — turns every long scenario into its short. */
function mirror(b: FootprintBar): FootprintBar {
  const levels = new Map<number, LevelVolume>();
  for (const [r, lv] of b.levels) levels.set(400 - r, { bid: lv.ask, ask: lv.bid });
  return { ...b, open: 400 - b.open, high: 400 - b.low, low: 400 - b.high, close: 400 - b.close, delta: -b.delta, maxDelta: -b.minDelta, minDelta: -b.maxDelta, levels };
}

const HZ: Cell[] = [
  [100, 25, 25],
  [101, 25, 25],
  [102, 25, 25],
];

/**
 * Long scenario. Bars 0–35: filler at 140–150 (3 closed hours). Hour A (36–47) trades 98–104 with heavy volume at
 * 100–102 → the HVN zone [100, 102] once hour A closes. Hour B (48–59) rallies to 118–124 (never touches the zone).
 * Hour C: hover (60–63), drop (64–65), first touch of the zone at bar 66 (`absorb` = heavy bid cell at 101),
 * then `after` bars.
 */
function scenario(o: { absorbCell?: number; testCells?: Cell[]; after?: FootprintBar[]; approx?: boolean; touchEarly?: boolean } = {}): FootprintBar[] {
  const bs: FootprintBar[] = [];
  const A = o.approx ? { approx: true } : {};
  for (let i = 0; i < 36; i++) bs.push(bar(i, 145, 148, 142, i % 2 ? 146 : 144, [], A));
  for (let i = 36; i < 48; i++) bs.push(bar(i, 101, 104, 98, i % 2 ? 102 : 100, HZ, A));
  bs.push(bar(48, 106, 112, 105, 111, [], A));
  for (let i = 49; i < 60; i++) bs.push(bar(i, 120, 124, 118, i % 2 ? 122 : 120, [], A));
  for (let i = 60; i < 64; i++) {
    if (o.touchEarly && i === 62) bs.push(bar(i, 120, 121, 101, 119, [], A));
    else bs.push(bar(i, 121, 124, 119, i % 2 ? 122 : 121, [], A));
  }
  bs.push(bar(64, 121, 122, 112, 113, [], A));
  bs.push(bar(65, 113, 114, 106, 107, [], A));
  const cells: Cell[] = o.testCells ?? (o.absorbCell !== undefined ? [[101, o.absorbCell, 3]] : []);
  bs.push(bar(66, 107, 108, 100, 106, cells, A));
  for (const b of o.after ?? []) bs.push(o.approx ? { ...b, approx: true } : b);
  return bs;
}

const P1H: Params = { period: '1h' };

function ctxOf(fp: readonly FootprintBar[], extra: Partial<SetupContext> = {}): SetupContext {
  return { symbol: extra.symbol ?? 'TEST', venue: 'test', tfMs: TF, bars: fp.map(fpToSBar), tick: 1, tz: 'UTC', fp, ...extra };
}

function run(d: Detector, fp: readonly FootprintBar[], L = fp.length - 1, p: Params = {}, extra: Partial<SetupContext> = {}): SetupSignal[] {
  const view = fp.slice(0, L + 1);
  return d.detect(ctxOf(view, extra), { ...defaults(d), ...P1H, ...p });
}

const confirmBar = bar(67, 106, 111, 105, 110);
const upBars = [confirmBar, bar(68, 110, 114, 109, 113), bar(69, 113, 118, 112, 117), bar(70, 117, 122, 116, 121), bar(71, 121, 126, 120, 125)];

function checkSides(s: SetupSignal) {
  const sg = s.dir === 'long' ? 1 : -1;
  expect((s.entry.price - s.stop) * sg).toBeGreaterThan(0);
  for (const t of s.targets) expect((t - s.entry.price) * sg).toBeGreaterThan(0);
  for (let k = 1; k < s.targets.length; k++) expect((s.targets[k] - s.targets[k - 1]) * sg).toBeGreaterThan(0);
}

describe('HVN zones for the absorption detectors', () => {
  it('creates the zone only once its period has closed', () => {
    const fp = scenario({ absorbCell: 400 });
    const eng = new HvnEngine({ grid: new PriceGrid(1), barMs: TF, session: { tz: 'UTC', sessionStart: '00:00' }, params: { ...DEFAULT_HVN_PARAMS, timeframe: '1h', maxBarsBack: 1e9 } });
    eng.rebuild(fp.slice(0, 47)); // hour A still open (no bar of hour B yet)
    expect(eng.periods.flatMap((p) => p.zones).some((z) => z.loRow === 100)).toBe(false);
    eng.rebuild(fp.slice(0, 49));
    const z = eng.periods.flatMap((p) => p.zones).find((x) => x.loRow === 100);
    expect(z).toBeDefined();
    expect([z!.loRow, z!.hiRow, z!.pocRow >= 100 && z!.pocRow <= 102]).toEqual([100, 102, true]);
    eng.rebuild(fp);
    expect(z && eng.periods.flatMap((p) => p.zones).find((x) => x.loRow === 100)!.touchTs).toBe(fp[66].start);
  });
});

describe('absorption-hvn', () => {
  it('long with the footprint proxy: forming after the absorption bar, triggered on the confirmation close', () => {
    const fp = scenario({ absorbCell: 400, after: upBars });
    const f = run(AH, fp, 66);
    expect(f).toHaveLength(1);
    expect(f[0].state).toBe('forming');
    expect(f[0].dir).toBe('long');
    expect(f[0].waitingFor!.join(' ')).toMatch(/close above/);
    expect(f[0].reasons.join(' ')).toMatch(/proxy: heavy footprint cell/);
    const t = run(AH, fp, 67);
    expect(t).toHaveLength(1);
    expect(t[0].state).toBe('triggered');
    expect(t[0].id).toBe(f[0].id);
    expect(t[0].entry.price).toBe(110);
    expect(t[0].meta?.src).toBe('proxy: heavy footprint cell');
    // Stop below the zone low and the absorption bar low minus the buffer; TP1 ≥ 1R and ≥ the zone's far edge.
    expect(t[0].stop).toBeLessThan(100);
    checkSides(t[0]);
    const R = t[0].entry.price - t[0].stop;
    expect(t[0].targets[0]).toBeGreaterThanOrEqual(Math.max(t[0].entry.price + R, 102) - 1);
    expect(t[0].targets[t[0].targets.length - 1]).toBeCloseTo(t[0].entry.price + 3 * R, 0);
    // Stale afterwards: no re-trigger on later bars (one signal per zone).
    expect(run(AH, fp, 68)).toEqual([]);
  });

  it('long with a real big print source (and the real source overrides the proxy)', () => {
    const fp = scenario({ after: upBars }); // no heavy cell
    const mark: BigPrintMark = { barTime: fp[66].start, price: 101, volume: 300, side: 'sell', maxPrint: 300, threshold: 100 };
    const t = run(AH, fp, 67, {}, { bigPrints: [mark], bigPrintsFrom: T0 });
    expect(t).toHaveLength(1);
    expect(t[0].state).toBe('triggered');
    expect(t[0].meta?.src).toBe('real big print');
    expect(t[0].reasons.join(' ')).toMatch(/real big print/);
    // A BUY print is not sell absorption; and a covered bar without a sell print gives nothing even with a heavy cell.
    expect(run(AH, fp, 67, {}, { bigPrints: [{ ...mark, side: 'buy' }], bigPrintsFrom: T0 })).toEqual([]);
    const heavy = scenario({ absorbCell: 400, after: upBars });
    expect(run(AH, heavy, 67, {}, { bigPrints: [], bigPrintsFrom: T0 })).toEqual([]);
    // Bars before the real-print coverage fall back to the proxy.
    expect(run(AH, heavy, 67, {}, { bigPrints: [], bigPrintsFrom: fp[67].start + TF })[0]?.meta?.src).toBe('proxy: heavy footprint cell');
  });

  it('emits nothing on approx bars with the proxy', () => {
    const fp = scenario({ absorbCell: 400, after: upBars, approx: true });
    for (let L = 60; L < fp.length; L++) expect(run(AH, fp, L)).toEqual([]);
  });

  it('no signal when the zone was already touched, or its period has not closed', () => {
    const touched = scenario({ absorbCell: 400, after: upBars, touchEarly: true });
    for (let L = 62; L < touched.length; L++) expect(run(AH, touched, L).filter((s) => s.meta?.zoneLo === 100)).toEqual([]);
    // Day period: all bars are in one (still open) day → no zone at all.
    const fp = scenario({ absorbCell: 400, after: upBars });
    for (let L = 60; L < fp.length; L++) expect(run(AH, fp, L, { period: 'day' })).toEqual([]);
  });

  it('needs a prior move into the zone and holds the minimum R:R', () => {
    const fp = scenario({ absorbCell: 400, after: upBars });
    expect(run(AH, fp, 67, { moveAtr: 10 })).toEqual([]);
    expect(run(AH, fp, 67, { minRR: 3 })).toEqual([]);
  });

  it('short mirror', () => {
    const fp = scenario({ absorbCell: 400, after: upBars }).map(mirror);
    const f = run(AH, fp, 66);
    expect(f.map((s) => [s.dir, s.state])).toEqual([['short', 'forming']]);
    const t = run(AH, fp, 67);
    expect(t.map((s) => [s.dir, s.state])).toEqual([['short', 'triggered']]);
    expect(t[0].entry.price).toBe(290);
    expect(t[0].stop).toBeGreaterThan(300);
    checkSides(t[0]);
  });

  it('no look-ahead: appending bars never changes earlier signals (incremental zones = rebuilt zones)', () => {
    const fp = scenario({ absorbCell: 400, after: upBars });
    const longer = [...fp, ...Array.from({ length: 10 }, (_, k) => bar(72 + k, 125, 128, 90, 95))];
    const seq = (src: FootprintBar[], sym: string) => {
      const out: string[] = [];
      for (let L = 59; L < fp.length; L++) for (const s of run(AH, src, L, {}, { symbol: sym })) out.push(`${L}|${s.id}|${s.state}|${s.entry.price}|${s.stop}|${s.targets.join(',')}`);
      return out;
    };
    const a = seq(fp, 'INC');
    expect(a.length).toBeGreaterThan(0);
    expect(seq(longer, 'INC2')).toEqual(a);
    // Fresh engine per call (different cache key each time) gives the same answers.
    const fresh: string[] = [];
    for (let L = 59; L < fp.length; L++) for (const s of run(AH, fp, L, {}, { symbol: `F${L}` })) fresh.push(`${L}|${s.id}|${s.state}|${s.entry.price}|${s.stop}|${s.targets.join(',')}`);
    expect(fresh).toEqual(a);
  });
});

describe('hvn-test-absorption', () => {
  const runH = (fp: readonly FootprintBar[], L?: number, p: Params = {}, extra: Partial<SetupContext> = {}) => run(HT, fp, L, { minRR: 0, ...p }, extra);
  const test0 = (extra: FootprintBar[], cells?: Cell[]) => scenario({ testCells: cells ?? [], after: extra });
  const near1 = bar(67, 106, 107, 101, 103);
  const absorb2 = (cells: Cell[]) => bar(68, 103, 105, 100, 104, cells);

  it('forming on the level test, triggered on absorption confirmation (stop entry above the bar)', () => {
    const fp = test0([near1, absorb2([[101, 400, 3]])]);
    const f = runH(fp, 66);
    expect(f.map((s) => s.state)).toEqual(['forming']);
    expect(f[0].waitingFor!.join(' ')).toMatch(/absorption confirmation at the zone/i);
    expect(runH(fp, 67).map((s) => s.state)).toEqual(['forming']);
    const t = runH(fp, 68);
    expect(t).toHaveLength(1);
    expect(t[0].state).toBe('triggered');
    expect(t[0].id).toBe(f[0].id);
    expect(t[0].entry).toMatchObject({ type: 'stop', price: 106 });
    expect(t[0].stop).toBeLessThan(100);
    checkSides(t[0]);
    const m = runH(fp, 68, { entryMode: 'market' })[0];
    expect(m.entry).toMatchObject({ type: 'market', price: 104 });
  });

  it('expires when the window passes without confirmation', () => {
    const quiet = Array.from({ length: 8 }, (_, k) => bar(67 + k, 104, 106, 101, 104));
    const fp = test0(quiet);
    expect(runH(fp, 71, { window: 6 }).map((s) => s.state)).toEqual(['forming']);
    expect(runH(fp, 72, { window: 6 })).toEqual([]);
    expect(runH(fp, 74, { window: 6 })).toEqual([]);
  });

  it('invalidated by a close beyond the far edge', () => {
    const fp = test0([bar(67, 104, 105, 95, 97), absorb2([[101, 400, 3]])]);
    expect(runH(fp, 67)).toEqual([]);
    expect(runH(fp, 68)).toEqual([]);
  });

  it('clustered absorption scores higher; minAbs 2 waits for the second print', () => {
    const one = runH(test0([near1, absorb2([[101, 400, 3]])]), 68)[0];
    const two = runH(test0([near1, absorb2([[101, 400, 3], [100, 380, 3]])]), 68)[0];
    expect(two.score).toBeGreaterThan(one.score);
    expect(two.reasons.join(' ')).toMatch(/Clustered absorption: 2/);
    const fp = test0([bar(67, 106, 107, 101, 103, [[101, 400, 3]]), absorb2([[100, 380, 3]])]);
    expect(runH(fp, 67, { minAbs: 2 }).map((s) => s.state)).toEqual(['forming']);
    expect(runH(fp, 68, { minAbs: 2 }).map((s) => s.state)).toEqual(['triggered']);
  });

  it('short mirror and no look-ahead', () => {
    const base = test0([near1, absorb2([[101, 400, 3]]), ...upBars.slice(2).map((b, k) => ({ ...b, start: T0 + (69 + k) * TF }))]);
    const fp = base.map(mirror);
    const t = runH(fp, 68);
    expect(t.map((s) => [s.dir, s.state])).toEqual([['short', 'triggered']]);
    expect(t[0].entry.price).toBe(294);
    expect(t[0].stop).toBeGreaterThan(300);
    checkSides(t[0]);
    const seq = (src: FootprintBar[], sym: string) => {
      const out: string[] = [];
      for (let L = 60; L < 71; L++) for (const s of runH(src, L, {}, { symbol: sym })) out.push(`${L}|${s.id}|${s.state}|${s.entry.price}|${s.stop}`);
      return out;
    };
    expect(seq([...base, bar(71, 125, 126, 60, 61)], 'X1')).toEqual(seq(base, 'X2'));
  });
});

describe('footprint-delta-absorption', () => {
  /** 30 quiet bars (volume 60) then the absorption bar L = 30. */
  function fdScenario(last: (i: number) => FootprintBar, prevDelta = 0): FootprintBar[] {
    const bs: FootprintBar[] = [];
    for (let i = 0; i < 29; i++) bs.push(bar(i, 104, 106, 100, 105, [], { base: 6, delta: 2 }));
    bs.push(bar(29, 105, 106, 101, 104, [], { base: 6, delta: prevDelta }));
    bs.push(last(30));
    return bs;
  }
  // Red bar, big volume, low 99 under the prior 5 lows, delta +60 with max delta 62.
  const absBar = (i: number, o: { maxDelta?: number; approx?: boolean; green?: boolean } = {}) =>
    bar(i, o.green ? 100 : 105, 106, 99, o.green ? 105 : 101, [[99, 5, 60], [100, 20, 60]], { base: 25, delta: 60, maxDelta: o.maxDelta ?? 62, approx: o.approx });

  it('candle divergence + max delta → long at market on the close, stop under the bar', () => {
    const fp = fdScenario((i) => absBar(i));
    const s = run(FD, fp);
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ dir: 'long', state: 'triggered' });
    expect(s[0].entry).toMatchObject({ type: 'market', price: 101 });
    expect(s[0].stop).toBeLessThan(99);
    expect(s[0].reasons.join(' ')).toMatch(/Delta is real/);
    checkSides(s[0]);
    const R = 101 - s[0].stop;
    expect(s[0].targets.some((t) => Math.abs(t - (101 + R)) < 1)).toBe(true);
    // A green bar with +Δ is not a divergence (candle mode).
    expect(run(FD, fdScenario((i) => absBar(i, { green: true })))).toEqual([]);
  });

  it('swing divergence mode needs a lower low with a rising positive delta', () => {
    expect(run(FD, fdScenario((i) => absBar(i), 10), undefined, { divMode: 'swing' })).toHaveLength(1);
    expect(run(FD, fdScenario((i) => absBar(i), 80), undefined, { divMode: 'swing' })).toEqual([]);
    // The green bar qualifies in swing mode (lower low + rising delta), not in candle mode.
    expect(run(FD, fdScenario((i) => absBar(i, { green: true }), 10), undefined, { divMode: 'swing' })).toHaveLength(1);
  });

  it('max-delta confirmation: required by default, a bonus when switched', () => {
    const weak = fdScenario((i) => absBar(i, { maxDelta: 120 }));
    expect(run(FD, weak)).toEqual([]);
    const b = run(FD, weak, undefined, { maxDeltaMode: 'bonus' });
    expect(b).toHaveLength(1);
    const strong = run(FD, fdScenario((i) => absBar(i)), undefined, { maxDeltaMode: 'bonus' })[0];
    expect(strong.score).toBeGreaterThan(b[0].score);
  });

  it('skips approx bars and needs big volume', () => {
    expect(run(FD, fdScenario((i) => absBar(i, { approx: true })))).toEqual([]);
    expect(run(FD, fdScenario((i) => absBar(i)), undefined, { volMult: 5.5 })).toEqual([]);
    expect(run(FD, fdScenario((i) => absBar(i)), undefined, { volMode: 'p80' })).toHaveLength(1);
  });

  it('short mirror and no look-ahead', () => {
    const fp = fdScenario((i) => absBar(i)).map(mirror);
    const s = run(FD, fp);
    expect(s.map((x) => [x.dir, x.state])).toEqual([['short', 'triggered']]);
    expect(s[0].stop).toBeGreaterThan(301);
    checkSides(s[0]);
    const base = fdScenario((i) => absBar(i));
    const later = [...base, bar(31, 101, 102, 80, 81), bar(32, 81, 82, 70, 71)];
    expect(run(FD, later, 30)).toEqual(run(FD, base, 30));
  });
});

describe('integration', () => {
  it('backtest replays with fp (and without fp the footprint detectors stay silent)', () => {
    const fp = scenario({ absorbCell: 400, after: upBars });
    const bars = fp.map(fpToSBar);
    const r = backtestDetector(AH, bars, { tfMs: TF, tick: 1, tz: 'UTC', fp, params: P1H, costTicks: 0 });
    expect(r.error).toBeUndefined();
    expect(r.signals).toBe(1);
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0].dir).toBe('long');
    expect(r.repaint.repaints).toBe(false);
    expect(backtestDetector(AH, bars, { tfMs: TF, tick: 1, tz: 'UTC', params: P1H }).signals).toBe(0);
    // Real prints through the backtest (only markers of closed bars are visible).
    const quiet = scenario({ after: upBars });
    const rb = backtestDetector(AH, quiet.map(fpToSBar), { tfMs: TF, tick: 1, tz: 'UTC', fp: quiet, params: P1H, bigPrints: [{ barTime: quiet[66].start, price: 101, volume: 300, side: 'sell' }], bigPrintsFrom: T0 });
    expect(rb.signals).toBe(1);
    const ht = backtestDetector(HT, bars, { tfMs: TF, tick: 1, tz: 'UTC', fp, params: P1H });
    expect(ht.error).toBeUndefined();
  });

  it('live engine: fp from updateFootprint and the big-print registration hook', () => {
    const mem = new Map<string, string>();
    const kv: KV = { get: (k) => mem.get(k) ?? null, set: (k, v) => void mem.set(k, v) };
    const e = new SetupEngine([AH], kv, { minScore: 0, minRR: 0 });
    e.applyPreset(['absorption-hvn']);
    e.params['absorption-hvn'] = { ...defaults(AH), ...P1H };
    const quiet = scenario({ after: upBars });
    const seen: Array<string | undefined> = [];
    e.setBigPrintSource((s) => {
      seen.push(s.key);
      return { from: T0, markers: [{ barTime: quiet[66].start, price: 101, volume: 300, side: 'sell' }] };
    });
    const states: string[] = [];
    e.onEvent((ev) => states.push(ev.type));
    const meta = { key: 'k', symbol: 'TEST', venue: 'test', tfMs: TF, tick: 1, tz: 'UTC', source: 'live' as const };
    for (let n = 60; n <= quiet.length; n++) e.updateFootprint({ ...meta, now: quiet[n - 1].start + 1 }, quiet.slice(0, n), true);
    expect(seen.length).toBeGreaterThan(0);
    expect(states).toContain('forming');
    expect(states).toContain('triggered');
  });

  it('registry, presets and playbook', () => {
    for (const id of ['absorption-hvn', 'hvn-test-absorption', 'footprint-delta-absorption']) {
      const d = DETECTORS.find((x) => x.id === id)!;
      expect(d.family).toBe('Order flow');
      expect(d.risk).toBe('normal');
      expect(presetIds('orderflow', DETECTORS)).toContain(id);
      expect(presetIds('social', DETECTORS)).toContain(id);
      expect(presetIds('survival', DETECTORS)).not.toContain(id);
      const it2 = PLAYBOOK.find((p) => p.list === 'C' && p.section === 10 && p.hints[0] === id)!;
      expect(resolveItem(it2, DETECTORS)).toMatchObject({ kind: 'detector', detector: { id } });
    }
    expect(PRESETS.some((p) => p.id === 'orderflow')).toBe(true);
  });
});
