import { FeedBase } from './feed';
import { BridgeLink, parseHello } from './bridgeProtocol';
import { Trade } from '../core/types';
import { helloVersion, MT5_REINSTALL, mt5Data, Mt5Symbol } from './mt5Data';

/** Status of the desktop app's MT5 listener (127.0.0.1:8766). */
export interface Mt5ListenerStatus {
  listening: boolean;
  port: number;
  error?: string;
  /** Open EA connections. */
  connections: number;
  /** Connection whose lines are forwarded (the most recent one). */
  active?: { id: number; since: number; lastMsgAt: number; hello?: string };
}

export interface Mt5DesktopApi {
  onMt5(cb: (line: string) => void): () => void;
  mt5Send?(line: string): Promise<boolean>;
  mt5Status?(): Promise<Mt5ListenerStatus>;
  onMt5Conn?(cb: (e: { connected: boolean; id: number }) => void): () => void;
}

export function mt5Api(): Mt5DesktopApi | undefined {
  return typeof window === 'undefined' ? undefined : (window as unknown as { trademaxDesktop?: Mt5DesktopApi }).trademaxDesktop;
}

/**
 * MetaTrader 5 bridge (desktop app only). Pair with bridges/mt5/TradeMaxBridge.mq5 attached to an MT5 chart;
 * the EA connects to 127.0.0.1:8766 (it is the TCP client and reconnects on a timer), the desktop shell
 * forwards each JSON line here and writes our commands back to the EA.
 * v1 EAs: {t:"trade"} / {t:"book"} only. v2 EAs: hello (symbol, digits, tick size/value) + history (recent
 * ticks with buy/sell flags, M1 candles), ping heartbeats, and order commands when the EA input
 * "Allow order commands from TradeMax" is on. On start we ask the EA to resend hello + history (`resync`).
 * Note: exchange-traded symbols (futures/stocks) carry real volume and buy/sell flags; forex/CFD symbols
 * only have quotes, so the v2 EA streams bid changes as 1-lot "quote ticks" (tick rule) — an approximation.
 *
 * Two modes:
 *  - chart: the EA's own chart symbol (or 'MT5' = whatever the EA is on). Hello / history / live / orders as above.
 *  - symbol (v3 EA): any other MT5 symbol. The feed subscribes to it, loads its M1 candles and recent ticks through
 *    the data API, replays them to the app as a bridge history, then streams the EA's "sym"-tagged live ticks and
 *    depth. Read-only: its hello says orders are not allowed (the EA trades only its chart symbol anyway).
 */
export class Mt5BridgeFeed extends FeedBase {
  readonly name = 'MetaTrader 5 bridge';
  readonly hasDepth = true;
  readonly bridge: BridgeLink;
  private offs: Array<() => void> = [];
  private stale?: ReturnType<typeof setInterval>;
  /** Between start() and stop(); hello callbacks outside that window are ignored. */
  private running = false;
  /** Data (or a hello) seen since the last (re)connect. */
  private live = false;
  /** chart = the EA's own chart symbol; symbol = another MT5 symbol through the v3 data API; pending = EA unknown yet. */
  mode: 'pending' | 'chart' | 'symbol' = 'pending';
  /** Symbol mode: history load generation (a newer load or stop() cancels an older one). */
  private bootGen = 0;
  private booting = false;
  /** Symbol mode: live trades that arrived while the history was loading. */
  private early: Trade[] = [];
  private refresh?: ReturnType<typeof setInterval>;

  constructor(
    readonly symbol = 'MT5',
    readonly rowSizeHint = 0.25,
  ) {
    super();
    this.bridge = new BridgeLink('mt5', (line) => {
      const api = mt5Api();
      if (!api?.mt5Send || !this.bridge.connected) return false;
      void api.mt5Send(line);
      return true;
    });
    // Registered once here: BridgeLink has no unsubscribe, so registering per start() would stack handlers.
    this.bridge.onHello((h) => {
      if (!this.running) return;
      this.live = true;
      this.emitStatus('live', `MT5 ${h.symbol}${h.mode === 'quote' ? ' (quote ticks — no exchange volume)' : ''}`);
    });
  }

