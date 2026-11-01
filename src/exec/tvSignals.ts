/**
 * TradingView alert signals → orders through the LIVE safety controller.
 *
 * electron/tvSignalHook.cjs receives TradingView webhook POSTs (127.0.0.1, behind the user's own tunnel), checks
 * the passphrase and forwards a normalized TvSignal over IPC ('tv-signal'). TvSignalSource turns it into an order
 * on `router.for('tv')` — the "TradingView alerts" entry of AUTO_SOURCES — so it is PAPER unless LIVE AUTO is
 * armed and that source is enabled in the Live panel; the LIVE risk gate still checks every order.
 *
 * Rules: duplicates (by id, last 500) are ignored; a signal for another symbol than the chart's is ignored; every
 * entry carries a protective stop (the alert's `sl`, or lastPrice ∓ stopTicks·tick / stopPct %) — no stop, no
 * order; an opposite signal while in a position only flattens (no blind reversal); close / flat flatten.
 * Pure logic, no DOM.
 */

export type TvAction = 'buy' | 'sell' | 'close' | 'flat';

export interface TvSignal {
  /** Dedupe key: the alert's id, or a hash of the normalized body + minute. */
  id: string;
  ts: number;
  symbol?: string;
  action: TvAction;
  qty?: number;
  sl?: number;
  tp?: number;
  price?: number;
  comment?: string;
}

/** Source id: the existing AUTO_SOURCES entry `tv: 'TradingView alerts'` (src/exec/routing.ts). */
export const TV_SOURCE = 'tv';

export interface TvBroker {
  enterChecked(side: 'long' | 'short', qty: number, stop: number | undefined, target: number | undefined, tag: string): string | undefined;
  flatten(reason: string): void;
  readonly position?: unknown;
}
export interface TvRouter {
  for(source: string): TvBroker;
}

export interface TvDefaults {
  /** Quantity when the alert has none. */
  qty: number;
  /** Default protective stop distance in ticks (needs tickSize()). Takes precedence over stopPct. */
  stopTicks?: number;
  /** Default protective stop distance in % of the reference price. */
  stopPct?: number;
  /** Alerts asking for more than this are rejected (optional). */
  maxQty?: number;
}

export interface TvSignalDeps {
  /** The router, or a getter (App.router is recreated on every connect). */
  router: TvRouter | (() => TvRouter | undefined);
  chartSymbol(): string;
  lastPrice(): number | undefined;
  tickSize?(): number | undefined;
  defaults: TvDefaults;
  notify(text: string): void;
  /** Override the source id (default TV_SOURCE). */
  source?: string;
}

export type TvResult =
  | { status: 'entered'; side: 'long' | 'short'; qty: number; stop: number; target?: number }
  | { status: 'flattened'; reason: string }
  | { status: 'duplicate' | 'ignored' | 'rejected'; reason: string };

const DEDUPE = 500;

/** 'BINANCE:BTCUSDT.P' → 'BTCUSDT.P', case-insensitive comparison key. */
export function tvSymbolKey(s: string): string {
  const t = s.trim();
  const i = t.lastIndexOf(':');
  return (i >= 0 ? t.slice(i + 1) : t).toUpperCase();
}

const pos = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0;

/** Validates an IPC payload into a TvSignal (undefined when malformed). */
export function asTvSignal(x: unknown): TvSignal | undefined {
  if (!x || typeof x !== 'object') return undefined;
  const o = x as Record<string, unknown>;
  const action = o.action;
  if (action !== 'buy' && action !== 'sell' && action !== 'close' && action !== 'flat') return undefined;
  if (typeof o.id !== 'string' || !o.id) return undefined;
  const s: TvSignal = { id: o.id.slice(0, 128), ts: typeof o.ts === 'number' && Number.isFinite(o.ts) ? o.ts : Date.now(), action };
  if (typeof o.symbol === 'string' && o.symbol.trim()) s.symbol = o.symbol.trim().slice(0, 64);
  if (pos(o.qty)) s.qty = o.qty;
  if (pos(o.sl)) s.sl = o.sl;
  if (pos(o.tp)) s.tp = o.tp;
  if (pos(o.price)) s.price = o.price;
  if (typeof o.comment === 'string' && o.comment) s.comment = o.comment.slice(0, 200);
  return s;
}

export class TvSignalSource {
  readonly source: string;
  private readonly seen = new Set<string>();
  private readonly order: string[] = [];

  constructor(private readonly deps: TvSignalDeps) {
    this.source = deps.source ?? TV_SOURCE;
  }

  private router(): TvRouter | undefined {
    const r = this.deps.router;
    return typeof r === 'function' ? r() : r;
  }

  private remember(id: string): boolean {
    if (this.seen.has(id)) return false;
    this.seen.add(id);
    this.order.push(id);
    if (this.order.length > DEDUPE) this.seen.delete(this.order.shift()!);
    return true;
  }

  private reject(reason: string): TvResult {
    this.deps.notify(`TradingView alert rejected: ${reason}`);
    return { status: 'rejected', reason };
  }

