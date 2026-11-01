# TradeMax — Architecture, Formulas, Data & Licensing

TradeMax is an order-flow and volume-analysis platform built only from custom code and permissively licensed open-source tooling (TypeScript, Vite, Vitest, Electron). It contains **no ATAS code, assets or data formats**. "Inspired by" means the same *categories* of tools (footprint, profiles, heatmap, DOM). These are standard market-microstructure concepts, not proprietary features.

---

## 1. System architecture

```mermaid
flowchart LR
  subgraph Feeds["feeds/ (MarketFeed interface)"]
    BIN[Binance USD-M<br/>aggTrade + depth20]
    BYB[Bybit linear<br/>publicTrade + orderbook.50]
    SYN[Synthetic generator<br/>deterministic, offline]
    CSV[CSV replay<br/>your licensed data]
    FUT[(future: Rithmic / CQG /<br/>Databento / IB adapters)]
  end

  subgraph Core["core/ (pure, framework-free)"]
    FP[FootprintAggregator]
    VP[VolumeProfile · valueArea · volumeNodes]
    MP[marketProfile TPO]
    DL[cumulativeDelta · divergences]
    IM[imbalances · stacked]
    AB[footprintAbsorption · BookAbsorptionDetector]
    HM[LiquidityHeatmap]
    DOM[DomState]
  end

  subgraph Strat["strategy/"]
    CR[CreamerEngine<br/>state machine]
    RK[RiskManager]
  end

  subgraph Exec["exec/ (Broker interface)"]
    PB[PaperBroker]
    LB[(future: live broker adapter)]
  end

  subgraph UI["ui/ (Canvas 2D)"]
    CH[ChartView]
    DV[DomView]
  end

  BIN & BYB & SYN & CSV -->|Trade / BookSnapshot| APP[app.ts<br/>OrderflowApp]
  FUT -.-> APP
  APP --> FP --> AB
  APP --> HM & DOM
  FP -->|closed bars| CR
  CR --> RK
  CR -->|enter / moveStop / flatten| PB
  PB -->|fills| CR
  LB -.-> CR
  APP -->|derived(): profiles, CVD, nodes, TPO| CH
  APP --> DV
```

### Module boundaries

| Layer | Folder | Depends on | Notes |
|---|---|---|---|
| Types & math | `src/core` | nothing | Pure functions/classes, unit-tested, no DOM, so it runs in Node, a browser, a Web Worker or a server. |
| Data adapters | `src/feeds` | `core/types` | Implement `MarketFeed`. Adding a provider never touches analytics or UI. |
| Strategy | `src/strategy` | `core`, `exec` interface | Consumes **closed bars only** (no repainting). |
| Execution | `src/exec` | `core/types` | `Broker` interface; `PaperBroker` simulates fills from the trade stream. |
| Orchestration | `src/app.ts` | all of the above | Rebuilt on every connect, so state never leaks between feeds. |
| Presentation | `src/ui`, `index.html` | `app` | Canvas 2D; redraw only when `app.dirty`. |
| Desktop shell | `electron/` | built `dist/` | Loads the static build; sandboxed renderer, no Node integration. |

### Data flow & latency path

```mermaid
sequenceDiagram
  participant WS as WebSocket feed
  participant A as OrderflowApp
  participant F as Footprint
  participant S as CreamerEngine
  participant B as PaperBroker
  participant R as rAF render loop
  WS->>A: trade (parsed once)
  A->>F: add(trade)  O(1)
  alt bar rolled
    F-->>A: closed bar
    A->>S: onBarClose (absorption, pivots, state machine)
    S->>B: enter(...)
  end
  A->>B: onTrade (fills stops/targets intrabar)
  A->>A: dirty = true
  R->>A: if dirty → render (≤ 1 per frame)
```

### Performance design (requirement 7)

