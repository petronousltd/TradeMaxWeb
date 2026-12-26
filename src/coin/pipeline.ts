/**
 * Auto pipeline: the pure decision logic behind the Coin tab's adjustable end-to-end flow
 *   FIND → SAFETY → ANALYSIS → TRADE & WALLET → MONITOR.
 * No I/O here. The window (src/ui/coinPipelineMount.ts) gathers candidates through the existing discovery sources
 * (coin/api + coin/sources), runs the existing checks (deepScan + scoring.safetyScore, sellTest, explorer verification
 * via autoEntry.interpretVerification, launchForensics.launchCheck), the analysis models (pumpModel, scoring momentum /
 * hold / social, marketContext.regime, whaleTracker.smartMoney) and then calls the gates, ranking, sizing and caps here.
 *
 * Safety contract (enforced here and tested):
 *  • A dry run never plans an action. A paper target never produces a real trade event.
 *  • A real target only ever emits 'trademax:coin-trade' {chainId,address,side:'buy',usd}; it carries auto:true ONLY
 *    when this pipeline is set to unattended in its own settings (off by default). The Trade window then still requires
 *    its own unattended hot-wallet mode + armed real trading + every limit / guard before it signs anything; without
 *    auto:true it opens the approve-each ticket.
 *  • Real buys are refused when the Safety stage is off, outside the Trade limits' chains, or above the per-trade cap.
 * Screening heuristics on extremely high-risk tokens. Not financial advice.
 */
import { ageHours, buyShare, tokenKey, type VerifyResult } from './autoEntry';
import { openPnl, type RoundTrip } from './coinJournal';
import type { Candle, Security, TokenPair } from './parsers';
import { buy as paperBuy, newWallet, posKey, sell as paperSell, type Rules as PaperRules, DEFAULT_FEE } from './paperWallet';
import { sizeForImpact, type ExitPlan, type PumpScore } from './pumpModel';
import type { SafetyResult } from './scoring';
import { SOURCE_DEFS, type ScanMode, type SourceDef, type SourceId } from './sources';
import { DEFAULT_LIMITS, DEFAULT_RULES, cloneRules, type Limits, type RuleSet } from './tradeRules';

export const PIPE_KEY = 'trademax.coin.pipeline.v1';
export { tokenKey };

// ── Config ────────────────────────────────────────────────────────────────────

export type FindSource = SourceId | 'watchlist';

export interface FindSourceDef {
  id: FindSource;
  label: string;
  modes: ScanMode[];
  /** Chains the source covers; undefined = every chain. */
  chains?: string[];
  desc: string;
}

/** Chains of the chain-specific scanner sources (coinMount's matchChain rules); unknown / new sources = every chain. */
const SOURCE_CHAINS: Partial<Record<FindSource, string[]>> = { jupiter: ['solana'], zora: ['base'], clanker: ['base'], gtlaunch: ['bsc'] };

/** Every scanner source (read from coin/sources SOURCE_DEFS, so a source added there appears here) + the watchlist. */
export function findSources(defs: readonly SourceDef[] = SOURCE_DEFS): FindSourceDef[] {
  return [
    ...defs.map((d) => ({ id: d.id, label: d.label, modes: [...d.modes], chains: SOURCE_CHAINS[d.id], desc: d.desc })),
    { id: 'watchlist' as const, label: 'Watchlist', modes: ['trending', 'new', 'launchpads'] as ScanMode[], desc: 'Your starred tokens (trademax.coin.watch.v1)' },
  ];
}
export const FIND_SOURCES: readonly FindSourceDef[] = findSources();

export type PickState = 'all' | 'none' | 'some';
/** Master checkbox state: all ticked / none / some (indeterminate). */
export function pickState(on: Readonly<Record<string, boolean>>, ids: readonly string[]): PickState {
  const n = ids.filter((id) => on[id]).length;
  return n === 0 ? 'none' : n === ids.length ? 'all' : 'some';
}

export type SourcePick = 'all' | 'none' | 'launchpads' | 'trending' | { id: string; on: boolean };

/**
 * Applies a source-picker action. At least one source must stay selected: an action that would empty the selection
 * is refused (the previous selection is kept) and returns a message. Quick picks also set the matching scan modes.
 */
export function pickSources(f: Pick<FindCfg, 'sources' | 'modes'>, act: SourcePick, defs: readonly FindSourceDef[] = FIND_SOURCES): { sources: Record<string, boolean>; modes: ScanMode[]; message?: string } {
  const ids = defs.map((d) => d.id as string);
  const cur = { ...f.sources };
  let next: Record<string, boolean>;
  let modes = [...f.modes];
  if (act === 'all') {
    next = Object.fromEntries(ids.map((id) => [id, true]));
    modes = ['trending', 'new', 'launchpads'];
  } else if (act === 'none') next = Object.fromEntries(ids.map((id) => [id, false]));
  else if (act === 'launchpads') {
    next = Object.fromEntries(defs.map((d) => [d.id, d.id !== 'watchlist' && d.modes.includes('launchpads')]));
    modes = ['launchpads'];
  } else if (act === 'trending') {
    next = Object.fromEntries(defs.map((d) => [d.id, d.id !== 'watchlist' && d.modes.includes('trending')]));
    modes = ['trending'];
  } else next = { ...cur, [act.id]: act.on };
  if (!ids.some((id) => next[id])) return { sources: cur, modes: [...f.modes], message: 'At least one source must stay selected.' };
  return { sources: next, modes };
}

/** Chain picker: [] means every chain. Toggling a chain off from "all" keeps the others; the last chain cannot go. */
export function pickChains(chains: readonly string[], all: readonly string[], act: 'all' | { id: string; on: boolean }): { chains: string[]; message?: string } {
  if (act === 'all') return { chains: [] };
  const cur = new Set(chains.length ? chains : all);
  if (act.on) cur.add(act.id);
  else cur.delete(act.id);
  const next = all.filter((c) => cur.has(c));
  if (!next.length) return { chains: [...chains], message: 'At least one chain must stay selected (or tick All chains).' };
  return { chains: next.length === all.length ? [] : next };
}

/** Per source label: candidates it listed, how many passed Find, and how many passed every stage. */
export function sourceCounts(cands: ReadonlyArray<Pick<CandEval, 'pair' | 'stages'>>): Array<{ origin: string; found: number; passedFind: number; passedAll: number }> {
  const m = new Map<string, { origin: string; found: number; passedFind: number; passedAll: number }>();
  for (const c of cands) {
    const all = STAGES.slice(0, 4).every((s) => passes(c.stages[s.id]));
    for (const o of c.pair.origins?.length ? c.pair.origins : [c.pair.source]) {
      const r = m.get(o) ?? { origin: o, found: 0, passedFind: 0, passedAll: 0 };
      r.found++;
      if (passes(c.stages.find)) r.passedFind++;
      if (all) r.passedAll++;
      m.set(o, r);
    }
  }
  return [...m.values()].sort((a, b) => b.found - a.found || a.origin.localeCompare(b.origin));
}

export type CurveFilter = 'any' | 'on-curve' | 'migrated' | 'no-curve';
export type RegimeFilter = 'any' | 'skip-risk-off' | 'risk-on-only';
export type RegimeRead = 'risk-on' | 'neutral' | 'risk-off' | 'unknown';

export interface FindCfg {
  enabled: boolean;
  modes: ScanMode[];
  /** Source id → on. Keys follow FIND_SOURCES (new sources default to their SOURCE_DEFS 'on'). */
  sources: Record<string, boolean>;
  /** DexScreener chain ids; empty = every chain. */
  chains: string[];
  minAgeMin: number;
  /** 0 = no upper bound. */
  maxAgeH: number;
  minLiqUsd: number;
  /** 0 = no upper bound. */
  maxLiqUsd: number;
  minVolH24: number;
  minMcap: number;
  /** 0 = no upper bound. */
  maxMcap: number;
  curve: CurveFilter;
  /** Cheap-stage cap: candidates kept after the Find filters (sorted by a cheap pre-rank). */
  maxCandidates: number;
}

export interface SafetyCfg {
  enabled: boolean;
  /** Fail a deep-scan verdict of danger / honeypot. */
  blockDanger: boolean;
  minSafetyScore: number;
  requireVerified: boolean;
  maxBuyTaxPct: number;
  maxSellTaxPct: number;
  minLpLockedPct: number;
  maxTop10Pct: number;
  /** Run the launch-forensics check (snipers, bundles, dev). */
  launchCheck: boolean;
  minLaunchScore: number;
  noDevDump: boolean;
  /** Unknown LP lock / top-10 / taxes / launch facts fail instead of passing. */
  strictUnknown: boolean;
  /** COMPULSORY sell test: max simulated buy→sell round-trip loss, percent (tighten only, ≤ SAFE_CAPS). */
  maxSellRoundTripPct: number;
  /** COMPULSORY paper buy→sell round trip: max loss, percent (tighten only, ≤ SAFE_CAPS). */
  maxPaperRoundTripPct: number;
  /** Size of the throwaway paper probe, USD (scratch wallet; never the user's paper wallet). */
  paperProbeUsd: number;
}

/**
 * The two compulsory Safety checks (always on, cannot be switched off by any preset or stored config):
 *  1. sellTest PASS (WARN / FAIL / unavailable reject), round-trip loss ≤ maxSellRoundTripPct;
 *  2. paper buy→sell round trip on a scratch wallet completes with a non-zero sell and loss ≤ maxPaperRoundTripPct.
 * Their thresholds (and the tax caps) may be tightened, never loosened past these caps.
 */
export const COMPULSORY = ['sell test', 'paper round trip'] as const;
/** COMPULSORY pump analysis (pumpModel): always on; its minimum score can be raised, never below this floor. */
export const PUMP_FLOOR = 40;
export const SAFE_CAPS = { maxBuyTaxPct: 10, maxSellTaxPct: 10, maxSellRoundTripPct: 25, maxPaperRoundTripPct: 15, paperProbeUsd: 50 } as const;

export interface RankWeights {
  pump: number;
  momentum: number;
  hold: number;
  social: number;
  safety: number;
  fresh: number;
}

