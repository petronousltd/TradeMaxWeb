import { localTime, parseHHMM } from '../core/session';
import { PropRules, PropTracker } from '../setups/money';

/**
 * Hard risk limits for LIVE orders (always on while LIVE is armed). Every new order passes `check()` first;
 * only risk-reducing orders (flatten / closing) bypass it, so the kill switch always works.
 */
export interface LiveLimits {
  /** Max contracts/lots per order. */
  maxQtyPerOrder: number;
  /** Max absolute open position after the order. */
  maxPosition: number;
  maxOrdersPerMinute: number;
  maxOrdersPerDay: number;
  /** Max daily loss in account currency (realised + unrealised); hitting it flattens and locks for the day. */
  maxDailyLoss: number;
  /** Consecutive losing exits before the day is locked. */
  maxConsecLosses: number;
  /** Max $ risk per order: |entry − stop| × qty × point value. */
  maxRiskPerTrade: number;
  /** Allowed trading hours (local time in `tz`); start === end → any time. */
  hoursStart: string;
  hoursEnd: string;
  tz: string;
  /** Allowed symbols (exact bridge symbol); empty = the chart symbol only. */
  symbols: string[];
  /** LIVE AUTO is disarmed when no market data / bridge message arrives for this long. */
  staleSec: number;
  /** Protective stop for exec-algo child orders (ticks); 0 = algo orders without a stop are rejected. */
  algoStopTicks: number;
}

export const DEFAULT_LIVE_LIMITS: LiveLimits = {
  maxQtyPerOrder: 1,
  maxPosition: 1,
  maxOrdersPerMinute: 3,
  maxOrdersPerDay: 10,
  maxDailyLoss: 300,
  maxConsecLosses: 3,
  maxRiskPerTrade: 150,
  hoursStart: '09:30',
  hoursEnd: '16:00',
  tz: 'America/New_York',
  symbols: [],
  staleSec: 15,
  algoStopTicks: 0,
};

export interface OrderIntent {
  source: string;
  symbol: string;
  side: 'buy' | 'sell';
  qty: number;
  stop?: number;
  target?: number;
  /** Price used for $-risk (last trade for market orders, the limit/stop price otherwise). */
  refPrice: number;
  pointValue: number;
  /** Current signed position on the symbol (+long / −short). */
  positionQty: number;
  /** Closes / reduces only (flatten, exit): bypasses the entry limits. */
  reducing?: boolean;
}

export type GateResult = { ok: true; riskUsd: number } | { ok: false; reason: string };

export interface PropGuard {
  rules: PropRules;
  /** Earlier closed trades of this account (Setups prop tracker). */
  trades: PropTracker['trades'];
}

const M = 60_000;

/** Sanitizes user-edited limits (numbers ≥ 0, valid HH:MM). */
export function sanitizeLimits(l: Partial<LiveLimits>): LiveLimits {
  const d = DEFAULT_LIVE_LIMITS;
  const n = (x: unknown, def: number) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : def);
  const hhmm = (x: unknown, def: string) => (typeof x === 'string' && /^\d{1,2}:\d{2}$/.test(x) ? x : def);
  return {
    maxQtyPerOrder: n(l.maxQtyPerOrder, d.maxQtyPerOrder),
    maxPosition: n(l.maxPosition, d.maxPosition),
    maxOrdersPerMinute: n(l.maxOrdersPerMinute, d.maxOrdersPerMinute),
    maxOrdersPerDay: n(l.maxOrdersPerDay, d.maxOrdersPerDay),
    maxDailyLoss: n(l.maxDailyLoss, d.maxDailyLoss),
    maxConsecLosses: n(l.maxConsecLosses, d.maxConsecLosses),
    maxRiskPerTrade: n(l.maxRiskPerTrade, d.maxRiskPerTrade),
    hoursStart: hhmm(l.hoursStart, d.hoursStart),
    hoursEnd: hhmm(l.hoursEnd, d.hoursEnd),
    tz: typeof l.tz === 'string' && l.tz ? l.tz : d.tz,
    symbols: Array.isArray(l.symbols) ? l.symbols.filter((s): s is string => typeof s === 'string' && !!s.trim()).map((s) => s.trim()) : [],
    staleSec: Math.max(3, n(l.staleSec, d.staleSec)),
    algoStopTicks: n(l.algoStopTicks, d.algoStopTicks),
  };
}

