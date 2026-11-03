import { FeedBase } from './feed';
import { BridgeLink } from './bridgeProtocol';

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
    // Already-connected EA: ask it to resend hello + history (v1 EAs ignore it).
    void api.mt5Status?.().then((st) => {
      if (st.active) {
        this.bridge.setConnected(true);
        this.bridge.send({ t: 'resync' });
        this.bridge.send({ t: 'accounts' });
      } else if (st.error) this.emitStatus('error', `MT5 listener: ${st.error}`);
    });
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
          this.bridge.send({ t: 'resync' });
        }
      }
    }, 5000);
  }

  stop(): void {
    this.running = false;
    for (const off of this.offs) off();
    this.offs = [];
    clearInterval(this.stale);
    this.bridge.setConnected(false, 'stopped');
    this.emitStatus('stopped');
  }
}
