/**
 * "Show" display filters of the TM scanners, Tool scan, DRT / DRT HH/LL / DRT Predictor scans, the 9:00 FVG scalp scan,
 * the CDX scan, the ROC scan and the Factor scan. Each scanner lists its choices as [key, label, test] in the order of
 * its own rules ("rules passed so far": every later stage passes the earlier ones), then where / which type, then
 * long / short. Display only: nothing here changes what is scanned, the results, the ranking or the alerts — the window
 * re-renders its rows through `showsRow`. The choice is remembered per scanner (`loadShow` / `saveShow`); a key the
 * current settings do not list falls back to 'all' (Every asset). Pure apart from the two storage helpers.
 */
import type { DrtRange, DrtStatus } from '../indicators/drt';
import type { PredOB, PredSignal, PredZone } from '../indicators/drtPredictor';
import type { OrbDay } from '../indicators/nyOrbFvg';
import type { CdxStatus } from '../indicators/cdx';
import type { RocScanStatus } from '../indicators/library';
import type { FactorRow } from '../indicators/strategies151';
import type { ToolSummary } from '../indicators/toolScan';
import type { ScanIdea } from './tmScannerMount';

/** [key, label, test]; 'all' (Every asset) is implicit and always first. */
export type ShowDefs<T> = Array<[string, string, (row: T) => boolean]>;

