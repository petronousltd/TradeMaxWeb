/**
 * ERL/IRL version of the AMD Cycle (Power of 3): each cycle's displacement (day and / or 4H, as your saved AMD Cycle
 * mode and the chart timeframe allow, like the mount) as a market signal at the displacement bar's close, stop beyond
 * the cycle's manipulation extreme (the swept extreme the leg starts from) ∓ 0.1 ATR, target = its first expansion
 * target beyond the entry: the opposite range extreme (Asia range / prior 4H candle), else 1× / 2× the range beyond it.
 * The range and the manipulation extreme are final by the displacement bar (both are fixed once the cycle is biased).
 */
import { Cycle, DcBar, DcUnit, runDayCycle } from '../../../indicators/dayCycle';
import type { EiSignal } from '../../../indicators/erlIrl';
import { loadDayCycleUi } from '../../dayCycleMount';
import { eiAtr, EiAdapter } from '../types';

const H4 = 4 * 3_600_000;

function signalOf(c: Cycle, bars: readonly DcBar[], atr: readonly number[]): EiSignal | undefined {
  const dp = c.disp;
  const rg = c.range;
  if (!dp || c.legFrom === undefined || !rg || !(rg.hi > rg.lo)) return undefined;
  const i = dp.i;
  const b = bars[i];
  if (!b) return undefined;
  const dir = dp.dir;
  const a = atr[i] > 0 ? atr[i] : b.h - b.l;
  const entry = b.c;
  const stop = c.legFrom - dir * 0.1 * a;
  if (!((entry - stop) * dir > 0)) return undefined;
  const range = rg.hi - rg.lo;
  const base = dir === 1 ? rg.hi : rg.lo;
  const target = [base, base + dir * range, base + dir * 2 * range].find((x) => (x - entry) * dir > 0);
  if (target === undefined) return undefined;
  const U = c.unit === '4h' ? '4H' : 'Day';
  return { key: `amd|${c.unit}|${dir}|${b.t}`, dir, i, entry, stop, target, limit: false, label: `AMD ${U}${c.textbook ? ' ★' : ''}` };
}

export const amdCycleAdapter: EiAdapter = {
  id: 'amd-cycle',
  name: 'AMD Cycle',
  group: 'Liquidity & CRT',
  note: 'Each Day / 4H cycle displacement (your settings and mode): market at the displacement close, stop beyond the manipulation extreme ∓ 0.1 ATR, target = the first expansion target (opposite range extreme).',
  minBars: 60,
  signals: ({ bars, barMs }) => {
    if (!bars.length || !(barMs > 0)) return [];
    const S = loadDayCycleUi();
    const db: DcBar[] = bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c }));
    const nowTs = bars[bars.length - 1].t + barMs;
    const atr = eiAtr(bars);
    const units: DcUnit[] = [];
    if (S.mode !== '4h' && barMs <= 3_600_000) units.push('day');
    if (S.mode !== 'day' && barMs < H4) units.push('4h');
    const out: EiSignal[] = [];
    for (const unit of units) {
      for (const c of runDayCycle(db, S.p, nowTs, unit).cycles) {
        const s = signalOf(c, db, atr);
        if (s) out.push(s);
      }
    }
    return out.sort((a, b) => a.i - b.i);
  },
};
