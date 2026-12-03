// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Test} from "forge-std/Test.sol";
import {BatchMathVectorWriter} from "./BatchMathVectorWriter.sol";

/// The committed parity vectors are exactly what the current BatchMath library produces, so the
/// SDK's port is always tested against the library as it is.
contract BatchMathVectorsTest is Test {
    function test_committedVectorsMatchLibrary() public {
        BatchMathVectorWriter w = new BatchMathVectorWriter(true);
        w.begin();
        w.named();
        uint256 cases = w.RANDOM_CASES();
        for (uint256 i; i < cases; ++i) {
            w.randomCase(i);
        }
        w.end();
        assertEq(w.mismatches(), 0, "stale vectors: cd contracts && forge script script/BatchMathVectors.s.sol");
    }
}
