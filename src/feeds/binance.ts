import { BookLevel } from '../core/types';
import { FeedBase, FeedStatus, ReconnectingSocket } from './feed';

/**
 * Binance USDⓈ-M futures public market data (free, no API key).
 * Binance splits futures streams by route, and the legacy combined URL no longer carries trades:
 *  - wss://fstream.binance.com/market/… : <sym>@aggTrade  (`m` = buyer is maker ⇒ aggressor is the seller)
 *  - wss://fstream.binance.com/public/… : <sym>@depth@100ms diff updates
 *  - GET /fapi/v1/depth?limit=1000      : snapshot that seeds the local order book
 * Local book sync follows Binance's rules: drop diffs with u < lastUpdateId; the first applied diff must
 * straddle lastUpdateId; every later diff's `pu` must equal the previous `u`, otherwise resnapshot.
 * Docs: https://developers.binance.com/docs/derivatives/usds-margined-futures/websocket-market-streams
 * Not available in every jurisdiction — check Binance's terms for your location.
 */
export class BinanceFuturesFeed extends FeedBase {
  readonly name = 'Binance USD-M Futures';
  readonly hasDepth = true;

  private readonly bids = new Map<number, number>();
  private readonly asks = new Map<number, number>();
  private lastU?: number; // `u` of the last applied diff
  private snapshotId?: number;
  private buffer: DepthDiff[] = [];
  private syncing = false;
  private snapshotFailed = false;
  private stopped = true;
  private readonly status: Record<'trades' | 'depth', FeedStatus> = { trades: 'connecting', depth: 'connecting' };
  private lastBookEmit = 0;
  private keepAlive?: ReturnType<typeof setInterval>;

  private readonly tradeSocket: ReconnectingSocket;
  private readonly depthSocket: ReconnectingSocket;

  constructor(
    readonly symbol = 'BTCUSDT',
    readonly rowSizeHint = 5,
    /** Levels per side kept in emitted snapshots (DOM / heatmap / absorption). */
    private readonly depthLevels = 400,
  ) {
    super();
    const s = symbol.toLowerCase();
    this.tradeSocket = new ReconnectingSocket(() => `wss://fstream.binance.com/market/stream?streams=${s}@aggTrade`, {
      onMessage: (m) => this.onTradeMsg(m),
      onStatus: (st, d) => this.setStatus('trades', st, d),
      idleMs: BINANCE_IDLE_MS,
    });
    this.depthSocket = new ReconnectingSocket(() => `wss://fstream.binance.com/public/stream?streams=${s}@depth@100ms`, {
      onOpen: () => this.resync(),
      onMessage: (m) => this.onDepthMsg(m),
      onStatus: (st, d) => this.setStatus('depth', st, d),
      idleMs: BINANCE_IDLE_MS,
    });
  }

