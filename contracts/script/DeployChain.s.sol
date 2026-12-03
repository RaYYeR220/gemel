// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Script, console} from "forge-std/Script.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {HookMiner} from "@uniswap/v4-periphery/src/utils/HookMiner.sol";

import {GemelHook} from "../src/hook/GemelHook.sol";
import {GemelToken} from "../src/token/GemelToken.sol";
import {Networks} from "./Networks.sol";

/// @notice The callback proxy's per-contract reserve, topped up with `depositTo`.
interface ICallbackProxy {
    function depositTo(address account) external payable;
    function reserves(address account) external view returns (uint256);
}

/// @title Deploy one hook chain
/// @notice On Base Sepolia or Unichain Sepolia: gETH, the hook at a mined address, the pool, gETH's hook binding and
///         the hook's reserve at the Reactive callback proxy. Run it once per chain after `DeployClearing`; the two
///         hooks are bound to each other by `Configure`.
/// @dev Env: `GEMEL_DEPLOYER_KEY`, `GEMEL_RC` (the clearing contract on Lasna), `GEMEL_PROXY_DEPOSIT` (wei the hook's
///      callback reserve is topped up to, default 0.002 ether). To finish a run that stopped halfway, pass the
///      contracts it already deployed as `GEMEL_GETH` / `GEMEL_HOOK`: every step checks the chain before it acts.
///      `forge script script/DeployChain.s.sol --rpc-url $GEMEL_RPC_BASE --broadcast --slow`
contract DeployChain is Script {
    using StateLibrary for IPoolManager;

    /// @notice Exactly the permission bits the hook claims.
    uint160 internal constant HOOK_FLAGS = Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_ADD_LIQUIDITY_FLAG
        | Hooks.BEFORE_SWAP_FLAG | Hooks.BEFORE_SWAP_RETURNS_DELTA_FLAG;
    /// @notice The pool's own price is never used: every batch is priced by the clearing contract.
    uint160 internal constant SQRT_PRICE_1_1 = 79228162514264337593543950336;

    error HookAddressMismatch(address expected, address deployed);
    error WrongClearingContract(address hook, address rc);
    error GEthBoundElsewhere(address hook);

    function run() external returns (GemelToken gEth, GemelHook hook) {
        Networks.Chain memory net = Networks.hookChain(block.chainid);
        uint256 key = vm.envUint("GEMEL_DEPLOYER_KEY");
        address owner = vm.addr(key);
        address rc = vm.envAddress("GEMEL_RC");
        uint256 proxyDeposit = vm.envOr("GEMEL_PROXY_DEPOSIT", uint256(0.002 ether));
        gEth = GemelToken(vm.envOr("GEMEL_GETH", address(0)));
        hook = GemelHook(payable(vm.envOr("GEMEL_HOOK", address(0))));

        vm.startBroadcast(key);

        if (address(gEth) == address(0)) gEth = new GemelToken(owner);

        if (address(hook) == address(0)) {
            bytes memory args = abi.encode(
                net.poolManager,
                net.callbackProxy,
                rc,
                address(gEth),
                net.usdc,
                Networks.TOKEN_MESSENGER_V2,
                net.remoteDomain,
                owner
            );
            (address expected, bytes32 salt) =
                HookMiner.find(Networks.CREATE2_DEPLOYER, HOOK_FLAGS, type(GemelHook).creationCode, args);
            // Called directly rather than through `new {salt: ...}`, so the address never depends on how a given
            // forge version routes salted creations: the deployer takes the salt followed by the init code.
            (bool ok, bytes memory deployed) =
                Networks.CREATE2_DEPLOYER.call(abi.encodePacked(salt, type(GemelHook).creationCode, args));
            if (!ok || deployed.length != 20 || address(bytes20(deployed)) != expected) {
                revert HookAddressMismatch(expected, deployed.length == 20 ? address(bytes20(deployed)) : address(0));
            }
            hook = GemelHook(payable(expected));
        } else if (hook._CALLBACK_SENDER() != rc) {
            revert WrongClearingContract(address(hook), rc);
        }

        // Anyone may initialise the pool once the hook exists; the hook accepts only its own key, so whoever does
        // it, the pool is the right one.
        PoolKey memory poolKey = hook.poolKey();
        IPoolManager manager = IPoolManager(net.poolManager);
        (uint160 sqrtPriceX96,,,) = manager.getSlot0(poolKey.toId());
        if (sqrtPriceX96 == 0) manager.initialize(poolKey, SQRT_PRICE_1_1);

        address bound = gEth.hook();
        if (bound == address(0)) gEth.setHook(address(hook));
        else if (bound != address(hook)) revert GEthBoundElsewhere(bound);

        uint256 reserve = ICallbackProxy(net.callbackProxy).reserves(address(hook));
        if (reserve < proxyDeposit) {
            ICallbackProxy(net.callbackProxy).depositTo{value: proxyDeposit - reserve}(address(hook));
        }

        vm.stopBroadcast();

        console.log("chain      ", block.chainid);
        console.log("GemelToken ", address(gEth));
        console.log("GemelHook  ", address(hook));
        console.log("gETH hook  ", gEth.hook());
    }
}
