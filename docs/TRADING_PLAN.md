# TradeMax trading plan: one page

Not financial advice. No plan guarantees a win. This plan only lets you trade setups that made money in testing,
and makes you confirm them yourself in PAPER before you risk money.
Numbers come from `src/setups/verifiedStudy.json` (study of 2026-10-31).
"New data" means the last 30% of history, which was not used to pick the strategy.
R is the amount you risk on one trade.

## Before every trade: 5 checks (all must be YES)

1. **Strategy:** is this a strategy from the list below, on its exact market and timeframe, with "Verified only" ON?
2. **Signal:** did the strategy itself fire on a CLOSED candle? (Callouts, Stops Tracker and the scanners do not count.)
3. **Location:** is price clear of a strong opposite XRay zone, POC or value edge? (If it's about to run into one, skip.)
4. **Risk:** is the stop the strategy's own stop, with 0.5–1% of the account at risk?
5. **Day:** am I above −3R for the day, and is this not a revenge trade after a loss?

## What to trade

**Tier 1:** held up on new data (15+ new trades, avg > +0.2R). Paper 30 trades, then go live small.
**Tier 2:** held up, but the edge is thin (+0.05 to +0.2R). Paper only, or the smallest size.
**Watch:** strong but fewer than 15 new trades. Paper only until there are more trades.

### Deriv synthetics

| Tier | Strategy | Market | TF | New trades | Win | Avg |
|---|---|---|---|---|---|---|
| 1 | Naked HL / LH continuation | BOOM1000 | 5m | 22 | 86% | +0.49R |
| 1 | Morning / evening star | BOOM1000 | 5m | 28 | 89% | +0.38R |
| 1 | Morning / evening star | CRASH1000 | 5m | 18 | 78% | +0.34R |
| 1 | EMA 9/21 crossover | CRASH1000 | 5m | 16 | 75% | +0.28R |
| 1 | AMD on any timeframe | R_100 | 5m | 18 | 83% | +0.26R |
| 1 | AMD on any timeframe | R_25 | 1h | 15 | 73% | +0.21R |
| 2 | Morning / evening star | BOOM1000 | 1h | 26 | 85% | +0.18R |
| 2 | Morning / evening star | R_10 1h · R_25 5m · CRASH500 5m | | 20–24 | 65–74% | +0.06–0.10R |
| 2 | ALMA direction | CRASH1000 | 5m | 24 | 63% | +0.09R |
| Watch | ICT 2022 mentorship model | R_75 | 5m | 10 | 90% | +0.71R |
| Watch | Head & shoulders / inverse | stpRNG | 1h | 13 | 85% | +0.35R |

### Crypto

| Tier | Strategy | Market | TF | New trades | Win | Avg |
|---|---|---|---|---|---|---|
| 1 | MFI reversal (20/80) | Bitfinex tBTCUSD | 5m | 15 | 80% | +0.28R |
| 1 | Inside bar (trend) | Hyperliquid HYPE | 1h | 15 | 80% | +0.24R |
| Watch | Short (long) the deviation | Bitfinex tBTCUSD | 5m | 11 | 73% | +0.35R |
| Watch | Short (long) the deviation | Deribit BTC-PERPETUAL | 5m | 13 | 69% | +0.19R |
| Watch | Fibonacci pivot bounce / break | Coinbase ZEC-USD | 1h | 12 | 92% | +0.41R |

### Gold (XAUUSD)

| Tier | Strategy | Market | TF | New trades | Win | Avg |
|---|---|---|---|---|---|---|
| 2 | Bull flag / micro pullback | Deriv frxXAUUSD | 5m | 24 | 63% | +0.12R |
| Watch | First pullback | Deriv frxXAUUSD | 1h | 13 | 85% | +0.40R |
| Watch | Morning / evening star | Deriv frxXAUUSD | 5m | 7 | 86% | +0.57R |

### Forex

| Tier | Strategy | Market | TF | New trades | Win | Avg |
|---|---|---|---|---|---|---|
| 2 | Naked HL / LH continuation | Deriv frxGBPUSD | 1h | 20 | 65% | +0.07R |
| Watch | London breakout (Asian range) | Deriv frxEURUSD | 1h | 14 | 79% | +0.15R |
| Watch | VuManChu Cipher B | Deriv frxAUDUSD | 5m | 8 | 88% | +0.43R |

Forex and gold have **no Tier 1 strategy yet**. Treat them as paper-only until a Watch row proves itself.

## Don't use these as entry signals (tested, no edge)

- VP callouts: Absorption 48% and Buyers take control 48%, against 51% for a random bar. Exhaustion is 56%, which is too small an edge.
- Stops Tracker stop-hunt signal: −0.35R to −1.67R per trade.
- TM Confluence scanner: −0.43R over 263 trades.
- VP Scanner: −0.01R, which is break-even.

They are still useful to READ the market: where the volume is and who is pushing. Use them for check 3 only.

## Risk and review rules

- Risk 0.5–1% per trade. At most 2 open trades. Stop for the day at −3R.
- Never move a stop further away. Never add to a loser.
- **Paper first:** 30 trades per strategy. Keep it only if your win rate and average R are close to the table.
- **Live review every 20 trades:** if a strategy is below 0R after 30+ live trades, switch it off.
- Expect losing streaks. Even an 80% strategy will have runs of 3–4 losses.
