/**
 * More Report strategies: the other Indicators-tab engines that produce closed trades from plain candles, each run with
 * the settings saved by its indicator (same loading as src/ui/erlIrl/adapters/*). Merged into REPORT_STRATEGIES by
 * src/report/strategies.ts. Engines left out on purpose (their results could not be read accurately from candles):
 * GUNNER24 (only the latest move), CDX (records the best excursion, not the realised R), 151 Strategies (no stop → no
 * R), TM Confluence / order-flow tools (need footprint data), Liquidity Map plan (verdicts use the whole history).
 */
import { ALC_DEFAULTS, AlcParams, AlcResult, AlcSetup, runAlchemist } from '../indicators/alchemist';
import { runBsTrading } from '../indicators/bsTrading';
import { DRSI_DEFAULTS, drsiParamsFromInputs, DrsiParams, runDoubleRsi } from '../indicators/doubleRsi';
import type { DrtBar, DrtTrade } from '../indicators/drt';
import { DEFAULT_PRED, PredParams, runDrtPredictor } from '../indicators/drtPredictor';
import { HbSignal, runHarmonics } from '../indicators/harmonicBook';
import { INDICATOR_MAP } from '../indicators/library';
import { DEFAULT_ORB, runOrb } from '../indicators/nyOrbFvg';
import { hhmm, type Orb930Day, runOrb930 } from '../indicators/orb930';
import { loadOrb930 } from '../ui/orb930Mount';
import { oteHtf, oteLevel, type OteSetup, runFiveStepOte } from '../indicators/fiveStepOte';
import { loadOte5 } from '../ui/fiveStepOteMount';
import { runSessionIfvg, type SliDay, type SliSetup } from '../indicators/sessionIfvg';
import { loadSli } from '../ui/sessionIfvgMount';
import { runHaDoji, type HdTrade } from '../indicators/haDoji';
import { loadHd } from '../ui/haDojiMount';
import { DEFAULT_PF, PfParams, runPressureFlip } from '../indicators/pressureFlip';
import { runPristine } from '../indicators/pristineOptions';
import { runSevenPatterns, SP_SHORT, SpPattern, SpSignal } from '../indicators/sevenPatterns';
import { DEFAULT_SP, runStructurePro, SpParams } from '../indicators/tmStructurePro';
import tmStudy from '../indicators/tmStructureStudy.json';
import { AL_DEFAULTS, AlFamily, AlParams, AlResult, AlTrade, runAlchemy } from '../indicators/tradingAlchemy';
import { DRT_UI_DEFAULTS, drtRun, DrtSettings } from '../ui/drtMount';
import { DRT_HHLL_DEFAULTS, drtHhLlRun, DrtHhLlSettings } from '../ui/drtHhLlMount';
import { DRT_PRED_DEFAULTS, DrtPredSettings } from '../ui/drtPredictorMount';
import { savedInstanceInputs } from '../ui/erlIrl/adapters/eiShared';
import type { CrtBar } from '../indicators/crt';
import type { BtTrade, SetupDraw } from './metrics';
import type { BiasState, ReportStrategy } from './strategies';
import { analyzeTf, resampleBars } from '../indicators/mtf';
import { runKeyLevels } from '../indicators/keyLevels';
import { loadKeyLevelsUi } from '../ui/keyLevelsMount';
import { rrScan, runVwapProfile, vpSessionSpec } from '../indicators/vwapProfile';
import { loadVwapProfileUi } from '../ui/vwapProfileMount';
import type { RunCtx } from './strategies';
import { eiAtr } from '../ui/erlIrl/types';
import { amdCycleAdapter } from '../ui/erlIrl/adapters/amdCycle';
import type { EiAdapter } from '../ui/erlIrl/types';
import { DcBar, DcUnit, runDayCycle } from '../indicators/dayCycle';
import { loadDayCycleUi } from '../ui/dayCycleMount';
import { barMsOf, htfSwingLevels, htfTfsFor, runSpikeSniper, spikeGroup, spikeParamsFor, spikePrep } from '../indicators/spikeSniper';
import { blackoutWindows } from '../analysis/calendar';
import { resampleCrt, runCrtTf } from '../indicators/crt';
import { barAfter } from '../core/timeframes';
import { CRT_UI_DEFAULTS, crtParamsOf, type CrtSettings } from '../ui/crtMount';
import { crtLocCcys, loadCrtLocUi } from '../ui/crtLocMount';
import { BOE_DEFAULTS, BoeParams, runBoe } from '../indicators/boe';
import { crtLocLocName, CrtLocParams, runCrtLoc } from '../indicators/crtLoc';
import { sniperPipFor } from '../indicators/sniperDemand';

/**
 * Key Levels reject / retest events in one engine pass (the chart adapter re-runs it per event bar for exact stops: too
 * slow for a month of 1m). Events are causal; as a secondary only time, side and price matter (stop = 1 ATR, nominal).
 */
function keyLevelSignals(bars: readonly CrtBar[], symbol: string, venue: string, tf: number): BtTrade[] {
  try {
    const kb = bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: (b as CrtBar & { v?: number }).v ?? 0 }));
    const atr = eiAtr(kb);
    const res = runKeyLevels(kb, loadKeyLevelsUi().p);
    const zoneOf = new Map(res.zones.map((z) => [z.id, z]));
    const breaksOf = new Map<number, typeof res.events>();
    for (const x of res.events) if (x.kind === 'break') breaksOf.set(x.zone, [...(breaksOf.get(x.zone) ?? []), x]);
    return res.events
      .filter((e) => (e.kind === 'reject' || e.kind === 'retest') && bars[e.i])
      .map((e) => {
        const b = bars[e.i];
        const a = atr[e.i] > 0 ? atr[e.i] : Math.max(b.h - b.l, Math.abs(b.c) * 1e-4);
        // Drawing (as the Key Levels overlay): the zone from its first swing to the event bar, the reaction marker and,
        // for a retest, the break it retests. The zone's edges are its final ones (the chart draws the same); its role is
        // the one at the event (a bullish reaction = support then).
        const z = zoneOf.get(e.zone);
        const draw: SetupDraw[] = [];
        if (z && bars[z.i0] && z.top >= z.bottom) draw.push({ k: 'zone', t0: bars[z.i0].t, t1: b.t, p0: z.bottom, p1: z.top, tone: e.dir === 1 ? 'bull' : 'bear', label: e.dir === 1 ? 'Support' : 'Resistance' });
        if (e.kind === 'retest') {
          const br = (breaksOf.get(e.zone) ?? []).filter((x) => x.i < e.i).pop();
          if (br && bars[br.i]) draw.push({ k: 'mark', t: bars[br.i].t, p: br.price, label: 'Break', tone: 'key', below: br.dir === -1 });
        }
        draw.push({ k: 'mark', t: b.t, p: e.price, label: e.kind === 'retest' ? 'Retest' : 'Reject', tone: e.dir === 1 ? 'bull' : 'bear', below: e.dir === 1 });
        return { symbol, venue, dir: e.dir, entry: b.c, sl: b.c - e.dir * a, r: 0, how: `signal · ${e.kind}`, tFill: b.t + tf, tExit: b.t + tf, draw };
      })
      .sort((x, y) => x.tFill - y.tFill);
  } catch {
    return [];
  }
}

/** A chart indicator's ERL/IRL signals (known at the close of bar i) as secondary entries: confirmations / exits only. */
function signalsOf(ad: EiAdapter, bars: readonly CrtBar[], symbol: string, venue: string, tf: number): BtTrade[] {
  try {
    const eb = bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: (b as CrtBar & { v?: number }).v ?? 0 }));
    const sig = ad.signals({ bars: eb, fp: [], symbol, barMs: tf, app: undefined as never } as Parameters<EiAdapter['signals']>[0]) as Array<{ dir: 1 | -1; i: number; entry: number; stop: number }>;
    return sig
      .filter((s) => bars[s.i] && Number.isFinite(s.entry))
      .map((s) => ({ symbol, venue, dir: s.dir, entry: s.entry, sl: s.stop, r: 0, how: 'signal', tFill: bars[s.i].t + tf, tExit: bars[s.i].t + tf }))
      .sort((a, b) => a.tFill - b.tFill);
  } catch {
    return [];
  }
}

/**
 * AMD Cycle signals (the ERL/IRL adapter, unchanged) with each one's cycle drawn as the AMD Cycle overlay shows it: the
 * range swept (Asia range / prior 4H candle), the midnight / 4H open, the Judas sweeps and the displacement. The
 * cycles are run once more here (same settings, units and clock as the adapter) only for the drawing.
 */
function amdSignals(bars: readonly CrtBar[], symbol: string, venue: string, tf: number): BtTrade[] {
  const out = signalsOf(amdCycleAdapter, bars, symbol, venue, tf);
  if (!out.length) return out;
  try {
    const S = loadDayCycleUi();
    const db: DcBar[] = bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c }));
    const nowTs = bars[bars.length - 1].t + tf;
    const units: DcUnit[] = [];
    if (S.mode !== '4h' && tf <= 3_600_000) units.push('day');
    if (S.mode !== 'day' && tf < 4 * 3_600_000) units.push('4h');
    const drawOf = new Map<string, SetupDraw[]>();
    for (const unit of units)
      for (const c of runDayCycle(db, S.p, nowTs, unit).cycles) {
        const dp = c.disp;
        const rg = c.range;
        if (!dp || !rg || !bars[dp.i]) continue;
        const k = `${bars[dp.i].t + tf}|${dp.dir}`;
        if (drawOf.has(k)) continue;
        const day = unit === 'day';
        const d: SetupDraw[] = [];
        if (bars[rg.i0] && bars[rg.i1]) d.push({ k: 'zone', t0: bars[rg.i0].t, t1: bars[rg.i1].t, p0: rg.lo, p1: rg.hi, tone: 'key', label: day ? 'Asia' : 'Prior 4H' });
        if (c.refOpen !== undefined && c.iRef !== undefined && bars[c.iRef]) d.push({ k: 'line', t0: bars[c.iRef].t, t1: bars[dp.i].t, p0: c.refOpen, tone: 'info', dash: true, label: day ? 'Midnight open' : '4H open' });
        for (const w of c.sweeps.slice(0, 2)) if (bars[w.i]) d.push({ k: 'mark', t: bars[w.i].t, p: w.extreme, label: w.side === 'high' ? 'Judas▼' : 'Judas▲', tone: w.side === 'high' ? 'bear' : 'bull', below: w.side === 'low' });
        d.push({ k: 'mark', t: bars[dp.i].t, p: dp.close, label: dp.dir === 1 ? 'D↑' : 'D↓', tone: dp.dir === 1 ? 'bull' : 'bear', below: dp.dir === -1 });
        drawOf.set(k, d);
      }
    return out.map((t) => {
      const d = drawOf.get(`${t.tFill}|${t.dir}`);
      return d ? { ...t, draw: d } : t;
    });
  } catch {
    return out;
  }
}

