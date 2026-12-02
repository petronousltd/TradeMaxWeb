/**
 * ICC scan glue (pure): runs the ICC engine (./icc.ts) on one asset's closed bars and reduces the result to the one
 * row the scanner lists — the most actionable live setup (in trade → correction with the small-TF shift = ready →
 * correction → indication), its stage, the entry / stop / halfway / target (planned until the continuation fills),
 * when that stage happened, and how far price is from the level of interest. Also: the watchlist parser and the
 * stage-change alerts between two scans. Used by src/ui/iccScanMount.ts.
 */
import type { AlcBar } from './alchemist';
import { IccParams, IccResult, IccSetup, ICC_DEFAULTS, runIcc } from './icc';

/** ready = correction whose small-TF break of structure is in (the next break of the LOI is the entry). */
export type IccScanStage = 'open' | 'ready' | 'correction' | 'indication' | 'done' | 'none';
/** Lower = more actionable. */
export const ICC_STAGE_RANK: Record<IccScanStage, number> = { open: 0, ready: 1, correction: 2, indication: 3, done: 5, none: 9 };
export const ICC_STAGE_TEXT: Record<IccScanStage, string> = {
  open: 'Continuation · in trade',
  ready: 'Correction · shift ✓ — entry on the break',
  correction: 'Correction — wait for the shift',
  indication: 'Indication — wait for the correction',
  done: 'Last setup finished',
  none: 'No setup yet',
};

export interface IccScanHit {
  stage: IccScanStage;
  setup?: IccSetup;
  /** Timestamp of the bar where the current stage began (entry / shift / correction / indication / exit). */
  at?: number;
  /** Base bars since `at` (0 = the last closed bar). */
  barsAgo?: number;
  /** Entry / stop / halfway / target: the fill once in trade, else the plan (entry = LOI, stop = correction swing). */
  plan?: { entry: number; stop?: number; half: number; target: number; planned: boolean };
  /** Last close and its distance from the level of interest in ATR. */
  price: number;
  distLoiAtr?: number;
  /** HTF and phase-TF trend on the last bar (+1 / −1 / 0). */
  trend: { htf: number; struct: number };
  stats: IccResult['stats'];
  /** Side of the listed setup and, for the alert's chart image, its level of interest and higher low / lower high. */
  dir?: 1 | -1;
  marks?: Array<{ price: number; label: string; color: string; dash?: boolean; t?: number }>;
}

const LIVE: ReadonlyArray<IccSetup['phase']> = ['indication', 'correction', 'open'];

function stageOf(s: IccSetup): IccScanStage {
  if (s.phase === 'open') return 'open';
  if (s.phase === 'correction') return s.iShift !== undefined ? 'ready' : 'correction';
  if (s.phase === 'indication') return 'indication';
  return 'done';
}

function lastAtr(b: readonly AlcBar[]): number {
  let a = NaN;
  for (let i = 1; i < b.length; i++) {
    const tr = Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c));
    a = Number.isNaN(a) ? tr : (a * 13 + tr) / 14;
  }
  return a;
}

/** One asset's scan row from its closed base bars (oldest first). */
export function iccScanBars(bars: readonly AlcBar[], params: Partial<IccParams> = {}): IccScanHit {
  const P: IccParams = { ...ICC_DEFAULTS, ...params };
  const r = runIcc(bars, P);
  const li = bars.length - 1;
  const price = bars[li]?.c ?? NaN;
  // The engine's own ATR on the last closed bar (the stop buffer of a continuation on the next bar uses the same series).
  const atr = r.atr[li] ?? lastAtr(bars);
  const base = { price, trend: { htf: r.trend.htf[li] ?? 0, struct: r.trend.struct[li] ?? 0 }, stats: r.stats };
  const rank = (s: IccSetup) => ICC_STAGE_RANK[stageOf(s)];
  const live = r.setups.filter((s) => LIVE.includes(s.phase));
  const pick = live.length ? live.reduce((a, s) => (rank(s) < rank(a) || (rank(s) === rank(a) && s.iInd > a.iInd) ? s : a)) : r.setups[r.setups.length - 1];
  if (!pick) return { stage: 'none', ...base };
  const stage = stageOf(pick);
  const atIdx = stage === 'open' ? pick.iEntry : stage === 'ready' ? pick.iShift : stage === 'correction' ? pick.iCorr : stage === 'indication' ? pick.iInd : pick.iExit;
  const at = atIdx !== undefined ? bars[Math.min(atIdx, li)]?.t : undefined;
  const d = pick.dir;
  let plan: IccScanHit['plan'];
  if (pick.entry !== undefined && pick.target !== undefined && pick.half !== undefined) plan = { entry: pick.entry, stop: pick.stop, half: pick.half, target: pick.target, planned: false };
  else if (stage !== 'done') {
    const swing = pick.corrExtreme !== undefined && Number.isFinite(atr) ? pick.corrExtreme - d * P.stopBuf * atr : undefined;
    const stop = swing === undefined ? undefined : P.stop === 'swing' ? swing : (pick.loi + swing) / 2;
    plan = { entry: pick.loi, stop, half: (pick.loi + pick.extreme) / 2, target: pick.extreme, planned: true };
  }
  // Chart image marks: the level of interest and the higher low (lower high), from the broken swing's candle.
  const t0 = r.struct[pick.s2.i]?.t;
  const marks: NonNullable<IccScanHit['marks']> = [
    { price: pick.loi, label: 'LOI', color: '#f2a93b', t: t0 },
    { price: pick.guard, label: d === 1 ? 'HL (must hold)' : 'LH (must hold)', color: '#cfd6e4', dash: true, t: t0 },
  ];
  return {
    ...base,
    dir: d,
    marks,
    stage,
    setup: pick,
    at,
    barsAgo: atIdx !== undefined ? Math.max(0, li - atIdx) : undefined,
    plan,
    distLoiAtr: atr > 0 && Number.isFinite(price) ? Math.abs(price - pick.loi) / atr : undefined,
  };
}

