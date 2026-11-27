import { describe, expect, it } from 'vitest';
import { REPORT_STRATEGIES } from '../src/report/strategies';
import { MORE_INPUTS_B } from '../src/report/strategyInputsMoreB';
import { isSection, StoreGroup } from '../src/report/strategyInputs';
import type { BtTrade } from '../src/report/metrics';
import { SECTIONS } from '../src/ui/indicatorSettings';
import { runBsTrading } from '../src/indicators/bsTrading';
import { runPristine } from '../src/indicators/pristineOptions';
import { DRSI_DEFAULTS, runDoubleRsi } from '../src/indicators/doubleRsi';
import type { DrtBar } from '../src/indicators/drt';
import { DEFAULT_PRED, runDrtPredictor } from '../src/indicators/drtPredictor';
import { DEFAULT_ORB, runOrb } from '../src/indicators/nyOrbFvg';
import { ORB930_DEFAULTS, runOrb930 } from '../src/indicators/orb930';
import { OTE_DEFAULTS, oteHtf, runFiveStepOte } from '../src/indicators/fiveStepOte';
import { runSessionIfvg, SLI_DEFAULTS } from '../src/indicators/sessionIfvg';
import { HD_DEFAULTS, runHaDoji } from '../src/indicators/haDoji';
import { DEFAULT_SP, runStructurePro, SpParams } from '../src/indicators/tmStructurePro';
import tmStudy from '../src/indicators/tmStructureStudy.json';
import { DEFAULT_PF, runPressureFlip } from '../src/indicators/pressureFlip';
import { DRT_UI_DEFAULTS, drtRun } from '../src/ui/drtMount';
import { DRT_HHLL_DEFAULTS, drtHhLlRun } from '../src/ui/drtHhLlMount';
import { DRT_PRED_DEFAULTS } from '../src/ui/drtPredictorMount';

type Bar = { t: number; o: number; h: number; l: number; c: number; v: number };
function walk(n: number, tf: number, seed = 11, dm = 1): Bar[] {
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
    if (i % 150 === 0) drift = (rnd() - 0.5) * 0.08 * dm;
    const vol = 0.15 + 0.25 * Math.abs(Math.sin(i / 90));
    const o = p;
    const c = o + drift + (rnd() - 0.5) * vol * 2;
    out.push({ t: t0 + i * tf, o, h: Math.max(o, c) + rnd() * vol, l: Math.min(o, c) - rnd() * vol, c, v: 100 + rnd() * 900 });
    p = c;
  }
  return out;
}

/** The trade the strategy produced before drawings existed (the strategiesMore.ts trade() helper, minus draw). */
function mk(bars: readonly Bar[], x: { dir: 1 | -1; entry?: number; stop?: number; target?: number; iFill?: number; iExit?: number; r?: number; how?: string }): BtTrade | undefined {
  if (x.iFill === undefined || x.iExit === undefined || !Number.isFinite(x.r) || x.entry === undefined || x.stop === undefined) return undefined;
  if (!((x.entry - x.stop) * x.dir > 0)) return undefined;
  const f = bars[x.iFill];
  const e = bars[Math.min(x.iExit, bars.length - 1)];
  if (!f || !e || e.t < f.t) return undefined;
  return { symbol: 'T', venue: 'V', dir: x.dir, entry: x.entry, sl: x.stop, tp: x.target !== undefined && Number.isFinite(x.target) ? x.target : undefined, r: x.r!, how: x.how ?? '', tFill: f.t, tExit: e.t };
}
const col = (xs: Array<BtTrade | undefined>) => xs.filter((t): t is BtTrade => !!t).sort((a, b) => a.tFill - b.tFill);
const ohlc = (b: readonly Bar[]) => b.map(({ t, o, h, l, c }) => ({ t, o, h, l, c }));

