/**
 * Auto-trade engine driven by the Report Optimizer. PAPER by default; live orders only when the user arms it here AND
 * the Trade panel routes the 'autotrade' source live (see src/exec/routing.ts AUTO_SOURCES).
 *
 *  - Re-optimise every 24 h at 00:00 UTC (and on demand): download the last `lookbackDays` of the chosen feeds /
 *    markets / timeframe, run every Report strategy, build the candidate pool and pick with EXACTLY the auto-pilot rule
 *    (autoPilotPoolSteps + autoPilotPick in ./optimizer — the simulation and this engine share them). A run missed
 *    while the app was closed or the PC asleep is recorded as missed; only today's pick is made, nothing is back-filled.
 *  - Through the day: on each new closed bar, re-run the pick's engines (primary, and its secondary through
 *    combineTrades) on the latest bars and turn each NEW entry — one that filled on the latest closed bar, never an
 *    older one — into an order. Paper fills at the live price (the latest close), with the strategy's stop and target;
 *    exits at the stop / target when a later bar trades through it (stop first when a bar hits both), or at the live
 *    price when the strategy's own engine closes the trade (time stop, secondary exit …).
 *  - Risk: $ risk per trade from the Report account (fixed $ or % of equity), max open trades, a daily loss stop
 *    (until the next 00:00 UTC), a max drawdown stop and a kill switch (both until the user resumes), and an option to
 *    go flat when the daily pick changes.
 * State (settings, positions, trade log, pick history, equity) is persisted; the live arm never is.
 */
import { combineTrades } from './combine';
import type { BtTrade } from './metrics';
import { ApPick, ApRank, autoPilotPick, autoPilotPoolSteps, OptCandidate, OptInput } from './optimizer';
import type { BiasState } from './strategies';

export const DAY = 86_400_000;
export const AT_KEY = 'trademax.autotrade.v1';
/** Delay after a bar closes before it is polled (the venue needs a moment to publish it). */
const POLL_DELAY = 5_000;

export interface AtSettings {
  /** Universe (snapshot of the Report tab when the engine was started). */
  feeds: string[];
  markets: string;
  list: string;
  group: string;
  tf: number;
  /** Confirmation window of the combinations (hours). */
  comboH: number;
  /** Pick rule (same meaning as the Auto-pilot simulation). */
  lookbackDays: number;
  minTrades: number;
  ddShare: number;
  rank: ApRank;
  stick: number;
  recentDays: number;
  minNetR: number;
  /** Re-pick every this many days and hold the pick in between (1 = daily, 7 = weekly, 30 = monthly). */
  holdDays: number;
  /** Stay flat unless the pick's lower confidence bound is above 0; it must be up in each of `consistency` parts. */
  edgeGate: boolean;
  consistency: number;
  /** Account: start balance, $ or % risk per trade, costs per closed trade ($). */
  balance: number;
  sizing: 'fixed' | 'percent';
  risk: number;
  cost: number;
  /** Risk controls. */
  maxOpen: number;
  dailyLossPct: number;
  maxDdPct: number;
  flatOnPickChange: boolean;
}
export const AT_DEFAULTS: AtSettings = {
  feeds: ['deriv'],
  markets: 'top10',
  list: '',
  group: '',
  tf: 15 * 60_000,
  comboH: 4,
  lookbackDays: 14,
  minTrades: 6,
  ddShare: 1 / 3,
  rank: 'net',
  stick: 0,
  recentDays: 0,
  minNetR: 0,
  holdDays: 1,
  edgeGate: false,
  consistency: 0,
  balance: 10_000,
  sizing: 'percent',
  risk: 0.5,
  cost: 0,
  maxOpen: 3,
  dailyLossPct: 3,
  maxDdPct: 10,
  flatOnPickChange: true,
};