/** Symbols from free text (commas, spaces, semicolons or new lines), trimmed, de-duplicated, case kept (Deriv's frxEURUSD). */
export function parseWatchlist(text: string): string[] {
  const out: string[] = [];
  for (const s of text.split(/[\s,;]+/)) if (s && !out.includes(s)) out.push(s);
  return out;
}

/** Identity of a setup's current stage: changes when a new setup appears or the setup moves on. */
export function iccStageKey(h: IccScanHit): string {
  return h.setup ? `${h.setup.dir}|${h.setup.loi}|${h.stage}` : h.stage;
}

export type IccAlertLevel = 'any' | 'ready' | 'open';
const ALERT_MAX_RANK: Record<IccAlertLevel, number> = { any: ICC_STAGE_RANK.indication, ready: ICC_STAGE_RANK.ready, open: ICC_STAGE_RANK.open };

/**
 * Stage changes worth an alert since the previous scan. `seen` (symbol → stage key) is updated in place; a symbol seen
 * for the first time is only recorded (no alert for setups that were already there when the scan started).
 */
export function iccStageAlerts(seen: Map<string, string>, hits: ReadonlyArray<{ symbol: string; hit: IccScanHit }>, level: IccAlertLevel = 'any'): Array<{ symbol: string; hit: IccScanHit }> {
  const out: Array<{ symbol: string; hit: IccScanHit }> = [];
  for (const x of hits) {
    const key = iccStageKey(x.hit);
    const prev = seen.get(x.symbol);
    seen.set(x.symbol, key);
    if (prev === undefined || prev === key) continue;
    if (ICC_STAGE_RANK[x.hit.stage] <= ALERT_MAX_RANK[level]) out.push(x);
  }
  return out;
}

const fp = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '–' : Math.abs(v) >= 1000 ? v.toFixed(2) : Math.abs(v) >= 10 ? v.toFixed(3) : Number(v.toPrecision(6)).toString());

/** The alert line for a stage change. */
export function iccAlertText(symbol: string, tfLabel: string, h: IccScanHit): string {
  const s = h.setup;
  if (!s) return `ICC scan · ${symbol} ${tfLabel} · ${ICC_STAGE_TEXT[h.stage]}`;
  const side = s.dir === 1 ? 'LONG' : 'SHORT';
  const p = h.plan;
  const lv = p ? ` · entry ${fp(p.entry)} · stop ${fp(p.stop)} · target ${fp(p.target)}` : '';
  return `ICC scan · ${symbol} ${tfLabel} · ${side} ${ICC_STAGE_TEXT[h.stage]} · LOI ${fp(s.loi)}${lv}`;
}

/**
 * ICC scan "Show" filter (display only): how far the asset's latest setup has got through the ICC rules — 1 indication
 * (the phase-TF break of structure, agreeing with the HTF) · 2 correction (the pullback toward the level of interest) ·
 * 3 the small-TF shift (ready: the next break of the LOI is the entry) · 4 continuation (filled, in trade) — cumulative
 * ("rules passed so far", still live), or which side a live setup is on.
 */
export type IccScanShow = 'all' | 'live' | 'corr' | 'actionable' | 'open' | 'long' | 'short';
export const ICC_SCAN_SHOW: Array<[IccScanShow, string]> = [
  ['all', 'Every asset'],
  ['live', 'Indication (rule 1) · every live setup'],
  ['corr', 'Correction (rules 1–2) · or later'],
  ['actionable', 'Small-TF shift ✓ (rules 1–3) · ready + in trade'],
  ['open', 'Continuation · in trade only (all rules)'],
  ['long', 'Long setups (live)'],
  ['short', 'Short setups (live)'],
];
const ICC_SHOW_MAX_RANK: Partial<Record<IccScanShow, number>> = { live: ICC_STAGE_RANK.indication, corr: ICC_STAGE_RANK.correction, actionable: ICC_STAGE_RANK.ready, open: ICC_STAGE_RANK.open };
/** A stored choice, or 'all' when it is unknown. */
export function iccScanShowOf(v: unknown): IccScanShow {
  return ICC_SCAN_SHOW.some(([k]) => k === v) ? (v as IccScanShow) : 'all';
}
/** Whether a row (its hit; undefined = not scanned / failed) is listed under `show`. */
export function iccScanShows(h: IccScanHit | undefined, show: IccScanShow): boolean {
  if (show === 'all') return true;
  if (!h) return false;
  const rank = ICC_STAGE_RANK[h.stage];
  const max = ICC_SHOW_MAX_RANK[show];
  if (max !== undefined) return rank <= max;
  return rank <= ICC_STAGE_RANK.indication && h.setup?.dir === (show === 'long' ? 1 : -1);
}