/**
 * Stateful risk gate. Time comes from the caller (`now`) so tests are deterministic. State that must survive a
 * restart (the day lock) is exposed via `lock` / `restoreLock` for the controller to persist.
 */
export class LiveRiskGate {
  limits: LiveLimits;
  /** Chart symbol used when `limits.symbols` is empty. */
  chartSymbol = '';
  private orders: number[] = [];
  private day = '';
  realizedToday = 0;
  unrealized = 0;
  consecLosses = 0;
  /** P&L of the trade being closed (partial exits add up until the position is flat). */
  private tradePnl = 0;
  lock?: { day: string; reason: string };
  prop?: PropGuard;
  private propLive: PropTracker['trades'] = [];

  constructor(limits: Partial<LiveLimits> = {}) {
    this.limits = sanitizeLimits(limits);
  }

  dayKey(now: number): string {
    return localTime(now, this.limits.tz).date;
  }

  private roll(now: number): void {
    const d = this.dayKey(now);
    if (d === this.day) return;
    this.day = d;
    this.orders = [];
    this.realizedToday = 0;
    this.consecLosses = 0;
    if (this.lock && this.lock.day !== d) this.lock = undefined;
  }

  restoreLock(l: { day: string; reason: string } | undefined, now: number): void {
    this.roll(now);
    if (l && l.day === this.dayKey(now)) this.lock = l;
  }

  lockedReason(now: number): string | undefined {
    this.roll(now);
    return this.lock?.reason;
  }

  private lockDay(now: number, reason: string): void {
    this.roll(now);
    if (!this.lock) this.lock = { day: this.day, reason };
  }

  inHours(now: number): boolean {
    const a = parseHHMM(this.limits.hoursStart);
    const b = parseHHMM(this.limits.hoursEnd);
    if (a === b) return true;
    const m = localTime(now, this.limits.tz).minutes;
    return a < b ? m >= a && m < b : m >= a || m < b;
  }

  allowedSymbols(): string[] {
    return this.limits.symbols.length ? this.limits.symbols : this.chartSymbol ? [this.chartSymbol] : [];
  }

  /** Prop-firm rule breach (daily loss / trailing drawdown) for the live account, if prop rules are wired. */
  propBreach(now: number): string | undefined {
    if (!this.prop) return undefined;
    const tr = new PropTracker({ ...this.prop.rules });
    for (const t of [...this.prop.trades, ...this.propLive]) tr.addTrade(t);
    const st = tr.setOpenPnl(this.unrealized);
    if (st.breaches.length) return `prop rule: ${st.breaches[st.breaches.length - 1]}`;
    if (this.prop.rules.dailyLossLimit > 0 && st.dailyRemaining <= 0 && st.days.some((d) => d.day === this.dayKey(now))) return 'prop rule: daily loss limit reached';
    return undefined;
  }