export interface AnalysisCfg {
  enabled: boolean;
  minPump: number;
  minMomentum: number;
  minHold: number;
  regime: RegimeFilter;
  /** Rank points per distinct tracked smart-money wallet that bought the token. */
  smartBoost: number;
  smartMaxBoost: number;
  weights: RankWeights;
  minRank: number;
  /** "Pump phase & probability": after the compulsory pump analysis, before entry timing (deps.phase / deps.predict). */
  phase: PhaseCfg;
  /** "Entry timing — buyers waiting": the last Analysis step (key-level model, injected as deps.entrySignal). */
  entry: EntryCfg;
}

/**
 * 'rank' (default, "rank, don't gate"): only late / exhausted coins are rejected; P(≥2×) feeds the rank.
 * 'early': only pre-pump / early proceed. 'early+mid': pre-pump / early / mid proceed.
 */
export type PhaseMode = 'rank' | 'early' | 'early+mid';
export const PHASE_MODES: readonly PhaseMode[] = ['rank', 'early', 'early+mid'];

export interface PhaseCfg {
  mode: PhaseMode;
  /** Late / exhausted ("already extended") always reject; kept true by sanitizeConfig. */
  rejectLateExhausted: boolean;
  /** Optional floor on P(≥2×) within the horizon, 0–1 (0 = off). */
  minPump2x: number;
  /** Prediction horizon, hours (6 / 24 / 72). */
  horizonH: number;
  /** Rank weight of P(≥2×) (probPoints: 50 at the base rate, 100 at 4×), next to the other RankWeights. */
  probWeight: number;
}

export interface EntryCfg {
  enabled: boolean;
  /** Only the model's BUY state may proceed (off: WAIT also proceeds when every other floor is met). */
  requireBuy: boolean;
  minZoneStrength: number;
  requireAccumulating: boolean;
  /** Reward : risk to the nearest supply zone. */
  minRR: number;
  /** WAIT coins stay on the waiting list at most this long. */
  maxWaitH: number;
  /** Entry price may be at most this % above fair value (0 = at or below fair). */
  maxAboveFairPct: number;
  /** Breakout entries: an early / igniting coin may enter at its highs (no pullback, no discount needed). Off: only
   * pullback-to-buyers entries (an early runner then sits on the waiting list and is later rejected as extended). */
  breakout: boolean;
}

export type SignMode = 'approve' | 'unattended';

export interface TradeCfg {
  enabled: boolean;
  target: 'paper' | 'real';
  sizeUsd: number;
  /** Size is cut so the estimated entry price impact stays under this percent (0 = off). */
  maxImpactPct: number;
  maxOpen: number;
  maxPerDay: number;
  maxPerRun: number;
  cooldownMin: number;
  /** Real only. 'approve' (default) opens the approve-each ticket; 'unattended' asks the Trade window to auto-sign. */
  realSign: SignMode;
}

export interface MonitorCfg {
  enabled: boolean;
  rules: RuleSet;
  /** Pre-fill each new position's stop and TP ladder from its pump exit plan (never looser than the template's stop). */
  usePumpPlan: boolean;
  /** Use the entry model's stop / invalidation (never looser) and its nearest supply as the first take-profit. */
  useEntryLevels: boolean;
  trackWhales: boolean;
  alertEntry: boolean;
  alertExit: boolean;
  /** Paper fills are announced to the coin journal ('trademax:coin-trade-done'). */
  journal: boolean;
}

export interface RunCfg {
  intervalSec: number;
  /** Heavy checks (sell test, deep scan, explorer, launch) per run. */
  maxEval: number;
  /** Continuous runs act on passing candidates (off = continuous dry run). */
  act: boolean;
}

export interface PipelineConfig {
  v: 1;
  find: FindCfg;
  safety: SafetyCfg;
  analysis: AnalysisCfg;
  trade: TradeCfg;
  monitor: MonitorCfg;
  run: RunCfg;
}

/** Each source's own default (SOURCE_DEFS.on); the watchlist is opt-in. */
const defaultSources = (): Record<string, boolean> => Object.fromEntries(FIND_SOURCES.map((d) => [d.id, SOURCE_DEFS.find((x) => x.id === d.id)?.on ?? false]));

export function defaultConfig(): PipelineConfig {
  return {
    v: 1,
    find: { enabled: true, modes: ['trending', 'new'], sources: { ...defaultSources(), coingecko: false }, chains: [], minAgeMin: 10, maxAgeH: 72, minLiqUsd: 20_000, maxLiqUsd: 5_000_000, minVolH24: 20_000, minMcap: 50_000, maxMcap: 50_000_000, curve: 'no-curve', maxCandidates: 60 },
    safety: { enabled: true, blockDanger: true, minSafetyScore: 55, requireVerified: true, maxBuyTaxPct: 5, maxSellTaxPct: 5, minLpLockedPct: 80, maxTop10Pct: 40, launchCheck: true, minLaunchScore: 45, noDevDump: true, strictUnknown: false, maxSellRoundTripPct: 15, maxPaperRoundTripPct: 15, paperProbeUsd: 10 },
    analysis: { enabled: true, minPump: 50, minMomentum: 45, minHold: 0, regime: 'skip-risk-off', smartBoost: 5, smartMaxBoost: 15, weights: { pump: 3, momentum: 2, hold: 1, social: 1, safety: 2, fresh: 1 }, minRank: 50, phase: { mode: 'rank', rejectLateExhausted: true, minPump2x: 0, horizonH: 24, probWeight: 1 }, entry: { enabled: true, requireBuy: true, minZoneStrength: 50, requireAccumulating: false, minRR: 2, maxWaitH: 24, maxAboveFairPct: 0, breakout: true } },
    trade: { enabled: true, target: 'paper', sizeUsd: 25, maxImpactPct: 2, maxOpen: 3, maxPerDay: 5, maxPerRun: 1, cooldownMin: 720, realSign: 'approve' },
    monitor: { enabled: true, rules: cloneRules(DEFAULT_RULES), usePumpPlan: true, useEntryLevels: true, trackWhales: false, alertEntry: true, alertExit: true, journal: true },
    run: { intervalSec: 300, maxEval: 4, act: false },
  };
}

type Deep<T> = { [K in keyof T]?: T[K] extends readonly unknown[] ? T[K] : T[K] extends object ? Deep<T[K]> : T[K] };
export type ConfigPatch = Deep<Omit<PipelineConfig, 'v'>>;

export const PRESETS: Readonly<Record<'conservative' | 'balanced' | 'aggressive', { label: string; desc: string; patch: ConfigPatch }>> = {
  conservative: {
    label: 'Conservative',
    desc: 'Older, deeper pools; every safety check strict; small size, few entries',
    patch: {
      find: { modes: ['trending'], minAgeMin: 360, maxAgeH: 24 * 14, minLiqUsd: 100_000, minVolH24: 100_000, minMcap: 500_000, curve: 'no-curve' },
      safety: { minSafetyScore: 70, maxBuyTaxPct: 3, maxSellTaxPct: 3, maxSellRoundTripPct: 10, maxPaperRoundTripPct: 10, minLpLockedPct: 95, maxTop10Pct: 30, minLaunchScore: 60, strictUnknown: true },
      analysis: { minPump: 40, minMomentum: 50, minHold: 55, regime: 'risk-on-only', minRank: 60, weights: { pump: 1, momentum: 2, hold: 3, social: 1, safety: 3, fresh: 0 } },
      trade: { sizeUsd: 15, maxImpactPct: 1, maxOpen: 2, maxPerDay: 2, maxPerRun: 1, cooldownMin: 1440 },
      monitor: { rules: { tp: [{ mult: 1.5, pct: 50 }, { mult: 2, pct: 30 }], stopLossPct: 20, trail: { activateMult: 1.3, dropPct: 15 }, timeStop: { hours: 24, minMult: 1.05 }, rug: { liqDropPct: 25 } } },
    },
  },
  balanced: { label: 'Balanced', desc: 'The defaults: verified, sell-tested, launch-checked; moderate pump floor', patch: {} },
  aggressive: {
    label: 'Aggressive',
    desc: 'Fresh launches incl. bonding curves; looser floors; higher pump weight',
    patch: {
      find: { modes: ['new', 'launchpads'], minAgeMin: 3, maxAgeH: 12, minLiqUsd: 5_000, minVolH24: 5_000, minMcap: 10_000, maxMcap: 5_000_000, curve: 'any', maxCandidates: 100 },
      safety: { minSafetyScore: 40, requireVerified: false, maxBuyTaxPct: 10, maxSellTaxPct: 10, minLpLockedPct: 50, maxTop10Pct: 55, minLaunchScore: 30 },
      analysis: { minPump: 60, minMomentum: 50, regime: 'any', minRank: 55, smartBoost: 8, smartMaxBoost: 24, weights: { pump: 4, momentum: 3, hold: 0, social: 1, safety: 1, fresh: 2 } },
      trade: { sizeUsd: 20, maxImpactPct: 3, maxOpen: 5, maxPerDay: 8, maxPerRun: 2, cooldownMin: 360 },
      monitor: { rules: { tp: [{ mult: 2, pct: 40 }, { mult: 4, pct: 30 }, { mult: 8, pct: 20 }], stopLossPct: 40, trail: { activateMult: 2, dropPct: 30 }, timeStop: { hours: 12, minMult: 1.2 }, rug: { liqDropPct: 35 } } },
    },
  },
};
export type PresetId = keyof typeof PRESETS;

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);

/** Deep merge: `patch` values of the same kind as the base win; anything malformed keeps the base. */
function merge<T>(base: T, patch: unknown): T {
  if (!isObj(patch) || !isObj(base)) return base;
  const out: Record<string, unknown> = { ...base };
  for (const [k, b] of Object.entries(base)) {
    const v = patch[k];
    if (v === undefined) continue;
    if (Array.isArray(b)) out[k] = Array.isArray(v) ? JSON.parse(JSON.stringify(v)) : b;
    else if (isObj(b)) out[k] = merge(b, v);
    else if (typeof b === 'number') out[k] = typeof v === 'number' && Number.isFinite(v) ? Math.max(0, v) : b;
    else if (typeof b === typeof v) out[k] = v;
  }
  // Optional RuleSet members (absent in the base when a rule is off) still come through.
  return out as T;
}

