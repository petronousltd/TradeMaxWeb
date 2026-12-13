import { describe, expect, it } from 'vitest';
import { serializeDrawings, Drawing } from '../src/analysis/drawings';
import { DrawingAlertEvaluator, alertLinePriceAt, alertLines, loadAlertRules, saveAlertRules } from '../src/drawing/alerts';
import {
  BarLike,
  constrainAngle,
  fibChannel,
  fibExtension,
  fibRetracement,
  fibTimeZones,
  linReg,
  magnetSnap,
  measure,
  parallelChannel,
  pitchfork,
  positionStats,
  regressionChannel,
  segmentPriceAt,
  sineAt,
  cycleTimes,
} from '../src/drawing/geometry';
import { CommandStack } from '../src/drawing/history';
import { DObj, drawingsKeyV2, loadObjs, makeObj, parseAnyVersion, saveObjs, serializeV2, TOOLS, validateObj } from '../src/drawing/model';
import { applyHandle, expandSingleClick, hitHandle, hitObject, hitPrim, moveObj, Prim, PrimCtx, primitives, Proj, textBox } from '../src/drawing/primitives';

// 1 px = 1 s horizontally, 1 px = 1 price unit vertically (y grows downward).
const proj: Proj = {
  plotRight: 1000,
  priceBottom: 500,
  tsToX: (t) => t / 1000,
  xToTs: (x) => x * 1000,
  pToY: (p) => 500 - p,
  yToP: (y) => 500 - y,
};
const S = (s: number, p: number) => ({ t: s * 1000, p });
const BAR_MS = 10_000;
const bars: BarLike[] = Array.from({ length: 100 }, (_, i) => {
  const c = 200 + i * 0.5 + (i % 2 ? 1 : -1);
  return { start: i * BAR_MS, open: c - 0.5, high: c + 2, low: c - 2, close: c, volume: 10 + i };
});
const ctx: PrimCtx = { bars, barMs: BAR_MS, vwapFrom: (t) => [{ t, p: 210 }, { t: t + 100_000, p: 215 }] };

class MapStore {
  m = new Map<string, string>();
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
}

