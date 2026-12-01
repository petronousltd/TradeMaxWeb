import { describe, expect, it } from 'vitest';
import { REPORT_STRATEGIES } from '../src/report/strategies';
import { MORE_INPUTS_A } from '../src/report/strategyInputsMoreA';
import { isSection } from '../src/report/strategyInputs';
import type { BtTrade, SetupDraw } from '../src/report/metrics';
import { runKeyLevels, KEY_LEVELS_DEFAULTS } from '../src/indicators/keyLevels';
import { eiAtr } from '../src/ui/erlIrl/types';
import { amdCycleAdapter } from '../src/ui/erlIrl/adapters/amdCycle';
import { ALC_DEFAULTS, runAlchemist } from '../src/indicators/alchemist';
import { AL_DEFAULTS, runAlchemy } from '../src/indicators/tradingAlchemy';
import { runSevenPatterns } from '../src/indicators/sevenPatterns';
import { runHarmonics } from '../src/indicators/harmonicBook';

type Bar = { t: number; o: number; h: number; l: number; c: number; v: number };
// Seeded random walk with trends and volatility clusters (as tests/reportStrategies.test.ts).
function walk(n: number, tf: number, seed = 7): Bar[] {
  let a = seed;
  const rnd = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out: Bar[] = [];
  let p = 100;
  let drift = 0;
  const t0 = Date.UTC(2026, 9, 1);
  for (let i = 0; i < n; i++) {
    if (i % 150 === 0) drift = (rnd() - 0.5) * 0.08;
    const vol = 0.15 + 0.25 * Math.abs(Math.sin(i / 90));
    const o = p;
    const c = o + drift + (rnd() - 0.5) * vol * 2;
    out.push({ t: t0 + i * tf, o, h: Math.max(o, c) + rnd() * vol, l: Math.min(o, c) - rnd() * vol, c, v: 100 + rnd() * 900 });
    p = c;
  }
  return out;
}

const M = 60_000;
const strip = (ts: BtTrade[]) => ts.map(({ draw: _d, ...t }) => t);
const sorted = (ts: BtTrade[]) => [...ts].sort((x, y) => x.tFill - y.tFill);
/** The old trade() mapping (without draw), for the "display only" comparison. */
const tr = (bars: Bar[], x: { dir: 1 | -1; entry?: number; stop?: number; target?: number; iFill?: number; iExit?: number; r?: number; how?: string }): BtTrade | undefined => {
  if (x.iFill === undefined || x.iExit === undefined || !Number.isFinite(x.r) || x.entry === undefined || x.stop === undefined) return undefined;
  if (!((x.entry - x.stop) * x.dir > 0)) return undefined;
  const f = bars[x.iFill];
  const e = bars[Math.min(x.iExit, bars.length - 1)];
  if (!f || !e || e.t < f.t) return undefined;
  return { symbol: 'T', venue: 'V', dir: x.dir, entry: x.entry, sl: x.stop, tp: x.target !== undefined && Number.isFinite(x.target) ? x.target : undefined, r: x.r!, how: x.how ?? '', tFill: f.t, tExit: e.t };
};
const ok = (xs: Array<BtTrade | undefined>) => sorted(xs.filter((t): t is BtTrade => !!t));