export interface AtPosition {
  id: string;
  kind: string;
  venue: string;
  symbol: string;
  dir: 1 | -1;
  /** Paper fill (live price at detection). */
  entry: number;
  sl: number;
  tp?: number;
  /** The strategy's own entry price and fill bar (matches the engine's trade on later polls). */
  sigEntry: number;
  sigT: number;
  riskUsd: number;
  openedAt: number;
  /** Last bar already checked for stop / target, and the last price seen. */
  lastBarT: number;
  last: number;
  /** Candidate key the entry came from. */
  cand: string;
  /** The order also went to the live broker; else liveNote says why not (paper only). */
  live?: boolean;
  liveNote?: string;
}
export interface AtClosed extends AtPosition {
  exit: number;
  closedAt: number;
  r: number;
  pnl: number;
  why: string;
}
export interface AtPickRec {
  day: number;
  /** When the run happened (late = a missed 00:00 caught up). */
  at: number;
  cand?: OptCandidate;
  isN: number;
  isSumR: number;
  isMaxDdR: number;
  eligible: number;
  tested: number;
  markets: number;
  /** 'missed' = no run that day (app closed / asleep); 'error' = the run failed; 'manual' = on demand. */
  kind: 'scheduled' | 'late' | 'manual' | 'missed' | 'error';
  note?: string;
  /** Held from the pick made on this day (re-pick every holdDays); undefined = picked on `day`. */
  heldFrom?: number;
}
export interface AtState {
  v: 1;
  /** Paper engine running (persisted: it resumes after a restart). */
  enabled: boolean;
  settings: AtSettings;
  /** Realised balance and its peak (with open P&L: see equityNow). */
  balance: number;
  peak: number;
  dayStart: { day: number; equity: number };
  positions: AtPosition[];
  closed: AtClosed[];
  picks: AtPickRec[];
  /** The pick in force (undefined = flat for the day). */
  pick?: AtPickRec;
  /** 00:00 UTC of the last day a pick was made for (0 = never). */
  lastRunDay: number;
  /** Per market (venue|symbol): the newest bar already scanned for entries. */
  seen: Record<string, number>;
  halted?: { reason: string; until?: number; at: number };
  log: Array<{ ts: number; text: string }>;
}

export const dayOf = (t: number): number => Math.floor(t / DAY) * DAY;
/** The next scheduled re-optimisation: the first 00:00 UTC strictly after `now`. */
export const nextRunAt = (now: number): number => dayOf(now) + DAY;
/** Day the engine must pick for now (today 00:00 UTC) when it has not yet, else undefined. */
export function runDue(lastRunDay: number, now: number): number | undefined {
  const today = dayOf(now);
  return lastRunDay < today ? today : undefined;
}
/** Days whose 00:00 run never happened (between the last run and today, both excluded). Capped at 60. */
export function missedDays(lastRunDay: number, now: number): number[] {
  if (!lastRunDay) return [];
  const out: number[] = [];
  for (let d = lastRunDay + DAY; d < dayOf(now) && out.length < 60; d += DAY) out.push(d);
  return out;
}
/** When the next bar of `tf` has closed and had POLL_DELAY to publish. */
export const nextPollAt = (now: number, tf: number): number => Math.floor(now / tf) * tf + tf + POLL_DELAY;

export function newState(s: Partial<AtSettings> = {}): AtState {
  const settings = { ...AT_DEFAULTS, ...s };
  return { v: 1, enabled: false, settings, balance: settings.balance, peak: settings.balance, dayStart: { day: 0, equity: settings.balance }, positions: [], closed: [], picks: [], lastRunDay: 0, seen: {}, log: [] };
}
export function loadState(raw: string | null | undefined): AtState {
  try {
    const x = JSON.parse(raw ?? '') as AtState;
    if (x && x.v === 1 && x.settings) return { ...newState(x.settings), ...x, settings: { ...AT_DEFAULTS, ...x.settings } };
  } catch {
    /* fresh */
  }
  return newState();
}

const mktOf = (t: { venue: string; symbol: string }) => `${t.venue}|${t.symbol}`;

/**
 * Entries on the latest closed bar of their market that were not scanned before. A market seen for the first time
 * (just started / just re-picked) only records its latest bar: nothing is back-filled.
 */
export function freshEntries(trades: readonly BtTrade[], seen: Readonly<Record<string, number>>, latest: ReadonlyMap<string, number>): BtTrade[] {
  const out: BtTrade[] = [];
  for (const t of trades) {
    if (t.pending) continue;
    const m = mktOf(t);
    const last = latest.get(m);
    const s = seen[m];
    if (last === undefined || s === undefined) continue;
    if (t.tFill > s && t.tFill >= last) out.push(t);
  }
  return out.sort((a, b) => a.tFill - b.tFill);
}

