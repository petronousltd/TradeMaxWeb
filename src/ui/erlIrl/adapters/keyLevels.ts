/**
 * ERL/IRL version of Key Levels: every reject and retest event with your saved Key Levels settings, as a market signal
 * at the event bar's close (dir = the event's), stop beyond the zone's far edge ∓ 0.1 ATR, 2R target. The zone's far edge
 * is read as of the event bar: the engine is re-run on the bars up to that bar (zones grow and merge later), so no later
 * bar is used. Confluence references (PDH / PDL …) only change the scores, not the events, and are left out.
 */
import type { EiSignal } from '../../../indicators/erlIrl';
import { KlBar, runKeyLevels } from '../../../indicators/keyLevels';
import { loadKeyLevelsUi } from '../../keyLevelsMount';
import { eiAtr, EiAdapter } from '../types';

export const keyLevelsAdapter: EiAdapter = {
  id: 'key-levels',
  name: 'Key Levels',
  group: 'Structure & SMC',
  note: 'Each zone reject / retest (your settings): market at the event close, stop beyond the zone’s far edge (as of that bar) ∓ 0.1 ATR, 2R target.',
  minBars: 60,
  signals: ({ bars }) => {
    const n = bars.length;
    if (n < 30) return [];
    const p = loadKeyLevelsUi().p;
    const kb: KlBar[] = bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, ...(b.v !== undefined ? { v: b.v } : {}) }));
    const full = runKeyLevels(kb, p);
    const evs = full.events.filter((e) => e.kind === 'reject' || e.kind === 'retest');
    const atr = eiAtr(bars);
    const out: EiSignal[] = [];
    // One prefix run per event bar: the zones exactly as they stood at that close.
    const byBar = new Map<number, typeof evs>();
    for (const e of evs) byBar.set(e.i, [...(byBar.get(e.i) ?? []), e]);
    for (const [i, list] of byBar) {
      const zones = i === n - 1 ? full.zones : runKeyLevels(kb.slice(0, i + 1), p).zones;
      const b = bars[i];
      const a = atr[i] > 0 ? atr[i] : b.h - b.l;
      for (const e of list) {
        const z = zones.find((x) => x.id === e.zone);
        if (!z) continue;
        const entry = b.c;
        const stop = e.dir === 1 ? z.bottom - 0.1 * a : z.top + 0.1 * a;
        const risk = (entry - stop) * e.dir;
        if (!(risk > 0)) continue;
        out.push({ key: `kl|${e.dir}|${b.t}|${e.kind}|${e.zone}`, dir: e.dir, i, entry, stop, target: entry + e.dir * 2 * risk, limit: false, label: e.kind === 'retest' ? 'KL retest' : 'KL reject' });
      }
    }
    return out.sort((x, y) => x.i - y.i);
  },
};
