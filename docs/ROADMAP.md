# TradeMax roadmap — ATAS parity and the best of its competitors

Status key: ✅ built and tested · 🟡 partial · 🔜 planned (phase) · ⛔ not buildable as software (needs a licence, brokerage, regulator approval or third-party data contract)

Every ✅ item is covered by unit tests or was verified against live data. Phases are ordered by value per effort.

---

## Done so far (v0.1 → v0.2)

| Area | Feature | Status |
|---|---|---|
| Charts | Footprint (bid×ask, POC, 400% diagonal imbalances, stacked imbalances, delta/volume footer), cluster heat mode, candles | ✅ |
| Profiles | Session volume profile, value area, HVN/LVN zones; TPO market profile, IB, single prints | ✅ |
| Delta | Cumulative delta pane, swing and single-bar delta divergence | ✅ |
| Liquidity | Full-depth heatmap (Binance 1,000-level local book, OKX/Bitget/Deribit/Kraken/Coinbase full books), DOM ladder with pulling/stacking (Δliq), book imbalance | ✅ |
| Absorption | Footprint absorption and book absorption (iceberg/refill) | ✅ |
| Institutional | Session VWAP ±1σ/±2σ, anchored VWAP (engine), block prints and sweeps reconstructed from child fills (**tape reconstruction**, Jigsaw-style), OI regime (new longs/shorts, covering, liquidation) | ✅ |
| Positioning | Crowd (all accounts) vs. top traders (accounts and size), Bybit ratio, OI 1h/4h, funding (annualised), taker ratio, rule-based read | ✅ live |
| Positioning | Live liquidation stream + chart diamonds + 60-min totals (Coinglass-style) | ✅ live |
| Positioning | CFTC COT: TFF (dealers/banks, asset managers, hedge funds, other, retail) and Legacy; net, weekly change, %OI, 3-year COT index, smart-vs-retail notes | ✅ parser tested (auto-download blocked by CFTC from this network → file import) |
| Strategy | Creamer process state machine, risk manager, paper broker, scripted A+ test | ✅ |
| Feeds | Binance, Bybit, OKX, Bitget, Coinbase, Kraken Futures, Deribit, Hyperliquid (free); synthetic; CSV replay | ✅ live-verified, aggressor side checked per venue |
| Feeds | NinjaTrader 8 bridge (NinjaScript → local WebSocket) | 🟡 written, not compiled here (NT8 not installed) |
| Desktop | Windows installer, per-user install, TradeMax icon | ✅ |

## Status after v0.3 (all phases built)

| Phase | Item | Status |
|---|---|---|
| 3 | Backtester (same engine/broker path as live, commissions, slippage, MAE/MFE, equity) | ✅ `src/backtest`, Backtest tab |
| 3 | Monte Carlo (shuffle/bootstrap, ruin probability), grid + genetic optimiser, rolling walk-forward with overfit guard | ✅ |
| 3 | Market recorder (trades + depth, gzip NDJSON) and depth-aware replay | ✅ `src/workflow/recorder.ts`, Tools tab |
| 3 | Trade journal (auto-import of strategy + manual round trips, A/B/C grades, mistakes, cost of mistakes, session reviews, CSV) | ✅ Journal tab (IndexedDB) |
| 3 | ATM brackets (partial targets, breakeven, trailing) for manual paper trading | ✅ Trade tab |
| 3 | Alerts (price, zone, absorption, sweeps, liquidations, strategy events) → sound, desktop, user webhook | ✅ Alerts tab |
| 4 | Multi-exchange aggregated feed + merged book (Binance+Bybit+OKX+Coinbase) | ✅ live-verified (4/4 venues) |
| 4 | Cross-exchange delta / volume share | ✅ Position tab |
| 4 | Aggregated OI & funding across Binance, Bybit, OKX, Bitget, Deribit | ✅ live ($18.8B BTC OI) |
| 4 | Estimated liquidation-level heat (model, labelled ESTIMATE) | ✅ "Liq est." toggle |
| 4 | Iceberg, stop-run and power-trade detectors | ✅ chart markers + log |
| 4 | Spread instrument (BTC − 20×ETH) | ✅ feed option |
| 4 | DOM Surface (3D depth history, WebGL with 2D fallback) | ✅ DOM panel → "3D surface" |
| 4 | MBO visualisation | 🔜 needs an MBO feed (Rithmic/Databento) |
| 5 | Market scanner (756 Binance perps: RVol, funding, OI change, VWAP distance, regime) | ✅ Scanner tab, click-through to chart |
| 5 | Options: Black-Scholes Greeks, chain, naive GEX, call/put walls, gamma flip, max pain, P/C, payoff engine | ✅ Options tab; "Use regime" feeds the strategy |
| 5 | Patterns: auto-Fib, harmonics (Gartley/Bat/Butterfly/Crab), Elliott candidates (heuristic) | ✅ "Patterns" toggle |
| 5 | Drawing tools: H-line, trend, rectangle, Fib, anchored VWAP, text; per-symbol persistence | ✅ toolbar |
| 5 | Multi-chart layouts (1/2/3/4 panes, linked or independent symbols and timeframes) | ✅ Layout selector |
| 5 | Options strategy builder with payoff at expiry and T+n, breakevens, max P/L | ✅ Options tab |
| 5 | Economic calendar (ForexFactory weekly feed via desktop main process / dev proxy), chart event markers, 5-min warnings, strategy news blackout | ✅ Calendar tab |
| UI | Office-style ribbon (File/Home/Chart/Indicators/Drawing/Trade/Analysis/Tools/View/Help), collapsible | ✅ |
| UI | Searchable symbol dropdown populated live from the selected venue (8 venues, sorted by 24h volume, offline fallback) + price-based footprint row size | ✅ |
| UI | Named workspaces (save/load/export/import), chart PNG snapshot, full screen, side-panel toggle, keyboard shortcuts | ✅ |
| 6 | JS plugin API (markers, lines, alerts; error isolation) | ✅ Tools tab |
| 6 | Python API (dependency-free SDK + example), end-to-end tested | ✅ `bridges/python` |
| 6 | MT5 bridge EA (compiles 0 errors/0 warnings in MetaEditor) + desktop TCP listener | ✅ built; not run against a live MT5 chart |
| 6 | NinjaTrader 8 bridge | 🟡 written; NT8 not installed here |
| 6 | Linux (AppImage/deb) and macOS (dmg) build targets | 🟡 configured; must be built on those OSes |
| 6 | DTC protocol server (JSON encoding, 127.0.0.1:11099: logon, market data, depth, security definitions) | ✅ desktop app; handshake verified against the installed app; not yet tested with Sierra Chart |
| 6 | Web Worker analytics | 🔜 not needed yet (render 3–14 ms) |

Test suite: 136 tests across 11 files (v0.5.0).

## v0.6 additions

| Item | Status |
|---|---|
| Time & Sales with reconstructed parent prints (size filter, large-print highlight, pause on hover) | ✅ Tape tab |
| Depth & Sales: added / pulled / traded per price (pulls = size drops not explained by trades) | ✅ Tape tab |
| Auction Vista (5 s slices, bid/ask aggression per price) and Liquidity Tracker (added/pulled/net per window, level persistence) | ✅ Vista tab |
| Full-resolution tick-by-tick heatmap: every book change, exact time-weighted per pixel, WebGL2 with Canvas fallback, BBO line, trade dots | ✅ replaces the 500 ms sampled heatmap |
| No-code rule strategy builder (text conditions, 3 presets), rule backtest, grid/genetic optimizer UI, walk-forward, multi-symbol portfolio backtest with correlation, Run live (paper) | ✅ Builder tab |
| Continuous recording to disk (Documents\TradeMax\recordings, gzip NDJSON, hourly roll) with replay/delete library | ✅ Tools tab (desktop) |
| Custom spread / ratio instrument builder (any two venue symbols) | ✅ Tools tab |
| ATM bracket template editor (custom templates saved locally) | ✅ Trade tab |

Test suite: 202 tests across 15 files.

## v0.7 additions

| Item | Status |
|---|---|
| Feed health check (Tools → Test all feeds; `npx vite-node scripts/feedHealth.ts`), blocked venues flagged in the feed list, 6 feed bugs fixed (OKX port/contract size, socket leak, half-open watchdog, late frames) | ✅ |
| New free feeds: Deriv (official API: forex, indices, commodities, crypto, synthetic indices; tick-based footprint), Bitstamp, Finnhub (free key), Alpaca IEX (free key), Multi-exchange BTC from Deribit+Hyperliquid+Bitstamp | ✅ (Finnhub/Alpaca unverified live without keys) |
| Gann fan / box / Square of 9 / time cycles | ✅ Drawing ribbon |
| BTC on-chain metrics (mempool.space: fees, mempool, hashrate, difficulty, height) | ✅ On-chain tab (exchange-flow data is paid — not included) |
| 10 interactive order-flow lessons with quizzes | ✅ Learn tab |
| Analytics in a Web Worker (~97% less main-thread time), installable PWA, mobile layout, touch gestures, Multibook coloured by venue | ✅ |
| Pocket Option / IQ Option | ⛔ no public API; unofficial clients use account credentials and break their terms |

---

## v1.6 additions

- **Feeds**: Bitfinex, BitMEX, Phemex (USDT perps), WhiteBIT (live trades with taker side, books, candles, real trade history); desktop public-REST helper for CORS-less venues.
- **Your-account connectors** (desktop): Interactive Brokers (TWS/IB Gateway), IQFeed (IQConnect), dxFeed dxLink (+ DataFeed Prime, DPrimeVU, TheTradingPit presets), Exante; credentials encrypted with Windows DPAPI in the main process; Tools → Connections. "via ATAS" presets for Rithmic, CQG, AMP/CQG, StoneX-CQG, CTS, TAI-PAN.
- **Mini screens as OS windows** (⇱, drag to another monitor); **free chart drag** (time + price) and price-scale stretch.

## v1.5 additions

- **Video strategies** (Setups): Absorption at HVN, HVN level test + absorption confirmation, Footprint absorption (delta divergence + max delta); real big prints wired into the Setups engine (`ctx.fp`, `ctx.bigPrints`).
- **Indicator templates** CRUD (save / apply / merge / rename / overwrite / duplicate / delete / undo / default / per-symbol / import-export, six built-ins).
- **Chart clarity**: shared label board (right-edge price column, merging, priorities), density Clean / Normal / Detailed, duplicate suppression, Clean chart, Hide overlays (H), Info dock, tick-accurate price formatting, cleaner defaults; video-style Big prints and HVN zones.
- **Data-quality badges** on every indicator (real / real on recent bars / estimated / not meaningful).
- **ATAS bridge**: ATAS indicator (compiled against ATAS 8.0.14) streaming real trades, depth and exact cluster (footprint) history; Feed → ATAS bridge; Tools → Bridges install.

## v1.4 additions

- **Bridges v2** (NinjaTrader 8 / Apex, MetaTrader 5): Tools → Bridges one-click setup (MT5 terminal detection, install + MetaEditor compile; NT8 install + checklist), hello handshake with automatic symbol / tick size / point value, history over the bridge (MT5: M1 bars + recent ticks; NT8: chart bars or ticks) through the normal backfill/replay, heartbeat, auto-reconnect, instrument-change restart. v1 bridges still work.
- **Live order routing** (`src/exec/liveBroker.ts`, `routing.ts`, `liveRisk.ts`): PAPER (every start) / LIVE MANUAL / LIVE AUTO; typed account confirmation; bridge-side "allow orders" switch (default off); per-source opt-in for automation; mandatory stop-loss and hard limits (qty, position, order rate, daily loss + lock, consecutive losses, $ risk, hours, symbol whitelist); kill switch (Ctrl+Shift+K); disarm on disconnect / stale data; prop-firm guard with Apex rules; full audit log.

## v1.3.2 additions

- **Walk-forward optimizer** (Setups → Optimize, `src/setups/optimize*.ts`): per-detector parameter search scored on out-of-sample expectancy (not win rate), neighbourhood robustness, coin-flip check; recommends only robust out-of-sample improvements, otherwise "keep defaults"; apply / revert per detector; Web Worker pool.
- **Icons8 command icons** (Fluency style, `public/icons`, `src/ui/icons.ts`, fetched by `scripts/fetch-icons.py`) replace every ribbon emoji; icons8.com credited in Help → About.
- Deriv / candle history: retries, 20 s socket timeout, background re-fetch when candles fail but real trades succeed.

## v1.3 additions

- **Real trade-history backfill** (`src/feeds/tradeHistory.ts`): on connect the last hours are rebuilt from real aggressor-tagged trades (Bitstamp, Deriv ~4 h; Deribit ~2–3 h; Coinbase, Binance, Kraken shorter; OKX/Bybit minutes; Hyperliquid none) and replayed through the normal pipeline with strategy, broker and alerts muted; older bars stay candle-approximate. 12 s cap on the wait.
- **HVN Profile**: per-period (1 min–weekly / session) volume profiles, smoothed + clustered HVN zones with POC, extended until touched, touch alerts.
- **Profiles & VWAP / Structure & sessions** (`profilePack*`): session VP/TPO with developing POC and naked POCs, swing profiles + anchored VWAP, VWAP trend (σ bands, touches, trend state), HTF candles + profile, Darvas boxes, IB classifier (SMALL/MEDIUM/BIG), time-range Fibonacci, failed auctions FA/FAE, untested session levels.
- **Delta & pressure / Cross-market / Trade manager** (`flowPack*`): CVD price divergence (regular + hidden, price and CVD panes), delta analysis pane, absorption candles, market pressure (book imbalance series), volume-extreme setups, correlation engine, volatility table (Deribit DVOL + realised vol; no free VIX), ATR risk calculator (current / historical / picked bar), Smart Trade Manager (paper: risk sizing, auto SL/TP, breakeven, trailing, daily lock).
- Indicator audit: all 60 library indicators and every overlay verified on live data; chart zoom per mode, footprint falls back to normal width when cells can't be read; Candles is the default mode.

## v1.2 additions

- **Creamer on live data** (Strategy tab): LIVE / SIMULATED / STALE data badge with stale-feed alerts; session presets (NY open, NY session, London, Asia, all day — 24/7 venues default to all day); auto participation (p60 of the last 100 bars' volume, instrument-neutral); settings apply to the running strategy without a restart; the strategy warms up from venue history (prior value area, bias, swing leg) instead of waiting a session.
- **Creamer alerts**: zone armed, absorption, dominance shift, entry, fill, breakeven, exit, trading locked → toast, sound, desktop notification, optional Discord/Telegram/webhook (shared Setups notification settings).
- **Paper monitor**: open paper position marked to the live price ($, R, distance to stop/target), today's paper results with equity curve and drawdown, recent fills from every paper source. Paper only — no order routing.
- **Chart zoom per mode**: candles and other chart types default to ~150 bars on screen (footprint keeps wide bars), so overlays show across the history instead of only the last candles. Setup toasts are compact, bottom-right, max 3.

## v1.1 additions

- **Setup monitor** (Setups tab, `src/setups/*`): 190 rule-based strategy detectors from the three retail / social playbooks (indicator systems, named systems, breakouts, price action, chart patterns, SMC/ICT, Wyckoff, supply/demand, volume/order flow, Fibonacci/harmonics, sessions, index/futures/prop, Deriv synthetics, gold, crypto). Each alert: forming → triggered, entry type and price, stop, TP1–TP4 with R, size and $ risk, how / invalidation / management, ✓/☐ checklist, backtested edge on the symbol. Live tracking to won/lost in R; history and per-strategy stats.
- Notifications: event log, toasts, sounds, desktop notifications, optional Discord / Telegram / webhook (user-configured, off by default), quiet hours.
- Backtest & rank vs a deterministic coin-flip baseline, repaint check, presets (Higher-survival, Scalper, Swing, SMC/ICT, Deriv, Social: worth testing); watchlist with peer pairs (SMT); money management, prop-rule tracker (Apex-style), claim checker, options structure builder; playbook of all 291 list items with account-killer flags.
- **Secure DNS** (Tools → Network): optional DNS-over-HTTPS resolver for networks that hide exchange domains; direct connections only, exchange region restrictions reported and respected.
- **Mini screens**: pop out / dock / minimise / maximise any side panel, DOM, signals log, quote board.
- **TradingView** symbol mapping to free sources, alert webhooks (paper only), Open-in-TradingView; **Apex** via the NinjaTrader bridge. Yahoo Finance removed.
- Chart: hide iceberg / stop-run markers and marker labels; overlapping labels skipped.

## v1.0 additions

- **Quant tab / Strategy Lab** (`src/quant/*`, `src/ui/quantLab*`): multi-asset Hyperliquid universes (commodities, indices, FX and bond proxies, stocks, crypto); 16 strategies (trend/CTA, cross-sectional momentum, mean reversion, pairs/cointegration, stat-arb basket, funding carry, FX carry proxy, factor tilts, sector rotation, risk parity, vol targeting, Brent–WTI, crack spread, lead-lag, seasonality, equal-weight); portfolio backtester with costs/funding, walk-forward, grid search, Monte Carlo; pairs scanner and correlation heatmap.
- **Strategy catalogue**: the 11 institutional families (90 entries) with live / backtest / scanner / info status, where each runs in TradeMax and what data is missing for the rest; reality check and the six retail-replicable strategies.
- **Arb & Vol tab** (`src/quant/arb/*`, `src/ui/arbDesk*`): funding-rate arbitrage scanner, basis/term structure + cash-and-carry, cross-exchange and triangular scanner, Deribit options & vol (smile, term structure, 25Δ RR/fly, VRP, variance-swap strike, tail-hedge cost, implied-correlation proxy, gamma-scalping / short-vol simulator), paper execution algos (TWAP, VWAP, POV, iceberg, IS), order-book imbalance/microprice, queue estimate, lead-lag, market-making simulator.

## v0.9 additions

- **Oil & Gas feed** (`energy` kind → `EnergyFeed`): WTI (`xyz:CL`), Brent, Henry Hub natural gas, TTF gas, heating oil, XLE, Chevron perps on Hyperliquid's HIP-3 xyz market — free, real taker trades + l2Book + candle history. Oracle-tracked proxies of the futures, not CME/ICE data.
- **Red & gold theme**, new logo/icon colours, "Powered by Petronous Ltd" branding (top bar, About, installer metadata).
- **Indicators ribbon dropdowns** (`src/ui/ribbonDropdowns.ts`): Order flow, Institutional, Models and the suites collapse into dropdown buttons with an active-count badge.

## v0.8 additions

- **History backfill on connect** (`src/feeds/history.ts`): recent venue OHLCV candles become approximate footprint bars (`approx: true`) before the first live bar — Hyperliquid, Deribit (via its WebSocket, REST lacks CORS), OKX, Bitstamp, Deriv; Binance/Bybit/Bitget/Coinbase/Kraken wired but DNS-blocked here. Fixes "only one bar" on live feeds.
- **Order-flow suite** (8 indicators, `src/indicators/orderflowSuite.ts`): big-print absorption (σ threshold), delta surge, HVN reactions, imbalance zones, directional POC pivots, pressure toolkit, pulse arrows, naked swing levels.
- **Levels, sessions, flow & risk suite** (16 indicators, `src/indicators/marketplaceSuite.ts`): open range, initial balance (quartiles/extensions/day type), key levels + ADR, multi-anchor VWAP with frozen levels, reaction zones, session gaps, flow control, CVD VWAP, wick POC, volume ladders, unfinished auctions/exhaustion, equal H/L, structure BOS/CHoCH, volume spikes, delta reversal, dual long/short position sizing.

## Phase 3 (original plan) — Trading workflow (next)

| Feature | Inspired by | Plan |
|---|---|---|
| **Backtester** on recorded/replayed data: costs, slippage, R stats, equity curve, MAE/MFE | NinjaTrader Strategy Analyzer, MultiCharts | Event-driven replay through the *same* engine (no separate code path, no look-ahead) |
| **Walk-forward + Monte Carlo** (trade-order shuffles, drawdown distribution) | NT8, MultiCharts, MotiveWave | On top of the backtester; report out-of-sample only |
| **Parameter optimisation** (grid + genetic) with overfitting guardrails | NT8, MT5 | Deflated Sharpe / minimum-trades filters |
| **Market recorder**: save live trades + depth to disk, replay later at any speed | Sierra Chart depth history, Bookmap replay | Compressed binary files per day/symbol |
| **Trade journal** with auto-import of paper/live fills, tags, screenshots, A/B/C session grading (the Creamer process) | Journalytix, ATAS journal | Local SQLite/IndexedDB |
| **ATM-style brackets**: attached stop/target templates, breakeven + trail rules | NT8 ATM, Sierra OCO | Applies to paper now, live broker later |
| **Alerts**: price/indicator/absorption/sweep/liquidation conditions → sound, desktop notification, **webhook** | TradingView webhooks | Webhook URL is user-supplied |

## Phase 4 — Data depth

| Feature | Inspired by | Plan |
|---|---|---|
| **Multibook / aggregated crypto book** across venues (normalised to coins, per-venue colours) | Bookmap Multibook, Aggr.trade | Merge `BookSnapshot`s by price; already have 8 venue adapters |
| **Cross-exchange aggregated CVD and tape** | Aggr.trade, Velo | Merge trade streams; per-venue delta breakdown |
| **Aggregated OI / funding across exchanges** | Coinglass, Velo | OKX, Bybit, Bitget, Deribit public REST stats |
| **Estimated liquidation-level heatmap** (leverage bands from OI changes) | Coinglass, Hyblock | Clearly labelled as a *model*, not observed data |
| **Stops & icebergs detector** (refill and stop-run signatures) | Bookmap add-on | Extend `BookAbsorptionDetector` |
| **Power-trade clustering** (aggressive volume bursts in a time window) | Quantower Power Trades | Extend `LargeTradeDetector` |
| **MBO visualisation** where the feed provides it | Bookmap, ATAS | Needs an MBO feed (Rithmic/Databento) |
| **DOM Surface (3D depth history)** | Quantower | WebGL view over the recorder data |
| **Spread / synthetic instruments** (A − k·B) | Quantower, CQG | Combine two feeds on a shared clock |

## Phase 5 — Analysis breadth

| Feature | Inspired by | Plan |
|---|---|---|
| Multi-chart layouts, linked symbols, saved workspaces | ATAS, all | Layout manager |
| **Scanner / market analyzer** (columns: delta, OI change, funding, rel. volume, VWAP distance) | NT8 Market Analyzer, RadarScreen | Polls REST stats for many symbols |
| Drawing tools (trend lines, Fib, ranges, anchored VWAP from a click) | all | Canvas overlay layer |
| Pattern tools: harmonic / auto-Fib / Elliott (labelled as heuristic) | MotiveWave | Pivot engine already exists |
| **Options analytics**: chain, Greeks, payoff diagram, GEX from Deribit's free options data | Quantower, OptionStation | Deribit public options API (free) → real GEX for BTC/ETH; CME options need licensed data |
| Economic calendar | TradingView | Free calendar source TBD |

## Phase 6 — Extensibility and reach

| Feature | Inspired by | Plan |
|---|---|---|
| **Plugin API** (JavaScript in-app; **Python** via a local bridge) | Bookmap Python API, ACSIL | Indicators get `onTrade`/`onBar`/`onBook` and a draw context |
| **DTC-protocol server** so other apps can consume TradeMax data | Sierra Chart | Local TCP server in the desktop shell |
| Browser-hosted version (the app already runs in a browser) | Daytradr, Exocharts | Static hosting; crypto feeds work directly |
| Linux and macOS builds | MotiveWave | electron-builder targets |
| MT5 bridge (EA → local socket) | MT5 | Same pattern as the NT8 bridge; FX volume is tick volume, so no true footprint |
| Rithmic / CQG / IB live adapters | ATAS connectors | Need your broker credentials and each vendor's API agreement |
| Web Worker analytics + WebGL heatmap for many charts | Sierra's low resource use | `core/` is already DOM-free |

## ⛔ Out of scope for software alone

| Feature | Why |
|---|---|
| Cheap **direct exchange feed** (Sierra Denali) and own order routing (Teton) | Requires exchange licensing, co-location and a regulated FCM/ISV relationship. TradeMax connects to the data you license (Rithmic/CQG via NT8 bridge, Databento CSV). |
| Integrated **brokerage**, low margins, lifetime broker licence | Regulated business (FCM/broker-dealer). |
| Signals / copy-trading marketplace, EA store, VPS | Regulated in most jurisdictions plus hosted infrastructure. |
| Social layer, public script library, cloud sync accounts | Needs a hosted backend, moderation and user accounts. Possible later as a separate service. |
| Seeing the **actual positions of banks/hedge funds in real time** | No such data exists publicly. The legitimate proxies are already built: CFTC TFF (weekly, by trader class), exchange top-trader ratios, OI regime, block prints and sweeps, iceberg/absorption detection and liquidations. |
| "Guaranteed accurate" strategy profits | Accuracy here means the *implementation* is correct and tested. Edge must be proven out-of-sample with the Phase 3 backtester and walk-forward. |

Setup steps for every licensed-data and broker connection: [CONNECT_GUIDE.md](CONNECT_GUIDE.md).

## v1.7 — Direct Rithmic connector
- **Rithmic (direct, R | Protocol API)**: TradeMax logs in to Rithmic over its WebSocket + Protocol Buffers API (own dependency-free codec). LastTrade with the exchange aggressor side, order book, BBO, 1-minute bars (3 days) and real 1-tick trade history (2 hours, paged). Front month via RequestFrontMonthContract.
- Credentials stay in the main process: the renderer sends `{{user}}` / `{{password}}` placeholders, filled only into RequestLogin (electron/rithmicLogin.cjs).
- Works on the "Rithmic Test" system now (system list verified against the live test gateway); live / prop-firm systems need Rithmic's conformance test, then the gateway, system and app name go in Tools → Connections.
- BitMEX removed from the feed list (refuses this location).

## v1.8 — IV walls + market-maker ceiling / floor (Tools → Options levels)
- **IV walls**: the session's expected range (68 / 80 / 90 / 95 %) from the session open and Deribit at-the-money implied volatility (BTC / ETH); other markets use realised volatility of the loaded bars, labelled HV (estimate).
- **Ceiling / Floor**: naive dealer-gamma call wall / put wall from Deribit expiries ≤ 7 days; a band marks where a wall and a ceiling / floor line up.
- **Wall alerts**: a closed bar that reaches a wall and closes back inside → toast / desktop / webhook alert with entry, stop and targets (halfway to the open, the open); optional "aligned only".
- **Levels ⚙**: shows how many loaded sessions actually stayed inside their walls. Off-screen levels are pinned to the chart edge with their distance.

## v1.9 — Strategies on the Tools tab + real wall test
- **Tools → Strategies ▾**: all 193 setup strategies in one dropdown (19 families, search, All / None, live ● forming / ▶ triggered state). Ticking one runs it on the live chart with alerts.
- **On chart**: the newest live setups of the enabled strategies draw their entry / stop / targets automatically; **Setups panel** opens the full monitor.
- **IV walls → Levels ⚙**: the hit rate now comes from ~200 days of daily candles, with σ = Deribit DVOL at each day's open (BTC / ETH) or 20-day realised vol, including how often days that reached a wall closed back inside.

## v1.10 — Drawing dock + volume profile toggle
- **Drawing dock**: icon toolbar on the chart's left edge with every drawing tool group (▸ opens the group's tools), magnet, keep, lock, hide, undo / redo, remove all and the object tree. Drag the ⋮⋮ grip to move it; it snaps to the left, right, top or bottom edge (or floats), wraps when the window is short, double-click collapses it, and the position is remembered.
- **View → Volume profile** button toggles the right-edge volume profile (same as Chart → Profile); the Profile choice is now remembered across restarts.

