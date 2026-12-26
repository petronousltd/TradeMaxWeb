import { footprintAbsorption, FootprintAbsorptionOptions } from '../core/absorption';
import { findImbalances, ImbalanceOptions } from '../core/imbalance';
import { inWindow, sessionKey } from '../core/session';
import { isPivotHigh, isPivotLow } from '../core/swings';
import { FootprintBar, PriceGrid } from '../core/types';
import { valueArea, VolumeProfile } from '../core/volumeProfile';
import { Broker, Fill } from '../exec/paper';
import { RiskManager } from './risk';

/**
 * Automation of the process Chris Creamer describes (see chris-creamer-trading-strategy.md):
 *   1. Environment  — higher-timeframe value migration (bias) + gamma regime (manual input).
 *   2. Location     — Fib 0.705/0.786/0.886 pullback zone of the last swing leg, outside prior value.
 *   3. Confirmation — absorption at the extreme inside the zone, dominance shift, second test fails.
 *   4. Execution    — stop beyond the first failure, value-area reclaim checkpoint, swing target, trail.
 * Plus his no-trade filters: time window, participation threshold, 2-loss lockout, trades/session cap.
 *
 * Runs on closed bars only (no intrabar repainting). Orders go to a Broker (paper by default).
 */

export type Phase = 'idle' | 'armed' | 'shifted' | 'in-trade';
export type Bias = 'long' | 'short' | 'both' | 'none';

export interface CreamerConfig {
  tz: string;
  /** Session open for value-area purposes ("18:00" CME, "00:00" crypto). */
  sessionStart: string;
  tradeWindowStart: string;
  tradeWindowMinutes: number;
  /** Minimum bar volume (Creamer: 20,000 contracts per 5-min MNQ bar). */
  participationMin: number;
  swingStrength: number;
  /** Pivot strength for "internal structure" inside the leg. */
  minorStrength: number;
  fibShallow: number;
  fibMid: number;
  fibDeep: number;
  /** Ignore legs smaller than this many price rows. */
  minLegRows: number;
  requireInternalStructure: boolean;
  /** Zone must sit fully outside the prior session's value area. */
  requireOutsideValue: boolean;
  /** 'auto' derives bias from prior-session POC migration. */
  bias: 'auto' | Bias;
  /** Positive gamma → take the nearer target (POC); negative → let it run to the swing. */
  gamma: 'positive' | 'negative' | 'unknown';
  armedTimeoutBars: number;
  retestTimeoutBars: number;
  stopBufferRows: number;
  /** Bars allowed to get back into value before the checkpoint action fires. */
  reclaimBars: number;
  reclaimFailAction: 'breakeven' | 'exit';
  vaPct: number;
  /** No new entries while a bar starts inside any window (high-impact news; Creamer: "maybe there's news coming out"). */
  newsBlackouts: Array<{ from: number; to: number; title: string }>;
  absorption: FootprintAbsorptionOptions;
  imbalance: ImbalanceOptions;
}

export const DEFAULT_CREAMER: CreamerConfig = {
  tz: 'America/New_York',
  sessionStart: '18:00',
  tradeWindowStart: '09:30',
  tradeWindowMinutes: 90,
  participationMin: 20_000,
  swingStrength: 5,
  minorStrength: 2,
  fibShallow: 0.705,
  fibMid: 0.786,
  fibDeep: 0.886,
  minLegRows: 40,
  requireInternalStructure: true,
  requireOutsideValue: true,
  bias: 'auto',
  gamma: 'unknown',
  armedTimeoutBars: 6,
  retestTimeoutBars: 3,
  stopBufferRows: 2,
  reclaimBars: 6,
  reclaimFailAction: 'breakeven',
  vaPct: 0.7,
  newsBlackouts: [],
  absorption: {},
  imbalance: { ratio: 4, minVolume: 1 },
};

export interface Leg {
  dir: 'up' | 'down';
  lowIdx: number;
  low: number;
  highIdx: number;
  high: number;
  shallow: number;
  mid: number;
  deep: number;
  valid: boolean;
  reasons: string[];
  invalidated: boolean;
}

