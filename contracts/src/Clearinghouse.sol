// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Admin, ReentrancyGuard, Bps} from "./Admin.sol";

interface IERC20 {
    function transfer(address to, uint256 v) external returns (bool);
    function transferFrom(address from, address to, uint256 v) external returns (bool);
    function balanceOf(address a) external view returns (uint256);
    function approve(address spender, uint256 v) external returns (bool);
}

interface IOracle {
    function price(bytes32 market) external view returns (uint256);
}

/// Units: USDC 6 decimals; price 8 decimals; size 18 decimals. notional (USDC) = size × px / 1e20.
library MarginLib {
    int256 internal constant SCALE = 1e20;
    /// Funding index units: px(1e8) × rate(1e18 per second) × seconds. owed (USDC) = size × Δindex / 1e38.
    int256 internal constant FUNDING_SCALE = 1e38;

    /// Rounds toward −∞, so splitting or mirroring a position can never create value (rounding favours the system).
    function notional(int256 size, uint256 px) internal pure returns (int256) {
        int256 x = size * int256(px);
        int256 q = x / SCALE;
        return (x % SCALE != 0 && x < 0) ? q - 1 : q;
    }

    /// Entry cost rounds toward +∞: a higher booked cost can only lower the trader's P&L.
    function costOf(int256 size, uint256 px) internal pure returns (int256) {
        int256 x = size * int256(px);
        int256 q = x / SCALE;
        return (x % SCALE != 0 && x > 0) ? q + 1 : q;
    }

    /// Funding owed for `size` over an index change; rounds toward +∞ (payers pay the dust, receivers lose it).
    function fundingOwed(int256 size, int256 dIndex) internal pure returns (int256) {
        int256 x = size * dIndex;
        int256 q = x / FUNDING_SCALE;
        return (x % FUNDING_SCALE != 0 && x > 0) ? q + 1 : q;
    }

    function abs(int256 x) internal pure returns (int256) {
        return x < 0 ? -x : x;
    }

    function longPart(int256 x) internal pure returns (uint256) {
        return x > 0 ? uint256(x) : 0;
    }
}

