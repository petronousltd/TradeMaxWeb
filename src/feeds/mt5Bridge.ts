import { FeedBase } from './feed';
import { BridgeLink, parseHello } from './bridgeProtocol';
import type { BridgeHello } from './bridgeProtocol';
import { helloVersion, MT5_REINSTALL, mt5Data, mt5HistoryPlan, Mt5Symbol } from './mt5Data';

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
 * Two modes (v3 EA = data API):
 *  - chart: the EA's own chart symbol (or 'MT5' = whatever the EA is on). Its hello (orders, accounts) is used as is;
 *    with a v3 EA the EA's short history (2 days of M1) is replaced by candles at the chart's own timeframe from the
 *    data API (≈ 1,500 chart bars) + recent ticks — and kept as the fallback if the API fails.
 *  - symbol: any other MT5 symbol. The feed announces it (view-only hello: orders not allowed), subscribes to its live
 *    ticks / depth ("sym"-tagged by the EA) and loads its history through the data API the same way.
 * History order: candles first (they always backfill the chart), then up to 2 h of ticks (optional — a symbol whose
 * tick history is still downloading backfills with candles only and says so).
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
  /** History load generation (a newer load or stop() cancels an older one). */
  private loadGen = 0;
  /** Chart mode: the EA's own history is being replaced by the data API's; its messages are held as the fallback. */
  private apiHist = false;
  private held: unknown[] = [];
  private refresh?: ReturnType<typeof setInterval>;

  constructor(
    readonly symbol = 'MT5',
    readonly rowSizeHint = 0.25,
    /** The chart's timeframe (history is loaded at it). */
    private readonly chartTf: () => number = () => 60_000,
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
          const v = helloVersion(line);
          if (this.mode === 'pending' && h) this.decide(h.symbol, v);
          if (this.mode === 'symbol') {
            // EA (re)connected or resynced: its chart history is not ours — reload this symbol instead.
            this.bridge.handle({ t: 'ping' });
            if (v >= 3) void this.loadSymbol(line);
            else this.emitStatus('error', MT5_REINSTALL);
            return;
          }
          if (this.mode === 'chart' && h && v >= 3) {
            // The real hello (orders, accounts) opens the app's backfill; the history comes from the data API.
            this.held = [];
            this.apiHist = true;
            this.bridge.handle(m);
            void this.loadChart(h);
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
        } else {
          if (o0.sym !== undefined) return; // chart mode: another symbol's tagged live data
          if (this.apiHist && (o0.t === 'hbars' || o0.t === 'hticks' || o0.t === 'hclusters' || o0.t === 'history-end')) {
            if (this.held.length < 2000) this.held.push(m);
            return;
          }
        }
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
            this.loadGen++;
            this.apiHist = false;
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
          if (helloVersion(st.active.hello) >= 3) void this.loadSymbol(st.active.hello);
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
    // The EA pings every few seconds: silence while "connected" = stale. Ask it to resync (hello + history fills the
    // gap) at most every 30 s instead of only reporting it; it answers as soon as MT5 runs its timer again.
    let lastResync = 0;
    this.stale = setInterval(() => {
      const hb = this.bridge.hello?.hbMs;
      const silent = Date.now() - this.bridge.lastMsgAt;
      if (hb && this.bridge.connected && silent > Math.max(10_000, 4 * hb)) {
        this.live = false;
        this.emitStatus('reconnecting', `no message from the MT5 EA for ${Math.round(silent / 1000)}s — asking it to resync`);
        if (Date.now() - lastResync > 30_000) {
          lastResync = Date.now();
          if (this.mode === 'symbol') void this.loadSymbol();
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
   * Candles at the chart's timeframe (always), then recent ticks (optional). Throws only if the candles fail.
   * Returns null when a newer load / stop() superseded this one.
   */
  private async loadHistory(symbol: string, gen: number): Promise<{ bars: number[][]; tfMs: number; ticks: number[][]; quote?: boolean; note: string } | null> {
    const client = mt5Data();
    if (!client) throw new Error('MT5 data needs the TradeMax desktop app');
    const plan = mt5HistoryPlan(this.chartTf());
    this.emitStatus('connecting', `MT5 ${symbol}: loading ${plan.count.toLocaleString()} candles…`);
    const bars = await client.rates(symbol, plan.tfMs, { max: plan.count, idleMs: 45_000 });
    if (gen !== this.loadGen || !this.running) return null;
    if (!bars.length) throw new Error(`MT5 has no candles for ${symbol} yet — open its chart in MT5 once (or wait for the history download) and reconnect`);
    this.emitStatus('connecting', `MT5 ${symbol}: ${bars.length.toLocaleString()} candles loaded — loading recent ticks…`);
    let ticks: number[][] = [];
    let quote: boolean | undefined;
    let note = '';
    try {
      const r = await client.ticks(symbol, { from: Date.now() - 2 * 3_600_000, max: 30_000, idleMs: 60_000 });
      ticks = r.trades.map((t) => [t.ts, t.price, t.size, t.side === 'buy' ? 1 : -1]);
      quote = r.mode === 'quote';
    } catch (e) {
      note = ` · candles only (ticks: ${String((e as Error)?.message ?? e)})`;
    }
    if (gen !== this.loadGen || !this.running) return null;
    return { bars: bars.map((b) => [b.t, b.o, b.h, b.l, b.c, b.v]), tfMs: plan.tfMs, ticks, quote, note };
  }

  private inject(h: { bars: number[][]; tfMs: number; ticks: number[][] }): void {
    this.bridge.handle({ t: 'hbars', tf: h.tfMs, stamp: 'open', d: h.bars });
    if (h.ticks.length) this.bridge.handle({ t: 'hticks', d: h.ticks });
    this.bridge.handle({ t: 'history-end', ticks: h.ticks.length, bars: h.bars.length });
  }

  /** Chart mode (v3 EA): replace the EA's 2-day M1 history with the chart-timeframe history; fall back to the EA's. */
  private async loadChart(hello: BridgeHello): Promise<void> {
    const gen = ++this.loadGen;
    try {
      const r = await this.loadHistory(hello.symbol, gen);
      if (!r) return;
      this.apiHist = false;
      this.held = [];
      this.inject(r);
      this.live = true;
      this.emitStatus('live', `MT5 ${hello.symbol}${hello.mode === 'quote' ? ' (quote ticks — no exchange volume)' : ''} · ${r.bars.length.toLocaleString()} candles${r.note}`);
    } catch (e) {
      if (gen !== this.loadGen || !this.running) return;
      // The EA's own history (held) still backfills the chart.
      this.apiHist = false;
      const held = this.held;
      this.held = [];
      for (const x of held) this.bridge.handle(x);
      this.emitStatus('live', `MT5 ${hello.symbol} · EA history only (data API: ${String((e as Error)?.message ?? e)})`);
    }
  }

  /**
   * Symbol mode: announce the symbol (view-only hello — the app parks live prints from here on), subscribe to its live
   * ticks / depth, then load its history through the data API.
   */
  private async loadSymbol(helloLine?: string): Promise<void> {
    const client = mt5Data();
    if (!client || !this.running) return;
    const gen = ++this.loadGen;
    this.live = false;
    this.emitStatus('connecting', `MT5 ${this.symbol}: reading symbol details…`);
    try {
      let hbMs = this.bridge.hello?.hbMs ?? 5000;
      try {
        const eh = JSON.parse(helloLine ?? '{}') as { hbMs?: unknown };
        if (typeof eh.hbMs === 'number' && eh.hbMs > 0) hbMs = eh.hbMs;
      } catch {
        /* default heartbeat */
      }
      let info: Mt5Symbol | undefined;
      let listed: Mt5Symbol[] = [];
      try {
        listed = await client.symbols();
        info = listed.find((s) => s.symbol === this.symbol);
      } catch {
        /* the symbol list is optional: candles still say whether the symbol exists */
      }
      if (gen !== this.loadGen || !this.running) return;
      // Another terminal / account (e.g. ETHUSD from an Exness terminal, now on MetaQuotes-Demo): show the EA's own
      // chart symbol instead of failing. A symbol outside Market Watch can still exist, so only an empty answer from
      // the candle request below is final.
      if (listed.length && !info && !(await this.symbolExists(client, gen))) return;
      if (gen !== this.loadGen || !this.running) return;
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
        mode: info?.quote === false ? 'trade' : 'quote',
        hbMs,
        orders: { allowed: false },
      });
      client.subscribe([this.symbol]);
      const r = await this.loadHistory(this.symbol, gen);
      if (!r) return;
      this.inject(r);
      this.live = true;
      this.emitStatus('live', `MT5 ${this.symbol}${info?.quote === false ? '' : ' (quote ticks — no exchange volume)'} · ${r.bars.length.toLocaleString()} candles${r.note} · data API · view only`);
    } catch (e) {
      if (gen !== this.loadGen || !this.running) return;
      // Close the history the hello opened, so live prints are not parked forever.
      this.bridge.handle({ t: 'history-end', ticks: 0, bars: 0 });
      const msg = String((e as Error)?.message ?? e);
      if (/unknown symbol/i.test(msg)) return this.toChartSymbol(`${this.symbol} is not available in this MT5 terminal`);
      this.emitStatus('error', `MT5 ${this.symbol}: ${msg}`);
    }
  }

  /** Asks the EA whether a symbol outside Market Watch exists (one candle); falls back to the chart symbol if not. */
  private async symbolExists(client: NonNullable<ReturnType<typeof mt5Data>>, gen: number): Promise<boolean> {
    try {
      await client.rates(this.symbol, 60_000, { max: 1, idleMs: 20_000 });
      return true;
    } catch (e) {
      if (gen !== this.loadGen || !this.running) return false;
      if (!/unknown symbol/i.test(String((e as Error)?.message ?? e))) return true; // e.g. still downloading: try anyway
      this.toChartSymbol(`${this.symbol} is not in this MT5 terminal's symbols`);
      return false;
    }
  }

  /**
   * The symbol does not exist on this terminal / account: switch to the EA's own chart symbol. The EA's hello then
   * names it and the app restarts the feed on that instrument (Bridge instrument … feed restarted).
   */
  private toChartSymbol(reason: string): void {
    mt5Data()?.subscribe([this.symbol], false);
    this.mode = 'chart';
    this.emitStatus('connecting', `${reason} — switching to the EA's chart symbol (pick another one from the symbol list)`);
    this.bridge.send({ t: 'resync' });
    this.bridge.send({ t: 'accounts' });
  }

  stop(): void {
    this.running = false;
    this.loadGen++;
    this.apiHist = false;
    this.held = [];
    if (this.mode === 'symbol') mt5Data()?.subscribe([this.symbol], false);
    for (const off of this.offs) off();
    this.offs = [];
    clearInterval(this.stale);
    clearInterval(this.refresh);
    this.bridge.setConnected(false, 'stopped');
    this.emitStatus('stopped');
  }
}
