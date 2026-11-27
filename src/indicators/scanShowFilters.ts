/**
 * "Show" display filters of the MSNR, Liquidity, APA (Conf. entry), Reversal, Spike Sniper and DRT × CDX scans: which
 * assets a scan lists, by how far down the strategy's own rules the asset's latest setup has got (cumulative: "rules
 * passed so far"), where / what kind of setup it is, and long / short. Pure: a filter never changes what was scanned,
 * the results or their ranking — it only hides rows, so no rescan is needed. Each scan stores its choice in its own
 * localStorage settings; `showKey` turns an unknown saved choice back into "Every asset".
 *
 * Used by src/ui/msnrScanMount.ts, liquidityScanMount.ts, confEntryScanMount.ts, reversalScanMount.ts,
 * spikeSniperScanMount.ts and drtCdxScanMount.ts (tests: tests/scanShowB.test.ts).
 */
import type { MsnrType } from './msnr';
import type { MarketAnalysis } from './liquidityBehaviour';
import type { ReversalStatus } from './reversalPack';
import type { SpikeForecast, SpikeTrade } from './spikeSniper';
import type { DrtCdxAgreement } from './drtCdx';

/** A saved choice if it is one of `list`, else `fallback` (Every asset). */
export function showKey<K extends string>(list: ReadonlyArray<readonly [K, string]>, v: unknown, fallback: K): K {
  return list.some(([k]) => k === v) ? (v as K) : fallback;
}

// ───────────────────────────── MSNR ─────────────────────────────

/**
 * MSNR scan. Rules of a signal (the guide's A+ checklist, scored out of 6): fresh level · with the higher-timeframe
 * direction · confluence · rejection close · QML / first RBS-SBR retest · room ≥ 2R (take ≥ 4, A+ = 5–6). QM box:
 * forming (head in, no MSS) → new (MSS closed, price not back at the QML) → the entry mode's trade waiting → open.
 */
export type MsnrScanShow =
  | 'every'
  | 'any'
  | 'signals'
  | 'aplus4'
  | 'aplus5'
  | 'aplus6'
  | 'near'
  | 'confluence'
  | 'qm'
  | 'qmForming'
  | 'qmNew'
  | 'qmEntry'
  | 'qmOpen'
  | 'long'
  | 'short';
export const MSNR_SCAN_SHOW: Array<[MsnrScanShow, string]> = [
  ['every', 'Every asset'],
  ['any', 'Anything in play (fresh signal, fresh level or confluence)'],
  ['signals', 'Fresh signals only (any score)'],
  ['aplus4', 'Fresh signals scoring ≥ 4 / 6 (tradeable)'],
  ['aplus5', 'Fresh A+ signals (≥ 5 / 6)'],
  ['aplus6', 'Fresh signals scoring 6 / 6 (all rules)'],
  ['near', 'Price at a fresh level'],
  ['confluence', 'Confluence near price'],
  ['qm', 'QM box early stage (forming + new)'],
  ['qmForming', 'QM box forming (head in, MSS not yet)'],
  ['qmNew', 'New QM box (price not back yet)'],
  ['qmEntry', 'QM box trade (your entry mode): waiting or open'],
  ['qmOpen', 'QM box trade open (in trade)'],
  ['long', 'Long setups (fresh ▲ buy signal or long QM trade)'],
  ['short', 'Short setups (fresh ▼ sell signal or short QM trade)'],
];
export interface MsnrShowRow {
  sig?: { L: { type: MsnrType }; s: { dir: number; kind: string }; ago: number; plan?: { score: number } };
  above?: { L: { state: string; type: MsnrType }; dist: number };
  below?: { L: { state: string; type: MsnrType }; dist: number };
  conf?: { types: MsnrType[]; dist: number };
  qm?: Array<{ stage: string }>;
}
export interface MsnrShowCtx {
  /** Fresh window (bars), "at a level" distance (ATR) and the Level-type choice. */
  recent: number;
  near: number;
  type: MsnrType | 'all';
  /** The newest confirmed QM box played with the selected entry mode. */
  trade?: { state: string; dir: number };
}
export function msnrScanShows(r: MsnrShowRow, show: MsnrScanShow, c: MsnrShowCtx): boolean {
  if (show === 'every') return true;
  const typeOk = (t?: MsnrType) => t !== undefined && (c.type === 'all' || t === c.type);
  const sig = !!r.sig && r.sig.ago <= c.recent && typeOk(r.sig.L.type);
  const score = r.sig?.plan?.score ?? 0;
  const nearFresh = [r.above, r.below].some((x) => x && x.L.state === 'fresh' && x.dist <= c.near && typeOk(x.L.type));
  const conf = !!r.conf && r.conf.dist <= 1 && (c.type === 'all' || r.conf.types.includes(c.type));
  const live = !!c.trade && (c.trade.state === 'waiting' || c.trade.state === 'open');
  switch (show) {
    case 'signals':
      return sig;
    case 'aplus4':
      return sig && score >= 4;
    case 'aplus5':
      return sig && score >= 5;
    case 'aplus6':
      return sig && score >= 6;
    case 'near':
      return nearFresh;
    case 'confluence':
      return conf;
    case 'qm':
      return !!r.qm?.length;
    case 'qmForming':
      return !!r.qm?.some((q) => q.stage === 'forming');
    case 'qmNew':
      return !!r.qm?.some((q) => q.stage === 'new');
    case 'qmEntry':
      return live;
    case 'qmOpen':
      return c.trade?.state === 'open';
    case 'long':
    case 'short': {
      const d = show === 'long' ? 1 : -1;
      return (sig && r.sig!.s.kind !== 'break' && r.sig!.s.dir === d) || (live && c.trade!.dir === d);
    }
    default:
      return sig || nearFresh || conf;
  }
}

