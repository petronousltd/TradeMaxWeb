/**
 * Coin tab → "Forensics" ribbon group: Scam autopsy (how a token traps buyers, for a victim/investigator report) and
 * Recover funds (legitimate ways to get back YOUR OWN stuck funds). Logic lives in src/coin/scamAutopsy.ts and
 * src/coin/fundRecovery.ts; this file only renders and hands prepared, UNSIGNED transactions to the wallet layer.
 *
 * READ-ONLY: the autopsy never touches a wallet; the recovery tool only PREPARES an unsigned transaction that the user
 * approves in their own wallet. Nothing here signs, sends, moves, drains, hides or deletes anything.
 */
import { chainOf } from '../coin/chains';
import { coinKey, loadCoinKeys, setCoinKey, type CoinKeyName } from '../coin/keys';
import { EVM_CHAINS, pageUrl, siteOf } from '../coin/explorers';
import { autopsy, autopsyCsv, autopsyShareText, type AutopsyReport, type Level, type Mechanism, type MoneyMove } from '../coin/scamAutopsy';
import { planRecovery, recoverCallText, recoverEventDetail, type RecoveryPath, type RecoveryPlan } from '../coin/fundRecovery';

type Mode = 'autopsy' | 'recover';
const KEYS: Record<Mode, string> = { autopsy: 'coin-autopsy', recover: 'coin-recover-ui' };
const BANNER = 'Read-only forensic analysis. Never moves funds; only helps recover assets you legitimately control.';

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
const usd = (n: number | undefined) => (n === undefined ? '—' : `$${Math.round(n).toLocaleString()}`);
const muted = (s = '—') => `<span class="cn-mut">${s}</span>`;
function addr(chainId: string, a: string | undefined, kind: 'address' | 'token' | 'tx' | 'code' = 'address', label?: string): string {
  if (!a) return muted();
  return `<span class="cx-addr">${link(pageUrl(chainId, kind, a), `<code title="${esc(a)}">${esc(label ?? short(a))}</code>`, `Open on ${siteOf(chainId)?.name ?? 'the explorer'}`)}<button class="cx-copy" data-copy="${esc(a)}" title="Copy">⧉</button></span>`;
}
const card = (title: string, body: string, sub = '', cls = '') => `<section class="cn-card cf-card ${cls}"><div class="cn-card-h"><b>${esc(title)}</b>${sub ? `<small>${esc(sub)}</small>` : ''}</div>${body}</section>`;
const LEVEL: Record<Level, [string, string]> = { high: ['cf-high', '✖'], medium: ['cf-med', '▲'], low: ['cf-low', '•'], info: ['cf-info', 'i'] };
const kv = (rows: Array<[string, string, string?]>) =>
  `<table class="cx-kv">${rows
    .filter(([, v]) => v !== '')
    .map(([k, v, tip]) => `<tr><td${tip ? ` title="${esc(tip)}"` : ''}>${esc(k)}${tip ? ' <i class="cx-q">?</i>' : ''}</td><td>${v}</td></tr>`)
    .join('')}</table>`;
const chainOptions = (sel: string) => {
  const opts: Array<[string, string]> = [['auto', 'Auto-detect'], ...EVM_CHAINS.map((c) => [c, chainOf(c).label] as [string, string]), ['solana', 'Solana'], ['tron', 'Tron']];
  return opts.map(([v, t]) => `<option value="${esc(v)}"${v === sel ? ' selected' : ''}>${esc(t)}</option>`).join('');
};

// ── Autopsy render ───────────────────────────────────────────────────────────

function mechList(ms: Mechanism[]): string {
  if (!ms.length) return '<div class="cn-pass">✔ No trap mechanism found in public data.</div>';
  return `<ul class="cf-mech">${ms
    .map((m) => `<li class="${LEVEL[m.level][0]}"><i>${LEVEL[m.level][1]}</i><span><b>${esc(m.title)}</b><small>${esc(m.detail)}</small><small class="cn-mut">Source: ${esc(m.source)}</small></span></li>`)
    .join('')}</ul>`;
}

