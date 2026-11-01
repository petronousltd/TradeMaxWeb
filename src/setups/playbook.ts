/**
 * Retail playbook catalogue: EVERY item of the user's strategy lists (LIST A §1–14, LIST B §1–12 and the
 * social-media LIST C §1–9) mapped to
 *  - a setup detector (resolved at runtime against DETECTORS by id / name hints), or
 *  - a tool (money management, options payoff builder, Options / Calendar / On-chain / Quant / Arb & Vol tabs,
 *    Deriv digit stats, the monitor's own filters / watchlist), or
 *  - info, with the reason it is not automated (fundamental data, copy trading, extreme risk …).
 * Account killers (martingale, unhedged grids, overleveraged scalping, 1-minute binary signals without an edge)
 * are flagged and never auto-enabled.
 */
import { Detector } from './types';

export type ToolId =
  | 'money:sizing'
  | 'money:kelly'
  | 'money:pyramid'
  | 'money:scaleout'
  | 'money:breakeven'
  | 'money:staking'
  | 'money:equity'
  | 'money:prop'
  | 'options-builder'
  | 'deriv-digits'
  | 'setups:htf'
  | 'setups:regime'
  | 'setups:session'
  | 'setups:filters'
  | 'setups:watchlist'
  | 'setups:backtest'
  | 'setups:notify'
  | 'setups:peers'
  | 'preset:survival'
  | 'preset:scalper'
  | 'preset:swing'
  | 'tab:optionsTab'
  | 'tab:calendarTab'
  | 'tab:onchainTab'
  | 'tab:quantTab'
  | 'tab:arbDeskTab'
  | 'tab:positioningTab'
  | 'tab:builderTab'
  | 'tab:scannerTab'
  | 'tab:tapeTab'
  | 'tab:toolsTab';

export type Fallback = { kind: 'tool'; tool: ToolId; label: string; arg?: string } | { kind: 'info'; reason: string };

export interface PlayItem {
  id: string;
  list: 'A' | 'B' | 'C';
  section: number;
  sectionTitle: string;
  /** Verbatim item text from the list. */
  name: string;
  /** Detector id / name hints (first match wins); empty = no detector expected. */
  hints: string[];
  /** Hint matches containing any of these are rejected (e.g. "turtle" must not match "turtle soup"). */
  not?: string[];
  /** Used when no detector matches (or always, when hints is empty). */
  fallback: Fallback;
  /** Account-killer warning text. */
  killer?: string;
  /** Extra caution (very high risk but not on the user's killer list). */
  caution?: string;
  /** Never produces signals (list C account killers / scams): matching detectors cannot be enabled. */
  noSignal?: boolean;
  /** In the user's "what holds up" / "worth testing" higher-survival lists. */
  survival?: boolean;
}

export type Resolved = { kind: 'detector'; detector: Detector } | Fallback;

// ── Builders ─────────────────────────────────────────────────────────────────

type Row = [name: string, hints: string[], fallback: Fallback, extra?: Partial<Pick<PlayItem, 'killer' | 'caution' | 'survival' | 'not' | 'noSignal'>>];
const tool = (t: ToolId, label: string, arg?: string): Fallback => ({ kind: 'tool', tool: t, label, arg });
const info = (reason: string): Fallback => ({ kind: 'info', reason });
const opt = (structure: string, label = 'Options payoff builder'): Fallback => tool('options-builder', label, structure);
const builder = tool('tab:builderTab', 'Build & backtest it in the Strategy builder');
const KILL_MARTI = 'Martingale-type staking doubles risk after losses — a losing streak wipes the account. Simulator only.';
const KILL_GRID = 'Unhedged grids keep adding against the trend until the account is gone. Not run live here.';
const KILL_BINARY = '1-minute binary signals without a verified edge lose to the payout ratio. Backtest before risking money.';

