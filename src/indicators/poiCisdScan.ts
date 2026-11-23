/**
 * POI → CISD scan glue (pure): runs ./poiCisd.ts on one asset's closed bars and reduces the current leg to the one row
 * the scanner lists (in trade → limit waiting → swept, waiting for the CISD → waiting for the sweep → POI mitigated →
 * waiting for the POI → last result). Used by src/ui/indicatorScanMount.ts.
 */
import type { CrtBar } from './crt';
import { fmtFor, ScanHit } from './crtIrlScan';
import { PoiCisdParams, poiCisdStage, runPoiCisd } from './poiCisd';

const fR = (r: number | undefined) => (r === undefined ? '' : `${r >= 0 ? '+' : ''}${r.toFixed(2)}R`);

export function poiCisdScanBars(bars: readonly CrtBar[], htf: number, mtf: number, params: Partial<PoiCisdParams> = {}): ScanHit {
  const price = bars[bars.length - 1]?.c ?? NaN;
  const f = fmtFor(bars);
  const r = runPoiCisd(bars, htf, mtf, params);
  const st = r.stats;
  const L = r.current;
  const { stage, rank } = poiCisdStage(L);
  const base = {
    price,
    record: `${st.legs} legs · ${st.mitigated} mitigated · ${st.cisd} CISD`,
    recordSub: st.trades ? `${st.trades} trades · ${st.winRate.toFixed(0)} % win · ${fR(st.totalR)}` : 'no trades',
  };
  if (!L) return { ...base, stage, rank, lines: [], key: 'none' };
  const t = (i: number | undefined) => (i !== undefined ? bars[Math.min(i, bars.length - 1)]?.t : undefined);
  const lines = [`DOL ${f(L.dol)} · ${L.pois.map((z) => `${z.kind === 'extreme' ? 'Extreme' : 'Reclaim'} ${f(z.bot)}–${f(z.top)}${z.failT !== undefined ? ' ✗' : ''}`).join(' · ')}`];
  const T = L.trade;
  if (T && T.status !== 'skipped') lines.push(`Entry ${f(T.entry)} · SL ${f(T.sl)} · TP ${f(T.tp)} · ${T.rr.toFixed(1)}R`);
  else if (L.mh) lines.push(`Mitigation ${L.dir === -1 ? 'high' : 'low'} ${f(L.mh.price)}${L.sweep ? ' · swept' : ''}`);
  const at =
    T?.status === 'open' ? t(T.iFill) : T ? t(T.iExit ?? T.iArm) : L.sweep ? L.sweep.t : L.mh ? L.mh.t : L.mit ? L.mit.t : L.tBos;
  return {
    ...base,
    stage: `${L.dir === -1 ? 'Bearish' : 'Bullish'} leg · ${stage}`,
    rank,
    dir: L.dir,
    at,
    lines,
    key: `${L.tBos}|${L.state}|${T?.status ?? ''}`,
    ...(T?.status === 'pending' && Number.isFinite(price) ? { distPct: (Math.abs(price - T.entry) / price) * 100 } : {}),
  };
}

/** Stage changes since the previous scan (a symbol seen the first time is only recorded). `seen` is updated in place. */
export function scanStageAlerts(seen: Map<string, string>, hits: ReadonlyArray<{ symbol: string; hit: ScanHit }>, liveOnly = true): Array<{ symbol: string; hit: ScanHit }> {
  const out: Array<{ symbol: string; hit: ScanHit }> = [];
  for (const x of hits) {
    const prev = seen.get(x.symbol);
    seen.set(x.symbol, x.hit.key);
    if (prev === undefined || prev === x.hit.key || x.hit.rank === 0) continue;
    if (liveOnly && x.hit.rank < 4) continue;
    out.push(x);
  }
  return out;
}
