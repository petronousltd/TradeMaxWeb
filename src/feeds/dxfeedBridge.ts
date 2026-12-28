import { FeedStatus, WebSocketFeed } from './feed';
import { BridgeLink } from './bridgeProtocol';

/** Default port of the standalone dxFeed bridge (bridges/dxfeed; NT8 8765, MT5 8766, ATAS 8768). */
export const DXFEED_BRIDGE_PORT = 8769;

export const DXFEED_BRIDGE_LABEL = 'dxFeed bridge — direct from your dxFeed login (no ATAS)';

export const DXFEED_BRIDGE_SETUP =
  'dxFeed bridge setup: run the standalone bridge (bridges/dxfeed, a .NET 8 console app) with your dxFeed data server, ' +
  'auth server and login/password in its config file — it connects to dxFeed with dxFeed\'s official .NET API and ' +
  `serves ws://127.0.0.1:${DXFEED_BRIDGE_PORT}. Your credentials stay in that config on your machine. ` +
  'Note: a dxFeed login provisioned for another app (e.g. ATAS) may be refused for a non-ATAS client — check with your provider.';

/**
 * dxFeed bridge client. Pair with bridges/dxfeed/TradeMaxDxFeedBridge (a .NET 8 console app using dxFeed's official
 * DxFeed.Graal.Net API): the app logs in with the user's own dxFeed credentials, subscribes to TimeAndSale (trades
 * with the exchange aggressor side) and Candle (history), and serves the TradeMax bridge protocol v2 on a local
 * WebSocket. This reaches CME / equities order flow straight from a dxFeed subscription, without ATAS in the middle.
 * Data only: the hello says orders are not allowed. Reconnects with backoff; a silent socket is dropped and retried.
 */
export class DxFeedBridgeFeed extends WebSocketFeed {
  readonly name: string = 'dxFeed bridge';
  readonly hasDepth = false;
  readonly bridge: BridgeLink;

  constructor(
    readonly symbol = 'dxFeed',
    readonly rowSizeHint = 0.25,
    private readonly port = DXFEED_BRIDGE_PORT,
  ) {
    super();
    this.feedKind = 'dxfeed-bridge';
    this.bridge = new BridgeLink('dxfeed', (line) => this.socket.send(line));
    this.bridge.onHello((h) => {
      this.socket.setIdleMs(Math.max(10_000, 4 * (h.hbMs ?? 5000)));
    });
  }

  protected url(): string {
    return `ws://127.0.0.1:${this.port}`;
  }

  protected onOpen(): void {
    // The bridge pushes hello + history on connect; nothing to ask for.
    this.bridge.setConnected(true);
  }

  protected override onClose(): void {
    this.bridge.setConnected(false, 'socket closed');
  }

  protected onMessage(msg: unknown): void {
    for (const o of this.bridge.handle(msg)) {
      if (o.k === 'trade') this.emitTrade(o.trade);
      else this.emitBook(o.book);
    }
  }

  /** Adds the setup steps while the bridge is not delivering (connecting / retrying / error). */
  protected override emitStatus(s: FeedStatus, detail?: string): void {
    if (s === 'live') return super.emitStatus(s, detail ?? `dxFeed bridge · ${this.bridge.hello ? `${this.bridge.hello.symbol}${this.bridge.hello.exchange ? ` (${this.bridge.hello.exchange})` : ''}` : `ws://127.0.0.1:${this.port}`}`);
    if (s === 'connecting' || s === 'reconnecting' || s === 'error') return super.emitStatus(s, `${detail ? detail + ' — ' : ''}${DXFEED_BRIDGE_SETUP}`);
    super.emitStatus(s, detail);
  }

  override stop(): void {
    super.stop();
    this.bridge.setConnected(false, 'stopped');
  }
}
