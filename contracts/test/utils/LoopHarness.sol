// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Vm} from "forge-std/Test.sol";
import {IReactive} from "@reactive/src/interfaces/IReactive.sol";
import {ISystemContract} from "@reactive/src/interfaces/ISystemContract.sol";

import {Asset, Fill} from "../../src/GemelTypes.sol";
import {IGemelClearing} from "../../src/interfaces/IGemelClearing.sol";
import {IGemelHook} from "../../src/interfaces/IGemelHook.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";

import {Book} from "../../src/clearing/Book.sol";
import {Operations} from "../../src/clearing/Operations.sol";
import {GemelClearing} from "../../src/clearing/GemelClearing.sol";
import {Outbox} from "../../src/clearing/Outbox.sol";
import {GemelHook} from "../../src/hook/GemelHook.sol";
import {GemelClearingHarness} from "./GemelClearingHarness.sol";
import {GemelFixture} from "./GemelFixture.sol";
import {MockSystem, MockSystemLib, VmEtch} from "./MockSystem.sol";
import {MockTokenMessenger} from "./MockTokenMessenger.sol";

/// @notice Reactive's system contract while one reaction is metered. Subscriptions live exactly where `MockSystem`
///         keeps them, so swapping the code in and out loses nothing; a callback request costs one event, about what
///         it costs on Lasna, instead of storing the whole payload.
contract LoopMeter {
    event CallbackRequested(uint256 chainId, address recipient, uint64 gasLimit, bytes payload);

    /// @dev `MockSystem.queued`: untouched here, kept so `_subs` sits in the same slot.
    ISystemContract.CallbackConfiguration_V_1_0[] internal _queued;
    mapping(bytes32 => bool) internal _subs;

    function subscribe(uint256 c, address a, uint256 t0, uint256 t1, uint256 t2, uint256 t3) external {
        _subs[keccak256(abi.encode(msg.sender, c, a, t0, t1, t2, t3))] = true;
    }

    function unsubscribe(uint256 c, address a, uint256 t0, uint256 t1, uint256 t2, uint256 t3) external {
        delete _subs[keccak256(abi.encode(msg.sender, c, a, t0, t1, t2, t3))];
    }

    function requestCallbackV_1_0(ISystemContract.CallbackConfiguration_V_1_0 memory c) external {
        if (c.gasLimit < 100_000) return;
        emit CallbackRequested(c.chainId, c.recipient, c.gasLimit, c.payload);
    }
}