  start(): void {
    const api = mt5Api();
    if (!api) return this.emitStatus('error', 'MT5 bridge needs the TradeMax desktop app');
    this.emitStatus('connecting', 'waiting for the MT5 EA on 127.0.0.1:8766');
    this.running = true;
    this.live = false;
    this.offs.push(
      api.onMt5((line) => {
        let m: unknown;
        try {
          m = JSON.parse(line);
        } catch {
          return;
        }
        const o0 = m as { t?: unknown; sym?: unknown } | null;
        if (!o0 || typeof o0.t !== 'string' || o0.t.endsWith('-res')) return; // data replies: the data client
        if (o0.t === 'hello') {
          const h = parseHello(m);
          if (this.mode === 'pending' && h) this.decide(h.symbol, helloVersion(line));
          if (this.mode === 'symbol') {
            // EA (re)connected or resynced: its chart history is not ours — reload this symbol instead.
            this.bridge.handle({ t: 'ping' });
            if (helloVersion(line) >= 3) void this.bootSymbol(line);
            else this.emitStatus('error', MT5_REINSTALL);
            return;
          }
        }
        if (this.mode === 'pending') return;
        if (this.mode === 'symbol') {
          if (o0.t === 'ping' || o0.t === 'pong') {
            this.bridge.handle(m);
            return;
          }
          if (o0.sym !== this.symbol || (o0.t !== 'trade' && o0.t !== 'book')) return; // other symbols, chart history, exec events
          const rest = { ...(m as Record<string, unknown>) };
          delete rest.sym;
          m = rest;
          if (this.booting && o0.t === 'trade') {
            for (const o of this.bridge.handle(m)) if (o.k === 'trade' && this.early.length < 20_000) this.early.push(o.trade);
            return;
          }
        } else if (o0.sym !== undefined) return; // chart mode: another symbol's tagged live data
        for (const o of this.bridge.handle(m)) {
          if (o.k === 'trade') {
            if (!this.live) {
              this.live = true;
              this.emitStatus('live', this.bridge.hello ? `MT5 ${this.bridge.hello.symbol}` : undefined);
            }
            this.emitTrade(o.trade);
          } else this.emitBook(o.book);
        }
      }),
    );
    if (api.onMt5Conn)
      this.offs.push(
        api.onMt5Conn((e) => {
          if (e.connected) {
            this.bridge.setConnected(true);
            this.emitStatus('connecting', 'MT5 EA connected — waiting for hello / data');
          } else {
            this.bridge.setConnected(false, 'EA disconnected');
            this.live = false;
            this.emitStatus('reconnecting', 'MT5 EA disconnected — the EA reconnects on its timer');
          }
        }),
      );
    if (this.symbol === 'MT5' || !this.symbol.trim()) this.mode = 'chart';
    // Already-connected EA: ask it to resend hello + history (v1 EAs ignore it), or load this symbol (symbol mode).
    void api.mt5Status?.().then((st) => {
      if (!this.running) return;
      if (st.active) {
        this.bridge.setConnected(true);
        if (this.mode === 'pending') {
          let sym = '';
          try {
            sym = String((JSON.parse(st.active.hello ?? '{}') as { symbol?: unknown }).symbol ?? '');
          } catch {
            /* unreadable hello */
          }
          // No hello yet (v1 EA): chart mode, as before.
          this.decide(sym || this.symbol, helloVersion(st.active.hello));
        }
        if (this.mode === 'symbol') {
          if (helloVersion(st.active.hello) >= 3) void this.bootSymbol(st.active.hello);
          else this.emitStatus('error', MT5_REINSTALL);
          return;
        }
        this.bridge.send({ t: 'resync' });
        this.bridge.send({ t: 'accounts' });
      } else if (st.error) this.emitStatus('error', `MT5 listener: ${st.error}`);
    });
    // Symbol mode keeps its EA subscription alive (the EA drops a subscription after 90 s without a refresh).
    this.refresh = setInterval(() => {
      if (this.mode === 'symbol' && this.bridge.connected) mt5Data()?.subscribe([this.symbol]);
    }, 20_000);
    // v2 EAs ping every few seconds: silence while "connected" = stale. Ask the EA to resync (hello + history fills
    // the gap) at most every 30 s instead of only reporting it; it answers as soon as MT5 runs its timer again.
    let lastResync = 0;
    this.stale = setInterval(() => {
      const hb = this.bridge.hello?.hbMs;
      const silent = Date.now() - this.bridge.lastMsgAt;
      if (hb && this.bridge.connected && silent > Math.max(10_000, 4 * hb)) {
        this.live = false;
        this.emitStatus('reconnecting', `no message from the MT5 EA for ${Math.round(silent / 1000)}s — asking it to resync`);
        if (Date.now() - lastResync > 30_000) {
          lastResync = Date.now();
          if (this.mode === 'symbol') void this.bootSymbol();
          else this.bridge.send({ t: 'resync' });
        }
      }
    }, 5000);
  }

