/**
 * ERL/IRL version of the DRT Predictor (runDrtPredictor, unchanged, with the saved predictor settings): its SELL / BUY
 * programs (order-block MT rejection in the extreme premium / discount), entry at the signal close, stop beyond the OB
 * + buffer, its program target (50 DRT / 25-75 DRT / range extreme).
 */
import type { DrtBar } from '../../../indicators/drt';
import { DEFAULT_PRED, PredParams, runDrtPredictor } from '../../../indicators/drtPredictor';
import { DRT_PRED_DEFAULTS, DrtPredSettings } from '../../drtPredictorMount';
import { EiAdapter, readStore } from '../types';

export const drtPredictorAdapter: EiAdapter = {
  id: 'drt-predictor',
  name: 'DRT Predictor',
  group: 'Liquidity & CRT',
  note: 'Each SELL / BUY program (order-block mean-threshold rejection in the extreme premium / discount): entry at the signal close, its stop beyond the OB, its program target. The engine allows one position at a time.',
  minBars: 60,
  signals: ({ bars }) => {
    if (bars.length < 60) return [];
    const S: DrtPredSettings = { ...DRT_PRED_DEFAULTS, ...readStore<DrtPredSettings>('trademax.drtPredictor.v1') };
    const p: PredParams = { ...DEFAULT_PRED, pivot: S.pivot, target: S.target, require9am: S.require9am };
    const b: DrtBar[] = bars.map((x) => ({ t: x.t, o: x.o, h: x.h, l: x.l, c: x.c }));
    return runDrtPredictor(b, p)
      .signals.filter((s) => bars[s.i] && (s.entry - s.stop) * s.dir > 0 && (s.target - s.entry) * s.dir > 0)
      .map((s) => ({
        key: `drt-pred|${s.dir}|${bars[s.i].t}|${s.obI}`,
        dir: s.dir,
        i: s.i,
        entry: bars[s.i].c,
        stop: s.stop,
        target: s.target,
        limit: false,
        label: s.at9 ? 'DRT P 9AM' : 'DRT P',
        ...(s.r !== undefined && s.how !== 'open' ? { engineR: s.r } : {}),
      }));
  },
};
