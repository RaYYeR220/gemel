// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

/// @notice Test double for the Reactive callback proxy on destination chains.
contract MockCallbackProxy {
    event CallbackDelivered(address indexed target, bool ok);

    mapping(address => uint256) public deposits;
    mapping(address => uint256) public debts;

    /// @dev Mimics Reactive: first ABI word after the selector is replaced by the RC address.
    function deliver(address target, bytes memory payload, address rc, uint64 gasLimit) external returns (bool ok) {
        if (payload.length >= 36) {
            bytes32 word = bytes32(uint256(uint160(rc)));
            assembly {
                mstore(add(payload, 36), word)
            }
        }
        (ok,) = target.call{gas: gasLimit}(payload);
        emit CallbackDelivered(target, ok);
    }

    /// @notice Test control: what `who` owes for callbacks already delivered.
    function setDebt(address who, uint256 amount) external {
        debts[who] = amount;
    }

    function depositTo(address who) external payable {
        deposits[who] += msg.value;
    }

    function debt(address who) external view returns (uint256) {
        return debts[who];
    }

    /// @dev Like Reactive, a plain transfer pays down the sender's debt first; any rest is kept as its deposit.
    receive() external payable {
        uint256 owed = debts[msg.sender];
        uint256 paid = msg.value < owed ? msg.value : owed;
        debts[msg.sender] = owed - paid;
        deposits[msg.sender] += msg.value - paid;
    }
}
