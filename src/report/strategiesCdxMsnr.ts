/**
 * Report / optimizer strategies for two chart tools that had no Report entry (Indicators → ICT/SMC):
 *
 *  - 'cdx'  — CDX on chart (src/indicators/cdx.ts runCdx, window src/ui/cdxMount.ts, store trademax.cdx.v2).
 *  - 'msnr' — MSNR on chart (src/indicators/msnr.ts runMsnr, window src/ui/msnrMount.ts, store trademax.msnr.v1).
 *
 * Both run the window's own engine with the window's own saved settings (loadCdxSettings / loadMsnrSettings), so the
 * backtest trades what the chart draws and the optimizer edits the real settings (CDXMSNR_INPUTS below).
 *
 * CDX — how R is counted. The engine's CdxTrade.r is the BEST excursion (the script's "live R"), not a result, and the
 * window's performance panel only scores a trade as a win (best R ≥ Target R), a loss (closed below it) or a void
 * (the OTE fill candle traded through the stop, shown as "−1.00R"). Its average is the mean best R of the wins, which
 * no one can bank. The Report turns that scoring into a realised R with Target R as a real take-profit:
 *  - void → −1R on its fill bar (as the window shows it);
 *  - from the bar after the entry to the engine's exit bar: the stop first (−1R, or worse at the open when a bar
 *    gaps through it), else Target R reached → +Target R (better only at an open that gaps past it);
 *  - neither → the engine's own exit (stall / runner trail / replaced by the next entry) at that bar's close.
 *  So a window "win" is +Target R here and a window "loss" is the R at its exit. The one difference: a bar that
 *  reaches the stop and Target R together is a win in the window (best R is updated before the stop check) and the
 *  stop here (the order inside the bar is unknown).
 *  Structure alignment reads the higher timeframe the way the window does (htfBiasAt over cdxBias of the structure
 *  timeframe's candles: the venue's real candles via `needs` / ctx.ext, else the chart's bars resampled).
 *
 * MSNR — the window's Performance panel and trade boxes (msnrMount.ts ~line 640 / 745), reproduced here (the window's
 * planOf / setup loop are inside mountMsnr, not exported, so they are re-implemented line for line; the engine
 * functions runMsnr / msnrPlan / msnrOutcome / msnrMssSignal / msnrDirectionAt are the window's own imports):
 *  - setups = every non-break signal of the box level types (boxTypes), with the "precision" rule (fresh first touch,
 *    body ≥ 50 % of the candle) when boxPrecision is on, plus the QML's MSS-candle entry when boxMss is on (stop
 *    beyond the QM head), and only A+ score ≥ boxMinScore (the boxes' rule; the panel's per-type rows ignore it);
 *  - plan = msnrPlan (entry at the signal candle's close, stop beyond its wick + 0.15 ATR, TP1 / TP2 from the next
 *    opposite levels) with the A+ direction from the newest QML / RBS / SBR on the direction timeframe at the close;
 *  - outcome = msnrOutcome(plan, bars, i, 20): stop first; TP1 → half off and the stop to break-even; TP2; a 20-candle
 *    time exit at the close. Its R is the trade's R.
 *  CE W 50 % levels from the 1H / 4H candles (ceTf) trade on those candles, as on the chart; their fill / exit times
 *  are mapped to the last chart bar of the signal / exit candle.
 *  Two documented changes for a backtest over a long period: the chart keeps only levels confirmed in its last
 *  `lookback` bars (relative to the newest bar — it would depend on where the data ends); here a signal counts when it
 *  is within `lookback` bars of its level's confirmation, which is the same set on a chart-sized window and causal on
 *  a long one. The engine itself runs with lookback = all bars (so old levels still in force can be targets).
 *  The window shows trendline signals only for lines with a 3rd touch (or the newest line); trendline lines have no
 *  other trade signals than the 3rd touch, so this changes nothing and is not needed.
 */
