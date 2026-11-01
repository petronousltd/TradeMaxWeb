import { Fill } from '../exec/paper';

/**
 * Trade journal + daily session reviews.
 * Creamer rule: a grade is about EXECUTION (did I follow the process?), not P&L. An A trade can lose and a C
 * trade can win; the stats below exist to show whether the A trades carry the edge and what mistakes cost.
 */

export type Grade = 'A' | 'B' | 'C';

/** Standard mistake tags; any other string is allowed too. */
export const COMMON_MISTAKES = ['early entry', 'chased', 'no confirmation', 'oversized', 'revenge', 'moved stop', 'early exit'] as const;

export interface JournalEntry {
  id: string;
  /** Entry time, ms. */
  ts: number;
  exitTs?: number;
  symbol: string;
  side: 'long' | 'short';
  qty: number;
  /** Average entry / exit price. */
  entry: number;
  exit: number;
  /** Money P&L (points × qty × pointValue). */
  pnl: number;
  /** R multiple for the whole trade. */
  r: number;
  tags: string[];
  grade: Grade;
  notes: string;
  mistakes: string[];
}

export interface SessionReview {
  /** Session day key, e.g. "2026-10-29". */
  date: string;
  /** Execution grade for the whole session (not P&L). */
  grade: Grade;
  notes: string;
  followedPlan?: boolean;
  /** Last edit, ms. */
  ts: number;
}

export interface JournalFilter {
  from?: number;
  to?: number;
  symbol?: string;
  side?: 'long' | 'short';
  tag?: string;
  grade?: Grade;
  mistake?: string;
  /** true = only trades with ≥ 1 mistake, false = only clean trades. */
  hasMistake?: boolean;
}

export interface GroupStats {
  count: number;
  wins: number;
  losses: number;
  /** wins / count (0 when empty). Break-even trades count as neither win nor loss. */
  winRate: number;
  /** Mean R per trade. */
  expectancyR: number;
  totalR: number;
  totalPnl: number;
}

/** Persistence backend. All methods may reject; the journal keeps its in-memory copy authoritative. */
export interface JournalStore {
  loadEntries(): Promise<JournalEntry[]>;
  saveEntry(e: JournalEntry): Promise<void>;
  deleteEntry(id: string): Promise<void>;
  loadReviews(): Promise<SessionReview[]>;
  saveReview(r: SessionReview): Promise<void>;
}

/** Non-persistent store (tests, or when IndexedDB is unavailable). */
export class MemoryJournalStore implements JournalStore {
  readonly entries = new Map<string, JournalEntry>();
  readonly reviews = new Map<string, SessionReview>();
  async loadEntries(): Promise<JournalEntry[]> {
    return [...this.entries.values()].map(clone);
  }
  async saveEntry(e: JournalEntry): Promise<void> {
    this.entries.set(e.id, clone(e));
  }
  async deleteEntry(id: string): Promise<void> {
    this.entries.delete(id);
  }
  async loadReviews(): Promise<SessionReview[]> {
    return [...this.reviews.values()].map(clone);
  }
  async saveReview(r: SessionReview): Promise<void> {
    this.reviews.set(r.date, clone(r));
  }
}

/** IndexedDB store: database `dbName`, object stores "entries" (key id) and "reviews" (key date). */
export class IndexedDbJournalStore implements JournalStore {
  private db?: Promise<IDBDatabase>;
  constructor(private readonly dbName = 'trademax-journal') {}

