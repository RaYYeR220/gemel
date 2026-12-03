// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Script, console} from "forge-std/Script.sol";

import {GemelClearing} from "../src/clearing/GemelClearing.sol";
import {GemelHook} from "../src/hook/GemelHook.sol";
import {Networks} from "./Networks.sol";

/// @title Wire Gemel together
/// @notice Run it on each chain once both hooks exist. On a hook chain it binds the hook to the other chain's hook,
///         the recipient of its USDC moves. On Lasna it binds the clearing contract to both hooks and their CCTP
///         messenger (which subscribes it to their events and to USDC mints into them) and to both chains' USDC,
///         without which no USDC moves between the chains. Steps already done are skipped.
/// @dev Env on a hook chain: `GEMEL_DEPLOYER_KEY`, `GEMEL_HOOK`, `GEMEL_REMOTE_HOOK`.
///      Env on Lasna: `GEMEL_DEPLOYER_KEY`, `GEMEL_RC`, `GEMEL_HOOK_BASE`, `GEMEL_HOOK_UNICHAIN`, and optionally
///      `GEMEL_BATCH_BLOCKS` (1..10; left as it is when unset).
contract Configure is Script {
    error RemoteHookMismatch(address bound, address wanted);
    error LaneMismatch(uint8 chain, address bound, address wanted);
    error UsdcMismatch(uint8 chain, address bound, address wanted);

    function run() external {
        uint256 key = vm.envUint("GEMEL_DEPLOYER_KEY");
        if (block.chainid == Networks.LASNA) _configureClearing(key);
        else _configureHook(key);
    }

    function _configureHook(uint256 key) internal {
        Networks.hookChain(block.chainid);
        GemelHook hook = GemelHook(payable(vm.envAddress("GEMEL_HOOK")));
        address remote = vm.envAddress("GEMEL_REMOTE_HOOK");
        address bound = hook.remoteHook();
        if (bound == address(0)) {
            vm.broadcast(key);
            hook.setRemoteHook(remote);
        } else if (bound != remote) {
            revert RemoteHookMismatch(bound, remote);
        }
        console.log("remote hook", hook.remoteHook());
    }

    function _configureClearing(uint256 key) internal {
        GemelClearing rc = GemelClearing(payable(vm.envAddress("GEMEL_RC")));
        Networks.Chain[2] memory nets = [Networks.base(), Networks.unichain()];
        address[2] memory hooks = [vm.envAddress("GEMEL_HOOK_BASE"), vm.envAddress("GEMEL_HOOK_UNICHAIN")];
        uint256 batchBlocks = vm.envOr("GEMEL_BATCH_BLOCKS", uint256(0));

        vm.startBroadcast(key);
        for (uint8 i; i < 2; ++i) {
            (, address lane,) = rc.lanes(i);
            if (lane == address(0)) rc.configureChain(i, nets[i].chainId, hooks[i], Networks.TOKEN_MESSENGER_V2);
            else if (lane != hooks[i]) revert LaneMismatch(i, lane, hooks[i]);

            address usdc = rc.usdcOf(i);
            if (usdc == address(0)) rc.setUsdc(i, nets[i].usdc);
            else if (usdc != nets[i].usdc) revert UsdcMismatch(i, usdc, nets[i].usdc);
        }
        if (batchBlocks > rc.MAX_BATCH_BLOCKS()) revert GemelClearing.BadBatchBlocks();
        // casting to 'uint8' is safe because it is at most MAX_BATCH_BLOCKS
        // forge-lint: disable-next-line(unsafe-typecast)
        if (batchBlocks != 0 && rc.batchBlocks() != batchBlocks) rc.setBatchBlocks(uint8(batchBlocks));
        vm.stopBroadcast();

        console.log("batchBlocks", rc.batchBlocks());
        console.log("cronActive ", rc.cronActive());
    }
}