import { tfBucketStart } from '../core/timeframes';
import type { CrtBar } from '../indicators/crt';
import { cdxBias, type CdxBar, type CdxTrade, htfBiasAt, runCdx } from '../indicators/cdx';
import { type MsnrBar, type MsnrLevel, msnrDirectionAt, msnrMssSignal, msnrOutcome, type MsnrPlan, msnrPlan, msnrPriceAt, type MsnrResult, type MsnrSignal, runMsnr } from '../indicators/msnr';
import { CDX_UI_DEFAULTS, cdxParamsOf, type CdxSettings, loadCdxSettings } from '../ui/cdxMount';
import { loadMsnrSettings, MSNR_UI_DEFAULTS, msnrOnly, msnrParamsOf, type MsnrSettings } from '../ui/msnrMount';
import type { BtTrade, SetupDraw } from './metrics';
import type { ReportStrategy, RunCtx } from './strategies';
import type { StrategyInputs } from './strategyInputs';

const M = 60_000;
const H = 60 * M;
const D = 24 * H;
const tfName = (ms: number) => (ms >= D ? `${ms / D}D` : ms >= H ? `${ms / H}H` : `${ms / M}m`);
type Ohlc = { t: number; o: number; h: number; l: number; c: number };
const ohlc = (bars: readonly CrtBar[]): Ohlc[] => bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c }));
const toneOf = (dir: number): 'bull' | 'bear' => (dir === 1 ? 'bull' : 'bear');

/**
 * Candles of `tf` for a tool's higher-timeframe read: the venue's real ones (ctx.ext, closed) when given, else the
 * chart's bars resampled (as both windows fall back), keeping only buckets whose last chart bar has ended them.
 */
export function htfCandles(bars: readonly Ohlc[], chartTf: number, tf: number, ext?: readonly CrtBar[]): Ohlc[] {
  if (ext?.length) return ohlc(ext);
  if (!(tf > chartTf) || !bars.length) return [];
  const out: Array<Ohlc & { tEnd: number }> = [];
  for (const b of bars) {
    const t = tfBucketStart(b.t, tf);
    const g = out[out.length - 1];
    if (g && g.t === t) {
      g.h = Math.max(g.h, b.h);
      g.l = Math.min(g.l, b.l);
      g.c = b.c;
      g.tEnd = b.t + chartTf;
    } else out.push({ t, o: b.o, h: b.h, l: b.l, c: b.c, tEnd: b.t + chartTf });
  }
  const last = out[out.length - 1];
  if (last && last.tEnd < last.t + tf) out.pop(); // still forming
  return out.map(({ t, o, h, l, c }) => ({ t, o, h, l, c }));
}

/** Index of the last chart bar opening before `tEnd` and at or after `tStart` (−1 = none). */
function lastBarIn(bars: readonly Ohlc[], tStart: number, tEnd: number): number {
  let lo = 0;
  let hi = bars.length - 1;
  let k = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (bars[m].t < tEnd) {
      k = m;
      lo = m + 1;
    } else hi = m - 1;
  }
  return k >= 0 && bars[k].t >= tStart ? k : -1;
}

// ─────────────────────────────── CDX ───────────────────────────────

/** The CDX window's saved settings (its own loader, with the v1 migration). */
export const cdxStore = (): CdxSettings => loadCdxSettings();

export interface CdxRealised {
  r: number;
  how: string;
  iExit: number;
}
/**
 * Realised R of one closed CDX trade with Target R as the take-profit (see the header): void −1R; stop first, then
 * the target, from the bar after the entry to the engine's exit bar; else the engine's exit at that bar's close.
 * Undefined while the trade is open.
 */