  /** Round to the tick grid, away from the entry (so the stop never gets tighter than asked). */
  private roundStop(p: number, side: 'long' | 'short', tick: number | undefined): number {
    if (!tick || !(tick > 0)) return p;
    const n = p / tick;
    const r = side === 'long' ? Math.floor(n + 1e-9) : Math.ceil(n - 1e-9);
    return Number((r * tick).toFixed(10));
  }

  handle(input: unknown): TvResult {
    const sig = asTvSignal(input);
    if (!sig) return this.reject('malformed signal');
    if (!this.remember(sig.id)) return { status: 'duplicate', reason: `duplicate alert ${sig.id}` };

    const chart = this.deps.chartSymbol();
    if (sig.symbol && tvSymbolKey(sig.symbol) !== tvSymbolKey(chart)) {
      const reason = `alert for ${sig.symbol} ignored (chart is ${chart || '—'})`;
      this.deps.notify(`TradingView: ${reason}`);
      return { status: 'ignored', reason };
    }
    const router = this.router();
    if (!router) return this.reject('no data feed connected');
    const b = router.for(this.source);
    const tag = `tv${sig.comment ? `:${sig.comment.slice(0, 40)}` : ''}`;

    if (sig.action === 'close' || sig.action === 'flat') {
      const reason = `TradingView ${sig.action}${sig.comment ? ` (${sig.comment})` : ''}`;
      b.flatten(reason);
      this.deps.notify(`${reason} → flatten`);
      return { status: 'flattened', reason };
    }

    const side: 'long' | 'short' = sig.action === 'buy' ? 'long' : 'short';
    const open = (b.position as { side?: string } | undefined)?.side;
    if (open === side) return { status: 'ignored', reason: `already ${side}` };
    if (open === 'long' || open === 'short') {
      const reason = `TradingView ${sig.action} while ${open}: flattened (no automatic reversal — the next alert can enter)`;
      b.flatten(reason);
      this.deps.notify(reason);
      return { status: 'flattened', reason };
    }

    const d = this.deps.defaults;
    const qty = sig.qty ?? d.qty;
    if (!pos(qty)) return this.reject('no quantity (alert has none and the default is not set)');
    if (d.maxQty !== undefined && qty > d.maxQty) return this.reject(`qty ${qty} exceeds the maximum ${d.maxQty}`);

    const ref = this.deps.lastPrice() ?? sig.price;
    const below = side === 'long';
    let stop = sig.sl;
    if (stop === undefined && pos(ref)) {
      const tick = this.deps.tickSize?.();
      if (pos(d.stopTicks) && pos(tick)) stop = this.roundStop(below ? ref - d.stopTicks * tick : ref + d.stopTicks * tick, side, tick);
      else if (pos(d.stopPct)) stop = this.roundStop(below ? ref * (1 - d.stopPct / 100) : ref * (1 + d.stopPct / 100), side, tick);
    }
    if (!pos(stop)) return this.reject(`${sig.action} without a stop: the alert has no sl and no default stop could be computed${pos(ref) ? '' : ' (no price yet)'}`);
    if (pos(ref) && (below ? stop >= ref : stop <= ref)) return this.reject(`stop ${stop} is on the wrong side of the price ${ref} for a ${side}`);
    const target = sig.tp;
    if (target !== undefined && pos(ref) && (below ? target <= ref : target >= ref)) return this.reject(`target ${target} is on the wrong side of the price ${ref} for a ${side}`);

    const why = b.enterChecked(side, qty, stop, target, tag);
    if (why) return this.reject(why);
    this.deps.notify(`TradingView ${sig.action.toUpperCase()} ${qty} ${chart} · SL ${stop}${target !== undefined ? ` · TP ${target}` : ''}`);
    return target === undefined ? { status: 'entered', side, qty, stop } : { status: 'entered', side, qty, stop, target };
  }
}

/**
 * The alert message to paste into TradingView (Alert → Message), with "Webhook URL" set to the tunnel URL
 * ending in /tv. Replace PASTE_PASSPHRASE_HERE with the passphrase shown in TradeMax. For an indicator /
 * price alert (no strategy) replace "{{strategy.order.action}}" with "buy" or "sell" (or "close") and
 * "{{strategy.order.contracts}}" with a number; unsubstituted {{…}} values are treated as missing.
 * Optional fields: "sl" / "tp" as prices (e.g. from {{plot("Stop")}}) — without "sl" TradeMax uses its default
 * protective stop.
 */
export const TV_ALERT_TEMPLATE = `{
  "passphrase": "PASTE_PASSPHRASE_HERE",
  "id": "{{strategy.order.id}}-{{timenow}}",
  "symbol": "{{exchange}}:{{ticker}}",
  "action": "{{strategy.order.action}}",
  "market_position": "{{strategy.market_position}}",
  "qty": "{{strategy.order.contracts}}",
  "price": "{{close}}",
  "comment": "{{strategy.order.comment}}"
}`;
