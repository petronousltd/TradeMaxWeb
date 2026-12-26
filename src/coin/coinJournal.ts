/**
 * Coin trade journal: records every coin fill automatically and turns them into round trips and stats.
 *
 * Input: the shared 'trademax:coin-trade-done' CustomEvent on document (paper wallet fills and confirmed real txs).
 * Each fill is stored once (deduped by its id). At the first buy of a position the journal snapshots the entry
 * context (safety verdict, momentum / hold / pump scores, liquidity, FDV, age, market regime) so the stats can show
 * which scores actually led to winners.
 *
 * Round trips: per position (chainId:address, lower-cased, and mode), FIFO lots, flat → flat. A sell larger than the
 * lots held (tokens bought before the journal existed) leaves the cost basis incomplete: such trips are marked and
 * kept out of the stats.
 * P/L: when every sell carries the emitter's realizedPnlUsd, their sum (the emitter knows its own cost model);
 * otherwise proceeds − FIFO cost; real trips also subtract the fills' feesUsd (gas), paper fills already price their
 * fee / impact / tax into the fill. R = P/L ÷ ((entry − stop) × qty) when a stop is known (fill stopPrice or edited).
 *
 * Storage / 24-7 (deliberate): the journal lives in localStorage `trademax.journal.coin.v1`. It matches the
 * server's PERSONAL_KEYS (/^trademax\.journal/): mirrored to the user's own workspace (same journal on every device),
 * never inherited from the admin. Every mirrored write makes the server's 24/7 engine reload (debounced), so new
 * fills go first to `trademax.web.coinJournal.buffer.v1` (never mirrored: SYNC_EXCLUDE /^trademax\.web\./) and are
 * committed to the mirrored key at most every COMMIT_MS, on page hide, and on user edits (which are user-paced).
 * Load merges both (union by id), so nothing is lost if the page closes before a commit.
 *
 * Main journal: closed trips can also be added to the app's Trading journal (src/workflow/journal.ts, IndexedDB) via
 * its public TradeJournal API, tagged "Coin" + "paper" / "real". Estimates, not financial or tax advice.
 */
import type { TokenPair } from './parsers';

// ── Types ──────────────────────────────────────────────────────────────────

export type Mode = 'paper' | 'real';

/** The shared event detail (see paperWallet.ts / tradeRules.ts), plus the journal's optional extras. */
export interface CoinFill {
  id: string;
  mode: Mode;
  side: 'buy' | 'sell';
  chainId: string;
  address: string;
  symbol: string;
  pairAddress?: string;
  priceUsd: number;
  qty: number;
  usd: number;
  feesUsd?: number;
  taxPct?: number;
  slippagePct?: number;
  txHash?: string;
  ts: number;
  reason?: string;
  positionId?: string;
  realizedPnlUsd?: number;
  /** Optional stop price known at entry (not part of the shared contract; used for R when present). */
  stopPrice?: number;
  /** Entry context, snapshotted at the first buy of a round trip. */
  ctx?: EntryContext;
}

export type Verdict = 'safe' | 'caution' | 'danger' | 'honeypot' | 'unknown';

export interface EntryContext {
  at: number;
  /** A deep scan (security providers) was cached for the token at entry; false = verdict from pair data only. */
  scanned: boolean;
  verdict: Verdict;
  safety?: number;
  momentum?: number;
  hold?: number;
  pump?: number;
  pumpBand?: string;
  liquidityUsd?: number;
  fdv?: number;
  mcap?: number;
  ageDays?: number;
  regime?: 'risk-on' | 'neutral' | 'risk-off' | 'unknown';
  regimeScore?: number;
}

export interface TripNote {
  notes: string;
  tags: string[];
  emotion?: string;
  mistake?: string;
  /** Edited stop price (overrides the fill's). */
  stopPrice?: number;
  /** Last edit, ms (merge: newest wins). */
  edited: number;
}

export interface Settings {
  /** Also add closed real trips to the main Trading journal. */
  mainReal: boolean;
  mainPaper: boolean;
  /** Only trips closed at / after these times are added (set when the option is turned on). */
  mainRealSince: number;
  mainPaperSince: number;
  /** Snapshot the entry context (token pair + cached scan + regime; uses cached public APIs). */
  snapshot: boolean;
  regime: boolean;
  edited: number;
}

export interface JournalData {
  v: 1;
  fills: CoinFill[];
  notes: Record<string, TripNote>;
  settings: Settings;
  /** Trip ids already added to the main journal. */
  pushed: string[];
}

export interface RoundTrip {
  /** = id of the trip's first fill. */
  id: string;
  key: string;
  mode: Mode;
  chainId: string;
  address: string;
  symbol: string;
  status: 'open' | 'closed';
  /** Cost basis incomplete (a sell exceeded the lots the journal saw bought): kept out of the stats. */
  unmatched: boolean;
  openedAt: number;
  closedAt?: number;
  holdMs: number;
  qtyBought: number;
  qtySold: number;
  qtyOpen: number;
  /** USD spent on buys. */
  cost: number;
  /** USD received from sells. */
  proceeds: number;
  /** FIFO cost of the quantity sold. */
  soldCost: number;
  avgEntry: number;
  avgExit?: number;
  /** Realized P/L (net), USD; for open trips the realized part so far. */
  pnlUsd: number;
  /** pnlUsd ÷ soldCost × 100. */
  pnlPct: number;
  feesUsd: number;
  /** Highest buy / sell tax seen on the trip's fills, percent. */
  taxPct: number;
  stopPrice?: number;
  riskUsd?: number;
  r?: number;
  exitReason?: string;
  reasons: string[];
  fillIds: string[];
  txHashes: string[];
  ctx?: EntryContext;
  note?: TripNote;
  pairAddress?: string;
}

