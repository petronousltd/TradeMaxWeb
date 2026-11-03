import { BookSnapshot, Trade } from '../core/types';

/** 'closed' = connected, but the market is shut (weekend / holiday): history is shown, no live ticks expected. */
export type FeedStatus = 'connecting' | 'live' | 'reconnecting' | 'stopped' | 'error' | 'done' | 'closed';

/**
 * Provider-agnostic market-data source. Adding a provider = implementing this interface;
 * nothing downstream (analytics, strategy, UI) knows which provider is active.
 */
export interface MarketFeed {
  readonly name: string;
  readonly symbol: string;
  /** Sensible footprint row size for this instrument. */
  readonly rowSizeHint: number;
  /** True if the feed delivers depth (DOM / heatmap / book absorption need it). */
  readonly hasDepth: boolean;
  /** Feed kind it was created for ('apex', 'tradingview', 'binance' …); set by createFeed. */
  feedKind?: string;
  onTrade(cb: (t: Trade) => void): void;
  onBook(cb: (b: BookSnapshot) => void): void;
  onStatus(cb: (s: FeedStatus, detail?: string) => void): void;
  start(): void;
  stop(): void;
}

export abstract class FeedBase implements MarketFeed {
  abstract readonly name: string;
  abstract readonly symbol: string;
  abstract readonly rowSizeHint: number;
  abstract readonly hasDepth: boolean;
  feedKind?: string;

  private readonly tradeCbs: Array<(t: Trade) => void> = [];
  private readonly bookCbs: Array<(b: BookSnapshot) => void> = [];
  private readonly statusCbs: Array<(s: FeedStatus, d?: string) => void> = [];

  onTrade(cb: (t: Trade) => void): void {
    this.tradeCbs.push(cb);
  }
  onBook(cb: (b: BookSnapshot) => void): void {
    this.bookCbs.push(cb);
  }
  onStatus(cb: (s: FeedStatus, d?: string) => void): void {
    this.statusCbs.push(cb);
  }

  // Each subscriber is isolated: one that throws must not starve the others or abort the frame being parsed.
  protected emitTrade(t: Trade): void {
    for (const cb of this.tradeCbs) this.safely('trade', () => cb(t));
  }
  protected emitBook(b: BookSnapshot): void {
    for (const cb of this.bookCbs) this.safely('book', () => cb(b));
  }
  protected emitStatus(s: FeedStatus, detail?: string): void {
    for (const cb of this.statusCbs) this.safely('status', () => cb(s, detail));
  }

  private readonly reported = new Set<string>();
  private safely(what: string, fn: () => void): void {
    try {
      fn();
    } catch (e) {
      // Logged once per feed and event kind: a subscriber that throws on every print would flood the console.
      if (!this.reported.has(what)) {
        this.reported.add(what);
        console.error(`[feed] ${what} subscriber threw (further errors suppressed):`, e);
      }
    }
  }

  abstract start(): void;
  abstract stop(): void;
}

/** One WebSocket with JSON parsing, exponential-backoff reconnect and an optional silence watchdog. */
export class ReconnectingSocket {
  private ws?: WebSocket;
  private stopped = true;
  private attempt = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private watchdog?: ReturnType<typeof setInterval>;
  private lastMsg = 0;
  private connectTimer?: ReturnType<typeof setTimeout>;
  private unwatchHost?: () => void;
  /** Silence watchdog; can be switched on later (e.g. once a bridge announces heartbeats). */
  private idleMs?: number;
  private handlerErrorLogged = false;

  constructor(
    private readonly url: () => string,
    private readonly handlers: {
      onOpen?: (ws: WebSocket) => void;
      onMessage: (data: unknown) => void;
      onStatus: (s: FeedStatus, detail?: string) => void;
      /**
       * Reconnect when no frame (data or pong) arrives for this long. Catches half-open sockets that
       * otherwise stay "live" forever. Leave unset for venues that legitimately go quiet (closed markets).
       */
      idleMs?: number;
      /** The current socket closed (before any reconnect is scheduled). */
      onClose?: () => void;
    },
  ) {
    this.idleMs = handlers.idleMs;
  }

