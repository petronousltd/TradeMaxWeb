/**
 * Coin tab → "Explorers" ribbon group: Explorer scan (Etherscan V2 / Blockscout / Sourcify / RPC / Solana / TronScan),
 * Deployer check (who launched a contract and what else they launched) and BTC lookup (mempool.space).
 * Logic lives in src/coin/explorers.ts; this file only renders. Reuses the Coin tab's cn-* styles plus a few cx-* ones.
 * Read-only: nothing here signs, sends or connects a wallet.
 */
import { chainOf } from '../coin/chains';
import { coinKey, loadCoinKeys, setCoinKey, type CoinKeyName } from '../coin/keys';
import {
  BLOCKSCOUT,
  btcLookup,
  deployerCheck,
  EVM_CHAINS,
  pageUrl,
  reportLinks,
  scanExplorer,
  siteOf,
  type BtcTx,
  type ExplorerReport,
  type Flag,
  type HolderRow,
} from '../coin/explorers';

type Mode = 'scan' | 'deployer' | 'btc';
const KEYS: Record<Mode, string> = { scan: 'coin-explorer', deployer: 'coin-deployer', btc: 'coin-btc' };

// ── Formatting ─────────────────────────────────────────────────────────────

const esc = (s: unknown) => String(s ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' })[c] as string);
const safeUrl = (u: string | undefined) => (u && /^https?:\/\//i.test(u) ? u : '');
const link = (u: string | undefined, text: string, title = '') => {
  const s = safeUrl(u);
  return s ? `<a class="cn-lnk" href="${esc(s)}" target="_blank" rel="noopener noreferrer"${title ? ` title="${esc(title)}"` : ''}>${text}</a>` : text;
};
const short = (a: string | undefined) => (!a ? '—' : a.length > 16 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
const DAY = 86_400_000;
function ago(t: number | undefined): string {
  if (!t) return '—';
  const d = (Date.now() - t) / DAY;
  if (d < 1 / 24) return `${Math.max(1, Math.round(d * 1440))}m`;
  if (d < 1) return `${Math.round(d * 24)}h`;
  if (d < 60) return `${Math.round(d)}d`;
  if (d < 730) return `${Math.round(d / 30)}mo`;
  return `${(d / 365).toFixed(1)}y`;
}
const when = (t: number | undefined) => (t ? new Date(t).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '');
function compact(n: number | undefined, digits = 2): string {
  if (n === undefined || !Number.isFinite(n)) return '—';
  const a = Math.abs(n);
  if (a >= 1e12) return `${(n / 1e12).toFixed(digits)}T`;
  if (a >= 1e9) return `${(n / 1e9).toFixed(digits)}B`;
  if (a >= 1e6) return `${(n / 1e6).toFixed(digits)}M`;
  if (a >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  if (a >= 1 || a === 0) return n.toFixed(a >= 100 ? 0 : 2);
  return n.toPrecision(3);
}
const btc = (n: number | undefined) => (n === undefined ? '—' : `${n.toLocaleString(undefined, { maximumFractionDigits: 8 })} BTC`);
const muted = (s = '—') => `<span class="cn-mut">${s}</span>`;
const yes = (ok: boolean, good: string, bad: string) => `<span class="${ok ? 'cn-up' : 'cn-dn'}">${ok ? '✔' : '✖'} ${ok ? good : bad}</span>`;
/** Address cell: explorer link + copy. */
function addr(chainId: string, a: string | undefined, kind: 'address' | 'token' | 'tx' | 'code' = 'address', label?: string): string {
  if (!a) return muted();
  return `<span class="cx-addr">${link(pageUrl(chainId, kind, a), `<code title="${esc(a)}">${esc(label ?? short(a))}</code>`, `Open on ${siteOf(chainId)?.name ?? 'the explorer'}`)}<button class="cx-copy" data-copy="${esc(a)}" title="Copy">⧉</button></span>`;
}
const kv = (rows: Array<[string, string, string?]>) =>
  `<table class="cx-kv">${rows
    .filter(([, v]) => v !== '')
    .map(([k, v, tip]) => `<tr><td${tip ? ` title="${esc(tip)}"` : ''}>${esc(k)}${tip ? ' <i class="cx-q">?</i>' : ''}</td><td>${v}</td></tr>`)
    .join('')}</table>`;
const card = (title: string, body: string, sub = '', cls = '') => `<section class="cn-card cx-card ${cls}"><div class="cn-card-h"><b>${title}</b>${sub ? `<small>${sub}</small>` : ''}</div>${body}</section>`;
const LEVEL: Record<Flag['level'], [string, string]> = { high: ['cx-f-high', '✖'], medium: ['cx-f-med', '▲'], low: ['cx-f-low', '•'], info: ['cx-f-info', 'i'], ok: ['cx-f-ok', '✔'] };

// ── Report sections ────────────────────────────────────────────────────────

function headCard(r: ExplorerReport, mode: Mode): string {
  const c = chainOf(r.chainId);
  const t = r.token;
  const title = t?.symbol ? `${esc(t.name ?? t.symbol)} <span class="cn-mut">${esc(t.symbol)}</span>` : r.kind === 'btc-tx' ? 'Bitcoin transaction' : r.kind === 'btc' ? 'Bitcoin address' : r.isContract === false ? 'Wallet' : r.solana?.kind === 'mint' ? 'Token mint' : r.contract?.name ? esc(r.contract.name) : r.isContract ? 'Contract' : 'Address';
  const hi = r.flags.filter((f) => f.level === 'high').length;
  const md = r.flags.filter((f) => f.level === 'medium').length;
  const verdict =
    r.kind === 'btc' || r.kind === 'btc-tx' || r.kind === 'unknown' || r.kind === 'evm-tx'
      ? ''
      : `<span class="cn-badge cn-big ${hi ? 'cn-danger' : md ? 'cn-caution' : 'cn-safe'}" title="Count of red and amber findings below. A heuristic screen, not a verdict on the project.">${hi ? `${hi} red flag${hi > 1 ? 's' : ''}` : md ? `${md} caution${md > 1 ? 's' : ''}` : 'No red flag found'}</span>`;
  const links = reportLinks(r).map((l) => link(l.url, `${esc(l.label)} ↗`)).join('');
  const also = r.alsoOn.length ? `<div class="cx-also"><small class="cn-mut" title="eth_getCode returned code at this same address on these chains too (may be an unrelated contract)">Also has code on:</small> ${r.alsoOn.map((x) => `<button class="cn-mini" data-rescan="${esc(x)}">${esc(chainOf(x).label)}</button>`).join('')}</div>` : '';
  const acts = [
    t && r.chainId !== 'bitcoin' ? `<button class="cn-mini" data-open="1" title="Open this token in the Coin tab's deep check (GoPlus, honeypot.is, RugCheck…)">🛡 Token check</button>` : '',
    mode !== 'deployer' && r.chainId !== 'bitcoin' && r.chainId !== 'solana' && r.isContract ? `<button class="cn-mini" data-goto="deployer" title="Open the deployer's history in Deployer check">🧬 Deployer check</button>` : '',
    mode !== 'scan' && r.chainId !== 'bitcoin' ? `<button class="cn-mini" data-goto="scan" title="Full Explorer scan of this address">🔎 Full scan</button>` : '',
  ].join('');
  return `<div class="cx-head">
<div class="cx-title"><b>${title}</b> ${r.chainId ? `<span class="cn-chain">${esc(r.chainId === 'bitcoin' ? 'Bitcoin' : c.label)}</span>` : ''} ${r.address ? addr(r.chainId, r.address, r.kind === 'btc-tx' ? 'tx' : t ? 'token' : 'address', r.address.length > 46 ? short(r.address) : r.address) : ''}
<div class="cn-links">${links}</div>${also}</div>
<div class="cx-verdict">${verdict}<div class="cx-acts">${acts}</div></div></div>`;
}

function flagsCard(r: ExplorerReport): string {
  if (!r.flags.length) return '';
  return card(
    'Findings',
    `<ul class="cx-flags">${r.flags.map((f) => `<li class="${LEVEL[f.level][0]}"><i>${LEVEL[f.level][1]}</i><span><b>${esc(f.text)}</b>${f.why ? `<small>${esc(f.why)}</small>` : ''}</span></li>`).join('')}</ul>`,
    'Heuristic hints to guide your own reading, worst first. Not proof, not financial advice.',
    'cx-wide',
  );
}

function contractCard(r: ExplorerReport): string {
  if (!r.isContract || r.chainId === 'solana') return '';
  const k = r.contract;
  const impl = r.proxy?.implementation;
  return card(
    'Contract',
    kv([
      ['Verified source', k ? (k.verified ? yes(true, `Yes (${esc(k.source)})`, '') : yes(false, '', 'Not verified')) : muted('unknown (explorer unreachable)'), 'Whether readable source code was published and matched to the deployed bytecode (Etherscan / Blockscout / Sourcify / TronScan).'],
      ['Name', k?.name ? esc(k.name) : '', ''],
      ['Compiler', k?.compiler ? esc(k.compiler) : '', 'Solidity / Vyper compiler version used for verification.'],
      ['Optimizer', k?.optimization ? esc(k.optimization) : '', 'Compiler optimizer setting and runs.'],
      ['License', k?.license ? esc(k.license) : '', 'SPDX license declared at verification.'],
      ['EVM version', k?.evmVersion ? esc(k.evmVersion) : ''],
      ['Upgradeable', r.proxy ? `<span class="cn-warn">▲ Proxy · ${esc(r.proxy.kind)}</span>` : r.chainId === 'tron' ? muted('not flagged') : yes(true, 'No proxy detected', ''), 'Proxy detected from EIP-1967 / EIP-1822 / legacy OpenZeppelin storage slots, EIP-1167 clone bytecode or the explorer’s proxy flag.'],
      ['Implementation', impl ? `${addr(r.chainId, impl, 'code')} ${r.implSource ? (r.implSource.verified ? yes(true, 'verified', '') : yes(false, '', 'not verified')) : ''}` : '', 'The logic contract the proxy forwards calls to: this is the code that actually runs.'],
      ['Proxy admin', r.proxy?.admin ? addr(r.chainId, r.proxy.admin) : '', 'EIP-1967 admin slot: the wallet / contract that can upgrade the logic.'],
      ['Bytecode size', r.bytecode?.size ? `${r.bytecode.size.toLocaleString()} bytes${r.bytecode.implSize ? ` · impl ${r.bytecode.implSize.toLocaleString()} bytes` : ''}` : '', 'Runtime bytecode size from eth_getCode (24,576 bytes max on Ethereum).'],
      ['Tags', r.tron?.tags.length ? r.tron.tags.map(esc).join(' · ') : '', 'TronScan public tags.'],
    ]),
  );
}

function ownerCard(r: ExplorerReport): string {
  const s = r.solana;
  if (s?.kind === 'mint') {
    const auth = (v: string | null | undefined, what: string) => (v === undefined ? muted() : v === null ? yes(true, 'Revoked', '') : `<span class="cn-dn">✖ Active</span> ${addr('solana', v)} <small class="cn-mut">${what}</small>`);
    return card(
      'Authorities',
      kv([
        ['Mint authority', auth(s.mintAuthority, 'can print supply'), 'Wallet allowed to mint new tokens. Revoked = fixed supply.'],
        ['Freeze authority', auth(s.freezeAuthority, 'can freeze holders'), 'Wallet allowed to freeze any token account (frozen holders cannot sell).'],
        ['Metadata update', s.updateAuthority ? addr('solana', s.updateAuthority) : '', 'Token-2022 metadata update authority (can rename the token).'],
        ['Program', s.token2022 ? '<span class="cn-warn">Token-2022</span>' : esc(s.program ?? 'spl-token'), 'Token-2022 supports extensions such as transfer fees and hooks.'],
        ['Extensions', s.extensions.length ? s.extensions.map((e) => `<span class="${e.risky ? 'cn-warn' : 'cn-mut'}">${esc(e.name)}${e.detail ? ` (${esc(short(e.detail))})` : ''}</span>`).join(', ') : s.token2022 ? muted('none') : '', 'Token-2022 extensions read from the mint account.'],
      ]),
      'Read from the mint account on Solana RPC',
    );
  }
  if (!r.isContract || r.chainId === 'tron') return '';
  return card(
    'Ownership',
    kv([
      ['Owner', r.owner ? (r.owner.renounced ? yes(true, 'Renounced', '') + ` <small class="cn-mut">${esc(r.owner.address)}</small>` : addr(r.chainId, r.owner.address)) : muted('no owner() / getOwner()'), 'Result of calling owner() (then getOwner()) on the contract via a public RPC. No answer can mean AccessControl roles or no owner at all.'],
      ['Read via', r.owner ? `<code>${esc(r.owner.via)}</code>` : ''],
      ['Owner is', r.owner && !r.owner.renounced ? '<span class="cn-warn">a live wallet or contract: it holds every onlyOwner power</span>' : ''],
    ]),
  );
}

function deployerCard(r: ExplorerReport, mode: Mode): string {
  const d = r.deployer;
  const cr = r.creation;
  if (!d && !cr) return r.isContract && r.chainId !== 'solana' ? card('Deployer', `<div class="cn-mut cn-pad">Creator unknown: ${BLOCKSCOUT[r.chainId] ? 'the explorer did not answer' : 'add a free Etherscan key (🔑 Keys) to look it up on this chain'}.</div>`) : '';
  const self = r.isContract === false;
  const deploys = d?.deploys ?? [];
  const capped = d ? d.txLoaded >= d.cap && d.cap > 0 : false;
  const list = deploys.length
    ? `<table class="cx-t"><thead><tr><th>Contract</th><th title="When it was deployed">Deployed</th><th></th></tr></thead><tbody>${deploys
        .slice(-(mode === 'deployer' ? 40 : 10))
        .reverse()
        .map((x) => `<tr><td>${addr(r.chainId, x.address)}</td><td title="${esc(when(x.at))}">${ago(x.at)} ago</td><td><button class="cn-mini" data-scan="${esc(x.address)}" title="Explorer scan of this contract">🔎 Scan</button></td></tr>`)
        .join('')}</tbody></table>`
    : '';
  const rows: Array<[string, string, string?]> = [
    [self ? 'Wallet' : 'Deployer', d?.address || cr?.creator ? addr(r.chainId, d?.address ?? cr?.creator) : muted(), 'The wallet that sent the contract-creation transaction.'],
    ['Creation tx', cr?.txHash ? addr(r.chainId, cr.txHash, 'tx') : '', 'The transaction that deployed this contract.'],
    ['Contract age', cr?.at ? `${ago(cr.at)} <small class="cn-mut">${esc(when(cr.at))}</small>` : '', 'Time since the creation transaction’s block.'],
    ['Wallet first tx', d?.firstTxAt ? `${ago(d.firstTxAt)} ago <small class="cn-mut">${esc(when(d.firstTxAt))}</small>` : '', 'Oldest transaction of the deployer wallet = how old the wallet is.'],
    ['Wallet age at launch', d?.firstTxAt && cr?.at ? `${compact((cr.at - d.firstTxAt) / DAY, 1)} days` : '', 'Time between the wallet’s first tx and the deployment. Under 1 day = fresh wallet (common for rugs, not proof).'],
    ['Sent txs (nonce)', d?.nonce !== undefined ? d.nonce.toLocaleString() : '', 'Number of transactions this wallet has sent (eth_getTransactionCount).'],
    ['Balance', d?.balance !== undefined ? `${compact(d.balance, 4)} ${r.chainId === 'bsc' ? 'BNB' : r.chainId === 'polygon' ? 'POL' : r.chainId === 'avalanche' ? 'AVAX' : 'native'}` : '', 'Current native coin balance of the wallet.'],
    ['Funded by', d?.fundedBy ? addr(r.chainId, d.fundedBy) : '', 'Sender of the first incoming transaction: often an exchange or the real owner’s other wallet.'],
    ['Contracts deployed', d && d.cap ? `<b class="${deploys.length >= 10 ? 'cn-dn' : deploys.length >= 3 ? 'cn-warn' : ''}">${deploys.length}${capped ? '+' : ''}</b> <small class="cn-mut">in the first ${d.txLoaded.toLocaleString()} txs (${esc(d.source)})</small>` : '', 'Contract-creation transactions sent by this wallet. Many deployments = serial deployer (common for launch-and-rug wallets).'],
  ];
  return card(self ? 'Wallet history' : 'Deployer', kv(rows) + list, d?.source === 'TronScan' ? 'From TronScan' : '', mode === 'deployer' ? 'cx-wide' : '');
}

function holdersTable(r: ExplorerReport, rows: HolderRow[]): string {
  if (!rows.length) return '';
  return `<table class="cx-t"><thead><tr><th>#</th><th>Holder</th><th title="Explorer label (exchange, pool, locker…)">Label</th><th title="Share of total supply">Share</th></tr></thead><tbody>${rows
    .slice(0, 15)
    .map((h, i) => `<tr><td>${i + 1}</td><td>${addr(r.chainId, h.address)}${h.isContract ? ' <small class="cn-mut" title="This holder is a contract (pool, locker, multisig…)">contract</small>' : ''}</td><td class="cn-mut">${esc(h.label ?? '')}</td><td title="${h.amount !== undefined ? esc(h.amount.toLocaleString()) : ''} tokens">${h.pct !== undefined ? `<span class="cx-bar"><i style="width:${Math.min(100, h.pct).toFixed(1)}%"></i></span>${h.pct.toFixed(2)}%` : compact(h.amount)}</td></tr>`)
    .join('')}</tbody></table>`;
}

function tokenCard(r: ExplorerReport): string {
  const t = r.token;
  if (!t) return '';
  return card(
    'Token',
    kv([
      ['Name', t.name ? esc(t.name) : ''],
      ['Symbol', t.symbol ? esc(t.symbol) : ''],
      ['Standard', t.type ? esc(t.type) : ''],
      ['Decimals', t.decimals !== undefined ? String(t.decimals) : '', 'Token decimals (raw amounts are divided by 10^decimals).'],
      ['Total supply', t.totalSupply !== undefined ? `<span title="${esc(t.totalSupply.toLocaleString())}">${compact(t.totalSupply)}</span>` : '', 'Total tokens in existence (whole tokens).'],
      ['Holders', t.holders !== undefined ? `<b>${t.holders.toLocaleString()}</b>` : muted(r.chainId === 'solana' ? 'add a Solscan key for holder count' : 'not reported'), 'Wallets with a non-zero balance, as counted by the explorer.'],
      ['Price', t.priceUsd ? `$${t.priceUsd < 0.01 ? t.priceUsd.toPrecision(3) : t.priceUsd.toFixed(4)} <small class="cn-mut">explorer estimate</small>` : '', 'Price the explorer shows (from its own market source). An estimate, check a DEX.'],
      ['Data from', esc(t.source)],
    ]) + (r.holders.length ? `<h4 class="cx-h4">Top holders <small class="cn-mut">${r.chainId === 'solana' ? '(largest token accounts)' : ''}</small></h4>${holdersTable(r, r.holders)}` : ''),
  );
}

function transfersCard(r: ExplorerReport): string {
  if (!r.transfers.length) return '';
  return card(
    'Recent transfers',
    `<table class="cx-t"><thead><tr><th>When</th><th>From</th><th>To</th><th title="Whole tokens">Amount</th><th>Tx</th></tr></thead><tbody>${r.transfers
      .slice(0, 20)
      .map((x) => `<tr><td title="${esc(when(x.at))}">${ago(x.at)}</td><td>${addr(r.chainId, x.from)}</td><td>${addr(r.chainId, x.to)}</td><td title="${esc(x.amount?.toLocaleString() ?? '')}">${compact(x.amount)}</td><td>${link(pageUrl(r.chainId, 'tx', x.hash), '↗', x.hash)}</td></tr>`)
      .join('')}</tbody></table>`,
    'Latest token transfers from the explorer',
  );
}

function bytecodeCard(r: ExplorerReport): string {
  const b = r.bytecode;
  if (!b) return '';
  const found = b.selectors.filter((s) => s.found);
  const sev = (s: string) => `<span class="cn-sev ${s === 'high' ? 'cn-dn' : s === 'medium' ? 'cn-warn' : 'cn-mut'}">${esc(s)}</span>`;
  const row = (s: (typeof b.selectors)[number]) => `<tr class="${s.found ? 'cx-hit' : ''}"><td>${s.found ? '<b class="cn-dn">●</b>' : '<span class="cn-mut">○</span>'}</td><td><code>0x${esc(s.sel)}</code></td><td><code>${esc(s.sig)}</code></td><td>${esc(s.group)}</td><td>${sev(s.severity)}</td><td class="cn-mut">${esc(s.why)}</td></tr>`;
  const head = '<thead><tr><th></th><th title="First 4 bytes of keccak256(signature)">Selector</th><th>Function</th><th>Group</th><th>Risk</th><th>Why it matters</th></tr></thead>';
  const src = r.chainId === 'tron' ? 'TronScan method list' : 'runtime bytecode (eth_getCode)';
  return card(
    'Bytecode check',
    `<div class="cx-pills">${r.chainId !== 'tron' ? `<span class="cn-dot ${b.delegatecall ? 'bad' : 'ok'}" title="DELEGATECALL opcode: runs another contract's code in this contract's storage (normal for proxies)">DELEGATECALL ${b.delegatecall ? 'present' : 'absent'}</span><span class="cn-dot ${b.selfdestruct ? 'bad' : 'ok'}" title="SELFDESTRUCT opcode: contract may be able to delete itself">SELFDESTRUCT ${b.selfdestruct ? 'present' : 'absent'}</span>` : ''}<span class="cn-dot ${found.some((f) => f.severity === 'high') ? 'bad' : 'ok'}" title="Known risky function selectors found in the ${esc(src)}">${found.length} of ${b.selectors.length} risky selectors found</span></div>
${found.length ? `<table class="cx-t cx-sel">${head}<tbody>${found.map(row).join('')}</tbody></table>` : '<div class="cn-mut cn-pad">None of the known risky selectors appear.</div>'}
<details class="cx-det"><summary>Full selector table (${b.selectors.length})</summary><table class="cx-t cx-sel">${head}<tbody>${b.selectors.map(row).join('')}</tbody></table></details>
<div class="cn-mut cx-fine">Scans the ${esc(src)}${r.proxy?.implementation ? ' of the proxy and its implementation' : ''} for 4-byte selectors. A selector proves the function exists, not that it is reachable: owner-only functions die with a renounced owner.</div>`,
    'Works without verified source',
    'cx-wide',
  );
}

function codeCard(r: ExplorerReport): string {
  const c = r.code;
  if (!c) return '';
  const sevc = (s: string) => (s === 'high' ? 'cn-dn' : s === 'medium' ? 'cn-warn' : 'cn-mut');
  return card(
    'Source code scan',
    `<div class="cx-pills">${(['high', 'medium', 'low', 'info'] as const).map((k) => `<span class="cn-badge ${k === 'high' ? 'cn-danger' : k === 'medium' ? 'cn-caution' : 'cn-unknown'}" title="${k} severity findings">${c.counts[k]} ${k}</span>`).join('')}<small class="cn-mut" title="Library files (OpenZeppelin, Uniswap…) are skipped">${c.scannedFiles}/${c.files} files · ${c.lines.toLocaleString()} lines</small></div>
${c.findings.length ? `<table class="cx-t cx-find"><tbody>${c.findings
      .slice(0, 40)
      .map((f) => `<tr><td><span class="cn-sev ${sevc(f.severity)}">${esc(f.severity)}</span></td><td><b>${esc(f.title)}</b><small class="cn-mut"> ${esc(f.file.split('/').pop())}:${f.line}</small><br><small class="cn-mut">${esc(f.why)}</small><code class="cn-ex">${esc(f.excerpt)}</code></td></tr>`)
      .join('')}</tbody></table>` : '<div class="cn-pass">✔ No risky pattern found in the token’s own code.</div>'}`,
    `Verified source from ${esc(r.implSource?.verified ? `${r.contract?.source ?? '?'} + implementation (${r.implSource.source})` : (r.contract?.source ?? '?'))}`,
    'cx-wide',
  );
}

function solActivityCard(r: ExplorerReport): string {
  const s = r.solana;
  if (!s) return '';
  if (s.kind !== 'mint') {
    const head = kv([
      ['Account type', esc(s.exists ? s.kind : 'not found')],
      ['Balance', s.lamports !== undefined ? `${compact(s.lamports / 1e9, 4)} SOL` : '', 'Native SOL balance (lamports / 1e9).'],
      ['Owner program', s.program ? `<code>${esc(short(s.program))}</code>` : ''],
    ]);
    return card('Solana account', head + sigTable(r), '', 'cx-wide');
  }
  return s.sigs.length ? card('Recent activity', sigTable(r), 'Latest transactions touching the mint') : '';
}
function sigTable(r: ExplorerReport): string {
  const s = r.solana;
  if (!s?.sigs.length) return '';
  return `<table class="cx-t"><thead><tr><th>When</th><th>Signature</th><th>Status</th></tr></thead><tbody>${s.sigs
    .slice(0, 20)
    .map((x) => `<tr><td title="${esc(when(x.at))}">${ago(x.at)}</td><td>${addr('solana', x.sig, 'tx')}</td><td>${x.failed ? '<span class="cn-dn">failed</span>' : '<span class="cn-up">ok</span>'}</td></tr>`)
    .join('')}</tbody></table>`;
}

function btcCards(r: ExplorerReport): string {
  const b = r.btc;
  if (!b) return '';
  if (b.tx) {
    const t = b.tx;
    return card(
      'Transaction',
      kv([
        ['Status', t.confirmed ? `<span class="cn-up">✔ Confirmed</span> in block ${t.height?.toLocaleString() ?? '?'}` : '<span class="cn-warn">⏳ In mempool (unconfirmed)</span>'],
        ['Time', t.at ? `${esc(when(t.at))} <small class="cn-mut">${ago(t.at)} ago</small>` : ''],
        ['Total output', btc(t.totalOut), 'Sum of all outputs (includes change back to the sender).'],
        ['Fee', `${btc(t.fee)}${t.feeRate !== undefined ? ` · ${t.feeRate.toFixed(1)} sat/vB` : ''}`, 'Miner fee and fee rate (fee ÷ virtual size).'],
        ['Inputs / outputs', `${t.inputs} / ${t.outputs}`],
        ['Virtual size', t.vsize ? `${t.vsize.toLocaleString()} vB` : '', 'Weight ÷ 4: what the fee rate is computed on.'],
      ]),
      '',
      'cx-wide',
    );
  }
  const a = b.address;
  const stats = a
    ? `<div class="cn-stats">${[
        ['Balance', btc(a.balance), 'Confirmed balance: received minus spent.'],
        ['Pending', a.pending ? btc(a.pending) : '0', 'Net change from unconfirmed mempool transactions.'],
        ['Received', btc(a.received), 'Total ever received (confirmed).'],
        ['Sent', btc(a.sent), 'Total ever spent (confirmed).'],
        ['Transactions', a.txCount.toLocaleString(), 'Confirmed transactions touching this address.'],
        ['Unspent outputs', a.utxos.toLocaleString(), 'Number of UTXOs (coins) currently held.'],
      ]
        .map(([k, v, tip]) => `<div class="cn-stat" title="${esc(tip)}"><small>${k}</small><b>${v}</b></div>`)
        .join('')}</div>`
    : '';
  const rows = (txs: BtcTx[]) =>
    `<table class="cx-t"><thead><tr><th>When</th><th>Tx</th><th title="Net change of this address's balance">Change</th><th>Fee</th><th>Status</th></tr></thead><tbody>${txs
      .map((t) => `<tr><td title="${esc(when(t.at))}">${t.at ? ago(t.at) : '—'}</td><td>${addr('bitcoin', t.txid, 'tx')}</td><td class="${(t.delta ?? 0) >= 0 ? 'cn-up' : 'cn-dn'}">${t.delta !== undefined ? `${t.delta >= 0 ? '+' : ''}${t.delta.toFixed(8)}` : '—'}</td><td title="${t.feeRate !== undefined ? `${t.feeRate.toFixed(1)} sat/vB` : ''}">${(t.fee * 1e8).toLocaleString()} sat</td><td>${t.confirmed ? '<span class="cn-up">confirmed</span>' : '<span class="cn-warn">mempool</span>'}</td></tr>`)
      .join('')}</tbody></table>`;
  return card('Address', stats + (b.txs.length ? `<h4 class="cx-h4">Latest ${b.txs.length} transactions</h4>${rows(b.txs)}` : ''), `Esplora API (${esc(r.answered.find((x) => x.includes('.')) ?? 'mempool.space')})`, 'cx-wide');
}

function sourcesLine(r: ExplorerReport): string {
  const ok = r.answered.map((n) => `<span class="cn-dot ok" title="Answered">${esc(n)}</span>`).join(' ');
  const bad = Object.entries(r.errors)
    .map(([k, e]) => `<span class="cn-dot bad" title="${esc(e)}">${esc(k)}: ${esc(e.length > 60 ? e.slice(0, 60) + '…' : e)}</span>`)
    .join(' ');
  return `<div class="cn-srcline"><small class="cn-mut">Sources:</small> ${ok}${bad ? ` ${bad}` : ''} <small class="cn-mut">· ${esc(when(r.at))}</small></div>`;
}

function render(r: ExplorerReport, mode: Mode): string {
  const parts =
    mode === 'deployer'
      ? [headCard(r, mode), flagsCard({ ...r, flags: r.flags.filter((f) => /deploy|wallet|new/i.test(f.text)) }), deployerCard(r, mode)]
      : r.chainId === 'bitcoin'
        ? [headCard(r, mode), btcCards(r)]
        : [headCard(r, mode), flagsCard(r), contractCard(r), ownerCard(r), deployerCard(r, mode), tokenCard(r), transfersCard(r), solActivityCard(r), bytecodeCard(r), codeCard(r)];
  return `${parts[0]}<div class="cx-grid">${parts.slice(1).join('')}</div>${sourcesLine(r)}`;
}

// ── Window ─────────────────────────────────────────────────────────────────

const pending: Partial<Record<Mode, { input: string; chainId?: string }>> = {};
const KEYROWS: Array<[CoinKeyName, string, string]> = [
  ['etherscanKey', 'Etherscan', 'free key from etherscan.io/apis: one key for Ethereum, BscScan, BaseScan, Arbiscan, PolygonScan…'],
  ['solscanKey', 'Solscan', 'optional Solscan Pro key: holder count + creator on Solana'],
];

function chainOptions(sel: string): string {
  const opts: Array<[string, string]> = [['auto', 'Auto-detect'], ...EVM_CHAINS.map((c) => [c, chainOf(c).label] as [string, string]), ['solana', 'Solana'], ['tron', 'Tron'], ['bitcoin', 'Bitcoin']];
  return opts.map(([v, t]) => `<option value="${esc(v)}"${v === sel ? ' selected' : ''}>${esc(t)}</option>`).join('');
}

function build(mode: Mode, body: HTMLElement): () => void {
  const ph = mode === 'btc' ? 'Bitcoin address (bc1…, 1…, 3…) or transaction id' : mode === 'deployer' ? 'Contract or wallet address: who deployed it, what else they deployed' : 'Contract, token, wallet address or explorer link (EVM 0x…, Solana, Tron T…, Bitcoin)';
  const intro =
    mode === 'btc'
      ? 'Balance, history and fees from mempool.space (blockstream.info as backup). Keyless.'
      : mode === 'deployer'
        ? 'Finds the creator of a contract and lists the contracts that wallet deployed: many launches from one fresh wallet is a serial-rug hint.'
        : 'Verified source, proxy, owner, deployer, holders, transfers and a bytecode selector check, from Etherscan, Blockscout, Sourcify, public RPC, Solana RPC and TronScan.';
  body.innerHTML = `<div class="cn-root cx-root">
<div class="cn-bar"><input type="search" class="cx-in" placeholder="${esc(ph)}" spellcheck="false" autocomplete="off">${mode === 'btc' ? '' : `<select class="cx-chain" title="Chain (Auto-detect probes bytecode on the main EVM chains and picks where the token trades)">${chainOptions('auto')}</select>`}<button class="cn-go" data-act="go">${mode === 'btc' ? 'Look up' : mode === 'deployer' ? 'Check' : 'Scan'}</button>${mode === 'btc' ? '' : '<button class="cn-mini" data-act="keys" title="Optional API keys">🔑 Keys</button>'}</div>
<div class="cx-keys" hidden></div>
<div class="cn-status cx-status"><span class="cn-mut">${esc(intro)}</span></div>
<div class="cx-out"></div>
<div class="cn-note">⚠ Heuristic screening from public explorer data, not financial advice and not an audit. Nothing here trades or connects a wallet.</div>
</div>`;
  const $ = <T extends HTMLElement>(s: string) => body.querySelector<T>(s);
  const inp = $<HTMLInputElement>('.cx-in')!;
  const chainSel = $<HTMLSelectElement>('.cx-chain');
  const out = $<HTMLElement>('.cx-out')!;
  const status = $<HTMLElement>('.cx-status')!;
  const keysBox = $<HTMLElement>('.cx-keys')!;
  let seq = 0;
  let last: ExplorerReport | undefined;
  let alive = true;

  const renderKeys = () => {
    keysBox.innerHTML = `<div class="cn-set"><small class="cn-mut">Optional. Without keys, Blockscout / Sourcify / public RPC cover Ethereum, Base, Arbitrum, Polygon, Optimism, Scroll and more; BSC, Avalanche, Linea, Blast… need the free Etherscan key for source and deployer. Desktop: stored in the OS-keychain vault; browser: this browser only.</small>${KEYROWS.map(([n, label, help]) => `<div class="cn-row"><b style="min-width:70px">${label}</b><input type="password" data-key="${n}" placeholder="${coinKey(n) ? '•••••••• saved: type to replace' : esc(help)}" autocomplete="off" spellcheck="false"><button class="cn-go" data-ksave="${n}">Save</button>${coinKey(n) ? `<button class="cn-mini" data-kforget="${n}">Forget</button>` : ''}</div>`).join('')}</div>`;
  };

  const run = async () => {
    const q = inp.value.trim();
    if (!q) return;
    const my = ++seq;
    status.innerHTML = `<i class="cn-spin"></i> ${mode === 'btc' ? 'Looking up…' : 'Scanning explorers, RPC and bytecode… (10–20 s on first scan)'}`;
    out.innerHTML = '';
    try {
      await loadCoinKeys();
      const opt = { chainId: chainSel?.value, etherscanKey: coinKey('etherscanKey'), solscanKey: coinKey('solscanKey') };
      const rep = mode === 'btc' ? await btcLookup(q) : mode === 'deployer' ? await deployerCheck(q, opt) : await scanExplorer(q, opt);
      if (!alive || my !== seq) return;
      last = rep;
      status.innerHTML = rep.answered.length ? `<span class="cn-mut">Done in ${((Date.now() - rep.at) / 1000).toFixed(1)} s · ${rep.answered.length} source${rep.answered.length > 1 ? 's' : ''} answered${Object.keys(rep.errors).length ? ` · ${Object.keys(rep.errors).length} failed (see Sources)` : ''}</span>` : `<span class="cn-dn">No source answered.</span> <span class="cn-mut">${esc(Object.values(rep.errors)[0] ?? '')}</span>`;
      out.innerHTML = render(rep, mode);
    } catch (e) {
      if (my === seq) status.innerHTML = `<span class="cn-dn">Failed: ${esc(e instanceof Error ? e.message : String(e))}</span>`;
    }
  };

  const prefill = (p: { input: string; chainId?: string }) => {
    inp.value = p.input;
    if (chainSel && p.chainId) chainSel.value = [...chainSel.options].some((o) => o.value === p.chainId) ? p.chainId : 'auto';
    void run();
  };

  const goto = (m: Mode, input: string, chainId?: string) => {
    if (m === mode) return prefill({ input, chainId });
    pending[m] = { input, chainId };
    document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: KEYS[m] } }));
    document.dispatchEvent(new CustomEvent('trademax:explorer-prefill', { detail: { mode: m, input, chainId } }));
  };

  const onClick = async (e: Event) => {
    const t = e.target as HTMLElement;
    const b = t.closest<HTMLElement>('[data-act],[data-copy],[data-scan],[data-rescan],[data-open],[data-goto],[data-ksave],[data-kforget]');
    if (!b) return;
    if (b.dataset.act === 'go') return void run();
    if (b.dataset.act === 'keys') {
      keysBox.hidden = !keysBox.hidden;
      if (!keysBox.hidden) {
        await loadCoinKeys();
        renderKeys();
      }
      return;
    }
    if (b.dataset.copy) {
      void navigator.clipboard?.writeText(b.dataset.copy).then(() => {
        b.textContent = '✓';
        setTimeout(() => (b.textContent = '⧉'), 900);
      });
      return;
    }
    if (b.dataset.scan) return goto('scan', b.dataset.scan, last?.chainId);
    if (b.dataset.rescan && last) return prefill({ input: last.address, chainId: b.dataset.rescan });
    if (b.dataset.open && last) {
      document.dispatchEvent(new CustomEvent('trademax:coin-open', { detail: { chainId: last.chainId, address: last.address } }));
      return;
    }
    if (b.dataset.goto && last) {
      const m = b.dataset.goto as Mode;
      return goto(m, last.address, last.chainId);
    }
    const n = (b.dataset.ksave ?? b.dataset.kforget) as CoinKeyName | undefined;
    if (n) {
      const field = keysBox.querySelector<HTMLInputElement>(`input[data-key="${n}"]`);
      if (b.dataset.ksave) {
        if (!field?.value.trim()) return;
        await setCoinKey(n, field.value);
      } else await setCoinKey(n, '');
      renderKeys();
    }
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && e.target === inp) void run();
  };
  const onPrefill = (e: Event) => {
    const d = (e as CustomEvent<{ mode: Mode; input: string; chainId?: string }>).detail;
    if (d?.mode === mode) {
      delete pending[mode];
      prefill(d);
    }
  };
  body.addEventListener('click', onClick);
  body.addEventListener('keydown', onKey);
  document.addEventListener('trademax:explorer-prefill', onPrefill);
  const p = pending[mode];
  if (p) {
    delete pending[mode];
    prefill(p);
  } else setTimeout(() => inp.focus(), 0);
  return () => {
    alive = false;
    body.removeEventListener('click', onClick);
    body.removeEventListener('keydown', onKey);
    document.removeEventListener('trademax:explorer-prefill', onPrefill);
  };
}

