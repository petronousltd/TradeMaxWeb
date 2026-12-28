# TradeMax dxFeed bridge

Connects to a **dxFeed** market-data server with **your own dxFeed credentials** (the native/QD feed used by ATAS,
NinjaTrader, etc. — data server + auth server + login/password) and serves TradeMax's bridge protocol on a local
WebSocket. This gets CME / equities order flow straight from a dxFeed subscription into TradeMax **without ATAS**.

It uses dxFeed's official .NET API (`DxFeed.Graal.Net`) — the same vendor library the ATAS plugin uses underneath —
because that is the only client that implements the login/password + authorization-server flow. The old Python
`dxfeed` package cannot authenticate to a real server, so it is not used here.

## Why you might not need this

- If your provider can issue **dxLink** access (a `wss://…` endpoint + token), you don't need this bridge at all —
  TradeMax connects natively: **Tools → Connections → dxFeed**.
- If your dxFeed data is reachable through **ATAS**, the **ATAS bridge** (Tools → Bridges → ATAS) already works and is
  the vendor-sanctioned route.

Use this bridge when you want dxFeed **direct, without ATAS**, and your licence allows a custom client.

## ⚠ Licence check first

Your login (e.g. an `ATAS_…` login) may be **provisioned for a specific application**. dxFeed licences are often
per-application, and the authorization server can **reject a different client**. Before relying on this, ask your
provider: *"may this login be used by a non-ATAS / custom client?"* If the answer is no, use dxLink or the ATAS bridge.

## Requirements

- **.NET 8 SDK** — <https://dotnet.microsoft.com/download>
- Windows x64 also needs the **Visual C++ 2015–2022 redistributable** (x64) for the dxFeed Graal native library.
- Your dxFeed **data server**, **login** and **password** (the values you entered in ATAS's dxFeed connection form).

## Setup

1. Copy the example config and fill in your details (this file stays on your machine, never uploaded):

   ```
   copy dxfeed-bridge.config.example.json dxfeed-bridge.config.json
   ```

   | field       | meaning                                                                 |
   |-------------|-------------------------------------------------------------------------|
   | `address`   | dxFeed **Data server**, e.g. `carema.dxfeed.com:7920`                    |
   | `user`      | your dxFeed **Login**                                                    |
   | `password`  | your dxFeed **Password**                                                 |
   | `token`     | optional entitlement token — if set, `user`/`password` are ignored      |
   | `symbol`    | dxFeed symbol, e.g. `/ESH26:XCME`, `/NQH26:XCME`, `/GCG26:XCEC`          |
   | `tickSize`  | instrument tick (ES `0.25`, NQ `0.25`, GC `0.1`) — sizes TradeMax's rows |
   | `port`      | local port TradeMax connects to (default `8769`)                        |

   The separate **auth server** (`get.dxfeed.com`) is handled by the dxFeed library from your login/password — you do
   not enter it here.

2. Build and run:

   ```
   dotnet build -c Release
   dotnet run -c Release -- dxfeed-bridge.config.json
   ```

   You should see `dxFeed connected; streaming TimeAndSale.` For a quick test with no credentials, set `address` to
   `demo.dxfeed.com:7300` and leave `user`/`password` empty — you'll get delayed demo data.

3. In TradeMax: **Home → Feed → "dxFeed bridge" → Start**. It connects to `ws://127.0.0.1:8769` and shows live trades
   with the exchange aggressor side (green buys / red sells) and footprint.

## What it does / doesn't (v1)

- ✅ Live **trades** with the real exchange aggressor side (dxFeed `TimeAndSale`), from which TradeMax builds the
  footprint, delta, CVD and every tool.
- ⬜ No historical warm-up bars or order-book depth yet — the chart builds forward from the moment you connect.
  (Both can be added via dxFeed `Candle` and `Order` subscriptions; ask and we'll extend it.)

## Security

Your credentials live only in `dxfeed-bridge.config.json` on your machine and are sent only to dxFeed. Keep that file
private — it is git-ignored. Never paste your login/password into chat or anything that leaves your computer.

## Troubleshooting

- **`dxFeed connection failed`** — wrong server/login, or the login is app-bound (see the licence check above).
- **`Cannot listen on port 8769`** — another bridge is using it; change `port` here and reconnect in TradeMax.
- **Compile error on `User`/`Password` or `TimeAndSale`** — your installed `DxFeed.Graal.Net` version differs; check
  its samples for the exact call and adjust `ConnectDxFeed()` in `Program.cs`.
