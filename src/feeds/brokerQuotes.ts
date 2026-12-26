/**
 * Live bid / ask for Broker Hedge (src/ui/brokerHedgeMount.ts), from the most accurate source each broker has:
 *  - MT5 (any broker, desktop app): the TradeMaxBridge EA's read-only "spec" — the account's own bid / ask, swap, margin,
 *    stop-out and the commission it really paid (src/feeds/mt5Data.ts). This is the only source of Exness prices.
 *  - Weltrade public socket (wss://ws.weltradecharts.com, the same ticks as Weltrade's web chart): RAW_SPREAD account
 *    bid / ask (the _r symbols). Commission and swap are not published there.
 *  - Deriv public API (ticks with bid / ask): Deriv's own quote. Deriv MT5 (CFD) accounts can quote a different spread;
 *    read those with MT5.
 * One socket per broker; switching the symbol re-subscribes. Read-only: nothing here can trade.
 */
import { DERIV_PUBLIC_WS, parseDerivTick } from './deriv';
import { parseWeltradeTick, weltradeWsUrl } from './weltrade';
import { mt5Data, type Mt5Spec } from './mt5Data';

export interface LiveQuote {
  bid: number;
  ask: number;
  ts: number;
  src: 'public' | 'mt5';
}
type Cb = (q: LiveQuote) => void;

/** A socket that subscribes to one symbol and reconnects (5 s) while open. */
export class QuoteSocket {
  private ws?: WebSocket;
  private sym = '';
  private closed = false;
  private timer?: ReturnType<typeof setTimeout>;
  status = 'idle';
  constructor(
    private readonly url: () => string,
    private readonly sub: (sym: string) => string,
    private readonly parse: (msg: unknown) => { symbol?: string; bid?: number; ask?: number; ts: number } | undefined,
    private readonly cb: Cb,
  ) {}
  set(sym: string): void {
    if (sym === this.sym && this.ws) return;
    this.sym = sym;
    clearTimeout(this.timer);
    const old = this.ws;
    this.ws = undefined;
    old?.close();
    if (sym) this.open();
  }
  private open(): void {
    if (this.closed || this.ws || !this.sym || typeof WebSocket === 'undefined') return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url());
    } catch {
      this.status = 'cannot connect';
      return this.retry();
    }
    this.ws = ws;
    this.status = 'connecting';
    const sym = this.sym;
    ws.onopen = () => {
      this.status = 'live';
      ws.send(this.sub(sym));
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws) return; // the previous symbol's socket, still closing
      let m: unknown;
      try {
        m = JSON.parse(String(e.data));
      } catch {
        return;
      }
      const t = this.parse(m);
      if (!t || !(Number(t.bid) > 0) || !(Number(t.ask) > 0) || (t.symbol && t.symbol !== sym)) return;
      this.cb({ bid: Number(t.bid), ask: Number(t.ask), ts: t.ts, src: 'public' });
    };
    ws.onclose = () => {
      if (this.ws === ws) {
        this.ws = undefined;
        this.status = 'reconnecting';
        this.retry();
      }
    };
    ws.onerror = () => ws.close();
  }
  private retry(): void {
    clearTimeout(this.timer);
    if (!this.closed) this.timer = setTimeout(() => this.open(), 5000);
  }
  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    const old = this.ws;
    this.ws = undefined;
    old?.close();
  }
}

export const weltradeQuotes = (cb: Cb) => new QuoteSocket(weltradeWsUrl, (s) => JSON.stringify({ event: 's', data: [s] }), (m) => parseWeltradeTick(m), cb);
export const derivQuotes = (cb: Cb) =>
  new QuoteSocket(() => DERIV_PUBLIC_WS, (s) => JSON.stringify({ ticks_history: s, style: 'ticks', count: 1, end: 'latest', adjust_start_time: 1, subscribe: 1 }), (m) => parseDerivTick(m), cb);

/** MT5 is reachable here (desktop app with the bridge API). */
export const mt5Available = () => !!mt5Data();

/** Polls the MT5 spec of one symbol every `ms` while running; errors go to `onErr`. */
export function pollMt5Spec(symbol: string, onSpec: (s: Mt5Spec) => void, onErr: (e: string) => void, ms = 3000): () => void {
  let stop = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = async () => {
    const c = mt5Data();
    if (!c) return onErr('MT5 needs the TradeMax desktop app with the MT5 bridge (Tools → Bridges → MetaTrader 5).');
    try {
      const s = await c.spec(symbol);
      if (!stop) onSpec(s);
    } catch (e) {
      if (!stop) onErr(String((e as Error)?.message ?? e));
    }
    if (!stop) timer = setTimeout(tick, ms);
  };
  void tick();
  return () => {
    stop = true;
    clearTimeout(timer);
  };
}

/** Which broker an MT5 account belongs to, from its company / server name. */
export function brokerOfMt5(s: Pick<Mt5Spec, 'company' | 'server'>): 'deriv' | 'weltrade' | 'exness' | undefined {
  const t = `${s.company} ${s.server}`.toLowerCase();
  if (t.includes('exness')) return 'exness';
  if (t.includes('weltrade')) return 'weltrade';
  if (t.includes('deriv')) return 'deriv';
  return undefined;
}
