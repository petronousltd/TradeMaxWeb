/**
 * Solidity source scanner for the Coin tab's "Contract code" view: flags the owner powers and code patterns behind most
 * honeypots and rugs, with the file, line and an excerpt for each finding.
 *
 * Heuristic, line- and function-level pattern matching on comment-stripped source (line numbers preserved). Files and
 * flattened sections from well-known libraries (OpenZeppelin, Uniswap, Solmate, Solady) are skipped so only the
 * token's own code is judged. A finding is a reason to read that code, not proof of malice.
 * Pure, no I/O.
 */
import type { SourceFile } from './parsers';

export type Severity = 'high' | 'medium' | 'low' | 'info';

export interface Finding {
  id: string;
  title: string;
  severity: Severity;
  why: string;
  file: string;
  line: number;
  excerpt: string;
}

export interface CodeReport {
  files: number;
  scannedFiles: number;
  lines: number;
  findings: Finding[];
  /** Counts by severity. */
  counts: Record<Severity, number>;
}

const LIB_PATH = /(^|\/)(@openzeppelin|openzeppelin-contracts|@uniswap|uniswap|solmate|solady|node_modules|forge-std|lib\/)/i;

/** Comments → spaces (newlines kept so line numbers stay true). Strings are left alone. */
export function stripComments(src: string): string {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') {
        out += ' ';
        i++;
      }
    } else if (c === '/' && d === '*') {
      out += '  ';
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        out += src[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < n) {
        out += '  ';
        i += 2;
      }
    } else if (c === '"' || c === "'") {
      const q = c;
      out += c;
      i++;
      while (i < n && src[i] !== q && src[i] !== '\n') {
        if (src[i] === '\\' && i + 1 < n) {
          out += src[i] + src[i + 1];
          i += 2;
          continue;
        }
        out += src[i++];
      }
      if (i < n) out += src[i++];
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/**
 * Line ranges (1-based, inclusive) of flattened library sections ("// File @openzeppelin/…" headers from hardhat /
 * truffle flattener) to skip. Read from the raw source (headers are comments).
 */
export function librarySections(raw: string): Array<[number, number]> {
  const lines = raw.split(/\r?\n/);
  const out: Array<[number, number]> = [];
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*\/\/\s*(?:File|Original file|Sources flattened)[:\s]+(\S+)/i.exec(lines[i]);
    if (!m) continue;
    if (start >= 0) {
      out.push([start, i]);
      start = -1;
    }
    if (LIB_PATH.test(m[1])) start = i + 2;
  }
  if (start >= 0) out.push([start, lines.length]);
  return out;
}

interface Fn {
  name: string;
  header: string;
  body: string;
  line: number;
  endLine: number;
}

/** Functions (and modifiers / constructors) with their header text, body and start line. */
export function functionsOf(code: string): Fn[] {
  const out: Fn[] = [];
  const re = /\b(function\s+([A-Za-z_$][\w$]*)|constructor|modifier\s+([A-Za-z_$][\w$]*)|receive|fallback)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code))) {
    const open = code.indexOf('{', m.index);
    const semi = code.indexOf(';', m.index);
    if (open < 0 || (semi >= 0 && semi < open)) continue; // interface / abstract declaration
    let depth = 0;
    let j = open;
    let str = ''; // current string delimiter while inside a "..." / '...' literal, else ''
    for (; j < code.length; j++) {
      const ch = code[j];
      if (str) {
        if (ch === '\\') j++; // skip the escaped char
        else if (ch === str) str = '';
        continue;
      }
      if (ch === '"' || ch === "'") str = ch;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) break;
    }
    const line = code.slice(0, m.index).split('\n').length;
    out.push({
      name: m[2] ?? m[3] ?? m[1].split(/\s/)[0],
      header: code.slice(m.index, open),
      body: code.slice(open + 1, j),
      line,
      endLine: line + code.slice(m.index, j).split('\n').length - 1,
    });
  }
  return out;
}

const OWNER_MOD = /\b(onlyOwner|onlyRole|onlyAdmin|onlyOperator|onlyDev|onlyMinter|onlyAuthorized|authorized|onlyManager|onlyGov\w*|auth)\b/;
const CAP = /require\s*\([^;]*(<=|<|>=|>)[^;]*\)|if\s*\([^)]*(>|>=)[^)]*\)\s*revert|\bMAX_\w*|\bmax\w*Fee\b/i;

interface Rule {
  id: string;
  title: string;
  severity: Severity;
  why: string;
  re: RegExp;
}