// ───────────────────────────── Liquidity ─────────────────────────────

/**
 * Liquidity scan (the Liquidity Map's next action): WAIT → WATCH (price at a pool, sweep or break?) → ARMED (this
 * asset's behaviour after the event differs from chance; waiting for the stop-side pool to be swept) → PLAN (that pool
 * was swept: entry, stop beyond it, target).
 */
export type LiqScanShow = 'every' | 'watch' | 'armed' | 'plan' | 'withHtf' | 'long' | 'short';
export const LIQ_SCAN_SHOW: Array<[LiqScanShow, string]> = [
  ['every', 'Every asset (incl. WAIT)'],
  ['watch', 'At liquidity or later (WATCH / ARMED / PLAN)'],
  ['armed', 'Proven edge · ARMED or PLAN'],
  ['plan', 'All rules · PLAN (stop-side pool swept, entry)'],
  ['withHtf', 'ARMED / PLAN with the higher-timeframe trend'],
  ['long', 'Long setups (ARMED / PLAN)'],
  ['short', 'Short setups (ARMED / PLAN)'],
];
/** 0 wait · 1 watch · 2 armed · 3 plan. */
export function liqStage(a: Pick<MarketAnalysis, 'action'>): number {
  const k = a.action;
  return k.kind === 'plan' ? 3 : k.stage === 'armed' ? 2 : k.kind === 'watch' ? 1 : 0;
}
export function liqScanShows(a: Pick<MarketAnalysis, 'action' | 'htf'> | undefined, show: LiqScanShow): boolean {
  if (show === 'every') return true;
  if (!a) return false;
  const s = liqStage(a);
  if (show === 'watch') return s >= 1;
  if (show === 'armed') return s >= 2;
  if (show === 'plan') return s >= 3;
  if (s < 2) return false;
  if (show === 'withHtf') return !!a.htf && a.htf === a.action.dir;
  return a.action.dir === (show === 'long' ? 1 : -1);
}

// ───────────────────────────── APA (Conf. entry) ─────────────────────────────

/**
 * APA scan. Rules of the OB shift entry: trend → price in the premium (bearish) / discount (bullish) of the Fib leg →
 * a valid setup (OB + FVG + BOS + engulf, HTF-gated when coordination is on) waiting → price near the entry → touched
 * (in trade). Modules: OB shift, area of liquidity (AOL), liquidity engineering (LE: level → thrust (FMD) → CHoCH →
 * the return to the level).
 */
export type CeScanShow =
  | 'every'
  | 'zone'
  | 'any'
  | 'waiting'
  | 'near'
  | 'inTrade'
  | 'touched'
  | 'modOB'
  | 'modAOL'
  | 'aol'
  | 'le'
  | 'leNear'
  | 'leNew'
  | 'leIn'
  | 'long'
  | 'short';