// ── Geometry ─────────────────────────────────────────────────────────────────
describe('geometry', () => {
  it('pitchfork median line passes through the midpoint of p1–p2', () => {
    const p0 = S(0, 100), p1 = S(10, 150), p2 = S(20, 110);
    const pf = pitchfork(p0, p1, p2);
    expect(pf.mid).toEqual({ t: 15_000, p: 130 });
    expect(pf.median[0]).toEqual(p0);
    // Parallels have the median's slope.
    const slope = (a: { t: number; p: number }, b: { t: number; p: number }) => (b.p - a.p) / (b.t - a.t);
    expect(slope(pf.upper[0], pf.upper[1])).toBeCloseTo(slope(pf.median[0], pf.median[1]));
    expect(slope(pf.lower[0], pf.lower[1])).toBeCloseTo(slope(pf.median[0], pf.median[1]));
    expect(pf.upper[0]).toEqual(p1);
    expect(pitchfork(p0, p1, p2, 'schiff').origin).toEqual({ t: 0, p: 125 });
    expect(pitchfork(p0, p1, p2, 'modschiff').origin).toEqual({ t: 5000, p: 125 });
  });

  it('parallel channel offsets the base line through the third point', () => {
    const ch = parallelChannel(S(0, 100), S(10, 120), S(5, 130));
    expect(ch.offset).toBeCloseTo(20); // base at t=5s is 110
    expect(ch.parallel[0].p).toBeCloseTo(120);
    expect(ch.parallel[1].p).toBeCloseTo(140);
  });

  it('fib retracement / extension / channel / time zones', () => {
    const r = fibRetracement(S(0, 100), S(1, 200), [0, 0.5, 1]);
    expect(r.map((l) => l.price)).toEqual([200, 150, 100]);
    const e = fibExtension(S(0, 100), S(1, 200), S(2, 150), [0, 0.618, 1, 1.618]);
    expect(e.map((l) => l.price)).toEqual([150, 150 + 61.8, 250, 150 + 161.8].map((x) => expect.closeTo(x, 9)));
    const ch = fibChannel(S(0, 100), S(10, 100), S(5, 110), [0, 0.5, 1]);
    expect(ch.map((l) => l.a.p)).toEqual([100, 105, 110]);
    expect(fibTimeZones(S(0, 0), S(2, 0)).slice(0, 6).map((z) => z.t)).toEqual([0, 2000, 4000, 6000, 10_000, 16_000]);
  });

  it('linear regression channel', () => {
    const lr = linReg([1, 3, 5, 7]);
    expect(lr.slope).toBeCloseTo(2);
    expect(lr.intercept).toBeCloseTo(1);
    expect(lr.sd).toBeCloseTo(0);
    const rc = regressionChannel(bars, 0, 9 * BAR_MS, BAR_MS, 2)!;
    expect(rc.n).toBe(10);
    expect(rc.a.t).toBe(BAR_MS / 2);
    // Closes alternate ±1 around a 0.5/bar trend: slope matches least squares on those closes, sd ≈ 1.
    expect((rc.b.p - rc.a.p) / 9).toBeCloseTo(linReg(bars.slice(0, 10).map((b) => b.close)).slope, 9);
    expect((rc.b.p - rc.a.p) / 9).toBeGreaterThan(0.45);
    expect(rc.sd).toBeGreaterThan(0.9);
    expect(rc.offset).toBeCloseTo(2 * rc.sd);
    expect(regressionChannel(bars, 0, 0, BAR_MS)).toBeUndefined();
  });

  it('measure stats: price change, bars, time, volume', () => {
    const m = measure(S(0, 200), S(50, 210), bars, BAR_MS);
    expect(m.dp).toBe(10);
    expect(m.pct).toBeCloseTo(5);
    expect(m.bars).toBe(5);
    expect(m.ms).toBe(50_000);
    expect(m.volume).toBe(10 + 11 + 12 + 13 + 14);
  });

  it('long/short R:R and qty from risk', () => {
    const l = positionStats('long', 100, 95, 115, 10_000, 1);
    expect(l.valid).toBe(true);
    expect(l.rr).toBeCloseTo(3);
    expect(l.qty).toBeCloseTo(20); // 100 risked / 5 per unit
    expect(l.pnlTarget).toBeCloseTo(300);
    expect(l.pnlStop).toBeCloseTo(-100);
    expect(l.pctTarget).toBeCloseTo(15);
    const s = positionStats('short', 100, 104, 92, 5000, 2);
    expect(s.valid).toBe(true);
    expect(s.rr).toBeCloseTo(2);
    expect(s.qty).toBeCloseTo(25);
    expect(positionStats('long', 100, 105, 110, 1000, 1).valid).toBe(false);
    expect(positionStats('long', 100, 95, 110, 1000, 1, 3).qty).toBe(3);
  });

  it('sine and cycle helpers', () => {
    const a = S(0, 110), b = S(10, 90);
    expect(sineAt(a, b, 0)).toBeCloseTo(110);
    expect(sineAt(a, b, 10_000)).toBeCloseTo(90);
    expect(sineAt(a, b, 20_000)).toBeCloseTo(110);
    expect(cycleTimes(S(0, 0), S(10, 0), 15_000, 45_000)).toEqual([20_000, 30_000, 40_000]);
  });

  it('shift-constrain snaps to 0/45/90°', () => {
    const a = S(0, 100);
    expect(constrainAngle(a, { t: 100_000, p: 103 }, 1000, 1).p).toBeCloseTo(100); // ~0°
    const d45 = constrainAngle(a, { t: 100_000, p: 190 }, 1000, 1);
    expect(d45.p - 100).toBeCloseTo((d45.t - 0) / 1000); // 45° in pixels
    const v = constrainAngle(a, { t: 4000, p: 180 }, 1000, 1);
    expect(v.t).toBeCloseTo(0); // 90°
  });

  it('segment price honours extensions', () => {
    const a = S(10, 100), b = S(20, 110);
    expect(segmentPriceAt(a, b, 15_000)).toBeCloseTo(105);
    expect(segmentPriceAt(a, b, 25_000)).toBeUndefined();
    expect(segmentPriceAt(a, b, 25_000, false, true)).toBeCloseTo(115);
    expect(segmentPriceAt(a, b, 5000, true)).toBeCloseTo(95);
  });
});