const SECTIONS: Array<{ list: 'A' | 'B' | 'C'; section: number; title: string; rows: Row[] }> = [
  // ═════════════════════════════ LIST A ═════════════════════════════
  {
    list: 'A',
    section: 1,
    title: 'Technical Indicator-Based',
    rows: [
      ['Moving Average Crossover (9/21 EMA, 50/200 SMA Golden/Death Cross)', ['ma-cross', 'ema-cross', 'golden', 'crossover', 'ma cross'], builder, { survival: true }],
      ['RSI Overbought/Oversold (sell >70, buy <30, or RSI divergence)', ['rsi-70-30', 'rsi-ob', 'rsi-extreme', 'rsi overbought', 'rsi-reversal', 'rsi-div', 'rsi'], builder, { not: ['rsi2', 'rsi-2', 'connors'] }],
      ['MACD Crossover & Divergence', ['macd'], builder],
      ['Bollinger Band Bounce / Squeeze Breakout', ['bollinger', 'bb-squeeze', 'bb-bounce'], builder],
      ['Stochastic Oscillator Reversals', ['stoch'], builder],
      ['Ichimoku Cloud (price vs cloud, TK cross, Chikou confirmation)', ['ichimoku'], builder],
      ['Parabolic SAR Trend Riding', ['psar', 'parabolic'], builder, { survival: true }],
      ['ADX Trend-Strength Filter (only when ADX > 25)', ['adx'], tool('setups:regime', 'Regime filter in Setups → Settings'), { not: ['grail'] }],
      ['Supertrend Strategy', ['supertrend'], builder, { survival: true }],
      ['Multi-Indicator Confluence (EMA trend + RSI pullback + MACD trigger)', ['multi-indicator', 'confluence'], tool('setups:filters', 'Minimum score filter in Setups → Settings')],
    ],
  },
  {
    list: 'A',
    section: 2,
    title: 'Price Action',
    rows: [
      ['Support & Resistance Bounce/Break', ['support', 'key-level', 'sr-', 's-r', 'level-bounce', 'level-break'], builder, { survival: true }],
      ['Candlestick Patterns (Pin bars, Engulfing, Inside bars, Morning/evening star, Doji)', ['candle', 'pin-bar', 'engulf', 'pinbar'], builder],
      ['Chart Patterns (Head & shoulders, Double top/bottom, Triangles, Flags and pennants, Wedges, Cup & handle)', ['chart-pattern', 'double-top', 'head-shoulders', 'triangle', 'wedge', 'flag'], tool('tab:scannerTab', 'Pattern scanner (Scanner tab)'), { not: ['bull-flag', 'micro'] }],
      ['Trendline Break & Retest', ['trendline'], builder],
      ['Naked Trading (structure + candles only)', ['naked', 'price-action', 'market-structure'], builder],
    ],
  },
  {
    list: 'A',
    section: 3,
    title: 'SMC / ICT',
    rows: [
      ['Order Blocks', ['order-block', 'orderblock'], info('No order-block detector loaded yet.')],
      ['Fair Value Gaps (FVG) / Imbalances', ['fvg', 'fair-value'], info('No FVG detector loaded yet.')],
      ['Break of Structure (BOS) & Change of Character (CHoCH)', ['bos', 'choch', 'structure-break'], info('No BOS/CHoCH detector loaded yet.')],
      ['Liquidity Sweeps / Stop Hunts (equal highs/lows, session highs/lows)', ['sweep', 'stop-hunt', 'liquidity-grab'], info('No liquidity-sweep detector loaded yet.')],
      ['Premium/Discount Zones (Fib 50% equilibrium)', ['premium', 'discount', 'equilibrium'], info('No premium/discount detector loaded yet.')],
      ['ICT: Kill zones, Silver Bullet, Power of 3 (AMD), OTE (optimal trade entry), Judas swing', ['silver-bullet', 'ote', 'judas', 'kill-zone', 'killzone', 'po3', 'power-of-3', 'ict'], tool('setups:session', 'Session filter (kill-zone window) in Setups → Settings')],
      ['Wyckoff Method (accumulation/distribution, springs, upthrusts)', ['wyckoff', 'spring', 'upthrust'], info('No Wyckoff detector loaded yet.')],
    ],
  },
  {
    list: 'A',
    section: 4,
    title: 'Supply & Demand / Volume',
    rows: [
      ['Supply & Demand Zones (rally-base-drop, drop-base-rally)', ['supply', 'demand', 'rbd', 'dbr'], info('No supply/demand detector loaded yet.')],
      ['Volume Profile (POC, value area, HVN/LVN reactions)', ['volume-profile', 'poc', 'value-area', 'hvn', 'lvn'], info('Volume profile, POC and value area are drawn on the chart (Indicators).')],
      ['VWAP Bounce / Reclaim', ['vwap'], info('Session VWAP is drawn on the chart.')],
      ['Order Flow / Footprint (delta, absorption, imbalances, CVD)', ['absorption', 'order-flow', 'orderflow', 'cvd', 'footprint', 'delta'], tool('tab:tapeTab', 'Tape / footprint tools')],
      ['Market Profile (TPO)', ['tpo', 'market-profile'], info('TPO profile is available as a chart study.')],
    ],
  },
  {
    list: 'A',
    section: 5,
    title: 'Fibonacci & Harmonics',
    rows: [
      ['Fibonacci Retracement Entries (38.2, 50, 61.8, 78.6%)', ['fib-retr', 'fibonacci', 'fib'], info('Draw Fibonacci retracements with the Drawing tools.'), { not: ['fib-ext', 'staking'] }],
      ['Fibonacci Extensions as targets', ['fib-ext', 'extension'], info('Extensions (127.2 / 161.8%) are used as targets by the Fibonacci and harmonic detectors.')],
      ['Harmonic Patterns (Gartley, Bat, Butterfly, Crab, Shark, Cypher)', ['harmonic', 'gartley', 'cypher'], info('No harmonic detector loaded yet.')],
      ['Elliott Wave', ['elliott'], info('Wave counts are subjective; no reliable automatic detector. Use structure detectors instead.')],
    ],
  },
  {
    list: 'A',
    section: 6,
    title: 'By Timeframe',
    rows: [
      ['Scalping (1–5m)', [], tool('preset:scalper', 'Scalper preset (Strategies)'), { caution: 'Overleveraged scalping is an account killer: keep risk ≤ 1% and include costs.' }],
      ['Day Trading (flat before session end)', [], tool('setups:session', 'Session filter + time stop in Setups → Settings')],
      ['Swing Trading (days–weeks)', [], tool('preset:swing', 'Swing preset (Strategies)'), { survival: true }],
      ['Position Trading (weeks–months)', [], tool('setups:watchlist', 'Watchlist rows on 1d')],
    ],
  },
  {
    list: 'A',
    section: 7,
    title: 'Session & Time-Based',
    rows: [
      ['London Breakout (Asian range break at London open)', ['london'], info('No London-breakout detector loaded yet.'), { survival: true }],
      ['New York Open Momentum', ['ny-open', 'new-york', 'nyo'], info('No NY-open detector loaded yet.')],
      ['Asian Range Mean Reversion', ['asia-mean', 'asian-range-mean', 'asia', 'asian'], info('No Asian-range detector loaded yet.'), { not: ['london', 'breakout'] }],
      ['Opening Range Breakout (ORB)', ['sess-orb', 'orb', 'opening-range'], info('No ORB detector loaded yet.'), { survival: true, not: ['fade'] }],
      ['News Trading (NFP, CPI, FOMC; straddles or fading the spike)', ['news'], tool('tab:calendarTab', 'Economic calendar (Calendar tab) + straddle in the options builder')],
      ['Gap Fill Strategy (stocks/indices, weekend FX gaps)', ['gap-fill', 'gap'], info('No gap detector loaded yet.'), { not: ['gap-and-go', 'fvg'] }],
    ],
  },
  {
    list: 'A',
    section: 8,
    title: 'Breakout & Momentum',
    rows: [
      ['Range Breakout', ['range-breakout', 'range-break'], info('No range-breakout detector loaded yet.'), { survival: true }],
      ['Darvas Box', ['darvas'], builder],
      ['Turtle Trading (Donchian breakouts)', ['turtle-breakout', 'donchian-breakout', 'turtle', 'donchian'], builder, { survival: true, not: ['soup', 'mid'] }],
      ['Momentum Stocks / Gap-and-Go (small caps, high relative volume)', ['gap-and-go', 'gap-go', 'relative-volume'], info('Needs a small-cap stock scanner with pre-market data (not on the free feeds).')],
      ['52-Week High Breakouts', ['52w', '52-week', 'yearly-high'], tool('setups:watchlist', 'Watchlist rows on 1d + Range breakout')],
    ],
  },
  {
    list: 'A',
    section: 9,
    title: 'Mean Reversion & Grid',
    rows: [
      ['Range Trading', ['range-trad', 'range-fade', 'mean-reversion', 'range'], builder, { not: ['break', 'opening', 'asian', 'initial'] }],
      ['Grid Trading', ['grid'], info('Grid bots are not run by TradeMax.'), { killer: KILL_GRID }],
      ['Martingale / Anti-Martingale (high risk)', [], tool('money:staking', 'Staking simulator + risk of ruin (Money & risk)'), { killer: KILL_MARTI }],
      ['Hedging Grids / Recovery Zones (high risk)', [], info('Recovery-zone hedging is a martingale in disguise; not supported.'), { killer: KILL_GRID }],
      ['DCA', [], tool('tab:quantTab', 'Quant tab (multi-asset backtests)')],
    ],
  },
  {
    list: 'A',
    section: 10,
    title: 'Options (Retail)',
    rows: [
      ['Covered Calls & Cash-Secured Puts (wheel)', [], opt('wheel-csp'), { survival: true }],
      ['Credit Spreads (bull put, bear call)', [], opt('bull-put'), { survival: true }],
      ['Iron Condor / Iron Butterfly', [], opt('iron-condor')],
      ['Straddles & Strangles', [], opt('long-straddle')],
      ['Debit Spreads & Long Calls/Puts', [], opt('bull-call')],
      ['0DTE SPX Options', [], opt('iron-fly', 'Options payoff builder (set days ≈ 0.3)'), { caution: '0DTE gamma risk is extreme; size tiny and define risk.' }],
      ['PMCC / Calendars / Diagonals', [], opt('pmcc')],
    ],
  },
  {
    list: 'A',
    section: 11,
    title: 'Binary Options / Synthetic Indices (Deriv, IQ Option, Pocket Option)',
    rows: [
      ['Rise/Fall on 1M Expiry', ['rise-fall', 'binary'], info('Binary contracts are not routed; the payout ratio needs > ~55% accuracy to break even.'), { killer: KILL_BINARY }],
      ['Martingale Recovery (very high risk)', [], tool('money:staking', 'Staking simulator + risk of ruin (Money & risk)'), { killer: KILL_MARTI }],
      ['Digit Strategies (Over/Under, Even/Odd, Matches/Differs)', [], tool('deriv-digits', 'Deriv digit stats (Setups → Tools)'), { caution: 'Synthetic-index digits are generated to be uniform; frequency streaks are not predictive.' }],
      ['Touch/No-Touch, Higher/Lower', ['touch'], info('Binary contract types; use the detectors’ targets/stops as touch levels and verify with the backtester.')],
      ['Accumulators & Multipliers (Deriv)', ['accumulator', 'multiplier'], info('Contract types on Deriv; the monitor gives the levels, Deriv executes.')],
      ['Spike Catching on Boom/Crash', ['boom', 'crash', 'spike'], info('No Boom/Crash spike detector loaded yet.')],
    ],
  },
  {
    list: 'A',
    section: 12,
    title: 'Crypto-Specific',
    rows: [
      ['HODL / DCA', [], tool('tab:onchainTab', 'On-chain tab (cycle context)')],
      ['Altcoin Rotation (BTC dominance cycles)', [], tool('tab:quantTab', 'Quant tab (multi-asset momentum / rotation)')],
      ['Narrative / Sector Trading', [], info('Narratives are qualitative; no data source for sector flows.')],
      ['Funding Rate Plays on Perpetuals', ['funding'], tool('tab:arbDeskTab', 'Arb & Vol tab (funding scanner)')],
      ['Launchpad / Airdrop Farming', [], info('Not a chart setup; on-chain activity outside TradeMax.')],
      ['Copy Trading', [], info('Copy trading is not supported.')],
    ],
  },
  {
    list: 'A',
    section: 13,
    title: 'Fundamental & Long-Term',
    rows: [
      ['Value Investing', [], info('Needs fundamental data (P/E, book value) — not available.')],
      ['Growth Investing', [], info('Needs fundamental data (revenue / EPS growth) — not available.')],
      ['Dividend Investing / DRIP', [], info('Needs dividend data — not available.')],
      ['CAN SLIM', [], info('Needs earnings + institutional ownership data — not available.')],
      ['Index Investing', [], tool('tab:quantTab', 'Quant tab (index / ETF backtests)'), { survival: true }],
      ['Earnings Plays', [], tool('tab:calendarTab', 'Calendar tab + options builder (IV crush)')],
    ],
  },
  {
    list: 'A',
    section: 14,
    title: 'Automated / Algo',
    rows: [
      ['EAs on MT4/MT5', [], info('EAs run inside MT5; TradeMax can display MT5 data via the MT5 bridge feed.')],
      ['Pine Script Strategies with Webhook Automation', [], tool('setups:notify', 'Outbound webhooks in Setups → Settings')],
      ['Python Bots via Broker APIs', [], tool('tab:toolsTab', 'Python API bridge (Tools)')],
      ['Signal Groups / Copy Trading / PAMM', [], info('Copy trading / PAMM is not supported; verify any signal source with the backtester first.')],
    ],
  },
  // ═════════════════════════════ LIST B ═════════════════════════════
  {
    list: 'B',
    section: 1,
    title: 'More Indicator Systems',
    rows: [
      ['Keltner Channel Breakout / Squeeze (TTM Squeeze with BB)', ['keltner', 'ttm', 'squeeze'], builder, { not: ['bollinger'] }],
      ['Heikin Ashi Trend Riding (stay in until colour flips)', ['heikin', 'heiken'], builder],
      ['Williams %R Reversals', ['williams-r', 'williamsr', 'wpr', 'williams'], builder, { not: ['volatility', 'larry', 'breakout'] }],
      ['CCI ±100 breakout/reversal', ['cci'], builder],
      ['Awesome Oscillator Saucer & Twin Peaks', ['awesome', 'saucer'], builder],
      ['Alligator + Fractals', ['alligator', 'fractal'], builder],
      ['Hull MA / ALMA / KAMA direction', ['hull', 'alma', 'kama'], builder],
      ['Triple EMA Ribbon / GMMA', ['ribbon', 'gmma', 'triple-ema'], builder],
      ['Pivot Points (Classic, Camarilla, Woodie, Fibonacci)', ['pivot', 'camarilla'], builder, { not: ['episodic'] }],
      ['ATR Trailing Stop / Chandelier Exit', ['chandelier', 'atr-trail'], tool('money:breakeven', 'Trailing / breakeven rules (Money & risk)')],
      ['Linear Regression Channel', ['linreg', 'linear-regression', 'regression'], builder],
      ['Schaff Trend Cycle, Fisher Transform, QQE', ['schaff', 'fisher', 'qqe'], builder],
      ['OBV / A-D Divergence', ['obv', 'a-d-div', 'accum-dist', 'ad-div'], builder],
      ['MFI Reversals', ['mfi', 'money-flow'], builder],
      ['Donchian Midline', ['donchian-mid', 'midline'], builder],
    ],
  },
  {
    list: 'B',
    section: 2,
    title: 'Named Retail Systems',
    rows: [
      ['Turtle Soup (fade failed 20-day breakouts)', ['turtle-soup', 'soup'], builder],
      ['Holy Grail (ADX>30 + pullback to 20 EMA)', ['holy-grail', 'grail'], builder, { survival: true }],
      ['80-20 (fade new low/high at open after wide-range day)', ['80-20', 'eighty'], builder],
      ['Larry Williams Volatility Breakout', ['volatility-breakout', 'larry', 'vol-breakout'], builder],
      ['Connors RSI-2 (RSI(2)<10 in uptrend)', ['rsi2', 'rsi-2', 'connors'], builder],
      ['IBS Mean Reversion', ['ibs'], builder],
      ['Al Brooks H1/H2 L1/L2', ['brooks', 'h1h2', 'h2-l2', 'h2l2'], builder],
      ['Stacey Burke Session Model (3-day cycle, session highs/lows)', ['burke', 'three-day', '3-day'], info('No 3-day-cycle detector loaded yet.')],
      ['Trading Hub 3.0 / Fabervaale / ICT models', ['trading-hub', 'fabervaale', 'silver-bullet', 'ict'], info('Covered by the SMC / ICT detectors when loaded.')],
      ['Adam Grimes Pullback / Anti', ['grimes', 'anti-pullback', 'the-anti'], builder],
      ['Minervini VCP', ['vcp', 'minervini'], builder],
      ['Qullamaggie Episodic Pivot & Breakout Swing', ['qullamaggie', 'episodic'], builder],
      ['Ross Cameron Bull Flag / Micro Pullback', ['bull-flag', 'micro-pullback', 'cameron'], builder],
      ['Oliver Velez 20 MA / Elephant Bars', ['elephant', 'velez'], builder],
    ],
  },
  {
    list: 'B',
    section: 3,
    title: 'Advanced Price Action',
    rows: [
      ['Three Drives', ['three-drives', '3-drives'], builder],
      ['Quasimodo (QM) / Over-and-Under', ['quasimodo', 'over-under'], builder],
      ['Compression → Expansion (NR4/NR7 breakout)', ['nr7', 'nr4', 'compression'], builder],
      ['Inside Bar Breakout / Mother Bar Fakeout', ['inside-bar', 'mother-bar'], builder],
      ['2B Reversal', ['2b'], builder],
      ['Measured Move / AB=CD', ['abcd', 'ab-cd', 'measured-move'], builder],
      ['Trap Trading (bull/bear traps)', ['trap'], builder],
      ['Swing Failure Pattern (SFP)', ['sfp', 'swing-failure'], builder],
      ['PDH/PDL Plays', ['pdh', 'pdl', 'prev-day', 'previous-day'], builder, { survival: true }],
      ['Weekly/Monthly Open Reactions', ['weekly-open', 'monthly-open', 'htf-open'], builder],
      ['Round Numbers / Psychological Levels', ['round-number', 'psych', 'round'], builder],
    ],
  },
  {
    list: 'B',
    section: 4,
    title: 'Forex-Specific Retail',
    rows: [
      ['Correlation Trading (EURUSD vs USDCHF, AUD vs gold, CAD vs oil)', [], tool('tab:quantTab', 'Quant tab (correlation heatmap)')],
      ['Currency Strength Meter', [], info('Needs a full FX-majors feed; the free feeds cover only a few FX pairs.')],
      ['Retail Carry / Swap Collection', [], info('Swap rates are broker-specific; not available.')],
      ['Interest Rate Differential Swings', [], tool('tab:calendarTab', 'Calendar tab (central-bank events)')],
      ['COT Report Positioning', [], tool('tab:positioningTab', 'Position tab (CFTC COT)')],
      ['Retail Sentiment Contrarian', [], tool('tab:positioningTab', 'Position tab (crowd positioning)')],
      ['Friday Close / Monday Gap', ['monday-gap', 'weekend-gap', 'gap-fill'], info('No weekend-gap detector loaded yet.')],
      ['End-of-Month Flow Reversals', ['end-of-month', 'month-end', 'eom'], tool('tab:quantTab', 'Quant tab (seasonality)')],
    ],
  },
  {
    list: 'B',
    section: 5,
    title: 'Index & Stock Retail',
    rows: [
      ['Opening Drive / Opening Range Fade', ['opening-drive', 'orb-fade', 'or-fade', 'opening-range-fade'], builder],
      ['First Pullback / First Red Day', ['first-pullback', 'first-red'], builder],
      ['VWAP Reclaim & Rejection', ['vwap'], info('Session VWAP is drawn on the chart.')],
      ['Short Squeeze Hunting', [], info('Needs short-interest / borrow data — not available.')],
      ['Low-Float Runners', [], info('Needs float data and a small-cap scanner — not available.')],
      ['Earnings Gap Continuation / Fade', ['earnings-gap', 'gap-fill'], tool('tab:calendarTab', 'Calendar tab (earnings dates)')],
      ['Pre-Market High Break', ['premarket', 'pre-market', 'overnight-high', 'overnight'], builder],
      ['Power Hour Momentum', ['power-hour'], builder],
      ['Turnaround Tuesday', ['turnaround', 'tuesday'], tool('tab:quantTab', 'Quant tab (weekday seasonality)')],
      ['Seasonality (Santa rally, Sell in May, turn-of-month, pre-holiday drift)', ['seasonal'], tool('tab:quantTab', 'Quant tab (seasonality strategy)')],
      ['Pairs on Correlated Stocks (KO/PEP)', [], tool('tab:quantTab', 'Quant tab (pairs scanner)')],
      ['Sector ETF Rotation', [], tool('tab:quantTab', 'Quant tab (cross-sectional momentum)')],
      ['Dogs of the Dow', [], info('Annual dividend-yield rebalancing; needs dividend data — not available.')],
    ],
  },
  {
    list: 'B',
    section: 6,
    title: 'Futures (Prop Firm Style)',
    rows: [
      ['NQ/ES Opening Range Scalps', ['nq-es-orb', 'nq-es', 'orb', 'opening-range'], info('No ORB detector loaded yet.'), { not: ['fade'] }],
      ['Initial Balance Breakout / Fade', ['initial-balance', 'ib-break', 'ib-fade'], builder],
      ['Overnight High/Low Plays', ['overnight', 'onh', 'globex'], builder],
      ['Order Flow Scalping (absorption, icebergs)', ['of-scalp', 'order-flow-scalp', 'absorption', 'iceberg', 'order-flow', 'orderflow'], tool('tab:tapeTab', 'Tape / DOM / absorption markers')],
      ['Prop Firm Challenge Strategies (small fixed risk, daily stop, consistency rules)', [], tool('money:prop', 'Prop-firm rules tracker (Money & risk)'), { survival: true }],
    ],
  },
  {
    list: 'B',
    section: 7,
    title: 'More Options',
    rows: [
      ['Jade Lizard / Big Lizard', [], opt('jade-lizard')],
      ['Broken-Wing Butterfly', [], opt('bwb')],
      ['Ratio Spreads / Backspreads', [], opt('call-ratio'), { caution: 'Front ratio spreads carry unlimited risk past the short strikes.' }],
      ['Collar', [], opt('collar')],
      ['Protective / Married Put', [], opt('protective-put')],
      ['LEAPS Stock Replacement', [], opt('leaps')],
      ['Earnings IV Crush', [], opt('short-straddle', 'Options payoff builder (set IV after event)'), { caution: 'Short straddles have unlimited risk if the move beats the implied move.' }],
      ['Synthetic Long/Short', [], opt('synthetic-long')],
      ['Box Spreads', [], opt('box')],
      ['Short Strangles on Indices', [], opt('short-strangle'), { caution: 'Unlimited risk; size by the max loss of a 3-σ move.' }],
    ],
  },
  {
    list: 'B',
    section: 8,
    title: 'Synthetic Indices / Deriv',
    rows: [
      ['Volatility 75/100 Trend (EMA + RSI)', ['vol75', 'volatility-75', 'v75', 'deriv-trend', 'synthetic-trend', 'vix-trend'], builder],
      ['Step Index Range Scalping', ['step-index', 'step'], builder],
      ['Jump Index Spike Trading', ['jump'], builder],
      ['Boom/Crash Spike Catching (RSI extremes)', ['boom', 'crash', 'spike'], info('No Boom/Crash detector loaded yet.')],
      ['Range Break / DEX Index', ['deriv-range-break', 'dex'], builder, { not: ['step'] }],
      ['Digit Analysis Bots (last-digit frequency)', [], tool('deriv-digits', 'Deriv digit stats (Setups → Tools)'), { caution: 'Digits are generated to be uniform random — there is no edge in frequency streaks.' }],
      ['Accumulator Tick Scalping', ['accumulator'], info('Accumulator contracts are traded on Deriv; the monitor can only give ranges.'), { caution: 'Accumulators knock out on one tick outside the barrier.' }],
      ['Multiplier Trend Rides with Deal Cancellation', ['multiplier'], builder],
    ],
  },
  {
    list: 'B',
    section: 9,
    title: 'Crypto Additions',
    rows: [
      ['Halving Cycle Positioning', [], tool('tab:onchainTab', 'On-chain tab (cycle context)')],
      ['Rainbow / MVRV / Stock-to-Flow', [], tool('tab:onchainTab', 'On-chain tab (free metrics; MVRV needs paid data)')],
      ['Funding + OI Divergence', ['funding', 'oi-div'], tool('tab:positioningTab', 'Position tab (funding & OI)')],
      ['Liquidation Heatmap Hunting', ['liquidation', 'liq-'], tool('tab:positioningTab', 'Position tab (liquidations)')],
      ['Memecoin Sniping (extremely high risk)', [], info('Not supported: extremely high risk (rug pulls, MEV, honeypots).'), { killer: 'Memecoin sniping: most tokens go to zero; not supported.' }],
      ['Smart-Money Wallet Copy', [], info('Wallet copy trading is not supported.')],
      ['Staking / Liquid Staking', [], info('A yield product, not a chart setup.')],
      ['Stablecoin Yield Farming', [], info('A yield product, not a chart setup (smart-contract / depeg risk).')],
      ['Grid Bots on Ranges', ['grid'], info('Grid bots are not run by TradeMax; use Range trading detectors with stops instead.'), { killer: KILL_GRID }],
      ['Weekend Low-Liquidity Fades', ['crypto-weekend', 'weekend-fade', 'weekend'], builder, { not: ['gap'] }],
    ],
  },
  {
    list: 'B',
    section: 10,
    title: 'Money Management',
    rows: [
      ['Fixed Fractional (1–2%)', [], tool('money:sizing', 'Position-size calculator (Money & risk)'), { survival: true }],
      ['Kelly / Half-Kelly', [], tool('money:kelly', 'Kelly from backtest / journal stats (Money & risk)')],
      ['Pyramiding', [], tool('money:pyramid', 'Pyramiding plan (Money & risk)')],
      ['Scaling Out / Partial TP at 1R, 2R, 3R', [], tool('money:scaleout', 'Scale-out plan (Money & risk)')],
      ['Breakeven-Stop Rules', [], tool('money:breakeven', 'Breakeven rule (Money & risk)')],
      ['Anti-Martingale', [], tool('money:staking', 'Staking simulator (Money & risk)')],
      ["D'Alembert / Labouchère / Fibonacci Staking (risky)", [], tool('money:staking', 'Staking simulator + risk of ruin (Money & risk)'), { killer: 'Negative-progression staking raises risk after losses; simulator only.' }],
      ['Equity Curve Trading (stop when equity < its MA)', [], tool('money:equity', 'Equity-curve pause (Money & risk)')],
    ],
  },
  {
    list: 'B',
    section: 11,
    title: 'Fundamental & Sentiment',
    rows: [
      ['Economic Calendar Bias', [], tool('tab:calendarTab', 'Calendar tab')],
      ['Central Bank Speech Reactions', [], tool('tab:calendarTab', 'Calendar tab (central-bank events)')],
      ['Google Trends / Social Sentiment', [], info('No search / social data source.')],
      ['Fear & Greed Contrarian', [], tool('tab:onchainTab', 'On-chain tab (sentiment context)')],
      ['Insider Buying (Form 4)', [], info('Needs SEC Form 4 data — not available.')],
      ['Congress Trading Copy', [], info('Copy trading of disclosures is not supported.')],
      ['13F Cloning', [], info('Needs 13F filings data — not available.')],
    ],
  },
  {
    list: 'B',
    section: 12,
    title: 'Hybrid / Modern',
    rows: [
      ['AI/ML Signal Models (LSTM, XGBoost on OHLCV)', [], tool('tab:toolsTab', 'Python API bridge (bring your own model)')],
      ['Multi-Timeframe Analysis (HTF bias → LTF entry)', [], tool('setups:htf', 'HTF filter in Setups → Settings')],
      ['Top-Down Analysis (M → W → D → H4 → entry)', [], tool('setups:watchlist', 'Watchlist (same symbol on several TFs)')],
      ['Confluence Scoring (enter when ≥5 factors align)', ['confluence-score', 'confluence-scoring', 'confluence'], tool('setups:filters', 'Minimum score filter in Setups → Settings')],
      ['Market Regime Filters (trend vs range)', ['regime-flip', 'regime'], tool('setups:regime', 'Regime filter in Setups → Settings')],
    ],
  },  // ═════════════════════════════ LIST C (social media) ═════════════════════════════
  {
    list: 'C',
    section: 1,
    title: 'Viral "simple"',
    rows: [
      ['"1-Minute Scalping That Never Loses" (EMA+RSI, or Stoch+BB on 1M)', ['1m-scalp', 'one-minute-scalp', 'never-loses', 'ema-rsi-1m'], info('"Never loses" is a red flag: rank it in Backtest & rank with costs before trusting it.'), { caution: 'No strategy never loses; 1-minute scalping with leverage is how small accounts die. Include costs.' }],
      ['"3 EMA" / "200 EMA + MACD"', ['three-ema', '3-ema', 'ema200-macd', 'ema-200-macd', '200-ema'], builder],
      ['"9 AM / Opening Candle" (mark first 5m/15m candle, trade its break)', ['opening-candle', '9am', 'first-candle', 'sess-orb', 'orb'], builder, { not: ['fade'] }],
      ['"5-Minute ORB" (NQ/ES)', ['5m-orb', 'nq-es-orb', 'orb'], builder, { survival: true, not: ['fade'] }],
      ['"Engulfing at Key Level Only"', ['engulfing-key', 'engulf'], builder],
      ['"Only One Setup, One Pair"', [], tool('setups:watchlist', 'Enable one strategy + one watchlist row (discipline rule, not a setup)')],
      ['"No Indicator, 2 Lines Only" (daily high/low)', ['two-lines', 'pdh', 'pdl'], builder],
      ['"Coin Flip Strategy" (random entry + strict 1:2 R:R — money management beats entries)', ['coin-flip', 'coin'], tool('setups:backtest', 'Coin-flip baseline column in Backtest & rank')],
      ['"20 Pips a Day / 1% a Day Challenge"', [], info('A fixed daily target forces over-trading and oversizing on red days.'), { killer: '"1% a day" compounds to ×37 a year — no one does it; chasing it means oversizing.', noSignal: true }],
      ['"Small Account Challenge" ($10–$100 → $10k, extreme risk)', [], info('Requires 10–50% risk per trade: the expected result is a blown account.'), { killer: 'Small-account challenges need all-in risk per trade; most end at zero.', noSignal: true }],
    ],
  },
  {
    list: 'C',
    section: 2,
    title: 'Influencer / community models',
    rows: [
      ['ICT variants — 2022 Mentorship Model, Unicorn model, Breaker + FVG, Turtle Soup + FVG, SMT Divergence (NQ vs ES, EURUSD vs GBPUSD)', ['ict-2022', 'unicorn', 'smt', 'breaker', 'ict'], tool('setups:peers', 'Peer pairs for SMT divergence (Setups → Watchlist)')],
      ['CRT Candle Range Theory (HTF candle high/low, trade the sweep back into range)', ['crt', 'candle-range'], builder, { survival: true }],
      ['TTrades Fractal Model / "Model 1"', ['ttrades', 'fractal-model', 'model-1'], builder, { not: ['alligator'] }],
      ['MMXM (market maker buy/sell model)', ['mmxm', 'market-maker'], builder],
      ['AMD on every timeframe', ['amd', 'power-of-3', 'po3'], builder],
      ['Liquidity Inducement / IDM', ['idm', 'inducement'], builder],
      ['Mitigation / Breaker / Rejection blocks', ['mitigation', 'breaker', 'rejection-block', 'order-block'], builder],
      ['Malaysian SnR (wick-to-body S/R)', ['malaysian', 'msnr'], builder],
      ['Quasimodo + liquidity (QML)', ['qml', 'quasimodo'], builder],
      ['Session Liquidity Raid (Asia high/low sweep → London reversal)', ['asia-sweep', 'asian-sweep', 'liquidity-raid', 'session-raid', 'sweep-session'], builder, { survival: true }],
      ['Stacey Burke "Three Levels" / pump & dump days', ['three-levels', 'burke'], builder],
      ['Daily bias from previous day candle (PDH/PDL draw on liquidity)', ['daily-bias', 'pdh-pdl-sweep', 'pdh'], builder, { survival: true }],
      ['Silver Bullet 10–11 NY', ['silver-bullet'], builder],
      ['Judas Swing at London open', ['judas'], builder],
      ['Weekly profile templates (e.g. "Classic Tuesday low of the week")', ['weekly-profile', 'tuesday-low'], builder, { not: ['turnaround'] }],
    ],
  },
  {
    list: 'C',
    section: 3,
    title: 'Gold (XAUUSD)',
    rows: [
      ['Gold 1M/5M NY-session scalping', ['gold-ny', 'gold-scalp'], tool('setups:watchlist', 'Watchlist row hyperliquid xyz:GOLD 1m/5m + session filter'), { caution: 'Gold 1M scalps are cost-sensitive; check expectancy after spread.' }],
      ['Gold Asian range breakout', ['gold-asia', 'gold-asian'], tool('setups:watchlist', 'Watchlist row xyz:GOLD + London breakout')],
      ['Gold 50-pip daily target', ['gold-50', '50-pip'], info('A fixed daily target is not an edge; the monitor uses structure / R-multiple targets.')],
      ['Gold buy-only (2024–26 bull trend)', [], tool('setups:htf', 'HTF trend filter (longs only above the HTF EMA)')],
      ['Gold signal groups with TP1/TP2/TP3 ladders', [], info('Signal groups are not supported; the monitor issues its own TP1/TP2/TP3 ladders with sizes and a verifiable record.')],
    ],
  },
  {
    list: 'C',
    section: 4,
    title: 'Indicator bundles',
    rows: [
      ['"Buy/Sell Signal No Repaint" (often repaints)', [], tool('setups:backtest', 'Repaint check column in Backtest & rank'), { caution: 'Repainting indicators move past signals; their backtests look perfect and trade badly.' }],
      ['UT Bot Alerts + Heikin Ashi', ['ut-bot', 'utbot'], builder, { survival: true }],
      ['SuperTrend + EMA 200 + RSI', ['supertrend-ema', 'supertrend-ema200', 'supertrend'], builder],
      ['LuxAlgo / Smart Money Concepts indicator setups', ['luxalgo', 'bos-choch', 'smc'], info('Proprietary scripts; the SMC detectors cover the same concepts.')],
      ['Half Trend + Hull Suite', ['half-trend', 'halftrend', 'hull', 'hma'], builder],
      ['Squeeze Momentum (LazyBear)', ['squeeze-momentum', 'lazybear', 'ttm-squeeze', 'squeeze'], builder, { survival: true }],
      ['VuManChu Cipher B', ['cipher-b', 'vumanchu', 'wavetrend'], builder],
      ['Fibonacci 0.618 golden pocket entries', ['golden-pocket', 'fib-retracement'], builder],
      ['Market Cipher dots', ['market-cipher', 'cipher', 'wavetrend'], builder],
      ['Trendline breakout + volume spike', ['trendline-volume', 'trendline'], builder],
    ],
  },
  {
    list: 'C',
    section: 5,
    title: 'Crypto Twitter',
    rows: [
      ['Buy the golden pocket, short the deviation', ['golden-pocket', 'deviation'], builder],
      ['Range high/low/deviation (SFP)', ['range-deviation', 'sfp'], builder],
      ['Bull Market Support Band (weekly 20 SMA + 21 EMA)', ['bmsb', 'support-band'], tool('setups:watchlist', 'Watchlist rows on 1d (weekly band context)')],
      ['Pi Cycle Top / 2-Year MA Multiplier', ['pi-cycle', '2y-ma'], tool('tab:onchainTab', 'On-chain tab (cycle context)')],
      ['Altseason rotation BTC→ETH→large→mid→memes', [], tool('tab:quantTab', 'Quant tab (rotation / momentum)')],
      ['Narrative front-running', [], info('Narratives are qualitative; no data source.')],
      ['Airdrop/points farming', [], info('Not a chart setup.')],
      ['Listing pump plays', [], info('No listing-calendar data; extreme slippage and dump risk.'), { caution: 'Listing pumps reverse violently; most buyers are exit liquidity.' }],
      ['Memecoin trenching (gambling)', [], info('Not supported: gambling, rug pulls, MEV.'), { killer: 'Memecoin trenching is gambling against insiders and bots.', noSignal: true }],
      ['Copytrading whale/KOL wallets', [], info('Wallet / KOL copy trading is not supported; KOLs often sell into their followers.')],
      ['Perp DEX 50–100x leverage plays', [], info('The monitor sizes by % risk; 50–100× leverage means a 1–2% move liquidates.'), { killer: '50–100× leverage: a normal wick liquidates the position.', noSignal: true }],
      ['Funding flip short squeeze', ['funding-flip', 'funding'], tool('tab:positioningTab', 'Position tab (funding & OI)')],
    ],
  },
  {
    list: 'C',
    section: 6,
    title: 'Options social',
    rows: [
      ['0DTE SPX scalping (very high risk)', [], opt('iron-fly', 'Options payoff builder (days ≈ 0.3)'), { killer: '0DTE lottos: premium goes to zero in hours on most days.', noSignal: true }],
      ['WSB YOLO calls', [], opt('long-call'), { killer: 'YOLO calls: all-in, short-dated, OTM — the expected value is the premium lost.', noSignal: true }],
      ['Earnings lotto', [], opt('long-straddle', 'Options payoff builder (set IV after event)'), { killer: 'Earnings lottos lose to IV crush even when the direction is right.', noSignal: true }],
      ['Selling puts for income / wheel', [], opt('wheel-csp'), { survival: true }],
      ['Theta gang', [], opt('short-strangle'), { caution: 'Short premium wins often and loses big; define risk (iron condor) and size by max loss.' }],
      ['Unusual options activity following', [], tool('tab:optionsTab', 'Options tab (Deribit chain); equity flow data not available')],
      ['Gamma squeeze hunting', [], tool('tab:optionsTab', 'Options tab (GEX)')],
      ['GEX levels for SPX', [], tool('tab:optionsTab', 'Options tab (GEX — Deribit crypto; SPX chain not available)')],
    ],
  },
  {
    list: 'C',
    section: 7,
    title: 'Binary / synthetic social',
    rows: [
      ['Pocket Option / Quotex 1-minute', [], info('No integration: these platforms have no public API, and credential-based clients break their terms.'), { killer: 'Unregulated brokers, payout below fair odds, 1-minute noise.', noSignal: true }],
      ['OTC market strategy (weekend OTC charts)', [], info('OTC charts are the broker’s own price feed — not a market.'), { killer: 'Weekend OTC prices come from the broker, which is your counterparty.', noSignal: true }],
      ['Candle colour / next-candle prediction', [], info('Next-candle colour on short timeframes is ~50/50 noise; the payout ratio makes it negative.'), { killer: 'Candle-colour prediction is a coin flip with a house edge.', noSignal: true }],
      ['Martingale 3-step recovery', [], tool('money:staking', 'Staking simulator + risk of ruin (Money & risk)'), { killer: KILL_MARTI, noSignal: true }],
      ['Signal bot / AI signal bot sales', [], info('Selling signals is the business model; verify any claim with the backtester and the claim checker.'), { killer: 'Signal-bot sellers profit from subscriptions, not trading.', noSignal: true }],
      ['Deriv Over/Under & Even/Odd XML bots', [], tool('deriv-digits', 'Deriv digit stats (Setups → Deriv digits)'), { caution: 'Digits are uniform random; XML bots usually add martingale recovery.' }],
      ['Boom 1000 / Crash 500 spike catcher', ['boom', 'crash'], builder],
      ['V75 sniper entries', ['deriv-vol-trend', 'v75', 'volatility-75'], builder],
    ],
  },
  {
    list: 'C',
    section: 8,
    title: 'Lifestyle & funded-trader',
    rows: [
      ['Prop passing — "pass in 2 days", lot-size hacks, hedging across two prop accounts (usually banned)', [], tool('money:prop', 'Prop-firm rules tracker (Money & risk)'), { killer: 'Hedging across prop accounts is banned by prop firms and voids payouts; lot-size hacks breach consistency rules.', noSignal: true }],
      ['Trade only 1 hour a day', [], tool('setups:session', 'Session window filter in Setups → Settings')],
      ['Set-and-forget swing', [], tool('preset:swing', 'Swing preset (Strategies)'), { survival: true }],
      ['News straddle with pending orders', ['news'], tool('tab:calendarTab', 'Calendar tab + straddle in the options builder'), { caution: 'Pending-order straddles get slipped both ways on news spikes.' }],
      ['Copy my trades / signal subscriptions / mirror', [], info('Not supported. "Send USDT and we trade for you" is a scam pattern.'), { killer: '"Copy my trades" / "send USDT" account management is a common scam.', noSignal: true }],
      ['"AI bot that prints money" / ChatGPT bots', [], info('No bot prints money; ask for a verifiable, costs-included track record.'), { killer: '"AI bot that prints money" is marketing, usually martingale/grid underneath.', noSignal: true }],
      ['"Arbitrage bot guaranteed returns" (almost always a scam)', [], tool('tab:arbDeskTab', 'Arb & Vol tab shows real (small, competitive) spreads'), { killer: '"Guaranteed returns" from an arbitrage bot is almost always a scam.', noSignal: true }],
    ],
  },
  {
    list: 'C',
    section: 9,
    title: 'Social sentiment & meme',
    rows: [
      ['Inverse Cramer / inverse WSB', [], info('No data source for media calls; anecdotal.')],
      ['Trending on StockTwits/Reddit', [], info('No social data source.')],
      ['Elon tweet trading', [], info('No social data source; reaction trades are pure latency games.')],
      ['Congress / Pelosi tracker', [], info('Disclosures arrive weeks late; copy trading is not supported.')],
      ['Google Trends spike = top', [], info('No search-trend data source.')],
      ['Fear & Greed extremes contrarian', [], tool('tab:onchainTab', 'On-chain tab (sentiment context)')],
    ],
  },
  {
    // Short order-flow videos the user brought in (generic ideas, re-implemented from the on-screen rules).
    list: 'C',
    section: 10,
    title: 'Social videos (order flow)',
    rows: [
      ['Heavy absorption at an HVN reversal (video 1)', ['absorption-hvn'], tool('tab:tapeTab', 'Big prints + HVN Profile overlays')],
      ['HVN level test + absorption confirmation (video 2)', ['hvn-test-absorption'], tool('tab:tapeTab', 'Big prints + HVN Profile overlays')],
      ['Footprint absorption, delta divergence + max delta (@sierachart video)', ['footprint-delta-absorption'], tool('tab:tapeTab', 'Footprint / delta tools')],
    ],
  },
];

