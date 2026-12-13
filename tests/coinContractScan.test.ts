import { describe, expect, it } from 'vitest';
import { functionsOf, librarySections, scanFile, scanSources, stripComments } from '../src/coin/contractScan';

const SCAM = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;
contract Scam {
    address private _owner;
    mapping(address => uint256) private _balances;
    mapping(address => bool) private _isBlacklisted;
    uint256 public sellFee = 5;
    modifier onlyOwner() { require(msg.sender == _owner); _; }
    // function selfdestruct() is only mentioned in a comment
    function setSellFee(uint256 fee) external onlyOwner {
        sellFee = fee;
    }
    function setBuyFee(uint256 fee) external onlyOwner {
        require(fee <= 10, "cap");
        buyFee = fee;
    }
    function mint(address to, uint256 amt) external onlyOwner {
        _mint(to, amt);
    }
    function adjust(address who, uint256 amt) external onlyOwner {
        _balances[who] = amt;
    }
    function _transfer(address from, address to, uint256 amt) internal {
        require(!_isBlacklisted[from]);
        if (tx.origin != from) revert();
        IRouter(router).swapExactTokensForETH(amt);
    }
    function renounceOwnership() public onlyOwner {
        emit OwnershipTransferred(_owner, address(0));
    }
    function kill() external onlyOwner { selfdestruct(payable(_owner)); }
}`;

describe('contract source scanner', () => {
  it('strips comments but keeps line numbers', () => {
    const s = stripComments('a // x\n/* b\n c */ d\n"// not a comment"');
    expect(s.split('\n')).toHaveLength(4);
    expect(s).not.toContain('x');
    expect(s).toContain('d');
    expect(s).toContain('"// not a comment"');
  });
  it('finds functions with bodies and lines', () => {
    const f = functionsOf(stripComments(SCAM));
    const set = f.find((x) => x.name === 'setSellFee')!;
    expect(set.line).toBe(10);
    expect(set.header).toContain('onlyOwner');
    expect(set.body).toContain('sellFee = fee');
  });
  it('flags the classic honeypot / rug levers with lines and excerpts', () => {
    const f = scanFile({ path: 'Scam.sol', content: SCAM });
    const ids = f.map((x) => x.id);
    expect(ids).toContain('blacklist');
    expect(ids).toContain('feeSetterUncapped');
    expect(ids).toContain('feeSetterCapped');
    expect(ids).toContain('ownerMint');
    expect(ids).toContain('balanceEdit');
    expect(ids).toContain('txorigin');
    expect(ids).toContain('externalCallInTransfer');
    expect(ids).toContain('fakeRenounce');
    expect(ids).toContain('selfdestruct');
    const unc = f.find((x) => x.id === 'feeSetterUncapped')!;
    expect(unc.severity).toBe('high');
    expect(unc.line).toBe(10);
    expect(unc.excerpt).toContain('function setSellFee');
    // the selfdestruct in the comment on line 9 is not reported (kill() is line 31)
    expect(f.filter((x) => x.id === 'selfdestruct').map((x) => x.line)).toEqual([31]);
  });
  it('a plain token has no high findings', () => {
    const plain = `pragma solidity ^0.8.0;
contract Plain is ERC20 {
    constructor() ERC20("P", "P") { _mint(msg.sender, 1e27); }
}`;
    const r = scanSources([{ path: 'Plain.sol', content: plain }]);
    expect(r.counts.high).toBe(0);
    expect(r.scannedFiles).toBe(1);
  });
  it('skips library files and flattened library sections', () => {
    const lib = 'contract Pausable { function pause() public onlyOwner {} function _pause() internal {} }';
    const r = scanSources([
      { path: '@openzeppelin/contracts/security/Pausable.sol', content: lib },
      { path: 'contracts/Token.sol', content: 'contract T { uint a; }' },
    ]);
    expect(r.files).toBe(2);
    expect(r.scannedFiles).toBe(1);
    expect(r.findings).toEqual([]);
    const flat = `// Sources flattened with hardhat
// File @openzeppelin/contracts/security/Pausable.sol@v4.4.0
contract Pausable { function _pause() internal {} }
// File contracts/Token.sol
contract T { function setTaxFee(uint f) external onlyOwner { taxFee = f; } }`;
    expect(librarySections(flat)).toEqual([[3, 3]]);
    const r2 = scanSources([{ path: 'Flat.sol', content: flat }]);
    expect(r2.findings.map((x) => x.id)).toEqual(['feeSetterUncapped']);
    expect(r2.findings[0].line).toBe(5);
  });
  it('sorts by severity', () => {
    const r = scanSources([{ path: 'Scam.sol', content: SCAM }]);
    const sev = r.findings.map((x) => x.severity);
    const rank = { high: 0, medium: 1, low: 2, info: 3 } as const;
    for (let i = 1; i < sev.length; i++) expect(rank[sev[i]]).toBeGreaterThanOrEqual(rank[sev[i - 1]]);
    expect(r.counts.high).toBeGreaterThanOrEqual(6);
  });
});
