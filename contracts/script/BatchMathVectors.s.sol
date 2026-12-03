// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Script} from "forge-std/Script.sol";
import {BatchMathVectorWriter} from "../test/vectors/BatchMathVectorWriter.sol";

/// @notice Writes the parity vectors the SDK's TypeScript clearing math is held to. Every case runs
/// through the real BatchMath library and records its inputs, each order's limit, and either every
/// field of the clearing or the error it reverts with. All integers are decimal strings.
///
///   cd contracts && forge script script/BatchMathVectors.s.sol
///
/// Cases are drawn from a fixed seed, so the same library always writes the same file;
/// `test/vectors/BatchMathVectors.t.sol` fails whenever the committed file falls behind the library.
contract BatchMathVectors is Script {
    function run() external {
        BatchMathVectorWriter w = new BatchMathVectorWriter(false);
        w.begin();
        w.named();
        // One call per case, so each one runs in fresh memory.
        uint256 cases = w.RANDOM_CASES();
        for (uint256 i; i < cases; ++i) {
            w.randomCase(i);
        }
        w.end();
    }
}