const slug = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);

export const PLAYBOOK: PlayItem[] = SECTIONS.flatMap((sec) =>
  sec.rows.map(([name, hints, fallback, extra], k) => ({
    id: `${sec.list.toLowerCase()}${sec.section}-${k + 1}-${slug(name)}`,
    list: sec.list,
    section: sec.section,
    sectionTitle: sec.title,
    name,
    hints,
    fallback,
    ...(extra ?? {}),
  })),
);

export const PLAYBOOK_SECTIONS = SECTIONS.map((s) => ({ list: s.list, section: s.section, title: s.title, count: s.rows.length }));

export const WHAT_HOLDS_UP =
  'Higher survival: trend following with risk management, swing trading key levels, breakout/ORB with filters, wheel/credit spreads sized correctly, index DCA. Account killers: martingale, unhedged grids, overleveraged scalping, 1M binary signals without a verified edge. The edge comes from position sizing (≤ 1–2% risk), a stop on every trade, positive expectancy proven by backtest, and discipline.';

/** The user's social-media red flags (LIST C). */
export const RED_FLAGS: string[] = [
  '90–100% win-rate / "never loses" claims — a win rate is meaningless without the reward:risk (use the claim checker).',
  'Cherry-picked or repainting backtests — check the repaint column and rank against the coin-flip baseline.',
  'Lifestyle marketing where the income is courses, signals or IB rebates, not trading.',
  'Martingale / grid recovery dressed up as "AI" or "smart recovery".',
  '"Guaranteed returns", "account management", "send USDT and we trade for you" = scams.',
  'Binary / OTC platforms with unregulated price feeds (the broker is your counterparty).',
];