const oneOf = <T extends string>(v: unknown, list: readonly T[], d: T): T => (list.includes(v as T) ? (v as T) : d);
const MODES: readonly ScanMode[] = ['trending', 'new', 'launchpads'];

function cleanRules(raw: unknown, d: RuleSet): RuleSet {
  if (!isObj(raw)) return cloneRules(d);
  const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : undefined);
  const tp = Array.isArray(raw.tp)
    ? raw.tp
        .filter(isObj)
        .map((s) => ({ mult: num(s.mult) ?? 0, pct: num(s.pct) ?? 0 }))
        .filter((s) => s.mult > 1 && s.pct > 0)
        .slice(0, 6)
    : [];
  const r: RuleSet = { tp };
  const sl = num(raw.stopLossPct);
  if (sl !== undefined) r.stopLossPct = Math.min(99, sl);
  if (isObj(raw.trail) && num(raw.trail.activateMult) && num(raw.trail.dropPct)) r.trail = { activateMult: num(raw.trail.activateMult)!, dropPct: Math.min(99, num(raw.trail.dropPct)!) };
  if (isObj(raw.timeStop) && num(raw.timeStop.hours)) r.timeStop = { hours: num(raw.timeStop.hours)!, minMult: num(raw.timeStop.minMult) ?? 1 };
  if (isObj(raw.rug) && num(raw.rug.liqDropPct)) r.rug = { liqDropPct: Math.min(99, num(raw.rug.liqDropPct)!) };
  return r;
}

/** Any stored / patched object → a complete, valid config. */
export function sanitizeConfig(raw: unknown, base: PipelineConfig = defaultConfig()): PipelineConfig {
  const c = merge(base, raw);
  const r = isObj(raw) ? raw : {};
  c.v = 1;
  c.find.modes = c.find.modes.filter((m) => MODES.includes(m));
  if (!c.find.modes.length) c.find.modes = [...base.find.modes];
  c.find.chains = c.find.chains.filter((x) => typeof x === 'string');
  c.find.curve = oneOf(c.find.curve, ['any', 'on-curve', 'migrated', 'no-curve'], base.find.curve);
  c.find.sources = { ...base.find.sources, ...Object.fromEntries(Object.entries(isObj(r.find) && isObj(r.find.sources) ? r.find.sources : {}).filter(([k, v]) => FIND_SOURCES.some((s) => s.id === k) && typeof v === 'boolean')) as Record<string, boolean> };
  if (!FIND_SOURCES.some((d) => c.find.sources[d.id])) c.find.sources = { ...defaultConfig().find.sources };
  c.find.maxCandidates = Math.max(1, Math.min(300, Math.round(c.find.maxCandidates)));
  c.analysis.regime = oneOf(c.analysis.regime, ['any', 'skip-risk-off', 'risk-on-only'], base.analysis.regime);
  c.trade.target = oneOf(c.trade.target, ['paper', 'real'], 'paper');
  c.trade.realSign = oneOf(c.trade.realSign, ['approve', 'unattended'], 'approve');
  c.trade.maxPerRun = Math.max(1, Math.round(c.trade.maxPerRun));
  // Compulsory checks: thresholds clamp to the safe caps (a stored / preset value can only tighten them).
  const sc = c.safety as unknown as Record<string, number>;
  for (const [k, cap] of Object.entries(SAFE_CAPS)) sc[k] = Math.min(cap, sc[k]);
  if (!(c.safety.paperProbeUsd >= 1)) c.safety.paperProbeUsd = 1;
  c.analysis.minPump = Math.max(PUMP_FLOOR, Math.min(100, c.analysis.minPump));
  c.analysis.phase.mode = oneOf(c.analysis.phase.mode, PHASE_MODES, 'rank');
  c.analysis.phase.rejectLateExhausted = true;
  c.analysis.phase.minPump2x = Math.min(1, c.analysis.phase.minPump2x);
  c.analysis.phase.horizonH = [6, 24, 72].includes(c.analysis.phase.horizonH) ? c.analysis.phase.horizonH : 24;
  c.analysis.phase.probWeight = Math.min(10, c.analysis.phase.probWeight);
  c.monitor.rules = cleanRules(isObj(r.monitor) && 'rules' in r.monitor ? r.monitor.rules : c.monitor.rules, base.monitor.rules);
  c.run.intervalSec = Math.max(60, c.run.intervalSec);
  c.run.maxEval = Math.max(1, Math.min(12, Math.round(c.run.maxEval)));
  return c;
}

/** A built-in preset applied over the defaults (target / signing / execute switches are kept from `keep`). */
export function presetConfig(id: PresetId, keep?: PipelineConfig): PipelineConfig {
  const c = sanitizeConfig(PRESETS[id].patch);
  if (keep) {
    c.trade.target = keep.trade.target;
    c.trade.realSign = keep.trade.realSign;
    c.run.act = keep.run.act;
  }
  return c;
}

// ── Stage results ─────────────────────────────────────────────────────────────

export type StageId = 'find' | 'safety' | 'analysis' | 'trade' | 'monitor';
export const STAGES: ReadonlyArray<{ id: StageId; label: string; icon: string }> = [
  { id: 'find', label: 'Find', icon: '🔎' },
  { id: 'safety', label: 'Safety', icon: '🛡' },
  { id: 'analysis', label: 'Analysis', icon: '📈' },
  { id: 'trade', label: 'Trade & wallet', icon: '💱' },
  { id: 'monitor', label: 'Monitor', icon: '📡' },
];

export interface Fail {
  /** Short grouping label for the funnel ("liquidity", "sell test" …). */
  tag: string;
  text: string;
}
export type StageStatus = 'pass' | 'fail' | 'off' | 'pending';
export interface StageResult {
  stage: StageId;
  status: StageStatus;
  ok: string[];
  fails: Fail[];
}

const result = (stage: StageId, ok: string[], fails: Fail[]): StageResult => ({ stage, status: fails.length ? 'fail' : 'pass', ok, fails });
export const offResult = (stage: StageId): StageResult => ({ stage, status: 'off', ok: ['stage off'], fails: [] });
export const pendingResult = (stage: StageId): StageResult => ({ stage, status: 'pending', ok: [], fails: [] });
export const passes = (r: StageResult | undefined) => !!r && (r.status === 'pass' || r.status === 'off');
/** The headline line for a stage cell. */
export const stageWhy = (r: StageResult) => (r.status === 'fail' ? r.fails[0]?.text ?? 'failed' : r.status === 'off' ? 'stage off' : r.status === 'pending' ? 'not reached' : r.ok.join(' · ') || 'passed');

const usd0 = (x: number) => `$${Math.round(x).toLocaleString('en-US')}`;
const fmtAgeH = (h: number) => (h < 1 ? `${Math.round(h * 60)} min` : h < 48 ? `${h >= 10 ? Math.round(h) : h.toFixed(1)} h` : `${Math.round(h / 24)} d`);
const onCurve = (p: Pick<TokenPair, 'curve'>) => !!p.curve && !p.curve.complete;

// ── 1. Find ───────────────────────────────────────────────────────────────────

export function findGate(p: TokenPair, f: FindCfg, now = Date.now()): StageResult {
  if (!f.enabled) return offResult('find');
  const ok: string[] = [];
  const fails: Fail[] = [];
  if (f.chains.length && !f.chains.includes(p.chainId)) fails.push({ tag: 'chain', text: `${p.chainId} is not in your chains` });
  const a = ageHours(p, now);
  if (!Number.isFinite(a)) {
    if (f.maxAgeH > 0 || f.minAgeMin > 0) fails.push({ tag: 'age', text: 'Pool age unknown' });
  } else if (a * 60 < f.minAgeMin) fails.push({ tag: 'age', text: `Only ${Math.round(a * 60)} min old (min ${f.minAgeMin} min)` });
  else if (f.maxAgeH > 0 && a > f.maxAgeH) fails.push({ tag: 'age', text: `${fmtAgeH(a)} old (max ${fmtAgeH(f.maxAgeH)})` });
  else ok.push(`${fmtAgeH(a)} old`);
  const curve = onCurve(p);
  // Bonding-curve tokens have no pool liquidity yet: the liquidity band applies to pooled tokens only.
  if (!curve) {
    if (p.liquidityUsd < f.minLiqUsd) fails.push({ tag: 'liquidity', text: `Liquidity ${usd0(p.liquidityUsd)} below ${usd0(f.minLiqUsd)}` });
    else if (f.maxLiqUsd > 0 && p.liquidityUsd > f.maxLiqUsd) fails.push({ tag: 'liquidity', text: `Liquidity ${usd0(p.liquidityUsd)} above ${usd0(f.maxLiqUsd)}` });
    else ok.push(`liq ${usd0(p.liquidityUsd)}`);
  }
  if (p.vol.h24 < f.minVolH24) fails.push({ tag: 'volume', text: `24h volume ${usd0(p.vol.h24)} below ${usd0(f.minVolH24)}` });
  const mc = p.mcap || p.fdv;
  if (!(mc > 0)) {
    if (f.minMcap > 0) fails.push({ tag: 'market cap', text: 'Market cap unknown' });
  } else if (mc < f.minMcap) fails.push({ tag: 'market cap', text: `Market cap ${usd0(mc)} below ${usd0(f.minMcap)}` });
  else if (f.maxMcap > 0 && mc > f.maxMcap) fails.push({ tag: 'market cap', text: `Market cap ${usd0(mc)} above ${usd0(f.maxMcap)}` });
  else ok.push(`mcap ${usd0(mc)}`);
  if (f.curve === 'on-curve' && !curve) fails.push({ tag: 'launchpad', text: 'Not on a launchpad bonding curve' });
  if (f.curve === 'migrated' && !p.curve?.complete) fails.push({ tag: 'launchpad', text: 'Not a migrated launchpad token' });
  if (f.curve === 'no-curve' && curve) fails.push({ tag: 'launchpad', text: 'Still on its bonding curve' });
  return result('find', ok, fails);
}