/// Collateral vault + perp engine + margin + funding + liquidation, shared by every venue (docs/perps/DESIGN.md §2):
///  - option B venue: LPVault (pool is the counterparty, oracle price + spread);
///  - option C venue: OrderBook (another trader is the counterparty, book price).
/// Every fill has two accounts, so positions and funding are zero-sum. Cross margin per account.
/// Withdrawable = collateral − funding owed + only the NEGATIVE unrealised P&L − initial margin: unrealised profit is
/// never withdrawable. A venue may only settle within bandBps of the oracle median.
/// TEST ONLY: refuses any chain but Anvil (31337); not audited.
contract Clearinghouse is Admin, ReentrancyGuard {
    using MarginLib for int256;

    address public constant INSURANCE = address(0x1F15);
    uint256 public constant MAX_MARKETS = 16;

    struct Market {
        bool listed;
        bool active; // false = reduce-only
        uint16 imBps;
        uint16 mmBps;
        uint16 liqFeeBps;
        uint16 bandBps;
        uint64 lastAccrual;
        int256 maxFundingPerSec;
        int256 fundingRate;
        int256 fundingIndex;
        uint256 longOI;
        uint256 maxLongOI;
    }

    struct Position {
        int256 size;
        int256 cost; // signed entry notional (USDC)
        int256 idx; // funding index at last settlement
    }

    IERC20 public immutable usdc;
    IOracle public immutable oracle;
    bytes32[] public marketIds;
    mapping(bytes32 => Market) public markets;
    mapping(address => int256) public collateral;
    mapping(address => mapping(bytes32 => Position)) public positions;
    mapping(address => bool) public venue;
    uint256 public badDebt;
    bool public frozen;

    event MarketListed(bytes32 indexed market);
    event MarketActive(bytes32 indexed market, bool active);
    event VenueSet(address indexed venue, bool on);
    event Deposit(address indexed account, uint256 amount);
    event Withdraw(address indexed account, uint256 amount);
    event Fill(bytes32 indexed market, address indexed taker, address indexed maker, int256 takerDelta, uint256 px, uint256 fee);
    event FundingRate(bytes32 indexed market, int256 ratePerSec);
    event Liquidated(address indexed account, address indexed liquidator, int256 penalty);
    event BadDebt(address indexed account, uint256 amount);

    error NotVenue();
    error Frozen();
    error BadParams();
    error MarketInactive(bytes32 market);
    error PriceOutOfBand(uint256 px, uint256 oraclePx);
    error Undercollateralised(address account);
    error NotLiquidatable(address account);
    error OverWithdraw(uint256 asked, uint256 free);
    error OpenInterestCap(bytes32 market);
    error TransferFailed();

    constructor(IERC20 _usdc, IOracle _oracle) localOnly {
        usdc = _usdc;
        oracle = _oracle;
    }

    // ── admin ──

    /// A market can only be listed while the oracle has a healthy multi-source price for it.
    function listMarket(
        bytes32 m,
        uint16 imBps,
        uint16 mmBps,
        uint16 liqFeeBps,
        uint16 bandBps,
        int256 maxFundingPerSec,
        uint256 maxLongOI
    ) external onlyAdmin {
        if (markets[m].listed || marketIds.length >= MAX_MARKETS) revert BadParams();
        if (mmBps == 0 || mmBps >= imBps || imBps > 1e4 || liqFeeBps >= mmBps || bandBps == 0 || bandBps > 1000) {
            revert BadParams();
        }
        if (maxFundingPerSec <= 0) revert BadParams();
        oracle.price(m);
        Market storage mk = markets[m];
        mk.listed = true;
        mk.active = true;
        mk.imBps = imBps;
        mk.mmBps = mmBps;
        mk.liqFeeBps = liqFeeBps;
        mk.bandBps = bandBps;
        mk.maxFundingPerSec = maxFundingPerSec;
        mk.maxLongOI = maxLongOI;
        mk.lastAccrual = uint64(block.timestamp);
        marketIds.push(m);
        emit MarketListed(m);
    }

    function setMarketActive(bytes32 m, bool on) external onlyAdmin {
        if (!markets[m].listed) revert BadParams();
        markets[m].active = on;
        emit MarketActive(m, on);
    }

    function setVenue(address v, bool on) external onlyAdmin {
        venue[v] = on;
        emit VenueSet(v, on);
    }

    // ── collateral ──

    function deposit(uint256 amount) external nonReentrant {
        if (amount == 0 || frozen) revert BadParams();
        if (!usdc.transferFrom(msg.sender, address(this), amount)) revert TransferFailed();
        collateral[msg.sender] += int256(amount);
        emit Deposit(msg.sender, amount);
    }

    /// Only verified free collateral: never unrealised profit, never margin in use.
    function withdraw(uint256 amount) external nonReentrant {
        if (frozen) revert Frozen();
        uint256 free = withdrawable(msg.sender);
        if (amount == 0 || amount > free) revert OverWithdraw(amount, free);
        _settleAll(msg.sender);
        collateral[msg.sender] -= int256(amount);
        if (!usdc.transfer(msg.sender, amount)) revert TransferFailed();
        emit Withdraw(msg.sender, amount);
    }

    // ── views ──

    function marketCount() external view returns (uint256) {
        return marketIds.length;
    }

    /// equity = collateral − funding + all unrealised P&L; value = collateral − funding + only the losses.
    function health(address a) public view returns (int256 equity, int256 value, int256 im, int256 mm) {
        int256 c = collateral[a];
        int256 pnlSum;
        int256 losses;
        for (uint256 i; i < marketIds.length; i++) {
            bytes32 m = marketIds[i];
            Position storage p = positions[a][m];
            if (p.size == 0) continue;
            Market storage mk = markets[m];
            uint256 px = oracle.price(m);
            c -= p.size.fundingOwed(_index(mk, px) - p.idx);
            int256 pnl = p.size.notional(px) - p.cost;
            pnlSum += pnl;
            if (pnl < 0) losses += pnl;
            int256 n = p.size.notional(px).abs();
            im += n * int256(uint256(mk.imBps)) / 1e4;
            mm += n * int256(uint256(mk.mmBps)) / 1e4;
        }
        equity = c + pnlSum;
        value = c + losses;
    }

    function withdrawable(address a) public view returns (uint256) {
        (, int256 value, int256 im,) = health(a);
        int256 w = value - im;
        return w > 0 ? uint256(w) : 0;
    }

    function unrealisedPnl(address a, bytes32 m) external view returns (int256) {
        Position storage p = positions[a][m];
        return p.size == 0 ? int256(0) : p.size.notional(oracle.price(m)) - p.cost;
    }

    // ── venue entry points ──

    /// Settles a trade between two accounts. `delta` is the taker's signed size change; the maker gets −delta.
    /// `fee` (USDC) is charged to the taker and credited to `feeTo`.
    function fill(address taker, address maker, bytes32 m, int256 delta, uint256 px, uint256 fee, address feeTo)
        external
        nonReentrant
    {
        if (!venue[msg.sender]) revert NotVenue();
        if (paused) revert IsPaused();
        if (frozen) revert Frozen();
        if (taker == maker || delta == 0 || px == 0) revert BadParams();
        Market storage mk = markets[m];
        if (!mk.listed) revert MarketInactive(m);
        uint256 opx = oracle.price(m);
        if (Bps.diff(px, opx) > mk.bandBps) revert PriceOutOfBand(px, opx);
        _accrue(mk, opx);
        bool takerUp = _apply(taker, m, mk, delta, px);
        bool makerUp = _apply(maker, m, mk, -delta, px);
        if (!mk.active && (takerUp || makerUp)) revert MarketInactive(m);
        if ((takerUp || makerUp) && mk.longOI > mk.maxLongOI) revert OpenInterestCap(m);
        if (fee > 0) {
            collateral[taker] -= int256(fee);
            collateral[feeTo] += int256(fee);
        }
        if (takerUp) _requireIM(taker);
        if (makerUp) _requireIM(maker);
        emit Fill(m, taker, maker, delta, px, fee);
    }

    function setFundingRate(bytes32 m, int256 ratePerSec) external {
        if (!venue[msg.sender]) revert NotVenue();
        Market storage mk = markets[m];
        if (!mk.listed) revert MarketInactive(m);
        _accrue(mk, oracle.price(m));
        int256 cap = mk.maxFundingPerSec;
        mk.fundingRate = ratePerSec > cap ? cap : ratePerSec < -cap ? -cap : ratePerSec;
        emit FundingRate(m, mk.fundingRate);
    }

    // ── liquidation (permissionless) ──

    /// When equity < maintenance margin, the caller takes over every position at the oracle price and gets half the
    /// penalty; the other half goes to the insurance fund. A deficit is covered by insurance; if insurance is short,
    /// the system freezes (bad debt is recorded, never hidden).
    function liquidate(address a) external nonReentrant {
        if (frozen) revert Frozen();
        address liq = msg.sender;
        if (liq == a || a == INSURANCE) revert BadParams();
        (int256 eq,,, int256 mm) = health(a);
        if (eq >= mm) revert NotLiquidatable(a);
        int256 penalty;
        for (uint256 i; i < marketIds.length; i++) {
            bytes32 m = marketIds[i];
            int256 s = positions[a][m].size;
            if (s == 0) continue;
            Market storage mk = markets[m];
            uint256 px = oracle.price(m);
            _accrue(mk, px);
            penalty += s.notional(px).abs() * int256(uint256(mk.liqFeeBps)) / 1e4;
            _apply(a, m, mk, -s, px);
            _apply(liq, m, mk, s, px);
        }
        int256 c = collateral[a];
        if (c > 0) {
            int256 pay = penalty < c ? penalty : c;
            collateral[a] = c - pay;
            collateral[liq] += pay / 2;
            collateral[INSURANCE] += pay - pay / 2;
        } else if (c < 0) {
            int256 deficit = -c;
            int256 ins = collateral[INSURANCE];
            int256 cover = ins <= 0 ? int256(0) : deficit < ins ? deficit : ins;
            collateral[INSURANCE] = ins - cover;
            collateral[a] = 0;
            if (cover < deficit) {
                badDebt += uint256(deficit - cover);
                frozen = true;
                emit BadDebt(a, uint256(deficit - cover));
            }
        }
        _requireIM(liq);
        emit Liquidated(a, liq, penalty);
    }

    // ── internals ──

    function _index(Market storage mk, uint256 px) internal view returns (int256) {
        return mk.fundingIndex + mk.fundingRate * int256(px) * int256(block.timestamp - mk.lastAccrual);
    }

    function _accrue(Market storage mk, uint256 px) internal {
        mk.fundingIndex = _index(mk, px);
        mk.lastAccrual = uint64(block.timestamp);
    }

    function _settleAll(address a) internal {
        for (uint256 i; i < marketIds.length; i++) {
            bytes32 m = marketIds[i];
            Position storage p = positions[a][m];
            if (p.size == 0) continue;
            Market storage mk = markets[m];
            _accrue(mk, oracle.price(m));
            collateral[a] -= p.size.fundingOwed(mk.fundingIndex - p.idx);
            p.idx = mk.fundingIndex;
        }
    }

    /// Applies a signed size change at `px`: settles funding, books realised P&L on any reduced part.
    /// Returns true when the account's risk grew (bigger position or a flip).
    function _apply(address a, bytes32 m, Market storage mk, int256 d, uint256 px) internal returns (bool) {
        Position storage p = positions[a][m];
        int256 s = p.size;
        collateral[a] -= s.fundingOwed(mk.fundingIndex - p.idx);
        p.idx = mk.fundingIndex;
        int256 ns = s + d;
        if (s == 0 || (s > 0) == (d > 0)) {
            p.cost += d.costOf(px);
        } else if (d.abs() <= s.abs()) {
            int256 closed = p.cost * d.abs() / s.abs();
            collateral[a] += (-d).notional(px) - closed;
            p.cost -= closed;
        } else {
            collateral[a] += s.notional(px) - p.cost;
            p.cost = ns.costOf(px);
        }
        p.size = ns;
        mk.longOI = mk.longOI + ns.longPart() - s.longPart();
        return ns.abs() > s.abs() || (s != 0 && ns != 0 && (s > 0) != (ns > 0));
    }

    function _requireIM(address a) internal view {
        (int256 eq,, int256 im,) = health(a);
        if (eq < im) revert Undercollateralised(a);
    }
}
