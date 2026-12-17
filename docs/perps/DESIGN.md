# TradeMax Perps — design (before any implementation code)

Status: **design for review**. Nothing here is built yet. No real-money code ships until the reviews in §12 are done.

Scope: a long/short perpetual-futures module for the Coin tab's memecoin discovery platform (the existing `src/coin/*`
pipeline, scoring and scanners), for personal use first, extensible later.

---

## 0. The decision that shapes everything: where the other side of each trade comes from

A perpetual position is a contract between two parties. Whoever is short needs someone long (and vice versa), plus a
price everyone trusts, plus collateral that pays the winner. A decentralised design can't skip any of these.

**Two kinds of DEX.** *Swap* DEXes (Uniswap, Raydium, PumpSwap, where the platform's memecoins trade) only let you buy
and sell coins you hold: no shorts, no leverage. Shorting on a swap DEX needs a lending market to borrow the coin first,
and fresh memecoins have none. *Perpetual* DEXes (Hyperliquid, dYdX v4, GMX v2, Drift, Jupiter Perps) are decentralised
exchanges built for longs and shorts. Your wallet signs, the exchange never holds your keys, and settlement happens on a
chain. So "use a DEX" for long/short means a **perp DEX**.

What the data shows (Hyperliquid public `metaAndAssetCtxs`, checked 2026-12-16):

| | |
|---|---|
| Perp markets listed on Hyperliquid (the largest perp DEX) | 179 |
| …of which under $1M traded in 24 h | 118 |
| Established memes listed (24 h volume) | FARTCOIN $8.1M, TRUMP $8.3M, PUMP $11.3M, DOGE $7.1M, kPEPE $5.4M, WIF $1.7M, kBONK $0.7M, POPCAT $0.1M, BRETT ≈$0 … |
| Established memes NOT listed | MOG, MEW, AI16Z, CHILLGUY, ZEREBRO, FWOG |
| Newly launched coins the platform discovers (hours–weeks old) | **none** have a perp market anywhere |

So the options (spec §8) are:

| Option | Real counterparties | Trusted price | Verdict |
|---|---|---|---|
| **A. Integrate an established perp DEX (Hyperliquid first; adapter for others)** | Yes: its order book / pool and market makers | The DEX's own oracle + mark | **Recommended.** Real, non-custodial, settles on chain. Covers established memes only. |
| B. Own contracts + liquidity-provider vault (GMX-style) | Only the LPs who deposit. For personal use, *you* are the LP: every profit is your own loss | Needs an oracle the coin doesn't have | Useful only as a **local test system**. Mainnet would need LPs, an audit and an insurance fund, and probably a licence to offer it to others. |
| C. Own on-chain order book | Only if other traders show up | Same oracle gap | Not viable for one user |

Why own markets on fresh memecoins are dangerous, not just hard: thin-token oracle manipulation is the classic way perp
protocols get drained. Two examples: Mango Markets (Oct 2022, ≈$114M, its own MNGO price pumped to borrow against), and
Hyperliquid's own JELLY market (Mar 2025: a squeeze on a thin token threatened the HLP vault, and validators delisted the
market and settled it at a chosen price). Spec §5 already rules this out: no reliable independent price, no market.

**Recommended architecture:** Option A for real trading, behind a `PerpVenue` adapter so another perp DEX can be added
if Hyperliquid isn't available to you. Plus an optional Option B *local-only* contract suite (Anvil test chain, mock
USDC, mock oracle) for learning and testing the accounting.

Perp DEX alternatives to verify live before choosing (coverage changes often; not checked here):

| DEX | Chain | Model | Memecoin coverage to verify |
|---|---|---|---|
| Hyperliquid | own L1 (USDC via Arbitrum) | order book | broadest (table above) |
| dYdX v4 | own Cosmos chain | order book, permissionless markets | some memes, liquidity varies |
| GMX v2 | Arbitrum / Avalanche | oracle + LP pools | a few large memes |
| Drift | Solana | hybrid order book / AMM | a few Solana memes |
| Jupiter Perps | Solana | LP pool | majors only (SOL/ETH/BTC) |