/** The pick's trades from engine output: the primary alone, or primary × secondary through combineTrades. */
export function pickTrades(c: OptCandidate, trades: readonly BtTrade[], windowMs: number, states: Record<string, Record<string, BiasState>> = {}): BtTrade[] {
  if (c.mode === 'portfolio' || !c.secondaries.length) return trades.filter((t) => t.strategy === c.primary).sort((a, b) => a.tFill - b.tFill);
  const st: Record<string, Record<string, BiasState>> = {};
  for (const s of c.secondaries) if (states[s]) st[s] = states[s];
  return combineTrades(
    trades.filter((t) => t.strategy === c.primary || c.secondaries.includes(t.strategy ?? '')),
    { primary: c.primary, secondaries: c.secondaries, mode: c.mode, agree: c.agree, windowMs, states: st },
  );
}

/** Candidate back from its key (primary|secondaries|mode|agree, see candKey). */
export function candOf(key: string): OptCandidate {
  const [primary, secs, mode, agree] = key.split('|');
  return { key, primary, secondaries: secs ? secs.split('+').filter(Boolean) : [], mode: (mode as OptCandidate['mode']) || 'portfolio', agree: (agree as OptCandidate['agree']) || 'all' };
}

// ── Paper book + risk ─────────────────────────────────────────────────────────

export const riskUsdOf = (s: AtSettings, equity: number): number => (s.sizing === 'percent' ? (equity * s.risk) / 100 : s.risk);
export const openPnl = (p: AtPosition): number => {
  const risk = Math.abs(p.entry - p.sl);
  return risk > 0 ? (((p.last - p.entry) * p.dir) / risk) * p.riskUsd : 0;
};
export const equityNow = (st: AtState): number => st.balance + st.positions.reduce((a, p) => a + openPnl(p), 0);
export const todayPnl = (st: AtState): number => equityNow(st) - st.dayStart.equity;

let seq = 0;
const pid = (now: number) => `AT${(now % 1e10).toString(36)}${(seq = (seq + 1) % 1e5).toString(36)}`;

function log(st: AtState, ts: number, text: string): void {
  st.log.push({ ts, text });
  if (st.log.length > 300) st.log.splice(0, st.log.length - 300);
}

/** Paper entry at the live price. Returns the position or why it was not taken. */
export function paperOpen(st: AtState, t: BtTrade, kind: string, px: number, now: number, cand: string): AtPosition | string {
  const s = st.settings;
  if (st.halted) return `halted: ${st.halted.reason}`;
  if (s.maxOpen > 0 && st.positions.length >= s.maxOpen) return `max open trades (${s.maxOpen}) reached`;
  if (st.positions.some((p) => p.venue === t.venue && p.symbol === t.symbol && p.sigT === t.tFill && p.dir === t.dir)) return 'already open';
  if (!(Number.isFinite(px) && px > 0)) return 'no live price';
  if ((px - t.sl) * t.dir <= 0) return 'price already through the stop';
  if (t.tp !== undefined && (t.tp - px) * t.dir <= 0) return 'price already through the target';
  const riskUsd = riskUsdOf(s, equityNow(st));
  if (!(riskUsd > 0)) return 'risk per trade is 0';
  const p: AtPosition = { id: pid(now), kind, venue: t.venue, symbol: t.symbol, dir: t.dir, entry: px, sl: t.sl, tp: t.tp, sigEntry: t.entry, sigT: t.tFill, riskUsd, openedAt: now, lastBarT: t.tFill, last: px, cand };
  st.positions.push(p);
  log(st, now, `OPEN ${t.dir > 0 ? 'long' : 'short'} ${t.symbol} @ ${px} SL ${t.sl}${t.tp !== undefined ? ` TP ${t.tp}` : ''} · risk $${riskUsd.toFixed(2)}`);
  return p;
}