function moneyTable(chainId: string, moves: MoneyMove[]): string {
  if (!moves.length) return '';
  const rows = moves
    .map((m) => `<tr class="${m.kind === 'mixer' ? 'cf-hit' : ''}"><td title="${esc(when(m.at))}">${m.at ? ago(m.at) : '—'}</td><td>${addr(chainId, m.to)}</td><td>${m.label ? `<span class="${m.kind === 'mixer' ? 'cn-dn' : m.kind === 'cex' ? 'cn-warn' : 'cn-mut'}">${esc(m.label)}</span>` : muted(m.kind)}</td><td>${link(pageUrl(chainId, 'tx', m.hash), '↗', m.hash)}</td></tr>`)
    .join('');
  return card(
    'Where the money went',
    `<table class="cx-t"><thead><tr><th>When</th><th>Destination</th><th>Label</th><th>Tx</th></tr></thead><tbody>${rows}</tbody></table>`,
    'Observational trace of owner / deployer outflows from public explorer data — not proof of wrongdoing',
    'cf-wide',
  );
}

function renderAutopsy(a: AutopsyReport): string {
  const t = a.report.token;
  const title = t?.symbol ? `${esc(t.name ?? t.symbol)} <span class="cn-mut">${esc(t.symbol)}</span>` : a.report.contract?.name ? esc(a.report.contract.name) : 'Contract';
  const v = a.verdict;
  const badge = `<span class="cn-badge cn-big ${v.level === 'high' ? 'cn-danger' : v.level === 'medium' ? 'cn-caution' : 'cn-safe'}" title="Heuristic verdict from the mechanisms below, not a certainty.">${esc(v.headline)}</span>`;
  const links = a.links.map((l) => link(l.url, `${esc(l.label)} ↗`)).join('');
  const head = `<div class="cx-head">
<div class="cx-title"><b>${title}</b> <span class="cn-chain">${esc(chainOf(a.chainId).label)}</span> ${addr(a.chainId, a.address, t ? 'token' : 'address', a.address)}
<div class="cn-links">${links}</div></div>
<div class="cx-verdict">${badge}<div class="cx-acts"><button class="cn-mini" data-act="copy-report" title="Copy the full plain-text report (for an exchange or law enforcement)">⧉ Copy report</button><button class="cn-mini" data-act="copy-csv" title="Copy the facts as CSV (for a spreadsheet / case file)">⤓ CSV</button></div></div></div>`;

  const hp = card(
    a.honeypot.detected ? '🍯 Honeypot detected' : 'Honeypot check',
    `<div class="${a.honeypot.detected ? 'cf-high cf-box' : 'cn-pass'}"><b>${esc(a.honeypot.how)}</b><small>${esc(a.honeypot.evidence)}</small></div>`,
  );
  const mech = card('How it traps buyers', mechList(a.mechanisms), 'Plain-language owner powers and code patterns, worst first', 'cf-wide');
  const tr = a.trapped;
  const trapped = card(
    'Trapped value',
    `<div class="cn-stats">${[
      ['Liquidity', usd(tr.liquidityUsd), 'Current pool liquidity from DexScreener.'],
      ['Holders', tr.holders !== undefined ? tr.holders.toLocaleString() : '—', 'Holder count from the security providers.'],
      ['24h buys / sells', `${tr.buys24h ?? '?'} / ${tr.sells24h ?? '?'}`, 'DexScreener 24h trade counts.'],
      ['Est. buyer $ stuck', usd(tr.estBuyerUsdStuck), 'ESTIMATE only — see note.'],
    ]
      .map(([k, val, tip]) => `<div class="cn-stat" title="${esc(tip)}"><small>${esc(k)}</small><b>${val}</b></div>`)
      .join('')}</div><div class="cn-mut cf-fine">${esc(tr.basis)}</div>`,
    'Estimates from DexScreener — not a total of all losses',
  );
  const dp = a.deployer;
  const deployer = dp
    ? card(
        'Deployer fingerprint',
        kv([
          ['Deployer', addr(a.chainId, dp.address), 'The wallet that created the contract.'],
          ['Creation tx', dp.creationTx ? addr(a.chainId, dp.creationTx, 'tx') : '', 'The deployment transaction.'],
          ['Created', dp.creationAt ? `${ago(dp.creationAt)} ago <small class="cn-mut">${esc(when(dp.creationAt))}</small>` : ''],
          ['Wallet age at launch', dp.walletAgeDaysAtLaunch !== undefined ? `${dp.walletAgeDaysAtLaunch.toFixed(1)} days` : '', 'Under 1 day = a fresh wallet, common for rugs (not proof).'],
          ['Serial deployer', dp.serial ? '<span class="cn-dn">✖ yes</span>' : '<span class="cn-up">no</span>', 'Many deployments from one wallet is a launch-and-rug fingerprint.'],
        ]) +
          (dp.otherTokens.length
            ? `<h4 class="cx-h4">Other tokens from this wallet</h4><table class="cx-t"><tbody>${dp.otherTokens
                .map((o) => `<tr><td>${addr(a.chainId, o.address)}</td><td>${o.checked ? (o.looksHoneypot ? '<span class="cn-dn">also looks like a honeypot</span>' : '<span class="cn-mut">checked, no flag</span>') : muted('not checked')}</td></tr>`)
                .join('')}</tbody></table>`
            : ''),
        esc(dp.note),
        'cf-wide',
      )
    : '';
  const money = moneyTable(a.chainId, a.moneyTrail);
  const srcLine = `<div class="cn-srcline"><small class="cn-mut">Sources: ${esc(a.report.answered.join(', ') || '—')}${a.scan?.answered.length ? `, ${esc(a.scan.answered.join(', '))}` : ''}${Object.keys(a.errors).length ? ` · ${Object.keys(a.errors).length} failed` : ''} · ${esc(when(a.at))}</small></div>`;
  return `${head}<div class="cx-grid">${hp}${mech}${trapped}${deployer}${money}</div>${srcLine}`;
}