export const JOURNAL_KEY = 'trademax.journal.coin.v1';
export const BUFFER_KEY = 'trademax.web.coinJournal.buffer.v1';
export const COMMIT_MS = 10 * 60_000;
export const MAX_FILLS = 5000;
export const EVENT = 'trademax:coin-trade-done';
export const EMOTIONS = ['calm', 'confident', 'FOMO', 'greedy', 'fearful', 'revenge', 'bored', 'impatient'] as const;
export const MISTAKES = ['chased', 'no stop', 'oversized', 'ignored safety', 'early exit', 'held too long', 'moved stop', 'no plan'] as const;

export const DEFAULT_SETTINGS: Settings = { mainReal: true, mainPaper: false, mainRealSince: 0, mainPaperSince: 0, snapshot: true, regime: true, edited: 0 };
export const emptyData = (): JournalData => ({ v: 1, fills: [], notes: {}, settings: { ...DEFAULT_SETTINGS }, pushed: [] });

// ── Parsing ────────────────────────────────────────────────────────────────

const fin = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const s = (v: unknown, max = 200): string => (typeof v === 'string' ? v.slice(0, max) : '');
const optS = (v: unknown, max = 200): string | undefined => s(v, max) || undefined;

const VERDICTS = new Set<Verdict>(['safe', 'caution', 'danger', 'honeypot', 'unknown']);
function parseCtx(raw: unknown): EntryContext | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const v = s(o.verdict) as Verdict;
  const reg = s(o.regime);
  return {
    at: fin(o.at) ?? 0,
    scanned: o.scanned === true,
    verdict: VERDICTS.has(v) ? v : 'unknown',
    safety: fin(o.safety),
    momentum: fin(o.momentum),
    hold: fin(o.hold),
    pump: fin(o.pump),
    pumpBand: optS(o.pumpBand, 20),
    liquidityUsd: fin(o.liquidityUsd),
    fdv: fin(o.fdv),
    mcap: fin(o.mcap),
    ageDays: fin(o.ageDays),
    regime: reg === 'risk-on' || reg === 'neutral' || reg === 'risk-off' || reg === 'unknown' ? reg : undefined,
    regimeScore: fin(o.regimeScore),
  };
}

/** Validates an event detail / stored fill; undefined when it is not a usable fill. */
export function parseFill(raw: unknown): CoinFill | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const id = s(o.id, 200);
  const mode = o.mode === 'real' ? 'real' : o.mode === 'paper' ? 'paper' : undefined;
  const side = o.side === 'buy' ? 'buy' : o.side === 'sell' ? 'sell' : undefined;
  const qty = fin(o.qty);
  const usd = fin(o.usd);
  const ts = fin(o.ts);
  if (!id || !mode || !side || !s(o.chainId) || !s(o.address) || qty === undefined || qty <= 0 || usd === undefined || usd < 0 || !ts) return undefined;
  const price = fin(o.priceUsd);
  const f: CoinFill = {
    id,
    mode,
    side,
    chainId: s(o.chainId, 40),
    address: s(o.address, 120),
    symbol: s(o.symbol, 40) || '?',
    priceUsd: price !== undefined && price >= 0 ? price : usd / qty,
    qty,
    usd,
    ts,
  };
  const opt = <K extends keyof CoinFill>(k: K, v: CoinFill[K] | undefined) => {
    if (v !== undefined) f[k] = v;
  };
  opt('pairAddress', optS(o.pairAddress, 120));
  opt('feesUsd', fin(o.feesUsd));
  opt('taxPct', fin(o.taxPct));
  opt('slippagePct', fin(o.slippagePct));
  opt('txHash', mode === 'real' ? optS(o.txHash, 160) : undefined);
  opt('reason', optS(o.reason, 80));
  opt('positionId', optS(o.positionId, 200));
  opt('realizedPnlUsd', fin(o.realizedPnlUsd));
  const sp = fin(o.stopPrice);
  opt('stopPrice', sp !== undefined && sp > 0 ? sp : undefined);
  opt('ctx', parseCtx(o.ctx));
  return f;
}

function parseNote(raw: unknown): TripNote | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const sp = fin(o.stopPrice);
  return {
    notes: s(o.notes, 4000),
    tags: Array.isArray(o.tags) ? o.tags.map((t) => s(t, 40).trim()).filter(Boolean).slice(0, 20) : [],
    emotion: optS(o.emotion, 40),
    mistake: optS(o.mistake, 40),
    stopPrice: sp !== undefined && sp > 0 ? sp : undefined,
    edited: fin(o.edited) ?? 0,
  };
}

export function parseData(json: string | null | undefined): JournalData {
  const d = emptyData();
  if (!json) return d;
  try {
    const o = JSON.parse(json) as Record<string, unknown>;
    if (Array.isArray(o.fills)) for (const f of o.fills) {
      const p = parseFill(f);
      if (p) d.fills.push(p);
    }
    if (o.notes && typeof o.notes === 'object') for (const [k, v] of Object.entries(o.notes as Record<string, unknown>)) {
      const n = parseNote(v);
      if (n) d.notes[k] = n;
    }
    if (o.settings && typeof o.settings === 'object') {
      const st = o.settings as Record<string, unknown>;
      const b = (k: keyof Settings) => (typeof st[k] === 'boolean' ? (st[k] as boolean) : (DEFAULT_SETTINGS[k] as boolean));
      const n = (k: keyof Settings) => fin(st[k]) ?? (DEFAULT_SETTINGS[k] as number);
      d.settings = { mainReal: b('mainReal'), mainPaper: b('mainPaper'), mainRealSince: n('mainRealSince'), mainPaperSince: n('mainPaperSince'), snapshot: b('snapshot'), regime: b('regime'), edited: n('edited') };
    }
    if (Array.isArray(o.pushed)) d.pushed = o.pushed.filter((x): x is string => typeof x === 'string').slice(-MAX_FILLS);
  } catch {
    /* corrupt: start empty */
  }
  d.fills.sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1));
  return d;
}