/** Bar open time of index i (clamped), for setup drawings. */
const tAt = (bars: readonly CrtBar[], i: number): number => bars[Math.max(0, Math.min(i, bars.length - 1))].t;
const toneOf = (dir: number): 'bull' | 'bear' => (dir === 1 ? 'bull' : 'bear');

/** Alchemist SMC setup as its overlay draws it: POI, sweep, shift line, the shift-leg FVG, the dealing-range 0.5. */
function alchemistDraw(bars: readonly CrtBar[], r: AlcResult, s: AlcSetup): SetupDraw[] {
  const d: SetupDraw[] = [];
  const tS = tAt(bars, s.iShift);
  d.push({ k: 'line', t0: tAt(bars, s.iTouch), t1: tS, p0: s.poi.price, tone: 'key', label: `POI ${s.poi.type}` });
  d.push({ k: 'mark', t: tAt(bars, s.iSweep), p: s.sweepPrice, label: 'Swept', tone: 'key', below: s.dir === 1 });
  d.push({ k: 'line', t0: tAt(bars, s.iSweep), t1: tS, p0: s.shiftLevel, tone: 'info', dash: true, label: 'Shift' });
  if (s.fvg && s.fvg.hi > s.fvg.lo) d.push({ k: 'zone', t0: tAt(bars, s.fvg.i), t1: tAt(bars, s.iFill ?? s.fvg.i), p0: s.fvg.lo, p1: s.fvg.hi, tone: toneOf(s.dir), label: 'FVG' });
  const eq = (r.drHi[s.iShift] + r.drLo[s.iShift]) / 2;
  if (Number.isFinite(eq)) d.push({ k: 'line', t0: tAt(bars, s.iTouch), t1: tS, p0: eq, tone: 'info', dash: true, label: 'EQ' });
  return d;
}

/** Alchemy trade as its overlay draws it: the family's lines into the entry, entry -> exit, and each scale-out. */
function alchemyDraw(bars: readonly CrtBar[], r: AlResult, t: AlTrade): SetupDraw[] {
  const d: SetupDraw[] = [];
  for (const ln of r.lines.slice(0, 3)) {
    if (!Number.isFinite(ln.values[t.i])) continue;
    let j = Math.max(0, t.i - 10);
    while (j < t.i && !Number.isFinite(ln.values[j])) j++;
    if (j === t.i) continue;
    d.push({ k: 'line', t0: tAt(bars, j), t1: tAt(bars, t.i), p0: ln.values[j], p1: ln.values[t.i], tone: 'info', dash: !!ln.dash, label: ln.title });
  }
  if (Number.isFinite(t.exitPx)) d.push({ k: 'line', t0: tAt(bars, t.i), t1: tAt(bars, t.exitI), p0: t.entry, p1: t.exitPx, tone: t.r >= 0 ? 'bull' : 'bear', dash: true });
  for (const x of t.exits.slice(0, 3)) if (Number.isFinite(x.price)) d.push({ k: 'mark', t: tAt(bars, x.i), p: x.price, label: x.reason.length <= 10 ? x.reason : x.reason.split(' ')[0], tone: 'key', below: t.dir === -1 });
  return d;
}

/** 7 Patterns setup as its overlay draws it: the pattern bars, its anchors (nose, mother, 1 / 2...), the naked trendline, 1R. */
function sevenDraw(bars: readonly CrtBar[], s: SpSignal): SetupDraw[] {
  const d: SetupDraw[] = [];
  const i0 = Math.max(0, Math.min(s.i, ...s.marks.map((m) => m.i)));
  let hi = -Infinity;
  let lo = Infinity;
  for (let j = i0; j <= s.i && j < bars.length; j++) {
    hi = Math.max(hi, bars[j].h);
    lo = Math.min(lo, bars[j].l);
  }
  if (hi >= lo) d.push({ k: 'zone', t0: tAt(bars, i0), t1: tAt(bars, s.i), p0: lo, p1: hi, tone: toneOf(s.dir), label: SP_SHORT[s.pat] });
  for (const m of s.marks.slice(0, 4)) if (m.label) d.push({ k: 'mark', t: tAt(bars, m.i), p: m.p, label: m.label, tone: toneOf(s.dir), below: m.p <= (bars[m.i]?.l ?? m.p) });
  if (s.line) d.push({ k: 'line', t0: tAt(bars, s.line.i0), t1: tAt(bars, s.line.i1), p0: s.line.p0, p1: s.line.p1, tone: toneOf(s.dir), dash: true });
  if (s.fillI !== undefined && s.outcome && Number.isFinite(s.t1)) d.push({ k: 'line', t0: tAt(bars, s.fillI), t1: tAt(bars, s.outcome.exitI), p0: s.t1, tone: 'info', dash: true, label: '1R' });
  return d;
}

/** Harmonic pattern as its overlay draws it: the legs X-A-B-C-D (each labelled at its start), D, and the PRZ. */
function harmonicDraw(bars: readonly CrtBar[], h: HbSignal): SetupDraw[] {
  const d: SetupDraw[] = [];
  const pts = h.points.slice(-6);
  if (!pts.length) return d;
  for (let k = 0; k + 1 < pts.length; k++) d.push({ k: 'line', t0: tAt(bars, pts[k].i), t1: tAt(bars, pts[k + 1].i), p0: pts[k].p, p1: pts[k + 1].p, tone: 'key', label: pts[k].label });
  const last = pts[pts.length - 1];
  d.push({ k: 'mark', t: tAt(bars, last.i), p: last.p, label: last.label, tone: toneOf(h.dir), below: h.dir === 1 });
  const cI = [...pts].reverse().find((p) => p.label === 'C' || p.label === 'B')?.i ?? last.i;
  if (h.prz[1] >= h.prz[0]) d.push({ k: 'zone', t0: tAt(bars, cI), t1: tAt(bars, h.entryI ?? last.i), p0: h.prz[0], p1: h.prz[1], tone: toneOf(h.dir), label: 'PRZ' });
  return d;
}

const M = 60_000;
const H = 60 * M;
const tfName = (ms: number) => (ms >= H ? `${ms / H}h` : `${ms / M}m`);
const store = <T>(key: string): Partial<T> => {
  try {
    return JSON.parse(localStorage.getItem(key) ?? '{}') as Partial<T>;
  } catch {
    return {};
  }
};

/** One closed trade (bar indices) → BtTrade; undefined when it is not usable. */
function trade(bars: readonly CrtBar[], symbol: string, venue: string, x: { dir: 1 | -1; entry?: number; stop?: number; target?: number; iFill?: number; iExit?: number; r?: number; how?: string; draw?: SetupDraw[] }): BtTrade | undefined {
  if (x.iFill === undefined || x.iExit === undefined || !Number.isFinite(x.r) || x.entry === undefined || x.stop === undefined) return undefined;
  if (!((x.entry - x.stop) * x.dir > 0)) return undefined;
  const f = bars[x.iFill];
  const e = bars[Math.min(x.iExit, bars.length - 1)];
  if (!f || !e || e.t < f.t) return undefined;
  return { symbol, venue, dir: x.dir, entry: x.entry, sl: x.stop, tp: x.target !== undefined && Number.isFinite(x.target) ? x.target : undefined, r: x.r!, how: x.how ?? '', tFill: f.t, tExit: e.t, ...(x.draw?.length ? { draw: x.draw } : {}) };
}
const collect = (out: Array<BtTrade | undefined>) => out.filter((t): t is BtTrade => !!t).sort((a, b) => a.tFill - b.tFill);
const ohlc = (bars: readonly CrtBar[]) => bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c }));
const any = (): string => '';

const SP_ON: Record<SpPattern, boolean> = { pin: true, inside: true, twobar: true, failure: true, pivot: false, naked: true, cpr: true };
const TM_STUDY = tmStudy as unknown as { timeframes: Record<string, { params: SpParams }> };
const TM_TF: Record<number, string> = { 300_000: '5m', 900_000: '15m', 3_600_000: '1h', 14_400_000: '4h' };

/** Top-down bias (1D + 4H, as the Top-down MTF panel) at every 4H close, from closed candles only. */
export function topDownBias(bars: readonly CrtBar[], tf: number): BiasState {
  const H4 = 4 * H;
  const D = 24 * H;
  const ex = bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: 0 }));
  const d1 = resampleBars(ex, D);
  const h4 = resampleBars(ex, H4);
  const out: BiasState = { t: [], d: [], c: [] };
  let di = 0;
  let cur = 0;
  for (let k = 0; k < h4.length; k++) {
    const close = h4[k].t + H4; // the bias is known when this 4H candle closes
    while (di < d1.length && d1[di].t + D <= close) di++;
    const rd = analyzeTf('1D', d1.slice(Math.max(0, di - 300), di));
    const r4 = analyzeTf('4H', h4.slice(Math.max(0, k - 300), k + 1));
    let d = 0;
    if (rd && r4) {
      const s = rd.score + r4.score;
      d = s >= 3 && rd.score > 0 && r4.score > 0 ? 1 : s <= -3 && rd.score < 0 && r4.score < 0 ? -1 : 0;
    }
    if (d !== cur || !out.t.length) {
      // The chart bar that closes with this 4H candle: the state applies from its close, at its close price.
      const j = bars.findIndex((b) => b.t + tf >= close);
      if (j < 0) break;
      out.t.push(bars[j].t + tf);
      out.d.push(d);
      out.c.push(bars[j].c);
      cur = d;
    }
  }
  return out;
}

/**
 * VWAP + Session Profile 1:1 RR boxes over the whole period, with the indicator's saved settings (session, σ, value
 * area, RR rules). The Report has candles only: the profile spreads each candle's volume over its high–low (volume 1 per
 * candle when the venue gives none), and the "feed session" is the CME trading day (18:00 New York).
 */