// ── Styles + mount ─────────────────────────────────────────────────────────

const CSS = `
.cx-root{overflow:hidden}
.cx-out{display:flex;flex-direction:column;gap:6px;flex:1 1 auto;min-height:0;overflow:auto;padding-right:2px}
.cx-out>*{flex:none}
.cx-keys .cn-set{padding:6px 8px;border-radius:10px;background:rgba(255,255,255,.035);border:1px solid rgba(255,255,255,.08)}
.cx-keys input{background:rgba(0,0,0,.25);color:inherit;border:1px solid rgba(255,255,255,.12);border-radius:7px;padding:4px 7px;font:inherit;flex:1;min-width:200px}
.cx-head{display:flex;gap:10px;align-items:flex-start;flex-wrap:wrap;padding:10px;border-radius:12px;background:linear-gradient(150deg,rgba(38,166,154,.10),rgba(66,165,245,.06) 60%,rgba(255,255,255,.02));border:1px solid rgba(255,255,255,.09);backdrop-filter:blur(12px);box-shadow:0 6px 24px rgba(0,0,0,.25)}
.cx-title{flex:1;min-width:240px;display:flex;flex-direction:column;align-items:flex-start;gap:4px}.cx-title .cn-links{align-self:stretch}.cx-title>b{font-size:15px}
.cx-title .cn-links{padding:2px 0}
.cx-verdict{display:flex;flex-direction:column;align-items:flex-end;gap:6px}.cx-acts{display:flex;gap:4px;flex-wrap:wrap;justify-content:flex-end}
.cx-also{display:flex;gap:4px;align-items:center;flex-wrap:wrap}
.cx-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:6px}
.cx-card{padding:8px 10px;gap:4px;backdrop-filter:blur(10px)}.cx-wide{grid-column:1/-1}
.cx-kv{width:100%;border-collapse:collapse}.cx-kv td{padding:3px 4px;border-bottom:1px solid rgba(255,255,255,.05);vertical-align:top}.cx-kv td:first-child{opacity:.65;width:38%;white-space:nowrap}
.cx-q{font-style:normal;font-size:9px;opacity:.6;border:1px solid rgba(255,255,255,.3);border-radius:50%;padding:0 3px;cursor:help}
.cx-addr{display:inline-flex;gap:3px;align-items:center}.cx-addr code{font-size:11px}
.cx-copy{background:none;border:0;color:inherit;opacity:.5;cursor:pointer;padding:0 2px;font-size:11px}.cx-copy:hover{opacity:1}
.cx-flags{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:3px}
.cx-flags li{display:flex;gap:8px;align-items:flex-start;padding:5px 8px;border-radius:8px;border:1px solid transparent}
.cx-flags li i{font-style:normal;font-weight:700;width:14px;text-align:center}.cx-flags li span{display:flex;flex-direction:column}.cx-flags small{opacity:.75}
.cx-f-high{background:rgba(239,83,80,.10);border-color:rgba(239,83,80,.3)!important}.cx-f-high i{color:#ef5350}
.cx-f-med{background:rgba(255,179,0,.08);border-color:rgba(255,179,0,.25)!important}.cx-f-med i{color:#ffb300}
.cx-f-low{background:rgba(255,255,255,.03)}.cx-f-info{background:rgba(66,165,245,.07)}.cx-f-info i{color:#90caf9}
.cx-f-ok{background:rgba(38,166,154,.08);border-color:rgba(38,166,154,.22)!important}.cx-f-ok i{color:#26a69a}
.cx-t{width:100%;border-collapse:collapse;font-size:11.5px}.cx-t th{text-align:left;font-weight:600;opacity:.7;padding:3px 5px;border-bottom:1px solid rgba(255,255,255,.1)}
.cx-t td{padding:3px 5px;border-bottom:1px solid rgba(255,255,255,.045);vertical-align:top}
.cx-sel tr.cx-hit{background:rgba(239,83,80,.06)}
.cx-bar{display:inline-block;width:44px;height:4px;border-radius:2px;background:rgba(255,255,255,.08);margin-right:5px;vertical-align:middle}.cx-bar i{display:block;height:4px;border-radius:2px;background:#42a5f5}
.cx-pills{display:flex;gap:5px;flex-wrap:wrap;align-items:center;margin:2px 0 6px}
.cx-det{margin-top:6px}.cx-det summary{cursor:pointer;opacity:.8}
.cx-fine{font-size:10.5px;margin-top:4px}
.cx-h4{margin:8px 0 3px;font-size:12px}
`;