// ── Recovery render ────────────────────────────────────────────────────────

function pathCard(chainId: string, p: RecoveryPath, i: number): string {
  const conf = p.confidence === 'high' ? 'cn-safe' : p.confidence === 'medium' ? 'cn-caution' : 'cn-unknown';
  return `<section class="cn-card cf-card cf-path">
    <div class="cn-card-h"><b>${esc(p.label)}</b><span class="cn-badge ${conf}" title="How confident we are this is a legitimate, callable path for you">${esc(p.access)} · ${esc(p.confidence)}</span></div>
    <div class="cn-mut cf-why">${esc(p.why)}</div>
    ${kv([
      ['Call', `<code>${esc(p.call)}</code>`, 'The exact function and arguments.'],
      ['To', addr(chainId, p.tx.to, 'code')],
      ['Calldata', `<code class="cf-data" title="${esc(p.tx.data)}">${esc(short(p.tx.data))}</code>`, 'ABI-encoded calldata.'],
      ['Value', '0 (no native coin is sent)'],
    ])}
    <div class="cf-acts"><button class="cn-go" data-prep="${i}" title="Hand this UNSIGNED transaction to the wallet layer — you approve it in your own wallet">Prepare in wallet</button><button class="cn-mini" data-callcopy="${i}" title="Copy the exact call to sign in your own wallet / Etherscan Write Contract">⧉ Copy exact call</button></div>
  </section>`;
}

function renderRecovery(plan: RecoveryPlan): string {
  const ownerBadge = plan.isOwner
    ? '<span class="cn-badge cn-safe" title="owner() on the contract returns your wallet">✔ You are the contract owner</span>'
    : `<span class="cn-badge cn-unknown" title="owner() does not return your wallet">Not the contract owner</span>`;
  const head = `<div class="cx-head">
<div class="cx-title"><b>Recovery plan</b> <span class="cn-chain">${esc(chainOf(plan.chainId).label)}</span> ${addr(plan.chainId, plan.contract, 'code')}
<div class="cn-mut" style="font-size:11px">Your wallet: ${addr(plan.chainId, plan.wallet)}</div></div>
<div class="cx-verdict">${ownerBadge}</div></div>`;
  const concl = card('What you can do', `<div class="cf-box ${plan.paths.length ? 'cf-ok' : 'cf-info'}">${esc(plan.conclusion)}</div>`, '', 'cf-wide');
  const bal = card(
    'Balances',
    kv([
      ['Your token balance', plan.walletTokenBalance !== undefined ? `<b>${esc(plan.walletTokenBalance.toString())}</b> <small class="cn-mut">raw units</small>` : muted('not an ERC-20 / unreadable'), 'balanceOf(your wallet) on this contract (raw, before decimals).'],
      ['Contract native balance', plan.contractNativeBalance !== undefined ? `${compact(Number(plan.contractNativeBalance) / 1e18, 4)} native` : muted('unreadable'), 'Native coin held inside the contract (what a withdraw would move).'],
    ]),
  );
  const paths = plan.paths.length ? `<div class="cf-paths">${plan.paths.map((p, i) => pathCard(plan.chainId, p, i)).join('')}</div>` : '';
  const ownerOnly = plan.ownerOnlySeen.length && !plan.isOwner
    ? card('Owner-only functions (you cannot use these)', `<div class="cn-mut">This contract has <code>${plan.ownerOnlySeen.map(esc).join('</code>, <code>')}</code>, but they are gated to the owner, which is not your wallet. TradeMax will not attempt to drain a contract you do not control.</div>`)
    : '';
  const options = plan.options.length
    ? card('Realistic legitimate options', `<ul class="cf-opts">${plan.options.map((o) => `<li>${esc(o)}</li>`).join('')}</ul>`, '', 'cf-wide')
    : '';
  return `${head}<div class="cx-grid">${concl}${bal}${ownerOnly}${options}</div>${paths}`;
}

