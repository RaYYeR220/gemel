// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {ControlMarket} from "./ControlMarket.sol";

/// @notice A real swap tape replayed through Gemel and its controls side by side, one tape second per Reactive
///         block. Gemel is one x·y=k pool spanning Base and Unichain, cleared each block at one price by the real
///         hook and clearing contracts. Each control is two plain v4 pools, one per chain, holding Gemel's depth
///         between them (split evenly or by the real pools' depth, at the real pools' fee tier or Gemel's), kept in
///         line by a perfect cross-chain arbitrageur once a second.
///
///         Every second: the tape's orders for that second are placed on their own chains, as Gemel market orders
///         and as the same exact-input swaps on that chain's pool of every control; one Reactive block runs; then
///         one arbitrage round in each control. After the tape, blocks run until Gemel's queue is empty. Seconds in
///         which nothing at all is waiting are passed in one jump, block numbers and clock together.
///
///         The run writes a ledger: every order (Gemel's fill and fill second, every control's fill and pool price
///         before it), every arbitrage, and the state of every venue at every second something changed.
///         `apps/bench/src/replay/score.ts` scores it.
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

    /// @notice One order as every market filled it. `outcome` is the Gemel hook's status (1 still pending);
    ///         `controlOut` and `controlPre` hold one entry per control.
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
        uint256[] controlOut;
        uint256[] controlPre;
    }

    struct ArbRec {
        uint64 sec;
        uint8 control;
        uint8 cheap;
        uint256 baseSize;
        uint256 quoteIn;
        uint256 quoteOut;
    }

    /// @notice Every venue from `sec` on: Gemel's reserves and each control's two pool prices (Base, Unichain).
    struct Snap {
        uint64 sec;
        uint256 gemelBase;
        uint256 gemelQuote;
        uint256[] sqrtP;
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
    mapping(uint256 control => uint256[2]) internal ctlEndBase;
    mapping(uint256 control => uint256[2]) internal ctlEndQuote;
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
        ControlSpec[] memory specs = _readControls(json, d);
        Trade[] memory trades = _readTrades(json);
        uint256 pilot = vm.envOr("GEMEL_REPLAY_SECONDS", uint256(0));
        if (pilot != 0) trades = _until(trades, windowFrom + pilot);

        _replay(trades, gb, gq, specs);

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

    /// @dev Six orders on both chains, two of them big enough to open a gap past the control pools' fee bands. Two
    ///      controls: an even split at 0.30% and an 80/20 split at 0.05%.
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
        ControlSpec[] memory specs = new ControlSpec[](2);
        specs[0] = ControlSpec("even-30", 3000, 60, [uint256(10e18), 10e18], [uint256(17_000e6), 17_000e6]);
        specs[1] = ControlSpec("depth-5", 500, 10, [uint256(16e18), 4e18], [uint256(27_200e6), 6_800e6]);
        _replay(t, 20e18, 34_000e6, specs);

        assertEq(recs.length, 6);
        for (uint256 j; j < recs.length; ++j) {
            OrderRec storage r = recs[j];
            assertEq(r.outcome, STATUS_FILLED, "a Gemel order not filled");
            assertGt(r.gemelOut, 0);
            assertGt(r.controlOut[0], 0);
            assertGt(r.controlOut[1], 0);
            assertLe(r.filledSec - r.placedSec, 3, "a Gemel order waited more than 3 blocks");
        }
        uint256[2] memory perControl;
        for (uint256 j; j < arbs.length; ++j) {
            assertGt(arbs[j].quoteOut, arbs[j].quoteIn);
            ++perControl[arbs[j].control];
        }
        assertGt(perControl[0], 0, "the tape opens a gap past the 0.30% band");
        assertGt(perControl[1], 0, "the tape opens a gap past the 0.05% band");
        // After the arbitrage round each control sits inside its band: P_rich / P_cheap ≤ 1/γ², i.e.
        // √P_rich·γ ≤ √P_cheap (one part in a million of slack for the pools' rounding).
        for (uint256 v; v < 2; ++v) {
            uint256 p0 = _controlPrice(v, 0);
            uint256 p1 = _controlPrice(v, 1);
            (uint256 lo, uint256 hi) = p0 < p1 ? (p0, p1) : (p1, p0);
            assertLe(hi * (1e6 - ctl[v].fee) * 1e6, lo * (1e12 + 1e6), "control gap outside its fee band");
        }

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
        assertEq(vm.parseJsonUint(json, ".orders[0].control.amountOut[1]"), recs[0].controlOut[1]);
        assertEq(vm.parseJsonUint(json, ".controls[1].feePips"), 500);
    }

    // ---------------------------------------------------------------- replay

    function _replay(Trade[] memory trades, uint256 gemelBase, uint256 gemelQuote, ControlSpec[] memory specs)
        internal
    {
        _seedGemel(gemelBase, gemelQuote);
        (gemelStart[0], gemelStart[1]) = rc.reserves();
        _deployControls(specs, _sqrtPriceX96Of(gemelStart[0], gemelStart[1]));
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
                if (_arbRound()) changed = true;
            }
            if (changed) _snap();
        }
        _pump();
        (gemelEnd[0], gemelEnd[1]) = rc.reserves();
        for (uint256 v; v < ctl.length; ++v) {
            for (uint8 c; c < 2; ++c) {
                (ctlEndBase[v][c], ctlEndQuote[v][c]) = _controlExit(v, c);
            }
        }
    }

    /// @dev One arbitrage round in every control; whether any traded.
    function _arbRound() internal returns (bool traded) {
        for (uint256 v; v < ctl.length; ++v) {
            (bool ok, uint8 cheap, uint256 size, uint256 qi, uint256 qo) = _controlArb(v);
            if (!ok) continue;
            // casting to 'uint8' is safe because a replay runs a handful of controls
            // forge-lint: disable-next-line(unsafe-typecast)
            arbs.push(ArbRec(uint64(block.timestamp), uint8(v), cheap, size, qi, qo));
            traded = true;
        }
    }

    /// @dev Gemel's pool, half on each chain, funded with `deal` (the replay's depth is past gETH's capped seed
    ///      mint); then blocks run until the deposits mature into shares. One curve prices both chains, so how its
    ///      custody is split does not move its price.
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
    ///      exact-input swap on its chain's pool of every control.
    function _placeTrade(Trade memory tr) internal {
        OrderRec storage r = recs.push();
        r.i = tr.i;
        r.chain = tr.chain;
        r.isBuy = tr.isBuy;
        r.amountIn = tr.amountIn;
        r.placedSec = uint64(block.timestamp);
        r.outcome = STATUS_PENDING;
        (r.gemelId,) = _place(tr.chain, tr.isBuy, tr.amountIn, 0, 0);
        for (uint256 v; v < ctl.length; ++v) {
            r.controlPre.push(_controlPrice(v, tr.chain));
            r.controlOut.push(_controlSwap(v, tr.chain, tr.isBuy, tr.amountIn));
        }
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
        Snap storage s = snaps.push();
        s.sec = uint64(block.timestamp);
        (s.gemelBase, s.gemelQuote) = rc.reserves();
        for (uint256 v; v < ctl.length; ++v) {
            s.sqrtP.push(_controlPrice(v, 0));
            s.sqrtP.push(_controlPrice(v, 1));
        }
    }

    // ---------------------------------------------------------------- input

    /// @dev The controls of depth level `d` (a JSON path), in input order.
    function _readControls(string memory json, string memory d) internal view returns (ControlSpec[] memory specs) {
        uint256 n;
        while (vm.keyExistsJson(json, string.concat(d, ".controls[", vm.toString(n), "]"))) ++n;
        require(n > 0 && n < 256, "no controls");
        specs = new ControlSpec[](n);
        for (uint256 v; v < n; ++v) {
            specs[v] = _readControl(json, string.concat(d, ".controls[", vm.toString(v), "]"));
        }
    }

    function _readControl(string memory json, string memory k) internal pure returns (ControlSpec memory s) {
        s.label = vm.parseJsonString(json, string.concat(k, ".label"));
        uint256 fee = vm.parseJsonUint(json, string.concat(k, ".feePips"));
        uint256 spacing = vm.parseJsonUint(json, string.concat(k, ".tickSpacing"));
        require(fee < 1e6 && spacing > 0 && spacing < 2 ** 15, "bad control");
        // casting is safe: both were just checked against their types
        // forge-lint: disable-start(unsafe-typecast)
        s.fee = uint24(fee);
        s.spacing = int24(int256(spacing));
        // forge-lint: disable-end(unsafe-typecast)
        for (uint256 c; c < 2; ++c) {
            string memory r = string.concat(k, ".reserves[", vm.toString(c), "]");
            s.base[c] = vm.parseJsonUint(json, string.concat(r, ".base"));
            s.quote[c] = vm.parseJsonUint(json, string.concat(r, ".quote"));
        }
    }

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
        vm.writeLine(path, '"controls":[');
        for (uint256 v; v < ctl.length; ++v) {
            vm.writeLine(path, string.concat(_controlJson(v), v + 1 == ctl.length ? "" : ","));
        }
        vm.writeLine(path, '],"orders":[');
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
            '{"schema":"gemel.replay-ledger/2","depth":"',
            depthLabel,
            '","window":{"fromSec":',
            _u(windowFrom),
            ',"toSec":',
            _u(windowTo),
            '},"scaleDiv":',
            _u(scaleDiv),
            ",",
            _gemelJson(),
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
            '"gemel":{"feePips":',
            _u(rc.FEE_PIPS()),
            ',"seed":',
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

    function _controlJson(uint256 v) internal view returns (string memory) {
        Control storage m = ctl[v];
        string memory head = string.concat(
            '{"label":"',
            m.label,
            '","feePips":',
            _u(m.fee),
            ',"tickSpacing":',
            _u(uint256(int256(m.spacing))),
            ',"liquidity":["',
            _u(m.pools[0].liquidity),
            '","',
            _u(m.pools[1].liquidity),
            '"]'
        );
        return string.concat(
            head,
            ',"deposited":[',
            _pair(m.pools[0].depositedBase, m.pools[0].depositedQuote),
            ",",
            _pair(m.pools[1].depositedBase, m.pools[1].depositedQuote),
            '],"withdrawn":[',
            _pair(ctlEndBase[v][0], ctlEndQuote[v][0]),
            ",",
            _pair(ctlEndBase[v][1], ctlEndQuote[v][1]),
            '],"arbsUnprofitable":',
            _u(m.arbsUnprofitable),
            "}"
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
            ',"control":{"amountOut":',
            _list(r.controlOut),
            ',"preSqrtPriceX96":',
            _list(r.controlPre),
            "}}"
        );
    }

    function _arbJson(ArbRec storage a) internal view returns (string memory) {
        return string.concat(
            '{"control":',
            _u(a.control),
            ',"sec":',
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

    /// @dev `controlSqrtPriceX96[v]` is control v's [Base, Unichain] pool prices.
    function _snapJson(Snap storage s) internal view returns (string memory out) {
        out = string.concat(
            '{"sec":',
            _u(s.sec),
            ',"gemel":["',
            _u(s.gemelBase),
            '","',
            _u(s.gemelQuote),
            '"],"controlSqrtPriceX96":['
        );
        for (uint256 j; j < s.sqrtP.length; j += 2) {
            out = string.concat(out, j == 0 ? '["' : ',["', _u(s.sqrtP[j]), '","', _u(s.sqrtP[j + 1]), '"]');
        }
        out = string.concat(out, "]}");
    }

    /// @dev A JSON array of integer strings.
    function _list(uint256[] storage xs) internal view returns (string memory out) {
        out = "[";
        for (uint256 j; j < xs.length; ++j) {
            out = string.concat(out, j == 0 ? '"' : ',"', _u(xs[j]), '"');
        }
        out = string.concat(out, "]");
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