/** Plain line rules. */
const LINE_RULES: Rule[] = [
  { id: 'selfdestruct', title: 'selfdestruct', severity: 'high', why: 'The contract can delete itself, taking balances and logic with it.', re: /\b(selfdestruct|suicide)\s*\(/ },
  { id: 'delegatecall', title: 'delegatecall', severity: 'high', why: 'Runs code from another address in this contract’s storage: behaviour can be swapped later.', re: /\.delegatecall\s*\(/ },
  { id: 'upgradeable', title: 'Upgradeable proxy', severity: 'high', why: 'The token’s logic can be replaced by whoever controls the upgrade.', re: /\b(upgradeTo(AndCall)?|_upgradeTo\w*|UUPSUpgradeable|TransparentUpgradeableProxy|ERC1967\w*|_setImplementation|implementation\s*\(\s*\))\b/ },
  { id: 'blacklist', title: 'Blacklist / bot list', severity: 'high', why: 'Wallets can be blocked from transferring or selling.', re: /\b(mapping\s*\([^)]*\)\s*(public|private|internal)?\s*_?(isBlacklisted|blacklist\w*|blackList\w*|isBot|bots|_bots|isSniper|snipers|blocked|isBlocked|banned)\b|function\s+(add|set|update|manage)?_?(Bot|Bots|Blacklist|BlackList|Sniper|Blocked)\w*\s*\(|function\s+blacklist\w*\s*\()/ },
  { id: 'txorigin', title: 'tx.origin used', severity: 'medium', why: 'tx.origin checks are a common trick to treat buyers differently from routers and bots.', re: /\btx\.origin\b/ },
  { id: 'pause', title: 'Trading switch / pause', severity: 'medium', why: 'The owner can stop or gate trading (a classic honeypot lever if not renounced).', re: /\b(whenNotPaused|_pause\s*\(|function\s+pause\s*\(|tradingEnabled|tradingOpen|tradingActive|enableTrading|openTrading|swapEnabled\s*=|isTradingEnabled)\b/ },
  { id: 'cooldown', title: 'Transfer cooldown', severity: 'low', why: 'Transfers can be time-locked per wallet.', re: /\b(cooldown\w*|_holderLastTransferTimestamp|transferDelayEnabled|lastTrade\w*)\b/i },
  { id: 'assembly', title: 'Inline assembly', severity: 'low', why: 'Low-level code is harder to audit; read it.', re: /\bassembly\s*\{/ },
  { id: 'feeExempt', title: 'Fee / limit exemptions', severity: 'info', why: 'Some wallets can be exempted from fees or limits (normal for team / router, but check who).', re: /\b(excludeFromFee\w*|_isExcludedFromFee\w*|isExcludedFrom\w*|setExcluded\w*|isFeeExempt)\b/ },
];

/** Scans one file; `skip` are 1-based inclusive line ranges to ignore. */
export function scanFile(file: SourceFile, skip: Array<[number, number]> = []): Finding[] {
  const code = stripComments(file.content);
  const lines = code.split('\n');
  const rawLines = file.content.split('\n');
  const skipped = (ln: number) => skip.some(([a, b]) => ln >= a && ln <= b);
  const ex = (ln: number) => (rawLines[ln - 1] ?? '').trim().slice(0, 180);
  const out: Finding[] = [];
  const seen = new Set<string>();
  const add = (r: Omit<Finding, 'file' | 'excerpt'>) => {
    const k = `${r.id}:${r.line}`;
    if (seen.has(k) || skipped(r.line)) return;
    seen.add(k);
    out.push({ ...r, file: file.path, excerpt: ex(r.line) });
  };
  lines.forEach((l, i) => {
    for (const r of LINE_RULES) if (r.re.test(l)) add({ id: r.id, title: r.title, severity: r.severity, why: r.why, line: i + 1 });
  });
  for (const f of functionsOf(code)) {
    if (skipped(f.line)) continue;
    const owner = OWNER_MOD.test(f.header) || /require\s*\(\s*(msg\.sender|_msgSender\(\))\s*==\s*(owner|_owner|\w*[Dd]ev\w*|\w*[Mm]arketing\w*)/.test(f.body);
    const isCtor = /^constructor/.test(f.header);
    const n = f.name;
    if (owner && (/^(set|update|change|adjust)\w*(Fee|Fees|Tax|Taxes|Slippage)\w*$/i.test(n) || (/(Fee|Tax)/.test(n) && /\b_?\w*(fee|tax)\w*\s*=/i.test(f.body)))) {
      const capped = CAP.test(f.body);
      add({
        id: capped ? 'feeSetterCapped' : 'feeSetterUncapped',
        title: capped ? `Fee setter with a cap: ${n}()` : `Fee setter with NO cap: ${n}()`,
        severity: capped ? 'low' : 'high',
        why: capped ? 'Fees can change, but a require() bounds them. Check the bound.' : 'The owner can raise buy / sell tax to any value, up to 100% (sells revert or are seized).',
        line: f.line,
      });
    }
    if (!isCtor && owner && (/^_?mint\w*$/i.test(n) || /\b_mint\s*\(/.test(f.body))) {
      add({ id: 'ownerMint', title: `Owner can mint: ${n}()`, severity: 'high', why: 'New supply can be created at will and dumped on holders.', line: f.line });
    }
    if (!isCtor && owner && /\b_?(balances|_balances|_rOwned|_tOwned|balanceOf)\s*\[[^\]]+\]\s*(=|\+=|-=)/.test(f.body) && !/^_?(transfer|transferFrom|mint|burn|_update|_transfer|_mint|_burn|_tokenTransfer|swap\w*)$/i.test(n)) {
      add({ id: 'balanceEdit', title: `Owner can edit balances: ${n}()`, severity: 'high', why: 'Balances can be rewritten directly by the owner: tokens can be taken or inflated.', line: f.line });
    }
    if (/^(set|update|change|remove)?_?(max|Max)\w*(Tx|Transaction|Wallet|Sell|Buy|Amount)\w*$/i.test(n) && owner) {
      const capped = CAP.test(f.body);
      add({ id: 'maxTxSetter', title: `Max tx / wallet setter: ${n}()`, severity: capped ? 'low' : 'medium', why: capped ? 'Limits can change within a bound.' : 'Limits can be set so low that nobody can sell.', line: f.line });
    }
    if (/^_?(transfer|_transfer|transferFrom|_update|_tokenTransfer|_beforeTokenTransfer)$/.test(n)) {
      const bl = f.body.split('\n');
      bl.forEach((l, k) => {
        if (/\.call\s*[{(]|\.transfer\s*\(\s*[\w.]+\s*\)|\.send\s*\(/.test(l) || /\bI[A-Z]\w*\s*\(\s*\w+\s*\)\s*\.\s*\w+\s*\(/.test(l)) {
          add({ id: 'externalCallInTransfer', title: `External call inside ${n}()`, severity: 'medium', why: 'Transfers call out to another contract: it can make sells fail or behave differently.', line: f.line + k });
        }
      });
    }
    if (!isCtor && owner && /\b_owner\s*=/.test(f.body) && !/^(transferOwnership|_transferOwnership|renounceOwnership|_setOwner|acceptOwnership)$/.test(n)) {
      add({ id: 'ownerReset', title: `Owner can be re-set: ${n}()`, severity: 'medium', why: 'Ownership can be changed outside the standard functions (ownership may be taken back after a fake renounce).', line: f.line });
    }
    if (n === 'renounceOwnership' && !/_owner\s*=\s*address\s*\(\s*0\s*\)|_transferOwnership\s*\(\s*address\s*\(\s*0|_setOwner\s*\(\s*address\s*\(\s*0/.test(f.body)) {
      add({ id: 'fakeRenounce', title: 'renounceOwnership() does not clear the owner', severity: 'high', why: 'A renounce that keeps control is a known rug pattern.', line: f.line });
    }
  }
  return out;
}

const SEV_RANK: Record<Severity, number> = { high: 0, medium: 1, low: 2, info: 3 };

/** Scans verified source files (Sourcify / Etherscan-style). Library files and flattened library sections are skipped. */
export function scanSources(files: readonly SourceFile[]): CodeReport {
  const counts: Record<Severity, number> = { high: 0, medium: 0, low: 0, info: 0 };
  const findings: Finding[] = [];
  let scanned = 0;
  let lines = 0;
  const own = files.filter((f) => !LIB_PATH.test(f.path) && /\.(sol|vy)$/i.test(f.path) || (!/\.\w+$/.test(f.path) && !LIB_PATH.test(f.path)));
  for (const f of own.length ? own : files) {
    scanned++;
    lines += f.content.split('\n').length;
    findings.push(...scanFile(f, librarySections(f.content)));
  }
  findings.sort((a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity] || a.file.localeCompare(b.file) || a.line - b.line);
  for (const x of findings) counts[x.severity]++;
  return { files: files.length, scannedFiles: scanned, lines, findings, counts };
}
