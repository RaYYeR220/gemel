// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

// Compiles the Uniswap v4 core contracts under their own exact compiler
// version so tests can deploy them with `deployCode("PoolManager.sol:PoolManager", ...)`.
import {PoolManager} from "@uniswap/v4-core/src/PoolManager.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";