export function paperClose(st: AtState, p: AtPosition, px: number, now: number, why: string): AtClosed {
  const risk = Math.abs(p.entry - p.sl);
  const r = risk > 0 ? ((px - p.entry) * p.dir) / risk : 0;
  const pnl = r * p.riskUsd - st.settings.cost;
  st.positions = st.positions.filter((x) => x !== p);
  st.balance += pnl;
  const c: AtClosed = { ...p, last: px, exit: px, closedAt: now, r, pnl, why };
  st.closed.push(c);
  if (st.closed.length > 1000) st.closed.splice(0, st.closed.length - 1000);
  log(st, now, `CLOSE ${p.symbol} @ ${px} (${why}) ${r >= 0 ? '+' : ''}${r.toFixed(2)}R $${pnl.toFixed(2)}`);
  return c;
}

/**
 * Stop / target on bars after the fill bar (stop first when one bar touches both); marks the last close. A bar that
 * gaps through the stop fills at its open (worse than the stop), not at the stop.
 */
export function paperMark(st: AtState, venue: string, symbol: string, bars: ReadonlyArray<{ t: number; o: number; h: number; l: number; c: number }>, now: number): AtClosed[] {
  const out: AtClosed[] = [];
  for (const p of st.positions.filter((x) => x.venue === venue && x.symbol === symbol)) {
    for (const b of bars) {
      if (b.t <= p.lastBarT) continue;
      p.lastBarT = b.t;
      const hitSl = p.dir > 0 ? b.l <= p.sl : b.h >= p.sl;
      const hitTp = p.tp !== undefined && (p.dir > 0 ? b.h >= p.tp : b.l <= p.tp);
      if (hitSl) {
        const gap = (b.o - p.sl) * p.dir < 0;
        out.push(paperClose(st, p, gap ? b.o : p.sl, now, gap ? 'stop (gap)' : 'stop'));
        break;
      }
      if (hitTp) {
        out.push(paperClose(st, p, p.tp!, now, 'target'));
        break;
      }
      p.last = b.c;
    }
  }
  return out;
}

export function flattenAll(st: AtState, now: number, why: string): AtClosed[] {
  return [...st.positions].map((p) => paperClose(st, p, p.last, now, why));
}

/**
 * Risk stops on the marked equity (realised + open). A new UTC day resets the day's start equity and lifts a
 * daily-loss halt. Flattens and returns the reason when it halts now.
 */
export function checkRisk(st: AtState, now: number): string | undefined {
  const s = st.settings;
  const today = dayOf(now);
  if (st.dayStart.day !== today) st.dayStart = { day: today, equity: equityNow(st) };
  if (st.halted?.until !== undefined && now >= st.halted.until) {
    log(st, now, `resumed after ${st.halted.reason}`);
    st.halted = undefined;
  }
  if (st.halted) return undefined;
  const eq = equityNow(st);
  st.peak = Math.max(st.peak, eq);
  let why: string | undefined;
  let until: number | undefined;
  if (s.dailyLossPct > 0 && st.dayStart.equity > 0 && ((eq - st.dayStart.equity) / st.dayStart.equity) * 100 <= -s.dailyLossPct) {
    why = `daily loss stop (−${s.dailyLossPct} % today)`;
    until = today + DAY;
  } else if (s.maxDdPct > 0 && st.peak > 0 && ((st.peak - eq) / st.peak) * 100 >= s.maxDdPct) why = `max drawdown stop (−${s.maxDdPct} % from the peak)`;
  if (!why) return undefined;
  flattenAll(st, now, why);
  st.halted = { reason: why, until, at: now };
  log(st, now, `HALT: ${why}${until ? ' until 00:00 UTC' : ' until you resume'}`);
  return why;
}

// ── Controller ───────────────────────────────────────────────────────────────