// ── Magnet ───────────────────────────────────────────────────────────────────
describe('magnet', () => {
  const bar = bars[3]; // start 30s, O/H/L/C around 200.5
  it('weak snaps only within the radius', () => {
    const near = magnetSnap({ t: bar.start + 2000, p: bar.high + 0.3 }, bars, BAR_MS, 0.1, 'weak', 12); // 3 px away
    expect(near).toEqual({ t: bar.start + BAR_MS / 2, p: bar.high });
    const far = { t: bar.start + 2000, p: bar.high + 5 }; // 50 px away
    expect(magnetSnap(far, bars, BAR_MS, 0.1, 'weak', 12)).toEqual(far);
  });
  it('strong always snaps to the nearest OHLC of the bar under the cursor', () => {
    expect(magnetSnap({ t: bar.start + 1, p: bar.low - 50 }, bars, BAR_MS, 0.1, 'strong')).toEqual({ t: bar.start + BAR_MS / 2, p: bar.low });
    const outside = { t: -5000, p: 1 };
    expect(magnetSnap(outside, bars, BAR_MS, 0.1, 'strong')).toEqual(outside);
    expect(magnetSnap({ t: bar.start, p: 1 }, bars, BAR_MS, 0.1, 'off')).toEqual({ t: bar.start, p: 1 });
  });
});

// ── Hit-testing ──────────────────────────────────────────────────────────────
const BASE = [S(100, 200), S(300, 260), S(500, 220), S(600, 280), S(700, 230), S(800, 300), S(900, 250)];
function sample(kind: DObj['kind']): DObj {
  const def = TOOLS.find((t) => t.kind === kind)!;
  if (kind === 'long' || kind === 'short') return makeObj(kind, expandSingleClick(kind, S(300, 250), { msPerPx: 1000, pricePerPx: 1 }));
  const n = def.n > 0 ? def.n : 5;
  return makeObj(kind, BASE.slice(0, n), kind === 'text' || kind === 'note' ? { text: 'Hello' } : {});
}
function pointOn(p: Prim): { x: number; y: number } {
  switch (p.k) {
    case 'seg':
      return { x: (p.x0 + p.x1) / 2, y: (p.y0 + p.y1) / 2 };
    case 'poly':
      return { x: p.pts[0], y: p.pts[1] };
    case 'ell':
      return { x: p.cx + p.rx * Math.cos(p.a0 + 0.3), y: p.cy + p.ry * Math.sin(p.a0 + 0.3) };
    case 'quad':
      return { x: p.x0, y: p.y0 };
    case 'text': {
      const b = textBox(p);
      return { x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2 };
    }
  }
}

describe('hit-testing', () => {
  for (const def of TOOLS) {
    it(`${def.kind}: hits its own geometry, misses far away`, () => {
      const d = sample(def.kind);
      const prims = primitives(d, proj, ctx).filter((p) => p.hit !== false);
      expect(prims.length).toBeGreaterThan(0);
      const q = pointOn(prims[0]);
      expect(hitObject(d, q.x, q.y, proj, ctx)).toBe(true);
      expect(hitObject(d, 5000, -5000, proj, ctx)).toBe(false);
      expect(hitObject({ ...d, hidden: true }, q.x, q.y, proj, ctx)).toBe(false);
    });
  }

  it('trend line: near hits, 20 px off misses; ray extends only forward', () => {
    const d = makeObj('trendline', [S(100, 300), S(300, 300)]);
    expect(hitObject(d, 200, 203, proj, ctx)).toBe(true);
    expect(hitObject(d, 200, 220, proj, ctx)).toBe(false);
    expect(hitObject(d, 600, 200, proj, ctx)).toBe(false);
    const ray = makeObj('ray', [S(100, 300), S(300, 300)]);
    expect(hitObject(ray, 600, 200, proj, ctx)).toBe(true);
    expect(hitObject(ray, 50, 200, proj, ctx)).toBe(false);
    const ext = makeObj('extended', [S(100, 300), S(300, 300)]);
    expect(hitObject(ext, 50, 200, proj, ctx)).toBe(true);
  });

  it('filled shapes hit inside; outline-only shapes do not', () => {
    const r = makeObj('rect', [S(100, 300), S(300, 100)]);
    expect(hitObject(r, 200, 300, proj, ctx)).toBe(true);
    const nofill = { ...r, style: { ...r.style, fill: undefined } };
    expect(hitObject(nofill, 200, 300, proj, ctx)).toBe(false);
    const circle = makeObj('circle', [S(500, 250), S(550, 250)]);
    expect(hitObject(circle, 500, 250, proj, ctx)).toBe(true); // inside (filled)
    expect(hitObject(circle, 500, 199, proj, ctx)).toBe(true); // on ring
    expect(hitObject(circle, 500, 150, proj, ctx)).toBe(false);
  });

  it('channel hits both lines but not the unfilled-hit middle when fill is off', () => {
    const ch = makeObj('channel', [S(100, 200), S(400, 200), S(250, 260)]);
    expect(hitObject(ch, 250, 300, proj, ctx)).toBe(true);
    expect(hitObject(ch, 250, 240, proj, ctx)).toBe(true);
    expect(hitObject(ch, 250, 270, proj, ctx)).toBe(false); // between lines (fill is hit:false)
  });

  it('pitchfork tines are hittable along their extension', () => {
    const pf = makeObj('pitchfork', [S(100, 200), S(200, 260), S(200, 180)]);
    // Median from (100,300) through mid (200,280) → slope −0.2 px/px; at x=600, y=200.
    expect(hitObject(pf, 600, 200, proj, ctx)).toBe(true);
  });

  it('handles: hit and edit; position tool keeps its edges aligned', () => {
    const d = makeObj('trendline', [S(100, 300), S(300, 300)]);
    expect(hitHandle(d, 301, 199, proj)).toBe(1);
    expect(hitHandle(d, 200, 200, proj)).toBe(-1);
    expect(applyHandle(d, 1, S(400, 350)).pts[1]).toEqual(S(400, 350));
    const pos = makeObj('long', expandSingleClick('long', S(100, 250), { msPerPx: 1000, pricePerPx: 1 }));
    expect(pos.pts[1].p).toBe(330);
    expect(pos.pts[2].p).toBe(210);
    const moved = applyHandle(pos, 2, S(500, 200));
    expect(moved.pts[2].p).toBe(200);
    expect(moved.pts[1].t).toBe(500_000);
    expect(moveObj(d, 1000, 5).pts[0]).toEqual({ t: 101_000, p: 305 });
  });

  it('hitPrim honours wide strokes (highlighter)', () => {
    expect(hitPrim({ k: 'seg', x0: 0, y0: 0, x1: 100, y1: 0 }, 50, 9, 6, 20)).toBe(true);
    expect(hitPrim({ k: 'seg', x0: 0, y0: 0, x1: 100, y1: 0 }, 50, 9, 6, 1)).toBe(false);
  });
});

