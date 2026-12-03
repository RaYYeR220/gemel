// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Script, console} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {GemelHook} from "../src/hook/GemelHook.sol";
import {GemelToken} from "../src/token/GemelToken.sol";
import {Networks} from "./Networks.sol";

interface IAggregatorV3 {
    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}

/// @title Seed the pool
/// @notice Deposits the first liquidity on one hook chain: USDC plus the gETH worth as much at Chainlink's ETH/USD on
///         Base Sepolia, minted by the gETH owner. Run it on both chains after `Configure` (the clearing contract
///         must already hear the hooks); the shares are minted on Reactive once each deposit has matured.
/// @dev Env: `GEMEL_DEPLOYER_KEY` (the gETH owner and the LP), `GEMEL_HOOK`, `GEMEL_SEED_USDC` (raw units, default
///      10e6), `GEMEL_SEED_GETH` (raw units; when unset, matched to the USDC at the feed), `GEMEL_RPC_BASE` (read
///      for the feed when run on Unichain). Pass the same `GEMEL_SEED_GETH` on both chains to seed them at one
///      price. A hook that already took a deposit is left alone unless `GEMEL_SEED_AGAIN=true`.
contract Seed is Script {
    error BadFeedAnswer(int256 answer);

    function run() external {
        Networks.hookChain(block.chainid);
        uint256 key = vm.envUint("GEMEL_DEPLOYER_KEY");
        address lp = vm.addr(key);
        GemelHook hook = GemelHook(payable(vm.envAddress("GEMEL_HOOK")));
        uint256 usdcAmount = vm.envOr("GEMEL_SEED_USDC", uint256(10e6));
        uint256 gEthAmount = vm.envOr("GEMEL_SEED_GETH", uint256(0));
        if (gEthAmount == 0) gEthAmount = matchingGEth(usdcAmount);

        if (hook.nextDepositId() != 1 && !vm.envOr("GEMEL_SEED_AGAIN", false)) {
            console.log("already seeded; set GEMEL_SEED_AGAIN=true to deposit again");
            return;
        }

        GemelToken gEth = hook.gEth();
        IERC20 usdc = hook.usdc();
        vm.startBroadcast(key);
        uint256 held = gEth.balanceOf(lp);
        if (held < gEthAmount) gEth.ownerMint(lp, gEthAmount - held);
        if (gEth.allowance(lp, address(hook)) < gEthAmount) gEth.approve(address(hook), gEthAmount);
        if (usdc.allowance(lp, address(hook)) < usdcAmount) usdc.approve(address(hook), usdcAmount);
        // casting to 'uint128' is safe because both are seed amounts far below 2^128
        // forge-lint: disable-next-line(unsafe-typecast)
        hook.deposit(uint128(gEthAmount), uint128(usdcAmount));
        vm.stopBroadcast();

        console.log("deposit id ", hook.nextDepositId() - 1);
        console.log("gETH (wei) ", gEthAmount);
        console.log("USDC (raw) ", usdcAmount);
    }

    /// @notice The gETH worth `usdcAmount` USDC at Chainlink's ETH/USD on Base Sepolia.
    function matchingGEth(uint256 usdcAmount) public returns (uint256) {
        bool onBase = vm.getChainId() == Networks.BASE_SEPOLIA;
        uint256 here = vm.activeFork();
        if (!onBase) vm.createSelectFork(vm.envOr("GEMEL_RPC_BASE", string("https://sepolia.base.org")));
        (, int256 answer,,,) = IAggregatorV3(Networks.ETH_USD_FEED).latestRoundData();
        if (!onBase) vm.selectFork(here);
        if (answer <= 0) revert BadFeedAnswer(answer);
        // USDC has 6 decimals, gETH 18 and the feed 8: gETH = usdc * 10^12 * 10^8 / answer.
        return usdcAmount * 1e20 / uint256(answer);
    }
}