  start(): void {
    this.stopped = false;
    this.tradeSocket.start();
    this.depthSocket.start();
    // Binance's own pings are protocol frames the browser answers without an onmessage, so a quiet symbol would
    // trip the silence watchdog. LIST_SUBSCRIPTIONS gets a JSON reply ({result, id}) that proves the socket is alive.
    clearInterval(this.keepAlive);
    this.keepAlive = setInterval(() => {
      for (const sock of [this.tradeSocket, this.depthSocket]) sock.send(JSON.stringify({ method: 'LIST_SUBSCRIPTIONS', id: 1 }));
    }, BINANCE_KEEPALIVE_MS);
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.keepAlive);
    this.tradeSocket.stop();
    this.depthSocket.stop();
    this.emitStatus('stopped');
  }

  /** Combined status: live only when both streams are live. */
  private setStatus(which: 'trades' | 'depth', s: FeedStatus, detail?: string): void {
    this.status[which] = s;
    if (s === 'live') {
      const other = this.status[which === 'trades' ? 'depth' : 'trades'];
      if (other === 'live') this.emitStatus('live', 'trades + full depth');
      else this.emitStatus('connecting', `${which} live, waiting for ${which === 'trades' ? 'depth' : 'trades'}`);
    } else this.emitStatus(s, `${which}: ${detail ?? s}`);
  }

  private onTradeMsg(msg: unknown): void {
    const d = (msg as { data?: Record<string, unknown> }).data;
    if (d?.e !== 'aggTrade') return;
    this.emitTrade({ ts: d.T as number, price: Number(d.p), size: Number(d.q), side: d.m ? 'sell' : 'buy' });
  }

  private onDepthMsg(msg: unknown): void {
    const d = (msg as { data?: Record<string, unknown> }).data;
    if (d?.e !== 'depthUpdate') return;
    const diff: DepthDiff = { U: d.U as number, u: d.u as number, pu: d.pu as number, T: (d.T ?? d.E) as number, b: d.b as string[][], a: d.a as string[][] };
    if (this.snapshotId === undefined) {
      this.buffer.push(diff); // waiting for the REST snapshot
      if (this.buffer.length > 2000) this.buffer.shift();
      return;
    }
    this.apply(diff);
  }

  private apply(diff: DepthDiff): void {
    if (diff.u < this.snapshotId!) return; // older than the snapshot
    if (this.lastU === undefined) {
      if (diff.U > this.snapshotId! || diff.u < this.snapshotId!) return void this.resync(); // gap before first diff
    } else if (diff.pu !== this.lastU) {
      return void this.resync(); // missed a message
    }
    applyLevels(this.bids, diff.b);
    applyLevels(this.asks, diff.a);
    this.lastU = diff.u;
    if (diff.T - this.lastBookEmit >= 100) {
      this.lastBookEmit = diff.T;
      this.emitBook({ ts: diff.T, bids: top(this.bids, this.depthLevels, true), asks: top(this.asks, this.depthLevels, false) });
    }
  }

  private async resync(): Promise<void> {
    if (this.syncing || this.stopped) return;
    this.syncing = true;
    this.snapshotId = undefined;
    this.lastU = undefined;
    try {
      const r = await fetch(`https://fapi.binance.com/fapi/v1/depth?symbol=${this.symbol}&limit=1000`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const snap = (await r.json()) as { lastUpdateId: number; bids: string[][]; asks: string[][] };
      this.bids.clear();
      this.asks.clear();
      applyLevels(this.bids, snap.bids);
      applyLevels(this.asks, snap.asks);
      this.snapshotId = snap.lastUpdateId;
      const pending = this.buffer;
      this.buffer = [];
      for (const d of pending) if (this.snapshotId !== undefined) this.apply(d);
    } catch (e) {
      this.snapshotFailed = true;
      this.emitStatus('error', `depth snapshot failed (${String(e)}) — retrying`);
      setTimeout(() => {
        this.syncing = false;
        void this.resync();
      }, 2000);
      return;
    }
    this.syncing = false;
    // The failure above reported 'error'; the sockets stayed live, so nothing else would restore 'live'.
    if (this.snapshotFailed && !this.stopped) {
      this.snapshotFailed = false;
      if (this.status.trades === 'live' && this.status.depth === 'live') this.emitStatus('live', 'trades + full depth');
    }
  }
}

/** Silence watchdog per socket: with the 30 s LIST_SUBSCRIPTIONS keepalive, 90 s of nothing = half-open socket. */
export const BINANCE_IDLE_MS = 90_000;
export const BINANCE_KEEPALIVE_MS = 30_000;

interface DepthDiff {
  U: number;
  u: number;
  pu: number;
  T: number;
  b: string[][];
  a: string[][];
}

function applyLevels(side: Map<number, number>, levels: string[][]): void {
  for (const [p, q] of levels) {
    const size = Number(q);
    if (size === 0) side.delete(Number(p));
    else side.set(Number(p), size);
  }
}

function top(side: Map<number, number>, n: number, desc: boolean): BookLevel[] {
  const levels = [...side.entries()];
  levels.sort((x, y) => (desc ? y[0] - x[0] : x[0] - y[0]));
  return levels.slice(0, n);
}
