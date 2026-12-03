// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

/// @title Gemel networks
/// @notice The live contracts Gemel is deployed against: Reactive Lasna for the clearing contract, Base Sepolia
///         (chain index 0) and Unichain Sepolia (chain index 1) for the hooks.
library Networks {
    uint256 internal constant LASNA = 5318007;
    uint256 internal constant BASE_SEPOLIA = 84532;
    uint256 internal constant UNICHAIN_SEPOLIA = 1301;

    /// @notice CCTP v2 TokenMessenger, the same address on both chains.
    address internal constant TOKEN_MESSENGER_V2 = 0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA;
    /// @notice The deterministic CREATE2 deployer `forge script` routes salted deployments through.
    address internal constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    /// @notice Chainlink ETH/USD on Base Sepolia (8 decimals): the price every seed deposit is matched at.
    address internal constant ETH_USD_FEED = 0x4aDC67696bA383F43DD60A9e78F2C97Fbbfc7cb1;

    /// @notice One hook chain.
    struct Chain {
        uint256 chainId;
        /// @dev The chain's index in the clearing contract.
        uint8 index;
        /// @dev CCTP domain of the other chain, where this chain's USDC moves go.
        uint32 remoteDomain;
        address poolManager;
        address callbackProxy;
        address usdc;
        /// @dev Uniswap's v4 `PoolSwapTest` router.
        address swapRouter;
    }

    error UnsupportedChain(uint256 chainId);

    function base() internal pure returns (Chain memory) {
        return Chain({
            chainId: BASE_SEPOLIA,
            index: 0,
            remoteDomain: 10,
            poolManager: 0x05E73354cFDd6745C338b50BcFDfA3Aa6fA03408,
            callbackProxy: 0x476F44b11F5C942c58f4c8E3d0300E5710743585,
            usdc: 0x036CbD53842c5426634e7929541eC2318f3dCF7e,
            swapRouter: 0x8B5bcC363ddE2614281aD875bad385E0A785D3B9
        });
    }

    function unichain() internal pure returns (Chain memory) {
        return Chain({
            chainId: UNICHAIN_SEPOLIA,
            index: 1,
            remoteDomain: 6,
            poolManager: 0x00B036B58a818B1BC34d502D3fE730Db729e62AC,
            callbackProxy: 0x775c9B990ADe401060B78D0e98684eEf8d2466C1,
            usdc: 0x31d0220469e10c4E71834a79b1f276d740d3768F,
            swapRouter: 0x9140a78c1A137c7fF1c151EC8231272aF78a99A4
        });
    }

    /// @notice The hook chain with id `chainId`; reverts on any other chain.
    function hookChain(uint256 chainId) internal pure returns (Chain memory) {
        if (chainId == BASE_SEPOLIA) return base();
        if (chainId == UNICHAIN_SEPOLIA) return unichain();
        revert UnsupportedChain(chainId);
    }
}
