// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title gETH, the test base asset of Gemel
/// @notice Its supply comes from two places only. The Gemel hook mints and burns it: burning on one chain and
///         minting on the other is how inventory teleports between chains. The owner mints a capped amount to
///         seed liquidity, an admin power: minted gETH sold into the pool takes the pool's USDC like any other.
///         There is no public faucet; testers get gETH by buying it in the pool with Circle's testnet USDC.
contract GemelToken is ERC20("Gemel ETH", "gETH"), Ownable {
    /// @notice Lifetime ceiling on what the owner can mint.
    uint256 public constant OWNER_MINT_CAP = 1_000e18;

    /// @notice The Gemel hook, the only account allowed to mint and burn. Set once.
    address public hook;
    /// @notice Running total of owner-minted gETH; burns do not free up cap.
    uint256 public ownerMinted;

    error NotHook();
    error HookAlreadySet();
    error SeedCapExceeded();
    error ZeroAddress();

    event HookSet(address hook);

    modifier onlyHook() {
        if (msg.sender != hook) revert NotHook();
        _;
    }

    constructor(address owner_) Ownable(owner_) {}

    /// @notice Bind the hook that may mint and burn. Callable once, by the owner.
    function setHook(address hook_) external onlyOwner {
        if (hook != address(0)) revert HookAlreadySet();
        if (hook_ == address(0)) revert ZeroAddress();
        hook = hook_;
        emit HookSet(hook_);
    }

    /// @notice Mint inventory arriving from the other chain.
    function mint(address to, uint256 amt) external onlyHook {
        _mint(to, amt);
    }

    /// @notice Burn inventory leaving for the other chain; needs no allowance because only the hook can call it, and it only burns its own balance.
    function burn(address from, uint256 amt) external onlyHook {
        _burn(from, amt);
    }

    /// @notice Seed liquidity, capped at 1,000 gETH over the token's whole life. Owner only (an admin power).
    function ownerMint(address to, uint256 amt) external onlyOwner {
        uint256 total = ownerMinted + amt;
        if (total > OWNER_MINT_CAP) revert SeedCapExceeded();
        ownerMinted = total;
        _mint(to, amt);
    }
}