Each venue's terms restrict some countries; check yours before connecting.

---

## 1. System architecture

```mermaid
flowchart LR
  subgraph Browser["TradeMax page (user's browser)"]
    D[Coin tab discovery<br/>existing src/coin/*] --> E[Eligibility service]
    E --> T[Perps terminal<br/>order ticket · positions · P&L · funding · withdrawals]
    W[Wallet bridge<br/>existing src/coin/wallet.ts] -->|EIP-712 user signatures| T
    A[Agent key<br/>trade-only, encrypted vault] -->|signs orders| T
  end
  subgraph Server["TradeMax server (existing Node, per-user)"]
    MD[Market-data + oracle monitor]
    RM[Risk monitor + alerts]
    LG[(Ledger + reconciliation<br/>SQLite per user)]
    IX[Event indexer<br/>fills · funding · ledger updates]
  end
  subgraph HL["Perp DEX (Hyperliquid first)"]
    OB[Order book + matching]
    OR[Validator oracle · mark price]
    CL[Clearinghouse<br/>margin · funding · liquidation]
    BR[Arbitrum bridge<br/>USDC deposit / withdraw]
  end
  T -->|signed actions| OB
  MD --> OR
  IX --> CL
  IX --> LG
  RM --> LG
  W -->|USDC deposit tx| BR
```

Off-chain parts sit on the existing TradeMax server (same per-user workspace model as `server/userBroker.ts`). They
**observe and explain**; the DEX's clearinghouse is the source of truth for balances and positions.

## 2. Smart-contract architecture

**Option A (real trading): no contracts of our own.** Settlement contracts are the DEX's (on Hyperliquid: the HyperCore
clearinghouse for margin, funding and liquidations, plus the USDC bridge contract on Arbitrum). A vault of ours in front
of it would *add* custody risk and stop being non-custodial.

**Option B (local test suite only), Solidity + Foundry:**