/** Engine output for one download of the universe. */
export interface AtCollected {
  /** Every strategy trade (open ones included), strategy set. */
  trades: BtTrade[];
  /** Secondary-only signals. */
  signals: BtTrade[];
  states: Record<string, Record<string, BiasState>>;
  /** venue|symbol → closed bars (oldest first) and the feed kind. */
  bars: Map<string, { kind: string; bars: Array<{ t: number; o: number; h: number; l: number; c: number }> }>;
  primaries: string[];
  secondaries: string[];
  markets: number;
  notes: string[];
}
export interface AtOrder {
  kind: string;
  venue: string;
  symbol: string;
  side: 'long' | 'short';
  price: number;
  stop: number;
  target?: number;
  riskUsd: number;
  tag: string;
}
export interface AtLive {
  /** Send through the app's existing order path; undefined = sent live, else why not (the trade stays paper). */
  enter(o: AtOrder): string | undefined;
  flatten(kind: string, symbol: string, why: string): void;
  kill(why: string): void;
  /** One line on what live routing would do right now. */
  status(): string;
}
export interface AtDeps {
  now(): number;
  get(k: string): string | null;
  set(k: string, v: string): void;
  /** Download [from, to) (+ the engines' warm-up) and run `strategies` (undefined = every strategy). */
  collect(s: AtSettings, from: number, to: number, strategies: string[] | undefined, signal: AbortSignal): Promise<AtCollected>;
  live?: AtLive;
  onChange?(): void;
}

export class AutoTrader {
  st: AtState;
  /** Live routing armed (never persisted: every app start is paper). */
  armed = false;
  busy = '';
  nextPoll = 0;
  private ac?: AbortController;

  constructor(private readonly d: AtDeps) {
    this.st = loadState(d.get(AT_KEY));
  }
  save(): void {
    try {
      this.d.set(AT_KEY, JSON.stringify(this.st));
    } catch {
      /* storage full: the engine keeps running in memory */
    }
    this.d.onChange?.();
  }
  private note(text: string): void {
    log(this.st, this.d.now(), text);
  }

  /** Start (or restart) the paper engine; `reset` clears the account, positions and history. */
  start(s: Partial<AtSettings>, reset = false): void {
    if (reset) this.st = newState(s);
    else this.st.settings = { ...this.st.settings, ...s };
    this.st.enabled = true;
    this.nextPoll = 0;
    this.note('paper engine started');
    this.save();
  }
  stop(): void {
    this.st.enabled = false;
    this.ac?.abort();
    this.disarm('engine stopped');
    this.note('engine stopped (open paper positions kept)');
    this.save();
  }
  arm(on: boolean): string | undefined {
    if (on && !this.d.live) return 'no live order path available';
    if (on && this.st.halted) return `halted: ${this.st.halted.reason}`;
    if (on && !this.st.enabled) return 'start the engine first';
    this.armed = on;
    this.note(on ? `LIVE ARMED — ${this.d.live!.status()}` : 'live disarmed → paper only');
    this.save();
    return undefined;
  }
  private disarm(why: string): void {
    if (!this.armed) return;
    this.armed = false;
    this.note(`live disarmed (${why})`);
  }
  /** Kill switch: flatten everything (paper and live), disarm, halt until resumed. */
  kill(): void {
    const now = this.d.now();
    this.ac?.abort();
    if (this.armed) this.d.live?.kill('auto-trade kill switch');
    this.disarm('kill switch');
    flattenAll(this.st, now, 'kill switch');
    this.st.halted = { reason: 'kill switch', at: now };
    this.note('KILL SWITCH: flat, halted until you resume');
    this.save();
  }
  resume(): void {
    if (!this.st.halted) return;
    this.note(`resumed by you after ${this.st.halted.reason}`);
    this.st.halted = undefined;
    // The drawdown stop measures from here on.
    this.st.peak = equityNow(this.st);
    this.save();
  }
  /** Close every position at its last price (live ones on the broker too). */
  private flatten(why: string): void {
    const now = this.d.now();
    for (const p of [...this.st.positions]) {
      if (p.live && this.armed) this.d.live?.flatten(p.kind, p.symbol, why);
      paperClose(this.st, p, p.last, now, why);
    }
  }
  /** Risk check; on a halt also flattens live positions and disarms. */
  private risk(now: number): void {
    const live = this.st.positions.filter((p) => p.live);
    const why = checkRisk(this.st, now);
    if (!why) return;
    if (this.armed) for (const p of live) this.d.live?.flatten(p.kind, p.symbol, why);
    this.disarm(why);
  }

  /** Called every few seconds: the daily re-optimisation when due, else a poll after each bar close. */
  async tick(): Promise<void> {
    if (!this.st.enabled || this.busy) return;
    const now = this.d.now();
    this.risk(now);
    const due = runDue(this.st.lastRunDay, now);
    if (due !== undefined && now >= this.nextPoll) return this.reoptimize(due, now - due > 10 * 60_000 ? 'late' : 'scheduled');
    if (due === undefined && now >= this.nextPoll) await this.poll();
  }

