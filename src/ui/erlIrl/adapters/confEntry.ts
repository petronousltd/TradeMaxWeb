/**
 * ERL/IRL version of Confirmation Entry (the OB "shift" engine under APA): every VALID order block (RR-skipped ones
 * included) as a limit at its entry (OB edge or 50 %) from the bar it became valid, stop beyond the OB, target = TP2 as
 * it stood on that bar (the engine lets a Fib-0 TP2 follow the leg while it waits; that later move is not used).
 */
import { CeBar, CeOB, CeParams, CeResult, CeRunOpts, runConfEntry } from '../../../indicators/confEntry';
import type { EiSignal } from '../../../indicators/erlIrl';
import { ceIndexAt, ceParamsOf, ConfEntrySettings, loadConfEntrySettings } from '../../confEntryMount';
import type { EiAdapter, EiAdapterCtx } from '../types';

/** TP2 as known on the validation bar (before ceTrack let a Fib-0 target follow the leg). */
export function ceTp2AtValidation(o: CeOB, res: Pick<CeResult, 'legAt'>, p: CeParams): number {
  if (p.tpMode !== 'fib0' || o.leg?.manual) return o.tp2;
  if (o.leg) {
    const L = res.legAt(o.vI);
    return L ? (o.dir === -1 ? L.lo : L.hi) : o.tp2;
  }
  return o.entry + o.dir * p.fixedR * Math.abs(o.entry - o.stop);
}

/** The user's drawn Fib for this chart, as the mount passes it (when both points are on the bars). */
export function ceDrawnOpt(S: ConfEntrySettings, bars: readonly CeBar[], ctx: Pick<EiAdapterCtx, 'app' | 'symbol' | 'barMs'>): CeRunOpts['drawn'] {
  const key = `${ctx.app.feed?.feedKind ?? ''}|${ctx.app.feed?.symbol ?? ctx.symbol}|${ctx.app.cfg?.timeframeMs ?? ctx.barMs}`;
  const dw = S.drawn?.[key];
  if (!dw) return undefined;
  const hiI = ceIndexAt(bars, dw.hiT);
  const loI = ceIndexAt(bars, dw.loT);
  return hiI >= 0 && loI >= 0 ? { dir: dw.dir, hi: dw.hi, lo: dw.lo, hiI, loI } : undefined;
}

/** CeOB setups → signals (valid ones, known on vI). */
export function ceSignals(prefix: string, setups: readonly CeOB[], res: Pick<CeResult, 'legAt'>, p: CeParams, bars: readonly CeBar[]): EiSignal[] {
  const out: EiSignal[] = [];
  for (const o of setups) {
    if (!o.valid || o.vI < 0 || o.vI >= bars.length) continue;
    const tag = o.tag ?? o.module ?? 'OB';
    out.push({
      key: `${prefix}|${o.dir}|${bars[o.vI].t}|${bars[o.i]?.t}|${tag}`,
      dir: o.dir,
      i: o.vI,
      entry: o.entry,
      stop: o.stop,
      target: ceTp2AtValidation(o, res, p),
      limit: true,
      label: tag,
      ...(o.outcome ? { engineR: o.outcome.r } : {}),
    });
  }
  return out.sort((a, b) => a.i - b.i);
}

export const confEntryAdapter: EiAdapter = {
  id: 'conf-entry',
  name: 'Confirmation Entry',
  group: 'Structure & SMC',
  note: 'Each valid order block (FVG + BOS + engulf, in premium / discount; RR-skipped ones included): limit at its entry, stop beyond the OB, TP2 as on the validation bar; known when the OB becomes valid.',
  minBars: 40,
  signals: (ctx) => {
    const { bars } = ctx;
    const S = loadConfEntrySettings();
    const p = ceParamsOf(S);
    const res = runConfEntry(bars, p, { drawn: ceDrawnOpt(S, bars, ctx) });
    return ceSignals('ce', res.obs, res, p, bars);
  },
};