export const WORTH_TESTING = 'Worth testing (rule-based): CRT; ORB on NQ/ES and gold; Asian range sweep → London reversal; UT Bot + Heikin Ashi; Squeeze momentum; previous-day high/low sweeps; Connors RSI-2; order-flow videos: absorption at HVN, HVN test + absorption confirmation, footprint delta absorption.';

/** Hint groups of the "Social: worth testing" preset (one per item of the user's list). */
const SOCIAL_WORTH: Array<{ hints: string[]; not?: string[] }> = [
  { hints: ['crt', 'candle-range'] },
  { hints: ['nq-es-orb', '5m-orb', 'gold-orb', 'sess-orb', 'orb'], not: ['fade'] },
  { hints: ['asia-sweep', 'asian-sweep', 'liquidity-raid', 'session-raid', 'london'] },
  { hints: ['ut-bot', 'utbot', 'heikin'] },
  { hints: ['squeeze-momentum', 'lazybear', 'ttm-squeeze', 'squeeze'] },
  { hints: ['pdh-pdl-sweep', 'pdh', 'pdl'] },
  { hints: ['connors', 'rsi2', 'rsi-2'] },
  // Order-flow videos (LIST C §10).
  { hints: ['absorption-hvn'] },
  { hints: ['hvn-test-absorption'] },
  { hints: ['footprint-delta-absorption'] },
];