  /** Pick for `day` (default today) from the look-back before it. */
  async reoptimize(day = dayOf(this.d.now()), kind: AtPickRec['kind'] = 'manual'): Promise<void> {
    if (this.busy) return;
    const s = this.st.settings;
    const now = this.d.now();
    for (const m of missedDays(this.st.lastRunDay, now))
      if (!this.st.picks.some((p) => p.day === m)) this.st.picks.push({ day: m, at: now, isN: 0, isSumR: 0, isMaxDdR: 0, eligible: 0, tested: 0, markets: 0, kind: 'missed', note: 'no run at 00:00 UTC (app closed or PC asleep) — not back-filled' });
    // Re-pick every holdDays: a scheduled run inside the hold keeps the pick (no search); 🔁 always re-picks.
    const cur = this.st.pick;
    const hold = Math.max(1, Math.round(s.holdDays ?? 1));
    if (hold > 1 && kind !== 'manual' && cur?.cand && day - (cur.heldFrom ?? cur.day) < hold * DAY) {
      const rec: AtPickRec = { ...cur, day, at: now, kind, heldFrom: cur.heldFrom ?? cur.day, note: `held — re-pick every ${hold} days` };
      this.st.pick = rec;
      this.st.lastRunDay = Math.max(this.st.lastRunDay, day);
      this.st.picks.push(rec);
      if (this.st.picks.length > 400) this.st.picks.splice(0, this.st.picks.length - 400);
      this.nextPoll = 0;
      this.note(`pick held for ${new Date(day).toISOString().slice(0, 10)}: ${cur.cand.key} (re-pick every ${hold} days)`);
      this.save();
      return;
    }
    this.busy = 'downloading';
    const ac = new AbortController();
    this.ac = ac;
    this.d.onChange?.();
    const from = day - s.lookbackDays * DAY;
    let rec: AtPickRec;
    try {
      const c = await this.d.collect(s, from, now, undefined, ac.signal);
      this.busy = 'searching';
      this.d.onChange?.();
      const inp: OptInput = { trades: c.trades.filter((t) => !t.open), signals: c.signals, states: c.states, primaries: c.primaries, secondaries: c.secondaries, from, to: day, windowMs: s.comboH * 3_600_000 };
      const g = autoPilotPoolSteps(inp);
      let x = g.next();
      while (!x.done) {
        if (ac.signal.aborted) throw new DOMException('stopped', 'AbortError');
        await new Promise((r) => setTimeout(r, 0));
        x = g.next();
      }
      const pool = x.value;
      // Yesterday's pick (stickiness), as the simulation passes the previous day's.
      const prevKey = [...this.st.picks].reverse().find((r) => r.day < day && (r.kind !== 'missed' && r.kind !== 'error'))?.cand?.key;
      const p: ApPick = autoPilotPick(pool, day, { lookbackDays: s.lookbackDays, minTrades: s.minTrades, ddShare: s.ddShare, rank: s.rank, stick: s.stick, recentDays: s.recentDays, minNetR: s.minNetR, holdDays: s.holdDays, edgeGate: s.edgeGate, consistency: s.consistency }, prevKey);
      rec = { day, at: now, cand: p.cand, isN: p.isN, isSumR: p.isSumR, isMaxDdR: p.isMaxDdR, eligible: p.eligible, tested: pool.length, markets: c.markets, kind, note: c.notes.slice(0, 3).join(' · ') || undefined };
    } catch (e) {
      this.busy = '';
      if ((e as Error)?.name === 'AbortError') {
        this.note('re-optimisation stopped');
        this.save();
        return;
      }
      rec = { day, at: now, isN: 0, isSumR: 0, isMaxDdR: 0, eligible: 0, tested: 0, markets: 0, kind: 'error', note: String((e as Error)?.message ?? e).slice(0, 160) };
    }
    this.busy = '';
    const prev = this.st.pick?.cand?.key;
    if (rec.kind === 'error') {
      // An unknown pick means flat; it retries in 15 minutes.
      this.st.pick = undefined;
      this.nextPoll = now + 15 * 60_000;
      this.note(`re-optimisation failed: ${rec.note}`);
    } else {
      this.st.pick = rec;
      this.st.lastRunDay = Math.max(this.st.lastRunDay, day);
      this.nextPoll = 0;
      this.note(rec.cand ? `pick for ${new Date(day).toISOString().slice(0, 10)}: ${rec.cand.key} (net ${rec.isSumR.toFixed(1)}R, max DD ${rec.isMaxDdR.toFixed(1)}R, ${rec.isN} trades; ${rec.eligible} qualified)` : 'no candidate qualified — flat today');
    }
    this.st.picks.push(rec);
    if (this.st.picks.length > 400) this.st.picks.splice(0, this.st.picks.length - 400);
    if (s.flatOnPickChange && this.st.positions.length && prev !== this.st.pick?.cand?.key) this.flatten('pick changed');
    // A new pick starts clean: entries count only from the next closed bar on.
    this.st.seen = {};
    this.save();
  }

