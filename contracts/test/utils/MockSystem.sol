// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {ISystemContract} from "@reactive/src/interfaces/ISystemContract.sol";

interface VmEtch {
    function etch(address target, bytes calldata newRuntimeBytecode) external;
}

/// @notice Test double for the Reactive system contract. Etch at 0x8888..8888 (use `MockSystemLib.install`).
contract MockSystem is ISystemContract {
    uint64 public constant MIN_CALLBACK_GAS = 100_000;

    CallbackConfiguration_V_1_0[] public queued;
    mapping(bytes32 => bool) internal _subs;

    function _key(address who, uint256 c, address a, uint256 t0, uint256 t1, uint256 t2, uint256 t3)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(who, c, a, t0, t1, t2, t3));
    }

    function subscribe(uint256 c, address a, uint256 t0, uint256 t1, uint256 t2, uint256 t3) external {
        _subs[_key(msg.sender, c, a, t0, t1, t2, t3)] = true;
    }

    function unsubscribe(uint256 c, address a, uint256 t0, uint256 t1, uint256 t2, uint256 t3) external {
        delete _subs[_key(msg.sender, c, a, t0, t1, t2, t3)];
    }

    function isSubscribed(address who, uint256 c, address a, uint256 t0, uint256 t1, uint256 t2, uint256 t3)
        external
        view
        returns (bool)
    {
        return _subs[_key(who, c, a, t0, t1, t2, t3)];
    }

    function requestCallback(CallbackVersion, bytes memory config_) external {
        _enqueue(abi.decode(config_, (CallbackConfiguration_V_1_0)));
    }

    function requestCallbackV_1_0(CallbackConfiguration_V_1_0 memory config_) external {
        _enqueue(config_);
    }

    function _enqueue(CallbackConfiguration_V_1_0 memory c) internal {
        if (c.gasLimit < MIN_CALLBACK_GAS) return; // real system silently ignores
        queued.push(c);
    }

    function queuedLength() external view returns (uint256) {
        return queued.length;
    }

    /// @notice Returns and clears the queued callbacks.
    function drain() external returns (CallbackConfiguration_V_1_0[] memory out) {
        out = queued;
        delete queued;
    }

    function debt(address) external pure returns (uint256) {
        return 0;
    }

    function depositTo(address) external payable {}

    receive() external payable {}
}

library MockSystemLib {
    address internal constant SYSTEM = 0x8888888888888888888888888888888888888888;

    function install(VmEtch vm) internal returns (MockSystem) {
        vm.etch(SYSTEM, address(new MockSystem()).code);
        return MockSystem(payable(SYSTEM));
    }
}