// ── Undo / redo ──────────────────────────────────────────────────────────────
describe('command stack', () => {
  it('undo/redo walk snapshots and a new push clears redo', () => {
    const h = new CommandStack<number[]>(3);
    h.push('a', [], [1]);
    h.push('b', [1], [1, 2]);
    expect(h.undo()).toEqual({ label: 'b', state: [1] });
    expect(h.undo()).toEqual({ label: 'a', state: [] });
    expect(h.undo()).toBeUndefined();
    expect(h.redo()).toEqual({ label: 'a', state: [1] });
    h.push('c', [1], [9]);
    expect(h.canRedo).toBe(false);
    h.push('d', [9], [8]);
    h.push('e', [8], [7]);
    expect(h.size.undo).toBe(3); // limit
  });
});

// ── Serialisation + migration ────────────────────────────────────────────────
describe('serialisation', () => {
  const v1: Drawing[] = [
    { id: 'l', kind: 'trendline', a: S(0, 100), b: S(10, 110), extendRight: true },
    { id: 'h', kind: 'hline', p: 105, locked: true },
    { id: 'r', kind: 'rect', a: S(0, 10), b: S(10, 0) },
    { id: 'f', kind: 'fib', a: S(0, 100), b: S(10, 200), ratios: [0, 0.5, 1] },
    { id: 'v', kind: 'avwap', anchor: S(3, 50) },
    { id: 't', kind: 'text', at: S(1, 2), text: 'note', style: { color: '#ff0000', dash: [4, 2] } },
  ];

  it('migrates a v1 file to v2 objects', () => {
    const f = parseAnyVersion(serializeDrawings('BTCUSDT', v1, 7));
    expect(f.version).toBe(2);
    expect(f.drawings).toHaveLength(6);
    const [l, h, r, fib, av, t] = f.drawings;
    expect(l).toMatchObject({ id: 'l', kind: 'trendline', pts: [S(0, 100), S(10, 110)] });
    expect(l.style.extendRight).toBe(true);
    expect(h).toMatchObject({ kind: 'hline', locked: true });
    expect(h.pts[0].p).toBe(105);
    expect(r.style.fill).toBeDefined();
    expect(fib.levels).toEqual([0, 0.5, 1]);
    expect(av.pts).toEqual([S(3, 50)]);
    expect(t).toMatchObject({ text: 'note', style: { color: '#ff0000', dash: 'dash' } });
  });

  it('loadObjs falls back to the v1 key, then prefers v2', () => {
    const st = new MapStore();
    st.setItem('trademax.drawings.BTCUSDT', serializeDrawings('BTCUSDT', v1));
    expect(loadObjs(st, 'btcusdt')).toHaveLength(6);
    const objs = [makeObj('pitchfork', BASE.slice(0, 3)), makeObj('long', expandSingleClick('long', S(0, 100), { msPerPx: 1000, pricePerPx: 1 }))];
    saveObjs(st, 'BTCUSDT', objs);
    expect(st.getItem(drawingsKeyV2('BTCUSDT'))).toBeTruthy();
    expect(loadObjs(st, 'BTCUSDT')).toEqual(objs);
    saveObjs(st, 'BTCUSDT', []);
    expect(loadObjs(st, 'BTCUSDT')).toEqual([]); // cleared list does not re-migrate v1
  });

  it('validates untrusted v2 data and rejects newer versions', () => {
    expect(validateObj({ id: 'x', kind: 'nope', pts: [S(0, 1)] })).toBeUndefined();
    expect(validateObj({ id: 'x', kind: 'channel', pts: [S(0, 1)] })).toBeUndefined(); // needs 3 points
    const ok = validateObj({ id: 'x', kind: 'channel', pts: [S(0, 1), S(1, 2), S(2, 3)], style: { width: 'bad', color: '#123456' } })!;
    expect(ok.style.width).toBe(1);
    expect(ok.style.color).toBe('#123456');
    expect(() => parseAnyVersion(JSON.stringify({ version: 3, symbol: 'X', drawings: [] }))).toThrow();
    const round = parseAnyVersion(serializeV2('X', [ok], 1));
    expect(round.drawings[0]).toEqual(ok);
  });

  it('keeps the DRT Predictor target across save / load', () => {
    const d = makeObj('drtpredfib', [S(0, 1), S(1, 2)]);
    d.style.drtTarget = 'range';
    expect(validateObj(JSON.parse(JSON.stringify(d)))?.style.drtTarget).toBe('range');
    expect(validateObj({ ...d, style: { ...d.style, drtTarget: 'bogus' } })?.style.drtTarget).toBe('50');
  });
});

