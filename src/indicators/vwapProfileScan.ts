/**
 * VWAP + VP scan row (src/ui/moreScansMount.ts): runVwapProfile + rrScan — the same engine and setup rules the chart
 * draws its RR boxes and rules checker with — on one market's closed candles. Per market, most actionable first:
 *   - in trade: the newest box is open (entry / SL / TP from the box);
 *   - limit waiting: limit mode, every rule passes for a side on the last candle (the order to rest now);
 *   - TP hit / SL hit: the newest box closed on one of the last `recentBars` candles;
 *   - watch: price inside the value area, no setup.
 * Candle history carries no footprint, so each candle's volume is spread over its high–low (the engine's own
 * fallback), and the row size is picked from the market's ATR (`vpScanRowSize`). Stage words follow
 * src/notify/rules.ts SCAN_STAGES. Key = setup candle time / session + side + level + stage (no scan time). Pure.
 */
import type { CrtBar } from './crt';
import type { ScanHit } from './crtIrlScan';
import { barVol, planLine, planMarksAt, scanPx, type ScanPlan } from './scanPlanLine';
import { rrScan, rrStats, runVwapProfile, VP_RR_DEFAULTS, VWAP_PROFILE_DEFAULTS, type RrBar, type VpRrParams, type VpSessionSpec, type VwapProfileParams } from './vwapProfile';

export const VP_SCAN_RECENT = 3;

/** A row size near ATR / 10 rounded to 1 / 2 / 5 × 10^k (the scanner has no chart grid). */
export function vpScanRowSize(bars: readonly CrtBar[]): number {
  const n = Math.min(14, bars.length);
  let s = 0;
  for (let i = bars.length - n; i < bars.length; i++) s += bars[i].h - bars[i].l;
  const atr = n ? s / n : 0;
  const raw = atr > 0 ? atr / 10 : Math.abs(bars[bars.length - 1]?.c ?? 1) * 1e-4 || 1e-4;
  const k = Math.pow(10, Math.floor(Math.log10(raw)));
  const m = raw / k;
  return (m >= 5 ? 5 : m >= 2 ? 2 : 1) * k;
}

export function vwapProfileScanBars(
  bars: readonly CrtBar[],
  spec: VpSessionSpec,
  o: { p?: VwapProfileParams; rr?: VpRrParams; sessions?: number; rowSize?: number; recentBars?: number } = {},
): ScanHit {
  const p = o.p ?? VWAP_PROFILE_DEFAULTS;
  const rrP = o.rr ?? VP_RR_DEFAULTS;
  const recent = o.recentBars ?? VP_SCAN_RECENT;
  const rowSize = o.rowSize ?? vpScanRowSize(bars);
  const vb: RrBar[] = bars.map((b) => ({ start: b.t, open: b.o, high: b.h, low: b.l, close: b.c, volume: barVol(b) }));
  const L = vb.length - 1;
  const price = vb[L]?.close ?? NaN;
  const r = runVwapProfile(vb, spec, rowSize, p);
  const { boxes, check } = rrScan(vb, r, rowSize, p, rrP, vb.length, Math.max(1, Math.floor(o.sessions ?? 10)));
  const s = rrStats(boxes, rrP.rr);
  const closed = boxes.filter((b) => b.outcome !== 'open');
  const wins = closed.filter((b) => b.outcome === 'win').length;
  const record = closed.length ? `${wins}/${closed.length} won · ${s.netR >= 0 ? '+' : ''}${s.netR.toFixed(1)}R` : 'no closed setups';
  const lv = r.current?.levels;
  const recordSub = `1:${rrP.rr} · ${rrP.mode} mode${lv ? ` · VA ${scanPx(lv.val)}–${scanPx(lv.vah)} · POC ${scanPx(lv.poc)}` : ''}`;
  const vwapNow = r.vwap[L];
  const ctx = Number.isFinite(vwapNow) ? `VWAP ${scanPx(vwapNow)}${Number.isFinite(r.upper[L]) ? ` · band ${scanPx(r.lower[L])}–${scanPx(r.upper[L])}` : ''}` : '';
  const levelMarks = [
    ...(Number.isFinite(vwapNow) ? [{ price: vwapNow, label: 'VWAP', color: '#f5a623', dash: true }] : []),
    ...(lv ? [{ price: lv.poc, label: 'POC', color: '#f23645', dash: true }, { price: lv.vah, label: 'VAH', color: '#2962ff', dash: true }, { price: lv.val, label: 'VAL', color: '#2962ff', dash: true }] : []),
  ];
  const last = boxes[boxes.length - 1];
  const hit = (stage: string, rank: number, plan: ScanPlan, key: string, t: number | undefined, note: string): ScanHit => ({
    stage,
    rank,
    dir: plan.dir,
    at: t,
    lines: [planLine(plan), note, ctx].filter(Boolean),
    record,
    recordSub,
    key,
    price,
    distPct: price ? (Math.abs(price - plan.entry) / price) * 100 : undefined,
    marks: [...planMarksAt(plan, t), ...levelMarks],
  });
  if (last && last.outcome === 'open') {
    const t = vb[last.i].start;
    return hit('in trade', 7, last, `${t}|${last.dir}|${last.levels.join('+')}|open`, t, last.levels.join(' + '));
  }
  const ready = check?.find((c) => c.ok && c.plan);
  if (ready?.plan) {
    const pl = ready.plan;
    const sess = r.current?.id ?? '';
    return hit(`limit waiting at ${pl.level}`, 5, { dir: ready.dir, entry: pl.entry, stop: pl.stop, target: pl.target }, `${sess}|${ready.dir}|${pl.level}|limit`, vb[L]?.start, `${ready.dir === 1 ? 'buy' : 'sell'} limit at ${pl.level} → ${pl.targetLevel}`);
  }
  if (last && L - last.end < recent) {
    const t = vb[last.i].start;
    return hit(last.outcome === 'win' ? 'TP hit' : 'SL hit', 4, last, `${t}|${last.dir}|${last.levels.join('+')}|${last.outcome}`, t, last.levels.join(' + '));
  }
  const inVa = lv && price >= lv.val && price <= lv.vah;
  return { stage: inVa ? 'watch · inside the value area' : 'watch · no setup', rank: inVa ? 2 : 1, lines: [ctx].filter(Boolean), record, recordSub, key: 'none', price, marks: levelMarks };
}