/** Union of two journals: fills by id (a fill with a context wins), notes / settings newest edit wins. */
export function mergeData(a: JournalData, b: JournalData): JournalData {
  const fills = new Map<string, CoinFill>();
  for (const f of [...a.fills, ...b.fills]) {
    const cur = fills.get(f.id);
    if (!cur || (!cur.ctx && f.ctx)) fills.set(f.id, f);
  }
  const notes: Record<string, TripNote> = { ...a.notes };
  for (const [k, n] of Object.entries(b.notes)) if (!notes[k] || n.edited > notes[k].edited) notes[k] = n;
  const list = [...fills.values()].sort((x, y) => x.ts - y.ts || (x.id < y.id ? -1 : 1));
  return {
    v: 1,
    fills: list.slice(-MAX_FILLS),
    notes,
    settings: b.settings.edited > a.settings.edited ? b.settings : a.settings,
    pushed: [...new Set([...a.pushed, ...b.pushed])].slice(-MAX_FILLS),
  };
}

// ── Round trips (FIFO) ─────────────────────────────────────────────────────

export const posKeyOf = (f: Pick<CoinFill, 'chainId' | 'address' | 'mode'>) => `${f.chainId}:${f.address.toLowerCase()}:${f.mode}`;
/** Remaining quantity below this share of the most held counts as flat (tax / rounding dust). */
export const DUST = 0.001;

interface Lot {
  qty: number;
  unit: number;
}
interface Building {
  t: RoundTrip;
  lots: Lot[];
  maxHeld: number;
  allRealized: boolean;
  realized: number;
  sells: number;
  sellNotional: number;
}

function newTrip(f: CoinFill): Building {
  return {
    t: {
      id: f.id,
      key: posKeyOf(f),
      mode: f.mode,
      chainId: f.chainId,
      address: f.address,
      symbol: f.symbol,
      status: 'open',
      unmatched: false,
      openedAt: f.ts,
      holdMs: 0,
      qtyBought: 0,
      qtySold: 0,
      qtyOpen: 0,
      cost: 0,
      proceeds: 0,
      soldCost: 0,
      avgEntry: 0,
      pnlUsd: 0,
      pnlPct: 0,
      feesUsd: 0,
      taxPct: 0,
      reasons: [],
      fillIds: [],
      txHashes: [],
      pairAddress: f.pairAddress,
    },
    lots: [],
    maxHeld: 0,
    allRealized: true,
    realized: 0,
    sells: 0,
    sellNotional: 0,
  };
}

function finish(b: Building, notes: Record<string, TripNote>, now: number): RoundTrip {
  const t = b.t;
  t.qtyOpen = b.lots.reduce((n, l) => n + l.qty, 0);
  t.avgEntry = t.qtyBought > 0 ? t.cost / t.qtyBought : 0;
  t.avgExit = t.qtySold > 0 ? b.sellNotional / t.qtySold : undefined;
  const cash = t.proceeds - t.soldCost - (t.mode === 'real' ? t.feesUsd : 0);
  t.pnlUsd = b.sells > 0 && b.allRealized ? b.realized : b.sells > 0 ? cash : 0;
  t.pnlPct = t.soldCost > 0 ? (t.pnlUsd / t.soldCost) * 100 : 0;
  t.holdMs = (t.closedAt ?? now) - t.openedAt;
  t.note = notes[t.id];
  t.stopPrice = t.note?.stopPrice ?? t.stopPrice;
  if (t.stopPrice !== undefined && t.avgEntry > t.stopPrice && t.qtyBought > 0) {
    t.riskUsd = (t.avgEntry - t.stopPrice) * t.qtyBought;
    if (t.status === 'closed' && !t.unmatched) t.r = t.pnlUsd / t.riskUsd;
  }
  return t;
}