| Contract | Job |
|---|---|
| `CollateralVault` | Holds mock USDC per account; `deposit`, `withdraw` (only free collateral), reentrancy guard, pausable |
| `PerpEngine` | Markets, positions (size, entry, margin), open/increase/reduce/close/reverse, realised P&L, fees |
| `MarginLib` | Initial / maintenance margin, account equity, health factor (pure library) |
| `FundingModule` | Cumulative funding index per market; settles on every position touch |
| `OracleAdapter` | Median of ≥ 3 signed sources, staleness, max deviation, circuit breaker |
| `Liquidator` | Permissionless `liquidate(account)` when equity < maintenance; penalty to the insurance fund |
| `LPVault` | The counterparty pool (Option B's only liquidity source); LP shares, P&L, OI caps |
| `Governance` | Roles (`PAUSER`, `MARKET_ADMIN`), timelock, emergency pause |

**As built (`contracts/`, local only):** vault, engine, margin, funding and liquidation are one `Clearinghouse.sol`
shared by two venues, so options B and C use the same accounts and rules:

- `LPVault.sol` (B): the pool is the counterparty; price = oracle ± spread ± exposure impact; exposure cap 50 % of
  pool equity; funding is paid by the side the pool is against.
- `OrderBook.sol` (C): on-chain limit book, trader against trader at the maker's price. Resting orders with no margin
  or a stale price are cancelled when reached. Funding = last-trade premium over 8 h.
- `OracleAdapter.sol`: median of ≥ 3 reporters, 120 s staleness, 2 % agreement, 15 % jump circuit breaker. A market
  can't be listed without a healthy price.
- Rules enforced on-chain:
  - every fill must settle within 3 % of the oracle;
  - withdrawable = collateral − funding + losses only − initial margin;
  - rounding always favours the system;
  - bad debt is recorded and freezes the system;
  - every contract refuses any chain but 31337.
- `Admin.sol` provides admin, pauser and pause. The timelock is not built yet.
- Run with `cd contracts && forge test`. 20 tests, including a fuzz test asserting that USDC held ≥ Σ account equity.
  Deploy with `anvil` + `forge script script/Local.s.sol --rpc-url http://127.0.0.1:8545 --broadcast --unlocked
  --sender 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266`.

## 3. Trading lifecycle (Option A, Hyperliquid)

```mermaid
sequenceDiagram
  participant U as User wallet
  participant P as TradeMax page
  participant S as TradeMax server
  participant H as Perp DEX
  U->>H: 1. Deposit USDC (Arbitrum bridge tx, signed in wallet)
  U->>H: 2. approveAgent (EIP-712, signed in wallet, once)
  P->>P: 3. Eligibility + pre-trade risk check (margin, liq price, size limits)
  P->>H: 4. order (agent-signed): limit/market(IOC)/stop/TP, reduce-only flag
  H-->>P: 5. resting / filled / rejected
  H-->>S: 6. fills, funding, liquidations (ws userEvents + info polling)
  S->>S: 7. ledger entries + reconcile with clearinghouseState
  P->>H: 8. close / partial close / reverse (agent-signed)
  U->>H: 9. withdraw (EIP-712, signed in wallet; agent CANNOT withdraw)
  H-->>U: 10. USDC arrives on Arbitrum (validators settle, ≈ minutes)
```

Order types map onto DEX primitives: market = aggressive limit IOC with slippage cap; limit (GTC / post-only);
stop-loss / take-profit = trigger orders attached to the position; reduce-only flag; partial close = reduce-only order
for part of the size; reversal = one order of 2× size (shown as two ledger events); cancel by order id or client order
id (`cloid`).

## 4. Position accounting model

A position is **derived**, never stored as the truth: the DEX's account state is authoritative, and the local copy is
rebuilt from fills and checked against it.

| Field | Source |
|---|---|
| positionId | `market:wallet:openedAt` (a new id each time size crosses 0) |
| wallet, market, direction | DEX |
| size, entryPrice | DEX (`szi`, `entryPx`); rebuilt locally from fills (volume-weighted) |
| markPrice | DEX mark (`markPx`) |
| collateral (margin used) | DEX (`marginUsed`; cross or isolated) |
| unrealisedPnl | `size × (mark − entry)` = DEX `unrealizedPnl` |
| realisedPnl | Σ closed fills' `closedPnl` |
| fees | Σ fill `fee` |
| funding | Σ funding deltas for the market |
| status | open · closed · liquidated |

Invariant (checked on every reconcile): rebuilt size, entry and realised P&L equal the DEX's, to its rounding. A
mismatch raises a "reconciliation break" alert and blocks new orders from TradeMax until it's explained.

## 5. Collateral and settlement model

- Collateral: **USDC** on Hyperliquid (it margins in USDC). USDT would need a swap first, so it isn't collateral there;
  other venues may accept USDT.
- Balances shown, each with its source:
  - account value (DEX `accountValue`);
  - margin locked (`totalMarginUsed`);
  - **withdrawable** (DEX `withdrawable`). This is the only number the Withdraw button may use. It already nets
    unrealised P&L and margin, so unrealised profit is never shown as withdrawable.
- Profit states (spec §9):
  1. unrealised = position open;
  2. realised = closed fills booked by the DEX;
  3. withdrawable = after margin, as the DEX reports it;
  4. withdrawn = confirmed on chain, with a tx hash.

## 6. Oracle architecture

The DEX's own oracle settles Option A. TradeMax adds an **independent monitor** that never settles anything but can
stop TradeMax from sending orders:

- Sources: DEX oracle + mark; CEX spot (Binance/Bybit/OKX public tickers via the existing ccxt feeds); swap-DEX pool
  price (existing DexScreener / pool readers).
- Checks: staleness (source silent > N s), outliers (source vs median > X %), mark vs index divergence, oracle gaps.
- Index = median of live sources; stored as 1-min history per market.
- Action: if `|mark − independent median| > threshold`, or fewer than 2 independent live sources, the market goes
  **Suspended in TradeMax**. Reduce-only orders stay allowed; the position itself remains on the DEX.

## 7. Liquidity architecture

Option A only. Counterparties are the DEX's order book (market makers and other traders) and its liquidity vault (HLP
on Hyperliquid). Liquidity per market is measured live from L2 depth: the cost to move 0.5 % / 1 % / 2 %, 24 h volume
and open interest. TradeMax caps order size to a fraction of the depth inside 1 % (e.g. 10 %). Documented risks:
- DEX insolvency or vault losses;
- a validator intervention like JELLY;
- the bridge;
- chain halts;
- auto-deleveraging (ADL) when liquidations can't be absorbed.