  /** Sends a text frame on the open socket; false when not connected. */
  send(data: string): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(data);
      return true;
    } catch {
      return false;
    }
  }

  /** True while the socket is open. */
  get open(): boolean {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN;
  }

  /** Enables / changes / disables (undefined) the silence watchdog for the current and later connections. */
  setIdleMs(ms: number | undefined): void {
    this.idleMs = ms;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.armWatchdog(this.ws);
    else if (!ms) clearInterval(this.watchdog);
  }

  private armWatchdog(ws: WebSocket): void {
    clearInterval(this.watchdog);
    const idle = this.idleMs;
    if (idle)
      this.watchdog = setInterval(() => {
        if (ws === this.ws && ws.readyState === WebSocket.OPEN && Date.now() - this.lastMsg > idle) {
          this.handlers.onStatus('reconnecting', `no data for ${Math.round(idle / 1000)}s`);
          ws.close();
        }
      }, Math.min(idle, 5000));
  }

  start(): void {
    // Idempotent: a second start() (or stop→start) replaces the old socket instead of running two side by side.
    clearTimeout(this.timer);
    this.timer = undefined;
    const prev = this.ws;
    this.ws = undefined; // its onclose / late frames now no-op (ws !== this.ws)
    prev?.close();
    this.stopped = false;
    this.connect();
    this.watchHost();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    clearTimeout(this.connectTimer);
    clearInterval(this.watchdog);
    this.unwatchHost?.();
    this.unwatchHost = undefined;
    // Detach before closing: frames still in flight on the old socket must not reach subscribers after stop.
    const ws = this.ws;
    this.ws = undefined;
    if (ws) {
      ws.close();
      this.handlers.onClose?.(); // detached sockets skip onclose's handler call; bridges still need "disconnected"
    }
  }

  /**
   * Reconnect right away (backoff reset) when the network comes back or the PC wakes from sleep: a socket that
   * survived a sleep is usually half-open — "connected" but silent — and the backoff could otherwise be 30 s.
   */
  private watchHost(): void {
    if (this.unwatchHost) return;
    const kick = (why: string) => {
      if (this.stopped) return;
      this.attempt = 0;
      clearTimeout(this.timer);
      this.timer = undefined;
      const ws = this.ws;
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        this.handlers.onStatus('reconnecting', why);
        ws.close(); // onclose → retry() with attempt 0 (≈0.5 s)
      } else this.connect();
    };
    const onOnline = () => kick('network back — reconnecting');
    const onOffline = () => {
      if (!this.stopped) this.handlers.onStatus('reconnecting', 'network offline — waiting for it to come back');
    };
    const hasWin = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
    if (hasWin) {
      window.addEventListener('online', onOnline);
      window.addEventListener('offline', onOffline);
    }
    // Sleep / resume: timers stop while asleep, so a long wall-clock jump between beats means we just woke up.
    let lastBeat = Date.now();
    const beat = setInterval(() => {
      const now = Date.now();
      if (now - lastBeat > SLEEP_GAP_MS) kick(`resumed after a ${Math.round((now - lastBeat) / 1000)}s pause — reconnecting`);
      lastBeat = now;
    }, 5000);
    this.unwatchHost = () => {
      clearInterval(beat);
      if (hasWin) {
        window.removeEventListener('online', onOnline);
        window.removeEventListener('offline', onOffline);
      }
    };
  }

  /** Drop the current connection and reconnect with backoff (e.g. the venue asked us to reconnect). */
  reconnect(): void {
    if (!this.stopped) this.ws?.close();
  }

  private connect(): void {
    this.handlers.onStatus(this.attempt === 0 ? 'connecting' : 'reconnecting');
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url());
    } catch (e) {
      // Invalid URL / transient constructor failure — surface it instead of throwing out of start(), and keep
      // retrying on the normal backoff (the url() callback may resolve differently next time).
      this.ws = undefined;
      this.retry(undefined);
      this.handlers.onStatus('error', `cannot open socket: ${String(e)}`);
      return;
    }
    this.ws = ws;
    // A connect that hangs (stalled network, captive portal, dead proxy) is abandoned and retried.
    clearTimeout(this.connectTimer);
    this.connectTimer = setTimeout(() => {
      if (ws === this.ws && ws.readyState === WebSocket.CONNECTING) {
        this.handlers.onStatus('reconnecting', `no answer in ${CONNECT_TIMEOUT_MS / 1000}s`);
        ws.close();
        // Some runtimes never fire onclose for a socket that never opened: schedule the retry ourselves.
        if ((ws.readyState as number) !== WebSocket.CLOSED) this.retry(ws);
      }
    }, CONNECT_TIMEOUT_MS);
    ws.onopen = () => {
      if (ws !== this.ws) return; // replaced or stopped while connecting
      clearTimeout(this.connectTimer);
      this.attempt = 0;
      this.lastMsg = Date.now();
      this.handlers.onStatus('live');
      this.handlers.onOpen?.(ws);
      this.armWatchdog(ws);
    };
    ws.onmessage = (ev) => {
      if (ws !== this.ws) return; // late frame from a socket we already replaced
      this.lastMsg = Date.now();
      let msg: unknown;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : '');
      } catch {
        return; // ignore malformed / non-JSON frame (e.g. a plain "pong")
      }
      try {
        this.handlers.onMessage(msg);
      } catch (e) {
        // A frame the adapter cannot handle (unexpected shape) is dropped; the socket and later frames carry on.
        if (!this.handlerErrorLogged) {
          this.handlerErrorLogged = true;
          console.error('[feed] message handler threw (frame dropped, further errors suppressed):', e);
        }
      }
    };
    ws.onerror = () => {
      if (ws !== this.ws) return;
      // A close (and a retry) always follows: report it as a reconnect, not a hard error — repeated failures are
      // still reported as an error so a blocked endpoint does not look like a passing hiccup.
      if (this.attempt >= ERROR_AFTER_ATTEMPTS) this.handlers.onStatus('error', `websocket error after ${this.attempt} retries (blocked region, DNS, network or firewall?)`);
      else this.handlers.onStatus('reconnecting', 'connection error — retrying');
    };
    ws.onclose = () => {
      clearTimeout(this.connectTimer);
      if (ws === this.ws) this.handlers.onClose?.();
      this.retry(ws);
    };
  }

  /** Schedules the next attempt: exponential backoff 0.5 s → 30 s with ±20 % jitter (so retries do not bunch up). */
  private retry(ws: WebSocket | undefined): void {
    if (this.stopped || ws !== this.ws || this.timer !== undefined) return;
    clearInterval(this.watchdog);
    const base = Math.min(30_000, 500 * 2 ** this.attempt++);
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));
    this.handlers.onStatus('reconnecting', `retry in ${Math.max(1, Math.round(delay / 1000))}s`);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.stopped) this.connect();
    }, delay);
  }
}

/** A connect attempt with no answer for this long is abandoned and retried. */
export const CONNECT_TIMEOUT_MS = 12_000;
/** Wall-clock gap between 5 s heartbeats that means the PC slept (→ reconnect at once). */
export const SLEEP_GAP_MS = 30_000;
/** Socket errors are shown as "reconnecting" until this many retries in a row have failed. */
export const ERROR_AFTER_ATTEMPTS = 3;

/** Single-socket exchange adapter. */
export abstract class WebSocketFeed extends FeedBase {
  protected readonly socket = new ReconnectingSocket(() => this.url(), {
    onOpen: (ws) => this.onOpen(ws),
    onMessage: (m) => this.onMessage(m),
    onStatus: (s, d) => this.emitStatus(s, d),
    onClose: () => this.onClose(),
  });

  protected abstract url(): string;
  protected abstract onOpen(ws: WebSocket): void;
  protected abstract onMessage(data: unknown): void;
  /** The socket closed (a reconnect follows unless stopped). */
  protected onClose(): void {}

  start(): void {
    this.socket.start();
  }

  stop(): void {
    this.socket.stop();
    this.emitStatus('stopped');
  }
}