// ── Build windows ────────────────────────────────────────────────────────────

const KEYROWS: Array<[CoinKeyName, string, string]> = [
  ['etherscanKey', 'Etherscan', 'free key from etherscan.io/apis: source, deployer and outflow trace on BSC, Avalanche, Linea…'],
  ['solscanKey', 'Solscan', 'optional: holder count + creator on Solana'],
];

/** Token handed over by 'trademax:coin-autopsy' before the window was built (run on build). */
let wantAutopsy: { chainId: string; address: string } | undefined;
const autopsyRunners = new Set<(t: { chainId: string; address: string }) => void>();

function buildAutopsy(body: HTMLElement): () => void {
  body.innerHTML = `<div class="cn-root cx-root cf-root">
<div class="cn-bar"><input type="search" class="cx-in" placeholder="Token or contract address, or explorer link (EVM 0x…, Solana, Tron T…)" spellcheck="false" autocomplete="off"><select class="cx-chain" title="Chain (Auto-detect probes bytecode on the main EVM chains)">${chainOptions('auto')}</select><button class="cn-go" data-act="go">Autopsy</button><button class="cn-mini" data-act="keys" title="Optional API keys">🔑 Keys</button></div>
<div class="cf-banner">🛡 ${esc(BANNER)}</div>
<div class="cx-keys" hidden></div>
<div class="cn-status cx-status"><span class="cn-mut">A forensic report of how a token works and how it traps buyers: verified source / bytecode, the honeypot mechanism, trapped value, the deployer and a read-only money trail. Keyless where possible.</span></div>
<div class="cx-out cf-out"></div>
<div class="cn-note">⚠ Heuristic screening from public data, not an audit and not financial advice. Nothing here moves funds or hides any trace.</div>
</div>`;
  const $ = <T extends HTMLElement>(s: string) => body.querySelector<T>(s);
  const inp = $<HTMLInputElement>('.cx-in')!;
  const chainSel = $<HTMLSelectElement>('.cx-chain')!;
  const out = $<HTMLElement>('.cf-out')!;
  const status = $<HTMLElement>('.cx-status')!;
  const keysBox = $<HTMLElement>('.cx-keys')!;
  let seq = 0;
  let alive = true;
  let last: AutopsyReport | undefined;

  const renderKeys = () => {
    keysBox.innerHTML = `<div class="cn-set"><small class="cn-mut">Optional. Keyless Blockscout / Sourcify / public RPC / DexScreener cover most chains; the Etherscan key adds source and the outflow trace on chains without Blockscout.</small>${KEYROWS.map(([n, label, help]) => `<div class="cn-row"><b style="min-width:70px">${label}</b><input type="password" data-key="${n}" placeholder="${coinKey(n) ? '•••••••• saved: type to replace' : esc(help)}" autocomplete="off" spellcheck="false"><button class="cn-go" data-ksave="${n}">Save</button>${coinKey(n) ? `<button class="cn-mini" data-kforget="${n}">Forget</button>` : ''}</div>`).join('')}</div>`;
  };

  const run = async () => {
    const q = inp.value.trim();
    if (!q) return;
    const my = ++seq;
    status.innerHTML = '<i class="cn-spin"></i> Running the autopsy: explorer, security providers, DexScreener and deployer history… (10–25 s)';
    out.innerHTML = '';
    try {
      await loadCoinKeys();
      const a = await autopsy(q, { chainId: chainSel.value, etherscanKey: coinKey('etherscanKey'), solscanKey: coinKey('solscanKey') });
      if (!alive || my !== seq) return;
      last = a;
      status.innerHTML = `<span class="cn-mut">Done in ${((Date.now() - a.at + 1) / 1000).toFixed(1)} s · ${esc(a.verdict.headline)}</span>`;
      out.innerHTML = renderAutopsy(a);
    } catch (e) {
      if (my === seq) status.innerHTML = `<span class="cn-dn">Failed: ${esc(e instanceof Error ? e.message : String(e))}</span>`;
    }
  };

  const runFor = (t: { chainId: string; address: string }) => {
    inp.value = t.address;
    chainSel.value = [...chainSel.options].some((o) => o.value === t.chainId) ? t.chainId : 'auto';
    void run();
  };
  autopsyRunners.add(runFor);
  if (wantAutopsy) {
    const t = wantAutopsy;
    wantAutopsy = undefined;
    runFor(t);
  }

  const copy = (text: string, b: HTMLElement) => void navigator.clipboard?.writeText(text).then(() => {
    const old = b.textContent;
    b.textContent = '✓ copied';
    setTimeout(() => (b.textContent = old), 1200);
  });

  const onClick = async (e: Event) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-act],[data-copy],[data-ksave],[data-kforget]');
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
    if (b.dataset.act === 'copy-report' && last) return copy(autopsyShareText(last), b);
    if (b.dataset.act === 'copy-csv' && last) return copy(autopsyCsv(last), b);
    if (b.dataset.copy) return copy(b.dataset.copy, b);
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
  body.addEventListener('click', onClick);
  body.addEventListener('keydown', onKey);
  setTimeout(() => inp.focus(), 0);
  return () => {
    autopsyRunners.delete(runFor);
    alive = false;
    body.removeEventListener('click', onClick);
    body.removeEventListener('keydown', onKey);
  };
}