export const CE_SCAN_SHOW: Array<[CeScanShow, string]> = [
  ['every', 'Every asset'],
  ['zone', 'Price in the premium (bearish) / discount (bullish)'],
  ['any', 'Anything in play (an APA setup waiting or in trade)'],
  ['waiting', 'Valid APA setup (all rules) · waiting for the touch'],
  ['near', 'Price near an APA setup entry'],
  ['inTrade', 'APA setup touched → in trade'],
  ['touched', 'Touched (entry) in the fresh window'],
  ['modOB', 'OB shift setup (waiting or in trade)'],
  ['modAOL', 'Area-of-liquidity setup (waiting or in trade)'],
  ['aol', 'Price near a fresh area of liquidity (with the HTF)'],
  ['le', 'LE (liquidity engineering): waiting for the return to the level'],
  ['leNear', 'LE: price near the level (entry)'],
  ['leNew', 'LE: new — CHoCH in the fresh window'],
  ['leIn', 'LE: touched → in trade (stop beyond the FMD)'],
  ['long', 'Long setups (APA setup waiting or in trade)'],
  ['short', 'Short setups (APA setup waiting or in trade)'],
];
/** The LE choices show the row's LE setup; the others its newest APA setup. */
export const ceShowIsLe = (s: CeScanShow): boolean => s === 'le' || s === 'leNear' || s === 'leNew' || s === 'leIn';
interface CeSetupLite {
  state: string;
  outcome?: unknown;
  dir: number;
  module?: string;
}
export interface CeShowRow {
  ob?: CeSetupLite;
  le?: CeSetupLite;
  pos?: number;
  leg?: { dir: number };
  htf?: number;
  aol?: { dir: number };
  aolDist?: number;
  dist?: number;
  leDist?: number;
  leAgo?: number;
  touchedAgo?: number;
}
export function ceScanShows(r: CeShowRow, show: CeScanShow, c: { near: number; recent: number }): boolean {
  if (show === 'every') return true;
  const o = ceShowIsLe(show) ? r.le : r.ob;
  const waiting = o?.state === 'waiting';
  const inTrade = !!o && o.state === 'entered' && !o.outcome;
  switch (show) {
    case 'zone':
      return r.pos !== undefined && !!r.leg && (r.leg.dir === -1 ? r.pos >= 0.5 : r.pos <= 0.5);
    case 'waiting':
    case 'le':
      return waiting;
    case 'near':
      return waiting && (r.dist ?? 99) <= c.near;
    case 'leNear':
      return waiting && (r.leDist ?? 99) <= c.near;
    case 'inTrade':
    case 'leIn':
      return inTrade;
    case 'touched':
      return r.touchedAgo !== undefined && r.touchedAgo <= c.recent;
    case 'leNew':
      return r.leAgo !== undefined && r.leAgo <= c.recent;
    case 'aol':
      return !!r.aol && (r.aolDist ?? 99) <= c.near && (!r.htf || r.htf === r.aol.dir);
    case 'modOB':
      return (waiting || inTrade) && (o!.module ?? 'OB') === 'OB';
    case 'modAOL':
      return (waiting || inTrade) && o!.module === 'AOL';
    case 'long':
    case 'short':
      return (waiting || inTrade) && o!.dir === (show === 'long' ? 1 : -1);
    default:
      return waiting || inTrade;
  }
}

// ───────────────────────────── Reversal ─────────────────────────────

/**
 * Reversal Confirm (gap + retest): a break (gap) is seen → setup waiting for the retest → the retest confirms (signal)
 * → trade active until its stop / target; "recent" = the last signal within 50 bars.
 */
export type RevScanShow = 'every' | 'signals' | 'setup' | 'active' | 'now' | 'tp' | 'sl' | 'long' | 'short';
export const REV_SCAN_SHOW: Array<[RevScanShow, string]> = [
  ['every', 'Every asset'],
  ['signals', 'Anything in play (active, setup or recent signal)'],
  ['setup', 'Break seen · waiting for the retest, or in trade'],
  ['active', 'Retest confirmed · trade active'],
  ['now', 'Signal on the last closed bar'],
  ['tp', 'Recent signal that hit its target'],
  ['sl', 'Recent signal that hit its stop'],
  ['long', 'Long (BUY) setups or trades'],
  ['short', 'Short (SELL) setups or trades'],
];
export function revScanShows(s: ReversalStatus | undefined, show: RevScanShow): boolean {
  if (show === 'every') return true;
  if (!s || s.kind === 'none') return false;
  switch (show) {
    case 'setup':
      return s.kind === 'setup' || s.kind === 'active';
    case 'active':
      return s.kind === 'active';
    case 'now':
      return (s.kind === 'active' || s.kind === 'recent') && s.barsAgo === 0;
    case 'tp':
      return s.kind === 'recent' && s.outcome === 'target';
    case 'sl':
      return s.kind === 'recent' && s.outcome === 'stop';
    case 'long':
    case 'short':
      return s.dir === (show === 'long' ? 1 : -1);
    default:
      return true;
  }
}