function vwapProfileTrades(bars: CrtBar[], symbol: string, venue: string, _tf: number, ctx?: RunCtx): BtTrade[] {
  if (bars.length < 10) return [];
  const S = loadVwapProfileUi();
  const vb = bars.map((b) => {
    const v = (b as CrtBar & { v?: number }).v;
    return { start: b.t, open: b.o, high: b.h, low: b.l, close: b.c, volume: v !== undefined && v > 0 ? v : 1 };
  });
  // Row guess from the first candle only (a later price would leak the future into every level).
  const px = bars[0].c;
  const row = ctx?.tick && ctx.tick > 0 ? ctx.tick : 10 ** (Math.floor(Math.log10(Math.abs(px) || 1)) - 4);
  const spec = vpSessionSpec(S.session, { tz: 'America/New_York', sessionStart: '18:00' }, { tz: S.customTz, start: S.customStart, hours: S.customHours });
  const res = runVwapProfile(vb, spec, row, S.p);
  const { boxes } = rrScan(vb, res, row, S.p, S.rr, vb.length, Infinity);
  return collect(
    boxes
      .filter((b) => b.outcome !== 'open')
      .map((b) =>
        trade(bars, symbol, venue, {
          dir: b.dir,
          entry: b.entry,
          stop: b.stop,
          target: b.target,
          iFill: b.i,
          iExit: b.end,
          r: b.outcome === 'win' ? S.rr.rr : -1,
          how: `${b.outcome === 'win' ? 'target' : 'stop'} · ${b.levels.join(' + ')}`,
          draw: [{ k: 'zone', t0: bars[b.i].t, t1: bars[b.end].t, p0: b.entry, p1: b.target, tone: 'bull', label: `${b.dir === 1 ? 'Long' : 'Short'} ${b.levels.join('+')}` }, { k: 'zone', t0: bars[b.i].t, t1: bars[b.end].t, p0: b.entry, p1: b.stop, tone: 'bear' }],
        }),
      ),
  );
}

