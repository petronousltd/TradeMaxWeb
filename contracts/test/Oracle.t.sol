// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Base} from "./Base.sol";
import {OracleAdapter} from "../src/OracleAdapter.sol";
import {Admin} from "../src/Admin.sol";
import {Clearinghouse} from "../src/Clearinghouse.sol";

contract OracleTest is Base {
    function test_medianOfThree() public {
        vm.prank(r1);
        oracle.report(BTC, 101_000e8);
        eq(oracle.price(BTC), 100_000e8, "median ignores one high report");
    }

    function test_outlierIgnored_butTwoWideSourcesFail() public {
        vm.prank(r1);
        oracle.report(BTC, 150_000e8); // within the 15 % breaker? the median stays 100k, so it never trips
        eq(oracle.price(BTC), 100_000e8, "one wild source cannot move the price");
        vm.prank(r1);
        oracle.report(BTC, 90_000e8);
        vm.prank(r3);
        oracle.report(BTC, 110_000e8);
        vm.expectRevert(abi.encodeWithSelector(OracleAdapter.OracleUnhealthy.selector, BTC));
        oracle.price(BTC);
    }

    function test_staleSourcesDropOut() public {
        vm.warp(block.timestamp + 121);
        vm.prank(r1);
        oracle.report(BTC, 100_000e8);
        vm.prank(r2);
        oracle.report(BTC, 100_000e8);
        vm.expectRevert(abi.encodeWithSelector(OracleAdapter.OracleUnhealthy.selector, BTC));
        oracle.price(BTC); // only 2 fresh sources
        vm.prank(r3);
        oracle.report(BTC, 100_000e8);
        eq(oracle.price(BTC), 100_000e8, "healthy again with 3 fresh");
    }

    function test_circuitBreaker() public {
        setPx(BTC, 120_000e8); // +20 % > 15 %
        ok(oracle.tripped(BTC), "tripped");
        vm.expectRevert(abi.encodeWithSelector(OracleAdapter.Tripped.selector, BTC));
        oracle.price(BTC);
        oracle.reset(BTC);
        eq(oracle.price(BTC), 120_000e8, "reset by admin");
    }

    function test_onlyReporters_onlyAdmin() public {
        vm.prank(alice);
        vm.expectRevert(OracleAdapter.NotReporter.selector);
        oracle.report(BTC, 1e8);
        vm.prank(alice);
        vm.expectRevert(Admin.NotAdmin.selector);
        oracle.addReporter(alice);
        vm.expectRevert(OracleAdapter.BadParams.selector);
        oracle.setParams(120, 2, 2, 200, 1500); // fewer than 3 sources is refused
    }

    function test_unpricedTokenCannotBeListed() public {
        vm.expectRevert(abi.encodeWithSelector(OracleAdapter.OracleUnhealthy.selector, bytes32("DOGE")));
        ch.listMarket("DOGE", 1000, 500, 100, 300, 1e11, 1e24);
    }

    function test_refusesRealChains() public {
        vm.expectRevert(Admin.LocalOnly.selector);
        this.deployOn(1);
    }

    function deployOn(uint256 chainId) external {
        ChainIdCheat(address(vm)).chainId(chainId);
        new OracleAdapter();
    }
}

interface ChainIdCheat {
    function chainId(uint256) external;
}