* **O(1) per trade.** Footprint, DOM and book-absorption updates are hash-map increments. Prices are mapped to integer rows (`PriceGrid`), so no float-keyed maps and no drift.
* **Decoupled rendering.** Feeds can push 1,000s of messages per second. The UI draws at most once per animation frame, and only when something changed.
* **Throttled heavy analytics.** Session profile, value area, HVN/LVN, TPO, CVD and divergences are recomputed at most every 250 ms (`app.derived()`), not per trade.
* **Bounded memory.** Bars, heatmap columns, events and absorption marks live in ring buffers.
* **Heatmap rasterisation.** It is drawn into an ImageData of at most 480 px × visible rows, then GPU-scaled. Cost is independent of history length.
* **Measured on this machine:** about 1.9 M synthetic trades back-filled in about 10 s in the browser, with chart render times of 3–14 ms.
* **Next steps if needed:** move `core` into a Web Worker (it is already DOM-free), use transferable typed arrays for heatmap columns, use WebGL for the heatmap and cluster layers, and use SharedArrayBuffer ring buffers for multi-chart setups.

---

## 2. Indicator formulas

Notation: for a bar, `bid[r]` is aggressive **sell** volume at row `r` (trades that hit the bid), and `ask[r]` is aggressive **buy** volume (trades that lifted the offer). `row = round(price / rowSize)`.

### Footprint (`core/footprint.ts`)
* `volume = Σ (bid[r] + ask[r])`, `delta = Σ (ask[r] − bid[r])`
* `maxDelta` and `minDelta` are the extremes of the running intrabar delta.
* Bar POC = `argmax_r (bid[r] + ask[r])`.

### Bid/ask imbalance (`core/imbalance.ts`)
Diagonal comparison (the prices that were quoted together):
* buy imbalance at r ⇔ `ask[r] ≥ k · bid[r−1]` and `ask[r] ≥ minVol`
* sell imbalance at r ⇔ `bid[r] ≥ k · ask[r+1]` and `bid[r] ≥ minVol`
* The default `k = 4` (400%), Creamer's setting. An empty opposite cell counts as ratio ∞.
* A **stacked** imbalance is ≥ 3 consecutive rows with an imbalance on the same side.

### Volume profile & value area (`core/volumeProfile.ts`)
* Profile: `V[r] = Σ_bars (bid[r] + ask[r])`; POC = `argmax V`.
* **Value area** (CBOT method): start at the POC. Repeatedly add the neighbouring row (above or below) with the larger volume, until `Σ ≥ 70% · ΣV`. VAH and VAL are the bounds.

### HVN / LVN (`core/volumeProfile.ts → volumeNodes`)
1. Smooth with a centred moving average: `S[r] = mean(V[r−h … r+h])`. In the app, `h` scales with profile height.
2. An **HVN** is a local maximum of `S` with `S ≥ 0.25·max(S)` and topographic prominence `≥ 0.3·S[peak]`. Prominence is the height above the higher of the two key saddles. The zone extends while `S ≥ 0.7·S[peak]`.
3. An **LVN** is the minimum of `S` between consecutive HVNs, if `S[trough] ≤ 0.5·min(S[HVN₁], S[HVN₂])`. Strength = `1 − S[trough]/min(...)`.
4. HVNs act as acceptance areas (support/resistance and magnets). LVNs act as rejection or fast-move areas.

### Market profile / TPO (`core/marketProfile.ts`)
* Each 30-minute bracket gets a letter (A, B, …). Every row between the bracket's low and high receives that letter.
* TPO POC and the 70% value area use the same expansion rule, applied to TPO counts.
* Initial balance (IB) = the range of the first 2 brackets.
* Single prints = rows with exactly 1 TPO.

### Cumulative delta (`core/delta.ts`)
* Each bar's CVD candle: `open = CVD₍ᵢ₋₁₎`, `close = open + delta`, `high = open + maxDelta`, `low = open + minDelta`.
* **Swing divergence**:
  * Bearish: price pivot high Hᵢ > Hⱼ (higher high) while CVD high is lower at i than at j.
  * Bullish: price pivot low Lᵢ < Lⱼ while CVD low is higher.
  * Pivots are fractals of strength n. Each signal is only knowable n bars later (`confirmedAt`).