  /** Scan the latest closed bars: mark positions, mirror the engines' exits, open new entries. */
  async poll(): Promise<void> {
    if (this.busy) return;
    const s = this.st.settings;
    const now = this.d.now();
    this.nextPoll = nextPollAt(now, s.tf);
    const c = this.st.pick?.cand;
    const want = new Set<string>();
    if (c) [c.primary, ...c.secondaries].forEach((x) => want.add(x));
    for (const p of this.st.positions) candOf(p.cand).secondaries.concat(candOf(p.cand).primary).forEach((x) => want.add(x));
    if (!want.size) return;
    this.busy = 'polling';
    const ac = new AbortController();
    this.ac = ac;
    try {
      const col = await this.d.collect(s, now - 2 * DAY, now, [...want], ac.signal);
      const all = [...col.trades, ...col.signals];
      const latest = new Map<string, number>();
      for (const [m, b] of col.bars) {
        const last = b.bars.at(-1);
        if (!last) continue;
        latest.set(m, last.t);
        const i = m.indexOf('|');
        for (const x of paperMark(this.st, m.slice(0, i), m.slice(i + 1), b.bars, now)) if (x.live && this.armed) this.d.live?.flatten(x.kind, x.symbol, `paper ${x.why} (bracket on the broker)`);
      }
      // Mirror the engines' own exits (time stop, secondary exit …) for positions still open.
      for (const p of [...this.st.positions]) {
        const mine = pickTrades(candOf(p.cand), all, s.comboH * 3_600_000, col.states).find((t) => t.venue === p.venue && t.symbol === p.symbol && t.tFill === p.sigT && t.dir === p.dir);
        if (mine && !mine.open) {
          if (p.live && this.armed) this.d.live?.flatten(p.kind, p.symbol, `strategy exit (${mine.how})`);
          paperClose(this.st, p, p.last, now, `strategy exit (${mine.how})`);
        }
      }
      this.risk(now);
      if (c && !this.st.halted) {
        for (const t of freshEntries(pickTrades(c, all, s.comboH * 3_600_000, col.states), this.st.seen, latest)) {
          const b = col.bars.get(mktOf(t));
          const px = b?.bars.at(-1)?.c ?? NaN;
          const r = paperOpen(this.st, t, b?.kind ?? '', px, now, c.key);
          if (typeof r === 'string') {
            this.note(`skip ${t.dir > 0 ? 'long' : 'short'} ${t.symbol}: ${r}`);
            continue;
          }
          if (this.armed && this.d.live) {
            const why = this.d.live.enter({ kind: r.kind, venue: r.venue, symbol: r.symbol, side: r.dir > 0 ? 'long' : 'short', price: px, stop: r.sl, target: r.tp, riskUsd: r.riskUsd, tag: `AT ${c.primary}`.slice(0, 30) });
            r.live = !why;
            r.liveNote = why;
            this.note(why ? `live not sent (${r.symbol}): ${why} — paper only` : `LIVE order sent: ${r.symbol}`);
          }
        }
      }
      for (const [m, t] of latest) this.st.seen[m] = Math.max(this.st.seen[m] ?? 0, t);
    } catch (e) {
      if ((e as Error)?.name !== 'AbortError') this.note(`poll failed: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
    }
    this.busy = '';
    this.save();
  }
}