export interface StrategyEvent {
  ts: number;
  level: 'info' | 'signal' | 'warn' | 'trade';
  text: string;
  /** The market a multi-asset scanner alert is about (not the chart's), for notifications. */
  market?: {
    symbol: string;
    feed: string;
    tfMs: number;
    /** Drawn picture of this market (src/notify/scanChart.ts). */
    image?: (text: string) => Promise<string | undefined>;
    /** The strategy's chart indicator, for the web alert engine's real-chart screenshot (src/notify/chartCapture.ts). */
    indicator?: { btnId: string; onClass: string };
    /** Stable identity of this alert (scanner · feed · market · timeframe · stage — nothing that moves between scans). */
    key?: string;
  };
}

/** A step of the process, with its price, for drawing on the chart (closed bars only, never repainted). */
export interface CreamerMark {
  /** Bar open (ms) of the bar that produced it; exits: the fill time. */
  ts: number;
  kind: 'armed' | 'absorb' | 'shift' | 'entry' | 'exit' | 'invalid' | 'retest-fail';
  side: 'long' | 'short';
  price: number;
  stop?: number;
  target?: number;
  /** Exits: R multiple and how it closed. */
  r?: number;
  how?: string;
}

interface TradeCtx {
  entryIdx: number;
  /** Value-area boundary to reclaim (VAL for longs, VAH for shorts). */
  boundary?: number;
  t1?: number;
  reclaimed: boolean;
  checkpointDone: boolean;
  t1Hit: boolean;
}

export class CreamerEngine {
  readonly bars: FootprintBar[] = [];
  leg?: Leg;
  phase: Phase = 'idle';
  prevVA?: { poc: number; vah: number; val: number };
  bias: Bias = 'both';
  /** Every step of the process so far (newest last, capped), for the chart. */
  readonly marks: CreamerMark[] = [];

  private readonly highs: number[] = [];
  private readonly lows: number[] = [];
  private lastHigh?: { idx: number; price: number };
  private lastLow?: { idx: number; price: number };
  private session?: string;
  private sessionProfile = new VolumeProfile();
  private readonly pocHistory: number[] = [];
  private phaseIdx = 0;
  private fail1 = 0;
  private absorptionSeen = false;
  private ctx?: TradeCtx;
  private readonly listeners: Array<(e: StrategyEvent) => void> = [];
  private lastTs = 0;
  /** True while warming up from history (events suppressed). */
  private quiet = false;

  constructor(
    readonly cfg: CreamerConfig,
    readonly grid: PriceGrid,
    readonly risk: RiskManager,
    readonly broker: Broker,
  ) {
    broker.onFill((f) => this.onFill(f));
  }

  onEvent(cb: (e: StrategyEvent) => void): void {
    this.listeners.push(cb);
  }

  /** Feed every *closed* bar, in order. */
  /**
   * Rebuilds the environment (sessions, prior value area, POC migration bias, swing structure / leg) from
   * closed history bars, quietly: no events, no setups, no orders. Used when venue history arrives after
   * the feed started, so the strategy does not wait a whole session before it can trade. Only while flat
   * and idle — an armed setup or open trade is never rewritten.
   */
  warmup(closed: readonly FootprintBar[]): boolean {
    if (this.broker.position || this.phase !== 'idle' || !closed.length) return false;
    this.bars.length = 0;
    this.highs.length = 0;
    this.lows.length = 0;
    this.pocHistory.length = 0;
    this.lastHigh = this.lastLow = undefined;
    this.leg = undefined;
    this.prevVA = undefined;
    this.session = undefined;
    this.sessionProfile = new VolumeProfile();
    this.quiet = true;
    try {
      for (const bar of closed) {
        const idx = this.bars.length;
        this.bars.push(bar);
        this.highs.push(bar.high);
        this.lows.push(bar.low);
        this.lastTs = bar.start;
        this.updateSession(bar);
        this.updatePivots(idx);
      }
    } finally {
      this.quiet = false;
    }
    this.bias = this.computeBias();
    return true;
  }

  onBarClose(bar: FootprintBar): void {
    const idx = this.bars.length;
    this.bars.push(bar);
    this.highs.push(bar.high);
    this.lows.push(bar.low);
    this.lastTs = bar.start;

    this.updateSession(bar);
    this.updatePivots(idx);
    // A Bias changed in the Strategy tab / chart settings applies from the next bar (not only at a new session).
    this.bias = this.computeBias();

    const pos = this.broker.position;
    if (pos) {
      // A trade of the user or of another strategy: neither managed nor added to.
      if (!pos.tag.startsWith('creamer-')) return;
      this.manageTrade(bar, idx);
      return;
    }
    if (this.phase === 'in-trade') this.phase = 'idle'; // entry pending / just exited
    this.runSetup(bar, idx);
  }

