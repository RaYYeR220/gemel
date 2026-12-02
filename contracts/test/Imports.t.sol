// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Test} from "forge-std/Test.sol";
import {BaseAsyncSwap} from "@openzeppelin/uniswap-hooks/base/BaseAsyncSwap.sol";
import {AbstractCallback} from "@reactive/src/base/AbstractCallback.sol";
import {AbstractReactive} from "@reactive/src/base/AbstractReactive.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";

contract ImportsTest is Test {
    function test_compiles() public {
        assertTrue(true);
        address pm = deployCode("PoolManager.sol:PoolManager", abi.encode(address(this)));
        assertTrue(pm != address(0));
        assertGt(pm.code.length, 0);
    }
}