  private open(): Promise<IDBDatabase> {
    this.db ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(this.dbName, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('entries')) db.createObjectStore('entries', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('reviews')) db.createObjectStore('reviews', { keyPath: 'date' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return this.db;
  }

  private async tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> {
    const db = await this.open();
    return new Promise<T>((resolve, reject) => {
      const req = fn(db.transaction(store, mode).objectStore(store));
      req.onsuccess = () => resolve(req.result as T);
      req.onerror = () => reject(req.error);
    });
  }

  loadEntries(): Promise<JournalEntry[]> {
    return this.tx('entries', 'readonly', (s) => s.getAll());
  }
  async saveEntry(e: JournalEntry): Promise<void> {
    await this.tx('entries', 'readwrite', (s) => s.put(e));
  }
  async deleteEntry(id: string): Promise<void> {
    await this.tx('entries', 'readwrite', (s) => s.delete(id));
  }
  loadReviews(): Promise<SessionReview[]> {
    return this.tx('reviews', 'readonly', (s) => s.getAll());
  }
  async saveReview(r: SessionReview): Promise<void> {
    await this.tx('reviews', 'readwrite', (s) => s.put(r));
  }
}

/** IndexedDB when the environment has it, otherwise in-memory. */
export function createJournalStore(dbName?: string): JournalStore {
  try {
    if (typeof indexedDB !== 'undefined' && indexedDB) return new IndexedDbJournalStore(dbName);
  } catch {
    /* privacy mode etc. */
  }
  return new MemoryJournalStore();
}

export interface JournalOptions {
  /** Money per point per unit of qty (e.g. 2 for MNQ, 1 for crypto quoted in USD). Default 1. */
  pointValue?: number;
  /** Day key used for session reviews. Default: UTC date (YYYY-MM-DD). */
  dayKey?: (ts: number) => string;
  /** Called when a background save fails (the in-memory copy is still updated). */
  onError?: (err: unknown) => void;
}

export interface FillMeta {
  symbol?: string;
  tags?: string[];
  grade?: Grade;
  notes?: string;
  mistakes?: string[];
  /** Overrides the journal's pointValue for this trade. */
  pointValue?: number;
}

export interface MistakeCost {
  /** Trades with ≥ 1 mistake tag. */
  count: number;
  pnl: number;
  r: number;
  /** Per tag; a trade with two mistakes counts toward both. */
  byMistake: Record<string, { count: number; pnl: number; r: number }>;
}

/** Trade journal over a JournalStore. Use `TradeJournal.open()` to load persisted data first. */
export class TradeJournal {
  private readonly entries = new Map<string, JournalEntry>();
  private readonly reviewsByDate = new Map<string, SessionReview>();
  private seq = 0;

  constructor(
    private readonly store: JournalStore = new MemoryJournalStore(),
    private readonly opts: JournalOptions = {},
  ) {}

  /** Creates a journal and loads everything already in the store. */
  static async open(store: JournalStore = createJournalStore(), opts: JournalOptions = {}): Promise<TradeJournal> {
    const j = new TradeJournal(store, opts);
    try {
      for (const e of await store.loadEntries()) j.entries.set(e.id, e);
      for (const r of await store.loadReviews()) j.reviewsByDate.set(r.date, r);
    } catch (err) {
      opts.onError?.(err);
    }
    return j;
  }

  /**
   * Builds an entry from broker fills: one 'entry' fill plus one or more exit fills (partial exits allowed,
   * e.g. from BracketPaperBroker). exit price = qty-weighted average; pnl = Σ points × pointValue;
   * r = qty-weighted mean of the fills' R.
   */
  async addFromFills(entryFill: Fill, exits: Fill | Fill[], meta: FillMeta = {}): Promise<JournalEntry> {
    const xs = Array.isArray(exits) ? exits : [exits];
    if (entryFill.kind !== 'entry') throw new Error('first fill must be an entry fill');
    if (xs.length === 0) throw new Error('need at least one exit fill');
    const dir = entryFill.side === 'long' ? 1 : -1;
    let qty = 0;
    let notional = 0;
    let points = 0;
    let rq = 0;
    for (const x of xs) {
      qty += x.qty;
      notional += x.price * x.qty;
      points += x.points ?? (x.price - entryFill.price) * dir * x.qty;
      rq += (x.r ?? 0) * x.qty;
    }
    const pv = meta.pointValue ?? this.opts.pointValue ?? 1;
    return this.add({
      ts: entryFill.ts,
      exitTs: Math.max(...xs.map((x) => x.ts)),
      symbol: meta.symbol ?? '',
      side: entryFill.side,
      qty,
      entry: entryFill.price,
      exit: round(notional / qty),
      pnl: round(points * pv),
      r: round(rq / qty),
      tags: meta.tags ?? [],
      grade: meta.grade ?? 'B',
      notes: meta.notes ?? '',
      mistakes: meta.mistakes ?? [],
    });
  }

  /** Adds a manual entry (id generated when missing). */
  async add(e: Omit<JournalEntry, 'id'> & { id?: string }): Promise<JournalEntry> {
    const entry: JournalEntry = { ...e, id: e.id ?? `${e.ts.toString(36)}-${(this.seq++).toString(36)}-${Math.random().toString(36).slice(2, 7)}` };
    this.entries.set(entry.id, entry);
    await this.persist(() => this.store.saveEntry(entry));
    return entry;
  }

  /** Patches an entry (id cannot change). Returns undefined if not found. */
  async update(id: string, patch: Partial<Omit<JournalEntry, 'id'>>): Promise<JournalEntry | undefined> {
    const cur = this.entries.get(id);
    if (!cur) return undefined;
    const next = { ...cur, ...patch, id };
    this.entries.set(id, next);
    await this.persist(() => this.store.saveEntry(next));
    return next;
  }

  async remove(id: string): Promise<boolean> {
    const had = this.entries.delete(id);
    if (had) await this.persist(() => this.store.deleteEntry(id));
    return had;
  }

  get(id: string): JournalEntry | undefined {
    return this.entries.get(id);
  }

  /** Entries matching the filter, oldest first. */
  list(f: JournalFilter = {}): JournalEntry[] {
    return [...this.entries.values()]
      .filter(
        (e) =>
          (f.from === undefined || e.ts >= f.from) &&
          (f.to === undefined || e.ts <= f.to) &&
          (f.symbol === undefined || e.symbol === f.symbol) &&
          (f.side === undefined || e.side === f.side) &&
          (f.tag === undefined || e.tags.includes(f.tag)) &&
          (f.grade === undefined || e.grade === f.grade) &&
          (f.mistake === undefined || e.mistakes.includes(f.mistake)) &&
          (f.hasMistake === undefined || e.mistakes.length > 0 === f.hasMistake),
      )
      .sort((a, b) => a.ts - b.ts);
  }

  /** Overall stats for the filtered entries. */
  summary(f: JournalFilter = {}): GroupStats {
    return groupStats(this.list(f));
  }

  /**
   * Stats grouped by tag / grade / mistake / symbol / side. Multi-valued keys (tags, mistakes): a trade counts
   * in every group it belongs to; trades with none fall under "(none)".
   */
  stats(by: 'tag' | 'grade' | 'mistake' | 'symbol' | 'side', f: JournalFilter = {}): Record<string, GroupStats> {
    const groups = new Map<string, JournalEntry[]>();
    const put = (k: string, e: JournalEntry) => {
      const g = groups.get(k);
      if (g) g.push(e);
      else groups.set(k, [e]);
    };
    for (const e of this.list(f)) {
      if (by === 'tag' || by === 'mistake') {
        const keys = by === 'tag' ? e.tags : e.mistakes;
        if (keys.length === 0) put('(none)', e);
        for (const k of new Set(keys)) put(k, e);
      } else put(String(e[by]), e);
    }
    const out: Record<string, GroupStats> = {};
    for (const [k, es] of groups) out[k] = groupStats(es);
    return out;
  }

  /** P&L and R of all trades carrying any mistake tag, plus a per-mistake breakdown. */
  costOfMistakes(f: JournalFilter = {}): MistakeCost {
    const out: MistakeCost = { count: 0, pnl: 0, r: 0, byMistake: {} };
    for (const e of this.list({ ...f, hasMistake: true })) {
      out.count++;
      out.pnl += e.pnl;
      out.r += e.r;
      for (const m of new Set(e.mistakes)) {
        const b = (out.byMistake[m] ??= { count: 0, pnl: 0, r: 0 });
        b.count++;
        b.pnl = round(b.pnl + e.pnl);
        b.r = round(b.r + e.r);
      }
    }
    out.pnl = round(out.pnl);
    out.r = round(out.r);
    return out;
  }

  /** CSV with header; tags/mistakes joined by "|", ISO timestamps. */
  exportCsv(f: JournalFilter = {}): string {
    const cols = ['id', 'time', 'exitTime', 'symbol', 'side', 'qty', 'entry', 'exit', 'pnl', 'r', 'grade', 'tags', 'mistakes', 'notes'];
    const rows = this.list(f).map((e) =>
      [
        e.id,
        new Date(e.ts).toISOString(),
        e.exitTs !== undefined ? new Date(e.exitTs).toISOString() : '',
        e.symbol,
        e.side,
        e.qty,
        e.entry,
        e.exit,
        e.pnl,
        e.r,
        e.grade,
        e.tags.join('|'),
        e.mistakes.join('|'),
        e.notes,
      ]
        .map(csvCell)
        .join(','),
    );
    return [cols.join(','), ...rows].join('\n') + '\n';
  }

  /** Session day key for a timestamp (see JournalOptions.dayKey). */
  dayKey(ts: number): string {
    return this.opts.dayKey ? this.opts.dayKey(ts) : new Date(ts).toISOString().slice(0, 10);
  }

  /** Creates or replaces the review for `date` (grade the execution, not the P&L). */
  async reviewSession(date: string, grade: Grade, notes = '', followedPlan?: boolean, now = Date.now()): Promise<SessionReview> {
    const r: SessionReview = { date, grade, notes, followedPlan, ts: now };
    this.reviewsByDate.set(date, r);
    await this.persist(() => this.store.saveReview(r));
    return r;
  }

  review(date: string): SessionReview | undefined {
    return this.reviewsByDate.get(date);
  }

  /** All reviews, oldest date first. */
  reviews(): SessionReview[] {
    return [...this.reviewsByDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  }

  /** The session's trades and their stats, for the review screen. */
  sessionSummary(date: string): { trades: JournalEntry[]; stats: GroupStats; review?: SessionReview } {
    const trades = this.list().filter((e) => this.dayKey(e.ts) === date);
    return { trades, stats: groupStats(trades), review: this.reviewsByDate.get(date) };
  }

  private async persist(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.opts.onError?.(err);
    }
  }
}

/** count / win rate / expectancy (mean R) / total P&L for a set of entries. */
export function groupStats(es: JournalEntry[]): GroupStats {
  let wins = 0;
  let losses = 0;
  let totalR = 0;
  let totalPnl = 0;
  for (const e of es) {
    if (e.pnl > 0) wins++;
    else if (e.pnl < 0) losses++;
    totalR += e.r;
    totalPnl += e.pnl;
  }
  const n = es.length;
  return {
    count: n,
    wins,
    losses,
    winRate: n ? wins / n : 0,
    expectancyR: n ? round(totalR / n) : 0,
    totalR: round(totalR),
    totalPnl: round(totalPnl),
  };
}

/** Quotes when needed; text starting with = + - @ is prefixed with ' so spreadsheets don't run it as a formula. */
function csvCell(v: string | number): string {
  let s = String(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function round(x: number): number {
  return Number(x.toFixed(10));
}

function clone<T>(x: T): T {
  return JSON.parse(JSON.stringify(x)) as T;
}