export const MORE_STRATEGIES: ReportStrategy[] = [
  {
    id: 'vwap-profile-rr',
    name: 'VWAP + Session Profile (1:1 RR box)',
    group: 'Sessions',
    about: () => {
      const S = loadVwapProfileUi();
      const sides = S.rr.longs && S.rr.shorts ? 'longs + shorts' : S.rr.longs ? 'longs only' : S.rr.shorts ? 'shorts only' : 'no side switched on';
      const how = S.rr.mode === 'rejection' ? `Rejection of ${S.rr.minConfluence}+ stacked levels` : 'Limit at the level on the retest, target the next level';
      return `${how} (VAH/VAL/POC, previous session, VWAP, ±σ) → 1:${S.rr.rr} box, ${sides}. Your VWAP + VP settings.`;
    },
    defaultTf: 5 * M,
    tfProblem: (tf) => (tf <= H ? '' : 'needs a timeframe of 1h or below (session profile)'),
    run: vwapProfileTrades,
  },
  {
    id: 'key-levels',
    name: 'Key Levels (reject / retest)',
    group: 'Filters (secondary)',
    about: () => 'Secondary only: a reject or retest of a key level in the trade’s direction confirms it; one the other way exits it. Your Key Levels settings.',
    defaultTf: 15 * M,
    secondaryOnly: true,
    tfProblem: any,
    run: keyLevelSignals,
  },
  {
    id: 'amd-cycle',
    name: 'AMD Cycle',
    group: 'Filters (secondary)',
    about: () => 'Secondary only: the AMD price-cycle signals (accumulation → manipulation → distribution) confirm or exit the primary. Your AMD Cycle settings.',
    defaultTf: 15 * M,
    secondaryOnly: true,
    tfProblem: any,
    run: amdSignals,
  },
  {
    id: 'mtf-topdown',
    name: 'Top-down MTF (1D → 4H bias)',
    group: 'Filters (secondary)',
    about: () => 'Secondary only: the Top-down MTF bias from the 1D + 4H swing structure (bullish / bearish / neutral). Confluence = trade with the bias; exit = leave when it flips against the trade.',
    defaultTf: 15 * M,
    warmDays: 60,
    tfProblem: (tf) => (tf < 4 * H ? '' : 'needs a timeframe below 4H'),
    run: () => [],
    state: (bars, tf) => topDownBias(bars, tf),
  },
  {
    id: 'alchemist',
    name: 'Alchemist SMC',
    group: 'Liquidity & SMC',
    about: () => 'POI touch → liquidity sweep → shift entries with its stop and target. Your Alchemist settings.',
    defaultTf: 15 * M,
    tfProblem: (tf) => {
      const htf = ({ ...ALC_DEFAULTS, ...(store<{ q: AlcParams }>('trademax.alchemy.v1').q ?? {}) } as AlcParams).htfMs;
      return tf < htf ? '' : `needs a timeframe below its ${tfName(htf)} structure`;
    },
    run: (bars, symbol, venue) => {
      const q: AlcParams = { ...ALC_DEFAULTS, ...(store<{ q: AlcParams }>('trademax.alchemy.v1').q ?? {}) };
      const res = runAlchemist(ohlc(bars), q);
      return collect(
        res.setups
          .filter((s) => s.outcome === 'win' || s.outcome === 'loss' || s.outcome === 'timeout')
          .map((s) => trade(bars, symbol, venue, { dir: s.dir, entry: s.entry, stop: s.stop, target: s.target, iFill: s.iFill, iExit: s.iExit, r: s.r, how: s.outcome, draw: alchemistDraw(bars, res, s) })),
      );
    },
  },
  {
    id: 'alchemy',
    name: 'Alchemy strategies',
    group: 'Trend & momentum',
    about: () => `Trading Alchemy family "${String(store<{ fam: AlFamily }>('trademax.alchemy.v1').fam ?? 'trendCatcher')}" with its scale-outs. Your Alchemy settings.`,
    defaultTf: 15 * M,
    tfProblem: any,
    run: (bars, symbol, venue) => {
      const st = store<{ fam: AlFamily; p: AlParams }>('trademax.alchemy.v1');
      const fam = (st.fam ?? 'trendCatcher') as AlFamily;
      const cols = { time: bars.map((b) => b.t), open: bars.map((b) => b.o), high: bars.map((b) => b.h), low: bars.map((b) => b.l), close: bars.map((b) => b.c) };
      const res = runAlchemy(fam, cols, { ...AL_DEFAULTS, ...(st.p ?? {}) });
      return collect(
        res.trades
          .filter((t) => !t.open)
          .map((t) => trade(bars, symbol, venue, { dir: t.dir, entry: t.entry, stop: t.stop0, iFill: t.i, iExit: t.exitI, r: t.r, how: t.tag, draw: alchemyDraw(bars, res, t) })),
      );
    },
  },
  {
    id: 'seven-patterns',
    name: '7 Patterns (Floyd)',
    group: 'Patterns',
    about: () => 'Pin bar, inside bar, two-bar, failure, naked, closing-price reversal: book entry, stop and 2R. Your 7 Patterns switches.',
    defaultTf: 60 * M,
    tfProblem: any,
    run: (bars, symbol, venue) => {
      const S = store<{ sp: Partial<Record<SpPattern, boolean>>; spTrend: boolean; spMinConf: number }>('trademax.bookPatterns.v1');
      const minConf = S.spMinConf ?? 1;
      return collect(
        runSevenPatterns(ohlc(bars), { enabled: { ...SP_ON, ...(S.sp ?? {}) }, trendFilter: S.spTrend ?? false })
          .signals.filter((s) => !s.cancelled && s.outcome && s.confluence >= minConf)
          .map((s) => trade(bars, symbol, venue, { dir: s.dir, entry: s.entry, stop: s.stop, target: s.t2, iFill: s.fillI, iExit: s.outcome!.exitI, r: s.outcome!.r, how: s.outcome!.how, draw: sevenDraw(bars, s) })),
      );
    },
  },
  {
    id: 'harmonics',
    name: 'Harmonics',
    group: 'Patterns',
    about: () => 'Gartley, bat, butterfly, crab… entered at D in the reversal zone, book stop and targets. Your Harmonics swing size.',
    defaultTf: 60 * M,
    tfProblem: any,
    run: (bars, symbol, venue) => {
      const swingK = store<{ hbSwing: number }>('trademax.bookPatterns.v1').hbSwing ?? 2;
      return collect(
        runHarmonics(ohlc(bars), { swingK })
          .signals.filter((s) => s.state === 'done' && !s.invalidated && s.outcome)
          .map((s) => trade(bars, symbol, venue, { dir: s.dir, entry: s.entry, stop: s.stop, target: s.t2, iFill: s.entryI, iExit: s.outcome!.exitI, r: s.outcome!.r, how: s.outcome!.how, draw: harmonicDraw(bars, s) })),
      );
    },
  },
  {
    id: 'bs-trading',
    name: 'BS Trading (supply & demand)',
    group: 'Liquidity & SMC',
    about: () => 'Supply / demand zone entries (limit or confirmation) with scale-out targets. Your BS Trading settings.',
    defaultTf: 15 * M,
    tfProblem: any,
    run: (bars, symbol, venue) => {
      const res = runBsTrading(ohlc(bars));
      const zones = new Map(res.zones.map((z) => [z.id, z]));
      return collect(
        res.trades
          .filter((t) => t.outcome)
          .map((t) => trade(bars, symbol, venue, { dir: t.side, entry: t.entry, stop: t.stop, target: t.t2, iFill: t.i, iExit: t.outcome!.exitI, r: t.outcome!.r, how: t.outcome!.how, draw: bsDraw(bars, t, zones.get(t.zone)) })),
      );
    },
  },
  {
    id: 'pristine',
    name: 'Pristine (Velez)',
    group: 'Patterns',
    about: () => 'Velez reversal bars after a run (COG / bottoming / topping tails), stop entry, 2 targets. Your Pristine settings.',
    defaultTf: 60 * M,
    tfProblem: any,
    run: (bars, symbol, venue) => {
      const htfMult = store<{ htfMult: number }>('trademax.optionTactics.v1').htfMult ?? 5;
      return collect(
        runPristine(ohlc(bars), { htfMult })
          .signals.filter((s) => !s.cancelled && s.outcome)
          .map((s) => trade(bars, symbol, venue, { dir: s.dir, entry: s.entry, stop: s.stop, target: s.t2, iFill: s.fillI, iExit: s.outcome!.exitI, r: s.outcome!.r, how: s.outcome!.how, draw: pristineDraw(bars, s) })),
      );
    },
  },
  {
    id: 'double-rsi',
    name: 'Double RSI',
    group: 'Trend & momentum',
    about: () => 'Slow / fast RSI pullback entries, stop beyond the pullback. Your Double RSI pane inputs.',
    defaultTf: 15 * M,
    tfProblem: any,
    run: (bars, symbol, venue) => {
      const def = INDICATOR_MAP.get('doubleRsi');
      const inp = def ? savedInstanceInputs(def)[0] : undefined;
      const p: DrsiParams = inp ? drsiParamsFromInputs(inp) : { ...DRSI_DEFAULTS };
      return collect(
        runDoubleRsi(ohlc(bars), p)
          .trades.filter((t) => t.outcome)
          .map((t) => trade(bars, symbol, venue, { dir: t.dir, entry: t.entry, stop: t.stop, target: t.tp, iFill: t.i, iExit: t.outcome!.exitI, r: t.outcome!.r, how: t.outcome!.how, draw: drsiDraw(bars, t) })),
      );
    },
  },
  ...(['reversal', 'continuation'] as const).map(
    (profile): ReportStrategy => ({
      id: profile === 'reversal' ? 'drt' : 'drt-cont',
      name: profile === 'reversal' ? 'DRT on chart · reversal' : 'DRT on chart · continuation',
      group: 'DRT',
      about: () => (profile === 'reversal' ? 'Dealing range raid → close through the 25DRT, limit entries, DRL / DRH stop.' : 'Type 1 continuation: limit at the 25 / 50 / 75DRT retrace.') + ' Your DRT settings (runs only when it is the profile your DRT window uses, as on the chart).',
      // The DRT window's own timeframe (default 4H, the best tested one).
      get defaultTf() {
        return Number(store<DrtSettings>('trademax.drt.v1').tf) > 0 ? Number(store<DrtSettings>('trademax.drt.v1').tf) : DRT_UI_DEFAULTS.tf;
      },
      // The chart runs only the saved profile: the other one is not what the chart shows, so it is skipped.
      tfProblem: () => {
        const saved = store<DrtSettings>('trademax.drt.v1').profile ?? DRT_UI_DEFAULTS.profile;
        return saved === profile ? '' : `your DRT window uses the ${saved} profile (switch it there to test ${profile})`;
      },
      run: (bars, symbol, venue) => {
        const S: DrtSettings = { ...DRT_UI_DEFAULTS, ...store<DrtSettings>('trademax.drt.v1'), profile };
        const res = drtRun(ohlc(bars) as DrtBar[], S);
        return collect(res.trades.filter((t: DrtTrade) => t.how !== 'open').map((t: DrtTrade) => trade(bars, symbol, venue, { dir: t.dir, entry: t.entry, stop: t.stop, target: t.target, iFill: t.i, iExit: t.exitI, r: t.r, how: t.how, draw: drtDraw(bars, t) })));
      },
    }),
  ),
  {
    id: 'drt-hhll',
    name: 'DRT HH/LL',
    group: 'DRT',
    about: () => 'Higher-high / lower-low dealing ranges with the higher-timeframe filter. Your DRT HH/LL settings.',
    // The DRT HH/LL window's own timeframe (default 1H).
    get defaultTf() {
      return Number(store<DrtHhLlSettings>('trademax.drtHhLl.v1').tf) > 0 ? Number(store<DrtHhLlSettings>('trademax.drtHhLl.v1').tf) : DRT_HHLL_DEFAULTS.tf;
    },
    tfProblem: any,
    run: (bars, symbol, venue, tf) => {
      const S: DrtHhLlSettings = { ...DRT_HHLL_DEFAULTS, ...store<DrtHhLlSettings>('trademax.drtHhLl.v1') };
      const res = drtHhLlRun(ohlc(bars) as DrtBar[], S, tf);
      const lab = new Map(res.swings.map((w) => [`${w.kind}${w.i}`, w.label]));
      return collect(res.trades.filter((t) => t.how !== 'open').map((t) => trade(bars, symbol, venue, { dir: t.dir, entry: t.entry, stop: t.stop, target: t.target, iFill: t.i, iExit: t.exitI, r: t.r, how: t.how, draw: hhllDraw(bars, t, lab) })));
    },
  },
  {
    id: 'drt-predictor',
    name: 'DRT Predictor',
    group: 'DRT',
    about: () => 'Order-block entries toward the 50 / 25 / 75 DRT. Your DRT Predictor settings.',
    // The DRT Predictor window's own timeframe (default 4H, the best tested one).
    get defaultTf() {
      return Number(store<DrtPredSettings>('trademax.drtPredictor.v1').tf) > 0 ? Number(store<DrtPredSettings>('trademax.drtPredictor.v1').tf) : DRT_PRED_DEFAULTS.tf;
    },
    tfProblem: any,
    run: (bars, symbol, venue) => {
      const S: DrtPredSettings = { ...DRT_PRED_DEFAULTS, ...store<DrtPredSettings>('trademax.drtPredictor.v1') };
      const p: PredParams = { ...DEFAULT_PRED, pivot: S.pivot, target: S.target, require9am: S.require9am };
      return collect(
        runDrtPredictor(ohlc(bars) as DrtBar[], p)
          .signals.filter((s) => s.how !== 'open')
          .map((s) => trade(bars, symbol, venue, { dir: s.dir, entry: s.entry, stop: s.stop, target: s.target, iFill: s.i, iExit: s.exitI, r: s.r, how: s.how, draw: predDraw(bars, s) })),
      );
    },
  },
  {
    id: 'ny-orb',
    name: '9:00 scalp (NY 9 AM ORB FVG)',
    group: 'Sessions',
    about: () => 'New York 9:00 opening range, the FVG outside it, entry with its stop and target. Your 9:00 scalp settings.',
    defaultTf: M,
    tfProblem: (tf) => (tf <= 5 * M ? '' : 'built for 1m–5m charts'),
    run: (bars, symbol, venue) => {
      const bounce = store<{ bounce: boolean }>('trademax.nyOrb.v1').bounce ?? true;
      return collect(
        runOrb(ohlc(bars), { ...DEFAULT_ORB, bounce })
          .filter((d) => !!d.trade && d.trade.r !== undefined)
          .map((d) => {
            const t = d.trade!;
            return trade(bars, symbol, venue, { dir: t.dir, entry: t.entry, stop: t.stop, target: t.target, iFill: t.i, iExit: t.exitI, r: t.r, how: t.how, draw: orbDraw(bars, d) });
          }),
      );
    },
  },
  {
    id: 'orb-930',
    name: '9:30 Opening Range (FVG break · engulf · 3R)',
    group: 'Sessions',
    about: () => {
      const p = loadOrb930().p;
      return `${hhmm(p.start)}–${hhmm(p.start + p.rangeMin)} ${p.tz === 'UTC' ? 'UTC' : p.tz} range; a break that leaves an FVG, price digs into it, the next candle engulfs that candle → entry, stop beyond them, ${p.rr}R target; entries until ${hhmm(p.lastEntry)}. Your 9:30 ORB settings.`;
    },
    defaultTf: M,
    tfProblem: (tf) => (tf <= 5 * M ? '' : 'built for 1m–5m charts'),
    run: (bars, symbol, venue) =>
      collect(
        runOrb930(ohlc(bars), loadOrb930().p)
          .filter((d) => !!d.trade && d.trade.r !== undefined)
          .map((d) => {
            const t = d.trade!;
            return trade(bars, symbol, venue, { dir: t.dir, entry: t.entry, stop: t.stop, target: t.target, iFill: t.i, iExit: t.exitI, r: t.r, how: t.how, draw: orb930Draw(bars, d) });
          }),
      ),
  },
  {
    id: 'ote-5step',
    name: '5-Step OTE (HTF imbalance · sweep · BOS · 71 %)',
    group: 'Liquidity & SMC',
    warmDays: 3,
    about: () => {
      const p = loadOte5().p;
      return `Key level = a higher-timeframe imbalance (${p.htf ? `${p.htf / 3_600_000}H` : 'auto HTF'}); a liquidity sweep into it, a break of structure, the range high → low, a limit at ${Math.round(p.entry * 1000) / 10} %, stop beyond the high, target ${p.targetR > 0 ? `${p.targetR}R` : p.target === 0 ? 'the range low' : `${p.target * 100} %`}. Your 5-Step OTE settings.`;
    },
    defaultTf: 5 * M,
    tfProblem: (tf) => (tf <= 15 * M ? '' : 'built for 1m–15m charts (the key level is a higher timeframe)'),
    run: (bars, symbol, venue, tf) => {
      const p = loadOte5().p;
      const res = runFiveStepOte(ohlc(bars), { ...p, htf: oteHtf(tf, p.htf) });
      return collect(
        res.setups
          .filter((s) => s.status === 'done' && s.fillI !== undefined && s.exitI !== undefined)
          .map((s) => trade(bars, symbol, venue, { dir: s.dir, entry: s.entry, stop: s.stop, target: s.target, iFill: s.fillI, iExit: s.exitI, r: s.r, how: s.how, draw: ote5Draw(bars, s) })),
      );
    },
  },
  {
    id: 'session-ifvg',
    name: 'Session Liquidity + IFVG (Asia / London sweep → London high)',
    group: 'Sessions',
    warmDays: 2,
    about: () => {
      const p = loadSli().p;
      return `Asia / London highs and lows (${p.tz === 'UTC' ? 'UTC' : p.tz}); ${p.needOther ? 'one Asia extreme taken, then the other' : 'an Asia extreme'} swept; the FVG of that leg inverted by a close → entry, stop just beyond the FVG, target the London high / low (min ${p.minRR}R). Your Session IFVG settings.`;
    },
    defaultTf: M,
    tfProblem: (tf) => (tf <= 5 * M ? '' : 'built for 1m–5m charts'),
    run: (bars, symbol, venue) =>
      collect(
        runSessionIfvg(ohlc(bars), loadSli().p).flatMap((d) =>
          d.setups
            .filter((s) => s.status === 'done' && s.invI !== undefined && s.exitI !== undefined)
            .map((s) => trade(bars, symbol, venue, { dir: s.dir, entry: s.entry, stop: s.stop, target: s.target, iFill: s.invI, iExit: s.exitI, r: s.r, how: s.how, draw: sliDraw(bars, d, s) })),
        ),
      ),
  },
  {
    id: 'ha-doji',
    name: '1m Heikin-Ashi Doji Scalper (100 EMA · clean pullback · doji)',
    group: 'Trend & momentum',
    about: () => {
      const p = loadHd().p;
      return `Heikin-Ashi candles and the ${p.emaLen} EMA: above it buys only, below it sells only; ${p.minPull}+ clean pullback candles (no wick on the trend side), then a doji bigger than ${p.sizeRule === 'all' ? 'all' : 'one'} of the last ${p.sizeN} → entry at its close, stop beyond its wick, ${p.rr}:1 target. Your HA Doji settings.`;
    },
    defaultTf: M,
    tfProblem: (tf) => (tf <= 5 * M ? '' : 'built for the 1-minute chart (1m–5m)'),
    run: (bars, symbol, venue) => {
      const b = ohlc(bars);
      const res = runHaDoji(b, loadHd().p);
      return collect(
        res.trades
          .filter((t) => t.exitI !== undefined && t.r !== undefined)
          .map((t) => trade(bars, symbol, venue, { dir: t.dir, entry: t.entry, stop: t.stop, target: t.target, iFill: t.i, iExit: t.exitI, r: t.r, how: t.how, draw: hdDraw(bars, res.ha, t) })),
      );
    },
  },
  {
    id: 'tm-structure',
    name: 'TM Structure Pro',
    group: 'Trend & momentum',
    about: () => 'Market-structure breaks with the ribbon, three targets with the scale-out plan. The tested version for the timeframe (or your settings).',
    defaultTf: 15 * M,
    tfProblem: any,
    run: (bars, symbol, venue, tf) => {
      const S = store<{ tested: boolean; trigger: SpParams['trigger']; pivot: number; tpMode: SpParams['tpMode']; slMode: SpParams['slMode'] }>('trademax.tmStructure.v1');
      const tested = S.tested !== false && TM_TF[tf] ? TM_STUDY.timeframes?.[TM_TF[tf]] : undefined;
      const p: SpParams = tested
        ? { ...DEFAULT_SP, ...tested.params }
        : { ...DEFAULT_SP, ...(S.trigger ? { trigger: S.trigger } : {}), ...(S.pivot ? { pivot: S.pivot } : {}), ...(S.tpMode ? { tpMode: S.tpMode } : {}), ...(S.slMode ? { slMode: S.slMode } : {}) };
      const res = runStructurePro(ohlc(bars), p);
      const brk = new Map(res.breaks.map((b) => [b.i, b]));
      return collect(
        res.signals
          .filter((s) => s.result && !s.result.open)
          .map((s) => trade(bars, symbol, venue, { dir: s.dir, entry: s.entry, stop: s.sl, target: s.tp[2], iFill: s.i, iExit: s.result!.exitI, r: s.result!.r, how: s.result!.stopped ? 'sl' : `tp${s.result!.hits}`, draw: tmsDraw(bars, s, brk.get(s.i), res.swings, p.pivot) })),
      );
    },
  },
  {
    id: 'pressure-flip',
    name: 'Pressure flip (CPFE)',
    group: 'Trend & momentum',
    about: () => 'Pressure-flip reversals at the signal close, ATR / wick stop, one R target (auto best as on the chart). Your Pressure flip settings.',
    defaultTf: 5 * M,
    tfProblem: any,
    run: (bars, symbol, venue, _tf, ctx) => {
      const S = store<{ mode: PfParams['mode']; slMode: PfParams['slMode']; rr: number; atrMult: number; autoBest: boolean; useVolume: boolean; useRsi: boolean; oneTrade: boolean; cooldown: number }>('trademax.pressureFlip.v1');
      const autoBest = S.autoBest ?? true;
      const r = runPressureFlip(
        bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: (b as CrtBar & { v?: number }).v ?? 0 })),
        {
          mode: S.mode ?? 'balanced',
          slMode: S.slMode ?? 'atr',
          rr: S.rr ?? DEFAULT_PF.rr,
          atrMult: S.atrMult ?? DEFAULT_PF.atrMult,
          optimizer: autoBest,
          autoBest,
          useVolume: S.useVolume ?? true,
          useRsi: S.useRsi ?? true,
          oneTrade: S.oneTrade ?? true,
          cooldown: S.cooldown ?? DEFAULT_PF.cooldown,
          // The chart's tick (its row size): the symbol's price increment, as the venue lists it.
          tick: ctx?.tick && ctx.tick > 0 ? ctx.tick : DEFAULT_PF.tick,
        },
      );
      // No R field: a win pays its planned R:R, a loss −1R.
      return collect(r.trades.filter((t) => t.result !== 'open').map((t) => trade(bars, symbol, venue, { dir: t.dir, entry: t.entry, stop: t.sl, target: t.tp, iFill: t.i, iExit: t.exitI, r: t.result === 'win' ? t.rr : -1, how: t.result, draw: pfDraw(bars, t, r.spine) })));
    },
  },
  {
    id: 'spike-sniper',
    name: 'Spike Sniper (synthetics)',
    group: 'Liquidity & SMC',
    about: () =>
      'Synthetic markets only (Deriv Boom / Crash / Jump / Step / Volatility, Weltrade SyntX): a return to a level where spikes started or ended repeatedly → trade the next spike, entry at the next open, stop beyond the level. Your Spike Sniper settings, or the walk-forward tuned ones per family (tuned on older history: a backtest over that history is partly in-sample).',
    defaultTf: M,
    tfProblem: (tf, symbol) => (symbol !== undefined && !spikeGroup(symbol) ? 'synthetic markets only (Deriv synthetics, Weltrade SyntX)' : tf > 15 * M ? 'built for 1m–15m charts' : ''),
    needs: (tf, symbol) => {
      const g = spikeGroup(symbol);
      const p = g ? spikeParamsFor(g.key, store('trademax.spikeSniper.v1')) : undefined;
      if (!p || (p.htfEntry === 'off' && p.htfExit === 'off')) return {};
      // As the chart loads it (spikeSniperMount HTF_COUNT): 1H 300, 4H 200, 1D 150 candles.
      const n: Record<number, number> = { [H]: 300, [4 * H]: 200, [24 * H]: 150 };
      return { htf: htfTfsFor(tf).map((x) => ({ tf: x, count: n[x] ?? 200 })) };
    },
    run: (bars, symbol, venue, _tf, ctx) => {
      const g = spikeGroup(symbol);
      if (!g) return [];
      const p = spikeParamsFor(g.key, store('trademax.spikeSniper.v1'));
      const ob = ohlc(bars);
      // The chart's HTF swing levels: real higher-timeframe history merged with the chart's own completed candles.
      const prep = spikePrep(ob, p.win);
      if (p.htfEntry !== 'off' || p.htfExit !== 'off') prep.htf = htfSwingLevels(ob, htfTfsFor(barMsOf(ob)), 3, ctx?.ext);
      const r = runSpikeSniper(ob, p, g.family, prep);
      return collect(
        r.trades
          .filter((t) => t.status === 'win' || t.status === 'loss' || t.status === 'timeout')
          .map((t) => {
            const t0 = tAt(bars, t.born);
            const tx = tAt(bars, t.iExit!);
            const draw: SetupDraw[] = [
              { k: 'line', t0, t1: tx, p0: t.level, tone: 'key', label: `Spike level ×${t.touches}` },
              { k: 'zone', t0: tAt(bars, t.i), t1: tx, p0: t.level + p.tolK * t.scale, p1: t.level - p.tolK * t.scale, tone: toneOf(t.dir), label: t.dir === 1 ? 'Next spike ↑' : 'Next spike ↓' },
              { k: 'mark', t: tAt(bars, t.i), p: t.dir === 1 ? bars[t.i].l : bars[t.i].h, label: 'Return', tone: toneOf(t.dir), below: t.dir === 1 },
              { k: 'line', t0: tAt(bars, t.iFill), t1: tx, p0: t.target, tone: 'bull', dash: true, label: 'TP' },
              { k: 'line', t0: tAt(bars, t.iFill), t1: tx, p0: t.stop, tone: 'bear', dash: true, label: 'SL' },
            ];
            if (t.spikeHit !== undefined) draw.push({ k: 'mark', t: tx, p: t.dir === 1 ? bars[t.iExit!].h : bars[t.iExit!].l, label: t.spikeHit ? 'Spike came' : 'No spike', tone: 'info', below: t.dir !== 1 });
            return trade(bars, symbol, venue, { dir: t.dir, entry: t.entry, stop: t.stop, target: t.target, iFill: t.iFill, iExit: t.iExit, r: t.r, how: t.status, draw });
          }),
      );
    },
  },
  {
    id: 'crt-pro',
    name: 'CRT on chart (CRT Pro)',
    group: 'Liquidity & SMC',
    about: () => {
      const S = crtProStore();
      return `Candle range theory on your CRT on chart timeframes (${crtProTfs(S, 0).map(tfName).join(' / ')}): C2 sweeps C1's high / low and closes back inside; entries from the CRT Fibo / iFVG / demand / golden-zone models you have on, TP1 → TP2 with the partial. Your CRT settings, with real higher-timeframe candles as on the chart. Note: the engine counts the stop when an entry's fill candle also reaches its targets, so results are understated (≈ −0.1R a trade on random prices).`;
    },
    defaultTf: 5 * M,
    // Its engine (indicators/crt.ts manage) counts the stop when the fill candle also reaches TP1, and fills a late
    // limit at the limit price: on random prices it loses ≈0.1R a trade — results here (and on the chart) are understated.
    knownBias: 'conservative',
    tfProblem: (tf) => (crtProTfs(crtProStore(), tf).length ? '' : 'needs a timeframe below your CRT on chart timeframes'),
    // As the chart's CRT window loads it: 400 candles of each CRT timeframe.
    needs: (tf) => ({ htf: crtProTfs(crtProStore(), tf).map((x) => ({ tf: x, count: 400 })) }),
    run: (bars, symbol, venue, tf, ctx) => {
      const S = crtProStore();
      const p = crtParamsOf(S);
      const ob = ohlc(bars);
      const end = ob.length ? ob[ob.length - 1].t + tf : 0;
      const idx = (t: number) => {
        let lo = 0;
        let hi = ob.length - 1;
        while (lo < hi) {
          const m = (lo + hi + 1) >> 1;
          if (ob[m].t <= t) lo = m;
          else hi = m - 1;
        }
        return lo;
      };
      const out: Array<BtTrade | undefined> = [];
      for (const ctf of crtProTfs(S, tf)) {
        // The chart's source: the venue's real candles of that timeframe, else the chart's own bars resampled.
        const src = ctx?.ext?.[ctf]?.length ? ctx.ext[ctf] : resampleCrt(ob, ctf);
        const closedTf = src.filter((b) => barAfter(b.t, ctf) <= end);
        const res = runCrtTf(ctf, closedTf, ob, p);
        for (const s of res.setups)
          for (const e of s.entries) {
            if (e.r === undefined || e.tFill === undefined || e.tEnd === undefined) continue;
            const draw: SetupDraw[] = [
              { k: 'line', t0: s.t1, t1: e.tEnd, p0: s.crh, tone: 'key', label: `CRH ${tfName(ctf)}` },
              { k: 'line', t0: s.t1, t1: e.tEnd, p0: s.crl, tone: 'key', label: `CRL ${tfName(ctf)}` },
              { k: 'mark', t: s.t2, p: s.sweep, label: 'Sweep', tone: toneOf(s.dir), below: s.dir === 1 },
              { k: 'zone', t0: e.tShown, t1: e.tFill, p0: e.top, p1: e.bot, tone: toneOf(s.dir), label: e.model },
              { k: 'line', t0: e.tFill, t1: e.tEnd, p0: s.tp1, tone: 'bull', dash: true, label: 'TP1' },
              { k: 'line', t0: e.tFill, t1: e.tEnd, p0: s.tp2, tone: 'bull', dash: true, label: 'TP2' },
            ];
            out.push(trade(bars, symbol, venue, { dir: s.dir, entry: e.limit, stop: s.sl, target: s.tp2, iFill: idx(e.tFill), iExit: idx(e.tEnd), r: e.r, how: `${tfName(ctf)} ${e.model} · ${e.how ?? ''}`, draw }));
          }
      }
      return collect(out);
    },
  },
  {
    id: 'boe',
    name: 'BOE (scalping 4H · 15m · 1m)',
    group: 'Liquidity & SMC',
    warmDays: 20,
    about: () => {
      const S = boeStore();
      return `Bias ${tfName(S.biasTf)}: candle sweep in a ${tfName(S.biasTf)} IRL, targets the previous ${tfName(S.biasTf)} low / high and the ERL (neutral once taken) · orderflow ${tfName(S.ofTf)}: sweep + structure shift → ${tfName(S.ofTf)} IRL · entry on the chart: balanced price range or sweep → MSS → FVG, stop beyond the swing, 1:${S.p.rr}. Your BOE settings.`;
    },
    defaultTf: M,
    tfProblem: (tf) => {
      const S = boeStore();
      return tf < S.ofTf && S.ofTf % tf === 0 ? '' : `needs a timeframe below its ${tfName(S.ofTf)} order flow (1m is the model's)`;
    },
    // As the chart's BOE window loads it: 200 bias-TF and 600 orderflow-TF candles of real history.
    needs: () => {
      const S = boeStore();
      return { htf: [{ tf: S.biasTf, count: 200 }, { tf: S.ofTf, count: 600 }] };
    },
    run: (bars, symbol, venue, _tf, ctx) => {
      const S = boeStore();
      const pip = S.p.pip > 0 ? S.p.pip : sniperPipFor(symbol, bars[0]?.c ?? 1);
      const r = runBoe(ohlc(bars), { ...S.p, pip }, { biasTf: S.biasTf, ofTf: S.ofTf, extBias: ctx?.ext?.[S.biasTf], extOf: ctx?.ext?.[S.ofTf] });
      const out: Array<BtTrade | undefined> = [];
      for (const B of r.biases)
        for (const T of B.trades) {
          if (T.status !== 'closed' || T.iFill === undefined || T.iExit === undefined) continue;
          const tx = tAt(bars, T.iExit);
          const tFill = tAt(bars, T.iFill);
          const d = B.dir;
          const draw: SetupDraw[] = [
            { k: 'zone', t0: B.irl.t, t1: tx, p0: B.irl.top, p1: B.irl.bot, tone: 'key', label: `${tfName(S.biasTf)} IRL` },
            { k: 'mark', t: B.tSweep, p: B.sweepPrice, label: B.kind === 'irl-erl' ? `${tfName(S.biasTf)} sweep` : 'ERL swept', tone: toneOf(d), below: d === 1 },
            { k: 'line', t0: B.tSweep, t1: tx, p0: B.target, tone: toneOf(d), dash: true, label: B.kind === 'irl-erl' ? 'ERL' : `${tfName(S.biasTf)} IRL` },
            { k: 'zone', t0: T.of.t, t1: tx, p0: T.of.top, p1: T.of.bot, tone: toneOf(d), label: `${tfName(S.ofTf)} IRL` },
            { k: 'zone', t0: tAt(bars, Math.max(0, T.zone.i - 2)), t1: tFill, p0: T.zone.top, p1: T.zone.bot, tone: toneOf(d), label: T.model === 'bpr' ? 'BPR' : 'FVG' },
          ];
          if (B.shift) draw.push({ k: 'line', t0: B.ofSweep?.t ?? B.shift.t, t1: B.shift.t, p0: B.shift.level, tone: 'info', label: `${tfName(S.ofTf)} shift` });
          if (T.mss) draw.push({ k: 'line', t0: tAt(bars, Math.max(0, T.mss.i - 10)), t1: tAt(bars, T.mss.i), p0: T.mss.level, tone: 'info', dash: true, label: 'MSS' });
          out.push(trade(bars, symbol, venue, { dir: d, entry: T.entry, stop: T.sl, target: T.tp, iFill: T.iFill, iExit: T.iExit, r: T.r, how: `${T.model} · ${T.how}`, draw }));
        }
      return collect(out);
    },
  },
  {
    id: 'crt-loc',
    name: 'CRT·Loc (CRT model + location)',
    group: 'Liquidity & SMC',
    warmDays: 30,
    about: () => {
      const S = crtLocStore();
      const p = S.p;
      return `CRT on ${tfName(S.tf)} candles: the next candle sweeps the range's high / low and closes back inside${p.rangeMode === 'poi' ? ` — at a ${[p.useSD && 'supply / demand zone', p.usePB && 'pullback (Fib 50–78.6)', p.useML && 'major level'].filter(Boolean).join(' / ')}` : p.rangeMode === 'ny' ? ' — the candle before the NY open' : ''}${p.trendMode === 'with' ? ', with the trend' : ''} · entry: ${p.entryMode === 'market' ? 'market on the sweep close' : p.entryMode === 'wick' ? 'wick rejection from the FVG' : p.entryMode === 'deepest' ? 'deepest FVG' : 'first FVG after the sweep'}, stop beyond the ${p.slMode}, target ${p.tpMode === 'range' ? 'the opposite end' : 'the next liquidity'}${p.partial ? `, ${p.partialPct}% at 1:${p.partialR}` : ''}. Your CRT·Loc settings, with the chart’s real higher-timeframe history and news blackout (the calendar holds the current week only).`;
    },
    defaultTf: 5 * M,
    tfProblem: (tf) => {
      const S = crtLocStore();
      return tf < S.tf && S.tf % tf === 0 ? '' : `needs a timeframe below its ${tfName(S.tf)} CRT candle (5m for 1H)`;
    },
    // As the chart's CRT·Loc window loads it: 400 CRT-TF, 300 context-TF and 60 daily candles; its news blackout.
    needs: () => {
      const S = crtLocStore();
      return { htf: [{ tf: S.tf, count: 400 }, ...(S.ctxTf !== S.tf ? [{ tf: S.ctxTf, count: 300 }] : []), { tf: 24 * H, count: 60 }], news: S.p.news };
    },
    run: (bars, symbol, venue, _tf, ctx) => {
      const S = crtLocStore();
      const pip = S.p.pip > 0 ? S.p.pip : sniperPipFor(symbol, bars[0]?.c ?? 1);
      // The chart's news blackout: high-impact events of the symbol's currencies ± newsMin.
      const cc = crtLocCcys(symbol);
      const blackouts = S.p.news ? blackoutWindows((ctx?.news ?? []).filter((e) => cc.includes(e.currency)), S.newsMin, S.newsMin).map((w) => ({ from: w.from, to: w.to })) : [];
      const r = runCrtLoc(ohlc(bars), { ...S.p, pip }, { tf: S.tf, ctxTf: S.ctxTf, ext: ctx?.ext?.[S.tf], extCtx: ctx?.ext?.[S.ctxTf], extDaily: ctx?.ext?.[24 * H], blackouts });
      const out: Array<BtTrade | undefined> = [];
      for (const T of r.trades) {
        if (T.status !== 'closed' || T.iFill === undefined || T.iExit === undefined) continue;
        const X = r.setups[T.si];
        const tx = tAt(bars, T.iExit);
        const tFill = tAt(bars, T.iFill);
        const d = X.dir;
        const draw: SetupDraw[] = [
          { k: 'line', t0: X.tRange, t1: tx, p0: X.crh, tone: 'key', label: 'CRH' },
          { k: 'line', t0: X.tRange, t1: tx, p0: X.crl, tone: 'key', label: 'CRL' },
          { k: 'mark', t: X.tRange, p: d === -1 ? X.crl : X.crh, label: 'Range', tone: 'info', below: d === -1 },
          { k: 'mark', t: X.tSweep, p: X.sweepPrice, label: `Sweep${X.ct ? ' (CT)' : ''}`, tone: toneOf(d), below: d === 1 },
        ];
        if (T.zone) draw.push({ k: 'zone', t0: tAt(bars, T.zone.i0), t1: tFill, p0: T.zone.top, p1: T.zone.bot, tone: toneOf(d), label: 'FVG' });
        if (X.sd) draw.push({ k: 'zone', t0: X.sd.t, t1: tx, p0: X.sd.top, p1: X.sd.bot, tone: 'info', label: d === -1 ? 'Supply' : 'Demand' });
        if (X.level) draw.push({ k: 'line', t0: X.tRange, t1: tx, p0: X.level.price, tone: 'info', dash: true, label: `Major level ×${X.level.touches}` });
        if (X.fib)
          for (const v of [0.5, 0.618, 0.786]) draw.push({ k: 'line', t0: Math.min(X.fib.tHi, X.fib.tLo), t1: tx, p0: d === 1 ? X.fib.hi - v * (X.fib.hi - X.fib.lo) : X.fib.lo + v * (X.fib.hi - X.fib.lo), tone: 'key', dash: true, label: `${(v * 100).toFixed(1)}%` });
        if (S.p.partial) draw.push({ k: 'line', t0: tFill, t1: tx, p0: T.oneR, tone: 'info', dash: true, label: `Close ${S.p.partialPct}% at 1:${S.p.partialR}` });
        const where = X.locs.map((l) => crtLocLocName(l, d)).join(' + ') || 'any candle';
        out.push(trade(bars, symbol, venue, { dir: d, entry: T.entry, stop: T.sl, target: T.tp, iFill: T.iFill, iExit: T.iExit, r: T.r, how: `${where} · ${T.how}`, draw }));
      }
      return collect(out);
    },
  },
];

