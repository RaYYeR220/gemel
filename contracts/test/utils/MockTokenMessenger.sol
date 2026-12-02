// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {MockUSDC} from "./MockUSDC.sol";

/// @notice CCTP v2-shaped TokenMessenger double (also the USDC minter).
contract MockTokenMessenger {
    event DepositForBurn(
        address indexed burnToken,
        uint256 amount,
        address indexed depositor,
        bytes32 mintRecipient,
        uint32 destinationDomain,
        bytes32 destinationTokenMessenger,
        bytes32 destinationCaller,
        uint256 maxFee,
        uint32 indexed minFinalityThreshold,
        bytes hookData
    );
    event MintAndWithdraw(
        address indexed mintRecipient, uint256 amount, address indexed mintToken, uint256 feeCollected
    );

    struct Burn {
        uint256 amount;
        uint32 destinationDomain;
        bytes32 mintRecipient;
        address burnToken;
        bytes32 destinationCaller;
        uint256 maxFee;
        uint32 minFinalityThreshold;
        bytes hookData;
        address depositor;
    }

    MockUSDC public immutable usdc;
    Burn public lastBurn;
    uint256 public burnCount;

    constructor(MockUSDC usdc_) {
        usdc = usdc_;
    }

    function depositForBurnWithHook(
        uint256 amount,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        address burnToken,
        bytes32 destinationCaller,
        uint256 maxFee,
        uint32 minFinalityThreshold,
        bytes calldata hookData
    ) external {
        require(hookData.length > 0, "Hook data is empty");
        require(amount > 0, "Amount must be nonzero");
        require(mintRecipient != bytes32(0), "Mint recipient must be nonzero");
        require(maxFee < amount, "Max fee must be less than amount");
        require(burnToken == address(usdc), "Unsupported burn token");

        require(usdc.transferFrom(msg.sender, address(this), amount), "transferFrom failed");
        usdc.burn(address(this), amount);

        lastBurn = Burn(
            amount,
            destinationDomain,
            mintRecipient,
            burnToken,
            destinationCaller,
            maxFee,
            minFinalityThreshold,
            hookData,
            msg.sender
        );
        burnCount++;

        emit DepositForBurn(
            burnToken,
            amount,
            msg.sender,
            mintRecipient,
            destinationDomain,
            bytes32(uint256(uint160(address(this)))),
            destinationCaller,
            maxFee,
            minFinalityThreshold,
            hookData
        );
    }

    /// @notice Simulates the destination-side mint (net of fee).
    function mintTo(address recipient, uint256 amount, uint256 fee) external {
        usdc.mint(recipient, amount - fee);
        emit MintAndWithdraw(recipient, amount - fee, address(usdc), fee);
    }
}
