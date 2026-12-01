/**
 * POI → CISD scan glue (pure): runs ./poiCisd.ts on one asset's closed bars and reduces the current leg to the one row
 * the scanner lists (in trade → limit waiting → swept, waiting for the CISD → waiting for the sweep → POI mitigated →
 * waiting for the POI → last result). Used by src/ui/indicatorScanMount.ts.
 */
import type { CrtBar } from './crt';
import { fmtFor, ScanHit } from './crtIrlScan';
import { PoiCisdParams, poiCisdStage, poiName, runPoiCisd } from './poiCisd';

const fR = (r: number | undefined) => (r === undefined ? '' : `${r >= 0 ? '+' : ''}${r.toFixed(2)}R`);

/** Structure-timeframe candles wanted before the scanned bars (fetched separately: mitigation + structure history). */
export const PC_SCAN_HTF_CANDLES = 160;

/**
 * The scanned bars with older history in front: structure-timeframe candles, then mitigation-timeframe candles, each
 * ending before the next series starts. `ltfStart` = the index of the first scanned bar (runPoiCisd's ltfStart).
 */
export function poiCisdWithHistory(bars: readonly CrtBar[], htf: number, mtf: number, ext: { htf?: readonly CrtBar[]; mtf?: readonly CrtBar[] } = {}): { bars: CrtBar[]; ltfStart: number } {
  if (!bars.length) return { bars: [], ltfStart: 0 };
  const mPre = (ext.mtf ?? []).filter((b) => b.t + mtf <= bars[0].t);
  const first = mPre[0]?.t ?? bars[0].t;
  const hPre = (ext.htf ?? []).filter((b) => b.t + htf <= first);
  const pre = [...hPre, ...mPre].sort((a, b) => a.t - b.t);
  return { bars: [...pre, ...bars], ltfStart: pre.length };
}

