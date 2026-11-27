/**
 * Prop-firm rules for the Report's prop-firm checker: the researched dataset (propFirms.json, every firm with its
 * sources and the day it was verified), your own edits on top of it, and a rule watch that re-reads each firm's
 * official rules page and flags when its numbers changed.
 *
 * - Dataset → ProgramRules (propSim) per firm program; % of the account (futures $ amounts converted).
 * - Edits: a program's phases can be changed in the app (kept in this browser); they win over the dataset.
 * - Watch: the rules page (electron/propRules.cjs: the firms' own domains only) is reduced to its % and $ figures.
 *   The first check stores that set; a later check that finds a different set, or no longer finds the dataset's
 *   numbers for a program, marks the firm "changed" so you can look and confirm or edit. Numbers are never
 *   changed silently from a web page: a page's wording is too loose to parse into rules safely.
 */
import data from './propFirms.json';
import type { MaxLossType, PhaseRules, ProgramRules } from './propSim';

export interface FirmMeta {
  id: string;
  name: string;
  domain: string;
  market: string;
  rulesUrl: string;
  sources: string[];
  verifiedOn: string;
  confidence: string;
  /** Other rules, as researched (news, weekend, EAs, split …): shown, not simulated. */
  other: Array<[string, string]>;
  notes: string[];
}
export interface ProgramMeta extends ProgramRules {
  notes: string[];
  /** The dataset's own phases (before your edits). */
  original: PhaseRules[];
  edited: boolean;
  /** Instant / direct-funded account: no challenge; "passing" = reaching the first payout without a breach. */
  instant: boolean;
  /** No longer sold (existing accounts may still be on it). */
  legacy: boolean;
}

type J = Record<string, unknown>;
const obj = (v: unknown): J => (v && typeof v === 'object' && !Array.isArray(v) ? (v as J) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const num = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const m = v.replace(/,/g, '').match(/-?\d+(\.\d+)?/);
    if (m) return Number(m[0]);
  }
  return null;
};
const first = (o: J, ...keys: string[]): unknown => {
  for (const k of keys) if (o[k] !== undefined && o[k] !== null) return o[k];
  return undefined;
};
const kebab = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

const maxType = (v: unknown): MaxLossType => {
  const s = str(v).toLowerCase();
  if (/eod|end.of.day/.test(s)) return 'trailing-eod';
  if (/trail/.test(s)) return 'trailing';
  return 'static';
};

/** One phase from the dataset: % fields, or $ fields over the account size. */
function phaseOf(p: J, size: number): PhaseRules {
  const pct = (pk: string[], usdk: string[]): number | null => {
    const v = num(first(p, ...pk));
    if (v !== null) return v / 100;
    const u = num(first(p, ...usdk));
    return u !== null && size > 0 ? Math.abs(u) / size : null;
  };
  const cons = num(first(p, 'consistencyRulePct', 'consistencyPct'));
  return {
    target: pct(['profitTargetPct', 'targetPct'], ['profitTargetUsd', 'profitTarget$', 'profitTargetUSD']),
    daily: pct(['maxDailyLossPct', 'dailyLossPct'], ['dailyLossLimitUsd', 'maxDailyLossUsd', 'dailyLossUsd', 'dailyLossLimit$']),
    maxLoss: pct(['maxLossPct', 'maxDrawdownPct', 'trailingDrawdownPct'], ['trailingDrawdownUsd', 'maxLossUsd', 'maxDrawdownUsd', 'trailingDrawdown$']),
    maxType: maxType(first(p, 'maxLossType', 'drawdownType')),
    minDays: Math.max(0, num(first(p, 'minTradingDays', 'minDays')) ?? 0),
    maxDays: num(first(p, 'maxDays', 'maxTradingDays', 'timeLimitDays')),
    consistency: cons !== null && cons > 0 ? cons / 100 : null,
    // Some firms' daily limit only ends the trading day (Apex, Take Profit Trader EOD, The5ers Hyper Growth).
    ...(p.dailyLossHardBreach === false ? { dailyPause: true } : {}),
  };
}

const flat = (v: unknown): string => {
  if (v === null || v === undefined) return '';
  if (typeof v !== 'object') return String(v);
  if (Array.isArray(v)) return v.map(flat).filter(Boolean).join('; ');
  return Object.entries(v as J)
    .map(([k, x]) => (flat(x) ? `${k}: ${flat(x)}` : ''))
    .filter(Boolean)
    .join('; ');
};

/** Instant accounts: the first payout is taken at this profit unless the firm states one (editable per program). */
export const INSTANT_PAYOUT_PCT = 3;