export function cdxRealised(t: CdxTrade, bars: readonly Ohlc[], targetR: number): CdxRealised | undefined {
  if (t.res === undefined || t.exitI === undefined) return undefined;
  if (t.res === 0) return { r: -1, how: 'void', iExit: t.i };
  const d = t.dir;
  const R = (p: number) => ((p - t.entry) * d) / t.risk;
  const tgt = t.entry + d * targetR * t.risk;
  const end = Math.min(t.exitI, bars.length - 1);
  for (let k = t.i + 1; k <= end; k++) {
    const b = bars[k];
    if (d === 1 ? b.l <= t.stop : b.h >= t.stop) return { r: R(d === 1 ? Math.min(b.o, t.stop) : Math.max(b.o, t.stop)), how: 'stop', iExit: k };
    if (d === 1 ? b.h >= tgt : b.l <= tgt) {
      // A resting limit fills at the target; better only when this bar's open gapped past it (from a previous close
      // short of it). A close already past it (e.g. the fill bar rallied through) means it filled at the target.
      const pc = bars[k - 1].c;
      const gap = d === 1 ? b.o > tgt && pc < tgt : b.o < tgt && pc > tgt;
      return { r: R(gap ? b.o : tgt), how: 'target', iExit: k };
    }
  }
  return { r: R(bars[end].c), how: t.exit ?? 'exit', iExit: end };
}

/** The structure-alignment bias the CDX window passes to runCdx (undefined when alignment is off or no candles). */
function cdxStructBias(S: CdxSettings, bars: readonly Ohlc[], tf: number, ctx?: RunCtx): ((t: number) => number) | undefined {
  if (!S.structAlign) return undefined;
  const hb = htfCandles(bars, tf, S.structTF, ctx?.ext?.[S.structTF]);
  if (!hb.length) return undefined;
  const bias = cdxBias(hb);
  return (t) => htfBiasAt(hb, bias, t);
}

/** CDX trades on these bars, as the Report counts them (closed: realised R; open: chart only). */
export function cdxTrades(bars: readonly CrtBar[], symbol: string, venue: string, tf: number, ctx?: RunCtx, S: CdxSettings = cdxStore()): BtTrade[] {
  const cb: CdxBar[] = ohlc(bars);
  if (cb.length < 30) return [];
  const res = runCdx(cb, cdxParamsOf(S), { tfMs: tf, structBiasAt: cdxStructBias(S, cb, tf, ctx) });
  const out: BtTrade[] = [];
  const last = cb[cb.length - 1];
  for (const t of res.trades) {
    if (!(t.risk > 0) || !((t.entry - t.stop) * t.dir > 0)) continue;
    const tgt = t.entry + t.dir * S.targetR * t.risk;
    const kind = t.rally ? 'rally' : S.mode === 'Signals + OTE' ? 'OTE' : S.mode === 'Signals only' ? 'signal' : 'confluence';
    const x = cdxRealised(t, cb, S.targetR);
    const tEnd = x ? cb[x.iExit].t : last.t;
    const draw: SetupDraw[] = [
      { k: 'zone', t0: cb[t.i].t, t1: tEnd, p0: t.entry, p1: t.stop, tone: 'bear', label: 'Risk' },
      { k: 'zone', t0: cb[t.i].t, t1: tEnd, p0: t.entry, p1: tgt, tone: 'bull', label: `${S.targetR}R` },
      { k: 'mark', t: cb[t.i].t, p: t.entry, label: `CDX ${t.dir === 1 ? 'LONG' : 'SHORT'}`, tone: toneOf(t.dir), below: t.dir === 1 },
    ];
    if (Number.isFinite(t.t1)) draw.push({ k: 'line', t0: cb[t.i].t, t1: tEnd, p0: t.t1, tone: 'key', dash: true, label: 'TP1' });
    if (!x) {
      out.push({ symbol, venue, dir: t.dir, entry: t.entry, sl: t.stop, tp: tgt, r: ((last.c - t.entry) * t.dir) / t.risk, how: 'open', tFill: cb[t.i].t, tExit: last.t, open: true, draw });
      continue;
    }
    out.push({ symbol, venue, dir: t.dir, entry: t.entry, sl: t.stop, tp: tgt, r: x.r, how: `${kind} · ${x.how}`, tFill: cb[t.i].t, tExit: cb[x.iExit].t, draw });
  }
  return out.sort((a, b) => a.tFill - b.tFill);
}

