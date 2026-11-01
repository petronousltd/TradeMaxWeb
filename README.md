# TradeMax

Order-flow and volume-analysis platform, built from custom code and open-source tooling only.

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