const RIBBON = `<div class="rrow">
<button class="rbig" data-cx="scan" title="Explorer scan: verified source, proxy, owner, deployer, holders, transfers and bytecode selectors (Etherscan V2, Blockscout, Sourcify, Solana RPC, TronScan)"><span>🔎</span>Explorer scan</button>
<button class="rbig" data-cx="deployer" title="Deployer check: who created a contract, how old the wallet is and what else it deployed (serial-rug hint)"><span>🧬</span>Deployer check</button>
<button class="rbig" data-cx="btc" title="BTC lookup: Bitcoin address balance and history or a transaction (mempool.space)"><span>₿</span>BTC lookup</button>
</div><div class="rcap">Explorers</div>`;

export function mountCoinExplorer(): void {
  const st = document.createElement('style');
  st.textContent = CSS;
  document.head.append(st);
  const reg = (key: string, title: string, b: (body: HTMLElement) => () => void) => document.dispatchEvent(new CustomEvent('trademax:mini-register', { detail: { key, title, build: b } }));
  reg(KEYS.scan, '🔎 Explorer scan — verified source, proxy, owner, deployer, holders, bytecode', (b) => build('scan', b));
  reg(KEYS.deployer, '🧬 Deployer check — who launched it and what else they launched', (b) => build('deployer', b));
  reg(KEYS.btc, '₿ BTC lookup — Bitcoin address / transaction (mempool.space)', (b) => build('btc', b));
  const pane = document.querySelector<HTMLElement>('[data-rpane="coin"]');
  if (!pane) return;
  const ensure = () => {
    if (pane.querySelector('[data-cx-group]')) return;
    const grp = document.createElement('div');
    grp.className = 'rgroup';
    grp.dataset.cxGroup = '1';
    grp.innerHTML = RIBBON;
    grp.addEventListener('click', (e) => {
      const m = (e.target as HTMLElement).closest<HTMLElement>('[data-cx]')?.dataset.cx as Mode | undefined;
      if (m) document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: KEYS[m] } }));
    });
    pane.append(grp);
  };
  ensure();
  new MutationObserver(ensure).observe(pane, { childList: true });
}

/** Test hook: render a report to HTML without a window. */
export const renderExplorerReport = (r: ExplorerReport, mode: Mode = 'scan'): string => render(r, mode);