// ─────────────────────────────── MSNR ───────────────────────────────

/** The MSNR window's saved settings (its own loader). */
export const msnrStore = (): MsnrSettings => loadMsnrSettings();

interface MsDL {
  L: MsnrLevel;
  bars: readonly MsnrBar[];
  tf: number;
  res: MsnrResult;
}
interface MsDir {
  res: MsnrResult;
  bars: readonly MsnrBar[];
  tf: number;
}
export interface MsnrSetup {
  d: MsDL;
  s: MsnrSignal;
  /** The QML's MSS-candle entry (stop beyond the QM head). */
  mss: boolean;
  plan: MsnrPlan;
  out: ReturnType<typeof msnrOutcome>;
}

/** The window's runs: the chart's levels, the CE levels of the 1H / 4H candles, the direction source. */
export function msnrRuns(bars: readonly MsnrBar[], tf: number, S: MsnrSettings, ctx?: RunCtx): { all: MsDL[]; dir: MsDir } {
  const ceTf = S.ceTf > tf ? S.ceTf : 0;
  const hb = ceTf && S.show.CE ? htfCandles(bars, tf, ceTf, ctx?.ext?.[ceTf]) : undefined;
  const dirTf = S.dirTf > tf ? S.dirTf : 0;
  const db = dirTf ? htfCandles(bars, tf, dirTf, ctx?.ext?.[dirTf]) : undefined;
  const res = runMsnr(bars, { ...msnrParamsOf(S, ceTf ? { CE: false } : {}), lookback: bars.length });
  const main: MsDL[] = res.levels.map((L) => ({ L, bars, tf, res }));
  let ceList: MsDL[] = [];
  if (ceTf && hb?.length) {
    const r = runMsnr(hb, { ...msnrParamsOf(S), types: msnrOnly(['CE']), lookback: hb.length });
    ceList = r.levels.map((L) => ({ L, bars: hb, tf: ceTf, res: r }));
  }
  let dir: MsDir = { res, bars, tf };
  if (dirTf && db?.length) dir = { res: runMsnr(db, { ...msnrParamsOf(S), types: msnrOnly(['QML', 'RBS', 'SBR']), lookback: db.length }), bars: db, tf: dirTf };
  return { all: [...main, ...ceList].filter((d) => S.show[d.L.type]), dir };
}

/** The window's msnrSignalPlan (its MSS test uses a module-private set, so the MSS flag is passed here). */
function msnrPlanOf(d: MsDL, s: MsnrSignal, mss: boolean, dir: MsDir): MsnrPlan {
  const tClose = d.bars[s.i].t + d.tf;
  return msnrPlan(d.res, d.bars, d.L, s, msnrDirectionAt(dir.res, dir.bars, dir.tf, tClose), 0.15, mss ? d.L.qm?.head : undefined);
}

/** The window's trade-box setups with their plan and outcome (see the header). */
export function msnrSetups(bars: readonly MsnrBar[], tf: number, S: MsnrSettings, ctx?: RunCtx): MsnrSetup[] {
  const { all, dir } = msnrRuns(bars, tf, S, ctx);
  const out: MsnrSetup[] = [];
  const take = (d: MsDL, s: MsnrSignal, mss: boolean) => {
    if (s.i - d.L.iAct > S.lookback) return; // the chart's level lookback, counted from the level (causal)
    const plan = msnrPlanOf(d, s, mss, dir);
    if (S.boxMinScore > 0 && plan.score < S.boxMinScore) return;
    out.push({ d, s, mss, plan, out: msnrOutcome(plan, d.bars, s.i, 20) });
  };
  for (const d of all) {
    if (!S.boxTypes[d.L.type]) continue;
    for (const s of d.L.signals) {
      if (s.kind === 'break') continue;
      if (S.boxPrecision) {
        const b = d.bars[s.i];
        const range = b.h - b.l;
        if (!s.fresh || !(range > 0) || Math.abs(b.c - b.o) < 0.5 * range) continue;
      }
      take(d, s, false);
    }
    if (S.boxMss && d.L.type === 'QML') {
      const s = msnrMssSignal(d.L, d.bars);
      if (s) take(d, s, true);
    }
  }
  return out;
}