function buildRecover(body: HTMLElement): () => void {
  body.innerHTML = `<div class="cn-root cx-root cf-root">
<div class="cf-form">
  <input type="search" class="cf-contract" placeholder="Stuck contract / token address (0x…)" spellcheck="false" autocomplete="off">
  <input type="search" class="cf-wallet" placeholder="Your wallet address (0x…)" spellcheck="false" autocomplete="off">
  <input type="search" class="cf-token" placeholder="Optional: a token stuck inside the contract (for rescueTokens)" spellcheck="false" autocomplete="off">
  <div class="cn-bar"><select class="cx-chain" title="Chain">${chainOptions('auto')}</select><button class="cn-go" data-act="go">Find recovery paths</button><button class="cn-mini" data-act="keys" title="Optional Etherscan key">🔑 Keys</button></div>
</div>
<div class="cf-banner">🛡 ${esc(BANNER)}</div>
<div class="cx-keys" hidden></div>
<div class="cn-status cx-status"><span class="cn-mut">Enter the stuck contract and your own wallet. TradeMax reads the contract and, where a legitimate path exists (you own the contract, or a public claim/withdraw you qualify for), prepares an UNSIGNED transaction you approve in your own wallet. It never signs and never offers an exploit.</span></div>
<div class="cx-out cf-out"></div>
<div class="cn-note">⚠ TradeMax never signs, never sends and never holds your keys. It will not try to drain a contract you do not control. Not financial or legal advice.</div>
</div>`;
  const $ = <T extends HTMLElement>(s: string) => body.querySelector<T>(s);
  const cIn = $<HTMLInputElement>('.cf-contract')!;
  const wIn = $<HTMLInputElement>('.cf-wallet')!;
  const tIn = $<HTMLInputElement>('.cf-token')!;
  const chainSel = $<HTMLSelectElement>('.cx-chain')!;
  const out = $<HTMLElement>('.cf-out')!;
  const status = $<HTMLElement>('.cx-status')!;
  const keysBox = $<HTMLElement>('.cx-keys')!;
  let seq = 0;
  let alive = true;
  let last: RecoveryPlan | undefined;

  const renderKeys = () => {
    keysBox.innerHTML = `<div class="cn-set"><small class="cn-mut">Optional Etherscan key improves owner / source detection on chains without Blockscout.</small><div class="cn-row"><b style="min-width:70px">Etherscan</b><input type="password" data-key="etherscanKey" placeholder="${coinKey('etherscanKey') ? '•••••••• saved' : 'free key from etherscan.io/apis'}" autocomplete="off" spellcheck="false"><button class="cn-go" data-ksave="etherscanKey">Save</button>${coinKey('etherscanKey') ? '<button class="cn-mini" data-kforget="etherscanKey">Forget</button>' : ''}</div></div>`;
  };

  const run = async () => {
    const contract = cIn.value.trim();
    const wallet = wIn.value.trim();
    if (!contract || !wallet) {
      status.innerHTML = '<span class="cn-warn">Enter both the stuck contract and your own wallet address.</span>';
      return;
    }
    const my = ++seq;
    status.innerHTML = '<i class="cn-spin"></i> Reading the contract (owner, source, bytecode, balances)…';
    out.innerHTML = '';
    try {
      await loadCoinKeys();
      const plan = await planRecovery(contract, wallet, { chainId: chainSel.value, etherscanKey: coinKey('etherscanKey'), stuckToken: tIn.value.trim() || undefined });
      if (!alive || my !== seq) return;
      last = plan;
      status.innerHTML = `<span class="cn-mut">${plan.paths.length ? `${plan.paths.length} path${plan.paths.length > 1 ? 's' : ''} prepared` : 'No recoverable path'} · ${esc(when(plan.at))}</span>`;
      out.innerHTML = renderRecovery(plan);
    } catch (e) {
      if (my === seq) status.innerHTML = `<span class="cn-dn">Failed: ${esc(e instanceof Error ? e.message : String(e))}</span>`;
    }
  };

  const onClick = async (e: Event) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-act],[data-copy],[data-prep],[data-callcopy],[data-ksave],[data-kforget]');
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
    if (b.dataset.copy) return void navigator.clipboard?.writeText(b.dataset.copy);
    if (b.dataset.prep && last) {
      const p = last.paths[Number(b.dataset.prep)];
      if (p) {
        // Hand the UNSIGNED transaction to the wallet layer; the user approves it in their own wallet. We never sign.
        document.dispatchEvent(new CustomEvent('trademax:coin-recover', { detail: recoverEventDetail(p) }));
        b.textContent = 'Sent to wallet layer';
        setTimeout(() => (b.textContent = 'Prepare in wallet'), 1600);
      }
      return;
    }
    if (b.dataset.callcopy && last) {
      const p = last.paths[Number(b.dataset.callcopy)];
      if (p) {
        void navigator.clipboard?.writeText(recoverCallText(p));
        const old = b.textContent;
        b.textContent = '✓ copied';
        setTimeout(() => (b.textContent = old), 1200);
      }
      return;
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
  body.addEventListener('click', onClick);
  setTimeout(() => cIn.focus(), 0);
  return () => {
    alive = false;
    body.removeEventListener('click', onClick);
  };
}

