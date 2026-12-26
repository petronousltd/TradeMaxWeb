import { Trade } from '../../core/types';
import { FUTURES_EXCHANGE } from '../futuresSpecs';
import { BridgeCandle } from '../bridgeProtocol';
import { bookFromMaps, QuoteSideInference, VendorConn, VendorFeed, VendorTransport } from './common';
import { pbDecode, pbEncode, PbMessage } from './protobuf';
import { frontMonth, MONTH_CODES, parseFuturesInput, rootOfVendorSymbol, rootSpecs } from './vendorSymbols';

/**
 * Rithmic — direct R | Protocol API client (WebSocket + Protocol Buffers), market data only.
 *
 * Message layouts (template ids and field numbers) follow the R | Protocol API definitions as published in the MIT
 * licensed async_rithmic project (https://github.com/rundef/async_rithmic, protocol_buffers/ and plants/). Every
 * message carries template_id (field 154467); requests echo user_msg (132760) back in their responses; a response
 * whose rp_code (132766) is present ends the request ('0' = OK, '7' = no data, anything else = error).
 *
 *   1. system info:  open WS → RequestRithmicSystemInfo (16) → ResponseRithmicSystemInfo (17) lists system names → close
 *   2. ticker plant: open WS → RequestLogin (10, infra TICKER_PLANT) → ResponseLogin (11, heartbeat_interval)
 *                    RequestFrontMonthContract (113 → 114) when the user typed a root (NQ, ES…)
 *                    RequestMarketDataUpdate (100, LAST_TRADE | BBO | ORDER_BOOK) → LastTrade (150), BestBidOffer (151),
 *                    OrderBook (156); RequestHeartbeat (18) every heartbeat interval
 *   3. history plant: RequestLogin (10, infra HISTORY_PLANT) → RequestTimeBarReplay (202 → 203, 1-minute bars stamped at
 *                    the bar END = marker) and RequestTickBarReplay (206 → 207, 1-tick bars: one trade each, side from
 *                    ask_volume / bid_volume), paged by start_index until the last page is short of the window end.
 *
 * Production gateways are only given to an application after it passes Rithmic's conformance test; until then use
 * the "Rithmic Test" system at wss://rituz00100.rithmic.com:443. Credentials: the renderer writes "{{user}}" /
 * "{{password}}" placeholders into RequestLogin; the desktop main process fills them in on Rithmic's own connection
 * only (electron/vendorNet.cjs), so the password never reaches the renderer.
 *
 * Aggressor side: LastTrade.aggressor (1 = BUY, 2 = SELL) is the exchange-reported side; a print without it falls back
 * to the quote rule against the last BestBidOffer.
 */

export const RT = {
  LOGIN: 10,
  LOGIN_R: 11,
  LOGOUT: 12,
  SYSTEM_INFO: 16,
  SYSTEM_INFO_R: 17,
  HEARTBEAT: 18,
  HEARTBEAT_R: 19,
  REJECT: 75,
  FORCED_LOGOUT: 77,
  MARKET_DATA: 100,
  MARKET_DATA_R: 101,
  FRONT_MONTH: 113,
  FRONT_MONTH_R: 114,
  LAST_TRADE: 150,
  BBO: 151,
  ORDER_BOOK: 156,
  TIME_BARS: 202,
  TIME_BARS_R: 203,
  TICK_BARS: 206,
  TICK_BARS_R: 207,
} as const;

/** Field numbers used by TradeMax. */
export const RF = {
  templateId: 154467,
  userMsg: 132760,
  rqHandlerRpCode: 132764,
  rpCode: 132766,
  templateVersion: 153634,
  user: 131003,
  password: 130004,
  appName: 130002,
  appVersion: 131803,
  systemName: 153628,
  infraType: 153621,
  aggregatedQuotes: 153644,
  heartbeatInterval: 153633,
  fcmId: 154013,
  ibId: 154014,
  countryCode: 154712,
  symbol: 110100,
  exchange: 110101,
  request: 100000,
  updateBits: 154211,
  needUpdates: 154352,
  tradingSymbol: 157095,
  tradingExchange: 157096,
  isSnapshot: 110121,
  presenceBits: 149138,
  tradePrice: 100006,
  tradeSize: 100178,
  aggressor: 112003,
  ssboe: 150100,
  usecs: 150101,
  sourceSsboe: 150400,
  sourceUsecs: 150401,
  bidPrice: 100022,
  bidSize: 100030,
  askPrice: 100025,
  askSize: 100031,
  bookUpdateType: 157608,
  bookBidPrice: 154282,
  bookBidSize: 154283,
  bookAskPrice: 154284,
  bookAskSize: 154285,
  barType: 119200,
  barSubType: 119208,
  barTypeSpecifier: 148162,
  barTypePeriod: 119112,
  startIndex: 153002,
  finishIndex: 153003,
  userMaxCount: 154020,
  timeOrder: 149307,
  tbVolume: 119205,
  tbBidVolume: 119213,
  tbAskVolume: 119214,
  open: 100019,
  high: 100012,
  low: 100013,
  close: 100021,
  tbSsboe: 119202,
  tbUsecs: 119203,
  marker: 119100,
  timeVolume: 119110,
} as const;