No simulated fills: paper mode says PAPER on every screen and never reports a paper fill as a trade.

## 8. Risk-management specification

| Check | Rule | When |
|---|---|---|
| Eligibility | market listed on the DEX · ≥ 2 independent live prices · 24 h volume ≥ $1M · depth-1 % ≥ $50k · max leverage known | before showing Trade |
| Initial margin | `size × price / leverage ≤ free collateral`; the DEX's own check is final | pre-trade |
| Liquidation distance | show the liquidation price; refuse if it is closer than k × ATR (user-set) | pre-trade |
| Size cap | ≤ 10 % of depth inside 1 %, ≤ user max notional | pre-trade |
| Daily loss limit | realised + unrealised today ≤ limit, else reduce-only | continuous |
| Maintenance watch | alert at margin ratio 50 % / 75 % / 90 % (Telegram / WhatsApp via existing notify) | continuous |
| Oracle failure | §6 suspension | continuous |
| Funding drain | alert when funding over the next 8 h exceeds X % of margin | hourly |
| Reconciliation | §4 invariant | after every fill and every 60 s |
| DEX health | API errors, stale data, chain halt: reduce-only + alert | continuous |

Every status carries its reason in plain words (for example "Suspended: Binance price 3.4 % away from mark, limit 2 %").
TradeMax never edits a balance; it only displays the DEX's numbers and its own ledger of them.

## 9. Database schema (SQLite per user; Postgres only if this becomes multi-user)

```sql
markets(id TEXT PK, venue TEXT, symbol TEXT, token_chain TEXT, token_address TEXT, max_lev INT, eligible INT, reason TEXT, updated_at INT)
orders(cloid TEXT PK, venue_oid INT, market TEXT, side TEXT, type TEXT, px TEXT, sz TEXT, reduce_only INT, tif TEXT,
       trigger_px TEXT, status TEXT, reject_reason TEXT, created_at INT, updated_at INT)
fills(venue_tid INT PK, cloid TEXT, market TEXT, side TEXT, px TEXT, sz TEXT, fee TEXT, closed_pnl TEXT, dir TEXT, hash TEXT, ts INT)
funding(id TEXT PK, market TEXT, szi TEXT, rate TEXT, usdc TEXT, ts INT)
transfers(id TEXT PK, kind TEXT /* deposit|withdraw */, usdc TEXT, fee TEXT, chain_tx TEXT, status TEXT, ts INT, confirmed_at INT)
-- double entry: every event's rows sum to 0; account ∈ {wallet, dex_free, dex_margin, pnl_realised, fees, funding, withdraw_fees}
journal(id INTEGER PK, event_id TEXT, account TEXT, market TEXT, amount TEXT /* decimal string */, ts INT)
reconciliations(ts INT PK, ok INT, detail TEXT)
risk_events(id INTEGER PK, market TEXT, status TEXT, reason TEXT, ts INT)
price_ticks(market TEXT, source TEXT, ts INT, px TEXT, PRIMARY KEY(market, source, ts))
```

Amounts are decimal strings (no floats in the ledger). `event_id` points to a DEX fill, funding, transfer or tx hash,
so every balance change traces to a real event.

## 10. API specification (TradeMax server, per signed-in user)

| Channel / route | Does |
|---|---|
| `perps-markets` | eligible markets + reasons (eligibility service) |
| `perps-account` | DEX account value, margin used, withdrawable, positions (read-only) |
| `perps-history` `{kind: fills\|funding\|transfers\|orders, from, to}` | ledger reads |
| `perps-risk` | current risk statuses with reasons |
| `perps-reconcile` | run a reconciliation now |
| `perps-alerts-set` | thresholds for margin, funding and daily loss |