## v1.11 — Real trading with your broker + more timeframes
- **Trade with your broker (Tools → Connections)**: direct API connections that plug into the existing LIVE safety controller (PAPER by default, typed account confirmation, stop-loss on every order, risk limits, audit, kill switch):
  - **Deriv** — multiplier contracts (stake = order size, SL/TP converted to Deriv amounts); new v1 OTP login (default) or legacy token login; demo account unless an account id is set.
  - **Binance USDⓈ-M futures** — signed REST; SL/TP through the algo-order endpoint (Binance change of Dec 2025); demo-fapi supported.
  - **Bybit v5 linear** — order with stopLoss / takeProfit, trading-stop modify; testnet / demo hosts supported.
  - **OANDA v20** — new OANDA feed (pricing poll + M1 history) and orders with stopLossOnFill / takeProfitOnFill; practice by default.
  - **Alpaca** — bracket / OTO orders for whole-share US stocks; paper by default.
  - Keys are OS-encrypted in the main process, which signs requests against per-broker path allow-lists; secrets never reach the renderer. Tested against simulated servers only.
- **TradingView alerts → trades**: 127.0.0.1 receiver (off by default, passphrase, rate limit, optional TradingView IP filter) feeding the 'tv' source; user-run tunnel required.
- **Timeframes**: 1s–30s, 1m–30m, 1h–12h and 1D.

## v1.12 — Candle Pressure Flip
- **Indicators → Reversal engines → Pressure flip**: exhaustion move + rejection wick + close pressure + volume burst + RSI turn, scored 0–100; ATR×4 / wick / hybrid stop, one target in R; crimson spine + echo cloud, BULLISH / BEARISH FLIP labels, target / risk boxes with WIN / LOSS stamps, mini dashboard, alerts. Auto best (81-grid) uses only past virtual trades (no look-ahead). Idea: trade_w_samet (TradingView).
- Also a strategy (Tools → Strategies ▾ → Price action → Candle Pressure Flip) with Rank / backtest and LIVE routing.

## v1.12.3 — Review fixes
- Flatten / kill switch (Binance, Bybit) never cancel protective orders when positions cannot be read: retry, then report and leave the stops in place.
- Live broker: a protective / exit fill that arrives after the flat position snapshot is booked as the exit (P&L reaches the risk gate) instead of a phantom entry.
- LIVE AUTO on direct broker links: the staleness watchdog now sees the feed data (was disarming immediately).
- Deriv: risk gate / open P&L use stake × multiplier / price.
- MT5 listener: only a connection that sent a hello becomes the active EA.
- Changing a Rithmic / dxFeed / Exante endpoint to an unknown host wipes the stored secrets (unless new ones are saved with it).
- Paper ledger table escapes symbol / source text; recorder survives disk errors.
- Bitget real trade history (~1.5 h); footprint merges ticks per row when zoomed out; candle-estimated bars drawn as ≈ candles.

## v1.12.4 — Connections (ATAS style)
- Home → Connection: status light + Connections mini screen (status, Disconnect / Reconnect, recent feeds, all feeds), Recent ▾ (last 8 feed + symbol + timeframe), **Auto-connect last feed** checkbox; Panels group (Trade, Journal, Alerts, Tape, Scanner; Shift+click = mini screen).
- Tools → Connections → Rithmic laid out like the ATAS dialog: Basic (Connection name, Login, Password, Server = System + Gateway, "List systems" from the gateway) and Advanced (Aggregated quotes — sent in RequestLogin, default on; Connection timeout; App name / version). Pre-connect checklist and rejected-login steps.
- Rithmic: a rejected login or "logged in from elsewhere" is no longer retried (repeated attempts can block the login; reconnecting would keep kicking the other session).

## v1.12.5 — Connect window, panels on Home
- Home feed bar removed: **Home → Connect** opens the Connections window with the Connect form (feed, symbol, TV, feed keys, Connect / Disconnect), a status light and the current symbol on the button.
- **Saved connections**: create (name + feed + symbol + timeframe), edit (✎ → Update), delete (🗑), connect; also in Recent ▾.
- **🔑 Keys / login** on every feed that needs credentials opens that account's settings (Save / Test / Forget) as its own mini screen; Finnhub / Alpaca keys appear in the Connect form.
- Side-panel tabs moved to **Home → Panels**: a click pops the panel out as a mini screen; the sidebar keeps the DOM and the signals log.

## v1.12.6 — Chart ribbon dropdowns
- Chart tab: Chart type, Profile, Navigate and Snapshot stay as buttons; Style, Price scale, Crosshair, Compare, Bar replay, Time and Timeframe are dropdowns ("Chart settings"). Ribbon menus open above floating mini screens.

## v1.12.7 — Drawing objects, TradingView-style editing
- **Floating toolbar** over the selected drawing(s): template ▾, line / background / text colour, width, line style, ⚙ settings, 🔔 alert, lock, clone, hide, delete, ⋯ more. Drag it by ⠿ (double-click ⠿ = follow the drawing again).
- **Settings dialog** with tabs — Style (name, line, background, extend, price labels, fib levels add / edit / remove, position sizing), Text (text, colour, size, bold, italic), Coordinates (exact price and date / time of every point), Visibility (Seconds / Minutes / Hours / Days with from–to ranges). Live preview; OK = one undo step, Cancel / Esc restores.
- **Templates**: Save as…, apply, delete; Save as default (new drawings of that tool use it), Apply default, Reset to factory look.
- **Multi-select**: Ctrl+click (chart or object tree), Ctrl+A; move, restyle, lock, hide, clone, copy and delete the whole selection.
- **Ctrl+drag clones**; arrow keys nudge (← → one bar, ↑ ↓ one pixel, Shift ×10); context menu: Coordinates…, Visibility…, Template…, Select all.

## v1.12.8 — Real orders to MetaTrader 5 and Deriv from the Trade ribbon
- Trade ribbon → **Send orders to**: Paper (simulated) · MetaTrader 5 · Deriv, with a status light. Choosing MT5 / Deriv switches the chart to that platform's feed, so orders are priced on the data you see.
- **⚡ Go LIVE** mini screen: readiness checklist (MT5: EA connected, account with "Allow order commands"; Deriv: token with Trade scope saved, connection open, account allows trading) with one-click fixes (Switch the chart, 🔑 Enter token), account + mode (LIVE MANUAL / LIVE AUTO), typed account confirmation, Arm, Back to PAPER, FLATTEN ALL + DISARM.
- When armed, Buy market / Sell market send real market orders with the bracket's stop-loss and first target; Flatten closes the real position. Caption shows "LIVE → MT5 / Deriv · account". Same safety as the Live panel: every start PAPER, confirmation dialog, hard risk limits, kill switch (Ctrl+Shift+K).

## v1.12.9 — Panels ▾ drill-down, TradeSaber indicators, duplicate commands removed
- Home → **Panels ▾**: one drill-down menu with search — Trading · Order flow · Research · Market context · Tools & learning (each panel pops out as a mini screen) and **Indicators ▸ category ▸ indicator** (click toggles it on the chart; the menu stays open to tick several). Badge = open panels.
- **TradeSaber indicator pack** (new category; ideas by TradeSaber, reimplemented in TypeScript, no NinjaTrader code): Advanced Trading Signal, Candle MACD, Inside Bar, Reversal Bar (simple / wick), Pullback Trigger, Volume Signal, Opening Range Breakout (time zone, mid / quarters / targets, signal codes ±1…±9), Multi-Series High / Low (prev 60m / 240m / day / week + current day / week), TTM Squeeze (John F. Carter), TS SuperTrend (smoothed, ATR / DualThrust), Auto Qty + R:R target. Fixes vs the originals: AutoQTY sizes in ticks and rounds down (risk ≤ budget); TTM exits only the open side; ORB levels once the range is complete. No look-ahead (tested).
- Duplicate commands removed (all still reachable from Panels ▾): Trade → Panels (Brackets, Strategy, Journal, Alerts) and Tape (4 buttons opening 2 panels), Trade → "Live trading" (= Go LIVE), Analysis → Research / Market context, Analysis → Quant lab and "Arb & Vol", Tools → Extensions (4 buttons opening the Tools panel), Tools → "Setups panel" (= Home → Setups), View → "Pop out ▾".

## v1.13.0 — Indicators & Strategies tab, TradingView chart features (batch 1)
- **Indicators & Strategies** ribbon tab (was Indicators): every indicator, level, signal engine and strategy in named groups — Indicators (library, favourites, templates) · Order flow · Levels & profiles (incl. the Volume / TPO profile and the volume-profile toggle) · Signals & models · Options levels (IV walls…) · Strategies (Strategies ▾, On chart, Setups, Rank, Risk, Risk overlays, Trade manager). Compact two-row layout. Moved from Home, Chart, Tools, View and Analysis; the empty Analysis tab is gone and its research desks (Funding, Options & vol, Exec algos) are in Tools → Research.
- **Command palette** (Ctrl+K or /): find and run any ribbon command, open any panel, toggle any indicator, switch feed or timeframe, or type a symbol to put it on the chart.
- **Chart → Display ▾**: bar-close countdown, previous-day close line, visible high / low labels, session breaks, symbol watermark, time zone. **Colours ▾**: up / down candles, background, grid, scale text (Reset). **Export CSV** of the chart's bars.
- Gap audit vs TradingView recorded; next batches: drag-to-modify order lines + click-to-trade DOM, fixed / visible-range volume profile, multi-chart crosshair / time / drawing sync, indicator-value alerts with frequency / expiry, backtest trades on the chart + trade list, watchlist, scale on the left, custom spread / ratio symbols.

## v1.13.1 — Trade from the chart and DOM, market dropdown, OTE
- **Drag order lines**: drag the stop / target lines of the manual position on the chart (paper and LIVE; LIVE asks to confirm unless skipped). A stop can't be dragged through the market; a target stays on the profit side. LIVE positions and working orders now show on the chart.
- **DOM click-to-trade**: left-click a ladder row = limit order at that price (bid side buys, ask side sells) with the Trade panel's qty and bracket; right-click = cancel the working order. Paper limit entries fill at the limit; LIVE sends a real limit order with SL/TP (risk checked at the limit) and cancels at the platform. Working orders, entries, stops and targets are tagged on the ladder.
- **Market dropdown on the chart legend**: click "SYMBOL ▾ · TF · type" → market (feed) selector, timeframe chips, searchable symbol list of that venue (Deriv names included).
- **Fixed range volume profile** drawing tool (Projection): profile of the bars in the range with POC, 70 % value area and total volume.
- **Multi-chart crosshair sync**: hovering one chart marks the same time on the other layout panes.
- **ICT / SMC indicators**: **ICT OTE** (62 / 70.5 / 79 % zone of the impulse after a break of structure, stop at the origin, targets extreme / −27 % / −62 %, entry dot at the 70.5 % tap) and **OTE + Break & Retest** (entry only when the broken level inside the zone is retested and held). **OTE drawing tool** in Fib & Gann. The "ICT OTE" strategy remains in Strategies ▾ → SMC.

## v1.13.2 — Verified strategies (backtest study) on the Trade tab
- Trade → **Verified strategies**: 🎯 Strategies ▾ opens the study table (Asset · TF · Strategy · Trades · Win rate · New-data win rate · Avg R; filter This chart / Profitable / All; sortable). Per row: **Chart** (switch to that market + timeframe, enable the strategy, draw its setups) and **Auto** (also a LIVE AUTO source when LIVE AUTO is armed; disabled for strategies that lost money on average).
- **Verified only (70 %+)** (default on): the setup engine fires a strategy only on the venue + symbol + timeframe where it won 70 %+ of 30+ trades AND was profitable in the study (21,340 backtests over Deriv and 12 crypto / energy feeds). Signals, alerts, paper and LIVE AUTO orders all follow the gate. Data: src/setups/verifiedStudy.json.

## v1.13.3 — Buyers vs Sellers (liquidity)
- ICT / SMC → **Buyers vs Sellers (liquidity)**: sellers zone (top of the recent range) and buyers zone (bottom) shaded, with Sellers % / Buyers % (share of aggressive volume: delta, else down/up-candle volume) in the legend.

## v1.13.4 — Buyers vs Sellers drawn as zones

- The indicator now draws two solid boxes over the current range only (last `len` bars, running past the last bar):
  a red sellers box (top zone) and a green buyers box (bottom zone), each with a solid "Sellers xx.x%" / "Buyers xx.x%" tag.
  The faint rolling step lines and fills across the whole history are no longer drawn (renderer `bsZones` in indicatorPanes.ts).

## v1.13.5 — Buyers vs Sellers baseline

- Laid out like the reference: the current price is the baseline (dotted line). The red sellers zone runs from it up to the range high and the green buyers zone from it down to the range low; both extend to the right edge of the chart, with the Sellers % / Buyers % tags beside the last bar.

## v1.13.6 — Buyers vs Sellers: volume-profile basis

- New "Basis" setting. Order flow (default, as before): buy vs sell volume over the lookback. Volume profile: the
  lookback's volume profile split at the current price — volume traded above it is Sellers %, below it is Buyers %.

## v1.13.7 — Buyers vs Sellers: order-book (resting liquidity) basis

- New Basis "Order book": resting asks above the price vs resting bids below it, inside the range, from the live depth
  (src/indicators/liveBook.ts, fed by app.onBook). The higher % is the side holding more liquidity. Tags show
  "· book"; without fresh depth (no DOM feed, or older than 15 s) it falls back to the volume profile ("· profile").

## v1.13.8 — Buyers vs Sellers: range-position basis

- New Basis "Range position": the % is where the price sits in the range (share of the range above the price =
  Sellers %, below = Buyers %), so it always equals the zone sizes. No volume involved.

## v1.13.9 — Session Bayesian Particle Filter (TradingIQ port)

- New Volume indicator "Session Bayesian Particle Filter (TradingIQ)" — a TypeScript port of "IQ Session Bayesian
  Particle Filter" by Trading-IQ (MPL-2.0, src/indicators/bayesSession.ts keeps that licence and credit). Forecasts
  where each session's volume will trade: heatmap, predicted vs realised profile, bull / bear bias badge, expected
  bull / bear levels and expected HVNs (POC always shown). Session D / 4h / 1h / W; quality Fast … Max (100–4 000
  particles); last 5 000 bars like the original. Renderer `bayesSession` in indicatorPanes.ts; the filter state at the
  current session's open is cached, so live ticks only replay the current session.

## v1.13.10 — Deriv closed markets; particle-filter profile fit

- Deriv: `MarketIsClosed` (forex, commodities, stock indices and the WLD basket indices at weekends / holidays) is no
  longer an error. The feed loads the last session's ticks without subscribing, reports the new feed state `closed`
  ("Market closed — opens <time> UTC"), shows MARKET CLOSED (amber) instead of STALE, raises no stale alert, and
  subscribes again automatically at the reopen time (+5 s; every 10 min if no time is given). Checked live against all
  89 Deriv symbols on 2026-10-31: 43 open (streaming), 46 closed (all return history without a subscription).
- Session Bayesian Particle Filter: the [predicted | badge | realised] block is kept inside the plot (each half ≤ 15 %
  of the plot width; slides left when the last bar is near the price scale) instead of running under the price scale.

## v1.13.11 — Liquidity Draw