// ───────────────────────────── Spike Sniper ─────────────────────────────

/**
 * Spike Sniper scan: a valid spike level on its own side of price (the next spike zone) → price within `near` bar
 * ranges of it → a signal on the newest closed bar (every rule met: entry at the next open). "Edge" = the family's
 * out-of-sample verdict.
 */
export type SpikeScanShow = 'all' | 'zone' | 'action' | 'signal' | 'edge' | 'long' | 'short';
export const SPIKE_SCAN_SHOW: Array<[SpikeScanShow, string]> = [
  ['all', 'Every market'],
  ['zone', 'A valid spike level ahead (next spike zone)'],
  ['action', 'Signal now or near a zone'],
  ['signal', 'All rules · signal now (entry next open)'],
  ['edge', 'Family with an out-of-sample edge'],
  ['long', 'Up side: BUY signal or spike ▲ zone near'],
  ['short', 'Down side: SELL signal or crash ▼ zone near'],
];
export interface SpikeShowHit {
  signal?: Pick<SpikeTrade, 'dir'>;
  fc: Array<Pick<SpikeForecast, 'dir' | 'away'>>;
}
export function spikeScanShows(h: SpikeShowHit | undefined, show: SpikeScanShow, c: { near: number; verdict?: string }): boolean {
  if (show === 'all') return true;
  if (show === 'edge') return c.verdict === 'edge';
  if (!h) return false;
  const near = h.fc.filter((f) => Math.abs(f.away) <= c.near);
  switch (show) {
    case 'zone':
      return !!h.signal || h.fc.length > 0;
    case 'action':
      return !!h.signal || near.length > 0;
    case 'signal':
      return !!h.signal;
    default: {
      const d = show === 'long' ? 1 : -1;
      return h.signal ? h.signal.dir === d : near.some((f) => f.dir === d);
    }
  }
}

// ───────────────────────────── DRT × CDX ─────────────────────────────

/**
 * DRT × CDX scan: the agreement tier — ★ bias only (both point the same way) → ★★ setup + bias → ★★★ both firing —
 * plus what is firing (a CDX trade, a DRT program, a 9 AM turn) and the agreed side.
 */
export type DcScanShow = 'every' | 'tier1' | 'tier2' | 'tier3' | 'cdxTrade' | 'drtProgram' | 'nine' | 'long' | 'short';
export const DC_SCAN_SHOW: Array<[DcScanShow, string]> = [
  ['every', 'Every asset (incl. where they disagree)'],
  ['tier1', '★ and up: both point the same way (bias)'],
  ['tier2', '★★ and up: setup + bias'],
  ['tier3', '★★★ all rules: both firing'],
  ['cdxTrade', 'Agreed · CDX trade open'],
  ['drtProgram', 'Agreed · DRT program'],
  ['nine', 'Agreed · 9 AM turn / program'],
  ['long', 'Long (agreed)'],
  ['short', 'Short (agreed)'],
];
/** Old setting "show ★… and up" → the Show choice. */
export const dcShowOfTier = (t: unknown): DcScanShow => (t === 1 ? 'tier1' : t === 2 ? 'tier2' : t === 3 ? 'tier3' : 'every');
export function dcScanShows(a: Pick<DrtCdxAgreement, 'tier' | 'dir'> & { drt: { kind: string; nine: boolean }; cdx: { kind: string } }, show: DcScanShow): boolean {
  if (show === 'every') return true;
  if (show === 'tier1' || show === 'tier2' || show === 'tier3') return a.tier >= Number(show.slice(4));
  if (a.tier < 1) return false;
  if (show === 'cdxTrade') return a.cdx.kind === 'trade';
  if (show === 'drtProgram') return a.drt.kind === 'program';
  if (show === 'nine') return a.drt.nine;
  return a.dir === (show === 'long' ? 1 : -1);
}