const M = 60_000;
const TM_STUDY = tmStudy as unknown as { timeframes: Record<string, { params: SpParams }> };
/** Expected trades per strategy (default settings: no localStorage in tests), from the engines directly. */
const EXPECTED: Record<string, { tf: number; n: number; seed?: number; dm?: number; run: (b: Bar[], tf: number) => BtTrade[] }> = {
  'bs-trading': { tf: 15 * M, n: 3000, dm: 4, run: (b) => col(runBsTrading(ohlc(b)).trades.filter((t) => t.outcome).map((t) => mk(b, { dir: t.side, entry: t.entry, stop: t.stop, target: t.t2, iFill: t.i, iExit: t.outcome!.exitI, r: t.outcome!.r, how: t.outcome!.how }))) },
  pristine: { tf: 60 * M, n: 3000, run: (b) => col(runPristine(ohlc(b), { htfMult: 5 }).signals.filter((s) => !s.cancelled && s.outcome).map((s) => mk(b, { dir: s.dir, entry: s.entry, stop: s.stop, target: s.t2, iFill: s.fillI, iExit: s.outcome!.exitI, r: s.outcome!.r, how: s.outcome!.how }))) },
  'double-rsi': { tf: 15 * M, n: 3000, run: (b) => col(runDoubleRsi(ohlc(b), { ...DRSI_DEFAULTS }).trades.filter((t) => t.outcome).map((t) => mk(b, { dir: t.dir, entry: t.entry, stop: t.stop, target: t.tp, iFill: t.i, iExit: t.outcome!.exitI, r: t.outcome!.r, how: t.outcome!.how }))) },
  ...Object.fromEntries(
    (['reversal', 'continuation'] as const).map((profile) => [
      profile === 'reversal' ? 'drt' : 'drt-cont',
      { tf: 60 * M, n: 3000, run: (b: Bar[]) => col(drtRun(ohlc(b) as DrtBar[], { ...DRT_UI_DEFAULTS, profile }).trades.filter((t) => t.how !== 'open').map((t) => mk(b, { dir: t.dir, entry: t.entry, stop: t.stop, target: t.target, iFill: t.i, iExit: t.exitI, r: t.r, how: t.how }))) },
    ]),
  ),
  'drt-hhll': { tf: 15 * M, n: 3000, run: (b, tf) => col(drtHhLlRun(ohlc(b) as DrtBar[], { ...DRT_HHLL_DEFAULTS }, tf).trades.filter((t) => t.how !== 'open').map((t) => mk(b, { dir: t.dir, entry: t.entry, stop: t.stop, target: t.target, iFill: t.i, iExit: t.exitI, r: t.r, how: t.how }))) },
  'drt-predictor': { tf: 15 * M, n: 3000, run: (b) => col(runDrtPredictor(ohlc(b) as DrtBar[], { ...DEFAULT_PRED, pivot: DRT_PRED_DEFAULTS.pivot, target: DRT_PRED_DEFAULTS.target, require9am: DRT_PRED_DEFAULTS.require9am }).signals.filter((s) => s.how !== 'open').map((s) => mk(b, { dir: s.dir, entry: s.entry, stop: s.stop, target: s.target, iFill: s.i, iExit: s.exitI, r: s.r, how: s.how }))) },
  'ny-orb': { tf: 5 * M, n: 6000, seed: 7, dm: 4, run: (b) => col(runOrb(ohlc(b), { ...DEFAULT_ORB, bounce: true }).map((d) => d.trade).filter((t): t is NonNullable<typeof t> => !!t && t.r !== undefined).map((t) => mk(b, { dir: t.dir, entry: t.entry, stop: t.stop, target: t.target, iFill: t.i, iExit: t.exitI, r: t.r, how: t.how }))) },
  'orb-930': { tf: M, n: 30000, seed: 5, dm: 4, run: (b) => col(runOrb930(ohlc(b), { ...ORB930_DEFAULTS }).map((d) => d.trade).filter((t): t is NonNullable<typeof t> => !!t && t.r !== undefined).map((t) => mk(b, { dir: t.dir, entry: t.entry, stop: t.stop, target: t.target, iFill: t.i, iExit: t.exitI, r: t.r, how: t.how }))) },
  'ote-5step': { tf: 5 * M, n: 12000, seed: 3, dm: 4, run: (b, tf) => col(runFiveStepOte(ohlc(b), { ...OTE_DEFAULTS, htf: oteHtf(tf, OTE_DEFAULTS.htf) }).setups.filter((s) => s.status === 'done' && s.fillI !== undefined && s.exitI !== undefined).map((s) => mk(b, { dir: s.dir, entry: s.entry, stop: s.stop, target: s.target, iFill: s.fillI, iExit: s.exitI, r: s.r, how: s.how }))) },
  'session-ifvg': { tf: M, n: 30000, seed: 9, dm: 4, run: (b) => col(runSessionIfvg(ohlc(b), { ...SLI_DEFAULTS }).flatMap((d) => d.setups.filter((s) => s.status === 'done' && s.invI !== undefined && s.exitI !== undefined).map((s) => mk(b, { dir: s.dir, entry: s.entry, stop: s.stop, target: s.target, iFill: s.invI, iExit: s.exitI, r: s.r, how: s.how })))) },
  'ha-doji': { tf: M, n: 6000, seed: 4, dm: 2, run: (b) => col(runHaDoji(ohlc(b), { ...HD_DEFAULTS }).trades.filter((t) => t.exitI !== undefined && t.r !== undefined).map((t) => mk(b, { dir: t.dir, entry: t.entry, stop: t.stop, target: t.target, iFill: t.i, iExit: t.exitI, r: t.r, how: t.how }))) },
  'tm-structure': { tf: 15 * M, n: 3000, run: (b) => col(runStructurePro(ohlc(b), { ...DEFAULT_SP, ...TM_STUDY.timeframes['15m'].params }).signals.filter((s) => s.result && !s.result.open).map((s) => mk(b, { dir: s.dir, entry: s.entry, stop: s.sl, target: s.tp[2], iFill: s.i, iExit: s.result!.exitI, r: s.result!.r, how: s.result!.stopped ? 'sl' : `tp${s.result!.hits}` }))) },
  'pressure-flip': {
    tf: 5 * M,
    n: 3000,
    run: (b) =>
      col(
        runPressureFlip(b, { mode: 'balanced', slMode: 'atr', rr: DEFAULT_PF.rr, atrMult: DEFAULT_PF.atrMult, optimizer: true, autoBest: true, useVolume: true, useRsi: true, oneTrade: true, cooldown: DEFAULT_PF.cooldown, tick: DEFAULT_PF.tick })
          .trades.filter((t) => t.result !== 'open')
          .map((t) => mk(b, { dir: t.dir, entry: t.entry, stop: t.sl, target: t.tp, iFill: t.i, iExit: t.exitI, r: t.result === 'win' ? t.rr : -1, how: t.result })),
      ),
  },
};

