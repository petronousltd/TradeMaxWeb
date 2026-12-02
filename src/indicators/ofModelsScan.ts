/**
 * Order-Flow Models scan glue (pure): runs ./orderflowModels.ts on one market's closed bars and reduces it to the one
 * row the scanner lists — the most actionable setup (entry triggered · in trade → setup forming, the next candle
 * confirms → last finished), with the market condition, entry / stop / target, R:R and the chart-image marks.
 * Plus the stage alerts between scans: one alert per setup per stage, never repeated. Used by
 * src/ui/ofModelsScanMount.ts.
 */
import { signalLine } from '../notify/rules';
import { OF_MODEL_LABEL, runOfModels, type OfBar, type OfCondition, type OfModel, type OfParams, type OfSetup } from './orderflowModels';
import { runVwapProfile, type VpSessionSpec, type VwapProfileParams } from './vwapProfile';

export type OfScanStage = 'live' | 'pending' | 'done' | 'none';
export const OF_STAGE_RANK: Record<OfScanStage, number> = { live: 0, pending: 1, done: 5, none: 9 };
export const OF_STAGE_TEXT: Record<OfScanStage, string> = {
  live: 'Entry triggered · in trade',
  pending: 'Setup forming · the next candle confirms',
  done: 'Last setup finished',
  none: 'No setup forming',
};

/** A price line on the alert's chart image (src/notify/scanChart ChartMark): drawn from candle `t` on. */
export interface OfScanMark {
  price: number;
  label: string;
  color: string;
  dash?: boolean;
  t?: number;
}

export interface OfScanHit {
  stage: OfScanStage;
  model?: OfModel;
  dir?: 1 | -1;
  /** The live (or last finished) setup. */
  setup?: OfSetup;
  /** What the forming setup waits for / why the setup was taken. */
  text: string;
  condition: OfCondition;
  price: number;
  /** When the stage began (bar open, ms). */
  at?: number;
  barsAgo?: number;
  /** One setup at one stage: the alert key (stable across scans). */
  key: string;
  marks: OfScanMark[];
  /** This market's closed setups on the loaded history (gross). */
  record: { trades: number; wins: number; netR: number };
  /** The bar delta was estimated (no footprint / taker volume in the history). */
  approx: boolean;
}

/** Profile row size from the price when the feed gives none (4 significant digits below the price). */
export const ofRowSize = (price: number): number => 10 ** (Math.floor(Math.log10(Math.abs(price) || 1)) - 4);

export interface OfScanOpts {
  vp: VwapProfileParams;
  of: OfParams;
  rowSize?: number;
}

/** One market's scan row from its closed bars (oldest first). */
export function ofScanBars(bars: readonly OfBar[], spec: VpSessionSpec, o: OfScanOpts): OfScanHit {
  const n = bars.length;
  const li = n - 1;
  const price = bars[li]?.close ?? NaN;
  const rowSize = o.rowSize && o.rowSize > 0 ? o.rowSize : ofRowSize(bars[0]?.close ?? 1);
  const r = runVwapProfile(bars, spec, rowSize, o.vp);
  const res = runOfModels(bars, r, rowSize, o.vp, o.of);
  const closed = res.setups.filter((s) => s.outcome !== 'open');
  const record = { trades: closed.length, wins: closed.filter((s) => s.outcome === 'win').length, netR: closed.reduce((a, s) => a + (s.outcome === 'win' ? s.rWin : -1), 0) };
  const t = (i: number | undefined) => (i !== undefined && i >= 0 ? bars[Math.min(i, li)]?.start : undefined);
  // Chart-image levels: VWAP and its bands at the last bar, the previous value area from the session's first candle.
  const marks: OfScanMark[] = [];
  if (Number.isFinite(r.vwap[li])) {
    marks.push({ price: r.vwap[li], label: 'VWAP', color: '#f5a623' });
    marks.push({ price: res.up1[li], label: `+${o.of.m3TargetSd}σ`, color: '#f5a623', dash: true }, { price: res.lo1[li], label: `−${o.of.m3TargetSd}σ`, color: '#f5a623', dash: true });
    marks.push({ price: res.up2[li], label: `+${o.of.m3Sd}σ`, color: '#ffcc80', dash: true }, { price: res.lo2[li], label: `−${o.of.m3Sd}σ`, color: '#ffcc80', dash: true });
  }
  const pv = r.previous?.levels;
  const s0 = r.current ? t(r.current.i0) : undefined;
  if (pv)
    marks.push(
      { price: pv.vah, label: 'pVAH', color: '#5b8def', dash: true, t: s0 },
      { price: pv.val, label: 'pVAL', color: '#5b8def', dash: true, t: s0 },
      { price: pv.poc, label: 'pPOC', color: '#f0616d', dash: true, t: s0 },
    );
  const base = { price, condition: res.condition, record, approx: res.approxShare > 0.5 };

  const live = res.setups.filter((s) => s.outcome === 'open').sort((a, b) => b.i - a.i)[0];
  if (live) {
    const at = t(live.i);
    marks.push(
      { price: live.entry, label: 'Entry', color: '#e8ecf4', t: at },
      { price: live.stop, label: 'SL', color: '#ef5350', t: at },
      { price: live.target, label: 'TP', color: '#26a69a', t: at },
    );
    if (live.target2 !== undefined) marks.push({ price: live.target2, label: 'T2', color: '#26a69a', dash: true, t: at });
    return { ...base, stage: 'live', model: live.model, dir: live.dir, setup: live, text: live.note, at, barsAgo: li - live.i, key: `live|${live.model}|${live.dir}|${at}`, marks };
  }
  const forming = res.status.find((st) => st.ready && st.dir !== undefined && st.at !== undefined);
  if (forming) {
    const at = t(forming.at);
    return { ...base, stage: 'pending', model: forming.model, dir: forming.dir, text: forming.text, at, barsAgo: li - forming.at!, key: `pending|${forming.model}|${forming.dir}|${at}`, marks };
  }
  const last = closed.sort((a, b) => b.end - a.end)[0];
  if (last) {
    const at = t(last.end);
    return { ...base, stage: 'done', model: last.model, dir: last.dir, setup: last, text: last.note, at, barsAgo: li - last.end, key: `done|${last.model}|${t(last.i)}|${last.outcome}`, marks };
  }
  return { ...base, stage: 'none', text: res.status.map((st) => `${OF_MODEL_LABEL[st.model]}: ${st.text}`).join(' · '), key: 'none', marks };
}