/** MSNR trades on these bars, as the Report counts them. */
export function msnrTrades(bars: readonly CrtBar[], symbol: string, venue: string, tf: number, ctx?: RunCtx, S: MsnrSettings = msnrStore()): BtTrade[] {
  const mb: MsnrBar[] = ohlc(bars);
  if (mb.length < 30) return [];
  const last = mb[mb.length - 1];
  const out: BtTrade[] = [];
  for (const x of msnrSetups(mb, tf, S, ctx)) {
    const { d, s, plan: pl, out: o } = x;
    if (!(pl.risk > 0) || !((pl.entry - pl.stop) * pl.dir > 0)) continue;
    // Chart-bar indices: the chart's own levels trade on its bars; 1H / 4H CE levels on their candles, mapped to the
    // last chart bar of the signal / exit candle.
    const onChart = d.bars === mb;
    const map = (i: number) => (onChart ? i : lastBarIn(mb, d.bars[i].t, d.bars[i].t + d.tf));
    const iFill = map(s.i);
    if (iFill < 0) continue;
    const iExit = o.exitI !== undefined ? map(o.exitI) : -1;
    const tEnd = iExit >= 0 ? mb[iExit].t : last.t;
    const lvl0 = onChart ? mb[Math.max(0, d.L.i0)].t : d.bars[Math.max(0, d.L.i0)].t;
    const p0 = msnrPriceAt(d.L, d.L.i0);
    const p1 = msnrPriceAt(d.L, s.i);
    const name = `${x.mss ? 'QML MSS' : d.L.type}${onChart ? '' : ` ${tfName(d.tf)}`}`;
    const draw: SetupDraw[] = [
      { k: 'line', t0: lvl0, t1: mb[iFill].t, p0, ...(p1 !== p0 ? { p1 } : {}), tone: 'key', label: name },
      { k: 'mark', t: mb[iFill].t, p: pl.entry, label: `${pl.dir === 1 ? 'BUY' : 'SELL'} ${pl.score}/6`, tone: toneOf(pl.dir), below: pl.dir === 1 },
      { k: 'line', t0: mb[iFill].t, t1: tEnd, p0: pl.stop, tone: 'bear', label: 'SL' },
      { k: 'line', t0: mb[iFill].t, t1: tEnd, p0: pl.tp1, tone: 'bull', dash: true, label: 'TP1 · 50%' },
      { k: 'line', t0: mb[iFill].t, t1: tEnd, p0: pl.tp2, tone: 'bull', label: 'TP2' },
    ];
    if (o.r === undefined || iExit < 0) {
      if (o.r !== undefined) continue; // closed on candles past the chart's bars: cannot be placed
      out.push({ symbol, venue, dir: pl.dir, entry: pl.entry, sl: pl.stop, tp: pl.tp2, r: ((last.c - pl.entry) * pl.dir) / pl.risk, how: 'open', tFill: mb[iFill].t, tExit: last.t, open: true, draw });
      continue;
    }
    out.push({ symbol, venue, dir: pl.dir, entry: pl.entry, sl: pl.stop, tp: pl.tp2, r: o.r, how: `${name} ${pl.score}/6 · ${o.how}`, tFill: mb[iFill].t, tExit: mb[iExit].t, draw });
  }
  return out.sort((a, b) => a.tFill - b.tFill);
}

