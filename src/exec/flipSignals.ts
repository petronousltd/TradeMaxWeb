/**
 * Flip calculator signal sources: every indicator's trades as { bar, direction, entry, stop, target } on the same
 * closed candles, so the flip calculator can plan / replay / watch any of them. MSNR (rejection signals with the guide's
 * plan) is the default. Pure; used by src/ui/flipCalcMount.ts.
 */
import { CDX_DEFAULTS, runCdx } from '../indicators/cdx';
import { CRT_DEFAULTS, resampleCrt, runCrtTf } from '../indicators/crt';
import { DEFAULT_DRT, runDrt } from '../indicators/drt';
import { DEFAULT_PRED, runDrtPredictor } from '../indicators/drtPredictor';
import { MSNR_DEFAULTS, msnrDirection, MsnrParams, msnrPlan, runMsnr } from '../indicators/msnr';
import { DEFAULT_ORB, runOrb } from '../indicators/nyOrbFvg';
import type { FlipBar, FlipSignal } from './flipCalc';

export type FlipSource = 'msnr' | 'drt' | 'drtPred' | 'cdx' | 'drtCdx' | 'crt' | 'ny9';

export const FLIP_SOURCES: Array<[FlipSource, string]> = [
  ['msnr', 'MSNR rejection (default)'],
  ['drt', 'DRT'],
  ['drtPred', 'DRT predictor'],
  ['cdx', 'CDX'],
  ['drtCdx', 'DRT × CDX (both agree)'],
  ['crt', 'CRT (1H / 4H candle range)'],
  ['ny9', 'NY 9AM FVG'],
];

export interface FlipSourceOpts {
  /** Chart candle length in ms. */
  tfMs: number;
  msnr?: MsnrParams;
  /** MSNR: only signals with an A+ score at least this high. */
  msnrMinScore?: number;
}

const firstAtOrAfter = (bars: readonly FlipBar[], t: number) => {
  let lo = 0, hi = bars.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (bars[m].t < t) lo = m + 1;
    else hi = m;
  }
  return lo;
};
const valid = (s: FlipSignal) => Number.isFinite(s.entry) && Number.isFinite(s.stop) && s.entry !== s.stop && (s.stop - s.entry) * s.dir < 0;

/** The selected indicator's signals on `bars` (closed candles), oldest first. */
export function flipSignals(source: FlipSource, bars: readonly FlipBar[], o: FlipSourceOpts): FlipSignal[] {
  if (bars.length < 30) return [];
  let out: FlipSignal[] = [];
  switch (source) {
    case 'msnr': {
      const p = o.msnr ?? MSNR_DEFAULTS;
      const res = runMsnr(bars, p);
      for (const L of res.levels)
        for (const s of L.signals) {
          if (s.kind === 'break') continue;
          // The guide's plan: entry at the signal close, stop beyond the wick + 0.15 ATR, TP2 as the target.
          const pl = msnrPlan(res, bars, L, s, msnrDirection(res, s.i));
          if ((o.msnrMinScore ?? 0) > pl.score) continue;
          out.push({ i: s.i, dir: s.dir, entry: pl.entry, stop: pl.stop, target: pl.tp2, label: `MSNR ${s.kind === 'touch3' ? 'TL 3rd touch' : `${L.type}${s.kind === 'retest' ? ' retest' : ''}`} ${pl.score}/6` });
        }
      break;
    }
    case 'drt':
      out = runDrt(bars).trades.map((t) => ({ i: t.i, dir: t.dir, entry: t.entry, stop: t.stop, target: t.target, label: `DRT ${DEFAULT_DRT.model}` }));
      break;
    case 'drtPred':
      out = runDrtPredictor(bars, DEFAULT_PRED).signals.map((s) => ({ i: s.i, dir: s.dir, entry: s.entry, stop: s.stop, target: s.target, label: `DRT predictor${s.at9 ? ' · 9AM' : ''}` }));
      break;
    case 'cdx':
      out = runCdx(bars, CDX_DEFAULTS, { tfMs: o.tfMs }).trades.filter((t) => t.res !== 0).map((t) => ({ i: t.i, dir: t.dir, entry: t.entry, stop: t.stop, target: t.t2, label: `CDX${t.rally ? ' rally' : ''}` }));
      break;
    case 'drtCdx': {
      const cdx = runCdx(bars, CDX_DEFAULTS, { tfMs: o.tfMs });
      out = runDrt(bars)
        .trades.filter((t) => cdx.dir[t.i] === t.dir)
        .map((t) => ({ i: t.i, dir: t.dir, entry: t.entry, stop: t.stop, target: t.target, label: 'DRT × CDX' }));
      break;
    }
    case 'crt': {
      const tf = o.tfMs < 3_600_000 ? 3_600_000 : o.tfMs * 4;
      const tfBars = resampleCrt(bars, tf).filter((b) => b.t + tf <= bars[bars.length - 1].t + o.tfMs);
      const res = runCrtTf(tf, tfBars, bars, CRT_DEFAULTS);
      for (const s of res.setups)
        for (const e of s.entries) {
          if (e.tFill === undefined) continue;
          const i = firstAtOrAfter(bars, e.tFill);
          if (i < bars.length) out.push({ i, dir: s.dir, entry: e.limit, stop: s.sl, target: s.tp2, label: `CRT ${tf / 3_600_000}H ${e.model}` });
        }
      break;
    }
    case 'ny9':
      for (const d of runOrb(bars, DEFAULT_ORB)) if (d.trade) out.push({ i: d.trade.i, dir: d.trade.dir, entry: d.trade.entry, stop: d.trade.stop, target: d.trade.target, label: 'NY 9AM FVG' });
      break;
  }
  return out.filter(valid).sort((a, b) => a.i - b.i);
}
