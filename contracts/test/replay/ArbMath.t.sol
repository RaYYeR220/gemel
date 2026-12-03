// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Test} from "forge-std/Test.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";

import {ArbMath} from "./ArbMath.sol";

contract ArbMathTest is Test {
    uint256 internal constant PIPS = 1_000_000;
    uint24 internal constant FEE = 3000;
    string internal constant VECTORS = "../packages/sdk/test/fixtures/arb-vectors.json";
    uint256 internal constant SEED = 0x617262;
    uint256 internal constant CASES = 200;

    // ---------------------------------------------------------------- exact pool math for the checks

    /// @dev Quote paid to buy `d` base from a pool (L, x), fee on the input, rounded up.
    function _costToBuy(uint256 l, uint256 x, uint256 d, uint256 g) internal pure returns (uint256) {
        // L²·d / (x·(x − d)) is what the curve takes; the payer adds the fee on top.
        uint256 curve = FullMath.mulDivRoundingUp(FullMath.mulDivRoundingUp(l, l, x), d, x - d);
        return FullMath.mulDivRoundingUp(curve, PIPS, g);
    }

    /// @dev Quote paid for selling `d` base into a pool (L, x), fee on the input, rounded down.
    function _proceedsOfSell(uint256 l, uint256 x, uint256 d, uint256 g) internal pure returns (uint256) {
        uint256 net = d * g / PIPS;
        return FullMath.mulDiv(FullMath.mulDiv(l, l, x), net, x + net);
    }

    function _profit(uint256 lc, uint256 xc, uint256 lr, uint256 xr, uint256 d, uint256 g)
        internal
        pure
        returns (int256)
    {
        if (d == 0) return 0;
        return int256(_proceedsOfSell(lr, xr, d, g)) - int256(_costToBuy(lc, xc, d, g));
    }

    /// @dev A rich pool at `ratioE18` (P_rich / P_cheap, 1e18 = equal prices) to the cheap one: same price means
    ///      L/x equal, so x_r = L_r·x_c / (L_c·√ratio).
    function _richX(uint256 lc, uint256 xc, uint256 lr, uint256 ratioE18) internal pure returns (uint256) {
        return FullMath.mulDiv(lr, xc * 1e9, lc * _sqrt(ratioE18));
    }

    /// @dev Integer square root, rounded down.
    function _sqrt(uint256 a) internal pure returns (uint256 z) {
        if (a == 0) return 0;
        z = a;
        uint256 y = a / 2 + 1;
        while (y < z) {
            z = y;
            y = (a / y + y) / 2;
        }
    }

    // ---------------------------------------------------------------- tests

    /// @dev Two pools of one pair: virtual base reserves `xc` and `xr` (bounded to 1e15..1e26 base units), the
    ///      cheap one at √P = q/1e9 quote per base unit (q bounded so P runs from 1e-12 to 1e6), the rich one at
    ///      `ratioE18` times its price. L = x·√P.
    function _pools(uint256 xc, uint256 xr, uint256 q, uint256 ratioE18)
        internal
        pure
        returns (uint256 lc, uint256, uint256 lr, uint256)
    {
        xc = bound(xc, 1e15, 1e26);
        xr = bound(xr, 1e15, 1e26);
        q = bound(q, 1e3, 1e12);
        lc = xc * q / 1e9;
        lr = FullMath.mulDiv(xr * q, _sqrt(ratioE18), 1e18);
        return (lc, xc, lr, xr);
    }

    /// @dev The closed form is the profit maximum: one percent less or more earns no more.
    function test_arbSize_isProfitMaximum(uint256 xc0, uint256 xr0, uint256 q, uint256 ratioE18) public pure {
        // Outside the band (1/γ² ≈ 1.00602 at 0.30%), up to twice the price.
        ratioE18 = bound(ratioE18, 1.007e18, 2e18);
        (uint256 lc, uint256 xc, uint256 lr, uint256 xr) = _pools(xc0, xr0, q, ratioE18);
        uint256 g = PIPS - FEE;

        uint256 d = ArbMath.arbSize(lc, xc, lr, xr, FEE);
        assertGt(d, 0, "a gap outside the band trades");
        assertLt(d, xc, "never more than the cheap pool holds");

        int256 best = _profit(lc, xc, lr, xr, d, g);
        int256 less = _profit(lc, xc, lr, xr, d * 99 / 100, g);
        int256 more = _profit(lc, xc, lr, xr, d * 101 / 100, g);
        // Base amounts round to whole units and each leg rounds by a unit of quote: two of each in slack.
        int256 slack = int256(2 + 2 * FullMath.mulDivRoundingUp(lr, lr, xr * xr));
        assertGe(best + slack, less, "smaller trade earns more");
        assertGe(best + slack, more, "larger trade earns more");
        assertGe(best + slack, 0, "the optimum loses money");
    }

    /// @dev Prices closer than 1/γ (inside the narrower one-fee band, well inside the round-trip band) never trade.
    function test_arbSize_zeroInsideFeeBand(uint256 xc0, uint256 xr0, uint256 q, uint256 ratioE18) public pure {
        uint256 invGammaE18 = PIPS * 1e18 / (PIPS - FEE);
        ratioE18 = bound(ratioE18, 1e18, invGammaE18 - 1);
        (uint256 lc, uint256 xc, uint256 lr, uint256 xr) = _pools(xc0, xr0, q, ratioE18);
        assertEq(ArbMath.arbSize(lc, xc, lr, xr, FEE), 0);
    }

    /// @dev Prices the wrong way round (the "rich" pool cheaper) never trade either.
    function test_arbSize_zeroWhenReversed() public pure {
        // Same liquidity: the smaller virtual base reserve is the higher price.
        assertEq(ArbMath.arbSize(1e16, 3e20, 1e16, 4e20, FEE), 0);
        assertGt(ArbMath.arbSize(1e16, 4e20, 1e16, 3e20, FEE), 0);
    }

    /// @dev Writes the parity vectors for `packages/sdk/src/math/arb.ts`: seeded pools on both sides of the band,
    ///      at several fees and sizes.
    function test_writeVectors() public {
        vm.writeFile(VECTORS, "");
        vm.writeLine(
            VECTORS,
            string.concat(
                '{"schema":"gemel.arb-vectors/1","library":"contracts/test/replay/ArbMath.sol","seed":"',
                vm.toString(SEED),
                '","cases":['
            )
        );
        for (uint256 i; i < CASES; ++i) {
            vm.writeLine(VECTORS, string.concat(_vector(i), i + 1 == CASES ? "" : ","));
        }
        vm.writeLine(VECTORS, string.concat('],"count":', vm.toString(CASES), "}"));

        string memory json = vm.readFile(VECTORS);
        assertEq(vm.parseJsonUint(json, ".count"), CASES);
        assertEq(keccak256(bytes(vm.parseJsonString(json, ".cases[7].baseOut"))), keccak256(bytes(_field(7, 5))));
    }

    /// @dev Case `i` as a JSON object.
    function _vector(uint256 i) internal pure returns (string memory) {
        return string.concat(
            '{"lCheap":"',
            _field(i, 0),
            '","xCheap":"',
            _field(i, 1),
            '","lRich":"',
            _field(i, 2),
            '","xRich":"',
            _field(i, 3),
            '","feePips":',
            _field(i, 4),
            ',"baseOut":"',
            _field(i, 5),
            '"}'
        );
    }

    /// @dev Field `k` of case `i`: lCheap, xCheap, lRich, xRich, feePips, baseOut.
    function _field(uint256 i, uint256 k) internal pure returns (string memory) {
        uint256 r = uint256(keccak256(abi.encode(SEED, i)));
        uint256[5] memory v;
        v[0] = 10 ** (12 + (r & 0xff) % 11) + (r >> 8) % 1e12;
        v[1] = 10 ** (15 + (r >> 48 & 0xff) % 12) + (r >> 56) % 1e15;
        v[2] = 10 ** (12 + (r >> 112 & 0xff) % 11) + (r >> 120) % 1e12;
        // A quarter of the cases sit inside a 0.6% gap, the rest anywhere up to +60%.
        uint256 ratioE18 = (r >> 176) % 4 == 0 ? 1e18 + (r >> 180) % 6e15 : 1e18 + (r >> 180) % 6e17;
        v[3] = _richX(v[0], v[1], v[2], ratioE18);
        uint24[4] memory fees = [uint24(100), 500, 3000, 10_000];
        v[4] = fees[(r >> 240) % 4];
        if (k < 5) return _str(v[k]);
        return _str(ArbMath.arbSize(v[0], v[1], v[2], v[3], uint24(v[4])));
    }

    function _str(uint256 v) internal pure returns (string memory) {
        return vm.toString(v);
    }
}