/** Cheap ordering before the heavy checks: freshness inside the window, turnover and buy pressure. 0–100. */
export function preRank(p: TokenPair, f: Pick<FindCfg, 'maxAgeH'>, now = Date.now()): number {
  const a = ageHours(p, now);
  const fresh = Number.isFinite(a) && f.maxAgeH > 0 ? Math.max(0, 1 - a / f.maxAgeH) : 0.4;
  const liq = Math.max(p.liquidityUsd, 1);
  const turn = Math.min(1, p.vol.h24 / liq / 5);
  const bs = buyShare(p);
  const press = Number.isFinite(bs) ? Math.max(0, Math.min(1, (bs - 0.4) / 0.4)) : 0.4;
  const up = p.chg.h1 > 0 ? 1 : 0;
  return Math.round(100 * (0.3 * fresh + 0.3 * turn + 0.25 * press + 0.15 * up));
}

// ── 2. Safety ─────────────────────────────────────────────────────────────────

export interface LaunchFacts {
  score: number;
  verdict: 'fair' | 'mixed' | 'unfair' | 'unknown';
  devSells: number;
  devSoldUsd: number;
  devHoldPct?: number;
  bundles: number;
}

export interface SellFacts {
  verdict: 'PASS' | 'WARN' | 'FAIL';
  buyTax?: number;
  sellTax?: number;
  roundTripPct?: number;
  /** false = the sell test says the token cannot be sold. */
  canSell?: boolean;
  /** The test's headline reason (first fail / warn). */
  reason?: string;
}

/** Result of the compulsory throwaway paper buy → immediate paper sell (scratch wallet). */
export interface PaperRoundTrip {
  ok: boolean;
  buyUsd: number;
  buyQty: number;
  buyFillPrice: number;
  sellUsd: number;
  sellFillPrice: number;
  /** Loss of the round trip, percent of the buy (fees + impact both ways + taxes). */
  roundTripPct: number;
  /** 'pool' = priced from the pool liquidity; 'route' = no pool yet (bonding curve): priced from the sell test's measured route. */
  via?: 'pool' | 'route';
  error?: string;
}

/**
 * Compulsory paper round trip, pure: a fresh scratch paper wallet (paperWallet.newWallet) buys `usd` at the live price
 * with the measured buy tax and liquidity impact, then sells all of it immediately with the measured sell tax. A token
 * the sell test says cannot be sold fills the paper sell at $0 (paperWallet semantics) → not ok. Never touches the
 * user's paper wallet and emits nothing.
 */
export function paperRoundTrip(p: Pick<TokenPair, 'chainId' | 'address' | 'symbol' | 'priceUsd' | 'liquidityUsd' | 'pairAddress'>, sell: SellFacts | undefined, o: { usd: number; feePct?: number; now?: number }): PaperRoundTrip {
  const now = o.now ?? Date.now();
  const fail = (error: string, part: Partial<PaperRoundTrip> = {}): PaperRoundTrip => ({ ok: false, buyUsd: o.usd, buyQty: 0, buyFillPrice: 0, sellUsd: 0, sellFillPrice: 0, roundTripPct: 100, error, ...part });
  const scratch = newWallet(Math.max(1000, o.usd * 2), now);
  // A bonding-curve token has no pool liquidity yet, but the sell test measured its real round trip through the route
  // (Jupiter routes pump.fun curves). Price the probe from that: the liquidity that reproduces the measured per-side
  // impact under paperWallet's model (impact = size ÷ (liquidity ÷ 2)).
  let liq = p.liquidityUsd;
  let via: 'pool' | 'route' = 'pool';
  if (!(liq > 0) && sell && sell.canSell !== false && sell.roundTripPct !== undefined) {
    const fee = o.feePct ?? DEFAULT_FEE;
    const perSide = Math.max(0.05, (sell.roundTripPct - 2 * fee - (sell.buyTax ?? 0) - (sell.sellTax ?? 0)) / 2);
    liq = (2 * o.usd) / (perSide / 100);
    via = 'route';
  }
  const m = { price: p.priceUsd, liquidityUsd: liq };
  const b = paperBuy(scratch, { chainId: p.chainId, address: p.address, symbol: p.symbol, pairAddress: p.pairAddress }, o.usd, m, { feePct: o.feePct, taxPct: sell?.buyTax ?? 0 }, now);
  if (!b.ok) return fail(`paper buy failed: ${b.error}`);
  const s = paperSell(b.wallet, posKey(p.chainId, p.address), 1, m, { feePct: o.feePct, taxPct: sell?.sellTax ?? 0, cannotSell: sell?.canSell === false }, now, 'pipeline safety probe');
  const part = { buyUsd: b.trade.usd, buyQty: b.trade.qty, buyFillPrice: b.trade.fillPrice };
  if (!s.ok) return fail(`paper sell failed: ${s.error}`, part);
  const rt = b.trade.usd > 0 ? Math.max(0, (1 - s.trade.usd / b.trade.usd) * 100) : 100;
  const res: PaperRoundTrip = { ok: s.trade.usd > 0, ...part, sellUsd: s.trade.usd, sellFillPrice: s.trade.fillPrice, roundTripPct: Math.round(rt * 100) / 100, via };
  if (!res.ok) res.error = 'paper sell filled at $0 (cannot sell)';
  return res;
}

export interface SafetyFacts {
  safety?: SafetyResult;
  sec?: Partial<Security>;
  sell?: SellFacts;
  sellAvailable: boolean;
  verify?: VerifyResult;
  launch?: LaunchFacts;
  paper?: PaperRoundTrip;
}

/**
 * Safety gate, evaluated in phases so expensive calls run only for survivors:
 *  'scan'   — what the deep scan answers (verdict, score, honeypot, taxes, LP, holders);
 *  'checks' — + explorer verification and launch forensics;
 *  'full'   — + the two COMPULSORY checks (sell test PASS, paper round trip), which apply even when the optional
 *             Safety checks are switched off.
 */
export function safetyGate(x: SafetyFacts, s: SafetyCfg, phase: 'scan' | 'checks' | 'full' = 'full'): StageResult {
  const ok: string[] = [];
  const fails: Fail[] = [];
  const strict = s.strictUnknown;
  if (s.enabled) {
    if (!x.safety) fails.push({ tag: 'deep scan', text: 'Deep scan not available' });
    else {
      const v = x.safety.verdict;
      if (s.blockDanger && (v === 'honeypot' || v === 'danger')) fails.push({ tag: 'verdict', text: `Deep scan: ${v}${x.safety.gates[0] ? ` (${x.safety.gates[0]})` : ''}` });
      else if (x.safety.score < s.minSafetyScore) fails.push({ tag: 'safety score', text: `Safety ${x.safety.score} below ${s.minSafetyScore}` });
      else ok.push(`${v} (safety ${x.safety.score})`);
    }
    if (x.sec?.isHoneypot || x.sec?.cannotSell) fails.push({ tag: 'honeypot', text: x.sec.isHoneypot ? 'Honeypot flagged' : 'Selling is blocked' });
    const lp = x.sec?.lpLockedPct;
    if (lp === undefined) {
      if (strict && s.minLpLockedPct > 0) fails.push({ tag: 'lp lock', text: 'LP lock unknown' });
    } else if (lp < s.minLpLockedPct) fails.push({ tag: 'lp lock', text: `LP ${Math.round(lp)}% locked/burned below ${s.minLpLockedPct}%` });
    else ok.push(`LP ${Math.round(lp)}% locked`);
    const top = x.sec?.top10Pct;
    if (top === undefined) {
      if (strict) fails.push({ tag: 'holders', text: 'Top-10 holder share unknown' });
    } else if (top > s.maxTop10Pct) fails.push({ tag: 'holders', text: `Top 10 hold ${Math.round(top)}% above ${s.maxTop10Pct}%` });
    else ok.push(`top10 ${Math.round(top)}%`);
  }
  // Tax caps always apply (they also bound the compulsory sell test).
  const buyTax = x.sell?.buyTax ?? x.sec?.buyTax;
  const sellTax = x.sell?.sellTax ?? x.sec?.sellTax;
  const taxCheck = (t: number | undefined, max: number, label: string) => {
    if (t === undefined) {
      if (s.enabled && strict && phase === 'full') fails.push({ tag: 'tax', text: `${label} tax unknown` });
    } else if (t > max) fails.push({ tag: 'tax', text: `${label} tax ${t}% above ${max}%` });
  };
  taxCheck(buyTax, s.maxBuyTaxPct, 'Buy');
  taxCheck(sellTax, s.maxSellTaxPct, 'Sell');
  if (phase === 'scan') return result('safety', ok, fails);

  if (s.enabled && s.requireVerified) {
    if (!x.verify) fails.push({ tag: 'verified', text: 'Explorer verification did not complete' });
    else if (!x.verify.verified) fails.push({ tag: 'verified', text: `Unverified: ${x.verify.reason}` });
    else ok.push('verified contract');
  }
  if (s.enabled && s.launchCheck) {
    const L = x.launch;
    if (!L || L.verdict === 'unknown') {
      if (strict) fails.push({ tag: 'launch', text: 'Launch check unavailable' });
    } else {
      if (L.verdict === 'unfair' || L.score < s.minLaunchScore) fails.push({ tag: 'launch', text: `Launch ${L.verdict} (score ${L.score}, min ${s.minLaunchScore})` });
      else ok.push(`launch ${L.verdict} ${L.score}`);
      if (s.noDevDump && (L.devSells > 0 || L.devSoldUsd > 0)) fails.push({ tag: 'dev dump', text: `Dev sold${L.devSoldUsd > 0 ? ` ${usd0(L.devSoldUsd)}` : ''} (${L.devSells} sell${L.devSells === 1 ? '' : 's'})` });
    }
  }
  if (!s.enabled) ok.push('optional checks off');
  if (phase === 'checks') return result('safety', ok, fails);

  // 🔒 Compulsory 1: on-chain simulated buy/sell must PASS.
  const sellCap = Math.min(SAFE_CAPS.maxSellRoundTripPct, s.maxSellRoundTripPct);
  if (!x.sellAvailable) fails.push({ tag: 'sell test', text: 'Buy/sell test unavailable on this chain (required)' });
  else if (!x.sell) fails.push({ tag: 'sell test', text: 'Buy/sell test did not complete (required)' });
  else if (x.sell.verdict !== 'PASS') fails.push({ tag: 'sell test', text: `Buy/sell test ${x.sell.verdict}${x.sell.reason ? `: ${x.sell.reason}` : ''}` });
  else if (x.sell.roundTripPct !== undefined && x.sell.roundTripPct > sellCap) fails.push({ tag: 'sell test', text: `Sell-test round trip −${x.sell.roundTripPct.toFixed(1)}% above ${sellCap}%` });
  else ok.push(`sell test PASS${x.sell.roundTripPct !== undefined ? ` (−${x.sell.roundTripPct.toFixed(1)}%)` : ''}`);
  // 🔒 Compulsory 2: paper buy → paper sell on a scratch wallet.
  const paperCap = Math.min(SAFE_CAPS.maxPaperRoundTripPct, s.maxPaperRoundTripPct);
  if (!x.paper) fails.push({ tag: 'paper round trip', text: 'Paper buy/sell round trip not run (required)' });
  else if (!x.paper.ok) fails.push({ tag: 'paper round trip', text: `Paper round trip failed: ${x.paper.error ?? 'did not complete'}` });
  else if (x.paper.roundTripPct > paperCap) fails.push({ tag: 'paper round trip', text: `Paper round trip −${x.paper.roundTripPct.toFixed(1)}% above ${paperCap}%` });
  else ok.push(`paper round trip −${x.paper.roundTripPct.toFixed(1)}%${x.paper.via === 'route' ? ' (curve: priced from the route)' : ''}`);
  return result('safety', ok, fails);
}

