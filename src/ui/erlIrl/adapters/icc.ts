/**
 * ERL/IRL version of ICC (Indication · Correction · Continuation): every continuation entry the engine took.
 * Break entries (the default) are a stop order at the level of interest that is armed once the correction and the
 * small-TF shift are known, so the signal is the bar before the break (limit = touch fill at the engine's fill price);
 * close entries fill at the breaking bar's close. Stop = the correction extreme (or the halfway), target = the
 * indication's extreme. News blackouts are not applied (the calendar is fetched by the mount; adapters never fetch).
 */
import { ICC_DEFAULTS, IccParams, runIcc } from '../../../indicators/icc';
import type { EiSignal } from '../../../indicators/erlIrl';
import { EiAdapter, readStore } from '../types';

type Saved = Omit<IccParams, 'blackouts'>;

export const iccAdapter: EiAdapter = {
  id: 'icc',
  name: 'ICC',
  group: 'Structure & SMC',
  note: 'Each ICC continuation entry: break mode = a stop at the LOI armed on the bar before the break (no news blackouts); close mode = market on the break close; stop beyond the correction, target the indication extreme.',
  minBars: 60,
  signals: ({ bars }) => {
    const raw = readStore<{ p: Partial<Saved> }>('trademax.icc.v1');
    const { blackouts: _b, ...base } = ICC_DEFAULTS;
    const P: IccParams = { ...base, ...(raw.p ?? {}), blackouts: [] };
    const r = runIcc(bars, P);
    const out: EiSignal[] = [];
    for (const s of r.setups) {
      if (s.iEntry === undefined || s.entry === undefined || s.stop === undefined || s.target === undefined) continue;
      const brk = P.entry === 'break';
      const i = brk ? s.iEntry - 1 : s.iEntry;
      if (i < 0) continue;
      out.push({
        key: `icc|${s.dir}|${bars[s.iInd]?.t}|${P.entry}`,
        dir: s.dir,
        i,
        entry: brk ? s.entry : bars[i].c,
        stop: s.stop,
        target: s.target,
        limit: brk,
        label: brk ? 'ICC break' : 'ICC close',
        ...(s.r !== undefined ? { engineR: s.r } : {}),
      });
    }
    return out.sort((a, b) => a.i - b.i);
  },
};