- New ICT / SMC indicator "Liquidity Draw" (port of the user's LIQDRAW Lua script): untouched swing highs in the last
  `look` candles = buy-side pools, untouched swing lows = sell-side pools; Buy-side % = pools above / all pools. The
  nearest three pools each side are drawn as flat lines across the chart with "Buy-side xx% (n)" / "Sell-side xx% (n)"
  tags; No CALL / PUT signals (removed on request). Swings confirmed after
  `side` closed candles (no repaint). Renderer `liqDraw` in indicatorPanes.ts.

## v1.13.12 — Crash fix: connecting MT5 bridge (Deriv BOOM1000) froze the app

- Cause: the order-flow suite's HVN levels ran `Math.max(...profile)` over the session volume profile. On the MT5
  bridge with Deriv's Boom 1000 (0.001 tick over thousands of points of history) the profile spans hundreds of
  thousands of rows → "Maximum call stack size exceeded" on every bar and a frozen window.
- `VolumeProfile.binned()` (≤ 4 000 bins, visits only traded rows); `valueArea` and `volumeNodes` use it and map bins
  back to rows — identical results for profiles of ≤ 4 000 rows. New `core/arrayStats` maxOf / minOf replace the
  array spreads over data-sized arrays (profiles, equity curves, price series, IB ticks, drawing ranges, COT).
- Approximate (candle-built) history bars get at most 120 price levels (`MAX_APPROX_LEVELS`, evenly spaced rows;
  volume and delta preserved). One level per row turned two days of Boom 1000 M1 candles at a 0.001 tick into
  hundreds of millions of cells (renderer at 3 GB, frozen window).
- TPO (market) profile: at most 600 rows per session (`MAX_TPO_ROWS`, every k-th grid row) — one letter per row per
  30-min bracket was 13 % of the startup CPU on MT5 Boom 1000 (≈ 3 s of blocked UI).
- IV walls ribbon: buttons are kept by reference, so the ribbon dropdowns moving them no longer throws
  "Cannot read properties of null (reading 'classList')".

## v1.13.13 — Go LIVE: typed confirmation no longer wiped

- The Go LIVE window re-rendered (empty) whenever the bridge reported an account update, wiping the typed
  confirmation, so Arm LIVE kept failing with "type the account name … exactly to confirm". The typed text, the
  chosen mode and the focus now survive re-renders.
- The confirmation accepts the account name or its login/id, still case-sensitive and exact; leading/trailing spaces
  and pasted zero-width characters are ignored. A person's name is not accepted (it does not identify the account).

## v1.14.0 — Stable connections

- ReconnectingSocket (every WebSocket feed: Deriv, Binance, Bybit, Alpaca, Finnhub, the exchanges, ATAS / NT8 bridges,
  liquidations, Python bridge):
  - connect timeout (12 s): a hanging connect is abandoned and retried instead of "connecting" forever;
  - reconnects at once, backoff reset, when the network comes back (`online`) or the PC wakes from sleep (a > 30 s
    wall-clock jump between 5 s beats) — sockets that survive a sleep are half-open;
  - backoff 0.5 s → 30 s with ±20 % jitter; one retry scheduled at a time;
  - socket errors show "reconnecting" (no false ERROR / stale alarms) until 3 retries in a row have failed.
- MT5 bridge: a silent EA is asked to `resync` (hello + history refills the gap) at most every 30 s, not just reported.
- Checked live on Deriv R_100: a dropped socket is live again in ~1 s with the gap refilled, the chart is not reset,
  no duplicate or out-of-order ticks. Also: Trade panel shows the armed mode / account; the only reported account is
  preselected; the confirm field says "account number — not your name".

## v1.14.1 — Timeframe buttons change the chart

- Changing the Home TF (legend picker 1s … 1D buttons, command palette, Home ribbon, Connections hub) only updated
  the selector; the chart kept its timeframe until the next Connect. The Home TF change now restarts the running feed
  on the new timeframe right away (Chart Engine's own TF selector restarts it once, not twice). Checked: Deriv R_100
  5m → 4h gives 400 four-hour bars, live.

## v1.15.0 — Reversal Confirm (gap + retest); chart off-screen after a symbol change

- New ICT / SMC indicator "Reversal Confirm (gap + retest)" (src/indicators/reversalPack.ts): a copy of the Session Gap
  logic (closure gaps drawn until filled; the original Session Gap is unchanged) plus the backtested reversal engine —
  trend ≥ 3 ATR, RSI exhaustion, structure break, MACD flip, then a failed retest of the broken level. SELL / BUY dots
  on the retest candle, stop and 2R target lines, "gap fade" when the reversal heads to an unfilled gap. Identical
  signals to the research backtest (docs/research/Reversal_Backtest_Deriv.html): ~51 % reach 1R, 37 % reach 2R,
  +0.10R / trade (+0.17R unseen) before spread — not 100 %.
- Chart: the vertical pan is in price units, so a pan made on one symbol put the next symbol's candles off-screen
  (R_75 at ~40 000 on a 32 900–33 700 axis). A new feed / symbol now starts auto-fitted at the live edge; a reconnect
  or timeframe change on the same symbol keeps the view.

## v1.15.1 — Saved templates survive closing the app

- Templates were saved only to localStorage, which Chromium writes to disk lazily; closing (or force-closing) the app
  shortly after saving lost them. Now: (1) the window flushes storage on close and before quit
  (`session.flushStorageData()`); (2) every template save is also written atomically to
  `%APPDATA%\TradeMax\store-templates.json` (electron/userStore.cjs, IPC `tm-store-get/set`, whitelisted key), and on
  startup templates missing from localStorage are restored from that file (default template included).

## v1.15.2 — Chart re-fits after a timeframe change

- Going from a higher timeframe to a lower one kept the vertical pan / zoom sized for the big candles, so the small
  candles sat off-screen (R_25 ~2 972 on a 2 980–3 030 axis). A timeframe change now re-fits the chart like a symbol
  change; a plain reconnect on the same symbol and timeframe still keeps the view.

## v1.15.3 — Reversal Confirm always shows its state

- The full reversal signal fires about once in 700 candles, so on a 400-candle chart it usually had nothing to draw
  and looked broken. It now draws (after its dots and lines) a status tag: an active trade (stop / 2R target), a setup
  waiting for its retest (blue "watch" line at the level), or "last BUY/SELL n candles ago" / "no signal in the n
  loaded candles — watching". New outputs `watch` / `watchDir`; generic `drawAfter` hook on IndicatorDef.

## v1.16.0 — Reversal scanner

- Indicators & Strategies → 🔎 Reversal scan (src/ui/reversalScanMount.ts): runs Reversal Confirm (gap + retest) on
  every asset of the current market (top 30 / 80 / 150 / all, any timeframe 1m–1D) from each venue's public candle
  history — no feed is started — and lists active trades (stop / 2R target), setups waiting for a retest (level) and
  signals in the last 50 candles with their outcome (hit 2R / stopped / open). "📈 View" switches the main chart to the
  asset at the scanned timeframe. Checked: all 89 Deriv assets on 5m in ~40 s. Pure summary `reversalStatus()` in
  reversalPack.ts (tested).

## v1.16.1 — Shorter text

- Reversal scanner: short controls (timeframe / Top N / Scan / All), rows like "BUY setup · retest 9561.1",
  "SELL · 15 bars ago · SL hit", 📈 opens the chart, no footnote. Chart status tag: "Reversal · watching",
  "SELL setup · retest …", "BUY · SL … · TP …". Go LIVE / Trade panel: "Account #" with the number as placeholder;
  arm error "type "41310911" to arm".

## v1.16.2 — Options levels removed; shorter status text

- Removed the Tools → Options levels group (IV walls, Wall alerts, Ceiling / Floor, Levels) and its chart overlay
  (mountIvWalls no longer mounted; analysis/ivWalls.ts kept).
- Status line "R_100 · live" (full detail on hover); live-data line "● LIVE · R_100 · 2s" / "STALE · …" /
  "CLOSED · …" / "Not connected"; Signals & Trades "History: 7051 trades since 08:50", "History: 400 bars",
  "Ready · 399 bars · bias both". Reversal scanner follows the chart's market while idle.

## v1.16.3 — Setups / Rank / Risk inside Strategies ▾

- The Setups / Rank / Risk buttons moved from the Strategies ribbon group into the existing "Strategies ▾" dropdown
  (a row under its search box); clicking one opens the Setup Monitor section and closes the menu. The whole group is
  moved so its click handler comes along — before, only the buttons were moved and they no longer opened anything.

## v1.17.0 — Petronous SSO login

- TradeMax opens on a login page (electron/login.html) and loads the trading UI only after a verified Petronous SSO
  sign-in: Keycloak `https://sso.petronous.com/realms/petronous`, client `petro-ai-workforce` (shared with Petro AI
  Workforce), role `petro-ai-workforce-user`. electron/sso.cjs is a port of Petro AI Workforce's sso.rs: Authorization
  Code + PKCE S256 with the registered loopback redirect `http://127.0.0.1:53682/callback`, state + nonce, access / ID
  tokens verified against the realm JWKS (issuer, azp / audience, expiry; RS / PS / ES only, never HS), role on the
  realm or this client. Refresh token encrypted with safeStorage in userData (`sso-session.bin`); session restored at
  launch, re-checked every 15 min (revoked access → back to the login page; a network blip keeps the session).
  Unreachable SSO at start-up → "Try again". File → Account shows the user + Sign out (ends the Keycloak session).
  The lock lives in the main process (the UI page only loads for a verified user). Dev only: `TRADEMAX_SSO=off` with an
  unpackaged build skips it; the installed app always requires sign-in.

## v1.17.1 — Verified strategies: opportunity scan

- 🔎 Scan in the Verified strategies window checks every listed row now: candles are fetched once per market +
  timeframe (public history, no feed started) and each row's strategy runs on the latest closed candles
  (src/setups/opportunity.ts, same context as the backtest). New "Now" column: BUY / SELL with entry · SL · TP for a
  signal triggered in the last 3 candles, "forming" for a setup still building, "—" otherwise; rows with an
  opportunity sort first. Checked: 46 markets, 64 profitable rows in ~40 s.

## v1.17.2 — Chart no longer shakes

- Zoomed in (always in footprint mode), the vertical centre followed the live candle's mid on every tick, and the
  footprint auto-zoom was recomputed every frame — the chart shook with each price change. Now the centre stays put
  until the live candle reaches the edge of the view (92 %) and the auto-zoom only changes on a > 15 % difference.
  Measured on Volatility 100 (1s): candles 0 view moves in 14 ticks (zoomed: 0 in 15); footprint 4 in 20 ticks (only
  when the candle ran off screen).

## v1.18.0 — Fuller liquidations; real-trade archives for backtests

- Liquidations now merge three free streams (src/positioning/liquidations.ts): Binance USD-M `!forceOrder@arr`
  (sampled, ≤ 1 per symbol per second), Bybit `allLiquidation.<SYM>` and OKX `liquidation-orders` (every one; OKX
  contracts × ctVal). Each carries its venue; the per-venue side conventions were checked against live OKX data and
  Bybit's docs (Bybit "Buy" = a long was liquidated, Binance SELL order = a long). Live check: OKX BTC long
  liquidations ($3,848, $77) came through.
- Backtests → Bars: "Real trades archive (Binance / Bybit)" + Archive days (1–30). electron/tradeArchive.cjs downloads
  the free Binance Data Vision aggTrades / Bybit public trading files (T+1, no key) once into userData/archives (4 GB
  LRU cap), stream-decompresses them and aggregates every trade with its real aggressor side into exact footprint bars
  (bid / ask per row, delta, intrabar max / min delta). Verified: TRXUSDT day = awk totals exactly (Binance 607,222
  trades, Bybit 463,625; volume + delta equal); BTCUSDT day = 2.11 M trades, 10 s first time / 1.5 s cached; the
  order-flow strategies backtest on it with 0 approximate bars.

## v1.19.0 — 18 more crypto venues (CCXT); non-time bars; spoof / wall-pull detection

- Feed → "More crypto (CCXT, desktop app)": Gate, MEXC, HTX, KuCoin, KuCoin Futures, Crypto.com, BingX, dYdX, Lighter,
  Aster, ApeX, Backpack, Upbit / Bithumb / Coinone (KRW), Coincheck (JPY), Bitvavo (EUR), Gemini (USD). CCXT 4.5.91
  (MIT, github.com/ccxt/ccxt) runs in the main process (electron/ccxtFeeds.cjs — its REST calls are CORS-blocked in a
  page): public WebSocket trades with the taker side + order book (≤ 10 / s, 200 levels a side), symbol lists with 24 h
  volume, candle history (aggregated in the main process when a venue lacks the timeframe). Contract sizes are converted
  to base units (MEXC/Gate 0.0001 BTC, HTX/KuCoin Futures 0.001). Public endpoints only — no keys, no orders.
  Live check (Saturday): every venue went live with trades + book; Coinone / Coincheck have no candles in CCXT.
  Luno was dropped: its WebSocket needs an API key.
- Timeframe → "Non-time bars (from trades)": tick (100 / 500 / 1000 or auto), volume, dollar and imbalance (|net delta|)
  bars. Auto size: the first 3 minutes are measured and the size set so bars average ≈ 1 or 5 minutes (imbalance:
  mean |1-minute delta| × √minutes). Built from real trades only (candle history is skipped); exchange trade history
  is replayed into them. Backtests → Real trades archive → Bar type uses the same rules in the main process
  (tests check both builders give identical bars).
- Spoof / wall-pull detection (src/core/wallPull.ts): a resting order ≥ 5× the median level size, resting ≥ 3 s, that
  falls to ≤ 30 % of its peak without trades at its price explaining it. Pulled within 3 rows of the best price after
  price came closer = "spoof?" (chart marker + log; pulled bid = fake support, pulled ask = fake resistance);
  cancelled while far away = grey marker only. Live check with looser thresholds: Lighter BTC showed ask walls of
  5–13 BTC pulled 0–3 rows before price reached them.

## v1.19.1 — Forex with real trades: Kraken FX

- Feed → "Forex with real trades": Kraken spot fiat pairs through CCXT — EUR/USD, GBP/USD, USD/JPY, USD/CHF, USD/CAD,
  AUD/USD, EUR/GBP, EUR/JPY, EUR/CHF, EUR/CAD, EUR/AUD, AUD/JPY. Real exchange trades with the taker side and a
  100-level book (unlike OANDA / Deriv quotes, where volume and side are estimated). Rows are one pip (0.0001; 0.01 for
  JPY quotes); forex session start, no crypto positioning streams. The symbol list shows only fiat pairs.
  Small venue: 24 h volume EUR/USD ≈ $12 M, GBP/USD ≈ $6 M, USD/CAD ≈ $2 M, the crosses far less (JPY pairs have wide
  spreads). Live check (Saturday): all 12 streamed book + candles; EUR/USD, GBP/USD, USD/CAD printed trades in 40 s.

## v1.20.0 — Winning setups per asset class (Forex / Crypto / Gold / Stocks / Indices)

- Quant Edge pack (src/setups/detectors/ind/quantEdge.ts, 24 original detectors): RSI(2) and IBS trend pullbacks,
  three-bar exhaustion, ATR stretch, VWAP z-score, regression channel, Hurst-regime band fade, Kalman pullback,
  Fisher turn, Stoch-RSI hook, Keltner / Donchian-midline / Heikin-Ashi / squeeze continuation, HTF-trend dip,
  liquidity sweep, capitulation and volume-climax reversals, opening-range false break, real order-flow delta
  divergence / absorption / cumulative-delta trend, and "Quantum Confluence" (≥ 3 of 6 reversion edges agree).
- Study (scripts/quantStudy: fetch → run → merge): every strategy (217 incl. the pack) replayed with no look-ahead
  and trading costs over 54 real markets × 15m / 1h (≈ 5,000 bars each): Kraken + Deriv forex (12 pairs), Binance
  crypto with real taker delta (8), gold (Hyperliquid xyz:GOLD, Binance PAXG, Deriv XAU), Hyperliquid xyz stocks
  (10) and indices (Hyperliquid + Deriv, 9) — 22,724 runs. Rule: ≥ 70 % winners AND avg R > 0 after costs AND
  PF ≥ 1.15 AND the newest 30 % (never used for selection) still ≥ 65 % winners with avg R > 0.
- Result (src/setups/quantStudy.json): no strategy passed for a whole class; 35 passed on single markets
  (Forex 14, Crypto 12, Indices 7, Gold 1, Stocks 1). The highest-hit-rate ideas (three-bar exhaustion 76–77 %,
  RSI(2) 72 %) lose money after costs across classes, so they are only kept where they also made money.
  Persistence check: of runs that looked good on the first 70 %, 23 % held on the newest 30 % (vs 6.5 % for any
  run) — real but not certain; some single-market passes may still be luck.
- Trade ribbon → "Winning setups (70 %+)": 💱 Forex, ₿ Crypto, 🥇 Gold, 📈 Stocks, 📊 Indices dropdowns. Pick a setup →
  chart switches to its market + timeframe, strategy enabled and drawn. "Scan all … markets" checks every listed
  setup for a trade now. The setups also join the "Verified only" gate.
- Fixed before release: qe_htfdip read the still-forming higher-timeframe bar (caught by the existing look-ahead test).

## v1.21.0 — Synthetics and Commodities & Metals classes

- Trade ribbon → 🎲 Synthetics (Deriv) and 🛢 Commodities & Metals dropdowns, same rule as the other classes.
- Study extended (scripts/quantStudy, `fetch.mjs <dir> "^(synthetic|commodities)$"`): 20 Deriv synthetic indices
  (Volatility 10–100 and 1s, Boom / Crash 500 & 1000, Jump 10 / 50 / 100, Step, Daily Bull / Bear) and 10 commodity /
  metal markets (Deriv silver / platinum / palladium; Hyperliquid silver, platinum, palladium, copper, WTI, Brent,
  natural gas — aluminium, corn, wheat and uranium have no candle history there) × 15m / 1h, all 217 strategies:
  12,784 more runs (35,508 in total).
- Passed: Synthetics 34, Commodities & Metals 5 (single-market; none class-wide). Persistence (first 70 % good →
  newest 30 % held): synthetics 33 % vs 9.5 % for any run, commodities 12 % vs 4.5 %.
- Gold keeps its own class; Deriv XAG / XPT / XPD and Hyperliquid silver / platinum / palladium / energy / grains map to
  Commodities & Metals; every Deriv synthetic (R_, 1HZ, BOOM, CRASH, JD, stpRNG, RB, RDB, WLD) maps to Synthetics.
- The Synthetics window warns that Deriv generates these prices with a random-number process.

## v1.22.0 — Closing the gaps

- **Version control:** the project is a git repository, pushed to github.com/petronousltd/TradeMax (`main`).
- **Live forward tracking:** every category setup shows its own live results since tracking began (exact bars only).
  ≥ 10 live trades with under 55 % winners or a negative average R → flagged ⚠, logged, and removed from
  "Verified only" (no signals / LIVE AUTO) until it recovers (src/setups/quantStudy.ts forwardStats).
- **Portfolio risk cap:** Setup Monitor settings "Max open setups" (default 5) and "Max per correlated group"
  (default 2: each currency — a forex pair counts against both —, crypto, equities, gold, each commodity, each
  synthetic). Extra setups become shadow trades (tracked, no alerts, no orders). Fixed: LIVE AUTO used to send orders
  for shadow (equity-paused) setups.
- **CCXT trade-history backfill:** recent real trades paged back with CCXT `until`, contiguous, within the backfill
  deadline (market-list loading included). Depth varies by venue (e.g. dYdX ≈ 4 h, Gemini / Gate ≈ 2 h, MEXC / KuCoin /
  Lighter only their last 100 trades).
- **Kraken FX archive:** the desktop app saves Kraken's last 720 candles (5m / 15m / 1h / 4h, 12 pairs) every 6 h into
  userData/fx-archive; charts and the study fetcher merge it, so Kraken FX history grows daily.
- **Study v2 (npm run study = fetch → run on all cores → merge):** 5m, 15m, 1h and 4h; perpetual funding
  (0.01 %/8 h for the hours held) and +25 % slippage on every cost; data kept in research-data/ (git-ignored).
  71,016 runs over 84 markets → 138 setups pass (Synthetics 67, Forex 30, Crypto 15, Commodities & Metals 13, Indices 7,
  Stocks 4, Gold 2; none class-wide). Persistence: of runs that looked good on the first 70 %, 24 % held on the newest
  30 % vs 6.5 % for any run.
- **End-to-end test:** `npm run test:e2e` launches the real Electron app (throwaway profile, dev-only sign-in bypass)
  and clicks through the seven class dropdowns, the class window and the feed list.
- **Code signing:** docs/CODE_SIGNING.md — the build signs automatically once Petronous Ltd has a certificate
  (CSC_LINK / CSC_KEY_PASSWORD, or Azure Trusted Signing). Buying the certificate is the remaining step.
- Not solvable for free: real interbank forex volume (needs CME FX futures via a paid data vendor).

## v1.23.0 — Professional trade calculator

- Indicators → Trade manager ▾ → 🧮 Trade calc (also Trade → Trade manager): live calculator window
  (math: src/exec/tradeCalc.ts, UI: src/ui/tradeCalcMount.ts).
  - Instrument from the chart (forex lots of 100k + pip / JPY pips, crypto spot / perpetual, futures with the CME
    tick and point value, stocks, CFDs, synthetics), quote → account conversion for forex (USD/JPY = 1 ÷ price), all
    editable; entry follows the live price.
  - Stop by price, ticks, pips, % or × ATR(14); swing stop; up to 5 targets by price, R, ticks, pips or % with
    scale-out shares; "Pick" entry / stop / targets by clicking the chart.
  - Costs: commission per lot and %, spread (or the live book spread), slippage, swap / funding × days.
  - Results: size (lots, units, mini / micro), risk incl. costs and % of balance, each target's net profit and R,
    blended R:R, breakeven after costs, margin, effective leverage, liquidation (isolated) with a stop-beyond-liquidation
    check, pip / tick / point value, margin / min / max caps; expectancy (EV, breakeven win rate, Kelly, chance of a
    50 % drawdown, expected losing streak, trades to the daily loss limit, compounding); warnings.
  - Levels drawn on the chart, copy the plan, place it as a PAPER bracket (never live).

## v1.24.0 — ⚛ Quantum Flow (Indicators → Institutional ▾)

- 13 tape-as-signal indicators (src/indicators/quantumFlow.ts, src/ui/quantumFlowMount.ts), computed from every print
  (+1 / −1 taker bit, size, price, time), incl. back-filled history: Q-Expansion (self-learning big-move forecast),
  Q-Prob direction (experimental), VPIN toxicity, Kyle λ impact, flow entropy (algo footprint), metaorder persistence
  (split institutional orders), runs clustering, Benford anomaly (bots / wash), round-lot share, trade-burst clock,
  flow efficiency / absorption, liquidity vacuum (book), flow → price mutual information. Drawn as heat lanes at the
  top of the price pane, ⚡ big-move and ▲▼ direction markers, and a "⚛ Quantum Flow panel".
- Evidence (scripts/quantumFlowEval.ts): 13.8 M real Binance taker orders (BTC / ETH / SOL, 5 days, 5m bars). Size of
  the next move is strongly predictable — rank correlations VPIN pct −0.30, Kyle λ +0.21, round-lot share −0.21, burst
  −0.18, Benford −0.14, efficiency +0.11; Q-Expansion 63.5 % of 2,134 out-of-sample calls vs 57.3 % for "big follows
  big". Direction is not: every |IC| < 0.025 and Q-Prob 51 %, so Q-Prob arrows only appear after it beats 55 % live on
  that market. Both models learn online per market and show their live hit rate.

## v1.42.94 — GS Quant risk panel, OpenBB calendar actuals and stock options levels, web version merged in

- Tools → Risk (src/ui/riskMount.ts, src/analysis/gsRisk.ts): market risk for the active feed's symbols, computed by
  Goldman Sachs' open-source GS Quant library (gs_quant.timeseries, offline, no Marquee account) in a local sidecar
  (bridges/python/gsquant_server.py, started on first use by electron/gsquant.cjs; a `gsquant` service in Docker
  Compose for the web build): 1D / 5D / 22D returns, annualised volatility (22 / 66 day, EWMA) with its one-year
  percentile and regime, daily σ, 1-day historical VaR / CVaR 95 %, max drawdown over a year, Sharpe (risk-free 0),
  20-day z-score, RSI 14, beta and correlation to a benchmark (Vest → NQ, crypto → BTC, US stocks → SPY), a
  correlation matrix, and a volatility stop (k × daily σ) with the order value that loses your $ risk there (default:
  the Prop calc's ÷N budget). Daily closes come from the feed's own history.
- OpenBB (electron/openbb.cjs): the economic calendar gets actual results (Nasdaq) beside forecast / previous, so news
  impact can use the surprise; stock / ETF / index options chains (yfinance through the OpenBB sidecar) give IV walls,
  gamma walls and open-interest walls beyond BTC / ETH; an `openbb` service in Docker Compose.
- The installed app now finds the Python helpers in ~/Downloads/TradeHub/quant-tools (it only looked beside the app
  folder, where the installer puts none).
- Includes the web-version work: the desktop app in the browser (Petronous SSO), the 24/7 server alert engine with
  scanner alerts pictured on the chart, and the Docker Compose deploy (DEPLOY.md).
- Tests: tests/gsRisk.test.ts (with a live GS Quant check when the Python helper is installed), tests/openbbSidecar.test.ts.

## v1.42.93 — Email alerts, plan lines on the chart image, real-alert check, POI·CISD on the CISD only

- Email as a third channel (Tools → Notifications → Connect): Gmail / Yahoo / iCloud / Zoho / Outlook presets or any
  SMTP server, app password, TLS 465 or STARTTLS 587 with the certificate checked (electron/notifyEmail.cjs, no new
  dependency). The email shows the chart inline and the full trade plan; the password is stored encrypted.
- The chart image now carries the alert's entry / SL / TP lines with price labels and a red / green zone (setup and
  strategy alerts; long / short boxes keep their own), and the Top-down MTF 1D / 4H / 1H swing levels — the ones off
  screen as edge tags. With the MTF levels on, the message adds a 🧭 Top-down block (bias, alignment, levels,
  invalidation, targets).
- Log → "Check a real alert": a sample alert for the chosen strategy through the same rules as its real signals,
  answering "sent" or naming the rule that held it back; the Log lists the alerts the rules held back and why.
- POI·CISD alerts only when the CISD shows (default); its other stages (HTF break, mitigated, sweep, filled, TP / SL)
  can be ticked per strategy in Monitor.

## v1.42.92 — Notifications: every chart strategy as a checkbox, with its rules checker in the message

- Tools → Notifications → Monitor lists the chart strategies first (src/notify/rules.ts): DRT, Double RSI, Option
  tactics, Book patterns, ICC, CDX, CRT, CRT·IRL, CRT lessons, MSNR, FLIP, APA, NY 9AM FVG scalp, 9.30 Opening Range,
  5-Step OTE, Session Liquidity IFVG, 1m HA Doji Scalper, Sniper 50%, Spike Sniper, Engulfing Bar, Sweeps & IFVGs,
  Key Levels, AMD Cycle, POI·CISD, BOE scalp, AMD Fractal, ERL/IRL versions, Alchemy and TradMax — tick the ones to
  send. Their signals (event list) go out under their own name, with the entry / stop / target read from the alert.
- The rules checker (✓ met · … waiting · ✗ failed) of 5-Step OTE, Session IFVG, HA Doji, 9:30 ORB, BOE, CRT lessons,
  POI·CISD and TradMax is sent with the alert as the strategy's rules.
- New live alerts for DRT, NY 9AM FVG, 9:30 ORB, 5-Step OTE, Session IFVG and HA Doji (they only drew their trades):
  a new signal on the latest bars alerts once; the trades already on the chart, replays and settings changes do not.

## v1.42.91 — Telegram & WhatsApp notifications with the chart image and the trade plan

- Tools → 📨 Notifications (src/ui/notifyMount.ts): connect a Telegram bot (token + chat id, "Find my chat id", Send
  test) and WhatsApp — the official Meta WhatsApp Cloud API (access token + phone number id + recipient; chart image)
  or CallMeBot (free, text only), with the setup steps in the panel (incl. Meta's 24 h messaging window).
- Credentials are kept by the main process (electron/notifyOut.cjs), encrypted with the OS keychain, never returned to
  the page or logged; messages go only to api.telegram.org, graph.facebook.com or api.callmebot.com. The Setup
  monitor's older plain-text Telegram bot can be moved there in one click.
- Every message: a PNG of the chart (all chart layers, drawings and long / short boxes, footer with symbol · TF · feed
  · UTC time — attached only when the chart shows that market) and the formatted plan: side, entry, stop, targets,
  R:R (net after spread & fees beside it), $ risk / $ target, and for Prop boxes the order value, stake, leverage and
  liquidation price (src/notify/message.ts).
- Triggers: Setup monitor signals (chosen event types), indicator / strategy alerts, drawing alerts, IDE script alerts,
  and "📨 Send to Telegram / WhatsApp" on a long / short box.
- Monitor: multi-select of the strategies to notify (every Setup monitor strategy, indicator alerts, drawing alerts,
  IDE scripts — with a button to also run the ticked ones) and of the feeds; optional symbols; "monitor several feeds
  at once" adds one Setup monitor watchlist row per ticked feed.
- Rules: per-channel on / off, alert types, chart image mode, quiet hours, per-minute limit, de-duplication; Log with
  every send and retry (src/notify/outbox.ts). Notifications only — nothing here places or arms a trade.

## v1.42.90 — Prop long / short: stake $ and leverage from your $ risk and $ target; asset names for every feed

- Stake & leverage (src/exec/stakeCalc.ts) on Prop long / Prop short boxes and in the Prop calc: from the $ risk at
  the stop (default: the Prop calc's ÷N budget) and an optional $ target, constrained by the box's entry / stop /
  target, the spread, the fee and the asset's contract (quote → USD, units per lot) — the order value to type in the
  exchange's Amount (USD), the margin to stake and the leverage to set (the highest whole × whose liquidation stays
  1.5 × the stop distance away, capped by the market's maximum), the liquidation price, and the stake at lower
  leverages for the same risk. When the box's R:R cannot pay the $ target at that risk, the target price / stop that
  would is named instead.
- The market's own leverage cap and maintenance margin from the feed: Vest (funded-account margin: GC 25×, stocks 5×,
  FX 100×, NQ 50×, ES 75×) and Hyperliquid (per coin); typed values still override.
- Prop box corrections: the spread now counts in the PROP size; crypto / indices / synthetics show units, not
  "lots · 1 unit per lot"; the order ticket's prop-risk size used $ per point as units for forex (wrong for
  USD/JPY) — fixed. The chart shows the stake, the outcome, the PROP size and the account; the next-trade plan stays in
  the settings and the Prop calc; the order ticket is opt-in. The Prop box settings show only what it uses (spread,
  stake & leverage, fee, maintenance margin, order ticket).
- Asset display names (src/feeds/assetNames.ts) for every feed's symbol list — stocks, ETFs, commodities, indices,
  forex pairs and coins (Vest "PLTR Perpetual Future" → Palantir Technologies; BTCUSDT → Bitcoin; 1000PEPE / kPEPE →
  Pepe (×1000); xyz:TSLA → Tesla), the venue's category settling clashes (PL = Platinum on Vest); unknown Vest
  listings fall back to the company in their logo URL. Symbol search also matches names ("palantir").
- Tests: tests/stakeCalc.test.ts, tests/assetNames.test.ts.

## v1.42.89 — IDE tab: write, test and debug your own indicators and strategies (TMScript, JavaScript, Pine import), lessons, app tours, Kumo AI

- New IDE ribbon tab (src/ui/ideMount.ts, engine src/ide/): three languages that all run on one bar-by-bar runtime —
  TMScript (Pine-like: indentation blocks, var, x[1] history, functions, tuples, switch, named arguments),
  JavaScript with a Pine-style API, and Pine Script v4 / v5 import (v4 names upgraded; unsupported features such as
  request.security, arrays and tables named per line; Convert turns an import into TMScript). Scripts run in a
  locked-down worker with a time budget; nothing can read a later bar (negative history is refused, strategy market
  orders fill at the next bar's open, stops are checked before targets inside a bar, gaps fill at the open).
- Editor: syntax highlighting, autocomplete with docs, signature help, hover docs, live error / warning squiggles
  with "did you mean", linter (conditional ta.* calls, unused variables, missing exits), find / replace, auto-indent,
  comment toggle, duplicate / move lines, breakpoints, Undo-safe edits. Scripts library with versions, compare and
  restore, import / export.
- Debugging: time-travel debugger (every variable on every bar, step / scrub, jump to the next breakpoint, trade,
  alert, log, value change or a typed condition), the lines that ran on the selected bar highlighted in the editor,
  data window, console with bar links, profiler (run time, µs per bar, line hit counts), compiled-JavaScript view.
- Tester: KPIs, equity and drawdown, trade list, and honesty checks — repaint (re-run with the future removed),
  in-sample vs out-of-sample, walk-forward thirds, a noise test on 20 shuffled versions of the market, and costs.
  Settings generated from the script's inputs; Scanner runs a script over many symbols of the active feed.
- On chart: scripts draw live on the main chart (plots, fills, levels, shapes, labels, lines, background, bar colours,
  trades; oscillators in their own inset pane) with alerts as notifications.
- Learn: 16 interactive coding lessons with tasks checked on your own run, a syntax cheat sheet and a searchable
  reference of every built-in; App tour: guided, spotlighted walk-throughs of TradeMax's features (feed and chart,
  order flow, side panel, Report, TradMax, News, IDE, workspaces, help).
- Kumo AI in the IDE: explain, write from a description, fix problems, comment, review for look-ahead and overfitting,
  make robust, convert between languages; its code is compiled before it is offered (the code assistant asks the
  NVIDIA model for longer answers).
- News tab: the Asset field is a searchable picker of the active feed's symbols (names and categories), with a
  one-click return to the chart's symbol.
- Tests: tests/ide.test.ts.

## v1.42.88 — News tab: economic-calendar impact desk (measured reactions, traps, event study, forecasts, news zones)

- New News ribbon tab (src/ui/newsMount.ts, engine src/analysis/newsImpact.ts): every release for the asset's currencies,
  measured on its 1-minute candles — moves at +1 / 5 / 15 / 60 min in normal-move units (z = Δ / σ√t, σ from the two
  hours before), spikes, range and volatility ratios, volatility decay half-life, velocity / acceleration (calculus),
  and the traps it set: bull / bear spike-and-reverse, fake breakout of the pre-news range, two-sided stop run (the
  thresholds are calibrated so a pure random walk rarely triggers them).
- Cause & effect: an event study per release (the same clock minute on quiet days, abnormal move, p-value, variance
  share); correlations (Pearson / Spearman with p-values); forecasts for upcoming releases (expected 15-min move band,
  P(trap) / P(continuation) as Beta posteriors); a single-neuron trap model validated leave-one-out (shown only when
  it has 30 releases); BTC / ETH dealer gamma regime and options-implied move from Deribit.
- Dashboard: calendar range picker (today, this / last week, 30 days, custom, ◀ ▶), time-zone picker (local, UTC, New
  York, London, Lagos …), clickable KPI cards, five clickable charts that filter the sortable "News" table, a full
  drill-down per release (1m chart with every mark, all measures, how to trade it, history), CSV import (history with
  actual values) and export. The calendar is the free weekly feed; every week seen is stored locally.
- News zones on the main chart: release line, caution window, countdown, forecast band, measured reaction and trap
  marks, live. Tests: tests/newsImpact.test.ts.

## v1.42.87 — TradMax tab (30 original strategies tested on real data) + 1m Heikin-Ashi Doji Scalper

- New TradMax ribbon tab: TradeMax's own strategies, at least one for every trading style (scalping, day, swing,
  position, trend, range, news, algorithmic) — 30 in all, including quantitative ones (Kalman filter, Hurst exponent,
  permutation entropy, spectral cycles, Bayesian breakout learning). Each has a chart overlay (its lines, trades with
  stop / target, setup drawings), a rules checker whose steps are exactly what the engine trades on, a performance
  panel, settings, a scanner over the feed's markets with a Show filter by step, and a Report strategy with ⚙ Inputs
  (src/indicators/tradmaxCore.ts, tradmaxStrategies*.ts, src/ui/tradmaxMount.ts, src/report/strategiesTradmax.ts).
- The Lab window: every strategy by style with its idea, rules, verdict badge and per-market results on real history,
  its performance on the chart's history (equity curve, trade list), and the calendar's next high-impact releases for
  the news strategies.
- A guard on every strategy (its last checker step): trade only with the long trend, skip stops too tight for the
  costs, skip panic-volatility regimes, break-even and ATR trail — each strategy's defaults chosen on development data.
- Tested on real history after costs (forex, gold, BTC / ETH; 5m–daily) and finally on a fresh exam of markets never
  used for any choice (AUDJPY, EURAUD, AUDNZD, USDCHF, GBPAUD, ADA, DOT, ETC): 7 strategies keep an edge — Breakout
  Retest, Narrow-Range Trend Break, Calm Breakout Rider, Kalman Trend Filter, ADX Trend Pulse, Market Structure Swing,
  Triple-Horizon Momentum; 15 weak / mixed; 8 with no edge. Deriv synthetic indices (random-generated): no edge, as
  expected. Results in src/indicators/tradmaxResearch.ts. Tests: tests/tradmax.test.ts (no look-ahead, checker = engine,
  simulator, guard); the Report bias audit skips its noise t-test below 10 trades.
- 1m Heikin-Ashi Doji Scalper (Pack 24): Heikin-Ashi + 100 EMA side, ≥ 2 clean pullback candles, high-volume doji →
  entry at its close, stop beyond its wick, 1:1 from the drawn entry (the video's rules exactly; optional min R:R on the
  real fill). Chart with the six-step checker, scanner, settings, Report strategy (src/indicators/haDoji.ts,
  src/ui/haDojiMount.ts; tests/haDoji.test.ts).

## v1.42.86 — Session Liquidity + IFVG (Asia / London sweep → inversion FVG → London high): chart, rules checker, scanner, Report

- New model from Pack 23 ("Use sessions liquidity to become a 6 figure trader", transcript + frames;
  src/indicators/sessionIfvg.ts): Asia (20:00–00:00 NY) and London (02:00–05:00 NY) highs / lows — London's include the
  run from the Asia close, as in the video; the Asia high taken (making the London high), then the Asia low swept (the
  first time it is taken); the bearish FVG of the leg into the sweep low; a candle closing above it (the inversion) →
  long at that close; stop just below the FVG; target the London high (buy-side liquidity); min 2R, entries until
  11:00, flat 15:55 NY; shorts mirrored. The video's trade reproduces (entry 23,390, target 23,434.50, ≈ 4.95R).
- Chart (Indicators & Strategies → 🌏 Session IFVG on chart), drawn like the video: "Asia" / "London" boxes with
  AS.H / AS.L / LO.H / LO.L and lines running until swept, the grey IFVG box with its dashed midline, teal / pink
  position boxes with Target / Stop / Amount / Risk-Reward labels, a rules checker (✓ / … what each rule waits for /
  ✗ why) and a performance panel.
- Scanner + settings (🔎 Session IFVG scan · settings; 1m / 2m / 5m) with the Show filter by step; timezone and session
  times, order rule, wick close, FVG size, stop mode, min R:R, sides — also in the Report's ⚙ Inputs; Report strategy
  "Session Liquidity + IFVG" with its setup drawing. Tests: tests/sessionIfvg.test.ts.

## v1.42.85 — 5-Step OTE (HTF imbalance → sweep → BOS → range → 71 % OTE): chart, rules checker, scanner, Report

- New model from Pack 22 ("5 Steps For The Perfect Trading Set Up", transcript + frames; src/indicators/fiveStepOte.ts):
  1 key level = a higher-timeframe imbalance (FVG; auto HTF 1m→15m, 5m→1H, 15m→4H); 2 liquidity sweep = a candle takes
  the recent high (formed after the imbalance, at or under it) into the imbalance; 3 break of structure = a close
  through the last higher low; 4 trading range = sweep high (100 %) → low after the break (0 %, fixed once half the
  range is retraced); 5 OTE entry = limit at 71 %, stop above the high, target the range low (≈ 1 : 2.45). Cancelled on
  a close beyond the high, the target reached first, or expiry; one setup per imbalance; bullish is the mirror.
- Chart (Indicators & Strategies → 🎯 5-Step OTE on chart), drawn like the video: green "Imbalance", the recent high
  and "Sweep", the red BOS arrow, the Fibonacci levels (100 … −61.8 %), the grey OTE box (71–88.6 %) and the position
  boxes with "Stop / Target · Amount" and R:R; a rules checker (top right) with ✓ met / … waiting — naming the level
  each rule waits for — / ✗ failed with the reason, and a performance panel.
- Scanner + settings (🔎 5-Step OTE scan · settings) with the Show filter by step; every setting also in the Report's
  ⚙ Inputs; Report strategy "5-Step OTE (HTF imbalance · sweep · BOS · 71 %)" with its setup drawing.
- Tests: tests/fiveStepOte.test.ts (the video's sequence, levels, options, mirror, no look-ahead, the rules checker).

## v1.42.84 — 9:30 Opening Range (FVG break · dig · engulfing · 3R): chart, scanner, settings, Report

- New model from Pack 21 ("ONLY strategy you need", transcript + frames; src/indicators/orb930.ts): the high and low
  of the 9:30–9:35 candle; the break counts only when the candle crossing the level leaves a fair value gap ("not a
  close, not a wick"; the gap may start inside the range as in the video, or must be fully outside — option); price
  digs into the gap; the next candle engulfs the candle that dug in → entry at its close; stop beyond the dig /
  engulfing candles (or the far side of the gap); fixed 3R target; one trade a day, entries until 11:00, flat 16:00;
  a close back through the gap cancels. Times are UTC by default (New York / London selectable).
- Chart (Indicators & Strategies → ⏰ 9:30 ORB on chart): drawn like the video — range lines "9:30", "high 9:35",
  "low", the grey FVG box, "dig" and "engulf ✓" marks, pink $ risk / green $ reward boxes (−1R / +3R), outcome — a
  ①–⑤ rules checklist with ✓ / … / ✗ and the reason when there is no trade, and a performance panel.
- Scanner + settings window (🔎 9:30 ORB scan · settings): today's setup on every asset with the Show filter by rule
  depth; every rule and time setting, also in the Report's ⚙ Inputs.
- Report: "9:30 Opening Range (FVG break · engulf · 3R)" with its setup drawing on the Report chart; works with the
  optimizer and the prop-firm checker. Tests: tests/orb930.test.ts (the video's sequence, options, mirror, timezone,
  no look-ahead) and the MoreB drawing / inputs registry.

## v1.42.83 — Prop firms: every challenge in every account size, legacy programs, size filter

- The prop-firm rules (src/report/propFirms.json) now list every program each of the 18 firms sells, in every account
  size (one entry per program and size, futures with their own $ figures per size), plus legacy programs whose rules
  are documented, each marked current / legacy, with sources, confidence and the fields that could not be verified.
- The checker uses 513 current challenges and instant accounts; prediction-market products and Topstep "Challenges"
  (where the account is the target itself) are left out. Sizes with the same rules are simulated once and shown as one
  row ("· 5K–200K (6 sizes)"); futures programs of forex firms count as futures.
- Your plan: Account size filter and Include legacy (off by default); legacy programs are tagged.
- Corrections from the research: Topstep daily limit pauses the day, FTMO Instant split 90 %, Breakout 2-Step max loss
  static, Maven 1-Step / Instant trailing intraday, Take Profit Trader EOD daily limit a hard breach, and others.
- A challenge's saved edits are keyed by firm, program and size; the online rules update validates the full file.

## v1.42.82 — Report parameter optimizer, prop-firm checker with your plan and trade opportunities, seamless Weltrade charts

- Report → Optimizer → 🎛 Parameters: varies one strategy's own inputs (its ⚙ Inputs and Indicator settings) on the
  Report's markets and period. Ranges are set automatically around the current values; a second pass searches finer
  around the best. Ranked on the first 70 % only, with the unseen 30 %, a 4-fold walk-forward re-pick and an honest
  verdict on how many combinations were tried; Apply saves a row as the strategy's settings. Values are applied and
  restored in one synchronous step, so the chart and scanners never see them (src/report/paramOpt.ts).
- Report → Optimizer → 🏆 Prop firms: 18 firms (FTMO, FundedNext, The5ers, FundingPips, E8, Alpha Capital, Goat,
  Blue Guardian, Maven, FXIFY, Funded Trading Plus, Topstep, Apex, Take Profit Trader, MyFundedFutures, Vest Markets,
  Breakout, Lucid), 46 challenges and instant accounts, researched from the firms' own pages with sources, date and
  confidence (src/report/propFirms.json), each firm shown with its logo. Every strategy's trades are replayed through
  each challenge — target, daily loss (hard or pause-only), static / trailing / end-of-day trailing max loss locking
  at the start balance, minimum days, time limit, consistency — on every start day and in a Monte Carlo of its own
  days; the risk per trade can be chosen automatically. Instant accounts count as passed at the first payout.
- Your plan: pass within N days, trades a day, your own daily stop, day lock, compounding, challenge type, firm,
  strategy and minimum pass chance (remembered). Trade opportunities: the waiting / just-triggered long and short
  setups of the strategies that pass your chosen challenges, sized for the firm account, with 📈 to the setup on the
  chart and the R needed a day. A weak or short record is called out. Signals only, nothing is sent to a broker.
- Rules stay current: newer published rules are fetched once a day (validated before use); each firm's official
  rules page is re-read daily through the desktop app (electron/propRules.cjs, firm domains only) and the firm is
  flagged when its figures change; every challenge's rules can be edited in the app.
- Weltrade: no longer marked "blocked on this network" (the check probed the socket host on 443; it listens on 9443),
  and its candle history is cached per symbol and timeframe — timeframe switches, reconnects and scroll-back come from
  memory and fetch only new candles, and the chart symbol's other timeframes are prefetched at low priority.
- Tests: tests/paramOpt, propSim, propRules and weltradeCache.

## v1.42.81 — Every scanner can show only setups that passed a chosen depth of its rules

- Show filter on every scanner except POI·CISD: list only the assets whose latest setup has passed a chosen depth of
  that strategy's own rules (e.g. CRT·Loc: sweep back inside → all filters passed → FVG formed → order placed → in
  trade; BOE: bias → order-flow shift → 15m IRL → price in it → order → in trade), plus where / which type it formed
  where the scanner knows it (CRT·Loc locations, CRT Pro entry models, Sweeps wick / retest, VP levels, BOS / CHoCH,
  DRT triggers …) and long / short. Display only: no rescan, results, ranking and alerts unchanged; remembered per
  scanner; it extends each scanner's existing Show control (the Tool scan gets a separate "Stage" field).
- Covered: CRT·Loc, BOE, CRT·IRL, AMD Fractal, CRT Pro, ICC, EB Play, Sniper 50%, Sweeps+IFVG, MSNR, Liquidity,
  APA / Conf. entry, Reversal, Spike Sniper, DRT × CDX, TM scanners, Tool scan, DRT, DRT HH/LL, DRT Predictor,
  9:00 scalp, CDX, ROC and Factor scans. Tests: tests/scanShowA/B/C.test.ts.

## v1.42.80 — The Report runs every strategy exactly as its chart tool; CRT Pro in the Report

- Report strategies can ask for what their chart tool uses (src/report/runCtx.ts): real higher-timeframe history from
  the venue, the economic calendar and the symbol's tick size. The Report and the auto-trade engine load them per
  market.
- Matched to the chart: ICC news blackout (high-impact USD ± your minutes); CRT·Loc news blackout, real CRT / context /
  daily history and the window's own settings loader; BOE real 4H / 15m history; Spike Sniper real 1H / 4H / 1D
  history; DRT runs only the profile your DRT window uses; Sweeps+IFVG uses the chart's MSNR engine; Sniper 50% takes
  its pip from the symbol; Pressure flip uses the symbol's tick.
- Every Report strategy is named after its chart button; the DRT tools default to their windows' timeframes (DRT 4H,
  DRT Predictor 4H, DRT HH/LL 1H).
- CRT on chart (CRT Pro) joins the Report on its enabled timeframes with their real candles. Its engine counts the stop
  when a fill candle also reaches TP1 and fills late limits at the limit price: on random prices it loses ≈0.1R a
  trade, so its results (Report and chart) are understated — documented, never fake profit.
- tests/reportChartParity.test.ts: the Report and the chart engines give the same trades.

## v1.42.79 — BOE panels on every timeframe, stacked checklists, CRT·Loc follows lesson 2

- BOE: the checklist and the performance panel always show while BOE is on. On a chart at or above the order-flow
  timeframe (e.g. 15m) they say "NOT RUNNING — switch the chart to 1m" instead of drawing nothing. The BOE performance
  panel defaults to the bottom left.
- Top-right checklists (POI·CISD, BOE, CRT·Loc) stack downwards instead of drawing over each other.
- CRT·Loc, checked against the lesson 2 transcript: stop beyond the FVG + buffer by default (beyond the sweep stays a
  setting); "too late" no longer discards the setup — the FVG limit waits for the pullback (missed if it never comes);
  end of pullback = the range and its sweep reach the Fib 50–78.6 % band on pullback candles without breaking the move's
  start; supply / demand and major levels marked on 1H. 180 days, six markets: 343 trades, 46 % won, −0.08R gross.

## v1.42.78 — BOE scalping model, CRT·Loc (CRT at locations, from the two CRT lessons)

- BOE scalping model (Indicators → 🎯 BOE; scanner; Report "BOE scalping"; ⚙ Inputs): Bias 4H — a candle sweep inside a
  4H IRL (fair value gap), targets the previous 4H low then the ERL, neutral once the ERL is taken; Orderflow 15m — a
  liquidity sweep + structure shift leaves the 15m IRL (disrespected ones dropped, new ones while the order flow
  holds); Entry 1m — after the retrace into the 15m IRL, a balanced price range or sweep → MSS → FVG, stop 1.5 pips
  beyond the swing, 1:2. After the ERL, the retrace leg toward the new 4H IRL trades its 15m FVGs; the tap of that IRL
  starts the IRL → ERL idea again. Every rule of the lesson pack is a setting (bias from the IRL / structure / both,
  midline tap, CHoCH inside the retrace, FVG in the 15m zone, market entry, stop beyond the 15m / 4H IRL, targets at
  the 15m swing / ERL / opposite IRL, partial, min RR, sessions, spread). Real 4H / 15m history is loaded; checklist
  "BOE · 4H → 15m → 1m"; the pack's alert names. 40 days of GBP/USD 1m: 20 trades, 30 % won, −0.10R gross.
- CRT·Loc (CRT applied at locations, from the two CRT lessons; next to CRT Pro, which is unchanged): range → sweep
  closing back inside (a close beyond is invalid) → lower-timeframe FVG entry, target the other end or close 50 % at
  1:1; only at supply / demand, the end of a pullback (Fib 50–78.6), a major structure level, or any candle; with-trend
  CRT on counter-trend candles, premium / discount, the NY-session candle; the lesson's mistake filters. Drawn as in the
  lesson (CRH / CRL, Range, Sweep, FVG, position with the 1:1 line) with a checklist; scanner, Report and ⚙ Inputs.
  180 days on six markets: 106 trades, 48 % won, −0.085R gross (no edge overall).
- Generic scanner: an indicator can ask for real higher-timeframe history per asset.

## v1.42.77 — Spike Sniper: top-down 1H / 4H / 1D swing levels for entry and exit

- Spike Sniper loads real 1H, 4H and 1D history (as the Top-down MTF panel does) and uses those swing levels from
  completed higher-timeframe candles only: entry filter ('discount' = long in the lower half / short in the upper half
  of the 1H swing range; 'confluence' = the spike level near an HTF swing) and exit (target at the nearest HTF swing
  beyond a minimum R; optional stop beyond the 1H swing). Kept only where it beats the plain version on validation.
- Walk-forward study re-run (tune → validate → one unseen test): weak edges on Deriv Jump (13 test trades, 61.5 % won,
  +1.02R), Weltrade Jump (24, +0.82R) and Deriv Step (25, +0.04R); none on Boom / Crash, Volatility, GainX / PainX.
  Samples are small — paper-trade before risking money.

## v1.42.76 — Original setup drawings in the Report, ⚙ strategy inputs, breakeven / trailing stops, Spike Sniper

- Report chart: every trade carries its strategy's own setup drawing — the same objects its chart overlay draws (POI
  zones, BOS / DOL / CISD, CRT range and sweep, FVGs, order blocks, pattern points X-A-B-C-D, supply / demand zones,
  DRT lines, ORB box …) — for all 21 strategies. "✏ Setup drawings" toggles them; a trade picked on Trades (📈) is
  shown in full and the others fade. Display only: tests confirm the trades are unchanged.