/** The CRT·Loc window's saved settings (src/ui/crtLocMount.ts, key trademax.crtLoc.v1) as the Report reads them. */
function crtLocStore(): { tf: number; ctxTf: number; newsMin: number; p: CrtLocParams } {
  // The window's own loader (with its migration of older saves), so the Report reads exactly what the chart uses.
  const u = loadCrtLocUi();
  return { tf: u.tf, ctxTf: u.ctxTf, newsMin: u.newsMin, p: u.p };
}

/** The CRT on chart (CRT Pro) window's saved settings (src/ui/crtMount.ts, key trademax.crt.v1), merged as it does. */
function crtProStore(): CrtSettings {
  return { ...CRT_UI_DEFAULTS, ...store<CrtSettings>('trademax.crt.v1') };
}
/** Its enabled CRT timeframes above the chart's (as crtMount's enabledTfs). */
function crtProTfs(S: CrtSettings, chartTf: number): number[] {
  const out: number[] = [];
  for (const [t, on] of [[S.tf1, S.show1], [S.tf2, S.show2], [S.tf3, S.show3]] as Array<[number, boolean]>) if (on && t > chartTf && !out.includes(t)) out.push(t);
  return out.sort((a, b) => a - b);
}

/** The BOE window's saved settings (src/ui/boeMount.ts, key trademax.boe.v1) as the Report reads them. */
function boeStore(): { biasTf: number; ofTf: number; p: BoeParams } {
  const s = store<{ biasTf: number; ofTf: number; p: Partial<BoeParams> }>('trademax.boe.v1');
  return { biasTf: Number(s.biasTf) > 0 ? Number(s.biasTf) : 4 * H, ofTf: Number(s.ofTf) > 0 ? Number(s.ofTf) : 15 * M, p: { ...BOE_DEFAULTS, ...(s.p ?? {}) } };
}