/// @notice Both Gemel chains and the clearing contract, run together in one EVM as the live system runs them.
///         Base Sepolia (chain 0, chain id 84532) and Unichain Sepolia (chain 1, chain id 1301) each get a
///         PoolManager, gETH, USDC, a callback proxy, a CCTP messenger and a hook; the clearing contract hears them
///         through `MockSystem`, Reactive's system contract.
///
///         One `_round` is one Lasna block:
///         1. every subscribed hook or messenger log recorded so far becomes a reaction of its own, in the order it
///            was emitted;
///         2. the block advances by one (and one second) and, while the clearing contract is subscribed to Cron1,
///            the tick of the block before is reacted to;
///         3. every callback the clearing contract requested is delivered through its chain's callback proxy, with
///            the clearing contract's address injected and what the gas limit leaves the receiver on Lasna's
///            callback path, (limit - 176k) * 63/64; `_failNextDelivery` loses one instead;
///         4. CCTP burns `CCTP_BLOCKS` blocks old are minted on the other chain by its messenger, net of a 1.3 bps
///            fee (or, with `_cctpFeeAtMax`, of the burn's whole `maxFee`, as Circle's forwarder keeps live).
///         `_pump` runs rounds until nothing is left to happen.
///
///         Along the way it keeps what a test needs to judge the run: every order placed and the price of every
///         batch, every settlement requested, gETH burned for a teleport and not yet minted, USDC burned for CCTP
///         and not yet minted, CCTP's fees, and counts of what must never happen: a failed clearing or tick, a
///         settlement priced off its batch, a fill below its limit or past its deadline, books that stop adding up
///         to the reserves, the curve's k shrinking on anything but LP and inventory flows or an undone fill.
abstract contract LoopHarness is GemelFixture {
    address internal constant SYSTEM = 0x8888888888888888888888888888888888888888;
    address internal constant CRON = 0x0000000000000000000000000000000000fffFfF;
    uint256 internal constant CRON1 = 0xf02d6ea5c22a71cffe930a4523fcb4f129be6c804db50e4202fb4e0b07ccb514;
    uint256 internal constant IGNORE = 0xa65f96fc951c35ead38878e0f0b7a3c744a6f5ccc1476b313353ce31712313ad;
    uint256 internal constant MINT_AND_WITHDRAW = 0x50c55e915134d457debfa58eb6f4342956f8b0616d51a89a3659360178e1ab63;

    uint256 internal constant BASE_CHAIN_ID = 84532;
    uint256 internal constant UNI_CHAIN_ID = 1301;
    uint32 internal constant BASE_DOMAIN = 6;
    uint32 internal constant UNI_DOMAIN = 10;

    /// @notice Lasna blocks between a CCTP burn and its mint on the other chain.
    uint256 internal constant CCTP_BLOCKS = 4;
    /// @notice CCTP's fee, per 100,000 of the burned amount: 1.3 bps.
    uint256 internal constant CCTP_FEE_PER_100K = 13;
    /// @notice What Lasna's callback path keeps of a callback's gas limit before the receiver runs.
    uint256 internal constant CALLBACK_OVERHEAD = 176_000;
    /// @notice Most rounds `_pump` runs before it calls the loop stuck.
    uint256 internal constant MAX_ROUNDS = 400;
    uint40 internal constant START_TIME = 1_700_000_000;

    uint8 internal constant STATUS_PENDING = 1;
    uint8 internal constant STATUS_FILLED = 2;
    uint8 internal constant STATUS_REFUNDED = 3;
    uint8 internal constant STATUS_RECLAIMED = 4;

    /// @notice A hook or messenger log waiting for its reaction.
    struct Origin {
        uint8 chain;
        address emitter;
        uint256 topic0;
        uint256 topic1;
        uint256 topic2;
        uint256 topic3;
        bytes data;
        uint256 blockNumber;
        uint256 logIndex;
    }

    /// @notice A CCTP burn on its way to the other chain, and the `maxFee` it offered.
    struct Mint {
        uint8 to;
        uint256 amount;
        uint256 maxFee;
        uint256 dueBlock;
    }

    /// @notice A deposit as the clearing contract recorded it.
    struct Dep {
        uint8 chain;
        uint64 id;
        address lp;
        uint128 baseAmount;
        uint128 quoteAmount;
    }

    /// @notice The books as a reaction found them: enough to say what it may do to the reserves.
    struct Before {
        int256 netB;
        int256 netQ;
        uint256 rb;
        uint256 rq;
        uint256 total;
        bool indebted;
        uint256 bps;
        uint256 flat;
        Operations.Move mb;
        Operations.Move mq;
        // the outbox entry an inventory acknowledgement answers is there, for its chain
        bool ack;
        // the order an OrderReclaimed or FillSkipped names: whether it stands as a fill (Settling, or Done with a
        // settlement, and not a refund), its state, and the amount that fill pays (possibly 0)
        bool standing;
        uint8 state;
        uint256 fill;
        // the deposit a tick may mature, as its queue position plus one
        uint256 dep;
    }

    /// @notice What a reaction is expected to do to the reserves, net of debt, summed over its flows.
    struct Expect {
        int256 b;
        int256 q;
        bool shrinks;
        bool clearing;
    }

    /// @notice An order as its hook placed it.
    struct OrderInfo {
        uint8 chain;
        uint64 id;
        address recipient;
        bool isBuy;
        uint128 amountIn;
        uint128 minOut;
        uint40 deadline;
        uint40 placedAt;
    }

    /// @notice A `settle` callback the clearing contract asked for, first request or resend.
    struct SettleCall {
        uint8 chain;
        uint64 settleId;
        uint64 batchId;
        uint256 priceX96;
        uint256 items;
        uint256 atBlock;
        uint256 atTime;
        bool dropped;
    }

    /// @notice An inventory move the clearing contract started.
    struct MoveSeen {
        uint8 asset;
        uint8 from;
        uint8 to;
        uint128 amount;
        uint64 id;
    }

    /// @notice One reaction measured against `LoopMeter`.
    struct GasRow {
        string label;
        uint256 gas;
        uint256 callbacks;
    }

    MockSystem internal sys;
    GemelClearing internal rc;
    address internal engine;
    GemelChain[2] internal ch;
    address internal lp;

    bytes internal _mockCode;
    bytes internal _meterCode;

    Origin[] internal _origins;
    uint256 internal _originHead;
    Mint[] internal _mints;
    uint256 internal _mintHead;
    uint256[2] internal _drop;
    uint256 internal _nonce;

    OrderInfo[] internal orders;
    mapping(uint256 key => uint256 indexPlusOne) internal _orderAt;
    SettleCall[] internal settleCalls;
    mapping(uint64 settleId => uint256) internal settleRequests;
    MoveSeen[] internal movesSeen;

    mapping(uint64 batchId => uint256) internal batchPrice;
    mapping(uint64 batchId => uint256) internal batchBlock;
    mapping(uint64 batchId => uint256) internal batchFilled;
    mapping(uint64 batchId => uint8) internal batchChains;
    uint64 internal lastBatch;
    uint256 internal batches;

    /// @dev gETH a hook reported burned for a teleport, less what a hook reported minted; each id counted once.
    uint256 internal gEthInTransit;
    mapping(uint64 id => bool) internal _burnSeen;
    mapping(uint64 id => bool) internal _mintSeen;
    uint256 internal gEthFaucet;
    uint256 internal usdcFunded;
    uint256 internal usdcInFlight;
    uint256 internal cctpFees;
    uint256 internal cctpMints;
    uint64 internal maxMoveId;

    uint256 internal reactions;
    uint256 internal deliveries;
    uint256 internal dropped;
    uint256 internal deliveryFailures;
    uint256 internal misroutes;
    uint256 internal clearFailures;
    uint256 internal opsFailures;
    uint256 internal stuckCallbacks;
    uint256 internal stuckOrders;
    uint256 internal booksViolations;
    uint256 internal kViolations;
    uint256 internal limitViolations;
    uint256 internal priceMismatches;
    /// @dev Reactions whose change to the reserves (net of debt) was not exactly what their flows add up to.
    uint256 internal reserveDeltaViolations;
    /// @dev Deposits in the order the clearing contract recorded them; one matures per tick, oldest first.
    Dep[] internal _deps;
    uint256 internal _depHead;
    mapping(uint256 key => bool) internal _depSeen;
    /// @dev Lowest total of LP shares seen after any reaction.
    uint256 internal minTotalShares = type(uint256).max;
    /// @dev Sends lost and payouts refused, per callback (`_callbackKey`).
    mapping(bytes32 key => uint256) internal lostSends;
    mapping(bytes32 key => uint256) internal refusals;
    /// @dev CCTP keeps the burn's whole `maxFee`, as Circle's forwarder does live, instead of 1.3 bps.
    bool internal _cctpFeeAtMax;
    /// @dev The last `settle` delivered: its items, gas limit, receiver budget and the gas the delivery took.
    uint256 internal lastSettleItems;
    uint256 internal lastSettleLimit;
    uint256 internal lastSettleBudget;
    uint256 internal lastSettleGas;
    uint256 internal _lastItems;
    /// @dev Fills sent that pay nothing: a market order cleared at a price its input buys none of (a pool emptied
    ///      to dust). Counted, not judged.
    uint256 internal zeroFills;

    bool internal _metering;
    GasRow[] internal gasRows;

    // ---------------------------------------------------------------- setup

    /// @dev Deploys both chains and the clearing contract and wires them as the deploy script will: each hook bound
    ///      to the other as its CCTP recipient, both lanes configured and both lanes' USDC set. With `harnessRc`, the
    ///      clearing contract is `GemelClearingHarness`, for tests that set its books directly.
    function _deployLoop(bool harnessRc) internal {
        vm.warp(START_TIME);
        vm.roll(100);
        sys = MockSystemLib.install(VmEtch(address(vm)));
        _mockCode = address(sys).code;
        _meterCode = address(new LoopMeter()).code;
        rc = harnessRc ? GemelClearing(new GemelClearingHarness(address(this))) : new GemelClearing(address(this));
        engine = address(rc.engine());

        GemelChain memory base = _deployChain(0, address(rc), UNI_DOMAIN);
        GemelChain memory uni = _deployChain(1, address(rc), BASE_DOMAIN);
        base.hook.setRemoteHook(address(uni.hook));
        uni.hook.setRemoteHook(address(base.hook));
        ch[0] = base;
        ch[1] = uni;

        rc.configureChain(0, BASE_CHAIN_ID, address(base.hook), address(base.messenger));
        rc.configureChain(1, UNI_CHAIN_ID, address(uni.hook), address(uni.messenger));
        rc.setUsdc(0, address(base.usdc));
        rc.setUsdc(1, address(uni.usdc));

        lp = makeAddr("lp");
        vm.label(address(rc), "GemelClearing");
        vm.label(engine, "ClearingEngine");
        vm.label(SYSTEM, "ReactiveSystem");
        // Starts log recording; nothing emitted while deploying is a reaction.
        vm.getRecordedLogs();
    }

    /// @dev One LP seeds both chains and the deposits mature: shares minted, inventory on each chain as deposited.
    ///      Keep both deposits at one ratio, so the pool takes all of the second.
    function _seedPool(uint128 base0, uint128 quote0, uint128 base1, uint128 quote1) internal {
        _deposit(0, lp, base0, quote0);
        _deposit(1, lp, base1, quote1);
        _pump();
    }

    // ---------------------------------------------------------------- traders and LPs

    /// @dev A fresh trader pays `amountIn` on chain `c` into a buy (USDC) or a sell (gETH) for a fresh recipient.
    function _place(uint8 c, bool isBuy, uint128 amountIn, uint128 minOut, uint40 deadline)
        internal
        returns (uint64 orderId, address recipient)
    {
        _collect();
        GemelChain memory chain = ch[c];
        address trader = _fresh("trader");
        recipient = _fresh("recipient");
        if (isBuy) {
            usdcFunded += amountIn;
            _fund(chain, trader, 0, amountIn);
        } else if (amountIn <= chain.gEth.FAUCET_AMOUNT()) {
            // A sell this small is paid from the faucet, as a tester would.
            vm.prank(trader);
            chain.gEth.faucet();
            gEthFaucet += chain.gEth.FAUCET_AMOUNT();
            _fund(chain, trader, 0, 0);
        } else {
            _fund(chain, trader, amountIn, 0);
        }
        orderId = chain.hook.nextOrderId();
        _swapExactIn(chain, trader, isBuy, amountIn, _hookData(recipient, minOut, deadline));
        _collect();
    }

    function _buy(uint8 c, uint128 quoteIn, uint128 minOut, uint40 deadline)
        internal
        returns (uint64 orderId, address recipient)
    {
        return _place(c, true, quoteIn, minOut, deadline);
    }

    function _sell(uint8 c, uint128 baseIn, uint128 minOut, uint40 deadline)
        internal
        returns (uint64 orderId, address recipient)
    {
        return _place(c, false, baseIn, minOut, deadline);
    }

    /// @dev `who` deposits on chain `c`, funded for it first.
    function _deposit(uint8 c, address who, uint128 baseAmount, uint128 quoteAmount) internal {
        _collect();
        GemelChain memory chain = ch[c];
        if (baseAmount > 0) chain.gEth.ownerMint(who, baseAmount);
        if (quoteAmount > 0) {
            usdcFunded += quoteAmount;
            chain.usdc.mint(who, quoteAmount);
        }
        vm.startPrank(who);
        chain.gEth.approve(address(chain.hook), type(uint256).max);
        chain.usdc.approve(address(chain.hook), type(uint256).max);
        chain.hook.deposit(baseAmount, quoteAmount);
        vm.stopPrank();
        _collect();
    }

    function _withdraw(uint8 c, address who, uint128 shares, uint128 minBase, uint128 minQuote) internal {
        _collect();
        vm.prank(who);
        ch[c].hook.requestWithdraw(shares, minBase, minQuote);
        _collect();
    }

    /// @dev Anyone reclaims order `id` on chain `c`; the input goes back to its recipient.
    function _reclaim(uint8 c, uint64 id) internal {
        _collect();
        ch[c].hook.reclaim(id);
        _collect();
    }

    /// @dev The next callback for chain `c` is lost on the way.
    function _failNextDelivery(uint8 c) internal {
        ++_drop[c];
    }

    function _fresh(string memory tag) internal returns (address) {
        return address(uint160(uint256(keccak256(abi.encode(tag, ++_nonce)))));
    }

    // ---------------------------------------------------------------- the loop

    /// @dev Runs rounds until nothing is left to happen: no log waiting for its reaction, no callback queued, no
    ///      CCTP mint on the way and Cron1 off.
    function _pump() internal returns (uint256 rounds) {
        _collect();
        while (!_quiet()) {
            require(rounds < MAX_ROUNDS, "loop never went quiet");
            _round();
            ++rounds;
        }
    }

    /// @dev Runs `n` rounds whatever happens in them.
    function _rounds(uint256 n) internal {
        for (uint256 i; i < n; ++i) {
            _round();
        }
    }

    /// @dev One Lasna block; see the contract notes.
    function _round() internal {
        _collect();
        _reactOrigins();
        uint256 n = vm.getBlockNumber();
        vm.roll(n + 1);
        vm.warp(vm.getBlockTimestamp() + 1);
        if (_cronOn()) _react(_cronLog(n));
        _deliverAll();
        _mintDue();
    }

    /// @dev Reacts to every log still waiting, each in a reaction of its own, without moving the block.
    function _reactOrigins() internal {
        _collect();
        while (_originHead < _origins.length) {
            Origin storage o = _origins[_originHead++];
            if (!_subscribed(o)) continue;
            IReactive.LogRecord memory l;
            l.chainId = _chainIdOf(o.chain);
            l.contractAddress = o.emitter;
            l.topic0 = o.topic0;
            l.topic1 = o.topic1;
            l.topic2 = o.topic2;
            l.topic3 = o.topic3;
            l.data = o.data;
            l.blockNumber = o.blockNumber;
            l.logIndex = o.logIndex;
            l.txHash = uint256(keccak256(abi.encode(o.chain, o.blockNumber, o.logIndex)));
            _react(l);
        }
    }

    function _quiet() internal returns (bool) {
        _collect();
        return _originHead == _origins.length && sys.queuedLength() == 0 && _mintHead == _mints.length && !_cronOn();
    }

    function _cronOn() internal view returns (bool) {
        return sys.isSubscribed(address(rc), block.chainid, CRON, CRON1, IGNORE, IGNORE, IGNORE);
    }

    function _cronLog(uint256 blockNumber) internal view returns (IReactive.LogRecord memory l) {
        l.chainId = block.chainid;
        l.contractAddress = CRON;
        l.topic0 = CRON1;
        l.topic1 = blockNumber;
        l.blockNumber = blockNumber;
        l.txHash = uint256(keccak256(abi.encode("cron", blockNumber)));
    }

    function _subscribed(Origin storage o) internal view returns (bool) {
        uint256 chainId = _chainIdOf(o.chain);
        if (o.topic0 == MINT_AND_WITHDRAW) {
            return sys.isSubscribed(address(rc), chainId, o.emitter, MINT_AND_WITHDRAW, o.topic1, IGNORE, IGNORE);
        }
        return sys.isSubscribed(address(rc), chainId, o.emitter, o.topic0, IGNORE, IGNORE, IGNORE);
    }

    function _chainIdOf(uint8 c) internal pure returns (uint256) {
        return c == 0 ? BASE_CHAIN_ID : UNI_CHAIN_ID;
    }

    // ---------------------------------------------------------------- reactions

    /// @dev One reaction as the system contract delivers it. Metered, it runs against `LoopMeter` and is recorded
    ///      in `gasRows`. Afterwards the books are checked: inventory less deficits plus what is in flight must equal
    ///      the reserves, and k may shrink only on an LP or inventory flow or an undone fill.
    function _react(IReactive.LogRecord memory l) internal {
        _collect();
        Before memory pre = _before(l);
        if (_metering) {
            vm.etch(SYSTEM, _meterCode);
            vm.cool(address(rc));
            vm.cool(engine);
        }
        vm.prank(SYSTEM);
        rc.react(l);
        uint256 used = vm.lastFrameGas().gasTotalUsed;
        Vm.Log[] memory logs = vm.getRecordedLogs();
        if (_metering) vm.etch(SYSTEM, _mockCode);
        ++reactions;
        Expect memory e;
        (string memory label, uint256 callbacks) = _scanRc(logs, l, pre, e);
        if (_metering) gasRows.push(GasRow(label, used, callbacks));
        _expectOrigin(l, pre, e);
        _checkBooks(l, pre, e);
    }

    /// @dev Reads what one reaction emitted: batches, failures, moves, and (metered) the callbacks it requested,
    ///      which go back into the system contract's queue. Returns a label for the reaction and its callbacks.
    /// @dev What one reaction did, as far as labelling it goes.
    struct Seen {
        bool onTick;
        bool cleared;
        bool minted;
        uint8 sentKind;
        uint8 sentAttempt;
        int8 moveAsset;
        uint256 callbacks;
    }

    function _scanRc(Vm.Log[] memory logs, IReactive.LogRecord memory l, Before memory pre, Expect memory e)
        internal
        returns (string memory label, uint256 callbacks)
    {
        Seen memory seen;
        seen.onTick = l.contractAddress == CRON;
        seen.moveAsset = -1;
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory g = logs[i];
            if (g.emitter == SYSTEM && g.topics[0] == LoopMeter.CallbackRequested.selector) {
                _requeue(g.data);
                ++seen.callbacks;
            } else if (g.emitter == address(rc)) {
                _noteRcEvent(g, seen, pre, e);
            }
        }
        callbacks = seen.callbacks;
        label = seen.onTick
            ? _tickLabel(seen.cleared, seen.sentKind, seen.sentAttempt, seen.moveAsset, seen.minted)
            : _eventLabel(l.topic0);
    }

    /// @dev Puts a callback request `LoopMeter` recorded back into the system contract's queue.
    function _requeue(bytes memory data) internal {
        (uint256 chainId, address recipient, uint64 gasLimit, bytes memory payload) =
            abi.decode(data, (uint256, address, uint64, bytes));
        sys.requestCallbackV_1_0(ISystemContract.CallbackConfiguration_V_1_0(chainId, recipient, gasLimit, payload));
    }

    function _noteRcEvent(Vm.Log memory g, Seen memory seen, Before memory pre, Expect memory e) internal {
        bytes32 t = g.topics[0];
        if (t == IGemelClearing.BatchCleared.selector) {
            seen.cleared = true;
            _noteBatch(uint64(uint256(g.topics[1])), g.data);
            // A clearing moves the reserves by exactly the batch's trade against the curve.
            (,,, int256 ammB, int256 ammQ,,) =
                abi.decode(g.data, (uint256, uint128, uint128, int256, int256, uint16, uint16));
            e.b += ammB;
            e.q += ammQ;
            e.clearing = true;
        } else if (t == IGemelClearing.ClearFailed.selector) {
            ++clearFailures;
        } else if (t == IGemelClearing.OpsFailed.selector) {
            ++opsFailures;
        } else if (t == IGemelClearing.CallbackStuck.selector) {
            ++stuckCallbacks;
        } else if (t == IGemelClearing.OrderStuck.selector) {
            ++stuckOrders;
        } else if (t == IGemelClearing.CallbackSent.selector) {
            (, uint8 attempt) = abi.decode(g.data, (uint8, uint8));
            if (attempt >= seen.sentAttempt) {
                seen.sentAttempt = attempt;
                seen.sentKind = uint8(uint256(g.topics[1]));
            }
        } else if (t == IGemelClearing.InventoryMove.selector) {
            (uint8 from, uint8 to, uint128 amount, uint64 id) = abi.decode(g.data, (uint8, uint8, uint128, uint64));
            uint8 asset = uint8(uint256(g.topics[1]));
            movesSeen.push(MoveSeen(asset, from, to, amount, id));
            seen.moveAsset = int8(asset);
            // A USDC move sets its whole CCTP `maxFee` aside off the reserve when it is planned.
            if (asset == uint8(Asset.Quote)) {
                e.q -= int256(_maxFeeOf(pre, amount));
                e.shrinks = true;
            }
        } else if (t == IGemelClearing.SharesBurned.selector) {
            // A withdrawal is paid its shares' part of each reserve, rounded down, valued as the reaction found them.
            uint256 shares = abi.decode(g.data, (uint256));
            e.b -= int256(FullMath.mulDiv(pre.rb, shares, pre.total));
            e.q -= int256(FullMath.mulDiv(pre.rq, shares, pre.total));
            e.shrinks = true;
        } else if (t == IGemelClearing.SharesMinted.selector) {
            seen.minted = true;
        }
    }

    function _noteBatch(uint64 id, bytes memory data) internal {
        (uint256 priceX96,,,,, uint16 filled,) =
            abi.decode(data, (uint256, uint128, uint128, int256, int256, uint16, uint16));
        batchPrice[id] = priceX96;
        batchBlock[id] = vm.getBlockNumber();
        batchFilled[id] = filled;
        lastBatch = id;
        ++batches;
    }

    function _tickLabel(bool cleared, uint8 kind, uint8 attempt, int8 moveAsset, bool minted)
        internal
        pure
        returns (string memory)
    {
        if (cleared) return "clearing";
        if (attempt > 1) return "resend step";
        if (kind == Outbox.SETTLE) return "refund step";
        if (minted) return "deposit matures";
        if (moveAsset == 0) return "teleportOut planned";
        if (moveAsset == 1) return "bridgeUsdcOut planned";
        if (kind == Outbox.PAY_LP) return "LP payout sent";
        if (kind == Outbox.TELEPORT_IN) return "teleportIn sent";
        if (kind == Outbox.ABSORB) return "absorbUsdc sent";
        return "tick, no callback";
    }

    function _eventLabel(uint256 topic0) internal pure returns (string memory) {
        bytes32 t = bytes32(topic0);
        if (t == IGemelHook.OrderPlaced.selector) return "OrderPlaced";
        if (t == IGemelHook.OrderReclaimed.selector) return "OrderReclaimed";
        if (t == IGemelHook.SettlementApplied.selector) return "SettlementApplied";
        if (t == IGemelHook.FillSkipped.selector) return "FillSkipped";
        if (t == IGemelHook.LiquidityDeposited.selector) return "LiquidityDeposited";
        if (t == IGemelHook.WithdrawRequested.selector) return "WithdrawRequested";
        if (t == IGemelHook.LpPaid.selector) return "LpPaid";
        if (t == IGemelHook.LpPayFailed.selector) return "LpPayFailed";
        if (t == IGemelHook.TeleportedOut.selector) return "TeleportedOut";
        if (t == IGemelHook.TeleportedIn.selector) return "TeleportedIn";
        if (t == IGemelHook.TeleportFailed.selector) return "TeleportFailed";
        if (t == IGemelHook.UsdcBridgedOut.selector) return "UsdcBridgedOut";
        if (t == IGemelHook.UsdcAbsorbed.selector) return "UsdcAbsorbed";
        if (t == IGemelHook.BridgeFailed.selector) return "BridgeFailed";
        if (topic0 == MINT_AND_WITHDRAW) return "MintAndWithdraw";
        return "other";
    }

    /// @dev The books after a reaction. Per asset, inventory less deficits plus what is in flight equals the reserve
    ///      less its debt. The reserves (net of debt) moved by exactly what the reaction's flows add up to. And k
    ///      shrank only if one of those flows takes from the pool (a USDC move's fee set aside, a withdrawal, an
    ///      undone fill), never on a clearing.
    function _checkBooks(IReactive.LogRecord memory l, Before memory pre, Expect memory e) internal {
        (uint256 rb, uint256 rq) = rc.reserves();
        if (!_booksBalance(rb, rq)) {
            if (booksViolations == 0) _logBooksBreak(l, pre.rb, pre.rq, rb, rq);
            ++booksViolations;
        }
        (int256 netB, int256 netQ) = _net();
        if (netB - pre.netB != e.b || netQ - pre.netQ != e.q) {
            if (reserveDeltaViolations == 0) _logDeltaBreak(l, netB - pre.netB, netQ - pre.netQ, e);
            ++reserveDeltaViolations;
        }
        if (rb * rq < pre.rb * pre.rq && (e.clearing || !e.shrinks)) ++kViolations;
        uint256 total = rc.totalShares();
        if (total < minTotalShares) minTotalShares = total;
    }

    function _logDeltaBreak(IReactive.LogRecord memory l, int256 db, int256 dq, Expect memory e) internal {
        emit log_named_string(
            "reserves moved off their flows on", l.contractAddress == CRON ? "a Cron1 tick" : _eventLabel(l.topic0)
        );
        emit log_named_int("  gETH moved", db);
        emit log_named_int("  gETH expected", e.b);
        emit log_named_int("  USDC moved", dq);
        emit log_named_int("  USDC expected", e.q);
        emit log_named_uint("  at block", vm.getBlockNumber());
    }

    /// @dev Each reserve less its debt, signed.
    function _net() internal view returns (int256 b, int256 q) {
        (uint256 rb, uint256 rq) = rc.reserves();
        (uint256 debtB, uint256 debtQ) = rc.reserveDebt();
        return (int256(rb) - int256(debtB), int256(rq) - int256(debtQ));
    }

    /// @dev The books as reaction `l` finds them, read before it runs.
    function _before(IReactive.LogRecord memory l) internal view returns (Before memory pre) {
        (pre.netB, pre.netQ) = _net();
        (pre.rb, pre.rq) = rc.reserves();
        pre.total = rc.totalShares();
        (uint256 debtB, uint256 debtQ) = rc.reserveDebt();
        pre.indebted = !(pre.rb != 0 && pre.rq != 0) && debtB + debtQ != 0;
        (uint16 bps, uint32 flat) = rc.bridgeFee();
        (pre.bps, pre.flat) = (bps, flat);
        if (l.contractAddress == CRON) {
            if (_depHead < _deps.length) pre.dep = _depHead + 1;
            return pre;
        }
        bytes32 t = bytes32(l.topic0);
        uint8 c = l.chainId == BASE_CHAIN_ID ? 0 : 1;
        uint64 id = uint64(l.topic1);
        if (t == IGemelHook.UsdcAbsorbed.selector) {
            pre.mq = rc.moveOf(Asset.Quote);
            pre.ack = _entryFor(Outbox.ABSORB, id, c);
        } else if (t == IGemelHook.BridgeFailed.selector) {
            pre.mq = rc.moveOf(Asset.Quote);
            pre.ack = _entryFor(Outbox.BRIDGE_OUT, id, c);
        } else if (t == IGemelHook.TeleportedIn.selector) {
            pre.mb = rc.moveOf(Asset.Base);
            pre.ack = _entryFor(Outbox.TELEPORT_IN, id, c);
        } else if (t == IGemelHook.OrderReclaimed.selector || t == IGemelHook.FillSkipped.selector) {
            Book.Rec memory r = rc.orderOf(c, id);
            pre.state = r.state;
            pre.standing =
                (r.state == Book.SETTLING || (r.state == Book.DONE && r.settleId != 0)) && r.flags & Book.REFUND == 0;
            pre.fill = r.minOut;
        }
    }

    function _entryFor(uint8 kind, uint64 id, uint8 c) internal view returns (bool) {
        Outbox.Entry memory en = rc.outboxOf(kind, id);
        return en.kind != 0 && en.chain == c;
    }

    function _maxFeeOf(Before memory pre, uint256 amount) internal pure returns (uint256 fee) {
        fee = amount * pre.bps / 10_000 + pre.flat;
        if (fee > type(uint64).max) fee = type(uint64).max;
    }

    /// @dev What the reaction to a hook log, or a tick's deposit, adds to the reserves (net of debt):
    ///      - USDC absorbed: the landing of the USDC move headed there gives back what of its set-aside fee CCTP did
    ///        not keep (absorbed + maxFee - sent); any other USDC arriving is the pool's whole;
    ///      - a refused CCTP burn gives its set-aside fee back (or, landed already, the USDC that landed);
    ///      - gETH landing for a move no longer waited for is found inventory;
    ///      - an undone fill gives back its output and takes back its input;
    ///      - a matured deposit adds what the pool takes for its shares (all of it if it is the first), the owner's
    ///        whole deposit into a pool in debt, and nothing when it is refunded.
    function _expectOrigin(IReactive.LogRecord memory l, Before memory pre, Expect memory e) internal {
        if (l.contractAddress == CRON) {
            if (pre.dep != 0) _expectDeposit(pre, e);
            return;
        }
        bytes32 t = bytes32(l.topic0);
        uint8 c = l.chainId == BASE_CHAIN_ID ? 0 : 1;
        uint64 id = uint64(l.topic1);
        if (t == IGemelHook.LiquidityDeposited.selector) {
            _noteDeposit(c, id, l);
        } else if (t == IGemelHook.UsdcAbsorbed.selector && pre.ack) {
            uint256 amount = abi.decode(l.data, (uint128));
            Operations.Move memory m = pre.mq;
            uint256 held = _maxFeeOf(pre, m.amount);
            if (
                m.phase != Operations.MOVE_NONE && m.to == c && m.flags & Operations.ABSORBED == 0
                    && (m.id == id || m.flags & Operations.MINTED != 0) && amount + held >= m.amount
            ) {
                e.q += int256(amount + held) - int256(uint256(m.amount));
            } else {
                e.q += int256(amount);
            }
        } else if (t == IGemelHook.BridgeFailed.selector && pre.ack) {
            Operations.Move memory m = pre.mq;
            if (m.id == id && m.phase == Operations.MOVE_SENT) {
                e.q += int256(m.flags & Operations.ABSORBED != 0 ? uint256(m.amount) : _maxFeeOf(pre, m.amount));
            }
        } else if (t == IGemelHook.TeleportedIn.selector && pre.ack) {
            if (!(pre.mb.id == id && pre.mb.phase == Operations.MOVE_LANDING)) {
                e.b += int256(uint256(abi.decode(l.data, (uint128))));
            }
        } else if (
            (t == IGemelHook.OrderReclaimed.selector || t == IGemelHook.FillSkipped.selector) && pre.standing
                && rc.orderOf(c, id).state != pre.state
        ) {
            // The fill was undone (the order left Settling or Done for Reversed or the queue): whatever it paid, even
            // nothing, comes back and its input goes.
            OrderInfo storage o = orders[_orderIndex(c, id)];
            int256 back = int256(pre.fill);
            int256 input = int256(uint256(o.amountIn));
            if (o.isBuy) (e.b, e.q) = (e.b + back, e.q - input);
            else (e.b, e.q) = (e.b - input, e.q + back);
            e.shrinks = true;
        }
    }

    /// @dev Records a deposit the clearing contract has just taken in, once.
    function _noteDeposit(uint8 c, uint64 id, IReactive.LogRecord memory l) internal {
        uint256 key = _orderKey(c, id);
        if (_depSeen[key] || rc.depositOf(c, id).state != Operations.DEPOSIT_PENDING) return;
        _depSeen[key] = true;
        (uint128 b, uint128 q) = abi.decode(l.data, (uint128, uint128));
        _deps.push(Dep(c, id, address(uint160(l.topic2)), b, q));
    }

    /// @dev The oldest deposit, if this tick matured it.
    function _expectDeposit(Before memory pre, Expect memory e) internal {
        Dep storage d = _deps[pre.dep - 1];
        if (rc.depositOf(d.chain, d.id).state != Operations.DEPOSIT_MATURED) return;
        ++_depHead;
        (uint256 b, uint256 q) = (d.baseAmount, d.quoteAmount);
        if ((pre.rb != 0 && pre.rq != 0) || (pre.total == 0 && !pre.indebted)) {
            if (pre.total == 0) {
                if (_isqrt(b * q) <= 1000) return;
                (e.b, e.q) = (e.b + int256(b), e.q + int256(q));
                return;
            }
            uint256 minted = FullMath.mulDiv(b, pre.total, pre.rb);
            uint256 byQuote = FullMath.mulDiv(q, pre.total, pre.rq);
            if (byQuote < minted) minted = byQuote;
            if (minted == 0) return;
            e.b += int256(FullMath.mulDivRoundingUp(minted, pre.rb, pre.total));
            e.q += int256(FullMath.mulDivRoundingUp(minted, pre.rq, pre.total));
        } else if (d.lp == rc.owner()) {
            (e.b, e.q) = (e.b + int256(b), e.q + int256(q));
        }
    }

    function _isqrt(uint256 x) internal pure returns (uint256 lo) {
        uint256 hi = 1 << 128;
        while (lo < hi) {
            uint256 mid = (lo + hi + 1) / 2;
            if (mid * mid <= x) lo = mid;
            else hi = mid - 1;
        }
    }

    /// @dev Logs the first reaction after which the books stop balancing, and the books as it left them.
    function _logBooksBreak(IReactive.LogRecord memory l, uint256 rb0, uint256 rq0, uint256 rb, uint256 rq) internal {
        emit log_named_string("books broke on", l.contractAddress == CRON ? "a Cron1 tick" : _eventLabel(l.topic0));
        emit log_named_uint("  from chain id", l.chainId);
        emit log_named_uint("  id (topic1)", l.topic1);
        emit log_named_uint("  at block", vm.getBlockNumber());
        emit log_named_uint("  gETH reserve before", rb0);
        emit log_named_uint("  USDC reserve before", rq0);
        emit log_named_uint("  gETH reserve after", rb);
        emit log_named_uint("  USDC reserve after", rq);
        for (uint8 c; c < 2; ++c) {
            for (uint8 a; a < 2; ++a) {
                string memory where = string.concat(" chain ", vm.toString(c), a == 0 ? " gETH" : " USDC");
                emit log_named_uint(string.concat("  inventory", where), rc.custodyOf(c, Asset(a)));
                emit log_named_uint(string.concat("  deficit", where), rc.deficitOf(c, Asset(a)));
            }
        }
        emit log_named_uint("  gETH in flight", rc.inFlightOf(Asset.Base));
        emit log_named_uint("  USDC in flight", rc.inFlightOf(Asset.Quote));
    }

    /// @dev Per asset: Σ(custody − deficit) + in flight == reserve − reserve debt; and a reserve and its debt are
    ///      never both nonzero.
    function _booksBalance(uint256 rb, uint256 rq) internal view returns (bool) {
        (uint256 debtB, uint256 debtQ) = rc.reserveDebt();
        if ((rb != 0 && debtB != 0) || (rq != 0 && debtQ != 0)) return false;
        for (uint8 a; a < 2; ++a) {
            Asset asset = Asset(a);
            uint256 held =
                rc.custodyOf(0, asset) + rc.custodyOf(1, asset) + rc.inFlightOf(asset) + (a == 0 ? debtB : debtQ);
            uint256 owes = rc.deficitOf(0, asset) + rc.deficitOf(1, asset);
            if (held != (a == 0 ? rb : rq) + owes) return false;
        }
        return true;
    }

    // ---------------------------------------------------------------- callbacks and CCTP

    /// @dev Delivers every callback the clearing contract has requested, in the order it asked.
    function _deliverAll() internal {
        ISystemContract.CallbackConfiguration_V_1_0[] memory q = sys.drain();
        for (uint256 i; i < q.length; ++i) {
            _deliver(q[i]);
        }
    }

    function _deliver(ISystemContract.CallbackConfiguration_V_1_0 memory cfg) internal {
        uint8 c = cfg.chainId == BASE_CHAIN_ID ? 0 : 1;
        GemelHook hook = ch[c].hook;
        if (cfg.chainId != _chainIdOf(c) || cfg.recipient != address(hook)) {
            ++misroutes;
            return;
        }
        bool lost = _drop[c] != 0;
        _noteCallback(c, cfg.payload, lost);
        if (lost) {
            --_drop[c];
            ++dropped;
            return;
        }
        uint256 budget = cfg.gasLimit > CALLBACK_OVERHEAD ? (cfg.gasLimit - CALLBACK_OVERHEAD) * 63 / 64 : 0;
        // casting to 'uint64' is safe because the budget is below the 64-bit gas limit it comes from
        // forge-lint: disable-next-line(unsafe-typecast)
        bool ok = ch[c].proxy.deliver(address(hook), cfg.payload, address(rc), uint64(budget));
        uint256 used = vm.lastFrameGas().gasTotalUsed;
        ++deliveries;
        if (!ok) ++deliveryFailures;
        if (bytes4(cfg.payload) == IGemelHook.settle.selector) {
            (lastSettleItems, lastSettleLimit, lastSettleBudget, lastSettleGas) =
            (_lastItems, cfg.gasLimit, budget, used);
        }
        _collect();
    }

    /// @dev Records a callback request: a settlement's batch, price and fills (each fill checked against the
    ///      order's own limit and deadline when first requested), and the highest move id.
    function _noteCallback(uint8 c, bytes memory payload, bool lost) internal {
        bytes4 selector = bytes4(payload);
        bytes memory args = _args(payload);
        if (selector == IGemelHook.settle.selector) {
            (, uint64 settleId, uint64 batchId, uint256 priceX96, Fill[] memory fills) =
                abi.decode(args, (address, uint64, uint64, uint256, Fill[]));
            settleCalls.push(
                SettleCall(
                    c, settleId, batchId, priceX96, fills.length, vm.getBlockNumber(), vm.getBlockTimestamp(), lost
                )
            );
            _lastItems = fills.length;
            if (lost) ++lostSends[_callbackKey(selector, settleId)];
            if (batchId != 0) {
                // A resend is rebuilt from the outbox, which keeps a price above 128 bits capped: display only, as
                // each item pays the amount stored with its order.
                uint256 shown = batchPrice[batchId] > type(uint128).max ? type(uint128).max : batchPrice[batchId];
                if (priceX96 != batchPrice[batchId] && priceX96 != shown) ++priceMismatches;
                batchChains[batchId] |= uint8(1 << c);
            }
            if (settleRequests[settleId]++ == 0) _checkLimits(c, fills);
        } else {
            (, uint64 id) = abi.decode(args, (address, uint64));
            if (selector != IGemelHook.payLp.selector && id > maxMoveId) maxMoveId = id;
            if (lost) ++lostSends[_callbackKey(selector, id)];
        }
    }

    /// @dev A fill pays at least the order's own `minOut` and is decided before its deadline and well before its
    ///      reclaim opens.
    function _checkLimits(uint8 c, Fill[] memory fills) internal {
        uint256 nowTs = vm.getBlockTimestamp();
        for (uint256 i; i < fills.length; ++i) {
            if (fills[i].refund) continue;
            if (fills[i].amountOut == 0) ++zeroFills;
            uint256 pos = _orderAt[_orderKey(c, fills[i].orderId)];
            if (pos == 0) {
                ++limitViolations;
                continue;
            }
            OrderInfo storage o = orders[pos - 1];
            uint256 opens = uint256(o.placedAt) + 300;
            if (o.deadline > opens) opens = o.deadline;
            if (fills[i].amountOut < o.minOut || (o.deadline != 0 && nowTs >= o.deadline) || nowTs + 60 >= opens + 120) ++limitViolations;
        }
    }

    /// @dev Mints every CCTP burn that is due on its destination chain, net of the fee.
    function _mintDue() internal {
        uint256 nowBlock = vm.getBlockNumber();
        while (_mintHead < _mints.length && _mints[_mintHead].dueBlock <= nowBlock) {
            Mint memory m = _mints[_mintHead++];
            uint256 fee = _cctpFeeAtMax ? m.maxFee : m.amount * CCTP_FEE_PER_100K / 100_000;
            usdcInFlight -= m.amount;
            cctpFees += fee;
            ++cctpMints;
            ch[m.to].messenger.mintTo(address(ch[m.to].hook), m.amount, fee);
            _collect();
        }
    }

    // ---------------------------------------------------------------- recording logs

    /// @dev Takes every log recorded since the last call: hook and messenger logs wait for their reactions, a CCTP
    ///      burn is put on its way, an order is noted. Also keeps recording on.
    function _collect() internal {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory g = logs[i];
            if (g.topics.length == 0) continue;
            for (uint8 c; c < 2; ++c) {
                if (g.emitter == address(ch[c].hook)) {
                    _fromHook(c, g, i);
                    break;
                }
                if (g.emitter == address(ch[c].messenger)) {
                    _fromMessenger(c, g, i);
                    break;
                }
            }
        }
    }

    function _fromHook(uint8 c, Vm.Log memory g, uint256 index) internal {
        bytes32 t = g.topics[0];
        if (t == IGemelHook.LpPayFailed.selector) {
            ++refusals[_callbackKey(IGemelHook.payLp.selector, uint64(uint256(g.topics[1])))];
        }
        if (t == IGemelHook.OrderPlaced.selector) {
            _noteOrder(c, g);
        } else if (t == IGemelHook.TeleportedOut.selector) {
            uint64 id = uint64(uint256(g.topics[1]));
            if (!_burnSeen[id]) {
                _burnSeen[id] = true;
                gEthInTransit += abi.decode(g.data, (uint128));
            }
        } else if (t == IGemelHook.TeleportedIn.selector) {
            uint64 id = uint64(uint256(g.topics[1]));
            if (!_mintSeen[id]) {
                _mintSeen[id] = true;
                gEthInTransit -= abi.decode(g.data, (uint128));
            }
        }
        _push(c, g, index);
    }

    function _fromMessenger(uint8 c, Vm.Log memory g, uint256 index) internal {
        bytes32 t = g.topics[0];
        if (t == MockTokenMessenger.DepositForBurn.selector) {
            (uint256 amount, bytes32 recipient, uint32 domain,,, uint256 maxFee) =
                abi.decode(g.data, (uint256, bytes32, uint32, bytes32, bytes32, uint256));
            uint8 to = 1 - c;
            if (
                recipient != bytes32(uint256(uint160(address(ch[to].hook))))
                    || domain != (to == 0 ? BASE_DOMAIN : UNI_DOMAIN)
            ) {
                ++misroutes;
                return;
            }
            usdcInFlight += amount;
            _mints.push(Mint(to, amount, maxFee, vm.getBlockNumber() + CCTP_BLOCKS));
        } else if (uint256(t) == MINT_AND_WITHDRAW) {
            _push(c, g, index);
        }
    }

    function _push(uint8 c, Vm.Log memory g, uint256 index) internal {
        uint256 n = g.topics.length;
        _origins.push(
            Origin({
                chain: c,
                emitter: g.emitter,
                topic0: uint256(g.topics[0]),
                topic1: n > 1 ? uint256(g.topics[1]) : 0,
                topic2: n > 2 ? uint256(g.topics[2]) : 0,
                topic3: n > 3 ? uint256(g.topics[3]) : 0,
                data: g.data,
                blockNumber: vm.getBlockNumber(),
                logIndex: index
            })
        );
    }

    function _noteOrder(uint8 c, Vm.Log memory g) internal {
        uint64 id = uint64(uint256(g.topics[1]));
        address recipient = address(uint160(uint256(g.topics[2])));
        (bool isBuy, uint128 amountIn, uint128 minOut, uint40 deadline, uint40 placedAt) =
            abi.decode(g.data, (bool, uint128, uint128, uint40, uint40));
        orders.push(OrderInfo(c, id, recipient, isBuy, amountIn, minOut, deadline, placedAt));
        _orderAt[_orderKey(c, id)] = orders.length;
    }

    /// @dev A callback by what it calls and its id (settle id, payout op id, move or absorb id).
    function _callbackKey(bytes4 selector, uint64 id) internal pure returns (bytes32) {
        return keccak256(abi.encode(selector, id));
    }

    function _orderKey(uint8 c, uint64 id) internal pure returns (uint256) {
        return (uint256(c) << 64) | id;
    }

    function _args(bytes memory p) internal pure returns (bytes memory a) {
        uint256 n = p.length - 4;
        a = new bytes(n);
        assembly ("memory-safe") {
            mcopy(add(a, 32), add(p, 36), n)
        }
    }

    // ---------------------------------------------------------------- what the run must show

    /// @dev Whether order `i` has been paid exactly as its hook status says, and at most once: nothing while
    ///      Pending; its fill (the clearing contract's, at least its limit) and none of its input when Filled; its
    ///      input and nothing else when Refunded or Reclaimed. Recipients are fresh, so their balances are exactly
    ///      what the hook paid them. Returns 0 when it has, else a code for what is wrong.
    function _paidOnce(uint256 i) internal view returns (uint8) {
        OrderInfo storage o = orders[i];
        GemelChain storage c = ch[o.chain];
        uint8 status = c.hook.orders(o.id).status;
        uint256 gEthBal = c.gEth.balanceOf(o.recipient);
        uint256 usdcBal = c.usdc.balanceOf(o.recipient);
        (uint256 inBal, uint256 outBal) = o.isBuy ? (usdcBal, gEthBal) : (gEthBal, usdcBal);
        if (status == STATUS_PENDING) return inBal == 0 && outBal == 0 ? 0 : 1;
        if (status == STATUS_FILLED) {
            uint256 fill = rc.settledOut(o.chain, o.id);
            if (inBal != 0 || outBal != fill) return 2;
            return fill >= o.minOut ? 0 : 3;
        }
        if (status == STATUS_REFUNDED || status == STATUS_RECLAIMED) {
            return inBal == o.amountIn && outBal == 0 ? 0 : 4;
        }
        return 5;
    }

    /// @dev Pending inputs a hook owes back in asset `a`: every Pending order paying in `a` that the clearing
    ///      contract has not sent out as a fill. Inputs of fills on their way are already the pool's.
    function _owedBack(uint8 c, Asset a) internal view returns (uint256 total) {
        for (uint256 i; i < orders.length; ++i) {
            OrderInfo storage o = orders[i];
            if (o.chain != c || (o.isBuy ? Asset.Quote : Asset.Base) != a) continue;
            if (ch[c].hook.orders(o.id).status != STATUS_PENDING) continue;
            Book.Rec memory r = rc.orderOf(c, o.id);
            if (r.state == Book.SETTLING && r.flags & Book.REFUND == 0) continue;
            total += o.amountIn;
        }
    }

    function _gEthSupply() internal view returns (uint256) {
        return ch[0].gEth.totalSupply() + ch[1].gEth.totalSupply();
    }

    function _gEthMinted() internal view returns (uint256) {
        return ch[0].gEth.ownerMinted() + ch[1].gEth.ownerMinted() + gEthFaucet;
    }

    function _usdcSupply() internal view returns (uint256) {
        return ch[0].usdc.totalSupply() + ch[1].usdc.totalSupply();
    }

    /// @dev Each hook's free custody (custody less what pending orders are owed) of each asset, plus what that chain
    ///      owes, is the clearing contract's inventory there.
    function _mirrorMatches() internal view returns (bool) {
        for (uint8 c; c < 2; ++c) {
            for (uint8 a; a < 2; ++a) {
                GemelHook hook = ch[c].hook;
                uint256 held = hook.custody(Asset(a));
                uint256 owed = hook.owed(Asset(a));
                if (held < owed) return false;
                if (held - owed + rc.deficitOf(c, Asset(a)) != rc.custodyOf(c, Asset(a))) return false;
            }
        }
        return true;
    }

    /// @dev Whether every settlement sent has been acknowledged (none is live or Stuck).
    function _noSettleOpen() internal view returns (bool) {
        uint64 last = rc.lastSettleId();
        for (uint64 id = 1; id <= last; ++id) {
            if (rc.outboxOf(Outbox.SETTLE, id).kind != 0) return false;
        }
        return true;
    }

    /// @dev The mirror mid-run, with no settlement open: each hook's custody less what its pending orders are owed,
    ///      plus what its chain owes, is the clearing contract's inventory there plus what the hook still holds for
    ///      others: LP payouts not yet paid on that chain, deposits there not yet matured, and a move planned out of
    ///      that chain whose burn has not happened.
    function _mirrorExplained() internal view returns (bool) {
        int256[2][2] memory extra;
        for (uint64 id = 1;; ++id) {
            Operations.LpOp memory op = rc.lpPayoutOf(id);
            if (op.lp == address(0)) break;
            if (op.state == Operations.LP_PAID) continue;
            extra[op.chain][0] += int256(uint256(op.baseAmount));
            extra[op.chain][1] += int256(uint256(op.quoteAmount));
        }
        for (uint256 i; i < _deps.length; ++i) {
            Dep storage d = _deps[i];
            if (rc.depositOf(d.chain, d.id).state != Operations.DEPOSIT_PENDING) continue;
            extra[d.chain][0] += int256(uint256(d.baseAmount));
            extra[d.chain][1] += int256(uint256(d.quoteAmount));
        }
        for (uint8 a; a < 2; ++a) {
            Operations.Move memory m = rc.moveOf(Asset(a));
            if (m.phase == Operations.MOVE_SENT) extra[m.from][a] += int256(uint256(m.amount));
        }
        for (uint8 c; c < 2; ++c) {
            for (uint8 a; a < 2; ++a) {
                GemelHook hook = ch[c].hook;
                int256 free = int256(hook.custody(Asset(a))) - int256(hook.owed(Asset(a)));
                int256 books = int256(rc.custodyOf(c, Asset(a))) - int256(rc.deficitOf(c, Asset(a)));
                if (free != books + extra[c][a]) return false;
            }
        }
        return true;
    }

    /// @dev Everything a run must show once it is quiet, as assertions.
    function _assertQuietAndSound() internal {
        assertTrue(_quiet(), "loop not quiet");
        assertEq(clearFailures, 0, "a clearing failed");
        assertEq(opsFailures, 0, "a tick's work failed");
        assertEq(deliveryFailures, 0, "a callback reverted");
        assertEq(misroutes, 0, "a callback or CCTP burn went astray");
        assertEq(booksViolations, 0, "books stopped balancing");
        assertEq(kViolations, 0, "k shrank outside an LP or inventory flow");
        assertEq(reserveDeltaViolations, 0, "the reserves moved off what their flows add up to");
        assertEq(limitViolations, 0, "a fill broke its order's limit");
        assertEq(priceMismatches, 0, "a settlement carried another batch's price");
        assertTrue(_mirrorMatches(), "hook custody != clearing contract's mirror");
        (uint256 debtB, uint256 debtQ) = rc.reserveDebt();
        assertEq(debtB + debtQ, 0, "the pool still owes reserve debt");
        assertEq(rc.inFlightOf(Asset.Base) + rc.inFlightOf(Asset.Quote), 0, "a move still in flight");
        assertEq(gEthInTransit, 0, "gETH burned without its mint");
        assertEq(_gEthSupply(), _gEthMinted(), "gETH supply != what was minted");
        assertEq(usdcInFlight, 0, "a CCTP burn still on its way");
        assertEq(_usdcSupply() + cctpFees, usdcFunded, "USDC supply + CCTP fees != what was funded");
    }

    /// @dev Every order ended in exactly one of Filled, Refunded or Reclaimed, and was paid accordingly, once.
    function _assertOrdersSettled() internal view {
        for (uint256 i; i < orders.length; ++i) {
            OrderInfo storage o = orders[i];
            uint8 status = ch[o.chain].hook.orders(o.id).status;
            assertTrue(status >= STATUS_FILLED && status <= STATUS_RECLAIMED, "order not settled");
            assertEq(_paidOnce(i), 0, "order not paid exactly once");
            Book.Rec memory r = rc.orderOf(o.chain, o.id);
            assertTrue(r.state == Book.DONE || r.state == Book.REVERSED, "clearing contract still holds the order");
        }
    }

    function _orderIndex(uint8 c, uint64 id) internal view returns (uint256) {
        uint256 pos = _orderAt[_orderKey(c, id)];
        require(pos != 0, "unknown order");
        return pos - 1;
    }

    function _status(uint8 c, uint64 id) internal view returns (uint8) {
        return ch[c].hook.orders(id).status;
    }

    /// @dev The settle calls of `batchId`, first requests only.
    function _settlesOf(uint64 batchId) internal view returns (SettleCall[] memory out) {
        out = new SettleCall[](settleCalls.length);
        uint256 n;
        for (uint256 i; i < settleCalls.length; ++i) {
            if (settleCalls[i].batchId == batchId) out[n++] = settleCalls[i];
        }
        assembly ("memory-safe") {
            mstore(out, n)
        }
    }

    function _logGasRows() internal {
        for (uint256 i; i < gasRows.length; ++i) {
            emit log_named_uint(
                string.concat(gasRows[i].label, " (callbacks ", vm.toString(gasRows[i].callbacks), ")"), gasRows[i].gas
            );
        }
    }

    /// @dev The heaviest metered reaction with `label`, and its callbacks.
    function _maxGas(string memory label) internal view returns (uint256 gas, uint256 callbacks) {
        bytes32 h = keccak256(bytes(label));
        for (uint256 i; i < gasRows.length; ++i) {
            if (keccak256(bytes(gasRows[i].label)) == h && gasRows[i].gas > gas) {
                gas = gasRows[i].gas;
                callbacks = gasRows[i].callbacks;
            }
        }
    }
}