export const INFRA = { TICKER: 1, ORDER: 2, HISTORY: 3 } as const;
const UPDATE_BITS = 1 | 2 | 4; // LAST_TRADE | BBO | ORDER_BOOK
const BOOK = { CLEAR: 1, NO_BOOK: 2, SNAPSHOT: 3, BEGIN: 4, MIDDLE: 5, END: 6, SOLO: 7 } as const;

/** Test gateway that works without conformance (Rithmic Test system). */
export const RITHMIC_TEST_GATEWAY = 'wss://rituz00100.rithmic.com:443';
export const RITHMIC_TEST_SYSTEM = 'Rithmic Test';

/** Systems named in broker / prop-firm emails (the gateway's own list wins: Test → "List systems"). */
export const RITHMIC_SYSTEMS = [
  'Rithmic Test', 'Rithmic Paper Trading', 'Rithmic 01', 'Apex', 'Bulenox', 'DayTraders.com', 'FundedFuturesNetwork', 'Legends Trading',
  'LucidTrading', 'MES Capital', 'PropShopTrader', 'TheTradingPit', 'ThriveTrading', 'TopstepTrader', 'TradeFundrr', 'Tradeify',
];

export const RITHMIC_SETUP =
  'Rithmic setup: Tools → Connections → Rithmic: enter your Rithmic user + password (from your broker or prop firm, with R | Protocol API access enabled), ' +
  'the system name and gateway. "Rithmic Test" (wss://rituz00100.rithmic.com:443) works right away; production gateways (Rithmic 01, Rithmic Paper Trading, prop-firm systems) ' +
  'are released by Rithmic after TradeMax passes their conformance test. Symbols: NQ / ES / GC / CL (front month), a contract (root + month letter + year digit, e.g. NQH7), or SYMBOL.EXCHANGE.';

// ───────────────────────────── Messages ─────────────────────────────

export const rtMsg = {
  systemInfo: () => pbEncode([[RF.templateId, 'varint', RT.SYSTEM_INFO], [RF.userMsg, 'string', 'sys']]),
  /** user / password are placeholders the desktop main process fills in. */
  login: (infra: number, systemName: string, appName: string, appVersion: string, aggregatedQuotes = true) =>
    pbEncode([
      [RF.templateId, 'varint', RT.LOGIN],
      [RF.templateVersion, 'string', '3.9'],
      [RF.userMsg, 'string', 'login'],
      [RF.user, 'string', '{{user}}'],
      [RF.password, 'string', '{{password}}'],
      [RF.appName, 'string', appName],
      [RF.appVersion, 'string', appVersion],
      [RF.systemName, 'string', systemName],
      [RF.infraType, 'varint', infra],
      // Ticker plant only: aggregated (lighter, less frequent) quotes, as in R | Trader / ATAS; off for MBO-level detail.
      ...(infra === INFRA.TICKER ? ([[RF.aggregatedQuotes, 'varint', aggregatedQuotes]] as const) : []),
    ]),
  logout: () => pbEncode([[RF.templateId, 'varint', RT.LOGOUT], [RF.userMsg, 'string', 'logout']]),
  heartbeat: () => pbEncode([[RF.templateId, 'varint', RT.HEARTBEAT]]),
  frontMonth: (root: string, exchange: string) =>
    pbEncode([[RF.templateId, 'varint', RT.FRONT_MONTH], [RF.userMsg, 'string', 'fm'], [RF.symbol, 'string', root], [RF.exchange, 'string', exchange], [RF.needUpdates, 'varint', false]]),
  marketData: (symbol: string, exchange: string, subscribe = true) =>
    pbEncode([
      [RF.templateId, 'varint', RT.MARKET_DATA],
      [RF.userMsg, 'string', 'md'],
      [RF.symbol, 'string', symbol],
      [RF.exchange, 'string', exchange],
      [RF.request, 'varint', subscribe ? 1 : 2],
      [RF.updateBits, 'varint', UPDATE_BITS],
    ]),
  /** 1-tick bars (one trade each) between two epoch-second indexes, forwards. */
  tickReplay: (symbol: string, exchange: string, startSec: number, finishSec: number) =>
    pbEncode([
      [RF.templateId, 'varint', RT.TICK_BARS],
      [RF.userMsg, 'string', 'ticks'],
      [RF.symbol, 'string', symbol],
      [RF.exchange, 'string', exchange],
      [RF.barType, 'varint', 1],
      [RF.barSubType, 'varint', 1],
      [RF.barTypeSpecifier, 'string', '1'],
      [RF.startIndex, 'varint', startSec],
      [RF.finishIndex, 'varint', finishSec],
      [RF.timeOrder, 'varint', 1],
    ]),
  /** 1-minute bars between two epoch-second indexes, forwards. */
  minuteReplay: (symbol: string, exchange: string, startSec: number, finishSec: number) =>
    pbEncode([
      [RF.templateId, 'varint', RT.TIME_BARS],
      [RF.userMsg, 'string', 'bars'],
      [RF.symbol, 'string', symbol],
      [RF.exchange, 'string', exchange],
      [RF.barType, 'varint', 2],
      [RF.barTypePeriod, 'varint', 1],
      [RF.startIndex, 'varint', startSec],
      [RF.finishIndex, 'varint', finishSec],
      [RF.timeOrder, 'varint', 1],
    ]),
};

