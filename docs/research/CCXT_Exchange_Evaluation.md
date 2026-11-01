# CCXT exchanges TradeMax does not have — live evaluation (2026-10-31)

Probe: CCXT 4.5.91 (MIT), 87 exchanges not already built into TradeMax, public endpoints only (no keys), from Nigeria.
Per exchange: load markets, pick the BTC market (USDT perp first, then spot), fetch the last 50 public trades and check
every trade has a real side (buy/sell), fetch the 24 h ticker, and read CCXT Pro WebSocket support
(watchTrades / watchOrderBook / watchLiquidations). Script + raw results: scratchpad ccxt-probe/probe.cjs, probe.json.

Result: 47 pass (real side on every trade + WebSocket trades + order book), 15 fail to load/fetch (geo-block, key
required, no public trades), 18 have no WebSocket in CCXT, 1 returns trades without side (independentreserve).
Reported volumes are a rough guide only (several swap venues report contracts or inflate volume).

## Recommended (real side, WebSocket trades + book, real distinct liquidity) — 18

| Group | Exchanges | Why |
|---|---|---|
| Major CEX perps / spot | Gate, MEXC, HTX, KuCoin, KuCoin Futures, Crypto.com, BingX | Large global volume TradeMax does not see today (altcoins especially) |
| On-chain perps | dYdX, Lighter, Aster, ApeX, Backpack | Transparent books; Lighter + Aster are large |
| Regional fiat markets | Upbit, Bithumb, Coinone (KRW), Coincheck (JPY), Bitvavo (EUR), Gemini (USD), Luno (ZAR / NGN) | Distinct local liquidity (Korea premium, EUR, naira pairs on Luno) |

## Not recommended

- Clones / regional brands of venues already built in: myokx, okxus, bybitid, bybiteu, gateeu, bequant, binanceus.
- High reported volume but low-trust tier (wash-trading risk): Blofin, Toobit, WEEX, XT, Bitrue, Deepcoin.
- Tiny (< ~$1 M BTC/day): Poloniex, BitoPro, CEX.IO, HashKey, WOO, HollaEx, HitBTC, NDAX, Mode Trade, WOOFi Pro,
  Derive, BitTrade, Pacifica, Extended, GRVT, Bullish.
- No WebSocket in CCXT: bitFlyer, BTCTurk, Bitso, BTC Markets, Delta, Indodax, Mercado and others.
- Failed / unusable: bigone, blockchaincom, coinbaseinternational, onetrading, coinspot, mudrex, binanceus, cryptomus,
  latoken, zaif, zebpay, bitbank, bydfi, lbank, p2b, independentreserve (no trade side).

## Integration notes

- CCXT REST is CORS-blocked in a browser → run CCXT in the Electron main process; stream trades / books to the page
  over IPC (same pattern as the MT5 bridge and trade archives). CCXT adds ~70 MB unpacked.
- Verify each venue's side convention against live data before trusting delta.

## Built in v1.19.0

18 feeds (Feed → "More crypto (CCXT, desktop app)"). Luno was left out: its CCXT WebSocket requires an API key
("luno requires apiKey") even for public trades. Coinone and Coincheck stream live but have no candle history in CCXT.