/** Detectors matching a never-a-signal item (list C account killers / scams): they can never be enabled. */
export function playbookBlocked(detectors: readonly Detector[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const it of PLAYBOOK) if (it.noSignal && it.hints.length) for (const d of matchAllDetectors(it, detectors)) out.set(d.id, it.killer ?? it.name);
  return out;
}

// ── Resolution ───────────────────────────────────────────────────────────────

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-');

/** First detector matching one of the hints (by id or name), honouring `not`. */
export function matchDetector(hints: readonly string[], not: readonly string[] | undefined, detectors: readonly Detector[]): Detector | undefined {
  for (const h of hints) {
    const hn = norm(h);
    for (const d of detectors) {
      const id = norm(d.id);
      const name = norm(d.name);
      const hit = id === hn || id.includes(hn) || name.includes(hn);
      if (!hit) continue;
      if (not?.some((x) => id.includes(norm(x)) || name.includes(norm(x)))) continue;
      return d;
    }
  }
  return undefined;
}

/** Every detector matching an item's hints (for "+n more" in the UI). */
export function matchAllDetectors(it: PlayItem, detectors: readonly Detector[]): Detector[] {
  if (!it.hints.length) return [];
  const out: Detector[] = [];
  for (const d of detectors) if (matchDetector(it.hints, it.not, [d])) out.push(d);
  const first = matchDetector(it.hints, it.not, detectors);
  return first ? [first, ...out.filter((d) => d !== first)] : out;
}