describe('Report setup drawings (MoreB strategies): display only', () => {
  for (const [id, ex] of Object.entries(EXPECTED)) {
    it(`${id}: drawings are finite and leave the trades unchanged`, () => {
      const st = REPORT_STRATEGIES.find((s) => s.id === id)!;
      expect(st).toBeTruthy();
      const bars = walk(ex.n, ex.tf, ex.seed, ex.dm);
      const got = st.run(bars, 'T', 'V', ex.tf);
      const stripped = got.map((t) => {
        const { draw: _d, ...rest } = t;
        return rest;
      });
      expect(stripped).toEqual(ex.run(bars, ex.tf));
      const lo = bars[0].t;
      const hi = bars[bars.length - 1].t;
      let drawn = 0;
      for (const t of got) {
        if (!t.draw) continue;
        drawn++;
        expect(t.draw.length).toBeGreaterThan(0);
        expect(t.draw.length).toBeLessThanOrEqual(8);
        for (const d of t.draw) {
          const ts = d.k === 'mark' ? [d.t] : [d.t0, d.t1];
          const ps = d.k === 'mark' ? [d.p] : d.k === 'zone' ? [d.p0, d.p1] : [d.p0, ...(d.p1 !== undefined ? [d.p1] : [])];
          for (const x of [...ts, ...ps]) expect(Number.isFinite(x)).toBe(true);
          for (const x of ts) {
            expect(x).toBeGreaterThanOrEqual(lo);
            expect(x).toBeLessThanOrEqual(hi);
          }
          if (d.k !== 'mark') expect(d.t1).toBeGreaterThanOrEqual(d.t0);
        }
      }
      expect(got.length).toBeGreaterThan(0);
      expect(drawn).toBeGreaterThan(0);
    });
  }
});

describe('Report ⚙ Inputs (MoreB registry)', () => {
  const ids = new Set(REPORT_STRATEGIES.map((s) => s.id));
  const sections = new Set(SECTIONS.map((s) => s.id));
  it('covers every strategy in scope', () => {
    expect(MORE_INPUTS_B.map((x) => x.id).sort()).toEqual(Object.keys(EXPECTED).sort());
  });
  for (const inp of MORE_INPUTS_B) {
    it(`${inp.id}: groups are valid`, () => {
      expect(ids.has(inp.id)).toBe(true);
      for (const g of inp.groups) {
        if (isSection(g)) {
          expect(sections.has(g.section)).toBe(true);
          continue;
        }
        const sg = g as StoreGroup;
        const def = sg.defaults();
        expect(sg.key).toMatch(/^trademax\./);
        for (const f of sg.fields) {
          expect(Object.prototype.hasOwnProperty.call(def, f.k)).toBe(true);
          if (f.type === 'select') expect(f.opts.some(([v]) => v === def[f.k])).toBe(true);
          if (f.type === 'bool') expect(typeof def[f.k]).toBe('boolean');
          if (f.type === 'num') expect(typeof def[f.k]).toBe('number');
        }
      }
    });
  }
});