// ── 3. Analysis ───────────────────────────────────────────────────────────────

export interface AnalysisFacts {
  pump?: Pick<PumpScore, 'score' | 'blocks' | 'band'>;
  /** Why the pump analysis could not be computed (e.g. no candles). */
  pumpError?: string;
  momentum?: number;
  hold?: number;
  social?: number;
  safetyScore?: number;
  regime?: RegimeRead;
  smartWallets?: number;
  ageH?: number;
  /** P(≥2×) within cfg.analysis.phase.horizonH, 0–1 (pumpPredict), and that model's base rate. */
  pump2x?: number;
  pump2xBase?: number;
  /** Live radar early score 0–100 (only for tokens on the radar): a small rank tie-breaker. */
  radar?: number;
}

/** Out-of-sample P(≥2×) base rate per horizon (bundled models); ProbRead.baseRate overrides it. */
export const PROB_BASE: Readonly<Record<number, number>> = { 6: 0.003, 24: 0.013, 72: 0.034 };
/** Most rank points the radar early score can add (tie-breaker only). */
export const RADAR_TIE = 2;
/** P(≥2×) → 0–100 rank points by lift over the base rate: 50 at the base rate, +25 per doubling (4× base = 100). */
export function probPoints(p: number | undefined, base = PROB_BASE[24]): number | undefined {
  if (p === undefined || !Number.isFinite(p) || !(base > 0)) return undefined;
  if (p <= 0) return 0;
  return Math.max(0, Math.min(100, 50 + 25 * Math.log2(p / base)));
}
export const radarTie = (r: number | undefined) => (r !== undefined && Number.isFinite(r) ? (Math.max(0, Math.min(100, r)) / 100) * RADAR_TIE : 0);

export function smartBoostOf(n: number | undefined, a: Pick<AnalysisCfg, 'smartBoost' | 'smartMaxBoost'>): number {
  return n && n > 0 ? Math.min(a.smartMaxBoost, n * a.smartBoost) : 0;
}

/** Weighted mean of the available 0–100 components (missing ones leave the denominator) + smart-money boost, 0–100. */
export function rankScore(x: AnalysisFacts, a: Pick<AnalysisCfg, 'weights' | 'smartBoost' | 'smartMaxBoost'> & Partial<Pick<AnalysisCfg, 'phase'>>, maxAgeH: number): number {
  const fresh = x.ageH !== undefined && Number.isFinite(x.ageH) && maxAgeH > 0 ? Math.max(0, Math.min(100, 100 * (1 - x.ageH / maxAgeH))) : undefined;
  const parts: Array<[number | undefined, number]> = [
    [x.pump?.score, a.weights.pump],
    [x.momentum, a.weights.momentum],
    [x.hold, a.weights.hold],
    [x.social, a.weights.social],
    [x.safetyScore, a.weights.safety],
    [fresh, a.weights.fresh],
    [probPoints(x.pump2x, x.pump2xBase ?? PROB_BASE[a.phase?.horizonH ?? 24]), a.phase?.probWeight ?? 0],
  ];
  let num = 0;
  let den = 0;
  for (const [v, w] of parts) {
    if (v === undefined || !Number.isFinite(v) || !(w > 0)) continue;
    num += Math.max(0, Math.min(100, v)) * w;
    den += w;
  }
  const base = den > 0 ? num / den : 0;
  return Math.round(Math.max(0, Math.min(100, base + smartBoostOf(x.smartWallets, a) + radarTie(x.radar))));
}

/**
 * Analysis gate. Pump analysis (pumpModel) is COMPULSORY: it applies even when the optional analysis checks are off,
 * a missing / uncomputable / hard-blocked score rejects, and the minimum is never below PUMP_FLOOR.
 */
export function analysisGate(x: AnalysisFacts, a: AnalysisCfg, maxAgeH: number, entry?: EntryResult, phase?: PhaseStepResult): { result: StageResult; rank: number } {
  const rank = rankScore(x, a, maxAgeH);
  const ok: string[] = [];
  const fails: Fail[] = [];
  const minPump = Math.max(PUMP_FLOOR, a.minPump);
  // 🔒 Compulsory pump analysis.
  if (!x.pump) fails.push({ tag: 'pump', text: `Pump analysis could not be computed${x.pumpError ? `: ${x.pumpError}` : ''} (required)` });
  else if (x.pump.blocks.length) fails.push({ tag: 'pump', text: `Pump analysis blocked: ${x.pump.blocks[0]} (score ${x.pump.score})` });
  else if (x.pump.score < minPump) fails.push({ tag: 'pump', text: `Pump ${x.pump.score} (${x.pump.band}) below ${minPump}` });
  else ok.push(`pump ${x.pump.score} (${x.pump.band})`);
  // Pump phase & probability: right after the pump analysis (applies even when the optional checks are off).
  if (phase && !fails.length) {
    ok.push(...phase.ok);
    fails.push(...phase.fails);
  }
  const withEntry = () => {
    // Entry timing runs last, and only decides once everything before it passed.
    if (entry && !fails.length) {
      ok.push(...entry.ok);
      fails.push(...entry.fails);
    }
    return { result: result('analysis', ok, fails), rank };
  };
  if (!a.enabled) {
    ok.push('optional checks off');
    return withEntry();
  }
  const floor = (v: number | undefined, min: number, tag: string) => {
    if (!(min > 0)) return;
    if (v === undefined) fails.push({ tag, text: `${tag} score not available` });
    else if (v < min) fails.push({ tag, text: `${tag[0].toUpperCase()}${tag.slice(1)} ${v} below ${min}` });
    else ok.push(`${tag} ${v}`);
  };
  floor(x.momentum, a.minMomentum, 'momentum');
  floor(x.hold, a.minHold, 'hold');
  const rg = x.regime ?? 'unknown';
  if (a.regime === 'skip-risk-off' && rg === 'risk-off') fails.push({ tag: 'regime', text: 'Market regime is risk-off' });
  else if (a.regime === 'risk-on-only' && rg !== 'risk-on') fails.push({ tag: 'regime', text: `Market regime is ${rg} (risk-on required)` });
  else if (a.regime !== 'any') ok.push(`regime ${rg}`);
  const boost = smartBoostOf(x.smartWallets, a);
  if (boost > 0) ok.push(`smart money +${boost} (${x.smartWallets} wallets)`);
  if (rank < a.minRank) fails.push({ tag: 'rank', text: `Rank ${rank} below ${a.minRank}` });
  else ok.push(`rank ${rank}`);
  return withEntry();
}

/**
 * Exit rules for a new position: the Monitor template, with its stop and TP ladder pre-filled from the pump exit plan
 * when `usePumpPlan` is on. The plan's stop is used only when it is tighter than the template's (never looser).
 */
export function rulesForEntry(m: Pick<MonitorCfg, 'rules' | 'usePumpPlan'> & Partial<Pick<MonitorCfg, 'useEntryLevels'>>, plan?: Pick<ExitPlan, 'stopPct' | 'targets'>, entry?: { price: number; signal: Pick<EntrySignal, 'stop' | 'invalidation' | 'nearestSupply'> }): RuleSet {
  const r = cloneRules(m.rules);
  const tighten = (pctBelow: number) => {
    const v = Math.round(pctBelow);
    if (v > 0 && v < 99) r.stopLossPct = r.stopLossPct ? Math.min(r.stopLossPct, v) : v;
  };
  if (m.usePumpPlan && plan) {
    tighten(Math.abs(plan.stopPct));
    const tp = plan.targets.filter((t) => t.mult > 1 && t.sellPct > 0).map((t) => ({ mult: t.mult, pct: t.sellPct }));
    if (tp.length) r.tp = tp;
  }
  if (m.useEntryLevels && entry && entry.price > 0) {
    const s = entry.signal;
    const lvl = [s.stop, s.invalidation].filter((x) => x > 0 && x < entry.price);
    if (lvl.length) tighten((1 - Math.max(...lvl) / entry.price) * 100);
    const sup = s.nearestSupply?.price;
    if (sup && sup > entry.price * 1.05) {
      const mult = Math.round((sup / entry.price) * 100) / 100;
      const first = r.tp[0] ?? { mult, pct: 50 };
      r.tp = [{ mult, pct: first.pct }, ...r.tp.slice(1).filter((t) => t.mult > mult)];
    }
  }
  return r;
}

// ── Pump phase & probability (injected pumpRadar.phase + pumpPredict.predict) ──