export function rtDecode(d: Uint8Array | string): PbMessage | undefined {
  if (typeof d === 'string') return undefined;
  try {
    return pbDecode(d);
  } catch {
    return undefined;
  }
}

/** rp_code of a response: undefined while more rows follow; '0' = done OK. */
export function rpCode(m: PbMessage): string[] | undefined {
  return m.has(RF.rpCode) ? m.strs(RF.rpCode) : undefined;
}

export function rpError(codes: string[]): string {
  return codes.length > 1 ? `${codes[0]} ${codes.slice(1).join(' ')}` : codes[0] ?? 'error';
}

/** ssboe + usecs → epoch ms. */
const tsOf = (s: number | undefined, us: number | undefined) => (s ?? 0) * 1000 + Math.floor((us ?? 0) / 1000);

/** LastTrade → trade (undefined for snapshots / rows without a trade). */
export function rtLastTrade(m: PbMessage, inf: QuoteSideInference, now: number): Trade | undefined {
  if (m.bool(RF.isSnapshot)) return undefined;
  const bits = m.int(RF.presenceBits);
  if (bits !== undefined && !(bits & 1)) return undefined;
  const price = m.double(RF.tradePrice) ?? NaN;
  const size = m.int(RF.tradeSize) ?? NaN;
  if (!(price > 0) || !(size > 0)) return undefined;
  const ts = m.has(RF.sourceSsboe) ? tsOf(m.int(RF.sourceSsboe), m.int(RF.sourceUsecs)) : m.has(RF.ssboe) ? tsOf(m.int(RF.ssboe), m.int(RF.usecs)) : now;
  const ag = m.int(RF.aggressor);
  return { ts, price, size, side: ag === 1 ? 'buy' : ag === 2 ? 'sell' : inf.side(price) };
}

/** One 1-tick replay row → trade; side from where the volume traded (ask = buyer lifted the offer). */
export function rtTickBar(m: PbMessage): Trade | undefined {
  const price = m.double(RF.close) ?? NaN;
  const size = m.int(RF.tbVolume) ?? NaN;
  const s = m.ints(RF.tbSsboe)[0];
  if (!(price > 0) || !(size > 0) || s === undefined) return undefined;
  const ask = m.int(RF.tbAskVolume) ?? 0;
  const bid = m.int(RF.tbBidVolume) ?? 0;
  return { ts: tsOf(s, m.ints(RF.tbUsecs)[0]), price, size, side: ask >= bid ? (ask > 0 ? 'buy' : bid > 0 ? 'sell' : 'buy') : 'sell' };
}

/** One minute replay row → candle opened one minute before its marker (the bar end). */
export function rtMinuteBar(m: PbMessage): BridgeCandle | undefined {
  const marker = m.int(RF.marker);
  const [o, h, l, c] = [RF.open, RF.high, RF.low, RF.close].map((f) => m.double(f) ?? NaN);
  if (!marker || ![o, h, l, c].every((x) => x > 0)) return undefined;
  return { t: marker * 1000 - 60_000, o, h, l, c, v: m.int(RF.timeVolume) ?? 0 };
}

/** What the user typed → Rithmic symbol / exchange, or the root to resolve with RequestFrontMonthContract. */
export function rithmicSymbol(input: string, now = Date.now()): { symbol?: string; exchange: string; root?: string } {
  const s = input.trim().toUpperCase();
  const dot = /^([A-Z0-9]+)\.([A-Z]+)$/.exec(s);
  if (dot) return { symbol: dot[1], exchange: dot[2], root: rootOfVendorSymbol(dot[1]) };
  const c = parseFuturesInput(s, now);
  if (c) {
    const exchange = FUTURES_EXCHANGE[c.root] ?? 'CME';
    // Rithmic contract codes use one year digit: NQZ6.
    return c.explicit ? { symbol: `${c.root}${MONTH_CODES[c.month - 1]}${c.year % 10}`, exchange, root: c.root } : { exchange, root: c.root };
  }
  const root = rootOfVendorSymbol(s);
  return { symbol: s, exchange: (root && FUTURES_EXCHANGE[root]) || 'CME', root };
}

// ───────────────────────────── Feed ─────────────────────────────