export function resolveItem(it: PlayItem, detectors: readonly Detector[]): Resolved {
  const d = it.hints.length ? matchDetector(it.hints, it.not, detectors) : undefined;
  return d ? { kind: 'detector', detector: d } : it.fallback;
}

// ── Presets ──────────────────────────────────────────────────────────────────

export const PRESETS: Array<{ id: string; name: string; desc: string }> = [
  { id: 'survival', name: 'Higher-survival set', desc: 'Trend following, key-level swing, breakout / ORB with filters (from "what holds up").' },
  { id: 'scalper', name: 'Scalper', desc: 'Detectors tagged for scalping (keep risk ≤ 1%; costs matter).' },
  { id: 'swing', name: 'Swing', desc: 'Swing / position detectors.' },
  { id: 'orderflow', name: 'Order flow', desc: 'Order-flow detectors: absorption (at HVN, HVN test, footprint delta), delta / CVD divergence, order-flow scalp. Best on exact footprints (real trades).' },
  { id: 'smc', name: 'SMC/ICT', desc: 'Order blocks, FVG, BOS/CHoCH, sweeps, ICT models, Wyckoff.' },
  { id: 'deriv', name: 'Deriv synthetics', desc: 'Detectors for Deriv synthetic indices.' },
  { id: 'social', name: 'Social: worth testing', desc: 'CRT, ORB (NQ/ES, gold), Asian sweep → London reversal, UT Bot + Heikin Ashi, Squeeze momentum, PDH/PDL sweeps, Connors RSI-2 — enables and batch-ranks them.' },
];