- ⚙ Inputs (Report → Strategy): the primary's and secondaries' inputs, edited in the SAME saved settings as each
  strategy's window (and its Indicator-settings section), so the chart, scanners, alerts and the Report always use one
  set of values; an open window reloads them at once (src/ui/settingsBus.ts). Reset per group; changed values marked.
- Exits (Report ribbon): the strategy's own stop, breakeven (at +x R, optional lock), trailing (from +x R, y R behind
  the best price) or both, replayed candle by candle (src/report/stopMgmt.ts): the stop moves only after a candle
  closes, the fill candle counts from its close only, gaps exit at the open, and on the strategy's own exit candle the
  worse of the two counts. Tested: no rule makes coin-flip trades profitable on a random walk.
- Optimizer: "test breakeven / trailing" tries 7 stop rules + the Report's own on the 10 best candidates; each competes
  as its own candidate (counted in the overfitting checks) and is applied with the candidate. Live auto-trading keeps
  each strategy's own stop.
- Spike Sniper (Deriv and Weltrade synthetics only): spike detection, key levels where spikes repeatedly started or
  ended, next-spike setups at a return to a valid level; chart overlay, scanner, Report strategy and ⚙ inputs. Honest
  walk-forward tuning (tune → validate → one unseen test): only Deriv Jump showed a weak edge (22 test trades, 50 % won,
  +0.67R); Boom / Crash, Volatility, Step and the Weltrade families showed none.

## v1.42.75 — Bias audit fixes, Auto-pilot method lab, paper auto-trade engine, Weltrade chart-first backfill

- Bias audit of every Report strategy, enforced by tests/reportBiasAudit.test.ts: no entry may change when the future
  is swapped (look-ahead), and no strategy may make money on a driftless random walk (fill bias). Fixed: combine
  confirmations only count secondaries at or before the entry (they could confirm from up to the window AFTER it);
  7 Patterns computes R from the actual fill (it hard-coded +0.5R / +1.5R on slipped fills); Sniper sizes pips from the
  first bar (it used the last). Look-back stats ignore trades still open at the decision time.
- Optimizer: a 95-market search no longer stops on a redraw error or a second start; the result shows the account and
  test setup (period, balance, risk, max open, costs) and what that account did, with a suggested risk.
- Auto-pilot (Optimizer → 🤖): daily / weekly / monthly re-pick; rank by net, net ÷ drawdown, score or shrunk net (lower
  confidence bound); only-real-looking-edges gate; consistency; several picks at once with the risk split; an honest
  rule finder (tune month → unseen month) and a Method lab that scores 12 methods month by month with a meta choice.
- ⚡ Auto-trade (Optimizer): runs the Auto-pilot pick in real time — re-optimises on schedule, takes fresh entries on
  each closed bar, paper by default with daily-loss / max-drawdown stops and a kill switch; real orders only when armed
  (Deriv multipliers through the Trade panel's LIVE AUTO "Report auto-trade" source, chart market only).
- Report trades: 📈 opens the chart centred on that trade.
- Weltrade: the live chart's history goes ahead of scanner / Report requests in the rate-limited queue, and dropped
  requests are retried, so the chart no longer sits on one candle while scanners sweep.

## v1.42.74 — Backfills for every feed (auto-retry, auto secure DNS, deeper paging), Weltrade auto-pick, advanced Optimizer

- Report history for every feed retries transient failures ("Failed to fetch", timeouts, 429, 5xx) after 1, 2, 4 and
  8 s, with at most 2 downloads at once per feed; real errors still show at once.
- Secure DNS has a new default, Auto: at startup it checks whether the network's DNS hides exchanges (Binance, Bybit,
  Kraken …) and, if DNS-over-HTTPS resolves them, uses it for the session. Connections stay direct from your own IP;
  exchanges that refuse your region (e.g. BitMEX here) still refuse. A saved Off stays off. Tools → Network shows it.
- Deeper backfills: Bitget (candles + history-candles with endTime), Bitstamp (ohlc end) and Phemex (kline/list
  from / to) now page back, so a month of 15m loads (before: their latest 1,000 candles, ~10 days). Vest's API only
  serves its latest 500 candles (≈ 7 days at 15m), whatever the parameters.
- Report Optimizer, advanced: walk-forward (rolling or anchored folds), deflated Sharpe, probability of backtest
  overfitting (CSCV), Pareto front and weighted blend ranking, window / agree sensitivity, session breakdown, Monte Carlo
  of the leaders, a low-correlation portfolio builder, per-asset recommendation cards, Excel / CSV export, saved runs,
  progress and Stop.
- SyntX symbols now use Weltrade's stream / history code (FX-Vol-60, GainX-600 …): the symbol list's spaced keys
  ("FX Vol 60") are rejected by the stream (c: 1002), so SyntX never ticked before. Spaced names still resolve.
- A symbol Weltrade does not quote (e.g. a Deriv R_50 from a recent connection) is auto-picked to the closest one it
  does: Deriv volatility indices → the nearest FX-Vol index (R_50 → FX-Vol-60, R_75 → FX-Vol-80, 1HZ100V → FX-Vol-99),
  Boom → GainX and Crash → PainX nearest in ticks per spike, Deriv forex / crypto codes → their RAW_SPREAD code, else
  EURUSD_r. Connect waits briefly for Weltrade's list, writes the pick into the symbol box and logs it; a feed that
  starts before the list loads switches to the pick itself. Previously it showed "live" with no prices.
- Includes 1.42.73 (Report Optimizer) and 1.42.72 (Deriv auto-reconnect).

## v1.42.73 — Report Optimizer: auto-find the best strategy or combination per feed and asset

- New 🏆 Optimizer tab in the Report and an Optimize button on the Report ribbon: one run with every strategy that
  works on the chosen timeframe, then a search of every primary alone, the top primaries × each secondary (signal-only
  and bias ones included) × confirm / exit / both, and pairs of each top primary's best secondaries × all / any.
- Ranked overall, per feed and per asset by a robustness score (mean R / max(sd, 1R) × √trades) with an in-sample /
  out-of-sample split in time ("robust" when the later part still made money); rank by score, expectancy, profit
  factor or net, with a minimum trade count.
- Apply on any row sets the primary, secondaries, combine mode and agreement (and, for an asset row, the feed and
  market) and runs the full report.

## v1.42.72 — Report: Deriv history auto-reconnects

- Report backtests load Deriv history over one shared connection (requests multiplexed by req_id) instead of a new
  socket per window; it reconnects by itself and each request is retried after 1, 2, 4, 8 and 15 s on connection
  failures, drops, timeouts and rate limits. Real Deriv errors (e.g. an invalid symbol) are not retried. Fixes rows of
  "Deriv connection failed" in Data coverage.

## v1.42.71 — Report tab (world-class backtest), Weltrade feed, futures / leverage sizing, Prop order ticket

- New **Report** ribbon tab: pick feeds, markets (top 10, a group or your list), a primary strategy and timeframe,
  period (1M / 3M / 6M / 1Y or calendar), balance and risk. Sizing by fixed $, % of balance, notional, margin with
  leverage (fee, maintenance margin, liquidation) or futures contracts (point value, commission).
- Views: Overview dashboard (animated, clickable cards / charts / tables), Chart (candles with each trade's entry,
  stop, target and exit; open trades and waiting setups dashed), Suggestions (risk, balance, not blowing the account,
  best session / time zone), AI insights (Kumo + analyst), Compare, Breakdown (feed / month / asset / strategy
  drill-down), Risk & Monte Carlo, Robustness, Trades, Data coverage, Saved runs.
- Advanced KPIs: expectancy, profit factor, SQN, Sharpe / Sortino / Calmar, drawdown, p-value and Wilson ranges,
  heat, liquidations, per-venue / per-strategy stats.
- Every Indicators-tab engine is a Report strategy. Primary + one or more secondaries: entry confluence (all / any /
  at least 2 agree within a window), exits on an opposite secondary signal, or both. Top-down MTF (1D -> 5m), Key
  Levels (reject / retest) and AMD Cycle are secondary-only signal sources (never counted as trades).
- Export to PPTX, HTML, DOCX, PDF and Excel.
- **Weltrade** feed: 160 symbols in the category tabs (Forex majors / minors, metals, commodities, crypto, SyntX,
  indices, stocks), live ticks, 1-month+ backfills through a paced, 429-aware queue; wired to the watchlist, scanners,
  data quality, health, network and the Report.
- Prop long / short positions get the order-ticket logic: leverage, amount or % of balance, fee, liquidation price
  and account health.

## v1.42.70 — POI·CISD scan filters (point of total liquidity, Extreme OB, DOL taken); scanners easier to find

- POI·CISD scan "Show" filter (display only, no rescan): point of total liquidity formed (the mitigation high / low swept
  and the extreme since then live — waiting for the CISD, limit waiting or in trade; sorted by distance to it), Extreme
  OB on the structure timeframe still valid (never closed through, leg running; nearest first), DOL taken (after the
  POI mitigation price reached the draw on liquidity — same rule as the chart panel), or any of the three. Rows list
  the PoTL, the Extreme OB with "price inside it / x % away" and "DOL … taken".
- Shared scanner: optional display filter (rowFilter) and sort distance (sortDist) per indicator.
- Ribbon dropdowns now carry the indicator names (POI·CISD, CRT·IRL, AMD Fractal, AMD Cycle instead of Top-down,
  CRT + IRL/ERL, 4 × 15m = 1H, Price cycle); the POI·CISD, CRT·IRL and AMD Fractal settings windows have a
  "🔎 Open the … scanner" button.

## v1.42.69 — AMD Fractal: custom pairing, scanner pairing, longs / shorts / reverse, PO3 display filters

- Custom pairing: any segment and candle timeframe from the candle pickers (e.g. 30m → 2H, 1H → 1D); the window
  checks the candle is a whole number of segments and says which chart timeframe to use.
- AMD Fractal scan: its own Pairing dropdown (same as the indicator, incl. custom, or any preset); the scan timeframe
  follows the pairing's segment size. The shared scanner gained an optional toolbar dropdown for this.
- Entries: Longs (bullish PO3) / Shorts (bearish PO3) switches and Reverse — the opposite side at the same entry, stop
  at the PO3 target (no target: the PO3 stop distance mirrored), target at the PO3 stop; min R:R and bias apply to
  the side traded. A limit at the open now fills on any bar trading through it (works for reversed orders).
- Display: Bullish PO3 / Bearish PO3 / No AMD filters for the candles drawn; Bearish PO3 label in red.

## v1.42.68 — AMD Fractal (4 × 15m = 1H) with entry / exit boxes and a scanner; time-scale stretching

- AMD Fractal (src/indicators/amdFractal.ts, src/ui/amdFractalMount.ts; Indicators & Strategies → 🕯️ AMD Fractal):
  each higher-timeframe candle rebuilt from the chart's closed bars and split into its lower-timeframe segments
  (pairings 15m→1H, 5m→15m, 1H→4H, 4H→1D, 1D→1W). Phase after every bar from ATR tolerances around the HTF open:
  Accumulation → Manipulation ↓/↑ (the sweep of the open) → Distribution ↑/↓; final class Bullish / Bearish PO3 or
  No AMD on the HTF close; stats (PO3 share, segment of the manipulation, extreme held, segment #1 accumulation).
- Chart like the Pack 17 explainer: dashed High / Open / Low, segment boxes #1–#4 (peach / mint), the red price path,
  the manipulation extreme, the class label, and the forming candle projected right of price with its live phase.
- Power-of-3 entries [inferred, all settings]: the first close back through the open after the manipulation (or a
  limit at the open), stop beyond the sweep, target open + k × sweep or the previous candle's high / low, exit at the
  candle close; drawn as entry / exit boxes (signal ▲▼, risk and reward boxes, exit ● with R). Tested to exact prices
  incl. the pack's acceptance hour (O 100 H 103.5 L 98 C 102.6 → A, M↓, D↑, Bullish PO3) and no look-ahead.
  First live sample (SPX-USD-PERP 15m, defaults): 21 trades, 29 % win, −8.6 R — not an edge as configured.
- AMD Fractal scan (shared scanner window): in trade → limit waiting → manipulation waiting for the close back through
  the open → current phase → last trade, with levels and record per asset.
- Chart: drag the time scale to stretch (right) or squeeze (left) the bars, anchored at the right edge, ↔ cursor;
  double-click the time scale resets the bar spacing only.

## v1.42.67 — CRT + IRL/ERL, top-down POI → CISD, their scanners, ERL/IRL versions of 28 indicators

- CRT·IRL (src/indicators/crtIrl.ts, src/ui/crtIrlMount.ts): higher-timeframe CRTs taken only with liquidity context —
  Model 1 at an unmitigated IRL (FVG) with the structure bias (TP1 CRT end, TP2 next ERL); Model 2 after a sweep of
  an ERL swing (target the opposite IRL; conservative single target when that IRL sits inside the CRT). LTF entry on a
  structure shift + FVG, sweep or tight stop (auto: tight only when the sweep stop misses the min R:R), half at TP1 →
  BE. CRTs without context are graded "—" and not traded.
- POI·CISD (src/indicators/poiCisd.ts, src/ui/poiCisdMount.ts): top-down — 4H / 1D break of structure and draw on
  liquidity, Extreme OB and Reclaim block POIs, 1H mitigation (a close through fails a POI), the mitigation high
  confirmed and swept on the chart, change in state of delivery, limit at the CISD FVG, stop above the point of total
  liquidity, target the DOL. Checklist panel; the current leg's levels stay until the DOL is taken.
- Scanners for CRT·IRL and POI·CISD on one shared multi-asset window (src/ui/indicatorScanMount.ts): stage per asset,
  levels, record, auto refresh, alerts on live stage changes, open on the chart.
- ERL/IRL versions (src/indicators/erlIrl.ts, src/ui/erlIrlMount.ts, src/ui/erlIrl/): Indicators & Strategies →
  ERL/IRL ▾. 28 indicators' engines run unchanged through adapters; each signal is graded A+ / A / — against HTF
  liquidity as of its bar; the version takes A / A+ signals with the indicator's own target by default (filter only —
  it beat re-targeting on the first comparison) or re-targets to the opposite liquidity. Both versions simulated with
  the same rules; Compare all table, chart overlay, combined performance panel, alerts. Not covered: VP Scanner (needs
  raw prints), the Setups library (latest-bar detectors, ~19 s replay). Every adapter is tested for valid signals and
  no look-ahead (MSNR now runs over the whole loaded history for this).