// ── Styles + mount ───────────────────────────────────────────────────────────

const CSS = `
.cf-root{overflow:hidden}
.cf-out{display:flex;flex-direction:column;gap:6px;flex:1 1 auto;min-height:0;overflow:auto;padding-right:2px}
.cf-out>*{flex:none}
.cf-banner{display:flex;gap:6px;align-items:center;padding:6px 10px;border-radius:9px;font-size:11.5px;background:linear-gradient(120deg,rgba(38,166,154,.14),rgba(66,165,245,.08));border:1px solid rgba(38,166,154,.3)}
.cf-form{display:flex;flex-direction:column;gap:6px}
.cf-form input{background:rgba(0,0,0,.25);color:inherit;border:1px solid rgba(255,255,255,.12);border-radius:8px;padding:6px 9px;font:inherit}
.cf-card{padding:8px 10px;gap:4px;backdrop-filter:blur(10px)}.cf-wide{grid-column:1/-1}
.cf-mech{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:3px}
.cf-mech li{display:flex;gap:8px;align-items:flex-start;padding:5px 8px;border-radius:8px;border:1px solid transparent}
.cf-mech li i{font-style:normal;font-weight:700;width:14px;text-align:center}.cf-mech li span{display:flex;flex-direction:column;gap:1px}.cf-mech small{opacity:.78}
.cf-high{background:rgba(239,83,80,.10);border-color:rgba(239,83,80,.3)!important}.cf-high i{color:#ef5350}
.cf-med{background:rgba(255,179,0,.08);border-color:rgba(255,179,0,.25)!important}.cf-med i{color:#ffb300}
.cf-low{background:rgba(255,255,255,.03)}.cf-info{background:rgba(66,165,245,.07)}.cf-info i{color:#90caf9}
.cf-box{display:flex;flex-direction:column;gap:3px;padding:7px 9px;border-radius:8px}
.cf-box.cf-ok{background:rgba(38,166,154,.08);border:1px solid rgba(38,166,154,.22)}
.cf-box.cf-info{background:rgba(66,165,245,.07);border:1px solid rgba(66,165,245,.2)}
.cf-box.cf-high{background:rgba(239,83,80,.1);border:1px solid rgba(239,83,80,.3)}
.cf-box small{opacity:.8}
.cf-fine{font-size:10.5px;margin-top:4px}
.cf-paths{display:flex;flex-direction:column;gap:6px;margin-top:6px}
.cf-path .cf-why{font-size:11px;margin:2px 0 4px}
.cf-acts{display:flex;gap:6px;margin-top:6px;flex-wrap:wrap}
.cf-data{font-size:10.5px}
.cf-opts{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:4px;font-size:12px}
.cx-t tr.cf-hit{background:rgba(239,83,80,.07)}
`;

