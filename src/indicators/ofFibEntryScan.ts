/**
 * OF Fib Entry scan row (src/ui/moreScansMount.ts): runOfFib — the same engine the chart draws — on one market's closed
 * candles. Scan candles carry no footprint, so zones come from each candle's volume spread over its range (an estimate;
 * the chart uses the real bid / ask at price). Stages (the words of src/notify/rules.ts SCAN_STAGES):
 *   - "triggered · in trade" — the stop filled, trade open (rank 7);
 *   - "armed · buy stop X (1.618)" — the zone was tapped, the stop order works (rank 6);
 *   - "setup · ★ buyer zone lo–hi, waiting for the tap of 1 @ X" (rank 5);
 *   - "TP hit" / "SL hit" — the trade closed on the last 3 candles (rank 4);
 *   - otherwise "watch · …".
 * Pure.
 */
import type { CrtBar } from './crt';
import type { ScanHit } from './crtIrlScan';
import { OF_DEFAULTS, runOfFib, type OfParams, type OfSetup } from './ofFibEntry';
import { FUT_SPECS, calcFutRoot } from '../exec/sizeCalc';
import { barVol, planLine, planMarksAt, scanPx, type ScanPlan } from './scanPlanLine';

/** The instrument tick: the futures contract's (ES / NQ 0.25 …), else a ten-thousandth of price rounded to a power of ten. */
export function ofScanTick(symbol: string | undefined, price: number): number {
  const root = symbol ? calcFutRoot(symbol) : undefined;
  if (root) return FUT_SPECS[root].tick;
  return price > 0 ? 10 ** Math.floor(Math.log10(price * 1e-4)) : 0.01;
}

export function ofFibScanBars(bars: readonly CrtBar[], p: Partial<OfParams> = {}, symbol?: string): ScanHit {
  const P: OfParams = { ...OF_DEFAULTS, ...p };
  const L = bars.length - 1;
  const price = bars[L]?.c ?? NaN;
  // Tick 0 (= the chart's tick) has no chart here: the contract's tick, else one derived from price.
  if (!(P.tickSize > 0)) P.tickSize = ofScanTick(symbol, price);
  const r = runOfFib(
    bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: barVol(b) })),
    P,
  );
  const st = r.stats;
  const record = st.trades ? `${(st.winRate * 100).toFixed(0)}% of ${st.trades} trades` : st.taps ? `${st.taps} taps, ${(st.cancelRate * 100).toFixed(0)}% absorbed` : 'no tap yet';
  const recordSub = st.trades ? `${st.sumR >= 0 ? '+' : ''}${st.sumR.toFixed(1)}R · ${(st.fillRate * 100).toFixed(0)}% of taps filled` : '';
  const base = { record, recordSub, price };
  const t = (i: number | undefined) => (i === undefined ? undefined : bars[Math.min(i, L)]?.t);
  const plan = (s: OfSetup): ScanPlan => ({ dir: s.dir, entry: s.entry ?? s.order ?? s.fib1, stop: s.sl ?? s.fib0, target: s.tp ?? s.fib1 + s.dir * 3 * Math.abs(s.fib1 - s.fib0) });
  const zoneTxt = (s: OfSetup) => `${s.dir === 1 ? 'buyer' : 'seller'} zone ${scanPx(s.zone.lo)}–${scanPx(s.zone.hi)}`;
  const zones = (s: OfSetup) => [{ top: s.zone.hi, bot: s.zone.lo, label: s.dir === 1 ? 'buyers' : 'sellers', color: s.dir === 1 ? '#66bb6a' : '#ef9a9a', t: t(s.iZone) }];
  const live = [r.now.long, r.now.short].filter((s): s is OfSetup => !!s);
  const filled = live.find((s) => s.state === 'filled');
  if (filled) {
    const at = t(filled.iFill);
    return { ...base, stage: 'triggered · in trade', rank: 7, dir: filled.dir, at, lines: [`${planLine(plan(filled))} (${filled.fillLevel} fill, target ${filled.tpLabel})`, zoneTxt(filled)], key: `${at}|${filled.dir}|open`, distPct: price ? (Math.abs(price - filled.entry!) / price) * 100 : undefined, marks: planMarksAt(plan(filled), at), zones: zones(filled) };
  }
  const order = live.find((s) => s.state === 'live');
  if (order) {
    const at = t(order.iTap);
    const lvl = String(Number(order.levels[order.stopIdx!].toFixed(3)));
    return {
      ...base,
      stage: `armed · ${order.dir === 1 ? 'buy' : 'sell'} stop ${scanPx(order.order!)} (${lvl})`,
      rank: 6,
      dir: order.dir,
      at,
      lines: [`${zoneTxt(order)} tapped · stop at Fib 0 ${scanPx(order.fib0)}`, 'stepped down if price goes deeper · pulled if absorbed'],
      key: `${at}|${order.dir}|${order.order}`,
      distPct: price ? (Math.abs(price - order.order!) / price) * 100 : undefined,
      marks: [{ price: order.order!, label: order.dir === 1 ? 'buy stop' : 'sell stop', color: order.dir === 1 ? '#26a69a' : '#ef5350', dash: true }],
      zones: zones(order),
    };
  }
  const wait = live.find((s) => s.state === 'waiting');
  if (wait) {
    const at = t(wait.iZone);
    return {
      ...base,
      stage: `setup · ★ ${zoneTxt(wait)}, waiting for the tap of 1 @ ${scanPx(wait.fib1)}`,
      rank: 5,
      dir: wait.dir,
      at,
      lines: [`then a ${wait.dir === 1 ? 'buy' : 'sell'} stop at ${scanPx(wait.fib[Math.min(wait.fib.length - 1, wait.levels.indexOf(1) + Math.max(0, Math.floor(P.stepGap)))])} · stop ${scanPx(wait.fib0)}`, `size ${wait.zone.size.toFixed(0)} · ${!Number.isFinite(wait.zone.ratio) ? 'manual' : wait.zone.alone ? 'alone' : `${wait.zone.ratio.toFixed(1)}× neighbours`}`],
      key: `${wait.zone.lo}|${wait.zone.hi}|${wait.dir}|setup`,
      distPct: price ? (Math.abs(price - wait.fib1) / price) * 100 : undefined,
      zones: zones(wait),
    };
  }
  const last = [...r.setups].filter((s) => s.state === 'closed' && s.iExit !== undefined).sort((a, z) => a.iExit! - z.iExit!).pop();
  if (last && L - last.iExit! < 3 && last.r !== undefined) {
    const rr = `${last.r >= 0 ? '+' : ''}${last.r.toFixed(2)}R`;
    const stage = last.why === 'stop' ? `SL hit (${rr})` : last.why?.startsWith('target') ? 'TP hit' : `closed at ${last.why} (${rr})`;
    return { ...base, stage, rank: 4, dir: last.dir, at: t(last.iExit), lines: [`${planLine(plan(last))} · ${rr}`], key: `${t(last.iFill)}|${last.dir}|closed`, marks: planMarksAt(plan(last), t(last.iFill)) };
  }
  const stars = r.zones.filter((z) => z.star).length;
  return { ...base, stage: `watch · ${stars ? `${stars} ★ zone(s), none on the trade side` : 'no zone stands out from its neighbours'}`, rank: 1, lines: [], key: 'none' };
}
