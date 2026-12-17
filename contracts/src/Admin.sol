// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

/// Roles + emergency pause + reentrancy guard. TEST ONLY: not audited (docs/perps/DESIGN.md §2).
abstract contract Admin {
    address public admin;
    mapping(address => bool) public pauser;
    bool public paused;

    event AdminChanged(address indexed admin);
    event PauserSet(address indexed who, bool on);
    event Paused(address indexed by);
    event Unpaused(address indexed by);

    error NotAdmin();
    error NotPauser();
    error IsPaused();
    error LocalOnly();

    constructor() {
        admin = msg.sender;
        pauser[msg.sender] = true;
    }

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAdmin();
        _;
    }

    modifier whenNotPaused() {
        if (paused) revert IsPaused();
        _;
    }

    /// Real-money use needs an independent audit first: every contract here refuses any chain but Anvil's.
    modifier localOnly() {
        if (block.chainid != 31337) revert LocalOnly();
        _;
    }

    function setAdmin(address a) external onlyAdmin {
        admin = a;
        emit AdminChanged(a);
    }

    function setPauser(address p, bool on) external onlyAdmin {
        pauser[p] = on;
        emit PauserSet(p, on);
    }

    function pause() external {
        if (!pauser[msg.sender]) revert NotPauser();
        paused = true;
        emit Paused(msg.sender);
    }

    function unpause() external onlyAdmin {
        paused = false;
        emit Unpaused(msg.sender);
    }
}

abstract contract ReentrancyGuard {
    uint256 private _lock = 1;

    error Reentrant();

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrant();
        _lock = 2;
        _;
        _lock = 1;
    }
}

library Bps {
    /// |a − b| / b in basis points.
    function diff(uint256 a, uint256 b) internal pure returns (uint256) {
        return (a > b ? a - b : b - a) * 1e4 / b;
    }
}