Orders are **not** relayed through the server: the page signs and sends them to the DEX (the agent key never leaves the
browser), then the server's indexer records the outcome. So a compromised server can't trade or withdraw.

## 11. Security threat model

| Threat | Mitigation |
|---|---|
| Backend compromise | backend holds no signing keys; orders signed in the browser; withdrawals only by the user's wallet |
| Agent-key theft (browser) | agent can trade but **cannot withdraw or transfer**; encrypted in the existing vault; revocable on the DEX; optional expiry; per-day loss limit |
| Phishing / fake typed-data | show the decoded action before every user signature; pin the DEX domain and chain ids |
| Oracle manipulation | §6 independent monitor + eligibility thresholds; never self-oracle a thin token |
| Replay | DEX nonces (ms timestamps, per-signer window); `cloid` dedupe in the ledger |
| Reentrancy / access control (Option B) | OpenZeppelin `ReentrancyGuard`, `AccessControl`, `Pausable`; checks-effects-interactions |
| Withdrawal fraud | withdraw only the DEX's `withdrawable`; destination = the connected wallet by default; typed confirmation for other addresses |
| DEX risk (insolvency, intervention, ADL, bridge) | documented in the UI; exposure cap per DEX; alerts |
| Key / seed exposure | TradeMax never asks for a seed or main private key (the existing detector refuses pasted ones) |

## 12. Testing strategy

1. **Unit** (vitest): P&L, funding, margin and liquidation-price formulas against the DEX's published examples; the
   ledger's double-entry invariant (fuzzed); eligibility rules; EIP-712 / action-hash signing against the DEX SDK's
   published test vectors.
2. **Replay**: feed recorded DEX events (fills, funding, liquidations) and assert that the rebuilt positions equal the
   recorded account state.
3. **Testnet** (Hyperliquid testnet, test USDC only): deposit → order → partial close → reverse → stop hit → withdraw,
   with reconciliation green at every step.
4. **Option B contracts** (Foundry on Anvil, mock USDC and oracle): unit tests, fuzzing, invariants (vault solvency,
   Σ trader P&L = −Σ LP P&L − fees), Slither and Echidna, then an **independent audit** before any mainnet.
5. **Go-live gate** (all required): testnet run clean for 2 weeks · reconciliation 0 breaks · threat model reviewed by
   someone other than the author · small-size mainnet trial with a hard notional cap.

---

## Stack recommendation

Use the existing TradeMax stack (TypeScript page + Node server), not a second Python/FastAPI/Next.js stack. Reasons:
- the discovery platform, wallet bridge, encrypted vault, alerts and per-user server are already TypeScript;
- one deployment stays one deployment (`docker compose`).

Components:
- `@noble/curves` / `@noble/hashes` (already in use) for agent signing and EIP-712 hashing;
- a small msgpack encoder for Hyperliquid's action hash;
- SQLite (Node built-in `node:sqlite`) for the ledger;
- WebSocket for DEX events;
- Foundry only for Option B.

Python, Postgres, Redis and The Graph add operations work with no benefit for one user. Hyperliquid isn't indexed by
The Graph, and its own info and WebSocket APIs are the event source.

## Phased plan (after you approve)

1. Eligibility service + read-only perps view (markets, depth, funding, oracle monitor). No keys, no orders.
2. Account view (connect wallet → read positions, balances, history) + ledger + reconciliation.
3. **Testnet** trading: agent approval, orders, TP/SL, close / partial / reverse, withdrawals.
4. Risk monitor + alerts.
5. Mainnet only after §12's go-live gate, with you placing every first trade yourself.
6. (Optional, any time) Option B local contract suite for learning.

Not decided by this doc, needs your call:
- **Which perp DEX** (Hyperliquid has the broadest memecoin list; check its terms allow your country).
- **Agent key:** the app generates and stores a trade-only key (needed because browser wallets won't sign Hyperliquid's
  order format directly).
- **Option B:** whether to build the local contract suite at all.
