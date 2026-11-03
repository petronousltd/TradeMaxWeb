// TradeMax DTC (Data and Trading Communications) market-data server.
// JSON encoding only (EncodingEnum JSON_ENCODING = 2): each message is a JSON object terminated by a
// single NUL byte. Clients that open with a *binary* ENCODING_REQUEST get a binary ENCODING_RESPONSE
// selecting JSON, after which the connection switches to NUL-terminated JSON.
// Loopback only, no authentication, no trading. Pure Node (no Electron) so it can be unit-tested.
//
// Message numbers / enums verified against the official DTCProtocol.proto
// (https://www.sierrachart.com/DTC_Files/DTCProtocol.proto, CURRENT_VERSION = 8).
'use strict';

const net = require('node:net');

const T = Object.freeze({
  LOGON_REQUEST: 1,
  LOGON_RESPONSE: 2,
  HEARTBEAT: 3,
  LOGOFF: 5,
  ENCODING_REQUEST: 6,
  ENCODING_RESPONSE: 7,
  MARKET_DATA_REQUEST: 101,
  MARKET_DEPTH_REQUEST: 102,
  MARKET_DATA_REJECT: 103,
  MARKET_DATA_SNAPSHOT: 104,
  MARKET_DEPTH_UPDATE_LEVEL: 106,
  MARKET_DATA_UPDATE_TRADE: 107,
  MARKET_DATA_UPDATE_BID_ASK: 108,
  MARKET_DEPTH_REJECT: 121,
  MARKET_DEPTH_SNAPSHOT_LEVEL: 122,
  SECURITY_DEFINITION_FOR_SYMBOL_REQUEST: 506,
  SECURITY_DEFINITION_RESPONSE: 507,
  SECURITY_DEFINITION_REJECT: 509,
});

const PROTOCOL_VERSION = 8;
const JSON_ENCODING = 2;
const AT_BID = 1;
const AT_ASK = 2;
const SUBSCRIBE = 1;
const UNSUBSCRIBE = 2;
const SNAPSHOT = 3;
const LOGON_SUCCESS = 1;
const DEPTH_INSERT_UPDATE = 1; // MARKET_DEPTH_INSERT_UPDATE_LEVEL
const DEPTH_DELETE = 2; // MARKET_DEPTH_DELETE_LEVEL
const FINAL_UPDATE_TRUE = 1;
const FINAL_UPDATE_FALSE = 2;
const FINAL_UPDATE_BEGIN_BATCH = 3;
const SECURITY_TYPE_FUTURE = 1;

const MAX_BUFFER = 1_000_000; // malformed-sender guard (same as the MT5 listener)
const MAX_WRITE_BACKLOG = 8 * 1024 * 1024; // slow-consumer guard
const DEFAULT_DEPTH_LEVELS = 20;
const MAX_DEPTH_LEVELS = 200;

/** Normalised map key for a price so binary noise never splits one level into two. */
const pkey = (p) => Number(p).toFixed(10);

function decimalsOf(tick) {
  if (!(tick > 0)) return 2;
  const s = String(tick);
  if (s.includes('e-')) return Math.min(9, Number(s.split('e-')[1]));
  const i = s.indexOf('.');
  return i < 0 ? 0 : Math.min(9, s.length - i - 1);
}

/** Top-n levels of one side as Map(priceKey → {price, size, level}) with 1-based level numbers. */
function sideMap(levels, n) {
  const m = new Map();
  const lim = Math.min(n, levels ? levels.length : 0);
  for (let i = 0; i < lim; i++) {
    const [price, size] = levels[i];
    if (!(size > 0)) continue;
    m.set(pkey(price), { price, size, level: m.size + 1 });
  }
  return m;
}

/**
 * Incremental depth updates turning `prev` (top n) into `next` (top n). Deletes first, then
 * inserts/updates. Returns [{Side, Price, Quantity, UpdateType, Level}].
 */