export type PumpPhase = 'pre-pump' | 'early' | 'mid' | 'late' | 'exhausted' | 'none';
/** pumpRadar.phase result (the fields this step uses). */
export interface PhaseRead {
  phase: PumpPhase;
  reasons: string[];
}
/** pumpPredict.predict result (the fields this step uses). */
export interface ProbRead {
  pump2x: number;
  pump3x: number;
  horizonH: number;
  /** The model's out-of-sample base rate for ≥2× (optional). */
  baseRate?: number;
  confidence: { level: 'low' | 'medium' | 'high'; note?: string };
  topDrivers: Array<{ label: string; logOdds: number }>;
}
/** Phase from hourly candles (pumpRadar.phase) — passed in so this module stays pure. */
export type PhaseFn = (candles: Candle[]) => PhaseRead;
/** P(≥2×) from the same candles (pumpPredict.predict + a model for the horizon); undefined = not enough history. */
export type PredictFn = (candles: Candle[], pair: TokenPair, horizonH: number) => ProbRead | undefined;

export const PHASE_BADGE: Record<PumpPhase, string> = { 'pre-pump': 'Pre-pump', early: 'Early', mid: 'Mid', late: 'Late', exhausted: 'Exhausted', none: 'No setup' };
export const PHASE_MODE_LABEL: Record<PhaseMode, string> = { rank: "Rank, don't gate (reject late / exhausted only)", early: 'Early only (pre-pump / early)', 'early+mid': 'Early + mid (pre-pump / early / mid)' };
const ALLOWED: Record<PhaseMode, readonly PumpPhase[]> = { rank: ['pre-pump', 'early', 'mid', 'none'], early: ['pre-pump', 'early'], 'early+mid': ['pre-pump', 'early', 'mid'] };
export const EXTENDED_REASON = "already extended — don't chase";

export interface PhaseStepResult {
  /** pass = proceeds; reject = phase / floor failed; unavailable = no phase read (passes in 'rank'). */
  decision: 'pass' | 'reject' | 'unavailable';
  phase?: PumpPhase;
  prob?: ProbRead;
  radar?: number;
  ok: string[];
  fails: Fail[];
  reason?: string;
}

const pc1 = (p: number) => `${(p * 100).toFixed(p < 0.1 ? 1 : 0)}%`;

/**
 * Pump phase & probability step. Late / exhausted always reject ("already extended — don't chase"); 'early' /
 * 'early+mid' also reject the phases outside their set; minPump2x > 0 rejects coins below it (or without a
 * prediction). In 'rank' mode a missing phase read never blocks. P(≥2×) feeds the rank via AnalysisFacts.pump2x.
 */
export function phaseDecision(ph: PhaseRead | undefined, prob: ProbRead | undefined, c: PhaseCfg, radar?: number): PhaseStepResult {
  const ok: string[] = [];
  const fails: Fail[] = [];
  const probTxt = prob ? `P(≥2×) ${pc1(prob.pump2x)} in ${prob.horizonH} h (${prob.confidence.level} confidence)` : 'P(≥2×) not available';
  if (!ph) {
    if (c.mode !== 'rank') fails.push({ tag: 'phase', text: `Pump phase not available (mode ${c.mode} needs it)` });
    else ok.push('phase not available');
  } else if (ph.phase === 'late' || ph.phase === 'exhausted') {
    fails.push({ tag: 'phase', text: `Phase ${ph.phase}: ${EXTENDED_REASON}` });
  } else if (!ALLOWED[c.mode].includes(ph.phase)) {
    fails.push({ tag: 'phase', text: `Phase ${ph.phase}: mode ${c.mode} allows ${ALLOWED[c.mode].join(' / ')} only` });
  } else ok.push(`phase ${ph.phase}`);
  if (c.minPump2x > 0 && !fails.length) {
    if (!prob) fails.push({ tag: 'P(2×)', text: `P(≥2×) not available (floor ${pc1(c.minPump2x)})` });
    else if (!(prob.pump2x >= c.minPump2x)) fails.push({ tag: 'P(2×)', text: `P(≥2×) ${pc1(prob.pump2x)} below ${pc1(c.minPump2x)}` });
  }
  if (!fails.length) ok.push(probTxt);
  const decision = fails.length ? 'reject' : ph ? 'pass' : 'unavailable';
  return { decision, phase: ph?.phase, prob, radar, ok, fails, reason: fails[0]?.text };
}

// ── Entry timing — buyers waiting (injected key-level model) ───────────────────

export interface Zone {
  price: number;
  lo: number;
  hi: number;
  strength: number;
}
export interface EntrySignal {
  state: 'buy' | 'wait' | 'avoid';
  entryZone: { lo: number; hi: number };
  fair: number;
  discountPct: number;
  stop: number;
  invalidation: number;
  nearestSupply?: Zone;
  nearestDemand?: Zone & { accumulating?: boolean };
  rrToSupply: number;
  reasons: string[];
  confidence: string;
}
export type EntryTrade = { ts: number; price: number; usd: number; side: 'buy' | 'sell'; wallet?: string };
/** src/coin/keyLevels.ts entrySignal — passed in as a dependency so this module stays pure and independent of it. */
export type EntrySignalFn = (candles: Candle[], trades: EntryTrade[] | undefined, price: number, opts?: Record<string, unknown>) => EntrySignal;

export type EntryDecision = 'buy' | 'wait' | 'avoid' | 'off' | 'unavailable';
export interface EntryResult {
  decision: EntryDecision;
  ok: string[];
  fails: Fail[];
  /** Headline reason (wait / avoid). */
  reason?: string;
  signal?: EntrySignal;
}

/**
 * Decides BUY (proceed to Trade now) / WAIT (waiting list) / AVOID (reject). The model's state plus the user's floors:
 * zone strength, accumulating zone, reward:risk to supply, and price vs fair value. An unmet floor turns a BUY into WAIT.
 */
/** Phase / radar context for the breakout path of entryDecision. */
export interface Ignition {
  phase?: PumpPhase;
  radar?: number;
}
/** An igniting coin: the phase read says early (fresh breakout), or pre-pump with the live radar confirming flow. */
export const igniting = (g: Ignition | undefined) => !!g && (g.phase === 'early' || (g.phase === 'pre-pump' && (g.radar ?? 0) >= 50));

export function entryDecision(sig: EntrySignal | undefined, e: EntryCfg, price: number, loaded = true, ign?: Ignition): EntryResult {
  if (!e.enabled) return { decision: 'off', ok: ['entry timing off'], fails: [] };
  if (!loaded) return { decision: 'unavailable', ok: ['Entry timing: model not loaded'], fails: [] };
  if (!sig) return { decision: 'unavailable', ok: ['Entry timing: no signal (no candles)'], fails: [] };
  if (sig.state === 'avoid') {
    const reason = `Entry model: avoid${sig.reasons[0] ? ` — ${sig.reasons[0]}` : ''}`;
    return { decision: 'avoid', ok: [], fails: [{ tag: 'entry avoid', text: reason }], reason, signal: sig };
  }
  // Blue sky: no supply above price, so reward:risk to supply is unknown — that is not a failure.
  const rrKnown = Number.isFinite(sig.rrToSupply);
  const rrText = rrKnown ? sig.rrToSupply.toFixed(1) : 'open (no supply above)';
  if (e.breakout && sig.state !== 'buy' && igniting(ign)) {
    if (rrKnown && sig.rrToSupply < 1) {
      const reason = `Wait for entry: breakout into supply (reward:risk ${rrText})`;
      return { decision: 'wait', ok: [], fails: [{ tag: 'entry wait', text: reason }], reason, signal: sig };
    }
    const stop = Number.isFinite(sig.stop) && sig.stop > 0 ? ` · stop ${sig.stop.toPrecision(4)}` : '';
    return { decision: 'buy', ok: [`entry BUY (breakout: ${ign?.phase}${ign?.radar !== undefined ? `, radar ${Math.round(ign.radar)}` : ''}) · R:R ${rrText}${stop}`], fails: [], signal: sig };
  }
  const unmet: string[] = [];
  if (e.requireBuy && sig.state !== 'buy') unmet.push(`model says wait${sig.reasons[0] ? ` (${sig.reasons[0]})` : ''}`);
  const d = sig.nearestDemand;
  if (e.minZoneStrength > 0 && !(d && d.strength >= e.minZoneStrength)) unmet.push(`buyer zone strength ${d ? Math.round(d.strength) : '—'} below ${e.minZoneStrength}`);
  if (e.requireAccumulating && !d?.accumulating) unmet.push('buyer zone not accumulating');
  if (e.minRR > 0 && (rrKnown ? sig.rrToSupply < e.minRR : !!sig.nearestSupply)) unmet.push(`reward:risk ${rrKnown ? rrText : '—'} below ${e.minRR}`);
  if (sig.fair > 0 && price > sig.fair * (1 + e.maxAboveFairPct / 100)) unmet.push(`price ${(((price / sig.fair) - 1) * 100).toFixed(1)}% above fair value`);
  if (unmet.length) {
    const reason = `Wait for entry: ${unmet[0]}`;
    return { decision: 'wait', ok: [], fails: [{ tag: 'entry wait', text: reason }], reason, signal: sig };
  }
  const z = Number.isFinite(sig.entryZone.lo) && Number.isFinite(sig.entryZone.hi) ? ` in zone ${sig.entryZone.lo.toPrecision(4)}–${sig.entryZone.hi.toPrecision(4)}` : '';
  return { decision: 'buy', ok: [`entry BUY${z} · R:R ${rrText}${d?.accumulating ? ' · accumulating' : ''}`], fails: [], signal: sig };
}

export interface WaitItem {
  key: string;
  chainId: string;
  address: string;
  symbol: string;
  pairAddress?: string;
  addedAt: number;
  expiresAt: number;
  zone: { lo: number; hi: number };
  fair: number;
  strength?: number;
  accumulating?: boolean;
  reason: string;
  lastPrice: number;
  rank: number;
}

/** Adds / refreshes a waiting coin; the original expiry is kept (re-checks never extend the wait). */
// ── Rotation: don't re-check the same rejected coins every run ───────────────────────────────────────────────────

/** How long a rejected coin is skipped. Safety failures (honeypot, mint authority, taxes) rarely change; analysis
 * failures (phase, timing, momentum) can change within the hour. */
