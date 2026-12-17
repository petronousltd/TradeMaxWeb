// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Base} from "./Base.sol";
import {Clearinghouse} from "../src/Clearinghouse.sol";
import {OrderBook} from "../src/OrderBook.sol";

/// Option C: another trader is always the counterparty.
contract BookCTest is Base {
    uint256 internal constant TENTH = 1e17;

    function accounts() internal view returns (address[] memory a) {
        a = new address[](5);
        (a[0], a[1], a[2], a[3], a[4]) = (alice, bob, carol, address(vault), ch.INSURANCE());
    }

    function place(address who, bool isBuy, uint256 px, uint256 sz) internal returns (uint256 id, uint256 filled) {
        vm.prank(who);
        (id, filled) = ob.place(BTC, isBuy, px, sz);
    }

    function test_makerTakerFill_atMakerPrice() public {
        fund(alice, 20_000e6);
        fund(bob, 20_000e6);
        (uint256 askId,) = place(bob, false, 100_500e8, TENTH);
        (uint256 id, uint256 filled) = place(alice, true, 101_000e8, TENTH);
        eq(id, 0, "fully filled, nothing rests");
        eq(filled, TENTH, "filled");
        eq(size(alice), int256(TENTH), "alice long");
        eq(size(bob), -int256(TENTH), "bob short");
        eq(ch.collateral(ch.INSURANCE()), 5_025_000, "taker fee 5 bps of 10,050");
        eq(ob.bookOf(BTC).length, 0, "book empty");
        (address owner,,,,) = ob.orders(askId);
        eq(uint256(uint160(owner)), 0, "maker order gone");
        (,,,,,,,, int256 rate,,,) = ch.markets(BTC);
        eq(rate, int256(5e15) / 28800, "funding = 0.5 % premium over 8 h");
        checkSolvent(accounts());
    }

    function test_partialFill_restsRemainder_pricePriority() public {
        fund(alice, 50_000e6);
        fund(bob, 20_000e6);
        fund(carol, 20_000e6);
        place(bob, false, 100_800e8, TENTH);
        place(carol, false, 100_400e8, TENTH);
        (uint256 id, uint256 filled) = place(alice, true, 100_600e8, 3 * TENTH);
        eq(filled, TENTH, "only carol's 100,400 crosses");
        eq(size(carol), -int256(TENTH), "best price first");
        eq(size(bob), 0, "bob not reached");
        (,, bool isBuy, uint256 px, uint256 left) = ob.orders(id);
        ok(isBuy && px == 100_600e8 && left == 2 * TENTH, "remainder rests");
        eq(ob.bookOf(BTC).length, 2, "bob ask + alice bid");
        checkSolvent(accounts());
    }

    function test_rails() public {
        fund(alice, 20_000e6);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(OrderBook.OutOfBand.selector, 103_000e8, PX0));
        ob.place(BTC, true, 103_000e8, TENTH);
        (uint256 id,) = place(alice, false, 100_500e8, TENTH);
        vm.prank(bob);
        vm.expectRevert(OrderBook.NotOwner.selector);
        ob.cancel(id);
        (, uint256 filled) = place(alice, true, 100_600e8, TENTH);
        eq(filled, 0, "no self-trade");
        vm.prank(alice);
        ob.cancel(id);
        eq(ob.bookOf(BTC).length, 1, "cancelled");
    }

    function test_brokeMakerIsCancelled_brokeTakerReverts() public {
        fund(alice, 20_000e6);
        fund(bob, 20_000e6);
        fund(carol, 100e6);
        place(carol, false, 100_500e8, TENTH); // 10,050 notional needs 1,005 margin; carol has 100
        (uint256 id, uint256 filled) = place(alice, true, 100_600e8, TENTH);
        eq(filled, 0, "broke maker skipped");
        ok(id != 0, "alice rests");
        eq(size(carol), 0, "no position for carol");
        eq(ob.bookOf(BTC).length, 1, "carol's order removed, alice's rests");

        vm.prank(alice);
        ob.cancel(id);
        place(bob, false, 100_500e8, TENTH);
        vm.prank(carol);
        vm.expectRevert(abi.encodeWithSelector(Clearinghouse.Undercollateralised.selector, carol));
        ob.place(BTC, true, 100_600e8, TENTH);
        eq(ob.bookOf(BTC).length, 1, "bob's order kept");
    }

    function test_staleMakerPriceIsCancelled() public {
        fund(alice, 20_000e6);
        fund(bob, 20_000e6);
        place(bob, false, 101_500e8, TENTH);
        setPx(BTC, 105_000e8); // bob's ask is now 3.3 % under the oracle: outside the 3 % settlement band
        (, uint256 filled) = place(alice, true, 105_000e8, TENTH);
        eq(filled, 0, "stale order not filled");
        eq(size(bob), 0, "bob not filled at a stale price");
    }

    function test_thirdPartyLiquidation() public {
        fund(alice, 1_500e6);
        fund(bob, 20_000e6);
        fund(carol, 10_000e6);
        place(bob, false, 100_500e8, TENTH);
        place(alice, true, 100_500e8, TENTH);
        setPx(BTC, 92_000e8);
        vm.prank(carol);
        vm.expectRevert(abi.encodeWithSelector(Clearinghouse.NotLiquidatable.selector, alice));
        ch.liquidate(alice);
        setPx(BTC, 90_000e8);
        vm.prank(carol);
        ch.liquidate(alice);
        eq(size(alice), 0, "alice flat");
        eq(size(carol), int256(TENTH), "carol took the long at the oracle price");
        eq(ch.collateral(alice), 354_975_000, "1,500 - 5.025 fee - 1,050 loss - 90 penalty");
        eq(ch.collateral(carol), 10_045e6, "half the penalty");
        checkSolvent(accounts());
    }
}
