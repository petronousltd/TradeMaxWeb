export interface RiskConfig {
  /** Currency risked per trade (distance to stop × qty × pointValue). */
  riskPerTrade: number;
  /** Currency per 1.0 price move per contract (MNQ = 2, NQ = 20, BTC perp = 1 per coin). */
  pointValue: number;
  /** Smallest tradable quantity step (1 for futures, e.g. 0.001 for BTC). */
  qtyStep: number;
  maxQty: number;
  /** Lock trading for the session after this many consecutive losses (Creamer: 2). */
  maxConsecutiveLosses: number;
  /** Max entries per session (Creamer: usually 0–2). */
  maxTradesPerSession: number;
  /** Lock trading for the session once realised P&L ≤ −dailyLossLimit. */
  dailyLossLimit: number;
}

export const DEFAULT_RISK: RiskConfig = {
  riskPerTrade: 200,
  pointValue: 2,
  qtyStep: 1,
  maxQty: 10,
  maxConsecutiveLosses: 2,
  maxTradesPerSession: 2,
  dailyLossLimit: 500,
};

/**
 * Session-scoped risk gate. Rules are actions, not intentions:
 * every check returns a reason string when trading must stop.
 */
export class RiskManager {
  private consecutiveLosses = 0;
  private trades = 0;
  private pnl = 0;
  private lockReason?: string;

  constructor(readonly cfg: RiskConfig) {}

  newSession(): void {
    this.consecutiveLosses = 0;
    this.trades = 0;
    this.pnl = 0;
    this.lockReason = undefined;
  }

  /** Why a new entry is not allowed, or undefined if it is. */
  blocked(): string | undefined {
    if (this.lockReason) return this.lockReason;
    if (this.trades >= this.cfg.maxTradesPerSession) return `max ${this.cfg.maxTradesPerSession} trades this session`;
    return undefined;
  }

  /** Position size so that a stop-out loses at most riskPerTrade. 0 = stop too wide, skip the trade. */
  size(entry: number, stop: number): number {
    const perUnit = Math.abs(entry - stop) * this.cfg.pointValue;
    if (perUnit <= 0) return 0;
    const raw = this.cfg.riskPerTrade / perUnit;
    const qty = Math.floor(raw / this.cfg.qtyStep + 1e-9) * this.cfg.qtyStep;
    return Math.min(this.cfg.maxQty, Number(qty.toFixed(8)));
  }

  onEntry(): void {
    this.trades++;
  }

  /** `pnl` in account currency. */
  onExit(pnl: number): void {
    this.pnl += pnl;
    this.consecutiveLosses = pnl < 0 ? this.consecutiveLosses + 1 : 0;
    // 0 = rule off (as in the live limits): "0 losses" / "0 loss" would lock after any exit, even a winner.
    if (this.cfg.maxConsecutiveLosses > 0 && this.consecutiveLosses >= this.cfg.maxConsecutiveLosses)
      this.lockReason = `${this.consecutiveLosses} losses in a row — done for the session`;
    else if (this.cfg.dailyLossLimit > 0 && this.pnl <= -this.cfg.dailyLossLimit) this.lockReason = `daily loss limit hit (${this.pnl.toFixed(2)})`;
  }

  get sessionPnl(): number {
    return this.pnl;
  }
}