export const REJECT_TTL_MS: Record<'safety' | 'analysis', number> = { safety: 6 * 3_600_000, analysis: 45 * 60_000 };
const REJECT_CAP = 400;
/** The n coins to fully check this run: best-ranked first, but coins rejected recently go to the back of the queue. */
export function pickHeavy<T extends { key: string }>(kept: readonly T[], memo: Record<string, number> | undefined, n: number, now = Date.now()): T[] {
  const due = (k: string) => !(memo && (memo[k] ?? 0) > now);
  return [...kept.filter((c) => due(c.key)), ...kept.filter((c) => !due(c.key))].slice(0, Math.max(0, n));
}
export function noteRejected(s: Pick<PipeState, 'rejected'>, key: string, stage: 'safety' | 'analysis', now = Date.now()): void {
  const m = { ...(s.rejected ?? {}) };
  for (const [k, until] of Object.entries(m)) if (until <= now) delete m[k];
  m[key] = now + REJECT_TTL_MS[stage];
  const keys = Object.keys(m);
  if (keys.length > REJECT_CAP) for (const k of keys.sort((a, b) => m[a] - m[b]).slice(0, keys.length - REJECT_CAP)) delete m[k];
  s.rejected = m;
}
export const recentlyRejected = (s: Pick<PipeState, 'rejected'>, key: string, now = Date.now()) => (s.rejected?.[key] ?? 0) > now;

export function upsertWaiting(s: Pick<PipeState, 'waiting'>, it: Omit<WaitItem, 'addedAt' | 'expiresAt'>, maxWaitH: number, now = Date.now()): WaitItem {
  const old = s.waiting.find((w) => w.key === it.key);
  const item: WaitItem = { ...it, addedAt: old?.addedAt ?? now, expiresAt: old?.expiresAt ?? now + maxWaitH * 3_600_000 };
  s.waiting = [item, ...s.waiting.filter((w) => w.key !== it.key)].slice(0, 100);
  return item;
}
export const removeWaiting = (s: Pick<PipeState, 'waiting'>, key: string) => void (s.waiting = s.waiting.filter((w) => w.key !== key));

export const inZone = (price: number, z: { lo: number; hi: number }) => price > 0 && price >= z.lo && price <= z.hi;
/** Distance to the entry zone in percent: + above it (price must fall), 0 inside, − below it. */
export function zoneDistancePct(price: number, z: { lo: number; hi: number }): number {
  if (!(price > 0)) return NaN;
  if (price > z.hi) return (price / z.hi - 1) * 100;
  if (price < z.lo) return (price / z.lo - 1) * 100;
  return 0;
}

/** Each run: drop expired waits and return the ones whose live price entered their zone (re-check them). */
export function waitingDue(s: Pick<PipeState, 'waiting'>, prices: Readonly<Record<string, number>>, now = Date.now()): { due: WaitItem[]; expired: WaitItem[] } {
  const expired = s.waiting.filter((w) => now >= w.expiresAt);
  s.waiting = s.waiting.filter((w) => now < w.expiresAt);
  for (const w of s.waiting) if (prices[w.key] > 0) w.lastPrice = prices[w.key];
  return { due: s.waiting.filter((w) => inZone(w.lastPrice, w.zone)), expired };
}

// ── 4. Trade & wallet ─────────────────────────────────────────────────────────

/** Entry size: the configured USD, cut by the impact cap and, for real, by the Trade window's limits. */
export function sizeTrade(t: Pick<TradeCfg, 'target' | 'sizeUsd' | 'maxImpactPct'>, limits: Limits, liquidityUsd: number): { usd: number; notes: string[] } {
  const notes: string[] = [];
  let usd = Math.max(0, t.sizeUsd);
  if (t.target === 'real' && usd > limits.perTradeUsd) {
    usd = limits.perTradeUsd;
    notes.push(`capped at the per-trade limit ${usd0(limits.perTradeUsd)}`);
  }
  const imp = t.target === 'real' ? (t.maxImpactPct > 0 ? Math.min(t.maxImpactPct, limits.maxImpactPct) : limits.maxImpactPct) : t.maxImpactPct;
  if (imp > 0 && liquidityUsd > 0) {
    const cap = sizeForImpact(imp, liquidityUsd);
    if (cap < usd) {
      usd = cap;
      notes.push(`cut to ~${imp}% price impact`);
    }
  }
  return { usd: Math.floor(usd * 100) / 100, notes };
}

export interface Entry {
  key: string;
  chainId: string;
  address: string;
  symbol: string;
  pairAddress?: string;
  mode: 'paper' | 'real';
  usd: number;
  at: number;
  rank: number;
  status: 'paper-bought' | 'proposed' | 'blocked';
  /** The real event carried auto:true. */
  auto: boolean;
  note: string;
  rules: RuleSet;
  /** Set once the monitor saw the position closed. */
  closedAt?: number;
}

export interface LogLine {
  at: number;
  level: 'info' | 'ok' | 'warn' | 'bad';
  text: string;
}

export interface PipeState {
  v: 1;
  config: PipelineConfig;
  /** User-saved presets. */
  custom: Record<string, PipelineConfig>;
  /** key → last entry time (cooldown). */
  seen: Record<string, number>;
  entries: Entry[];
  log: LogLine[];
  running: boolean;
  /** "Waiting for entry": coins that passed everything but the entry timing (WAIT). */
  waiting: WaitItem[];
  /** Rejection memo: key → time it may be re-checked, so each run rotates to candidates it has not checked yet. */
  rejected?: Record<string, number>;
}

const CAP = 200;
export const emptyPipeState = (): PipeState => ({ v: 1, config: defaultConfig(), custom: {}, seen: {}, entries: [], log: [], running: false, waiting: [] });

export const isOpenEntry = (e: Entry) => e.status !== 'blocked' && !e.closedAt;
export const openEntries = (s: Pick<PipeState, 'entries'>) => s.entries.filter(isOpenEntry);
export const entriesToday = (s: Pick<PipeState, 'entries'>, now = Date.now()) => s.entries.filter((e) => e.status !== 'blocked' && now - e.at < 86_400_000).length;

export interface TradeGateInput {
  key: string;
  chainId: string;
  usd: number;
  safetyOn: boolean;
  /** Entries already taken in this run. */
  runCount: number;
  limits: Limits;
  now?: number;
}

/** Caps, cooldown, de-dupe and the real-target preconditions. */
export function tradeGate(i: TradeGateInput, t: TradeCfg, s: Pick<PipeState, 'entries' | 'seen'>): StageResult {
  if (!t.enabled) return offResult('trade');
  const now = i.now ?? Date.now();
  const fails: Fail[] = [];
  const ok: string[] = [];
  if (t.target === 'real') {
    if (!i.safetyOn) fails.push({ tag: 'safety off', text: 'Real buys need the Safety stage on' });
    if (!i.limits.chains.includes(i.chainId)) fails.push({ tag: 'chain', text: `${i.chainId} is not in the Trade window's allowed chains` });
  }
  if (!(i.usd > 0)) fails.push({ tag: 'size', text: 'Size is 0 (check size / impact cap / limits)' });
  if (s.entries.some((e) => e.key === i.key && isOpenEntry(e))) fails.push({ tag: 'duplicate', text: 'Already holding / proposed' });
  const last = s.seen[i.key];
  if (last !== undefined && now - last < t.cooldownMin * 60_000) fails.push({ tag: 'cooldown', text: `Cooldown (${Math.ceil((t.cooldownMin * 60_000 - (now - last)) / 60_000)} min left)` });
  if (openEntries(s).length >= t.maxOpen) fails.push({ tag: 'max open', text: `Max ${t.maxOpen} open positions` });
  if (entriesToday(s, now) >= t.maxPerDay) fails.push({ tag: 'daily cap', text: `Daily cap ${t.maxPerDay} reached` });
  if (i.runCount >= t.maxPerRun) fails.push({ tag: 'run cap', text: `Max ${t.maxPerRun} per run` });
  if (!fails.length) ok.push(`${t.target} ${usd0(i.usd)}`);
  return result('trade', ok, fails);
}

export interface TradeEvent {
  chainId: string;
  address: string;
  side: 'buy';
  usd: number;
  auto?: true;
}

/** The 'trademax:coin-trade' detail for a real proposal: auto:true only when the pipeline itself is set unattended. */
export function realTradeEvent(t: Pick<TradeCfg, 'realSign'>, p: Pick<TokenPair, 'chainId' | 'address'>, usd: number): TradeEvent {
  const ev: TradeEvent = { chainId: p.chainId, address: p.address, side: 'buy', usd };
  if (t.realSign === 'unattended') ev.auto = true;
  return ev;
}

export type Plan = { kind: 'none'; reason: string } | { kind: 'paper'; usd: number } | { kind: 'real'; event: TradeEvent };

export function planAction(cfg: PipelineConfig, p: Pick<TokenPair, 'chainId' | 'address'>, usd: number, o: { dryRun: boolean }): Plan {
  if (o.dryRun) return { kind: 'none', reason: 'dry run' };
  if (!cfg.trade.enabled) return { kind: 'none', reason: 'trade stage off' };
  if (!cfg.run.act) return { kind: 'none', reason: 'execute is off' };
  if (cfg.trade.target === 'paper') return { kind: 'paper', usd };
  return { kind: 'real', event: realTradeEvent(cfg.trade, p, usd) };
}

export interface ExecDeps {
  /** Dispatch 'trademax:coin-trade' (real only). */
  emitTrade(ev: TradeEvent): void;
  /** Paper buy through paperWallet; returns the error text when refused. */
  paperBuy(usd: number): { ok: true } | { ok: false; error: string };
}

/** Runs a plan through the injected side effects; returns the entry status + note (undefined for 'none'). */
export function executePlan(plan: Plan, d: ExecDeps): { status: Entry['status']; note: string; auto: boolean } | undefined {
  if (plan.kind === 'none') return undefined;
  if (plan.kind === 'paper') {
    const r = d.paperBuy(plan.usd);
    return r.ok ? { status: 'paper-bought', note: `paper-bought ${usd0(plan.usd)}`, auto: false } : { status: 'blocked', note: `paper buy refused: ${r.error}`, auto: false };
  }
  d.emitTrade(plan.event);
  return plan.event.auto
    ? { status: 'proposed', note: 'real buy sent for unattended signing (only if the Trade window hot wallet is armed; else an approve ticket opens)', auto: true }
    : { status: 'proposed', note: 'real buy ticket opened: approve it in your wallet', auto: false };
}

