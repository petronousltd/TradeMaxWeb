// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Admin, Bps} from "./Admin.sol";

/// Settlement price = median of independent reporters (each a separate signer), never one spot price.
///  - a report older than maxAge is ignored;
///  - fewer than minFresh fresh reports, or fewer than minAgree within maxDevBps of the median → no price (reverts);
///  - the median jumping more than maxJumpBps from the last good price trips a circuit breaker until the admin resets.
/// Prices have 8 decimals (USD). TEST ONLY: not audited.
contract OracleAdapter is Admin {
    struct Report {
        uint128 px;
        uint64 at;
    }

    address[] public reporters;
    mapping(address => bool) public isReporter;
    mapping(bytes32 => mapping(address => Report)) public reports;
    mapping(bytes32 => uint256) public lastGood;
    mapping(bytes32 => bool) public tripped;

    uint256 public maxAge = 120;
    uint256 public minFresh = 3;
    uint256 public minAgree = 2;
    uint256 public maxDevBps = 200;
    uint256 public maxJumpBps = 1500;

    uint256 public constant MAX_REPORTERS = 16;

    event Reported(bytes32 indexed market, address indexed reporter, uint256 px);
    event CircuitTripped(bytes32 indexed market, uint256 median, uint256 lastGood);
    event CircuitReset(bytes32 indexed market);

    error NotReporter();
    error OracleUnhealthy(bytes32 market);
    error Tripped(bytes32 market);
    error BadParams();

    constructor() localOnly {}

    function addReporter(address r) external onlyAdmin {
        if (isReporter[r] || reporters.length >= MAX_REPORTERS) revert BadParams();
        isReporter[r] = true;
        reporters.push(r);
    }

    function removeReporter(address r) external onlyAdmin {
        if (!isReporter[r]) revert BadParams();
        isReporter[r] = false;
        for (uint256 i; i < reporters.length; i++) {
            if (reporters[i] == r) {
                reporters[i] = reporters[reporters.length - 1];
                reporters.pop();
                break;
            }
        }
    }

    function setParams(uint256 _maxAge, uint256 _minFresh, uint256 _minAgree, uint256 _maxDevBps, uint256 _maxJumpBps)
        external
        onlyAdmin
    {
        if (_minFresh < 3 || _minAgree < 2 || _minAgree > _minFresh || _maxAge == 0 || _maxDevBps == 0) revert BadParams();
        (maxAge, minFresh, minAgree, maxDevBps, maxJumpBps) = (_maxAge, _minFresh, _minAgree, _maxDevBps, _maxJumpBps);
    }

    function report(bytes32 m, uint256 px) external {
        if (!isReporter[msg.sender]) revert NotReporter();
        if (px == 0 || px >= type(uint128).max) revert BadParams();
        reports[m][msg.sender] = Report(uint128(px), uint64(block.timestamp));
        emit Reported(m, msg.sender, px);
        (bool ok, uint256 med) = _median(m);
        if (!ok || tripped[m]) return;
        uint256 lg = lastGood[m];
        if (lg != 0 && Bps.diff(med, lg) > maxJumpBps) {
            tripped[m] = true;
            emit CircuitTripped(m, med, lg);
            return;
        }
        lastGood[m] = med;
    }

    function reset(bytes32 m) external onlyAdmin {
        tripped[m] = false;
        (bool ok, uint256 med) = _median(m);
        lastGood[m] = ok ? med : 0;
        emit CircuitReset(m);
    }

    function price(bytes32 m) external view returns (uint256) {
        if (tripped[m]) revert Tripped(m);
        (bool ok, uint256 med) = _median(m);
        if (!ok) revert OracleUnhealthy(m);
        return med;
    }

    function healthy(bytes32 m) external view returns (bool) {
        if (tripped[m]) return false;
        (bool ok,) = _median(m);
        return ok;
    }

    function _median(bytes32 m) internal view returns (bool, uint256) {
        uint256 n;
        uint256[] memory a = new uint256[](reporters.length);
        for (uint256 i; i < reporters.length; i++) {
            Report memory r = reports[m][reporters[i]];
            if (r.at != 0 && block.timestamp - r.at <= maxAge) a[n++] = r.px;
        }
        if (n < minFresh) return (false, 0);
        for (uint256 i = 1; i < n; i++) {
            uint256 v = a[i];
            uint256 j = i;
            while (j > 0 && a[j - 1] > v) {
                a[j] = a[j - 1];
                j--;
            }
            a[j] = v;
        }
        uint256 med = n % 2 == 1 ? a[n / 2] : (a[n / 2 - 1] + a[n / 2]) / 2;
        uint256 agree;
        for (uint256 i; i < n; i++) {
            if (Bps.diff(a[i], med) <= maxDevBps) agree++;
        }
        if (agree < minAgree) return (false, 0);
        return (true, med);
    }
}
