// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Base} from "./Base.sol";
import {Clearinghouse} from "../src/Clearinghouse.sol";
import {LPVault} from "../src/LPVault.sol";
import {OracleAdapter} from "../src/OracleAdapter.sol";

/// Option B: the LP pool is the counterparty.
contract VaultBTest is Base {
    int256 internal constant TENTH = 1e17;

    function setUp() public override {
        super.setUp();
        seedVault(100_000e6);
    }

    function longPointTwo(address who) internal returns (uint256 px) {
        vm.prank(who);
        px = vault.trade(BTC, 2 * TENTH, 101_000e8);
    }

    function accounts() internal view returns (address[] memory a) {
        a = new address[](5);
        (a[0], a[1], a[2], a[3], a[4]) = (alice, bob, carol, address(vault), ch.INSURANCE());
    }

    function test_openProfitIsNotWithdrawable_untilClosed() public {
        fund(alice, 20_000e6);
        eq(longPointTwo(alice), 100_300e8, "spread 10 bps + impact 20 bps");
        eq(size(alice), 2 * TENTH, "alice long");
        eq(size(address(vault)), -2 * TENTH, "pool short");
        eq(ch.withdrawable(alice), 17_929_970_000, "20k - fee 10.03 - loss 60 - IM 2,000");

        setPx(BTC, 110_000e8);
        eq(ch.unrealisedPnl(alice, BTC), 1_940e6, "open profit");
        eq(ch.withdrawable(alice), 17_789_970_000, "profit excluded; IM grew");
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Clearinghouse.OverWithdraw.selector, 19_000e6, 17_789_970_000));
        ch.withdraw(19_000e6);

        vm.prank(alice);
        eq(vault.trade(BTC, -2 * TENTH, 109_000e8), 109_890e8, "close at oracle - spread");
        eq(size(alice), 0, "flat");
        eq(ch.withdrawable(alice), 21_896_981_000, "20k + 1,918 realised - fees 10.03 + 10.989");
        vm.prank(alice);
        ch.withdraw(21_896_981_000);
        eq(usdc.balanceOf(alice), 21_896_981_000, "profit in the wallet");
        checkSolvent(accounts());
    }

    function test_lpCannotPullMarginInUse() public {
        fund(alice, 20_000e6);
        longPointTwo(alice);
        uint256 all = vault.sharesOf(lp);
        vm.prank(lp);
        vm.expectRevert(abi.encodeWithSelector(LPVault.NotEnoughFree.selector, 100_010_030_000, 98_010_030_000));
        vault.withdraw(all);
        vm.prank(lp);
        vault.withdraw(all / 2);
        eq(usdc.balanceOf(lp), 50_005_015_000, "half of the conservative value");
        checkSolvent(accounts());
    }

    function test_liquidation_byPoolBackstop() public {
        fund(alice, 2_500e6);
        longPointTwo(alice);
        vm.expectRevert(abi.encodeWithSelector(Clearinghouse.NotLiquidatable.selector, alice));
        vault.liquidate(alice);

        setPx(BTC, 89_000e8);
        vm.prank(bob);
        vault.liquidate(alice);
        eq(size(alice), 0, "positions taken over");
        eq(size(address(vault)), 0, "pool short + taken long = flat");
        eq(ch.collateral(alice), 51_970_000, "2,489.97 - 2,260 loss - 178 penalty");
        eq(ch.collateral(ch.INSURANCE()), 89e6, "half the penalty");
        vm.prank(alice);
        ch.withdraw(51_970_000);
        checkSolvent(accounts());
    }

    function test_badDebtFreezes_neverHidden() public {
        fund(alice, 2_500e6);
        longPointTwo(alice);
        setPx(BTC, 89_000e8);
        setPx(BTC, 80_000e8); // gap past the liquidation band before anyone liquidates
        vault.liquidate(alice);
        eq(ch.badDebt(), 1_570_030_000, "deficit recorded (empty insurance)");
        ok(ch.frozen(), "frozen");
        vm.prank(alice);
        vm.expectRevert(Clearinghouse.Frozen.selector);
        ch.withdraw(1);
        vm.prank(alice);
        vm.expectRevert(Clearinghouse.Frozen.selector);
        vault.trade(BTC, TENTH, 101_000e8);
    }

    function test_fundingIsZeroSum_longsPayWhenPoolIsShort() public {
        fund(alice, 20_000e6);
        longPointTwo(alice);
        (int256 a0,,,) = ch.health(alice);
        (int256 v0,,,) = ch.health(address(vault));
        vm.warp(block.timestamp + 1 hours);
        setPx(BTC, PX0);
        (int256 a1,,,) = ch.health(alice);
        (int256 v1,,,) = ch.health(address(vault));
        // 0.05 %/h at the cap × exposure 20,000 / (50 % of pool equity 100,070.03) ≈ 0.02 % of 20,000 = 3.9972.
        approx(a0 - a1, 3_997_200, 2, "alice paid about 0.02 % for the hour");
        approx(v1 - v0, a0 - a1, 1, "pool received exactly what alice paid");
        checkSolvent(accounts());
    }

    /// Random trades (pool and book), price moves and time: the USDC held always equals Σ account equity.
    function testFuzz_solvency(uint256 seed) public {
        fund(alice, 30_000e6);
        fund(bob, 30_000e6);
        fund(carol, 30_000e6);
        uint256 px = PX0;
        address[3] memory who = [alice, bob, carol];
        for (uint256 i; i < 12; i++) {
            seed = uint256(keccak256(abi.encode(seed, i)));
            address t = who[seed % 3];
            int256 d = int256((seed >> 8) % 3e17) - 15e16;
            if (d == 0) d = 1e15;
            vm.prank(t);
            try vault.trade(BTC, d, d > 0 ? type(uint256).max : 0) {} catch {}
            vm.prank(t);
            try ob.place(BTC, (seed >> 80) % 2 == 0, px * (9_990 + (seed >> 90) % 20) / 1e4, 1e16 + (seed >> 100) % 1e17) {} catch {}
            vm.warp(block.timestamp + 60 + (seed >> 120) % 600);
            px = px * (9_600 + (seed >> 140) % 800) / 1e4;
            setPx(BTC, px);
            for (uint256 k; k < 3; k++) try ch.liquidate(who[k]) {} catch {}
            checkSolvent(accounts());
        }
    }

    function test_rails() public {
        fund(alice, 200_000e6);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(LPVault.ExposureCap.selector, BTC));
        vault.trade(BTC, ONE, 200_000e8); // 100k notional > 50 % of the pool
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(LPVault.Slippage.selector, 100_300e8, 100_000e8));
        vault.trade(BTC, 2 * TENTH, 100_000e8);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(OracleAdapter.OracleUnhealthy.selector, bytes32("DOGE")));
        vault.trade("DOGE", ONE, 1e8);
        vm.prank(alice);
        vm.expectRevert(Clearinghouse.NotVenue.selector);
        ch.fill(alice, bob, BTC, ONE, PX0, 0, alice);
        // A venue can never settle at a price the oracle disagrees with.
        ch.setVenue(address(this), true);
        vm.expectRevert(abi.encodeWithSelector(Clearinghouse.PriceOutOfBand.selector, 110_000e8, PX0));
        ch.fill(alice, bob, BTC, TENTH, 110_000e8, 0, alice);
        // Paused: no new trades.
        ch.pause();
        vm.prank(alice);
        vm.expectRevert();
        vault.trade(BTC, TENTH, 101_000e8);
    }
}