interface RithmicSettings {
  gateway?: string;
  systemName?: string;
  appName?: string;
  appVersion?: string;
  aggregatedQuotes?: boolean;
  timeoutMs?: number;
  hasUser?: boolean;
  hasPassword?: boolean;
}

/** History windows: 1-minute candles for the last days, real trades for the last hours. */
export const RITHMIC_HISTORY = { candleDays: 3, tickHours: 2, maxTicks: 400_000, maxPages: 80, deadlineMs: 30_000 };

/**
 * Rithmic keeps one session per login: a second login (another chart, panel or scanner on this page opening its own
 * RithmicFeed, or the Test button) logs the first one out ("logged in from elsewhere"). So one RithmicFeed per page
 * holds the session. The chart's feed (primary) takes it over; any other feed is refused without logging in.
 */
let sessionOwner: RithmicFeed | undefined;

/** True while a RithmicFeed on this page holds the Rithmic session. */
export function rithmicSessionBusy(): boolean {
  return sessionOwner !== undefined;
}

export const RITHMIC_ONE_SESSION =
  'Rithmic: one session per login — the chart is already connected to Rithmic, so this panel does not log in a second time (that would log the chart out). Use another feed here, or a second Rithmic login.';

export class RithmicFeed extends VendorFeed {
  private ticker?: VendorConn;
  private hist?: VendorConn;
  private sysConn?: VendorConn;
  private beat?: ReturnType<typeof setInterval>;
  private histBeat?: ReturnType<typeof setInterval>;
  private histTimer?: ReturnType<typeof setTimeout>;
  /** The history plant answered the login (for the timeout message). */
  private histLoggedIn = false;
  private bookTimer?: ReturnType<typeof setTimeout>;
  private readonly inf = new QuoteSideInference();
  private bids = new Map<number, number>();
  private asks = new Map<number, number>();
  private inSnapshot = false;
  private hasBook = false;
  private sym?: { symbol: string; exchange: string; root?: string };
  private cfg: Required<Pick<RithmicSettings, 'systemName' | 'appName' | 'appVersion' | 'aggregatedQuotes'>> = { systemName: RITHMIC_TEST_SYSTEM, appName: 'TradeMax', appVersion: '1.0', aggregatedQuotes: true };
  // History state.
  private historyDone = false;
  private histCandles = new Map<number, BridgeCandle>();
  private histTicks: Trade[] = [];
  private liveBuffer: Trade[] = [];
  private tickCursor = { from: 0, to: 0, pages: 0, lastKey: -1, pageFrom: -1, rows: 0 };
  private candleCursor = { from: 0, to: 0, pages: 0, last: 0, rows: 0 };
  private candlesDone = false;
  private ticksDone = false;

  constructor(
    symbol: string,
    rowSizeHint: number,
    transport: VendorTransport | undefined,
    private readonly opts: { now?: () => number; history?: Partial<typeof RITHMIC_HISTORY>; primary?: boolean } = {},
  ) {
    super('Rithmic', 'rithmic', symbol, rowSizeHint, transport);
    // Rithmic counts logins: reconnect calmly after a dropped connection (5 s, 10 s, 20 s, then every 30 s).
    this.retryBaseMs = 5000;
  }

  /** The chart's own feed: takes the Rithmic session over from a panel's feed. */
  get primary(): boolean {
    return this.opts.primary === true;
  }

  /** Another (primary) feed takes the session: stop here without a reconnect. */
  private yieldSession(): void {
    this.fatal(this.gen, 'Rithmic: the chart took over the Rithmic session (Rithmic keeps one session per login).');
  }

