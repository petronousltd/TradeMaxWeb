/**
 * MSNR filters for Sweeps + IFVG (pure). Uses the MSNR engine (./msnr.ts) on the same bars:
 *  - "on a level": an active (confirmed, not broken) MSNR level on the trade's side (resistance for shorts, support
 *    for longs) inside the IFVG box ± msnrTol × ATR on the inversion bar;
 *  - "swept level": the swept swing is such a level on the sweep bar (within msnrTol × ATR).
 * Filter (msnrRequire): trade only when the IFVG is on a level of the side's types (default shorts SBR / OCL, longs OCL).
 * Veto (msnrVeto): skip when the swept swing is a level of the side's veto types (default longs RBS / wick-50 %).
 * Both use only levels known on that bar, so nothing repaints. Defaults come from the 2026-11-22 study (see the
 * Pack 16 hand-over note): in-sample, crypto only — treat them as a starting point.
 */
import type { AlcBar } from './alchemist';
import { MSNR_DEFAULTS, msnrPriceAt, runMsnr, type MsnrLevel, type MsnrType } from './msnr';
import { runSweepsIfvg, SWEEPS_IFVG_DEFAULTS, type IfvgSignal, type SignalGate, type SweepsIfvgParams, type SweepsIfvgResult } from './sweepsIfvg';

const active = (L: MsnrLevel, i: number) => L.iAct <= i && (L.iBroken === undefined || L.iBroken > i);

/** The MSNR level types a signal's IFVG sits on and its swept swing is (same side as the trade). */
export function msnrConfluenceOf(levels: readonly MsnrLevel[], atr: readonly number[], s: IfvgSignal, tolAtr: number): { on: MsnrType[]; swept: MsnrType[] } {
  const on = new Set<MsnrType>();
  const swept = new Set<MsnrType>();
  const i = s.i;
  const j = s.sweep.i;
  const tolI = tolAtr * (atr[i] || 0);
  const tolJ = tolAtr * (atr[j] || 0);
  for (const L of levels) {
    if (L.side !== s.dir) continue;
    if (active(L, i)) {
      const p = msnrPriceAt(L, i);
      if (p >= s.ifvg.bottom - tolI && p <= s.ifvg.top + tolI) on.add(L.type);
    }
    if (active(L, j) && Math.abs(msnrPriceAt(L, j) - s.sweep.level) <= tolJ) swept.add(L.type);
  }
  return { on: [...on], swept: [...swept] };
}

/** The filter / veto decision for one signal. */
export function msnrDecision(dir: 1 | -1, c: { on: readonly MsnrType[]; swept: readonly MsnrType[] }, P: Pick<SweepsIfvgParams, 'msnrRequire' | 'msnrShort' | 'msnrLong' | 'msnrVeto' | 'msnrVetoShort' | 'msnrVetoLong'>): boolean {
  if (P.msnrRequire) {
    const want = dir === -1 ? P.msnrShort : P.msnrLong;
    if (!c.on.some((t) => want.includes(t))) return false;
  }
  if (P.msnrVeto) {
    const bad = dir === -1 ? P.msnrVetoShort : P.msnrVetoLong;
    if (c.swept.some((t) => bad.includes(t))) return false;
  }
  return true;
}

/** A gate for runSweepsIfvg from the MSNR levels of the same bars. */
export function msnrGate(bars: readonly AlcBar[], P: Pick<SweepsIfvgParams, 'msnrRequire' | 'msnrShort' | 'msnrLong' | 'msnrVeto' | 'msnrVetoShort' | 'msnrVetoLong' | 'msnrTol'>): SignalGate {
  const ms = runMsnr(bars, { ...MSNR_DEFAULTS, lookback: bars.length + 1 });
  return (s) => {
    const c = msnrConfluenceOf(ms.levels, ms.atr, s, P.msnrTol);
    return { ok: msnrDecision(s.dir, c, P), ...c };
  };
}

/** runSweepsIfvg with the MSNR filter / veto applied when either is on (otherwise the plain engine, no MSNR cost). */
export function runSweepsIfvgMsnr(bars: readonly AlcBar[], params: Partial<SweepsIfvgParams> = {}): SweepsIfvgResult {
  const P = { ...SWEEPS_IFVG_DEFAULTS, ...params };
  return runSweepsIfvg(bars, P, P.msnrRequire || P.msnrVeto ? { gate: msnrGate(bars, P) } : {});
}
