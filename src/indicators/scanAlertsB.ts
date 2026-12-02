/**
 * Scanner alert items (pure) for the DRT × CDX scan and the Conf. entry (APA) scan — see src/indicators/scanAlerts.ts
 * for the contract: a stable key per setup + stage (candle time, side, level; never the time of the scan), whether the
 * stage is worth an alert, and the plan (entry / SL / TP) for the alert line. Stage words follow SCAN_STAGES in
 * src/notify/rules.ts (setup: limit waiting / signal · entry: in trade · exit: TP hit / SL hit).
 */
import type { CeOB } from './confEntry';
import type { DrtCdxAgreement } from './drtCdx';
import { keyPx, type ScanAlertCore } from './scanAlerts';

/**
 * DRT × CDX: only ★★ / ★★★ agreements alert (bias only is remembered). `tOf(i)` = time of bar i, `n` = closed bars
 * scanned (bars-ago counts from n − 1).
 */
export function drtCdxAlert(ag: DrtCdxAgreement | undefined, tOf: (i: number) => number | undefined, n: number): ScanAlertCore | undefined {
  if (!ag || !ag.dir || !ag.plan) return undefined;
  const dir = ag.dir as 1 | -1;
  const live = ag.tier >= 2;
  const p = ag.plan;
  const target = p.targets[0]?.p;
  const st = ag.cdx.st;
  if (p.from === 'CDX trade' && st.open) {
    const t = tOf(n - 1 - st.open.barsIn);
    return { key: `cdx|${t}|${dir}|${keyPx(st.open.entry)}|open`, live, stage: 'in trade', dir, entry: st.open.entry, stop: st.open.stop, target: target ?? st.open.t1, t };
  }
  if (p.from === 'CDX OTE' && st.ote) return { key: `ote|${dir}|${keyPx(st.ote.level)}|${keyPx(st.ote.stop)}`, live, stage: 'limit waiting', dir, entry: st.ote.level, stop: st.ote.stop, target: target ?? st.ote.target };
  const g = ag.drt.signal;
  if (p.from === 'DRT program' && g) {
    const t = tOf(g.i);
    const how = g.how === 'open' ? 'open' : g.how;
    const stage = g.how === 'open' ? 'in trade' : g.how === 'target' ? 'TP hit' : g.how === 'stop' ? 'SL hit' : 'closed';
    return { key: `drt|${t}|${dir}|${keyPx(g.entry)}|${how}`, live: live && stage !== 'closed', stage, dir, entry: g.entry, stop: g.stop, target: target ?? g.target, t };
  }
  // Agreement on a fresh CDX signal (no plan level yet): the signal candle is the setup.
  if (ag.cdx.kind === 'signal' && st.last) {
    const t = tOf(n - 1 - st.last.barsAgo);
    return { key: `sig|${t}|${dir}`, live, stage: 'signal', dir, entry: p.entry, stop: p.stop, target, t };
  }
  // Zone / trend agreement only: one alert per side and tier until it changes.
  return { key: `bias|${dir}|${ag.tier}`, live: false, stage: 'watch', dir };
}

/** Conf. entry (APA): limit waiting → in trade → TP hit / SL hit. `tOf(i)` = time of bar i. */
export function confEntryAlert(o: CeOB | undefined, tOf: (i: number) => number | undefined): ScanAlertCore | undefined {
  if (!o || !o.valid) return undefined;
  const t = tOf(o.i);
  const id = `${o.module ?? 'OB'}|${t}|${o.dir}|${keyPx(o.entry)}`;
  const base = { dir: o.dir, stop: o.stop, target: o.tp2, t };
  if (o.state === 'waiting') return { ...base, key: `${id}|waiting`, live: true, stage: 'limit waiting', entry: o.entry };
  if (o.state !== 'entered') return undefined;
  const entry = o.fill ?? o.entry;
  if (!o.outcome) return { ...base, key: `${id}|open`, live: true, stage: 'in trade', entry };
  const how = o.outcome.how;
  const stage = how === 'tp2' ? 'TP hit' : how === 'sl' ? 'SL hit' : how === 'be' ? 'TP1 hit · stop at breakeven' : 'closed';
  return { ...base, key: `${id}|${how}`, live: how !== 'time', stage, entry };
}