// ─────────────────────────────── Strategies ───────────────────────────────

export const CDXMSNR_STRATEGIES: ReportStrategy[] = [
  {
    id: 'cdx',
    name: 'CDX (trend-engine flips · OTE / rally entries)',
    group: 'Liquidity & SMC',
    warmDays: 5,
    about: () => {
      const S = cdxStore();
      const entry = S.mode === 'Signals + OTE' ? `limit at the ${S.oteLvl} OTE of the leg (stop = leg origin)${S.rallyEnt ? `, plus a market entry on each flip (${S.rallyAtr} × ATR stop)` : ''}` : S.mode === 'Signals only' ? 'at the flip candle’s close' : `on ${S.confReq} of 6 confluences in the leg’s discount / premium`;
      return `${S.engine} on ${S.srcType} candles: a direction flip = CDX LONG / SHORT${S.chop ? ', chop guard' : ''}${S.noTrade ? ', no 15:00–18:30 ET' : ''}${S.structAlign ? `, aligned with the ${tfName(S.structTF)} structure` : ''} · entry ${entry} · exit: stop, ${S.targetR}R target (the window’s win basis), stall / runner trail or the next entry at the close. Your CDX settings.`;
    },
    defaultTf: 15 * M,
    tfProblem: () => '',
    // As the CDX window loads it: 300 candles of the structure timeframe (alignment only).
    needs: () => {
      const S = cdxStore();
      return S.structAlign ? { htf: [{ tf: S.structTF, count: 300 }] } : {};
    },
    run: (bars, symbol, venue, tf, ctx) => cdxTrades(bars, symbol, venue, tf, ctx),
  },
  {
    id: 'msnr',
    name: 'MSNR (Malaysian S&R levels · A+ trade boxes)',
    group: 'Liquidity & SMC',
    warmDays: 10,
    about: () => {
      const S = msnrStore();
      const types = Object.entries(S.boxTypes).filter(([k, on]) => on && S.show[k as keyof typeof S.show]).map(([k]) => k).join(' / ');
      return `Rejections at MSNR levels (${types})${S.boxPrecision ? ', precision: fresh first touch with a ≥ 50 % body' : ''}${S.boxMss ? ', plus the QML’s MSS candle' : ''}${S.boxMinScore > 0 ? `, A+ score ≥ ${S.boxMinScore}/6` : ''} · entry at the candle’s close, stop beyond its wick + 0.15 ATR, TP1 (half, stop to break-even) / TP2 at the next levels, 20-candle time exit · direction from ${S.dirTf ? tfName(S.dirTf) : 'the chart'}${S.show.CE && S.ceTf ? `, CE W 50 % on ${tfName(S.ceTf)}` : ''}. Your MSNR settings (the window’s trade boxes / performance panel).`;
    },
    defaultTf: 15 * M,
    tfProblem: () => '',
    // As the MSNR window loads them: 500 candles of the CE and direction timeframes (when above the chart's).
    needs: (tf) => {
      const S = msnrStore();
      const htf: Array<{ tf: number; count: number }> = [];
      if (S.show.CE && S.ceTf > tf) htf.push({ tf: S.ceTf, count: 500 });
      if (S.dirTf > tf && !htf.some((h) => h.tf === S.dirTf)) htf.push({ tf: S.dirTf, count: 500 });
      return htf.length ? { htf } : {};
    },
    run: (bars, symbol, venue, tf, ctx) => msnrTrades(bars, symbol, venue, tf, ctx),
  },
];

// ─────────────────────────────── Inputs (the windows' own stores) ───────────────────────────────

const TF_SEL: Array<[number, string]> = [[5 * M, '5m'], [15 * M, '15m'], [30 * M, '30m'], [H, '1H'], [4 * H, '4H'], [D, '1D']];

