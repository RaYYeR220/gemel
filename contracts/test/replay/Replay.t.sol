// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {ControlMarket} from "./ControlMarket.sol";

/// @notice A real swap tape replayed through two markets side by side, one tape second per Reactive block:
///         Gemel, one x·y=k pool spanning Base and Unichain, cleared each block at one price by the real hook and
///         clearing contracts; and the control, two plain v4 pools, one per chain, each with half of Gemel's depth,
///         kept in line by a perfect cross-chain arbitrageur once a second.
///
///         Every second: the tape's orders for that second are placed on their own chains, as Gemel market orders
///         and as the same exact-input swaps on that chain's control pool; one Reactive block runs; then one
///         arbitrage round across the control pools. After the tape, blocks run until Gemel's queue is empty.
///         Seconds in which nothing at all is waiting are passed in one jump, block numbers and clock together.
///
///         The run writes a ledger: every order (both markets' fills, Gemel's fill second), every arbitrage, and the
///         state of all three venues at every second something changed. `apps/bench/src/replay/score.ts` scores it.
contract ReplayTest is ControlMarket {
    string internal constant INPUT = "../data/replay-input.json";
    string internal constant RAW_DIR = "../results/raw";
    /// @notice Blocks after the tape's last second within which Gemel's queue must be empty.
    uint256 internal constant DRAIN_STEPS = 120;

    /// @notice One tape order, scaled.
    struct Trade {
        uint64 t;
        uint32 i;
        uint8 chain;
        bool isBuy;
        uint128 amountIn;
    }

    /// @notice One order as both markets filled it. `outcome` is the Gemel hook's status (1 still pending).
    struct OrderRec {
        uint32 i;
        uint8 chain;
        bool isBuy;
        uint8 outcome;
        uint64 gemelId;
        uint64 placedSec;
        uint64 filledSec;
        uint128 amountIn;
        uint128 gemelOut;
        uint128 controlOut;
        uint160 controlPreSqrtPriceX96;
    }

    struct ArbRec {
        uint64 sec;
        uint8 cheap;
        uint256 baseSize;
        uint256 quoteIn;
        uint256 quoteOut;
    }

    /// @notice All three venues from `sec` on: Gemel's reserves and each control pool's price.
    struct Snap {
        uint64 sec;
        uint256 gemelBase;
        uint256 gemelQuote;
        uint160 sqrtP0;
        uint160 sqrtP1;
    }

    OrderRec[] internal recs;
    uint256[] internal pendingRecs;
    ArbRec[] internal arbs;
    Snap[] internal snaps;

    string internal depthLabel;
    uint256 internal windowFrom;
    uint256 internal windowTo;
    uint256 internal scaleDiv;
    uint256 internal gemelSeedBase;
    uint256 internal gemelSeedQuote;
    uint256[2] internal gemelStart;
    uint256[2] internal gemelEnd;
    uint256[2] internal ctlEndBase;
    uint256[2] internal ctlEndQuote;
    uint256 internal drainSteps;

    function setUp() public {
        _deployLoop(false);
    }

    // ---------------------------------------------------------------- the runs

    /// @dev The real tape. Off unless GEMEL_REPLAY is set; GEMEL_REPLAY_DEPTH picks the depth level of the input
    ///      (0, the pinned one, writes `replay-ledger.json`); GEMEL_REPLAY_SECONDS replays only the first seconds.
    function test_replay_full() public {
        vm.skip(!vm.envOr("GEMEL_REPLAY", false));
        string memory json = vm.readFile(INPUT);
        uint256 depth = vm.envOr("GEMEL_REPLAY_DEPTH", uint256(0));
        string memory d = string.concat(".depths[", vm.toString(depth), "]");
        depthLabel = vm.parseJsonString(json, string.concat(d, ".label"));
        uint256 gb = vm.parseJsonUint(json, string.concat(d, ".gemelReserves.base"));
        uint256 gq = vm.parseJsonUint(json, string.concat(d, ".gemelReserves.quote"));
        windowFrom = vm.parseJsonUint(json, ".window.fromSec");
        windowTo = vm.parseJsonUint(json, ".window.toSec");
        scaleDiv = vm.parseJsonUint(json, ".scaleDiv");
        Trade[] memory trades = _readTrades(json);
        uint256 pilot = vm.envOr("GEMEL_REPLAY_SECONDS", uint256(0));
        if (pilot != 0) trades = _until(trades, windowFrom + pilot);

        _replay(trades, gb, gq);

        vm.createDir(RAW_DIR, true);
        string memory path = pilot != 0
            ? string.concat(RAW_DIR, "/replay-ledger-pilot.json")
            : depth == 0
                ? string.concat(RAW_DIR, "/replay-ledger.json")
                : string.concat(RAW_DIR, "/replay-ledger-", depthLabel, ".json");
        _writeLedger(path);
        emit log_named_string("ledger", path);
        emit log_named_uint("orders", recs.length);
        emit log_named_uint("batches", batches);
        emit log_named_uint("arbitrages", arbs.length);
        emit log_named_uint("inventory moves", movesSeen.length);
        emit log_named_uint("drain blocks", drainSteps);

        _assertOrdersSettled();
        _assertQuietAndSound();
    }

    /// @dev Six orders on both chains, two of them big enough to open a gap past the control pools' fee band.
    function test_replay_tinyTape() public {
        depthLabel = "tiny";
        windowFrom = 1_800_000_000;
        windowTo = windowFrom + 10;
        scaleDiv = 1;
        Trade[] memory t = new Trade[](6);
        t[0] = Trade(uint64(windowFrom), 0, 0, true, 400e6);
        t[1] = Trade(uint64(windowFrom), 1, 1, false, 0.05e18);
        t[2] = Trade(uint64(windowFrom + 1), 2, 0, false, 0.1e18);
        t[3] = Trade(uint64(windowFrom + 3), 3, 1, true, 50e6);
        t[4] = Trade(uint64(windowFrom + 3), 4, 0, true, 20e6);
        t[5] = Trade(uint64(windowFrom + 5), 5, 1, false, 0.3e18);
        _replay(t, 20e18, 34_000e6);

        assertEq(recs.length, 6);
        for (uint256 j; j < recs.length; ++j) {
            OrderRec storage r = recs[j];
            assertEq(r.outcome, STATUS_FILLED, "a Gemel order not filled");
            assertGt(r.gemelOut, 0);
            assertGt(r.controlOut, 0);
            assertLe(r.filledSec - r.placedSec, 3, "a Gemel order waited more than 3 blocks");
        }
        assertGt(arbs.length, 0, "the tape opens a gap past the band");
        for (uint256 j; j < arbs.length; ++j) {
            assertGt(arbs[j].quoteOut, arbs[j].quoteIn);
        }
        // After the arbitrage round the pools sit inside the band: P_rich / P_cheap ≤ 1/γ², i.e. √P_rich·γ ≤ √P_cheap
        // (one part in a million of slack for the pools' rounding).
        uint256 p0 = _controlPrice(0);
        uint256 p1 = _controlPrice(1);
        (uint256 lo, uint256 hi) = p0 < p1 ? (p0, p1) : (p1, p0);
        assertLe(hi * (1e6 - CONTROL_FEE) * 1e6, lo * (1e12 + 1e6), "control gap outside the fee band");

        _assertOrdersSettled();
        _assertQuietAndSound();

        vm.createDir(RAW_DIR, true);
        string memory path = string.concat(RAW_DIR, "/replay-ledger-tiny.json");
        _writeLedger(path);
        string memory json = vm.readFile(path);
        vm.removeFile(path);
        assertEq(vm.parseJsonUint(json, ".n.orders"), 6);
        assertTrue(vm.keyExistsJson(json, ".orders[5]"));
        assertFalse(vm.keyExistsJson(json, ".orders[6]"));
        assertEq(vm.parseJsonString(json, ".orders[0].gemel.outcome"), "filled");
        assertEq(vm.parseJsonUint(json, ".orders[0].control.amountOut"), recs[0].controlOut);
    }

    // ---------------------------------------------------------------- replay

    function _replay(Trade[] memory trades, uint256 gemelBase, uint256 gemelQuote) internal {
        _seedGemel(gemelBase, gemelQuote);
        (gemelStart[0], gemelStart[1]) = rc.reserves();
        _deployControl(gemelStart[0] / 2, gemelStart[1] / 2, _sqrtPriceX96Of(gemelStart[0], gemelStart[1]));
        vm.warp(windowFrom);

        uint256 n = trades.length;
        uint256 k;
        bool ctlDirty;
        while (k < n || pendingRecs.length != 0) {
            if (k == n && ++drainSteps > DRAIN_STEPS) break;
            // Nothing waiting anywhere: jump to the next order's second, blocks and clock together.
            if (k < n && trades[k].t > block.timestamp && pendingRecs.length == 0 && _quiet()) {
                vm.roll(vm.getBlockNumber() + (trades[k].t - block.timestamp));
                vm.warp(trades[k].t);
            }
            bool placed;
            while (k < n && trades[k].t == block.timestamp) {
                _placeTrade(trades[k]);
                ++k;
                placed = true;
            }
            require(k == n || trades[k].t > block.timestamp, "tape out of order");
            if (placed) {
                ctlDirty = true;
                _snap();
            }
            _round();
            bool changed = _resolvePending();
            if (ctlDirty) {
                ctlDirty = false;
                (bool traded, uint8 cheap, uint256 size, uint256 qi, uint256 qo) = _controlArb();
                if (traded) {
                    arbs.push(ArbRec(uint64(block.timestamp), cheap, size, qi, qo));
                    changed = true;
                }
            }
            if (changed) _snap();
        }
        _pump();
        (gemelEnd[0], gemelEnd[1]) = rc.reserves();
        for (uint8 c; c < 2; ++c) {
            (ctlEndBase[c], ctlEndQuote[c]) = _controlExit(c);
        }
    }

    /// @dev Gemel's pool, half on each chain, funded with `deal` (the replay's depth is past gETH's capped seed
    ///      mint); then blocks run until the deposits mature into shares.
    function _seedGemel(uint256 base, uint256 quote) internal {
        gemelSeedBase = base;
        gemelSeedQuote = quote;
        // casting to 'uint128' is safe because the replay's reserves are far below 2^128
        // forge-lint: disable-next-line(unsafe-typecast)
        (uint128 b, uint128 q) = (uint128(base / 2), uint128(quote / 2));
        _dealDeposit(0, lp, b, q);
        _dealDeposit(1, lp, b, q);
        _pump();
        require(rc.totalShares() > 0, "deposits never matured");
    }

    /// @dev `_deposit`, with the gETH dealt instead of minted. It is counted with the faucet's, as gETH made outside
    ///      the owner's seed mint, so the supply checks still add up.
    function _dealDeposit(uint8 c, address who, uint128 baseAmount, uint128 quoteAmount) internal {
        _collect();
        GemelChain memory chain = ch[c];
        deal(address(chain.gEth), who, baseAmount, true);
        gEthFaucet += baseAmount;
        usdcFunded += quoteAmount;
        chain.usdc.mint(who, quoteAmount);
        vm.startPrank(who);
        chain.gEth.approve(address(chain.hook), type(uint256).max);
        chain.usdc.approve(address(chain.hook), type(uint256).max);
        chain.hook.deposit(baseAmount, quoteAmount);
        vm.stopPrank();
        _collect();
    }

    /// @dev The order as a Gemel market order (fresh trader and recipient, no limit, no deadline) and as the same
    ///      exact-input swap on its chain's control pool.
    function _placeTrade(Trade memory tr) internal {
        OrderRec memory r;
        r.i = tr.i;
        r.chain = tr.chain;
        r.isBuy = tr.isBuy;
        r.amountIn = tr.amountIn;
        r.placedSec = uint64(block.timestamp);
        r.outcome = STATUS_PENDING;
        (r.gemelId,) = _place(tr.chain, tr.isBuy, tr.amountIn, 0, 0);
        r.controlPreSqrtPriceX96 = _controlPrice(tr.chain);
        // casting to 'uint128' is safe because an output is below the pool's reserve
        // forge-lint: disable-next-line(unsafe-typecast)
        r.controlOut = uint128(_controlSwap(tr.chain, tr.isBuy, tr.amountIn));
        recs.push(r);
        pendingRecs.push(recs.length - 1);
    }

    /// @dev Notes every Gemel order its hook has paid (or refunded) since the last block.
    function _resolvePending() internal returns (bool changed) {
        uint256 j;
        while (j < pendingRecs.length) {
            OrderRec storage r = recs[pendingRecs[j]];
            uint8 status = _status(r.chain, r.gemelId);
            if (status == STATUS_PENDING) {
                ++j;
                continue;
            }
            r.outcome = status;
            r.filledSec = uint64(block.timestamp);
            if (status == STATUS_FILLED) r.gemelOut = rc.settledOut(r.chain, r.gemelId);
            pendingRecs[j] = pendingRecs[pendingRecs.length - 1];
            pendingRecs.pop();
            changed = true;
        }
    }

    function _snap() internal {
        (uint256 rb, uint256 rq) = rc.reserves();
        snaps.push(Snap(uint64(block.timestamp), rb, rq, _controlPrice(0), _controlPrice(1)));
    }

    // ---------------------------------------------------------------- input

    function _readTrades(string memory json) internal pure returns (Trade[] memory trades) {
        uint256[] memory t = vm.parseJsonUintArray(json, ".flat.t");
        uint256[] memory idx = vm.parseJsonUintArray(json, ".flat.i");
        uint256[] memory chain = vm.parseJsonUintArray(json, ".flat.chain");
        bool[] memory isBuy = vm.parseJsonBoolArray(json, ".flat.isBuy");
        uint256[] memory amountIn = vm.parseJsonUintArray(json, ".flat.amountIn");
        uint256 n = t.length;
        require(idx.length == n && chain.length == n && isBuy.length == n && amountIn.length == n, "ragged input");
        trades = new Trade[](n);
        for (uint256 j; j < n; ++j) {
            require(j == 0 || t[j] >= t[j - 1], "tape out of order");
            require(chain[j] < 2, "unknown chain");
            // casting is safe: seconds fit 64 bits, indices 32, scaled amounts 128 (checked by the input)
            // forge-lint: disable-next-line(unsafe-typecast)
            trades[j] = Trade(uint64(t[j]), uint32(idx[j]), uint8(chain[j]), isBuy[j], uint128(amountIn[j]));
        }
    }

    /// @dev The trades before second `end`.
    function _until(Trade[] memory trades, uint256 end) internal pure returns (Trade[] memory out) {
        uint256 n;
        while (n < trades.length && trades[n].t < end) ++n;
        out = new Trade[](n);
        for (uint256 j; j < n; ++j) {
            out[j] = trades[j];
        }
    }

    // ---------------------------------------------------------------- ledger

    /// @dev The ledger as one JSON document, written line by line (integers as strings).
    function _writeLedger(string memory path) internal {
        vm.writeFile(path, "");
        vm.writeLine(path, _header());
        vm.writeLine(path, '"orders":[');
        uint256 n = recs.length;
        for (uint256 j; j < n; ++j) {
            vm.writeLine(path, string.concat(_orderJson(recs[j]), j + 1 == n ? "" : ","));
        }
        vm.writeLine(path, '],"arbs":[');
        n = arbs.length;
        for (uint256 j; j < n; ++j) {
            vm.writeLine(path, string.concat(_arbJson(arbs[j]), j + 1 == n ? "" : ","));
        }
        vm.writeLine(path, '],"reserves":[');
        n = snaps.length;
        for (uint256 j; j < n; ++j) {
            vm.writeLine(path, string.concat(_snapJson(snaps[j]), j + 1 == n ? "" : ","));
        }
        vm.writeLine(path, "]}");
    }

    function _header() internal view returns (string memory) {
        return string.concat(
            '{"schema":"gemel.replay-ledger/1","depth":"',
            depthLabel,
            '","window":{"fromSec":',
            _u(windowFrom),
            ',"toSec":',
            _u(windowTo),
            '},"scaleDiv":',
            _u(scaleDiv),
            ',"feePips":',
            _u(CONTROL_FEE),
            ",",
            _gemelJson(),
            _controlJson(),
            _checksJson(),
            '"n":{"orders":',
            _u(recs.length),
            ',"arbs":',
            _u(arbs.length),
            ',"reserves":',
            _u(snaps.length),
            "},"
        );
    }

    function _gemelJson() internal view returns (string memory) {
        return string.concat(
            '"gemel":{"seed":',
            _pair(gemelSeedBase, gemelSeedQuote),
            ',"start":',
            _pair(gemelStart[0], gemelStart[1]),
            ',"end":',
            _pair(gemelEnd[0], gemelEnd[1]),
            ',"totalShares":"',
            _u(rc.totalShares()),
            '","batches":',
            _u(batches),
            ',"inventoryMoves":',
            _u(movesSeen.length),
            ',"drainBlocks":',
            _u(drainSteps),
            "},"
        );
    }

    function _controlJson() internal view returns (string memory) {
        return string.concat(
            '"control":{"liquidity":["',
            _u(ctl[0].liquidity),
            '","',
            _u(ctl[1].liquidity),
            '"],"deposited":[',
            _pair(ctl[0].depositedBase, ctl[0].depositedQuote),
            ",",
            _pair(ctl[1].depositedBase, ctl[1].depositedQuote),
            '],"withdrawn":[',
            _pair(ctlEndBase[0], ctlEndQuote[0]),
            ",",
            _pair(ctlEndBase[1], ctlEndQuote[1]),
            '],"arbsUnprofitable":',
            _u(arbsUnprofitable),
            "},"
        );
    }

    function _checksJson() internal view returns (string memory) {
        string memory a = string.concat(
            '"checks":{"clearFailures":',
            _u(clearFailures),
            ',"opsFailures":',
            _u(opsFailures),
            ',"deliveryFailures":',
            _u(deliveryFailures),
            ',"misroutes":',
            _u(misroutes),
            ',"booksViolations":',
            _u(booksViolations)
        );
        return string.concat(
            a,
            ',"kViolations":',
            _u(kViolations),
            ',"limitViolations":',
            _u(limitViolations),
            ',"priceMismatches":',
            _u(priceMismatches),
            ',"stuckCallbacks":',
            _u(stuckCallbacks),
            ',"stuckOrders":',
            _u(stuckOrders),
            "},"
        );
    }

    function _orderJson(OrderRec storage r) internal view returns (string memory) {
        string memory head = string.concat(
            '{"i":',
            _u(r.i),
            ',"chain":',
            _u(r.chain),
            ',"side":"',
            r.isBuy ? "buy" : "sell",
            '","amountIn":"',
            _u(r.amountIn),
            '","placedSec":',
            _u(r.placedSec)
        );
        string memory gemel = string.concat(
            ',"gemel":{"id":',
            _u(r.gemelId),
            ',"amountOut":"',
            _u(r.gemelOut),
            '","filledSec":',
            r.outcome == STATUS_PENDING ? "null" : _u(r.filledSec),
            ',"outcome":"',
            _outcome(r.outcome),
            '"}'
        );
        return string.concat(
            head,
            gemel,
            ',"control":{"amountOut":"',
            _u(r.controlOut),
            '","preSqrtPriceX96":"',
            _u(r.controlPreSqrtPriceX96),
            '"}}'
        );
    }

    function _arbJson(ArbRec storage a) internal view returns (string memory) {
        return string.concat(
            '{"sec":',
            _u(a.sec),
            ',"cheap":',
            _u(a.cheap),
            ',"baseSize":"',
            _u(a.baseSize),
            '","quoteIn":"',
            _u(a.quoteIn),
            '","quoteOut":"',
            _u(a.quoteOut),
            '"}'
        );
    }

    function _snapJson(Snap storage s) internal view returns (string memory) {
        return string.concat(
            '{"sec":',
            _u(s.sec),
            ',"gemel":["',
            _u(s.gemelBase),
            '","',
            _u(s.gemelQuote),
            '"],"controlSqrtPriceX96":["',
            _u(s.sqrtP0),
            '","',
            _u(s.sqrtP1),
            '"]}'
        );
    }

    function _pair(uint256 base, uint256 quote) internal pure returns (string memory) {
        return string.concat('{"base":"', _u(base), '","quote":"', _u(quote), '"}');
    }

    function _outcome(uint8 status) internal pure returns (string memory) {
        if (status == STATUS_FILLED) return "filled";
        if (status == STATUS_REFUNDED) return "refunded";
        if (status == STATUS_RECLAIMED) return "reclaimed";
        return "pending";
    }

    function _u(uint256 v) internal pure returns (string memory) {
        return vm.toString(v);
    }
}
