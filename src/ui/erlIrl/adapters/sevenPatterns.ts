/**
 * ERL/IRL version of 7 Patterns (Floyd): every pattern signal of the enabled patterns (cancelled ones included).
 * Stop-order patterns = a touch fill at the book's stop-entry level from the next bar; market patterns (reversed
 * pivot, closing price reversal) enter at the signal bar's close (the engine: the next open). Stop = the book's stop,
 * target = its 2 R. The chart's min-confluence filter is applied with patterns on this bar and the one before only
 * (the engine's ±1 bar count would look one bar ahead).
 */
import { runSevenPatterns, SP_SHORT, SpPattern } from '../../../indicators/sevenPatterns';
import type { EiSignal } from '../../../indicators/erlIrl';
import { EiAdapter, readStore } from '../types';

/** The chart's pattern switches by default (bookPatternsMount UI_DEFAULTS.sp). */
const SP_ON: Record<SpPattern, boolean> = { pin: true, inside: true, twobar: true, failure: true, pivot: false, naked: true, cpr: true };

export const sevenPatternsAdapter: EiAdapter = {
  id: 'seven-patterns',
  name: '7 Patterns',
  group: 'Patterns',
  note: "Each pattern signal (cancelled ones included): stop entries as a touch fill at the book's entry from the next bar, market patterns at the signal close; the book's stop, 2 R target; known on the pattern's last bar.",
  minBars: 40,
  signals: ({ bars }) => {
    const S = readStore<{ sp: Partial<Record<SpPattern, boolean>>; spTrend: boolean; spMinConf: number }>('trademax.bookPatterns.v1');
    const r = runSevenPatterns(bars, { enabled: { ...SP_ON, ...(S.sp ?? {}) }, trendFilter: S.spTrend ?? false });
    const minConf = Math.max(1, Number(S.spMinConf) || 1);
    const sigs = r.signals;
    const out: EiSignal[] = [];
    for (const s of sigs) {
      if (minConf > 1) {
        const conf = new Set(sigs.filter((x) => x.dir === s.dir && (x.i === s.i || x.i === s.i - 1)).map((x) => x.pat)).size;
        if (conf < minConf) continue;
      }
      const d = s.dir;
      let entry: number, target: number;
      if (s.order === 'market') {
        // Planned on the signal bar's close (the engine later re-bases entry / targets on the next open).
        entry = bars[s.i].c;
        target = entry + d * 2 * Math.abs(entry - s.stop);
      } else {
        // The stop-entry level as planned: the engine overwrites s.entry with the fill (a gap = the open), but t1 keeps
        // the plan (t1 = e0 + d·|e0 − stop|) → e0 = (t1 + stop) / 2.
        entry = (s.t1 + s.stop) / 2;
        target = s.t2;
      }
      out.push({
        key: `sp|${d}|${bars[s.i]?.t}|${s.pat}`,
        dir: d,
        i: s.i,
        entry,
        stop: s.stop,
        target,
        limit: s.order === 'stop',
        label: SP_SHORT[s.pat],
        ...(s.outcome ? { engineR: s.outcome.r } : {}),
      });
    }
    return out;
  },
};