* **Bar divergence**: an up-close bar with negative delta (bullish), or a down-close bar with positive delta (bearish), when `|delta|/volume ≥ 0.1`.

### Absorption (`core/absorption.ts`)
**Footprint absorption** is evaluated on closed bars. For sell absorption, with the zone being the lowest 3 rows:

| Test | Formula | Default |
|---|---|---|
| Effort concentrated at the extreme | `share = Σ_zone bid / Σ_bar bid` | ≥ 0.35 |
| One-sided | `(Σ_zone bid − Σ_zone ask) / Σ_zone vol` | ≥ 0.25 |
| No result | `(close − low) / (high − low)` | ≥ 0.5 |

`score = mean(norm(test / threshold))`, where `norm(1×) = 0.5` and `norm(≥2×) = 1`. Buy absorption mirrors this at the high.

**Book absorption** uses trades plus depth. While the best bid stays at price P, sum the aggressive sells printed at P. It fires when all of these hold:
* `traded ≥ minVolume`
* `traded ≥ refillRatio × displayedSize(P at episode start)`
* P has held for `≥ minHoldMs`

That combination means hidden or refilled passive liquidity (an iceberg or a reloading buyer). The episode resets if the level is pulled or traded through. Thresholds are in contracts/coins, so they are set per instrument (`AppConfig.bookAbsorption`).

### Liquidity heatmap (`core/heatmap.ts`)
Every 500 ms the order book is sampled into a column `row → resting size`. Colour intensity is `√(size / scale)`. `scale` is a decaying high-water mark (×0.995 per column), so one huge order doesn't wash out the map.

### DOM (`core/dom.ts`)
Per row, the ladder shows:
* resting bid and ask size
* session traded bid and ask volume
* aggressor volume over the last 10 s
* `Δliq`, the decayed change in resting size between snapshots: positive means stacking, negative means pulling.

Book imbalance = `(Σbid − Σask) / (Σbid + Σask)` over the top 10 levels.

---

## 3. Creamer process → automation map (`strategy/creamer.ts`)

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> armed: price enters 0.705 zone ∧ gates pass
  armed --> shifted: sell-absorption in zone ∧ dominance shift
  armed --> idle: timeout / gate fails / close beyond 0.886
  shifted --> in_trade: retest fails ABOVE first failure ∧ bar flips bullish ∧ sellers tried (minDelta<0)
  shifted --> armed: retest breaks first failure
  shifted --> idle: retest timeout
  in_trade --> idle: stop / target / flatten
