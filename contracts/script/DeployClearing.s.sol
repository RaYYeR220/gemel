// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Script, console} from "forge-std/Script.sol";

import {GemelClearing} from "../src/clearing/GemelClearing.sol";
import {Networks} from "./Networks.sol";

/// @title Deploy the clearing contract
/// @notice Deploys `GemelClearing` on Reactive Lasna, funded with lREACT for its reactions. Its constructor creates
///         the `ClearingEngine`; forge first deploys and links the `LpOps` and `Operations` libraries it calls.
/// @dev Env: `GEMEL_DEPLOYER_KEY` (owner and sender), `GEMEL_RC_FUNDING` (wei of lREACT, default 10 ether).
///      Lasna's RPC caps a transaction's gas limit times max fee at 1 lREACT, so send it with a tight margin:
///      `node script/deploy.mjs clearing`, or `forge script script/DeployClearing.s.sol --rpc-url $GEMEL_RPC_LASNA
///      --broadcast --slow --gas-estimate-multiplier 105 --with-gas-price 101gwei --priority-gas-price 1`.
contract DeployClearing is Script {
    function run() external returns (GemelClearing rc) {
        if (block.chainid != Networks.LASNA) revert Networks.UnsupportedChain(block.chainid);
        uint256 key = vm.envUint("GEMEL_DEPLOYER_KEY");
        uint256 funding = vm.envOr("GEMEL_RC_FUNDING", uint256(10 ether));

        vm.startBroadcast(key);
        rc = new GemelClearing{value: funding}(vm.addr(key));
        vm.stopBroadcast();

        console.log("GemelClearing ", address(rc));
        console.log("ClearingEngine", address(rc.engine()));
        console.log("funded (wei)  ", address(rc).balance);
    }
}