  /** Checks a new order. Does not record it — call `recordOrder()` once it is actually sent. */
  check(o: OrderIntent, now: number): GateResult {
    this.roll(now);
    const L = this.limits;
    if (o.reducing) return { ok: true, riskUsd: 0 };
    if (this.lock) return { ok: false, reason: `locked for today: ${this.lock.reason}` };
    if (!(o.qty > 0)) return { ok: false, reason: 'quantity must be > 0' };
    if (o.stop === undefined || !Number.isFinite(o.stop) || o.stop <= 0) return { ok: false, reason: 'stop-loss required on every live order' };
    const dir = o.side === 'buy' ? 1 : -1;
    if ((o.stop - o.refPrice) * dir >= 0) return { ok: false, reason: `stop ${o.stop} is on the wrong side of ${o.refPrice}` };
    // A take-profit at or through the entry would fill at once (a limit) or be refused by the broker after the entry
    // filled — leaving a position the trader thinks has a target.
    if (o.target !== undefined && (!Number.isFinite(o.target) || o.target <= 0 || (o.target - o.refPrice) * dir <= 0))
      return { ok: false, reason: `take-profit ${o.target} is not on the profit side of ${o.refPrice} (${o.side === 'buy' ? 'above' : 'below'} it for a ${o.side})` };
    const allowed = this.allowedSymbols();
    if (!allowed.includes(o.symbol)) return { ok: false, reason: `symbol ${o.symbol} not in the live whitelist (${allowed.join(', ') || 'empty'})` };
    if (o.qty > L.maxQtyPerOrder) return { ok: false, reason: `qty ${o.qty} > max per order ${L.maxQtyPerOrder}` };
    const after = Math.abs(o.positionQty + dir * o.qty);
    if (after > L.maxPosition) return { ok: false, reason: `position would be ${after} > max ${L.maxPosition}` };
    if (!(o.pointValue > 0)) return { ok: false, reason: 'point value unknown — cannot size $ risk' };
    const riskUsd = Math.abs(o.refPrice - o.stop) * o.qty * o.pointValue;
    if (riskUsd > L.maxRiskPerTrade) return { ok: false, reason: `$ risk ${riskUsd.toFixed(2)} > max ${L.maxRiskPerTrade}` };
    if (!this.inHours(now)) return { ok: false, reason: `outside allowed hours ${L.hoursStart}–${L.hoursEnd} ${L.tz}` };
    const lastMin = this.orders.filter((t) => now - t < M).length;
    if (lastMin >= L.maxOrdersPerMinute) return { ok: false, reason: `max ${L.maxOrdersPerMinute} orders per minute` };
    if (this.orders.length >= L.maxOrdersPerDay) return { ok: false, reason: `max ${L.maxOrdersPerDay} orders per day` };
    // 0 = no daily-loss limit (as in evaluate()); without the guard 0 P&L ≤ −0 would refuse every order.
    if (L.maxDailyLoss > 0 && this.realizedToday + this.unrealized <= -L.maxDailyLoss) return { ok: false, reason: `daily loss limit ${L.maxDailyLoss} reached` };
    if (L.maxConsecLosses > 0 && this.consecLosses >= L.maxConsecLosses) return { ok: false, reason: `${this.consecLosses} consecutive losses` };
    const prop = this.propBreach(now);
    if (prop) return { ok: false, reason: prop };
    return { ok: true, riskUsd };
  }

  recordOrder(now: number): void {
    this.roll(now);
    this.orders.push(now);
  }

  /**
   * A closed (exit) fill with its P&L in account currency. Returns a lock reason when this exit trips the
   * daily-loss or consecutive-loss limit (the controller then flattens and locks).
   */
  onExit(pnl: number, contracts: number, now: number, closesTrade = true): string | undefined {
    this.roll(now);
    this.realizedToday += pnl;
    // One win / loss per TRADE: a 3-lot stop filled as 3 prints is one loss, not three in a row.
    this.tradePnl += pnl;
    if (closesTrade) {
      this.consecLosses = this.tradePnl < 0 ? this.consecLosses + 1 : 0;
      this.tradePnl = 0;
    }
    if (this.prop) this.propLive.push({ ts: now, day: new Date(now).toISOString().slice(0, 10), pnl, contracts });
    return this.evaluate(now);
  }

  /** Open P&L update; returns a lock reason when the daily loss (incl. open P&L) is breached. */
  setUnrealized(pnl: number, now: number): string | undefined {
    this.roll(now);
    this.unrealized = pnl;
    return this.evaluate(now);
  }

  private evaluate(now: number): string | undefined {
    if (this.lock) return undefined; // already locked (and flattened)
    const L = this.limits;
    let reason: string | undefined;
    if (L.maxDailyLoss > 0 && this.realizedToday + this.unrealized <= -L.maxDailyLoss) reason = `daily loss ${(this.realizedToday + this.unrealized).toFixed(2)} ≤ −${L.maxDailyLoss}`;
    else if (L.maxConsecLosses > 0 && this.consecLosses >= L.maxConsecLosses) reason = `${this.consecLosses} consecutive losses`;
    else reason = this.propBreach(now);
    if (reason) this.lockDay(now, reason);
    return reason;
  }
}