export function recordEntry(s: PipeState, e: Entry): void {
  if (e.status !== 'blocked') s.seen[e.key] = e.at;
  s.entries = [e, ...s.entries].slice(0, CAP);
}

export function addLog(s: PipeState, level: LogLine['level'], text: string, now = Date.now()): void {
  s.log = [{ at: now, level, text }, ...s.log].slice(0, CAP);
}

// ── 5. Monitor ────────────────────────────────────────────────────────────────

/** The Trade-window rule template mapped onto the paper wallet's simpler rules (first TP rung, stop, trail, time). */
export function toPaperRules(r: RuleSet): PaperRules {
  const out: PaperRules = {};
  const tp = [...r.tp].sort((a, b) => a.mult - b.mult)[0];
  if (tp && tp.mult > 1) out.tp = Math.round((tp.mult - 1) * 100);
  if (r.stopLossPct && r.stopLossPct > 0) out.sl = r.stopLossPct;
  if (r.trail && r.trail.dropPct > 0) out.trail = r.trail.dropPct;
  if (r.timeStop && r.timeStop.hours > 0) out.timeMin = Math.round(r.timeStop.hours * 60);
  return out;
}

export function rulesText(r: RuleSet): string {
  const out: string[] = [];
  if (r.tp.length) out.push(`TP ${r.tp.map((s) => `${s.mult}×/${s.pct}%`).join(' ')}`);
  if (r.stopLossPct) out.push(`SL −${r.stopLossPct}%`);
  if (r.trail) out.push(`trail ${r.trail.dropPct}% after ${r.trail.activateMult}×`);
  if (r.timeStop) out.push(`time ${r.timeStop.hours}h <${r.timeStop.minMult}×`);
  if (r.rug) out.push(`rug −${r.rug.liqDropPct}% liq`);
  return out.join(' · ') || 'no exit rules';
}

export interface PaperPos {
  qty: number;
  cost: number;
  lastPrice: number;
}

export interface MonitorRow {
  entry: Entry;
  state: 'open' | 'awaiting fill' | 'closed';
  qty: number;
  cost: number;
  mark?: number;
  valueUsd: number;
  pnlUsd: number;
  pnlPct: number;
}

/**
 * Live view of the pipeline's own entries. Paper: the paper-wallet position (marked at the live price). Real: the
 * journal's open round trip for that token opened after the proposal (coinJournal.openPnl); none yet = awaiting fill.
 */
/** A real proposal nobody signed within this time frees its place (the journal still picks up a later fill). */
export const PROPOSAL_TTL_MS = 60 * 60_000;

export function monitorRows(entries: readonly Entry[], ctx: { trips: readonly RoundTrip[]; paper: Readonly<Record<string, PaperPos>>; prices: Readonly<Record<string, number>> }, now = Date.now()): MonitorRow[] {
  const rows: MonitorRow[] = [];
  for (const e of entries) {
    if (e.status === 'blocked') continue;
    const px = ctx.prices[e.key];
    if (e.mode === 'paper') {
      const p = ctx.paper[e.key];
      if (!p || !(p.qty > 0)) {
        rows.push({ entry: e, state: 'closed', qty: 0, cost: e.usd, valueUsd: 0, pnlUsd: 0, pnlPct: 0 });
        continue;
      }
      const mark = px !== undefined && px > 0 ? px : p.lastPrice;
      const value = mark * p.qty;
      rows.push({ entry: e, state: 'open', qty: p.qty, cost: p.cost, mark, valueUsd: value, pnlUsd: value - p.cost, pnlPct: p.cost > 0 ? (value / p.cost - 1) * 100 : 0 });
      continue;
    }
    const addr = e.address.toLowerCase();
    const trip = ctx.trips.find((t) => t.mode === 'real' && t.chainId === e.chainId && t.address.toLowerCase() === addr && t.openedAt >= e.at - 10 * 60_000);
    if (!trip) {
      rows.push({ entry: e, state: e.closedAt || now - e.at > PROPOSAL_TTL_MS ? 'closed' : 'awaiting fill', qty: 0, cost: e.usd, valueUsd: 0, pnlUsd: 0, pnlPct: 0 });
      continue;
    }
    const o = openPnl(trip, px);
    rows.push({ entry: e, state: trip.status === 'open' ? 'open' : 'closed', qty: trip.qtyOpen, cost: trip.cost, mark: o.mark, valueUsd: o.valueUsd, pnlUsd: o.totalUsd, pnlPct: o.totalPct });
  }
  return rows;
}

// ── Candidate record + funnel ─────────────────────────────────────────────────

export type ActionKind = 'paper-bought' | 'proposed' | 'blocked' | 'dry' | 'skipped';

export interface CandEval {
  key: string;
  pair: TokenPair;
  stages: Record<StageId, StageResult>;
  rank: number;
  /** Entry timing state (badge in the candidate row). */
  entry?: EntryDecision;
  /** Pump phase & probability (badge, P(≥2×), confidence, top drivers in the candidate row). */
  phase?: PumpPhase;
  prob?: ProbRead;
  /** Compulsory pump analysis, for the candidate row. */
  pump?: Pick<PumpScore, 'score' | 'band' | 'parts' | 'blocks'>;
  /** Compulsory checks' results, for the candidate row. */
  sell?: SellFacts;
  paper?: PaperRoundTrip;
  action: ActionKind;
  /** Human note for the action column. */
  actionNote: string;
}

export const emptyStages = (): Record<StageId, StageResult> => ({ find: pendingResult('find'), safety: pendingResult('safety'), analysis: pendingResult('analysis'), trade: pendingResult('trade'), monitor: pendingResult('monitor') });

/** The first stage a candidate did not pass (undefined = passed every reached stage). */
export function firstFail(c: Pick<CandEval, 'stages'>): StageId | undefined {
  return STAGES.find((s) => c.stages[s.id].status === 'fail')?.id;
}

export interface FunnelRow {
  stage: StageId;
  entered: number;
  passed: number;
  /** Analysis only: entry-timing WAIT / AVOID counts. */
  wait?: number;
  avoid?: number;
  /** Analysis only: rejected by the pump phase & probability step. */
  phase?: number;
  top: Array<{ tag: string; n: number; example: string }>;
}

/** Counts entering / passing each stage and the most common rejection reasons (by tag). */
export function funnel(cands: readonly Pick<CandEval, 'stages'>[], topN = 3): FunnelRow[] {
  return STAGES.map(({ id }) => {
    let entered = 0;
    let passed = 0;
    const tags = new Map<string, { n: number; example: string }>();
    for (const c of cands) {
      const r = c.stages[id];
      if (r.status === 'pending') continue;
      entered++;
      if (passes(r)) passed++;
      else
        for (const f of r.fails) {
          const t = tags.get(f.tag) ?? { n: 0, example: f.text };
          t.n++;
          tags.set(f.tag, t);
        }
    }
    const top = [...tags.entries()].map(([tag, v]) => ({ tag, n: v.n, example: v.example })).sort((a, b) => b.n - a.n || a.tag.localeCompare(b.tag)).slice(0, topN);
    if (id === 'analysis') return { stage: id, entered, passed, top, wait: tags.get('entry wait')?.n ?? 0, avoid: tags.get('entry avoid')?.n ?? 0, phase: (tags.get('phase')?.n ?? 0) + (tags.get('P(2×)')?.n ?? 0) };
    return { stage: id, entered, passed, top };
  });
}

/** Best first: furthest stage reached, then rank. */
export function sortCands<T extends Pick<CandEval, 'stages' | 'rank'>>(cands: T[]): T[] {
  const depth = (c: T) => {
    const f = firstFail(c);
    return f ? STAGES.findIndex((s) => s.id === f) : STAGES.length;
  };
  return cands.sort((a, b) => depth(b) - depth(a) || b.rank - a.rank);
}

// ── Persistence ───────────────────────────────────────────────────────────────

export interface KV {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
}
export const localKV = (): KV | undefined => {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    return undefined;
  }
};

export function loadPipeState(kv: KV | undefined = localKV()): PipeState {
  const d = emptyPipeState();
  try {
    const raw = kv?.getItem(PIPE_KEY);
    if (!raw) return d;
    const s = JSON.parse(raw) as Partial<PipeState>;
    const custom: Record<string, PipelineConfig> = {};
    if (isObj(s.custom)) for (const [k, v] of Object.entries(s.custom).slice(0, 20)) custom[k.slice(0, 40)] = sanitizeConfig(v);
    return {
      v: 1,
      config: sanitizeConfig(s.config),
      custom,
      seen: isObj(s.seen) ? (Object.fromEntries(Object.entries(s.seen).filter(([, v]) => typeof v === 'number')) as Record<string, number>) : {},
      entries: Array.isArray(s.entries) ? s.entries.filter((e) => isObj(e) && typeof e.key === 'string').slice(0, CAP) : [],
      log: Array.isArray(s.log) ? s.log.slice(0, CAP) : [],
      running: s.running === true,
      waiting: Array.isArray(s.waiting) ? s.waiting.filter((w) => isObj(w) && typeof w.key === 'string' && isObj(w.zone)).slice(0, 100) : [],
      ...(isObj(s.rejected) ? { rejected: Object.fromEntries(Object.entries(s.rejected).filter(([, v]) => typeof v === 'number' && v > Date.now()).slice(0, REJECT_CAP)) as Record<string, number> } : {}),
    };
  } catch {
    return d;
  }
}

export function savePipeState(s: PipeState, kv: KV | undefined = localKV()): void {
  try {
    kv?.setItem(PIPE_KEY, JSON.stringify({ ...s, entries: s.entries.slice(0, CAP), log: s.log.slice(0, CAP) }));
  } catch {
    /* quota / private mode */
  }
}

export function saveCustomPreset(s: PipeState, name: string): string | undefined {
  const n = name.trim().slice(0, 40);
  if (!n || n in PRESETS) return undefined;
  s.custom[n] = sanitizeConfig(JSON.parse(JSON.stringify(s.config)));
  return n;
}

export { DEFAULT_LIMITS };
