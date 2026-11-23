/**
 * ERL/IRL version of CRT Pro: every entry of every confirmed CRT on the user's enabled CRT timeframes (closed TF candles
 * resampled from the chart): limit at the entry model's limit, stop = the CRT's SL, target = its TP2.
 */
import { CRT_DEFAULTS, CrtParams, resampleCrt, runCrtTf } from '../../../indicators/crt';
import { tfBucketStart, tfNextStart } from '../../../core/timeframes';
import { CRT_UI_DEFAULTS, crtParamsOf, CrtSettings } from '../../crtMount';
import { EiAdapter, idxAtOrBefore, idxBefore, readStore } from '../types';

export const crtProAdapter: EiAdapter = {
  id: 'crt-pro',
  name: 'CRT Pro',
  group: 'Liquidity & CRT',
  note: 'Each CRT entry (Fibo / iFVG / Demand / Golden Zone) on your enabled CRT timeframes: limit at the entry, CRT stop, TP2; known once the CRT is confirmed and the entry zone exists.',
  minBars: 60,
  signals: ({ bars, barMs }) => {
    const S: CrtSettings = { ...CRT_UI_DEFAULTS, ...readStore<CrtSettings>('trademax.crt.v1') };
    const p: CrtParams = { ...CRT_DEFAULTS, ...crtParamsOf(S) };
    const tfs = ([
      [S.tf1, S.show1],
      [S.tf2, S.show2],
      [S.tf3, S.show3],
    ] as Array<[number, boolean]>)
      .filter(([tf, on]) => on && tf > barMs)
      .map(([tf]) => tf);
    if (!bars.length) return [];
    const last = bars[bars.length - 1];
    const out = [];
    for (const tf of [...new Set(tfs)]) {
      const formingStart = tfBucketStart(last.t + barMs, tf);
      const closedTf = resampleCrt(bars, tf).filter((c) => tfNextStart(c.t, tf) <= formingStart);
      const res = runCrtTf(tf, closedTf, bars, p);
      for (const s of res.setups) {
        if (!s.confirmed) continue;
        for (const e of s.entries) {
          const i = Math.max(idxBefore(bars, s.tConf), idxAtOrBefore(bars, e.tShown));
          if (i < 0) continue;
          out.push({ key: `crt|${tf}|${s.t2}|${e.model}`, dir: e.dir, i, entry: e.limit, stop: s.sl, target: s.tp2, limit: true, label: `CRT ${e.model}`, ...(e.r !== undefined ? { engineR: e.r } : {}) });
        }
      }
    }
    return out.sort((a, b) => a.i - b.i);
  },
};
