// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {MockUSDC} from "../src/MockUSDC.sol";
import {OracleAdapter} from "../src/OracleAdapter.sol";
import {Clearinghouse, IERC20, IOracle} from "../src/Clearinghouse.sol";
import {LPVault} from "../src/LPVault.sol";
import {OrderBook} from "../src/OrderBook.sol";

/// Minimal cheatcode interface (no forge-std dependency).
interface Vm {
    function prank(address) external;
    function startPrank(address) external;
    function stopPrank() external;
    function warp(uint256) external;
    function expectRevert() external;
    function expectRevert(bytes4) external;
    function expectRevert(bytes calldata) external;
}

/// Shared fixture: mock USDC, 3 reporters, clearinghouse, LP vault (B), order book (C), market BTC at $100,000.
abstract contract Base {
    bool public IS_TEST = true;
    Vm internal constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    error AssertFailed(string what, int256 got, int256 want);

    bytes32 internal constant BTC = "BTC";
    uint256 internal constant PX0 = 100_000e8;
    int256 internal constant ONE = 1e18;

    MockUSDC internal usdc;
    OracleAdapter internal oracle;
    Clearinghouse internal ch;
    LPVault internal vault;
    OrderBook internal ob;

    address internal r1 = address(0xA1);
    address internal r2 = address(0xA2);
    address internal r3 = address(0xA3);
    address internal lp = address(0xB0);
    address internal alice = address(0xA11CE);
    address internal bob = address(0xB0B);
    address internal carol = address(0xCA201);

    function setUp() public virtual {
        vm.warp(1_700_000_000);
        usdc = new MockUSDC();
        oracle = new OracleAdapter();
        oracle.addReporter(r1);
        oracle.addReporter(r2);
        oracle.addReporter(r3);
        setPx(BTC, PX0);
        ch = new Clearinghouse(IERC20(address(usdc)), IOracle(address(oracle)));
        // 10× max (IM 10 %), MM 5 %, liquidation penalty 1 %, venue band 3 %, funding cap 0.1 %/h, OI cap 1,000 BTC.
        ch.listMarket(BTC, 1000, 500, 100, 300, int256(1e15) / 3600, 1000e18);
        vault = new LPVault(IERC20(address(usdc)), ch);
        ob = new OrderBook(ch);
        ch.setVenue(address(vault), true);
        ch.setVenue(address(ob), true);
    }

    function setPx(bytes32 m, uint256 px) internal {
        vm.prank(r1);
        oracle.report(m, px);
        vm.prank(r2);
        oracle.report(m, px);
        vm.prank(r3);
        oracle.report(m, px);
    }

    function fund(address who, uint256 amount) internal {
        usdc.mint(who, amount);
        vm.startPrank(who);
        usdc.approve(address(ch), type(uint256).max);
        ch.deposit(amount);
        vm.stopPrank();
    }

    function seedVault(uint256 amount) internal {
        usdc.mint(lp, amount);
        vm.startPrank(lp);
        usdc.approve(address(vault), type(uint256).max);
        vault.deposit(amount);
        vm.stopPrank();
    }

    function size(address who) internal view returns (int256 s) {
        (s,,) = ch.positions(who, BTC);
    }

    /// Σ collateral + Σ (unrealised P&L − funding owed) must equal the USDC the clearinghouse holds (± rounding dust).
    function checkSolvent(address[] memory accounts) internal view {
        int256 sum;
        for (uint256 i; i < accounts.length; i++) {
            (int256 e,,,) = ch.health(accounts[i]);
            sum += e;
        }
        int256 held = int256(usdc.balanceOf(address(ch)));
        // Claims may never exceed the USDC held; integer rounding may leave a little dust in the system's favour.
        if (sum > held) revert AssertFailed("insolvent: claims exceed USDC held", sum, held);
        approx(sum, held, 1_000, "rounding dust above 0.001 USDC");
    }

    function eq(int256 a, int256 b, string memory what) internal pure {
        if (a != b) revert AssertFailed(what, a, b);
    }

    function eq(uint256 a, uint256 b, string memory what) internal pure {
        if (a != b) revert AssertFailed(what, int256(a), int256(b));
    }

    function approx(int256 a, int256 b, int256 tol, string memory what) internal pure {
        if ((a > b ? a - b : b - a) > tol) revert AssertFailed(what, a, b);
    }

    function ok(bool c, string memory what) internal pure {
        if (!c) revert AssertFailed(what, 0, 1);
    }
}