export const CDXMSNR_INPUTS: StrategyInputs[] = [
  {
    id: 'cdx',
    note: 'R: a win of the window (best R ≥ Target R) is +Target R, a loss the R at its exit (stop −1R, stall / runner / next entry at the close); a void is −1R.',
    groups: [
      {
        title: 'CDX · engine',
        key: 'trademax.cdx.v2',
        path: '',
        defaults: () => ({ ...CDX_UI_DEFAULTS }) as unknown as Record<string, unknown>,
        fields: [
          { k: 'engine', label: 'Engine', type: 'select', opts: [['CDX Channel', 'CDX Channel'], ['HA Supertrend', 'HA Supertrend'], ['Supertrend', 'Supertrend'], ['ATR Trail', 'ATR Trail']] },
          { k: 'srcType', label: 'Source candles', type: 'select', opts: [['Heikin Ashi', 'Heikin Ashi'], ['Regular Candles', 'Regular candles']] },
          { k: 'sensitive', label: 'Moderate sensitive mode (ATR 10, else 14)', type: 'bool' },
          { k: 'atrMult', label: 'ATR multiplier', type: 'num', min: 0.5, max: 10, step: 0.25 },
          { k: 'multScale', label: 'HA Supertrend multiplier scale', type: 'num', min: 0.5, max: 3, step: 0.1 },
          { k: 'atrLenOv', label: 'ATR length override (0 = off)', type: 'num', min: 0, max: 50, step: 1 },
          { k: 'rally', label: 'Rally catcher (30 EMA, late fills)', type: 'bool' },
          { k: 'grace', label: 'Late-fill grace (bars)', type: 'num', min: 0, max: 10, step: 1 },
        ],
      },
      {
        title: 'CDX · entries',
        key: 'trademax.cdx.v2',
        path: '',
        defaults: () => ({ ...CDX_UI_DEFAULTS }) as unknown as Record<string, unknown>,
        fields: [
          { k: 'mode', label: 'Entry mode', type: 'select', opts: [['Signals only', 'Signals only'], ['Signals + Confluences', 'Signals + Confluences'], ['Signals + OTE', 'Signals + OTE']] },
          { k: 'oteLvl', label: 'OTE entry level (0 = leg end, 1 = origin)', type: 'num', min: 0, max: 1, step: 0.01 },
          { k: 'orgLen', label: 'OTE leg origin lookback (bars)', type: 'num', min: 5, max: 200, step: 1 },
          { k: 'legLen', label: 'Confluence leg length (bars)', type: 'num', min: 5, max: 200, step: 1 },
          { k: 'confReq', label: 'Confluences required (of 6)', type: 'num', min: 1, max: 6, step: 1 },
          { k: 'liqLen', label: 'Liquidity pivot length', type: 'num', min: 1, max: 20, step: 1 },
          { k: 'maxStop', label: 'Max stop (× ATR)', type: 'num', min: 0.5, max: 10, step: 0.5 },
          { k: 'rallyEnt', label: 'Rally entries (market on each flip)', type: 'bool' },
          { k: 'rallyAtr', label: 'Rally stop (× ATR 14)', type: 'num', min: 0.25, max: 5, step: 0.25 },
          { k: 'rallyEma', label: 'Rally entries only with the 100 EMA', type: 'bool' },
        ],
      },
      {
        title: 'CDX · exits and filters',
        key: 'trademax.cdx.v2',
        path: '',
        defaults: () => ({ ...CDX_UI_DEFAULTS }) as unknown as Record<string, unknown>,
        fields: [
          { k: 'targetR', label: 'Target (R) — the window’s win basis, a take-profit here', type: 'num', min: 0.2, max: 10, step: 0.1 },
          { k: 'stallN', label: 'Stall exit after N closes against', type: 'num', min: 1, max: 20, step: 1 },
          { k: 'runR', label: 'Runner from (R)', type: 'num', min: 1, max: 20, step: 0.5 },
          { k: 'runLen', label: 'Runner trail EMA length', type: 'num', min: 5, max: 200, step: 5 },
          { k: 'runN', label: 'Runner exit after N closes beyond the EMA', type: 'num', min: 1, max: 20, step: 1 },
          { k: 'chop', label: 'Chop guard', type: 'bool' },
          { k: 'noTrade', label: 'Block 15:00–18:30 ET', type: 'bool' },
          { k: 'structAlign', label: 'Require structure alignment', type: 'bool' },
          { k: 'structTF', label: 'Structure timeframe', type: 'select', opts: TF_SEL },
        ],
      },
    ],
  },
  {
    id: 'msnr',
    note: 'Trades the window’s trade boxes (box level types are set in the MSNR window). R = the window’s msnrOutcome: half at TP1 with the stop to break-even, rest at TP2, 20-candle time exit.',
    groups: [
      {
        title: 'MSNR · levels',
        key: 'trademax.msnr.v1',
        path: '',
        defaults: () => ({ ...MSNR_UI_DEFAULTS }) as unknown as Record<string, unknown>,
        fields: [
          { k: 'pivot', label: 'Swing pivot (bars each side)', type: 'num', min: 2, max: 20, step: 1 },
          { k: 'bodyMode', label: 'Swing body level', type: 'select', opts: [['junction', 'Junction (bull close / bear open)'], ['close', 'Close only']] },
          { k: 'eqTol', label: 'Equal-level tolerance (× ATR)', type: 'num', min: 0.05, max: 1, step: 0.05 },
          { k: 'touchTol', label: 'Touch tolerance (× ATR)', type: 'num', min: 0, max: 0.5, step: 0.01 },
          { k: 'breakTol', label: 'Break tolerance (× ATR)', type: 'num', min: 0, max: 1, step: 0.05 },
          { k: 'flipTol', label: 'RBS / SBR flip beyond (× ATR)', type: 'num', min: 0, max: 1, step: 0.05 },
          { k: 'qmlMssClose', label: 'QML MSS needs a close', type: 'bool' },
          { k: 'oclMode', label: 'OCL filter', type: 'select', opts: [['both', 'Colour change + impulse'], ['either', 'Either'], ['impulse', 'Impulse only'], ['turn', 'Colour change only'], ['none', 'None']] },
          { k: 'oclImpulse', label: 'OCL impulse (× ATR)', type: 'num', min: 0.25, max: 3, step: 0.25 },
          { k: 'ceMinWick', label: 'CE wick ≥ (× body)', type: 'num', min: 0.5, max: 5, step: 0.25 },
          { k: 'ceTf', label: 'CE W 50 % timeframe', type: 'select', opts: [[0, 'Chart timeframe'], [H, '1H'], [4 * H, '4H']] },
          { k: 'lookback', label: 'Level lookback (bars)', type: 'num', min: 100, max: 5000, step: 100 },
        ],
      },
      {
        title: 'MSNR · setups',
        key: 'trademax.msnr.v1',
        path: '',
        defaults: () => ({ ...MSNR_UI_DEFAULTS }) as unknown as Record<string, unknown>,
        fields: [
          { k: 'rejectBody', label: 'Rejection body (share of the candle)', type: 'num', min: 0.1, max: 0.9, step: 0.05 },
          { k: 'boxPrecision', label: 'Precision: fresh first touch, body ≥ 50 %', type: 'bool' },
          { k: 'boxMinScore', label: 'Minimum A+ score (0 = all)', type: 'num', min: 0, max: 6, step: 1 },
          { k: 'boxMss', label: 'Also the QML’s MSS candle (stop beyond the head)', type: 'bool' },
          { k: 'dirTf', label: 'Direction from', type: 'select', opts: [[0, 'Chart timeframe'], ...TF_SEL] },
        ],
      },
    ],
  },
];
