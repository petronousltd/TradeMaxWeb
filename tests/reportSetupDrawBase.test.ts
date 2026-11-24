import { describe, expect, it } from 'vitest';
import type { CrtBar } from '../src/indicators/crt';
import { runAmdFractal } from '../src/indicators/amdFractal';
import { runCrtIrl } from '../src/indicators/crtIrl';
import { ENGULF_DEFAULTS, runEngulf } from '../src/indicators/engulfingBar';
import { ICC_DEFAULTS, runIcc } from '../src/indicators/icc';
import { runPoiCisd } from '../src/indicators/poiCisd';
import { runSniper, SNIPER_DEFAULTS } from '../src/indicators/sniperDemand';
import { runSweepsIfvg } from '../src/indicators/sweepsIfvg';
import type { BtTrade } from '../src/report/metrics';
import { REPORT_STRATEGIES } from '../src/report/strategies';
import { BASE_INPUTS } from '../src/report/strategyInputsBase';
import { isSection, type StoreGroup } from '../src/report/strategyInputs';
import { afPairOf, loadAmdFractalUi } from '../src/ui/amdFractalMount';
import { loadCrtIrlUi } from '../src/ui/crtIrlMount';
import { loadPoiCisdUi } from '../src/ui/poiCisdMount';
import { loadSweepsIfvgUi, sweepsIfvgParamsFor } from '../src/ui/sweepsIfvgMount';

// Seeded random walk with trends and volatility clusters (as in reportStrategies.test.ts).
function walk(n: number, tf: number, seed = 7): CrtBar[] {
  let a = seed;
  const rnd = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out: CrtBar[] = [];
  let p = 100;
  let drift = 0;
  const t0 = Date.UTC(2026, 9, 1);
  for (let i = 0; i < n; i++) {
    if (i % 150 === 0) drift = (rnd() - 0.5) * 0.08;
    const vol = 0.15 + 0.25 * Math.abs(Math.sin(i / 90));
    const o = p;
    const c = o + drift + (rnd() - 0.5) * vol * 2;
    const h = Math.max(o, c) + rnd() * vol;
    const l = Math.min(o, c) - rnd() * vol;
    out.push({ t: t0 + i * tf, o, h, l, c, v: 100 + rnd() * 900 } as CrtBar);
    p = c;
  }
  return out;
}

// ── The adapters as they were before the setup drawings (the reference: drawing must not change any trade) ──
interface Raw {
  dir: 1 | -1;
  entry?: number;
  sl?: number;
  tp?: number;
  r?: number;
  iFill?: number;
  iExit?: number;
  how?: string;
  status?: string;
}
const OPEN = new Set(['open', 'pending', 'indication', 'correction']);
function refTrades(bars: readonly CrtBar[], raws: Raw[]): BtTrade[] {
  const out: BtTrade[] = [];
  for (const x of raws) {
    if (x.status && OPEN.has(x.status)) {
      const last = bars[bars.length - 1];
      if (!last || x.entry === undefined || x.sl === undefined || !((x.entry - x.sl) * x.dir > 0)) continue;
      const f = x.iFill !== undefined ? bars[x.iFill] : undefined;
      const risk = Math.abs(x.entry - x.sl);
      out.push({ symbol: 'TEST', venue: 'Synthetic', dir: x.dir, entry: x.entry, sl: x.sl, tp: x.tp, r: f ? ((last.c - x.entry) * x.dir) / risk : 0, how: f ? 'open' : 'waiting', tFill: f ? f.t : last.t, tExit: last.t, open: true, pending: !f });
      continue;
    }
    if (!Number.isFinite(x.r) || x.iFill === undefined || x.iExit === undefined) continue;
    const f = bars[x.iFill];
    const e = bars[x.iExit];
    if (!f || !e || x.entry === undefined || x.sl === undefined) continue;
    out.push({ symbol: 'TEST', venue: 'Synthetic', dir: x.dir, entry: x.entry, sl: x.sl, tp: x.tp, r: x.r!, how: x.how ?? x.status ?? '', tFill: f.t, tExit: e.t });
  }
  return out.sort((a, b) => a.tFill - b.tFill);
}
const REF: Record<string, (bars: CrtBar[], tf: number) => BtTrade[]> = {
  'poi-cisd': (bars) => {
    const u = loadPoiCisdUi();
    return refTrades(bars, runPoiCisd(bars, u.htf, u.mtf, u.p).legs.filter((L) => L.trade).map((L) => ({ dir: L.dir, ...L.trade! })));
  },
  'crt-irl': (bars) => {
    const u = loadCrtIrlUi();
    return refTrades(bars, runCrtIrl(bars, u.htf, u.p).setups.filter((s) => s.trade && s.grade !== '—').map((s) => ({ dir: s.dir, ...s.trade!, tp: s.tp2 ?? s.tp1 })));
  },
  'amd-fractal': (bars, tf) => {
    const u = loadAmdFractalUi();
    const [ltf, htf] = afPairOf(u);
    return refTrades(bars, runAmdFractal(bars, ltf, htf, u.p, tf).candles.filter((k) => k.trade).map((k) => ({ ...k.trade!, how: k.trade!.how })));
  },
  sniper: (bars) => refTrades(bars, runSniper(bars, SNIPER_DEFAULTS).setups.map((s) => ({ dir: s.dir, entry: s.entry, sl: s.stop, tp: s.target, r: s.r, iFill: s.iFill, iExit: s.iExit, status: s.status }))),
  'sweeps-ifvg': (bars, tf) =>
    refTrades(bars, runSweepsIfvg(bars, sweepsIfvgParamsFor(loadSweepsIfvgUi(), 'TEST', tf)).signals.map((s) => ({ dir: s.dir, entry: s.entry, sl: s.stop, tp: s.target, r: s.r, iFill: s.iFill, iExit: s.iExit, status: s.status }))),
  engulf: (bars) => refTrades(bars, runEngulf(bars, ENGULF_DEFAULTS).setups.map((s) => ({ dir: s.dir, entry: s.entry, sl: s.stop, tp: s.target, r: s.r, iFill: s.iFill, iExit: s.iExit, status: s.status }))),
  icc: (bars) => {
    const { blackouts: _b, ...def } = ICC_DEFAULTS;
    return refTrades(bars, runIcc(bars, { ...def, blackouts: [] }).setups.map((s) => ({ dir: s.dir, entry: s.entry, sl: s.stop, tp: s.target, r: s.r, iFill: s.iEntry, iExit: s.iExit, status: s.phase })));
  },
};
const IDS = Object.keys(REF);

