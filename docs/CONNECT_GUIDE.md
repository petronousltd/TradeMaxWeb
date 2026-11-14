# Connecting TradeMax to your licensed data and broker accounts

Every connection below uses an account you already have with that platform or vendor, and its data fees apply.
TradeMax never sends orders until you switch to LIVE and type the account name, and the bridges refuse order
commands unless you turn on **Allow order commands from TradeMax** in the bridge's own settings.

**Checking it worked:** after **Start**, the status line should show *Connected*. The first candles fill in
from history within a few seconds, and live trades follow. The **Indicators** menus show green ● badges next to
order-flow tools when the data includes the real buy/sell side.

If something fails, open **Tools → Bridges** (for the bridges) or **Tools → Connections** (for the vendors). The
last error is shown there; send it to me.

---

## Bridges (the platform runs on this PC and passes its data to TradeMax)

### NinjaTrader 8 bridge
1. Install NinjaTrader 8 and connect it to your data (Rithmic, CQG, Tradovate or Kinetick). Your NinjaTrader
   account must be usable from your country: NinjaTrader currently refuses yours.
2. In TradeMax: **Tools → Bridges → NinjaTrader 8 → Install**. This copies `TradeMaxBridge.cs` to
   `Documents\NinjaTrader 8\bin\Custom\Indicators\`.
3. In NinjaTrader: **New → NinjaScript Editor**, then press **F5** to compile (or restart NinjaTrader).
4. Open a chart of the instrument you want (for example NQ 12-26). Right-click → **Indicators** → add
   **TradeMaxBridge**, leave Port at **8765**, and click OK.
   - Optional: turn on **Tick Replay** on the chart's data series to get real tick history.
5. In TradeMax: **Feed → NinjaTrader 8 bridge**, then **Start**.

### Apex (through the NinjaTrader bridge)
Follow the NinjaTrader 8 steps above, with NinjaTrader connected to your Apex Rithmic or Tradovate login. Then
choose **Feed → Apex** in TradeMax. Apex's rules restrict automated trading, so use LIVE MANUAL, not AUTO.

### MetaTrader 5 bridge
1. Open your MT5 terminal and log in to your broker account.
2. In TradeMax: **Tools → Bridges → MT5 → Install bridge**. This copies and compiles `TradeMaxBridge.mq5` into
   `MQL5\Experts\`. To do it by hand instead, copy the file there and compile it in MetaEditor.
3. In MT5: **Tools → Options → Expert Advisors**. Tick **Allow algorithmic trading** and **Allow WebRequest for
   listed URL**, then add `127.0.0.1`.
4. Drag **TradeMaxBridge** from Navigator → Expert Advisors onto a chart. Leave Port at **8766** and press
   **Algo Trading** on the toolbar so it turns green.
5. In TradeMax: **Feed → MetaTrader 5 bridge**, then **Start**.
   - Exchange symbols (futures, stocks) send the real buy/sell side. Forex/CFD symbols only have bid/ask, so
     their order flow is estimated (≈ badges).

### ATAS bridge, and Rithmic / Rithmic extended / CQG / AMP-CQG / StoneX-CQG / CTS / TAI-PAN (via ATAS)
All of these work the same way: ATAS makes the connection, and TradeMax reads it through the bridge.
1. Install ATAS and log in.
2. In ATAS: **Connections → Add** and choose the connection you bought data for: Rithmic, CQG, AMP (CQG),
   StoneX, CTS or TAI-PAN. Enter the login your broker or data provider gave you, then **Connect**. The status
   must turn green.
3. In TradeMax: **Tools → Bridges → ATAS → Install bridge**. This copies `TradeMax.AtasBridge.dll` to
   `%APPDATA%\ATAS\Indicators`. Then **restart ATAS**.
4. In ATAS, open a chart of the instrument (for example NQ) → **Indicators** → add **TradeMax Bridge**. Leave
   Port at **8768**.
5. In TradeMax: choose the matching feed, for example **Rithmic (via ATAS)** or plain **ATAS bridge**, then
   **Start**. Footprint history comes straight from the ATAS chart, so load a few days on that chart first.
   - The ATAS bridge passes data only and never places orders.

---

## Brokers & data vendors (TradeMax connects to them directly)

Enter your details in **Tools → Connections**, then click **Save** and **Test**. Logins are encrypted on this
PC with Windows' built-in encryption and only ever sent to that vendor.

### Rithmic (direct, R | Protocol API)
TradeMax logs in to Rithmic itself; ATAS is not needed. You get every trade with the exchange's real buy/sell side,
the order book, 1-minute candles for the last 3 days, and real trades for the last 2 hours.
1. You need a Rithmic login from your broker (for example AMP or Optimus) or your prop firm. Ask them to enable
   **R | Protocol API** access on it, plus the CME market data you want.
2. In TradeMax: **Tools → Connections → Rithmic (direct)**:
   - **Rithmic user** and **Password**: your Rithmic login;
   - **System name** `Rithmic Test` and **Gateway** `wss://rituz00100.rithmic.com:443` (the defaults);
   - **Save → Test**. *OK — logged in* means it works.
