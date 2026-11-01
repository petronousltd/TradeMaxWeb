import { ReconnectingSocket } from '../feeds/feed';

export type LiqVenue = 'binance' | 'bybit' | 'okx';

export interface Liquidation {
  ts: number;
  symbol: string;
  /** Which side was forced out: a forced SELL closes a long, a forced BUY closes a short. */
  liquidated: 'longs' | 'shorts';
  price: number;
  qty: number;
  usd: number;
  /** Exchange it happened on (undefined in data saved before multi-venue liquidations). */
  venue?: LiqVenue;
}

type Json = Record<string, unknown>;

/**
 * Binance USDⓈ-M `!forceOrder@arr` frame → liquidation for `symbol`. Binance pushes at most one liquidation per
 * symbol per second, so on its own it is a lower bound. `S` is the forced ORDER side: SELL closes a long.
 */
export function parseBinanceLiq(msg: unknown, symbol: string): Liquidation | undefined {
  const o = (msg as { data?: { o?: Record<string, string | number> } }).data?.o;
  if (!o || o.s !== symbol) return undefined;
  const price = Number(o.ap) || Number(o.p);
  const qty = Number(o.z) || Number(o.q);
  return { ts: Number(o.T), symbol: String(o.s), liquidated: o.S === 'SELL' ? 'longs' : 'shorts', price, qty, usd: price * qty, venue: 'binance' };
}

/**
 * Bybit v5 `allLiquidation.<SYM>` frame → liquidations (every one, not sampled). `S` is the POSITION side:
 * "Buy" = a long position was liquidated (Bybit docs) — the opposite convention to Binance.
 */
export function parseBybitLiq(msg: unknown, symbol: string): Liquidation[] {
  const m = msg as { topic?: string; data?: Json[] };
  if (m.topic !== `allLiquidation.${symbol}` || !Array.isArray(m.data)) return [];
  const out: Liquidation[] = [];
  for (const d of m.data) {
    const price = Number(d.p);
    const qty = Number(d.v);
    if (!(price > 0) || !(qty > 0)) continue;
    out.push({ ts: Number(d.T), symbol: String(d.s), liquidated: d.S === 'Buy' ? 'longs' : 'shorts', price, qty, usd: price * qty, venue: 'bybit' });
  }
  return out;
}

/**
 * OKX `liquidation-orders` (instType SWAP) frame → liquidations for `instId`. `posSide` is the liquidated position;
 * `sz` is in contracts, converted with the instrument's contract value (`ctVal`, e.g. 0.01 BTC for BTC-USDT-SWAP).
 */
export function parseOkxLiq(msg: unknown, instId: string, ctVal: number): Liquidation[] {
  const data = (msg as { arg?: { channel?: string }; data?: Json[] }).data;
  if ((msg as { arg?: { channel?: string } }).arg?.channel !== 'liquidation-orders' || !Array.isArray(data)) return [];
  const out: Liquidation[] = [];
  for (const row of data) {
    if (row.instId !== instId || !Array.isArray(row.details)) continue;
    for (const d of row.details as Json[]) {
      const price = Number(d.bkPx);
      const qty = Number(d.sz) * ctVal;
      if (!(price > 0) || !(qty > 0)) continue;
      const longs = d.posSide === 'long' || (d.posSide === 'net' && d.side === 'sell');
      out.push({ ts: Number(d.ts), symbol: instId, liquidated: longs ? 'longs' : 'shorts', price, qty, usd: price * qty, venue: 'okx' });
    }
  }
  return out;
}

/** Binance-style linear symbol → OKX perpetual instId (BTCUSDT → BTC-USDT-SWAP); undefined when not mappable. */
export function okxSwapId(symbol: string): string | undefined {
  const m = /^([A-Z0-9]+?)(USDT|USDC)$/.exec(symbol.toUpperCase());
  return m ? `${m[1]}-${m[2]}-SWAP` : undefined;
}