// ── Alerts ───────────────────────────────────────────────────────────────────
describe('drawing alerts', () => {
  const resolveFrom = (list: DObj[]) => (id: string) => list.find((d) => d.id === id);
  const gctx = { bars, barMs: BAR_MS };

  it('sloped line cross is evaluated at the trade time', () => {
    // Rising line: 100 at t=0, 200 at t=100s; extended right.
    const line = makeObj('ray', [S(0, 100), S(100, 200)]);
    const ev = new DrawingAlertEvaluator();
    ev.add({ id: 'a', drawingId: line.id, condition: 'cross', enabled: true, cooldownMs: 0 });
    const r = resolveFrom([line]);
    // Price constant at 150: line passes 150 at t=50s → price goes from above to below.
    expect(ev.onTrade({ ts: 40_000, price: 150 }, r, gctx)).toEqual([]); // first trade, no previous
    expect(ev.onTrade({ ts: 45_000, price: 150 }, r, gctx)).toEqual([]); // line 145 → still above
    const f = ev.onTrade({ ts: 55_000, price: 150 }, r, gctx); // line 155 → below
    expect(f).toHaveLength(1);
    expect(f[0].text).toMatch(/below/);
    // Beyond b the ray still exists (extended right).
    expect(ev.onTrade({ ts: 150_000, price: 260 }, r, gctx)[0].text).toMatch(/above/); // line 250
  });

  it('non-extended segment does not fire outside its time span; direction filters', () => {
    const seg = makeObj('trendline', [S(0, 100), S(10, 110)]);
    const ev = new DrawingAlertEvaluator();
    ev.add({ id: 'a', drawingId: seg.id, condition: 'cross-up', enabled: true, cooldownMs: 0 });
    const r = resolveFrom([seg]);
    ev.onTrade({ ts: 20_000, price: 100 }, r, gctx);
    expect(ev.onTrade({ ts: 21_000, price: 200 }, r, gctx)).toEqual([]);
    ev.onTrade({ ts: 5000, price: 104 }, r, gctx);
    expect(ev.onTrade({ ts: 6000, price: 103 }, r, gctx)).toEqual([]); // down cross filtered (line 106)
    expect(ev.onTrade({ ts: 7000, price: 108 }, r, gctx)).toHaveLength(1); // up through 107
  });

  it('zone enter/exit, once and cooldown', () => {
    const box = makeObj('rect', [S(0, 100), S(10, 110)]);
    const ev = new DrawingAlertEvaluator();
    ev.add({ id: 'z', drawingId: box.id, condition: 'enter-exit', enabled: true, cooldownMs: 0 });
    ev.add({ id: 'o', drawingId: box.id, condition: 'enter', enabled: true, once: true, cooldownMs: 0 });
    const r = resolveFrom([box]);
    ev.onTrade({ ts: 1, price: 95 }, r, gctx);
    const f1 = ev.onTrade({ ts: 2, price: 105 }, r, gctx);
    expect(f1.map((f) => f.ruleId).sort()).toEqual(['o', 'z']);
    expect(ev.onTrade({ ts: 3, price: 115 }, r, gctx).map((f) => f.text)).toEqual([expect.stringMatching(/left/)]);
    expect(ev.onTrade({ ts: 4, price: 105 }, r, gctx).map((f) => f.ruleId)).toEqual(['z']); // 'o' was once
    const cd = new DrawingAlertEvaluator();
    cd.add({ id: 'c', drawingId: box.id, condition: 'enter-exit', enabled: true, cooldownMs: 1000 });
    cd.onTrade({ ts: 0, price: 95 }, r, gctx);
    expect(cd.onTrade({ ts: 10, price: 105 }, r, gctx)).toHaveLength(1);
    expect(cd.onTrade({ ts: 20, price: 115 }, r, gctx)).toHaveLength(0); // cooldown
    expect(cd.onTrade({ ts: 2000, price: 105 }, r, gctx)).toHaveLength(1); // state tracked through cooldown
  });

  it('channel and horizontal ray lines', () => {
    const ch = makeObj('channel', [S(0, 100), S(10, 110), S(0, 120)]);
    const ls = alertLines(ch, gctx);
    expect(ls).toHaveLength(2);
    expect(alertLinePriceAt(ls[1], 5000)).toBeCloseTo(125);
    const hr = makeObj('hray', [S(10, 50)]);
    const [h] = alertLines(hr, gctx);
    expect(alertLinePriceAt(h, 5000)).toBeUndefined();
    expect(alertLinePriceAt(h, 50_000)).toBe(50);
  });

  it('rules persist per symbol', () => {
    const st = new MapStore();
    saveAlertRules(st, 'ethusdt', [{ id: 'a', drawingId: 'd', condition: 'cross', enabled: true }]);
    expect(loadAlertRules(st, 'ETHUSDT')).toHaveLength(1);
    st.setItem('trademax.drawalerts.X', '{bad');
    expect(loadAlertRules(st, 'X')).toEqual([]);
  });
});