## v1.42.66 — AMD Cycle (Power of 3) for the day and each 4H candle

- AMD Cycle (src/indicators/dayCycle.ts, src/ui/dayCycleMount.ts; Indicators & Strategies → 🔄 AMD Cycle): maps
  Accumulation → Manipulation → Distribution → Reversal up to the current candle for the day (A Asia from 18:00 NY,
  M London from the midnight open, D NY AM 07:00–11:00, R NY PM; clock and windows are settings) and for each
  UTC-aligned 4H candle (A = the prior 4H range, M = first hour, D = until minute 180, R = last hour).
- A wick beyond the range that closes back inside sets the bias (low swept → bullish); the first big-bodied candle
  through the midnight / 4H open in the bias direction is the displacement (never also counted as a sweep); then the
  leg and its retrace. Textbook = one reclaimed sweep + displacement; finished cycles scored hit / miss vs their open.
- Chart: phase bands, Asia range, midnight open, 4H opens / separators / prior 4H range, J▲▼ sweeps, D↑↓
  displacements, per-4H tags with ✓ / ✗ against the day bias, expansion targets, a "now" panel and a pill on the live
  candle. Results: bias hit rates (day, 4H, 4H with / against the day bias), recent days and 4H cycles. Alerts:
  DC_PHASE, DC_SWEEP, DC_BIAS, DC_DISPLACEMENT. Non-repainting markers.

## v1.42.65 — Key Levels in the Market

- Key Levels (src/indicators/keyLevels.ts, src/ui/keyLevelsMount.ts; Indicators & Strategies → 🧱 Key Levels):
  price-action support / resistance zones from repeated swing highs / lows (plus higher-timeframe swings, × 4 by
  default), merged within ½ × zone width (0.5 × ATR). Rejects (wick in, close back out), breaks (close through; the
  zone flips role) and retests, each followed to held / failed / faded. Score: swings, held rejects (failed ones
  cost), flips, HTF swings, volume and confluence with PDH/PDL, PWH/PWL, PMH/PML, PDC and the opens (the Marketplace
  Suite's key-level maths); stars capped by the share of the strongest live zone. The strongest 4 above / 4 below
  price are drawn with labels; results table with held rate; KL_REJECT / KL_BREAK / KL_RETEST alerts. Non-repainting
  markers (tested by truncation on a random walk).

## v1.42.64 — Engulfing Bar Play, Sweeps + IFVG, weekly / monthly timeframes, performance panels, indicator audit, full bar replay

- Engulfing Bar Play (Pack 15; src/indicators/engulfingBar*.ts, src/ui/engulfingBar*.ts): the slides' rules (takes out
  the prior high, closes below the prior open, strict engulf and bottom-quarter close on by default; each is a
  setting), 4 quadrants, limit in 0.25–0.5 for the next candle, target the EB low; drawn like the slides; scanner.
- Liquidity Sweeps + Inverse FVGs (Pack 16; src/indicators/sweepsIfvg*.ts, src/ui/sweepsIfvg*.ts): swings, wick-only
  sweeps, FVGs with a volatility filter, inversion after a sweep, trades with SL / TP; optional MSNR filters (off).
- Timeframes: 1W (Monday 00:00 UTC) and 1M (calendar months) with real calendar bucketing; one shared list for every
  timeframe field (src/core/timeframes.ts).
- Performance panels (src/indicators/perfStats.ts, src/ui/perfPanel.ts) on Sniper 50% and every signal indicator,
  each with a hide / show toggle remembered per indicator.
- Indicator audit against the uploaded packs (docs/indicator-audit.md): fixes to Stops Tracker, DRT Predictor, CRT,
  MSNR, Double RSI, Sniper 50%, CDX and ICC, with tests. CRT keeps its original Fibo zone by default; the zone below
  the swept low is also available ("Also the Fibo zone below the swept low", both traded separately).
- Sniper 50%: "Get in" modes (limit, limit-or-market, market on the confirmed high, market on the break of
  structure); the overlay sits on its candles.
- Bar replay replays every indicator, not just the candles: while replay runs `app.fp` is a read-only view of the
  bar store (src/replay/replayCore.ts `replayView`); the app's history loading always uses the real store.

## v1.42.63 — Fix: journal trade form unreadable in the pop-out window

- The trade drawer, dialogs, menus and toasts are attached outside the journal's `.jd` root, so in the detached
  journal window (no app stylesheet) their labels were dark-on-dark, the font serif and the inputs plain white.
  The journal's colours, font and form styles now cover them too (src/ui/journalDashboard.css).

## v1.42.62 — Live Studio, webcam for streaming, TradingView-style bar replay, ICC scanner, workspace fix

