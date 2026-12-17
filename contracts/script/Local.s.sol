// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {MockUSDC} from "../src/MockUSDC.sol";
import {OracleAdapter} from "../src/OracleAdapter.sol";
import {Clearinghouse, IERC20, IOracle} from "../src/Clearinghouse.sol";
import {LPVault} from "../src/LPVault.sol";
import {OrderBook} from "../src/OrderBook.sol";

interface VmScript {
    function startBroadcast(address) external;
    function stopBroadcast() external;
}

/// Local demo deployment on Anvil (chain 31337) using Anvil's built-in, unlocked TEST accounts (no keys here):
///   anvil
///   forge script script/Local.s.sol --rpc-url http://127.0.0.1:8545 --broadcast --unlocked --sender 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
/// Deploys mock USDC + oracle (3 reporters) + clearinghouse + LP vault (B) + order book (C), lists BTC and ETH,
/// seeds the pool, then makes one pool trade and one order-book trade.
contract Local {
    VmScript internal constant vm = VmScript(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    address internal constant ADMIN = 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266;
    address internal constant R1 = 0x70997970C51812dc3A010C7d01b50e0d17dc79C8;
    address internal constant R2 = 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC;
    address internal constant R3 = 0x90F79bf6EB2c4f870365E785982E1f101E93b906;
    address internal constant TRADER = 0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65;

    function run() external {
        vm.startBroadcast(ADMIN);
        MockUSDC usdc = new MockUSDC();
        OracleAdapter oracle = new OracleAdapter();
        oracle.addReporter(R1);
        oracle.addReporter(R2);
        oracle.addReporter(R3);
        vm.stopBroadcast();

        address[3] memory rs = [R1, R2, R3];
        for (uint256 i; i < 3; i++) {
            vm.startBroadcast(rs[i]);
            oracle.report("BTC", 100_000e8);
            oracle.report("ETH", 3_500e8);
            vm.stopBroadcast();
        }

        vm.startBroadcast(ADMIN);
        Clearinghouse ch = new Clearinghouse(IERC20(address(usdc)), IOracle(address(oracle)));
        ch.listMarket("BTC", 1000, 500, 100, 300, int256(1e15) / 3600, 1000e18);
        ch.listMarket("ETH", 1000, 500, 100, 300, int256(1e15) / 3600, 30_000e18);
        LPVault vault = new LPVault(IERC20(address(usdc)), ch);
        OrderBook ob = new OrderBook(ch);
        ch.setVenue(address(vault), true);
        ch.setVenue(address(ob), true);
        usdc.mint(ADMIN, 200_000e6);
        usdc.approve(address(vault), type(uint256).max);
        vault.deposit(100_000e6);
        usdc.approve(address(ch), type(uint256).max);
        ch.deposit(50_000e6);
        ob.place("BTC", false, 100_200e8, 5e16); // ask 0.05 BTC
        vm.stopBroadcast();

        vm.startBroadcast(TRADER);
        usdc.mint(TRADER, 10_000e6);
        usdc.approve(address(ch), type(uint256).max);
        ch.deposit(10_000e6);
        vault.trade("BTC", 5e16, 101_000e8); // long 0.05 BTC from the pool (option B)
        ob.place("BTC", true, 100_300e8, 5e16); // buy 0.05 BTC from the book (option C)
        vm.stopBroadcast();
    }
}