// ── Setup drawings for bs-trading … pressure-flip: what each tool's chart overlay draws for that setup, from the
// engine's own result objects. Display only: never changes a trade's values or which trades are produced. ──
type BsTradeB = import('../indicators/bsTrading').BsTrade;
type BsZoneB = import('../indicators/bsTrading').BsZone;
type PvSignalB = import('../indicators/pristineOptions').PvSignal;
type DrsiTradeB = import('../indicators/doubleRsi').DrsiTrade;
type PredSignalB = import('../indicators/drtPredictor').PredSignal;
type OrbDayB = import('../indicators/nyOrbFvg').OrbDay;
type SpSignalB = import('../indicators/tmStructurePro').SpSignal;
type SpBreakB = import('../indicators/tmStructurePro').SpBreak;
type SpSwingB = import('../indicators/tmStructurePro').SpResult['swings'][number];
type PfTradeB = import('../indicators/pressureFlip').PfTrade;

/** Bar open time at index i (clamped). */
function tAtB(bars: readonly CrtBar[], i: number): number {
  return bars[Math.max(0, Math.min(bars.length - 1, i))].t;
}
/** Only pieces with finite times / prices; undefined when nothing is left. */
function okB(d: SetupDraw[]): SetupDraw[] | undefined {
  const fin = (x: number | undefined) => x === undefined || Number.isFinite(x);
  const out = d.filter((x) => (x.k === 'mark' ? Number.isFinite(x.t) && Number.isFinite(x.p) : Number.isFinite(x.t0) && Number.isFinite(x.t1) && Number.isFinite(x.p0) && fin(x.p1)));
  return out.length ? out : undefined;
}
function sideB(dir: number): 'bull' | 'bear' {
  return dir === 1 ? 'bull' : 'bear';
}