  /** Short: shown in the status line (the full setup text lives in Tools → Connections). */
  protected setupHint(): string {
    return 'Setup: Tools → Connections → Rithmic.';
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private get H(): typeof RITHMIC_HISTORY {
    return { ...RITHMIC_HISTORY, ...this.opts.history };
  }

  protected connect(gen: number): void {
    if (sessionOwner && sessionOwner !== this) {
      if (this.primary && !sessionOwner.primary) sessionOwner.yieldSession();
      else if (!this.primary) return this.fatal(gen, RITHMIC_ONE_SESSION);
      // A newer chart feed replaces an older one that was not stopped: the older one is stale.
      else sessionOwner.yieldSession();
    }
    sessionOwner = this;
    this.reset();
    const settings = this.transport!.settings?.('rithmic') ?? Promise.resolve({} as Record<string, unknown>);
    settings.then(
      (raw) => {
        if (gen !== this.gen) return;
        const s = raw as RithmicSettings;
        if (!s.hasUser || !s.hasPassword) return this.fatal(gen, 'Rithmic: enter your Rithmic user and password in Tools → Connections → Rithmic, then Save.');
        this.cfg = { systemName: s.systemName || RITHMIC_TEST_SYSTEM, appName: s.appName || 'TradeMax', appVersion: s.appVersion || '1.0', aggregatedQuotes: s.aggregatedQuotes !== false };
        this.checkSystem(gen);
      },
      (e) => this.fail(gen, `cannot read the Rithmic settings: ${String(e)}`),
    );
  }

  private reset(): void {
    this.inf.reset();
    this.bids.clear();
    this.asks.clear();
    this.inSnapshot = false;
    this.hasBook = false;
    this.sym = undefined;
    this.historyDone = false;
    this.histCandles.clear();
    this.histTicks = [];
    this.liveBuffer = [];
    this.candlesDone = this.ticksDone = false;
  }

  /** Step 1: the gateway's system list must contain the configured system name. */
  private checkSystem(gen: number): void {
    const conn = (this.sysConn = this.transport!.open('rithmic', 'ws', {
      onState: (st, d) => {
        if (gen !== this.gen) return;
        if (st === 'open') conn.write(rtMsg.systemInfo());
        else this.fail(gen, `cannot reach the Rithmic gateway: ${d ?? st}`);
      },
      onData: (d) => {
        const m = rtDecode(d);
        if (gen !== this.gen || !m || m.int(RF.templateId) !== RT.SYSTEM_INFO_R) return;
        conn.close();
        this.sysConn = undefined;
        const names = m.strs(RF.systemName);
        if (names.length && !names.includes(this.cfg.systemName))
          return this.fatal(gen, `Rithmic: this gateway has no system "${this.cfg.systemName}". Available: ${names.join(', ')}. Pick one in Tools → Connections → Rithmic.`);
        this.openTicker(gen);
      },
    }));
  }

  /** Step 2: ticker plant login, symbol, live subscription; then the history plant. */
  private openTicker(gen: number): void {
    const conn = (this.ticker = this.transport!.open('rithmic', 'ws', {
      onState: (st, d) => {
        if (gen !== this.gen) return;
        if (st === 'open') conn.write(rtMsg.login(INFRA.TICKER, this.cfg.systemName, this.cfg.appName, this.cfg.appVersion, this.cfg.aggregatedQuotes));
        // Another window / tab holds this login: stop, never retry (retrying would only repeat the refusal).
        else if (d && /already connected in another TradeMax/.test(d)) this.fatal(gen, d);
        else this.fail(gen, `Rithmic ticker connection ${st}${d ? `: ${d}` : ''}`);
      },
      onData: (d) => {
        const m = rtDecode(d);
        if (gen === this.gen && m) this.onTicker(gen, m);
      },
    }));
  }

  private onTicker(gen: number, m: PbMessage): void {
    switch (m.int(RF.templateId)) {
      case RT.LOGIN_R: {
        const rc = rpCode(m) ?? ['0'];
        if (rc[0] !== '0') return this.fatal(gen, `Rithmic login rejected: ${rpError(rc)} — not retrying (repeated attempts can get the login blocked). Check, in order: the System is exactly the one in your broker / prop-firm email; the same login works in R | Trader Pro; the login has R | Protocol API access.`);
        const hb = Math.max(5, Math.min(60, m.double(RF.heartbeatInterval) ?? 30));
        clearInterval(this.beat);
        this.beat = setInterval(() => this.ticker?.write(rtMsg.heartbeat()), hb * 800);
        this.ticker?.write(rtMsg.heartbeat());
        const want = rithmicSymbol(this.symbol, this.now());
        if (want.symbol) return this.subscribe(gen, { symbol: want.symbol, exchange: want.exchange, root: want.root });
        this.ticker?.write(rtMsg.frontMonth(want.root!, want.exchange));
        return;
      }
      case RT.FRONT_MONTH_R: {
        const rc = rpCode(m) ?? ['0'];
        const want = rithmicSymbol(this.symbol, this.now());
        const sym = m.str(RF.tradingSymbol) || m.str(RF.symbol);
        if (rc[0] !== '0' || !sym || sym === want.root) {
          // Some systems (Rithmic Test) answer "no data" to RequestFrontMonthContract: use the calendar front month
          // (quarterly roll before the third-Friday expiry, as for the other vendors) instead of stopping.
          if (want.root) {
            const c = frontMonth(want.root, this.now());
            return this.subscribe(gen, { symbol: `${c.root}${MONTH_CODES[c.month - 1]}${c.year % 10}`, exchange: want.exchange, root: want.root });
          }
          return this.fatal(gen, `Rithmic: no front month for ${this.symbol} (${rpError(rc)}). Type a contract (root + month letter + year digit, e.g. NQH7), or SYMBOL.EXCHANGE.`);
        }
        return this.subscribe(gen, { symbol: sym, exchange: m.str(RF.tradingExchange) || m.str(RF.exchange) || want.exchange, root: want.root });
      }
      case RT.MARKET_DATA_R: {
        const rc = rpCode(m);
        if (rc && rc[0] !== '0') return this.fatal(gen, `Rithmic market data refused for ${this.sym?.symbol}: ${rpError(rc)} — check the symbol and your exchange data permissions.`);
        return;
      }
      case RT.LAST_TRADE: {
        const t = rtLastTrade(m, this.inf, this.now());
        if (!t) return;
        if (!this.historyDone) this.liveBuffer.push(t);
        else this.trade(gen, t);
        return;
      }
      case RT.BBO: {
        const bid = m.double(RF.bidPrice);
        const ask = m.double(RF.askPrice);
        this.inf.quote(bid, ask);
        if (!this.hasBook && bid && ask && bid > 0 && ask > 0)
          this.book(gen, { ts: this.now(), bids: [[bid, m.int(RF.bidSize) ?? 0]], asks: [[ask, m.int(RF.askSize) ?? 0]] });
        return;
      }
      case RT.ORDER_BOOK:
        return this.onBookMsg(gen, m);
      case RT.FORCED_LOGOUT:
        // Not retried: reconnecting would keep kicking the other session (Rithmic keeps one session per login).
        return this.fatal(gen, 'Rithmic: logged in from elsewhere — the same login is open in R | Trader Pro, another platform or another PC. Close that session (or use a second login), then press Connect.');
      case RT.REJECT:
        this.emitStatus('live', `Rithmic · rejected: ${rpError(m.strs(RF.rpCode))}`);
        return;
      default:
        return;
    }
  }

  private subscribe(gen: number, sym: { symbol: string; exchange: string; root?: string }): void {
    this.sym = sym;
    const specs = rootSpecs(sym.root ?? rootOfVendorSymbol(sym.symbol));
    this.hello(gen, { exchange: `${sym.symbol}.${sym.exchange}`, tickSize: specs.tickSize, pointValue: specs.pointValue });
    this.ticker?.write(rtMsg.marketData(sym.symbol, sym.exchange));
    this.openHistory(gen);
  }

  private onBookMsg(gen: number, m: PbMessage): void {
    const type = m.int(RF.bookUpdateType);
    if (type === BOOK.NO_BOOK) return;
    if (type === BOOK.CLEAR) {
      this.bids.clear();
      this.asks.clear();
      return;
    }
    if (type === BOOK.SNAPSHOT) {
      if (!this.inSnapshot) {
        this.bids.clear();
        this.asks.clear();
      }
      this.inSnapshot = true;
    } else this.inSnapshot = false;
    this.hasBook = true;
    const apply = (prices: number[], sizes: number[], side: Map<number, number>) => {
      for (let i = 0; i < prices.length; i++) {
        const s = sizes[i] ?? 0;
        if (s > 0) side.set(prices[i], s);
        else side.delete(prices[i]);
      }
    };
    apply(m.doubles(RF.bookBidPrice), m.ints(RF.bookBidSize), this.bids);
    apply(m.doubles(RF.bookAskPrice), m.ints(RF.bookAskSize), this.asks);
    if (type === BOOK.BEGIN || type === BOOK.MIDDLE) return; // a multi-message update is not complete yet
    this.bookTimer ??= setTimeout(() => {
      this.bookTimer = undefined;
      if (gen === this.gen) this.book(gen, bookFromMaps(this.now(), this.bids, this.asks));
    }, 50);
  }

  // ── history plant ──

  private openHistory(gen: number): void {
    const H = this.H;
    const nowSec = Math.floor(this.now() / 1000);
    const tickFrom = nowSec - H.tickHours * 3600;
    this.tickCursor = { from: tickFrom, to: nowSec, pages: 0, lastKey: -1, pageFrom: -1, rows: 0 };
    this.candleCursor = { from: nowSec - H.candleDays * 86_400, to: tickFrom, pages: 0, last: 0, rows: 0 };
    this.histLoggedIn = false;
    this.histTimer = setTimeout(() => {
      // Say how far it got: no login answer, or the replays that did not finish (with what they sent).
      const got = `${this.histCandles.size} candles, ${this.histTicks.length} trades`;
      const where = !this.histLoggedIn ? 'the history login got no answer' : `candle replay ${this.candlesDone ? 'done' : 'unfinished'}, trade replay ${this.ticksDone ? 'done' : 'unfinished'}`;
      this.emitStatus('live', `Rithmic · ${this.sym?.symbol} — history took too long (${where}; ${got} received); showing what arrived`);
      this.finishHistory(gen);
    }, H.deadlineMs);
    const conn = (this.hist = this.transport!.open('rithmic', 'hist', {
      onState: (st, d) => {
        if (gen !== this.gen) return;
        if (st === 'open') conn.write(rtMsg.login(INFRA.HISTORY, this.cfg.systemName, this.cfg.appName, this.cfg.appVersion));
        else if (!this.historyDone) {
          this.emitStatus('live', `Rithmic · history connection ${st}${d ? `: ${d}` : ''} — live data only`);
          this.finishHistory(gen);
        }
      },
      onData: (d) => {
        const m = rtDecode(d);
        if (gen === this.gen && m) this.onHistory(gen, m);
      },
    }));
  }

  private onHistory(gen: number, m: PbMessage): void {
    const sym = this.sym;
    if (!sym || this.historyDone) return;
    switch (m.int(RF.templateId)) {
      case RT.LOGIN_R: {
        const rc = rpCode(m) ?? ['0'];
        if (rc[0] !== '0') {
          this.emitStatus('live', `Rithmic · history login rejected (${rpError(rc)}) — live data only`);
          return this.finishHistory(gen);
        }
        this.histLoggedIn = true;
        const hb = Math.max(5, Math.min(60, m.double(RF.heartbeatInterval) ?? 30));
        clearInterval(this.histBeat);
        this.histBeat = setInterval(() => this.hist?.write(rtMsg.heartbeat()), hb * 800);
        this.hist?.write(rtMsg.heartbeat());
        this.hist?.write(rtMsg.minuteReplay(sym.symbol, sym.exchange, this.candleCursor.from, this.candleCursor.to));
        this.hist?.write(rtMsg.tickReplay(sym.symbol, sym.exchange, this.tickCursor.from, this.tickCursor.to));
        return;
      }
      case RT.TIME_BARS_R: {
        const rc = rpCode(m);
        const cur = this.candleCursor;
        if (rc === undefined || m.strs(RF.rqHandlerRpCode).length) {
          const c = rtMinuteBar(m);
          if (c) {
            this.histCandles.set(c.t, c);
            cur.last = Math.max(cur.last, m.int(RF.marker) ?? 0);
            cur.rows++;
          }
          if (rc === undefined) return;
        }
        // End of one page: ask for the next one while the server stopped short of the window end.
        if (rc[0] !== '0' && rc[0] !== '7') this.emitStatus('live', `Rithmic · candle history: ${rpError(rc)}`);
        if (rc[0] === '0' && cur.rows > 0 && cur.last > 0 && cur.last < cur.to - 60 && ++cur.pages < this.H.maxPages) {
          cur.rows = 0;
          this.hist?.write(rtMsg.minuteReplay(sym.symbol, sym.exchange, cur.last + 1, cur.to));
          return;
        }
        this.candlesDone = true;
        return this.maybeFinish(gen);
      }
      case RT.TICK_BARS_R: {
        const rc = rpCode(m);
        const cur = this.tickCursor;
        if (rc === undefined || m.strs(RF.rqHandlerRpCode).length) {
          const t = rtTickBar(m);
          // Pages restart at the last second seen: skip rows already received (same second, earlier microsecond).
          const key = t ? t.ts * 1000 + ((m.ints(RF.tbUsecs)[0] ?? 0) % 1000) : -1;
          // Within a page, trades can share a microsecond: all of them count.
          if (t && key > cur.pageFrom) {
            cur.lastKey = Math.max(cur.lastKey, key);
            this.histTicks.push(t);
            cur.rows++;
          }
          if (rc === undefined) return;
        }
        if (rc[0] !== '0' && rc[0] !== '7') this.emitStatus('live', `Rithmic · trade history: ${rpError(rc)}`);
        const lastSec = Math.floor(cur.lastKey / 1_000_000);
        if (rc[0] === '0' && cur.rows > 0 && lastSec < cur.to - 1 && this.histTicks.length < this.H.maxTicks && ++cur.pages < this.H.maxPages) {
          cur.rows = 0;
          cur.pageFrom = cur.lastKey;
          this.hist?.write(rtMsg.tickReplay(sym.symbol, sym.exchange, lastSec, cur.to));
          return;
        }
        this.ticksDone = true;
        return this.maybeFinish(gen);
      }
      default:
        return;
    }
  }

  private maybeFinish(gen: number): void {
    if (this.candlesDone && this.ticksDone) this.finishHistory(gen);
  }

  /** Candles + replayed trades, then the live trades that arrived meanwhile (no overlap, no gap). */
  private finishHistory(gen: number): void {
    if (this.historyDone || gen !== this.gen) return;
    this.historyDone = true;
    clearTimeout(this.histTimer);
    clearInterval(this.histBeat);
    try {
      this.hist?.write(rtMsg.logout());
    } catch {
      /* closing anyway */
    }
    this.hist?.close();
    this.hist = undefined;
    const noHistory = this.histCandles.size === 0 && this.histTicks.length === 0;
    const firstLive = this.liveBuffer.length ? this.liveBuffer[0].ts : Infinity;
    const ticks = this.histTicks.filter((t) => t.ts < firstLive).concat(this.liveBuffer);
    ticks.sort((a, b) => a.ts - b.ts);
    const firstTick = ticks.length ? ticks[0].ts : Infinity;
    const candles = [...this.histCandles.values()].filter((c) => c.t + 60_000 <= firstTick).sort((a, b) => a.t - b.t);
    this.histTicks = [];
    this.liveBuffer = [];
    this.history(gen, candles, 60_000, 'open', ticks);
    // An empty replay is not an error, but say so: otherwise the chart just waits with no reason given.
    if (noHistory)
      this.emitStatus(
        'live',
        `Rithmic · ${this.sym?.symbol} — Rithmic sent no history for this contract (the Rithmic Test system has little or none; outside trading hours nothing new arrives). Candles start with the next live trade.`,
      );
  }

  protected disconnect(): void {
    if (sessionOwner === this) sessionOwner = undefined;
    clearInterval(this.beat);
    clearInterval(this.histBeat);
    clearTimeout(this.histTimer);
    clearTimeout(this.bookTimer);
    this.bookTimer = undefined;
    // Unsubscribe market data before logging out (clean session end, as Rithmic expects).
    if (this.ticker && this.sym) {
      try {
        this.ticker.write(rtMsg.marketData(this.sym.symbol, this.sym.exchange, false));
      } catch {
        /* closing anyway */
      }
    }
    for (const c of [this.ticker, this.hist]) {
      try {
        c?.write(rtMsg.logout());
      } catch {
        /* closing anyway */
      }
      c?.close();
    }
    this.sysConn?.close();
    this.ticker = this.hist = this.sysConn = undefined;
  }
}

/** Test button: system list, then a ticker-plant login and logout. */
/** The system names the saved gateway offers (for the System picker). */
export function listRithmicSystems(transport: VendorTransport, timeoutMs = 10_000): Promise<{ systems: string[]; error?: string }> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r: { systems: string[]; error?: string }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      conn.close();
      resolve(r);
    };
    const timer = setTimeout(() => finish({ systems: [], error: 'no answer from the gateway within the timeout' }), timeoutMs);
    const conn = transport.open('rithmic', 'ws', {
      onState: (st, d) => {
        if (st === 'open') conn.write(rtMsg.systemInfo());
        else finish({ systems: [], error: `cannot reach the gateway: ${d ?? st}` });
      },
      onData: (d) => {
        const m = rtDecode(d);
        if (m && m.int(RF.templateId) === RT.SYSTEM_INFO_R) finish({ systems: m.strs(RF.systemName) });
      },
    });
  });
}