import { rangeProfile } from '../src/drawing/geometry';
import { makeObj as makeDrawing, validateObj as validateDrawingObj } from '../src/drawing/model';

describe('fixed range volume profile', () => {
  const bar = (start: number, low: number, high: number, volume: number) => ({ start, open: low, high, low, close: high, volume });
  it('spreads volume over each bar’s range, finds the POC and a 70 % value area, only inside the time range', () => {
    const bars = [bar(0, 100, 101, 100), bar(60, 100, 110, 1000), bar(120, 104, 105, 5000), bar(180, 90, 120, 9999)];
    const p = rangeProfile(bars, 0, 120, 10)!;
    expect(p.bars).toBe(3); // the 4th bar is outside the range
    expect(p.lo).toBe(100);
    expect(p.step).toBeCloseTo(1, 9);
    expect(p.total).toBeCloseTo(6100, 6);
    expect(p.poc).toBeCloseTo(104.5, 9); // the 5000-volume bar's row
    expect(p.vaLo).toBeLessThanOrEqual(104);
    expect(p.vaHi).toBeGreaterThanOrEqual(105);
    const inVa = p.vols.reduce((s, v, r) => (p.lo + r * p.step >= p.vaLo - 1e-9 && p.lo + (r + 1) * p.step <= p.vaHi + 1e-9 ? s + v : s), 0);
    expect(inVa / p.total).toBeGreaterThanOrEqual(0.7);
    expect(rangeProfile(bars, 500, 600)).toBeUndefined();
  });

  it('is a two-point Projection tool that survives save / load', () => {
    const d = makeDrawing('frvp', [{ t: 0, p: 100 }, { t: 120, p: 110 }]);
    expect(validateDrawingObj(JSON.parse(JSON.stringify(d)))).toMatchObject({ kind: 'frvp', pts: [{ t: 0, p: 100 }, { t: 120, p: 110 }] });
  });
});