  /** Chart mode if `eaSymbol` is this feed's symbol (or the EA is too old for the data API), else symbol mode. */
  private decide(eaSymbol: string, version: number): void {
    this.mode = eaSymbol === this.symbol || version < 3 ? 'chart' : 'symbol';
    if (this.mode === 'chart' && eaSymbol !== this.symbol && version > 0 && version < 3)
      this.emitStatus('connecting', `MT5 EA is on ${eaSymbol} and has no data API for ${this.symbol} — ${MT5_REINSTALL}`);
  }

  /**
   * Symbol mode: subscribe, load 2 days of M1 candles + 4 h of ticks through the data API and hand them to the app as
   * a bridge hello + history (so the chart backfills exactly like the EA's own symbol), then flush the live ticks that
   * arrived meanwhile.
   */
  private async bootSymbol(helloLine?: string): Promise<void> {
    const client = mt5Data();
    if (!client || !this.running) return;
    const gen = ++this.bootGen;
    this.booting = true;
    this.early = [];
    this.live = false;
    this.emitStatus('connecting', `MT5 ${this.symbol}: loading candles and ticks…`);
    try {
      client.subscribe([this.symbol]);
      let hbMs = this.bridge.hello?.hbMs ?? 5000;
      try {
        const eh = JSON.parse(helloLine ?? '{}') as { hbMs?: unknown };
        if (typeof eh.hbMs === 'number' && eh.hbMs > 0) hbMs = eh.hbMs;
      } catch {
        /* default heartbeat */
      }
      let info: Mt5Symbol | undefined;
      try {
        info = (await client.symbols()).find((s) => s.symbol === this.symbol);
      } catch {
        /* the symbol list is optional: candles / ticks still say whether the symbol exists */
      }
      const now = Date.now();
      const bars = await client.rates(this.symbol, 60_000, { from: now - 2 * 86_400_000, max: 5000 });
      const ticks = await client.ticks(this.symbol, { from: now - 4 * 3_600_000, max: 50_000 });
      if (gen !== this.bootGen || !this.running) return;
      const quote = info ? info.quote : ticks.mode === 'quote';
      this.bridge.handle({
        t: 'hello',
        v: 3,
        src: 'mt5',
        symbol: this.symbol,
        digits: info?.digits,
        point: info?.point || undefined,
        tickSize: info?.tickSize || undefined,
        tickValue: info?.tickValue || undefined,
        contractSize: info?.contractSize || undefined,
        mode: quote ? 'quote' : 'trade',
        hbMs,
        orders: { allowed: false },
      });
      this.bridge.handle({ t: 'hbars', tf: 60_000, stamp: 'open', d: bars.map((b) => [b.t, b.o, b.h, b.l, b.c, b.v]) });
      this.bridge.handle({ t: 'hticks', d: ticks.trades.map((t) => [t.ts, t.price, t.size, t.side === 'buy' ? 1 : -1]) });
      this.bridge.handle({ t: 'history-end', ticks: ticks.trades.length, bars: bars.length });
      const lastTs = ticks.trades.length ? ticks.trades[ticks.trades.length - 1].ts : 0;
      this.booting = false;
      for (const t of this.early) if (t.ts > lastTs) this.emitTrade(t);
      this.early = [];
      this.live = true;
      this.emitStatus('live', `MT5 ${this.symbol}${quote ? ' (quote ticks — no exchange volume)' : ''} · data API · view only`);
    } catch (e) {
      if (gen !== this.bootGen || !this.running) return;
      this.booting = false;
      this.emitStatus('error', `MT5 ${this.symbol}: ${String((e as Error)?.message ?? e)}`);
    }
  }

  stop(): void {
    this.running = false;
    this.bootGen++;
    this.booting = false;
    this.early = [];
    if (this.mode === 'symbol') mt5Data()?.subscribe([this.symbol], false);
    for (const off of this.offs) off();
    this.offs = [];
    clearInterval(this.stale);
    clearInterval(this.refresh);
    this.bridge.setConnected(false, 'stopped');
    this.emitStatus('stopped');
  }
}
