# DTC market-data server

TradeMax desktop can act as a **DTC (Data and Trading Communications) protocol server** so Sierra Chart and other DTC clients can chart the instrument TradeMax is streaming. The server is in `electron/dtcServer.cjs`.

- Transport: TCP, **127.0.0.1 only** (other addresses are refused), default port **11099**.
- Encoding: **JSON** (`EncodingEnum` `JSON_ENCODING = 2`). Each message is one JSON object followed by a NUL byte (`\0`).
- Binary handshake: a client may open with a binary `ENCODING_REQUEST` (16 bytes: `Size u16 | Type u16 = 6 | ProtocolVersion i32 | Encoding i32 | "DTC\0"`). TradeMax replies with a binary `ENCODING_RESPONSE` (Type 7) that selects JSON encoding. After that the connection uses NUL-terminated JSON. Clients that start in JSON skip this step. Binary encoding is not otherwise supported.
- No authentication (loopback only), no trading, no historical data. One symbol at a time: the one on the TradeMax chart.

## Connecting Sierra Chart

1. Start TradeMax desktop and open the instrument you want to chart. The DTC server must be enabled; it listens on 127.0.0.1:11099.
2. In Sierra Chart open **Global Settings >> Data/Trade Service Settings**.
3. Set **Service** to Sierra Chart's generic DTC client service. Depending on the Sierra Chart version this entry is called something like "DTC Protocol Server / SC DTC Data" (*check the exact name in your version's list*).
4. Under connection settings set **Server Address** `127.0.0.1` and **Port** `11099`. If an encoding option is offered, choose **JSON**. Leave username and password empty.
5. Leave the historical data server empty or disabled. TradeMax serves real-time data only, so charts build from the time you connect.
6. **File >> Connect to Data Feed**. Open a chart with the exact TradeMax symbol, for example `BTCUSDT`. `SYMBOL-EXCHANGE` also works when an exchange was set.

Not verified here: Sierra Chart was not available for testing, and the exact Service name in step 3 comes from memory. It is not confirmed that Sierra Chart's DTC client accepts a JSON-only server. If it insists on binary encoding, use a JSON-capable DTC client, or add binary encoding later.

## Supported messages

| Direction | Message | Type | Notes |
|---|---|---|---|
| C→S | ENCODING_REQUEST | 6 | Binary (first message) or JSON; answer always selects JSON (2) |
| S→C | ENCODING_RESPONSE | 7 | `ProtocolVersion` 8, `Encoding` 2, `ProtocolType` "DTC" |
| C→S | LOGON_REQUEST | 1 | `HeartbeatIntervalInSeconds` is respected (default 10) |
| S→C | LOGON_RESPONSE | 2 | `Result` 1, `ServerName` "TradeMax", `MarketDataSupported` 1, `MarketDepthIsSupported` 1, `SecurityDefinitionsSupported` 1, `TradingIsSupported` 0 |
| both | HEARTBEAT | 3 | Server sends at the client's interval and drops clients silent for more than 3 intervals |
| both | LOGOFF | 5 | Client LOGOFF closes the socket; the server sends LOGOFF on shutdown |
| C→S | MARKET_DATA_REQUEST | 101 | `RequestAction` 1 subscribe / 2 unsubscribe / 3 snapshot; `SymbolID` set by the client |
| S→C | MARKET_DATA_REJECT | 103 | Unknown symbol, or the TradeMax symbol changed |
| S→C | MARKET_DATA_SNAPSHOT | 104 | Session OHLC/volume/trades since the symbol was set, last trade, best bid/ask |
| S→C | MARKET_DATA_UPDATE_TRADE | 107 | `AtBidOrAsk` 2 = buy aggressor (at ask), 1 = sell aggressor (at bid); `DateTime` = Unix seconds (fractional ms) |
| S→C | MARKET_DATA_UPDATE_BID_ASK | 108 | Sent when the best bid or ask changes; `DateTime` = whole Unix seconds |
| C→S | MARKET_DEPTH_REQUEST | 102 | `NumLevels` (default 20, max 200) |
| S→C | MARKET_DEPTH_REJECT | 121 | Unknown symbol |
| S→C | MARKET_DEPTH_SNAPSHOT_LEVEL | 122 | One message per level with `IsFirstMessageInBatch` / `IsLastMessageInBatch`. An empty book is sent as one zero level flagged first and last |
| S→C | MARKET_DEPTH_UPDATE_LEVEL | 106 | Difference between consecutive books, keyed by price: `UpdateType` 1 insert/update, 2 delete (`Quantity` 0); `FinalUpdateInBatch` 3 begin, 2 more, 1 final |
| C→S | SECURITY_DEFINITION_FOR_SYMBOL_REQUEST | 506 | |
| S→C | SECURITY_DEFINITION_RESPONSE | 507 | `MinPriceIncrement` = tick size, `PriceDisplayFormat` = decimals of tick |
| S→C | SECURITY_DEFINITION_REJECT | 509 | Unknown symbol |

Type numbers and enum values come from the official `DTCProtocol.proto` (`CURRENT_VERSION = 8`). Note that `MARKET_DATA_UPDATE_BID_ASK` is **108**. Type 117 is a different (compact) variant.

### Example session (JSON, `\0` shown as ⏎)

```
C: {"Type":1,"ProtocolVersion":8,"HeartbeatIntervalInSeconds":10}⏎
S: {"Type":2,"ProtocolVersion":8,"Result":1,"ServerName":"TradeMax","MarketDataSupported":1,"TradingIsSupported":0,...}⏎
C: {"Type":101,"RequestAction":1,"SymbolID":1,"Symbol":"BTCUSDT","Exchange":""}⏎
S: {"Type":104,"SymbolID":1,"LastTradePrice":67000.1,...}⏎
S: {"Type":107,"SymbolID":1,"AtBidOrAsk":2,"Price":67000.2,"Volume":0.15,"DateTime":1730230000.123}⏎
```