/** Groups fills into round trips, oldest first. `notes` attach edits (stop price → R). */
export function buildTrips(fills: readonly CoinFill[], notes: Record<string, TripNote> = {}, now = Date.now()): RoundTrip[] {
  const out: RoundTrip[] = [];
  const open = new Map<string, Building>();
  const sorted = [...fills].sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1));
  for (const f of sorted) {
    const key = posKeyOf(f);
    let b = open.get(key);
    if (!b) {
      b = newTrip(f);
      open.set(key, b);
    }
    const t = b.t;
    t.fillIds.push(f.id);
    if (f.txHash) t.txHashes.push(f.txHash);
    t.feesUsd += f.feesUsd ?? 0;
    t.taxPct = Math.max(t.taxPct, f.taxPct ?? 0);
    if (f.symbol && f.symbol !== '?') t.symbol = f.symbol;
    t.pairAddress ??= f.pairAddress;
    if (f.side === 'buy') {
      t.qtyBought += f.qty;
      t.cost += f.usd;
      b.lots.push({ qty: f.qty, unit: f.usd / f.qty });
      if (!t.ctx && f.ctx) t.ctx = f.ctx;
      if (t.stopPrice === undefined && f.stopPrice) t.stopPrice = f.stopPrice;
      b.maxHeld = Math.max(b.maxHeld, b.lots.reduce((n, l) => n + l.qty, 0));
      continue;
    }
    // Sell: consume FIFO lots.
    b.sells++;
    t.qtySold += f.qty;
    t.proceeds += f.usd;
    b.sellNotional += f.priceUsd * f.qty;
    if (f.realizedPnlUsd === undefined) b.allRealized = false;
    else b.realized += f.realizedPnlUsd;
    if (f.reason) t.reasons.push(f.reason);
    t.exitReason = f.reason ?? 'manual';
    let left = f.qty;
    while (left > 0 && b.lots.length) {
      const l = b.lots[0];
      const take = Math.min(l.qty, left);
      t.soldCost += take * l.unit;
      l.qty -= take;
      left -= take;
      if (l.qty <= 1e-12 * Math.max(1, take)) b.lots.shift();
    }
    if (left > DUST * Math.max(b.maxHeld, f.qty)) t.unmatched = true;
    const held = b.lots.reduce((n, l) => n + l.qty, 0);
    if (held <= DUST * Math.max(b.maxHeld, f.qty)) {
      b.lots = [];
      t.status = 'closed';
      t.closedAt = f.ts;
      out.push(finish(b, notes, now));
      open.delete(key);
    }
  }
  for (const b of open.values()) out.push(finish(b, notes, now));
  return out.sort((a, b) => a.openedAt - b.openedAt);
}

// ── Stats ──────────────────────────────────────────────────────────────────

export interface Stats {
  count: number;
  wins: number;
  losses: number;
  winRate: number;
  avgWin: number;
  avgLoss: number;
  /** Gross wins ÷ |gross losses|; Infinity with no losses. */
  profitFactor: number;
  /** Mean P/L per trip, USD. */
  expectancy: number;
  /** Mean R over trips that have one. */
  avgR?: number;
  rCount: number;
  total: number;
  best: number;
  worst: number;
  avgHoldMs: number;
  feesUsd: number;
}

/** Closed trips with a complete cost basis: what the stats use. */
export const statTrips = (trips: readonly RoundTrip[]) => trips.filter((t) => t.status === 'closed' && !t.unmatched);

export function stats(trips: readonly RoundTrip[]): Stats {
  const ts = statTrips(trips);
  const wins = ts.filter((t) => t.pnlUsd > 0);
  const losses = ts.filter((t) => t.pnlUsd < 0);
  const gw = wins.reduce((n, t) => n + t.pnlUsd, 0);
  const gl = losses.reduce((n, t) => n + t.pnlUsd, 0);
  const rs = ts.filter((t) => t.r !== undefined);
  const total = gw + gl;
  return {
    count: ts.length,
    wins: wins.length,
    losses: losses.length,
    winRate: ts.length ? wins.length / ts.length : 0,
    avgWin: wins.length ? gw / wins.length : 0,
    avgLoss: losses.length ? gl / losses.length : 0,
    profitFactor: gl < 0 ? gw / -gl : gw > 0 ? Infinity : 0,
    expectancy: ts.length ? total / ts.length : 0,
    avgR: rs.length ? rs.reduce((n, t) => n + (t.r ?? 0), 0) / rs.length : undefined,
    rCount: rs.length,
    total,
    best: ts.length ? Math.max(...ts.map((t) => t.pnlUsd)) : 0,
    worst: ts.length ? Math.min(...ts.map((t) => t.pnlUsd)) : 0,
    avgHoldMs: ts.length ? ts.reduce((n, t) => n + t.holdMs, 0) / ts.length : 0,
    feesUsd: ts.reduce((n, t) => n + t.feesUsd, 0),
  };
}

/**
 * Live mark-to-market of an OPEN trip at the current price: realized P/L so far plus the unrealized
 * P/L on the tokens still held. Pure — the caller supplies the latest price. For a closed trip (or no
 * price) it just echoes the realized P/L so the UI can use one path for both.
 */
export function openPnl(t: RoundTrip, price: number | undefined): { mark?: number; valueUsd: number; unrealizedUsd: number; totalUsd: number; totalPct: number } {
  if (price === undefined || !Number.isFinite(price) || price < 0 || t.qtyOpen <= 0) {
    return { mark: Number.isFinite(price as number) ? price : undefined, valueUsd: 0, unrealizedUsd: 0, totalUsd: t.pnlUsd, totalPct: t.pnlPct };
  }
  const valueUsd = price * t.qtyOpen;
  // Realized P/L is FIFO, so what is still held carries the cost the sold lots did not use (not the average entry).
  const openCost = Number.isFinite(t.soldCost) ? t.cost - t.soldCost : t.avgEntry * t.qtyOpen;
  const unrealizedUsd = valueUsd - openCost;
  const totalUsd = t.pnlUsd + unrealizedUsd;
  const totalPct = t.cost > 0 ? (totalUsd / t.cost) * 100 : 0;
  return { mark: price, valueUsd, unrealizedUsd, totalUsd, totalPct };
}

/** Cumulative realized P/L by close time. */
export function equityCurve(trips: readonly RoundTrip[]): Array<{ ts: number; eq: number }> {
  let eq = 0;
  return statTrips(trips)
    .slice()
    .sort((a, b) => (a.closedAt ?? 0) - (b.closedAt ?? 0))
    .map((t) => ({ ts: t.closedAt ?? 0, eq: (eq += t.pnlUsd) }));
}