export function testRithmic(transport: VendorTransport, timeoutMs = 12_000): Promise<string> {
  // Testing logs in: with the chart connected, that second login would log the chart out.
  if (sessionOwner) return Promise.resolve('TradeMax is connected to Rithmic now — press Disconnect first, then Test (Rithmic keeps one session per login; a test login would log the chart out).');
  return new Promise((resolve) => {
    let done = false;
    let conn: VendorConn | undefined;
    const finish = (s: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      conn?.close();
      resolve(s);
    };
    const timer = setTimeout(() => finish('no answer from the Rithmic gateway within the timeout'), timeoutMs);
    void (transport.settings?.('rithmic') ?? Promise.resolve({})).then((raw) => {
      const s = raw as RithmicSettings;
      const system = s.systemName || RITHMIC_TEST_SYSTEM;
      let systems: string[] = [];
      const sys = (conn = transport.open('rithmic', 'ws', {
        onState: (st, d) => {
          if (st === 'open') sys.write(rtMsg.systemInfo());
          else if (!done && conn === sys) finish(`cannot reach the gateway: ${d ?? st} — check the gateway URL`);
        },
        onData: (d) => {
          const m = rtDecode(d);
          if (!m || m.int(RF.templateId) !== RT.SYSTEM_INFO_R) return;
          systems = m.strs(RF.systemName);
          sys.close();
          if (systems.length && !systems.includes(system)) return finish(`gateway reached, but it has no system "${system}". Available: ${systems.join(', ')}`);
          if (!s.hasUser || !s.hasPassword) return finish(`gateway reached (systems: ${systems.join(', ') || 'none listed'}) — enter user + password and Save to test the login`);
          const login = (conn = transport.open('rithmic', 'ws', {
            onState: (st, dd) => {
              if (st === 'open') login.write(rtMsg.login(INFRA.TICKER, system, s.appName || 'TradeMax', s.appVersion || '1.0', s.aggregatedQuotes !== false));
              else if (!done && conn === login) finish(`login connection ${st}${dd ? `: ${dd}` : ''}`);
            },
            onData: (dd) => {
              const r = rtDecode(dd);
              if (!r || r.int(RF.templateId) !== RT.LOGIN_R) return;
              const rc = rpCode(r) ?? ['0'];
              if (rc[0] !== '0') return finish(`login rejected: ${rpError(rc)}`);
              const who = [r.str(RF.fcmId) && `FCM ${r.str(RF.fcmId)}`, r.str(RF.ibId) && `IB ${r.str(RF.ibId)}`].filter(Boolean).join(', ');
              login.write(rtMsg.logout());
              finish(`OK — logged in to ${system}${who ? ` (${who})` : ''}`);
            },
          }));
        },
      }));
    });
  });
}
