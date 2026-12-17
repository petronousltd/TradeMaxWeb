// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Admin, ReentrancyGuard} from "./Admin.sol";
import {Clearinghouse, IERC20, IOracle, MarginLib} from "./Clearinghouse.sol";

/// Option B venue: liquidity providers' pool is the counterparty to every trade (docs/perps/DESIGN.md §2, §7).
///  - price = oracle median ± spread ± impact that grows with the pool's exposure (always against the trader);
///  - the pool's net exposure per market is capped at maxExposureBps of its equity;
///  - funding: the side the pool is against pays, scaled by exposure (pushes the book back to balance);
///  - LPs deposit at equity and withdraw at the conservative value (pool losses counted, pool gains not), and only
///    up to what the clearinghouse says the pool can free without breaching its margin.
/// TEST ONLY: local chain, not audited.
contract LPVault is Admin, ReentrancyGuard {
    using MarginLib for int256;

    string public constant name = "TradeMax LP vault (TEST ONLY)";
    uint256 public constant MIN_FIRST_DEPOSIT = 1_000e6;

    IERC20 public immutable usdc;
    Clearinghouse public immutable ch;
    IOracle public immutable oracle;

    uint256 public totalShares;
    mapping(address => uint256) public sharesOf;

    uint16 public spreadBps = 10;
    uint16 public impactBps = 50;
    uint16 public feeBps = 5;
    uint16 public maxExposureBps = 5000;
    /// Funding (1e18 = 100 % per second) when exposure is at the cap. 0.05 %/h.
    int256 public fundingAtCap = int256(5e14) / 3600;

    event LpDeposit(address indexed lp, uint256 amount, uint256 shares);
    event LpWithdraw(address indexed lp, uint256 amount, uint256 shares);
    event Trade(address indexed trader, bytes32 indexed market, int256 delta, uint256 px, uint256 fee);

    error FirstDepositTooSmall();
    error PoolInsolvent();
    error NotEnoughFree(uint256 asked, uint256 free);
    error ExposureCap(bytes32 market);
    error Slippage(uint256 px, uint256 limitPx);
    error BadParams();

    constructor(IERC20 _usdc, Clearinghouse _ch) localOnly {
        usdc = _usdc;
        ch = _ch;
        oracle = _ch.oracle();
        _usdc.approve(address(_ch), type(uint256).max);
    }

    function setParams(uint16 _spread, uint16 _impact, uint16 _fee, uint16 _maxExposure, int256 _fundingAtCap)
        external
        onlyAdmin
    {
        if (_maxExposure == 0 || _maxExposure > 1e4 || _spread + _impact > 200 || _fundingAtCap < 0) revert BadParams();
        (spreadBps, impactBps, feeBps, maxExposureBps, fundingAtCap) = (_spread, _impact, _fee, _maxExposure, _fundingAtCap);
    }

    function equity() public view returns (int256 e) {
        (e,,,) = ch.health(address(this));
    }

    function value() public view returns (int256 v) {
        (, v,,) = ch.health(address(this));
    }

    function deposit(uint256 amount) external nonReentrant whenNotPaused returns (uint256 sh) {
        if (totalShares == 0) {
            if (amount < MIN_FIRST_DEPOSIT) revert FirstDepositTooSmall();
            sh = amount;
        } else {
            int256 e = equity();
            if (e <= 0) revert PoolInsolvent();
            sh = amount * totalShares / uint256(e);
        }
        if (sh == 0) revert BadParams();
        usdc.transferFrom(msg.sender, address(this), amount);
        ch.deposit(amount);
        totalShares += sh;
        sharesOf[msg.sender] += sh;
        emit LpDeposit(msg.sender, amount, sh);
    }

    function withdraw(uint256 sh) external nonReentrant returns (uint256 amount) {
        if (sh == 0 || sh > sharesOf[msg.sender]) revert BadParams();
        int256 v = value();
        if (v <= 0) revert PoolInsolvent();
        amount = sh * uint256(v) / totalShares;
        uint256 free = ch.withdrawable(address(this));
        if (amount > free) revert NotEnoughFree(amount, free);
        sharesOf[msg.sender] -= sh;
        totalShares -= sh;
        ch.withdraw(amount);
        usdc.transfer(msg.sender, amount);
        emit LpWithdraw(msg.sender, amount, sh);
    }

    /// The pool's quote for a trade of signed size `delta` (the trader's side).
    function quote(bytes32 m, int256 delta) public view returns (uint256 px, uint256 fee, bool riskUp) {
        uint256 opx = oracle.price(m);
        int256 e = equity();
        if (e <= 0) revert PoolInsolvent();
        (int256 vs,,) = ch.positions(address(this), m);
        int256 nv = vs - delta;
        riskUp = nv.abs() > vs.abs();
        uint256 adj = spreadBps;
        if (riskUp) {
            int256 cap = e * int256(uint256(maxExposureBps)) / 1e4;
            int256 expo = nv.notional(opx).abs();
            if (expo > cap) revert ExposureCap(m);
            adj += uint256(expo * int256(uint256(impactBps)) / cap);
        }
        px = delta > 0 ? opx * (1e4 + adj) / 1e4 : opx * (1e4 - adj) / 1e4;
        fee = uint256(delta.notional(px).abs()) * feeBps / 1e4;
    }

    /// Trade against the pool. Buy (delta > 0) fails if the price is above limitPx; sell fails if below.
    function trade(bytes32 m, int256 delta, uint256 limitPx) external nonReentrant whenNotPaused returns (uint256 px) {
        if (delta == 0) revert BadParams();
        uint256 fee;
        (px, fee,) = quote(m, delta);
        if (delta > 0 ? px > limitPx : px < limitPx) revert Slippage(px, limitPx);
        ch.fill(msg.sender, address(this), m, delta, px, fee, address(this));
        _setFunding(m);
        emit Trade(msg.sender, m, delta, px, fee);
    }

    /// Backstop: anyone can make the pool take over an under-margined account (pool keeps half the penalty).
    function liquidate(address account) external nonReentrant {
        ch.liquidate(account);
        for (uint256 i; i < ch.marketCount(); i++) _setFunding(ch.marketIds(i));
    }

    function _setFunding(bytes32 m) internal {
        int256 e = equity();
        (int256 vs,,) = ch.positions(address(this), m);
        if (e <= 0) return;
        int256 cap = e * int256(uint256(maxExposureBps)) / 1e4;
        // Pool short (traders long) → positive rate → longs pay.
        ch.setFundingRate(m, -vs.notional(oracle.price(m)) * fundingAtCap / cap);
    }
}