/** BS Trading: the supply / demand zone (base → exit, proximal–distal), its type at the leg-out, T1 / T2 zone targets. */
function bsDraw(bars: readonly CrtBar[], t: BsTradeB, z: BsZoneB | undefined): SetupDraw[] | undefined {
  if (!z || !t.outcome) return undefined;
  const t0 = tAtB(bars, z.baseStart);
  const t1 = tAtB(bars, t.outcome.exitI);
  const tf = tAtB(bars, t.i);
  const leg = bars[Math.min(bars.length - 1, z.legEnd)];
  const d: SetupDraw[] = [
    { k: 'zone', t0, t1, p0: z.proximal, p1: z.distal, tone: sideB(z.side), label: z.side === 1 ? 'Demand' : 'Supply' },
    { k: 'mark', t: leg.t, p: z.side === 1 ? leg.h : leg.l, label: z.type, tone: 'info', below: z.side !== 1 },
    { k: 'line', t0: tf, t1, p0: t.t1, tone: 'key', dash: true, label: 'T1 zone' },
  ];
  if (t.withTrend) d.push({ k: 'line', t0: tf, t1, p0: t.t2, tone: 'key', dash: true, label: 'T2 zone' });
  return okB(d);
}

/** Pristine: the run of same-colour bars, the reversal bar (COG / tail), T1 at the 20 SMA. */
function pristineDraw(bars: readonly CrtBar[], s: PvSignalB): SetupDraw[] | undefined {
  if (!s.outcome || s.fillI === undefined) return undefined;
  const rb = bars[s.i];
  const i0 = Math.max(0, s.i - s.run);
  let hi = -Infinity;
  let lo = Infinity;
  for (let x = i0; x < s.i; x++) {
    hi = Math.max(hi, bars[x].h);
    lo = Math.min(lo, bars[x].l);
  }
  const t1 = tAtB(bars, s.outcome.exitI);
  const d: SetupDraw[] = [{ k: 'mark', t: rb.t, p: s.dir === 1 ? rb.l : rb.h, label: s.trigger, tone: sideB(s.dir), below: s.dir === 1 }];
  if (s.run > 0 && hi > lo) d.push({ k: 'zone', t0: bars[i0].t, t1: rb.t, p0: hi, p1: lo, tone: sideB(-s.dir), label: `${s.run} bars` });
  d.push({ k: 'line', t0: tAtB(bars, s.fillI), t1, p0: s.t1, tone: 'key', dash: true, label: 'T1 SMA' });
  return okB(d);
}

/** Double RSI: the pullback's extreme (the stop's reference) and the RSI trigger candle. */
function drsiDraw(bars: readonly CrtBar[], t: DrsiTradeB): SetupDraw[] | undefined {
  const pb = bars[t.pbI];
  const sb = bars[t.i];
  if (!pb || !sb) return undefined;
  return okB([
    { k: 'mark', t: pb.t, p: t.dir === 1 ? pb.l : pb.h, label: 'PB', tone: 'key', below: t.dir === 1 },
    { k: 'line', t0: pb.t, t1: sb.t, p0: t.dir === 1 ? pb.l : pb.h, p1: sb.c, tone: 'info', dash: true },
    { k: 'mark', t: sb.t, p: t.dir === 1 ? sb.l : sb.h, label: 'RSI', tone: sideB(t.dir), below: t.dir === 1 },
  ]);
}

/** DRH / 75 / 50 / 25DRT / DRL of a dealing range from t0 to t1. */
function drtLinesB(lo: number, hi: number, t0: number, t1: number): SetupDraw[] {
  const at = (f: number) => lo + f * (hi - lo);
  return [
    { k: 'line', t0, t1, p0: hi, tone: 'key', label: 'DRH' },
    { k: 'line', t0, t1, p0: at(0.75), tone: 'info', dash: true, label: '75DRT' },
    { k: 'line', t0, t1, p0: at(0.5), tone: 'key', dash: true, label: '50DRT' },
    { k: 'line', t0, t1, p0: at(0.25), tone: 'info', dash: true, label: '25DRT' },
    { k: 'line', t0, t1, p0: lo, tone: 'key', label: 'DRL' },
  ];
}

/** DRT: the dealing range (premium / discount halves) with its DRT lines and the raid / sweep. */
function drtDraw(bars: readonly CrtBar[], t: DrtTrade): SetupDraw[] | undefined {
  const r = t.range;
  if (!r || !Number.isFinite(r.lo) || !Number.isFinite(r.hi)) return undefined;
  const t0 = tAtB(bars, r.originI ?? r.sweepI);
  const t1 = tAtB(bars, t.exitI);
  const mid = (r.hi + r.lo) / 2;
  const d: SetupDraw[] = [
    { k: 'zone', t0, t1, p0: r.hi, p1: mid, tone: 'bear', label: 'Premium' },
    { k: 'zone', t0, t1, p0: mid, p1: r.lo, tone: 'bull', label: 'Discount' },
    ...drtLinesB(r.lo, r.hi, t0, t1),
  ];
  if (Number.isFinite(r.raided) && bars[r.sweepI]) d.push({ k: 'mark', t: bars[r.sweepI].t, p: r.raided, label: r.profile === 'continuation' ? 'Sweep' : r.trigger === 'rebalance' ? 'FVG' : 'Raid', tone: 'key', below: r.dir === 1 });
  return okB(d);
}

/** DRT HH / LL: the range from the leg's origin swing to the new HH / LL, the DRT lines and both swings. */
function hhllDraw(bars: readonly CrtBar[], t: DrtTrade, lab: Map<string, string | undefined>): SetupDraw[] | undefined {
  const r = t.range;
  if (!r || !Number.isFinite(r.lo) || !Number.isFinite(r.hi)) return undefined;
  const oI = r.originI ?? r.sweepI;
  const t0 = tAtB(bars, oI);
  const t1 = tAtB(bars, t.exitI);
  const up = r.dir === 1;
  return okB([
    { k: 'zone', t0, t1, p0: r.hi, p1: r.lo, tone: 'key', label: 'Range' },
    ...drtLinesB(r.lo, r.hi, t0, t1),
    { k: 'mark', t: t0, p: up ? r.lo : r.hi, label: lab.get(`${up ? 'low' : 'high'}${oI}`) || (up ? 'HL' : 'LH'), tone: sideB(r.dir), below: up },
    { k: 'mark', t: tAtB(bars, r.sweepI), p: up ? r.hi : r.lo, label: up ? 'HH' : 'LL', tone: sideB(r.dir), below: !up },
  ]);
}

/** DRT Predictor: the order block it fired from (with its mean threshold) and the range's DRT lines. */
function predDraw(bars: readonly CrtBar[], s: PredSignalB): SetupDraw[] | undefined {
  if (s.exitI === undefined || s.targets.length < 3 || !bars[s.obI] || !bars[s.i]) return undefined;
  // The targets are [50, 25 / 75, range extreme] of the range at the signal: rebuild its levels.
  const l50 = s.targets[0];
  const ext = s.targets[2];
  const lo = s.dir === -1 ? ext : 2 * l50 - ext;
  const hi = s.dir === -1 ? 2 * l50 - ext : ext;
  const l75 = lo + 0.75 * (hi - lo);
  const l25 = lo + 0.25 * (hi - lo);
  // The order block as the engine merges it (≤ 3 same-colour candles in the extreme zone).
  const same = (x: number) => (s.dir === -1 ? bars[x].c > bars[x].o && bars[x].h >= l75 : bars[x].c < bars[x].o && bars[x].l <= l25);
  let i1 = s.obI;
  while (i1 - s.obI < 2 && i1 + 1 < s.i && same(i1 + 1)) i1++;
  let top = -Infinity;
  let bot = Infinity;
  for (let x = s.obI; x <= i1; x++) {
    top = Math.max(top, s.dir === -1 ? bars[x].h : bars[x].o);
    bot = Math.min(bot, s.dir === -1 ? bars[x].o : bars[x].l);
  }
  const t0 = bars[s.obI].t;
  const t1 = tAtB(bars, s.exitI);
  const d: SetupDraw[] = [
    { k: 'zone', t0, t1, p0: top, p1: bot, tone: sideB(s.dir), label: 'OB' },
    { k: 'line', t0, t1, p0: (top + bot) / 2, tone: sideB(s.dir), dash: true, label: 'MT' },
    ...drtLinesB(lo, hi, t0, t1),
  ];
  if (s.at9) d.push({ k: 'mark', t: bars[s.i].t, p: s.dir === -1 ? bars[s.i].h : bars[s.i].l, label: '9AM', tone: 'info', below: s.dir === 1 });
  return okB(d);
}