  // ── Step 1: environment ────────────────────────────────────────────────────

  private updateSession(bar: FootprintBar): void {
    const key = sessionKey(bar.start, { tz: this.cfg.tz, sessionStart: this.cfg.sessionStart });
    if (key !== this.session) {
      if (this.session !== undefined) {
        const va = valueArea(this.sessionProfile, this.cfg.vaPct);
        if (va) {
          this.prevVA = { poc: this.grid.price(va.poc), vah: this.grid.price(va.vah), val: this.grid.price(va.val) };
          this.pocHistory.push(this.prevVA.poc);
          this.emit('info', `New session ${key}. Prior value ${this.prevVA.val}–${this.prevVA.vah}, POC ${this.prevVA.poc}`);
        }
        this.risk.newSession();
      }
      this.session = key;
      this.sessionProfile = new VolumeProfile();
      this.bias = this.computeBias();
    }
    this.sessionProfile.addBar(bar);
  }

  private computeBias(): Bias {
    if (this.cfg.bias !== 'auto') return this.cfg.bias;
    const p = this.pocHistory;
    if (p.length < 2) return 'both'; // not enough history: allow both, flagged in the UI
    const a = p[p.length - 1];
    const b = p[p.length - 2];
    const c = p.length >= 3 ? p[p.length - 3] : undefined;
    if (a > b && (c === undefined || b > c)) return 'long';
    if (a < b && (c === undefined || b < c)) return 'short';
    return 'none'; // value rotating sideways: Creamer doesn't trade balance
  }

  // ── Step 2: location ───────────────────────────────────────────────────────

  private updatePivots(idx: number): void {
    const n = this.cfg.swingStrength;
    const p = idx - n;
    if (p < n) return;
    let changed = false;
    if (isPivotHigh(this.highs, p, n, n)) {
      this.lastHigh = { idx: p, price: this.highs[p] };
      changed = true;
    }
    if (isPivotLow(this.lows, p, n, n)) {
      this.lastLow = { idx: p, price: this.lows[p] };
      changed = true;
    }
    if (changed) this.rebuildLeg();
  }

  private rebuildLeg(): void {
    const H = this.lastHigh;
    const L = this.lastLow;
    if (!H || !L) return;
    if (this.leg && this.leg.highIdx === H.idx && this.leg.lowIdx === L.idx) return;

    const dir = L.idx < H.idx ? 'up' : 'down';
    const range = H.price - L.price;
    const lvl = (f: number) => (dir === 'up' ? H.price - range * f : L.price + range * f);
    const leg: Leg = {
      dir,
      lowIdx: L.idx,
      low: L.price,
      highIdx: H.idx,
      high: H.price,
      shallow: lvl(this.cfg.fibShallow),
      mid: lvl(this.cfg.fibMid),
      deep: lvl(this.cfg.fibDeep),
      valid: true,
      reasons: [],
      invalidated: false,
    };

    if (range < this.cfg.minLegRows * this.grid.rowSize) leg.reasons.push('leg too small');

    if (this.cfg.requireInternalStructure && !this.hasInternalStructure(leg)) leg.reasons.push('no internal swing in leg');

    if (this.cfg.requireOutsideValue) {
      const va = this.prevVA;
      if (!va) leg.reasons.push('no prior value area yet');
      else if (dir === 'up' && leg.shallow >= va.val) leg.reasons.push('zone not below prior VAL (not discount)');
      else if (dir === 'down' && leg.shallow <= va.vah) leg.reasons.push('zone not above prior VAH (not premium)');
    }

    leg.valid = leg.reasons.length === 0;
    this.leg = leg;
    if (this.phase !== 'in-trade') this.resetSetup();
    this.emit(
      'info',
      `New ${dir} leg ${L.price}→${H.price}: zone ${round(Math.min(leg.shallow, leg.deep))}–${round(Math.max(leg.shallow, leg.deep))}` +
        (leg.valid ? ' (valid)' : ` (blocked: ${leg.reasons.join('; ')})`),
    );
  }

  private hasInternalStructure(leg: Leg): boolean {
    const m = this.cfg.minorStrength;
    const from = Math.min(leg.lowIdx, leg.highIdx) + 1;
    const to = Math.max(leg.lowIdx, leg.highIdx) - 1;
    for (let k = from; k <= to; k++) {
      if (k + m > to + 1) break;
      if (leg.dir === 'up' ? isPivotLow(this.lows, k, m, m) : isPivotHigh(this.highs, k, m, m)) return true;
    }
    return false;
  }

