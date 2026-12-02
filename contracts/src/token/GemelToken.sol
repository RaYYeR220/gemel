// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title gETH, the test base asset of Gemel
/// @notice Only the Gemel hook mints and burns it: burning on one chain and minting on the
///         other is how inventory teleports between chains. Testers get a rate-limited faucet,
///         and the owner gets a small capped mint to seed liquidity.
contract GemelToken is ERC20("Gemel ETH", "gETH"), Ownable {
    /// @notice Amount handed out by one faucet call.
    uint256 public constant FAUCET_AMOUNT = 0.01e18;
    /// @notice Minimum seconds between faucet calls from the same address.
    uint256 public constant FAUCET_COOLDOWN = 3600;
    /// @notice Lifetime ceiling on what the owner can mint.
    uint256 public constant OWNER_MINT_CAP = 1_000e18;

    /// @notice The Gemel hook, the only account allowed to mint and burn. Set once.
    address public hook;
    /// @notice Running total of owner-minted gETH; burns do not free up cap.
    uint256 public ownerMinted;

    mapping(address account => uint256 timestamp) public lastFaucetAt;
    mapping(address account => bool claimed) private _faucetUsed;

    error NotHook();
    error HookAlreadySet();
    error FaucetCooldown(uint256 availableAt);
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

    /// @notice Claim 0.01 gETH, once per hour per address.
    function faucet() external {
        if (_faucetUsed[msg.sender]) {
            uint256 availableAt = lastFaucetAt[msg.sender] + FAUCET_COOLDOWN;
            if (block.timestamp < availableAt) revert FaucetCooldown(availableAt);
        }
        _faucetUsed[msg.sender] = true;
        lastFaucetAt[msg.sender] = block.timestamp;
        _mint(msg.sender, FAUCET_AMOUNT);
    }

    /// @notice Seed liquidity, capped at 1,000 gETH over the token's whole life.
    function ownerMint(address to, uint256 amt) external onlyOwner {
        uint256 total = ownerMinted + amt;
        if (total > OWNER_MINT_CAP) revert SeedCapExceeded();
        ownerMinted = total;
        _mint(to, amt);
    }
}
