// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Admin, ReentrancyGuard, Bps} from "./Admin.sol";
import {Clearinghouse, IOracle, MarginLib} from "./Clearinghouse.sol";

/// Option C venue: an on-chain limit order book; the counterparty is always another trader (no pool, no house).
///  - orders must be priced within bandBps of the oracle median when placed;
///  - a taker order matches the best opposite orders at THEIR price (price, then time priority), the rest rests;
///  - a resting order whose owner no longer has the margin, or whose price drifted out of the clearinghouse band, is
///    cancelled when reached instead of blocking the book;
///  - self-trades are skipped; taker fee goes to the insurance fund;
///  - funding = premium of the last trade over the oracle, paid over 8 hours (capped by the clearinghouse).
/// Book size is capped (MAX_RESTING per market) to keep matching gas bounded. TEST ONLY: local chain, not audited.
contract OrderBook is Admin, ReentrancyGuard {
    using MarginLib for int256;

    struct Order {
        address owner;
        bytes32 m;
        bool isBuy;
        uint256 px;
        uint256 size;
    }

    uint256 public constant MAX_RESTING = 64;

    Clearinghouse public immutable ch;
    IOracle public immutable oracle;

    uint256 public nextId = 1;
    mapping(uint256 => Order) public orders;
    mapping(bytes32 => uint256[]) internal book;

    uint16 public bandBps = 200;
    uint16 public takerFeeBps = 5;
    uint256 public fundingPeriod = 8 hours;

    event Placed(uint256 indexed id, address indexed owner, bytes32 indexed m, bool isBuy, uint256 px, uint256 size);
    event Matched(uint256 indexed makerId, address indexed taker, uint256 size, uint256 px);
    event Cancelled(uint256 indexed id, string why);

    error OutOfBand(uint256 px, uint256 oraclePx);
    error BookFull();
    error NotOwner();
    error BadParams();

    constructor(Clearinghouse _ch) localOnly {
        ch = _ch;
        oracle = _ch.oracle();
    }

    function setParams(uint16 _band, uint16 _takerFee, uint256 _fundingPeriod) external onlyAdmin {
        if (_band == 0 || _band > 1000 || _takerFee > 100 || _fundingPeriod < 1 hours) revert BadParams();
        (bandBps, takerFeeBps, fundingPeriod) = (_band, _takerFee, _fundingPeriod);
    }

    function bookOf(bytes32 m) external view returns (uint256[] memory) {
        return book[m];
    }

    /// Place a limit order (size in 1e18 units, price 8 decimals). Returns the resting id (0 if fully filled).
    function place(bytes32 m, bool isBuy, uint256 px, uint256 size)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 id, uint256 filled)
    {
        if (size == 0 || px == 0 || size > uint256(type(int256).max)) revert BadParams();
        uint256 opx = oracle.price(m);
        if (Bps.diff(px, opx) > bandBps) revert OutOfBand(px, opx);
        uint256 left = size;
        uint256 lastPx;
        while (left > 0) {
            (bool found, uint256 at) = _best(m, isBuy, px, msg.sender);
            if (!found) break;
            uint256 mid = book[m][at];
            Order storage o = orders[mid];
            uint256 q = left < o.size ? left : o.size;
            int256 delta = isBuy ? int256(q) : -int256(q);
            uint256 fee = uint256(delta.notional(o.px).abs()) * takerFeeBps / 1e4;
            try ch.fill(msg.sender, o.owner, m, delta, o.px, fee, ch.INSURANCE()) {
                emit Matched(mid, msg.sender, q, o.px);
                lastPx = o.px;
                left -= q;
                o.size -= q;
                if (o.size == 0) {
                    _removeAt(m, at);
                    delete orders[mid];
                }
            } catch (bytes memory err) {
                if (!_makerFault(err, o.owner)) _bubble(err);
                _removeAt(m, at);
                delete orders[mid];
                emit Cancelled(mid, "maker margin or stale price");
            }
        }
        filled = size - left;
        if (left > 0) {
            if (book[m].length >= MAX_RESTING) revert BookFull();
            id = nextId++;
            orders[id] = Order(msg.sender, m, isBuy, px, left);
            book[m].push(id);
            emit Placed(id, msg.sender, m, isBuy, px, left);
        }
        if (lastPx != 0) {
            int256 premium = (int256(lastPx) - int256(opx)) * 1e18 / int256(opx);
            ch.setFundingRate(m, premium / int256(fundingPeriod));
        }
    }

    function cancel(uint256 id) external nonReentrant {
        Order storage o = orders[id];
        if (o.owner != msg.sender) revert NotOwner();
        uint256[] storage b = book[o.m];
        for (uint256 i; i < b.length; i++) {
            if (b[i] == id) {
                _removeAt(o.m, i);
                break;
            }
        }
        delete orders[id];
        emit Cancelled(id, "owner");
    }

    /// Best crossing opposite order: lowest ask ≤ px for a buy, highest bid ≥ px for a sell; earliest wins ties.
    function _best(bytes32 m, bool takerBuys, uint256 px, address taker) internal view returns (bool found, uint256 at) {
        uint256[] storage b = book[m];
        uint256 bestPx;
        for (uint256 i; i < b.length; i++) {
            Order storage o = orders[b[i]];
            if (o.isBuy == takerBuys || o.owner == taker) continue;
            if (takerBuys ? o.px > px : o.px < px) continue;
            if (!found || (takerBuys ? o.px < bestPx : o.px > bestPx)) {
                (found, at, bestPx) = (true, i, o.px);
            }
        }
    }

    function _removeAt(bytes32 m, uint256 i) internal {
        uint256[] storage b = book[m];
        for (uint256 j = i; j + 1 < b.length; j++) b[j] = b[j + 1];
        b.pop();
    }

    function _makerFault(bytes memory err, address maker) internal pure returns (bool) {
        if (err.length < 4) return false;
        bytes4 sel;
        assembly {
            sel := mload(add(err, 32))
        }
        if (sel == Clearinghouse.PriceOutOfBand.selector) return true;
        if (sel == Clearinghouse.Undercollateralised.selector && err.length >= 36) {
            address who;
            assembly {
                who := mload(add(err, 36))
            }
            return who == maker;
        }
        return false;
    }

    function _bubble(bytes memory err) internal pure {
        assembly {
            revert(add(err, 32), mload(err))
        }
    }
}