/** The key if the scanner lists it now, else 'all'. */
export function validShow<T>(defs: ShowDefs<T>, key: string | undefined | null): string {
  return key && defs.some(([k]) => k === key) ? key : 'all';
}
/** Whether a row with data passes the choice ('all' / unknown → every row). */
export function showsRow<T>(defs: ShowDefs<T>, key: string, row: T): boolean {
  if (key === 'all') return true;
  const f = defs.find(([k]) => k === key)?.[2];
  return f ? f(row) : true;
}
/** `<label>Show <select data-{attr}="show">…</select></label>` with Every asset first. */
export function showSelectHtml<T>(attr: string, defs: ShowDefs<T>, cur: string, every = 'Every asset'): string {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const k = validShow(defs, cur);
  return `<label style="display:inline-flex;gap:4px;align-items:center" title="Display filter: list only the assets whose latest setup has got this far down the rules (no rescan)">Show <select data-${attr}="show"><option value="all"${k === 'all' ? ' selected' : ''}>${esc(every)}</option>${defs.map(([v, l]) => `<option value="${esc(v)}"${v === k ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`;
}
const STORE = 'trademax.scanShow.';
export function loadShow(scanner: string): string {
  try {
    return localStorage.getItem(STORE + scanner) ?? 'all';
  } catch {
    return 'all';
  }
}
export function saveShow(scanner: string, key: string): void {
  try {
    localStorage.setItem(STORE + scanner, key);
  } catch {
    /* storage unavailable */
  }
}

// ── TM scanners (Confluence · VP Suite · Structure Pro): WATCH (location) → SETUP / ACTIVE (trigger) ──
export type TmShowKind = 'conf' | 'vp' | 'sp';
const tmLive = (i: ScanIdea) => i.state === 'setup' || i.state === 'active';
const spKind = (i: ScanIdea) => i.level?.name ?? i.reasons[0] ?? '';
export function tmScanShows(which: TmShowKind): ShowDefs<ScanIdea> {
  const loc = which === 'conf' ? 'At a TM XRay zone' : which === 'vp' ? 'At a value-area level with a big order' : 'Within 0.5 ATR of the BOS / CHoCH swing';
  const trig = which === 'conf' ? 'trigger candle (TM Print Pro)' : which === 'vp' ? 'pattern-callout entry' : 'BUY / SELL close through the swing';
  const defs: ShowDefs<ScanIdea> = [
    ['loc', `${loc} or later (WATCH · SETUP · ACTIVE)`, (i) => i.state !== 'none'],
    ['trig', `All rules · ${trig} (SETUP or ACTIVE)`, tmLive],
    ['setup', 'SETUP on the last closed candle', (i) => i.state === 'setup'],
    ['active', 'ACTIVE · from earlier candles, still open', (i) => i.state === 'active'],
    ['watch', 'WATCH only · at the location, no trigger yet', (i) => i.state === 'watch'],
  ];
  if (which === 'vp')
    defs.push(
      ['vah', 'At the VAH', (i) => i.state !== 'none' && i.level?.name === 'VAH'],
      ['val', 'At the VAL', (i) => i.state !== 'none' && i.level?.name === 'VAL'],
      ['poc', 'At the POC / prior POC', (i) => i.state !== 'none' && /POC/.test(i.level?.name ?? '')],
    );
  if (which === 'sp')
    defs.push(
      ['bos', 'BOS (with the trend)', (i) => i.state !== 'none' && spKind(i).startsWith('BOS')],
      ['choch', 'CHoCH (change of character)', (i) => i.state !== 'none' && spKind(i).startsWith('CHoCH')],
      ['tp1', 'ACTIVE with TP1 hit (stop at break-even)', (i) => i.state === 'active' && i.reasons.some((r) => /^TP hits [1-3]\/3/.test(r))],
    );
  defs.push(['long', 'Long setups (SETUP / ACTIVE)', (i) => tmLive(i) && i.dir === 1], ['short', 'Short setups (SETUP / ACTIVE)', (i) => tmLive(i) && i.dir === -1]);
  return defs;
}

// ── Tool scan: per tool, fresh setup → entry plan priced → in trade ──
/** 0 not fresh · 1 fresh setup · 2 entry plan priced (entry / stop / target) · 3 in trade (open). */
export function toolStage(x: ToolSummary | undefined): number {
  if (!x?.fresh) return 0;
  if (/^open/.test(x.state ?? '')) return 3;
  return x.box ? 2 : 1;
}
export const TOOL_SCAN_STAGES: Array<[string, string, number]> = [
  ['plan', 'Entry plan priced (entry · stop · target) or in trade', 2],
  ['pending', 'Plan priced · not filled yet (waiting / forming / closed)', -2],
  ['open', 'All rules · in trade (open)', 3],
];
/** Whether one of the listed (fresh, direction-matching) tools has reached the stage. */
export function toolScanStageShows(fresh: readonly (ToolSummary | undefined)[], stage: string): boolean {
  const def = TOOL_SCAN_STAGES.find(([k]) => k === stage);
  if (!def) return fresh.some((x) => toolStage(x) >= 1);
  const min = def[2];
  return fresh.some((x) => (min < 0 ? toolStage(x) === -min : toolStage(x) >= min));
}

// ── DRT: range confirmed (setup) → entry filled (trade); recent = closed ──
const drtLive = (s: DrtStatus) => s.kind === 'setup' || s.kind === 'trade';
const drtDir = (s: DrtStatus) => s.range?.dir ?? s.trade?.dir;
export function drtScanShows(profile: 'reversal' | 'continuation'): ShowDefs<DrtStatus> {
  const conf = profile === 'continuation' ? 'Sweep + break, range confirmed' : 'Raid / FVG rebalance + close through the 25DRT';
  const defs: ShowDefs<DrtStatus> = [
    ['setup', `${conf} · setup or in trade`, drtLive],
    ['trade', 'All rules · entry filled (in trade)', (s) => s.kind === 'trade'],
    ['waiting', 'Setup only · waiting for the entry', (s) => s.kind === 'setup'],
    ['recent', 'Recently closed (last 10 bars)', (s) => s.kind === 'recent'],
    ['tp', 'Recently hit TP', (s) => s.kind === 'recent' && s.trade?.how === 'target'],
    ['sl', 'Recently hit SL', (s) => s.kind === 'recent' && s.trade?.how === 'stop'],
  ];
  if (profile === 'reversal')
    defs.push(
      ['raid', 'Raid trigger (setup or in trade)', (s) => drtLive(s) && (s.range as DrtRange | undefined)?.trigger === 'raid'],
      ['rebalance', 'FVG rebalance trigger (setup or in trade)', (s) => drtLive(s) && (s.range as DrtRange | undefined)?.trigger === 'rebalance'],
    );
  defs.push(['long', 'Long setups (setup / in trade)', (s) => drtLive(s) && drtDir(s) === 1], ['short', 'Short setups (setup / in trade)', (s) => drtLive(s) && drtDir(s) === -1]);
  return defs;
}

// ── DRT HH/LL: new HH / LL range (setup) → HTF aligned → pullback entry filled (trade) ──
type HhLlStatus = DrtStatus & { range?: DrtRange & { htfAt?: number[] } };
const hhBlocked = (s: HhLlStatus) => !!s.range?.htfAt && s.range.htfAt.some((v) => v !== s.range!.dir);
export const DRT_HHLL_SCAN_SHOW: ShowDefs<HhLlStatus> = [
  ['setup', 'New HH / LL range · setup (any HTF) or in trade', drtLive],
  ['aligned', 'HTF aligned · entry allowed (setup) or in trade', (s) => s.kind === 'trade' || (s.kind === 'setup' && !hhBlocked(s))],
  ['trade', 'All rules · pullback entry filled (in trade)', (s) => s.kind === 'trade'],
  ['waiting', 'HTF-aligned setup · waiting for the pullback', (s) => s.kind === 'setup' && !hhBlocked(s)],
  ['blocked', 'Setup blocked by the HTF (no entry)', (s) => s.kind === 'setup' && hhBlocked(s)],
  ['recent', 'Recently closed (last 10 bars)', (s) => s.kind === 'recent'],
  ['long', 'Long setups (setup / in trade)', (s) => drtLive(s) && drtDir(s) === 1],
  ['short', 'Short setups (setup / in trade)', (s) => drtLive(s) && drtDir(s) === -1],
];

// ── DRT Predictor: extreme zone → live OB (watch) → MT touched + confirmation (program) → in trade ──
export interface PredShowRow {
  res: { zone?: { pct: number; zone: PredZone }; nineTurn?: { i: number; kind: 'high' | 'low' } };
  st: { kind: 'trade' | 'signal' | 'watch' | 'none'; signal?: Pick<PredSignal, 'dir' | 'at9' | 'how'>; ob?: Pick<PredOB, 'kind' | 'star' | 'status'> };
}
const predProgram = (r: PredShowRow) => r.st.kind === 'trade' || r.st.kind === 'signal';
const predDir = (r: PredShowRow) => (r.st.signal ? r.st.signal.dir : r.st.ob ? (r.st.ob.kind === 'bull' ? 1 : -1) : 0);
export const DRT_PRED_SCAN_SHOW: ShowDefs<PredShowRow> = [
  ['zone', 'In an extreme zone (premium / discount) or later', (r) => /^extreme/.test(r.res.zone?.zone ?? '') || r.st.kind !== 'none'],
  ['ob', 'At a live OB in the extreme zone or later (watch · program)', (r) => r.st.kind !== 'none'],
  ['program', 'All rules · program fired (recent or in trade)', predProgram],
  ['trade', 'In trade', (r) => r.st.kind === 'trade'],
  ['watch', 'At the OB only · waiting for the MT touch + confirmation', (r) => r.st.kind === 'watch'],
  ['star', 'OB with ★ (MT at a FVG CE)', (r) => r.st.kind === 'watch' && !!r.st.ob?.star],
  ['nine', '9 AM program or 9 AM turn', (r) => !!r.st.signal?.at9 || !!r.res.nineTurn],
  ['long', 'Long (buy program / bullish OB)', (r) => r.st.kind !== 'none' && predDir(r) === 1],
  ['short', 'Short (sell program / bearish OB)', (r) => r.st.kind !== 'none' && predDir(r) === -1],
];

// ── 9:00 FVG scalp: range set → break with an FVG → entry (tap + engulfing / FVG close) → done ──
const orbDir = (d: OrbDay) => d.trade?.dir ?? d.fvg?.dir;
const orbLive = (d: OrbDay) => d.status === 'fvg' || d.status === 'trade';
export function orbScanShows(bounce: boolean): ShowDefs<OrbDay> {
  return [
    ['fvg', 'Break with an FVG outside the range or later', (d) => d.status === 'fvg' || d.status === 'trade' || d.status === 'done'],
    ['traded', `All rules · ${bounce ? 'tap + engulfing' : 'FVG close'} entry today (in trade or done)`, (d) => d.status === 'trade' || d.status === 'done'],
    ['trade', 'In trade', (d) => d.status === 'trade'],
    ['fvgwait', `FVG formed · waiting for the ${bounce ? 'tap + engulfing' : 'entry'}`, (d) => d.status === 'fvg'],
    ['waiting', '9:00–9:05 range set · waiting for the break', (d) => d.status === 'waiting'],
    ['done', 'Done today (TP / SL / 16:00)', (d) => d.status === 'done'],
    ['tp', 'Hit TP today', (d) => d.status === 'done' && d.trade?.how === 'target'],
    ['long', 'Long (FVG / trade live)', (d) => orbLive(d) && orbDir(d) === 1],
    ['short', 'Short (FVG / trade live)', (d) => orbLive(d) && orbDir(d) === -1],
  ];
}

// ── CDX: signal → OTE limit placed → filled (open trade) ──
const cdxFresh = (s: CdxStatus, recent: number) => !!s.last && s.last.barsAgo <= recent;
/** 0 nothing · 1 fresh signal · 2 OTE limit waiting · 3 in trade. */
export function cdxStage(s: CdxStatus, recent: number): number {
  return s.open ? 3 : s.ote ? 2 : cdxFresh(s, recent) ? 1 : 0;
}
const cdxDir = (s: CdxStatus, recent: number) => s.open?.dir ?? s.ote?.dir ?? (cdxFresh(s, recent) ? s.last!.dir : 0);
export function cdxScanShows(recent: number, signalsOnly: boolean): ShowDefs<CdxStatus> {
  return [
    ['sig', `Fresh CDX ${signalsOnly ? 'signal' : 'entry'} (last ${recent} bar${recent > 1 ? 's' : ''}) · or OTE limit / trade`, (s) => cdxStage(s, recent) >= 1],
    ['ote', 'OTE limit waiting · or in trade', (s) => cdxStage(s, recent) >= 2],
    ['near', 'OTE limit within 1 ATR of price', (s) => !s.open && !!s.ote && s.ote.distAtr <= 1],
    ['trade', 'All rules · in trade (filled)', (s) => !!s.open],
    ['newtrade', `Trade opened in the last ${recent} bar${recent > 1 ? 's' : ''}`, (s) => !!s.open && s.open.barsIn <= recent],
    ['conf', 'Fresh signal with confluence ≥ 5/6', (s) => cdxFresh(s, recent) && s.last!.score >= 5],
    ['trend', 'With the engine trend (signal / OTE / trade)', (s) => cdxStage(s, recent) >= 1 && cdxDir(s, recent) === s.trend],
    ['long', 'Long (signal / OTE / trade)', (s) => cdxStage(s, recent) >= 1 && cdxDir(s, recent) === 1],
    ['short', 'Short (signal / OTE / trade)', (s) => cdxStage(s, recent) >= 1 && cdxDir(s, recent) === -1],
  ];
}

// ── ROC Signals: zero-line cross · divergence · overbought / oversold ──
export function rocScanShows(recent: number): ShowDefs<RocScanStatus> {
  const cr = (s: RocScanStatus) => (s.cross && s.cross.barsAgo <= recent ? s.cross.dir : 0);
  const dv = (s: RocScanStatus) => (s.div && s.div.barsAgo <= recent ? s.div.dir : 0);
  return [
    ['cross', 'Fresh zero-line cross', (s) => cr(s) !== 0],
    ['div', 'Fresh divergence', (s) => dv(s) !== 0],
    ['both', 'Cross + divergence the same way (both fresh)', (s) => cr(s) !== 0 && cr(s) === dv(s)],
    ['ob', 'Overbought now', (s) => s.zone === 'overbought'],
    ['os', 'Oversold now', (s) => s.zone === 'oversold'],
    ['long', 'Bullish (buy cross / bullish divergence / oversold)', (s) => cr(s) === 1 || dv(s) === 1 || s.zone === 'oversold'],
    ['short', 'Bearish (sell cross / bearish divergence / overbought)', (s) => cr(s) === -1 || dv(s) === -1 || s.zone === 'overbought'],
  ];
}

// ── Factor scan (151 Strategies): deciles of the composite score ──
export const FACTOR_SCAN_SHOW: ShowDefs<FactorRow> = [
  ['d10', 'Decile 10 (long end)', (r) => r.decile === 10],
  ['top3', 'Deciles 8–10', (r) => r.decile >= 8],
  ['d1', 'Decile 1 (short end)', (r) => r.decile === 1],
  ['bot3', 'Deciles 1–3', (r) => r.decile >= 1 && r.decile <= 3],
  ['trendUp', 'Momentum up and above the MA200', (r) => r.mom > 0 && r.maDist > 0],
  ['trendDn', 'Momentum down and below the MA200', (r) => r.mom < 0 && r.maDist < 0],
  ['long', 'Long side (score > 0)', (r) => r.score > 0],
  ['short', 'Short side (score < 0)', (r) => r.score < 0],
];