/** Reference trades (the pre-drawing code paths) per strategy. */
const REF: Record<string, (bars: Bar[], tf: number) => BtTrade[]> = {
  'key-levels': (bars, tf) => {
    const atr = eiAtr(bars);
    return sorted(
      runKeyLevels(bars, { ...KEY_LEVELS_DEFAULTS })
        .events.filter((e) => (e.kind === 'reject' || e.kind === 'retest') && bars[e.i])
        .map((e) => {
          const b = bars[e.i];
          const a = atr[e.i] > 0 ? atr[e.i] : Math.max(b.h - b.l, Math.abs(b.c) * 1e-4);
          return { symbol: 'T', venue: 'V', dir: e.dir, entry: b.c, sl: b.c - e.dir * a, r: 0, how: `signal · ${e.kind}`, tFill: b.t + tf, tExit: b.t + tf };
        }),
    );
  },
  'amd-cycle': (bars, tf) => {
    const sig = amdCycleAdapter.signals({ bars, fp: [], symbol: 'T', barMs: tf, app: undefined as never } as Parameters<typeof amdCycleAdapter.signals>[0]) as Array<{ dir: 1 | -1; i: number; entry: number; stop: number }>;
    return sorted(sig.filter((s) => bars[s.i] && Number.isFinite(s.entry)).map((s) => ({ symbol: 'T', venue: 'V', dir: s.dir, entry: s.entry, sl: s.stop, r: 0, how: 'signal', tFill: bars[s.i].t + tf, tExit: bars[s.i].t + tf })));
  },
  alchemist: (bars) =>
    ok(
      runAlchemist(bars, { ...ALC_DEFAULTS })
        .setups.filter((s) => s.outcome === 'win' || s.outcome === 'loss' || s.outcome === 'timeout')
        .map((s) => tr(bars, { dir: s.dir, entry: s.entry, stop: s.stop, target: s.target, iFill: s.iFill, iExit: s.iExit, r: s.r, how: s.outcome })),
    ),
  alchemy: (bars) =>
    ok(
      runAlchemy('trendCatcher', { time: bars.map((b) => b.t), open: bars.map((b) => b.o), high: bars.map((b) => b.h), low: bars.map((b) => b.l), close: bars.map((b) => b.c) }, { ...AL_DEFAULTS })
        .trades.filter((t) => !t.open)
        .map((t) => tr(bars, { dir: t.dir, entry: t.entry, stop: t.stop0, iFill: t.i, iExit: t.exitI, r: t.r, how: t.tag })),
    ),
  'seven-patterns': (bars) =>
    ok(
      runSevenPatterns(bars, { enabled: { pin: true, inside: true, twobar: true, failure: true, pivot: false, naked: true, cpr: true }, trendFilter: false })
        .signals.filter((s) => !s.cancelled && s.outcome && s.confluence >= 1)
        .map((s) => tr(bars, { dir: s.dir, entry: s.entry, stop: s.stop, target: s.t2, iFill: s.fillI, iExit: s.outcome!.exitI, r: s.outcome!.r, how: s.outcome!.how })),
    ),
  harmonics: (bars) =>
    ok(
      runHarmonics(bars, { swingK: 2 })
        .signals.filter((s) => s.state === 'done' && !s.invalidated && s.outcome)
        .map((s) => tr(bars, { dir: s.dir, entry: s.entry, stop: s.stop, target: s.t2, iFill: s.entryI, iExit: s.outcome!.exitI, r: s.outcome!.r, how: s.outcome!.how })),
    ),
};

const finiteDraw = (d: SetupDraw) => {
  const nums = d.k === 'mark' ? [d.t, d.p] : d.k === 'zone' ? [d.t0, d.t1, d.p0, d.p1] : [d.t0, d.t1, d.p0, d.p1 ?? d.p0];
  return nums.every((x) => Number.isFinite(x)) && (d.k === 'mark' ? d.label.length > 0 : d.t1 >= d.t0);
};

describe('Report setup drawings (MoreA): display only, finite', () => {
  for (const [id, tf] of [['key-levels', 15 * M], ['amd-cycle', 15 * M], ['alchemist', 15 * M], ['alchemy', 15 * M], ['seven-patterns', 60 * M], ['harmonics', 60 * M]] as Array<[string, number]>) {
    it(id, () => {
      const st = REPORT_STRATEGIES.find((s) => s.id === id)!;
      const bars = walk(3000, tf);
      const ts = st.run(bars, 'T', 'V', tf);
      // Same trades as the code before the drawings (drawing is display only).
      expect(strip(ts)).toEqual(strip(REF[id](bars, tf)));
      const drawn = ts.filter((t) => t.draw?.length);
      expect(ts.length).toBeGreaterThan(0);
      expect(drawn.length).toBe(ts.length);
      for (const t of drawn) {
        expect(t.draw!.length).toBeLessThanOrEqual(8);
        for (const d of t.draw!) expect(finiteDraw(d)).toBe(true);
      }
    });
  }
  it('mtf-topdown is bias-only (no trades to draw)', () => {
    const st = REPORT_STRATEGIES.find((s) => s.id === 'mtf-topdown')!;
    expect(st.run(walk(200, 15 * M), 'T', 'V', 15 * M)).toEqual([]);
  });
});

describe('Report inputs (MoreA): every field is in its group defaults', () => {
  it('ids exist and field keys are defaults keys', () => {
    const ids = new Set(REPORT_STRATEGIES.map((s) => s.id));
    for (const si of MORE_INPUTS_A) {
      expect(ids.has(si.id)).toBe(true);
      for (const g of si.groups) {
        if (isSection(g)) continue;
        const def = g.defaults();
        for (const f of g.fields) expect(Object.prototype.hasOwnProperty.call(def, f.k), `${si.id} ${g.title} ${f.k}`).toBe(true);
      }
    }
    expect(MORE_INPUTS_A.map((s) => s.id).sort()).toEqual(['alchemist', 'alchemy', 'amd-cycle', 'harmonics', 'key-levels', 'mtf-topdown', 'seven-patterns', 'vwap-profile-rr']);
  });
});