  // ── Step 3: confirmation ───────────────────────────────────────────────────

  private runSetup(bar: FootprintBar, idx: number): void {
    const leg = this.leg;
    if (!leg || !leg.valid || leg.invalidated) return this.resetSetup();

    const s = leg.dir === 'up' ? 1 : -1;
    const longSide = s === 1;

    // Close beyond 0.886 kills the leg (Creamer: "I'm not taking the trade").
    if (s * (bar.close - leg.deep) < 0) {
      leg.invalidated = true;
      this.mark({ ts: bar.start, kind: 'invalid', side: longSide ? 'long' : 'short', price: leg.deep });
      this.emit('warn', `Close beyond ${this.cfg.fibDeep} (${round(leg.deep)}) — leg invalidated`);
      return this.resetSetup();
    }

    const sideAllowed = this.bias === 'both' || this.bias === (longSide ? 'long' : 'short');
    const gate = this.gateReason(bar, sideAllowed);
    const extreme = longSide ? bar.low : bar.high; // the side probing into the zone
    const inZone = s * (extreme - leg.shallow) <= 0;

    switch (this.phase) {
      case 'idle': {
        if (!inZone) return;
        if (gate) return this.emit('info', `Price in zone but no trade: ${gate}`);
        this.phase = 'armed';
        this.phaseIdx = idx;
        this.absorptionSeen = false;
        this.mark({ ts: bar.start, kind: 'armed', side: longSide ? 'long' : 'short', price: extreme });
        this.emit('signal', `${longSide ? 'Discount' : 'Premium'} zone reached — armed, waiting for absorption`);
        this.checkAbsorption(bar, idx, longSide);
        return;
      }
      case 'armed': {
        if (gate) return this.resetSetup(`disarmed: ${gate}`);
        if (idx - this.phaseIdx > this.cfg.armedTimeoutBars) return this.resetSetup('armed timeout');
        this.checkAbsorption(bar, idx, longSide);
        return;
      }
      case 'shifted': {
        if (gate) return this.resetSetup(`disarmed: ${gate}`);
        const probe = longSide ? bar.low : bar.high;
        if (s * (probe - this.fail1) <= 0) {
          // Sellers (buyers for shorts) got past the first failure: idea invalid, wait for a new one.
          this.phase = 'armed';
          this.phaseIdx = idx;
          this.absorptionSeen = false;
          this.mark({ ts: bar.start, kind: 'retest-fail', side: longSide ? 'long' : 'short', price: probe });
          this.emit('warn', 'Second test broke the first failure — back to armed');
          return;
        }
        if (bar.approx) return; // the second test needs real prints
        const flipped = s * (bar.close - bar.open) > 0;
        const tested = longSide ? bar.minDelta < 0 : bar.maxDelta > 0;
        if (flipped && tested) return this.enter(bar, idx, longSide);
        if (idx - this.phaseIdx > this.cfg.retestTimeoutBars) return this.resetSetup('retest timeout');
        return;
      }
    }
  }

  private checkAbsorption(bar: FootprintBar, idx: number, longSide: boolean): void {
    // A candle from history backfill has an estimated per-price split and delta: it cannot confirm absorption.
    if (bar.approx) return;
    const abs = footprintAbsorption(bar, this.grid, this.cfg.absorption);
    const wanted = longSide ? 'sell-absorption' : 'buy-absorption';
    const dominance = this.dominanceShift(bar, longSide);

    if (abs?.kind === wanted) {
      this.fail1 = longSide ? bar.low : bar.high;
      this.absorptionSeen = true;
      this.mark({ ts: bar.start, kind: 'absorb', side: longSide ? 'long' : 'short', price: this.fail1 });
      this.emit('signal', `Absorption at ${longSide ? 'low' : 'high'} ${this.fail1} (score ${abs.score.toFixed(2)})`);
      if (dominance) this.toShifted(bar, idx, longSide);
      return;
    }
    if (this.absorptionSeen && dominance && (longSide ? bar.low >= this.fail1 : bar.high <= this.fail1)) this.toShifted(bar, idx, longSide);
  }

