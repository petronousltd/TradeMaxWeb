/**
 * 🧭 TM Structure scanner — one asset: TM Structure Pro (src/indicators/tmStructurePro.ts) with the version tested for
 * the scanned timeframe (tmStructureStudy.json) on its closed candles. Pure: the panel fetches the candles.
 *  - SETUP: a BUY / SELL on the last closed candle;
 *  - ACTIVE: the latest signal is still open (no SL, all TPs or time exit yet), from the last 24 candles;
 *  - WATCH: the ribbon points one way and price is within 0.5 ATR of the swing whose close-through would fire a signal.
 */
import { DEFAULT_SP, runStructurePro, SpBar, SpParams } from '../indicators/tmStructurePro';
import study from '../indicators/tmStructureStudy.json';
import type { ScanIdea } from './tmScannerMount';

type Stat = { n: number; win: number | null; tp1: number | null; avgR: number | null; t: number | null; grossR: number | null };
const STUDY = study as unknown as { markets: number; timeframes: Record<string, { version: string; params: SpParams; test: Stat; grade: string }> };

const pct = (x: number | null | undefined) => (x === null || x === undefined ? '—' : `${Math.round(x * 100)} %`);
const rr = (x: number | null | undefined) => (x === null || x === undefined ? '—' : `${x >= 0 ? '+' : ''}${x.toFixed(2)} R`);
const fmt = (p: number) => (Math.abs(p) >= 1000 ? p.toFixed(2) : Math.abs(p) >= 10 ? p.toFixed(3) : Number(p.toPrecision(6)).toString());

export function structureTestedNote(tf: string | undefined): string {
  const t = tf ? STUDY.timeframes?.[tf] : undefined;
  if (!t) return `TM Structure Pro was tested on 5m, 15m, 1h and 4h (${STUDY.markets} markets); this timeframe is unproven`;
  return `${tf}: ${t.test.n} out-of-sample trades on ${STUDY.markets} markets, win ${pct(t.test.win)}, TP1 reached ${pct(t.test.tp1)}, ${rr(t.test.avgR)} per trade after costs (t ${t.test.t ?? '—'}; before costs ${rr(t.test.grossR)}) — ${t.version}`;
}

export function structureScan(bars: readonly SpBar[], tf: string | undefined, activeWithin = 24): ScanIdea {
  const t = tf ? STUDY.timeframes?.[tf] : undefined;
  const params: SpParams = { ...DEFAULT_SP, ...(t?.params ?? {}) };
  const grade = t?.grade ?? 'unproven';
  const tested = structureTestedNote(tf);
  const n = bars.length;
  const base: ScanIdea = { state: 'none', reasons: [], grade, tested, price: bars[n - 1]?.c };
  if (n < 200) return { ...base, reasons: ['not enough history'] };
  const r = runStructurePro(bars, params);
  const closed = r.signals.filter((s) => s.result && !s.result.open);
  const own = closed.length ? { n: closed.length, win: closed.filter((s) => s.result!.r > 0).length / closed.length, avgR: closed.reduce((a, s) => a + s.result!.r, 0) / closed.length } : undefined;
  const rib = r.ribbon[n - 1];
  const trend = rib > 0 ? 'ribbon bullish' : rib < 0 ? 'ribbon bearish' : 'ribbon not set';
  const diamond = r.diamonds.find((d) => d.i >= n - 3);
  const extra = [trend, ...(diamond ? [`◆ reversal diamond ${n - 1 - diamond.i === 0 ? 'on the last candle' : `${n - 1 - diamond.i} candles ago`} (${diamond.dir > 0 ? 'bullish' : 'bearish'})`] : [])];
  const last = r.signals.at(-1);
  if (last && (last.i === n - 1 || (last.result?.open && n - 1 - last.i <= activeWithin))) {
    const hits = last.result?.hits ?? 0;
    return {
      ...base,
      own,
      state: last.i === n - 1 ? 'setup' : 'active',
      dir: last.dir,
      entry: last.entry,
      stop: last.sl,
      target: last.tp[2],
      tps: last.tp,
      age: n - 1 - last.i,
      t: bars[last.i].t,
      reasons: [last.why, ...(last.i < n - 1 ? [`TP hits ${hits}/3${hits ? ' (stop at break-even)' : ''}`] : []), ...extra],
    };
  }
  // WATCH: the swing whose close-through would be a signal with the ribbon is within 0.5 ATR.
  const a = r.atr[n - 1];
  const c = bars[n - 1].c;
  if (rib !== 0 && a > 0) {
    const sw = [...r.swings].reverse().find((s) => s.kind === (rib > 0 ? 'high' : 'low'));
    if (sw && (rib > 0 ? sw.price > c : sw.price < c) && Math.abs(sw.price - c) <= 0.5 * a) {
      const kind = r.structure === rib || r.structure === 0 ? 'BOS' : 'CHoCH';
      const fires = params.trigger === 'any' || (params.trigger === 'bos' ? kind === 'BOS' : kind === 'CHoCH');
      if (fires) {
        return {
          ...base,
          own,
          state: 'watch',
          t: bars[sw.i].t,
          level: { name: `${kind} level`, price: sw.price },
          reasons: [`a close ${rib > 0 ? 'above' : 'below'} ${fmt(sw.price)} would be a ${kind} ${rib > 0 ? 'BUY' : 'SELL'} with the ribbon (${(Math.abs(sw.price - c) / a).toFixed(2)} ATR away)`, ...extra],
        };
      }
    }
  }
  return { ...base, own, reasons: extra };
}