export interface Group extends Stats {
  key: string;
}
export function groupBy(trips: readonly RoundTrip[], keyOf: (t: RoundTrip) => string | undefined): Group[] {
  const m = new Map<string, RoundTrip[]>();
  for (const t of statTrips(trips)) {
    const k = keyOf(t) ?? '—';
    const arr = m.get(k);
    if (arr) arr.push(t);
    else m.set(k, [t]);
  }
  return [...m.entries()].map(([key, ts]) => ({ key, ...stats(ts) })).sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

export const EXIT_GROUPS = ['manual', 'take profit', 'stop loss', 'trailing', 'time stop', 'rug guard', 'other'] as const;
export type ExitGroup = (typeof EXIT_GROUPS)[number];
/** Free-text exit reason → group (case-insensitive prefix; '-' / '_' treated as spaces). Full text stays for display. */
export function exitGroup(reason: string | undefined): ExitGroup {
  const r = (reason ?? 'manual').trim().toLowerCase().replace(/^auto:\s*/, '').replace(/[-_]+/g, ' ');
  if (!r || r.startsWith('manual')) return 'manual';
  if (r.startsWith('take profit') || r.startsWith('tp')) return 'take profit';
  if (r.startsWith('stop loss') || r.startsWith('sl ') || r === 'sl') return 'stop loss';
  if (r.startsWith('trail')) return 'trailing';
  if (r.startsWith('time stop') || r.startsWith('time')) return 'time stop';
  if (r.startsWith('rug')) return 'rug guard';
  return 'other';
}

/** 0–100 score → bucket label ('—' when unknown). */
export function scoreBucket(v: number | undefined): string {
  if (v === undefined || !Number.isFinite(v)) return '—';
  const lo = Math.min(80, Math.max(0, Math.floor(v / 20) * 20));
  return `${lo}–${lo + 20}`;
}

// ── Filters ────────────────────────────────────────────────────────────────

export interface Filter {
  mode: Mode;
  chain?: string;
  from?: number;
  to?: number;
  result?: 'win' | 'loss' | 'open' | 'all';
}
export function filterTrips(trips: readonly RoundTrip[], f: Filter): RoundTrip[] {
  return trips.filter((t) => {
    if (t.mode !== f.mode) return false;
    if (f.chain && t.chainId !== f.chain) return false;
    const at = t.closedAt ?? t.openedAt;
    if (f.from !== undefined && at < f.from) return false;
    if (f.to !== undefined && at > f.to) return false;
    if (f.result === 'win') return t.status === 'closed' && t.pnlUsd > 0;
    if (f.result === 'loss') return t.status === 'closed' && t.pnlUsd < 0;
    if (f.result === 'open') return t.status === 'open';
    return true;
  });
}
export function filterFills(fills: readonly CoinFill[], f: Filter): CoinFill[] {
  return fills.filter((x) => x.mode === f.mode && (!f.chain || x.chainId === f.chain) && (f.from === undefined || x.ts >= f.from) && (f.to === undefined || x.ts <= f.to));
}

// ── Export ─────────────────────────────────────────────────────────────────

const csvCell = (v: unknown) => {
  const t = v === undefined || v === null ? '' : String(v);
  return /[",\n\r]/.test(t) || /^[=+\-@]/.test(t) ? `"${(/^[=+\-@]/.test(t) && !/^-?\d/.test(t) ? `'${t}` : t).replace(/"/g, '""')}"` : t;
};
const iso = (t?: number) => (t ? new Date(t).toISOString() : '');
const n6 = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '' : String(Math.round(v * 1e6) / 1e6));

export function tripsCsv(trips: readonly RoundTrip[]): string {
  const head = ['id', 'mode', 'chain', 'symbol', 'address', 'status', 'cost_basis_complete', 'opened', 'closed', 'hold_min', 'qty_bought', 'qty_sold', 'avg_entry_usd', 'avg_exit_usd', 'cost_usd', 'proceeds_usd', 'pnl_usd', 'pnl_pct', 'fees_usd', 'tax_pct', 'stop_usd', 'r', 'exit_reason', 'verdict', 'safety', 'momentum', 'hold', 'pump', 'liquidity_usd', 'fdv_usd', 'age_days', 'regime', 'tags', 'emotion', 'mistake', 'notes', 'tx_hashes'];
  const rows = trips.map((t) =>
    [
      t.id, t.mode, t.chainId, t.symbol, t.address, t.status, t.unmatched ? 'no' : 'yes', iso(t.openedAt), iso(t.closedAt), Math.round(t.holdMs / 60_000),
      n6(t.qtyBought), n6(t.qtySold), n6(t.avgEntry), n6(t.avgExit), n6(t.cost), n6(t.proceeds), n6(t.pnlUsd), n6(t.pnlPct), n6(t.feesUsd), n6(t.taxPct), n6(t.stopPrice), n6(t.r), t.exitReason ?? '',
      t.ctx?.verdict ?? '', n6(t.ctx?.safety), n6(t.ctx?.momentum), n6(t.ctx?.hold), n6(t.ctx?.pump), n6(t.ctx?.liquidityUsd), n6(t.ctx?.fdv), n6(t.ctx?.ageDays), t.ctx?.regime ?? '',
      (t.note?.tags ?? []).join('; '), t.note?.emotion ?? '', t.note?.mistake ?? '', t.note?.notes ?? '', t.txHashes.join(' '),
    ].map(csvCell).join(','),
  );
  return [head.join(','), ...rows].join('\n');
}

export function fillsCsv(fills: readonly CoinFill[]): string {
  const head = ['id', 'time', 'mode', 'side', 'chain', 'symbol', 'address', 'price_usd', 'qty', 'usd', 'fees_usd', 'tax_pct', 'slippage_pct', 'reason', 'realized_pnl_usd', 'tx_hash'];
  const rows = fills.map((f) => [f.id, iso(f.ts), f.mode, f.side, f.chainId, f.symbol, f.address, n6(f.priceUsd), n6(f.qty), n6(f.usd), n6(f.feesUsd), n6(f.taxPct), n6(f.slippagePct), f.reason ?? '', n6(f.realizedPnlUsd), f.txHash ?? ''].map(csvCell).join(','));
  return [head.join(','), ...rows].join('\n');
}

/**
 * Tab-separated disposal list (pastes into a spreadsheet) + totals per year. One line per closed trip with a
 * complete cost basis: acquired (first buy), disposed (last sell), proceeds, cost basis (FIFO), gain, holding term.
 */
export function taxSummary(trips: readonly RoundTrip[], mode: Mode = 'real'): string {
  const ts = statTrips(trips).filter((t) => t.mode === mode);
  const day = (t?: number) => (t ? new Date(t).toISOString().slice(0, 10) : '');
  const money = (v: number) => v.toFixed(2);
  const lines = [
    `Coin trades — ${mode === 'real' ? 'real' : 'PAPER (simulated, not taxable)'} — estimate, not tax advice. FIFO per position; proceeds and cost from the journaled fills${mode === 'real' ? '; gas fees deducted from the gain' : ''}. Check against your wallet history / tax tool.`,
    ['Acquired', 'Disposed', 'Asset', 'Chain', 'Quantity', 'Proceeds USD', 'Cost basis USD', 'Fees USD', 'Gain/loss USD', 'Term'].join('\t'),
  ];
  const years = new Map<string, { gain: number; proceeds: number; cost: number; n: number; short: number; long: number }>();
  for (const t of ts) {
    const term = t.holdMs > 365 * 86_400_000 ? 'long' : 'short';
    lines.push([day(t.openedAt), day(t.closedAt), t.symbol, t.chainId, n6(t.qtySold), money(t.proceeds), money(t.soldCost), money(t.feesUsd), money(t.pnlUsd), term].join('\t'));
    const y = day(t.closedAt).slice(0, 4);
    const a = years.get(y) ?? { gain: 0, proceeds: 0, cost: 0, n: 0, short: 0, long: 0 };
    a.gain += t.pnlUsd;
    a.proceeds += t.proceeds;
    a.cost += t.soldCost;
    a.n++;
    a[term] += t.pnlUsd;
    years.set(y, a);
  }
  lines.push('');
  for (const [y, a] of [...years.entries()].sort()) lines.push(`${y}: ${a.n} disposals, proceeds $${money(a.proceeds)}, cost $${money(a.cost)}, net gain $${money(a.gain)} (short-term $${money(a.short)}, long-term $${money(a.long)})`);
  const skipped = trips.filter((t) => t.mode === mode && t.status === 'closed' && t.unmatched).length;
  if (skipped) lines.push(`${skipped} closed trip(s) left out: cost basis incomplete (tokens bought before the journal started).`);
  if (!ts.length) lines.push('No closed trips.');
  return lines.join('\n');
}

// ── Main journal entry ─────────────────────────────────────────────────────

/** The main Trading journal's entry shape (src/journal/journalStats.ts JEntry), built from a closed trip. */
export interface MainEntry {
  id: string;
  ts: number;
  exitTs?: number;
  symbol: string;
  side: 'long';
  qty: number;
  entry: number;
  exit: number;
  /** Gross: net = pnl − fees (the main journal's convention). */
  pnl: number;
  r: number;
  tags: string[];
  grade: 'A' | 'B' | 'C';
  notes: string;
  mistakes: string[];
  fees: number;
  stop?: number;
  account: string;
  source: string;
}
export const mainEntryId = (tripId: string) => `coin-${tripId}`;
export function toMainEntry(t: RoundTrip): MainEntry {
  const fees = t.mode === 'real' ? t.feesUsd : 0;
  const ctx = t.ctx ? `Entry context: ${t.ctx.verdict}${t.ctx.scanned ? '' : ' (pair data only)'}, momentum ${t.ctx.momentum ?? '–'}, hold ${t.ctx.hold ?? '–'}, pump ${t.ctx.pump ?? '–'}, regime ${t.ctx.regime ?? '–'}.` : '';
  const notes = [t.note?.notes ?? '', `Coin ${t.mode} · ${t.chainId} · ${t.address}`, t.exitReason ? `Exit: ${t.exitReason}.` : '', ctx, t.note?.emotion ? `Emotion: ${t.note.emotion}.` : ''].filter(Boolean).join('\n');
  return {
    id: mainEntryId(t.id),
    ts: t.openedAt,
    exitTs: t.closedAt,
    symbol: t.symbol,
    side: 'long',
    qty: t.qtySold,
    entry: t.avgEntry,
    exit: t.avgExit ?? 0,
    pnl: t.pnlUsd + fees,
    r: t.r ?? 0,
    tags: [...new Set(['Coin', t.mode, t.chainId, ...(t.note?.tags ?? [])])],
    grade: 'B',
    notes,
    mistakes: t.note?.mistake ? [t.note.mistake] : [],
    fees,
    stop: t.stopPrice,
    account: t.mode === 'real' ? 'Coin (real)' : 'Coin (paper)',
    source: t.mode === 'real' ? 'coin' : 'paper',
  };
}

// ── Entry context snapshot ─────────────────────────────────────────────────

export interface SnapshotDeps {
  pairs(chainId: string, address: string): Promise<TokenPair[]>;
  scan(chainId: string, address: string): { security?: unknown; code?: unknown } | undefined;
  regime?(): Promise<{ read: EntryContext['regime']; score: number } | undefined>;
  now?(): number;
}

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T | undefined> => Promise.race([p, new Promise<undefined>((r) => setTimeout(() => r(undefined), ms))]).catch(() => undefined);

/** Scores the token as the Coin tab does (pair data + cached deep scan) and adds the market regime. */
export async function snapshotContext(f: Pick<CoinFill, 'chainId' | 'address' | 'pairAddress'>, deps: SnapshotDeps): Promise<EntryContext | undefined> {
  const { safetyScore, momentumScore, socialScore, holdScore, ageDays } = await import('./scoring');
  const { pumpScore } = await import('./pumpModel');
  const { chainOf } = await import('./chains');
  const [pairs, reg] = await Promise.all([withTimeout(deps.pairs(f.chainId, f.address), 10_000), deps.regime ? withTimeout(deps.regime(), 10_000) : Promise.resolve(undefined)]);
  const list = pairs ?? [];
  const pair = list.find((p) => f.pairAddress && p.pairAddress.toLowerCase() === f.pairAddress.toLowerCase()) ?? [...list].sort((a, b) => b.liquidityUsd - a.liquidityUsd)[0];
  const now = deps.now?.() ?? Date.now();
  if (!pair) return reg ? { at: now, scanned: false, verdict: 'unknown', regime: reg.read, regimeScore: reg.score } : undefined;
  const sc = deps.scan(f.chainId, f.address) as { security?: Parameters<typeof safetyScore>[0]['sec']; code?: Parameters<typeof safetyScore>[0]['code'] } | undefined;
  const sec = sc?.security;
  const safety = safetyScore({ pair, sec, code: sc?.code, evm: !!chainOf(pair.chainId).evm });
  const momentum = momentumScore(pair);
  const hold = holdScore(pair, safety, socialScore(pair, now), sec, undefined, now);
  let pump: { score: number; band: string } | undefined;
  try {
    pump = pumpScore(pair, [], sec, safety.gates, now);
  } catch {
    pump = undefined;
  }
  const age = ageDays(pair, now);
  const r1 = (x: number) => Math.round(x * 10) / 10;
  return {
    at: now,
    scanned: !!sc,
    verdict: safety.verdict,
    safety: r1(safety.score),
    momentum: r1(momentum.score),
    hold: r1(hold.score),
    pump: pump ? r1(pump.score) : undefined,
    pumpBand: pump?.band,
    liquidityUsd: Math.round(pair.liquidityUsd),
    fdv: Math.round(pair.fdv || pair.mcap),
    mcap: Math.round(pair.mcap),
    ageDays: Number.isFinite(age) ? r1(age) : undefined,
    regime: reg?.read,
    regimeScore: reg?.score,
  };
}

// ── The journal ────────────────────────────────────────────────────────────

export interface KV {
  get(k: string): string | null;
  set(k: string, v: string): void;
  del?(k: string): void;
}
export const localKV = (): KV => ({
  get: (k) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k, v) => {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* quota */
    }
  },
  del: (k) => {
    try {
      localStorage.removeItem(k);
    } catch {
      /* unavailable */
    }
  },
});

export interface JournalOpts {
  kv?: KV;
  now?: () => number;
  /** Entry-context snapshot (undefined = none). */
  snapshot?: (f: CoinFill, s: Settings) => Promise<EntryContext | undefined>;
  /** Adds a closed trip to the main journal. */
  addToMain?: (e: MainEntry) => Promise<void>;
  commitMs?: number;
  onChange?: () => void;
}

export class CoinJournal {
  private data: JournalData;
  private readonly kv: KV;
  private readonly now: () => number;
  private timer?: ReturnType<typeof setTimeout>;
  private dirty = false;
  private readonly listeners = new Set<() => void>();
  private pushing = false;

  constructor(private readonly o: JournalOpts = {}) {
    this.kv = o.kv ?? localKV();
    this.now = o.now ?? Date.now;
    this.data = this.read();
    if (o.onChange) this.listeners.add(o.onChange);
  }

  private read(): JournalData {
    const main = parseData(this.kv.get(JOURNAL_KEY));
    const buf = this.kv.get(BUFFER_KEY);
    const d = buf ? mergeData(main, parseData(buf)) : main;
    this.dirty = !!buf;
    return d;
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  private emit(): void {
    for (const cb of this.listeners) {
      try {
        cb();
      } catch {
        /* a listener failed */
      }
    }
  }

  get settings(): Settings {
    return this.data.settings;
  }
  fills(): CoinFill[] {
    return this.data.fills;
  }
  trips(): RoundTrip[] {
    return buildTrips(this.data.fills, this.data.notes, this.now());
  }
  pushedIds(): ReadonlySet<string> {
    return new Set(this.data.pushed);
  }

  /** Buffers a change (unmirrored key) and schedules the mirrored commit; `now` commits immediately. */
  private save(commitNow: boolean): void {
    this.dirty = true;
    if (commitNow) {
      this.commit();
      return;
    }
    this.kv.set(BUFFER_KEY, JSON.stringify(this.data));
    if (!this.timer) this.timer = setTimeout(() => this.commit(), this.o.commitMs ?? COMMIT_MS);
  }
  /** Writes the mirrored key (only if something changed) and clears the buffer. */
  commit(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.dirty) return;
    const fresh = mergeData(parseData(this.kv.get(JOURNAL_KEY)), this.data);
    this.data = fresh;
    this.kv.set(JOURNAL_KEY, JSON.stringify(fresh));
    if (this.kv.del) this.kv.del(BUFFER_KEY);
    else this.kv.set(BUFFER_KEY, '');
    this.dirty = false;
  }
  /** Another tab / device changed the mirrored key: merge it in. */
  reload(): void {
    this.data = mergeData(this.read(), this.data);
    this.emit();
  }

  /** Stores a fill (deduped by id). Returns false for a duplicate / invalid detail. */
  record(raw: unknown): boolean {
    const f = parseFill(raw);
    if (!f || this.data.fills.some((x) => x.id === f.id)) return false;
    const opensTrip = f.side === 'buy' && !this.trips().some((t) => t.status === 'open' && t.key === posKeyOf(f));
    this.data.fills.push(f);
    this.data.fills.sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1));
    if (this.data.fills.length > MAX_FILLS) this.data.fills.splice(0, this.data.fills.length - MAX_FILLS);
    this.save(false);
    this.emit();
    if (opensTrip && !f.ctx && this.settings.snapshot && this.o.snapshot) void this.attachContext(f);
    void this.syncMain();
    return true;
  }

  private async attachContext(f: CoinFill): Promise<void> {
    const ctx = await this.o.snapshot?.(f, this.settings).catch(() => undefined);
    if (!ctx) return;
    const cur = this.data.fills.find((x) => x.id === f.id);
    if (!cur || cur.ctx) return;
    cur.ctx = ctx;
    this.save(false);
    this.emit();
  }

  /** Edits a trip's notes / tags / emotion / mistake / stop (commits now: user-paced). */
  editTrip(id: string, patch: Partial<Omit<TripNote, 'edited'>>): void {
    const cur = this.data.notes[id] ?? { notes: '', tags: [], edited: 0 };
    const next = parseNote({ ...cur, ...patch, edited: Math.max(this.now(), cur.edited + 1) });
    if (!next) return;
    this.data.notes[id] = next;
    this.save(true);
    this.emit();
  }

  /** Removes fills (e.g. a mistaken test fill). */
  deleteFills(ids: readonly string[]): number {
    const set = new Set(ids);
    const before = this.data.fills.length;
    this.data.fills = this.data.fills.filter((f) => !set.has(f.id));
    const n = before - this.data.fills.length;
    if (n) {
      // A deleted fill is gone from every copy only if the stored copies drop it too: write them directly.
      const stored = parseData(this.kv.get(JOURNAL_KEY));
      stored.fills = stored.fills.filter((f) => !set.has(f.id));
      this.kv.set(JOURNAL_KEY, JSON.stringify(mergeData(stored, this.data)));
      if (this.kv.del) this.kv.del(BUFFER_KEY);
      this.dirty = false;
      this.emit();
    }
    return n;
  }

  setSettings(patch: Partial<Omit<Settings, 'edited'>>): void {
    const s0 = this.data.settings;
    const next: Settings = { ...s0, ...patch, edited: Math.max(this.now(), s0.edited + 1) };
    if (patch.mainReal && !s0.mainReal) next.mainRealSince = this.now();
    if (patch.mainPaper && !s0.mainPaper) next.mainPaperSince = this.now();
    this.data.settings = next;
    this.save(true);
    this.emit();
  }

  /** Closed trips that the settings say belong in the main journal and are not there yet. */
  pendingMain(includeEarlier = false): RoundTrip[] {
    const st = this.settings;
    const pushed = new Set(this.data.pushed);
    return this.trips().filter((t) => {
      if (t.status !== 'closed' || t.unmatched || pushed.has(t.id)) return false;
      const on = t.mode === 'real' ? st.mainReal : st.mainPaper;
      const since = t.mode === 'real' ? st.mainRealSince : st.mainPaperSince;
      return on && (includeEarlier || (t.closedAt ?? 0) >= since);
    });
  }

  /** Adds pending closed trips to the main journal; returns how many were added. */
  async syncMain(includeEarlier = false): Promise<number> {
    if (!this.o.addToMain || this.pushing) return 0;
    this.pushing = true;
    let n = 0;
    try {
      for (const t of this.pendingMain(includeEarlier)) {
        try {
          await this.o.addToMain(toMainEntry(t));
          this.data.pushed.push(t.id);
          n++;
        } catch {
          break; // storage unavailable: retry at the next fill
        }
      }
      if (n) this.save(false);
    } finally {
      this.pushing = false;
    }
    return n;
  }
}

// ── Event helpers ──────────────────────────────────────────────────────────

/** Dispatches the shared trade event (same contract as the paper wallet / real-trading helpers). */
export function emitCoinTrade(detail: Omit<CoinFill, 'ctx'>, target: Pick<EventTarget, 'dispatchEvent'> | undefined = typeof document === 'undefined' ? undefined : document): void {
  target?.dispatchEvent(new CustomEvent(EVENT, { detail }));
}

/** Listens for trade events and records them. Returns the unsubscribe function. */
export function listen(j: CoinJournal, target: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> = document): () => void {
  const h = (e: Event) => {
    j.record((e as CustomEvent).detail);
  };
  target.addEventListener(EVENT, h);
  return () => target.removeEventListener(EVENT, h);
}