export function poiCisdScanBars(
  ltfBars: readonly CrtBar[],
  htf: number,
  mtf: number,
  params: Partial<PoiCisdParams> = {},
  history: { htf?: readonly CrtBar[]; mtf?: readonly CrtBar[] } = {},
): ScanHit {
  const price = ltfBars[ltfBars.length - 1]?.c ?? NaN;
  const f = fmtFor(ltfBars);
  const { bars, ltfStart } = poiCisdWithHistory(ltfBars, htf, mtf, history);
  const r = runPoiCisd(bars, htf, mtf, params, { ltfStart });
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
  const lines = [`DOL ${f(L.dol)} · ${L.pois.length ? L.pois.map((z) => `${z.kind === 'fvg' ? 'FVG' : z.kind === 'extreme' ? 'Extreme' : 'Reclaim'} ${f(z.bot)}–${f(z.top)}${z.failT !== undefined ? ' ✗' : ''}`).join(' · ') : 'no valid POI'}`];
  const T = L.trade;
  if (T && T.status !== 'skipped') lines.push(`Entry ${f(T.entry)} · SL ${f(T.sl)} · TP ${f(T.tp)} · ${T.rr.toFixed(1)}R`);
  else if (L.mh) lines.push(`Mitigation ${L.dir === -1 ? 'high' : 'low'} ${f(L.mh.price)}${L.sweep ? ' · swept' : ''}`);
  // Point of total liquidity: the extreme since the sweep of the mitigation high / low (the stop goes beyond it).
  const potlLive = !!L.potl && (L.state === 'wait-cisd' || T?.status === 'pending' || T?.status === 'open');
  if (L.potl) lines.push(`Point of total liquidity ${f(L.potl.price)}${L.state === 'wait-cisd' ? ' · waiting for the CISD' : ''}`);
  const live = T?.status === 'open' || T?.status === 'pending';
  // DOL taken: after the POI mitigation, price reached the draw on liquidity (the leg is complete) — as the chart says.
  const dolT = !live ? L.dolHit?.t : undefined;
  if (dolT !== undefined) lines.push(`DOL ${f(L.dol)} taken · leg complete`);
  // Extreme OB on the structure timeframe, still valid (never closed through) while the leg is still running.
  const ext = L.pois.find((z) => z.kind === 'extreme');
  const legRunning = !['invalid', 'expired', 'replaced'].includes(L.state) && dolT === undefined && T?.status !== 'closed';
  const extLive = !!ext && ext.failT === undefined && legRunning;
  const extDist = ext && Number.isFinite(price) ? (Math.max(0, ext.bot - price, price - ext.top) / price) * 100 : undefined;
  if (extLive && extDist !== undefined) {
    const tfn = htf >= 86_400_000 ? `${Math.round(htf / 86_400_000)}D` : `${Math.round(htf / 3_600_000)}H`;
    lines.push(`Extreme OB ${tfn} ${f(ext!.bot)}–${f(ext!.top)} valid · ${extDist === 0 ? 'price inside it' : `${extDist.toFixed(2)} % away`}`);
  }
  // CISD: formed on this leg and the setup is on (limit waiting or in trade); skipped / expired / missed are not.
  const cisdLive = !!L.cisd && legRunning && live;
  // Limit waiting: CISD printed, the limit not filled yet (not in a trade).
  const cisdEarly = cisdLive && T?.status === 'pending';
  const waitCisd = L.state === 'wait-cisd' && legRunning;
  if (L.cisd) lines.push(`CISD ${L.dir === -1 ? 'below' : 'above'} ${f(L.cisd.level)}${cisdLive ? '' : ' · leg over'}`);
  const tags = [
    ...(potlLive ? ['potl'] : []),
    ...(extLive ? ['extreme'] : []),
    ...(dolT !== undefined ? ['dol'] : []),
    ...(cisdLive ? ['cisd'] : []),
    ...(cisdEarly ? ['cisd-early'] : []),
    ...(waitCisd ? ['wait-cisd'] : []),
  ];
  const at =
    T?.status === 'open' ? t(T.iFill) : T ? t(T.iExit ?? T.iArm) : L.sweep ? L.sweep.t : L.mh ? L.mh.t : L.mit ? L.mit.t : L.tBos;
  // For the alert's chart image: the setup's lines and zones.
  const marks: NonNullable<ScanHit['marks']> = [{ price: L.dol, label: 'DOL', color: '#f2b705' }];
  if (L.cisd) marks.push({ price: L.cisd.level, label: 'CISD', color: '#e040fb' });
  if (L.potl) marks.push({ price: L.potl.price, label: 'POTL', color: '#ff8a65', dash: true });
  if (L.mh) marks.push({ price: L.mh.price, label: `Mitigation ${L.dir === -1 ? 'high' : 'low'}`, color: '#90a4ae', dash: true });
  if (T && T.status !== 'skipped') marks.push({ price: T.entry, label: 'Entry', color: '#e8ecf4' }, { price: T.sl, label: 'SL', color: '#ef5350' }, { price: T.tp, label: 'TP', color: '#26a69a' });
  // Failed POIs (closed through) are not drawn; each zone starts at its candle.
  const zones = L.pois.filter((z) => z.failT === undefined).map((z) => ({ top: z.top, bot: z.bot, t: z.t, label: poiName(z.kind), color: z.kind === 'extreme' ? '#7c4dff' : z.kind === 'fvg' ? '#ffb74d' : '#26c6da' }));
  return {
    ...base,
    marks,
    zones,
    stage: `${L.dir === -1 ? 'Bearish' : 'Bullish'} leg · ${stage}`,
    rank,
    dir: L.dir,
    at,
    lines,
    key: `${L.tBos}|${L.state}|${T?.status ?? ''}`,
    ...(tags.length ? { tags } : {}),
    ...(potlLive ? { potl: L.potl!.price } : {}),
    ...(extLive ? { extreme: { bot: ext!.bot, top: ext!.top, distPct: extDist } } : {}),
    ...(dolT !== undefined ? { dolTakenT: dolT } : {}),
    ...(T?.status === 'pending' && Number.isFinite(price)
      ? { distPct: (Math.abs(price - T.entry) / price) * 100 }
      : L.state === 'wait-cisd' && L.potl && Number.isFinite(price)
        ? { distPct: (Math.abs(price - L.potl.price) / price) * 100 }
        : {}),
  };
}

/** POI·CISD scan "Show" filters. */
export type PcScanShow = 'any' | 'cisd-early' | 'cisd' | 'wait-cisd' | 'potl' | 'extreme' | 'dol' | 'some';
export const PC_SCAN_SHOW: Array<[PcScanShow, string]> = [
  ['any', 'Every stage'],
  ['cisd-early', 'CISD formed · limit waiting (not filled yet)'],
  ['cisd', 'CISD formed (limit waiting or in trade)'],
  ['wait-cisd', 'Swept · waiting for the CISD'],
  ['potl', 'Point of total liquidity formed'],
  ['extreme', 'Extreme OB (structure TF) still valid'],
  ['dol', 'DOL taken (leg complete)'],
  ['some', 'Any of these three'],
];
export function pcScanShows(h: ScanHit, show: PcScanShow): boolean {
  const tg = h.tags ?? [];
  return show === 'any' ? true : show === 'some' ? tg.some((x) => x === 'potl' || x === 'extreme' || x === 'dol') : tg.includes(show);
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