/**
 * Detectors that resolve to an account-killer item of the user's list (e.g. 1-minute Rise/Fall), whatever their
 * own risk class says — the UI shows the red warning for these too and presets never include them.
 */
export function playbookKillers(detectors: readonly Detector[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const it of PLAYBOOK) {
    if (!it.killer || !it.hints.length) continue;
    for (const d of matchAllDetectors(it, detectors)) out.set(d.id, it.killer);
  }
  return out;
}

/** Detector ids of a preset (never includes account killers — by risk class or by the playbook). */
export function presetIds(preset: string, detectors: readonly Detector[]): string[] {
  const pk = playbookKillers(detectors);
  // Never account killers; never the coin-flip control (it exists for the ranking only).
  const safe = detectors.filter((d) => d.risk !== 'account-killer' && !pk.has(d.id) && !/coin.?flip/i.test(d.id));
  const fam = (d: Detector) => d.family.toLowerCase();
  let pick: Detector[];
  switch (preset) {
    case 'survival': {
      const ids = new Set<string>();
      for (const it of PLAYBOOK) {
        if (!it.survival || !it.hints.length) continue;
        const d = matchDetector(it.hints, it.not, safe);
        if (d) ids.add(d.id);
      }
      // Plus anything whose family is trend following / breakout and that is not 'elevated' risk.
      for (const d of safe) if (d.risk === 'normal' && /trend|breakout|session/i.test(d.family) && d.style.some((s) => s === 'swing' || s === 'day')) ids.add(d.id);
      return [...ids];
    }
    case 'scalper':
      pick = safe.filter((d) => d.style.includes('scalp'));
      break;
    case 'swing':
      pick = safe.filter((d) => d.style.includes('swing') || d.style.includes('position'));
      break;
    case 'smc':
      pick = safe.filter((d) => /smc|ict|wyckoff|liquidity|supply/i.test(fam(d)) || /order-block|fvg|bos|choch|sweep|silver|ote|judas|wyckoff/i.test(d.id));
      break;
    case 'orderflow':
      pick = safe.filter((d) => /order.?flow/i.test(fam(d)) || /absorption|^of_|^fut_of_|delta|cvd/i.test(d.id));
      break;
    case 'deriv':
      pick = safe.filter((d) => d.venues?.includes('deriv') || /deriv|synthetic/i.test(fam(d)));
      break;
    case 'social': {
      const ids = new Set<string>();
      for (const g of SOCIAL_WORTH) for (const d of safe) if (matchDetector(g.hints, g.not, [d])) ids.add(d.id);
      return [...ids];
    }
    default:
      pick = [];
  }
  return pick.map((d) => d.id);
}
