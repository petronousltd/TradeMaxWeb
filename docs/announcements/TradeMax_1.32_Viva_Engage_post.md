**Title:** 🚀 TradeMax 1.32 is here: Kumo AI forecasts, sandboxed indicators and a full security overhaul

*(Attach: TradeMax_1.32_announcement.png)*

---

Hi everyone 👋

**TradeMax 1.32** is out! This release bundles everything from 1.30 to 1.32: a new AI forecasting panel, a complete security and order-safety audit, and a lot of work under the hood to make live data more reliable.

**✨ What's new**

🔮 **Kumo AI forecasts**
Ask an NVIDIA-hosted AI model where the market on your chart goes next and how far. Kumo reads TradeMax's own analysis (multi-timeframe trend, liquidity pools, order-flow delta and recent candles) and answers with a direction, a target, the price that would prove it wrong, and a time horizon, drawn straight on the chart. Every forecast is scored afterwards against what price really did, so you can see whether it beats chance on your market before relying on it.
👉 *Indicators & Strategies → Institutional → 🔮 Kumo AI forecast* (needs your own NVIDIA API key from build.nvidia.com)

🛡️ **Sandboxed custom indicators and plugins**
Custom indicators and plugins you upload now run in an isolated sandbox. They can't reach your accounts, saved credentials, the network or the order routing, and a script that hangs is stopped instead of freezing the app.

🔐 **Security and order-safety overhaul**
After a full audit of the app:
• Keys and passwords are encrypted, and broker connections are locked down
• A timed-out order is now looked up, never blindly re-sent or assumed rejected
• Stop-loss and take-profit orders are kept in step
• The daily loss lock closes positions across the whole account
• The TradingView webhook is hardened and routes to paper only

📡 **Stronger exchange feeds**
• Order books on OKX, Coinbase, Kraken, Deribit, Bitget and Bybit resync automatically when updates go missing
• Inverse contracts are shown in coins
• The multi-exchange BTC view lines up spot and perpetual prices
• FIX venue sessions are more robust

📊 **Liquidity scanner and multi-timeframe analysis**
• See WAIT / WATCH / PLAN for every asset on a feed in one click
• Top-down trend reading from 1D down to 5m
• Liquidity Map with where resting stops sit, and how each market has behaved around them

📦 **EXE and MSI installers**
Pick the one-click setup (.exe) or the MSI package. Both install per user and upgrade in place.

**⬆️ How to update**
Run the new installer (it upgrades in place, and your settings stay).
⚠️ *MT5 bridge users:* open *MetaTrader 5 bridge setup → Reinstall + compile* once after updating, because the bridge now uses a pairing token.

As always, live trading stays on **PAPER** until you arm it yourself. TradeMax is an analysis tool, and nothing in it is financial advice.

Questions, ideas or bugs? Reply in this thread. We'd love your feedback! 🙌

#TradeMax #Release #OrderFlow #Trading