```

(Longs shown; shorts mirror every rule.)

| Video concept | Implementation | Configurable |
|---|---|---|
| Environment: value-up/down structure | Bias from prior-session POC migration (last 2–3 sessions). Sideways means no trades. | `bias` (`auto`/`long`/`short`/`both`) |
| Gamma regime (positive dampens, negative amplifies) | Manual input. Positive gamma → target the prior POC; otherwise the swing. | `gamma` |
| Location: discount/premium via Fib 0.705/0.786/0.886 | Leg = last confirmed swing low→high (or high→low). | `fib*`, `swingStrength` |
| Fib zone must be outside value | Long: 0.705 below prior-session VAL. Short: above VAH. | `requireOutsideValue` |
| Internal structure before the zone | Minor pivot inside the leg. | `requireInternalStructure`, `minorStrength` |
| 0.886 invalidates | Close beyond 0.886 → leg invalidated. | — |
| Absorption at the extreme | `footprintAbsorption` on the zone bar. | `absorption.*` |
| Dominance shift | Bullish close, positive delta, plus a 400% buy imbalance or delta/volume ≥ 15%. | `imbalance.*` |
| Second test fails higher, then flip | Retest low > first failure, minDelta < 0, bullish close → entry. | `retestTimeoutBars` |
| Stop beyond the failed sellers | First failure − `stopBufferRows`. | `stopBufferRows` |
| Buyers must reclaim value | Not back in prior value within N bars → breakeven (or exit). | `reclaimBars`, `reclaimFailAction` |
| Effort vs. result while in a trade | Strong delta our way but a weak close outside value → breakeven. | — |
| Targets: POC / swing points; trail behind aggression | T1 = prior POC → breakeven. Final = swing extreme. Trail under bars that close our way with positive delta. | `gamma` |
| Participation ≥ 20,000 contracts per 5-min MNQ bar | `participationMin` gate. | per instrument |
| Only the first ~90 min of NY | `inWindow` with the America/New_York timezone (DST-safe). | `tradeWindow*` |
| Stop after 2 losses; 0–2 trades a day | `RiskManager` lockouts. | `maxConsecutiveLosses`, `maxTradesPerSession`, `dailyLossLimit` |
| Size by risk, not conviction | `qty = floor(risk$ / (|entry−stop| × pointValue))`, capped. | `riskPerTrade`, `pointValue` |

The engine is **paper-only** by design. It talks to the `Broker` interface. Wiring a live broker is a deliberate, separate step: you need your own broker agreement, credentials, and server-side kill switches.

`tests/strategy.test.ts` contains a scripted A+ long that walks every state above. It runs leg → zone → absorption → shift → failed retest → entry → target, and asserts the stop (105), the target (140) and the R multiple.

---

## 4. Data feeds — options & comparison (requirement 5)

| Provider | Markets | Trades (aggressor) | Depth | Cost (check current pricing) | Notes / limits |
|---|---|---|---|---|---|
| **Binance USD-M** (implemented) | Crypto perps | ✔ aggTrade (aggregated per taker order) | ✔ top 5/10/20 @100 ms, or full diff stream | Free | Region restrictions apply. aggTrade merges fills of one taker order. |
| **Bybit v5** (implemented) | Crypto perps/spot | ✔ publicTrade | ✔ 1/50/200/500 levels | Free | Region restrictions. Needs ping every 20 s. |
| Coinbase Exchange / Advanced | Crypto spot | ✔ matches | Level 2 (auth required on some channels) | Free | US-accessible. |
| Kraken Futures | Crypto futures | ✔ | ✔ | Free | Public WebSocket feed. |
| **Rithmic** (R\|API via broker) | CME/CBOT/NYMEX/COMEX futures | ✔ tick-by-tick, true aggressor | ✔ full depth | Via futures broker + CME exchange fees | Gold standard for retail futures order flow. API licence through Rithmic/broker. |
| CQG | Futures | ✔ | ✔ | Via broker + exchange fees | Similar to Rithmic. |
| **Databento** | CME MDP3, equities, options | ✔ (MBO/MBP/trades) | ✔ MBO, full depth | Usage-based; live CME needs a licence | Excellent historical source → export CSV → TradeMax replay. |
| dxFeed | Futures, equities | ✔ | ✔ | Paid + exchange fees | ATAS's delayed demo feed uses it. |
| IQFeed (DTN) | Futures, equities | ✔ | Level 2 (add-on) | Monthly + exchange fees | Tick history good; depth limited. |
| Interactive Brokers TWS API | Multi-asset | Tick-by-tick (limited concurrent subscriptions) | Market depth (limited lines) | Account + market-data subscriptions | Usable for execution; order-flow fidelity lower than Rithmic. |
| CBOE / options vendors | Options chains (for GEX) | — | — | Paid (CBOE DataShop, OPRA via vendors) | Needed to compute gamma exposure yourself. |

**Recommendation.** Use **Binance or Bybit** (free) to learn the tools on live data. For CME futures (Creamer trades MNQ), use **Rithmic through a futures broker** for live data, plus **Databento** for historical/backtest data exported to CSV and replayed in TradeMax.

---

## 5. What you can build vs. what needs licences (requirement 9)

| Feature | Build independently? | Needs licensed data / subscription? |
|---|---|---|
| All indicator math (footprint, VP, TPO, CVD, imbalance, absorption, HVN/LVN, heatmap rendering, DOM ladder) | ✔ fully (done here) | — |
| Running the tools on **crypto** | ✔ | No (public exchange feeds; follow exchange ToS) |
| Running the tools on **CME futures live** | Code ✔ | **Yes.** CME real-time data is licensed per user (non-pro/pro fees) via Rithmic/CQG/dxFeed/broker. Redistribution is prohibited. |
| Historical CME tick data for backtests | Code ✔ (CSV replay) | **Yes.** Buy from Databento, AlgoSeek, a broker, etc. Keep it for personal use. |
| GEX / gamma regime | Manual input ✔ | Computing it yourself needs options open interest and greeks data (CBOE/OPRA vendors), or a paid GEX service. |
| Live order execution | Interface ✔ | Broker account and API agreement (Rithmic/CQG/IB/Tradovate). |
| Sharing screenshots / derived signals | ✔ generally | Don't redistribute raw exchange data. Check each exchange's display-device policy. |

---

## 6. Open-source replacements for proprietary components (requirement 10)

| Need | Used here | Alternatives | Licence |
|---|---|---|---|
| UI rendering | Canvas 2D (custom) | PixiJS / regl (WebGL), uPlot, TradingView **lightweight-charts** (Apache-2.0; no footprint) | MIT / Apache-2.0 |
| Desktop shell | Electron + electron-builder | Tauri (smaller, Rust) | MIT / Apache-2.0 / MIT |
| Bundler / tests | Vite, Vitest, TypeScript | esbuild, Jest | MIT / Apache-2.0 |
| FIX connectivity | — | QuickFIX/J, QuickFIX/n, quickfix (C++) | QuickFIX licence (BSD-style) |
| Market-data normalisation | custom `MarketFeed` | CCXT / ccxt.pro (crypto), Nautilus Trader (LGPL), Hummingbot connectors (Apache-2.0) | — |
| Backtesting | scripted tests + replay | Nautilus Trader, Backtrader (GPL), vectorbt (check its licence terms) | — |
| Time-series storage | in-memory | QuestDB, TimescaleDB, ClickHouse, Parquet + DuckDB | various OSS |
| Options/greeks (for GEX) | — | QuantLib, py_vollib | BSD-style |

ATAS bundles commercial components (DevExpress, Eremex). TradeMax avoids them entirely.

---

## 7. Deployment

### Web (dev)
```bash
npm install
npm run dev        # http://localhost:5173
```

### Web (static hosting)
```bash
npm run build      # outputs dist/ (relative paths; any static host works)
```

### Windows desktop app (TradeMax)
```bash
npm run icons      # renders build/icon.png + build/icon.ico from public/logo.svg
npm run dist:win   # vite build + electron-builder → release/TradeMax-Setup-<ver>.exe
```
The NSIS installer installs per-user (no admin rights), creates Start-menu and desktop shortcuts named **TradeMax**, and registers an uninstaller under *Apps & features*.

### Tests
```bash
npm test           # formulas, risk, broker, CSV parser, scripted A+ long, 36-hour synthetic run
```

---

## 8. Known limitations / honest notes
* Synthetic data is for exercising code paths. It is **not** evidence that the strategy has an edge. In a 36-hour synthetic run the engine correctly took no trades, because the trend-alignment and value-area filters were never all satisfied inside the NY window.
* Binance `aggTrade` aggregates the fills of one taker order. Its footprints are close to, but not identical to, exchange-native tick data.
* Depth via `depth20` covers only the top 20 levels, so the heatmap shows near-touch liquidity only. Use the diff-depth stream plus a REST snapshot for full depth.
* CVD is cumulative from application start. Session-anchored CVD is a one-line change (`cumulativeDelta(bars, isNewSession)`).
* Nothing here is financial advice. Paper-trade, then size small.