- Live Studio (Home / Tools → Studio; src/studio/*, src/ui/studioMount.ts): scenes built from layers — camera (circle,
  mirror, zoom, green screen), main chart / DOM ladder, text, image / logo, live price ticker, lower third (slides in),
  countdown / stopwatch / clock, colour / gradient. Preview / program monitors, Go live with cut / fade / slide /
  zoom / wipe, scene templates, drag / resize with snapping, layer list (show, lock, order, duplicate), inspector.
  Output 1080p / 1440p / 4K / vertical 9:16 / square at 24–60 fps; clean output window for OBS / Streamlabs /
  TikTok LIVE Studio; program recording to MP4 with the mic; PNG snapshot. Full undo / redo (live scene untouched),
  autosave, export / import. Hotkeys: 1–9 preview, Enter go live, Ctrl+Alt+1–9 straight on air (Studio closed too).
- Webcam (Home / Tools → Webcam; src/ui/webcamMount.ts): floating camera overlay (drag, resize, rectangle / rounded /
  circle, border, shadow, opacity, picture controls, green screen, name tag, ON AIR timer), pop-out camera window,
  recording of the TradeMax window or chart + camera with the microphone (MP4 H.264 when available, bitrate scaled to
  resolution), snapshot. Quality 480p → 4K / 8K / Max (camera's best) with a live readout of what the camera
  delivers; studio sound (no voice-call processing), stereo, up to 320 kbps. Settings undo / redo, Reset all, presets.
  Electron: camera / microphone allowed for TradeMax's own page only; window capture limited to TradeMax's window.
- Bar replay (Chart → Bar replay; src/replay/replayCore.ts, src/ui/replayMount.ts): select bar with shaded future,
  Jump to date / first bar / random bar / replay start, play / pause / step back and forward, 0.1×–10× (clock-paced),
  "Update every" whole bar → tick by tick (the bar forms along open → near extreme → far extreme → close with its real
  per-price volume and delta), scrubber, practice trading with position line and P&L, timeframe change keeps the date.
  Shift+→ / Shift+← / Shift+↓.
- ICC scanner (src/indicators/iccScan.ts, src/ui/iccScanMount.ts): scans a symbol list for ICC setups.
- Sniper Demand 50% (src/indicators/sniperDemand*.ts, src/ui/sniperDemand*.ts): demand candle before the impulse,
  Fib 50% entry (+1 pip, +5), SL at the key low, TP at the higher high; chart overlay (🎯 Sniper 50%) and a scanner.
- Webcam reliability: a camera Windows drops (another app, privacy switch, driver reset) reconnects by itself, a
  quality the camera cannot hold steps down 1080p → 720p → 480p, Retry button; microphone level meter on the camera
  and mic status in settings (recordings use that microphone).
- Studio layout: preview and program monitors size themselves to the window (side by side or stacked).
- Fix: Save workspace (and drawing-template names, drawing rename, Print Pro settings) did nothing in the desktop app —
  window.prompt() is not supported in Electron; replaced by an in-app dialog (src/ui/askText.ts).

## v1.42.61 — Built-in web browser (dock / pop out), detachable journal, journal auto-fill

- Browser (Home / Tools → Browser; electron/browser.cjs, browser.html, src/browser/browserUi.ts): Chromium tabs
  (drag, mute, reopen closed), address bar with Google search + history / bookmark suggestions, back / forward /
  reload / home, bookmarks bar + panel, history, downloads, find in page, zoom, print, developer tools, incognito
  windows, context menu, Chrome shortcuts. Opens docked over the chart area; ⧉ Pop out / ⇲ Dock move the same tabs
  between the TradeMax window and their own window without reloading. Tabs: isolated session "persist:tm-browser",
  sandboxed, no preload / IPC, http(s) only; camera / mic / location / notifications refused; plain Chrome UA.
- Journal ⧉ Pop out (journal.html, src/journalWindow.ts): its own window on the same store; the windows refresh each
  other (BroadcastChannel "trademax-journal").
- Journal auto-fill (src/journal/context.ts): new trades start from the open paper position, else the newest Long /
  Short drawing, else the chart (symbol, side, qty, entry / exit, stop, target, times, timeframe, account, point
  value, fees per symbol, last setup) + a chart snapshot; "Start blank", 📷 Chart snapshot; settings toggles.

## v1.42.60 — Full audit: speed, live-trading fixes, credential hardening; Trade journal dashboard

- Speed: market-data redraws capped at ~30 fps (interaction immediate), no every-frame redraw when scrolled back
  (wheel / double-click now invalidate), cached overlay keys (no per-frame bar copies), indicators not rebuilt for
  identical replay / Heikin-Ashi series, icon observer only processes touched buttons, SVG icons cloned from parsed
  templates, 3D depth surface created on first use, PriceGrid.price without toFixed, 16 rarely used windows /
  scanners as separate chunks (main bundle 3.54 → 3.15 MB). Startup main-thread work −28 %, frame cost −57 %.
- Live trading: multi-fill exits after a flat snapshot all booked; consecutive losses per trade, not per fill;
  partial-exit P&L no longer double-counted; a broker-floored entry no longer stays pending; paper fills go to the
  source that opened the paper position; no live entry on top of the source's own open paper position / order;
  position audit lines only on size / price changes; cross pairs without a quote rate are not sized.
- Correctness: SuperTrend flips like TradingView; Harmonics no longer drops patterns using later prices; Renko /
  Range box sizes guarded (no freeze); APA / MSNR numeric settings clamped (a bad swing length crashed every frame).
- Security: NinjaTrader / ATAS bridges refuse browser Origins; Finnhub / Alpaca keys encrypted with the OS keychain
  (plain-text copies migrated + wiped); leftover MT5 startup ini swept at launch; IQFeed login fill with literal
  passwords; ccxt trade paging keeps the boundary millisecond; IV-walls status escaped.
- Trade journal dashboard (src/journal, src/ui/journalDashboard.ts): records trades, P&L calendar, exports.

## v1.42.59 — ICC (Indication · Correction · Continuation)

- Indicators & Strategies → ICC (src/indicators/icc.ts, src/ui/iccMount.ts): the Trades By Sci method as taught in
  "Master ICC Trading: The A-Z Guide" (Taps Trades). 4H + 1H trends must agree; Indication = low → high → higher low →
  close beyond the high (level of interest on the candle body or wick); Correction = close back through the level while
  the higher low holds; the chart timeframe's break of structure after the correction; Continuation entry on the break
  back through the level (no candle close needed) in the London (03:00 NY) or New York (09:30 NY) session only; target
  = the indication extreme with half off at the halfway point; stop below the correction swing (or halfway); no entries
  ±10 min around high-impact USD news (economic calendar); a break that comes past halfway to the target is "missed",
  not chased. Shorts mirror. Chart layer (level, higher low, I / C markers, shift, trade box, R), trend-alignment card,
  alerts on indication / correction / continuation; click again to remove, right-click for settings; Clear chart aware.

## v1.42.58 — Clear chart, clean first launch, toggle-off buttons, remembered overlays

- Clear chart (Indicators & Strategies → CHART, and View → Chart clarity): every indicator, overlay, analysis layer,
  volume profile, VWAP and drawing off — candles only; offers to save the setup as "Before clean" first, Ctrl+Z
  restores drawings.
- Chart-layer registry (src/ui/chartLayers.ts): 30 chart-drawing tools register an on/off API (MSNR, DRT ×3, CDX, CRT,
  APA, Liquidity Map, Double RSI, XRay, Pulse V2, Print Pro, VP Suite, Structure Pro, Pressure flip, Stops Tracker,
  9:00 FVG, Quantum Flow, Kumo AI, MTF levels, setup lines, options walls, scanner plan, calculators, Book patterns,
  Option tactics, 151 Strategies, Alchemy strategies, Alchemist SMC).
- Brand-new install (src/ui/firstRun.ts): starts with candles only. Overlay checkboxes are remembered across restarts
  (trademax.views.v1); new "Prev. value area" checkbox (pVAH / pVAL / pPOC were always drawn).
- Alchemy strategies, Alchemist SMC and 151 Strategies: a second click turns the layer off (Alchemy ⚙ Settings,
  151 right-click for settings). Setup-monitor absorption rings follow "On chart". Ribbon groups can be pinned
  (data-rfit-pin) so Clear chart never folds into "More".

## v1.42.57 — BS Trading, RESEARCH (Global FX vol, HAR vol, 151 Strategies, Factor scan), ALCHEMY (Trading Alchemy strategies, Alchemist SMC)

- Book patterns → BS Trading (src/indicators/bsTrading.ts): Kenneth Lee / Seiden supply & demand — RBD / DBR / RBR /
  DBD zones (proximal / distal), the 10-point odds-enhancer score, limit or confirmation entries, zone-to-zone targets.
- RESEARCH group (src/ui/researchMount.ts):
  - Global FX vol (src/indicators/globalFxVol.ts; Menkhoff, Sarno, Schmeling & Schrimpf): σ^FX across the forex pairs,
    the AR(1) shock (past periods only) and its quartile, rolling volatility betas with quintiles, the beta-sort
    back-test (spot returns as a proxy for excess returns). Calendar months or blocks of N bars.
  - HAR vol (src/indicators/harVol.ts; library pane 'harVol'; Djanga, Cucuringu & Zhang): Garman–Klass realised
    variance, rolling ridge HAR forecast (no look-ahead), expansion / contraction dots against realised vol (proxy for
    implied vol).
  - 151 Strategies (src/indicators/strategies151.ts; Kakushadze & Serur): 1 / 2 / 3 moving averages (stop-loss),
    pivot S/R, Donchian (fade / breakout), IBS, k-NN, HP filter — chart lines, trades, results; Factor scan ranks the
    venue's symbols on momentum 12-1, risk-adjusted momentum, low vol, IBS, gap, MA200 trend, cluster mean reversion.
- ALCHEMY group (src/ui/alchemyMount.ts):
  - Alchemy strategies (src/indicators/tradingAlchemy.ts; Trading Alchemy Strategies Manual): 20 families
    (TrendCatcher*, MA cross / slope / 2-line / 2–3-line pullback, opening-bar breakout, floor pivots, Donchian,
    OVB-OVS, Bollinger, Heikin-Ashi, divergence*, Strong Trend*, %D hook, candle trend, reversal patterns*, stochastic,
    DPO, TSI, RCI; * = approximation of an undefined proprietary indicator) with the manual's order semantics and a
    shared exit layer (stop, breakeven, trail, 2 targets + partial, dynamic range target, end of day, max hold).
  - Alchemist SMC (src/indicators/alchemist.ts; "Smart Money Abay FX — Alchemist"): HTF candle bias + premium /
    discount → HTF MSNR POI → LTF liquidity sweep → shift → entry (RBS retest / FVG CE / 50 % wick / market / raw "high
    risk") → SL in swept → target the opposite liquidity (BSL / SSL / ERL) or fixed R:R; optional ICT kill zones.

## v1.42.56 — Prop long / short position tools (Prop calc engine), Connect label, dropdown headers

- Drawing → Prop long position / Prop short position (src/exec/propPosition.ts): a long / short box sized by the
  Prop calc engine on the Prop calc account (trademax.propCalc.v1) — remaining drawdown ÷ N (daily-limit capped) →
  lots for the asset at the drawn stop (forex / metals / synthetics; no futures logic) → $ at stop and target, the
  plan headline, WIN / LOSS branches, trades left today, wins to the target, warnings. Long / Short unchanged.
- Home → Connect shows just "Connect" (+ status dot); dropdown group headers: black text on the white fill.

## v1.42.55 — Glass redesign, animated brand, monochrome icons, Indicator settings, no ribbon scrolling

- Glass theme (src/ui/glass.css): frosted translucent surfaces with backdrop blur, hairline borders, depth shadows,
  slow aurora backdrop, navy chart default; Windows 11 22H2+ window uses the acrylic material (electron/main.cjs,
  TRADEMAX_NO_GLASS=1 turns it off).
- Animated brand mark: logo tile light sweep + glow, Trade (silver) Max (gold shimmer), POWERED BY PETRONOUS LTD.
- Status badge (top right): ● SYMBOL STATE pill, one short word per state, full detail on hover.
- Monochrome icons (src/ui/icons.ts, src/ui/commandIcons.ts): colour emoji → line SVG icons in the DOM, plain
  symbols in canvas text; ribbon command icons → line icons (greyscale PNG fallback).
- Indicator settings (src/ui/indicatorSettings.ts; Indicators → ⚙ Settings): 106 previously hard-coded values of
  20 tools (DRT ×4, NY ORB, MSNR, Double RSI, Pristine, Elliott, 7 Patterns, Harmonics, GUNNER24, Pressure Flip,
  TM Structure, Stops Tracker ×3, VP callouts, Liquidity map + plan) — searchable, defaults shown, reset per tool.
- Ribbon fit (src/ui/ribbonFit.ts): no horizontal scrolling on any tab; groups that do not fit go to ⋯ More.

## v1.42.54 — Chart: future space right of the live candle, time axis into the future, your time zone

- The time axis, crosshair time and the Signals & Trades log now show YOUR computer's time zone (they used the
  strategy's New York zone); the "UTC+1 ▾" label at the right end of the time axis opens a dropdown (your computer,
  UTC, Lagos, Johannesburg, London, Frankfurt, New York, Chicago, Los Angeles, Dubai, Mumbai, Singapore, Hong Kong,
  Tokyo, Sydney). Sessions (VWAP days, session levels) keep the strategy zone.

- Chart → Time ▾ → Future space (on by default, 20 bars; 5–150): empty bars after the live candle, the time axis
  keeps counting into them (live open + k × timeframe; time-based bars). The chart also drags past the live candle
  into the future (≥ 5 real bars stay on screen); double-click returns to the live edge with the chosen space.
  src/ui/chart.ts (futureBars, lastSlot), src/ui/chartEngineMount.ts (switch + saved setting).

## v1.42.53 — 🔎 Tool scan for Pristine, Elliott options, 7 Patterns, Harmonics and GUNNER24

- OPTION TACTICS → 🔎 Scan and BOOK PATTERNS → 🔎 Scan open one scanner (src/ui/toolScanMount.ts; math
  src/indicators/toolScan.ts): every asset of the chart's market on one timeframe, each tool with its saved
  settings; per tool the newest setup (direction, plan prices, state, mini long / short box); Show = any tool / a
  group / one tool, long / short filter, fresh window; sorted by freshness; 📈 opens the chart with the tool on.

## v1.42.52 — BOOK PATTERNS: 7 Patterns (Floyd), Harmonics, GUNNER24 — three separate tools

- Indicators & Strategies → BOOK PATTERNS (src/ui/bookPatternsMount.ts), one button each:
  - 🕯 7 Patterns (Floyd; src/indicators/sevenPatterns.ts): pin bar, inside bar, 2-bar reversal, failure swing,
    reversed pivot, naked reversal, closing price reversal with the book's entries / stops, confluence ×n, 1 R / 2 R
    boxes [default targets] and per-pattern results.
  - 🦋 Harmonics ("Harmonic Trading"; src/indicators/harmonicBook.ts): AB=CD, Gartley, Bat, Crab, Deep Crab,
    Butterfly, 5-0, Three Drives at ±3 %; PRZ (forming / reached), score, reversal-bar entry, T1 .382 / T2 .618 AD.
  - 📐 GUNNER24 (Altmann; src/indicators/gunner24.ts): Fibonacci-count start, screen-scaled square frozen per setup,
    5 × 5 squares, time lines, 1×1 / 1×2 / 2×1, blue arc + 5 double arcs; arc break / recapture, square-line break,
    1×1 recapture signals; invalid at the start point.
  - Status cards (bottom left), one settings window, alerts.

## v1.42.51 — OPTION TACTICS: Pristine (Velez) and Elliott wave option spreads

- Indicators & Strategies → OPTION TACTICS (src/ui/optionTacticsMount.ts):
  - 🕯 Pristine (Velez, "Options Trading The Pristine Way"; src/indicators/pristineOptions.ts): 3–5 bar run +
    Changing of the Guard / tail at the outer Bollinger band (20, 2) with CCI(5) beyond ±100 → CALLS / PUTS with
    entry / stop / T1 (20 SMA) / T2 (opposite band), grade A / B by the higher-timeframe 20 / 40 SMA trend, and the
    option plan (ATM or 1–2 ITM, expiry ≥ holding + 15 days, out 15 days before expiry).
  - 🌊 Elliott options (Gorman / EWI, "Vertical Spreads"; src/indicators/elliottOptions.ts): ATR-zigzag wave count
    with the hard rules → the wave state (wave 3, wave 5, correction start, wave C) and the book's spread (backspread,
    credit ladder, debit spread, ladder) with strikes as price levels, Fib targets + cluster, the unwind level, the
    2–4 channel and the time projections.
  - Plan card, settings window, alerts. No option chain: premiums are not quoted.

## v1.42.50 — Long / short tool: futures leverage × chips

- Futures leverage chips 1× / 5× / 10× / 25× / 50× / 100× / default in the long / short settings (as in Prop calc):
  margin = contract value ÷ leverage; default = the margin $ per contract. Contracts still come from the stop-loss $.
- The account-based leverage % is gone from the lines; the chips wrap so "default" is never cut off.

## v1.42.49 — Long / short calculator: the lot size from the $ amount, gold by any name

- Sized from the typed stop-loss $ / take-profit $ (calcAmounts), not the account balance; the "% of acct", "× lev"
  and balance warnings are gone from the lines (futures keep leverage %).
- Gold / silver / platinum by any name (XAUUSD, frxXAUUSD, XAU_USD, xyz:GOLD, GOLD …) = 100 / 5 000 / 100 oz per lot;
  "forex" on a non-pair = 1 unit per lot (it was 100 000, so $100 gave 0.01 lots and a cross-pair warning).
- Under the broker's minimum lot the exact size needed is shown with a note, never swapped for the minimum.
- The chart head shows units per lot and $ per 1.00 move; the $ fields lead the calculator settings.

## v1.42.48 — Long / short tool: stop-loss $ and take-profit $ lock (lots / stake / contracts + leverage %)

- sizeCalc calcLock / calcLockLine: with a stop-loss $ and a take-profit $ on the long / short tool, the size comes
  from the amounts (MT5 lots for forex and synthetics, Deriv Multipliers stake, futures contracts) and the lines stay
  locked — drag the stop (or the entry): the size from the stop, the target follows; drag the target: the size from
  the target, the stop follows. Sizes round down to the lot / contract step and the other line is placed from that
  size, so the loss and the profit equal the amounts (spread and futures commission included). Chart line "🔒 SL $ ·
  TP $ → size · −$ / +$ · margin · leverage % (×)"; warnings for the minimum size above the amount, > 2 % of the
  account, margin above the account, a Multipliers stop beyond the stake-wipe point. Settings: 🔒 Stop loss $ /
  🔒 Take profit $ (0 = off). Checked live on XAU/USD 5m. tests/sizeCalc.test.ts (+2).

## v1.42.47 — Double RSI (Pack 13): yellow RSI 14 = direction, red RSI 8 = timing

- src/indicators/doubleRsi.ts + library indicator "Double RSI — Direction + Timing" (pane: yellow RSI 14, red RSI 8,
  dashed 50, the ±3 range band, buy / sell dots) and src/ui/doubleRsiMount.ts (Indicators & Strategies → DOUBLE RSI).
  Direction first: yellow > 50 + band → buys only, < 50 − band → sells only, inside → no trade, held N bars. Entry
  second (not a cross setup): red dips across 50 (≤ 45 / ≥ 55) while yellow holds its side, then the trigger — red
  back through 50 (Cross) or red turning while still beyond 50 (Turn, earlier). One signal per pullback; SL beyond the
  pullback extreme + 0.2 ATR; TP fixed R (2R) / prior swing / RSI exit; optional HTF bias (chart candles resampled,
  closed buckets) and London + New York hours. Price chart: BUY / SELL labels, Buy / Sell Entry, SL, TP dashed lines
  with the risk / reward box and result, status bar (bias + yellow value, red value ↑↓, state, last 50 win % / avg R),
  text / JSON alerts. Wilder RSI = TradingView ta.rsi. Checked live on Deriv XAU/USD 5m. tests/doubleRsi.test.ts (5).

## v1.42.46 — APA: LE / FMD on chart without boxes

- 📍 LE / FMD on chart now draws only the LE level, the FMD and the CHoCH, plus the LE dashboard: no long / short
  boxes, sizing lines or live P/L (at the user's request); the box-sizing settings are removed. The full APA layer
  keeps its position boxes; the drawing tool's long / short size calculator is unchanged.

## v1.42.45 — APA: "LE / FMD on chart" with live-sized long / short boxes

- Ribbon → APA → 📍 LE / FMD on chart: only liquidity engineering on the chart (level, FMD, CHoCH; the Fib,
  structure, OBs and AOLs hidden; the APA engine runs the LE module only), a long / short box for each live LE (entry
  at the level, stop beyond the FMD + buffer, target) with the small-move calculator under it, recomputed every
  candle: RISK (account × risk %) and GOAL side by side in forex lots / Deriv MT5 lots / Deriv Multipliers stake /
  futures contracts (auto from the symbol), and the live P/L of the RISK size once filled. LE dashboard: HTF bias,
  waiting / in trade, newest LE, risk setting, last 20. Click again to hide; APA on chart switches back to the full
  layer; the APA scan is not narrowed. Settings group "LE / FMD on chart — box sizing". Checked live on Deriv R_75 1m.

## v1.42.44 — Size calculator: futures (whole contracts)

- sizeCalc futures market: 37 contract specs (CME / CBOT / NYMEX / COMEX equity index incl. micros, energy, metals,
  FX, treasuries, grains, CME crypto, Eurex DAX / Mini-DAX / Euro Stoxx converted from EUR) found from the symbol
  (ESZ5, MESZ25, NQ1!, /MNQ, @CL); whole contracts — RISK rounds down, GOAL rounds up; round-trip commission per
  contract in both; margin per contract from the user's broker (not hard-coded); 1 contract above the risk → a warning
  to use the micro or a tighter stop. Tool settings: market "Futures", $/point (0 = table), commission, margin.
  tests/sizeCalc.test.ts (+1: ES 2 / 6 contracts, MES 4).

## v1.42.43 — Long / short tool: small-move size calculator (risk and goal side by side)

- src/exec/sizeCalc.ts: how big a position makes a small move pay — RISK mode ("I lose $X at the stop": the
  account × risk %) and GOAL mode ("I want $X at the target") side by side, for forex on MT5 (100 000 units per lot,
  gold 100 oz, silver 5 000 oz, USD/XXX converted, crosses need the quote → USD rate), synthetic indices on Deriv MT5
  (contract 1, min lot 0.001 by default) and Deriv Multipliers (stake × multiplier × % move; the loss stops at the
  stake; the stake-wipe point is shown). Each mode: lots / stake, +profit / −loss, margin or stake, % of the account,
  leverage used, spread cost; warnings for > 2 % / > 10 % of the account, margin above the account, the spread eating
  the move, a stop beyond the stake-wipe point. Chart: three lines under the long / short box; the tool's settings:
  market (auto from the symbol), profit goal, spread, multiplier, leverage, units per lot, quote → USD, show on
  chart. Checked live on Deriv R_75. tests/sizeCalc.test.ts (6).

## v1.42.42 — MSNR scan: QM entry modes (retest / MSS close / both)

- msnrQmEntry (src/indicators/msnr.ts) plays a confirmed QM box forward with an entry mode: retest + rejection (a
  candle touches the QML and closes back with the rejection body), market at the MSS candle close, or both (½ at the
  MSS close + ½ limit at the QML). Same stop (beyond the head + 0.15 ATR) and targets (TP1 / TP2 = 2R / 3.5R of the
  MSS-close entry) for every mode so they compare; states waiting / open / TP2 / stop / missed (ran to TP2 without a
  retest) / invalid; result in R of the mode's own risk. MSNR scan: "QM entry" selector, filter "QM box trade
  (waiting or open)", per-row long / short box, legs filled, average entry, RR, and a per-mode summary. Scanner only
  (the EAs are unchanged). Checked live on Deriv 15m (80 assets: retest 6 open / 37 waiting; MSS close and both
  43 open). tests/msnr.test.ts (+3: runaway, pullback, head taken out).

## v1.42.41 — APA: LE / FMD scan with long / short boxes

- APA scan: 🎣 LE / FMD scan button (ribbon, APA group) opens the scan in liquidity-engineering mode; filters LE
  waiting for the return, price near the level, new (CHoCH in the fresh window), touched → in trade. Rows show the
  level, the thrust's FMD, the CHoCH and how long ago, distance to the level in ATR, the HTF bias. Every row's plan
  has a TradingView-style long / short box to scale (target green, stop red, entry gold; dashed while waiting).
  Chart position boxes are labelled LONG / SHORT with the setup (OB, AOL T1–T3, LE). Checked live on Deriv 3m
  (80 assets: 16 LE waiting, 2 in trade).

## v1.42.40 — APA (renamed from CONF ENTRY): draw your own Fib, areas of liquidity, liquidity engineering, HTF

- Renamed CONF ENTRY → APA everywhere (ribbon, settings window, scan, alerts). ✏️ Draw Fib: click the swing high then
  the low (sell) or the low then the high (buy); points snap to the candle's high / low, Esc cancels; saved per chart
  (feed | symbol | timeframe), "✏️ drawn" on the Fib, ✕ Clear drawn Fib goes back to the auto leg (CeRunOpts.drawn).
- src/indicators/apa.ts, from the user's "APA Strategy & Trading Physiology" PDF: areas of liquidity types 1–3 (same
  colour sweep + engulf / opposite colour sweep + close beyond candle 1 / no sweep; min size × ATR; fresh → tapped →
  consumed at 50 % → invalid on a close beyond the sweep), liquidity engineering (swing level → thrust beyond → back
  inside → CHoCH; entry at the level, stop beyond the FMD), timeframe coordination (the book's cycles 3m→15m, 15m→1H,
  1H→1D, 5m→30m, 30m→4H, 4H→1W or a chosen HTF; setups against the HTF structure are skipped). The OB shift entry
  stays a module; all setups share the tracker (ceTrack: fill, invalidation, expiry, TP1 → BE, TP2, time).
- Chart: AOL boxes (demand green / supply red, 50 % line, state), LE level / FMD / CHoCH, position boxes for every
  module, dashboard with the HTF bias, fresh AOLs and the newest setup; alerts per module. Scan: runs APA with the
  HTF, shows the HTF bias and the nearest fresh AOL; filters "near a fresh AOL" and "LE waiting". Checked live on
  Deriv XAU/USD 3m. tests/apa.test.ts (7). Not built: AOL type 4 (wick overlap), flip entries, FTA trouble areas.

## v1.42.39 — Confirmation Entry (Pack 12): structure → Fib premium / discount → valid OB → entry, + scan

- Indicators & Strategies → CONF ENTRY (src/indicators/confEntry.ts, src/ui/confEntryMount.ts,
  src/ui/confEntryScanMount.ts), from the user's Pack 12 (@vantegemtradinghub "Confirmation Entry" + "3-minute"):
  swing structure (BOS by close, bearish after a lower high + close below the swing low, bullish mirror), auto Fib of
  the current leg (0 / 0.5 / 1 with prices, 0.5 green, optional 0.618 / 0.705 / 0.79; premium / discount shaded; Fib 0
  follows new extremes while an OB waits), VALID order blocks (FVG within 3 candles + BOS within 20 + engulf strict /
  loose + inside premium / discount; failed candidates with the rule), entry at the OB edge or 50 % on the return, stop
  beyond the OB + ATR buffer, TP1 internal swing, TP2 Fib 0 or fixed R, min RR 2; TradingView-style position boxes
  (stop / target with %, amounts from the risk input, risk/reward, result), dashboard, text / JSON alerts, 3-minute
  variant preset. Scan: 1m / 3m / 5m / 15m / 30m / 1H / 4H / 1D — trend, position in the leg, newest valid OB and
  state, plan, the asset's last 20 setups; filters in play / waiting / near the entry / touched / in the zone. Checked
  live on Deriv (3m scan: 80 assets, 18 valid OBs waiting). tests/confEntry.test.ts (6, incl. the spec's acceptance
  numbers: Fib 0.5 = 1.33667, 9 / 34.9 pips = RR 3.88). Not built: LTF confirmation, session filter.

## v1.42.38 — MSNR performance panel (this chart's asset)

- MSNR chart: a performance panel (top left) — every setup on the chart's candles replayed with the trade-box plan and
  exits (SL beyond the wick / the QM head for an MSS entry, TP1 then break-even, TP2, 20-candle time exit), precision
  rules as for the boxes. Rows per level type with trades, A+ score ≥ 4, A+ score ≥ 5, all signals; columns trades,
  win %, profit factor, average R, tier (A / B / C, graded only from 10 trades; smaller rows dimmed). Footer: asset,
  timeframe, candles, open trades, preset; before costs. Hide / show: ✕ on the panel (a "▸ MSNR performance" tab
  brings it back), 📊 Performance in the ribbon's MSNR group, or the settings checkbox. The dashboard moves beside it
  on a short price pane. Checked live on R_75 15m.

## v1.42.37 — MSNR trade boxes (precision, per type, QML MSS entry)

- MSNR chart: a position box for each triggered setup — entry → stop red, entry → TP2 green (TP1 dashed, entry gold),
  from the signal candle until the trade ends (stop / break-even after TP1 / TP2 / 20-candle time exit) or the right
  edge while open; a solid tag "BUY RBS 4/6 · R:R 3.6 · +1.00R break-even" and the SL. Settings → Trade boxes: on / off
  (also a checkbox in the settings top bar), how many (newest / last 5 / every setup on screen), precision (fresh first
  touch + rejection body ≥ 50 %), minimum A+ score (default 4), box per level type (precision defaults: A, V, QML,
  RBS, SBR, CE on; OCL, trendline off), and a box at the QML's MSS candle close (entry at the close, stop beyond the
  head + 0.15 ATR, labelled "QML MSS"). msnrPlan takes a structure stop; msnrMssSignal. Checked live on R_75 15m.

## v1.42.36 — MSNR scan: QM box early stage

- msnrQmEarly (src/indicators/msnr.ts): QM boxes before / right after they appear — forming (high, low, higher high
  or the mirror, head intact, no MSS close yet; distance to the MSS line in ATR) and new (MSS within 10 bars, price not
  back at the QML yet). MSNR scan filters "QM box early stage", "QM box forming", "New QM box" and a QM box column
  (side, stage, head, MSS needed, QML, distances); QML is always detected in the scan. Checked live on Deriv 15m.
  tests/msnr.test.ts (15).

## v1.42.35 — Scanners: 1m, 5m, 15m, 30m everywhere

- Every scanner offers 1m, 5m, 15m and 30m: MSNR (1m / 5m / 30m added; A+ direction 1m→15m, 5m→1H, 30m→4H), CRT
  (CRT candles 5m / 15m added, entries 1m / 30m added; an entry timeframe at or above the CRT candle falls back to the
  highest one below it), DRT × CDX, CDX, DRT, DRT HH/LL, DRT predictor, Liquidity, TM, ROC signals. Reversal scan and
  the setups watchlist already had them. Checked live: MSNR scan on Deriv at 1m.

## v1.42.34 — Flip calculator: auto-trade (Deriv), compounding, break-even, per-trade portion

- Flip calculator → Auto-trade (src/exec/flipAuto.ts, src/ui/flipCalcMount.ts): on a new signal of the selected
  indicator on the newest closed candle it opens leg 0 at market with the plan's stop and exit, adds at each leg price,
  trails the stop (app-enforced: on Deriv each add is its own multiplier contract, the broker stops stay as the
  backstop), exits at the goal / target / time limit; one trade at a time. Order source 'flip': PAPER unless LIVE AUTO
  is armed (Trade → Send orders to: Deriv → ⚡ Go LIVE) and the flip source is allowed in the window; risk limits,
  daily-loss lock and the kill switch apply. Off at every start and when the chart changes market / timeframe. On a
  live Deriv link the size is the stake and the plan's leverage = the Deriv multiplier.
- Compounding: each trade is sized from the running balance (start + the flip's closed P&L; reset button). Break-even:
  the stop moves to the entry at +1R (adjustable, also in the replay record). Use per trade: only 20 % of the balance
  (adjustable) goes into a trade — sizes, margin and its worst loss — the rest is a reserve it never touches.
- Checked on paper live (R_100, 15 s): entry on an MSNR retest signal, one add with the stop trailed, stopped out
  −$4.02 of the $10 part, balance $45.98. tests/flipCalc.test.ts (23).

## v1.42.33 — Flip calculator, MSNR guide rules (A+ score, plan, precision mode), history retries

- Indicators & Strategies → FLIP → 🎯 Flip calculator (src/exec/flipCalc.ts, src/exec/flipSignals.ts,
  src/ui/flipCalcMount.ts): plans a small balance → goal in one move (default $50 → $10,000) by stacking positions on
  the selected indicator's trade — MSNR (default, optional A+ score filter), DRT, DRT predictor, CDX, DRT × CDX, CRT,
  NY 9AM FVG. Every leg's price, lots, trailed stop (previous leg / break-even / unchanged), margin and equity if
  stopped; goal price, move needed, flips in a row. Asset from the chart (contract size, lots, leverage, fees, live
  spread), all editable; own mini chart with draggable entry / stop / exit (manual mode); the same plan replayed on
  every past signal of the chart (costs in) and a bootstrap journey (chance of the goal vs. bust); new-signal alerts.
  Planning only. On JD10 1H: 43 past MSNR signals, none reached the goal; the journey busts 100 %.
- MSNR, from the user's MSNR Levels guide: touch 0.05 ATR; OCL = colour change AND ≥ 1 ATR body (or either);
  adjustable rejection body; signals on / off per type; broken levels grey and dotted for N bars; "now support /
  resistance" at the first retest; ★ strong setup (trendline 3rd touch on another level); RBS / SBR flip on any close;
  the A+ checklist score 0–6 (fresh, HTF direction from 1H / 4H structure, confluence, rejection, QML / first retest,
  room ≥ 2R) on every marker with a minimum-score filter; the guide's plan (SL beyond the wick + 0.15 ATR, TP1 = next
  level or 2R, TP2) drawn for the newest signal; 🎯 Precision mode preset; guide alert events, JSON alerts, CONFLUENCE
  alert. MSNR scan: A+ score, HTF direction, plan columns, score filters. After costs on the holdout the guide's A+
  setup loses on every timeframe, and higher scores lose more.
- Chart history: a failed candle history (busy or unreachable venue) now retries after 5 / 15 / 45 / 120 s instead of
  leaving the chart with only the live bar. Tests: flipCalc (18), historyRetry (3), msnr.

## v1.42.32 — MSNR Levels (Malaysian Support & Resistance, 8 level types) + MSNR scan

- Indicators & Strategies → MSNR (src/indicators/msnr.ts, src/ui/msnrMount.ts, src/ui/msnrScanMount.ts), from the
  user's Pack 11 spec: exact LINES from candle opens / closes, not wicks — Classic A / V (second peak at the first
  peak's bull-close / bear-open body level), QML (high, higher high, close below the low = MSS; QM box), RBS / SBR
  (a close through a swing body level, then the retest), OCL (open = previous close at an impulse start), trendlines
  through body swings (3rd touch, BREAK), CE W 50 % (sweep wick midpoint, chart or projected 1H / 4H). Lifecycle
  fresh → tested → broken (body close through), rejection ▲ BUY / ▼ SELL, confluence ★ (2+ types), dashboard
  (nearest level above / below in ATR, fresh counts), alerts.
- MSNR scan: every asset of the market on 15m / 1H / 4H / 1D — fresh signals, price at a fresh level, confluence near
  price; filters by signal kind and level type.
- After-cost, out-of-sample check (scripts/msnrStudy.ts; 286 market files, newest 30 % held out, stop beyond the
  signal wick, 2R target): all types together lose on every timeframe (5m −2.37R, 15m −0.85R, 1H −0.34R, 4H −0.18R
  per trade); the best single cells are QML on 1H (−0.15R) and V on 4H (+0.04R, 160 trades, not significant).
  tests/msnr.test.ts (10).

## v1.42.31 — CRT scan: confirmation filter

- Signal filter in the CRT scan: all live setups · confirmed CRTs only · new confirmations only (last CRT candle) ·
  confirmed with an entry zone within 1 ATR · unconfirmed only; re-filters the results without a new scan. Rows say
  when the CRT confirmed; the summary counts confirmed and new ones. Checked live on 30 Vest markets.

## v1.42.30 — CRT scan

- Indicators & Strategies → CRT → 🔎 CRT scan (src/ui/crtScanMount.ts): CRT Pro on every asset of the chart's market
  with the user's CRT settings — CRT timeframe 30m / 1H / 4H / 1D, entries on 5m / 15m / 1H (CRT candles from the venue,
  else resampled). Lists live setups (Unconfirmed, Confirmed, Entry hit, TP1 / TP2; All: every asset) with CRL / CRH,
  TP1–TP3, SL, the entry zones still waiting and their distance from price in ATR, and the asset's own TP rates; 📈
  opens the chart with CRT on. Checked live on 30 Deriv markets.

## v1.42.29 — CRT Pro: multi-timeframe Candle Range Theory with 4 entry models

- Indicators & Strategies → CRT (src/indicators/crt.ts, src/ui/crtMount.ts): a clean-room build from the user's Pack 10
  spec of a commercial CRT indicator (no vendor code or name). Three timeframes (default 30m / 1H / 4H, only above the
  chart's): mother candle C1 (CRH / CRL), sweep candle C2 closing back inside = confirmed CRT; the forming candle =
  unconfirmed (shown, never counted); optional quality filter. TP1 = 50 %, TP2 = 90 % (input), TP3 = the opposite end
  of C1; SL beyond the sweep. Entry models on the chart's candles: CRT Fibo zone, iFVG, Demand / Supply, Golden Zone
  (follows the swing, locks on touch); 50 % at TP1 and the stop to break-even, the rest at TP2. HTF candles drawn next
  to price, live status per TF, "% of past CRT setups that reached each TP" (confirmed only, last 100), order results,
  alerts.
- After-cost, out-of-sample check (scripts/crtStudy.ts; app defaults, each market's cost × 1.25, newest 30 % held out):
  every model loses on every pair — all models 5m·30m −1.07R, 5m·1H −0.74R, 15m·1H −0.82R, 1H·4H −0.47R per trade; the
  closest to break-even is Demand on 1H·4H (−0.03R). tests/crt.test.ts (7).

## v1.42.28 — CDX back to the v1.42.24 engine

- Reverts v1.42.27 at the user's request: CDX Channel with the stall / runner exits and no loss filters again (the
  "Original exit" and "Loss filters" settings are gone; saved values for them are ignored). scripts/drtCdxStudy.ts
  stays.

## v1.42.27 — CDX: the original exit and loss filters (the user's updated rebuild script)

- Original exit (default, Tuning → "Original exit"): a trade stays open until its stop or the next entry, no stall /
  runner exits; the stop bar's extreme does not count toward the best; the position box ends 5 bars after the best
  price. Off = the stall / runner exit of v1.42.24.
- Loss filters (new group, default on except ATR) on every entry, rally entries too: with the 100 EMA trend, inside
  the trading hours (07:00–21:00 UTC, editable), optionally ATR 14 above its 100-bar mean. Signals only keeps the raw
  marker; OTE-fill alerts fire only when the filters pass.
- After-cost, out-of-sample check (scripts/drtCdxStudy.ts; 84 markets, newest 30 % held out, realised exits): still
  negative on every timeframe — Signals only 5m −0.92R, 15m −0.42R, 1h −0.07R (t −0.5), 4h −0.42R per trade; OTE
  −1.07 / −0.76 / −0.20 / −0.63R. The DRT × CDX agreement filters do not turn it positive either. tests/cdx.test.ts (23
  with drtCdx).

## v1.42.26 — No more flat runs and jumps on thin markets (bars repaired from the venue's candles)

- Thin markets (Vest FX / stock perps, quiet alts: a few prints an hour) showed long flat runs and jumps: bars were
  rebuilt from prints only while the venue's own candles kept moving. reconcileBars (src/core/footprint.ts): a
  print-less bar takes the venue candle; in a thin market a bar with prints takes its open / close and the wider range
  (prints stay inside); a forming candle gives its open and extremes, not its close. Liquid markets keep their exact
  trade-built bars.
- History (finishBackfill): bars reconciled after the trade replay; a thin market's trade-only bars older than the
  venue's first candle are dropped (Vest 1m: ≈8 h of candles, a day of prints). Live (syncQuietCandles): while the
  recent bars hold print-less slots or no print came for a whole bar, the venue's latest candles repair them every
  20 s; the first print in a candle-filled bar extends it instead of resetting it. Liquid markets never fetch.
- Real Vest data (the app's pipeline): NZD-USD 5m 0 jumps; NZD-USD 1m 850 flat bars / 24 jumps → 6 / 0; EUR-USD 5m and
  BTC 1m 1 → 0 jumps. tests/candleSync.test.ts (6).

## v1.42.25 — DRT × CDX scan: where the DRT Predictor and CDX agree

- Indicators & Strategies → DRT × CDX → 🤝 DRT × CDX scan (src/indicators/drtCdx.ts, src/ui/drtCdxScanMount.ts): every
  asset of the market, both models run on the same closed candles with the user's saved settings, listed only where
  they point the same way. ★★★ both firing (DRT program / OB in the extreme zone + CDX fresh signal / open trade / OTE
  within 1 ATR), ★★ setup + bias (one firing, the other agreeing by DRT range half / CDX trend), ★ bias only.
  Plan = CDX entry / stop with the DRT 50 / 75 / 25 grades and the range extreme as targets; 📈 opens the chart with
  both models drawn.
- Performance panel: the CDX trades whose entry had the DRT Predictor agreeing (DRT read on the bars up to the entry
  only), summed over the scanned assets, next to CDX alone — win rate, AVG RUNNER, trades / wins / losses / voids.
  tests/drtCdx.test.ts (7).

## v1.42.24 — CDX updated to the new rebuild script (CDX Channel, rally entries, stall / runner exits)

- CDX follows the user's updated "CDX V3 Pro (Rebuild)" Pine script: new default engine CDX Channel (9-bar OHLC4
  average vs a 30 / 55 EMA of HLC3 ± ATR 7 band); OTE leg origin = 49-bar low / high, leg end = the signal bar;
  rally catcher (late OTE fills up to 2 bars after the next flip); rally entries at each flip with a 1 × ATR 14 stop
  (OTE mode, optional 100 EMA filter); exits on stop, stall (5 closes against the 3-bar HA average without a new best),
  runner trail from 5R (5 closes beyond the 50 EMA) or the next entry; void = fill candle through its stop (−1R, not
  opened, out of the win rate); performance panel over the whole history, AVG RUNNER = mean R of the wins.
- Hover a CDX LONG / SHORT marker for the confluence checklist (✔ / ✖ of 6), as in the script's tooltip.
- New "Tuning (rebuild only)" settings group; settings move to trademax.cdx.v2 (v1 carried over except the engine).
  Rally-entry alerts. tests/cdx.test.ts (14).

## v1.42.23 — CDX V3 Pro (rebuild) on the chart and as a scanner

- Indicators & Strategies → CDX: a native port of the user's Pine v6 "CDX V3 Pro (Rebuild)" script
  (src/indicators/cdx.ts, src/ui/cdxMount.ts). HA Supertrend / Supertrend / ATR Trail engine on Heikin Ashi or regular
  candles; chop guard, 15:00–18:30 ET block, HTF structure alignment (previous completed HTF bar); entry modes Signals
  only / Signals + Confluences (6 checks) / Signals + OTE; liquidity-pool targets, stop mirroring TP1 capped at
  Max Stop × ATR; position boxes with live R (10 readout styles), Entry / SL / TP1 / TP2 lines, pending OTE lines, risk
  manager size; order blocks (★ / ✔ / ✖), New York / London / Asia boxes; HTF bias dashboard (each timeframe's own
  candles) and performance panel; alerts to the Signals & Trades log. All 83 inputs in the script's 12 groups.
  R and win rate follow the script: R = best excursion ÷ risk, win = best R ≥ Target R even if later stopped.
- CDX scan: the same settings on every asset of the market (5m … 1D): fresh signals / entries, OTE limits within
  1 ATR, open trades with their R and levels; 📈 opens the chart with CDX on. tests/cdx.test.ts.

## v1.42.22 — DRT on the chart's H / L labels

- Indicators & Strategies → DRT → "📍 On chart H / L": DRT on chart, DRT HH/LL and DRT Predictor plot on the chart's
  H / L labels (highest high and lowest low on screen, in time order: H first = a drop → SELL program, L first = a
  rally → BUY program) instead of their own swing range — the DRT fib plan (DRT on chart: its continuation / reversal
  model; HH/LL: continuation, drawn once if both match) and the DRT Predictor fib (zones, consolidation + deviations,
  program, its target). The anchors follow scrolling and zooming; nothing is saved as a drawing. The scans keep their
  own ranges. src/ui/drtAnchor.ts; tests/drtAnchor.test.ts.

## v1.42.21 — Seamless low-timeframe candles, 1000+ bars of history

- No skipped candles: a time slot with no trades is now a flat zero-volume bar at the last close (FootprintAggregator
  fillGapMs, src/feeds/gapPolicy.ts). 24/7 venues (crypto exchanges, Vest, Hyperliquid, Deriv synthetics / crypto)
  fill quiet spells up to 24 h; other markets fill gaps under an hour, so closed sessions (CME break, overnight,
  weekends) stay gaps. Thin markets such as Vest SPCX-USD-PERP no longer show holes.
- No delay: a 250 ms bar clock opens the next candle at the bar boundary (measured ~0.2 s) instead of at the next
  print, and the bar that ended closes on time for the strategy / plugins.
- 1200 bars of history on connect (was 400). OKX and Coinbase page their 300-candle requests; Kraken Futures candles
  and trade history go through the public REST proxy (their API sends an empty CORS header). Vest stays at its API's
  ~500 candles.
- Seconds charts (1s … 30s): built from the venue's 1-second candles where it has them (Bybit, OKX, WhiteBIT —
  1200+ bars on every seconds timeframe), else from trades, extended in the background once the chart is live.
  Venue limits: Binance / Bitget / Coinbase / Kraken / Bitstamp / Phemex 15s-30s depth depends on their trade APIs;
  Hyperliquid has no trade history. Trade-history fetches retry a dropped request (Bitstamp under quick repeats).
- Tests: tests/gapFill.test.ts, tests/secondsHistory.test.ts.

## v1.42.20 — DRT Predictor fib, LONG / SHORT buttons in the Prop calc

- Fib menu → "DRT Predictor — zones, deviations, program" (under the DRT fib): two clicks, leg start → leg end. Draws
  the extreme premium / premium / discount / extreme discount zones, DRH / 87.5 … 12.5 / DRL, the consolidation at the
  leg's origin (found from the chart bars, the Predictor's own search) with its −1…−4 / +1…+4 deviations and ★ when one
  lands on a DRT level, and the program: after a drop SELL the extreme premium, after a rally BUY the extreme discount,
  stop 0.1 ATR beyond the range end, TP 50 DRT (default) / 25-75 DRT / the other end, R:R, and where price is now.
  Price alerts on every level and deviation. drtPredFibPlan in src/drawing/geometry.ts; tests/drtPredFib.test.ts.
- Prop calc: big LONG / SHORT buttons under the mini chart (as in the Trade calc) replace the Direction dropdown.

## v1.42.19 — Mini chart with draggable Entry / SL / TP in the Prop calc and Trade calc

- Both calculators open with a mini chart of the chart's market (src/ui/calcMiniChart.ts) on a picked timeframe
  (Chart / 1m / 5m / 15m / 1h / 4h / 1D, venue history, else built from the chart bars, live last candle). Its candles
  set the ATR stop, so a 4h ATR stop works while the main chart shows 5m.
- Entry, SL and TP lines (every TP in the Trade calc) are draggable and snap to the tick. A drag switches sizing to
  "$ profit at the TP (size follows)": the price moves, the lot size / amount is re-solved so the whole position still
  makes the $ profit target after costs (qtyForProfit in src/exec/propCalc.ts — scale-out shares and a position already
  open included, rounded up to the lot step). A closer TP gives a bigger size; a closer SL gives a smaller loss.
- Warnings when the size is capped (margin / max / cap at balance) and the target cannot be reached, and when the
  loss at the stop exceeds the ÷N budget or the room left. Tests: tests/calcMiniChart.test.ts.

## v1.42.18 — DRT Predictor (Pack 9), ROC Signals + ROC scan

- DRT Predictor (src/indicators/drtPredictor.ts; Ali Khan's lesson, Pack 9): dealing range from the last major swings
  with equal-lows / highs stop-run anchoring; 25 / 50 / 75 DRT (eighths optional); extreme premium / premium /
  discount / extreme discount zones; the initial consolidation and its −1…−n / +1…+n deviations with ★ confluence
  (DRT levels, prior day / week high and low); DRT order blocks with mean threshold, respected / failed, ★ at an FVG's
  CE; FVGs with consequent encroachment; internal $ liquidity, EQH / EQL, BSL / SSL; 9:00 a.m. New York lines and the
  9 AM turn; SELL / BUY programs (extreme zone → OB → MT touched, no body through it → confirmation close). Matches
  the lesson's numbers (1.16688 / 1.16188 → 1.15688 / 1.15188 / 1.14688 = 50 / 25 DRT / DR low). DRT group: "DRT
  Predictor" (chart, layers switchable) and "Predictor scan".
- Backtest (scripts/drtPredictorStudy.ts, 84 markets, newest 30 % unseen, costs × 1.25): programs 4h −0.02R per trade
  (best version +0.06R, not significant), 1h −0.15R, 15m −0.41R, 5m −0.67R; forex loses everywhere, 9 AM filter no
  help. With ROC Signals as a filter (scripts/drtPredictorRocStudy.ts): 4h win rate 44 % → 51 % (fresh ROC 9 zero
  cross) but about breakeven (+0.03R); no combination is a proven edge.
- ROC Signals (library "Rate of Change — Signals"): ROC with zero line, buy / sell zero-cross dots, adaptive (±2σ) or
  fixed overbought / oversold band, bullish / bearish divergence dots on the confirming bar; lengths 9 / 12 / 14 / 25.
  DRT group: "ROC Signals" (adds the pane) and "ROC scan" (every asset: fresh crosses, divergences, overbought /
  oversold, ROC rising / falling; 📈 opens the chart with the pane).

## v1.42.17 — DRT HH/LL: entry named by its chart line, exit on opposite structure, backtest results

- Entry depth is named by the line it sits on: "Entry at the 50DRT", "Shallow: 75DRT for buys · 25DRT for sells",
  "Deep: 25DRT for buys · 75DRT for sells"; the chart's entry line and the scanner show it (e.g. ENTRY BUY (75DRT)).
- Option "Exit on opposite LL / HH" (off by default): a new LL closes an open long at that bar's close (a new HH a
  short); shown as "closed on the new LL / HH".
- Backtest (scripts/drtHhLlStudy.ts, 84 markets 5m–4h, chosen on the older 70 %, judged on the newest 30 %, costs
  × 1.25): app default on 4h with the HTF filter +0.04R per trade (not significant), 1h −0.05R, 15m −0.30R, 5m
  −0.31R; the exit option did not improve it (4h +0.01R). The scanner shows these numbers. Unproven.

## v1.42.16 — DRT HH/LL: a structure dealing range with an HTF filter, on the chart and as a scanner

- New model next to the DRT (drt.ts / drtMount.ts unchanged): src/indicators/drtHhLl.ts. Swings labelled HH / HL /
  LH / LL; a new HH sets a long range from the HL that started the leg to the HH (buy the 25 / 50 / 75DRT pullback,
  stop below the HL, target the HH or ½ range beyond); a new LL the mirror short. Ends on a close back through the
  range start, the opposite structure, 30 bars without a pullback, or price already through it when confirmed.
- Higher timeframe: 4h and / or 1D candles built from the chart's bars (completed only), trend up = HH + HL, down =
  LH + LL; with the filter on, entries only in that direction ("HTF not aligned, no entry" otherwise).
- DRT group: "DRT HH/LL" (chart layer: labels, range, entry / SL / TP, HTF chip) and "HH/LL scan" (every asset of
  the market: in trade → aligned setups → HTF-blocked → recent, with HTF now). Not yet backtested.

## v1.42.15 — Trade calc: $ loss / $ profit planning, open position, broker ticket, size vs balance

- Risk as "$ loss at the stop"; targets by "$ profit" (the TP price is worked out per scale-out share, rounded so it
  pays at least that much).
- "Already open, same side": the risk and a single $ target cover the whole position (the open one + this order).
- Broker ticket: side, lots / units, the amount to stake (order value), SL, TP(s), leverage.
- Order value vs balance: says when the order is N× the balance (leverage: margin set aside, loss at the stop, cost
  of a 1 % gap) and "Cap size at my balance" keeps the order value ≤ the balance.

## v1.42.14 — Prop calc: plan from your $ stop loss and $ take profit

- Size by "$ loss I accept at SL": the whole position loses that much at the stop (fees, spread, slippage incl.).
- Take profit by R, by "$ profit I want" (the TP price is worked out and rounded to the tick so it pays at least that)
  or at a price (shows the R it is worth).
- "Already open (same side)": a position you hold is counted in the $ loss, the $ profit and the TP price — e.g. adding
  to a short moves the TP / SL for the whole position; a "Whole position" row shows its loss at SL / profit at TP.
- Broker ticket box: side, amount (units and ≈ $), TP, SL and leverage to type into the broker (Vest, etc.).
- Warnings when the $ loss is above the ÷N budget or the room left, when the open position alone uses the $ loss, and
  when a TP price is on the wrong side. Math in src/exec/propCalc.ts (cashTargetPrice, existingLossAtStop,
  positionPnlAt).

## v1.42.13 — Vest: full chart history

- Vest charts load Vest's own candle history (GET /v2/klines, the endpoint its web chart uses): ≈500 bars at 1m, 3m,
  5m, 15m, 30m, 1h, 2h, 4h and 1d for every Vest market (GC-PERP 5m: 500 bars ≈ 3½ days, was 28 bars from the last
  1000 trades). The most recent bars are still rebuilt exactly from the last 1000 real trades; candles built from
  trades remain the fallback. Vest serves no older pages, and some markets (EUR, NVDA) report 0 candle volume.

## v1.42.12 — Breakout Prop feed (all 74 markets)

- Breakout Prop (src/feeds/breakout.ts): every market on breakoutprop.com/symbols — 66 crypto pairs plus XYZ100,
  S&P500, GOLD, SILVER, CL, BRENTOIL, NATGAS, COPPER — with Breakout's leverage, max total size and fee in the symbol
  list (tabs Crypto · Commodities · Indices), live price and 24h volume.
- Prices: the Breakout Terminal's feed is private, so each market streams from its Hyperliquid twin (main perp dex for
  crypto, k-prefixed for BONK / FLOKI / PEPE / SHIB; HIP-3 xyz dex for the RWAs, S&P500 = xyz:SP500): real taker
  trades, l2 book and candle history, no login. Close proxies, not Breakout's own quotes.
- Breakout and common names both work: BTCUSD / btc, S&P500 / ES, XYZ100 / NQ, GOLD / XAUUSD, CL / WTI, PEPEUSD.

## v1.42.11 — Vest Markets feed (all markets), all Apex futures, category tabs in the symbol list

- Vest Markets (src/feeds/vest.ts): every Vest perp — US stocks, indices (NQ / ES / YM / RTY), ETFs (QQQ, SPY, IWM,
  SMH, GLD, SLV, GDX, EWY), commodities (GC, CL, SI, NG, PL, HG, BZ), forex and crypto — 64 markets, no login. Live
  trades (taker side) + top-20 book over wss://ws.hz.vestmarkets.com; history = the last 1000 trades (exact recent
  footprints and 1-minute candles; Vest has no candle endpoint). Vest's short names work (NQ → NDX-USD-PERP).
  Undocumented public API, market data only.
- Apex: all 43 Apex futures (indices, micros, currencies, energy, metals, grains, meats, micro crypto) with names,
  CME ticks and point values (EMD, 6N, M6A, LE, GF, HE ticks; 23 point values added). Data still comes through the
  NinjaTrader bridge from your own Apex (Rithmic / Tradovate) connection.
- Symbol list: category tabs when a venue tags its markets (Vest: Stocks · Forex · Crypto · Commodities · Indices ·
  ETFs; Apex: Indices · Micros · Currencies · Energy · Metals · Grains · Meats · Crypto) and each market's name.

## v1.42.10 — Prop calc: leverage, trading power, % sizing, fail price, account health, live recalculation

- Order section: leverage (1× / 5× / 10× / 25× / 50× / 100× or typed; empty = the asset default), size by the ÷N risk,
  an order value in $ or a % of the trading power (balance × leverage; 25 / 50 / 75 / 100 % buttons) — with a warning
  when that size risks more than the ÷N budget or the room left; estimated slippage (ticks / side), fee % per side.
- Results: trading power, order value · margin · leverage of the balance, slippage $, fee $, fail price (where the
  trade takes the account to the max-loss floor, costs and open P&L incl.) and margin liquidation — long and short.
- Account health: 5-segment bar and %, account value, leverage used, unrealized P&L, room to the floor; "Open paper
  trade" tracks the sized trade live, "Close & log" books its P&L into the trade log (src/exec/propCalc.ts
  failPrices / liquidationPrices / openPnl / accountHealth).
- Recalculates while typing (results side; the field keeps the caret). A daily loss limit alone is used as the
  drawdown. New account size moves balance / peak when nothing is logged. New installs default to an ATR stop.

## v1.42.9 — NY 9AM FVG scalp (Casper SMC 1-minute strategy) on the chart and as a scanner

- Rules (src/indicators/nyOrbFvg.ts, no look-ahead): the 9:00–9:05 New York candle's high / low; a break that leaves a
  fair value gap fully outside the range; bounce rule (default) — tap of the FVG, then an engulfing candle, entry at
  its close, stop beyond it; or basic — entry at the FVG candle's close, stop at the first close outside the range.
  2R target, one trade a day, entries 9:05–11:00, flat at 16:00 NY.
- Chart layer: range box and lines, FVG, ENTRY / SL / TP, state chip (waiting, FVG waiting for tap + engulfing,
  IN TRADE, hit TP / SL with R, no trade; before 9:00 the time to the next range).
- Scanner: every asset of the market on 1-minute bars, in trade → FVG waiting → done today; 📈 opens it on 1m.
- Tested (scripts/casperStudy.ts, 120 days 1m BTC / ETH / SOL / PAXG): bounce rule +0.16R before costs (gold +0.35R),
  basic −0.08R; crypto fees on 1-minute stops turn it negative — paper / low-cost markets only.

## v1.42.8 — Prop calc: firm rules in %, lot size with spread, SL / TP, dynamic plan

- Prop firm rules in $ or in % of the account (max loss, daily loss, profit target), with the $ amounts shown.
- Lot size for the chart's asset — forex lots, metal / index CFDs, futures, crypto, stocks (the Trade calculator's
  sizing, src/exec/tradeCalc.ts; asset type auto or chosen): BUY / SELL, entry following the price, stop in points /
  pips / ticks / price / ATR, spread live from the order book or typed, commission per lot. Shows lots, SL and TP
  prices, cash at risk incl. spread and commission, profit at TP and the R:R after costs, pip value and margin.
- Dynamic plan (src/exec/propCalc.ts propPlan), recomputed after every trade: trade / done for today / take a break
  (3 losses in a row) / defensive (< 25 % room) / target reached — stop / breached; the WIN and LOSS branches (balance,
  room, next risk), trades left today, wins to the target. "Log WIN / LOSS" buttons; today's P&L from the log.
- Trade calc: the asset-type detection is shared (instrumentKindFor).

## v1.42.7 — Prop firm calc: drawdown ÷ 7

- 🏦 Prop calc (Trade → Trade manager (paper), and Indicators → Trade manager; src/exec/propCalc.ts,
  src/ui/propCalcMount.ts): risk on the next trade = remaining drawdown ÷ 7 (divisor 3–15), recalculated before every
  trade. Account presets 25k / 50k / 100k / 150k, trailing intraday / end-of-day / static drawdown with the trailing
  lock, balance from the trade log or typed in, optional daily loss limit (budget = daily room ÷ 2).
- Sizing from the chart's instrument (futures point value / tick, commission), stop in points / ticks / price / ATR ×
  k: contracts, actual risk, target at R, the next risk if this trade loses, straight losses until the budget is below
  one contract; warnings (below 1 contract with the micro suggestion, < 25 % room, daily limit, breached).
- Cash-stack bar, straight-loss ladder, trade log with CSV export, and a Monte-Carlo of ÷N vs a fixed $ risk on the
  same sequences. Matches the lesson: $2,000 → $285.71; after a loss $1,714.29 → $244.90; MNQ 18-pt stop, $245 → 6.
  Sizing only — it does not create an edge, and nothing is traded.

## v1.42.6 — DRT fib: entry zone, SL / TP, model and 4h + 1D check

- DRT fib (Drawing → Fib & Gann): a trade plan on the drawing (src/drawing/geometry.ts drtFibPlan). Direction from how
  it was drawn (first click = where the leg started, second = where it ended); Settings → DRT model:
  - Continuation (default, tested best on 4h): after a drop SELL — zone 50–75DRT, entry 75DRT; after a rally BUY —
    zone 25–50DRT, entry 25DRT.
  - Reversal: the opposite side (after a drop BUY the 25DRT, after a rally SELL the 75DRT).
  - Shaded entry zone, ENTRY line, SL at the far end, TP at the other end, R:R (3.0); an alert level on the entry.
- 4h + 1D check: the chart's bars grouped into 4h and daily candles, direction of the last close through a swing
  (completed candles only) — "4h ↓ ✓ · 1D ↓ ✓ — aligned", or "against the higher timeframe: skip / wait" with the
  entry zone faded.
- The FVG / order-block boxes added in 1.42.5 are removed from the DRT fib.

## v1.42.5 — DRT fib drawing tool

- Drawing → Fib & Gann → "DRT — dealing range 25 / 50 / 75 % (DRH → DRL)" (under OTE): two clicks on the range's
  ends (either order). DRH / 75DRT / 50DRT / 25DRT / DRL with prices in the lesson's colours, premium half shaded red,
  discount half green, and price alerts on every level.
- Inside the drawn range it marks the fair value gaps (filled boxes, FVG+ / FVG−) and order blocks (dashed boxes, the
  last opposite candle before the gap's displacement, OB+ / OB−) with their price range; a filled FVG or a broken OB
  (a close through it) stops at that bar and is faded (src/drawing/geometry.ts rangeFvgOb).

## v1.42.4 — DRT on the chart, DRT scanner

- Indicators & Strategies → DRT (src/ui/drtMount.ts):
  - 📐 DRT on chart: the newest dealing range of the chart's closed bars — box from the leg's origin (premium red,
    discount green), DRH / 75DRT / 50DRT / 25DRT / DRL with prices, the raid / FVG rebalance / sweep marker, ENTRY /
    SL / TP from the confirmation, and the state (SETUP waiting, IN TRADE, hit TP / SL N bars ago, or the last range
    dimmed). No repainting.
  - 🔎 DRT scan: the same engine on every asset of the chart's market (timeframe, continuation 75 / 50 / 25DRT or
    reversal Entry 1 / Entry 2 / CID close, optional HTF bias): in trade, setups waiting, recent results with entry,
    SL, TP, R:R and the tested result for the timeframe; 📈 opens the chart with DRT drawn. Defaults: 4h continuation
    75DRT (the best tested version).
- Engine: each range records where its leg starts; drtStatus() gives the newest state for the chart and the scanner.

## v1.42.3 — DRT model (Dealing Range Theory, Ali Khan)

- Strategies → SMC / ICT → "DRT model (Ali Khan)" (src/indicators/drt.ts), built from the Market Maker Trading
  lessons ("The DRT Model" and "DRT Foundation"), two profiles:
  - Reversal (Type 2, 5 steps): range from relative equal highs/lows → raid on an old swing or rebalance into an FVG →
    optional SMT vs the correlated market → a candle closes through the 25DRT / 75DRT → limit at the 25DRT or 50DRT
    (or at that close); stop beyond the raid extreme, target the equal highs/lows.
  - Continuation (Type 1): the origin sweeps the previous swing, then a close through the opposite swing; limit at the
    25 / 50 / 75DRT retrace in the leg's direction, target the leg end (or half a range beyond).
  - Options: raided swing strength (major swings), HTF bias (bars × N), equal-high tolerance, entry expiry. Each signal
    lists the steps it met and the tested result for its timeframe. No look-ahead (tested on every prefix).
- Tested honestly (scripts/drtStudy.ts, 286 markets, chosen on older 70 %, judged on newest 30 %, costs × 1.25):
  5m – 1h lose after costs for every lesson setting and concept (about zero before costs). 4h: continuation 75DRT
  +0.12R over 476 trades (best tuned version +0.12R, both halves positive, grade A); reversal Entry 1 with equal highs
  +0.09R over 306. The equal-highs rule improved every timeframe; SMT, rebalance and major swings made little or
  inconsistent difference. Graded UNPROVEN in the signal text — paper trade only.

## v1.42.2 — MT5: symbols the terminal does not have

- A symbol the connected MT5 terminal / account does not offer (e.g. ETHUSD remembered from an Exness terminal, now
  on MetaQuotes-Demo) no longer stops the feed with "unknown symbol": it switches to the EA's chart symbol and says
  so; the symbol list refreshes from the connected terminal. Symbols outside Market Watch are still tried first.
- MT5 account login: asks before starting without a password (MT5 then shows its own login window).

## v1.42.1 — MT5 backfill fix, MT5 account login

- MT5 backfill: history is now candles at the chart's own timeframe first (≈ 1,500 chart bars from the data API),
  then up to 2 h of ticks with a 60 s allowance. Ticks are optional: a symbol whose tick history is still
  downloading backfills with candles only and says so. Before, a 4 h tick request (e.g. XAUUSD on a symbol that is
  not on an MT5 chart) could time out after 25 s and leave the chart with live ticks only.
- The EA's own chart symbol (v3 EA) also gets the deeper chart-timeframe history; the EA's 2-day M1 history is kept
  as the fallback. Other symbols announce themselves first, so live prints are parked and merged after the history.
- Log in to an MT5 account (Tools → Bridges → MetaTrader 5 → Log in to MT5 account…): TradeMax starts the official
  terminal with its documented startup file (login / server / password, TradeMaxBridge attached on your symbol and
  timeframe). Password optional; kept only on request, encrypted with the OS keychain; the startup file is deleted
  after 20 s. Order commands stay off unless ticked.

## v1.42.0 — MT5 data API, Stops Tracker

- MetaTrader 5 data API (bridge EA v3, read-only, works with order commands off):
  - `symbols` (your Market Watch), `rates` (candles for any symbol / MT5 timeframe / range), `ticks` (tick history),
    `subscribe` (live ticks + depth of extra symbols, tagged with their symbol; lapses after 90 s without a refresh).
  - Feed → MetaTrader 5 bridge: the symbol picker lists your Market Watch; any symbol other than the EA's chart
    symbol loads 2 days of M1 candles + 4 h of ticks through the API and streams live (view only — the EA still
    trades only its chart symbol). Scanners / MTF / Kumo read MT5 candles for any symbol.
  - The MT5 feed no longer runs a second candle backfill on connect. Older (v2) EAs keep working; reinstall + compile
    the EA (Tools → Bridges → MT5) for the data API. EA compiles with 0 errors / 0 warnings.
- Stops Tracker (Flow & structure, or Indicators → search "stops"):
  - MBO mode: Databento `mbo` files (DBN uncompressed, CSV, JSON) replayed through the live path; a stop = an
    aggressor that never rested, chained in the same matching event at / through the previous trade (an exchange
    stop flag wins). Out-of-order packets reordered by sequence number.
  - EST mode on every feed: ≥ 15 same-side prints in 300 ms over ≥ 3 levels breaking a swing / prior-day high or low.
  - Runs (window from the first trade, range, volume / stops / multi-level filters, one alert per run); decaying
    pink / teal stop-pressure sub-chart (exponential half-life, sum, reset, sliding, same-side sum; contracts or
    stops; symmetric) with crosshair labels; spike / triangle / bubble markers, tooltip, run line; stop pools.
  - Stop-hunt reversal signal (off by default): UNPROVEN on 1m / 5m / 15m out of sample after costs
    (scripts/stopsTrackerStudy.ts: 5m −0.61 R over 141 test trades, 15m −0.35 R over 42). EST runs on BTC / ETH / SOL:
    5 minutes later price continued or reversed about equally often.
  - A stop run shows that stop orders were triggered, not whether they were entries or exits.

## v1.41.0 — Steady chart, no freeze on second candles, 16 TradingView-style drawing tools

- Chart no longer shakes:
  - Pixel-exact panning (drag follows the mouse; whole bars go to the offset, the remainder shifts the bars).
  - Steady auto-scale: the range in use is kept while the visible bars fit comfortably, shrinks by easing, and a new
    high / low expands it in one padded step (no visible bar is ever cut off).
  - Constant right margin at the live edge and scrolled back; it grows at once and shrinks only after ~1 s.
  - Label board keeps the labels already on screen when labels compete for room (no flicker).
- 1-second candles no longer freeze the app: TM Quantum Flow recomputed its whole history on every bar close (every
  trade at 1 s, ~18 s of CPU while loading R_100). It now recomputes at most every 0.75 s and never during a history
  replay; R_100 1s goes live with 3,000 bars in < 12 s.
- Drawing tools: Trend angle, Info line, Pitchfan; Fib wedge, Fib spiral, Trend-based fib time; Cypher, Three drives,
  Elliott triangle (ABCDE), Elliott double combo (WXY), Elliott triple combo (WXYXZ); Forecast (✓ reached / ✗ missed),
  Bars pattern (copy bars); Curve, Double curve; Signpost, Comment, Price note (tests/drawingNewTools.test.ts).

## v1.40.1 — TM Structure scanner

- Indicators & Strategies → Structure (Flow & structure) → **🔎 TM Structure scanner**: TM Structure Pro on every asset
  of the feed (candle history, every feed incl. Deriv) with the version tested for the scanned timeframe. SETUP (signal
  on the last closed candle), ACTIVE (latest signal still open, ≤ 24 candles, TP hits shown), WATCH (ribbon set and
  price within 0.5 ATR of the swing whose close-through would fire a signal), with entry, SL, TP1–TP3, reasons,
  recent ◆ diamonds, the asset's own record and the grade. 📈 opens the chart with TM Structure Pro on and a plan chip.

## v1.40.0 — TM Structure Pro (Flow & structure)

- Indicators & Strategies → Structure (Flow & structure) → **🧭 TM Structure Pro**: TM Trend MA (Kaufman adaptive),
  blue / red trend ribbon, BOS / CHoCH on closes (optional HH / HL / LH / LL), reversal bands (± 1.5 / 2.5 ATR) with
  ◆ diamonds (outer band pierced, closed back inside, RSI stretched), BUY / SELL on a structure break that agrees
  with the ribbon, with SL beyond the last swing and TP1–TP3 (Traditional 1 / 2 / 3R, Minimal 0.75 / 1.25 / 2R,
  Hybrid 1 / 2R + trail on the MA; break-even after TP1). Latest signal drawn in full, past ones tagged with their
  R; legend with state and grade; ⚙ settings; alerts on new signals. Original TradeMax design
  (src/indicators/tmStructurePro.ts, causal, tests/tmStructurePro.test.ts).
- Tested (scripts/tmStructureStudy.ts, 286 markets, 36 versions, per timeframe, chosen on older data, judged on
  unseen data after costs): ≈ 0 R before costs on every timeframe and negative after (5m −0.46, 15m −0.19,
  1h −0.05 with 57 % wins, 4h −0.08 R). Graded UNPROVEN; by default it uses the version tested for the chart's
  timeframe.
- Kumo check (scripts/tmStructureKumoStudy.ts, Kumo-style in-context forecast on the same four-panel inputs): the
  direction call was right 50–54 % (chance 50 %) and the filter chosen on training data did not improve unseen
  results on any timeframe — no Kumo filter added.

## v1.39.1 — Scanner rows open with their indicators and the plan drawn

- 📈 on a TM Confluence / TM VP Suite scanner row switches that scanner's indicators on (TM XRay + TM Pulse V2 +
  TM Print Pro / TM VP Suite) and draws the plan on the chart while that market is shown: entry (gold), stop (red),
  target (green) with axis prices, risk / reward boxes from the setup candle, an arrow on the setup candle, the TM
  XRay zone or value-area level behind it, a headline with the grade, and a chip with × to remove it. WATCH rows
  draw their zone / level only.

## v1.39.0 — TM Confluence scanner and TM VP Suite scanner

- Indicators & Strategies → Institutional ▾ → **🎯 TM Confluence scanner**: TM XRay (active pressure zone = location) +
  TM Pulse V2 (high-volume node, POC slope = context) + TM Print Pro (rejection / break candle with volume, delta
  agreement on real trades = trigger) on every asset of the feed with volume. SETUP / ACTIVE / WATCH with entry, stop,
  target, R:R, reasons, the asset's own record and the tested grade. Rule in src/indicators/tmConfluence.ts.
- **🫧 TM VP Suite scanner**: real recent trades per crypto asset → exact footprint bars, 50 ms aggressive orders,
  99.9th-percentile bubbles, prior-day / developing value area, Pattern Callouts + EMA16-slope trend filter
  (src/indicators/vpScanner.ts). Ticks-only feeds (Deriv, OANDA) are refused with the reason.
- Tested honestly (choose on older data, judge on unseen data, costs included):
  - TM Confluence (scripts/tmConfluenceStudy.ts, 113 markets with volume, 64 versions, per timeframe): before costs
    positive on unseen 5m / 15m / 1h (+0.18 / +0.34 / +0.25 R) but negative after costs (15m −0.16 R over 83 trades,
    1h −0.02 R over 46); the 4h version (+0.33 R in training) failed out of sample (−0.11 R). Graded UNPROVEN.
  - TM VP Suite (scripts/vpScannerStudy.ts, BTC / ETH / SOL, 31 days, 48 versions): unseen −0.01 R over 60 trades,
    +0.16 R before costs. Graded B.
  - Grades shown on every row: A+ / A / B / UNPROVEN. No rule is presented as a proven edge.

## v1.38.2 — Audit fixes, TradeMax names and colours, setup expiry shown

- Audit (ECC reviewers + REA on the shipped build). Fixed:
  - Liquidity engine: a candle whose sweeps arrived as the event log was trimmed lost them (study + behaviour). The
    plan study was re-run: overall −0.10 R (550 trades), synthetics +0.85 R (160 trades, t 2.7).
  - Plan simulator: a candle gapping through both the limit and the stop booked +1 R (or NaN); now no trade.
  - Live orders never fail silently: a flatten / stop or target move / cancel / entry that is refused or cannot reach
    the bridge raises an alert + audit entry; flatten keeps the working-order state until it is actually sent.
  - Chart windows: live limits, the daily-loss lock and the audit log are shared by all windows (the lock is re-read
    before arming); TradingView alerts go to the main window only; a window cannot write to / close another
    window's vendor connection or stop another window's CCXT feed.
  - UI: stale "Last setup" after a symbol switch, TM VP Suite canvas listeners removed on destroy, bar countdown no
    longer overlaps the time axis.
- Liquidity Map: the armed level is drawn across its 30-candle window ("expires in N candles", with the clock time on
  the card); a ✕ / ✓ and a "Last setup … → EXPIRED / CANCELLED / WON / LOST at HH:MM — reason" line show when and why
  each setup ended. Tested alternatives (60 / 90 candles, no expiry, reclaim entry) were all worse out of sample.
- TradeMax names and colours: TM Kumo AI, TM Print Pro, TM Pulse V2, TM XRay, TM VP Suite, TM Best Orderflow,
  TM Quantum Flow, TM Creamer; their panels, dialogs and labels in the TradeMax gold / red on dark. Data colours and
  saved settings unchanged.
- Docs: Master User Guide 1.38 (1.1, 3.2, 3.3, 11.8, 16.2), Indicators & Strategies Guide Part 1B (everything since
  1.21), Feeds × Indicators Playbook updated.

## v1.38.1 — Bar countdown on the price axis

- The bar-close countdown (View → Chart display → Bar countdown) now shows on the price axis right under the blue
  last-price tag, for the chart's timeframe (mm:ss, h:mm:ss on hourly and daily bars). It was drawn under the axis
  before and never visible. Live feeds count on the wall clock; replays and the synthetic demo on the feed's own clock.

## v1.38.0 — Multi-chart: 6 / 8 / 9 grids and chart windows on any monitor

- Layout grids of 6 (3×2), 8 (4×2) and 9 (3×3) charts; each pane keeps its own link, feed, symbol and timeframe.
- Layout → **New window** and a pane's **⧉** open a full TradeMax window: its own feed, indicators, scanners and
  strategies. Drag it to any monitor; it reopens where it was (only on a connected display) and closes with the main
  window or on sign-out (up to 16).
- Each chart window keeps its own settings (scoped per window, starting from the main window's).
- Feed data from CCXT and vendor connections goes to the window that opened them; a reloaded or closed window stops
  only its own feeds.
- VP Suite: on ticks-only feeds (Deriv, OANDA, tick volume) Big Trades and the pattern callouts switch off and say why.
- Master User Guide 1.37: VP Suite (14.8–14.14) and Kumo AI on the four panels (15.2).

## v1.37.0 — Orderflow VP Suite + Pattern Callouts + Best Orderflow settings

- VP Suite (Indicators → Order-flow suite): Deep ×2 bar view (delta profile + bid × ask boxes, per-bar POC / value
  area / single prints / ratio / volume clusters / pullback / stats), OF-VP neon per-bar profiles, OF-B/A boxes; Big
  Trades bubbles (aggressive orders = same-side prints ≤ 50 ms apart; manual or automatic filter; z-score size and
  opacity; hover tooltip); D-VP / D-DP / D-VL / W-VP / W-DP / composite profiles (two-row 70 % value area, POC / VAH /
  VAL lines and axis pills); Deep Stats table (V / ΔV / Δ%) or delta-coloured volume bars; `%V ΣV ΔV` header.
- Pattern callouts on closed bars only (no repainting), with evidence on hover, drag / dismiss and alerts (sound,
  desktop, webhook JSON): prior-day VAH / VAL / POC, Absorption, Trapped buyers / sellers, Exhaustion (deltas boxed),
  Buyers / Sellers take control, Entry with stop / target / R:R.
- Tested on 30 days of real Binance taker trades (BTC / ETH / SOL, 0.08 % round-trip costs, scripts/vpCalloutStudy.ts
  and vpCalloutVariants.ts): as specified (5m) the Entry lost −0.33 R a trade; the best of 16 fixed variants chosen on
  the first half (15m, orders ≥ 99.9th pct, full confluence) made −0.07 R on the untouched second half (positive before
  costs). Detection defaults to that variant; the Entry is graded "unproven — paper trade only" and every callout
  shows its pattern's measured hit rate.
- Settings dialog from one typed schema (sanitised): left nav, Indicator Template ("Best Orderflow" as read off the
  reference dialogs + "any market"; save your own), Protected, Apply / Save; kept per symbol and timeframe.

## v1.36.2 — Kumo AI on NVIDIA kumo-relational, four panels only

- Kumo AI asks NVIDIA's kumo-relational model (structured-data predictions) instead of a chat model. The request holds
  ~200 past candles of this market with the four panels' readings and whether price then reached ±1 / 2 / 3 ATR within
  24 candles, then the same readings for now; each probability is shown next to its base rate.
- Columns come only from 💧 Liquidity Map (pools, sweeps, draw chance), 🔎 Liquidity scan (state: taken / at pool /
  between), Top-down MTF (trend on 1×, 3×, 12×, 48× the timeframe, alignment, RSI, EMA20 distance) and ⚛ Quantum Flow
  (candle forecast; tape readings once ≥ 20 past candles have them, blank otherwise). All causal.
- Card shows "Read from:" with each panel's coverage; the model picker is removed.

## v1.36.1 — Kumo AI reads only four panels

- Kumo AI's forecast and reasons come only from 💧 Liquidity Map, 🔎 Liquidity scan (WAIT / WATCH / PLAN),
  ⚛ Quantum Flow and Top-down MTF; raw candles and delta are no longer sent (price and ATR only size the levels).
- Quantum Flow is new to Kumo: both next-bar models with their live hit rates, VPIN, Kyle λ, book and flow readings.
  Direction from Q-Prob only when its live hit rate is ≥ 55 % (Quantum Flow measures move size, not direction).
- The model must name the panel behind each reason; a panel without data is reported as "not available".
- Forecast card shows "Read from:" with the panels that had data. The Kumo relational engine option is removed.

## v1.36.0 — XRay for every asset: precise, distinct pressure levels

- Bins and break distance scale with the market (default auto: ATR(14) / 8 bins, break = one bin) instead of a fixed
  10 ticks ($1 bins on BTC scattered volume over thousands of bins). Saved 1.35 settings move to auto once.
- Break rule: a zone breaks only when a close goes beyond its far edge (closes inside it never break it).
- Runs of heavy bins split at their volume peaks (one zone per peak, grown over neighbours ≥ half its volume) instead
  of merging into one wide band; zones ranked by their densest bin and kept ≥ max(2 bins, ATR / 2) apart.
- Broken zones shown dimmed by default, after the active ones; legend "N zones (k broken, dimmed)".
- Callout notes zones built mostly from candle history ("% from candle history (estimate)").
- Master User Guide 1.36 (section 14.6).

## v1.35.4 — XRay says why it draws nothing

- XRay legend shows the zone count ("6 zones · 2 broken hidden"); when every zone that reached the Filter was broken
  it reads "0 active · N broken — show" (click: Show broken zones on), and "no zones — lower the Filter" when no bin
  reaches it. Before, a high Filter (0.95–0.99) on a ranging market silently drew nothing.
- The strongest active zones are now kept after removing broken ones (Max zones counts only what is drawn).

## v1.35.3 — Print Pro floats, in the app colours

- Print Pro card in the app colours (amber accent, warm panels); drag it by its header anywhere on the chart (position
  kept; click collapses, double-click docks it back bottom-left).
- The loupe panel floats beside the Loupe Frame (below, or above when there is no room) instead of a strip reserved
  under the chart, and shows only while it is in use: pointer on the frame or the panel, a drag / resize / draw / zoom,
  then hides ~1.5 s later.
- README screenshots (docs/images); Master User Guide 1.35.3 (section 14.2).

## v1.35.2 — Full audit: order safety, desktop process, feeds, maths, UI

- LIVE order safety: a closing exit clears the open P&L (the daily-loss limit no longer counts a closed trade twice);
  stops can only be tightened, never past the approved stop or to the wrong side of the market; unfilled algo children
  count toward max position; a partly filled limit entry can be cancelled; Flatten reaches the bridge after a disarm;
  R multiples use the original stop; zero-qty / non-finite fills are ignored.
- Desktop process: MT5 bridge hello can no longer throw in main (strict token check), unpaired connections time out
  after 5 s (max 8 pending); dtc-publish guarded, malformed book levels dropped, process-level error logging; recording
  flushed before quit; MT5 port override dev-only; public REST refuses redirects; calendar fetch timeout; TradingView
  passphrase session-only without OS encryption (legacy plaintext secrets re-sealed).
- Feeds: no duplicate socket on stop → start during prepare(); ReconnectingSocket start is idempotent and drops frames
  after stop, retries a failed constructor; half-row price bucketing consistent; Deriv same-second quotes kept;
  headerless replay CSVs and zone-less timestamps (UTC); aggregate book throttles on local receive time; Bitget
  same-ms order; MT5 hello listener registered once; vendor feeds and history requests hardened.
- Maths: Reversal Entry + Exit books a same-candle fill + stop as −1 R (was dropped); maxDrawdown safe on long series;
  halfLife / correlation / OLS / z-score handle λ ≤ −1 and non-finite values; late prints don't overwrite a bar close.
- UI: sandbox rejects comment-hidden dynamic import(); plugin lines capped per source and markers removed on unload;
  saved templates / workspaces / mini screens validated; Print Pro loupe keys ignore Ctrl / Alt / ⌘ and form fields;
  more values escaped in panels.
- Master User Guide 1.35: new chapter 14 (Print Pro, Pulse V2, XRay), refreshed screenshots and indicator tables.

## v1.35.1 — Highlight areas with the pointer

- Print Pro: draw the Loupe Frame with the mouse — ✎ Draw on the card (next drag on the candles draws it) or
  Shift+drag any time; the docked panel shows the highlighted area. The drawn frame is Fixed; Esc cancels Draw.
- Pulse V2: highlight any area — ✎ in the legend or Ctrl+drag — for an outlined box and the cluster-style card
  (`$vol · bins · % of profile · lo – hi · time span · Δ`); × or Esc closes it.
- XRay: the zone price pills are drawn on the price axis itself (a new chart axis layer, after the axis labels);
  before, the volume-profile strip and the axis covered them.

## v1.35.0 — XRay, Pulse V2 POC glide + clusters, Print Pro loupe frame and hover footprint

- Pulse V2 (revised): rolling-profile heat bands coloured by volume intensity (navy → teal → green → yellow → orange
  → red, vol ÷ max or percentile rank) with a scan-line texture; a glowing POC glide line (EMA `pocSmooth` per bar,
  yellow → red by POC volume); HVN clusters (top `hvnPct` % bins merged) outlined on hover with a card
  `$… · N bins · % of profile · lo – hi · age`, click pins it. Legend `120 40 8 0.30 20`; ⚙ has every setting.
- XRay (Order-flow suite): pressure zones — bins at or above the Filter percentile (legend slider, default 0.80)
  merged at their VWAP, sell / buy / balanced by delta ratio ±0.1, anchored at the bar where the zone's volume peaked,
  drawn as glowing streaks under the bars until a close goes through them (then dimmed or hidden). Price-axis pills,
  dashed guides, hover / click callout (price · volume · side), optional alert when price touches a zone.
- Print Pro: card `[Loupe] Follow [Fixed]` and mode help tooltips. Zoomed out it switches to candle view: POC /
  big-print markers on the candles, a cyan Loupe Frame (drag, corner / wheel resize, [ ] zoom, Esc off; Follow tracks
  the live bar) magnified in a docked panel under the chart (one footprint column per bar, zoom factor, hovered-row
  values), and a mini footprint screen for the candle under the cursor. New Δ histogram pane (total Δ$ per candle,
  shared x-axis and crosshair, Δ / Vol / Δ÷Vol on hover).
- Chart: optional lower sub-pane hook (`chart.lowerPane`) between the price pane and the CVD pane.

## v1.34.1 — Print Pro / Pulse V2 across the whole chart

- Print Pro columns follow the reference layout: values left-aligned right after the candle line on a narrow strip.
- Candle-history bars (before the feed connected: volume spread over the range, buy / sell estimated) are drawn
  dimmed, never get big-print pills, and their tooltip says "estimated from candle history"; live bars stay exact.
- Pulse V2 uses those bars too, so the heat zones cover the whole chart instead of only the bars since connecting.

## v1.34.0 — Print Pro footprint + Pulse V2 heat zones

- Print Pro (Order-flow suite): dollar-delta footprint column per candle — compact Δ$ / vol$ / bid × ask labels per
  price row (red / green, dark strip), thin candle line, yellow POC tick; tick rows merge automatically so labels stay
  readable when zoomed out. Big prints: rows at or above a $ threshold (default 1M) get a pill, the bar's largest
  |Δ$| row a lavender pill. Row tooltip (Δ / Bid / Ask in $ and units), loupe bar inspector (click a bar; ← → bars,
  + − rows, Esc), collapsible settings card (Loupe · Big prints $ · Classic / Delta / Volume · ?), legend line with
  opacity slider; settings per symbol. While on it owns the bar area (the chart's own candles / footprint yield).
- Pulse V2 (Beta) (Order-flow suite): background heat zones under the bars — every 8 bars a new column of 40 price
  bands from the last 120 bars, coloured by dollar-delta ratio (red → orange → yellow → green, OKLCH) and dimmed by
  volume percentile (quiet bands navy); colour-by-volume option; block tooltip; settings for every parameter.
- Chart: new underlay layer (under the bars) and a 'footprint' claim for indicators that draw their own bars.

## v1.33.0 — Kumo relational + sweep-confirmed Liquidity PLAN

- Kumo AI now uses NVIDIA's **kumo-relational** model (KumoRFM structured-data predictions) by default: the request
  carries ~200 past candles of the chart's market as labelled examples (causal features: trend, range position, RSI,
  distance / strength of the nearest liquidity pools, last sweep, higher-timeframe trend; label = did price reach
  ±1 / ±2 / ±3 ATR within 24 candles) and asks the same six questions for the latest candle. Direction = the side with
  the higher +1 ATR probability, how far = the furthest level still above 50 %; every probability is shown next to its
  base rate. The chat-model engine stays selectable. Requests go only to ai.api.nvidia.com with the encrypted key; an
  unexpected response shape is reported by structure only.
- Liquidity PLAN: after a sweep / break with a proven tendency the card is **Armed** (WATCH) and waits for the nearest
  opposing pool to be swept; it becomes a PLAN on that close with the stop beyond the sweep wick, and cancels on a
  break of that pool, if the target comes first, or after 30 candles. Card, chart and scanner show R:R and the tested
  result. Out of sample on 286 markets (costs +25 %): old rule −0.93 R per trade, new
  −0.13 R (t -1.0) — safer, still no overall edge; synthetics
  +0.79 R (t 2.4).
- Master guide 1.33: Kumo AI (chapter 14), security / safety / custom-code sandbox (15), planning with sweeps and
  breaks and the PLAN study (11.7), where microprice / book pressure live (7.4), the Q-EXP warm-up strip, MSI installer.

## v1.32.0 — Custom indicators and plugins run sandboxed

- Uploaded JavaScript no longer runs inside the app page: every custom .js indicator and every plugin runs in its own
  locked-down Web Worker with no access to the page, storage, network or the desktop bridge (no orders, no saved
  credentials). A script that loops or hangs is stopped after its time budget and reported instead of freezing the app.
- Indicator results are computed in the background and cached (the chart redraws when they arrive); plugin hooks are
  batched, with their lines / alerts passed back to the app. JSON indicators keep the safe formula evaluator.
- The bundled examples in docs/custom-indicators run unchanged.

## v1.31.1 — Kumo AI survives retired NVIDIA models

- NVIDIA retired meta/llama-3.3-70b-instruct (HTTP 410 "end of life"). When the chosen model is gone, Kumo AI now
  picks a current chat model from NVIDIA's live list (Llama 4 / Nemotron / Llama 3.x 70B+ / Qwen3 / DeepSeek /
  Mistral, never embedding, guard or vision models), saves it, retries once and says so in the panel.
- Answers from reasoning models (<think>…</think>) are cleaned before parsing; longer answers allowed.

## v1.31.0 — Kumo AI (where next, how far) + MSI installer

- Indicators → Institutional → 🔮 Kumo AI forecast: an NVIDIA-hosted model (build.nvidia.com, your own API key,
  default meta/llama-3.3-70b-instruct, any NVIDIA chat model selectable) reads this app's measured analysis of the
  chart's market — trend / structure / RSI / EMAs on 1D·4H·1H·15m and the chart timeframe, liquidity pools above and
  below with this market's sweep / break behaviour vs chance, real order-flow delta, the last 30 candles — and
  answers with a direction (up / down / range), a target (how far, in price and %), the price that proves it wrong,
  a horizon in candles, levels on the way, reasons and risks. Drawn on the chart (arrow to the target, invalidation
  line, off-screen levels marked).
- Every forecast is scored afterwards (target first / invalidated first / expired) and the track record compares the
  hit rate with the distance-only chance (z-score; ≥ 30 forecasts needed before judging). Kumo never places orders.
- The NVIDIA key is entered once in the panel and kept encrypted in the desktop process (OS keychain); the page can
  only see whether a key is set; requests go only to integrate.api.nvidia.com.
- MSI installer: `npm run dist:msi` → release/TradeMax-<version>.msi (per-user, upgrades in place).

## v1.30.0 — Full audit fixes (security, order safety, feeds, stability)

- Security: renderer IPC is accepted only from the app's own pages (sign-in pages only for sign-in channels); the
  vendor credential fill now only fills the exact IQFeed login lines / dxFeed AUTH token, and vendor sockets refuse
  TradeMax's own local ports (no credential echo through a local listener); moving a saved connection to an
  untrusted host wipes its secrets; FIX without TLS only to private hosts; IB host must be private; secrets are
  never written to disk unencrypted (session-only when the OS keychain is unavailable). Content-Security-Policy,
  permission requests denied (except notifications), external links on an allow-list, no source maps in the build,
  Electron fuses (no run-as-node, no NODE_OPTIONS / inspect flags, app only from asar). Secure DNS accepts only
  known DNS-over-HTTPS providers; the reachability check only contacts exchange domains, without credentials.
  Recorder IPC is size-limited and cannot leave the recordings folder. JSON custom indicators use a restricted
  formula evaluator (no code execution).
- MT5 bridge pairing: the EA now sends a per-install token; connections without it are refused. **Re-install the
  MT5 EA after updating (MetaTrader 5 bridge setup → Reinstall + compile).**
- TradingView webhook: passphrase ≥ 16 characters (Generate button), browser-origin posts refused, lock-out after 10
  wrong passphrases, alerts route to PAPER only.
- Order safety: a timed-out / reset order send is "outcome unknown" (looked up by client id, never re-sent) instead of
  "rejected"; Binance SL/TP siblings are cancelled when one fills or the position goes flat, and limit / stop entries
  get SL/TP after their fill; OANDA / Alpaca commands run one at a time (flatten waits for an in-flight order);
  expired / cancelled entries clear the pending state; daily-loss 0 = off everywhere; the daily risk lock flattens
  the whole account and disarms; wrong-side take-profits are refused; direct broker links use the instrument's real
  point value; the trade calculator uses 100 oz gold / 5,000 oz silver lots and asks for a missing conversion rate;
  paper flatten pays market slippage.
- Feeds: order-book sequence checks with automatic resync on OKX, Coinbase, Kraken Futures, Deribit, Bitget and
  Bybit; silence watchdog on Binance / Bybit; OANDA poll failures reconnect; one failing chart / panel subscriber no
  longer breaks the feed; inverse contracts (CCXT, Deribit dated futures, Kraken PI_/FI_) in coins; Kraken
  liquidation prints; Hyperliquid replay de-dupe; symbol fixes (Hyperliquid k-prefix, Bitfinex t-prefix, BTC-quoted
  row sizes). The multi-exchange BTC feeds align perp / spot basis onto one price ladder.
- FIX venues: correct gap-fill reply, possible duplicates dropped, old market-data request cancelled on resubscribe,
  byte-exact decoding.
- Stability: the render loop survives a throwing panel; each chart overlay layer is isolated; a bad row size no longer
  drops the running feed; late events from a replaced feed are ignored; Start / Test-all-feeds ignore double clicks;
  stale MTF / analysis results after a feed switch are dropped; Quantum Flow cascade ranking is O(n log n).
- Setups: portfolio caps are re-checked when a setup triggers. CSV replay reads Databento side codes (A = sell) and
  ns / µs timestamps.
- Electron 33 → 45, electron-builder 26, undici ≥ 7.30.1 (0 production advisories), Vite 7 / Vitest 4.

## v1.29.0 — Liquidity scan (WAIT / WATCH / PLAN on every asset)

- Liquidity Map panel → "🔎 Scan all assets on this feed" (also Indicators → Institutional): the panel's analysis
  (liquidityBehaviour.ts analyzeMarket, shared with the panel) on every asset of the selected feed — 5m / 15m / 1h /
  4h / 1D, top 30 / 80 / 150 / all assets, 500 / 1000 / 2000 candles each from the venue's public history (no feeds
  started; 3 requests at a time). PLANs first by strength of evidence, then WATCH; WAIT optional; 📈 opens the chart.
- Master guide 11.6 documents the scanner.

## v1.28.0 — Liquidity behaviour per asset + next action

- Liquidity Map panel now measures the chart's own market and timeframe (up to ~3000 candles of venue history, else
  the chart's candles; src/indicators/liquidityBehaviour.ts): nearer pool reached first, continuation to the next
  same-side pool after sweeps and after breaks — each vs the distance-only chance with a z-score (called above /
  below chance only with ≥ 30 cases and ≥ 2 standard errors; |z| < 3 flagged as possibly luck) — and the share back
  on the side price came from 5 / 10 / 20 / 50 bars after a pool is taken. Two small charts per market.
- Next action card (WAIT / WATCH / PLAN): between pools → likely draw, target use, where not to put stops; at a pool
  → what this market did after sweeps vs breaks, decide on the close; right after a sweep / break → a PLAN with
  entry, stop and target (drawn on the chart) only when this market's own history departs from chance, otherwise
  "no proven follow-through"; adds the higher-timeframe trend (12× the chart timeframe) and the candle expansion
  forecast. Paper first.

## v1.27.0 — Liquidity Map, Top-down MTF, Reversal Entry + Exit (5m); Reversal Confirm re-tested

- 💧 Liquidity Map (Indicators → Institutional; src/indicators/liquidityMap.ts): untaken buy-side / sell-side pools
  (fractal swings, equal highs / lows stacking, prior day / week H/L), sweeps vs breaks, persistent order-book walls
  (time-weighted size × persistence — flashed walls drop out), liquidation clusters, and the next draw on liquidity
  with its probability next to the distance-only number. Study (scripts/liquidityStudy.ts, 336 markets, ~177k
  out-of-sample calls): the nearer pool is reached first 69–71 % of the time — exactly what distance alone predicts;
  strength / trend / sweeps add < 1 point (gold +0.8, commodities +0.5). After a stop run, price moved away from the
  swept side 49–52 % of the time over 10 bars: no reversal edge by itself.
- 🧭 Top-down MTF (1D → 4H → 1H → 15m → 5m; src/indicators/mtf.ts): trend score, structure, premium / discount, last
  break of structure, RSI per timeframe; bias, alignment and a plan (location, entry trigger, invalidation, targets);
  1D / 4H / 1H swing levels on the chart. Study (scripts/mtfStudy.ts): with 1D + 4H + 1H fully aligned, the next 24 h
  went the bias way 45–53 % of the time — a planning map, not a forecast; the panel says so.
- Reversal Confirm (gap + retest) re-tested (scripts/reversalStudy.ts, 72 markets × 5m / 15m / 1h, costs + 25 %
  slippage, newest 30 % unseen): ≈ break-even before costs (+0.03 / −0.03 / −0.06 R); after costs the original stop
  (beyond the retest candle) lost −1.2 R per 5m trade. Default stop is now beyond the reversal extreme (5m test −1.21 →
  −0.29 R); original kept as an option; the doc text now states the tested numbers instead of the old claim.
- Reversal Entry + Exit (5m) (src/indicators/reversalTrade.ts): limit entry halfway back to the retested level,
  stop beyond the extreme, trailing exit from +1 R (or fixed 1R / 2R), optional spread check. Newest 30 % of the 5m
  markets: 162 trades, 54 % in profit, +0.13 R before costs, ≈ −0.07 R after — the least-losing structure, not a
  profitable system on its own.

## v1.26.0 — Multi-venue institutional FX data model (LMAX, Cboe FX, EBS / Cboe history files)

- Normalisation layer (src/feeds/venue/normalize.ts): every venue event keeps its venue id, venue timestamp, receive
  timestamp and original message type; one book per venue (aggregated levels + order counts, or individual Level 3
  entries); trades carry their side source (venue vs inferred from that venue's own book). Venue books are compared
  side by side, never merged into a fake consolidated FX book.
- FIX market-data engine (src/feeds/venue/fix.ts): FIX 4.2 / 4.4 codec and session (logon, heartbeats, test requests,
  gap fill + snapshot re-request, logout). Socket and credentials stay in the main process (vendorNet.cjs, TLS or
  plain TCP); username / password are filled only into the Logon 553 / 554 by electron/fixLogon.cjs.
- LMAX (FIX 4.4 market data, user's LMAX login: demo host fix-marketdata.london-demo.lmax.com, TargetCompID LMXBDM /
  LMXBLM, SecurityID + 22=8, full refreshes, ≤ 20 levels) and Cboe FX (FIX BookFeed 4.2: full depth with order counts,
  ticker prints in New York trade-date time; undocumented bought / sold codes are learned against the venue's own book
  before being trusted). Feed menu → "Institutional FX venues", Tools → Connections (host, port, TLS, CompIDs, login,
  depth, LMAX pair → id list, Test = logon + logout only). "FX multi-venue" runs both for one pair.
- Venue history files (Feed → "Venue history file"): Cboe DataShop FX ITCH order events (tks_, Level 3) and trades with
  aggressor (trd_), CME DataMine EBS Level 2 (100 ms slices with quote counts, paid / given deals) and tick files, or any
  CSV with named columns (LMAX history, other vendors), replayed with that venue's own book.
- 🏦 FX venue liquidity window (Indicators → Institutional): each venue's best bid / ask, sizes, spread, depth ±5 pip,
  order counts, which venue drives the DOM / heatmap, and the per-venue data badge (real vs inferred sides).
- Not built: EBS and LSEG live feeds — CME's EBS WebSocket / MDP 3.0 SBE and LSEG's FX Matching SBE specs are not
  public; their history files are supported instead.
- Forex precision: the DOM and the chart price axis now show as many decimals as the instrument needs (were 2).

## v1.25.0 — Expansion filter, lead-lag, microprice, cascade risk, expansion stops; Secure DNS for CCXT

- Candle expansion forecast (src/indicators/expansion.ts): 67.2 % right on 513,597 confident calls over every study
  market (stocks 71.3, gold 71.0, commodities 69.8, forex 68.6, indices 67.4, crypto 63.7 %; naive "big follows big"
  55–61 %) and a coin flip on Deriv synthetics (49.8 % — correct for a random generator).
- Expansion filter (scripts/expansionStudy.ts): every strategy family averaged 0.1–0.4 R better per trade before a forecast
  big bar. 97 setups that pass the 70 % rule only before big (⚡) or quiet (🌙) bars — beating their ungated version,
  holding on the newest 30 %, outside synthetics — join the category menus; the engine lets each fire only in its
  state. Optional Setup Monitor setting "Expansion filter (skip before quiet bars)".
- Cross-exchange lead-lag (Institutional ▾ → ⚛ Cross-exchange lead-lag; scripts/leadLagStudy.ts): Binance vs Bybit BTC
  archives — near-simultaneous (r 0.56 at 0 ms, slight Binance lead); when Binance moved ≥ 5 bp in 1 s and Bybit had
  not, Bybit followed 84 % of the time (≈ 4.3 bp, < a taker round trip); not the other way. Live meter over Binance,
  Bybit, OKX, Coinbase, Hyperliquid with catch-up alerts.
- Book pressure / microprice (Quantum Flow lane + panel; scripts/microRecord.mjs + microStudy.mjs): 20 min of Binance BTC
  book + trades — a strongly lopsided book called the next 1 / 5 / 10 s mid move right 93 / 88 / 86 % (IC 0.27–0.31) but
  only 0.4–0.8 bp: entry timing, not a trade.
- Liquidation-cascade risk lane (risk gauge, not validated: cascades are too rare in the sample).
- Trade calculator: next-bar expansion forecast + "Expansion stop" (1.5× the forecast move, ≥ 1× ATR).
- CCXT DNS: when the system DNS fails, names resolve through Chromium (DNS-over-HTTPS with Tools → Network → Secure DNS);
  errors explain how to turn it on. Quantum Flow panel shows collection progress and the candle forecast at once.