function parseDataset(data: unknown) {
  const firms: FirmMeta[] = [];
  const programs: ProgramMeta[] = [];
  const root = obj(data);
  for (const f0 of arr(root.firms)) {
    const f = obj(f0);
    const name = str(first(f, 'name', 'firm'));
    if (!name) continue;
    const id = str(f.id) || kebab(name);
    const domain = str(first(f, 'domain', 'website', 'websiteDomain'))
      .replace(/^https?:\/\//, '')
      .replace(/\/.*$/, '')
      .replace(/^www\./, '');
    const market = str(f.market) || 'forex/CFD';
    const other: Array<[string, string]> = [];
    for (const k of ['otherRules', 'other', 'funded', 'fundedStage', 'profitSplit', 'payoutFrequency', 'newsTrading', 'weekendHolding', 'eaBots', 'maxRiskPerTrade', 'stopLossRequired', 'leverage']) {
      const v = flat(f[k]);
      if (v) other.push([k, v]);
    }
    const sources = arr(f.sources).map(str).filter((u) => /^https:\/\//.test(u));
    const meta: FirmMeta = {
      id,
      name,
      domain,
      market,
      rulesUrl: str(f.rulesUrl) || sources[0] || (domain ? `https://${domain}/` : ''),
      sources,
      verifiedOn: str(first(f, 'verifiedOn')) || str(root.updatedOn),
      confidence: str(f.confidence) || 'medium',
      other,
      notes: [str(f.notes)].filter(Boolean),
    };
    firms.push(meta);
    // Programs: a list under the firm, or the firm itself is one program.
    const progs = arr(first(f, 'programs', 'accounts')).length ? arr(first(f, 'programs', 'accounts')).map(obj) : [f];
    for (const p of progs) {
      const size = num(first(p, 'accountSize', 'size')) ?? num(first(f, 'accountSize')) ?? 100_000;
      let phases = arr(p.phases).map((x) => phaseOf(obj(x), size));
      // Instant / direct funded: one phase from the funded rules, passed at the first payout.
      const fund = obj(p.funded);
      const instant = !phases.length && Object.keys(fund).length > 0;
      if (instant) {
        const ph = phaseOf(fund, size);
        const pay = num(first(fund, 'payoutMinPct', 'firstPayoutPct', 'profitTargetPct'));
        phases = [{ ...ph, target: (pay ?? INSTANT_PAYOUT_PCT) / 100, minDays: Math.max(ph.minDays, num(first(fund, 'minPayoutDays', 'minTradingDays')) ?? 0) }];
      }
      if (!phases.length) continue;
      const program = str(first(p, 'program', 'name', 'programName')) || 'Evaluation';
      // Not a trading challenge a strategy can be tested on: prediction-market products, and "challenges" whose
      // account is the target itself (Topstep Challenges: start at $0, target 100 % of the listed amount).
      if (/prediction market/i.test(program) || phases.some((ph) => (ph.target ?? 0) > 0.5)) continue;
      const pOther: string[] = [];
      for (const k of ['funded', 'fundedStage', 'profitSplit', 'payoutFrequency', 'notes', 'otherRules']) {
        const v = flat(p[k]);
        if (v && p !== f) pOther.push(`${k}: ${v}`);
      }
      for (const x of arr(p.phases)) {
        const n = str(obj(x).notes);
        if (n) pOther.push(n);
      }
      programs.push({
        // Firm + program + size: one program can be listed at several account sizes.
        key: `${id}/${kebab(program)}/${size}`,
        firmId: id,
        firmName: name,
        domain,
        // Futures programs of a forex firm (E8 Signature, Blue Guardian futures …) are futures.
        market: str(p.market) || (/futures/i.test(program) || (str(p.rulesType) === 'fixed-usd' && !/futures/i.test(market)) ? 'futures' : market),
        program,
        size,
        currency: str(first(p, 'currency')) || str(f.currency) || 'USD',
        phases,
        original: phases,
        edited: false,
        instant,
        legacy: /legacy|discontinued/i.test(str(first(p, 'availability', 'status'))),
        notes: instant ? [`Instant account: counted as passed at the first payout (+${Math.round((phases[0].target ?? 0) * 1000) / 10} % without a breach); edit to match the firm's payout rule.`, ...pOther] : pOther,
      });
    }
  }
  return { firms, programs, updatedOn: str(root.updatedOn) };
}

// ── Dataset: built-in, or a newer one fetched online (automatic, once a day) ──
/** Where newer rules are published (this file in the app's repository). */
export const REMOTE_DATASET_URL = 'https://raw.githubusercontent.com/petronousltd/TradeMax/main/src/report/propFirms.json';
const REMOTE = 'tm.propRules.remote';
const bundled = parseDataset(data);
/** A dataset is accepted only if it parses into a sane set of rules (a broken or hostile file is ignored). */
export function datasetOk(d: ReturnType<typeof parseDataset>): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d.updatedOn) || d.firms.length < 5 || d.programs.length < 10) return false;
  const frac = (v: number | null, hi: number) => v === null || (v > 0 && v <= hi);
  return d.programs.every((p) => p.size > 0 && p.phases.length <= 4 && p.phases.every((ph) => frac(ph.target, 0.5) && frac(ph.daily, 0.2) && frac(ph.maxLoss, 0.3) && ph.minDays >= 0 && ph.minDays <= 60));
}
let parsed = bundled;
let source: 'built-in' | 'online' = 'built-in';
let fetchedAt = 0;
try {
  const c = JSON.parse(localStorage.getItem(REMOTE) ?? 'null') as { at: number; data: unknown } | null;
  if (c?.data) {
    const d = parseDataset(c.data);
    if (datasetOk(d) && d.updatedOn > bundled.updatedOn) {
      parsed = d;
      source = 'online';
    }
    fetchedAt = c.at || 0;
  }
} catch {
  /* no cached copy */
}
/** Whether a rules file (parsed JSON) would be accepted as an online update. */
export const datasetValid = (json: unknown): boolean => datasetOk(parseDataset(json));
export const datasetInfo = () => ({ date: parsed.updatedOn, source, fetchedAt, firms: parsed.firms.length, programs: parsed.programs.length });
/**
 * Fetch the published rules (at most once a day unless forced). A newer, valid dataset replaces the rules at once;
 * returns whether it changed. Never throws.
 */
