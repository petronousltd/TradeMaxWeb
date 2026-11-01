import { FeedStatus, WebSocketFeed } from './feed';
import { BridgeLink } from './bridgeProtocol';

/** Default port of the ATAS "TradeMax Bridge" indicator (NT8 uses 8765, the MT5 listener 8766). */
export const ATAS_PORT = 8768;

export const ATAS_LABEL = 'ATAS bridge — Rithmic/CQG/crypto data from your ATAS';

export const ATAS_SETUP =
  'ATAS setup: 1) Tools → Bridges → ATAS → Install bridge (copies TradeMax.AtasBridge.dll into %APPDATA%\\ATAS\\Indicators), then restart ATAS so it loads the new indicator; ' +
  '2) in ATAS connect your data feed (Rithmic, CQG, a crypto exchange…); ' +
  `3) open a chart of the instrument and add the indicator "TradeMax Bridge" — it serves ws://127.0.0.1:${ATAS_PORT}`;

/**
 * ATAS bridge client. Pair with bridges/atas/TradeMaxBridge.cs (TradeMax.AtasBridge.dll) running on an ATAS chart:
 * ATAS forwards the trades (with its real aggressor direction), depth and footprint history of whatever data
 * connection it has (Rithmic, CQG, crypto exchanges…), so CME futures order flow reaches TradeMax under your own
 * data licence. Protocol v2 (bridgeProtocol.ts) plus `hclusters`, ATAS's exact per-price bid/ask volume per chart
 * candle, which the app turns into exact (non-≈) history bars. Data only: the hello says orders are not allowed.
 * Reconnects with backoff; a socket silent for 4 heartbeats is dropped and reconnected.
 */
export class AtasBridgeFeed extends WebSocketFeed {
  readonly name: string = 'ATAS bridge';
  readonly hasDepth = true;
  readonly bridge: BridgeLink;

  constructor(
    readonly symbol = 'ATAS',
    readonly rowSizeHint = 0.25,
    private readonly port = ATAS_PORT,
    /** ATAS-routed preset (Rithmic, CQG… via ATAS, see atasPresets.ts): label + the connection to pick in ATAS. */
    readonly preset?: { connection: string; label: string },
  ) {
    super();
    this.feedKind = 'atas';
    if (preset) this.name = preset.label;
    this.bridge = new BridgeLink('atas', (line) => this.socket.send(line));
    this.bridge.onHello((h) => {
      this.socket.setIdleMs(Math.max(10_000, 4 * (h.hbMs ?? 5000)));
    });
  }

  protected url(): string {
    return `ws://127.0.0.1:${this.port}`;
  }

  protected onOpen(): void {
    // The indicator pushes hello + history on connect; nothing to ask for.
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
    if (s === 'live') return super.emitStatus(s, detail ?? `ATAS bridge · ${this.bridge.hello ? `chart ${this.bridge.hello.symbol}${this.bridge.hello.exchange ? ` (${this.bridge.hello.exchange})` : ''}` : `ws://127.0.0.1:${this.port}`}`);
    if (s === 'connecting' || s === 'reconnecting' || s === 'error')
      return super.emitStatus(s, `${detail ? detail + ' — ' : ''}${this.preset ? `In ATAS connect your "${this.preset.connection}" data connection (Settings → Connections), then: ` : ''}${ATAS_SETUP}`);
    super.emitStatus(s, detail);
  }

  override stop(): void {
    super.stop();
    this.bridge.setConnected(false, 'stopped');
  }
}