const RIBBON = `<div class="rrow">
<button class="rbig" data-cf="autopsy" title="Scam autopsy: a plain-language forensic report of how a token traps buyers — honeypot mechanism, owner powers, trapped value, deployer and a read-only money trail"><span>🔬</span>Scam autopsy</button>
<button class="rbig" data-cf="recover" title="Recover funds: legitimate ways to get back YOUR OWN stuck funds — prepares an unsigned transaction you approve in your own wallet"><span>🛟</span>Recover funds</button>
</div><div class="rcap">Forensics</div>`;

/** Registers the two Forensics windows and the "Forensics" ribbon group in the Coin pane. */
export function mountCoinForensics(): void {
  const st = document.createElement('style');
  st.textContent = CSS;
  document.head.append(st);
  const reg = (key: string, title: string, b: (body: HTMLElement) => () => void) => document.dispatchEvent(new CustomEvent('trademax:mini-register', { detail: { key, title, build: b } }));
  reg(KEYS.autopsy, '🔬 Scam autopsy — how a token traps buyers (verdict, mechanism, trapped value, deployer, money trail)', buildAutopsy);
  // Token hand-off (token card 🔬 Scam autopsy): open the window, fill the address and chain, run.
  document.addEventListener('trademax:coin-autopsy', (e) => {
    const d = (e as CustomEvent<{ chainId?: unknown; address?: unknown }>).detail;
    if (typeof d?.address !== 'string' || !d.address) return;
    const t = { chainId: typeof d.chainId === 'string' ? d.chainId : 'auto', address: d.address };
    if (autopsyRunners.size) autopsyRunners.forEach((f) => f(t));
    else wantAutopsy = t;
  });
  reg(KEYS.recover, '🛟 Recover funds — legitimate recovery of your own stuck funds (unsigned tx you approve)', buildRecover);
  const pane = document.querySelector<HTMLElement>('[data-rpane="coin"]');
  if (!pane) return;
  const ensure = () => {
    if (pane.querySelector('[data-cf-group]')) return;
    const grp = document.createElement('div');
    grp.className = 'rgroup';
    grp.dataset.cfGroup = '1';
    grp.innerHTML = RIBBON;
    grp.addEventListener('click', (e) => {
      const m = (e.target as HTMLElement).closest<HTMLElement>('[data-cf]')?.dataset.cf as Mode | undefined;
      if (m) document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: KEYS[m] } }));
    });
    pane.append(grp);
  };
  ensure();
  new MutationObserver(ensure).observe(pane, { childList: true });
}

/** Test hooks: render without a window. */
export const renderAutopsyReport = (a: AutopsyReport): string => renderAutopsy(a);
export const renderRecoveryPlan = (p: RecoveryPlan): string => renderRecovery(p);
