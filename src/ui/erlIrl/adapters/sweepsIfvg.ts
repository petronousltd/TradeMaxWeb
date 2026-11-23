/** ERL/IRL version of Sweeps + IFVG: its sweep → IFVG signals (limit at the IFVG, stop beyond the sweep, its target). */
import { runSweepsIfvgMsnr } from '../../../indicators/sweepsIfvgMsnr';
import { loadSweepsIfvgUi, sweepsIfvgParamsFor } from '../../sweepsIfvgMount';
import type { EiAdapter } from '../types';

export const sweepsIfvgAdapter: EiAdapter = {
  id: 'sweeps-ifvg',
  name: 'Sweeps + IFVG',
  group: 'Liquidity & CRT',
  note: 'Each sweep → IFVG signal (skipped ones included): limit at the IFVG entry, its stop beyond the sweep, its target; known on the inversion bar.',
  signals: ({ bars, symbol, barMs }) => {
    const r = runSweepsIfvgMsnr(bars, sweepsIfvgParamsFor(loadSweepsIfvgUi(), symbol, barMs));
    return r.signals.map((s) => ({
      key: `sif|${s.dir}|${bars[s.i]?.t}`,
      dir: s.dir,
      i: s.i,
      entry: s.entry,
      stop: s.stop,
      target: s.target,
      limit: true,
      label: 'IFVG',
      ...(s.r !== undefined ? { engineR: s.r } : {}),
    }));
  },
};