describe('Report setup drawings (base strategies): display only, well formed', () => {
  for (const id of IDS) {
    it(id, () => {
      const st = REPORT_STRATEGIES.find((s) => s.id === id)!;
      expect(st).toBeDefined();
      const tf = st.tfProblem(st.defaultTf) ? 5 * 60_000 : st.defaultTf;
      let drawn = 0;
      for (const seed of [7, 23]) {
        const bars = walk(4000, tf, seed);
        const ts = st.run(bars, 'TEST', 'Synthetic', tf);
        const t0 = bars[0].t;
        const t1 = bars[bars.length - 1].t + 7 * 86_400_000;
        for (const t of ts) {
          if (!t.draw) continue;
          drawn++;
          expect(t.draw.length).toBeGreaterThan(0);
          expect(t.draw.length).toBeLessThanOrEqual(8);
          for (const d of t.draw) {
            const times = d.k === 'mark' ? [d.t] : [d.t0, d.t1];
            const prices = d.k === 'mark' ? [d.p] : d.k === 'zone' ? [d.p0, d.p1] : [d.p0, ...(d.p1 !== undefined ? [d.p1] : [])];
            for (const x of times) {
              expect(Number.isFinite(x)).toBe(true);
              expect(x).toBeGreaterThanOrEqual(t0 - 31 * 86_400_000);
              expect(x).toBeLessThanOrEqual(t1);
            }
            for (const x of prices) expect(Number.isFinite(x)).toBe(true);
            if (d.k !== 'mark') expect(d.t1).toBeGreaterThanOrEqual(d.t0);
            if (d.k === 'mark') expect(d.label.length).toBeGreaterThan(0);
          }
        }
        // Removing the drawing leaves exactly the trades the adapter gave before.
        expect(ts.map(({ draw: _d, ...x }) => x)).toEqual(REF[id](bars, tf));
      }
      expect(drawn).toBeGreaterThan(0);
    });
  }
});

describe('Report ⚙ Inputs registry (base strategies)', () => {
  it('has an entry for each base strategy', () => {
    expect(BASE_INPUTS.map((x) => x.id).sort()).toEqual([...IDS].sort());
    for (const x of BASE_INPUTS) expect(REPORT_STRATEGIES.some((s) => s.id === x.id)).toBe(true);
  });
  for (const x of BASE_INPUTS) {
    it(`${x.id}: every field is a key of its group's defaults`, () => {
      for (const g of x.groups) {
        if (isSection(g)) continue;
        const sg = g as StoreGroup;
        const def = sg.defaults();
        expect(sg.key).toMatch(/^trademax\./);
        expect(sg.fields.length).toBeGreaterThan(0);
        for (const f of sg.fields) {
          expect(Object.keys(def)).toContain(f.k);
          const v = def[f.k];
          if (f.type === 'num') expect(typeof v).toBe('number');
          if (f.type === 'bool') expect(typeof v).toBe('boolean');
          if (f.type === 'select') expect(f.opts.some(([o]) => o === v)).toBe(true);
        }
      }
    });
  }
  it('the defaults are what the loaders give with nothing saved', () => {
    const loaded: Record<string, Record<string, unknown>> = {
      'trademax.poiCisd.v1': loadPoiCisdUi() as unknown as Record<string, unknown>,
      'trademax.crtIrl.v1': loadCrtIrlUi() as unknown as Record<string, unknown>,
      'trademax.amdFractal.v1': loadAmdFractalUi() as unknown as Record<string, unknown>,
      'trademax.sweepsIfvg.v1': loadSweepsIfvgUi() as unknown as Record<string, unknown>,
    };
    for (const x of BASE_INPUTS)
      for (const g of x.groups) {
        if (isSection(g)) continue;
        const sg = g as StoreGroup;
        const L = loaded[sg.key];
        if (!L) continue;
        const at = sg.path ? (L[sg.path] as Record<string, unknown>) : L;
        for (const f of sg.fields) expect(sg.defaults()[f.k]).toEqual(at[f.k]);
      }
  });
});
