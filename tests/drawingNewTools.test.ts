import { describe, expect, it } from 'vitest';
import { makeObj, TOOL_BY_KIND, ToolKind, validateObj } from '../src/drawing/model';
import { hitObject, Prim, primitives, Proj } from '../src/drawing/primitives';

// Linear projection: 1 px per second, 1 px per price unit (y up = lower pixel).
const pr: Proj = { plotRight: 2000, priceBottom: 1000, tsToX: (t) => t / 1000, xToTs: (x) => x * 1000, pToY: (p) => 1000 - p, yToP: (y) => 1000 - y };
const bars = Array.from({ length: 200 }, (_, i) => ({ start: i * 10_000, open: 500 + i, high: 503 + i, low: 498 + i, close: 501 + i, volume: 10 }));
const ctx = { bars, barMs: 10_000 };
const P = (t: number, p: number) => ({ t: t * 1000, p });

const NEW: Array<[ToolKind, Array<{ t: number; p: number }>]> = [
  ['trendangle', [P(100, 500), P(200, 600)]],
  ['infoline', [P(100, 500), P(200, 550)]],
  ['pitchfan', [P(100, 500), P(200, 600), P(250, 450)]],
  ['fibwedge', [P(100, 500), P(200, 600), P(220, 480)]],
  ['fibspiral', [P(300, 500), P(340, 520)]],
  ['fibtimetrend', [P(100, 500), P(200, 600), P(250, 550)]],
  ['cypher', [P(100, 500), P(150, 600), P(200, 540), P(250, 640), P(300, 560)]],
  ['threedrives', [P(100, 500), P(150, 600), P(200, 560), P(250, 650), P(300, 610), P(350, 700)]],
  ['elliotttri', [P(100, 500), P(150, 600), P(200, 520), P(250, 590), P(300, 530), P(350, 580)]],
  ['elliottdbl', [P(100, 500), P(150, 450), P(200, 480), P(250, 430)]],
  ['elliotttpl', [P(100, 500), P(150, 450), P(200, 480), P(250, 430), P(300, 460), P(350, 410)]],
  ['forecast', [P(100, 600), P(400, 700)]],
  ['barspattern', [P(100, 600), P(300, 650), P(1500, 900)]],
  ['curve', [P(100, 500), P(200, 650), P(300, 500)]],
  ['doublecurve', [P(100, 500), P(200, 600), P(300, 500)]],
  ['signpost', [P(500, 600)]],
  ['comment', [P(500, 600)]],
  ['pricenote', [P(500, 600), P(560, 650)]],
];

const texts = (ps: Prim[]) => ps.filter((p): p is Extract<Prim, { k: 'text' }> => p.k === 'text').map((p) => p.text);

describe('TradingView-style drawing tools', () => {
  it('every new tool is in the toolbar, draws, can be clicked and survives save / load', () => {
    for (const [kind, pts] of NEW) {
      const def = TOOL_BY_KIND.get(kind);
      expect(def, kind).toBeDefined();
      expect(def!.n === pts.length || def!.n === 0, kind).toBe(true);
      const d = makeObj(kind, pts);
      const prims = primitives(d, pr, ctx);
      expect(prims.length, kind).toBeGreaterThan(0);
      // Clicking a drawn, hittable point selects it.
      const target = prims.find((p) => p.hit !== false && (p.k === 'seg' || p.k === 'poly' || p.k === 'quad' || p.k === 'ell'));
      if (target) {
        const at = target.k === 'seg' ? { x: (target.x0 + target.x1) / 2, y: (target.y0 + target.y1) / 2 } : target.k === 'poly' ? { x: target.pts[0], y: target.pts[1] } : target.k === 'quad' ? { x: target.x0, y: target.y0 } : target.k === 'ell' ? { x: target.cx + target.rx, y: target.cy } : { x: 0, y: 0 };
        expect(hitObject(d, at.x, at.y, pr, ctx, 8), kind).toBe(true);
      }
      expect(validateObj(JSON.parse(JSON.stringify(d)))?.kind, kind).toBe(kind);
    }
  });

  it('trend angle and info line report the angle, change and duration', () => {
    const ang = primitives(makeObj('trendangle', [P(100, 500), P(200, 600)]), pr, ctx);
    expect(texts(ang)).toContain('45.0°');
    const info = texts(primitives(makeObj('infoline', [P(100, 500), P(200, 550)]), pr, ctx))[0];
    expect(info).toMatch(/^\+50\.00 \(10\.00%\) · 10 bars, 1m 40s · 26\.6°$/);
  });

  it('trend-based fib time draws one vertical line per ratio from C, spaced by A→B', () => {
    const d = makeObj('fibtimetrend', [P(100, 500), P(200, 600), P(250, 550)]);
    const verts = primitives(d, pr, ctx).filter((p): p is Extract<Prim, { k: 'seg' }> => p.k === 'seg' && p.x0 === p.x1);
    const r3 = (x: number) => Math.round(x * 1000) / 1000;
    expect(verts.map((v) => r3(v.x0))).toEqual(d.levels!.map((lv) => r3(250 + lv * 100)));
  });

  it('forecast says reached when price touches the target by its time, missed when time ran out', () => {
    // Bars rise ~1 per bar from 500: the 600 target is touched around bar 100 (t = 1000 s).
    const hit = texts(primitives(makeObj('forecast', [P(200, 520), P(1500, 600)]), pr, ctx))[0];
    expect(hit).toMatch(/✓ reached/);
    const miss = texts(primitives(makeObj('forecast', [P(200, 520), P(300, 900)]), pr, ctx))[0];
    expect(miss).toMatch(/✗ missed/);
  });

  it('bars pattern pastes a copy of the source candles at the third point', () => {
    const d = makeObj('barspattern', [P(100, 600), P(300, 650), P(1500, 900)]);
    const prims = primitives(d, pr, ctx);
    const src = bars.filter((b) => b.start >= 100_000 && b.start <= 300_000);
    const wicks = prims.filter((p) => p.k === 'seg' && p.hit === false);
    expect(wicks).toHaveLength(src.length);
    // First pasted candle opens at the anchor price.
    const firstBody = prims.find((p): p is Extract<Prim, { k: 'poly' }> => p.k === 'poly' && !!p.fill)!;
    expect(firstBody.pts[1]).toBeCloseTo(pr.pToY(900));
  });

  it('cypher labels its defining ratios', () => {
    const t = texts(primitives(makeObj('cypher', [P(100, 500), P(150, 600), P(200, 540), P(250, 640), P(300, 560)]), pr, ctx));
    expect(t).toEqual(expect.arrayContaining(['AB/XA 0.600', 'XC/XA 1.400', 'CD/XC 0.571']));
  });
});
