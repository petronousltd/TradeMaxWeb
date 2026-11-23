/**
 * ERL/IRL version of Pressure Flip: every flip signal with your saved Pressure Flip settings (auto best included, as on
 * the chart): market at the signal close, its stop (ATR / wick / hybrid) and its single R target.
 */
import { DEFAULT_PF, PfBar, PfParams, runPressureFlip } from '../../../indicators/pressureFlip';
import { EiAdapter, readStore } from '../types';

/** The mount's saved settings (src/ui/pressureFlipMount.ts keeps its loader private). */
interface PfUi {
  mode: PfParams['mode'];
  slMode: PfParams['slMode'];
  rr: number;
  atrMult: number;
  autoBest: boolean;
  useVolume: boolean;
  useRsi: boolean;
  oneTrade: boolean;
  cooldown: number;
}
const PF_UI_DEFAULTS: PfUi = {
  mode: 'balanced',
  slMode: 'atr',
  rr: DEFAULT_PF.rr,
  atrMult: DEFAULT_PF.atrMult,
  autoBest: true,
  useVolume: true,
  useRsi: true,
  oneTrade: true,
  cooldown: DEFAULT_PF.cooldown,
};

export const pressureFlipAdapter: EiAdapter = {
  id: 'pressure-flip',
  name: 'Pressure Flip',
  group: 'Order flow',
  note: 'Each pressure-flip signal (your settings, auto best as on the chart): market at the signal close, its stop, its R target.',
  minBars: 60,
  signals: ({ bars, app }) => {
    const S: PfUi = { ...PF_UI_DEFAULTS, ...readStore<PfUi>('trademax.pressureFlip.v1') };
    const pb: PfBar[] = bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v ?? 0 }));
    const r = runPressureFlip(pb, {
      mode: S.mode,
      slMode: S.slMode,
      rr: S.rr,
      atrMult: S.atrMult,
      optimizer: S.autoBest,
      autoBest: S.autoBest,
      useVolume: S.useVolume,
      useRsi: S.useRsi,
      oneTrade: S.oneTrade,
      cooldown: S.cooldown,
      tick: app.grid?.rowSize || DEFAULT_PF.tick,
    });
    return r.trades
      .filter((t) => bars[t.i] && (t.entry - t.sl) * t.dir > 0 && (t.tp - t.entry) * t.dir > 0)
      .map((t) => ({
        key: `pf|${t.dir}|${bars[t.i].t}`,
        dir: t.dir,
        i: t.i,
        entry: t.entry,
        stop: t.sl,
        target: t.tp,
        limit: false,
        label: t.auto ? 'Flip (auto)' : 'Flip',
        ...(t.result !== 'open' ? { engineR: t.result === 'win' ? t.rr : -1 } : {}),
      }));
  },
};