export async function refreshDataset(force = false): Promise<{ updated: boolean; error?: string }> {
  if (!force && Date.now() - fetchedAt < 86_400_000) return { updated: false };
  fetchedAt = Date.now();
  try {
    const r = await fetch(REMOTE_DATASET_URL, { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(15_000) });
    if (!r.ok) throw new Error(`the rules file answered ${r.status}`);
    const json = (await r.json()) as unknown;
    const d = parseDataset(json);
    if (!datasetOk(d)) throw new Error('the published rules did not pass the checks');
    try {
      localStorage.setItem(REMOTE, JSON.stringify({ at: fetchedAt, data: json }));
    } catch {
      /* storage full: use it for this session */
    }
    if (d.updatedOn > parsed.updatedOn) {
      parsed = d;
      source = 'online';
      return { updated: true };
    }
    return { updated: false };
  } catch (e) {
    try {
      const c = JSON.parse(localStorage.getItem(REMOTE) ?? 'null') as { at: number; data: unknown } | null;
      localStorage.setItem(REMOTE, JSON.stringify({ at: fetchedAt, data: c?.data ?? null }));
    } catch {
      /* ignore */
    }
    return { updated: false, error: String((e as Error)?.message ?? e).slice(0, 120) };
  }
}

export const DATASET_DATE = bundled.updatedOn;

// ── Your edits (per program key) ──
const EDITS = 'tm.propRules.edits';
const readStore = <T,>(k: string, d: T): T => {
  try {
    const v = JSON.parse(localStorage.getItem(k) ?? 'null') as unknown;
    return v && typeof v === 'object' ? (v as T) : d;
  } catch {
    return d;
  }
};
const writeStore = (k: string, v: unknown) => {
  try {
    localStorage.setItem(k, JSON.stringify(v));
  } catch {
    /* storage unavailable */
  }
};
const validPhase = (p: unknown): p is PhaseRules => {
  const o = obj(p);
  const nOrNull = (v: unknown) => v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 10);
  return nOrNull(o.target) && nOrNull(o.daily) && nOrNull(o.maxLoss) && ['static', 'trailing', 'trailing-eod'].includes(String(o.maxType)) && typeof o.minDays === 'number' && (o.maxDays === null || typeof o.maxDays === 'number') && nOrNull(o.consistency) && (o.dailyPause === undefined || typeof o.dailyPause === 'boolean');
};

export function propFirms(): FirmMeta[] {
  return parsed.firms;
}
/** Every program with your edits applied. */
export function propPrograms(): ProgramMeta[] {
  const ed = readStore<Record<string, unknown>>(EDITS, {});
  return parsed.programs.map((p) => {
    const e = ed[p.key];
    if (Array.isArray(e) && e.length && e.every(validPhase)) return { ...p, phases: e as PhaseRules[], edited: true };
    return p;
  });
}
export function setProgramPhases(key: string, phases: PhaseRules[] | null): void {
  const ed = readStore<Record<string, unknown>>(EDITS, {});
  if (phases && phases.every(validPhase)) ed[key] = phases;
  else delete ed[key];
  writeStore(EDITS, ed);
}