  /** Bar closes in the trade direction with net aggression and/or imbalances on that side. */
  private dominanceShift(bar: FootprintBar, longSide: boolean): boolean {
    const s = longSide ? 1 : -1;
    if (bar.approx) return false; // estimated delta / imbalances
    if (s * (bar.close - bar.open) <= 0 || s * bar.delta <= 0) return false;
    const imbs = findImbalances(bar, this.cfg.imbalance).filter((i) => i.side === (longSide ? 'buy' : 'sell'));
    return imbs.length > 0 || Math.abs(bar.delta) / Math.max(bar.volume, 1e-9) >= 0.15;
  }

  private toShifted(bar: FootprintBar, idx: number, longSide: boolean): void {
    this.phase = 'shifted';
    this.phaseIdx = idx;
    this.mark({ ts: bar.start, kind: 'shift', side: longSide ? 'long' : 'short', price: bar.close });
    this.emit('signal', 'Dominance shifted — waiting for a second test that fails');
  }

  private gateReason(bar: FootprintBar, sideAllowed: boolean): string | undefined {
    if (!sideAllowed) return `bias is ${this.bias}`;
    if (!inWindow(bar.start, this.cfg.tz, this.cfg.tradeWindowStart, this.cfg.tradeWindowMinutes)) return 'outside trade window';
    if (bar.volume < this.cfg.participationMin) return `participation ${round(bar.volume)} < ${this.cfg.participationMin}`;
    // A bar overlapping a blackout window [from, to) blocks entries.
    const k = this.bars.length;
    const barEnd = bar.start + (k > 1 ? this.bars[k - 1].start - this.bars[k - 2].start : 0);
    const news = this.cfg.newsBlackouts.find((w) => bar.start < w.to && barEnd >= w.from);
    if (news) return `news blackout: ${news.title}`;
    return this.risk.blocked();
  }

  // ── Step 4: execution & management ─────────────────────────────────────────

  private enter(bar: FootprintBar, idx: number, longSide: boolean): void {
    const leg = this.leg!;
    const s = longSide ? 1 : -1;
    const stop = this.fail1 - s * this.cfg.stopBufferRows * this.grid.rowSize;
    const qty = this.risk.size(bar.close, stop);
    if (qty <= 0) return this.resetSetup('stop too wide for risk per trade — skipped');

    const swingTarget = longSide ? leg.high : leg.low;
    const poc = this.prevVA?.poc;
    const t1 = poc !== undefined && s * (poc - bar.close) > 0 ? poc : undefined;
    let target = this.cfg.gamma === 'positive' && t1 !== undefined ? t1 : swingTarget;
    if (s * (target - bar.close) <= 0) target = bar.close + s * 2 * Math.abs(bar.close - stop);

    // A live entry can be refused (risk limits, not confirmed): then there is no trade to count or manage.
    const br = this.broker as Broker & { enterChecked?(side: 'long' | 'short', qty: number, stop: number, target: number | undefined, tag: string): string | undefined };
    const tag = `creamer-${leg.dir}`;
    const refused = br.enterChecked ? br.enterChecked(longSide ? 'long' : 'short', qty, stop, target, tag) : (br.enter(longSide ? 'long' : 'short', qty, stop, target, tag), undefined);
    if (refused) {
      this.ctx = undefined;
      return this.resetSetup(`Entry not sent: ${refused}`);
    }
    this.risk.onEntry();
    this.phase = 'in-trade';
    this.ctx = {
      entryIdx: idx,
      boundary: longSide ? this.prevVA?.val : this.prevVA?.vah,
      t1,
      reclaimed: false,
      checkpointDone: false,
      t1Hit: false,
    };
    this.mark({ ts: bar.start, kind: 'entry', side: longSide ? 'long' : 'short', price: bar.close, stop, target });
    const rr = Math.abs(target - bar.close) / Math.abs(bar.close - stop);
    this.emit('trade', `ENTRY ${longSide ? 'LONG' : 'SHORT'} ${qty} @ ~${bar.close}, stop ${round(stop)}, target ${round(target)} (~${rr.toFixed(1)}R)`);
  }