3. **Feed → Rithmic (direct, R | Protocol API)**, symbol **NQ** / **ES** / **GC** / **CL** (Rithmic picks the
   front month), a contract like `NQZ6`, or `SYMBOL.EXCHANGE`. Then **Start**.

**Live and prop-firm systems:** Rithmic only lets an app log in to live, paper-trading or prop-firm systems after it
passes their free **conformance test**. To do this:
1. Contact Rithmic (rithmic.com → Contact) and say you want R | Protocol API conformance for your app "TradeMax".
2. They will ask you to keep TradeMax logged in to Rithmic Test while they check it.
3. They then send you the production gateway address, the system names (for example *Rithmic 01*, *Rithmic Paper
   Trading* or your prop firm's system) and the **app name** they approved.
4. Enter all three in Tools → Connections → Rithmic. **Test** lists the systems each gateway offers.

Until then, use **Rithmic (via ATAS)** for your live Rithmic data.

### Interactive Brokers (TWS / IB Gateway)
1. You need an IBKR account with **CME real-time market data** subscribed (Account Management → Settings →
   Market Data Subscriptions → *CME Real-Time* (NP, L1), plus depth if you want the book).
2. Start **TWS** or **IB Gateway** and log in. Use the paper login to test first.
3. In TWS: **File → Global Configuration → API → Settings**:
   - tick **Enable ActiveX and Socket Clients**;
   - untick **Read-Only API** only if you want to send orders;
   - note the **Socket port**: TWS uses 7497 for paper and 7496 for live, Gateway uses 4002 / 4001;
   - add `127.0.0.1` to **Trusted IPs**.
4. In TradeMax, **Tools → Connections → Interactive Brokers**:
   - Host `127.0.0.1`, Port as above;
   - Client id: any number that no other API program uses (for example 17);
   - **Save → Test**.
5. In TradeMax: **Feed → Interactive Brokers**, symbol **NQ**, **ES**, **GC** or **CL** (the front month is
   picked automatically), then **Start**. Approve the API connection pop-up in TWS if it appears.

### Databento (CME futures with your API key, no other platform needed)
Real CME Group data (CME, CBOT, NYMEX, COMEX: ES, NQ, CL, GC, …) straight from Databento's official API. TradeMax
connects to the Databento Live gateway (`glbx-mdp3.lsg.databento.com`) and loads chart history from the Databento
Historical API.

> **Costs — read this first.** Databento **bills per usage**: live data and every historical request are charged
> to your Databento account (historical data by the amount downloaded). On top of that, **CME Group charges its own
> license fees** for live CME data, collected through Databento (non-professional / professional rates, per month).
> TradeMax does not add or see any of these charges. Check the prices and your usage in the Databento portal before
> you connect, and keep the history settings small (defaults: 600 one-minute bars + 30 minutes of trades per connect).

1. Create an account at **databento.com** and, in the portal, enable the **CME Globex (GLBX.MDP3)** live data
   license (this is where the CME fees are agreed).
2. Portal → **API keys**: copy a key (it starts with `db-`).
3. In TradeMax, **Tools → Connections → Databento**:
   - paste the **API key**, keep **Dataset** `GLBX.MDP3`;
   - **Depth schema**: `mbp-10` (10 levels, default), `mbp-1` (top of book, cheaper) or `none` (trades only);
   - **History**: number of 1-minute bars and minutes of exact trades loaded on connect (0 = off);
   - **Save → Test**. Test uses a free metadata call, so it does not cost data.
   - The key stays on this PC (Windows-encrypted) and is used only by TradeMax's background process: the live login
     sends only a one-time hash of it (Databento's challenge-response), history uses it as the HTTPS login.
4. In TradeMax: **Feed → Databento**, symbol **NQ**, **ES**, **GC** or **CL** (Databento's volume-led front month,
   for example `NQ.v.0`, rolled by Databento), a contract such as `NQZ6`, or a continuous code like `ES.c.0`,
   then **Start**.
   - Every trade carries the exchange's real aggressor side.
5. For the **Stops Tracker** exact mode, pick **Feed → Databento — MBO**. It streams market-by-order data (every
   order add / modify / cancel / fill with its order id, starting with the resting book), so stop orders are
   classified exactly instead of estimated. MBO is much heavier than MBP-10 and costs more.

TradeMax only reads market data from Databento. It never sends orders there.

### IQFeed (DTN IQConnect on this PC)
1. Subscribe to IQFeed with **CME / CBOT / NYMEX / COMEX real-time** exchange fees.
2. Install **IQFeed Client** from DTN, start **IQConnect**, and log in with your IQFeed login. Tick *Save
   login* and *Autoconnect*.
3. In TradeMax, **Tools → Connections → IQFeed**: keep the default ports (5009 Level 1, 9200 Level 2,
   9100 History, 9300 Admin), then **Save → Test**.
   - Login and product id are optional. Enter them only if you want TradeMax to start IQConnect's login itself.
4. In TradeMax: **Feed → IQFeed**, symbol **NQ**, **ES**, **GC** or **CL**, then **Start**.

### dxFeed, DataFeed Prime, DPrimeVU and TheTradingPit dxFeed (dxLink)
These four work the same way. Only who gives you the login differs.
1. Ask your provider (dxFeed itself, DataFeed Prime, DPrimeVU or TheTradingPit) for:
   - the **dxLink WebSocket endpoint** (it starts with `wss://`);
   - your **dxLink token**;
   - CME data entitlement on that token.
2. In TradeMax, **Tools → Connections →** choose the matching entry:
   - paste the **endpoint** and **token**;
   - optional: set **Order book source** (for example `GLBX`) for full depth, or leave it empty for top-of-book;
   - **Save → Test**.
3. In TradeMax: choose the matching **Feed**, symbol **NQ** / **ES** / **GC** / **CL** (or a full code like
   `/NQZ26:XCME`), then **Start**.
   - dxFeed sends the exchange's real buy/sell side for every trade.

---

## Not connecting? Check these first
| Message | Fix |
|---|---|
| *Bridge not running* / *connection refused* | The platform isn't open, or the indicator/EA isn't on a chart. Check the port numbers: NT8 8765, MT5 8766, ATAS 8768. |
| *No market data permissions* (IB) | Subscribe to CME real-time data in IBKR Account Management. Allow up to 24 h for it to activate. |
| *Not logged in* (IQFeed) | Open IQConnect and log in. The status must show connected. |
| *Databento refused the login* / *HTTP 401* | Wrong, deleted or mistyped API key: paste it again in Tools → Connections → Databento. |
| *Databento: …license…* / *not entitled* | Enable the CME Globex (GLBX.MDP3) live license in the Databento portal. |
| *Databento history incomplete* | The chart still runs live. History may be limited by your plan or by how recent the historical data is. |
| *AUTH failed* (dxLink) | Wrong or expired token, or the endpoint and token come from different providers. |
| Candles only, ≈ badges | The source has no real trade sides (forex/CFD in MT5). This is expected. |
