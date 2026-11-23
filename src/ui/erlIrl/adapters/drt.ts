/**
 * ERL/IRL versions of DRT (Dealing Range Theory), the two profiles the DRT panel offers (drtRun, unchanged, with the
 * saved DRT settings; the profile is fixed per adapter):
 *  - 'drt'      reversal (raid → close through the 25DRT): every confirmed range, known on its confirmation close;
 *               limit at the 25DRT / 50DRT (the CID model enters at the confirmation close), its stop and target.
 *  - 'drt-cont' Type 1 continuation: every leg, limit at the 25 / 50 / 75DRT retrace. The leg's end keeps moving while
 *               price extends, so a signal is known on the close of the last extension bar (or the structure break).
 */
import { DEFAULT_DRT_CONT, DrtBar, DrtRange, DrtTrade } from '../../../indicators/drt';
import type { EiSignal } from '../../../indicators/erlIrl';
import { DRT_UI_DEFAULTS, drtRun, DrtSettings } from '../../drtMount';
import { EiAdapter, readStore } from '../types';

const loadDrt = (): DrtSettings => ({ ...DRT_UI_DEFAULTS, ...readStore<DrtSettings>('trademax.drt.v1') });
const toDrt = (bars: readonly { t: number; o: number; h: number; l: number; c: number }[]): DrtBar[] => bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c }));

function engineR(trades: readonly DrtTrade[]): Map<DrtRange, number> {
  const m = new Map<DrtRange, number>();
  for (const t of trades) if (t.how !== 'open') m.set(t.range, t.r);
  return m;
}

const ok = (r: DrtRange) => Number.isFinite(r.entry) && Number.isFinite(r.stop) && Number.isFinite(r.target) && (r.entry - r.stop) * r.dir > 0 && (r.target - r.entry) * r.dir > 0;

export const drtAdapter: EiAdapter = {
  id: 'drt',
  name: 'DRT reversal',
  group: 'Liquidity & CRT',
  note: 'Each confirmed DRT reversal range (unfilled ones included), known on the confirmation close: limit at your 25DRT / 50DRT entry (CID = market at that close), its stop beyond the DRL / DRH, its target.',
  minBars: 60,
  signals: ({ bars }) => {
    if (bars.length < 60) return [];
    const S = loadDrt();
    const res = drtRun(toDrt(bars), { ...S, profile: 'reversal' });
    const rOf = engineR(res.trades);
    const out: EiSignal[] = [];
    for (const r of res.ranges) {
      let i = r.defI;
      if (!bars[i]) continue;
      // 50DRT: the pullback limit is only armed once a close goes beyond the 50DRT (on the confirmation bar or later).
      if (S.model === '50') {
        const d = r.dir;
        const beyond = (j: number) => (d === 1 ? bars[j].c > r.entry : bars[j].c < r.entry);
        if (!beyond(i)) {
          let k = -1;
          for (let j = i + 1; j < bars.length; j++) {
            if ((d === 1 ? bars[j].c < r.lo : bars[j].c > r.hi) || (d === 1 ? bars[j].h >= r.target : bars[j].l <= r.target)) break;
            if (beyond(j)) {
              k = j;
              break;
            }
          }
          if (k < 0) continue; // never armed: the engine placed no limit
          i = k;
        }
      }
      const market = S.model === 'cid';
      const entry = market ? bars[i].c : r.entry;
      if (!ok({ ...r, entry })) continue;
      const er = rOf.get(r);
      out.push({ key: `drt|${r.dir}|${bars[i].t}|${S.model}`, dir: r.dir, i, entry, stop: r.stop, target: r.target, limit: !market, label: `DRT ${S.model}`, ...(er !== undefined ? { engineR: er } : {}) });
    }
    return out;
  },
};

export const drtContAdapter: EiAdapter = {
  id: 'drt-cont',
  name: 'DRT continuation',
  group: 'Liquidity & CRT',
  note: 'Each DRT Type 1 continuation leg (unfilled ones included): limit at your 25 / 50 / 75DRT retrace, stop beyond the DRH / DRL, target the leg end; known on the close of the last bar that extended the leg.',
  minBars: 60,
  signals: ({ bars }) => {
    if (bars.length < 60) return [];
    const S = loadDrt();
    const res = drtRun(toDrt(bars), { ...S, profile: 'continuation' });
    const rOf = engineR(res.trades);
    const out: EiSignal[] = [];
    for (const r of res.ranges) {
      if (!ok(r)) continue;
      // The final levels use the leg's end as of the bar before the fill / end: the last extension bar (or the break).
      const end = Math.min(bars.length - 1, r.fillI !== undefined ? r.fillI - 1 : r.defI + DEFAULT_DRT_CONT.expiry);
      let i = r.defI;
      for (let j = end; j > r.defI; j--)
        if (r.dir === -1 ? bars[j].l === r.lo : bars[j].h === r.hi) {
          i = j;
          break;
        }
      if (!bars[i]) continue;
      const er = rOf.get(r);
      out.push({ key: `drt-cont|${r.dir}|${bars[r.defI].t}|${S.contLevel}`, dir: r.dir, i, entry: r.entry, stop: r.stop, target: r.target, limit: true, label: `DRT cont ${S.contLevel}`, ...(er !== undefined ? { engineR: er } : {}) });
    }
    return out.sort((a, b) => a.i - b.i);
  },
};