  private manageTrade(bar: FootprintBar, idx: number): void {
    const pos = this.broker.position!;
    const ctx = this.ctx;
    if (!ctx) return;
    const long = pos.side === 'long';
    const s = long ? 1 : -1;
    const buffer = this.cfg.stopBufferRows * this.grid.rowSize;
    const toBreakeven = (why: string) => {
      if (s * (pos.stop - pos.entry) < 0) {
        this.broker.moveStop(pos.entry);
        this.emit('trade', `Stop → breakeven (${why})`);
      }
    };

    // Checkpoint: buyers (sellers) must get back into value.
    if (ctx.boundary !== undefined && !ctx.checkpointDone) {
      if (s * (bar.close - ctx.boundary) >= 0) {
        ctx.reclaimed = ctx.checkpointDone = true;
        this.emit('trade', 'Value area reclaimed ✔');
      } else if (idx - ctx.entryIdx >= this.cfg.reclaimBars) {
        ctx.checkpointDone = true;
        if (this.cfg.reclaimFailAction === 'exit') {
          this.broker.flatten('failed to reclaim value');
          this.emit('trade', 'Failed to reclaim value — exiting');
          return;
        }
        toBreakeven('failed to reclaim value');
      }
    }

    // Effort without result against us: strong aggression our way, but the bar closes weak outside value.
    const range = bar.high - bar.low;
    const loc = range > 0 ? (bar.close - bar.low) / range : 0.5;
    const weakClose = long ? loc < 0.4 : loc > 0.6;
    const effort = s * bar.delta > 0 && Math.abs(bar.delta) / Math.max(bar.volume, 1e-9) >= 0.2;
    const outsideValue = ctx.boundary !== undefined && s * (bar.close - ctx.boundary) < 0;
    if (effort && weakClose && outsideValue) toBreakeven('effort without result');

    // First objective (POC) → protect.
    if (ctx.t1 !== undefined && !ctx.t1Hit && s * ((long ? bar.high : bar.low) - ctx.t1) >= 0) {
      ctx.t1Hit = true;
      toBreakeven('T1/POC reached');
    }

    // Trail behind successful aggression after T1 or once in value.
    if (ctx.t1Hit || ctx.reclaimed) {
      const successful = s * (bar.close - bar.open) > 0 && s * bar.delta > 0;
      if (successful) {
        const trail = long ? bar.low - buffer : bar.high + buffer;
        if (s * (trail - pos.stop) > 0) {
          this.broker.moveStop(trail);
          this.emit('trade', `Trail stop → ${round(trail)}`);
        }
      }
    }
  }

  /** P&L of the exit prints of the current trade so far (a trade can close in several fills). */
  private exitPnl = 0;

  private onFill(f: Fill): void {
    if (f.kind === 'entry') {
      this.emit('trade', `Filled ${f.side} ${f.qty} @ ${round(f.price)}`);
      return;
    }
    const pnl = (f.points ?? 0) * this.risk.cfg.pointValue;
    // A multi-lot exit can fill in several prints / a partial target: one trade = one risk result, and the stop
    // management (ctx) stays while lots remain open.
    this.exitPnl += pnl;
    if (this.broker.position) {
      this.emit('trade', `Partial exit (${f.kind}) ${f.qty} @ ${round(f.price)}  ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}`);
      return;
    }
    const total = this.exitPnl;
    this.exitPnl = 0;
    this.risk.onExit(total);
    this.mark({ ts: f.ts, kind: 'exit', side: f.side, price: f.price, r: f.r, how: f.reason ? `${f.kind}: ${f.reason}` : f.kind });
    this.emit('trade', `EXIT (${f.kind}${f.reason ? `: ${f.reason}` : ''}) @ ${round(f.price)}  ${f.r!.toFixed(2)}R  ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}`);
    const lock = this.risk.blocked();
    if (lock) this.emit('warn', `Trading locked: ${lock}`);
    this.ctx = undefined;
    this.phase = 'idle';
    this.resetSetup();
  }

  private resetSetup(why?: string): void {
    if (why && this.phase !== 'idle') this.emit('info', why);
    if (this.phase !== 'in-trade') this.phase = 'idle';
    this.absorptionSeen = false;
  }

  /** The first failure (absorption extreme) the second test must hold, while a setup is building. */
  get firstFailure(): number | undefined {
    return (this.phase === 'armed' && this.absorptionSeen) || this.phase === 'shifted' ? this.fail1 : undefined;
  }

  private mark(m: CreamerMark): void {
    if (this.quiet) return;
    this.marks.push(m);
    if (this.marks.length > 600) this.marks.splice(0, this.marks.length - 600);
  }

  private emit(level: StrategyEvent['level'], text: string): void {
    if (this.quiet) return;
    const e = { ts: this.lastTs, level, text };
    for (const l of this.listeners) l(e);
  }
}

function round(x: number): number {
  return Math.round(x * 100) / 100;
}