/** NY 9:00 ORB: the opening-range candle box, its high / low carried to the exit, and the FVG outside it. */
function orbDraw(bars: readonly CrtBar[], d: OrbDayB): SetupDraw[] | undefined {
  const t = d.trade;
  if (!t || t.exitI === undefined) return undefined;
  const r0 = tAtB(bars, d.r0);
  const tx = tAtB(bars, t.exitI);
  const out: SetupDraw[] = [
    { k: 'zone', t0: r0, t1: tAtB(bars, d.r1), p0: d.hi, p1: d.lo, tone: 'key', label: 'ORB' },
    { k: 'line', t0: r0, t1: tx, p0: d.hi, tone: 'key', dash: true, label: 'ORB H' },
    { k: 'line', t0: r0, t1: tx, p0: d.lo, tone: 'key', dash: true, label: 'ORB L' },
  ];
  if (d.fvg) out.push({ k: 'zone', t0: tAtB(bars, d.fvg.i - 1), t1: tAtB(bars, t.i), p0: d.fvg.top, p1: d.fvg.bot, tone: sideB(d.fvg.dir), label: 'FVG' });
  return okB(out);
}

/** 9:30 Opening Range: the range, the break's FVG, the dig and engulfing candles (as the chart tool draws them). */
function orb930Draw(bars: readonly CrtBar[], d: Orb930Day): SetupDraw[] | undefined {
  const t = d.trade;
  if (!t || t.exitI === undefined) return undefined;
  const r0 = tAtB(bars, d.r0);
  const tx = tAtB(bars, t.exitI);
  const dir = d.fvg?.dir ?? t.dir;
  const out: SetupDraw[] = [
    { k: 'zone', t0: r0, t1: tAtB(bars, d.r1), p0: d.hi, p1: d.lo, tone: 'key', label: '9:30' },
    { k: 'line', t0: r0, t1: tx, p0: d.hi, tone: 'key', label: 'high' },
    { k: 'line', t0: r0, t1: tx, p0: d.lo, tone: 'key', label: 'low' },
  ];
  if (d.fvg) out.push({ k: 'zone', t0: tAtB(bars, d.fvg.i1), t1: tAtB(bars, t.i), p0: d.fvg.top, p1: d.fvg.bot, tone: 'info', label: 'FVG' });
  if (d.dig !== undefined) out.push({ k: 'mark', t: tAtB(bars, d.dig), p: dir === -1 ? bars[d.dig].h : bars[d.dig].l, label: 'dig', tone: 'info', below: dir === 1 });
  if (d.engulf !== undefined) out.push({ k: 'mark', t: tAtB(bars, d.engulf), p: dir === -1 ? bars[d.engulf].l : bars[d.engulf].h, label: 'engulf', tone: sideB(dir), below: dir === -1 });
  return okB(out);
}

/** 5-Step OTE: the imbalance, the swept high, the break of structure, the range and the OTE box (as the chart tool). */
function ote5Draw(bars: readonly CrtBar[], s: OteSetup): SetupDraw[] | undefined {
  if (!s.bos || s.r0 === undefined || s.exitI === undefined) return undefined;
  const tx = tAtB(bars, s.exitI);
  const tz0 = Math.max(bars[0].t, s.zone.t0);
  const out: SetupDraw[] = [
    { k: 'zone', t0: tz0, t1: tx, p0: s.zone.top, p1: s.zone.bot, tone: 'info', label: 'Imbalance' },
    { k: 'line', t0: tAtB(bars, s.swept.i), t1: tAtB(bars, s.sweepI), p0: s.swept.p, tone: 'key', label: 'recent ' + (s.dir === -1 ? 'high' : 'low') },
    { k: 'mark', t: tAtB(bars, s.r100I), p: s.r100, label: 'Sweep', tone: 'info', below: s.dir === 1 },
    { k: 'line', t0: tAtB(bars, s.bos.from), t1: tAtB(bars, s.bos.i), p0: s.bos.p, tone: sideB(s.dir), label: 'BOS' },
    { k: 'line', t0: tAtB(bars, s.r100I), t1: tx, p0: s.r100, tone: 'key', label: '100%' },
    { k: 'line', t0: tAtB(bars, s.r100I), t1: tx, p0: s.r0, tone: 'key', label: '0%' },
    { k: 'zone', t0: tAtB(bars, s.bos.i), t1: tAtB(bars, s.fillI ?? s.exitI), p0: oteLevel(s, s.r0, 0.886), p1: oteLevel(s, s.r0, 0.71), tone: 'key', label: 'OTE' },
  ];
  return okB(out);
}

/** Session Liquidity + IFVG: the Asia / London boxes, the swept level, the IFVG and the London target. */
function sliDraw(bars: readonly CrtBar[], d: SliDay, s: SliSetup): SetupDraw[] | undefined {
  if (!s.fvg || s.invI === undefined || s.exitI === undefined) return undefined;
  const tx = tAtB(bars, s.exitI);
  const out: SetupDraw[] = [{ k: 'zone', t0: tAtB(bars, d.asia.i0), t1: tAtB(bars, d.asia.i1), p0: d.asia.hi, p1: d.asia.lo, tone: 'info', label: 'Asia' }];
  if (d.london) out.push({ k: 'zone', t0: tAtB(bars, d.london.i0), t1: tAtB(bars, d.london.i1), p0: d.london.hi, p1: d.london.lo, tone: 'key', label: 'London' });
  out.push(
    { k: 'line', t0: tAtB(bars, s.dir === 1 ? d.asia.loI : d.asia.hiI), t1: tAtB(bars, s.sweepI), p0: s.level, tone: 'key', label: `${s.swept} swept` },
    { k: 'zone', t0: tAtB(bars, s.fvg.i1), t1: tAtB(bars, s.invI), p0: s.fvg.top, p1: s.fvg.bot, tone: sideB(s.dir), label: 'IFVG' },
    { k: 'line', t0: tAtB(bars, s.invI), t1: tx, p0: s.target!, tone: 'key', label: s.targetName },
  );
  return okB(out);
}

/** HA Doji Scalper: the clean pullback, the doji (Heikin-Ashi range) and its wick stop. */
function hdDraw(bars: readonly CrtBar[], ha: readonly { o: number; h: number; l: number; c: number }[], t: HdTrade): SetupDraw[] | undefined {
  if (t.exitI === undefined) return undefined;
  const d = ha[t.i];
  const pull = ha.slice(t.pullFrom, t.i);
  const out: SetupDraw[] = [
    { k: 'zone', t0: tAtB(bars, t.pullFrom), t1: tAtB(bars, t.i - 1), p0: Math.max(...pull.map((x) => x.h)), p1: Math.min(...pull.map((x) => x.l)), tone: 'info', label: `Pullback ×${t.pullN}` },
    { k: 'zone', t0: tAtB(bars, t.i), t1: tAtB(bars, t.i), p0: d.h, p1: d.l, tone: sideB(t.dir), label: 'Doji' },
    { k: 'line', t0: tAtB(bars, t.i), t1: tAtB(bars, t.exitI), p0: t.stop, tone: 'key', label: 'Wick stop' },
  ];
  return okB(out);
}

/** TM Structure Pro: the BOS / CHoCH that fired, the swing it broke, the stop's swing and TP1 / TP2. */
function tmsDraw(bars: readonly CrtBar[], s: SpSignalB, b: SpBreakB | undefined, swings: readonly SpSwingB[], pivot: number): SetupDraw[] | undefined {
  if (!s.result) return undefined;
  const ts = tAtB(bars, s.i);
  const tx = tAtB(bars, s.result.exitI);
  const d: SetupDraw[] = [];
  if (b) {
    const from = tAtB(bars, b.from);
    d.push({ k: 'line', t0: from, t1: ts, p0: b.level, tone: sideB(b.dir), dash: b.kind === 'CHoCH', label: b.kind });
    const sw = swings.find((w) => w.i === b.from && w.kind === (b.dir === 1 ? 'high' : 'low'));
    d.push({ k: 'mark', t: from, p: b.level, label: sw?.label || (b.dir === 1 ? 'High' : 'Low'), tone: 'info', below: b.dir !== 1 });
  }
  // The opposite swing known at the signal (the 'swing' stop's reference).
  const k = Math.max(1, Math.round(pivot));
  const want = s.dir === 1 ? 'low' : 'high';
  for (let q = swings.length - 1; q >= 0; q--) {
    const w = swings[q];
    if (w.kind !== want || w.i + k > s.i) continue;
    d.push({ k: 'mark', t: tAtB(bars, w.i), p: w.price, label: w.label || 'Swing', tone: 'info', below: s.dir === 1 });
    break;
  }
  d.push({ k: 'line', t0: ts, t1: tx, p0: s.tp[0], tone: 'key', dash: true, label: 'TP1' });
  d.push({ k: 'line', t0: ts, t1: tx, p0: s.tp[1], tone: 'key', dash: true, label: 'TP2' });
  return okB(d);
}

/** Pressure flip: the exhaustion move into the flip, the spine, the rejection wick and the flip candle. */
function pfDraw(bars: readonly CrtBar[], t: PfTradeB, spine: readonly number[]): SetupDraw[] | undefined {
  const b = bars[t.i];
  if (!b || t.exitI === undefined) return undefined;
  const j = Math.max(0, t.i - DEFAULT_PF.lookback);
  const tx = tAtB(bars, t.exitI);
  const d: SetupDraw[] = [{ k: 'line', t0: bars[j].t, t1: b.t, p0: bars[j].c, p1: b.c, tone: sideB(-t.dir), label: 'Move' }];
  if (Number.isFinite(spine[j]) && Number.isFinite(spine[t.i])) d.push({ k: 'line', t0: bars[j].t, t1: b.t, p0: spine[j], p1: spine[t.i], tone: 'info', label: 'Spine' });
  d.push({ k: 'zone', t0: b.t, t1: tx, p0: t.dir === 1 ? b.l : b.h, p1: t.dir === 1 ? Math.min(b.o, b.c) : Math.max(b.o, b.c), tone: sideB(t.dir), label: 'Wick' });
  d.push({ k: 'mark', t: b.t, p: t.dir === 1 ? b.l : b.h, label: 'Flip', tone: sideB(t.dir), below: t.dir === 1 });
  return okB(d);
}
