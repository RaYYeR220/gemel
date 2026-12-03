// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {IGemelClearing} from "../interfaces/IGemelClearing.sol";

/// @title Gemel ledger
/// @notice The pool's books on the clearing contract: the one curve's reserves, LP shares, and per chain what
///         the hook there holds for the pool, what it owes, what traders there have been asking it to pay out,
///         and what it was found to be missing.
/// @dev Arrays indexed `[chain][asset]` hold both assets of a chain in one slot (`asset` as in `Asset`:
///      0 gETH, 1 USDC). Flat indexes elsewhere are `chain * 2 + asset`.
///      `custody` is the pool's inventory on a chain: the hook's custody minus the inputs of its pending
///      orders, which belong to those orders until they are filled. A new order adds its input to both sides
///      of the hook's books, so it leaves this figure unchanged; a fill moves the input into inventory and the
///      payout out of it. A fill is credited before its chain has paid it; if the chain then refuses it after
///      that inventory was already paid out again, the chain owes the gap: `deficit`, which whatever the chain
///      takes in next repays first. Across the two chains, custody less deficit always adds up to the reserves
///      less the reserve debt.
///      A reserve never floors silently. An undone fill can need more of its input back than the reserve still
///      holds (the batch netted it against crossing orders, and later batches thinned the reserve): the reserve
///      goes to 0 and the rest is `reserveDebt`, which whatever the reserve takes in next repays first. While any
///      debt is owed the clearing contract stops trading and LP flows; see `indebted`.
library Ledger {
    uint256 internal constant BASE = 0;
    uint256 internal constant QUOTE = 1;
    /// @notice Demand averages carry 8 fractional bits.
    uint256 internal constant DEMAND_SHIFT = 8;
    /// @notice The demand average moves 1/8 of the way to each batch's payouts.
    uint256 internal constant DEMAND_ALPHA_SHIFT = 3;

    struct Data {
        uint128 reserveBase;
        uint128 reserveQuote;
        uint256 totalShares;
        mapping(address lp => uint256) shares;
        /// @dev Pool inventory per chain and asset.
        uint128[2][2] custody;
        /// @dev Moving average of each batch's payouts per chain and asset, with `DEMAND_SHIFT` fractional bits.
        uint128[2][2] demand;
        /// @dev The largest inventory a chain was found missing for an asset since the inventory policy last
        ///      acted on it.
        uint128[2][2] shortfall;
        /// @dev Inventory a chain owes per asset: paid out, then taken back by an undone fill. Never both this
        ///      and `custody` nonzero for the same chain and asset.
        uint128[2][2] deficit;
        /// @dev What the pool owes per asset beyond its reserve. Never both this and that asset's reserve nonzero.
        uint128[2] reserveDebt;
    }

    /// @notice Moves the reserves by signed deltas. What a reserve cannot give becomes reserve debt; what it takes
    ///         in repays its debt first.
    function addReserves(Data storage d, int256 baseDelta, int256 quoteDelta) internal {
        if (baseDelta != 0) d.reserveBase = _moved(d, BASE, d.reserveBase, baseDelta);
        if (quoteDelta != 0) d.reserveQuote = _moved(d, QUOTE, d.reserveQuote, quoteDelta);
    }

    /// @notice Whether the pool owes reserve debt in either asset. Reads one slot while both reserves hold
    ///         something, which is always so without debt in a live pool.
    function indebted(Data storage d) internal view returns (bool) {
        if (d.reserveBase != 0 && d.reserveQuote != 0) return false;
        uint128[2] storage owed = d.reserveDebt;
        return owed[BASE] | owed[QUOTE] != 0;
    }

    /// @notice Moves each chain's inventory by what a batch paid in there minus what it paid out.
    function addCustody(Data storage d, int256[4] memory delta) internal {
        for (uint256 i; i < 4; ++i) {
            int256 x = delta[i];
            // casting to 'uint256' is safe because the sign is checked first
            // forge-lint: disable-start(unsafe-typecast)
            if (x > 0) credit(d, i >> 1, i & 1, uint256(x));
            else if (x < 0) debit(d, i >> 1, i & 1, uint256(-x));
            // forge-lint: disable-end(unsafe-typecast)
        }
    }

    /// @notice Adds `amount` of `asset` to `chain`'s inventory, repaying what the chain owes of it first.
    function credit(Data storage d, uint256 chain, uint256 asset, uint256 amount) internal {
        uint128 held = d.custody[chain][asset];
        if (held == 0) {
            // A chain owes an asset only while it holds none of it.
            uint128 owed = d.deficit[chain][asset];
            if (owed != 0) {
                uint256 repay = amount < owed ? amount : owed;
                // casting to 'uint128' is safe because repay is at most owed
                // forge-lint: disable-next-line(unsafe-typecast)
                d.deficit[chain][asset] = owed - uint128(repay);
                amount -= repay;
                if (amount == 0) return;
            }
        }
        d.custody[chain][asset] = _add(held, amount);
    }

    /// @notice Takes `amount` of `asset` out of `chain`'s inventory; what the inventory cannot cover becomes debt.
    function debit(Data storage d, uint256 chain, uint256 asset, uint256 amount) internal {
        uint128 held = d.custody[chain][asset];
        if (held >= amount) {
            // casting to 'uint128' is safe because the result is below held
            // forge-lint: disable-next-line(unsafe-typecast)
            d.custody[chain][asset] = uint128(held - amount);
        } else {
            d.custody[chain][asset] = 0;
            d.deficit[chain][asset] = _add(d.deficit[chain][asset], amount - held);
        }
    }

    /// @notice Starts every demand average at the smallest nonzero value, 1/256 of a raw unit, so its slot
    ///         exists before the first batch and no clearing pays to create it.
    function init(Data storage d) internal {
        d.demand[0] = [uint128(1), 1];
        d.demand[1] = [uint128(1), 1];
    }

    /// @notice Folds one batch's payouts per chain and asset into the demand averages.
    function updateDemand(Data storage d, uint256[4] memory paid) internal {
        for (uint256 chain; chain < 2; ++chain) {
            uint128[2] storage m = d.demand[chain];
            m[BASE] = _ewma(m[BASE], paid[chain * 2 + BASE]);
            m[QUOTE] = _ewma(m[QUOTE], paid[chain * 2 + QUOTE]);
        }
    }

    /// @notice Records that `chain` is missing `amount` of `asset`, keeping the largest such need.
    function noteShortfall(Data storage d, uint256 chain, uint256 asset, uint256 amount) internal {
        uint128 need = _cap(amount);
        if (need > d.shortfall[chain][asset]) d.shortfall[chain][asset] = need;
    }

    /// @notice Undoes one fill at its batch price: the pool takes back the `amountOut` it paid and returns the
    ///         `amountIn` it took, and on the fill's chain the input is again owed to the order rather than
    ///         held as inventory.
    /// @dev Never reverts. If the chain already paid that input out again, its inventory runs out and the rest
    ///      becomes the chain's deficit. If the reserve no longer holds that input (crossing orders netted it in
    ///      the batch, later batches spent the rest), it goes to 0 and the rest becomes reserve debt.
    function reverseFill(Data storage d, uint256 chain, bool isBuy, uint128 amountIn, uint128 amountOut) internal {
        (uint256 inAsset, uint256 outAsset) = isBuy ? (QUOTE, BASE) : (BASE, QUOTE);
        // casting to 'int256' is safe because both amounts are 128-bit
        // forge-lint: disable-next-line(unsafe-typecast)
        (int256 back, int256 out) = (-int256(uint256(amountIn)), int256(uint256(amountOut)));
        if (isBuy) addReserves(d, out, back);
        else addReserves(d, back, out);
        credit(d, chain, outAsset, amountOut);
        debit(d, chain, inAsset, amountIn);
    }

    function _ewma(uint128 avg, uint256 x) private pure returns (uint128) {
        // Payouts of one batch stay below 2^134, so the shifted term cannot overflow.
        return _cap(uint256(avg) - (uint256(avg) >> DEMAND_ALPHA_SHIFT) + (x << (DEMAND_SHIFT - DEMAND_ALPHA_SHIFT)));
    }

    /// @dev `asset`'s reserve `held` moved by `delta`. What it takes in repays its debt first (looked at only when
    ///      the reserve is empty: never both are nonzero); what it cannot give becomes its debt.
    // casting to 'uint256' is safe because the sign is checked first; to 'uint128', because the result is below
    // held; to 'uint8', because an asset is 0 or 1
    // forge-lint: disable-next-item(unsafe-typecast)
    function _moved(Data storage d, uint256 asset, uint128 held, int256 delta) private returns (uint128) {
        if (delta > 0) {
            uint256 amount = uint256(delta);
            if (held == 0) {
                uint128 owed = d.reserveDebt[asset];
                if (owed != 0) {
                    uint128 repay = amount < owed ? uint128(amount) : owed;
                    d.reserveDebt[asset] = owed - repay;
                    emit IGemelClearing.ReserveDebtRepaid(uint8(asset), repay);
                    amount -= repay;
                }
            }
            return _add(held, amount);
        }
        uint256 taken = uint256(-delta);
        if (held >= taken) return uint128(held - taken);
        uint128 more = _cap(taken - held);
        d.reserveDebt[asset] = _add(d.reserveDebt[asset], more);
        emit IGemelClearing.ReserveDebtRecorded(uint8(asset), more);
        return 0;
    }

    function _add(uint128 x, uint256 y) private pure returns (uint128) {
        return _cap(uint256(x) + y);
    }

    function _cap(uint256 x) private pure returns (uint128) {
        // casting to 'uint128' is safe because the value is capped first
        // forge-lint: disable-next-line(unsafe-typecast)
        return x > type(uint128).max ? type(uint128).max : uint128(x);
    }
}
