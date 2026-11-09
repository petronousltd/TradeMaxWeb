import { FeedStatus, WebSocketFeed } from './feed';
import { BridgeLink } from './bridgeProtocol';

/**
 * NinjaTrader 8 bridge client. Pair with bridges/ninjatrader/TradeMaxBridge.cs running on an NT8 chart:
 * NT8 forwards the trades/depth of whatever data connection it has (Rithmic, CQG, Kinetick…), so CME
 * futures order flow reaches TradeMax under your own data licence.
 * Protocol: see bridgeProtocol.ts. v1 indicators send only {t:"trade"} / {t:"book"}; v2 indicators open every
 * connection with a hello (instrument, tick size, point value) followed by chart history, send a ping every
 * few seconds and accept order commands when the indicator's "Allow order commands" property is on.
 * Reconnects with backoff; once a v2 hello announced heartbeats, a silent socket is dropped and reconnected.
 */
export class NinjaTraderBridgeFeed extends WebSocketFeed {
  readonly name: string = 'NinjaTrader 8 bridge';
  readonly hasDepth = true;
  readonly bridge: BridgeLink;

  constructor(
    readonly symbol = 'NT8',
    readonly rowSizeHint = 0.25,
    private readonly port = 8765,
  ) {
    super();
    this.bridge = new BridgeLink('nt8', (line) => this.socket.send(line));
    this.bridge.onHello((h) => {
      // v2 indicators ping every hbMs (default 5 s): treat 4 missed pings as a dead socket.
      this.socket.setIdleMs(Math.max(10_000, 4 * (h.hbMs ?? 5000)));
    });
  }

  protected url(): string {
    return `ws://127.0.0.1:${this.port}`;
  }

  protected onOpen(): void {
    this.bridge.setConnected(true);
    // v2 indicators push hello + history on connect; asking for accounts is harmless for v1 (ignored).
    this.bridge.send({ t: 'accounts' });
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

  override stop(): void {
    super.stop();
    this.bridge.setConnected(false, 'stopped');
  }
}

/** Apex Trader Funding default instruments (CME futures traded on Apex evaluation/PA accounts). */
/**
 * Every futures product Apex Trader Funding lists (third-party list dated 2026-08-17; Apex's own help center is
 * geo-blocked here). Your account's approved list in RTrader → View Risk Parameters is what counts: orders for a
 * product that is not on it are rejected. Metals have been suspended at times; ICE products were removed in 2024;
 * only the MICRO crypto contracts are allowed. [root, name, picker group]
 */
export const APEX_PRODUCTS: ReadonlyArray<readonly [string, string, string]> = [
  ['ES', 'E-mini S&P 500', 'indices'],
  ['NQ', 'E-mini NASDAQ 100', 'indices'],
  ['YM', 'E-mini Dow', 'indices'],
  ['RTY', 'E-mini Russell 2000', 'indices'],
  ['EMD', 'E-mini S&P MidCap 400', 'indices'],
  ['NKD', 'Nikkei 225 (USD)', 'indices'],
  ['MES', 'Micro E-mini S&P 500', 'micros'],
  ['MNQ', 'Micro E-mini NASDAQ 100', 'micros'],
  ['MYM', 'Micro E-mini Dow', 'micros'],
  ['M2K', 'Micro E-mini Russell 2000', 'micros'],
  ['MCL', 'Micro WTI Crude Oil', 'micros'],
  ['MGC', 'Micro Gold', 'micros'],
  ['SIL', 'Micro Silver', 'micros'],
  ['M6E', 'Micro EUR/USD', 'micros'],
  ['M6A', 'Micro AUD/USD', 'micros'],
  ['6E', 'Euro FX', 'currencies'],
  ['6B', 'British Pound', 'currencies'],
  ['6J', 'Japanese Yen', 'currencies'],
  ['6A', 'Australian Dollar', 'currencies'],
  ['6C', 'Canadian Dollar', 'currencies'],
  ['6S', 'Swiss Franc', 'currencies'],
  ['6N', 'New Zealand Dollar', 'currencies'],
  ['CL', 'WTI Crude Oil', 'energy'],
  ['QM', 'E-mini Crude Oil', 'energy'],
  ['NG', 'Natural Gas', 'energy'],
  ['QG', 'E-mini Natural Gas', 'energy'],
  ['HO', 'NY Harbor ULSD (Heating Oil)', 'energy'],
  ['RB', 'RBOB Gasoline', 'energy'],
  ['GC', 'Gold', 'metals'],
  ['SI', 'Silver', 'metals'],
  ['HG', 'Copper', 'metals'],
  ['PL', 'Platinum', 'metals'],
  ['PA', 'Palladium', 'metals'],
  ['ZC', 'Corn', 'grains'],
  ['ZW', 'Wheat', 'grains'],
  ['ZS', 'Soybeans', 'grains'],
  ['ZM', 'Soybean Meal', 'grains'],
  ['ZL', 'Soybean Oil', 'grains'],
  ['LE', 'Live Cattle', 'meats'],
  ['GF', 'Feeder Cattle', 'meats'],
  ['HE', 'Lean Hogs', 'meats'],
  ['MBT', 'Micro Bitcoin', 'crypto'],
  ['MET', 'Micro Ether', 'crypto'],
];

export const APEX_SYMBOLS = APEX_PRODUCTS.map(([s]) => s);

export const APEX_LABEL = 'Apex (via NinjaTrader bridge — Rithmic/Tradovate data from your NT8)';

export const APEX_SETUP =
  'Apex setup: 1) install the TradeMax bridge indicator (Tools → Bridges → Install, or copy bridges/ninjatrader/TradeMaxBridge.cs into Documents\\NinjaTrader 8\\bin\\Custom\\Indicators) and compile it (F5 in the NinjaScript Editor, or restart NT8); ' +
  '2) in NT8 connect to your Apex account (Rithmic or Tradovate connection from the Apex dashboard); ' +
  '3) open a chart of the instrument and add the TradeMaxBridge indicator — it serves ws://127.0.0.1:8765';

/**
 * Apex Trader Funding preset of the NinjaTrader bridge. Apex accounts run on Rithmic/Tradovate inside NT8;
 * TradeMax never logs in to those APIs — the NT8 add-on forwards the data you already receive there.
 * The symbol is a label until the v2 hello names the chart instrument; it sets the CME tick row size.
 * `feedKind === 'apex'` lets the prop-rule tracker preselect Apex-style rules.
 */
export class ApexBridgeFeed extends NinjaTraderBridgeFeed {
  override readonly name = APEX_LABEL;
  readonly feedKind = 'apex';

  constructor(symbol = 'NQ', rowSizeHint = 0.25, port = 8765) {
    super(symbol, rowSizeHint, port);
  }

  /** Adds the setup steps while the bridge is not delivering (connecting / retrying / error). */
  protected override emitStatus(s: FeedStatus, detail?: string): void {
    if (s === 'live') return super.emitStatus(s, detail ?? `Apex via NT8 bridge · ${this.bridge.hello ? `chart ${this.bridge.hello.symbol}` : `make sure the NT8 chart is ${this.symbol}`}`);
    if (s === 'connecting' || s === 'reconnecting' || s === 'error') return super.emitStatus(s, `${detail ? detail + ' — ' : ''}${APEX_SETUP}`);
    super.emitStatus(s, detail);
  }
}