/** Which stages alert: every stage, only setups not in trade yet (forming), or entries only. */
export type OfAlertStages = 'all' | 'pending' | 'live';
export const OF_ALERT_STAGES: Array<[OfAlertStages, string]> = [
  ['all', 'forming + entries'],
  ['pending', 'only setups not in trade yet'],
  ['live', 'entries only'],
];
export type OfCondFilter = 'any' | 'balance' | 'trend';
export const OF_COND_FILTERS: Array<[OfCondFilter, string]> = [
  ['any', 'Any condition'],
  ['balance', 'Balance only'],
  ['trend', 'Trend only'],
];
export const condPasses = (c: OfCondition, f: OfCondFilter): boolean => f === 'any' || (f === 'balance' ? c.kind === 'balance' : c.kind === 'trendUp' || c.kind === 'trendDown');

export interface OfAlertFilter {
  stages: OfAlertStages;
  models: Record<OfModel, boolean>;
  condition: OfCondFilter;
}

/**
 * Stage alerts since the previous scan: one per setup per stage, never repeated (`alerted` keeps every key already
 * seen or sent). A market seen for the first time is only recorded (the web alert engine seeds '' so its first pass
 * alerts). Finished / empty rows never alert. `seen` and `alerted` are updated in place.
 */
export function ofStageAlerts(seen: Map<string, string>, alerted: Set<string>, hits: ReadonlyArray<{ symbol: string; hit: OfScanHit }>, f: OfAlertFilter): Array<{ symbol: string; hit: OfScanHit }> {
  const out: Array<{ symbol: string; hit: OfScanHit }> = [];
  for (const x of hits) {
    const key = x.hit.key;
    const prev = seen.get(x.symbol);
    seen.set(x.symbol, key);
    const full = `${x.symbol}|${key}`;
    if (prev === undefined) {
      alerted.add(full);
      continue;
    }
    if (x.hit.stage !== 'live' && x.hit.stage !== 'pending') continue;
    if (alerted.has(full)) continue;
    alerted.add(full);
    if (f.stages !== 'all' && f.stages !== x.hit.stage) continue;
    if (x.hit.model && !f.models[x.hit.model]) continue;
    if (!condPasses(x.hit.condition, f.condition)) continue;
    out.push(x);
  }
  if (alerted.size > 20_000) for (const k of [...alerted].slice(0, 10_000)) alerted.delete(k);
  return out;
}

/**
 * The alert line: an entry in the shared signal format ("OF Models scan · EURUSD 15m · BUY @ … · SL … · TP … · M1 …
 * · LIVE · …") so the plan is read from it; a forming setup says PENDING (no levels yet).
 */
export function ofScanAlertText(symbol: string, tf: string, h: OfScanHit): string {
  const label = h.model ? OF_MODEL_LABEL[h.model] : 'OF Models';
  const s = h.setup;
  if (h.stage === 'live' && s) return signalLine('OF Models scan', `${symbol} ${tf}`, s.dir, s.entry, s.stop, s.target, `${label} · LIVE · 1:${s.rWin.toFixed(1)} · ${h.condition.text} · ${s.note}`);
  return `OF Models scan · ${symbol} ${tf} · ${label} · PENDING · ${h.dir === 1 ? 'LONG' : 'SHORT'} setup forming · ${h.text} · ${h.condition.text}`;
}

/** Scan "Show" filter (display only). */
export type OfScanShow = 'all' | 'active' | 'live' | 'pending' | 'balance' | 'trend';
export const OF_SCAN_SHOW: Array<[OfScanShow, string]> = [
  ['all', 'Every market'],
  ['active', 'Forming + in trade'],
  ['live', 'Entry triggered · in trade'],
  ['pending', 'Forming (not in trade yet)'],
  ['balance', 'Balance markets'],
  ['trend', 'Trend markets'],
];
export const ofScanShowOf = (v: unknown): OfScanShow => (OF_SCAN_SHOW.some(([k]) => k === v) ? (v as OfScanShow) : 'active');
export function ofScanShows(h: OfScanHit | undefined, show: OfScanShow): boolean {
  if (show === 'all') return true;
  if (!h) return false;
  if (show === 'active') return h.stage === 'live' || h.stage === 'pending';
  if (show === 'live' || show === 'pending') return h.stage === show;
  return condPasses(h.condition, show);
}