function diffBooks(prev, next, n) {
  const out = [];
  for (const [sideName, side] of [['bids', AT_BID], ['asks', AT_ASK]]) {
    const a = sideMap(prev ? prev[sideName] : [], n);
    const b = sideMap(next ? next[sideName] : [], n);
    for (const [k, lv] of a) {
      if (!b.has(k)) out.push({ Side: side, Price: lv.price, Quantity: 0, UpdateType: DEPTH_DELETE, Level: lv.level });
    }
    for (const [k, lv] of b) {
      const old = a.get(k);
      // Keyed by price: a level that merely shifted position is not re-sent (Level is informational).
      if (!old || old.size !== lv.size) {
        out.push({ Side: side, Price: lv.price, Quantity: lv.size, UpdateType: DEPTH_INSERT_UPDATE, Level: lv.level });
      }
    }
  }
  return out;
}

/** Binary ENCODING_RESPONSE: Size u16, Type u16, ProtocolVersion i32, Encoding i32, ProtocolType char[4]. */
function binaryEncodingResponse() {
  const b = Buffer.alloc(16);
  b.writeUInt16LE(16, 0);
  b.writeUInt16LE(T.ENCODING_RESPONSE, 2);
  b.writeInt32LE(PROTOCOL_VERSION, 4);
  b.writeInt32LE(JSON_ENCODING, 8);
  b.write('DTC\0', 12, 'latin1');
  return b;
}

/**
 * @param {{port?: number, host?: string, log?: (msg: string) => void, maxClients?: number}} opts
 */