/**
 * Forced liquidations for one linear symbol, merged from three free public streams (no key):
 *  - Binance USDⓈ-M  `!forceOrder@arr` (sampled: ≤ 1 per symbol per second),
 *  - Bybit linear    `allLiquidation.<SYM>` (every liquidation),
 *  - OKX SWAP        `liquidation-orders` (every liquidation; contracts → base units).
 * Their sum is the closest free figure to total market liquidations (still a lower bound: other venues exist).
 * Liquidations are the clearest real-time footprint of over-leveraged (mostly retail) positioning being flushed.
 */
export class LiquidationStream {
  private readonly binance: ReconnectingSocket;
  private readonly bybit: ReconnectingSocket;
  private readonly okx: ReconnectingSocket;
  private readonly cbs: Array<(l: Liquidation) => void> = [];
  private bybitTopic?: string;
  private okxId?: string;
  private okxCtVal = 0;
  private pings: Array<ReturnType<typeof setInterval>> = [];

  constructor(private symbol: string) {
    this.binance = new ReconnectingSocket(() => 'wss://fstream.binance.com/market/stream?streams=!forceOrder@arr', {
      onMessage: (m) => {
        const l = parseBinanceLiq(m, this.symbol);
        if (l) this.emit(l);
      },
      onStatus: () => undefined,
    });
    this.bybit = new ReconnectingSocket(() => 'wss://stream.bybit.com/v5/public/linear', {
      onOpen: () => this.subscribeBybit(),
      onMessage: (m) => {
        for (const l of parseBybitLiq(m, this.symbol)) this.emit(l);
      },
      onStatus: () => undefined,
    });
    this.okx = new ReconnectingSocket(() => 'wss://ws.okx.com:8443/ws/v5/public', {
      onOpen: () => this.okx.send(JSON.stringify({ op: 'subscribe', args: [{ channel: 'liquidation-orders', instType: 'SWAP' }] })),
      onMessage: (m) => {
        if (this.okxId && this.okxCtVal > 0) for (const l of parseOkxLiq(m, this.okxId, this.okxCtVal)) this.emit(l);
      },
      onStatus: () => undefined,
    });
  }

  setSymbol(symbol: string): void {
    if (symbol === this.symbol) return;
    this.symbol = symbol;
    this.subscribeBybit();
    void this.loadOkx();
  }

  onLiquidation(cb: (l: Liquidation) => void): void {
    this.cbs.push(cb);
  }

  start(): void {
    this.binance.start();
    this.bybit.start();
    this.okx.start();
    void this.loadOkx();
    // Keep-alives: Bybit wants {"op":"ping"} within 20 s, OKX a text "ping" within 30 s.
    this.pings.push(setInterval(() => this.bybit.send('{"op":"ping"}'), 18_000), setInterval(() => this.okx.send('ping'), 25_000));
  }

  stop(): void {
    for (const p of this.pings) clearInterval(p);
    this.pings = [];
    this.binance.stop();
    this.bybit.stop();
    this.okx.stop();
  }

  private emit(l: Liquidation): void {
    for (const cb of this.cbs) cb(l);
  }

  private subscribeBybit(): void {
    const topic = `allLiquidation.${this.symbol}`;
    if (this.bybitTopic && this.bybitTopic !== topic) this.bybit.send(JSON.stringify({ op: 'unsubscribe', args: [this.bybitTopic] }));
    if (this.bybit.send(JSON.stringify({ op: 'subscribe', args: [topic] }))) this.bybitTopic = topic;
  }

  /** OKX instrument + contract value for the current symbol (sizes arrive in contracts). */
  private async loadOkx(): Promise<void> {
    const id = okxSwapId(this.symbol);
    this.okxId = id;
    this.okxCtVal = 0;
    if (!id) return;
    try {
      const r = await fetch(`https://www.okx.com/api/v5/public/instruments?instType=SWAP&instId=${encodeURIComponent(id)}`);
      const j = (await r.json()) as { data?: Array<{ ctVal?: string }> };
      const ct = Number(j.data?.[0]?.ctVal);
      if (this.okxId === id && ct > 0) this.okxCtVal = ct;
    } catch {
      /* OKX unreachable: Binance + Bybit still report */
    }
  }
}
