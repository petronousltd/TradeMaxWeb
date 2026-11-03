# TradeMax

Order-flow and volume-analysis platform, built from custom code and open-source tooling only.

![TradeMax: live BTC chart with volume profile, VWAP, cumulative delta and the DOM](docs/images/tradeMax-chart.png)

* **Footprint charts:** bid × ask per row, POC, 400% diagonal imbalances, stacked imbalances, and delta/volume per bar.
* **Volume profile:** POC, 70% value area, **HVN/LVN** detection as support/resistance zones.
* **Market profile (TPO):** letters per 30 min, initial balance, single prints.
* **Cumulative delta** pane, plus swing and single-bar **delta divergence**.
* **Absorption detection** two ways: from the footprint (effort without result at the extreme), and from the book (a passive level hit and refilled).
* **Liquidity heatmap** and **DOM** ladder: resting size, recent aggression, stacking/pulling, book imbalance.
* **Creamer-process strategy engine:**
  * environment (value migration + gamma regime input)
  * location (Fib 0.705/0.786/0.886 outside value)
  * confirmation (absorption → dominance shift → failed retest)
  * execution (stop beyond failure, value reclaim checkpoint, swing target, trailing)
  * risk rules (NY window, participation threshold, 2-loss lockout, risk-based sizing)
  * Paper broker by default.
* **Institutional flow:** session VWAP ±σ, block prints and sweeps reassembled from child fills, and the open-interest regime.
* **Positioning tab:**
  * crowd (all accounts) vs. top traders (Binance/Bybit)
  * OI, funding and taker ratio, with a plain-language read
  * live liquidations
  * CFTC COT/TFF import (banks, asset managers, hedge funds, retail)
* **Feeds:**
  * Free live crypto: Binance, Bybit, OKX, Bitget, Coinbase, Kraken Futures, Deribit, Hyperliquid. The aggressor side was verified per venue.
  * NinjaTrader 8 bridge for your licensed futures data (`bridges/ninjatrader/TradeMaxBridge.cs`).
  * Synthetic (offline, deterministic) and CSV replay.

* **Footprint on your candles:** Print Pro (dollar delta per price row, big prints, a Loupe Frame with a floating footprint panel), Pulse V2 (volume heat zones, POC glide line, HVN clusters) and XRay (pressure zones with price-axis pills and touch alerts).

## Screenshots

**Print Pro:** point at the cyan Loupe Frame and a floating panel shows the footprint of the candles inside it.

![Print Pro: Loupe Frame with its floating footprint panel and the settings card](docs/images/print-pro-loupe.png)

**Pulse V2:** rolling volume-profile heat bands, a gliding POC line and a pinned HVN cluster card.

![Pulse V2 heat zones, POC glide line and a cluster card](docs/images/pulse-v2-clusters.png)

**XRay:** pressure zones where unusually large volume traded, with price pills on the axis and a pinned callout.

![XRay pressure zones with price-axis pills and a selected zone](docs/images/xray-zones.png)

**Quantum Flow (⚛):** VPIN, Kyle λ, microprice and the other institutional tape-reading lanes.

![Quantum Flow panel and lanes](docs/images/quantum-flow.png)

Full user guide with every tool explained: **[docs/TradeMax_Master_User_Guide.docx](docs/TradeMax_Master_User_Guide.docx)**.

Roadmap to ATAS parity and beyond: **[docs/ROADMAP.md](docs/ROADMAP.md)**.

```bash
npm install
npm run dev         # browser at http://localhost:5173
npm test            # formula + strategy tests
npm run dist:win    # build the TradeMax Windows installer
```

Controls:
* Mouse wheel zooms bars.
* Wheel over the price axis, or Shift + wheel, zooms price.
* Drag pans.
* Double-click resets.

Full docs cover architecture diagrams, every indicator formula, the strategy mapping, the data-provider comparison, the licensing split and deployment: **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**.

> Educational software. Not financial advice. Synthetic data proves the code works, not that the strategy is profitable.