function createDtcServer({ port = 11099, host = '127.0.0.1', log = () => undefined, maxClients = 16 } = {}) {
  /** @type {Set<Client>} */
  const clients = new Set();
  let server = null;
  let heartbeatTimer = null;

  // Current instrument + rolling state.
  let sym = null; // {symbol, exchange, tickSize, description, securityType, currencyValuePerIncrement}
  let lastBook = null;
  let lastBid = null; // [price, size]
  let lastAsk = null;
  let lastBidAskTs = 0;
  let stats = null;

  function resetState() {
    lastBook = null;
    lastBid = null;
    lastAsk = null;
    lastBidAskTs = 0;
    stats = { open: undefined, high: undefined, low: undefined, volume: 0, trades: 0, last: undefined, lastSize: undefined, lastTs: 0 };
  }
  resetState();

  function symbolMatches(symbol, exchange) {
    if (!sym || typeof symbol !== 'string' || !symbol) return false;
    const s = symbol.trim().toUpperCase();
    const want = sym.symbol.toUpperCase();
    if (s === want) return true;
    // Accept "SYMBOL-EXCHANGE" / "SYMBOL.EXCHANGE" if an exchange is configured.
    if (sym.exchange) {
      const ex = sym.exchange.toUpperCase();
      if (s === `${want}-${ex}` || s === `${want}.${ex}`) return true;
      if (exchange && String(exchange).toUpperCase() !== ex) return false;
    }
    return false;
  }

  class Client {
    constructor(sock) {
      this.sock = sock;
      this.mode = 'detect'; // 'detect' | 'json'
      this.bin = Buffer.alloc(0);
      this.text = '';
      this.loggedOn = false;
      this.heartbeatSec = 10;
      this.lastRx = Date.now();
      this.lastTx = 0;
      /** SymbolID → true (market data subscriptions to the current symbol) */
      this.md = new Set();
      /** SymbolID → numLevels (depth subscriptions) */
      this.depth = new Map();
    }

    send(msg) {
      if (this.sock.destroyed) return;
      if (this.sock.writableLength > MAX_WRITE_BACKLOG) {
        log('[dtc] slow consumer, dropping client');
        this.sock.destroy();
        return;
      }
      this.sock.write(JSON.stringify(msg) + '\0');
      this.lastTx = Date.now();
    }

    onData(chunk) {
      this.lastRx = Date.now();
      if (this.mode === 'detect') {
        this.bin = Buffer.concat([this.bin, chunk]);
        // Skip stray NULs/whitespace before deciding.
        let i = 0;
        while (i < this.bin.length && (this.bin[i] === 0 || this.bin[i] === 0x20 || this.bin[i] === 0x0a || this.bin[i] === 0x0d)) {
          // A 0x00 could be part of a binary header only at offset 1+, never as the first size byte of a
          // valid message (size >= 4), so skipping leading NULs is safe.
          i++;
        }
        if (i) this.bin = this.bin.subarray(i);
        if (this.bin.length === 0) return;
        if (this.bin[0] === 0x7b /* '{' */) {
          this.mode = 'json';
          const rest = this.bin;
          this.bin = Buffer.alloc(0);
          this.onJsonText(rest.toString('utf8'));
          return;
        }
        if (this.bin.length < 4) return;
        const size = this.bin.readUInt16LE(0);
        const type = this.bin.readUInt16LE(2);
        if (type !== T.ENCODING_REQUEST || size < 4 || size > 1024) {
          log(`[dtc] unsupported binary message type ${type}; only ENCODING_REQUEST is accepted in binary`);
          this.sock.destroy();
          return;
        }
        if (this.bin.length < size) return;
        const requested = size >= 12 ? this.bin.readInt32LE(8) : -1;
        const rest = this.bin.subarray(size);
        this.bin = Buffer.alloc(0);
        log(`[dtc] binary ENCODING_REQUEST (encoding ${requested}) → switching to JSON`);
        this.sock.write(binaryEncodingResponse());
        this.mode = 'json';
        if (rest.length) this.onJsonText(rest.toString('utf8'));
        return;
      }
      this.onJsonText(chunk.toString('utf8'));
    }

    onJsonText(s) {
      this.text += s;
      let i;
      while ((i = this.text.indexOf('\0')) >= 0) {
        const raw = this.text.slice(0, i).trim();
        this.text = this.text.slice(i + 1);
        if (!raw) continue;
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          log('[dtc] bad JSON from client ignored');
          continue;
        }
        if (msg && typeof msg === 'object') this.handle(msg);
      }
      if (this.text.length > MAX_BUFFER) this.text = '';
    }

    handle(m) {
      switch (Number(m.Type)) {
        case T.ENCODING_REQUEST:
          this.send({ Type: T.ENCODING_RESPONSE, ProtocolVersion: PROTOCOL_VERSION, Encoding: JSON_ENCODING, ProtocolType: 'DTC' });
          break;
        case T.LOGON_REQUEST: {
          const hb = Number(m.HeartbeatIntervalInSeconds);
          this.heartbeatSec = hb > 0 && hb <= 3600 ? hb : 10;
          this.loggedOn = true;
          this.send({
            Type: T.LOGON_RESPONSE,
            ProtocolVersion: PROTOCOL_VERSION,
            Result: LOGON_SUCCESS,
            ResultText: 'Connected to TradeMax',
            ServerName: 'TradeMax',
            MarketDataSupported: 1,
            TradingIsSupported: 0,
            SecurityDefinitionsSupported: 1,
            MarketDepthIsSupported: 1,
            MarketDepthUpdatesBestBidAndAsk: 0,
            HistoricalPriceDataSupported: 0,
            OCOOrdersSupported: 0,
            OrderCancelReplaceSupported: 0,
            BracketOrdersSupported: 0,
            ResubscribeWhenMarketDataFeedAvailable: 0,
            OneHistoricalPriceDataRequestPerConnection: 0,
            UsesMultiplePositionsPerSymbolAndTradeAccount: 0,
            SymbolExchangeDelimiter: '-',
          });
          break;
        }
        case T.HEARTBEAT:
          break; // lastRx already updated
        case T.LOGOFF:
          this.sock.end();
          break;
        case T.MARKET_DATA_REQUEST:
          this.onMarketDataRequest(m);
          break;
        case T.MARKET_DEPTH_REQUEST:
          this.onDepthRequest(m);
          break;
        case T.SECURITY_DEFINITION_FOR_SYMBOL_REQUEST:
          this.onSecDef(m);
          break;
        default:
          // Unsupported request types are ignored (trading, historical, account messages).
          break;
      }
    }

    onMarketDataRequest(m) {
      const id = Number(m.SymbolID) >>> 0;
      const action = m.RequestAction === undefined ? SUBSCRIBE : Number(m.RequestAction);
      if (action === UNSUBSCRIBE) {
        this.md.delete(id);
        return;
      }
      if (!symbolMatches(m.Symbol, m.Exchange)) {
        this.send({ Type: T.MARKET_DATA_REJECT, SymbolID: id, RejectText: `Unknown symbol ${m.Symbol || ''}. TradeMax is streaming ${sym ? sym.symbol : 'nothing'}.` });
        return;
      }
      this.send(marketDataSnapshot(id));
      if (action !== SNAPSHOT) this.md.add(id);
    }

    onDepthRequest(m) {
      const id = Number(m.SymbolID) >>> 0;
      const action = m.RequestAction === undefined ? SUBSCRIBE : Number(m.RequestAction);
      if (action === UNSUBSCRIBE) {
        this.depth.delete(id);
        return;
      }
      if (!symbolMatches(m.Symbol, m.Exchange)) {
        this.send({ Type: T.MARKET_DEPTH_REJECT, SymbolID: id, RejectText: `Unknown symbol ${m.Symbol || ''}` });
        return;
      }
      const req = Number(m.NumLevels);
      const n = req > 0 ? Math.min(req, MAX_DEPTH_LEVELS) : DEFAULT_DEPTH_LEVELS;
      this.depth.set(id, n);
      this.sendDepthSnapshot(id, n);
    }

    sendDepthSnapshot(id, n) {
      const rows = [];
      if (lastBook) {
        for (const [sideName, side] of [['bids', AT_BID], ['asks', AT_ASK]]) {
          for (const lv of sideMap(lastBook[sideName], n).values()) rows.push({ Side: side, Price: lv.price, Quantity: lv.size, Level: lv.level });
        }
      }
      const dt = lastBook ? lastBook.ts / 1000 : Date.now() / 1000;
      if (rows.length === 0) {
        // Empty book: a single message flagged first+last tells the client the snapshot is complete.
        this.send({ Type: T.MARKET_DEPTH_SNAPSHOT_LEVEL, SymbolID: id, Side: 0, Price: 0, Quantity: 0, Level: 0, IsFirstMessageInBatch: 1, IsLastMessageInBatch: 1, DateTime: dt });
        return;
      }
      rows.forEach((r, i) =>
        this.send({
          Type: T.MARKET_DEPTH_SNAPSHOT_LEVEL,
          SymbolID: id,
          ...r,
          IsFirstMessageInBatch: i === 0 ? 1 : 0,
          IsLastMessageInBatch: i === rows.length - 1 ? 1 : 0,
          DateTime: dt,
        }),
      );
    }

    onSecDef(m) {
      const RequestID = Number(m.RequestID) | 0;
      if (!symbolMatches(m.Symbol, m.Exchange)) {
        this.send({ Type: T.SECURITY_DEFINITION_REJECT, RequestID, RejectText: `Unknown symbol ${m.Symbol || ''}` });
        return;
      }
      const tick = sym.tickSize;
      this.send({
        Type: T.SECURITY_DEFINITION_RESPONSE,
        RequestID,
        Symbol: sym.symbol,
        Exchange: sym.exchange,
        SecurityType: sym.securityType,
        Description: sym.description,
        MinPriceIncrement: tick,
        PriceDisplayFormat: decimalsOf(tick), // PRICE_DISPLAY_FORMAT_DECIMAL_n == n
        CurrencyValuePerIncrement: sym.currencyValuePerIncrement,
        IsFinalMessage: 1,
        FloatToIntPriceMultiplier: 1,
        IntegerToFloatPriceDivisor: 1,
        UpdatesBidAskOnly: 0,
        HasMarketDepthData: 1,
        DisplayPriceMultiplier: 1,
        IsDelayed: 0,
      });
    }
  }

  function marketDataSnapshot(id) {
    const s = { Type: T.MARKET_DATA_SNAPSHOT, SymbolID: id };
    if (stats.open !== undefined) {
      s.SessionOpenPrice = stats.open;
      s.SessionHighPrice = stats.high;
      s.SessionLowPrice = stats.low;
    }
    s.SessionVolume = stats.volume;
    s.SessionNumTrades = stats.trades;
    if (stats.last !== undefined) {
      s.LastTradePrice = stats.last;
      s.LastTradeVolume = stats.lastSize;
      s.LastTradeDateTime = stats.lastTs / 1000;
    }
    if (lastBid) {
      s.BidPrice = lastBid[0];
      s.BidQuantity = lastBid[1];
    }
    if (lastAsk) {
      s.AskPrice = lastAsk[0];
      s.AskQuantity = lastAsk[1];
    }
    if (lastBidAskTs) s.BidAskDateTime = lastBidAskTs / 1000;
    return s;
  }

  function onConnection(sock) {
    const ra = sock.remoteAddress;
    if (ra !== '127.0.0.1' && ra !== '::ffff:127.0.0.1' && ra !== '::1') return sock.destroy();
    if (clients.size >= maxClients) return sock.destroy();
    sock.setNoDelay(true);
    const c = new Client(sock);
    clients.add(c);
    log(`[dtc] client connected (${clients.size})`);
    sock.on('data', (d) => c.onData(d));
    sock.on('error', () => undefined);
    sock.on('close', () => {
      clients.delete(c);
      log(`[dtc] client disconnected (${clients.size})`);
    });
  }

  function heartbeatTick() {
    const now = Date.now();
    for (const c of clients) {
      if (!c.loggedOn) {
        if (now - c.lastRx > 60_000) c.sock.destroy(); // never logged on
        continue;
      }
      const ms = c.heartbeatSec * 1000;
      if (now - c.lastRx > Math.max(3 * ms, 15_000)) {
        log('[dtc] client heartbeat timeout');
        c.sock.destroy();
        continue;
      }
      if (now - c.lastTx >= ms) c.send({ Type: T.HEARTBEAT, NumDroppedMessages: 0, CurrentDateTime: Math.floor(now / 1000) });
    }
  }

  return {
    /** Start listening. Resolves with the bound port (useful with port 0). */
    start() {
      if (server) return Promise.resolve(server.address().port);
      return new Promise((resolve, reject) => {
        const s = net.createServer(onConnection);
        s.once('error', (e) => {
          server = null;
          log(`[dtc] listen failed: ${e.message}`);
          reject(e);
        });
        s.listen(port, host, () => {
          server = s;
          s.on('error', () => undefined);
          heartbeatTimer = setInterval(heartbeatTick, 1000);
          if (heartbeatTimer.unref) heartbeatTimer.unref();
          log(`[dtc] listening on ${host}:${s.address().port}`);
          resolve(s.address().port);
        });
      });
    },

    /** Send LOGOFF to every client, close sockets and the listener. */
    stop() {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = null;
      for (const c of clients) {
        c.send({ Type: T.LOGOFF, Reason: 'TradeMax DTC server stopping', DoNotReconnect: 0 });
        c.sock.end();
        setTimeout(() => c.sock.destroy(), 500).unref();
      }
      const s = server;
      server = null;
      if (!s) return Promise.resolve();
      return new Promise((resolve) => s.close(() => resolve()));
    },

    /**
     * Set the single instrument TradeMax is streaming. Changing to a different symbol rejects
     * existing subscriptions (clients must re-request) and clears the cached book/stats.
     * @param {string} symbol
     * @param {{tickSize?: number, description?: string, exchange?: string, securityType?: number, currencyValuePerIncrement?: number}} [info]
     */
    setSymbol(symbol, info = {}) {
      const tickSize = info.tickSize > 0 ? info.tickSize : 0.01;
      const changed = !sym || sym.symbol !== symbol;
      sym = {
        symbol: String(symbol),
        exchange: info.exchange ? String(info.exchange) : '',
        tickSize,
        description: info.description ? String(info.description) : String(symbol),
        securityType: Number.isInteger(info.securityType) ? info.securityType : SECURITY_TYPE_FUTURE,
        currencyValuePerIncrement: info.currencyValuePerIncrement > 0 ? info.currencyValuePerIncrement : tickSize,
      };
      if (!changed) return;
      resetState();
      for (const c of clients) {
        for (const id of c.md) c.send({ Type: T.MARKET_DATA_REJECT, SymbolID: id, RejectText: `TradeMax switched to ${sym.symbol}` });
        for (const id of c.depth.keys()) c.send({ Type: T.MARKET_DEPTH_REJECT, SymbolID: id, RejectText: `TradeMax switched to ${sym.symbol}` });
        c.md.clear();
        c.depth.clear();
      }
    },

    /** @param {{ts: number, price: number, size: number, side: 'buy'|'sell'}} t */
    publishTrade(t) {
      if (!sym || !t || !(t.size > 0) || !Number.isFinite(t.price)) return;
      if (stats.open === undefined) {
        stats.open = stats.high = stats.low = t.price;
      } else {
        if (t.price > stats.high) stats.high = t.price;
        if (t.price < stats.low) stats.low = t.price;
      }
      stats.volume += t.size;
      stats.trades += 1;
      stats.last = t.price;
      stats.lastSize = t.size;
      stats.lastTs = t.ts;
      const AtBidOrAsk = t.side === 'buy' ? AT_ASK : t.side === 'sell' ? AT_BID : 0;
      for (const c of clients) {
        for (const id of c.md) c.send({ Type: T.MARKET_DATA_UPDATE_TRADE, SymbolID: id, AtBidOrAsk, Price: t.price, Volume: t.size, DateTime: t.ts / 1000 });
      }
    },

    /** @param {{ts: number, bids: [number, number][], asks: [number, number][]}} book */
    publishBook(book) {
      if (!sym || !book || !Array.isArray(book.bids) || !Array.isArray(book.asks)) return;
      const prev = lastBook;
      // Renderer data: drop malformed levels (null, non-array, non-numeric) instead of throwing in the main process.
      const levels = (side) => side.filter((l) => Array.isArray(l) && Number.isFinite(l[0]) && Number.isFinite(l[1])).map((l) => [l[0], l[1]]);
      lastBook = { ts: book.ts, bids: levels(book.bids), asks: levels(book.asks) };

      // Best bid/ask.
      const bb = lastBook.bids.find((l) => l[1] > 0) || null;
      const ba = lastBook.asks.find((l) => l[1] > 0) || null;
      const same = (a, b) => (a === null && b === null) || (a && b && a[0] === b[0] && a[1] === b[1]);
      if (!same(bb, lastBid) || !same(ba, lastAsk)) {
        lastBid = bb;
        lastAsk = ba;
        lastBidAskTs = book.ts;
        const msg = { BidPrice: bb ? bb[0] : 0, BidQuantity: bb ? bb[1] : 0, AskPrice: ba ? ba[0] : 0, AskQuantity: ba ? ba[1] : 0, DateTime: Math.floor(book.ts / 1000) };
        for (const c of clients) for (const id of c.md) c.send({ Type: T.MARKET_DATA_UPDATE_BID_ASK, SymbolID: id, ...msg });
      }

      // Incremental depth (diff cached per requested level count).
      const cache = new Map();
      const dt = book.ts / 1000;
      for (const c of clients) {
        for (const [id, n] of c.depth) {
          let d = cache.get(n);
          if (!d) cache.set(n, (d = diffBooks(prev, lastBook, n)));
          d.forEach((u, i) => {
            const FinalUpdateInBatch = i === d.length - 1 ? FINAL_UPDATE_TRUE : i === 0 ? FINAL_UPDATE_BEGIN_BATCH : FINAL_UPDATE_FALSE;
            c.send({ Type: T.MARKET_DEPTH_UPDATE_LEVEL, SymbolID: id, ...u, DateTime: dt, NumOrders: 0, FinalUpdateInBatch });
          });
        }
      }
    },

    clientCount() {
      return clients.size;
    },
  };
}

module.exports = { createDtcServer, diffBooks, DTC_TYPES: T };