// ── Rule watch ──
export type WatchStatus = 'unchecked' | 'same' | 'changed' | 'error';
export interface WatchEntry {
  status: WatchStatus;
  checkedAt: number;
  /** The page's % / $ figures at the first check (or when you last confirmed). */
  baseline?: string[];
  /** Figures that appeared / disappeared since the baseline. */
  added?: string[];
  removed?: string[];
  /** Dataset numbers (program → figures) not found on the page. */
  missing?: Record<string, string[]>;
  error?: string;
  url?: string;
}
const WATCH = 'tm.propRules.watch';
export const watchState = (): Record<string, WatchEntry> => readStore<Record<string, WatchEntry>>(WATCH, {});

/** The % and $ figures on a page, normalised ("10%", "$3000"). */
export function pageFigures(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/(\d{1,3}(?:\.\d{1,2})?)\s?%/g)) out.add(`${Number(m[1])}%`);
  for (const m of text.matchAll(/\$\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?/g)) out.add(`$${Number(m[1].replace(/,/g, ''))}`);
  return [...out].sort();
}
/** The figures a program's rules should show on the page (target / daily / max as % and, for futures, as $). */
export function programFigures(p: ProgramRules): string[] {
  const out = new Set<string>();
  for (const ph of p.phases)
    for (const v of [ph.target, ph.daily, ph.maxLoss]) {
      if (v === null) continue;
      const pct = Math.round(v * 10000) / 100;
      if (p.market.toLowerCase().includes('futures')) out.add(`$${Math.round(v * p.size)}`);
      else out.add(`${pct}%`);
    }
  return [...out];
}

interface DesktopProp {
  propRulesGet?: (url: string) => Promise<{ status: number; url: string; text: string }>;
}
const bridge = () => (typeof window === 'undefined' ? undefined : (window as unknown as { trademaxDesktop?: DesktopProp }).trademaxDesktop?.propRulesGet);
export const watchAvailable = () => !!bridge();

/** Compare a page's text with the stored baseline and the dataset (pure: for tests and the watch). */
export function compareRules(text: string, prev: WatchEntry | undefined, programs: readonly ProgramRules[]): WatchEntry {
  const figs = pageFigures(text);
  const set = new Set(figs);
  const missing: Record<string, string[]> = {};
  for (const p of programs) {
    const m = programFigures(p).filter((f) => !set.has(f));
    if (m.length) missing[p.program] = m;
  }
  const base = prev?.baseline;
  if (!base) return { status: Object.keys(missing).length ? 'changed' : 'same', checkedAt: Date.now(), baseline: figs, added: [], removed: [], missing };
  const b = new Set(base);
  const added = figs.filter((f) => !b.has(f));
  const removed = base.filter((f) => !set.has(f));
  return { status: added.length || removed.length || Object.keys(missing).length ? 'changed' : 'same', checkedAt: Date.now(), baseline: base, added, removed, missing };
}

/** Re-read one firm's rules page now. */
export async function checkFirm(f: FirmMeta): Promise<WatchEntry> {
  const get = bridge();
  const all = watchState();
  let e: WatchEntry;
  if (!get) e = { status: 'error', checkedAt: Date.now(), error: 'needs the desktop app', baseline: all[f.id]?.baseline };
  else
    try {
      const r = await get(f.rulesUrl);
      if (r.status >= 400) throw new Error(`the page answered ${r.status}`);
      e = { ...compareRules(r.text, all[f.id], propPrograms().filter((p) => p.firmId === f.id)), url: r.url };
    } catch (err) {
      e = { status: 'error', checkedAt: Date.now(), error: String((err as Error)?.message ?? err).slice(0, 140), baseline: all[f.id]?.baseline };
    }
  const next = watchState();
  next[f.id] = e;
  writeStore(WATCH, next);
  return e;
}
/** Accept the page as it is now (after you looked at it and, if needed, edited the rules). */
export function confirmFirm(id: string): void {
  const all = watchState();
  const e = all[id];
  if (!e) return;
  const base = [...new Set([...(e.baseline ?? []).filter((f) => !(e.removed ?? []).includes(f)), ...(e.added ?? [])])].sort();
  all[id] = { ...e, status: 'same', baseline: base, added: [], removed: [], missing: {} };
  writeStore(WATCH, all);
}
/** Firms not checked in the last `maxAgeMs` (default a day): the automatic check runs these. */
export const dueFirms = (maxAgeMs = 86_400_000): FirmMeta[] => {
  const w = watchState();
  return parsed.firms.filter((f) => f.rulesUrl && (!w[f.id] || Date.now() - w[f.id].checkedAt > maxAgeMs));
};
